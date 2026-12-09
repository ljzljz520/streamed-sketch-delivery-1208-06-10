'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { encodeFrame, createParser, FrameError, crc32 } = require('../src/frames');

const SID = '0011223344556677';
const RCP = 'a1b2c3d4e5f6';

function roundtrip(fields) {
    const bytes = encodeFrame({ sid: SID, rev: 0, rcp: RCP, ...fields });
    const parser = createParser();
    const evs = parser.feed(bytes);
    assert.strictEqual(evs.length, 1, 'one frame per encode');
    assert.strictEqual(evs[0].type, 'frame');
    return evs[0].frame;
}

test('escaped names and payloads survive every dangerous byte', () => {
    const tricky = [
        '王荔', "O'Brien;=test", 'a;b=c', 'nul\x00byte', 'ctl\x01\x02\x1f',
        'tab\tnl\ncr\r', 'emoji🎋竹', '',
    ];
    for (const name of tricky) {
        const f = roundtrip({ name, pad: 'pad;=' + name });
        assert.strictEqual(f.name, name, `name '${name}'`);
        assert.strictEqual(f.pad.toString('utf8'), 'pad;=' + name);
    }
});

test('escape never emits unescaped control or separator bytes', () => {
    const bytes = encodeFrame({ sid: SID, rev: 0, rcp: RCP, name: 'a;b=c\x00\x1f', pad: '' });
    const text = bytes.toString('latin1');
    const payloadStart = text.indexOf('\n') + 1;
    const payloadEnd = text.lastIndexOf('\ncrc=');
    for (let i = payloadStart; i < payloadEnd; i++) {
        const b = bytes[i];
        if (b === 0x1d) { i++; continue; } // ESC + escaped byte (may itself be 0x1d)
        assert.ok(b >= 0x20, `raw control 0x${b.toString(16)} at ${i}`);
    }
});

test('a value-embedded separator must be escaped, not structural', () => {
    const f = roundtrip({ name: 'a;b=c' });
    assert.strictEqual(f.name, 'a;b=c');
    const raw = encodeFrame({ sid: SID, rev: 0, rcp: RCP, name: 'a;b=c', pad: '' });
    // exactly one escaped ';' and one escaped '=' beyond the four structural '='
    const text = raw.toString('latin1');
    assert.ok(text.includes('\x1d\x1b'), 'semicolon escaped (0x3b^0x20=0x1b)');
    assert.ok(text.includes('\x1d\x1d'), 'equals escaped (0x3d^0x20=0x1d)');
});

test('a flipped payload byte is caught by CRC', () => {
    const good = encodeFrame({ sid: SID, rev: 3, rcp: RCP, name: '王荔', pad: 'x' });
    for (const at of [20, 30, 40]) {
        const bad = Buffer.from(good);
        bad[at] ^= 0x01;
        const evs = createParser().feed(bad);
        assert.strictEqual(evs[0].type, 'broken');
        assert.strictEqual(evs[0].reason, 'crc-mismatch', `flip at ${at}`);
    }
});

test('unknown / missing fields are rejected', () => {
    const p = createParser();
    // hand-build a payload missing rcp, with a valid crc
    const payload = Buffer.from('sid=' + SID + ';rev=0;rname=x', 'latin1');
    const crc = crc32(payload).toString(16).padStart(8, '0');
    const bytes = Buffer.concat([
        Buffer.from('SKETCH-DISPATCH/1\n', 'latin1'),
        payload,
        Buffer.from('\ncrc=' + crc, 'latin1'),
        Buffer.from('\n\x1eEND\x1e\x1f\n', 'latin1'),
    ]);
    const evs = p.feed(bytes);
    assert.strictEqual(evs[0].type, 'broken');
    assert.match(evs[0].reason, /missing-field:rcp/);
});

test('garbage between frames is reported, not fatal', () => {
    const a = encodeFrame({ sid: SID, rev: 0, rcp: RCP, name: '甲', pad: '' });
    const b = encodeFrame({ sid: SID, rev: 1, rcp: RCP, name: '乙', pad: '' });
    const evs = createParser().feed(Buffer.concat([
        Buffer.from('junk-prefix', 'latin1'), a, Buffer.from('--noise--', 'latin1'), b,
    ]));
    assert.deepStrictEqual(evs.map((e) => e.type), ['garbage', 'frame', 'garbage', 'frame']);
});

test('frame too large is broken and the stream resyncs', () => {
    const huge = encodeFrame({ sid: SID, rev: 0, rcp: RCP, name: 'x', pad: 'y'.repeat(6000) });
    const tail = encodeFrame({ sid: SID, rev: 1, rcp: RCP, name: 'z', pad: '' });
    const evs = createParser({ maxFrameBytes: 4096 }).feed(Buffer.concat([huge, tail]));
    assert.ok(evs.some((e) => e.type === 'broken' && e.reason === 'frame-too-large'));
    assert.ok(evs.some((e) => e.type === 'frame'));
});
