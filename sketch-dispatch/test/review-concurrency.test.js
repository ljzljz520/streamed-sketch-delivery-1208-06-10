'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { ReviewGate, ReviewError, keyOf } = require('../src/review');
const { encodeFrame } = require('../src/frames');

const SEATS = Array.from({ length: 8 }, (_, i) => ({
  rcp: (i + 1).toString(16).padStart(12, '0'),
  name: i < 2 ? '王荔' : `收件席${i}`,
  capacity: 1 << 20,
}));
const REVIEWERS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];

function seed(gate, n) {
  for (let i = 0; i < n; i++) {
    const seat = SEATS[i % SEATS.length];
    const s = i.toString(16).padStart(16, '0');
    const bytes = encodeFrame({ sid: s, rev: 0, rcp: seat.rcp, name: seat.name, pad: '并发' + i });
    gate.registerCall({ sid: s, rev: 0, rcp: seat.rcp, name: seat.name, pad: '并发' + i });
    gate.feed(bytes, { stream: 'seed-' + i });
    if (i % 7 === 0) gate.reject(keyOf(s, 0, seat.rcp), REVIEWERS[i % 6], '预拒' + i);
  }
  return n;
}

// Six reviewers pull from one shared queue concurrently. Each candidate may be
// claimed once; a second reviewer racing onto the same key must never create a
// second delivery or overturn a rejection.
test('six reviewers on one queue: exactly-once delivery, rejection stays sticky', async () => {
  const g = new ReviewGate({ seats: SEATS, capacityPerSeat: 1 << 20 });
  const N = seed(g, 600);
  const touched = new Map(); // key -> reviewer
  const races = [];

  async function reviewer(who) {
    while (true) {
      const batch = g.queue().slice(0, 25);
      if (batch.length === 0) return;
      for (const c of batch) {
        if (touched.has(c.key)) continue;
        touched.set(c.key, who);
        if (g.rejected.has(c.key)) {
          // a colleague already rejected it: approval attempt must bounce
          const out = g.approve(c.key, who);
          assert.strictEqual(out.ok, false);
          assert.strictEqual(out.reason, 'stuck-rejected');
          continue;
        }
        if (c.key.charCodeAt(17) % 3 === 0) {
          g.reject(c.key, who, '并发拒');
        } else {
          const out = g.approve(c.key, who);
          if (out.ok) races.push(out);
        }
      }
    }
  }

  await Promise.all(REVIEWERS.map((who) => reviewer(who)));

  // nothing left pending; every candidate reached a terminal state
  assert.strictEqual(g.queue().length, 0);
  const total = g.stats();
  assert.strictEqual(total.approved + total.rejected + total.superseded, N);
  // one credential per approved candidate, unique keys, each delivered once
  const keys = new Set();
  for (const m of g.manifest) {
    assert.ok(!keys.has(m.key), 'duplicate dispatch credential for ' + m.key);
    keys.add(m.key);
  }
  assert.strictEqual(keys.size, g.manifest.length);
  for (const view of Object.values(g.recipientViews())) {
    for (const o of view.originals) assert.strictEqual(o.deliveries, 1);
  }
  // rejected keys never appear in the manifest or any recipient seat
  for (const key of g.rejected) {
    assert.ok(!keys.has(key));
    const [, , rcp] = key.split(':');
    const sid = key.split(':')[0];
    assert.ok(!g.recipientViews()[rcp].originals.some((o) => o.sid === sid));
  }
});

// A genuinely contended key: all six reviewers fire the same decision in one
// microtask batch. Only one may win; the rest get the idempotent/sticky result.
test('six reviewers firing the same key in lockstep produce one outcome', async () => {
  const g = new ReviewGate({ seats: SEATS, capacityPerSeat: 1 << 20 });
  const s = '0123456789abcdef';
  const bytes = encodeFrame({ sid: s, rev: 0, rcp: SEATS[3].rcp, name: '抢单', pad: 'x' });
  g.registerCall({ sid: s, rev: 0, rcp: SEATS[3].rcp, name: '抢单', pad: 'x' });
  g.feed(bytes, { stream: 'one' });
  const key = keyOf(s, 0, SEATS[3].rcp);

  const outs = await Promise.all(REVIEWERS.map((who) => Promise.resolve().then(() => g.approve(key, who))));
  const wins = outs.filter((o) => o.ok && !o.duplicated);
  const dups = outs.filter((o) => o.ok && o.duplicated);
  assert.strictEqual(wins.length, 1);
  assert.strictEqual(wins.length + dups.length, 6);
  assert.strictEqual(g.manifest.length, 1);
  assert.strictEqual(g.recipientViews()[SEATS[3].rcp].originals[0].deliveries, 1);

  // same for rejection: one rejection, every later approve bounces
  const s2 = 'fedcba9876543210';
  const b2 = encodeFrame({ sid: s2, rev: 0, rcp: SEATS[4].rcp, name: '抢拒', pad: 'y' });
  g.registerCall({ sid: s2, rev: 0, rcp: SEATS[4].rcp, name: '抢拒', pad: 'y' });
  g.feed(b2, { stream: 'two' });
  const key2 = keyOf(s2, 0, SEATS[4].rcp);
  await Promise.all(REVIEWERS.map((who, i) =>
    Promise.resolve().then(() => (i === 0 ? g.reject(key2, who) : g.approve(key2, who)))));
  assert.strictEqual(g.candidates.get(key2).state, 'rejected');
  assert.strictEqual(g.manifest.filter((m) => m.key === key2).length, 0);
  for (const who of REVIEWERS) {
    const out = g.approve(key2, who);
    assert.strictEqual(out.reason, 'stuck-rejected');
  }
});

test('concurrent reassign then approve lands at exactly one final seat', async () => {
  const g = new ReviewGate({ seats: SEATS, capacityPerSeat: 1 << 20 });
  const s = 'aaaa5555aaaa5555';
  const bytes = encodeFrame({ sid: s, rev: 0, rcp: SEATS[0].rcp, name: '王荔', pad: 'z' });
  g.registerCall({ sid: s, rev: 0, rcp: SEATS[0].rcp, name: '王荔', pad: 'z' });
  g.feed(bytes, { stream: 'r' });
  const k0 = keyOf(s, 0, SEATS[0].rcp);
  const k1 = keyOf(s, 0, SEATS[1].rcp);

  await Promise.all([
    Promise.resolve().then(() => g.reassign(k0, SEATS[1].rcp, 'r1')).catch((e) => e),
    Promise.resolve().then(() => g.approve(k0, 'r2')).catch((e) => e),
  ]);
  // whichever order the microtasks ran, the final state is internally consistent
  const c0 = g.candidates.get(k0);
  if (c0.state === 'approved') {
    assert.strictEqual(g.manifest.length, 1);
    assert.strictEqual(g.manifest[0].rcp, SEATS[0].rcp);
    assert.throws(() => g.reassign(k0, SEATS[1].rcp, 'r3'), ReviewError);
  } else {
    assert.strictEqual(c0.state, 'superseded');
    assert.strictEqual(g.candidates.get(k1).state, 'pending');
    g.approve(k1, 'r3');
    assert.strictEqual(g.manifest[0].rcp, SEATS[1].rcp);
  }
  assert.strictEqual(g.manifest.length, 1);
});
