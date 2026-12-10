'use strict';

// Independent whole-frame reference model of the review gate semantics.
// Deliberately simple and synchronous, sharing no code with src/review.js, so
// parity tests cross-check two independent implementations of the same rules:
//
//   enqueue -> pending --approve--> delivered (one dispatch credential)
//                        \-reject--> rejected forever (sticky)
//                        \-reassign--> old superseded, new pending
//
// Late instructions against a rejected key are ignored; nothing half-parsed,
// nothing unapproved and nothing rejected may ever produce a dispatch record.

const dispatchRef = require('./reference');

function keyOf(sid, rev, rcp) {
  return `${sid}:${rev}:${rcp}`;
}

function makeReviewState(seats) {
  const states = new Map();
  for (const s of seats) {
    states.set(s.rcp, dispatchRef.makeState(s.capacity));
  }
  return {
    seats: new Map(seats.map((s) => [s.rcp, { name: s.name, capacity: s.capacity }])),
    candidates: new Map(), // key -> state record
    rejected: new Set(),
    manifest: [],          // delivery credentials in approval order
    verdicts: [],
    clock: 0,
    states,
  };
}

function enqueue(state, { sid, rev, rcp, name, pad }) {
  const key = keyOf(sid, rev, rcp);
  if (state.rejected.has(key)) return { accepted: false, reason: 'already-rejected' };
  const cur = state.candidates.get(key);
  if (cur) {
    cur.arrivals++;
    return { accepted: cur.state === 'pending', reason: cur.state === 'pending' ? null : cur.state };
  }
  if (!state.seats.has(rcp)) return { accepted: false, reason: 'unknown-seat' };
  state.candidates.set(key, {
    key, sid, rev, rcp, name, pad: pad || '',
    state: 'pending', approver: null, rejecter: null, reason: null,
    supersedeKey: null, arrivals: 1, manifestSeq: null,
  });
  return { accepted: true };
}

// Returns the same shape a real gate approval yields, including the underlying
// engine-level drop reason when no delivery can happen.
function approve(state, key, reviewer) {
  const c = state.candidates.get(key);
  if (!c) throw new Error('unknown-candidate:' + key);
  if (c.state === 'rejected') return { ok: false, reason: 'stuck-rejected' };
  if (c.state === 'superseded') throw new Error('candidate-superseded:' + key);
  if (c.state === 'approved') return { ok: true, duplicated: true, manifestSeq: c.manifestSeq };

  const seatState = state.states.get(c.rcp);
  const frame = { sid: c.sid, rev: c.rev, rcp: c.rcp, name: c.name, pad: c.pad };
  const verdict = dispatchRef.applyDispatch(seatState, frame, undefined, new Set(), new Set());
  if (verdict !== 'confirmed') return { ok: false, reason: verdict };

  c.state = 'approved';
  c.approver = reviewer;
  c.manifestSeq = state.manifest.length;
  state.clock++;
  state.manifest.push({
    seq: state.manifest.length + 1,
    key, sid: c.sid, rev: c.rev, rcp: c.rcp,
    name: c.name, payload: c.pad, reviewer,
  });
  state.verdicts.push({ kind: 'approve', key, reviewer });
  return { ok: true, delivered: true, manifestSeq: c.manifestSeq };
}

function reject(state, key, reviewer, reason = 'reviewer rejected') {
  const c = state.candidates.get(key);
  if (!c) throw new Error('unknown-candidate:' + key);
  if (c.state === 'rejected') return { ok: true, duplicated: true };
  if (c.state === 'approved') throw new Error('already-delivered');
  c.state = 'rejected';
  c.rejecter = reviewer;
  c.reason = reason;
  state.rejected.add(key);
  state.verdicts.push({ kind: 'reject', key, reviewer, reason });
  return { ok: true };
}

function reassign(state, key, newRcp, reviewer) {
  const c = state.candidates.get(key);
  if (!c) throw new Error('unknown-candidate:' + key);
  if (c.state !== 'pending') throw new Error('not-pending:' + key);
  if (!state.seats.has(newRcp)) throw new Error('unknown-seat:' + newRcp);
  const newKey = keyOf(c.sid, c.rev, newRcp);
  if (state.rejected.has(newKey)) throw new Error('target-previously-rejected');
  const clash = state.candidates.get(newKey);
  if (clash && clash.state === 'pending') throw new Error('target-candidate-exists');
  if (clash && clash.state === 'approved') throw new Error('target-already-delivered');
  c.state = 'superseded';
  c.supersedeKey = newKey;
  const seat = state.seats.get(newRcp);
  return enqueue(state, {
    sid: c.sid, rev: c.rev, rcp: newRcp, name: seat.name, pad: c.pad,
  });
}

// Scripted reference run over an ordered list of high-level intents. Each
// intent is one of: feed(frame, streamId), approve, reject, reassign. The
// function returns every state the tests compare against.
function run(seats, intents, parsers) {
  const state = makeReviewState(seats);
  for (const intent of intents) {
    if (intent.op === 'feed') {
      const events = parsers[intent.stream].feed(intent.chunk);
      for (const ev of events) {
        if (ev.type === 'frame') {
          enqueue(state, {
            sid: ev.frame.sid, rev: ev.frame.rev, rcp: ev.frame.rcp,
            name: ev.frame.name, pad: ev.frame.pad.toString('utf8'),
          });
        }
      }
    } else if (intent.op === 'approve') {
      approve(state, intent.key, intent.reviewer);
    } else if (intent.op === 'reject') {
      reject(state, intent.key, intent.reviewer, intent.reason);
    } else if (intent.op === 'reassign') {
      reassign(state, intent.key, intent.newRcp, intent.reviewer);
    }
  }
  return state;
}

module.exports = { makeReviewState, enqueue, approve, reject, reassign, run, keyOf };
