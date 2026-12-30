'use strict';
/**
 * art.js - Pure-JS PNG decoder + asynchronous Jellyfin artwork cache for mgu-render/1.
 *
 * Downloads small PNG posters/album covers from Jellyfin (format=Png&maxWidth=180&maxHeight=260),
 * decodes 8-bit RGB/RGBA/Grayscale/Indexed PNGs using Node's built-in zlib, caches on disk,
 * and registers RGBA buffers into kit/record.js setPicture() for hardware GPU drawing with
 * rounded corners (cv.picture(id, x, y, w, h, r)).
 *
 * Zero external dependencies; Node 8.7+ compatible.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { setPicture, dropPicture } = require('./kit/record');
const { mkdirp } = require('./config');

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
}

/**
 * Decode a non-interlaced 8-bit PNG Buffer into { w, h, data: Uint8Array(w*h*4) }.
 * Returns null for unsupported PNG variants (interlaced, 16-bit, corrupt).
 */
function decodePng(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
    if (!buf.slice(0, 8).equals(PNG_SIG)) return null;

    let pos = 8;
    let w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0;
    let palette = null, trns = null;
    const idats = [];

    while (pos + 12 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        const dStart = pos + 8;
        const dEnd = dStart + len;
        if (dEnd + 4 > buf.length) break;
        if (type === 'IHDR' && len >= 13) {
            w = buf.readUInt32BE(dStart);
            h = buf.readUInt32BE(dStart + 4);
            bitDepth = buf[dStart + 8];
            colorType = buf[dStart + 9];
            interlace = buf[dStart + 12];
        } else if (type === 'PLTE') {
            palette = buf.slice(dStart, dEnd);
        } else if (type === 'tRNS') {
            trns = buf.slice(dStart, dEnd);
        } else if (type === 'IDAT') {
            idats.push(buf.slice(dStart, dEnd));
        } else if (type === 'IEND') {
            break;
        }
        pos = dEnd + 4;
    }

    if (!w || !h || w > 1024 || h > 1024 || bitDepth !== 8 || interlace !== 0 || !idats.length) return null;
    const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : (colorType === 0 || colorType === 3) ? 1 : 0;
    if (!bpp) return null;
    if (colorType === 3 && !palette) return null;

    let raw;
    try { raw = zlib.inflateSync(Buffer.concat(idats)); } catch (e) { return null; }

    const stride = w * bpp;
    if (raw.length < h * (stride + 1)) return null;

    const recon = Buffer.allocUnsafe(h * stride);
    for (let y = 0; y < h; y++) {
        const filter = raw[y * (stride + 1)];
        const srcOff = y * (stride + 1) + 1;
        const dstOff = y * stride;
        const prevOff = (y - 1) * stride;
        for (let x = 0; x < stride; x++) {
            const v = raw[srcOff + x];
            const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
            const b = y > 0 ? recon[prevOff + x] : 0;
            const c = (x >= bpp && y > 0) ? recon[prevOff + x - bpp] : 0;
            let out;
            if (filter === 0) out = v;
            else if (filter === 1) out = (v + a) & 255;
            else if (filter === 2) out = (v + b) & 255;
            else if (filter === 3) out = (v + ((a + b) >> 1)) & 255;
            else if (filter === 4) out = (v + paeth(a, b, c)) & 255;
            else return null;
            recon[dstOff + x] = out;
        }
    }

    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const si = y * stride + x * bpp;
            const di = (y * w + x) * 4;
            if (colorType === 6) {
                rgba[di] = recon[si]; rgba[di + 1] = recon[si + 1]; rgba[di + 2] = recon[si + 2]; rgba[di + 3] = recon[si + 3];
            } else if (colorType === 2) {
                rgba[di] = recon[si]; rgba[di + 1] = recon[si + 1]; rgba[di + 2] = recon[si + 2]; rgba[di + 3] = 255;
            } else if (colorType === 0) {
                const g = recon[si];
                rgba[di] = g; rgba[di + 1] = g; rgba[di + 2] = g; rgba[di + 3] = 255;
            } else if (colorType === 4) {
                const g = recon[si];
                rgba[di] = g; rgba[di + 1] = g; rgba[di + 2] = g; rgba[di + 3] = recon[si + 1];
            } else if (colorType === 3) {
                const idx = recon[si];
                rgba[di] = palette[idx * 3] || 0;
                rgba[di + 1] = palette[idx * 3 + 1] || 0;
                rgba[di + 2] = palette[idx * 3 + 2] || 0;
                rgba[di + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
            }
        }
    }
    return { w, h, data: rgba };
}

class ArtCache {
    constructor(jf, dataDir, log, display) {
        this.jf = jf;
        this.log = log || { info: () => {}, warn: () => {} };
        this.display = display || null;
        this.dir = path.join(dataDir || process.cwd(), 'art-cache');
        try { mkdirp(this.dir); } catch (e) {}
        this.nextId = 100;
        this.maxEntries = 36;
        this.entries = new Map();     // key -> { id, w, h, state: 'loading'|'ready'|'error', used }
        this.inflight = 0;
        this.queue = [];
        this.seq = 0;
        this.onUpdate = null;
    }

    /**
     * Get GPU picture info `{ id, w, h }` for a Jellyfin item's image, or null if not yet loaded.
     * Triggers an async fetch on cache miss without blocking the 60 fps render loop.
     */
    getInfo(item, imageType, maxW, maxH) {
        if (!item || !item.Id) return null;
        const imgItemId = (item.ImageTags && item.ImageTags[imageType || 'Primary']) ? item.Id
            : (item.AlbumPrimaryImageTag && item.AlbumId) ? item.AlbumId
            : (item.SeriesPrimaryImageTag && item.SeriesId) ? item.SeriesId
            : item.Id;
        const type = imageType || 'Primary';
        const mw = maxW || 360, mh = maxH || 360;
        const key = imgItemId + ':' + type + ':' + mw + 'x' + mh;
        const e = this.entries.get(key);
        if (e) {
            e.used = ++this.seq;
            return e.state === 'ready' ? { id: e.id, w: e.w || mw, h: e.h || mh } : null;
        }
        const entry = { key, itemId: imgItemId, type, mw, mh, id: 0, w: 0, h: 0, state: 'loading', used: ++this.seq };
        this.entries.set(key, entry);
        this.queue.push(entry);
        this._pump();
        return null;
    }

    /** Convenience wrapper returning just the GPU picture ID (or null). */
    get(item, imageType, maxW, maxH) {
        const info = this.getInfo(item, imageType, maxW, maxH);
        return info ? info.id : null;
    }

    _evict() {
        while (this.entries.size > this.maxEntries) {
            let oldestKey = null, oldestUsed = Infinity;
            this.entries.forEach((v, k) => {
                if (v.state !== 'loading' && v.used < oldestUsed) {
                    oldestUsed = v.used;
                    oldestKey = k;
                }
            });
            if (!oldestKey) break;
            const e = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            if (e && e.id) {
                dropPicture(e.id);
                if (this.display && this.display.dropPicture) this.display.dropPicture(e.id);
            }
        }
    }

    _pump() {
        while (this.inflight < 3 && this.queue.length) {
            const entry = this.queue.shift();
            if (!this.entries.has(entry.key)) continue;
            this.inflight++;
            this._loadEntry(entry).then(() => {
                this.inflight--;
                this._pump();
            });
        }
    }

    async _loadEntry(entry) {
        const safeName = entry.key.replace(/[^A-Za-z0-9_-]/g, '_') + '.png';
        const cacheFile = path.join(this.dir, safeName);
        let pngBuf = null;
        try {
            if (fs.existsSync(cacheFile)) pngBuf = fs.readFileSync(cacheFile);
        } catch (e) {}

        if (!pngBuf) {
            const url = this.jf.imageUrl(entry.itemId, entry.type, entry.mw, entry.mh);
            if (!url) { entry.state = 'error'; return; }
            try {
                const res = await this.jf.fetchBinary(url, 1024 * 1024);
                pngBuf = res && res.buffer;
                if (pngBuf && pngBuf.length > 33) {
                    try { fs.writeFileSync(cacheFile, pngBuf); } catch (e) {}
                }
            } catch (e) {
                entry.state = 'error';
                return;
            }
        }

        const decoded = decodePng(pngBuf);
        if (!decoded) {
            entry.state = 'error';
            try { if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile); } catch (e) {}
            return;
        }
        const id = this.nextId++;
        setPicture(id, decoded.w, decoded.h, decoded.data);
        entry.id = id;
        entry.w = decoded.w;
        entry.h = decoded.h;
        entry.state = 'ready';
        this._evict();
        if (this.onUpdate) try { this.onUpdate(); } catch (e) {}
    }

    clear() {
        this.entries.forEach((e) => {
            if (e.id) {
                dropPicture(e.id);
                if (this.display && this.display.dropPicture) this.display.dropPicture(e.id);
            }
        });
        this.entries.clear();
        this.queue = [];
    }
}

module.exports = { ArtCache, decodePng };
