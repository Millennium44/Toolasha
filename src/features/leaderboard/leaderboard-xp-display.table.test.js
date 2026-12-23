/** @vitest-environment happy-dom */
/**
 * The rate columns on a drawn board. The markup is the game's own: a `LeaderboardPanel_personal` row
 * first, only when the viewer has one, then every row of the page.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ onTable: null, onMessage: null, stats: {}, previousRank: {} }));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _className, callback) => {
            game.onTable = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (_type, handler) => {
            game.onMessage = handler;
        },
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('./leaderboard-xp-tracker.js', () => ({
    leaderboardXPTracker: {
        getPlayerStats: (name) => ({ lastXPH: game.stats[name] || 0, lastDayXPH: 0, samples: 2, dayReadings: 0 }),
        getLatestValue: () => 1000,
        getPreviousRank: (name) => game.previousRank[name] || null,
        getLastLeaderboardCategory: () => 'foraging',
        onPulledHistory: () => () => {},
    },
    isLevelBoard: () => false,
    isWeeklyBoard: () => false,
}));

const { default: display } = await import('./leaderboard-xp-display.js');

const rowHtml = ([rank, name], personal = false) =>
    `<tr class="${personal ? 'LeaderboardPanel_personal__DZ7Nr' : ''}"><td>${rank}</td><td>${name}</td>` +
    '<td>100</td><td>1,000</td></tr>';

/** Draw a board; `personal` is the viewer's own row, absent when they are not ranked */
function drawBoard(rows, personal = null) {
    document.body.innerHTML =
        '<table class="LeaderboardPanel_leaderboardTable__2Kd7q"><thead><tr><th>Rank</th><th>Name</th><th>Level</th>' +
        `<th>Experience</th></tr></thead><tbody>${personal ? rowHtml(personal, true) : ''}` +
        `${rows.map((row) => rowHtml(row)).join('')}</tbody></table>`;
    game.onTable(document.querySelector('table'));
}

const header = (name) => document.querySelector(`th[data-name="${name}"]`);
const names = () => [...document.querySelectorAll('tbody tr')].map((tr) => tr.children[1].textContent);
const cells = (row) => row.querySelectorAll('td.mwi-leaderboard-xp');

beforeEach(() => {
    vi.useFakeTimers();
    game.stats = { A: 100, B: 300, C: 200 };
    game.previousRank = {};
    display.initialize();
});

afterEach(() => {
    display.cleanup();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('sorting', () => {
    test('a board with no row of your own sorts its first row too', () => {
        drawBoard([
            [1, 'A'],
            [2, 'B'],
            [3, 'C'],
        ]);
        header('XP/h').click();
        expect(names()).toEqual(['B', 'C', 'A']);
    });

    test('your own row stays on top', () => {
        drawBoard(
            [
                [1, 'A'],
                [2, 'B'],
                [3, 'C'],
            ],
            [900, 'Me']
        );
        header('XP/h').click();
        expect(names()).toEqual(['Me', 'B', 'C', 'A']);
    });
});

describe('rate ranks', () => {
    test('a player drawn twice, pinned and on the page, takes one place', () => {
        drawBoard(
            [
                [1, 'A'],
                [2, 'B'],
                [3, 'C'],
            ],
            [2, 'B']
        );
        const places = [...document.querySelectorAll('tbody tr')].map((tr) => cells(tr)[0].textContent);
        // B 300, C 200, A 100
        expect(places[0]).toContain('\u{1F947}');
        expect(places[2]).toContain('\u{1F947}');
        expect(places[3]).toContain('\u{1F948}');
        expect(places[1]).toContain('\u{1F949}');
    });
});
