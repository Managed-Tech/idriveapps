'use strict';
/**
 * main.js - Mordfin: Jellyfin media client for BMW MGU (iDrive 7 & 8).
 *
 * Built on idrive7-apps kit runtime (mgu-render/1 60 fps GPU + software fallback):
 *   - Home:    Continue Watching, Next Up, Recently Added, Library quick-jump, Mini Now Playing
 *   - Library: Full drill-down (Libraries -> Movies / Series -> Seasons -> Episodes / Albums -> Tracks)
 *   - Search:  On-screen iDrive keyboard + live Jellyfin search + recent searches
 *   - Player:  Hardware-composited MGVF video (OP_VIDEO) with auto-hiding OSD + Audio / Driving Mode
 *   - Connect: Phone QR Web Setup (port 8097), Jellyfin Quick Connect, manual keyboard sign-in, diagnostics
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
const { DemoProvider } = require('./demo');
const { keyboardSheet } = require('./keyboard');

const PAGES = ['Home', 'Library', 'Search', 'Player', 'Connect'];

// Signature Jellyfin accents blended cleanly with BMW themes
const JF_CYAN = '#00a4dc';
const JF_PURPLE = '#aa5cc3';
const GREEN = '#2fd27a';
const AMBER = '#ffb020';
const RED = '#ef2b2d';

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
        return [it.ProductionYear, it.ChildCount ? (it.ChildCount + ' seasons') : '', it.CommunityRating ? ('Rating ' + it.CommunityRating.toFixed(1)) : ''].filter(Boolean).join('  ·  ');
    }
    if (it.Type === 'CollectionFolder' || it.CollectionType) {
        const ct = String(it.CollectionType || '').toLowerCase();
        const kind = ct === 'movies' ? 'Movies library' : ct === 'tvshows' ? 'TV Shows library' : ct === 'music' ? 'Music library' : 'Media collection';
        return it._count ? (kind + '  ·  ' + it._count + ' titles') : kind;
    }
    if (it.Type === 'Season') {
        return it.ChildCount ? (it.ChildCount + ' episodes') : 'Season';
    }
    return [it.ProductionYear, fmtDuration(it.RunTimeTicks), it.CommunityRating ? ('Rating ' + it.CommunityRating.toFixed(1)) : ''].filter(Boolean).join('  ·  ');
}

function itemBadge(it) {
    if (!it) return '';
    if (it._tag) return it._tag;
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
    if (it.Type === 'Audio') return 'AUDIO';
    return String(it.Type || '').toUpperCase().slice(0, 8);
}

function itemAccent(it) {
    if (it && it._color) return it._color;
    if (it && it._accent) return it._accent;
    if (!it) return '#1d324d';
    if (it.Type === 'Audio' || it.Type === 'MusicAlbum') return '#1f6f54';
    if (it.Type === 'Series' || it.Type === 'Season' || it.Type === 'Episode') return '#5a2b7c';
    return '#174878';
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
            statusMsg: '',
            views: [],
            resume: [],
            nextUp: [],
            latest: [],

            // Library drill-down stack: [{ title, kind, id, items, parentType }]
            libStack: [],
            libScroll: 0,
            libSort: 'SortName', // 'SortName' | 'DateCreated' | 'CommunityRating'

            // Search state
            searchQuery: '',
            searchResults: [],
            searchLoading: false,
            searchScroll: 0,

            // Player OSD, seek-bar scrubbing & fullscreen state
            osdVisible: true,
            osdAt: Date.now(),
            showQueue: false,
            fullscreen: false,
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

        function isDemoMode() {
            const pref = settings.get('demo') || 'auto';
            if (pref === 'on') return true;
            if (pref === 'off') return false;
            return !cfg.isAuthenticated();
        }

        function provider() {
            return isDemoMode() ? DemoProvider : jf;
        }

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
                const p = provider();
                if (!isDemoMode() && !cfg.isAuthenticated()) {
                    state.views = [];
                    state.resume = [];
                    state.nextUp = [];
                    state.latest = [];
                    state.libStack = [];
                    state.error = 'Not signed in — open Connect tab to link your Jellyfin server';
                    state.loading = false;
                    kick();
                    return;
                }
                const results = await Promise.all([
                    p.getViews().catch(() => []),
                    p.getResume(8).catch(() => []),
                    p.getNextUp(8).catch(() => []),
                    p.getLatest(null, 12).catch(() => []),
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
            if (!item) return;
            const p = provider();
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
                    const res = await p.getItems({ parentId: item.Id, includeItemTypes: include, recursive: !!include, sortBy: state.libSort, sortOrder, limit: 80 });
                    items = res.items || [];
                } else if (item.Type === 'Series') {
                    items = await p.getSeasons(item.Id);
                } else if (item.Type === 'Season') {
                    items = await p.getEpisodes(item.SeriesId, item.Id);
                } else if (item.Type === 'MusicAlbum' || item.Type === 'Playlist') {
                    const res = await p.getItems({ parentId: item.Id, sortBy: 'ParentIndexNumber,IndexNumber,SortName', limit: 100 });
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
            if (!item._demo && cfg.isAuthenticated()) {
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
                // Software fallback (no sheet): play directly
                startPlayItem(item, { queue, index: qIdx, resume: resSec > 15 });
            }
        }

        async function runSearch(term) {
            const q = String(term || '').trim();
            state.searchQuery = q;
            state.searchScroll = 0;
            if (!q) { state.searchResults = []; kick(); return; }
            cfg.addRecentSearch(q);
            state.searchLoading = true;
            kick();
            try {
                const res = await provider().search(q, 30);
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
                    } catch (e) { /* keep polling */ }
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
            if (player.item) player.togglePause();
            else if (state.resume.length) startPlayItem(state.resume[0], { queue: state.resume, index: 0, resume: true });
            kick();
        });
        ui.onClick('BTN_BACK', () => {
            if (state.fullscreen) { state.fullscreen = false; state.osdVisible = true; state.osdAt = Date.now(); kick(); return; }
            if (page === 1 && libGoBack()) return;
            if (page === 3) { page = 0; kick(); }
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
                const max = Math.max(0, state.searchResults.length * 76 - (320 + ex));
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
            if (k === 'demo') { art.clear(); loadHome(); }
            if (k === 'setupServer') syncSetupServer();
            if (k === 'parkedOnly') player.setDrivingState(parked.moving(), settings.get('parkedOnly') !== false);
            kick();
        });

        ui.onVisible((name, on) => {
            if (name === 'MAIN' && !on) {
                // Keep audio playing in background if Audio-Only, but pause active video decode when app leaves screen
                if (player.item && !player.audioOnly && player.state === 'playing') {
                    player.pause();
                }
            }
            if (name === 'MAIN' && on) kick();
        });

        // Initial load
        loadHome();

        /* ---------------- Reusable Card / Artwork Drawing ---------------- */
        function drawPoster(cv, t, item, x, y, w, h, r) {
            const picId = art.get(item, 'Primary', Math.min(240, Math.round(w * 1.4)), Math.min(340, Math.round(h * 1.4)));
            if (picId) {
                cv.picture(picId, x, y, w, h, r || 10);
                cv.strokeRoundRect(x, y, w, h, r || 10, 1, withAlpha('#ffffff', 0.16));
                return;
            }
            // Stylized fallback poster (used in Demo mode or while PNG artwork downloads)
            const base = itemAccent(item);
            cv.card(x, y, w, h, r || 10, [[0, base], [1, '#090d16']]);
            cv.strokeRoundRect(x, y, w, h, r || 10, 1.5, withAlpha('#ffffff', 0.16));
            // Subtle Jellyfin-inspired diagonal accent ribbon
            cv.roundRect(x + 10, y + 10, Math.min(w - 20, 86), 24, 12, withAlpha('#000000', 0.48));
            cv.text(itemBadge(item), x + 10 + Math.min(w - 20, 86) / 2, y + 27, 13, '#ffffff', { align: 'center', font: 'bold' });
            const initials = String((item && item.Name) || 'MF').split(/\s+/).slice(0, 2).map((w0) => w0.charAt(0)).join('').toUpperCase();
            cv.text(initials, x + w / 2, y + h * 0.62, Math.min(48, Math.round(Math.min(w, h) * 0.34)), withAlpha('#ffffff', 0.88), { align: 'center', font: 'bold' });
        }

        function drawMiniPlayerBar(cv, t, y) {
            const p = player.snapshot();
            if (!p.item || p.state === 'idle') return;
            const h = 52;
            cv.roundRect(24, y, 1552, h, 10, withAlpha('#0d1422', 0.96));
            cv.strokeRoundRect(24, y, 1552, h, 10, 1.5, withAlpha(JF_CYAN, 0.55));
            const frac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            cv.roundRect(24, y + h - 4, 1552 * frac, 4, 2, JF_CYAN);

            const dotCol = p.state === 'playing' ? GREEN : p.state === 'paused' ? AMBER : JF_CYAN;
            cv.circle(48, y + h / 2, 7, dotCol);
            const title = clipText(cv, p.item.Name + '  ·  ' + itemSubtitle(p.item), 21, 960, { font: 'bold' });
            cv.text(title, 68, y + 33, 21, t.text, { font: 'bold' });
            cv.text(fmtTime(p.positionSec) + ' / ' + fmtTime(p.durationSec), 1150, y + 33, 20, t.dim, { align: 'right', font: 'num' });

            if (cv.own) {
                G.button(cv, t, 1172, y + 8, 128, 36, p.state === 'playing' ? 'Pause' : 'Play', () => player.togglePause(), { key: 'miniPlay', primary: p.state === 'playing', color: JF_CYAN });
                G.button(cv, t, 1310, y + 8, 124, 36, 'Open', () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, { key: 'miniOpen' });
                G.button(cv, t, 1444, y + 8, 118, 36, 'Stop', () => player.stop(), { key: 'miniStop', color: RED });
            }
            cv.target(24, y, 1130, h, () => { page = 3; state.osdVisible = true; state.osdAt = Date.now(); kick(); }, 'miniBarTap', 10);
        }

        /* ---------------- Tab 0: Home ---------------- */
        function drawHome(cv, t) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 62 : 0;
            const mainH = 468 + ex - bottomPad;

            // Left column: Continue Watching & Next Up (w = 1028)
            G.panel(cv, t, 24, 44, 1028, mainH, 'Continue Watching & Next Up');
            if (state.loading) {
                cv.text('Loading Jellyfin library...', 538, 250, 26, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (state.error && !state.resume.length && !state.latest.length) {
                cv.text(clipText(cv, state.error, 22, 940), 538, 230, 22, AMBER, { align: 'center' });
                if (cv.own) {
                    G.button(cv, t, 418, 270, 240, 46, 'Open Connect', () => { page = 4; kick(); }, { key: 'homeConnect', primary: true, color: JF_CYAN });
                }
            } else {
                const upItems = state.resume.concat(state.nextUp.filter((n) => !state.resume.some((r) => r.Id === n.Id))).slice(0, 4);
                const hero = upItems[0] || state.latest[0];
                if (hero) {
                    // Featured Resume Hero Card
                    const hx = 44, hy = 98, hw = 988, hh = 178;
                    cv.card(hx, hy, hw, hh, 14, [[0, withAlpha(itemAccent(hero), 0.42)], [1, withAlpha('#0a0e18', 0.96)]]);
                    cv.strokeRoundRect(hx, hy, hw, hh, 14, 1.5, withAlpha(JF_CYAN, 0.45));
                    drawPoster(cv, t, hero, hx + 14, hy + 14, 108, 150, 10);

                    const tx = hx + 142;
                    cv.text(clipText(cv, hero.Name, 30, 620, { font: 'bold' }), tx, hy + 46, 30, t.text, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(hero), 20, 620), tx, hy + 76, 20, JF_CYAN);
                    if (hero.Overview) {
                        cv.text(clipText(cv, hero.Overview, 18, 620), tx, hy + 106, 18, t.dim);
                    }
                    const pf = progressFrac(hero, cfg);
                    if (pf > 0) {
                        cv.roundRect(tx, hy + 126, 480, 7, 3.5, withAlpha('#ffffff', 0.16));
                        cv.roundRect(tx, hy + 126, 480 * pf, 7, 3.5, JF_CYAN);
                        cv.text(Math.round(pf * 100) + '% watched', tx + 494, hy + 135, 16, t.dim);
                    }
                    if (cv.own) {
                        G.button(cv, t, hx + hw - 208, hy + 26, 188, 46, pf > 0 ? 'Resume' : 'Play Now', () => {
                            startPlayItem(hero, { queue: upItems, index: 0, resume: pf > 0 });
                        }, { key: 'heroPlay', primary: true, color: JF_CYAN });
                        G.button(cv, t, hx + hw - 208, hy + 84, 188, 42, 'Details', () => {
                            openItemDetail(hero, upItems);
                        }, { key: 'heroDetails' });
                    }
                }

                // Bottom row: 3 quick cards (next items in Continue Watching / Latest)
                const strip = (upItems.length > 1 ? upItems.slice(1) : []).concat(state.latest).filter((x, i, a) => x && (!hero || x.Id !== hero.Id) && a.findIndex((y) => y && y.Id === x.Id) === i).slice(0, 3);
                const cw = 316, ch = Math.max(150, mainH - 252), cy = 290;
                strip.forEach((it, idx) => {
                    const cx = 44 + idx * (cw + 20);
                    cv.roundRect(cx, cy, cw, ch, 12, withAlpha('#ffffff', 0.05));
                    cv.strokeRoundRect(cx, cy, cw, ch, 12, 1, withAlpha('#ffffff', 0.12));
                    const pw = 86, ph = Math.min(126, ch - 24);
                    drawPoster(cv, t, it, cx + 12, cy + 12, pw, ph, 8);
                    cv.text(clipText(cv, it.Name, 20, cw - pw - 34, { font: 'bold' }), cx + pw + 24, cy + 40, 20, t.text, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 16, cw - pw - 34), cx + pw + 24, cy + 68, 16, t.dim);
                    cv.text(itemBadge(it), cx + pw + 24, cy + 98, 15, JF_CYAN, { font: 'bold' });
                    const p2 = progressFrac(it, cfg);
                    if (p2 > 0) {
                        cv.roundRect(cx + pw + 24, cy + ph - 6, cw - pw - 40, 5, 2.5, withAlpha('#ffffff', 0.15));
                        cv.roundRect(cx + pw + 24, cy + ph - 6, (cw - pw - 40) * p2, 5, 2.5, JF_CYAN);
                    }
                    if (cv.own) {
                        cv.target(cx, cy, cw, ch, () => openItemDetail(it, strip), 'homeCard:' + it.Id, 12);
                    }
                });
            }

            // Right column: Libraries & Quick Status (x = 1072, w = 504)
            G.panel(cv, t, 1072, 44, 504, mainH, 'Libraries');
            if (cv.own) {
                G.button(cv, t, 1456, 56, 102, 32, 'Refresh', () => loadHome(), { key: 'homeRefresh', busy: state.loading });
            }
            const views = state.views.slice(0, 5);
            if (!views.length) {
                cv.text('No libraries loaded', 1324, 180, 20, t.dim, { align: 'center' });
            } else {
                views.forEach((v, i) => {
                    const ry = 102 + i * 64;
                    const acc = v._accent || (v.CollectionType === 'music' ? GREEN : v.CollectionType === 'tvshows' ? JF_PURPLE : JF_CYAN);
                    cv.roundRect(1092, ry, 464, 54, 10, withAlpha('#ffffff', 0.05));
                    cv.strokeRoundRect(1092, ry, 464, 54, 10, 1, withAlpha(acc, 0.4));
                    cv.roundRect(1092, ry, 8, 54, 4, acc);
                    cv.text(clipText(cv, v.Name, 23, 330, { font: 'bold' }), 1116, ry + 35, 23, t.text, { font: 'bold' });
                    const kindLbl = String(v.CollectionType || 'folder').toUpperCase();
                    cv.text(kindLbl, 1538, ry + 34, 16, acc, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        cv.target(1092, ry, 464, 54, () => {
                            state.libStack = [{ title: 'Libraries', kind: 'views', items: state.views }];
                            openLibraryNode(v);
                        }, 'homeLib:' + v.Id, 10);
                    }
                });
            }

            // Bottom quick action strip in right panel
            const infoY = 44 + mainH - 58;
            const srvLbl = isDemoMode() ? 'Demo Library (Connect your server)' : ((cfg.data.serverName || 'Jellyfin') + ' · ' + (cfg.data.username || ''));
            cv.text(clipText(cv, srvLbl, 17, 464), 1092, infoY + 12, 17, isDemoMode() ? AMBER : GREEN);
            const drvTxt = parked.moving() ? ('Driving (' + Math.round(parked.speed() || 0) + ' km/h) · Audio mode') : 'Parked · Full video ready';
            cv.text(drvTxt, 1092, infoY + 38, 16, parked.moving() ? AMBER : t.dim);

            if (hasMini) drawMiniPlayerBar(cv, t, 44 + mainH + 8);
        }

        /* ---------------- Tab 1: Library ---------------- */
        function drawLibrary(cv, t) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 62 : 0;
            const panelH = 468 + ex - bottomPad;
            const node = currentLibNode();
            const crumb = state.libStack.map((n) => n.title).join(' / ') || 'Libraries';
            G.panel(cv, t, 24, 44, 1552, panelH, clipText(cv, crumb, 26, 860, { font: 'bold' }));

            // Top right toolbar: Back, Play All (for Album/Season), Sort toggle
            if (cv.own) {
                let bx = 1556;
                const sorts = [['SortName', 'A-Z'], ['DateCreated', 'Newest'], ['CommunityRating', 'Rating']];
                const curS = sorts.find((s) => s[0] === state.libSort) || sorts[0];
                bx -= 130;
                G.button(cv, t, bx, 56, 130, 34, 'Sort: ' + curS[1], () => {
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
                    G.button(cv, t, bx, 56, 132, 34, 'Play All', () => {
                        startPlayItem(node.items[0], { queue: node.items, index: 0, startSec: 0 });
                    }, { key: 'libPlayAll', primary: true, color: JF_CYAN });
                }

                if (state.libStack.length > 1) {
                    bx -= 118;
                    G.button(cv, t, bx, 56, 108, 34, '< Back', () => libGoBack(), { key: 'libBack' });
                }
            }

            const items = node.items || [];
            const listY = 104;
            const listH = panelH - 70;

            if (state.loading) {
                cv.text('Loading items...', 800, listY + listH / 2, 26, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (!items.length) {
                cv.text('No items in this folder', 800, listY + listH / 2, 24, t.dim, { align: 'center' });
            } else {
                // 2-column rich media grid with scrolling
                const cols = 2, cw = 740, ch = 104, gapX = 24, gapY = 12;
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

                    cv.roundRect(x, y, cw, ch, 12, withAlpha('#ffffff', 0.05));
                    cv.strokeRoundRect(x, y, cw, ch, 12, 1, withAlpha('#ffffff', 0.11));

                    const pw = it.Type === 'Audio' || it.Type === 'MusicAlbum' ? 80 : 66;
                    const ph = 84;
                    drawPoster(cv, t, it, x + 10, y + 10, pw, ph, 8);

                    const tx = x + pw + 24;
                    const textW = cw - pw - 134;
                    const prefix = (it.Type === 'Audio' || it.Type === 'Episode') && it.IndexNumber != null ? (it.IndexNumber + '. ') : '';
                    cv.text(clipText(cv, prefix + (it.Name || 'Untitled'), 22, textW, { font: 'bold' }), tx, y + 38, 22, t.text, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 17, textW), tx, y + 66, 17, t.dim);

                    const pf = progressFrac(it, cfg);
                    if (pf > 0) {
                        cv.roundRect(tx, y + 82, Math.min(280, textW), 5, 2.5, withAlpha('#ffffff', 0.15));
                        cv.roundRect(tx, y + 82, Math.min(280, textW) * pf, 5, 2.5, JF_CYAN);
                    } else if (it.UserData && it.UserData.Played) {
                        cv.text('WATCHED', tx, y + 90, 14, GREEN, { font: 'bold' });
                    }

                    const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                    if (cv.own) {
                        if (playable) {
                            G.button(cv, t, x + cw - 98, y + 30, 84, 42, 'Play', () => {
                                startPlayItem(it, { queue: items, index: idx, resume: pf > 0 });
                            }, { key: 'play:' + it.Id, primary: true, color: JF_CYAN });
                            cv.target(x, y, cw - 106, ch, () => openItemDetail(it, items), 'item:' + it.Id, 12);
                        } else {
                            cv.text('>', x + cw - 24, y + 60, 26, t.dim, { align: 'right', font: 'bold' });
                            cv.target(x, y, cw, ch, () => openLibraryNode(it), 'dir:' + it.Id, 12);
                        }
                    }
                });
                cv.noclip();

                // Scroll bar indicator
                if (totalH > listH) {
                    const bh = Math.max(36, listH * (listH / totalH));
                    const by = listY + (listH - bh) * (state.libScroll / Math.max(1, totalH - listH));
                    cv.roundRect(1560, by, 6, bh, 3, withAlpha('#ffffff', 0.35));
                    cv.scroll = { y: listY, bar: { x: 1560, y: by, w: 6, h: bh } };
                }
            }

            if (hasMini) drawMiniPlayerBar(cv, t, 44 + panelH + 8);
        }

        /* ---------------- Tab 2: Search ---------------- */
        function drawSearch(cv, t) {
            const hasMini = !!(player.item && player.state !== 'idle');
            const bottomPad = hasMini ? 62 : 0;
            const panelH = 468 + ex - bottomPad;

            G.panel(cv, t, 24, 44, 1552, panelH, 'Search Jellyfin');

            // Search bar box
            const sx = 44, sy = 96, sw = 1230, sh = 52;
            cv.roundRect(sx, sy, sw, sh, 10, '#0b101b');
            cv.strokeRoundRect(sx, sy, sw, sh, 10, 1.5, withAlpha(JF_CYAN, 0.7));
            cv.text(state.searchQuery || 'Tap here to search movies, shows, episodes, music...', sx + 20, sy + 34, 23, state.searchQuery ? t.text : t.dim);
            if (cv.own) {
                cv.target(sx, sy, sw, sh, () => {
                    ctx.sheet(keyboardSheet({
                        title: 'Search Jellyfin',
                        initial: state.searchQuery,
                        placeholder: 'Title, artist, genre...',
                        doneLabel: 'Search',
                        onDone: (val) => runSearch(val),
                    }));
                }, 'searchInput', 10);
                G.button(cv, t, sx + sw + 14, sy, 134, sh, 'Keyboard', () => {
                    ctx.sheet(keyboardSheet({
                        title: 'Search Jellyfin',
                        initial: state.searchQuery,
                        placeholder: 'Title, artist, genre...',
                        doneLabel: 'Search',
                        onDone: (val) => runSearch(val),
                    }));
                }, { key: 'searchKb', primary: true, color: JF_CYAN });
                G.button(cv, t, sx + sw + 158, sy, 114, sh, 'Clear', () => {
                    state.searchQuery = '';
                    state.searchResults = [];
                    kick();
                }, { key: 'searchClear' });
            }

            const resY = 164;
            const resH = panelH - 132;
            if (state.searchLoading) {
                cv.text('Searching...', 800, resY + 120, 26, JF_CYAN, { align: 'center', font: 'bold' });
            } else if (!state.searchQuery) {
                cv.text('Recent Searches', 44, resY + 28, 21, t.dim, { font: 'bold' });
                const rec = cfg.data.recentSearches.length ? cfg.data.recentSearches : ['Autobahn', 'Bavarian', 'Synth', 'Munich'];
                let rx = 44, ry = resY + 46;
                rec.forEach((term, i) => {
                    const rw = Math.max(130, cv.textWidth(term, 20, { font: 'bold' }) + 48);
                    if (rx + rw > 1540) { rx = 44; ry += 54; }
                    if (cv.own) {
                        G.button(cv, t, rx, ry, rw, 42, term, () => runSearch(term), { key: 'recS:' + i });
                    }
                    rx += rw + 14;
                });
            } else if (!state.searchResults.length) {
                cv.text('No results for "' + state.searchQuery + '"', 800, resY + 120, 24, t.dim, { align: 'center' });
            } else {
                const rowH = 68, gap = 8;
                const totalH = state.searchResults.length * (rowH + gap) - gap;
                state.searchScroll = G.clamp(state.searchScroll, 0, Math.max(0, totalH - resH));
                cv.clip(36, resY, 1528, resH);
                state.searchResults.forEach((it, idx) => {
                    const y = resY + idx * (rowH + gap) - state.searchScroll;
                    if (y + rowH < resY || y > resY + resH) return;
                    cv.roundRect(44, y, 1500, rowH, 10, withAlpha('#ffffff', 0.05));
                    cv.strokeRoundRect(44, y, 1500, rowH, 10, 1, withAlpha('#ffffff', 0.1));
                    drawPoster(cv, t, it, 54, y + 8, 42, 52, 6);
                    cv.text(clipText(cv, it.Name, 22, 920, { font: 'bold' }), 112, y + 32, 22, t.text, { font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(it), 17, 920), 112, y + 56, 17, t.dim);
                    cv.text(itemBadge(it), 1370, y + 41, 17, JF_CYAN, { align: 'right', font: 'bold' });
                    if (cv.own) {
                        const playable = it.Type === 'Movie' || it.Type === 'Episode' || it.Type === 'Audio' || it.Type === 'Video';
                        if (playable) {
                            G.button(cv, t, 1400, y + 14, 126, 40, 'Play', () => startPlayItem(it, { queue: state.searchResults, index: idx }), { key: 'splay:' + it.Id, primary: true, color: JF_CYAN });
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
                    cv.roundRect(1560, by, 6, bh, 3, withAlpha('#ffffff', 0.35));
                    cv.scroll = { y: resY, bar: { x: 1560, y: by, w: 6, h: bh } };
                }
            }

            if (hasMini) drawMiniPlayerBar(cv, t, 44 + panelH + 8);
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

        /** Draw hardware video into (vx, vy, vw, vh) with Fit, Zoom (mild crop), or Fill (full edge-to-edge crop). */
        function drawScaledVideo(cv, slotId, vx, vy, vw, vh, radius, videoW, videoH, mode) {
            if (mode === 'fit') {
                cv.video(slotId, vx, vy, vw, vh, radius);
                return;
            }
            const va = (videoW > 0 && videoH > 0) ? (videoW / videoH) : (16 / 9);
            const sa = vw / Math.max(1, vh);
            let bw, bh;
            if (sa > va) {
                // Wide screen (BMW iDrive 7/8): scale up width so video crops top & bottom equally
                const fitW = vh * va;
                bw = mode === 'fill' ? vw : (fitW + (vw - fitW) * 0.55);
                bh = bw / va;
            } else {
                // Tall viewport / ultra-wide video: scale up height so video crops left & right equally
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

        /* ---------------- Tab 3: Player (Video + Audio / Driving Mode) ---------------- */
        function drawPlayer(cv, t) {
            const p = player.snapshot();
            const fullH = 468 + ex;

            if (!p.item || p.state === 'idle') {
                state.fullscreen = false;
                G.panel(cv, t, 24, 44, 1552, fullH, 'Now Playing');
                cv.text('Nothing playing right now', 800, 220, 32, t.text, { align: 'center', font: 'bold' });
                cv.text('Pick a movie, episode, or album from Home or Library', 800, 260, 21, t.dim, { align: 'center' });
                if (cv.own) {
                    G.button(cv, t, 600, 304, 190, 48, 'Browse Home', () => { page = 0; kick(); }, { key: 'plGoHome', primary: true, color: JF_CYAN });
                    G.button(cv, t, 810, 304, 190, 48, 'Open Library', () => { page = 1; kick(); }, { key: 'plGoLib' });
                }
                return;
            }

            const isVideoView = !p.audioOnly && player.isVideoItem(p.item);
            if (!isVideoView || state.showQueue) state.fullscreen = false;

            if (isVideoView && !state.showQueue) {
                const isFs = !!state.fullscreen;
                const hideLeft = isFs && settings.get('hideLeftBar') !== false;
                const scaleMode = videoScaleMode();
                // Auto-hide OSD after 5 s while actively playing real video
                if (p.state === 'playing' && p.hasVideoFrame && state.osdVisible && Date.now() - state.osdAt > 5000) {
                    state.osdVisible = false;
                }

                // Cinema surface: edge-to-edge full GPU surface in Fullscreen mode (optionally covering the left Home/Back column)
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
                }

                if (!(p.videoBound && p.hasVideoFrame)) {
                    // Loading or Demo Cinema Preview stage
                    const glow = itemAccent(p.item);
                    cv.card(vx, vy, vw, vh, rad, [[0, withAlpha(glow, 0.35)], [0.55, '#070a12'], [1, '#020306']]);
                    if (!isFs) cv.strokeRoundRect(vx, vy, vw, vh, rad, 1.5, withAlpha(JF_CYAN, 0.4));

                    // Animated cinema horizon bars in Demo/Simulated mode
                    const phase = (Date.now() / 650);
                    for (let i = 0; i < 18; i++) {
                        const bx = vx + 180 + i * 68;
                        const bh = p.state === 'playing' ? (16 + Math.abs(Math.sin(phase + i * 0.55)) * 78) : 14;
                        cv.roundRect(bx, vy + vh * 0.44 - bh / 2, 34, bh, 6, withAlpha(i % 2 ? JF_CYAN : JF_PURPLE, 0.32));
                    }
                    cv.text(clipText(cv, p.item.Name, 40, 1200, { font: 'bold' }), vx + vw / 2, vy + vh * 0.36, 40, '#ffffff', { align: 'center', font: 'bold' });
                    cv.text(clipText(cv, itemSubtitle(p.item), 22, 1100), vx + vw / 2, vy + vh * 0.36 + 38, 22, JF_CYAN, { align: 'center' });
                    const statusLine = p.state === 'error' ? ('Playback error: ' + p.errorMsg)
                        : p.errorMsg ? p.errorMsg
                        : p.state === 'loading' ? (p.positionSec > 1 ? ('Seeking to ' + fmtTime(p.positionSec) + '...') : 'Buffering video & BMW audio from Jellyfin...')
                        : p.simulated ? 'DEMO VIDEO PREVIEW · Built-in WASM H.264 & BMW Audio ready'
                        : 'Decoding video stream (' + p.videoBackend + ')...';
                    cv.text(clipText(cv, statusLine, 19, 1200), vx + vw / 2, vy + vh * 0.58, 19, p.state === 'error' ? RED : AMBER, { align: 'center', font: 'bold' });
                }

                // Translucent OSD overlay (always shown when paused, loading, error, or simulated)
                if (state.osdVisible || p.state !== 'playing' || !p.hasVideoFrame) {
                    const padX = isFs ? 24 : 12;
                    const topY = isFs ? 14 : (vy + 10);
                    // Top info bar
                    cv.roundRect(vx + padX, topY, vw - padX * 2, 52, 10, withAlpha('#000000', 0.72));
                    cv.text(clipText(cv, p.item.Name, 24, isFs ? 720 : 840, { font: 'bold' }), vx + padX + 18, topY + 33, 24, '#ffffff', { font: 'bold' });
                    const scaleLbl = scaleMode === 'fill' ? 'FILL' : scaleMode === 'zoom' ? 'ZOOM' : 'FIT';
                    const metaRight = p.errorMsg
                        ? clipText(cv, p.errorMsg, 17, 460)
                        : ((p.fps ? (p.fps + ' fps · ') : '') + scaleLbl + ' · Audio: ' + p.audioBackend);
                    const rightEdge = isFs && cv.own ? (vx + vw - padX - 308) : (vx + vw - padX - 18);
                    cv.text(metaRight, rightEdge, topY + 32, 18, p.errorMsg ? AMBER : JF_CYAN, { align: 'right', font: 'num' });
                    if (isFs && cv.own) {
                        G.button(cv, t, vx + vw - padX - 294, topY + 8, 144, 36, hideLeft ? 'Left Bar: Off' : 'Left Bar: On', () => {
                            settings.set('hideLeftBar', !hideLeft, 'user');
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsLeftBar', color: hideLeft ? GREEN : null });
                        G.button(cv, t, vx + vw - padX - 140, topY + 8, 130, 36, 'Exit Full', () => {
                            state.fullscreen = false;
                            state.osdVisible = true;
                            state.osdAt = Date.now();
                            kick();
                        }, { key: 'fsExitTop', color: AMBER });
                    }

                    // Bottom transport bar
                    const oy = vy + vh - 122;
                    cv.roundRect(vx + padX, oy, vw - padX * 2, 112, 12, withAlpha('#050810', 0.84));
                    cv.strokeRoundRect(vx + padX, oy, vw - padX * 2, 112, 12, 1, withAlpha('#ffffff', 0.16));
                    drawTransportControls(cv, t, p, vx + padX + 20, oy + 14, vw - padX * 2 - 40);
                }
                return;
            }

            /* ---- Audio / Driving Mode / Queue View ---- */
            const leftW = state.showQueue ? 920 : 1000;
            const titleText = p.drivingLocked ? 'Audio Driving Mode (Video Paused for Safety)'
                : p.audioOnly && player.isVideoItem(p.item) ? 'Now Playing (Audio Only)'
                : 'Now Playing';
            G.panel(cv, t, 24, 44, leftW, fullH, titleText);

            if (p.drivingLocked) {
                cv.roundRect(44, 94, leftW - 40, 42, 8, withAlpha(AMBER, 0.18));
                cv.strokeRoundRect(44, 94, leftW - 40, 42, 8, 1.5, AMBER);
                cv.text('VEHICLE MOVING (' + Math.round(parked.speed() || 0) + ' km/h) — Video paused, audio continues', 64, 121, 19, AMBER, { font: 'bold' });
            }

            const topOff = p.drivingLocked ? 150 : 104;
            const artSize = Math.min(204, fullH - topOff - 126);
            drawPoster(cv, t, p.item, 48, topOff, artSize, artSize, 14);

            const infoX = 48 + artSize + 28;
            const infoW = leftW - (infoX - 24) - 24;
            cv.text(clipText(cv, p.item.Name, 34, infoW, { font: 'bold' }), infoX, topOff + 42, 34, t.text, { font: 'bold' });
            cv.text(clipText(cv, itemSubtitle(p.item), 22, infoW), infoX, topOff + 78, 22, JF_CYAN);
            if (p.errorMsg) {
                cv.text(clipText(cv, p.errorMsg, 18, infoW), infoX, topOff + 108, 18, RED);
            } else {
                const sub2 = (p.simulated ? 'DEMO PLAYBACK' : ('STREAM · AUDIO: ' + p.audioBackend.toUpperCase())) +
                    ' · Track ' + (p.queueIndex + 1) + ' of ' + Math.max(1, p.queue.length);
                cv.text(sub2, infoX, topOff + 108, 17, t.dim, { font: 'bold' });
            }

            // Live 60 fps audio spectrum visualizer bars
            const visY = topOff + 128;
            const visH = Math.max(46, artSize - 128);
            const bars = 24;
            const bw = Math.floor((infoW - (bars - 1) * 6) / bars);
            const nowT = Date.now() / 160;
            for (let i = 0; i < bars; i++) {
                const amp = p.state === 'playing'
                    ? (0.18 + 0.82 * Math.abs(Math.sin(nowT * (0.7 + (i % 5) * 0.14) + i * 0.65)))
                    : 0.12;
                const bh = Math.max(6, visH * amp);
                const col = i < bars * 0.5 ? JF_CYAN : JF_PURPLE;
                cv.roundRect(infoX + i * (bw + 6), visY + visH - bh, bw, bh, 3, withAlpha(col, p.state === 'playing' ? 0.85 : 0.28));
            }

            // Bottom transport controls inside left panel
            drawTransportControls(cv, t, p, 44, 44 + fullH - 118, leftW - 40);

            // Right panel: Up Next Queue
            const qx = 24 + leftW + 20;
            const qw = 1552 - leftW - 20;
            G.panel(cv, t, qx, 44, qw, fullH, 'Up Next (' + p.queue.length + ')');
            const qList = p.queue.slice(0, 7);
            qList.forEach((qi, idx) => {
                const ry = 100 + idx * 54;
                if (ry + 48 > 44 + fullH - 12) return;
                const active = idx === p.queueIndex;
                cv.roundRect(qx + 16, ry, qw - 32, 46, 8, active ? withAlpha(JF_CYAN, 0.22) : withAlpha('#ffffff', 0.04));
                cv.strokeRoundRect(qx + 16, ry, qw - 32, 46, 8, active ? 1.5 : 1, active ? JF_CYAN : withAlpha('#ffffff', 0.08));
                cv.text(String(idx + 1), qx + 32, ry + 30, 18, active ? JF_CYAN : t.dim, { font: 'num' });
                cv.text(clipText(cv, qi.Name, 19, qw - 140, { font: active ? 'bold' : 'label' }), qx + 62, ry + 30, 19, active ? t.text : t.dim, { font: active ? 'bold' : 'label' });
                cv.text(fmtDuration(qi.RunTimeTicks), qx + qw - 28, ry + 30, 16, t.dim, { align: 'right', font: 'num' });
                if (cv.own) {
                    cv.target(qx + 16, ry, qw - 32, 46, () => {
                        startPlayItem(qi, { queue: p.queue, index: idx, audioOnly: player.userAudioOnly });
                    }, 'qitem:' + idx, 8);
                }
            });
        }

        function drawTransportControls(cv, t, p, x, y, w) {
            // Interactive Seek Bar (pixel-exact touch tap/drag via ctx.onTouch + rotary fallback targets)
            const barX = x + 90, barW = w - 180, barY = y + 12;
            const liveFrac = p.durationSec > 0 ? G.clamp(p.positionSec / p.durationSec, 0, 1) : 0;
            const frac = state.scrubFrac !== null ? state.scrubFrac : liveFrac;
            const shownSec = state.scrubFrac !== null ? Math.round(state.scrubFrac * p.durationSec) : p.positionSec;
            state.seekBarRect = p.durationSec > 0 ? { x: barX, y: barY - 18, w: barW, h: 46 } : null;

            cv.text(fmtTime(shownSec), x, y + 22, 20, state.scrubFrac !== null ? JF_CYAN : t.text, { font: 'num' });
            cv.text(fmtTime(p.durationSec), x + w, y + 22, 20, t.dim, { align: 'right', font: 'num' });
            cv.roundRect(barX, barY, barW, 10, 5, withAlpha('#ffffff', 0.2));
            cv.roundRect(barX, barY, Math.max(8, barW * frac), 10, 5, JF_CYAN);
            cv.circle(barX + barW * frac, barY + 5, state.scrubFrac !== null ? 12 : 9, '#ffffff');
            // Rotary fallback targets (touch gestures are handled pixel-accurately by ctx.onTouch above)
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

            // Transport buttons row
            const by = y + 46, bh = 46;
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
                    btns.push({
                        k: 'trScale',
                        lbl: scaleLbl,
                        w: 132,
                        color: sm !== 'fit' ? GREEN : null,
                        run: () => cycleVideoScale(),
                    });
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
                btns.push({ k: 'trStop', lbl: 'Stop', w: 84, color: RED, run: () => { state.fullscreen = false; player.stop(); } });

                const totalW = btns.reduce((a, b) => a + b.w, 0) + (btns.length - 1) * 10;
                let bx = x + Math.max(0, (w - totalW) / 2);
                btns.forEach((b) => {
                    G.button(cv, t, bx, by, b.w, bh, b.lbl, b.run, { key: b.k, primary: b.primary, color: b.color, busy: b.busy });
                    bx += b.w + 10;
                });
            }
        }

        /* ---------------- Tab 4: Connect (QR Phone Setup + Quick Connect + Manual) ---------------- */
        function drawConnect(cv, t) {
            const fullH = 468 + ex;
            const d = cfg.data;
            const signed = cfg.isAuthenticated();

            // Left panel: Connection Status & Manual Keyboard Sign-in
            G.panel(cv, t, 24, 44, 920, fullH, 'Jellyfin Server & Account');

            // Status card
            const stCol = signed ? GREEN : isDemoMode() ? AMBER : RED;
            cv.roundRect(44, 96, 880, 68, 10, withAlpha(stCol, 0.14));
            cv.strokeRoundRect(44, 96, 880, 68, 10, 1.5, withAlpha(stCol, 0.65));
            const stHead = signed ? ('Connected: ' + (d.username || 'User') + ' @ ' + (d.serverName || d.serverUrl))
                : isDemoMode() ? 'Demo Mode Active — Connect your Jellyfin server below'
                : 'Not Connected — Configure Server URL & Sign In';
            cv.text(clipText(cv, stHead, 22, 840, { font: 'bold' }), 64, 126, 22, stCol, { font: 'bold' });
            const subLine = state.authMsg || (signed ? d.serverUrl : 'Scan QR on the right with your phone, use Quick Connect, or type below');
            cv.text(clipText(cv, subLine, 17, 840), 64, 152, 17, t.dim);

            // Manual input rows (tap to open on-screen keyboard)
            const fields = [
                { k: 'fldUrl', label: 'Server URL', val: state.manualUrl || '(tap to enter http://ip:8096)', mode: 'url', mask: false, set: (v) => { state.manualUrl = v; } },
                { k: 'fldUser', label: 'Username', val: state.manualUser || '(tap to enter)', mode: 'text', mask: false, set: (v) => { state.manualUser = v; } },
                { k: 'fldPass', label: 'Password', val: state.manualPass ? state.manualPass.replace(/./g, '*') : '(optional / tap to enter)', mode: 'text', mask: true, set: (v) => { state.manualPass = v; } },
            ];
            fields.forEach((f, i) => {
                const fy = 180 + i * 56;
                cv.roundRect(44, fy, 880, 46, 8, withAlpha('#ffffff', 0.05));
                cv.strokeRoundRect(44, fy, 880, 46, 8, 1, withAlpha('#ffffff', 0.12));
                cv.text(f.label, 64, fy + 30, 19, t.dim, { font: 'bold' });
                cv.text(clipText(cv, f.val, 20, 620), 904, fy + 30, 20, t.text, { align: 'right' });
                if (cv.own) {
                    cv.target(44, fy, 880, 46, () => {
                        ctx.sheet(keyboardSheet({
                            title: f.label,
                            initial: f.k === 'fldUrl' ? state.manualUrl : f.k === 'fldUser' ? state.manualUser : state.manualPass,
                            mode: f.mode,
                            mask: f.mask,
                            doneLabel: 'Save',
                            onDone: (val) => { f.set(val); kick(); },
                        }));
                    }, f.k, 8);
                }
            });

            // Action buttons
            if (cv.own) {
                const ay = 362;
                G.button(cv, t, 44, ay, 196, 44, 'Sign In', () => manualSignIn(), { key: 'btnSignIn', primary: true, color: JF_CYAN, busy: state.authBusy });
                G.button(cv, t, 254, ay, 214, 44, 'Quick Connect', () => startQuickConnect(), { key: 'btnQc', color: JF_PURPLE, busy: state.authBusy });
                if (signed) {
                    G.button(cv, t, 482, ay, 156, 44, 'Sign Out', () => {
                        stopQuickConnect();
                        cfg.signOut();
                        state.authMsg = 'Signed out';
                        art.clear();
                        loadHome();
                    }, { key: 'btnSignOut', color: RED });
                }
                const demoOn = settings.get('demo') === 'on';
                G.button(cv, t, 652, ay, 272, 44, demoOn ? 'Demo Mode: ON' : 'Switch to Demo', () => {
                    settings.set('demo', demoOn ? 'auto' : 'on', 'user');
                }, { key: 'btnDemo', color: demoOn ? AMBER : null });
            }

            // MGU Runtime / Toolchain & Uplink Diagnostics bar at bottom of left panel
            const dy = 44 + fullH - 84;
            cv.fillRect(44, dy - 8, 880, 1, withAlpha(t.text, 0.14));
            const up = uplink.summary();
            cv.text(clipText(cv, up.label, 18, 880, { font: 'bold' }), 44, dy + 18, 18, up.online ? GREEN : RED, { font: 'bold' });
            const tools = player.tools;
            const decTxt = tools.ffmpeg ? 'Decoder: FFmpeg + WASM' : 'Decoder: WASM H.264 (Built-in)';
            const audTxt = 'Audio: ' + (tools.bmwAudio ? 'BMW MediaPlayer' : tools.ffmpegPulse ? 'Pulse' : tools.pacat ? 'pacat' : tools.ffmpegAlsa ? 'ALSA' : tools.aplay ? 'aplay' : 'PC preview');
            const gpuVid = ctx.display && ctx.display.hasVideo && ctx.display.hasVideo() ? 'GPU Video: READY' : 'GPU Video: STANDBY';
            cv.text(decTxt + '   ·   ' + audTxt + '   ·   ' + gpuVid, 44, dy + 44, 17, (tools.bmwAudio || tools.ffmpeg) ? GREEN : JF_CYAN, { font: 'bold' });
            cv.text('Config: ' + clipText(cv, cfg.file, 15, 880), 44, dy + 68, 15, t.dim);

            // Right panel: Phone QR Web Setup + Quick Connect Code Display
            G.panel(cv, t, 964, 44, 612, fullH, 'Phone Setup (QR) & Quick Connect');

            if (state.qcCode) {
                // Big Quick Connect 6-digit code display
                cv.roundRect(988, 100, 564, 150, 12, withAlpha(JF_PURPLE, 0.16));
                cv.strokeRoundRect(988, 100, 564, 150, 12, 2, JF_PURPLE);
                cv.text('JELLYFIN QUICK CONNECT CODE', 1270, 134, 18, JF_PURPLE, { align: 'center', font: 'bold' });
                const spaced = state.qcCode.split('').join(' ');
                cv.text(spaced, 1270, 198, 56, '#ffffff', { align: 'center', font: 'num' });
                cv.text('Approve this code in Jellyfin -> Settings -> Quick Connect', 1270, 232, 17, t.dim, { align: 'center' });
                if (cv.own) {
                    G.button(cv, t, 1170, 266, 200, 42, 'Cancel Code', () => { stopQuickConnect(); kick(); }, { key: 'qcCancel', color: RED });
                }
            } else if (state.qrMatrix && setupServer.running) {
                // Draw crisp QR code on white quiet-zone pad
                const qm = state.qrMatrix;
                const box = 196;
                const pad = 12;
                const cell = (box - 2 * pad) / qm.size;
                const qx = 990, qy = 100;
                cv.roundRect(qx, qy, box, box, 10, '#ffffff');
                for (let my = 0; my < qm.size; my++) {
                    for (let mx = 0; mx < qm.size; mx++) {
                        if (qm.get(mx, my)) {
                            cv.fillRect(qx + pad + mx * cell, qy + pad + my * cell, Math.ceil(cell), Math.ceil(cell), '#000000');
                        }
                    }
                }
                const tx = qx + box + 24;
                cv.text('Scan with Phone', tx, qy + 30, 24, t.text, { font: 'bold' });
                cv.text('Connect phone to car Wi-Fi', tx, qy + 62, 18, t.dim);
                cv.text('or same LAN, then open:', tx, qy + 88, 18, t.dim);
                cv.text(clipText(cv, state.qrUrl, 19, 340, { font: 'bold' }), tx, qy + 124, 19, JF_CYAN, { font: 'bold' });
                cv.text('Enter Jellyfin URL & login', tx, qy + 160, 17, t.dim);
                cv.text('in your phone browser.', tx, qy + 184, 17, t.dim);
            } else {
                cv.text(setupServer.error ? ('Setup server error: ' + setupServer.error) : 'Phone setup server disabled in Settings', 1270, 200, 19, AMBER, { align: 'center' });
            }

            // Recent Servers list at bottom of right panel
            cv.fillRect(988, 314, 564, 1, withAlpha(t.text, 0.14));
            const svY = 342;
            cv.text('Saved Servers', 988, svY, 19, t.dim, { font: 'bold' });
            const saved = cfg.data.savedServers.slice(0, 3);
            if (!saved.length) {
                cv.text('No saved servers yet', 988, svY + 34, 17, t.dim);
            } else {
                saved.forEach((sv, idx) => {
                    const ry = svY + 14 + idx * 42;
                    if (ry + 36 > 44 + fullH - 8) return;
                    cv.roundRect(988, ry, 564, 36, 8, withAlpha('#ffffff', 0.05));
                    cv.text(clipText(cv, (sv.name || sv.url) + '  (' + sv.url + ')', 17, 530), 1004, ry + 24, 17, t.text);
                    if (cv.own) {
                        cv.target(988, ry, 564, 36, () => { state.manualUrl = sv.url; kick(); }, 'savedSrv:' + idx, 8);
                    }
                });
            }
        }

        /* ---------------- Main 60 fps Render Loop ---------------- */
        loopHandle = ctx.loop('MAIN', 10, () => {
            // Update parked-only driving safety gate every tick
            const parkedOnly = settings.get('parkedOnly') !== false;
            player.setDrivingState(parked.moving(), parkedOnly);

            const t = ctx.theme();
            const isCinemaFs = !!(page === 3 && state.fullscreen && player.item && player.state !== 'idle' && !player.audioOnly && player.isVideoItem(player.item) && !state.showQueue);
            const cv = ctx.canvas(1600, 520).clear(isCinemaFs ? '#000000' : t.bg);
            ex = G.pageBottom(cv) - G.BOTTOM;

            state.seekBarRect = null;
            const badges = [];
            if (isDemoMode()) badges.push({ text: 'DEMO', color: AMBER });
            else if (cfg.isAuthenticated()) badges.push({ text: 'LIVE', color: GREEN });
            else badges.push({ text: 'OFFLINE', color: RED });

            if (player.drivingLocked) badges.push({ text: 'AUDIO ONLY', color: AMBER });
            else if (player.state === 'playing') badges.push({ text: 'PLAYING', color: JF_CYAN });

            if (isCinemaFs) {
                cv.fullscreen = true;
                cv.hideLeftBar = settings.get('hideLeftBar') !== false;
            } else {
                G.frame(cv, t, PAGES, page, badges);
            }

            if (page === 0) drawHome(cv, t);
            else if (page === 1) drawLibrary(cv, t);
            else if (page === 2) drawSearch(cv, t);
            else if (page === 3) drawPlayer(cv, t);
            else drawConnect(cv, t);

            dirty = false;
            return ui.image('MAIN_GFX', cv);
        });
    },
});
