/**
 * The catalysts a queued alchemy row will use, on the row and in the panel's footer.
 *
 * - A row with a catalyst set shows "catalysts: ~N", at the draw the material limit and the ledger
 *   already use (a catalyst is spent on each success).
 * - A counted row uses its remaining request; an endless row uses the attempts that fit in the
 *   24 hour sim window. Both are capped by the input and coins the row holds, never by the
 *   catalysts themselves, or a shortage could never show.
 * - The footer totals each catalyst type against what the bag held before the queue spent
 *   anything, in red when short, with a note when an endless row was counted over the window.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../utils/talisman-bonuses.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        talismanStat: (equipment, ...names) =>
            names.includes(original.SKILLING_SPECIAL_STATS.conservation)
                ? game.conservation
                : original.talismanStat(equipment, ...names),
    };
});

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));

const game = vi.hoisted(() => ({
    conservation: 0,
    currentActions: [],
    actionDetails: {},
    itemDetails: {},
    inventory: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetails }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [],
        getEquipment: () => [],
        getCurrentCharacterId: () => 'char1',
        characterData: { characterLoadoutMap: {} },
        on: () => () => {},
    },
}));

// 10 seconds an attempt, no efficiency: 24 hours is 8,640 attempts
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: 10, totalEfficiency: 0 }),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'actionQueue',
        getSettingValue: (key, fallback) => (key === 'actionQueue_showValue' ? false : fallback),
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_LOSS: '#f87171',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => false, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ calcXpPerAction: () => 0 }));

// The calculator's success-rate arithmetic: base × (1 + catalyst bonus)
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        baseSuccessRateFor: (type, itemDetails) =>
            type === 'coinify'
                ? 0.7
                : type === 'transmute'
                  ? itemDetails?.alchemyDetail?.transmuteSuccessRate || 0
                  : 0.6,
        catalystSuccessBonus: (hrid) => (hrid ? 0.15 : 0),
        getUnderLevelPenalty: () => 0,
        calculateSuccessRateBreakdown: (base, catalyst, tea, penalty) => ({
            total: Math.min(1, base * (1 + catalyst + penalty + (tea ?? 0))),
        }),
        calculateCoinifyProfit: () => null,
        calculateDecomposeProfit: () => null,
        calculateTransmuteProfit: () => null,
        calculateTransmuteMetrics: () => null,
    },
}));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const TRANSMUTE = '/actions/alchemy/transmute';
const COINIFY = '/actions/alchemy/coinify';
const STAR_FRUIT = '/items/star_fruit';
const FORAGING_ESSENCE = '/items/foraging_essence';
const TRANS_CAT = '/items/catalyst_of_transmutation';
const COIN_CAT = '/items/catalyst_of_coinification';
const COIN = '/items/coin';
const INVENTORY = '/item_locations/inventory';

const stack = (itemHrid, count) => ({ itemHrid, count, enhancementLevel: 0, itemLocationHrid: INVENTORY });
const hashFor = (itemHrid) => `char1::${INVENTORY}::${itemHrid}::0`;

function row(id, actionHrid, itemHrid, { catalyst = '', maxCount = 0 } = {}) {
    return {
        id,
        ordinal: id,
        actionHrid,
        primaryItemHash: hashFor(itemHrid),
        secondaryItemHash: catalyst ? hashFor(catalyst) : '',
        hasMaxCount: maxCount > 0,
        maxCount,
        currentCount: 0,
    };
}

function queueMenu(labels) {
    const parent = document.createElement('div');
    const menu = document.createElement('div');
    menu.className = 'QueuedActions_queuedActionsEditMenu__x';
    menu.innerHTML = labels
        .map(
            (label, index) => `
        <div class="QueuedActions_action__item">
            <div class="QueuedActions_actionText__y">
                <div class="QueuedActions_text__z">#${index + 1}${label}</div>
            </div>
        </div>`
        )
        .join('');
    parent.appendChild(menu);
    document.body.appendChild(parent);
    return menu;
}

const catalystLines = (root) => [...root.querySelectorAll('.mwi-queue-action-catalysts')].map((el) => el.textContent);
const footer = () => document.querySelector('#mwi-queue-total-time');
const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};
async function draw(labels) {
    const menu = queueMenu(labels);
    actionTimeDisplay.injectQueueTimes(menu);
    await flush();
    return menu;
}

beforeEach(() => {
    document.body.innerHTML = '';
    game.actionDetails = {
        [TRANSMUTE]: { hrid: TRANSMUTE, name: 'Transmute', type: '/action_types/alchemy', inputItems: [] },
        [COINIFY]: { hrid: COINIFY, name: 'Coinify', type: '/action_types/alchemy', inputItems: [] },
    };
    game.itemDetails = {
        [STAR_FRUIT]: {
            hrid: STAR_FRUIT,
            name: 'Star Fruit',
            itemLevel: 1,
            sellPrice: 0,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: [] },
        },
        [FORAGING_ESSENCE]: {
            hrid: FORAGING_ESSENCE,
            name: 'Foraging Essence',
            itemLevel: 1,
            sellPrice: 0,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: [] },
        },
        [TRANS_CAT]: { hrid: TRANS_CAT, name: 'Catalyst Of Transmutation' },
        [COIN_CAT]: { hrid: COIN_CAT, name: 'Catalyst Of Coinification' },
    };
    // Plenty of input and coins: only the request or the window binds unless a test says otherwise
    game.inventory = [stack(STAR_FRUIT, 1e6), stack(FORAGING_ESSENCE, 1e6), stack(COIN, 1e12)];
    game.currentActions = [];
    game.conservation = 0;
});

afterEach(() => {
    actionTimeDisplay._lastQueueMenu = null;
});

describe('catalysts on a queued alchemy row', () => {
    test('a counted transmute shows the catalysts its remaining request uses', async () => {
        game.inventory.push(stack(TRANS_CAT, 500));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 })];
        const menu = await draw(['Transmute: Star Fruit']);

        // 100 attempts at 0.5 × 1.15 = 57.5% success: 57.5 catalysts, shown whole
        expect(catalystLines(menu)).toEqual(['catalysts: ~58']);
        expect(footer().textContent).toContain('Catalysts: ~58 Catalyst Of Transmutation needed, you hold 500');
        expect(footer().textContent).not.toContain('sim window');
    });

    test('a talisman keeping 25% of catalysts cuts the row and the footer by a quarter', async () => {
        game.conservation = 0.25;
        game.inventory.push(stack(TRANS_CAT, 5000));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 1000 })];
        const menu = await draw(['Transmute: Star Fruit']);

        // 1000 attempts at 57.5% = 575 uses; a quarter kept leaves 431.25
        expect(catalystLines(menu)).toEqual(['catalysts: ~432']);
        expect(footer().textContent).toContain('Catalysts: ~432 Catalyst Of Transmutation needed, you hold 5.00K');
    });

    test('without a talisman the same row is unchanged', async () => {
        game.inventory.push(stack(TRANS_CAT, 5000));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 1000 })];
        const menu = await draw(['Transmute: Star Fruit']);

        expect(catalystLines(menu)).toEqual(['catalysts: ~575']);
    });

    test('a transmute with no catalyst set shows nothing and adds no footer line', async () => {
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { maxCount: 100 })];
        const menu = await draw(['Transmute: Star Fruit']);

        expect(catalystLines(menu)).toEqual([]);
        expect(footer().textContent).not.toContain('Catalysts:');
    });

    test('an endless transmute is counted over the sim window and the footer says so', async () => {
        game.inventory.push(stack(TRANS_CAT, 3000));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT })];
        const menu = await draw(['Transmute: Star Fruit']);

        // 8,640 attempts in 24 hours × 0.575 = 4,968 — more than the 3,000 held, so the
        // shortfall shows even though the catalysts alone would have cut the row to 5,217 attempts
        expect(catalystLines(menu)).toEqual(['catalysts: ~4.97K in 24h']);
        const text = footer().textContent;
        expect(text).toContain('Catalysts: ~4.97K Catalyst Of Transmutation needed, you hold 3.00K');
        expect(text).toContain('(∞ actions counted over the sim window)');
        expect(footer().innerHTML).toContain('color: #f87171');
    });

    test('an endless row whose input runs out first is capped by the input, not the window', async () => {
        game.inventory = [stack(STAR_FRUIT, 100), stack(COIN, 1e12), stack(TRANS_CAT, 10)];
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT })];
        const menu = await draw(['Transmute: Star Fruit']);

        expect(catalystLines(menu)).toEqual(['catalysts: ~58']);
    });

    test('held catalysts that cover the need are not flagged', async () => {
        game.inventory.push(stack(TRANS_CAT, 9000));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT })];
        await draw(['Transmute: Star Fruit']);

        expect(footer().textContent).toContain('you hold 9.00K');
        expect(footer().innerHTML).not.toContain('color: #f87171');
    });

    test('two catalyst types are totaled apart, and rows of one type add up', async () => {
        game.inventory.push(stack(TRANS_CAT, 10), stack(COIN_CAT, 1000));
        game.currentActions = [
            row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
            row(2, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
            row(3, COINIFY, FORAGING_ESSENCE, { catalyst: COIN_CAT, maxCount: 50 }),
        ];
        const menu = await draw(['Transmute: Star Fruit', 'Transmute: Star Fruit', 'Coinify: Foraging Essence']);

        // Coinify: 50 × 0.7 × 1.15 = 40.25
        expect(catalystLines(menu)).toEqual(['catalysts: ~58', 'catalysts: ~58', 'catalysts: ~41']);
        const text = footer().textContent;
        expect(text).toContain('Catalysts: ~116 Catalyst Of Transmutation needed, you hold 10');
        expect(text).toContain('Catalysts: ~41 Catalyst Of Coinification needed, you hold 1.00K');
    });

    test('redrawing the panel replaces the catalyst line rather than stacking another', async () => {
        game.inventory.push(stack(TRANS_CAT, 500));
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 })];
        const menu = queueMenu(['Transmute: Star Fruit']);
        for (let pass = 0; pass < 3; pass++) {
            actionTimeDisplay.injectQueueTimes(menu);
            await flush();
        }

        expect(catalystLines(menu)).toEqual(['catalysts: ~58']);
        expect(footer().textContent.match(/Catalysts: ~58/g)).toHaveLength(1);
    });
});

describe('catalysts the bag cannot cover', () => {
    test('two counted rows over 100 inputs and no catalysts do not both claim the whole stack', async () => {
        game.inventory = [stack(STAR_FRUIT, 100), stack(COIN, 1e12)];
        game.currentActions = [
            row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
            row(2, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
        ];
        const menu = await draw(['Transmute: Star Fruit', 'Transmute: Star Fruit']);

        // 100 inputs at 57.5% success: 58 catalysts for the first row, none left for the second
        expect(catalystLines(menu)[0]).toBe('catalysts: ~58');
        expect(footer().textContent).toContain('Catalysts: ~58 Catalyst Of Transmutation needed, you hold 0');
    });
});

describe('catalysts under Conservation', () => {
    const limitFor = (held) => {
        const lookup = actionTimeDisplay.buildInventoryLookup([
            stack(STAR_FRUIT, 1e6),
            stack(COIN, 1e12),
            stack(TRANS_CAT, held),
        ]);
        const action = row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100000 });
        return actionTimeDisplay.calculateMaterialLimit(game.actionDetails[TRANSMUTE], lookup, 0, action);
    };

    test('a row capped by the catalysts it holds runs 1/(1 - 25%) more attempts', () => {
        // 575 held at 57.5% success: 1000 attempts, or 1333 when a quarter of the catalysts are kept
        expect(limitFor(575).maxActions).toBe(1000);
        game.conservation = 0.25;
        expect(limitFor(575).maxActions).toBe(1333);
    });

    test('the ledger spends the lower figure, so a later row sees more left', () => {
        const spendOf = () => {
            const lookup = actionTimeDisplay.buildInventoryLookup([
                stack(STAR_FRUIT, 1e6),
                stack(COIN, 1e12),
                stack(TRANS_CAT, 1000),
            ]);
            const action = row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 1000 });
            actionTimeDisplay.deductQueueActionMaterials(lookup, game.actionDetails[TRANSMUTE], action, {
                count: 1000,
                isTrulyInfinite: false,
            });
            return lookup.byHrid[TRANS_CAT];
        };
        expect(spendOf()).toBeCloseTo(1000 - 575, 6);
        game.conservation = 0.25;
        expect(spendOf()).toBeCloseTo(1000 - 431.25, 6);
    });
});

describe('catalysts behind an endless action', () => {
    test('rows after an endless running action are still totaled, with a note saying so', async () => {
        const MILK = '/actions/milking/cow';
        game.actionDetails[MILK] = {
            hrid: MILK,
            name: 'Milk Cow',
            type: '/action_types/milking',
            inputItems: [],
            outputItems: [{ itemHrid: '/items/milk', count: 1 }],
            experienceGain: { skillHrid: '/skills/milking', value: 50 },
        };
        game.inventory.push(stack(TRANS_CAT, 50));
        game.currentActions = [
            {
                id: 9,
                ordinal: 0,
                actionHrid: MILK,
                primaryItemHash: '',
                secondaryItemHash: '',
                hasMaxCount: false,
                maxCount: 0,
                currentCount: 0,
            },
            row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
            row(2, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 100 }),
        ];
        const header = document.createElement('div');
        header.className = 'Header_actionName_abc123';
        header.textContent = 'Milk Cow';
        document.body.appendChild(header);
        const menu = await draw(['Transmute: Star Fruit', 'Transmute: Star Fruit']);

        expect(catalystLines(menu)).toEqual(['catalysts: ~58', 'catalysts: ~58']);
        expect(footer().textContent).toContain('Catalysts: ~116 Catalyst Of Transmutation needed, you hold 50');
        expect(footer().innerHTML).toContain('color: #f87171');
        expect(footer().textContent).toContain('(counted as if the endless action before it ends)');
    });
});
