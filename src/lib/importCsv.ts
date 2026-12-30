import type { Quote } from "../../shared/types";
import { computeLedger, currencyUnit, isSavings, type Transaction } from "./ledger";

/**
 * Reads buys and sells from a CSV: either a broker export with its own column names, or plain rows of
 * date, buy/sell, ticker, shares, price, fee. Anything that can't be read with confidence is reported
 * rather than guessed, because a wrong date or decimal would quietly distort every gain.
 */
export const FIELDS = ["date", "type", "symbol", "shares", "price", "fee", "currency", "amount"] as const;
export type Field = (typeof FIELDS)[number];
/** Column index per field; missing if the file has no such column. */
export type Mapping = Partial<Record<Field, number>>;
export type DateOrder = "dmy" | "mdy";
export type DecimalMark = "." | ",";

export interface Table {
  /** Column names, or null if the file starts straight with trades. */
  header: string[] | null;
  rows: { line: number; cells: string[] }[];
  columns: number;
  mapping: Mapping;
}

export interface ParsedTrade {
  /** "distribution" is a payout from a fund: interest if the fund is a savings fund. */
  type: "buy" | "sell" | "interest" | "distribution";
  date: string;
  /** HH:MM:SS if the date cell had a time, for ordering trades within a day. */
  time: string;
  ticker: string;
  shares: number;
  price: number;
  fee: number;
  /** Interest or distribution received, after fees and tax if the file says so. */
  amount?: number;
  /** As written in the file, if it has a currency column. */
  currency?: string;
}

export interface ImportRow {
  line: number;
  cells: string[];
  trade?: ParsedTrade;
  /** Not a trade (dividend, deposit, subtotal…), so left out. */
  skipped?: string;
  /** Looks like a trade but couldn't be read. */
  error?: string;
}

// Most specific first. Compared after dropping everything but letters.
const ALIASES: Record<Field, string[]> = {
  date: ["tradedate", "transactiondate", "executiondate", "activitydate", "rundate", "datetime", "date", "time", "datum", "handelsdag", "affärsdag", "dato", "kuupäev", "fecha"],
  type: ["buysell", "action", "side", "transactiontype", "transcode", "typeoftransaction", "type", "direction", "transaktionstyp", "typavtransaktion", "transaktionstype", "tehing", "operation", "bs"],
  symbol: ["ticker", "symbol", "tickersymbol", "stocksymbol", "instrument", "stock", "security", "sümbol", "isin"],
  shares: ["shares", "quantity", "qty", "noofshares", "numberofshares", "units", "filledqty", "sharesunits", "antal", "antall", "kogus", "anzahl"],
  price: ["pricepershare", "priceshare", "tprice", "tradeprice", "executionprice", "averageprice", "avgprice", "unitprice", "price", "kurs", "hind"],
  fee: ["commissionandfees", "feescomm", "commfee", "commission", "commissions", "fees", "fee", "transactionfee", "brokerage", "courtage", "avgift", "kurtage", "teenustasu"],
  currency: ["currencypriceshare", "pricecurrency", "tradecurrency", "instrumentcurrency", "currencyprimary", "currency", "ccy", "valuta", "valuuta", "währung"],
  amount: ["netamt", "netamount", "amount", "total", "totalamount", "grossamount", "belopp", "summa", "betrag"],
};
const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}]/gu, "");

function splitRows(text: string, delimiter: string): Table["rows"] {
  const rows: Table["rows"] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRow = () => {
    cells.push(cell.trim());
    if (cells.some(Boolean)) rows.push({ line: start, cells });
    cells = [];
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\n") line++;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (c === delimiter) {
      cells.push(cell.trim());
      cell = "";
    } else if (c === "\n") {
      endRow();
      start = line;
    } else cell += c;
  }
  endRow();
  return rows;
}

function guessMapping(cells: string[]): Mapping {
  const names = cells.map(letters);
  const used = new Set<number>();
  const mapping: Mapping = {};
  const claim = (field: Field, i: number) => {
    if (i < 0 || mapping[field] != null) return;
    mapping[field] = i;
    used.add(i);
  };
  for (const f of FIELDS) for (const a of ALIASES[f]) claim(f, names.findIndex((n, i) => !used.has(i) && n === a));
  // Then names with a suffix, such as "Price EUR" or "Commission USD".
  for (const f of FIELDS) {
    for (const a of ALIASES[f]) {
      claim(f, names.findIndex((n, i) => !used.has(i) && n.startsWith(a) && /^(usd|eur|gbp|gbx|chf|sek|nok|dkk|jpy|cad|aud)$/.test(n.slice(a.length))));
    }
  }
  return mapping;
}

export function readTable(raw: string): Table {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let best: { rows: Table["rows"]; headerAt: number; mapping: Mapping; score: number } | undefined;
  for (const delimiter of ["\t", ";", "|", ","]) {
    const rows = splitRows(text, delimiter);
    // Brokers often put account details above the column names, so look for the best-matching row.
    let headerAt = -1;
    let mapping: Mapping = {};
    rows.slice(0, 200).forEach((r, i) => {
      const m = guessMapping(r.cells);
      const n = Object.keys(m).length;
      if (n >= 3 && n > Object.keys(mapping).length) [headerAt, mapping] = [i, m];
    });
    const score = Object.keys(mapping).length * 1e6 + rows.filter((r) => r.cells.length >= 5).length;
    if (!best || score > best.score) best = { rows, headerAt, mapping, score };
  }
  const { rows, headerAt, mapping } = best!;
  const body = headerAt >= 0 ? rows.slice(headerAt + 1) : rows;
  const columns = Math.max(0, ...rows.slice(Math.max(headerAt, 0)).map((r) => r.cells.length));
  if (headerAt >= 0) return { header: rows[headerAt].cells, rows: body, columns, mapping };
  const firstIsDate = body.length > 0 && !!readDate(body[0].cells[0] ?? "", "mdy", true);
  return {
    header: null,
    rows: body,
    columns,
    mapping: firstIsDate ? Object.fromEntries(FIELDS.slice(0, columns).map((f, i) => [f, i])) : {},
  };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function isoDate(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1950 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

const NUMERIC_DATE = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/;

/** With `anyOrder`, accepts a day/month date that is valid in either order. */
export function readDate(cell: string, order: DateOrder, anyOrder = false): string | null {
  const s = cell.trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/) ?? s.match(/^(\d{4})(\d{2})(\d{2})(?!\d)/);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = s.match(NUMERIC_DATE);
  if (m) {
    const dmy = isoDate(+m[4], +m[3], +m[1]);
    const mdy = isoDate(+m[4], +m[1], +m[3]);
    if (anyOrder) return dmy ?? mdy;
    return m[2] === "." || order === "dmy" ? dmy : mdy;
  }
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4}|\d{2})(?!\d)/);
  if (m && month(m[2])) return isoDate(+m[3], month(m[2]), +m[1]);
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?!\d)/);
  if (m && month(m[1])) return isoDate(+m[3], month(m[1]), +m[2]);
  return null;
}

/** Day/month order used by the file, or null if its dates could be read either way. */
export function detectDateOrder(cells: string[]): DateOrder | null {
  let ambiguous = false;
  for (const c of cells) {
    const m = c.trim().match(NUMERIC_DATE);
    if (!m || m[2] === ".") continue;
    if (+m[1] > 12) return "dmy";
    if (+m[3] > 12) return "mdy";
    if (m[1] !== m[3]) ambiguous = true;
  }
  return ambiguous ? null : "mdy";
}

const bareNumber = (cell: string) => cell.replace(/[\s'’]/g, "").replace(/^[^\d.,()+−-]+|[^\d.,()]+$/g, "");

/** Decimal mark used by the file, or null if a value like "1,234" leaves it open. */
export function detectDecimalMark(cells: string[]): DecimalMark | null {
  let open = false;
  for (const c of cells) {
    const s = bareNumber(c).replace(/[()+−-]/g, "");
    const dot = s.lastIndexOf("."), comma = s.lastIndexOf(",");
    if (dot >= 0 && comma >= 0) return dot > comma ? "." : ",";
    if (dot < 0 && comma < 0) continue;
    const mark = dot >= 0 ? "." : ",";
    const groups = s.split(mark);
    if (groups.length > 2) return mark === "." ? "," : "."; // repeated, so it separates thousands
    if (groups[1].length !== 3 || groups[0].length > 3 || /^0?$/.test(groups[0])) return mark;
    open = true;
  }
  return open ? null : ".";
}

export function readNumber(cell: string, decimal: DecimalMark): number | null {
  let s = bareNumber(cell).replace("−", "-");
  const negative = /^\(.*\)$/.test(s) || /^-|-$/.test(s) || /^\s*[-−]/.test(cell);
  s = s.replace(/[()+-]/g, "").replace(/^[^\d.,]+/, "");
  const [d, t] = decimal === "." ? ["\\.", ","] : [",", "\\."];
  if (!new RegExp(`^(\\d+|\\d{1,3}(${t}\\d{3})+)?(${d}\\d*)?$`).test(s) || !/\d/.test(s)) return null;
  const n = Number(s.replace(new RegExp(t, "g"), "").replace(",", "."));
  return negative ? -n : n;
}

function readTime(cell: string): string {
  const t = cell.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!t) return "";
  const hour = t[4] ? (+t[1] % 12) + (/pm/i.test(t[4]) ? 12 : 0) : +t[1];
  return `${String(hour).padStart(2, "0")}:${t[2]}:${t[3] ?? "00"}`;
}

/** "buy", "sell", null for something else, or a cancelled trade. */
export function readType(cell: string): "buy" | "sell" | "cancelled" | null {
  const s = cell.trim().toLowerCase();
  if (/cancel|storno|makulera|reversal/.test(s)) return "cancelled";
  if (/^(s|sld)$/.test(s) || /\b(sell|sold|sale|sälj|sålt|salg|selg|verkauf|müük|vente|venta)\b/.test(s)) return "sell";
  if (/^(b|bot)$/.test(s) || /\b(buy|bought|purchased?|köp|køb|kjøp|kauf|ost|achat|compra)\b/.test(s)) return "buy";
  if (/\breinvest(ment)?( shares)?\b/.test(s)) return "buy";
  return null;
}

const isInterest = (cell: string) => /\b(interest|ränta|rente|renter|zinsen|intress)\b/i.test(cell);
const isDistribution = (cell: string) => /^distribution$/i.test(cell.trim());

/** Money market funds that Lightyear uses for its Savings. */
const SAVINGS_FUNDS = new Set(["BRICEKSP", "ICSUSSDP"]);

/**
 * Which tickers are savings rather than investments. Savings funds always trade at exactly 1 per share,
 * so any such ticker is a candidate; one that also pays distributions is taken to be savings.
 */
export function findSavings(rows: ImportRow[]): { candidates: Set<string>; savings: Set<string> } {
  const prices = new Map<string, boolean>();
  const paying = new Set<string>();
  for (const { trade } of rows) {
    if (!trade?.ticker) continue;
    if (trade.type === "distribution") paying.add(trade.ticker);
    else if (trade.type !== "interest") prices.set(trade.ticker, (prices.get(trade.ticker) ?? true) && trade.price === 1);
  }
  const candidates = new Set([...SAVINGS_FUNDS].filter((t) => prices.has(t) || paying.has(t)));
  for (const [t, always1] of prices) if (always1) candidates.add(t);
  return { candidates, savings: new Set([...candidates].filter((t) => SAVINGS_FUNDS.has(t) || paying.has(t))) };
}

/** A savings move or interest payment, or why it can't be recorded. */
export function toSavings(trade: ParsedTrade, meta: { id: string; createdAt: number; cash: boolean }): Transaction | string {
  if (!trade.currency) return "The file needs a currency column to import savings and interest";
  const [currency, unit] = currencyUnit(trade.currency);
  const base = { id: meta.id, createdAt: meta.createdAt, date: trade.date, currency, cash: meta.cash || undefined, name: trade.ticker || undefined };
  const money = (n: number) => +(n / unit).toFixed(6);
  if (trade.type === "interest" || trade.type === "distribution") {
    return { ...base, type: "interest", amount: money(trade.amount ?? 0), interestOn: trade.type === "distribution" ? "savings" : "cash" };
  }
  const gross = trade.shares * trade.price;
  return trade.type === "buy"
    ? { ...base, type: "save", amount: money(gross + trade.fee) }
    : { ...base, type: "unsave", amount: money(gross) };
}

export function readTrades(table: Table, mapping: Mapping, order: DateOrder, decimal: DecimalMark, today: string): ImportRow[] {
  return table.rows.map(({ line, cells }) => {
    const row: ImportRow = { line, cells };
    const get = (f: Field) => (mapping[f] != null ? (cells[mapping[f]!] ?? "") : "");
    const fail = (error: string) => ({ ...row, error });
    const skip = (skipped: string) => ({ ...row, skipped });

    const shares = readNumber(get("shares"), decimal);
    let type = readType(get("type"));
    if (type === "cancelled") return skip("Cancelled trade");
    if (mapping.type == null) {
      // Without a buy/sell column, a negative quantity is a sell.
      if (!readDate(get("date"), order) || !shares) return skip("Not a trade");
      type = shares < 0 ? "sell" : "buy";
    }
    if (!type && (isInterest(get("type")) || isDistribution(get("type")))) {
      const kind = isDistribution(get("type")) ? "distribution" : "interest";
      if (mapping.amount == null) return kind === "interest" ? fail("Choose the amount column to import interest") : skip("Distribution (no amount column)");
      const amount = readNumber(get("amount"), decimal);
      if (amount == null) return fail(`Can't read the amount “${get("amount")}”`);
      if (amount <= 0) return skip("Interest charged, or nothing paid");
      const date = readDate(get("date"), order);
      if (!date) return fail(`Can't read the date “${get("date")}”`);
      if (date > today) return fail(`The date ${date} is in the future`);
      const currency = get("currency") || undefined;
      if (currency && !/^[A-Za-z]{3}$/.test(currency)) return fail(`Unknown currency “${currency}”`);
      return { ...row, trade: { type: kind, date, time: readTime(get("date")), ticker: get("symbol").toUpperCase(), shares: 0, price: 0, fee: 0, amount, currency } };
    }
    if (!type) return skip(get("type") ? `Not a buy or sell: ${get("type").slice(0, 40)}` : "Not a trade");

    // Reinvested dividends often come as two rows: the payout, then the shares it bought.
    if (!shares && /reinvest/i.test(get("type"))) return skip(`Not a buy or sell: ${get("type").slice(0, 40)}`);

    const date = readDate(get("date"), order);
    if (!date) return fail(`Can't read the date “${get("date")}”`);
    if (date > today) return fail(`The date ${date} is in the future`);
    const ticker = get("symbol").toUpperCase();
    if (!ticker) return fail("No ticker");
    if (!shares) return fail(`Can't read the number of shares “${get("shares")}”`);
    const price = readNumber(get("price"), decimal);
    if (price == null || price < 0) return fail(`Can't read the price “${get("price")}”`);
    const feeCell = get("fee");
    const fee = /\d/.test(feeCell) ? readNumber(feeCell, decimal) : 0;
    if (fee == null) return fail(`Can't read the fee “${feeCell}”`);
    const currency = get("currency") || undefined;
    if (currency && !/^[A-Za-z]{3}$/.test(currency)) return fail(`Unknown currency “${currency}”`);
    const time = readTime(get("date"));
    // Brokers show sold shares and fees as negative amounts.
    return { ...row, trade: { type, date, time, ticker, shares: Math.abs(shares), price, fee: Math.abs(fee), currency } };
  });
}

/** Other ways Yahoo may write a ticker: share classes use a dash (BRK.B, BRK/B or BRK B → BRK-B). */
export const tickerVariants = (ticker: string) => {
  const m = ticker.match(/^([A-Z]+)[./ ]([AB])$/);
  return m ? [ticker, `${m[1]}-${m[2]}`] : [ticker];
};

/** Expresses a trade in the currency its security is quoted in, or explains why it can't be. */
export function toTransaction(trade: ParsedTrade, quote: Quote, meta: { id: string; createdAt: number; cash: boolean }): Transaction | string {
  if (trade.type !== "buy" && trade.type !== "sell") return "Not a buy or sell";
  let factor = 1;
  if (trade.currency) {
    const written = trade.currency === "GBp" || trade.currency === "ZAc" ? trade.currency : trade.currency.toUpperCase();
    const [from, fromUnit] = currencyUnit(written);
    const [to, toUnit] = currencyUnit(quote.currency);
    if (from !== to) return `Price is in ${from}, but ${quote.symbol} trades in ${to}. Choose the listing you bought.`;
    factor = toUnit / fromUnit;
  }
  const scale = (n: number) => +(n * factor).toPrecision(12);
  return {
    id: meta.id, createdAt: meta.createdAt, type: trade.type, date: trade.date,
    symbol: quote.symbol, name: quote.name, quoteType: quote.quoteType, currency: quote.currency,
    shares: trade.shares, price: scale(trade.price), fee: trade.fee ? scale(trade.fee) : undefined, cash: meta.cash || undefined,
  };
}

/** Rows in the order the trades happened. Many exports list the newest first, which matters within a day. */
export function chronological<T extends { trade?: ParsedTrade }>(rows: T[]): T[] {
  const dates = rows.flatMap((r) => (r.trade ? [r.trade.date] : []));
  const newestFirst = dates.length > 1 && dates[0] > dates[dates.length - 1];
  const key = (r: T) => `${r.trade?.date ?? ""} ${r.trade?.time ?? ""}`;
  return (newestFirst ? [...rows].reverse() : [...rows]).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

const sameTrade = (t: Transaction) =>
  isSavings(t.type) ? [t.type, t.date, t.currency, t.interestOn, (t.amount ?? 0).toFixed(2)].join("|") : [t.type, t.date, t.symbol, +(t.shares ?? 0).toFixed(6), +(t.price ?? 0).toFixed(4)].join("|");

/** Ids of transactions already in the portfolio. Two identical trades in the file need two in the portfolio. */
export function findDuplicates(existing: Transaction[], incoming: Transaction[]): Set<string> {
  const left = new Map<string, number>();
  for (const t of existing) left.set(sameTrade(t), (left.get(sameTrade(t)) ?? 0) + 1);
  const out = new Set<string>();
  for (const t of incoming) {
    const n = left.get(sameTrade(t)) ?? 0;
    if (n > 0) {
      left.set(sameTrade(t), n - 1);
      out.add(t.id);
    }
  }
  return out;
}

/** Sells and savings withdrawals that stop adding up once `incoming` is added, by transaction id. */
export function newIssues(existing: Transaction[], incoming: Transaction[]): Map<string, string> {
  const before = computeLedger(existing).issues;
  return new Map([...computeLedger([...existing, ...incoming]).issues].filter(([id]) => !before.has(id)));
}

/** File bytes → text. Handles UTF-16 and older Windows encodings, which some brokers still use. */
export function decodeFile(buffer: ArrayBuffer): string {
  const b = new Uint8Array(buffer);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}
