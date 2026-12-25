-- The rules that must never break are kept here, not only in the code, so a bug
-- in the app (or a person with a SQL prompt) can't lose or invent money.
-- Amounts are whole cents. A positive entry adds to an account, a negative one takes away.

CREATE TABLE IF NOT EXISTS books (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash   text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS accounts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_id         uuid NOT NULL REFERENCES books,
  name            text NOT NULL,
  currency        text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  may_go_negative boolean NOT NULL DEFAULT false,
  balance         bigint NOT NULL DEFAULT 0,
  held            bigint NOT NULL DEFAULT 0 CHECK (held >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (book_id, name),
  CONSTRAINT enough_money CHECK (may_go_negative OR balance >= held),
  -- Stays inside what JavaScript can count exactly.
  CONSTRAINT countable CHECK (abs(balance) <= 9000000000000000)
);

CREATE TABLE IF NOT EXISTS transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_id     uuid NOT NULL REFERENCES books,
  description text NOT NULL,
  -- Unique, so a transaction can be reversed once at most, however many ask at the same time.
  reverses    uuid UNIQUE REFERENCES transactions,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions,
  account_id     uuid NOT NULL REFERENCES accounts,
  amount         bigint NOT NULL CHECK (amount <> 0),
  balance_after  bigint NOT NULL,
  UNIQUE (transaction_id, account_id)
);
CREATE INDEX IF NOT EXISTS entries_by_account ON entries (account_id, id DESC);

CREATE TABLE IF NOT EXISTS holds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_id        uuid NOT NULL REFERENCES books,
  from_account   uuid NOT NULL REFERENCES accounts,
  to_account     uuid NOT NULL REFERENCES accounts CHECK (to_account <> from_account),
  amount         bigint NOT NULL CHECK (amount > 0),
  description    text NOT NULL,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'captured', 'released', 'expired')),
  expires_at     timestamptz NOT NULL,
  transaction_id uuid REFERENCES transactions,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'captured') = (transaction_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS holds_due ON holds (expires_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS holds_by_book ON holds (book_id, created_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  book_id      uuid NOT NULL REFERENCES books,
  key          text NOT NULL,
  request_hash text NOT NULL,
  -- json, not jsonb, which would reorder the fields of a repeated answer.
  response     json,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, key)
);

-- Every transaction balances to zero in each currency. Checked at commit, once all its entries are in.
CREATE OR REPLACE FUNCTION check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tx uuid;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN tx := NEW.id; ELSE tx := NEW.transaction_id; END IF;
  IF (SELECT count(*) FROM entries WHERE transaction_id = tx) < 2 OR EXISTS (
    SELECT 1 FROM entries e JOIN accounts a ON a.id = e.account_id
    WHERE e.transaction_id = tx GROUP BY a.currency HAVING sum(e.amount) <> 0
  ) THEN
    RAISE EXCEPTION 'transaction % does not balance', tx USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% can only be added to. Reverse the transaction instead.', TG_TABLE_NAME;
END $$;

DROP TRIGGER IF EXISTS balanced ON transactions;
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON transactions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_balanced();
-- Also on entries, or some could be added to a transaction after it was committed.
DROP TRIGGER IF EXISTS balanced ON entries;
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_balanced();

DROP TRIGGER IF EXISTS permanent ON transactions;
CREATE TRIGGER permanent BEFORE UPDATE OR DELETE OR TRUNCATE ON transactions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
DROP TRIGGER IF EXISTS permanent ON entries;
CREATE TRIGGER permanent BEFORE UPDATE OR DELETE OR TRUNCATE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
