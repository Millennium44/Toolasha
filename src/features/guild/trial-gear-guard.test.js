/**
 * The trial gear guard: a piece of a signed-up loadout that is gone, told once, and only while it matters.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    store: new Map(),
    sent: [],
    delivers: true,
    items: null,
    loadouts: null,
    meta: null,
    week: '2026-11-06T00:00:00Z',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 30404,
        get characterItems() {
            return game.items;
        },
        get characterData() {
            return { characterLoadoutMap: game.loadouts };
        },
        getItemDetails: (hrid) => ({ name: { '/items/orions_belt': "Orion's Belt" }[hrid] }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            const next = mutate(game.store.get(key));
            if (next !== undefined) game.store.set(key, next);
            return { written: next !== undefined, value: game.store.get(key) };
        },
    },
}));
vi.mock('../notifications/notification-service.js', () => ({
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
        getOwnGuildName: () => 'SuperMoo',
        getCurrentWeekStartAt: () => game.week,
        getMemberMeta: () => game.meta,
    }),
}));

const { trialGearGuard, GEAR_GUARD_SETTING, SETTLE_MS } = await import('./trial-gear-guard.js');
const { setScheduleHourOffset } = await import('./guild-trial-schedule.js');
const { default: storage } = await import('../../core/storage.js');

const HOUR = 3_600_000;
const START = Date.parse('2026-11-09T22:00:00Z');
const BELT = '/items/orions_belt';
const hash = (item, level) => `30404::/item_locations/inventory::${item}::${level}`;
const item = (itemHrid, enhancementLevel, count = 1, id = `${itemHrid}${enhancementLevel}`) => ({
    id,
    itemHrid,
    enhancementLevel,
    count,
});
const loadout = (fields = {}) => ({
    characterID: 30404,
    name: 'Trial DPS',
    useExactEnhancement: false,
    wearableMap: { '/item_locations/waist': hash(BELT, 10), '/item_locations/head': '' },
    ...fields,
});
const messages = () => game.sent.map((entry) => entry.message);

/** Two looks far enough apart for a missing piece to be believed */
async function look(at = START - 5 * HOUR) {
    await trialGearGuard.check(at);
    await trialGearGuard.check(at + SETTLE_MS);
}

beforeEach(() => {
    globalThis.__TRIAL_MAXING__ = {};
    game.settings = { [GEAR_GUARD_SETTING]: true };
    game.store = new Map();
    game.sent = [];
    game.delivers = true;
    game.week = '2026-11-06T00:00:00Z';
    game.items = [item('/items/coin', 0, 500)];
    game.loadouts = { 41111: loadout() };
    game.meta = {
        signupWeekStartAt: game.week,
        signedUpCombatTrialHrid: '/guild_combat_trials/badger',
        signedUpCombatLoadoutID: 41111,
        signedUpSkillingTrialHrid: '',
        signedUpSkillingLoadoutID: 0,
    };
    setScheduleHourOffset(94);
});

afterEach(() => {
    trialGearGuard.disable();
    delete globalThis.__TRIAL_MAXING__;
    setScheduleHourOffset(null);
    vi.useRealTimers();
});

describe('what is warned about', () => {
    test('a sold piece, with the level the loadout names', async () => {
        await look();
        expect(messages()).toEqual(["You no longer have Orion's Belt +10, used in your Trial DPS trial loadout."]);
    });

    test('a loadout whose name ends in "trial" is not called a trial loadout twice', async () => {
        game.loadouts = { 41111: loadout({ name: 'Magic Healer TRIAL' }) };
        await look();
        expect(messages()).toEqual(["You no longer have Orion's Belt +10, used in your Magic Healer TRIAL loadout."]);
        trialGearGuard.disable();
        game.store = new Map();
        game.sent = [];
        game.loadouts = { 41111: loadout({ name: 'Magic Healer Trial', useExactEnhancement: true }) };
        game.items = [item(BELT, 0)];
        await look();
        expect(messages()[0]).toContain("Your Magic Healer Trial loadout needs Orion's Belt +10,");
    });

    test('a single look never warns, and a piece back before the second is forgotten', async () => {
        await trialGearGuard.check(START - 5 * HOUR);
        expect(game.sent).toEqual([]);
        game.items = [item(BELT, 10)];
        await trialGearGuard.check(START - 5 * HOUR + SETTLE_MS);
        game.items = [item('/items/coin', 0, 500)];
        await trialGearGuard.check(START - 5 * HOUR + 2 * SETTLE_MS);
        expect(game.sent).toEqual([]);
    });

    test('any copy does for a loadout that takes the best one, so enhancing raises nothing', async () => {
        for (const level of [0, 11]) {
            game.items = [item(BELT, level)];
            await look();
        }
        expect(game.sent).toEqual([]);
    });

    test('an exact loadout needs its level and says it changed', async () => {
        game.loadouts = { 41111: loadout({ useExactEnhancement: true }) };
        game.items = [item(BELT, 0), item(BELT, 10)];
        await look();
        expect(game.sent).toEqual([]);
        game.items = [item(BELT, 0), item(BELT, 11)];
        await look();
        expect(messages()).toEqual(["Your Trial DPS trial loadout needs Orion's Belt +10, but yours is now +11."]);
    });

    test('with the +10 sold and a +0 kept, it says which is left', async () => {
        game.loadouts = { 41111: loadout({ useExactEnhancement: true }) };
        game.items = [item(BELT, 0)];
        await look();
        expect(messages()[0]).toContain("needs Orion's Belt +10, but you now have it only at +0.");
    });

    test('of several other levels the nearest is named, the higher of two equally near', async () => {
        game.loadouts = { 41111: loadout({ useExactEnhancement: true }) };
        game.items = [item(BELT, 2), item(BELT, 9), item(BELT, 14)];
        await look();
        expect(messages()[0]).toContain('but you now have it only at +9.');
        trialGearGuard.disable();
        game.store = new Map();
        game.sent = [];
        game.items = [item(BELT, 8), item(BELT, 12)];
        await look();
        expect(messages()[0]).toContain('but yours is now +12.');
    });

    test('a piece in two slots needs two copies; a count of zero is none', async () => {
        const twice = { '/item_locations/waist': hash(BELT, 0), '/item_locations/charm': hash(BELT, 0) };
        game.loadouts = { 41111: loadout({ wearableMap: twice }) };
        game.items = [item(BELT, 0, 2), item(BELT, 10, 0)];
        await look();
        expect(game.sent).toEqual([]);
        game.items = [item(BELT, 0, 1), item(BELT, 10, 0)];
        await look();
        expect(messages()).toEqual(["You no longer have Orion's Belt, used in your Trial DPS trial loadout."]);
    });
});

describe('when nothing is warned', () => {
    test.each([
        ['TrialMaxxing is absent', () => delete globalThis.__TRIAL_MAXING__],
        ['the setting is off', () => (game.settings[GEAR_GUARD_SETTING] = false)],
        ['the inventory is not loaded', () => (game.items = null)],
        ['the inventory is empty', () => (game.items = [])],
        ['the loadout was deleted', () => (game.loadouts = {})],
        ['the map is another character’s', () => (game.loadouts = { 41111: loadout({ characterID: 7 }) })],
        ['no loadout was chosen', () => (game.meta.signedUpCombatLoadoutID = 0)],
        ['the sign-up is last week’s', () => (game.meta.signupWeekStartAt = '2026-10-30T00:00:00Z')],
        ['the start is unknown', () => setScheduleHourOffset(null)],
    ])('%s', async (_name, arrange) => {
        arrange();
        await look();
        expect(game.sent).toEqual([]);
    });

    test('once the trial the loadout is for has opened: combat an hour after skilling', async () => {
        await look(START + HOUR);
        expect(game.sent).toEqual([]);
        await look(START + 10 * 60_000);
        expect(game.sent).toHaveLength(1);
    });

    test('a skilling loadout is quiet from the start', async () => {
        game.meta = {
            ...game.meta,
            signedUpCombatTrialHrid: '',
            signedUpSkillingTrialHrid: '/guild_skilling_trials/milking',
            signedUpSkillingLoadoutID: 41111,
        };
        await look(START + 10 * 60_000);
        expect(game.sent).toEqual([]);
    });
});

describe('told once a week for each missing set', () => {
    test('not again after a reload; again when more is missing and the next week', async () => {
        await look();
        trialGearGuard.disable();
        await look(START - 4 * HOUR);
        expect(game.sent).toHaveLength(1);

        const two = {
            '/item_locations/waist': hash(BELT, 10),
            '/item_locations/hands': hash('/items/red_gloves', 0),
        };
        game.loadouts = { 41111: loadout({ wearableMap: two }) };
        await look(START - 3 * HOUR);
        expect(messages()[1]).toContain('red gloves');

        game.week = '2026-11-13T00:00:00Z';
        game.meta.signupWeekStartAt = game.week;
        await look(START + 7 * 24 * HOUR - HOUR);
        expect(game.sent).toHaveLength(3);
    });

    test('each piece once: one that returns or goes beside another is not repeated', async () => {
        const two = {
            '/item_locations/waist': hash(BELT, 10),
            '/item_locations/hands': hash('/items/red_gloves', 0),
        };
        game.loadouts = { 41111: loadout({ wearableMap: two }) };
        await look();
        expect(game.sent).toHaveLength(1);
        // The belt comes back: the gloves were told already
        game.items = [item(BELT, 10)];
        await look(START - 4 * HOUR);
        trialGearGuard.disable();
        await look(START - 3 * HOUR);
        // and gone again the same week: told already too
        game.items = [item('/items/coin', 0, 500)];
        await look(START - 2 * HOUR);
        expect(game.sent).toHaveLength(1);
    });

    test('once told, later checks leave storage alone', async () => {
        await look();
        const update = vi.spyOn(storage, 'update');
        await look(START - 4 * HOUR);
        expect(update).not.toHaveBeenCalled();
        // Another tab's record is read once, then remembered
        trialGearGuard.disable();
        await look(START - 3 * HOUR);
        await look(START - 2 * HOUR);
        expect(update).toHaveBeenCalledTimes(1);
        update.mockRestore();
    });

    test('one that reached no channel is tried again', async () => {
        game.delivers = false;
        await look();
        game.delivers = true;
        await look(START - 4 * HOUR);
        expect(game.sent).toHaveLength(1);
    });
});

test('a change is looked at after it settles, twice, and disabling leaves no timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START - 5 * HOUR);
    trialGearGuard.initialize();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(game.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(game.sent).toHaveLength(1);
    trialGearGuard.disable();
    expect(vi.getTimerCount()).toBe(0);
});
