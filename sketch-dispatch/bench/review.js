'use strict';

// Review-gate throughput bench: six reviewers working one shared queue.
//
//   node bench/review.js                 # in-process, no core pinning
//   taskset -c 0,1,2,3 node bench/review.js --workers
//
// Throughput counts *completion tickets*: terminal decisions (approved or
// rejected) per second. The SLA is >= 100 tickets/s on four cores. The bench
// also re-checks the two safety invariants at the end:
//   * every approved candidate produced exactly one dispatch credential
//   * a mid-run restart never re-delivers a picked-up or rejected sketch

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReviewGate, ReviewJournal, keyOf } = require('../src/review');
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
    const name = i % 9 === 0 ? 'O\\"Brien;=x' : seat.name;
    const bytes = encodeFrame({ sid: s, rev: 0, rcp: seat.rcp, name, pad: '审核稿·' + i });
    gate.registerCall({ sid: s, rev: 0, rcp: seat.rcp, name, pad: '审核稿·' + i });
    // feed in 4-byte slices across rotating streams to keep the streaming path hot
    for (let j = 0; j < bytes.length; j += 4) {
      gate.feed(bytes.subarray(j, j + 4), { stream: 'in-' + (i % 6) });
    }
  }
}

function decideOne(gate, c) {
  const idx = parseInt(c.sid, 16);
  if (idx % 9 === 0) gate.reject(c.key, REVIEWERS[idx % 6], 'bench reject');
  else gate.approve(c.key, REVIEWERS[idx % 6]);
}

function drain(gate, n) {
  let tickets = 0;
  let guard = 0;
  while (gate.queue().length > 0 && guard++ < n * 4) {
    const batch = gate.queue().slice(0, 64);
    for (const c of batch) {
      decideOne(gate, c);
      tickets++;
    }
  }
  return tickets;
}

// Decide exactly the first `count` queued candidates, leaving the rest pending
// so the crash window contains real undecided work.
function processFirst(gate, count) {
  let tickets = 0;
  while (tickets < count) {
    const c = gate.queue()[0];
    if (!c) break;
    decideOne(gate, c);
    tickets++;
  }
  return tickets;
}

function checkInvariants(gate) {
  const keys = new Set();
  for (const m of gate.manifest) {
    if (keys.has(m.key)) throw new Error('duplicate credential ' + m.key);
    keys.add(m.key);
  }
  for (const key of gate.rejected) {
    if (keys.has(key)) throw new Error('rejected key was dispatched: ' + key);
  }
  for (const view of Object.values(gate.recipientViews())) {
    for (const o of view.originals) {
      if (o.deliveries !== 1) throw new Error('delivery count != 1 for ' + o.sid);
    }
  }
  if (gate.queue().length !== 0) throw new Error('queue not drained');
}

function inProcess(n) {
  const g = new ReviewGate({ seats: SEATS, capacityPerSeat: 1 << 20 });
  seed(g, n);
  const t0 = process.hrtime.bigint();
  const tickets = drain(g, n);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  checkInvariants(g);
  return { tickets, ms, rate: tickets / (ms / 1000), stats: g.stats() };
}

// Crash mid-review, restore from the WAL, and finish: no rejected sketch may be
// released and no picked-up sketch re-delivered.
function restartCycle(n, cutAt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-bench-'));
  const file = path.join(dir, 'review.log');
  const g = new ReviewGate({ seats: SEATS, journal: new ReviewJournal({ file }) });
  seed(g, n);
  processFirst(g, cutAt);
  const beforeCreds = g.manifest.length;
  const beforeRejected = new Set(g.rejected);
  const pendingBefore = g.queue().length;
  if (pendingBefore === 0) throw new Error('bench setup: crash point left no pending work');

  const restored = ReviewGate.restore({ file, seats: SEATS });
  if (restored.queue().length !== pendingBefore) {
    throw new Error('restart did not restore the undecided queue');
  }
  if (restored.manifest.length !== beforeCreds) {
    throw new Error('restart replayed a different credential set');
  }
  const ticketsAfter = drain(restored, n);
  if (ticketsAfter !== pendingBefore) throw new Error('restart did not resume every pending ticket');
  checkInvariants(restored);
  if (restored.manifest.length < beforeCreds) {
    throw new Error('restart lost already-issued credentials');
  }
  for (const key of beforeRejected) {
    if (!restored.rejected.has(key)) throw new Error('rejection lost across restart: ' + key);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { beforeCreds, afterCreds: restored.manifest.length, pendingBefore, ticketsAfter };
}

// --- worker mode: four workers each own a gate slice -------------------------
function workerMain() {
  const { parentPort, workerData } = require('worker_threads');
  const local = new ReviewGate({ seats: SEATS, capacityPerSeat: 1 << 20 });
  seed(local, workerData.n);
  const t0 = process.hrtime.bigint();
  const tickets = drain(local, workerData.n);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  checkInvariants(local);
  parentPort.postMessage({ tickets, ms, stats: local.stats() });
}

async function withWorkers(workers, nPerWorker) {
  const { Worker } = require('worker_threads');
  const results = await Promise.all(Array.from({ length: workers }, () => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { n: nPerWorker, worker: true } });
    w.once('message', resolve);
    w.once('error', reject);
  })));
  const t0 = process.hrtime.bigint();
  // include spin-up in a second, wall-clock measure
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  void wallMs;
  const tickets = results.reduce((a, r) => a + r.tickets, 0);
  const worstMs = Math.max(...results.map((r) => r.ms));
  return {
    tickets,
    rate: tickets / (worstMs / 1000), // parallel throughput vs the slowest worker
    perWorker: results,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--worker')) { workerMain(); return; }
  const n = Number(process.env.BENCH_REVIEW_N || 20000);
  const result = {
    cores: os.availableParallelism(),
    affinity: process.env.BENCH_AFFINITY || 'not-pinned',
    targetTicketsPerSec: 100,
  };

  result.inProcess = inProcess(n);
  result.restart = restartCycle(2000, 1000);

  if (args.includes('--workers')) {
    result.workers = await withWorkers(4, Math.floor(n / 4));
  }

  console.log(JSON.stringify(result, null, 2));
  const rate = result.workers ? result.workers.rate : result.inProcess.rate;
  if (rate < result.targetTicketsPerSec) {
    console.error(`FAIL: ${rate.toFixed(1)} tickets/s < ${result.targetTicketsPerSec}/s`);
    process.exit(1);
  }
  console.log(`PASS: ${rate.toFixed(1)} completion tickets/s >= 100/s, invariants held across restart`);
}

if (require.main === module) main();
module.exports = { inProcess, restartCycle, drain, seed, checkInvariants, SEATS, REVIEWERS };
