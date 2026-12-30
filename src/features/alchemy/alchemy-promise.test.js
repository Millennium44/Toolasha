/** @vitest-environment happy-dom */

/**
 * Promised vs. got, end to end: the real trackers record a played-out run, the real calculator makes the forecast at
 * its start, the real viewers work out what it got. Only the game, the order book and the store are stand-ins.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: null,
    inventory: [],
    actions: [],
    drinks: [],
    listings: [],
    mode: 'standard',
    level: 120,
    charId: 'char-1',
    equipment: new Map(),
}));
const book = vi.hoisted(() => ({ prices: {} }));
const settings = vi.hoisted(() => ({ values: {} }));
const stored = vi.hoisted(() => ({}));
const ledger = vi.hoisted(() => ({ ready: true, records: [] }));

vi.mock('../../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        get characterItems() {
            return game.inventory;
        },
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid] || null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: game.level, experience: 0 }],
        getEquipment: () => game.equipment,
        getActionDrinkSlots: () => game.drinks,
        getInventory: () => [...game.inventory, ...game.drinks.map((drink) => ({ ...drink, count: 99 }))],
        getMarketListings: () => game.listings,
        getHouseRooms: () => new Map(),
        getCurrentActions: () => game.actions,
        getCurrentCharacterId: () => game.charId,
        getCurrentCharacterGameMode: () => game.mode,
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        on: () => {},
        off: () => {},
    };
    return { default: new Proxy(impl, { get: (target, key) => (key in target ? target[key] : () => undefined) }) };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const price = book.prices[level ? `${hrid}+${level}` : hrid];
            if (!price) return null;
            return typeof price === 'number' ? { ask: price, bid: price } : price;
        },
        isLoaded: () => true,
        getDataAge: () => 0,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        getCachedValue: () => 40000,
        calculateContainerValue: () => ({ expectedValue: 41000 }),
        containerMissingCounts: new Map(),
    },
}));
vi.mock('./alchemy-session-store.js', async (importOriginal) => ({
    ...(await importOriginal()),
    createAlchemySessionStore: (key) => ({
        load: async () => structuredClone(stored[key] || []),
        save: async (_scope, sessions) => {
            stored[key] = structuredClone(sessions);
        },
        forget: () => {},
    }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    tradeLedgerStore: () => ({
        isInitialized: true,
        isReady: () => ledger.ready,
        getRecords: () => ledger.records,
        hasUnreadRecords: () => false,
    }),
}));

const { PHILOSOPHERS_STONE_ITEMS } = await import('../../__fixtures__/philosophers-stone-items.js');
const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
const { transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { decomposeHistoryTracker } = await import('./decompose-history-tracker.js');
const { coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');
const { alchemyHistoryViewer } = await import('./alchemy-history-viewer.js');
const { sessionSplit, describeSplit, describePace, describeSales, describeTotals } =
    await import('./alchemy-promise-view.js');
const { promisedPerAttempt } = await import('./alchemy-promise-record.js');

const TRACKERS = {
    transmute: transmuteHistoryTracker,
    decompose: decomposeHistoryTracker,
    coinify: coinifyHistoryTracker,
};
const VIEWERS = { transmute: transmuteHistoryViewer, decompose: decomposeHistoryViewer, coinify: coinifyHistoryViewer };

const STAR = '/items/star_fragment';
const MIRROR = '/items/mirror_of_protection';
const SWORD = '/items/cheese_sword';
const MILK = '/items/holy_milk';
const POUCH = '/items/small_pouch';
const GEM = '/items/bulk_gem';
const PRIME = '/items/prime_catalyst';
const COIN = '/items/coin';
const ESSENCE = '/items/enhancing_essence';
const TEA = '/items/catalytic_tea';

const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20e9,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});
const nameOf = (hrid) => game.data.itemDetailMap[hrid]?.name ?? hrid;

beforeEach(() => {
    vi.useRealTimers();
    game.data = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute'].map((type) => [`/actions/alchemy/${type}`, action(type)])
        ),
        itemDetailMap: {
            ...structuredClone(PHILOSOPHERS_STONE_ITEMS),
            [COIN]: { name: 'Coin' },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            ...Object.fromEntries(
                ['small', 'medium', 'large'].map((size) => [
                    `/items/${size}_artisans_crate`,
                    { name: `${size} crate`, isOpenable: true },
                ])
            ),
            '/items/cheese': { name: 'Cheese', itemLevel: 1 },
            [ESSENCE]: { name: 'Enhancing Essence' },
            [PRIME]: { name: 'Prime Catalyst' },
            [TEA]: {
                name: 'Catalytic Tea',
                consumableDetail: {
                    cooldownDuration: 300e9,
                    buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05, flatBoost: 0 }],
                },
            },
            // Essence in the table as well as from the level, and one output listed twice
            [SWORD]: {
                name: 'Cheese Sword',
                itemLevel: 10,
                sellPrice: 50,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    decomposeItems: [
                        { itemHrid: '/items/cheese', count: 6 },
                        { itemHrid: '/items/cheese', count: 1 },
                        { itemHrid: ESSENCE, count: 2 },
                    ],
                },
            },
            [MILK]: {
                name: 'Holy Milk',
                itemLevel: 20,
                sellPrice: 30,
                alchemyDetail: {
                    bulkMultiplier: 10,
                    isCoinifiable: true,
                    decomposeItems: [{ itemHrid: '/items/cheese', count: 2 }],
                },
            },
            '/items/rough_leather': { name: 'Rough Leather', itemLevel: 1 },
            '/items/cotton_fabric': { name: 'Cotton Fabric', itemLevel: 1 },
            // As the game has it: every pouch gives items beside its coins
            [POUCH]: {
                name: 'Small Pouch',
                itemLevel: 1,
                sellPrice: 1000,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    decomposeItems: [
                        { itemHrid: '/items/rough_leather', count: 30 },
                        { itemHrid: '/items/cotton_fabric', count: 30 },
                        { itemHrid: COIN, count: 5000 },
                    ],
                    transmuteSuccessRate: 0,
                    transmuteDropTable: null,
                },
            },
            // Ten in, ten out, and it can hand all ten back
            [GEM]: {
                name: 'Bulk Gem',
                itemLevel: 30,
                sellPrice: 200,
                alchemyDetail: {
                    bulkMultiplier: 10,
                    transmuteSuccessRate: 0.6,
                    transmuteDropTable: [
                        { itemHrid: GEM, dropRate: 0.3, minCount: 1, maxCount: 1 },
                        { itemHrid: '/items/cheese', dropRate: 0.68, minCount: 1, maxCount: 1 },
                        { itemHrid: MIRROR, dropRate: 0.02, minCount: 1, maxCount: 1 },
                    ],
                },
            },
        },
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: {},
    };
    Object.assign(game, { inventory: [], actions: [], drinks: [], listings: [], mode: 'standard', level: 120 });
    Object.assign(game, { equipment: new Map(), charId: 'char-1' });
    book.prices = {
        [STAR]: 5000,
        [MIRROR]: 9_000_000,
        '/items/sunstone': 400_000,
        '/items/pearl': 9000,
        '/items/amber': 12_000,
        '/items/shard_of_protection': 60_000,
        '/items/philosophers_stone': 200_000_000,
        '/items/alchemy_essence': 200,
        [SWORD]: 1700,
        [`${SWORD}+3`]: 4000,
        // Cheap on purpose: the tax floors to 5 of 6 here
        '/items/cheese': 6,
        [ESSENCE]: 300,
        [MILK]: 40,
        [POUCH]: 6000,
        '/items/rough_leather': 100,
        '/items/cotton_fabric': 100,
        [GEM]: 700,
        [PRIME]: 9000,
        [TEA]: 5000,
    };
    settings.values = {};
    for (const key of Object.keys(stored)) delete stored[key];
    ledger.ready = true;
    ledger.records = [];
    for (const tracker of Object.values(TRACKERS)) {
        tracker.activeSession = null;
        tracker.characterId = 'char-1';
    }
});

/** A repeatable source of chance */
function dice(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

const row = (itemHrid, count, enhancementLevel = 0) => ({
    id: `${itemHrid}+${enhancementLevel}`,
    itemLocationHrid: '/item_locations/inventory',
    itemHrid,
    enhancementLevel,
    count,
});

/**
 * Play a run the way the server does: attempts in batches, each message holding the new total of every stack it moved.
 * @returns {Promise<{tracker: Object, batch: Function, session: Function}>}
 */
async function run(kind, input, { level = 0, catalyst = null, catalysts = 1e5, seed = 1, owned = {} } = {}) {
    const tracker = TRACKERS[kind];
    const detail = game.data.itemDetailMap[input].alchemyDetail;
    const roll = dice(seed);
    const stacks = new Map();
    const put = (hrid, lvl, count) => stacks.set(`${hrid}+${lvl}`, row(hrid, count, lvl));
    put(COIN, 0, 1e9);
    put(input, level, 1e6);
    if (catalyst) put(catalyst, 0, catalysts);
    const outputs = [...(detail.decomposeItems || []), ...(detail.transmuteDropTable || [])].map((o) => o.itemHrid);
    for (const hrid of [...outputs, ESSENCE]) {
        if (!stacks.has(`${hrid}+0`)) put(hrid, 0, owned[hrid] || 1);
    }
    game.inventory = [...stacks.values()];

    let count = 0;
    let slot = catalyst;
    // Every item a message moved, at the price of that moment: what the parts are checked against
    const log = [];
    const priceOf = (hrid) => (hrid === COIN ? 1 : book.prices[hrid === input && level ? `${hrid}+${level}` : hrid]);
    const queued = () => ({
        id: 7,
        actionHrid: `/actions/alchemy/${kind}`,
        primaryItemHash: `char-1::/item_locations/inventory::${input}::${level}`,
        secondaryItemHash: slot ? `char-1::/item_locations/inventory::${slot}::0` : '',
        currentCount: count,
        ordinal: 1,
        isDone: false,
    });
    game.actions = [queued()];
    await tracker.handleActionsUpdated();

    const chance = () => {
        const item = game.data.itemDetailMap[input];
        const boost = calculator.catalystSuccessBonus(slot);
        return calculator.baseSuccessRateFor(kind, item) * (1 + boost);
    };
    const batch = async (attempts) => {
        const moved = new Map();
        const move = (hrid, lvl, by) => {
            const key = `${hrid}+${lvl}`;
            const stack = { ...(stacks.get(key) || row(hrid, 0, lvl)) };
            stack.count += by;
            if (hrid !== COIN || by > 0) log.push({ hrid, by, price: priceOf(hrid) });
            stacks.set(key, stack);
            moved.set(key, stack);
        };
        for (let i = 0; i < attempts; i++) {
            count += 1;
            move(input, level, -detail.bulkMultiplier);
            if (roll() >= chance()) continue;
            if (slot && stacks.get(`${slot}+0`).count > 0) move(slot, 0, -1);
            if (kind === 'coinify') {
                move(COIN, 0, game.data.itemDetailMap[input].sellPrice * detail.bulkMultiplier * 5);
            } else if (kind === 'decompose') {
                for (const entry of detail.decomposeItems) move(entry.itemHrid, 0, entry.count * detail.bulkMultiplier);
                const itemLevel = game.data.itemDetailMap[input].itemLevel;
                if (level > 0) move(ESSENCE, 0, Math.round(2 * (0.5 + 0.1 * 1.05 ** itemLevel) * 2 ** level));
            } else {
                let pick = roll();
                const drop = detail.transmuteDropTable.find((entry) => (pick -= entry.dropRate) < 0);
                if (drop) move(drop.itemHrid, 0, drop.minCount * detail.bulkMultiplier);
            }
        }
        game.inventory = [...stacks.values()];
        if (game.actions.length > 0) game.actions = [queued()];
        await tracker.recordCompletion({ endCharacterAction: queued(), endCharacterItems: [...moved.values()] });
    };
    return {
        tracker,
        log,
        batch,
        session: () => tracker.activeSession,
        quoted: () => {
            const choice = !catalyst ? 'none' : catalyst === PRIME ? 'prime' : 'typeSpecific';
            if (kind === 'transmute') return calculator.calculateTransmuteProfit(input, false, null, choice);
            const method = kind === 'coinify' ? 'calculateCoinifyProfit' : 'calculateDecomposeProfit';
            return calculator[method](input, level, false, null, null, choice);
        },
        setCatalyst: (hrid) => {
            slot = hrid;
        },
    };
}

const detailOf = (kind, session) => VIEWERS[kind].computeSessionProfit(session);
const splitOf = (kind, session) => sessionSplit(session, detailOf(kind, session));

/** The parts against the two ends, and nothing left that no rule explains */
function expectAddsUp(split) {
    const scale = Math.max(1, Math.abs(split.promised), Math.abs(split.got));
    expect(Math.abs(split.promised + split.luck + split.prices + split.other - split.got) / scale).toBeLessThan(1e-9);
    expect(Math.abs(split.unmatched) / scale).toBeLessThan(1e-9);
}

/**
 * Luck and Prices worked out from what was moved and the order book alone, with none of the code under test.
 * @returns {{luck: number, prices: number}}
 */
function independentParts(log, input, start, promised, coinFee) {
    let atStart = -coinFee;
    let prices = 0;
    for (const { hrid, by, price } of log) {
        const first = hrid === COIN ? 1 : start(hrid);
        // Input and catalyst are bought, tax free; a coin is a coin; everything else is sold, taxed per item
        const bought = hrid === input || hrid === PRIME || hrid.startsWith('/items/catalyst_');
        const net = bought || hrid === COIN ? first : Math.floor(first * 0.96);
        atStart += by * net;
        prices += by * (price - first) * (bought || hrid === COIN ? 1 : 0.96);
    }
    return { luck: atStart - promised, prices };
}

const SETUPS = [
    ['a fragment that can hand itself back', 'transmute', STAR, {}],
    ['a drop of many items', 'transmute', MIRROR, {}],
    ['ten at a time, handing ten back, with a prime catalyst', 'transmute', GEM, { catalyst: PRIME }],
    ['an enhanced item with essence twice over', 'decompose', SWORD, { level: 3 }],
    ['ten at a time into one output', 'decompose', MILK, { catalyst: '/items/catalyst_of_decomposition' }],
    ['a pouch of coins and items', 'decompose', POUCH, {}],
    ['a coinify with a prime catalyst', 'coinify', MILK, { catalyst: PRIME }],
    ['an enhanced coinify', 'coinify', SWORD, { level: 3 }],
];

describe.each(SETUPS)('%s', (_name, kind, input, options) => {
    beforeEach(() => {
        book.prices['/items/catalyst_of_decomposition'] = 1500;
    });

    test('the forecast is the calculator’s own profit per attempt for the running catalyst', async () => {
        const played = await run(kind, input, options);
        const quoted = played.quoted();
        const { promise } = played.session();
        expect(promise.none).toBeUndefined();
        expect(promisedPerAttempt(promise)).toBeCloseTo(quoted.netProfitPerAttempt, 6);
        expect(promise.panelPerHour).toBeCloseTo(quoted.profitPerHour, 4);
        expect(promise.attemptsPerHour).toBeCloseTo(quoted.actionsPerHour, 6);
    });

    test('with prices that never move, the whole gap is luck', async () => {
        const played = await run(kind, input, { ...options, seed: 11 });
        for (let i = 0; i < 12; i++) await played.batch(9);
        const split = splitOf(kind, played.session());
        expect(split.state).toBe('split');
        expectAddsUp(split);
        const scale = Math.max(1, Math.abs(split.promised));
        expect(Math.abs(split.prices) / scale).toBeLessThan(1e-9);
        expect(Math.abs(split.other) / scale).toBeLessThan(1e-9);
        expect(split.reasons).toEqual([]);
        expect(split.luck).not.toBe(0);
    });

    test('random runs under moving prices add up, and what no rule explains is nothing', async () => {
        const drift = dice(99);
        for (let seed = 1; seed <= 12; seed++) {
            TRACKERS[kind].activeSession = null;
            const before = { ...book.prices };
            const played = await run(kind, input, { ...options, seed: seed * 7919 });
            let start;
            let netProfitPerAttempt;
            const batches = 1 + Math.floor(drift() * 8);
            for (let i = 0; i < batches; i++) {
                for (const hrid of Object.keys(book.prices)) {
                    book.prices[hrid] = Math.max(1, Math.round(before[hrid] * (0.6 + drift() * 0.8)));
                }
                // The first message renews the forecast, so the run starts at the prices it finds
                if (i === 0) {
                    start = { ...book.prices };
                    ({ netProfitPerAttempt } = played.quoted());
                }
                await played.batch(1 + Math.floor(drift() * 20));
            }
            const split = splitOf(kind, played.session());
            expect(split.state).toBe('split');
            expectAddsUp(split);
            const session = played.session();
            const parts = independentParts(
                played.log,
                input,
                (hrid) => start[hrid === input && options.level ? `${hrid}+${options.level}` : hrid],
                session.totalAttempts * netProfitPerAttempt,
                session.totalAttempts * session.promise.coinFee
            );
            const scale = Math.max(1, Math.abs(split.promised), Math.abs(split.got));
            expect(split.promised).toBeCloseTo(session.totalAttempts * netProfitPerAttempt, 2);
            expect(Math.abs(split.luck - parts.luck) / scale).toBeLessThan(1e-9);
            expect(Math.abs(split.prices - parts.prices) / scale).toBeLessThan(1e-9);
            // What is left is the tax rounding: at most one coin an item
            const sold = Object.values(session.results || {}).reduce((sum, result) => sum + result.count, 0);
            expect(Math.abs(split.other)).toBeLessThanOrEqual(sold + 1);
            book.prices = before;
        }
    });
});

test('an input price that moved is Prices, not luck', async () => {
    const played = await run('decompose', MILK);
    await played.batch(1);
    book.prices[MILK] = 50;
    await played.batch(40);
    const split = splitOf('decompose', played.session());
    // 10 coins more for each of the 400 bottles
    expect(split.prices).toBeCloseTo(-4000, 6);
    expectAddsUp(split);
});

test('a pouch’s coins are recorded with its items, so it is split like any other', async () => {
    // 100 attempts, 56 of them successes where 60 are expected
    const wins = (seed) => {
        const roll = dice(seed);
        return Array.from({ length: 100 }, () => roll() < 0.6).filter(Boolean).length;
    };
    let seed = 1;
    while (wins(seed) !== 56) seed += 1;
    const played = await run('decompose', POUCH, { seed });
    for (let i = 0; i < 10; i++) await played.batch(10);
    expect(played.session().results[COIN].count).toBe(56 * 5000);
    const split = splitOf('decompose', played.session());
    expect(split.state).toBe('split');
    expect(split.promised).toBeCloseTo(40_100, 6);
    expect(split.luck).toBeCloseTo(-43_040, 6);
    expect(split.prices).toBeCloseTo(0, 6);
    expect(split.other).toBeCloseTo(0, 6);
    expect(split.got).toBeCloseTo(-2940, 6);
});

test('coins alone would leave the decompose tracker no success to read, so they get no forecast', async () => {
    game.data.itemDetailMap[POUCH].alchemyDetail.decomposeItems = [{ itemHrid: COIN, count: 5000 }];
    const played = await run('decompose', POUCH);
    expect(played.session().promise.none).toBe('unavailable');
});

test('a catalyst that got dearer is Prices, not luck', async () => {
    const played = await run('transmute', GEM, { catalyst: PRIME });
    await played.batch(20);
    const before = splitOf('transmute', played.session());
    book.prices[PRIME] = 12_000;
    const spent = played.session().catalystsUsed[PRIME];
    await played.batch(40);
    const session = played.session();
    const split = splitOf('transmute', session);
    expect(before.prices).toBeCloseTo(0, 6);
    expect(session.catalystsUsed[PRIME]).toBeGreaterThan(spent);
    expect(split.prices).toBeCloseTo(-3000 * (session.catalystsUsed[PRIME] - spent), 6);
    expectAddsUp(split);
});

test('Conservation from a worn talisman is in the forecast, so its saving is not luck', async () => {
    const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
    game.equipment = attachTalismanBonuses(new Map(), { noncombat: { conservation: 0.25 }, buffs: {}, combat: {} });
    const played = await run('transmute', GEM, { catalyst: PRIME });
    const { promise } = played.session();
    expect(played.quoted().conservation).toBe(0.25);
    expect(promise.none).toBeUndefined();
    expect(promise.catalystUnits).toBeCloseTo(promise.rate * 0.75, 12);
    expect(promisedPerAttempt(promise)).toBeCloseTo(played.quoted().netProfitPerAttempt, 6);
});

test('a cheap output’s tax rounding is not called a price move', async () => {
    const played = await run('decompose', MILK);
    await played.batch(30);
    book.prices['/items/cheese'] = 7;
    await played.batch(30);
    const session = played.session();
    const split = splitOf('decompose', session);
    const { count, totalValue } = session.results['/items/cheese'];
    expect(split.prices).toBeCloseTo((totalValue - count * 6) * 0.96, 6);
    expectAddsUp(split);
});

describe('what makes a split impossible is said, never guessed', () => {
    const text = (split) =>
        describeSplit(split, nameOf)
            .map((line) => `${line.label} ${line.value ?? ''} ${line.note ?? ''}`)
            .join('\n');

    test('an output with no price at the start: no forecast, and it is named', async () => {
        delete book.prices['/items/amber'];
        const played = await run('transmute', STAR);
        expect(played.session().promise).toMatchObject({ none: 'unpriced', items: ['/items/amber'] });
        await played.batch(60);
        const split = splitOf('transmute', played.session());
        expect(split.state).toBe('none');
        expect(text(split)).toContain('Amber had no price when the run started');
        expect(text(split)).not.toMatch(/\b0\b/);
    });

    test('an unpriced input or catalyst is named too', async () => {
        delete book.prices[STAR];
        expect((await run('transmute', STAR)).session().promise).toMatchObject({ none: 'unpriced', items: [STAR] });
        transmuteHistoryTracker.activeSession = null;
        book.prices[STAR] = 5000;
        delete book.prices[PRIME];
        const played = await run('transmute', STAR, { catalyst: PRIME });
        expect(played.session().promise).toMatchObject({ none: 'unpriced', items: [PRIME] });
    });

    test('an unpriced bonus drop only takes away the panel’s hourly figure', async () => {
        delete book.prices['/items/alchemy_essence'];
        const { promise } = (await run('transmute', STAR)).session();
        expect(promise.none).toBeUndefined();
        expect(promise.panelPerHour).toBeUndefined();
    });

    test('an output that lost its price during the run: promised, but not compared', async () => {
        const played = await run('decompose', SWORD);
        delete book.prices['/items/cheese'];
        await played.batch(20);
        const split = splitOf('decompose', played.session());
        expect(split.state).toBe('incomplete');
        expect(text(split)).toContain('Not compared: an output had no price');
    });

    test('another catalyst during the run: the whole gap is Other, with the reason', async () => {
        const played = await run('transmute', GEM, { catalyst: PRIME });
        await played.batch(30);
        played.setCatalyst(null);
        await played.batch(30);
        const split = splitOf('transmute', played.session());
        expect(split.state).toBe('unsplit');
        expect(split.other).toBeCloseTo(split.got - split.promised, 6);
        expect(text(split)).toContain('the catalyst was changed during the run');
        expect(text(split)).not.toContain('Luck');
    });

    test('a tea that ran out: the luck line does not call it luck', async () => {
        game.drinks = [{ itemHrid: TEA }];
        const played = await run('transmute', GEM);
        await played.batch(60);
        expect(splitOf('transmute', played.session()).rateMoved).toBe(false);
        game.drinks = [];
        await played.batch(60);
        const split = splitOf('transmute', played.session());
        expect(split.rateMoved).toBe(true);
        expect(text(split)).toContain('your success chance changed during the run');
        expect(text(split)).not.toContain('normal luck');
        expectAddsUp(split);
    });

    test('a last message read after the run left the queue does not look like a changed chance', async () => {
        const played = await run('transmute', GEM);
        await played.batch(30);
        game.actions = [];
        game.drinks = [{ itemHrid: TEA }];
        await played.batch(30);
        expect(splitOf('transmute', played.session()).rateMoved).toBe(false);
    });

    test('the last catalyst going on the last attempt is not a changed chance', async () => {
        const played = await run('transmute', GEM, { catalyst: PRIME, catalysts: 3 });
        while (played.session().totalSuccesses < 3) await played.batch(1);
        expect(game.inventory.find((r) => r.itemHrid === PRIME).count).toBe(0);
        expect(splitOf('transmute', played.session()).rateMoved).toBe(false);
        await played.batch(1);
        expect(splitOf('transmute', played.session()).rateMoved).toBe(true);
    });

    test('a catalyst that ran out while the slot still names it is not called bad luck', async () => {
        const played = await run('transmute', GEM, { catalyst: PRIME, catalysts: 20 });
        await played.batch(10);
        expect(splitOf('transmute', played.session()).rateMoved).toBe(false);
        for (let i = 0; i < 4; i++) await played.batch(30);
        const split = splitOf('transmute', played.session());
        expect(split.rateMoved).toBe(true);
        expect(text(split)).toContain('the catalyst running out');
        expectAddsUp(split);
    });

    test('an input the history costs by its refinement is Other, with that reason, not Prices', async () => {
        const REFINED = '/items/cheese_sword_refined';
        const SHARD = '/items/refinement_shard';
        game.mode = 'ironcow';
        settings.values.profitCalc_ironCowValuation = 'vendor';
        Object.assign(game.data.itemDetailMap, {
            [SHARD]: { name: 'Shard', sellPrice: 40 },
            [REFINED]: { ...game.data.itemDetailMap[SWORD], name: 'Refined Sword' },
        });
        game.data.itemDetailMap['/items/cheese'].sellPrice = 6;
        game.data.itemDetailMap[ESSENCE].sellPrice = 3;
        game.data.actionDetailMap['/actions/refine'] = {
            type: '/action_types/cheesesmithing',
            upgradeItemHrid: SWORD,
            inputItems: [{ itemHrid: SHARD, count: 10 }],
            outputItems: [{ itemHrid: REFINED, count: 1 }],
        };
        const played = await run('decompose', REFINED);
        await played.batch(60);
        const split = splitOf('decompose', played.session());
        expect(split.promise.inputPrice).toBe(50);
        expect(split.promise.inputBook).toBe(400);
        expect(split.prices).toBeCloseTo(0, 6);
        expect(split.reasons).toEqual(['inputRule']);
        expect(split.other).toBeCloseTo(-60 * 350, 6);
        expect(text(split)).toContain('costs this input by another rule');
        expectAddsUp(split);
    });

    test('a pricing mode changed on the sell side only is said on the Prices line', async () => {
        for (const [hrid, price] of Object.entries(book.prices)) book.prices[hrid] = { ask: price, bid: price * 0.8 };
        settings.values.profitCalc_pricingMode = 'conservative';
        const played = await run('decompose', SWORD);
        await played.batch(20);
        expect(text(splitOf('decompose', played.session()))).not.toContain('pricing mode');
        settings.values.profitCalc_pricingMode = 'hybrid';
        await played.batch(20);
        const split = splitOf('decompose', played.session());
        expect(split.modeMoved).toBe(true);
        expect(text(split)).toContain('the pricing mode was changed during the run');
        expectAddsUp(split);
    });

    test('a panel that leaves the sell tax out: the tax is Other, not Prices', async () => {
        settings.values.profitCalc_excludeSellTax = true;
        const played = await run('decompose', SWORD);
        await played.batch(60);
        const split = splitOf('decompose', played.session());
        expect(split.prices).toBeCloseTo(0, 6);
        expect(split.reasons).toEqual(['tax']);
        expect(split.other).toBeLessThan(0);
        expectAddsUp(split);
    });

    test('an enhanced item put into a transmute has no forecast', async () => {
        book.prices[`${GEM}+2`] = 9000;
        const played = await run('transmute', GEM, { level: 2 });
        await played.batch(5);
        expect(played.session().promise.none).toBe('enhanced');
    });

    test('an Iron Cow run is split at its own valuation, with no tax', async () => {
        game.mode = 'ironcow';
        const played = await run('decompose', SWORD);
        await played.batch(60);
        const split = splitOf('decompose', played.session());
        expect(split.state).toBe('split');
        expect(split.reasons).toEqual([]);
        expect(split.promise.outputs['/items/cheese'].net).toBe(split.promise.outputs['/items/cheese'].price);
        expectAddsUp(split);
    });

    test('a session from before forecasts were saved says nothing', async () => {
        const played = await run('transmute', STAR);
        await played.batch(60);
        const session = structuredClone(played.session());
        delete session.promise;
        expect(splitOf('transmute', session)).toBeNull();
    });

    test('a malformed forecast is no forecast, and never throws', async () => {
        const played = await run('transmute', STAR);
        await played.batch(10);
        for (const promise of [{}, { outputs: { x: null }, rate: 1 }, { rate: 'high', outputs: {} }]) {
            const session = { ...played.session(), promise };
            expect(splitOf('transmute', session).state).toBe('none');
        }
    });
});

describe('the forecast in the first moments of a run', () => {
    test('is renewed by the first message, before any attempt counts, and keeps what was owned', async () => {
        delete book.prices['/items/amber'];
        const played = await run('transmute', STAR, { owned: { '/items/pearl': 40 } });
        expect(played.session().promise.none).toBe('unpriced');
        book.prices['/items/amber'] = 12_000;
        await played.batch(3);
        expect(played.session().promise.none).toBeUndefined();
        expect(played.session().promise.held).toMatchObject({ '/items/pearl': 40 });
        const at = played.session().promise.at;
        book.prices['/items/amber'] = 99_000;
        await played.batch(3);
        expect(played.session().promise.outputs['/items/amber'].price).toBe(12_000);
        expect(played.session().promise.at).toBe(at);
    });

    test('is not renewed once the first message is long after the start', async () => {
        const played = await run('transmute', STAR);
        played.session().startTime -= 10 * 60_000;
        book.prices['/items/amber'] = 99_000;
        await played.batch(3);
        expect(played.session().promise.outputs['/items/amber'].price).toBe(12_000);
    });

    test('a run begun on a build that saved none is not given one later', async () => {
        const played = await run('transmute', STAR);
        delete played.session().promise;
        await played.batch(3);
        expect(played.session().promise).toBeUndefined();
    });

    test('a run opened from a message does not know what was owned, and saves that as unknown', async () => {
        const played = await run('transmute', STAR, { owned: { '/items/pearl': 40 } });
        transmuteHistoryTracker.activeSession = null;
        await played.batch(3);
        expect(played.session().promise.none).toBeUndefined();
        expect('held' in played.session().promise).toBe(false);
    });

    test('counts what is owned in the inventory and in open sell listings', async () => {
        game.listings = [
            {
                id: 5,
                isSell: true,
                status: '/market_listing_status/active',
                itemHrid: '/items/pearl',
                enhancementLevel: 0,
                orderQuantity: 30,
                filledQuantity: 10,
                unclaimedItemCount: 0,
            },
            {
                id: 6,
                isSell: false,
                status: '/market_listing_status/filled',
                itemHrid: '/items/pearl',
                enhancementLevel: 0,
                orderQuantity: 7,
                filledQuantity: 7,
                unclaimedItemCount: 7,
            },
        ];
        const played = await run('transmute', STAR, { owned: { '/items/pearl': 40 } });
        expect(played.session().promise.held['/items/pearl']).toBe(67);
    });
});

describe('one run over a reload', () => {
    const joined = async (between) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const pass = (seconds) => vi.setSystemTime(Date.now() + seconds * 1000);
        const played = await run('decompose', MILK, { seed: 5 });
        pass(400);
        await played.batch(40);
        await played.tracker.handleReconnect();
        between?.();
        pass(5);
        await played.tracker.handleActionsUpdated();
        pass(300);
        await played.batch(30);
        expect(stored.decomposeSessions).toHaveLength(2);
        const [row, ...rest] = await played.tracker.loadSessions();
        expect(rest).toEqual([]);
        return splitOf('decompose', row);
    };

    test('two stored parts at one price split as one run, with nothing blamed on the tax', async () => {
        const split = await joined();
        expect(split.attempts).toBe(70);
        expect(split.reasons).toEqual([]);
        expect(split.prices).toBeCloseTo(0, 6);
        expect(split.averaged).toBe(false);
        expectAddsUp(split);
    });

    test('parts with different start prices still add up, and say the split is about right', async () => {
        const split = await joined(() => {
            book.prices['/items/cheese'] = 9;
            book.prices[MILK] = 55;
        });
        expect(split.averaged).toBe(true);
        expect(split.reasons).not.toContain('tax');
        expect(describeSplit(split, nameOf).find((line) => line.label === 'Prices').note).toContain('only about right');
        expectAddsUp(split);
    });

    test('a resumed session keeps its own forecast, at newer prices, with nothing noted on it', async () => {
        const played = await run('transmute', GEM, { catalyst: PRIME });
        await played.batch(12);
        const { tracker } = played;
        const before = structuredClone(played.session());
        tracker.activeSession = null;
        tracker.itemCounts.reset();
        tracker.seededHrids = new Set();
        tracker.lastCurrentCount = null;
        tracker.trackedActionId = null;
        book.prices['/items/cheese'] = 77;
        await tracker.seedFromQueue();
        expect(tracker.activeSession.id).toBe(before.id);
        await played.batch(12);
        expect(tracker.activeSession.totalAttempts).toBe(24);
        expect(tracker.activeSession.promise).toEqual(before.promise);
        expect(stored.transmuteSessions).toHaveLength(1);
        expect(stored.transmuteSessions[0].promise).toEqual(before.promise);
    });
});

test('a forecast failure never stops a session from being recorded', async () => {
    const broken = vi.spyOn(calculator, 'calculateTransmuteProfit').mockImplementation(() => {
        throw new Error('no');
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const played = await run('transmute', STAR);
    await played.batch(12);
    expect(played.session().totalAttempts).toBe(12);
    expect(played.session().promise.none).toBe('unavailable');
    expect(stored.transmuteSessions).toHaveLength(1);
    broken.mockRestore();
    quiet.mockRestore();
});

test('the hourly line keeps speed out of the split', async () => {
    const played = await run('transmute', STAR);
    await played.batch(100);
    const session = played.session();
    session.lastActivityTime = session.startTime + 3_600_000;
    const split = splitOf('transmute', session);
    const [line, panel] = describePace(session, detailOf('transmute', session), split, {
        actionTime: 0,
        efficiency: 0,
    });
    expect(line.note).toContain(`at ${Math.round(session.promise.attemptsPerHour)} attempts`);
    expect(line.note).toContain('at 100 attempts');
    expect(panel.note).toContain('The alchemy panel said');
});

describe('in the history windows', () => {
    const draw = (kind, sessions) => {
        const viewer = VIEWERS[kind];
        viewer.createModal();
        viewer.sessions = sessions;
        viewer.profitCache = new Map();
        viewer.applyFilters();
        viewer.renderTable();
        return viewer.modal;
    };
    const close = (kind) => {
        VIEWERS[kind].disable();
        document.body.innerHTML = '';
    };

    test.each([
        ['transmute', STAR],
        ['decompose', SWORD],
        ['coinify', MILK],
    ])('%s: a tap opens and closes the block, and it survives a redraw', async (kind, input) => {
        const played = await run(kind, input);
        await played.batch(80);
        const session = structuredClone(played.session());
        const modal = draw(kind, [session]);
        const toggle = () => modal.querySelector('.mwi-alchemy-promise-toggle');
        expect(modal.querySelector('.mwi-alchemy-promise')).toBeNull();
        toggle().click();
        const block = modal.querySelector('.mwi-alchemy-promise');
        for (const label of ['Promised', 'Luck', 'Prices', 'Got', 'Per hour'])
            expect(block.textContent).toContain(label);
        expect(block.querySelectorAll('[title]')).toHaveLength(0);
        // The table's cells do not wrap; the block has to
        expect(block.style.whiteSpace).toBe('normal');
        expect(block.style.width).toContain('100vw');
        expect(block.style.maxWidth).toBe('600px');
        VIEWERS[kind].renderTable();
        expect(modal.querySelectorAll('.mwi-alchemy-promise')).toHaveLength(1);
        toggle().click();
        expect(modal.querySelector('.mwi-alchemy-promise')).toBeNull();
        close(kind);
        alchemyHistoryViewer.unregister(kind);
    });

    test('an old session has no button, and the totals say how many are left out', async () => {
        const played = await run('transmute', STAR);
        await played.batch(80);
        const known = structuredClone(played.session());
        const old = { ...structuredClone(known), id: 'old', startTime: known.startTime - 9e8 };
        old.lastActivityTime = old.startTime + 1000;
        delete old.promise;
        const unpriced = { ...structuredClone(known), id: 'none', promise: { at: 1, none: 'unpriced', items: [] } };
        unpriced.startTime = known.startTime - 5e8;
        unpriced.lastActivityTime = unpriced.startTime + 1000;
        const modal = draw('transmute', [old, unpriced, known]);
        expect(modal.querySelectorAll('.mwi-alchemy-promise-toggle')).toHaveLength(2);
        const line = modal.querySelector('.mwi-alchemy-promise-totals').textContent;
        expect(line).toContain('Promised vs. got, 1 session:');
        expect(line).toContain('Left out: 1 from before forecasts were saved, 1 with a missing price');
        close('transmute');
    });

    test('the totals line carries the rows’ own warnings, with how many', async () => {
        const played = await run('transmute', STAR);
        await played.batch(80);
        const base = structuredClone(played.session());
        const flagged = (id, over) => ({ ...base, id, promise: { ...base.promise, ...over } });
        const text = (sessions) => describeTotals(sessions, (session) => detailOf('transmute', session));
        expect(text([base])).not.toMatch(/not all luck|pricing mode|about right/);
        const line = text([
            base,
            flagged('b', { drift: { rate: true } }),
            flagged('c', { drift: { rate: true, mode: true } }),
            flagged('d', { averaged: true }),
        ]);
        expect(line).toContain('not all luck: success chance changed in 2');
        expect(line).toContain('pricing mode changed in 1');
        expect(line).toContain('only about right in 1');
    });

    test('the button is a finger’s height on touch', async () => {
        const played = await run('transmute', STAR);
        await played.batch(5);
        const height = () => {
            const button = draw('transmute', [structuredClone(played.session())]).querySelector(
                '.mwi-alchemy-promise-toggle'
            );
            const { minHeight } = button.style;
            close('transmute');
            return minHeight;
        };
        expect(height()).toBe('28px');
        vi.stubGlobal('matchMedia', (query) => ({ matches: query.includes('coarse'), addEventListener: () => {} }));
        expect(height()).toBe('36px');
        vi.unstubAllGlobals();
    });

    test('deleting a session drops the matched sales', async () => {
        const played = await run('transmute', STAR);
        await played.batch(5);
        draw('transmute', [structuredClone(played.session())]);
        transmuteHistoryViewer.promiseView.sales = Promise.resolve(null);
        await transmuteHistoryViewer.deleteSession(played.session().id);
        expect(transmuteHistoryViewer.promiseView.sales).toBeNull();
        close('transmute');
    });

    test('with no forecast in view there is no totals line', async () => {
        const played = await run('transmute', STAR);
        await played.batch(5);
        const old = structuredClone(played.session());
        delete old.promise;
        expect(describeTotals([old], (session) => detailOf('transmute', session))).toBeNull();
    });

    test('the selling line reads the character’s own sales', async () => {
        const played = await run('decompose', SWORD);
        await played.batch(80);
        const session = structuredClone(played.session());
        const made = session.results['/items/cheese'].count;
        ledger.records = [
            {
                t: session.lastActivityTime + 5,
                itemHrid: '/items/cheese',
                enhancementLevel: 0,
                side: 'sell',
                quantity: made + 1,
                price: 6,
                coins: (made + 1) * 5,
                listingId: 1,
            },
        ];
        // All the cheese is sold; the one owned before the run went first
        game.inventory = game.inventory.map((r) => (r.itemHrid === '/items/cheese' ? { ...r, count: 0 } : r));
        const modal = draw('decompose', [session]);
        modal.querySelector('.mwi-alchemy-promise-toggle').click();
        await vi.waitFor(() => expect(modal.textContent).toContain('Selling'));
        const block = modal.querySelector('.mwi-alchemy-promise').lastElementChild.textContent;
        expect(block).toMatch(/sold about \d+% for/);
        expect(block).toContain('at the booked price');
        expect(block).toMatch(/you already owned \d+ of the items it made before the run/);
        close('decompose');

        const unread = { matches: null, reason: 'sessions', unread: false, paused: false };
        expect(describeSales(session, unread, () => 1)).toBe(
            'cannot be told: part of the alchemy history could not be read.'
        );

        const row = { made, sold: 0, coins: 0, gone: 0, left: made, heldBefore: 0, unplaced: 0 };
        const read = (unplaced) => {
            const rows = { '/items/cheese': { ...row, unplaced } };
            const matches = new Map([[session.id, rows]]);
            return describeSales(session, { matches, reason: null, unread: false, paused: false }, () => 1);
        };
        expect(read(0)).toContain('no recorded sale yet');
        expect(read(0)).not.toContain('could not be matched');
        expect(read(30)).not.toContain('no recorded sale yet');
        expect(read(30)).toContain('no sale could be matched to this run');
        expect(read(30)).toContain('about 30 sold since the run began could not be matched to any run');

        ledger.ready = false;
        const again = draw('decompose', [session]);
        again.querySelector('.mwi-alchemy-promise-toggle').click();
        await vi.waitFor(() => expect(again.textContent).toContain('the trade ledger is off or not loaded'));
        expect(again.textContent).not.toContain('0% ');
        close('decompose');
    });
});
