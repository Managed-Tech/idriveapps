'use strict';
/**
 * jellyfin.js - Zero-dependency Jellyfin REST API client for BMW MGU (Node 8.7+).
 *
 * Supports:
 *   - Public server ping (/System/Info/Public)
 *   - Username/Password auth (/Users/AuthenticateByName)
 *   - Quick Connect (/QuickConnect/Enabled, /Initiate, /Connect, /Users/AuthenticateWithQuickConnect)
 *   - Library views, Continue Watching (Resume), Next Up, Latest, Items, Seasons, Episodes, Search
 *   - Favorites toggle
 *   - PlaybackInfo + Progressive H.264/AAC & Audio Stream URL builder
 *   - Watch progress reporting (/Sessions/Playing, /Progress, /Stopped)
 *   - Artwork PNG URLs
 */
const http = require('http');
const https = require('https');
const urlMod = require('url');
const querystring = require('querystring');
const { normalizeServerUrl } = require('./config');
const { MguUplink } = require('./uplink');

const CLIENT_NAME = 'Mordfin';
const CLIENT_VERSION = '1.0.0';
const DEVICE_NAME = 'BMW MGU';
const TICKS_PER_SEC = 10000000;

function escHeader(s) {
    return String(s || '').replace(/"/g, '');
}

class JellyfinClient {
    constructor(cfg, log, uplink) {
        this.cfg = cfg;
        this.log = log || { info: () => {}, warn: () => {}, error: () => {} };
        this.uplink = uplink || new MguUplink(cfg && cfg.dataDir, this.log);
        this.playSessionId = '';
    }

    authHeader(tokenOverride) {
        const d = this.cfg.data;
        const tok = tokenOverride !== undefined ? tokenOverride : d.accessToken;
        let h = 'MediaBrowser Client="' + escHeader(CLIENT_NAME) + '", ' +
            'Device="' + escHeader(DEVICE_NAME) + '", ' +
            'DeviceId="' + escHeader(d.deviceId) + '", ' +
            'Version="' + escHeader(CLIENT_VERSION) + '"';
        if (tok) h += ', Token="' + escHeader(tok) + '"';
        return h;
    }

    request(method, endpoint, opts) {
        opts = opts || {};
        const base = normalizeServerUrl(opts.serverUrl || this.cfg.data.serverUrl);
        if (!base) return Promise.reject(new Error('No Jellyfin server URL configured'));
        let fullUrl = base + (endpoint.charAt(0) === '/' ? endpoint : '/' + endpoint);
        if (opts.query) {
            const q = {};
            Object.keys(opts.query).forEach((k) => {
                if (opts.query[k] !== undefined && opts.query[k] !== null && opts.query[k] !== '') {
                    q[k] = opts.query[k];
                }
            });
            const qs = querystring.stringify(q);
            if (qs) fullUrl += (fullUrl.indexOf('?') >= 0 ? '&' : '?') + qs;
        }
        return this._rawRequest(method, fullUrl, opts, 0);
    }

    _rawRequest(method, fullUrl, opts, redirects) {
        return new Promise((resolve, reject) => {
            let parsed;
            try { parsed = urlMod.parse(fullUrl); } catch (e) { return reject(e); }
            const isHttps = parsed.protocol === 'https:';
            const mod = isHttps ? https : http;
            const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : null;
            const headers = Object.assign({
                'Accept': opts.binary ? '*/*' : 'application/json',
                'Authorization': this.authHeader(opts.token),
                'X-Emby-Authorization': this.authHeader(opts.token),
                'User-Agent': CLIENT_NAME + '/' + CLIENT_VERSION + ' (BMW MGU)',
            }, opts.headers || {});
            if (bodyStr !== null) {
                headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = Buffer.byteLength(bodyStr);
            }
            const reqOpts = {
                hostname: parsed.hostname,
                port: parsed.port || (isHttps ? 443 : 80),
                path: parsed.path || '/',
                method: method,
                headers: headers,
                timeout: opts.timeout || 12000,
            };
            if (isHttps && this.cfg.data.allowInsecureTls !== false) {
                reqOpts.rejectUnauthorized = false;
            }
            if (this.uplink) {
                this.uplink.applyToRequest(reqOpts, parsed.hostname, isHttps);
            }

            let settled = false;
            const done = (err, val) => {
                if (settled) return;
                settled = true;
                if (err) reject(err); else resolve(val);
            };

            const req = mod.request(reqOpts, (res) => {
                const status = res.statusCode || 0;
                if ((status === 301 || status === 302 || status === 307 || status === 308) && res.headers.location && redirects < 3) {
                    res.resume();
                    const nextUrl = urlMod.resolve(fullUrl, res.headers.location);
                    this._rawRequest(method, nextUrl, opts, redirects + 1).then((v) => done(null, v), (e) => done(e));
                    return;
                }
                const chunks = [];
                let total = 0;
                const maxBytes = opts.maxBytes || (8 * 1024 * 1024);
                res.on('data', (chunk) => {
                    total += chunk.length;
                    if (total > maxBytes) {
                        req.abort();
                        done(new Error('Response too large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    const buf = Buffer.concat(chunks, total);
                    if (status < 200 || status >= 300) {
                        let detail = '';
                        try { detail = buf.toString('utf8').slice(0, 160); } catch (e) {}
                        const err = new Error('HTTP ' + status + (detail ? ': ' + detail : ''));
                        err.statusCode = status;
                        return done(err);
                    }
                    if (opts.binary) return done(null, { status, headers: res.headers, buffer: buf });
                    if (!buf.length) return done(null, null);
                    try {
                        return done(null, JSON.parse(buf.toString('utf8')));
                    } catch (e) {
                        return done(null, buf.toString('utf8'));
                    }
                });
            });

            req.on('timeout', () => {
                req.abort();
                done(new Error('Request timed out'));
            });
            req.on('error', (e) => done(e));
            if (bodyStr !== null) req.write(bodyStr);
            req.end();
        });
    }

    /* ---------------- Server & Authentication ---------------- */

    async ping(serverUrl) {
        return this.request('GET', '/System/Info/Public', { serverUrl, token: '', timeout: 8000 });
    }

    async authenticateByName(serverUrl, username, password) {
        const clean = normalizeServerUrl(serverUrl || this.cfg.data.serverUrl);
        let info = null;
        try { info = await this.ping(clean); } catch (e) { /* proceed anyway */ }
        const res = await this.request('POST', '/Users/AuthenticateByName', {
            serverUrl: clean,
            token: '',
            body: { Username: String(username || ''), Pw: String(password || '') },
            timeout: 12000,
        });
        if (!res || !res.AccessToken || !res.User || !res.User.Id) {
            throw new Error('Unexpected login response from Jellyfin');
        }
        this.cfg.setSession(clean, res, info);
        this.log.info('jellyfin: signed in as ' + res.User.Name + ' on ' + (info && info.ServerName || clean));
        return res;
    }

    async quickConnectEnabled(serverUrl) {
        try {
            const v = await this.request('GET', '/QuickConnect/Enabled', { serverUrl, token: '', timeout: 6000 });
            return v === true || v === 'true';
        } catch (e) {
            return false;
        }
    }

    async quickConnectInitiate(serverUrl) {
        const res = await this.request('POST', '/QuickConnect/Initiate', { serverUrl, token: '', timeout: 8000 });
        if (!res || !res.Secret || !res.Code) throw new Error('Quick Connect unavailable on server');
        return { secret: res.Secret, code: String(res.Code) };
    }

    async quickConnectCheck(serverUrl, secret) {
        const clean = normalizeServerUrl(serverUrl || this.cfg.data.serverUrl);
        const st = await this.request('GET', '/QuickConnect/Connect', {
            serverUrl: clean,
            token: '',
            query: { secret: secret },
            timeout: 8000,
        });
        if (!st || !st.Authenticated) return { authenticated: false };
        let info = null;
        try { info = await this.ping(clean); } catch (e) {}
        const auth = await this.request('POST', '/Users/AuthenticateWithQuickConnect', {
            serverUrl: clean,
            token: '',
            body: { Secret: secret },
            timeout: 12000,
        });
        if (!auth || !auth.AccessToken || !auth.User || !auth.User.Id) {
            throw new Error('Quick Connect authorization failed');
        }
        this.cfg.setSession(clean, auth, info);
        this.log.info('jellyfin: Quick Connect signed in as ' + auth.User.Name);
        return { authenticated: true, auth: auth, info: info };
    }

    /* ---------------- Browsing ---------------- */

    _uid() {
        const id = this.cfg.data.userId;
        if (!id) throw new Error('Not signed in');
        return encodeURIComponent(id);
    }

    async getViews() {
        const res = await this.request('GET', '/Users/' + this._uid() + '/Views');
        return (res && res.Items) || [];
    }

    async getResume(limit) {
        const res = await this.request('GET', '/Users/' + this._uid() + '/Items/Resume', {
            query: {
                Limit: limit || 12,
                Recursive: true,
                Fields: 'Overview,Genres,RunTimeTicks,PrimaryImageAspectRatio,MediaSources,SeriesName,AlbumArtist,Album',
                MediaTypes: 'Video,Audio',
                EnableImageTypes: 'Primary,Backdrop,Thumb',
            },
        });
        return (res && res.Items) || [];
    }

    async getNextUp(limit) {
        const res = await this.request('GET', '/Shows/NextUp', {
            query: {
                UserId: this.cfg.data.userId,
                Limit: limit || 12,
                Fields: 'Overview,RunTimeTicks,PrimaryImageAspectRatio,MediaSources,SeriesName',
                EnableImageTypes: 'Primary,Thumb,Backdrop',
            },
        });
        return (res && res.Items) || [];
    }

    async getLatest(parentId, limit) {
        const res = await this.request('GET', '/Users/' + this._uid() + '/Items/Latest', {
            query: {
                ParentId: parentId || undefined,
                Limit: limit || 16,
                Fields: 'Overview,Genres,RunTimeTicks,PrimaryImageAspectRatio,AlbumArtist,Album,ProductionYear',
                EnableImageTypes: 'Primary,Backdrop,Thumb',
            },
        });
        return Array.isArray(res) ? res : ((res && res.Items) || []);
    }

    async getItems(opts) {
        opts = opts || {};
        const query = {
            ParentId: opts.parentId,
            IncludeItemTypes: opts.includeItemTypes,
            Recursive: opts.recursive !== undefined ? String(!!opts.recursive) : undefined,
            SearchTerm: opts.searchTerm,
            SortBy: opts.sortBy || 'SortName',
            SortOrder: opts.sortOrder || 'Ascending',
            StartIndex: opts.startIndex || 0,
            Limit: opts.limit || 60,
            Filters: opts.filters,
            Fields: 'Overview,Genres,RunTimeTicks,PrimaryImageAspectRatio,MediaSources,ProductionYear,CommunityRating,OfficialRating,AlbumArtist,Artists,Album,IndexNumber,ParentIndexNumber,SeriesName,ChildCount',
            EnableImageTypes: 'Primary,Backdrop,Thumb',
        };
        const res = await this.request('GET', '/Users/' + this._uid() + '/Items', { query });
        return {
            items: (res && res.Items) || [],
            total: (res && res.TotalRecordCount) || 0,
        };
    }

    async getSeasons(seriesId) {
        const res = await this.request('GET', '/Shows/' + encodeURIComponent(seriesId) + '/Seasons', {
            query: {
                UserId: this.cfg.data.userId,
                Fields: 'Overview,PrimaryImageAspectRatio,ChildCount',
            },
        });
        return (res && res.Items) || [];
    }

    async getEpisodes(seriesId, seasonId) {
        const res = await this.request('GET', '/Shows/' + encodeURIComponent(seriesId) + '/Episodes', {
            query: {
                UserId: this.cfg.data.userId,
                SeasonId: seasonId || undefined,
                Fields: 'Overview,RunTimeTicks,PrimaryImageAspectRatio,MediaSources,IndexNumber,ParentIndexNumber',
            },
        });
        return (res && res.Items) || [];
    }

    async getItem(itemId) {
        return this.request('GET', '/Users/' + this._uid() + '/Items/' + encodeURIComponent(itemId));
    }

    async search(term, limit) {
        return this.getItems({
            searchTerm: term,
            recursive: true,
            includeItemTypes: 'Movie,Series,Episode,MusicAlbum,Audio,MusicArtist',
            limit: limit || 30,
            sortBy: 'SortName',
        });
    }

    async toggleFavorite(itemId, isFavorite) {
        const method = isFavorite ? 'POST' : 'DELETE';
        return this.request(method, '/Users/' + this._uid() + '/FavoriteItems/' + encodeURIComponent(itemId));
    }

    /* ---------------- Streaming & Playback Reporting ---------------- */

    async getPlaybackInfo(itemId) {
        try {
            return await this.request('POST', '/Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', {
                query: { UserId: this.cfg.data.userId },
                body: { UserId: this.cfg.data.userId, EnableDirectPlay: true, EnableDirectStream: true, EnableTranscoding: true },
                timeout: 8000,
            });
        } catch (e) {
            return null;
        }
    }

    /** Generate a unique PlaySessionId so Jellyfin creates a fresh transcode job instead of reusing a cached 0:00 file. */
    nextPlaySessionId(tag) {
        this._sessionSeq = (this._sessionSeq || 0) + 1;
        return 'mordfin-' + Date.now().toString(36) + '-' + this._sessionSeq + (tag ? ('-' + tag) : '');
    }

    _mediaSourceId(item) {
        if (!item) return undefined;
        if (Array.isArray(item.MediaSources) && item.MediaSources.length && item.MediaSources[0] && item.MediaSources[0].Id) {
            return item.MediaSources[0].Id;
        }
        return item.Id || undefined;
    }

    /** Tell Jellyfin to stop & clean up a previous transcode job (called on seek / stop). */
    stopActiveEncodings(playSessionId) {
        if (!this.cfg.isAuthenticated() || !playSessionId) return Promise.resolve();
        return this.request('DELETE', '/Videos/ActiveEncodings', {
            query: {
                deviceId: this.cfg.data.deviceId,
                playSessionId: playSessionId,
            },
            timeout: 4000,
        }).catch(() => {});
    }

    /**
     * Build a stream URL tuned for BMW MGU Apollo Lake hardware.
     * opts: { audioOnly, quality ('480p'|'720p'|'1080p'), maxBitrate, transcode ('auto'|'always'|'direct'), startSec, playSessionId }
     */
    streamUrl(item, opts) {
        opts = opts || {};
        const base = normalizeServerUrl(this.cfg.data.serverUrl);
        const tok = this.cfg.data.accessToken;
        if (!base || !item || !item.Id) return '';
        const id = encodeURIComponent(item.Id);
        const isAudio = opts.audioOnly || item.Type === 'Audio' || item.MediaType === 'Audio';
        const startTicks = opts.startSec >= 0.5 ? Math.floor(opts.startSec * TICKS_PER_SEC) : 0;
        const psid = opts.playSessionId || this.nextPlaySessionId('s');
        const msid = this._mediaSourceId(item);

        if (isAudio) {
            // Audio stream (works for both Music tracks and Video in Audio-Only Driving Mode!)
            if (item.Type === 'Audio' || item.MediaType === 'Audio') {
                const q = {
                    UserId: this.cfg.data.userId,
                    DeviceId: this.cfg.data.deviceId,
                    PlaySessionId: psid,
                    MediaSourceId: msid,
                    Container: 'mp3,aac,m4a,flac,ogg,wav',
                    TranscodingContainer: 'mp3',
                    TranscodingProtocol: 'http',
                    AudioCodec: 'mp3',
                    MaxStreamingBitrate: 320000,
                    StartTimeTicks: startTicks || undefined,
                    api_key: tok,
                };
                return base + '/Audio/' + id + '/universal?' + querystring.stringify(cleanQuery(q));
            }
            // Audio track extracted from a video item (for Audio-Only Driving Mode!)
            const aq = {
                Static: 'false',
                Context: 'Streaming',
                MediaSourceId: msid,
                PlaySessionId: psid,
                AudioCodec: 'aac',
                AudioBitRate: 192000,
                AudioChannels: 2,
                AudioSampleRate: 48000,
                StartTimeTicks: startTicks || undefined,
                DeviceId: this.cfg.data.deviceId,
                api_key: tok,
            };
            return base + '/Audio/' + id + '/stream.aac?' + querystring.stringify(cleanQuery(aq));
        }

        const direct = opts.transcode === 'direct';
        if (direct) {
            return base + '/Videos/' + id + '/stream?Static=true&DeviceId=' + encodeURIComponent(this.cfg.data.deviceId) + '&api_key=' + encodeURIComponent(tok);
        }

        // Progressive H.264/AAC transcoded stream sized to the MGU display (fast software/VAAPI decode on Apollo Lake)
        const dim = opts.quality === '480p' ? { w: 854, h: 480 }
            : opts.quality === '1080p' ? { w: 1920, h: 1080 }
            : { w: 1280, h: 720 };
        const bitrate = parseInt(opts.maxBitrate, 10) || 4000000;
        const vq = {
            Static: 'false',
            Context: 'Streaming',
            MediaSourceId: msid,
            PlaySessionId: psid,
            VideoCodec: 'h264',
            AudioCodec: 'aac',
            MaxWidth: dim.w,
            MaxHeight: dim.h,
            VideoBitRate: bitrate,
            AudioBitRate: 192000,
            AudioChannels: 2,
            AudioSampleRate: 48000,
            AudioStreamIndex: opts.audioStreamIndex != null ? opts.audioStreamIndex : undefined,
            SubtitleStreamIndex: opts.subtitleStreamIndex != null ? opts.subtitleStreamIndex : undefined,
            SubtitleMethod: opts.subtitleStreamIndex != null ? 'Encode' : undefined,
            CopyTimestamps: 'false',
            StartTimeTicks: startTicks || undefined,
            DeviceId: this.cfg.data.deviceId,
            api_key: tok,
        };
        return base + '/Videos/' + id + '/stream.mp4?' + querystring.stringify(cleanQuery(vq));
    }

    /** Universal CBR MP3 audio stream URL for BMW native MediaPlayer (works for Music, Movies, and Episodes). */
    audioMp3Url(item, startSec, playSessionId, opts) {
        opts = opts || {};
        const base = normalizeServerUrl(this.cfg.data.serverUrl);
        const tok = this.cfg.data.accessToken;
        if (!base || !item || !item.Id) return '';
        const id = encodeURIComponent(item.Id);
        const startTicks = startSec >= 0.5 ? Math.floor(startSec * TICKS_PER_SEC) : 0;
        const psid = playSessionId || this.nextPlaySessionId('a');
        const bitrate = parseInt(opts.audioBitrate, 10) || 320000;
        const aq = {
            Static: 'false',
            Context: 'Streaming',
            MediaSourceId: this._mediaSourceId(item),
            PlaySessionId: psid,
            AudioCodec: 'mp3',
            AudioBitRate: bitrate,
            AudioChannels: 2,
            AudioSampleRate: 48000,
            EnableAudioVbrEncoding: 'false',
            AudioStreamIndex: opts.audioStreamIndex != null ? opts.audioStreamIndex : undefined,
            StartTimeTicks: startTicks || undefined,
            DeviceId: this.cfg.data.deviceId,
            api_key: tok,
        };
        return base + '/Audio/' + id + '/stream.mp3?' + querystring.stringify(cleanQuery(aq));
    }

    /** MPEG-TS H.264 Constrained Baseline stream URL for the built-in TinyH264 WASM decoder. */
    wasmVideoTsUrl(item, opts) {
        opts = opts || {};
        const base = normalizeServerUrl(this.cfg.data.serverUrl);
        const tok = this.cfg.data.accessToken;
        if (!base || !item || !item.Id) return '';
        const id = encodeURIComponent(item.Id);
        const startTicks = opts.startSec >= 0.5 ? Math.floor(opts.startSec * TICKS_PER_SEC) : 0;
        const psid = opts.playSessionId || this.nextPlaySessionId('v');
        const q = opts.quality || '720p';
        // Tune resolution for Apollo Lake Node 8 WASM decode speed; mgu-render GLES2 scales cleanly to full screen
        const dim = q === '360p' ? { w: 480, h: 270, br: 750000 }
            : q === '480p' ? { w: 512, h: 288, br: 1000000 }
            : q === '1080p' ? { w: 768, h: 432, br: 2400000 }
            : { w: 640, h: 360, br: 1500000 };
        const vq = {
            Static: 'false',
            Context: 'Streaming',
            MediaSourceId: this._mediaSourceId(item),
            PlaySessionId: psid,
            VideoCodec: 'h264',
            Profile: 'baseline',
            Level: '31',
            MaxRefFrames: 2,
            MaxWidth: dim.w,
            MaxHeight: dim.h,
            Framerate: 24,
            VideoBitRate: Math.min(parseInt(opts.maxBitrate, 10) || dim.br, dim.br),
            AudioCodec: 'mp3',
            AudioBitRate: 64000,
            AudioChannels: 2,
            SubtitleStreamIndex: opts.subtitleStreamIndex != null ? opts.subtitleStreamIndex : undefined,
            SubtitleMethod: opts.subtitleStreamIndex != null ? 'Encode' : undefined,
            CopyTimestamps: 'false',
            StartTimeTicks: startTicks || undefined,
            DeviceId: this.cfg.data.deviceId,
            api_key: tok,
        };
        return base + '/Videos/' + id + '/stream.ts?' + querystring.stringify(cleanQuery(vq));
    }

    imageUrl(itemId, imageType, maxW, maxH) {
        const base = normalizeServerUrl(this.cfg.data.serverUrl);
        if (!base || !itemId) return '';
        const q = {
            maxWidth: maxW || 220,
            maxHeight: maxH || 320,
            quality: 85,
            format: 'Png',
            api_key: this.cfg.data.accessToken || undefined,
        };
        return base + '/Items/' + encodeURIComponent(itemId) + '/Images/' + (imageType || 'Primary') + '?' + querystring.stringify(cleanQuery(q));
    }

    coverJpegUrl(item, size) {
        const base = normalizeServerUrl(this.cfg.data.serverUrl);
        if (!base || !item || !item.Id) return '';
        const imgId = (item.ImageTags && item.ImageTags.Primary) ? item.Id
            : (item.AlbumPrimaryImageTag && item.AlbumId) ? item.AlbumId
            : (item.SeriesPrimaryImageTag && item.SeriesId) ? item.SeriesId
            : (item.AlbumId || item.SeriesId || item.Id);
        const dim = size || 240;
        const q = {
            maxWidth: dim,
            maxHeight: dim,
            quality: 80,
            format: 'Jpg',
            api_key: this.cfg.data.accessToken || undefined,
        };
        return base + '/Items/' + encodeURIComponent(imgId) + '/Images/Primary?' + querystring.stringify(cleanQuery(q));
    }

    async fetchCoverJpeg(item) {
        if (!item || !item.Id || item._demo) return null;
        if (!this._coverCache) this._coverCache = new Map();
        const key = (item.ImageTags && item.ImageTags.Primary) ? item.Id
            : (item.AlbumPrimaryImageTag && item.AlbumId) ? item.AlbumId
            : (item.SeriesPrimaryImageTag && item.SeriesId) ? item.SeriesId
            : (item.AlbumId || item.SeriesId || item.Id);
        if (this._coverCache.has(key)) return this._coverCache.get(key);
        const url = this.coverJpegUrl(item, 240);
        if (!url) return null;
        try {
            const res = await this._rawRequest('GET', url, { binary: true, timeout: 3500, maxBytes: 180 * 1024 }, 0);
            const buf = res && res.buffer;
            if (buf && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
                if (this._coverCache.size >= 24) {
                    const firstKey = this._coverCache.keys().next().value;
                    this._coverCache.delete(firstKey);
                }
                this._coverCache.set(key, buf);
                this.log.info('jellyfin: fetched cluster cover JPEG (' + buf.length + ' bytes)');
                return buf;
            }
        } catch (e) {
            this.log.warn('jellyfin: cover JPEG fetch failed: ' + ((e && e.message) || e));
        }
        return null;
    }

    async fetchBinary(fullUrl, maxBytes) {
        return this._rawRequest('GET', fullUrl, { binary: true, timeout: 10000, maxBytes: maxBytes || (2 * 1024 * 1024) }, 0);
    }

    reportPlaybackStart(item, posSec, isPaused) {
        if (!this.cfg.isAuthenticated() || !item || !item.Id || item._demo) return Promise.resolve();
        this.playSessionId = 'mordfin-' + Date.now().toString(36);
        return this.request('POST', '/Sessions/Playing', {
            body: {
                ItemId: item.Id,
                PlaySessionId: this.playSessionId,
                CanSeek: true,
                IsPaused: !!isPaused,
                PositionTicks: Math.floor((posSec || 0) * TICKS_PER_SEC),
                PlayMethod: 'Transcode',
            },
            timeout: 5000,
        }).catch(() => {});
    }

    reportPlaybackProgress(item, posSec, isPaused) {
        if (!this.cfg.isAuthenticated() || !item || !item.Id || item._demo) return Promise.resolve();
        return this.request('POST', '/Sessions/Playing/Progress', {
            body: {
                ItemId: item.Id,
                PlaySessionId: this.playSessionId,
                CanSeek: true,
                IsPaused: !!isPaused,
                PositionTicks: Math.floor((posSec || 0) * TICKS_PER_SEC),
                PlayMethod: 'Transcode',
                EventName: isPaused ? 'Pause' : 'TimeUpdate',
            },
            timeout: 5000,
        }).catch(() => {});
    }

    reportPlaybackStopped(item, posSec) {
        if (!this.cfg.isAuthenticated() || !item || !item.Id || item._demo) return Promise.resolve();
        return this.request('POST', '/Sessions/Playing/Stopped', {
            body: {
                ItemId: item.Id,
                PlaySessionId: this.playSessionId,
                PositionTicks: Math.floor((posSec || 0) * TICKS_PER_SEC),
            },
            timeout: 5000,
        }).catch(() => {});
    }
}

function cleanQuery(obj) {
    const out = {};
    Object.keys(obj).forEach((k) => {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
    });
    return out;
}

function ticksToSec(ticks) {
    return typeof ticks === 'number' && ticks > 0 ? Math.floor(ticks / TICKS_PER_SEC) : 0;
}

function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const p2 = (n) => (n < 10 ? '0' + n : String(n));
    return h > 0 ? (h + ':' + p2(m) + ':' + p2(s)) : (m + ':' + p2(s));
}

function fmtDuration(ticks) {
    const sec = ticksToSec(ticks);
    if (!sec) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + ' min';
    return sec + 's';
}

module.exports = { JellyfinClient, TICKS_PER_SEC, ticksToSec, fmtTime, fmtDuration };
