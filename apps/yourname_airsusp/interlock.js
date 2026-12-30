'use strict';
/**
 * interlock.js - Phase 2 Safety Interlock State Machine for G05 Air Suspension.
 *
 * Implements SAFETY.md:
 *   - Always boots DISARMED (never persisted across restarts).
 *   - Two-step confirmation to arm (DISARMED -> ARMING_CONFIRM [5s] -> ARMED).
 *   - Hard-gates arming and actuation on Speed == 0 km/h + fresh timestamp unless
 *     the user explicitly disables "Parked only (speed gate)" in Settings.
 *   - Enforces strict +/-60 mm mechanical bounds.
 *   - Auto-disarms immediately on movement (when Parked only is On), ECU offline,
 *     screen hidden, or any UDS NRC / transport error.
 */

const C = require('./catalog_g05');

const SPEED_STALE_MS = 2500;
const STATIONARY_THRESHOLD_KMH = 0.5;
const CONFIRM_WINDOW_MS = 5000;

class SafetyInterlock {
    constructor() {
        this.state = 'DISARMED';      // DISARMED | ARMING_CONFIRM | ARMED | ACTUATING
        this.confirmExpiresAt = 0;
        this.speedKmh = null;
        this.lastSpeedAt = 0;
        this.speedSource = 'none';    // 'car' | 'demo' | 'none'
        this.lastStatusMsg = '';
        this.lastStatusAt = 0;
    }

    /** Feed a speed observation from car.js. */
    updateSpeed(kmh, isDemo, atMs) {
        if (typeof kmh === 'number' && isFinite(kmh)) {
            this.speedKmh = Math.max(0, kmh);
            this.lastSpeedAt = atMs || Date.now();
            this.speedSource = isDemo ? 'demo' : 'car';
        }
    }

    _note(msg) {
        this.lastStatusMsg = msg;
        this.lastStatusAt = Date.now();
    }

    /** Validate a target mm offset against +/-60 mm safety bounds. */
    validateOffsetMm(mm) {
        if (typeof mm !== 'number' || !isFinite(mm)) return { ok: false, reason: 'Invalid mm offset' };
        if (mm < C.CONTROL.MIN_OFFSET_MM || mm > C.CONTROL.MAX_OFFSET_MM) {
            return { ok: false, reason: `Out of bounds (${C.CONTROL.MIN_OFFSET_MM}..+${C.CONTROL.MAX_OFFSET_MM} mm)` };
        }
        return { ok: true };
    }

    /**
     * Two-step Arm / Disarm press handler:
     *   DISARMED       -> ARMING_CONFIRM (5s window) if interlocks pass
     *   ARMING_CONFIRM -> ARMED if confirmed within 5s and interlocks pass
     *   ARMED          -> DISARMED
     */
    toggleArm(ecuOnline, opts) {
        const snap = this.evaluate(ecuOnline, opts);
        if (this.state === 'ARMED' || this.state === 'ACTUATING') {
            return this.disarm('Disarmed by user');
        }
        if (!snap.canArmInPhase2) {
            this.state = 'DISARMED';
            this.confirmExpiresAt = 0;
            this._note('Cannot arm: ' + snap.blockReason);
            return { ok: false, reason: snap.blockReason };
        }
        const now = Date.now();
        if (this.state === 'ARMING_CONFIRM' && now <= this.confirmExpiresAt) {
            this.state = 'ARMED';
            this.confirmExpiresAt = 0;
            this._note('ARMED — ready for height command');
            return { ok: true, state: 'ARMED' };
        }
        this.state = 'ARMING_CONFIRM';
        this.confirmExpiresAt = now + CONFIRM_WINDOW_MS;
        this._note('Press Confirm within 5s to ARM');
        return { ok: true, state: 'ARMING_CONFIRM' };
    }

    beginActuating() {
        if (this.state !== 'ARMED') return false;
        this.state = 'ACTUATING';
        return true;
    }

    endActuating(ok, msg) {
        if (this.state === 'ACTUATING') this.state = ok ? 'ARMED' : 'DISARMED';
        if (msg) this._note(msg);
    }

    disarm(reason) {
        const was = this.state;
        this.state = 'DISARMED';
        this.confirmExpiresAt = 0;
        if (reason && was !== 'DISARMED') this._note(reason);
        return { ok: true, state: 'DISARMED' };
    }

    evaluate(ecuOnline, opts) {
        const o = opts || {};
        const parkedOnly = o.parkedOnly !== false;
        const heightLock = !!o.heightLock;
        const now = Date.now();
        const ageMs = this.lastSpeedAt ? Math.max(0, now - this.lastSpeedAt) : null;
        const speedFresh = ageMs !== null && ageMs <= SPEED_STALE_MS;
        const stationary = speedFresh && this.speedKmh !== null && this.speedKmh < STATIONARY_THRESHOLD_KMH;
        const speedGateBypassed = !parkedOnly;
        const speedGatePassed = speedGateBypassed || stationary;
        const online = !!ecuOnline;
        const canArm = speedGatePassed && online;

        // Enforce state-machine timeouts and automatic fail-safe disarm
        if (this.state === 'ARMING_CONFIRM' && now > this.confirmExpiresAt) {
            this.state = 'DISARMED';
            this.confirmExpiresAt = 0;
            this._note('Arm confirmation timed out');
        }
        if ((this.state === 'ARMED' || this.state === 'ACTUATING') && !canArm) {
            const why = !online ? 'Auto-disarmed: VDP offline' : 'Auto-disarmed: vehicle moving';
            this.disarm(why);
        }

        let blockReason = '';
        if (!online) blockReason = 'VDP offline (no response)';
        else if (!speedGateBypassed && !speedFresh) blockReason = 'Speed signal stale / unavailable';
        else if (!speedGateBypassed && !stationary) blockReason = 'Vehicle moving (' + this.speedKmh.toFixed(1) + ' km/h)';

        const confirmSecLeft = this.state === 'ARMING_CONFIRM'
            ? Math.max(0, Math.ceil((this.confirmExpiresAt - now) / 1000))
            : 0;

        return {
            state: this.state,
            armed: this.state === 'ARMED' || this.state === 'ACTUATING',
            armingConfirm: this.state === 'ARMING_CONFIRM',
            actuating: this.state === 'ACTUATING',
            confirmSecLeft,
            parkedOnly,
            heightLock,
            speedKmh: this.speedKmh,
            speedAgeMs: ageMs,
            speedFresh,
            stationary,
            speedGateBypassed,
            speedGatePassed,
            ecuOnline: online,
            canArmInPhase2: canArm,
            blockReason,
            speedSource: this.speedSource,
            statusMsg: this.lastStatusAt && (now - this.lastStatusAt < 6000) ? this.lastStatusMsg : '',
        };
    }
}

module.exports = { SafetyInterlock, SPEED_STALE_MS, STATIONARY_THRESHOLD_KMH };
