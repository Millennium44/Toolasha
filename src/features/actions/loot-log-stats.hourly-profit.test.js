/** @vitest-environment happy-dom */

/**
 * Profit per hour on every loot log run, alchemy included, drawn through the real row path from entries in the
 * shape `loot_log_updated` sends (input and catalyst named by hash, drops keyed `hrid::level`).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({ prices: {}, items: {}, actions: {}, ironCow: false, conservation: 0, capes: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_GOLD: '#gold',
        COLOR_PROFIT: '#profit',
        COLOR_LOSS: '#loss',
        COLOR_INFO: '#info',
        getSetting: vi.fn((key) => key === 'lootLogStats' || key === 'lootLogEnhancingCost'),
        getSettingValue: vi.fn((key, fallback) => fallback),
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
        getInitClientData: vi.fn(() => ({ actionDetailMap: {} })),
        getCurrentCharacterId: vi.fn(() => 'c1'),
        getCurrentCharacterGameMode: vi.fn(() => (game.ironCow ? 'ironcow' : 'standard')),
    },
}));
vi.mock('../../utils/action-context.js', async (importOriginal) => ({
    ...(await importOriginal()),
    // The alchemy gear, carrying its belt's talisman share the way dataManager attaches it
    resolveActionContext: vi.fn(() => {
        const equipment = new Map();
        attachTalismanBonuses(equipment, { noncombat: { conservation: game.conservation }, combat: {} });
        return { equipment, drinks: [] };
    }),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPrices: vi.fn((hrid, level = 0) => game.prices[`${hrid}::${level}`] ?? null),
}));
// The assumed cape value itself is the enhancement tree's business; here each cape has a set figure or none
vi.mock('../enhancement/untradable-cape-value.js', () => ({
    getUntradableCapeValue: vi.fn((hrid) => (game.capes[hrid] ? { value: game.capes[hrid], partial: false } : null)),
}));
vi.mock('./loot-log-history.js', () => ({ default: { _load: async () => [] } }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: false } }));

const { default: config } = await import('../../core/config.js');
const { LootLogStats, buildLootLogSummaryText } = await import('./loot-log-stats.js');
const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
const { readAlchemyRun } = await import('./loot-log-alchemy.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { AFTER_PATCH } = await import('../../__fixtures__/wire/patch-tables.js');

const hash = (hrid, level = 0) => `1000::/item_locations/inventory::${hrid}::${level}`;
const item = (name, extra = {}) => ({ name, isTradable: true, ...extra });
const CAT = '/items/catalyst_of_transmutation';
const net = (price) => Math.floor(price * (1 - MARKET_TAX));

/** A two-minute transmute: 37 attempts, 19 successes, 2 of them handing the input back */
const transmute = (extra = {}) => ({
    characterActionId: 1,
    actionHrid: '/actions/alchemy/transmute',
    difficultyTier: 0,
    startTime: '2026-12-29T00:44:00.000Z',
    endTime: '2026-12-29T00:46:00.000Z',
    actionCount: 37,
    primaryItemHash: hash('/items/bash'),
    secondaryItemHash: hash(CAT),
    partyId: 0,
    drops: { '/items/alchemy_essence::0': 1, '/items/drain::0': 17, '/items/bash::0': 2 },
    xpGains: {},
    ...extra,
});

let stats;
beforeEach(() => {
    config.getSetting.mockImplementation((key) => key === 'lootLogStats' || key === 'lootLogEnhancingCost');
    game.ironCow = false;
    game.conservation = 0;
    game.actions = {};
    game.capes = {};
    game.items = {
        '/items/bash': item('Bash', {
            sellPrice: 1000,
            itemLevel: 40,
            alchemyDetail: {
                bulkMultiplier: 1,
                isCoinifiable: true,
                transmuteDropTable: [
                    { itemHrid: '/items/drain', dropRate: 0.8, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/bash', dropRate: 0.2, minCount: 1, maxCount: 1 },
                ],
            },
        }),
        '/items/milk': item('Milk', {
            itemLevel: 20,
            alchemyDetail: {
                bulkMultiplier: 2,
                decomposeItems: [{ itemHrid: '/items/milking_essence', count: 10 }],
                unrefineDetail: { baseItemHrid: '/items/base' },
            },
        }),
        '/items/drain': item('Drain'),
        '/items/base': item('Base'),
        '/items/milking_essence': item('Milking Essence'),
        '/items/alchemy_essence': item('Alchemy Essence'),
        [CAT]: item('Catalyst Of Transmutation'),
    };
    game.prices = {
        '/items/bash::0': { ask: 1000, bid: 900 },
        '/items/drain::0': { ask: 5000, bid: 4000 },
        '/items/alchemy_essence::0': { ask: 100, bid: 90 },
        '/items/milk::0': { ask: 50, bid: 40 },
        '/items/milking_essence::0': { ask: 30, bid: 20 },
        '/items/base::0': { ask: 800, bid: 700 },
        [`${CAT}::0`]: { ask: 200, bid: 150 },
    };
    stats = new LootLogStats();
});
afterEach(() => {
    stats.timerRegistry.clearAll();
    document.body.innerHTML = '';
});

/** A native loot log row: action, start time, duration */
const drawNative = (entry) => {
    const row = document.createElement('div');
    row.className = 'LootLogPanel_actionLoot__32gl_';
    row.innerHTML = '<div>Action</div><div>Start Time</div><div>Duration</div>';
    document.body.appendChild(row);
    stats.currentLootLogData = [entry];
    stats.processLootLogElement(row, 0, 1);
    return row;
};
const hourly = (row) => row.querySelector('.mwi-loot-log-hour-profit');
const perHour = (ask, bid, seconds) => [(ask * 3600) / seconds, (bid * 3600) / seconds];
const profitOf = (entry) => {
    const profit = stats.calculateProfit(entry);
    return [profit.askProfit, profit.bidProfit];
};

/** Coin fee of a transmute: max(50, sellPrice / 5) per attempt */
const FEE = 200 * 37;

describe('transmute', () => {
    test('charges attempts less returns, one catalyst per success and the coin fee', () => {
        // 35 copies used; 19 successes (17 drains, 2 returns); returns are not revenue
        expect(profitOf(transmute())).toEqual([
            17 * net(5000) + net(100) - (35 * 1000 + 19 * 200 + FEE),
            17 * net(4000) + net(90) - (35 * 900 + 19 * 150 + FEE),
        ]);
    });

    test('draws profit per hour above daily output in one block, as the only profit line', () => {
        const row = drawNative(transmute());
        const rates = row.querySelector('.mwi-loot-log-rates');
        expect([...rates.children].map((el) => el.className)).toEqual([
            'mwi-loot-log-hour-profit',
            'mwi-loot-log-day-value',
        ]);
        expect(hourly(row).textContent).toMatch(/^Hourly Profit: -?[\d.]+[KM]?\/-?[\d.]+[KM]? \(at this rate\)$/);
        expect(hourly(row).title).toContain('Run total');
        expect(hourly(row).title).toContain('too short to be a rate');
        expect(row.querySelector('.mwi-loot-log-value').textContent).not.toContain('Profit');
        expect(row.querySelector('.mwi-loot-log-value').textContent).toContain('Inputs consumed');
        expect(row.querySelector('.mwi-loot-log-value').textContent).toContain('Bash (after 2 returned)×35');
    });

    test('ten minutes or more drops the "at this rate"', () => {
        const row = drawNative(transmute({ endTime: '2026-12-29T00:54:00.000Z' }));
        expect(hourly(row).textContent).toMatch(/^Hourly Profit: [^(]+$/);
    });

    test('a run that only failed still shows its loss', () => {
        const row = drawNative(transmute({ actionCount: 1, drops: {}, secondaryItemHash: hash(CAT) }));
        expect(hourly(row).textContent).toContain(`-${(((1000 + 200) * 30) / 1000).toFixed(1)}K`);
    });

    test('a catalyst that also drops is revenue and only the successes are spent', () => {
        game.items['/items/bash'].alchemyDetail.transmuteDropTable.push({ itemHrid: CAT, minCount: 1, maxCount: 1 });
        const [ask] = profitOf(transmute({ drops: { [`${CAT}::0`]: 3 } }));
        expect(ask).toBe(3 * net(200) - (37 * 1000 + 3 * 200 + FEE));
    });

    test('transmuting the catalyst itself counts its returns once', () => {
        game.items[CAT] = item('Catalyst', {
            sellPrice: 10,
            alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: [{ itemHrid: CAT, minCount: 1, maxCount: 1 }] },
        });
        const [ask] = profitOf(transmute({ actionCount: 10, primaryItemHash: hash(CAT), drops: { [`${CAT}::0`]: 4 } }));
        expect(ask).toBe(-(6 * 200 + 4 * 200 + 50 * 10));
    });

    test('with no catalyst none is charged', () => {
        const [ask] = profitOf(transmute({ secondaryItemHash: '' }));
        expect(ask).toBe(17 * net(5000) + net(100) - (35 * 1000 + FEE));
    });

    test('a copy returned at another level is not the same item', () => {
        game.prices['/items/bash::5'] = { ask: 9000, bid: 8000 };
        const [ask] = profitOf(transmute({ primaryItemHash: hash('/items/bash', 5), secondaryItemHash: '' }));
        expect(ask).toBe(17 * net(5000) + net(100) + 2 * net(1000) - (37 * 9000 + FEE));
    });

    test('a worn Conservation marks the profit as at least, and says why', () => {
        game.conservation = 0.05;
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toContain('Profit: ≥ ');
        expect(hourly(row).title).toContain('Conservation');
    });

    test('an Iron Cow pays no market tax', () => {
        game.ironCow = true;
        const [ask] = profitOf(transmute({ secondaryItemHash: '' }));
        expect(ask).toBe(17 * 5000 + 100 - (35 * 1000 + FEE));
    });
});

describe('the other alchemy actions', () => {
    test('coinify: coins untaxed, no fee, a catalyst per coin payment', () => {
        const entry = transmute({
            actionHrid: '/actions/alchemy/coinify',
            actionCount: 5,
            drops: { '/items/coin::0': 20000 },
        });
        expect(profitOf(entry)).toEqual([20000 - (5 * 1000 + 4 * 200), 20000 - (5 * 900 + 4 * 150)]);
    });

    test('decompose: bulk multiplier, level-priced fee, successes from the output', () => {
        const entry = transmute({
            actionHrid: '/actions/alchemy/decompose',
            actionCount: 25,
            primaryItemHash: hash('/items/milk'),
            drops: { '/items/milking_essence::0': 280 },
        });
        const fee = (10 + 20) * 5 * 2 * 25;
        expect(profitOf(entry)[0]).toBe(280 * net(30) - (50 * 50 + 14 * 200 + fee));
    });

    test('unrefine: the input and the fee, no catalyst', () => {
        const entry = transmute({
            actionHrid: '/actions/alchemy/unrefine',
            actionCount: 3,
            primaryItemHash: hash('/items/milk'),
            drops: { '/items/base::0': 6 },
        });
        expect(profitOf(entry)[0]).toBe(6 * net(800) - (6 * 50 + (10 + 20) * 5 * 2 * 3));
    });
});

describe('what cannot be known', () => {
    test.each([
        ['no item named', { primaryItemHash: '' }, 'which item'],
        ['an item the data does not describe', { primaryItemHash: hash('/items/gone') }, 'how much'],
        ['no completed action', { actionCount: 0 }, 'No completed action'],
    ])('%s reads as a dash that says why', (_name, extra, why) => {
        const row = drawNative(transmute(extra));
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(hourly(row).title).toContain(why);
    });

    test('a catalyst on an enhanced item that only yields essence has unknown successes', () => {
        game.items['/items/milk'].alchemyDetail.decomposeItems = [{ itemHrid: '/items/enhancing_essence', count: 1 }];
        const row = drawNative(
            transmute({ actionHrid: '/actions/alchemy/decompose', primaryItemHash: hash('/items/milk', 3) })
        );
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(hourly(row).title).toContain('catalysts used are unknown');
    });

    test('a run with no duration has no rate', () => {
        const row = drawNative(transmute({ endTime: '2026-12-29T00:44:00.000Z' }));
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(hourly(row).title).toContain('no duration');
    });

    test('an unpriced input marks the profit, per side', () => {
        game.prices['/items/bash::0'] = { ask: null, bid: 900 };
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toMatch(/^Hourly Profit: ~[^/]+\/[^~]+/);
        expect(hourly(row).title).toContain('An input has no price');
    });

    test('an unpriced output makes the profit a minimum', () => {
        delete game.prices['/items/drain::0'];
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toContain('Profit: ≥ ');
    });
});

describe('the other runs', () => {
    test.each([
        ['crafting', '/actions/crafting/plank', [{ itemHrid: '/items/bash', count: 2 }]],
        ['gathering', '/actions/milking/cow', undefined],
    ])('%s: the hourly figure is a twenty-fourth of the old daily one', (_n, hrid, inputs) => {
        game.actions[hrid] = { hrid, inputItems: inputs };
        const entry = transmute({
            actionHrid: hrid,
            actionCount: 10,
            primaryItemHash: '',
            secondaryItemHash: '',
            drops: { '/items/drain::0': 30 },
        });
        const [ask, bid] = profitOf(entry);
        const [hourAsk, hourBid] = perHour(ask, bid, 120);
        const row = drawNative(entry);
        expect(hourAsk).toBeCloseTo((ask * 86400) / 120 / 24);
        expect(hourly(row).textContent).toBe(
            `Hourly Profit: ${(hourAsk / 1e6).toFixed(1)}M/${(hourBid / 1e6).toFixed(1)}M (at this rate)`
        );
        // The run total keeps its own line under Total Value; the hourly one is named apart
        const total = [...row.querySelector('.mwi-loot-log-value').children].find((el) =>
            el.textContent.startsWith('Profit: ')
        );
        expect(total.textContent).toBe(`Profit: ${(ask / 1000).toFixed(1)}K/${(bid / 1000).toFixed(1)}K`);
        expect(hourly(row).title).not.toContain('Run total');
    });

    test('enhancing keeps its own line and gets no hourly one', () => {
        const enhancing = vi.spyOn(stats, 'injectEnhancingSummary');
        const row = drawNative(transmute({ actionHrid: '/actions/enhancing/enhance' }));
        expect(enhancing).toHaveBeenCalledTimes(1);
        expect(row.querySelector('.mwi-loot-log-rates')).toBeNull();
    });

    test('a historical entry draws the same lines', () => {
        const el = stats.renderHistoricalEntry(transmute());
        expect(hourly(el).textContent).toContain('Hourly Profit: ');
        expect(el.querySelectorAll('.mwi-loot-log-hour-profit')).toHaveLength(1);
    });

    test('refreshed prices redraw the row once, and removing the stats leaves nothing', () => {
        delete game.prices['/items/bash::0'];
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toContain('~');
        game.prices['/items/bash::0'] = { ask: 1000, bid: 900 };
        expect(stats.missingPricesMoved()).toBe(true);
        stats.repriceStampedRows();
        expect(row.querySelectorAll('.mwi-loot-log-rates')).toHaveLength(1);
        expect(hourly(row).textContent).not.toContain('~');
        stats.removeStatsOverlays();
        expect(row.querySelector('.mwi-loot-log-rates')).toBeNull();
    });

    test('a new run moves every entry one row down, and each row then shows its own figures', () => {
        // The game adds the new run at the top and keeps the rows, so each row now holds the entry that was above it
        const older = transmute({ endTime: '2026-12-29T00:45:15.000Z', actionCount: 3 });
        const newer = transmute({
            startTime: '2026-12-29T00:50:00.000Z',
            endTime: '2026-12-29T00:51:10.000Z',
            actionCount: 20,
        });
        const row = drawNative(older);
        const avgTime = () => [...row.querySelectorAll('.mwi-loot-log-avgtime')].map((el) => el.textContent);
        expect(avgTime()).toEqual(['⏱25.00s']);

        stats.currentLootLogData = [newer];
        stats.processVisibleRows();
        expect(avgTime()).toEqual(['⏱3.50s']);
        const [ask, bid] = profitOf(newer);
        const [hourAsk, hourBid] = perHour(ask, bid, 70);
        const short = (n) => `${(n / 1e6).toFixed(1)}M`;
        expect(hourly(row).textContent).toBe(`Hourly Profit: ${short(hourAsk)}/${short(hourBid)} (at this rate)`);
        expect(row.querySelectorAll('.mwi-loot-log-rates')).toHaveLength(1);
        // On the duration line, not inside the block above it
        expect(row.children[2].querySelector('.mwi-loot-log-rates')).not.toBeNull();
    });

    test.each([true, false])('a row that now holds an enhancing run drops the old figures (summary on: %s)', (on) => {
        config.getSetting.mockImplementation((key) => key === 'lootLogStats' || (on && key === 'lootLogEnhancingCost'));
        const row = drawNative(transmute());
        expect(hourly(row)).not.toBeNull();
        stats.currentLootLogData = [
            transmute({ actionHrid: '/actions/enhancing/enhance', endTime: '2026-12-29T00:47:00.000Z' }),
        ];
        stats.processVisibleRows();
        expect(
            row.querySelector('[class*="mwi-loot-log-value"], .mwi-loot-log-avgtime, .mwi-loot-log-rates')
        ).toBeNull();

        // And back: an enhancing line left on the row goes when another run takes it
        const line = document.createElement('div');
        line.className = 'mwi-loot-log-enhancing';
        row.children[1].appendChild(line);
        stats.currentLootLogData = [transmute()];
        stats.processVisibleRows();
        expect(row.querySelector('.mwi-loot-log-enhancing')).toBeNull();
        expect(hourly(row)).not.toBeNull();
    });

    test('the copy button writes the run total the hourly line is made from', async () => {
        const writeText = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        const row = drawNative(transmute({ secondaryItemHash: '' }));

        row.querySelector('.mwi-loot-log-copy').click();
        await vi.waitFor(() => expect(writeText).toHaveBeenCalled());

        // 17 drains and an essence after tax, less 35 inputs and the fee
        const ask = 17 * net(5000) + net(100) - (35 * 1000 + FEE);
        expect(writeText.mock.calls[0][0]).toContain(`Profit: ${(ask / 1000).toFixed(1)}K/`);
        expect(hourly(row).textContent).toContain(`Hourly Profit: ${((ask * 30) / 1e6).toFixed(1)}M/`);
    });
});

describe('items nobody can sell', () => {
    // The game leaves `isTradable` off untradable gear
    const cape = (name, extra = {}) => ({ name, equipmentDetail: { type: '/equipment_types/back' }, ...extra });
    beforeEach(() => {
        game.items['/items/cape_refined'] = cape('Cape ★', {
            itemLevel: 90,
            alchemyDetail: {
                bulkMultiplier: 1,
                unrefineDetail: { baseItemHrid: '/items/cape' },
                transmuteDropTable: [
                    { itemHrid: '/items/drain', minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/cape_refined', minCount: 1, maxCount: 1 },
                ],
            },
        });
        game.items['/items/cape'] = cape('Cape');
        game.items['/items/relic'] = {
            name: 'Relic',
            alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: [{ itemHrid: '/items/drain', minCount: 1 }] },
        };
        game.capes = { '/items/cape_refined': 500_000, '/items/cape': 400_000 };
    });
    const unrefine = () =>
        transmute({
            actionHrid: '/actions/alchemy/unrefine',
            actionCount: 1,
            primaryItemHash: hash('/items/cape_refined'),
            secondaryItemHash: '',
            drops: { '/items/cape::0': 1, '/items/drain::0': 2 },
        });
    const fee = (10 + 90) * 5;

    test('an Unrefine counts both capes at the assumed value, untaxed, marked as an estimate', () => {
        const [ask] = profitOf(unrefine());
        expect(ask).toBe(400_000 + 2 * net(5000) - (500_000 + fee));
        const row = drawNative(unrefine());
        expect(hourly(row).textContent).toContain('Profit: ~');
        expect(hourly(row).title).toContain('cannot be sold');
        expect(row.querySelector('.mwi-loot-log-value > span').textContent).toContain('~');
    });

    test('a cape transmute costs the cape at the assumed value and does not count its return', () => {
        const entry = transmute({
            actionCount: 3,
            primaryItemHash: hash('/items/cape_refined'),
            secondaryItemHash: '',
            drops: { '/items/cape_refined::0': 2, '/items/drain::0': 1 },
        });
        expect(profitOf(entry)[0]).toBe(net(5000) - (500_000 + 50 * 3));
        expect(hourly(drawNative(entry)).title).toContain('cannot be sold');
    });

    test('a transmute waiting for its cape value redraws once the value turns up', () => {
        delete game.capes['/items/cape_refined'];
        const row = drawNative(
            transmute({
                primaryItemHash: hash('/items/cape_refined'),
                secondaryItemHash: '',
                drops: { '/items/drain::0': 1 },
            })
        );
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(stats.missingPricesMoved()).toBe(false);
        game.capes['/items/cape_refined'] = 500_000;
        expect(stats.missingPricesMoved()).toBe(true);
        stats.repriceStampedRows();
        expect(hourly(row).textContent).toContain('Hourly Profit: ');
    });

    test.each([
        ['a returned cape', { '/items/cape': 0 }, unrefine],
        ['a consumed cape', { '/items/cape_refined': 0 }, unrefine],
        [
            'an untradable input that is no cape',
            {},
            () => transmute({ primaryItemHash: hash('/items/relic'), secondaryItemHash: '' }),
        ],
    ])('%s with no assumed value reads as a dash naming it', (_n, capes, entry) => {
        Object.assign(game.capes, capes);
        const row = drawNative(entry());
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(hourly(row).title).toContain('no assumed value');
    });
});

describe('a transmute output that is also a bonus drop', () => {
    const table = AFTER_PATCH.itemDetailMap['/items/cheesesmithing_essence'];
    const OWN = '/items/cheesesmithing_essence';
    beforeEach(() => {
        game.items[OWN] = table;
        for (const { itemHrid } of table.alchemyDetail.transmuteDropTable) {
            game.items[itemHrid] ??= item(itemHrid);
            game.prices[`${itemHrid}::0`] = { ask: 100, bid: 90 };
        }
    });
    // 70 successes on the other outputs, 10 each
    const run = (essence, extra = {}) =>
        transmute({
            actionCount: 100,
            primaryItemHash: hash(OWN),
            drops: { '/items/milking_essence::0': 700, '/items/alchemy_essence::0': essence },
            ...extra,
        });
    const charged = (entry) => stats.calculateProfit(entry).inputs.find((line) => line.hrid === CAT).count;

    test('marks the profit as an estimate when the bonus drops could hide a success', () => {
        const row = drawNative(run(10));
        expect(hourly(row).textContent).toContain('Profit: ~');
        expect(hourly(row).title).toContain('catalysts used are an estimate');
    });

    test('keeps the estimate near what the other outputs imply, not every bonus essence', () => {
        // 70 successes on nine tenths of the table imply about 8 on the essence row, not 30
        const drops = { '/items/milking_essence::0': 700, '/items/alchemy_essence::0': 300 };
        expect(charged(run(0, { drops }))).toBe(78);
    });

    test('is exact, and unmarked, when the essence is less than one success', () => {
        expect(charged(run(9))).toBe(70);
        expect(hourly(drawNative(run(9))).textContent).not.toContain('~');
    });

    test('is exact when every attempt is accounted for by the other outputs', () => {
        const entry = run(10, { actionCount: 70 });
        expect(charged(entry)).toBe(70);
        expect(hourly(drawNative(entry)).textContent).not.toContain('~');
    });

    test('changes nothing with no catalyst', () => {
        const row = drawNative(run(10, { secondaryItemHash: '' }));
        expect(hourly(row).textContent).not.toContain('~');
    });
});

describe('what each hover says', () => {
    test('Conservation alone: its own words, worn now, and none of the missing-price text', () => {
        game.conservation = 0.05;
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toContain('Profit: ≥ ');
        expect(hourly(row).title).toContain('worn now');
        expect(hourly(row).title).not.toContain('no price');
        expect(hourly(row).title).toContain('a run that ran out of them cost less');
    });

    test('Conservation with a missing price says both', () => {
        game.conservation = 0.05;
        game.prices['/items/bash::0'] = { ask: null, bid: null };
        const row = drawNative(transmute());
        expect(hourly(row).textContent).toContain('Profit: ~');
        expect(hourly(row).title).toContain('An input has no price');
        expect(hourly(row).title).toContain('worn now');
    });

    test('the chat and copy text carry no Conservation mark', () => {
        game.conservation = 0.05;
        const entry = transmute();
        const text = buildLootLogSummaryText(entry, {
            itemInfo: (hrid) => stats.resolveItemPricing(hrid),
            actionName: () => 'Transmute',
            profit: stats.calculateProfit(entry),
        });
        expect(text).toMatch(/Profit: -?\d/);
    });

    test('a combat run says what it does not take off', () => {
        game.actions['/actions/combat/fly'] = { hrid: '/actions/combat/fly' };
        const row = drawNative(transmute({ actionHrid: '/actions/combat/fly' }));
        expect(hourly(row).title).toContain('Food, drinks and keys are not taken off');
    });
});

describe('runs read from a real log, against what the Alchemy History counted for them', () => {
    const rows = (hrids) => hrids.map((itemHrid) => ({ itemHrid, minCount: 1, maxCount: 1 }));
    test.each([
        [
            'precision',
            { actionCount: 52, drops: { essence: 3, berserk: 6, affinity: 8, precision: 10, taunt: 5, toughness: 4 } },
            { used: 42, catalysts: 33 },
        ],
        ['watcher', { actionCount: 7, drops: { goggles: 1, glass: 2 } }, { used: 7, catalysts: 3 }],
    ])('%s', (input, run, expected) => {
        const table = rows(
            ['berserk', 'affinity', 'precision', 'taunt', 'toughness', 'goggles', 'glass']
                .filter((name) => name !== 'watcher')
                .map((name) => `/items/${name}`)
        );
        const read = readAlchemyRun(
            {
                actionHrid: '/actions/alchemy/transmute',
                actionCount: run.actionCount,
                primaryItemHash: hash(`/items/${input}`),
                secondaryItemHash: hash(CAT),
                drops: Object.fromEntries(
                    Object.entries(run.drops).map(([name, count]) => [
                        name === 'essence' ? '/items/alchemy_essence::0' : `/items/${name}::0`,
                        count,
                    ])
                ),
            },
            () => ({ alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: table } })
        );
        expect(read).toMatchObject(expected);
    });
});
