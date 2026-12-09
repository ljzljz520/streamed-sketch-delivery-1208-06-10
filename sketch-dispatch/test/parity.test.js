'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Engine } = require('../src/store');
const fixture = require('../fixtures/dispatch-fixture.json');

const FIXTURE_CALLS = fixture.meta.fixtureCalls;

function build() {
    const e = new Engine();
    for (const s of fixture.seats) e.addSeat(s.rcp, s.name, s.capacity);
    for (const c of fixture.calls) e.registerCall(c);
    return e;
}

function replay() {
    const e = build();
    for (const op of fixture.ops) {
        if (op.op === 'dispatch') {
            if (op.callId >= FIXTURE_CALLS) continue;
            e.feed(Buffer.from(fixture.calls[op.callId].bytes, 'latin1'));
        } else if (op.op === 'revoke') e.revoke(op.sid, op.rev, { seatRcp: op.seat || null });
        else if (op.op === 'cancelRound') e.cancelRound(op.round);
    }
    return e;
}

test('author pending never appears in any recipient view', () => {
    const e = build();
    // Half-deliver 50 calls and hold their tails; the author sees 50 pending.
    const sids = [];
    for (let i = 0; i < 50; i++) {
        const seat = fixture.seats[i % fixture.seats.length];
        const sid = i.toString(16).padStart(16, '0');
        const bytes = Buffer.from(fixture.calls[i].bytes, 'latin1');
        const cut = Math.floor(bytes.length * 0.4);
        e.feed(bytes.subarray(0, cut));
        sids.push(sid);
    }
    const author = e.authorView();
    assert.ok(author.bufferedBytes > 0, 'author sees buffered bytes');
    for (const s of fixture.seats) {
        assert.strictEqual(e.recipientView(s.rcp).originals.length, 0,
            `seat ${s.rcp} has no originals while only partials arrived`);
    }
});

test('recipient-wire confirmations match an independent whole-frame reduction, call for call', () => {
    // Independent reference: apply every complete frame (calls[0..699]) in wire
    // order, honouring the ops log; compare per-call verdicts to what the
    // streaming engine recorded.
    const ref = require('../fixtures/reference');
    const states = new Map(fixture.seats.map((s) => [s.rcp, ref.makeState(s.capacity)]));
    const revoked = new Set();
    const cancelled = new Set();
    const refEvents = [];
    let seq = 0;
    for (const op of fixture.ops) {
        if (op.op === 'dispatch') {
            if (op.callId >= FIXTURE_CALLS) continue;
            const c = fixture.calls[op.callId];
            const v = ref.applyDispatch(states.get(c.seat), c, c.round, revoked, cancelled);
            if (v === 'confirmed') {
                const held = states.get(c.seat).held.get(c.sid);
                refEvents.push({ seq: ++seq, sid: c.sid, seat: c.seat, rev: c.rev, count: held.count });
            }
            c._refVerdict = v;
        } else if (op.op === 'revoke') {
            if (op.seat) revoked.add(`${op.sid}:${op.rev}:${op.seat}`);
            else revoked.add(`${op.sid}:${op.rev}`);
            const targets = op.seat ? [op.seat] : fixture.seats.map((s) => s.rcp);
            for (const rcp of targets) ref.withdraw(states.get(rcp), op.sid, op.rev, rcp);
        } else if (op.op === 'cancelRound') {
            cancelled.add(op.round);
            for (const st of states.values()) ref.cancelRound(st, op.round);
        }
    }

    const e = replay();
    // Reference standing state comes from what each seat still *holds* at the
    // end (retracted entries are gone), not from the historical event list.
    const refStanding = new Map();
    for (const [rcp, st] of states) {
        for (const [sid, held] of st.held) {
            refStanding.set(`${rcp}:${sid}`, { rev: held.rev, count: held.count });
        }
    }
    // engine standing roster keyed the same way
    const gotKeyed = new Map();
    for (const g of e.standingRoster()) gotKeyed.set(`${g.seat}:${g.sid}`, g);
    assert.strictEqual(gotKeyed.size, refStanding.size, 'standing (seat,sid) count');
    for (const [k, r] of refStanding) {
        const g = gotKeyed.get(k);
        assert.ok(g, `engine standing missing ${k}`);
        assert.strictEqual(g.rev, r.rev, `rev ${k}`);
        assert.strictEqual(g.count, r.count, `count ${k}`);
    }
    // held originals must match the reference ledger one for one
    for (const [rcp, st] of states) {
        const view = e.recipientView(rcp);
        assert.strictEqual(view.pickupCount, st.held.size, `pickup count ${rcp}`);
        for (const [sid, held] of st.held) {
            const orig = view.originals.find((o) => o.sid === sid);
            assert.ok(orig, `original ${rcp}/${sid}`);
            assert.strictEqual(orig.rev, held.rev, `original rev ${rcp}/${sid}`);
            assert.strictEqual(orig.payload, held.payload, `original payload ${rcp}/${sid}`);
        }
    }
    // and every engine confirmation's call verdict must equal the reference
    // verdict for that call
    const verdicts = new Map();
    for (const d of e.dispositions) if (d.callId !== null && d.callId !== undefined) verdicts.set(d.callId, d.outcome);
    let checked = 0;
    for (let id = 0; id < FIXTURE_CALLS; id++) {
        const c = fixture.calls[id];
        if (!c._refVerdict) continue;
        const engineOutcome = verdicts.get(id);
        assert.ok(engineOutcome, `call ${id} has a disposition`);
        assert.strictEqual(engineOutcome, c._refVerdict, `call ${id} verdict (${c.sid})`);
        checked++;
    }
    assert.ok(checked > 600, `checked ${checked} calls`);
});
