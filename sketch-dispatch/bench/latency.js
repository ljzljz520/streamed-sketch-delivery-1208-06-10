'use strict';

// Latency benchmark: from "dispatch reaches complete state" to "recipient seat
// can see the original", P95 must be < 100 ms on 2 cores.
//
//   taskset -c 0,1 npm run bench
//
// Two workloads:
//  * individual  — one dispatch, split into three wire chunks, timed until
//                  recipientView reflects it.
//  * batched     — K complete dispatches delivered in one read (a realistic
//                  socket batch); each frame is timed from the batch handoff to
//                  its visibility, so later frames absorb their queue position.

const { Engine } = require('../src/store');
const { encodeFrame } = require('../src/frames');

const SEATS = [
    { rcp: 'a1b2c3d4e5f6', name: '王荔' },
    { rcp: '0f9e8d7c6b5a', name: '王荔' },
    { rcp: '112233445566', name: '陈砚' },
    { rcp: 'aabbccddeeff', name: '赵烛' },
];

function percentile(sorted, p) {
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function summarize(samples) {
    const s = samples.slice().sort((a, b) => a - b);
    return {
        n: s.length,
        p50: +percentile(s, 50).toFixed(4),
        p95: +percentile(s, 95).toFixed(4),
        p99: +percentile(s, 99).toFixed(4),
        max: +s[s.length - 1].toFixed(4),
        mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(4),
    };
}
function setup() {
    const e = new Engine();
    for (const s of SEATS) e.addSeat(s.rcp, s.name, 1 << 20);
    return e;
}
const hexSid = (i) => i.toString(16).padStart(16, '0');

function measureIndividual(iterations) {
    const e = setup();
    const samples = [];
    for (let i = 0; i < iterations; i++) {
        const seat = SEATS[i % SEATS.length];
        const sid = hexSid(i);
        const bytes = encodeFrame({ sid, rev: 0, rcp: seat.rcp, name: '王荔', pad: '草图-' + i });
        e.registerCall({ callId: i, round: i, sid, rev: 0, seat: seat.rcp, seatName: seat.name, name: '王荔', pad: '草图-' + i, bytes: bytes.toString('latin1') });
        const t0 = process.hrtime.bigint();
        const a = Math.floor(bytes.length / 3);
        e.feed(bytes.subarray(0, a));
        e.feed(bytes.subarray(a, 2 * a));
        e.feed(bytes.subarray(2 * a));
        const view = e.recipientView(seat.rcp);
        if (!view.originals.some((o) => o.sid === sid)) throw new Error('sketch not visible');
        samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    return samples;
}

// A batch of K complete frames is handed over as one read. Frame j is fed in
// order; its latency is measured from the batch start (t0) to visibility, which
// includes the commits of frames 0..j that share the read.
function measureBatched(iterations, K) {
    const e = setup();
    const samples = [];
    for (let i = 0; i < iterations; i += K) {
        const batch = [];
        for (let j = 0; j < K && i + j < iterations; j++) {
            const n = i + j;
            const seat = SEATS[n % SEATS.length];
            const sid = hexSid(n);
            const bytes = encodeFrame({ sid, rev: 0, rcp: seat.rcp, name: '王荔', pad: 'b' + n });
            e.registerCall({ callId: n, round: n, sid, rev: 0, seat: seat.rcp, seatName: seat.name, name: '王荔', pad: 'b' + n, bytes: bytes.toString('latin1') });
            batch.push({ sid, seat, bytes });
        }
        const t0 = process.hrtime.bigint();
        for (const f of batch) {
            e.feed(f.bytes);
            const view = e.recipientView(f.seat.rcp);
            if (!view.originals.some((o) => o.sid === f.sid)) throw new Error('batched sketch not visible');
            samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
        }
    }
    return samples;
}

function main() {
    const iterations = Number(process.env.BENCH_ITERS || 20000);
    const K = Number(process.env.BENCH_BATCH || 16);
    const t0 = process.hrtime.bigint();
    const ind = summarize(measureIndividual(iterations));
    const bat = summarize(measureBatched(iterations, K));
    const durMs = Number(process.hrtime.bigint() - t0) / 1e6;

    console.log(JSON.stringify({
        cores: require('os').availableParallelism(),
        cpus: require('os').cpus().length,
        affinity: process.env.BENCH_AFFINITY || 'not-pinned',
        batch: K,
        totalMs: +durMs.toFixed(1),
        individual: ind,
        batched: bat,
    }, null, 2));

    const worst = Math.max(ind.p95, bat.p95);
    if (worst >= 100) {
        console.error(`FAIL: P95 ${worst.toFixed(3)} ms >= 100 ms`);
        process.exit(1);
    }
    console.log(`PASS: P95 ${worst.toFixed(4)} ms < 100 ms (${ind.n + bat.n} samples)`);
}
if (require.main === module) main();
module.exports = { measureIndividual, measureBatched, summarize };
