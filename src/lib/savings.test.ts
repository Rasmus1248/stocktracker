import { describe, expect, it } from "vitest";
import { computeLedger, externalFlow, type Transaction } from "./ledger";
import { yearlyPerformance } from "./performance";
import { buildView, summarize, type Portfolio } from "./portfolio";
import { savingsSummary } from "./savings";
import { detectDateOrder, findDuplicates, findSavings, newIssues, readTable, readTrades, toSavings, chronological } from "./importCsv";

let n = 0;
const tx = (t: Partial<Transaction> & Pick<Transaction, "type" | "date" | "amount">): Transaction => ({ id: `s${++n}`, currency: "EUR", createdAt: n, ...t });
const folio = (transactions: Transaction[]): Portfolio => ({ id: "p", name: "P", baseCurrency: "EUR", transactions, notes: {} });
const lookup = { price: () => undefined, fx: () => 1 };

describe("savings in the ledger", () => {
  it("moves money between cash and savings, and adds interest", () => {
    const l = computeLedger([
      tx({ type: "deposit", date: "2024-01-01", amount: 1000 }),
      tx({ type: "save", date: "2024-01-02", amount: 800, cash: true }),
      tx({ type: "interest", date: "2024-02-01", amount: 2, cash: true, interestOn: "savings" }),
      tx({ type: "interest", date: "2024-03-01", amount: 3, reinvested: true, interestOn: "savings" }),
      tx({ type: "unsave", date: "2024-03-02", amount: 100, cash: true }),
    ]);
    expect(l.cash.EUR).toBe(302);
    expect(l.savings.EUR).toBe(703);
    expect(l.interest.EUR).toBe(5);
  });

  it("flags taking out more than was saved", () => {
    expect(computeLedger([tx({ type: "unsave", date: "2024-01-01", amount: 5 })]).issues.size).toBe(1);
  });

  it("doesn't count reinvested interest as money put in", () => {
    expect(externalFlow(tx({ type: "interest", date: "2024-01-01", amount: 5, reinvested: true }))).toBeNull();
  });
});

describe("interest results", () => {
  const p = folio([
    tx({ type: "save", date: "2024-01-01", amount: 1000 }),
    tx({ type: "interest", date: "2024-07-01", amount: 20, interestOn: "savings" }),
    tx({ type: "save", date: "2024-07-01", amount: 20 }),
    tx({ type: "interest", date: "2024-08-01", amount: 1, interestOn: "cash" }),
  ]);

  it("is the only gain in the year when nothing else is held", () => {
    const [row] = yearlyPerformance([p], "EUR", lookup, "2024-12-31", 1020);
    expect(row.gain).toBeCloseTo(21);
    expect(row.interest).toBe(21);
    expect(row.interestPct).toBeCloseTo(row.returnPct!);
  });

  it("shows savings as its own holding and interest in the realized gain", () => {
    const s = summarize(buildView([p]), {}, { EUR: 1 });
    expect(s).toMatchObject({ savingsValue: 1020, cashValue: 0, interest: 21, realizedGain: 21 });
    expect(s.positions[0].holding.name).toBe("Savings (EUR)");
  });

  it("measures interest against the average balance and keeps cash interest out of the rate", () => {
    const [s] = savingsSummary([p], "2024-12-31");
    expect(s.balance).toBe(1020);
    expect(s.total).toMatchObject({ interest: 20, cashInterest: 1 });
    expect(s.total.averageBalance).toBeCloseTo(1010, 0);
    expect(s.total.returnPct).toBeCloseTo(1.98, 2);
    expect(s.total.yearlyRate).toBeCloseTo(1.98, 2);
  });

  it("gives half a year at 2% a rate of about 4% a year, and splits years", () => {
    const q = folio([tx({ type: "save", date: "2023-07-01", amount: 1000 }), tx({ type: "interest", date: "2023-12-31", amount: 20, interestOn: "savings" })]);
    const [s] = savingsSummary([q], "2024-03-01");
    expect(s.years.map((y) => y.year)).toEqual([2024, 2023]);
    expect(s.years[1].returnPct).toBeCloseTo(2);
    expect(s.years[1].yearlyRate).toBeCloseTo(3.97, 1);
    expect(s.years[0]).toMatchObject({ interest: 0, averageBalance: 1000, returnPct: undefined });
  });
});

describe("importing a Lightyear statement", () => {
  // Layout of a real export, with made-up amounts and references.
  const csv = `"Date","Reference","Ticker","ISIN","Type","Quantity","CCY","Price/share","Gross Amount","FX Rate","Fee","Net Amt.","Tax Amt."
"16/12/2025 06:02:35","DD-1","GOOG","US02079K1079","Dividend","","USD","","14.09","","","11.98","2.11"
"01/12/2025 13:47:22","OR-1","BRICEKSP","IE000GWTNRJ7","Buy","6.830000000","EUR","1.000000000","6.83","","0.00","6.83",""
"01/12/2025 13:33:55","IN-1","BRICEKSP","IE000GWTNRJ7","Distribution","","EUR","","7.19","","0.36","6.83","0.00"
"15/11/2025 13:33:55","IN-3","VUSA","IE00B3XXRP09","Distribution","","EUR","","3.00","","0.00","3.00","0.00"
"01/11/2025 13:47:22","OR-2","BRICEKSP","IE000GWTNRJ7","Buy","1000.000000000","EUR","1.000000000","1000.00","","0.00","1000.00",""
"02/10/2025 17:19:06","RW-1","","","Reward","","EUR","","0.05","","","0.05",""
"01/10/2025 03:18:28","IN-2","","","Interest","","USD","","0.02","","","0.02","0.00"
"07/04/2025 19:09:41","OR-3","INTC","US4581401001","Buy","150.000000000","USD","19.450000000","2917.50","","1.00","2918.50",""
"07/04/2025 19:09:30","CN-1","EUR","","Conversion","","EUR","","-59.24","1.09271","0.21","-59.03",""
"07/04/2025 16:04:53","DT-1","","","Deposit","","EUR","","100.00","","0.00","100.00",""`;
  const table = readTable(csv);
  const rows = readTrades(table, table.mapping, detectDateOrder(table.rows.map((r) => r.cells[0]))!, ".", "2026-01-01");

  it("reads interest after fees and leaves other rows alone", () => {
    expect(rows.filter((r) => r.error)).toEqual([]);
    expect(rows.map((r) => r.trade?.type)).toEqual([undefined, "buy", "distribution", "distribution", "buy", undefined, "interest", "buy", undefined, undefined]);
    expect(rows[2].trade).toMatchObject({ date: "2025-12-01", amount: 6.83, currency: "EUR" });
  });

  it("recognizes the savings fund but not an ETF paying distributions", () => {
    const { savings } = findSavings(rows);
    expect([...savings]).toEqual(["BRICEKSP"]);
  });

  it("turns it into savings and interest that add up", () => {
    const { savings } = findSavings(rows);
    const txs = chronological(rows.filter((r) => r.trade && (savings.has(r.trade.ticker) || r.trade.type === "interest")))
      .map((r, i) => toSavings(r.trade!, { id: `x${i}`, createdAt: i, cash: false }) as Transaction);
    expect(txs.map((t) => [t.type, t.amount, t.interestOn])).toEqual([
      ["interest", 0.02, "cash"], ["save", 1000, undefined], ["interest", 6.83, "savings"], ["save", 6.83, undefined],
    ]);
    expect(computeLedger(txs).savings.EUR).toBeCloseTo(1006.83);
    expect(newIssues([], txs).size).toBe(0);
    expect(findDuplicates(txs, txs.map((t) => ({ ...t, id: `y${t.id}` }))).size).toBe(4);
  });
});
