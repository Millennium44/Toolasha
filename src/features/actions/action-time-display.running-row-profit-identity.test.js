/**
 * The queue's profit pass prices each row with the same gear its time was worked out with.
 *
 * The running action is timed on the gear worn now (the server runs it on that, whatever loadout
 * it started under). Its profit used to be priced from a hand-built copy of the action that left
 * out `id`, so `isRunningAction` no longer recognised the copy and its Profit used the saved
 * loadout snapshot instead, while its time, XP, catalysts and the action bar used the worn gear.
 * The copy now carries every field of the action it was made from.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    currentActions: [],
    /** The `running` option each loadout resolution was asked with, by the loadout id */
    contextCalls: [],
    /** The context each gathering profit call was priced with */
    profitContexts: [],
    /** Seconds already spent in the running action's current unit */
    elapsed: 0,
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/tooltip-observer.js', () => ({
    default: { register: () => () => {}, onTooltip: () => () => {} },
}));

const MILK = '/actions/milking/cow';
const cow = {
    hrid: MILK,
    name: 'Milk Cow',
    type: '/action_types/milking',
    inputItems: [],
    outputItems: [{ itemHrid: '/items/milk', count: 1 }],
    experienceGain: { skillHrid: '/skills/milking', value: 50 },
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => (hrid === MILK ? cow : null),
        getItemDetails: () => null,
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => game.elapsed,
        getSkills: () => [],
        getEquipment: () => new Map(),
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

// The real resolver is covered in action-context.test.js: here only whether it was asked for the
// running action matters, so the gear it hands back names that.
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: (_type, id, options = {}) => {
        game.contextCalls.push({ id, running: options.running === true });
        return { equipment: new Map(), drinks: [], gear: options.running ? 'worn now' : `loadout ${id}` };
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'actionQueue',
        getSettingValue: (key, fallback) => {
            if (key === 'actionQueue_showValue') return true;
            if (key === 'actionQueue_showXp') return false;
            return fallback;
        },
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_WARNING: '#fa0',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({
    calculateGatheringProfit: async (_hrid, { actionContext } = {}) => {
        game.profitContexts.push(actionContext?.gear ?? null);
        return null;
    },
}));
vi.mock('../market/profit-calculator.js', () => ({
    default: { calculate: async () => null, calculateProfit: async () => null },
}));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

/** The game's queue entry: a saved loadout id that is not the gear worn now. */
function milkAction(id, ordinal, maxCount) {
    return {
        id,
        ordinal,
        actionHrid: MILK,
        primaryItemHash: '',
        secondaryItemHash: '',
        characterLoadoutID: 30284,
        hasMaxCount: true,
        maxCount,
        currentCount: 0,
        isDone: false,
    };
}

/** The header shows the running action; the edit menu has one row per queued one. */
function queueMenu(labels) {
    document.body.innerHTML = '<div class="Header_actionName__h">Milk Cow</div>';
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

describe('the running row is priced on the gear it is timed with', () => {
    beforeEach(() => {
        game.contextCalls = [];
        game.profitContexts = [];
        game.elapsed = 0;
    });

    afterEach(() => {
        actionTimeDisplay._lastQueueMenu = null;
    });

    test('the running action prices on the gear worn now, the row queued behind it on its loadout', async () => {
        game.currentActions = [milkAction(1, 0, 100), milkAction(2, 1, 50)];
        const menu = queueMenu(['Milk Cow']);

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();

        // One profit call per row, in queue order: the running one first
        expect(game.profitContexts).toEqual(['worn now', 'loadout 30284']);
    });

    test('a running row on its last unit, with no time left to show, is still priced', async () => {
        // 10 s per action and all 10 s already spent: the time floors to 0, the action still pays
        game.elapsed = 10;
        game.currentActions = [milkAction(1, 0, 1), milkAction(2, 1, 50)];
        const menu = queueMenu(['Milk Cow']);

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();

        expect(game.profitContexts).toEqual(['worn now', 'loadout 30284']);
    });

    test('a running row with nothing left to do is not priced', async () => {
        game.currentActions = [{ ...milkAction(1, 0, 5), currentCount: 5 }, milkAction(2, 1, 50)];
        const menu = queueMenu(['Milk Cow']);

        actionTimeDisplay.injectQueueTimes(menu);
        await flush();

        expect(game.profitContexts).toEqual(['loadout 30284']);
    });
});
