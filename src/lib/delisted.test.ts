import { describe, expect, it } from "vitest";
import { delistedSymbol, isDelisted, type Transaction } from "./ledger";
import { historyNeeds, yearlyPerformance } from "./performance";
import { buildView, summarize, viewCurrencies, type Portfolio } from "./portfolio";

const symbol = delistedSymbol(" twtr ");
let n = 0;
const tx = (type: "buy" | "sell", date: string, shares: number, price: number, currency = "USD"): Transaction =>
  ({ id: `d${++n}`, createdAt: n, type, date, symbol, name: "Twitter", quoteType: "EQUITY", currency, shares, price });
const folio = (...transactions: Transaction[]): Portfolio => ({ id: "p", name: "P", baseCurrency: "USD", transactions, notes: {} });
const lookup = { price: () => { throw new Error("no market data should be requested"); }, fx: () => 1 };

describe("delisted companies", () => {
  it("have their own symbol, so a reused ticker can't price them", () => {
    expect(symbol).toBe("TWTR (delisted)");
    expect(isDelisted(symbol)).toBe(true);
    expect(isDelisted("TWTR")).toBe(false);
  });

  it("count in every year without price history", () => {
    const p = folio(tx("buy", "2021-05-01", 10, 40), tx("sell", "2022-10-28", 10, 54.2));
    expect(historyNeeds([p], "USD", "2023-02-01")).toBeNull();
    const rows = yearlyPerformance([p], "USD", lookup, "2023-02-01", 0);
    expect(rows.map((r) => [r.year, r.complete, r.delisted])).toEqual([[2023, true, false], [2022, true, true], [2021, true, true]]);
    expect(rows[1].gain).toBeCloseTo(142);
    expect(rows[1].realized).toBeCloseTo(142);
    expect(rows[2].gain).toBeCloseTo(0);
  });

  it("record a total loss as a sale at 0", () => {
    const view = buildView([folio(tx("buy", "2021-05-01", 10, 40), tx("sell", "2022-01-01", 10, 0))]);
    expect(view.holdings).toEqual([]);
    expect(view.realized.USD).toBe(-400);
  });

  it("are valued at the last trade price while still held, in pence if need be", () => {
    const view = buildView([folio(tx("buy", "2021-05-01", 100, 250, "GBp"))]);
    expect(viewCurrencies(view)).toContain("GBP");
    const s = summarize(view, {}, { GBP: 2 });
    expect(s.totalValue).toBeCloseTo(500);
    expect(s.missing).toEqual([]);
  });
});
