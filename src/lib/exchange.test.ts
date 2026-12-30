import { describe, expect, it } from "vitest";
import { computeLedger, exchangeRate, externalFlow, type Transaction } from "./ledger";
import { historyNeeds, yearlyPerformance } from "./performance";
import type { Portfolio } from "./portfolio";

const deposit: Transaction = { id: "a", type: "deposit", date: "2023-01-02", currency: "EUR", amount: 1000, createdAt: 1 };
const exchange: Transaction = { id: "b", type: "exchange", date: "2023-06-01", currency: "EUR", amount: 501, fee: 1, toCurrency: "USD", toAmount: 550, createdAt: 2 };
const p: Portfolio = { id: "p", name: "P", baseCurrency: "EUR", transactions: [exchange, deposit], notes: {} };

describe("currency exchange", () => {
  it("moves cash between currencies from its date on", () => {
    expect(computeLedger(p.transactions, "2023-05-31").cash).toEqual({ EUR: 1000 });
    expect(computeLedger(p.transactions).cash).toEqual({ EUR: 499, USD: 550 });
  });

  it("works out the rate after the fee", () => {
    expect(exchangeRate(exchange)).toBeCloseTo(1.1);
    expect(exchangeRate({ amount: 1, fee: 1, toAmount: 5 })).toBeUndefined();
  });

  it("isn't money in or out, but later rate changes are a gain", () => {
    expect(externalFlow(exchange)).toBeNull();
    expect(historyNeeds([p], "EUR", "2023-12-31")?.symbols).toEqual(["USDEUR=X"]);
    const lookup = { price: () => undefined, fx: (c: string) => (c === "EUR" ? 1 : 1) };
    const [row] = yearlyPerformance([p], "EUR", lookup, "2024-02-01", 1100).reverse();
    expect(row).toMatchObject({ year: 2023, netFlows: 1000, endValue: 1049, gain: 49 });
  });
});
