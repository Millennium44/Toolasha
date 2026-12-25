/**
 * Every level gained while a row runs adds 1% efficiency, so a long gathering or production row is shorter than its
 * starting rate says. The action panel's "Total time" has always counted that; the queue rows, the queue tooltip and
 * the action bar count it too, and a row starts at the level the rows ahead of it leave.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {};
        },
    },
}));

const game = vi.hoisted(() => ({ currentActions: [], actionDetails: {}, inventory: [], skills: [], deficit: 0 }));

// Level 10 starts at 100,000 experience and each level takes 10,000: 1,000 completions at 10 each
const TABLE = Object.fromEntries(Array.from({ length: 14 }, (_, level) => [level, level * 10_000]));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => ({ hrid, name: hrid }),
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: {}, levelExperienceTable: TABLE }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getIsCharacterSwitching: () => false,
        getSkills: () => game.skills,
        getEquipment: () => new Map(),
        on: () => () => {},
    },
}));
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({
        actionTime: 10,
        totalEfficiency: 0,
        ...(game.deficit ? { levelEfficiencyDeficit: game.deficit } : {}),
    }),
}));
vi.mock('../../utils/experience-parser.js', () => ({ calculateExperienceMultiplier: () => ({ totalMultiplier: 2 }) }));
vi.mock('../../core/config.js', () => ({
    default: {
        characterSettingsLoaded: true,
        getSetting: (key) => key === 'actionQueue' || key === 'actionBar_showTimeRemaining',
        getSettingValue: (key, fallback) => (key === 'actionBar_showTimeRemaining' ? 'relative' : fallback),
        COLOR_TOOLTIP_INFO: '#abc',
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));

const { default: actionTimeDisplay } = await import('./action-time-display.js');
const { timeReadable } = await import('../../utils/formatters.js');

const COW = '/actions/milking/cow';
const CHEESE = '/actions/cheesesmithing/cheese';
const teaches = (hrid, name, skill) => ({
    hrid,
    name,
    type: `/action_types/${skill}`,
    inputItems: skill === 'cheesesmithing' ? [{ itemHrid: '/items/milk', count: 1 }] : [],
    outputItems: [{ itemHrid: `/items/${name}`, count: 1 }],
    experienceGain: { skillHrid: `/skills/${skill}`, value: 5 },
});
const queued = (id, actionHrid, maxCount) => ({
    id,
    ordinal: id,
    actionHrid,
    hasMaxCount: maxCount > 0,
    maxCount,
    currentCount: 0,
});
const milk = (count) => [{ itemHrid: '/items/milk', count, itemLocationHrid: '/item_locations/inventory' }];

/** Seconds of each row, walked as every queue reader walks them */
function walk(actions) {
    const ledger = actionTimeDisplay.buildInventoryLookup(game.inventory);
    return actions.map((action) => {
        const details = game.actionDetails[action.actionHrid];
        const timing = actionTimeDisplay.calculateSingleQueueActionTime(action, details, ledger, {
            limitCountedByMaterials: true,
        });
        actionTimeDisplay.deductQueueActionMaterials(ledger, details, action, timing);
        return timing.actionTimeSeconds;
    });
}

// 1,000 actions at +0%, 1,000 at +1% (991, 0.91 to spare), 1,000 at +2% (980)
const THREE_LEVELS = 1000 + 991 + 980;

beforeEach(() => {
    document.body.innerHTML = '';
    game.actionDetails = {
        [COW]: teaches(COW, 'Cow', 'milking'),
        [CHEESE]: teaches(CHEESE, 'Cheese', 'cheesesmithing'),
    };
    game.skills = ['milking', 'cheesesmithing'].map((skill) => ({
        skillHrid: `/skills/${skill}`,
        level: 10,
        experience: 100_000,
    }));
    game.inventory = [];
    game.deficit = 0;
});

describe('a queue row counts the levels gained on the way', () => {
    test('a row that gains none keeps its plain time', () => {
        expect(walk([queued(1, COW, 999)])).toEqual([9990]);
    });

    test('three levels in one row', () => {
        expect(walk([queued(1, COW, 3000)])).toEqual([THREE_LEVELS * 10]);
    });

    test('a row starts at the level the rows ahead leave, in its own skill only', () => {
        game.inventory = milk(500);
        // Behind 3,000 the cow row runs at +3%; the cheese row between them is another skill
        expect(walk([queued(1, COW, 3000), queued(2, CHEESE, 500), queued(3, COW, 1000)])).toEqual([
            THREE_LEVELS * 10,
            5000,
            9710,
        ]);
    });

    test('an unlimited row bound by its materials', () => {
        game.inventory = milk(3000);
        expect(walk([queued(1, CHEESE, 0)])).toEqual([THREE_LEVELS * 10]);
    });

    test('levels below the requirement add nothing until it is met', () => {
        game.deficit = 2;
        expect(walk([queued(1, COW, 3000), queued(2, COW, 1000)])).toEqual([30_000, 9910]);
    });

    test('at the top of the table no level is left to gain', () => {
        game.skills[0] = { skillHrid: '/skills/milking', level: 13, experience: 130_000 };
        expect(walk([queued(1, COW, 5000)])).toEqual([50_000]);
    });
});

describe('every place that shows the time agrees', () => {
    test('the action bar', () => {
        document.body.innerHTML = '<div class="Header_actionName_abc">Cow</div>';
        Object.assign(actionTimeDisplay, { displayElement: null, profitElement: null, runElement: null });
        actionTimeDisplay.updateActionBarProfit = () => {};
        game.currentActions = [queued(1, COW, 3000)];
        actionTimeDisplay.updateDisplay();
        expect(actionTimeDisplay.displayElement.textContent).toContain(timeReadable(THREE_LEVELS * 10));
    });

    test('the queue menu, with the running row ahead', () => {
        const parent = document.createElement('div');
        parent.innerHTML = `
            <div class="Header_actionName_abc">Cow</div>
            <div class="QueuedActions_queuedActionsEditMenu__x">
                <div class="QueuedActions_action__item"><div class="QueuedActions_actionText__y">
                    <div class="QueuedActions_text__z">#1Cow</div>
                </div></div>
            </div>`;
        document.body.appendChild(parent);
        game.currentActions = [queued(1, COW, 3000), queued(2, COW, 1000)];
        actionTimeDisplay.injectQueueTimes(parent.querySelector('[class*="queuedActionsEditMenu"]'));
        expect(parent.querySelector('.mwi-queue-action-time').textContent).toContain(`[${timeReadable(9710)}]`);
        expect(document.querySelector('#mwi-queue-total-time').textContent).toContain(
            timeReadable(THREE_LEVELS * 10 + 9710)
        );
    });
});
