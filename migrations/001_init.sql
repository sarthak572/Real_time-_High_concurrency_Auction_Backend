-- Phase 1 schema. Never edit this file after it has been applied: add 002_... instead.
-- Money columns are BIGINT in paise.

CREATE TABLE users (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE auctions (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  seller_id      BIGINT NOT NULL REFERENCES users (id),
  title          TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  starting_price BIGINT NOT NULL CHECK (starting_price > 0),
  -- Equals starting_price until the first bid. highest_bidder IS NULL means "no bids yet".
  current_price  BIGINT NOT NULL,
  highest_bidder BIGINT REFERENCES users (id),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  ends_at        TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (current_price >= starting_price),
  CHECK (ends_at > created_at),
  CHECK (highest_bidder IS NULL OR highest_bidder <> seller_id)
);

-- GET /auctions?status=active, and later the job that closes auctions.
CREATE INDEX auctions_status_ends_at_idx ON auctions (status, ends_at);
-- Foreign keys are not indexed automatically in Postgres.
CREATE INDEX auctions_seller_id_idx ON auctions (seller_id);

CREATE TABLE bids (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auction_id BIGINT NOT NULL REFERENCES auctions (id),
  bidder_id  BIGINT NOT NULL REFERENCES users (id),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX bids_auction_id_idx ON bids (auction_id, id);
CREATE INDEX bids_bidder_id_idx ON bids (bidder_id);
