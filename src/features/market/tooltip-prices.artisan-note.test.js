/** @vitest-environment happy-dom */
/**
 * The line under a craft's profit that says the average rests on Artisan saving a dear input. The profit figures come
 * from the real calculator and pricing modules; only the game's data, the order books and the settings are stood in.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: {},
    books: {},
    items: {},
    actions: {},
    artisan: 0,
    drinks: [],
    estimated: new Set(),
    ironCow: false,
    detailed: true,
    drops: [],
    crateEstimates: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (id) => (id === 'itemTooltip_detailedProfit' ? mocks.detailed : id === 'itemTooltip_profit'),
        getSettingValue: (id, fallback) => mocks.settings[id] ?? fallback,
        onSettingChange: () => () => {},
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TOOLTIP_PROFIT: '#0f0',
        COLOR_TOOLTIP_LOSS: '#f00',
        COLOR_TEXT_SECONDARY: '#999',
        COLOR_BORDER: '#444',
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const initData = () => ({ itemDetailMap: mocks.items, actionDetailMap: mocks.actions });
    return {
        default: {
            getInitClientData: initData,
            getItemDetails: (hrid) => mocks.items[hrid] ?? null,
            getActionDetails: (hrid) => mocks.actions[hrid] ?? null,
            getSkills: () => [{ skillHrid: '/skills/crafting', level: 50 }],
            getCommunityBuffLevel: () => 0,
            getCurrentCharacterGameMode: () => (mocks.ironCow ? 'ironcow' : 'standard'),
            getEquipment: () => new Map(),
            getInventory: () => [],
            getActionDrinkSlots: () => [],
            on: () => {},
            off: () => {},
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => mocks.books[hrid] ?? null, isLoaded: () => true, on: () => () => {} },
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    reconcileBook: (ask, bid, hrid) => {
        const source = mocks.estimated.has(hrid) ? 'value' : 'book';
        return { ask, bid, askSource: source, bidSource: source };
    },
}));
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    calculateEfficiencyMultiplier: (percent) => 1 + percent / 100,
    getActionEfficiencyContext: () => ({
        equipment: new Map(),
        drinkSlots: mocks.drinks,
        drinkConcentration: 0,
        itemDetailMap: mocks.items,
        actionTime: 300, // 12 actions an hour, and 12 drinks an hour: one drink a craft
        artisanBonus: mocks.artisan,
        gourmetBonus: 0,
        processingBonus: 0,
        equipmentEfficiency: 0,
        equipmentEfficiencyItems: [],
        houseEfficiency: 0,
        teaEfficiency: 0,
        achievementEfficiency: 0,
        personalEfficiency: 0,
        actionLevelBonus: 0,
        teaSkillLevelBonus: 0,
        baseRequirement: 1,
        speedBonus: 0,
        personalSpeedBonus: 0,
        efficiencyBreakdown: { totalEfficiency: 0, levelEfficiency: 0, effectiveRequirement: 1 },
        efficiencyMultiplier: 1,
    }),
}));
vi.mock('../../utils/bonus-revenue-calculator.js', () => ({
    calculateBonusRevenue: (_action, actionsPerHour) => ({
        totalBonusRevenue: mocks.drops.reduce((sum, drop) => sum + drop.revenuePerAction * actionsPerHour, 0),
        bonusDrops: mocks.drops.map((drop) => ({
            ...drop,
            revenuePerHour: drop.revenuePerAction * actionsPerHour,
            dropsPerHour: actionsPerHour,
            priceEach: drop.revenuePerAction,
        })),
        hasMissingPrices: false,
    }),
}));
vi.mock('./expected-value-calculator.js', () => ({
    default: { calculateExpectedValue: () => ({ estimatedCount: mocks.crateEstimates }) },
}));
vi.mock('../actions/tile-scrolls.js', () => ({
    getTileScrolls: () => new Set(),
    tileScrollMarker: () => '',
    tileScrollTitle: () => '',
}));

const { default: profitCalculator } = await import('./profit-calculator.js');
const { default: tooltipPrices, artisanSwing } = await import('./tooltip-prices.js');

const OUT = '/items/crushed_philosophers_stone';
const STONE = '/items/philosophers_stone';
const TEA = '/items/artisan_tea';

/** A crafting recipe of OUT with the given inputs `[[hrid, name, count, {ask, bid}]]` */
function recipe(inputs, { count = 250, output = { ask: 1_864_000, bid: 1_734_000 }, upgrade = null } = {}) {
    mocks.items = { [OUT]: { name: 'Crushed Stone' }, [TEA]: { name: 'Artisan Tea' } };
    mocks.books = { [OUT]: output };
    for (const [hrid, name, , book] of inputs) {
        mocks.items[hrid] = { name };
        if (book) mocks.books[hrid] = book;
    }
    if (upgrade) {
        mocks.items[upgrade[0]] = { name: upgrade[1] };
        mocks.books[upgrade[0]] = upgrade[2];
    }
    mocks.actions = {
        '/actions/crafting/out': {
            hrid: '/actions/crafting/out',
            type: '/action_types/crafting',
            inputItems: inputs.map(([itemHrid, , n]) => ({ itemHrid, count: n })),
            outputItems: [{ itemHrid: OUT, count }],
            ...(upgrade ? { upgradeItemHrid: upgrade[0] } : {}),
        },
    };
}

/** The real case: one stone for 250 crushed, 11.2% Artisan, and a tea that costs 2M a craft */
function liveCase() {
    recipe([[STONE, "Philosopher's Stone", 1, { ask: 496_000_000, bid: 494_000_000 }]]);
    mocks.artisan = 0.112;
    mocks.drinks = [{ itemHrid: TEA }];
    mocks.books[TEA] = { ask: 2_000_000, bid: 2_000_000 };
}

/** The profit block's Profit line and the line under it ('' when there is none), as the tooltip draws them */
async function tooltipLines() {
    const data = await profitCalculator.calculateProfit(OUT);
    const popper = document.createElement('div');
    popper.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
    document.body.replaceChildren(popper);
    tooltipPrices.injectProfitDisplay(popper, data);
    const profit = [...popper.querySelectorAll('div')].find(
        (div) => !div.children.length && div.textContent.startsWith('Profit: ')
    );
    const note = profit?.nextElementSibling ?? null;
    return {
        data,
        swing: artisanSwing(data),
        profit: profit?.textContent ?? '',
        note: note?.textContent ?? '',
        element: note,
    };
}

beforeEach(() => {
    mocks.settings = {};
    mocks.artisan = 0;
    mocks.drinks = [];
    mocks.estimated = new Set();
    mocks.ironCow = false;
    mocks.detailed = true;
    mocks.drops = [];
    mocks.crateEstimates = 0;
    profitCalculator._itemDetailMap = null;
    profitCalculator._actionDetailMap = null;
    profitCalculator._communityBuffMap = null;
});

describe('the live case in each pricing mode', () => {
    const line = (loss) => `Loses ${loss} a craft unless Artisan saves the Philosopher's Stone (11% of crafts)`;
    test.each([
        ['hybrid', '4.9M', line('50.6M')],
        ['optimistic', '6.7M', line('48.6M')],
        ['conservative', '-26.3M', ''],
        ['patientBuy', '-24.5M', ''],
    ])('%s: %s a craft', async (mode, perAction, expected) => {
        liveCase();
        mocks.settings.profitCalc_pricingMode = mode;
        const { profit, note, element } = await tooltipLines();
        expect(profit).toContain(`Profit: ${perAction}/action`);
        expect(note).toBe(expected);
        if (expected) expect(element.getAttribute('style')).toContain('#f00');
    });

    test('the two kinds of craft average back to the profit shown', async () => {
        liveCase();
        const { data } = await tooltipLines();
        const { loss, chance } = artisanSwing(data);
        const saved = -loss + 496_000_000;
        expect(chance * saved + (1 - chance) * -loss).toBeCloseTo(data.profitPerAction, 3);
    });

    test('worst-case material mode does not change the averaged profit, so the line stays', async () => {
        liveCase();
        mocks.settings.actions_artisanMaterialMode = 'worst-case';
        const { profit, note } = await tooltipLines();
        expect(profit).toContain('4.9M/action');
        expect(note).toBe(line('50.6M'));
    });

    test('Iron Cow reads the same untaxed figures as its profit line', async () => {
        liveCase();
        mocks.ironCow = true;
        mocks.settings.profitCalc_ironCowValuation = 'market';
        const { data, note } = await tooltipLines();
        expect(data.marketTax).toBe(0);
        expect(data.profitPerAction).toBeCloseTo(466_000_000 - 0.888 * 496_000_000 - 2_000_000, 0);
        expect(note).toBe(line('32.0M'));
    });
});

describe('no line', () => {
    test('count 1 with no Artisan', async () => {
        liveCase();
        mocks.artisan = 0;
        mocks.books[OUT] = { ask: 2_100_000, bid: 2_000_000 };
        const { data, note, swing } = await tooltipLines();
        expect(data.profitPerAction).toBeGreaterThan(0);
        expect(swing).toBeNull();
        expect(note).toBe('');
    });

    test('the reduced count is whole', async () => {
        recipe([[STONE, 'Stone', 10, { ask: 100, bid: 90 }]], { count: 1, output: { ask: 1000, bid: 900 } });
        mocks.artisan = 0.1;
        const { data, note, swing } = await tooltipLines();
        expect(swing).toBeNull();
        expect(data.materialCosts[0].amount).toBeCloseTo(9, 9);
        expect(data.profitPerAction).toBeGreaterThan(0);
        expect(note).toBe('');
    });

    test('a craft that loses on average', async () => {
        liveCase();
        mocks.books[OUT] = { ask: 1_700_000, bid: 1_600_000 };
        const { profit, note, swing } = await tooltipLines();
        expect(swing).toBeNull();
        expect(profit).toContain('Profit: -');
        expect(note).toBe('');
    });

    test('a craft that gains even without the save', async () => {
        liveCase();
        mocks.books[OUT] = { ask: 2_200_000, bid: 2_100_000 };
        const { note, swing } = await tooltipLines();
        expect(swing).toBeNull();
        expect(note).toBe('');
    });

    test('large counts of cheap materials', async () => {
        const inputs = Array.from({ length: 2 }, (_, i) => [`/items/log_${i}`, `Log ${i}`, 101, { ask: 100, bid: 90 }]);
        recipe(inputs, { count: 1, output: { ask: 18_720, bid: 18_000 } });
        mocks.artisan = 0.112;
        const { data, note, swing } = await tooltipLines();
        expect(swing).toBeNull();
        const noSave = data.materialCosts.reduce((left, row) => left - (Math.ceil(row.amount) - row.amount) * 100, 0);
        expect(data.profitPerAction).toBeGreaterThan(0);
        expect(data.profitPerAction + noSave).toBeLessThan(0);
        expect(note).toBe('');
    });

    test.each([
        ['an unpriced output', false, () => delete mocks.books[OUT]],
        [
            'an unpriced second input',
            false,
            () => {
                mocks.items['/items/dust'] = { name: 'Dust' };
                mocks.actions['/actions/crafting/out'].inputItems.push({ itemHrid: '/items/dust', count: 1 });
            },
        ],
        ['an unpriced tea', false, () => delete mocks.books[TEA]],
        ['an estimated output', true, () => mocks.estimated.add(OUT)],
        ['an estimated input', false, () => mocks.estimated.add(STONE)],
        ['an estimated tea', true, () => mocks.estimated.add(TEA)],
    ])('%s', async (_name, stoppedByLine, spoil) => {
        liveCase();
        spoil();
        const { note, swing } = await tooltipLines();
        expect(swing !== null).toBe(stoppedByLine);
        expect(note).toBe('');
    });

    test('an upgrade item is not something Artisan saves', async () => {
        recipe([[STONE, 'Stone', 1, { ask: 10, bid: 9 }]], {
            count: 1,
            output: { ask: 1150, bid: 1100 },
            upgrade: ['/items/sword', 'Sword', { ask: 1000, bid: 900 }],
        });
        mocks.artisan = 0.112;
        const { data, note, swing } = await tooltipLines();
        expect(swing).toBeNull();
        expect(data.materialCosts[0].isUpgradeItem).toBe(true);
        expect(note).toBe('');
    });

    test('mixed Invigoration outcomes', () => {
        const data = {
            profitPerAction: 5,
            totalMaterialCost: 90,
            materialCosts: [{ itemName: 'Stone', amount: 0.9, askPrice: 100 }],
        };
        expect(artisanSwing(data)).not.toBeNull();
        expect(artisanSwing({ ...data, outcomeRuns: [] })).toBeNull();
    });
});

describe('which input is named', () => {
    test('twenty cheap materials and one dear one: the dear one, with the loss of saving nothing', async () => {
        const cheap = Array.from({ length: 20 }, (_, i) => [`/items/log_${i}`, `Log ${i}`, 3, { ask: 10, bid: 9 }]);
        recipe([...cheap, ['/items/gem', 'Gem', 1, { ask: 100_000, bid: 90_000 }]], {
            count: 1,
            output: { ask: 95_000, bid: 90_000 },
        });
        mocks.artisan = 0.112;
        const { data, note } = await tooltipLines();
        // Each Log row saves 0.664 of a 10-coin unit on an average craft
        const loss = 0.112 * 100_000 + 20 * (3 - 2.664) * 10 - data.profitPerAction;
        expect(artisanSwing(data).loss).toBeCloseTo(loss, 6);
        expect(note).toContain('unless Artisan saves the Gem (11% of crafts)');
    });

    test('two dear materials: the one whose unit is worth most, its own chance, the loss of saving neither', async () => {
        recipe(
            [
                ['/items/gem', 'Gem', 1, { ask: 100_000, bid: 90_000 }],
                ['/items/crown', 'Crown', 3, { ask: 300_000, bid: 290_000 }],
            ],
            { count: 1, output: { ask: 930_000, bid: 900_000 } }
        );
        mocks.artisan = 0.112;
        const { data, note } = await tooltipLines();
        const swing = artisanSwing(data);
        expect(swing.loss).toBeCloseTo(0.112 * 100_000 + 0.336 * 300_000 - data.profitPerAction, 6);
        expect(swing.chance).toBeCloseTo(0.336, 9);
        expect(note).toContain('unless Artisan saves one Crown (34% of crafts)');
    });
});

describe('on a hovered tooltip', () => {
    const NOTE = "Loses 50.6M a craft unless Artisan saves the Philosopher's Stone (11% of crafts)";

    /** The tooltip after the real hover entry point, and every line on it that carries the note */
    async function hover() {
        const popper = document.createElement('div');
        popper.className = 'MuiTooltip-popper';
        popper.innerHTML =
            '<div class="MuiTooltip-tooltip"><div class="ItemTooltipText_itemTooltipText__x">' +
            '<div class="ItemTooltipText_name__y"><span>Crushed Stone</span></div></div></div>';
        document.body.replaceChildren(popper);
        await tooltipPrices.handleTooltip(popper);
        const notes = [...popper.querySelectorAll('div')].filter(
            (div) => !div.children.length && div.textContent.startsWith('Loses ')
        );
        return { text: popper.textContent, notes };
    }

    test('detailed view: once, right under the Profit line', async () => {
        liveCase();
        const { text, notes } = await hover();
        expect(notes).toHaveLength(1);
        expect(notes[0].textContent).toBe(NOTE);
        expect(notes[0].previousElementSibling.textContent).toMatch(/^Profit: 4\.9M\/action/);
        expect(text).toContain('/day' + NOTE);
    });

    test('compact view: once, small, right under Net', async () => {
        liveCase();
        mocks.detailed = false;
        const { text, notes } = await hover();
        expect(text).not.toContain('Profit: ');
        expect(notes).toHaveLength(1);
        expect(notes[0].textContent).toBe(NOTE);
        expect(notes[0].previousElementSibling.textContent).toMatch(/^Net: /);
        expect(notes[0].getAttribute('style')).toContain('font-size: 0.85em');
        expect(notes[0].getAttribute('style')).toContain('#f00');
    });

    // The live case averages 4.9M a craft before any drop
    describe.each([
        ['detailed', true],
        ['compact', false],
    ])('%s view with an estimated bonus drop', (_name, detailed) => {
        const drop = (hrid, revenuePerAction, extra = {}) => {
            mocks.detailed = detailed;
            mocks.items[hrid] = { name: 'Drop', ...extra };
            mocks.books[hrid] = { ask: revenuePerAction, bid: revenuePerAction };
            mocks.drops = [{ itemHrid: hrid, itemName: 'Drop', revenuePerAction, taxExempt: true }];
        };

        test('one too small to change the sign keeps the line', async () => {
            liveCase();
            drop('/items/essence', 1_000_000);
            mocks.estimated.add('/items/essence');
            expect((await hover()).notes).toHaveLength(1);
        });

        test('one the gain rests on drops the line', async () => {
            liveCase();
            mocks.books[OUT] = { ask: 1_830_000, bid: 1_734_000 };
            drop('/items/essence', 10_000_000);
            mocks.estimated.add('/items/essence');
            const { text, notes } = await hover();
            expect(text).toContain(detailed ? 'Profit: 6.8M/action' : 'Net: ');
            expect(notes).toHaveLength(0);
        });

        test('the same drop at a real price keeps it', async () => {
            liveCase();
            mocks.books[OUT] = { ask: 1_830_000, bid: 1_734_000 };
            drop('/items/essence', 10_000_000);
            expect((await hover()).notes).toHaveLength(1);
        });

        test('a crate holding an estimated item counts the same way', async () => {
            liveCase();
            mocks.books[OUT] = { ask: 1_830_000, bid: 1_734_000 };
            drop('/items/crate', 10_000_000, { isOpenable: true });
            mocks.crateEstimates = 1;
            expect((await hover()).notes).toHaveLength(0);
        });
    });

    describe.each([
        ['detailed', true],
        ['compact', false],
    ])('%s view with several units or inputs', (_name, detailed) => {
        const GEM = ['/items/gem', 'Gem', 1, { ask: 100_000, bid: 90_000 }];
        const CROWNS = ['/items/crown', 'Crown', 3, { ask: 300_000, bid: 290_000 }];
        const PEARL = ['/items/pearl', 'Pearl', 1, { ask: 100_000, bid: 90_000 }];
        const LOGS = ['/items/log', 'Log', 3, { ask: 10, bid: 9 }];

        test.each([
            [
                'neither deciding: the other alone pays',
                [GEM, CROWNS],
                940_000,
                'Loses 97.6K a craft when Artisan saves nothing (59% of crafts)',
            ],
            [
                'two dear inputs that each pay alone',
                [GEM, PEARL],
                195_000,
                'Loses 12.8K a craft when Artisan saves nothing (79% of crafts)',
            ],
            [
                'a dear input beside a cheap fractional one',
                [GEM, LOGS],
                95_000,
                'Loses 8.8K a craft unless Artisan saves the Gem (11% of crafts)',
            ],
            [
                'three of the named one',
                [CROWNS],
                850_000,
                'Loses 84.0K a craft unless Artisan saves one Crown (34% of crafts)',
            ],
        ])('%s', async (_case, inputs, ask, expected) => {
            recipe(inputs, { count: 1, output: { ask, bid: ask } });
            mocks.artisan = 0.112;
            mocks.detailed = detailed;
            const { notes } = await hover();
            expect(notes.map((note) => note.textContent)).toEqual([expected]);
        });
    });
});
