'use strict';

// Independent reference model of the dispatch rules. Deliberately written as a
// simple whole-frame reducer (no streaming, no shared code with the engine) so
// that the fixtures it produces are a genuine cross-check on src/store.js.

function makeState(capacity) {
  return { capacity, held: new Map(), revFloor: new Map(), revoked: new Set(), cancelled: new Set() };
}

// Revocation keys: global `${sid}:${rev}`, or seat-scoped `${sid}:${rev}:${rcp}`.
function isRevoked(state, rcp, sid, rev) {
  return state.revoked.has(`${sid}:${rev}`) || state.revoked.has(`${sid}:${rev}:${rcp}`);
}

// Apply one complete dispatch (already parsed) to a reference seat.
// Returns 'confirmed' | a drop reason.
function applyDispatch(state, frame, round, _revoked, cancelledRounds) {
  const rcp = frame.seat || frame.rcp;
  if (isRevoked(state, rcp, frame.sid, frame.rev)) return 'revoked';
  const cancelled = (round !== undefined && cancelledRounds ? cancelledRounds : state.cancelled).has(round);
  if (cancelled) return 'cancelled-round';
  const floor = state.revFloor.get(frame.sid);
  if (floor !== undefined && frame.rev < floor) return 'stale-rev';
  const cur = state.held.get(frame.sid);
  if (cur && cur.rev === frame.rev) return 'duplicate';
  if (!cur && state.held.size >= state.capacity) return 'quota-exceeded';
  const prevFloor = floor;
  state.revFloor.set(frame.sid, frame.rev);
  state.held.set(frame.sid, {
    rev: frame.rev,
    name: frame.name,
    payload: frame.pad || '',
    round,
    count: (cur ? cur.count : 0) + 1,
    prevFloor,
  });
  return 'confirmed';
}

// Withdraw one revision from one seat. Marks the revision revoked for that seat
// so a later arrival of the same revision is also dropped.
function withdraw(state, sid, rev, rcp) {
  state.revoked.add(rcp ? `${sid}:${rev}:${rcp}` : `${sid}:${rev}`);
  const cur = state.held.get(sid);
  if (cur && cur.rev === rev) {
    if (cur.prevFloor === undefined) state.revFloor.delete(sid);
    else state.revFloor.set(sid, cur.prevFloor);
    state.held.delete(sid);
  }
}

function cancelRound(state, round) {
  state.cancelled.add(round);
  for (const [sid, e] of [...state.held]) {
    if (e.round !== round) continue;
    if (e.prevFloor === undefined) state.revFloor.delete(sid);
    else state.revFloor.set(sid, e.prevFloor);
    state.held.delete(sid);
  }
}

function ledgerOf(seats, states) {
  const out = {};
  for (const s of seats) {
    const st = states.get(s.rcp);
    const entries = {};
    for (const [sid, e] of st.held) {
      entries[sid] = { rev: e.rev, name: e.name, payload: e.payload, count: e.count };
    }
    out[s.rcp] = { seatName: s.name, capacity: st.capacity, pickupCount: st.held.size, entries };
  }
  return out;
}

module.exports = { makeState, applyDispatch, withdraw, cancelRound, ledgerOf };
