/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    RANK_CATEGORIES as RANK_CATEGORIES_FOR_TEST,
    categoryLabel as categoryLabelForTest,
} from '../../utils/rank-badge-data.js';

const game = vi.hoisted(() => ({
    mode: 'off',
    steam: false,
    steamMark: false,
    preferStandard: false,
    xpTracker: true,
    saved: {},
    wsHandlers: {},
    settingWatchers: [],
    classHandlers: [],
    response: { status: 200, text: '' },
    requests: [],
    // Set to a pending promise to hold the sprite sheets unresolved
    spriteGate: null,
    // Steam board type -> {category: last recorded ms}, what the XP tracker reports
    recorded: {},
    // Listeners for a sync pull that brought XP readings in
    pullListeners: [],
}));

vi.mock('./leaderboard-xp-tracker.js', () => ({
    leaderboardXPTracker: {
        getBoardRecordTimes: (type) => game.recorded[type] ?? {},
        onPulledHistory: (listener) => {
            game.pullListeners.push(listener);
            return () => {
                game.pullListeners = game.pullListeners.filter((fn) => fn !== listener);
            };
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key) =>
            key === 'leaderboardRankBadgesSteam'
                ? game.steam
                : key === 'leaderboardRankBadgesSteamMark'
                  ? game.steamMark
                  : key === 'leaderboardRankBadgesPreferStandard'
                    ? game.preferStandard
                    : key === 'leaderboardXPTracker'
                      ? game.xpTracker
                      : game.mode,
        onSettingChange: (key, callback) => {
            game.settingWatchers.push(callback);
            return () => {
                game.settingWatchers = game.settingWatchers.filter((cb) => cb !== callback);
            };
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => game.saved[key] ?? fallback,
        tryGet: async (key) =>
            game.saved[key] === undefined
                ? { found: false, value: null }
                : { found: true, value: structuredClone(game.saved[key]) },
        set: async (key, value) => {
            game.saved[key] = structuredClone(value);
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char1' } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, classes, callback) => {
            game.classHandlers.push(callback);
            return () => {
                game.classHandlers = game.classHandlers.filter((cb) => cb !== callback);
            };
        },
    },
}));
vi.mock('../sync/gist-client.js', () => ({
    httpRequest: async (options) => {
        game.requests.push(options);
        return game.response;
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({
    default: {
        getSpriteUrl: async (key) => {
            if (game.spriteGate) await game.spriteGate;
            if (game.spritesDown) return null;
            return `/static/${key}.svg`;
        },
    },
}));

const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const { leaderboardRankBadges, describeEntries, RANK_SERVER_INTERVAL_MS } =
    await import('./leaderboard-rank-badges.js');

const serverBody = (leaderboardType, rows, receivedAt = new Date().toISOString()) =>
    JSON.stringify({
        schemaVersion: 1,
        leaderboardType,
        categories: { milking: { receivedAt, rows } },
    });

const nameEl = (name, parent = document.body) => {
    const el = document.createElement('span');
    el.className = 'CharacterName_name__abc';
    el.setAttribute('data-name', name);
    el.textContent = name;
    parent.appendChild(el);
    return el;
};

const badges = () => [...document.querySelectorAll('[data-toolasha-rank-badge]')];
const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('leaderboard rank badges', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-30T12:00:00Z'));
        game.mode = 'off';
        game.steam = false;
        game.steamMark = false;
        game.preferStandard = false;
        game.saved = {};
        game.wsHandlers = {};
        game.settingWatchers = [];
        game.classHandlers = [];
        game.requests = [];
        game.spriteGate = null;
        game.spritesDown = false;
        game.recorded = {};
        game.pullListeners = [];
        game.response = { status: 200, text: serverBody('standard', [{ characterName: 'Alice', rank: 3 }]) };
        document.body.innerHTML = '';
        document.head.innerHTML = '';
    });

    afterEach(() => {
        leaderboardRankBadges.cleanup();
        leaderboardRankBadges.resetRecordForTests();
        vi.useRealTimers();
    });

    test('Off registers nothing, fetches nothing and draws nothing', async () => {
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        await vi.advanceTimersByTimeAsync(RANK_SERVER_INTERVAL_MS * 3);

        expect(game.wsHandlers.leaderboard_updated).toBeUndefined();
        expect(game.classHandlers).toHaveLength(0);
        expect(game.requests).toHaveLength(0);
        expect(badges()).toHaveLength(0);
        expect(document.getElementById('toolasha-rank-badge-style')).toBeNull();
        // Only the setting watches exist (type, Steam, mark, prefer-standard, XP tracker), so switching can start it live
        expect(game.settingWatchers).toHaveLength(5);
    });

    test('a failed sprite fetch is asked for again by the next badge drawn', async () => {
        game.mode = 'local';
        game.spritesDown = true;
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();
        expect(el.nextElementSibling.querySelector('use')).toBeNull();

        game.spritesDown = false;
        leaderboardRankBadges.decorate(el);
        await flush();
        expect(el.nextElementSibling.querySelector('use')).not.toBeNull();
    });

    test('a reused name element that switches player gets the new player badge, or none', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: {
                rows: [
                    { name: 'Alice', rank: 7 },
                    { name: 'Bob', rank: 40 },
                ],
            },
        });
        await flush();
        expect(el.nextElementSibling.textContent).toContain('7');

        el.setAttribute('data-name', 'Bob');
        el.textContent = 'Bob';
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        expect(badges()).toHaveLength(1);
        expect(el.nextElementSibling.textContent).toContain('40');

        el.setAttribute('data-name', 'Nobody');
        el.textContent = 'Nobody';
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        expect(badges()).toHaveLength(0);
    });

    test('a board older than the revision already seen for the same view is ignored', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');
        const board = (rank, leaderboardRevision) => ({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboardRevision,
            leaderboard: { rows: [{ name: 'Alice', rank }] },
        });
        game.wsHandlers.leaderboard_updated(board(7, 5));
        await flush();
        await vi.advanceTimersByTimeAsync(60_000);
        game.wsHandlers.leaderboard_updated(board(99, 4));
        await flush();
        expect(el.nextElementSibling.textContent).toContain('7');
        expect(el.nextElementSibling.textContent).not.toContain('99');
    });

    test('Local only draws a badge from a board the player opens, and never fetches', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();

        expect(game.requests).toHaveLength(0);
        const badge = el.nextElementSibling;
        expect(badge.hasAttribute('data-toolasha-rank-badge')).toBe(true);
        expect(badge.getAttribute('data-toolasha-rank-badge')).toBe('rainbow');
        expect(badge.textContent).toBe('7');
        expect(badge.title).toContain('Milking · Standard rank 7 (as of just now)');
        expect(badge.querySelector('use').getAttribute('href')).toBe('/static/skills.svg#milking');
        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Alice', 7]]);
    });

    test('a Collection Points badge draws the chat-icon book', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'collection_points',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 49 }] },
        });
        await flush();

        expect(el.nextElementSibling.querySelector('use').getAttribute('href')).toBe('/static/chatIcons.svg#book');
    });

    test('the two labyrinth boards and fame draw distinct icons', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const icon = async (category) => {
            const el = nameEl(`P_${category}`);
            game.wsHandlers.leaderboard_updated({
                leaderboardCategory: category,
                gameModeFilter: 'standard',
                leaderboard: { rows: [{ name: `P_${category}`, rank: 3 }] },
            });
            await flush();
            return el.nextElementSibling.querySelector('use').getAttribute('href');
        };

        expect(await icon('labyrinth_points')).toBe('/static/misc.svg#labyrinth');
        expect(await icon('labyrinth_depth')).toBe('/static/misc.svg#flag');
        expect(await icon('fame_points')).toBe('/static/chatIcons.svg#holy_supporter');
    });

    test('a badge drawn before the sprite sheets resolve gets its icon when they do, Steam pairs included', async () => {
        // Guild member list report: a Labyrinth Points badge (88, Steam 37) drew the pill and number but no icon
        game.mode = 'local';
        game.steam = true;
        game.steamMark = true;
        let release;
        game.spriteGate = new Promise((resolve) => {
            release = resolve;
        });
        game.saved.rankBoards = {
            'standard|labyrinth_points': { at: Date.now() - 1000, source: 'local', rows: [['AFKANDY', 88]] },
            'steam_standard|labyrinth_points': { at: Date.now() - 1000, source: 'local', rows: [['AFKANDY', 37]] },
            'standard|bestiary_points': { at: Date.now() - 1000, source: 'local', rows: [['Other', 12]] },
        };
        const row = document.createElement('div');
        document.body.appendChild(row);
        const afk = nameEl('AFKANDY', row);
        const other = nameEl('Other', row);
        // The singleton keeps resolved sheets for the page's life; start from a fresh page's state
        leaderboardRankBadges.spriteUrls = { skills: null, misc: null, chatIcons: null };
        await leaderboardRankBadges.initialize();
        await flush();

        // Drawn without icons while the sheets are pending: the pill and number only
        expect(afk.nextElementSibling.querySelector('svg')).toBeNull();
        expect(afk.nextElementSibling.textContent).toBe('S37');

        release();
        await flush();
        expect(afk.nextElementSibling.querySelector('use').getAttribute('href')).toBe('/static/misc.svg#labyrinth');
        expect(other.nextElementSibling.querySelector('use').getAttribute('href')).toBe('/static/misc.svg#combat');

        // Preferring the standard rank switches to 88 and keeps the icon
        game.preferStandard = true;
        leaderboardRankBadges.applyPresentation();
        await flush();
        const badge = afk.nextElementSibling;
        expect(badge.textContent).toBe('88');
        expect(badge.querySelector('use').getAttribute('href')).toBe('/static/misc.svg#labyrinth');
    });

    test('a save keeps boards another tab or a sync pull stored meanwhile, and badges them', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const bob = nameEl('Bob');
        // Written straight to storage after this tab loaded, as a second tab or a sync pull does
        game.saved.rankBoards = { 'ironcow|milking': { at: Date.now() - 1000, source: 'local', rows: [['Bob', 4]] } };

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();

        expect(Object.keys(game.saved.rankBoards).sort()).toEqual(['ironcow|milking', 'standard|milking']);
        expect(bob.nextElementSibling.textContent).toBe('4');
    });

    test('a cache that cannot be read is not overwritten by the next board', async () => {
        game.mode = 'local';
        game.saved.rankBoards = { 'standard|foraging': { at: Date.now(), source: 'local', rows: [['Zed', 9]] } };
        const storage = (await import('../../core/storage.js')).default;
        const tryGet = storage.tryGet;
        storage.tryGet = async () => null;
        try {
            await leaderboardRankBadges.initialize();
            game.wsHandlers.leaderboard_updated({
                leaderboardCategory: 'milking',
                gameModeFilter: 'standard',
                leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
            });
            await flush();
        } finally {
            storage.tryGet = tryGet;
        }

        expect(Object.keys(game.saved.rankBoards)).toEqual(['standard|foraging']);
    });

    test('a future-dated stored board does not outrank a board captured after the load', async () => {
        game.mode = 'local';
        game.saved.rankBoards = {
            'standard|milking': { at: Date.now() + 3 * 86400000, source: 'local', rows: [['Old', 1]] },
        };
        await leaderboardRankBadges.initialize();
        await vi.advanceTimersByTimeAsync(1000);

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();
        await vi.advanceTimersByTimeAsync(1000);
        await flush();

        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Alice', 7]]);
        expect(game.saved.rankBoards['standard|milking'].at).toBeLessThanOrEqual(Date.now());
    });

    test('a sync pull landing under the running page redraws badges from the pulled boards', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const alice = nameEl('Alice');
        const bob = nameEl('Bob');
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        expect(alice.nextElementSibling.textContent).toContain('7');
        expect(bob.nextElementSibling?.hasAttribute?.('data-toolasha-rank-badge')).toBeFalsy();

        game.saved.rankBoards = {
            ...game.saved.rankBoards,
            'standard|foraging': { at: Date.now() - 1000, source: 'local', rows: [['Bob', 4]] },
        };
        announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
        await flush();
        await vi.advanceTimersByTimeAsync(10);

        expect(bob.nextElementSibling.textContent).toContain('4');
        // What the page held is still there
        expect(alice.nextElementSibling.textContent).toContain('7');
        expect(Object.keys(leaderboardRankBadges.boards).sort()).toEqual(['standard|foraging', 'standard|milking']);
    });

    test('a pull that adopts boards redraws the cycle bar, and one that changes nothing does not', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const redraw = vi.spyOn(leaderboardRankBadges, 'refreshCycleBars').mockImplementation(() => {});
        game.saved.rankBoards = {
            'standard|foraging': { at: Date.now() - 1000, source: 'local', rows: [['Bob', 4]] },
        };
        announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        expect(redraw).toHaveBeenCalledTimes(1);

        announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        expect(redraw).toHaveBeenCalledTimes(1);
        redraw.mockRestore();
    });

    test('a pull that carries a future-stamped board stores the capped copy once', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        expect(game.saved.rankBoards).toBeUndefined();
        const future = Date.now() + 3 * 86400000;
        game.saved.rankBoards = { 'standard|milking': { at: future, source: 'local', rows: [['Old', 1]] } };
        announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
        await flush();
        await vi.advanceTimersByTimeAsync(10);
        await flush();

        expect(game.saved.rankBoards['standard|milking'].at).toBeLessThanOrEqual(Date.now());
        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Old', 1]]);
    });

    test('a pull during a restart read does not discard a board that has not been saved yet', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const storage = (await import('../../core/storage.js')).default;
        const { set, tryGet } = storage;
        // The board is learned while storage refuses writes, so only the record's memory holds it
        storage.set = async () => false;
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();
        storage.set = set;
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storage.tryGet = async (...args) => {
            await gate;
            return tryGet(...args);
        };
        try {
            game.settingWatchers.forEach((cb) => cb());
            await flush();
            announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
            await flush();
            release();
            await flush();
            await vi.advanceTimersByTimeAsync(10);
            await flush();
        } finally {
            storage.tryGet = tryGet;
            storage.set = set;
        }

        expect(leaderboardRankBadges.boards['standard|milking'].rows).toEqual([['Alice', 7]]);
    });

    test('the cycle bar is redrawn when a pull brings XP readings in', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const redraw = vi.spyOn(leaderboardRankBadges, 'refreshCycleBars').mockImplementation(() => {});
        game.pullListeners.forEach((listener) => listener());
        expect(redraw).toHaveBeenCalledTimes(1);
        redraw.mockRestore();
        leaderboardRankBadges.cleanup();
        expect(game.pullListeners).toHaveLength(0);
    });

    test('a pull of some other key, or with the feature off, changes nothing', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        game.saved.rankBoards = { 'standard|foraging': { at: Date.now() - 1000, source: 'local', rows: [['Bob', 4]] } };
        announceSyncPullApplied({ leaderboardHistory: ['somethingElse'] });
        await flush();
        expect(leaderboardRankBadges.boards).toEqual({});
    });

    test('a settings restart during a save keeps the board being saved', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const storage = (await import('../../core/storage.js')).default;
        const tryGet = storage.tryGet;
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storage.tryGet = async (...args) => {
            await gate;
            return tryGet(...args);
        };
        try {
            game.wsHandlers.leaderboard_updated({
                leaderboardCategory: 'milking',
                gameModeFilter: 'standard',
                leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
            });
            await flush();
            game.steam = true;
            game.settingWatchers.forEach((cb) => cb());
            await flush();
            release();
            await flush();
            await vi.advanceTimersByTimeAsync(10);
            await flush();
        } finally {
            storage.tryGet = tryGet;
        }

        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Alice', 7]]);
        expect(leaderboardRankBadges.boards['standard|milking'].rows).toEqual([['Alice', 7]]);
    });

    test('a character switch (cleanup) during a save does not drop the board being saved', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const storage = (await import('../../core/storage.js')).default;
        const tryGet = storage.tryGet;
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storage.tryGet = async (...args) => {
            await gate;
            return tryGet(...args);
        };
        try {
            game.wsHandlers.leaderboard_updated({
                leaderboardCategory: 'milking',
                gameModeFilter: 'standard',
                leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
            });
            await flush();
            leaderboardRankBadges.cleanup();
            release();
            await flush();
            await vi.advanceTimersByTimeAsync(10);
            await flush();
        } finally {
            storage.tryGet = tryGet;
        }

        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Alice', 7]]);
    });

    test('the tooltip age is recomputed on hover, not frozen at decoration', async () => {
        game.mode = 'local';
        await leaderboardRankBadges.initialize();
        const el = nameEl('Alice');
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 7 }] },
        });
        await flush();
        const badge = el.nextElementSibling;
        expect(badge.title).toContain('as of just now');

        vi.setSystemTime(new Date('2026-09-30T14:05:00Z'));
        badge.dispatchEvent(new Event('mouseenter'));

        expect(badge.title).not.toContain('just now');
        expect(badge.title).toContain('2h');
    });

    test('a name that appears later is decorated by the observer callback, and unranked names get nothing', async () => {
        game.mode = 'local';
        game.saved.rankBoards = { 'standard|milking': { at: Date.now(), source: 'local', rows: [['Alice', 55]] } };
        await leaderboardRankBadges.initialize();

        const ranked = nameEl('alice');
        const other = nameEl('Nobody');
        for (const handler of game.classHandlers) {
            handler(ranked);
            handler(other);
        }

        expect(ranked.nextElementSibling.getAttribute('data-toolasha-rank-badge')).toBe('silver');
        expect(other.nextElementSibling).toBeNull();
    });

    test('names drawn as plain text, with no data-name, are badged once and stay idempotent', async () => {
        game.mode = 'local';
        game.saved.rankBoards = { 'standard|milking': { at: Date.now(), source: 'local', rows: [['Alice', 2]] } };
        await leaderboardRankBadges.initialize();
        // The profile modal and a restored chat sender, as the fixtures draw them
        document.body.innerHTML =
            '<div class="CharacterName_characterName__1amXp"><div class="CharacterName_name__1amXo"><span>Alice</span></div></div>' +
            '<span class="ChatMessage_name__1"><div class="CharacterName_characterName__2"><div class="CharacterName_name__1amXp"><span>Alice:</span></div></div></span>';
        leaderboardRankBadges.decorateAll(false);
        leaderboardRankBadges.decorateAll(false);
        leaderboardRankBadges.decorateAll(true);
        leaderboardRankBadges.decorateAll(false);

        expect(badges()).toHaveLength(2);
        for (const el of document.querySelectorAll('[class*="CharacterName_name"]')) {
            expect(el.nextElementSibling.hasAttribute('data-toolasha-rank-badge')).toBe(true);
            expect(el.nextElementSibling.nextElementSibling).toBeNull();
        }
    });

    test('names inside the leaderboard panel and the header are left alone', async () => {
        game.mode = 'local';
        game.saved.rankBoards = { 'standard|milking': { at: Date.now(), source: 'local', rows: [['Alice', 2]] } };
        await leaderboardRankBadges.initialize();
        const panel = document.createElement('div');
        panel.className = 'LeaderboardPanel_row__x';
        document.body.appendChild(panel);
        nameEl('Alice', panel);
        await flush();

        expect(badges()).toHaveLength(0);
    });

    test('Server fetches both board types on enable and every 15 minutes, GET only, and stops on disable', async () => {
        game.mode = 'server';
        await leaderboardRankBadges.initialize();
        await flush();

        expect(game.requests.map((r) => r.url)).toEqual([
            'https://mwi-guild.43.167.210.211.sslip.io/api/v1/leaderboards?leaderboardType=standard',
            'https://mwi-guild.43.167.210.211.sslip.io/api/v1/leaderboards?leaderboardType=ironcow',
        ]);
        expect(game.requests.every((r) => r.method === 'GET' && !r.body && !r.headers)).toBe(true);
        expect(game.requests.every((r) => r.anonymous === true)).toBe(true);

        await vi.advanceTimersByTimeAsync(RANK_SERVER_INTERVAL_MS);
        expect(game.requests).toHaveLength(4);

        // Turning the setting off tears the timer down
        game.mode = 'off';
        for (const cb of game.settingWatchers) cb('off');
        await flush();
        await vi.advanceTimersByTimeAsync(RANK_SERVER_INTERVAL_MS * 4);
        expect(game.requests).toHaveLength(4);
        expect(game.wsHandlers.leaderboard_updated).toBeUndefined();
    });

    test('cleanup stops the server timer', async () => {
        game.mode = 'server';
        await leaderboardRankBadges.initialize();
        await flush();
        const before = game.requests.length;

        leaderboardRankBadges.cleanup();
        await vi.advanceTimersByTimeAsync(RANK_SERVER_INTERVAL_MS * 4);

        expect(game.requests).toHaveLength(before);
        expect(game.settingWatchers).toHaveLength(0);
    });

    test('server rows draw badges; a failed fetch falls back to the local rows already held', async () => {
        game.mode = 'server';
        game.response = { status: 500, text: '' };
        game.saved.rankBoards = { 'standard|milking': { at: Date.now(), source: 'local', rows: [['Alice', 90]] } };
        const el = nameEl('Alice');
        await leaderboardRankBadges.initialize();
        await flush();

        expect(el.nextElementSibling.getAttribute('data-toolasha-rank-badge')).toBe('bronze');

        game.response = {
            status: 200,
            text: serverBody('standard', [{ characterName: 'Alice', rank: 1 }], '2026-09-30T12:10:00Z'),
        };
        await vi.advanceTimersByTimeAsync(RANK_SERVER_INTERVAL_MS);
        await flush();

        // Fetched now, so newer than the stored local board: the server rows win
        expect(el.nextElementSibling.getAttribute('data-toolasha-rank-badge')).toBe('rainbow');
        expect(el.nextElementSibling.hasAttribute('data-top-five')).toBe(true);
    });

    test('server strings are never parsed as markup', async () => {
        game.mode = 'server';
        game.response = {
            status: 200,
            text: serverBody('standard', [{ characterName: '<img src=x onerror=alert(1)>', rank: 4 }]),
        };
        const el = nameEl('<img src=x onerror=alert(1)>');
        await leaderboardRankBadges.initialize();
        await flush();

        expect(document.querySelector('img')).toBeNull();
        expect(el.nextElementSibling.textContent).toBe('4');
    });

    test('a malformed body draws nothing and does not throw', async () => {
        game.mode = 'server';
        game.response = { status: 200, text: '{"schemaVersion":1,"categories":' };
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        await flush();

        expect(badges()).toHaveLength(0);
    });
});

describe('describeEntries', () => {
    test('lists at most five entries with their ages', () => {
        const now = Date.parse('2026-09-30T12:00:00Z');
        const entries = Array.from({ length: 7 }, (_, i) => ({
            type: i % 2 ? 'ironcow' : 'standard',
            category: 'milking',
            rank: i + 1,
            at: now - 90 * 60000,
        }));
        const lines = describeEntries(entries, now).split('\n');
        expect(lines).toHaveLength(5);
        expect(lines[1]).toBe('Milking · Ironcow rank 2 (as of 1h 30m ago)');
    });
});

describe('next board button', () => {
    const LABELS = ['Total Level', 'Milking', 'Foraging', 'Woodcutting'];

    const buildPanel = (labels = LABELS) => {
        const root = document.createElement('div');
        root.className = 'LeaderboardPanel_leaderboardPanel__x';
        const clicks = [];
        const strip = document.createElement('div');
        strip.setAttribute('role', 'tablist');
        for (const label of labels) {
            const tab = document.createElement('button');
            tab.setAttribute('role', 'tab');
            tab.textContent = label;
            tab.addEventListener('click', () => clicks.push(label));
            strip.appendChild(tab);
        }
        const content = document.createElement('div');
        content.className = 'LeaderboardPanel_content__y';
        root.append(strip, content);
        document.body.appendChild(root);
        return { root, content, clicks };
    };
    const bar = () => document.querySelector('[data-toolasha-rank-cycle]');
    const board = (category, rank = 1) => ({
        leaderboardCategory: category,
        gameModeFilter: 'standard',
        leaderboard: { rows: [{ name: 'Alice', rank }] },
    });

    beforeEach(() => {
        game.recorded = {};
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-30T12:00:00Z'));
        game.steam = false;
        game.saved = {};
        game.wsHandlers = {};
        game.settingWatchers = [];
        game.classHandlers = [];
        document.body.innerHTML = '';
        document.head.innerHTML = '';
    });

    afterEach(() => {
        leaderboardRankBadges.cleanup();
        leaderboardRankBadges.resetRecordForTests();
        vi.useRealTimers();
    });

    test('appears only in Local only mode, inside the leaderboard panel', async () => {
        game.mode = 'server';
        const { content } = buildPanel();
        await leaderboardRankBadges.initialize();
        expect(bar()).toBeNull();

        game.mode = 'local';
        await leaderboardRankBadges.restart();
        expect(bar()).not.toBeNull();
        expect(content.previousElementSibling).toBe(bar());
        expect(bar().textContent).toContain('Next board ▸ Total Level');
        expect(bar().textContent).toContain('0/24 boards cached');

        const stray = document.createElement('div');
        stray.className = 'LeaderboardPanel_content__z';
        const guild = document.createElement('div');
        guild.className = 'GuildPanel_x';
        guild.appendChild(stray);
        document.body.appendChild(guild);
        for (const handler of game.classHandlers) handler(stray);
        expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
    });

    test('is hidden while a guild board is open and returns with a player board', async () => {
        game.mode = 'local';
        buildPanel();
        await leaderboardRankBadges.initialize();
        expect(bar().style.display).toBe('flex');

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'guild_points',
            leaderboard: { rows: [{ name: 'Some Guild', rank: 1 }] },
        });
        await flush();
        expect(bar().style.display).toBe('none');

        game.wsHandlers.leaderboard_updated(board('total_level'));
        await flush();
        expect(bar().style.display).toBe('flex');
    });

    test('shows on a Steam tab, counting Steam boards opened, and stays hidden on Guilds', async () => {
        game.mode = 'local';
        buildPanel();
        await leaderboardRankBadges.initialize();

        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        expect(bar().style.display).toBe('flex');
        expect(bar().textContent).toContain('1/24 Steam boards opened');
        expect(bar().textContent).toContain('Next board ▸ Milking');

        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'guild_points',
            leaderboardType: 'steam_standard',
            leaderboard: { rows: [{ name: 'Some Guild', rank: 1 }] },
        });
        await flush();
        expect(bar().style.display).toBe('none');

        game.wsHandlers.leaderboard_updated(board('total_level'));
        await flush();
        expect(bar().style.display).toBe('flex');
        expect(bar().textContent).toContain('boards cached');
    });

    test('the global bar shows the oldest board age inline', async () => {
        game.mode = 'local';
        buildPanel();
        game.saved.rankBoards = {
            'standard|milking': { at: Date.now() - 42 * 3600000, source: 'local', rows: [['A', 1]] },
            'standard|foraging': { at: Date.now() - 3600000, source: 'local', rows: [['A', 1]] },
        };
        await leaderboardRankBadges.initialize();
        expect(bar().children[1].textContent).toBe('2/24 boards cached · oldest 1d 18h');
        expect(bar().children[1].title).toContain('1d 18h ago');
    });

    test('a Steam tab counts what the tracker recorded in earlier sessions, with the oldest age', async () => {
        game.mode = 'local';
        buildPanel();
        game.recorded = {
            steam_standard: {
                milking: Date.now() - 3 * 3600000,
                foraging: Date.now() - 30 * 3600000,
            },
        };
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        expect(bar().children[1].textContent).toBe('3/24 Steam boards recorded · oldest 1d 6h');
        // Missing boards come before the oldest recorded one (Foraging is the oldest recorded)
        expect(bar().children[0].textContent).toBe('Next board ▸ Woodcutting');
    });

    test('with every Steam board recorded, Next board targets the oldest one', async () => {
        game.mode = 'local';
        buildPanel();
        const recorded = {};
        RANK_CATEGORIES_FOR_TEST.forEach((c, i) => (recorded[c] = Date.now() - (i + 1) * 3600000));
        game.recorded = { steam_standard: recorded };
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        const oldestCategory = RANK_CATEGORIES_FOR_TEST[RANK_CATEGORIES_FOR_TEST.length - 1];
        expect(bar().children[1].textContent).toContain('24/24 Steam boards recorded');
        expect(bar().children[0].textContent).toBe(`Next board ▸ ${categoryLabelForTest(oldestCategory)}`);
    });

    test('with Steam badges on, a Steam tab counts the persisted badge cache like the global bar', async () => {
        game.mode = 'local';
        game.steam = true;
        buildPanel();
        game.saved.rankBoards = {
            'steam_standard|milking': { at: Date.now() - 42 * 3600000, source: 'local', rows: [['A', 1]] },
            'standard|foraging': { at: Date.now() - 3600000, source: 'local', rows: [['A', 1]] },
        };
        game.recorded = { steam_standard: { cooking: Date.now() - 1000 } };
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        // milking (cache) + total_level (opened and cached now); the tracker is not consulted
        expect(bar().children[1].textContent).toBe('2/24 Steam boards cached · oldest 1d 18h');
        game.steam = false;
    });

    test('the Steam status says EXP tracking is off when the XP tracker setting is off', async () => {
        game.mode = 'local';
        buildPanel();
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        const status = bar().children[1];
        expect(status.textContent).toBe('1/24 Steam boards opened');
        expect(status.title).toContain('feeds EXP history');

        game.xpTracker = false;
        for (const callback of game.settingWatchers) callback();
        await vi.advanceTimersByTimeAsync(0);
        const off = bar().children[1];
        expect(off.textContent).toBe('1/24 Steam boards opened (EXP tracking is off)');
        expect(off.title).toContain('setting is off');
        expect(off.title).not.toContain('feeds EXP history');
        game.xpTracker = true;
    });

    describe('inferring the open view from the tabs', () => {
        const buildTabs = (typeLabel, categoryLabel) => {
            const { root, content } = buildPanel([]);
            const strip = (labels, selected) => {
                const list = document.createElement('div');
                list.setAttribute('role', 'tablist');
                for (const label of labels) {
                    const tab = document.createElement('button');
                    tab.setAttribute('role', 'tab');
                    tab.setAttribute('aria-selected', String(label === selected));
                    tab.textContent = label;
                    list.appendChild(tab);
                }
                return list;
            };
            root.insertBefore(
                strip(['Standard', 'Ironcow', 'Standard (Steam)', 'Ironcow (Steam)', 'Guilds'], typeLabel),
                content
            );
            if (categoryLabel) root.insertBefore(strip(['Total Level', 'Milking', 'Foraging'], categoryLabel), content);
            return content;
        };

        test('a Steam tab already open when Local only is enabled is adopted', async () => {
            game.mode = 'local';
            buildTabs('Ironcow (Steam)', 'Milking');
            await leaderboardRankBadges.initialize();
            expect(leaderboardRankBadges.boardType).toBe('steam_ironcow');
            expect(leaderboardRankBadges.boardCategory).toBe('milking');
            expect(bar().textContent).toContain('Steam boards opened');
            expect(bar().textContent).toContain('Next board ▸ Foraging');
        });

        test('the Guilds tab hides the bar', async () => {
            game.mode = 'local';
            buildTabs('Guilds', null);
            await leaderboardRankBadges.initialize();
            expect(bar().style.display).toBe('none');
        });

        test('a board message wins over the tabs', async () => {
            game.mode = 'local';
            buildTabs('Ironcow (Steam)', 'Milking');
            await leaderboardRankBadges.initialize();
            game.wsHandlers.leaderboard_updated({ ...board('foraging'), leaderboardType: 'ironcow' });
            await flush();
            expect(leaderboardRankBadges.boardType).toBe('ironcow');
            // A later restart re-inserts the bar but must not fall back to the tabs
            await leaderboardRankBadges.restart();
            expect(leaderboardRankBadges.boardType).toBe('ironcow');
            expect(leaderboardRankBadges.boardCategory).toBe('foraging');
        });

        test('unreadable tabs keep the default view', async () => {
            game.mode = 'local';
            buildPanel();
            await leaderboardRankBadges.initialize();
            expect(leaderboardRankBadges.boardType).toBe('standard');
            expect(leaderboardRankBadges.boardCategory).toBeNull();
        });
    });

    describe('with TrialMaxxing marking the tabs', () => {
        /** Both strips as the game draws them (label in a badge wrapper), with that script's marks added */
        const buildMarkedPanel = (typeLabel, categoryLabel) => {
            const { root, content, clicks } = buildPanel([]);
            root.querySelector('[role="tablist"]').remove();
            const strip = (labels, selected, mark) => {
                const list = document.createElement('div');
                list.setAttribute('role', 'tablist');
                for (const label of labels) {
                    const tab = document.createElement('button');
                    tab.setAttribute('role', 'tab');
                    tab.setAttribute('aria-selected', String(label === selected));
                    const wrapper = document.createElement('span');
                    wrapper.className = 'MuiBadge-root TabsComponent_badge__1Du26';
                    wrapper.textContent = label;
                    tab.append(wrapper);
                    mark(tab, wrapper);
                    tab.addEventListener('click', () => clicks.push(label));
                    list.append(tab);
                }
                return list;
            };
            // A board type is marked inside the wrapper, a category beside it with its popup text along
            const markType = (tab, wrapper) => {
                const mark = document.createElement('span');
                mark.className = 'tm-ub-mpill';
                mark.textContent = 'TM';
                wrapper.append(mark);
            };
            const markCategory = (tab) => {
                const mark = document.createElement('span');
                mark.className = 'tm-ub-wrap';
                mark.dataset.tmUbKind = 'subtab';
                mark.innerHTML = '<span class="tm-ub">TM</span><span class="tm-ub-pop"><b>Not shared yet</b></span>';
                tab.append(mark);
            };
            content.before(
                strip(['Standard', 'Ironcow', 'Standard (Steam)', 'Ironcow (Steam)', 'Guilds'], typeLabel, markType),
                strip(['Total Level', 'Milking', 'Foraging'], categoryLabel, markCategory)
            );
            return { clicks };
        };

        test('Next board still finds and clicks the category tab', async () => {
            game.mode = 'local';
            const { clicks } = buildMarkedPanel('Standard', 'Milking');
            await leaderboardRankBadges.initialize();
            game.wsHandlers.leaderboard_updated(board('total_level'));
            await flush();

            bar().querySelector('button').click();
            expect(clicks).toEqual(['Milking']);
            expect(bar().textContent).not.toContain('Could not find');
        });

        test('the board already open is still read off its tabs', async () => {
            game.mode = 'local';
            buildMarkedPanel('Ironcow (Steam)', 'Milking');
            await leaderboardRankBadges.initialize();
            expect(leaderboardRankBadges.boardType).toBe('steam_ironcow');
            expect(leaderboardRankBadges.boardCategory).toBe('milking');
        });

        test('the bar still hides on the Guilds tab', async () => {
            game.mode = 'local';
            buildMarkedPanel('Guilds', null);
            await leaderboardRankBadges.initialize();
            expect(bar().style.display).toBe('none');
        });
    });

    test('is hidden on a view filtered', async () => {
        game.mode = 'local';
        buildPanel();
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), guildTypeFilter: 'casual' });
        await flush();
        expect(bar().style.display).toBe('none');
    });

    test('Next on a Steam tab follows the Steam view opened map, not the global cache', async () => {
        game.mode = 'local';
        const { clicks } = buildPanel();
        await leaderboardRankBadges.initialize();
        const button = bar().querySelector('button');
        // Global boards known for total level and milking; the Steam view has opened only total level
        game.wsHandlers.leaderboard_updated(board('total_level'));
        game.wsHandlers.leaderboard_updated(board('milking'));
        game.wsHandlers.leaderboard_updated({ ...board('total_level'), leaderboardType: 'steam_standard' });
        await flush();
        expect(button.textContent).toContain('Milking');

        button.click();
        expect(clicks).toEqual(['Milking']);
        game.wsHandlers.leaderboard_updated({ ...board('milking'), leaderboardType: 'steam_standard' });
        await flush();
        expect(bar().textContent).toContain('2/24 Steam boards opened');
        expect(button.textContent).toContain('Foraging');

        // Ironcow (Steam) is its own view
        game.wsHandlers.leaderboard_updated({
            ...board('total_level'),
            leaderboardType: 'steam_ironcow',
        });
        await flush();
        expect(bar().textContent).toContain('1/24 Steam boards opened');
    });

    test('insertion is idempotent across re-renders', async () => {
        game.mode = 'local';
        const { content } = buildPanel();
        await leaderboardRankBadges.initialize();
        for (const handler of game.classHandlers) handler(content);
        for (const handler of game.classHandlers) handler(content);
        expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
    });

    test('one press makes exactly one click on the matching tab, and repeated presses advance', async () => {
        game.mode = 'local';
        const { clicks } = buildPanel();
        await leaderboardRankBadges.initialize();
        const button = bar().querySelector('button');

        button.click();
        expect(clicks).toEqual(['Total Level']);

        // The game answers with the board that was opened, then the next press moves on
        game.wsHandlers.leaderboard_updated(board('total_level'));
        await flush();
        expect(bar().textContent).toContain('1/24 boards cached');
        expect(button.textContent).toContain('Milking');
        button.click();
        expect(clicks).toEqual(['Total Level', 'Milking']);
        button.click();
        expect(clicks).toEqual(['Total Level', 'Milking', 'Foraging']);
    });

    test('finds a tab by its icon when the label is not English', async () => {
        game.mode = 'local';
        const { root, clicks } = buildPanel([]);
        const strip = root.querySelector('[role="tablist"]');
        for (const [label, symbol] of [
            ['总等级', 'leaderboard'],
            ['挤奶', 'milking'],
        ]) {
            const tab = document.createElement('button');
            tab.setAttribute('role', 'tab');
            tab.innerHTML = `<svg><use href="/static/media/skills_sprite.abc.svg#${symbol}"></use></svg>${label}`;
            tab.addEventListener('click', () => clicks.push(symbol));
            strip.appendChild(tab);
        }
        await leaderboardRankBadges.initialize();
        const button = bar().querySelector('button');
        button.click();
        game.wsHandlers.leaderboard_updated(board('total_level'));
        await flush();
        button.click();
        expect(clicks).toEqual(['leaderboard', 'milking']);
    });

    test('a re-render that replaces the panel content keeps the bar working against the new panel', async () => {
        game.mode = 'local';
        const { root, content, clicks } = buildPanel();
        await leaderboardRankBadges.initialize();
        const fresh = document.createElement('div');
        fresh.className = 'LeaderboardPanel_content__y';
        content.replaceWith(fresh);
        for (const handler of game.classHandlers) handler(fresh);
        expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
        expect(root.contains(bar())).toBe(true);

        bar().querySelector('button').click();
        expect(clicks).toEqual(['Total Level']);
        expect(bar().textContent).not.toContain('Could not find');
    });

    describe('category tab panels', () => {
        // Mirrors the live tree: each category tab mounts its own TabPanel + content inside one panels container
        const buildTabs = () => {
            const outer = document.createElement('div');
            outer.className = 'LeaderboardPanel_tabsComponentContainer__a';
            const tabsComponent = document.createElement('div');
            tabsComponent.className = 'TabsComponent_tabsComponent__b';
            const clicks = [];
            const strip = document.createElement('div');
            strip.setAttribute('role', 'tablist');
            for (const label of LABELS) {
                const tab = document.createElement('button');
                tab.setAttribute('role', 'tab');
                tab.className = 'MuiTab-root';
                tab.textContent = label;
                tab.addEventListener('click', () => clicks.push(label));
                strip.appendChild(tab);
            }
            const panels = document.createElement('div');
            panels.className = 'TabsComponent_tabPanelsContainer__c';
            tabsComponent.append(strip, panels);
            outer.appendChild(tabsComponent);
            document.body.appendChild(outer);
            const mount = () => {
                const panel = document.createElement('div');
                panel.className = 'TabPanel_tabPanel__d';
                const content = document.createElement('div');
                content.className = 'LeaderboardPanel_content__y';
                panel.appendChild(content);
                panels.appendChild(panel);
                return { panel, content };
            };
            return { panels, mount, clicks };
        };
        const notify = (content) => {
            for (const handler of game.classHandlers) handler(content);
        };

        test('the single bar sits above the panels, so an unmounted panel takes nothing with it', async () => {
            game.mode = 'local';
            const { panels, mount, clicks } = buildTabs();
            const first = mount();
            await leaderboardRankBadges.initialize();
            expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
            expect(panels.firstElementChild).toBe(bar());

            first.panel.remove();
            const second = mount();
            notify(second.content);
            expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
            expect(panels.firstElementChild).toBe(bar());
            expect(bar().nextElementSibling).toBe(second.panel);

            bar().querySelector('button').click();
            expect(clicks).toEqual(['Total Level']);
        });

        test('with the old panel kept mounted but hidden there is still exactly one bar', async () => {
            game.mode = 'local';
            const { panels, mount } = buildTabs();
            const first = mount();
            await leaderboardRankBadges.initialize();
            first.panel.hidden = true;
            const second = mount();
            notify(second.content);
            notify(first.content);
            expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
            expect(panels.firstElementChild).toBe(bar());
            expect(first.panel.hidden).toBe(true);
            expect(bar().nextElementSibling).toBe(first.panel);
        });

        test('a bar left beside an old panel content is replaced by the one above the panels', async () => {
            game.mode = 'local';
            const { panels, mount } = buildTabs();
            const first = mount();
            const stale = document.createElement('div');
            stale.setAttribute('data-toolasha-rank-cycle', '');
            first.content.before(stale);
            await leaderboardRankBadges.initialize();
            expect(document.querySelectorAll('[data-toolasha-rank-cycle]')).toHaveLength(1);
            expect(panels.firstElementChild).toBe(bar());
        });
    });

    test('a missing tab leaves a note and does not throw or click anything', async () => {
        game.mode = 'local';
        const { clicks } = buildPanel(['Milking']);
        await leaderboardRankBadges.initialize();
        expect(() => bar().querySelector('button').click()).not.toThrow();
        expect(clicks).toEqual([]);
        expect(bar().textContent).toContain('Could not find the Total Level tab');
    });

    test('cleanup and a mode change take the bar down', async () => {
        game.mode = 'local';
        buildPanel();
        await leaderboardRankBadges.initialize();
        expect(bar()).not.toBeNull();

        game.mode = 'server';
        await leaderboardRankBadges.restart();
        expect(bar()).toBeNull();

        game.mode = 'local';
        await leaderboardRankBadges.restart();
        expect(bar()).not.toBeNull();
        leaderboardRankBadges.cleanup();
        expect(bar()).toBeNull();
    });
});

describe('Steam boards in badges', () => {
    const steamBoard = (rows, extra = {}) => ({
        leaderboardCategory: 'milking',
        gameModeFilter: 'standard',
        leaderboardType: 'steam_standard',
        leaderboard: { rows },
        ...extra,
    });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-30T12:00:00Z'));
        game.mode = 'local';
        game.steam = false;
        game.saved = {};
        game.wsHandlers = {};
        game.settingWatchers = [];
        game.classHandlers = [];
        document.body.innerHTML = '';
        document.head.innerHTML = '';
    });

    afterEach(() => {
        leaderboardRankBadges.cleanup();
        leaderboardRankBadges.resetRecordForTests();
        vi.useRealTimers();
    });

    test('with the option off a Steam board message changes no badge and stores nothing', async () => {
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(steamBoard([{ name: 'Alice', rank: 2 }]));
        await flush();
        expect(badges()).toHaveLength(0);
        expect(game.saved.rankBoards).toBeUndefined();
    });

    test('with it on the Steam rank is labelled Steam and leaves the global slot alone', async () => {
        game.steam = true;
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'milking',
            gameModeFilter: 'standard',
            leaderboard: { rows: [{ name: 'Alice', rank: 40 }] },
        });
        game.wsHandlers.leaderboard_updated(steamBoard([{ name: 'Alice', rank: 2 }]));
        await flush();

        expect(badges()[0].textContent).toContain('2');
        expect(badges()[0].title).toContain('Standard (Steam) rank 2');
        expect(badges()[0].title).toContain('Standard rank 40');
        expect(game.saved.rankBoards['standard|milking'].rows).toEqual([['Alice', 40]]);
        expect(game.saved.rankBoards['steam_standard|milking'].rows).toEqual([['Alice', 2]]);
    });

    test('a filtered view stays out even with the option on', async () => {
        game.steam = true;
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(steamBoard([{ name: 'Alice', rank: 2 }], { guildTypeFilter: 'casual' }));
        await flush();
        expect(badges()).toHaveLength(0);
    });

    test('toggling the setting re-renders: stored Steam ranks hide when off and return when on', async () => {
        game.steam = true;
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(steamBoard([{ name: 'Alice', rank: 2 }]));
        await flush();
        expect(badges()).toHaveLength(1);

        game.steam = false;
        for (const callback of game.settingWatchers) callback();
        await vi.advanceTimersByTimeAsync(0);
        expect(badges()).toHaveLength(0);
        expect(game.saved.rankBoards['steam_standard|milking']).toBeDefined();

        game.steam = true;
        for (const callback of game.settingWatchers) callback();
        await vi.advanceTimersByTimeAsync(0);
        expect(badges()).toHaveLength(1);
    });

    test('a settings restart keeps the Steam view that is on screen', async () => {
        game.steam = true;
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(steamBoard([{ name: 'Alice', rank: 2 }]));
        await flush();
        expect(leaderboardRankBadges.boardType).toBe('steam_standard');
        expect(leaderboardRankBadges.boardCategory).toBe('milking');

        game.steam = false;
        for (const callback of game.settingWatchers) callback();
        await vi.advanceTimersByTimeAsync(0);
        expect(leaderboardRankBadges.boardType).toBe('steam_standard');
        expect(leaderboardRankBadges.boardCategory).toBe('milking');
    });
});

describe('Steam badge options', () => {
    const board = (rows, type) => ({
        leaderboardCategory: 'milking',
        gameModeFilter: 'standard',
        ...(type ? { leaderboardType: type } : {}),
        leaderboard: { rows },
    });
    const change = async () => {
        for (const callback of game.settingWatchers) callback();
        await vi.advanceTimersByTimeAsync(0);
    };
    // Alice: Steam 2 beats global 40; Bob has only a Steam rank
    const open = async () => {
        game.steam = true;
        nameEl('Alice');
        nameEl('Bob');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(board([{ name: 'Alice', rank: 40 }]));
        game.wsHandlers.leaderboard_updated(
            board(
                [
                    { name: 'Alice', rank: 2 },
                    { name: 'Bob', rank: 7 },
                ],
                'steam_standard'
            )
        );
        await flush();
    };
    const mark = (badge) => badge.querySelector('[data-steam-mark]');

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-30T12:00:00Z'));
        game.mode = 'local';
        game.steam = false;
        game.steamMark = false;
        game.preferStandard = false;
        game.saved = {};
        game.wsHandlers = {};
        game.settingWatchers = [];
        game.classHandlers = [];
        document.body.innerHTML = '';
        document.head.innerHTML = '';
    });

    afterEach(() => {
        leaderboardRankBadges.cleanup();
        leaderboardRankBadges.resetRecordForTests();
        vi.useRealTimers();
    });

    test('defaults: the best rank shows, Steam or not, with no marker', async () => {
        await open();
        const [alice, bob] = badges();
        expect(alice.textContent).toBe('2');
        expect(bob.textContent).toBe('7');
        expect(mark(alice)).toBeNull();
        expect(mark(bob)).toBeNull();
    });

    test('the marker appears only on a Steam-sourced pill, and only with the option on', async () => {
        await open();
        game.steamMark = true;
        await change();
        const [alice, bob] = badges();
        expect(mark(alice).textContent).toBe('S');
        expect(mark(bob).textContent).toBe('S');

        // A pill whose rank is a global one carries none
        game.preferStandard = true;
        await change();
        expect(badges()[0].textContent).toBe('40');
        expect(mark(badges()[0])).toBeNull();
        expect(mark(badges()[1]).textContent).toBe('S');

        game.steamMark = false;
        await change();
        expect(mark(badges()[1])).toBeNull();
    });

    test('the options do nothing while Steam boards are not included', async () => {
        game.steamMark = true;
        game.preferStandard = true;
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated(board([{ name: 'Alice', rank: 40 }]));
        game.wsHandlers.leaderboard_updated(board([{ name: 'Alice', rank: 2 }], 'steam_standard'));
        await flush();
        expect(badges()[0].textContent).toBe('40');
        expect(mark(badges()[0])).toBeNull();
    });

    test('prefer standard shows the best non-Steam rank over a better Steam one and lists both', async () => {
        await open();
        game.preferStandard = true;
        await change();
        const alice = badges()[0];
        expect(alice.textContent).toBe('40');
        expect(alice.title.split('\n')[0]).toContain('Standard rank 40');
        expect(alice.title).toContain('Standard (Steam) rank 2');
    });

    test('prefer standard falls back to Steam when the player has no other rank', async () => {
        await open();
        game.preferStandard = true;
        game.steamMark = true;
        await change();
        const bob = badges()[1];
        expect(bob.textContent).toBe('S7');
        expect(bob.title).toContain('Standard (Steam) rank 7');
    });

    test('prefer standard picks the best non-Steam entry across categories', async () => {
        await open();
        game.wsHandlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            gameModeFilter: 'ironcow',
            leaderboard: { rows: [{ name: 'Alice', rank: 12 }] },
        });
        game.preferStandard = true;
        await change();
        expect(badges()[0].textContent).toBe('12');
    });

    test('the options apply live without dropping the badges', async () => {
        await open();
        const before = badges();
        game.steamMark = true;
        // Watchers register in order: type, Steam, mark, prefer-standard, XP tracker. Only the mark one fires.
        game.settingWatchers[2]();
        // Nothing awaited: a restart would have taken the badges down until its storage read finished
        expect(badges()).toHaveLength(2);
        expect(mark(badges()[0])).not.toBeNull();
        expect(badges()[0]).toBe(before[0]);
    });

    test('a Melee player at Steam 16 and standard 90: marked at 16 by default, 90 with the Steam rank still listed', async () => {
        game.steam = true;
        nameEl('Alice');
        await leaderboardRankBadges.initialize();
        game.wsHandlers.leaderboard_updated({ ...board([{ name: 'Alice', rank: 90 }]), leaderboardCategory: 'melee' });
        game.wsHandlers.leaderboard_updated({
            ...board([{ name: 'Alice', rank: 16 }], 'steam_standard'),
            leaderboardCategory: 'melee',
        });
        await flush();
        expect(badges()[0].textContent).toBe('16');

        game.steamMark = true;
        await change();
        expect(badges()[0].textContent).toBe('S16');

        game.preferStandard = true;
        await change();
        expect(badges()[0].textContent).toBe('90');
        expect(badges()[0].title).toContain('Melee · Standard rank 90');
        expect(badges()[0].title).toContain('Melee · Standard (Steam) rank 16');
    });
});
