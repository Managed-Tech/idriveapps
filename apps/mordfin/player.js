'use strict';
/**
 * player.js - Mordfin media playback engine for BMW MGU (Node 8.7+).
 *
 * Video path:
 *   FFmpeg decodes Jellyfin H.264 stream -> raw I420 frames on stdout ->
 *   triple-buffered MGVF v1 shared-memory file (/dev/shm/mgu-video-mordfin) ->
 *   mgu-render hardware GLES2 YUV->RGB shader (OP_VIDEO / MI_VIDEO).
 *
 * Audio path:
 *   Auto-detects PulseAudio (ffmpeg pulse muxer or pacat), ALSA (ffmpeg alsa or aplay),
 *   with automatic audio-only mode for Music items and Parked-Only driving mode!
 *
 * Graceful fallback:
 *   In Demo mode or when FFmpeg is not present on the host (e.g. PC emulator), runs
 *   an accurate simulated playback clock so all transport controls, seek, queue, and
 *   driving-safety transitions can be tested end-to-end.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { ticksToSec } = require('./jellyfin');
const { StreamBridge } = require('./uplink');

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
            // Preallocate full triple-buffer so renderer never sees a short file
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

function whichExe(candidates) {
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!c) continue;
        if (c.indexOf('/') >= 0 || c.indexOf('\\') >= 0) {
            try {
                if (fs.existsSync(c)) return c;
            } catch (e) {}
            continue;
        }
        try {
            const r = spawnSync(c, ['-version'], { timeout: 1500, stdio: 'ignore' });
            if (r && !r.error && (r.status === 0 || r.status === 1)) return c;
        } catch (e) {}
    }
    return '';
}

function probeToolchain(customFfmpeg) {
    const info = {
        ffmpeg: '',
        ffmpegPulse: false,
        ffmpegAlsa: false,
        pacat: '',
        aplay: '',
        pulseServer: process.env.PULSE_SERVER || '',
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
    if (q === '480p') return { w: 854, h: 480 };
    if (q === '1080p') return { w: 1280, h: 720 }; // capped to MGU 1920x720 display height for crisp 60fps
    return { w: 1024, h: 576 };                   // sweet spot for Intel Apollo Lake + 16:9 inside 720p HMI
}

class MordfinPlayer {
    constructor(ctx, cfg, jf) {
        this.ctx = ctx;
        this.cfg = cfg;
        this.jf = jf;
        this.log = ctx.log;
        this.mgvf = new MgvfWriter(videoShmPath(), ctx.log);
        this.tools = probeToolchain(cfg.data.ffmpegPath);

        this.state = 'idle';            // 'idle' | 'loading' | 'playing' | 'paused' | 'error'
        this.item = null;
        this.queue = [];
        this.queueIndex = -1;
        this.audioOnly = false;
        this.userAudioOnly = false;     // user explicitly toggled audio-only
        this.drivingLocked = false;     // parkedOnly && moving forced audio-only
        this.simulated = false;
        this.videoBound = false;
        this.hasVideoFrame = false;

        this.durationSec = 0;
        this.positionSec = 0;
        this.startAnchorSec = 0;
        this.playStartedAt = 0;
        this.framesDecoded = 0;
        this.fps = 0;
        this.fpsCounter = 0;
        this.fpsAt = Date.now();
        this.errorMsg = '';
        this.audioBackend = 'none';

        this.ffProc = null;
        this.audioProc = null;
        this.bridge = new StreamBridge(jf && jf.uplink, cfg && cfg.data && cfg.data.allowInsecureTls !== false, ctx.log);
        this.clockTimer = null;
        this.reportTimer = null;
        this.gen = 0;
        this.listeners = [];

        this.log.info('player: toolchain ' + JSON.stringify({
            ffmpeg: this.tools.ffmpeg || 'none',
            pulse: this.tools.ffmpegPulse || !!this.tools.pacat,
            alsa: this.tools.ffmpegAlsa || !!this.tools.aplay,
        }));

        process.on('exit', () => {
            this._killProcs();
            this.bridge.stop();
            this.mgvf.unlink();
        });
    }

    onChange(fn) { this.listeners.push(fn); }
    _emit() { this.listeners.forEach((fn) => { try { fn(this); } catch (e) {} }); }

    isVideoItem(item) {
        if (!item) return false;
        return item.Type !== 'Audio' && item.MediaType !== 'Audio';
    }

    /** Play an item (optionally with a queue array and index, and startSec). */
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
        this._startStream(startSec, true);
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
            const wasPaused = this.state === 'paused';
            this._startStream(this.positionSec, false);
            if (wasPaused) this.pause();
        } else {
            this._emit();
        }
    }

    toggleAudioOnly() {
        if (!this.item || !this.isVideoItem(this.item)) return;
        if (this.drivingLocked && this.audioOnly) return; // cannot enable video while moving
        this.userAudioOnly = !this.userAudioOnly;
        if (this.state === 'playing' || this.state === 'loading') {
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
        this._killProcs();
        this._stopTimers();
        this.state = 'paused';
        this.cfg.setResume(this.item.Id, this.positionSec, this.durationSec);
        this.jf.reportPlaybackProgress(this.item, this.positionSec, true);
        this._emit();
    }

    resume() {
        if (!this.item || this.state === 'playing') return;
        this._startStream(this.positionSec, false);
    }

    seekBy(deltaSec) {
        if (!this.item) return;
        const target = Math.max(0, Math.min(this.durationSec > 0 ? this.durationSec - 1 : 999999, this.positionSec + deltaSec));
        this.seekTo(target);
    }

    seekTo(sec) {
        if (!this.item) return;
        const target = Math.max(0, Math.min(this.durationSec > 0 ? this.durationSec - 1 : 999999, sec));
        this.positionSec = target;
        if (this.state === 'paused') {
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
        this._killProcs();
        this._stopTimers();
        this._unbindVideo();
        this.state = 'idle';
        this.hasVideoFrame = false;
        this.simulated = false;
        this.fps = 0;
        this._emit();
    }

    _saveAndReportStop() {
        if (!this.item) return;
        this._updateClock();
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

    _killProcs() {
        this.bridge.stop();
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

    _updateClock() {
        if (this.state === 'playing' && this.playStartedAt > 0) {
            const elapsed = (Date.now() - this.playStartedAt) / 1000;
            this.positionSec = this.startAnchorSec + Math.max(0, elapsed);
            if (this.durationSec > 0 && this.positionSec >= this.durationSec) {
                this.positionSec = this.durationSec;
                this._onTrackEnded();
            }
        }
    }

    _onTrackEnded() {
        this._saveAndReportStop();
        if (!this.next()) {
            this._killProcs();
            this._stopTimers();
            this._unbindVideo();
            this.state = 'paused';
            this.positionSec = 0;
            this._emit();
        }
    }

    _chooseAudioBackend() {
        const pref = this.ctx.settings.get('audioOutput') || 'auto';
        if (pref === 'none') return 'none';
        if (pref === 'pulse') {
            if (this.tools.ffmpegPulse) return 'ffmpeg-pulse';
            if (this.tools.pacat) return 'pacat';
            return 'none';
        }
        if (pref === 'alsa') {
            if (this.tools.ffmpegAlsa) return 'ffmpeg-alsa';
            if (this.tools.aplay) return 'aplay';
            return 'none';
        }
        // auto: prefer PulseAudio on MGU, then ALSA
        if (this.tools.ffmpegPulse && (this.tools.pulseServer || process.platform === 'linux')) return 'ffmpeg-pulse';
        if (this.tools.pacat) return 'pacat';
        if (this.tools.ffmpegAlsa) return 'ffmpeg-alsa';
        if (this.tools.aplay) return 'aplay';
        return 'none';
    }

    _startStream(startSec, isNewPlay) {
        const myGen = ++this.gen;
        this._killProcs();
        this._stopTimers();
        this.audioOnly = this._effectiveAudioOnly();
        this.hasVideoFrame = false;
        this.framesDecoded = 0;
        this.fps = 0;
        this.fpsCounter = 0;
        this.fpsAt = Date.now();
        this.startAnchorSec = startSec;
        this.positionSec = startSec;
        this.playStartedAt = Date.now();
        this.errorMsg = '';

        if (isNewPlay) {
            this.jf.reportPlaybackStart(this.item, startSec, false);
        }

        // Demo items or hosts without ffmpeg -> smooth simulated playback
        if (this.item._demo || !this.tools.ffmpeg) {
            this.simulated = true;
            this.audioBackend = this.item._demo ? 'demo' : 'no-ffmpeg';
            this._unbindVideo();
            this.state = 'playing';
            if (!this.item._demo && !this.tools.ffmpeg) {
                this.errorMsg = 'ffmpeg not found on unit (install ffmpeg for real decode)';
                this.log.warn('player: ' + this.errorMsg);
            }
            this._startTimers();
            this._emit();
            return;
        }

        this.simulated = false;
        const quality = this.ctx.settings.get('videoQuality') || '720p';
        const maxBitrate = this.ctx.settings.get('maxBitrate') || '4000000';
        const transcode = this.ctx.settings.get('transcode') || 'auto';
        const url = this.jf.streamUrl(this.item, {
            audioOnly: this.audioOnly,
            quality: quality,
            maxBitrate: maxBitrate,
            transcode: transcode,
            startSec: startSec,
        });
        if (!url) {
            this.state = 'error';
            this.errorMsg = 'Unable to build Jellyfin stream URL';
            this._emit();
            return;
        }

        // When mgu-uplink is active (or HTTPS stream), proxy through our local 127.0.0.1 StreamBridge
        // so FFmpeg never depends on offline /etc/resolv.conf or FFmpeg TLS/SNI support.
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
        const audioMode = this._chooseAudioBackend();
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
            if (!this.mgvf.open(dim.w, dim.h, dim.h >= 720 ? 1 : 0)) {
                this.state = 'error';
                this.errorMsg = 'Failed to create video buffer ' + this.mgvf.filePath;
                this._emit();
                return;
            }
            this._bindVideo();
            // Scale preserving aspect ratio & pad to exact even WxH in I420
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
            // Audio-only with no audio backend available: null sink so playback clock still runs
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

        // Video frame reader (exact frameBytes chunks -> MGVF triple buffer)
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
            ff.stderr.on('data', (d) => {
                errTail = (errTail + String(d)).slice(-240);
            });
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
            durationSec: this.durationSec,
            positionSec: this.positionSec,
            fps: this.fps,
            audioBackend: this.audioBackend,
            errorMsg: this.errorMsg,
            tools: this.tools,
        };
    }
}

module.exports = { MordfinPlayer, MgvfWriter, probeToolchain, VIDEO_SLOT_ID, MGVF_MAGIC, MGVF_HEADER_BYTES };
