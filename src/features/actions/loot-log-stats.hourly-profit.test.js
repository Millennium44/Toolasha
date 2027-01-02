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
const { LootLogStats, buildLootLogSummaryText, buildLootLogChatLine } = await import('./loot-log-stats.js');
const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
const { readAlchemyRun } = await import('./loot-log-alchemy.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { formatLargeNumber } = await import('../../utils/formatters.js');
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
const daily = (row) => row.querySelector('.mwi-loot-log-day-profit');
const perHour = (ask, bid, seconds) => [(ask * 3600) / seconds, (bid * 3600) / seconds];
const profitOf = (entry) => {
    const profit = stats.calculateProfit(entry);
    return [profit.askProfit, profit.bidProfit];
};

/** The patient and instant figures a line shows: inputs bought on the other side of the book from the sales */
const shownOf = (entry) => {
    const profit = stats.calculateProfit(entry);
    return [profit.askRevenue - profit.bidCost, profit.bidRevenue - profit.askCost];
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

    test('draws the profit of the run under total value, and profit per hour above daily output in one block', () => {
        const row = drawNative(transmute());
        const rates = row.querySelector('.mwi-loot-log-rates');
        expect([...rates.children].map((el) => el.className)).toEqual([
            'mwi-loot-log-hour-profit',
            'mwi-loot-log-day-value',
            'mwi-loot-log-day-profit',
        ]);
        expect(hourly(row).textContent).toMatch(/^Hourly Profit: -?[\d.]+[KM]?\/-?[\d.]+[KM]? \(at this rate\)$/);
        expect(hourly(row).title).toContain('After market tax and what was used.');
        expect(hourly(row).title).toContain('too short to be a rate');
        const total = [...row.querySelector('.mwi-loot-log-value').children].find((el) =>
            el.textContent.startsWith('Profit: ')
        );
        expect(total.textContent).toMatch(/^Profit: -?[\d.]+[KM]?\/-?[\d.]+[KM]?$/);
        expect(total.title).toContain('After market tax and what was used.');
        expect(total.title).toContain('One catalyst is counted per success');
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

    test('a run that dropped nothing draws its loss under total value', () => {
        const row = drawNative(transmute({ actionCount: 1, drops: {} }));
        const value = row.querySelector('.mwi-loot-log-value');
        expect(value.textContent).toContain('Total Value: —');
        // One bash, one catalyst-free failure and the fee: patient buys at the bid, instant at the ask
        const total = [...value.children].find((el) => el.textContent.startsWith('Profit: '));
        expect(total.textContent).toBe(
            `Profit: -${formatLargeNumber(900 + 200, 1)}/-${formatLargeNumber(1000 + 200, 1)}`
        );
        expect(total.title).toContain('After market tax and what was used.');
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
        expect(daily(row).textContent).toBe('Daily Profit: —');
        expect(daily(row).title).toContain('no duration');
    });

    test('an unpriced input marks the profit, per side', () => {
        game.prices['/items/bash::0'] = { ask: null, bid: 900 };
        const row = drawNative(transmute());
        // The ask-priced input cost belongs to the instant (second) figure
        expect(hourly(row).textContent).toMatch(/^Hourly Profit: [^~/]+\/~/);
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
        const [ask, bid] = shownOf(entry);
        const [hourAsk, hourBid] = perHour(ask, bid, 120);
        const row = drawNative(entry);
        expect(hourAsk).toBeCloseTo((ask * 86400) / 120 / 24);
        expect(hourly(row).textContent).toBe(
            `Hourly Profit: ${(hourAsk / 1e6).toFixed(1)}M/${(hourBid / 1e6).toFixed(1)}M (at this rate)`
        );
        // A day of the same rate, under the output before costs
        expect(daily(row).textContent).toBe(
            `Daily Profit: ${((hourAsk * 24) / 1e6).toFixed(1)}M/${((hourBid * 24) / 1e6).toFixed(1)}M (at this rate)`
        );
        expect(
            [...row.querySelector('.mwi-loot-log-rates').children].map((el) => el.textContent.split(':')[0])
        ).toEqual(['Hourly Profit', 'Daily Output', 'Daily Profit']);
        expect(daily(row).title).toContain('too short to be a rate');
        // The run total keeps its own line under Total Value; the hourly one is named apart
        const total = [...row.querySelector('.mwi-loot-log-value').children].find((el) =>
            el.textContent.startsWith('Profit: ')
        );
        expect(total.textContent).toBe(`Profit: ${(ask / 1000).toFixed(1)}K/${(bid / 1000).toFixed(1)}K`);
        expect(total.title).not.toContain('After market tax and what was used');
        expect(hourly(row).title).not.toContain('After market tax and what was used');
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
        const [ask, bid] = shownOf(newer);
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
        const ask = 17 * net(5000) + net(100) - (35 * 900 + FEE);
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

    test('a combat run with no fight record says food is not counted', () => {
        game.actions['/actions/combat/fly'] = { hrid: '/actions/combat/fly' };
        const row = drawNative(transmute({ actionHrid: '/actions/combat/fly' }));
        expect(hourly(row).title).toContain('Food and drinks are not counted');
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

describe('patient, instant and your price settings', () => {
    const PLANK = '/actions/crafting/plank';
    const fmt = (value) => formatLargeNumber(value, 1);
    let settings;

    beforeEach(() => {
        settings = {};
        // Colors the DOM keeps, unlike the file's placeholder names
        Object.assign(config, { COLOR_PROFIT: '#00ff00', COLOR_LOSS: '#ff0000', COLOR_GOLD: '#ffaa00' });
        config.getSettingValue.mockImplementation((key, fallback) => settings[key] ?? fallback);
        // Far apart, so the four pairings of a revenue side with a cost side are all different
        game.prices['/items/bash::0'] = { ask: 1000, bid: 100 };
        game.prices['/items/drain::0'] = { ask: 5000, bid: 1000 };
        game.prices['/items/alchemy_essence::0'] = { ask: 100, bid: 10 };
        game.prices[`${CAT}::0`] = { ask: 200, bid: 20 };
        game.actions[PLANK] = {
            hrid: PLANK,
            inputItems: [
                { itemHrid: '/items/bash', count: 2 },
                { itemHrid: '/items/coin', count: 5 },
            ],
        };
    });
    afterEach(() => {
        config.getSettingValue.mockImplementation((key, fallback) => fallback);
        Object.assign(config, { COLOR_PROFIT: '#profit', COLOR_LOSS: '#loss', COLOR_GOLD: '#gold' });
    });

    const craft = (extra = {}) =>
        transmute({
            actionHrid: PLANK,
            actionCount: 10,
            primaryItemHash: '',
            secondaryItemHash: '',
            drops: { '/items/drain::0': 3, '/items/coin::0': 40 },
            ...extra,
        });
    /** The four run figures, from the book: revenue side then cost side */
    const craftFigures = () => {
        const revenue = { ask: 3 * net(5000) + 40, bid: 3 * net(1000) + 40 };
        const cost = { ask: 20 * 1000 + 50, bid: 20 * 100 + 50 };
        return (sell, buy) => revenue[sell] - cost[buy];
    };
    const alchemyFigures = () => {
        const revenue = { ask: 17 * net(5000) + net(100), bid: 17 * net(1000) + net(10) };
        const cost = { ask: 35 * 1000 + 19 * 200 + FEE, bid: 35 * 100 + 19 * 20 + FEE };
        return (sell, buy) => revenue[sell] - cost[buy];
    };
    const totalLine = (row) =>
        [...row.querySelector('.mwi-loot-log-value').children].find((el) => el.textContent.startsWith('Profit: '));
    const copied = async (row) => {
        const writeText = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        row.querySelector('.mwi-loot-log-copy').click();
        await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
        return writeText.mock.calls[0][0];
    };
    const chat = (entry) =>
        buildLootLogChatLine(entry, {
            itemInfo: (hrid) => stats.resolveItemPricing(hrid),
            actionName: () => 'X',
            profit: stats.calculateProfit(entry),
        });
    const hover = (patient, instant, own) =>
        `Patient (list what you sell, buy with your own offers): ${patient}. ` +
        `Instant (sell to buy offers, buy at the sell price): ${instant}. Your price settings: ${own}.`;

    test('the calculator fields keep their meaning', () => {
        const at = craftFigures();
        const profit = stats.calculateProfit(craft());
        expect([profit.askProfit, profit.bidProfit]).toEqual([at('ask', 'ask'), at('bid', 'bid')]);
    });

    test('a production run: every shown pair is patient then instant', async () => {
        const at = craftFigures();
        const patient = at('ask', 'bid');
        const instant = at('bid', 'ask');
        const run = `${fmt(patient)}/${fmt(instant)}`;
        const row = drawNative(craft());

        expect(hourly(row).textContent).toBe(`Hourly Profit: ${fmt(patient * 30)}/${fmt(instant * 30)} (at this rate)`);
        expect(totalLine(row).textContent).toBe(`Profit: ${run}`);
        // Nothing set: the settings mode reads as the pricing default, ask on both sides
        expect(totalLine(row).title).toBe(hover(fmt(patient), fmt(instant), fmt(at('ask', 'ask'))));
        expect(hourly(row).title).toContain(hover(fmt(patient * 30), fmt(instant * 30), fmt(at('ask', 'ask') * 30)));
        expect(await copied(row)).toContain(`Profit: ${run}`);
        expect(chat(craft())).toContain(`profit ${run}`);
    });

    test('an alchemy run with returned copies: hourly, run total, copy and chat agree', async () => {
        const at = alchemyFigures();
        const run = `${fmt(at('ask', 'bid'))}/${fmt(at('bid', 'ask'))}`;
        const row = drawNative(transmute());

        expect(hourly(row).textContent).toBe(
            `Hourly Profit: ${fmt(at('ask', 'bid') * 30)}/${fmt(at('bid', 'ask') * 30)} (at this rate)`
        );
        expect(totalLine(row).textContent).toBe(`Profit: ${run}`);
        expect(await copied(row)).toContain(`Profit: ${run}`);
        expect(chat(transmute())).toContain(`profit ${run}`);
    });

    test.each([
        ['conservative', 'bid', 'ask'],
        ['hybrid', 'ask', 'ask'],
        ['optimistic', 'ask', 'bid'],
        ['patientBuy', 'bid', 'bid'],
    ])('your price settings, %s: one figure, sold at %s and bought at %s', async (mode, sell, buy) => {
        settings.lootLogProfitPrices = 'settings';
        settings.profitCalc_pricingMode = mode;
        const at = craftFigures();
        const own = at(sell, buy);
        const row = drawNative(craft());

        expect(hourly(row).textContent).toBe(`Hourly Profit: ${fmt(own * 30)} (at this rate)`);
        expect(totalLine(row).textContent).toBe(`Profit: ${fmt(own)}`);
        expect(totalLine(row).title).toBe(hover(fmt(at('ask', 'bid')), fmt(at('bid', 'ask')), fmt(own)));
        expect(totalLine(row).style.color).toBe(own >= 0 ? '#00ff00' : '#ff0000');
        expect(await copied(row)).toContain(`Profit: ${fmt(own)}`);
        expect(chat(craft())).toContain(`profit ${fmt(own)}`);
        expect(chat(craft())).not.toContain(`profit ${fmt(own)}/`);

        const alchemy = drawNative(transmute());
        const value = alchemyFigures()(sell, buy);
        expect(hourly(alchemy).textContent).toBe(`Hourly Profit: ${fmt(value * 30)} (at this rate)`);
        expect(totalLine(alchemy).textContent).toBe(`Profit: ${fmt(value)}`);
    });

    test('the color is red for a patient loss, gold between, green for an instant gain', () => {
        const color = (drops) => {
            document.body.innerHTML = '';
            return totalLine(drawNative(craft({ drops }))).style.color;
        };
        expect(color({ '/items/alchemy_essence::0': 1 })).toBe('#ff0000');
        expect(color({ '/items/drain::0': 3 })).toBe('#ffaa00');
        expect(color({ '/items/drain::0': 30 })).toBe('#00ff00');
    });

    test('an input with no bid marks the patient figure, and only the settings that buy at the bid', () => {
        game.prices['/items/bash::0'] = { ask: 1000, bid: null };
        let row = drawNative(craft());
        expect(totalLine(row).textContent).toMatch(/^Profit: ~[^/~]+\/[^~]+$/);
        expect(totalLine(row).title).toContain('An input has no price');

        settings.lootLogProfitPrices = 'settings';
        for (const [mode, marked] of [
            ['conservative', false],
            ['hybrid', false],
            ['optimistic', true],
            ['patientBuy', true],
        ]) {
            settings.profitCalc_pricingMode = mode;
            document.body.innerHTML = '';
            row = drawNative(craft());
            expect([mode, totalLine(row).textContent.includes('~')]).toEqual([mode, marked]);
            // The patient figure in the hover stays marked whichever one is shown
            expect(totalLine(row).title).toContain('with your own offers): ~');
        }
    });

    test('an input with no ask marks the instant figure', () => {
        game.prices['/items/bash::0'] = { ask: null, bid: 100 };
        const row = drawNative(craft());
        expect(totalLine(row).textContent).toMatch(/^Profit: [^/~]+\/~[^~]+$/);
        expect(chat(craft())).toMatch(/profit [^/~]+\/~/);
    });

    test('an output with no bid makes the instant figure a minimum', () => {
        game.prices['/items/drain::0'] = { ask: 5000, bid: null };
        const row = drawNative(craft());
        expect(totalLine(row).textContent).toMatch(/^Profit: [^/≥]+\/≥ /);
        expect(totalLine(row).title).toContain('Only the instant (second) figure is short a price.');
    });

    test('a run with no duration has no hourly figure and keeps its run total', () => {
        const at = craftFigures();
        const row = drawNative(craft({ endTime: '2026-12-29T00:44:00.000Z' }));
        expect(hourly(row).textContent).toBe('Hourly Profit: —');
        expect(totalLine(row).textContent).toBe(`Profit: ${fmt(at('ask', 'bid'))}/${fmt(at('bid', 'ask'))}`);
    });

    test('an Iron Cow on one price a side shows the same figure twice, untaxed, as before', () => {
        game.ironCow = true;
        game.prices['/items/bash::0'] = { ask: 100, bid: 100 };
        game.prices['/items/drain::0'] = { ask: 1000, bid: 1000 };
        const value = fmt(3 * 1000 + 40 - (20 * 100 + 50));
        expect(totalLine(drawNative(craft())).textContent).toBe(`Profit: ${value}/${value}`);
    });

    test('changing the setting or the pricing mode redraws the open log', async () => {
        const listeners = {};
        config.onSettingChange.mockImplementation((key, callback) => {
            (listeners[key] ||= []).push(callback);
            return () => {};
        });
        const change = (key, value) => {
            settings[key] = value;
            listeners[key].forEach((callback) => callback(value));
        };
        const at = craftFigures();
        await stats.initialize();
        const row = drawNative(craft());
        expect(totalLine(row).textContent).toContain('/');

        change('lootLogProfitPrices', 'settings');
        expect(totalLine(row).textContent).toBe(`Profit: ${fmt(at('ask', 'ask'))}`);
        change('profitCalc_pricingMode', 'patientBuy');
        expect(totalLine(row).textContent).toBe(`Profit: ${fmt(at('bid', 'bid'))}`);
        expect(hourly(row).textContent).toBe(`Hourly Profit: ${fmt(at('bid', 'bid') * 30)} (at this rate)`);

        stats.cleanup?.();
        stats.disable?.();
        config.onSettingChange.mockImplementation(() => () => {});
    });
});

describe('XP of a run', () => {
    const end = '2026-12-29T00:54:00.000Z'; // ten minutes after the start
    const several = { '/skills/total_level': 3000, '/skills/attack': 1000, '/skills/stamina': 2000 };
    const xpLines = (row) => [...row.querySelectorAll('.mwi-loot-log-xp')];
    const total = (amount) => `XP: ${formatLargeNumber(amount, 1)} total`;
    const rated = (amount) => `${total(amount)}, ${formatLargeNumber(amount * 6, 1)}/hr`;

    test.each([
        ['several skills, total level left out', { xpGains: several, endTime: end }, rated(3000)],
        ['one skill', { xpGains: { '/skills/alchemy': 500 }, endTime: end }, rated(500)],
        ['a run too short for a rate', { xpGains: several }, total(3000)],
        ['no duration', { xpGains: several, endTime: undefined }, total(3000)],
        ['no priced drops', { xpGains: several, endTime: end, drops: {} }, rated(3000)],
        ['no drops at all', { xpGains: several, endTime: end, drops: undefined }, rated(3000)],
        ['enhancing', { xpGains: several, endTime: end, actionHrid: '/actions/enhancing/enhance' }, rated(3000)],
        ['no XP', { xpGains: {}, endTime: end }, null],
    ])('%s', (_name, extra, expected) => {
        const entry = transmute(extra);
        const row = drawNative(entry);
        expect(xpLines(row).map((el) => el.textContent)).toEqual(expected ? [expected] : []);

        // A grown entry is redrawn on the same row, still with one line
        if (!expected) return;
        const grown = { ...entry, xpGains: { '/skills/alchemy': 9000 } };
        stats.currentLootLogData = [grown];
        stats.processLootLogElement(row, 0, 1);
        expect(xpLines(row)).toHaveLength(1);
        expect(xpLines(row)[0].textContent).toContain(total(9000));
    });

    test('hover lists the skills by amount, and the copied text carries the total', () => {
        const entry = transmute({ xpGains: several, endTime: end });
        const title = xpLines(drawNative(entry))[0].title.split('\n');
        expect(title.map((line) => line.split(':')[0])).toEqual(['stamina', 'attack']);
        const text = buildLootLogSummaryText(entry, { itemInfo: () => ({ name: 'x' }), actionName: () => 'Run' });
        expect(text).toContain(rated(3000));
    });
});
