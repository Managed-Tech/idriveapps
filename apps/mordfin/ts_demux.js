'use strict';
/**
 * ts_demux.js - Lightweight pure-JS MPEG-TS -> H.264 Annex-B NAL unit demuxer (Node 8.7+).
 *
 * Parses fixed 188-byte MPEG-TS packets (sync 0x47):
 *   - PAT (PID 0x0000) -> discovers PMT PID
 *   - PMT -> discovers H.264 AVC video PID (stream_type === 0x1B)
 *   - Reassembles video PES packets, extracts 33-bit 90 kHz PTS (in ms, relative to first PTS)
 *   - Splits each PES access unit on Annex-B start codes (00 00 01 / 00 00 00 01) into
 *     individual NAL units prefixed with 00 00 00 01 ready for TinyH264Decoder.decode().
 */

const TS_PACKET = 188;
const SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const START_CODE_4 = Buffer.from([0, 0, 0, 1]);

function parsePtsMs(buf, off) {
    // 5-byte PTS field: xxxx 3bits 1 | 8bits | 7bits 1 | 8bits | 7bits 1
    if (off + 5 > buf.length) return null;
    const b0 = buf[off], b1 = buf[off + 1], b2 = buf[off + 2], b3 = buf[off + 3], b4 = buf[off + 4];
    const hi = (b0 >> 1) & 0x07;
    const mid = ((b1 << 7) | (b2 >> 1)) & 0x7fff;
    const lo = ((b3 << 7) | (b4 >> 1)) & 0x7fff;
    // 33-bit 90 kHz clock -> milliseconds (use float math to avoid 32-bit JS bitwise overflow)
    const pts90k = hi * 1073741824 + mid * 32768 + lo;
    return pts90k / 90;
}

/**
 * Split an Annex-B byte buffer into individual NAL units, each prefixed with 00 00 00 01.
 * Skips Access Unit Delimiters (type 9) and empty slices.
 */
function splitAnnexBNals(buf) {
    const out = [];
    const n = buf.length;
    let i = 0;
    let start = -1;

    while (i + 3 <= n) {
        let scLen = 0;
        if (buf[i] === 0 && buf[i + 1] === 0) {
            if (buf[i + 2] === 1) scLen = 3;
            else if (i + 3 < n && buf[i + 2] === 0 && buf[i + 3] === 1) scLen = 4;
        }
        if (scLen > 0) {
            if (start >= 0 && i > start) {
                const nalBody = buf.slice(start, i);
                const nalType = nalBody[0] & 0x1f;
                if (nalBody.length > 0 && nalType !== 9 && nalType !== 12) {
                    out.push(Buffer.concat([START_CODE_4, nalBody]));
                }
            }
            start = i + scLen;
            i += scLen;
        } else {
            i++;
        }
    }
    if (start >= 0 && start < n) {
        const nalBody = buf.slice(start, n);
        const nalType = nalBody[0] & 0x1f;
        if (nalBody.length > 0 && nalType !== 9 && nalType !== 12) {
            out.push(Buffer.concat([START_CODE_4, nalBody]));
        }
    }
    return out;
}

class TsH264Demuxer {
    constructor(onAccessUnit) {
        this.onAccessUnit = onAccessUnit || (() => {});
        this.buf = Buffer.alloc(0);
        this.pmtPid = -1;
        this.videoPid = -1;
        this.pesParts = [];
        this.pesBytes = 0;
        this.pesPtsMs = null;
        this.basePtsMs = null;
        this.lastPtsMs = 0;
    }

    push(chunk) {
        if (!chunk || !chunk.length) return;
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

        let off = 0;
        const len = this.buf.length;
        while (off + TS_PACKET <= len) {
            if (this.buf[off] !== SYNC_BYTE) {
                // Re-sync to next 0x47
                const next = this.buf.indexOf(SYNC_BYTE, off + 1);
                if (next < 0) { off = len; break; }
                off = next;
                continue;
            }
            this._packet(this.buf, off);
            off += TS_PACKET;
        }
        this.buf = off < len ? Buffer.from(this.buf.slice(off)) : Buffer.alloc(0);
    }

    flush() {
        this._flushPes();
    }

    reset() {
        this.buf = Buffer.alloc(0);
        this.pesParts = [];
        this.pesBytes = 0;
        this.pesPtsMs = null;
    }

    _packet(b, o) {
        const pusi = (b[o + 1] & 0x40) !== 0;
        const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2];
        const afc = (b[o + 3] >> 4) & 0x03;
        if (afc === 0 || afc === 2) return; // no payload

        let p = o + 4;
        if (afc === 3) {
            const adaptLen = b[p];
            p += 1 + adaptLen;
        }
        const end = o + TS_PACKET;
        if (p >= end) return;

        if (pid === 0) {
            this._parsePat(b, p, end, pusi);
        } else if (pid === this.pmtPid && this.pmtPid > 0) {
            this._parsePmt(b, p, end, pusi);
        } else if (pid === this.videoPid && this.videoPid > 0) {
            this._handleVideo(b, p, end, pusi);
        } else if (this.videoPid < 0 && pusi && p + 6 <= end && b[p] === 0 && b[p + 1] === 0 && b[p + 2] === 1 && (b[p + 3] & 0xf0) === 0xe0) {
            // Fallback: auto-lock onto first H.264 video PES PID (stream_id 0xE0..0xEF) if PAT/PMT was missed
            this.videoPid = pid;
            this._handleVideo(b, p, end, pusi);
        }
    }

    _parsePat(b, p, end, pusi) {
        if (pusi) p += 1 + b[p];
        if (p + 8 > end || b[p] !== 0x00) return;
        const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
        const secEnd = Math.min(end, p + 3 + secLen - 4);
        let q = p + 8;
        while (q + 4 <= secEnd) {
            const progNum = (b[q] << 8) | b[q + 1];
            const pid = ((b[q + 2] & 0x1f) << 8) | b[q + 3];
            if (progNum !== 0 && pid > 0) {
                this.pmtPid = pid;
                break;
            }
            q += 4;
        }
    }

    _parsePmt(b, p, end, pusi) {
        if (pusi) p += 1 + b[p];
        if (p + 12 > end || b[p] !== 0x02) return;
        const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
        const secEnd = Math.min(end, p + 3 + secLen - 4);
        const progInfoLen = ((b[p + 10] & 0x0f) << 8) | b[p + 11];
        let q = p + 12 + progInfoLen;
        while (q + 5 <= secEnd) {
            const streamType = b[q];
            const elemPid = ((b[q + 1] & 0x1f) << 8) | b[q + 2];
            const esInfoLen = ((b[q + 3] & 0x0f) << 8) | b[q + 4];
            if (streamType === STREAM_TYPE_H264) {
                this.videoPid = elemPid;
                break;
            }
            q += 5 + esInfoLen;
        }
    }

    _handleVideo(b, p, end, pusi) {
        if (pusi) {
            this._flushPes();
            // PES start code 00 00 01 <stream_id>
            if (p + 9 <= end && b[p] === 0 && b[p + 1] === 0 && b[p + 2] === 1) {
                const flags = b[p + 7];
                const hdrLen = b[p + 8];
                let pts = null;
                if ((flags & 0x80) !== 0 && p + 14 <= end) {
                    pts = parsePtsMs(b, p + 9);
                }
                if (pts !== null) {
                    if (this.basePtsMs === null) this.basePtsMs = pts;
                    let rel = pts - this.basePtsMs;
                    if (rel < -60000) rel = this.lastPtsMs + 40; // guard wrap/discontinuity
                    this.pesPtsMs = Math.max(0, rel);
                    this.lastPtsMs = this.pesPtsMs;
                } else {
                    this.pesPtsMs = this.lastPtsMs;
                }
                p += 9 + hdrLen;
            }
        }
        if (p < end) {
            const slice = Buffer.from(b.slice(p, end));
            this.pesParts.push(slice);
            this.pesBytes += slice.length;
            // Safety cap (4 MiB per single access unit)
            if (this.pesBytes > 4 * 1024 * 1024) {
                this.pesParts = [];
                this.pesBytes = 0;
            }
        }
    }

    _flushPes() {
        if (!this.pesParts.length) return;
        const payload = this.pesParts.length === 1 ? this.pesParts[0] : Buffer.concat(this.pesParts, this.pesBytes);
        const ptsMs = this.pesPtsMs != null ? this.pesPtsMs : this.lastPtsMs;
        this.pesParts = [];
        this.pesBytes = 0;
        const nals = splitAnnexBNals(payload);
        if (nals.length) {
            this.onAccessUnit(nals, ptsMs);
        }
    }
}

module.exports = { TsH264Demuxer, splitAnnexBNals, parsePtsMs };
