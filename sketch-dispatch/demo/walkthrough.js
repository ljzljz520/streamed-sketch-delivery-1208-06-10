'use strict';

// Terminal walkthrough of the bench. Mirrors what the two seats show in the
// browser, without a browser: the author's pending preview, the recipient
// originals, and the confirm roster (sid / seat / count).

const { Engine } = require('../src/store');
const { encodeFrame } = require('../src/frames');

const A = { rcp: 'a1b2c3d4e5f6', name: '王荔', note: '同名·甲' };
const B = { rcp: '0f9e8d7c6b5a', name: '王荔', note: '同名·乙' };

function engine() {
    const e = new Engine();
    e.addSeat(A.rcp, A.name, 8);
    e.addSeat(B.rcp, B.name, 8);
    return e;
}
const hr = (t) => console.log('\n\x1b[1m' + t + '\x1b[0m');
function author(e, label) {
    const v = e.authorView();
    const pend = v.pending.length
        ? v.pending.map((p) => `  待定: sid=${p.sid} rev=${p.rev} 收件号=${p.rcp ?? '（未到）'} ${p.complete ? '完整' : '半截'} ${p.bufferedBytes}B`).join('\n')
        : '  待定: （无）';
    console.log(`  [作者席 · ${label}]\n${pend}  缓冲 ${v.bufferedBytes}B`);
}
function seat(e, s, label) {
    const v = e.recipientView(s.rcp);
    const list = v.originals.length
        ? v.originals.map((o) => `  原件: sid=${o.sid} rev=${o.rev} 落款=${JSON.stringify(o.payload)} 送达${o.deliveries}次`).join('\n')
        : '  原件: （无实发）';
    console.log(`  [收件席 ${s.name}·${s.note} ${s.rcp} · ${label}]\n${list}`);
}

console.log('草图派送演示台 · CLI 走查');
console.log('同名参与者两位：', A.name, A.rcp, '与', B.name, B.rcp, '—— 仅以收件号区分');

// ---------------------------------------------------------------- 1 --------
hr('1. 半截送达：作者看到待定，收件席看不到');
{
    const e = engine();
    const sid = 'a0a0a0a0a0a0a0a0';
    const full = Buffer.from(encodeFrame({ sid, rev: 0, rcp: A.rcp, name: '王荔', pad: '一层：山石勾勒' }).toString('latin1'), 'latin1');
    const cut = Math.floor(full.length * 0.45);
    e.feed(full.subarray(0, cut));
    author(e, '收到半截');
    seat(e, A, '收到半截');
    seat(e, B, '收到半截');
    e.feed(full.subarray(cut));
    author(e, '尾片补齐后');
    seat(e, A, '尾片补齐后');
}

// ---------------------------------------------------------------- 2 --------
hr('2. 同名两席：同一名字落到两个收件号，各自独立');
{
    const e = engine();
    const sid = 'b1b1b1b1b1b1b1b1';
    const toA = Buffer.from(encodeFrame({ sid, rev: 0, rcp: A.rcp, name: '王荔', pad: '只给甲' }).toString('latin1'), 'latin1');
    e.feed(toA);
    author(e, '点名甲');
    seat(e, A, '点名甲');
    seat(e, B, '点名甲·未点名');
    const wrong = Buffer.from(encodeFrame({ sid, rev: 1, rcp: B.rcp, name: '王荔', pad: '名对号错' }).toString('latin1'), 'latin1');
    e.feed(wrong);
    seat(e, A, '再来一条只写名字误发乙号');
    seat(e, B, '再来一条只写名字误发乙号');
}

// ---------------------------------------------------------------- 3 --------
hr('3. 退回重派：旧发件半截已到，新派送先确认，旧尾片晚到；作者撤旧发件');
{
    const e = engine();
    const sid = 'c2c2c2c2c2c2c2c2';
    const oldBytes = Buffer.from(encodeFrame({ sid, rev: 0, rcp: A.rcp, name: '王荔', pad: '旧稿·半截' }).toString('latin1'), 'latin1');
    const cut = Math.floor(oldBytes.length * 0.45);
    e.feed(oldBytes.subarray(0, cut));
    console.log('  旧发件首段已到（半截）');
    author(e, '旧发件半截');
    const newBytes = Buffer.from(encodeFrame({ sid, rev: 1, rcp: A.rcp, name: '王荔', pad: '新稿·完整' }).toString('latin1'), 'latin1');
    e.feed(newBytes);
    console.log('  新派送整条先到并确认');
    seat(e, A, '新派送确认后');
    e.revoke(sid, 0, { reason: '作者撤掉旧发件' });
    console.log('  作者撤掉旧发件（rev 0）');
    e.feed(oldBytes.subarray(cut));
    console.log('  旧发件尾片晚于新确认才到');
    seat(e, A, '旧尾片到达后');
    const standing = e.standingRoster();
    console.log('  确认底册（成立事件）:', standing.map((x) => `#${x.seq} sid=${x.sid} seat=${x.seat} rev=${x.rev} count=${x.count}`).join(' | '));
}

// ---------------------------------------------------------------- 4 --------
hr('4. 整轮取消：不留实发记录，不占配额，不影响随后已确认的草图');
{
    const e = engine();
    const round = 7;
    const voidSid = 'd3d3d3d3d3d3d3d3';
    const bytes = encodeFrame({ round, sid: voidSid, rev: 0, rcp: A.rcp, name: '王荔', pad: '整轮取消' });
    e.registerCall({ callId: 0, round, sid: voidSid, rev: 0, seat: A.rcp, seatName: '王荔', name: '王荔', pad: '整轮取消', bytes: bytes.toString('latin1') });
    e.feed(bytes);
    seat(e, A, '取消前');
    e.cancelRound(round);
    seat(e, A, '取消后');
    console.log('  成立确认事件:', e.standingRoster().length, '（取消稿不占位）');
    const keep = 'e4e4e4e4e4e4e4e4';
    e.feed(Buffer.from(encodeFrame({ round: 8, sid: keep, rev: 0, rcp: A.rcp, name: '王荔', pad: '随后确认' }).toString('latin1'), 'latin1'));
    seat(e, A, '随后已确认的草图');
    console.log('  领件数:', e.recipientView(A.rcp).pickupCount, '（取消稿未占配额）');
}

console.log('\n走查结束。');
