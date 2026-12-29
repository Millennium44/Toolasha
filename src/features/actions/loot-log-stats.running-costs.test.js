/** @vitest-environment happy-dom */

/**
 * What the loot log takes off a run beyond its own materials: recorded food and drinks, entry keys, and the
 * teas and Artisan savings of today's loadout. Drawn through the real row path; fight records are in the shape
 * the combat stats collector builds and archives.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({
    prices: {},
    items: {},
    actions: {},
    character: 'c1',
    drinks: [],
    equipment: new Map(),
    keyCost: {},
    sessions: [],
    revision: 0,
    live: null,
    liveIsLabyrinth: false,
    holdRead: null,
    single: false,
    buy: 'ask',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_GOLD: '#gold',
        COLOR_PROFIT: '#profit',
        COLOR_LOSS: '#loss',
        COLOR_INFO: '#info',
        getSetting: vi.fn((key) => key === 'lootLogStats'),
        getSettingValue: vi.fn((key, fallback) => (game.single ? 'settings' : fallback)),
        onSettingChange: vi.fn(() => () => {}),
        offSettingChange: vi.fn(),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getItemDetails: vi.fn((hrid) => game.items[hrid] || null),
        getActionDetails: vi.fn((hrid) => game.actions[hrid] || null),
        getInitClientData: vi.fn(() => ({ actionDetailMap: {}, itemDetailMap: game.items })),
        getCurrentCharacterId: vi.fn(() => game.character),
        getCurrentCharacterGameMode: vi.fn(() => 'standard'),
        getEquipment: vi.fn(() => game.equipment),
    },
}));
vi.mock('../../utils/action-context.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveActionContext: vi.fn(() => ({ equipment: game.equipment, drinks: game.drinks })),
    withSharedActionContexts: vi.fn((fn) => fn()),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPrices: vi.fn((hrid, level = 0) => game.prices[`${hrid}::${level}`] ?? null),
    getPricingMode: vi.fn((context, side) => (side === 'buy' ? game.buy : 'ask')),
}));
vi.mock('../../utils/key-cost.js', () => ({
    KEY_PRICING_SETTING: 'profitCalc_keyPricingMode',
    describeKeyCost: vi.fn((hrid, { mode }) => ({ unitCost: game.keyCost[mode] ?? null })),
    resolveKeyPricing: () => ({ basis: 'market' }),
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: {
        getLastRun: () => game.live,
        get latestIsLabyrinth() {
            return game.liveIsLabyrinth;
        },
    },
}));
vi.mock('../combat-stats/combat-session-history.js', () => ({
    sessionsRevision: () => `${game.character}:${game.revision}`,
    loadSessionsWithStatus: vi.fn(async () => {
        const sessions = game.sessions;
        if (game.holdRead) await game.holdRead;
        return { sessions, ok: true };
    }),
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(() => () => {}) } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn() } }));
vi.mock('./loot-log-history.js', () => ({ default: { getHistoricalEntries: vi.fn(async () => []) } }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: false } }));

const { LootLogStats } = await import('./loot-log-stats.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { formatLargeNumber } = await import('../../utils/formatters.js');

const net = (price) => Math.floor(price * (1 - MARKET_TAX));
const short = (value) => formatLargeNumber(value, 1);
const FOOD = '/items/donut';
const DRINK = '/items/coffee';
const TEA = '/items/artisan_tea';
const KEY = '/items/chimerical_entry_key';
const CHEST = '/items/chimerical_chest';
const FLY = '/actions/combat/fly';
const DEN = '/actions/combat/chimerical_den';
const BREW = '/actions/brewing/brew';
const FORAGE = '/actions/foraging/farm';

const START = '2026-12-28T22:46:49.590Z';
const FIGHT = '2026-12-28T22:47:04.590Z';
/** One hour after the fight began */
const END = '2026-12-28T23:47:04.590Z';

const fly = (extra = {}) => ({
    characterActionId: 1,
    actionHrid: FLY,
    difficultyTier: 0,
    startTime: START,
    endTime: END,
    actionCount: 500,
    drops: { '/items/wing::0': 1000 },
    ...extra,
});

const line = (itemHrid, actualConsumed, elapsedSeconds = 3600) => ({
    itemHrid,
    actualConsumed,
    elapsedSeconds,
    // The blended rate, which is not what was eaten
    consumptionRate: 1,
    consumed: 999999,
});
const fight = (extra = {}, consumables = [line(FOOD, 100), line(DRINK, 10)]) => ({
    actionHrid: FLY,
    difficultyTier: 0,
    combatStartTime: FIGHT,
    durationSeconds: 3600,
    players: [
        { name: 'Friend', characterId: 'c2', isCurrentPlayer: false, consumables: [line(FOOD, 5000)] },
        { name: 'Me', characterId: 'c1', isCurrentPlayer: true, consumables },
    ],
    ...extra,
});
/** Food 100 at 500/400 and drinks 10 at 1000/900 */
const FOOD_ASK = 100 * 500 + 10 * 1000;
const FOOD_BID = 100 * 400 + 10 * 900;

const item = (extra = {}) => ({ isTradable: true, ...extra });

let stats;
beforeEach(() => {
    Object.assign(game, {
        character: 'c1',
        drinks: [],
        equipment: new Map(),
        keyCost: { ask: 3000, bid: 2500 },
        sessions: [],
        revision: 0,
        live: null,
        liveIsLabyrinth: false,
        holdRead: null,
        single: false,
        buy: 'ask',
    });
    game.actions = {
        [FLY]: { type: '/action_types/combat', name: 'Fly', combatZoneInfo: { isDungeon: false } },
        [DEN]: {
            type: '/action_types/combat',
            name: 'Den',
            combatZoneInfo: { isDungeon: true, dungeonInfo: { keyItemHrid: KEY } },
        },
        [BREW]: {
            type: '/action_types/brewing',
            inputItems: [{ itemHrid: '/items/leaf', count: 10 }],
            upgradeItemHrid: '/items/base',
        },
        [FORAGE]: { type: '/action_types/foraging' },
    };
    game.items = {
        '/items/wing': item({ name: 'Wing' }),
        [CHEST]: item({ name: 'Chest' }),
        '/items/chimerical_refinement_chest': item({ name: 'Refinement Chest' }),
        '/items/leaf': item({ name: 'Leaf' }),
        '/items/base': item({ name: 'Base' }),
        '/items/brew': item({ name: 'Brew' }),
        [FOOD]: item({ name: 'Donut' }),
        [DRINK]: item({ name: 'Coffee' }),
        [KEY]: item({ name: 'Entry Key' }),
        [TEA]: item({
            name: 'Artisan Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        }),
        '/items/tea_a': item({ name: 'Tea A' }),
        '/items/tea_b': item({ name: 'Tea B' }),
        '/items/pouch': { equipmentDetail: { noncombatStats: { drinkConcentration: 0.2 } } },
    };
    game.prices = {
        '/items/wing::0': { ask: 1000, bid: 900 },
        [`${CHEST}::0`]: { ask: 50000, bid: 40000 },
        '/items/chimerical_refinement_chest::0': { ask: 1000, bid: 900 },
        '/items/leaf::0': { ask: 100, bid: 80 },
        '/items/base::0': { ask: 2000, bid: 1500 },
        '/items/brew::0': { ask: 9000, bid: 8000 },
        [`${FOOD}::0`]: { ask: 500, bid: 400 },
        [`${DRINK}::0`]: { ask: 1000, bid: 900 },
        [`${TEA}::0`]: { ask: 600, bid: 500 },
        '/items/tea_a::0': { ask: 300, bid: 200 },
        '/items/tea_b::0': { ask: 400, bid: 300 },
    };
    stats = new LootLogStats();
});
afterEach(() => {
    stats.timerRegistry.clearAll();
    document.body.innerHTML = '';
});

const drawRows = (entries) => {
    document.body.innerHTML = '';
    stats.currentLootLogData = entries;
    const rows = entries.map(() => {
        const row = document.createElement('div');
        row.className = 'LootLogPanel_actionLoot__32gl_';
        row.innerHTML = '<div>Action</div><div>Start Time</div><div>Duration</div>';
        document.body.appendChild(row);
        return row;
    });
    // The game draws newest first
    rows.forEach((row, index) => stats.processLootLogElement(row, index, rows.length));
    return [...rows].reverse();
};
const draw = async (entry) => {
    await stats.loadFights();
    return drawRows([entry])[0];
};
const hourly = (row) => row.querySelector('.mwi-loot-log-hour-profit');
const totalLine = (row) =>
    [...row.querySelector('.mwi-loot-log-value').children].find((el) => el.textContent.startsWith('Profit: '));
/** The patient and instant profit, as the lines compute them */
const shown = (entry) => {
    const profit = stats.takeRunningCosts(entry, stats.calculateProfit(entry));
    return [profit.askRevenue - profit.bidCost, profit.bidRevenue - profit.askCost];
};
const bare = (entry) => {
    const profit = stats.calculateProfit(entry);
    return [profit.askRevenue - profit.bidCost, profit.bidRevenue - profit.askCost];
};
const less = (entry, patient, instant) => {
    const [a, b] = bare(entry);
    return [a - patient, b - instant];
};
const flyRevenue = (side) => 1000 * net(side);

describe('food and drinks of a fight', () => {
    test('comes off both sides from the measured counts, never a party member’s', async () => {
        game.sessions = [fight()];
        const row = await draw(fly());
        expect(shown(fly())).toEqual([flyRevenue(1000) - FOOD_BID, flyRevenue(900) - FOOD_ASK]);
        const text = `Profit: ${short(flyRevenue(1000) - FOOD_BID)}/${short(flyRevenue(900) - FOOD_ASK)}`;
        expect(totalLine(row).textContent).toBe(text);
        const rate = (value) => short((value * 3600) / 3615);
        expect(hourly(row).textContent).toBe(
            `Hourly Profit: ${rate(flyRevenue(1000) - FOOD_BID)}/${rate(flyRevenue(900) - FOOD_ASK)}`
        );
        const note = `Food and drinks: ${short(FOOD_BID)} patient, ${short(FOOD_ASK)} instant.`;
        expect(totalLine(row).title).toContain(note);
        expect(hourly(row).title).toContain(note);
        const value = row.querySelector('.mwi-loot-log-value').textContent;
        expect(value).toContain('Running costs');
        expect(value).toContain(`Donut×100−${short(40000)}/−${short(50000)}`);
    });

    test('your price settings shows one amount, on the buy side', async () => {
        game.sessions = [fight()];
        game.single = true;
        game.buy = 'bid';
        const row = await draw(fly());
        expect(totalLine(row).textContent).toBe(`Profit: ${short(flyRevenue(1000) - FOOD_BID)}`);
        expect(totalLine(row).title).toContain(`Food and drinks: ${short(FOOD_BID)}.`);
    });

    test('the running fight is read from the collector, and the fuller copy of one fight wins', async () => {
        game.live = fight();
        await draw(fly());
        expect(shown(fly())[0]).toBe(flyRevenue(1000) - FOOD_BID);
        game.sessions = [fight({}, [line(FOOD, 1, 100)])];
        game.revision += 1;
        await draw(fly());
        expect(shown(fly())[0]).toBe(flyRevenue(1000) - FOOD_BID);
    });

    test('with no record the profit stays as it was and the hover says so', async () => {
        const row = await draw(fly());
        expect(shown(fly())).toEqual(bare(fly()));
        expect(hourly(row).title).toContain('Food and drinks are not counted: no record of this fight.');
        expect(row.querySelector('.mwi-loot-log-value').textContent).not.toContain('Running costs');
    });

    test.each([
        ['another tier', { difficultyTier: 2 }],
        ['another zone', { actionHrid: DEN }],
        ['a fight that began long after the entry', { combatStartTime: '2026-12-28T22:50:00.000Z' }],
        ['another character', { players: [{ characterId: 'c2', isCurrentPlayer: true, consumables: [] }] }],
    ])('%s is not this run’s fight', async (_name, extra) => {
        game.sessions = [fight(extra)];
        const row = await draw(fly());
        expect(hourly(row).title).toContain('no record of this fight');
    });

    test('a labyrinth room is never the run’s fight', async () => {
        game.live = fight();
        game.liveIsLabyrinth = true;
        const row = await draw(fly());
        expect(hourly(row).title).toContain('no record of this fight');
    });

    test('a record covering part of the run is scaled to it and called an estimate', async () => {
        game.sessions = [fight({}, [line(FOOD, 60, 1800)])];
        const row = await draw(fly());
        expect(shown(fly())[1]).toBe(flyRevenue(900) - 120 * 500);
        expect(hourly(row).title).toContain('Food and drinks (estimated from the 50% of the run that was recorded)');
        expect(row.querySelector('.mwi-loot-log-value').textContent).toContain('~Donut×120');
    });

    test('a record of very little of the run is not counted', async () => {
        game.sessions = [fight({}, [line(FOOD, 6, 300)])];
        const row = await draw(fly());
        expect(shown(fly())).toEqual(bare(fly()));
        expect(hourly(row).title).toContain('too little of this fight was recorded');
    });

    test('two fights in one zone back to back each keep their own', async () => {
        const second = fly({
            characterActionId: 2,
            startTime: END,
            endTime: '2026-12-29T00:47:04.590Z',
        });
        game.sessions = [
            fight({ combatStartTime: '2026-12-28T23:47:19.590Z' }, [line(FOOD, 7)]),
            fight({}, [line(FOOD, 100)]),
        ];
        await stats.loadFights();
        const [first, later] = drawRows([fly(), second]);
        expect(first.textContent).toContain('Donut×100');
        expect(later.textContent).toContain('Donut×7');
    });

    test('one fight never serves two entries', async () => {
        const almost = fly({ characterActionId: 2, startTime: '2026-12-28T22:46:00.000Z' });
        game.sessions = [fight()];
        await stats.loadFights();
        const [older, nearer] = drawRows([almost, fly()]);
        expect(older.textContent).not.toContain('Running costs');
        expect(nearer.textContent).toContain('Running costs');
    });

    test('a price missing on one side marks that side', async () => {
        game.sessions = [fight()];
        game.prices[`${FOOD}::0`] = { ask: 500, bid: null };
        const row = await draw(fly());
        const profit = stats.takeRunningCosts(fly(), stats.calculateProfit(fly()));
        expect([profit.unpricedAsk, profit.unpricedBid]).toEqual([false, true]);
        expect(totalLine(row).textContent).toMatch(/^Profit: ~\d/);
        game.prices[`${FOOD}::0`] = { ask: 500, bid: 400 };
        expect(stats.missingPricesMoved()).toBe(true);
    });

    test('the copy and chat text carry the same figures as the lines', async () => {
        game.sessions = [fight()];
        const row = await draw(fly());
        const write = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
        row.querySelector('.mwi-loot-log-copy').click();
        expect(write.mock.calls[0][0]).toContain(totalLine(row).textContent);
        const chat = vi.spyOn(stats, 'shareLootLogToChat').mockResolvedValue('chat');
        row.querySelector('.mwi-loot-log-chat').click();
        expect(chat.mock.calls[0][1]).toMatchObject({ askCost: FOOD_ASK, bidCost: FOOD_BID });
    });

    test('a row drawn before the history arrived is drawn again with it', async () => {
        game.sessions = [fight()];
        const [row] = drawRows([fly()]);
        expect(hourly(row).title).toContain('the fight history is not loaded');
        await stats.loadFights();
        expect(hourly(row).title).toContain('Food and drinks: ');
    });

    test('a character switch during the history read drops it', async () => {
        let release;
        game.holdRead = new Promise((resolve) => (release = resolve));
        game.sessions = [fight()];
        const read = stats.loadFights();
        game.character = 'c9';
        release();
        await read;
        expect(stats._fights).toBeNull();
    });

    test('a historical entry draws the same figures', async () => {
        game.sessions = [fight()];
        await stats.loadFights();
        stats.currentLootLogData = [];
        const el = stats.renderHistoricalEntry(fly());
        expect(el.textContent).toContain(`Profit: ${short(flyRevenue(1000) - FOOD_BID)}`);
    });
});

describe('a run that dropped nothing', () => {
    test('a fight lost before its first finished battle shows the food it cost', async () => {
        game.sessions = [fight()];
        const row = await draw(fly({ drops: {}, actionCount: 0 }));
        expect(totalLine(row).textContent).toBe(`Profit: -${short(FOOD_BID)}/-${short(FOOD_ASK)}`);
        expect(hourly(row).textContent).not.toContain('—');
    });

    test('one that used nothing either says so and shows no profit line', async () => {
        game.sessions = [fight({}, [])];
        const row = await draw(fly({ drops: {}, actionCount: 0 }));
        expect(totalLine(row)).toBeUndefined();
        expect(hourly(row).title).toContain('This fight used no food or drinks.');
    });

    test('one nobody recorded has no hourly figure, rather than 0', async () => {
        const row = await draw(fly({ drops: {}, actionCount: 0 }));
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(hourly(row).title).toBe('Food and drinks are not counted: no record of this fight.');
    });

    test('shows what its food cost', async () => {
        game.sessions = [fight()];
        const row = await draw(fly({ drops: {} }));
        expect(row.textContent).toContain('Total Value: —');
        expect(totalLine(row).textContent).toBe(`Profit: -${short(FOOD_BID)}/-${short(FOOD_ASK)}`);
    });

    test('is left as it was when nothing is known to have been spent', async () => {
        const row = await draw(fly({ drops: {} }));
        expect(row.querySelector('.mwi-loot-log-value').textContent).toBe('Total Value: —');
    });
});

describe('dungeon entry keys', () => {
    const den = (chests, extra = {}) =>
        fly({
            actionHrid: DEN,
            drops: {
                '/items/wing::0': 1,
                '/items/chimerical_refinement_chest::0': 1,
                ...(chests && { [`${CHEST}::0`]: chests }),
            },
            ...extra,
        });

    test.each([1, 3])('%i regular chests cost that many keys, on each side', async (chests) => {
        const row = await draw(den(chests));
        expect(shown(den(chests))).toEqual(less(den(chests), 2500 * chests, 3000 * chests));
        expect(hourly(row).title).toContain(
            `Entry keys (1 per chest): ${short(2500 * chests)} patient, ${short(3000 * chests)} instant.`
        );
        expect(row.textContent).toContain(`Entry Key×${chests}`);
    });

    test('no chest, no key', async () => {
        const row = await draw(den(0));
        expect(shown(den(0))).toEqual(bare(den(0)));
        expect(hourly(row).title).not.toContain('Entry keys');
    });

    test('a key that can be neither bought nor crafted marks both sides', async () => {
        game.keyCost = {};
        await draw(den(1));
        const profit = stats.takeRunningCosts(den(1), stats.calculateProfit(den(1)));
        expect([profit.unpricedAsk, profit.unpricedBid]).toEqual([true, true]);
    });

    test('a crafted key that costs more after a gear or tea change redraws a finished run', async () => {
        await stats.initialize();
        await stats.loadFights();
        const [row] = drawRows([den(1)]);
        expect(hourly(row).title).toContain(`Entry keys (1 per chest): ${short(2500)} patient`);
        game.keyCost = { ask: 6000, bid: 5000 };
        const [, onDrinks] = dataManager.on.mock.calls.find(([event]) => event === 'consumables_updated');
        onDrinks({});
        expect(hourly(row).title).toContain(
            `Entry keys (1 per chest): ${short(5000)} patient, ${short(6000)} instant.`
        );
        stats.cleanup();
    });
});

describe('teas and Artisan', () => {
    const forage = () => fly({ actionHrid: FORAGE, startTime: FIGHT, drops: { '/items/wing::0': 100 } });
    const brew = () => fly({ actionHrid: BREW, startTime: FIGHT, actionCount: 100, drops: { '/items/brew::0': 100 } });

    test('no drinks slotted costs nothing and says nothing', async () => {
        const row = await draw(forage());
        expect(shown(forage())).toEqual(bare(forage()));
        expect(hourly(row).title).not.toContain('Teas');
    });

    test('one tea an hour is 12 cups, three are 12 each', async () => {
        game.drinks = [{ itemHrid: '/items/tea_a' }];
        let row = await draw(forage());
        expect(shown(forage())).toEqual(less(forage(), 12 * 200, 12 * 300));
        expect(hourly(row).title).toContain(`Teas (estimated from your loadout): ${short(2400)} patient`);
        expect(row.textContent).toContain('~Tea A×12');

        game.drinks = [{ itemHrid: '/items/tea_a' }, { itemHrid: '/items/tea_b' }, { itemHrid: TEA }];
        row = await draw(forage());
        expect(shown(forage())).toEqual(less(forage(), 12 * (200 + 300 + 500), 12 * (300 + 400 + 600)));
    });

    test('time spent paused or queued drinks no tea', async () => {
        game.drinks = [{ itemHrid: '/items/tea_a' }];
        const paused = { ...forage(), totalActiveMillis: 10 * 60 * 1000 };
        const row = await draw(paused);
        expect(shown(paused)).toEqual(less(paused, 2 * 200, 2 * 300));
        expect(row.textContent).toContain('~Tea A×2');
    });

    test('part of a tea reads as that part, not as none', async () => {
        game.drinks = [{ itemHrid: '/items/tea_a' }];
        const row = await draw({ ...forage(), totalActiveMillis: 84 * 1000 });
        expect(row.textContent).toContain('~Tea A×0.28');
        expect((await draw({ ...forage(), totalActiveMillis: 330 * 1000 })).textContent).toContain('~Tea A×1.1');
    });

    test('drink concentration drinks them faster', async () => {
        game.drinks = [{ itemHrid: '/items/tea_a' }];
        game.equipment = new Map([['/item_locations/pouch', { itemHrid: '/items/pouch', enhancementLevel: 0 }]]);
        await draw(forage());
        expect(shown(forage())[1]).toBeCloseTo(bare(forage())[1] - 14.4 * 300);
    });

    test('Artisan gives back a share of the inputs and none of the upgrade item', async () => {
        game.drinks = [{ itemHrid: TEA }];
        const row = await draw(brew());
        // 1000 leaves, a tenth of them saved; 100 bases untouched; 12 cups
        expect(shown(brew())).toEqual(less(brew(), 12 * 500 - 100 * 80, 12 * 600 - 100 * 100));
        expect(totalLine(row).title).toContain(
            `Artisan savings added back (estimated from your loadout): ${short(8000)} patient, ${short(10000)} instant.`
        );
        expect(row.textContent).toContain(`~Artisan savings+${short(8000)}/+${short(10000)}`);
        expect(row.textContent).toContain('Leaf×1,000');
    });

    test('a tea slotted while the panel is open redraws the row', async () => {
        await stats.initialize();
        await stats.loadFights();
        const [row] = drawRows([forage()]);
        game.drinks = [{ itemHrid: '/items/tea_a' }];
        const [, onDrinks] = dataManager.on.mock.calls.find(([event]) => event === 'consumables_updated');
        onDrinks({});
        expect(hourly(row).title).toContain('Teas');
        stats.cleanup();
    });
});

describe('the calibration profit', () => {
    test('takes none of the running costs', async () => {
        game.drinks = [{ itemHrid: TEA }];
        game.sessions = [fight()];
        // Optional so this also runs against the code from before the running costs
        await stats.loadFights?.();
        const brewing = fly({ actionHrid: BREW, actionCount: 100, drops: { '/items/brew::0': 100 } });
        stats.currentLootLogData = [fly(), brewing];
        expect(stats.calculateProfit(fly(), { fullChests: true })).toMatchObject({ askCost: 0, bidCost: 0 });
        expect(stats.calculateProfit(brewing, { artisanBonus: 0.1, fullChests: true })).toMatchObject({
            askCost: 900 * 100 + 100 * 2000,
            bidCost: 900 * 80 + 100 * 1500,
        });
    });
});
