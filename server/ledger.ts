import { createHash, randomBytes } from "node:crypto";
import type { Db, Queries } from "./db.ts";
import { LedgerError } from "./errors.ts";

export interface Account {
  id: string;
  name: string;
  currency: string;
  mayGoNegative: boolean;
  /** Whole cents, like every amount here. */
  balance: number;
  /** Promised to active holds, so it can't be spent. */
  held: number;
  available: number;
}
export interface Line { accountId: string; amount: number }
export interface Transaction { id: string; description: string; reverses: string | null; createdAt: string; entries: (Line & { balanceAfter: number })[] }
export interface Hold {
  id: string; from: string; to: string; amount: number; description: string;
  status: "active" | "captured" | "released" | "expired"; expiresAt: string; transactionId: string | null;
}

const ACCOUNT = `id, name, currency, may_go_negative AS "mayGoNegative", balance, held, balance - held AS available`;
const HOLD = `id, from_account AS "from", to_account AS "to", amount, description, status, expires_at AS "expiresAt", transaction_id AS "transactionId"`;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sqlState = (error: unknown) => (error as { code?: string } | null)?.code;
const constraint = (error: unknown) => (error as { constraint?: string } | null)?.constraint;

/** JSON with its keys in order, so the same request always hashes the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

export class Ledger {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // ─── Books: one customer's own set of accounts ────────────────────────────

  /** The key is shown once. Only its hash is kept, so a leaked database opens nothing. */
  async createBook(): Promise<{ id: string; key: string }> {
    const key = `book_${randomBytes(24).toString("base64url")}`;
    const [book] = await this.db.query<{ id: string }>("INSERT INTO books (key_hash) VALUES ($1) RETURNING id", [sha256(key)]);
    return { id: book!.id, key };
  }

  async bookForKey(key: string): Promise<string | null> {
    const [book] = await this.db.query<{ id: string }>("SELECT id FROM books WHERE key_hash = $1", [sha256(key)]);
    return book?.id ?? null;
  }

  // ─── Reading ──────────────────────────────────────────────────────────────

  accounts(book: string): Promise<Account[]> {
    return this.db.query<Account>(`SELECT ${ACCOUNT} FROM accounts WHERE book_id = $1 ORDER BY created_at, name`, [book]);
  }

  holds(book: string): Promise<Hold[]> {
    return this.db.query<Hold>(`SELECT ${HOLD} FROM holds WHERE book_id = $1 ORDER BY created_at DESC LIMIT 50`, [book]);
  }

  /**
   * An account's entries, newest first. Pages follow entry ids: an account is
   * locked before its entries get their ids, so within one account the ids are
   * in the order things happened and no page can skip or repeat one.
   */
  async statement(book: string, accountId: string, before: number | null, limit: number) {
    await this.mustOwn(book, accountId);
    const rows = await this.db.query<{ id: number; transactionId: string; amount: number; balanceAfter: number; description: string; reverses: string | null; reversed: boolean; createdAt: string }>(
      `SELECT e.id, t.id AS "transactionId", e.amount, e.balance_after AS "balanceAfter", t.description, t.reverses,
              EXISTS (SELECT 1 FROM transactions r WHERE r.reverses = t.id) AS reversed, t.created_at AS "createdAt"
       FROM entries e JOIN transactions t ON t.id = e.transaction_id
       WHERE e.account_id = $1 AND ($2::bigint IS NULL OR e.id < $2) ORDER BY e.id DESC LIMIT $3`,
      [accountId, before, limit + 1],
    );
    const entries = rows.slice(0, limit);
    return { entries, next: rows.length > limit ? entries.at(-1)!.id : null };
  }

  private async mustOwn(book: string, accountId: string) {
    const found = await this.db.query("SELECT 1 FROM accounts WHERE id = $1 AND book_id = $2", [accountId, book]);
    if (!found.length) throw new LedgerError(404, "account_not_found", "That account doesn't exist.");
  }

  /** Adds everything up again from the entries, and compares it with the balances we keep. */
  check(book: string) {
    // One snapshot for every query, so payments made meanwhile can't look like mistakes.
    return this.db.transaction(async (q) => {
      const [counts] = await q.query<{ accounts: number; entries: number }>(
        `SELECT count(DISTINCT a.id) AS accounts, count(e.id) AS entries FROM accounts a LEFT JOIN entries e ON e.account_id = a.id WHERE a.book_id = $1`, [book]);
      const totals = await q.query<{ currency: string; total: number }>(
        `SELECT currency, sum(balance)::bigint AS total FROM accounts WHERE book_id = $1 GROUP BY currency ORDER BY currency`, [book]);
      const wrong = await q.query<{ name: string; problem: string }>(
        `SELECT a.name, CASE WHEN a.balance <> coalesce(e.total, 0) THEN 'balance' ELSE 'held' END AS problem
         FROM accounts a
         LEFT JOIN (SELECT account_id, sum(amount) AS total FROM entries GROUP BY account_id) e ON e.account_id = a.id
         LEFT JOIN (SELECT from_account, sum(amount) AS total FROM holds WHERE status = 'active' GROUP BY from_account) h ON h.from_account = a.id
         WHERE a.book_id = $1 AND (a.balance <> coalesce(e.total, 0) OR a.held <> coalesce(h.total, 0))`, [book]);
      return { ok: wrong.length === 0 && totals.every((t) => t.total === 0), ...counts!, totals, wrong };
    }, "REPEATABLE READ");
  }

  // ─── Changing ─────────────────────────────────────────────────────────────

  createAccount(book: string, key: string, input: { name: string; currency: string; mayGoNegative: boolean }) {
    return this.once(book, key, ["account", input], async (q) => {
      const [account] = await q.query<Account>(
        `INSERT INTO accounts (book_id, name, currency, may_go_negative) VALUES ($1, $2, $3, $4)
         ON CONFLICT (book_id, name) DO NOTHING RETURNING ${ACCOUNT}`,
        [book, input.name, input.currency, input.mayGoNegative],
      );
      if (!account) throw new LedgerError(409, "name_taken", `There's already an account called ${input.name}.`);
      return account;
    });
  }

  post(book: string, key: string, input: { description: string; entries: Line[] }) {
    return this.once(book, key, ["post", input], (q) => this.write(q, book, input.description, input.entries));
  }

  /** Puts a transaction right by adding its opposite. The original stays on record. */
  reverse(book: string, key: string, transactionId: string) {
    return this.once(book, key, ["reverse", transactionId], async (q) => {
      const [original] = await q.query<{ description: string; reverses: string | null }>(
        "SELECT description, reverses FROM transactions WHERE id = $1 AND book_id = $2", [transactionId, book]);
      if (!original) throw new LedgerError(404, "transaction_not_found", "That transaction doesn't exist.");
      if (original.reverses) throw new LedgerError(409, "is_a_reversal", "A reversal can't be reversed. Post the payment again instead.");
      const lines = await q.query<Line>(`SELECT account_id AS "accountId", -amount AS amount FROM entries WHERE transaction_id = $1`, [transactionId]);
      // Once the accounts are locked, any reversal that got here first is visible.
      await this.lock(q, book, lines.map((l) => l.accountId));
      const done = await q.query("SELECT 1 FROM transactions WHERE reverses = $1", [transactionId]);
      if (done.length) throw new LedgerError(409, "already_reversed", "This transaction was already reversed.");
      return this.write(q, book, `Reversal: ${original.description}`.slice(0, 200), lines, transactionId);
    });
  }

  /** Sets money aside without moving it, as a shop does when you order. */
  hold(book: string, key: string, input: { from: string; to: string; amount: number; description: string; seconds: number }) {
    return this.once(book, key, ["hold", input], async (q) => {
      const accounts = await this.lock(q, book, [input.from, input.to]);
      const from = accounts.get(input.from)!;
      if (from.currency !== accounts.get(input.to)!.currency) throw mixedCurrencies();
      if (!from.mayGoNegative && from.available < input.amount) throw tooLittle(from);
      await q.query("UPDATE accounts SET held = held + $2 WHERE id = $1", [input.from, input.amount]);
      const [hold] = await q.query<Hold>(
        `INSERT INTO holds (book_id, from_account, to_account, amount, description, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING ${HOLD}`,
        [book, input.from, input.to, input.amount, input.description, input.seconds],
      );
      return hold!;
    });
  }

  /** Takes all or part of the money that was set aside. Whatever is left becomes spendable again. */
  capture(book: string, key: string, holdId: string, amount: number | null) {
    return this.once(book, key, ["capture", holdId, amount], async (q) => {
      const hold = await this.takeHold(q, book, holdId);
      const take = amount ?? hold.amount;
      if (take > hold.amount) throw new LedgerError(422, "more_than_held", "That's more than was held.");
      await this.lock(q, book, [hold.from, hold.to]);
      await q.query("UPDATE accounts SET held = held - $2 WHERE id = $1", [hold.from, hold.amount]);
      const transaction = await this.write(q, book, hold.description, [
        { accountId: hold.from, amount: -take },
        { accountId: hold.to, amount: take },
      ]);
      const [done] = await q.query<Hold>(`UPDATE holds SET status = 'captured', transaction_id = $2 WHERE id = $1 RETURNING ${HOLD}`, [holdId, transaction.id]);
      return done!;
    });
  }

  release(book: string, key: string, holdId: string) {
    return this.once(book, key, ["release", holdId], async (q) => {
      const hold = await this.takeHold(q, book, holdId);
      return this.letGo(q, hold, "released");
    });
  }

  /** Frees money from holds nobody captured in time. Safe to run on several servers at once. */
  async expireHolds(): Promise<number> {
    let count = 0;
    for (;;) {
      const done = await this.db.transaction(async (q) => {
        // Skips any hold being captured right now, instead of waiting for it.
        const [hold] = await q.query<Hold>(
          `SELECT ${HOLD} FROM holds WHERE status = 'active' AND expires_at <= now() ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
        return hold ? this.letGo(q, hold, "expired") : null;
      });
      if (!done) return count;
      count++;
    }
  }

  private async letGo(q: Queries, hold: Hold, status: "released" | "expired"): Promise<Hold> {
    await q.query("UPDATE accounts SET held = held - $2 WHERE id = $1", [hold.from, hold.amount]);
    const [done] = await q.query<Hold>(`UPDATE holds SET status = $2 WHERE id = $1 RETURNING ${HOLD}`, [hold.id, status]);
    return done!;
  }

  /** Locks a hold that can still be used. Holds are always locked before accounts, so the two can't deadlock. */
  private async takeHold(q: Queries, book: string, id: string): Promise<Hold> {
    const [hold] = await q.query<Hold & { late: boolean }>(
      `SELECT ${HOLD}, expires_at <= now() AS late FROM holds WHERE id = $1 AND book_id = $2 FOR UPDATE`, [id, book]);
    if (!hold) throw new LedgerError(404, "hold_not_found", "That hold doesn't exist.");
    if (hold.status !== "active" || hold.late) {
      throw new LedgerError(409, "hold_not_active", `This hold was already ${hold.status === "active" ? "expired" : hold.status}.`);
    }
    return hold;
  }

  /** Locks accounts in id order. Everyone using the same order is what rules out deadlocks. */
  private async lock(q: Queries, book: string, ids: string[]): Promise<Map<string, Account>> {
    const rows = await q.query<Account>(
      `SELECT ${ACCOUNT} FROM accounts WHERE book_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [book, ids]);
    if (rows.length !== new Set(ids).size) throw new LedgerError(404, "account_not_found", "One of those accounts doesn't exist.");
    return new Map(rows.map((a) => [a.id, a]));
  }

  private async write(q: Queries, book: string, description: string, lines: Line[], reverses: string | null = null): Promise<Transaction> {
    const accounts = await this.lock(q, book, lines.map((l) => l.accountId));
    if (accounts.size !== lines.length) throw new LedgerError(422, "repeated_account", "Each account can appear only once.");
    const totals = new Map<string, number>();
    for (const line of lines) {
      const { currency } = accounts.get(line.accountId)!;
      totals.set(currency, (totals.get(currency) ?? 0) + line.amount);
    }
    if ([...totals.values()].some((total) => total !== 0)) {
      throw totals.size > 1 ? mixedCurrencies() : new LedgerError(422, "not_balanced", "The entries must add up to zero.");
    }
    for (const line of lines) {
      const account = accounts.get(line.accountId)!;
      if (line.amount < 0 && !account.mayGoNegative && account.available + line.amount < 0) throw tooLittle(account);
    }

    const [transaction] = await q.query<Omit<Transaction, "entries">>(
      `INSERT INTO transactions (book_id, description, reverses) VALUES ($1, $2, $3) RETURNING id, description, reverses, created_at AS "createdAt"`,
      [book, description, reverses],
    );
    const entries = await q.query<Line & { balanceAfter: number }>(
      `WITH lines AS (SELECT * FROM unnest($2::uuid[], $3::bigint[]) AS l(account_id, amount)),
            moved AS (UPDATE accounts a SET balance = a.balance + l.amount FROM lines l WHERE a.id = l.account_id RETURNING a.id, l.amount, a.balance)
       INSERT INTO entries (transaction_id, account_id, amount, balance_after) SELECT $1, id, amount, balance FROM moved
       RETURNING account_id AS "accountId", amount, balance_after AS "balanceAfter"`,
      [transaction!.id, lines.map((l) => l.accountId), lines.map((l) => l.amount)],
    );
    return { ...transaction!, entries };
  }

  /**
   * Does `work` once for each key, however often the request arrives. The key is
   * saved in the same transaction as the work, so there's never one without the
   * other. A second request with the same key waits at the INSERT for the first
   * to finish, then gets the first one's answer. A refused request saves nothing,
   * so the same key can be tried again, say once there's enough money.
   */
  private async once<T>(book: string, key: string, request: unknown, work: (q: Queries) => Promise<T>): Promise<{ result: T; repeated: boolean }> {
    const hash = sha256(canonical(request));
    try {
      return await this.db.transaction(async (q) => {
        const isNew = await q.query(
          "INSERT INTO idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1", [book, key, hash]);
        if (!isNew.length) {
          const [saved] = await q.query<{ request_hash: string; response: T }>(
            "SELECT request_hash, response FROM idempotency_keys WHERE book_id = $1 AND key = $2", [book, key]);
          if (saved!.request_hash !== hash) {
            throw new LedgerError(422, "key_reused", "This Idempotency-Key was already used for a different request.");
          }
          return { result: saved!.response, repeated: true };
        }
        // As it will be read back, so the first answer and a repeated one are identical.
        const result = JSON.parse(JSON.stringify(await work(q))) as T;
        await q.query("UPDATE idempotency_keys SET response = $3 WHERE book_id = $1 AND key = $2", [book, key, JSON.stringify(result)]);
        return { result, repeated: false };
      });
    } catch (error) {
      if (constraint(error) === "transactions_reverses_key") {
        throw new LedgerError(409, "already_reversed", "This transaction was already reversed.");
      }
      if (constraint(error) === "countable") throw new LedgerError(422, "too_large", "That would make a balance too large.");
      if (sqlState(error) === "55P03") throw new LedgerError(503, "busy", "This account is very busy. Try again with the same key.");
      throw error;
    }
  }
}

const mixedCurrencies = () => new LedgerError(422, "mixed_currencies", "Money can't move between accounts in different currencies.");
const tooLittle = (account: Account) => new LedgerError(422, "not_enough_money", `${account.name} doesn't have enough money available.`);
