-- Phase 6: copy one auction from Postgres into Redis, only if it is not there yet.
--
-- Redis may already hold newer state than Postgres (bids accepted but not flushed yet).
-- A plain HSET from a slow request could put an old price back. Checking and writing
-- in one script makes that impossible: if the key exists, nothing is written.
--
-- KEYS[1]  auction hash, e.g. "auction:42"
-- ARGV     status, seller, start, price, bidder ('' = no bids), seq, ends (ms)

if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0 -- someone loaded it first: keep their (newer) state
end

redis.call('HSET', KEYS[1],
  'status', ARGV[1],
  'seller', ARGV[2],
  'start', ARGV[3],
  'price', ARGV[4],
  'bidder', ARGV[5],
  'seq', ARGV[6],
  'ends', ARGV[7])

return 1
