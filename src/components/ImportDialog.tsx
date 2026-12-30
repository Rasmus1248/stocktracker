import { useEffect, useMemo, useRef, useState } from "react";
import type { Quote } from "../../shared/types";
import { api } from "../lib/api";
import { money, num } from "../lib/format";
import {
  chronological, decodeFile, detectDateOrder, detectDecimalMark, FIELDS, findDuplicates, findSavings, newIssues, readTable, readTrades,
  tickerVariants, toSavings, toTransaction, type DateOrder, type DecimalMark, type Field, type Mapping,
} from "../lib/importCsv";
import { delistedSymbol, isSavings, type Transaction } from "../lib/ledger";
import type { Portfolio } from "../lib/portfolio";
import { newId, today } from "../lib/usePortfolios";
import { useAsync } from "../lib/useAsync";
import { SearchBox } from "./SearchBox";
import { TRADE_CURRENCIES } from "./TradeDialog";
import { TX_LABEL } from "./TransactionsCard";

const FIELD_LABEL: Record<Field, string> = {
  date: "Date", type: "Buy / sell", symbol: "Ticker", shares: "Shares", price: "Price per share", fee: "Fee", currency: "Currency", amount: "Amount (interest)",
};
const REQUIRED: Field[] = ["date", "symbol", "shares", "price"];
const MAX_BYTES = 5_000_000;

interface Props {
  portfolios: Portfolio[];
  portfolioId: string;
  onImport: (portfolioId: string, txs: Transaction[]) => void;
  onUndo: (portfolioId: string, ids: string[]) => void;
  onClose: () => void;
}

async function loadQuotes(symbols: string[]) {
  const out: Record<string, Quote> = {};
  for (let i = 0; i < symbols.length; i += 50) {
    for (const q of await api.quotes(symbols.slice(i, i + 50))) out[q.symbol.toUpperCase()] = q;
  }
  return out;
}

export function ImportDialog({ portfolios, portfolioId: initialPortfolio, onImport, onUndo, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);

  const [portfolioId, setPortfolioId] = useState(initialPortfolio);
  const portfolio = portfolios.find((p) => p.id === portfolioId) ?? portfolios[0];
  const [pasted, setPasted] = useState("");
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  const [fileError, setFileError] = useState("");
  const [batch] = useState(() => ({ id: newId(), createdAt: Date.now() }));
  const [done, setDone] = useState<Transaction[] | null>(null);

  // What the user changed; everything else follows from the file.
  const [mappingEdits, setMappingEdits] = useState<Partial<Record<Field, number | null>>>({});
  const [orderEdit, setOrder] = useState<DateOrder>();
  const [decimalEdit, setDecimal] = useState<DecimalMark>();
  const [symbols, setSymbols] = useState<Record<string, string>>({});
  const [savingsEdits, setSavingsEdits] = useState<Record<string, boolean>>({});
  const [delistedEdits, setDelistedEdits] = useState<Record<string, { on: boolean; name?: string; currency?: string }>>({});
  const [changing, setChanging] = useState<string>();
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [settle, setSettle] = useState<boolean>();
  const cash = settle ?? portfolio.transactions.some((t) => t.type === "deposit");

  const open = (content: string, name: string) => {
    setMappingEdits({});
    setOrder(undefined);
    setDecimal(undefined);
    setSymbols({});
    setSavingsEdits({});
    setDelistedEdits({});
    setChanging(undefined);
    setTicks({});
    setText(content);
    setSource(name);
  };
  const openFile = async (file: File | undefined) => {
    if (!file) return;
    setFileError("");
    if (file.size > MAX_BYTES) return setFileError("That file is larger than 5 MB. Export a shorter period.");
    const buffer = await file.arrayBuffer();
    const [a, b] = new Uint8Array(buffer);
    if (a === 0x50 && b === 0x4b) return setFileError("That's an Excel file. Save it as CSV and choose it again.");
    const content = decodeFile(buffer);
    if (!content.trim()) return setFileError("That file is empty.");
    open(content, file.name);
  };

  const table = useMemo(() => (text ? readTable(text) : null), [text]);
  const mapping = useMemo(() => {
    const m: Mapping = {};
    for (const f of FIELDS) {
      const edit = mappingEdits[f];
      const i = edit === undefined ? table?.mapping[f] : (edit ?? undefined);
      if (i != null) m[f] = i;
    }
    return m;
  }, [table, mappingEdits]);
  const missing = REQUIRED.filter((f) => mapping[f] == null);

  const detected = useMemo(() => {
    const column = (f: Field) => (mapping[f] == null || !table ? [] : table.rows.map((r) => r.cells[mapping[f]!] ?? ""));
    return { order: detectDateOrder(column("date")), decimal: detectDecimalMark([...column("shares"), ...column("price"), ...column("fee"), ...column("amount")]) };
  }, [table, mapping]);
  const order = orderEdit ?? detected.order;
  const decimal = decimalEdit ?? detected.decimal;

  const rows = useMemo(
    () => (table && missing.length === 0 && order && decimal ? readTrades(table, mapping, order, decimal, today()) : []),
    [table, mapping, missing.length, order, decimal],
  );
  const failed = rows.filter((r) => r.error);
  const { candidates, savings: detectedSavings } = useMemo(() => findSavings(rows), [rows]);
  const inSavings = (ticker: string) => candidates.has(ticker) && (savingsEdits[ticker] ?? detectedSavings.has(ticker));
  // Payouts from anything but savings are dividends, which aren't imported.
  const isPayout = (r: (typeof rows)[number]) => r.trade?.type === "distribution" && !inSavings(r.trade.ticker);
  const skipped = rows.filter((r) => r.skipped || isPayout(r));
  const tradeRows = chronological(rows.filter((r) => r.trade && !isPayout(r)));
  const tickers = [...new Set(tradeRows.filter((r) => r.trade!.type !== "interest").map((r) => r.trade!.ticker))].sort();

  /** Stand-in for a quote if the ticker is marked as delisted here, or was in an earlier import. */
  const delistedQuote = (ticker: string): Quote | undefined => {
    const symbol = delistedSymbol(ticker);
    const known = portfolio.transactions.find((t) => t.symbol === symbol && (t.type === "buy" || t.type === "sell"));
    const edit = delistedEdits[ticker];
    if (!ticker || !(edit?.on ?? !!known)) return undefined;
    const inFile = tradeRows.find((r) => r.trade!.ticker === ticker && r.trade!.currency)?.trade!.currency;
    const currency = known?.currency ?? (inFile && (/^(GBp|ZAc)$/.test(inFile) ? inFile : inFile.toUpperCase())) ?? edit?.currency ?? portfolio.baseCurrency;
    return { symbol, name: known?.name ?? (edit?.name?.trim() || ticker), quoteType: "EQUITY", currency, exchange: "", price: 0 };
  };
  const setDelisted = (ticker: string, change: { on?: boolean; name?: string; currency?: string }) =>
    setDelistedEdits((s) => ({ ...s, [ticker]: { ...(s[ticker] ?? { on: true }), ...change } }));

  const wanted = [...new Set([...tickers.filter((t) => !inSavings(t) && !delistedQuote(t)).flatMap(tickerVariants), ...Object.values(symbols)])].filter((s) => !s.includes(",")).sort();
  const quotes = useAsync(wanted.length ? wanted.join(",") : null, () => loadQuotes(wanted));
  const quoteFor = (ticker: string): Quote | undefined => {
    const gone = delistedQuote(ticker);
    if (gone) return gone;
    const options = symbols[ticker] ? [symbols[ticker].toUpperCase()] : tickerVariants(ticker);
    return options.map((s) => quotes.data?.[s]).find(Boolean);
  };

  const entries = tradeRows.map((row, i) => {
    const trade = row.trade!;
    const saving = trade.type === "interest" || inSavings(trade.ticker);
    const quote = saving ? undefined : quoteFor(trade.ticker);
    const id = `${batch.id}-${row.line}`;
    const meta = { id, createdAt: batch.createdAt + i, cash };
    const tx = saving ? toSavings(trade, meta) : quote ? toTransaction(trade, quote, meta) : `Security “${trade.ticker}” not found`;
    return typeof tx === "string" ? { id, trade, saving, problem: tx } : { id, trade, saving, tx };
  });
  const ready = entries.flatMap((e) => (e.tx ? [e.tx] : []));
  const duplicates = findDuplicates(portfolio.transactions, ready);
  const isTicked = (tx: Transaction) => ticks[tx.id] ?? !duplicates.has(tx.id);
  const chosen = ready.filter(isTicked);
  const issues = newIssues(portfolio.transactions, chosen);
  const unmatched = quotes.loading ? 0 : entries.filter((e) => !e.tx && !e.saving).length;
  const interest: Record<string, number> = {};
  for (const t of chosen) if (t.type === "interest") interest[t.currency] = (interest[t.currency] ?? 0) + t.amount!;

  /** Untick sells and savings withdrawals until everything left adds up. */
  const leaveOutSells = () => {
    let keep = chosen;
    for (let bad = issues; bad.size > 0; bad = newIssues(portfolio.transactions, keep)) {
      const [id] = bad.keys();
      // If a sell already in the portfolio breaks, an imported sell before it used up its shares.
      const broken = portfolio.transactions.find((t) => t.id === id);
      const drop = broken ? keep.filter((t) => t.type === broken.type && t.symbol === broken.symbol && (t.symbol || t.currency === broken.currency) && t.date <= broken.date).at(-1)?.id : id;
      if (!drop) break;
      keep = keep.filter((t) => t.id !== drop);
    }
    const kept = new Set(keep.map((t) => t.id));
    setTicks((prev) => ({ ...prev, ...Object.fromEntries(chosen.filter((t) => !kept.has(t.id)).map((t) => [t.id, false])) }));
  };

  const columnName = (i: number) => table?.header?.[i] || `Column ${i + 1}${table?.rows[0]?.cells[i] ? ` (${table.rows[0].cells[i].slice(0, 20)})` : ""}`;
  const describe = (txs: Transaction[]) => {
    const savings = txs.filter((t) => isSavings(t.type)).length;
    const parts = [txs.length - savings > 0 && plural(txs.length - savings, "trade"), savings > 0 && plural(savings, "savings row")];
    return parts.filter(Boolean).join(" and ") || "0 trades";
  };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  return (
    <dialog ref={ref} className="dialog import" onClose={onClose}>
      <div className="dialog-body">
        <header className="row between">
          <h2>Import trades</h2>
          <button className="ghost" onClick={onClose} aria-label="Close">✕</button>
        </header>

        {done ? (
          <>
            <p role="status">Added {describe(done)} to “{portfolio.name}”.</p>
            <div className="row end">
              <button onClick={() => { onUndo(portfolio.id, done.map((t) => t.id)); setDone(null); }}>Undo import</button>
              <button className="primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : !table ? (
          <>
            <label>
              CSV file from your broker
              <input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" onChange={(e) => void openFile(e.target.files?.[0])} />
            </label>
            {fileError && <p className="error small" role="alert">{fileError}</p>}
            <label>
              Or paste rows: date, buy/sell, ticker, shares, price, fee
              <textarea rows={6} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={"2024-01-15, buy, AAPL, 10, 185.50, 1\n2024-06-03, sell, AAPL, 4, 194, 1"} />
            </label>
            <div className="row end">
              <button onClick={onClose}>Cancel</button>
              <button className="primary" disabled={!pasted.trim()} onClick={() => open(pasted, "Pasted rows")}>Continue</button>
            </div>
          </>
        ) : (
          <>
            <div className="row wrap">
              <span><strong>{source}</strong> <button className="link" onClick={() => { setText(""); setFileError(""); }}>Choose another</button></span>
              {portfolios.length > 1 && (
                <label className="inline">
                  Add to
                  <select value={portfolio.id} onChange={(e) => { setPortfolioId(e.target.value); setTicks({}); }}>
                    {portfolios.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              )}
            </div>

            <section>
              <h3>Columns</h3>
              <div className="import-columns">
                {FIELDS.map((f) => (
                  <label key={f}>
                    {FIELD_LABEL[f]}
                    <select value={mapping[f] ?? ""} onChange={(e) => setMappingEdits((m) => ({ ...m, [f]: e.target.value === "" ? null : Number(e.target.value) }))}>
                      <option value="">{REQUIRED.includes(f) ? "Choose…" : f === "type" ? "None (minus = sell)" : "None"}</option>
                      {Array.from({ length: table.columns }, (_, i) => <option key={i} value={i}>{columnName(i)}</option>)}
                    </select>
                  </label>
                ))}
                <label>
                  Dates like 03/04
                  <select value={order ?? ""} onChange={(e) => setOrder(e.target.value as DateOrder)}>
                    {!order && <option value="" disabled>Choose…</option>}
                    <option value="dmy">3 April (day first)</option>
                    <option value="mdy">4 March (month first)</option>
                  </select>
                </label>
                <label>
                  Numbers like
                  <select value={decimal ?? ""} onChange={(e) => setDecimal(e.target.value as DecimalMark)}>
                    {!decimal && <option value="" disabled>Choose…</option>}
                    <option value=".">1,234.56</option>
                    <option value=",">1.234,56</option>
                  </select>
                </label>
              </div>
              {missing.length > 0 && <p className="warn small">Choose the column for: {missing.map((f) => FIELD_LABEL[f].toLowerCase()).join(", ")}.</p>}
              {!order && <p className="warn small">The dates in this file can be read as day first or month first. Choose which one it is.</p>}
              {!decimal && <p className="warn small">Numbers in this file such as “1,234” could be thousands or decimals. Choose which format it uses.</p>}
            </section>

            {tickers.length > 0 && (
              <section>
                <h3>Securities</h3>
                <p className="muted small">Check that each ticker matched the right company and exchange. Old tickers can now belong to another company, so mark companies that no longer trade as delisted.</p>
                {quotes.error && <p className="error small" role="alert">Couldn't look up tickers: {quotes.error}</p>}
                <ul className="import-securities">
                  {tickers.map((t) => {
                    if (inSavings(t)) {
                      return (
                        <li key={t} className="row">
                          <strong>{t}</strong>
                          <span className="grow muted">Savings: imported as money in savings, with its interest</span>
                          <button className="link" onClick={() => setSavingsEdits((s) => ({ ...s, [t]: false }))}>Not savings</button>
                        </li>
                      );
                    }
                    const gone = delistedQuote(t);
                    if (gone) {
                      const known = portfolio.transactions.some((x) => x.symbol === gone.symbol);
                      const inFile = tradeRows.some((r) => r.trade!.ticker === t && r.trade!.currency);
                      return (
                        <li key={t}>
                          <div className="row wrap">
                            <strong>{t}</strong>
                            <span className="grow muted">Delisted{known ? ` · ${gone.name}` : ""} · {gone.currency}</span>
                            {!known && <input aria-label={`Company name for ${t}`} placeholder="Company name (optional)" maxLength={80} value={delistedEdits[t]?.name ?? ""} onChange={(e) => setDelisted(t, { name: e.target.value })} />}
                            {!known && !inFile && (
                              <select aria-label={`Currency for ${t}`} value={gone.currency} onChange={(e) => setDelisted(t, { currency: e.target.value })}>
                                {[...new Set([gone.currency, ...TRADE_CURRENCIES])].map((c) => <option key={c} value={c}>{c === "GBp" ? "GBp (pence)" : c}</option>)}
                              </select>
                            )}
                            <button className="link" onClick={() => setDelisted(t, { on: false })}>Not delisted</button>
                          </div>
                        </li>
                      );
                    }
                    const q = quoteFor(t);
                    return (
                      <li key={t}>
                        <div className="row">
                          <strong>{t}</strong>
                          <span className={`grow ${q || quotes.loading ? "muted" : "error"}`}>
                            {q ? `${q.symbol !== t ? `${q.symbol} · ` : ""}${q.name} · ${q.exchange} · ${q.currency}` : quotes.loading ? "Looking up…" : "Not found"}
                          </span>
                          {candidates.has(t) && <button className="link" onClick={() => setSavingsEdits((s) => ({ ...s, [t]: true }))}>It's savings</button>}
                          {!quotes.loading && t && <button className="link" onClick={() => { setDelisted(t, { on: true }); setChanging(undefined); }}>Delisted</button>}
                          <button className="link" onClick={() => setChanging(changing === t ? undefined : t)}>{changing === t ? "Cancel" : q ? "Change" : "Find"}</button>
                        </div>
                        {changing === t && (
                          <SearchBox autoFocus initialQuery={t} onSelect={(r) => { setSymbols((s) => ({ ...s, [t]: r.symbol })); setChanging(undefined); }} />
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            {rows.length > 0 && entries.length === 0 && <p className="warn">No buys, sells or interest found. Check that the columns above are right.</p>}
            {entries.some((e) => !e.saving) && (
              <section>
                <h3>Trades</h3>
                <div className="import-preview">
                  <table>
                    <thead>
                      <tr>
                        <th aria-label="Import" /><th>Date</th><th>Type</th><th>Security</th>
                        <th className="num">Shares</th><th className="num">Price</th><th className="num">Fee</th>
                      </tr>
                    </thead>
                    <tbody>
                      {entries.filter((e) => !e.saving).map(({ id, trade, tx, problem }) => {
                        const issue = tx && issues.get(tx.id);
                        const note = problem ? (quotes.loading ? undefined : problem) : issue;
                        return (
                          <tr key={id} className={note ? "has-issue" : ""}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Import ${trade.type} ${trade.ticker} ${trade.date}`}
                                disabled={!tx}
                                checked={!!tx && isTicked(tx)}
                                onChange={(e) => setTicks((s) => ({ ...s, [id]: e.target.checked }))}
                              />
                            </td>
                            <td className="nowrap">{trade.date}</td>
                            <td><span className={`tx-type ${trade.type}`}>{trade.type === "buy" ? "Buy" : "Sell"}</span></td>
                            <td>
                              <span className="sym">{tx?.symbol ?? trade.ticker}</span>
                              {tx && duplicates.has(tx.id) && <div className="muted small">Already in this portfolio</div>}
                              {note && <div className="error small">{note}</div>}
                            </td>
                            <td className="num">{num(trade.shares, 6)}</td>
                            <td className="num">{tx ? money(tx.price, tx.currency) : num(trade.price, 4)}</td>
                            <td className="num">{tx?.fee ? money(tx.fee, tx.currency) : trade.fee ? num(trade.fee) : "—"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {entries.some((e) => e.saving) && (
              <section>
                <h3>Savings and interest</h3>
                <p className="muted small import-savings-note">
                  Kept apart from your trades, under the Savings tab.
                  {Object.keys(interest).length > 0 && <> Interest in this file: <strong>{Object.entries(interest).map(([c, v]) => money(v, c)).join(" + ")}</strong>, after fees.</>}
                </p>
                <div className="import-preview">
                  <table>
                    <thead>
                      <tr><th aria-label="Import" /><th>Date</th><th>Type</th><th>From</th><th className="num">Amount</th></tr>
                    </thead>
                    <tbody>
                      {entries.filter((e) => e.saving).map(({ id, trade, tx, problem }) => {
                        const note = problem ?? (tx && issues.get(tx.id));
                        return (
                          <tr key={id} className={note ? "has-issue" : ""}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Import ${tx ? TX_LABEL[tx.type] : trade.type} ${trade.date}`}
                                disabled={!tx}
                                checked={!!tx && isTicked(tx)}
                                onChange={(e) => setTicks((s) => ({ ...s, [id]: e.target.checked }))}
                              />
                            </td>
                            <td className="nowrap">{trade.date}</td>
                            <td><span className={`tx-type ${tx?.type ?? ""}`}>{tx ? TX_LABEL[tx.type] : trade.type}</span></td>
                            <td>
                              {trade.ticker || "Uninvested cash"}
                              {tx && duplicates.has(tx.id) && <div className="muted small">Already in this portfolio</div>}
                              {note && <div className="error small">{note}</div>}
                            </td>
                            <td className="num">{tx ? money(tx.amount, tx.currency) : num(trade.amount ?? trade.shares * trade.price)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {failed.length > 0 && (
              <details open>
                <summary className="error">{plural(failed.length, "row")} couldn't be read and won't be imported</summary>
                <ul className="small">{failed.map((r) => <li key={r.line}>Line {r.line}: {r.error}</li>)}</ul>
              </details>
            )}
            {skipped.length > 0 && (
              <details>
                <summary className="muted">{plural(skipped.length, "row")} skipped (not a buy, sell or interest)</summary>
                <ul className="small muted">{skipped.map((r) => <li key={r.line}>Line {r.line}: {r.skipped ?? `Payout from ${r.trade!.ticker}`}</li>)}</ul>
              </details>
            )}
            {unmatched > 0 && <p className="warn small">{plural(unmatched, "trade")} will be left out until the security is matched above, or marked as delisted.</p>}
            {issues.size > 0 && (
              <p className="warn small" role="alert">
                {plural(issues.size, "row")} would sell or take out more than this portfolio held{[...issues.keys()].some((id) => portfolio.transactions.some((t) => t.id === id)) ? ", including one already recorded" : ""}.
                Earlier buys or savings may be missing from this file.{" "}
                <button className="link" onClick={leaveOutSells}>Leave out rows that don't add up</button>
              </p>
            )}

            <label className="check">
              <input type="checkbox" checked={cash} onChange={(e) => setSettle(e.target.checked)} />
              Pay for buys and savings from the cash balance, and add sell proceeds and interest to it
            </label>
            <div className="row end">
              <button onClick={onClose}>Cancel</button>
              <button
                className="primary"
                disabled={chosen.length === 0 || issues.size > 0 || quotes.loading}
                onClick={() => { onImport(portfolio.id, chosen); setDone(chosen); }}
              >
                {quotes.loading ? "Looking up tickers…" : `Import ${describe(chosen)}`}
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
