'use strict';
/**
 * bmw_audio.js - Native BMW MGU audio playback over SOME/IP (CommandControl + MediaPlayer).
 *
 * Uses the exact car-verified BMW iDrive 7 / MGU audio route:
 *   - org.genivi.am.commandinterface.CommandControl (0xB020, inst "1"):
 *       connect({ sourceID: 1046, sinkID: 1024 }) -> routes OAP Generic Media to car speakers
 *       disconnect({ mainConnectionID })          -> hands speakers back to radio/CarPlay
 *   - de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer (0xB042, inst "OapGenericMedia"):
 *       playFile({ path, languageCode: 7695972 }) -> decodes & plays MP3/M4A on BMW's mediaengine
 *       setTime({ newTimeElapsed })               -> hardware seek (ms >= 1)
 *       sendButtonEvent({ button: 'STOP', action: 'PRESS' }) -> stop/pause
 *       currentItemTime / playerState / playbackErrorEvent
 *
 * Downloads the Jellyfin audio stream over mgu-uplink into world-readable /tmp/mordfin-media/
 * (tmpfs RAM, mode 0755/0644) so BMW's mediaengine can read it without wearing the eMMC.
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

class BmwAudioPlayer {
    constructor(ctx, uplink, opts) {
        opts = opts || {};
        this.ctx = ctx;
        this.uplink = uplink;
        this.log = (ctx && ctx.log) || { info: () => {}, warn: () => {}, error: () => {} };
        this.signals = opts.signals || (ctx && ctx.signals);
        this.tmpDir = opts.tmpDir || mediaTmpDir();
        this.allowInsecureTls = opts.allowInsecureTls !== false;

        this.cc = null;
        this.mp = null;
        this.connId = null;
        this.initPromise = null;
        this.available = false;
        this.initError = '';

        this.gen = 0;
        this.dlReq = null;
        this.dlFd = null;
        this.dlDone = false;
        this.dlBytes = 0;
        this.currentFile = '';
        this.baseOffsetMs = 0;      // stream StartTimeTicks offset in ms
        this.elapsedMs = 0;         // current player elapsed ms within currentFile
        this.totalMs = 0;           // total duration reported by BMW MediaPlayer for currentFile
        this.pausedAtMs = 0;
        this.isPaused = false;
        this.playing = false;
        this.playReady = false;
        this.playStartedAt = 0;
        this.seekGuard = null;
        this.tickWaiter = null;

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

    hasNative() {
        return !!(this.signals && typeof this.signals.hasNative === 'function' && this.signals.hasNative());
    }

    async _buildProxy(iface, inst, fallbackKey) {
        try {
            return await this.signals.proxy(iface, inst);
        } catch (e) {
            // Fallback to built-in descriptor directly through native someip module if manifest didn't have it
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
        // Drop any lingering high-timestamp event from the previous file right after seek/switch
        if (this.elapsedMs === 0 && el > 10000 && (Date.now() - this.playStartedAt) < 2500) return;
        // Drop stale pre-seek tick right after hardware setTime()
        if (this.seekGuard) {
            if (Date.now() - this.seekGuard.at < 1500 && Math.abs(el - this.seekGuard.targetMs) > 4000) return;
            this.seekGuard = null;
        }
        if (this.tickWaiter) {
            const w = this.tickWaiter;
            this.tickWaiter = null;
            w();
        }
        this.elapsedMs = el;
        this.onTime(this.baseOffsetMs + el, tot);
    }

    _handleState(v) {
        const s = typeof v === 'string' ? v : (v && (v.playerState || v.name || String(v))) || '';
        this.onState(s);
        if (/STOPPED|IDLE/.test(s) && this.playing && !this.isPaused && this.playReady) {
            if (!this.dlDone) {
                // File was still downloading when mediaengine reached early EOF: replay seamlessly once more data arrives
                const resumeMs = this.elapsedMs;
                const myGen = this.gen;
                setTimeout(() => {
                    if (this.gen === myGen && this.playing && !this.isPaused && this.currentFile) {
                        this._replayAt(this.currentFile, resumeMs).catch(() => {});
                    }
                }, 800);
            } else if (this.elapsedMs > 2000) {
                this.playing = false;
                this.playReady = false;
                this.onEnded();
            }
        }
    }

    _handleError(v) {
        if (!this.playing || !this.playReady) return;
        const errName = (v && (v.error || v.name)) || String(v || '');
        this.log.warn('bmw_audio: playbackErrorEvent ' + errName);
        if (/ITEM_UNPLAYABLE/.test(errName) && this.playing && !this.isPaused && !this.dlDone) {
            // Retry once download finishes (or after 1.5s more buffering)
            const myGen = this.gen;
            setTimeout(() => {
                if (this.gen === myGen && this.playing && !this.isPaused && this.currentFile) {
                    this._replayAt(this.currentFile, this.elapsedMs).catch((e) => this.onError(String(e)));
                }
            }, 1500);
            return;
        }
        this.onError('BMW MediaPlayer error: ' + errName);
    }

    async _dropLeftovers() {
        if (!this.cc) return;
        try {
            const list = await (this.cc.getValue ? this.cc.getValue('listOfMainConnections', 3000) : Promise.resolve([]));
            const ours = (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === SOURCE_ID);
            for (let i = 0; i < ours.length; i++) {
                await this.signals.call(this.cc, 'disconnect', { mainConnectionID: ours[i].mainConnectionID }, 4000).catch(() => {});
            }
        } catch (e) {}
    }

    /** True when targetSec lies inside a completed local MP3 file and can seek instantly via MediaPlayer.setTime(). */
    canSeekWithinFile(targetSec) {
        if (!this.playing || this.isPaused || !this.playReady || !this.dlDone || !this.mp || !this.currentFile) return false;
        const targetMs = Math.round((targetSec || 0) * 1000);
        if (targetMs < this.baseOffsetMs + 200) return false;
        // Prefer MediaPlayer's reported total duration; fallback to conservative 160 kbps estimate (20 B/ms)
        const availMs = this.totalMs > 4000 ? this.totalMs : Math.floor((this.dlBytes / 20000) * 1000);
        if (availMs < 5000) return false;
        return targetMs <= this.baseOffsetMs + availMs - 2000;
    }

    /** Instant hardware seek inside the already-downloaded MP3 file via MediaPlayer.setTime(). */
    async seekWithinFile(targetSec) {
        if (!this.canSeekWithinFile(targetSec)) return false;
        const myGen = this.gen;
        const fileMs = Math.max(1, Math.round(targetSec * 1000 - this.baseOffsetMs));
        this.seekGuard = { targetMs: fileMs, at: Date.now() };
        const r = await this.signals.call(this.mp, 'setTime', { newTimeElapsed: fileMs }, 3000);
        if (this.gen !== myGen) return false;
        if (!r || r.EntError !== 'OK') {
            this.seekGuard = null;
            throw new Error('BMW setTime failed: ' + (r && r.EntError));
        }
        this.elapsedMs = fileMs;
        this.log.info('bmw_audio: fast in-file setTime -> ' + fileMs + ' ms');
        return true;
    }

    async _teardownPrevious(keepFile) {
        if (this.mp) {
            await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 2000).catch(() => {});
            await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
            await sleep(120);
        }
        if (this.cc) {
            const oldId = this.connId;
            this.connId = null;
            if (oldId !== null && oldId >= 0) {
                await this.signals.call(this.cc, 'disconnect', { mainConnectionID: oldId }, 3000).catch(() => {});
            }
            await this._dropLeftovers();
            await sleep(80);
        }
        this._cleanupFiles(keepFile);
    }

    async _connectAndPlayFile(filePath, myGen, teardownPromise) {
        if (teardownPromise) {
            try { await teardownPromise; } catch (e) {}
        }
        if (this.gen !== myGen) return;
        if (!(await this.init())) throw new Error(this.initError || 'BMW MediaPlayer unavailable');
        if (this.gen !== myGen) return;

        // Always establish a fresh CommandControl speaker route (BMW AudioManager drops/mutes route after STOP)
        if (this.cc.isAvailable) {
            const deadline = Date.now() + 4000;
            while (!(await this.cc.isAvailable())) {
                if (this.gen !== myGen) return;
                if (Date.now() > deadline) throw new Error('BMW CommandControl not available');
                await sleep(100);
            }
        }
        let r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
        if (this.gen !== myGen) return;
        if (r && r.amError === 'E_ALREADY_EXISTS') {
            await this._dropLeftovers();
            if (this.gen !== myGen) return;
            r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
            if (this.gen !== myGen) return;
        }
        if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) {
            throw new Error('BMW audio connect failed: ' + (r && r.amError));
        }
        this.connId = (r.mainConnectionID !== undefined && r.mainConnectionID !== null) ? r.mainConnectionID : -1;

        const p = await this.signals.call(this.mp, 'playFile', { path: filePath, languageCode: LANG_CODE }, 5000);
        if (this.gen !== myGen) return;
        this.log.info('bmw_audio: playFile(' + path.basename(filePath) + ') -> ' + JSON.stringify(p));
        if (!p || p.EntError !== 'OK') {
            throw new Error('BMW playFile failed: ' + (p && p.EntError));
        }
        this.playStartedAt = Date.now();
        this.playReady = true;

        // Watchdog: if MediaPlayer accepted playFile but stayed STOPPED/PAUSED without ticking, nudge with PLAY
        setTimeout(() => {
            if (this.gen === myGen && this.playing && !this.isPaused && this.elapsedMs === 0 && this.mp) {
                this.log.info('bmw_audio: nudging MediaPlayer with PLAY button');
                this.signals.call(this.mp, 'sendButtonEvent', { button: 'PLAY', action: 'PRESS' }, 2000).catch(() => {});
                this.signals.call(this.mp, 'sendButtonEvent', { button: 'PLAY', action: 'RELEASE' }, 1500).catch(() => {});
            }
        }, 1200);
    }

    async _replayAt(filePath, targetMs) {
        if (!this.mp) return;
        const myGen = this.gen;
        if (this.cc) {
            const oldId = this.connId;
            this.connId = null;
            if (oldId !== null && oldId >= 0) {
                await this.signals.call(this.cc, 'disconnect', { mainConnectionID: oldId }, 3000).catch(() => {});
            }
            await this._dropLeftovers();
            let r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
            if (this.gen !== myGen) return;
            if (r && r.amError === 'E_ALREADY_EXISTS') {
                await this._dropLeftovers();
                r = await this.signals.call(this.cc, 'connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
            }
            if (r && (r.amError === 'E_OK' || r.amError === 'E_ALREADY_EXISTS')) {
                this.connId = (r.mainConnectionID !== undefined && r.mainConnectionID !== null) ? r.mainConnectionID : -1;
            }
        }
        const p = await this.signals.call(this.mp, 'playFile', { path: filePath, languageCode: LANG_CODE }, 5000);
        if (this.gen !== myGen) return;
        if (!p || p.EntError !== 'OK') throw new Error('BMW replay playFile failed: ' + (p && p.EntError));
        this.playStartedAt = Date.now();
        this.playReady = true;
        if (targetMs > 500) {
            await new Promise((res) => {
                this.tickWaiter = res;
                setTimeout(() => { if (this.tickWaiter === res) { this.tickWaiter = null; res(); } }, 2500);
            });
            if (this.gen !== myGen) return;
            await this.signals.call(this.mp, 'setTime', { newTimeElapsed: Math.max(1, Math.round(targetMs)) }, 3000).catch(() => {});
        }
    }

    /**
     * Download Jellyfin audio URL into /tmp/mordfin-media/ and play via BMW MediaPlayer.
     * Starts playback as soon as ~256 KiB is buffered (or download finishes).
     */
    async playUrl(audioUrl, startOffsetSec, ext) {
        const myGen = ++this.gen;
        const wasActive = !!(this.playing || this.isPaused || this.connId !== null);
        this.playReady = false;
        this.seekGuard = null;
        this._abortDownload();
        this._ensureTmpDir();

        this.baseOffsetMs = Math.max(0, Math.round((startOffsetSec || 0) * 1000));
        this.elapsedMs = 0;
        this.totalMs = 0;
        this.pausedAtMs = 0;
        this.isPaused = false;
        this.playing = true;
        this.dlDone = false;
        this.dlBytes = 0;

        const file = path.join(this.tmpDir, 'mordfin_' + process.pid + '_' + myGen + '.' + (ext || 'mp3'));
        this.currentFile = file;

        // Cleanly tear down previous MediaPlayer + AudioManager session in parallel with buffering the new MP3,
        // deleting old temp files ONLY AFTER BMW mediaengine finishes STOP + disconnect!
        const teardownPrev = wasActive
            ? this._teardownPrevious(file)
            : Promise.resolve().then(() => this._cleanupFiles(file));

        const ok = await this.init();
        if (this.gen !== myGen) return;
        if (!ok) throw new Error(this.initError || 'BMW MediaPlayer unavailable');

        let fd;
        try {
            fd = fs.openSync(file, 'w', 0o644);
            try { fs.fchmodSync(fd, 0o644); } catch (e) {}
            this.dlFd = fd;
        } catch (e) {
            throw new Error('Cannot open audio temp file: ' + (e && e.message || e));
        }

        return new Promise((resolve, reject) => {
            let started = false;
            const kickPlay = () => {
                if (started || this.gen !== myGen) return;
                started = true;
                this._connectAndPlayFile(file, myGen, teardownPrev).then(() => resolve(), (err) => {
                    if (this.gen === myGen) { this.playing = false; this.playReady = false; reject(err); }
                });
            };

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
                    headers: { 'User-Agent': 'Mordfin/1.2.0 (BMW MGU)' },
                    timeout: 20000,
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
                    res.on('data', (chunk) => {
                        if (this.gen !== myGen || this.dlFd === null) return;
                        try {
                            fs.writeSync(this.dlFd, chunk, 0, chunk.length);
                            this.dlBytes += chunk.length;
                        } catch (e) {
                            this.log.warn('bmw_audio write: ' + e);
                        }
                        // Start BMW MediaPlayer once ~256 KiB is on tmpfs (~16s of 128k MP3)
                        if (!started && this.dlBytes >= 262144) {
                            kickPlay();
                        }
                    });
                    res.on('end', () => {
                        if (this.gen !== myGen) return;
                        this.dlDone = true;
                        this._closeFd();
                        if (!started) {
                            if (this.dlBytes > 0) kickPlay();
                            else reject(new Error('Empty audio stream'));
                        }
                    });
                    res.on('error', (e) => {
                        if (this.gen !== myGen) return;
                        this._closeFd();
                        if (!started) reject(e);
                    });
                });
                this.dlReq = req;
                req.on('error', (e) => {
                    if (this.gen !== myGen) return;
                    this._closeFd();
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
        this.pausedAtMs = this.elapsedMs;
        if (this.mp) {
            // BMW MediaPlayer ignores PAUSE; STOP actually pauses it cleanly
            await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 3000).catch(() => {});
            await this.signals.call(this.mp, 'sendButtonEvent', { button: 'STOP', action: 'RELEASE' }, 1500).catch(() => {});
        }
    }

    async resume() {
        if (!this.isPaused || !this.currentFile) return;
        this.isPaused = false;
        this.playing = true;
        await this._replayAt(this.currentFile, this.pausedAtMs);
    }

    async seekRelativeMs(fileMs) {
        if (!this.mp || !this.playing) return;
        await this.signals.call(this.mp, 'setTime', { newTimeElapsed: Math.max(1, Math.round(fileMs)) }, 3000).catch(() => {});
    }

    async stop() {
        const myGen = ++this.gen;
        this.playReady = false;
        this.seekGuard = null;
        this.playing = false;
        this.isPaused = false;
        this._abortDownload();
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
    }

    _closeFd() {
        if (this.dlFd !== null) {
            try { fs.closeSync(this.dlFd); } catch (e) {}
            this.dlFd = null;
        }
    }

    _abortDownload() {
        if (this.dlReq) {
            try { this.dlReq.abort(); } catch (e) {}
            this.dlReq = null;
        }
        this._closeFd();
    }

    _cleanupFiles(keepFile) {
        const keepBase = keepFile ? path.basename(keepFile) : '';
        try {
            if (!fs.existsSync(this.tmpDir)) return;
            fs.readdirSync(this.tmpDir).forEach((f) => {
                if (f.indexOf('mordfin_' + process.pid + '_') === 0 && f !== keepBase) {
                    try { fs.unlinkSync(path.join(this.tmpDir, f)); } catch (e) {}
                }
            });
        } catch (e) {}
        if (!keepFile) this.currentFile = '';
    }
}

module.exports = { BmwAudioPlayer, SOURCE_ID, SINK_ID, LANG_CODE, CC_IFACE, MP_IFACE };
