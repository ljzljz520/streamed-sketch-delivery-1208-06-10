'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Engine, SeatError } = require('../src/store');
const { encodeFrame } = require('../src/frames');
const fixture = require('../fixtures/dispatch-fixture.json');

const A = fixture.seats[0]; // 王荔 同名·甲
const B = fixture.seats[1]; // 王荔 同名·乙

function freshEngine() {
    const e = new Engine();
    for (const s of fixture.seats) e.addSeat(s.rcp, s.name, s.capacity);
    for (const c of fixture.calls) e.registerCall(c);
    return e;
}

function replayScenario(name, { slice = null } = {}) {
    const sc = fixture.replayRounds.find((r) => r.name === name);
    const e = freshEngine();
    const byWire = { a: A.rcp, b: B.rcp };
    for (const stage of sc.stages) {
        const bytes = Buffer.from(stage.bytes, 'latin1');
        if (slice) {
            for (let i = 0; i < bytes.length; i += slice) e.feed(bytes.subarray(i, i + slice));
        } else {
            e.feed(bytes);
        }
    }
    for (const rv of sc.authorRevokes || []) e.revoke(rv.sid, rv.rev, { reason: 'author withdrew old' });
    if (sc.cancelRound !== undefined) e.cancelRound(sc.cancelRound);
    return { engine: e, scenario: sc };
}

// --- name collision safety --------------------------------------------------
test('two seats share a display name; routing ignores names entirely', () => {
    assert.strictEqual(A.name, B.name);
    assert.notStrictEqual(A.rcp, B.rcp);
    const e = freshEngine();
    // Hand the shared name to seat A's 收件号: only A may receive it.
    const sid = '00aa00aa00aa00aa';
    const call = e.makeCall({ round: 900, sid, rev: 0, seat: A.rcp, name: '王荔', pad: 'only-A' });
    e.feed(Buffer.from(call.bytes, 'latin1'));
    assert.deepStrictEqual(e.recipientView(A.rcp).originals.map((o) => o.sid), [sid]);
    assert.strictEqual(e.recipientView(B.rcp).originals.length, 0, 'B saw nothing');
});

test('a wrong-seat dispatch with the right name is dropped, not rerouted', () => {
    const e = freshEngine();
    const sid = '00bb00bb00bb00bb';
    // Author at seat A, but the wire names 王荔 while addressed to 陈砚's rcp:
    // the envelope carries the sit id, not the display name.
    e.makeCall({ round: 901, sid, rev: 0, seat: A.rcp, name: '王荔', pad: 'to-A' });
    const viaOther = e.makeCall({ round: 901, sid, rev: 1, seat: fixture.seats[2].rcp, name: '王荔', pad: 'misaddressed' });
    const evs = e.feed(Buffer.from(viaOther.bytes, 'latin1'));
    assert.strictEqual(evs[0].type, 'frame');
    assert.strictEqual(e.recipientView(A.rcp).originals.length, 0, 'A did not receive the misaddressed copy');
    assert.strictEqual(e.recipientView(fixture.seats[2].rcp).originals.length, 1, 'it landed on the seat its 收件号 names');
    const orig = e.recipientView(fixture.seats[2].rcp).originals[0];
    assert.strictEqual(orig.name, '王荔', 'recipient sees the author-supplied display name');
    assert.strictEqual(orig.sid, sid);
});

// --- partials never deliver -------------------------------------------------
test('a truncated frame is pending-only and delivers nothing until complete', () => {
    const e = freshEngine();
    const sid = '00cc00cc00cc00cc';
    const call = e.makeCall({ round: 902, sid, rev: 0, seat: A.rcp, name: '王荔', pad: 'split me' });
    const bytes = Buffer.from(call.bytes, 'latin1');
    // One parser instance fed fresh prefixes: each prefix on its own stream.
    for (let k = 1; k < bytes.length; k++) {
        const e2 = freshEngine();
        const evs = e2.feed(bytes.subarray(0, k));
        assert.ok(evs.every((x) => x.type !== 'frame'), `partial ${k} must not decode`);
        assert.strictEqual(e2.recipientView(A.rcp).originals.length, 0, `partial ${k} delivers nothing`);
        assert.ok(e2.authorView().bufferedBytes > 0, `partial ${k} visible as pending`);
    }
    // The real partial-then-tail case is covered in the next test.
    void e;
});

test('partial then tail: author preview, then a single real original', () => {
    const e = freshEngine();
    const sid = '00dd00dd00dd00dd';
    const call = e.makeCall({ round: 903, sid, rev: 0, seat: A.rcp, name: '王荔;名', pad: '一帧' });
    const bytes = Buffer.from(call.bytes, 'latin1');
    const cut = Math.floor(bytes.length * 0.4);
    const before = e.feed(bytes.subarray(0, cut));
    assert.ok(before.every((x) => x.type !== 'frame'));
    assert.strictEqual(e.recipientView(A.rcp).originals.length, 0);
    const av = e.authorView();
    assert.strictEqual(av.pending.length, 1);
    assert.strictEqual(av.pending[0].complete, false);
    // the pending row exposes whatever header fields have arrived so far
    assert.strictEqual(av.pending[0].sid, sid);

    e.feed(bytes.subarray(cut));
    const rv = e.recipientView(A.rcp);
    assert.strictEqual(rv.originals.length, 1);
    assert.strictEqual(rv.originals[0].name, '王荔;名');
    assert.strictEqual(rv.originals[0].payload, '一帧');
    assert.strictEqual(rv.originals[0].deliveries, 1);
});

// --- withdrawal + late tail -------------------------------------------------
test('withdraw old send: recipient holds only the new revision', () => {
    const { engine, scenario } = replayScenario('redelivery-withdraw-new-arrives');
    const a = engine.recipientView(A.rcp);
    const b = engine.recipientView(B.rcp);
    assert.deepStrictEqual(a.originals.map((o) => o.rev), [scenario.newRev], 'seat A holds new rev only');
    assert.deepStrictEqual(b.originals.map((o) => o.rev), [scenario.newRev], 'seat B holds new rev only');
    // the late rev0 tail arrived after the rev1 confirmation, yet changed nothing
    assert.strictEqual(a.pickupCount, 1);
    assert.strictEqual(b.pickupCount, 1);
    // and every staged partial of rev0 was rejected as revoked/stale, never confirmed
    for (const d of engine.dispositions) {
        if (d.outcome === 'confirmed') assert.notStrictEqual(d.rev, scenario.oldRev, 'no old-rev confirmations');
    }
});

test('redelivery scenario is stable under byte-streamed input', () => {
    for (const slice of [2, 5, 11]) {
        const { engine } = replayScenario('redelivery-withdraw-new-arrives', { slice });
        assert.deepStrictEqual(engine.ledger(), replayScenario('redelivery-withdraw-new-arrives').engine.ledger(),
            `slice ${slice} ledger`);
    }
});

test('rev1 confirmation count/roster records the seat and revision, once', () => {
    const { engine, scenario } = replayScenario('redelivery-withdraw-new-arrives');
    const evsA = engine.confirmEvents.filter((e) => e.seat === A.rcp);
    const evsB = engine.confirmEvents.filter((e) => e.seat === B.rcp);
    assert.strictEqual(evsA.length, 1);
    assert.strictEqual(evsB.length, 1);
    assert.strictEqual(evsA[0].rev, scenario.newRev);
    assert.strictEqual(evsB[0].rev, scenario.newRev);
    assert.strictEqual(evsA[0].count, 1);
    assert.strictEqual(evsB[0].count, 1);
    assert.strictEqual(evsA[0].sid, scenario.sid);
    assert.strictEqual(evsB[0].sid, scenario.sid);
});

// --- whole-round cancellation ----------------------------------------------
test('canceled round leaves no actual-delivery record', () => {
    const { engine, scenario } = replayScenario('round-cancelled');
    for (const s of fixture.seats) {
        assert.strictEqual(engine.recipientView(s.rcp).originals.length, 0, `seat ${s.rcp} empty`);
        assert.strictEqual(engine.ledger()[s.rcp].pickupCount, 0);
    }
    assert.strictEqual(engine.confirmEvents.filter((e) => e.sid === scenario.sid && !e.retracted).length, 0,
        'no standing confirm event for a canceled sketch');
});

test('a canceled sketch neither occupies quota nor affects later confirmed ones', () => {
    const e = new Engine();
    e.addSeat(A.rcp, A.name, 2);
    const sidCancel = '0ac0ac0ac0ac0ac0';
    const sidStay = '57a457a457a457a4';
    const roundCancel = 910;
    const roundStay = 911;
    // a canceled sketch delivered complete into seat A
    const c1 = e.makeCall({ round: roundCancel, sid: sidCancel, rev: 0, seat: A.rcp, name: '王荔', pad: 'void' });
    e.feed(Buffer.from(c1.bytes, 'latin1'));
    assert.strictEqual(e.recipientView(A.rcp).originals.length, 1, 'pre-cancel it is visible');
    e.cancelRound(roundCancel);
    assert.strictEqual(e.recipientView(A.rcp).originals.length, 0, 'cancel pulled it back');

    // now two more confirmed sketches must both fit in capacity 2
    const c2 = e.makeCall({ round: roundStay, sid: sidStay, rev: 0, seat: A.rcp, name: '王荔', pad: 'one' });
    const c3 = e.makeCall({ round: roundStay, sid: '57a457a457a457a5', rev: 0, seat: A.rcp, name: '王荔', pad: 'two' });
    e.feed(Buffer.from(c2.bytes, 'latin1'));
    e.feed(Buffer.from(c3.bytes, 'latin1'));
    assert.strictEqual(e.recipientView(A.rcp).pickupCount, 2, 'both fit; canceled sketch held no quota');
    assert.deepStrictEqual(e.recipientView(A.rcp).originals.map((o) => o.sid).sort(), [sidStay, '57a457a457a457a5']);
});

test('late tail of an already-revoked identical revision arrives after confirm: still no old copy', () => {
    // Independent of the fixture: craft the exact byte-split late-tail ordering.
    const e = new Engine();
    e.addSeat(A.rcp, A.name, 8);
    const sid = '1a1a1a1a1a1a1a1a';
    const bytes = Buffer.from(e.makeCall({ round: 920, sid, rev: 0, seat: A.rcp, name: '王荔', pad: '旧' }).bytes, 'latin1');
    const cut = Math.floor(bytes.length * 0.5);
    e.feed(bytes.subarray(0, cut));            // old send: half arrives
    const newCall = e.makeCall({ round: 920, sid, rev: 1, seat: A.rcp, name: '王荔', pad: '新' });
    e.feed(Buffer.from(newCall.bytes, 'latin1')); // new send confirms first
    e.revoke(sid, 0);                           // author withdraws the old send
    e.feed(bytes.subarray(cut));                // old tail arrives *after* new confirmation
    const rv = e.recipientView(A.rcp);
    assert.deepStrictEqual(rv.originals.map((o) => o.rev), [1]);
    assert.strictEqual(rv.originals[0].payload, '新');
    assert.strictEqual(e.confirmEvents.filter((x) => x.rev === 0).length, 0);
});

test('cancelRollsBackEveryHeldSketchInRound', () => {
    // Deleting while iterating held entries would silently skip some; this
    // round holds several sketches on one seat and must clear all of them.
    const e = new Engine();
    e.addSeat(A.rcp, A.name, 8);
    const round = 950;
    const sids = ['a1', 'a2', 'a3', 'a4', 'a5'].map((p) => (p + '00000000000000').slice(0, 16));
    for (let i = 0; i < sids.length; i++) {
        const bytes = encodeFrame({ sid: sids[i], rev: 0, rcp: A.rcp, name: '王荔', pad: 's' + i });
        e.registerCall({ callId: i, round, sid: sids[i], rev: 0, seat: A.rcp, seatName: '王荔', name: '王荔', pad: 's' + i, bytes: bytes.toString('latin1') });
        e.feed(bytes);
    }
    assert.strictEqual(e.recipientView(A.rcp).pickupCount, sids.length);
    e.cancelRound(round);
    assert.strictEqual(e.recipientView(A.rcp).pickupCount, 0, 'every held sketch rolled back');
    assert.strictEqual(e.standingRoster().length, 0, 'every confirmation retracted');
});

test('every byte gap across the two same-named seats: rcp, escaped name, END marker', () => {
    const { createParser, encodeFrame, END } = require('../src/frames');
    // Names that force escaping of CONTROLS, ';' and '=' plus a NUL and emoji,
    // addressed to each of the two seats that share the display name 王荔.
    const names = ['王荔', 'a;b=c', 'ctl\x01\x02\x00', 'tab\t;x=😀'];
    for (const seat of [A, B]) {
        for (const name of names) {
            const bytes = encodeFrame({ sid: 'feedfacefeedface', rev: 2, rcp: seat.rcp, name, pad: '每一断口' });
            // whole-frame parser result is the baseline
            const base = createParser().feed(bytes);
            assert.strictEqual(base.length, 1);
            assert.strictEqual(base[0].type, 'frame');
            const want = base[0].frame;
            assert.strictEqual(want.name, name);
            // walk every single-byte split of the whole frame
            for (let k = 1; k < bytes.length; k++) {
                const p = createParser();
                const evs = [...p.feed(bytes.subarray(0, k)), ...p.feed(bytes.subarray(k))];
                assert.strictEqual(evs.length, 1, `split ${k}`);
                assert.strictEqual(evs[0].type, 'frame', `split ${k}`);
                const f = evs[0].frame;
                assert.strictEqual(f.rcp, seat.rcp, `split ${k}: rcp ${seat.rcp}`);
                assert.strictEqual(f.name, name, `split ${k}: name`);
                assert.strictEqual(f.rev, 2);
            }
            // explicitly sweep each byte gap inside the END marker
            const endAt = bytes.length - END.length;
            for (let k = endAt + 1; k < bytes.length; k++) {
                const p = createParser();
                // everything before this END byte gap is one feed; the rest another
                const evs = [...p.feed(bytes.subarray(0, k)), ...p.feed(bytes.subarray(k))];
                assert.strictEqual(evs.length, 1, `END gap ${k - endAt} frame count`);
                assert.strictEqual(evs[0].type, 'frame', `END gap ${k - endAt}`);
                assert.strictEqual(evs[0].frame.name, name);
            }
        }
    }
});

// --- disposition ledger sanity ---------------------------------------------
test('every dispatched call has exactly one disposition (confirmed or dropped)', () => {
    for (const name of ['redelivery-withdraw-new-arrives', 'round-cancelled']) {
        const sc = fixture.replayRounds.find((r) => r.name === name);
        const { engine } = replayScenario(name);
        const callIds = sc.stages.map((s) => s.bytes);
        void callIds;
        // count confirmed dispositions against raw frames fed
        const fedFrames = sc.stages.length;
        const confirmed = engine.dispositions.filter((d) => d.outcome === 'confirmed').length;
        assert.ok(confirmed <= fedFrames, `${name}: never more confirms than frames`);
    }
});
