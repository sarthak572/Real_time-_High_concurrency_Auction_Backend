-- Phase 6: decide one bid inside Redis.
--
-- Redis runs a whole script before it runs any other command, so no other bid can
-- read or change this auction while the script runs. That is why no lock is needed.
--
-- KEYS[1]  auction hash, e.g. "auction:42"
-- KEYS[2]  the stream of accepted bids, "bids"
-- ARGV[1]  auction id
-- ARGV[2]  bidder id
-- ARGV[3]  amount in paise
-- ARGV[4]  backlog limit (BACKLOG_MAX)
--
-- The auction hash has: status, seller, start, price, bidder ('' = no bids yet), seq, ends (ms).
-- Numbers stay as the strings Node sent. Lua turns big numbers like 123456789012345 into
-- "1.2345678901234e+14" when it converts them back to text, so we never do that.

local a = redis.call('HMGET', KEYS[1], 'status', 'seller', 'start', 'price', 'bidder', 'ends')

-- Not in Redis yet: Node loads it from Postgres and calls the script again.
if a[1] == false then
  return { 'NOT_LOADED' }
end

-- Use the Redis clock, not the app's: every app server then agrees on what "now" is.
local t = redis.call('TIME') -- { seconds, microseconds }
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

if a[1] ~= 'active' or now >= tonumber(a[6]) then
  return { 'CLOSED' }
end

if a[2] == ARGV[2] then
  return { 'OWN_AUCTION' }
end

local amount = tonumber(ARGV[3])
local minimum
if a[5] == '' then
  minimum = tonumber(a[3]) -- first bid: at least the starting price
else
  minimum = tonumber(a[4]) + 1 -- later bids: more than the current price
end
if amount < minimum then
  return { 'TOO_LOW', minimum }
end

-- Too many bids still waiting to be saved to Postgres: refuse instead of filling memory.
if redis.call('XLEN', KEYS[2]) >= tonumber(ARGV[4]) then
  return { 'BACKLOG_FULL' }
end

-- Accept: give the bid the next number, update the auction, and queue the bid for Postgres.
-- All three happen together or not at all.
local seq = redis.call('HINCRBY', KEYS[1], 'seq', 1)
redis.call('HSET', KEYS[1], 'price', ARGV[3], 'bidder', ARGV[2])
redis.call('XADD', KEYS[2], '*',
  'auction', ARGV[1], 'bidder', ARGV[2], 'amount', ARGV[3], 'seq', seq, 'ts', now)

return { 'OK', seq }
