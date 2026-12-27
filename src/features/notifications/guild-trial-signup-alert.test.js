/**
 * The "not signed up" alert: who is told, when, and that it is said once.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    values: {},
    listeners: {},
    store: new Map(),
    sent: [],
    delivers: true,
    characterId: 30404,
    guildName: 'SuperMoo',
    week: '2026-11-06T00:00:00Z',
    meta: null,
    testServer: false,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => (key in game.values ? game.values[key] : fallback),
        onSettingChange: (key, callback) => {
            game.listeners[key] = callback;
            return () => delete game.listeners[key];
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => game.characterId } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            const next = mutate(game.store.get(key));
            if (next !== undefined) game.store.set(key, next);
            return { written: next !== undefined, value: game.store.get(key) };
        },
    },
}));
vi.mock('./notification-service.js', () => ({
    default: {
        notify: (eventKey, message, options) => {
            if (game.delivers) game.sent.push({ eventKey, message, options });
            return { fired: game.delivers };
        },
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    guildXpTracker: () => ({
        getOwnGuildName: () => game.guildName,
        getCurrentWeekStartAt: () => game.week,
        getMemberMeta: (id) => (id === String(game.characterId) ? game.meta : null),
    }),
}));
vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => game.testServer }));

const { guildTrialSignupAlert, SIGNUP_SETTING, SIGNUP_HOURS_SETTING, timeLeft } =
    await import('./guild-trial-signup-alert.js');
const { setScheduleHourOffset } = await import('../guild/guild-trial-schedule.js');
const { default: storage } = await import('../../core/storage.js');

const HOUR = 3_600_000;
const START = Date.parse('2026-11-09T22:00:00Z'); // week start + 94 h
const before = (hours, minutes = 0) => START - hours * HOUR - minutes * 60_000;
const row = (fields = {}) => ({
    joinTime: '2026-10-01T10:00:00Z',
    signupWeekStartAt: game.week,
    signedUpCombatTrialHrid: '',
    signedUpSkillingTrialHrid: '',
    ...fields,
});
const messages = () => game.sent.map((entry) => entry.message);
const check = (at) => guildTrialSignupAlert.check(at);

beforeEach(() => {
    globalThis.__TRIAL_MAXING__ = {};
    game.settings = { [SIGNUP_SETTING]: true };
    game.values = {};
    game.listeners = {};
    game.store = new Map();
    game.sent = [];
    game.delivers = true;
    game.characterId = 30404;
    game.guildName = 'SuperMoo';
    game.week = '2026-11-06T00:00:00Z';
    game.testServer = false;
    game.meta = row();
    setScheduleHourOffset(94);
});

afterEach(() => {
    guildTrialSignupAlert.stop();
    delete globalThis.__TRIAL_MAXING__;
    setScheduleHourOffset(null);
    vi.useRealTimers();
});

describe('what is said', () => {
    test('nothing before the window, then the time left and what is missing', async () => {
        await check(before(12, 1));
        expect(game.sent).toEqual([]);
        await check(before(11, 40));
        expect(messages()).toEqual(['Guild trials start in 11h 40m. You have not signed up for either trial.']);
        expect(game.sent[0].options.setting).toBe(SIGNUP_SETTING);
    });

    test('one of two signed up names the other', async () => {
        game.meta = row({ signedUpSkillingTrialHrid: '/guild_skilling_trials/milking' });
        await check(before(2));
        expect(messages()).toEqual(['Guild trials start in 2h. You have not signed up for a combat trial.']);
        game.sent = [];
        game.store = new Map();
        game.meta = row({ signedUpCombatTrialHrid: '/guild_combat_trials/badger' });
        await check(before(0, 40));
        expect(messages()).toEqual(['Guild trials start in 40m. You have not signed up for a skilling trial.']);
    });

    test('a row left over from the last cycle is no sign-up', async () => {
        game.meta = row({
            signupWeekStartAt: '2026-10-30T00:00:00Z',
            signedUpCombatTrialHrid: '/guild_combat_trials/badger',
            signedUpSkillingTrialHrid: '/guild_skilling_trials/milking',
        });
        await check(before(3));
        expect(messages()).toEqual(['Guild trials start in 3h. You have not signed up for either trial.']);
    });

    test('the hours setting moves the window', async () => {
        game.values[SIGNUP_HOURS_SETTING] = 24;
        await check(before(20));
        expect(game.sent).toHaveLength(1);
    });
});

describe('when nothing is said', () => {
    test.each([
        ['TrialMaxxing is absent', () => delete globalThis.__TRIAL_MAXING__],
        ['the setting is off', () => (game.settings[SIGNUP_SETTING] = false)],
        ['guild trials are off', () => (game.settings.guildTrialsInfo = false)],
        ['there is no guild', () => (game.guildName = null)],
        ['there is no row', () => (game.meta = null)],
        ['the row was not carried, so it has no stamp', () => (game.meta = row({ signupWeekStartAt: null }))],
        ['the cycle is unknown', () => (game.week = null)],
        ['the start is unknown', () => setScheduleHourOffset(null)],
        ['the row is ahead of the guild', () => (game.meta = row({ signupWeekStartAt: '2026-11-13T00:00:00Z' }))],
        ['joined after the week began', () => (game.meta = row({ joinTime: '2026-11-06T09:00:00Z' }))],
        [
            'both are signed up',
            () =>
                (game.meta = row({
                    signedUpCombatTrialHrid: '/guild_combat_trials/badger',
                    signedUpSkillingTrialHrid: '/guild_skilling_trials/milking',
                })),
        ],
    ])('%s', async (_name, arrange) => {
        arrange();
        await check(before(3));
        expect(game.sent).toEqual([]);
    });

    test('once the skilling trial has started', async () => {
        await check(START);
        expect(game.sent).toEqual([]);
    });

    test('the test server lets a member who joined today take part', async () => {
        game.testServer = true;
        game.meta = row({ joinTime: '2026-11-06T09:00:00Z' });
        await check(before(3));
        expect(game.sent).toHaveLength(1);
    });

    test('TrialMaxxing starting after us is picked up by the next check', async () => {
        delete globalThis.__TRIAL_MAXING__;
        await check(before(3));
        globalThis.__TRIAL_MAXING__ = {};
        await check(before(2));
        expect(game.sent).toHaveLength(1);
    });
});

describe('said once', () => {
    test('a reload, then signing up for one and then the other, does not repeat it', async () => {
        await check(before(5));
        guildTrialSignupAlert.stop();
        await check(before(4));
        game.meta = row({ signedUpSkillingTrialHrid: '/guild_skilling_trials/milking' });
        await check(before(3));
        game.meta = row({
            signedUpSkillingTrialHrid: '/guild_skilling_trials/milking',
            signedUpCombatTrialHrid: '/guild_combat_trials/badger',
        });
        await check(before(2));
        expect(game.sent).toHaveLength(1);
    });

    test('a newly missing kind is told, and so is the next week and another character', async () => {
        game.meta = row({ signedUpSkillingTrialHrid: '/guild_skilling_trials/milking' });
        await check(before(5));
        game.meta = row();
        await check(before(4));
        expect(game.sent).toHaveLength(2);
        game.characterId = 7;
        await check(before(3));
        expect(game.sent).toHaveLength(3);
        game.characterId = 30404;
        game.week = '2026-11-13T00:00:00Z';
        await check(before(3) + 7 * 24 * HOUR);
        expect(game.sent).toHaveLength(4);
    });

    test('once told, later checks leave storage alone, until the character is left', async () => {
        await check(before(5));
        const update = vi.spyOn(storage, 'update');
        await check(before(4));
        expect(update).not.toHaveBeenCalled();
        guildTrialSignupAlert.reset();
        await check(before(3));
        await check(before(2));
        expect(update).toHaveBeenCalledTimes(1);
        expect(game.sent).toHaveLength(1);
        update.mockRestore();
    });

    test('one that reached no channel is tried again', async () => {
        game.delivers = false;
        await check(before(5));
        game.delivers = true;
        await check(before(4));
        expect(game.sent).toHaveLength(1);
    });
});

describe('the guild panel’s countdown', () => {
    const panel = (at, startsInMs, kind = 'skilling') => guildTrialSignupAlert.notePanel({ startsInMs, kind, at });

    test('wins when it disagrees by more than five minutes', () => {
        panel(before(10), 8 * HOUR);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(before(2));
    });

    test('does not win for a small difference, a combat countdown, or a coarse far one', () => {
        panel(before(10), 10 * HOUR - 4 * 60_000);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(START);
        panel(before(10), 11 * HOUR, 'combat');
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(START);
        panel(before(10), 11 * HOUR, null);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(START);
        panel(before(50, 30), 50 * HOUR);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(START);
    });

    test('is not taken for this cycle when it counts to tomorrow’s on the test server', () => {
        game.testServer = true;
        setScheduleHourOffset(21);
        panel(Date.parse('2026-11-06T23:00:00Z'), 22 * HOUR);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(Date.parse('2026-11-06T21:00:00Z'));
    });

    test('stands alone with no offset, and is dropped with the week or the character', () => {
        setScheduleHourOffset(null);
        panel(before(10), 8 * HOUR);
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(before(2));
        expect(guildTrialSignupAlert.startAt('2026-11-13T00:00:00Z')).toBe(null);
        guildTrialSignupAlert.reset();
        expect(guildTrialSignupAlert.startAt(game.week)).toBe(null);
    });
});

describe('the timer', () => {
    test('checks each minute while the setting is on and stops with it', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(before(13));
        guildTrialSignupAlert.start();
        await vi.advanceTimersByTimeAsync(61 * 60_000);
        expect(game.sent).toHaveLength(1);
        game.settings[SIGNUP_SETTING] = false;
        game.listeners[SIGNUP_SETTING]();
        expect(vi.getTimerCount()).toBe(0);
    });
});

test('time left is read in hours and minutes', () => {
    expect([timeLeft(12 * HOUR), timeLeft(11 * HOUR + 40 * 60_000), timeLeft(59_000)]).toEqual([
        '12h',
        '11h 40m',
        '1m',
    ]);
});
