# Payments Ledger

A double-entry ledger API that moves money without losing, inventing or double-spending any, with a page where you can try to break it.

![The ledger's page](docs/screenshot.jpg)

## What it guarantees

| Problem | What stops it |
|---|---|
| Two payments spend the same money | Accounts are locked before their balance is checked, and a database rule refuses a balance below zero |
| A retry or double click pays twice | Every change needs an `Idempotency-Key`, saved in the same transaction as the payment |
| Money appears or disappears | The database refuses to commit a transaction whose entries don't add up to zero |
| Someone edits history | Entries can only be added. Mistakes are reversed, once at most |
| Payments block each other forever | Holds are locked first, then accounts in id order, so deadlocks can't form |
| Rounding | Whole cents everywhere, and an error instead of a number too large to be exact |

It also has holds (set money aside, then take all or part of it), and `/v1/check`, which adds everything up again from the entries.

## Run it

Needs Node 24 or newer.

```bash
npm install
npm run build
npm start             # http://localhost:8120, with a temporary PostgreSQL server
npm test              # starts one too
npm run typecheck
npm run bench
```

Set `DATABASE_URL` to use your own PostgreSQL. `PROXIES` is how many proxies of yours sit in front; it decides whose address the rate limits count.

## API

Create a book with `POST /v1/books` and send its key as `Authorization: Bearer <key>`. Every `POST` after that needs an `Idempotency-Key`.

| Request | What it does |
|---|---|
| `GET`, `POST /v1/accounts` | List or open accounts |
| `GET /v1/accounts/:id/entries` | A statement, newest first, in pages |
| `POST /v1/transactions` | Move money between two or more accounts |
| `POST /v1/transactions/:id/reverse` | Undo one by adding its opposite |
| `GET`, `POST /v1/holds` | List holds, or set money aside |
| `POST /v1/holds/:id/capture`, `/release` | Take the money, or let it go |
| `GET /v1/check` | Prove the books balance |

## Design decisions

- **Rules live in the database** ([`schema.sql`](server/schema.sql)), not only in the code, so a bug in the app can't break them.
- **Balances are stored as well as entries.** Adding up every entry on each payment gets slower for ever. The cost is two copies of the truth, which is why the check exists.
- **Row locks instead of `SERIALIZABLE`.** Each payment touches a known, small set of rows, so locking them in order avoids retry loops.
- **A refused request doesn't use up its key**, so it can be retried once there's enough money.

## Speed

Measured with `npm run bench` on an Apple silicon Mac, with the app and PostgreSQL on the same machine and 16 payments at a time. Commits wait for the disk, though macOS flushes less strictly than a Linux server would, so expect less there:

| Case | Payments per second | 99% finish within |
|---|---|---|
| 1,000 accounts | 4,650 | 7 ms |
| 2 accounts, so everyone waits for the same locks | 1,321 | 18 ms |

The second case is the real limit: one very busy account can't go faster than its lock. The usual answer is to split it into several and add them up.

## Limits

- The online demo runs a small temporary PostgreSQL server beside the app, so it forgets everything when it restarts.
- Money can't change currency. That would need an exchange account for each currency.
- Idempotency keys are kept for ever; a real service would delete old ones.
- It's a demonstration, not a licensed payment service.
