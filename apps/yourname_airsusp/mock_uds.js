'use strict';
/**
 * mock_uds.js - Explicit Mock UDS provider for G05 2-axle air suspension (VDP 0x76 & EHC 0x2D).
 *
 * Off by default on the car (`mockUds: "auto"` checks `signals.hasNative()`).
 * Auto-selected in the local browser emulator (where TASU UDS is unavailable) or when
 * explicitly enabled in Settings.
 *
 * Simulates realistic 4-corner G05 heights (mm), factory level transitions (L1..L5),
 * speed-dependent auto-leveling (reacting to car.js / emulator Manual speed slider),
 * compressor reservoir pressure, ECU latencies, and optional sample DTCs.
 */

const C = require('./catalog_g05');

function int16BE(val) {
    const n = Math.max(-32768, Math.min(32767, Math.round(val)));
    const u = n < 0 ? 0x10000 + n : n;
    return [(u >> 8) & 0xFF, u & 0xFF];
}

function uint16BE(val) {
    const u = Math.max(0, Math.min(65535, Math.round(val)));
    return [(u >> 8) & 0xFF, u & 0xFF];
}

function float32BE(val) {
    const b = Buffer.alloc(4);
    b.writeFloatBE(val, 0);
    return [b[0], b[1], b[2], b[3]];
}

class MockUdsProvider {
    constructor() {
        this.t0 = Date.now();
        this.lastTick = this.t0;
        this.targetLevel = 3; // L3 Normal
        this.activeLevel = 3;
        this.speedKmh = 0;
        this.manualLevelOverride = false;
        this.parkedOnly = true;
        this.heightLock = false;
        this.customOffsetMm = 0;
        this.corners = { fl: 0.4, fr: -0.3, rl: 0.8, rr: 0.2 };
        this.pressureBar = 12.4;
        this.compTempC = 34;
        this.injectSampleDtc = false;
    }

    /** Feed live speed (km/h) from car.js / emulator slider so mock EHC reacts realistically. */
    setSpeed(kmh) {
        if (typeof kmh === 'number' && isFinite(kmh)) {
            this.speedKmh = Math.max(0, kmh);
        }
    }

    /** Sync user settings (parkedOnly / heightLock) into the mock EHC behavior. */
    setPolicy(opts) {
        if (!opts) return;
        if (opts.parkedOnly !== undefined) this.parkedOnly = !!opts.parkedOnly;
        if (opts.heightLock !== undefined) this.heightLock = !!opts.heightLock;
    }

    /** Allow manual level stepping in emulator/mock mode across L0..L6 (including extended levels). */
    cycleSimLevel() {
        this.manualLevelOverride = true;
        this.targetLevel = (this.targetLevel + 1) % 7;
        return this.targetLevel;
    }

    setSimLevel(levelId) {
        if (levelId >= 0 && levelId <= 6) {
            this.manualLevelOverride = true;
            this.targetLevel = levelId;
        }
    }

    toggleSampleDtc() {
        this.injectSampleDtc = !this.injectSampleDtc;
        return this.injectSampleDtc;
    }

    _step() {
        const now = Date.now();
        const dt = Math.min(1.0, Math.max(0.01, (now - this.lastTick) / 1000));
        this.lastTick = now;

        // G05 factory + extended speed-dependent level rules
        // When Height Lock is enabled (or Parked-only is bypassed for a manually picked level), hold the chosen height.
        if (!this.heightLock) {
            if (this.speedKmh >= 138 && this.targetLevel > 2 && this.parkedOnly) {
                this.targetLevel = 2; // Auto-lower to L2 Sport at highway speed
                this.manualLevelOverride = false;
            } else if (this.speedKmh > 55 && this.targetLevel >= 4 && this.parkedOnly) {
                this.targetLevel = 3; // Auto-lower from Offroad / Max Lift above 55 km/h
                this.manualLevelOverride = false;
            } else if (this.speedKmh > 30 && this.targetLevel >= 5 && this.parkedOnly) {
                this.targetLevel = 4; // Step down from Offroad 2 / Max Lift above 30 km/h
                this.manualLevelOverride = false;
            } else if (this.speedKmh > 2 && (this.targetLevel <= 1 || this.targetLevel === 6) && this.parkedOnly) {
                this.targetLevel = 3; // Exit L0 Ultra Low, L1 Load, or L6 Max Lift once rolling
                this.manualLevelOverride = false;
            }
        }

        const targetOffset = this.customOffsetMm !== 0
            ? this.customOffsetMm
            : C.levelById(this.targetLevel).offsetMm;
        const speedRate = 10.0; // ~10 mm/s realistic air spring fill/vent rate
        let maxErr = 0;

        const phase = (now - this.t0) / 1000;
        const roadRipple = this.speedKmh > 1 ? Math.min(2.5, this.speedKmh * 0.02) : 0.15;
        const offsets = {
            fl: Math.sin(phase * 1.7) * roadRipple + 0.3,
            fr: Math.cos(phase * 1.5 + 0.6) * roadRipple - 0.2,
            rl: Math.sin(phase * 1.3 + 1.4) * roadRipple + 0.5,
            rr: Math.cos(phase * 1.6 + 2.1) * roadRipple - 0.1,
        };

        ['fl', 'fr', 'rl', 'rr'].forEach((k) => {
            const desired = targetOffset + offsets[k];
            const err = desired - this.corners[k];
            const step = Math.sign(err) * Math.min(Math.abs(err), speedRate * dt);
            this.corners[k] += step;
            maxErr = Math.max(maxErr, Math.abs(targetOffset - this.corners[k]));
        });

        const leveling = maxErr > 2.2;
        if (leveling) {
            this.pressureBar = Math.max(9.8, this.pressureBar - 0.06 * dt);
            this.compTempC = Math.min(78, this.compTempC + 0.35 * dt);
        } else {
            this.activeLevel = this.targetLevel;
            this.pressureBar = Math.min(13.2, this.pressureBar + 0.03 * dt);
            this.compTempC = Math.max(32, this.compTempC - 0.12 * dt);
        }

        return { leveling };
    }

    /**
     * Simulate a read-only UDS physical request.
     * Supports only 0x22 (ReadDataByIdentifier) and 0x19 02 (ReadDTCInformation).
     */
    async request(targetAddr, sid, data) {
        const { leveling } = this._step();
        // Simulated bus latency: 14-34 ms
        const latencyMs = 14 + Math.floor(Math.random() * 20);
        await new Promise((r) => setTimeout(r, latencyMs));

        const isVdp = targetAddr === C.ECUS.VDP.address;
        const isEhc = targetAddr === C.ECUS.EHC.address;
        if (!isVdp && !isEhc) return null;

        if (sid === 0x19 && data && data[0] === 0x02) {
            const mask = data[1] !== undefined ? data[1] : 0x0C;
            if (!this.injectSampleDtc) {
                return [0x59, 0x02, mask]; // No active DTCs
            }
            if (isVdp) {
                // Sample simulated VDP ride height sensor plausibility DTC (0x482791, status 0x08 STORED)
                return [0x59, 0x02, mask, 0x48, 0x27, 0x91, 0x08];
            }
            // Sample simulated EHC compressor temp warning (0x480AB4, status 0x04 PENDING)
            return [0x59, 0x02, mask, 0x48, 0x0A, 0xB4, 0x04];
        }

        if (sid === 0x14 && data && data.length === 3 && data[0] === 0xFF && data[1] === 0xFF && data[2] === 0xFF) {
            this.injectSampleDtc = false;
            return [0x54];
        }
        if (sid === 0x10 && data && (data[0] === 0x01 || data[0] === 0x03)) {
            return [0x50, data[0], 0x00, 0x32, 0x01, 0xF4];
        }
        if (sid === 0x31 && data && data[0] === 0x01 && data[1] === 0xAB && data[2] === 0x78) {
            this.customOffsetMm = 0;
            this.targetLevel = 3;
            return [0x71, 0x01, 0xAB, 0x78, 0x00];
        }
        if (sid === 0x2E && data && data.length >= 6) {
            const wdid = ((data[0] << 8) | data[1]).toString(16).toUpperCase().padStart(4, '0');
            if (wdid === 'DC2C' || wdid === 'DC2D' || wdid === 'DC2E' || wdid === 'DC2F') {
                const buf = Buffer.from([data[2], data[3], data[4], data[5]]);
                const mm = buf.readFloatBE(0);
                // Standard BMW polarity: -mm writes lower/raise opposite; store simulated target
                this.customOffsetMm = Math.max(-60, Math.min(60, -mm));
                this.targetLevel = C.inferLevelFromMm(this.customOffsetMm);
                return [0x6E, data[0], data[1]];
            }
            return [0x7F, 0x2E, 0x31];
        }

        if (sid !== 0x22 || !data || data.length < 2) {
            return [0x7F, sid, 0x11]; // Service not supported
        }

        const hi = data[0], lo = data[1];
        const did = ((hi << 8) | lo).toString(16).toUpperCase().padStart(4, '0');

        if (did === 'D8EC') {
            const code = this.activeLevel <= 2 ? 0x0002 : this.activeLevel >= 4 ? 0x0010 : 0x0008;
            return [0x62, 0xD8, 0xEC, (code >> 8) & 0xFF, code & 0xFF];
        }
        if (did === 'DC31') {
            return [0x62, 0xDC, 0x31, this.customOffsetMm !== 0 ? 0x01 : 0x00, 0x00];
        }

        if (did === 'F150') {
            return [0x62, 0xF1, 0x50, 0x0F, 0x1F, 0x50];
        }
        if (did === 'F189') {
            const str = 'VDP_G05_SIM_01';
            return [0x62, 0xF1, 0x89].concat(str.split('').map((c) => c.charCodeAt(0)));
        }
        if (did === 'DC05') {
            // Exact real 2019 G05 VDP 0x76 format: 4 x IEEE-754 float32 BE in meters (negative = body raised)
            return [0x62, 0xDC, 0x05]
                .concat(float32BE(-this.corners.fl / 1000))
                .concat(float32BE(-this.corners.fr / 1000))
                .concat(float32BE(-this.corners.rl / 1000))
                .concat(float32BE(-this.corners.rr / 1000));
        }
        if (did === '400E') {
            return [0x62, 0x40, 0x0E]
                .concat(uint16BE(12350))
                .concat(uint16BE(1294));
        }
        if (did === 'DC07' || did === 'D904') {
            // ~2500 mV at 0 mm, ~18 mV/mm (mirrors real G05 DC07 voltages)
            return [0x62, hi, lo]
                .concat(uint16BE(2500 + this.corners.fl * 18))
                .concat(uint16BE(2500 + this.corners.fr * 18))
                .concat(uint16BE(2500 + this.corners.rl * 18))
                .concat(uint16BE(2500 + this.corners.rr * 18));
        }
        if (did === 'DC08') {
            return [0x62, 0xDC, 0x08]
                .concat(uint16BE(5048))
                .concat(uint16BE(5048))
                .concat(uint16BE(4995))
                .concat(uint16BE(4995));
        }
        if (did === 'DC06') {
            return [0x62, 0xDC, 0x06]
                .concat(int16BE(this.corners.fl * 10))
                .concat(int16BE(this.corners.fr * 10))
                .concat(int16BE(this.corners.rl * 10))
                .concat(int16BE(this.corners.rr * 10));
        }
        if (did === '4000') {
            return [0x62, 0x40, 0x00, 0x01, this.activeLevel, this.targetLevel, leveling ? 0x01 : 0x00, 0x00, 0x00, 0x00, 0x00];
        }
        if (did === 'D901') {
            return [0x62, 0xD9, 0x01]
                .concat(int16BE(this.corners.fl * 10))
                .concat(int16BE(this.corners.fr * 10))
                .concat(int16BE(this.corners.rl * 10))
                .concat(int16BE(this.corners.rr * 10));
        }
        if (did === 'D902') {
            return [0x62, 0xD9, 0x02, this.activeLevel, this.targetLevel, leveling ? 0x01 : 0x00];
        }
        if (did === 'D903') {
            return [0x62, 0xD9, 0x03]
                .concat(uint16BE(this.pressureBar * 100))
                .concat([Math.round(this.compTempC + 40), leveling ? 0x02 : 0x00]);
        }

        // Request Out Of Range (0x31) for unsupported DIDs
        return [0x7F, 0x22, 0x31];
    }
}

module.exports = { MockUdsProvider };
