import { beforeEach, describe, expect, test, vi } from 'vitest';

const disk = vi.hoisted(() => ({ records: new Map(), readFails: false, writeFails: false }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            if (disk.readFails) return null;
            return disk.records.has(key)
                ? { found: true, value: structuredClone(disk.records.get(key)) }
                : { found: false, value: null };
        },
        update: async (key, mutate) => {
            if (disk.writeFails) return null;
            const next = mutate(structuredClone(disk.records.get(key)), disk.records.has(key));
            if (next === undefined) return { written: false, value: disk.records.get(key) };
            disk.records.set(key, structuredClone(next));
            return { written: true, value: structuredClone(next) };
        },
    },
}));
const rates = vi.hoisted(() => ({ byType: {}, limited: {} }));
vi.mock('./skilling-adapter.js', () => {
    const nameIn = (skills) => (actionType) => {
        const name = String(actionType || '').replace('/action_types/', '');
        return skills.includes(name) ? name : null;
    };
    const planned = ['milking', 'foraging', 'woodcutting'];
    return {
        plannedSkillOf: nameIn(planned),
        ratedSkillOf: nameIn([...planned, 'crafting']),
        skillingRates: (_state, actionType, { limitSales = false } = {}) =>
            (limitSales && rates.limited[actionType]) || rates.byType[actionType] || [],
    };
});

import dataManager from '../../core/data-manager.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { buildCharacterAction } from '../../__fixtures__/wire/character-actions.js';
import {
    applyExclusions,
    emptyInputs,
    excludedIds,
    inputsKey,
    loadRoadmapInputs,
    mergeRoadmapInputs,
    otherIncomeFromHistory,
    planInputs,
    saveRoadmapInputs,
    sharesFromQueue,
    skillEarningsPerDay,
} from './roadmap-inputs.js';

const ID = 900_001;
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const MILKING = '/action_types/milking';
const FORAGING = '/action_types/foraging';
const COMBAT = '/action_types/combat';
const KEY = inputsKey(ID);

const action = (name, overrides) => {
    const [skill, hrid] = name.split('/');
    return buildCharacterAction({ actionHrid: `/actions/${skill}/${hrid}`, ...overrides });
};
const HOUR_EACH = () => 3600;

beforeEach(() => {
    disk.records.clear();
    disk.readFails = false;
    disk.writeFails = false;
    rates.byType = {};
    rates.limited = {};
    dataManager.initClientData = {
        actionDetailMap: Object.fromEntries(
            ['milking/cow', 'milking/holy_cow', 'foraging/egg', 'woodcutting/tree', 'crafting/bow', 'combat/fly'].map(
                (name) => [`/actions/${name}`, { type: `/action_types/${name.split('/')[0]}`, baseTimeCost: 10e9 }]
            )
        ),
    };
});

describe('saved inputs', () => {
    test('nothing stored reads as defaults', async () => {
        expect(await loadRoadmapInputs(ID)).toEqual(emptyInputs(ID));
    });

    test('an unreadable or foreign record is not read as "nothing excluded", and is not written over', async () => {
        disk.records.set(KEY, { v: 1, characterId: 5, excluded: { a: { x: true, at: 1 } } });
        expect(await loadRoadmapInputs(ID)).toBeNull();
        expect(await saveRoadmapInputs(ID, { exclude: ['b'] })).toBeNull();
        expect(disk.records.get(KEY).excluded).toEqual({ a: { x: true, at: 1 } });

        disk.records.set(KEY, 'damaged');
        expect(await loadRoadmapInputs(ID)).toBeNull();
        expect(await saveRoadmapInputs(ID, { exclude: ['b'] })).toBeNull();
        expect(disk.records.get(KEY)).toBe('damaged');

        const damaged = { v: 1, characterId: ID, excluded: ['gear:a:0'] };
        disk.records.set(KEY, damaged);
        expect(await loadRoadmapInputs(ID)).toBeNull();
        expect(await saveRoadmapInputs(ID, { horizonDays: 7 })).toBeNull();
        expect(disk.records.get(KEY)).toEqual(damaged);

        disk.readFails = true;
        expect(await loadRoadmapInputs(ID)).toBeNull();
        expect(await loadRoadmapInputs(null)).toBeNull();
    });

    test('a failed write answers null', async () => {
        disk.writeFails = true;
        expect(await saveRoadmapInputs(ID, { horizonDays: 7 })).toBeNull();
    });

    test('a change keeps the other fields, the exclusions and what a newer build stored', async () => {
        disk.records.set(KEY, {
            v: 2,
            characterId: ID,
            later: { kept: true },
            excluded: { 'gear:a:0': { x: true, at: 10 } },
        });
        await saveRoadmapInputs(ID, { otherIncomePerDay: 1000, exclude: ['room:b:2'] }, 100);
        const stored = await saveRoadmapInputs(ID, { horizonDays: 7 }, 200);
        expect(stored).toMatchObject({
            v: 2,
            later: { kept: true },
            horizonDays: { value: 7, at: 200 },
            otherIncomePerDay: { value: 1000, at: 100 },
        });
        expect([...excludedIds(stored)]).toEqual(['gear:a:0', 'room:b:2']);
    });

    test('taking a piece off the list leaves a stamped entry, later than the exclusion even on a slow clock', async () => {
        await saveRoadmapInputs(ID, { exclude: ['gear:a:0'] }, 500);
        const stored = await saveRoadmapInputs(ID, { include: ['gear:a:0'] }, 100);
        expect(stored.excluded['gear:a:0']).toEqual({ x: false, at: 501 });
        expect(excludedIds(stored).size).toBe(0);
    });

    test('an excluded room level takes the level after it with it', () => {
        const purchases = [
            { id: 'room:1', after: null },
            { id: 'room:2', after: 'room:1' },
            { id: 'gear', after: null },
        ];
        expect(applyExclusions(purchases, new Set(['room:1'])).map((p) => p.id)).toEqual(['gear']);
        expect(applyExclusions(purchases, new Set())).toEqual(purchases);
    });
});

describe('two devices', () => {
    const record = (over) => ({ ...emptyInputs(ID), ...over });

    test('each field comes from whoever set it last, and no exclusion is lost either way round', () => {
        const local = record({
            horizonDays: { value: 7, at: 20 },
            excluded: { a: { x: true, at: 5 }, c: { x: true, at: 5 } },
        });
        const incoming = record({
            horizonDays: { value: 90, at: 10 },
            otherIncomePerDay: { value: 3, at: 30 },
            excluded: { b: { x: true, at: 8 }, c: { x: false, at: 9 } },
            later: 1,
        });
        for (const merged of [mergeRoadmapInputs(local, incoming), mergeRoadmapInputs(incoming, local)]) {
            expect(merged.horizonDays.value).toBe(7);
            expect(merged.otherIncomePerDay.value).toBe(3);
            expect([...excludedIds(merged)].sort()).toEqual(['a', 'b']);
            expect(merged.later).toBe(1);
        }
    });

    test('at the same instant an exclusion stands', () => {
        const on = record({ excluded: { a: { x: true, at: 5 } } });
        const off = record({ excluded: { a: { x: false, at: 5 } } });
        expect(excludedIds(mergeRoadmapInputs(on, off)).has('a')).toBe(true);
        expect(excludedIds(mergeRoadmapInputs(off, on)).has('a')).toBe(true);
    });

    test('a side with no record takes the other, and the sync is told about the fold', () => {
        const only = record({});
        expect(mergeRoadmapInputs(undefined, only)).toBe(only);
        expect(mergeRoadmapInputs(only, null)).toBe(only);
        expect(mergeForKey('settings', KEY)).toMatchObject({ liveSafe: true });
    });
});

describe('the schedule from the queue', () => {
    test('counted rows take their time and the endless one the rest of the day, whatever the array order', () => {
        const queue = [
            action('foraging/egg', { ordinal: 2 }),
            action('milking/cow', { ordinal: 1, hasMaxCount: true, maxCount: 10, currentCount: 4 }),
        ];
        expect(sharesFromQueue(queue, HOUR_EACH)).toEqual({ [FORAGING]: 0.75, [MILKING]: 0.25 });
    });

    test('nothing after an endless action counts, and finished rows are skipped', () => {
        const queue = [
            action('milking/cow', { ordinal: 1, isDone: true }),
            action('foraging/egg', { ordinal: 2 }),
            action('milking/cow', { ordinal: 3 }),
        ];
        expect(sharesFromQueue(queue, HOUR_EACH)).toEqual({ [FORAGING]: 1 });
    });

    test('time spent fighting is nobody’s, and three skills at most are kept', () => {
        expect(sharesFromQueue([action('combat/fly', { ordinal: 1 })], HOUR_EACH)).toEqual({});
        const count = (name, hours, ordinal) => action(name, { ordinal, hasMaxCount: true, maxCount: hours });
        const queue = [
            count('milking/cow', 2, 1),
            count('foraging/egg', 6, 2),
            count('woodcutting/tree', 4, 3),
            count('crafting/bow', 1, 4),
            action('combat/fly', { ordinal: 5 }),
        ];
        const shares = sharesFromQueue(queue, HOUR_EACH);
        // Crafting is beside them: the planner has to say that it leaves it out
        expect(Object.keys(shares)).toEqual([FORAGING, '/action_types/woodcutting', MILKING, '/action_types/crafting']);
        expect(shares[FORAGING]).toBeCloseTo(0.25, 9);
        expect(sharesFromQueue([], HOUR_EACH)).toEqual({});
    });
});

const rateRow = (actionHrid, goldPerHour, known = true) => ({ actionHrid, goldPerHour, known });
const withShares = (shares) => ({ characterId: ID, schedule: { hoursPerDay: 24, shares } });

describe('what the planned skills earn', () => {
    test('the queued action of each skill, else its best one', () => {
        rates.byType[MILKING] = [rateRow('/actions/milking/cow', 10), rateRow('/actions/milking/holy_cow', 100)];
        rates.byType[FORAGING] = [rateRow('/actions/foraging/egg', 40), rateRow('/actions/foraging/x', 20)];
        const state = withShares({ [MILKING]: 0.5, [FORAGING]: 0.25 });
        expect(skillEarningsPerDay(state, [action('milking/cow')])).toBe(10 * 12 + 40 * 6);
        expect(skillEarningsPerDay(withShares({}), [])).toBe(0);
    });

    test('a skill that is not planned earns outside the plan, and its time is not given to the others', () => {
        const crafting = '/action_types/crafting';
        rates.byType[MILKING] = [rateRow('/actions/milking/cow', 10)];
        rates.byType[crafting] = [rateRow('/actions/crafting/bow', 1_000)];
        const queue = [
            action('crafting/bow', { ordinal: 1, hasMaxCount: true, maxCount: 18, currentCount: 0 }),
            action('milking/cow', { ordinal: 2 }),
        ];
        const shares = sharesFromQueue(queue, HOUR_EACH);
        expect(shares).toEqual({ [crafting]: 0.75, [MILKING]: 0.25 });
        expect(skillEarningsPerDay(withShares(shares), queue)).toBe(10 * 6);
    });

    test('with nothing queued, the best action is one that sells; a queued one counts all it makes', () => {
        rates.byType[MILKING] = [rateRow('/actions/milking/cow', 10), rateRow('/actions/milking/holy_cow', 900)];
        rates.limited[MILKING] = [
            rateRow('/actions/milking/cow', 8),
            { ...rateRow('/actions/milking/holy_cow', null, false), unpriced: [], unsold: ['/items/holy_milk'] },
        ];
        const state = withShares({ [MILKING]: 1 });
        expect(skillEarningsPerDay(state, [])).toBe(8 * 24);
        expect(skillEarningsPerDay(state, [action('milking/holy_cow')])).toBe(900 * 24);
        rates.limited[MILKING] = rates.limited[MILKING].slice(1);
        expect(skillEarningsPerDay(state, [])).toBeNull();
    });

    test('an unknown rate is unknown, never 0', () => {
        rates.byType[MILKING] = [rateRow('/actions/milking/cow', null, false)];
        expect(skillEarningsPerDay(withShares({ [MILKING]: 1 }), [action('milking/cow')])).toBeNull();
        rates.byType[MILKING] = [
            rateRow('/actions/milking/cow', 10),
            rateRow('/actions/milking/holy_cow', null, false),
        ];
        expect(skillEarningsPerDay(withShares({ [MILKING]: 1 }), [])).toBeNull();
        rates.byType[MILKING] = [];
        expect(skillEarningsPerDay(withShares({ [MILKING]: 1 }), [])).toBeNull();
    });
});

describe('other income', () => {
    /** One reading a day, the last one now */
    const series = (totals) => totals.map((total, i) => ({ t: NOW - (totals.length - 1 - i) * DAY, total }));

    test('average daily growth less what the skills earn, with the middle of the daily changes as range', () => {
        const points = series([1000, 1100, 1200, 1500, 1600, 1700]);
        expect(otherIncomeFromHistory(points, { earningsPerDay: 40, now: NOW })).toEqual({
            value: 100,
            low: 60,
            high: 100,
            from: 'history',
        });
    });

    test('only the last 14 days, and only the last reading of each', () => {
        const old = { t: NOW - 40 * DAY, total: 5 };
        const early = { t: NOW - DAY - 3_600_000, total: 1 };
        const points = [old, early, ...series([0, 100, 200, 300, 400])];
        expect(otherIncomeFromHistory(points, { earningsPerDay: 0, now: NOW }).value).toBe(100);
    });

    test('fewer than 5 days, no history, or an unknown rate give none, and a fall is not negative income', () => {
        const none = { value: 0, low: 0, high: 0, from: 'none' };
        const short = series([1, 2, 3, 4]);
        for (const points of [short, [], null]) {
            expect(otherIncomeFromHistory(points, { earningsPerDay: 0, now: NOW })).toEqual({
                ...none,
                why: 'short-history',
            });
        }
        expect(otherIncomeFromHistory(series([1, 2, 3, 4, 5]), { earningsPerDay: null, now: NOW })).toEqual({
            ...none,
            why: 'unpriced',
        });
        const falling = series([900, 800, 700, 600, 500]);
        expect(otherIncomeFromHistory(falling, { earningsPerDay: 0, now: NOW })).toMatchObject({
            value: 0,
            low: 0,
            high: 0,
            from: 'history',
        });
    });
});

describe('planInputs', () => {
    const state = Object.freeze({ characterId: ID, schedule: { hoursPerDay: 24, shares: {} } });
    const points = [0, 1, 2, 3, 4].map((i) => ({ t: NOW - (4 - i) * DAY, total: 1000 * i }));

    test('the queue and the history, when nothing is saved', () => {
        rates.byType[MILKING] = [rateRow('/actions/milking/cow', 10)];
        const out = planInputs(state, emptyInputs(ID), { actions: [action('milking/cow')], points, now: NOW });
        expect(out.state.schedule.shares).toEqual({ [MILKING]: 1 });
        expect(out.state.otherIncomePerDay).toEqual({ value: 760, low: 760, high: 760, from: 'history' });
        expect(out).toMatchObject({ horizonHours: 720, sharesFrom: 'queue', incomeWhy: null });
        expect(out.excluded.size).toBe(0);
        expect(state.schedule.shares).toEqual({});
    });

    test('what the player set wins: shares, a typed income of 0, horizon and exclusions', () => {
        const inputs = {
            ...emptyInputs(ID),
            horizonDays: { value: 7, at: 1 },
            shares: { value: { [FORAGING]: 3, [MILKING]: 1, [COMBAT]: 5 }, at: 1 },
            otherIncomePerDay: { value: 0, at: 1 },
            excluded: { a: { x: true, at: 1 } },
        };
        const out = planInputs(state, inputs, { actions: [], points, now: NOW });
        expect(out.state.schedule.shares).toEqual({ [FORAGING]: 0.75, [MILKING]: 0.25 });
        expect(out.state.otherIncomePerDay).toEqual({ value: 0, low: 0, high: 0, from: 'typed' });
        expect(out).toMatchObject({ horizonHours: 168, sharesFrom: 'picked' });
        expect([...out.excluded]).toEqual(['a']);
    });
});
