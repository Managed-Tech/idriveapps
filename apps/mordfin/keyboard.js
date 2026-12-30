'use strict';
/**
 * keyboard.js - Sleek flat modern on-screen touch + rotary controller keyboard sheet for BMW MGU.
 *
 * Works with ctx.sheet() (kit/runtime/sheet.js interface: draw, move, press, back, top).
 * Supports URL entry shortcuts (http://, https://, :8096, .local, .com), masked password
 * display, uppercase/lowercase, numbers/symbols, and Hebrew (עב) layout.
 */
const { withAlpha } = require('./kit/canvas');
const { TOP } = require('./kit/sheet');

const W = 1600;
const BG = '#090b0f';
const INPUT_BG = '#141821';
const KEY_BG = '#181d29';
const KEY_SPECIAL = '#222938';
const ACCENT = '#0ea5e9';
const AMBER = '#f59e0b';
const TEXT = '#f5f7fa';
const BORDER = withAlpha('#ffffff', 0.09);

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
            r.clear(BG);
            const S = ACCENT;
            const targets = [];
            const keys = flatKeys();
            focus = Math.max(0, Math.min(keys.length - 1, focus));

            // Title + clean flat input field
            r.text(opts.title || 'Enter Text', 44, TOP + 30, 26, TEXT, { font: 'bold' });
            const boxX = 44, boxY = TOP + 44, boxW = W - 88, boxH = 54;
            r.roundRect(boxX, boxY, boxW, boxH, 10, INPUT_BG);
            r.strokeRoundRect(boxX, boxY, boxW, boxH, 10, 1.5, S);
            const shown = mask ? value.replace(/./g, '*') : value;
            const textStr = shown || (opts.placeholder || '');
            const clipped = textStr.length > 62 ? '...' + textStr.slice(-59) : textStr;
            r.text(clipped + (shown ? '|' : ''), boxX + 20, boxY + 36, 26, shown ? TEXT : withAlpha('#ffffff', 0.42), { font: 'label', literal: true });

            let idx = 0;
            let curY = boxY + boxH + 14;

            // Optional URL shortcuts strip
            if (isUrl) {
                const gap = 10;
                const sw = (boxW - gap * (URL_SHORTCUTS.length - 1)) / URL_SHORTCUTS.length;
                URL_SHORTCUTS.forEach((sc, si) => {
                    const x = boxX + si * (sw + gap);
                    const on = controller && idx === focus;
                    const myIdx = idx++;
                    r.roundRect(x, curY, sw, 38, 8, on ? withAlpha(S, 0.28) : withAlpha(S, 0.14));
                    r.strokeRoundRect(x, curY, sw, 38, 8, on ? 2 : 1, on ? '#ffffff' : withAlpha(S, 0.38));
                    r.text(sc, x + sw / 2, curY + 25, 19, on ? '#ffffff' : S, { align: 'center', font: 'bold', literal: true });
                    targets.push({ x, y: curY, w: sw, h: 38, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
                });
                curY += 48;
            }

            // Key grid (4 rows, sleek flat keys)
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
                    const activeToggle = (k === 'SHIFT' && shift) || (k === 'LANG' && lang === 'he');
                    const fill = on ? S : activeToggle ? S : isSpecial ? KEY_SPECIAL : KEY_BG;
                    const fg = (on || activeToggle) ? '#090b0f' : TEXT;
                    r.roundRect(kx, curY, kw, keyH, 8, fill);
                    r.strokeRoundRect(kx, curY, kw, keyH, 8, on ? 2 : 1, on ? '#ffffff' : activeToggle ? S : BORDER);
                    const disp = k === 'LANG' ? (lang === 'he' ? 'EN' : 'עב') : k === 'SHIFT' ? (shift ? 'ABC' : 'SYM') : k === 'BKSP' ? 'DEL' : k === 'SPACE' ? 'SPACE' : k;
                    r.text(disp, kx + kw / 2, curY + keyH / 2 + 8, isSpecial ? 19 : 24, fg, { align: 'center', font: 'bold', literal: true });
                    targets.push({ x: kx, y: curY, w: kw, h: keyH, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
                    kx += kw + gapX;
                });
                curY += keyH + gapY;
            });

            // Bottom action buttons: Clear, Cancel, Done
            const ay = curY + 8;
            const actSpecs = [
                { label: 'Clear', x: boxX, w: 186, color: AMBER },
                { label: 'Cancel', x: boxX + boxW - 412, w: 186, color: null },
                { label: opts.doneLabel || 'Done', x: boxX + boxW - 210, w: 210, primary: true },
            ];
            actSpecs.forEach((a) => {
                const on = controller && idx === focus;
                const myIdx = idx++;
                if (a.primary) {
                    r.roundRect(a.x, ay, a.w, 46, 8, '#f5f7fa');
                    if (on) r.strokeRoundRect(a.x, ay, a.w, 46, 8, 2, S);
                    r.text(a.label, a.x + a.w / 2, ay + 30, 20, '#090b0f', { align: 'center', font: 'bold' });
                } else if (a.color) {
                    r.roundRect(a.x, ay, a.w, 46, 8, withAlpha(a.color, on ? 0.28 : 0.15));
                    r.strokeRoundRect(a.x, ay, a.w, 46, 8, on ? 2 : 1, withAlpha(a.color, on ? 0.9 : 0.4));
                    r.text(a.label, a.x + a.w / 2, ay + 30, 20, a.color, { align: 'center', font: 'bold' });
                } else {
                    r.roundRect(a.x, ay, a.w, 46, 8, on ? '#2a3346' : KEY_SPECIAL);
                    r.strokeRoundRect(a.x, ay, a.w, 46, 8, on ? 2 : 1, on ? '#ffffff' : withAlpha('#ffffff', 0.14));
                    r.text(a.label, a.x + a.w / 2, ay + 30, 20, TEXT, { align: 'center', font: 'bold' });
                }
                targets.push({ x: a.x, y: ay, w: a.w, h: 46, act: () => { focus = myIdx; return applyItem(keys[myIdx]); } });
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
