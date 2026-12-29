/** @vitest-environment happy-dom */

/**
 * The Best build section at the foot of the Upgrade tab, through its real buttons in the real panel: the real editor,
 * move list, search and check, with a stand-in for the simulator. Every item, figure and name here is made up.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({
    prices: {},
    store: new Map(),
    simulate: null,
    marketLoaded: true,
    fetchedAt: 0,
    loadouts: [],
    settings: {},
    failWrites: false,
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => io.store.get(key) ?? fallback,
        tryGet: async () => ({ found: false, value: undefined }),
        tryGetMany: async () => null,
        set: async (key, value) => io.store.set(key, value),
        delete: async () => true,
        getJSON: async (key, _store, fallback) => structuredClone(io.store.get(key)) ?? fallback,
        setJSON: async (key, value) => io.store.set(key, structuredClone(value)),
        update: async (key, mutate) => {
            if (io.failWrites) throw new Error('disk full');
            const next = mutate(structuredClone(io.store.get(key)), io.store.has(key));
            if (next !== undefined) io.store.set(key, structuredClone(next));
            return { written: next !== undefined, value: next };
        },
        flushAll: async () => {},
        onBeforeTeardown: () => () => {},
        getAllKeys: async () => [],
        getMany: async () => new Map(),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_TEXT_PRIMARY: '#fff',
        getSetting: (id, fallback) => io.settings[id] ?? fallback ?? false,
        getSettingValue: (id, value) => io.settings[id] ?? value,
        setSetting: () => {},
        isFeatureEnabled: () => false,
        setSettingValue: () => {},
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (itemHrid, level = 0) => io.prices[`${itemHrid}|${level}`] ?? null,
        marketData: {},
        isLoaded: () => io.marketLoaded,
        get lastFetchTimestamp() {
            return io.fetchedAt;
        },
        on: () => {},
        off: () => {},
        scheduleNotify: () => {},
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        whenReady: async () => true,
        onUpdate: () => {},
        offUpdate: () => {},
        getAll: () => [],
        getAllSnapshots: () => io.loadouts,
        resolveEquipment: (saved) => saved.equipment,
        getSnapshotDrinksForSkill: () => [],
        getSnapshotForSkill: () => null,
    },
}));
vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: (...args) => io.simulate(...args),
    getMaxWorkers: () => 2,
    cancelActiveSimulations: () => {},
}));

import dataManager from '../../core/data-manager.js';
import { COMBAT_MODIFIER_DETAILS } from '../../__fixtures__/talisman-combat-modifiers.js';
import { ENHANCEMENT_TABLE } from '../../__fixtures__/wire/enhancement-scaling.js';
import { GAME_DATA } from './engine/seeded-fight.fixture.js';
import { booksPrice } from './build-moves.js';
import {
    BEST_BUILD_INPUTS_KEY,
    BEST_BUILD_KEY,
    answerLines,
    buildChanges,
    isKeptAnswer,
    noLongerHeld,
    notYours,
} from './build-search-view.js';
import {
    getCustomPriceOverridesAsync,
    resetCustomPriceOverridesCache,
    setCustomPriceOverride,
} from '../settings/custom-price-overrides.js';
import combatSimUI from './combat-sim-ui.js';

const COMBAT = '/action_types/combat';
const HOUR_NS = 3600e9;
const NAMES = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const item = (name) => `/items/${name}`;
const zone = (name) => `/actions/combat/${name}`;
const slot = (name) => `/equipment_types/${name}`;
const place = (name) => `/item_locations/${name}`;
const title = (name) =>
    name
        .split('_')
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(' ');

const gear = (name, type, itemLevel, combatStats, extra = {}) => [
    item(name),
    {
        hrid: item(name),
        name: title(name),
        itemLevel,
        isTradable: true,
        categoryHrid: '/item_categories/equipment',
        equipmentDetail: {
            type: slot(type),
            levelRequirements: [],
            combatStats,
            combatEnhancementBonuses: Object.fromEntries(
                Object.entries(combatStats)
                    .filter(([, value]) => typeof value === 'number')
                    .map(([stat, value]) => [stat, value / 10])
            ),
            ...extra,
        },
    },
];
const missing = (pool, value) => [
    {
        dependencyHrid: '/combat_trigger_dependencies/self',
        conditionHrid: `/combat_trigger_conditions/missing_${pool}`,
        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
        value,
    },
];
const consumable = (name, kind, detail, defaultCombatTriggers) => [
    item(name),
    {
        hrid: item(name),
        name: title(name),
        itemLevel: 1,
        isTradable: true,
        categoryHrid: `/item_categories/${kind}`,
        consumableDetail: { usableInActionTypeMap: { [COMBAT]: true }, defaultCombatTriggers, ...detail },
    },
];
const coffee = (name, family, buffType) =>
    consumable(name, 'drink', { buffs: [{ uniqueHrid: `/buff_uniques/${family}`, typeHrid: buffType }] }, []);
const ability = (name, special = false) => [
    `/abilities/${name}`,
    {
        hrid: `/abilities/${name}`,
        name: title(name),
        isSpecialAbility: special,
        cooldownDuration: 10e9,
        manaCost: 10,
        abilityEffects: [{ combatStyleHrid: '/combat_styles/smash' }],
        defaultCombatTriggers: [],
    },
];

function asksTotal(level) {
    return { levelRequirements: [{ skillHrid: '/skills/total_level', level }] };
}

const ZONES = ['alpha', 'beta', 'vault'];
const CLIENT = {
    ...GAME_DATA,
    gameVersion: 'made-up',
    levelExperienceTable: Array.from({ length: 201 }, (_, level) => (level < 2 ? 0 : 1000 * (level - 1) ** 2)),
    enhancementLevelTotalBonusMultiplierTable: ENHANCEMENT_TABLE,
    abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
    houseRoomDetailMap: {
        '/house_rooms/gym': {
            name: 'Gym',
            upgradeCostsMap: {
                1: [{ itemHrid: item('coin'), count: 100 }],
                2: [{ itemHrid: item('coin'), count: 200 }],
            },
        },
    },
    openableLootDropMap: {},
    shopItemDetailMap: {},
    actionDetailMap: Object.fromEntries(
        ZONES.map((name) => [
            zone(name),
            {
                hrid: zone(name),
                name: title(name),
                type: COMBAT,
                maxDifficulty: 3,
                combatZoneInfo: { isDungeon: name === 'vault' },
            },
        ])
    ),
    combatMonsterDetailMap: {
        '/monsters/rat': {
            dropTable: [{ itemHrid: item('hide'), dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 }],
            rareDropTable: [],
        },
    },
    abilityDetailMap: Object.fromEntries([ability('thump'), ability('bonk'), ability('war_cry', true)]),
    itemDetailMap: Object.fromEntries([
        gear('mace', 'main_hand', 20, { combatStyleHrids: ['/combat_styles/smash'], smashDamage: 1 }),
        gear('big_mace', 'main_hand', 40, { combatStyleHrids: ['/combat_styles/smash'], smashDamage: 2 }),
        gear('ring_a', 'ring', 20, { armor: 1 }),
        gear('ring_b', 'ring', 30, { armor: 2 }),
        gear('ring_c', 'ring', 30, { attackSpeed: 0.1 }),
        gear('gloves', 'hands', 20, { armor: 1 }),
        gear('crown', 'head', 90, { armor: 9 }, { levelRequirements: [{ skillHrid: '/skills/defense', level: 90 }] }),
        gear('pouch', 'pouch', 30, { maxHitpoints: 1, foodSlots: 2, drinkSlots: 2 }),
        gear('belt', 'belt', 20, { talismanSlots: 1 }, asksTotal(100)),
        gear('wide_belt', 'belt', 20, { talismanSlots: 2 }, asksTotal(100)),
        gear('high_belt', 'belt', 20, { talismanSlots: 2 }, asksTotal(1500)),
        consumable('donut', 'food', { hitpointRestore: 40 }, missing('hp', 100)),
        consumable('cake', 'food', { hitpointRestore: 100 }, missing('hp', 100)),
        coffee('power_coffee', 'power', '/buff_types/melee_level'),
        coffee('stamina_coffee', 'stamina', '/buff_types/stamina_level'),
        [item('hide'), { hrid: item('hide'), name: 'Hide', isTradable: true }],
        [item('coin'), { hrid: item('coin'), name: 'Coin', isTradable: false }],
    ]),
};

/** What the made-up fight makes of a build: EXP, hides and deaths an hour, by the names of what is on it */
let world;
let fought;
let signals;
let gate;

/** Every name on a build: `ring_b`, `ring_b+4` when enhanced, abilities, food and coffee */
const partsOf = (dto) =>
    [
        ...Object.values(dto.equipment).map(
            (piece) => piece?.hrid && `${piece.hrid}${piece.enhancementLevel ? `+${piece.enhancementLevel}` : ''}`
        ),
        ...[...dto.abilities, ...dto.food, ...dto.drinks].map((entry) => entry?.hrid),
        // A talisman line as `critical_damage@4`
        ...(dto.talismans || []).flatMap((t) => t.modifiers.map((m) => `${m.hrid}@${m.grade}`)),
    ]
        .filter(Boolean)
        .map((hrid) => hrid.split('/').pop());
const sum = (table, parts) => parts.reduce((total, part) => total + (table[part] || 0), 0);

async function fight({ playerDTOs, hours, zoneHrid, difficultyTier, seed }) {
    const dto = playerDTOs[0];
    const parts = partsOf(dto);
    if (world.fails?.(dto)) throw new Error('made-up failure');
    const luck = 1 + ((seed % 5) - 2) / 1000;
    const xp = (10_000 + sum(world.xp, parts)) * luck;
    const hides = (1000 + sum(world.hides, parts)) * luck;
    return {
        simulatedTime: hours * HOUR_NS,
        experienceGained: { player1: { melee: xp * hours } },
        deaths: { player1: Math.max(0, 0.1 + sum(world.deaths, parts)) * hours, '/monsters/rat': hides * hours },
        encounters: 100 * hours,
        timeChunks: [{ encounters: 100 }, { encounters: 100 }],
        dropRateMultiplier: { player1: 1 },
        rareFindMultiplier: { player1: 1 },
        combatDropQuantity: { player1: 0 },
        debuffOnLevelGap: { player1: 0 },
        numberOfPlayers: 1,
        difficultyTier,
        isDungeon: false,
        zoneName: zoneHrid,
        consumablesUsed: {
            player1: Object.fromEntries([...dto.food, ...dto.drinks].filter(Boolean).map((e) => [e.hrid, 10 * hours])),
        },
        totalDamageDealt: { player1: xp },
        warnings: [],
    };
}

const row = (name, enhancementLevel = 0, count = 1, where = 'inventory') => ({
    itemHrid: item(name),
    itemLocationHrid: place(where),
    enhancementLevel,
    count,
    hash: `${where}-${name}-${enhancementLevel}`,
});

/** The character: what is worn, what is in the bag, and what is learned */
function become({
    bag = [],
    id = 7,
    gameMode = 'standard',
    level = 60,
    worn = {},
    food = ['donut'],
    drinks = [],
    abilities = { thump: 20, bonk: 15 },
} = {}) {
    const wearing = { main_hand: ['mace', 3], ring: ['ring_a', 0], pouch: ['pouch', 0], ...worn };
    const equipped = Object.entries(wearing)
        .filter(([, piece]) => piece)
        .map(([where, [name, plus]]) => row(name, plus, 1, where));
    const learned = Object.entries(abilities).map(([name, at]) => ({
        abilityHrid: `/abilities/${name}`,
        level: at,
        experience: 0,
    }));
    const slots = (names) => [0, 1, 2].map((i) => (names[i] ? { itemHrid: item(names[i]) } : null));
    dataManager.initClientData = CLIENT;
    dataManager.characterItems = [...equipped, ...bag];
    dataManager.characterEquipment = new Map(equipped.map((piece) => [piece.itemLocationHrid, piece]));
    dataManager.characterSkills = [...NAMES, 'total_level'].map((name) => ({
        skillHrid: `/skills/${name}`,
        level: name === 'total_level' ? 420 : level,
        experience: 0,
    }));
    dataManager.currentCharacterGameMode = gameMode;
    dataManager.currentCharacterId = id;
    dataManager.characterData = {
        character: { id, name: 'Tester', gameMode },
        characterItems: dataManager.characterItems,
        characterAbilities: learned,
        combatUnit: { combatAbilities: [learned[0]] },
        actionTypeFoodSlotsMap: { [COMBAT]: slots(food) },
        actionTypeDrinkSlotsMap: { [COMBAT]: slots(drinks) },
        communityBuffs: [],
    };
}

const root = () => document.querySelector('.mwi-csim-best-build');
const q = (selector) => root().querySelector(selector);
/** `vi.waitFor`, looking every 5 ms instead of every 50 */
const waitFor = (check, options) => vi.waitFor(check, { interval: 5, ...options });
const all = (selector) => [...root().querySelectorAll(selector)];
const press = (action) => q(`[data-action="${action}"]`).click();
const pick = (name, value) => {
    q(`[data-field="${name}"]`).value = value;
    q(`[data-field="${name}"]`).dispatchEvent(new Event('change'));
};
const line = (role) => q(`[data-line="${role}"]`)?.textContent ?? null;
const lines = (role) => all(`[data-line="${role}"]`).map((node) => node.textContent);
const message = () => q('[data-message]')?.textContent ?? null;
const footer = () => document.querySelector('#mwi-csim-status').textContent;
const section = () => combatSimUI._bestBuild;
const finished = () => waitFor(() => expect(section().isBusy()).toBe(false), { timeout: 25_000 });
const search = async () => {
    press('search');
    await finished();
};
const chooseZone = (name) => {
    document.querySelector('#mwi-csim-zone').value = zone(name);
    document.querySelector('#mwi-csim-zone').dispatchEvent(new Event('change'));
};
const openTab = (name) => document.querySelector(`#mwi-csim-tab-${name}`).click();
/** As typed into the Budget section */
const setBudget = (text, metric = 'xp') => {
    combatSimUI._upgradeBudgetText = text;
    combatSimUI._upgradeBudget = { '1M': 1e6, 500: 500, 0: 0, '': 0 }[text];
    combatSimUI._upgradePlanMetric = metric;
};

/** Every simulation waits until let go */
function holdSimulations() {
    const waiting = [];
    let open = false;
    gate = () => (open ? null : new Promise((resolve) => waiting.push(resolve)));
    return {
        waiting,
        release() {
            open = true;
            waiting.splice(0).forEach((resolve) => resolve());
        },
    };
}

async function openPanel() {
    combatSimUI.buildPanel();
    combatSimUI.show();
    await waitFor(() => expect(combatSimUI._editor.getEditedDTOs()?.player1).toBeTruthy());
    chooseZone('alpha');
    openTab('upgrade');
}

beforeEach(async () => {
    world = { xp: {}, hides: {}, deaths: {} };
    fought = [];
    signals = [];
    gate = () => null;
    io.settings = {};
    io.loadouts = [];
    io.marketLoaded = true;
    io.fetchedAt = Date.UTC(2026, 0, 5, 12);
    io.failWrites = false;
    io.store.clear();
    io.prices = {
        [`${item('hide')}|0`]: { ask: 110, bid: 100 },
        [`${item('donut')}|0`]: { ask: 10, bid: 9 },
        [`${item('cake')}|0`]: { ask: 20, bid: 18 },
        [`${item('power_coffee')}|0`]: { ask: 30, bid: 27 },
        [`${item('stamina_coffee')}|0`]: { ask: 30, bid: 27 },
    };
    io.simulate = async (params, _progress, options) => {
        signals.push(options?.signal);
        await gate();
        if (options?.signal?.aborted) throw new Error('Simulation canceled.');
        fought.push(params);
        return fight(params);
    };
    vi.spyOn(dataManager, 'getCurrentActions').mockImplementation(() => []);
    become();
    setBudget('', 'xp');
});
afterEach(() => {
    combatSimUI.destroy();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

const list = (name, level, ask) => (io.prices[`${item(name)}|${level}`] = { ask, bid: ask * 0.9 });
const last = (seedFrom) => fought.filter((params) => params.seed >= seedFrom).map((params) => params.playerDTOs[0]);
const CHECK_SEEDS = 1_000_000;

/** The Analyze button above, to its end */
const analyze = async (modes = ['equipment']) => {
    document.querySelectorAll('[data-upgrade-mode]').forEach((box) => {
        box.checked = modes.includes(box.getAttribute('data-upgrade-mode'));
    });
    document.querySelector('#mwi-csim-upgrade-run').click();
    await waitFor(() => expect(combatSimUI._upgradeResultsData?.results?.length).toBeGreaterThan(0), {
        timeout: 20_000,
    });
    await waitFor(() => expect(combatSimUI._isBusy()).toBe(false), { timeout: 20_000 });
};

describe('an answer', () => {
    test('what I own: a better build with whole-build figures and what changes, never a summed gain', async () => {
        // Two copies of one ring, at one level and at another
        become({ bag: [row('ring_b', 4, 2), row('ring_b', 1), row('gloves')] });
        world.xp = { 'ring_b+4': 5000, 'ring_b+1': 1000, gloves: 700 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('verdict')).toBe('Better than what you have now: checked on fights the search had not used.');
        expect(line('worn')).toBe('Worn now: 10.0K EXP/h · 0.1 deaths/h · food and coffee 100/h');
        expect(line('best')).toMatch(/^Best build: 15\.7K EXP\/h · 0\.1 deaths\/h · nothing to buy · food and coffee /);
        expect(lines('change')).toEqual(
            expect.arrayContaining([
                'Ring: Ring A → Ring B +4 (you have it)',
                'Hands: nothing worn → Gloves (you have it)',
            ])
        );
        expect(line('heading')).toBe(`What changes (${lines('change').length} slots)`);
        expect(root().textContent).not.toMatch(/\+\d+(\.\d)?K? ?EXP/);
        expect(line('deaths')).toBeNull();
        expect(line('plan')).toContain('Press Analyze, then Search, to compare with it.');
        // Every simulation of it was scoped to the section's own signal, so it cancels no other run
        expect(signals.every(Boolean)).toBe(true);
    });

    test('a build that dies more is shown, with both death rates', async () => {
        become({ bag: [row('ring_b')] });
        world.xp = { ring_b: 5000 };
        world.deaths = { ring_b: 0.7 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('best')).toContain('0.8 deaths/h');
        expect(line('deaths')).toBe('Dies more: 0.8 deaths an hour, against 0.1 now.');
    });

    test('up to budget: bought at the listed price, and never what cannot be worn, has no price or costs too much', async () => {
        list('ring_b', 0, 300);
        list('ring_b', 2, 5000);
        list('crown', 0, 10);
        world.xp = { ring_b: 3000, 'ring_b+2': 50_000, crown: 90_000, ring_c: 80_000 };
        await openPanel();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        expect(line('best')).toContain('cost 300');
        expect(lines('change')).toContain('Ring: Ring A → Ring B (buy for 300)');
        expect(root().textContent).toContain('Enhancing a piece yourself is not priced.');
        const everTried = new Set(fought.flatMap((params) => partsOf(params.playerDTOs[0])));
        for (const never of ['crown', 'ring_c', 'ring_b+2']) expect(everTried.has(never)).toBe(false);
    });

    test('a budget of 0 buys nothing, and still uses what is owned', async () => {
        become({ bag: [row('gloves')] });
        list('ring_b', 0, 1);
        world.xp = { gloves: 4000, ring_b: 9000 };
        await openPanel();
        setBudget('0', 'xp');
        pick('mode', 'budget');
        await search();
        expect(line('fight')).toBe('Alpha T0, EXP/hr, up to 0');
        expect(lines('change')).toEqual(['Hands: nothing worn → Gloves (you have it)']);
    });

    test('gear other combat loadouts wear may be used, and is marked with their names; one copy is still one', async () => {
        const worn = (name, ring, id) => ({
            id,
            name,
            actionTypeHrid: COMBAT,
            equipment: [{ itemHrid: item(ring), enhancementLevel: 0 }],
        });
        io.loadouts = [
            worn('Boss', 'ring_b', 3),
            worn('Farm', 'ring_b', 4),
            worn('Farm', 'ring_b', 6),
            { ...worn('Milking', 'ring_b', 5), actionTypeHrid: '/action_types/milking' },
        ];
        become({ bag: [row('ring_b'), row('gloves')] });
        world.xp = { ring_b: 5000, gloves: 900 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(lines('change')).toEqual(
            expect.arrayContaining([
                'Ring: Ring A → Ring B (you have it, also worn by Boss, Farm)',
                'Hands: nothing worn → Gloves (you have it)',
            ])
        );
        expect(root().textContent).not.toContain('left to them');
        const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
        press('copy');
        await waitFor(() => expect(writeText).toHaveBeenCalled());
        expect(writeText.mock.calls[0][0]).toContain('also worn by Boss, Farm');
    });

    test('a loss an hour is shown as the loss it is, and food that costs more than it earns is dropped', async () => {
        become({ food: ['donut', 'cake'], drinks: ['power_coffee'] });
        world.hides = { mace: -1000, 'mace+3': -999 };
        await openPanel();
        setBudget('', 'profit');
        await search();
        expect(line('worn')).toMatch(/^Worn now: -\d+ profit\/h/);
        expect(line('best')).toContain('food and coffee 0/h');
        expect(lines('change')).toContain('Coffee 1: Power Coffee → empty');
    });

    test('food with no price is never 0 in the running cost', async () => {
        become({ bag: [row('gloves')], food: ['donut', 'cake'] });
        delete io.prices[`${item('cake')}|0`];
        world.xp = { gloves: 5000, donut: 100, cake: 5000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('best')).toContain('food and coffee at least 100/h (no price for Cake)');
    });

    test('an Iron Cow: only what it owns, and profit is a value', async () => {
        become({ gameMode: 'ironcow', bag: [row('gloves')] });
        list('ring_b', 0, 1);
        world.hides = { gloves: 500 };
        world.xp = { ring_b: 9000 };
        await openPanel();
        setBudget('1M', 'profit');
        pick('mode', 'budget');
        press('search');
        expect(message()).toBe('An Iron Cow cannot buy on the market. Pick What I own.');
        expect(fought).toEqual([]);
        pick('mode', 'owned');
        await search();
        expect(line('best')).toContain('value/h');
        expect(root().textContent).toContain('Profit is what the drops are worth: Iron Cow value, not coins.');
        expect(lines('change')).toContain('Hands: nothing worn → Gloves (you have it)');
    });

    test('names from the game data are text, not markup', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        const { name } = CLIENT.itemDetailMap[item('gloves')];
        CLIENT.itemDetailMap[item('gloves')].name = '<img src=x>';
        await openPanel();
        setBudget('', 'xp');
        await search();
        CLIENT.itemDetailMap[item('gloves')].name = name;
        expect(q('img')).toBeNull();
        expect(lines('change')[0]).toContain('<img src=x>');
    });
});

describe('Load into the editor', () => {
    test('pressing Simulate afterwards runs exactly the build that was checked, and the game is not touched', async () => {
        become({ bag: [row('ring_b', 4), row('cake', 0, 9), row('power_coffee', 0, 9)], food: ['donut'] });
        dataManager.characterData.consumableCombatTriggersMap = { [item('donut')]: missing('hp', 250) };
        world.xp = { 'ring_b+4': 3000, cake: 2000, power_coffee: 2000, bonk: 2000 };
        await openPanel();
        setBudget('', 'xp');
        pick('size', 'thorough');
        await search();
        const checked = last(CHECK_SEEDS).find((dto) => partsOf(dto).includes('ring_b+4'));
        expect(partsOf(checked)).toEqual(expect.arrayContaining(['ring_b+4', 'cake', 'power_coffee', 'bonk']));
        const inGame = structuredClone([...dataManager.characterEquipment]);
        press('load');
        expect(footer()).toBe('Loaded on the Configure tab. Press Simulate to use it. The game is unchanged.');
        expect(q('[data-action="load"]').disabled).toBe(true);
        expect(line('stale')).toBeNull();

        fought = [];
        document.querySelector('#mwi-csim-run').click();
        await waitFor(() => expect(fought.length).toBeGreaterThan(0));
        expect(fought[0].playerDTOs).toEqual([checked]);
        expect([...dataManager.characterEquipment]).toEqual(inGame);
        await waitFor(() => expect(combatSimUI._isBusy()).toBe(false));
    });

    test('refused once the build on Configure is another one, and while a run is going', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        combatSimUI._upgradeRunning = true;
        press('load');
        expect(message()).toBe('A run is going. Stop it or wait for it to finish, then load the build.');
        combatSimUI._upgradeRunning = false;
        combatSimUI._editor.getEditedDTOs().player1.food[0] = null;
        const before = structuredClone(combatSimUI._editor.getEditedDTOs().player1);
        press('load');
        expect(message()).toContain('Not loaded: the build on Configure is not the one this was searched from.');
        expect(combatSimUI._editor.getEditedDTOs().player1).toEqual(before);
    });

    test('a loaded build with pieces that are not owned is not searched from as if they were free', async () => {
        list('ring_b', 0, 300);
        world.xp = { ring_b: 3000 };
        await openPanel();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        press('load');
        press('search');
        expect(message()).toBe(
            'The build on Configure has things you do not have: Ring B. Press Reset to Me there first.'
        );
    });

    test('Copy as text says the same lines', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
        press('copy');
        await waitFor(() => expect(footer()).toBe('Copied the build.'));
        const text = writeText.mock.calls[0][0];
        expect(text).toContain('- Hands: nothing worn → Gloves (you have it)');
        for (const role of ['fight', 'verdict', 'worn', 'plan', 'best']) expect(text).toContain(line(role));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        writeText.mockRejectedValue(new Error('no focus'));
        press('copy');
        await waitFor(() => expect(footer()).toBe('Could not copy to the clipboard.'));
    });
});

describe('every way it can end', () => {
    test('nothing better: keep what is worn, with nothing to load', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: -500 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('verdict')).toBe('Keep what you have: nothing clearly better was found.');
        expect(line('best')).toBe('Best build: nothing better to show.');
        expect(q('[data-action="load"]')).toBeNull();
        expect(lines('change')).toEqual([]);
    });

    test('nothing to try', async () => {
        become({ food: [], abilities: { thump: 20 } });
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('verdict')).toBe('Nothing to try: you have no other gear, ability, food or coffee for this fight.');
        setBudget('500', 'xp');
        pick('mode', 'budget');
        io.prices = {};
        await search();
        expect(line('verdict')).toBe(
            'Nothing to try: nothing else for this fight is on the market within your budget.'
        );
    });

    test('stopped: at once, with no build shown, and an earlier answer still there', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        const hold = holdSimulations();
        press('search');
        await waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        expect(q('[data-progress]').textContent).toMatch(/^Searching: 0 of up to 6,000 h simulated$/);
        expect(line('best')).toBeNull();
        press('stop');
        expect(signals.at(-1).aborted).toBe(true);
        hold.release();
        await finished();
        expect(message()).toBe(
            'Stopped. A build is only shown once it has been checked, so there is none from this search.'
        );
        expect(line('best')).toContain('Best build: 14.0K');
        expect(q('[data-action="stop"]').style.display).toBe('none');
    });

    test('stopped in the final check: the build found is not shown', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        const running = io.simulate;
        io.simulate = async (params, ...rest) => {
            if (params.seed >= CHECK_SEEDS) press('stop');
            return running(params, ...rest);
        };
        await search();
        expect(message()).toContain('Stopped.');
        expect(line('best')).toBeNull();
        expect(io.store.has(`${BEST_BUILD_KEY}_7`)).toBe(false);
    });

    test('a fight that cannot be simulated', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        world.fails = () => true;
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(message()).toBe('This fight could not be simulated with your build, so nothing can be compared.');
    });

    test('profit with a coffee of no price is not ranked, and names it', async () => {
        become({ drinks: ['power_coffee'], bag: [row('gloves')] });
        delete io.prices[`${item('power_coffee')}|0`];
        await openPanel();
        setBudget('', 'profit');
        await search();
        expect(message()).toBe(
            'Profit cannot be compared: there is no price for Power Coffee, which this build uses. Set a price for it or pick EXP/hr.'
        );
        expect(line('verdict')).toBeNull();
    });

    test('something thrown is said, and the section can be used again', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        io.loadouts = [{ id: 1, name: 'Broken', actionTypeHrid: COMBAT, equipment: null }];
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(message()).toMatch(/^The search failed: /);
        io.loadouts = [];
        await search();
        expect(message()).toBeNull();
        expect(line('verdict')).not.toBeNull();
    });

    test('out of hours says a longer search may find more, except for the longest', () => {
        const record = keptRecord({ stoppedBy: 'hours' });
        const verdict = (over) => answerLines({ ...record, ...over }).find((each) => each.role === 'verdict').text;
        expect(verdict({ size: 'quick' })).toContain('A longer search may find more.');
        expect(verdict({ size: 'thorough' })).not.toContain('longer');
        expect(verdict({ size: 'quick', ending: 'worn', shown: 'worn' })).toContain('A longer search may find more.');
    });
});

describe('what it refuses to search', () => {
    const refused = async (text) => {
        press('search');
        expect(message()).toBe(text);
        expect(section().isBusy()).toBe(false);
        expect(fought).toEqual([]);
    };

    test('no character', async () => {
        await openPanel();
        dataManager.currentCharacterId = null;
        await refused('Your character or the game data has not loaded yet. Try again in a moment.');
    });

    test('no zone, and a dungeon', async () => {
        await openPanel();
        document.querySelector('#mwi-csim-zone').value = '';
        await refused('Pick a zone on the Configure tab first.');
        chooseZone('vault');
        await refused('This searches a solo fight in a zone, not a dungeon. Pick another zone on the Configure tab.');
    });

    test('a party, and a stranger', async () => {
        await openPanel();
        const editor = combatSimUI._editor;
        const self = editor.getEditedDTOs().player1;
        const dtos = vi
            .spyOn(editor, 'getEditedDTOs')
            .mockReturnValue({ player1: self, player2: { ...self, hrid: 'player2' } });
        await refused('This searches for one player, and 2 are loaded. Press Reset to Me on the Configure tab first.');
        dtos.mockReturnValue({ player2: { ...self, hrid: 'player2' } });
        await refused(
            'The player loaded is not the character you are playing. Press Reset to Me on the Configure tab first.'
        );
    });

    test('prices not loaded: for a budget and for profit, not for EXP on owned things', async () => {
        await openPanel();
        io.marketLoaded = false;
        setBudget('', 'profit');
        await refused('Market prices have not loaded yet. Try again in a moment.');
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await refused('Market prices have not loaded yet. Try again in a moment.');
        pick('mode', 'owned');
        await search();
        expect(line('verdict')).not.toBeNull();
    });

    test('no budget, and an axis it cannot search for', async () => {
        await openPanel();
        setBudget('', 'xp');
        pick('mode', 'budget');
        await refused('No budget is set. Press Analyze, then enter one in the Budget section, or pick What I own.');
        setBudget('500', 'dps');
        await refused(
            'The budget is set to improve DPS. This searches for Profit/hr or EXP/hr: pick one of them in the Budget section of the Analyze results.'
        );
    });

    test('an ability or a level the player does not have', async () => {
        await openPanel();
        setBudget('', 'xp');
        const dto = combatSimUI._editor.getEditedDTOs().player1;
        dto.abilities[1].level = 50;
        dto.attackLevel = 99;
        await refused(
            'The build on Configure has things you do not have: Thump level 50, Attack level 99. Press Reset to Me there first.'
        );
    });

    test('test-server rules, and Compare zones', async () => {
        await openPanel();
        vi.spyOn(combatSimUI, '_zonesCompareOn').mockReturnValue(true);
        await refused('Compare zones is ticked. Untick it: this searches one fight.');
        vi.spyOn(combatSimUI, '_testRulesRefusal').mockImplementation((what) => `${what} runs on live rules only.`);
        await refused('The best build search runs on live rules only.');
    });

    test.each(['isRunning', '_runStarting', '_upgradeRunning'])('another run holding %s', async (flag) => {
        await openPanel();
        combatSimUI[flag] = true;
        await refused('Another simulation is running. Stop it or wait for it to finish.');
        combatSimUI[flag] = false;
        vi.spyOn(combatSimUI, '_budgetConfirmRunning').mockReturnValue(true);
        await refused('Another simulation is running. Stop it or wait for it to finish.');
    });
});

describe('beside the rest of the panel', () => {
    test('every other run button refuses while it runs, and it outlives a tab switch and a closed panel', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        const hold = holdSimulations();
        press('search');
        await waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        const refusal = 'A best build search is running. Stop it at the foot of the Upgrade tab first.';
        for (const [button, tab] of [
            ['#mwi-csim-run', 'configure'],
            ['#mwi-csim-seek-run', 'seek'],
            ['#mwi-csim-upgrade-run', 'upgrade'],
        ]) {
            openTab(tab);
            combatSimUI._setStatus('');
            document.querySelector(button).click();
            await Promise.resolve();
            expect(footer()).toBe(refusal);
        }
        combatSimUI._setStatus('');
        await combatSimUI._onSimulateAllZones();
        expect(footer()).toBe(refusal);
        document.querySelector('.mwi-csim-route [data-action="find"]').click();
        expect(document.querySelector('.mwi-csim-route [data-error]').textContent).toBe(
            'Another simulation is running. Stop it or wait for it to finish.'
        );
        expect(combatSimUI._minimizedSummary()).toContain('Running · Searching: ');
        combatSimUI.hide();
        expect(signals.some((signal) => signal.aborted)).toBe(false);
        hold.release();
        await finished();
        combatSimUI.show();
        openTab('upgrade');
        expect(line('best')).toContain('14.0K');
        expect(combatSimUI._isBusy()).toBe(false);
    });

    test('another character logs in: the run stops, nothing of it shows or is kept', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        const hold = holdSimulations();
        press('search');
        await waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        dataManager.emit('character_switching', {});
        dataManager.currentCharacterId = 8;
        hold.release();
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        await finished();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(message()).toBeNull();
        expect(line('verdict')).toBeNull();
        expect([...io.store.keys()].filter((key) => key.startsWith(`${BEST_BUILD_KEY}_`))).toEqual([]);
    });

    test('turning the Combat Sim off stops it and leaves nothing behind', async () => {
        await openPanel();
        setBudget('', 'xp');
        const hold = holdSimulations();
        press('search');
        await waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        const held = section();
        const listeners = vi.spyOn(dataManager, 'off');
        combatSimUI.destroy();
        hold.release();
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(document.querySelector('.mwi-csim-best-build')).toBeNull();
        expect(combatSimUI._bestBuild).toBeNull();
        expect(held.isBusy()).toBe(false);
        expect(listeners.mock.calls.map(([name]) => name)).toEqual(
            expect.arrayContaining(['character_switching', 'character_initialized'])
        );
    });
});

/** A made-up answer as it is stored */
function keptRecord(over = {}) {
    const figure = (value) => ({ figure: value, deaths: 0.1, cost: 0, running: 100, runningUnpriced: [] });
    const base = { hrid: 'player1', equipment: {}, abilities: [], food: [], drinks: [] };
    return {
        at: Date.now() - 2 * 3600e3,
        fight: { zoneHrid: zone('alpha'), difficultyTier: 0 },
        mode: 'owned',
        size: 'standard',
        objective: 'xp',
        budget: 0,
        ironCow: false,
        baseLabel: 'Worn now',
        ending: 'better',
        shown: 'search',
        stoppedBy: 'settled',
        base,
        build: { ...base, equipment: { [slot('hands')]: { hrid: item('gloves'), enhancementLevel: 0 } } },
        figures: { worn: figure(100), plan: null, search: figure(200) },
        diesMore: false,
        unpricedDrops: [],
        estimatedCosts: [],
        bought: [],
        baseName: '',
        notWorn: false,
        sale: 0,
        sharedWith: [],
        hourly: [],
        plan: { cost: null, sale: 0, priced: false, picks: [], note: 'not known yet.' },
        stamp: {
            script: null,
            game: 'made-up',
            pricing: '[null,false,false]',
            custom: null,
            buffs: '{"mooPass":false,"comExp":0,"comDrop":0}',
            day: '2026-01-05',
        },
        ...over,
    };
}

describe('the kept answer', () => {
    const reopen = async () => {
        combatSimUI.destroy();
        await openPanel();
        setBudget('', 'xp');
        openTab('upgrade');
    };
    const findOne = async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        await waitFor(() => expect(io.store.has(`${BEST_BUILD_KEY}_7`)).toBe(true));
    };

    test('is there after a reload with its age, for its fight and character only', async () => {
        await findOne();
        io.store.get(`${BEST_BUILD_KEY}_7`).fights[`${zone('alpha')}|0`].at -= 2 * 3600e3;
        await reopen();
        await waitFor(() => expect(line('best')).toContain('14.0K'));
        expect(q('[data-age]').textContent).toBe('Found 2h 0m ago.');
        expect(line('stale')).toBeNull();
        chooseZone('beta');
        openTab('upgrade');
        expect(line('best')).toBeNull();
        chooseZone('alpha');
        openTab('upgrade');
        expect(line('best')).not.toBeNull();
        become({ id: 8 });
        await reopen();
        expect(line('best')).toBeNull();
    });

    test.each([
        ['gear', () => become({ bag: [row('gloves')], worn: { ring: ['ring_c', 0] } }), 'Your gear, levels, food'],
        ['a level', () => become({ bag: [row('gloves')], level: 61 }), 'Your gear, levels, food'],
        ['the day of the prices', () => (io.fetchedAt += 86400e3), 'Prices are from another day'],
        [
            'the pricing mode',
            () => (io.settings.profitCalc_pricingMode = 'hybrid'),
            'Your pricing mode or patient tick changed',
        ],
        [
            'the game version',
            () => (dataManager.initClientData = { ...CLIENT, gameVersion: 'next' }),
            'Toolasha or the game was updated',
        ],
    ])('says it is out of date after a change of %s', async (_what, change, said) => {
        await findOne();
        change();
        const client = dataManager.initClientData;
        combatSimUI.destroy();
        dataManager.initClientData = client;
        await openPanel();
        await waitFor(() => expect(lines('stale').join()).toContain(said));
    });

    test('says so when a piece it counted as owned, or its food, is gone; what is to be bought is not missing', async () => {
        world.xp = { 'ring_b+4': 5000, cake: 2000 };
        const bag = [row('ring_b', 4), row('cake', 0, 5)];
        become({ bag });
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(lines('change').join()).toMatch(/Ring B \+4 \(you have it\).*Cake/);
        expect(line('stale')).toBeNull();
        // Another level is not the piece; a listed copy is not held
        dataManager.characterItems = [
            ...dataManager.characterItems.filter((held) => !bag.includes(held)),
            row('ring_b', 3),
            { ...row('ring_b', 4), itemLocationHrid: '/item_locations/marketplace' },
            { ...row('cake', 0, 5), itemLocationHrid: '/item_locations/marketplace' },
        ];
        section().onShow();
        expect(line('stale')).toBe('You no longer have Ring B +4, Cake. Search again.');

        become();
        list('ring_b', 4, 300);
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        expect(lines('change')).toContain('Ring: Ring A → Ring B +4 (buy for 300)');
        expect(line('stale')).toBeNull();
    });

    test('prices fetched again the same day are not another day', async () => {
        await findOne();
        io.fetchedAt += 3600e3;
        await reopen();
        await waitFor(() => expect(line('best')).not.toBeNull());
        expect(line('stale')).toBeNull();
    });

    test('damaged or unknown stored data is ignored, one bad fight without the others', async () => {
        const good = keptRecord();
        expect(isKeptAnswer(good, CLIENT)).toBe(true);
        for (const bad of [
            null,
            7,
            {},
            { ...good, at: 'yesterday' },
            { ...good, ending: 'stopped' },
            { ...good, shown: 'worn' },
            { ...good, figures: { ...good.figures, search: null } },
            { ...good, figures: { ...good.figures, worn: { figure: NaN } } },
            { ...good, build: { equipment: { x: { hrid: '/items/gone' } } } },
            { ...good, build: null },
            { ...good, bought: [{}] },
            { ...good, plan: null },
            { ...good, stamp: undefined },
            { ...good, fight: { zoneHrid: '/actions/combat/gone', difficultyTier: 0 } },
        ]) {
            expect(isKeptAnswer(bad, CLIENT)).toBe(false);
        }
        io.store.set(`${BEST_BUILD_KEY}_7`, {
            v: 2,
            fights: { [`${zone('alpha')}|0`]: good, [`${zone('beta')}|0`]: { at: 'x' } },
        });
        io.store.set(`${BEST_BUILD_INPUTS_KEY}_7`, { v: 2, mode: 'steal', size: 'quick' });
        await openPanel();
        await waitFor(() => expect(line('best')).toContain('200 EXP/h'));
        expect(q('[data-field="mode"]').value).toBe('owned');
        expect(q('[data-field="size"]').value).toBe('quick');
        chooseZone('beta');
        openTab('upgrade');
        expect(line('best')).toBeNull();
        for (const stored of [
            'junk',
            { v: 2, fights: 'junk' },
            { v: 2 },
            { v: 1, fights: { [`${zone('alpha')}|0`]: good } },
        ]) {
            io.store.set(`${BEST_BUILD_KEY}_7`, stored);
            await reopen();
            expect(line('best')).toBeNull();
        }
    });

    test('a write that fails leaves the answer on screen; a newer version’s record is left alone', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        io.failWrites = true;
        await openPanel();
        setBudget('', 'xp');
        await search();
        expect(line('best')).toContain('14.0K');
        io.failWrites = false;
        io.store.set(`${BEST_BUILD_KEY}_7`, { v: 4, later: true });
        await search();
        expect(io.store.get(`${BEST_BUILD_KEY}_7`)).toEqual({ v: 4, later: true });
    });
});

describe('beside the Analyze above', () => {
    const ready = async () => {
        list('big_mace', 3, 300);
        world.xp = { 'big_mace+3': 5000, gloves: 2000 };
        await openPanel();
        await analyze();
        setBudget('500', 'xp');
        pick('mode', 'budget');
    };

    test('the plan is measured with the rest, whole, and named beside the best build', async () => {
        await ready();
        await search();
        expect(line('verdict')).toContain("Today's plan is the best found: the search found nothing clearly better.");
        expect(line('plan')).toMatch(
            /^Today's plan: 15\.0K EXP\/h · 0\.1 deaths\/h · cost 300 \(what comes off has no sale price\) · food/
        );
        expect(line('worn')).toContain('10.0K');
        expect(lines('change')).toEqual(['Main Hand: Mace +3 → Big Mace +3 (buy for 300)']);
        // The search beats the plan only with something the plan has not
        const gloves = row('gloves');
        dataManager.characterItems = [...dataManager.characterItems, gloves];
        await search();
        expect(line('verdict')).toMatch(/^Better than what you have now and today's plan: /);
        expect(line('best')).toMatch(
            /^Best build: 17\.0K EXP\/h · 0\.1 deaths\/h · cost 300 \(what comes off has no sale price\) · /
        );
    });

    test('what I own: the plan is made only of rows that cost nothing', async () => {
        await ready();
        pick('mode', 'owned');
        await search();
        expect(line('plan')).toBe("Today's plan (owned only): the Analyze above found nothing you own that helps.");
        dataManager.characterItems = [...dataManager.characterItems, row('big_mace', 3)];
        await search();
        expect(line('plan')).toMatch(/^Today's plan \(owned only\): 15\.0K EXP\/h .* nothing to buy · /);
    });

    test('a plan with a house room: compared, never built on, and what it changes is the plan’s own list', async () => {
        await ready();
        const results = combatSimUI._upgradeResultsData;
        const [pattern] = results.results;
        const room = '/house_rooms/gym';
        results.results = [
            {
                ...pattern,
                cost: 100,
                candidate: {
                    type: 'house',
                    roomHrid: room,
                    upgradeHrid: room,
                    upgradeLevel: 1,
                    currentLevel: 0,
                    slot: room,
                    description: 'Gym 0 → 1',
                    cost: 100,
                },
                metrics: { ...results.baseline, xpPerHour: 20_000 },
                significant: true,
                significantBy: { xp: true },
            },
        ];
        const plain = io.simulate;
        io.simulate = async (params, ...rest) => {
            const result = await plain(params, ...rest);
            if (params.playerDTOs[0].houseRooms[room]) result.experienceGained.player1.melee *= 2;
            return result;
        };
        await search();
        expect(line('verdict')).toContain("Today's plan is the best found");
        expect(line('plan')).toMatch(/20\.0K EXP\/h .* cost 100 /);
        expect(lines('change')).toEqual(['Gym 0 → 1 (cost 100)']);
        expect(root().textContent).toContain('so it was compared but not built on');
        const built = fought.filter((params) => params.seed < CHECK_SEEDS && params.playerDTOs[0].houseRooms[room]);
        expect(built).toEqual([]);
        press('load');
        expect(combatSimUI._editor.getEditedDTOs().player1.houseRooms[room]).toBe(1);
    });

    test.each([
        ['another fight', () => chooseZone('beta'), 'the Analyze above was for another fight.'],
        [
            'another build',
            () => (combatSimUI._editor.getEditedDTOs().player1.food[0] = null),
            'the Analyze above was for another build.',
        ],
        ['newer prices', () => (io.fetchedAt += 3600e3), 'prices changed since the Analyze above.'],
        [
            'a stopped run',
            () => (combatSimUI._upgradeResultsData.stopped = { completed: 1 }),
            'the Analyze above was stopped',
        ],
        [
            'a remembered run',
            () => delete combatSimUI._upgradeResultsData._pricedUnder,
            'is not a run of this fight made since the page loaded.',
        ],
    ])('rows of %s are never mixed in', async (_what, change, said) => {
        await ready();
        change();
        const planned = vi.spyOn(combatSimUI, '_bestBuildPlan');
        await search();
        expect(line('plan')).toContain(said);
        expect(planned).not.toHaveBeenCalled();
    });
});

describe('what changes', () => {
    test('a two-handed swap, books, a trigger, an emptied slot and an ability moved', () => {
        const abilityOf = (name, level = 5, triggers = null) => ({ hrid: `/abilities/${name}`, level, triggers });
        const from = {
            equipment: { [slot('main_hand')]: { hrid: item('mace'), enhancementLevel: 3 }, [slot('ring')]: null },
            abilities: [null, abilityOf('thump', 5, missing('hp', 10)), null],
            food: [{ hrid: item('donut'), triggers: missing('hp', 100) }, null],
            drinks: [{ hrid: item('power_coffee'), triggers: null }],
        };
        const to = {
            equipment: { [slot('main_hand')]: null, [slot('ring')]: { hrid: item('ring_b') } },
            abilities: [null, abilityOf('bonk', 9), abilityOf('thump')],
            food: [{ hrid: item('donut'), triggers: missing('hp', 160) }, null],
            drinks: [null],
        };
        const bought = [
            { hrid: item('ring_b'), level: 0, count: 1, coins: 1500 },
            { hrid: '/abilities/bonk', level: 9, count: 1, coins: 2_000_000 },
        ];
        expect(buildChanges(from, to, bought).map((change) => change.text)).toEqual([
            'Main Hand: take off Mace +3',
            'Ring: nothing worn → Ring B (buy for 1.5K)',
            'Ability 1: Thump → Bonk (books for 2.0M)',
            'Ability 2: empty → Thump, activate when: always (no conditions) (was: My Missing Hp >= 10)',
            'Food 1: Donut, activate when: My Missing Hp >= 160 (was: My Missing Hp >= 100)',
            'Coffee 1: Power Coffee → empty',
        ]);
        expect(buildChanges(from, structuredClone(from))).toEqual([]);
    });

    test('one item for two slots, one copy owned: one is bought', () => {
        const ring = { hrid: item('ring_b'), enhancementLevel: 2 };
        const to = { equipment: { [slot('ring')]: ring, [slot('trinket')]: { ...ring } } };
        const bought = [{ hrid: item('ring_b'), level: 2, count: 1, coins: 3000 }];
        expect(buildChanges({ equipment: {} }, to, bought).map((change) => change.text)).toEqual([
            'Ring: nothing worn → Ring B +2 (buy for 3.0K)',
            'Trinket: nothing worn → Ring B +2 (you have it)',
        ]);
        expect(
            buildChanges({ equipment: {} }, to, [{ ...bought[0], count: 2, coins: 6000 }]).map((c) => c.text)
        ).toEqual([
            'Ring: nothing worn → Ring B +2 (buy for 3.0K)',
            'Trinket: nothing worn → Ring B +2 (buy for 3.0K)',
        ]);
    });

    test('one slot is one slot', () => {
        expect(answerLines(keptRecord()).find((each) => each.role === 'heading').text).toBe('What changes (1 slot)');
    });
});

describe('a condition to set, whole', () => {
    const change = (from, to) =>
        buildChanges({ equipment: {}, ...from }, { equipment: {}, ...to }).map((each) => each.text);
    const donut = (triggers) => ({ food: [{ hrid: item('donut'), triggers }] });
    const mana = (value) => missing('mp', value);

    test('a condition that changes and not its number is said, and so is one that joins', () => {
        expect(change(donut(missing('hp', 300)), donut(mana(300)))).toEqual([
            'Food 1: Donut, activate when: My Missing Mp >= 300 (was: My Missing Hp >= 300)',
        ]);
        expect(change(donut(missing('hp', 300)), donut([...missing('hp', 300), ...mana(5)]))).toEqual([
            'Food 1: Donut, activate when: My Missing Hp >= 300 AND My Missing Mp >= 5 (was: My Missing Hp >= 300)',
        ]);
    });

    test('only when it changes: the game’s own written out is the same condition', () => {
        expect(change(donut(null), donut(missing('hp', 100)))).toEqual([]);
        expect(change({ food: [null] }, donut(missing('hp', 100)))).toEqual(['Food 1: empty → Donut']);
    });

    test('back to the game’s own, and an item the player set otherwise in the game', () => {
        expect(change(donut(missing('hp', 350)), donut(null))).toEqual([
            'Food 1: Donut, activate when: My Missing Hp >= 100 (was: My Missing Hp >= 350)',
        ]);
        become();
        dataManager.characterData.consumableCombatTriggersMap = { [item('donut')]: missing('hp', 896) };
        expect(change({ food: [null] }, donut(null))).toEqual([
            'Food 1: empty → Donut, activate when: My Missing Hp >= 100 (was: My Missing Hp >= 896)',
        ]);
    });
});

describe('a build that is not the one worn', () => {
    const boss = { id: 3, name: 'Boss', actionTypeHrid: COMBAT };
    const applyBoss = (over) =>
        combatSimUI._editor.applyLoadoutByName({
            ...boss,
            equipment: [
                { itemHrid: item('mace'), itemLocationHrid: place('main_hand'), enhancementLevel: 3 },
                { itemHrid: item('ring_a'), itemLocationHrid: place('ring'), enhancementLevel: 0 },
            ],
            abilities: [],
            food: [],
            drinks: [],
            ...over,
        });

    test('Load, then Search again: the good answer stays, and it is said why', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        press('load');
        await search();
        expect(message()).toBe(
            'Searched on from the build below, for EXP/hr: nothing clearly better was found, so it stays. To measure it against your own build again, press Reset to Me on Configure, then Search.'
        );
        expect(line('verdict')).toMatch(/^Better than what you have now/);
        expect(line('worn')).toContain('Worn now: 10.0K');
        expect(lines('change')).toEqual(['Hands: nothing worn → Gloves (you have it)']);
        await waitFor(() =>
            expect(io.store.get(`${BEST_BUILD_KEY}_7`).fights[`${zone('alpha')}|0`].shown).toBe('search')
        );
        // Something better than it does take its place
        dataManager.characterItems = [...dataManager.characterItems, row('ring_b')];
        world.xp = { gloves: 4000, ring_b: 3000 };
        await search();
        expect(line('verdict')).toMatch(/^Better than the build on Configure: /);
        expect(line('worn')).toContain('Set on Configure: 14.0K');
    });

    test('the build found, once really worn, is what the player has', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        press('load');
        const editor = combatSimUI._editor;
        editor._originalDTOs.player1 = structuredClone(editor.getEditedDTOs().player1);
        await search();
        expect(line('verdict')).toBe('Keep what you have: nothing clearly better was found.');
        expect(line('worn')).toContain('Worn now: 14.0K');
        expect(message()).toBeNull();
    });

    test('a loadout as picked is named, one edited since is what is set on Configure, and neither is worn', async () => {
        become({ bag: [row('gloves')] });
        await openPanel();
        setBudget('', 'xp');
        expect(applyBoss()).toBe(true);
        await search();
        expect(line('worn')).toMatch(/^Loadout Boss: /);
        expect(line('verdict')).toBe('Nothing clearly better than loadout Boss was found.');
        combatSimUI._editor.getEditedDTOs().player1.food[1] = { hrid: item('cake'), triggers: null };
        await search();
        expect(line('worn')).toMatch(/^Set on Configure: /);
        expect(line('verdict')).toBe('Nothing clearly better than the build on Configure was found.');
    });

    test('dies more than a build that is not worn', () => {
        const record = keptRecord({ notWorn: true, baseName: 'loadout Boss', diesMore: true });
        record.figures.search = { ...record.figures.search, deaths: 0.8 };
        expect(answerLines(record).find((each) => each.role === 'deaths').text).toBe(
            'Dies more: 0.8 deaths an hour, against 0.1 for loadout Boss.'
        );
    });

    test.each([
        ['a house room', (dto) => (dto.houseRooms['/house_rooms/gym'] = 2), 'Gym level 2'],
        ['a shrine', (dto) => (dto.guildShrineLevels = { '/guild_buffs/force': 3 }), 'Force shrine level 3'],
        [
            'a talisman',
            (dto) =>
                (dto.talismans = [{ slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/made_up', grade: 4 }] }]),
            'the talisman in slot 1',
        ],
    ])('%s set above the player’s own is refused', async (_what, edit, named) => {
        become();
        dataManager.characterHouseRooms = new Map([['/house_rooms/gym', { level: 1 }]]);
        await openPanel();
        setBudget('', 'xp');
        const dto = combatSimUI._editor.getEditedDTOs().player1;
        edit(dto);
        press('search');
        expect(message()).toBe(
            `The build on Configure has things you do not have: ${named}. Press Reset to Me there first.`
        );
        expect(fought).toEqual([]);
        dataManager.characterHouseRooms = new Map();
    });

    test('the player’s own talismans, house rooms and shrines, as the game sends them, are searched with', async () => {
        CLIENT.guildBuffDetailMap = { '/guild_buffs/force': { name: 'Force' } };
        const realRooms = dataManager.characterHouseRooms;
        const realBuffs = dataManager.characterGuildBuffMap;
        try {
            become({ bag: [row('gloves')] });
            dataManager.characterHouseRooms = new Map([
                ['/house_rooms/gym', { houseRoomHrid: '/house_rooms/gym', level: 2 }],
            ]);
            dataManager.characterGuildBuffMap = { '/guild_buffs/force': { level: 3 } };
            const talisman = (id, slotIndex, grade) => ({
                id,
                characterID: 7,
                talismanTypeHrid: '/talisman_types/combat',
                modifiers: [{ hrid: '/talisman_modifiers/made_up', grade }],
                slotIndex,
            });
            dataManager.characterData.characterTalismans = [talisman(1, 1, 2), talisman(2, 2, 4), talisman(3, 0, 5)];
            world.xp = { gloves: 4000 };
            await openPanel();
            setBudget('', 'xp');
            const dto = combatSimUI._editor.getEditedDTOs().player1;
            expect(dto.talismans).toHaveLength(2);
            expect(dto.houseRooms['/house_rooms/gym']).toBe(2);
            expect(dto.guildShrineLevels).toEqual({ '/guild_buffs/force': 3 });
            await search();
            expect(line('verdict')).toMatch(/^Better than what you have now/);
        } finally {
            delete CLIENT.guildBuffDetailMap;
            dataManager.characterHouseRooms = realRooms;
            dataManager.characterGuildBuffMap = realBuffs;
        }
    });

    test('talismans the player owns are theirs, each once and up to its own grades', () => {
        become();
        const line = (name, grade) => ({ hrid: `/talisman_modifiers/${name}`, grade });
        dataManager.characterData.characterTalismans = [
            { id: 1, slotIndex: 0, modifiers: [line('a', 3), line('b', 2)] },
            { id: 2, slotIndex: 2, modifiers: [line('a', 5)] },
        ];
        const base = (...talismans) => ({
            talismans: talismans.map((modifiers, i) => ({ slotIndex: i + 1, modifiers })),
        });
        expect(notYours(base([line('a', 3)], [line('a', 5)]))).toEqual([]);
        expect(notYours(base([line('a', 5)], [line('a', 5)]))).toHaveLength(2);
        expect(notYours(base([line('b', 3)], []))).toEqual(['the talisman in slot 1']);
    });
});

describe('prices and what else an answer rests on', () => {
    beforeEach(async () => {
        resetCustomPriceOverridesCache();
        await getCustomPriceOverridesAsync();
    });
    afterEach(() => resetCustomPriceOverridesCache());

    test('a price set after Analyze is used: its rows and prices are not', async () => {
        list('big_mace', 3, 300);
        world.xp = { 'big_mace+3': 5000 };
        become({ drinks: ['power_coffee'] });
        await openPanel();
        await analyze();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await setCustomPriceOverride(item('power_coffee'), 0, 90, null);
        await search();
        expect(line('plan')).toContain('prices changed since the Analyze above.');
        // 10 donuts at 10 and 10 coffees at 90
        expect(line('worn')).toContain('food and coffee 1.0K/h');
    });

    test('a price set after the search, or while it ran, makes the answer out of date', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        const hold = holdSimulations();
        press('search');
        await waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        await setCustomPriceOverride(item('cake'), 0, 90, null);
        hold.release();
        await finished();
        expect(line('stale')).toBe('Prices you set yourself changed since this search. Search again.');
        await search();
        expect(line('stale')).toBeNull();
    });

    test.each([
        ['patient tick', () => (io.settings.profitCalc_patientTickBuy = true), 'patient tick changed'],
        [
            'community buff',
            () => vi.spyOn(dataManager, 'getCommunityBuffLevel').mockReturnValue(5),
            'Community buffs changed since this search.',
        ],
    ])('a changed %s makes it out of date', async (_what, change, said) => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        change();
        section().onShow();
        expect(lines('stale').join()).toContain(said);
    });

    test('a price that moves the same day: past 5% of a figure shown, or no longer listed', async () => {
        list('ring_b', 0, 300);
        world.xp = { ring_b: 3000 };
        await openPanel();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        const now = () => {
            section().onShow();
            return line('stale');
        };
        list('ring_b', 0, 310);
        io.prices[`${item('hide')}|0`] = { ask: 1100, bid: 1000 };
        expect(now()).toBeNull();
        list('ring_b', 0, 900);
        expect(now()).toBe('Prices moved since this search: what to buy now costs 900, not 300. Search again.');
        delete io.prices[`${item('ring_b')}|0`];
        expect(now()).toBe('There is no market price for Ring B now. Search again.');
        list('ring_b', 0, 300);
        io.prices[`${item('donut')}|0`] = { ask: 12, bid: 11 };
        expect(now()).toContain('food and coffee an hour would change by more than 5%');
    });

    test('what drops is worth counts for profit', async () => {
        become({ bag: [row('gloves')] });
        world.hides = { gloves: 500 };
        await openPanel();
        setBudget('', 'profit');
        await search();
        expect(line('stale')).toBeNull();
        io.prices[`${item('hide')}|0`] = { ask: 80, bid: 70 };
        section().onShow();
        expect(line('stale')).toContain('profit or food and coffee an hour would change by more than 5%');
    });

    test('an answer for another objective, budget or mode than is picked now says so', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        expect(line('stale')).toBeNull();
        setBudget('1M', 'profit');
        section().onShow();
        expect(line('stale')).toBe(
            'This answer is for EXP/hr, up to 500. You now have Profit/hr, up to 1.0M picked: press Search for that.'
        );
        setBudget('500', 'xp');
        pick('mode', 'owned');
        expect(line('stale')).toContain('You now have EXP/hr, what I own picked');
        pick('mode', 'budget');
        expect(line('stale')).toBeNull();
    });

    test('a new combat task is not a change of the build', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        combatSimUI._editor.getEditedDTOs().player1.taskMonsterHrids = ['/monsters/rat'];
        section().onShow();
        expect(line('stale')).toBeNull();
        press('load');
        expect(footer()).toContain('Loaded on the Configure tab.');
        expect(combatSimUI._editor.getEditedDTOs().player1.taskMonsterHrids).toEqual(['/monsters/rat']);
    });

    test('a plan that sells the old piece says what it costs to buy, and what comes back beside it', async () => {
        list('big_mace', 3, 300);
        list('mace', 3, 1000);
        world.xp = { 'big_mace+3': 5000, gloves: 2000 };
        await openPanel();
        await analyze();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        // Sold at the ask of 1,000, as this pricing mode has it, less the 4% tax
        const money = 'cost 300 (about 960 back if you sell what comes off)';
        expect(line('plan')).toContain(`deaths/h · ${money} · `);
        dataManager.characterItems = [...dataManager.characterItems, row('gloves')];
        await search();
        expect(line('best')).toContain(`deaths/h · ${money} · `);
        expect(line('plan')).toContain(`deaths/h · ${money} · `);
        // What another loadout still wears is not for sale
        io.loadouts = [
            {
                id: 9,
                name: 'Boss',
                actionTypeHrid: COMBAT,
                equipment: [{ itemHrid: item('mace'), enhancementLevel: 3 }],
            },
        ];
        await search();
        expect(line('best')).toContain('deaths/h · cost 300 · ');
    });
});

describe('books, the resale, and pieces bought since', () => {
    beforeEach(async () => {
        resetCustomPriceOverridesCache();
        await getCustomPriceOverridesAsync();
    });
    afterEach(() => resetCustomPriceOverridesCache());
    const other = (name, actionTypeHrid, ...pieces) => ({
        id: name,
        name,
        actionTypeHrid,
        equipment: pieces.map(([piece, enhancementLevel]) => ({ itemHrid: item(piece), enhancementLevel })),
    });
    /** Big Mace +3 for 300, and Mace +3 off */
    const swapMace = async (over) => {
        list('big_mace', 3, 300);
        world.xp = { 'big_mace+3': 5000 };
        become(over);
        await openPanel();
        setBudget('500', 'xp');
        pick('mode', 'budget');
        await search();
        return line('best');
    };

    test('books are bought at the ask, at the player’s own price first, and at nothing else', async () => {
        become();
        const price = () => booksPrice('/abilities/war_cry', 1, CLIENT);
        const book = `${item('war_cry')}|0`;
        io.prices[book] = { ask: 900, bid: 10 };
        expect(price()).toBe(900);
        await setCustomPriceOverride(item('war_cry'), 0, 5000, null);
        expect(price()).toBe(5000);
        await setCustomPriceOverride(item('war_cry'), 0, null, null);
        io.prices[book] = { ask: null, bid: 400 };
        expect(price()).toBeNull();
        // More than one book, and one already in the bag
        io.prices[book] = { ask: 900, bid: 10 };
        const many = booksPrice('/abilities/war_cry', 5, CLIENT);
        expect(many).toBeGreaterThan(900);
        expect(many % 900).toBe(0);
        dataManager.characterItems = [...dataManager.characterItems, row('war_cry')];
        expect(booksPrice('/abilities/war_cry', 5, CLIENT)).toBe(many - 900);
        expect(price()).toBe(0);
    });

    test.each([
        ['a skilling loadout', '/action_types/milking'],
        ['an All Skills loadout', ''],
    ])('what %s wears is not for sale, and is not named as combat gear', async (_what, type) => {
        list('mace', 3, 1000);
        io.loadouts = [other('Skilling', type, ['mace', 3])];
        expect(await swapMace()).toContain('deaths/h · cost 300 · ');
        // A second copy is free to go
        expect(await swapMace({ bag: [row('mace', 3)] })).toContain('cost 300 (about 960 back');
        expect(root().textContent).not.toContain('also worn by');
    });

    test('old gear with no price is said: "at least", or no sale price at all', async () => {
        expect(await swapMace()).toContain('cost 300 (what comes off has no sale price) · ');
        // The ring goes too, and has a price
        list('ring_a', 0, 100);
        list('ring_b', 0, 100);
        world.xp = { 'big_mace+3': 5000, ring_b: 3000 };
        await search();
        expect(line('best')).toContain('cost 400 (at least 96 back if you sell what comes off) · ');
    });

    test('buying the last listed copy does not make the answer out of date', async () => {
        await swapMace();
        delete io.prices[`${item('big_mace')}|3`];
        section().onShow();
        expect(line('stale')).toContain('There is no market price for Big Mace +3 now');
        dataManager.characterItems = [...dataManager.characterItems, row('big_mace', 3)];
        section().onShow();
        expect(line('stale')).toBeNull();
    });

    test('some of the books bought since are no move of the price; the price of a book is', async () => {
        list('bonk', 0, 900);
        world.xp = { bonk: 5000 };
        become({ abilities: { thump: 20 } });
        await openPanel();
        setBudget('1M', 'xp');
        pick('mode', 'budget');
        await search();
        expect(lines('change').join()).toMatch(/Bonk \(books for /);
        dataManager.characterItems = [...dataManager.characterItems, row('bonk', 0, 100)];
        section().onShow();
        expect(line('stale')).toBeNull();
        list('bonk', 0, 2000);
        section().onShow();
        expect(line('stale')).toContain('Prices moved since this search: what to buy now costs');
    });

    test('a plan that costs more than the budget says so first', () => {
        const over = (plan) =>
            answerLines(
                keptRecord({
                    mode: 'budget',
                    budget: 500,
                    ending: 'plan',
                    shown: 'plan',
                    plan: { cost: 900, sale: 480, saleAtLeast: false, priced: true, picks: [], note: '', ...plan },
                })
            ).find((each) => each.role === 'verdict').text;
        expect(over()).toBe(
            "Today's plan costs 900 to buy, over your budget of 500 unless you sell what comes off first. It is the best found: the search found nothing clearly better."
        );
        expect(over({ sale: 0 })).toMatch(/^Today's plan costs 900 to buy, over your budget of 500\. It is/);
        expect(over({ cost: 500 })).toMatch(/^Today's plan is the best found/);
    });

    test('a build put on in the game after Load, with no Reset to Me, is what the player wears', async () => {
        become({ bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await openPanel();
        setBudget('', 'xp');
        await search();
        press('load');
        const worn = [
            ...dataManager.characterItems.filter((held) => held.itemHrid !== item('gloves')),
            row('gloves', 0, 1, 'hands'),
        ];
        dataManager.characterItems = worn;
        dataManager.characterEquipment = new Map(
            worn
                .filter((held) => !held.itemLocationHrid.endsWith('/inventory'))
                .map((held) => [held.itemLocationHrid, held])
        );
        await search();
        expect(message()).toBeNull();
        expect(line('verdict')).toBe('Keep what you have: nothing clearly better was found.');
        expect(line('worn')).toContain('Worn now: 14.0K');
    });
});

describe('a kept answer with a damaged part', () => {
    test.each([
        ['triggers that are text', (record) => (record.build.food = [{ hrid: item('donut'), triggers: 'x' }])],
        [
            'triggers that are no list',
            (record) => (record.base.abilities = [{ hrid: '/abilities/thump', level: 1, triggers: {} }]),
        ],
        [
            'a trigger that is no row',
            (record) => (record.build.drinks = [{ hrid: item('power_coffee'), triggers: [null] }]),
        ],
        ['abilities that are no list', (record) => (record.build.abilities = {})],
        ['food that is no list', (record) => (record.build.food = {})],
        ['a level that is text', (record) => (record.build.equipment[slot('hands')].enhancementLevel = 'a')],
        ['a time to come', (record) => (record.at = 9e15)],
        ['hourly figures that are no list', (record) => (record.hourly = [{ used: 'x', drops: [] }])],
    ])('%s is ignored, and the section still draws', async (_what, damage) => {
        const record = keptRecord();
        expect(isKeptAnswer(record, CLIENT)).toBe(true);
        damage(record);
        expect(isKeptAnswer(record, CLIENT)).toBe(false);
        io.store.set(`${BEST_BUILD_KEY}_7`, { v: 2, fights: { [`${zone('alpha')}|0`]: record } });
        await openPanel();
        await new Promise((resolve) => setTimeout(resolve, 20));
        section().onShow();
        expect(line('verdict')).toBeNull();
        expect(q('[data-basis]').textContent).toContain('Searches your whole build');
    });
});

describe('talismans', () => {
    const modifier = (name, grade) => ({ hrid: `/talisman_modifiers/${name}`, grade });
    const A = modifier('ability_damage', 3);
    const B = modifier('critical_damage', 4);
    const talisman = (id, slotIndex, ...modifiers) => ({
        id,
        slotIndex,
        talismanTypeHrid: '/talisman_types/combat',
        modifiers,
    });
    const own = (...talismans) => (dataManager.characterData.characterTalismans = talismans);
    const CHANGE = 'Talisman slot 1: Ability Damage G3 → Critical Damage G4 (you have it, also worn by Boss)';
    const OLD_NOTE = 'Your belt, talismans, house rooms and shrines are taken as they are.';

    beforeEach(() => {
        CLIENT.talismanModifierDetailMap = {
            ...COMBAT_MODIFIER_DETAILS,
            '/talisman_modifiers/abundance': { name: 'Abundance', talismanTypeHrid: '/talisman_types/skilling' },
        };
        become({ worn: { belt: ['belt', 0] } });
        own(talisman(1, 1, A), talisman(2, 0, B));
        io.loadouts = [{ id: 9, name: 'Boss', actionTypeHrid: COMBAT, equipment: [], talismanIdMap: { 1: 2 } }];
        world.xp = { 'critical_damage@4': 3000 };
    });
    afterEach(() => delete CLIENT.talismanModifierDetailMap);

    const searched = async () => {
        await openPanel();
        setBudget('', 'xp');
        await search();
    };

    test('a better owned talisman is said, copied, loaded and simulated as found', async () => {
        await searched();
        expect(line('verdict')).toMatch(/^Better than what you have now/);
        expect(lines('change')).toEqual([CHANGE]);
        expect(lines('note')).toEqual([
            'Tried: belts you have, and the talismans you have. No talisman is rerolled or bought.',
            'Your house rooms and shrines are taken as they are.',
        ]);
        const writeText = vi.fn(async () => {});
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        press('copy');
        await waitFor(() => expect(writeText).toHaveBeenCalled());
        expect(writeText.mock.calls[0][0]).toContain(`- ${CHANGE}`);
        vi.unstubAllGlobals();

        press('load');
        const found = [{ slotIndex: 1, modifiers: [B] }];
        expect(combatSimUI._editor.getEditedDTOs().player1.talismans).toEqual(found);
        fought.length = 0;
        document.querySelector('#mwi-csim-run').click();
        await waitFor(() => expect(fought.length).toBeGreaterThan(0));
        await waitFor(() => expect(combatSimUI._isBusy()).toBe(false));
        expect(fought[0].playerDTOs[0].talismans).toEqual(found);
        expect(fought[0].gameData.talismansEnabled).toBe(true);
    });

    test('progress covers the talisman step, and Stop during it keeps the answer checked before', async () => {
        const run = io.simulate;
        const held = [];
        const progress = [];
        let holding = true;
        io.simulate = async (params, onProgress, options) => {
            progress.push(q('[data-progress]').textContent);
            const moved = params.playerDTOs[0].talismans?.[0]?.modifiers[0].hrid === B.hrid;
            if (holding && moved) await new Promise((resolve) => held.push(resolve));
            return run(params, onProgress, options);
        };
        await openPanel();
        setBudget('', 'xp');
        press('search');
        await waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 20_000 });
        // With the 400 h that check what they find
        expect(progress.some((text) => /of up to 6,000 h simulated, then up to 1,300 h on talismans/.test(text))).toBe(
            true
        );
        expect(progress.some((text) => /^Trying talismans and belts: [\d,]+ of up to 1,300 h/.test(text))).toBe(true);
        press('stop');
        holding = false;
        held.forEach((resolve) => resolve());
        await finished();
        expect(line('verdict')).not.toBeNull();
        expect(lines('change')).toEqual([]);
        expect(lines('note')).toEqual([
            'Stopped before your talismans and belts were tried. The answer above was already checked.',
            OLD_NOTE,
        ]);
    });

    test('the card says how many changes were left out, and an answer without the count still reads', async () => {
        await searched();
        await waitFor(() => expect(io.store.get(`${BEST_BUILD_KEY}_7`)?.v).toBe(3));
        const record = io.store.get(`${BEST_BUILD_KEY}_7`).fights[`${zone('alpha')}|0`];
        expect(record.leftOut).toBe(0);
        const { leftOut: _leftOut, extrasStopped: _stopped, ...older } = record;
        expect(isKeptAnswer(older, CLIENT)).toBe(true);
        expect(answerLines({ ...record, leftOut: 12 }).map(({ text }) => text)).toContain(
            '12 talisman and belt changes were left out: there was no time.'
        );
    });

    test('a kept answer says when the talisman it uses is gone, and is kept where version 2 will not read it', async () => {
        await searched();
        await waitFor(() => expect(io.store.get(`${BEST_BUILD_KEY}_7`)?.v).toBe(3));
        const record = io.store.get(`${BEST_BUILD_KEY}_7`).fights[`${zone('alpha')}|0`];
        expect(isKeptAnswer(record, CLIENT)).toBe(true);
        own(talisman(1, 1, A), talisman(2, 0, modifier('critical_damage', 2)));
        section().onShow();
        expect(lines('stale')).toContain('You no longer have Talisman (Critical Damage G4). Search again.');
        record.build.talismans = [{ slotIndex: 'one', modifiers: [] }];
        expect(isKeptAnswer(record, CLIENT)).toBe(false);
        record.build.talismans = [{ slotIndex: 1, modifiers: [{ hrid: 5, grade: 1 }] }];
        expect(isKeptAnswer(record, CLIENT)).toBe(false);
    });

    test('an answer kept as version 2 still opens, with its own note', async () => {
        const record = keptRecord();
        expect(record.talismansSearched).toBeUndefined();
        io.store.set(`${BEST_BUILD_KEY}_7`, { v: 2, fights: { [`${zone('alpha')}|0`]: record } });
        await openPanel();
        await waitFor(() => expect(line('verdict')).not.toBeNull());
        expect(lines('note')).toContain(OLD_NOTE);
    });

    test('a talisman put on in the game since the editor opened is what is worn', async () => {
        await searched();
        press('load');
        own(talisman(1, 0, A), talisman(2, 1, B));
        await search();
        expect(line('worn')).toMatch(/^Worn now: 13\.0K/);
    });

    test.each([
        ['held', 'owned', [row('high_belt')]],
        ['listed', 'budget', []],
    ])('a %s belt over the total level is not recommended', async (_how, mode, bag) => {
        become({ worn: { belt: ['belt', 0] }, bag });
        own(talisman(1, 1, A), talisman(2, 0, B));
        list('high_belt', 0, 500);
        world.xp = { high_belt: 5000, 'critical_damage@4': 3000 };
        await openPanel();
        setBudget(mode === 'budget' ? '1M' : '', 'xp');
        pick('mode', mode);
        await search();
        expect(lines('change')).toHaveLength(1);
        expect(lines('change')[0]).toMatch(/^Talisman slot 1: /);
    });

    test('an Analyze row with a belt over the total level does not reach today’s plan', async () => {
        become({ worn: { belt: ['belt', 0] } });
        await openPanel();
        list('wide_belt', 0, 500);
        list('high_belt', 0, 500);
        setBudget('1M', 'xp');
        pick('mode', 'budget');
        await analyze();
        const rows = combatSimUI._upgradeResultsData.results;
        const beltRow = (name) => ({
            ...rows[0],
            cost: 500,
            candidate: { type: 'tier', slot: slot('belt'), upgradeHrid: item(name), upgradeLevel: 0 },
        });
        rows.push(beltRow('wide_belt'), beltRow('high_belt'));
        const plan = vi.spyOn(combatSimUI, '_bestBuildPlan');
        await search();
        const offered = plan.mock.calls[0][0].map((each) => each.candidate.upgradeHrid);
        expect(offered).toContain(item('wide_belt'));
        expect(offered).not.toContain(item('high_belt'));
    });

    test('a talisman worn in one slot is not offered again in another', async () => {
        const low = modifier('armor', 2);
        become({ worn: { belt: ['wide_belt', 0] } });
        own(talisman(1, 2, low), talisman(2, 0, modifier('armor', 4), modifier('attack_speed', 3)));
        io.loadouts = [];
        world.xp = { 'armor@2': 3000 };
        await searched();
        expect(lines('change')).toEqual([]);
        const record = {
            mode: 'owned',
            bought: [],
            base: structuredClone(combatSimUI._editor.getEditedDTOs().player1),
        };
        record.build = structuredClone(record.base);
        record.build.talismans.unshift({ slotIndex: 1, modifiers: [low] });
        expect(noLongerHeld(record)).toEqual(['Talisman (Armor G2)']);
    });

    test('a worn skilling talisman that is swapped out is named as one', async () => {
        own(talisman(1, 1, modifier('abundance', 2)), talisman(2, 0, B));
        dataManager.characterData.characterTalismans[0].talismanTypeHrid = '/talisman_types/skilling';
        await searched();
        expect(lines('change')).toEqual([
            'Talisman slot 1: Abundance G2 (skilling) → Critical Damage G4 (you have it, also worn by Boss)',
        ]);
    });

    test('the store is version 3 only while a kept answer changes a talisman', async () => {
        const version = () => io.store.get(`${BEST_BUILD_KEY}_7`).v;
        const kept = () => Object.keys(io.store.get(`${BEST_BUILD_KEY}_7`).fights).length;
        const searchIn = async (name, xp) => {
            world.xp = xp;
            chooseZone(name);
            fought.length = 0;
            await search();
            await new Promise((resolve) => setTimeout(resolve, 0));
        };
        await openPanel();
        setBudget('', 'xp');
        await searchIn('alpha', {});
        expect(version()).toBe(2);
        await searchIn('beta', { 'critical_damage@4': 3000 });
        expect(version()).toBe(3);
        await searchIn('alpha', {});
        expect([version(), kept()]).toEqual([3, 2]);
        await searchIn('beta', {});
        expect([version(), kept()]).toEqual([2, 2]);
    });

    const kept = () => io.store.get(`${BEST_BUILD_KEY}_7`);

    test.each([
        ['Stop', 'Stopped'],
        ['every sim failing', 'Trying talismans and belts failed'],
    ])('a better kept answer stays when %s ends the next talisman step', async (how, said) => {
        await searched();
        await waitFor(() => expect(kept()?.v).toBe(3));
        const before = structuredClone(kept());
        const run = io.simulate;
        const held = [];
        let holding = true;
        io.simulate = async (params, onProgress, options) => {
            const moved = params.playerDTOs[0].talismans?.[0]?.modifiers[0].hrid === B.hrid;
            if (moved && how !== 'Stop') throw new Error('made up');
            if (moved && holding) await new Promise((resolve) => held.push(resolve));
            return run(params, onProgress, options);
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        press('search');
        if (how === 'Stop') {
            await waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 20_000 });
            press('stop');
            holding = false;
            held.forEach((resolve) => resolve());
        }
        await finished();
        expect(message()).toBe(
            `${said}. The answer from your earlier search, which tried them, is better, so it stays.`
        );
        expect(lines('change')).toEqual([CHANGE]);
        expect(kept()).toEqual(before);
    });

    test('searching on from the loaded answer says when Stop cut the talismans short', async () => {
        await searched();
        press('load');
        const run = io.simulate;
        const held = [];
        let holding = true;
        io.simulate = async (params, onProgress, options) => {
            // Seeds from two million are the talisman step's
            if (holding && params.seed >= 2_000_000) await new Promise((resolve) => held.push(resolve));
            return run(params, onProgress, options);
        };
        press('search');
        await waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 20_000 });
        press('stop');
        holding = false;
        held.forEach((resolve) => resolve());
        await finished();
        expect(message()).toBe(
            'Searched on from the build below, for EXP/hr: nothing clearly better was found, so it stays. You stopped it before your talismans and belts were all tried. To measure it against your own build again, press Reset to Me on Configure, then Search.'
        );
        expect(lines('change')).toEqual([CHANGE]);
    });

    test('talismans whose every sim fails are said not to have been tried', async () => {
        const run = io.simulate;
        io.simulate = async (params, onProgress, options) => {
            if (params.playerDTOs[0].talismans?.[0]?.modifiers[0].hrid === B.hrid) throw new Error('made up');
            return run(params, onProgress, options);
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await searched();
        expect(lines('note')).toEqual([
            'Your talismans and belts were not tried: none of the changes could be simulated.',
            OLD_NOTE,
        ]);
    });

    test('a talisman row of the Analyze above is no start for the search before the talismans', async () => {
        await openPanel();
        setBudget('', 'xp');
        await analyze(['talisman']);
        expect(combatSimUI._upgradeResultsData.results.some((r) => r.candidate?.type?.startsWith('talisman'))).toBe(
            true
        );
        fought.length = 0;
        await search();
        const own = (params) => params.playerDTOs[0].talismans?.[0]?.modifiers[0].hrid === A.hrid;
        // The seeds under a million are the search before the talismans
        expect(fought.filter((params) => params.seed < CHECK_SEEDS).every(own)).toBe(true);
        expect(lines('change')).toEqual([CHANGE]);
    });

    test('an answer that changes only the belt is kept where version 2 will not read it', async () => {
        become({ worn: { belt: ['belt', 0] }, bag: [row('wide_belt')] });
        own(talisman(1, 1, A));
        world.xp = { wide_belt: 3000 };
        await searched();
        expect(lines('change').length).toBe(1);
        await waitFor(() => expect(kept()?.v).toBe(3));
    });

    test('where talismans were tried the card does not say there was nothing to try', async () => {
        await searched();
        await waitFor(() => expect(kept()?.v).toBe(3));
        const record = kept().fights[`${zone('alpha')}|0`];
        const verdict = (talismansSearched) =>
            answerLines({ ...record, ending: 'no-moves', shown: 'worn', talismansSearched }).find(
                (each) => each.role === 'verdict'
            ).text;
        expect(verdict(false)).toContain('Nothing to try');
        expect(verdict(true)).not.toContain('Nothing to try');
    });

    test('a character with no talismans searches as before and is told the same', async () => {
        own();
        become({ worn: { belt: ['belt', 0] }, bag: [row('gloves')] });
        world.xp = { gloves: 4000 };
        await searched();
        expect(lines('note')).toContain(OLD_NOTE);
    });
});
