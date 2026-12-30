'use strict';
/**
 * main.js - Full-screen Tefillas Haderech (Traveler's Prayer) for BMW MGU (iDrive 7 & 8).
 *
 * Built on the idrive7-apps kit runtime (mgu-render/1 60 fps GPU + software PNG fallback):
 *   - Edge-to-edge full-screen illuminated prayer plaque (no BMW header or bottom bar)
 *   - Authentic Hebrew, English, Transliteration, and Bilingual views
 *   - Ashkenaz, Sefard / Ari, and Edot HaMizrach nusachim (+ optional same-day return & closing Pesukim)
 *   - Auto-fit typography so the entire prayer fills the screen cleanly without scrolling
 *   - Four curated liturgical themes: Midnight Gold, Warm Parchment, Night Amber, Sapphire Ivory
 *   - Auto-hiding minimal floating control dock (tap anywhere to show/hide) + Amen Safe Travels blessing
 */

const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { NUSACH_ORDER, getPrayer } = require('./prayers');
const { THEME_ORDER, getPalette } = require('./themes');

const VIEW_ORDER = ['he', 'bilingual', 'en', 'tr'];
const VIEW_LABELS = {
    he: 'עברית',
    bilingual: 'עברית + EN',
    en: 'English',
    tr: 'Translit',
};

const SIZE_ORDER = ['auto', 'large', 'xlarge', 'compact'];
const SIZE_LABELS = {
    auto: 'Fit',
    large: 'Large',
    xlarge: 'XL',
    compact: 'Compact',
};

const AUTO_HIDE_MS = 6500;
const FADE_MS = 450;

/* ---------------- Vector Ornament Primitives ---------------- */

function drawDiamond(cv, cx, cy, rx, ry, col) {
    cv.quad([[cx, cy - ry], [cx + rx, cy], [cx, cy + ry], [cx - rx, cy]], col);
}

function drawMagenDavid(cv, cx, cy, r, lineW, col) {
    const h = r * 0.8660254;
    const halfW = r * 0.8660254;
    const yOff = r * 0.5;
    // Upward triangle
    const u1 = [cx, cy - r];
    const u2 = [cx + halfW, cy + yOff];
    const u3 = [cx - halfW, cy + yOff];
    // Downward triangle
    const d1 = [cx, cy + r];
    const d2 = [cx - halfW, cy - yOff];
    const d3 = [cx + halfW, cy - yOff];
    cv.line(u1[0], u1[1], u2[0], u2[1], lineW, col);
    cv.line(u2[0], u2[1], u3[0], u3[1], lineW, col);
    cv.line(u3[0], u3[1], u1[0], u1[1], lineW, col);
    cv.line(d1[0], d1[1], d2[0], d2[1], lineW, col);
    cv.line(d2[0], d2[1], d3[0], d3[1], lineW, col);
    cv.line(d3[0], d3[1], d1[0], d1[1], lineW, col);
    void h;
}

function drawCornerOrnament(cv, cx, cy, sx, sy, pal) {
    // Architectural illuminated corner L-bracket + diamond jewel
    const arm = 26;
    const inner = 13;
    const col1 = withAlpha(pal.ornament, 0.88);
    const col2 = withAlpha(pal.borderInner, 0.65);

    // Outer L-corner reinforcement
    cv.line(cx, cy, cx + sx * arm, cy, 2.2, col1);
    cv.line(cx, cy, cx, cy + sy * arm, 2.2, col1);
    // Inner stepped L
    cv.line(cx + sx * 7, cy + sy * 7, cx + sx * (7 + inner), cy + sy * 7, 1.3, col2);
    cv.line(cx + sx * 7, cy + sy * 7, cx + sx * 7, cy + sy * (7 + inner), 1.3, col2);
    // Small corner jewel
    drawDiamond(cv, cx + sx * 12, cy + sy * 12, 4.2, 4.2, col1);
    cv.circle(cx + sx * (arm + 7), cy, 1.8, col1);
    cv.circle(cx, cy + sy * (arm + 7), 1.8, col1);
}

function drawFlourishDivider(cv, cx, y, halfSpan, pal, withStar) {
    const lineCol = withAlpha(pal.divider, 0.55);
    const accentCol = withAlpha(pal.ornament, 0.9);
    const gap = withStar ? 24 : 16;

    if (halfSpan > gap + 12) {
        cv.line(cx - halfSpan, y, cx - gap, y, 1.3, lineCol);
        cv.line(cx + gap, y, cx + halfSpan, y, 1.3, lineCol);
        drawDiamond(cv, cx - halfSpan - 4, y, 3.2, 2.4, withAlpha(pal.ornament, 0.72));
        drawDiamond(cv, cx + halfSpan + 4, y, 3.2, 2.4, withAlpha(pal.ornament, 0.72));
    }
    if (withStar) {
        drawMagenDavid(cv, cx, y, 9.5, 1.4, accentCol);
    } else {
        drawDiamond(cv, cx, y, 6.5, 4.5, accentCol);
        cv.circle(cx - 12, y, 1.8, lineCol);
        cv.circle(cx + 12, y, 1.8, lineCol);
    }
}

/**
 * Draw the entire static architectural backdrop + filigree frame into a cached GPU layer
 * so each live frame blits it in a single textured quad.
 */
function buildFrameLayer(w, h, pal, textScale) {
    const key = ['th-frame-v1', w, h, pal.id].join('|');
    return G.layer(key, w, h, (c) => {
        // Vertical luxury backdrop gradient
        c.gradientRect(0, 0, w, h, [
            [0, pal.bgTop],
            [0.48, pal.bgMid],
            [1, pal.bgBot],
        ]);

        // Soft ambient canopy glow behind the top title crown
        const gcx = w / 2;
        const gcy = 56;
        const glowSteps = 7;
        for (let i = glowSteps; i >= 1; i--) {
            const frac = i / glowSteps;
            const r = 64 + frac * Math.min(w * 0.28, 360);
            const alpha = (pal.light ? 0.022 : 0.028) * (1 - frac * 0.75);
            c.circle(gcx, gcy, r, withAlpha(pal.glow, alpha));
        }

        // Subtle inner matte sanctuary card
        const m = 16;
        const iw = w - m * 2;
        const ih = h - m * 2;
        c.roundRect(m, m, iw, ih, 18, withAlpha(pal.cardBg, pal.cardAlpha));

        // Double architectural filigree border
        c.strokeRoundRect(m, m, iw, ih, 18, 1.8, withAlpha(pal.borderOuter, 0.72));
        c.strokeRoundRect(m + 7, m + 7, iw - 14, ih - 14, 13, 1.0, withAlpha(pal.borderInner, 0.45));

        // Four corner illuminated medallions
        const cm = m + 16;
        drawCornerOrnament(c, cm, cm, 1, 1, pal);
        drawCornerOrnament(c, w - cm, cm, -1, 1, pal);
        drawCornerOrnament(c, cm, h - cm, 1, -1, pal);
        drawCornerOrnament(c, w - cm, h - cm, -1, -1, pal);
    }, textScale);
}

/* ---------------- Smart Word Wrapping & Layout Engine ---------------- */

const wrapCache = new Map();

function wrapParagraph(cv, text, fontSize, maxW, fontOpts) {
    const fam = (fontOpts && fontOpts.font) || 'label';
    const key = [text, fontSize, Math.round(maxW), fam, Math.round((cv.textScale || 1) * 100)].join('|');
    const hit = wrapCache.get(key);
    if (hit) return hit;

    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    const measureOpts = { font: fam, literal: true };

    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const cand = cur ? (cur + ' ' + w) : w;
        if (!cur || cv.textWidth(cand, fontSize, measureOpts) <= maxW) {
            cur = cand;
        } else {
            lines.push(cur);
            cur = w;
        }
    }
    if (cur) lines.push(cur);

    if (wrapCache.size > 240) wrapCache.clear();
    wrapCache.set(key, lines);
    return lines;
}

/**
 * Compute lines and total height for a single-language prayer block
 * (main prayer body + ornamental divider + golden concluding bracha + optional closing verses).
 */
function measureSingleLayout(cv, block, fontSize, maxW, isHe) {
    const fontName = isHe ? 'label' : 'label';
    const lineH = Math.round(fontSize * (isHe ? 1.44 : 1.42));
    const bodyLines = wrapParagraph(cv, block.body, fontSize, maxW, { font: fontName });

    const brachaSize = Math.round(fontSize * (isHe ? 1.08 : 1.06));
    const brachaLineH = Math.round(brachaSize * 1.38);
    const brachaLines = wrapParagraph(cv, block.bracha, brachaSize, maxW, { font: isHe ? 'label' : 'bold' });

    const gapBeforeDiv = Math.round(fontSize * 0.62);
    const gapAfterDiv = Math.round(fontSize * 0.84);

    let totalH = bodyLines.length * lineH + gapBeforeDiv + gapAfterDiv + brachaLines.length * brachaLineH;

    const verseSize = Math.max(18, Math.round(fontSize * 0.76));
    const verseLineH = Math.round(verseSize * 1.42);
    const verseBlocks = [];
    if (block.verses && block.verses.length) {
        totalH += Math.round(fontSize * 0.85);
        for (let i = 0; i < block.verses.length; i++) {
            const vl = wrapParagraph(cv, block.verses[i], verseSize, maxW * 0.94, { font: fontName });
            verseBlocks.push(vl);
            totalH += vl.length * verseLineH + (i < block.verses.length - 1 ? Math.round(verseSize * 0.55) : 0);
        }
    }

    return {
        fontSize,
        lineH,
        bodyLines,
        brachaSize,
        brachaLineH,
        brachaLines,
        gapBeforeDiv,
        gapAfterDiv,
        verseSize,
        verseLineH,
        verseBlocks,
        totalH,
    };
}

function chooseSingleLayout(cv, block, sizeMode, maxW, maxH, isHe) {
    if (sizeMode === 'compact') {
        return measureSingleLayout(cv, block, isHe ? 31 : 22, maxW, isHe);
    }
    if (sizeMode === 'large') {
        return measureSingleLayout(cv, block, isHe ? 45 : 31, maxW, isHe);
    }
    if (sizeMode === 'xlarge') {
        return measureSingleLayout(cv, block, isHe ? 54 : 38, maxW, isHe);
    }
    // Auto (Fit screen): pick the largest comfortable size whose core prayer fits inside maxH
    const candidates = isHe
        ? [46, 43, 40, 38, 36, 34, 32, 30, 28, 26, 24]
        : [33, 30, 28, 26, 24, 22, 20, 18];

    // If closing verses are enabled, size for the main prayer comfortably while letting verses scroll nicely
    const fitBlock = (block.verses && block.verses.length)
        ? { body: block.body, bracha: block.bracha, verses: [] }
        : block;

    const fitH = Math.max(120, maxH - 16);
    for (let i = 0; i < candidates.length; i++) {
        const probe = measureSingleLayout(cv, fitBlock, candidates[i], maxW, isHe);
        if (probe.totalH <= fitH) {
            return (block.verses && block.verses.length)
                ? measureSingleLayout(cv, block, candidates[i], maxW, isHe)
                : probe;
        }
    }
    return measureSingleLayout(cv, block, candidates[candidates.length - 1], maxW, isHe);
}

/* ---------------- Floating Control Dock Primitives ---------------- */

function drawDockPill(cv, pal, x, y, w, h, label, onClick, opts) {
    opts = opts || {};
    const r = h / 2;
    const isAccent = !!opts.accent;
    const isSubtle = !!opts.subtle;

    const fill = isAccent
        ? pal.btnAccentBg
        : isSubtle
            ? withAlpha(pal.btnBg, 0.72)
            : withAlpha(pal.btnBg, 0.94);
    const stroke = isAccent
        ? withAlpha(pal.ornament, 0.95)
        : withAlpha(pal.dockBorder, isSubtle ? 0.35 : 0.55);
    const fg = isAccent ? pal.btnAccentText : pal.btnText;

    cv.roundRect(x, y, w, h, r, fill);
    cv.strokeRoundRect(x, y, w, h, r, isAccent ? 1.5 : 1.1, stroke);

    if (opts.icon === 'close') {
        const icx = x + w / 2, icy = y + h / 2, s = 6.5;
        cv.line(icx - s, icy - s, icx + s, icy + s, 2.2, fg);
        cv.line(icx + s, icy - s, icx - s, icy + s, 2.2, fg);
    } else {
        const fontSize = opts.size || 17;
        cv.text(label, x + w / 2, y + h / 2 + Math.round(fontSize * 0.34), fontSize, fg, {
            align: 'center',
            font: 'bold',
            literal: true,
        });
    }

    if (cv.own && onClick && !opts.disabled) {
        cv.target(x, y, w, h, onClick, opts.key || ('dock:' + label), r);
    }
}

/* ---------------- Main App ---------------- */

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;

        const state = {
            controlsVisible: settings.get('controlsMode') !== 'hidden',
            controlsAt: Date.now(),
            amenMode: false,
            amenAt: 0,
            scrollY: 0,
            maxScroll: 0,
            ex: 0,
        };

        let loopHandle = null;
        const kick = () => { if (loopHandle && loopHandle.kick) loopHandle.kick(); };

        function wakeControls() {
            state.controlsVisible = true;
            state.controlsAt = Date.now();
            kick();
        }

        function cycleSetting(key, order) {
            const cur = settings.get(key);
            const idx = order.indexOf(cur);
            const next = order[(idx + 1) % order.length];
            settings.set(key, next, 'user');
            state.scrollY = 0;
            wakeControls();
        }

        function openSettings() {
            const c = ui.rhmi && ui.rhmi.getByName('BTN_SETTINGS');
            if (c && c.emit) {
                c.emit('action', {});
            } else {
                ui.open('SETTINGS');
            }
        }

        // Native HMI bar buttons (for software / non-touch fallback)
        ui.onClick('BTN_VIEW', () => cycleSetting('viewMode', VIEW_ORDER));
        ui.onClick('BTN_NUSACH', () => cycleSetting('nusach', NUSACH_ORDER));
        ui.onClick('BTN_THEME', () => cycleSetting('prayerTheme', THEME_ORDER));
        ['BTN_VIEW', 'BTN_NUSACH', 'BTN_THEME'].forEach((b) => ctx.hideButton(b));

        // Reset scroll & wake controls on setting change
        settings.onChange((k) => {
            if (k === 'nusach' || k === 'viewMode' || k === 'textSize' || k === 'closingVerses' || k === 'returnSameDay') {
                state.scrollY = 0;
            }
            if (k === 'controlsMode') {
                const mode = settings.get('controlsMode');
                state.controlsVisible = mode !== 'hidden';
                state.controlsAt = Date.now();
            }
            kick();
        });

        // Reset Amen overlay when returning to the screen fresh
        ui.onVisible((name, on) => {
            if (name === 'MAIN' && on) {
                state.amenMode = false;
                const mode = settings.get('controlsMode') || 'auto';
                state.controlsVisible = mode !== 'hidden';
                state.controlsAt = Date.now();
                kick();
            }
        });

        // Smooth touch-drag / iDrive controller scrolling when text overflows
        ctx.onScroll((dy) => {
            if (state.amenMode || state.maxScroll <= 0) return false;
            const prev = state.scrollY;
            state.scrollY = G.clamp(state.scrollY + dy, 0, state.maxScroll);
            if (state.controlsVisible) state.controlsAt = Date.now();
            return Math.abs(state.scrollY - prev) > 0.5;
        });

        // Tapping anywhere on the prayer body toggles the discreet control dock
        ctx.onTap(() => {
            if (state.amenMode) {
                state.amenMode = false;
                wakeControls();
                return;
            }
            const mode = settings.get('controlsMode') || 'auto';
            if (mode === 'always') {
                state.controlsVisible = true;
                kick();
                return;
            }
            state.controlsVisible = !state.controlsVisible;
            if (state.controlsVisible) state.controlsAt = Date.now();
            kick();
        });

        ctx.onLayout(() => kick());

        /* ---------------- Render Helpers ---------------- */

        function drawTitleCrown(cv, pal, vx, vy, vw, prayer, viewMode) {
            const cx = vx + vw / 2;
            const topY = vy + 30;
            const isHeTitle = viewMode === 'he' || viewMode === 'bilingual';
            const titleText = isHeTitle ? prayer.titleHe : prayer.titleEn;
            const titleSize = isHeTitle ? 38 : 30;
            const titleOpts = { align: 'center', font: isHeTitle ? 'label' : 'bold', literal: true };

            // Subtle flanking gold rules beside the title
            const tw = cv.textWidth(titleText, titleSize, titleOpts);
            const titleBaseY = topY + 28;
            const ruleY = titleBaseY - 12;
            const maxSpan = Math.min((vw - 180 - tw) / 2, 340);

            if (maxSpan > 36) {
                const startOff = tw / 2 + 26;
                const endOff = startOff + maxSpan;
                // Flanking rules
                cv.line(cx - endOff, ruleY, cx - startOff, ruleY, 1.4, withAlpha(pal.divider, 0.6));
                cv.line(cx + startOff, ruleY, cx + endOff, ruleY, 1.4, withAlpha(pal.divider, 0.6));
                // Inner small Star-of-David or diamond finials next to title
                drawDiamond(cv, cx - startOff + 4, ruleY, 4.5, 4.5, withAlpha(pal.ornament, 0.92));
                drawDiamond(cv, cx + startOff - 4, ruleY, 4.5, 4.5, withAlpha(pal.ornament, 0.92));
                // Outer tiny dot finials
                cv.circle(cx - endOff - 5, ruleY, 2.0, withAlpha(pal.ornament, 0.65));
                cv.circle(cx + endOff + 5, ruleY, 2.0, withAlpha(pal.ornament, 0.65));
            }

            // Title text
            cv.text(titleText, cx, titleBaseY, titleSize, pal.title, titleOpts);

            // Subtle subtitle (Nusach + English subtitle)
            const subText = viewMode === 'he'
                ? prayer.meta.labelHe
                : viewMode === 'bilingual'
                    ? ('Traveler\'s Prayer  ·  ' + prayer.meta.labelEn)
                    : prayer.subtitleEn;
            const subSize = viewMode === 'he' ? 19 : 16;
            cv.text(subText, cx, titleBaseY + 24, subSize, pal.subtitle, {
                align: 'center',
                font: 'label',
                literal: true,
            });

            return titleBaseY + 38;
        }

        function drawPrayerBlock(cv, pal, layout, boxX, boxY, boxW, isHe, alignMode, clipTop, clipBot) {
            const cx = boxX + boxW / 2;
            const align = alignMode === 'siddur' ? (isHe ? 'right' : 'left') : 'center';
            const textX = align === 'center' ? cx : align === 'right' ? (boxX + boxW) : boxX;
            const bodyOpts = { align, font: 'label', literal: true };
            const brachaOpts = { align: 'center', font: isHe ? 'label' : 'bold', literal: true };
            const visibleY = (baseline, sz) => (baseline - sz * 0.9 >= clipTop - 2) && (baseline + sz * 0.32 <= clipBot + 2);

            let y = boxY + Math.round(layout.fontSize * 0.88);

            // Main prayer lines
            for (let i = 0; i < layout.bodyLines.length; i++) {
                if (visibleY(y, layout.fontSize)) {
                    cv.text(layout.bodyLines[i], textX, y, layout.fontSize, pal.text, bodyOpts);
                }
                y += layout.lineH;
            }

            // Ornamental divider before concluding Bracha
            const divY = y - layout.lineH + Math.round(layout.fontSize * 0.38) + layout.gapBeforeDiv;
            if (divY - 12 >= clipTop && divY + 12 <= clipBot) {
                drawFlourishDivider(cv, cx, divY, Math.min(boxW * 0.24, 210), pal, true);
            }

            // Concluding Bracha highlighted in burnished gold
            let by = divY + layout.gapAfterDiv + Math.round(layout.brachaSize * 0.42);
            for (let j = 0; j < layout.brachaLines.length; j++) {
                if (visibleY(by, layout.brachaSize)) {
                    cv.text(layout.brachaLines[j], cx, by, layout.brachaSize, pal.bracha, brachaOpts);
                }
                by += layout.brachaLineH;
            }

            // Optional closing Pesukim
            if (layout.verseBlocks && layout.verseBlocks.length) {
                const vDivY = by - layout.brachaLineH + Math.round(layout.fontSize * 0.72);
                if (vDivY - 8 >= clipTop && vDivY + 8 <= clipBot) {
                    drawFlourishDivider(cv, cx, vDivY, Math.min(boxW * 0.16, 140), pal, false);
                }
                let vy = vDivY + Math.round(layout.verseSize * 1.45);
                const vOpts = { align, font: 'label', literal: true };
                for (let b = 0; b < layout.verseBlocks.length; b++) {
                    const lines = layout.verseBlocks[b];
                    for (let k = 0; k < lines.length; k++) {
                        if (visibleY(vy, layout.verseSize)) {
                            cv.text(lines[k], textX, vy, layout.verseSize, pal.verseText, vOpts);
                        }
                        vy += layout.verseLineH;
                    }
                    vy += Math.round(layout.verseSize * 0.55);
                }
            }
        }

        function drawAmenOverlay(cv, pal, vx, vy, vw, vh) {
            const cx = vx + vw / 2;
            const cy = vy + vh / 2;
            const elapsed = Math.min(1, (Date.now() - state.amenAt) / 360);
            const ease = 1 - Math.pow(1 - elapsed, 3);

            // Soft darkened sanctuary veil
            cv.fillRect(vx, vy, vw, vh, withAlpha(pal.light ? '#1b1408' : '#020408', (pal.light ? 0.52 : 0.78) * ease));

            const cardW = Math.min(vw - 140, 820);
            const cardH = Math.min(vh - 110, 340);
            const cardX = cx - cardW / 2;
            const cardY = cy - cardH / 2;

            // Subtle golden radiance behind card
            for (let i = 4; i >= 1; i--) {
                const spread = i * 10;
                cv.roundRect(cardX - spread, cardY - spread, cardW + spread * 2, cardH + spread * 2, 24 + spread,
                    withAlpha(pal.amenGlow, 0.035 * (5 - i) * ease));
            }

            cv.roundRect(cardX, cardY, cardW, cardH, 22, withAlpha(pal.cardBg, 0.97));
            cv.strokeRoundRect(cardX, cardY, cardW, cardH, 22, 2.0, withAlpha(pal.borderOuter, 0.92));
            cv.strokeRoundRect(cardX + 7, cardY + 7, cardW - 14, cardH - 14, 16, 1.0, withAlpha(pal.borderInner, 0.55));

            // Glowing Star of David crest
            drawMagenDavid(cv, cx, cardY + 56, 22, 2.0, pal.ornament);

            // Large Hebrew Amen
            cv.text('אמן', cx, cardY + 136, 54, pal.bracha, { align: 'center', font: 'label', literal: true });

            // Blessing for safe travels
            cv.text('נסיעה טובה ובטוחה', cx, cardY + 188, 32, pal.text, { align: 'center', font: 'label', literal: true });
            cv.text('May your journey be peaceful, blessed, and safe', cx, cardY + 224, 19, pal.subtitle, {
                align: 'center',
                font: 'label',
                literal: true,
            });

            // Action pills
            const btnH = 48;
            const btnY = cardY + cardH - btnH - 28;
            const btnGap = 18;
            const b1W = 240;
            const b2W = 190;
            const totalW = b1W + btnGap + b2W;
            const bx = cx - totalW / 2;

            drawDockPill(cv, pal, bx, btnY, b1W, btnH, 'Return to iDrive', () => {
                state.amenMode = false;
                Promise.resolve(ui.close('MAIN')).catch((e) => log.warn('close: ' + e));
            }, { key: 'amenClose', accent: true, size: 19 });

            drawDockPill(cv, pal, bx + b1W + btnGap, btnY, b2W, btnH, 'Read Again', () => {
                state.amenMode = false;
                wakeControls();
            }, { key: 'amenAgain', size: 19 });
        }

        function drawControlDock(cv, pal, vx, vy, vw, vh, alpha, prayer, viewMode, sizeMode) {
            if (alpha <= 0.02) return;
            const cx = vx + vw / 2;
            const dockH = 52;
            const dockY = vy + vh - dockH - 28;

            const nusachLbl = prayer.meta.labelEn;
            const viewLbl = VIEW_LABELS[viewMode] || 'עברית';
            const sizeLbl = 'Size: ' + (SIZE_LABELS[sizeMode] || 'Fit');
            const themeLbl = pal.short;

            const items = [
                { key: 'dockNusach', lbl: nusachLbl, w: 176, run: () => cycleSetting('nusach', NUSACH_ORDER) },
                { key: 'dockView', lbl: viewLbl, w: 146, run: () => cycleSetting('viewMode', VIEW_ORDER) },
                { key: 'dockSize', lbl: sizeLbl, w: 136, run: () => cycleSetting('textSize', SIZE_ORDER) },
                { key: 'dockTheme', lbl: themeLbl, w: 136, run: () => cycleSetting('prayerTheme', THEME_ORDER) },
                { key: 'dockAmen', lbl: 'Amen ✓', w: 138, accent: true, run: () => { state.amenMode = true; state.amenAt = Date.now(); kick(); } },
                { key: 'dockSettings', lbl: 'Settings', w: 124, run: () => openSettings() },
                { key: 'dockExit', lbl: '', icon: 'close', w: 50, subtle: true, run: () => Promise.resolve(ui.close('MAIN')).catch((e) => log.warn('close: ' + e)) },
            ];

            const gap = 10;
            const innerPad = 12;
            const totalBtnsW = items.reduce((acc, it) => acc + it.w, 0) + (items.length - 1) * gap;
            const dockW = totalBtnsW + innerPad * 2;
            const dockX = cx - dockW / 2;

            const useAlpha = alpha < 0.99;
            if (useAlpha) cv.alpha(alpha);

            cv.roundRect(dockX, dockY, dockW, dockH, dockH / 2, withAlpha(pal.dockBg, 0.90));
            cv.strokeRoundRect(dockX, dockY, dockW, dockH, dockH / 2, 1.3, withAlpha(pal.dockBorder, 0.58));

            let bx = dockX + innerPad;
            const bh = 38;
            const by = dockY + (dockH - bh) / 2;
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                drawDockPill(cv, pal, bx, by, it.w, bh, it.lbl, it.run, {
                    key: it.key,
                    icon: it.icon,
                    accent: it.accent,
                    subtle: it.subtle,
                    size: 16,
                    disabled: alpha < 0.5,
                });
                bx += it.w + gap;
            }

            if (useAlpha) cv.alpha(1);
        }

        /* ---------------- Main Render Loop ---------------- */

        loopHandle = ctx.loop('MAIN', 12, () => {
            const nusachId = settings.get('nusach') || 'ashkenaz';
            const viewMode = settings.get('viewMode') || 'he';
            const themeId = settings.get('prayerTheme') || 'midnight_gold';
            const sizeMode = settings.get('textSize') || 'auto';
            const alignMode = settings.get('align') || 'center';
            const returnSameDay = settings.get('returnSameDay') !== false;
            const closingVerses = !!settings.get('closingVerses');
            const controlsMode = settings.get('controlsMode') || 'auto';
            const hideLeftBar = settings.get('hideLeftBar') !== false;

            const pal = getPalette(themeId);
            const prayer = getPrayer(nusachId, { returnSameDay, closingVerses });

            const cv = ctx.canvas(1600, 520).clear(pal.bgBot);
            state.ex = G.pageBottom(cv) - G.BOTTOM;

            // True edge-to-edge full-screen prayer on GPU full-screen layout
            const gpuFull = !!(cv.place && cv.place.full);
            let vx = 0, vy = 0, vw = 1600, vh = 520;
            if (gpuFull) {
                cv.fullscreen = true;
                cv.hideLeftBar = hideLeftBar;
                const surf = hideLeftBar ? (cv.fullSurface || cv.surface) : cv.surface;
                if (surf) {
                    const pl = cv.place;
                    vx = (surf.x - pl.ox) / pl.scale;
                    vy = (surf.y - pl.oy) / pl.scale;
                    vw = surf.w / pl.scale;
                    vh = surf.h / pl.scale;
                }
            }

            // Blit cached architectural illuminated frame across the entire viewport
            const frameW = Math.ceil(vw) + 2;
            const frameH = Math.ceil(vh) + 2;
            const frameLayer = buildFrameLayer(frameW, frameH, pal, cv.textScale);
            cv.blit(frameLayer, Math.round(vx) - 1, Math.round(vy) - 1);

            // Compute auto-hide dock alpha
            let dockAlpha = 0;
            if (!state.amenMode) {
                if (controlsMode === 'always') {
                    dockAlpha = 1;
                } else if (state.controlsVisible) {
                    const age = Date.now() - state.controlsAt;
                    if (age < AUTO_HIDE_MS) {
                        dockAlpha = 1;
                    } else if (age < AUTO_HIDE_MS + FADE_MS) {
                        dockAlpha = 1 - (age - AUTO_HIDE_MS) / FADE_MS;
                    } else {
                        state.controlsVisible = false;
                        dockAlpha = 0;
                    }
                }
            }

            // Title crown medallion
            const bodyTop = drawTitleCrown(cv, pal, vx, vy, vw, prayer, viewMode) + 6;
            // Reserve clean margin at bottom (extra space when dock is visible)
            const reserveDock = (controlsMode === 'always' || dockAlpha > 0.05) ? 84 : 44;
            const bodyBottom = vy + vh - reserveDock;
            const bodyH = Math.max(160, bodyBottom - bodyTop);
            const sidePad = Math.round(Math.max(72, vw * 0.068));
            const bodyX = vx + sidePad;
            const bodyW = vw - sidePad * 2;

            // Measure prayer content
            let contentH = 0;
            let singleLayout = null;
            let heLayout = null;
            let enLayout = null;
            const colGap = 56;
            const colW = (bodyW - colGap) / 2;

            if (viewMode === 'bilingual') {
                heLayout = chooseSingleLayout(cv, prayer.he, sizeMode, colW, bodyH, true);
                enLayout = chooseSingleLayout(cv, prayer.en, sizeMode, colW, bodyH, false);
                contentH = Math.max(heLayout.totalH, enLayout.totalH);
            } else {
                const isHe = viewMode === 'he';
                const block = viewMode === 'en' ? prayer.en : viewMode === 'tr' ? prayer.tr : prayer.he;
                singleLayout = chooseSingleLayout(cv, block, sizeMode, bodyW, bodyH, isHe);
                contentH = singleLayout.totalH;
            }

            // Scroll handling (no phantom scrollbar when content already fits cleanly)
            state.maxScroll = contentH > bodyH + 4 ? Math.ceil(contentH - bodyH + 18) : 0;
            state.scrollY = G.clamp(state.scrollY, 0, state.maxScroll);
            const smoothScroll = state.maxScroll > 0 ? G.smooth('th-scroll', state.scrollY, 18) : 0;

            const startY = state.maxScroll > 0
                ? (bodyTop + 6 - smoothScroll)
                : (bodyTop + Math.max(0, (bodyH - contentH) / 2));

            // Clip prayer area cleanly inside the frame
            cv.clip(bodyX - 8, bodyTop - 4, bodyW + 16, bodyH + 8);
            if (viewMode === 'bilingual') {
                // Right column: Hebrew; Left column: English; Delicate vertical gold separator
                const divX = vx + vw / 2;
                const sepTop = Math.max(bodyTop + 8, startY + 8);
                const sepBot = Math.min(bodyBottom - 8, startY + contentH - 8);
                if (sepBot > sepTop + 20) {
                    cv.line(divX, sepTop, divX, sepBot, 1.2, withAlpha(pal.divider, 0.35));
                    drawDiamond(cv, divX, (sepTop + sepBot) / 2, 4, 6, withAlpha(pal.ornament, 0.72));
                }
                const heY = state.maxScroll > 0 ? startY : (bodyTop + Math.max(0, (bodyH - heLayout.totalH) / 2));
                const enY = state.maxScroll > 0 ? startY : (bodyTop + Math.max(0, (bodyH - enLayout.totalH) / 2));
                drawPrayerBlock(cv, pal, heLayout, divX + colGap / 2, heY, colW, true, alignMode, bodyTop, bodyBottom);
                drawPrayerBlock(cv, pal, enLayout, bodyX, enY, colW, false, alignMode, bodyTop, bodyBottom);
            } else {
                drawPrayerBlock(cv, pal, singleLayout, bodyX, startY, bodyW, viewMode === 'he', alignMode, bodyTop, bodyBottom);
            }
            cv.noclip();

            // Subtle golden scrollbar when scrollable (kept clear of corner ornaments)
            if (state.maxScroll > 0) {
                const sbW = 5;
                const sbX = vx + vw - 38;
                const sbTrackTop = bodyTop + 6;
                const sbTrackH = Math.max(60, bodyH - 22);
                const sbH = Math.max(36, sbTrackH * (bodyH / (contentH + 18)));
                const sbY = sbTrackTop + (sbTrackH - sbH) * (smoothScroll / Math.max(1, state.maxScroll));
                cv.roundRect(sbX, sbTrackTop, sbW, sbTrackH, sbW / 2, withAlpha(pal.scrollThumb, 0.14));
                cv.roundRect(sbX, sbY, sbW, sbH, sbW / 2, withAlpha(pal.scrollThumb, 0.72));
                cv.scroll = { y: bodyTop, bar: { x: sbX, y: sbY, w: sbW, h: sbH } };
            }

            // Whisper-quiet hint when controls are hidden in pure prayer mode
            if (!state.amenMode && dockAlpha <= 0.02) {
                const hint = state.maxScroll > 0
                    ? 'Tap for options  ·  Drag or turn knob to scroll'
                    : 'Tap anywhere for Nusach, Language, Theme & Amen';
                cv.text(hint, vx + vw / 2, vy + vh - 26, 13, withAlpha(pal.subtitle, 0.45), {
                    align: 'center',
                    font: 'label',
                    literal: true,
                });
            }

            // Discreet floating control dock
            if (!state.amenMode) {
                drawControlDock(cv, pal, vx, vy, vw, vh, dockAlpha, prayer, viewMode, sizeMode);
            } else {
                drawAmenOverlay(cv, pal, vx, vy, vw, vh);
            }

            return ui.image('MAIN_GFX', cv);
        });
    },
});
