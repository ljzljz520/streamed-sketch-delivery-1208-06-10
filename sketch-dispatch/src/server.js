'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Engine, performanceNow } = require('./store');
const { encodeFrame } = require('./frames');
const { ReviewGate, ReviewJournal } = require('./review');

const fixture = require('../fixtures/dispatch-fixture.json');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// One shared bench: fixture seats, fixture calls registered so dispositions
// attribute back to call ids.
const engine = new Engine({ capacityPerSeat: 64 });
for (const s of fixture.seats) engine.addSeat(s.rcp, s.name, s.capacity);
for (const c of fixture.calls) engine.registerCall(c);

// Per-item human review gate sitting in front of a second, independent engine.
// Its WAL makes the review state survive a process restart.
const REVIEW_WAL = process.env.REVIEW_WAL || path.join(__dirname, '..', 'data', 'review-gate.log');
let gate = createGate();

function createGate() {
  if (process.env.REVIEW_WAL === ':memory:') {
    return new ReviewGate({ seats: fixture.seats, journal: new ReviewJournal({ file: null }) });
  }
  if (fs.existsSync(REVIEW_WAL) && fs.statSync(REVIEW_WAL).size > 0) {
    return ReviewGate.restore({ file: REVIEW_WAL, seats: fixture.seats });
  }
  return new ReviewGate({ seats: fixture.seats, journal: new ReviewJournal({ file: REVIEW_WAL }) });
}

function durableGate() {
  if (process.env.REVIEW_WAL === ':memory:') {
    return new ReviewGate({ seats: fixture.seats, journal: new ReviewJournal({ file: null }) });
  }
  try { fs.rmSync(REVIEW_WAL, { force: true }); } catch { /* ignore */ }
  return new ReviewGate({ seats: fixture.seats, journal: new ReviewJournal({ file: REVIEW_WAL }) });
}

let liveCallSeq = 100000;
const clients = new Set();

function snapshot() {
    const seats = {};
    for (const s of fixture.seats) {
        seats[s.rcp] = engine.recipientView(s.rcp);
    }
    return {
        seq: engine.seq,
        author: engine.authorView(),
        seats,
        confirmEvents: engine.confirmRoster(),
        standing: engine.standingRoster(),
        cancelledRounds: [...engine.cancelledRounds],
        revoked: [...engine.revoked],
        review: gate.snapshot(),
        latency: latencyStats(),
    };
}

// --- latency instrumentation ---------------------------------------------
const latencies = [];
function latencyStats() {
    if (latencies.length === 0) return { n: 0, p95: null };
    const s = latencies.slice(-2000).sort((a, b) => a - b);
    return {
        n: latencies.length,
        p50: +s[Math.min(s.length - 1, Math.floor(0.50 * s.length))].toFixed(3),
        p95: +s[Math.min(s.length - 1, Math.floor(0.95 * s.length))].toFixed(3),
        max: +s[s.length - 1].toFixed(3),
    };
}
function markFeedStart() { return performanceNow(); }
function markVisible(startedAt) {
    latencies.push(performanceNow() - startedAt);
    if (latencies.length > 5000) latencies.splice(0, latencies.length - 5000);
}

function broadcast() {
    const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of clients) {
        try { res.write(payload); } catch { clients.delete(res); }
    }
}

function seatByRcp(rcp) { return engine.seats.get(rcp); }

// --- command handling ------------------------------------------------------
function handleCommand(cmd) {
    switch (cmd.type) {
        case 'dispatch': {
            const seat = seatByRcp(cmd.seat);
            if (!seat) return { error: 'unknown seat ' + cmd.seat };
            const sid = (cmd.sid || '').length === 16 ? cmd.sid : randomSid();
            const call = engine.makeCall({
                round: cmd.round ?? liveCallSeq++, sid, rev: cmd.rev ?? 0,
                seat, name: cmd.name ?? seat.name, pad: cmd.pad ?? '',
            });
            const bytes = Buffer.from(call.bytes, 'latin1');
            const t0 = markFeedStart();
            const parts = cmd.chunks ? splitInto(bytes, cmd.chunks) : [bytes];
            for (const p of parts) engine.feed(p);
            if (engine.recipientView(seat.rcp).originals.some((o) => o.sid === sid)) markVisible(t0);
            broadcast();
            return { ok: true, call };
        }
        case 'partial': {
            // deliver a prefix of a dispatch and hold the tail; the UI's
            // 作者席 shows it as pending, the 收件席 shows nothing yet.
            const seat = seatByRcp(cmd.seat);
            if (!seat) return { error: 'unknown seat' };
            const sid = cmd.sid && cmd.sid.length === 16 ? cmd.sid : randomSid();
            const call = engine.makeCall({ round: cmd.round ?? liveCallSeq++, sid, rev: cmd.rev ?? 0, seat, name: cmd.name ?? seat.name, pad: cmd.pad ?? '' });
            const bytes = Buffer.from(call.bytes, 'latin1');
            const cut = Math.max(1, Math.floor(bytes.length * (cmd.fraction ?? 0.5)));
            engine.feed(bytes.subarray(0, cut));
            pendingTails.set(sid, { call, tail: bytes.subarray(cut) });
            broadcast();
            return { ok: true, call, heldTail: true, sid };
        }
        case 'tail': {
            const held = pendingTails.get(cmd.sid);
            if (!held) return { error: 'no held tail for ' + cmd.sid };
            pendingTails.delete(cmd.sid);
            const t0 = markFeedStart();
            engine.feed(held.tail);
            if (engine.recipientView(held.call.seat).originals.some((o) => o.sid === cmd.sid)) markVisible(t0);
            broadcast();
            return { ok: true, sid: cmd.sid };
        }
        case 'revoke': {
            engine.revoke(cmd.sid, cmd.rev ?? 0, { seatRcp: cmd.seat || null, reason: cmd.reason || 'author withdrew' });
            broadcast();
            return { ok: true };
        }
        case 'cancelRound': {
            engine.cancelRound(cmd.round);
            broadcast();
            return { ok: true, round: cmd.round };
        }
        case 'reset': {
            resetEngine();
            broadcast();
            return { ok: true };
        }
        case 'loadFixture': {
            replayFixture(cmd.speed ?? 4);
            return { ok: true, started: true };
        }
        case 'runScenario': {
            runScenario(cmd.name, { stepMs: cmd.stepMs ?? 900 });
            return { ok: true, started: true };
        }
        // --- per-item review gate ------------------------------------------
        case 'reviewFeed': {
            const seat = fixture.seats.find((s) => s.rcp === cmd.seat);
            if (!seat) return { error: 'unknown seat ' + cmd.seat };
            const sid = (cmd.sid || '').length === 16 ? cmd.sid : randomSid();
            const name = cmd.name ?? seat.name;
            const stream = cmd.stream || `live-${liveCallSeq}`;
            const call = gate.registerCall({
                round: cmd.round ?? liveCallSeq++, sid, rev: cmd.rev ?? 0,
                rcp: seat.rcp, name, pad: cmd.pad ?? '',
            });
            const bytes = Buffer.from(call.bytes, 'latin1');
            const parts = cmd.chunks ? splitInto(bytes, cmd.chunks) : [bytes];
            let events = [];
            for (const p of parts) events = events.concat(gate.feed(p, { stream }));
            broadcast();
            return { ok: true, call, sid, stream, events: events.map((e) => e.type) };
        }
        case 'reviewInterleave': {
            // Two incremental calls whose chunks alternate over two streams.
            const out = [];
            for (const item of cmd.calls || []) {
                const seat = fixture.seats.find((s) => s.rcp === item.seat);
                if (!seat) return { error: 'unknown seat ' + item.seat };
                const sid = (item.sid || '').length === 16 ? item.sid : randomSid();
                const name = item.name ?? seat.name;
                const stream = item.stream || `live-${liveCallSeq++}`;
                const call = gate.registerCall({
                    round: item.round ?? liveCallSeq, sid, rev: item.rev ?? 0,
                    rcp: seat.rcp, name, pad: item.pad ?? '',
                });
                out.push({ sid, stream, bytes: Buffer.from(call.bytes, 'latin1') });
            }
            const step = Math.max(1, cmd.sliceBytes || 4);
            const maxLen = Math.max(...out.map((c) => c.bytes.length));
            for (let i = 0; i < maxLen; i += step) {
                for (const c of out) {
                    if (i < c.bytes.length) gate.feed(c.bytes.subarray(i, i + step), { stream: c.stream });
                }
            }
            broadcast();
            return { ok: true, streams: out.map((c) => c.stream), sids: out.map((c) => c.sid) };
        }
        case 'reviewApprove': {
            const out = gate.approve(cmd.key, cmd.reviewer);
            broadcast();
            return out;
        }
        case 'reviewReject': {
            const out = gate.reject(cmd.key, cmd.reviewer, cmd.reason || 'reviewer rejected');
            broadcast();
            return out;
        }
        case 'reviewReassign': {
            const out = gate.reassign(cmd.key, cmd.newRcp, cmd.reviewer, { name: cmd.name });
            broadcast();
            return out;
        }
        case 'reviewRevoke': {
            const out = gate.revoke(cmd.sid, cmd.rev ?? 0, { seatRcp: cmd.seat || null, reason: cmd.reason });
            broadcast();
            return out;
        }
        case 'reviewRestart': {
            // Simulate a crash: drop the in-memory gate and rebuild from the WAL.
            if (process.env.REVIEW_WAL === ':memory:') return { error: 'journal is :memory:' };
            gate = ReviewGate.restore({ file: REVIEW_WAL, seats: fixture.seats });
            broadcast();
            return { ok: true, restored: gate.stats() };
        }
        case 'reviewReset': {
            gate = durableGate();
            broadcast();
            return { ok: true };
        }
        default:
            return { error: 'unknown command' };
    }
}

const pendingTails = new Map();

function randomSid() {
    let s = '';
    for (let i = 0; i < 16; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
}
function splitInto(bytes, n) {
    const out = [];
    const step = Math.ceil(bytes.length / n);
    for (let i = 0; i < bytes.length; i += step) out.push(bytes.subarray(i, i + step));
    return out;
}

function resetEngine() {
    engine.seats.clear();
    engine.byName.clear();
    engine.calls = [];
    engine.callIndex.clear();
    engine.confirmEvents = [];
    engine.dispositions = [];
    engine.revoked.clear();
    engine.cancelledRounds.clear();
    engine.seq = 0;
    engine.pairSeq.clear();
    engine.parser = require('./frames').createParser();
    engine.lastCommit = null;
    engine.completedAt = null;
    latencies.length = 0;
    for (const s of fixture.seats) engine.addSeat(s.rcp, s.name, s.capacity);
    for (const c of fixture.calls) engine.registerCall(c);
}

// Replay the 700-call fixture in wire order, honouring its interleaved ops.
let replayTimer = null;
function replayFixture(speed) {
    clearInterval(replayTimer);
    resetEngine();
    let i = 0;
    const ops = fixture.ops;
    replayTimer = setInterval(() => {
        if (i >= ops.length) { clearInterval(replayTimer); broadcast(); return; }
        const op = ops[i++];
        if (op.op === 'dispatch') {
            const c = fixture.calls[op.callId];
            if (c.scenario) return; // scenario calls belong to their own replay
            engine.feed(Buffer.from(c.bytes, 'latin1'));
        } else if (op.op === 'revoke') {
            engine.revoke(op.sid, op.rev, { seatRcp: op.seat || null });
        } else if (op.op === 'cancelRound') {
            engine.cancelRound(op.round);
        }
        if (i % 3 === 0) broadcast();
    }, Math.max(1, 1000 / speed));
}

// Walk a replay scenario with visible pacing so the two seats update in order.
let scenarioTimer = null;
function runScenario(name, { stepMs }) {
    clearInterval(scenarioTimer);
    const sc = fixture.replayRounds.find((r) => r.name === name);
    if (!sc) return;
    resetEngine();
    const wireSeat = { a: fixture.seats[0], b: fixture.seats[1] };
    let i = 0;
    scenarioTimer = setInterval(() => {
        if (i >= sc.stages.length) {
            clearInterval(scenarioTimer);
            for (const rv of sc.authorRevokes || []) engine.revoke(rv.sid, rv.rev, { reason: 'author withdrew old' });
            if (sc.cancelRound !== undefined) engine.cancelRound(sc.cancelRound);
            broadcast();
            return;
        }
        const st = sc.stages[i++];
        const t0 = markFeedStart();
        engine.feed(Buffer.from(st.bytes, 'latin1'));
        const seat = wireSeat[st.wire];
        if (seat && engine.recipientView(seat.rcp).originals.length) markVisible(t0);
        broadcast();
    }, stepMs);
}

// --- HTTP ----------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function serveStatic(req, res) {
    const url = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    const file = path.join(PUBLIC_DIR, path.normalize(url).replace(/\.\./g, ''));
    fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
        res.end(data);
    });
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/state') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(snapshot()));
        return;
    }
    if (req.method === 'GET' && req.url === '/api/stream') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
    }
    if (req.method === 'POST' && req.url === '/api/command') {
        try {
            const cmd = await readJson(req);
            const out = handleCommand(cmd);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }
    if (req.method === 'GET') { serveStatic(req, res); return; }
    res.writeHead(405); res.end();
});

const port = Number(process.env.PORT || 7070);
if (require.main === module) {
    server.listen(port, () => console.log(`草图派送演示台 → http://localhost:${port}/`));
}
module.exports = { server, engine, handleCommand };
