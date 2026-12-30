/**
 * @vitest-environment happy-dom
 *
 * The tile costs the watched list a target per task, and the gear of each skill is resolved once per pass. Neither
 * may change a figure, so each is compared with the one-go, resolve-every-ask way on the same inputs. The planner,
 * upgrade advisor, loadout store and action context are real; the game, its prices and the list are made up.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: null,
    items: [],
    equipment: new Map(),
    actions: [],
    prices: {},
    who: 'c1',
    share: true,
    listeners: {},
    priceListeners: [],
    rows: new Map(),
    bridge: {},
}));

vi.mock('../../core/data-manager.js', () => {
    const fixed = {
        get characterItems() {
            return game.items;
        },
        getInventory: () => game.items.slice(),
        getEquipment: () => game.equipment,
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid],
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid],
        getCurrentActions: () => game.actions,
        getSkills: () => SKILLS.map((s) => ({ skillHrid: `/skills/${s}`, level: 90 })),
        getActionDrinkSlots: () => [{ itemHrid: TEA }],
        getHouseRooms: () => new Map(),
        getLearnedAbilities: () => [],
        getSlottedTalismans: () => [],
        getCharacterTalismans: () => [],
        getCurrentCharacterId: () => game.who,
        getCurrentCharacterGameMode: () => 'standard',
        on: (event, handler) => (game.listeners[event] ||= []).push(handler),
        off: () => {},
    };
    const rest = (name) => {
        if (name.startsWith('is')) return () => false;
        if (name.startsWith('get')) return () => (/Buffs$/.test(name) ? [] : 0);
        return undefined;
    };
    return { default: new Proxy(fixed, { get: (t, p) => (p in t ? Reflect.get(t, p) : rest(String(p))) }) };
});
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) => key === 'loadoutSnapshot',
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? 'hybrid' : fallback),
        isFeatureEnabled: () => false,
        onSettingChange: () => {},
        offSettingChange: () => {},
        onAnySettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        db: {},
        ready: Promise.resolve(true),
        getJSON: async () => null,
        setJSON: async () => {},
        get: async (_k, _s, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        delete: async () => {},
        onBeforeTeardown: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { on: (listener) => game.priceListeners.push(listener), off: () => {}, getDataAge: () => 0 },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => game.prices[hrid] ?? null,
    getItemPrices: (hrid, level = 0) =>
        game.prices[hrid] ? { ask: game.prices[hrid] * (1 + level), bid: game.prices[hrid] * (1 + level) * 0.9 } : null,
    isPriceEstimated: () => false,
    getItemPriceInfo: (hrid) => (game.prices[hrid] ? { price: game.prices[hrid], source: 'market' } : null),
    getPricingMode: () => 'ask',
    getPricingSettings: () => ({}),
}));
vi.mock('../../utils/overlay-rows.js', async (importOriginal) => ({
    ...(await importOriginal()),
    registerRow: (row) => game.rows.set(row.key, row),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    craftingPlanCalculator: () => game.bridge.planner,
    enhancementCalculator: () => game.bridge.enhancer,
    upgradeAdvisorModule: () => game.bridge.advisor,
}));
// `share: false` is the way it was: every ask resolves the gear again
vi.mock('../../utils/action-context.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, withSharedActionContexts: (fn) => (game.share ? actual.withSharedActionContexts(fn) : fn()) };
});

const SKILLS = ['cheesesmithing', 'crafting'];
const SLOTS = ['head', 'body', 'legs', 'feet'];
const TEA = '/items/artisan_tea';
const BAG = '/item_locations/inventory';

game.bridge.planner = await import('../crafting-plan/crafting-plan-calculator.js');
game.bridge.enhancer = await import('../../utils/enhancement-calculator.js');
game.bridge.advisor = await import('../combat-sim/upgrade-advisor.js');
const loadoutStore = (await import('../combat/loadout-snapshot.js')).default;
const savings = await import('./equipment-savings-row.js');
const tile = game.rows.get('equipmentWatch');

/** Two levels of one item, a retaining (refined) piece, an unpriced one, a held one and a plain +0 */
const WATCHED = [
    ['cheesesmithing_24', 12],
    ['cheesesmithing_24', 5],
    ['cheesesmithing_18', 10],
    ['crafting_24', 8],
    ['crafting_15', 0],
    ['crafting_21', 9],
    ['cheesesmithing_3', 1],
    ['cheesesmithing_27', 7],
];

function build() {
    const items = {
        '/items/coin': { name: 'Coin' },
        '/items/milk': { name: 'Milk', isTradable: true },
        '/items/philosophers_mirror': { name: 'Mirror', isTradable: true },
        [TEA]: {
            name: 'Artisan Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1, ratioBoost: 0 }] },
        },
    };
    const actions = {};
    game.prices = { '/items/milk': 10, '/items/philosophers_mirror': 500000 };
    for (const skill of SKILLS) {
        for (let i = 0; i < 30; i++) {
            const hrid = `/items/${skill}_${i}`;
            const gear = i % 3 === 0;
            items[hrid] = {
                name: `${skill} ${i}`,
                isTradable: true,
                itemLevel: 1 + i,
                ...(gear
                    ? {
                          equipmentDetail: {
                              type: `/equipment_types/${SLOTS[i % SLOTS.length]}`,
                              noncombatStats: { [`${skill}Efficiency`]: 0.05 },
                          },
                          enhancementCosts: [{ itemHrid: '/items/milk', count: 4 }],
                          protectionItemHrids: ['/items/milk'],
                      }
                    : {}),
            };
            // One target nobody sells
            if (i !== 27) game.prices[hrid] = 100 + i * 37;
            actions[`/actions/${skill}/${i}`] = {
                type: `/action_types/${skill}`,
                baseTimeCost: 10e9,
                levelRequirement: { skillHrid: `/skills/${skill}`, level: 1 },
                inputItems: [
                    { itemHrid: '/items/milk', count: 30 },
                    ...(i >= 3 ? [{ itemHrid: `/items/${skill}_${i - 3}`, count: 2 }] : []),
                ],
                ...(gear && i >= 12 ? { upgradeItemHrid: `/items/${skill}_${i - 12}` } : {}),
                ...(i === 24 ? { retainAllEnhancement: true } : {}),
                outputItems: [{ itemHrid: hrid, count: 1 }],
            };
        }
    }
    game.data = {
        itemDetailMap: items,
        actionDetailMap: actions,
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, i) => i),
        enhancementLevelSuccessRateTable: Array.from({ length: 21 }, () => 40),
        levelExperienceTable: [0, 1, 2],
        houseRoomDetailMap: {},
        abilityDetailMap: {},
        shopItemDetailMap: {},
    };
    game.items = [
        { itemHrid: '/items/coin', count: 5000, itemLocationHrid: BAG },
        { itemHrid: TEA, count: 3, itemLocationHrid: BAG },
        // Copies to start from: a stack of three and a higher single
        { itemHrid: '/items/cheesesmithing_24', count: 3, enhancementLevel: 2, itemLocationHrid: BAG },
        { itemHrid: '/items/cheesesmithing_12', count: 1, enhancementLevel: 9, itemLocationHrid: BAG },
        { itemHrid: '/items/cheesesmithing_3', count: 1, enhancementLevel: 3, itemLocationHrid: BAG },
    ];
    game.equipment = new Map([
        [
            '/item_locations/head',
            { itemHrid: '/items/crafting_0', enhancementLevel: 4, itemLocationHrid: '/item_locations/head' },
        ],
    ]);
    game.actions = [];
    loadoutStore.snapshots = {};
    SKILLS.forEach((skill, i) => {
        loadoutStore.snapshots[i + 1] = {
            name: skill,
            actionTypeHrid: `/action_types/${skill}`,
            isDefault: true,
            drinks: [{ itemHrid: TEA }],
            equipment: [
                { itemHrid: `/items/${skill}_0`, enhancementLevel: 2, itemLocationHrid: '/item_locations/head' },
            ],
        };
    });
}

const emit = (event) => (game.listeners[event] || []).forEach((handler) => handler({}));
/** A price moves, and the feed says so */
const reprice = (factor) => {
    for (const hrid of Object.keys(game.prices)) game.prices[hrid] *= factor;
    game.priceListeners.forEach((listener) => listener());
};
const shown = (container) => `${container.textContent} :: ${container.title}`;
const draw = (container = document.createElement('div')) => {
    tile.render(container);
    return container;
};
/** What a tile with nothing kept draws now: another character has no plan to reuse */
const fresh = () => {
    const who = game.who;
    game.who = 'reference';
    const text = shown(draw());
    game.who = who;
    return text;
};
/** A step of a run costs this long on the run's clock */
const stepTakes = (ms) => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += ms));
};
/** Run the waiting run to its end; returns how many tasks it took */
const finish = () => {
    let tasks = 0;
    while (vi.getTimerCount() && tasks < 100) {
        vi.advanceTimersToNextTimer();
        tasks++;
    }
    return tasks;
};

beforeEach(async () => {
    game.who = 'c1';
    game.share = true;
    build();
    savings.resetEquipmentSavings();
    emit('character_initialized');
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The saved list outlives a reset, so what an earlier test added is taken off
    for (const { itemHrid, enhancementLevel } of savings.savingsTargets()) {
        savings.unwatchTarget(itemHrid, enhancementLevel);
    }
    for (const [name, level] of WATCHED) savings.watchTarget(`/items/${name}`, level);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    // Every step is slow enough to fill a task, so a run can be stopped between any two
    stepTakes(10);
});

afterEach(() => {
    savings.resetEquipmentSavings();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('one gear resolve per skill per pass', () => {
    const both = () => {
        game.share = false;
        const old = savings.everything();
        game.share = true;
        const built = vi.spyOn(loadoutStore, 'equipmentMapOf');
        const now = savings.everything();
        expect(now).toEqual(old);
        expect(built.mock.calls.length).toBeLessThanOrEqual(SKILLS.length + 1);
        built.mockRestore();
        return now;
    };

    test('costs every target as before, with loadouts, without, mid-action and after a gear change', () => {
        const plan = both();
        expect(plan.targets).toHaveLength(WATCHED.length);
        expect(plan.targets.some((target) => target.cost > 0)).toBe(true);

        game.items.push({ itemHrid: TEA, count: 0, itemLocationHrid: BAG });
        game.items = game.items.filter((item) => item.itemHrid !== TEA);
        expect(both().cost).not.toBe(plan.cost);

        game.actions = [{ actionHrid: '/actions/crafting/1', ordinal: 0, characterLoadoutID: 2 }];
        both();
        loadoutStore.snapshots = {};
        both();
    });
});

describe('the tile', () => {
    test('keeps the last figures while it costs the new ones a target per task, then draws what one pass gives', () => {
        const container = draw();
        const before = shown(container);
        expect(vi.getTimerCount()).toBe(0);

        reprice(3);
        const old = tile.version();
        draw(container);
        expect(shown(container)).toBe(before);
        // Anyone else who asks gets today's answer at once
        const now = savings.everything();

        // The income, one per target, the totals
        expect(finish()).toBe(WATCHED.length + 2);
        const after = shown(container);
        expect(after).not.toBe(before);
        expect(after).toBe(fresh());
        expect(savings.everything()).toEqual(now);
        expect(tile.version()).toBe(old);
        draw(container);
        expect(shown(container)).toBe(after);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a move during a run throws its work away rather than mixing the two', () => {
        const container = draw();
        reprice(3);
        draw(container);
        vi.advanceTimersToNextTimer();
        vi.advanceTimersToNextTimer();
        vi.advanceTimersToNextTimer();
        game.items[0].count = 9_000_000;
        reprice(2);
        const drawn = shown(container);
        vi.advanceTimersToNextTimer();
        expect(shown(container)).toBe(drawn);
        finish();
        expect(shown(container)).toBe(fresh());
    });

    test('events faster than a run can finish end in one go', () => {
        const container = draw();
        reprice(3);
        draw(container);
        let tasks = 0;
        while (vi.getTimerCount() && tasks < 50) {
            emit('action_completed');
            vi.advanceTimersToNextTimer();
            tasks++;
        }
        expect(tasks).toBeLessThan(10);
        expect(shown(container)).toBe(fresh());
    });

    test('a long list finishes in steps while events keep arriving', () => {
        for (let i = 0; i < 12; i++) savings.watchTarget(`/items/${SKILLS[i % 2]}_${i * 2 + 3}`, 2);
        for (const [name, level] of WATCHED) savings.unwatchTarget(`/items/${name}`, level);
        const advisor = game.bridge.advisor;
        let costed = 0;
        game.bridge.advisor = {
            ...advisor,
            lowerStartRoutes: (...args) => {
                costed++;
                return advisor.lowerStartRoutes(...args);
            },
        };
        try {
            const container = draw();
            expect(costed).toBe(12);
            stepTakes(3);
            let version = tile.version();
            let mostAtOnce = 0;
            let redrawn = 0;
            let text = shown(container);
            const count = (work) => {
                const before = costed;
                work();
                mostAtOnce = Math.max(mostAtOnce, costed - before);
            };
            const start = Date.now();
            let event = start;
            let tick = start;
            reprice(1.01);
            // A busy page: 30 ms between tasks, an event every 200 ms, the overlay's tick every second
            while (Date.now() - start < 10_000) {
                vi.setSystemTime(Date.now() + 30);
                if (Date.now() - event >= 200) {
                    event = Date.now();
                    emit('action_completed');
                    reprice(1.01);
                }
                if (Date.now() - tick >= 1000) {
                    tick = Date.now();
                    const next = tile.version();
                    if (next !== version) count(() => draw(container));
                    version = next;
                }
                if (vi.getTimerCount()) count(() => vi.advanceTimersToNextTimer());
                if (shown(container) !== text) redrawn++;
                text = shown(container);
            }
            expect(mostAtOnce).toBeLessThanOrEqual(4);
            expect(redrawn).toBeGreaterThanOrEqual(8);
        } finally {
            game.bridge.advisor = advisor;
        }
    });

    test('a tile nothing has drawn costs at once, one drawn all along steps', () => {
        const container = draw();
        vi.setSystemTime(Date.now() + 3_600_000);
        reprice(3);
        draw(container);
        expect(vi.getTimerCount()).toBe(0);
        expect(shown(container)).toBe(fresh());

        // The overlay asks the version every second and draws only when it moves
        let version = tile.version();
        for (let second = 0; second < 3600; second++) {
            vi.advanceTimersByTime(1000);
            const next = tile.version();
            if (next !== version) draw(container);
            version = next;
        }
        finish();
        draw(container);
        const before = shown(container);
        // Unchanged for the last half minute, so only `version()` has looked at it
        vi.setSystemTime(Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
        draw(container);
        finish();
        for (let second = 0; second < 30; second++) {
            vi.advanceTimersByTime(1000);
            tile.version();
        }
        reprice(3);
        draw(container);
        expect(shown(container)).toBe(before);
        expect(vi.getTimerCount()).toBe(1);
    });

    test('a run that has fallen behind is not waited for', () => {
        const container = draw();
        const before = shown(container);
        reprice(3);
        draw(container);
        // Timers throttled: the clock moves and no task runs
        vi.setSystemTime(Date.now() + 3000);
        draw(container);
        expect(shown(container)).not.toBe(before);
        expect(shown(container)).toBe(fresh());
        expect(vi.getTimerCount()).toBe(0);
    });

    test('an edit to the list is drawn at once', () => {
        const container = draw();
        savings.unwatchTarget('/items/cheesesmithing_24', 5);
        draw(container);
        expect(container.title).toContain(`${WATCHED.length - 1} pieces`);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('another character is never shown the last one’s figures', () => {
        draw();
        reprice(3);
        game.who = 'c2';
        const text = shown(draw());
        expect(vi.getTimerCount()).toBe(0);
        expect(text).toBe(fresh());
    });

    test.each([
        ['a character switch', () => emit('character_switched')],
        ['a disable', () => savings.default.cleanup()],
    ])('%s stops the run and forgets the plan', (_name, end) => {
        const container = draw();
        const before = shown(container);
        reprice(3);
        draw(container);
        vi.advanceTimersToNextTimer();
        end();
        expect(vi.getTimerCount()).toBe(0);
        expect(shown(container)).toBe(before);
    });

    test('after a disable and re-enable the first draw is costed afresh', () => {
        draw();
        savings.default.cleanup();
        savings.default.initialize();
        for (const [name, level] of WATCHED) savings.watchTarget(`/items/${name}`, level);
        reprice(3);
        const text = shown(draw());
        expect(vi.getTimerCount()).toBe(0);
        expect(text).toBe(fresh());
        savings.default.cleanup();
    });

    test('an emptied list draws blank and leaves no run behind', () => {
        const container = draw();
        reprice(3);
        draw(container);
        for (const [name, level] of WATCHED) savings.unwatchTarget(`/items/${name}`, level);
        draw(container);
        expect(tile.version()).toBe('blank');
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a run that fails moves the version so the next draw meets the error', () => {
        const container = draw();
        reprice(3);
        draw(container);
        const version = tile.version();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const broken = vi.spyOn(game.bridge.enhancer, 'calculateEnhancement', 'get');
        broken.mockImplementation(() => {
            throw new Error('boom');
        });
        finish();
        expect(tile.version()).not.toBe(version);
    });
});
