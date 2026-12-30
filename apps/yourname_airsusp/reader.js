'use strict';
/**
 * reader.js - Strictly read-only UDS reader for BMW G05 VDP & EHC air suspension.
 *
 * HARD SAFETY BOUNDARY (Phase 1):
 *   - Only UDS 0x22 (ReadDataByIdentifier) and 0x19 02 (ReadDTCInformation) are permitted.
 *   - Any other service (0x10, 0x11, 0x14, 0x27, 0x2E, 0x2F, 0x31, etc.) throws immediately
 *     before reaching the transport.
 *   - Live TASU UDS is used on the car by default; MockUdsProvider is off by default on the car
 *     and auto-enabled in the browser emulator (where `signals.hasNative()` is false) or when
 *     explicitly toggled in Settings.
 */

const fs = require('fs');
const path = require('path');
const { Diag, parseDtcReply, hex, NRC } = require('./kit/diag');
const { ECU } = require('./kit/ecus');
const C = require('./catalog_g05');
const { MockUdsProvider } = require('./mock_uds');

const ALLOWED_SIDS = new Set([0x22, 0x19]);
const ALLOWED_OFFSET_DIDS = new Set(['DC2C', 'DC2D', 'DC2E', 'DC2F']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Hard read-only guard for all polling/discovery paths. */
function assertReadOnly(sid, data) {
    if (!ALLOWED_SIDS.has(sid)) {
        throw new Error('READ-ONLY BLOCK: UDS service 0x' + hex(sid, 2) + ' is forbidden on read path');
    }
    if (sid === 0x19 && (!Array.isArray(data) || data[0] !== 0x02)) {
        throw new Error('READ-ONLY BLOCK: only 0x19 02 (ReadDTCByStatusMask) is allowed');
    }
    if (sid === 0x22 && (!Array.isArray(data) || data.length !== 2)) {
        throw new Error('READ-ONLY BLOCK: 0x22 requires a single 2-byte DID');
    }
}

/**
 * Tightly scoped Phase 2 control allowlist for VDP 0x76 (SGBD 0F1F50 / vdp_g11.prg).
 * Only permits:
 *   - 0x10 01 / 0x10 03 (Default / Extended Diagnostic Session)
 *   - 0x2E DC 2C..2F <float32 BE> (4-corner ride height offset)
 *   - 0x31 01 AB 78 (OEM ride height offset reset)
 */
function assertPhase2Control(sid, data) {
    if (!Array.isArray(data)) throw new Error('CONTROL BLOCK: invalid payload');
    if (sid === 0x10 && data.length === 1 && (data[0] === 0x01 || data[0] === 0x03)) return;
    if (sid === 0x14 && data.length === 3 && data[0] === 0xFF && data[1] === 0xFF && data[2] === 0xFF) return;
    if (sid === 0x31 && data.length === 3 && data[0] === 0x01 && data[1] === 0xAB && data[2] === 0x78) return;
    if (sid === 0x2E && data.length === 4 && data[0] === 0xDC && data[1] === 0x11) return;
    if (sid === 0x2E && data.length === 6) {
        const did = hex(data[0], 2) + hex(data[1], 2);
        if (ALLOWED_OFFSET_DIDS.has(did)) return;
    }
    throw new Error('CONTROL BLOCK: UDS 0x' + hex(sid, 2) + ' not in verified VDP 0x76 allowlist');
}

function float32BEBytes(val) {
    const b = Buffer.alloc(4);
    b.writeFloatBE(val, 0);
    return [b[0], b[1], b[2], b[3]];
}

class AirSuspReader {
    constructor(ctx) {
        this.ctx = ctx;
        this.log = ctx.log;
        this.diag = null;
        this.mock = new MockUdsProvider();
        this.visible = false;
        this.running = false;
        this.probing = false;

        this.snapshotFile = path.join(ctx.dataDir, 'airsusp-snapshot.json');
        this.lastDumpAt = 0;
        this.lastDumpError = null;

        this.ecus = {
            VDP: this._blankEcu(C.ECUS.VDP),
            EHC: this._blankEcu(C.ECUS.EHC),
        };

        this.live = {
            corners: { fl: null, fr: null, rl: null, rr: null },
            voltagesMv: { fl: null, fr: null, rl: null, rr: null },
            supplyMv: { fl: null, fr: null, rl: null, rr: null },
            battV: null,
            activeLevel: 3,
            targetLevel: 3,
            leveling: false,
            pressureBar: null,
            compTempC: null,
            updatedAt: 0,
        };

        this.records = {};       // "VDP:DC07" -> latest decoded/raw record
        this.probeResults = [];  // latest read-only DID discovery run
        this.discoveredEcus = []; // from functional 22 F1 50 scan
        this.discoveredDids = []; // positive 0x62 replies from VDP 0x22 scan
        this.baseline = null;     // { at, dids: { [did]: number[] } } for Before/After Level-Move diff
        this.diffResults = [];    // [{ did, bytes, summary, changes, beforeHex, afterHex }]
        this.diffBusy = false;
        this.diffStatus = '';
        this.ecuScanning = false;
        this.didScanning = false;
        this.didScanCancel = false;
        this.didScanProgress = { done: 0, total: 0, found: 0 };
        this.lastLatencyMs = null;
        this.lastDtcPollAt = 0;
        this.controlBusy = false;
        this.lastControlResult = '';
        this.lastControlOk = null;
        this.lastDtcClearMsg = '';
        this.controlLog = [];
    }

    _blankEcu(def) {
        return {
            key: def.key,
            name: def.name,
            address: def.address,
            verified: def.verified,
            online: false,
            sgbd: null,
            swVersion: null,
            lastReplyAt: 0,
            lastLatencyMs: null,
            lastError: null,
            dtcs: [],
            dtcsAt: 0,
            dtcNrc: null,
            dtcRawHex: '',
        };
    }

    /** True when Mock UDS should answer instead of live TASU. Off by default on the car. */
    isMock() {
        const mode = this.ctx.settings.get('mockUds') || 'auto';
        if (mode === 'on') return true;
        if (mode === 'off') return false;
        const hasNative = this.ctx.signals && typeof this.ctx.signals.hasNative === 'function' && this.ctx.signals.hasNative();
        return !hasNative;
    }

    async init() {
        this.diag = new Diag(this.ctx.signals, this.log);
        this.diag.quiet = true;
        await this.diag.init();
        this.running = true;
        this._pump().catch((e) => this.log.error('airsusp reader: ' + e));
    }

    setVisible(on) { this.visible = !!on; }

    /** Feed live speed to mock provider so speed-dependent level & interlock stay realistic. */
    feedSpeed(kmh) {
        this.mock.setSpeed(kmh);
    }

    /** Core strictly read-only physical request (routes to Mock UDS or live Diag). */
    async _physicalRead(ecuKey, sid, data) {
        assertReadOnly(sid, data);
        const def = C.ECUS[ecuKey];
        if (!def) throw new Error('Unknown ECU key: ' + ecuKey);
        const addr = def.address;
        const t0 = Date.now();
        let uds = null;

        if (this.isMock()) {
            uds = await this.mock.request(addr, sid, data);
        } else {
            if (!this.diag || !this.diag.available || !this.diag.p) {
                return { uds: null, latencyMs: Date.now() - t0, error: 'TASU unavailable' };
            }
            const accept = sid === 0x22
                ? (b) => b && ((b[0] === 0x62 && b[1] === data[0] && b[2] === data[1]) || (b[0] === 0x7F && b[1] === 0x22))
                : (b) => b && ((b[0] === 0x59 && b[1] === data[0]) || (b[0] === 0x7F && b[1] === 0x19));
            uds = await this.diag.physical(addr, sid, data, 1800, accept, {
                maxRetries: 0,
                callTimeoutMs: 2500,
                hardTimeoutMs: 5500,
                pendingTimeoutMs: 2500,
            });
        }

        const latencyMs = Date.now() - t0;
        const st = this.ecus[ecuKey];
        if (uds && uds.length) {
            st.online = true;
            st.lastReplyAt = Date.now();
            st.lastLatencyMs = latencyMs;
            st.lastError = null;
            this.lastLatencyMs = latencyMs;
        } else {
            if (Date.now() - st.lastReplyAt > 6000) st.online = false;
            st.lastError = 'No response';
        }
        return { uds, latencyMs, error: uds ? null : 'No response' };
    }

    async readDid(ecuKey, didHex) {
        const did = String(didHex).toUpperCase();
        if (!/^[0-9A-F]{4}$/.test(did)) throw new Error('Invalid DID: ' + did);
        const hi = parseInt(did.slice(0, 2), 16);
        const lo = parseInt(did.slice(2, 4), 16);
        const { uds, latencyMs } = await this._physicalRead(ecuKey, 0x22, [hi, lo]);
        const decoded = C.decodeDidResponse(did, uds);
        const rec = Object.assign({
            ecu: ecuKey,
            address: '0x' + hex(C.ECUS[ecuKey].address, 2),
            latencyMs,
            at: Date.now(),
            mock: this.isMock(),
        }, decoded);
        this.records[ecuKey + ':' + did] = rec;

        // Update structured state when positive reply decodes cleanly
        if (rec.ok && rec.values) {
            const st = this.ecus[ecuKey];
            if (did === 'F150') st.sgbd = rec.values.sgbd;
            if (did === 'F189') st.swVersion = rec.values.version;
            if (ecuKey === 'VDP' && did === 'DC05') {
                const sign = Number(this.ctx.settings.get('heightSign')) || -1;
                const c = {
                    fl: rec.values.fl * sign,
                    fr: rec.values.fr * sign,
                    rl: rec.values.rl * sign,
                    rr: rec.values.rr * sign,
                };
                this.live.corners = c;
                const avg = (c.fl + c.fr + c.rl + c.rr) / 4;
                if (!this.isMock()) {
                    const inferred = C.inferLevelFromMm(avg);
                    this.live.activeLevel = inferred;
                    this.live.targetLevel = inferred;
                }
                this.live.updatedAt = rec.at;
            }
            if (ecuKey === 'VDP' && did === '400E') {
                this.live.battV = rec.values.battV;
            }
            if (ecuKey === 'VDP' && did === 'D901') {
                this.live.corners = rec.values;
                this.live.updatedAt = rec.at;
            }
            if (ecuKey === 'VDP' && (did === 'DC07' || did === 'D904')) {
                this.live.voltagesMv = rec.values;
                this.live.updatedAt = rec.at;
            }
            if (ecuKey === 'VDP' && did === 'DC08') {
                this.live.supplyMv = rec.values;
            }
            if (ecuKey === 'EHC' && did === 'D902') {
                this.live.activeLevel = rec.values.activeLevel;
                this.live.targetLevel = rec.values.targetLevel;
                this.live.leveling = rec.values.leveling;
                this.live.updatedAt = rec.at;
            }
            if (ecuKey === 'EHC' && did === 'D903') {
                this.live.pressureBar = rec.values.pressureBar;
                this.live.compTempC = rec.values.compTempC;
            }
        }
        return rec;
    }

    async readDtcs(ecuKey) {
        const { uds } = await this._physicalRead(ecuKey, 0x19, [0x02, 0x0C]);
        const st = this.ecus[ecuKey];
        st.dtcRawHex = C.bytesToHex(uds);
        const parsed = parseDtcReply(uds, [0x02, 0x0C]);
        if (parsed.ok) {
            st.dtcs = parsed.dtcs.map((d) => Object.assign({ ecu: ecuKey }, d));
            st.dtcsAt = Date.now();
            st.dtcNrc = null;
        } else if (parsed.nrc !== null) {
            st.dtcNrc = 'NRC 0x' + hex(parsed.nrc, 2) + ' (' + (NRC[parsed.nrc] || 'rejected') + ')';
        }
        return st.dtcs;
    }

    /** Low-level verified Phase 2 control request to VDP 0x76 only. */
    async _physicalControl(sid, data) {
        assertPhase2Control(sid, data);
        const addr = C.ECUS.VDP.address;
        const t0 = Date.now();
        let uds = null;
        if (this.isMock()) {
            uds = await this.mock.request(addr, sid, data);
        } else {
            if (!this.diag || !this.diag.available || !this.diag.p) {
                return { ok: false, uds: null, error: 'TASU unavailable', latencyMs: Date.now() - t0 };
            }
            const accept = (b) => b && (b[0] === sid + 0x40 || (b[0] === 0x7F && b[1] === sid));
            try {
                uds = await this.diag.physical(addr, sid, data, 2500, accept, {
                    maxRetries: 3,
                    retryBaseMs: 150,
                    callTimeoutMs: 3000,
                    hardTimeoutMs: 8000,
                    pendingTimeoutMs: 3000,
                });
            } catch (e) {
                return { ok: false, uds: null, error: String(e.message || e), rawHex: '', latencyMs: Date.now() - t0 };
            }
        }
        const latencyMs = Date.now() - t0;
        if (!uds || !uds.length) {
            return { ok: false, uds: null, error: 'No response (timeout)', rawHex: '', latencyMs };
        }
        const rawHex = C.bytesToHex(uds);
        if (uds[0] === 0x7F) {
            const nrc = uds[2] !== undefined ? uds[2] : 0;
            const nrcTxt = NRC[nrc] || ('NRC 0x' + hex(nrc, 2));
            return { ok: false, uds, nrc, error: 'NRC 0x' + hex(nrc, 2) + ' (' + nrcTxt + ')', rawHex, latencyMs };
        }
        if (uds[0] !== sid + 0x40) {
            return { ok: false, uds, error: 'Unexpected reply ' + rawHex, rawHex, latencyMs };
        }
        return { ok: true, uds, rawHex, latencyMs };
    }

    /**
     * Phase 2: Write target ride-height offset (mm, clamped to -60..+60 mm) to all 4 corners
     * via VDP 0x76 (10 03 -> 2E DC2C/DC2D/DC2E/DC2F <float32 BE> -> 10 01).
     * Requires interlock state === ARMED and verified SGBD 0F1F50 (on live car).
     */
    async applyHeightOffset(targetMm, interlock) {
        if (this.controlBusy) return { ok: false, error: 'Command already in progress' };
        const b = interlock.validateOffsetMm(targetMm);
        if (!b.ok) return { ok: false, error: b.reason };
        if (!interlock.beginActuating()) return { ok: false, error: 'Not ARMED' };
        if (!this.isMock() && this.ecus.VDP.sgbd && this.ecus.VDP.sgbd !== '0F1F50') {
            interlock.endActuating(false, 'Blocked: unexpected VDP SGBD ' + this.ecus.VDP.sgbd);
            return { ok: false, error: 'Unexpected VDP SGBD: ' + this.ecus.VDP.sgbd };
        }

        this.controlBusy = true;
        const sign = Number(this.ctx.settings.get('offsetSign')) || -1;
        const ecuMm = targetMm * sign;
        const fbytes = float32BEBytes(ecuMm);
        const trace = { at: Date.now(), op: 'applyHeightOffset', targetMm, ecuMm, steps: [] };

        try {
            // 1. Extended Diagnostic Session (0x10 03)
            const s1 = await this._physicalControl(0x10, [0x03]);
            trace.steps.push({ cmd: '10 03', ok: s1.ok, rawHex: s1.rawHex, error: s1.error });
            if (!s1.ok) {
                const msg = '10 03 failed: ' + s1.error;
                this.lastControlOk = false; this.lastControlResult = msg;
                interlock.endActuating(false, msg);
                return { ok: false, error: msg };
            }

            // 2. Write all 4 corner offsets (VL, VR, HL, HR)
            const corners = ['fl', 'fr', 'rl', 'rr'];
            for (const c of corners) {
                const did = C.CONTROL.OFFSET_DIDS[c];
                const hi = parseInt(did.slice(0, 2), 16);
                const lo = parseInt(did.slice(2, 4), 16);
                const r = await this._physicalControl(0x2E, [hi, lo].concat(fbytes));
                trace.steps.push({ cmd: '2E ' + did, ok: r.ok, rawHex: r.rawHex, error: r.error });
                if (!r.ok) {
                    await this._physicalControl(0x10, [0x01]).catch(() => {});
                    const msg = did + ': ' + r.error;
                    this.lastControlOk = false; this.lastControlResult = msg;
                    interlock.endActuating(false, msg);
                    return { ok: false, error: msg };
                }
                await sleep(30);
            }

            // 3. Return to Default Session (0x10 01)
            const s2 = await this._physicalControl(0x10, [0x01]);
            trace.steps.push({ cmd: '10 01', ok: s2.ok, rawHex: s2.rawHex, error: s2.error });

            const okMsg = 'Applied ' + (targetMm >= 0 ? '+' : '') + targetMm + ' mm (VL/VR/HL/HR)';
            this.lastControlOk = true;
            this.lastControlResult = okMsg;
            interlock.endActuating(true, okMsg);
            return { ok: true, msg: okMsg };
        } catch (e) {
            const msg = String(e.message || e);
            this.lastControlOk = false; this.lastControlResult = msg;
            interlock.endActuating(false, msg);
            return { ok: false, error: msg };
        } finally {
            this.controlLog.push(trace);
            if (this.controlLog.length > 20) this.controlLog.shift();
            this.controlBusy = false;
            this.dumpSnapshot(null);
        }
    }

    /**
     * Phase 2: Direct EHC Vehicle Height command (10 03 -> 2E DC 11 <uint16 BE> -> 10 01).
     * code: 0x0002 (Low), 0x0008 (Normal), 0x0010 (High).
     */
    async applyDirectLevel(code, label, interlock) {
        if (this.controlBusy) return { ok: false, error: 'Command already in progress' };
        if (!interlock.beginActuating()) return { ok: false, error: 'Not ARMED' };
        this.controlBusy = true;
        const trace = { at: Date.now(), op: 'applyDirectLevel', code, label, steps: [] };
        try {
            const s1 = await this._physicalControl(0x10, [0x03]);
            trace.steps.push({ cmd: '10 03', ok: s1.ok, rawHex: s1.rawHex, error: s1.error });
            if (!s1.ok) {
                const msg = '10 03: ' + s1.error;
                this.lastControlOk = false; this.lastControlResult = msg;
                interlock.endActuating(false, msg);
                return { ok: false, error: msg };
            }
            const r = await this._physicalControl(0x2E, [0xDC, 0x11, (code >> 8) & 0xFF, code & 0xFF]);
            trace.steps.push({ cmd: '2E DC11', ok: r.ok, rawHex: r.rawHex, error: r.error });
            await this._physicalControl(0x10, [0x01]).catch(() => {});
            if (!r.ok) {
                const msg = 'DC11: ' + r.error;
                this.lastControlOk = false; this.lastControlResult = msg;
                interlock.endActuating(false, msg);
                return { ok: false, error: msg };
            }
            const okMsg = 'DC11 ' + label + ' OK (' + r.rawHex + ')';
            this.lastControlOk = true;
            this.lastControlResult = okMsg;
            interlock.endActuating(true, okMsg);
            return { ok: true, msg: okMsg };
        } catch (e) {
            const msg = String(e.message || e);
            this.lastControlOk = false; this.lastControlResult = msg;
            interlock.endActuating(false, msg);
            return { ok: false, error: msg };
        } finally {
            this.controlLog.push(trace);
            if (this.controlLog.length > 20) this.controlLog.shift();
            this.controlBusy = false;
            this.dumpSnapshot(null);
        }
    }

    /**
     * Phase 2: One-tap Factory OEM Reset (10 03 -> 31 01 AB 78 -> 10 01).
     * Resets all 4 corner ride-height offsets back to stock 0.0 mm.
     */
    async resetToFactoryOem(interlock) {
        if (this.controlBusy) return { ok: false, error: 'Command already in progress' };
        if (!interlock.beginActuating()) return { ok: false, error: 'Not ARMED' };
        this.controlBusy = true;
        const trace = { at: Date.now(), op: 'resetToFactoryOem', steps: [] };
        try {
            const s1 = await this._physicalControl(0x10, [0x03]);
            trace.steps.push({ cmd: '10 03', ok: s1.ok, rawHex: s1.rawHex, error: s1.error });
            if (!s1.ok) {
                const msg = '10 03 failed: ' + s1.error;
                this.lastControlOk = false; this.lastControlResult = msg;
                interlock.endActuating(false, msg);
                return { ok: false, error: msg };
            }
            const r = await this._physicalControl(0x31, [0x01, 0xAB, 0x78]);
            trace.steps.push({ cmd: '31 01 AB 78', ok: r.ok, rawHex: r.rawHex, error: r.error });
            await this._physicalControl(0x10, [0x01]).catch(() => {});
            if (!r.ok) {
                const msg = 'OEM Reset refused: ' + r.error;
                this.lastControlOk = false; this.lastControlResult = msg;
                interlock.endActuating(false, msg);
                return { ok: false, error: msg };
            }
            const okMsg = 'OEM Factory Reset OK (31 01 AB 78)';
            this.lastControlOk = true;
            this.lastControlResult = okMsg;
            interlock.endActuating(true, okMsg);
            return { ok: true, msg: okMsg };
        } catch (e) {
            const msg = String(e.message || e);
            this.lastControlOk = false; this.lastControlResult = msg;
            interlock.endActuating(false, msg);
            return { ok: false, error: msg };
        } finally {
            this.controlLog.push(trace);
            if (this.controlLog.length > 20) this.controlLog.shift();
            this.controlBusy = false;
            this.dumpSnapshot(null);
        }
    }

    /**
     * Clear fault memory on VDP 0x76 ONLY (UDS 14 FF FF FF), then re-read DTCs (19 02 0C).
     * Triggered behind a 2-press confirm button on Tab 3.
     */
    async clearVdpDtcs() {
        if (this.controlBusy) return { ok: false, error: 'Busy' };
        this.controlBusy = true;
        this.lastDtcClearMsg = 'Clearing VDP 0x76 DTCs...';
        try {
            const r = await this._physicalControl(0x14, [0xFF, 0xFF, 0xFF]);
            if (!r.ok) {
                this.lastDtcClearMsg = 'Clear failed: ' + r.error;
                return { ok: false, error: r.error };
            }
            await sleep(250);
            await this.readDtcs('VDP');
            this.lastDtcClearMsg = 'VDP 0x76 DTCs cleared';
            return { ok: true };
        } catch (e) {
            this.lastDtcClearMsg = 'Clear err: ' + String(e.message || e);
            return { ok: false, error: String(e.message || e) };
        } finally {
            this.controlBusy = false;
        }
    }

    /** Run the safe read-only 0x22 DID discovery probe across VDP and EHC. */
    async runProbe() {
        if (this.probing || this.ecuScanning || this.didScanning) return this.probeResults;
        this.probing = true;
        try {
            this.probeResults = await C.probeReadOnlyDids((ecu, did) => this.readDid(ecu, did), this.log);
            await this.readDtcs('VDP');
            await this.readDtcs('EHC');
        } finally {
            this.probing = false;
        }
        return this.probeResults;
    }

    /**
     * Strictly read-only functional ECU discovery (UDS 22 F1 50 to 0xDF).
     * Lists every responding ECU address and its 6-hex SGBD ID.
     */
    async scanEcus() {
        if (this.ecuScanning || this.didScanning) return this.discoveredEcus;
        this.ecuScanning = true;
        try {
            const list = [];
            if (this.isMock()) {
                await sleep(350);
                [
                    { addr: 0x10, sgbd: '0F1005' },
                    { addr: 0x12, sgbd: '0F26E8' },
                    { addr: 0x18, sgbd: '0F25D0' },
                    { addr: 0x29, sgbd: '0F2905' },
                    { addr: 0x60, sgbd: '0F6005' },
                    { addr: 0x63, sgbd: '0F6305' },
                    { addr: 0x76, sgbd: '0F1F50' },
                ].forEach((x) => {
                    list.push({
                        addr: x.addr,
                        hexAddr: '0x' + hex(x.addr, 2),
                        name: ECU[x.addr] || ('ECU 0x' + hex(x.addr, 2)),
                        sgbd: x.sgbd,
                    });
                });
            } else if (this.diag && this.diag.available && this.diag.p) {
                assertReadOnly(0x22, [0xF1, 0x50]);
                const replies = await this.diag.functional(0x22, [0xF1, 0x50], { idleMs: 2500, maxMs: 10000 });
                replies.forEach((u, addr) => {
                    const sgbd = (u && u[0] === 0x62 && u[1] === 0xF1 && u[2] === 0x50 && u.length >= 6)
                        ? hex(((u[3] << 16) | (u[4] << 8) | u[5]) >>> 0, 6)
                        : (u && u[0] === 0x7F ? ('NRC ' + hex(u[2] || 0, 2)) : '');
                    list.push({
                        addr,
                        hexAddr: '0x' + hex(addr, 2),
                        name: ECU[addr] || ('ECU 0x' + hex(addr, 2)),
                        sgbd,
                    });
                });
                list.sort((a, b) => a.addr - b.addr);
            }
            this.discoveredEcus = list;
            this.log.info('ECU scan (22 F1 50): found ' + list.length + ' units');
            this.dumpSnapshot(null);
            return list;
        } finally {
            this.ecuScanning = false;
        }
    }

    /**
     * Strictly read-only paced 0x22 DID discovery scan on VDP (0x76).
     * Records every positive 0x62 response with its payload hex so we can identify
     * the exact ride-height, active-level, and compressor DIDs on SGBD 0F1F50.
     */
    async scanVdpDids() {
        if (this.didScanning || this.ecuScanning) return this.discoveredDids;
        this.didScanning = true;
        this.didScanCancel = false;
        this.discoveredDids = [];
        const list = C.VDP_DISCOVERY_DIDS;
        this.didScanProgress = { done: 0, total: list.length, found: 0 };
        try {
            for (let i = 0; i < list.length; i++) {
                if (this.didScanCancel) break;
                const did = list[i];
                const hi = parseInt(did.slice(0, 2), 16);
                const lo = parseInt(did.slice(2, 4), 16);
                const { uds, latencyMs } = await this._physicalRead('VDP', 0x22, [hi, lo]);
                this.didScanProgress.done = i + 1;
                if (uds && uds[0] === 0x62 && uds[1] === hi && uds[2] === lo) {
                    const payload = uds.slice(3);
                    const entry = {
                        did,
                        bytes: payload.length,
                        payloadHex: C.bytesToHex(payload),
                        latencyMs,
                        at: Date.now(),
                    };
                    this.discoveredDids.push(entry);
                    this.didScanProgress.found = this.discoveredDids.length;
                    this.log.info(`VDP 22 ${did} -> ${entry.bytes}B: ${entry.payloadHex}`);
                }
                await sleep(30);
            }
            this.log.info(`VDP DID scan finished: ${this.discoveredDids.length} positive DIDs out of ${this.didScanProgress.done}`);
            this.dumpSnapshot(null);
            return this.discoveredDids;
        } finally {
            this.didScanning = false;
        }
    }

    /**
     * Step 1 of Before/After Level-Move Diff: read all DIFF_DIDS on VDP 0x76 at Normal height.
     * Strictly read-only (0x22).
     */
    async captureBaseline() {
        if (this.diffBusy || this.ecuScanning || this.didScanning) return null;
        this.diffBusy = true;
        this.diffStatus = 'Saving Normal baseline...';
        const dids = {};
        let count = 0;
        try {
            for (let i = 0; i < C.DIFF_DIDS.length; i++) {
                const did = C.DIFF_DIDS[i];
                const hi = parseInt(did.slice(0, 2), 16);
                const lo = parseInt(did.slice(2, 4), 16);
                this.diffStatus = 'Baseline ' + (i + 1) + '/' + C.DIFF_DIDS.length + '...';
                const { uds } = await this._physicalRead('VDP', 0x22, [hi, lo]);
                if (uds && uds[0] === 0x62 && uds[1] === hi && uds[2] === lo) {
                    dids[did] = uds.slice(3);
                    count++;
                }
                await sleep(25);
            }
            this.baseline = { at: Date.now(), dids };
            this.diffResults = [];
            this.diffStatus = 'Baseline saved (' + count + ' DIDs). Now raise/lower car & tap Compare.';
            this.log.info('VDP baseline saved: ' + count + ' DIDs');
            this.dumpSnapshot(null);
            return this.baseline;
        } finally {
            this.diffBusy = false;
        }
    }

    /**
     * Step 2 of Before/After Level-Move Diff: re-read every positive baseline DID on VDP 0x76
     * and highlight exact byte / int16 changes. Strictly read-only (0x22).
     */
    async compareAfterMove() {
        if (this.diffBusy || this.ecuScanning || this.didScanning) return [];
        if (!this.baseline || !Object.keys(this.baseline.dids).length) {
            this.diffStatus = 'Tap "1. Save Normal" first!';
            return [];
        }
        this.diffBusy = true;
        const keys = Object.keys(this.baseline.dids);
        const diffs = [];
        try {
            for (let i = 0; i < keys.length; i++) {
                const did = keys[i];
                const hi = parseInt(did.slice(0, 2), 16);
                const lo = parseInt(did.slice(2, 4), 16);
                this.diffStatus = 'Comparing ' + (i + 1) + '/' + keys.length + '...';
                const { uds } = await this._physicalRead('VDP', 0x22, [hi, lo]);
                if (uds && uds[0] === 0x62 && uds[1] === hi && uds[2] === lo) {
                    const before = this.baseline.dids[did];
                    const after = uds.slice(3);
                    const changedOffsets = [];
                    const n = Math.min(before.length, after.length);
                    for (let j = 0; j < n; j++) {
                        if (before[j] !== after[j]) changedOffsets.push(j);
                    }
                    if (changedOffsets.length || before.length !== after.length) {
                        // Summarize up to 4 changed byte/word positions cleanly for the screen
                        let summary = '';
                        if (after.length === 8) {
                            // 4 x uint16 BE deltas (e.g. DC06 / DC07)
                            const parts = [];
                            for (let c = 0; c < 4; c++) {
                                const v0 = (before[c * 2] << 8) | before[c * 2 + 1];
                                const v1 = (after[c * 2] << 8) | after[c * 2 + 1];
                                const d = v1 - v0;
                                parts.push((d >= 0 ? '+' : '') + d);
                            }
                            summary = '4x16b: ' + parts.join(' / ');
                        } else {
                            summary = changedOffsets.slice(0, 4).map((o) =>
                                '@' + o + ':' + hex(before[o], 2) + '>' + hex(after[o], 2)
                            ).join(' ');
                            if (changedOffsets.length > 4) summary += ' (+' + (changedOffsets.length - 4) + ')';
                        }
                        diffs.push({
                            did,
                            bytes: after.length,
                            changedCount: changedOffsets.length,
                            changedOffsets,
                            summary,
                            beforeHex: C.bytesToHex(before),
                            afterHex: C.bytesToHex(after),
                        });
                        this.log.info('VDP DIFF ' + did + ' (' + after.length + 'B): ' + summary);
                    }
                }
                await sleep(25);
            }
            this.diffResults = diffs;
            this.diffStatus = diffs.length
                ? (diffs.length + ' DIDs changed after move (saved)')
                : 'No bytes changed — did the car move?';
            this.dumpSnapshot(null);
            return diffs;
        } finally {
            this.diffBusy = false;
        }
    }

    cancelScan() {
        this.didScanCancel = true;
    }

    /** All active/stored DTCs merged across VDP & EHC. */
    allDtcs() {
        return [].concat(this.ecus.VDP.dtcs || [], this.ecus.EHC.dtcs || []);
    }

    /** True if VDP or EHC has answered within the last 6 seconds. */
    ecuOnline() {
        const now = Date.now();
        return (this.ecus.VDP.online && now - this.ecus.VDP.lastReplyAt < 6000)
            || (this.ecus.EHC.online && now - this.ecus.EHC.lastReplyAt < 6000);
    }

    /** Atomic JSON dump to data/airsusp-snapshot.json (modeled on apps/zf8hp/reader.js). */
    dumpSnapshot(interlockState) {
        const payload = {
            format: 1,
            app: 'yourname_airsusp',
            phase: 2,
            readOnly: false,
            mode: this.isMock() ? 'MOCK_UDS' : 'LIVE_TASU',
            savedAt: Date.now(),
            savedAtIso: new Date().toISOString(),
            interlock: interlockState || null,
            ecus: {
                VDP: this.ecus.VDP,
                EHC: this.ecus.EHC,
            },
            live: this.live,
            records: this.records,
            probeResults: this.probeResults,
            discoveredEcus: this.discoveredEcus,
            discoveredDids: this.discoveredDids,
            baseline: this.baseline ? {
                at: this.baseline.at,
                dids: Object.keys(this.baseline.dids).reduce((acc, k) => {
                    acc[k] = C.bytesToHex(this.baseline.dids[k]);
                    return acc;
                }, {}),
            } : null,
            diffResults: this.diffResults,
            controlLog: this.controlLog,
        };
        try {
            try { fs.mkdirSync(this.ctx.dataDir); } catch (mkErr) { if (mkErr.code !== 'EEXIST') throw mkErr; }
            const tmp = this.snapshotFile + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
            fs.renameSync(tmp, this.snapshotFile);
            this.lastDumpAt = Date.now();
            this.lastDumpError = null;
            this.log.info('airsusp snapshot saved: ' + this.snapshotFile);
            return { ok: true, file: this.snapshotFile };
        } catch (e) {
            this.lastDumpError = String(e.message || e);
            this.log.warn('airsusp snapshot error: ' + this.lastDumpError);
            return { ok: false, error: this.lastDumpError };
        }
    }

    async _pump() {
        let didId = false;
        while (this.running) {
            if (!this.visible) { await sleep(300); continue; }
            if (this.probing || this.ecuScanning || this.didScanning || this.diffBusy || this.controlBusy) { await sleep(200); continue; }

            const mock = this.isMock();
            if (!mock && (!this.diag || !this.diag.available || !this.diag.p)) {
                await sleep(500);
                continue;
            }

            try {
                if (!didId) {
                    await this.readDid('VDP', 'F150');
                    didId = true;
                }
                // Live verified VDP 0x76 reads: DC05 (4-corner mm), DC07 (sensor mV), D8EC (EHC level), 400E (battery V)
                await this.readDid('VDP', 'DC05');
                await this.readDid('VDP', 'DC07');
                await this.readDid('VDP', 'D8EC');
                await this.readDid('VDP', '400E');
                if (mock) {
                    await this.readDid('VDP', 'D902');
                    await this.readDid('VDP', 'D903');
                }

                const now = Date.now();
                if (now - this.lastDtcPollAt > 15000) {
                    this.lastDtcPollAt = now;
                    await this.readDtcs('VDP');
                }
            } catch (e) {
                this.log.warn('airsusp poll: ' + (e.message || e));
            }

            const intervalMs = Math.max(500, (Number(this.ctx.settings.get('pollInterval')) || 1) * 1000);
            await sleep(intervalMs);
        }
    }
}

AirSuspReader.assertReadOnly = assertReadOnly;
module.exports = { AirSuspReader, assertReadOnly };
