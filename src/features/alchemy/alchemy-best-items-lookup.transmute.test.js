/**
 * @vitest-environment happy-dom
 *
 * The Lookup tab costs its transmute routes with the "Get it by transmuting" calculator, the same one the item
 * dictionary shows: the calculator's lines sit under GET IT, and a transmute row's saving is the calculator's figure.
 * Decompose and coinify rows keep the Lookup's own. The essence tables are the game's (Abyssal, Golem and Twilight
 * Essence transmute at 0.7, ten an action, into the three essences at 0.333333 each).
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: {},
    buy: {},
    sell: {},
    terms: null,
    metrics: null,
    stored: {},
    saved: [],
    priceAsks: [],
    estimated: new Set(),
    listeners: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
        on: (event, handler) => (game.listeners[event] ||= []).push(handler),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => (key in game.stored ? game.stored[key] : fallback),
        set: async (key, value) => {
            game.stored[key] = value;
            game.saved.push([key, value]);
        },
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => ({
        calculateTransmuteAttemptTerms: (hrid, setup) =>
            typeof game.terms === 'function' ? game.terms(hrid, setup) : game.terms,
        calculateTransmuteMetrics: () => game.metrics,
    }),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid, options) => {
        game.priceAsks.push([hrid, options]);
        return { price: game.sell[hrid] ?? null, source: 'book', estimated: game.estimated.has(hrid) };
    },
    onProfitPriceInputsChange: () => {},
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteGoldRate: () => 0,
}));
vi.mock('../../utils/profit-helpers.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveItemPrice: (hrid, options) => {
        game.priceAsks.push([hrid, options]);
        return {
            price: game.buy[hrid] ?? null,
            custom: false,
            missing: !(hrid in game.buy),
            estimated: game.estimated.has(hrid),
        };
    },
    calculatePriceAfterTax: (price) => price * 0.98,
}));

const lookups = vi.hoisted(() => ({ result: null, asked: [] }));
vi.mock('../market/alchemy-lookup.js', () => ({
    default: {
        RETRANSMUTE_ELSE: 'retransmute-else:',
        searchItems: () => [],
        resolveItem: () => null,
        startModeOf: () => 'sell',
        initialModeOf: () => 'sell',
        defaultGoldRate: () => 0,
        lookup: async (hrid, options) => {
            lookups.asked.push([hrid, options.want]);
            return typeof lookups.result === 'function' ? lookups.result(hrid, options) : lookups.result;
        },
    },
}));
vi.mock('../../utils/liquidity-cap.js', () => ({
    liquidityCapEnabled: () => true,
    capProfitRateCached: ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    cachedItemVolume: () => null,
    prefetchLiquidity: async () => {},
}));

const { AlchemyLookupPanel } = await import('./alchemy-best-items-lookup.js');
const { formatKMB } = await import('../../utils/formatters.js');
const { createTransmuteSection, disposeTransmuteSections, loadOpenPref } =
    await import('../abilities/book-transmute-section.js');

const ABYSSAL = '/items/abyssal_essence';
const GOLEM = '/items/golem_essence';
const TWILIGHT = '/items/twilight_essence';
const MAGNET = '/items/magnet';
const ESSENCES = ['abyssal_essence', 'golem_essence', 'twilight_essence'];
const essence = (name) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: ESSENCES.map((n) => ({
            itemHrid: `/items/${n}`,
            dropRate: 0.333333,
            minCount: 1,
            maxCount: 1,
        })),
    },
});
const terms = (hrid, setup) => ({
    successRate: setup?.catalystChoice === 'prime' ? 0.9 : setup?.catalystChoice === 'typeSpecific' ? 0.8 : 0.7,
    actionsPerHour: 360,
    coinCost: 100,
    catalystCostPerAttempt: setup?.catalystChoice === 'prime' ? 10 : setup?.catalystChoice === 'typeSpecific' ? 5 : 0,
    teaCostPerAttempt: 0,
    bulkMultiplier: 10,
    catalystHrid: null,
});

/** A Lookup GET IT row in the shape `computeGetIt` returns */
const row = (actionType, sourceHrid, netSaved, extra = {}) => ({
    actionType,
    sourceHrid,
    netSaved,
    savingPerUnit: netSaved / 25,
    effectiveCost: 100,
    runs: 3,
    seconds: 60,
    extrasValue: 0,
    partlyUnpriced: false,
    heldDiscount: 0,
    held: 0,
    inputBulk: 10,
    lines: [],
    result: { winningCatalystHrid: null },
    ...extra,
});
const lookupResult = (rows, want = 25) => ({
    status: 'ok',
    itemHrid: GOLEM,
    sourceCount: rows.length,
    // The Lookup's buy price is the same Buy price the calculator reads
    getIt: {
        want,
        targetAsk: game.buy[GOLEM],
        buyCost: game.buy[GOLEM] * want,
        rows,
        unpricedSources: 0,
        truncated: false,
    },
    useIt: { actions: [] },
    retransmuteEnabled: true,
    goldPerHour: 0,
});

beforeEach(async () => {
    game.stored = {};
    game.saved = [];
    game.priceAsks = [];
    game.estimated = new Set();
    disposeTransmuteSections();
    await loadOpenPref();
    await loadOpenPref('box');
    game.data = {
        itemDetailMap: {
            [ABYSSAL]: essence('Abyssal Essence'),
            [GOLEM]: essence('Golem Essence'),
            [TWILIGHT]: essence('Twilight Essence'),
            [MAGNET]: { name: 'Magnet' },
        },
    };
    game.buy = { [ABYSSAL]: 100, [TWILIGHT]: 120, [GOLEM]: 400 };
    // The item itself sells too, so the spares an order of whole essences leaves are priced
    game.sell = { [ABYSSAL]: 90, [TWILIGHT]: 110, [GOLEM]: 380 };
    game.terms = terms;
    lookups.asked = [];
    document.body.innerHTML = '';
});

const open = async (rows, want = 25) => {
    lookups.result = (_hrid, options) => lookupResult(rows, options.want);
    const panel = new AlchemyLookupPanel({ heldOf: () => 0, canBuy: () => true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    panel.mount(host);
    panel.want = want;
    panel.root.querySelector('[data-mwi-lookup-want]').value = String(want);
    panel.showItem(GOLEM);
    // The calculator draws in a task of its own, after the page that carries the verdict
    await vi.waitFor(() => {
        expect(panel.root.querySelector('[data-mwi-lookup-verdict]')).not.toBeNull();
        expect(panel.root.querySelector('.bt-best').textContent).not.toBe('');
    });
    return panel;
};
const verdict = (panel) => panel.root.querySelector('[data-mwi-lookup-verdict]').textContent;
const sourceRow = (panel, key) => panel.root.querySelector(`[data-mwi-lookup-source="${key}"]`);
/** The dictionary's own figures for the same item and amount */
const dictionaryFigures = (want) => {
    const dictionary = createTransmuteSection({ targetHrid: GOLEM });
    document.body.appendChild(dictionary.element);
    dictionary.update(want);
    return { dictionary, figures: dictionary.figures() };
};

describe('the Lookup tab and the transmute calculator', () => {
    test("a transmute route shows the calculator's lines, and its saving is the dictionary's figure", async () => {
        // Golem Essence cheap enough that buying wins. The Lookup's own figure for this route (+9,999) is not the
        // one shown: the calculator's is
        game.buy[GOLEM] = 50;
        const panel = await open([row('transmute', ABYSSAL, 9999), row('transmute', TWILIGHT, 5)]);
        const calculator = panel.root.querySelector('[data-mwi-lookup-transmute]');
        expect(calculator.style.display).toBe('');
        expect(calculator.querySelector('.bt-best').textContent).toMatch(
            /^Best: transmute Abyssal Essence \+ .+ \(\d+\.\d%\)$/
        );
        expect(calculator.querySelector('.bt-need-summary').textContent).toMatch(
            /^Need about [\d,]+ Abyssal Essence · /
        );
        expect(calculator.querySelector('.bt-box-verdict').textContent).toMatch(/Buying is cheaper by|saves/);
        expect(calculator.querySelector('.bt-toggle').textContent).toBe('▸ Full table');

        const { dictionary, figures } = dictionaryFigures(25);
        const fig = figures.get(ABYSSAL);
        // Worse than buying, so under the worse-options fold
        panel.root.querySelector('[data-mwi-lookup-worse-toggle]').click();
        const cell = sourceRow(panel, `transmute|${ABYSSAL}`).children[4];
        expect(cell.textContent).toBe(`${fig.saving > 0 ? '+' : ''}${formatKMB(fig.saving)}`);
        expect(cell.title).toContain(`For 25: ${formatKMB(fig.saving)}`);
        // The same verdict words the dictionary block shows
        const headline = dictionary.element.querySelector('.bt-verdict div').textContent;
        expect(calculator.querySelector('.bt-box-verdict').textContent).toContain(headline);
        // The Best line ranks by the same figure: buying wins here, so no transmute route is called best
        expect(fig.saving).toBeLessThan(0);
        expect(verdict(panel)).toMatch(/^Best: buy it at /);
    });

    test('the Lookup ranks a transmute route by the calculator figure and names it best when it saves', async () => {
        game.buy[GOLEM] = 2000;
        const panel = await open([row('decompose', MAGNET, 314), row('transmute', ABYSSAL, -5)]);
        const { figures } = dictionaryFigures(25);
        const fig = figures.get(ABYSSAL);
        expect(fig.saving).toBeGreaterThan(314);
        expect(verdict(panel)).toMatch(/^Best: Transmute Abyssal Essence → saves /);
        expect(verdict(panel)).toMatch(/\([\d.,]+ runs · /);
        // The ranking puts it first
        const keys = [...panel.root.querySelectorAll('[data-mwi-lookup-source]')].map((tr) =>
            tr.getAttribute('data-mwi-lookup-source')
        );
        expect(keys[0]).toBe(`transmute|${ABYSSAL}`);
        // A press on the row shows that input in the calculator
        sourceRow(panel, `transmute|${ABYSSAL}`).click();
        expect(panel.root.querySelector('.bt-best').textContent).toMatch(/^Chosen: transmute Abyssal Essence/);
    });

    test('the supply mark and rare-last order survive the rows being rebuilt on the calculator figures', async () => {
        game.buy[GOLEM] = 2000;
        const supply = { pace: 0.01, rare: true, label: 'rarely sold', detail: 'few trade' };
        const panel = await open([row('transmute', ABYSSAL, 500, { supply }), row('decompose', MAGNET, 314)]);
        const keys = [...panel.root.querySelectorAll('[data-mwi-lookup-source]')].map((tr) =>
            tr.getAttribute('data-mwi-lookup-source')
        );
        expect(keys).toEqual([`decompose|${MAGNET}`, `transmute|${ABYSSAL}`]);
        const mark = sourceRow(panel, `transmute|${ABYSSAL}`).querySelector('[data-mwi-lookup-supply]');
        expect(mark.textContent).toBe('rarely sold');
        expect(verdict(panel)).toMatch(/^Best: Decompose Magnet/);
    });

    test('a transmute route whose tea spend has no figure is marked a ceiling and never outranks a full one (Codex review)', async () => {
        game.buy[GOLEM] = 2000;
        // An unpriced drink: the calculator's spend is incomplete
        game.terms = (hrid, setup) => ({ ...terms(hrid, setup), spendIncomplete: true });
        const panel = await open([row('decompose', MAGNET, 314), row('transmute', ABYSSAL, -5)]);
        const fig = panel.transmute.section.figures().get(ABYSSAL);
        // Its figure leaves a cost out, yet would beat Magnet's
        expect(fig.incomplete).toContain(ABYSSAL);
        expect(fig.saving).toBeGreaterThan(314);
        const keys = [...panel.root.querySelectorAll('[data-mwi-lookup-source]')].map((tr) =>
            tr.getAttribute('data-mwi-lookup-source')
        );
        expect(keys).toEqual([`decompose|${MAGNET}`, `transmute|${ABYSSAL}`]);
        expect(verdict(panel)).toMatch(/^Best: Decompose Magnet/);
        const net = sourceRow(panel, `transmute|${ABYSSAL}`).children[4];
        expect(net.textContent.startsWith('≤')).toBe(true);
        expect(net.title).toContain('Catalyst/tea not counted');
    });

    test('a source priced only by an estimate is marked, has no Buy and never ranks above a real quote (Codex review)', async () => {
        game.buy[GOLEM] = 2000;
        // No seller of either input: an official value stands in, so the calculator still costs one
        game.estimated = new Set([ABYSSAL, TWILIGHT]);
        lookups.result = (_hrid, options) => lookupResult([row('decompose', MAGNET, 314)], options.want);
        const bought = [];
        const panel = new AlchemyLookupPanel({
            heldOf: () => 0,
            canBuy: () => true,
            buy: (items) => bought.push(items),
            setUp: () => {},
        });
        const host = document.createElement('div');
        document.body.appendChild(host);
        panel.mount(host);
        panel.want = 25;
        panel.root.querySelector('[data-mwi-lookup-want]').value = '25';
        panel.showItem(GOLEM);
        await vi.waitFor(() => expect(sourceRow(panel, `transmute|${ABYSSAL}`)).not.toBeNull());
        const fig = panel.transmute.section.figures().get(ABYSSAL);
        // Its estimated figure would beat Magnet's
        expect(fig.estimated).toBe(true);
        expect(fig.saving).toBeGreaterThan(314);
        const keys = [...panel.root.querySelectorAll('[data-mwi-lookup-source]')].map((tr) =>
            tr.getAttribute('data-mwi-lookup-source')
        );
        expect(keys[0]).toBe(`decompose|${MAGNET}`);
        expect(verdict(panel)).toMatch(/^Best: Decompose Magnet/);
        const estimatedRow = sourceRow(panel, `transmute|${ABYSSAL}`);
        expect(estimatedRow.children[4].textContent.startsWith('~')).toBe(true);
        expect(estimatedRow.children[4].title).toContain('Estimated price, no seller');
        expect(estimatedRow.querySelector('[data-mwi-lookup-buy]')).toBeNull();
        // The calculator still shows the estimate, qualified (it draws in a task of its own, after the page)
        await vi.waitFor(() =>
            expect(panel.root.querySelector('[data-mwi-lookup-transmute]').textContent).toContain('(estimated)')
        );
    });

    test('a decompose route that beats the rest is still named best, with its own figure', async () => {
        game.buy[GOLEM] = 50;
        const panel = await open([row('decompose', MAGNET, 314), row('transmute', ABYSSAL, 9999)]);
        expect(verdict(panel)).toMatch(/^Best: Decompose Magnet → saves \+?314 /);
        expect(sourceRow(panel, `decompose|${MAGNET}`).children[4].textContent).toBe('+314');
    });

    test('a fractional amount wanted is rounded up once, where it is typed', async () => {
        const panel = await open([row('transmute', ABYSSAL, 50)]);
        lookups.asked = [];
        const box = panel.root.querySelector('[data-mwi-lookup-want]');
        box.value = '2.5';
        box.dispatchEvent(new Event('input'));
        expect(panel.want).toBe(3);
        await vi.waitFor(() => expect(lookups.asked.length).toBeGreaterThan(0), { timeout: 2000 });
        expect(lookups.asked.at(-1)[1]).toBe(3);
    });

    test('tables drawn for the old item press nothing while the new item is worked out', async () => {
        const found = (_hrid, options) => lookupResult([row('decompose', MAGNET, 50)], options.want);
        lookups.result = found;
        const panel = new AlchemyLookupPanel({ heldOf: () => 0, canBuy: () => true, buy: () => {}, setUp: () => {} });
        const host = document.createElement('div');
        document.body.appendChild(host);
        panel.mount(host);
        panel.want = 25;
        panel.showItem(GOLEM);
        await vi.waitFor(() => expect(sourceRow(panel, `decompose|${MAGNET}`)).not.toBeNull());
        const before = panel.root.querySelectorAll('[data-mwi-lookup-getit] button').length;
        expect(before).toBeGreaterThan(0);
        // The next lookup never lands
        lookups.result = () => new Promise(() => {});
        panel.showItem(ABYSSAL);
        await vi.waitFor(() => expect(panel.statusEl.textContent).toContain('Working it out'));
        expect(panel.root.querySelectorAll('[data-mwi-lookup-getit] button')).toHaveLength(before);
        expect([panel.getItEl.inert, panel.useItEl.inert]).toEqual([true, true]);
        // Typed back: the same calculator is drawn again, with every button working
        lookups.result = found;
        panel.showItem(GOLEM);
        await vi.waitFor(() => expect(panel.statusEl.textContent).not.toContain('Working it out'));
        expect([panel.getItEl.inert, panel.useItEl.inert]).toEqual([false, false]);
        const buttons = [...panel.root.querySelectorAll('[data-mwi-lookup-getit] button')];
        expect(buttons.filter((button) => button.disabled)).toEqual([]);
    });

    test('an item nothing transmutes into has no calculator', async () => {
        lookups.result = () => ({ ...lookupResult([row('decompose', MAGNET, 50)]), itemHrid: MAGNET });
        const panel = new AlchemyLookupPanel({ heldOf: () => 0, canBuy: () => true });
        const host = document.createElement('div');
        document.body.appendChild(host);
        panel.mount(host);
        panel.showItem(MAGNET);
        await vi.waitFor(() => expect(panel.root.querySelector('[data-mwi-lookup-verdict]')).not.toBeNull());
        expect(panel.root.querySelector('[data-mwi-lookup-transmute]').style.display).toBe('none');
        expect(panel.root.querySelector('.bt-best')).toBeNull();
    });

    test('a changed amount and a changed gold rate reach the calculator; leaving the tab takes it out', async () => {
        const panel = await open([row('transmute', ABYSSAL, 1)], 25);
        const count = () => panel.root.querySelector('.bt-need-summary').textContent.match(/Need about ([\d,]+)/)[1];
        const at25 = count();
        panel.want = 40;
        await panel.run();
        // The calculator draws in a task of its own, after the page
        await vi.waitFor(() => expect(count()).not.toBe(at25));
        // The Lookup's own gold rate: the calculator's lines now count the time too
        expect(panel.root.querySelector('.bt-box-verdict').textContent).not.toContain('Counting time');
        panel.goldOverride = 1_000_000;
        await panel.run();
        await vi.waitFor(() =>
            expect(panel.root.querySelector('.bt-box-verdict').textContent).toContain('Counting time')
        );
        panel.dispose();
        expect(panel.transmute).toBeNull();
        expect(panel.root.querySelector('.bt-best')).toBeNull();
    });

    test('back on the same item after leaving the tab, the calculator and its figures return', async () => {
        const panel = await open([row('transmute', ABYSSAL, 9999)], 25);
        panel.dispose();
        panel.arm();
        // The how-many link for the item already looked up
        panel.showItem(GOLEM);
        // Drawn, not only built: the page and its rows are drawn before the calculator's lines
        await vi.waitFor(() => expect(panel.root.querySelector('.bt-best')?.textContent).toBeTruthy());
        const { figures } = dictionaryFigures(25);
        const fig = figures.get(ABYSSAL);
        if (!(fig.saving > 0)) panel.root.querySelector('[data-mwi-lookup-worse-toggle]')?.click();
        const cell = sourceRow(panel, `transmute|${ABYSSAL}`).children[4];
        expect(cell.textContent).toBe(`${fig.saving > 0 ? '+' : ''}${formatKMB(fig.saving)}`);
    });

    test('runs count every transmute action, so runs and time agree; Buy asks for the Need about count', async () => {
        game.buy[GOLEM] = 2000;
        await open([row('transmute', ABYSSAL, 1)], 25);
        const { figures } = dictionaryFigures(25);
        const fig = figures.get(ABYSSAL);
        // 360 actions an hour
        expect(fig.seconds).toBeCloseTo((fig.runs * 3600) / 360, 6);
        expect(fig.count % 10).toBe(0);
    });

    test('with no real buy price for the item, a transmute row shows no saving either', async () => {
        lookups.result = (_hrid, options) => ({
            ...lookupResult([row('transmute', ABYSSAL, 50)], options.want),
            getIt: {
                ...lookupResult([row('transmute', ABYSSAL, 50)], options.want).getIt,
                targetAsk: null,
                buyCost: null,
            },
        });
        const panel = new AlchemyLookupPanel({ heldOf: () => 0, canBuy: () => true });
        const host = document.createElement('div');
        document.body.appendChild(host);
        panel.mount(host);
        panel.want = 25;
        panel.showItem(GOLEM);
        await vi.waitFor(() => expect(sourceRow(panel, `transmute|${ABYSSAL}`)).not.toBeNull());
        expect(sourceRow(panel, `transmute|${ABYSSAL}`).children[4].textContent).toBe('—');
    });
});
