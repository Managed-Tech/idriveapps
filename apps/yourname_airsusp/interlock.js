'use strict';
/**
 * interlock.js - Real-time safety interlock evaluator for G05 air suspension.
 *
 * Phase 1: strictly read-only observer. `armed` is permanently locked to `false` and
 * `requestArm()` is refused with a Phase 1 lockout reason.
 *
 * Monitors:
 *   - Vehicle speed == 0 km/h (with signal freshness timestamp check)
 *   - Armed state (always false in Phase 1)
 *   - ECU online status (VDP / EHC recent UDS response)
 */

const SPEED_STALE_MS = 2500;
const STATIONARY_THRESHOLD_KMH = 0.5;

class SafetyInterlock {
    constructor() {
        this.armed = false;           // Hard-locked false in Phase 1
        this.phase1Locked = true;
        this.speedKmh = null;
        this.lastSpeedAt = 0;
        this.speedSource = 'none';    // 'car' | 'demo' | 'none'
        this.lastArmAttemptMsg = '';
        this.lastArmAttemptAt = 0;
    }

    /** Feed a speed observation from car.js. */
    updateSpeed(kmh, isDemo, atMs) {
        if (typeof kmh === 'number' && isFinite(kmh)) {
            this.speedKmh = Math.max(0, kmh);
            this.lastSpeedAt = atMs || Date.now();
            this.speedSource = isDemo ? 'demo' : 'car';
        }
    }

    /** Phase 1: always refuses arming and records why for UI feedback. */
    requestArm() {
        this.armed = false;
        this.lastArmAttemptAt = Date.now();
        this.lastArmAttemptMsg = 'Locked out in Phase 1 (read-only build)';
        return { ok: false, reason: this.lastArmAttemptMsg };
    }

    disarm() {
        this.armed = false;
        return { ok: true };
    }

    evaluate(ecuOnline, opts) {
        const o = opts || {};
        const parkedOnly = o.parkedOnly !== false; // default true (safe)
        const heightLock = !!o.heightLock;
        const now = Date.now();
        const ageMs = this.lastSpeedAt ? Math.max(0, now - this.lastSpeedAt) : null;
        const speedFresh = ageMs !== null && ageMs <= SPEED_STALE_MS;
        const stationary = speedFresh && this.speedKmh !== null && this.speedKmh < STATIONARY_THRESHOLD_KMH;
        const speedGateBypassed = !parkedOnly;
        const speedGatePassed = speedGateBypassed || stationary;
        const online = !!ecuOnline;

        let blockReason = 'Phase 1 read-only lockout';
        if (!online) blockReason = 'ECU offline (no VDP/EHC response)';
        else if (!speedGateBypassed && !speedFresh) blockReason = 'Speed signal stale / unavailable';
        else if (!speedGateBypassed && !stationary) blockReason = 'Vehicle moving (' + this.speedKmh.toFixed(1) + ' km/h)';

        return {
            phase1Locked: this.phase1Locked,
            armed: false,
            parkedOnly,
            heightLock,
            speedKmh: this.speedKmh,
            speedAgeMs: ageMs,
            speedFresh,
            stationary,
            speedGateBypassed,
            speedGatePassed,
            ecuOnline: online,
            canArmInPhase2: speedGatePassed && online,
            blockReason,
            speedSource: this.speedSource,
            recentArmAttempt: this.lastArmAttemptAt && (now - this.lastArmAttemptAt < 4000) ? this.lastArmAttemptMsg : '',
        };
    }
}

module.exports = { SafetyInterlock, SPEED_STALE_MS, STATIONARY_THRESHOLD_KMH };
