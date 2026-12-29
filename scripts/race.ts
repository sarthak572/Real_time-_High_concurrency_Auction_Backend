// Sends many bids to one auction at the same moment, then checks the result.
// Phase 1: expected to show WRONG results. Phase 2 must make every round "ok".
//
// Terminal 1: npm run dev
// Terminal 2: npm run race

import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:3000';
const ROUNDS = 20;

async function post(path: string, body: object) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// One seller and 50 bidders, reused by every round.
const seller = (await post('/users', { name: 'seller' })).body.id;
const bidders: number[] = [];
for (let i = 0; i < 50; i++) bidders.push((await post('/users', { name: `bidder${i}` })).body.id);

async function round(amounts: number[]) {
  const endsAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const auction = (await post('/auctions', { sellerId: seller, title: 'race', startingPrice: 1000, endsAt })).body;

  // Fire every bid at once.
  const results = await Promise.all(
    amounts.map((amount, i) => post(`/auctions/${auction.id}/bids`, { bidderId: bidders[i], amount })),
  );
  const accepted = results.filter((r) => r.status === 201).map((r) => r.body.amount as number);
  const highestAccepted = Math.max(...accepted);

  const final = await (await fetch(`${BASE}/auctions/${auction.id}`)).json();
  return { accepted: accepted.length, highestAccepted, finalPrice: final.currentPrice };
}

const report: object[] = [];

// Test 1: 50 different amounts (1000..1049) in random order.
// Correct: final price equals the highest accepted bid.
for (let r = 1; r <= ROUNDS; r++) {
  const amounts = bidders.map((_, i) => 1000 + i).sort(() => Math.random() - 0.5);
  const res = await round(amounts);
  const ok = res.finalPrice === res.highestAccepted;
  console.log(`different r${r}: ${ok ? 'ok   ' : 'WRONG'}`, res);
  report.push({ test: 'different', round: r, ok, ...res });
}

// Test 2: 20 identical bids of 1000.
// Correct: exactly one is accepted.
for (let r = 1; r <= ROUNDS; r++) {
  const res = await round(Array(20).fill(1000));
  const ok = res.accepted === 1;
  console.log(`identical r${r}: ${ok ? 'ok   ' : 'WRONG'}`, res);
  report.push({ test: 'identical', round: r, ok, ...res });
}

mkdirSync('results/phase-01', { recursive: true });
const file = `results/phase-01/race-${Date.now()}.json`;
writeFileSync(file, JSON.stringify(report, null, 2));
console.log('saved', file);
