'use strict';
/**
 * bmw_audio.js - Native BMW MGU audio playback over SOME/IP (CommandControl + MediaPlayer).
 *
 * Uses the car-verified BMW iDrive 7 / MGU audio route:
 *   - org.genivi.am.commandinterface.CommandControl (0xB020, inst "1"):
 *       connect({ sourceID: 1046, sinkID: 1024 }) -> routes OAP Generic Media to car speakers
 *       disconnect({ mainConnectionID })          -> hands speakers back to radio/CarPlay
 *   - de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer (0xB042, inst "OapGenericMedia"):
 *       playFile({ path, languageCode: 7695972 }) -> decodes & plays finalized CBR MP3 on BMW mediaengine
 *       setTime({ newTimeElapsed })               -> hardware seek within active closed chunk (ms >= 1)
 *       sendButtonEvent({ button: 'STOP'|'PLAY', action: 'PRESS'|'RELEASE' })
 *       currentItemTime / playerState / playbackErrorEvent
 *
 * Reliability architecture:
 *   BMW mediaengine is a local-file player: opening a still-growing MP3 or a progressive VBR MP3
 *   with an unfinalized Xing header causes early EOF cutoffs (~30s) or silent failures.
 *   We therefore request pure CBR 128 kbps MP3 from Jellyfin (EnableAudioVbrEncoding=false),
 *   strip any ID3/Xing/Info header frames, split on exact MPEG Layer III frame boundaries into
 *   100% CLOSED .mp3 files on /tmp/mordfin-media/ (Chunk 0 = 45s for ~1s startup, Chunk 1+ = 10 min),
 *   and serialize all SOME/IP commands through a single queue with live route verification.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const urlMod = require('url');
const { mkdirp } = require('./config');

const SOURCE_ID = 1046;
const SINK_ID = 1024;
const LANG_CODE = 7695972; // BMW OapGenericMedia languageCode ("eng")
const CC_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const MP_IFACE = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';

const FIRST_CHUNK_MS = 30000;   // 30s (~1.2 MiB @ 320k / 480 KiB @ 128k) -> fast startup, fully closed file
const NEXT_CHUNK_MS = 300000;   // 5 min (~12 MiB @ 320k CBR) -> long uninterrupted playback, safe /tmp RAM
const MAX_QUEUED_CHUNKS = 2;    // backpressure HTTP download so /tmp stays under ~25 MiB on long movies

// MPEG Layer III bitrate & sample-rate tables for exact frame boundary splitting
const BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BR_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SR_TABLE = {
    3: [44100, 48000, 32000], // MPEG 1
    2: [22050, 24000, 16000], // MPEG 2
    0: [11025, 12000, 8000],  // MPEG 2.5
};

// Fallback minimal SOME/IP descriptors (P18_23w44 / MainApp 8.3.2) if unit's someipInterfaces lacks one
const seqEnum = (names) => ({ t: 'Enum', w: 1, e: names.split(' ').reduce((o, n, i) => { o[n] = i; return o; }, {}) });
const named = (n, t) => Object.assign({ n: n }, t);
const struct = function () { return { t: 'Struct', e: Array.prototype.slice.call(arguments) }; };
const u16 = (n) => ({ n: n, t: 'UInt16' });
const u32 = (n) => ({ n: n, t: 'UInt32' });
const rel = (o) => Object.assign(o, { reliable: true });

function builtinDesc(key) {
    const amError = () => named('amError', seqEnum('E_OK E_UNKNOWN E_OUT_OF_RANGE E_NOT_USED E_DATABASE_ERROR E_ALREADY_EXISTS E_NO_CHANGE E_NOT_POSSIBLE E_NON_EXISTENT E_ABORTED E_WRONG_FORMAT E_MAX'));
    const ent = () => struct(named('EntError', seqEnum('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED NOT_AVAILABLE DESTINATION_FULL NOT_BOOKMARKABLE NOT_ENOUGH_SIMILAR_MUSIC METADATA_PROVIDER_OUT_OF_DATE MAX_NUMBER_DOWNLOADS_REACHED')));
    if (key === 'cc') {
        return {
            name: 'CommandControl', serviceId: 0xB020, version: { major: 1, minor: 1 }, instances: { 1: 1 },
            methods: {
                connect: { id: 1, schema: struct(u16('sourceID'), u16('sinkID')), retSchema: struct(u16('mainConnectionID'), amError()) },
                disconnect: { id: 2, schema: struct(u16('mainConnectionID')), retSchema: struct(amError()) },
            },
            fields: {
                listOfMainConnections: {
                    schema: {
                        n: 'am_MainConnection_L', t: 'ArrayD', nl: 0, xl: 100,
                        e: struct(u16('mainConnectionID'), u16('sourceID'), u16('sinkID'), { n: 'delay', t: 'Int16' },
                            named('connectionState', seqEnum('CS_UNKNOWN CS_CONNECTING CS_CONNECTED CS_DISCONNECTING CS_DISCONNECTED CS_SUSPENDED CS_MAX'))),
                    },
                    getter: { id: 22 }, event: { id: 32769, groups: [1] },
                },
            },
            events: {},
            eventGroups: { fields: { 32769: [1] }, events: {} },
        };
    }
    return {
        name: 'MediaPlayer', serviceId: 0xB042, version: { major: 2, minor: 0 }, instances: { OapGenericMedia: 40 },
        methods: {
            sendButtonEvent: rel({ id: 257, schema: struct(named('button', { t: 'Enum', w: 1, e: { PLAY: 0, PAUSE: 1, STOP: 2 } }), named('action', seqEnum('PRESS RELEASE'))), retSchema: ent() }),
            playFile: rel({ id: 258, schema: struct({ n: 'path', t: 'Utf16D', bo: true }, u32('languageCode')), retSchema: ent() }),
            setTime: rel({ id: 264, schema: struct(u32('newTimeElapsed')), retSchema: ent() }),
        },
        fields: {
            playerState: {
                schema: seqEnum('PLAYER_STATE_UNKNOWN PLAYER_STATE_IDLE PLAYER_STATE_PLAYING PLAYER_STATE_PAUSED PLAYER_STATE_STOPPED PLAYER_STATE_FAST_FORWARD PLAYER_STATE_FAST_REWIND PLAYER_STATE_SEEK PLAYER_STATE_BUFFERING PLAYER_STATE_INVALID'),
                getter: { id: 277 }, event: { id: 33045, groups: [2] },
            },
            currentItemTime: {
                schema: struct(u32('elapsed'), u32('total')),
                getter: { id: 278 }, event: { id: 33046, groups: [2] },
            },
        },
        events: {
            playbackErrorEvent: { id: 33050, groups: [2], schema: struct(named('error', seqEnum('NO_ERROR ITEM_UNPLAYABLE NOT_AVAILABLE UNKNOWN'))) },
        },
        eventGroups: { fields: { 33045: [2], 33046: [2] }, events: { 33050: [2] } },
    };
}

function mediaTmpDir() {
    if (process.platform === 'linux' && fs.existsSync('/tmp')) return '/tmp/mordfin-media';
    return path.join(os.tmpdir(), 'mordfin-media');
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function parseMp3FrameHeader(buf, off) {
    if (off + 4 > buf.length) return null;
    if (buf[off] !== 0xff || (buf[off + 1] & 0xe0) !== 0xe0) return null;
    const ver = (buf[off + 1] >> 3) & 3;
    const layer = (buf[off + 1] >> 1) & 3;
    if (ver === 1 || layer !== 1) return null; // Layer III only
    const brIdx = (buf[off + 2] >> 4) & 0x0f;
    const srIdx = (buf[off + 2] >> 2) & 0x03;
    const pad = (buf[off + 2] >> 1) & 1;
    if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
    const kbps = ver === 3 ? BR_V1_L3[brIdx] : BR_V2_L3[brIdx];
    const sr = SR_TABLE[ver][srIdx];
    if (!kbps || !sr) return null;
    const size = Math.floor((ver === 3 ? 144000 : 72000) * kbps / sr) + pad;
    if (size < 24 || size > 4096) return null;
    const durMs = (ver === 3 ? 1152 : 576) * 1000 / sr;
    return { size, durMs };
}

function isXingOrInfoFrame(buf, off, size) {
    const end = Math.min(buf.length, off + Math.min(size, 64));
    for (let i = off + 13; i + 4 <= end; i++) {
        const a = buf[i], b = buf[i + 1], c = buf[i + 2], d = buf[i + 3];
        if ((a === 0x58 && b === 0x69 && c === 0x6e && d === 0x67) || // 'Xing'
            (a === 0x49 && b === 0x6e && c === 0x66 && d === 0x6f) || // 'Info'
            (a === 0x56 && b === 0x42 && c === 0x52 && d === 0x49)) { // 'VBRI'
            return true;
        }
    }
    return false;
}

function synchsafe32(n) {
    return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

function id3Utf16Frame(id, text) {
    if (!text) return null;
    const body = Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), Buffer.from(String(text), 'utf16le'), Buffer.from([0x00, 0x00])]);
    const hdr = Buffer.alloc(10);
    hdr.write(id, 0, 4, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    return Buffer.concat([hdr, body]);
}

function id3AsciiFrame(id, text) {
    if (!text) return null;
    const body = Buffer.concat([Buffer.from([0x00]), Buffer.from(String(text), 'ascii'), Buffer.from([0x00])]);
    const hdr = Buffer.alloc(10);
    hdr.write(id, 0, 4, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    return Buffer.concat([hdr, body]);
}

function id3ApicFrame(jpegBuf) {
    if (!jpegBuf || jpegBuf.length < 4 || jpegBuf[0] !== 0xff || jpegBuf[1] !== 0xd8) return null;
    const prefix = Buffer.concat([Buffer.from([0x00]), Buffer.from('image/jpeg', 'ascii'), Buffer.from([0x00, 0x03, 0x00])]);
    const body = Buffer.concat([prefix, jpegBuf]);
    const hdr = Buffer.alloc(10);
    hdr.write('APIC', 0, 4, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    return Buffer.concat([hdr, body]);
}

/**
 * Build a compliant ID3v2.3 tag (UTF-16LE with BOM for full Hebrew/Unicode support + JPEG APIC front cover)
 * so BMW OapGenericMedia displays song title, artist, album, and cover art on the Digital Instrument Cluster & HUD.
 */
function buildId3v23Tag(meta) {
    if (!meta) return null;
    const frames = [];
    if (meta.title) frames.push(id3Utf16Frame('TIT2', meta.title));
    if (meta.artist) frames.push(id3Utf16Frame('TPE1', meta.artist));
    if (meta.album) frames.push(id3Utf16Frame('TALB', meta.album));
    if (meta.durationMs > 0) frames.push(id3AsciiFrame('TLEN', String(Math.round(meta.durationMs))));
    if (meta.coverJpeg) frames.push(id3ApicFrame(meta.coverJpeg));
    const valid = frames.filter(Boolean);
    if (!valid.length) return null;
    const payload = Buffer.concat(valid);
    const hdr = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0]), synchsafe32(payload.length)]);
    return Buffer.concat([hdr, payload]);
}

/**
 * Splits a progressive CBR MP3 HTTP stream on exact MPEG Layer III frame boundaries into
 * 100% closed, finalized .mp3 files (each prefixed with ID3v2.3 cluster metadata + cover art)
 * so BMW mediaengine never reads a growing or VBR-corrupted file.
 */
class Mp3FrameChunker {
    constructor(opts) {
        this.tmpDir = opts.tmpDir;
        this.prefix = opts.prefix;
        this.ext = opts.ext || 'mp3';
        this.baseOffsetMs = opts.baseOffsetMs || 0;
        this.firstChunkMs = opts.firstChunkMs || FIRST_CHUNK_MS;
        this.nextChunkMs = opts.nextChunkMs || NEXT_CHUNK_MS;
        this.firstChunkMaxWaitMs = opts.firstChunkMaxWaitMs || 0;
        this.firstChunkMinMs = opts.firstChunkMinMs || 8000;
        this.createdAt = Date.now();
        this.getId3Tag = opts.getId3Tag || (() => null);
        this.onChunkReady = opts.onChunkReady || (() => {});

        this.buf = Buffer.alloc(0);
        this.rawFallback = [];
        this.rawFallbackBytes = 0;
        this.checkedId3 = false;
        this.skipId3 = 0;
        this.seenAnyFrame = false;

        this.chunkIdx = 0;
        this.fd = null;
        this.memFrames = null; // Chunk 0 buffered in RAM so cover art download finishes before byte 0 is written
        this.chunkPath = '';
        this.chunkBytes = 0;
        this.chunkDurMs = 0;
        this.streamCursorMs = this.baseOffsetMs;
        this.closed = false;
    }

    _openNext() {
        if (this.fd !== null || this.memFrames !== null || this.closed) return;
        this.chunkPath = path.join(this.tmpDir, this.prefix + '_c' + this.chunkIdx + '.' + this.ext);
        this.chunkBytes = 0;
        this.chunkDurMs = 0;
        if (this.chunkIdx === 0) {
            this.memFrames = [];
            return;
        }
        this.fd = fs.openSync(this.chunkPath, 'w', 0o644);
        try { fs.fchmodSync(this.fd, 0o644); } catch (e) {}
        const tag = this.getId3Tag();
        if (tag && tag.length) fs.writeSync(this.fd, tag, 0, tag.length);
    }

    _writeFrame(buf, off, len) {
        if (this.memFrames !== null) {
            this.memFrames.push(Buffer.from(buf.slice(off, off + len)));
        } else if (this.fd !== null) {
            fs.writeSync(this.fd, buf, off, len);
        }
        this.chunkBytes += len;
    }

    _closeCurrent() {
        if (this.fd === null && this.memFrames === null) return;
        let totalBytes = this.chunkBytes;
        if (this.memFrames !== null) {
            const parts = this.memFrames;
            this.memFrames = null;
            if (totalBytes > 0) {
                const tag = this.getId3Tag();
                const fd = fs.openSync(this.chunkPath, 'w', 0o644);
                try {
                    try { fs.fchmodSync(fd, 0o644); } catch (e) {}
                    if (tag && tag.length) {
                        fs.writeSync(fd, tag, 0, tag.length);
                        totalBytes += tag.length;
                    }
                    for (let i = 0; i < parts.length; i++) {
                        fs.writeSync(fd, parts[i], 0, parts[i].length);
                    }
                } finally {
                    try { fs.closeSync(fd); } catch (e) {}
                }
            }
        } else if (this.fd !== null) {
            const fd = this.fd;
            this.fd = null;
            try { fs.closeSync(fd); } catch (e) {}
        }
        if (this.chunkBytes > 0) {
            const info = {
                index: this.chunkIdx,
                path: this.chunkPath,
                bytes: totalBytes,
                startOffsetMs: Math.round(this.streamCursorMs),
                durMs: Math.round(this.chunkDurMs),
            };
            this.streamCursorMs += this.chunkDurMs;
            this.chunkIdx++;
            this.chunkPath = '';
            this.chunkBytes = 0;
            this.chunkDurMs = 0;
            this.onChunkReady(info);
        } else {
            try { if (this.chunkPath && fs.existsSync(this.chunkPath)) fs.unlinkSync(this.chunkPath); } catch (e) {}
            this.chunkPath = '';
        }
    }

    push(data) {
        if (this.closed || !data || !data.length) return;
        // Keep a small copy for fallback only until we see our first valid MPEG frame
        if (!this.seenAnyFrame && this.rawFallbackBytes < 262144) {
            this.rawFallback.push(Buffer.from(data));
            this.rawFallbackBytes += data.length;
        }
        this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
        let off = 0;

        // Skip leading ID3v2 tag cleanly
        if (!this.checkedId3) {
            if (this.buf.length < 10) return;
            this.checkedId3 = true;
            if (this.buf[0] === 0x49 && this.buf[1] === 0x44 && this.buf[2] === 0x33) {
                const tagSz = ((this.buf[6] & 0x7f) << 21) | ((this.buf[7] & 0x7f) << 14) |
                    ((this.buf[8] & 0x7f) << 7) | (this.buf[9] & 0x7f);
                this.skipId3 = 10 + tagSz;
            }
        }
        if (this.skipId3 > 0) {
            if (this.buf.length <= this.skipId3) {
                this.skipId3 -= this.buf.length;
                this.buf = Buffer.alloc(0);
                return;
            }
            off = this.skipId3;
            this.skipId3 = 0;
        }

        const targetMs = this.chunkIdx === 0 ? this.firstChunkMs : this.nextChunkMs;

        while (off + 4 <= this.buf.length) {
            const hdr = parseMp3FrameHeader(this.buf, off);
            if (!hdr) {
                // Skip trailing ID3v1 'TAG' if at end, otherwise advance 1 byte to resync
                off++;
                continue;
            }
            if (off + hdr.size > this.buf.length) break; // wait for complete frame

            // Verify next frame sync if we haven't locked on yet (prevents false 0xFF sync matches)
            if (!this.seenAnyFrame && off + hdr.size + 4 <= this.buf.length) {
                if (!parseMp3FrameHeader(this.buf, off + hdr.size)) {
                    off++;
                    continue;
                }
            }

            if (!this.seenAnyFrame) {
                this.seenAnyFrame = true;
                this.rawFallback = [];
                // Drop unfinalized Xing/Info/VBRI header frame so mediaengine computes duration from CBR frames
                if (isXingOrInfoFrame(this.buf, off, hdr.size)) {
                    off += hdr.size;
                    continue;
                }
            }

            if (this.fd === null && this.memFrames === null) this._openNext();
            this._writeFrame(this.buf, off, hdr.size);
            this.chunkDurMs += hdr.durMs;
            off += hdr.size;

            const earlyReady = this.chunkIdx === 0 && this.firstChunkMaxWaitMs > 0 &&
                this.chunkDurMs >= this.firstChunkMinMs && (Date.now() - this.createdAt) >= this.firstChunkMaxWaitMs;
            if (this.chunkDurMs >= targetMs || earlyReady) {
                this._closeCurrent();
                break; // yield back to caller so backpressure check can run between chunks
            }
        }

        this.buf = off > 0 ? this.buf.slice(off) : this.buf;
        if (this.buf.length > 0 && off > 0 && this.chunkDurMs === 0 && this.seenAnyFrame && this.buf.length >= 4) {
            // Continue draining any remaining frames in buffer if we didn't hit target
            const rem = this.buf;
            this.buf = Buffer.alloc(0);
            this.push(rem);
        }
    }

    maybeFlushEarly() {
        if (this.closed || this.chunkIdx !== 0 || this.firstChunkMaxWaitMs <= 0) return false;
        if (this.chunkDurMs >= this.firstChunkMinMs && (Date.now() - this.createdAt) >= this.firstChunkMaxWaitMs) {
            this._closeCurrent();
            return true;
        }
        return false;
    }

    flush() {
        if (this.closed) return;
        // Fallback for non-MP3 / synthetic buffers where no MPEG frames were detected
        if (!this.seenAnyFrame && this.rawFallback.length) {
            const raw = Buffer.concat(this.rawFallback);
            this.rawFallback = [];
            this._openNext();
            this._writeFrame(raw, 0, raw.length);
            this.chunkDurMs = Math.max(2000, Math.round((raw.length / 16000) * 1000));
        }
        this._closeCurrent();
        this.buf = Buffer.alloc(0);
    }

    abort() {
        this.closed = true;
        this.memFrames = null;
        if (this.fd !== null) {
            try { fs.closeSync(this.fd); } catch (e) {}
            this.fd = null;
        }
        if (this.chunkPath) {
            try { if (fs.existsSync(this.chunkPath)) fs.unlinkSync(this.chunkPath); } catch (e) {}
            this.chunkPath = '';
        }
        this.buf = Buffer.alloc(0);
        this.rawFallback = [];
    }
}

class BmwAudioPlayer {
    constructor(ctx, uplink, opts) {
        opts = opts || {};
        this.ctx = ctx;
        this.uplink = uplink;
        this.log = (ctx && ctx.log) || { info: () => {}, warn: () => {}, error: () => {} };
        this.signals = opts.signals || (ctx && ctx.signals);
        this.tmpDir = opts.tmpDir || mediaTmpDir();
        this.allowInsecureTls = opts.allowInsecureTls !== false;
        this.firstChunkMs = opts.firstChunkMs || FIRST_CHUNK_MS;
        this.nextChunkMs = opts.nextChunkMs || NEXT_CHUNK_MS;
        this.connectSettleMs = opts.connectSettleMs != null ? opts.connectSettleMs : 150;
        this.watchdogNudgeMs = opts.watchdogNudgeMs != null ? opts.watchdogNudgeMs : 1100;
        this.watchdogReconnectMs = opts.watchdogReconnectMs != null ? opts.watchdogReconnectMs : 2300;

        this.cc = null;
        this.mp = null;
        this.connId = null;
        this.initPromise = null;
        this.available = false;
        this.initError = '';

        this.gen = 0;
        this._opChain = Promise.resolve();
        this.dlReq = null;
        this.dlRes = null;
        this.dlDone = false;
        this.chunker = null;
        this.readyChunks = [];
        this.activeChunk = null;
        this.currentFile = '';
        this.baseOffsetMs = 0;
        this.elapsedMs = 0;
        this.totalMs = 0;
        this.pausedAtMs = 0;
        this.isPaused = false;
        this.playing = false;
        this.playReady = false;
        this.waitingForChunk = false;
        this.advancing = false;
        this.sawTickInChunk = false;
        this.playStartedAt = 0;
        this.seekGuard = null;
        this.tickWaiter = null;
        this.chunkFallbackTimer = null;
        this.startWatchdogTimer = null;
        this.earlyChunkTimer = null;
        this._startRetries = 0;

        this.onTime = opts.onTime || (() => {});
        this.onState = opts.onState || (() => {});
        this.onEnded = opts.onEnded || (() => {});
        this.onError = opts.onError || (() => {});

        this._ensureTmpDir();
    }

    _ensureTmpDir() {
        try {
            mkdirp(this.tmpDir);
            try { fs.chmodSync(this.tmpDir, 0o755); } catch (e) {}
        } catch (e) {}
    }

    /** Serialize all SOME/IP audio commands so rapid seeks/stops/chunk handoffs never race. */
    _enqueue(fn) {
        const next = this._opChain.then(fn, fn);
        this._opChain = next.catch(() => {});
        return next;
    }

    hasNative() {
        return !!(this.signals && typeof this.signals.hasNative === 'function' && this.signals.hasNative());
    }

    async _buildProxy(iface, inst, fallbackKey) {
        try {
            return await this.signals.proxy(iface, inst);
        } catch (e) {
            let someip = null;
            try { someip = require('someip'); } catch (e2) { throw e; }
            const desc = builtinDesc(fallbackKey);
            const p = await someip.buildProxy(desc, String(inst));
            await p.init();
            this.log.info('bmw_audio: using built-in SOME/IP descriptor for ' + iface);
            return p;
        }
    }

    async init() {
        if (this.cc && this.mp) return true;
        if (this.initPromise) return this.initPromise;
        if (!this.hasNative() && !(this.signals && this.signals._mockBmwAudio)) {
            this.initError = 'No BMW SOME/IP runtime (PC/emulator)';
            return false;
        }
        this.initPromise = (async () => {
            try {
                this.cc = await this._buildProxy(CC_IFACE, '1', 'cc');
                this.mp = await this._buildProxy(MP_IFACE, 'OapGenericMedia', 'mp');
                await this.signals.on(this.mp, 'currentItemTime', (v) => this._handleTime(v), this.log).catch(() => {});
                await this.signals.on(this.mp, 'playerState', (v) => this._handleState(v), this.log).catch(() => {});
                await this.signals.on(this.mp, 'playbackErrorEvent', (v) => this._handleError(v), this.log).catch(() => {});
                this.available = true;
                this.initError = '';
                this.log.info('bmw_audio: BMW MediaPlayer & CommandControl ready');
                return true;
            } catch (e) {
                this.initError = (e && e.message) || String(e);
                this.log.warn('bmw_audio: init failed: ' + this.initError);
                this.cc = null;
                this.mp = null;
                this.available = false;
                return false;
            } finally {
                this.initPromise = null;
            }
        })();
        return this.initPromise;
    }

    _handleTime(v) {
        if (!v || typeof v !== 'object') return;
        if (!this.playing || this.isPaused || !this.playReady) return;
        const el = typeof v.elapsed === 'number' ? v.elapsed : (typeof v.elapsedTime === 'number' ? v.elapsedTime : null);
        const tot = typeof v.total === 'number' ? v.total : (typeof v.totalTime === 'number' ? v.totalTime : 0);
        if (el === null) return;
        if (tot <= 1 && el === 0) return; // initial {0, 1} right after playFile
        if (tot > 1000) this.totalMs = tot;
        if (this.tickWaiter) {
            const w = this.tickWaiter;
            this.tickWaiter = null;
            w();
        }
        // Drop lingering high timestamp from previous chunk right after playFile
        if (this.elapsedMs === 0 && el > 10000 && (Date.now() - this.playStartedAt) < 2500) return;
        // Drop stale pre-seek tick right after hardware setTime()
        if (this.seekGuard) {
            if (Date.now() - this.seekGuard.at < 1500 && Math.abs(el - this.seekGuard.targetMs) > 4000) return;
            this.seekGuard = null;
        }
        this.sawTickInChunk = true;
        this._clearStartWatchdog();
        this.elapsedMs = el;
        const base = this.activeChunk ? this.activeChunk.startOffsetMs : this.baseOffsetMs;
        this.onTime(base + el, tot);

        // Proactive handoff right at the end of a multi-chunk stream so next closed chunk starts cleanly
        const ch = this.activeChunk;
        if (ch && !this.advancing && (!this.dlDone || this.readyChunks.length > 0)) {
            const endAt = ch.durMs >= 500 ? ch.durMs : (tot >= 500 ? tot : 0);
            if (endAt >= 500 && el >= endAt - 250) {
                this._advanceChunk(this.gen, 'chunk end ' + el + '/' + endAt + 'ms');
            }
        }
    }

    _handleState(v) {
        const s = typeof v === 'string' ? v : (v && (v.playerState || v.name || String(v))) || '';
        this.onState(s);
        if (/STOPPED|IDLE/.test(s) && this.playing && !this.isPaused && this.playReady && !this.advancing) {
            const ch = this.activeChunk;
            const minPlayed = ch && ch.durMs > 0 ? Math.min(1500, ch.durMs * 0.35) : 1500;
            if (Date.now() - this.playStartedAt < 600 && this.elapsedMs < minPlayed) return; // ignore stale pre-play STOPPED
            this._advanceChunk(this.gen, 'playerState=' + s + ' @ ' + this.elapsedMs + 'ms');
        }
    }

    _handleError(v) {
        if (!this.playing || !this.playReady) return;
        const errName = (v && (v.error || v.name)) || String(v || '');
        this.log.warn('bmw_audio: playbackErrorEvent ' + errName);
        if (/ITEM_UNPLAYABLE/.test(errName) && this.readyChunks.length > 0 && !this.advancing) {
            this._advanceChunk(this.gen, 'skipping unplayable chunk');
            return;
        }
        this.onError('BMW audio: ' + errName);
    }

    _clearChunkTimer() {
        if (this.chunkFallbackTimer) {
            clearTimeout(this.chunkFallbackTimer);
            this.chunkFallbackTimer = null;
        }
    }

    _clearStartWatchdog() {
        if (this.startWatchdogTimer) {
            clearTimeout(this.startWatchdogTimer);
            this.startWatchdogTimer = null;
        }
    }

    _clearEarlyChunkTimer() {
        if (this.earlyChunkTimer) {
            clearInterval(this.earlyChunkTimer);
            this.earlyChunkTimer = null;
        }
    }

    /**
     * Post-playFile watchdog: if BMW mediaengine accepted playFile() with OK but hasn't started
     * ticking/playing audio, first send a PLAY button nudge; if still silent, automatically run
     * one clean STOP -> disconnect -> connect -> playFile recovery (eliminating manual Pause/Play!).
     */
    _armStartWatchdog(chunk, myGen, targetSeekMs) {
        this._clearStartWatchdog();
        if (!(this.watchdogNudgeMs > 0)) return;
        const nudgeMs = this.watchdogNudgeMs;
        const reconnGapMs = Math.max(100, this.watchdogReconnectMs - nudgeMs);
        this.startWatchdogTimer = setTimeout(() => {
            this.startWatchdogTimer = null;
            if (this.gen !== myGen || !this.playing || this.isPaused || this.activeChunk !== chunk || this.sawTickInChunk) return;
            this.log.warn('bmw_audio: no tick after ' + nudgeMs + 'ms — sending PLAY nudge');
            this._enqueue(async () => {
                if (this.gen !== myGen || !this.playing || this.isPaused || this.activeChunk !== chunk || this.sawTickInChunk) return;
                if (this.mp) {
                    await this.signals.call(this.mp, 'sendButtonEvent', { button: 'PLAY', action: 'PRESS' }, 2000).catch(() => {});
                    await this.signals.call(this.mp, 'sendButtonEvent', { button: 'PLAY', action: 'RELEASE' }, 1500).catch(() => {});
                }
            });
            if (this._startRetries >= 1) return;
            this.startWatchdogTimer = setTimeout(() => {
                this.startWatchdogTimer = null;
                if (this.gen !== myGen || !this.playing || this.isPaused || this.activeChunk !== chunk || this.sawTickInChunk) return;
                this._startRetries++;
                this.log.warn('bmw_audio: still silent after PLAY nudge — auto-reconnecting BMW audio route');
                this._enqueue(async () => {
                    if (this.gen !== myGen || !this.playing || this.isPaused || this.activeChunk !== chunk || this.sawTickInChunk) return;
                    this.playReady = false;
                    if (this.mp) {
                        await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 2000).catch(() => {});
                        await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
                        await sleep(100);
                    }
                    if (this.gen !== myGen || !this.playing || this.isPaused) return;
                    const ok = await this._ensureRoute(true, myGen);
                    if (!ok || this.gen !== myGen || !this.playing || this.isPaused) return;
                    const p = await this.signals.call(this.mp, 'playFile', { path: chunk.path, languageCode: LANG_CODE }, 5000).catch(() => null);
                    if (this.gen !== myGen || !this.playing || this.isPaused) return;
                    this.log.info('bmw_audio: auto-recover playFile -> ' + JSON.stringify(p));
                    if (p && p.EntError === 'OK') {
                        this.playStartedAt = Date.now();
                        this.sawTickInChunk = false;
                        if (targetSeekMs > 500) {
                            this.seekGuard = { targetMs: Math.round(targetSeekMs), at: Date.now() };
                        }
                        this.playReady = true;
                        if (targetSeekMs > 500) {
                            await this._applySeekAfterPlay(targetSeekMs, myGen);
                        }
                    }
                });
            }, reconnGapMs);
            if (this.startWatchdogTimer.unref) this.startWatchdogTimer.unref();
        }, nudgeMs);
        if (this.startWatchdogTimer.unref) this.startWatchdogTimer.unref();
    }

    async _applySeekAfterPlay(targetMs, myGen) {
        const ms = Math.max(1, Math.round(targetMs));
        await new Promise((res) => {
            this.tickWaiter = res;
            setTimeout(() => { if (this.tickWaiter === res) { this.tickWaiter = null; res(); } }, 2000);
        });
        if (this.gen !== myGen || !this.playing || this.isPaused) return;
        this.seekGuard = { targetMs: ms, at: Date.now() };
        let r = await this.signals.call(this.mp, 'setTime', { newTimeElapsed: ms }, 3000).catch(() => null);
        if (this.gen !== myGen || !this.playing || this.isPaused) return;
        if (!r || r.EntError !== 'OK') {
            await sleep(220);
            if (this.gen !== myGen || !this.playing || this.isPaused) return;
            this.seekGuard = { targetMs: ms, at: Date.now() };
            r = await this.signals.call(this.mp, 'setTime', { newTimeElapsed: ms }, 3000).catch(() => null);
        }
        if (r && r.EntError === 'OK') {
            this.elapsedMs = ms;
            const base = this.activeChunk ? this.activeChunk.startOffsetMs : this.baseOffsetMs;
            this.onTime(base + ms, this.totalMs);
            this.log.info('bmw_audio: initial/resume setTime -> ' + ms + ' ms');
        }
    }

    _armChunkFallbackTimer(chunk, myGen) {
        this._clearChunkTimer();
        if (!chunk || !(chunk.durMs > 0)) return;
        // Only fires if NEITHER currentItemTime NOR playerState signalled the end of this closed chunk
        this.chunkFallbackTimer = setTimeout(() => {
            this.chunkFallbackTimer = null;
            if (this.gen !== myGen || !this.playing || this.isPaused || this.advancing) return;
            if (this.activeChunk !== chunk) return;
            if (!this.sawTickInChunk || this.elapsedMs >= chunk.durMs - 2000) {
                this._advanceChunk(myGen, 'fallback timer after ' + chunk.durMs + 'ms');
            }
        }, chunk.durMs + 2000);
        if (this.chunkFallbackTimer.unref) this.chunkFallbackTimer.unref();
    }

    _advanceChunk(myGen, reason) {
        if (this.gen !== myGen || !this.playing || this.isPaused || this.advancing) return;
        this.advancing = true;
        this.playReady = false;
        this._clearChunkTimer();
        this._clearStartWatchdog();

        if (this.readyChunks.length > 0) {
            const next = this.readyChunks.shift();
            this._maybeResumeDownload();
            this.log.info('bmw_audio: advancing to chunk ' + next.index + ' (' + Math.round(next.durMs / 1000) + 's, ' + reason + ')');
            this._playChunkQueued(next, myGen, false).then(() => {
                if (this.gen === myGen) this.advancing = false;
            }, (e) => {
                if (this.gen === myGen) {
                    this.advancing = false;
                    this.playing = false;
                    this.onError('BMW audio chunk error: ' + ((e && e.message) || e));
                }
            });
            return;
        }

        if (!this.dlDone) {
            this.log.info('bmw_audio: waiting for next closed chunk (' + reason + ')');
            this.waitingForChunk = true;
            this.advancing = false;
            this._maybeResumeDownload();
            return;
        }

        // Genuinely reached end of all audio chunks!
        this.advancing = false;
        this.playing = false;
        this.onEnded();
    }

    _maybeResumeDownload() {
        if (this.readyChunks.length < MAX_QUEUED_CHUNKS && this.dlRes && this.dlRes.resume) {
            try { this.dlRes.resume(); } catch (e) {}
        }
    }

    async _dropLeftovers() {
        if (!this.cc) return;
        try {
            const list = await (this.cc.getValue ? this.cc.getValue('listOfMainConnections', 2500) : Promise.resolve([]));
            const ours = (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === SOURCE_ID);
            for (let i = 0; i < ours.length; i++) {
                await this.signals.call(this.cc, 'disconnect', { mainConnectionID: ours[i].mainConnectionID }, 3500).catch(() => {});
            }
        } catch (e) {}
    }

    async _hasActiveConnection() {
        if (!this.cc || this.connId === null) return false;
        if (!this.cc.getValue) return true;
        try {
            const list = await this.cc.getValue('listOfMainConnections', 2000);
            if (!Array.isArray(list)) return true;
            return list.some((c) => c && c.sourceID === SOURCE_ID &&
                (c.connectionState === 'CS_CONNECTED' || c.connectionState === 2 || c.connectionState === undefined));
        } catch (e) {
            return false;
        }
    }

    async _ensureRoute(forceFresh, myGen) {
        if (!(await this.init())) throw new Error(this.initError || 'BMW MediaPlayer unavailable');
        if (this.gen !== myGen) return false;

        if (!forceFresh && await this._hasActiveConnection()) {
            return true;
        }
        if (this.gen !== myGen) return false;

        if (this.connId !== null && this.connId >= 0) {
            const oldId = this.connId;
            this.connId = null;
            await this.signals.call(this.cc, 'disconnect', { mainConnectionID: oldId }, 3000).catch(() => {});
        }
        await this._dropLeftovers();
        if (this.gen !== myGen) return false;
        if (forceFresh) await sleep(60);

        if (this.cc.isAvailable) {
            const deadline = Date.now() + 4000;
            while (!(await this.cc.isAvailable())) {
                if (this.gen !== myGen) return false;
                if (Date.now() > deadline) throw new Error('BMW CommandControl not available');
                await sleep(100);
            }
        }
        let r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
        if (this.gen !== myGen) return false;
        if (r && r.amError === 'E_ALREADY_EXISTS') {
            await this._dropLeftovers();
            if (this.gen !== myGen) return false;
            r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
            if (this.gen !== myGen) return false;
        }
        if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) {
            throw new Error('BMW audio connect failed: ' + (r && r.amError));
        }
        this.connId = (r.mainConnectionID !== undefined && r.mainConnectionID !== null) ? r.mainConnectionID : -1;
        // Let BMW AudioManager finish DSP/sink unmute routing before MediaPlayer.playFile() fires
        if (this.connectSettleMs > 0) {
            await sleep(this.connectSettleMs);
            if (this.gen !== myGen) return false;
        }
        return true;
    }

    _playChunkQueued(chunk, myGen, forceFresh, initialSeekMs) {
        return this._enqueue(async () => {
            if (this.gen !== myGen) return;
            const prevFile = this.activeChunk ? this.activeChunk.path : '';
            const ok = await this._ensureRoute(forceFresh, myGen);
            if (!ok || this.gen !== myGen) return;

            let p = await this.signals.call(this.mp, 'playFile', { path: chunk.path, languageCode: LANG_CODE }, 5000);
            if (this.gen !== myGen) return;
            // If reusing an existing route failed on chunk transition, reconnect fresh and retry once
            if ((!p || p.EntError !== 'OK') && !forceFresh) {
                const ok2 = await this._ensureRoute(true, myGen);
                if (!ok2 || this.gen !== myGen) return;
                p = await this.signals.call(this.mp, 'playFile', { path: chunk.path, languageCode: LANG_CODE }, 5000);
                if (this.gen !== myGen) return;
            }
            this.log.info('bmw_audio: playFile(' + path.basename(chunk.path) + ', ' + Math.round(chunk.bytes / 1024) + ' KiB, ' + Math.round(chunk.durMs / 1000) + 's) -> ' + JSON.stringify(p));
            if (!p || p.EntError !== 'OK') {
                throw new Error('BMW playFile failed: ' + (p && p.EntError));
            }
            const wantSeek = (initialSeekMs > 500 && chunk.durMs > initialSeekMs + 1500) ? Math.round(initialSeekMs) : 0;
            this.activeChunk = chunk;
            this.currentFile = chunk.path;
            this.elapsedMs = wantSeek;
            this.totalMs = chunk.durMs;
            this.sawTickInChunk = false;
            this._startRetries = 0;
            this.playStartedAt = Date.now();
            if (wantSeek > 0) {
                // Guard BEFORE playReady=true so initial {elapsed: 0} tick never flashes seek bar back to 0:00!
                this.seekGuard = { targetMs: wantSeek, at: Date.now() };
            }
            this.playReady = true;
            if (wantSeek > 0) {
                await this._applySeekAfterPlay(wantSeek, myGen);
            }
            const remMs = Math.max(1000, chunk.durMs - wantSeek);
            this._armChunkFallbackTimer({ durMs: remMs, index: chunk.index, path: chunk.path, startOffsetMs: chunk.startOffsetMs }, myGen);
            this._armStartWatchdog(chunk, myGen, wantSeek);

            // Clean up finished previous chunk file after mediaengine switched to the new chunk
            if (prevFile && prevFile !== chunk.path) {
                try { if (fs.existsSync(prevFile)) fs.unlinkSync(prevFile); } catch (e) {}
            }
        });
    }

    /** True when targetSec lies inside the currently playing closed chunk and can seek instantly via setTime(). */
    canSeekWithinFile(targetSec) {
        const ch = this.activeChunk;
        if (!ch || !this.playing || this.isPaused || !this.playReady || !this.mp) return false;
        const targetMs = Math.round((targetSec || 0) * 1000);
        const availMs = ch.durMs > 4000 ? ch.durMs : this.totalMs;
        if (availMs < 5000) return false;
        return targetMs >= ch.startOffsetMs + 200 && targetMs <= ch.startOffsetMs + availMs - 2000;
    }

    /** Instant hardware seek inside the currently playing closed CBR MP3 chunk. */
    async seekWithinFile(targetSec) {
        if (!this.canSeekWithinFile(targetSec)) return false;
        const ch = this.activeChunk;
        const myGen = this.gen;
        const fileMs = Math.max(1, Math.round(targetSec * 1000 - ch.startOffsetMs));
        return this._enqueue(async () => {
            if (this.gen !== myGen || this.activeChunk !== ch) return false;
            this.seekGuard = { targetMs: fileMs, at: Date.now() };
            const r = await this.signals.call(this.mp, 'setTime', { newTimeElapsed: fileMs }, 3000);
            if (this.gen !== myGen) return false;
            if (!r || r.EntError !== 'OK') {
                this.seekGuard = null;
                throw new Error('BMW setTime failed: ' + (r && r.EntError));
            }
            this.elapsedMs = fileMs;
            const remMs = Math.max(1000, (ch.durMs || this.totalMs) - fileMs);
            this._armChunkFallbackTimer({ durMs: remMs, index: ch.index, path: ch.path, startOffsetMs: ch.startOffsetMs }, myGen);
            this.log.info('bmw_audio: fast in-chunk setTime -> ' + fileMs + ' ms');
            return true;
        });
    }

    /**
     * Stream CBR MP3 from Jellyfin, split into 100% closed frame-aligned .mp3 chunks on /tmp/mordfin-media/
     * (each prefixed with ID3v2.3 metadata & JPEG cover art for BMW Instrument Cluster),
     * and play seamlessly via BMW MediaPlayer.
     * metaOpts (optional): { title, artist, album, durationMs, coverJpeg, coverPromise, firstChunkMs, nextChunkMs }
     */
    async playUrl(audioUrl, startOffsetSec, ext, metaOpts) {
        metaOpts = metaOpts || {};
        const myGen = ++this.gen;
        const wasActive = !!(this.playing || this.isPaused || this.connId !== null);
        this.playReady = false;
        this.waitingForChunk = false;
        this.advancing = false;
        this.seekGuard = null;
        this._clearChunkTimer();
        this._clearStartWatchdog();
        this._clearEarlyChunkTimer();
        this._abortDownload();
        this._ensureTmpDir();

        this.baseOffsetMs = Math.max(0, Math.round((startOffsetSec || 0) * 1000));
        this.elapsedMs = 0;
        this.totalMs = 0;
        this.pausedAtMs = 0;
        this.isPaused = false;
        this.playing = true;
        this.dlDone = false;
        this.readyChunks = [];
        this.activeChunk = null;
        this.currentFile = '';

        // Prepare live ID3v2.3 cluster metadata; wait briefly for cover JPEG if needed so Chunk 0 always includes APIC
        const meta = {
            title: metaOpts.title || '',
            artist: metaOpts.artist || '',
            album: metaOpts.album || '',
            durationMs: metaOpts.durationMs || 0,
            coverJpeg: metaOpts.coverJpeg || null,
        };
        let cachedId3 = buildId3v23Tag(meta);
        let coverWait = Promise.resolve();
        if (!meta.coverJpeg && metaOpts.coverPromise && typeof metaOpts.coverPromise.then === 'function') {
            coverWait = Promise.race([
                metaOpts.coverPromise.then((jpg) => {
                    if (this.gen === myGen && jpg && jpg.length >= 4) {
                        meta.coverJpeg = jpg;
                        cachedId3 = buildId3v23Tag(meta);
                    }
                }).catch(() => {}),
                sleep(650),
            ]);
        }

        const ok = await this.init();
        if (this.gen !== myGen) return;
        if (!ok) throw new Error(this.initError || 'BMW MediaPlayer unavailable');

        // Give cover JPEG up to 650ms (runs in parallel with init()) so Chunk 0 embeds APIC without stalling start
        await coverWait;
        if (this.gen !== myGen) return;

        const prefix = 'mordfin_' + process.pid + '_g' + myGen;

        // Queue clean teardown of any previous MediaPlayer session BEFORE our new chunks play
        if (wasActive) {
            this._enqueue(async () => {
                if (this.mp) {
                    await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 2000).catch(() => {});
                    await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
                    await sleep(100);
                }
                if (this.cc) {
                    const oldId = this.connId;
                    this.connId = null;
                    if (oldId !== null && oldId >= 0) {
                        await this.signals.call(this.cc, 'disconnect', { mainConnectionID: oldId }, 3000).catch(() => {});
                    }
                    await this._dropLeftovers();
                    await sleep(60);
                }
                this._cleanupFiles(prefix);
            });
        } else {
            this._cleanupFiles(prefix);
        }

        const initialSeekMs = metaOpts.initialSeekMs > 500 ? Math.round(metaOpts.initialSeekMs) : 0;

        return new Promise((resolve, reject) => {
            let started = false;
            const onChunkReady = (chunk) => {
                if (this.gen !== myGen) {
                    try { if (fs.existsSync(chunk.path)) fs.unlinkSync(chunk.path); } catch (e) {}
                    return;
                }
                if (!started) {
                    started = true;
                    this._clearEarlyChunkTimer();
                    this._playChunkQueued(chunk, myGen, true, initialSeekMs).then(() => resolve(), (err) => {
                        if (this.gen === myGen) { this.playing = false; this.playReady = false; reject(err); }
                    });
                    return;
                }
                if (this.waitingForChunk && this.playing && !this.isPaused) {
                    this.waitingForChunk = false;
                    this.log.info('bmw_audio: playing delayed chunk ' + chunk.index);
                    this._playChunkQueued(chunk, myGen, false).catch((e) => {
                        if (this.gen === myGen) this.onError('BMW audio chunk error: ' + ((e && e.message) || e));
                    });
                    return;
                }
                this.readyChunks.push(chunk);
                if (this.readyChunks.length >= MAX_QUEUED_CHUNKS && this.dlRes && this.dlRes.pause) {
                    try { this.dlRes.pause(); } catch (e) {}
                }
            };

            const chunker = new Mp3FrameChunker({
                tmpDir: this.tmpDir,
                prefix: prefix,
                ext: ext || 'mp3',
                baseOffsetMs: this.baseOffsetMs,
                firstChunkMs: metaOpts.firstChunkMs || this.firstChunkMs,
                nextChunkMs: metaOpts.nextChunkMs || this.nextChunkMs,
                firstChunkMaxWaitMs: metaOpts.firstChunkMaxWaitMs || 0,
                firstChunkMinMs: metaOpts.firstChunkMinMs || 8000,
                getId3Tag: () => cachedId3,
                onChunkReady: onChunkReady,
            });
            this.chunker = chunker;
            if (metaOpts.firstChunkMaxWaitMs > 0) {
                this.earlyChunkTimer = setInterval(() => {
                    if (this.gen !== myGen || started || this.chunker !== chunker) {
                        this._clearEarlyChunkTimer();
                        return;
                    }
                    chunker.maybeFlushEarly();
                }, 400);
                if (this.earlyChunkTimer.unref) this.earlyChunkTimer.unref();
            }

            const doReq = (targetUrl, redirects) => {
                let parsed;
                try { parsed = urlMod.parse(targetUrl); } catch (e) { return reject(e); }
                const isHttps = parsed.protocol === 'https:';
                const mod = isHttps ? https : http;
                const reqOpts = {
                    hostname: parsed.hostname,
                    port: parsed.port || (isHttps ? 443 : 80),
                    path: parsed.path || '/',
                    method: 'GET',
                    headers: { 'User-Agent': 'Mordfin/1.0.0 (BMW MGU)' },
                    timeout: 30000,
                };
                if (isHttps && this.allowInsecureTls) reqOpts.rejectUnauthorized = false;
                if (this.uplink) this.uplink.applyToRequest(reqOpts, parsed.hostname, isHttps);

                const req = mod.request(reqOpts, (res) => {
                    if (this.gen !== myGen) { res.resume(); return; }
                    const st = res.statusCode || 0;
                    if ((st === 301 || st === 302 || st === 307 || st === 308) && res.headers.location && redirects < 4) {
                        res.resume();
                        doReq(urlMod.resolve(targetUrl, res.headers.location), redirects + 1);
                        return;
                    }
                    if (st < 200 || st >= 300) {
                        res.resume();
                        return reject(new Error('Audio stream HTTP ' + st));
                    }
                    this.dlRes = res;
                    res.on('data', (chunk) => {
                        if (this.gen !== myGen || this.chunker !== chunker) return;
                        try { chunker.push(chunk); } catch (e) { this.log.warn('bmw_audio chunker: ' + e); }
                    });
                    res.on('end', () => {
                        if (this.gen !== myGen || this.chunker !== chunker) return;
                        this.dlDone = true;
                        this.dlRes = null;
                        try { chunker.flush(); } catch (e) {}
                        if (!started) reject(new Error('Empty audio stream'));
                        else if (this.waitingForChunk && !this.readyChunks.length) {
                            this.waitingForChunk = false;
                            this.playing = false;
                            this.onEnded();
                        }
                    });
                    res.on('error', (e) => {
                        if (this.gen !== myGen) return;
                        this.dlDone = true;
                        this.dlRes = null;
                        try { chunker.flush(); } catch (e2) {}
                        if (!started) reject(e);
                    });
                });
                this.dlReq = req;
                req.on('error', (e) => {
                    if (this.gen !== myGen) return;
                    if (!started) reject(e);
                });
                req.on('timeout', () => {
                    req.abort();
                    if (this.gen === myGen && !started) reject(new Error('Audio stream timed out'));
                });
                req.end();
            };

            doReq(audioUrl, 0);
        });
    }

    async pause() {
        if (!this.playing || this.isPaused) return;
        this.isPaused = true;
        this.playReady = false;
        this._clearChunkTimer();
        this._clearStartWatchdog();
        this.pausedAtMs = this.elapsedMs;
        return this._enqueue(async () => {
            if (this.mp) {
                await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 3000).catch(() => {});
                await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
            }
        });
    }

    async resume() {
        if (!this.isPaused) return;
        if (!this.activeChunk) {
            this.isPaused = false;
            throw new Error('No active BMW audio chunk to resume');
        }
        const myGen = this.gen;
        const ch = this.activeChunk;
        const targetMs = this.pausedAtMs;
        this.isPaused = false;
        this.playing = true;
        return this._enqueue(async () => {
            if (this.gen !== myGen) return;
            const ok = await this._ensureRoute(true, myGen);
            if (!ok || this.gen !== myGen) return;
            const p = await this.signals.call(this.mp, 'playFile', { path: ch.path, languageCode: LANG_CODE }, 5000);
            if (this.gen !== myGen) return;
            if (!p || p.EntError !== 'OK') throw new Error('BMW resume playFile failed: ' + (p && p.EntError));
            this.playStartedAt = Date.now();
            this.sawTickInChunk = false;
            this._startRetries = 0;
            if (targetMs > 500) {
                // Guard BEFORE playReady=true so initial {elapsed: 0} tick never flashes seek bar back to 0:00!
                this.seekGuard = { targetMs: Math.round(targetMs), at: Date.now() };
            }
            this.playReady = true;
            if (targetMs > 500) {
                await this._applySeekAfterPlay(targetMs, myGen);
            }
            const remMs = Math.max(1000, (ch.durMs || this.totalMs) - targetMs);
            this._armChunkFallbackTimer({ durMs: remMs, index: ch.index, path: ch.path, startOffsetMs: ch.startOffsetMs }, myGen);
            this._armStartWatchdog(ch, myGen, targetMs);
        });
    }

    async seekRelativeMs(fileMs) {
        if (!this.mp || !this.playing) return;
        await this.signals.call(this.mp, 'setTime', { newTimeElapsed: Math.max(1, Math.round(fileMs)) }, 3000).catch(() => {});
    }

    async stop() {
        const myGen = ++this.gen;
        this.playReady = false;
        this.waitingForChunk = false;
        this.advancing = false;
        this.seekGuard = null;
        this.playing = false;
        this.isPaused = false;
        this._clearChunkTimer();
        this._clearStartWatchdog();
        this._clearEarlyChunkTimer();
        this._abortDownload();
        this.readyChunks = [];
        this.activeChunk = null;
        return this._enqueue(async () => {
            if (this.gen !== myGen) return;
            if (this.mp) {
                await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 2000).catch(() => {});
                await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
                if (this.gen !== myGen) return;
            }
            if (this.cc && this.connId !== null) {
                const id = this.connId;
                this.connId = null;
                if (id >= 0) {
                    await this.signals.call(this.cc, 'disconnect', { mainConnectionID: id }, 3000).catch(() => this._dropLeftovers());
                } else {
                    await this._dropLeftovers();
                }
                if (this.gen !== myGen) return;
            }
            this._cleanupFiles();
        });
    }

    _abortDownload() {
        if (this.dlReq) {
            try { this.dlReq.abort(); } catch (e) {}
            this.dlReq = null;
        }
        this.dlRes = null;
        if (this.chunker) {
            this.chunker.abort();
            this.chunker = null;
        }
    }

    _cleanupFiles(keepPrefix) {
        try {
            if (!fs.existsSync(this.tmpDir)) return;
            const pidPref = 'mordfin_' + process.pid + '_';
            fs.readdirSync(this.tmpDir).forEach((f) => {
                if (f.indexOf(pidPref) === 0 && (!keepPrefix || f.indexOf(keepPrefix) !== 0)) {
                    try { fs.unlinkSync(path.join(this.tmpDir, f)); } catch (e) {}
                }
            });
        } catch (e) {}
        if (!keepPrefix) this.currentFile = '';
    }
}

module.exports = { BmwAudioPlayer, Mp3FrameChunker, parseMp3FrameHeader, buildId3v23Tag, SOURCE_ID, SINK_ID, LANG_CODE, CC_IFACE, MP_IFACE };
