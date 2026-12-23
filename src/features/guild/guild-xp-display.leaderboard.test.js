/** @vitest-environment happy-dom */
/** The rate columns on the guild leaderboard, across a new reading for a board already on screen */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ onTable: null, handlers: {}, stats: {} }));

vi.mock('../../utils/panel-geometry.js', () => ({ saveCollapsed: async () => {}, wasCollapsed: async () => false }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (key, fallback) => fallback },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_id, className, callback) => {
            if (className === 'LeaderboardPanel_leaderboardTable') game.onTable = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.handlers[type] = handler;
        },
        off: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../chat/chat-profile-link.js', () => ({ markAsProfileLink: () => {} }));
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getAllGuildHistories: () => ({ A: [] }),
        getGuildStats: (name) => ({ lastXPH: game.stats[name] || 0, lastDayXPH: 0 }),
        getOwnGuildID: () => 'guild-1',
        getOwnGuildName: () => null,
    },
}));

const { guildXPDisplay } = await import('./guild-xp-display.js');

/** The guild leaderboard as the game draws it, inside the guild panel */
function drawBoard(names) {
    document.body.innerHTML =
        '<div class="GuildPanel_guildPanel__z"><table class="LeaderboardPanel_leaderboardTable__2Kd7q">' +
        '<thead><tr><th>Rank</th><th>Guild</th><th>Level</th><th>Experience</th></tr></thead><tbody>' +
        names.map((name, i) => `<tr><td>${i + 1}</td><td>${name}</td><td>100</td><td>1,000</td></tr>`).join('') +
        '</tbody></table></div>';
    game.onTable(document.querySelector('table'));
}

const header = () => document.querySelector('th[data-name="Last XP/h"]');
const names = () => [...document.querySelectorAll('tbody tr')].map((tr) => tr.children[1].textContent);
const cells = (row) => row.querySelectorAll('td.mwi-guild-xp');
const newReading = () => game.handlers.leaderboard_updated({ leaderboardCategory: 'guild' });

beforeEach(() => {
    vi.useFakeTimers();
    game.stats = { A: 100, B: 300, C: 200 };
    guildXPDisplay.initialized = false;
    guildXPDisplay.unregisterObservers = [];
    guildXPDisplay.initialize();
});

afterEach(() => {
    guildXPDisplay.disable();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('a new reading for a guild board already on screen', () => {
    test('the columns follow the rows the game draws after the message', () => {
        drawBoard(['A', 'B']);
        // The message reaches Toolasha while the game is still reading it, before the game redraws
        newReading();
        const tbody = document.querySelector('tbody');
        const entrant = document.createElement('tr');
        entrant.innerHTML = '<td>3</td><td>C</td><td>100</td><td>1,000</td>';
        tbody.appendChild(entrant);
        vi.runOnlyPendingTimers();

        expect(cells(entrant).length).toBe(2);
        expect(cells(entrant)[0].textContent).toContain('200');
    });

    test('the first click on a column after a redraw sorts highest first again', () => {
        drawBoard(['A', 'B', 'C']);
        header().click();
        game.stats = { A: 400, B: 300, C: 200 };
        newReading();
        vi.runOnlyPendingTimers();
        expect(header().textContent).not.toContain('▼');
        header().click();
        expect(names()).toEqual(['A', 'B', 'C']);
    });

    test('nothing is drawn when the feature is switched off before the redraw', () => {
        drawBoard(['A', 'B']);
        newReading();
        guildXPDisplay.disable();
        document.querySelectorAll('.mwi-guild-xp').forEach((el) => el.remove());
        vi.runOnlyPendingTimers();

        expect(document.querySelectorAll('.mwi-guild-xp')).toHaveLength(0);
    });
});
