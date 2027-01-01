'use strict';
/**
 * uplink.js - MGU Store internet connection (mgu-uplink) integration for Node 8.7+.
 *
 * On BMW MGU with the MGU Store installed, mgu-uplink leaves /etc/resolv.conf
 * untouched (so the car's own services stay isolated) and instead provides allowed
 * apps (package.json "mguInternet": true) with:
 *   - Routing table 110 + nftables egress for the app's UID
 *   - Lease file at <dataDir>/uplink.json (and /run/mgu-uplink/lease.json):
 *       { interface, ip, prefix, router, dns: [...], dnsSource, leaseSeconds, updated }
 *   - Status file at /run/mgu-uplink/status.json
 *
 * Because glibc getaddrinfo() reads /etc/resolv.conf (offline on the car), Node's
 * default dns.lookup fails with ENOTFOUND. This module:
 *   1. Reads the live mgu-uplink lease on demand (invalidating DNS cache on lease change).
 *   2. Resolves hostnames via RFC 1035 UDP DNS queries sent directly to lease.dns,
 *      bound to lease.dnsSource || lease.ip so kernel rule pref 1100 routes them out table 110.
 *   3. Supplies a drop-in Node http/https `lookup` function and `localAddress` binding.
 *   4. Provides a local 127.0.0.1 HTTP StreamBridge so FFmpeg can stream HTTPS/HTTP URLs
 *      through mgu-uplink with full TLS SNI and zero glibc DNS dependencies.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const dgram = require('dgram');
const http = require('http');
const https = require('https');
const urlMod = require('url');
const crypto = require('crypto');

const SHARED_LEASE = '/run/mgu-uplink/lease.json';
const STATUS_FILE = '/run/mgu-uplink/status.json';
const FALLBACK_DNS = ['1.1.1.1', '8.8.8.8'];

function isLoopbackHost(h) {
    const s = String(h || '').toLowerCase();
    return s === 'localhost' || s === '127.0.0.1' || s === '::1' || s.indexOf('127.') === 0;
}

/* ---------------- RFC 1035 UDP DNS A-Record Client ---------------- */

function encodeDnsQuery(hostname, txId) {
    const labels = String(hostname || '').replace(/\.$/, '').split('.').filter(Boolean);
    if (!labels.length) throw new Error('Invalid hostname: ' + hostname);
    const parts = [];
    const header = Buffer.alloc(12);
    header.writeUInt16BE(txId & 0xffff, 0);
    header.writeUInt16BE(0x0100, 2); // standard query, RD=1
    header.writeUInt16BE(1, 4);      // QDCOUNT = 1
    parts.push(header);
    for (let i = 0; i < labels.length; i++) {
        const lb = Buffer.from(labels[i], 'ascii');
        if (lb.length === 0 || lb.length > 63) throw new Error('Invalid DNS label: ' + labels[i]);
        parts.push(Buffer.from([lb.length]), lb);
    }
    const tail = Buffer.alloc(5);
    tail[0] = 0;                     // root terminator
    tail.writeUInt16BE(1, 1);        // QTYPE = A (1)
    tail.writeUInt16BE(1, 3);        // QCLASS = IN (1)
    parts.push(tail);
    return Buffer.concat(parts);
}

function skipDnsName(buf, off) {
    let hops = 0;
    while (off < buf.length && hops++ < 64) {
        const len = buf[off];
        if (len === 0) return off + 1;
        if ((len & 0xc0) === 0xc0) {
            if (off + 2 > buf.length) return -1;
            return off + 2;
        }
        off += 1 + len;
    }
    return -1;
}

function parseDnsResponse(buf, expectedTxId) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    const txId = buf.readUInt16BE(0);
    if (expectedTxId !== undefined && txId !== (expectedTxId & 0xffff)) return null;
    const flags = buf.readUInt16BE(2);
    const rcode = flags & 0x0f;
    const qdcount = buf.readUInt16BE(4);
    const ancount = buf.readUInt16BE(6);
    if (rcode !== 0) {
        const err = new Error('DNS RCODE ' + rcode);
        err.rcode = rcode;
        return { error: err, ips: [], ttl: 0 };
    }
    let off = 12;
    for (let q = 0; q < qdcount; q++) {
        off = skipDnsName(buf, off);
        if (off < 0 || off + 4 > buf.length) return null;
        off += 4;
    }
    const ips = [];
    let minTtl = 120;
    for (let a = 0; a < ancount; a++) {
        off = skipDnsName(buf, off);
        if (off < 0 || off + 10 > buf.length) break;
        const type = buf.readUInt16BE(off);
        const cls = buf.readUInt16BE(off + 2);
        const ttl = buf.readUInt32BE(off + 4);
        const rdlen = buf.readUInt16BE(off + 8);
        off += 10;
        if (off + rdlen > buf.length) break;
        if (type === 1 && cls === 1 && rdlen === 4) {
            ips.push(buf[off] + '.' + buf[off + 1] + '.' + buf[off + 2] + '.' + buf[off + 3]);
            if (ttl > 0 && ttl < minTtl) minTtl = ttl;
        }
        off += rdlen;
    }
    return { error: null, ips, ttl: Math.max(30, Math.min(180, minTtl)) };
}

function queryUdpOnce(hostname, serverIp, port, sourceIp, timeoutMs) {
    return new Promise((resolve, reject) => {
        const txId = crypto.randomBytes(2).readUInt16BE(0);
        let pkt;
        try { pkt = encodeDnsQuery(hostname, txId); } catch (e) { return reject(e); }

        const sock = dgram.createSocket('udp4');
        let settled = false;
        const done = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { sock.close(); } catch (e) {}
            if (err) reject(err); else resolve(val);
        };
        const timer = setTimeout(() => done(new Error('DNS timeout via ' + serverIp)), timeoutMs || 3500);

        sock.on('error', (e) => done(e));
        sock.on('message', (msg) => {
            const parsed = parseDnsResponse(msg, txId);
            if (!parsed) return;
            if (parsed.error) return done(parsed.error);
            if (!parsed.ips.length) return done(new Error('No A record for ' + hostname));
            done(null, parsed);
        });

        const sendPacket = () => {
            sock.send(pkt, 0, pkt.length, port || 53, serverIp, (err) => {
                if (err) done(err);
            });
        };

        if (sourceIp && net.isIPv4(sourceIp)) {
            try {
                sock.bind({ address: sourceIp, port: 0 }, () => sendPacket());
            } catch (e) {
                sendPacket();
            }
        } else {
            sendPacket();
        }
    });
}

async function resolveUdp4(hostname, serverIp, sourceIp, timeoutMs, port) {
    try {
        return await queryUdpOnce(hostname, serverIp, port || 53, sourceIp, timeoutMs);
    } catch (e) {
        // If binding to sourceIp failed (e.g. during lease transition), retry unbound once
        if (sourceIp && (e.code === 'EADDRNOTAVAIL' || e.code === 'EINVAL' || e.code === 'EACCES')) {
            return queryUdpOnce(hostname, serverIp, port || 53, null, timeoutMs);
        }
        throw e;
    }
}

/* ---------------- MguUplink Manager ---------------- */

class MguUplink {
    constructor(dataDir, log, opts) {
        opts = opts || {};
        this.dataDir = dataDir || process.cwd();
        this.log = log || { info: () => {}, warn: () => {} };
        this.appLeaseFile = opts.appLeaseFile || path.join(this.dataDir, 'uplink.json');
        this.sharedLeaseFile = opts.sharedLeaseFile || SHARED_LEASE;
        this.statusFile = opts.statusFile || STATUS_FILE;
        this.dnsPort = opts.dnsPort || 53;
        this.cache = new Map();       // hostname -> { ips, expiresAt, leaseUpdated }
        this.lastLeaseUpdated = '';
    }

    readLease() {
        const files = [this.appLeaseFile, this.sharedLeaseFile];
        for (let i = 0; i < files.length; i++) {
            try {
                if (!files[i] || !fs.existsSync(files[i])) continue;
                const raw = fs.readFileSync(files[i], 'utf8');
                const obj = JSON.parse(raw);
                if (obj && typeof obj === 'object' && obj.ip) {
                    if (obj.updated && obj.updated !== this.lastLeaseUpdated) {
                        this.lastLeaseUpdated = String(obj.updated);
                        this.cache.clear();
                    }
                    obj._file = files[i];
                    return obj;
                }
            } catch (e) { /* try next */ }
        }
        return null;
    }

    readStatus() {
        try {
            if (!this.statusFile || !fs.existsSync(this.statusFile)) return null;
            return JSON.parse(fs.readFileSync(this.statusFile, 'utf8'));
        } catch (e) {
            return null;
        }
    }

    isPresent() {
        return !!(this.readLease() || this.readStatus());
    }

    summary() {
        const lease = this.readLease();
        const st = this.readStatus();
        if (lease) {
            const via = st && st.wifi && st.wifi.ssid ? ('Wi-Fi ' + st.wifi.ssid)
                : (st && st.kind ? st.kind : (lease.interface || 'uplink'));
            const dnsList = Array.isArray(lease.dns) && lease.dns.length ? lease.dns.join(',') : '1.1.1.1';
            return {
                online: true,
                present: true,
                via: via,
                ip: lease.ip,
                dns: dnsList,
                label: 'Uplink: ONLINE (' + via + ' · ' + lease.ip + ')',
            };
        }
        if (st) {
            return {
                online: false,
                present: true,
                via: st.kind || 'none',
                ip: '',
                dns: '',
                label: 'Uplink: OFFLINE (' + (st.state || 'connect Wi-Fi/USB in Store') + ')',
            };
        }
        return {
            online: true,
            present: false,
            via: 'system',
            ip: '',
            dns: 'system',
            label: 'Network: System (PC / LAN)',
        };
    }

    async resolve4(hostname) {
        const host = String(hostname || '').trim();
        if (!host) throw new Error('Empty hostname');
        if (net.isIPv4(host)) return [host];
        if (isLoopbackHost(host)) return ['127.0.0.1'];

        const lease = this.readLease();
        if (!lease) {
            if (this.readStatus()) {
                const err = new Error('mgu-uplink is offline (connect Wi-Fi or USB in MGU Store)');
                err.code = 'ENETUNREACH';
                throw err;
            }
            // Regular PC / emulator without mgu-uplink: standard OS DNS
            return new Promise((resolve, reject) => {
                dns.lookup(host, { family: 4, all: true }, (err, addrs) => {
                    if (err) return reject(err);
                    const ips = (addrs || []).map((a) => a.address).filter(Boolean);
                    if (!ips.length) return reject(new Error('No IPv4 address for ' + host));
                    resolve(ips);
                });
            });
        }

        const key = host.toLowerCase();
        const cached = this.cache.get(key);
        if (cached && cached.expiresAt > Date.now() && cached.leaseUpdated === this.lastLeaseUpdated) {
            return cached.ips;
        }

        const servers = (Array.isArray(lease.dns) && lease.dns.length ? lease.dns : FALLBACK_DNS)
            .filter((s) => net.isIPv4(s));
        if (!servers.length) servers.push('1.1.1.1', '8.8.8.8');
        const sourceIp = lease.dnsSource || lease.ip || null;

        let lastErr = null;
        for (let i = 0; i < servers.length; i++) {
            try {
                const res = await resolveUdp4(host, servers[i], sourceIp, 3500, this.dnsPort);
                if (res && res.ips && res.ips.length) {
                    this.cache.set(key, {
                        ips: res.ips,
                        expiresAt: Date.now() + (res.ttl || 60) * 1000,
                        leaseUpdated: this.lastLeaseUpdated,
                    });
                    return res.ips;
                }
            } catch (e) {
                lastErr = e;
            }
        }
        const err = new Error('mgu-uplink DNS failed for ' + host + ' via ' + servers.join(',') +
            (lastErr ? ' (' + lastErr.message + ')' : ''));
        err.code = 'ENOTFOUND';
        throw err;
    }

    /**
     * Drop-in Node.js http/https `lookup` callback compatible with Node 8..22.
     */
    lookup(hostname, options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }
        options = options || {};
        this.resolve4(hostname).then((ips) => {
            if (options.all) {
                callback(null, ips.map((ip) => ({ address: ip, family: 4 })));
            } else {
                callback(null, ips[0], 4);
            }
        }, (err) => {
            callback(err);
        });
    }

    /**
     * Apply mgu-uplink DNS lookup and optional localAddress binding to http/https request options.
     * Preserves TLS SNI (servername = original hostname) and Host header.
     */
    applyToRequest(reqOpts, hostname, isHttps) {
        if (isLoopbackHost(hostname)) return reqOpts;
        const lease = this.readLease();
        if (lease || this.readStatus()) {
            reqOpts.lookup = (h, o, cb) => this.lookup(h, o, cb);
            if (lease && lease.ip && net.isIPv4(lease.ip)) {
                reqOpts.localAddress = lease.ip;
            }
            if (isHttps && hostname && !net.isIP(hostname) && !reqOpts.servername) {
                reqOpts.servername = hostname;
            }
        }
        return reqOpts;
    }
}

/**
 * Local 127.0.0.1 HTTP streaming proxy so FFmpeg can play HTTPS/HTTP Jellyfin URLs
 * through mgu-uplink without relying on glibc /etc/resolv.conf or FFmpeg TLS/SNI support.
 */
class StreamBridge {
    constructor(uplink, allowInsecureTls, log) {
        this.uplink = uplink;
        this.allowInsecureTls = allowInsecureTls !== false;
        this.log = log || { info: () => {}, warn: () => {} };
        this.server = null;
        this.port = 0;
        this.targetUrl = '';
        this.token = crypto.randomBytes(8).toString('hex');
        this.activeUpstream = null;
    }

    start(targetUrl) {
        this.targetUrl = targetUrl;
        if (this.server && this.port > 0) {
            return Promise.resolve('http://127.0.0.1:' + this.port + '/s/' + this.token);
        }
        return new Promise((resolve, reject) => {
            const srv = http.createServer((req, res) => this._proxy(req, res, this.targetUrl, 0));
            srv.on('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                this.server = srv;
                this.port = srv.address().port;
                resolve('http://127.0.0.1:' + this.port + '/s/' + this.token);
            });
        });
    }

    _proxy(clientReq, clientRes, targetUrl, redirects) {
        if (!targetUrl || clientReq.url.indexOf('/s/' + this.token) !== 0) {
            clientRes.writeHead(404);
            clientRes.end();
            return;
        }
        let parsed;
        try { parsed = urlMod.parse(targetUrl); } catch (e) { clientRes.writeHead(400); clientRes.end(); return; }
        const isHttps = parsed.protocol === 'https:';
        const mod = isHttps ? https : http;
        const headers = { 'User-Agent': 'Mordfin/1.0.0 (BMW MGU)' };
        if (clientReq.headers.range) headers.Range = clientReq.headers.range;

        const reqOpts = {
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.path || '/',
            method: clientReq.method || 'GET',
            headers: headers,
        };
        if (isHttps && this.allowInsecureTls) reqOpts.rejectUnauthorized = false;
        if (this.uplink) this.uplink.applyToRequest(reqOpts, parsed.hostname, isHttps);

        const up = mod.request(reqOpts, (upRes) => {
            const st = upRes.statusCode || 200;
            if ((st === 301 || st === 302 || st === 307 || st === 308) && upRes.headers.location && redirects < 4) {
                upRes.resume();
                this._proxy(clientReq, clientRes, urlMod.resolve(targetUrl, upRes.headers.location), redirects + 1);
                return;
            }
            const outHeaders = {};
            ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((k) => {
                if (upRes.headers[k]) outHeaders[k] = upRes.headers[k];
            });
            clientRes.writeHead(st, outHeaders);
            upRes.pipe(clientRes);
        });
        this.activeUpstream = up;
        up.on('error', (e) => {
            this.log.warn('stream bridge upstream: ' + (e && e.message || e));
            if (!clientRes.headersSent) { clientRes.writeHead(502); clientRes.end(String(e)); }
            else { try { clientRes.end(); } catch (x) {} }
        });
        clientReq.on('close', () => { try { up.abort(); } catch (e) {} });
        up.end();
    }

    stop() {
        if (this.activeUpstream) { try { this.activeUpstream.abort(); } catch (e) {} this.activeUpstream = null; }
        if (this.server) { try { this.server.close(); } catch (e) {} this.server = null; }
        this.port = 0;
    }
}

module.exports = { MguUplink, StreamBridge, encodeDnsQuery, parseDnsResponse, resolveUdp4 };
