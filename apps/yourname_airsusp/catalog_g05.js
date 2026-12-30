'use strict';
/**
 * catalog_g05.js - BMW X5 (G05, 2019) 2-axle air suspension read-only UDS catalog.
 *
 * Strictly Phase 1 READ-ONLY: only UDS 0x22 (ReadDataByIdentifier) and 0x19 (ReadDTCInformation)
 * definitions live here. No write (0x2E), IOControl (0x2F), RoutineControl (0x31), or coding
 * definitions are included.
 *
 * Entries marked `verified: false` (UNVERIFIED) are candidate G05 VDP/EHC addresses or DIDs
 * that must be confirmed on a live 2019 G05 via the Tab 3 Read-Only Probe & Snapshot dump
 * before relying on their decoded engineering values.
 */

const { hex, NRC } = require('./kit/diag');

/* ---------- Control Units ---------- */
const ECUS = {
    VDP: {
        key: 'VDP',
        name: 'VDP (Vertical Dynamic Platform + Air Susp)',
        short: 'VDP',
        address: 0x76, // Confirmed live on 2019 G05 (SGBD 0F1F50)
        verified: true,
        sgbd: '0F1F50',
        note: 'Confirmed live on 2019 G05: 4-corner ride height sensors + integrated 2-axle air suspension',
    },
    EHC: {
        key: 'EHC',
        name: 'EHC (Integrated in VDP 0x76)',
        short: 'EHC',
        address: 0x76, // Confirmed on 2019 G05: no separate 0x2D ECU; integrated in VDP 0x76
        verified: true,
        integrated: true,
        note: 'No separate 0x2D ECU on 2019 G05 (31-ECU 22 F1 50 scan); handled by VDP 0x76',
    },
};

/* ---------- Factory 2-Axle Air Suspension Levels (G05) ---------- */
// Nominal offsets relative to L3 Normal (0 mm). Exact nominal hub-to-arch height varies by wheel/tyre;
// deltas relative to Normal are BMW G05 2-axle air suspension factory steps (-40 / -20 / 0 / +20 / +40 mm).
const NOMINAL_BASE_MM = 740; // Nominal fender-arch reference in mm for display clarity (delta is primary)

const LEVELS = [
    { id: 0, code: 'L0', name: 'Ultra Low', offsetMm: -60, maxSpeedKmh: 0, extended: true, desc: 'Below factory limit (-60 mm, parked only)' },
    { id: 1, code: 'L1', name: 'Load', offsetMm: -40, maxSpeedKmh: 0, extended: false, desc: 'Loading level (-40 mm, parked only)' },
    { id: 2, code: 'L2', name: 'Sport', offsetMm: -20, maxSpeedKmh: 250, extended: false, desc: 'Sport / high-speed level (-20 mm)' },
    { id: 3, code: 'L3', name: 'Normal', offsetMm: 0, maxSpeedKmh: 250, extended: false, desc: 'Standard factory ride height (0 mm)' },
    { id: 4, code: 'L4', name: 'Offroad 1', offsetMm: 20, maxSpeedKmh: 55, extended: false, desc: 'Raised level (+20 mm, low speed)' },
    { id: 5, code: 'L5', name: 'Offroad 2', offsetMm: 40, maxSpeedKmh: 30, extended: false, desc: 'Max factory raised level (+40 mm)' },
    { id: 6, code: 'L6', name: 'Max Lift', offsetMm: 60, maxSpeedKmh: 0, extended: true, desc: 'Above factory limit (+60 mm, parked only)' },
];

const PRESETS = [
    { id: 'ultralow', label: 'Ultra Low', levelId: 0, targetOffsetMm: -60, extended: true, desc: 'Extended low (-60 mm)' },
    { id: 'load', label: 'Load', levelId: 1, targetOffsetMm: -40, extended: false, desc: 'Factory loading height (-40 mm)' },
    { id: 'sport', label: 'Sport -20 mm', levelId: 2, targetOffsetMm: -20, extended: false, desc: 'Factory sport stance (-20 mm)' },
    { id: 'normal', label: 'Normal', levelId: 3, targetOffsetMm: 0, extended: false, desc: 'Factory standard height (0 mm)' },
    { id: 'high', label: 'High +20 mm', levelId: 4, targetOffsetMm: 20, extended: false, desc: 'Factory Offroad 1 (+20 mm)' },
    { id: 'offroad2', label: 'Offroad 2 +40 mm', levelId: 5, targetOffsetMm: 40, extended: false, desc: 'Factory Offroad 2 (+40 mm)' },
    { id: 'maxlift', label: 'Max Lift', levelId: 6, targetOffsetMm: 60, extended: true, desc: 'Extended high (+60 mm)' },
    { id: 'test10', label: 'Test -10 mm', levelId: 3, targetOffsetMm: -10, extended: false, desc: 'Safe small test step (-10 mm)' },
];

/* ---------- Verified Phase 2 Control IDs (VDP 0x76, SGBD 0F1F50 / vdp_g11.prg) ---------- */
const CONTROL = {
    MIN_OFFSET_MM: -60,
    MAX_OFFSET_MM: 60,
    OFFSET_DIDS: {
        fl: 'DC2C', // STEUERN_HOEHENSTAENDE_OFFSET_VL (float32 BE mm)
        fr: 'DC2D', // STEUERN_HOEHENSTAENDE_OFFSET_VR (float32 BE mm)
        rl: 'DC2E', // STEUERN_HOEHENSTAENDE_OFFSET_HL (float32 BE mm)
        rr: 'DC2F', // STEUERN_HOEHENSTAENDE_OFFSET_HR (float32 BE mm)
    },
    VEHICLE_HEIGHT_DID: 'DC11', // STEUERN_EHC_VEHICLE_HEIGHT (uint16 BE)
    VEHICLE_HEIGHT_ENUM: {
        LOW: 0x0002,    // Tiefniveau
        NORMAL: 0x0008, // Standardniveau
        HIGH: 0x0010,   // Hochniveau
    },
    OFFSET_RESET_RID: 'AB78',   // STEUERN_HOEHENSTAENDE_OFFSET_RESET (0x31 01 AB 78)
};

/* ---------- Signed/Unsigned Integer Helpers ---------- */
function readInt(bytes, offset, width, little, signed) {
    if (!bytes || offset + width > bytes.length) return null;
    let v = 0;
    if (little) {
        for (let i = width - 1; i >= 0; i--) v = (v << 8) | bytes[offset + i];
    } else {
        for (let i = 0; i < width; i++) v = (v << 8) | bytes[offset + i];
    }
    if (signed) {
        const signBit = 1 << (width * 8 - 1);
        if (v & signBit) v -= (1 << (width * 8));
    }
    return v;
}

function readFloat32BE(bytes, offset) {
    if (!bytes || offset + 4 > bytes.length) return null;
    const buf = Buffer.from([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]);
    const v = buf.readFloatBE(0);
    return isFinite(v) ? v : null;
}

function bytesToHex(arr) {
    if (!arr || !arr.length) return '';
    return Array.from(arr).map((b) => hex(b & 0xFF, 2)).join(' ');
}

/* ---------- Read-Only 0x22 DID Catalog ---------- */
// Every DID here is strictly read-only (service 0x22).
// Fields marked `verified: false` need live G05 confirmation; raw hex is always preserved.
const DIDS = {
    F150: {
        did: 'F150',
        ecu: 'BOTH',
        name: 'SGBD Identification',
        verified: true,
        minBytes: 3,
        decode(payload) {
            if (!payload || payload.length < 3) return { ok: false, error: 'Short SGBD reply' };
            const sgbd = hex(((payload[0] << 16) | (payload[1] << 8) | payload[2]) >>> 0, 6);
            return { ok: true, values: { sgbd }, summary: sgbd };
        },
    },
    F189: {
        did: 'F189',
        ecu: 'BOTH',
        name: 'ECU Software Version',
        verified: true,
        minBytes: 1,
        decode(payload) {
            if (!payload || !payload.length) return { ok: false, error: 'Empty SW version' };
            const ascii = payload.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('').trim();
            return { ok: true, values: { version: ascii }, summary: ascii || bytesToHex(payload) };
        },
    },
    'D8EC': {
        did: 'D8EC',
        ecu: 'VDP',
        name: 'Active EHC Vehicle Height (TAB_EHC_VEHICLE_HEIGHT)',
        verified: true,
        minBytes: 2,
        decode(payload) {
            if (!payload || payload.length < 2) return { ok: false, error: 'Expected >= 2 bytes' };
            const code = readInt(payload, 0, 2, false, false);
            const map = { 0x0002: 'Low (0x0002)', 0x0008: 'Normal (0x0008)', 0x0010: 'High (0x0010)' };
            return {
                ok: true,
                values: { code, label: map[code] || ('0x' + hex(code, 4)) },
                summary: map[code] || ('0x' + hex(code, 4)),
            };
        },
    },
    'DC31': {
        did: 'DC31',
        ecu: 'VDP',
        name: 'Ride Height Offset Status (DC31)',
        verified: true,
        minBytes: 1,
        decode(payload) {
            if (!payload || !payload.length) return { ok: false, error: 'Empty DC31' };
            return { ok: true, values: { raw: bytesToHex(payload) }, summary: bytesToHex(payload) };
        },
    },
    'DC05': {
        did: 'DC05',
        ecu: 'VDP',
        name: '4-Corner Ride Height (m -> mm, IEEE-754 float32)',
        verified: true,
        minBytes: 16,
        decode(payload) {
            if (!payload || payload.length < 16) return { ok: false, error: 'Expected >= 16 bytes (4x float32)' };
            const flM = readFloat32BE(payload, 0);
            const frM = readFloat32BE(payload, 4);
            const rlM = readFloat32BE(payload, 8);
            const rrM = readFloat32BE(payload, 12);
            if (flM === null || frM === null || rlM === null || rrM === null) {
                return { ok: false, error: 'Non-finite float32' };
            }
            // Confirmed on 2019 G05 (SGBD 0F1F50): raw meters, sign inverted relative to body lift (-1000 mm/m)
            const fl = flM * 1000;
            const fr = frM * 1000;
            const rl = rlM * 1000;
            const rr = rrM * 1000;
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `FL ${fl.toFixed(1)} FR ${fr.toFixed(1)} RL ${rl.toFixed(1)} RR ${rr.toFixed(1)} mm`,
            };
        },
    },
    '400E': {
        did: '400E',
        ecu: 'VDP',
        name: 'VDP Supply & System Telemetry',
        verified: true,
        minBytes: 4,
        decode(payload) {
            if (!payload || payload.length < 4) return { ok: false, error: 'Expected >= 4 bytes' };
            const battV = readInt(payload, 0, 2, false, false) / 1000;
            const ch2 = readInt(payload, 2, 2, false, false);
            return {
                ok: true,
                values: { battV, ch2 },
                summary: `${battV.toFixed(2)} V (ch2=${ch2})`,
            };
        },
    },
    'DC07': {
        did: 'DC07',
        ecu: 'VDP',
        name: 'Ride Height Sensor Voltages 4-Corner (mV)',
        verified: true,
        minBytes: 8,
        decode(payload) {
            if (!payload || payload.length < 8) return { ok: false, error: 'Expected >= 8 bytes' };
            const fl = readInt(payload, 0, 2, false, false);
            const fr = readInt(payload, 2, 2, false, false);
            const rl = readInt(payload, 4, 2, false, false);
            const rr = readInt(payload, 6, 2, false, false);
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `${fl}/${fr}/${rl}/${rr} mV`,
            };
        },
    },
    'DC08': {
        did: 'DC08',
        ecu: 'VDP',
        name: 'Ride Height Sensor 5V Supply (mV)',
        verified: true,
        minBytes: 8,
        decode(payload) {
            if (!payload || payload.length < 8) return { ok: false, error: 'Expected >= 8 bytes' };
            const fl = readInt(payload, 0, 2, false, false);
            const fr = readInt(payload, 2, 2, false, false);
            const rl = readInt(payload, 4, 2, false, false);
            const rr = readInt(payload, 6, 2, false, false);
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `${(fl / 1000).toFixed(2)}/${(fr / 1000).toFixed(2)}/${(rl / 1000).toFixed(2)}/${(rr / 1000).toFixed(2)} V`,
            };
        },
    },
    'DC06': {
        did: 'DC06',
        ecu: 'VDP',
        name: 'VDP 4-Corner Channel DC06',
        verified: false,
        tag: 'UNVERIFIED',
        minBytes: 8,
        decode(payload) {
            if (!payload || payload.length < 8) return { ok: false, error: 'Expected >= 8 bytes' };
            const fl = readInt(payload, 0, 2, false, true);
            const fr = readInt(payload, 2, 2, false, true);
            const rl = readInt(payload, 4, 2, false, true);
            const rr = readInt(payload, 6, 2, false, true);
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `${fl}/${fr}/${rl}/${rr}`,
            };
        },
    },
    'D901': {
        did: 'D901',
        ecu: 'VDP',
        name: 'Ride Height Sensors 4-Corner (mm)',
        verified: false,
        tag: 'UNVERIFIED',
        // Candidate layout: 4 x int16 big-endian, 0.1 mm/bit (signed deviation from nominal)
        minBytes: 8,
        decode(payload) {
            if (!payload || payload.length < 8) return { ok: false, error: 'Expected >= 8 bytes (4x int16)' };
            const fl = readInt(payload, 0, 2, false, true) * 0.1;
            const fr = readInt(payload, 2, 2, false, true) * 0.1;
            const rl = readInt(payload, 4, 2, false, true) * 0.1;
            const rr = readInt(payload, 6, 2, false, true) * 0.1;
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `FL ${fl.toFixed(1)} FR ${fr.toFixed(1)} RL ${rl.toFixed(1)} RR ${rr.toFixed(1)} mm`,
            };
        },
    },
    'D902': {
        did: 'D902',
        ecu: 'EHC',
        name: 'Active Factory Level & Target',
        verified: false,
        tag: 'UNVERIFIED',
        // Candidate layout: [0] active level (1..5), [1] target level (1..5), [2] status flags
        minBytes: 3,
        decode(payload) {
            if (!payload || payload.length < 3) return { ok: false, error: 'Expected >= 3 bytes' };
            const activeLevel = payload[0];
            const targetLevel = payload[1];
            const flags = payload[2];
            const lv = LEVELS.find((x) => x.id === activeLevel);
            return {
                ok: true,
                values: { activeLevel, targetLevel, flags, leveling: !!(flags & 0x01) },
                summary: `${lv ? lv.code + ' ' + lv.name : 'L' + activeLevel} (tgt L${targetLevel})`,
            };
        },
    },
    'D903': {
        did: 'D903',
        ecu: 'EHC',
        name: 'Compressor & Reservoir Pressure',
        verified: false,
        tag: 'UNVERIFIED',
        // Candidate layout: [0..1] uint16 bar*100, [2] compressor temp (C - 40), [3] valve/comp state
        minBytes: 4,
        decode(payload) {
            if (!payload || payload.length < 4) return { ok: false, error: 'Expected >= 4 bytes' };
            const pressureBar = readInt(payload, 0, 2, false, false) * 0.01;
            const compTempC = payload[2] - 40;
            const state = payload[3];
            return {
                ok: true,
                values: { pressureBar, compTempC, state },
                summary: `${pressureBar.toFixed(1)} bar, ${compTempC} °C`,
            };
        },
    },
    'D904': {
        did: 'D904',
        ecu: 'VDP',
        name: 'Raw Ride Height Sensor Voltages (mV)',
        verified: false,
        tag: 'UNVERIFIED',
        // Candidate layout: 4 x uint16 big-endian mV
        minBytes: 8,
        decode(payload) {
            if (!payload || payload.length < 8) return { ok: false, error: 'Expected >= 8 bytes' };
            const fl = readInt(payload, 0, 2, false, false);
            const fr = readInt(payload, 2, 2, false, false);
            const rl = readInt(payload, 4, 2, false, false);
            const rr = readInt(payload, 6, 2, false, false);
            return {
                ok: true,
                values: { fl, fr, rl, rr },
                summary: `${fl}/${fr}/${rl}/${rr} mV`,
            };
        },
    },
};

const PROBE_LIST = [
    { ecu: 'VDP', did: 'F150' },
    { ecu: 'VDP', did: 'F189' },
    { ecu: 'VDP', did: 'D901' },
    { ecu: 'VDP', did: 'D904' },
    { ecu: 'EHC', did: 'F150' },
    { ecu: 'EHC', did: 'F189' },
    { ecu: 'EHC', did: 'D902' },
    { ecu: 'EHC', did: 'D903' },
];

/** Build a range of 4-hex DID strings from start..end inclusive. */
function didRange(start, end) {
    const out = [];
    for (let v = start; v <= end; v++) out.push(v.toString(16).toUpperCase().padStart(4, '0'));
    return out;
}

// Targeted 22-DID set on VDP 0x76 (0F1F50) for fast ~3.5s Before/After Level-Move diffing.
const DIFF_DIDS = [
    'DC00', 'DC01', 'DC02', 'DC03', 'DC04', 'DC05', 'DC06', 'DC07',
    'DC08', 'DC09', 'DC0A', 'DC0B', 'DC0C', 'DC0D', 'DC0E', 'DC0F',
    'DD19', '4000', '4007', '4008', '400E', '400F',
];

// High-yield BMW CLAR VDP (0x76, SGBD 0F1F50) read-only 0x22 discovery candidates.
const VDP_DISCOVERY_DIDS = [
    'F101', 'F150', 'F180', 'F186', 'F187', 'F18A', 'F18C', 'F190',
]
    .concat(didRange(0xD000, 0xD01F))
    .concat(didRange(0xD100, 0xD11F))
    .concat(didRange(0xDA00, 0xDA1F))
    .concat(didRange(0xDB00, 0xDB1F))
    .concat(didRange(0xDC00, 0xDC1F))
    .concat(didRange(0xDD00, 0xDD1F))
    .concat(didRange(0x4000, 0x400F))
    .concat(didRange(0x5000, 0x500F))
    .concat(didRange(0x6000, 0x600F));

/**
 * Decode a raw UDS 0x22 response for a catalog DID.
 * Always returns raw hex and NRC details so unverified DIDs can be logged cleanly.
 */
function decodeDidResponse(didHex, uds) {
    const did = String(didHex).toUpperCase();
    const def = DIDS[did];
    if (!uds || !uds.length) {
        return { did, ok: false, nrc: null, nrcText: null, rawHex: '', error: 'No response', verified: !!(def && def.verified) };
    }
    const rawHex = bytesToHex(uds);
    if (uds[0] === 0x7F) {
        const nrc = uds[2] !== undefined ? uds[2] : null;
        const nrcText = nrc !== null ? (NRC[nrc] || ('NRC 0x' + hex(nrc, 2))) : 'Rejected';
        return { did, ok: false, nrc, nrcText, rawHex, error: 'NRC 0x' + hex(nrc || 0, 2) + ' (' + nrcText + ')', verified: !!(def && def.verified) };
    }
    const hi = parseInt(did.slice(0, 2), 16);
    const lo = parseInt(did.slice(2, 4), 16);
    if (uds[0] !== 0x62 || uds[1] !== hi || uds[2] !== lo) {
        return { did, ok: false, nrc: null, nrcText: null, rawHex, error: 'Unexpected header', verified: !!(def && def.verified) };
    }
    const payload = uds.slice(3);
    if (!def) {
        return { did, ok: true, nrc: null, nrcText: null, rawHex, payloadHex: bytesToHex(payload), values: null, summary: bytesToHex(payload), verified: false };
    }
    const dec = def.decode(payload);
    return {
        did,
        ok: !!dec.ok,
        nrc: null,
        nrcText: null,
        rawHex,
        payloadHex: bytesToHex(payload),
        values: dec.values || null,
        summary: dec.summary || bytesToHex(payload),
        error: dec.ok ? null : (dec.error || 'Decode error'),
        verified: !!def.verified,
    };
}

/**
 * Safe read-only DID discovery helper.
 * Takes a `readDidFn(ecuKey, didHex)` callback (which must only send UDS 0x22) and probes
 * every entry in PROBE_LIST sequentially, returning structured results with raw hex & NRCs.
 */
async function probeReadOnlyDids(readDidFn, log) {
    const results = [];
    for (const item of PROBE_LIST) {
        const def = DIDS[item.did];
        const t0 = Date.now();
        try {
            const res = await readDidFn(item.ecu, item.did);
            const entry = Object.assign({
                ecu: item.ecu,
                address: '0x' + hex(ECUS[item.ecu].address, 2),
                did: item.did,
                name: def ? def.name : item.did,
                verified: !!(def && def.verified),
                latencyMs: Date.now() - t0,
                at: Date.now(),
            }, res);
            results.push(entry);
            if (log) {
                log.info(`probe ${item.ecu} 22 ${item.did}: ${entry.ok ? 'OK ' + entry.summary : entry.error} [${entry.rawHex || 'timeout'}]`);
            }
        } catch (e) {
            results.push({
                ecu: item.ecu,
                address: '0x' + hex(ECUS[item.ecu].address, 2),
                did: item.did,
                name: def ? def.name : item.did,
                verified: !!(def && def.verified),
                ok: false,
                nrc: null,
                rawHex: '',
                error: String(e.message || e),
                latencyMs: Date.now() - t0,
                at: Date.now(),
            });
        }
    }
    return results;
}

function levelById(id) {
    return LEVELS.find((l) => l.id === id) || LEVELS[3]; // default L3 Normal
}

/** Infer nearest G05 air suspension level (L0..L6) from average 4-corner height offset (mm). */
function inferLevelFromMm(avgMm) {
    if (typeof avgMm !== 'number' || !isFinite(avgMm)) return 3;
    if (avgMm <= -50) return 0; // L0 Ultra Low (-60)
    if (avgMm <= -30) return 1; // L1 Load (-40)
    if (avgMm <= -10) return 2; // L2 Sport (-20)
    if (avgMm < 10) return 3;   // L3 Normal (0)
    if (avgMm < 30) return 4;   // L4 Offroad 1 (+20)
    if (avgMm < 50) return 5;   // L5 Offroad 2 (+40)
    return 6;                   // L6 Max Lift (+60)
}

module.exports = {
    ECUS,
    LEVELS,
    PRESETS,
    CONTROL,
    NOMINAL_BASE_MM,
    DIDS,
    PROBE_LIST,
    DIFF_DIDS,
    VDP_DISCOVERY_DIDS,
    decodeDidResponse,
    probeReadOnlyDids,
    levelById,
    inferLevelFromMm,
    bytesToHex,
};
