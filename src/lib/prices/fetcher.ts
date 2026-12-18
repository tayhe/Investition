import YahooFinance from "yahoo-finance2";
import { db } from "@/lib/db";
import { getToday, toDateInTimezone } from "@/lib/utils";

const yahooFinance = new YahooFinance();

const REQUEST_DELAY_MS = 200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toYahooSymbol(ibkrSymbol: string, exchange: string): string | null {
  if (ibkrSymbol.includes("=")) return null;

  const optionMatch = ibkrSymbol.match(/^(\S+)\s+(\d{6}[CP]\d{8})$/);
  if (optionMatch) {
    return `${optionMatch[1]}${optionMatch[2]}`;
  }

  if (ibkrSymbol.includes(".")) {
    const parts = ibkrSymbol.split(".");
    if (parts.length === 2 && parts[0].length === 3 && parts[1].length === 3) {
      return `${parts[0]}${parts[1]}=X`;
    }
  }

  const exchangeMap: Record<string, string> = {
    SFB: ".ST",
    STO: ".ST",
    LSE: ".L",
    TSE: ".T",
    HKG: ".HK",
    SSE: ".SS",
    SZSE: ".SZ",
    FRA: ".F",
    ETR: ".DE",
    AMS: ".AS",
    BIT: ".MI",
    BME: ".MC",
    SWX: ".SW",
  };

  const suffix = exchangeMap[exchange?.toUpperCase()];
  if (suffix) return `${ibkrSymbol}${suffix}`;

  return ibkrSymbol;
}

function resolveQuoteDate(rawQuote: Record<string, unknown>, fallback: Date): Date {
  const marketTime = rawQuote.regularMarketTime;
  const tz = (rawQuote.exchangeTimezoneName as string) || "America/New_York";

  if (marketTime instanceof Date && !Number.isNaN(marketTime.getTime())) {
    return toDateInTimezone(marketTime, tz);
  }
  if (typeof marketTime === "number" && Number.isFinite(marketTime)) {
    const ms = marketTime > 1e12 ? marketTime : marketTime * 1000;
    return toDateInTimezone(new Date(ms), tz);
  }
  if (typeof marketTime === "string") {
    const parsed = new Date(marketTime);
    if (!Number.isNaN(parsed.getTime())) {
      return toDateInTimezone(parsed, tz);
    }
  }
  return fallback;
}

export async function fetchPrices() {
  const securities = await db.security.findMany();
  if (securities.length === 0) return { updated: 0, skipped: 0, errors: [] };

  const today = getToday();

  const results = { updated: 0, skipped: 0, errors: [] as string[] };

  for (const sec of securities) {
    const yahooSymbol = toYahooSymbol(sec.symbol, sec.exchange ?? "");
    if (!yahooSymbol) {
      results.skipped++;
      continue;
    }

    try {
      const raw = await yahooFinance.quote(yahooSymbol) as Record<string, unknown> | null;
      const price = raw?.regularMarketPrice as number | undefined;
      if (!price) {
        results.errors.push(`${sec.symbol} (${yahooSymbol}): no price data`);
        continue;
      }

      const rawQuote = raw!;
      const close = price;
      const priceDate = resolveQuoteDate(rawQuote, today);

      await db.price.upsert({
        where: { securityId_date: { securityId: sec.id, date: priceDate } },
        update: {
          close,
          open: (rawQuote.regularMarketOpen as number) ?? null,
          high: (rawQuote.regularMarketDayHigh as number) ?? null,
          low: (rawQuote.regularMarketDayLow as number) ?? null,
          volume: (rawQuote.regularMarketVolume as number) ?? null,
        },
        create: {
          securityId: sec.id,
          date: priceDate,
          close,
          open: (rawQuote.regularMarketOpen as number) ?? null,
          high: (rawQuote.regularMarketDayHigh as number) ?? null,
          low: (rawQuote.regularMarketDayLow as number) ?? null,
          volume: (rawQuote.regularMarketVolume as number) ?? null,
          currency: sec.currency,
        },
      });

      results.updated++;
      await sleep(REQUEST_DELAY_MS);
    } catch (err) {
      results.errors.push(`${sec.symbol}: ${err instanceof Error ? err.message : "unknown error"}`);
      await sleep(REQUEST_DELAY_MS * 2);
    }
  }

  return results;
}

export async function fetchHistoricalPrices(days = 30) {
  const securities = await db.security.findMany();
  if (securities.length === 0) return { updated: 0, errors: [] };

  const results = { updated: 0, errors: [] as string[] };

  for (const sec of securities) {
    const yahooSymbol = toYahooSymbol(sec.symbol, sec.exchange ?? "");
    if (!yahooSymbol) continue;

    try {
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      const history = await yahooFinance.historical(yahooSymbol, {
        period1: startDate,
        period2: endDate,
      }) as Array<{ date: Date; close: number; open?: number; high?: number; low?: number; volume?: number }>;

      for (const bar of history) {
        const barDate = new Date(bar.date);
        const date = new Date(Date.UTC(barDate.getUTCFullYear(), barDate.getUTCMonth(), barDate.getUTCDate()));

        await db.price.upsert({
          where: { securityId_date: { securityId: sec.id, date } },
          update: {
            close: bar.close,
            open: bar.open ?? null,
            high: bar.high ?? null,
            low: bar.low ?? null,
            volume: bar.volume ?? null,
          },
          create: {
            securityId: sec.id,
            date,
            close: bar.close,
            open: bar.open ?? null,
            high: bar.high ?? null,
            low: bar.low ?? null,
            volume: bar.volume ?? null,
            currency: sec.currency,
          },
        });
      }

      results.updated++;
      await sleep(REQUEST_DELAY_MS);
    } catch (err) {
      results.errors.push(`${sec.symbol}: ${err instanceof Error ? err.message : "unknown error"}`);
      await sleep(REQUEST_DELAY_MS * 2);
    }
  }

  return results;
}
