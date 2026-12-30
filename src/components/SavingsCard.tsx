import { useMemo } from "react";
import { money, pct, signedMoney } from "../lib/format";
import type { SavingsType } from "../lib/ledger";
import type { Portfolio } from "../lib/portfolio";
import { savingsSummary, type SavingsRow } from "../lib/savings";
import { today } from "../lib/usePortfolios";

interface Props {
  portfolios: Portfolio[];
  onAdd: (type: SavingsType, currency?: string) => void;
  onImport: () => void;
}

/** Interest earned on savings, kept apart from gains on investments. */
export function SavingsCard({ portfolios, onAdd, onImport }: Props) {
  const date = today();
  const summaries = useMemo(() => savingsSummary(portfolios, date), [portfolios, date]);

  if (summaries.length === 0) {
    return (
      <section className="card empty">
        <h2>No savings yet</h2>
        <p className="muted">Track money in an interest-paying account and see what it earned. Lightyear savings and interest are picked up when you import its CSV file.</p>
        <div className="row center">
          <button className="primary" onClick={() => onAdd("save")}>+ Add savings</button>
          <button onClick={onImport}>Import from CSV</button>
        </div>
      </section>
    );
  }

  const line = (r: SavingsRow, label: string) => (
    <tr key={label}>
      <td><strong>{label}</strong>{r.year === +date.slice(0, 4) && <span className="muted small"> so far</span>}</td>
      <td className="num">{money(r.averageBalance, r.currency)}</td>
      <td className={`num ${r.interest ? "delta up" : ""}`}><strong>{r.interest ? signedMoney(r.interest, r.currency) : "—"}</strong></td>
      <td className={`num ${r.returnPct ? "delta up" : ""}`}>{pct(r.returnPct, 2, true)}</td>
      <td className="num">{pct(r.yearlyRate, 2)}</td>
      <td className="num">{r.cashInterest ? signedMoney(r.cashInterest, r.currency) : "—"}</td>
    </tr>
  );

  return (
    <section className="card">
      <header className="card-head">
        <h2>Savings &amp; interest</h2>
        <div className="row wrap">
          <button onClick={() => onAdd("save", summaries[0].currency)}>Move money</button>
          <button className="primary" onClick={() => onAdd("interest", summaries[0].currency)}>+ Add interest</button>
        </div>
      </header>
      {summaries.map((s) => (
        <div key={s.currency} className="savings">
          <p>
            <strong>{money(s.balance, s.currency)}</strong> in {s.currency} savings
            {s.total.interest > 0 && <>, which has earned <strong>{money(s.total.interest, s.currency)}</strong> in interest{s.total.returnPct != null && <> ({pct(s.total.returnPct, 2, true)})</>}</>}
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Year</th>
                  <th className="num">Average balance</th>
                  <th className="num">Interest</th>
                  <th className="num">Earned</th>
                  <th className="num">Yearly rate</th>
                  <th className="num">Interest on cash</th>
                </tr>
              </thead>
              <tbody>
                {s.years.map((r) => line(r, String(r.year)))}
                {s.years.length > 1 && line(s.total, "All time")}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <p className="muted small">
        <strong>Earned</strong> is interest divided by the average balance while you had savings. <strong>Yearly rate</strong> is the
        same over a full year. Interest counts on the day it was paid, so the current month usually isn't included yet.
        <strong> Interest on cash</strong> comes from money that wasn't in savings, and isn't part of the percentages.
      </p>
    </section>
  );
}
