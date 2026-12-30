// Load test with k6. Sends requests at a fixed rate (not "as fast as possible"),
// ramps up to PEAK requests/second, holds it, then stops.
//
//   k6 run -e SCENARIO=bids_hot -e PEAK=200 loadtest/auction.js
//
// SCENARIO: reads        GET one of 100 auctions
//           bids_spread  bids spread over 100 auctions
//           bids_hot     every bid on 1 auction (one row lock for everyone)

import http from 'k6/http';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const SCENARIO = __ENV.SCENARIO || 'bids_hot';
const PEAK = Number(__ENV.PEAK || 200); // requests per second at the top
const MAX_VUS = Number(__ENV.MAX_VUS || 300); // this laptop: never above 600

// 409 (bid too low) is a normal answer, not an error.
http.setResponseCallback(http.expectedStatuses(200, 201, 409));

const accepted = new Counter('bids_accepted'); // 201
const rejected = new Counter('bids_rejected'); // 409
const failed = new Counter('bids_failed'); // anything else: 500, 503, timeout

export const options = {
  scenarios: {
    main: {
      executor: 'ramping-arrival-rate',
      exec: SCENARIO,
      timeUnit: '1s',
      startRate: 10,
      preAllocatedVUs: 50,
      maxVUs: MAX_VUS,
      stages: [
        { target: PEAK, duration: '30s' }, // ramp up
        { target: PEAK, duration: '60s' }, // hold at the peak
        { target: 0, duration: '10s' }, // ramp down
      ],
    },
  },
};

const json = { headers: { 'content-type': 'application/json' } };

// Runs once before the test: 1 seller, 100 bidders, 100 auctions.
export function setup() {
  const post = (path, body) => http.post(BASE + path, JSON.stringify(body), json).json();
  const endsAt = new Date(Date.now() + 60 * 60_000).toISOString();

  const sellerId = post('/users', { name: 'load-seller' }).id;
  const bidders = [];
  const auctions = [];
  for (let i = 0; i < 100; i++) {
    bidders.push(post('/users', { name: `load-bidder-${i}` }).id);
    auctions.push(post('/auctions', { sellerId, title: `load-${i}`, startingPrice: 1000, endsAt }).id);
  }
  return { bidders, auctions };
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];

function bid(auctionId, bidders) {
  // Amounts rise with time, so most bids are higher than the last one and get accepted.
  const amount = Date.now() * 10 + Math.floor(Math.random() * 10);
  const res = http.post(
    `${BASE}/auctions/${auctionId}/bids`,
    JSON.stringify({ bidderId: pick(bidders), amount }),
    { ...json, tags: { name: 'POST /auctions/:id/bids' } },
  );
  if (res.status === 201) accepted.add(1);
  else if (res.status === 409) rejected.add(1);
  else failed.add(1);
}

export function reads(data) {
  http.get(`${BASE}/auctions/${pick(data.auctions)}`, { tags: { name: 'GET /auctions/:id' } });
}

export function bids_spread(data) {
  bid(pick(data.auctions), data.bidders);
}

export function bids_hot(data) {
  bid(data.auctions[0], data.bidders);
}
