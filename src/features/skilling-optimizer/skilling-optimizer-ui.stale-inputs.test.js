/** @vitest-environment happy-dom */
/**
 * An Optimize result is marked out of date when the actions picked, the loadout compared or the Alchemy item are not
 * the ones it was run with. The mark clears when the same inputs return, and after a new run.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({ result: null }));

vi.mock('../../core/config.js', () => ({
    default: { COLOR_ACCENT: '#22c55e', COLOR_INFO: '#38bdf8', COLOR_PROFIT: '#22c55e', getSetting: () => true },
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('./skilling-optimizer-engine.js', () => ({
    helpsSkill: () => true,
    evaluateSetup: () => null,
    getSkillActionsForDisplay: () => [
        { hrid: '/actions/chop', name: 'Chop', available: true, requiredLevel: 1 },
        { hrid: '/actions/saw', name: 'Saw', available: true, requiredLevel: 1 },
    ],
    getItemsForSlot: () => [],
    getAlchemyItemOptions: () => [],
    buildAchievableEquipment: () => new Map(),
    getSkillDrinkItems: () => [],
    getPlayerSkillLevel: () => 50,
    optimizeSkill: () => game.result,
    findOptimalTeas: () => null,
    calculateSlotUpgradeCost: () => null,
    SKILL_NAMES: ['Milking', 'Woodcutting'],
    SKILLING_LOCATIONS: [],
    SLOT_DISPLAY_NAMES: {},
    SKILL_TOOL_LOCATION: {},
}));
vi.mock('../../utils/tea-optimizer.js', () => ({
    findXpFloorChoice: () => ({ status: 'none' }),
    pickXpFloorChoice: () => ({ status: 'none' }),
    normalizeXpFloorPercent: (value) => value,
    scoreEquipmentSetup: () => 0,
}));
vi.mock('../../utils/house-roi.js', () => ({
    rankHouseRoomUpgrades: () => ({ rows: [], excluded: [], skills: [], offBoardRooms: 0 }),
    compareHouseRoiRows: () => 0,
}));
vi.mock('../../utils/loadout-scraper.js', () => ({ buildEnhancementLevelMap: () => new Map() }));
const snapshots = [
    { name: 'Alpha', isDefault: false },
    { name: 'Beta', isDefault: false },
];
vi.mock('../combat/loadout-snapshot.js', () => ({ default: { getAllSnapshots: () => snapshots } }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({ getAllSnapshots: () => snapshots, resolveEquipment: () => [] }),
    dataManager: () => null,
}));

const { skillingSimulatorUI: ui } = await import('./skilling-optimizer-ui.js');

const RESULT = { skill: 'Woodcutting', playerLevel: 50, goal: 'gold', xpBaseline: 1, goldBaseline: 1, slots: {} };

function open() {
    document.body.innerHTML = '';
    ui.currentMode = 'optimizer';
    ui.currentSkill = 'Woodcutting';
    ui.currentLevel = 50;
    ui.lastOptimizerResult = null;
    ui._optimizerRunInputs = null;
    ui.compareKey = null;
    ui.selectedActionHrids = null;
    ui.alchemyItemOverride = null;
    const host = document.createElement('div');
    const content = document.createElement('div');
    host.appendChild(content);
    document.body.appendChild(host);
    ui._findContentContainer = () => content;
    ui.panel = ui._buildPanel();
    host.appendChild(ui.panel);
}

const note = () => ui.panel.querySelector('div[style*="eab308"]');
const noteText = () => (note()?.style.display === 'none' ? '' : note()?.textContent || '');
const compare = () => ui.panel.querySelectorAll('select')[1];

async function optimize() {
    const button = [...ui.panel.querySelectorAll('button')].find((b) => b.textContent === 'Optimize');
    button.click();
    await vi.advanceTimersByTimeAsync(100);
}

describe('an Optimize result after its inputs change', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        game.result = RESULT;
        open();
    });
    afterEach(() => vi.useRealTimers());

    test('nothing is said right after a run', async () => {
        await optimize();
        expect(ui.lastOptimizerResult).toBe(RESULT);
        expect(noteText()).toBe('');
    });

    test('changing the compared loadout marks it, and choosing the old one again clears it', async () => {
        await optimize();
        compare().value = 'Beta';
        compare().dispatchEvent(new Event('change'));
        expect(noteText()).toBe('These figures are for another loadout. Optimize again.');
        compare().value = '';
        compare().dispatchEvent(new Event('change'));
        expect(noteText()).toBe('');
    });

    test('picking other actions marks it, and a new run clears it', async () => {
        await optimize();
        const actionBtn = [...ui.panel.querySelectorAll('button')].find((b) => /All \(2\)/.test(b.textContent));
        actionBtn.click();
        const rows = [...ui.panel.querySelectorAll('label, div')].filter((el) => el.textContent === 'Chop');
        const row = rows.at(-1);
        (row.querySelector('input') || row.parentElement.querySelector('input')).click();
        expect(noteText()).toBe('These figures are for other actions. Optimize again.');
        await optimize();
        expect(noteText()).toBe('');
    });

    test('with no result drawn there is nothing to mark', () => {
        compare().value = 'Beta';
        compare().dispatchEvent(new Event('change'));
        expect(noteText()).toBe('');
    });
});
