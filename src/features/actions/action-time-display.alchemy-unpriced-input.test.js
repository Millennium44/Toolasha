/**
 * An alchemy input with no price (an enhanced item nobody lists) leaves the row's Profit unknown,
 * but not its experience or the coins a coinify pays out.
 *
 * The XP line and the coinify Cash line read the success rate, attempts per hour and coins per
 * attempt off the row's profit result, which is null when the input is unpriced, so the row read
 * "XP: ?" and had no Cash line. Transmute already fell back on price-independent metrics; coinify
 * and decompose now do too. Profit stays absent (never a zero) and the footer stays incomplete.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/tooltip-observer.js', () => ({
    default: { register: () => () => {}, onTooltip: () => () => {} },
}));

const game = vi.hoisted(() => ({
    currentActions: [],
    actionDetails: {},
    inventory: [],
    itemDetailMap: {},
    /** The price-independent figures the calculator answers, by alchemy type */
    metrics: {},
    metricCalls: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetailMap[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetailMap }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [],
        getEquipment: () => [],
        getCurrentCharacterId: () => 'char1',
        get characterData() {
            return { characterLoadoutMap: {} };
        },
        on: () => () => {},
    },
}));

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: 10, totalEfficiency: 0 }),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'actionQueue' || key === 'actionBar_showProfit',
        getSettingValue: (key, fallback) => {
            if (key === 'actionQueue_showXp') return true;
            if (key === 'actionQueue_showValue') return true;
            return fallback;
        },
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_WARNING: '#fa0',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({
    default: { calculate: async () => null, calculateProfit: async () => null },
}));
// The input has no price: every profit calculator answers null, the metrics do not
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: () => null,
        calculateDecomposeProfit: () => null,
        calculateTransmuteProfit: () => null,
        calculateTransmuteMetrics: () => null,
        calculateAlchemyMetrics: (actionType, ...rest) => {
            game.metricCalls.push([actionType, ...rest]);
            return game.metrics[actionType] ?? null;
        },
    },
}));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: 1 }),
}));
vi.mock('../../utils/liquidity-cap.js', () => ({
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    capProfitData: async (profitData) => profitData,
    liquidityMarkerHtml: () => '',
}));
vi.mock('../../utils/calibration-badge.js', () => ({ calibrationBadgeFor: () => null, badgeHtml: () => '' }));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const COINIFY = '/actions/alchemy/coinify';
const DECOMPOSE = '/actions/alchemy/decompose';
const BOTTOMS = '/items/enhancers_bottoms';
const QUIVER = '/items/chimerical_quiver_refined';

const coinify = { hrid: COINIFY, name: 'Coinify', type: '/action_types/alchemy', inputItems: [] };
const decompose = { hrid: DECOMPOSE, name: 'Decompose', type: '/action_types/alchemy', inputItems: [] };

/** An alchemy row as the game queues it: the item and its level ride in primaryItemHash. */
function alchemyAction(id, actionHrid, itemHrid, maxCount, enhancementLevel) {
    return {
        id,
        ordinal: id,
        actionHrid,
        primaryItemHash: `161296::/item_locations/inventory::${itemHrid}::${enhancementLevel}`,
        secondaryItemHash: '',
        hasMaxCount: maxCount > 0,
        maxCount,
        currentCount: 0,
    };
}

const held = (itemHrid, enhancementLevel, count) => ({
    itemHrid,
    itemLocationHrid: '/item_locations/inventory',
    enhancementLevel,
    count,
});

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

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
    document.body.innerHTML = '';
    game.itemDetailMap = {
        [BOTTOMS]: {
            hrid: BOTTOMS,
            itemLevel: 20,
            sellPrice: 150,
            alchemyDetail: { bulkMultiplier: 1, isCoinifiable: true },
        },
        [QUIVER]: {
            hrid: QUIVER,
            itemLevel: 40,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/x', count: 1 }] },
        },
    };
    game.actionDetails = { [COINIFY]: coinify, [DECOMPOSE]: decompose };
    game.inventory = [held(BOTTOMS, 12, 10), held(QUIVER, 20, 4), held('/items/coin', 0, 1e9)];
    // Coinify pays 150 x 5 = 750 a success; half succeed
    game.metrics = {
        coinify: { successRate: 0.5, actionsPerHour: 100, incomePerAttempt: 375 },
        decompose: { successRate: 0.5, actionsPerHour: 100 },
    };
    game.metricCalls = [];
});

afterEach(() => {
    actionTimeDisplay._lastQueueMenu = null;
});

/** One figure of the footer's first line, by its full name; '' when the footer does not show it */
const figure = (name, root = document.querySelector('#mwi-queue-total-time')) =>
    root?.querySelector(`[data-mwi-queue-figure="${name}"]`)?.textContent ?? '';

describe('queued alchemy rows with an unpriced input', () => {
    test('XP and the coinify Cash line show; Profit stays unknown, never a zero', async () => {
        game.currentActions = [alchemyAction(1, COINIFY, BOTTOMS, 10, 12), alchemyAction(2, DECOMPOSE, QUIVER, 4, 20)];
        const menu = queueMenu(['Coinify: Enhancer Bottoms +12', 'Decompose: Chimerical Quiver (R) +20']);

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();

        // Coinify: level 20 + 10 = 30 a success, 0.5 x 30 + 0.5 x 3 = 16.5 an attempt, over ten.
        // Decompose: 1.4 x 40 + 14 = 70 a success, 38.5 an attempt, over four.
        const xp = [...menu.querySelectorAll('.mwi-queue-action-xp')].map((el) => el.textContent);
        expect(xp).toEqual(['XP: 165 (1.65K/hr)', 'XP: 154 (3.85K/hr)']);

        // The calculator was asked with the row's own enhanced item and catalyst
        expect(game.metricCalls.map((call) => call.slice(0, 5))).toContainEqual([
            'coinify',
            BOTTOMS,
            true,
            null,
            'none',
        ]);

        const rows = [...menu.querySelectorAll('.mwi-queue-action-profit')].map((el) => el.textContent);
        // 10 attempts x 375 coins
        expect(rows[0]).toMatch(/^Cash: \+3\.75K/);
        expect(rows[0]).not.toContain('Profit');
        expect(rows[1]).toBe('');

        // No row was valued, so the footer has no figure to show and says so, never "+0"
        expect(figure('Total profit')).toBe('profit unknown');
        expect(figure('Total profit')).not.toContain('+0');
        expect(menu.textContent).not.toMatch(/NaN|undefined/);
    });
});

describe('the action bar for a coinify with an unpriced input', () => {
    test('shows Profit as unknown and the Cash rate', async () => {
        actionTimeDisplay.profitElement = document.createElement('div');

        await actionTimeDisplay.updateActionBarProfit(alchemyAction(1, COINIFY, BOTTOMS, 0, 12), Infinity);

        const text = actionTimeDisplay.profitElement.textContent;
        expect(text).toContain('Profit: -- ⚠');
        // 100 attempts an hour x 375 coins
        expect(text).toContain('Cash: +37.50K/hr');
        expect(text).not.toContain('remaining');
    });

    test('a decompose with an unpriced input still shows nothing on the bar', async () => {
        actionTimeDisplay.profitElement = document.createElement('div');

        await actionTimeDisplay.updateActionBarProfit(alchemyAction(1, DECOMPOSE, QUIVER, 0, 20), Infinity);

        expect(actionTimeDisplay.profitElement.innerHTML).toBe('');
    });
});

describe('a running action on an enhanced item', () => {
    test('is found from a header that carries the level, so the queue total and clocks include it', async () => {
        game.itemDetailMap[BOTTOMS].name = "Enhancer's Bottoms";
        game.currentActions = [alchemyAction(1, COINIFY, BOTTOMS, 10, 12), alchemyAction(2, DECOMPOSE, QUIVER, 4, 20)];
        const header = document.createElement('div');
        header.className = 'Header_actionName__x';
        header.textContent = "Coinify: Enhancer's Bottoms +12 (10)";
        document.body.appendChild(header);
        const menu = queueMenu(['Decompose: Chimerical Quiver (R) +20']);
        menu.querySelector('[class*="QueuedActions_text__"]').textContent = '#2Decompose: Chimerical Quiver (R) +20';

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();

        // Running: 10 attempts x 10s. Queued: 4 x 10s. 100 + 40 = 140s.
        expect(figure('Total time')).toBe('2m 20s');
    });

    test('is not taken for the same item at another level', () => {
        game.itemDetailMap[BOTTOMS].name = "Enhancer's Bottoms";
        const actions = [alchemyAction(1, COINIFY, BOTTOMS, 10, 12)];

        const text = (level) => `Coinify: Enhancer's Bottoms +${level}`;
        expect(actionTimeDisplay.matchCurrentActionFromText(actions, text(12))?.id).toBe(1);
        expect(actionTimeDisplay.matchCurrentActionFromText(actions, text(11))).toBeUndefined();
    });
});
