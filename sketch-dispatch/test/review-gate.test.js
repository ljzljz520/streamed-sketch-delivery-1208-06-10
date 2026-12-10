'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { ReviewGate, ReviewError, keyOf } = require('../src/review');
const ref = require('../fixtures/review-reference');
const { encodeFrame } = require('../src/frames');

const SEATS = [
  { rcp: 'a1b2c3d4e5f6', name: '王荔', capacity: 12 },
  { rcp: '0f9e8d7c6b5a', name: '王荔', capacity: 12 },
  { rcp: '112233445566', name: '陈砚', capacity: 80 },
];
const A = SEATS[0];
const B = SEATS[1];

function gate(capacityPerSeat = 64) {
  return new ReviewGate({ seats: SEATS, capacityPerSeat });
}

function feedFrame(g, seat, sid, rev = 0, name = '王荔', pad = '草图', stream = 'default') {
  const bytes = encodeFrame({ sid, rev, rcp: seat.rcp, name, pad });
  g.registerCall({ sid, rev, rcp: seat.rcp, name, pad });
  const evs = g.feed(bytes, { stream });
  return { bytes, evs };
}

const sid = (s) => s.padStart(16, '0');

// --- no dispatch record without an approval ---------------------------------
test('half-spoken recommendation, unapproved and rejected sketches never dispatch', () => {
  const g = gate();
  const s1 = sid('a1');
  const s2 = sid('a2');
  const s3 = sid('a3');
  const bytes1 = encodeFrame({ sid: s1, rev: 0, rcp: A.rcp, name: '王荔', pad: '半截' });
  const cut = Math.floor(bytes1.length * 0.4);
  g.feed(bytes1.subarray(0, cut), { stream: 'call-1' });
  feedFrame(g, B, s2, 0, '陈砚', '等批');
  feedFrame(g, A, s3, 0, '王荔', '拒掉我');

  assert.strictEqual(g.queue().length, 2, 'only complete frames join the queue');
  assert.strictEqual(g.manifest.length, 0);
  assert.deepStrictEqual(g.recipientViews()[A.rcp].originals, []);
  assert.deepStrictEqual(g.recipientViews()[B.rcp].originals, []);

  g.reject(keyOf(s3, 0, A.rcp), 'r1', 'not good enough');
  assert.strictEqual(g.queue().length, 1, 'rejected left the queue');
  assert.strictEqual(g.manifest.length, 0, 'rejection creates no dispatch record');

  // completing the half frame still leaves everything unapproved
  g.feed(bytes1.subarray(cut), { stream: 'call-1' });
  assert.strictEqual(g.queue().length, 2);
  assert.strictEqual(g.manifest.length, 0);
  for (const view of Object.values(g.recipientViews())) assert.deepStrictEqual(view.originals, []);
});

test('approve produces exactly one dispatch credential and one delivered original', () => {
  const g = gate();
  const s = sid('b1');
  feedFrame(g, A, s, 0, '王荔', '山石');
  const key = keyOf(s, 0, A.rcp);
  const out = g.approve(key, '审核者·甲');
  assert.strictEqual(out.ok, true);
  assert.strictEqual(g.manifest.length, 1);
  const m = g.manifest[0];
  assert.strictEqual(m.reviewer, '审核者·甲');
  assert.strictEqual(m.sid, s);
  assert.strictEqual(m.rcp, A.rcp);
  const held = g.recipientViews()[A.rcp].originals;
  assert.strictEqual(held.length, 1);
  assert.strictEqual(held[0].sid, s);
  assert.strictEqual(held[0].payload, '山石');
  // approving twice is idempotent, never a second delivery
  const again = g.approve(key, '审核者·甲');
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.duplicated, true);
  assert.strictEqual(g.manifest.length, 1);
  assert.strictEqual(g.recipientViews()[A.rcp].originals[0].deliveries, 1);
});

test('rejection is sticky: late approval, re-fed frame and late tail cannot release it', () => {
  const g = gate();
  const s = sid('c1');
  const { bytes } = feedFrame(g, A, s, 0, '王荔', '被拒');
  const key = keyOf(s, 0, A.rcp);
  g.reject(key, 'r2');
  assert.ok(g.rejected.has(key));

  const late = g.approve(key, 'r3');
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.reason, 'stuck-rejected');
  assert.strictEqual(g.manifest.length, 0, 'late approval released nothing');

  // whole frame re-arrives out of order after the rejection
  g.feed(bytes, { stream: 'late-refeed' });
  assert.strictEqual(g.candidates.get(key).state, 'rejected');
  assert.strictEqual(g.manifest.length, 0);

  // the late tail of a separately streamed copy cannot revive it either
  const p = encodeFrame({ sid: s, rev: 0, rcp: A.rcp, name: '王荔', pad: '被拒' });
  const cut = Math.floor(p.length / 2);
  g.feed(p.subarray(0, cut), { stream: 'late-tail' });
  g.feed(p.subarray(cut), { stream: 'late-tail' });
  assert.strictEqual(g.manifest.length, 0);
  assert.deepStrictEqual(g.recipientViews()[A.rcp].originals, []);
});

test('reassign supersedes the old candidate and approval lands on the new seat', () => {
  const g = gate();
  const s = sid('d1');
  feedFrame(g, A, s, 0, '王荔', '改派我');
  const oldKey = keyOf(s, 0, A.rcp);
  const r = g.reassign(oldKey, B.rcp, 'r4');
  assert.strictEqual(r.ok, true);
  const newKey = keyOf(s, 0, B.rcp);
  assert.strictEqual(g.candidates.get(oldKey).state, 'superseded');
  assert.deepStrictEqual(g.queue().map((c) => c.key).sort(), [newKey].sort());
  assert.throws(() => g.approve(oldKey, 'r4'), ReviewError);
  g.approve(newKey, 'r4');
  assert.deepStrictEqual(g.recipientViews()[A.rcp].originals, []);
  assert.strictEqual(g.recipientViews()[B.rcp].originals[0].sid, s);
  assert.strictEqual(g.manifest.length, 1);
});

test('same-named authors stay separate: rejecting one seat never cancels another seat', () => {
  const g = gate();
  const s = sid('e1');
  feedFrame(g, A, s, 0, '王荔', '甲席');
  feedFrame(g, B, s, 0, '王荔', '乙席');
  const keyA = keyOf(s, 0, A.rcp);
  const keyB = keyOf(s, 0, B.rcp);
  g.reject(keyA, 'r5', '甲席真拒');
  // a late "approve" fragment for A cannot overturn A's rejection
  assert.strictEqual(g.approve(keyA, 'late').reason, 'stuck-rejected');
  g.approve(keyB, 'r5');
  assert.deepStrictEqual(g.recipientViews()[A.rcp].originals, []);
  assert.strictEqual(g.recipientViews()[B.rcp].originals.length, 1);
  assert.strictEqual(g.manifest[0].rcp, B.rcp);
});

test('last valid approver follows the newest standing delivery per sketch', () => {
  const g = gate();
  const s = sid('f1');
  feedFrame(g, A, s, 0, '王荔', 'rev0');
  g.approve(keyOf(s, 0, A.rcp), '审核者·甲');
  feedFrame(g, A, s, 1, '王荔', 'rev1');
  g.approve(keyOf(s, 1, A.rcp), '审核者·乙');
  const last = g.lastApprover(s);
  assert.strictEqual(last.reviewer, '审核者·乙');
  assert.strictEqual(last.rev, 1);
  // rejected siblings have no approver at all
  const s2 = sid('f2');
  feedFrame(g, A, s2, 0, '王荔', 'no');
  g.reject(keyOf(s2, 0, A.rcp), '审核者·丙');
  assert.strictEqual(g.lastApprover(s2), null);
  assert.deepStrictEqual(g.lastApprovers().map((x) => x.sid).sort(), [s]);
});

// --- independent reference parity, intent for intent ------------------------
function buildIntents(g, rstate, script, rparsers) {
  const intents = [];
  for (const step of script) {
    if (step.op === 'feed') {
      const bytes = encodeFrame(step.frame);
      g.registerCall({ ...step.frame });
      g.feed(bytes, { stream: step.stream });
      intents.push({ op: 'feed', stream: step.stream, chunk: bytes });
    } else if (step.op === 'approve') {
      g.approve(step.key, step.reviewer);
      intents.push(step);
    } else if (step.op === 'reject') {
      g.reject(step.key, step.reviewer, step.reason);
      intents.push(step);
    } else if (step.op === 'reassign') {
      g.reassign(step.key, step.newRcp, step.reviewer);
      intents.push(step);
    }
  }
  return intents;
}

test('gate and the independent reducer agree over a chaotic ordered script', () => {
  const g = gate();
  const rparsers = { x: require('../src/frames').createParser(), y: require('../src/frames').createParser() };
  const script = [
    { op: 'feed', stream: 'x', frame: { sid: sid('10'), rev: 0, rcp: A.rcp, name: '王荔', pad: 'p10' } },
    { op: 'feed', stream: 'y', frame: { sid: sid('11'), rev: 0, rcp: B.rcp, name: '王荔', pad: 'p11' } },
    { op: 'reject', key: keyOf(sid('11'), 0, B.rcp), reviewer: 'rA', reason: 'x' },
    { op: 'approve', key: keyOf(sid('11'), 0, B.rcp), reviewer: 'late-r' }, // stuck
    { op: 'approve', key: keyOf(sid('10'), 0, A.rcp), reviewer: 'rB' },
    { op: 'feed', stream: 'x', frame: { sid: sid('12'), rev: 0, rcp: A.rcp, name: '陈砚', pad: 'p12' } },
    { op: 'reassign', key: keyOf(sid('12'), 0, A.rcp), newRcp: B.rcp, reviewer: 'rC' },
    { op: 'approve', key: keyOf(sid('12'), 0, B.rcp), reviewer: 'rC' },
    { op: 'feed', stream: 'y', frame: { sid: sid('10'), rev: 1, rcp: A.rcp, name: '王荔', pad: 'p10-new' } },
    { op: 'approve', key: keyOf(sid('10'), 1, A.rcp), reviewer: 'rD' },
    { op: 'reject', key: keyOf(sid('11'), 0, B.rcp), reviewer: 'rA' }, // idempotent
  ];
  const intents = buildIntents(g, null, script, rparsers);
  const rstate = ref.run(SEATS, intents, rparsers);

  assert.deepStrictEqual(
    [...g.rejected].sort(), [...rstate.rejected].sort(), 'sticky reject sets match'
  );
  assert.strictEqual(g.manifest.length, rstate.manifest.length, 'credential count');
  for (let i = 0; i < rstate.manifest.length; i++) {
    const got = g.manifest[i];
    const want = rstate.manifest[i];
    assert.strictEqual(got.key, want.key, `credential ${i} key`);
    assert.strictEqual(got.reviewer, want.reviewer, `credential ${i} reviewer`);
    assert.strictEqual(got.name, want.name);
    assert.strictEqual(got.payload, want.payload);
  }
  for (const [key, rc] of rstate.candidates) {
    const gc = g.candidates.get(key);
    assert.ok(gc, `gate has candidate ${key}`);
    assert.strictEqual(gc.state, rc.state, `state ${key}`);
    assert.strictEqual(gc.approver, rc.approver, `approver ${key}`);
    assert.strictEqual(gc.rejecter, rc.rejecter, `rejecter ${key}`);
  }
  // recipient ledgers must agree, entry for entry
  for (const seat of SEATS) {
    const got = g.recipientViews()[seat.rcp].originals;
    const wantState = rstate.states.get(seat.rcp);
    assert.strictEqual(got.length, wantState.held.size, `held size ${seat.rcp}`);
    for (const o of got) {
      const w = wantState.held.get(o.sid);
      assert.ok(w, `reference holds ${o.sid}`);
      assert.strictEqual(o.rev, w.rev);
      assert.strictEqual(o.payload, w.payload);
    }
  }
});

// --- 50 real dispatch signatures, read back one by one ----------------------
test('50 real dispatch credentials read back against the recipient originals', () => {
  const g = new ReviewGate({
    seats: SEATS.map((s) => ({ ...s, capacity: 64 })),
    capacityPerSeat: 64,
  });
  const N = 50;
  const sids = [];
  for (let i = 0; i < N; i++) {
    const seat = SEATS[i % SEATS.length];
    const s = (i.toString(16) + 'ab').padStart(16, '0');
    const pad = `真实派稿第${i}份 · 落款${i}`;
    feedFrame(g, seat, s, 0, seat.name, pad, `feed-${i}`);
    sids.push({ s, rcp: seat.rcp, pad });
    // interleave a rejection every fifth sketch to prove only approved ones ship
    if (i % 5 === 4) g.reject(keyOf(s, 0, seat.rcp), '抽查审核者', '抽查退回');
  }
  for (const item of sids) {
    const key = keyOf(item.s, 0, item.rcp);
    if (!g.rejected.has(key)) g.approve(key, '抽查审核者');
  }
  const rejectedCount = sids.filter((item) => g.rejected.has(keyOf(item.s, 0, item.rcp))).length;
  const expected = N - rejectedCount; // i = 4,9,...,49 → ten rejections
  assert.strictEqual(rejectedCount, 10);
  assert.strictEqual(g.manifest.length, expected);

  const views = g.recipientViews();
  let checked = 0;
  for (const m of g.manifest) {
    const originals = views[m.rcp].originals;
    const o = originals.find((x) => x.sid === m.sid);
    assert.ok(o, `credential ${m.seq}: original present at ${m.rcp}`);
    assert.strictEqual(o.sid, m.sid, 'sid round trip');
    assert.strictEqual(o.rev, m.rev, 'rev round trip');
    assert.strictEqual(o.name, m.name, 'name round trip');
    assert.strictEqual(o.payload, m.payload, 'payload round trip');
    assert.strictEqual(o.deliveries, 1, 'each approved sketch delivered exactly once');
    checked++;
  }
  assert.strictEqual(checked, expected);
  // rejected sketches: zero originals, zero credentials
  for (const item of sids) {
    if (g.rejected.has(keyOf(item.s, 0, item.rcp))) {
      assert.ok(!views[item.rcp].originals.some((o) => o.sid === item.s));
      assert.ok(!g.manifest.some((m) => m.sid === item.s));
    }
  }
});
