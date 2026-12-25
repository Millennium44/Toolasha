/**
 * A worn task badge speeds up an action that is an active task. The time to level and the queue row's time
 * counted it, and the XP an hour printed beside them did not.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));

const game = vi.hoisted(() => ({
    currentActions: [],
    actionDetails: {},
    itemDetails: {},
    inventory: [],
    equipment: new Map(),
    skills: [],
    characterData: {},
    levelTable: {},
    isTask: false,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetails, levelExperienceTable: game.levelTable }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => game.skills,
        getEquipment: () => game.equipment,
        getPersonalBuffFlatBoost: () => 0,
        isTaskAction: () => game.isTask,
        getTaskSpeedBonus: () => 25,
        getCurrentCharacterId: () => 'char1',
        isBuffBeingSimulated: () => false,
        getCommunityBuffLevel: () => 0,
        setScrollSimulation: () => {},
        clearScrollSimulation: () => {},
        get characterData() {
            return game.characterData;
        },
        on: () => () => {},
        off: () => {},
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: vi.fn(async () => false), set: vi.fn() },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        getPricingModeDisplayLabel: (mode) => `label:${mode}`,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TEXT_PRIMARY: '#fff',
        COLOR_TEXT_SECONDARY: '#888',
        COLOR_INFO: '#09f',
    },
}));

// 10s an action, and as in the real calculator the badge counts only for a caller that names the action
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (_details, { actionHrid } = {}) => ({
        actionTime: actionHrid && game.isTask ? 10 / 1.25 : 10,
        totalEfficiency: 0,
        efficiencyBreakdown: {
            levelEfficiency: 0,
            houseEfficiency: 0,
            equipmentEfficiency: 0,
            teaEfficiency: 0,
            teaBreakdown: [],
            communityEfficiency: 0,
            achievementEfficiency: 0,
            skillLevel: 1,
            baseRequirement: 1,
            actionLevelBonus: 0,
            actionLevelBreakdown: [],
            effectiveRequirement: 1,
        },
    }),
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculate: async () => null,
        calculateCoinifyProfit: () => null,
        calculateDecomposeProfit: () => null,
        calculateTransmuteProfit: () => null,
    },
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));
vi.mock('../alchemy/alchemy-profit.js', () => ({
    readAlchemyTabType: () => null,
    readAlchemyPanelSelection: () => null,
    default: {
        getCurrentActionHrid: () => null,
        getStateFingerprint: () => 'fp',
        extractDrops: async () => [],
        extractRequirements: async () => [],
    },
}));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: 1 }),
}));
vi.mock('../combat/scroll-simulator.js', () => ({
    default: { getScrollSetForActionType: () => new Set() },
}));

const { clearUnlimitedEstimateCache } = await import('./unlimited-action-estimate.js');
const { calculateExpPerHour } = await import('../../utils/experience-calculator.js');
const quickInputButtons = (await import('./quick-input-buttons.js')).default;

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const CHOP_LOG = '/actions/woodcutting/log';

function buildPanel() {
    const panel = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.textContent = 'Log';
    panel.appendChild(nameEl);
    const grandparent = document.createElement('div');
    const parent = document.createElement('div');
    const inputContainer = document.createElement('div');
    inputContainer.className = 'maxActionCountInput_wrapper';
    parent.appendChild(inputContainer);
    grandparent.appendChild(parent);
    panel.appendChild(grandparent);
    const input = document.createElement('input');
    input.value = '10';
    inputContainer.appendChild(input);
    document.body.appendChild(panel);
    return { panel, nameEl };
}

function render() {
    const { panel, nameEl } = buildPanel();
    const details = (game.actionDetails[CHOP_LOG] = {
        hrid: CHOP_LOG,
        name: 'Log',
        type: '/action_types/woodcutting',
        baseTimeCost: 10e9,
        coinCost: 0,
        levelRequirement: { level: 1 },
        inputItems: [],
        outputItems: [{ itemHrid: '/items/log', count: 1 }],
        experienceGain: { skillHrid: '/skills/woodcutting', value: 10 },
    });
    quickInputButtons.injectButtons(panel, {
        panel,
        nameElement: nameEl,
        actionName: 'Log',
        actionHrid: CHOP_LOG,
        actionDetails: details,
    });
    return panel;
}

/** The XP/hour the level section prints, and the one its own actions and time to the next level work out to */
function panelRates(panel) {
    const text = panel.textContent.replace(/,/g, '');
    const printed = Number(/XP\/hour: (\d+)/.exec(text)[1]);
    const [, minutes, seconds] = /Time: (\d+)m (\d+)s/.exec(text);
    const actions = Number(/Actions: (\d+)/.exec(text)[1]);
    return { printed, implied: (actions * 10 * 3600) / (Number(minutes) * 60 + Number(seconds)) };
}

beforeEach(() => {
    document.body.innerHTML = '';
    clearUnlimitedEstimateCache();
    game.isTask = false;
    game.levelTable = Object.fromEntries(Array.from({ length: 201 }, (_, level) => [level, (level - 1) * 1000]));
    game.itemDetails = { '/items/log': { itemHrid: '/items/log', name: 'Log', itemLevel: 1 } };
    game.skills = [{ skillHrid: '/skills/woodcutting', level: 1, experience: 0 }];
});

afterEach(() => {
    quickInputButtons.disable();
    clearUnlimitedEstimateCache();
});

describe('XP an hour of an action that is an active task', () => {
    test('the panel prints the rate its own time to level is worked out at', () => {
        game.isTask = true;
        const { printed, implied } = panelRates(render());
        expect(printed).toBe(4500);
        expect(implied).toBeCloseTo(4500, 6);
    });

    test('an action that is no task keeps the plain rate', () => {
        expect(panelRates(render()).printed).toBe(3600);
    });

    test('a queue row does the same', () => {
        render();
        const row = { actionHrid: CHOP_LOG, hasMaxCount: true, maxCount: 450, currentCount: 0 };
        expect(actionTimeDisplay.skillingRowXp(CHOP_LOG, 450, row)).toEqual({ perHour: 3600, total: 4500 });
        game.isTask = true;
        expect(actionTimeDisplay.skillingRowXp(CHOP_LOG, 450, row)).toEqual({ perHour: 4500, total: 4500 });
    });

    test('a rate shown without a time beside it leaves the badge out', () => {
        render();
        game.isTask = true;
        expect(calculateExpPerHour(CHOP_LOG).expPerHour).toBe(3600);
    });
});
