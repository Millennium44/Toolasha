/** @vitest-environment happy-dom */
/**
 * A skill or level change must not leave the last Optimize drawn under the new inputs: its figures were
 * scored for the other skill or level, and nothing on screen says so.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { COLOR_ACCENT: '#22c55e', COLOR_INFO: '#38bdf8', COLOR_PROFIT: '#22c55e', getSetting: () => true },
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('./skilling-optimizer-engine.js', () => ({
    helpsSkill: () => true,
    evaluateSetup: () => null,
    getSkillActionsForDisplay: () => [],
    getItemsForSlot: () => [],
    getAlchemyItemOptions: () => [],
    buildAchievableEquipment: () => new Map(),
    getSkillDrinkItems: () => [],
    getPlayerSkillLevel: () => 50,
    optimizeSkill: () => null,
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
vi.mock('../combat/loadout-snapshot.js', () => ({ default: { getAllSnapshots: () => [] } }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    dataManager: () => null,
}));

const { skillingSimulatorUI: ui } = await import('./skilling-optimizer-ui.js');

const RESULT = {
    skill: 'Milking',
    playerLevel: 50,
    goal: 'gold',
    xpBaseline: 1000,
    goldBaseline: 1000,
    goldHasMissingPrices: false,
    slots: {
        '/item_locations/milking_tool': {
            name: 'Milking Tool',
            candidateCount: 1,
            progression: [
                {
                    breakpoint: 0,
                    enhancementLevel: 0,
                    itemHrid: '/items/holy_milking_tool',
                    itemName: 'Holy Milking Tool',
                    score: 1500,
                    xpScore: 1500,
                    goldScore: 1500,
                    isChange: true,
                },
            ],
        },
    },
};

function open() {
    document.body.innerHTML = '';
    ui.currentMode = 'optimizer';
    ui.currentSkill = 'Milking';
    ui.currentLevel = 50;
    ui.lastOptimizerResult = RESULT;
    const host = document.createElement('div');
    const content = document.createElement('div');
    host.appendChild(content);
    document.body.appendChild(host);
    ui._findContentContainer = () => content;
    ui.panel = ui._buildPanel();
    host.appendChild(ui.panel);
}

describe('optimizer results after the skill or level changes', () => {
    beforeEach(open);

    test('the old result is drawn when nothing changed', () => {
        expect(ui.panel.textContent).toContain('Holy Milking Tool');
    });

    test('switching the skill does not show the other skill result', () => {
        const select = ui.panel.querySelector('select');
        select.value = 'Woodcutting';
        select.dispatchEvent(new Event('change'));
        expect(ui.panel.textContent).not.toContain('Holy Milking Tool');
        expect(ui.lastOptimizerResult).toBeNull();
    });

    test('changing the level does not leave the old-level result standing', () => {
        const input = ui.panel.querySelector('input[type="number"]');
        input.value = '80';
        input.dispatchEvent(new Event('change'));
        expect(ui.currentLevel).toBe(80);
        expect(ui.panel.textContent).not.toContain('Holy Milking Tool');
        expect(ui.lastOptimizerResult).toBeNull();
    });

    test('a level change keeps the panel, so the press on Optimize that caused it still lands', () => {
        const panel = ui.panel;
        const input = panel.querySelector('input[type="number"]');
        const button = [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Optimize');
        input.value = '80';
        input.dispatchEvent(new Event('change'));
        expect(ui.panel).toBe(panel);
        expect(input.isConnected).toBe(true);
        expect(button.isConnected).toBe(true);
    });

    test('retyping the same level keeps the result', () => {
        const input = ui.panel.querySelector('input[type="number"]');
        input.value = '50';
        input.dispatchEvent(new Event('change'));
        expect(ui.panel.textContent).toContain('Holy Milking Tool');
    });
});
