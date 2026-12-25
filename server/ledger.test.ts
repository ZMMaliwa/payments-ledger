import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { openEmbedded, type Db } from "./db.ts";
import { Ledger, type Account } from "./ledger.ts";
import { startPostgres } from "./testDb.ts";

const id = () => randomUUID();
const code = (promise: Promise<unknown>) => promise.then(() => "ok", (e: { code?: string }) => e.code);

describe.each(["PostgreSQL server", "embedded"])("%s", (kind) => {
  let db: Db, stop: () => Promise<void>, ledger: Ledger, book: string;
  let world: Account, ann: Account, ben: Account;

  beforeAll(async () => {
    if (kind === "embedded") {
      db = await openEmbedded();
      stop = () => db.close();
    } else ({ db, stop } = await startPostgres());
    ledger = new Ledger(db);
  }, 60_000);
  afterAll(() => stop?.());

  const open = async (name: string, currency = "ZAR", mayGoNegative = false) =>
    (await ledger.createAccount(book, id(), { name, currency, mayGoNegative })).result;
  const pay = (from: Account, to: Account, amount: number, key = id()) =>
    ledger.post(book, key, { description: "Pay", entries: [{ accountId: from.id, amount: -amount }, { accountId: to.id, amount }] });
  const now = async (a: Account) => (await ledger.accounts(book)).find((x) => x.id === a.id)!;

  beforeEach(async () => {
    book = (await ledger.createBook()).id;
    world = await open("World", "ZAR", true);
    ann = await open("Ann");
    ben = await open("Ben");
    await pay(world, ann, 10_000);
  });

  test("a payment moves money and keeps a running balance", async () => {
    await pay(ann, ben, 2_500);
    expect([(await now(ann)).balance, (await now(ben)).balance]).toEqual([7_500, 2_500]);
    const { entries } = await ledger.statement(book, ann.id, null, 10);
    expect(entries.map((e) => [e.amount, e.balanceAfter])).toEqual([[-2_500, 7_500], [10_000, 10_000]]);
    expect(await ledger.check(book)).toMatchObject({ ok: true, entries: 4 });
  });

  test("refuses to overspend, unbalance, mix currencies or repeat an account, and changes nothing", async () => {
    const usd = await open("Dollars", "USD");
    const post = (entries: { accountId: string; amount: number }[]) => code(ledger.post(book, id(), { description: "x", entries }));
    expect(await code(pay(ann, ben, 10_001))).toBe("not_enough_money");
    expect(await post([{ accountId: ann.id, amount: -5 }, { accountId: ben.id, amount: 4 }])).toBe("not_balanced");
    expect(await post([{ accountId: ann.id, amount: -5 }, { accountId: usd.id, amount: 5 }])).toBe("mixed_currencies");
    expect(await post([{ accountId: ann.id, amount: -5 }, { accountId: ann.id, amount: 5 }])).toBe("repeated_account");
    expect((await now(ann)).balance).toBe(10_000);
    expect((await ledger.check(book)).entries).toBe(2);
  });

  test("50 payments at once can't spend the same money twice", async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => code(pay(ann, ben, 1_000))));
    expect(results.filter((r) => r === "ok")).toHaveLength(10);
    expect(results.filter((r) => r === "not_enough_money")).toHaveLength(40);
    expect([(await now(ann)).balance, (await now(ben)).balance]).toEqual([0, 10_000]);
  });

  test("the same request sent 20 times at once pays once, and all get the same answer", async () => {
    const key = id();
    const answers = await Promise.all(Array.from({ length: 20 }, () => pay(ann, ben, 100, key)));
    expect(answers.filter((a) => !a.repeated)).toHaveLength(1);
    expect(new Set(answers.map((a) => JSON.stringify(a.result))).size).toBe(1);
    expect((await now(ben)).balance).toBe(100);
    expect(await code(pay(ann, ben, 200, key))).toBe("key_reused");
  });

  test("a refused request can be retried with the same key", async () => {
    const key = id();
    expect(await code(pay(ben, ann, 100, key))).toBe("not_enough_money");
    await pay(ann, ben, 100);
    expect((await pay(ben, ann, 100, key)).repeated).toBe(false);
  });

  test("payments both ways between the same accounts never deadlock", async () => {
    await pay(ann, ben, 5_000);
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => code(i % 2 ? pay(ann, ben, 10) : pay(ben, ann, 10))));
    expect(new Set(results)).toEqual(new Set(["ok"]));
    expect(await ledger.check(book)).toMatchObject({ ok: true });
  });

  test("a transaction can be reversed once, even when 10 ask at the same time", async () => {
    const paid = (await pay(ann, ben, 700)).result;
    const results = await Promise.all(Array.from({ length: 10 }, () => code(ledger.reverse(book, id(), paid.id))));
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "already_reversed")).toHaveLength(9);
    expect((await now(ann)).balance).toBe(10_000);
  });

  test("held money can't be spent, and a part capture frees the rest", async () => {
    const hold = (await ledger.hold(book, id(), { from: ann.id, to: ben.id, amount: 8_000, description: "Order", seconds: 60 })).result;
    expect(await now(ann)).toMatchObject({ balance: 10_000, held: 8_000, available: 2_000 });
    expect(await code(pay(ann, ben, 2_001))).toBe("not_enough_money");
    expect(await code(ledger.capture(book, id(), hold.id, 8_001))).toBe("more_than_held");
    expect((await ledger.capture(book, id(), hold.id, 6_000)).result.status).toBe("captured");
    expect(await now(ann)).toMatchObject({ balance: 4_000, held: 0 });
    expect(await code(ledger.release(book, id(), hold.id))).toBe("hold_not_active");
    expect((await ledger.check(book)).ok).toBe(true);
  });

  test("a hold that runs out frees its money once, and can't be captured late", async () => {
    const hold = (await ledger.hold(book, id(), { from: ann.id, to: ben.id, amount: 500, description: "Order", seconds: 0 })).result;
    expect(await code(ledger.capture(book, id(), hold.id, null))).toBe("hold_not_active");
    const counts = await Promise.all([ledger.expireHolds(), ledger.expireHolds()]);
    expect(counts[0] + counts[1]).toBe(1);
    expect((await now(ann)).held).toBe(0);
  });

  test("one book can't see or use another's accounts", async () => {
    const other = (await ledger.createBook()).id;
    expect(await code(ledger.statement(other, ann.id, null, 10))).toBe("account_not_found");
    expect(await code(ledger.post(other, id(), { description: "x", entries: [{ accountId: ann.id, amount: -1 }, { accountId: ben.id, amount: 1 }] }))).toBe("account_not_found");
  });

  test("the database itself refuses to change history or save an unbalanced transaction", async () => {
    await expect(db.query("UPDATE entries SET amount = 1")).rejects.toThrow(/only be added to/);
    await expect(db.query("DELETE FROM transactions")).rejects.toThrow(/only be added to/);
    await expect(db.query("INSERT INTO transactions (book_id, description) VALUES ($1, 'empty')", [book])).rejects.toThrow(/does not balance/);
    await expect(db.query("UPDATE accounts SET balance = -1 WHERE id = $1", [ann.id])).rejects.toThrow(/enough_money/);
  });

  test("the check finds a balance that was tampered with", async () => {
    await db.query("UPDATE accounts SET balance = balance + 1 WHERE id = $1", [ann.id]);
    expect(await ledger.check(book)).toMatchObject({ ok: false, wrong: [{ name: "Ann", problem: "balance" }] });
  });

  test("statement pages never skip or repeat an entry", async () => {
    for (let i = 0; i < 6; i++) await pay(ann, ben, 1);
    const seen: number[] = [];
    for (let before: number | null = null; ; ) {
      const page = await ledger.statement(book, ann.id, before, 3);
      seen.push(...page.entries.map((e) => e.id));
      if (page.next === null) break;
      before = page.next;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });
});
