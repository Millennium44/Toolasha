/**
 * Server stamps read against a device whose clock is wrong: every age and countdown below must come out as it
 * does on a right one.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

const game = vi.hoisted(() => ({ buffs: [] }));

vi.mock('./websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('./data-manager.js', () => ({
    default: {
        get characterData() {
            return { characterBuffs: game.buffs };
        },
        getCurrentActions: () => null,
        getCurrentCharacterId: () => 'me',
        getItemDetails: () => ({ scrollDetail: { personalBuffTypeHrid: '/buff_types/wisdom' } }),
        getInitClientData: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('./config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => (fallback ? 'elapsed' : fallback) },
}));

const { observeMessage, resetServerClock } = await import('./server-clock.js');
const { liveRunSeconds } = await import('../utils/combat-run-clock.js');
const { getScrollBuffRemainingSeconds } = await import('../utils/scroll-buff.js');
const { buildRow } = await import('../utils/stale-capital.js');
const { queueAt } = await import('../utils/order-book.js');
const { reflectFromBuffMap } = await import('../utils/reflect-state.js');
const { forecastLabyrinthEntries } = await import('../features/notifications/labyrinth-entry-forecast.js');
const { formatListingTimestamp } = await import('../features/market/listing-age-display.js');
const { formatRelativeTime } = await import('../utils/formatters.js');

const SERVER = Date.parse('2026-12-20T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms) => new Date(SERVER + ms).toISOString();

afterEach(() => {
    resetServerClock();
    vi.useRealTimers();
});

describe.each([
    ['a right clock', 0],
    ['a clock 3 hours fast', 3 * HOUR],
    ['a clock 3 hours slow', -3 * HOUR],
])('on %s', (_name, skew) => {
    const learn = () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        observeMessage('action_completed', { endCharacterAction: { updatedAt: at(0) } });
    };

    test('a combat run that started ten minutes ago has run ten minutes', () => {
        learn();
        expect(liveRunSeconds({ combatStartTime: at(-10 * MINUTE) })).toBe(600);
    });

    test('a scroll buff with half an hour left says so', () => {
        learn();
        game.buffs = [{ hrid: '/buff_types/wisdom', expiresAt: at(30 * MINUTE), characterID: 'me' }];
        expect(getScrollBuffRemainingSeconds('/items/scroll_of_wisdom')).toBe(1800);
    });

    test('a listing created an hour ago is an hour old', () => {
        learn();
        const row = buildRow({ createdTimestamp: at(-HOUR), price: 5, orderQuantity: 3 }, Date.now(), null);
        expect(row.ageMs).toBe(HOUR);
        expect(formatListingTimestamp(SERVER - HOUR)).toBe(formatRelativeTime(HOUR));
    });

    test('a full page of orders extrapolates from the time since the newest one', () => {
        learn();
        const asks = Array.from({ length: 20 }, (_, i) => ({
            price: 100,
            quantity: 1,
            createdTimestamp: at(-(40 - i) * MINUTE),
        }));
        // 19 minutes of span, 21 minutes since the newest
        expect(queueAt(asks, 100).quantity).toBeCloseTo(20 * (1 + (19 / 20) * (21 / 19)), 6);
    });

    test('a reflect buff cast a second ago is still up, and one long over is not', () => {
        learn();
        const buff = (ms) => ({
            '/buff_uniques/fierce_aura_reflect': { startTime: at(ms), duration: 20e9 },
        });
        const map = {
            '/abilities/spike_shell': {
                abilityEffects: [{ buffs: [{ uniqueHrid: '/buff_uniques/fierce_aura_reflect', duration: 20e9 }] }],
            },
        };
        expect(reflectFromBuffMap(buff(-1000), Date.now(), map)).toBe('/abilities/spike_shell');
        expect(reflectFromBuffMap(buff(-MINUTE), Date.now(), map)).toBeNull();
    });

    test('a labyrinth entry due in two hours is due in two hours', () => {
        learn();
        const forecast = forecastLabyrinthEntries({
            characterInfo: { labyrinthEntries: 1, labyrinthCooldownHours: 3, lastLabyrinthTimestamp: at(-HOUR) },
        });
        expect(forecast.msUntilNext).toBe(2 * HOUR);
    });

    test('before any stamp has been seen the device clock is used as it is', () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        expect(liveRunSeconds({ combatStartTime: at(-10 * MINUTE) })).toBe(Math.max(0, 600 + skew / 1000) || 0);
    });
});
