/** @vitest-environment happy-dom */
/**
 * Best Items and the Alchemy panel need real buyers: a player who sells by listing is priced at the asking price, so a
 * profit whose outputs nobody would buy near it ranks under every one somebody would, and says what buyers pay. The
 * real calculator, ranking, table and panel on a mocked game and order book.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    items: {},
    /** `hrid` or `hrid+level` -> `{ask, bid}` */
    book: {},
    settings: {},
    settingListeners: {},
    priceListeners: new Set(),
    gameMode: 'standard',
    /** Values the calculator credits with no offer on the book, `hrid` -> price */
    credited: {},
    requirements: [],
    tab: 'decompose',
}));

vi.mock('../../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        getInitClientData: () => ({
            itemDetailMap: world.items,
            actionDetailMap: Object.fromEntries(
                ['coinify', 'decompose', 'transmute', 'unrefine'].map((type) => [
                    `/actions/alchemy/${type}`,
                    {
                        hrid: `/actions/alchemy/${type}`,
                        type: '/action_types/alchemy',
                        baseTimeCost: 20e9,
                        levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
                    },
                ])
            ),
            enhancementLevelTotalBonusMultiplierTable: [0],
            levelExperienceTable: { 100: 0, 101: 100 },
        }),
        getItemDetails: (hrid) => world.items[hrid] || null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100, experience: 0 }],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getInventory: () => [],
        getHouseRooms: () => new Map(),
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'c1',
        getCurrentCharacterGameMode: () => world.gameMode,
        getBuffStateVersion: () => 0,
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
        lastFetchTimestamp: 1,
        priceVersion: 1,
        getPrice: (hrid, level = 0) => world.book[level ? `${hrid}+${level}` : hrid] ?? null,
        isLoaded: () => true,
        getDataAge: () => 0,
        on: (cb) => world.priceListeners.add(cb),
        off: (cb) => world.priceListeners.delete(cb),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key] ?? false,
        getSettingValue: (key, fallback) => world.settings[key] ?? fallback,
        setSettingValue: (key, value) => {
            world.settings[key] = value;
            for (const cb of world.settingListeners[key] || []) cb(value);
        },
        getPricingModeLabel: (mode) => mode,
        getPricingModeDisplayLabel: (mode) => mode,
        isFeatureEnabled: () => true,
        onSettingChange: (key, cb) => {
            (world.settingListeners[key] ??= []).push(cb);
            return () => {};
        },
        offSettingChange: () => {},
        onAnySettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
        COLOR_ACCENT: '#abcdef',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback) => fallback,
        getJSON: async (_key, _store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: (hrid) => world.credited[hrid] ?? null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { isInitialized: true, initialize: async () => true, getCachedValue: () => null },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => 'sprite.svg' } }));
vi.mock('./alchemy-profit.js', () => ({
    readAlchemyTabType: () => world.tab,
    readAlchemyPanelSelection: () => null,
    default: {
        getCurrentActionHrid: () => null,
        getStateFingerprint: () => 'fp',
        extractDrops: async () => [],
        extractRequirements: async () => world.requirements,
    },
}));

const { default: bestItems } = await import('./alchemy-best-items.js');
const { default: display } = await import('./alchemy-profit-display.js');
const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
const { profitToBuyers, saleBuyers } = await import('../../utils/alchemy-buyers.js');
const { rankAlchemyActions } = await import('../../utils/transmute-queue-items.js');
// How the actions bundle reaches the calculator
window.Toolasha = { Market: { alchemyProfitCalculator: calculator } };

const MODE = 'profitCalc_pricingMode';
/** Decomposes into Dust: the richest at the asking price, and nobody buys Dust */
const RICH = '/items/rich';
/** Decomposes into Plank, which has buyers at 90% */
const SOUND = '/items/sound';
/** As Sound, worth less */
const SMALL = '/items/small';
const DUST = '/items/dust';
const PLANK = '/items/plank';
const CHIP = '/items/chip';

const thing = (name, extra = {}) => ({ name, itemLevel: 10, sellPrice: 1, ...extra });
const decomposes = (name, itemHrid, count = 1) =>
    thing(name, { alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid, count }] } });
const names = () =>
    [...bestItems.modal.querySelectorAll('[data-mwi-best-table] tbody tr')].map(
        (row) => row.children[1].firstChild.textContent
    );
const cells = (name) =>
    [...bestItems.modal.querySelectorAll('[data-mwi-best-table] tbody tr')].find(
        (row) => row.children[1].firstChild.textContent === name
    ).children;
const note = (name) => cells(name)[4].querySelector('[data-mwi-buyers-note]')?.textContent ?? null;
const header = (label) => bestItems.modal.querySelector(`[data-mwi-col="${label}"]`);

/** Open the table on a type through its own ranking path */
async function open(type = 'decompose') {
    if (!bestItems.modal) bestItems.createModal();
    bestItems.modal.style.display = 'flex';
    bestItems.currentType = type;
    await bestItems.loadRankings(type);
}

beforeEach(() => {
    world.settings = {
        [MODE]: 'hybrid',
        actionPanel_showProfitDetail: true,
        alchemy_bestItems: true,
        alchemy_profitDisplay: true,
    };
    world.settingListeners = {};
    world.gameMode = 'standard';
    world.credited = {};
    world.items = {
        '/items/coin': thing('Coin'),
        '/items/alchemy_essence': thing('Alchemy Essence'),
        [DUST]: thing('Dust'),
        [PLANK]: thing('Plank'),
        [CHIP]: thing('Chip'),
        [RICH]: decomposes('Rich', DUST),
        [SOUND]: decomposes('Sound', PLANK, 2),
        [SMALL]: decomposes('Small', PLANK),
    };
    world.book = {
        [RICH]: { ask: 10, bid: 9 },
        [SOUND]: { ask: 10, bid: 9 },
        [SMALL]: { ask: 10, bid: 9 },
        [DUST]: { ask: 1_000_000, bid: null },
        [PLANK]: { ask: 10_000, bid: 9_000 },
        [CHIP]: { ask: 10_000, bid: 9_000 },
    };
    bestItems.invalidateCache();
    bestItems.columnSort = null;
    bestItems.sortMode = 'profit';
});

afterEach(() => {
    bestItems.disable();
    display.sectionExpanded.clear();
    display.removeDisplay();
    display.disable?.();
    document.body.innerHTML = '';
});

describe('Best Items', () => {
    test('a richer row nobody buys from goes under the rest, gray, saying so; its figure stands', async () => {
        await open();
        expect(names()).toEqual(['Sound', 'Small', 'Rich']);
        expect(note('Rich')).toBe('no buy offers');
        expect(note('Sound')).toBeNull();
        const rich = bestItems.cachedRankings.decompose.find((row) => row.itemHrid === RICH);
        const sound = bestItems.cachedRankings.decompose.find((row) => row.itemHrid === SOUND);
        expect(rich.profitPerHour).toBeGreaterThan(10 * sound.profitPerHour);
        expect(rich.profitPerHour).toBe(rich.profitData.profitPerHour);
        expect(cells('Rich')[4].style.color).toBe('#888');
        expect(cells('Rich')[5].style.color).toBe('#888');
        expect(cells('Sound')[4].style.color).toBe('#4ade80');
        expect(bestItems.minimizedSummary()).not.toContain('buy');
    });

    test('buyers under 70% are named with what they pay a unit; at 70% the row is a normal one', async () => {
        world.book[DUST].bid = 690_000;
        await open();
        expect(names().at(-1)).toBe('Rich');
        // Decompose succeeds 60% of the time
        expect(note('Rich')).toMatch(/^buyers pay \d+(\.\d+)?K\/unit$/);
        world.book[DUST].bid = 700_000;
        await open();
        expect(names()[0]).toBe('Rich');
        expect(note('Rich')).toBeNull();
    });

    test('only unbacked rows: they keep their own order, and the folded line says so', async () => {
        world.book[PLANK].bid = null;
        await open();
        expect(names()).toEqual(['Rich', 'Sound', 'Small']);
        expect(bestItems.minimizedSummary()).toMatch(/^Decompose: Rich · .*no buy offers\)$/);
    });

    test('a profit column keeps them last both ways; the other columns do not', async () => {
        await open();
        header('Profit/hr').click();
        expect(names()).toEqual(['Small', 'Sound', 'Rich']);
        header('Profit/action').click();
        expect(names()).toEqual(['Sound', 'Small', 'Rich']);
        header('Item').click();
        expect(names()).toEqual(['Rich', 'Small', 'Sound']);
        header('#').click();
        expect(names().at(-1)).toBe('Rich');
    });

    test('a loss with buyers stands under a profit without them, in the ranking and in a profit column', async () => {
        world.book[SOUND].ask = 100_000;
        await open();
        expect(names()).toEqual(['Small', 'Rich', 'Sound']);
        expect(note('Sound')).toBeNull();
        expect(cells('Sound')[4].textContent).toMatch(/^-/);
        // Lowest first
        header('Profit/hr').click();
        expect(names()).toEqual(['Sound', 'Small', 'Rich']);
        header('Profit/hr').click();
        expect(names()).toEqual(['Small', 'Rich', 'Sound']);
    });

    test('the XP sort ranks by XP; only rows that tie on it are told apart by profit', async () => {
        world.items[RICH].itemLevel = 20;
        await open();
        bestItems.chooseSortMode('xp');
        expect(names()).toEqual(['Rich', 'Sound', 'Small']);
        expect(note('Rich')).toBe('no buy offers');
        world.items[RICH].itemLevel = 10;
        await open();
        expect(names()).toEqual(['Sound', 'Small', 'Rich']);
    });

    test.each([
        ['conservative', 'standard'],
        ['patientBuy', 'standard'],
        ['hybrid', 'ironcow'],
    ])('%s pricing as %s: no rule, no mark', async (mode, gameMode) => {
        world.settings[MODE] = mode;
        world.gameMode = gameMode;
        // A buyer far under the ask, so the row has a figure when it sells to buyers
        world.book[DUST].bid = 300_000;
        await open();
        expect(names()[0]).toBe('Rich');
        expect(note('Rich')).toBeNull();
    });

    test('a buy offer for an output with no sell offer counts, over a poor one on a small output', async () => {
        world.items[RICH].alchemyDetail.decomposeItems = [
            { itemHrid: CHIP, count: 1 },
            { itemHrid: DUST, count: 1 },
        ];
        world.book[DUST] = { ask: null, bid: 900_000 };
        world.book[CHIP].bid = 100;
        await open();
        expect(note('Rich')).toBeNull();
        world.book[DUST].bid = null;
        await open();
        expect(note('Rich')).toMatch(/^buyers pay /);
    });

    test('an output credited at a value with no offer on either side needs a buyer', async () => {
        world.book[DUST] = { ask: null, bid: null };
        world.credited[DUST] = 1_000_000;
        await open();
        expect(names().at(-1)).toBe('Rich');
        expect(note('Rich')).toBe('no buy offers');
    });

    test('kept outputs need no buyer', async () => {
        world.settings.alchemy_bestItems_selfUse = true;
        await open();
        expect(bestItems.selfUseOn('decompose')).toBe(true);
        expect(names()[0]).toBe('Rich');
        expect(note('Rich')).toBeNull();
    });

    test('a buy offer that comes later moves the row up, through the market listener', async () => {
        bestItems.initialize();
        await vi.waitFor(() => expect(world.priceListeners.size).toBeGreaterThan(0));
        await open();
        expect(names().at(-1)).toBe('Rich');
        world.book[DUST].bid = 900_000;
        // As the market store reports a bid alone
        for (const cb of world.priceListeners) cb({ full: false, keys: new Set([`${DUST}:0`]) });
        await vi.waitFor(() => expect(names()[0]).toBe('Rich'), { timeout: 5000 });
        expect(note('Rich')).toBeNull();
    });

    test('retransmuting: the row is judged on what the plan ends up selling', async () => {
        const table = (...drops) =>
            drops.map(([itemHrid, dropRate]) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 }));
        const ALPHA = '/items/alpha';
        const BETA = '/items/beta';
        const book = (name, ...drops) =>
            thing(name, {
                alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 1, transmuteDropTable: table(...drops) },
            });
        // Alpha makes Beta, which nobody buys, and Beta makes Plank, which somebody does and is worth more
        world.items[ALPHA] = book('Alpha', [BETA, 1]);
        world.items[BETA] = book('Beta', [PLANK, 1]);
        world.book[ALPHA] = { ask: 10, bid: 9 };
        world.book[BETA] = { ask: 1_000, bid: null };
        world.settings.actionPanel_craftingPlanGoldPerHour = 1000;
        world.settings.alchemy_retransmute = true;
        await open('transmute');
        expect(note('Alpha')).toBe('no buy offers');
        world.settings.alchemy_bestItems_retransmute = true;
        await open('transmute');
        expect(bestItems.cachedRankings.transmute.find((row) => row.itemHrid === ALPHA).retransmute).toBeTruthy();
        expect(note('Alpha')).toBeNull();
        world.book[PLANK].bid = null;
        await open('transmute');
        expect(note('Alpha')).toBe('no buy offers');
        // The plan's last output credited at a value nobody offers
        world.book[PLANK].ask = null;
        world.credited[PLANK] = 10_000;
        await open('transmute');
        expect(bestItems.cachedRankings.transmute.find((row) => row.itemHrid === ALPHA).retransmute).toBeTruthy();
        expect(note('Alpha')).toBe('no buy offers');
    });
});

test('the pick on real calculator figures: an ask of 2M and a buy offer of 1.39M', () => {
    const CHARM = '/items/charm';
    world.items[CHARM] = thing('Charm', {
        alchemyDetail: {
            bulkMultiplier: 1,
            transmuteSuccessRate: 1,
            transmuteDropTable: [{ itemHrid: DUST, dropRate: 1, minCount: 1, maxCount: 1 }],
            decomposeItems: [{ itemHrid: PLANK, count: 1 }],
        },
    });
    world.book[CHARM] = { ask: 100_000, bid: 90_000 };
    world.book[DUST] = { ask: 2_000_000, bid: 1_390_000 };
    world.book[PLANK] = { ask: 400_000, bid: 380_000 };
    const pick = () => rankAlchemyActions(CHARM, ['decompose', 'transmute'], calculator);
    const { transmute, decompose } = calculator.calculateAllProfits(CHARM, 0, { honorExcludeSellTax: true });
    expect(decompose.profitPerHour).toBeGreaterThan(0);
    // Sold to buyers as the calculator itself works it out, the setup kept
    expect(profitToBuyers(transmute, saleBuyers())).toBeCloseTo(
        calculator.resultAtBuyersPrices(transmute, { honorExcludeSellTax: true }).profitPerHour,
        4
    );
    expect(pick()).toMatchObject({ action: 'transmute', backed: false, toBuyers: true });
    world.book[DUST].bid = 200_000;
    expect(pick()).toMatchObject({ action: 'decompose', backed: true, toBuyers: false });
});

describe('the Alchemy panel', () => {
    const CAPE = '/items/fancy_boots_refined';
    const BASE = '/items/fancy_boots';
    const mount = () => {
        document.body.innerHTML = `
            <div class="SkillActionDetail_alchemyComponent__x">
                <div class="SkillActionDetail_maxActionCountInput__y"><input value="10"></div>
                <div class="SkillActionDetail_catalystItemInputContainer__z"></div>
                <div class="SkillActionDetail_info__i"></div>
            </div>`;
        return document.querySelector('[class*="SkillActionDetail_info"]');
    };
    const headline = () => document.querySelector('#mwi-alchemy-profit .mwi-section-header + div').textContent;
    const show = async (itemHrid, enhancementLevel = 0) => {
        world.requirements = [{ itemHrid, enhancementLevel }];
        await display.updateDisplay(mount());
        return headline();
    };

    test('shows its figure as before, with one short note', async () => {
        const text = await show(RICH);
        expect(text).toMatch(/^[\d.,]+[KMB]?\/hr, [\d.,]+[KMB]?\/day \(no buy offers\) \| Total profit: /);
        world.book[DUST].bid = 500_000;
        expect(await show(RICH)).toMatch(/\/day \(buyers pay [\d.]+K\/unit\)/);
        expect((await show(RICH)).split(' (')[0]).toBe(text.split(' (')[0]);
        world.book[DUST].bid = 900_000;
        expect(await show(RICH)).not.toContain('buy');
    });

    test.each([
        ['selling instantly', () => (world.settings[MODE] = 'conservative')],
        ['Iron Cow', () => (world.gameMode = 'ironcow')],
        ['outputs kept for personal use', () => (world.settings.profitCalc_excludeSellTax = true)],
    ])('%s: no note', async (_name, arrange) => {
        world.book[DUST].bid = 300_000;
        arrange();
        expect(await show(RICH)).not.toContain('buyers pay');
    });

    test('an enhanced copy is judged on the copy it turns into', async () => {
        world.tab = 'unrefine';
        world.items[CAPE] = thing('Fancy Boots (R)', {
            alchemyDetail: { bulkMultiplier: 1, unrefineDetail: { baseItemHrid: BASE } },
        });
        world.items[BASE] = thing('Fancy Boots');
        world.book[`${CAPE}+5`] = { ask: 100, bid: 90 };
        world.book[`${BASE}+5`] = { ask: 1_000_000, bid: null };
        world.book[BASE] = { ask: 50_000, bid: 49_000 };
        expect(await show(CAPE, 5)).toContain('(no buy offers)');
        world.book[`${BASE}+5`].bid = 900_000;
        expect(await show(CAPE, 5)).not.toContain('buy');
        world.tab = 'decompose';
    });

    test('a buy offer that comes later redraws it', async () => {
        const root = mount();
        world.requirements = [{ itemHrid: RICH, enhancementLevel: 0 }];
        display.initialize();
        await display.updateDisplay(root);
        expect(headline()).toContain('(no buy offers)');
        world.book[DUST].bid = 900_000;
        for (const cb of world.priceListeners) cb({ full: false, keys: new Set([`${DUST}:0`]) });
        await vi.waitFor(() => expect(headline()).not.toContain('buy'));
    });
});
