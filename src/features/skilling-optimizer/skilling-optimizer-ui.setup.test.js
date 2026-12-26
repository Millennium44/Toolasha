/** @vitest-environment happy-dom */
/** The loadout each mode of the Optimizer tab starts from, and the Alchemy item both price, on the real panel. */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    character: 1,
    level: 50,
    skills: [],
    snapshots: [],
    defaults: {},
    drinks: {},
    ready: true,
    whenReady: [],
    listeners: new Set(),
    worn: new Map(),
    running: null,
    best: { rows: [], pick: null },
    bestKey: 'k',
    gate: null,
    figures: {},
    evaluated: [],
    optimized: [],
    result: {},
    prefetched: [],
}));
const store = vi.hoisted(() => ({}));

vi.mock('../../core/config.js', () => ({
    default: { COLOR_ACCENT: '#1', COLOR_INFO: '#2', COLOR_PROFIT: '#3', COLOR_WARNING: '#4', getSetting: () => false },
}));
const dataManager = vi.hoisted(() => ({}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManager }));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => true } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutSnapshot: () => store,
    dataManager: () => dataManager,
}));
vi.mock('../../utils/house-roi.js', () => ({
    rankHouseRoomUpgrades: () => ({ rows: [], excluded: [], skills: [], offBoardRooms: 0 }),
    compareHouseRoiRows: () => 0,
}));
vi.mock('../../utils/loadout-scraper.js', () => ({ buildEnhancementLevelMap: () => new Map() }));
vi.mock('../talismans/skilling-talisman-section.js', () => ({ skillingTalismansAvailable: () => false }));
vi.mock('../../utils/liquidity-cap.js', async (importOriginal) => ({
    ...(await importOriginal()),
    prefetchLiquidity: async (sells) => {
        world.prefetched.push(sells);
        if (world.gate) await world.gate;
    },
}));
vi.mock('../../utils/tea-optimizer.js', () => ({
    isAlchemyContextApplicable: ({ itemHrid, actionType }) => itemHrid !== '/items/ore' || actionType === 'coinify',
    resolveActiveAlchemyItemContext: () => world.running,
}));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ shopUnitPrice: () => null }));
vi.mock('../alchemy/alchemy-best-items.js', () => ({
    unknownVolumeItems: (_data, unmeasured) => unmeasured.map((sold) => sold.itemHrid).join(', '),
    default: {
        loadPrefs: async () => {},
        shopPricesOn: () => false,
        volumeCapOn: () => true,
        topItemsKey: () => world.bestKey,
        topSellingItems: async () => world.best,
    },
}));
vi.mock('./skilling-optimizer-engine.js', () => ({
    evaluateSetup: (skill, setup, level, selected, options) => {
        world.evaluated.push({ skill, setup, level, selected, options });
        return { xpPerHour: 100, goldPerHour: 0, teaCostPerHour: 0, hasMissingPrices: false, ...world.figures };
    },
    optimizeSkill: (...args) => {
        world.optimized.push(args);
        return { ...world.result, skill: args[0], playerLevel: args[1], alchemyContext: args[3], ...args[4] };
    },
    helpsSkill: (hrid) => hrid !== '/items/plate',
    getSkillActionsForDisplay: (skill) =>
        (skill === 'Alchemy' ? ['coinify', 'decompose', 'transmute'] : ['tree']).map((name) => ({
            hrid: `/actions/${skill.toLowerCase()}/${name}`,
            name,
            available: true,
            requiredLevel: 1,
        })),
    getItemsForSlot: () => [{ hrid: '/items/axe', name: 'Axe' }],
    getAlchemyItemOptions: () => [
        { hrid: '/items/gem', name: 'Gem' },
        { hrid: '/items/ore', name: 'Ore' },
    ],
    buildAchievableEquipment: () => new Map(),
    getSkillDrinkItems: () => [],
    getPlayerSkillLevel: () => world.level,
    findOptimalTeas: () => null,
    calculateSlotUpgradeCost: (_hrid, _level, sold) => (sold ? 100 : 1000),
    SKILL_NAMES: ['Woodcutting', 'Alchemy'],
    SKILLING_LOCATIONS: ['/item_locations/main_hand', '/item_locations/body'],
    SLOT_DISPLAY_NAMES: {},
    SKILL_TOOL_LOCATION: {},
}));

const { skillingSimulatorUI: ui } = await import('./skilling-optimizer-ui.js');

const MAIN = '/item_locations/main_hand';
const snap = (id, name, items, { drinks = [], isDefault = false } = {}) => ({
    id,
    name,
    isDefault,
    equipment: items.map(([slot, hrid, enhancementLevel = 0]) => ({
        itemLocationHrid: slot,
        itemHrid: `/items/${hrid}`,
        enhancementLevel,
    })),
    drinks: drinks.map((drink) => ({ itemHrid: `/items/${drink}` })),
});
const gem = { actionType: 'decompose', itemHrid: '/items/gem', enhancementLevel: 0 };
const bestRow = (extra = {}) => ({
    action: 'decompose',
    itemHrid: '/items/gem',
    name: 'Gem',
    profitPerHour: 5e6,
    ...extra,
});

const settle = () => vi.advanceTimersByTimeAsync(100);
const text = () => ui.panel.textContent;
const buttons = () => [...ui.panel.querySelectorAll('button')];
const button = (label) =>
    buttons().find((b) => b.textContent === label) ?? buttons().find((b) => b.textContent.startsWith(label));
const select = (label) =>
    [...ui.panel.querySelectorAll('span')].find((s) => s.textContent === label).parentElement.querySelector('select');
const change = (element, value) => {
    element.value = value;
    element.dispatchEvent(new Event('change'));
};
const notify = () => [...world.listeners].forEach((fn) => fn());
async function open(skill = 'Woodcutting', mode = 'simulator') {
    ui.currentSkill = skill;
    ui.currentLevel = world.level;
    ui.currentMode = mode;
    ui._activatePanel();
    await settle();
}
async function press(label) {
    button(label).click();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(world, {
        character: 1,
        level: 50,
        skills: [{ skillHrid: '/skills/woodcutting', level: 50 }],
        defaults: {},
        drinks: {},
        ready: true,
        whenReady: [],
        worn: new Map([[MAIN, { itemHrid: '/items/sword', enhancementLevel: 9 }]]),
        running: null,
        best: { rows: [bestRow()], pick: bestRow() },
        bestKey: 'k',
        gate: null,
        figures: {},
        evaluated: [],
        optimized: [],
        prefetched: [],
        result: { goal: 'gold', xpBaseline: 1, goldBaseline: 1, slots: {} },
    });
    world.listeners.clear();
    const trees = snap('7', 'Main', [[MAIN, 'axe', 4]], { drinks: ['wood_tea'], isDefault: true });
    const potions = snap('8', 'Main', [[MAIN, 'alembic', 7]], { drinks: ['catalytic_tea'], isDefault: true });
    const fight = snap('9', 'Fight', [[MAIN, 'sword', 12]]);
    world.snapshots = [trees, potions, fight];
    world.defaults = { '/action_types/woodcutting': trees, '/action_types/alchemy': potions };
    Object.assign(store, {
        getAllSnapshots: () => (world.ready ? world.snapshots : []),
        findSnapshotForSkill: (type) => (world.ready ? (world.defaults[type] ?? null) : null),
        getSnapshotDrinksForSkill: (type) => world.drinks[type] ?? null,
        resolveEquipment: (snapshot) => snapshot.equipment,
        onUpdate: (fn) => world.listeners.add(fn),
        offUpdate: (fn) => world.listeners.delete(fn),
        whenReady: () => new Promise((resolve) => world.whenReady.push(resolve)),
    });
    Object.defineProperty(store, 'snapshotsReady', { get: () => world.ready, configurable: true });
    Object.assign(dataManager, {
        getCurrentCharacterId: () => world.character,
        getEquipment: () => world.worn,
        getActionDrinkSlots: () => [{ itemHrid: '/items/active_tea' }, null],
        getSkills: () => world.skills,
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/gem': { name: 'Gem' },
                '/items/ore': { name: 'Ore' },
                '/items/axe': {
                    name: 'Axe',
                    equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/woodcutting', level: 40 }] },
                },
            },
        }),
    });
    document.body.innerHTML =
        '<div class="TabsComponent_tabsContainer__x"><div role="tablist"><button role="tab">Loadouts</button></div></div><div></div>';
    ui.initialize();
});
afterEach(() => {
    ui.cleanup();
    vi.useRealTimers();
});

const gear = () => ui.equipment.get(MAIN);

describe('the loadout both modes start from', () => {
    test('is the skill’s default, told from another of the same name by its id', async () => {
        await open();
        expect(ui.simLoadoutKey).toBe('7');
        expect(ui.compareKey).toBe('7');
        expect(gear()).toEqual({ itemHrid: '/items/axe', enhancementLevel: 4 });
        expect(ui.teas).toEqual(['/items/wood_tea', null, null]);
        expect(select('Loadout:').value).toBe('7');

        change(select('Skill:'), 'Alchemy');
        await settle();
        expect(ui.simLoadoutKey).toBe('8');
        expect(gear().itemHrid).toBe('/items/alembic');
        ui.currentMode = 'optimizer';
        ui._rebuildPanel();
        expect(select('Compare:').value).toBe('8');
    });

    test('is the worn gear with the active drinks when the skill has no default', async () => {
        world.defaults = {};
        await open();
        expect(select('Loadout:').selectedOptions[0].textContent).toBe('Worn gear');
        expect(gear()).toEqual({ itemHrid: '/items/sword', enhancementLevel: 9 });
        expect(ui.teas).toEqual(['/items/active_tea', null, null]);
    });

    test('names no teas: the active ones are drunk', async () => {
        world.snapshots[0].drinks = [{ itemHrid: '' }];
        await open();
        expect(ui.teas).toEqual(['/items/active_tea', null, null]);
    });

    test('loses what the planned level cannot wear, by the existing rule', async () => {
        world.level = 30;
        await open();
        expect(ui.equipment.has(MAIN)).toBe(false);
        expect(text()).toContain('Took off gear that needs more than level 30: Axe.');
        ui.currentMode = 'optimizer';
        ui._rebuildPanel();
        await press('Optimize');
        expect(world.optimized[0][4].setup.equipment.has(MAIN)).toBe(false);
        expect(text()).toContain('Took off gear that needs more than level 30: Axe.');
    });

    test('arrives when the loadouts do, on a panel opened before them', async () => {
        world.ready = false;
        await open();
        expect(ui.simLoadoutKey).toBe('worn');
        world.ready = true;
        world.whenReady.forEach((resolve) => resolve(true));
        await settle();
        expect(ui.simLoadoutKey).toBe('7');
        expect(select('Loadout:').value).toBe('7');
        expect(gear().itemHrid).toBe('/items/axe');
    });

    test('follows a change of the default, and leaves an unchanged panel alone', async () => {
        await open();
        const { panel } = ui;
        notify();
        expect(ui.panel).toBe(panel);
        world.snapshots[0].equipment[0].enhancementLevel = 5;
        notify();
        expect(gear().enhancementLevel).toBe(5);
    });
});

describe('a choice made by hand', () => {
    test('stays through updates and reopening, until the skill changes', async () => {
        await open();
        change(select('Loadout:'), '');
        expect(ui.equipment.size).toBe(0);
        world.snapshots[0].equipment[0].enhancementLevel = 5;
        notify();
        ui._deactivatePanel();
        await open();
        expect(ui.simLoadoutKey).toBeNull();
        expect(ui.equipment.size).toBe(0);
        // The other mode was not chosen for
        expect(ui.compareKey).toBe('7');

        ui.currentMode = 'optimizer';
        ui._rebuildPanel();
        change(select('Compare:'), '');
        ui._activatePanel();
        expect(ui.compareKey).toBeNull();
        change(select('Skill:'), 'Alchemy');
        expect(ui.compareKey).toBe('8');
        expect(ui.simLoadoutKey).toBe('8');
    });

    test('of one row counts too', async () => {
        await open();
        ui._slotBtns.get(MAIN).clearBtn.click();
        notify();
        ui._activatePanel();
        expect(ui.equipment.has(MAIN)).toBe(false);
    });

    test('and nothing of it crosses to another character', async () => {
        await open();
        change(select('Loadout:'), '9');
        ui.alchemyItemOverride = gem;
        ui.cleanup();
        expect(world.listeners.size).toBe(0);
        world.character = 2;
        world.snapshots = [snap('70', 'Main', [[MAIN, 'axe', 1]])];
        world.defaults = { '/action_types/woodcutting': world.snapshots[0] };
        ui.initialize();
        await open();
        expect(ui.simLoadoutKey).toBe('70');
        expect(gear().enhancementLevel).toBe(1);
        expect(ui.alchemyItemOverride).toBeNull();
    });
});

describe('the Alchemy item', () => {
    const basisOf = () => world.evaluated.at(-1).options.alchemyContext;

    test('is the best one now with none running, and says so in both modes', async () => {
        world.figures = { goldPerHour: 5, signedGoldPerHour: 5, alchemyProfitData: {} };
        await open('Alchemy');
        expect(button('Auto').textContent).toBe('Auto: Gem (best item now)');
        await press('Simulate');
        expect(text()).toContain('Based on: Decompose Gem (best item now)');
        expect(basisOf()).toMatchObject(gem);
        await press('Optimizer');
        await press('Optimize');
        expect(world.optimized[0][3]).toMatchObject(gem);
        expect(world.optimized[0][4]).toMatchObject({ goal: 'gold', alchemySource: 'best', volumeCap: true });
        expect(text()).toContain('Based on: Decompose Gem (best item now)');
    });

    test('is the running one first', async () => {
        world.running = { ...gem, actionType: 'coinify', enhancementLevel: 2 };
        world.figures = { alchemyProfitData: {}, signedGoldPerHour: 1 };
        await open('Alchemy');
        await press('Simulate');
        expect(text()).toContain('Based on: Coinify Gem +2 (running action)');
    });

    test('is one press on the list away, with what it earns', async () => {
        const unknown = { marked: true, unknown: ['/items/ore'], items: ['/items/ore'] };
        world.best.rows = [
            bestRow({ itemHrid: '/items/ore', name: 'Ore', action: 'coinify', volumeCheck: unknown }),
            bestRow(),
        ];
        world.running = gem;
        await open('Alchemy');
        expect(button('Decompose Gem').textContent).toBe('Decompose Gem: 5.0M/hr');
        const ore = button('Coinify Ore');
        expect(ore.textContent).toBe('Coinify Ore: 5.0M/hr ?');
        expect(ore.title).toContain('none known for Ore');
        ore.click();
        expect(ui.alchemyItemOverride).toEqual({ actionType: 'coinify', itemHrid: '/items/ore', enhancementLevel: 0 });
        await press('Simulate');
        expect(text()).toContain('(selected)');
    });

    test('is found by typing, and moves to an action it can take', async () => {
        await open('Alchemy');
        button('Auto').click();
        const search = ui._picker.querySelector('input');
        search.value = 'or';
        search.dispatchEvent(new Event('input'));
        const names = [...ui._picker.querySelectorAll('span')].map((s) => s.textContent);
        expect(names).toEqual(['Ore']);
        ui._picker.querySelector('span').parentElement.click();
        expect(ui.alchemyItemOverride).toEqual({ itemHrid: '/items/ore', actionType: 'coinify', enhancementLevel: 0 });
        // And the first line goes back to Auto
        button('Ore').click();
        ui._picker.lastElementChild.firstElementChild.click();
        expect(ui.alchemyItemOverride).toBeNull();
    });

    test('says why there is no gold: nothing pays, a loss, no price', async () => {
        world.best = { rows: [], pick: null };
        await open('Alchemy');
        await press('Simulate');
        expect(text()).toContain('Gold is unavailable: No Alchemy item earns gold at current prices.');
        expect(text()).toContain('Best items: none earns gold now.');
        await press('Optimizer');
        await press('Optimize');
        expect(world.optimized[0][4].goal).toBe('xp');
        await press('Simulator');

        ui.alchemyItemOverride = gem;
        world.figures = { signedGoldPerHour: -2e6, alchemyProfitData: {} };
        await press('Simulate');
        expect(text()).toContain('Decompose Gem loses 2.0M an hour with this setup');
        world.figures = { signedGoldPerHour: 0, alchemyProfitData: null };
        await press('Simulate');
        expect(text()).toContain('Gold is unavailable: Decompose Gem needs an item with no price.');
    });

    test('says when its figure is held to market volume, or could not be checked', async () => {
        world.figures = {
            goldPerHour: 10,
            uncappedGoldPerHour: 5e6,
            signedGoldPerHour: 5e6,
            alchemyProfitData: {},
            liquidityLimit: { note: 'limited by market volume (~3/day)', detail: '' },
            unmeasured: [{ itemHrid: 'Dust' }],
        };
        await open('Alchemy');
        await press('Simulate');
        expect(text()).toContain('5.0M/hr if all of it sold, limited by market volume (~3/day)');
        expect(text()).toContain('No market volume for Dust');
        expect(world.prefetched).toHaveLength(1);
    });

    test('says which catalyst its figure assumed where the first pick cannot be bought', async () => {
        const figures = { goldPerHour: 10, signedGoldPerHour: 10, alchemyProfitData: {} };
        world.figures = { ...figures, assumedCatalyst: { itemHrid: '/items/prime', instead: '/items/scarce' } };
        await open('Alchemy');
        await press('Simulate');
        expect(text()).toMatch(/Assumes .*prime.*: not enough .*scarce.* can be bought\./);
        world.figures = { ...figures, assumedCatalyst: { itemHrid: null, instead: '/items/scarce' } };
        await press('Simulate');
        expect(text()).toContain('Assumes no catalyst: not enough');
    });

    test('open to every action from the skill page when none of them runs', async () => {
        ui._tryInjectTabButton();
        const tab = ui.tabBtn;
        tab.getClientRects = () => [{}];
        Object.defineProperty(tab, 'offsetParent', { get: () => document.body });
        const opened = ui.openForSkill('/skills/alchemy', null);
        await vi.advanceTimersByTimeAsync(4000);
        if (await opened) {
            expect(ui.currentSkill).toBe('Alchemy');
            expect(ui.selectedActionHrids).toBeNull();
            expect(ui.simLoadoutKey).toBe('8');
        }
        expect(await opened).toBe(true);
    });
});

describe('an Optimize run', () => {
    test('is ranked by XP on request, and the old answer is marked', async () => {
        world.figures = { alchemyProfitData: {}, signedGoldPerHour: 1 };
        await open('Alchemy', 'optimizer');
        await press('Optimize');
        change(select('Rank by:'), 'xp');
        expect(text()).toContain('These figures are for another ranking. Optimize again.');
        await press('Optimize');
        expect(world.optimized[1][4].goal).toBe('xp');
        change(select('Skill:'), 'Woodcutting');
        await settle();
        await press('Optimize');
        expect(world.optimized[2][4].goal).toBeNull();
    });

    test('that a character switch, or another level, overtakes answers nobody', async () => {
        world.figures = { alchemyProfitData: {}, signedGoldPerHour: 1 };
        await open('Alchemy', 'optimizer');
        let release;
        world.gate = new Promise((resolve) => (release = resolve));
        button('Optimize').click();
        await settle();
        change(ui.panel.querySelector('input[type="number"]'), '45');
        release();
        await settle();
        expect(world.optimized).toHaveLength(0);
        expect(button('Optimize').disabled).toBe(false);

        world.gate = new Promise((resolve) => (release = resolve));
        button('Optimize').click();
        await settle();
        ui.cleanup();
        world.character = 2;
        release();
        await settle();
        expect(world.optimized).toHaveLength(0);
        expect(ui.lastOptimizerResult).toBeNull();
    });

    test('is for the loadout compared when it was pressed, and says so once another is picked', async () => {
        world.figures = { alchemyProfitData: {}, signedGoldPerHour: 1 };
        const step = {
            breakpoint: 9,
            enhancementLevel: 9,
            itemHrid: '/items/axe',
            itemName: 'Axe',
            xpScore: 3,
            goldScore: 3,
        };
        world.result.slots = { [MAIN]: { name: 'Main Hand', progression: [step] } };
        await open('Alchemy', 'optimizer');
        let release;
        world.gate = new Promise((resolve) => (release = resolve));
        button('Optimize').click();
        await settle();
        change(select('Compare:'), '9');
        release();
        await settle();
        expect(world.optimized[0][4].setup.equipment.get(MAIN).itemHrid).toBe('/items/alembic');
        expect(ui.lastOptimizerResult).toMatchObject({ setupKey: '8', setupLabel: 'Main ★' });
        expect(text()).toContain('Each row is one change to Main ★');
        expect(text()).toContain('These figures are for another loadout. Optimize again.');
        change(select('Compare:'), '8');
        expect(text()).not.toContain('Optimize again.');
    });

    test('nets the one step it shows, whatever the later ones would replace', async () => {
        const at = (itemHrid, level) => ({
            breakpoint: level,
            enhancementLevel: level,
            itemHrid,
            itemName: itemHrid,
            xpScore: level,
            goldScore: level,
        });
        const cost = async (...progression) => {
            // The Fight loadout wears the axe too
            world.snapshots[2].equipment[0].itemHrid = '/items/axe';
            world.result.slots = { [MAIN]: { name: 'Main Hand', progression } };
            await open('Woodcutting', 'optimizer');
            await press('Optimize');
            return [...text().matchAll(/Cost: (\S+)/g)].map((match) => match[1]);
        };
        expect(await cost(at('/items/axe', 5), at('/items/better', 10))).toEqual(['100']);
        expect(await cost(at('/items/axe', 1), at('/items/better', 10))).toEqual(['1.0K']);
    });

    test('drawn again by a rebuilt panel still compares with the setup', async () => {
        const step = {
            breakpoint: 5,
            enhancementLevel: 5,
            itemHrid: '/items/axe',
            itemName: 'Axe',
            xpScore: 3,
            goldScore: 3,
        };
        world.result.slots = { [MAIN]: { name: 'Main Hand', progression: [step] } };
        await open('Woodcutting', 'optimizer');
        await press('Optimize');
        const line = 'Each row is one change to Main ★, with its other gear and teas as they are.';
        expect(text()).toContain(line);
        expect(text()).toContain('✓ +4');
        ui._rebuildPanel();
        expect(text()).toContain(line);
        expect(text()).toContain('✓ +4');
    });

    test('counts a worn piece as sold only when the change frees it', async () => {
        const step = {
            breakpoint: 5,
            enhancementLevel: 5,
            itemHrid: '/items/axe',
            itemName: 'Axe',
            xpScore: 3,
            goldScore: 3,
        };
        world.result.slots = { [MAIN]: { name: 'Main Hand', progression: [step] } };
        const cost = async (hrid) => {
            world.snapshots[0].equipment[0].itemHrid = hrid;
            ui._compareChosen = false;
            await open('Woodcutting', 'optimizer');
            await press('Optimize');
            return text().match(/Cost: (\S+)/)[1];
        };
        expect(await cost('/items/axe')).toBe('100');
        expect(await cost('/items/old_axe')).toBe('100');
        // Combat gear that happens to be in the loadout, and a piece the Fight loadout wears
        expect(await cost('/items/plate')).toBe('1.0K');
        expect(await cost('/items/sword')).toBe('1.0K');
    });

    test('that fails says so and can be pressed again', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        world.result = null;
        await open('Woodcutting', 'optimizer');
        const real = ui._optimizerInputs;
        ui._optimizerInputs = () => {
            throw new Error('no');
        };
        await press('Optimize');
        ui._optimizerInputs = real;
        expect(text()).toContain('Optimize failed. Try again.');
        expect(button('Optimize').disabled).toBe(false);
        error.mockRestore();
    });
});
