'use strict';
/**
 * main.js - Mordfin: Jellyfin media client for BMW MGU (iDrive 7 & 8).
 *
 * Sleek flat OLED-dark UI built on idrive7-apps kit runtime (mgu-render/1 60 fps GPU + software fallback):
 *   - Home:     Continue Watching, Next Up, Libraries dock, Floating Mini-Player
 *   - Library:  Full drill-down (Libraries -> Movies / Series -> Seasons -> Episodes / Albums -> Tracks)
 *   - Search:   Flat modern on-screen keyboard (English + Hebrew) + live Jellyfin search
 *   - Player:   True edge-to-edge Full Screen hardware video (Fit/Zoom/Fill), minimal OSD,
 *               pixel-exact touch scrub bar, Audio / Driving Mode, auto-return on finish
 *   - Settings: Top-level "Jellyfin Server & Account" Connect sheet (Phone QR, Quick Connect, keyboard sign-in)
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { cardSheet, TOP } = require('./kit/sheet');
const qr = require('./kit/qr');
const parkedMod = require('./kit/parked');

const { MordfinConfig, normalizeServerUrl } = require('./config');
const { MguUplink } = require('./uplink');
const { JellyfinClient, ticksToSec, fmtTime, fmtDuration } = require('./jellyfin');
const { ArtCache } = require('./art');
const { SetupServer } = require('./setup_server');
const { MordfinPlayer, VIDEO_SLOT_ID } = require('./player');
const { keyboardSheet } = require('./keyboard');

const PAGES = ['Home', 'Library', 'Search', 'Player'];

// Sleek flat OLED-dark palette (zero 3D bubble gradients, zero glossy highlights)
const BG = '#090b0f';
const SURFACE = '#11141c';
const SURFACE_2 = '#171b25';
const SURFACE_BTN = '#1e2433';
const BORDER = withAlpha('#ffffff', 0.08);
const BORDER_STRONG = withAlpha('#ffffff', 0.14);

const ACCENT = '#0ea5e9';
const ACCENT_PURPLE = '#a855f7';
const GREEN = '#22c55e';
const AMBER = '#f59e0b';
const RED = '#ef4444';
const TEXT = '#f5f7fa';
const DIM = '#8b95a8';

function clipText(cv, str, size, maxW, opts) {
    const s = String(str == null ? '' : str);
    if (!s || cv.textWidth(s, size, opts) <= maxW) return s;
    let n = s.length;
    while (n > 1 && cv.textWidth(s.slice(0, n) + '...', size, opts) > maxW) n--;
    return s.slice(0, n) + '...';
}

function itemSubtitle(it) {
    if (!it) return '';
    if (it.Type === 'Episode') {
        const ep = (it.ParentIndexNumber != null ? 'S' + it.ParentIndexNumber : '') +
            (it.IndexNumber != null ? 'E' + it.IndexNumber : '');
        return [it.SeriesName, ep, fmtDuration(it.RunTimeTicks)].filter(Boolean).join('  ·  ');
    }
    if (it.Type === 'Audio') {
        const artist = (it.Artists && it.Artists[0]) || it.AlbumArtist || '';
        return [artist, it.Album, fmtDuration(it.RunTimeTicks)].filter(Boolean).join('  ·  ');
    }
    if (it.Type === 'MusicAlbum') {
        return [it.AlbumArtist, it.ProductionYear, it.ChildCount ? (it.ChildCount + ' tracks') : ''].filter(Boolean).join('  ·  ');
    }
    if (it.Type === 'Series') {
        return [it.ProductionYear, it.ChildCount ? (it.ChildCount + ' seasons') : '', it.CommunityRating ? ('★ ' + it.CommunityRating.toFixed(1)) : ''].filter(Boolean).join('  ·  ');
    }
    if (it.Type === 'CollectionFolder' || it.CollectionType) {
        const ct = String(it.CollectionType || '').toLowerCase();
        const kind = ct === 'movies' ? 'Movies' : ct === 'tvshows' ? 'TV Shows' : ct === 'music' ? 'Music' : 'Library';
        return it._count ? (kind + '  ·  ' + it._count + ' titles') : kind;
    }
    if (it.Type === 'Season') {
        return it.ChildCount ? (it.ChildCount + ' episodes') : 'Season';
    }
    return [it.ProductionYear, fmtDuration(it.RunTimeTicks), it.CommunityRating ? ('★ ' + it.CommunityRating.toFixed(1)) : ''].filter(Boolean).join('  ·  ');
}

function itemBadge(it) {
    if (!it) return '';
    if (it.Type === 'CollectionFolder' || it.CollectionType) {
        const ct = String(it.CollectionType || '').toLowerCase();
        if (ct === 'movies') return 'MOVIES';
        if (ct === 'tvshows') return 'SHOWS';
        if (ct === 'music') return 'MUSIC';
        if (ct === 'playlists') return 'LISTS';
        return 'LIB';
    }
    if (it.Type === 'Movie') return 'MOVIE';
    if (it.Type === 'Series') return 'SHOW';
    if (it.Type === 'Season') return 'SEASON';
    if (it.Type === 'Episode') return 'S' + (it.ParentIndexNumber || 1) + 'E' + (it.IndexNumber || 1);
    if (it.Type === 'MusicAlbum') return 'ALBUM';
    if (it.Type === 'Audio') return 'SONG';
    return String(it.Type || '').toUpperCase().slice(0, 8);
}

function itemAccent(it) {
    if (!it) return ACCENT;
    if (it.Type === 'Audio' || it.Type === 'MusicAlbum') return GREEN;
    if (it.Type === 'Series' || it.Type === 'Season' || it.Type === 'Episode') return ACCENT_PURPLE;
    return ACCENT;
}

function expectedAspect(it, info) {
    if (info && info.w > 0 && info.h > 0) return info.w / info.h;
    if (it && typeof it.PrimaryImageAspectRatio === 'number' && it.PrimaryImageAspectRatio > 0.2) {
        return it.PrimaryImageAspectRatio;
    }
    if (!it) return 1;
    if (it.Type === 'Episode' || it.Type === 'Video') return 16 / 9;
    if (it.Type === 'Audio' || it.Type === 'MusicAlbum') return 1;
    return 0.67; // 2:3 movie / series poster
}

function progressFrac(it, cfg) {
    if (!it) return 0;
    const dur = ticksToSec(it.RunTimeTicks);
    if (!dur) return 0;
    const serverPos = it.UserData && it.UserData.PlaybackPositionTicks ? ticksToSec(it.UserData.PlaybackPositionTicks) : 0;
    const localPos = cfg ? cfg.getResume(it.Id) : 0;
    const pos = Math.max(serverPos, localPos);
    return pos > 10 ? G.clamp(pos / dur, 0, 1) : 0;
}

/* ---------------- Sleek Flat Modern UI Primitives ---------------- */

function surfacePanel(cv, x, y, w, h, title, r) {
    const rad = r != null ? r : 12;
    cv.roundRect(x, y, w, h, rad, SURFACE);
    cv.strokeRoundRect(x, y, w, h, rad, 1, BORDER);
    if (title) {
        cv.text(title, x + 22, y + 32, 20, TEXT, { font: 'bold' });
    }
}

function surfaceCard(cv, x, y, w, h, r, accent) {
    const rad = r != null ? r : 10;
    cv.roundRect(x, y, w, h, rad, accent ? withAlpha(accent, 0.11) : SURFACE_2);
    cv.strokeRoundRect(x, y, w, h, rad, 1, accent ? withAlpha(accent, 0.42) : BORDER);
}

function uiButton(cv, x, y, w, h, label, onClick, opts) {
    opts = opts || {};
    const r = opts.r != null ? opts.r : 8;
    const dim = !!opts.busy;
    const focused = !!opts.focused;
    let textCol = TEXT;

    if (opts.primary) {
        // High-contrast crisp solid white CTA with dark text (modern Apple TV / Spotify / Linear style)
        const fill = dim ? withAlpha('#ffffff', 0.35) : '#f5f7fa';
        cv.roundRect(x, y, w, h, r, fill);
        if (focused) cv.strokeRoundRect(x, y, w, h, r, 2, ACCENT);
        textCol = '#090b0f';
    } else if (opts.color) {
        const col = opts.color;
        cv.roundRect(x, y, w, h, r, withAlpha(col, dim ? 0.08 : (focused ? 0.28 : 0.15)));
        cv.strokeRoundRect(x, y, w, h, r, focused ? 2 : 1, withAlpha(col, dim ? 0.22 : (focused ? 0.9 : 0.40)));
        textCol = dim ? withAlpha(col, 0.5) : col;
    } else {
        cv.roundRect(x, y, w, h, r, focused ? '#2a3346' : SURFACE_BTN);
        cv.strokeRoundRect(x, y, w, h, r, focused ? 2 : 1, focused ? '#ffffff' : BORDER_STRONG);
        textCol = dim ? withAlpha(TEXT, 0.45) : TEXT;
    }

    const fontSize = h >= 44 ? 18 : 16;
    cv.text(clipText(cv, label, fontSize, w - 16, { font: 'bold' }), x + w / 2, y + h / 2 + Math.round(fontSize * 0.34), fontSize, textCol, { align: 'center', font: 'bold' });
    if (cv.own && onClick && !dim) {
        cv.target(x, y, w, h, onClick, opts.key || ('btn:' + label), r);
    }
}

function drawIcon(cv, kind, cx, cy, col) {
    if (kind === 'play') {
        cv.fill([[cx - 5, cy - 9], [cx + 9, cy], [cx - 5, cy + 9]], col);
    } else if (kind === 'pause') {
        cv.roundRect(cx - 7, cy - 9, 4.5, 18, 1.5, col);
        cv.roundRect(cx + 2.5, cy - 9, 4.5, 18, 1.5, col);
    } else if (kind === 'prev') {
        cv.roundRect(cx - 10, cy - 8, 3, 16, 1, col);
        cv.fill([[cx - 6, cy], [cx + 8, cy - 8], [cx + 8, cy + 8]], col);
    } else if (kind === 'next') {
        cv.fill([[cx - 8, cy - 8], [cx + 6, cy], [cx - 8, cy + 8]], col);
        cv.roundRect(cx + 7, cy - 8, 3, 16, 1, col);
    } else if (kind === 'stop') {
        cv.roundRect(cx - 7, cy - 7, 14, 14, 2, col);
    } else if (kind === 'fullscreen') {
        const s = 8, l = 5, w = 2.2;
        cv.line(cx - s, cy - s, cx - s + l, cy - s, w, col);
        cv.line(cx - s, cy - s, cx - s, cy - s + l, w, col);
        cv.line(cx + s, cy - s, cx + s - l, cy - s, w, col);
        cv.line(cx + s, cy - s, cx + s, cy - s + l, w, col);
        cv.line(cx - s, cy + s, cx - s + l, cy + s, w, col);
        cv.line(cx - s, cy + s, cx - s, cy + s - l, w, col);
        cv.line(cx + s, cy + s, cx + s - l, cy + s, w, col);
        cv.line(cx + s, cy + s, cx + s, cy + s - l, w, col);
    } else if (kind === 'exitfull') {
        const s = 3, e = 9, w = 2.2;
        cv.line(cx - e, cy - s, cx - s, cy - s, w, col);
        cv.line(cx - s, cy - e, cx - s, cy - s, w, col);
        cv.line(cx + s, cy - s, cx + e, cy - s, w, col);
        cv.line(cx + s, cy - e, cx + s, cy - s, w, col);
        cv.line(cx - e, cy + s, cx - s, cy + s, w, col);
        cv.line(cx - s, cy + s, cx - s, cy + e, w, col);
        cv.line(cx + s, cy + s, cx + e, cy + s, w, col);
        cv.line(cx + s, cy + s, cx + s, cy + e, w, col);
    }
}

function uiIconButton(cv, x, y, w, h, icon, onClick, opts) {
    opts = opts || {};
    const r = opts.r != null ? opts.r : 8;
    const dim = !!opts.busy;
    const focused = !!opts.focused;
    let fg = TEXT;

    if (opts.primary) {
        cv.roundRect(x, y, w, h, r, dim ? withAlpha('#ffffff', 0.35) : '#f5f7fa');
        if (focused) cv.strokeRoundRect(x, y, w, h, r, 2, ACCENT);
        fg = '#090b0f';
    } else if (opts.color) {
        const col = opts.color;
        cv.roundRect(x, y, w, h, r, withAlpha(col, dim ? 0.08 : (focused ? 0.28 : 0.15)));
        cv.strokeRoundRect(x, y, w, h, r, focused ? 2 : 1, withAlpha(col, dim ? 0.22 : (focused ? 0.9 : 0.40)));
        fg = dim ? withAlpha(col, 0.5) : col;
    } else {
        cv.roundRect(x, y, w, h, r, focused ? '#2a3346' : SURFACE_BTN);
        cv.strokeRoundRect(x, y, w, h, r, focused ? 2 : 1, focused ? '#ffffff' : BORDER_STRONG);
        fg = dim ? withAlpha(TEXT, 0.45) : TEXT;
    }

    drawIcon(cv, icon, x + w / 2, y + h / 2, fg);
    if (cv.own && onClick && !dim) {
        cv.target(x, y, w, h, onClick, opts.key || ('icon:' + icon), r);
    }
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log, dataDir } = ctx;
        const cfg = new MordfinConfig(dataDir, log);
        const uplink = new MguUplink(dataDir, log);
        const jf = new JellyfinClient(cfg, log, uplink);
        log.info('mordfin: ' + uplink.summary().label);
        const art = new ArtCache(jf, dataDir, log, ctx.display);
        const player = new MordfinPlayer(ctx, cfg, jf);
        const parked = parkedMod.watch(ctx, log);

        let page = 0; // 0 Home, 1 Library, 2 Search, 3 Player
        let ex = 0;
        let dirty = true;
        let loopHandle = null;
        const kick = () => { dirty = true; if (loopHandle && loopHandle.kick) loopHandle.kick(); };

        art.onUpdate = kick;
        player.onChange(kick);

        /* ---------------- App State ---------------- */
        const state = {
            loading: false,
            error: '',
            views: [],
            resume: [],
            nextUp: [],
            latest: [],

            // Library drill-down stack: [{ title, kind, id, items, parentType }]
            libStack: [],
            libScroll: 0,
            libSort: 'SortName',

            // Search state
            searchQuery: '',
            searchResults: [],
            searchLoading: false,
            searchScroll: 0,

            // Player OSD, scrubbing, fullscreen & return-to-list tracking
            osdVisible: true,
            osdAt: Date.now(),
            showQueue: false,
            fullscreen: false,
            returnPage: 0,
            seekBarRect: null,
            scrubFrac: null,

            // Connect / Auth state (lives in Settings -> Jellyfin Server & Account)
            manualUrl: cfg.data.serverUrl || '',
            manualUser: cfg.data.username || '',
            manualPass: '',
            authBusy: false,
            authMsg: '',
            qcCode: '',
            qcSecret: '',
            qcTimer: null,
            qrMatrix: null,
            qrUrl: '',
        };

        // When a song / album / video queue finishes, return straight back to the media list it came from!
        player.onQueueEnded = () => {
            state.fullscreen = false;
            state.showQueue = false;
            state.scrubFrac = null;
            if (page === 3) {
                page = state.returnPage != null ? state.returnPage : 1;
            }
            kick();
        };

        /* ---------------- Phone Setup Server ---------------- */
        const setupServer = new SetupServer(cfg, jf, log, (ev) => {
            state.manualUrl = cfg.data.serverUrl || '';
            state.manualUser = cfg.data.username || '';
            state.authMsg = ev === 'login' ? ('Signed in as ' + cfg.data.username) : 'Signed out';
            art.clear();
            loadHome().then(kick);
        });

        function syncSetupServer() {
            if (settings.get('setupServer') !== false) {
                setupServer.start();
                const u = setupServer.url();
                if (u !== state.qrUrl) {
                    state.qrUrl = u;
                    try { state.qrMatrix = qr.encode(Buffer.from(u, 'utf8'), { ecl: 'M' }); } catch (e) { state.qrMatrix = null; }
                }
            } else {
                setupServer.stop();
            }
        }
        syncSetupServer();

        /* ---------------- Data Loading ---------------- */
        async function loadHome() {
            state.loading = true;
            state.error = '';
            kick();
            try {
                if (!cfg.isAuthenticated()) {
                    state.views = [];
                    state.resume = [];
                    state.nextUp = [];
                    state.latest = [];
                    state.libStack = [];
                    state.loading = false;
                    kick();
                    return;
                }
                const results = await Promise.all([
                    jf.getViews().catch(() => []),
                    jf.getResume(8).catch(() => []),
                    jf.getNextUp(8).catch(() => []),
                    jf.getLatest(null, 12).catch(() => []),
                ]);
                state.views = results[0] || [];
                state.resume = results[1] || [];
                state.nextUp = results[2] || [];
                state.latest = results[3] || [];
                state.libStack = [{ title: 'Libraries', kind: 'views', items: state.views }];
                state.libScroll = 0;
            } catch (e) {
                state.error = (e && e.message) || String(e);
                log.warn('mordfin loadHome: ' + state.error);
            }
            state.loading = false;
            kick();
        }

        async function openLibraryNode(item) {
            if (!item || !cfg.isAuthenticated()) return;
            state.loading = true;
            state.error = '';
            page = 1;
            kick();
            try {
                let items = [];
                if (item.Type === 'CollectionFolder' || item.CollectionType) {
                    const sortOrder = state.libSort === 'SortName' ? 'Ascending' : 'Descending';
                    const include = item.CollectionType === 'music' ? 'MusicAlbum'
                        : item.CollectionType === 'tvshows' ? 'Series'
                        : item.CollectionType === 'movies' ? 'Movie'
                        : undefined;
                    const res = await jf.getItems({ parentId: item.Id, includeItemTypes: include, recursive: !!include, sortBy: state.libSort, sortOrder, limit: 80 });
                    items = res.items || [];
                } else if (item.Type === 'Series') {
                    items = await jf.getSeasons(item.Id);
                } else if (item.Type === 'Season') {
                    items = await jf.getEpisodes(item.SeriesId, item.Id);
                } else if (item.Type === 'MusicAlbum' || item.Type === 'Playlist') {
                    const res = await jf.getItems({ parentId: item.Id, sortBy: 'ParentIndexNumber,IndexNumber,SortName', limit: 100 });
                    items = res.items || [];
                } else {
                    state.loading = false;
                    openItemDetail(item, currentLibItems());
                    return;
                }
                state.libStack.push({ title: item.Name || 'Folder', kind: item.Type || 'folder', id: item.Id, item: item, items: items });
                state.libScroll = 0;
            } catch (e) {
                state.error = (e && e.message) || String(e);
                log.warn('mordfin openLibraryNode: ' + state.error);
            }
            state.loading = false;
            kick();
        }

        function currentLibNode() {
            return state.libStack.length ? state.libStack[state.libStack.length - 1] : { title: 'Libraries', kind: 'views', items: state.views };
        }

        function currentLibItems() {
            return (currentLibNode().items || []);
        }

        function libGoBack() {
            if (state.libStack.length > 1) {
                state.libStack.pop();
                state.libScroll = 0;
                kick();
                return true;
            }
            return false;
        }

        function startPlayItem(item, opts) {
            opts = opts || {};
            if (!item) return;
            if (page !== 3) state.returnPage = page;
            const parkedOnly = settings.get('parkedOnly') !== false;
            player.setDrivingState(parked.moving(), parkedOnly);
            player.play(item, opts);
            page = 3;
            state.osdVisible = true;
            state.osdAt = Date.now();
            kick();
        }

        function openItemDetail(item, siblingList) {
            if (!item) return;
            const playable = item.Type === 'Movie' || item.Type === 'Episode' || item.Type === 'Audio' || item.Type === 'Video';
            if (!playable) {
                openLibraryNode(item);
                return;
            }
            const dur = fmtDuration(item.RunTimeTicks) || '--';
            const resSec = Math.max(
                item.UserData && item.UserData.PlaybackPositionTicks ? ticksToSec(item.UserData.PlaybackPositionTicks) : 0,
                cfg.getResume(item.Id)
            );
            const isVideo = player.isVideoItem(item);
            const queue = (siblingList || [item]).filter((x) => x && (x.Type === 'Movie' || x.Type === 'Episode' || x.Type === 'Audio' || x.Type === 'Video'));
            const qIdx = Math.max(0, queue.findIndex((x) => x.Id === item.Id));
            const isFav = !!(item.UserData && item.UserData.IsFavorite);

            const actions = [];
            if (resSec > 15) {
                actions.push({
                    label: 'Resume ' + fmtTime(resSec),
                    color: ACCENT,
                    primary: true,
                    run: () => { startPlayItem(item, { queue, index: qIdx, resume: true }); return 'close'; },
                });
            }
            actions.push({
                label: resSec > 15 ? 'Start Over' : 'Play Now',
                color: resSec > 15 ? null : ACCENT,
                primary: resSec <= 15,
                run: () => { startPlayItem(item, { queue, index: qIdx, startSec: 0 }); return 'close'; },
            });
            if (isVideo) {
                actions.push({
                    label: 'Audio Only',
                    color: ACCENT_PURPLE,
                    run: () => { startPlayItem(item, { queue, index: qIdx, resume: resSec > 15, audioOnly: true }); return 'close'; },
                });
            }
            if (cfg.isAuthenticated()) {
                actions.push({
                    label: isFav ? 'Unfavorite' : 'Favorite',
                    run: async () => {
                        const nextFav = !isFav;
                        await jf.toggleFavorite(item.Id, nextFav).catch(() => {});
                        item.UserData = Object.assign({}, item.UserData || {}, { IsFavorite: nextFav });
                        return 'close';
                    },
                });
            }

            const sh = cardSheet({
                title: item.Name,
                heading: item.Name || 'Untitled',
                subtitle: itemSubtitle(item),
                color: ACCENT,
                rows: [
                    ['Type', itemBadge(item)],
                    ['Duration', dur],
                    ['Rating', item.CommunityRating ? item.CommunityRating.toFixed(1) + ' / 10' : (item.OfficialRating || '--')],
                    ['Progress', resSec > 15 ? fmtTime(resSec) : 'New'],
                ],
                note: item.Overview || (item.Genres && item.Genres.length ? ('Genres: ' + item.Genres.join(', ')) : ''),
                actions: actions,
            });
            if (!ctx.sheet(sh)) {
                startPlayItem(item, { queue, index: qIdx, resume: resSec > 15 });
            }
        }

        async function runSearch(term) {
            const q = String(term || '').trim();
            state.searchQuery = q;
            state.searchScroll = 0;
            if (!q || !cfg.isAuthenticated()) { state.searchResults = []; kick(); return; }
            cfg.addRecentSearch(q);
            state.searchLoading = true;
            kick();
            try {
                const res = await jf.search(q, 30);
                state.searchResults = (res && res.items) || [];
            } catch (e) {
                state.error = (e && e.message) || String(e);
                state.searchResults = [];
            }
            state.searchLoading = false;
            kick();
        }

        /* ---------------- Quick Connect & Manual Auth ---------------- */
        function stopQuickConnect() {
            if (state.qcTimer) { clearInterval(state.qcTimer); state.qcTimer = null; }
            state.qcCode = '';
            state.qcSecret = '';
        }

        async function startQuickConnect() {
            const url = normalizeServerUrl(state.manualUrl || cfg.data.serverUrl);
            if (!url) {
                state.authMsg = 'Set Server URL first (tap Server URL or scan QR)';
                kick();
                return;
            }
            stopQuickConnect();
            state.authBusy = true;
            state.authMsg = 'Requesting Quick Connect code...';
            kick();
            try {
                const qc = await jf.quickConnectInitiate(url);
                cfg.setServer(url);
                state.qcCode = qc.code;
                state.qcSecret = qc.secret;
                state.authMsg = 'Enter code ' + qc.code + ' in Jellyfin -> Quick Connect';
                state.qcTimer = setInterval(async () => {
                    if (!state.qcSecret) { stopQuickConnect(); return; }
                    try {
                        const res = await jf.quickConnectCheck(url, state.qcSecret);
                        if (res && res.authenticated) {
                            stopQuickConnect();
                            state.authMsg = 'Signed in as ' + cfg.data.username;
                            state.manualUser = cfg.data.username || '';
                            art.clear();
                            await loadHome();
                            page = 0;
                            kick();
                        }
                    } catch (e) {}
                }, 2500);
            } catch (e) {
                state.authMsg = 'Quick Connect failed: ' + ((e && e.message) || e);
            }
            state.authBusy = false;
            kick();
        }

        async function manualSignIn() {
            const url = normalizeServerUrl(state.manualUrl || cfg.data.serverUrl);
            if (!url || !state.manualUser) {
                state.authMsg = 'Enter Server URL and Username first';
                kick();
                return;
            }
            state.authBusy = true;
            state.authMsg = 'Signing in to ' + url + '...';
            kick();
            try {
                const auth = await jf.authenticateByName(url, state.manualUser, state.manualPass);
                state.manualPass = '';
                state.authMsg = 'Connected as ' + auth.User.Name;
                art.clear();
                await loadHome();
                page = 0;
            } catch (e) {
                state.authMsg = 'Login error: ' + ((e && e.message) || e);
            }
            state.authBusy = false;
            kick();
        }

        /* ---------------- Connect Sheet (Inside Settings & Signed-Out CTA) ---------------- */
        function connectSheet() {
            let childKb = null;
            let focus = 0;
            let controller = false;
            let lastTargets = [];

            const openFieldKb = (opts) => {
                childKb = keyboardSheet(opts);
                kick();
                return null;
            };

            return {
                title: 'Jellyfin Server',
                draw(r, t) {
                    if (childKb) {
                        const sub = childKb.draw(r, t) || [];
                        return sub.map((q) => Object.assign({}, q, {
                            act: () => {
                                const res = q.act && q.act();
                                if (res === 'close') { childKb = null; kick(); }
                                return null;
                            },
                        }));
                    }

                    const fullH = 468 + (r.extra || 0);
                    const d = cfg.data;
                    const signed = cfg.isAuthenticated();
                    r.clear(BG);

                    const targets = [];
                    const addTarget = (x, y, w, h, act) => {
                        const idx = targets.length;
                        targets.push({ x, y, w, h, act });
                        return controller && focus === idx;
                    };

                    // Left panel: Account & Manual Sign-In
                    surfacePanel(r, 24, TOP, 920, fullH, 'Jellyfin Server & Account', 12);

                    // Top-right Done button
                    const doneOn = addTarget(796, TOP + 10, 130, 36, () => 'close');
                    uiButton(r, 796, TOP + 10, 130, 36, 'Done', null, { focused: doneOn });

                    const stCol = signed ? GREEN : AMBER;
                    surfaceCard(r, 44, TOP + 56, 880, 66, 10, stCol);
                    const stHead = signed ? ('Connected · ' + (d.username || 'User') + ' @ ' + (d.serverName || d.serverUrl))
                        : 'Not Connected — Enter Server URL or Scan QR';
                    r.text(clipText(r, stHead, 20, 840, { font: 'bold' }), 64, TOP + 85, 20, stCol, { font: 'bold' });
                    const subLine = state.authMsg || (signed ? d.serverUrl : 'Scan QR on the right with your phone, use Quick Connect, or type below');
                    r.text(clipText(r, subLine, 15, 840), 64, TOP + 110, 15, DIM);

                    const fields = [
                        { label: 'Server URL', val: state.manualUrl || '(tap to enter https://...)', mode: 'url', mask: false, get: () => state.manualUrl, set: (v) => { state.manualUrl = v; } },
                        { label: 'Username', val: state.manualUser || '(tap to enter)', mode: 'text', mask: false, get: () => state.manualUser, set: (v) => { state.manualUser = v; } },
                        { label: 'Password', val: state.manualPass ? state.manualPass.replace(/./g, '*') : '(optional / tap to enter)', mode: 'text', mask: true, get: () => state.manualPass, set: (v) => { state.manualPass = v; } },
                    ];
                    fields.forEach((f, i) => {
                        const fy = TOP + 136 + i * 54;
                        const on = addTarget(44, fy, 880, 44, () => openFieldKb({
                            title: f.label,
                            mode: f.mode,
                            mask: f.mask,
                            initial: f.get(),
                            onDone: (val) => { f.set(val); kick(); },
                        }));
                        surfaceCard(r, 44, fy, 880, 44, 8, on ? ACCENT : null);
                        r.text(f.label, 62, fy + 28, 17, DIM, { font: 'bold' });
                        r.text(clipText(r, f.val, 18, 640), 216, fy + 28, 18, TEXT, { literal: true });
                    });

                    // Action buttons
                    const ay = TOP + 308;
                    const signInOn = addTarget(44, ay, 200, 42, () => { manualSignIn(); return null; });
                    uiButton(r, 44, ay, 200, 42, 'Sign In', null, { primary: true, busy: state.authBusy, focused: signInOn });

                    const qcOn = addTarget(258, ay, 214, 42, () => { startQuickConnect(); return null; });
                    uiButton(r, 258, ay, 214, 42, 'Quick Connect', null, { color: ACCENT_PURPLE, busy: state.authBusy, focused: qcOn });

                    if (signed) {
                        const outOn = addTarget(486, ay, 166, 42, () => {
                            player.stop();
                            cfg.signOut();
                            art.clear();
                            state.authMsg = 'Signed out';
                            loadHome();
                            return null;
                        });
                        uiButton(r, 486, ay, 166, 42, 'Sign Out', null, { color: RED, focused: outOn });
                    }

                    // Diagnostics footer
                    const dy = TOP + fullH - 76;
                    r.fillRect(44, dy - 10, 880, 1, BORDER);
                    const up = uplink.summary();
                    r.text(clipText(r, up.label, 16, 880, { font: 'bold' }), 44, dy + 14, 16, up.online ? GREEN : RED, { font: 'bold' });
                    const tools = player.tools;
                    const decTxt = tools.ffmpeg ? 'Decoder: FFmpeg + WASM' : 'Decoder: WASM H.264';
                    const audTxt = 'Audio: ' + (tools.bmwAudio ? 'BMW 320k' : tools.ffmpegPulse ? 'Pulse' : tools.pacat ? 'pacat' : tools.ffmpegAlsa ? 'ALSA' : tools.aplay ? 'aplay' : 'PC preview');
                    const gpuVid = ctx.display && ctx.display.hasVideo && ctx.display.hasVideo() ? 'GPU Video: READY' : 'GPU Video: STANDBY';
                    r.text(decTxt + '   ·   ' + audTxt + '   ·   ' + gpuVid, 44, dy + 38, 15, (tools.bmwAudio || tools.ffmpeg) ? GREEN : ACCENT, { font: 'bold' });
                    r.text('Config: ' + clipText(r, cfg.file, 14, 880), 44, dy + 60, 14, DIM);

                    // Right panel: Phone QR Web Setup & Quick Connect
                    surfacePanel(r, 962, TOP, 614, fullH, 'Phone Setup & Quick Connect', 12);

                    if (state.qcCode) {
                        surfaceCard(r, 984, TOP + 56, 570, 150, 10, ACCENT_PURPLE);
                        r.text('JELLYFIN QUICK CONNECT CODE', 1269, TOP + 88, 16, ACCENT_PURPLE, { align: 'center', font: 'bold' });
                        r.text(state.qcCode.split('').join(' '), 1269, TOP + 150, 52, TEXT, { align: 'center', font: 'num' });
                        r.text('Approve this code in Jellyfin -> Settings -> Quick Connect', 1269, TOP + 186, 15, DIM, { align: 'center' });
                        const canOn = addTarget(1169, TOP + 220, 200, 40, () => { stopQuickConnect(); kick(); return null; });
                        uiButton(r, 1169, TOP + 220, 200, 40, 'Cancel Code', null, { color: RED, focused: canOn });
                    } else if (state.qrMatrix && setupServer.running) {
                        const qm = state.qrMatrix;
                        const box = 192, pad = 12, cell = (box - 2 * pad) / qm.size;
                        const qx = 984, qy = TOP + 56;
                        r.roundRect(qx, qy, box, box, 10, '#ffffff');
                        for (let my = 0; my < qm.size; my++) {
                            for (let mx = 0; mx < qm.size; mx++) {
                                if (qm.get(mx, my)) {
                                    r.fillRect(qx + pad + mx * cell, qy + pad + my * cell, Math.ceil(cell), Math.ceil(cell), '#000000');
                                }
                            }
                        }
                        const tx = qx + box + 22;
                        r.text('Scan with Phone', tx, qy + 28, 22, TEXT, { font: 'bold' });
                        r.text('Connect phone to car Wi-Fi', tx, qy + 58, 16, DIM);
                        r.text('or same LAN, then open:', tx, qy + 82, 16, DIM);
                        r.text(clipText(r, state.qrUrl, 17, 340, { font: 'bold' }), tx, qy + 116, 17, ACCENT, { font: 'bold' });
                        r.text('Enter Jellyfin URL & login', tx, qy + 150, 15, DIM);
                        r.text('in your phone browser.', tx, qy + 174, 15, DIM);
                    } else {
                        r.text(setupServer.error ? ('Setup server error: ' + setupServer.error) : 'Phone setup server disabled in Settings', 1269, TOP + 154, 17, AMBER, { align: 'center' });
                    }

                    r.fillRect(984, TOP + 272, 570, 1, BORDER);
                    const svY = TOP + 300;
                    r.text('Saved Servers', 984, svY, 17, DIM, { font: 'bold' });
                    const saved = cfg.data.savedServers.slice(0, 3);
                    if (!saved.length) {
                        r.text('No saved servers yet', 984, svY + 32, 15, DIM);
                    } else {
                        saved.forEach((sv, idx) => {
                            const ry = svY + 14 + idx * 42;
                            if (ry + 36 > TOP + fullH - 8) return;
                            const on = addTarget(984, ry, 570, 36, () => { state.manualUrl = sv.url; kick(); return null; });
                            surfaceCard(r, 984, ry, 570, 36, 8, on ? ACCENT : null);
                            r.text(clipText(r, (sv.name || sv.url) + '  (' + sv.url + ')', 15, 534), 1002, ry + 23, 15, TEXT);
                        });
                    }

                    lastTargets = targets;
                    if (focus >= targets.length) focus = Math.max(0, targets.length - 1);
                    return targets;
                },
                move(d) {
                    if (childKb) { childKb.move(d); return; }
                    controller = true;
                    const n = Math.max(1, lastTargets.length);
                    focus = (focus + d + n * 10) % n;
                },
                press() {
                    if (childKb) {
                        const res = childKb.press();
                        if (res === 'close') { childKb = null; kick(); }
                        return null;
                    }
                    controller = true;
                    const t0 = lastTargets[focus];
                    return t0 && t0.act ? t0.act() : null;
                },
                back() {
                    if (childKb) { childKb = null; kick(); return null; }
                    return 'close';
                },
                top() {
                    if (childKb) return childKb.top ? childKb.top() : false;
                    return focus === 0;
                },
            };
        }

        function openConnectSheet() {
            state.fullscreen = false;
            ctx.sheet(connectSheet());
            kick();
        }

        /* ---------------- In-Player Audio & Subtitles Picker Sheet ---------------- */
        function tracksSheet() {
            let focus = 0;
            let controller = false;
            let lastTargets = [];

            return {
                title: 'Audio & Subtitles',
                draw(r) {
                    const fullH = 468 + (r.extra || 0);
                    r.clear(BG);
                    const p = player.snapshot();
                    const targets = [];
                    const addTarget = (x, y, w, h, act) => {
                        const idx = targets.length;
                        targets.push({ x, y, w, h, act });
                        return controller && focus === idx;
                    };

                    // Left panel: Audio Tracks
                    surfacePanel(r, 24, TOP, 766, fullH, 'Audio Track', 12);
                    const aList = (p.audioTracks && p.audioTracks.length)
                        ? p.audioTracks
                        : [{ index: null, label: 'Default Audio Track' }];
                    const maxRows = Math.max(1, Math.floor((fullH - 76) / 56));
                    aList.slice(0, maxRows).forEach((tr, i) => {
                        const ry = TOP + 56 + i * 56;
                        const active = tr.index === p.audioStreamIndex || (p.audioStreamIndex === null && i === 0);
                        const on = addTarget(44, ry, 726, 48, () => {
                            player.setAudioTrack(tr.index);
                            state.osdAt = Date.now();
                            kick();
                            return 'close';
                        });
                        surfaceCard(r, 44, ry, 726, 48, 8, (on || active) ? ACCENT : null);
                        r.circle(66, ry + 24, active ? 6 : 4, active ? ACCENT : withAlpha('#ffffff', 0.2));
                        r.text(clipText(r, tr.label, 18, 600, { font: active ? 'bold' : 'label' }), 86, ry + 30, 18, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                        if (active) r.text('ACTIVE', 752, ry + 29, 13, ACCENT, { align: 'right', font: 'bold' });
                    });

                    // Right panel: Subtitles
                    surfacePanel(r, 810, TOP, 766, fullH, 'Subtitles', 12);
                    const doneOn = addTarget(1432, TOP + 10, 124, 34, () => 'close');
                    uiButton(r, 1432, TOP + 10, 124, 34, 'Done', null, { focused: doneOn });

                    const sList = [{ index: null, label: 'Off (No Subtitles)' }].concat(p.subtitleTracks || []);
                    sList.slice(0, maxRows).forEach((tr, i) => {
                        const ry = TOP + 56 + i * 56;
                        const active = tr.index === p.subtitleStreamIndex;
                        const on = addTarget(830, ry, 726, 48, () => {
                            player.setSubtitleTrack(tr.index);
                            state.osdAt = Date.now();
                            kick();
                            return 'close';
                        });
                        surfaceCard(r, 830, ry, 726, 48, 8, (on || active) ? ACCENT : null);
                        r.circle(852, ry + 24, active ? 6 : 4, active ? ACCENT : withAlpha('#ffffff', 0.2));
                        r.text(clipText(r, tr.label, 18, 600, { font: active ? 'bold' : 'label' }), 872, ry + 30, 18, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                        if (active) r.text('ACTIVE', 1538, ry + 29, 13, ACCENT, { align: 'right', font: 'bold' });
                    });
                    if (!p.subtitleTracks || !p.subtitleTracks.length) {
                        r.text('No subtitle tracks reported for this video', 1193, TOP + 148, 16, DIM, { align: 'center' });
                    }

                    lastTargets = targets;
                    if (focus >= targets.length) focus = Math.max(0, targets.length - 1);
                    return targets;
                },
                move(d) {
                    controller = true;
                    const n = Math.max(1, lastTargets.length);
                    focus = (focus + d + n * 10) % n;
                },
                press() {
                    controller = true;
                    const t0 = lastTargets[focus];
                    return t0 && t0.act ? t0.act() : null;
                },
                back() { return 'close'; },
                top() { return focus === 0; },
            };
        }

        /* ---------------- In-Player Video & Audio Quality Picker Sheet ---------------- */
        function qualitySheet(isVideo) {
            let focus = 0;
            let controller = false;
            let lastTargets = [];

            const vidOpts = [
                { val: '1080p', label: '1080p · High Detail', sub: '768x432 WASM / 1080p FFmpeg' },
                { val: '720p', label: '720p · Recommended', sub: '640x360 WASM · Smooth 24 fps' },
                { val: '480p', label: '480p · Fast', sub: '512x288 WASM · Quick buffer' },
                { val: '360p', label: '360p · Low Data', sub: '480x270 WASM · Cellular friendly' },
                { val: 'audio', label: 'Audio Only', sub: 'Music/driving mode · No video' },
            ];
            const brOpts = [
                { val: '1500000', label: '1.5 Mbps' },
                { val: '4000000', label: '4 Mbps' },
                { val: '8000000', label: '8 Mbps' },
                { val: '16000000', label: '16 Mbps' },
            ];
            const audOpts = [
                { val: '320000', label: '320 kbps · Maximum', sub: 'Highest fidelity CBR MP3' },
                { val: '256000', label: '256 kbps · High', sub: 'Rich audio, faster buffer' },
                { val: '192000', label: '192 kbps · Balanced', sub: 'Great quality & cellular speed' },
                { val: '128000', label: '128 kbps · Low Data', sub: 'Instant start on weak signal' },
            ];

            return {
                title: isVideo ? 'Playback Quality' : 'Audio Quality',
                draw(r) {
                    const fullH = 468 + (r.extra || 0);
                    r.clear(BG);
                    const curVq = settings.get('videoQuality') || '720p';
                    const curBr = String(settings.get('maxBitrate') || '4000000');
                    const curAb = String(settings.get('audioBitrate') || '320000');
                    const targets = [];
                    const addTarget = (x, y, w, h, act) => {
                        const idx = targets.length;
                        targets.push({ x, y, w, h, act });
                        return controller && focus === idx;
                    };

                    if (isVideo) {
                        // Left panel: Video Quality + Max Bitrate
                        surfacePanel(r, 24, TOP, 766, fullH, 'Video Quality', 12);
                        vidOpts.forEach((o, i) => {
                            const ry = TOP + 54 + i * 58;
                            const active = curVq === o.val;
                            const on = addTarget(44, ry, 726, 50, () => {
                                settings.set('videoQuality', o.val, 'user');
                                player.applyQualityChange();
                                state.osdAt = Date.now();
                                kick();
                                return 'close';
                            });
                            surfaceCard(r, 44, ry, 726, 50, 8, (on || active) ? ACCENT : null);
                            r.circle(66, ry + 25, active ? 6 : 4, active ? ACCENT : withAlpha('#ffffff', 0.2));
                            r.text(o.label, 86, ry + 23, 18, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                            r.text(o.sub, 86, ry + 42, 13, DIM);
                            if (active) r.text('ACTIVE', 752, ry + 30, 13, ACCENT, { align: 'right', font: 'bold' });
                        });

                        // Max Bitrate strip at bottom of Video panel
                        const by = TOP + 358;
                        r.text('MAX VIDEO BITRATE', 46, by, 13, DIM, { font: 'bold' });
                        const bw = 172;
                        brOpts.forEach((b, i) => {
                            const bx = 44 + i * (bw + 12);
                            const active = curBr === b.val;
                            const on = addTarget(bx, by + 12, bw, 40, () => {
                                settings.set('maxBitrate', b.val, 'user');
                                player.applyQualityChange();
                                state.osdAt = Date.now();
                                kick();
                                return null;
                            });
                            uiButton(r, bx, by + 12, bw, 40, b.label, null, { primary: active, focused: on });
                        });

                        // Right panel: Audio Quality
                        surfacePanel(r, 810, TOP, 766, fullH, 'Audio Quality (CBR MP3)', 12);
                        const doneOn = addTarget(1432, TOP + 10, 124, 34, () => 'close');
                        uiButton(r, 1432, TOP + 10, 124, 34, 'Done', null, { focused: doneOn });

                        audOpts.forEach((o, i) => {
                            const ry = TOP + 54 + i * 68;
                            const active = curAb === o.val;
                            const on = addTarget(830, ry, 726, 58, () => {
                                settings.set('audioBitrate', o.val, 'user');
                                player.applyQualityChange();
                                state.osdAt = Date.now();
                                kick();
                                return 'close';
                            });
                            surfaceCard(r, 830, ry, 726, 58, 8, (on || active) ? ACCENT : null);
                            r.circle(852, ry + 29, active ? 6 : 4, active ? ACCENT : withAlpha('#ffffff', 0.2));
                            r.text(o.label, 872, ry + 26, 19, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                            r.text(o.sub, 872, ry + 47, 14, DIM);
                            if (active) r.text('ACTIVE', 1538, ry + 34, 13, ACCENT, { align: 'right', font: 'bold' });
                        });
                    } else {
                        // Music / Audio player: clean centered Audio Quality panel
                        const pw = 920, px = (1600 - pw) / 2;
                        surfacePanel(r, px, TOP, pw, fullH, 'Audio Quality (CBR MP3)', 12);
                        const doneOn = addTarget(px + pw - 144, TOP + 10, 124, 34, () => 'close');
                        uiButton(r, px + pw - 144, TOP + 10, 124, 34, 'Done', null, { focused: doneOn });

                        audOpts.forEach((o, i) => {
                            const ry = TOP + 64 + i * 78;
                            const active = curAb === o.val;
                            const on = addTarget(px + 24, ry, pw - 48, 66, () => {
                                settings.set('audioBitrate', o.val, 'user');
                                player.applyQualityChange();
                                kick();
                                return 'close';
                            });
                            surfaceCard(r, px + 24, ry, pw - 48, 66, 10, (on || active) ? ACCENT : null);
                            r.circle(px + 48, ry + 33, active ? 6 : 4, active ? ACCENT : withAlpha('#ffffff', 0.2));
                            r.text(o.label, px + 70, ry + 29, 20, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                            r.text(o.sub, px + 70, ry + 52, 15, DIM);
                            if (active) r.text('ACTIVE', px + pw - 44, ry + 38, 14, ACCENT, { align: 'right', font: 'bold' });
                        });
                    }

                    lastTargets = targets;
                    if (focus >= targets.length) focus = Math.max(0, targets.length - 1);
                    return targets;
                },
                move(d) {
                    controller = true;
                    const n = Math.max(1, lastTargets.length);
                    focus = (focus + d + n * 10) % n;
                },
                press() {
                    controller = true;
                    const t0 = lastTargets[focus];
                    return t0 && t0.act ? t0.act() : null;
                },
                back() { return 'close'; },
                top() { return focus === 0; },
            };
        }

        // Put Jellyfin Server & Account right at the very top of Settings!
        ctx.settingsRow({
            first: true,
            label: 'Jellyfin Server & Account',
            value: () => cfg.isAuthenticated()
                ? ((cfg.data.username || 'Signed in') + ' · ' + (cfg.data.serverName || cfg.data.serverUrl))
                : 'Not connected — Tap to sign in',
            open: () => connectSheet(),
        });

        /* ---------------- Wire Kit Events & Buttons ---------------- */
        ctx.onTab((i) => {
            page = i;
            if (page !== 3) state.fullscreen = false;
            if (page === 3) { state.osdVisible = true; state.osdAt = Date.now(); }
            kick();
        });
        ['BTN_PLAY', 'BTN_BACK'].forEach((b) => ctx.hideButton(b));

        ui.onClick('BTN_PAGE', () => {
            state.fullscreen = false;
            page = (page + 1) % PAGES.length;
            kick();
        });
        ui.onClick('BTN_PLAY', () => {
            if (player.item && player.state !== 'idle') player.togglePause();
            else if (state.resume.length) startPlayItem(state.resume[0], { queue: state.resume, index: 0, resume: true });
            kick();
        });
        ui.onClick('BTN_BACK', () => {
            if (state.fullscreen) { state.fullscreen = false; state.osdVisible = true; state.osdAt = Date.now(); kick(); return; }
            if (page === 1 && libGoBack()) return;
            if (page === 3) { page = state.returnPage != null ? state.returnPage : 0; kick(); }
        });

        ctx.onScroll((dy) => {
            if (page === 1) {
                const items = currentLibItems();
                const max = Math.max(0, Math.ceil(items.length / 2) * 116 - (360 + ex));
                const next = G.clamp(state.libScroll + dy, 0, max);
                if (next === state.libScroll) return false;
                state.libScroll = next;
                kick();
                return true;
            }
            if (page === 2) {
                const max = Math.max(0, state.searchResults.length * 80 - (320 + ex));
                const next = G.clamp(state.searchScroll + dy, 0, max);
                if (next === state.searchScroll) return false;
                state.searchScroll = next;
                kick();
                return true;
            }
            return false;
        });

        ctx.onTap(() => {
            if (page === 3 && player.item && !player.audioOnly) {
                state.osdVisible = !state.osdVisible;
                state.osdAt = Date.now();
                kick();
            }
        });

        // Pixel-exact touch tapping & dragging directly on the Player seek bar
        if (ctx.onTouch) {
            ctx.onTouch((phase, x, y) => {
                const r = state.seekBarRect;
                if (phase === 1) {
                    if (page !== 3 || !r || !player.item || !(player.durationSec > 0)) return false;
                    if (x < r.x - 10 || x > r.x + r.w + 10 || y < r.y || y > r.y + r.h) return false;
                    state.scrubFrac = G.clamp((x - r.x) / Math.max(1, r.w), 0, 1);
                    state.osdAt = Date.now();
                    kick();
                    return true;
                }
                if (state.scrubFrac === null) return false;
                if (r) state.scrubFrac = G.clamp((x - r.x) / Math.max(1, r.w), 0, 1);
                state.osdAt = Date.now();
                if (phase === 3) {
                    const targetSec = Math.round(state.scrubFrac * player.durationSec);
                    state.scrubFrac = null;
                    player.seekTo(targetSec);
                }
                kick();
                return true;
            });
        }

        settings.onChange((k) => {
            if (k === 'setupServer') syncSetupServer();
            if (k === 'parkedOnly') player.setDrivingState(parked.moving(), settings.get('parkedOnly') !== false);
            if (k === 'videoQuality' || k === 'maxBitrate' || k === 'audioBitrate') {
                player.applyQualityChange();
            }
            kick();
        });

        ui.onVisible((name, on) => {
            if (name === 'MAIN' && !on) {
                if (player.item && !player.audioOnly && player.state === 'playing') {
                    player.pause();
                }
            }
            if (name === 'MAIN' && on) kick();
        });

        loadHome();

        /* ---------------- Aspect-Accurate Artwork (Zero Squishing!) ---------------- */
        function drawPoster(cv, item, x, y, w, h, r, fitMode) {
            const rad = r != null ? r : 8;
            const info = art.getInfo(item, 'Primary', 360, 360);
            if (info) {
                const ia = info.w / Math.max(1, info.h);
                const ba = w / Math.max(1, h);
                const mode = fitMode || 'cover';
                let bw, bh;
                if (mode === 'contain') {
                    if (ba > ia) { bh = h; bw = h * ia; } else { bw = w; bh = w / ia; }
                } else {
                    if (ba > ia) { bw = w; bh = w / ia; } else { bh = h; bw = h * ia; }
                }
                const bx = x + (w - bw) / 2;
                const by = y + (h - bh) / 2;
                cv.roundRect(x, y, w, h, rad, '#0c0f16');
                cv.clip(x, y, w, h);
                cv.picture(info.id, bx, by, bw, bh, 0);
                cv.noclip();
                cv.strokeRoundRect(x, y, w, h, rad, 1, withAlpha('#ffffff', 0.12));
                return;
            }
            // Minimal flat monogram tile while artwork loads
            const base = itemAccent(item);
            cv.roundRect(x, y, w, h, rad, withAlpha(base, 0.18));
            cv.strokeRoundRect(x, y, w, h, rad, 1, withAlpha(base, 0.32));
            const initials = String((item && item.Name) || 'MF').split(/\s+/).slice(0, 2).map((w0) => w0.charAt(0)).join('').toUpperCase();
            cv.text(initials, x + w / 2, y + h * 0.58, Math.min(32, Math.round(Math.min(w, h) * 0.34)), withAlpha('#ffffff', 0.8), { align: 'center', font: 'bold' });
        }

        function drawMiniPlayerBar(cv, y) {
            const p = player.snapshot();
            if (!p.item || p.state === 'idle') return;
            const h = 56;
            const r = 10;
            cv.roundRect(24, y, 1552, h, r, SURFACE);
            cv.strokeRoundRect(24, y, 1552, h, r, 1, BORDER_STRONG);

            drawPoster(cv, p.item, 34, y + 7, 42, 42, 6, 'cover');

            const dotCol = p.state === 'playing' ? GREEN : p.state === 'paused' ? AMBER : ACCENT;
            cv.circle(92, y + 24, 4.5, dotCol);
            const title = clipText(cv, p.item.Name + '  ·  ' + itemSubtitle(p.item), 19, 910, { font: 'bold' });
            cv.text(title, 106, y + 30, 19, TEXT, { font: 'bold' });
            cv.text(fmtTime(p.positionSec) + ' / ' + fmtTime(p.durationSec), 1154, y + 30, 18, DIM, { align: 'right', font: 'num' });

            // Ultra-clean 3px flat progress hairline
            const frac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            cv.roundRect(88, y + h - 8, 1066, 3, 1.5, withAlpha('#ffffff', 0.12));
            if (frac > 0) cv.roundRect(88, y + h - 8, Math.max(6, 1066 * frac), 3, 1.5, ACCENT);

            if (cv.own) {
                uiIconButton(cv, 1172, y + 10, 68, 36, p.state === 'playing' ? 'pause' : 'play', () => player.togglePause(), { key: 'miniPlay', primary: true });
                uiButton(cv, 1250, y + 10, 122, 36, 'Open', () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, { key: 'miniOpen' });
                uiIconButton(cv, 1382, y + 10, 62, 36, 'stop', () => player.stop(), { key: 'miniStop', color: RED });
                const kbpsMini = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
                uiButton(cv, 1454, y + 10, 108, 36, kbpsMini + 'k', () => ctx.sheet(qualitySheet(player.isVideoItem(p.item))), { key: 'miniQual' });
            }
            if (cv.own) {
                cv.target(24, y, 1136, h, () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, 'miniBarTap', r);
            }
        }

        /* ---------------- Tab 0: Home ---------------- */
        function drawHome(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const mainH = 468 + ex - bottomPad;

            // Left column: Continue Watching & Next Up
            surfacePanel(cv, 24, 44, 1032, mainH, 'Continue Watching & Next Up', 12);
            if (state.loading) {
                cv.text('Loading your Jellyfin library...', 540, 250, 22, DIM, { align: 'center', font: 'bold' });
            } else if (!cfg.isAuthenticated()) {
                cv.text('Connect Your Jellyfin Server', 540, 206, 28, TEXT, { align: 'center', font: 'bold' });
                cv.text('Sign in with Phone QR, Quick Connect, or username & password', 540, 242, 19, DIM, { align: 'center' });
                if (cv.own) {
                    uiButton(cv, 420, 274, 240, 46, 'Connect Server', () => openConnectSheet(), { key: 'homeConnect', primary: true });
                }
            } else if (state.error && !state.resume.length && !state.latest.length) {
                cv.text(clipText(cv, state.error, 20, 940), 540, 224, 20, AMBER, { align: 'center' });
                if (cv.own) {
                    uiButton(cv, 420, 266, 240, 44, 'Server Settings', () => openConnectSheet(), { key: 'homeConnect', primary: true });
                }
            } else {
                const upItems = state.resume.concat(state.nextUp.filter((n) => !state.resume.some((r) => r.Id === n.Id))).slice(0, 4);
                const hero = upItems[0] || state.latest[0];
                if (hero) {
                    const hx = 44, hy = 92, hw = 992, hh = 172;
                    surfaceCard(cv, hx, hy, hw, hh, 10);

                    const heroInfo = art.getInfo(hero, 'Primary', 360, 360);
                    const heroAsp = expectedAspect(hero, heroInfo);
                    let pw, ph;
                    if (heroAsp >= 1.25) {
                        ph = 144;
                        pw = 256;
                    } else if (heroAsp >= 0.85) {
                        ph = 144;
                        pw = 144;
                    } else {
                        ph = 148;
                        pw = 100;
                    }
                    drawPoster(cv, hero, hx + 14, hy + Math.round((hh - ph) / 2), pw, ph, 8, 'cover');

                    const tx = hx + pw + 32;
                    const textMaxW = hw - pw - 246;
                    cv.text(clipText(cv, hero.Name, 28, textMaxW, { font: 'bold' }), tx, hy + 46, 28, TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(hero), 18, textMaxW), tx, hy + 75, 18, ACCENT);
                    if (hero.Overview) {
                        cv.text(clipText(cv, hero.Overview, 16, textMaxW), tx, hy + 104, 16, DIM);
                    }
                    const pf = progressFrac(hero, cfg);
                    if (pf > 0) {
                        const pbW = Math.min(360, textMaxW - 110);
                        cv.roundRect(tx, hy + 130, pbW, 5, 2.5, withAlpha('#ffffff', 0.14));
                        cv.roundRect(tx, hy + 130, Math.max(6, pbW * pf), 5, 2.5, ACCENT);
                        cv.text(Math.round(pf * 100) + '% watched', tx + pbW + 14, hy + 137, 14, DIM);
                    }
                    if (cv.own) {
                        uiButton(cv, hx + hw - 194, hy + 32, 174, 44, pf > 0 ? 'Resume' : 'Play Now', () => {
                            startPlayItem(hero, { queue: upItems, index: 0, resume: pf > 0 });
                        }, { key: 'heroPlay', primary: true });
                        uiButton(cv, hx + hw - 194, hy + 90, 174, 42, 'Details', () => {
                            openItemDetail(hero, upItems);
                        }, { key: 'heroDetails' });
                    }
                }

                // Bottom row: 3 sleek flat cards with aspect-matched artwork
                const strip = (upItems.length > 1 ? upItems.slice(1) : []).concat(state.latest)
                    .filter((x, i, a) => x && (!hero || x.Id !== hero.Id) && a.findIndex((y) => y && y.Id === x.Id) === i)
                    .slice(0, 3);
                const cw = 318, cy = 278, ch = Math.max(152, 44 + mainH - cy - 16);
                strip.forEach((it, idx) => {
                    const cx = 44 + idx * (cw + 19);
                    surfaceCard(cv, cx, cy, cw, ch, 10);

                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const p2 = progressFrac(it, cfg);

                    if (asp >= 1.2) {
                        const th = Math.min(106, Math.max(76, ch - 76));
                        const tw = cw - 20;
                        drawPoster(cv, it, cx + 10, cy + 10, tw, th, 7, 'cover');
                        if (p2 > 0) {
                            cv.roundRect(cx + 16, cy + 10 + th - 9, tw - 12, 4, 2, withAlpha('#000000', 0.6));
                            cv.roundRect(cx + 16, cy + 10 + th - 9, Math.max(6, (tw - 12) * p2), 4, 2, ACCENT);
                        }
                        const ty = cy + 10 + th + 24;
                        cv.text(clipText(cv, it.Name, 18, cw - 26, { font: 'bold' }), cx + 14, ty, 18, TEXT, { font: 'bold' });
                        cv.text(clipText(cv, itemSubtitle(it), 15, cw - 26), cx + 14, ty + 23, 15, DIM);
                    } else {
                        const ph = Math.min(126, ch - 24);
                        const pw = asp >= 0.85 ? ph : Math.round(ph * 0.68);
                        drawPoster(cv, it, cx + 12, cy + Math.round((ch - ph) / 2), pw, ph, 7, 'cover');
                        const tx = cx + pw + 22;
                        const tw = cw - pw - 34;
                        cv.text(clipText(cv, it.Name, 18, tw, { font: 'bold' }), tx, cy + 38, 18, TEXT, { font: 'bold' });
                        cv.text(clipText(cv, itemSubtitle(it), 15, tw), tx, cy + 65, 15, DIM);
                        cv.text(itemBadge(it), tx, cy + 92, 13, ACCENT, { font: 'bold' });
                        if (p2 > 0) {
                            cv.roundRect(tx, cy + ch - 20, tw, 4, 2, withAlpha('#ffffff', 0.14));
                            cv.roundRect(tx, cy + ch - 20, Math.max(6, tw * p2), 4, 2, ACCENT);
                        }
                    }

                    if (cv.own) {
                        cv.target(cx, cy, cw, ch, () => openItemDetail(it, strip), 'homeCard:' + it.Id, 10);
                    }
                });
            }

            // Right column: Libraries Dock
            surfacePanel(cv, 1076, 44, 500, mainH, 'Libraries', 12);
            if (cv.own && cfg.isAuthenticated()) {
                uiButton(cv, 1456, 54, 102, 34, 'Refresh', () => loadHome(), { key: 'homeRefresh', busy: state.loading });
            }
            const views = state.views.slice(0, 5);
            if (!views.length) {
                cv.text(cfg.isAuthenticated() ? 'No libraries found' : 'Sign in to view libraries', 1326, 200, 18, DIM, { align: 'center' });
            } else {
                const rowGap = Math.min(60, Math.floor((mainH - 128) / Math.max(1, views.length)));
                const rowH = Math.min(50, rowGap - 10);
                views.forEach((v, i) => {
                    const ry = 94 + i * rowGap;
                    const ct = String(v.CollectionType || '').toLowerCase();
                    const acc = ct === 'music' ? GREEN : ct === 'tvshows' ? ACCENT_PURPLE : ct === 'movies' ? ACCENT : '#64748b';
                    surfaceCard(cv, 1096, ry, 460, rowH, 8);
                    cv.roundRect(1108, ry + Math.round((rowH - 20) / 2), 4, 20, 2, acc);
                    cv.text(clipText(cv, v.Name, 20, 310, { font: 'bold' }), 1126, ry + Math.round(rowH / 2) + 7, 20, TEXT, { font: 'bold' });
                    const kindLbl = ct === 'tvshows' ? 'SHOWS' : ct === 'movies' ? 'MOVIES' : ct === 'music' ? 'MUSIC' : String(v.CollectionType || 'FOLDER').toUpperCase();
                    cv.text(kindLbl, 1538, ry + Math.round(rowH / 2) + 5, 13, DIM, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        cv.target(1096, ry, 460, rowH, () => {
                            state.libStack = [{ title: 'Libraries', kind: 'views', items: state.views }];
                            openLibraryNode(v);
                        }, 'homeLib:' + v.Id, 8);
                    }
                });
            }

            // Bottom status footer in Libraries dock
            const infoY = 44 + mainH - 54;
            cv.fillRect(1096, infoY - 8, 460, 1, BORDER);
            const srvLbl = cfg.isAuthenticated() ? ((cfg.data.serverName || 'Jellyfin') + ' · ' + (cfg.data.username || '')) : 'Not connected';
            cv.text(clipText(cv, srvLbl, 15, 460, { font: 'bold' }), 1098, infoY + 12, 15, cfg.isAuthenticated() ? GREEN : AMBER, { font: 'bold' });
            const drvTxt = parked.moving() ? ('Driving (' + Math.round(parked.speed() || 0) + ' km/h) · Audio mode') : 'Parked · Full video ready';
            cv.text(drvTxt, 1098, infoY + 35, 14, parked.moving() ? AMBER : DIM);

            if (hasMini) drawMiniPlayerBar(cv, 44 + mainH + 10);
        }

        /* ---------------- Tab 1: Library ---------------- */
        function drawLibrary(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const panelH = 468 + ex - bottomPad;
            const node = currentLibNode();
            const crumb = state.libStack.map((n) => n.title).join('  /  ') || 'Libraries';
            surfacePanel(cv, 24, 44, 1552, panelH, clipText(cv, crumb, 21, 860, { font: 'bold' }), 12);

            if (cv.own) {
                let bx = 1556;
                const sorts = [['SortName', 'A-Z'], ['DateCreated', 'Newest'], ['CommunityRating', 'Rating']];
                const curS = sorts.find((s) => s[0] === state.libSort) || sorts[0];
                bx -= 136;
                uiButton(cv, bx, 54, 136, 36, 'Sort: ' + curS[1], () => {
                    const nextIdx = (sorts.findIndex((s) => s[0] === state.libSort) + 1) % sorts.length;
                    state.libSort = sorts[nextIdx][0];
                    if (state.libStack.length > 1) {
                        const top = state.libStack.pop();
                        if (top && top.item) openLibraryNode(top.item);
                    }
                }, { key: 'libSort' });

                const playAllEligible = (node.kind === 'MusicAlbum' || node.kind === 'Season' || node.kind === 'Playlist') && node.items && node.items.length;
                if (playAllEligible) {
                    bx -= 142;
                    uiButton(cv, bx, 54, 132, 36, 'Play All', () => {
                        startPlayItem(node.items[0], { queue: node.items, index: 0, startSec: 0 });
                    }, { key: 'libPlayAll', primary: true });
                }

                if (state.libStack.length > 1) {
                    bx -= 118;
                    uiButton(cv, bx, 54, 108, 36, '< Back', () => libGoBack(), { key: 'libBack' });
                }
            }

            const items = node.items || [];
            const listY = 100;
            const listH = panelH - 66;

            if (!cfg.isAuthenticated()) {
                cv.text('Connect to your Jellyfin server to browse your library', 800, listY + listH / 2 - 20, 21, DIM, { align: 'center' });
                if (cv.own) uiButton(cv, 690, listY + listH / 2 + 6, 220, 44, 'Connect Server', () => openConnectSheet(), { key: 'libGoConn', primary: true });
            } else if (state.loading) {
                cv.text('Loading items...', 800, listY + listH / 2, 22, DIM, { align: 'center', font: 'bold' });
            } else if (!items.length) {
                cv.text('No items in this folder', 800, listY + listH / 2, 21, DIM, { align: 'center' });
            } else {
                const cols = 2, cw = 742, ch = 104, gapX = 22, gapY = 12;
                const totalRows = Math.ceil(items.length / cols);
                const totalH = totalRows * (ch + gapY) - gapY;
                state.libScroll = G.clamp(state.libScroll, 0, Math.max(0, totalH - listH));

                cv.clip(36, listY, 1528, listH);
                items.forEach((it, idx) => {
                    const col = idx % cols;
                    const row = Math.floor(idx / cols);
                    const x = 44 + col * (cw + gapX);
                    const y = listY + row * (ch + gapY) - state.libScroll;
                    if (y + ch < listY || y > listY + listH) return;

                    surfaceCard(cv, x, y, cw, ch, 10);

                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const ph = 82;
                    const pw = asp >= 1.25 ? 146 : asp >= 0.85 ? 82 : 58;
                    drawPoster(cv, it, x + 11, y + 11, pw, ph, 7, 'cover');

                    const tx = x + pw + 24;
                    const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                    const textW = cw - pw - (playable ? 134 : 42);
                    const prefix = (it.Type === 'Audio' || it.Type === 'Episode') && it.IndexNumber != null ? (it.IndexNumber + '. ') : '';
                    cv.text(clipText(cv, prefix + (it.Name || 'Untitled'), 20, textW, { font: 'bold' }), tx, y + 38, 20, TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 15, textW), tx, y + 65, 15, DIM);

                    const pf = progressFrac(it, cfg);
                    if (pf > 0) {
                        cv.roundRect(tx, y + 81, Math.min(260, textW), 4, 2, withAlpha('#ffffff', 0.14));
                        cv.roundRect(tx, y + 81, Math.max(6, Math.min(260, textW) * pf), 4, 2, ACCENT);
                    } else if (it.UserData && it.UserData.Played) {
                        cv.text('WATCHED', tx, y + 88, 13, GREEN, { font: 'bold' });
                    }

                    if (cv.own) {
                        if (playable) {
                            uiButton(cv, x + cw - 96, y + 32, 82, 40, 'Play', () => {
                                startPlayItem(it, { queue: items, index: idx, resume: pf > 0 });
                            }, { key: 'play:' + it.Id, primary: true });
                            cv.target(x, y, cw - 106, ch, () => openItemDetail(it, items), 'item:' + it.Id, 10);
                        } else {
                            cv.target(x, y, cw, ch, () => openLibraryNode(it), 'dir:' + it.Id, 10);
                        }
                    }
                });
                cv.noclip();

                if (totalH > listH) {
                    const bh = Math.max(36, listH * (listH / totalH));
                    const by = listY + (listH - bh) * (state.libScroll / Math.max(1, totalH - listH));
                    cv.roundRect(1560, by, 5, bh, 2.5, withAlpha('#ffffff', 0.28));
                    cv.scroll = { y: listY, bar: { x: 1560, y: by, w: 5, h: bh } };
                }
            }

            if (hasMini) drawMiniPlayerBar(cv, 44 + panelH + 10);
        }

        /* ---------------- Tab 2: Search ---------------- */
        function drawSearch(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const panelH = 468 + ex - bottomPad;

            surfacePanel(cv, 24, 44, 1552, panelH, 'Search Jellyfin', 12);

            const sx = 44, sy = 92, sw = 1226, sh = 48;
            cv.roundRect(sx, sy, sw, sh, 10, SURFACE_2);
            cv.strokeRoundRect(sx, sy, sw, sh, 10, 1.2, state.searchQuery ? ACCENT : BORDER_STRONG);
            cv.text(state.searchQuery || 'Tap here to search movies, shows, episodes, music...', sx + 20, sy + 31, 20, state.searchQuery ? TEXT : DIM);
            if (cv.own) {
                const openKb = () => {
                    ctx.sheet(keyboardSheet({
                        title: 'Search Jellyfin',
                        initial: state.searchQuery,
                        placeholder: 'Title, artist, genre...',
                        doneLabel: 'Search',
                        onDone: (val) => runSearch(val),
                    }));
                };
                cv.target(sx, sy, sw, sh, openKb, 'searchInput', 10);
                uiButton(cv, sx + sw + 14, sy + 2, 136, sh - 4, 'Keyboard', openKb, { key: 'searchKb', primary: true });
                uiButton(cv, sx + sw + 160, sy + 2, 114, sh - 4, 'Clear', () => {
                    state.searchQuery = '';
                    state.searchResults = [];
                    kick();
                }, { key: 'searchClear' });
            }

            const resY = 158;
            const resH = panelH - 124;
            if (state.searchLoading) {
                cv.text('Searching...', 800, resY + 120, 22, DIM, { align: 'center', font: 'bold' });
            } else if (!state.searchQuery) {
                const rec = cfg.data.recentSearches || [];
                if (rec.length) {
                    cv.text('Recent Searches', 44, resY + 24, 18, DIM, { font: 'bold' });
                    let rx = 44, ry = resY + 42;
                    rec.forEach((term, i) => {
                        const rw = Math.max(124, cv.textWidth(term, 18, { font: 'bold' }) + 44);
                        if (rx + rw > 1540) { rx = 44; ry += 50; }
                        if (cv.own) {
                            uiButton(cv, rx, ry, rw, 38, term, () => runSearch(term), { key: 'recS:' + i });
                        }
                        rx += rw + 12;
                    });
                } else {
                    cv.text('Tap the search bar above to find movies, shows, or songs', 800, resY + 110, 20, DIM, { align: 'center' });
                }
            } else if (!state.searchResults.length) {
                cv.text('No results for "' + state.searchQuery + '"', 800, resY + 120, 21, DIM, { align: 'center' });
            } else {
                const rowH = 70, gap = 10;
                const totalH = state.searchResults.length * (rowH + gap) - gap;
                state.searchScroll = G.clamp(state.searchScroll, 0, Math.max(0, totalH - resH));
                cv.clip(36, resY, 1528, resH);
                state.searchResults.forEach((it, idx) => {
                    const y = resY + idx * (rowH + gap) - state.searchScroll;
                    if (y + rowH < resY || y > resY + resH) return;
                    surfaceCard(cv, 44, y, 1500, rowH, 10);

                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const ph = 52;
                    const pw = asp >= 1.25 ? 92 : asp >= 0.85 ? 52 : 36;
                    drawPoster(cv, it, 54, y + 9, pw, ph, 6, 'cover');

                    const tx = 54 + pw + 18;
                    cv.text(clipText(cv, it.Name, 20, 900, { font: 'bold' }), tx, y + 31, 20, TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 15, 900), tx, y + 55, 15, DIM);
                    cv.text(itemBadge(it), 1372, y + 42, 14, DIM, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                        if (playable) {
                            const pf = progressFrac(it, cfg);
                            uiButton(cv, 1400, y + 16, 126, 38, pf > 0 ? 'Resume' : 'Play', () => {
                                startPlayItem(it, { queue: state.searchResults, index: idx, resume: pf > 0 });
                            }, { key: 'splay:' + it.Id, primary: true });
                            cv.target(44, y, 1344, rowH, () => openItemDetail(it, state.searchResults), 'sitem:' + it.Id, 10);
                        } else {
                            cv.target(44, y, 1500, rowH, () => openLibraryNode(it), 'sdir:' + it.Id, 10);
                        }
                    }
                });
                cv.noclip();
                if (totalH > resH) {
                    const bh = Math.max(36, resH * (resH / totalH));
                    const by = resY + (resH - bh) * (state.searchScroll / Math.max(1, totalH - resH));
                    cv.roundRect(1560, by, 5, bh, 2.5, withAlpha('#ffffff', 0.28));
                    cv.scroll = { y: resY, bar: { x: 1560, y: by, w: 5, h: bh } };
                }
            }

            if (hasMini) drawMiniPlayerBar(cv, 44 + panelH + 10);
        }

        function videoScaleMode() {
            const m = settings.get('videoScale');
            return (m === 'fill' || m === 'zoom') ? m : 'fit';
        }

        function cycleVideoScale() {
            const cur = videoScaleMode();
            const next = cur === 'fit' ? 'zoom' : cur === 'zoom' ? 'fill' : 'fit';
            settings.set('videoScale', next, 'user');
            state.osdAt = Date.now();
            kick();
        }

        function drawScaledVideo(cv, slotId, vx, vy, vw, vh, radius, videoW, videoH, mode) {
            if (mode === 'fit') {
                cv.video(slotId, vx, vy, vw, vh, radius);
                return;
            }
            const va = (videoW > 0 && videoH > 0) ? (videoW / videoH) : (16 / 9);
            const sa = vw / Math.max(1, vh);
            let bw, bh;
            if (sa > va) {
                const fitW = vh * va;
                bw = mode === 'fill' ? vw : (fitW + (vw - fitW) * 0.55);
                bh = bw / va;
            } else {
                const fitH = vw / va;
                bh = mode === 'fill' ? vh : (fitH + (vh - fitH) * 0.55);
                bw = bh * va;
            }
            const bx = vx + (vw - bw) / 2;
            const by = vy + (vh - bh) / 2;
            cv.clip(vx, vy, vw, vh);
            cv.video(slotId, bx, by, bw, bh, 0);
            cv.noclip();
        }

        /* ---------------- Tab 3: Player ---------------- */
        function drawPlayer(cv) {
            const p = player.snapshot();
            const fullH = 468 + ex;

            if (!p.item || p.state === 'idle') {
                state.fullscreen = false;
                surfacePanel(cv, 24, 44, 1552, fullH, 'Now Playing', 12);
                cv.text('Nothing playing right now', 800, 215, 28, TEXT, { align: 'center', font: 'bold' });
                cv.text('Pick a movie, episode, or album from Home or Library', 800, 252, 19, DIM, { align: 'center' });
                if (cv.own) {
                    uiButton(cv, 594, 294, 194, 46, 'Browse Home', () => { page = 0; kick(); }, { key: 'plGoHome', primary: true });
                    uiButton(cv, 812, 294, 194, 46, 'Open Library', () => { page = 1; kick(); }, { key: 'plGoLib' });
                }
                return;
            }

            const isVideoView = !p.audioOnly && player.isVideoItem(p.item);
            if (!isVideoView || state.showQueue) state.fullscreen = false;

            if (isVideoView && !state.showQueue) {
                const isFs = !!state.fullscreen;
                const hideLeft = isFs && settings.get('hideLeftBar') !== false;
                const scaleMode = videoScaleMode();
                if (p.state === 'playing' && p.hasVideoFrame && state.osdVisible && Date.now() - state.osdAt > 5000) {
                    state.osdVisible = false;
                }

                const vx = isFs ? 0 : 24;
                const vy = isFs ? 0 : 44;
                const vw = isFs ? 1600 : 1552;
                const vh = isFs ? (520 + ex) : fullH;
                const rad = isFs ? 0 : 12;

                const fsSurf = isFs ? (hideLeft ? (cv.fullSurface || cv.surface) : cv.surface) : null;
                if (isFs && fsSurf) {
                    cv.xf(1, 0, 0);
                    cv.fillRect(fsSurf.x, fsSurf.y, fsSurf.w, fsSurf.h, '#000000');
                    if (p.videoBound && p.hasVideoFrame) {
                        drawScaledVideo(cv, VIDEO_SLOT_ID, fsSurf.x, fsSurf.y, fsSurf.w, fsSurf.h, 0, p.videoW, p.videoH, scaleMode);
                    }
                    cv.xf();
                } else {
                    cv.roundRect(vx, vy, vw, vh, rad, '#000000');
                    if (p.videoBound && p.hasVideoFrame) {
                        drawScaledVideo(cv, VIDEO_SLOT_ID, vx, vy, vw, vh, rad, p.videoW, p.videoH, scaleMode);
                    }
                    if (!isFs) cv.strokeRoundRect(vx, vy, vw, vh, rad, 1, BORDER);
                }

                if (!(p.videoBound && p.hasVideoFrame)) {
                    cv.roundRect(vx, vy, vw, vh, rad, '#090b0f');
                    if (!isFs) cv.strokeRoundRect(vx, vy, vw, vh, rad, 1, BORDER);
                    cv.text(clipText(cv, p.item.Name, 36, 1200, { font: 'bold' }), vx + vw / 2, vy + vh * 0.38, 36, TEXT, { align: 'center', font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(p.item), 20, 1100), vx + vw / 2, vy + vh * 0.38 + 36, 20, ACCENT, { align: 'center' });
                    const statusLine = p.state === 'error' ? ('Playback error: ' + p.errorMsg)
                        : p.errorMsg ? p.errorMsg
                        : p.state === 'loading' ? (p.positionSec > 1 ? ('Seeking to ' + fmtTime(p.positionSec) + '...') : 'Buffering video & audio...')
                        : 'Decoding video stream...';
                    cv.text(clipText(cv, statusLine, 18, 1200), vx + vw / 2, vy + vh * 0.56, 18, p.state === 'error' ? RED : DIM, { align: 'center', font: 'bold' });
                }

                // Minimal flat translucent cinema OSD
                if (state.osdVisible || p.state !== 'playing' || !p.hasVideoFrame) {
                    const padX = isFs ? 24 : 14;
                    const topY = isFs ? 14 : (vy + 12);
                    cv.roundRect(vx + padX, topY, vw - padX * 2, 52, 10, withAlpha(BG, 0.84));
                    cv.strokeRoundRect(vx + padX, topY, vw - padX * 2, 52, 10, 1, BORDER_STRONG);
                    cv.text(clipText(cv, p.item.Name, 21, isFs ? 600 : 720, { font: 'bold' }), vx + padX + 20, topY + 33, 21, TEXT, { font: 'bold' });
                    const scaleLbl = scaleMode === 'fill' ? 'FILL' : scaleMode === 'zoom' ? 'ZOOM' : 'FIT';
                    const vq = settings.get('videoQuality') || '720p';
                    const aKbps = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
                    const vidTag = (p.videoW && p.videoH) ? (vq + ' (' + p.videoW + 'x' + p.videoH + ')') : vq;
                    const metaParts = [vidTag];
                    if (p.fps) metaParts.push(p.fps + ' fps');
                    metaParts.push(scaleLbl);
                    metaParts.push(aKbps + 'k ' + String(p.audioBackend || 'audio').toUpperCase());
                    if (p.subtitleStreamIndex != null) metaParts.push('CC');
                    const metaRight = p.errorMsg ? clipText(cv, p.errorMsg, 16, 560) : metaParts.join(' · ');
                    const rightEdge = isFs && cv.own ? (vx + vw - padX - 216) : (vx + vw - padX - 20);
                    cv.text(metaRight, rightEdge, topY + 32, 15, p.errorMsg ? AMBER : DIM, { align: 'right', font: 'num' });
                    if (isFs && cv.own) {
                        uiButton(cv, vx + vw - padX - 202, topY + 8, 136, 36, hideLeft ? 'Left Bar: Off' : 'Left Bar: On', () => {
                            settings.set('hideLeftBar', !hideLeft, 'user');
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsLeftBar', color: hideLeft ? GREEN : null });
                        uiIconButton(cv, vx + vw - padX - 56, topY + 8, 46, 36, 'exitfull', () => {
                            state.fullscreen = false;
                            state.osdVisible = true;
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsExitTop', color: AMBER });
                    }

                    const oy = vy + vh - 120;
                    cv.roundRect(vx + padX, oy, vw - padX * 2, 108, 12, withAlpha(BG, 0.88));
                    cv.strokeRoundRect(vx + padX, oy, vw - padX * 2, 108, 12, 1, BORDER_STRONG);
                    drawTransportControls(cv, p, vx + padX + 20, oy + 12, vw - padX * 2 - 40);
                }
                return;
            }

            /* ---- Clean Audio / Driving Mode / Queue Stage ---- */
            const leftW = state.showQueue ? 920 : 1016;
            const titleText = p.drivingLocked ? 'Audio Driving Mode (Video Paused)'
                : p.audioOnly && player.isVideoItem(p.item) ? 'Now Playing · Audio Only'
                : 'Now Playing';
            surfacePanel(cv, 24, 44, leftW, fullH, titleText, 12);
            const hdrKbps = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
            const hdrAud = String(p.audioBackend || 'bmw').toUpperCase();
            const hdrVq = player.isVideoItem(p.item) ? ((settings.get('videoQuality') || '720p') + ' · ') : '';
            cv.text(hdrVq + hdrKbps + ' kbps MP3 · ' + hdrAud, 24 + leftW - 22, 76, 15, DIM, { align: 'right', font: 'num' });

            if (p.drivingLocked) {
                surfaceCard(cv, 46, 90, leftW - 44, 38, 8, AMBER);
                cv.text('VEHICLE MOVING (' + Math.round(parked.speed() || 0) + ' km/h) — Video paused, audio continues', 64, 114, 17, AMBER, { font: 'bold' });
            }

            const topOff = p.drivingLocked ? 142 : 96;
            const artH = Math.min(212, fullH - topOff - 122);
            const pInfo = art.getInfo(p.item, 'Primary', 360, 360);
            const pAsp = expectedAspect(p.item, pInfo);
            const artW = pAsp >= 1.3 ? Math.min(300, Math.round(artH * 1.55)) : artH;
            drawPoster(cv, p.item, 48, topOff, artW, artH, 10, 'cover');

            const infoX = 48 + artW + 28;
            const infoW = leftW - (infoX - 24) - 24;
            cv.text(clipText(cv, p.item.Name, 30, infoW, { font: 'bold' }), infoX, topOff + 38, 30, TEXT, { font: 'bold' });
            cv.text(clipText(cv, itemSubtitle(p.item), 20, infoW), infoX, topOff + 72, 20, ACCENT);
            if (p.errorMsg) {
                cv.text(clipText(cv, p.errorMsg, 16, infoW), infoX, topOff + 102, 16, RED);
            } else {
                const kbps = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
                const sub2 = 'BMW AUDIO · ' + kbps + ' KBPS · TRACK ' + (p.queueIndex + 1) + ' OF ' + Math.max(1, p.queue.length);
                cv.text(sub2, infoX, topOff + 102, 14, DIM, { font: 'bold' });
            }

            // Minimal flat spectrum bars
            const visY = topOff + 124;
            const visH = Math.max(44, artH - 124);
            const bars = 28;
            const bw = Math.floor((infoW - (bars - 1) * 6) / bars);
            const nowT = Date.now() / 160;
            for (let i = 0; i < bars; i++) {
                const amp = p.state === 'playing'
                    ? (0.14 + 0.86 * Math.abs(Math.sin(nowT * (0.7 + (i % 5) * 0.14) + i * 0.65)))
                    : 0.10;
                const bh = Math.max(4, visH * amp);
                const col = p.state === 'playing' ? withAlpha(ACCENT, 0.85) : withAlpha('#ffffff', 0.16);
                cv.roundRect(infoX + i * (bw + 6), visY + visH - bh, bw, bh, 2, col);
            }

            drawTransportControls(cv, p, 46, 44 + fullH - 114, leftW - 44);

            // Right panel: Up Next Queue
            const qx = 24 + leftW + 18;
            const qw = 1552 - leftW - 18;
            surfacePanel(cv, qx, 44, qw, fullH, 'Up Next (' + p.queue.length + ')', 12);
            const qList = p.queue.slice(0, 7);
            qList.forEach((qi, idx) => {
                const ry = 94 + idx * 54;
                if (ry + 44 > 44 + fullH - 12) return;
                const active = idx === p.queueIndex;
                surfaceCard(cv, qx + 16, ry, qw - 32, 44, 8, active ? ACCENT : null);
                cv.text(String(idx + 1), qx + 32, ry + 29, 16, active ? ACCENT : DIM, { font: 'num' });
                cv.text(clipText(cv, qi.Name, 17, qw - 138, { font: active ? 'bold' : 'label' }), qx + 58, ry + 29, 17, active ? TEXT : DIM, { font: active ? 'bold' : 'label' });
                cv.text(fmtDuration(qi.RunTimeTicks), qx + qw - 28, ry + 29, 15, DIM, { align: 'right', font: 'num' });
                if (cv.own) {
                    cv.target(qx + 16, ry, qw - 32, 44, () => {
                        const resumeItem = player.isVideoItem(qi) && progressFrac(qi, cfg) > 0;
                        startPlayItem(qi, { queue: p.queue, index: idx, resume: resumeItem, audioOnly: player.userAudioOnly });
                    }, 'qitem:' + idx, 8);
                }
            });
        }

        function drawTransportControls(cv, p, x, y, w) {
            const barX = x + 88, barW = w - 176, barY = y + 12;
            const liveFrac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            const frac = state.scrubFrac !== null ? state.scrubFrac : liveFrac;
            const shownSec = state.scrubFrac !== null ? Math.round(state.scrubFrac * p.durationSec) : p.positionSec;
            state.seekBarRect = p.durationSec > 0 ? { x: barX, y: barY - 18, w: barW, h: 44 } : null;

            cv.text(fmtTime(shownSec), x, y + 20, 18, state.scrubFrac !== null ? ACCENT : TEXT, { font: 'num' });
            cv.text(fmtTime(p.durationSec), x + w, y + 20, 18, DIM, { align: 'right', font: 'num' });
            // Ultra-clean 6px flat seek bar + flat circular thumb
            cv.roundRect(barX, barY, barW, 6, 3, withAlpha('#ffffff', 0.18));
            cv.roundRect(barX, barY, Math.max(6, barW * frac), 6, 3, state.scrubFrac !== null ? ACCENT : '#ffffff');
            cv.circle(barX + barW * frac, barY + 3, state.scrubFrac !== null ? 11 : 7.5, '#ffffff');

            if (cv.own && p.durationSec > 0) {
                const segs = 5, sw = barW / segs;
                for (let s = 0; s < segs; s++) {
                    const targetSec = Math.round(((s + 0.5) / segs) * p.durationSec);
                    cv.target(barX + s * sw, barY - 12, sw, 32, () => {
                        state.osdAt = Date.now();
                        player.seekTo(targetSec);
                    }, 'seek:' + s, 4);
                }
            }

            const by = y + 42, bh = 42;
            const isVid = player.isVideoItem(p.item);
            const inVideoStage = isVid && !p.audioOnly && !state.showQueue;
            const curVq = settings.get('videoQuality') || '720p';
            const curKbps = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
            if (cv.own) {
                const btns = [
                    { k: 'trPrev', icon: 'prev', w: 54, run: () => { state.osdAt = Date.now(); player.prev(); } },
                    { k: 'trRw', lbl: '-15s', w: 66, run: () => { state.osdAt = Date.now(); player.seekBy(-15); } },
                    { k: 'trPlay', icon: p.state === 'playing' ? 'pause' : 'play', w: 76, primary: true, run: () => { state.osdAt = Date.now(); player.togglePause(); } },
                    { k: 'trFw', lbl: '+30s', w: 66, run: () => { state.osdAt = Date.now(); player.seekBy(30); } },
                    { k: 'trNext', icon: 'next', w: 54, run: () => { state.osdAt = Date.now(); player.next(); } },
                ];
                if (isVid) {
                    const hasSubs = p.subtitleStreamIndex != null;
                    btns.push({
                        k: 'trTracks',
                        lbl: hasSubs ? 'CC · On' : 'Audio / CC',
                        w: 108,
                        color: hasSubs ? ACCENT : null,
                        run: () => {
                            state.osdAt = Date.now();
                            ctx.sheet(tracksSheet());
                            kick();
                        },
                    });
                }
                btns.push({
                    k: 'trQual',
                    lbl: (isVid && !p.audioOnly) ? curVq : (curKbps + 'k'),
                    w: 78,
                    run: () => {
                        state.osdAt = Date.now();
                        ctx.sheet(qualitySheet(isVid));
                        kick();
                    },
                });
                if (inVideoStage) {
                    const sm = videoScaleMode();
                    const scaleLbl = sm === 'fill' ? 'Fill' : sm === 'zoom' ? 'Zoom' : 'Fit';
                    btns.push({ k: 'trScale', lbl: scaleLbl, w: 68, color: sm !== 'fit' ? GREEN : null, run: () => cycleVideoScale() });
                    btns.push({
                        k: 'trFull',
                        icon: state.fullscreen ? 'exitfull' : 'fullscreen',
                        w: 54,
                        color: state.fullscreen ? AMBER : ACCENT,
                        run: () => {
                            state.fullscreen = !state.fullscreen;
                            state.osdVisible = true;
                            state.osdAt = Date.now();
                            kick();
                        },
                    });
                }
                if (isVid) {
                    btns.push({
                        k: 'trAudio',
                        lbl: p.audioOnly ? (p.drivingLocked ? 'Driving' : 'Video') : 'Audio',
                        w: 80,
                        color: p.audioOnly ? AMBER : ACCENT_PURPLE,
                        busy: p.drivingLocked,
                        run: () => { state.osdAt = Date.now(); player.toggleAudioOnly(); },
                    });
                    btns.push({
                        k: 'trQueue',
                        lbl: state.showQueue ? 'Stage' : 'Queue',
                        w: 76,
                        run: () => { state.showQueue = !state.showQueue; if (state.showQueue) state.fullscreen = false; kick(); },
                    });
                }
                btns.push({
                    k: 'trStop',
                    icon: 'stop',
                    w: 54,
                    color: RED,
                    run: () => {
                        state.fullscreen = false;
                        player.stop();
                        if (page === 3) page = state.returnPage != null ? state.returnPage : 1;
                        kick();
                    },
                });

                const gap = 8;
                const totalW = btns.reduce((a, b) => a + b.w, 0) + (btns.length - 1) * gap;
                let bx = x + Math.max(0, (w - totalW) / 2);
                btns.forEach((b) => {
                    if (b.icon) {
                        uiIconButton(cv, bx, by, b.w, bh, b.icon, b.run, { key: b.k, primary: b.primary, color: b.color, busy: b.busy });
                    } else {
                        uiButton(cv, bx, by, b.w, bh, b.lbl, b.run, { key: b.k, primary: b.primary, color: b.color, busy: b.busy });
                    }
                    bx += b.w + gap;
                });
            }
        }

        /* ---------------- Main 60 fps Render Loop ---------------- */
        loopHandle = ctx.loop('MAIN', 10, () => {
            const parkedOnly = settings.get('parkedOnly') !== false;
            player.setDrivingState(parked.moving(), parkedOnly);

            const t = ctx.theme();
            const isCinemaFs = !!(page === 3 && state.fullscreen && player.item && player.state !== 'idle' && !player.audioOnly && player.isVideoItem(player.item) && !state.showQueue);
            const cv = ctx.canvas(1600, 520).clear(isCinemaFs ? '#000000' : BG);
            ex = G.pageBottom(cv) - G.BOTTOM;

            state.seekBarRect = null;
            const badges = [];
            if (cfg.isAuthenticated()) badges.push({ text: 'LIVE', color: GREEN });
            else badges.push({ text: 'OFFLINE', color: RED });

            if (player.drivingLocked) badges.push({ text: 'AUDIO ONLY', color: AMBER });
            else if (player.state === 'playing') badges.push({ text: 'PLAYING', color: ACCENT });

            if (isCinemaFs) {
                cv.fullscreen = true;
                cv.hideLeftBar = settings.get('hideLeftBar') !== false;
            } else {
                G.frame(cv, t, PAGES, page, badges);
            }

            if (page === 0) drawHome(cv);
            else if (page === 1) drawLibrary(cv);
            else if (page === 2) drawSearch(cv);
            else drawPlayer(cv);

            dirty = false;
            return ui.image('MAIN_GFX', cv);
        });
    },
});
