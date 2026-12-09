'use strict';

// Wire format (all bytes latin1 unless stated):
//   SKETCH-DISPATCH/1\n <escaped-payload> \n crc=XXXXXXXX <END>
// payload: sid=<hex>;rev=<int>;rcp=<hex>;rname=<escaped utf8>;pad=<escaped utf8>
// END marker: \n\x1eEND\x1e\x1f\n
// Escaped bytes: every byte < 0x20, plus ';' (0x3b) and '=' (0x3d), is written as
// ESC (0x1d) followed by (byte ^ 0x20). Decoding is positional, so the escape
// output bytes themselves are never re-interpreted.

const HEADER = Buffer.from('SKETCH-DISPATCH/1\n', 'latin1');
const END = Buffer.from('\n\x1eEND\x1e\x1f\n', 'latin1');
const ESC = 0x1d;
const SEP = 0x3b; // ;
const EQ = 0x3d;  // =

const MAX_FRAME_BYTES = 4096;

function needsEscape(b) {
  return b < 0x20 || b === SEP || b === EQ;
}

function escapeBytes(buf) {
  const out = [];
  for (const b of buf) {
    if (needsEscape(b)) {
      out.push(ESC, b ^ 0x20);
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

function unescapeBytes(buf, from, to) {
  const out = [];
  let i = from;
  while (i < to) {
    const b = buf[i];
    if (b === ESC) {
      if (i + 1 >= to) throw new FrameError('trailing-escape', i);
      out.push(buf[i + 1] ^ 0x20);
      i += 2;
    } else if (b < 0x20) {
      throw new FrameError('unescaped-control', i);
    } else {
      out.push(b);
      i += 1;
    }
  }
  return Buffer.from(out);
}

class FrameError extends Error {
  constructor(reason, offset) {
    super(reason);
    this.reason = reason;
    this.offset = offset;
  }
}

// --- CRC32 (IEEE) -----------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function hex32(n) {
  return (n >>> 0).toString(16).padStart(8, '0');
}

// --- Encoding ---------------------------------------------------------------
// fields: { sid: hex string, rev: number, rcp: hex string, name: string|Buffer,
//           pad: string|Buffer }
function encodeFrame(fields) {
  if (!/^[0-9a-f]{16}$/.test(fields.sid)) throw new FrameError('bad-sid', 0);
  if (!/^[0-9a-f]{12}$/.test(fields.rcp)) throw new FrameError('bad-rcp', 0);
  if (!Number.isInteger(fields.rev) || fields.rev < 0) throw new FrameError('bad-rev', 0);
  const name = Buffer.isBuffer(fields.name) ? fields.name : Buffer.from(fields.name, 'utf8');
  const padBuf = fields.pad === undefined ? Buffer.alloc(0)
    : (Buffer.isBuffer(fields.pad) ? fields.pad : Buffer.from(fields.pad, 'utf8'));
  const parts = [
    Buffer.from(`sid=${fields.sid};rev=${fields.rev};rcp=${fields.rcp};rname=`, 'latin1'),
    escapeBytes(name),
    Buffer.from(';pad=', 'latin1'),
    escapeBytes(padBuf),
  ];
  const payload = Buffer.concat(parts);
  const crc = crc32(payload);
  return Buffer.concat([
    HEADER,
    payload,
    Buffer.from(`\ncrc=${hex32(crc)}`, 'latin1'),
    END,
  ]);
}

// --- Payload decoding -------------------------------------------------------
function parsePayload(payload) {
  const fields = {};
  const keys = [];
  let i = 0;
  while (i < payload.length) {
    let j = i;
    while (j < payload.length && payload[j] !== SEP) j++;
    const pair = payload.subarray(i, j);
    const eq = pair.indexOf(EQ);
    if (eq < 0) throw new FrameError('missing-equal', i);
    const key = unescapeBytes(pair, 0, eq).toString('latin1');
    const valStart = i + eq + 1;
    const val = unescapeBytes(payload, valStart, j);
    keys.push(key);
    fields[key] = val;
    i = j + 1;
  }
  return { fields, keys };
}

const REQUIRED_KEYS = ['sid', 'rev', 'rcp', 'rname'];
const KNOWN_KEYS = new Set([...REQUIRED_KEYS, 'pad']);

function decodeFrame(bodyBuf, consumedEnd) {
  // bodyBuf = bytes between HEADER and END (escaped payload + '\n' + 'crc=...')
  const nl = bodyBuf.lastIndexOf(0x0a);
  if (nl < 0) throw new FrameError('missing-crc-separator', 0);
  const crcToken = bodyBuf.subarray(nl + 1).toString('latin1');
  const m = /^crc=([0-9a-f]{8})$/.exec(crcToken);
  if (!m) throw new FrameError('bad-crc-token', nl + 1);
  const payload = bodyBuf.subarray(0, nl);
  const want = parseInt(m[1], 16) >>> 0;
  const got = crc32(payload);
  if (want !== got) throw new FrameError('crc-mismatch', nl + 1);

  const { fields, keys } = parsePayload(payload);
  for (const k of keys) if (!KNOWN_KEYS.has(k)) throw new FrameError('unknown-field:' + k, 0);
  for (const k of REQUIRED_KEYS) if (!keys.includes(k)) throw new FrameError('missing-field:' + k, 0);
  const sid = fields.sid.toString('latin1');
  const revStr = fields.rev.toString('latin1');
  const rcp = fields.rcp.toString('latin1');
  if (!/^[0-9a-f]{16}$/.test(sid)) throw new FrameError('bad-sid-value', 0);
  if (!/^[0-9a-f]{12}$/.test(rcp)) throw new FrameError('bad-rcp-value', 0);
  if (!/^[0-9]{1,9}$/.test(revStr)) throw new FrameError('bad-rev-value', 0);
  return {
    sid,
    rev: Number(revStr),
    rcp,
    name: fields.rname.toString('utf8'),
    nameBytes: fields.rname,
    pad: fields.pad,
    payloadBytes: payload,
    crc: m[1],
    endOffset: consumedEnd,
  };
}

// --- Streaming parser -------------------------------------------------------
// feed(chunk) -> array of { type: 'frame', frame } | { type:'broken', reason } |
//                         { type:'garbage', bytes }
function createParser(opts = {}) {
  const maxFrameBytes = opts.maxFrameBytes || MAX_FRAME_BYTES;
  let buf = Buffer.alloc(0);

  function scan(emit) {
    while (true) {
      const h = buf.indexOf(HEADER);
      if (h < 0) {
        // retain at most HEADER.length-1 trailing bytes that may prefix a header
        const keep = Math.min(buf.length, HEADER.length - 1);
        const drop = buf.length - keep;
        if (drop > 0) emit({ type: 'garbage', bytes: drop });
        buf = buf.subarray(drop);
        return;
      }
      if (h > 0) {
        emit({ type: 'garbage', bytes: h });
        buf = buf.subarray(h);
      }
      const e = buf.indexOf(END, HEADER.length);
      if (e >= 0) {
        if (e + END.length > maxFrameBytes) {
          emit({ type: 'broken', reason: 'frame-too-large', offset: maxFrameBytes });
          const rec = buf.indexOf(HEADER, HEADER.length);
          buf = rec >= 0 ? buf.subarray(rec) : buf.subarray(e + END.length);
          continue;
        }
        try {
          const frame = decodeFrame(buf.subarray(HEADER.length, e), e + END.length);
          emit({ type: 'frame', frame });
          buf = buf.subarray(e + END.length);
          continue;
        } catch (err) {
          if (!(err instanceof FrameError)) throw err;
          emit({ type: 'broken', reason: err.reason, offset: err.offset });
          // resync: skip this header and look for the next one
          const next = buf.indexOf(HEADER, 1);
          if (next < 0) {
            buf = buf.subarray(HEADER.length);
            return;
          }
          buf = buf.subarray(next);
          continue;
        }
      }
      // no END yet. Is there another header behind this one? then this frame
      // was truncated in-stream; report and restart at the newer header.
      const nextHeader = buf.indexOf(HEADER, HEADER.length);
      if (nextHeader >= 0) {
        emit({ type: 'broken', reason: 'truncated-before-next', offset: 0 });
        buf = buf.subarray(nextHeader);
        continue;
      }
      if (buf.length > maxFrameBytes) {
        emit({ type: 'broken', reason: 'frame-too-large', offset: maxFrameBytes });
        const rec = buf.indexOf(HEADER, HEADER.length);
        buf = rec >= 0 ? buf.subarray(rec) : buf.subarray(HEADER.length);
        continue;
      }
      return; // partial; wait for more bytes
    }
  }

  return {
    feed(chunk) {
      const out = [];
      buf = Buffer.concat([buf, chunk]);
      scan((ev) => out.push(ev));
      return out;
    },
    get buffered() {
      return buf.length;
    },
    // Author-seat pending preview: best-effort decode of the partial payload
    // without committing anything.
    preview() {
      if (buf.indexOf(HEADER) !== 0) return null;
      const nl = buf.indexOf(0x0a, HEADER.length);
      const raw = buf.subarray(HEADER.length, nl >= 0 ? nl : buf.length);
      const text = raw.toString('latin1');
      const grab = (k) => {
        const m = new RegExp(k + '=([0-9a-zA-Z]+)').exec(text);
        return m ? m[1] : null;
      };
      return {
        sid: grab('sid'),
        rev: grab('rev'),
        rcp: grab('rcp'),
        complete: nl >= 0,
        bufferedBytes: buf.length,
      };
    },
  };
}

module.exports = {
  HEADER, END, ESC, MAX_FRAME_BYTES,
  FrameError, escapeBytes, unescapeBytes, encodeFrame, decodeFrame,
  parsePayload, createParser, crc32, hex32,
};
