import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { getSetting: (id, fallback) => fallback } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => null, getItemDetails: () => null },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => null,
    getItemPriceInfo: () => null,
    getItemPrices: () => new Map(),
    getModeBookSellPrice: () => null,
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ IRONCOW_VALUATION_SETTING: 'profitCalc_ironCowValuation' }));

const {
    RULE_VERSIONS,
    SEALS_COVERED_SINCE,
    separableRows,
    readValuationSignature,
    diffSignatures,
    withRuleVersions,
    buildMarker,
    describeChanges,
    countedShares,
    stepsAfter,
    withoutSteps,
    mergeMarkers,
    ruleKey,
} = await import('./networth-markers.js');
const { LABYRINTH_VALUED_HRIDS, SEAL_HRIDS } = await import('../../utils/token-valuation.js');
const { GUILD_CREDIT_HRIDS } = await import('../../utils/guild-credit-hrids.js');
const { isGuildTokenHrid } = await import('../guild/guild-token-value.js');

const LAB = 'networth_includeLabyrinthTokens';
const LAB_RULE = ruleKey(LAB);
const TOKEN = '/items/labyrinth_token';
const WISDOM = '/items/seal_of_wisdom';
const CRIT = '/items/seal_of_critical_rate';
const HOUR = 3_600_000;

/**
 * The rows each include switch covers, as of its pinned version. Widening a set (a new seal, a new credit color,
 * another token kind under a switch) without bumping the switch's version leaves every player's next reading with
 * an unmarked step that counts as growth. Probes cover hrids that are not in any set, so a predicate that starts
 * matching them is caught too.
 */
const PROBES = [
    ...LABYRINTH_VALUED_HRIDS,
    ...GUILD_CREDIT_HRIDS,
    '/items/task_token',
    '/items/task_crystal',
    '/items/cowbell',
    '/items/bag_of_10_cowbells',
    '/items/guild_token',
    '/items/coin',
    '/items/chimerical_token',
    '/items/sinister_token',
    '/items/enchanted_token',
    '/items/pirate_token',
    '/items/scroll_of_wisdom',
    '/items/labyrinth_key',
].sort();

const PINNED = {
    networth_includeTaskTokens: { version: 2, covers: ['/items/task_crystal', '/items/task_token'] },
    networth_includeLabyrinthTokens: {
        version: 2,
        covers: [
            TOKEN,
            '/items/seal_of_action_speed',
            '/items/seal_of_attack_speed',
            '/items/seal_of_cast_speed',
            '/items/seal_of_combat_drop',
            '/items/seal_of_critical_rate',
            '/items/seal_of_damage',
            '/items/seal_of_efficiency',
            '/items/seal_of_gathering',
            '/items/seal_of_gourmet',
            '/items/seal_of_processing',
            '/items/seal_of_rare_find',
            '/items/seal_of_wisdom',
        ].sort(),
    },
    networth_includeGuildTokens: { version: 1, covers: ['/items/guild_token'] },
    networth_includeGuildCredits: {
        version: 1,
        covers: [
            '/items/blue_guild_credit',
            '/items/brown_guild_credit',
            '/items/gold_guild_credit',
            '/items/green_guild_credit',
            '/items/purple_guild_credit',
            '/items/red_guild_credit',
            '/items/silver_guild_credit',
            '/items/white_guild_credit',
        ],
    },
    networth_includeCowbells: { version: 1, covers: ['/items/cowbell'] },
};

const BUMP =
    'changed what an include switch values: bump its version in RULE_VERSIONS (networth-markers.js), add the new ' +
    'rows to `added[version]` and a line to `notes[version]`, then update PINNED here';

describe('coverage versions are pinned to what each switch covers', () => {
    test('every include switch has a version and a pin', () => {
        expect(Object.keys(RULE_VERSIONS).sort()).toEqual(Object.keys(PINNED).sort());
    });

    test.each(Object.keys(PINNED))('%s covers what its pinned version says', (id) => {
        const covers = PROBES.filter((hrid) => separableRows(id)(hrid));
        expect({ version: RULE_VERSIONS[id].version, covers }, `${id} ${BUMP}`).toEqual(PINNED[id]);
    });

    test('the history predicates agree with the calculation sets they copy', () => {
        const lab = separableRows(LAB);
        for (const hrid of PROBES) {
            expect(lab(hrid), `${hrid}: ${BUMP}`).toBe(LABYRINTH_VALUED_HRIDS.has(hrid));
            expect(separableRows('networth_includeGuildCredits')(hrid), `${hrid}: ${BUMP}`).toBe(
                GUILD_CREDIT_HRIDS.has(hrid)
            );
            expect(separableRows('networth_includeGuildTokens')(hrid), `${hrid}: ${BUMP}`).toBe(isGuildTokenHrid(hrid));
        }
        expect(PINNED.networth_includeGuildTokens.covers).toEqual(PROBES.filter(isGuildTokenHrid));
        expect(PINNED[LAB].covers).toEqual([...LABYRINTH_VALUED_HRIDS].sort());
        expect(PINNED.networth_includeGuildCredits.covers).toEqual([...GUILD_CREDIT_HRIDS].sort());
    });

    test('each version past 0 names the rows it added and says so', () => {
        for (const [id, rule] of Object.entries(RULE_VERSIONS)) {
            for (let v = 2; v <= rule.version; v += 1) {
                expect(typeof rule.added[v], `${id} v${v} needs added[${v}]`).toBe('function');
                expect(rule.notes[v], `${id} v${v} needs notes[${v}]`).toBeTruthy();
            }
        }
        // The labyrinth widening of 2026-11-21: version 1 added exactly the seal scrolls
        const added = RULE_VERSIONS[LAB].added[1];
        expect(PROBES.filter(added)).toEqual([...SEAL_HRIDS].sort());
        // Version 2 revalued the seals and the boxes that hold tokens and seals
        const revalued = RULE_VERSIONS[LAB].added[2];
        expect(PROBES.filter(revalued)).toEqual([...SEAL_HRIDS].sort());
        expect(revalued('/items/purdoras_box_combat')).toBe(true);
        expect(revalued('/items/purdoras_box_skilling')).toBe(true);
        expect(revalued(TOKEN)).toBe(false);
    });
});

describe('the signature carries the versions', () => {
    test('read alongside the settings', () => {
        const signature = readValuationSignature();
        expect(signature[LAB_RULE]).toBe(2);
        for (const id of Object.keys(RULE_VERSIONS)) expect(signature[ruleKey(id)]).toBe(RULE_VERSIONS[id].version);
    });

    test('an older build signature (no versions) stored after the widening reads as the baseline: no marker', () => {
        const old = withRuleVersions({ [LAB]: true }, SEALS_COVERED_SINCE + HOUR);
        expect(diffSignatures(old, { [LAB]: true, [LAB_RULE]: 1 })).toEqual([]);
        // Read without a time (a partial signature) it is the baseline too
        expect(diffSignatures({ [LAB]: true }, { [LAB]: true, [LAB_RULE]: 1 })).toEqual([]);
    });

    test('a signature stored before the widening reads as the token alone: the next reading marks the widening', () => {
        const old = withRuleVersions({ [LAB]: true }, SEALS_COVERED_SINCE - HOUR);
        expect(old[LAB_RULE]).toBe(0);
        expect(diffSignatures(old, { [LAB]: true, [LAB_RULE]: 1 })).toEqual([{ id: LAB_RULE, from: 0, to: 1 }]);
    });

    test('a widening of a switch that is off, or turned on in the same span, is not a change of its own', () => {
        const before = (on) => withRuleVersions({ [LAB]: on }, SEALS_COVERED_SINCE - HOUR);
        expect(diffSignatures(before(false), { [LAB]: false, [LAB_RULE]: 1 })).toEqual([]);
        expect(diffSignatures(before(false), { [LAB]: true, [LAB_RULE]: 1 })).toEqual([
            { id: LAB, from: false, to: true },
        ]);
        expect(diffSignatures(before(true), { [LAB]: false, [LAB_RULE]: 1 })).toEqual([
            { id: LAB, from: true, to: false },
        ]);
    });
});

const h = (hrid, count, value, flags = 0) =>
    flags ? ['h', hrid, 0, count, value, flags] : ['h', hrid, 0, count, value];

describe('the step of a widening', () => {
    const prevRecord = {
        t: 1,
        total: 10_000,
        rows: [h(TOKEN, 100, 5_000), h(WISDOM, 4, 0, 1), h(CRIT, 2, 0, 1)],
    };

    test('is the newly covered rows only: the token moving with the market stays growth', () => {
        const marker = buildMarker({
            changes: [{ id: LAB_RULE, from: 0, to: 1 }],
            prevRecord,
            current: { rows: [h(TOKEN, 100, 6_000), h(WISDOM, 4, 400), h(CRIT, 2, 300)], ex: {} },
            prevTotal: 10_000,
            total: 11_700,
        });
        expect(marker.step).toBe(700);
        expect(marker.stepCounted).toBe(700);
        expect(marker.changes).toEqual([{ id: LAB_RULE, from: 0, to: 1, step: 700, stepCounted: 700 }]);
        expect(marker.unseparated).toEqual([]);
        expect(marker.floor).toBeUndefined();
    });

    test('a seal gained in between is play: only the units held at both readings are the step', () => {
        const marker = buildMarker({
            changes: [{ id: LAB_RULE, from: 0, to: 1 }],
            prevRecord,
            // Wisdom 4 -> 6 (two gained), crit 2 -> 1 (one spent), a damage seal new
            current: {
                rows: [h(TOKEN, 100, 5_000), h(WISDOM, 6, 600), h(CRIT, 1, 150), h('/items/seal_of_damage', 3, 900)],
                ex: {},
            },
            prevTotal: 10_000,
            total: 11_650,
        });
        expect(marker.step).toBe(400 + 150);
    });

    test('an unpriced seal now, or one excluded by name, makes the step a floor', () => {
        const marker = buildMarker({
            changes: [{ id: LAB_RULE, from: 0, to: 1 }],
            prevRecord,
            current: { rows: [h(TOKEN, 100, 5_000), h(WISDOM, 4, 400), h(CRIT, 2, 0, 1)], ex: {} },
            prevTotal: 10_000,
            total: 10_400,
        });
        expect(marker.step).toBe(400);
        expect(marker.floor).toEqual([LAB_RULE]);

        // Excluded by name: not in the rows and no count stored, so it stays in the total and the step is a floor
        const excluded = buildMarker({
            changes: [{ id: LAB_RULE, from: 0, to: 1 }],
            prevRecord,
            current: { rows: [h(TOKEN, 100, 5_000), h(WISDOM, 4, 400)], ex: { [CRIT]: 300 } },
            prevTotal: 10_000,
            total: 10_700,
        });
        expect(excluded.step).toBe(400);
        expect(excluded.floor).toEqual([LAB_RULE]);
    });

    test('with no item map of the reading before, nothing is invented', () => {
        const marker = buildMarker({
            changes: [{ id: LAB_RULE, from: 0, to: 1 }],
            prevRecord: null,
            current: { rows: [h(WISDOM, 4, 400)], ex: {} },
            prevTotal: 10_000,
            total: 10_400,
        });
        expect(marker.step).toBe(null);
        expect(marker.unseparated).toEqual([LAB_RULE]);
    });

    test('says what changed', () => {
        expect(describeChanges({ changes: [{ id: LAB_RULE, from: 0, to: 1 }] })).toBe(
            'Include labyrinth tokens now also covers seal scrolls (Toollennium update)'
        );
    });
});

describe('Task Crystals joining the task token switch', () => {
    const TASK = 'networth_includeTaskTokens';
    const key = `rule:${TASK}`;

    test.each([
        ['off with crystals held: they leave the total', false, true, 1],
        ['off with none held', false, false, 0],
        ['on: they counted before and still do', true, true, 0],
    ])('%s', (_name, on, crystalHeld, changes) => {
        const before = { [TASK]: on, [key]: 1 };
        expect(diffSignatures(before, { [TASK]: on, [key]: 2 }, { crystalHeld })).toHaveLength(changes);
    });

    test('the drop is a step, not a loss', () => {
        const row = (value) => ['h', '/items/task_crystal', 0, 31, value, 0];
        const marker = buildMarker({
            changes: [{ id: key, from: 1, to: 2 }],
            prevRecord: { rows: [row(310_000_000)] },
            current: { rows: [row(0)], ex: {} },
            prevTotal: 1_310_000_000,
            total: 1_000_000_000,
        });
        expect(marker).toMatchObject({ step: -310_000_000, stepCounted: -310_000_000 });
    });

    test('excluded by name, they leave the total and never the counted line', () => {
        const marker = buildMarker({
            changes: [{ id: key, from: 1, to: 2 }],
            prevRecord: { rows: [], ex: { '/items/task_crystal': 310_000_000 }, exN: { '/items/task_crystal': 31 } },
            current: { rows: [], ex: { '/items/task_crystal': 0 }, exN: { '/items/task_crystal': 31 } },
            prevTotal: 1_310_000_000,
            total: 1_000_000_000,
        });
        expect(marker).toMatchObject({ step: -310_000_000, stepCounted: 0 });
    });
});

describe('a reading merged in between a widening marker and the reading it was measured against', () => {
    const coverage = (step, prevT) => ({
        changes: [{ id: LAB_RULE, from: 0, to: 1, step, stepCounted: step, prevT }],
        step,
        stepCounted: step,
        unseparated: [],
        raw: step,
    });

    test('with no other marker of the change, the step stays a step (1B to 1.1B, an unmarked 1B between)', () => {
        const B = 1_000_000_000;
        const history = [
            { t: 1_000, total: B, nonExcluded: B },
            { t: 2_000, total: B, nonExcluded: B },
            { t: 3_000, total: B + 100_000_000, nonExcluded: B + 100_000_000, marker: coverage(100_000_000, 1_000) },
        ];
        expect([...countedShares(history).keys()]).toEqual([3_000]);
        expect(withoutSteps(history).map((p) => p.total)).toEqual([B, B, B]);
        expect(stepsAfter(history, 0).step).toBe(100_000_000);
    });

    test('a later marker of the change that could not separate a step does not take the step away', () => {
        const B = 1_000_000_000;
        const unseparated = {
            changes: [{ id: LAB_RULE, from: 0, to: 1, prevT: 3_000 }],
            step: null,
            stepCounted: null,
            unseparated: [LAB_RULE],
            raw: 5_000_000,
        };
        const history = [
            { t: 1_000, total: B, nonExcluded: B },
            { t: 2_000, total: B, nonExcluded: B },
            { t: 3_000, total: B + 100_000_000, nonExcluded: B + 100_000_000, marker: coverage(100_000_000, 1_000) },
            { t: 4_000, total: B + 105_000_000, nonExcluded: B + 105_000_000, marker: unseparated },
        ];
        expect(stepsAfter(history, 0).step).toBe(100_000_000);
        expect(withoutSteps(history).map((p) => p.total)).toEqual([B, B, B, B + 5_000_000]);
    });

    test('a later marker of the change that measured a step of 0 does not take the step away', () => {
        const B = 1_000_000_000;
        const history = [
            { t: 1_000, total: B, nonExcluded: B },
            { t: 2_000, total: B, nonExcluded: B },
            { t: 3_000, total: B + 100_000_000, nonExcluded: B + 100_000_000, marker: coverage(100_000_000, 1_000) },
            { t: 4_000, total: B + 100_000_000, nonExcluded: B + 100_000_000, marker: coverage(0, 3_000) },
        ];
        expect(stepsAfter(history, 0).step).toBe(100_000_000);
        expect(withoutSteps(history).map((p) => p.total)).toEqual([B, B, B, B]);
    });

    test('with the change marked where nothing lies between, it counts there and only there', () => {
        const history = [
            { t: 1_000, total: 1_000 },
            { t: 2_000, total: 1_000 },
            { t: 3_000, total: 1_100, marker: coverage(100, 2_000) },
            // Measured against t 1,000, with the two above merged in between
            { t: 9_000_000_000, total: 1_150, marker: coverage(150, 1_000) },
        ];
        expect([...countedShares(history).keys()]).toEqual([3_000]);
        expect(stepsAfter(history, 0).step).toBe(100);
    });
});

describe('a widening marked by two devices', () => {
    const rule = (step) => ({
        changes: [{ id: LAB_RULE, from: 0, to: 1, step, stepCounted: step }],
        step,
        stepCounted: step,
        unseparated: [],
        raw: step,
    });

    test('days apart, it is still one step: the earliest counts', () => {
        const t0 = Date.UTC(2026, 10, 24);
        const history = [
            { t: t0, total: 1_000, nonExcluded: 1_000 },
            { t: t0 + HOUR, total: 1_900, nonExcluded: 1_900, marker: rule(861) },
            { t: t0 + 3 * 24 * HOUR, total: 1_950, nonExcluded: 1_950, marker: rule(850) },
        ];
        expect([...countedShares(history).keys()]).toEqual([t0 + HOUR]);
        expect(stepsAfter(history, t0).step).toBe(861);
        expect(withoutSteps(history).map((p) => p.total)).toEqual([1_000, 1_039, 1_089]);
    });

    test('merged onto one point, the change is held once with both shares', () => {
        const merged = mergeMarkers(rule(861), {
            changes: [{ id: 'profitCalc_pricingMode', from: 'hybrid', to: 'optimistic' }],
            step: null,
            stepCounted: null,
            unseparated: ['profitCalc_pricingMode'],
            raw: null,
        });
        expect(merged.step).toBe(861);
        const history = [
            { t: 1, total: 1_000 },
            { t: 2, total: 1_900, marker: merged },
        ];
        expect(stepsAfter(history, 0).step).toBe(861);
    });
});
