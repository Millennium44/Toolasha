/**
 * Retransmuting in the queue's catalyst estimate: a transmute that returns its own input gets more
 * attempts from a stack, and an earlier transmute row's expected outputs feed a later row.
 *
 * (Fixtures and mocks follow action-time-display.queue-catalysts.test.js.)
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));

const game = vi.hoisted(() => ({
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
const ICE_SPEAR = '/items/ice_spear';
const FLAME_ARROW = '/items/flame_arrow';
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
    game.itemDetails[STAR_FRUIT].alchemyDetail.transmuteDropTable = [
        { itemHrid: STAR_FRUIT, dropRate: 0.35, minCount: 1, maxCount: 1 },
    ];
    game.itemDetails[ICE_SPEAR] = {
        hrid: ICE_SPEAR,
        name: 'Ice Spear',
        itemLevel: 1,
        sellPrice: 0,
        alchemyDetail: {
            bulkMultiplier: 1,
            transmuteSuccessRate: 0.5,
            transmuteDropTable: [{ itemHrid: FLAME_ARROW, dropRate: 0.5, minCount: 1, maxCount: 3 }],
        },
    };
    game.itemDetails[FLAME_ARROW] = {
        hrid: FLAME_ARROW,
        name: 'Flame Arrow',
        itemLevel: 1,
        sellPrice: 0,
        alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: [] },
    };
    game.currentActions = [];
});

afterEach(() => {
    actionTimeDisplay._lastQueueMenu = null;
});

const NOTE = '(expected, counting retransmuted outputs)';

describe('retransmuting in the catalyst estimate', () => {
    test('a self-returning item gets more attempts from its stack, and the footer says expected', async () => {
        game.inventory = [stack(STAR_FRUIT, 100), stack(COIN, 1e12), stack(TRANS_CAT, 10)];
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { catalyst: TRANS_CAT, maxCount: 500 })];
        const menu = await draw(['Transmute: Star Fruit']);

        // 57.5% success x 0.35 back = 0.20125 returned: 100 / 0.79875 = 125 attempts x 0.575 = 71.9
        expect(catalystLines(menu)).toEqual(['catalysts: ~72']);
        expect(footer().textContent).toContain('Catalysts: ~72 Catalyst Of Transmutation needed, you hold 10');
        expect(footer().textContent).toContain(NOTE);
    });

    test("a chained row counts the earlier row's expected outputs as its input", async () => {
        game.inventory = [stack(ICE_SPEAR, 100), stack(COIN, 1e12), stack(TRANS_CAT, 1000)];
        game.currentActions = [
            row(1, TRANSMUTE, ICE_SPEAR, { catalyst: TRANS_CAT, maxCount: 100 }),
            row(2, TRANSMUTE, FLAME_ARROW, { catalyst: TRANS_CAT }),
        ];
        const menu = await draw(['Transmute: Ice Spear', 'Transmute: Flame Arrow']);

        // Row 1: 100 x 0.575 = 57.5. It returns 100 x 0.575 x 0.5 x 2 = 57.5 Flame Arrows, none held,
        // so row 2 can run 57 attempts x 0.575 = 32.8
        expect(catalystLines(menu)).toEqual(['catalysts: ~58', 'catalysts: ~33']);
        expect(footer().textContent).toContain('Catalysts: ~91 Catalyst Of Transmutation needed');
        expect(footer().textContent).toContain(NOTE);
    });

    test('an endless row ahead of the chain leaves the later row with no retransmuted input', async () => {
        const MILK = '/actions/milking/cow';
        game.actionDetails[MILK] = {
            hrid: MILK,
            name: 'Milk Cow',
            type: '/action_types/milking',
            inputItems: [],
            outputItems: [{ itemHrid: '/items/milk', count: 1 }],
            experienceGain: { skillHrid: '/skills/milking', value: 50 },
        };
        game.inventory = [stack(COIN, 1e12), stack(TRANS_CAT, 5)];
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
            row(2, TRANSMUTE, FLAME_ARROW, { catalyst: TRANS_CAT }),
        ];
        const header = document.createElement('div');
        header.className = 'Header_actionName_abc123';
        header.textContent = 'Milk Cow';
        document.body.appendChild(header);
        await draw(['Transmute: Flame Arrow']);

        // Nothing held and nothing produced: no catalysts, so no line and no note
        expect(footer().textContent).not.toContain('Catalysts:');
        expect(footer().textContent).not.toContain(NOTE);
    });

    test('a counted row with no self-return and no chain keeps its exact figure, with no note', async () => {
        game.inventory = [stack(FLAME_ARROW, 100), stack(COIN, 1e12), stack(TRANS_CAT, 500)];
        game.currentActions = [row(1, TRANSMUTE, FLAME_ARROW, { catalyst: TRANS_CAT, maxCount: 100 })];
        const menu = await draw(['Transmute: Flame Arrow']);

        expect(catalystLines(menu)).toEqual(['catalysts: ~58']);
        expect(footer().textContent).not.toContain(NOTE);
    });

    test('a row with no catalyst set stays unchanged even with a self-returning item', async () => {
        game.currentActions = [row(1, TRANSMUTE, STAR_FRUIT, { maxCount: 100 })];
        const menu = await draw(['Transmute: Star Fruit']);

        expect(catalystLines(menu)).toEqual([]);
        expect(footer().textContent).not.toContain(NOTE);
    });
});
