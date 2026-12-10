'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReviewGate, ReviewJournal, keyOf } = require('../src/review');
const { encodeFrame } = require('../src/frames');

const SEATS = [
  { rcp: 'a1b2c3d4e5f6', name: '王荔', capacity: 24 },
  { rcp: '0f9e8d7c6b5a', name: '王荔', capacity: 24 },
  { rcp: '112233445566', name: '陈砚', capacity: 24 },
];

function tmpJournal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-wal-'));
  return { dir, file: path.join(dir, 'review.log') };
}

function enqueue(g, rcp, sid, rev, name, pad, stream) {
  const bytes = encodeFrame({ sid, rev, rcp, name, pad });
  g.registerCall({ sid, rev, rcp, name, pad });
  g.feed(bytes, { stream: stream || sid });
  return bytes;
}

test('restart replay: rejected sketches are never re-dispatched', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  enqueue(g, SEATS[0].rcp, '0000000000000001', 0, '王荔', '批我', 's1');
  enqueue(g, SEATS[0].rcp, '0000000000000002', 0, '王荔', '拒我', 's2');
  enqueue(g, SEATS[1].rcp, '0000000000000003', 0, '王荔', '也批', 's3');
  g.approve(keyOf('0000000000000001', 0, SEATS[0].rcp), '审核者·甲');
  g.reject(keyOf('0000000000000002', 0, SEATS[0].rcp), '审核者·乙', 'no');
  g.approve(keyOf('0000000000000003', 0, SEATS[1].rcp), '审核者·甲');
  assert.strictEqual(g.manifest.length, 2);

  const restored = ReviewGate.restore({ file, seats: SEATS });
  assert.strictEqual(restored.manifest.length, 2, 'credentials rebuilt from the journal');
  assert.ok(restored.rejected.has(keyOf('0000000000000002', 0, SEATS[0].rcp)));
  assert.strictEqual(restored.candidates.get(keyOf('0000000000000002', 0, SEATS[0].rcp)).state, 'rejected');

  // late approval after restart still cannot release the rejected sketch
  const late = restored.approve(keyOf('0000000000000002', 0, SEATS[0].rcp), '迟到的审核者');
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.reason, 'stuck-rejected');
  assert.strictEqual(restored.manifest.length, 2);
  assert.deepStrictEqual(
    restored.recipientViews()[SEATS[0].rcp].originals.map((o) => o.sid),
    ['0000000000000001']
  );

  // re-feeding its raw frame after restart changes nothing
  const again = encodeFrame({ sid: '0000000000000002', rev: 0, rcp: SEATS[0].rcp, name: '王荔', pad: '拒我' });
  restored.feed(again, { stream: 'ghost' });
  assert.strictEqual(restored.manifest.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('restart replay: already picked-up sketches are never delivered twice', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  for (let i = 0; i < 12; i++) {
    const s = (i + 0x10).toString(16).padStart(16, '0');
    const seat = SEATS[i % SEATS.length];
    enqueue(g, seat.rcp, s, 0, seat.name, 'once-' + i, 'f' + i);
    g.approve(keyOf(s, 0, seat.rcp), 'r' + (i % 6));
  }
  const before = g.manifest.map((m) => ({ key: m.key, seq: m.seq, confirmSeq: m.confirmSeq }));
  const ledgerBefore = JSON.parse(JSON.stringify(g.recipientViews()));

  const restored = ReviewGate.restore({ file, seats: SEATS });
  // identical credentials, identical confirm roster, every delivery count == 1
  assert.strictEqual(restored.manifest.length, before.length);
  for (let i = 0; i < before.length; i++) {
    assert.strictEqual(restored.manifest[i].key, before[i].key);
    assert.strictEqual(restored.manifest[i].confirmSeq, before[i].confirmSeq);
    assert.strictEqual(restored.manifest[i].reviewer, g.manifest[i].reviewer);
  }
  const ledgerAfter = restored.recipientViews();
  for (const rcp of Object.keys(ledgerBefore)) {
    assert.strictEqual(ledgerAfter[rcp].pickupCount, ledgerBefore[rcp].pickupCount, rcp);
    for (const o of ledgerAfter[rcp].originals) assert.strictEqual(o.deliveries, 1, `${rcp}/${o.sid} once only`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('crash mid-review then restart: remaining queue survives, rejected stay dead', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  for (let i = 0; i < 10; i++) {
    const s = (i + 0x30).toString(16).padStart(16, '0');
    enqueue(g, SEATS[2].rcp, s, 0, '陈砚', 'q' + i, 'q' + i);
  }
  // "crash" after only four decisions
  g.approve(keyOf((0x30).toString(16).padStart(16, '0'), 0, SEATS[2].rcp), 'r1');
  g.approve(keyOf((0x31).toString(16).padStart(16, '0'), 0, SEATS[2].rcp), 'r1');
  g.reject(keyOf((0x32).toString(16).padStart(16, '0'), 0, SEATS[2].rcp), 'r2', 'x');
  g.reject(keyOf((0x33).toString(16).padStart(16, '0'), 0, SEATS[2].rcp), 'r2', 'x');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').length;
  assert.ok(lines >= 14);

  const restored = ReviewGate.restore({ file, seats: SEATS });
  assert.strictEqual(restored.queue().length, 6, 'undecided candidates come back pending');
  assert.strictEqual(restored.manifest.length, 2);
  assert.strictEqual(restored.rejected.size, 2);
  // finish the queue after restart; totals must be exactly 8 deliveries, no dupes
  for (const c of restored.queue()) restored.approve(c.key, 'r3');
  assert.strictEqual(restored.manifest.length, 8);
  assert.strictEqual(restored.recipientViews()[SEATS[2].rcp].pickupCount, 8);
  fs.rmSync(dir, { recursive: true, force: true });
});

// Two same-named authors' split instructions straddle a real rejection. The
// late "同意" tail fragment for the rejected seat must not cancel the other
// seat's genuine rejection or deliver anything.
test('same-named split instructions: a late agree tail never overrides a real rejection', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  const sid = 'cafe00000000beef';
  // seat A and B share the display name 王荔; two instructions, both streamed
  // in pieces and interleaved
  const bytesA = encodeFrame({ sid, rev: 0, rcp: SEATS[0].rcp, name: '王荔', pad: '甲席分段指令' });
  const bytesB = encodeFrame({ sid, rev: 0, rcp: SEATS[1].rcp, name: '王荔', pad: '乙席分段指令' });
  const cutA = Math.floor(bytesA.length * 0.4);
  const cutB = Math.floor(bytesB.length * 0.4);
  g.feed(bytesA.subarray(0, cutA), { stream: 'author-A' });
  g.feed(bytesB.subarray(0, cutB), { stream: 'author-B' });
  g.feed(bytesA.subarray(cutA), { stream: 'author-A' });
  g.feed(bytesB.subarray(cutB), { stream: 'author-B' });
  assert.deepStrictEqual(g.queue().map((c) => c.key).sort(),
    [keyOf(sid, 0, SEATS[0].rcp), keyOf(sid, 0, SEATS[1].rcp)].sort());

  const keyA = keyOf(sid, 0, SEATS[0].rcp);
  const keyB = keyOf(sid, 0, SEATS[1].rcp);
  // B is genuinely rejected while A's "同意" instruction is still outstanding
  g.reject(keyB, '审核席·终审', '乙席真拒');
  // late agree fragment arrives for B (out of order, after the rejection)
  const late = g.approve(keyB, '迟到的同意');
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.reason, 'stuck-rejected');
  g.approve(keyA, '审核席·终审');

  assert.strictEqual(g.recipientViews()[SEATS[0].rcp].pickupCount, 1, 'A delivered');
  assert.strictEqual(g.recipientViews()[SEATS[1].rcp].pickupCount, 0, 'B rejection stands');

  // restart and prove the asymmetry survives
  const restored = ReviewGate.restore({ file, seats: SEATS });
  assert.ok(restored.rejected.has(keyB));
  assert.strictEqual(restored.approve(keyB, '又一次迟到的同意').reason, 'stuck-rejected');
  assert.strictEqual(restored.recipientViews()[SEATS[0].rcp].pickupCount, 1);
  assert.strictEqual(restored.recipientViews()[SEATS[1].rcp].pickupCount, 0);
  assert.strictEqual(restored.manifest.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('replay against outbound credentials: claimable set and withdrawal list', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  const s1 = 'aaaa000000000001';
  const s2 = 'aaaa000000000002';
  const s3 = 'aaaa000000000003';
  enqueue(g, SEATS[0].rcp, s1, 0, '王荔', '留', 'w1');
  enqueue(g, SEATS[0].rcp, s2, 0, '王荔', '后撤回', 'w2');
  enqueue(g, SEATS[0].rcp, s3, 0, '王荔', '待定', 'w3');
  const claimableBefore = g.claimable().sort();
  assert.strictEqual(claimableBefore.length, 3);
  g.approve(keyOf(s1, 0, SEATS[0].rcp), 'r1');
  g.approve(keyOf(s2, 0, SEATS[0].rcp), 'r1');
  // downstream author withdrawal after the sketch was picked up
  g.revoke(s2, 0, { reason: '作者撤回' });
  assert.deepStrictEqual(g.withdrawals().map((w) => w.sid), [s2]);
  const claimableAfter = g.claimable();
  assert.deepStrictEqual(claimableAfter, [keyOf(s3, 0, SEATS[0].rcp)]);

  const restored = ReviewGate.restore({ file, seats: SEATS });
  assert.deepStrictEqual(restored.claimable(), claimableAfter, 'claimable set replays');
  assert.deepStrictEqual(restored.withdrawals().map((w) => w.sid), [s2], 'withdrawal list replays');
  const creds = restored.manifestView();
  const w2 = creds.find((m) => m.sid === s2);
  assert.strictEqual(w2.retracted, true);
  assert.strictEqual(w2.retractedBy, 'revoke');
  // the retracted credential occupies nothing at the recipient seat
  assert.ok(!restored.recipientViews()[SEATS[0].rcp].originals.some((o) => o.sid === s2));
  assert.ok(restored.recipientViews()[SEATS[0].rcp].originals.some((o) => o.sid === s1));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reassign chain is reproduced exactly after restart', () => {
  const { dir, file } = tmpJournal();
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  const s = 'bbbb000000000009';
  enqueue(g, SEATS[0].rcp, s, 0, '王荔', '改派链', 'z');
  const k0 = keyOf(s, 0, SEATS[0].rcp);
  const k1 = keyOf(s, 0, SEATS[1].rcp);
  const k2 = keyOf(s, 0, SEATS[2].rcp);
  g.reassign(k0, SEATS[1].rcp, 'r1');
  g.reassign(k1, SEATS[2].rcp, 'r2');
  g.approve(k2, 'r3');

  const restored = ReviewGate.restore({ file, seats: SEATS });
  assert.strictEqual(restored.candidates.get(k0).state, 'superseded');
  assert.strictEqual(restored.candidates.get(k1).state, 'superseded');
  assert.strictEqual(restored.candidates.get(k2).state, 'approved');
  assert.strictEqual(restored.manifest.length, 1);
  assert.strictEqual(restored.manifest[0].rcp, SEATS[2].rcp);
  assert.strictEqual(restored.lastApprover(s).reviewer, 'r3');
  fs.rmSync(dir, { recursive: true, force: true });
});
