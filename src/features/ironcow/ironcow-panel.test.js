/**
 * @vitest-environment happy-dom
 *
 * The panel's rendering, exercised rather than reasoned about.
 *
 * The arithmetic is pinned in `starfruit-loop.test.js` and the plan derivation
 * in `ironcow-plan.test.js`. What is pinned here is the dullest thing and the
 * only thing those two cannot catch: **every section draws, and none of them
 * reports a failure**. A method called and never written, a helper renamed, a
 * property read off something that stopped having it — the panel catches each
 * one per section and prints "could not be drawn" rather than blanking, so that
 * string on screen is the assertion.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const plan = vi.hoisted(() => ({ state: null, stages: [] }));
const loop = vi.hoisted(() => ({ result: null, warnings: [], pricing: null, offline: null, pending: null }));
const store = vi.hoisted(() => ({
    overrides: {},
    snapshot: null,
    written: [],
    collapsed: false,
    collapses: [],
    snapshotGate: null,
    saveGate: null,
    overrideGate: null,
    keepCash: false,
    keepCashWrites: [],
}));
const walk = vi.hoisted(() => ({ started: [], options: [], succeeds: true }));
// The game's action queue, as `getCurrentActions` returns it
const queue = vi.hoisted(() => ({ actions: [], capHours: null, details: {} }));
// What the queue walk reports; null is "the actions bundle is not there"
const coinWalk = vi.hoisted(() => ({ walked: null }));
// Mutable so the character-switch race test can move the active character
// mid-flight, the way a real switch does.
const characterId = vi.hoisted(() => ({ current: 'charA' }));
// The data manager's event bus, so a test can deliver items_updated / actions_updated
const events = vi.hoisted(() => ({ listeners: new Map() }));

const settingListeners = vi.hoisted(() => new Map());
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 9000,
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, fn) => {
            if (!settingListeners.has(key)) settingListeners.set(key, new Set());
            settingListeners.get(key).add(fn);
            return () => settingListeners.get(key)?.delete(fn);
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => characterId.current,
        getCurrentActions: () => queue.actions,
        getOfflineHourCap: () => queue.capHours,
        getActionDetails: (hrid) => queue.details[hrid] ?? null,
        getItemDetails: (hrid) => queue.details[hrid] ?? null,
        on: (event, fn) => {
            if (!events.listeners.has(event)) events.listeners.set(event, new Set());
            events.listeners.get(event).add(fn);
        },
        off: (event, fn) => events.listeners.get(event)?.delete(fn),
    },
}));

const marketListeners = vi.hoisted(() => new Set());
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (fn) => marketListeners.add(fn),
        off: (fn) => marketListeners.delete(fn),
    },
}));

/** Deliver a data-manager event to whatever the panel subscribed */
const emit = (event) => {
    for (const fn of events.listeners.get(event) || []) fn();
};

// Geometry and the stage ticks both live in IndexedDB, which is not what this
// file is about
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
}));

vi.mock('./ironcow-store.js', () => ({
    loadOverrides: async () => store.overrides,
    loadSnapshot: async () => {
        // The value is read first and delivered after the gate, like a slow read that started for
        // whoever was current when it began
        const value = store.snapshot;
        if (store.snapshotGate) await store.snapshotGate;
        return value;
    },
    saveSnapshot: async (value) => {
        // A debounced write: its promise settles only when it lands, seconds later
        if (store.saveGate) await store.saveGate;
        store.snapshot = value;
    },
    loadKeepBatchCash: async () => store.keepCash,
    setKeepBatchCash: async (value) => {
        store.keepCashWrites.push(value);
        store.keepCash = value;
    },
    loadPlanCollapsed: async () => store.collapsed,
    setPlanCollapsed: async (value) => {
        store.collapses.push(value);
        store.collapsed = value;
    },
    setOverride: async (id, ticked) => {
        if (store.overrideGate) {
            const map = { ...store.overrides, [id]: true };
            await store.overrideGate;
            return map;
        }
        store.written.push([id, ticked]);
        if (ticked) store.overrides[id] = true;
        else delete store.overrides[id];
        return store.overrides;
    },
}));

vi.mock('./ironcow-plan.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        readCharacterState: () => {
            if (plan.state instanceof Error) throw plan.state;
            return plan.state;
        },
    };
});

// Only the three entry points that read the game are stubbed. `balanceBatch`
// and the two bell conversions are the real ones — the queue helper's numbers
// are the loop module's own, not a second opinion grown inside a test.
vi.mock('./starfruit-loop.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        calculateStarfruitLoop: async () => {
            if (loop.pending) await loop.pending;
            if (loop.result instanceof Error) throw loop.result;
            return loop.result;
        },
        cowbellPricing: () => loop.pricing,
        loopWarnings: () => loop.warnings,
        offlineWindow: () => loop.offline,
    };
});

vi.mock('./ironcow-queue-walk.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        startQueueWalk: (costed, batch, options) => {
            walk.started.push(batch);
            walk.options.push(options);
            return walk.succeeds;
        },
    };
});

// The walk needs the action-time engine and the live queue, which are pinned in
// `coin-reserve.test.js`; the reserve and the bell arithmetic stay real here.
vi.mock('./coin-reserve.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, walkQueueCoins: () => coinWalk.walked };
});

const { ironCowFarmPanel } = await import('./ironcow-panel.js');
const { bellBudget, withBatchStages } = await import('./coin-reserve.js');
const { default: ironCowRuntime } = await import('./ironcow-runtime.js');

const text = () => ironCowFarmPanel.panel?.textContent ?? '';
const FAILED = 'could not be drawn';

/** A character part-way through the plan, as `readCharacterState` returns one */
function character(overrides = {}) {
    // What is physically in the bag defaults to what is held; a test of a reservation or a cap sets it apart
    const owned = {
        starfruitOwned: overrides.starfruitHeld ?? 0,
        essenceOwned: overrides.essenceHeld ?? 0,
    };
    return {
        ...owned,
        levels: { milking: 80, woodcutting: 80, cheesesmithing: 80, foraging: 80, alchemy: 65, crafting: 34 },
        held: new Set(['/items/necklace_of_efficiency']),
        rooms: { '/house_rooms/garden': 3, '/house_rooms/laboratory': 0 },
        coins: 10_000_000,
        queueLength: 3,
        gameMode: 'ironcow',
        alchemyTarget: 65,
        alchemyTargetAssumed: false,
        ...overrides,
    };
}

/** A costed loop, as `calculateStarfruitLoop` returns one */
function costedLoop(overrides = {}) {
    return {
        items: { starfruitName: 'Star Fruit', essenceName: 'Foraging Essence', essencePerDecompose: 5 },
        missing: [],
        basis: { gold: 'coinify', sells: false, note: 'An iron cow sells nothing.' },
        fruitPerHour: 360,
        fruitPerForageAction: 1,
        forageActionsPerHour: 360,
        decomposeBulk: 1,
        essencePerFruit: 3,
        decomposeRate: 0.6,
        coinifyRate: 0.7,
        decomposeActionsPerHour: 180,
        coinifyActionsPerHour: 180,
        coinifyBulk: 10,
        coinsPerSuccess: 15_000,
        goldInPerFruit: 3150,
        goldOutPerFruit: 375,
        netPerFruit: 2775,
        hoursPerFruit: 0.01,
        timeShare: { forage: 10 / 36, decompose: 20 / 36, coinify: 6 / 36 },
        goldPerHour: 277_500,
        goldPerDay: 6_660_000,
        alchemyFeePerHour: 37_500,
        bellPrice: 950_000,
        bellPricing: { price: 950_000, source: 'bag', bag: 950_000, pricingMode: 'ask', quoted: true },
        bells: { perHour: 0.2921, perDay: 7.01, perWeek: 49.08 },
        pricingMode: 'hybrid',
        computedAt: Date.parse('2026-08-04T09:00:00Z'),
        ...overrides,
    };
}

beforeEach(() => {
    plan.state = character();
    loop.result = costedLoop();
    loop.warnings = [];
    loop.pricing = { price: 950_000, source: 'bag', bag: 950_000, pricingMode: 'ask', quoted: true };
    loop.offline = { hours: 16, assumed: true };
    loop.pending = null;
    characterId.current = 'charA';
    store.overrides = {};
    store.snapshot = null;
    store.snapshotGate = null;
    store.saveGate = null;
    store.overrideGate = null;
    store.written = [];
    store.collapsed = false;
    store.collapses = [];
    store.keepCash = false;
    store.keepCashWrites = [];
    queue.actions = [];
    queue.details = {};
    walk.started = [];
    walk.options = [];
    walk.succeeds = true;
    coinWalk.walked = null;
});

afterEach(() => {
    // A panel remembers what it costed between openings, which is right for a
    // panel and wrong for a test
    ironCowFarmPanel.hide({ remember: false });
    vi.useRealTimers();
    ironCowFarmPanel.loop = null;
    ironCowFarmPanel.pricedAt = null;
    ironCowFarmPanel.overrides = {};
    ironCowFarmPanel.loaded = null;
    ironCowFarmPanel.busy = false;
    ironCowFarmPanel.batchHours = 16;
    ironCowFarmPanel.batchUnit = 'h';
    ironCowFarmPanel.queueMax = false;
});

describe('drawing', () => {
    test('every section draws, and none of them fails', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Iron Bell Farming');
        expect(text()).toContain('The plan');
        expect(text()).toContain('The loop');
        expect(text()).toContain('Cowbells');
        expect(text()).toContain('Check');
        expect(text()).not.toContain(FAILED);
    });

    test('the plan is all six stages, whatever state it is in', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).toContain('Milking, Woodcutting, Cheesesmithing to 80');
        expect(text()).toContain('Foraging to 80');
        expect(text()).toContain('Alchemy to 65');
        expect(text()).toContain('Crafting to 34');
        expect(text()).toContain('Craft the gathering jewelry');
        expect(text()).toContain('Optional: Garden and Laboratory');
        expect(text()).toContain('The endless loop');
        expect(text()).not.toContain(FAILED);
    });

    test('the finished stages are struck through and the unfinished are not', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        const headings = [...ironCowFarmPanel.panel.querySelectorAll('span')].filter((element) =>
            /^\d\. /.test(element.textContent)
        );
        const struck = (prefix) =>
            headings.find((element) => element.textContent.startsWith(prefix))?.style.textDecoration;

        expect(struck('1. Milking')).toBe('line-through');
        // Two of the three pieces are missing, so stage 5 is not done
        expect(struck('5. Craft the gathering jewelry')).toBe('none');
    });

    test('a loop that has not been costed says so rather than showing nothing', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).toContain('Press Refresh to cost the loop');
        expect(text()).not.toContain(FAILED);
    });

    test('an uncostable loop names what it could not cost', async () => {
        loop.result = { items: { starfruitName: 'Star Fruit' }, missing: ['coinifying Foraging Essence'] };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('coinifying Foraging Essence');
        expect(text()).not.toContain(FAILED);
    });

    test('a character the game data has not caught up with still draws', async () => {
        plan.state = null;
        loop.result = null;
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Game data has not loaded yet');
        expect(text()).not.toContain(FAILED);
    });

    test('a state that throws is caught by its own section, not by the panel', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        plan.state = new Error('half-loaded');
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // The plan cannot be drawn, but the loop figures still are
        expect(text()).toContain('277.5K');
        expect(text()).not.toContain(FAILED);
        vi.restoreAllMocks();
    });
});

describe('what it says', () => {
    test('quotes the loop in gold and in bells, and names the pricing mode', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Gold / hour');
        expect(text()).toContain('277.5K');
        expect(text()).toContain('Bells / hour');
        expect(text()).toContain('A week of this');
        expect(text()).toContain('Pricing mode: hybrid');
    });

    test('says where the gold comes from, because that is the whole constraint', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('An iron cow sells nothing');
    });

    test('says bells are bought in bags of ten', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('in bags of ten');
        expect(text()).not.toContain('loose');
    });

    test('says how many bells the coins buy now, keeping back what the queue dips to', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = {
            stages: [
                { label: 'Decompose: Star Fruit', coinDelta: -4_000_000 },
                { label: 'Coinify: Foraging Essence', coinDelta: 9_000_000 },
            ],
            stoppedAt: 'Star Fruit',
        };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 33M less 4M of fees and the 3M buffer leaves 26M spare, at 9.5M a bag of ten is two whole bags
        expect(text()).toContain('Bells you can buy now');
        expect(text()).toContain('20 (2 bags)');
        expect(text()).toContain('Kept for the queue');
        const row = [...ironCowFarmPanel.panel.querySelectorAll('div')].find(
            (div) => div.textContent.startsWith('Bells you can buy now') && div.title
        );
        expect(row.title).toContain('Decompose: Star Fruit');
        // No depth in the price feed: the count is said to be at the cheapest listing only
        expect(row.title).toContain('all at the cheapest listing');
        expect(text()).not.toContain(FAILED);
    });

    test('the bag count has thousands separators like the bell count', async () => {
        plan.state = character({ coins: 40_000_000_000 });
        coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }], stoppedAt: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 40,000M less 4M of fees and the 3M buffer at 9.5M a bag of ten: 4,200 bags
        expect(text()).toMatch(/\d{1,3}(,\d{3})+ \(\d{1,3}(,\d{3})+ bags\)/);
        expect(text()).not.toMatch(/\(\d{4,} bags\)/);
    });

    test('the keep-cash switch is called what it does, with a hover that says so', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        const label = [...ironCowFarmPanel.panel.querySelectorAll('label')].find((l) => l.querySelector('input'));
        expect(label.textContent).toBe('Also keep cash for the next set');
        expect(label.title).toContain('fees of the batch shown in the Queue helper');
        expect(label.title).toContain('on top of what is already queued');
        expect(text()).not.toContain('helper’s batch');
    });

    test('spending coins redraws the bell count while the panel stays open, and closing unsubscribes', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }], stoppedAt: null };
        // Other modules listen to the market too; only the panel's own listener is under test
        const othersListening = marketListeners.size;
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('20 (2 bags)');

        // 20M spent on the market: 6M spare after fees and buffer is no whole bag
        plan.state = character({ coins: 13_000_000 });
        vi.useFakeTimers();
        emit('items_updated');
        await vi.advanceTimersByTimeAsync(350);
        vi.useRealTimers();
        expect(text()).toContain('0 (0 bags)');
        expect(text()).not.toContain(FAILED);

        // A cheaper bag listed, coins and queue unchanged: 26M spare now buys three bags
        loop.pricing = { ...loop.pricing, price: 800_000, bag: 800_000 };
        plan.state = character({ coins: 33_000_000 });
        vi.useFakeTimers();
        for (const fn of marketListeners) fn();
        await vi.advanceTimersByTimeAsync(350);
        vi.useRealTimers();
        expect(text()).toContain('30 (3 bags)');

        ironCowFarmPanel.hide();
        expect(events.listeners.get('items_updated')?.size ?? 0).toBe(0);
        expect(events.listeners.get('actions_updated')?.size ?? 0).toBe(0);
        expect(events.listeners.get('buffs_updated')?.size ?? 0).toBe(0);
        expect(events.listeners.get('skills_updated')?.size ?? 0).toBe(0);
        expect(marketListeners.size).toBe(othersListening);
    });

    test('flipping the enhance-protection setting redraws the reserve, and closing unsubscribes', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = { stages: [{ label: 'Enhance: Cape', coinDelta: -4_000_000 }], stoppedAt: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('20 (2 bags)');

        // The setting moves what the queue walk reserves
        coinWalk.walked = { stages: [{ label: 'Enhance: Cape', coinDelta: -20_000_000 }], stoppedAt: null };
        vi.useFakeTimers();
        for (const fn of settingListeners.get('actionPanel_enhanceMatLimitProtections') || []) fn(false);
        await vi.advanceTimersByTimeAsync(350);
        vi.useRealTimers();
        expect(text()).toContain('10 (1 bag)');

        ironCowFarmPanel.hide();
        expect(settingListeners.get('actionPanel_enhanceMatLimitProtections')?.size ?? 0).toBe(0);
    });

    test.each(['buffs_updated', 'skills_updated', 'equipment_buffs_updated', 'house_rooms_updated'])(
        '%s redraws the bell count too',
        async (event) => {
            plan.state = character({ coins: 33_000_000 });
            coinWalk.walked = {
                stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }],
                stoppedAt: null,
            };
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            expect(text()).toContain('20 (2 bags)');

            coinWalk.walked = {
                stages: [{ label: 'Decompose: Star Fruit', coinDelta: -20_000_000 }],
                stoppedAt: null,
            };
            vi.useFakeTimers();
            emit(event);
            await vi.advanceTimersByTimeAsync(350);
            vi.useRealTimers();
            expect(text()).toContain('10 (1 bag)');
        }
    );

    test('a buff ending redraws the bell count too', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }], stoppedAt: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('20 (2 bags)');

        // The queue now needs more once the success buff is gone
        coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -20_000_000 }], stoppedAt: null };
        vi.useFakeTimers();
        emit('buffs_updated');
        await vi.advanceTimersByTimeAsync(350);
        vi.useRealTimers();
        expect(text()).toContain('10 (1 bag)');
    });

    test('a snapshot costed with no bell price still gets a live buy-now count once a bag is listed', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = { stages: [], stoppedAt: null };
        store.snapshot = costedLoop({ bellPrice: null, bellPricing: { price: null }, bells: null });
        loop.pricing = { price: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        expect(text()).toContain('No market price for a cowbell yet');

        loop.pricing = { price: 950_000, source: 'bag', bag: 950_000, pricingMode: 'ask', quoted: true };
        vi.useFakeTimers();
        for (const fn of marketListeners) fn();
        await vi.advanceTimersByTimeAsync(350);
        vi.useRealTimers();
        expect(text()).toContain('30 (3 bags)');
        expect(text()).not.toContain(FAILED);
    });

    test('with no bag listed for sale, no bell count is offered', async () => {
        plan.state = character({ coins: 33_000_000 });
        coinWalk.walked = { stages: [], stoppedAt: null };
        loop.pricing = { ...loop.pricing, quoted: false };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Bells you can buy now—');
        expect(text()).not.toContain(FAILED);
    });

    test('an unreadable queue gives no bell count rather than one that ignores it', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Bells you can buy now—');
        expect(text()).not.toContain(FAILED);
    });

    test('shows the realistic daily figure against the offline window', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        expect(text()).toContain('Realistic / day (16h queued)');
    });

    test('an unpriced cowbell is said, not guessed at', async () => {
        loop.result = costedLoop({ bellPrice: null, bellPricing: { price: null }, bells: null });
        loop.pricing = { price: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('No market price for a cowbell yet');
        expect(text()).not.toContain(FAILED);
    });

    test('the warnings the loop raises are printed', async () => {
        loop.warnings = [
            { id: 'gold', severity: 'warn', text: 'Gold buffer is under 3,000,000.' },
            { id: 'offline', severity: 'info', text: 'Queue enough for about 16h.' },
        ];
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('Gold buffer is under 3,000,000.');
        expect(text()).toContain('Queue enough for about 16h.');
    });
});

describe('who it is for', () => {
    test('an iron cow is not told the plan is for an iron cow', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        expect(text()).not.toContain('The plan below is written for one');
    });

    test('anyone else is told, and told why the figures are conservative', async () => {
        plan.state = character({ gameMode: 'standard' });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).toContain('This character is standard');
        expect(text()).toContain('nothing is ever sold');
        expect(text()).not.toContain(FAILED);
    });
});

describe('the manual tick', () => {
    test('is offered only for a stage the character state could not answer', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        const tickable = [...ironCowFarmPanel.panel.querySelectorAll('button')].filter((element) =>
            ['☐', '☑'].includes(element.textContent)
        );
        // Jewelry and the rooms are both unfinished here; the four finished
        // levelling stages derived their own done and are not offered a tick
        expect(tickable).toHaveLength(2);
    });

    test('ticking one stores it and redraws', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.toggleStage('rooms', true);

        expect(store.written).toEqual([['rooms', true]]);
        expect(text()).not.toContain(FAILED);
    });
});

describe('lifecycle', () => {
    test('opening twice does not build a second panel', async () => {
        ironCowFarmPanel.show();
        ironCowFarmPanel.show();
        expect(document.querySelectorAll('#toolasha-ironcow-farm-panel')).toHaveLength(1);
    });

    test('closing takes it off the page', async () => {
        ironCowFarmPanel.show();
        ironCowFarmPanel.hide();
        expect(document.querySelector('#toolasha-ironcow-farm-panel')).toBeNull();
    });

    test('a costing that throws leaves the panel up and says so', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        loop.result = new Error('nope');
        await ironCowFarmPanel.refresh();

        expect(ironCowFarmPanel.panel).not.toBeNull();
        expect(text()).not.toContain(FAILED);
        expect(ironCowFarmPanel.busy).toBe(false);
        vi.restoreAllMocks();
    });

    test('a Refresh draws its figures without waiting for the snapshot write to land', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        let land;
        store.saveGate = new Promise((resolve) => {
            land = resolve;
        });
        const refreshing = ironCowFarmPanel.refresh();
        for (let i = 0; i < 10; i++) await Promise.resolve();

        expect(ironCowFarmPanel.statusEl.textContent).toMatch(/^costed /);
        expect(text()).toContain('Gold / hour');
        expect(ironCowFarmPanel.busy).toBe(false);
        land();
        await refreshing;
    });

    test('a failed Refresh says so in the header rather than the last costing time', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.refresh();
        expect(ironCowFarmPanel.statusEl.textContent).toMatch(/^costed /);

        loop.result = new Error('nope');
        await ironCowFarmPanel.refresh();
        expect(ironCowFarmPanel.statusEl.textContent).toBe('Costing failed — see the console.');

        loop.result = null;
        await ironCowFarmPanel.refresh();
        expect(ironCowFarmPanel.statusEl.textContent).toBe('Nothing to cost — game data has not loaded.');
        vi.restoreAllMocks();
    });

    test('the action-bar strip starts with the feature and stops with it', async () => {
        const { default: strip } = await import('./ironcow-action-strip.js');
        await ironCowFarmPanel.initialize();
        expect(strip.active).toBe(true);
        ironCowFarmPanel.disable();
        expect(strip.active).toBe(false);
        expect(document.querySelector('[data-mwi-ironbell-strip]')).toBeNull();
    });

    test('the open panel and the action-bar strip listen once between them, not once each', async () => {
        const { default: strip } = await import('./ironcow-action-strip.js');
        await ironCowFarmPanel.initialize();
        const withStripAlone = events.listeners.get('items_updated')?.size ?? 0;
        const marketWithStripAlone = marketListeners.size;

        ironCowFarmPanel.show();
        expect(strip.active).toBe(true);

        // The panel adds nothing of its own on top of the strip's subscription
        expect(events.listeners.get('items_updated')?.size ?? 0).toBe(withStripAlone);
        expect(withStripAlone).toBe(1);
        expect(marketListeners.size).toBe(marketWithStripAlone);
        expect(settingListeners.get('actionPanel_enhanceMatLimitProtections')?.size ?? 0).toBe(1);

        // Closing the panel leaves the strip listening; stopping the feature takes the last listener
        ironCowFarmPanel.hide({ remember: false });
        expect(events.listeners.get('items_updated')?.size ?? 0).toBe(1);
        ironCowFarmPanel.disable();
        expect(events.listeners.get('items_updated')?.size ?? 0).toBe(0);
        expect(settingListeners.get('actionPanel_enhanceMatLimitProtections')?.size ?? 0).toBe(0);
    });

    test("a character switch to one with no snapshot of their own does not inherit the last character's costed loop", async () => {
        // Character A costs the loop; the store now holds A's snapshot.
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.refresh();
        expect(ironCowFarmPanel.loop).not.toBeNull();
        expect(ironCowFarmPanel.pricedAt).not.toBeNull();

        // feature-registry tears the panel down on character_switching...
        ironCowFarmPanel.disable();
        // ...and character B, who has never pressed Refresh, has no snapshot.
        store.snapshot = null;

        // load() is feature-registry's re-initialize entry point on character_switched.
        await ironCowFarmPanel.load();

        expect(ironCowFarmPanel.loop).toBeNull();
        expect(ironCowFarmPanel.pricedAt).toBeNull();
    });

    test('a snapshot from before bag prices were read off the book is set aside too', async () => {
        store.snapshot = costedLoop({
            bellPricing: { price: 40, source: 'bag', bag: 40, pricingMode: 'ask' },
        });
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.loop).toBeNull();
    });

    test('a snapshot costed at a loose cowbell price is set aside until the loop is costed again', async () => {
        store.snapshot = costedLoop({
            bellPricing: { price: 900_000, source: 'loose', loose: 900_000, bag: 950_000, pricingMode: 'ask' },
        });
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.loop).toBeNull();

        store.snapshot = costedLoop();
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.loop).not.toBeNull();
    });

    test("a character switch mid-costing does not apply the departing character's loop to the arriving one", async () => {
        // Character B has already loaded and has no snapshot of their own.
        characterId.current = 'charB';
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.loop).toBeNull();

        // B presses Refresh; the costing is slow and still in flight...
        let releaseCosting;
        loop.pending = new Promise((resolve) => {
            releaseCosting = resolve;
        });
        const refreshing = ironCowFarmPanel.refresh();

        // ...and the player switches to character A before it resolves.
        characterId.current = 'charA';
        releaseCosting();
        await refreshing;

        // B's panel must not be showing (or have saved under A's key) a loop
        // that was costed for a character who is no longer even logged in.
        expect(ironCowFarmPanel.loop).toBeNull();
        expect(ironCowFarmPanel.pricedAt).toBeNull();
        expect(store.snapshot).toBeNull();
    });
});

describe('character switches around a pending read', () => {
    /** A gate a test opens by hand */
    function gate() {
        let open;
        const promise = new Promise((resolve) => {
            open = resolve;
        });
        return { promise, open };
    }

    /** Let a started load reach its pending read */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test("a late snapshot read for the departing character does not overwrite the arriving character's panel", async () => {
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 41_000 } });
        const gateA = gate();
        store.snapshotGate = gateA.promise;
        const loadingA = ironCowFarmPanel.load();
        await settle();

        ironCowFarmPanel.disable();
        characterId.current = 'charB';
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 7_000 } });
        store.snapshotGate = null;
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.loop.bells.perWeek).toBe(7_000);

        gateA.open();
        await loadingA;
        expect(ironCowFarmPanel.loop.bells.perWeek).toBe(7_000);
        expect(ironCowRuntime.loop.bells.perWeek).toBe(7_000);
    });

    test('a superseded load never publishes, even for the same character (A, B, A)', async () => {
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 100 } });
        const gateOld = gate();
        store.snapshotGate = gateOld.promise;
        const old = ironCowFarmPanel.load();
        await settle();
        ironCowFarmPanel.disable();
        characterId.current = 'charB';
        ironCowFarmPanel.disable();
        characterId.current = 'charA';
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 200 } });
        store.snapshotGate = null;
        await ironCowFarmPanel.load();

        gateOld.open();
        await old;
        expect(ironCowFarmPanel.loop.bells.perWeek).toBe(200);
    });

    test('of two overlapping loads for one character the later one wins', async () => {
        const gateFirst = gate();
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 100 } });
        store.snapshotGate = gateFirst.promise;
        const first = ironCowFarmPanel.load();
        await settle();
        store.snapshot = costedLoop({ bells: { perHour: 1, perDay: 24, perWeek: 200 } });
        store.snapshotGate = null;
        await ironCowFarmPanel.load();
        gateFirst.open();
        await first;
        expect(ironCowFarmPanel.loop.bells.perWeek).toBe(200);
    });

    test("a late stage tick for the departing character does not replace the arriving character's ticks", async () => {
        const gateA = gate();
        store.overrideGate = gateA.promise;
        const ticking = ironCowFarmPanel.toggleStage('new-stage', true);

        ironCowFarmPanel.disable();
        characterId.current = 'charB';
        store.overrideGate = null;
        store.overrides = { b: true };
        await ironCowFarmPanel.load();
        expect(ironCowFarmPanel.overrides).toEqual({ b: true });

        gateA.open();
        await ticking;
        expect(ironCowFarmPanel.overrides).toEqual({ b: true });
        expect(ironCowRuntime.overrides).toEqual({ b: true });
    });

    test('a refresh waiting on a load does not cost for the next character', async () => {
        const gateA = gate();
        store.snapshotGate = gateA.promise;
        ironCowFarmPanel.show();
        const refreshing = ironCowFarmPanel.refresh();

        ironCowFarmPanel.disable();
        characterId.current = 'charB';
        store.snapshotGate = null;
        await ironCowFarmPanel.load();
        gateA.open();
        await refreshing;

        expect(ironCowFarmPanel.loop).toBeNull();
        expect(store.snapshot).toBeNull();
    });

    test("a stage tick and a plan fold made while a load is pending are not undone by the load's older reads", async () => {
        store.collapsed = false;
        store.snapshot = costedLoop();
        const slow = gate();
        store.snapshotGate = slow.promise;
        const loading = ironCowFarmPanel.load();
        await settle();

        // The load has read overrides and the fold; the player now changes both
        store.overrides = { a: true };
        await ironCowFarmPanel.toggleStage('x', true);
        await ironCowFarmPanel.togglePlan();
        expect(ironCowFarmPanel.planCollapsed).toBe(true);

        slow.open();
        await loading;
        expect(ironCowFarmPanel.overrides).toEqual({ a: true, x: true });
        expect(ironCowRuntime.overrides).toEqual({ a: true, x: true });
        expect(ironCowFarmPanel.planCollapsed).toBe(true);
        // What the load had no edit against still lands
        expect(ironCowFarmPanel.loop).not.toBeNull();
    });

    test('an ordinary load, tick and refresh for one character still land', async () => {
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.toggleStage('x', true);
        expect(ironCowFarmPanel.overrides).toEqual({ x: true });
        await ironCowFarmPanel.refresh();
        expect(ironCowFarmPanel.loop).not.toBeNull();
    });
});

describe('percentages', () => {
    test('the time split reads as a share of the loop, not a hundred times one', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 10/36, 20/36, 6/36 of the loop's time — a split whose three parts sum to 100%.
        expect(text()).toContain('forage 28% · decompose 56% · coinify 17%');
    });

    test('the success rates read as rates, not as hundreds of percent', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        const titles = [...ironCowFarmPanel.panel.querySelectorAll('[title]')].map((element) => element.title);
        expect(titles.some((title) => title.includes('60.0% decompose success'))).toBe(true);
        expect(titles.some((title) => title.includes('coinified at 70.0% success'))).toBe(true);
    });
});

describe('the plan section folds away', () => {
    test('is open by default, so an upgrade changes nothing on screen', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).toContain('The endless loop');
        expect(text()).not.toContain(FAILED);
    });

    test('a character who shut it gets it shut, with the count still on the bar', async () => {
        store.collapsed = true;
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).not.toContain('The endless loop');
        // Four of the six gating stages are done for this character; the loop
        // itself is stage seven and is counted as ready, not as done.
        expect(text()).toContain('4 of 6 stages done · the loop is ready');
        expect(text()).not.toContain(FAILED);
    });

    test('shutting it stores the choice and redraws without the stages', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        const toggle = [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
            element.textContent.includes('The plan')
        );
        expect(toggle).toBeTruthy();
        toggle.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(store.collapses).toEqual([true]);
        expect(text()).not.toContain('The endless loop');
        expect(text()).not.toContain(FAILED);
    });

    test('a shut plan does not take the sections after it with it', async () => {
        store.collapsed = true;
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();
        await ironCowFarmPanel.refresh();

        expect(text()).toContain('The loop');
        expect(text()).toContain('Cowbells');
        expect(text()).toContain('Check');
        expect(text()).not.toContain(FAILED);
    });
});

describe('the queue helper', () => {
    /** The helper's own inputs, in the order the card builds them */
    const boxes = () => [...ironCowFarmPanel.panel.querySelectorAll('input[type="number"]')];

    test('sizes the three counts so each leg eats what the leg before it grew', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 16h of this loop is 1,600 fruit: 1,600 forages, 1,600 decomposes,
        // and 480 coinifies at ten essence an action.
        expect(text()).toContain('Queue helper');
        expect(text()).toContain('1,600');
        expect(text()).toContain('480');
        expect(text()).not.toContain(FAILED);
    });

    test('the duration is pre-filled from the offline window the plan already assumes', async () => {
        loop.offline = { hours: 16, assumed: true };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(boxes()[0].value).toBe('16');
    });

    test('typing a duration moves the bell target with it', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        const [hours, bellTarget] = boxes();

        hours.value = '8';
        hours.dispatchEvent(new Event('input', { bubbles: true }));

        // 8h at 277.5K/h, bells at 950K each
        expect(Number(bellTarget.value)).toBe(Math.round((277_500 * 8) / 950_000));
        expect(text()).toContain('800');
    });

    test('typing a bell target moves the duration with it', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        const [hours, bellTarget] = boxes();

        bellTarget.value = '10';
        bellTarget.dispatchEvent(new Event('input', { bubbles: true }));

        expect(Number(hours.value)).toBeCloseTo((10 * 950_000) / 277_500, 1);
    });

    test('a preset is one press', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        const week = [...ironCowFarmPanel.panel.querySelectorAll('button')].find(
            (element) => element.textContent === '1 week'
        );
        week.click();

        expect(ironCowFarmPanel.batchHours).toBe(168);
        expect(boxes()[0].value).toBe('168');
    });

    test('the presets are a day, a week, two weeks and thirty days', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        const labels = [...ironCowFarmPanel.panel.querySelectorAll('button')]
            .map((element) => element.textContent)
            .filter((label) => /day|week/.test(label) && !label.startsWith('Walk'));
        expect(labels).toEqual(['1 day', '1 week', '2 weeks', '30 days']);
    });

    test('a duration in days is restored in days when the panel is reopened', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        const select = () => ironCowFarmPanel.panel.querySelector('select');

        select().value = 'd';
        select().dispatchEvent(new Event('change', { bubbles: true }));
        boxes()[0].value = '34';
        boxes()[0].dispatchEvent(new Event('input', { bubbles: true }));
        expect(ironCowFarmPanel.batchHours).toBe(34 * 24);

        ironCowFarmPanel.hide({ remember: true });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        expect(select().value).toBe('d');
        expect(boxes()[0].value).toBe('34');
    });

    test('a month is not the ceiling: 34 days and 720 days are different batches', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        const select = ironCowFarmPanel.panel.querySelector('select');
        select.value = 'd';
        select.dispatchEvent(new Event('change', { bubbles: true }));

        boxes()[0].value = '34';
        boxes()[0].dispatchEvent(new Event('input', { bubbles: true }));
        const thirtyFour = { hours: ironCowFarmPanel.batchHours, bells: boxes()[1].value };

        boxes()[0].value = '720';
        boxes()[0].dispatchEvent(new Event('input', { bubbles: true }));

        expect(thirtyFour.hours).toBe(816);
        expect(ironCowFarmPanel.batchHours).toBe(720 * 24);
        expect(Number(boxes()[1].value)).toBeGreaterThan(Number(thirtyFour.bells));
        expect(text()).not.toContain(FAILED);
    });

    test('with no cowbell price the bell field disables itself and says why, and the duration still works', async () => {
        loop.result = costedLoop({ bellPrice: null, bellPricing: { price: null }, bells: null });
        loop.pricing = { price: null };
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        const [hours, bellTarget] = boxes();
        expect(bellTarget.disabled).toBe(true);
        // Never a blank that reads as an empty target, nor a zero that reads as a real one
        expect(bellTarget.value).toBe('');
        expect(text()).toContain('No cowbell price yet');

        expect(hours.disabled).toBe(false);
        hours.value = '8';
        hours.dispatchEvent(new Event('input', { bubbles: true }));
        expect(text()).toContain('800');
        expect(text()).not.toContain(FAILED);
    });

    test('says how many presses the walk is about to ask for, before the player starts', async () => {
        loop.result = costedLoop({
            items: {
                starfruitName: 'Star Fruit',
                essenceName: 'Foraging Essence',
                essencePerDecompose: 5,
                forageActionHrid: '/actions/foraging/star_fruit',
                starfruitHrid: '/items/star_fruit',
                essenceHrid: '/items/foraging_essence',
            },
        });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 16h is three legs well under the cap: one press apiece.
        expect(text()).toContain('3 presses');
        const go = [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
            element.textContent.startsWith('Walk it')
        );
        expect(go.textContent).toContain('3 presses');
    });

    test('what is already held is credited, and said, not folded silently into a smaller count', async () => {
        plan.state = character({ starfruitHeld: 300, essenceHeld: 0, holdingsCredited: true });
        loop.result = costedLoop({
            items: {
                starfruitName: 'Star Fruit',
                essenceName: 'Foraging Essence',
                essencePerDecompose: 5,
                forageActionHrid: '/actions/foraging/star_fruit',
                starfruitHrid: '/items/star_fruit',
                essenceHrid: '/items/foraging_essence',
            },
        });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 1,600 forages at 16h, minus the 300 already held.
        // Held fruit is used first and the forage leg makes up the rest of the 16h: 300 held fruit
        // need no foraging, so the same 16h forages 1,383 and decomposes 1,683 (not 1,300 and 1,600,
        // which left the queue busy for 14.1h).
        expect(text()).toContain('1,383');
        expect(text()).toContain('1,683');
        expect(text()).toContain('Keeps the queue busy about 16h');
        expect(text()).toContain('You have 300 Star Fruit');
        expect(text()).not.toContain(FAILED);
    });

    test('Walk it says which other walk is in the way, and starts nothing', async () => {
        window.Toolasha = { Actions: { openLootWalk: { active: true } } };
        try {
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            [...ironCowFarmPanel.panel.querySelectorAll('button')]
                .find((element) => element.textContent.startsWith('Walk it'))
                .click();
        } finally {
            delete window.Toolasha;
        }
        expect(walk.started).toHaveLength(0);
        expect(text()).toContain('Not walked — Stop the Open loot walk first.');
    });

    test('Walk it hands the current batch to the guided walk', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        const go = [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
            element.textContent.startsWith('Walk it')
        );
        go.click();

        expect(walk.started).toHaveLength(1);
        expect(walk.started[0]).toMatchObject({ forageActions: 1600, decomposeActions: 1600, coinifyActions: 480 });
    });

    describe('hours fill the time, bells keep the least work', () => {
        const withHrids = () =>
            costedLoop({
                items: {
                    starfruitName: 'Star Fruit',
                    essenceName: 'Foraging Essence',
                    essencePerDecompose: 5,
                    forageActionHrid: '/actions/foraging/star_fruit',
                    starfruitHrid: '/items/star_fruit',
                    essenceHrid: '/items/foraging_essence',
                },
            });

        test('a preset keeps the queue busy for the whole time and the bells follow the result', async () => {
            plan.state = character({ starfruitHeld: 40_000, essenceHeld: 5000, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            [...ironCowFarmPanel.panel.querySelectorAll('button')].find((b) => b.textContent === '2 weeks').click();

            // the held stock alone is ~292h, so 336h needs forage for the rest
            expect(boxes()[0].value).toBe('336');
            expect(text()).toContain('Keeps the queue busy about 336h');
            expect(text()).not.toContain('not 336h');
            // 336h at 277.5K/h is ~98 bells from scratch; the held stock is extra work, so the bells are not fewer
            expect(Number(boxes()[1].value)).toBeGreaterThanOrEqual(Math.round((277_500 * 336) / 950_000) - 1);
        });

        test('a bell target keeps its own meaning: the least work, with the sooner finish said', async () => {
            plan.state = character({ starfruitHeld: 5000, essenceHeld: 0, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            boxes()[1].value = '40';
            boxes()[1].dispatchEvent(new Event('input', { bubbles: true }));

            expect(ironCowFarmPanel.batchBasis).toBe('bells');
            expect(text()).toContain('sooner than the');
            // the hours box follows the result, shorter than the 40 bells take from scratch
            expect(Number(boxes()[0].value)).toBeLessThan((40 * 950_000) / 277_500);
            expect(boxes()[1].value).toBe('40');
        });

        test('typing hours afterwards goes back to filling the time', async () => {
            plan.state = character({ starfruitHeld: 5000, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            boxes()[1].value = '40';
            boxes()[1].dispatchEvent(new Event('input', { bubbles: true }));
            boxes()[0].value = '48';
            boxes()[0].dispatchEvent(new Event('input', { bubbles: true }));

            expect(ironCowFarmPanel.batchBasis).toBe('hours');
            expect(text()).not.toContain('sooner than the');
            expect(boxes()[0].value).toBe('48');
        });

        test('held stock longer than the time asked is cut to fit and says so', async () => {
            plan.state = character({ starfruitHeld: 367_751, essenceHeld: 17_172, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            [...ironCowFarmPanel.panel.querySelectorAll('button')].find((b) => b.textContent === '1 day').click();

            expect(text()).toContain('only what fits is queued');
            [...ironCowFarmPanel.panel.querySelectorAll('button')]
                .find((b) => b.textContent.startsWith('Walk it'))
                .click();
            expect(walk.started[0].forageActions).toBe(0);
        });

        test('warns when the decompose fees are more gold than is held', async () => {
            plan.state = character({ coins: 1000, starfruitHeld: 0, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            // 16h = 1,600 decomposes at 375 each = 600K against 1K held
            expect(text()).toContain('at its lowest point');
            expect(text()).toContain('short by');
            expect(
                [...ironCowFarmPanel.panel.querySelectorAll('button')].some(
                    (b) => b.textContent === 'Largest I can run'
                )
            ).toBe(true);
        });

        test('missing fee price or unread purse says nothing rather than a wrong figure', async () => {
            plan.state = character({ coins: undefined, starfruitHeld: 0, holdingsCredited: true });
            loop.result = { ...withHrids(), goldOutPerFruit: undefined };
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            expect(text()).toContain('Gold needed: unknown');
            expect(text()).not.toContain('short by');
            expect(text()).not.toContain(FAILED);
        });
    });

    describe('the next set', () => {
        const withHrids = (over = {}) =>
            costedLoop({
                items: {
                    starfruitName: 'Star Fruit',
                    essenceName: 'Foraging Essence',
                    essencePerDecompose: 5,
                    forageActionHrid: '/actions/foraging/star_fruit',
                    starfruitHrid: '/items/star_fruit',
                    essenceHrid: '/items/foraging_essence',
                },
                ...over,
            });
        const queued = (actionHrid, item, extra = {}) => ({
            actionHrid,
            primaryItemHash: item ? `1::/item_locations/inventory::${item}::0` : undefined,
            hasMaxCount: true,
            maxCount: 100,
            currentCount: 0,
            isDone: false,
            ...extra,
        });
        const buttonNamed = (label) =>
            [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
                element.textContent.startsWith(label)
            );
        const open = async () => {
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
        };
        const switchBox = () => ironCowFarmPanel.panel.querySelector('input[type="checkbox"]');
        // the queue's own walk: a 4M decompose dip, as in the reserve tests above
        const queueWalk = (fee = -4_000_000) => ({
            stages: [{ label: 'Decompose: Star Fruit', coinDelta: fee }],
            stoppedAt: null,
        });

        describe('walk only what is missing', () => {
            // 16h of this loop from nothing is forage 1,600, decompose 1,600, coinify 480
            const forageRow = (extra = {}) =>
                queued('/actions/foraging/star_fruit', null, { maxCount: 1600, ordinal: 1, ...extra });
            const decomposeRow = (extra = {}) =>
                queued('/actions/alchemy/decompose', '/items/star_fruit', { maxCount: 1600, ordinal: 2, ...extra });
            const coinifyRow = (extra = {}) =>
                queued('/actions/alchemy/coinify', '/items/foraging_essence', { maxCount: 480, ordinal: 3, ...extra });
            afterEach(() => {
                // the game's header is not the panel's: leave none behind for the next test
                for (const node of document.querySelectorAll('[data-test-slots]')) node.remove();
            });
            const slotsHeader = (used, total) => {
                const header = document.createElement('div');
                header.dataset.testSlots = '1';
                header.textContent = `Queued Actions (${used}/${total})`;
                document.body.appendChild(header);
                return header;
            };

            test('legs already queued in order are skipped, and the button says so', async () => {
                loop.result = withHrids();
                queue.actions = [forageRow(), decomposeRow()];
                await open();

                expect(buttonNamed('Walk it').textContent).toBe('Walk it — 1 press (Forage, Decompose already queued)');
                buttonNamed('Walk it').click();
                expect(walk.started[0]).toMatchObject({ forageActions: 0, decomposeActions: 0, coinifyActions: 480 });
            });

            test('a leg queued at less walks the difference only', async () => {
                loop.result = withHrids();
                queue.actions = [forageRow(), decomposeRow({ maxCount: 1000 })];
                await open();

                expect(buttonNamed('Walk it').textContent).toContain('Decompose: only the difference');
                buttonNamed('Walk it').click();
                expect(walk.started[0]).toMatchObject({ forageActions: 0, decomposeActions: 600, coinifyActions: 480 });
            });

            test('alchemy on another item, or a finished row, is not the leg', async () => {
                loop.result = withHrids();
                queue.actions = [
                    queued('/actions/alchemy/coinify', '/items/star_fruit', { maxCount: 9999 }),
                    coinifyRow({ maxCount: 9999, isDone: true }),
                ];
                await open();

                expect(buttonNamed('Walk it').textContent).toBe('Walk it — 3 presses');
                buttonNamed('Walk it').click();
                expect(walk.started[0].coinifyActions).toBe(480);
            });

            test('with everything queued in order there is nothing to walk and it says so', async () => {
                loop.result = withHrids();
                queue.actions = [forageRow(), decomposeRow(), coinifyRow()];
                await open();

                expect(buttonNamed('Nothing to walk').textContent).toContain('already queued');
            });

            test('the maintainer’s queue: Repeat ∞ decompose and coinify are covered up to their materials', async () => {
                plan.state = character({ starfruitHeld: 1600, holdingsCredited: true });
                loop.result = withHrids();
                queue.actions = [
                    queued('/actions/alchemy/decompose', '/items/star_fruit', {
                        hasMaxCount: false,
                        maxCount: 0,
                        ordinal: 1,
                    }),
                    queued('/actions/alchemy/coinify', '/items/foraging_essence', {
                        hasMaxCount: false,
                        maxCount: 0,
                        ordinal: 2,
                    }),
                ];
                await open();
                buttonNamed('Max').click();

                expect(text()).not.toContain('repeats forever');
                expect(buttonNamed('Nothing to walk').textContent).toContain('Decompose, Coinify already queued');
            });

            test('a queued decompose that asks for more than the fruit ahead of it blocks the walk, visibly', async () => {
                plan.state = character({ starfruitHeld: 1600, holdingsCredited: true });
                loop.result = withHrids();
                queue.actions = [
                    decomposeRow({ maxCount: 1800, ordinal: 1 }),
                    coinifyRow({ maxCount: 600, ordinal: 2 }),
                ];
                await open();

                const go = buttonNamed('Walk it');
                expect(go.textContent).toBe('Walk it — blocked');
                expect(go.disabled).toBe(true);
                expect(text()).toContain('Decompose is queued for 1,800');
                expect(text()).toContain('stall');
                go.click();
                expect(walk.started).toHaveLength(0);
            });

            test('a row with no count and no material limit is a warning: the walk stays pressable and names the row', async () => {
                loop.result = withHrids();
                queue.details['/actions/foraging/star_fruit'] = { name: 'Foraging: Star Fruit' };
                queue.actions = [queued('/actions/foraging/star_fruit', null, { hasMaxCount: false, maxCount: 0 })];
                await open();

                const go = buttonNamed('Walk it');
                expect(go.disabled).toBe(false);
                expect(go.textContent).toBe('Walk it — 3 presses');
                expect(text()).toContain(
                    'The new rows wait behind Foraging: Star Fruit, which repeats forever, until you stop it.'
                );
                expect(text()).not.toContain('already queued');
                expect(text()).not.toContain('star_fruit repeats');
                go.click();
                expect(walk.started).toHaveLength(1);
                expect(walk.started[0]).toMatchObject({
                    forageActions: 1600,
                    decomposeActions: 1600,
                    coinifyActions: 480,
                });
            });

            test('behind a combat row that never ends: truthful gold line, queue end and reserve', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 1_000 });
                queue.details['/actions/combat/golem_cave'] = { name: 'Golem Cave' };
                queue.actions = [queued('/actions/combat/golem_cave', null, { hasMaxCount: false, maxCount: 0 })];
                coinWalk.walked = { stages: [], stoppedAt: 'Golem Cave' };
                store.keepCash = true;
                await open();
                await ironCowFarmPanel.load();

                expect(text()).toContain(
                    'The batch waits behind Golem Cave, so its gold is not needed until that is stopped.'
                );
                expect(text()).not.toContain('short by');
                expect(text()).toContain('The queue repeats Golem Cave forever, so it never runs out.');
                expect(text()).toContain('The next set waits behind Golem Cave, so no cash is held for it yet.');
                expect(buttonNamed('Walk it').disabled).toBe(false);
                expect(text()).not.toContain('golem_cave');
            });

            test('more rows than the game has free slots is refused, naming the shortfall', async () => {
                loop.result = withHrids();
                slotsHeader(5, 6);
                await open();

                expect(buttonNamed('Walk it').disabled).toBe(true);
                expect(text()).toContain('needs 3 queue rows and only 1 is free (5/6 used)');
                buttonNamed('Walk it').click();
                expect(walk.started).toHaveLength(0);
            });

            test('enough free slots walks as before, and an unreadable header is not a refusal', async () => {
                loop.result = withHrids();
                const header = slotsHeader(3, 6);
                await open();
                expect(buttonNamed('Walk it').disabled).toBe(false);
                header.remove();
                ironCowFarmPanel._render();
                expect(buttonNamed('Walk it').disabled).toBe(false);
            });

            test('the Check warning gets a button that starts the same walk', async () => {
                loop.result = withHrids();
                loop.warnings = [
                    { id: 'queue', severity: 'warn', text: 'The queue has 1 of the 3 actions the loop needs' },
                ];
                queue.actions = [forageRow(), decomposeRow()];
                await open();

                buttonNamed('Walk what’s missing').click();
                expect(walk.started[0]).toMatchObject({ coinifyActions: 480, decomposeActions: 0 });
            });
        });

        describe('keep cash for the next set', () => {
            test('off, the number is today’s; the switch is offered', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 17_000_000 });
                coinWalk.walked = queueWalk();
                await open();

                expect(text()).toContain('10 (1 bag)');
                expect(text()).not.toContain('Kept for the next set');
                expect(switchBox().checked).toBe(false);
            });

            test('on, the batch’s lowest point is its own visible line and the bells follow it', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 26_500_000 });
                coinWalk.walked = queueWalk();
                await open();
                expect(text()).toContain('20 (2 bags)');

                switchBox().checked = true;
                switchBox().dispatchEvent(new Event('change', { bubbles: true }));

                // 16h = 1,600 decomposes x 375 = 600K behind the queue's 4M
                expect(text()).toContain('Kept for the next set');
                expect(text()).toContain('600.0K');
                expect(text()).toContain('10 (1 bag)');
                expect(text()).toContain('Kept for the queue');
                expect(store.keepCashWrites).toEqual([true]);
            });

            test('a zero the switch causes says so on screen, not only in a tooltip', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 17_000_000 });
                coinWalk.walked = queueWalk();
                store.keepCash = true;
                await open();
                await ironCowFarmPanel.load();

                expect(text()).toContain('No bells are spare because');
            });

            test('a batch already queued is not held back twice', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 26_500_000 });
                // the queue already holds the forage and all 1,600 decomposes, and its walk already shows their fee
                coinWalk.walked = queueWalk(-600_000);
                queue.actions = [
                    queued('/actions/foraging/star_fruit', null, { maxCount: 1600, ordinal: 1 }),
                    queued('/actions/alchemy/decompose', '/items/star_fruit', { maxCount: 1600, ordinal: 2 }),
                ];
                store.keepCash = true;
                await open();
                await ironCowFarmPanel.load();

                const row = [...ironCowFarmPanel.panel.querySelectorAll('div')].find((div) =>
                    div.textContent.startsWith('Kept for the next set')
                );
                expect(row.textContent).toBe('Kept for the next set0');
            });

            test('an unpriced decompose fee is shown as unknown, not as nothing to hold back', async () => {
                loop.result = withHrids({ goldOutPerFruit: undefined });
                plan.state = character({ coins: 26_500_000 });
                coinWalk.walked = queueWalk();
                store.keepCash = true;
                await open();
                await ironCowFarmPanel.load();

                expect(text()).toContain('Kept for the next set—');
            });

            test('a queue that never ends never reaches the next set', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 26_500_000 });
                coinWalk.walked = {
                    stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }],
                    stoppedAt: 'Forage',
                };
                store.keepCash = true;
                await open();
                await ironCowFarmPanel.load();

                expect(text()).toContain('Kept for the next set0');
            });
        });

        describe('afford check', () => {
            test('shows what the batch needs against what is held, before any press', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 10_000_000 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                await open();
                expect(text()).toContain('Gold needed at its lowest point: 600.0K');
                expect(text()).not.toContain('short by');
            });

            test('short: says by how much and offers Largest I can run, which fits the gold', async () => {
                // 1,600 decomposes at 3,750 each = 6M against 5.7M held; 3M is kept back, so 2.7M pays for 720
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                plan.state = character({ coins: 5_700_000 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                await open();
                expect(text()).toContain('short by 300.0K');

                buttonNamed('Largest I can run').click();

                expect(text()).not.toContain('short by');
                expect(ironCowFarmPanel.statusEl.textContent).toBe('Sized to your gold: 3.0M is kept back.');
                buttonNamed('Walk it').click();
                const batch = walk.started[0];
                expect(batch.decomposeActions).toBeLessThanOrEqual(720);
                expect(batch.decomposeActions).toBeGreaterThan(710);
            });

            test('the bells line keeps the 3M once, not twice, after a Largest press', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                store.keepCash = true;
                loop.pricing = { price: 1000, source: 'bag', bag: 1000, pricingMode: 'ask', quoted: true };
                plan.state = character({ coins: 5_700_000 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                await open();
                await ironCowFarmPanel.load();
                buttonNamed('Largest I can run').click();
                ironCowFarmPanel._render();

                // 720 x 3,750 = 2.7M for the batch plus one 3M buffer is the 5.7M held: nothing spare, nothing over
                expect(text()).toContain('Kept for the next set2.7M');
                const budget = bellBudget(
                    withBatchStages(coinWalk.walked, [{ coinDelta: -2_700_000 }]),
                    5_700_000,
                    loop.pricing
                );
                expect(budget.can.spare).toBe(0);
            });

            test('Largest reads the gold as it is when pressed', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                plan.state = character({ coins: 5_700_000 });
                await open();
                plan.state = character({ coins: 4_500_000 });
                buttonNamed('Largest I can run').click();
                buttonNamed('Walk it').click();
                expect(walk.started[0].decomposeActions).toBeLessThanOrEqual(400);
                expect(walk.started[0].decomposeActions).toBeGreaterThan(390);
            });

            test('what the queue already needs is kept as well as the 3M', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -1_000_000 }] };
                plan.state = character({ coins: 5_500_000 });
                await open();
                buttonNamed('Largest I can run').click();
                buttonNamed('Walk it').click();
                // 5.5M - 1M - 3M = 1.5M = 400 decomposes
                expect(walk.started[0].decomposeActions).toBeLessThanOrEqual(400);
                expect(walk.started[0].decomposeActions).toBeGreaterThan(390);
            });

            test('with Max, Largest cuts the fruit to what the gold pays for', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                plan.state = character({
                    coins: 3_000_000 + 3750 * 1200,
                    starfruitHeld: 5000,
                    holdingsCredited: true,
                });
                await open();
                buttonNamed('Max').click();
                expect(text()).toContain('short by');
                buttonNamed('Largest I can run').click();
                buttonNamed('Walk it').click();
                expect(walk.started[0]).toMatchObject({ forageActions: 0, decomposeActions: 1200 });
            });

            test.each([
                ['under 3M', 2_999_999],
                ['exactly 3M', 3_000_000],
                ['far under 3M', 100],
            ])('%s of gold is a largest batch of 0 and says the 3M is kept', async (_name, coins) => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                plan.state = character({ coins });
                await open();
                buttonNamed('Largest I can run').click();
                expect(ironCowFarmPanel.statusEl.textContent).toBe('Largest you can run is 0: 3.0M is kept back.');
                expect(ironCowFarmPanel.batchHours).toBe(16);
                expect(text()).not.toContain(FAILED);
            });

            test('gold under 3M is 0 even with decomposes already queued and paid for', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                queue.actions = [queued('/actions/alchemy/decompose', '/items/star_fruit', { maxCount: 500 })];
                coinWalk.walked = { stages: [], stoppedAt: null };
                plan.state = character({ coins: 2_000_000 });
                await open();
                buttonNamed('Largest I can run').click();
                expect(ironCowFarmPanel.statusEl.textContent).toBe('Largest you can run is 0: 3.0M is kept back.');
                expect(ironCowFarmPanel.batchHours).toBe(16);
            });

            test('spare gold short of one fee says why instead of a zero queue', async () => {
                loop.result = withHrids({ goldOutPerFruit: 3750 });
                coinWalk.walked = { stages: [], stoppedAt: null };
                plan.state = character({ coins: 3_000_100 });
                await open();
                buttonNamed('Largest I can run').click();
                expect(ironCowFarmPanel.statusEl.textContent).toBe(
                    'The gold on hand does not cover even one decompose fee. 3.0M is kept back.'
                );
                expect(text()).not.toContain(FAILED);
            });

            test('an unreadable queue is said, and only the batch is counted', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 300_000 });
                coinWalk.walked = null;
                await open();
                expect(text()).toContain('could not be read in full');
            });
        });

        describe('when the queue runs out', () => {
            test('a clock time and an estimate of the bells by then', async () => {
                loop.result = withHrids();
                plan.state = character({ coins: 5_000_000 });
                coinWalk.walked = {
                    stages: [
                        {
                            actionHrid: '/actions/alchemy/decompose',
                            itemHrid: '/items/star_fruit',
                            count: 10,
                            coinDelta: -2_000_000,
                            earned: 0,
                            seconds: 3600,
                        },
                        {
                            actionHrid: '/actions/alchemy/coinify',
                            itemHrid: '/items/foraging_essence',
                            count: 10,
                            coinDelta: 0,
                            earned: 30_000_000,
                            seconds: 3600,
                        },
                    ],
                    stoppedAt: null,
                };
                await open();
                expect(text()).toMatch(/The queue runs out .* \(in 2h[^)]*\) — about 30 bells by then \(estimate\)\./);
            });

            test('an empty queue and an endless one say so, not a date', async () => {
                loop.result = withHrids();
                coinWalk.walked = { stages: [], stoppedAt: null };
                await open();
                expect(text()).toContain('The queue is empty.');

                coinWalk.walked = { stages: [], stoppedAt: 'Forage: Star Fruit' };
                ironCowFarmPanel._render();
                expect(text()).toContain('never runs out');
            });

            test('an unreadable queue shows no line at all', async () => {
                loop.result = withHrids();
                coinWalk.walked = null;
                await open();
                expect(text()).not.toContain('The queue runs out');
                expect(text()).not.toContain(FAILED);
            });
        });
    });

    describe('the queue-dependent text stays true', () => {
        const withHrids = (over = {}) =>
            costedLoop({
                items: {
                    starfruitName: 'Star Fruit',
                    essenceName: 'Foraging Essence',
                    essencePerDecompose: 5,
                    forageActionHrid: '/actions/foraging/star_fruit',
                    starfruitHrid: '/items/star_fruit',
                    essenceHrid: '/items/foraging_essence',
                },
                ...over,
            });
        const row = (actionHrid, item, extra = {}) => ({
            actionHrid,
            primaryItemHash: item ? `1::/item_locations/inventory::${item}::0` : undefined,
            hasMaxCount: true,
            maxCount: 100,
            currentCount: 0,
            isDone: false,
            ordinal: 1,
            ...extra,
        });
        const buttonNamed = (label) =>
            [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
                element.textContent.startsWith(label)
            );
        const open = async () => {
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
        };
        /** Run out the live redraw's wait on the fake clock the caller started before its change */
        const settle = async () => {
            await vi.advanceTimersByTimeAsync(350);
            vi.useRealTimers();
        };

        test('a live queue change redraws the Check card, the walk button and Max, leaving an open input alone', async () => {
            loop.result = withHrids();
            coinWalk.walked = { stages: [], stoppedAt: null };
            await open();
            expect(text()).toContain('The queue is empty.');
            expect(buttonNamed('Walk it').textContent).toBe('Walk it — 3 presses');

            // the player is typing a duration when the queue changes
            const hoursBox = boxes()[0];
            hoursBox.value = '7';
            hoursBox.focus();
            queue.actions = [
                row('/actions/foraging/star_fruit', null, { maxCount: 1600, ordinal: 1 }),
                row('/actions/alchemy/decompose', '/items/star_fruit', { maxCount: 1600, ordinal: 2 }),
            ];
            coinWalk.walked = {
                stages: [
                    { actionHrid: '/actions/foraging/star_fruit', count: 1600, coinDelta: 0, earned: 0, seconds: 4800 },
                    {
                        actionHrid: '/actions/alchemy/decompose',
                        itemHrid: '/items/star_fruit',
                        count: 1600,
                        coinDelta: -600_000,
                        earned: 0,
                        seconds: 32_000,
                    },
                ],
                stoppedAt: null,
            };
            plan.state = character({ starfruitHeld: 0, holdingsCredited: true });
            vi.useFakeTimers();
            emit('actions_updated');
            await settle();

            expect(text()).toContain('The queue runs out');
            expect(text()).not.toContain('The queue is empty.');
            expect(buttonNamed('Walk it').textContent).toBe('Walk it — 1 press (Forage, Decompose already queued)');
            // the open input kept what was typed
            expect(boxes()[0].value).toBe('7');
        });

        test('live: the fruit Max was sized to is spent, so Max leaves with a reason and the old duration returns', async () => {
            plan.state = character({ starfruitHeld: 1000, essenceHeld: 0, holdingsCredited: true });
            loop.result = withHrids();
            coinWalk.walked = { stages: [], stoppedAt: null };
            await open();
            expect(ironCowFarmPanel.batchHours).toBe(16);
            buttonNamed('Max').click();
            expect(ironCowFarmPanel.queueMax).toBe(true);
            expect(ironCowFarmPanel.batchHours).not.toBe(16);

            plan.state = character({ starfruitHeld: 0, essenceHeld: 0, holdingsCredited: true });
            vi.useFakeTimers();
            emit('items_updated');
            await settle();

            expect(ironCowFarmPanel.queueMax).toBe(false);
            // Max's hours did not leak into the duration path
            expect(ironCowFarmPanel.batchHours).toBe(16);
            expect(text()).toContain('Max no longer applies: You hold no Star Fruit to use.');
            expect(text()).not.toContain(FAILED);
        });

        test('a Max-lost note and a typed bell target do not survive disable() or a fresh load()', async () => {
            loop.result = withHrids();
            await open();
            ironCowFarmPanel.maxLostNote = 'Max no longer applies: gone';
            ironCowFarmPanel.bellsTyped = '40';
            ironCowFarmPanel.hoursBeforeMax = 99;
            ironCowFarmPanel.disable();
            expect(ironCowFarmPanel.maxLostNote).toBe('');
            expect(ironCowFarmPanel.bellsTyped).toBe('');
            expect(ironCowFarmPanel.hoursBeforeMax).toBeNull();

            ironCowFarmPanel.maxLostNote = 'left over';
            ironCowFarmPanel.bellsTyped = '12';
            characterId.current = 'charB';
            await ironCowFarmPanel.load();
            expect(ironCowFarmPanel.maxLostNote).toBe('');
            expect(ironCowFarmPanel.bellsTyped).toBe('');
        });

        test('reading the batch changes nothing: a Max with no fruit stays Max until a draw or a press settles it', async () => {
            plan.state = character({ starfruitHeld: 1000, holdingsCredited: true });
            loop.result = withHrids();
            await open();
            buttonNamed('Max').click();

            const spent = character({ starfruitHeld: 0, holdingsCredited: true });
            expect(ironCowFarmPanel._batchFor(16, spent)).toBeNull();
            expect(ironCowFarmPanel.queueMax).toBe(true);
            expect(ironCowFarmPanel.batchHours).not.toBe(16);
        });

        test('login with the panel closed: the saved switch and a spec reach the strip, and A then B never share them', async () => {
            loop.result = withHrids();
            store.snapshot = costedLoop();
            store.keepCash = true;
            characterId.current = 'charA';
            await ironCowFarmPanel.load();
            expect(ironCowRuntime.keepBatchCash).toBe(true);
            expect(ironCowRuntime.batchSpec).toMatchObject({ max: false, basis: 'hours' });
            expect(ironCowRuntime.owner).toBe('charA');

            // the character switches: nothing of A's is left to read
            ironCowFarmPanel.disable();
            expect(ironCowRuntime.keepBatchCash).toBe(false);
            expect(ironCowRuntime.batchSpec).toBeNull();
            expect(ironCowRuntime.owner).toBeNull();

            // B has the switch off
            characterId.current = 'charB';
            store.keepCash = false;
            await ironCowFarmPanel.load();
            expect(ironCowRuntime.keepBatchCash).toBe(false);
            expect(ironCowRuntime.owner).toBe('charB');
        });

        test('a load that loses a race to a switch publishes nothing', async () => {
            store.snapshot = costedLoop();
            store.keepCash = true;
            characterId.current = 'charA';
            let release;
            store.snapshotGate = new Promise((resolve) => {
                release = resolve;
            });
            const pending = ironCowFarmPanel.load();
            ironCowFarmPanel.disable();
            release();
            await pending;
            expect(ironCowRuntime.keepBatchCash).toBe(false);
            expect(ironCowRuntime.batchSpec).toBeNull();
            store.snapshotGate = null;
        });

        test('rows waiting behind a row that never ends are carried into the walk’s final message', async () => {
            loop.result = withHrids();
            queue.details['/actions/foraging/star_fruit'] = { name: 'Foraging: Star Fruit' };
            queue.actions = [row('/actions/foraging/star_fruit', null, { hasMaxCount: false, maxCount: 0 })];
            await open();
            buttonNamed('Walk it').click();
            expect(walk.options[0].finalNote).toContain('wait behind Foraging: Star Fruit');
        });

        test('a typed bell target is kept through a redraw and a Walk, not rewritten with the batch’s figure', async () => {
            loop.result = withHrids();
            await open();
            boxes()[1].value = '40';
            boxes()[1].dispatchEvent(new Event('input', { bubbles: true }));
            expect(boxes()[1].value).toBe('40');

            buttonNamed('Walk it').click();
            expect(boxes()[1].value).toBe('40');
            ironCowFarmPanel._render();
            expect(boxes()[1].value).toBe('40');
        });

        test('the queue end says gold runs out first when it does, with no bell estimate', async () => {
            loop.result = withHrids();
            plan.state = character({ coins: 100_000 });
            coinWalk.walked = {
                stages: [
                    {
                        actionHrid: '/actions/alchemy/decompose',
                        itemHrid: '/items/star_fruit',
                        label: 'Decompose: Star Fruit',
                        count: 1000,
                        coinDelta: -2_000_000,
                        earned: 0,
                        seconds: 7200,
                    },
                ],
                stoppedAt: null,
            };
            await open();

            expect(text()).toContain('Gold runs out on Decompose: Star Fruit');
            expect(text()).toContain('the queue stops there, not when its rows finish');
            expect(text()).not.toContain('bells by then');
        });

        test('the queue end names the offline cap when the queue outlasts it', async () => {
            loop.result = withHrids();
            queue.capHours = 16;
            coinWalk.walked = {
                stages: [
                    {
                        actionHrid: '/actions/alchemy/coinify',
                        itemHrid: '/items/foraging_essence',
                        count: 10,
                        coinDelta: 0,
                        earned: 0,
                        seconds: 40 * 3600,
                    },
                ],
                stoppedAt: null,
            };
            await open();
            expect(text()).toContain('Away from the game it stops 16h after you leave.');
            queue.capHours = null;
        });

        test('the queue already short of gold is said even when this batch needs none', async () => {
            loop.result = withHrids();
            plan.state = character({ coins: 1_000_000 });
            queue.actions = [
                row('/actions/foraging/star_fruit', null, { maxCount: 1600, ordinal: 1 }),
                row('/actions/alchemy/decompose', '/items/star_fruit', { maxCount: 1600, ordinal: 2 }),
                row('/actions/alchemy/coinify', '/items/foraging_essence', { maxCount: 480, ordinal: 3 }),
            ];
            coinWalk.walked = { stages: [{ label: 'Decompose: Star Fruit', coinDelta: -4_000_000 }], stoppedAt: null };
            await open();

            expect(text()).toContain('The queue already needs 4.0M at its lowest point');
            expect(text()).toContain('short by 3.0M');
            // nothing of this batch to size down
            expect(buttonNamed('Largest I can run')).toBeUndefined();
        });

        test('behind a row that never ends there is no false gold alarm, only the reason it will not run', async () => {
            loop.result = withHrids();
            plan.state = character({ coins: 1000 });
            queue.actions = [row('/actions/foraging/star_fruit', null, { hasMaxCount: false, maxCount: 0 })];
            coinWalk.walked = { stages: [], stoppedAt: 'Star Fruit' };
            await open();

            expect(text()).not.toContain('short by');
            expect(buttonNamed('Largest I can run')).toBeUndefined();
            expect(text()).toContain('which repeats forever, until you stop it');
        });

        test('Largest refuses when the queue cannot be read, as the bell budget does', async () => {
            loop.result = withHrids();
            plan.state = character({ coins: 300_000 });
            coinWalk.walked = null;
            await open();
            // the line offers the way out; the press refuses with the reason
            buttonNamed('Largest I can run').click();
            expect(ironCowFarmPanel.statusEl.textContent).toContain('the queue could not be read in full');
            expect(ironCowFarmPanel.batchHours).toBe(16);
        });

        test('Max with the purse under one fee says gold is the limit', async () => {
            loop.result = withHrids();
            plan.state = character({ coins: 3_000_100, starfruitHeld: 40_000, holdingsCredited: true });
            coinWalk.walked = { stages: [], stoppedAt: null };
            await open();
            buttonNamed('Max').click();
            buttonNamed('Largest I can run').click();
            expect(ironCowFarmPanel.statusEl.textContent).toBe(
                'The gold on hand does not cover even one decompose fee. 3.0M is kept back.'
            );
        });

        test('the wording matches the sizing: a fill batch names the fruit held plus forage, and essence is counted into coinify', async () => {
            plan.state = character({ starfruitHeld: 300, essenceHeld: 500, holdingsCredited: true });
            loop.result = withHrids();
            await open();

            // (the row's explanation is its tooltip)
            const html = ironCowFarmPanel.panel.innerHTML;
            expect(html).toContain('the 300 you hold plus what the forage leg yields');
            expect(text()).toContain('counted into the coinify leg');
            expect(text()).not.toContain('coinified first');
            // the press count is the walk button's alone: the summary no longer quotes a different one
            expect(ironCowFarmPanel.queueRefs.summary.textContent).not.toMatch(/press/);
            expect(buttonNamed('Walk it').textContent).toMatch(/\d presses?/);
        });

        test('Max says its alchemy legs go in as Repeat ∞ and the walk button says to leave the count', async () => {
            plan.state = character({ starfruitHeld: 1000, holdingsCredited: true });
            loop.result = withHrids();
            await open();
            buttonNamed('Max').click();

            expect(text()).toContain('Decompose and coinify go in as Repeat ∞.');
            expect(buttonNamed('Walk it').textContent).toBe('Walk it — 2 presses (Repeat ∞ rows: leave the count)');
            buttonNamed('Walk it').click();
            expect(walk.started[0]).toMatchObject({
                forageActions: 0,
                decomposeActions: 1000,
                max: expect.any(Object),
            });
        });
    });

    describe('Max', () => {
        const withHrids = () =>
            costedLoop({
                items: {
                    starfruitName: 'Star Fruit',
                    essenceName: 'Foraging Essence',
                    essencePerDecompose: 5,
                    forageActionHrid: '/actions/foraging/star_fruit',
                    starfruitHrid: '/items/star_fruit',
                    essenceHrid: '/items/foraging_essence',
                },
            });
        const buttonNamed = (label) =>
            [...ironCowFarmPanel.panel.querySelectorAll('button')].find((element) =>
                element.textContent.startsWith(label)
            );

        test('uses all the fruit held with no foraging and fills the hours and bells boxes', async () => {
            plan.state = character({ starfruitHeld: 1000, essenceHeld: 25, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            buttonNamed('Max').click();

            const hoursNow = 1000 / 180 + 302 / 180;
            expect(boxes()[0].value).toBe(String(Math.round(hoursNow * 10) / 10));
            expect(Number(boxes()[1].value)).toBe(Math.round(((302 * 15_000 * 0.7 - 1000 * 375) / 950_000) * 1) || 0);
            expect(text()).toContain('Max: all 1,000 Star Fruit');
            expect(text()).not.toContain(FAILED);
            buttonNamed('Walk it').click();
            expect(walk.started[0]).toMatchObject({ forageActions: 0, decomposeActions: 1000, coinifyActions: 302 });
        });

        test('reads the inventory as it is when pressed, not as the card was drawn', async () => {
            plan.state = character({ starfruitHeld: 1000, essenceHeld: 0, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            plan.state = character({ starfruitHeld: 400, essenceHeld: 0, holdingsCredited: true });
            buttonNamed('Max').click();
            expect(text()).toContain('all 400 Star Fruit');

            // and again at Walk: fruit spent in between must not be walked
            plan.state = character({ starfruitHeld: 250, essenceHeld: 0, holdingsCredited: true });
            buttonNamed('Walk it').click();
            expect(walk.started[0]).toMatchObject({ forageActions: 0, decomposeActions: 250 });
        });

        test('with no fruit the button is disabled and the reason is in view', async () => {
            plan.state = character({ starfruitHeld: 0, essenceHeld: 500, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            expect(buttonNamed('Max').disabled).toBe(true);
            expect(text()).toContain('You hold no Star Fruit to use.');
        });

        test('fruit gone by the time of the press says so and keeps the duration path', async () => {
            plan.state = character({ starfruitHeld: 100, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();

            plan.state = character({ starfruitHeld: 0, holdingsCredited: true });
            buttonNamed('Max').click();
            expect(ironCowFarmPanel.queueMax).toBe(false);
            expect(text()).toContain('You hold no Star Fruit to use.');
            expect(text()).not.toContain(FAILED);
        });

        test('fruit gone before Walk stops the walk rather than walking stale counts', async () => {
            plan.state = character({ starfruitHeld: 100, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            plan.state = character({ starfruitHeld: 0, holdingsCredited: true });
            buttonNamed('Walk it').click();
            expect(walk.started).toHaveLength(0);
        });

        test('editing the duration or the bells leaves Max', async () => {
            plan.state = character({ starfruitHeld: 1000, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();
            expect(ironCowFarmPanel.queueMax).toBe(true);

            buttonNamed('1 week').click();
            expect(ironCowFarmPanel.queueMax).toBe(false);
            buttonNamed('Max').click();
            boxes()[1].value = '5';
            boxes()[1].dispatchEvent(new Event('input', { bubbles: true }));
            expect(ironCowFarmPanel.queueMax).toBe(false);
        });

        test('a pile bigger than one action can hold becomes several presses', async () => {
            plan.state = character({ starfruitHeld: 250_000, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            // Max queues Repeat ∞ rows: one for the decompose and one for the coinify, however big the pile
            expect(buttonNamed('Walk it').textContent).toContain('2 presses');
            expect(buttonNamed('Walk it').textContent).toContain('Repeat ∞ rows');
        });

        test('plain Max (nothing capped, nothing kept for another plan) queues Repeat ∞ rows', async () => {
            plan.state = character({ starfruitHeld: 1000, essenceHeld: 50, holdingsCredited: true });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            expect(text()).toContain('Decompose and coinify go in as Repeat ∞.');
            expect(buttonNamed('Walk it').textContent).toContain('Repeat ∞ rows: leave the count');
            buttonNamed('Walk it').click();
            expect(walk.started[0].max.unlimited).toEqual({ decompose: true, coinify: true });
        });

        test('Max capped by Largest I can run is counted rows, so the count enforces the cap', async () => {
            plan.state = character({ coins: 3_000_000 + 3750 * 1200, starfruitHeld: 5000, holdingsCredited: true });
            loop.result = { ...withHrids(), goldOutPerFruit: 3750 };
            coinWalk.walked = { stages: [], stoppedAt: null };
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();
            buttonNamed('Largest I can run').click();

            expect(text()).toContain('Decompose goes in as a counted row');
            expect(text()).not.toContain('go in as Repeat ∞');
            buttonNamed('Walk it').click();
            expect(walk.started[0].max.unlimited).toEqual({ decompose: false, coinify: true });
            expect(walk.started[0].decomposeActions).toBe(1200);
        });

        test('Max with fruit kept for another plan counts the decompose row, and never lets ∞ eat the claim', async () => {
            plan.state = character({
                starfruitHeld: 4000,
                starfruitOwned: 5000,
                essenceHeld: 0,
                holdingsCredited: true,
            });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            expect(text()).toContain('Decompose goes in as a counted row');
            expect(text()).toContain('kept for another plan');
            buttonNamed('Walk it').click();
            expect(walk.started[0].max.unlimited).toEqual({ decompose: false, coinify: true });
            expect(walk.started[0].decomposeActions).toBe(4000);
        });

        test('Max behind a queued forage counts the decompose row: ∞ would spend the foraged fruit too', async () => {
            plan.state = character({ starfruitHeld: 1000, holdingsCredited: true });
            loop.result = withHrids();
            queue.actions = [
                {
                    actionHrid: '/actions/foraging/star_fruit',
                    hasMaxCount: true,
                    maxCount: 200,
                    currentCount: 0,
                    isDone: false,
                    ordinal: 1,
                },
            ];
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            // 1,000 held are what Max counts; the 200 foraged ahead would cost 200 more fees under ∞
            expect(text()).toContain('the queue ahead brings more fruit');
            buttonNamed('Walk it').click();
            expect(walk.started[0].max.unlimited).toEqual({ decompose: false, coinify: true });
            expect(walk.started[0].decomposeActions).toBe(1000);
        });

        test('Max with essence kept for another plan counts the coinify row', async () => {
            plan.state = character({
                starfruitHeld: 1000,
                essenceHeld: 100,
                essenceOwned: 300,
                holdingsCredited: true,
            });
            loop.result = withHrids();
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            expect(text()).toContain('coinify as a counted row');
            buttonNamed('Walk it').click();
            expect(walk.started[0].max.unlimited).toEqual({ decompose: true, coinify: false });
        });

        test('without a cowbell price the bell box stays blank and Max still works', async () => {
            plan.state = character({ starfruitHeld: 600, holdingsCredited: true });
            loop.result = { ...withHrids(), bellPrice: null, bellPricing: { price: null }, bells: null };
            loop.pricing = { price: null };
            ironCowFarmPanel.show();
            await ironCowFarmPanel.refresh();
            buttonNamed('Max').click();

            expect(boxes()[1].value).toBe('');
            expect(text()).toContain('Max: all 600');
        });
    });

    test('an uncosted loop offers no counts to type in', async () => {
        ironCowFarmPanel.show();
        await ironCowFarmPanel.load();

        expect(text()).toContain('Cost the loop to size a batch');
        expect(text()).not.toContain(FAILED);
    });
});

describe('queued action item labels', () => {
    test('uses the selected item from a compact hash without confusing similar items', () => {
        queue.details['/actions/alchemy/decompose'] = { name: 'Decompose' };
        queue.details['/items/enchanted_cloak'] = { name: 'Enchanted Cloak' };
        queue.details['/items/enchanted_cloak_refined'] = { name: 'Refined Enchanted Cloak' };
        expect(
            ironCowFarmPanel._actionLabel({
                actionHrid: '/actions/alchemy/decompose',
                primaryItemHash: '/item_locations/inventory::/items/enchanted_cloak_refined::5',
            })
        ).toBe('Decompose: Refined Enchanted Cloak');
        expect(ironCowFarmPanel._actionLabel({ actionHrid: '/actions/alchemy/decompose' })).toBe('Decompose');
        expect(ironCowFarmPanel._actionLabel({ actionHrid: '/actions/missing' })).toBeNull();
    });
});

describe('the leg tooltips after the holdings credit', () => {
    const tooltip = (name) =>
        [...ironCowFarmPanel.panel.querySelectorAll('div[title]')].find((row) => row.firstChild?.textContent === name)
            .title;

    /** A bell target, so the batch comes from balanceBatch + applyHoldings. 10 bells here is 3,423 fruit */
    const bellTarget = async (held) => {
        plan.state = character({ holdingsCredited: true, ...held });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();
        ironCowFarmPanel._setBatchBells(10);
    };

    test('held fruit is named beside what the forage leg yields', async () => {
        await bellTarget({ starfruitHeld: 1000 });

        expect(tooltip('Decompose')).toBe(
            'Sized to the 3,423 Star Fruit: the 1,000 you hold plus what the forage leg yields.'
        );
    });

    test('held essence shrinks the fruit quoted and is named in the essence', async () => {
        // 3,000 essence saves 1,000 of the 3,423 decomposes, and their foraging
        await bellTarget({ essenceHeld: 3000 });

        expect(tooltip('Decompose')).toBe('Sized to the 2,423 Star Fruit the forage leg yields.');
        expect(tooltip('Coinify')).toBe(
            'Sized to the 10,269 Foraging Essence: the 3,000 you hold plus what the decompose leg yields, 10 to an action.'
        );
    });

    test('essence covering the whole plan quotes only what coinify takes of it', async () => {
        await bellTarget({ essenceHeld: 50_000 });

        expect(tooltip('Decompose')).toBe('No decompose in this plan.');
        expect(tooltip('Coinify')).toBe('Uses 10,260 of the Foraging Essence you hold, 10 to an action.');
    });

    test('fruit covering every decompose is used from the bag, not said to be foraged', async () => {
        await bellTarget({ starfruitHeld: 90_000 });

        expect(tooltip('Decompose')).toBe('Uses 3,423 of the Star Fruit you hold.');
    });

    test('held fruit that fills more than the duration quotes only what the decompose takes', async () => {
        plan.state = character({ holdingsCredited: true, starfruitHeld: 1_000_000 });
        ironCowFarmPanel.show();
        await ironCowFarmPanel.refresh();

        // 16h holds 2,215 decomposes and their coinifies; the rest of the fruit stays in the bag
        expect(tooltip('Decompose')).toMatch(/^Uses 2,\d{3} of the Star Fruit you hold\.$/);
    });
});
