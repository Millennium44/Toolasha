/** @vitest-environment happy-dom */
/**
 * Planning a skill at a lower level than the character's takes off worn pieces that need more, and says which in one
 * line. The Equipment rows are what the Simulator scores, so a piece the planned level cannot wear must not stay on.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const game = vi.hoisted(() => ({
    itemDetailMap: {
        '/items/holy_axe': {
            name: 'Holy Axe',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/woodcutting', level: 80 }] },
        },
        '/items/crab_hat': {
            name: 'Crab Hat',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/foraging', level: 90 }] },
        },
        '/items/plain_axe': { name: 'Plain Axe', equipmentDetail: { levelRequirements: [] } },
    },
    skills: [
        { skillHrid: '/skills/woodcutting', level: 100 },
        { skillHrid: '/skills/foraging', level: 100 },
    ],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ itemDetailMap: game.itemDetailMap }), getSkills: () => game.skills },
}));
vi.mock('../../core/config.js', () => ({
    default: { COLOR_ACCENT: '#22c55e', COLOR_INFO: '#38bdf8', COLOR_PROFIT: '#22c55e', getSetting: () => true },
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('./skilling-optimizer-engine.js', () => ({
    helpsSkill: () => true,
    evaluateSetup: () => null,
    getSkillActionsForDisplay: () => [],
    getItemsForSlot: () => [{ hrid: '/items/plain_axe', name: 'Plain Axe', available: true }],
    getAlchemyItemOptions: () => [],
    buildAchievableEquipment: () => new Map(),
    getSkillDrinkItems: () => [],
    getPlayerSkillLevel: () => 100,
    optimizeSkill: () => null,
    findOptimalTeas: () => null,
    calculateSlotUpgradeCost: () => null,
    SKILL_NAMES: ['Woodcutting'],
    SKILLING_LOCATIONS: ['/item_locations/main_hand', '/item_locations/head'],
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

function open() {
    document.body.innerHTML = '';
    ui.currentMode = 'simulator';
    ui.currentSkill = 'Woodcutting';
    ui.currentLevel = 100;
    ui._gearNote = '';
    ui._slotBtns = new Map();
    ui.equipment = new Map([
        ['/item_locations/main_hand', { itemHrid: '/items/holy_axe', enhancementLevel: 3 }],
        ['/item_locations/head', { itemHrid: '/items/crab_hat', enhancementLevel: 0 }],
    ]);
    const host = document.createElement('div');
    const content = document.createElement('div');
    host.appendChild(content);
    document.body.appendChild(host);
    ui._findContentContainer = () => content;
    ui.panel = ui._buildPanel();
    host.appendChild(ui.panel);
}

const levelBox = () => ui.panel.querySelector('input[type="number"]');
const setLevel = (value) => {
    levelBox().value = String(value);
    levelBox().dispatchEvent(new Event('change'));
};

describe('gear above the planned level', () => {
    beforeEach(open);

    test('at the character level every piece stays and no line is shown', () => {
        setLevel(100);
        expect([...ui.equipment.keys()]).toHaveLength(2);
        expect(ui._gearNote).toBe('');
    });

    test('a lower planned level takes off the pieces that need more and names them in one line', () => {
        setLevel(60);
        // The axe needs Woodcutting 80; the hat needs Foraging 90 and Foraging is not the planned skill, so it stays
        expect([...ui.equipment.keys()]).toEqual(['/item_locations/head']);
        expect(ui._gearNote).toBe('Took off gear that needs more than level 60: Holy Axe.');
        expect(ui.panel.textContent).toContain('Took off gear that needs more than level 60: Holy Axe.');
        expect(ui._slotBtns.get('/item_locations/main_hand').nameBtn.textContent).toBe('—');
    });

    test('raising the level again clears the line but does not put the piece back', () => {
        setLevel(60);
        setLevel(100);
        expect(ui._gearNote).toBe('');
        expect(ui.equipment.has('/item_locations/main_hand')).toBe(false);
    });

    test('the Optimizer, which has no Equipment rows, does not show the line', () => {
        setLevel(60);
        ui.currentMode = 'optimizer';
        ui.panel = ui._buildPanel();
        expect(ui.panel.textContent).not.toContain('Took off gear');
        ui.currentMode = 'simulator';
        ui.panel = ui._buildPanel();
        expect(ui.panel.textContent).toContain('Took off gear');
    });
});
