-- Phase 2: number every bid per auction: 1, 2, 3 ... with no gaps.
-- auctions.bid_count is the last number used; a new bid gets bid_count + 1.

ALTER TABLE auctions ADD COLUMN bid_count INT NOT NULL DEFAULT 0;
ALTER TABLE bids ADD COLUMN seq INT;

-- Fill in numbers for bids saved in phase 1, in the order they were inserted.
UPDATE bids b
SET seq = numbered.n
FROM (SELECT id, row_number() OVER (PARTITION BY auction_id ORDER BY id) AS n FROM bids) numbered
WHERE b.id = numbered.id;

UPDATE auctions a
SET bid_count = (SELECT count(*) FROM bids b WHERE b.auction_id = a.id);

ALTER TABLE bids ALTER COLUMN seq SET NOT NULL;

-- Two bids can never get the same number in one auction.
CREATE UNIQUE INDEX bids_auction_seq_idx ON bids (auction_id, seq);
