import "@fontsource-variable/public-sans";
import "./styles.css";
import { StrictMode, useCallback, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import * as api from "./api.ts";
import type { Account, Check, Entry, Hold } from "./api.ts";
import { money, readMoney } from "./money.ts";

type Said = { good: boolean; text: string } | null;
const time = new Intl.DateTimeFormat("en-ZA", { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" });
const problem = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong.");

function App() {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [holds, setHolds] = useState<Hold[]>([]);
  const [check, setCheck] = useState<Check | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const refresh = useCallback(async () => {
    const [a, h, c] = await Promise.all([api.accounts(), api.holds(), api.check()]);
    setAccounts(a); setHolds(h); setCheck(c); setVersion((v) => v + 1);
  }, []);
  const load = useCallback(() => {
    setFailed(null);
    api.start().then(refresh).catch((e) => setFailed(problem(e)));
  }, [refresh]);
  useEffect(load, [load]);

  if (failed) return <main className="alone"><h1>Payments Ledger</h1><p role="alert">{failed}</p><button className="main" onClick={load}>Try again</button></main>;
  if (!accounts) return <main className="alone"><h1>Payments Ledger</h1><p role="status">Opening your accounts. The free server can take a minute to wake up.</p></main>;

  const current = accounts.find((a) => a.id === chosen) ?? accounts.find((a) => a.name === "Thandi") ?? accounts[0]!;
  const nameOf = (id: string) => accounts.find((a) => a.id === id)?.name ?? "Unknown";
  return (
    <>
      <header>
        <h1>Payments Ledger</h1>
        <p>Practice money, on real accounting rules. Try to break it.</p>
        {check && (
          <p className={check.ok ? "verdict good" : "verdict bad"} role="status">
            {check.ok ? `Books balance: ${check.entries} entries add up to ${money(0)}` : `Books don't balance: ${check.wrong.map((w) => w.name).join(", ")}`}
          </p>
        )}
      </header>
      <main>
        <section aria-label="Accounts" className="accounts">
          {accounts.map((a) => (
            <button key={a.id} aria-pressed={a.id === current.id} onClick={() => setChosen(a.id)}>
              <span>{a.name}</span>
              <strong>{money(a.balance)}</strong>
              <small>{a.held ? `${money(a.held)} on hold` : a.mayGoNegative ? "Where deposits come from" : "All available"}</small>
            </button>
          ))}
        </section>
        <div className="columns">
          <Statement key={current.id} account={current} version={version} onChange={refresh} />
          <div className="side">
            <PayForm accounts={accounts} from={current} onChange={refresh} />
            <Holds holds={holds.filter((h) => h.status === "active")} nameOf={nameOf} onChange={refresh} />
            <Attacks accounts={accounts} onChange={refresh} />
          </div>
        </div>
      </main>
      <footer>
        <a href="https://github.com/ZMMaliwa/payments-ledger">Read the code</a>
        <button className="link" onClick={() => api.startAgain().then(refresh).catch((e) => setFailed(problem(e)))}>Start again with new accounts</button>
      </footer>
    </>
  );
}

function Statement({ account, version, onChange }: { account: Account; version: number; onChange: () => Promise<void> }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    api.entries(account.id).then((p) => { if (current) { setEntries(p.entries); setNext(p.next); } }, (e) => current && setSaid({ good: false, text: problem(e) }));
    return () => { current = false; };
  }, [account.id, version]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true); setSaid(null);
    try { await work(); } catch (e) { setSaid({ good: false, text: problem(e) }); }
    setBusy(false);
  };
  return (
    <section className="card statement" aria-labelledby="statement">
      <h2 id="statement">{account.name}</h2>
      <Note said={said} />
      {entries?.length === 0 && <p>No payments yet.</p>}
      {!!entries?.length && (
        <table>
          <thead><tr><th>Payment</th><th className="n">Amount</th><th className="n">Balance</th><th><span className="sr">Reverse</span></th></tr></thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{e.description}<small>{time.format(new Date(e.createdAt))}</small></td>
                <td className={e.amount > 0 ? "n in" : "n"}>{e.amount > 0 ? "+" : ""}{money(e.amount)}</td>
                <td className="n">{money(e.balanceAfter)}</td>
                <td className="n">{e.reversed ? <small>Reversed</small> : !e.reverses && (
                  <button className="link" disabled={busy} aria-label={`Reverse ${e.description}, ${money(e.amount)}`} onClick={() => act(async () => { await api.reverse(e.transactionId); await onChange(); })}>Reverse</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && <button disabled={busy} onClick={() => act(async () => { const p = await api.entries(account.id, next); setEntries([...entries!, ...p.entries]); setNext(p.next); })}>Show older payments</button>}
    </section>
  );
}

function PayForm({ accounts, from, onChange }: { accounts: Account[]; from: Account; onChange: () => Promise<void> }) {
  const others = accounts.filter((a) => a.id !== from.id);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const target = others.find((a) => a.id === to) ?? others.find((a) => a.name === "Corner Shop") ?? others[0]!;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const holding = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "hold";
    const cents = readMoney(amount);
    if (cents === null) return setSaid({ good: false, text: "Enter an amount, like 49.99." });
    setBusy(true); setSaid(null);
    try {
      await (holding ? api.hold : api.pay)(from.id, target.id, cents, description.trim() || "Payment");
      setSaid({ good: true, text: holding ? `${money(cents)} is on hold for ${target.name}.` : `Paid ${money(cents)} to ${target.name}.` });
      setAmount(""); setDescription("");
      await onChange();
    } catch (e) { setSaid({ good: false, text: problem(e) }); }
    setBusy(false);
  };
  return (
    <form className="card" onSubmit={submit}>
      <h2>Pay from {from.name}</h2>
      <label>To<select value={target.id} onChange={(e) => setTo(e.target.value)}>{others.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      <label>Amount in rand<input inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="49.99" /></label>
      <label>What it's for<input maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Groceries" /></label>
      <div className="row"><button className="main" value="pay" disabled={busy}>Pay now</button><button value="hold" disabled={busy}>Put on hold</button></div>
      <Note said={said} />
    </form>
  );
}

function Holds({ holds, nameOf, onChange }: { holds: Hold[]; nameOf: (id: string) => string; onChange: () => Promise<void> }) {
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const settle = async (hold: Hold, how: "capture" | "release") => {
    setBusy(true); setSaid(null);
    try { await api.settle(hold.id, how); } catch (e) { setSaid({ good: false, text: problem(e) }); }
    await onChange().catch(() => {});
    setBusy(false);
  };
  if (!holds.length && !said) return null;
  return (
    <section className="card" aria-labelledby="holds">
      <h2 id="holds">On hold</h2>
      <Note said={said} />
      <ul>{holds.map((h) => (
        <li key={h.id}>
          <p><strong>{money(h.amount)}</strong> {nameOf(h.from)} to {nameOf(h.to)}<small>{h.description}. Runs out {time.format(new Date(h.expiresAt))}</small></p>
          <div className="row"><button disabled={busy} onClick={() => settle(h, "capture")}>Take the money</button><button disabled={busy} onClick={() => settle(h, "release")}>Let it go</button></div>
        </li>
      ))}</ul>
    </section>
  );
}

/** The two classic ways payment systems lose money, run against the live server. */
function Attacks({ accounts, onChange }: { accounts: Account[]; onChange: () => Promise<void> }) {
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const thandi = accounts.find((a) => a.name === "Thandi")!, shop = accounts.find((a) => a.name === "Corner Shop")!, bank = accounts.find((a) => a.name === "Bank")!;
  const run = async (work: () => Promise<Said>) => {
    setBusy(true); setSaid(null);
    try { setSaid(await work()); } catch (e) { setSaid({ good: false, text: problem(e) }); }
    await onChange().catch(() => {});
    setBusy(false);
  };
  const enough = async (cents: number) => { if (thandi.available < cents) await api.pay(bank.id, thandi.id, cents - thandi.available, "Top up for the test"); return Math.max(cents, thandi.available); };

  const doubleSpend = () => run(async () => {
    const all = await enough(10_000);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => api.pay(thandi.id, shop.id, all, "Spend it all")));
    const paid = results.filter((r) => r.status === "fulfilled").length;
    const refused = results.filter((r) => r.status === "rejected" && r.reason instanceof api.ApiError && r.reason.code === "not_enough_money").length;
    if (paid + refused < 10) return { good: false, text: `${10 - paid - refused} requests didn't get through, so this proves nothing. Try again.` };
    return { good: paid === 1, text: `Thandi tried to spend the same ${money(all)} 10 times at once. ${paid} went through, ${refused} were refused.` };
  });
  const doubleClick = () => run(async () => {
    await enough(5_000);
    const key = crypto.randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => api.pay(thandi.id, shop.id, 5_000, "Impatient clicking", key)));
    const paid = new Set(results.map((r) => r.data.id)).size;
    return { good: paid === 1, text: `The same ${money(5_000)} payment was sent 10 times at once. Thandi paid ${paid === 1 ? "once" : `${paid} times`}.` };
  });
  return (
    <section className="card" aria-labelledby="attacks">
      <h2 id="attacks">Try to break it</h2>
      <div className="row"><button disabled={busy} onClick={doubleSpend}>Spend the same money 10 times</button><button disabled={busy} onClick={doubleClick}>Click Pay 10 times</button></div>
      <Note said={said} />
    </section>
  );
}

const Note = ({ said }: { said: Said }) => <p role="status" className={said ? `note ${said.good ? "good" : "bad"}` : "sr"}>{said?.text}</p>;

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
