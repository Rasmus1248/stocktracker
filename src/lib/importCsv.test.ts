import { describe, expect, it } from "vitest";
import type { Quote } from "../../shared/types";
import type { Transaction } from "./ledger";
import {
  chronological, decodeFile, detectDateOrder, detectDecimalMark, findDuplicates, newIssues, readDate, readNumber,
  readTable, readTrades, readType, tickerVariants, toTransaction, type ParsedTrade,
} from "./importCsv";

const TODAY = "2026-12-30";
/** Reads a file with the detected formats, as the dialog does. */
function read(text: string) {
  const t = readTable(text);
  const col = (i?: number) => (i == null ? [] : t.rows.map((r) => r.cells[i] ?? ""));
  const { date, shares, price, fee } = t.mapping;
  return readTrades(t, t.mapping, detectDateOrder(col(date)) ?? "mdy", detectDecimalMark([...col(shares), ...col(price), ...col(fee)]) ?? ".", TODAY);
}
const trades = (text: string) => read(text).flatMap((r) => (r.trade ? [r.trade] : []));

describe("reading files", () => {
  it("reads plain rows without a header", () => {
    expect(trades("2024-01-05,buy,AAPL,10,180.5,1\n2024-02-05,sell,aapl,4,190,\n")).toMatchObject([
      { type: "buy", date: "2024-01-05", ticker: "AAPL", shares: 10, price: 180.5, fee: 1 },
      { type: "sell", date: "2024-02-05", ticker: "AAPL", shares: 4, price: 190, fee: 0 },
    ]);
  });

  it("reads semicolon files with decimal commas", () => {
    expect(trades("2024-01-05;buy;ASML;1,5;742,30;2,50")).toMatchObject([{ shares: 1.5, price: 742.3, fee: 2.5 }]);
  });

  it("finds the header below account details, skips other rows and copes with quotes", () => {
    const rows = read(
      'Account,"X, 123"\n\nDate,Action,Symbol,Description,Quantity,Price,Fees & Comm,Amount\n' +
      '"01/16/2024 as of 01/15/2024",Buy,AAPL,"APPLE, ""INC""",10,"$1,180.50",$1.00,-$11806.00\n' +
      "02/15/2024,Cash Dividend,AAPL,APPLE,,,,$2.40\n",
    );
    expect(rows[0].trade).toMatchObject({ date: "2024-01-16", price: 1180.5, fee: 1 });
    expect(rows[1].skipped).toMatch(/Cash Dividend/);
  });

  it("uses negative quantities as sells when there's no buy/sell column", () => {
    const rows = read(
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee\n" +
      'Trades,Data,Order,Stocks,USD,AAPL,"2024-03-01, 10:30:00",-5,180,181,900,-1.05\n' +
      "Trades,SubTotal,,Stocks,USD,AAPL,,-5,,,900,-1.05\n",
    );
    expect(rows[0].trade).toMatchObject({ type: "sell", shares: 5, fee: 1.05, currency: "USD", time: "10:30:00" });
    expect(rows[1].skipped).toBeTruthy();
  });

  it("maps a header with separate price and currency columns", () => {
    const t = readTable("Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total\nMarket buy,2024-01-02 09:00:00,US03,AAPL,Apple,1,180,USD,1,180");
    expect(t.mapping).toEqual({ type: 0, date: 1, symbol: 3, shares: 5, price: 6, currency: 7, amount: 9 });
  });

  it("reports trades it can't read instead of guessing", () => {
    const rows = read("date,type,ticker,shares,price\n2024-13-01,buy,AAPL,1,10\n2027-01-01,buy,AAPL,1,10\n2024-01-01,buy,AAPL,x,10\n2024-01-01,buy,,1,10");
    expect(rows.map((r) => r.error)).toEqual([
      expect.stringMatching(/date/), expect.stringMatching(/future/), expect.stringMatching(/shares/), "No ticker",
    ]);
  });

  it("decodes UTF-16 and Windows-1252 files", () => {
    expect(decodeFile(new Uint8Array([0xff, 0xfe, 0x4b, 0, 0xf6, 0]).buffer)).toBe("Kö");
    expect(decodeFile(new Uint8Array([0x4b, 0xf6]).buffer)).toBe("Kö");
  });
});

describe("dates", () => {
  it("reads common formats", () => {
    for (const d of ["2024-03-04", "20240304;101500", "4 Mar 2024", "04-Mar-24", "March 4, 2024", "04.03.2024"]) expect(readDate(d, "mdy")).toBe("2024-03-04");
    expect(readDate("03/04/2024", "dmy")).toBe("2024-04-03");
    expect(readDate("31/02/2024", "dmy")).toBeNull();
  });
  it("works out day/month order, or says it can't", () => {
    expect(detectDateOrder(["03/04/2024", "25/04/2024"])).toBe("dmy");
    expect(detectDateOrder(["03/04/2024", "04/25/2024"])).toBe("mdy");
    expect(detectDateOrder(["03/04/2024"])).toBeNull();
  });
});

describe("numbers", () => {
  it("handles both decimal marks, currency symbols and negatives", () => {
    expect(readNumber("1,234.50", ".")).toBe(1234.5);
    expect(readNumber("1.234,50 €", ",")).toBe(1234.5);
    expect(readNumber("-$12.00", ".")).toBe(-12);
    expect(readNumber("USD 12.5", ".")).toBe(12.5);
    expect(readNumber("(3.5)", ".")).toBe(-3.5);
    expect(readNumber("1 234,5", ",")).toBe(1234.5);
    expect(readNumber(".5", ".")).toBe(0.5);
    expect(readNumber("12,50", ".")).toBeNull();
    expect(readNumber("", ".")).toBeNull();
  });
  it("detects the decimal mark, or says it can't", () => {
    expect(detectDecimalMark(["10", "1,5"])).toBe(",");
    expect(detectDecimalMark(["1,234.5"])).toBe(".");
    expect(detectDecimalMark(["0.125"])).toBe(".");
    expect(detectDecimalMark(["1,234"])).toBeNull();
    expect(detectDecimalMark(["10"])).toBe(".");
  });
});

it("recognizes buy and sell wording", () => {
  expect(["Market buy", "BUY - LIMIT", "YOU BOUGHT APPLE", "Köp", "B", "Reinvest Shares"].map(readType)).toEqual(Array(6).fill("buy"));
  expect(["Limit sell", "Sälj", "Verkauf", "SLD"].map(readType)).toEqual(Array(4).fill("sell"));
  expect(readType("Buy cancelled")).toBe("cancelled");
  expect(["Dividend", "Deposit", "Stock Split", "Qualified Dividend"].map(readType)).toEqual(Array(4).fill(null));
});

const quote = (symbol: string, currency: string): Quote => ({ symbol, name: symbol, quoteType: "EQUITY", currency, exchange: "", price: 1 });
const trade = (t: Partial<ParsedTrade> = {}): ParsedTrade => ({ type: "buy", date: "2024-01-01", time: "", ticker: "X", shares: 1, price: 5, fee: 0, ...t });
const meta = { id: "i", createdAt: 1, cash: false };

describe("turning rows into transactions", () => {
  it("converts pounds to pence for London listings, and rejects another currency", () => {
    expect(toTransaction(trade({ currency: "GBP", price: 0.7, fee: 5 }), quote("VOD.L", "GBp"), meta)).toMatchObject({ price: 70, fee: 500, currency: "GBp" });
    expect(toTransaction(trade({ currency: "GBX", price: 70 }), quote("VOD.L", "GBp"), meta)).toMatchObject({ price: 70 });
    expect(toTransaction(trade({ currency: "EUR" }), quote("SAP", "USD"), meta)).toMatch(/trades in USD/);
  });

  it("orders newest-first files correctly within a day", () => {
    const rows = [trade({ date: "2024-02-01" }), trade({ type: "sell" }), trade({ type: "buy" })].map((t) => ({ trade: t }));
    expect(chronological(rows).map((r) => r.trade.type + r.trade.date)).toEqual(["buy2024-01-01", "sell2024-01-01", "buy2024-02-01"]);
  });

  it("spots trades already imported, counting repeats", () => {
    const tx = (id: string) => ({ ...(toTransaction(trade(), quote("X", "USD"), meta) as Transaction), id });
    expect([...findDuplicates([tx("a")], [tx("b"), tx("c")])]).toEqual(["b"]);
  });

  it("flags sells without enough shares", () => {
    const sell = toTransaction(trade({ type: "sell" }), quote("X", "USD"), meta) as Transaction;
    expect(newIssues([], [sell]).size).toBe(1);
  });

  it("tries the dash form of share classes only", () => {
    expect(tickerVariants("BRK.B")).toEqual(["BRK.B", "BRK-B"]);
    expect(tickerVariants("VOD.L")).toEqual(["VOD.L"]);
  });
});
