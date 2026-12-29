/**
 * Profit per hour on the queued rows and the total, and the two-line footer.
 *
 * A row's rate is its shown total over its own whole duration. The total's rate divides by the time of
 * exactly the rows it counts, so an unpriced or endless row puts neither profit nor time into it.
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
    elapsed: 0,
    settings: {},
    gathering: {},
    alchemy: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetails }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => game.elapsed,
        getSkills: () => [],
        getEquipment: () => [],
        getCurrentCharacterId: () => 'char1',
        characterData: { characterLoadoutMap: {} },
        on: () => () => {},
    },
}));

// 10 seconds an action, no efficiency: 360 actions are one hour
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: 10, totalEfficiency: 0 }),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'actionQueue',
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_LOSS: '#f87171',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({
    calculateGatheringProfit: async (actionHrid) => game.gathering[actionHrid] ?? null,
}));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ calcXpPerAction: () => 0 }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        baseSuccessRateFor: () => 0.5,
        catalystSuccessBonus: (hrid) => (hrid ? 0.15 : 0),
        getUnderLevelPenalty: () => 0,
        calculateSuccessRateBreakdown: (base, catalyst) => ({ total: base * (1 + catalyst) }),
        calculateCoinifyProfit: () => null,
        calculateDecomposeProfit: () => null,
        calculateTransmuteProfit: () => game.alchemy,
        calculateTransmuteMetrics: () => null,
    },
}));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const MILK = '/actions/milking/cow';
const HOLY = '/actions/milking/holy_cow';
const TRANSMUTE = '/actions/alchemy/transmute';
const STAR_FRUIT = '/items/star_fruit';
const TRANS_CAT = '/items/catalyst_of_transmutation';
const PRIME_CAT = '/items/prime_catalyst';
const INVENTORY = '/item_locations/inventory';

const stack = (itemHrid, count) => ({ itemHrid, count, enhancementLevel: 0, itemLocationHrid: INVENTORY });
const hashFor = (itemHrid) => `char1::${INVENTORY}::${itemHrid}::0`;
const gatherer = (hrid, name) => ({ hrid, name, type: '/action_types/milking', inputItems: [], outputItems: [] });

/** One item an action at `price`; the market keeps 4% of the sale. */
const gathering = (price, { drinkCostPerHour = 0, missingPrice = false } = {}) => ({
    actionsPerHour: 360,
    baseOutputs: [
        {
            itemHrid: '/items/milk',
            name: 'Milk',
            itemsPerHour: 360,
            itemsPerAction: 1,
            revenuePerAction: price,
            dropRate: 1,
            priceEach: price,
            revenuePerHour: price * 360,
            missingPrice,
        },
    ],
    bonusRevenue: { bonusDrops: [], hasMissingPrices: false },
    drinkCostPerHour,
    efficiencyMultiplier: 1,
    hasMissingPrices: missingPrice,
});

function action(id, actionHrid, maxCount, { item = '', catalyst = '' } = {}) {
    return {
        id,
        ordinal: id,
        actionHrid,
        primaryItemHash: item ? hashFor(item) : '',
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

const footer = () => document.querySelector('#mwi-queue-total-time');
const figure = (name) => footer()?.querySelector(`[data-mwi-queue-figure="${name}"]`)?.textContent ?? '';
const rows = (menu) => [...menu.querySelectorAll('.mwi-queue-action-profit')].map((el) => el.textContent);
const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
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
        [MILK]: gatherer(MILK, 'Milk Cow'),
        [HOLY]: gatherer(HOLY, 'Holy Cow'),
        [TRANSMUTE]: { hrid: TRANSMUTE, name: 'Transmute', type: '/action_types/alchemy', inputItems: [] },
    };
    game.itemDetails = {
        [STAR_FRUIT]: {
            hrid: STAR_FRUIT,
            name: 'Star Fruit',
            itemLevel: 1,
            sellPrice: 0,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: [] },
        },
        [TRANS_CAT]: { hrid: TRANS_CAT, name: 'Catalyst Of Transmutation' },
        [PRIME_CAT]: { hrid: PRIME_CAT, name: 'Prime Catalyst' },
    };
    game.inventory = [stack(STAR_FRUIT, 1e6), stack('/items/coin', 1e12)];
    game.currentActions = [];
    game.elapsed = 0;
    game.settings = {};
    game.gathering = { [MILK]: gathering(1000), [HOLY]: gathering(5000) };
    game.alchemy = { profitPerHour: 36_000, revenuePerHour: 72_000, actionsPerHour: 360 };
});

afterEach(() => {
    actionTimeDisplay._lastQueueMenu = null;
});

describe('profit per hour on the rows', () => {
    test('an alchemy row and a gathering row each divide their total by their own time', async () => {
        game.currentActions = [action(1, TRANSMUTE, 720, { item: STAR_FRUIT }), action(2, MILK, 1080)];
        const menu = await draw(['Transmute: Star Fruit', 'Milk Cow']);

        expect(rows(menu)).toEqual(['Profit: +72.00K (36.00K/hr)', 'Profit: +1.04M (345.60K/hr)']);
    });

    test('a loss carries its sign on the total and the rate, on the row and in the footer', async () => {
        game.gathering[MILK] = gathering(1000, { drinkCostPerHour: 400_000 });
        game.currentActions = [action(1, MILK, 720)];
        const menu = await draw(['Milk Cow']);

        expect(rows(menu)).toEqual(['Profit: -108.80K (-54.40K/hr)']);
        expect(figure('Total profit')).toBe('-108.80K (-54.40K/hr)');
    });
});

describe('profit per hour on the total', () => {
    test('two rows of different lengths: the summed profit over the summed time', async () => {
        game.currentActions = [action(1, MILK, 360), action(2, HOLY, 1080)];
        await draw(['Milk Cow', 'Holy Cow']);

        // 345.6K in 1h and 5.18M in 3h: 5.53M over 4h, not the mean of the two rates
        expect(footer().textContent).toBe('4h 00m 00s · +5.53M (1.38M/hr)');
        expect(footer().querySelector('[data-mwi-queue-figure="Total time"]').title).toBe('Total time');
        expect(footer().querySelector('[data-mwi-queue-figure="Total profit"]').title).toBe('Total profit');
    });

    test('an unpriced row puts neither its profit nor its time into the rate', async () => {
        game.gathering[HOLY] = gathering(5000, { missingPrice: true });
        game.currentActions = [action(1, MILK, 360), action(2, HOLY, 1080)];
        const menu = await draw(['Milk Cow', 'Holy Cow']);

        expect(rows(menu)).toEqual(['Profit: +345.60K (345.60K/hr)', '']);
        expect(figure('Total profit')).toBe('+345.60K (345.60K/hr) + [?]');
    });

    test('an endless row and what sits behind it stay out of the rate', async () => {
        game.currentActions = [action(1, MILK, 360), action(2, MILK, 0), action(3, HOLY, 1080)];
        const menu = await draw(['Milk Cow', 'Milk Cow', 'Holy Cow']);

        expect(figure('Total time')).toBe('1h 00m 00s + [∞]');
        expect(figure('Total profit')).toBe('+345.60K (345.60K/hr) + [?]');
        // The row behind still says its own figure
        expect(rows(menu)[1]).toBe('Profit: +5.18M (1.73M/hr)');
    });

    test('the running action divides by the whole units its profit covers, not the time left', async () => {
        const header = document.createElement('div');
        header.className = 'Header_actionName__x';
        header.textContent = 'Milk Cow';
        document.body.appendChild(header);
        game.elapsed = 9;
        // The menu is only drawn with a queued row; an unpriced one leaves the rate to the running action
        game.gathering[HOLY] = gathering(5000, { missingPrice: true });
        game.currentActions = [action(1, MILK, 1), action(2, HOLY, 1)];
        await draw(['Holy Cow']);

        // One 10s action with 1s left: 960 coins over 10s, not over 1s
        expect(figure('Total time')).toBe('11s');
        expect(figure('Total profit')).toBe('+960 (345.60K/hr) + [?]');
        header.remove();
    });

    test('a counted row with no known duration leaves the total without a rate', async () => {
        const total = document.createElement('div');
        total.id = 'mwi-queue-total-time';
        document.body.appendChild(total);
        const calculate = vi.spyOn(actionTimeDisplay, 'calculateProfitForAction').mockResolvedValue(5_000);
        try {
            await actionTimeDisplay.calculateAndDisplayTotalProfit(
                total,
                [{ timeSeconds: 3600 }, { timeSeconds: Infinity }],
                'Total time: 1h',
                queueMenu([])
            );
        } finally {
            calculate.mockRestore();
        }

        expect(figure('Total profit')).toBe('+10.00K');
    });

    test.each([
        ['profit', 'Total profit', 'profit unknown'],
        ['estimated_value', 'Estimated value', 'value unknown'],
    ])('a total with nothing to count says so in words and why on hover (%s)', async (mode, name, words) => {
        game.settings.actionQueue_valueMode = mode;
        game.gathering[HOLY] = gathering(5000, { missingPrice: true });
        game.currentActions = [action(1, HOLY, 0), action(2, MILK, 360)];
        const menu = await draw(['Holy Cow', 'Milk Cow']);

        expect(figure(name)).toBe(words);
        const title = footer().querySelector(`[data-mwi-queue-figure="${name}"]`).title;
        expect(title).toContain(`${name} unknown: `);
        expect(title).toContain('behind an endless one');
        // The row behind the endless one still has its own figure
        expect(rows(menu).at(-1)).toMatch(/hr\)$/);
    });

    test('estimated value says so in the figure', async () => {
        game.settings.actionQueue_valueMode = 'estimated_value';
        game.currentActions = [action(1, MILK, 360)];
        const menu = await draw(['Milk Cow']);

        expect(rows(menu)).toEqual(['Value: +360.00K (360.00K/hr)']);
        expect(figure('Estimated value')).toBe('+360.00K value (360.00K/hr)');
        expect(footer().querySelector('[data-mwi-queue-figure="Estimated value"]').title).toBe('Estimated value');
    });

    test('with the value setting off there is no profit and no rate anywhere', async () => {
        game.settings.actionQueue_showValue = false;
        game.currentActions = [action(1, MILK, 360)];
        const menu = await draw(['Milk Cow']);

        expect(rows(menu)).toEqual([]);
        expect(footer().textContent).toBe('Total time: 1h 00m 00s');
        expect(footer().textContent).not.toContain('/hr');
    });
});

describe('the catalyst line and its note', () => {
    const transmuteRow = (id, catalyst, count) => action(id, TRANSMUTE, count, { item: STAR_FRUIT, catalyst });
    const toggle = () => footer().querySelector('[data-mwi-queue-note-toggle]');
    const note = () => footer().querySelector('[data-mwi-queue-note]');

    test('enough catalysts: need of held, in the normal color, with no ⓘ when there is no note', async () => {
        game.inventory.push(stack(TRANS_CAT, 500));
        game.currentActions = [transmuteRow(1, TRANS_CAT, 100)];
        await draw(['Transmute: Star Fruit']);

        expect(footer().lastElementChild.textContent).toBe('Catalyst Of Transmutation: ~58 of 500');
        expect(footer().innerHTML).not.toContain('color: #f87171');
        expect(toggle()).toBeNull();
    });

    test('short of catalysts: said plainly, in red', async () => {
        game.inventory.push(stack(TRANS_CAT, 20));
        game.currentActions = [transmuteRow(1, TRANS_CAT, 100)];
        await draw(['Transmute: Star Fruit']);

        const span = footer().lastElementChild.querySelector('span');
        expect(span.textContent).toBe('Catalyst Of Transmutation: need ~58, have 20');
        expect(span.getAttribute('style')).toContain('#f87171');
    });

    test('two catalysts share the smaller line', async () => {
        game.inventory.push(stack(TRANS_CAT, 500), stack(PRIME_CAT, 9));
        game.currentActions = [transmuteRow(1, TRANS_CAT, 100), transmuteRow(2, PRIME_CAT, 100)];
        await draw(['Transmute: Star Fruit', 'Transmute: Star Fruit']);

        expect(footer().lastElementChild.textContent).toBe(
            'Catalyst Of Transmutation: ~58 of 500 · Prime Catalyst: need ~58, have 9'
        );
    });

    test('the ⓘ opens and closes by click, keeps the press to itself, and stays open over a redraw', async () => {
        game.inventory.push(stack(TRANS_CAT, 9000));
        game.currentActions = [transmuteRow(1, TRANS_CAT, 0)];
        const menu = await draw(['Transmute: Star Fruit']);
        const outside = vi.fn();
        document.body.addEventListener('click', outside);

        expect(note().hidden).toBe(true);
        expect(toggle().title).toBe('(∞ actions counted over the sim window)');
        toggle().click();
        expect(note().hidden).toBe(false);
        expect(toggle().getAttribute('aria-expanded')).toBe('true');

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();
        expect(note().hidden).toBe(false);

        toggle().click();
        expect(note().hidden).toBe(true);
        expect(toggle().getAttribute('aria-expanded')).toBe('false');
        expect(outside).not.toHaveBeenCalled();
        document.body.removeEventListener('click', outside);
    });
});
