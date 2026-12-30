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
const fonts = require(path.join(ROOT, 'kit', 'runtime', 'fonts'));
const rec = require(path.join(ROOT, 'kit', 'runtime', 'record'));
const { RenderClient } = require(path.join(ROOT, 'kit', 'runtime', 'renderd'));

// Allow apps/mordfin modules to resolve ./kit/* by setting NODE_PATH or testing built dist/mordfin
const STAGE_JS = path.join(ROOT, 'dist', 'mordfin', 'source', 'javascript');
const SRC_DIR = fs.existsSync(path.join(STAGE_JS, 'kit', 'record.js')) ? STAGE_JS : null;

const { MordfinConfig, normalizeServerUrl } = require(path.join(ROOT, 'apps', 'mordfin', 'config'));
const { MguUplink, StreamBridge, encodeDnsQuery, parseDnsResponse } = require(path.join(ROOT, 'apps', 'mordfin', 'uplink'));
const { JellyfinClient, fmtTime, fmtDuration } = require(path.join(ROOT, 'apps', 'mordfin', 'jellyfin'));
const { SetupServer } = require(path.join(ROOT, 'apps', 'mordfin', 'setup_server'));
const { MgvfWriter, MordfinPlayer, extractMediaTracks, MGVF_MAGIC, MGVF_HEADER_BYTES } = require(path.join(ROOT, 'apps', 'mordfin', 'player'));
const { TsH264Demuxer, splitAnnexBNals } = require(path.join(ROOT, 'apps', 'mordfin', 'ts_demux'));
const { BmwAudioPlayer, Mp3FrameChunker, buildId3v23Tag, SOURCE_ID, SINK_ID } = require(path.join(ROOT, 'apps', 'mordfin', 'bmw_audio'));
const tinyh264 = require(path.join(ROOT, 'apps', 'mordfin', 'tinyh264_wasm'));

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

        const movie = { Id: 'mov1', Name: 'Test Movie', Type: 'Movie', RunTimeTicks: 3600 * 10000000, _demo: true };
        player.play(movie, { queue: [movie], index: 0, startSec: 120 });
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

    await test('ts_demux: parses PAT/PMT/PES and extracts H.264 Annex-B NALUs with PTS', () => {
        // Build 3 valid 188-byte MPEG-TS packets: PAT (PID 0 -> PMT 0x100), PMT (PID 0x100 -> H.264 0x101), Video PES (PID 0x101)
        const mkPkt = (pid, pusi, payload) => {
            const p = Buffer.alloc(188, 0xff);
            p[0] = 0x47;
            p[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
            p[2] = pid & 0xff;
            p[3] = 0x10; // payload only
            payload.copy(p, 4);
            return p;
        };
        const pat = Buffer.from([0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0]);
        const pmt = Buffer.from([0x00, 0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00, 0x1b, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0]);
        // Video PES with PTS = 90000 (1000 ms): 0010 000 1 | 00000010 | 1011111 1 | 00100110 | 0000000 1 -> let's encode PTS=90000 cleanly
        const pts90k = 90000;
        const ptsBytes = Buffer.from([
            0x21 | (((pts90k / 1073741824) & 0x07) << 1),
            ((pts90k >> 22) & 0xff),
            0x01 | (((pts90k >> 15) & 0x7f) << 1),
            ((pts90k >> 7) & 0xff),
            0x01 | ((pts90k & 0x7f) << 1),
        ]);
        const nalsRaw = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
        const pes = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5]), ptsBytes, nalsRaw]);

        const stream = Buffer.concat([mkPkt(0, true, pat), mkPkt(0x100, true, pmt), mkPkt(0x101, true, pes)]);
        const aus = [];
        const demux = new TsH264Demuxer((nals, ptsMs) => aus.push({ nals, ptsMs }));
        // Feed in tiny uneven chunks to test packet reassembly
        for (let i = 0; i < stream.length; i += 37) demux.push(stream.slice(i, i + 37));
        demux.flush();

        assert.strictEqual(demux.pmtPid, 0x100);
        assert.strictEqual(demux.videoPid, 0x101);
        assert.strictEqual(aus.length, 1);
        assert.strictEqual(aus[0].nals.length, 3);
        assert.strictEqual(aus[0].nals[0][4] & 0x1f, 7); // SPS
        assert.strictEqual(aus[0].nals[1][4] & 0x1f, 8); // PPS
        assert.strictEqual(aus[0].nals[2][4] & 0x1f, 5); // IDR
        assert.strictEqual(aus[0].ptsMs, 0); // first PTS normalized to 0
        assert.strictEqual(splitAnnexBNals(nalsRaw).length, 3);
    });

    await test('tinyh264_wasm: instantiates WASM H.264 decoder and allocates/releases cleanly', async () => {
        const mod = await tinyh264.loadModule();
        let ready = false;
        const dec = new tinyh264.TinyH264Decoder(mod, () => { ready = true; });
        assert(dec.pStorage > 0, 'decoder allocated');
        // Feed minimal valid Baseline SPS + PPS (no crash)
        dec.decode(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x0a, 0xd9, 0x0f, 0x88, 0x40]));
        dec.decode(new Uint8Array([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]));
        dec.release();
        assert.strictEqual(dec.pStorage, 0);
        void ready;
    });

    await test('bmw_audio: SOME/IP CommandControl connect/disconnect + MediaPlayer playFile/pause/resume/stop', async () => {
        const calls = [];
        const subs = {};
        let connectCalls = 0;
        const mockSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({ iface, isAvailable: async () => true, getValue: async () => [{ mainConnectionID: 9, sourceID: SOURCE_ID, sinkID: SINK_ID }] }),
            on: async (p, name, fn) => { subs[name] = fn; },
            call: async (p, method, params) => {
                calls.push({ iface: p.iface, method, params });
                if (method === 'connect') {
                    connectCalls++;
                    if (connectCalls === 1) return { mainConnectionID: 0, amError: 'E_ALREADY_EXISTS' };
                    return { mainConnectionID: 42, amError: 'E_OK' };
                }
                if (method === 'disconnect') return { amError: 'E_OK' };
                if (method === 'playFile') {
                    assert(fs.existsSync(params.path), 'audio file exists on disk for mediaengine');
                    setTimeout(() => { if (subs.currentItemTime) subs.currentItemTime({ elapsed: 1500, total: 60000 }); }, 15);
                    return { EntError: 'OK' };
                }
                return { EntError: 'OK' };
            },
        };
        const mp3Srv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            res.end(Buffer.alloc(32768, 0xaa));
        });
        await new Promise((res) => mp3Srv.listen(0, '127.0.0.1', res));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-bmwa-'));
        let gotTime = 0;
        const aud = new BmwAudioPlayer({ log: { info() {}, warn() {}, error() {} }, signals: mockSignals }, null, {
            tmpDir,
            onTime: (ms) => { gotTime = ms; },
        });
        await aud.playUrl('http://127.0.0.1:' + mp3Srv.address().port + '/audio.mp3', 10, 'mp3');
        await new Promise((res) => setTimeout(res, 40));
        assert.strictEqual(gotTime, 11500); // 10s offset + 1500ms elapsed
        assert(calls.some((c) => c.method === 'disconnect' && c.params.mainConnectionID === 9), 'swept leftover connection');
        assert(calls.some((c) => c.method === 'playFile'), 'called MediaPlayer.playFile');

        await aud.pause();
        assert(calls.some((c) => c.method === 'sendButtonEvent' && c.params.button === 'STOP'), 'pause sent STOP');
        await aud.resume();
        assert(calls.some((c) => c.method === 'setTime' && c.params.newTimeElapsed === 1500), 'resume sought to paused position');
        await aud.stop();
        assert(calls.some((c) => c.method === 'disconnect' && c.params.mainConnectionID === 42), 'stop disconnected AudioManager');
        mp3Srv.close();
    });

    await test('seek: unique PlaySessionId per seek, Static=false, ActiveEncodings cleanup, no BMW stop/play race', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-seek-'));
        const reqs = [];
        const deletedSessions = [];
        const mockJf = http.createServer((req, res) => {
            const urlObj = require('url').parse(req.url, true);
            reqs.push({ method: req.method, pathname: urlObj.pathname, query: urlObj.query });
            if (req.method === 'DELETE' && urlObj.pathname === '/Videos/ActiveEncodings') {
                deletedSessions.push(urlObj.query.playSessionId);
                res.writeHead(204);
                res.end();
                return;
            }
            if (urlObj.pathname.indexOf('/Audio/') === 0) {
                res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
                res.end(Buffer.alloc(32768, 0xbb));
                return;
            }
            if (urlObj.pathname.indexOf('/Videos/') === 0) {
                res.writeHead(200, { 'Content-Type': 'video/mp2t' });
                res.end(Buffer.alloc(188 * 4, 0x00));
                return;
            }
            res.writeHead(204);
            res.end();
        });
        await new Promise((res) => mockJf.listen(0, '127.0.0.1', res));
        const jfUrl = 'http://127.0.0.1:' + mockJf.address().port;

        const cfg = new MordfinConfig(tmp);
        cfg.setSession(jfUrl, { AccessToken: 'TOK', User: { Id: 'U1', Name: 'mord' } }, { ServerName: 'JF' });
        const jf = new JellyfinClient(cfg);
        const item = { Id: 'ep1', Name: 'Episode 1', Type: 'Episode', RunTimeTicks: 1260 * 10000000, MediaSources: [{ Id: 'ms1' }] };

        // 1. Verify audioMp3Url & wasmVideoTsUrl generate unique PlaySessionIds + Static=false + StartTimeTicks
        const uA1 = require('url').parse(jf.audioMp3Url(item, 0), true).query;
        const uA2 = require('url').parse(jf.audioMp3Url(item, 120), true).query;
        const uV1 = require('url').parse(jf.wasmVideoTsUrl(item, { startSec: 0 }), true).query;
        const uV2 = require('url').parse(jf.wasmVideoTsUrl(item, { startSec: 120 }), true).query;
        assert.strictEqual(uA2.Static, 'false');
        assert.strictEqual(uA2.Context, 'Streaming');
        assert.strictEqual(uA2.MediaSourceId, 'ms1');
        assert.strictEqual(uA2.EnableAudioVbrEncoding, 'false');
        assert.strictEqual(uA2.StartTimeTicks, String(120 * 10000000));
        assert.strictEqual(uV2.Static, 'false');
        assert.strictEqual(uV2.StartTimeTicks, String(120 * 10000000));
        assert.notStrictEqual(uA1.PlaySessionId, uA2.PlaySessionId, 'audio seek must get new PlaySessionId');
        assert.notStrictEqual(uV1.PlaySessionId, uV2.PlaySessionId, 'video seek must get new PlaySessionId');
        assert.notStrictEqual(uA2.PlaySessionId, uV2.PlaySessionId, 'audio & video must have distinct PlaySessionIds');

        // 2. Verify MordfinPlayer play -> seekTo(300) -> seekBy(30) sends fresh PlaySessionIds, StartTimeTicks,
        //    cleanly disconnects & reconnects CommandControl on stream restart, and uses fast in-file setTime when MP3 is downloaded
        const calls = [];
        const subs = {};
        let connectCount = 0;
        let disconnectCount = 0;
        let setTimeCalls = [];
        const mockSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({ iface, isAvailable: async () => true, getValue: async () => [] }),
            on: async (p, name, fn) => { subs[name] = fn; },
            call: async (p, method, params) => {
                calls.push({ iface: p.iface, method, params });
                if (method === 'connect') { connectCount++; return { mainConnectionID: 7 + connectCount, amError: 'E_OK' }; }
                if (method === 'disconnect') { disconnectCount++; return { amError: 'E_OK' }; }
                if (method === 'setTime') { setTimeCalls.push(params.newTimeElapsed); return { EntError: 'OK' }; }
                if (method === 'sendButtonEvent') {
                    await new Promise((r) => setTimeout(r, 10)); // simulate async SOME/IP latency
                    return { EntError: 'OK' };
                }
                if (method === 'playFile') {
                    assert(fs.existsSync(params.path), 'seek audio file must still exist when playFile runs');
                    return { EntError: 'OK' };
                }
                return { EntError: 'OK' };
            },
        };
        const settingsMap = { videoQuality: '720p', maxBitrate: '4000000', audioOutput: 'bmw', transcode: 'auto' };
        const fakeCtx = { log: { info() {}, warn() {}, error() {} }, settings: { get: (k) => settingsMap[k] }, signals: mockSignals, video() {} };
        const player = new MordfinPlayer(fakeCtx, cfg, jf);
        player.bmwAudio.connectSettleMs = 10;

        // Verify play -> seekTo(300) -> seekBy(30) on Video restarts both audio & video cleanly at StartTimeTicks,
        // and on Audio-Only / Music uses fast hardware setTime() inside the single closed song file!
        player.play(item, { startSec: 0 });
        await new Promise((r) => setTimeout(r, 140));
        if (subs.currentItemTime) subs.currentItemTime({ elapsed: 5000, total: 10000 });

        // Video seek to 300s -> triggers full clean STOP + disconnect + fresh connect + playFile
        player.seekTo(300);
        await new Promise((r) => setTimeout(r, 420));

        // Now switch to a Music track -> single closed file -> seekBy(+30) uses fast hardware setTime!
        const song = { Id: 'song1', Name: 'Song 1', Type: 'Audio', RunTimeTicks: 240 * 10000000 };
        player.play(song, { startSec: 0 });
        await new Promise((r) => setTimeout(r, 420));
        if (player.bmwAudio.activeChunk) player.bmwAudio.activeChunk.durMs = 240000;
        if (subs.currentItemTime) subs.currentItemTime({ elapsed: 2000, total: 240000 });
        const connectsBeforeFast = connectCount;
        player.seekBy(30);
        await new Promise((r) => setTimeout(r, 120));

        const audioReqs = reqs.filter((r) => r.pathname.indexOf('/Audio/') === 0);
        const videoReqs = reqs.filter((r) => r.pathname.indexOf('/Videos/ep1/stream.ts') === 0);
        assert(audioReqs.length >= 3, 'expected >=3 audio stream requests (video play + video seek + song play), got ' + audioReqs.length);
        assert(videoReqs.length >= 2, 'expected >=2 video stream requests (play + seek), got ' + videoReqs.length);

        // Every request must have a distinct PlaySessionId
        const allSids = audioReqs.concat(videoReqs).map((r) => r.query.PlaySessionId);
        assert.strictEqual(new Set(allSids).size, allSids.length, 'all audio/video PlaySessionIds must be unique across seeks');

        // Verify StartTimeTicks on the video seek (300s)
        assert.strictEqual(audioReqs[1].query.StartTimeTicks, String(300 * 10000000));
        assert.strictEqual(videoReqs[1].query.StartTimeTicks, String(300 * 10000000));

        // Verify previous encodings were cleaned up on Jellyfin
        assert(deletedSessions.length >= 3, 'expected ActiveEncodings cleanup for prior sessions, got ' + deletedSessions.length);

        // Verify full seek re-connected CommandControl cleanly
        assert(connectCount >= 2, 'full seek must establish fresh CommandControl connection, got ' + connectCount);
        assert(disconnectCount >= 1, 'full seek must disconnect prior CommandControl connection, got ' + disconnectCount);

        // Verify fast in-file seek on Music used hardware setTime() without reconnecting CommandControl
        assert.strictEqual(connectCount, connectsBeforeFast, 'fast in-file music seek must not reconnect CommandControl');
        assert(setTimeCalls.length === 1 && setTimeCalls[0] >= 30000 && setTimeCalls[0] <= 34000, 'fast in-file music seek must call setTime(~32000ms), got ' + JSON.stringify(setTimeCalls));

        // Also test explicit stop() immediately followed by playUrl() race guard
        const aud = player.bmwAudio;
        const stopP = aud.stop();
        const playP = aud.playUrl(jfUrl + '/Audio/ep1/stream.mp3?PlaySessionId=race1', 60, 'mp3');
        await Promise.all([stopP, playP]);
        assert(fs.existsSync(aud.currentFile), 'in-flight stop() must not delete new playUrl() file');

        player.stop();
        await new Promise((r) => setTimeout(r, 80));
        mockJf.close();
    });

    await test('bmw_audio v1.6: silent playFile auto-recovery watchdog & song resume-from-middle setTime', async () => {
        // 1. Silent-start auto-recovery watchdog: playFile returns OK but sends NO ticks -> PLAY nudge -> clean reconnect + playFile
        const wCalls = [];
        let wConnects = 0;
        let wPlayFiles = 0;
        const wSubs = {};
        const wSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({ iface, isAvailable: async () => true, getValue: async () => [] }),
            on: async (p, name, fn) => { wSubs[name] = fn; },
            call: async (p, method, params) => {
                wCalls.push({ method, params });
                if (method === 'connect') { wConnects++; return { mainConnectionID: 10 + wConnects, amError: 'E_OK' }; }
                if (method === 'disconnect') return { amError: 'E_OK' };
                if (method === 'playFile') { wPlayFiles++; return { EntError: 'OK' }; }
                return { EntError: 'OK' };
            },
        };
        const mkFrame = (fill) => {
            const b = Buffer.alloc(384, fill);
            b[0] = 0xff; b[1] = 0xfb; b[2] = 0x94; b[3] = 0x00; // 128 kbps 48kHz, 24ms each
            return b;
        };
        const songFrames = [];
        for (let i = 0; i < 400; i++) songFrames.push(mkFrame(0x22)); // 400 * 24ms = 9600ms
        const songBuf = Buffer.concat(songFrames);
        const mp3Srv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            res.end(songBuf);
        });
        await new Promise((r) => mp3Srv.listen(0, '127.0.0.1', r));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-wd-'));

        const aud = new BmwAudioPlayer({ log: { info() {}, warn() {}, error() {} }, signals: wSignals }, null, {
            tmpDir,
            connectSettleMs: 10,
            watchdogNudgeMs: 60,
            watchdogReconnectMs: 180,
        });
        await aud.playUrl('http://127.0.0.1:' + mp3Srv.address().port + '/silent.mp3', 0, 'mp3');
        await new Promise((r) => setTimeout(r, 550));
        assert(wCalls.some((c) => c.method === 'sendButtonEvent' && c.params.button === 'PLAY'), 'watchdog must send PLAY nudge when silent');
        assert(wConnects >= 2, 'watchdog must auto-reconnect CommandControl when still silent, got ' + wConnects);
        assert(wPlayFiles >= 2, 'watchdog must re-call playFile after auto-reconnect, got ' + wPlayFiles);
        await aud.stop();

        // 2. Song resumed from middle (startSec=4): requests StartTimeTicks=0 (not 4s!) and calls setTime(4000),
        //    and seekGuard ignores initial { elapsed: 0 } tick so Mordfin never resets to 0:00!
        const reqUrls = [];
        const songSrv = http.createServer((req, res) => {
            reqUrls.push(req.url);
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            res.end(songBuf);
        });
        await new Promise((r) => songSrv.listen(0, '127.0.0.1', r));

        const sCalls = [];
        const sSubs = {};
        const sSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({ iface, isAvailable: async () => true, getValue: async () => [] }),
            on: async (p, name, fn) => { sSubs[name] = fn; },
            call: async (p, method, params) => {
                sCalls.push({ method, params });
                if (method === 'connect') return { mainConnectionID: 77, amError: 'E_OK' };
                if (method === 'playFile') {
                    // Emit an initial elapsed=0 tick right after playFile (like BMW mediaengine does!)
                    setTimeout(() => { if (sSubs.currentItemTime) sSubs.currentItemTime({ elapsed: 0, total: 9600 }); }, 15);
                    return { EntError: 'OK' };
                }
                return { EntError: 'OK' };
            },
        };
        const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-res-'));
        const cfg = new MordfinConfig(tmpCfg);
        cfg.setSession('http://127.0.0.1:' + songSrv.address().port, { AccessToken: 'T', User: { Id: 'U', Name: 'm' } }, { ServerName: 'JF' });
        const jf = new JellyfinClient(cfg);
        const settingsMap = { videoQuality: '720p', maxBitrate: '4000000', audioBitrate: '320000', audioOutput: 'bmw', transcode: 'auto' };
        const fakeCtx = { log: { info() {}, warn() {}, error() {} }, settings: { get: (k) => settingsMap[k] }, signals: sSignals, video() {} };
        const player = new MordfinPlayer(fakeCtx, cfg, jf);
        player.bmwAudio.connectSettleMs = 10;

        const shortSong = { Id: 'rs1', Name: 'Resumed Song', Type: 'Audio', RunTimeTicks: 10 * 10000000 };
        player.play(shortSong, { startSec: 4 });
        await new Promise((r) => setTimeout(r, 220));
        const audioReq = reqUrls.find((u) => u.indexOf('/Audio/rs1/stream.mp3') === 0);
        assert(audioReq && audioReq.indexOf('StartTimeTicks=') === -1, 'short song resumed from middle must fetch from 0:00 so BMW cluster aligns, got ' + audioReq);
        assert(sCalls.some((c) => c.method === 'setTime' && c.params.newTimeElapsed === 4000), 'must hardware-seek resumed song to 4000ms');
        assert(player.positionSec >= 3.8, 'seekGuard must prevent initial elapsed=0 tick from resetting positionSec to 0, got ' + player.positionSec);

        // 3. bmwAudio.resume() with activeChunk=null must reject (never silently hang!)
        player.bmwAudio.isPaused = true;
        player.bmwAudio.activeChunk = null;
        let threw = false;
        try { await player.bmwAudio.resume(); } catch (e) { threw = true; }
        assert.strictEqual(threw, true, 'resume() with null activeChunk must reject so player falls back cleanly');

        player.stop();
        await new Promise((r) => setTimeout(r, 50));
        mp3Srv.close();
        songSrv.close();
    });

    await test('bmw_audio: closed CBR MP3 frame chunker strips ID3/Xing & seamlessly hands off Chunk 0 -> Chunk 1', async () => {
        // Build valid 128 kbps 48 kHz MPEG-1 Layer III frames (384 bytes each, 24.0 ms each):
        // Header: 0xFF 0xFB 0x94 0x00 -> MPEG1, Layer III, 128kbps (idx 9), 48kHz (idx 1), pad 0
        const mkFrame = (fill, tag) => {
            const b = Buffer.alloc(384, fill);
            b[0] = 0xff; b[1] = 0xfb; b[2] = 0x94; b[3] = 0x00;
            if (tag) Buffer.from(tag, 'ascii').copy(b, 36);
            return b;
        };
        const id3 = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        const frames = [id3, mkFrame(0x00, 'Xing')]; // leading ID3 + broken Xing frame must be stripped!
        for (let i = 0; i < 120; i++) frames.push(mkFrame(0x11 + (i % 10))); // 120 * 24ms = 2880ms
        const mp3Stream = Buffer.concat(frames);

        const mp3Srv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            res.end(mp3Stream);
        });
        await new Promise((res) => mp3Srv.listen(0, '127.0.0.1', res));

        const subs = {};
        const playedPaths = [];
        let endedFired = false;
        const mockSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({
                iface,
                isAvailable: async () => true,
                getValue: async () => [{ mainConnectionID: 55, sourceID: SOURCE_ID, sinkID: SINK_ID, connectionState: 'CS_CONNECTED' }],
            }),
            on: async (p, name, fn) => { subs[name] = fn; },
            call: async (p, method, params) => {
                if (method === 'connect') return { mainConnectionID: 55, amError: 'E_OK' };
                if (method === 'disconnect') return { amError: 'E_OK' };
                if (method === 'playFile') {
                    playedPaths.push(params.path);
                    assert(fs.existsSync(params.path), 'closed chunk must exist on disk');
                    const bytes = fs.readFileSync(params.path);
                    // First frame must start with 0xFF 0xFB and NOT contain 'Xing'
                    assert.strictEqual(bytes[0], 0xff);
                    assert.strictEqual(bytes[1], 0xfb);
                    assert.strictEqual(bytes.indexOf(Buffer.from('Xing')), -1, 'Xing header must be stripped');
                    return { EntError: 'OK' };
                }
                return { EntError: 'OK' };
            },
        };
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-chk-'));
        const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
        const aud = new BmwAudioPlayer({ log: { info() {}, warn() {}, error() {} }, signals: mockSignals }, null, {
            tmpDir,
            firstChunkMs: 1200, // 50 frames = 1200ms in chunk 0, remaining 70 frames = 1680ms in chunk 1
            nextChunkMs: 600000,
            onEnded: () => { endedFired = true; },
        });
        // Override playFile assertion to allow ID3v2.3 header before 0xFF 0xFB frames
        const origCall = mockSignals.call;
        mockSignals.call = async (p, method, params) => {
            if (method === 'playFile') {
                playedPaths.push(params.path);
                assert(fs.existsSync(params.path), 'closed chunk must exist on disk');
                const bytes = fs.readFileSync(params.path);
                // Must start with our ID3v2.3 cluster metadata tag ('ID3\x03\x00') containing TIT2, TPE1, APIC
                assert.strictEqual(bytes.slice(0, 3).toString('ascii'), 'ID3', 'ID3v2.3 header at byte 0');
                assert.strictEqual(bytes[3], 3);
                assert(bytes.indexOf(Buffer.from('TIT2')) > 0, 'TIT2 title frame present');
                assert(bytes.indexOf(Buffer.from('TPE1')) > 0, 'TPE1 artist frame present');
                assert(bytes.indexOf(Buffer.from('APIC')) > 0, 'APIC album art frame present');
                const id3Sz = 10 + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
                assert.strictEqual(bytes[id3Sz], 0xff, 'CBR MP3 frame follows ID3v2.3 tag');
                assert.strictEqual(bytes[id3Sz + 1], 0xfb);
                assert.strictEqual(bytes.indexOf(Buffer.from('Xing')), -1, 'Xing header must be stripped');
                return { EntError: 'OK' };
            }
            return origCall(p, method, params);
        };
        await aud.playUrl('http://127.0.0.1:' + mp3Srv.address().port + '/ep.mp3', 0, 'mp3', {
            title: 'אל תתפלא',
            artist: 'Yaakov Israel',
            album: 'אל תתפלא',
            durationMs: 240000,
            coverJpeg: fakeJpg,
        });
        assert.strictEqual(playedPaths.length, 1, 'chunk 0 started playing');
        assert.strictEqual(aud.readyChunks.length, 1, 'chunk 1 closed and queued in background');

        // Chunk 0 reaches end -> seamlessly hands off to Chunk 1 (must NOT fire onEnded!)
        subs.currentItemTime({ elapsed: 1100, total: 1200 });
        await new Promise((r) => setTimeout(r, 120));
        assert.strictEqual(endedFired, false, 'must NOT fire onEnded when Chunk 1 is queued');
        assert.strictEqual(playedPaths.length, 2, 'must hand off cleanly to Chunk 1');
        assert.strictEqual(aud.activeChunk.index, 1);
        assert.strictEqual(aud.activeChunk.startOffsetMs, 1200);

        // Chunk 1 finishes -> now genuinely calls onEnded()
        aud.playStartedAt = Date.now() - 2000;
        aud.elapsedMs = 1600;
        subs.playerState('PLAYER_STATE_STOPPED');
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(endedFired, true, 'must fire onEnded once final chunk finishes');

        await aud.stop();
        mp3Srv.close();
    });

    await test('hebrew: baked Heebo font atlas, BiDi RTL visual reordering, and fetchCoverJpeg binary unwrap', async () => {
        // 1. Font atlas auto-selects 'hebrew' for Hebrew strings and contains all Hebrew letters
        const f = fonts.get('label', 24, 'פאודה');
        assert(f && f.family === 'hebrew', 'must select hebrew font atlas');
        assert(f.glyphs[0x05d0], 'alef glyph present');
        assert(f.glyphs[0x05ea], 'tav glyph present');
        assert(fonts.measure(f, 'שלום עולם') > 40, 'Hebrew text width > 0');

        // 2. BiDi visual reordering: pure Hebrew, multi-word Hebrew, mixed Hebrew + episode tag
        assert.strictEqual(fonts.visualText('שלום'), 'םולש');
        assert.strictEqual(fonts.visualText('החברים של נאור'), 'רואנ לש םירבחה');
        assert.strictEqual(fonts.visualText('פאודה · S1E2'), 'S1E2 · הדואפ');
        assert.strictEqual(fonts.visualText('Playing: פאודה'), 'Playing: הדואפ');
        assert.strictEqual(fonts.visualText('Plain English 123'), 'Plain English 123');

        // 3. Software Canvas renders non-blank Hebrew pixels
        const cv = new Canvas(200, 50).clear('#000000');
        const tw = cv.text('שלום', 20, 36, 28, '#ffffff');
        assert(tw > 20, 'drawn Hebrew width > 20');
        let lit = 0;
        for (let i = 0; i < cv.d.length; i += 4) if (cv.d[i] > 20) lit++;
        assert(lit > 50, 'Hebrew glyphs rasterized into Canvas pixels');

        // 4. Verify jf.fetchCoverJpeg properly unwraps { status, headers, buffer } and returns valid JPEG buffer
        const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
        const imgSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'image/jpeg' });
            res.end(jpgBytes);
        });
        await new Promise((r) => imgSrv.listen(0, '127.0.0.1', r));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-cov-'));
        const cfg = new MordfinConfig(tmp);
        cfg.setSession('http://127.0.0.1:' + imgSrv.address().port, { AccessToken: 'T', User: { Id: 'U', Name: 'm' } }, { ServerName: 'JF' });
        const jf = new JellyfinClient(cfg);
        const got = await jf.fetchCoverJpeg({ Id: 't1', AlbumId: 'alb1', AlbumPrimaryImageTag: 'tag1' });
        assert(Buffer.isBuffer(got) && got.length === jpgBytes.length && got[0] === 0xff && got[1] === 0xd8, 'fetchCoverJpeg must return JPEG Buffer');
        imgSrv.close();
    });

    await test('player: track end does NOT crash with stack overflow (1-item & multi-item queue) + 320 kbps default', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-end-'));
        const cfg = new MordfinConfig(tmp);
        cfg.setSession('http://127.0.0.1:8096', { AccessToken: 'T', User: { Id: 'U', Name: 'm' } }, { ServerName: 'JF' });
        const jf = new JellyfinClient(cfg);

        // Verify 320 kbps default bitrate
        const mp3Def = jf.audioMp3Url({ Id: 's1', Name: 'Song' }, 0);
        assert(mp3Def.indexOf('AudioBitRate=320000') > 0, 'default MP3 bitrate should be 320 kbps');

        // Verify ID3v2.3 tag builder with Hebrew UTF-16LE + JPEG APIC
        const tag = buildId3v23Tag({ title: 'אל תתפלא', artist: 'יעקב ישראל', album: 'אלבום', durationMs: 185000, coverJpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
        assert(tag && tag.slice(0, 3).toString('ascii') === 'ID3');
        assert(tag.indexOf(Buffer.from('אל תתפלא', 'utf16le')) > 0, 'Hebrew UTF-16LE title encoded in ID3v2.3');

        // Verify reaching durationSec in _updateClock() ends cleanly without infinite recursion!
        const settingsMap = { videoQuality: '720p', maxBitrate: '4000000', audioBitrate: '320000', audioOutput: 'auto', transcode: 'auto' };
        const fakeCtx = { log: { info() {}, warn() {}, error() {} }, settings: { get: (k) => settingsMap[k] }, video() {} };
        const player = new MordfinPlayer(fakeCtx, cfg, jf);
        const s1 = { Id: 'd1', Name: 'Track 1', Type: 'Audio', RunTimeTicks: 10 * 10000000, _demo: true };
        const s2 = { Id: 'd2', Name: 'Track 2', Type: 'Audio', RunTimeTicks: 10 * 10000000, _demo: true };

        // Multi-item queue: finishing track 1 advances cleanly to track 2
        player.play(s1, { queue: [s1, s2], index: 0, startSec: 0 });
        player.playStartedAt = Date.now() - 20000; // past 10s duration
        player._updateClock();
        assert.strictEqual(player.item.Id, 'd2', 'must advance cleanly to next track in queue');
        assert.strictEqual(player.state, 'playing');

        // Last item in queue: finishing track 2 transitions cleanly to idle and triggers onQueueEnded (auto-return!)
        let queueEndedCount = 0;
        player.onQueueEnded = () => { queueEndedCount++; };
        player.playStartedAt = Date.now() - 20000;
        player._updateClock();
        assert.strictEqual(player.state, 'idle', 'must transition cleanly to idle at end of last track');
        assert.strictEqual(player.positionSec, 0);
        assert.strictEqual(queueEndedCount, 1, 'must invoke onQueueEnded to auto-return to media list');
        player.stop();
    });

    await test('build: dist/mordfin declares mguInternet: true and BMW MediaPlayer/CommandControl signals', () => {
        const pkgFile = path.join(ROOT, 'dist', 'mordfin', 'source', 'package.json');
        const manFile = path.join(ROOT, 'dist', 'mordfin', 'source', 'manifest.json');
        if (!fs.existsSync(pkgFile)) return;
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        assert.strictEqual(pkg.mguInternet, true, 'package.json must have mguInternet: true for mgu-uplink');
        const man = JSON.parse(fs.readFileSync(manFile, 'utf8'));
        assert(man.proxies['org.genivi.am.commandinterface.CommandControl'], 'CommandControl in manifest.json');
        assert(man.proxies['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer'], 'MediaPlayer in manifest.json');
    });

    await test('formatters: fmtTime and fmtDuration', () => {
        assert.strictEqual(fmtTime(65), '1:05');
        assert.strictEqual(fmtTime(3661), '1:01:01');
        assert.strictEqual(fmtDuration(5400 * 10000000), '1h 30m');
    });

    await test('tracks & quality v1.7: audio/subtitle track switching and live quality change URLs', async () => {
        // 1. extractMediaTracks parses Audio & Subtitle streams cleanly
        const sources = [{
            Id: 'ms-v1',
            MediaStreams: [
                { Index: 0, Type: 'Video', Codec: 'h264' },
                { Index: 1, Type: 'Audio', Language: 'eng', Codec: 'ac3', Channels: 6, IsDefault: true, DisplayTitle: 'English - AC3 5.1' },
                { Index: 2, Type: 'Audio', Language: 'heb', Codec: 'aac', Channels: 2 },
                { Index: 3, Type: 'Subtitle', Language: 'eng', Codec: 'subrip', DisplayTitle: 'English (SRT)' },
                { Index: 4, Type: 'Subtitle', Language: 'heb', Codec: 'subrip', IsForced: true },
            ],
        }];
        const extracted = extractMediaTracks(sources);
        assert.strictEqual(extracted.audio.length, 2);
        assert.strictEqual(extracted.subs.length, 2);
        assert.strictEqual(extracted.audio[0].label, 'English - AC3 5.1');
        assert(extracted.audio[1].label.indexOf('Hebrew') === 0, 'falls back to readable Hebrew label');
        assert(extracted.subs[1].label.indexOf('Hebrew') === 0 && extracted.subs[1].label.indexOf('Forced') > 0);

        // 2. Switching audio track, subtitle track, and quality restarts stream with matching Jellyfin params
        const reqs = [];
        const srv = http.createServer((req, res) => {
            const u = require('url').parse(req.url, true);
            reqs.push({ pathname: u.pathname, query: u.query });
            if (u.pathname.indexOf('/Audio/') === 0) {
                res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
                res.end(Buffer.alloc(4096, 0xaa));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'video/mp2t' });
            res.end(Buffer.alloc(188 * 2, 0x00));
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mordfin-trk-'));
        const cfg = new MordfinConfig(tmp);
        cfg.setSession('http://127.0.0.1:' + srv.address().port, { AccessToken: 'T', User: { Id: 'U', Name: 'm' } }, { ServerName: 'JF' });
        const jf = new JellyfinClient(cfg);
        const settingsMap = { videoQuality: '720p', maxBitrate: '4000000', audioBitrate: '320000', audioOutput: 'bmw', transcode: 'auto' };
        const mockSignals = {
            _mockBmwAudio: true,
            hasNative: () => true,
            proxy: async (iface) => ({ iface, isAvailable: async () => true, getValue: async () => [] }),
            on: async () => {},
            call: async (p, method) => (method === 'connect' ? { mainConnectionID: 12, amError: 'E_OK' } : { EntError: 'OK', amError: 'E_OK' }),
        };
        const fakeCtx = { log: { info() {}, warn() {}, error() {} }, settings: { get: (k) => settingsMap[k] }, signals: mockSignals, video() {} };
        const player = new MordfinPlayer(fakeCtx, cfg, jf);
        player.bmwAudio.connectSettleMs = 5;

        const ep = { Id: 'ep-trk', Name: 'Track Ep', Type: 'Episode', RunTimeTicks: 1200 * 10000000, MediaSources: sources };
        try {
            player.play(ep, { startSec: 60 });
            assert.strictEqual(player.audioStreamIndex, 1, 'auto-selects default audio stream index 1');
            assert.strictEqual(player.subtitleStreamIndex, null, 'subtitles default to off');

            player.setAudioTrack(2);
            player.setSubtitleTrack(4);
            settingsMap.videoQuality = '480p';
            settingsMap.audioBitrate = '192000';
            player.applyQualityChange();
            await new Promise((r) => setTimeout(r, 120));

            const lastAud = reqs.filter((r) => r.pathname.indexOf('/Audio/') === 0).pop();
            const lastVid = reqs.filter((r) => r.pathname.indexOf('/Videos/ep-trk/stream.ts') === 0).pop();
            assert(lastAud && lastAud.query.AudioStreamIndex === '2', 'audio track 2 passed to Jellyfin audio stream');
            assert(lastAud && lastAud.query.AudioBitRate === '192000', '192 kbps audio bitrate applied live');
            assert(lastVid && lastVid.query.SubtitleStreamIndex === '4' && lastVid.query.SubtitleMethod === 'Encode', 'subtitle track 4 burned via Encode');
            assert(lastVid && lastVid.query.MaxWidth === '512', '480p WASM tier uses 512x288');
        } finally {
            player.stop();
            await new Promise((r) => setTimeout(r, 40));
            srv.close();
        }
    });

    console.log('Mordfin tests complete: ' + passed + ' passed.');
})();
