import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { getLatestPrices } from "@/lib/prices/cache";
import { parseCashFlowsByDate, parseCommissionsByDate } from "@/lib/ibkr/flex";
import { convertCurrency, getLatestRatesMap } from "@/lib/prices/exchange-rate";
import { AnalyticsCharts } from "./_components/analytics-charts";
import { calculatePositionMetrics, combineDailyTotals, alignFlowsToDates } from "@/lib/portfolio/calc";

async function getAnalyticsData() {
  const session = await auth();
  if (!session?.user?.id) {
    return { snapshots: [], dailyPositions: {} as Record<string, Array<{ symbol: string; name: string; quantity: number; marketValue: number; marketPrice: number; currency: string }>>, monthlyData: [], positionRanking: [] };
  }

  const accounts = await db.account.findMany({
    where: { userId: session.user.id },
  });
  if (accounts.length === 0) {
    return { snapshots: [], dailyPositions: {} as Record<string, Array<{ symbol: string; name: string; quantity: number; marketValue: number; marketPrice: number; currency: string }>>, monthlyData: [], positionRanking: [] };
  }

  const accountIds = accounts.map((a) => a.id);
  const baseCurrency = accounts[0].currency || "USD";

  const [snapshots, positions, dailyPositions, rates, flexCaches, trades] = await Promise.all([
    db.snapshot.findMany({
      where: { accountId: { in: accountIds } },
      orderBy: { date: "asc" },
    }),
    db.position.findMany({
      where: { accountId: { in: accountIds }, quantity: { not: 0 } },
      include: { security: true },
    }),
    db.dailyPosition.findMany({
      where: { accountId: { in: accountIds } },
      include: { security: true },
      orderBy: { date: "asc" },
    }),
    getLatestRatesMap(),
    db.flexCache.findMany({
      where: { accountId: { in: accountIds } },
    }),
    db.trade.findMany({
      where: { accountId: { in: accountIds } },
      select: { accountId: true, executedAt: true, commission: true, currency: true },
    }),
  ]);

  const securityIds = [...new Set(positions.map((p) => p.securityId))];
  const priceMap = await getLatestPrices(securityIds);

  // Current position P&L ranking (USD)
  let totalPortfolioValue = 0;
  const positionRanking = positions
    .map((pos) => {
      const price = priceMap.get(pos.securityId);
      const metrics = calculatePositionMetrics(pos, price);
      const usdPnl = convertCurrency(metrics.pnl, pos.currency, "USD", rates);
      const usdMarketValue = convertCurrency(metrics.marketValue, pos.currency, "USD", rates);
      totalPortfolioValue += usdMarketValue;
      const changePercent = metrics.costBasis !== 0 ? (metrics.pnl / Math.abs(metrics.costBasis)) * 100 : 0;
      return {
        symbol: pos.security.symbol,
        name: pos.security.name,
        pnl: usdPnl,
        changePercent,
        contribution: 0,
      };
    })
    .sort((a, b) => b.pnl - a.pnl);

  for (const p of positionRanking) {
    p.contribution = totalPortfolioValue > 0 ? (p.pnl / totalPortfolioValue) * 100 : 0;
  }

  // Parse external cash flows (deposits/withdrawals) by account and date
  const cashFlowsByAccountDate = new Map<string, Map<string, number>>();
  for (const fc of flexCaches) {
    const flows = parseCashFlowsByDate(fc.xml);
    cashFlowsByAccountDate.set(fc.accountId, flows);
  }

  // Parse trade commissions by date and month
  const flexAccountIds = new Set(flexCaches.map((fc) => fc.accountId));
  const nonFlexTrades = trades.filter((t) => !flexAccountIds.has(t.accountId));

  const commByDate = new Map<string, { commission: number; tradeCount: number }>();
  const commByMonth = new Map<string, { commission: number; tradeCount: number }>();

  const recordCommission = (dateStr: string, comm: number, count = 1) => {
    if (!dateStr || dateStr.length < 10) return;
    const curDate = commByDate.get(dateStr) || { commission: 0, tradeCount: 0 };
    curDate.commission += comm;
    curDate.tradeCount += count;
    commByDate.set(dateStr, curDate);

    const monthStr = dateStr.slice(0, 7);
    const curMonth = commByMonth.get(monthStr) || { commission: 0, tradeCount: 0 };
    curMonth.commission += comm;
    curMonth.tradeCount += count;
    commByMonth.set(monthStr, curMonth);
  };

  for (const fc of flexCaches) {
    const acc = accounts.find((a) => a.id === fc.accountId);
    const accCurrency = acc?.currency || baseCurrency;
    const dateCommMap = parseCommissionsByDate(fc.xml);
    for (const [dateStr, val] of dateCommMap.entries()) {
      const commInBase = convertCurrency(val.commission, accCurrency, baseCurrency, rates);
      recordCommission(dateStr, commInBase, val.tradeCount);
    }
  }

  for (const t of nonFlexTrades) {
    const dateStr = t.executedAt.toISOString().split("T")[0];
    const comm = convertCurrency(Number(t.commission || 0), t.currency, baseCurrency, rates);
    recordCommission(dateStr, comm, 1);
  }

  // Combine multi-account snapshots by date (carrying forward missing accounts)
  const accountCurrencyMap = new Map(accounts.map((a) => [a.id, a.currency]));
  const totalsByDate = combineDailyTotals(
    snapshots.map((s) => ({ ...s, currency: s.currency || accountCurrencyMap.get(s.accountId) || baseCurrency })),
    (amt, cur) => convertCurrency(amt, cur, baseCurrency, rates)
  );
  const sortedDates = Array.from(totalsByDate.keys()).sort();

  const rawFlows = new Map<string, number>();
  for (const [accountId, flows] of cashFlowsByAccountDate) {
    const accCurrency = accountCurrencyMap.get(accountId) || baseCurrency;
    for (const [dateStr, amt] of flows) {
      rawFlows.set(dateStr, (rawFlows.get(dateStr) || 0) + convertCurrency(amt, accCurrency, baseCurrency, rates));
    }
  }
  const flowsByDate = alignFlowsToDates(rawFlows, sortedDates);
  const dateMap = new Map<string, { totalValue: number; cashFlow: number }>(
    sortedDates.map((d) => [d, { totalValue: totalsByDate.get(d)!, cashFlow: flowsByDate.get(d) || 0 }])
  );
  let twrIndex = 1;
  let peak = 1;
  let runningMaxDrawdown = 0;
  const combinedSnapshots = sortedDates.map((dateStr, idx) => {
    const data = dateMap.get(dateStr)!;
    const prevVal = idx > 0 ? dateMap.get(sortedDates[idx - 1])!.totalValue : 0;
    // Exclude cash flow from daily investment P&L
    const dailyPnl = idx > 0 ? data.totalValue - prevVal - data.cashFlow : 0;
    const dailyReturn = idx > 0 && prevVal > 0 ? (dailyPnl / prevVal) * 100 : 0;

    // Drawdown on the TWR index so deposits/withdrawals don't distort it
    twrIndex *= 1 + dailyReturn / 100;
    if (twrIndex > peak) peak = twrIndex;
    const dd = ((peak - twrIndex) / peak) * 100;
    if (dd > runningMaxDrawdown) runningMaxDrawdown = dd;

    const dateComm = commByDate.get(dateStr) || { commission: 0, tradeCount: 0 };

    return {
      date: dateStr,
      value: data.totalValue,
      dailyReturn,
      dailyPnl,
      cashFlow: data.cashFlow,
      commission: dateComm.commission,
      tradeCount: dateComm.tradeCount,
      maxDrawdown: runningMaxDrawdown,
    };
  });

  // Monthly data from combined snapshots using Time-Weighted Return (TWR)
  const monthlyMap = new Map<string, {
    startValue: number;
    endValue: number;
    cashFlow: number;
    pnl: number;
    dailyReturns: number[];
  }>();

  for (const s of combinedSnapshots) {
    const month = s.date.slice(0, 7);
    const existing = monthlyMap.get(month) || {
      startValue: s.value,
      endValue: s.value,
      cashFlow: 0,
      pnl: 0,
      dailyReturns: [],
    };
    existing.endValue = s.value;
    existing.cashFlow += s.cashFlow;
    existing.pnl += s.dailyPnl;
    existing.dailyReturns.push(s.dailyReturn);
    monthlyMap.set(month, existing);
  }

  const monthlyData = Array.from(monthlyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, data]) => {
      let twrFactor = 1;
      for (const ret of data.dailyReturns) {
        twrFactor *= (1 + ret / 100);
      }
      const returnRate = (twrFactor - 1) * 100;
      const mComm = commByMonth.get(month) || { commission: 0, tradeCount: 0 };

      return {
        month,
        label: month.slice(0, 4) + "年" + month.slice(5) + "月",
        shortLabel: month.slice(5) + "月",
        startValue: data.startValue,
        endValue: data.endValue,
        cashFlow: data.cashFlow,
        pnl: data.pnl,
        returnRate,
        commission: mComm.commission,
        tradeCount: mComm.tradeCount,
      };
    });

  // Daily position data grouped by date (merged across accounts if same symbol)
  const dailyPositionMap = new Map<string, Map<string, { symbol: string; name: string; quantity: number; marketValue: number; marketPrice: number; currency: string }>>();
  for (const dp of dailyPositions) {
    const dateKey = dp.date.toISOString().split("T")[0];
    if (!dailyPositionMap.has(dateKey)) dailyPositionMap.set(dateKey, new Map());
    const datePositions = dailyPositionMap.get(dateKey)!;

    const sym = dp.security.symbol;
    const existing = datePositions.get(sym);
    if (existing) {
      existing.quantity += Number(dp.quantity);
      existing.marketValue += Number(dp.marketValue);
    } else {
      datePositions.set(sym, {
        symbol: sym,
        name: dp.security.name,
        quantity: Number(dp.quantity),
        marketValue: Number(dp.marketValue),
        marketPrice: Number(dp.marketPrice),
        currency: dp.currency,
      });
    }
  }

  const formattedDailyPositions: Record<string, Array<{ symbol: string; name: string; quantity: number; marketValue: number; marketPrice: number; currency: string }>> = {};
  for (const [dateKey, posMap] of dailyPositionMap.entries()) {
    formattedDailyPositions[dateKey] = Array.from(posMap.values());
  }

  return {
    snapshots: combinedSnapshots,
    dailyPositions: formattedDailyPositions,
    monthlyData,
    positionRanking,
  };
}

export default async function AnalyticsPage() {
  const { snapshots, dailyPositions, monthlyData, positionRanking } = await getAnalyticsData();

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold">复盘分析</h1>
        <p className="text-muted mt-1">深入分析你的投资表现</p>
      </div>
      <AnalyticsCharts
        snapshots={snapshots}
        dailyPositions={dailyPositions}
        monthlyData={monthlyData}
        positionRanking={positionRanking}
      />
    </div>
  );
}
