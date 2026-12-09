'use strict';

// Generates the shipped fixtures: 700 raw dispatch calls + the actual-delivery
// ledger. Deterministic (seeded), so `node fixtures/generate.js` reproduces them.
//
//   node fixtures/generate.js            # writes fixtures/dispatch-fixture.json
//   node fixtures/generate.js --check    # fail if the file drifted

const fs = require('fs');
const path = require('path');
const { encodeFrame } = require('../src/frames');
const ref = require('./reference');

const OUT_DIR = __dirname;
const TARGET_CALLS = 700;

// ---------------------------------------------------------------- PRNG ------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hex = (rng, n) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('');

// ---------------------------------------------------------------- roster ----
// Two seats share the display name "王荔" — routing stays on 收件号 only.
// Capacities differ per seat; the two 王荔 seats are deliberately tight so
// collision rounds exercise quota accounting as well as rev ordering.
const SEATS = [
  { rcp: 'a1b2c3d4e5f6', name: '王荔', note: '同名·甲', capacity: 12 },
  { rcp: '0f9e8d7c6b5a', name: '王荔', note: '同名·乙', capacity: 12 },
  { rcp: '112233445566', name: '陈砚', note: '', capacity: 80 },
  { rcp: 'aabbccddeeff', name: '赵烛', note: '', capacity: 18 },
  { rcp: '123456789abc', name: '李簌', note: '', capacity: 24 },
  { rcp: 'c0ffee00cafe', name: '周野', note: '', capacity: 30 },
  { rcp: 'deadbeef1234', name: '吴筝', note: '', capacity: 36 },
  { rcp: 'feedface5678', name: '孙砚', note: '', capacity: 42 },
];

const NAMES = [
  '王荔', '陈砚', '赵烛', '李簌', '周野', '吴筝', '孙砚',
  "O'Brien;=test", '名字带;分号=等号', '混合\x01控制', 'nul\x00零字节',
  'tab\t制表', '换行\n拆行', '回车\r回位', 'emoji🎋竹', '长' + '很'.repeat(20),
];
const PADS = [
  '一层：山石勾勒', '二层：水纹氤氲', '三层：落款留白', '',
  '带;分号=等号', '控制\x01\x02', '零\x00字节', 'tab\t分隔', '折行\n两段',
  '🌿叶片', '很'.repeat(30),
];

// ------------------------------------------------------------- generator ----
function build({ capacityPerSeat = 8 } = {}) {
  const rng = mulberry32(0x5c0e7a11);
  const calls = [];
  const rounds = [];
  const ops = []; // ordered: dispatch | revoke | cancelRound — replayed by ref
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  function newRound(cancelled = false) {
    const round = { round: rounds.length, cancelled, calls: [] };
    rounds.push(round);
    return round;
  }
  function pushCall(round, { sid, rev, seat, name, pad, note, extra }) {
    const bytes = encodeFrame({ sid, rev, rcp: seat.rcp, name, pad });
    const call = {
      callId: calls.length, round: round.round, sid, rev,
      seat: seat.rcp, seatName: seat.name, name, pad, note,
      bytes: bytes.toString('latin1'), byteLength: bytes.length,
      ...(extra || {}),
    };
    calls.push(call);
    round.calls.push(call.callId);
    ops.push({ op: 'dispatch', callId: call.callId });
    return call;
  }
  const full = () => calls.length >= TARGET_CALLS;

  // --- Phase A: ordinary rounds, one dispatch at a time --------------------
  let sidCounter = 0;
  while (!full()) {
    if (full()) break;
    const round = newRound();
    const n = Math.min(3 + Math.floor(rng() * 4), TARGET_CALLS - calls.length);
    const sketches = [];
    for (let i = 0; i < n; i++) {
      sketches.push({ sid: hex(rng, 16), attempts: 1 + Math.floor(rng() * 2) });
      sidCounter++;
    }
    for (const sk of sketches) {
      if (full()) break;
      for (let attempt = 0; attempt < sk.attempts && !full(); attempt++) {
        const seat = pick(SEATS);
        const name = rng() < 0.65 ? seat.name : pick(NAMES);
        const pad = rng() < 0.3 ? '' : pick(PADS);
        pushCall(round, { sid: sk.sid, rev: attempt, seat, name, pad,
          note: attempt === 0 ? '首投' : (rng() < 0.5 ? '重派' : '替投') });
        if (attempt > 0 && rng() < 0.4) {
          ops.push({ op: 'revoke', sid: sk.sid, rev: attempt - 1 });
        }
      }
    }
    if (!round.cancelled && calls.length < 600 && rng() < 0.18) {
      round.cancelled = true;
      ops.push({ op: 'cancelRound', round: round.round });
    }
  }

  // --- Phase B1: both 王荔 seats, head to head (until 660) -----------------
  const mingA = SEATS[0];
  const mingB = SEATS[1];
  while (calls.length < 660) {
    const round = newRound();
    const sid = hex(rng, 16);
    for (const seat of [mingA, mingB]) {
      for (const rev of [0, 1]) {
        if (full()) break;
        pushCall(round, { sid, rev, seat, name: '王荔', pad: pick(PADS),
          note: rev === 0 ? `同名·${seat.note}首投` : `同名·${seat.note}重派` });
      }
    }
    if (rng() < 0.5) {
      const victim = rng() < 0.5 ? mingA : mingB;
      ops.push({ op: 'revoke', sid, rev: 0, seat: victim.rcp });
    }
  }

  // --- Phase B2: dense collision burst to exactly 700 ---------------------
  while (!full()) {
    const round = newRound();
    const sid = hex(rng, 16);
    const rev = calls.length % 3 === 0 ? 1 : 0;
    const legit = rng() < 0.5 ? mingA : mingB;
    pushCall(round, { sid, rev, seat: legit, name: '王荔', pad: pick(PADS), note: '同名命中' });
    // bogus: display name pointed at a *different* physical seat
    const wrong = pick(SEATS.filter((s) => s !== legit));
    pushCall(round, { sid, rev, seat: wrong, name: '王荔', pad: '', note: '名字指向错误收件号·应拒' , extra: { bogus: true } });
    if (!full()) pushCall(round, { sid, rev, seat: legit, name: '王荔', pad: legit.pad, note: '重放·应幂等', extra: { replay: true } });
    if (rng() < 0.08) {
      round.cancelled = true;
      ops.push({ op: 'cancelRound', round: round.round });
    }
  }

  // --- Reduce the op log with the independent reference model -------------
  const states = new Map(SEATS.map((s) => [s.rcp, ref.makeState(s.capacity ?? capacityPerSeat)]));
  const revoked = new Set();
  const cancelled = new Set();
  let confirmSeq = 0;
  const confirmEvents = [];
  const rollbacks = [];
  for (const op of ops) {
    if (op.op === 'dispatch') {
      const c = calls[op.callId];
      const round = rounds.find((r) => r.round === c.round);
      const state = states.get(c.seat);
      const verdict = ref.applyDispatch(state, c, c.round, revoked, cancelled);
      if (verdict === 'confirmed') {
        confirmSeq++;
        const e = state.held.get(c.sid);
        confirmEvents.push({ seq: confirmSeq, sid: c.sid, seat: c.seat, rev: c.rev, count: e.count });
      }
      c.verdict = verdict;
    } else if (op.op === 'revoke') {
      revoked.add(op.seat ? `${op.sid}:${op.rev}:${op.seat}` : `${op.sid}:${op.rev}`);
      for (const rcp of op.seat ? [op.seat] : SEATS.map((s) => s.rcp)) {
        ref.withdraw(states.get(rcp), op.sid, op.rev, rcp);
      }
      rollbacks.push({ op: 'revoke', sid: op.sid, rev: op.rev, seat: op.seat || null });
    } else if (op.op === 'cancelRound') {
      cancelled.add(op.round);
      for (const st of states.values()) ref.cancelRound(st, op.round);
      rollbacks.push({ op: 'cancelRound', round: op.round });
    }
  }

  const ledger = ref.ledgerOf(SEATS, states);

  // --- Replay-only scenario rounds (not part of the 700) -------------------
  const replayRounds = [];
  {
    const sid = 'd0d0d0d0d0d0d0d0';
    const roundX = newRound();
    const a0 = encodeFrame({ sid, rev: 0, rcp: mingA.rcp, name: '王荔', pad: '旧稿·半截' });
    const b0 = encodeFrame({ sid, rev: 0, rcp: mingB.rcp, name: '王荔', pad: '旧稿·半截' });
    const a1 = encodeFrame({ sid, rev: 1, rcp: mingA.rcp, name: '王荔', pad: '新稿·完整' });
    const b1 = encodeFrame({ sid, rev: 1, rcp: mingB.rcp, name: '王荔', pad: '新稿·完整' });
    for (const [rev, seatObj, note] of [[0, mingA, '旧发件·甲'],[0, mingB, '旧发件·乙'],[1, mingA, '新派送·甲'],[1, mingB, '新派送·乙']]) {
      pushCall(roundX, { sid, rev, seat: seatObj, name: '王荔', pad: '', note, extra: { scenario: 'redelivery' } });
    }
    const cut = Math.floor(a0.length * 0.45);
    replayRounds.push({
      name: 'redelivery-withdraw-new-arrives',
      round: roundX.round, sid, oldRev: 0, newRev: 1,
      stages: [
        { wire: 'a', label: '旧发件半截（甲 45%）', bytes: a0.subarray(0, cut).toString('latin1') },
        { wire: 'b', label: '旧发件半截（乙 45%）', bytes: b0.subarray(0, cut).toString('latin1') },
        { wire: 'a', label: '新派送完整（甲 rev1）', bytes: a1.toString('latin1') },
        { wire: 'b', label: '新派送完整（乙 rev1）', bytes: b1.toString('latin1') },
        { wire: 'a', label: '旧发件尾片晚到（甲 rev0）', bytes: a0.subarray(cut).toString('latin1') },
        { wire: 'b', label: '旧发件尾片晚到（乙 rev0）', bytes: b0.subarray(cut).toString('latin1') },
      ],
      authorRevokes: [{ sid, rev: 0 }],
      expect: { a: { held: [sid], notHeld: [sid], rev: 1 }, b: { held: [sid], notHeld: [sid], rev: 1 } },
    });

    const sidC = 'e1e1e1e1e1e1e1e1';
    const roundC = newRound();
    const cFull = encodeFrame({ sid: sidC, rev: 0, rcp: mingA.rcp, name: '王荔', pad: '整轮取消' });
    pushCall(roundC, { sid: sidC, rev: 0, seat: mingA, name: '王荔', pad: '整轮取消', note: '整轮取消场景', extra: { scenario: 'cancel' } });
    replayRounds.push({
      name: 'round-cancelled', round: roundC.round, sid: sidC,
      stages: [{ wire: 'a', label: '完整送达', bytes: cFull.toString('latin1') }],
      cancelRound: roundC.round,
      expect: { a: { held: [], notHeld: [sidC], rev: 0 }, b: { held: [], notHeld: [sidC], rev: 0 } },
    });
  }

  return {
    meta: {
      callCount: calls.length, seed: '0x5c0e7a11', capacityPerSeat,
      fixtureCalls: TARGET_CALLS,
      scenarioCalls: calls.length - TARGET_CALLS,
      note: 'calls[0..699] are the 700 dispatch calls; the tail are replay scenario wire records',
    },
    seats: SEATS,
    rounds,
    calls,
    replayRounds,
    confirmEvents,
    rollbacks,
    ops,
    ledger,
  };
}

function serialise(doc) { return JSON.stringify(doc, null, 2) + '\n'; }

function main() {
  const check = process.argv.includes('--check');
  const doc = build();
  const text = serialise(doc);
  const file = path.join(OUT_DIR, 'dispatch-fixture.json');
  if (check) {
    const prev = fs.readFileSync(file, 'utf8');
    if (prev !== text) {
      console.error('fixture drift: run `node fixtures/generate.js`');
      process.exit(1);
    }
    console.log('fixture up to date:', doc.calls.length, 'calls');
    return;
  }
  fs.writeFileSync(file, text);
  console.log('wrote', file);
  console.log('calls:', doc.calls.length, '(' + TARGET_CALLS, 'dispatch +', doc.calls.length - TARGET_CALLS, 'scenario wire)');
  console.log('confirm events:', doc.confirmEvents.length, ' rollbacks:', doc.rollbacks.length);
  for (const s of SEATS) console.log(' ', s.rcp, s.name, '→', doc.ledger[s.rcp].pickupCount, 'held');
}

if (require.main === module) main();
module.exports = { build, SEATS, TARGET_CALLS };
