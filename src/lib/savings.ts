import { byDate, computeLedger } from "./ledger";
import type { Portfolio } from "./portfolio";

/** Savings results for one currency over a year, or over all time. Amounts are in that currency. */
export interface SavingsRow {
  currency: string;
  /** Undefined for the all-time row. */
  year?: number;
  /** Average balance over the days there was money in savings. */
  averageBalance?: number;
  /** Interest earned on savings. */
  interest: number;
  /** Interest earned on uninvested cash; not part of the percentages. */
  cashInterest: number;
  /** Interest as a percentage of the average balance. */
  returnPct?: number;
  /** The same as a rate per year, for comparing periods of different length. Undefined under 30 days. */
  yearlyRate?: number;
}

export interface SavingsSummary {
  currency: string;
  balance: number;
  total: SavingsRow;
  /** Newest first. */
  years: SavingsRow[];
}

const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

export function savingsSummary(portfolios: Portfolio[], today: string): SavingsSummary[] {
  const currencies = new Set<string>();
  /** Balance changes per currency: [day number, change]. */
  const changes: Record<string, [number, number][]> = {};
  const balances: Record<string, number> = {};
  for (const p of portfolios) {
    const txs = p.transactions.filter((t) => (t.type === "save" || t.type === "unsave" || t.type === "interest") && t.date <= today).sort(byDate);
    const held: Record<string, number> = {};
    for (const t of txs) {
      currencies.add(t.currency);
      const amount = t.amount ?? 0;
      const before = held[t.currency] ?? 0;
      const after = t.type === "save" || t.reinvested ? before + amount : t.type === "unsave" ? Math.max(0, before - amount) : before;
      held[t.currency] = after;
      if (after !== before) (changes[t.currency] ??= []).push([day(t.date), after - before]);
    }
    for (const [ccy, v] of Object.entries(computeLedger(p.transactions, today).savings)) balances[ccy] = (balances[ccy] ?? 0) + v;
  }

  return [...currencies].sort().map((currency) => {
    const steps = (changes[currency] ?? []).sort((a, b) => a[0] - b[0]);
    const row = (from: number, to: number, year?: number): SavingsRow => {
      let balance = 0, moneyDays = 0, days = 0;
      steps.forEach(([d, change], i) => {
        balance += change;
        const length = Math.min(to, steps[i + 1]?.[0] ?? to) - Math.max(from, d);
        if (length > 0 && balance > 0.005) {
          moneyDays += balance * length;
          days += length;
        }
      });
      let interest = 0, cashInterest = 0;
      for (const t of portfolios.flatMap((p) => p.transactions)) {
        if (t.type !== "interest" || t.currency !== currency || t.date > today || (year != null && +t.date.slice(0, 4) !== year)) continue;
        if (t.interestOn === "cash") cashInterest += t.amount ?? 0;
        else interest += t.amount ?? 0;
      }
      const averageBalance = days > 0 ? moneyDays / days : undefined;
      const returnPct = averageBalance && interest > 0 ? (interest / averageBalance) * 100 : undefined;
      return { currency, year, averageBalance, interest, cashInterest, returnPct, yearlyRate: returnPct != null && days >= 30 ? (returnPct * 365) / days : undefined };
    };

    const dates = portfolios.flatMap((p) => p.transactions).filter((t) => t.currency === currency && (t.type === "save" || t.type === "unsave" || t.type === "interest")).map((t) => t.date);
    const first = +dates.reduce((a, b) => (a < b ? a : b)).slice(0, 4);
    const last = +today.slice(0, 4);
    const end = day(today);
    const years: SavingsRow[] = [];
    for (let y = last; y >= first; y--) {
      const r = row(day(`${y}-01-01`), Math.min(end, day(`${y + 1}-01-01`)), y);
      if (r.averageBalance || r.interest || r.cashInterest) years.push(r);
    }
    return { currency, balance: balances[currency] ?? 0, total: row(-Infinity, end), years };
  });
}
