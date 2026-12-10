'use strict';
// Client for the demo bench. Server is the single source of truth: every action
// is POSTed as a command and the server's snapshot is rendered (via SSE).

const $ = (id) => document.getElementById(id);
const state = { last: null, selected: null };

async function command(payload) {
  const res = await fetch('/api/command', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const out = await res.json();
  if (out.error) $('hint').textContent = out.error;
  else $('hint').textContent = '';
  if (out.sid) { state.tailSid = out.sid; $('sendTail').hidden = !out.heldTail; }
  return out;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function short(s, n = 12) { return s && s.length > n ? s.slice(0, n) + '…' : s; }

// --- static seat controls ---------------------------------------------------
function renderSeatChoices(seats) {
  const box = $('seatChoices');
  if (box.childElementCount === seats.length) return;
  box.innerHTML = '';
  const scope = $('revokeScope');
  scope.innerHTML = '<option value="">全部同名席</option>';
  for (const rcp of Object.keys(seats)) {
    const seat = seats[rcp];
    const dup = Object.values(seats).filter((x) => x.seatName === seat.seatName).length > 1;
    const choice = document.createElement('label');
    choice.className = 'seat-choice' + (dup ? ' dup' : '');
    choice.innerHTML = `<input type="radio" name="seat" value="${rcp}" ${rcp === state.selected ? 'checked' : ''}>
      <span>${esc(seat.seatName)}</span><span class="meta">${esc(rcp)}</span>`;
    choice.querySelector('input').addEventListener('change', () => { state.selected = rcp; });
    box.appendChild(choice);
    const opt = document.createElement('option');
    opt.value = rcp;
    opt.textContent = `${seat.seatName} · ${rcp}`;
    scope.appendChild(opt);
  }
  if (!state.selected) {
    const first = box.querySelector('input');
    if (first) { first.checked = true; state.selected = first.value; }
  }
}

// --- render ----------------------------------------------------------------
function render(snap) {
  state.last = snap;
  renderSeatChoices(snap.seats);
  const lat = snap.latency;
  $('latency').textContent = lat.n === 0 ? 'P95 —'
    : `P95 ${lat.p95} ms · P50 ${lat.p50} ms · N ${lat.n}`;

  // author pending
  const pBody = $('pendingBody');
  pBody.innerHTML = '';
  if (snap.author.pending.length === 0) {
    pBody.innerHTML = '<tr class="empty"><td colspan="5">无待定段落</td></tr>';
  }
  for (const p of snap.author.pending) {
    const tr = document.createElement('tr');
    tr.className = 'pending-row';
    tr.innerHTML = `<td class="mono">${esc(short(p.sid, 16))}</td><td>${esc(p.rev ?? '')}</td>
      <td class="mono">${esc(p.rcp ?? '—')}</td>
      <td>${p.complete ? '完整，等待确认' : '半截·未确认'}</td><td>${p.bufferedBytes} B</td>`;
    pBody.appendChild(tr);
  }
  $('authorBadge').textContent = snap.author.pending.length ? '有待定' : '待定';
  $('authorBadge').className = 'badge' + (snap.author.pending.length ? ' dup' : '');
  $('authorMeta').textContent = snap.author.bufferedBytes
    ? `缓冲 ${snap.author.bufferedBytes} 字节，尚未有完整帧确认`
    : '没有未确认的缓冲。';
  // revoked / cancelled chips
  const chips = $('revokedList');
  chips.innerHTML = '';
  const chipsArr = [
    ...snap.revoked.map((r) => `撤 ${r}`),
    ...snap.cancelledRounds.map((r) => `取消第 ${r} 轮`),
  ].slice(-40);
  if (chipsArr.length === 0) chips.innerHTML = '<li>（无）</li>';
  for (const c of chipsArr) { const li = document.createElement('li'); li.textContent = c; chips.appendChild(li); }

  // events
  const evBody = $('eventBody');
  evBody.innerHTML = '';
  const recent = snap.confirmEvents.slice(-60);
  if (recent.length === 0) evBody.innerHTML = '<tr class="empty"><td colspan="6">尚无确认事件</td></tr>';
  for (const e of recent) {
    const tr = document.createElement('tr');
    if (e.retracted) tr.style.opacity = '.45';
    tr.innerHTML = `<td>${e.seq}</td><td class="mono">${esc(short(e.sid, 16))}</td>
      <td class="mono">${esc(e.seat)}</td><td>${e.rev}</td><td>${e.count}</td>
      <td>${e.retracted ? '已撤回' : '成立'}</td>`;
    evBody.appendChild(tr);
  }

  // recipient seat columns
  const cols = $('seatcols');
  cols.innerHTML = '';
  for (const rcp of Object.keys(snap.seats)) {
    const seat = snap.seats[rcp];
    const col = document.createElement('section');
    col.className = 'seat';
    const dup = Object.values(snap.seats).filter((x) => x.seatName === seat.seatName).length > 1;
    col.innerHTML = `<h2>${esc(seat.seatName)}
      <span class="badge ${dup ? 'dup' : ''}">${esc(rcp)}${dup ? ' · 同名' : ''}</span>
      <span class="badge">领件 ${seat.pickupCount} / ${seat.capacity}</span></h2>`;
    if (dup) {
      const b = document.createElement('div');
      b.className = 'banner';
      b.textContent = '与本台同名；仅以收件号区分，名称不参与路由。';
      col.appendChild(b);
    }
    if (seat.originals.length === 0) {
      const d = document.createElement('div'); d.className = 'meta'; d.textContent = '尚无实发原件。';
      col.appendChild(d);
    }
    for (const o of seat.originals) {
      const card = document.createElement('div');
      card.className = 'original';
      card.innerHTML = `<div class="deck">稿号 ${esc(short(o.sid, 16))} · 修订 ${o.rev} · 送达 ${o.deliveries} 次</div>
        <div class="title">${esc(o.name)}</div>
        <div class="body">${esc(o.payload || '（无落款）')}</div>`;
      col.appendChild(card);
    }
    cols.appendChild(col);
  }
  if (snap.review) renderReview(snap.review, snap.seats);
}

// --- review gate ------------------------------------------------------------
function fillSeatSelect(sel, seats, keep) {
  const rcps = Object.keys(seats);
  if (sel.childElementCount === rcps.length) return;
  sel.innerHTML = '';
  for (const rcp of rcps) {
    const opt = document.createElement('option');
    opt.value = rcp;
    opt.textContent = `${seats[rcp].seatName} · ${rcp}`;
    sel.appendChild(opt);
  }
  if (keep && rcps.includes(keep)) sel.value = keep;
}

function renderReview(rv, seats) {
  fillSeatSelect($('rvSeat'), seats);
  fillSeatSelect($('rvReassign'), seats);
  const st = rv.stats;
  $('rvStats').textContent =
    `待审 ${st.queued} · 已批 ${st.approved} · 已拒 ${st.rejected} · 改派作废 ${st.superseded} · 出库 ${st.dispatched}${rv.recovered ? ' · 已从日志恢复' : ''}`;
  $('rvQueueBadge').textContent = st.queued;

  const qb = $('rvQueueBody');
  qb.innerHTML = '';
  if (rv.queue.length === 0) qb.innerHTML = '<tr class="empty"><td colspan="5">候选队列已空</td></tr>';
  for (const c of rv.queue) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="mono">${esc(short(c.sid))}</td><td>${c.rev}</td>
      <td class="mono">${esc(c.rcp)}<div class="meta">${esc(c.seatName)}</div></td>
      <td><div>${esc(c.name)}</div><div class="meta">${esc(c.payload || '（无落款）')}</div></td>
      <td class="rv-actions">
        <button class="rv-ok" data-act="approve" data-key="${esc(c.key)}">批准</button>
        <button class="rv-no" data-act="reject" data-key="${esc(c.key)}">拒收</button>
        <button class="rv-move" data-act="reassign" data-key="${esc(c.key)}">改派</button>
      </td>`;
    qb.appendChild(tr);
  }

  const ab = $('rvApproverBody');
  ab.innerHTML = '';
  if (rv.lastApprovers.length === 0) ab.innerHTML = '<tr class="empty"><td colspan="4">尚无有效批准</td></tr>';
  for (const a of rv.lastApprovers) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="mono">${esc(short(a.sid))}</td><td>${a.rev}</td>
      <td class="state-approved">${esc(a.reviewer)}</td><td class="mono">${esc(a.rcp)}</td>`;
    ab.appendChild(tr);
  }

  const hb = $('rvHistoryBody');
  hb.innerHTML = '';
  const recent = rv.history.slice(0, 40);
  if (recent.length === 0) hb.innerHTML = '<tr class="empty"><td colspan="5">尚无终局件</td></tr>';
  for (const c of recent) {
    const who = c.state === 'rejected' ? c.rejecter : (c.approver || '—');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="mono">${esc(short(c.sid))}</td><td class="mono">${esc(c.rcp)}</td>
      <td class="state-${c.state}">${esc(c.state)}</td><td>${esc(who)}</td><td class="meta">${esc(c.reason || '')}</td>`;
    hb.appendChild(tr);
  }

  const mb = $('rvManifestBody');
  mb.innerHTML = '';
  if (rv.manifest.length === 0) mb.innerHTML = '<tr class="empty"><td colspan="6">尚无出库凭据</td></tr>';
  for (const m of rv.manifest.slice(-40)) {
    const tr = document.createElement('tr');
    if (m.retracted) tr.style.opacity = '.45';
    tr.innerHTML = `<td>${m.seq}</td><td class="mono">${esc(short(m.sid))}</td>
      <td class="mono">${esc(m.rcp)}</td><td class="state-approved">${esc(m.reviewer)}</td>
      <td>${m.confirmSeq}</td><td>${m.retracted ? '已撤回·' + esc(m.retractedBy || '') : '成立'}</td>`;
    mb.appendChild(tr);
  }

  const wl = $('rvWithdrawals');
  wl.innerHTML = '';
  if (rv.withdrawals.length === 0) wl.innerHTML = '<li>（无）</li>';
  for (const w of rv.withdrawals) {
    const li = document.createElement('li');
    li.textContent = `撤 ${short(w.sid)} @ ${w.rcp} by ${w.retractedBy} · 原批准 ${w.reviewer}`;
    wl.appendChild(li);
  }
}

function rvReviewer() { return $('rvReviewer').value; }

function rvAction(act, key) {
  const reviewer = rvReviewer();
  if (act === 'approve') return command({ type: 'reviewApprove', key, reviewer });
  if (act === 'reject') return command({ type: 'reviewReject', key, reviewer, reason: $('rvReason').value || '审核拒收' });
  const newRcp = $('rvReassign').value;
  return command({ type: 'reviewReassign', key, newRcp, reviewer });
}

// --- SSE ------------------------------------------------------------------
function connect() {
  const es = new EventSource('/api/stream');
  es.onmessage = (ev) => render(JSON.parse(ev.data));
  es.onerror = () => { es.close(); setTimeout(connect, 1000); };
}

// --- wiring ---------------------------------------------------------------
function send() {
  const chunks = Number($('chunks').value);
  if (chunks === 0) {
    $('hint').textContent = '半截模式：首段已入作者待定，收件席仍需等尾片';
    return command({
      type: 'partial', seat: state.selected,
      sid: $('sid').value.trim(), rev: Number($('rev').value),
      pad: $('pad').value, fraction: 0.45,
    });
  }
  const sid = $('sid').value.trim();
  $('sendTail').hidden = true;
  return command({
    type: 'dispatch', seat: state.selected,
    sid, rev: Number($('rev').value), pad: $('pad').value,
    chunks,
  }).then(() => {
    if (!sid) {
      const last = state.last?.confirmEvents.filter((e) => e.seat === state.selected).pop();
      if (last) $('sid').value = last.sid;
    }
  });
}

window.addEventListener('DOMContentLoaded', () => {
  $('send').onclick = send;
  $('sendTail').onclick = () => {
    if (state.tailSid) command({ type: 'tail', sid: state.tailSid }).then(() => { $('sendTail').hidden = true; });
  };
  $('revoke').onclick = () => command({
    type: 'revoke', sid: $('sid').value.trim(),
    rev: Number($('revokeRev').value), seat: $('revokeScope').value || null,
  });
  $('cancel').onclick = () => command({ type: 'cancelRound', round: Number($('roundNo').value) });
  $('loadFixture').onclick = () => command({ type: 'loadFixture', speed: 8 });
  $('runRedelivery').onclick = () => command({ type: 'runScenario', name: 'redelivery-withdraw-new-arrives', stepMs: 1200 });
  $('runCancel').onclick = () => command({ type: 'runScenario', name: 'round-cancelled', stepMs: 1500 });
  $('reset').onclick = () => command({ type: 'reset' });

  // review gate wiring
  $('rvFeed').onclick = () => command({
    type: 'reviewFeed',
    seat: $('rvSeat').value,
    rev: Number($('rvRev').value),
    stream: $('rvStream').value.trim() || undefined,
    chunks: Number($('rvChunks').value),
    pad: $('rvPad').value,
  });
  $('rvInterleave').onclick = () => {
    const seats = Object.keys(state.last.seats);
    const a = $('rvSeat').value;
    const b = seats[(seats.indexOf(a) + 1) % seats.length];
    const base = Number($('rvRev').value);
    return command({
      type: 'reviewInterleave',
      sliceBytes: 4,
      calls: [
        { seat: a, rev: base, pad: $('rvPad').value || '穿插·甲', stream: 'incr-A' },
        { seat: b, rev: base, pad: $('rvPad').value || '穿插·乙', stream: 'incr-B' },
      ],
    });
  };
  $('rvQueueBody').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (btn) rvAction(btn.dataset.act, btn.dataset.key);
  });
  $('rvRestart').onclick = () => command({ type: 'reviewRestart' });
  $('rvReset').onclick = () => command({ type: 'reviewReset' });
  connect();
});
