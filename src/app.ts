import Fastify, { type FastifyError } from 'fastify';
import { z, ZodError } from 'zod';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { logger } from './logger.ts';

export const app = Fastify({ loggerInstance: logger });

// ---------- Errors: every error response is { error, message } ----------

app.setErrorHandler((err: FastifyError, req, reply) => {
  if (err instanceof AppError) {
    return reply.status(err.statusCode).send({ error: err.code, message: err.message });
  }
  if (err instanceof ZodError) {
    return reply.status(400).send({ error: 'BAD_REQUEST', message: z.prettifyError(err) });
  }
  if (err.statusCode && err.statusCode < 500) {
    // Fastify's own errors, e.g. malformed JSON.
    return reply.status(err.statusCode).send({ error: 'BAD_REQUEST', message: err.message });
  }
  // Waited too long: for a row lock (55P03), for a statement (57014), or for a free
  // pool connection. Answer quickly with 503 instead of hanging.
  if (err.code === '55P03' || err.code === '57014' || err.message.includes('timeout exceeded when trying to connect')) {
    req.log.warn({ event: 'db.timeout', code: err.code });
    return reply.status(503).send({ error: 'DB_BUSY', message: 'Database is busy, try again' });
  }
  req.log.error({ event: 'request.failed', err });
  return reply.status(500).send({ error: 'INTERNAL', message: 'Internal server error' });
});

app.setNotFoundHandler((req, reply) => {
  reply.status(404).send({ error: 'NOT_FOUND', message: `No route ${req.method} ${req.url}` });
});

// ---------- Input shapes ----------

const id = z.number().int().positive();
const paise = z.number().int().positive(); // money is whole paise, never a float
const idParam = z.object({ id: z.coerce.number().int().positive() });

// pg gives BIGINT as a string, so convert on purpose here.
function toAuction(row: any) {
  return {
    id: Number(row.id),
    sellerId: Number(row.seller_id),
    title: row.title,
    startingPrice: Number(row.starting_price),
    currentPrice: Number(row.current_price),
    highestBidder: row.highest_bidder === null ? null : Number(row.highest_bidder),
    status: row.status,
    bidCount: row.bid_count, // INT, so pg already gives a number
    endsAt: row.ends_at,
    createdAt: row.created_at,
  };
}

// ---------- Health ----------

// Live: the process is running.
app.get('/health/live', async () => ({ status: 'ok' }));

// Ready: we can serve traffic, which needs the database.
app.get('/health/ready', async (_req, reply) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  } catch {
    return reply.status(503).send({ error: 'DB_UNAVAILABLE', message: 'Database is not reachable' });
  }
});

// ---------- Users ----------

app.post('/users', async (req, reply) => {
  const body = z.object({ name: z.string().trim().min(1).max(100) }).parse(req.body);
  const { rows } = await pool.query('INSERT INTO users (name) VALUES ($1) RETURNING *', [body.name]);
  return reply.status(201).send({ id: Number(rows[0].id), name: rows[0].name });
});

// ---------- Auctions ----------

app.post('/auctions', async (req, reply) => {
  const body = z
    .object({ sellerId: id, title: z.string().trim().min(1).max(200), startingPrice: paise, endsAt: z.iso.datetime() })
    .parse(req.body);

  if (new Date(body.endsAt) <= new Date()) {
    throw new AppError(400, 'BAD_REQUEST', 'endsAt must be in the future');
  }
  const seller = await pool.query('SELECT 1 FROM users WHERE id = $1', [body.sellerId]);
  if (seller.rowCount === 0) {
    throw new AppError(404, 'SELLER_NOT_FOUND', `User ${body.sellerId} does not exist`);
  }

  const { rows } = await pool.query(
    `INSERT INTO auctions (seller_id, title, starting_price, current_price, ends_at)
     VALUES ($1, $2, $3, $3, $4) RETURNING *`,
    [body.sellerId, body.title, body.startingPrice, body.endsAt],
  );
  return reply.status(201).send(toAuction(rows[0]));
});

app.get('/auctions', async () => {
  const { rows } = await pool.query('SELECT * FROM auctions ORDER BY id DESC LIMIT 50');
  return rows.map(toAuction);
});

app.get('/auctions/:id', async (req) => {
  const { id } = idParam.parse(req.params);
  const { rows } = await pool.query('SELECT * FROM auctions WHERE id = $1', [id]);
  if (rows.length === 0) {
    throw new AppError(404, 'AUCTION_NOT_FOUND', `Auction ${id} does not exist`);
  }
  return toAuction(rows[0]);
});

// ---------- Bids ----------
// PHASE 2, version B: one SQL statement. The UPDATE changes the auction only if
// every rule holds, and the INSERT saves the bid only if the UPDATE matched a row.
// One statement is atomic on its own: both happen, or neither does.

app.post('/auctions/:id/bids', async (req, reply) => {
  const { id: auctionId } = idParam.parse(req.params);
  const { bidderId, amount } = z.object({ bidderId: id, amount: paise }).parse(req.body);

  let result;
  try {
    result = await pool.query(
      `WITH updated AS (
         UPDATE auctions
         SET current_price = $2, highest_bidder = $3, bid_count = bid_count + 1
         WHERE id = $1
           AND status = 'active'
           AND ends_at > now()
           AND seller_id <> $3
           AND $2 >= CASE WHEN highest_bidder IS NULL THEN starting_price  -- first bid
                          ELSE current_price + 1                           -- later bids
                     END
         RETURNING id, bid_count
       )
       INSERT INTO bids (auction_id, bidder_id, amount, seq)
       SELECT id, $3, $2, bid_count FROM updated
       RETURNING id, seq`,
      [auctionId, amount, bidderId],
    );
  } catch (err: any) {
    // The foreign key on bidder_id rejects a user that does not exist.
    if (err.code === '23503') {
      throw new AppError(404, 'BIDDER_NOT_FOUND', `User ${bidderId} does not exist`);
    }
    throw err;
  }

  if (result.rowCount === 0) {
    // Nothing was updated, so a rule failed. Read the auction to find out which one.
    const { rows } = await pool.query(
      `SELECT status, ends_at > now() AS open, seller_id, starting_price, current_price, highest_bidder
       FROM auctions WHERE id = $1`,
      [auctionId],
    );
    const auction = rows[0];
    if (!auction) {
      throw new AppError(404, 'AUCTION_NOT_FOUND', `Auction ${auctionId} does not exist`);
    }
    if (auction.status !== 'active' || !auction.open) {
      throw new AppError(409, 'AUCTION_CLOSED', 'This auction is not accepting bids');
    }
    if (Number(auction.seller_id) === bidderId) {
      throw new AppError(403, 'OWN_AUCTION', 'You cannot bid on your own auction');
    }
    const minimum = auction.highest_bidder === null
      ? Number(auction.starting_price)
      : Number(auction.current_price) + 1;
    throw new AppError(409, 'BID_TOO_LOW', `Bid must be at least ${minimum}`);
  }

  const bid = result.rows[0];
  req.log.info({ event: 'bid.accepted', auctionId, bidderId, amount, seq: bid.seq });
  return reply.status(201).send({ id: Number(bid.id), auctionId, bidderId, amount, seq: bid.seq });
});
