'use strict';
/**
 * test_mordfin.js - End-to-end tests for Mordfin (Jellyfin client for BMW MGU)
 * and the new mgu-render/1 video/picture kit runtime support.
 *
 * Run:
 *   node kit/tools/test_mordfin.js
 */
const assert = require('assert');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { Canvas } = require(path.join(ROOT, 'kit', 'runtime', 'canvas'));
const rec = require(path.join(ROOT, 'kit', 'runtime', 'record'));
const { RenderClient } = require(path.join(ROOT, 'kit', 'runtime', 'renderd'));

// Allow apps/mordfin modules to resolve ./kit/* by setting NODE_PATH or testing built dist/mordfin
const STAGE_JS = path.join(ROOT, 'dist', 'mordfin', 'source', 'javascript');
const SRC_DIR = fs.existsSync(path.join(STAGE_JS, 'kit', 'record.js')) ? STAGE_JS : null;

const { MordfinConfig, normalizeServerUrl } = require(path.join(ROOT, 'apps', 'mordfin', 'config'));
const { MguUplink, StreamBridge, encodeDnsQuery, parseDnsResponse } = require(path.join(ROOT, 'apps', 'mordfin', 'uplink'));
const { JellyfinClient, fmtTime, fmtDuration } = require(path.join(ROOT, 'apps', 'mordfin', 'jellyfin'));
const { SetupServer } = require(path.join(ROOT, 'apps', 'mordfin', 'setup_server'));
const { MgvfWriter, MordfinPlayer, MGVF_MAGIC, MGVF_HEADER_BYTES } = require(path.join(ROOT, 'apps', 'mordfin', 'player'));
const { DemoProvider } = require(path.join(ROOT, 'apps', 'mordfin', 'demo'));

let passed = 0;
async function test(name, fn) {
    try {
        await fn();
        console.log('  PASS  ' + name);
        passed++;
    } catch (e) {
        console.error('  FAIL  ' + name + ': ' + (e && e.stack || e));
        process.exitCode = 1;
    }
}

function u32(...a) { return Buffer.from(new Uint32Array(a).buffer); }
function wireMsg(type, payload) {
    const p = payload || Buffer.alloc(0);
    const b = Buffer.alloc(8 + p.length + ((4 - (p.length & 3)) & 3));
    b.writeUInt32LE(type, 0); b.writeUInt32LE(b.length - 8, 4); p.copy(b, 8);
    return b;
}

function httpJson(port, method, urlPath, bodyObj) {
    return new Promise((resolve, reject) => {
        const body = bodyObj ? JSON.stringify(bodyObj) : null;
        const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {};
        const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try { resolve({ status: res.statusCode, json: JSON.parse(raw), text: raw }); }
                catch (e) { resolve({ status: res.statusCode, json: null, text: raw }); }
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

(async () => {
    console.log('Running Mordfin test suite...');

    await test('config: normalize URL, persistence, session, recent searches, resume cache', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-cfg-'));
        assert.strictEqual(normalizeServerUrl('192.168.1.10:8096/'), 'http://192.168.1.10:8096');
        assert.strictEqual(normalizeServerUrl('https://jf.example.com///'), 'https://jf.example.com');
        const c = new MordfinConfig(tmp);
        assert.strictEqual(c.isAuthenticated(), false);
        c.setSession('10.0.0.5:8096', { AccessToken: 'tok123', User: { Id: 'u1', Name: 'Alex' } }, { ServerName: 'HomeJF', Version: '10.9.11' });
        assert.strictEqual(c.isAuthenticated(), true);
        c.addRecentSearch('Matrix');
        c.setResume('item-1', 120, 3600);
        // Reload from disk
        const c2 = new MordfinConfig(tmp);
        assert.strictEqual(c2.data.serverUrl, 'http://10.0.0.5:8096');
        assert.strictEqual(c2.data.username, 'Alex');
        assert.strictEqual(c2.data.serverName, 'HomeJF');
        assert.strictEqual(c2.getResume('item-1'), 120);
        assert.deepStrictEqual(c2.data.recentSearches, ['Matrix']);
        // Near-end clears resume
        c2.setResume('item-1', 3592, 3600);
        assert.strictEqual(c2.getResume('item-1'), 0);
        c2.signOut();
        assert.strictEqual(c2.isAuthenticated(), false);
    });

    await test('record + renderd: native MI_IMAGE (picture) and MI_VIDEO (video) wire framing', async () => {
        const sockPath = process.platform === 'win32'
            ? '\\\\.\\pipe\\mordfin-test-' + process.pid
            : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-sock-')), 'r.sock');
        const seen = [];
        const srv = net.createServer((s) => {
            let buf = Buffer.alloc(0);
            s.on('data', (d) => {
                buf = Buffer.concat([buf, d]);
                while (buf.length >= 8) {
                    const type = buf.readUInt32LE(0), len = buf.readUInt32LE(4);
                    if (buf.length < 8 + len) break;
                    const body = buf.slice(8, 8 + len);
                    buf = buf.slice(8 + len);
                    seen.push({ type, body });
                    if (type === 1) {
                        // X_READY with touch|controller|front|pixmap|video (1|2|4|8|16 = 31)
                        s.write(wireMsg(0x4d520101, u32(1, 1, 31, 0, 0, 0, 0, 108, 82, 1790, 638, 2048, 60000)));
                        s.write(wireMsg(101, u32(4, 1920, 720, 1)));
                    }
                }
            });
        });
        await new Promise((res) => srv.listen(sockPath, res));
        const gpu = new RenderClient('mordfin', { info() {}, warn() {} }, { socket: sockPath, native: true });
        await new Promise((res) => { gpu.on('ready', res); gpu.connect(); });
        assert.strictEqual(gpu.native, true);
        assert.strictEqual(gpu.info.video, true);

        gpu.place({ x: 0, y: 0, w: 1920, h: 720, scale: 1, ox: 0, oy: 0 });
        gpu.video(1, '/dev/shm/mgu-video-mordfin');
        rec.setPicture(77, 2, 2, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 255, 255, 255, 255]));
        const r = new rec.Recorder(1600, 520);
        r.picture(77, 10, 20, 100, 150, 8);
        r.video(1, 24, 44, 1552, 468, 12);
        gpu.frame(r);

        await new Promise((res) => setTimeout(res, 100));
        const vidMsg = seen.find((m) => m.type === 13);
        const imgMsg = seen.find((m) => m.type === 10);
        const frmMsg = seen.find((m) => m.type === 7);
        assert(vidMsg, 'MI_VIDEO (13) sent');
        assert.strictEqual(vidMsg.body.readUInt32LE(0), 1);
        assert(vidMsg.body.slice(4).toString('utf8').indexOf('/dev/shm/mgu-video-mordfin') === 0);
        assert(imgMsg, 'MI_IMAGE (10) sent');
        assert.strictEqual(imgMsg.body.readUInt32LE(0), 77);
        assert.strictEqual(imgMsg.body.readUInt32LE(4), 2);
        assert.strictEqual(imgMsg.body.readUInt32LE(8), 2);
        // Premultiplied alpha check on pixel 1 (0, 255, 0, 128 -> g = 128)
        assert.strictEqual(imgMsg.body[12 + 5], 128);
        assert(frmMsg, 'FRAME (7) sent');
        // Verify OP_IMAGE (18) + OP_VIDEO (19) words
        const fw = new Uint32Array(frmMsg.body.buffer, frmMsg.body.byteOffset, frmMsg.body.byteLength / 4);
        assert.strictEqual(fw[0], 18);
        assert.strictEqual(fw[6], 77);
        assert.strictEqual(fw[7], 19);
        assert.strictEqual(fw[13], 1);

        // Software fallback play() must handle both OP.IMAGE (native) and OP.VIDEO cleanly
        const soft = new Canvas(1600, 520);
        rec.play(r.words(), soft);
        assert.strictEqual(soft.d[(25 * 1600 + 15) * 4], 255); // red pixel drawn from picture 77

        gpu.close();
        srv.close();
    });

    await test('player: MgvfWriter exact 64-byte header and triple-buffered I420 slots', () => {
        const tmpFile = path.join(os.tmpdir(), 'mordfin-mgvf-' + process.pid + '.bin');
        const w = new MgvfWriter(tmpFile);
        assert.strictEqual(w.open(64, 32, 1), true);
        const fsz = 64 * 32 * 3 / 2;
        const st = fs.statSync(tmpFile);
        assert.strictEqual(st.size, MGVF_HEADER_BYTES + 3 * fsz);

        const f1 = Buffer.alloc(fsz, 0x41);
        const f2 = Buffer.alloc(fsz, 0x52);
        assert.strictEqual(w.writeFrame(f1), true);
        assert.strictEqual(w.writeFrame(f2), true);

        const raw = fs.readFileSync(tmpFile);
        assert.strictEqual(raw.readUInt32LE(0), MGVF_MAGIC);
        assert.strictEqual(raw.readUInt32LE(4), 1);  // version
        assert.strictEqual(raw.readUInt32LE(8), 64); // width
        assert.strictEqual(raw.readUInt32LE(12), 32);// height
        assert.strictEqual(raw.readUInt32LE(16), 2); // seq = 2
        assert.strictEqual(raw.readUInt32LE(20), 2); // slot = 2
        assert.strictEqual(raw.readUInt32LE(24), 3); // nslot = 3
        assert.strictEqual(raw.readUInt32LE(28), 1); // BT.709
        // Slot 1 has f1 (0x41), slot 2 has f2 (0x52)
        assert.strictEqual(raw[MGVF_HEADER_BYTES + 1 * fsz], 0x41);
        assert.strictEqual(raw[MGVF_HEADER_BYTES + 2 * fsz], 0x52);
        w.unlink();
        assert.strictEqual(fs.existsSync(tmpFile), false);
    });

    await test('player: parked-only driving safety gate switches video to audio-only driving mode', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-pl-'));
        const cfg = new MordfinConfig(tmp);
        const jf = new JellyfinClient(cfg);
        const settingsMap = { videoQuality: '720p', maxBitrate: '4000000', audioOutput: 'auto', transcode: 'auto' };
        const fakeCtx = { log: { info() {}, warn() {}, error() {} }, settings: { get: (k) => settingsMap[k] }, video() {} };
        const player = new MordfinPlayer(fakeCtx, cfg, jf);

        return DemoProvider.getItems({ parentId: 'demo-movies' }).then((res) => {
            const movie = res.items[0];
            player.play(movie, { queue: res.items, index: 0, startSec: 120 });
            assert.strictEqual(player.state, 'playing');
            assert.strictEqual(player.audioOnly, false);
            assert.strictEqual(player.drivingLocked, false);

            // Car starts moving -> automatic Audio-Only Driving Mode!
            player.setDrivingState(true, true);
            assert.strictEqual(player.drivingLocked, true);
            assert.strictEqual(player.audioOnly, true);
            assert.strictEqual(player.state, 'playing');
            assert(player.positionSec >= 120);

            // Car parks again -> unlocks video toggle
            player.setDrivingState(false, true);
            assert.strictEqual(player.drivingLocked, false);
            player.stop();
        });
    });

    await test('jellyfin + setup_server: live REST API, Quick Connect, stream URLs, phone setup portal', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-jf-'));
        let qcApproved = false;
        const reported = [];
        const mockJf = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
                const u = req.url.split('?')[0];
                const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
                if (u === '/System/Info/Public') return send(200, { ServerName: 'MordServer', Version: '10.10.0', Id: 'srv1' });
                if (u === '/Users/AuthenticateByName') {
                    if (body.Username === 'mord' && body.Pw === 'secret') return send(200, { AccessToken: 'AT_999', User: { Id: 'U_42', Name: 'mord' } });
                    return send(401, { error: 'bad creds' });
                }
                if (u === '/QuickConnect/Initiate') return send(200, { Secret: 'SEC_77', Code: '482910' });
                if (u === '/QuickConnect/Connect') return send(200, { Authenticated: qcApproved });
                if (u === '/Users/AuthenticateWithQuickConnect') return send(200, { AccessToken: 'AT_QC', User: { Id: 'U_QC', Name: 'quickuser' } });
                if (u === '/Users/U_42/Views') return send(200, { Items: [{ Id: 'v1', Name: 'Movies', CollectionType: 'movies', Type: 'CollectionFolder' }] });
                if (u === '/Users/U_42/Items') return send(200, { Items: [{ Id: 'm1', Name: 'Inception', Type: 'Movie', RunTimeTicks: 88800000000 }], TotalRecordCount: 1 });
                if (u.indexOf('/Sessions/Playing') === 0) { reported.push(u); return send(204, ''); }
                send(404, { error: 'not found' });
            });
        });
        await new Promise((res) => mockJf.listen(0, '127.0.0.1', res));
        const jfPort = mockJf.address().port;
        const jfUrl = 'http://127.0.0.1:' + jfPort;

        const cfg = new MordfinConfig(tmp);
        cfg.data.setupPort = 0; // ephemeral port
        const jf = new JellyfinClient(cfg);

        const info = await jf.ping(jfUrl);
        assert.strictEqual(info.ServerName, 'MordServer');

        await jf.authenticateByName(jfUrl, 'mord', 'secret');
        assert.strictEqual(cfg.isAuthenticated(), true);
        const views = await jf.getViews();
        assert.strictEqual(views.length, 1);
        const items = await jf.getItems({ parentId: 'v1' });
        assert.strictEqual(items.items[0].Name, 'Inception');

        const vidUrl = jf.streamUrl(items.items[0], { quality: '720p', maxBitrate: '4000000', startSec: 90 });
        assert(vidUrl.indexOf('/Videos/m1/stream.mp4?') > 0 && vidUrl.indexOf('MaxWidth=1280') > 0 && vidUrl.indexOf('StartTimeTicks=900000000') > 0);
        const audUrl = jf.streamUrl(items.items[0], { audioOnly: true, startSec: 90 });
        assert(audUrl.indexOf('/Audio/m1/stream.aac?') > 0);

        await jf.reportPlaybackStart(items.items[0], 0, false);
        await jf.reportPlaybackStopped(items.items[0], 45);
        assert.strictEqual(reported.length, 2);

        // Phone Setup Server test + Quick Connect flow
        const setup = new SetupServer(cfg, jf);
        setup.port = 0;
        setup.start();
        await new Promise((res) => setup.server.once('listening', res));
        const sp = setup.server.address().port;

        const pageRes = await httpJson(sp, 'GET', '/');
        assert.strictEqual(pageRes.status, 200);
        assert(pageRes.text.indexOf('Mordfin Setup') > 0);

        const qcStart = await httpJson(sp, 'POST', '/api/qc/start', { serverUrl: jfUrl });
        assert.strictEqual(qcStart.json.ok, true);
        assert.strictEqual(qcStart.json.code, '482910');

        const qcPoll1 = await httpJson(sp, 'POST', '/api/qc/poll', { serverUrl: jfUrl, secret: qcStart.json.secret });
        assert.strictEqual(qcPoll1.json.authenticated, false);

        qcApproved = true;
        const qcPoll2 = await httpJson(sp, 'POST', '/api/qc/poll', { serverUrl: jfUrl, secret: qcStart.json.secret });
        assert.strictEqual(qcPoll2.json.authenticated, true);
        assert.strictEqual(cfg.data.username, 'quickuser');

        setup.stop();
        mockJf.close();
    });

    await test('art: pure-JS PNG decoder round-trip (RGB/RGBA)', () => {
        if (!SRC_DIR) {
            console.log('    (skipping art round-trip until dist/mordfin is built)');
            return;
        }
        const { decodePng } = require(path.join(SRC_DIR, 'art'));
        const cv = new Canvas(16, 12);
        cv.clear('#112233');
        cv.fillRect(2, 3, 6, 4, '#00a4dc');
        const png = cv.png();
        const dec = decodePng(png);
        assert(dec, 'decoded PNG');
        assert.strictEqual(dec.w, 16);
        assert.strictEqual(dec.h, 12);
        // Check background pixel (0,0) = #112233
        assert.strictEqual(dec.data[0], 0x11);
        assert.strictEqual(dec.data[1], 0x22);
        assert.strictEqual(dec.data[2], 0x33);
        // Check cyan rect pixel (4,4) = #00a4dc
        const off = (4 * 16 + 4) * 4;
        assert.strictEqual(dec.data[off], 0x00);
        assert.strictEqual(dec.data[off + 1], 0xa4);
        assert.strictEqual(dec.data[off + 2], 0xdc);
    });

    await test('uplink: mgu-uplink UDP DNS resolver, lease cache, offline check, and StreamBridge', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-up-'));
        const leaseFile = path.join(tmp, 'uplink.json');
        const statusFile = path.join(tmp, 'status.json');

        // Start a mock RFC 1035 UDP DNS server returning 203.0.113.42 for jelly.mordco.com
        const dnsSrv = dgram.createSocket('udp4');
        let dnsHits = 0;
        dnsSrv.on('message', (msg, rinfo) => {
            dnsHits++;
            const txId = msg.readUInt16BE(0);
            // Echo header with QR=1, RA=1, ANCOUNT=1 + question + compressed pointer answer (203.0.113.42)
            const qSection = msg.slice(12);
            const hdr = Buffer.alloc(12);
            hdr.writeUInt16BE(txId, 0);
            hdr.writeUInt16BE(0x8180, 2);
            hdr.writeUInt16BE(1, 4);
            hdr.writeUInt16BE(1, 6);
            const ans = Buffer.from([
                0xc0, 0x0c,             // pointer to QNAME at offset 12
                0x00, 0x01, 0x00, 0x01, // TYPE=A, CLASS=IN
                0x00, 0x00, 0x00, 0x3c, // TTL=60
                0x00, 0x04,             // RDLENGTH=4
                203, 0, 113, 42,        // 203.0.113.42
            ]);
            const resp = Buffer.concat([hdr, qSection, ans]);
            dnsSrv.send(resp, 0, resp.length, rinfo.port, rinfo.address);
        });
        await new Promise((res) => dnsSrv.bind(0, '127.0.0.1', res));
        const dnsPort = dnsSrv.address().port;

        // Offline state: status.json exists without uplink.json
        fs.writeFileSync(statusFile, JSON.stringify({ state: 'idle', kind: 'wifi' }));
        const up = new MguUplink(tmp, null, { appLeaseFile: leaseFile, sharedLeaseFile: path.join(tmp, 'none'), statusFile, dnsPort });
        assert.strictEqual(up.summary().online, false);
        let offlineErr = null;
        try { await up.resolve4('jelly.mordco.com'); } catch (e) { offlineErr = e; }
        assert(offlineErr && /offline/i.test(offlineErr.message), 'offline error reported');

        // Online state: write uplink.json lease
        fs.writeFileSync(leaseFile, JSON.stringify({
            interface: 'wlan1',
            ip: '127.0.0.1',
            prefix: 24,
            router: '127.0.0.1',
            dns: ['127.0.0.1'],
            dnsSource: '127.0.0.1',
            updated: '2026-12-29T00:00:01Z',
        }));
        assert.strictEqual(up.summary().online, true);
        const ips = await up.resolve4('jelly.mordco.com');
        assert.deepStrictEqual(ips, ['203.0.113.42']);
        assert.strictEqual(dnsHits, 1);

        // Cached hit on lookup()
        const looked = await new Promise((res, rej) => up.lookup('jelly.mordco.com', {}, (e, ip, fam) => (e ? rej(e) : res([ip, fam]))));
        assert.deepStrictEqual(looked, ['203.0.113.42', 4]);
        assert.strictEqual(dnsHits, 1);

        // StreamBridge test against a local mock media server
        const mediaSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            res.end('FAKE_MP4_STREAM_DATA');
        });
        await new Promise((res) => mediaSrv.listen(0, '127.0.0.1', res));
        const mediaPort = mediaSrv.address().port;
        const bridge = new StreamBridge(up, true);
        const localUrl = await bridge.start('http://127.0.0.1:' + mediaPort + '/Videos/m1/stream.mp4');
        const body = await new Promise((res, rej) => {
            http.get(localUrl, (r) => {
                const chunks = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
            }).on('error', rej);
        });
        assert.strictEqual(body, 'FAKE_MP4_STREAM_DATA');

        bridge.stop();
        mediaSrv.close();
        dnsSrv.close();
    });

    await test('build: dist/mordfin/source/package.json declares mguInternet: true', () => {
        const pkgFile = path.join(ROOT, 'dist', 'mordfin', 'source', 'package.json');
        if (!fs.existsSync(pkgFile)) return;
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        assert.strictEqual(pkg.mguInternet, true, 'package.json must have mguInternet: true for mgu-uplink');
    });

    await test('formatters: fmtTime and fmtDuration', () => {
        assert.strictEqual(fmtTime(65), '1:05');
        assert.strictEqual(fmtTime(3661), '1:01:01');
        assert.strictEqual(fmtDuration(5400 * 10000000), '1h 30m');
    });

    console.log('Mordfin tests complete: ' + passed + ' passed.');
})();
