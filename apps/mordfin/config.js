'use strict';
/**
 * config.js - Persistent Mordfin configuration (server URL, auth token, device ID,
 * recent servers, local resume cache, and optional FFmpeg/audio overrides).
 *
 * Node 8.7+ compatible (atomic writes via temp file + rename).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SYSTEM_CONFIG = '/var/opt/mordfin/config.json';

function mkdirp(dir) {
    if (!dir) return;
    if (fs.existsSync(dir)) return;
    const parent = path.dirname(dir);
    if (parent && parent !== dir) mkdirp(parent);
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function writeAtomic(file, obj) {
    mkdirp(path.dirname(file));
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

function makeDeviceId() {
    return 'mordfin-mgu-' + crypto.randomBytes(6).toString('hex');
}

function normalizeServerUrl(raw) {
    if (!raw) return '';
    let s = String(raw).trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    s = s.replace(/\/+$/, '');
    return s;
}

class MordfinConfig {
    constructor(dataDir, log) {
        this.dataDir = dataDir || process.cwd();
        this.log = log || { info: () => {}, warn: () => {}, error: () => {} };
        this.file = path.join(this.dataDir, 'mordfin-config.json');
        this.listeners = [];
        this.data = {
            serverUrl: '',
            accessToken: '',
            userId: '',
            username: '',
            serverName: '',
            serverVersion: '',
            deviceId: makeDeviceId(),
            allowInsecureTls: true,
            setupPort: 8097,
            ffmpegPath: '',
            audioDevice: '',
            savedServers: [],
            recentSearches: [],
            resumeCache: {},
        };
        this.load();
    }

    load() {
        // Optional system-level defaults (e.g., pre-provisioned /var/opt/mordfin/config.json)
        try {
            if (fs.existsSync(SYSTEM_CONFIG)) {
                const sys = JSON.parse(fs.readFileSync(SYSTEM_CONFIG, 'utf8'));
                if (sys && typeof sys === 'object') Object.assign(this.data, sys);
            }
        } catch (e) {
            this.log.warn('config: system config read failed: ' + (e && e.message || e));
        }

        // App persistent config overrides system defaults
        try {
            if (fs.existsSync(this.file)) {
                const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                if (saved && typeof saved === 'object') Object.assign(this.data, saved);
            }
        } catch (e) {
            this.log.warn('config: load failed: ' + (e && e.message || e));
        }

        // Environment overrides (handy for PC emulator testing)
        if (process.env.MORDFIN_SERVER) this.data.serverUrl = normalizeServerUrl(process.env.MORDFIN_SERVER);
        if (process.env.MORDFIN_TOKEN) this.data.accessToken = String(process.env.MORDFIN_TOKEN).trim();
        if (process.env.MORDFIN_USER_ID) this.data.userId = String(process.env.MORDFIN_USER_ID).trim();
        if (process.env.MORDFIN_SETUP_PORT) {
            const p = parseInt(process.env.MORDFIN_SETUP_PORT, 10);
            if (p > 0 && p < 65536) this.data.setupPort = p;
        }
        if (process.env.MORDFIN_FFMPEG) this.data.ffmpegPath = String(process.env.MORDFIN_FFMPEG).trim();

        if (!this.data.deviceId) this.data.deviceId = makeDeviceId();
        if (!Array.isArray(this.data.savedServers)) this.data.savedServers = [];
        if (!Array.isArray(this.data.recentSearches)) this.data.recentSearches = [];
        if (!this.data.resumeCache || typeof this.data.resumeCache !== 'object') this.data.resumeCache = {};
        this.data.serverUrl = normalizeServerUrl(this.data.serverUrl);
        return this.data;
    }

    save() {
        try {
            writeAtomic(this.file, this.data);
        } catch (e) {
            this.log.warn('config: save failed: ' + (e && e.message || e));
        }
        this.listeners.forEach((fn) => {
            try { fn(this.data); } catch (e) { this.log.error('config listener: ' + e); }
        });
    }

    onChange(fn) {
        if (typeof fn === 'function') this.listeners.push(fn);
    }

    isAuthenticated() {
        return !!(this.data.serverUrl && this.data.accessToken && this.data.userId);
    }

    setServer(url, info) {
        const clean = normalizeServerUrl(url);
        this.data.serverUrl = clean;
        if (info && info.ServerName) this.data.serverName = info.ServerName;
        if (info && info.Version) this.data.serverVersion = info.Version;
        if (clean) {
            const list = this.data.savedServers.filter((x) => x && x.url !== clean);
            list.unshift({ url: clean, name: this.data.serverName || clean });
            this.data.savedServers = list.slice(0, 6);
        }
        this.save();
    }

    setSession(serverUrl, authResult, serverInfo) {
        const clean = normalizeServerUrl(serverUrl || this.data.serverUrl);
        this.data.serverUrl = clean;
        this.data.accessToken = (authResult && authResult.AccessToken) || '';
        const user = (authResult && authResult.User) || {};
        this.data.userId = user.Id || '';
        this.data.username = user.Name || '';
        if (serverInfo && serverInfo.ServerName) this.data.serverName = serverInfo.ServerName;
        if (serverInfo && serverInfo.Version) this.data.serverVersion = serverInfo.Version;
        if (clean) {
            const list = this.data.savedServers.filter((x) => x && x.url !== clean);
            list.unshift({ url: clean, name: this.data.serverName || clean });
            this.data.savedServers = list.slice(0, 6);
        }
        this.save();
    }

    signOut() {
        this.data.accessToken = '';
        this.data.userId = '';
        this.data.username = '';
        this.save();
    }

    addRecentSearch(term) {
        const q = String(term || '').trim();
        if (!q) return;
        const list = this.data.recentSearches.filter((x) => x.toLowerCase() !== q.toLowerCase());
        list.unshift(q);
        this.data.recentSearches = list.slice(0, 8);
        this.save();
    }

    setResume(itemId, posSec, durationSec) {
        if (!itemId) return;
        if (durationSec > 0 && posSec >= durationSec - 15) {
            delete this.data.resumeCache[itemId];
        } else if (posSec >= 5) {
            this.data.resumeCache[itemId] = { posSec: Math.floor(posSec), durationSec: Math.floor(durationSec || 0), updatedAt: Date.now() };
        }
        // Cap resume cache size
        const keys = Object.keys(this.data.resumeCache);
        if (keys.length > 60) {
            keys.sort((a, b) => (this.data.resumeCache[a].updatedAt || 0) - (this.data.resumeCache[b].updatedAt || 0));
            keys.slice(0, keys.length - 60).forEach((k) => { delete this.data.resumeCache[k]; });
        }
        this.save();
    }

    getResume(itemId) {
        const e = itemId && this.data.resumeCache[itemId];
        return e && typeof e.posSec === 'number' ? e.posSec : 0;
    }
}

module.exports = { MordfinConfig, normalizeServerUrl, mkdirp, writeAtomic };
