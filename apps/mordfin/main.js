'use strict';
/**
 * main.js - Mordfin: Jellyfin media client for BMW MGU (iDrive 7 & 8).
 *
 * iOS Liquid Glass UI built on idrive7-apps kit runtime (mgu-render/1 60 fps GPU + software fallback):
 *   - Home:    Continue Watching, Next Up, Libraries dock, Floating Liquid Glass Mini-Player
 *   - Library: Full drill-down (Libraries -> Movies / Series -> Seasons -> Episodes / Albums -> Tracks)
 *   - Search:  Liquid Glass on-screen keyboard (English + Hebrew) + live Jellyfin search
 *   - Player:  True edge-to-edge Full Screen hardware video (Fit/Zoom/Fill), auto-hiding glass OSD,
 *              pixel-exact touch scrub bar, Audio / Driving Mode, auto-return to source list on finish
 *   - Connect: Phone QR Web Setup (port 8097), Jellyfin Quick Connect, manual keyboard sign-in
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { cardSheet } = require('./kit/sheet');
const qr = require('./kit/qr');
const parkedMod = require('./kit/parked');

const { MordfinConfig, normalizeServerUrl } = require('./config');
const { MguUplink } = require('./uplink');
const { JellyfinClient, ticksToSec, fmtTime, fmtDuration } = require('./jellyfin');
const { ArtCache } = require('./art');
const { SetupServer } = require('./setup_server');
const { MordfinPlayer, VIDEO_SLOT_ID } = require('./player');
const { keyboardSheet } = require('./keyboard');

const PAGES = ['Home', 'Library', 'Search', 'Player', 'Connect'];

// Liquid Glass palette
const JF_CYAN = '#1fc8ff';
const JF_BLUE = '#0a84ff';
const JF_PURPLE = '#bf5af2';
const GREEN = '#30d158';
const AMBER = '#ff9f0a';
const RED = '#ff453a';
const GLASS_TEXT = '#f5f8ff';
const GLASS_DIM = '#9aa9c4';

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
    if (!it) return '#1c3e68';
    if (it.Type === 'Audio' || it.Type === 'MusicAlbum') return '#1c7c5c';
    if (it.Type === 'Series' || it.Type === 'Season' || it.Type === 'Episode') return '#63338e';
    return '#155492';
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

/* ---------------- iOS Liquid Glass Drawing Primitives ---------------- */

function drawGlassBackdrop(cv, h, tint) {
    const H = Math.max(520, h || 520);
    // Deep obsidian-to-midnight ambient backdrop
    cv.gradientRect(0, 0, 1600, H, [
        [0, '#04070f'],
        [0.45, '#091224'],
        [1, '#040710'],
    ]);
    // Soft ambient translucent liquid light washes
    cv.card(-80, -40, 820, 320, 160, [
        [0, withAlpha(tint || JF_CYAN, 0.14)],
        [0.6, withAlpha(tint || JF_BLUE, 0.05)],
        [1, withAlpha('#000000', 0)],
    ]);
    cv.card(940, H - 280, 740, 340, 170, [
        [0, withAlpha(JF_PURPLE, 0.12)],
        [0.6, withAlpha(JF_BLUE, 0.04)],
        [1, withAlpha('#000000', 0)],
    ]);
}

function glassPanel(cv, x, y, w, h, title, r) {
    const rad = r != null ? r : 22;
    // Soft outer depth shadow
    cv.roundRect(x, y + 5, w, h, rad, withAlpha('#000000', 0.42));
    // Frosted translucent liquid-glass body
    cv.card(x, y, w, h, rad, [
        [0, withAlpha('#ffffff', 0.115)],
        [0.09, withAlpha('#e8f2ff', 0.065)],
        [0.55, withAlpha('#0f1a30', 0.72)],
        [1, withAlpha('#070d1b', 0.84)],
    ]);
    // Top specular glass sheen
    cv.roundRect(x + rad, y + 1, Math.max(10, w - rad * 2), 2, 1, withAlpha('#ffffff', 0.34));
    // Luminous hairline rim
    cv.strokeRoundRect(x, y, w, h, rad, 1.25, withAlpha('#ffffff', 0.21));
    if (title) {
        cv.text(title, x + 24, y + 34, 22, GLASS_TEXT, { font: 'bold' });
    }
}

function glassCard(cv, x, y, w, h, r, tint) {
    const rad = r != null ? r : 18;
    const topTint = tint ? withAlpha(tint, 0.26) : withAlpha('#ffffff', 0.12);
    const midTint = tint ? withAlpha(tint, 0.10) : withAlpha('#ffffff', 0.05);
    cv.roundRect(x, y + 3, w, h, rad, withAlpha('#000000', 0.32));
    cv.card(x, y, w, h, rad, [
        [0, topTint],
        [0.22, midTint],
        [1, withAlpha('#080f1e', 0.76)],
    ]);
    cv.roundRect(x + rad, y + 1, Math.max(8, w - rad * 2), 1.5, 1, withAlpha('#ffffff', 0.30));
    cv.strokeRoundRect(x, y, w, h, rad, 1.15, tint ? withAlpha(tint, 0.45) : withAlpha('#ffffff', 0.20));
}

function glassButton(cv, x, y, w, h, label, onClick, opts) {
    opts = opts || {};
    const r = Math.min(Math.floor(h / 2), 22);
    const col = opts.color || JF_CYAN;
    const dim = !!opts.busy;
    if (opts.primary) {
        cv.roundRect(x, y + 2, w, h, r, withAlpha('#000000', 0.35));
        cv.card(x, y, w, h, r, [
            [0, withAlpha(col, dim ? 0.45 : 0.92)],
            [0.5, withAlpha(JF_BLUE, dim ? 0.35 : 0.80)],
            [1, withAlpha('#005ea8', dim ? 0.35 : 0.86)],
        ]);
        cv.roundRect(x + r, y + 1.5, Math.max(6, w - r * 2), 2, 1, withAlpha('#ffffff', 0.62));
        cv.strokeRoundRect(x, y, w, h, r, 1.3, withAlpha('#ffffff', 0.55));
    } else if (opts.color) {
        cv.card(x, y, w, h, r, [
            [0, withAlpha(col, dim ? 0.12 : 0.30)],
            [1, withAlpha(col, dim ? 0.06 : 0.13)],
        ]);
        cv.roundRect(x + r, y + 1, Math.max(6, w - r * 2), 1.5, 1, withAlpha('#ffffff', 0.32));
        cv.strokeRoundRect(x, y, w, h, r, 1.2, withAlpha(col, dim ? 0.32 : 0.72));
    } else {
        cv.card(x, y, w, h, r, [
            [0, withAlpha('#ffffff', dim ? 0.07 : 0.16)],
            [1, withAlpha('#ffffff', dim ? 0.03 : 0.06)],
        ]);
        cv.roundRect(x + r, y + 1, Math.max(6, w - r * 2), 1.5, 1, withAlpha('#ffffff', 0.32));
        cv.strokeRoundRect(x, y, w, h, r, 1.15, withAlpha('#ffffff', 0.25));
    }
    const fontSize = h >= 44 ? 19 : 17;
    cv.text(clipText(cv, label, fontSize, w - 18, { font: 'bold' }), x + w / 2, y + h / 2 + Math.round(fontSize * 0.34), fontSize, dim ? withAlpha('#ffffff', 0.55) : '#ffffff', { align: 'center', font: 'bold' });
    if (cv.own && onClick && !dim) {
        cv.target(x, y, w, h, onClick, opts.key || ('btn:' + label), r);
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

        let page = 0; // 0 Home, 1 Library, 2 Search, 3 Player, 4 Connect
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

            // Connect / Auth state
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
                    color: JF_CYAN,
                    primary: true,
                    run: () => { startPlayItem(item, { queue, index: qIdx, resume: true }); return 'close'; },
                });
            }
            actions.push({
                label: resSec > 15 ? 'Start Over' : 'Play Now',
                color: resSec > 15 ? null : JF_CYAN,
                primary: resSec <= 15,
                run: () => { startPlayItem(item, { queue, index: qIdx, startSec: 0 }); return 'close'; },
            });
            if (isVideo) {
                actions.push({
                    label: 'Audio Only',
                    color: JF_PURPLE,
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
                color: JF_CYAN,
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
                const max = Math.max(0, Math.ceil(items.length / 2) * 118 - (360 + ex));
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

        // Initial load (jump to Connect if not yet signed in)
        if (!cfg.isAuthenticated()) page = 4;
        loadHome();

        /* ---------------- Aspect-Accurate Artwork (Zero Squishing!) ---------------- */
        function drawPoster(cv, item, x, y, w, h, r, fitMode) {
            const rad = r != null ? r : 12;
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
                cv.roundRect(x, y, w, h, rad, '#070b14');
                cv.clip(x, y, w, h);
                cv.picture(info.id, bx, by, bw, bh, 0);
                cv.noclip();
                cv.strokeRoundRect(x, y, w, h, rad, 1.25, withAlpha('#ffffff', 0.28));
                return;
            }
            // Frosted fallback tile while artwork loads
            const base = itemAccent(item);
            cv.card(x, y, w, h, rad, [[0, withAlpha(base, 0.72)], [1, '#080d18']]);
            cv.strokeRoundRect(x, y, w, h, rad, 1.2, withAlpha('#ffffff', 0.22));
            const initials = String((item && item.Name) || 'MF').split(/\s+/).slice(0, 2).map((w0) => w0.charAt(0)).join('').toUpperCase();
            cv.text(initials, x + w / 2, y + h * 0.58, Math.min(36, Math.round(Math.min(w, h) * 0.34)), withAlpha('#ffffff', 0.85), { align: 'center', font: 'bold' });
        }

        function drawMiniPlayerBar(cv, y) {
            const p = player.snapshot();
            if (!p.item || p.state === 'idle') return;
            const h = 56;
            const r = 20;
            cv.roundRect(24, y + 3, 1552, h, r, withAlpha('#000000', 0.42));
            cv.card(24, y, 1552, h, r, [
                [0, withAlpha('#ffffff', 0.14)],
                [0.25, withAlpha('#11203a', 0.86)],
                [1, withAlpha('#081020', 0.94)],
            ]);
            cv.roundRect(44, y + 1, 1512, 1.5, 1, withAlpha('#ffffff', 0.36));
            cv.strokeRoundRect(24, y, 1552, h, r, 1.25, withAlpha(JF_CYAN, 0.55));

            // Mini artwork thumbnail (aspect-matched)
            drawPoster(cv, p.item, 36, y + 7, 42, 42, 10, 'cover');

            const dotCol = p.state === 'playing' ? GREEN : p.state === 'paused' ? AMBER : JF_CYAN;
            cv.circle(94, y + 25, 5, dotCol);
            const title = clipText(cv, p.item.Name + '  ·  ' + itemSubtitle(p.item), 20, 910, { font: 'bold' });
            cv.text(title, 108, y + 31, 20, GLASS_TEXT, { font: 'bold' });
            cv.text(fmtTime(p.positionSec) + ' / ' + fmtTime(p.durationSec), 1152, y + 31, 19, GLASS_DIM, { align: 'right', font: 'num' });

            // Sleek progress bar inside bottom edge
            const frac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            cv.roundRect(90, y + h - 8, 1062, 4, 2, withAlpha('#ffffff', 0.15));
            if (frac > 0) cv.roundRect(90, y + h - 8, Math.max(8, 1062 * frac), 4, 2, JF_CYAN);

            if (cv.own) {
                glassButton(cv, 1172, y + 10, 128, 36, p.state === 'playing' ? 'Pause' : 'Play', () => player.togglePause(), { key: 'miniPlay', primary: p.state === 'playing', color: JF_CYAN });
                glassButton(cv, 1310, y + 10, 124, 36, 'Open', () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, { key: 'miniOpen' });
                glassButton(cv, 1444, y + 10, 118, 36, 'Stop', () => player.stop(), { key: 'miniStop', color: RED });
            }
            if (cv.own) {
                cv.target(24, y, 1136, h, () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, 'miniBarTap', r);
            }
        }

        /* ---------------- Tab 0: Home (iOS Liquid Glass) ---------------- */
        function drawHome(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const mainH = 468 + ex - bottomPad;

            // Left column: Continue Watching & Next Up (w = 1032)
            glassPanel(cv, 24, 44, 1032, mainH, 'Continue Watching & Next Up', 22);
            if (state.loading) {
                cv.text('Loading your Jellyfin library...', 540, 250, 24, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (!cfg.isAuthenticated()) {
                cv.text('Connect Your Jellyfin Server', 540, 210, 30, GLASS_TEXT, { align: 'center', font: 'bold' });
                cv.text('Sign in with Phone QR, Quick Connect, or username & password', 540, 248, 20, GLASS_DIM, { align: 'center' });
                if (cv.own) {
                    glassButton(cv, 420, 278, 240, 48, 'Connect Server', () => { page = 4; kick(); }, { key: 'homeConnect', primary: true, color: JF_CYAN });
                }
            } else if (state.error && !state.resume.length && !state.latest.length) {
                cv.text(clipText(cv, state.error, 21, 940), 540, 224, 21, AMBER, { align: 'center' });
                if (cv.own) {
                    glassButton(cv, 420, 266, 240, 46, 'Open Connect', () => { page = 4; kick(); }, { key: 'homeConnect', primary: true, color: JF_CYAN });
                }
            } else {
                const upItems = state.resume.concat(state.nextUp.filter((n) => !state.resume.some((r) => r.Id === n.Id))).slice(0, 4);
                const hero = upItems[0] || state.latest[0];
                if (hero) {
                    // Featured Liquid Glass Hero Card with aspect-matched artwork!
                    const hx = 44, hy = 94, hw = 992, hh = 172;
                    glassCard(cv, hx, hy, hw, hh, 20, itemAccent(hero));

                    const heroInfo = art.getInfo(hero, 'Primary', 360, 360);
                    const heroAsp = expectedAspect(hero, heroInfo);
                    let pw, ph;
                    if (heroAsp >= 1.25) {
                        // Landscape 16:9 TV episode thumbnail -> wide frame, zero squish!
                        ph = 144;
                        pw = 256;
                    } else if (heroAsp >= 0.85) {
                        // Square music cover
                        ph = 144;
                        pw = 144;
                    } else {
                        // Portrait movie/series poster
                        ph = 148;
                        pw = 100;
                    }
                    drawPoster(cv, hero, hx + 14, hy + Math.round((hh - ph) / 2), pw, ph, 14, 'cover');

                    const tx = hx + pw + 34;
                    const textMaxW = hw - pw - 248;
                    cv.text(clipText(cv, hero.Name, 29, textMaxW, { font: 'bold' }), tx, hy + 46, 29, GLASS_TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(hero), 19, textMaxW), tx, hy + 76, 19, JF_CYAN);
                    if (hero.Overview) {
                        cv.text(clipText(cv, hero.Overview, 17, textMaxW), tx, hy + 106, 17, GLASS_DIM);
                    }
                    const pf = progressFrac(hero, cfg);
                    if (pf > 0) {
                        const pbW = Math.min(360, textMaxW - 110);
                        cv.roundRect(tx, hy + 128, pbW, 7, 3.5, withAlpha('#ffffff', 0.16));
                        cv.roundRect(tx, hy + 128, Math.max(8, pbW * pf), 7, 3.5, JF_CYAN);
                        cv.text(Math.round(pf * 100) + '% watched', tx + pbW + 14, hy + 137, 15, GLASS_DIM);
                    }
                    if (cv.own) {
                        glassButton(cv, hx + hw - 196, hy + 30, 176, 46, pf > 0 ? 'Resume' : 'Play Now', () => {
                            startPlayItem(hero, { queue: upItems, index: 0, resume: pf > 0 });
                        }, { key: 'heroPlay', primary: true, color: JF_CYAN });
                        glassButton(cv, hx + hw - 196, hy + 90, 176, 44, 'Details', () => {
                            openItemDetail(hero, upItems);
                        }, { key: 'heroDetails' });
                    }
                }

                // Bottom row: 3 Liquid Glass Cards with aspect-matched thumbnails (zero squishing!)
                const strip = (upItems.length > 1 ? upItems.slice(1) : []).concat(state.latest)
                    .filter((x, i, a) => x && (!hero || x.Id !== hero.Id) && a.findIndex((y) => y && y.Id === x.Id) === i)
                    .slice(0, 3);
                const cw = 318, cy = 280, ch = Math.max(152, 44 + mainH - cy - 16);
                strip.forEach((it, idx) => {
                    const cx = 44 + idx * (cw + 19);
                    glassCard(cv, cx, cy, cw, ch, 18);

                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const p2 = progressFrac(it, cfg);

                    if (asp >= 1.2) {
                        // Apple TV style top widescreen thumbnail (zero squishing!)
                        const th = Math.min(106, Math.max(76, ch - 76));
                        const tw = cw - 20;
                        drawPoster(cv, it, cx + 10, cy + 10, tw, th, 12, 'cover');
                        // Subtle progress pill right on bottom of thumbnail
                        if (p2 > 0) {
                            cv.roundRect(cx + 18, cy + 10 + th - 10, tw - 16, 5, 2.5, withAlpha('#000000', 0.55));
                            cv.roundRect(cx + 18, cy + 10 + th - 10, Math.max(8, (tw - 16) * p2), 5, 2.5, JF_CYAN);
                        }
                        const ty = cy + 10 + th + 24;
                        cv.text(clipText(cv, it.Name, 19, cw - 28, { font: 'bold' }), cx + 14, ty, 19, GLASS_TEXT, { font: 'bold' });
                        cv.text(clipText(cv, itemSubtitle(it), 15, cw - 28), cx + 14, ty + 24, 15, GLASS_DIM);
                    } else {
                        // Portrait/square side-by-side glass card
                        const ph = Math.min(126, ch - 24);
                        const pw = asp >= 0.85 ? ph : Math.round(ph * 0.68);
                        drawPoster(cv, it, cx + 12, cy + Math.round((ch - ph) / 2), pw, ph, 12, 'cover');
                        const tx = cx + pw + 24;
                        const tw = cw - pw - 36;
                        cv.text(clipText(cv, it.Name, 19, tw, { font: 'bold' }), tx, cy + 40, 19, GLASS_TEXT, { font: 'bold' });
                        cv.text(clipText(cv, itemSubtitle(it), 15, tw), tx, cy + 68, 15, GLASS_DIM);
                        cv.text(itemBadge(it), tx, cy + 96, 14, JF_CYAN, { font: 'bold' });
                        if (p2 > 0) {
                            cv.roundRect(tx, cy + ch - 22, tw, 5, 2.5, withAlpha('#ffffff', 0.16));
                            cv.roundRect(tx, cy + ch - 22, Math.max(8, tw * p2), 5, 2.5, JF_CYAN);
                        }
                    }

                    if (cv.own) {
                        cv.target(cx, cy, cw, ch, () => openItemDetail(it, strip), 'homeCard:' + it.Id, 18);
                    }
                });
            }

            // Right column: Frosted Libraries Dock (x = 1076, w = 500)
            glassPanel(cv, 1076, 44, 500, mainH, 'Libraries', 22);
            if (cv.own && cfg.isAuthenticated()) {
                glassButton(cv, 1456, 54, 102, 34, 'Refresh', () => loadHome(), { key: 'homeRefresh', busy: state.loading });
            }
            const views = state.views.slice(0, 5);
            if (!views.length) {
                cv.text(cfg.isAuthenticated() ? 'No libraries found' : 'Sign in to view libraries', 1326, 200, 19, GLASS_DIM, { align: 'center' });
            } else {
                const rowGap = Math.min(62, Math.floor((mainH - 130) / Math.max(1, views.length)));
                const rowH = Math.min(52, rowGap - 10);
                views.forEach((v, i) => {
                    const ry = 98 + i * rowGap;
                    const ct = String(v.CollectionType || '').toLowerCase();
                    const acc = ct === 'music' ? GREEN : ct === 'tvshows' ? JF_PURPLE : ct === 'movies' ? JF_CYAN : JF_BLUE;
                    glassCard(cv, 1096, ry, 460, rowH, 16);
                    // Glowing pill dot indicator
                    cv.roundRect(1110, ry + Math.round((rowH - 22) / 2), 6, 22, 3, acc);
                    cv.text(clipText(cv, v.Name, 21, 310, { font: 'bold' }), 1130, ry + Math.round(rowH / 2) + 7, 21, GLASS_TEXT, { font: 'bold' });
                    const kindLbl = ct === 'tvshows' ? 'SHOWS' : ct === 'movies' ? 'MOVIES' : ct === 'music' ? 'MUSIC' : String(v.CollectionType || 'FOLDER').toUpperCase();
                    cv.text(kindLbl, 1538, ry + Math.round(rowH / 2) + 6, 14, acc, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        cv.target(1096, ry, 460, rowH, () => {
                            state.libStack = [{ title: 'Libraries', kind: 'views', items: state.views }];
                            openLibraryNode(v);
                        }, 'homeLib:' + v.Id, 16);
                    }
                });
            }

            // Bottom status pill in Libraries dock
            const infoY = 44 + mainH - 54;
            const srvLbl = cfg.isAuthenticated() ? ((cfg.data.serverName || 'Jellyfin') + ' · ' + (cfg.data.username || '')) : 'Not connected';
            cv.text(clipText(cv, srvLbl, 16, 460, { font: 'bold' }), 1098, infoY + 12, 16, cfg.isAuthenticated() ? GREEN : AMBER, { font: 'bold' });
            const drvTxt = parked.moving() ? ('Driving (' + Math.round(parked.speed() || 0) + ' km/h) · Audio mode') : 'Parked · Full video ready';
            cv.text(drvTxt, 1098, infoY + 36, 15, parked.moving() ? AMBER : GLASS_DIM);

            if (hasMini) drawMiniPlayerBar(cv, 44 + mainH + 10);
        }

        /* ---------------- Tab 1: Library (iOS Liquid Glass) ---------------- */
        function drawLibrary(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const panelH = 468 + ex - bottomPad;
            const node = currentLibNode();
            const crumb = state.libStack.map((n) => n.title).join('  /  ') || 'Libraries';
            glassPanel(cv, 24, 44, 1552, panelH, clipText(cv, crumb, 23, 860, { font: 'bold' }), 22);

            // Top right Liquid Glass toolbar
            if (cv.own) {
                let bx = 1556;
                const sorts = [['SortName', 'A-Z'], ['DateCreated', 'Newest'], ['CommunityRating', 'Rating']];
                const curS = sorts.find((s) => s[0] === state.libSort) || sorts[0];
                bx -= 136;
                glassButton(cv, bx, 54, 136, 36, 'Sort: ' + curS[1], () => {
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
                    glassButton(cv, bx, 54, 132, 36, 'Play All', () => {
                        startPlayItem(node.items[0], { queue: node.items, index: 0, startSec: 0 });
                    }, { key: 'libPlayAll', primary: true, color: JF_CYAN });
                }

                if (state.libStack.length > 1) {
                    bx -= 118;
                    glassButton(cv, bx, 54, 108, 36, '< Back', () => libGoBack(), { key: 'libBack' });
                }
            }

            const items = node.items || [];
            const listY = 102;
            const listH = panelH - 68;

            if (!cfg.isAuthenticated()) {
                cv.text('Connect to your Jellyfin server to browse your library', 800, listY + listH / 2 - 20, 22, GLASS_DIM, { align: 'center' });
                if (cv.own) glassButton(cv, 690, listY + listH / 2 + 6, 220, 44, 'Open Connect', () => { page = 4; kick(); }, { key: 'libGoConn', primary: true, color: JF_CYAN });
            } else if (state.loading) {
                cv.text('Loading items...', 800, listY + listH / 2, 24, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (!items.length) {
                cv.text('No items in this folder', 800, listY + listH / 2, 22, GLASS_DIM, { align: 'center' });
            } else {
                const cols = 2, cw = 742, ch = 106, gapX = 22, gapY = 12;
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

                    glassCard(cv, x, y, cw, ch, 16);

                    // Aspect-accurate thumbnail slot (16:9 for Episodes, 1:1 for Music, 2:3 for Movies/Series)
                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const ph = 84;
                    const pw = asp >= 1.25 ? 148 : asp >= 0.85 ? 84 : 60;
                    drawPoster(cv, it, x + 11, y + 11, pw, ph, 11, 'cover');

                    const tx = x + pw + 26;
                    const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                    const textW = cw - pw - (playable ? 136 : 44);
                    const prefix = (it.Type === 'Audio' || it.Type === 'Episode') && it.IndexNumber != null ? (it.IndexNumber + '. ') : '';
                    cv.text(clipText(cv, prefix + (it.Name || 'Untitled'), 21, textW, { font: 'bold' }), tx, y + 39, 21, GLASS_TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 16, textW), tx, y + 67, 16, GLASS_DIM);

                    const pf = progressFrac(it, cfg);
                    if (pf > 0) {
                        cv.roundRect(tx, y + 83, Math.min(260, textW), 5, 2.5, withAlpha('#ffffff', 0.16));
                        cv.roundRect(tx, y + 83, Math.max(8, Math.min(260, textW) * pf), 5, 2.5, JF_CYAN);
                    } else if (it.UserData && it.UserData.Played) {
                        cv.text('WATCHED', tx, y + 90, 14, GREEN, { font: 'bold' });
                    }

                    if (cv.own) {
                        if (playable) {
                            glassButton(cv, x + cw - 98, y + 32, 84, 42, 'Play', () => {
                                startPlayItem(it, { queue: items, index: idx, resume: pf > 0 });
                            }, { key: 'play:' + it.Id, primary: true, color: JF_CYAN });
                            cv.target(x, y, cw - 108, ch, () => openItemDetail(it, items), 'item:' + it.Id, 16);
                        } else {
                            cv.target(x, y, cw, ch, () => openLibraryNode(it), 'dir:' + it.Id, 16);
                        }
                    }
                });
                cv.noclip();

                if (totalH > listH) {
                    const bh = Math.max(36, listH * (listH / totalH));
                    const by = listY + (listH - bh) * (state.libScroll / Math.max(1, totalH - listH));
                    cv.roundRect(1560, by, 6, bh, 3, withAlpha('#ffffff', 0.35));
                    cv.scroll = { y: listY, bar: { x: 1560, y: by, w: 6, h: bh } };
                }
            }

            if (hasMini) drawMiniPlayerBar(cv, 44 + panelH + 10);
        }

        /* ---------------- Tab 2: Search (iOS Liquid Glass) ---------------- */
        function drawSearch(cv) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 66 : 0;
            const panelH = 468 + ex - bottomPad;

            glassPanel(cv, 24, 44, 1552, panelH, 'Search Jellyfin', 22);

            // Frosted capsule search bar
            const sx = 44, sy = 94, sw = 1226, sh = 50;
            cv.card(sx, sy, sw, sh, 25, [
                [0, withAlpha('#ffffff', 0.13)],
                [1, withAlpha('#091122', 0.84)],
            ]);
            cv.roundRect(sx + 25, sy + 1, sw - 50, 1.5, 1, withAlpha('#ffffff', 0.32));
            cv.strokeRoundRect(sx, sy, sw, sh, 25, 1.4, withAlpha(JF_CYAN, 0.72));
            cv.text(state.searchQuery || 'Tap here to search movies, shows, episodes, music...', sx + 24, sy + 33, 21, state.searchQuery ? GLASS_TEXT : GLASS_DIM);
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
                cv.target(sx, sy, sw, sh, openKb, 'searchInput', 25);
                glassButton(cv, sx + sw + 14, sy + 2, 136, sh - 4, 'Keyboard', openKb, { key: 'searchKb', primary: true, color: JF_CYAN });
                glassButton(cv, sx + sw + 160, sy + 2, 114, sh - 4, 'Clear', () => {
                    state.searchQuery = '';
                    state.searchResults = [];
                    kick();
                }, { key: 'searchClear' });
            }

            const resY = 160;
            const resH = panelH - 126;
            if (state.searchLoading) {
                cv.text('Searching...', 800, resY + 120, 24, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (!state.searchQuery) {
                const rec = cfg.data.recentSearches || [];
                if (rec.length) {
                    cv.text('Recent Searches', 44, resY + 26, 20, GLASS_DIM, { font: 'bold' });
                    let rx = 44, ry = resY + 46;
                    rec.forEach((term, i) => {
                        const rw = Math.max(130, cv.textWidth(term, 19, { font: 'bold' }) + 48);
                        if (rx + rw > 1540) { rx = 44; ry += 54; }
                        if (cv.own) {
                            glassButton(cv, rx, ry, rw, 42, term, () => runSearch(term), { key: 'recS:' + i });
                        }
                        rx += rw + 14;
                    });
                } else {
                    cv.text('Tap the search bar above to find movies, shows, or songs', 800, resY + 110, 21, GLASS_DIM, { align: 'center' });
                }
            } else if (!state.searchResults.length) {
                cv.text('No results for "' + state.searchQuery + '"', 800, resY + 120, 22, GLASS_DIM, { align: 'center' });
            } else {
                const rowH = 72, gap = 10;
                const totalH = state.searchResults.length * (rowH + gap) - gap;
                state.searchScroll = G.clamp(state.searchScroll, 0, Math.max(0, totalH - resH));
                cv.clip(36, resY, 1528, resH);
                state.searchResults.forEach((it, idx) => {
                    const y = resY + idx * (rowH + gap) - state.searchScroll;
                    if (y + rowH < resY || y > resY + resH) return;
                    glassCard(cv, 44, y, 1500, rowH, 16);

                    const info = art.getInfo(it, 'Primary', 360, 360);
                    const asp = expectedAspect(it, info);
                    const ph = 54;
                    const pw = asp >= 1.25 ? 96 : asp >= 0.85 ? 54 : 38;
                    drawPoster(cv, it, 54, y + 9, pw, ph, 9, 'cover');

                    const tx = 54 + pw + 18;
                    cv.text(clipText(cv, it.Name, 21, 900, { font: 'bold' }), tx, y + 32, 21, GLASS_TEXT, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 16, 900), tx, y + 57, 16, GLASS_DIM);
                    cv.text(itemBadge(it), 1372, y + 43, 15, JF_CYAN, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                        if (playable) {
                            glassButton(cv, 1400, y + 16, 128, 40, 'Play', () => startPlayItem(it, { queue: state.searchResults, index: idx }), { key: 'splay:' + it.Id, primary: true, color: JF_CYAN });
                            cv.target(44, y, 1344, rowH, () => openItemDetail(it, state.searchResults), 'sitem:' + it.Id, 16);
                        } else {
                            cv.target(44, y, 1500, rowH, () => openLibraryNode(it), 'sdir:' + it.Id, 16);
                        }
                    }
                });
                cv.noclip();
                if (totalH > resH) {
                    const bh = Math.max(36, resH * (resH / totalH));
                    const by = resY + (resH - bh) * (state.searchScroll / Math.max(1, totalH - resH));
                    cv.roundRect(1560, by, 6, bh, 3, withAlpha('#ffffff', 0.35));
                    cv.scroll = { y: resY, bar: { x: 1560, y: by, w: 6, h: bh } };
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

        /* ---------------- Tab 3: Player (Liquid Glass Video OSD & Audio Stage) ---------------- */
        function drawPlayer(cv) {
            const p = player.snapshot();
            const fullH = 468 + ex;

            if (!p.item || p.state === 'idle') {
                state.fullscreen = false;
                glassPanel(cv, 24, 44, 1552, fullH, 'Now Playing', 22);
                cv.text('Nothing playing right now', 800, 215, 30, GLASS_TEXT, { align: 'center', font: 'bold' });
                cv.text('Pick a movie, episode, or album from Home or Library', 800, 255, 20, GLASS_DIM, { align: 'center' });
                if (cv.own) {
                    glassButton(cv, 594, 296, 194, 48, 'Browse Home', () => { page = 0; kick(); }, { key: 'plGoHome', primary: true, color: JF_CYAN });
                    glassButton(cv, 812, 296, 194, 48, 'Open Library', () => { page = 1; kick(); }, { key: 'plGoLib' });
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
                const rad = isFs ? 0 : 20;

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
                    if (!isFs) cv.strokeRoundRect(vx, vy, vw, vh, rad, 1.25, withAlpha('#ffffff', 0.2));
                }

                if (!(p.videoBound && p.hasVideoFrame)) {
                    const glow = itemAccent(p.item);
                    cv.card(vx, vy, vw, vh, rad, [[0, withAlpha(glow, 0.35)], [0.55, '#070b15'], [1, '#020409']]);
                    if (!isFs) cv.strokeRoundRect(vx, vy, vw, vh, rad, 1.25, withAlpha('#ffffff', 0.22));
                    cv.text(clipText(cv, p.item.Name, 38, 1200, { font: 'bold' }), vx + vw / 2, vy + vh * 0.38, 38, '#ffffff', { align: 'center', font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(p.item), 21, 1100), vx + vw / 2, vy + vh * 0.38 + 38, 21, JF_CYAN, { align: 'center' });
                    const statusLine = p.state === 'error' ? ('Playback error: ' + p.errorMsg)
                        : p.errorMsg ? p.errorMsg
                        : p.state === 'loading' ? (p.positionSec > 1 ? ('Seeking to ' + fmtTime(p.positionSec) + '...') : 'Buffering video & audio from Jellyfin...')
                        : 'Decoding video stream...';
                    cv.text(clipText(cv, statusLine, 19, 1200), vx + vw / 2, vy + vh * 0.56, 19, p.state === 'error' ? RED : AMBER, { align: 'center', font: 'bold' });
                }

                // Floating Liquid Glass OSD overlay
                if (state.osdVisible || p.state !== 'playing' || !p.hasVideoFrame) {
                    const padX = isFs ? 28 : 16;
                    const topY = isFs ? 14 : (vy + 12);
                    // Floating glass top pill bar
                    cv.card(vx + padX, topY, vw - padX * 2, 54, 20, [
                        [0, withAlpha('#ffffff', 0.14)],
                        [0.3, withAlpha('#0b1322', 0.78)],
                        [1, withAlpha('#050912', 0.86)],
                    ]);
                    cv.roundRect(vx + padX + 20, topY + 1, vw - padX * 2 - 40, 1.5, 1, withAlpha('#ffffff', 0.32));
                    cv.strokeRoundRect(vx + padX, topY, vw - padX * 2, 54, 20, 1.15, withAlpha('#ffffff', 0.24));
                    cv.text(clipText(cv, p.item.Name, 23, isFs ? 700 : 840, { font: 'bold' }), vx + padX + 22, topY + 34, 23, '#ffffff', { font: 'bold' });
                    const scaleLbl = scaleMode === 'fill' ? 'FILL' : scaleMode === 'zoom' ? 'ZOOM' : 'FIT';
                    const metaRight = p.errorMsg
                        ? clipText(cv, p.errorMsg, 17, 460)
                        : ((p.fps ? (p.fps + ' fps · ') : '') + scaleLbl + ' · Audio: ' + p.audioBackend);
                    const rightEdge = isFs && cv.own ? (vx + vw - padX - 308) : (vx + vw - padX - 22);
                    cv.text(metaRight, rightEdge, topY + 33, 17, p.errorMsg ? AMBER : JF_CYAN, { align: 'right', font: 'num' });
                    if (isFs && cv.own) {
                        glassButton(cv, vx + vw - padX - 294, topY + 9, 144, 36, hideLeft ? 'Left Bar: Off' : 'Left Bar: On', () => {
                            settings.set('hideLeftBar', !hideLeft, 'user');
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsLeftBar', color: hideLeft ? GREEN : null });
                        glassButton(cv, vx + vw - padX - 140, topY + 9, 130, 36, 'Exit Full', () => {
                            state.fullscreen = false;
                            state.osdVisible = true;
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsExitTop', color: AMBER });
                    }

                    // Floating Liquid Glass bottom transport dock
                    const oy = vy + vh - 126;
                    cv.card(vx + padX, oy, vw - padX * 2, 114, 24, [
                        [0, withAlpha('#ffffff', 0.14)],
                        [0.25, withAlpha('#0a1222', 0.84)],
                        [1, withAlpha('#050912', 0.92)],
                    ]);
                    cv.roundRect(vx + padX + 24, oy + 1, vw - padX * 2 - 48, 1.5, 1, withAlpha('#ffffff', 0.34));
                    cv.strokeRoundRect(vx + padX, oy, vw - padX * 2, 114, 24, 1.2, withAlpha('#ffffff', 0.24));
                    drawTransportControls(cv, p, vx + padX + 22, oy + 14, vw - padX * 2 - 44);
                }
                return;
            }

            /* ---- Liquid Glass Audio / Driving Mode / Queue View ---- */
            const leftW = state.showQueue ? 920 : 1016;
            const titleText = p.drivingLocked ? 'Audio Driving Mode (Video Paused for Safety)'
                : p.audioOnly && player.isVideoItem(p.item) ? 'Now Playing · Audio Only'
                : 'Now Playing';
            glassPanel(cv, 24, 44, leftW, fullH, titleText, 22);

            if (p.drivingLocked) {
                glassCard(cv, 46, 92, leftW - 44, 40, 14, AMBER);
                cv.text('VEHICLE MOVING (' + Math.round(parked.speed() || 0) + ' km/h) — Video paused, audio continues', 66, 118, 18, AMBER, { font: 'bold' });
            }

            const topOff = p.drivingLocked ? 146 : 98;
            const artH = Math.min(212, fullH - topOff - 126);
            const pInfo = art.getInfo(p.item, 'Primary', 360, 360);
            const pAsp = expectedAspect(p.item, pInfo);
            const artW = pAsp >= 1.3 ? Math.min(300, Math.round(artH * 1.55)) : artH;
            drawPoster(cv, p.item, 48, topOff, artW, artH, 18, 'cover');

            const infoX = 48 + artW + 28;
            const infoW = leftW - (infoX - 24) - 24;
            cv.text(clipText(cv, p.item.Name, 32, infoW, { font: 'bold' }), infoX, topOff + 40, 32, GLASS_TEXT, { font: 'bold' });
            cv.text(clipText(cv, itemSubtitle(p.item), 21, infoW), infoX, topOff + 76, 21, JF_CYAN);
            if (p.errorMsg) {
                cv.text(clipText(cv, p.errorMsg, 17, infoW), infoX, topOff + 106, 17, RED);
            } else {
                const kbps = Math.round((parseInt(settings.get('audioBitrate'), 10) || 320000) / 1000);
                const sub2 = 'BMW AUDIO · ' + kbps + ' KBPS · TRACK ' + (p.queueIndex + 1) + ' OF ' + Math.max(1, p.queue.length);
                cv.text(sub2, infoX, topOff + 106, 15, GLASS_DIM, { font: 'bold' });
            }

            // Sleek translucent Liquid Glass spectrum visualizer
            const visY = topOff + 126;
            const visH = Math.max(46, artH - 126);
            const bars = 26;
            const bw = Math.floor((infoW - (bars - 1) * 6) / bars);
            const nowT = Date.now() / 160;
            for (let i = 0; i < bars; i++) {
                const amp = p.state === 'playing'
                    ? (0.16 + 0.84 * Math.abs(Math.sin(nowT * (0.7 + (i % 5) * 0.14) + i * 0.65)))
                    : 0.12;
                const bh = Math.max(6, visH * amp);
                const col = i < bars * 0.5 ? JF_CYAN : JF_PURPLE;
                cv.roundRect(infoX + i * (bw + 6), visY + visH - bh, bw, bh, Math.min(4, bw / 2), withAlpha(col, p.state === 'playing' ? 0.82 : 0.24));
            }

            // Bottom transport controls inside left glass panel
            drawTransportControls(cv, p, 46, 44 + fullH - 118, leftW - 44);

            // Right panel: Frosted Up Next Queue
            const qx = 24 + leftW + 18;
            const qw = 1552 - leftW - 18;
            glassPanel(cv, qx, 44, qw, fullH, 'Up Next (' + p.queue.length + ')', 22);
            const qList = p.queue.slice(0, 7);
            qList.forEach((qi, idx) => {
                const ry = 98 + idx * 54;
                if (ry + 46 > 44 + fullH - 12) return;
                const active = idx === p.queueIndex;
                glassCard(cv, qx + 16, ry, qw - 32, 46, 14, active ? JF_CYAN : null);
                cv.text(String(idx + 1), qx + 32, ry + 30, 17, active ? JF_CYAN : GLASS_DIM, { font: 'num' });
                cv.text(clipText(cv, qi.Name, 18, qw - 140, { font: active ? 'bold' : 'label' }), qx + 60, ry + 30, 18, active ? GLASS_TEXT : GLASS_DIM, { font: active ? 'bold' : 'label' });
                cv.text(fmtDuration(qi.RunTimeTicks), qx + qw - 28, ry + 30, 15, GLASS_DIM, { align: 'right', font: 'num' });
                if (cv.own) {
                    cv.target(qx + 16, ry, qw - 32, 46, () => {
                        startPlayItem(qi, { queue: p.queue, index: idx, audioOnly: player.userAudioOnly });
                    }, 'qitem:' + idx, 14);
                }
            });
        }

        function drawTransportControls(cv, p, x, y, w) {
            const barX = x + 90, barW = w - 180, barY = y + 12;
            const liveFrac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            const frac = state.scrubFrac !== null ? state.scrubFrac : liveFrac;
            const shownSec = state.scrubFrac !== null ? Math.round(state.scrubFrac * p.durationSec) : p.positionSec;
            state.seekBarRect = p.durationSec > 0 ? { x: barX, y: barY - 18, w: barW, h: 46 } : null;

            cv.text(fmtTime(shownSec), x, y + 22, 19, state.scrubFrac !== null ? JF_CYAN : GLASS_TEXT, { font: 'num' });
            cv.text(fmtTime(p.durationSec), x + w, y + 22, 19, GLASS_DIM, { align: 'right', font: 'num' });
            // Frosted glass track + glowing liquid cyan progress + glossy thumb
            cv.roundRect(barX, barY, barW, 10, 5, withAlpha('#ffffff', 0.18));
            cv.roundRect(barX, barY, Math.max(10, barW * frac), 10, 5, JF_CYAN);
            cv.roundRect(barX + 4, barY + 1, Math.max(4, barW * frac - 8), 2.5, 1.5, withAlpha('#ffffff', 0.55));
            cv.circle(barX + barW * frac, barY + 5, state.scrubFrac !== null ? 13 : 9.5, '#ffffff');

            if (cv.own && p.durationSec > 0) {
                const segs = 5, sw = barW / segs;
                for (let s = 0; s < segs; s++) {
                    const targetSec = Math.round(((s + 0.5) / segs) * p.durationSec);
                    cv.target(barX + s * sw, barY - 12, sw, 34, () => {
                        state.osdAt = Date.now();
                        player.seekTo(targetSec);
                    }, 'seek:' + s, 6);
                }
            }

            // Capsule Liquid Glass transport pills
            const by = y + 46, bh = 44;
            const isVid = player.isVideoItem(p.item);
            const inVideoStage = isVid && !p.audioOnly && !state.showQueue;
            if (cv.own) {
                const btns = [
                    { k: 'trPrev', lbl: 'Prev', w: 84, run: () => { state.osdAt = Date.now(); player.prev(); } },
                    { k: 'trRw', lbl: '-15s', w: 84, run: () => { state.osdAt = Date.now(); player.seekBy(-15); } },
                    { k: 'trPlay', lbl: p.state === 'playing' ? 'Pause' : 'Play', w: 128, primary: true, color: JF_CYAN, run: () => { state.osdAt = Date.now(); player.togglePause(); } },
                    { k: 'trFw', lbl: '+30s', w: 84, run: () => { state.osdAt = Date.now(); player.seekBy(30); } },
                    { k: 'trNext', lbl: 'Next', w: 84, run: () => { state.osdAt = Date.now(); player.next(); } },
                ];
                if (inVideoStage) {
                    const sm = videoScaleMode();
                    const scaleLbl = sm === 'fill' ? 'Crop: Fill' : sm === 'zoom' ? 'Crop: Zoom' : 'Crop: Fit';
                    btns.push({ k: 'trScale', lbl: scaleLbl, w: 130, color: sm !== 'fit' ? GREEN : null, run: () => cycleVideoScale() });
                    btns.push({
                        k: 'trFull',
                        lbl: state.fullscreen ? 'Exit Full' : 'Full Screen',
                        w: 136,
                        color: state.fullscreen ? AMBER : JF_CYAN,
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
                        lbl: p.audioOnly ? (p.drivingLocked ? 'Driving' : 'Show Video') : 'Audio Only',
                        w: 128,
                        color: p.audioOnly ? AMBER : JF_PURPLE,
                        busy: p.drivingLocked,
                        run: () => { state.osdAt = Date.now(); player.toggleAudioOnly(); },
                    });
                    btns.push({
                        k: 'trQueue',
                        lbl: state.showQueue ? 'Video' : 'Queue',
                        w: 94,
                        run: () => { state.showQueue = !state.showQueue; if (state.showQueue) state.fullscreen = false; kick(); },
                    });
                }
                btns.push({
                    k: 'trStop',
                    lbl: 'Stop',
                    w: 84,
                    color: RED,
                    run: () => {
                        state.fullscreen = false;
                        player.stop();
                        if (page === 3) page = state.returnPage != null ? state.returnPage : 1;
                        kick();
                    },
                });

                const totalW = btns.reduce((a, b) => a + b.w, 0) + (btns.length - 1) * 10;
                let bx = x + Math.max(0, (w - totalW) / 2);
                btns.forEach((b) => {
                    glassButton(cv, bx, by, b.w, bh, b.lbl, b.run, { key: b.k, primary: b.primary, color: b.color, busy: b.busy });
                    bx += b.w + 10;
                });
            }
        }

        /* ---------------- Tab 4: Connect (iOS Liquid Glass) ---------------- */
        function drawConnect(cv) {
            const fullH = 468 + ex;
            const d = cfg.data;
            const signed = cfg.isAuthenticated();

            glassPanel(cv, 24, 44, 920, fullH, 'Jellyfin Server & Account', 22);

            const stCol = signed ? GREEN : AMBER;
            glassCard(cv, 44, 94, 880, 68, 16, stCol);
            const stHead = signed ? ('Connected: ' + (d.username || 'User') + ' @ ' + (d.serverName || d.serverUrl))
                : 'Not Connected — Configure Server URL & Sign In';
            cv.text(clipText(cv, stHead, 21, 840, { font: 'bold' }), 64, 124, 21, stCol, { font: 'bold' });
            const subLine = state.authMsg || (signed ? d.serverUrl : 'Scan QR on the right with your phone, use Quick Connect, or type below');
            cv.text(clipText(cv, subLine, 16, 840), 64, 150, 16, GLASS_DIM);

            const fields = [
                { k: 'fldUrl', label: 'Server URL', val: state.manualUrl || '(tap to enter https://...)', mode: 'url', mask: false, set: (v) => { state.manualUrl = v; } },
                { k: 'fldUser', label: 'Username', val: state.manualUser || '(tap to enter)', mode: 'text', mask: false, set: (v) => { state.manualUser = v; } },
                { k: 'fldPass', label: 'Password', val: state.manualPass ? state.manualPass.replace(/./g, '*') : '(optional / tap to enter)', mode: 'text', mask: true, set: (v) => { state.manualPass = v; } },
            ];
            fields.forEach((f, i) => {
                const fy = 178 + i * 56;
                glassCard(cv, 44, fy, 880, 46, 14);
                cv.text(f.label, 64, fy + 29, 18, GLASS_DIM, { font: 'bold' });
                cv.text(clipText(cv, f.val, 19, 640), 220, fy + 29, 19, GLASS_TEXT, { literal: true });
                if (cv.own) {
                    cv.target(44, fy, 880, 46, () => {
                        ctx.sheet(keyboardSheet({
                            title: f.label,
                            mode: f.mode,
                            mask: f.mask,
                            initial: f.mask ? state.manualPass : (f.k === 'fldUrl' ? state.manualUrl : state.manualUser),
                            onDone: (val) => { f.set(val); kick(); },
                        }));
                    }, f.k, 14);
                }
            });

            if (cv.own) {
                const ay = 354;
                glassButton(cv, 44, ay, 210, 44, 'Sign In', () => manualSignIn(), { key: 'btnSignIn', primary: true, color: JF_CYAN, busy: state.authBusy });
                glassButton(cv, 268, ay, 224, 44, 'Quick Connect', () => startQuickConnect(), { key: 'btnQc', color: JF_PURPLE, busy: state.authBusy });
                if (signed) {
                    glassButton(cv, 506, ay, 174, 44, 'Sign Out', () => {
                        player.stop();
                        cfg.signOut();
                        art.clear();
                        state.authMsg = 'Signed out';
                        loadHome();
                    }, { key: 'btnSignOut', color: RED });
                }
            }

            // Diagnostics footer
            const dy = 44 + fullH - 80;
            cv.fillRect(44, dy - 8, 880, 1, withAlpha('#ffffff', 0.14));
            const up = uplink.summary();
            cv.text(clipText(cv, up.label, 17, 880, { font: 'bold' }), 44, dy + 18, 17, up.online ? GREEN : RED, { font: 'bold' });
            const tools = player.tools;
            const decTxt = tools.ffmpeg ? 'Decoder: FFmpeg + WASM' : 'Decoder: WASM H.264';
            const audTxt = 'Audio: ' + (tools.bmwAudio ? 'BMW 320k' : tools.ffmpegPulse ? 'Pulse' : tools.pacat ? 'pacat' : tools.ffmpegAlsa ? 'ALSA' : tools.aplay ? 'aplay' : 'PC preview');
            const gpuVid = ctx.display && ctx.display.hasVideo && ctx.display.hasVideo() ? 'GPU Video: READY' : 'GPU Video: STANDBY';
            cv.text(decTxt + '   ·   ' + audTxt + '   ·   ' + gpuVid, 44, dy + 44, 16, (tools.bmwAudio || tools.ffmpeg) ? GREEN : JF_CYAN, { font: 'bold' });
            cv.text('Config: ' + clipText(cv, cfg.file, 14, 880), 44, dy + 66, 14, GLASS_DIM);

            // Right panel: Phone QR Web Setup + Quick Connect
            glassPanel(cv, 962, 44, 614, fullH, 'Phone Setup (QR) & Quick Connect', 22);

            if (state.qcCode) {
                glassCard(cv, 986, 98, 566, 150, 18, JF_PURPLE);
                cv.text('JELLYFIN QUICK CONNECT CODE', 1269, 132, 17, JF_PURPLE, { align: 'center', font: 'bold' });
                cv.text(state.qcCode.split('').join(' '), 1269, 196, 54, '#ffffff', { align: 'center', font: 'num' });
                cv.text('Approve this code in Jellyfin -> Settings -> Quick Connect', 1269, 230, 16, GLASS_DIM, { align: 'center' });
                if (cv.own) {
                    glassButton(cv, 1169, 264, 200, 42, 'Cancel Code', () => { stopQuickConnect(); kick(); }, { key: 'qcCancel', color: RED });
                }
            } else if (state.qrMatrix && setupServer.running) {
                const qm = state.qrMatrix;
                const box = 196, pad = 12, cell = (box - 2 * pad) / qm.size;
                const qx = 988, qy = 98;
                cv.roundRect(qx, qy, box, box, 16, '#ffffff');
                for (let my = 0; my < qm.size; my++) {
                    for (let mx = 0; mx < qm.size; mx++) {
                        if (qm.get(mx, my)) {
                            cv.fillRect(qx + pad + mx * cell, qy + pad + my * cell, Math.ceil(cell), Math.ceil(cell), '#000000');
                        }
                    }
                }
                const tx = qx + box + 24;
                cv.text('Scan with Phone', tx, qy + 30, 23, GLASS_TEXT, { font: 'bold' });
                cv.text('Connect phone to car Wi-Fi', tx, qy + 62, 17, GLASS_DIM);
                cv.text('or same LAN, then open:', tx, qy + 88, 17, GLASS_DIM);
                cv.text(clipText(cv, state.qrUrl, 18, 340, { font: 'bold' }), tx, qy + 124, 18, JF_CYAN, { font: 'bold' });
                cv.text('Enter Jellyfin URL & login', tx, qy + 160, 16, GLASS_DIM);
                cv.text('in your phone browser.', tx, qy + 184, 16, GLASS_DIM);
            } else {
                cv.text(setupServer.error ? ('Setup server error: ' + setupServer.error) : 'Phone setup server disabled in Settings', 1269, 198, 18, AMBER, { align: 'center' });
            }

            cv.fillRect(986, 314, 566, 1, withAlpha('#ffffff', 0.14));
            const svY = 342;
            cv.text('Saved Servers', 986, svY, 18, GLASS_DIM, { font: 'bold' });
            const saved = cfg.data.savedServers.slice(0, 3);
            if (!saved.length) {
                cv.text('No saved servers yet', 986, svY + 34, 16, GLASS_DIM);
            } else {
                saved.forEach((sv, idx) => {
                    const ry = svY + 14 + idx * 42;
                    if (ry + 36 > 44 + fullH - 8) return;
                    glassCard(cv, 986, ry, 566, 36, 12);
                    cv.text(clipText(cv, (sv.name || sv.url) + '  (' + sv.url + ')', 16, 530), 1004, ry + 24, 16, GLASS_TEXT);
                    if (cv.own) {
                        cv.target(986, ry, 566, 36, () => { state.manualUrl = sv.url; kick(); }, 'savedSrv:' + idx, 12);
                    }
                });
            }
        }

        /* ---------------- Main 60 fps Render Loop ---------------- */
        loopHandle = ctx.loop('MAIN', 10, () => {
            const parkedOnly = settings.get('parkedOnly') !== false;
            player.setDrivingState(parked.moving(), parkedOnly);

            const t = ctx.theme();
            const isCinemaFs = !!(page === 3 && state.fullscreen && player.item && player.state !== 'idle' && !player.audioOnly && player.isVideoItem(player.item) && !state.showQueue);
            const cv = ctx.canvas(1600, 520).clear(isCinemaFs ? '#000000' : '#04070f');
            ex = G.pageBottom(cv) - G.BOTTOM;

            if (!isCinemaFs) {
                const bgTint = (page === 3 && player.item) ? itemAccent(player.item) : JF_CYAN;
                drawGlassBackdrop(cv, 520 + ex, bgTint);
            }

            state.seekBarRect = null;
            const badges = [];
            if (cfg.isAuthenticated()) badges.push({ text: 'LIVE', color: GREEN });
            else badges.push({ text: 'OFFLINE', color: RED });

            if (player.drivingLocked) badges.push({ text: 'AUDIO ONLY', color: AMBER });
            else if (player.state === 'playing') badges.push({ text: 'PLAYING', color: JF_CYAN });

            if (isCinemaFs) {
                cv.fullscreen = true;
                cv.hideLeftBar = settings.get('hideLeftBar') !== false;
            } else {
                G.frame(cv, t, PAGES, page, badges);
            }

            if (page === 0) drawHome(cv);
            else if (page === 1) drawLibrary(cv);
            else if (page === 2) drawSearch(cv);
            else if (page === 3) drawPlayer(cv);
            else drawConnect(cv);

            dirty = false;
            return ui.image('MAIN_GFX', cv);
        });
    },
});
