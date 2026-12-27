/**
 * A pick in the game's Loadout picker redraws an open panel once, and not after the feature is turned off.
 *
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const picker = vi.hoisted(() => ({ pick: 7, context: null }));
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveDetailPanel: () => picker.context,
}));
vi.mock('../skilling-optimizer/skilling-setup.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutStore: () => ({ getAllSnapshots: () => [{ id: 7 }], getSnapshotById: () => null }),
}));
vi.mock('./panel-loadout-picker.js', () => ({ readPanelLoadoutChoice: () => ({ id: picker.pick }) }));
vi.mock('../../utils/action-context.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));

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
        getSetting: (key) => key === 'loadoutSnapshot' || (settings[key] ?? false),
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
    game.action = action;
    const built = buildPanel('Log');
    quickInputButtons.injectButtons(built.panel, context(built.panel, built.nameEl, CHOP_LOG, action));
    return built;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('one panel redrawn by its Loadout picker', () => {
    test('each pick redraws once, and turning the feature off ends it', async () => {
        const { panel, nameEl } = open();
        // What the dispatcher resolves for this panel, read again by each redraw
        picker.context = context(panel, nameEl, CHOP_LOG, game.action);
        const redraw = vi.spyOn(quickInputButtons, '_redrawPanel');
        const poke = async (pick) => {
            picker.pick = pick;
            panel.appendChild(document.createElement('i'));
            await settle();
        };

        await poke(0);
        await poke(7);
        expect(redraw).toHaveBeenCalledTimes(2);
        expect(panel.querySelectorAll('#mwi-target-level-input')).toHaveLength(1);

        quickInputButtons.disable();
        await poke(0);
        expect(redraw).toHaveBeenCalledTimes(2);
        redraw.mockRestore();
    });
});
