import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { getMultiplier, calculateCostBasis } from "@/lib/portfolio/calc";

interface Lot {
  quantity: number;
  costPerUnit: number;
  isShort: boolean;
}

interface Split {
  date: number; // UTC ms of first day with post-split quantity
  factor: number; // post-split shares per pre-split share
}

/**
 * Detects stock splits from DailyPosition history: quantity changes between two
 * consecutive days with no trade in between, whose ratio is an integer (or 1/integer)
 * and is mirrored by the inverse price move. Flex XML carries no CorporateAction rows.
 */
async function detectSplits(accountIds: string[]): Promise<Map<string, Split[]>> {
  const [daily, trades] = await Promise.all([
    db.dailyPosition.findMany({
      where: { accountId: { in: accountIds } },
      orderBy: { date: "asc" },
      select: { accountId: true, securityId: true, date: true, quantity: true, marketPrice: true },
    }),
    db.trade.findMany({
      where: { accountId: { in: accountIds } },
      select: { accountId: true, securityId: true, executedAt: true },
    }),
  ]);

  const dayKey = (d: Date) => d.toISOString().slice(0, 10);
  const tradeDays = new Set(trades.map((t) => `${t.accountId}|${t.securityId}|${dayKey(t.executedAt)}`));
  const tradeDates = new Map<string, number[]>();
  for (const t of trades) {
    const k = `${t.accountId}|${t.securityId}`;
    if (!tradeDates.has(k)) tradeDates.set(k, []);
    tradeDates.get(k)!.push(t.executedAt.getTime());
  }

  const result = new Map<string, Split[]>();
  const prev = new Map<string, (typeof daily)[number]>();
  for (const row of daily) {
    const k = `${row.accountId}|${row.securityId}`;
    const p = prev.get(k);
    prev.set(k, row);
    if (!p) continue;

    const q0 = Number(p.quantity);
    const q1 = Number(row.quantity);
    const px0 = Number(p.marketPrice);
    const px1 = Number(row.marketPrice);
    if (q0 === 0 || q1 === 0 || q0 === q1 || px0 <= 0 || px1 <= 0) continue;

    // Any trade in (p.date, row.date] makes the quantity change ambiguous
    const lo = p.date.getTime();
    const hi = row.date.getTime();
    if ((tradeDates.get(k) || []).some((t) => t > lo && t < hi + 86400000)) continue;
    if (tradeDays.has(`${k}|${dayKey(row.date)}`)) continue;

    const ratio = q1 / q0;
    const inv = ratio >= 1 ? ratio : 1 / ratio;
    if (Math.abs(inv - Math.round(inv)) > 0.001 || Math.round(inv) < 2) continue;
    const priceRatio = px1 / px0;
    if (Math.abs(priceRatio * ratio - 1) > 0.5) continue; // value roughly preserved

    const list = result.get(row.securityId) || [];
    if (!list.some((s) => s.date === hi)) list.push({ date: hi, factor: ratio });
    result.set(row.securityId, list);
  }
  for (const list of result.values()) list.sort((a, b) => a.date - b.date);
  return result;
}

/** Rescales open lots for every split that took effect on or before the trade time. */
function applySplits(lots: Lot[], splits: Split[] | undefined, state: { idx: number }, tradeTime: number) {
  if (!splits) return;
  while (state.idx < splits.length && splits[state.idx].date <= tradeTime) {
    const f = splits[state.idx].factor;
    for (const lot of lots) {
      lot.quantity *= f;
      lot.costPerUnit /= f;
    }
    state.idx++;
  }
}

export interface FifoPositionResult {
  securityId: string;
  symbol: string;
  avgCost: number;
  quantity: number;
  totalCostBasis: number;
}

export async function calculateFifoCostBasis(
  accountId: string
): Promise<Map<string, FifoPositionResult>> {
  const trades = await db.trade.findMany({
    where: { accountId },
    include: { security: true },
    orderBy: { executedAt: "asc" },
  });

  const splitsBySec = await detectSplits([accountId]);
  const splitState = new Map<string, { idx: number }>();
  const lotsMap = new Map<string, Lot[]>();
  const securityInfoMap = new Map<string, { symbol: string; multiplier: number }>();

  for (const trade of trades) {
    const secId = trade.securityId;
    if (!lotsMap.has(secId)) {
      lotsMap.set(secId, []);
      const mult = getMultiplier(trade.security);
      securityInfoMap.set(secId, { symbol: trade.security.symbol, multiplier: mult });
    }

    const lots = lotsMap.get(secId)!;
    if (!splitState.has(secId)) splitState.set(secId, { idx: 0 });
    applySplits(lots, splitsBySec.get(secId), splitState.get(secId)!, trade.executedAt.getTime());
    const qty = Math.abs(Number(trade.quantity));
    if (qty === 0) continue;

    const mult = getMultiplier(trade.security);
    const rawPrice = Number(trade.price);
    const comm = trade.commission ? Math.abs(Number(trade.commission)) : 0;
    const commPerUnit = (qty * mult) > 0 ? comm / (qty * mult) : 0;

    if (trade.side === "BUY") {
      let remaining = qty;
      const unitCost = rawPrice + commPerUnit;

      // Close short lots first (FIFO from head)
      while (remaining > 0 && lots.length > 0 && lots[0].isShort) {
        const shortLot = lots[0];
        if (shortLot.quantity <= remaining) {
          remaining -= shortLot.quantity;
          lots.shift();
        } else {
          shortLot.quantity -= remaining;
          remaining = 0;
        }
      }

      // Add remaining as new long lot
      if (remaining > 0) {
        lots.push({ quantity: remaining, costPerUnit: unitCost, isShort: false });
      }
    } else {
      // SELL
      let remaining = qty;
      const unitCost = Math.max(0, rawPrice - commPerUnit);

      // Close long lots first (FIFO from head)
      while (remaining > 0 && lots.length > 0 && !lots[0].isShort) {
        const longLot = lots[0];
        if (longLot.quantity <= remaining) {
          remaining -= longLot.quantity;
          lots.shift();
        } else {
          longLot.quantity -= remaining;
          remaining = 0;
        }
      }

      // Add remaining as new short lot
      if (remaining > 0) {
        lots.push({ quantity: remaining, costPerUnit: unitCost, isShort: true });
      }
    }
  }

  const result = new Map<string, FifoPositionResult>();

  for (const [secId, lots] of lotsMap) {
    applySplits(lots, splitsBySec.get(secId), splitState.get(secId)!, Infinity);
    if (lots.length === 0) continue;

    const longLots = lots.filter((l) => !l.isShort);
    const shortLots = lots.filter((l) => l.isShort);

    const longQty = longLots.reduce((sum, l) => sum + l.quantity, 0);
    const shortQty = shortLots.reduce((sum, l) => sum + l.quantity, 0);
    const netQty = longQty - shortQty;

    if (netQty === 0) continue;

    const info = securityInfoMap.get(secId) || { symbol: secId, multiplier: 1 };

    if (netQty > 0 && longLots.length > 0) {
      const totalCost = longLots.reduce((sum, l) => sum + l.quantity * l.costPerUnit, 0);
      const avgCost = totalCost / longQty;
      const totalCostBasis = totalCost * info.multiplier;
      result.set(secId, {
        securityId: secId,
        symbol: info.symbol,
        avgCost,
        quantity: netQty,
        totalCostBasis,
      });
      result.set(info.symbol, {
        securityId: secId,
        symbol: info.symbol,
        avgCost,
        quantity: netQty,
        totalCostBasis,
      });
    } else if (netQty < 0 && shortLots.length > 0) {
      const totalCost = shortLots.reduce((sum, l) => sum + l.quantity * l.costPerUnit, 0);
      const avgCost = totalCost / shortQty;
      const totalCostBasis = netQty * info.multiplier * avgCost;
      result.set(secId, {
        securityId: secId,
        symbol: info.symbol,
        avgCost,
        quantity: netQty,
        totalCostBasis,
      });
      result.set(info.symbol, {
        securityId: secId,
        symbol: info.symbol,
        avgCost,
        quantity: netQty,
        totalCostBasis,
      });
    }
  }

  return result;
}

export async function updatePositionsWithFifo(accountId: string) {
  const fifoResult = await calculateFifoCostBasis(accountId);

  const positions = await db.position.findMany({
    where: { accountId, quantity: { not: 0 } },
    include: { security: true },
  });

  let updated = 0;

  for (const pos of positions) {
    const fifo = fifoResult.get(pos.securityId) || fifoResult.get(pos.security.symbol);

    if (fifo && fifo.avgCost > 0) {
      const currentAvg = Number(pos.avgCost);
      const newCostBasis = calculateCostBasis(pos.quantity, fifo.avgCost, pos.security);

      if (Math.abs(currentAvg - fifo.avgCost) > 0.0001 || Math.abs(Number(pos.costBasis) - newCostBasis) > 0.01) {
        await db.position.update({
          where: { id: pos.id },
          data: {
            avgCost: new Prisma.Decimal(fifo.avgCost.toFixed(6)),
            costBasis: new Prisma.Decimal(newCostBasis.toFixed(4)),
            updatedAt: new Date(),
          },
        });
        updated++;
      }
    }
  }

  return updated;
}

/**
 * Calculates total realized P&L by currency for one or more accounts using FIFO trade matching.
 * With `year`, all trades still feed the FIFO lots, but only closes executed in that (UTC) year are counted.
 */
export async function calculateRealizedPnl(
  accountIds: string[] | string,
  year?: number
): Promise<Map<string, number>> {
  const ids = Array.isArray(accountIds) ? accountIds : [accountIds];
  const trades = await db.trade.findMany({
    where: { accountId: { in: ids } },
    include: { security: true },
    orderBy: { executedAt: "asc" },
  });

  const splitsBySec = await detectSplits(ids);
  const splitState = new Map<string, { idx: number }>();
  const lotsMap = new Map<string, Lot[]>();
  const realizedByCurrency = new Map<string, number>();

  for (const trade of trades) {
    const secId = trade.securityId;
    if (!lotsMap.has(secId)) {
      lotsMap.set(secId, []);
    }

    const lots = lotsMap.get(secId)!;
    if (!splitState.has(secId)) splitState.set(secId, { idx: 0 });
    applySplits(lots, splitsBySec.get(secId), splitState.get(secId)!, trade.executedAt.getTime());
    const qty = Math.abs(Number(trade.quantity));
    if (qty === 0) continue;

    const mult = getMultiplier(trade.security);
    const rawPrice = Number(trade.price);
    const comm = trade.commission ? Math.abs(Number(trade.commission)) : 0;
    const commPerUnit = (qty * mult) > 0 ? comm / (qty * mult) : 0;
    const cur = trade.currency || trade.security.currency || "USD";

    let tradeRealized = 0;

    if (trade.side === "BUY") {
      let remaining = qty;
      const unitCost = rawPrice + commPerUnit;

      while (remaining > 0 && lots.length > 0 && lots[0].isShort) {
        const shortLot = lots[0];
        const closeQty = Math.min(remaining, shortLot.quantity);
        const pnl = (shortLot.costPerUnit - unitCost) * closeQty * mult;
        tradeRealized += pnl;
        remaining -= closeQty;
        shortLot.quantity -= closeQty;
        if (shortLot.quantity === 0) lots.shift();
      }

      if (remaining > 0) {
        lots.push({ quantity: remaining, costPerUnit: unitCost, isShort: false });
      }
    } else {
      // SELL
      let remaining = qty;
      const unitCost = Math.max(0, rawPrice - commPerUnit);

      while (remaining > 0 && lots.length > 0 && !lots[0].isShort) {
        const longLot = lots[0];
        const closeQty = Math.min(remaining, longLot.quantity);
        const pnl = (unitCost - longLot.costPerUnit) * closeQty * mult;
        tradeRealized += pnl;
        remaining -= closeQty;
        longLot.quantity -= closeQty;
        if (longLot.quantity === 0) lots.shift();
      }

      if (remaining > 0) {
        lots.push({ quantity: remaining, costPerUnit: unitCost, isShort: true });
      }
    }

    if (tradeRealized !== 0 && (year === undefined || trade.executedAt.getUTCFullYear() === year)) {
      realizedByCurrency.set(cur, (realizedByCurrency.get(cur) || 0) + tradeRealized);
    }
  }

  return realizedByCurrency;
}
