import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({
    data: new Map(),
    get: vi.fn(async (key, store, fallback) => fallback),
    set: vi.fn(),
    delete: vi.fn(async () => true),
    getMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, null]))),
    getAllKeys: vi.fn(async () => []),
    tryGetAllKeys: vi.fn(async () => []),
    tryGet: vi.fn(async (key, store) => {
        const value = await storageMock.get(key, store, null);
        return { found: value != null, value };
    }),
    putAll: vi.fn(async () => 0),
    isQuotaExceeded: vi.fn(() => false),
}));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char-1' } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: networthHistory, seriesStore } = await import('./networth-history.js');
const { default: networthMovers } = await import('./networth-movers.js');
const { RULE_VERSIONS, SEALS_COVERED_SINCE, ruleKey, stepsAfter } = await import('./networth-markers.js');

const HOUR = 3_600_000;
const LAB = 'networth_includeLabyrinthTokens';
const LAB_RULE = ruleKey(LAB);
const COWBELLS = 'networth_includeCowbells';
const TOKEN = '/items/labyrinth_token';
const WISDOM = '/items/seal_of_wisdom';
const CRIT = '/items/seal_of_critical_rate';

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
    for (const fn of Object.values(storageMock)) fn.mockClear?.();
    storageMock.get.mockImplementation(async (key, store, fallback) => fallback);
    storageMock.set.mockReset();
    networthHistory.history = [];
    networthHistory.characterId = 'char-1';
    networthHistory.markerState = null;
    networthMovers.reset();
    seriesStore.forget();
});

afterEach(() => {
    vi.useRealTimers();
});

/** A reading with tokens and two seal stacks; seals valued only when `sealsValued` */
const reading = ({ sealsValued, tokenValue = 5_000, valuation }) => {
    const wisdom = sealsValued ? 123_000 : 0;
    const crit = sealsValued ? 81_000 : 0;
    const inventory = [
        { itemHrid: TOKEN, enhancementLevel: 0, count: 100, value: tokenValue },
        { itemHrid: WISDOM, enhancementLevel: 0, count: 4, value: wisdom },
        { itemHrid: CRIT, enhancementLevel: 0, count: 2, value: crit },
        { itemHrid: '/items/cowbell', enhancementLevel: 0, count: 10, value: 0 },
    ];
    const items = inventory.reduce((sum, item) => sum + item.value, 0);
    return {
        totalNetworth: 1_000_000 + items,
        coins: 1_000_000,
        excluded: { total: 0, items: [] },
        currentAssets: {
            inventory: { value: items, breakdown: inventory },
            equipped: { value: 0, breakdown: [] },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
        valuation,
    };
};

const signature = (extra = {}) => ({
    [LAB]: true,
    [COWBELLS]: false,
    ...Object.fromEntries(Object.entries(RULE_VERSIONS).map(([id, rule]) => [ruleKey(id), rule.version])),
    ...extra,
});

const take = async (data) => {
    networthHistory.networthFeature = { currentData: data };
    vi.advanceTimersByTime(HOUR);
    await networthHistory.takeSnapshot();
    return networthHistory.history.at(-1);
};

describe('coverage versions through the reading path', () => {
    test('a state an older build stored after the widening (no versions) marks the revaluation (version 1 to 2)', async () => {
        storageMock.get.mockImplementation(async (key, store, fallback) =>
            key === 'networthMarkerState_char-1'
                ? { t: SEALS_COVERED_SINCE + 24 * HOUR, settings: { [LAB]: true, [COWBELLS]: false } }
                : fallback
        );
        await networthMovers.load('char-1');
        networthHistory.markerState = await networthHistory._loadMarkerState('char-1');
        const point = await take(reading({ sealsValued: true, valuation: signature() }));
        expect(point.marker.changes).toEqual([{ id: LAB_RULE, from: 1, to: 2 }]);
        const next = await take(reading({ sealsValued: true, valuation: signature() }));
        expect(next.marker).toBeUndefined();
        expect(networthHistory.pendingChanges(reading({ sealsValued: true, valuation: signature() }))).toEqual([]);
    });

    test('a state stored before the widening: the first reading under this build marks the seals exactly', async () => {
        await networthMovers.load('char-1');
        // The last reading before this build, under a build that left the seals at 0
        await take(reading({ sealsValued: false, valuation: { [LAB]: true, [COWBELLS]: false } }));
        // As if the page closed and the state was read back from an older build's write before the widening
        networthHistory.markerState = {
            t: SEALS_COVERED_SINCE - HOUR,
            settings: { [LAB]: true, [COWBELLS]: false, [LAB_RULE]: 0 },
        };
        const point = await take(reading({ sealsValued: true, tokenValue: 6_000, valuation: signature() }));
        expect(point.marker.changes).toEqual([
            { id: LAB_RULE, from: 0, to: 2, step: 204_000, stepCounted: 204_000, prevT: expect.any(Number) },
        ]);
        // The token's own move (5,000 to 6,000) is the market, and stays growth
        expect(point.marker.step).toBe(204_000);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(204_000);
        // The next reading does not mark it again
        const next = await take(reading({ sealsValued: true, tokenValue: 6_000, valuation: signature() }));
        expect(next.marker).toBeUndefined();
    });

    test('a release that widens a switch marks the next reading with the newly covered rows', async () => {
        const saved = RULE_VERSIONS[COWBELLS];
        try {
            await networthMovers.load('char-1');
            const before = signature({ [COWBELLS]: true });
            await take(reading({ sealsValued: false, valuation: before }));
            // A pretend widening: cowbells version 2 also covers wisdom seals (to reuse the fixture's rows). The crit
            // seal's move is not in what it added, so it stays growth
            RULE_VERSIONS[COWBELLS] = {
                version: 2,
                added: { 2: (hrid) => hrid === WISDOM },
                notes: { 2: 'now also covers wisdom seals' },
            };
            const later = reading({ sealsValued: true, valuation: { ...before, [ruleKey(COWBELLS)]: 2 } });
            const point = await take(later);
            expect(point.marker.changes).toEqual([
                {
                    id: ruleKey(COWBELLS),
                    from: 1,
                    to: 2,
                    step: 123_000,
                    stepCounted: 123_000,
                    prevT: expect.any(Number),
                },
            ]);
        } finally {
            RULE_VERSIONS[COWBELLS] = saved;
        }
    });

    test('a widening already marked anywhere in the history (another device, days earlier) is not marked again', async () => {
        await networthMovers.load('char-1');
        await take(reading({ sealsValued: false, valuation: { [LAB]: true, [COWBELLS]: false } }));
        const elsewhere = {
            t: Date.now() - 5 * 24 * HOUR,
            total: 1,
            marker: {
                changes: [{ id: LAB_RULE, from: 0, to: 2, step: 200_000, stepCounted: 200_000 }],
                step: 200_000,
                stepCounted: 200_000,
                unseparated: [],
                raw: 200_000,
            },
        };
        networthHistory.history = [elsewhere, ...networthHistory.history];
        networthHistory.markerState = {
            t: SEALS_COVERED_SINCE - HOUR,
            settings: { [LAB]: true, [COWBELLS]: false, [LAB_RULE]: 0 },
        };
        const point = await take(reading({ sealsValued: true, valuation: signature() }));
        expect(point.marker).toBeUndefined();
    });

    test('seals revalued to their decompose value: the drop is marked as a step, not read as a loss', async () => {
        await networthMovers.load('char-1');
        const v1 = signature({ [LAB_RULE]: 1 });
        await take(reading({ sealsValued: true, valuation: v1 }));
        const lower = reading({ sealsValued: true, valuation: signature() });
        for (const row of lower.currentAssets.inventory.breakdown) {
            if (row.itemHrid === WISDOM || row.itemHrid === CRIT) {
                lower.totalNetworth -= row.value - row.value / 10;
                row.value /= 10;
            }
        }
        const point = await take(lower);
        // 204,000 of seals become 20,400
        expect(point.marker.step).toBe(-183_600);
        expect(point.marker.changes[0]).toMatchObject({ id: LAB_RULE, from: 1, to: 2 });
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(-183_600);
    });

    test('a stored 0 to 1 marker that measured a fall still does not take over from a later device', () => {
        const change = (step, prevT) => ({ id: LAB_RULE, from: 0, to: 1, step, stepCounted: step, prevT });
        const marked = (t, c) => ({ t, total: 1, marker: { changes: [c], step: c.step, stepCounted: c.step } });
        // The earlier marker has a point inside its span; the later one measured a fall from 0, which is no placement
        const history = [{ t: 15, total: 1 }, marked(20, change(900, 10)), marked(50, change(-500, 40))];
        expect(stepsAfter(history, 0).step).toBe(900);
    });
});
