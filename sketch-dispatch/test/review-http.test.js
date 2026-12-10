'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// End-to-end test over real HTTP against the bench server, with the review
// WAL redirected into a throwaway directory.
const WAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'review-http-'));
process.env.REVIEW_WAL = path.join(WAL_DIR, 'gate.log');
process.env.PORT = '0';

const { server } = require('../src/server');

function listen() {
  return new Promise((resolve) => {
    const srv = server.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function post(body) {
  const srv = await listen();
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  await new Promise((r) => srv.close(r));
  return out;
}

async function state() {
  const srv = await listen();
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/state`);
  const out = await res.json();
  await new Promise((r) => srv.close(r));
  return out;
}

test('HTTP: feed -> queue -> approve creates a credential and a recipient original', async () => {
  await post({ type: 'reviewReset' });
  const seat = 'a1b2c3d4e5f6';
  const fed = await post({
    type: 'reviewFeed', seat, rev: 0, chunks: 3,
    sid: '0101010101010101', pad: 'HTTP 端到端',
  });
  assert.strictEqual(fed.ok, true);
  let snap = await state();
  assert.strictEqual(snap.review.queue.length, 1);
  assert.strictEqual(snap.review.manifest.length, 0);

  const key = snap.review.queue[0].key;
  const apr = await post({ type: 'reviewApprove', key, reviewer: '终审·一' });
  assert.strictEqual(apr.ok, true);
  snap = await state();
  assert.strictEqual(snap.review.manifest.length, 1);
  assert.strictEqual(snap.review.manifest[0].reviewer, '终审·一');
  const originals = snap.review.seats[seat].originals;
  assert.strictEqual(originals.length, 1);
  assert.strictEqual(originals[0].payload, 'HTTP 端到端');
  // last valid approver is exposed per sketch on the review bench
  assert.strictEqual(snap.review.lastApprovers[0].reviewer, '终审·一');
});

test('HTTP: rejection is sticky across a WAL-backed server restart', async () => {
  await post({ type: 'reviewReset' });
  const seat = '0f9e8d7c6b5a';
  await post({
    type: 'reviewFeed', seat, rev: 0,
    sid: '0202020202020202', name: '王荔', pad: '拒件',
  });
  let snap = await state();
  const key = snap.review.queue[0].key;
  const rej = await post({ type: 'reviewReject', key, reviewer: '终审·二', reason: '真拒' });
  assert.strictEqual(rej.ok, true);
  // late approve cannot overturn it
  const late = await post({ type: 'reviewApprove', key, reviewer: '迟到者' });
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.reason, 'stuck-rejected');

  const restarted = await post({ type: 'reviewRestart' });
  assert.strictEqual(restarted.ok, true);
  snap = await state();
  assert.ok(snap.review.recovered);
  assert.ok(snap.review.rejected.includes(key));
  const again = await post({ type: 'reviewApprove', key, reviewer: '又一个迟到者' });
  assert.strictEqual(again.reason, 'stuck-rejected');
  assert.strictEqual(snap.review.manifest.length, 0);
  assert.deepStrictEqual(snap.review.seats[seat].originals, []);
});

test('HTTP: two interleaved incremental calls with escaped names parse separately', async () => {
  await post({ type: 'reviewReset' });
  const out = await post({
    type: 'reviewInterleave',
    sliceBytes: 3,
    calls: [
      { seat: 'a1b2c3d4e5f6', rev: 0, pad: 'a;b=c', name: 'O\\"Brien;=x', stream: 'http-A' },
      { seat: '112233445566', rev: 0, pad: 'quote"q', name: '收件\\"人', stream: 'http-B' },
    ],
  });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.sids.length, 2);
  const snap = await state();
  assert.strictEqual(snap.review.queue.length, 2);
  const names = snap.review.queue.map((c) => c.name).sort();
  assert.deepStrictEqual(names, ['O\\"Brien;=x', '收件\\"人'].sort());
  for (const c of snap.review.queue) {
    await post({ type: 'reviewApprove', key: c.key, reviewer: '终审·三' });
  }
  const after = await state();
  assert.strictEqual(after.review.manifest.length, 2);
  // byte-exact readback at both recipient seats
  const oa = after.review.seats['a1b2c3d4e5f6'].originals[0];
  const ob = after.review.seats['112233445566'].originals[0];
  assert.strictEqual(oa.name, 'O\\"Brien;=x');
  assert.strictEqual(oa.payload, 'a;b=c');
  assert.strictEqual(ob.name, '收件\\"人');
  assert.strictEqual(ob.payload, 'quote"q');
});

test('HTTP: restart never duplicates already picked-up sketches', async () => {
  await post({ type: 'reviewReset' });
  const seat = 'aabbccddeeff';
  for (let i = 0; i < 6; i++) {
    const sid = (i + 0x40).toString(16).padStart(16, '0');
    await post({ type: 'reviewFeed', seat, rev: 0, sid, pad: 'once' + i });
  }
  let snap = await state();
  for (const c of snap.review.queue.slice(0, 4)) {
    await post({ type: 'reviewApprove', key: c.key, reviewer: '终审·四' });
  }
  snap = await state();
  const before = snap.review.manifest.length;
  assert.strictEqual(before, 4);

  await post({ type: 'reviewRestart' });
  snap = await state();
  assert.strictEqual(snap.review.manifest.length, before, 'no duplicate credentials after restart');
  assert.strictEqual(snap.review.queue.length, 2, 'undecided work restored as pending');
  for (const c of snap.review.queue) {
    await post({ type: 'reviewApprove', key: c.key, reviewer: '终审·四' });
  }
  snap = await state();
  assert.strictEqual(snap.review.manifest.length, 6);
  const held = snap.review.seats[seat].originals;
  assert.strictEqual(held.length, 6);
  for (const o of held) assert.strictEqual(o.deliveries, 1);
  fs.rmSync(WAL_DIR, { recursive: true, force: true });
});
