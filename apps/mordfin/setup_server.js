'use strict';
/**
 * setup_server.js - Built-in phone web setup portal for Mordfin (Node 8.7+ http).
 *
 * Runs a lightweight mobile-friendly web UI on the head unit (default port 8097)
 * so the driver/passenger can scan a QR code on the BMW screen and enter their
 * Jellyfin Server URL, Username/Password, or trigger Quick Connect from their phone.
 */
const http = require('http');
const os = require('os');
const { normalizeServerUrl } = require('./config');

function pickLocalIps() {
    const ifaces = os.networkInterfaces() || {};
    const list = [];
    Object.keys(ifaces).forEach((name) => {
        (ifaces[name] || []).forEach((addr) => {
            if (!addr || addr.internal || addr.family !== 'IPv4') return;
            // Skip BMW internal automotive VLANs (160.48.x.x) when picking phone-reachable IPs
            let prio = 50;
            if (/^wlan|^ap|^wifi|^wl/i.test(name)) prio = 1;
            else if (/^usb|^rndis|^en|^eth/i.test(name)) prio = 2;
            else if (/^160\.48\./.test(addr.address)) prio = 90;
            list.push({ name, address: addr.address, prio });
        });
    });
    list.sort((a, b) => a.prio - b.prio);
    return list;
}

function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderHtml(cfg, statusMsg) {
    const d = cfg.data;
    const signed = cfg.isAuthenticated();
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">' +
        '<title>Mordfin Setup</title>' +
        '<style>' +
        '*{box-sizing:border-box}body{margin:0;padding:20px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:#080b12;color:#f3f6fc}' +
        '.card{max-width:460px;margin:0 auto;background:#121826;border:1px solid #253047;border-radius:16px;padding:22px;box-shadow:0 12px 36px rgba(0,0,0,.45)}' +
        'h1{margin:0 0 4px;font-size:24px;letter-spacing:.3px}.sub{color:#8b9bb6;font-size:13px;margin-bottom:18px}' +
        '.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;margin-bottom:14px}' +
        '.ok{background:rgba(47,210,122,.16);color:#2fd27a;border:1px solid rgba(47,210,122,.5)}' +
        '.warn{background:rgba(129,196,255,.15);color:#81c4ff;border:1px solid rgba(129,196,255,.45)}' +
        'label{display:block;font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:#93a3bf;margin:14px 0 6px}' +
        'input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #2c3952;background:#0b101b;color:#fff;font-size:16px}' +
        'input:focus{outline:none;border-color:#00a4dc}' +
        '.row{display:flex;gap:10px;margin-top:16px}' +
        'button{flex:1;padding:12px 14px;border-radius:10px;border:0;font-size:15px;font-weight:700;cursor:pointer}' +
        '.pri{background:linear-gradient(135deg,#aa5cc3,#00a4dc);color:#fff}' +
        '.sec{background:#1d2638;color:#dce5f5;border:1px solid #303f5c}' +
        '.red{background:rgba(239,43,45,.18);color:#ff6b6d;border:1px solid rgba(239,43,45,.5)}' +
        '#msg{margin-top:14px;padding:10px 12px;border-radius:10px;font-size:13px;display:' + (statusMsg ? 'block' : 'none') + ';background:#1a2234;border:1px solid #2c3952}' +
        '.qc{margin-top:14px;padding:14px;border-radius:12px;background:#0b101b;border:1px solid #2c3952;text-align:center;display:none}' +
        '.qcode{font-size:34px;font-weight:800;letter-spacing:8px;color:#00a4dc;margin:8px 0}' +
        '</style></head><body><div class="card">' +
        '<h1>Mordfin</h1><div class="sub">Jellyfin Client for BMW MGU</div>' +
        '<div class="badge ' + (signed ? 'ok' : 'warn') + '">' +
        (signed ? ('Connected: ' + escapeHtml(d.username) + ' @ ' + escapeHtml(d.serverName || d.serverUrl)) : 'Not signed in') +
        '</div>' +
        '<label>Jellyfin Server URL</label>' +
        '<input id="url" type="url" placeholder="http://192.168.1.50:8096" value="' + escapeHtml(d.serverUrl) + '">' +
        '<label>Username</label>' +
        '<input id="user" type="text" autocomplete="username" placeholder="Username" value="' + escapeHtml(d.username) + '">' +
        '<label>Password</label>' +
        '<input id="pass" type="password" autocomplete="current-password" placeholder="Password">' +
        '<div class="row">' +
        '<button class="sec" onclick="act(\'test\')">Test Server</button>' +
        '<button class="pri" onclick="act(\'login\')">Sign In</button>' +
        '</div>' +
        '<div class="row">' +
        '<button class="sec" onclick="startQc()">Quick Connect</button>' +
        (signed ? '<button class="red" onclick="act(\'signout\')">Sign Out</button>' : '') +
        '</div>' +
        '<div id="qc" class="qc"><div>Enter this code in Jellyfin &rarr; Quick Connect:</div><div id="qcode" class="qcode">------</div><div id="qst" style="font-size:12px;color:#8b9bb6">Waiting for approval...</div></div>' +
        '<div id="msg">' + escapeHtml(statusMsg || '') + '</div>' +
        '</div><script>' +
        'function show(t){var m=document.getElementById("msg");m.style.display="block";m.textContent=t;}' +
        'function payload(){return {serverUrl:document.getElementById("url").value.trim(),username:document.getElementById("user").value.trim(),password:document.getElementById("pass").value};}' +
        'function act(a){show("Working...");fetch("/api/"+a,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload())}).then(r=>r.json()).then(d=>{show(d.message||(d.ok?"Done":"Failed"));if(d.reload)setTimeout(()=>location.reload(),900);}).catch(e=>show("Error: "+e));}' +
        'var qt=null;function startQc(){var p=payload();if(!p.serverUrl){show("Enter Server URL first");return;}show("Requesting Quick Connect...");fetch("/api/qc/start",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(p)}).then(r=>r.json()).then(d=>{if(!d.ok){show(d.message||"Quick Connect failed");return;}document.getElementById("qc").style.display="block";document.getElementById("qcode").textContent=d.code;show("Approve code "+d.code+" in Jellyfin");if(qt)clearInterval(qt);qt=setInterval(()=>{fetch("/api/qc/poll",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({serverUrl:p.serverUrl,secret:d.secret})}).then(r=>r.json()).then(x=>{if(x.authenticated){clearInterval(qt);document.getElementById("qst").textContent="Approved!";show("Signed in as "+x.username);setTimeout(()=>location.reload(),900);}});},2500);}).catch(e=>show("Error: "+e));}' +
        '</script></body></html>';
}

function readJsonBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        let len = 0;
        req.on('data', (c) => {
            len += c.length;
            if (len < 65536) chunks.push(c);
        });
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve({}); }
        });
        req.on('error', () => resolve({}));
    });
}

class SetupServer {
    constructor(cfg, jf, log, onAuthChanged) {
        this.cfg = cfg;
        this.jf = jf;
        this.log = log || { info: () => {}, warn: () => {} };
        this.onAuthChanged = onAuthChanged || (() => {});
        this.server = null;
        this.port = cfg.data.setupPort || 8097;
        this.running = false;
        this.error = '';
    }

    url() {
        const ips = pickLocalIps();
        const host = ips.length ? ips[0].address : '127.0.0.1';
        return 'http://' + host + ':' + this.port;
    }

    allUrls() {
        const ips = pickLocalIps();
        if (!ips.length) return ['http://127.0.0.1:' + this.port];
        return ips.slice(0, 3).map((x) => 'http://' + x.address + ':' + this.port + ' (' + x.name + ')');
    }

    start() {
        if (this.server) return;
        this.error = '';
        const srv = http.createServer((req, res) => this._handle(req, res));
        srv.on('error', (e) => {
            this.running = false;
            this.error = e && e.message ? e.message : String(e);
            this.log.warn('setup_server: ' + this.error);
        });
        try {
            srv.listen(this.port, '0.0.0.0', () => {
                this.running = true;
                this.log.info('setup_server: listening on ' + this.url());
            });
            this.server = srv;
        } catch (e) {
            this.error = e && e.message ? e.message : String(e);
            this.log.warn('setup_server listen failed: ' + this.error);
        }
    }

    stop() {
        if (!this.server) return;
        try { this.server.close(); } catch (e) {}
        this.server = null;
        this.running = false;
    }

    _json(res, status, obj) {
        const body = JSON.stringify(obj);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
        res.end(body);
    }

    async _handle(req, res) {
        const u = (req.url || '/').split('?')[0];
        if (req.method === 'GET' && (u === '/' || u === '/index.html')) {
            const html = renderHtml(this.cfg, '');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(html);
            return;
        }
        if (req.method === 'GET' && u === '/api/status') {
            return this._json(res, 200, {
                ok: true,
                authenticated: this.cfg.isAuthenticated(),
                serverUrl: this.cfg.data.serverUrl,
                serverName: this.cfg.data.serverName,
                username: this.cfg.data.username,
            });
        }
        if (req.method === 'POST' && u === '/api/test') {
            const body = await readJsonBody(req);
            const url = normalizeServerUrl(body.serverUrl);
            if (!url) return this._json(res, 400, { ok: false, message: 'Enter a Jellyfin server URL' });
            try {
                const info = await this.jf.ping(url);
                this.cfg.setServer(url, info);
                return this._json(res, 200, { ok: true, message: 'Reached ' + (info.ServerName || 'Jellyfin') + ' v' + (info.Version || '?'), info });
            } catch (e) {
                return this._json(res, 200, { ok: false, message: 'Cannot reach server: ' + (e && e.message || e) });
            }
        }
        if (req.method === 'POST' && u === '/api/login') {
            const body = await readJsonBody(req);
            const url = normalizeServerUrl(body.serverUrl);
            if (!url || !body.username) return this._json(res, 400, { ok: false, message: 'Server URL and Username are required' });
            try {
                const auth = await this.jf.authenticateByName(url, body.username, body.password || '');
                this.onAuthChanged('login');
                return this._json(res, 200, { ok: true, reload: true, message: 'Signed in as ' + auth.User.Name });
            } catch (e) {
                return this._json(res, 200, { ok: false, message: 'Sign in failed: ' + (e && e.message || e) });
            }
        }
        if (req.method === 'POST' && u === '/api/signout') {
            this.cfg.signOut();
            this.onAuthChanged('signout');
            return this._json(res, 200, { ok: true, reload: true, message: 'Signed out' });
        }
        if (req.method === 'POST' && u === '/api/qc/start') {
            const body = await readJsonBody(req);
            const url = normalizeServerUrl(body.serverUrl);
            if (!url) return this._json(res, 400, { ok: false, message: 'Server URL required' });
            try {
                const qc = await this.jf.quickConnectInitiate(url);
                this.cfg.setServer(url);
                return this._json(res, 200, { ok: true, code: qc.code, secret: qc.secret });
            } catch (e) {
                return this._json(res, 200, { ok: false, message: 'Quick Connect error: ' + (e && e.message || e) });
            }
        }
        if (req.method === 'POST' && u === '/api/qc/poll') {
            const body = await readJsonBody(req);
            try {
                const st = await this.jf.quickConnectCheck(body.serverUrl, body.secret);
                if (st.authenticated) {
                    this.onAuthChanged('login');
                    return this._json(res, 200, { ok: true, authenticated: true, username: this.cfg.data.username });
                }
                return this._json(res, 200, { ok: true, authenticated: false });
            } catch (e) {
                return this._json(res, 200, { ok: false, authenticated: false, message: e && e.message || String(e) });
            }
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
    }
}

module.exports = { SetupServer, pickLocalIps };
