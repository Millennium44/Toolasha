/**
 * The hour presets type how many actions fit the time. A level gained on the way raises efficiency, so a count
 * worked out at the starting rate finished early, and the "Total time" line beside it said so.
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
        isTaskAction: () => false,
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

// A flat 10s per action with no efficiency at the start keeps the expected times simple.
const ACTION_TIME = 10;
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({
        actionTime: ACTION_TIME,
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
const quickInputButtons = (await import('./quick-input-buttons.js')).default;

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
    const details = {
        hrid: CHOP_LOG,
        name: 'Log',
        type: '/action_types/woodcutting',
        baseTimeCost: 10e9,
        coinCost: 0,
        levelRequirement: { level: 1 },
        inputItems: [],
        outputItems: [{ itemHrid: '/items/log', count: 1 }],
        experienceGain: { skillHrid: '/skills/woodcutting', value: 10 },
    };
    quickInputButtons.injectButtons(panel, {
        panel,
        nameElement: nameEl,
        actionName: 'Log',
        actionHrid: CHOP_LOG,
        actionDetails: details,
    });
    return panel;
}

/** Press the 10 hour preset and read what it typed */
function pressTenHours(panel) {
    const button = [...panel.querySelectorAll('button')].find((b) => /^10\s*h?$/.test(b.textContent.trim()));
    button.click();
    return Number(panel.querySelector('input').value);
}

beforeEach(() => {
    document.body.innerHTML = '';
    clearUnlimitedEstimateCache();
    game.itemDetails = { '/items/log': { itemHrid: '/items/log', name: 'Log', itemLevel: 1 } };
    game.skills = [{ skillHrid: '/skills/woodcutting', level: 1, experience: 0 }];
});

afterEach(() => {
    quickInputButtons.disable();
    clearUnlimitedEstimateCache();
});

describe('an hour preset on a skill that levels on the way', () => {
    test('types the count whose own total time fills the hours', () => {
        // Every 600 actions is a level, worth 1% efficiency
        game.levelTable = Object.fromEntries(Array.from({ length: 60 }, (_v, i) => [i + 1, i * 6000]));
        const panel = render();
        // At the starting rate 10 hours is 3600 actions; the five levels on the way make room for more
        const typed = pressTenHours(panel);
        expect(typed).toBeGreaterThan(3600);
        expect(typed).toBeLessThan(3600 * 1.06);
        expect(panel.textContent).toMatch(/Total time: (10h|9h 59m)/);
    });

    test('a skill that gains no level keeps the plain count', () => {
        game.levelTable = { 1: 0, 2: 1e12, 3: 2e12 };
        expect(pressTenHours(render())).toBe(3600);
    });
});
