/**
 * The action panel is drawn once per action and stays open while the action runs: levels are gained,
 * teas run out and buffs end. A time button or the target level calculator pressed afterwards must
 * write the count for the figures as they are then, not as they were when the panel was drawn.
 *
 * Mock set shared with `quick-input-buttons.target-level-focus.test.js`, with a mutable action time.
 *
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));

const LEVEL_XP = vi.hoisted(() => Array.from({ length: 201 }, (_, i) => i * i * 100));

const game = vi.hoisted(() => ({
    actions: {},
    itemDetails: {},
    inventory: [],
    equipment: new Map(),
    skills: [],
    actionTime: 10,
    inventoryThrows: false,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: (hrid) => game.actions[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => {
            if (game.inventoryThrows) throw new Error('inventory unreadable');
            return game.inventory;
        },
        getInitClientData: () => ({ itemDetailMap: game.itemDetails, levelExperienceTable: LEVEL_XP }),
        getActionDrinkSlots: () => [],
        getSkills: () => game.skills,
        getEquipment: () => game.equipment,
        getPersonalBuffFlatBoost: () => 0,
        isTaskAction: () => false,
        isBuffBeingSimulated: () => false,
        getCommunityBuffLevel: () => 0,
        scrollSimulationByActionType: {},
        setScrollSimulation(type, buffs) {
            if (buffs?.size > 0) this.scrollSimulationByActionType[type] = buffs;
            else delete this.scrollSimulationByActionType[type];
        },
        clearScrollSimulation(type) {
            delete this.scrollSimulationByActionType[type];
        },
        characterData: {},
        on: () => () => {},
        off: () => {},
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: vi.fn(async () => false), set: vi.fn() },
}));

/** Which settings this suite exercises; every other key defaults to off. */
const settings = vi.hoisted(() => ({
    actionPanel_totalTime_quickInputs: false,
    actionPanel_showSpeedTime: false,
    actionPanel_showLevelProgress: false,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key] ?? false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TEXT_PRIMARY: '#fff',
        COLOR_TEXT_SECONDARY: '#888',
        COLOR_INFO: '#09f',
    },
}));

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({
        actionTime: game.actionTime,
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

const production = vi.hoisted(() => ({ profit: null, calls: [] }));
vi.mock('./production-profit.js', () => ({
    calculateProductionProfit: async (hrid, options) => {
        production.calls.push([hrid, options]);
        return production.profit;
    },
}));

vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: 1 }),
}));
vi.mock('../combat/scroll-simulator.js', () => ({
    default: { getScrollSetForActionType: () => new Set() },
}));

const quickInputButtons = (await import('./quick-input-buttons.js')).default;

const LOG = '/items/log';
const CHOP_LOG = '/actions/woodcutting/log';

/** A panel shaped the way the game's action detail panel is: a name and a Repeat input. */
function buildPanel(actionName) {
    const panel = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.textContent = actionName;
    panel.appendChild(nameEl);

    // injectButtons walks up three parents from the input to find the container to insert after
    const grandparent = document.createElement('div');
    const parent = document.createElement('div');
    const inputContainer = document.createElement('div');
    inputContainer.className = 'maxActionCountInput_wrapper';
    parent.appendChild(inputContainer);
    grandparent.appendChild(parent);
    panel.appendChild(grandparent);
    const input = document.createElement('input');
    inputContainer.appendChild(input);

    document.body.appendChild(panel);
    return { panel, nameEl, input };
}

function context(panel, nameEl, actionHrid, actionDetails) {
    return { panel, nameElement: nameEl, actionName: nameEl.textContent, actionHrid, actionDetails };
}

beforeEach(() => {
    document.body.innerHTML = '';
    game.itemDetails = { [LOG]: { itemHrid: LOG, name: 'Log', itemLevel: 1 } };
    game.actions = {};
    game.inventory = [];
    game.equipment = new Map();
    game.skills = [{ skillHrid: '/skills/woodcutting', level: 5, experience: 2500 }];
    game.actionTime = 10;
    game.inventoryThrows = false;
    settings.actionPanel_totalTime_quickInputs = true;
    settings.actionPanel_showSpeedTime = true;
    settings.actionPanel_showLevelProgress = true;
});

afterEach(() => {
    quickInputButtons.disable();
    quickInputButtons._targetLevelByAction.clear();
});

function open(details = {}) {
    const action = {
        hrid: CHOP_LOG,
        name: 'Log',
        type: '/action_types/woodcutting',
        baseTimeCost: 10e9,
        inputItems: [],
        outputItems: [{ itemHrid: LOG, count: 1 }],
        experienceGain: { skillHrid: '/skills/woodcutting', value: 10 },
        ...details,
    };
    const built = buildPanel('Log');
    quickInputButtons.injectButtons(built.panel, context(built.panel, built.nameEl, CHOP_LOG, action));
    return built;
}

const button = (panel, label) =>
    [...panel.querySelectorAll('.mwi-quick-input-btn')].find((b) => b.textContent === label);

function typeTargetLevel(panel, level) {
    const target = panel.querySelector('#mwi-target-level-input');
    target.value = String(level);
    target.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('figures are read at the press', () => {
    test('a time button fills the count for the action time as it is now', () => {
        game.skills = [{ skillHrid: '/skills/woodcutting', level: 200, experience: LEVEL_XP[200] }];
        const { panel, input } = open();

        game.actionTime = 20; // the speed buff ended while the panel was open
        button(panel, '1h').click();

        expect(input.value).toBe('180');
    });

    test('the total time shown for that count agrees with it', () => {
        game.skills = [{ skillHrid: '/skills/woodcutting', level: 200, experience: LEVEL_XP[200] }];
        const { panel, input } = open();

        game.actionTime = 20;
        input.value = '180';
        input.dispatchEvent(new Event('input', { bubbles: true }));

        expect(panel.textContent).toContain('180/hr | Total time: 1h');
    });

    test('a target level counts the XP gained since the panel was drawn', () => {
        const { panel, input } = open();

        // To level 7 (4,900 XP) at 10 XP an action: 240 actions at open, 100 once 3,900 XP is held
        game.skills = [{ skillHrid: '/skills/woodcutting', level: 6, experience: 3900 }];
        typeTargetLevel(panel, 7);

        expect(input.value).toBe('100');
    });

    test('a target level reached while the panel was open fills nothing', () => {
        const { panel, input } = open();
        input.value = '3';

        game.skills = [{ skillHrid: '/skills/woodcutting', level: 7, experience: 4900 }];
        typeTargetLevel(panel, 7);

        expect(input.value).toBe('3');
        expect(panel.textContent).toContain('Invalid level');
    });
});

describe('a press while a profit section is still working out its figures', () => {
    test('leaves the scroll simulation it armed in place', async () => {
        const dataManager = (await import('../../core/data-manager.js')).default;
        const { panel } = open();
        const armed = new Set(['/buff_types/action_speed']);
        dataManager.setScrollSimulation('/action_types/woodcutting', armed);

        button(panel, '1h').click();

        expect(dataManager.scrollSimulationByActionType['/action_types/woodcutting']).toBe(armed);
    });
});

describe('Max when the inventory cannot be read', () => {
    test('leaves the queue box as the player had it', () => {
        const { panel, input } = open({ inputItems: [{ itemHrid: LOG, count: 1 }] });
        input.value = '3';
        game.inventoryThrows = true;

        button(panel, 'Max').click();

        expect(input.value).toBe('3');
    });
});

describe('the XP line when the profit crafts the upgrade item', () => {
    const BASE = '/actions/woodcutting/base';
    const line = (panel) => panel.querySelector('.mwi-upgrade-crafts-xp');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const gain = (value, skill = 'woodcutting') => ({
        type: `/action_types/${skill}`,
        baseTimeCost: 10e9,
        experienceGain: { skillHrid: `/skills/${skill}`, value },
    });
    const openUpgrade = () => {
        const details = { ...gain(10), upgradeItemHrid: '/items/base' };
        game.actions[CHOP_LOG] = details;
        return open(details);
    };

    beforeEach(() => {
        production.calls = [];
        game.actions = { [BASE]: gain(5) };
        production.profit = {
            upgradeChainCrafted: true,
            upgradeChainActions: [{ actionHrid: BASE, crafts: 1 }],
            actionsPerHour: 180,
            efficiencyMultiplier: 1,
        };
    });

    test('is added under the action figures, which stay as the queue runs them', async () => {
        const { panel } = openUpgrade();
        await settle();
        // 360 an hour at 10 XP alone; 180 at 15 with the craft behind each
        expect(panel.textContent).toContain('XP/hour: 3,600 |');
        expect(line(panel).textContent).toBe('With the upgrade item crafted: 2,700 XP/hour | 64,800 XP/day');
        expect(line(panel).title).toContain('as the queue runs it');
        expect(production.calls).toEqual([[CHOP_LOG, { upgradeItemLevel: 0 }]]);
    });

    test('is gone when the upgrade item is bought, and when the profit cannot be worked out', async () => {
        production.profit = { ...production.profit, upgradeChainCrafted: false };
        const bought = openUpgrade();
        await settle();
        expect(bought.panel.textContent).toContain('XP/hour: 3,600 |');
        expect(line(bought.panel)).toBeNull();

        document.body.innerHTML = '';
        production.profit = null;
        const unknown = openUpgrade();
        await settle();
        expect(line(unknown.panel)).toBeNull();
    });

    test('an action with no upgrade item asks for no profit', async () => {
        const { panel } = open();
        await settle();
        expect(line(panel)).toBeNull();
        expect(production.calls).toEqual([]);
    });
});
