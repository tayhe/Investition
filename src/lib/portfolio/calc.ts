/**
 * Unified financial calculation utilities for portfolio positions and securities.
 * Follows algebraic formulas defined in AGENTS.md:
 * - multiplier = type === "OPTION" ? 100 : Number(multiplier || 1)
 * - costBasis  = quantity × multiplier × avgCost (negative for short)
 * - marketValue = quantity × multiplier × currentPrice (negative for short)
 * - pnl = marketValue - costBasis (unified algebraic formula)
 */

export interface SecurityLike {
  type: string;
  multiplier?: number | { toString(): string } | null;
}

export interface PositionLike {
  quantity: number | { toString(): string };
  avgCost: number | { toString(): string };
  security: SecurityLike;
}

export interface PositionMetrics {
  multiplier: number;
  quantity: number;
  avgCost: number;
  currentPrice: number;
  costBasis: number;
  marketValue: number;
  pnl: number;
  pnlPercent: number;
}

/**
 * Returns security multiplier (standard US option = 100, other = multiplier || 1).
 */
export function getMultiplier(security?: SecurityLike | null): number {
  if (!security) return 1;
  return security.type === "OPTION"
    ? 100
    : Number(security.multiplier || 1);
}

/**
 * Calculates algebraic cost basis (quantity × multiplier × avgCost).
 * Negative for short positions.
 */
export function calculateCostBasis(
  quantity: number | { toString(): string },
  avgCost: number | { toString(): string },
  security?: SecurityLike | null
): number {
  const qty = Number(quantity);
  const cost = Number(avgCost);
  const mult = getMultiplier(security);
  return qty * mult * cost;
}

/**
 * Calculates algebraic market value (quantity × multiplier × currentPrice).
 * Negative for short positions.
 */
export function calculateMarketValue(
  quantity: number | { toString(): string },
  currentPrice: number | { toString(): string },
  security?: SecurityLike | null
): number {
  const qty = Number(quantity);
  const price = Number(currentPrice);
  const mult = getMultiplier(security);
  return qty * mult * price;
}

/**
 * Calculates unified position metrics (costBasis, marketValue, pnl, pnlPercent).
 */
export function calculatePositionMetrics(
  pos: PositionLike,
  currentPrice?: number | null
): PositionMetrics {
  const qty = Number(pos.quantity);
  const avgCost = Number(pos.avgCost);
  const mult = getMultiplier(pos.security);

  const price =
    currentPrice !== undefined && currentPrice !== null
      ? currentPrice
      : avgCost;
  const costBasis = calculateCostBasis(qty, avgCost, pos.security);
  const marketValue = calculateMarketValue(qty, price, pos.security);
  const pnl = marketValue - costBasis;
  const absCost = Math.abs(costBasis);
  const pnlPercent = absCost > 0 ? (pnl / absCost) * 100 : 0;

  return {
    multiplier: mult,
    quantity: qty,
    avgCost,
    currentPrice: price,
    costBasis,
    marketValue,
    pnl,
    pnlPercent,
  };
}

/**
 * Combines per-account snapshots into one total per date (in base currency).
 * An account missing a snapshot on a date keeps its last known value, so a gap
 * in one account doesn't show up as a fake jump in the combined curve.
 */
export function combineDailyTotals(
  snapshots: { accountId: string; date: Date; totalValue: number | { toString(): string }; currency: string }[],
  toBase: (amount: number, currency: string) => number
): Map<string, number> {
  const byDate = new Map<string, Map<string, number>>();
  for (const s of snapshots) {
    const key = s.date.toISOString().split("T")[0];
    if (!byDate.has(key)) byDate.set(key, new Map());
    byDate.get(key)!.set(s.accountId, toBase(Number(s.totalValue), s.currency));
  }
  const lastByAccount = new Map<string, number>();
  const totals = new Map<string, number>();
  for (const date of [...byDate.keys()].sort()) {
    for (const [accountId, v] of byDate.get(date)!) lastByAccount.set(accountId, v);
    let sum = 0;
    for (const v of lastByAccount.values()) sum += v;
    totals.set(date, sum);
  }
  return totals;
}

/**
 * Assigns each external cash flow to the first snapshot date on/after it.
 * Flows on or before the first date are already inside the opening value, and
 * flows after the last date are not yet reflected, so both are dropped. This keeps
 * net deposits and the TWR cash-flow adjustment consistent with each other.
 */
export function alignFlowsToDates(
  flows: Map<string, number>,
  sortedDates: string[]
): Map<string, number> {
  const aligned = new Map<string, number>();
  if (sortedDates.length === 0) return aligned;
  const first = sortedDates[0];
  for (const [flowDate, amt] of flows) {
    if (flowDate <= first) continue;
    const target = sortedDates.find((d) => d >= flowDate);
    if (!target) continue;
    aligned.set(target, (aligned.get(target) || 0) + amt);
  }
  return aligned;
}
