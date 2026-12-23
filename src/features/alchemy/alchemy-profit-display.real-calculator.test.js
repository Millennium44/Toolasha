/** @vitest-environment happy-dom */

/**
 * The Alchemy panel drawn from the real calculator's results: only the game, the order book and the panel scraper are
 * stand-ins, so a line that reads a field wrongly (a drink with no price, a rate that already carries rare find)
 * shows up here.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: null,
    drinks: [],
    level: 100,
    personal: {},
    equipment: new Map(),
    listeners: {},
}));
const book = vi.hoisted(() => ({ prices: {} }));
const panel = vi.hoisted(() => ({ requirements: [], tab: 'decompose' }));

vi.mock('../../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: game.level, experience: 0 }],
        getEquipment: () => game.equipment,
        getActionDrinkSlots: () => game.drinks,
        getInventory: () => game.drinks.map((drink) => ({ ...drink, count: 99 })),
        getHouseRooms: () => new Map(),
        getCurrentActions: () => [],
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: (_type, buff) => game.personal[buff] || 0,
        on: (event, listener) => (game.listeners[event] ??= new Set()).add(listener),
        off: (event, listener) => game.listeners[event]?.delete(listener),
    };
    return { default: new Proxy(impl, { get: (target, key) => (key in target ? target[key] : () => undefined) }) };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const price = book.prices[level ? `${hrid}+${level}` : hrid];
            return price ? { ask: price, bid: price } : null;
        },
        isLoaded: () => true,
        getDataAge: () => 0,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            ['alchemy_profitDisplay', 'actionPanel_showProfitDetail', 'actionPanel_showSpeedTime'].includes(key),
        getSettingValue: (_key, fallback) => fallback,
        getPricingModeDisplayLabel: (mode) => mode,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        COLOR_TEXT_PRIMARY: '#fff',
        COLOR_TEXT_SECONDARY: '#888',
        COLOR_INFO: '#09f',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        initialize: async () => true,
        getCachedValue: () => 40000,
        containerMissingCounts: new Map(),
    },
}));
vi.mock('./alchemy-profit.js', () => ({
    readAlchemyTabType: () => panel.tab,
    readAlchemyPanelSelection: () => null,
    default: {
        getCurrentActionHrid: () => null,
        getStateFingerprint: () => 'fp',
        extractDrops: async () => [],
        extractRequirements: async () => panel.requirements,
    },
}));

const { default: display } = await import('./alchemy-profit-display.js');
const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
const { attachTalismanBonuses, emptyTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
const { runRateKey } = await import('../../utils/retransmute-value.js');

const SWORD = '/items/cheese_sword';
const TEA = '/items/catalytic_tea';
const PRIME = '/items/prime_catalyst';
const CAPE = '/items/fancy_boots_refined';
const BASE = '/items/fancy_boots';

const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20e9,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});

/** The panel: a Repeat box, a catalyst slot (its sprite id, or null for empty) and an info container */
function mountPanel({ catalyst = null, repeat = '10' } = {}) {
    document.body.innerHTML = `
        <div class="SkillActionDetail_alchemyComponent__x">
            <div class="SkillActionDetail_maxActionCountInput__y"><input value="${repeat}"></div>
            <div class="SkillActionDetail_catalystItemInputContainer__z">
                ${catalyst ? `<div class="Item_itemContainer__q"><svg><use href="#${catalyst}"></use></svg></div>` : ''}
            </div>
            <div class="SkillActionDetail_info__i"></div>
        </div>`;
    return document.querySelector('[class*="SkillActionDetail_info"]');
}

beforeEach(() => {
    game.data = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute', 'unrefine'].map((type) => [`/actions/alchemy/${type}`, action(type)])
        ),
        itemDetailMap: {
            '/items/coin': { name: 'Coin' },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable: true },
            '/items/cheese': { name: 'Cheese', itemLevel: 1 },
            [SWORD]: {
                name: 'Cheese Sword',
                itemLevel: 10,
                sellPrice: 50,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    decomposeItems: [{ itemHrid: '/items/cheese', count: 6 }],
                },
            },
            [TEA]: {
                name: 'Catalytic Tea',
                consumableDetail: {
                    cooldownDuration: 300e9,
                    buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05, flatBoost: 0 }],
                },
            },
            [PRIME]: { name: 'Prime Catalyst' },
            [CAPE]: {
                name: 'Fancy Boots (R)',
                itemLevel: 10,
                alchemyDetail: { bulkMultiplier: 1, unrefineDetail: { baseItemHrid: BASE } },
            },
            [BASE]: { name: 'Fancy Boots', itemLevel: 10 },
        },
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: { 100: 0, 101: 100 },
    };
    game.drinks = [];
    game.level = 100;
    game.personal = {};
    book.prices = {
        [SWORD]: 1000,
        '/items/cheese': 300,
        '/items/alchemy_essence': 200,
        [TEA]: 5000,
        [PRIME]: 9000,
        [CAPE]: 90000,
        [BASE]: 50000,
    };
    panel.tab = 'decompose';
    panel.requirements = [{ itemHrid: SWORD, enhancementLevel: 0 }];
});

afterEach(() => {
    vi.restoreAllMocks();
    display.sectionExpanded.clear();
    display.removeDisplay();
    display.cachedInputField = null;
    document.body.innerHTML = '';
});

const text = () => document.querySelector('#mwi-alchemy-profit')?.textContent ?? '';
const reason = () => document.querySelector('.mwi-alchemy-profit-unavailable')?.textContent ?? null;

describe('a slotted drink nobody prices', () => {
    beforeEach(() => {
        game.drinks = [{ itemHrid: TEA }];
    });

    test('is named as left out, and the headline says the profit is short of a cost', async () => {
        delete book.prices[TEA];
        await display.updateDisplay(mountPanel());

        expect(text()).toContain('⚠ a tea has no price');
        expect(text()).toContain('No market price for Catalytic Tea — costs are understated and profit is overstated.');
        expect(text()).toContain('Catalytic Tea: 12/hr, no market price, not counted');
        expect(text()).not.toContain('@ 0 → 0/hr');
    });

    test('a priced drink is charged and carries no warning', async () => {
        await display.updateDisplay(mountPanel());

        expect(text()).toContain('Catalytic Tea: 12/hr @ 5,000 →');
        expect(text()).not.toContain('no price');
        expect(text()).not.toContain('No market price');
    });
});

describe('the rare drop line', () => {
    test('shows the table rate as the base, so base with rare find gives the rate beside it', async () => {
        // Level 10: 110 / 144000 = 0.076% before rare find, 0.099% with +30%
        game.personal['/buff_types/rare_find'] = 0.3;
        await display.updateDisplay(mountPanel());

        expect(text()).toContain('(0.076% base × +30.00% rare find = 0.099%, not affected by success rate)');
    });

    test('without rare find it is the table rate alone', async () => {
        await display.updateDisplay(mountPanel());
        expect(text()).toContain('(0.076%, not affected by success rate)');
    });
});

describe('the success rate breakdown', () => {
    test('lists the slotted catalyst and the level shortfall, which the total already counts', async () => {
        game.level = 5;
        await display.updateDisplay(mountPanel({ catalyst: 'prime_catalyst' }));

        // 0.9 / 10 per level short x 5 levels = 45%
        expect(text()).toContain('Catalyst Bonus: +25.0% (multiplicative)');
        expect(text()).toContain('Below Item Level: -45.0% (multiplicative)');
    });

    test('names neither when there is neither', async () => {
        await display.updateDisplay(mountPanel());
        expect(text()).not.toContain('Catalyst Bonus');
        expect(text()).not.toContain('Below Item Level');
    });
});

describe('the breakdowns under a scroll', () => {
    test('name the scroll, so the parts add up to the total beside them', async () => {
        game.personal = {
            '/buff_types/rare_find': 0.3,
            '/buff_types/efficiency': 0.14,
            '/buff_types/action_speed': 0.15,
        };
        await display.updateDisplay(mountPanel());

        // Level 100 on a level 10 item: 90% from the level, 14% from the scroll
        expect(text()).toContain('Efficiency: +104.0%• Level Bonus: +90.00%• Scroll: +14.00%');
        expect(text()).toContain('Rare Find: +30.00%• Scroll: +30.00%');
        expect(text()).toContain('Action Speed: +15.0%• Scroll and Guild Shrine: +15.00%');
        const speed = document.querySelector('#mwi-alchemy-speed-time').textContent;
        expect(speed).toContain('Speed: +15.0%  - Scroll and Guild Shrine: +15.0%');
        expect(speed).toContain('  - Scroll: +14.00%');
    });
});

describe('no figure for want of a price names the item', () => {
    test('the slotted catalyst', async () => {
        delete book.prices[PRIME];
        await display.updateDisplay(mountPanel({ catalyst: 'prime_catalyst' }));
        expect(reason()).toBe('Profitability unavailable: no market price for Prime Catalyst.');
    });

    test('an enhanced input, with its level', async () => {
        panel.requirements = [{ itemHrid: SWORD, enhancementLevel: 5 }];
        await display.updateDisplay(mountPanel());
        expect(reason()).toBe('Profitability unavailable: no market price for Cheese Sword +5.');
    });

    test.each([
        ['the refined item', CAPE, 'Fancy Boots (R)'],
        ['the item it returns', BASE, 'Fancy Boots'],
    ])('an Unrefine, for %s', async (_label, missing, name) => {
        panel.tab = 'unrefine';
        panel.requirements = [{ itemHrid: CAPE, enhancementLevel: 0 }];
        delete book.prices[missing];
        await display.updateDisplay(mountPanel());
        expect(reason()).toBe(`Profitability unavailable: no market price for ${name}.`);
    });

    test('everything priced draws the figure', async () => {
        await display.updateDisplay(mountPanel({ catalyst: 'prime_catalyst' }));
        expect(reason()).toBeNull();
        expect(text()).toContain('Net Profit:');
    });
});

describe('a change of character with nothing on the panel moving', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
        display.disable();
        vi.useRealTimers();
    });

    const emit = (event) => {
        for (const listener of game.listeners[event] || []) listener({});
    };

    test.each([
        ['skills_updated', 'a level-up', () => (game.level = 9), 'Below Item Level: -9.0%'],
        ['buffs_updated', 'a scroll', () => (game.personal['/buff_types/rare_find'] = 0.3), 'Rare Find: +30.00%'],
    ])('%s redraws the figures after %s', async (event, _label, change, expected) => {
        game.level = 5;
        display.initialize();
        mountPanel();
        display.checkAndUpdateDisplay();
        await vi.advanceTimersByTimeAsync(200);
        expect(text()).toContain('Below Item Level: -45.0%');

        change();
        emit(event);
        await vi.advanceTimersByTimeAsync(600);
        expect(text()).toContain(expected);

        display.disable();
        expect(game.listeners[event].size).toBe(0);
    });
});

describe('the collapsed Action Speed & Time line', () => {
    test('follows what is typed into Repeat', async () => {
        await display.updateDisplay(mountPanel({ repeat: '100' }));
        const field = document.querySelector('input');
        const summary = () =>
            document.querySelector('#mwi-alchemy-speed-time .mwi-section-header + div').textContent.split('| ')[1];
        const before = summary();
        const expanded = () =>
            document
                .querySelector('#mwi-alchemy-speed-time .mwi-section-content')
                .textContent.match(/Total time: .+$/)[0];
        expect(before).toBe(expanded());

        for (const value of ['10', '∞', '0', '250']) {
            field.value = value;
            field.dispatchEvent(new Event('input', { bubbles: true }));
            expect(summary()).toBe(expanded());
        }
        expect(summary()).not.toBe(before);
    });
});

describe('the fields other modules read off a real result', () => {
    const wear = (noncombatStats) => {
        game.data.itemDetailMap['/items/gear'] = { name: 'Gear', equipmentDetail: { noncombatStats } };
        game.equipment = new Map([['/item_locations/x', { itemHrid: '/items/gear', enhancementLevel: 0, count: 1 }]]);
    };
    afterEach(() => (game.equipment = new Map()));

    describe.each(['coinify', 'decompose', 'transmute'])('%s', (type) => {
        const first = (hrid = SWORD) => calculator.calculateCandidateResults(type, hrid)[0];
        beforeEach(() => {
            const sword = game.data.itemDetailMap[SWORD];
            Object.assign(sword.alchemyDetail, {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
            });
            game.data.itemDetailMap['/items/high'] = { ...sword, itemLevel: 80 };
            book.prices['/items/high'] = 1000;
        });

        test('an item of another level has another attempt rate and the same rate key', () => {
            const [low, high] = [first(), first('/items/high')];
            expect(low.actionsPerHour).not.toBeCloseTo(high.actionsPerHour, 3);
            expect(runRateKey(high)).toEqual(runRateKey(low));
            expect(runRateKey(low)[0]).toBeGreaterThan(0);
        });

        test('gear that only adds speed changes the rate key', () => {
            const before = first();
            wear({ alchemySpeed: 0.25 });
            const after = first();
            expect(after.efficiency).toBe(before.efficiency);
            expect(after.actionsPerHour).toBeGreaterThan(before.actionsPerHour);
            expect(runRateKey(after)).not.toEqual(runRateKey(before));
        });

        test('Conservation is a fraction of 1, and takes that share off the catalyst', () => {
            attachTalismanBonuses(game.equipment, { ...emptyTalismanBonuses(), noncombat: { conservation: 0.2 } });
            const result = calculator
                .calculateCandidateResults(type, SWORD)
                .find((r) => r.winningCatalystHrid === PRIME);
            expect(result.conservation).toBeCloseTo(0.2, 9);
            expect(result.catalystCost.costPerAttempt).toBeCloseTo(9000 * result.successRate * 0.8, 6);
        });
    });
});
