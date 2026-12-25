/** @vitest-environment happy-dom */

/**
 * The calibration panel, built rather than reasoned about.
 *
 * `createPanel` swallows a draw failure into "could not be drawn" so one bad
 * section does not blank the rest, which means a renamed helper or a field that
 * stopped existing shows up as a quiet grey line and nothing else. Asserting
 * that string is absent is the only check that catches it — no arithmetic test
 * can, because the arithmetic would still be right.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({
    records: [],
    enhancing: [],
    alchemy: { transmute: [], decompose: [], coinify: [] },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        // The profit pricing mode (the Buy/Sell dropdowns)
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? store.pricingMode : fallback),
        getSetting: (_key, fallback) => fallback,
    },
}));
// Reached only through the pricing-mode sides table, which never asks it for a price
// No luck at all, so a gap in the totals is a gap: the luck allowance is tested in calibration-math
const noise = vi.hoisted(() => ({ judgesCombat: true }));
// Combat has no drop table; the older combat tests give it none to judge so their gaps stay gaps
vi.mock('../../utils/calibration-noise.js', () => ({
    noiseOfRecord: (record) =>
        record.actionType === 'combat' && !noise.judgesCombat ? null : { variance: 0, maxValue: 0 },
}));
vi.mock('../../api/marketplace.js', () => ({ default: {} }));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    reopenIfLeftOpen: async () => {},
}));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: (definition) => store.rows.push(definition) }));
vi.mock('./prediction-calibration.js', () => ({
    predictionCalibration: {
        getCachedRecords: () => store.records,
        getRecords: async () => store.records,
        unpricedBuySkips: () => store.unpricedSkips,
    },
}));
vi.mock('./enhancement-calibration.js', () => ({
    enhancementCalibration: {
        getCachedRecords: () => store.enhancing,
        getRecords: async () => store.enhancing,
    },
}));
// The alchemy sessions come from the trackers themselves; mocked at the tracker
// rather than at the store so the panel's own async read is what is exercised
vi.mock('../alchemy/transmute-history-tracker.js', () => ({
    default: { loadSessions: async () => store.alchemy.transmute },
}));
vi.mock('../alchemy/decompose-history-tracker.js', () => ({
    default: { loadSessions: async () => store.alchemy.decompose },
}));
vi.mock('../alchemy/coinify-history-tracker.js', () => ({
    default: { loadSessions: async () => store.alchemy.coinify },
}));

vi.mock('./alchemy-calibration.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, summarizeAlchemyCalibration: vi.fn(actual.summarizeAlchemyCalibration) };
});

store.rows = [];

const { summarizeAlchemyCalibration } = await import('./alchemy-calibration.js');
const { calibrationPanel, registerCalibrationRow, forgetAlchemySessions } = await import('./calibration-panel.js');
const { ROW_COLORS } = await import('../../utils/overlay-format.js');

const HOUR = 3600_000;
const now = Date.parse('2026-08-04T12:00:00Z');

/**
 * A recorded pair.
 * @param {string} actionType - Skill
 * @param {number} predicted - Predicted per hour
 * @param {number} actual - Actual per hour
 * @param {number} hoursAgo - When it finished
 * @returns {Object}
 */
const pair = (actionType, predicted, actual, hoursAgo = 1) => ({
    id: `${actionType}-${hoursAgo}-${actual}`,
    actionType,
    actionCount: 120,
    predicted,
    durationSec: 3600,
    actual,
    t: now - hoursAgo * HOUR,
});

/** What the open panel says. */
const text = () => calibrationPanel.panel?.textContent || '';

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    store.records = [];
    store.unpricedSkips = 0;
    store.pricingMode = 'hybrid';
    store.enhancing = [];
    store.rows = [];
    store.alchemy = { transmute: [], decompose: [], coinify: [] };
    // The panel caches the trackers' sessions at module level for fifteen
    // seconds, and the clock is pinned to the same instant in every test — so
    // without this the previous test's alchemy cards are still what the next
    // test's panel draws
    forgetAlchemySessions();
});

afterEach(() => {
    calibrationPanel.hide({ remember: false });
    vi.useRealTimers();
});

describe('the panel', () => {
    test('says so plainly when no run has been measured', () => {
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('No finished runs measured yet');
        expect(text()).not.toContain('could not be drawn');
    });

    test('draws every section when there are pairs', () => {
        store.records = [
            ...Array.from({ length: 6 }, (_, i) => pair('milking', 1_000_000, 500_000, i + 1)),
            ...Array.from({ length: 3 }, (_, i) => pair('cooking', 1_000_000, 990_000, 26 + i)),
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Overall (9 runs)');
        expect(text()).toContain('Milking');
        expect(text()).toContain('Cooking');
        expect(text()).toContain('Recent runs');
        // Six runs agreeing that the forecast is double what the run paid
        expect(text()).toContain('Reads high: totals -50.0%');
        expect(text()).toContain('-50.0%');
    });

    test('waits rather than claiming there is nothing, while the read is in flight', () => {
        store.records = null;
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('Reading history');
    });

    test('draws combat as a group, carrying its provenance flags', () => {
        store.records = Array.from({ length: 3 }, (_, i) => ({
            ...pair('combat', 1_000_000, 800_000, i + 1),
            actionHrid: '/actions/combat/rat_cave',
            difficultyTier: 1,
            snapshotAgeMs: 2 * 24 * HOUR,
            fingerprintMatch: i !== 0,
        }));

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Combat');
        // The forecast's provenance sits with the figures, not behind them
        expect(text()).toContain('Forecast: all-zones sim');
        expect(text()).toContain('1 of 3 in different gear');
        // Recent runs name the zone and mark the mismatched pair
        expect(text()).toContain('Rat cave T1');
        expect(text()).toContain('⚠');
    });

    test('the median percentile reads the mid-point, and the tail of a record without one', () => {
        const run = (id, extra) => ({
            id,
            t: now - HOUR,
            itemName: 'Cheese Sword',
            targetLevel: 1,
            expectedAttempts: 2,
            observedAttempts: 1,
            ...extra,
        });
        // A first-try success: every run takes that many or more, but it sits mid-way through half of them
        store.enhancing = [run('a', { tailProbability: 1, midTailProbability: 0.7 })];
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('30%');
        calibrationPanel.hide?.();

        store.enhancing = [run('b', { tailProbability: 0.08 })];
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('92%');
    });

    test('says which combat runs held an item only one side could price', () => {
        store.records = Array.from({ length: 3 }, (_, i) => ({
            ...pair('combat', 1_000_000, 800_000, i + 1),
            actionHrid: '/actions/combat/rat_cave',
            difficultyTier: 1,
            fingerprintMatch: true,
            ...(i === 0 ? { pricedOnOneSide: ['/items/rare_cape'] } : {}),
        }));

        calibrationPanel.show({ remember: false });

        expect(text()).toContain('1 with an item only one side could price');
        const titled = [...document.querySelectorAll('[title*="part of this gap is pricing"]')];
        expect(titled.length).toBeGreaterThan(0);
        expect(titled[0].title).toContain('Rare cape');
    });

    test('draws enhancement runs as percentiles, even with no rate pairs at all', () => {
        store.enhancing = [
            {
                id: 's1:8',
                t: now - HOUR,
                itemHrid: '/items/cheese_sword',
                itemName: 'Cheese Sword',
                targetLevel: 8,
                expectedAttempts: 41,
                observedAttempts: 63,
                tailProbability: 0.08,
            },
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Enhancing (1 runs)');
        expect(text()).toContain('Median outcome percentile');
        expect(text()).toContain('92%');
        expect(text()).toContain('Cheese Sword +8');
        // The percentile is the headline, never a bare predicted-vs-actual gap
        expect(text()).toContain('8% take ≥');
        expect(text()).not.toContain('No finished runs measured yet');
    });
});

describe('the per-action fold', () => {
    /**
     * A run of one named action.
     * @param {string} actionHrid - Which action
     * @param {number} index - Makes the pair unique
     * @param {number} actual - What it paid
     * @returns {Object}
     */
    const run = (actionHrid, index, actual) => ({
        ...pair('milking', 1_000_000, actual, index + 1),
        id: `${actionHrid}-${index}`,
        actionHrid,
    });

    /**
     * The clickable heading, whichever way it is pointing.
     * @returns {HTMLElement|undefined}
     */
    const heading = () =>
        [...(calibrationPanel.panel?.querySelectorAll('div') || [])].find((el) =>
            /^[▸▾] Per action/.test(el.textContent)
        );

    test('lists each action only once opened, and gates thin actions on their own count', () => {
        store.records = [
            ...Array.from({ length: 6 }, (_, i) => run('/actions/milking/cow', i, 500_000)),
            ...Array.from({ length: 3 }, (_, i) => run('/actions/milking/sheep', 10 + i, 100_000)),
        ];

        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('could not be drawn');

        // Folded away by default — the breakdown is there, not in the way
        expect(text()).toContain('▸ Per action (2)');
        expect(text()).toContain('1 too thin');
        expect(text()).not.toContain('Cow');

        heading().click();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('▾ Per action (2)');
        expect(text()).toContain('Cow (6)');
        expect(text()).toContain('-50.0%');
        // Three runs of sheep inside a group of nine is still three runs
        // The refusal stands where the figure would have been, not beside it
        expect(text()).toContain('Sheep (3)too few to call');

        heading().click();
        expect(text()).toContain('▸ Per action (2)');
        expect(text()).not.toContain('Cow (6)');
    });
});

describe('the per-version fold', () => {
    /**
     * A pair stamped with a script version, priced at both ask and bid.
     * @param {string|null} version - The `v` stamp
     * @param {number} index - Makes the pair unique
     * @param {number} actual - Ask-priced result
     * @param {number} actualBid - Bid-priced result
     * @returns {Object}
     */
    const stamped = (version, index, actual, actualBid) => ({
        ...pair('milking', 1_000_000, actual, index + 1),
        id: `${version}-${index}`,
        actionHrid: '/actions/milking/cow',
        v: version,
        actualBid,
    });

    /**
     * The clickable heading, whichever way it is pointing.
     * @returns {HTMLElement|undefined}
     */
    const heading = () =>
        [...(calibrationPanel.panel?.querySelectorAll('div') || [])].find((el) =>
            /^[▸▾] Per script version/.test(el.textContent)
        );

    test('shows the cohort medians oldest first, with the pairs each still holds', () => {
        store.records = [
            ...Array.from({ length: 6 }, (_, i) => stamped('3.32', i, 1_000_000, 980_000)),
            ...Array.from({ length: 6 }, (_, i) => stamped('3.33', 10 + i, 700_000, 690_000)),
        ];

        calibrationPanel.show({ remember: false });
        expect(text()).toContain('▸ Per script version (2)');
        expect(text()).not.toContain('3.32 (6)');

        heading().click();
        expect(text()).not.toContain('could not be drawn');
        // Oldest first, and each figure carries the count still in the ledger
        expect(text().indexOf('3.32 (6)')).toBeLessThan(text().indexOf('3.33 (6)'));
        expect(text()).toContain('-30.0%');
        // Both series fell together, so the market moved — and it is stated as
        // happening AT the boundary, never because of the release
        expect(text()).toContain('The market moved');
        expect(text()).toContain('at 3.32 → 3.33');
        expect(text()).not.toMatch(/because of 3\.33/);
    });

    test('says the cohorts before the Buy/Sell sides were stored were measured at the ask', () => {
        const note = 'measured at ask prices';
        // An older cohort read at the ask, a newer one on the player's sides
        store.records = [
            ...Array.from({ length: 6 }, (_, i) => stamped('3.32', i, 1_000_000, 980_000)),
            ...Array.from({ length: 6 }, (_, i) => ({
                ...stamped('3.33', 10 + i, 700_000, 690_000),
                actualOnSides: 650_000,
                pricingMode: 'optimistic',
            })),
        ];
        store.pricingMode = 'optimistic';
        calibrationPanel.show({ remember: false });
        // The fold remembers being open across openings: open it only if it is shut
        if (heading().textContent.startsWith('▸')) heading().click();
        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain(note);

        // Buy and Sell both at the ask: the old figures were already on the player's sides
        store.pricingMode = 'hybrid';
        calibrationPanel.render();
        expect(text()).not.toContain(note);

        // Every pair on the player's sides: nothing measured the old way
        store.pricingMode = 'optimistic';
        store.records = store.records.map((record) => ({ ...record, actualOnSides: record.actual }));
        calibrationPanel.render();
        expect(text()).not.toContain(note);
    });

    test('stays out of the way when there is only one cohort to show', () => {
        store.records = Array.from({ length: 6 }, (_, i) => stamped('3.33', i, 900_000, 890_000));
        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('Per script version');
    });
});

describe('runs left out for an unpriced Buy-side input', () => {
    test('says how many, even before any pair is recorded', () => {
        store.unpricedSkips = 3;
        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('3 runs not recorded: an input had no price on your Buy side');
    });

    test('says nothing when none were left out', () => {
        store.records = [{ ...pair('milking', 1_000_000, 900_000, 1), id: 'a' }];
        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('not recorded');
    });
});

describe('the ask/bid spread line', () => {
    test('names what share of the forecast needs a buyer to turn up', () => {
        store.records = Array.from({ length: 6 }, (_, i) => ({
            ...pair('milking', 1_000_000, 1_000_000, i + 1),
            id: `bid-${i}`,
            actionHrid: '/actions/milking/cow',
            actualBid: 700_000,
        }));

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Ask vs bid');
        expect(text()).toContain('30% of the ask-priced profit depends on selling into the ask');
    });

    test('a pair priced on the player sides shows that figure, an old pair its ask figure', () => {
        store.records = [
            { ...pair('milking', 1_000_000, 800_000, 1), id: 'old' },
            { ...pair('milking', 1_000_000, 800_000, 2), id: 'new', actualOnSides: 1_000_000 },
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('1.0M/h → 1.0M/h  +0.0%');
        expect(text()).toContain('1.0M/h → 800.0K/h  -20.0%');
    });

    test('refuses rather than reading a missing bid figure as no spread', () => {
        store.records = Array.from({ length: 6 }, (_, i) => ({
            ...pair('milking', 1_000_000, 1_000_000, i + 1),
            id: `nobid-${i}`,
            actionHrid: '/actions/milking/cow',
        }));

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Too few bid-priced runs to call');
        expect(text()).not.toContain('0% of this forecast');
    });
});

describe('the alchemy success cards', () => {
    /**
     * A tracker session with a stamped prediction.
     * @param {Object} fields - `{id, item, rate, attempts, successes, catalyst}`
     * @returns {Object}
     */
    const alchemySession = ({
        id = 'a1',
        item = '/items/gem',
        rate = 0.6,
        attempts = 1000,
        successes = 600,
        catalyst = null,
    } = {}) => ({
        id,
        startTime: now - HOUR,
        inputItemHrid: item,
        predictedRate: rate,
        predictedAt: now - HOUR,
        predictedCatalystHrid: catalyst,
        totalAttempts: attempts,
        totalSuccesses: successes,
    });

    /**
     * Open the panel with the alchemy read allowed to land.
     *
     * The sessions are read asynchronously and cached for a while, so the clock
     * is pushed past that window to force a fresh read, and the microtask queue
     * is flushed before the body is built again.
     * @returns {Promise<void>}
     */
    let tick = 0;
    const openWithAlchemy = async () => {
        // Each test moves the clock further forward than the last: the cache is
        // module state that outlives a test, and re-using the same instant would
        // leave the previous test's sessions on screen
        vi.setSystemTime(now + ++tick * 60_000);
        calibrationPanel.show({ remember: false });
        await vi.advanceTimersByTimeAsync(1);
        calibrationPanel.render();
    };

    test('judges each tracker separately, against the rate stamped on its sessions', async () => {
        store.alchemy.transmute = [alchemySession({ id: 't', rate: 0.6, attempts: 1000, successes: 400 })];
        store.alchemy.coinify = [alchemySession({ id: 'c', rate: 0.7, attempts: 1000, successes: 700 })];

        await openWithAlchemy();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Transmute success (1000 attempts)');
        expect(text()).toContain('Coinify success (1000 attempts)');
        // Three separate models, so the bad transmute does not condemn coinify
        expect(text()).toContain('Sim too high');
        expect(text()).toContain('Consistent');
        expect(text()).toContain('95% interval');
        // And a kind with no sessions gets no card at all
        expect(text()).not.toContain('Decompose success');
    });

    test('excludes unstamped sessions and says how many are sitting out', async () => {
        store.alchemy.decompose = [
            alchemySession({ id: 'd1', rate: 0.6, attempts: 400, successes: 240 }),
            // Recorded before stamping: 5000 failures that must not vote
            { ...alchemySession({ id: 'd2', attempts: 5000, successes: 0 }), predictedRate: null },
        ];

        await openWithAlchemy();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Decompose success (400 attempts)');
        expect(text()).toContain('1 unstamped session');
        expect(text()).toContain('Consistent');
    });

    test('a consistent verdict is explained as consistent, and pre-fix sessions are named', async () => {
        store.alchemy.coinify = [
            alchemySession({ id: 'c1', rate: 0.7, attempts: 1000, successes: 700 }),
            { ...alchemySession({ id: 'c2', rate: 0.7, attempts: 1000, successes: 700 }), trackerVersion: 2 },
        ];

        await openWithAlchemy();

        const titles = [...document.querySelectorAll('[title]')].map((el) => el.title);
        expect(text()).toContain('Consistent');
        expect(titles.some((t) => t.includes('sits inside the interval'))).toBe(true);
        expect(titles.some((t) => t.includes('sits outside the interval'))).toBe(false);
        expect(text()).toContain('1 session included');
    });

    test('breaks a kind down by item and catalyst once opened', async () => {
        store.alchemy.transmute = [
            alchemySession({ id: 'a', item: '/items/gem', rate: 0.5, attempts: 1000, successes: 500 }),
            alchemySession({
                id: 'b',
                item: '/items/gem',
                catalyst: '/items/prime_catalyst',
                rate: 0.75,
                attempts: 1000,
                successes: 500,
            }),
            alchemySession({ id: 'c', item: '/items/milk', rate: 0.5, attempts: 10, successes: 5 }),
        ];

        await openWithAlchemy();
        expect(text()).toContain('▸ Per item and catalyst (3)');

        const heading = [...calibrationPanel.panel.querySelectorAll('div')].find((el) =>
            /^▸ Per item and catalyst/.test(el.textContent)
        );
        heading.click();

        expect(text()).not.toContain('could not be drawn');
        // The same item run with a catalyst was predicted a different rate, and
        // is judged as its own combination rather than pooled with the plain one
        expect(text()).toContain('Gem · Prime catalyst (1000)');
        expect(text()).toContain('Gem (1000)');
        expect(text()).toContain('Milk (10)too few attempts to call');

        heading.click();
    });

    test('says nothing has been measured when the sessions are all unstamped', async () => {
        store.alchemy.coinify = [{ ...alchemySession({ attempts: 900, successes: 300 }), predictedRate: null }];

        await openWithAlchemy();

        expect(text()).not.toContain('could not be drawn');
        // The card is still drawn — the sessions exist — but it issues no verdict
        expect(text()).toContain('Coinify success (0 attempts)');
        expect(text()).toContain('Too few attempts to call');
        expect(text()).toContain('1 unstamped session');
        expect(text()).not.toContain('95% interval');
    });

    test("a character switch takes the departing character's sessions with it", async () => {
        store.alchemy.coinify = [alchemySession({ id: 'c', rate: 0.7, attempts: 1000, successes: 700 })];
        await openWithAlchemy();
        expect(text()).toContain('Coinify success (1000 attempts)');

        // What the insights feature's cleanup() does on character_switching.
        // Without it the cards stayed up for the rest of ALCHEMY_REREAD_MS,
        // reading as the arriving character's alchemy record
        forgetAlchemySessions();
        store.alchemy.coinify = [];
        calibrationPanel.render();

        expect(text()).not.toContain('Coinify success (1000 attempts)');
    });
});

describe('redrawing the alchemy cards', () => {
    test('summarizes one read of the sessions once, and the cards stay the same', async () => {
        store.alchemy.coinify = [
            {
                id: 'c',
                startTime: now - HOUR,
                inputItemHrid: '/items/x',
                predictedRate: 0.7,
                totalAttempts: 1000,
                totalSuccesses: 700,
                trackerVersion: 2,
            },
        ];
        calibrationPanel.show({ remember: false });
        await vi.advanceTimersByTimeAsync(3000);
        const drawn = text();
        summarizeAlchemyCalibration.mockClear();

        await vi.advanceTimersByTimeAsync(3000);

        expect(summarizeAlchemyCalibration).not.toHaveBeenCalled();
        expect(text()).toBe(drawn);
        expect(drawn).toContain('70');
    });
});

describe('the persistent-gap line', () => {
    test('judges the totals, not how many runs missed the same way', () => {
        // Four runs far under the forecast and two far over it: the median says -50%, the totals -17%
        store.records = [
            ...Array.from({ length: 4 }, (_, i) => pair('milking', 1_000_000, 500_000, i + 1)),
            ...Array.from({ length: 2 }, (_, i) => pair('milking', 1_000_000, 1_500_000, i + 5)),
        ];
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('Reads high: totals -16.7%');
    });
});

describe('the overlay tile', () => {
    test('is only put up when asked, and opens the panel', () => {
        expect(store.rows).toHaveLength(0);
        registerCalibrationRow();

        const [tile] = store.rows;
        expect(tile.key).toBe('predictionCalibration');
        expect(typeof tile.onOpen).toBe('function');

        store.records = Array.from({ length: 6 }, (_, i) => pair('milking', 1_000_000, 500_000, i + 1));
        const container = document.createElement('div');
        tile.render(container);

        expect(container.textContent).toContain('Milking');
        expect(container.textContent).toContain('-50.0%');
        expect(container.title).toContain('Reads high');
    });

    test('with nothing flagged, leads with a skill that has enough runs, not a one-run outlier', () => {
        registerCalibrationRow();
        store.records = [
            // One run, wildly off: the largest median, and nothing behind it
            pair('cooking', 1_000_000, 200_000, 1),
            // Six runs, a modest gap: below the flag, but a measurement
            ...Array.from({ length: 6 }, (_, i) => pair('milking', 1_000_000, 900_000, i + 2)),
        ];
        const container = document.createElement('div');
        store.rows[0].render(container);
        expect(container.textContent).toContain('Milking');
        expect(container.textContent).not.toContain('Cooking');
    });

    test('a tile figure on too few runs is drawn dim, never as a gap', () => {
        // The color a style ends up holding, normalized the way the DOM normalizes it
        const asStyled = (color) => {
            const probe = document.createElement('span');
            probe.style.color = color;
            return probe.style.color;
        };
        const figureColor = (root) =>
            [...root.querySelectorAll('*')].find(
                (el) => el.children.length === 0 && el.textContent.trim() === 'too early to tell'
            )?.style.color;

        registerCalibrationRow();
        store.records = [pair('cooking', 1_000_000, 200_000, 1), pair('cooking', 1_000_000, 300_000, 2)];
        const container = document.createElement('div');
        store.rows[0].render(container);
        expect(container.textContent).toContain('Cooking');
        expect(figureColor(container)).toBe(asStyled(ROW_COLORS.dim));
    });

    test('a skill card and the Overall line draw a median on too few runs dim', () => {
        const asStyled = (color) => {
            const probe = document.createElement('span');
            probe.style.color = color;
            return probe.style.color;
        };
        store.records = [pair('cooking', 1_000_000, 200_000, 1), pair('cooking', 1_000_000, 300_000, 2)];
        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('could not be drawn');
        // The Overall line and the Cooking card both carry the two-run median
        const figures = [...calibrationPanel.panel.querySelectorAll('*')].filter(
            (el) => el.children.length === 0 && el.textContent.trim() === '-75.0%'
        );
        expect(figures).toHaveLength(2);
        for (const figure of figures) expect(figure.style.color).toBe(asStyled(ROW_COLORS.dim));
    });

    test('the Overall line and each skill under five runs say so in the open, and none at five', () => {
        const notes = () => text().match(/Too few runs to call a gap \(\d+ of 5\)/g) || [];
        const cooking = Array.from({ length: 2 }, (_, i) => pair('cooking', 1_000_000, 200_000, i + 1));
        store.records = cooking;
        calibrationPanel.show({ remember: false });
        expect(notes()).toEqual(Array(2).fill('Too few runs to call a gap (2 of 5)'));

        // Seven runs in all: only the skill with two still says it
        const milking = Array.from({ length: 5 }, (_, i) => pair('milking', 1_000_000, 900_000, i + 3));
        store.records = [...cooking, ...milking];
        calibrationPanel.hide();
        calibrationPanel.show({ remember: false });
        expect(notes()).toEqual(['Too few runs to call a gap (2 of 5)']);
        expect(text()).not.toContain('could not be drawn');
    });

    test('draws nothing rather than zeroes when there is no history', () => {
        registerCalibrationRow();
        const container = document.createElement('div');
        store.records = [];
        store.rows[0].render(container);
        expect(container.textContent.trim()).toBe('');
    });
});

describe('the combat card’s verdicts', () => {
    /**
     * A combat pair, with the gear flag and both rates under the test's control.
     * @param {number} index - Makes the id unique
     * @param {Object} fields - `{goldDeviation, xpDeviation, fingerprintMatch}`
     * @returns {Object}
     */
    const combat = (index, { goldDeviation, xpDeviation = null, fingerprintMatch = true }) => ({
        ...pair('combat', 1_000_000, 1_000_000 * (1 + goldDeviation / 100), index + 1),
        id: `combat-${index}`,
        actionHrid: '/actions/combat/rat_cave',
        difficultyTier: 1,
        snapshotAgeMs: 2 * 24 * HOUR,
        fingerprintMatch,
        predictedXpPerHour: xpDeviation === null ? null : 500_000,
        actualXpPerHour: xpDeviation === null ? null : 500_000 * (1 + xpDeviation / 100),
    });

    test('XP landing while gold does not sends the reader to drops and prices', () => {
        store.records = Array.from({ length: 8 }, (_, i) => combat(i, { goldDeviation: -30, xpDeviation: -2 }));

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('XP deviation (median of 8)');
        expect(text()).toContain('XP pairs');
        expect(text()).toContain('8 of 8');
        expect(text()).toContain('the gap is drops or prices');
    });

    test('both rates off the same way indicts the fight model instead', () => {
        store.records = Array.from({ length: 8 }, (_, i) => combat(i, { goldDeviation: -30, xpDeviation: -27 }));

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('mis-models the fight itself');
    });

    test('pairs with no XP rate are counted aside, and too few is a refusal', () => {
        store.records = [
            ...Array.from({ length: 3 }, (_, i) => combat(i, { goldDeviation: -30, xpDeviation: -2 })),
            ...Array.from({ length: 5 }, (_, i) => combat(i + 3, { goldDeviation: -30 })),
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('5 without XP');
        expect(text()).toContain('Too few XP pairs to call');
    });

    test('the gear split is drawn beside the caveats, not instead of them', () => {
        store.records = [
            ...Array.from({ length: 7 }, (_, i) => combat(i, { goldDeviation: -2, fingerprintMatch: true })),
            ...Array.from({ length: 7 }, (_, i) => combat(i + 7, { goldDeviation: -31, fingerprintMatch: false })),
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        // The existing caveat lines survive
        expect(text()).toContain('Forecast: all-zones sim');
        expect(text()).toContain('7 of 14 in different gear');
        // And the split says what the pooled median could not
        expect(text()).toContain('matched -2.0% (7)');
        expect(text()).toContain('mismatched -31.0% (7)');
        expect(text()).toContain('the gear it never saw');
    });

    test('a thin cohort refuses rather than issuing a split verdict', () => {
        store.records = [
            ...Array.from({ length: 10 }, (_, i) => combat(i, { goldDeviation: -2, fingerprintMatch: true })),
            ...Array.from({ length: 2 }, (_, i) => combat(i + 10, { goldDeviation: -31, fingerprintMatch: false })),
        ];

        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Too few per cohort to call');
        expect(text()).not.toContain('the gear it never saw');
    });
});

describe('the recent runs', () => {
    test('a single run is left uncolored, however far off', () => {
        store.records = [pair('milking', 1_000_000, 100_000, 1)];
        calibrationPanel.show({ remember: false });

        const probe = document.createElement('span');
        probe.style.color = '#e8ecf5';
        const figure = [...calibrationPanel.panel.querySelectorAll('span')].find((el) => el.textContent.includes('→'));
        expect(figure.style.color).toBe(probe.style.color);
    });
});

describe('combat has no verdict', () => {
    const fights = (count, actual = 500_000) =>
        Array.from({ length: count }, (_, i) => ({
            ...pair('combat', 1_000_000, actual, i + 1),
            id: `fight-${i}`,
            actionHrid: '/actions/combat/rat_cave',
            fingerprintMatch: i % 2 === 0,
            predictedXpPerHour: 500_000,
            actualXpPerHour: 500_000,
        }));
    const occurrences = (needle) => text().split(needle).length - 1;

    beforeEach(() => {
        noise.judgesCombat = false;
    });
    afterEach(() => {
        noise.judgesCombat = true;
    });

    test('the card says so once and never asks for more runs', () => {
        store.records = fights(14);
        calibrationPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Typical run (median of 14)');
        expect(occurrences('luck cannot be judged for combat')).toBe(1);
        expect(text().toLowerCase()).not.toContain('not enough runs to tell');
        expect(text()).not.toContain('Cohort verdict');
    });

    test('a thin gear cohort does not promise a verdict at more runs either', () => {
        store.records = fights(14).map((r, i) => ({ ...r, fingerprintMatch: i >= 2 }));
        calibrationPanel.show({ remember: false });

        expect(text()).toContain('Gear cohorts');
        expect(text()).not.toContain('Too few per cohort to call');
    });

    test('the overlay tile shows the typical run, not “too early to tell”', () => {
        registerCalibrationRow();
        store.records = fights(8);
        const container = document.createElement('div');
        store.rows[0].render(container);

        expect(container.textContent).toContain('typical -50.0%');
        expect(container.textContent).not.toContain('too early');
        expect(container.title).toContain('luck cannot be judged for combat');
    });

    test('the tile leads with a skill over combat', () => {
        registerCalibrationRow();
        store.records = [...fights(8), pair('milking', 1_000_000, 900_000, 20)];
        const container = document.createElement('div');
        store.rows[0].render(container);

        expect(container.textContent).toContain('Milking');
        expect(container.textContent).not.toContain('Combat');
    });
});

describe('records forecast by 3.76.0 (#809)', () => {
    const bad = (actionType, actual, hoursAgo) => ({
        ...pair(actionType, 1_000_000, actual, hoursAgo),
        id: `bad-${actionType}-${hoursAgo}`,
        v: '3.76.0',
    });
    const good = (actionType, actual, hoursAgo, v = '3.76.1') => ({
        ...pair(actionType, 1_000_000, actual, hoursAgo),
        id: `good-${actionType}-${hoursAgo}`,
        v,
    });

    test('are left out of the panel counts, the overall figure and the recent list', () => {
        store.records = [
            ...Array.from({ length: 5 }, (_, i) => bad('milking', 100_000, i + 1)),
            ...Array.from({ length: 3 }, (_, i) => good('milking', 990_000, i + 10)),
            good('milking', 990_000, 20, '3.75.4'),
            { ...good('milking', 990_000, 21), v: undefined, id: 'no-version' },
        ];
        calibrationPanel.show({ remember: false });
        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Overall (5 runs)');
        expect(text()).not.toContain('-90');
        // The ledger itself is untouched
        expect(store.records).toHaveLength(10);
    });

    test('leave the panel saying nothing measured when they are all there is', () => {
        store.records = Array.from({ length: 6 }, (_, i) => bad('milking', 100_000, i + 1));
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('No finished runs measured yet');
        expect(text()).not.toContain('could not be drawn');
    });

    test('are left out of the overlay tile, which blanks when only they exist', () => {
        registerCalibrationRow();
        const container = document.createElement('div');
        store.records = Array.from({ length: 6 }, (_, i) => bad('milking', 100_000, i + 1));
        store.rows[0].render(container);
        expect(container.textContent.trim()).toBe('');

        store.records = [...store.records, ...Array.from({ length: 6 }, (_, i) => good('cooking', 990_000, i + 1))];
        const tile = document.createElement('div');
        store.rows[0].render(tile);
        expect(tile.textContent).toContain('Cooking');
        expect(tile.textContent).not.toContain('Milking');
    });

    test('keep a 3.76.0 combat pair', () => {
        store.records = Array.from({ length: 6 }, (_, i) => ({
            ...bad('combat', 500_000, i + 1),
            fingerprintMatch: true,
        }));
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('Overall (6 runs)');
    });
});

describe('enhancement observations from the 3.76.0 window (#809)', () => {
    const observation = (id, iso) => ({
        id,
        t: Date.parse(iso),
        itemHrid: '/items/enhancers_bottoms',
        itemName: "Enhancer's Bottoms",
        targetLevel: 10,
        protectFrom: 0,
        expectedAttempts: 40,
        observedAttempts: 55,
        tailProbability: 0.3,
    });

    test('are left out of the Enhancing card count, and a card with none left is not drawn', () => {
        store.enhancing = [
            observation('in-1', '2026-11-05T14:00:00Z'),
            observation('in-2', '2026-11-05T17:02:36Z'),
            observation('before', '2026-11-05T13:23:41Z'),
            observation('after', '2026-11-05T17:02:37Z'),
        ];
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('Enhancing (2 runs)');
        expect(text()).not.toContain('could not be drawn');
        calibrationPanel.hide({ remember: false });

        store.enhancing = [observation('in-1', '2026-11-05T14:00:00Z')];
        calibrationPanel.show({ remember: false });
        expect(text()).toContain('No finished runs measured yet');
        expect(text()).not.toContain('Enhancing (');
        expect(store.enhancing).toHaveLength(1);
    });
});

describe('alchemy sessions stamped during the 3.76.0 window (#809)', () => {
    test('are not drawn as a card', async () => {
        const inside = Date.parse('2026-11-05T15:00:00Z');
        store.alchemy.transmute = [
            {
                id: 'bad',
                startTime: inside,
                inputItemHrid: '/items/gem',
                predictedRate: 0.99,
                predictedAt: inside,
                predictedCatalystHrid: null,
                totalAttempts: 1000,
                totalSuccesses: 600,
            },
        ];
        vi.setSystemTime(now + 3_600_000);
        calibrationPanel.show({ remember: false });
        await vi.advanceTimersByTimeAsync(1);
        calibrationPanel.render();
        expect(text()).not.toContain('Transmute success');
        expect(text()).toContain('No finished runs measured yet');
    });
});
