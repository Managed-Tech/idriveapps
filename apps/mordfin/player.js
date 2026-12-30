'use strict';
/**
 * player.js - Mordfin media playback engine for BMW MGU (Node 8.7+).
 *
 * Dual-tier real playback on BMW MGU (zero manual setup required):
 *   1. Built-In Native MGU Engine (default on stock MGU without ffmpeg):
 *      - Audio: BMW native SOME/IP CommandControl (0xB020) + MediaPlayer (0xB042)
 *               playing Jellyfin MP3 audio from /tmp/mordfin-media/ directly through the car speakers.
 *      - Video: Built-in WebAssembly H.264 Baseline decoder (tinyh264_wasm.js) fed by a
 *               pure-JS MPEG-TS demuxer (ts_demux.js) writing raw I420 frames to
 *               /dev/shm/mgu-video-mordfin -> mgu-render GLES2 hardware YUV->RGB shader,
 *               lip-synced to BMW MediaPlayer's live audio clock!
 *   2. Native FFmpeg Engine (optional, when ffmpeg is installed on the unit):
 *      - Full 720p/1080p decode via FFmpeg + StreamBridge -> MGVF I420 + PulseAudio/ALSA/BMW audio.
 *
 * Seamless Driving Safety:
 *   When vehicle moves (> 3 km/h) with Parked-Only enabled, video decoding stops immediately
 *   while BMW MediaPlayer audio continues playing uninterrupted!
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const urlMod = require('url');
const { spawn, spawnSync } = require('child_process');
const { ticksToSec } = require('./jellyfin');
const { StreamBridge } = require('./uplink');
const { TsH264Demuxer } = require('./ts_demux');
const { BmwAudioPlayer } = require('./bmw_audio');
const tinyh264 = require('./tinyh264_wasm');

const MGVF_MAGIC = 0x4656474d; // "MGVF"
const MGVF_HEADER_BYTES = 64;
const MGVF_SLOTS = 3;
const VIDEO_SLOT_ID = 1;

function videoShmPath() {
    if (process.platform === 'linux' && fs.existsSync('/dev/shm')) {
        return '/dev/shm/mgu-video-mordfin';
    }
    return path.join(os.tmpdir(), 'mgu-video-mordfin');
}

/**
 * Triple-buffered MGVF v1 frame writer matching kit/renderd/src/proto.h struct mgu_video_head.
 */
class MgvfWriter {
    constructor(filePath, log) {
        this.filePath = filePath || videoShmPath();
        this.log = log || { info: () => {}, warn: () => {} };
        this.fd = null;
        this.w = 0;
        this.h = 0;
        this.frameBytes = 0;
        this.seq = 0;
        this.slot = 0;
        this.slotBuf = Buffer.alloc(4);
        this.seqBuf = Buffer.alloc(4);
    }

    open(w, h, matrix) {
        w = (w | 0) & ~1;
        h = (h | 0) & ~1;
        if (w < 16) w = 16;
        if (h < 16) h = 16;
        if (w > 2048) w = 2048;
        if (h > 2048) h = 2048;
        const frameBytes = w * h * 3 / 2;
        if (this.fd !== null && this.w === w && this.h === h) return true;
        this.close();
        try {
            const total = MGVF_HEADER_BYTES + MGVF_SLOTS * frameBytes;
            const fd = fs.openSync(this.filePath, 'w+', 0o644);
            try { fs.fchmodSync(fd, 0o644); } catch (e) {}
            const hdr = Buffer.alloc(MGVF_HEADER_BYTES);
            hdr.writeUInt32LE(MGVF_MAGIC, 0);
            hdr.writeUInt32LE(1, 4);                // version = 1
            hdr.writeUInt32LE(w, 8);                // width
            hdr.writeUInt32LE(h, 12);               // height
            hdr.writeUInt32LE(0, 16);               // seq = 0
            hdr.writeUInt32LE(0, 20);               // slot = 0
            hdr.writeUInt32LE(MGVF_SLOTS, 24);      // nslot = 3
            hdr.writeUInt32LE(matrix != null ? matrix : (h >= 720 ? 1 : 0), 28); // 1=BT.709, 0=BT.601
            hdr.writeUInt32LE(0, 32);               // range = 0 (limited 16-235)
            fs.writeSync(fd, hdr, 0, MGVF_HEADER_BYTES, 0);
            fs.ftruncateSync(fd, total);
            this.fd = fd;
            this.w = w;
            this.h = h;
            this.frameBytes = frameBytes;
            this.seq = 0;
            this.slot = 0;
            return true;
        } catch (e) {
            this.log.warn('mgvf: open failed: ' + (e && e.message || e));
            return false;
        }
    }

    writeFrame(i420Buf) {
        if (this.fd === null || !i420Buf || i420Buf.length < this.frameBytes) return false;
        const nextSlot = (this.slot + 1) % MGVF_SLOTS;
        const offset = MGVF_HEADER_BYTES + nextSlot * this.frameBytes;
        try {
            fs.writeSync(this.fd, i420Buf, 0, this.frameBytes, offset);
            // Protocol ordering: update slot first (offset 20), then increment seq (offset 16)
            this.slot = nextSlot;
            this.seq = (this.seq + 1) >>> 0;
            this.slotBuf.writeUInt32LE(this.slot, 0);
            this.seqBuf.writeUInt32LE(this.seq, 0);
            fs.writeSync(this.fd, this.slotBuf, 0, 4, 20);
            fs.writeSync(this.fd, this.seqBuf, 0, 4, 16);
            return true;
        } catch (e) {
            return false;
        }
    }

    close() {
        if (this.fd !== null) {
            try { fs.closeSync(this.fd); } catch (e) {}
            this.fd = null;
        }
        this.w = 0;
        this.h = 0;
        this.frameBytes = 0;
    }

    unlink() {
        this.close();
        try { if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath); } catch (e) {}
    }
}

/* ---------------- Built-In WebAssembly H.264 Video Stream ---------------- */

class WasmVideoStream {
    constructor(uplink, mgvf, opts) {
        opts = opts || {};
        this.uplink = uplink;
        this.mgvf = mgvf;
        this.log = opts.log || { info: () => {}, warn: () => {} };
        this.allowInsecureTls = opts.allowInsecureTls !== false;
        this.getClockMs = opts.getClockMs || (() => 0);
        this.onFirstFrame = opts.onFirstFrame || (() => {});
        this.onFrame = opts.onFrame || (() => {});
        this.onError = opts.onError || (() => {});

        this.active = false;
        this.paused = false;
        this.req = null;
        this.res = null;
        this.decoder = null;
        this.demux = null;
        this.queue = [];
        this.pumpTimer = null;
        this.firstFrameSent = false;
        this.eof = false;
    }

    async start(tsUrl) {
        this.stop();
        this.active = true;
        this.paused = false;
        this.firstFrameSent = false;
        this.eof = false;
        this.queue = [];

        const mod = await tinyh264.loadModule();
        if (!this.active) return;

        this.decoder = new tinyh264.TinyH264Decoder(mod, (pic, w, h) => {
            if (!this.active || !w || !h) return;
            const ew = w & ~1, eh = h & ~1;
            if (!this.mgvf.open(ew, eh, eh >= 720 ? 1 : 0)) return;
            const frameBuf = Buffer.from(pic.buffer, pic.byteOffset, pic.byteLength);
            this.mgvf.writeFrame(frameBuf);
            if (!this.firstFrameSent) {
                this.firstFrameSent = true;
                this.onFirstFrame(ew, eh);
            }
            this.onFrame(ew, eh);
        });

        this.demux = new TsH264Demuxer((nals, ptsMs) => {
            if (!this.active) return;
            const hasKey = nals.some((n) => n.length > 4 && (n[4] & 0x1f) === 5);
            this.queue.push({ nals: nals, ptsMs: ptsMs, key: hasKey });
            if (this.queue.length >= 20 && this.res && this.res.pause) {
                try { this.res.pause(); } catch (e) {}
            }
        });

        this._connect(tsUrl, 0);
        this.pumpTimer = setInterval(() => this._pump(), 14);
    }

    _connect(targetUrl, redirects) {
        let parsed;
        try { parsed = urlMod.parse(targetUrl); } catch (e) { this.onError(String(e)); return; }
        const isHttps = parsed.protocol === 'https:';
        const mod = isHttps ? https : http;
        const reqOpts = {
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.path || '/',
            method: 'GET',
            headers: { 'User-Agent': 'Mordfin/1.5.0 (BMW MGU)' },
            timeout: 20000,
        };
        if (isHttps && this.allowInsecureTls) reqOpts.rejectUnauthorized = false;
        if (this.uplink) this.uplink.applyToRequest(reqOpts, parsed.hostname, isHttps);

        const req = mod.request(reqOpts, (res) => {
            if (!this.active) { res.resume(); return; }
            const st = res.statusCode || 0;
            if ((st === 301 || st === 302 || st === 307 || st === 308) && res.headers.location && redirects < 4) {
                res.resume();
                this._connect(urlMod.resolve(targetUrl, res.headers.location), redirects + 1);
                return;
            }
            if (st < 200 || st >= 300) {
                res.resume();
                this.onError('Video stream HTTP ' + st);
                return;
            }
            this.res = res;
            res.on('data', (chunk) => {
                if (this.active && this.demux) this.demux.push(chunk);
            });
            res.on('end', () => {
                if (this.active && this.demux) this.demux.flush();
                this.eof = true;
            });
            res.on('error', (e) => {
                if (this.active) this.onError('Video stream error: ' + (e && e.message || e));
            });
        });
        this.req = req;
        req.on('error', (e) => {
            if (this.active) this.onError('Video connect error: ' + (e && e.message || e));
        });
        req.on('timeout', () => {
            req.abort();
            if (this.active) this.onError('Video stream timed out');
        });
        req.end();
    }

    _pump() {
        if (!this.active || this.paused || !this.decoder || !this.queue.length) return;
        const clockMs = this.getClockMs();

        // Always decode the first frame immediately so picture appears right away
        if (!this.firstFrameSent) {
            const au = this.queue.shift();
            this._decodeAu(au);
            this._maybeResume();
            return;
        }

        const front = this.queue[0];
        if (front.ptsMs > clockMs + 25) return; // wait for audio clock

        // If significantly behind audio clock, jump ahead to the latest keyframe in the queue
        if (clockMs - front.ptsMs > 300 && this.queue.length > 2) {
            let keyIdx = -1;
            for (let i = this.queue.length - 1; i >= 1; i--) {
                if (this.queue[i].key && this.queue[i].ptsMs <= clockMs + 60) { keyIdx = i; break; }
            }
            if (keyIdx > 0) this.queue.splice(0, keyIdx);
        }

        // Decode at most 1 access unit per timer tick so 60 fps UI stays silky smooth
        const au = this.queue.shift();
        this._decodeAu(au);
        this._maybeResume();
    }

    _decodeAu(au) {
        if (!au || !au.nals || !this.decoder) return;
        for (let i = 0; i < au.nals.length; i++) {
            try {
                this.decoder.decode(au.nals[i]);
            } catch (e) {
                this.log.warn('wasm_video decode: ' + (e && e.message || e));
            }
        }
    }

    _maybeResume() {
        if (this.queue.length <= 10 && this.res && this.res.resume) {
            try { this.res.resume(); } catch (e) {}
        }
    }

    setPaused(p) {
        this.paused = !!p;
    }

    stop() {
        this.active = false;
        this.paused = false;
        if (this.pumpTimer) { clearInterval(this.pumpTimer); this.pumpTimer = null; }
        if (this.req) { try { this.req.abort(); } catch (e) {} this.req = null; }
        this.res = null;
        this.queue = [];
        this.demux = null;
        if (this.decoder) {
            try { this.decoder.release(); } catch (e) {}
            this.decoder = null;
        }
    }
}

/* ---------------- Toolchain Probe ---------------- */

function whichExe(candidates) {
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!c) continue;
        if (c.indexOf('/') >= 0 || c.indexOf('\\') >= 0) {
            try { if (fs.existsSync(c)) return c; } catch (e) {}
            continue;
        }
        try {
            const r = spawnSync(c, ['-version'], { timeout: 1500, stdio: 'ignore' });
            if (r && !r.error && (r.status === 0 || r.status === 1)) return c;
        } catch (e) {}
    }
    return '';
}

function probeToolchain(customFfmpeg, hasBmwAudio) {
    const info = {
        ffmpeg: '',
        ffmpegPulse: false,
        ffmpegAlsa: false,
        pacat: '',
        aplay: '',
        pulseServer: process.env.PULSE_SERVER || '',
        wasmH264: true,
        bmwAudio: !!hasBmwAudio,
    };
    const ffCandidates = [
        customFfmpeg,
        '/var/opt/mgu-ffmpeg/ffmpeg',
        '/var/opt/mordfin/ffmpeg',
        '/var/opt/mgu-store/bin/ffmpeg',
        '/usr/local/bin/ffmpeg',
        '/usr/bin/ffmpeg',
        'ffmpeg',
    ];
    info.ffmpeg = whichExe(ffCandidates);
    if (info.ffmpeg) {
        try {
            const mux = spawnSync(info.ffmpeg, ['-hide_banner', '-muxers'], { timeout: 2000, encoding: 'utf8' });
            const out = (mux && mux.stdout) || '';
            info.ffmpegPulse = /\bpulse\b/.test(out);
            info.ffmpegAlsa = /\balsa\b/.test(out);
        } catch (e) {}
    }
    if (process.platform === 'linux') {
        if (!info.pulseServer) {
            const socks = ['/run/pulse/native', '/var/run/pulse/native'];
            for (let i = 0; i < socks.length; i++) {
                try { if (fs.existsSync(socks[i])) { info.pulseServer = 'unix:' + socks[i]; break; } } catch (e) {}
            }
        }
        info.pacat = whichExe(['/usr/bin/pacat', '/usr/local/bin/pacat', 'pacat']);
        info.aplay = whichExe(['/usr/bin/aplay', '/usr/local/bin/aplay', 'aplay']);
    }
    return info;
}

function qualityDims(q) {
    if (q === '360p') return { w: 640, h: 360 };
    if (q === '480p') return { w: 854, h: 480 };
    if (q === '1080p') return { w: 1280, h: 720 };
    return { w: 1024, h: 576 };
}

const LANG_NAMES = {
    eng: 'English', en: 'English', heb: 'Hebrew', he: 'Hebrew', iw: 'Hebrew',
    spa: 'Spanish', es: 'Spanish', fre: 'French', fra: 'French', fr: 'French',
    ger: 'German', deu: 'German', de: 'German', ita: 'Italian', it: 'Italian',
    rus: 'Russian', ru: 'Russian', jpn: 'Japanese', ja: 'Japanese', kor: 'Korean', ko: 'Korean',
    chi: 'Chinese', zho: 'Chinese', zh: 'Chinese', ara: 'Arabic', ar: 'Arabic',
    por: 'Portuguese', pt: 'Portuguese', und: 'Unknown',
};

function formatStreamLabel(s, fallbackPrefix) {
    if (!s) return fallbackPrefix || 'Track';
    if (s.DisplayTitle && String(s.DisplayTitle).trim()) return String(s.DisplayTitle).trim();
    const parts = [];
    const code = String(s.Language || '').toLowerCase();
    if (code) parts.push(LANG_NAMES[code] || code.toUpperCase());
    if (s.Title && parts.indexOf(s.Title) === -1) parts.push(s.Title);
    if (s.Codec) parts.push(String(s.Codec).toUpperCase());
    if (s.Channels) parts.push(s.Channels === 6 ? '5.1' : s.Channels === 8 ? '7.1' : s.Channels === 2 ? 'Stereo' : (s.Channels + 'ch'));
    if (s.IsForced) parts.push('Forced');
    if (s.IsDefault) parts.push('Default');
    return parts.length ? parts.join(' · ') : ((fallbackPrefix || 'Track') + ' #' + s.Index);
}

function extractMediaTracks(mediaSources) {
    const audio = [];
    const subs = [];
    const src = Array.isArray(mediaSources) && mediaSources.length ? mediaSources[0] : null;
    const list = (src && Array.isArray(src.MediaStreams)) ? src.MediaStreams : [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || s.Index == null) continue;
        if (s.Type === 'Audio') {
            audio.push({
                index: s.Index,
                label: formatStreamLabel(s, 'Audio'),
                lang: s.Language || '',
                codec: String(s.Codec || '').toUpperCase(),
                channels: s.Channels || 0,
                isDefault: !!s.IsDefault,
            });
        } else if (s.Type === 'Subtitle') {
            subs.push({
                index: s.Index,
                label: formatStreamLabel(s, 'Subtitle'),
                lang: s.Language || '',
                codec: String(s.Codec || '').toUpperCase(),
                isDefault: !!s.IsDefault,
                isForced: !!s.IsForced,
            });
        }
    }
    return { audio, subs };
}

/* ---------------- Main MordfinPlayer ---------------- */

class MordfinPlayer {
    constructor(ctx, cfg, jf) {
        this.ctx = ctx;
        this.cfg = cfg;
        this.jf = jf;
        this.log = ctx.log;
        this.mgvf = new MgvfWriter(videoShmPath(), ctx.log);
        this.bmwAudio = new BmwAudioPlayer(ctx, jf && jf.uplink, {
            allowInsecureTls: cfg && cfg.data && cfg.data.allowInsecureTls !== false,
            onTime: (totalMs) => {
                if (this.state === 'playing' || this.state === 'loading') {
                    this.state = 'playing';
                    this.bmwClockMs = totalMs - this.startAnchorSec * 1000;
                    this.bmwClockAt = Date.now();
                    this.positionSec = totalMs / 1000;
                }
            },
            onEnded: () => {
                if (this.state === 'playing') this._onTrackEnded();
            },
            onError: (msg) => {
                this.log.warn('player bmwAudio: ' + msg);
                this.errorMsg = msg;
                this._emit();
            },
        });
        this.tools = probeToolchain(cfg.data.ffmpegPath, this.bmwAudio.hasNative());

        this.state = 'idle';            // 'idle' | 'loading' | 'playing' | 'paused' | 'error'
        this.item = null;
        this.queue = [];
        this.queueIndex = -1;
        this.audioOnly = false;
        this.userAudioOnly = false;
        this.drivingLocked = false;
        this.simulated = false;
        this.videoBound = false;
        this.hasVideoFrame = false;
        this.videoW = 0;
        this.videoH = 0;

        this.durationSec = 0;
        this.positionSec = 0;
        this.startAnchorSec = 0;
        this.playStartedAt = 0;
        this.bmwAudioStartedAt = 0;
        this.bmwClockMs = null;
        this.bmwClockAt = 0;
        this.activeSessionIds = [];
        this.framesDecoded = 0;
        this.fps = 0;
        this.fpsCounter = 0;
        this.fpsAt = Date.now();
        this.errorMsg = '';
        this.videoBackend = 'wasm';
        this.audioBackend = 'none';
        this.audioTracks = [];
        this.subtitleTracks = [];
        this.audioStreamIndex = null;
        this.subtitleStreamIndex = null;

        this.ffProc = null;
        this.audioProc = null;
        this.wasmVideo = null;
        this.bridge = new StreamBridge(jf && jf.uplink, cfg && cfg.data && cfg.data.allowInsecureTls !== false, ctx.log);
        this.clockTimer = null;
        this.reportTimer = null;
        this.gen = 0;
        this._ending = false;
        this.onQueueEnded = null;
        this.listeners = [];

        this.log.info('player: toolchain ' + JSON.stringify({
            ffmpeg: this.tools.ffmpeg || 'none',
            wasmH264: true,
            bmwAudio: this.tools.bmwAudio,
            pulse: this.tools.ffmpegPulse || !!this.tools.pacat,
            alsa: this.tools.ffmpegAlsa || !!this.tools.aplay,
        }));

        process.on('exit', () => {
            this._stopEngines();
            this.mgvf.unlink();
        });
    }

    onChange(fn) { this.listeners.push(fn); }
    _emit() { this.listeners.forEach((fn) => { try { fn(this); } catch (e) {} }); }

    isVideoItem(item) {
        if (!item) return false;
        return item.Type !== 'Audio' && item.MediaType !== 'Audio';
    }

    /** Play an item (optionally with queue, index, startSec, resume, audioOnly). */
    play(item, opts) {
        opts = opts || {};
        if (!item) return;
        const prev = this.item;
        if (prev && prev.Id !== item.Id) {
            this._saveAndReportStop();
        }
        this.item = item;
        if (Array.isArray(opts.queue) && opts.queue.length) {
            this.queue = opts.queue.slice();
            this.queueIndex = opts.index != null ? opts.index : this.queue.findIndex((x) => x && x.Id === item.Id);
            if (this.queueIndex < 0) this.queueIndex = 0;
        } else if (this.queueIndex < 0 || !this.queue.length || (this.queue[this.queueIndex] && this.queue[this.queueIndex].Id !== item.Id)) {
            this.queue = [item];
            this.queueIndex = 0;
        }

        const dur = ticksToSec(item.RunTimeTicks) || item._durationSec || 0;
        this.durationSec = dur;
        const resumeServer = item.UserData && item.UserData.PlaybackPositionTicks ? ticksToSec(item.UserData.PlaybackPositionTicks) : 0;
        const resumeLocal = this.cfg.getResume(item.Id);
        const startSec = opts.startSec != null ? Math.max(0, opts.startSec)
            : opts.resume ? Math.max(resumeServer, resumeLocal)
            : 0;

        this.userAudioOnly = !!opts.audioOnly || this.ctx.settings.get('videoQuality') === 'audio' || !this.isVideoItem(item);
        this.positionSec = startSec;
        this.errorMsg = '';

        // Reset & discover audio / subtitle tracks when switching to a new item
        if (!prev || prev.Id !== item.Id) {
            this.audioTracks = [];
            this.subtitleTracks = [];
            this.audioStreamIndex = null;
            this.subtitleStreamIndex = null;
            this._loadTracksForItem(item);
        }

        this._startStream(startSec, true);
    }

    _applyExtractedTracks(tracks) {
        this.audioTracks = tracks.audio || [];
        this.subtitleTracks = tracks.subs || [];
        if (this.audioStreamIndex === null && this.audioTracks.length) {
            const def = this.audioTracks.find((t) => t.isDefault) || this.audioTracks[0];
            if (def) this.audioStreamIndex = def.index;
        }
    }

    _loadTracksForItem(item) {
        if (!item || !this.isVideoItem(item)) return;
        const inline = extractMediaTracks(item.MediaSources);
        if (inline.audio.length || inline.subs.length) {
            this._applyExtractedTracks(inline);
            return;
        }
        if (item._demo || !this.jf || typeof this.jf.getPlaybackInfo !== 'function') return;
        const itemId = item.Id;
        this.jf.getPlaybackInfo(itemId).then((info) => {
            if (!this.item || this.item.Id !== itemId || !info) return;
            const tracks = extractMediaTracks(info.MediaSources);
            if (tracks.audio.length || tracks.subs.length) {
                this._applyExtractedTracks(tracks);
                this._emit();
            }
        }).catch(() => {});
    }

    setAudioTrack(streamIndex) {
        const next = (streamIndex === null || streamIndex === undefined) ? null : Number(streamIndex);
        if (next === this.audioStreamIndex) return;
        this.audioStreamIndex = next;
        if (!this.item || this.state === 'idle') { this._emit(); return; }
        this._updateClock();
        if (this.state === 'paused') {
            this._killActiveEncodings();
            this._stopEngines();
            this._emit();
            return;
        }
        this._startStream(this.positionSec, false);
    }

    setSubtitleTrack(streamIndex) {
        const next = (streamIndex === null || streamIndex === undefined) ? null : Number(streamIndex);
        if (next === this.subtitleStreamIndex) return;
        this.subtitleStreamIndex = next;
        if (!this.item || this.state === 'idle') { this._emit(); return; }
        this._updateClock();
        if (this.state === 'paused') {
            this._killActiveEncodings();
            this._stopEngines();
            this._emit();
            return;
        }
        this._startStream(this.positionSec, false);
    }

    applyQualityChange() {
        if (!this.item || this.state === 'idle') { this._emit(); return; }
        const q = this.ctx.settings.get('videoQuality') || '720p';
        if (this.isVideoItem(this.item)) {
            this.userAudioOnly = (q === 'audio');
        }
        this._updateClock();
        if (this.state === 'paused') {
            this.audioOnly = this._effectiveAudioOnly();
            this._killActiveEncodings();
            this._stopEngines();
            this._emit();
            return;
        }
        this._startStream(this.positionSec, false);
    }

    _effectiveAudioOnly() {
        if (!this.item || !this.isVideoItem(this.item)) return true;
        return !!(this.userAudioOnly || this.drivingLocked || this.ctx.settings.get('videoQuality') === 'audio');
    }

    /** Called when vehicle motion / parkedOnly state updates. */
    setDrivingState(moving, parkedOnly) {
        const shouldLock = !!(moving && parkedOnly && this.item && this.isVideoItem(this.item));
        if (shouldLock === this.drivingLocked) return;
        this.drivingLocked = shouldLock;
        if (!this.item || this.state === 'idle') {
            this._emit();
            return;
        }
        if (shouldLock && !this.audioOnly) {
            this.log.info('player: vehicle moving (parked-only) -> switching to audio-only driving mode at ' + Math.floor(this.positionSec) + 's');
            this.audioOnly = true;
            if (this.wasmVideo) {
                // Seamless zero-gap transition: drop video decoder while BMW audio keeps playing!
                this.wasmVideo.stop();
                this.wasmVideo = null;
                this._unbindVideo();
                this.hasVideoFrame = false;
                this.fps = 0;
                this._emit();
                return;
            }
            const wasPaused = this.state === 'paused';
            this._startStream(this.positionSec, false);
            if (wasPaused) this.pause();
        } else {
            this._emit();
        }
    }

    toggleAudioOnly() {
        if (!this.item || !this.isVideoItem(this.item)) return;
        if (this.drivingLocked && this.audioOnly) return;
        this.userAudioOnly = !this.userAudioOnly;
        if (this.state === 'playing' || this.state === 'loading') {
            if (this.userAudioOnly && this.wasmVideo) {
                this.audioOnly = true;
                this.wasmVideo.stop();
                this.wasmVideo = null;
                this._unbindVideo();
                this.hasVideoFrame = false;
                this.fps = 0;
                this._emit();
                return;
            }
            this._startStream(this.positionSec, false);
        } else {
            this.audioOnly = this._effectiveAudioOnly();
            this._emit();
        }
    }

    togglePause() {
        if (!this.item) return;
        if (this.state === 'playing' || this.state === 'loading') this.pause();
        else if (this.state === 'paused' || this.state === 'error') this.resume();
    }

    pause() {
        if (!this.item || (this.state !== 'playing' && this.state !== 'loading')) return;
        this._updateClock();
        this.state = 'paused';
        if (this.audioBackend === 'bmw' && this.bmwAudio.playing && this.bmwAudio.activeChunk) {
            this.bmwAudio.pause().catch(() => {});
            if (this.wasmVideo) this.wasmVideo.setPaused(true);
            this._stopTimers();
        } else {
            this._stopEngines();
            this._stopTimers();
        }
        this.cfg.setResume(this.item.Id, this.positionSec, this.durationSec);
        this.jf.reportPlaybackProgress(this.item, this.positionSec, true);
        this._emit();
    }

    resume() {
        if (!this.item || this.state === 'playing') return;
        if (this.audioBackend === 'bmw' && this.bmwAudio.isPaused && this.bmwAudio.activeChunk) {
            this.state = 'playing';
            this.playStartedAt = Date.now();
            this.bmwClockMs = Math.max(0, (this.positionSec - this.startAnchorSec) * 1000);
            this.bmwClockAt = Date.now();
            this.bmwAudio.resume().catch((e) => {
                this.log.warn('player resume fallback: ' + e);
                this._startStream(this.positionSec, false);
            });
            if (this.wasmVideo) this.wasmVideo.setPaused(false);
            this._startTimers();
            this._emit();
            return;
        }
        this._startStream(this.positionSec, false);
    }

    seekBy(deltaSec) {
        if (!this.item) return;
        this._updateClock();
        const target = Math.max(0, Math.min(this.durationSec > 0 ? this.durationSec - 1 : 999999, this.positionSec + deltaSec));
        this.seekTo(target);
    }

    seekTo(sec) {
        if (!this.item) return;
        const target = Math.max(0, Math.min(this.durationSec > 0 ? this.durationSec - 1 : 999999, sec));
        this.positionSec = target;
        this.startAnchorSec = target;
        this.bmwClockMs = null;
        this.bmwClockAt = 0;
        this.bmwAudioStartedAt = 0;
        if (this.state === 'paused') {
            this._killActiveEncodings();
            this._stopEngines();
            this._emit();
            return;
        }
        this._startStream(target, false);
    }

    next() {
        if (this.queueIndex + 1 < this.queue.length) {
            const idx = this.queueIndex + 1;
            this.play(this.queue[idx], { queue: this.queue, index: idx, audioOnly: this.userAudioOnly });
            return true;
        }
        return false;
    }

    prev() {
        if (this.positionSec > 5) {
            this.seekTo(0);
            return true;
        }
        if (this.queueIndex > 0) {
            const idx = this.queueIndex - 1;
            this.play(this.queue[idx], { queue: this.queue, index: idx, audioOnly: this.userAudioOnly });
            return true;
        }
        return false;
    }

    stop() {
        this._saveAndReportStop();
        this._killActiveEncodings();
        this._stopEngines();
        this._stopTimers();
        this._unbindVideo();
        this.state = 'idle';
        this.hasVideoFrame = false;
        this.simulated = false;
        this.fps = 0;
        this._emit();
    }

    _saveAndReportStop(skipClock) {
        if (!this.item) return;
        if (!skipClock) this._updateClock();
        this.cfg.setResume(this.item.Id, this.positionSec, this.durationSec);
        this.jf.reportPlaybackStopped(this.item, this.positionSec);
    }

    _bindVideo() {
        if (this.videoBound) return;
        if (this.ctx.video && this.mgvf.filePath.indexOf('/dev/shm/mgu-video-') === 0) {
            this.ctx.video(VIDEO_SLOT_ID, this.mgvf.filePath);
            this.videoBound = true;
        }
    }

    _unbindVideo() {
        if (this.videoBound && this.ctx.video) {
            this.ctx.video(VIDEO_SLOT_ID, null);
        }
        this.videoBound = false;
        this.mgvf.close();
    }

    _killActiveEncodings() {
        if (!this.activeSessionIds.length || !this.jf || typeof this.jf.stopActiveEncodings !== 'function') return;
        const sids = this.activeSessionIds.slice();
        this.activeSessionIds = [];
        sids.forEach((sid) => {
            this.jf.stopActiveEncodings(sid);
        });
    }

    _stopEngines(opts) {
        opts = opts || {};
        this.bridge.stop();
        if (this.wasmVideo) { this.wasmVideo.stop(); this.wasmVideo = null; }
        if (!opts.keepBmwConn) {
            this.bmwAudio.stop().catch(() => {});
        }
        [this.ffProc, this.audioProc].forEach((p) => {
            if (!p) return;
            try { p.kill('SIGTERM'); } catch (e) {}
            const ref = p;
            setTimeout(() => { try { if (!ref.killed) ref.kill('SIGKILL'); } catch (e) {} }, 600);
        });
        this.ffProc = null;
        this.audioProc = null;
    }

    _stopTimers() {
        if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; }
        if (this.reportTimer) { clearInterval(this.reportTimer); this.reportTimer = null; }
    }

    _streamClockMs() {
        if (this.bmwClockMs !== null && this.bmwClockAt > 0) {
            return Math.max(0, this.bmwClockMs + (Date.now() - this.bmwClockAt));
        }
        if (this.audioBackend === 'bmw') {
            if (this.bmwAudioStartedAt > 0) {
                return Math.max(0, Date.now() - this.bmwAudioStartedAt);
            }
            // Hold video at frame 1 while BMW audio buffers its initial 256 KiB (fallback after 5 s)
            const waited = Date.now() - this.playStartedAt;
            return waited > 5000 ? (waited - 5000) : 0;
        }
        return Math.max(0, Date.now() - this.playStartedAt);
    }

    _updateClock() {
        if (this.state === 'playing' && this.playStartedAt > 0) {
            if (this.bmwClockMs !== null && this.bmwClockAt > 0) {
                this.positionSec = this.startAnchorSec + (this.bmwClockMs + Math.max(0, Date.now() - this.bmwClockAt)) / 1000;
            } else if (this.audioBackend === 'bmw') {
                if (this.bmwAudioStartedAt > 0) {
                    this.positionSec = this.startAnchorSec + Math.max(0, (Date.now() - this.bmwAudioStartedAt) / 1000);
                }
            } else {
                const elapsed = (Date.now() - this.playStartedAt) / 1000;
                this.positionSec = this.startAnchorSec + Math.max(0, elapsed);
            }
            if (this.durationSec > 0 && this.positionSec >= this.durationSec) {
                this.positionSec = this.durationSec;
                this._onTrackEnded();
            }
        }
    }

    _onTrackEnded() {
        if (this._ending) return;
        this._ending = true;
        try {
            // Transition state & stop timers BEFORE saving/reporting so _updateClock() can never recurse!
            this.state = 'idle';
            this._stopTimers();
            this._saveAndReportStop(true);
            if (!this.next()) {
                this._killActiveEncodings();
                this._stopEngines();
                this._unbindVideo();
                this.state = 'idle';
                this.hasVideoFrame = false;
                this.fps = 0;
                this.positionSec = 0;
                this.startAnchorSec = 0;
                this.bmwClockMs = null;
                this.bmwClockAt = 0;
                this.bmwAudioStartedAt = 0;
                this._emit();
                if (typeof this.onQueueEnded === 'function') {
                    try { this.onQueueEnded(); } catch (e) {}
                }
            }
        } finally {
            this._ending = false;
        }
    }

    _clusterMeta(item) {
        if (!item) return {};
        const title = item.Name || 'Mordfin';
        let artist = '';
        let album = '';
        if (item.Type === 'Audio' || item.MediaType === 'Audio') {
            artist = (Array.isArray(item.Artists) && item.Artists.length ? item.Artists.join(', ') : '') || item.AlbumArtist || 'Jellyfin';
            album = item.Album || 'Mordfin';
        } else if (item.Type === 'Episode') {
            const ep = (item.ParentIndexNumber != null ? 'S' + item.ParentIndexNumber : '') +
                (item.IndexNumber != null ? 'E' + item.IndexNumber : '');
            artist = [item.SeriesName, ep].filter(Boolean).join(' · ') || 'Jellyfin';
            album = item.SeriesName || 'Mordfin';
        } else {
            artist = item.ProductionYear ? String(item.ProductionYear) : 'Jellyfin';
            album = 'Mordfin';
        }
        return {
            title: title,
            artist: artist,
            album: album,
            durationMs: this.durationSec > 0 ? Math.round(this.durationSec * 1000) : 0,
        };
    }

    _chooseFfmpegAudio() {
        const pref = this.ctx.settings.get('audioOutput') || 'auto';
        if (pref === 'none') return 'none';
        if (pref === 'pulse') return this.tools.ffmpegPulse ? 'ffmpeg-pulse' : (this.tools.pacat ? 'pacat' : 'none');
        if (pref === 'alsa') return this.tools.ffmpegAlsa ? 'ffmpeg-alsa' : (this.tools.aplay ? 'aplay' : 'none');
        if (this.tools.ffmpegPulse && (this.tools.pulseServer || process.platform === 'linux')) return 'ffmpeg-pulse';
        if (this.tools.pacat) return 'pacat';
        if (this.tools.ffmpegAlsa) return 'ffmpeg-alsa';
        if (this.tools.aplay) return 'aplay';
        return 'none';
    }

    _startStream(startSec, isNewPlay) {
        const myGen = ++this.gen;
        const quality = this.ctx.settings.get('videoQuality') || '720p';
        const maxBitrate = this.ctx.settings.get('maxBitrate') || '4000000';
        const transcode = this.ctx.settings.get('transcode') || 'auto';
        const audioPref = this.ctx.settings.get('audioOutput') || 'auto';
        const useFfmpeg = !!(this.tools.ffmpeg && audioPref !== 'bmw');
        const willUseBmwAudio = !this.item._demo && !useFfmpeg && audioPref !== 'none' &&
            (this.bmwAudio.hasNative() || (this.ctx.signals && this.ctx.signals._mockBmwAudio));

        this._killActiveEncodings();
        this._stopEngines({ keepBmwConn: willUseBmwAudio });
        this._stopTimers();
        this.audioOnly = this._effectiveAudioOnly();
        this.hasVideoFrame = false;
        this.videoW = 0;
        this.videoH = 0;
        this.framesDecoded = 0;
        this.fps = 0;
        this.fpsCounter = 0;
        this.fpsAt = Date.now();
        this.startAnchorSec = startSec;
        this.positionSec = startSec;
        this.playStartedAt = Date.now();
        this.bmwAudioStartedAt = 0;
        this.bmwClockMs = null;
        this.bmwClockAt = 0;
        this.errorMsg = '';

        if (isNewPlay) {
            this.jf.reportPlaybackStart(this.item, startSec, false);
        }

        // Demo library items -> smooth simulated playback
        if (this.item._demo) {
            this.simulated = true;
            this.videoBackend = 'demo';
            this.audioBackend = 'demo';
            this._unbindVideo();
            this.state = 'playing';
            this._startTimers();
            this._emit();
            return;
        }

        this.simulated = false;

        // Prefer native FFmpeg if installed AND user didn't force BMW MediaPlayer
        if (useFfmpeg) {
            this._startFfmpegStream(myGen, startSec, quality, maxBitrate, transcode);
            return;
        }

        // Built-In MGU Engine: BMW native SOME/IP MediaPlayer audio + TinyH264 WASM H.264 video!
        this._startBuiltinMguStream(myGen, startSec, quality, maxBitrate, audioPref, isNewPlay);
    }

    _startBuiltinMguStream(myGen, startSec, quality, maxBitrate, audioPref, isNewPlay) {
        this.state = 'loading';
        this.videoBackend = this.audioOnly ? 'none' : 'wasm-h264';
        const wantBmwAudio = audioPref !== 'none' && (this.bmwAudio.hasNative() || (this.ctx.signals && this.ctx.signals._mockBmwAudio));
        this.audioBackend = wantBmwAudio ? 'bmw' : 'none';
        this._emit();

        const audioBitrate = parseInt(this.ctx.settings.get('audioBitrate'), 10) || 320000;
        const isShortMusic = !this.isVideoItem(this.item) && this.durationSec > 0 && this.durationSec <= 600;
        // For songs (<= 10 min), always fetch from 0:00 in ONE closed file (with a fast-start cap if cellular is slow)
        // and hardware-seek via setTime(startSec) when resuming from middle so BOTH Mordfin & BMW cluster align 1:1!
        // For movies/episodes, fast-start with a 16s Chunk 0 (~640 KiB @ 320k) then ~12 MiB background chunks.
        const firstChunkMs = isShortMusic ? 610000 : 16000;
        const nextChunkMs = Math.min(600000, Math.max(240000, Math.round((12 * 1024 * 1024 * 8000) / audioBitrate)));

        // 1. Start BMW native speaker audio via CommandControl (0xB020) + MediaPlayer (0xB042)
        if (wantBmwAudio) {
            const startFreshAudio = () => {
                const audioSid = this.jf.nextPlaySessionId('a');
                this.activeSessionIds.push(audioSid);
                const streamStartSec = isShortMusic ? 0 : startSec;
                const mp3Url = this.jf.audioMp3Url(this.item, streamStartSec, audioSid, {
                    audioBitrate: audioBitrate,
                    audioStreamIndex: this.audioStreamIndex,
                });
                const meta = this._clusterMeta(this.item);
                meta.coverPromise = this.jf && this.jf.fetchCoverJpeg ? this.jf.fetchCoverJpeg(this.item) : null;
                meta.firstChunkMs = firstChunkMs;
                meta.nextChunkMs = nextChunkMs;
                if (isShortMusic) {
                    if (startSec > 0.5) {
                        meta.initialSeekMs = Math.round(startSec * 1000);
                        meta.firstChunkMaxWaitMs = 4500;
                        meta.firstChunkMinMs = Math.min(600000, Math.round((startSec + 8) * 1000));
                    } else {
                        meta.firstChunkMaxWaitMs = 2800;
                        meta.firstChunkMinMs = 10000;
                    }
                }
                this.log.info('player: starting BMW MediaPlayer audio stream @ ' + Math.round(startSec) + 's (' + Math.round(audioBitrate / 1000) + ' kbps, ' + audioSid + ')');
                this.bmwAudio.playUrl(mp3Url, streamStartSec, 'mp3', meta).then(() => {
                    if (this.gen !== myGen) return;
                    this.state = 'playing';
                    this.bmwAudioStartedAt = Date.now();
                    this._emit();
                }, (e) => {
                    if (this.gen !== myGen) return;
                    const msg = 'BMW audio: ' + ((e && e.message) || e);
                    this.log.warn('player: ' + msg);
                    this.errorMsg = msg;
                    if (this.audioOnly) this.state = 'error';
                    this._emit();
                });
            };

            // Fast in-file hardware seek for Music / Audio-Only tracks (single closed file -> exact alignment);
            // for Video, always restart both audio & video streams together at StartTimeTicks so seek bar & lip-sync match 1:1!
            if (!isNewPlay && this.audioOnly && this.bmwAudio.canSeekWithinFile(startSec)) {
                this.bmwAudio.seekWithinFile(startSec).then(() => {
                    if (this.gen !== myGen) return;
                    this.state = 'playing';
                    this.bmwAudioStartedAt = Date.now();
                    this._emit();
                }, (e) => {
                    if (this.gen !== myGen) return;
                    this.log.warn('player: fast audio seek failed, restarting MP3 stream: ' + ((e && e.message) || e));
                    startFreshAudio();
                });
            } else {
                startFreshAudio();
            }
        } else if (this.audioOnly) {
            this.state = 'playing';
            this.errorMsg = 'BMW MediaPlayer only available on car head unit';
        }

        // 2. Start built-in WebAssembly H.264 video decoder -> /dev/shm/mgu-video-mordfin -> mgu-render
        if (!this.audioOnly) {
            const videoSid = this.jf.nextPlaySessionId('v');
            this.activeSessionIds.push(videoSid);
            const tsUrl = this.jf.wasmVideoTsUrl(this.item, {
                quality, maxBitrate, startSec, playSessionId: videoSid,
                subtitleStreamIndex: this.subtitleStreamIndex,
            });
            this.log.info('player: starting built-in WASM H.264 video stream (' + quality + ' @ ' + Math.round(startSec) + 's, ' + videoSid + ')');
            const wv = new WasmVideoStream(this.jf && this.jf.uplink, this.mgvf, {
                log: this.log,
                allowInsecureTls: this.cfg && this.cfg.data && this.cfg.data.allowInsecureTls !== false,
                getClockMs: () => this._streamClockMs(),
                onFirstFrame: (w, h) => {
                    if (this.gen !== myGen) return;
                    this.videoW = w;
                    this.videoH = h;
                    this._bindVideo();
                    this.hasVideoFrame = true;
                    this.state = 'playing';
                    if (!wantBmwAudio) this.playStartedAt = Date.now();
                    this.log.info('player: first WASM H.264 frame ' + w + 'x' + h + ' -> ' + this.mgvf.filePath);
                    this._emit();
                },
                onFrame: () => {
                    if (this.gen !== myGen) return;
                    this.framesDecoded++;
                    this.fpsCounter++;
                    const now = Date.now();
                    if (now - this.fpsAt >= 1000) {
                        this.fps = Math.round(this.fpsCounter * 1000 / (now - this.fpsAt));
                        this.fpsCounter = 0;
                        this.fpsAt = now;
                    }
                },
                onError: (msg) => {
                    if (this.gen !== myGen) return;
                    this.log.warn('player wasm video: ' + msg);
                    this.errorMsg = msg;
                    if (!wantBmwAudio) this.state = 'error';
                    this._emit();
                },
            });
            this.wasmVideo = wv;
            wv.start(tsUrl).catch((e) => {
                if (this.gen !== myGen) return;
                this.errorMsg = 'WASM H.264 init failed: ' + ((e && e.message) || e);
                this.log.warn('player: ' + this.errorMsg);
                if (!wantBmwAudio) this.state = 'error';
                this._emit();
            });
        } else {
            this._unbindVideo();
        }

        this._startTimers();
        this._emit();
    }

    _startFfmpegStream(myGen, startSec, quality, maxBitrate, transcode) {
        this.videoBackend = this.audioOnly ? 'none' : 'ffmpeg';
        const sid = this.jf.nextPlaySessionId('ff');
        this.activeSessionIds.push(sid);
        const url = this.jf.streamUrl(this.item, {
            audioOnly: this.audioOnly,
            quality: quality,
            maxBitrate: maxBitrate,
            transcode: transcode,
            startSec: startSec,
            playSessionId: sid,
            audioStreamIndex: this.audioStreamIndex,
            subtitleStreamIndex: this.subtitleStreamIndex,
        });
        if (!url) {
            this.state = 'error';
            this.errorMsg = 'Unable to build Jellyfin stream URL';
            this._emit();
            return;
        }

        const useBridge = !!(this.jf && this.jf.uplink && this.jf.uplink.isPresent());
        const inputPromise = useBridge ? this.bridge.start(url) : Promise.resolve(url);

        this.state = 'loading';
        this._emit();

        inputPromise.then((ffUrl) => {
            if (this.gen !== myGen) return;
            this._spawnFfmpeg(myGen, ffUrl, quality);
        }, (e) => {
            if (this.gen !== myGen) return;
            this.state = 'error';
            this.errorMsg = 'Stream bridge failed: ' + (e && e.message || e);
            this._emit();
        });
    }

    _spawnFfmpeg(myGen, url, quality) {
        const audioMode = this._chooseFfmpegAudio();
        this.audioBackend = audioMode;
        const env = Object.assign({}, process.env);
        if (this.tools.pulseServer && !env.PULSE_SERVER) env.PULSE_SERVER = this.tools.pulseServer;

        const args = [
            '-hide_banner', '-loglevel', 'warning',
            '-re',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
            '-i', url,
        ];

        let dim = null;
        if (!this.audioOnly) {
            dim = qualityDims(quality);
            this.videoW = dim.w;
            this.videoH = dim.h;
            if (!this.mgvf.open(dim.w, dim.h, dim.h >= 720 ? 1 : 0)) {
                this.state = 'error';
                this.errorMsg = 'Failed to create video buffer ' + this.mgvf.filePath;
                this._emit();
                return;
            }
            this._bindVideo();
            const vf = 'scale=' + dim.w + ':' + dim.h + ':force_original_aspect_ratio=decrease,' +
                'pad=' + dim.w + ':' + dim.h + ':(ow-iw)/2:(oh-ih)/2:black,format=yuv420p';
            args.push('-map', '0:v:0', '-vf', vf, '-pix_fmt', 'yuv420p', '-r', '30', '-f', 'rawvideo', 'pipe:1');
        } else {
            this._unbindVideo();
            args.push('-vn');
        }

        const needPipeAudio = (audioMode === 'pacat' || audioMode === 'aplay');
        if (audioMode === 'ffmpeg-pulse') {
            args.push('-map', '0:a:0?', '-ac', '2', '-ar', '48000', '-f', 'pulse', '-device', this.cfg.data.audioDevice || 'default', 'Mordfin');
        } else if (audioMode === 'ffmpeg-alsa') {
            args.push('-map', '0:a:0?', '-ac', '2', '-ar', '48000', '-f', 'alsa', this.cfg.data.audioDevice || 'default');
        } else if (needPipeAudio) {
            args.push('-map', '0:a:0?', '-ac', '2', '-ar', '48000', '-f', 's16le', this.audioOnly ? 'pipe:1' : 'pipe:3');
        } else if (this.audioOnly) {
            args.push('-f', 'null', '-');
        }

        this.log.info('player: spawning ffmpeg (' + (this.audioOnly ? 'audio-only' : (dim.w + 'x' + dim.h)) + ', audio=' + audioMode + ')');

        const stdio = this.audioOnly
            ? ['ignore', needPipeAudio ? 'pipe' : 'ignore', 'pipe']
            : ['ignore', 'pipe', 'pipe'].concat(needPipeAudio ? ['pipe'] : []);

        let ff;
        try {
            ff = spawn(this.tools.ffmpeg, args, { stdio, env });
        } catch (e) {
            this.state = 'error';
            this.errorMsg = 'ffmpeg launch failed: ' + (e && e.message || e);
            this._emit();
            return;
        }
        this.ffProc = ff;

        if (needPipeAudio) {
            const audioStream = this.audioOnly ? ff.stdout : ff.stdio[3];
            const aCmd = audioMode === 'pacat' ? this.tools.pacat : this.tools.aplay;
            const aArgs = audioMode === 'pacat'
                ? ['--raw', '--format=s16le', '--rate=48000', '--channels=2', '--client-name=Mordfin']
                : ['-f', 'S16_LE', '-r', '48000', '-c', '2', '-q'];
            try {
                const ap = spawn(aCmd, aArgs, { stdio: ['pipe', 'ignore', 'ignore'], env });
                this.audioProc = ap;
                if (audioStream && ap.stdin) {
                    audioStream.pipe(ap.stdin);
                    ap.stdin.on('error', () => {});
                }
            } catch (e) {
                this.log.warn('player: audio sink failed: ' + (e && e.message || e));
            }
        }

        if (!this.audioOnly && ff.stdout && dim) {
            const frameSize = dim.w * dim.h * 3 / 2;
            const frameBuf = Buffer.allocUnsafe(frameSize);
            let filled = 0;
            ff.stdout.on('data', (chunk) => {
                if (this.gen !== myGen) return;
                let off = 0;
                while (off < chunk.length) {
                    const take = Math.min(frameSize - filled, chunk.length - off);
                    chunk.copy(frameBuf, filled, off, off + take);
                    filled += take;
                    off += take;
                    if (filled === frameSize) {
                        this.mgvf.writeFrame(frameBuf);
                        filled = 0;
                        this.framesDecoded++;
                        this.fpsCounter++;
                        if (!this.hasVideoFrame) {
                            this.hasVideoFrame = true;
                            this.state = 'playing';
                            this.playStartedAt = Date.now();
                            this._emit();
                        }
                        const now = Date.now();
                        if (now - this.fpsAt >= 1000) {
                            this.fps = Math.round(this.fpsCounter * 1000 / (now - this.fpsAt));
                            this.fpsCounter = 0;
                            this.fpsAt = now;
                        }
                    }
                }
            });
        } else {
            this.state = 'playing';
            this.playStartedAt = Date.now();
        }

        let errTail = '';
        if (ff.stderr) {
            ff.stderr.on('data', (d) => { errTail = (errTail + String(d)).slice(-240); });
        }
        ff.on('error', (e) => {
            if (this.gen !== myGen) return;
            this.state = 'error';
            this.errorMsg = e && e.message || String(e);
            this._emit();
        });
        ff.on('close', (code) => {
            if (this.gen !== myGen) return;
            this.ffProc = null;
            if (this.state === 'playing' && code === 0) {
                this._onTrackEnded();
            } else if (this.state === 'loading' || (this.state === 'playing' && code !== 0 && code !== null)) {
                this.state = 'error';
                this.errorMsg = errTail.trim().split('\n').pop() || ('Stream exited (' + code + ')');
                this.log.warn('player: ' + this.errorMsg);
                this._emit();
            }
        });

        this._startTimers();
        this._emit();
    }

    _startTimers() {
        this._stopTimers();
        this.clockTimer = setInterval(() => {
            this._updateClock();
        }, 250);
        this.reportTimer = setInterval(() => {
            if (this.item && this.state === 'playing') {
                this.cfg.setResume(this.item.Id, this.positionSec, this.durationSec);
                this.jf.reportPlaybackProgress(this.item, this.positionSec, false);
            }
        }, 10000);
    }

    snapshot() {
        this._updateClock();
        return {
            state: this.state,
            item: this.item,
            queue: this.queue,
            queueIndex: this.queueIndex,
            audioOnly: this.audioOnly,
            drivingLocked: this.drivingLocked,
            simulated: this.simulated,
            hasVideoFrame: this.hasVideoFrame,
            videoBound: this.videoBound,
            videoW: this.videoW,
            videoH: this.videoH,
            durationSec: this.durationSec,
            positionSec: this.positionSec,
            fps: this.fps,
            videoBackend: this.videoBackend,
            audioBackend: this.audioBackend,
            audioTracks: this.audioTracks,
            subtitleTracks: this.subtitleTracks,
            audioStreamIndex: this.audioStreamIndex,
            subtitleStreamIndex: this.subtitleStreamIndex,
            errorMsg: this.errorMsg,
            tools: this.tools,
        };
    }
}

module.exports = { MordfinPlayer, MgvfWriter, WasmVideoStream, probeToolchain, extractMediaTracks, VIDEO_SLOT_ID, MGVF_MAGIC, MGVF_HEADER_BYTES };
