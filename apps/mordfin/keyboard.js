'use strict';
/**
 * keyboard.js - On-screen touch + rotary controller keyboard sheet for BMW MGU.
 *
 * Works with ctx.sheet() (kit/runtime/sheet.js interface: draw, move, press, back, top).
 * Supports URL entry shortcuts (http://, https://, :8096, .local, .com), masked password
 * display, uppercase/lowercase, and numbers/symbols.
 */
const { withAlpha } = require('./kit/canvas');
const { pill, TOP } = require('./kit/sheet');

const W = 1600;
const ROWS_LOWER = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '.'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', ':', '/'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '@', '_', '?'],
    ['SHIFT', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'SPACE', 'BKSP'],
];
const ROWS_UPPER = [
    ['!', '#', '$', '%', '&', '*', '(', ')', '+', '=', '~', ','],
    ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P', ';', '\\'],
    ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L', '[', ']', '!'],
    ['SHIFT', 'Z', 'X', 'C', 'V', 'B', 'N', 'M', 'SPACE', 'BKSP'],
];
const ROWS_HEBREW = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '"'],
    ['/', '׳', 'ק', 'ר', 'א', 'ט', 'ו', 'ן', 'ם', 'פ', ':', '.'],
    ['ש', 'ד', 'ג', 'כ', 'ע', 'י', 'ח', 'ל', 'ך', 'ף', ',', '?'],
    ['LANG', 'ז', 'ס', 'ב', 'ה', 'נ', 'מ', 'צ', 'ת', 'ץ', 'SPACE', 'BKSP'],
];
const URL_SHORTCUTS = ['http://', 'https://', '192.168.', ':8096', '.local', '.com'];

function keyboardSheet(opts) {
    opts = opts || {};
    let value = String(opts.initial || '');
    let shift = false;
    let lang = (!opts.mask && opts.mode !== 'url' && opts.initialLang === 'he') ? 'he' : 'en';
    let focus = 0;
    let controller = false;
    const isUrl = opts.mode === 'url';
    const mask = !!opts.mask;
    const allowHebrew = !isUrl && !mask;

    function currentRows() {
        if (lang === 'he') return ROWS_HEBREW;
        const base = shift ? ROWS_UPPER : ROWS_LOWER;
        if (!allowHebrew) return base;
        // Include LANG toggle key in bottom row for English <-> Hebrew switching
        return base.slice(0, 3).concat([['LANG'].concat(base[3])]);
    }

    function flatKeys() {
        const list = [];
        const rows = currentRows();
        if (isUrl) {
            URL_SHORTCUTS.forEach((sc) => list.push({ type: 'shortcut', label: sc, val: sc }));
        }
        rows.forEach((row) => {
            row.forEach((k) => list.push({ type: 'key', label: k, val: k }));
        });
        list.push({ type: 'act', label: 'Clear', act: 'clear' });
        list.push({ type: 'act', label: 'Cancel', act: 'cancel' });
        list.push({ type: 'act', label: opts.doneLabel || 'Done', act: 'done' });
        return list;
    }

    function applyItem(it) {
        if (!it) return null;
        if (it.type === 'shortcut') {
            value += it.val;
            return null;
        }
        if (it.type === 'key') {
            if (it.val === 'LANG') { lang = (lang === 'he' ? 'en' : 'he'); shift = false; return null; }
            if (it.val === 'SHIFT') { shift = !shift; return null; }
            if (it.val === 'BKSP') { value = value.slice(0, -1); return null; }
            if (it.val === 'SPACE') { value += ' '; return null; }
            value += it.val;
            return null;
        }
        if (it.act === 'clear') { value = ''; return null; }
        if (it.act === 'cancel') return 'close';
        if (it.act === 'done') {
            if (opts.onDone) opts.onDone(value);
            return 'close';
        }
        return null;
    }

    return {
        title: opts.title || 'Enter Text',
        draw(r, t) {
            // Liquid Glass dark backdrop
            r.gradientRect(0, 0, W, 560, [[0, '#050812'], [0.55, '#0b1426'], [1, '#050912']]);
            const S = t.sel || '#00a4dc';
            const targets = [];
            const keys = flatKeys();
            focus = Math.max(0, Math.min(keys.length - 1, focus));

            // Title + frosted liquid-glass input capsule
            r.text(opts.title || 'Enter Text', 44, TOP + 34, 28, '#f5f8ff', { font: 'bold' });
            const boxX = 44, boxY = TOP + 48, boxW = W - 88, boxH = 56;
            r.card(boxX, boxY, boxW, boxH, 16, [[0, withAlpha('#ffffff', 0.13)], [0.45, withAlpha('#0e1729', 0.85)], [1, withAlpha('#080d18', 0.92)]]);
            r.roundRect(boxX + 18, boxY + 1, boxW - 36, 2, 1, withAlpha('#ffffff', 0.35));
            r.strokeRoundRect(boxX, boxY, boxW, boxH, 16, 1.8, withAlpha(S, 0.8));
            const shown = mask ? value.replace(/./g, '*') : value;
            const textStr = shown || (opts.placeholder || '');
            const clipped = textStr.length > 62 ? '...' + textStr.slice(-59) : textStr;
            r.text(clipped + (shown ? '|' : ''), boxX + 22, boxY + 38, 28, shown ? '#ffffff' : withAlpha('#ffffff', 0.45), { font: 'label', literal: true });

            let idx = 0;
            let curY = boxY + boxH + 14;

            // Optional URL shortcuts strip (Liquid Glass pills)
            if (isUrl) {
                const gap = 10;
                const sw = (boxW - gap * (URL_SHORTCUTS.length - 1)) / URL_SHORTCUTS.length;
                URL_SHORTCUTS.forEach((sc, si) => {
                    const x = boxX + si * (sw + gap);
                    const on = controller && idx === focus;
                    const myIdx = idx++;
                    r.card(x, curY, sw, 40, 20, [[0, on ? withAlpha(S, 0.48) : withAlpha('#00a4dc', 0.24)], [1, withAlpha('#0068a8', 0.14)]]);
                    r.strokeRoundRect(x, curY, sw, 40, 20, on ? 2 : 1.1, on ? '#ffffff' : withAlpha('#6fd8ff', 0.45));
                    r.text(sc, x + sw / 2, curY + 27, 20, '#ffffff', { align: 'center', font: 'bold', literal: true });
                    targets.push({ x, y: curY, w: sw, h: 40, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
                });
                curY += 50;
            }

            // Key grid (4 rows, frosted glass keys)
            const rows = currentRows();
            const keyH = isUrl ? 54 : 62;
            const gapX = 8, gapY = 8;
            rows.forEach((row) => {
                const weights = row.map((k) => (k === 'SPACE' ? 2.0 : (k === 'SHIFT' || k === 'BKSP' || k === 'LANG') ? 1.4 : 1));
                const sumW = weights.reduce((a, b) => a + b, 0);
                const availW = boxW - gapX * (row.length - 1);
                let kx = boxX;
                row.forEach((k, ci) => {
                    const kw = availW * (weights[ci] / sumW);
                    const on = controller && idx === focus;
                    const myIdx = idx++;
                    const isSpecial = k === 'SHIFT' || k === 'BKSP' || k === 'SPACE' || k === 'LANG';
                    const activeShift = (k === 'SHIFT' && shift) || (k === 'LANG' && lang === 'he');
                    const stops = on
                        ? [[0, withAlpha(S, 0.55)], [1, withAlpha(S, 0.3)]]
                        : activeShift
                        ? [[0, withAlpha('#1ec8ff', 0.46)], [1, withAlpha('#0078c8', 0.3)]]
                        : isSpecial
                        ? [[0, withAlpha('#ffffff', 0.17)], [1, withAlpha('#ffffff', 0.08)]]
                        : [[0, withAlpha('#ffffff', 0.11)], [1, withAlpha('#ffffff', 0.04)]];
                    r.card(kx, curY, kw, keyH, 14, stops);
                    r.roundRect(kx + 10, curY + 1, Math.max(4, kw - 20), 1.5, 1, withAlpha('#ffffff', on || activeShift ? 0.45 : 0.22));
                    r.strokeRoundRect(kx, curY, kw, keyH, 14, on ? 2.2 : 1.1, on ? '#ffffff' : activeShift ? withAlpha('#7ae0ff', 0.8) : withAlpha('#ffffff', 0.2));
                    const disp = k === 'LANG' ? (lang === 'he' ? 'EN' : 'עב') : k === 'SHIFT' ? (shift ? 'ABC' : 'SYM') : k === 'BKSP' ? 'DEL' : k === 'SPACE' ? 'SPACE' : k;
                    r.text(disp, kx + kw / 2, curY + keyH / 2 + 9, isSpecial ? 20 : 25, '#ffffff', { align: 'center', font: 'bold', literal: true });
                    targets.push({ x: kx, y: curY, w: kw, h: keyH, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
                    kx += kw + gapX;
                });
                curY += keyH + gapY;
            });

            // Bottom action pills: Clear, Cancel, Done
            const ay = curY + 6;
            const actSpecs = [
                { label: 'Clear', x: boxX, w: 190, color: '#ffb020' },
                { label: 'Cancel', x: boxX + boxW - 420, w: 190, color: null },
                { label: opts.doneLabel || 'Done', x: boxX + boxW - 210, w: 210, color: '#00a4dc', primary: true },
            ];
            actSpecs.forEach((a) => {
                const on = controller && idx === focus;
                const myIdx = idx++;
                pill(r, t, a.x, ay, a.w, 48, a.label, on || (!controller && a.primary), { color: a.color });
                targets.push({ x: a.x, y: ay, w: a.w, h: 48, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
            });

            return targets;
        },
        move(d) {
            controller = true;
            const n = flatKeys().length;
            focus = (focus + d + n * 10) % n;
        },
        press() {
            controller = true;
            return applyItem(flatKeys()[focus]);
        },
        back() { return 'close'; },
        top() { return focus === 0; },
    };
}

module.exports = { keyboardSheet };
