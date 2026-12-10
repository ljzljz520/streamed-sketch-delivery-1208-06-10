'use strict';

// Per-item human review gate, installed *in front of* the dispatch engine.
//
// Flow: assistant recommends recipients in batches; complete frames land here
// as pending candidates. A reviewer approves, rejects, or reassigns each one.
// Only an approval whose frame the engine actually confirms produces a dispatch
// record (出库凭据). Rejection is sticky: the key joins a durable reject set and
// no late approval, late tail, or re-fed frame can ever move it downstream.
//
// Candidate identity is the wire triple `${sid}:${rev}:${rcp}` — display names
// never participate, so two same-named authors/seats stay independent.
//
// Every state transition is append-logged (ReviewJournal). A restart rebuilds
// the gate purely by replaying the journal, so a rejected sketch is never
// re-dispatched and an already-picked-up sketch is never delivered twice.

const fs = require('fs');
const path = require('path');
const { Engine, performanceNow } = require('./store');
const { createParser, encodeFrame } = require('./frames');

class ReviewError extends Error {}

const keyOf = (sid, rev, rcp) => `${sid}:${rev}:${rcp}`;
const TERMINAL = new Set(['approved', 'rejected', 'superseded']);

class ReviewJournal {
  constructor({ file = null } = {}) {
    this.file = file;
    this.entries = [];
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (!fs.existsSync(file)) fs.writeFileSync(file, '');
    }
  }

  append(entry) {
    const rec = { ts: this.entries.length, ...entry };
    this.entries.push(rec);
    if (this.file) fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
    return rec;
  }

  static read(file) {
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    for (const line of text.split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
    return out;
  }
}

class ReviewGate {
  constructor({ seats = [], capacityPerSeat = 64, journal = null, now = performanceNow } = {}) {
    this.now = now;
    this.journal = journal;
    this.engine = new Engine({ capacityPerSeat, now });
    this.seatInfo = new Map(); // rcp -> { name, capacity }
    for (const s of seats) this.addSeat(s.rcp, s.name, s.capacity);
    this.candidates = new Map(); // key -> candidate
    this.rejected = new Set();   // keys that may never be dispatched
    this.streams = new Map();    // streamId -> parser (multiplexed in-flight calls)
    this.manifest = [];          // 出库凭据: one per real delivery, append order
    this.byConfirmSeq = new Map();
    this.verdicts = [];          // terminal review decisions, audit trail
    this.dropped = [];           // frames that never became candidates
    this.roundSeq = 1000;
    this.recovered = false;
  }

  addSeat(rcp, name, capacity) {
    this.engine.addSeat(rcp, name, capacity);
    this.seatInfo.set(rcp, { name, capacity: capacity ?? this.engine.capacityPerSeat });
  }

  _log(entry) {
    if (this.journal) this.journal.append(entry);
  }

  // --- assistant side: incremental wire feeds, multiplexed by stream --------
  // Each incremental call owns a parser, so two calls can interleave their
  // chunks without one truncating the other on the wire.
  feed(chunk, { stream = 'default' } = {}) {
    let parser = this.streams.get(stream);
    if (!parser) {
      parser = createParser();
      this.streams.set(stream, parser);
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1');
    const events = parser.feed(buf);
    for (const ev of events) {
      if (ev.type === 'frame') this._enqueue(ev.frame, { via: 'wire' });
      else this.dropped.push({ outcome: ev.type, reason: ev.reason || null, at: this.now() });
    }
    return events;
  }

  // Partial-frame view across every in-flight incremental call. Half-spoken
  // recommendations show here and nowhere else.
  authorView() {
    const pending = [];
    for (const [stream, parser] of this.streams) {
      const pv = parser.preview();
      if (pv) pending.push({ stream, ...pv });
    }
    return { streams: [...this.streams.keys()], pending };
  }

  _enqueue(frame, { via = 'wire' } = {}) {
    const key = keyOf(frame.sid, frame.rev, frame.rcp);
    if (this.rejected.has(key)) {
      this.dropped.push({ outcome: 'already-rejected', key, at: this.now() });
      return null;
    }
    const existing = this.candidates.get(key);
    if (existing) {
      existing.arrivals += 1;
      if (existing.state === 'pending') return existing;
      // approved/rejected/superseded: a re-fed frame changes nothing.
      this.dropped.push({ outcome: 'duplicate-arrival', key, state: existing.state, at: this.now() });
      return existing;
    }
    const callId = this.engine.callIndex.has(key)
      ? this.engine.callIndex.get(key) : null;
    const call = callId === null ? null : this.engine.calls[callId];
    const c = {
      key,
      sid: frame.sid,
      rev: frame.rev,
      rcp: frame.rcp,
      name: frame.name,
      payload: frame.pad ? frame.pad.toString('utf8') : '',
      callId,
      round: call ? call.round : -1,
      state: 'pending',
      approver: null,
      rejecter: null,
      reason: null,
      supersedeKey: null,
      arrivals: 1,
      arrivedAt: this.now(),
      decidedAt: null,
      manifestSeq: null,
      via,
    };
    this.candidates.set(key, c);
    this._log({ t: 'enqueue', key, sid: c.sid, rev: c.rev, rcp: c.rcp,
      name: c.name, payload: c.payload, round: c.round });
    return c;
  }

  // Register the wire record of an assistant recommendation before its bytes
  // are fed (mirrors the bench's makeCall/registerCall accounting).
  registerCall({ sid, rev, rcp, name, pad = '', round = null }) {
    const seat = this.engine.seats.get(rcp);
    if (!seat) throw new ReviewError('unknown-seat:' + rcp);
    return this.engine.makeCall({
      round: round ?? this.roundSeq++, sid, rev, seat,
      name: name ?? seat.name, pad,
    });
  }

  // --- reviewer side ---------------------------------------------------------
  approve(keyOrTriple, reviewer) {
    const key = this._normKey(keyOrTriple);
    const who = cleanReviewer(reviewer);
    const c = this.candidates.get(key);
    if (!c) throw new ReviewError('unknown-candidate:' + key);
    if (c.state === 'rejected') {
      // Sticky rejection wins over every late instruction.
      this.dropped.push({ outcome: 'late-approval-ignored', key, at: this.now() });
      return { ok: false, reason: 'stuck-rejected', candidate: c };
    }
    if (c.state === 'superseded') throw new ReviewError('candidate-superseded:' + key);
    if (c.state === 'approved') {
      return { ok: true, duplicated: true, manifest: this.manifest[c.manifestSeq] };
    }
    const frame = encodeFrame({ sid: c.sid, rev: c.rev, rcp: c.rcp, name: c.name, pad: c.payload });
    const before = this.engine.confirmEvents.length;
    const dBefore = this.engine.dispositions.length;
    this.engine.feed(frame);
    const confirmed = this.engine.confirmEvents.length > before;
    if (!confirmed) {
      const disp = this.engine.dispositions[dBefore] || { outcome: 'not-confirmed' };
      // The sketch stays on the queue: an approval that the engine cannot take
      // is no approval. No dispatch record exists until one really lands.
      return { ok: false, reason: disp.outcome, candidate: c };
    }
    const ev = this.engine.confirmEvents[before];
    c.state = 'approved';
    c.approver = who;
    c.decidedAt = this.now();
    c.manifestSeq = this.manifest.length;
    const entry = {
      seq: this.manifest.length + 1,
      key: c.key, sid: c.sid, rev: c.rev, rcp: c.rcp,
      name: c.name, payload: c.payload,
      reviewer: who, approvedAt: c.decidedAt,
      confirmSeq: ev.seq, callId: c.callId,
    };
    this.manifest.push(entry);
    this.byConfirmSeq.set(ev.seq, entry);
    this.verdicts.push({ kind: 'approve', key, reviewer: who, at: c.decidedAt, manifestSeq: entry.seq - 1 });
    this._log({ t: 'approve', key, reviewer: who });
    return { ok: true, delivered: true, manifest: entry };
  }

  reject(keyOrTriple, reviewer, reason = 'reviewer rejected') {
    const key = this._normKey(keyOrTriple);
    const who = cleanReviewer(reviewer);
    const c = this.candidates.get(key);
    if (!c) throw new ReviewError('unknown-candidate:' + key);
    if (c.state === 'rejected') return { ok: true, duplicated: true, candidate: c };
    if (c.state === 'approved') {
      throw new ReviewError('already-delivered: withdraw via revoke, not reject');
    }
    if (c.state === 'superseded') return { ok: true, duplicated: true, candidate: c };
    c.state = 'rejected';
    c.rejecter = who;
    c.reason = reason;
    c.decidedAt = this.now();
    this.rejected.add(key);
    this.verdicts.push({ kind: 'reject', key, reviewer: who, reason, at: c.decidedAt });
    this._log({ t: 'reject', key, reviewer: who, reason });
    return { ok: true, candidate: c };
  }

  // Move a pending candidate to a different recipient seat. The old candidate
  // is superseded (never dispatchable); a fresh pending candidate is born.
  reassign(keyOrTriple, newRcp, reviewer, { name } = {}) {
    const key = this._normKey(keyOrTriple);
    const who = cleanReviewer(reviewer);
    const c = this.candidates.get(key);
    if (!c) throw new ReviewError('unknown-candidate:' + key);
    if (c.state !== 'pending') throw new ReviewError('not-pending:' + key);
    const seat = this.engine.seats.get(newRcp);
    if (!seat) throw new ReviewError('unknown-seat:' + newRcp);
    const newKey = keyOf(c.sid, c.rev, newRcp);
    if (this.rejected.has(newKey)) throw new ReviewError('target-previously-rejected:' + newKey);
    const clash = this.candidates.get(newKey);
    if (clash && clash.state === 'pending') throw new ReviewError('target-candidate-exists:' + newKey);
    if (clash && clash.state === 'approved') throw new ReviewError('target-already-delivered:' + newKey);

    c.state = 'superseded';
    c.decidedAt = this.now();
    c.supersedeKey = newKey;
    this._log({ t: 'supersede', key, newKey, reviewer: who });

    const nextName = name ?? seat.name;
    const call = this.registerCall({
      sid: c.sid, rev: c.rev, rcp: newRcp, name: nextName, pad: c.payload,
    });
    const fresh = this._enqueue({
      sid: c.sid, rev: c.rev, rcp: newRcp,
      name: nextName, pad: Buffer.from(c.payload, 'utf8'),
    }, { via: 'reassign' });
    fresh.round = call.round;
    fresh.callId = call.callId;
    return { ok: true, candidate: fresh, superseded: c };
  }

  // Downstream rollback (author withdrawal / round cancel). Journaled so a
  // replay reproduces the exact retraction set.
  revoke(sid, rev, opts = {}) {
    this.engine.revoke(sid, rev, opts);
    this._log({ t: 'revoke', sid, rev, seatRcp: opts.seatRcp || null, reason: opts.reason || null });
    return { ok: true };
  }

  cancelRound(round) {
    this.engine.cancelRound(round);
    this._log({ t: 'cancelRound', round });
    return { ok: true, round };
  }

  // --- views -----------------------------------------------------------------
  queue() {
    return [...this.candidates.values()]
      .filter((c) => c.state === 'pending')
      .sort((a, b) => (a.arrivedAt < b.arrivedAt ? -1 : a.arrivedAt > b.arrivedAt ? 1 : 0))
      .map((c) => this._public(c));
  }

  history() {
    return [...this.candidates.values()]
      .filter((c) => TERMINAL.has(c.state))
      .sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0))
      .map((c) => this._public(c));
  }

  // The last *valid* approver per sketch sid: whoever's approval produced the
  // newest standing delivery for that sid.
  lastApprover(sid) {
    let best = null;
    for (const m of this.manifest) {
      if (m.sid !== sid) continue;
      if (!best || m.approvedAt > best.approvedAt) best = m;
    }
    if (!best) return null;
    return { sid, reviewer: best.reviewer, rcp: best.rcp, rev: best.rev, manifestSeq: best.seq };
  }

  lastApprovers() {
    const out = new Map();
    for (const m of this.manifest) {
      const cur = out.get(m.sid);
      if (!cur || m.approvedAt > cur.approvedAt) out.set(m.sid, m);
    }
    return [...out.values()].map((m) => ({
      sid: m.sid, reviewer: m.reviewer, rcp: m.rcp, rev: m.rev, manifestSeq: m.seq,
    }));
  }

  // What reviewers can still act on right now.
  claimable() {
    return this.queue().map((c) => c.key);
  }

  // Delivery credentials whose underlying confirmation has since been pulled
  // back (revoke / round cancel).
  withdrawals() {
    const out = [];
    for (const m of this.manifest) {
      const ev = this.engine.confirmEvents[m.confirmSeq - 1];
      if (ev && ev.retracted) {
        out.push({ ...m, retractedBy: ev.retractedBy });
      }
    }
    return out;
  }

  manifestView() {
    return this.manifest.map((m) => {
      const ev = this.engine.confirmEvents[m.confirmSeq - 1];
      return { ...m, retracted: !!(ev && ev.retracted), retractedBy: ev ? ev.retractedBy || null : null };
    });
  }

  recipientViews() {
    const out = {};
    for (const rcp of this.seatInfo.keys()) out[rcp] = this.engine.recipientView(rcp);
    return out;
  }

  stats() {
    const counts = { pending: 0, approved: 0, rejected: 0, superseded: 0 };
    for (const c of this.candidates.values()) counts[c.state]++;
    return {
      ...counts,
      queued: counts.pending,
      dispatched: this.manifest.length,
      standing: this.engine.standingRoster().length,
      rejectedKeys: this.rejected.size,
      dropped: this.dropped.length,
    };
  }

  snapshot() {
    return {
      queue: this.queue(),
      history: this.history(),
      rejected: [...this.rejected],
      manifest: this.manifestView(),
      withdrawals: this.withdrawals(),
      lastApprovers: this.lastApprovers(),
      seats: this.recipientViews(),
      author: this.authorView(),
      stats: this.stats(),
      recovered: this.recovered,
    };
  }

  _public(c) {
    return {
      key: c.key, sid: c.sid, rev: c.rev, rcp: c.rcp,
      seatName: this.seatInfo.get(c.rcp)?.name || c.rcp,
      name: c.name, payload: c.payload, state: c.state,
      approver: c.approver, rejecter: c.rejecter, reason: c.reason,
      supersedeKey: c.supersedeKey, manifestSeq: c.manifestSeq,
      arrivedAt: c.arrivedAt, decidedAt: c.decidedAt,
    };
  }

  _normKey(k) {
    if (typeof k === 'string') return k;
    return keyOf(k.sid, k.rev, k.rcp);
  }

  // --- durable restart -------------------------------------------------------
  // Rebuild a gate from journal entries alone. Rejected keys stay rejected,
  // approvals redeliver in original order, and the engine's idempotency plus
  // the reject set guarantee no rejected sketch and no duplicate goes out.
  static restore({ file, seats, capacityPerSeat = 64, now = performanceNow }) {
    const entries = ReviewJournal.read(file);
    const gate = new ReviewGate({ seats, capacityPerSeat, journal: null, now });
    gate.recovered = true;
    for (const e of entries) {
      if (e.t === 'enqueue') {
        gate._enqueue({
          sid: e.sid, rev: e.rev, rcp: e.rcp, name: e.name,
          pad: Buffer.from(e.payload || '', 'utf8'),
        }, { via: 'journal' });
      } else if (e.t === 'approve') {
        gate.approve(e.key, e.reviewer);
      } else if (e.t === 'reject') {
        gate.reject(e.key, e.reviewer, e.reason);
      } else if (e.t === 'supersede') {
        const old = gate.candidates.get(e.key);
        if (old && old.state === 'pending') {
          old.state = 'superseded';
          old.decidedAt = gate.now();
          old.supersedeKey = e.newKey;
        }
      } else if (e.t === 'revoke') {
        gate.engine.revoke(e.sid, e.rev, { seatRcp: e.seatRcp || null, reason: e.reason || undefined });
      } else if (e.t === 'cancelRound') {
        gate.engine.cancelRound(e.round);
      }
    }
    // Reattach a journal for decisions taken after the restart; keep history.
    gate.journal = new ReviewJournal({ file });
    gate.journal.entries = entries.slice();
    return gate;
  }
}

function cleanReviewer(reviewer) {
  const who = String(reviewer == null ? '' : reviewer).trim();
  if (!who) throw new ReviewError('reviewer-required');
  return who;
}

module.exports = { ReviewGate, ReviewJournal, ReviewError, keyOf };
