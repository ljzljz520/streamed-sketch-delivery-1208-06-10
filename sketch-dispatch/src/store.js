'use strict';

const { encodeFrame, createParser } = require('./frames');

class SeatError extends Error {}

// A recipient seat. Identity is the 12-hex 收件号 (rcp); `name` is a display
// label only and may collide between seats. Nothing is ever routed by name.
class Seat {
  constructor(rcp, name, capacity) {
    this.rcp = rcp;
    this.name = name;
    this.capacity = capacity;
    // sid -> { rev, name, payload, deliveryCount, callId, round }
    this.held = new Map();
    // highest rev ever accepted per sid; blocks late lower-rev tails.
    this.revFloor = new Map();
  }
  get pickupCount() {
    return this.held.size;
  }
}

class Engine {
  constructor({ capacityPerSeat = 8, now = performanceNow } = {}) {
    this.capacityPerSeat = capacityPerSeat;
    this.now = now;
    this.seats = new Map();
    this.byName = new Map(); // name -> rcp[]; deliberately *not* used for routing
    this.seatCapacityDefault = capacityPerSeat;
    this.calls = [];          // raw call log (fixture source of truth)
    this.confirmEvents = [];
    this.dispositions = [];   // every parser-level outcome, for the audit trail
    this.revoked = new Set(); // `${sid}:${rev}` withdrawn by the author
    this.cancelledRounds = new Set();
    this.seq = 0;
    this.pairSeq = new Map(); // `${rcp}:${sid}` -> monotonic delivery attempt counter
    this.callSeq = 0;
    this.callIndex = new Map(); // `${sid}:${rev}:${rcp}` -> callId
    this.parser = createParser();
    this.startedAt = this.now();
    this.completedAt = null;
    this.lastCommit = null;
  }

  addSeat(rcp, name, capacity) {
    if (!/^[0-9a-f]{12}$/.test(rcp)) throw new SeatError('bad-rcp:' + rcp);
    if (this.seats.has(rcp)) throw new SeatError('duplicate-seat:' + rcp);
    const seat = new Seat(rcp, name, capacity ?? this.seatCapacityDefault);
    this.seats.set(rcp, seat);
    const arr = this.byName.get(name) || [];
    arr.push(rcp);
    this.byName.set(name, arr);
    return seat;
  }

  seatsNamed(name) {
    return (this.byName.get(name) || []).slice();
  }

  // Build a raw dispatch call. Returns the wire bytes *and* the call record.
  // This is what the fixture files capture verbatim.
  makeCall({ round, sid, rev, seat, name, pad, note }) {
    const seatObj = typeof seat === 'string' ? this.seats.get(seat) : seat;
    if (!seatObj) throw new SeatError('unknown-seat:' + seat);
    const bytes = encodeFrame({
      sid, rev, rcp: seatObj.rcp,
      name: name ?? seatObj.name,
      pad,
    });
    const call = {
      callId: this.callSeq++,
      round: round ?? 0,
      sid, rev,
      seat: seatObj.rcp,
      seatName: seatObj.name,
      name: name ?? seatObj.name,
      note: note || '',
      bytes: bytes.toString('latin1'),
      byteLength: bytes.length,
    };
    this.calls.push(call);
    this.callIndex.set(`${sid}:${rev}:${seatObj.rcp}`, call.callId);
    return call;
  }

  registerCall(call) {
    this.calls.push(call);
    this.callIndex.set(`${call.sid}:${call.rev}:${call.seat}`, call.callId);
    return call;
  }

  // Author withdraws one dispatch revision. A later complete arrival of that
  // revision is dropped; an already-held copy of that revision is pulled back.
  // Author withdraws one dispatch revision. A later complete arrival of that
  // revision is dropped; an already-held copy of that revision is pulled back.
  // With `seatRcp`, the withdrawal only binds that recipient seat; other seats
  // keep their own copies of the same (sid, rev).
  revoke(sid, rev, { seatRcp = null, reason = 'withdrawn' } = {}) {
    this.revoked.add(seatRcp ? `${sid}:${rev}:${seatRcp}` : `${sid}:${rev}`);
    const targets = seatRcp ? [this.seats.get(seatRcp)].filter(Boolean) : [...this.seats.values()];
    for (const seat of targets) {
      const cur = seat.held.get(sid);
      if (cur && cur.rev === rev) {
        restoreFloor(seat, sid, cur.prevFloor);
        seat.held.delete(sid);
        this._retract(seat, sid, 'revoke');
      }
    }
    this._event('revoke', { sid, rev, seat: seatRcp, reason });
  }

  // Whole round cancelled: no actual-delivery records may survive.
  cancelRound(round) {
    this.cancelledRounds.add(round);
    for (const seat of this.seats.values()) {
      for (const [sid, entry] of [...seat.held]) {
        if (entry.round === round) {
          restoreFloor(seat, sid, entry.prevFloor);
          seat.held.delete(sid);
          this._retract(seat, sid, 'cancel-round');
        }
      }
    }
    this._event('cancel-round', { round });
  }

  // Bytes arriving on the recipient wire. Only complete, CRC-verified frames
  // are eligible; partials live in the author's pending preview only.
  feed(chunk) {
    const events = this.parser.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1'));
    for (const ev of events) {
      if (ev.type === 'frame') this._commit(ev.frame);
      else this.dispositions.push(ev.type === 'broken'
        ? { callId: null, outcome: 'broken', reason: ev.reason }
        : { callId: null, outcome: 'garbage' });
    }
    if (this.completedAt === null && events.some((e) => e.type === 'frame')) {
      this.completedAt = this.now();
    }
    return events;
  }

  _commit(frame) {
    const callId = this.callIndex.get(`${frame.sid}:${frame.rev}:${frame.rcp}`);
    const call = callId === undefined ? null : this.calls[callId];
    const seat = this.seats.get(frame.rcp);
    const disp = (outcome, extra) => this.dispositions.push({ callId: call ? call.callId : null, seat: frame.rcp, outcome, ...extra });

    if (!seat) { disp('unknown-seat'); return; }
    const revKey = `${frame.sid}:${frame.rev}`;
    if (this.revoked.has(revKey) || this.revoked.has(`${revKey}:${frame.rcp}`)) { disp('revoked'); return; }
    if (this.cancelledRounds.has(call ? call.round : -1)) { disp('cancelled-round'); return; }

    const floor = seat.revFloor.get(frame.sid);
    if (floor !== undefined && frame.rev < floor) { disp('stale-rev', { floor }); return; }
    // same rev already held: idempotent duplicate, deliver nothing
    const held = seat.held.get(frame.sid);
    if (held && held.rev === frame.rev) { disp('duplicate'); return; }

    const isReplacement = !!held;
    if (!isReplacement && seat.pickupCount >= seat.capacity) {
      disp('quota-exceeded', { pickupCount: seat.pickupCount });
      return;
    }

    seat.revFloor.set(frame.sid, frame.rev);
    const prevFloor = floor;
    seat.held.set(frame.sid, {
      rev: frame.rev,
      name: frame.name,
      payload: frame.pad ? frame.pad.toString('utf8') : '',
      deliveryCount: (held ? held.deliveryCount : 0) + 1,
      callId: call ? call.callId : null,
      round: call ? call.round : -1,
      prevFloor,
    });

    this.seq += 1;
    const pair = `${frame.rcp}:${frame.sid}`;
    const count = (this.pairSeq.get(pair) || 0) + 1;
    this.pairSeq.set(pair, count);
    const event = {
      seq: this.seq,
      sid: frame.sid,
      rev: frame.rev,
      seat: frame.rcp,
      seatName: seat.name,
      count,
      crc: frame.crc,
      callId: call ? call.callId : null,
      retracted: false,
    };
    seat.held.get(frame.sid).confirmSeq = this.seq;
    this.confirmEvents.push(event);
    this.dispositions.push({ callId: call ? call.callId : null, seat: frame.rcp, outcome: 'confirmed', rev: frame.rev });
    this.lastCommit = { event, at: this.now() };
  }

  _matchCall(frame) {
    const id = this.callIndex.get(`${frame.sid}:${frame.rev}:${frame.rcp}`);
    return id === undefined ? null : this.calls[id];
  }

  // Author seat: pending preview of what has arrived but is not committed.
  authorView() {
    const pv = this.parser.preview();
    return {
      seat: 'author',
      pending: pv ? [{
        sid: pv.sid, rev: pv.rev, rcp: pv.rcp,
        complete: pv.complete, bufferedBytes: pv.bufferedBytes,
      }] : [],
      bufferedBytes: this.parser.buffered,
      revoked: [...this.revoked],
      cancelledRounds: [...this.cancelledRounds],
    };
  }

  // Recipient seat: only actual delivered originals.
  recipientView(rcp) {
    const seat = this.seats.get(rcp);
    if (!seat) throw new SeatError('unknown-seat:' + rcp);
    const originals = [];
    for (const [sid, e] of seat.held) {
      originals.push({ sid, rev: e.rev, name: e.name, payload: e.payload, deliveries: e.deliveryCount });
    }
    originals.sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
    return {
      seat: rcp, seatName: seat.name, capacity: seat.capacity,
      pickupCount: seat.pickupCount, originals,
    };
  }

  ledger() {
    const out = {};
    for (const [rcp, seat] of this.seats) {
      const entries = {};
      for (const [sid, e] of seat.held) entries[sid] = { rev: e.rev, name: e.name, payload: e.payload, deliveries: e.deliveryCount };
      out[rcp] = { seatName: seat.name, pickupCount: seat.pickupCount, entries };
    }
    return out;
  }

  // The held copy was rolled back: its confirmation no longer stands.
  _retract(seat, sid, cause) {
    for (let i = this.confirmEvents.length - 1; i >= 0; i--) {
      const e = this.confirmEvents[i];
      if (e.seat === seat.rcp && e.sid === sid && !e.retracted) {
        e.retracted = true;
        e.retractedBy = cause;
        return;
      }
    }
  }

  // A confirm event is roster-verified: sid, seat, count, crc.
  confirmRoster() {
    return this.confirmEvents.map((e) => ({
      seq: e.seq, sid: e.sid, seat: e.seat, count: e.count, rev: e.rev, retracted: e.retracted,
    }));
  }

  // Confirmations that still stand, i.e. exactly what each seat should be
  // holding according to the roster.
  standingRoster() {
    return this.confirmRoster().filter((e) => !e.retracted);
  }

  _event(kind, payload) {
    this.dispositions.push({ callId: null, outcome: kind, ...payload });
  }
}

function restoreFloor(seat, sid, prevFloor) {
  if (prevFloor === undefined) seat.revFloor.delete(sid);
  else seat.revFloor.set(sid, prevFloor);
}

function performanceNow() {
  return Number(process.hrtime.bigint()) / 1e6;
}

module.exports = { Engine, Seat, SeatError, performanceNow };
