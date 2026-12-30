'use strict';
/**
 * main.js - BMW X5 (G05) 2-Axle Air Suspension Monitor (Phase 1 — Strictly Read-Only).
 *
 * Uses kit/runtime/mgu.js + record.js + display.js (mgu-renderd 60 fps GPU path with
 * automatic software PNG fallback) and native HMI Focusable=3 bar buttons.
 *
 * Tabs:
 *   0: Ride Height  - G05 silhouette, 4-corner live mm + target delta, factory level L1..L5, status pills
 *   1: Presets      - Target height preset scaffold, locked Arm/Disarm toggle, live safety interlocks
 *   2: Diagnostics  - VDP & EHC reachability, UDS latency, active DTCs (0x19 02 0C), probe & JSON dump
 */

const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { withAlpha } = require('./kit/canvas');
const { statusInfo, hex } = require('./kit/diag');
const C = require('./catalog_g05');
const { AirSuspReader } = require('./reader');
const { SafetyInterlock } = require('./interlock');

const PAGES = ['Ride Height', 'Presets', 'Diagnostics'];
const GREEN = '#2fd27a';
const BLUE = '#81c4ff';
const AMBER = '#ffb020';
const RED = '#ef2b2d';

const isNum = (v) => typeof v === 'number' && isFinite(v);
const fmtMm = (v) => (isNum(v) ? v.toFixed(1) : '--');
const fmtSigned = (v) => (isNum(v) ? (v >= 0 ? '+' : '') + v.toFixed(1) : '--');

function ageText(ts) {
    if (!ts) return 'never';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 2) return 'just now';
    if (s < 60) return s + 's ago';
    return Math.floor(s / 60) + 'm ago';
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const car = new Car(ctx, ['speed', 'condition']);
        const reader = new AirSuspReader(ctx);
        const interlock = new SafetyInterlock();

        let page = 0;
        let selectedPreset = 3; // Normal
        let customMm = -10;     // Stepper-adjustable custom offset (-60..+60 mm, 5 mm steps)
        let diagView = 0;       // 0 = Diff, 1 = Raw DIDs, 2 = ECUs, 3 = VDP DIDs
        let ex = 0;
        let dumpStatus = '';

        car.onSample((d, tMs) => {
            if (isNum(d.speed)) {
                interlock.updateSpeed(d.speed, d.demo, tMs);
                reader.feedSpeed(d.speed);
            }
        });

        // Native HMI bar button handlers (work when touch routing is off or standard layout)
        ui.onClick('BTN_PAGE', () => {
            page = (page + 1) % PAGES.length;
        });

        ui.onClick('BTN_SELECT', () => {
            if (page === 0 && reader.isMock()) {
                reader.mock.cycleSimLevel();
            } else if (page === 1) {
                selectedPreset = (selectedPreset + 1) % C.PRESETS.length;
            } else if (page === 2 && reader.isMock()) {
                reader.mock.toggleSampleDtc();
            }
        });

        ui.onClick('BTN_ACTION', () => {
            const opts = { parkedOnly: settings.get('parkedOnly') !== false, heightLock: !!settings.get('heightLock') };
            if (page === 1) {
                interlock.toggleArm(reader.ecuOnline(), opts);
            } else if (page === 2) {
                const res = reader.dumpSnapshot(interlock.evaluate(reader.ecuOnline(), opts));
                dumpStatus = res.ok ? 'Saved airsusp-snapshot.json' : ('Dump failed: ' + res.error);
            } else if (page === 0) {
                reader.runProbe().catch((e) => log.warn('probe: ' + e));
            }
        });

        ctx.onTab((i) => { page = i; });
        ['BTN_SELECT', 'BTN_ACTION'].forEach((b) => ctx.hideButton(b));

        ui.onVisible((name, on) => {
            if (name === 'MAIN') {
                reader.setVisible(on);
                if (!on) interlock.disarm('Auto-disarmed: screen closed');
            }
        });
        reader.setVisible(ui.isVisible('MAIN'));
        reader.init().catch((e) => log.warn('airsusp diag init: ' + e));

        /* ---------- Drawing Helpers ---------- */

        function drawCornerCard(cv, t, x, y, w, h, label, offsetMm, targetOffsetMm, wheelSide, mvVal) {
            const absMm = isNum(offsetMm) ? C.NOMINAL_BASE_MM + offsetMm : null;
            const deltaMm = isNum(offsetMm) ? offsetMm - targetOffsetMm : null;
            const smOffset = G.smooth('corner:' + label, isNum(offsetMm) ? offsetMm : 0, 12);
            const deltaCol = !isNum(deltaMm) ? t.dim : Math.abs(deltaMm) <= 3 ? GREEN : Math.abs(deltaMm) <= 10 ? AMBER : RED;

            cv.roundRect(x, y, w, h, 10, withAlpha(t.panelTop, 0.92));
            cv.strokeRoundRect(x, y, w, h, 10, 1.5, withAlpha(t.panelEdge, 0.95));

            // Corner title + delta from target (pure ASCII so BMW Latin font never shows '?')
            const textX = wheelSide === 'right' ? x + 36 : x + 16;
            cv.text(label, textX, y + 32, 24, BLUE, { font: 'bold' });
            cv.text(isNum(deltaMm) ? 'DEV ' + fmtSigned(deltaMm) + ' mm' : (isNum(mvVal) ? mvVal + ' mV' : 'DEV --'),
                x + w - 16, y + 32, 19, isNum(deltaMm) ? deltaCol : GREEN, { align: 'right', font: 'bold' });

            // Main ride height readout (mm if calibrated, else live DC07 sensor mV on real car!)
            const mainVal = isNum(absMm) ? fmtMm(absMm) : (isNum(mvVal) ? String(mvVal) : '--');
            const mainUnit = isNum(absMm) ? 'mm' : (isNum(mvVal) ? 'mV' : 'mm');
            cv.text(mainVal, textX, y + 92, 46, t.text, { font: 'num' });
            cv.text(mainUnit, textX + cv.textWidth(mainVal, 46, { font: 'num' }) + 8, y + 90, 20, t.dim);

            // Offset from nominal Normal (0 mm) or live DC07 tag
            const subLine = isNum(offsetMm)
                ? ('Offset ' + fmtSigned(offsetMm) + ' mm')
                : (isNum(mvVal) ? 'Live VDP DC07 sensor' : 'Waiting for VDP');
            cv.text(subLine, textX, y + 126, 18, t.dim);

            // Vertical travel indicator bar (-65 .. +65 mm, with factory +/-40 mm ticks)
            const bx = wheelSide === 'left' ? x + w - 22 : x + 10;
            const by = y + 48;
            const bh = h - 62;
            const bw = 10;
            cv.roundRect(bx, by, bw, bh, 5, t.track);
            // Center tick (0 mm) and factory limit ticks (+40 / -40 mm)
            cv.fillRect(bx - 2, by + bh / 2 - 1, bw + 4, 2, withAlpha(t.text, 0.35));
            const limTop = by + bh * (1 - (40 + 65) / 130);
            const limBot = by + bh * (1 - (-40 + 65) / 130);
            cv.fillRect(bx - 2, limTop, bw + 4, 1.5, withAlpha(AMBER, 0.55));
            cv.fillRect(bx - 2, limBot, bw + 4, 1.5, withAlpha(AMBER, 0.55));
            const norm = G.clamp((smOffset + 65) / 130, 0, 1);
            const markerY = by + bh * (1 - norm);
            const fillTop = Math.min(markerY, by + bh / 2);
            const fillH = Math.max(4, Math.abs(markerY - (by + bh / 2)));
            const barCol = Math.abs(smOffset) > 42 ? AMBER : BLUE;
            cv.roundRect(bx, fillTop, bw, fillH, 4, barCol);
            cv.circle(bx + bw / 2, markerY, 5, t.text);
        }

        function drawG05Silhouette(cv, t, cx, cy, corners, targetOffset) {
            // Clean top-down BMW X5 (G05) chassis silhouette centered at (cx, cy)
            const bw = 156, bh = 316;
            const x0 = cx - bw / 2, y0 = cy - bh / 2;

            // Subtle underglow / shadow
            cv.roundRect(x0 - 8, y0 - 8, bw + 16, bh + 16, 42, withAlpha(BLUE, 0.08));

            // 4 wheels protruding slightly from fenders
            const wheels = [
                { k: 'fl', x: x0 - 12, y: y0 + 44, w: 18, h: 64 },
                { k: 'fr', x: x0 + bw - 6, y: y0 + 44, w: 18, h: 64 },
                { k: 'rl', x: x0 - 12, y: y0 + bh - 108, w: 18, h: 64 },
                { k: 'rr', x: x0 + bw - 6, y: y0 + bh - 108, w: 18, h: 64 },
            ];
            wheels.forEach((wh) => {
                const v = corners[wh.k];
                const d = isNum(v) ? Math.abs(v - targetOffset) : 99;
                const col = !isNum(v) ? t.tick : d <= 3 ? GREEN : d <= 10 ? AMBER : RED;
                cv.roundRect(wh.x, wh.y, wh.w, wh.h, 6, withAlpha(col, 0.35));
                cv.strokeRoundRect(wh.x, wh.y, wh.w, wh.h, 6, 2, col);
            });

            // Main body shell
            cv.card(x0, y0, bw, bh, 36, [[0, withAlpha(t.panelTop, 0.95)], [1, withAlpha(t.panelBottom, 0.95)]]);
            cv.strokeRoundRect(x0, y0, bw, bh, 36, 2.5, withAlpha(t.text, 0.45));

            // Front kidney grille accent
            cv.roundRect(cx - 26, y0 + 4, 22, 7, 3, withAlpha(BLUE, 0.7));
            cv.roundRect(cx + 4, y0 + 4, 22, 7, 3, withAlpha(BLUE, 0.7));

            // Windshield & panoramic roof glasshouse
            cv.roundRect(x0 + 22, y0 + 76, bw - 44, 166, 18, withAlpha('#000000', 0.42));
            cv.strokeRoundRect(x0 + 22, y0 + 76, bw - 44, 166, 18, 1.5, withAlpha(t.text, 0.25));

            // Center longitudinal axle line + front/rear axle bars
            cv.line(cx, y0 + 76, cx, y0 + bh - 76, 1.5, withAlpha(BLUE, 0.35));
            cv.line(x0 + 6, y0 + 76, x0 + bw - 6, y0 + 76, 2, withAlpha(BLUE, 0.5));
            cv.line(x0 + 6, y0 + bh - 76, x0 + bw - 6, y0 + bh - 76, 2, withAlpha(BLUE, 0.5));

            // Center model label
            cv.text('G05 X5', cx, cy - 6, 20, t.text, { align: 'center', font: 'bold' });
            cv.text('2-AXLE AIR', cx, cy + 18, 15, t.dim, { align: 'center' });
        }

        function drawStatusPill(cv, t, x, y, text, color) {
            const w = Math.max(90, cv.textWidth(text, 17, { font: 'bold' }) + 26);
            cv.roundRect(x, y, w, 30, 15, withAlpha(color, 0.18));
            cv.strokeRoundRect(x, y, w, 30, 15, 1.5, withAlpha(color, 0.85));
            cv.text(text, x + w / 2, y + 21, 17, color, { align: 'center', font: 'bold' });
            return w;
        }

        /* ---------- Tab 1: Ride Height (Main) ---------- */
        function drawRideHeight(cv, t, il) {
            const lv = C.levelById(reader.live.activeLevel);
            const tgt = C.levelById(reader.live.targetLevel);
            const corners = reader.live.corners;

            G.panel(cv, t, 24, 44, 1020, 468, '4-Corner Ride Height (VDP)');

            // Status pills along top-right of main panel
            const modeText = reader.isMock() ? 'SIM' : (reader.ecuOnline() ? 'LIVE' : 'OFFLINE');
            const modeCol = reader.isMock() ? AMBER : (reader.ecuOnline() ? GREEN : RED);
            const armText = il.armed ? 'ARMED' : il.armingConfirm ? 'CONFIRM' : 'DISARMED';
            const armCol = il.armed ? RED : il.armingConfirm ? AMBER : t.dim;
            let px = 1024;
            const pills = [
                { text: armText, color: armCol },
                { text: modeText, color: modeCol },
                { text: 'VDP 0x76', color: BLUE },
            ];
            pills.forEach((p) => {
                const pw = Math.max(92, cv.textWidth(p.text, 17, { font: 'bold' }) + 26);
                px -= pw;
                drawStatusPill(cv, t, px, 56, p.text, p.color);
                px -= 10;
            });

            const midY = 292 + ex / 2;
            drawG05Silhouette(cv, t, 534, midY, corners, tgt.offsetMm);

            // 4 corner cards flanking the silhouette
            const cw = 326, ch = 152;
            const topY = 114 + ex * 0.15;
            const botY = 324 + ex * 0.65;
            const mv = reader.live.voltagesMv || {};
            drawCornerCard(cv, t, 46, topY, cw, ch, 'FL  Front Left', corners.fl, tgt.offsetMm, 'left', mv.fl);
            drawCornerCard(cv, t, 696, topY, cw, ch, 'FR  Front Right', corners.fr, tgt.offsetMm, 'right', mv.fr);
            drawCornerCard(cv, t, 46, botY, cw, ch, 'RL  Rear Left', corners.rl, tgt.offsetMm, 'left', mv.rl);
            drawCornerCard(cv, t, 696, botY, cw, ch, 'RR  Rear Right', corners.rr, tgt.offsetMm, 'right', mv.rr);

            // Right panel: Active Factory & Extended Levels (L6 .. L0)
            G.panel(cv, t, 1064, 44, 512, 468, 'Ride Height Level (EHC)');

            // 7 levels stacked L6 Max Lift (top) -> L0 Ultra Low (bottom)
            const levelsDesc = C.LEVELS.slice().reverse();
            levelsDesc.forEach((item, idx) => {
                const ly = 96 + idx * 38;
                const isActive = item.id === lv.id;
                const isTarget = item.id === tgt.id && reader.live.leveling;
                const accent = item.extended ? AMBER : BLUE;
                const bgCol = isActive ? withAlpha(accent, 0.22) : isTarget ? withAlpha(AMBER, 0.16) : withAlpha('#ffffff', 0.03);
                const edgeCol = isActive ? accent : isTarget ? AMBER : item.extended ? withAlpha(AMBER, 0.28) : withAlpha('#ffffff', 0.08);
                cv.roundRect(1084, ly, 472, 33, 7, bgCol);
                cv.strokeRoundRect(1084, ly, 472, 33, 7, isActive || isTarget ? 1.5 : 1, edgeCol);
                cv.text(item.code + '  ' + item.name, 1100, ly + 23, 20, isActive ? t.text : (item.extended ? withAlpha(AMBER, 0.85) : t.dim), { font: isActive ? 'bold' : 'label' });
                if (isActive && il.heightLock) {
                    cv.text('LOCKED', 1434, ly + 22, 14, AMBER, { align: 'right', font: 'bold' });
                } else if (item.extended) {
                    cv.text('EXT', 1434, ly + 22, 14, AMBER, { align: 'right', font: 'bold' });
                } else if (isTarget) {
                    cv.text('LEVELING', 1434, ly + 22, 14, AMBER, { align: 'right', font: 'bold' });
                }
                const offStr = (item.offsetMm > 0 ? '+' : '') + item.offsetMm + ' mm';
                cv.text(offStr, 1540, ly + 23, 19, isActive ? accent : t.dim, { align: 'right', font: 'num' });
                if (cv.own && reader.isMock()) {
                    cv.target(1084, ly, 472, 33, () => { reader.mock.setSimLevel(item.id); }, 'lvl:' + item.id, 7);
                }
            });

            // Bottom telemetry summary
            const ty = 374;
            cv.fillRect(1084, ty - 12, 472, 1, withAlpha(t.text, 0.14));
            const rows = [
                reader.isMock()
                    ? ['Reservoir pressure', isNum(reader.live.pressureBar) ? reader.live.pressureBar.toFixed(1) + ' bar' : '--']
                    : ['VDP battery (400E)', isNum(reader.live.battV) ? reader.live.battV.toFixed(2) + ' V' : '--'],
                reader.isMock()
                    ? ['Compressor temp', isNum(reader.live.compTempC) ? Math.round(reader.live.compTempC) + ' °C' : '--']
                    : ['4-corner avg', isNum(corners.fl) ? fmtSigned((corners.fl + corners.fr + corners.rl + corners.rr) / 4) + ' mm' : '--'],
                ['Vehicle speed', isNum(il.speedKmh) ? il.speedKmh.toFixed(1) + ' km/h' : '--'],
            ];
            rows.forEach((r, i) => {
                const ry = ty + 18 + i * 32;
                cv.text(r[0], 1088, ry, 20, t.dim);
                cv.text(r[1], 1550, ry, 22, t.text, { align: 'right', font: 'num' });
            });

            // Bottom quick controls: Height Lock toggle (all modes) + Sim Level + (Mock mode)
            if (cv.own) {
                const lockLabel = il.heightLock ? 'Unlock Height' : 'Lock Height';
                G.button(cv, t, 1084, 464 + ex, 226, 38, lockLabel, () => {
                    settings.set('heightLock', !settings.get('heightLock'));
                }, { key: 'lockHeight', color: il.heightLock ? AMBER : null, primary: il.heightLock });
                if (reader.isMock()) {
                    G.button(cv, t, 1326, 464 + ex, 230, 38, 'Sim Level +', () => { reader.mock.cycleSimLevel(); }, { key: 'simLvl' });
                } else {
                    G.button(cv, t, 1326, 464 + ex, 230, 38, 'Probe DIDs', () => { reader.runProbe(); }, { key: 'probeMain', busy: reader.probing });
                }
            }
        }

        /* ---------- Tab 2: Presets (Phase 2 Armed Height Control) ---------- */
        function drawPresets(cv, t, il) {
            const selPreset = C.PRESETS[selectedPreset] || C.PRESETS[3];
            G.panel(cv, t, 24, 44, 980, 468, 'Height Presets (VDP 0x76 Control)');
            const subRight = il.armed ? 'ARMED — Tap Apply to send height offset' : 'Arm on the right to enable Apply / OEM Reset';
            cv.text(subRight, 984, 86, 18, il.armed ? GREEN : t.dim, { align: 'right' });

            const cols = 2, cw = 458, ch = 78, gapX = 24, gapY = 12;
            C.PRESETS.forEach((p, idx) => {
                const col = idx % cols, row = Math.floor(idx / cols);
                const px = 44 + col * (cw + gapX);
                const py = 102 + row * (ch + gapY);
                const isCustom = p.id === 'test10';
                const mmVal = isCustom ? customMm : p.targetOffsetMm;
                const sel = idx === selectedPreset;
                const accent = (p.extended || Math.abs(mmVal) > 40) ? AMBER : BLUE;
                cv.roundRect(px, py, cw, ch, 10, sel ? withAlpha(accent, 0.18) : withAlpha('#ffffff', 0.04));
                cv.strokeRoundRect(px, py, cw, ch, 10, sel ? 2 : 1, sel ? accent : p.extended ? withAlpha(AMBER, 0.35) : withAlpha('#ffffff', 0.14));
                const title = isCustom ? 'Custom Step' : (p.label + (p.extended ? '  [EXT]' : ''));
                cv.text(title, px + 18, py + 34, 23, sel ? t.text : (p.extended ? AMBER : t.dim), { font: 'bold' });
                const off = (mmVal > 0 ? '+' : '') + mmVal + ' mm';
                cv.text(off, px + cw - 18, py + 34, 23, sel ? accent : t.dim, { align: 'right', font: 'num' });
                if (isCustom && cv.own) {
                    cv.text('Fine tune (±5 mm)', px + 18, py + 62, 16, t.dim);
                    G.button(cv, t, px + cw - 186, py + 41, 82, 30, '-5 mm', () => {
                        selectedPreset = idx;
                        customMm = Math.max(-60, customMm - 5);
                    }, { key: 'custMinus' });
                    G.button(cv, t, px + cw - 96, py + 41, 82, 30, '+5 mm', () => {
                        selectedPreset = idx;
                        customMm = Math.min(60, customMm + 5);
                    }, { key: 'custPlus' });
                    cv.target(px, py, cw - 196, ch, () => { selectedPreset = idx; }, 'preset:' + p.id, 10);
                } else {
                    cv.text(p.desc, px + 18, py + 62, 17, t.dim);
                    if (cv.own) {
                        cv.target(px, py, cw, ch, () => { selectedPreset = idx; }, 'preset:' + p.id, 10);
                    }
                }
            });

            // Phase 2 Apply + Direct DC11 Level + OEM Reset action bar
            const fy = 462 + ex;
            const targetMm = selPreset.id === 'test10' ? customMm : selPreset.targetOffsetMm;
            const targetLabel = selPreset.id === 'test10' ? 'Custom' : selPreset.label;
            if (cv.own) {
                const applyLbl = reader.controlBusy
                    ? 'Sending...'
                    : ('Apply ' + targetLabel + ' (' + (targetMm >= 0 ? '+' : '') + targetMm + 'mm)');
                G.button(cv, t, 44, fy, 330, 38, applyLbl, () => {
                    reader.applyHeightOffset(targetMm, interlock);
                }, { key: 'applyPreset', primary: il.armed, color: Math.abs(targetMm) > 40 ? AMBER : BLUE, busy: !il.armed || reader.controlBusy });

                const dc11Code = targetMm < 0 ? C.CONTROL.VEHICLE_HEIGHT_ENUM.LOW
                    : targetMm > 0 ? C.CONTROL.VEHICLE_HEIGHT_ENUM.HIGH
                    : C.CONTROL.VEHICLE_HEIGHT_ENUM.NORMAL;
                const dc11Name = targetMm < 0 ? 'Low' : targetMm > 0 ? 'High' : 'Norm';
                G.button(cv, t, 386, fy, 178, 38, 'DC11 ' + dc11Name, () => {
                    reader.applyDirectLevel(dc11Code, dc11Name, interlock);
                }, { key: 'dc11Btn', color: BLUE, busy: !il.armed || reader.controlBusy });

                G.button(cv, t, 576, fy, 168, 38, 'OEM Reset', () => {
                    reader.resetToFactoryOem(interlock);
                }, { key: 'oemReset', color: GREEN, busy: !il.armed || reader.controlBusy });
            }
            // Show full NRC code without truncating the hex digits!
            const ctrlTxt = reader.lastControlResult || (il.armed ? 'Ready' : 'DISARMED');
            const clipCtrl = ctrlTxt.length > 30 ? ctrlTxt.slice(0, 29) : ctrlTxt;
            cv.text(clipCtrl, 986, fy + 26, 16, reader.lastControlOk === false ? RED : (reader.lastControlOk ? GREEN : t.dim), { align: 'right' });

            // Right panel: Arm / Disarm (2-Step) + Real-Time Safety Interlocks
            G.panel(cv, t, 1024, 44, 552, 468, 'Arm / Disarm & Safety Interlocks');

            const lockBoxY = 104;
            const stCol = il.armed ? GREEN : il.armingConfirm ? AMBER : RED;
            const stTitle = il.actuating ? 'STATE: ACTUATING'
                : il.armed ? 'STATE: ARMED'
                : il.armingConfirm ? ('CONFIRM ARM (' + il.confirmSecLeft + 's)')
                : 'STATE: DISARMED';
            const stSub = il.statusMsg || (il.armed ? 'Height commands enabled — tap Disarm anytime'
                : il.armingConfirm ? 'Tap Confirm to arm VDP 0x76 height control'
                : 'Always boots disarmed — 2-step confirm to arm');
            cv.roundRect(1044, lockBoxY, 512, 84, 10, withAlpha(stCol, 0.12));
            cv.strokeRoundRect(1044, lockBoxY, 512, 84, 10, 1.5, withAlpha(stCol, 0.65));
            cv.text(stTitle, 1064, lockBoxY + 34, 22, stCol, { font: 'bold' });
            const clipSub = stSub.length > 42 ? stSub.slice(0, 39) + '...' : stSub;
            cv.text(clipSub, 1064, lockBoxY + 64, 17, t.dim);
            if (cv.own) {
                const btnLbl = il.armed ? 'DISARM' : il.armingConfirm ? 'CONFIRM' : 'ARM';
                const btnCol = il.armed ? RED : il.armingConfirm ? AMBER : BLUE;
                G.button(cv, t, 1412, lockBoxY + 20, 128, 44, btnLbl, () => {
                    interlock.toggleArm(reader.ecuOnline(), {
                        parkedOnly: settings.get('parkedOnly') !== false,
                        heightLock: !!settings.get('heightLock'),
                    });
                }, { key: 'armBtn', color: btnCol, primary: il.armed || il.armingConfirm });
            }

            // Live interlock rows
            const spdVal = isNum(il.speedKmh) ? il.speedKmh.toFixed(1) + ' km/h' : 'NO SIGNAL';
            const lvNow = C.levelById(reader.live.activeLevel);
            const checks = [
                {
                    label: 'Speed == 0 km/h',
                    col: il.speedGateBypassed ? AMBER : (il.stationary ? GREEN : RED),
                    val: il.speedGateBypassed ? ('BYPASSED (' + spdVal + ')') : spdVal,
                },
                {
                    label: 'Control State',
                    col: il.armed ? GREEN : il.armingConfirm ? AMBER : t.dim,
                    val: il.state,
                },
                {
                    label: 'VDP 0x76 Online',
                    col: il.ecuOnline ? GREEN : RED,
                    val: il.ecuOnline ? (reader.isMock() ? 'ONLINE (SIM)' : ('ONLINE (' + (reader.ecus.VDP.sgbd || '0x76') + ')')) : 'OFFLINE',
                },
                {
                    label: 'Height Lock (Hold)',
                    col: il.heightLock ? AMBER : t.dim,
                    val: il.heightLock ? ('LOCKED (' + lvNow.code + ')') : 'OFF (OEM AUTO)',
                },
            ];

            checks.forEach((c, i) => {
                const ry = 208 + i * 48;
                cv.roundRect(1044, ry, 512, 40, 8, withAlpha('#ffffff', 0.03));
                cv.circle(1066, ry + 20, 7, c.col);
                cv.text(c.label, 1086, ry + 26, 20, t.text);
                cv.text(c.val, 1540, ry + 26, 19, c.col, { align: 'right', font: 'bold' });
            });

            // Quick toggles on Presets tab for Parked-Only bypass & Height Lock (mirrors Settings)
            if (cv.own) {
                const by = 408;
                G.button(cv, t, 1044, by, 248, 38, il.parkedOnly ? 'Parked Only: ON' : 'Parked Only: OFF', () => {
                    settings.set('parkedOnly', !settings.get('parkedOnly'));
                }, { key: 'toggleParked', color: il.parkedOnly ? null : AMBER, primary: !il.parkedOnly });
                G.button(cv, t, 1308, by, 248, 38, il.heightLock ? 'Height Lock: ON' : 'Height Lock: OFF', () => {
                    settings.set('heightLock', !settings.get('heightLock'));
                }, { key: 'toggleLockP2', color: il.heightLock ? AMBER : null, primary: il.heightLock });
            }

            // Overall Phase 2 interlock readiness readout
            const sumY = 464 + ex;
            const readyCol = il.armed ? GREEN : il.canArmInPhase2 ? (il.speedGateBypassed ? AMBER : GREEN) : RED;
            cv.roundRect(1044, sumY - 4, 512, 38, 8, withAlpha(readyCol, 0.14));
            const sumTxt = il.armed
                ? 'ARMED — Select preset & tap Apply'
                : il.canArmInPhase2
                    ? (il.speedGateBypassed ? 'SPEED GATE BYPASSED — Tap ARM' : 'Interlocks PASS — Tap ARM (2-step)')
                    : ('Blocked: ' + il.blockReason);
            cv.text(sumTxt, 1300, sumY + 22, 18, readyCol, { align: 'center', font: 'bold' });
        }

        /* ---------- Tab 3: Diagnostics & Raw Dump ---------- */
        function drawDiagnostics(cv, t, il) {
            // Top-left: VDP (0x76) Reachability card
            const vdp = reader.ecus.VDP;
            G.panel(cv, t, 24, 44, 764, 150, 'VDP (0x76) — Air Susp + Sensors');
            const vdpStatus = vdp.online ? (reader.isMock() ? 'ONLINE · SIM' : 'ONLINE') : 'OFFLINE';
            drawStatusPill(cv, t, 24 + 590, 56, vdpStatus, vdp.online ? GREEN : RED);
            const latStr = isNum(vdp.lastLatencyMs) ? vdp.lastLatencyMs + ' ms' : '--';
            cv.text('SGBD (F150): ' + (vdp.sgbd || '--'), 44, 128, 21, t.text);
            cv.text('Latency: ' + latStr, 404, 128, 21, BLUE, { font: 'num' });
            cv.text('DTCs: ' + vdp.dtcs.length, 768, 128, 21, vdp.dtcs.length ? AMBER : GREEN, { align: 'right', font: 'bold' });
            cv.text('Last reply: ' + ageText(vdp.lastReplyAt), 44, 168, 19, t.dim);
            cv.text('Read-only 0x22 / 0x19', 768, 168, 19, t.dim, { align: 'right' });

            // Top-right: Live VDP DC07 / DC08 Sensor Voltages (Integrated EHC in 0x76)
            G.panel(cv, t, 812, 44, 764, 150, 'VDP Live Sensors (DC07 / DC08)');
            drawStatusPill(cv, t, 812 + 570, 56, 'INTEGRATED', BLUE);
            const mv = reader.live.voltagesMv || {};
            const sup = reader.live.supplyMv || {};
            const mvTxt = isNum(mv.fl)
                ? ('FL ' + mv.fl + '  FR ' + mv.fr + '  RL ' + mv.rl + '  RR ' + mv.rr + ' mV')
                : 'Waiting for DC07 sensor mV...';
            const supTxt = isNum(sup.fl)
                ? ('5V Supply (DC08): ' + (sup.fl / 1000).toFixed(2) + 'V / ' + (sup.fr / 1000).toFixed(2) + 'V / ' + (sup.rl / 1000).toFixed(2) + 'V / ' + (sup.rr / 1000).toFixed(2) + 'V')
                : 'No separate 0x2D EHC on 2019 G05 (all in 0x76)';
            cv.text(mvTxt, 832, 128, 21, isNum(mv.fl) ? GREEN : t.dim, { font: 'num' });
            cv.text(supTxt, 832, 168, 18, t.dim);

            // Bottom-left: Active Suspension DTCs (0x19 02 0C)
            G.panel(cv, t, 24, 212, 620, 300, 'Active Suspension DTCs (0x19 02 0C)');
            const dtcs = reader.allDtcs();
            if (!dtcs.length) {
                cv.text('No active suspension DTCs', 334, 344 + ex / 2, 24, GREEN, { align: 'center' });
                cv.text('Polled via UDS 19 02 0C (read-only)', 334, 380 + ex / 2, 18, t.dim, { align: 'center' });
            } else {
                dtcs.slice(0, 5).forEach((d, i) => {
                    const y = 278 + i * 42;
                    const info = statusInfo(d.status);
                    const sc = info.sev === 'crit' ? RED : info.sev === 'warn' ? AMBER : t.dim;
                    cv.text(d.ecu, 44, y, 20, BLUE, { font: 'bold' });
                    cv.text('0x' + d.code, 118, y, 22, t.text, { font: 'num' });
                    cv.text('0x' + hex(d.status, 2) + ' ' + info.label, 624, y, 19, sc, { align: 'right', font: 'bold' });
                });
            }
            if (cv.own) {
                G.button(cv, t, 44, 462 + ex, 224, 38, 'Clear VDP DTCs',
                    () => { reader.clearVdpDtcs(); }, { key: 'clearVdpDtc', confirm: true, color: AMBER, busy: reader.controlBusy });
                if (reader.isMock()) {
                    G.button(cv, t, 280, 462 + ex, 190, 38, reader.mock.injectSampleDtc ? 'Clear Sim DTC' : 'Inject Sim DTC',
                        () => { reader.mock.toggleSampleDtc(); reader.readDtcs('VDP'); }, { key: 'simDtc' });
                } else if (reader.lastDtcClearMsg) {
                    cv.text(reader.lastDtcClearMsg, 624, 488 + ex, 17, GREEN, { align: 'right' });
                }
            }

            // Bottom-right: Before/After Level-Move Diff & Read-Only Discovery
            const panelTitles = ['Before / After Level-Move Diff', 'Raw UDS Responses', 'Discovered ECUs (22 F1 50)', 'VDP 0x76 Positive DIDs'];
            G.panel(cv, t, 664, 212, 912, 300, panelTitles[diagView]);

            // View switcher pills along top-right of bottom-right panel
            if (cv.own) {
                ['Diff', 'Raw', 'ECUs', 'DIDs'].forEach((lbl, idx) => {
                    G.button(cv, t, 1216 + idx * 88, 224, 80, 34, lbl, () => { diagView = idx; }, {
                        key: 'dv:' + idx,
                        primary: diagView === idx,
                    });
                });
            }

            if (diagView === 0) {
                if (reader.diffBusy) {
                    cv.text(reader.diffStatus || 'Reading VDP 0x76...', 1120, 348 + ex / 2, 23, AMBER, { align: 'center' });
                } else if (reader.diffResults.length) {
                    reader.diffResults.slice(0, 5).forEach((d, i) => {
                        const y = 282 + i * 34;
                        cv.text(d.did + ' (' + d.bytes + 'B)', 684, y, 18, GREEN, { font: 'num' });
                        const s = d.summary.length > 48 ? d.summary.slice(0, 45) + '...' : d.summary;
                        cv.text(s, 818, y, 18, t.text, { font: 'num' });
                        cv.text(d.changedCount + 'B chg', 1556, y, 17, AMBER, { align: 'right', font: 'bold' });
                    });
                } else {
                    const line1 = reader.baseline
                        ? ('Baseline saved (' + Object.keys(reader.baseline.dids).length + ' DIDs)')
                        : 'Step 1: Tap "1. Save Normal" at Normal height';
                    const line2 = reader.baseline
                        ? 'Now raise car UP (+20 mm) with console switch, then tap "2. Compare"'
                        : 'Step 2: Raise car with factory switch, then tap "2. Compare"';
                    cv.text(line1, 1120, 326 + ex / 2, 21, reader.baseline ? GREEN : t.text, { align: 'center', font: 'bold' });
                    cv.text(line2, 1120, 364 + ex / 2, 18, t.dim, { align: 'center' });
                }
            } else if (diagView === 1) {
                const keys = Object.keys(reader.records).slice(0, 5);
                if (!keys.length) {
                    cv.text('No UDS responses recorded yet', 1120, 340 + ex / 2, 22, t.dim, { align: 'center' });
                } else {
                    keys.forEach((k, i) => {
                        const r = reader.records[k];
                        const y = 282 + i * 34;
                        const tag = r.verified ? '' : '*';
                        cv.text(r.ecu + ' ' + r.did + tag, 684, y, 19, BLUE, { font: 'num' });
                        const val = r.ok ? (r.summary || r.rawHex) : (r.error || 'ERR');
                        const clipped = val.length > 42 ? val.slice(0, 39) + '...' : val;
                        cv.text(clipped, 820, y, 18, r.ok ? t.text : AMBER);
                        cv.text(isNum(r.latencyMs) ? r.latencyMs + 'ms' : '--', 1556, y, 18, t.dim, { align: 'right', font: 'num' });
                    });
                }
            } else if (diagView === 2) {
                if (reader.ecuScanning) {
                    cv.text('Scanning all ECUs via 22 F1 50...', 1120, 348 + ex / 2, 23, AMBER, { align: 'center' });
                } else if (!reader.discoveredEcus.length) {
                    cv.text('Tap "Scan ECUs" in Raw/ECUs to list responding modules', 1120, 348 + ex / 2, 20, t.dim, { align: 'center' });
                } else {
                    reader.discoveredEcus.slice(0, 10).forEach((e, i) => {
                        const col = i < 5 ? 0 : 1;
                        const row = i % 5;
                        const exX = 684 + col * 442;
                        const ey = 282 + row * 34;
                        const isVdp = e.addr === 0x76;
                        cv.text(e.hexAddr, exX, ey, 18, isVdp ? GREEN : BLUE, { font: 'num' });
                        const nm = e.name.length > 16 ? e.name.slice(0, 15) + '.' : e.name;
                        cv.text(nm, exX + 62, ey, 18, isVdp ? GREEN : t.text);
                        cv.text(e.sgbd || '--', exX + 416, ey, 18, isVdp ? GREEN : t.dim, { align: 'right', font: 'num' });
                    });
                }
            } else {
                const pr = reader.didScanProgress;
                if (reader.didScanning && !reader.discoveredDids.length) {
                    cv.text('Scanning VDP 0x76: ' + pr.done + ' / ' + pr.total + ' (found ' + pr.found + ')...', 1120, 348 + ex / 2, 22, AMBER, { align: 'center' });
                } else if (!reader.discoveredDids.length) {
                    cv.text('Tap "Scan DIDs" to discover live 0x22 DIDs on 0x76', 1120, 348 + ex / 2, 21, t.dim, { align: 'center' });
                } else {
                    const shown = reader.discoveredDids.slice(-5);
                    shown.forEach((d, i) => {
                        const y = 282 + i * 34;
                        cv.text(d.did + ' (' + d.bytes + 'B)', 684, y, 18, GREEN, { font: 'num' });
                        const hx = d.payloadHex.length > 42 ? d.payloadHex.slice(0, 39) + '...' : d.payloadHex;
                        cv.text(hx, 818, y, 17, t.text, { font: 'num' });
                        cv.text(d.latencyMs + 'ms', 1556, y, 17, t.dim, { align: 'right', font: 'num' });
                    });
                }
            }

            // Bottom action buttons
            const by = 462 + ex;
            if (cv.own) {
                G.button(cv, t, 684, by, 184, 38, '1. Save Normal',
                    () => { diagView = 0; reader.captureBaseline(); }, { key: 'saveBase', busy: reader.diffBusy || reader.didScanning });
                G.button(cv, t, 880, by, 176, 38, '2. Compare',
                    () => { diagView = 0; reader.compareAfterMove(); }, { key: 'cmpMove', primary: !!reader.baseline, busy: reader.diffBusy || reader.didScanning || !reader.baseline });
                G.button(cv, t, 1068, by, 150, 38, 'Dump JSON',
                    () => {
                        const res = reader.dumpSnapshot(il);
                        dumpStatus = res.ok ? 'Saved snapshot' : ('Error: ' + res.error);
                    }, { key: 'dumpSnap' });
            }
            const note = reader.diffStatus || dumpStatus || (reader.diffResults.length ? reader.diffResults.length + ' DIDs changed' : 'VDP 0x76 (0F1F50)');
            const clippedNote = note.length > 32 ? note.slice(0, 29) + '...' : note;
            cv.text(clippedNote, 1556, by + 26, 17, (reader.diffResults.length || dumpStatus) ? GREEN : t.dim, { align: 'right' });
        }

        /* ---------- Main 60 fps Render Loop ---------- */
        ctx.loop('MAIN', 10, () => {
            const t = ctx.theme();
            const cv = ctx.canvas(1600, 520).clear(t.bg);
            ex = G.pageBottom(cv) - G.BOTTOM;

            // Keep interlock & mock speed/policy synchronized even when stationary in emulator Manual mode
            const parkedOnly = settings.get('parkedOnly') !== false;
            const heightLock = !!settings.get('heightLock');
            reader.mock.setPolicy({ parkedOnly, heightLock });
            const d = car.data();
            if (isNum(d.speed) && (car.carPresent() || d.demo)) {
                interlock.updateSpeed(d.speed, d.demo, Date.now());
                reader.feedSpeed(d.speed);
            }
            const il = interlock.evaluate(reader.ecuOnline(), { parkedOnly, heightLock });

            const modeBadge = reader.isMock()
                ? { text: 'SIM', color: AMBER }
                : (reader.ecuOnline() ? { text: 'LIVE', color: GREEN } : { text: 'OFFLINE', color: RED });

            const badges = [
                modeBadge,
            ];
            if (heightLock) badges.push({ text: 'HOLD ' + C.levelById(reader.live.activeLevel).code, color: AMBER });
            badges.push({
                text: il.armed ? 'ARMED' : il.armingConfirm ? 'CONFIRM' : 'DISARMED',
                color: il.armed ? RED : il.armingConfirm ? AMBER : t.dim,
            });
            G.frame(cv, t, PAGES, page, badges);

            if (page === 0) drawRideHeight(cv, t, il);
            else if (page === 1) drawPresets(cv, t, il);
            else drawDiagnostics(cv, t, il);

            return ui.image('MAIN_GFX', cv);
        });
    },
});
