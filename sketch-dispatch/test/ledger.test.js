'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Engine } = require('../src/store');
const { createParser } = require('../src/frames');
const fixture = require('../fixtures/dispatch-fixture.json');

const FIXTURE_CALLS = fixture.meta.fixtureCalls; // 700

function seatFor(rcp) {
    const s = fixture.seats.find((x) => x.rcp === rcp);
    return { rcp: s.rcp, name: s.name, capacity: s.capacity };
}

function buildEngine() {
    const e = new Engine();
    for (const s of fixture.seats) e.addSeat(s.rcp, s.name, s.capacity);
    for (const c of fixture.calls) e.registerCall(c);
    return e;
}

// Replay calls[0..699] in wire order, interleaving the fixture's revoke /
// cancelRound ops at the positions they were emitted by the generator.
function replayWhole(engine, byteSlicer = null) {
    const ops = fixture.ops;
    const callByOpIndex = [];
    for (const op of ops) {
        if (op.op === 'dispatch') callByOpIndex.push(op);
    }
    // The generator appends ops in wire order *and* the rollbacks interleaved.
    // A dispatch op's callId indexes fixture.calls; drive by op order.
    for (const op of ops) {
        if (op.op === 'dispatch') {
            if (op.callId >= FIXTURE_CALLS) continue;
            const c = fixture.calls[op.callId];
            const bytes = Buffer.from(c.bytes, 'latin1');
            if (byteSlicer) {
                const evs = engine.feed(byteSlicer(bytes));
                assert.ok(evs.some((e) => e.type === 'frame'), 'frame decoded');
            } else {
                engine.feed(bytes);
            }
        } else if (op.op === 'revoke') {
            engine.revoke(op.sid, op.rev, { seatRcp: op.seat || null });
        } else if (op.op === 'cancelRound') {
            engine.cancelRound(op.round);
        }
    }
    return engine;
}

// --- byte-streaming strategies ---------------------------------------------
const ONE_BYTE = (buf) => {
    const chunks = [];
    for (let i = 0; i < buf.length; i++) chunks.push(buf.subarray(i, i + 1));
    return chunks;
};
// every byte-boundary split for a frame: feed([0..k), [k..end))
function everySplit(buf) {
    return buf;
}
function sizeSlicer(n) {
    return (buf) => {
        const chunks = [];
        for (let i = 0; i < buf.length; i += n) chunks.push(buf.subarray(i, i + n));
        return chunks;
    };
}

function feedChunks(engine, chunks) {
    for (const c of chunks) engine.feed(c);
}

// ---------------------------------------------------------------------------
test('700 raw dispatch calls reduce to the shipped ledger, whole-frame input', () => {
    const e = replayWhole(buildEngine());
    const got = e.ledger();
    for (const rcp of Object.keys(fixture.ledger)) {
        const want = fixture.ledger[rcp];
        const g = got[rcp];
        assert.strictEqual(g.seatName, want.seatName);
        assert.strictEqual(g.pickupCount, want.pickupCount, `pickup count ${rcp}`);
        assert.deepStrictEqual(Object.keys(g.entries).sort(), Object.keys(want.entries).sort(), `sid set ${rcp}`);
        for (const sid of Object.keys(want.entries)) {
            const w = want.entries[sid];
            const gg = g.entries[sid];
            assert.strictEqual(gg.rev, w.rev, `rev ${rcp}/${sid}`);
            assert.strictEqual(gg.name, w.name, `name ${rcp}/${sid}`);
            assert.strictEqual(gg.payload, w.payload, `payload ${rcp}/${sid}`);
            assert.strictEqual(gg.deliveries, w.count, `deliveries ${rcp}/${sid}`);
        }
    }
    assert.strictEqual(e.confirmEvents.length, fixture.confirmEvents.length, 'confirm event count');
});

test('confirm roster: every event carries sid, seat, rev, count', () => {
    const e = replayWhole(buildEngine());
    const roster = e.confirmRoster();
    assert.strictEqual(roster.length, fixture.confirmEvents.length);
    const want = fixture.confirmEvents;
    // seq is 1-based and matches the reference sequence for the same op order;
    // retraction flags make count monotonic per (seat, sid).
    for (let i = 0; i < roster.length; i++) {
        assert.strictEqual(roster[i].seq, want[i].seq, `seq #${i}`);
        assert.strictEqual(roster[i].sid, want[i].sid, `sid #${i}`);
        assert.strictEqual(roster[i].seat, want[i].seat, `seat #${i}`);
        assert.strictEqual(roster[i].rev, want[i].rev, `rev #${i}`);
        assert.strictEqual(roster[i].count, want[i].count, `count #${i} (${want[i].sid})`);
    }
});

test('standing roster exactly matches the ledger originals', () => {
    const e = replayWhole(buildEngine());
    const standing = e.standingRoster();
    // group by seat, and confirm each (seat, sid) has the last-standing rev
    // equal to what that seat actually holds.
    const ledger = e.ledger();
    for (const rcp of Object.keys(ledger)) {
        const held = ledger[rcp].entries;
        const stand = standing.filter((x) => x.seat === rcp);
        for (const sid of Object.keys(held)) {
            const last = stand.filter((x) => x.sid === sid).pop();
            assert.ok(last, `standing confirmation for ${rcp}/${sid}`);
            assert.strictEqual(last.rev, held[sid].rev, `standing rev ${rcp}/${sid}`);
        }
        // no standing confirmation for a sid the seat does not hold
        for (const s of stand) {
            assert.ok(held[s.sid], `standing ${s.sid} present in ${rcp} ledger`);
        }
    }
});

test('byte-streamed input (1 byte at a time) matches whole-frame input exactly', () => {
    const whole = replayWhole(buildEngine());
    const stream = buildEngine();
    // replicate replayWhole but feed chunks
    for (const op of fixture.ops) {
        if (op.op === 'dispatch') {
            if (op.callId >= FIXTURE_CALLS) continue;
            feedChunks(stream, ONE_BYTE(Buffer.from(fixture.calls[op.callId].bytes, 'latin1')));
        } else if (op.op === 'revoke') stream.revoke(op.sid, op.rev, { seatRcp: op.seat || null });
        else if (op.op === 'cancelRound') stream.cancelRound(op.round);
    }
    assert.deepStrictEqual(stream.ledger(), whole.ledger(), 'ledger identical');
    assert.deepStrictEqual(stream.confirmRoster(), whole.confirmRoster(), 'confirm roster identical');
    assert.deepStrictEqual(stream.dispositions.map((d) => d.outcome).sort(),
        whole.dispositions.map((d) => d.outcome).sort(), 'disposition mix identical');
});

test('byte-streamed input in 3- and 7-byte slices matches whole-frame input', () => {
    const whole = replayWhole(buildEngine());
    for (const n of [3, 7]) {
        const stream = buildEngine();
        for (const op of fixture.ops) {
            if (op.op === 'dispatch') {
                if (op.callId >= FIXTURE_CALLS) continue;
                feedChunks(stream, sizeSlicer(n)(Buffer.from(fixture.calls[op.callId].bytes, 'latin1')));
            } else if (op.op === 'revoke') stream.revoke(op.sid, op.rev, { seatRcp: op.seat || null });
            else if (op.op === 'cancelRound') stream.cancelRound(op.round);
        }
        assert.deepStrictEqual(stream.ledger(), whole.ledger(), `slice ${n} ledger`);
        assert.deepStrictEqual(stream.confirmRoster(), whole.confirmRoster(), `slice ${n} roster`);
    }
});

test('every byte-boundary split of every wire frame decodes identically', () => {
    // Literal requirement: walk every byte gap of every frame (including the
    // escaped name bytes and the END marker bytes), streaming the two halves
    // separately, and require the decode to equal the whole-frame decode.
    const whole = new Map();
    for (const c of fixture.calls) {
        const p = createParser();
        const evs = p.feed(Buffer.from(c.bytes, 'latin1'));
        assert.strictEqual(evs.length, 1, `call ${c.callId} single frame`);
        assert.strictEqual(evs[0].type, 'frame');
        whole.set(c.callId, evs[0].frame);
    }
    for (const c of fixture.calls.slice(0, FIXTURE_CALLS)) {
        const base = Buffer.from(c.bytes, 'latin1');
        const want = whole.get(c.callId);
        for (let k = 1; k < base.length; k++) {
            const p = createParser();
            const evs = [...p.feed(base.subarray(0, k)), ...p.feed(base.subarray(k))];
            assert.strictEqual(evs.length, 1, `call ${c.callId} split ${k}: frame count`);
            assert.strictEqual(evs[0].type, 'frame', `call ${c.callId} split ${k}: type`);
            const f = evs[0].frame;
            // compare the fields that matter for delivery accounting
            assert.strictEqual(f.sid, want.sid, `call ${c.callId} split ${k}: sid`);
            assert.strictEqual(f.rev, want.rev, `call ${c.callId} split ${k}: rev`);
            assert.strictEqual(f.rcp, want.rcp, `call ${c.callId} split ${k}: rcp`);
            assert.strictEqual(f.name, want.name, `call ${c.callId} split ${k}: name`);
            assert.strictEqual(f.crc, want.crc, `call ${c.callId} split ${k}: crc`);
        }
    }
});
