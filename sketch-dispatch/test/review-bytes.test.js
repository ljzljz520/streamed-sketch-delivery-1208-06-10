'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { ReviewGate, keyOf } = require('../src/review');
const { encodeFrame, createParser } = require('../src/frames');

const SEATS = [
  { rcp: 'a1b2c3d4e5f6', name: '王荔', capacity: 32 },
  { rcp: '0f9e8d7c6b5a', name: '王荔', capacity: 32 },
  { rcp: '112233445566', name: '陈砚', capacity: 32 },
];

// Names carrying escaped quotes plus every structural/control byte, so the
// escaping layer is exercised end to end through the multiplexed streams.
const QUOTE_NAMES = [
  '收件人\\"甲', 'O\\"Brien;=x', 'quote"quote', 'a"b;c=d\x01',
  '混\\"名\t制表', 'emoji🎋\\"竹', '\\";=\x00\x1f', '双引""尾',
];

function buildGate() {
  return new ReviewGate({ seats: SEATS, capacityPerSeat: 32 });
}

function wholeInterpretation(bytes) {
  const evs = createParser().feed(bytes);
  assert.strictEqual(evs.length, 1);
  assert.strictEqual(evs[0].type, 'frame');
  return evs[0].frame;
}

// Two calls whose chunks are interleaved stream-by-stream. The gate keeps one
// parser per stream, so neither call ever sees the other's bytes.
test('two interleaved incremental calls each decode as their whole-frame call', () => {
  for (let t = 0; t < QUOTE_NAMES.length; t++) {
    const g = buildGate();
    const seatA = SEATS[t % SEATS.length];
    const seatB = SEATS[(t + 1) % SEATS.length];
    const sidA = `aa${t.toString(16).padStart(14, '0')}`;
    const sidB = `bb${t.toString(16).padStart(14, '0')}`;
    const frameA = encodeFrame({ sid: sidA, rev: 0, rcp: seatA.rcp, name: QUOTE_NAMES[t], pad: `pad-A"${t}` });
    const frameB = encodeFrame({ sid: sidB, rev: 1, rcp: seatB.rcp, name: QUOTE_NAMES[(t + 1) % QUOTE_NAMES.length], pad: `pad-B;=${t}` });
    const wantA = wholeInterpretation(frameA);
    const wantB = wholeInterpretation(frameB);

    // interleave 5-byte slices strictly across the two streams
    const step = 5;
    const len = Math.max(frameA.length, frameB.length);
    for (let i = 0; i < len; i += step) {
      if (i < frameA.length) g.feed(frameA.subarray(i, i + step), { stream: 'call-A' });
      if (i < frameB.length) g.feed(frameB.subarray(i, i + step), { stream: 'call-B' });
    }

    const q = g.queue();
    assert.strictEqual(q.length, 2, `case ${t}: both frames queued, nothing dispatched`);
    const cA = g.candidates.get(keyOf(sidA, 0, seatA.rcp));
    const cB = g.candidates.get(keyOf(sidB, 1, seatB.rcp));
    assert.ok(cA && cB);
    assert.strictEqual(cA.name, wantA.name, `case ${t}: name A byte-exact`);
    assert.strictEqual(cB.name, wantB.name, `case ${t}: name B byte-exact`);
    assert.strictEqual(cA.payload, wantA.pad.toString('utf8'));
    assert.strictEqual(cB.payload, wantB.pad.toString('utf8'));
    assert.strictEqual(g.manifest.length, 0);

    g.approve(cA.key, 'r1');
    g.reject(cB.key, 'r2', '拒收');
    assert.strictEqual(g.manifest.length, 1, `case ${t}: only approved call dispatched`);
    assert.strictEqual(g.manifest[0].name, wantA.name);
    assert.deepStrictEqual(g.recipientViews()[seatB.rcp].originals, []);
  }
});

// Every single byte boundary of every quote-name frame, delivered over a
// multiplexed stream while a second call is in flight in parallel.
test('every byte split of each call survives a parallel interleaved call', () => {
  for (let t = 0; t < QUOTE_NAMES.length; t++) {
    const seat = SEATS[t % SEATS.length];
    const other = SEATS[(t + 2) % SEATS.length];
    const sid = `cc${t.toString(16).padStart(14, '0')}`;
    const noiseSid = `dd${t.toString(16).padStart(14, '0')}`;
    const bytes = encodeFrame({ sid, rev: 2, rcp: seat.rcp, name: QUOTE_NAMES[t], pad: `断口${t}` });
    const noise = encodeFrame({ sid: noiseSid, rev: 0, rcp: other.rcp, name: '并行调用', pad: 'x' });
    const want = wholeInterpretation(bytes);

    for (let k = 1; k < bytes.length; k++) {
      const g = buildGate();
      // noise call stays half-open the whole time
      g.feed(noise.subarray(0, Math.floor(noise.length / 2)), { stream: 'noise' });
      g.feed(bytes.subarray(0, k), { stream: 'target' });
      g.feed(noise.subarray(Math.floor(noise.length / 2), Math.floor(noise.length / 2) + 3), { stream: 'noise' });
      g.feed(bytes.subarray(k), { stream: 'target' });
      g.feed(noise.subarray(Math.floor(noise.length / 2) + 3), { stream: 'noise' });

      const c = g.candidates.get(keyOf(sid, 2, seat.rcp));
      assert.ok(c, `split ${k}: target candidate exists`);
      assert.strictEqual(c.state, 'pending', `split ${k}: nothing auto-dispatched`);
      assert.strictEqual(c.name, want.name, `split ${k}: escaped name preserved`);
      assert.strictEqual(c.payload, want.pad.toString('utf8'), `split ${k}: payload preserved`);
      const n = g.candidates.get(keyOf(noiseSid, 0, other.rcp));
      assert.ok(n, `split ${k}: parallel call also decoded independently`);
    }
  }
});

// Out-of-order decisions: rejections and approvals arrive shuffled relative to
// frame arrival; the produced queue/reject/manifest events must match the
// interpretation of the same complete call sequence.
test('shuffled decisions against the complete-call interpretation table', () => {
  const g = buildGate();
  const rows = [];
  for (let i = 0; i < 24; i++) {
    const seat = SEATS[i % SEATS.length];
    const s = `ee${i.toString(16).padStart(14, '0')}`;
    const name = QUOTE_NAMES[i % QUOTE_NAMES.length];
    const bytes = encodeFrame({ sid: s, rev: 0, rcp: seat.rcp, name, pad: `p${i}` });
    g.registerCall({ sid: s, rev: 0, rcp: seat.rcp, name, pad: `p${i}` });
    // feed in 3-byte chunks, round-robin three streams
    for (let j = 0; j < bytes.length; j += 3) {
      g.feed(bytes.subarray(j, j + 3), { stream: `s${i % 3}` });
    }
    rows.push({ key: keyOf(s, 0, seat.rcp), seat: seat.rcp, name });
  }
  assert.strictEqual(g.queue().length, 24);

  // decision order deliberately shuffled vs arrival order
  const order = rows.map((_, i) => i);
  let seed = 0x1234abcd;
  const rng = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const rejectedIdx = new Set([1, 7, 13, 19, 23]);
  for (const i of order) {
    if (rejectedIdx.has(i)) g.reject(rows[i].key, '乱序审核者', 'out-of-order reject');
    else g.approve(rows[i].key, '乱序审核者');
  }

  assert.strictEqual(g.manifest.length, rows.length - rejectedIdx.size);
  assert.strictEqual(g.rejected.size, rejectedIdx.size);
  // full interpretation table: per-row expected outcome
  for (let i = 0; i < rows.length; i++) {
    const c = g.candidates.get(rows[i].key);
    if (rejectedIdx.has(i)) {
      assert.strictEqual(c.state, 'rejected', `row ${i}`);
      assert.strictEqual(c.approver, null);
      assert.ok(!g.manifest.some((m) => m.key === rows[i].key));
      assert.deepStrictEqual(g.recipientViews()[rows[i].seat].originals
        .filter((o) => o.sid === rows[i].key.split(':')[0]), []);
    } else {
      assert.strictEqual(c.state, 'approved', `row ${i}`);
      assert.strictEqual(c.approver, '乱序审核者');
      const m = g.manifest.find((x) => x.key === rows[i].key);
      assert.ok(m);
      assert.strictEqual(m.name, rows[i].name);
    }
  }
});

test('garbage and broken frames never become review candidates', () => {
  const g = buildGate();
  g.feed(Buffer.from('not a frame at all', 'latin1'), { stream: 'x' });
  const good = encodeFrame({ sid: 'abcdabcdabcdabcd', rev: 0, rcp: SEATS[0].rcp, name: '好件', pad: '' });
  const bad = Buffer.from(good);
  bad[25] ^= 0xff; // corrupt payload -> CRC failure
  g.feed(bad, { stream: 'y' });
  g.feed(good, { stream: 'y' });
  assert.strictEqual(g.queue().length, 1);
  assert.strictEqual(g.queue()[0].sid, 'abcdabcdabcdabcd');
  assert.ok(g.dropped.some((d) => d.outcome === 'broken'));
  assert.strictEqual(g.manifest.length, 0);
});
