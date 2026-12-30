'use strict';
/**
 * demo.js - Built-in rich Demo Jellyfin library for Mordfin.
 *
 * Used automatically when no Jellyfin server is signed in yet (or when settings.demo === 'on'),
 * so users can explore Home, Movies, TV Shows (Seasons/Episodes), Music (Albums/Tracks),
 * Search, Player, and Parked-Only driving mode in the PC emulator or on the car immediately.
 */
const TICKS = 10000000;

const VIEWS = [
    { Id: 'demo-movies', Name: 'Movies', CollectionType: 'movies', Type: 'CollectionFolder', _demo: true, _accent: '#00a4dc', _count: 4 },
    { Id: 'demo-shows', Name: 'TV Shows', CollectionType: 'tvshows', Type: 'CollectionFolder', _demo: true, _accent: '#aa5cc3', _count: 2 },
    { Id: 'demo-music', Name: 'Music', CollectionType: 'music', Type: 'CollectionFolder', _demo: true, _accent: '#2fd27a', _count: 3 },
];

const MOVIES = [
    {
        Id: 'demo-m1', Name: 'Autobahn Midnight', Type: 'Movie', MediaType: 'Video', ParentId: 'demo-movies',
        ProductionYear: 2024, CommunityRating: 8.4, OfficialRating: 'PG-13',
        RunTimeTicks: 6420 * TICKS, Genres: ['Action', 'Motorsport'],
        Overview: 'A late-night grand tourer run from Munich to the Stelvio Pass shot in 4K HDR.',
        UserData: { PlaybackPositionTicks: 1840 * TICKS, PlayedPercentage: 28, IsFavorite: true },
        _demo: true, _color: '#1b4f8a', _tag: '4K HDR',
    },
    {
        Id: 'demo-m2', Name: 'Ring of Steel: Nurburgring', Type: 'Movie', MediaType: 'Video', ParentId: 'demo-movies',
        ProductionYear: 2023, CommunityRating: 8.7, OfficialRating: 'PG',
        RunTimeTicks: 5400 * TICKS, Genres: ['Documentary', 'Racing'],
        Overview: 'Behind the scenes of a 24-hour endurance team preparing through Eifel rain and fog.',
        UserData: { PlaybackPositionTicks: 0, PlayedPercentage: 0, IsFavorite: false },
        _demo: true, _color: '#7a1c28', _tag: '1080p',
    },
    {
        Id: 'demo-m3', Name: 'Alpine Horizon', Type: 'Movie', MediaType: 'Video', ParentId: 'demo-movies',
        ProductionYear: 2025, CommunityRating: 7.9, OfficialRating: 'G',
        RunTimeTicks: 4920 * TICKS, Genres: ['Adventure', 'Scenic'],
        Overview: 'High-altitude passes across Austria, Switzerland, and Northern Italy in crisp winter air.',
        UserData: { PlaybackPositionTicks: 0, PlayedPercentage: 0, IsFavorite: false },
        _demo: true, _color: '#1a6066', _tag: '4K',
    },
    {
        Id: 'demo-m4', Name: 'Neon Telemetry', Type: 'Movie', MediaType: 'Video', ParentId: 'demo-movies',
        ProductionYear: 2022, CommunityRating: 8.1, OfficialRating: 'PG-13',
        RunTimeTicks: 7080 * TICKS, Genres: ['Sci-Fi', 'Thriller'],
        Overview: 'An autonomous test engineer discovers hidden patterns in nighttime city traffic grids.',
        UserData: { PlaybackPositionTicks: 420 * TICKS, PlayedPercentage: 6, IsFavorite: true },
        _demo: true, _color: '#5a2b7c', _tag: '1080p',
    },
];

const SHOWS = [
    {
        Id: 'demo-s1', Name: 'Bavarian Garage', Type: 'Series', ParentId: 'demo-shows',
        ProductionYear: 2024, CommunityRating: 8.8, OfficialRating: 'TV-PG', ChildCount: 2,
        Genres: ['Documentary', 'Engineering'],
        Overview: 'Master technicians restore classic inline-six and V8 machines from the ground up.',
        UserData: { IsFavorite: true },
        _demo: true, _color: '#1c5c9e', _tag: '2 SEASONS',
    },
    {
        Id: 'demo-s2', Name: 'Night Shift Grand Tour', Type: 'Series', ParentId: 'demo-shows',
        ProductionYear: 2025, CommunityRating: 8.2, OfficialRating: 'TV-14', ChildCount: 1,
        Genres: ['Travel', 'Motorsport'],
        Overview: 'Three hosts cross Europe after dark using nothing but paper maps and vintage coupes.',
        UserData: { IsFavorite: false },
        _demo: true, _color: '#733b18', _tag: '1 SEASON',
    },
];

const SEASONS = {
    'demo-s1': [
        { Id: 'demo-s1-1', Name: 'Season 1', Type: 'Season', SeriesId: 'demo-s1', IndexNumber: 1, ChildCount: 3, _demo: true, _color: '#1c5c9e' },
        { Id: 'demo-s1-2', Name: 'Season 2', Type: 'Season', SeriesId: 'demo-s1', IndexNumber: 2, ChildCount: 2, _demo: true, _color: '#254a85' },
    ],
    'demo-s2': [
        { Id: 'demo-s2-1', Name: 'Season 1', Type: 'Season', SeriesId: 'demo-s2', IndexNumber: 1, ChildCount: 2, _demo: true, _color: '#733b18' },
    ],
};

const EPISODES = {
    'demo-s1-1': [
        {
            Id: 'demo-e1', Name: 'S58 Teardown & Blueprint', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s1', SeriesName: 'Bavarian Garage', SeasonId: 'demo-s1-1', ParentIndexNumber: 1, IndexNumber: 1,
            RunTimeTicks: 2760 * TICKS, Overview: 'Measuring tolerances and inspecting forged internals.',
            UserData: { PlaybackPositionTicks: 2760 * TICKS, Played: true }, _demo: true, _color: '#1c5c9e',
        },
        {
            Id: 'demo-e2', Name: 'Twin-Scroll Boost Calibration', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s1', SeriesName: 'Bavarian Garage', SeasonId: 'demo-s1-1', ParentIndexNumber: 1, IndexNumber: 2,
            RunTimeTicks: 2940 * TICKS, Overview: 'Dyno pulls and thermal management on the test bench.',
            UserData: { PlaybackPositionTicks: 920 * TICKS, PlayedPercentage: 31 }, _demo: true, _color: '#1c5c9e',
        },
        {
            Id: 'demo-e3', Name: 'Chassis Alignment & Shakedown', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s1', SeriesName: 'Bavarian Garage', SeasonId: 'demo-s1-1', ParentIndexNumber: 1, IndexNumber: 3,
            RunTimeTicks: 3120 * TICKS, Overview: 'Corner balancing and first wet laps at the proving ground.',
            UserData: { PlaybackPositionTicks: 0 }, _demo: true, _color: '#1c5c9e',
        },
    ],
    'demo-s1-2': [
        {
            Id: 'demo-e4', Name: 'E39 M5 Restoration Part 1', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s1', SeriesName: 'Bavarian Garage', SeasonId: 'demo-s1-2', ParentIndexNumber: 2, IndexNumber: 1,
            RunTimeTicks: 3000 * TICKS, Overview: 'Sourcing original S62 parts and refreshing the VANOS.',
            UserData: { PlaybackPositionTicks: 0 }, _demo: true, _color: '#254a85',
        },
        {
            Id: 'demo-e5', Name: 'E39 M5 Restoration Part 2', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s1', SeriesName: 'Bavarian Garage', SeasonId: 'demo-s1-2', ParentIndexNumber: 2, IndexNumber: 2,
            RunTimeTicks: 3180 * TICKS, Overview: 'First cold start and delivery drive across Bavaria.',
            UserData: { PlaybackPositionTicks: 0 }, _demo: true, _color: '#254a85',
        },
    ],
    'demo-s2-1': [
        {
            Id: 'demo-e6', Name: 'Munich to Como by Dawn', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s2', SeriesName: 'Night Shift Grand Tour', SeasonId: 'demo-s2-1', ParentIndexNumber: 1, IndexNumber: 1,
            RunTimeTicks: 2880 * TICKS, Overview: 'Midnight departure over the Brenner Pass.',
            UserData: { PlaybackPositionTicks: 0 }, _demo: true, _color: '#733b18',
        },
        {
            Id: 'demo-e7', Name: 'Coastal Switchbacks', Type: 'Episode', MediaType: 'Video',
            SeriesId: 'demo-s2', SeriesName: 'Night Shift Grand Tour', SeasonId: 'demo-s2-1', ParentIndexNumber: 1, IndexNumber: 2,
            RunTimeTicks: 2700 * TICKS, Overview: 'Amalfi tunnels and espresso stops at sunrise.',
            UserData: { PlaybackPositionTicks: 0 }, _demo: true, _color: '#733b18',
        },
    ],
};

const ALBUMS = [
    {
        Id: 'demo-a1', Name: 'Night Drive Synth', Type: 'MusicAlbum', ParentId: 'demo-music',
        AlbumArtist: 'Kavinsky & Friends', ProductionYear: 2024, ChildCount: 4,
        Overview: 'Crisp analog synthwave curated for late-night highway cruising.',
        _demo: true, _color: '#6b278f', _tag: 'FLAC',
    },
    {
        Id: 'demo-a2', Name: 'Munich Lo-Fi Sessions', Type: 'MusicAlbum', ParentId: 'demo-music',
        AlbumArtist: 'Isar Beats', ProductionYear: 2025, ChildCount: 3,
        Overview: 'Warm instrumental beats for city traffic and chill evening commutes.',
        _demo: true, _color: '#1f6f54', _tag: '320K',
    },
    {
        Id: 'demo-a3', Name: 'Trackday Adrenaline', Type: 'MusicAlbum', ParentId: 'demo-music',
        AlbumArtist: 'Apex Collective', ProductionYear: 2023, ChildCount: 3,
        Overview: 'High-tempo electronic and rock tracks built for spirited drives.',
        _demo: true, _color: '#8f2424', _tag: 'FLAC',
    },
];

const TRACKS = {
    'demo-a1': [
        { Id: 'demo-t1', Name: 'Headlights on A9', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a1', Album: 'Night Drive Synth', AlbumArtist: 'Kavinsky & Friends', Artists: ['Kavinsky & Friends'], IndexNumber: 1, RunTimeTicks: 245 * TICKS, _demo: true, _color: '#6b278f' },
        { Id: 'demo-t2', Name: 'Turbocharged Horizon', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a1', Album: 'Night Drive Synth', AlbumArtist: 'Kavinsky & Friends', Artists: ['Kavinsky & Friends'], IndexNumber: 2, RunTimeTicks: 218 * TICKS, _demo: true, _color: '#6b278f' },
        { Id: 'demo-t3', Name: 'Amber Cluster Glow', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a1', Album: 'Night Drive Synth', AlbumArtist: 'Kavinsky & Friends', Artists: ['Kavinsky & Friends'], IndexNumber: 3, RunTimeTicks: 262 * TICKS, _demo: true, _color: '#6b278f' },
        { Id: 'demo-t4', Name: 'Last Exit Before Dawn', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a1', Album: 'Night Drive Synth', AlbumArtist: 'Kavinsky & Friends', Artists: ['Kavinsky & Friends'], IndexNumber: 4, RunTimeTicks: 301 * TICKS, _demo: true, _color: '#6b278f' },
    ],
    'demo-a2': [
        { Id: 'demo-t5', Name: 'Rain on Panorama Roof', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a2', Album: 'Munich Lo-Fi Sessions', AlbumArtist: 'Isar Beats', Artists: ['Isar Beats'], IndexNumber: 1, RunTimeTicks: 194 * TICKS, _demo: true, _color: '#1f6f54' },
        { Id: 'demo-t6', Name: 'Marienplatz Dusk', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a2', Album: 'Munich Lo-Fi Sessions', AlbumArtist: 'Isar Beats', Artists: ['Isar Beats'], IndexNumber: 2, RunTimeTicks: 210 * TICKS, _demo: true, _color: '#1f6f54' },
        { Id: 'demo-t7', Name: 'Coffee at Olympiapark', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a2', Album: 'Munich Lo-Fi Sessions', AlbumArtist: 'Isar Beats', Artists: ['Isar Beats'], IndexNumber: 3, RunTimeTicks: 228 * TICKS, _demo: true, _color: '#1f6f54' },
    ],
    'demo-a3': [
        { Id: 'demo-t8', Name: 'Redline Launch', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a3', Album: 'Trackday Adrenaline', AlbumArtist: 'Apex Collective', Artists: ['Apex Collective'], IndexNumber: 1, RunTimeTicks: 204 * TICKS, _demo: true, _color: '#8f2424' },
        { Id: 'demo-t9', Name: 'Karussell Apex', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a3', Album: 'Trackday Adrenaline', AlbumArtist: 'Apex Collective', Artists: ['Apex Collective'], IndexNumber: 2, RunTimeTicks: 236 * TICKS, _demo: true, _color: '#8f2424' },
        { Id: 'demo-t10', Name: 'Checkered Flag', Type: 'Audio', MediaType: 'Audio', AlbumId: 'demo-a3', Album: 'Trackday Adrenaline', AlbumArtist: 'Apex Collective', Artists: ['Apex Collective'], IndexNumber: 3, RunTimeTicks: 252 * TICKS, _demo: true, _color: '#8f2424' },
    ],
};

function allPlayableAndBrowsable() {
    let all = MOVIES.concat(SHOWS, ALBUMS);
    Object.keys(EPISODES).forEach((k) => { all = all.concat(EPISODES[k]); });
    Object.keys(TRACKS).forEach((k) => { all = all.concat(TRACKS[k]); });
    return all;
}

const DemoProvider = {
    getViews: () => Promise.resolve(VIEWS.slice()),
    getResume: () => Promise.resolve([MOVIES[0], EPISODES['demo-s1-1'][1], MOVIES[3]]),
    getNextUp: () => Promise.resolve([EPISODES['demo-s1-1'][1], EPISODES['demo-s1-1'][2], EPISODES['demo-s2-1'][0]]),
    getLatest: () => Promise.resolve([MOVIES[2], MOVIES[0], SHOWS[0], ALBUMS[0], ALBUMS[1], MOVIES[1]]),
    getItems: (opts) => {
        opts = opts || {};
        if (opts.parentId === 'demo-movies') return Promise.resolve({ items: MOVIES.slice(), total: MOVIES.length });
        if (opts.parentId === 'demo-shows') return Promise.resolve({ items: SHOWS.slice(), total: SHOWS.length });
        if (opts.parentId === 'demo-music') return Promise.resolve({ items: ALBUMS.slice(), total: ALBUMS.length });
        if (TRACKS[opts.parentId]) return Promise.resolve({ items: TRACKS[opts.parentId].slice(), total: TRACKS[opts.parentId].length });
        return Promise.resolve({ items: MOVIES.slice(), total: MOVIES.length });
    },
    getSeasons: (seriesId) => Promise.resolve((SEASONS[seriesId] || []).slice()),
    getEpisodes: (seriesId, seasonId) => Promise.resolve((EPISODES[seasonId] || []).slice()),
    search: (term) => {
        const q = String(term || '').trim().toLowerCase();
        if (!q) return Promise.resolve({ items: [], total: 0 });
        const hits = allPlayableAndBrowsable().filter((it) => {
            const hay = [it.Name, it.SeriesName, it.Album, it.AlbumArtist, (it.Genres || []).join(' ')].join(' ').toLowerCase();
            return hay.indexOf(q) >= 0;
        });
        return Promise.resolve({ items: hits, total: hits.length });
    },
};

module.exports = { DemoProvider };
