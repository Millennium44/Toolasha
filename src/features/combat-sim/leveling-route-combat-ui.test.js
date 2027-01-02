/** @vitest-environment happy-dom */

/**
 * The Combat Sim's Route tab, through its real buttons: the real engine on the made-up zones of
 * `leveling-route-combat.test.js`, with a stand-in for the simulator and for the reading of the character.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({
    prices: {},
    market: {},
    store: new Map(),
    state: null,
    simulate: null,
    refusal: null,
    client: null,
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
        getJSON: async (key, _store, fallback) => io.store.get(key) ?? fallback,
        setJSON: async (key, value) => io.store.set(key, value),
        update: async () => ({ written: false }),
        flushAll: async () => {},
        onBeforeTeardown: () => () => {},
        getAllKeys: async () => [],
        getMany: async () => new Map(),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_TEXT_PRIMARY: '#fff',
        getSetting: (id) => id !== 'ironCow_enabled',
        getSettingValue: (_id, value) => value,
        setSetting: () => {},
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (itemHrid, level = 0) => io.prices[`${itemHrid}|${level}`] ?? null,
        get marketData() {
            return io.market;
        },
        isLoaded: () => true,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/account-state.js', async (importOriginal) => ({
    ...(await importOriginal()),
    captureAccountState: () => io.state,
}));
vi.mock('../../utils/liquidity-cap.js', async (importOriginal) => ({
    ...(await importOriginal()),
    capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        whenReady: async () => true,
        onUpdate: () => {},
        offUpdate: () => {},
        getAll: () => [],
        getAllSnapshots: () => [],
    },
}));
vi.mock('./combat-sim-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runSimulation: (...args) => io.simulate(...args),
    getMaxWorkers: () => 2,
    isSimulationInFlight: () => false,
    cancelActiveSimulations: () => {},
}));
vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    buildGameDataPayload: () => io.client ?? CLIENT,
}));

import dataManager from '../../core/data-manager.js';
import { ENHANCEMENT_TABLE } from '../../__fixtures__/wire/enhancement-scaling.js';
import { GAME_DATA } from './engine/seeded-fight.fixture.js';
import { combatLevel } from '../../utils/combat-level.js';
import combatSimUI from './combat-sim-ui.js';
import { combatRoute } from './leveling-route-combat.js';
import { CombatRouteTab, ROUTE_INPUTS_KEY, coinRateText, statusText, verdictText } from './leveling-route-combat-ui.js';

const COMBAT = '/action_types/combat';
const CHARM = '/item_locations/charm';
const FIELD = '/actions/combat/test_field';
const HOUR_NS = 3600e9;
const NAMES = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const item = (name) => `/items/${name}`;
const skill = (name) => `/skills/${name}`;
const zone = (name) => `/actions/combat/${name}`;
const piece = (name, enhancementLevel = 0) => ({ itemHrid: item(name), enhancementLevel });

/** Total XP on reaching each level, 200 the last */
const TABLE = Array.from({ length: 201 }, (_, level) => (level < 2 ? 0 : 1000 * (level - 1) ** 2));

const charm = (name, level, bonus, extra = {}) => ({
    isTradable: true,
    equipmentDetail: {
        type: '/equipment_types/charm',
        levelRequirements: [{ skillHrid: skill(name), level }],
        combatStats: { focusTraining: skill(name), [`${name}Experience`]: bonus, ...extra },
        combatEnhancementBonuses: { [`${name}Experience`]: bonus / 10 },
    },
});
const CHARMS = {
    [item('trainee_attack_charm')]: { ...charm('attack', 1, 0.01), isTradable: false },
    [item('basic_attack_charm')]: charm('attack', 25, 0.02),
    [item('advanced_attack_charm')]: charm('attack', 50, 0.035),
    [item('expert_attack_charm')]: charm('attack', 75, 0.05),
    [item('basic_melee_charm')]: charm('melee', 25, 0.02),
    [item('basic_defense_charm')]: charm('defense', 25, 0.02),
    // Trains nothing a flail trains
    [item('basic_magic_charm')]: charm('magic', 25, 0.02),
    [item('sharp_attack_charm')]: charm('attack', 25, 0.2, { smashDamage: 0.1 }),
};

/**
 * What the zones make at the levels of the fighter: `{xp, deaths, stuck, fails, hides}` an hour, by zone name.
 * `xp` and `hides` are at tier 0, `xp` before the shares and the charm's bonus; each tier up makes a tenth less.
 */
let world = {};
let noise = 0;
let fought = [];

/** The same number for the same words, from -1 to 1 */
function luck(...words) {
    let hash = 2166136261;
    for (const letter of words.join('|')) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
    hash = Math.imul(hash ^ (hash >>> 15), 2246822507);
    return ((hash ^ (hash >>> 13)) >>> 0) / 2 ** 31 - 1;
}

/** The parts of a point that go to each skill for a flail: 30% to melee, 70% by the charm, with the charm's bonus */
function sharesOf({ itemHrid, hrid = itemHrid, enhancementLevel = 0 } = {}) {
    const styleSkills = ['attack', 'melee', 'defense', 'stamina', 'intelligence'];
    const { combatStats = {}, combatEnhancementBonuses = {} } = CLIENT.itemDetailMap[hrid]?.equipmentDetail || {};
    const focus = combatStats.focusTraining?.split('/').pop();
    const spread = styleSkills.includes(focus) ? [focus] : styleSkills;
    const shares = { melee: 0.3 };
    for (const name of spread) shares[name] = (shares[name] || 0) + 0.7 / spread.length;
    for (const name of Object.keys(shares)) {
        const key = `${name}Experience`;
        const bonus = combatEnhancementBonuses[key] || 0;
        shares[name] *= 1 + (combatStats[key] || 0) + bonus * ENHANCEMENT_TABLE[enhancementLevel];
    }
    return shares;
}

const levelsIn = (dto) => Object.fromEntries(NAMES.map((name) => [name, dto[`${name}Level`]]));

async function runSimulation(params) {
    const { zoneHrid, difficultyTier: tier, seed, hours, playerDTOs } = params;
    const name = zoneHrid.split('/').pop();
    const levels = levelsIn(playerDTOs[0]);
    fought.push({ name, tier, seed, hours, levels });
    await Promise.resolve();
    const { xp, deaths = 0, stuck = false, fails = null, hides = 0 } = world[name]({ tier, levels, seed });
    if (fails) throw new Error(fails);
    const points =
        xp * (1 - tier / 10) * hours * (1 + noise * luck(name, tier, seed, JSON.stringify(levels), world.salt));
    const shares = sharesOf(playerDTOs[0].equipment['/equipment_types/charm']);
    return {
        simulatedTime: hours * HOUR_NS,
        experienceGained: {
            // Every skill, those not trained at 0, as the engine gives them
            player1: Object.fromEntries(NAMES.map((each) => [each, points * (shares[each] || 0)])),
        },
        deaths: { player1: deaths * hours, [`/monsters/${name}`]: hides * (1 - tier / 10) * hours },
        encounters: 100 * hours,
        timeChunks: [{ encounters: 100 }, { encounters: stuck ? 0 : 100 }],
        dropRateMultiplier: { player1: 1 },
        rareFindMultiplier: { player1: 1 },
        combatDropQuantity: { player1: 0 },
        debuffOnLevelGap: { player1: 0 },
        numberOfPlayers: 1,
        difficultyTier: tier,
        isDungeon: false,
        zoneName: zoneHrid,
        consumablesUsed: { player1: {} },
        warnings: [],
    };
}

const ZONES = ['alpha', 'beta', 'gamma', 'delta'];
const CLIENT = {
    ...GAME_DATA,
    levelExperienceTable: TABLE,
    abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
    houseRoomDetailMap: {},
    openableLootDropMap: {},
    shopItemDetailMap: {
        '/shop_items/trainee_attack_charm': {
            itemHrid: item('trainee_attack_charm'),
            costs: [{ itemHrid: item('coin'), count: 5000 }],
        },
    },
    actionDetailMap: {
        [FIELD]: { ...GAME_DATA.actionDetailMap[FIELD], hrid: FIELD, type: COMBAT, maxDifficulty: 5 },
        [zone('vault')]: {
            hrid: zone('vault'),
            type: COMBAT,
            maxDifficulty: 2,
            combatZoneInfo: { isDungeon: true },
        },
        '/actions/milking/cow': { hrid: '/actions/milking/cow', type: '/action_types/milking' },
        ...Object.fromEntries(
            ZONES.map((name) => [
                zone(name),
                { hrid: zone(name), type: COMBAT, maxDifficulty: 3, combatZoneInfo: { isDungeon: false } },
            ])
        ),
    },
    combatMonsterDetailMap: {
        ...GAME_DATA.combatMonsterDetailMap,
        ...Object.fromEntries(
            ZONES.map((name) => [
                `/monsters/${name}`,
                {
                    dropTable: [
                        { itemHrid: item(`${name}_hide`), dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 },
                    ],
                    rareDropTable: [],
                },
            ])
        ),
    },
    itemDetailMap: Object.fromEntries(
        Object.entries({
            ...GAME_DATA.itemDetailMap,
            ...CHARMS,
            [item('coin')]: { isTradable: false },
            ...Object.fromEntries(ZONES.map((name) => [item(`${name}_hide`), {}])),
        }).map(([hrid, detail]) => [hrid, { hrid, isTradable: true, ...detail }])
    ),
};

/** A flail fighter, every combat skill at one level but those named */
function account({ level = 60, levels = {}, worn = null, items = [], gameMode = 'standard', ...more } = {}) {
    return {
        v: 1,
        takenAt: 1_000_000,
        characterId: 7,
        gameMode,
        coins: 0,
        items,
        skills: Object.fromEntries(
            NAMES.map((name) => {
                const own = levels[name] ?? level;
                return [skill(name), { level: own, experience: TABLE[own] }];
            })
        ),
        houseRooms: {},
        kits: {
            [COMBAT]: {
                equipment: {
                    '/item_locations/two_hand': piece('mayhem_flail', 7),
                    ...(worn ? { [CHARM]: worn } : {}),
                },
                drinks: [],
                from: 'worn',
            },
        },
        ambient: { communityBuffs: [], personalBuffs: {}, guildBuffs: {}, achievementBuffs: {}, expiring: [] },
        combat: {
            from: 'worn',
            abilities: [{ hrid: '/abilities/fracturing_impact', level: 40, triggers: null }, null, null, null, null],
            food: [null, null, null],
            drinks: [null, null, null],
            talismans: [],
            tokenUpgrades: {},
            shrineLevels: {},
            mooPass: false,
            taskMonsterHrids: [],
            taskMonsterRemaining: {},
        },
        ...more,
    };
}

/** Every tier of a zone the same */
const flat =
    (xp, more = {}) =>
    () => ({ xp, ...more });
const KEY = `${ROUTE_INPUTS_KEY}_7`;
const ALL = [...ZONES, 'test_field'];

let tab;
let host;
let actions;
let switching;
let busyElsewhere;
let confirming;
let gate;
let signals;

const q = (selector) => document.querySelector(`.mwi-csim-route ${selector}`);
const all = (selector) => [...document.querySelectorAll(`.mwi-csim-route ${selector}`)];
const field = (name) => q(`[data-field="${name}"]`);
const text = () => q('[data-answer]').textContent;
const press = (action) => q(`[data-action="${action}"]`).click();
const set = (name, value) => {
    field(name).value = value;
    field(name).dispatchEvent(new Event('change'));
};
const finished = () => vi.waitFor(() => expect(tab.isBusy()).toBe(false), { timeout: 20_000 });
const find = async () => {
    press('find');
    await finished();
};
const fighting = (name, difficultyTier = 0, more = {}) => [
    { actionHrid: zone(name), difficultyTier, ordinal: 1, partyID: 0, ...more },
];

/** Every simulation waits until let go; `hold.release()` lets all go, the ones to come too */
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

function use(state) {
    io.state = state;
}

function mountTab() {
    host = {
        _setStatus: vi.fn(),
        _isBusy: () => busyElsewhere || tab.isBusy(),
        _budgetConfirmRunning: () => confirming,
        _testRulesRefusal: () => io.refusal,
    };
    tab = new CombatRouteTab(host);
    const container = document.createElement('div');
    document.body.appendChild(container);
    tab.mount(container);
    tab.onShow();
}

beforeEach(() => {
    noise = 0;
    fought = [];
    signals = [];
    gate = () => null;
    switching = false;
    busyElsewhere = false;
    confirming = false;
    actions = fighting('alpha');
    world = Object.fromEntries(ALL.map((name, index) => [name, flat(40_000 - index * 1000, { hides: 10 })]));
    world.alpha = flat(100_000, { hides: 10 });
    io.prices = Object.fromEntries(ZONES.map((name) => [`${item(`${name}_hide`)}|0`, { ask: 1100, bid: 1000 }]));
    io.market = {};
    io.refusal = null;
    io.client = null;
    io.store.clear();
    io.simulate = async (params, onProgress, options) => {
        signals.push(options.signal);
        await gate();
        if (options.signal?.aborted) throw new Error('Simulation canceled.');
        return runSimulation(params);
    };
    use(account({ worn: piece('basic_attack_charm') }));
    dataManager.initClientData = CLIENT;
    dataManager.characterData = { character: { id: 7, gameMode: 'standard' }, communityBuffs: [] };
    dataManager.currentCharacterId = 7;
    vi.spyOn(dataManager, 'getCurrentActions').mockImplementation(() => actions);
    vi.spyOn(dataManager, 'getIsCharacterSwitching').mockImplementation(() => switching);
    vi.spyOn(dataManager, 'getSkills').mockImplementation(() =>
        Object.entries(io.state.skills).map(([skillHrid, row]) => ({ skillHrid, ...row }))
    );
    vi.spyOn(dataManager, 'getEquipment').mockImplementation(
        () => new Map(Object.entries(io.state.kits[COMBAT].equipment))
    );
});
afterEach(() => {
    tab?.detach();
    tab = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('the inputs', () => {
    test('the skill being trained and its next ten: the charm’s, else the weapon’s own', () => {
        mountTab();
        expect([field('skill').value, field('level').value]).toEqual(['attack', '70']);
        expect([field('deaths').value, field('budget').value]).toEqual(['1', '0']);
        tab.detach();
        use(account({ levels: { melee: 79 } }));
        mountTab();
        expect([field('skill').value, field('level').value]).toEqual(['melee', '80']);
    });

    test('0 deaths and a 0 budget stay 0; empty, negative and nonsense are made safe', async () => {
        mountTab();
        const saved = () => io.store.get(KEY);
        set('deaths', '0');
        set('budget', '0');
        expect(saved()).toMatchObject({ v: 1, maxDeaths: 0, charmBudget: 0 });
        set('deaths', '-3');
        set('budget', '-5');
        expect(saved()).toMatchObject({ maxDeaths: 0, charmBudget: 0 });
        set('deaths', '');
        set('budget', '5M');
        expect(saved()).toMatchObject({ maxDeaths: 1, charmBudget: 5_000_000 });
        set('level', '');
        press('find');
        expect(text()).toContain('Enter the level to reach.');
        expect(fought).toEqual([]);
    });

    test('a saved record comes back, a passed level moves on, another character’s is not used', async () => {
        io.store.set(KEY, { v: 1, skill: 'melee', level: 50, objective: 'coins', maxDeaths: 0, charmBudget: 2000 });
        mountTab();
        await vi.waitFor(() => expect(field('skill').value).toBe('melee'));
        expect(field('level').value).toBe('70');
        expect(field('objective').value).toBe('coins');
        expect([field('deaths').value, field('budget').value]).toEqual(['0', '2000']);
        expect(field('budget').disabled).toBe(true);
        expect(q('[data-budget-note]').textContent).toBe('Only a fastest route buys charms.');
        // Opening the tab again does not put the defaults back over what was saved
        tab.onShow();
        expect([field('skill').value, field('level').value]).toEqual(['melee', '70']);
        tab.detach();
        io.store.clear();
        io.store.set(`${ROUTE_INPUTS_KEY}_8`, { v: 1, skill: 'magic', level: 90 });
        io.store.set(KEY, { v: 99, skill: 'magic', level: 90 });
        mountTab();
        await Promise.resolve();
        expect(field('skill').value).toBe('attack');
    });
});

describe('what it compares with', () => {
    test('the running fight, by the queue’s order and not the list’s', () => {
        actions = [
            { actionHrid: zone('beta'), difficultyTier: 1, ordinal: 9, partyID: 0 },
            { actionHrid: zone('gamma'), difficultyTier: 2, ordinal: 3, partyID: 0 },
        ];
        mountTab();
        expect(q('[data-compare]').textContent).toBe('Compare with: Gamma T2, where you fight now.');
        expect(field('zone')).toBeNull();
    });

    test.each([
        ['idle', () => [], 'You are not doing anything.'],
        ['skilling', () => [{ actionHrid: '/actions/milking/cow', ordinal: 1 }], 'You are not fighting.'],
        ['labyrinth', () => [{ actionHrid: '/actions/labyrinth/explore', ordinal: 1 }], 'You are in the labyrinth.'],
        ['dungeon', () => fighting('vault'), 'You are in a dungeon.'],
        ['party', () => fighting('alpha', 0, { partyID: 44 }), 'You are fighting in a party; a route is solo.'],
    ])('%s: it says so and offers the sim’s zones without dungeons', (_name, queue, why) => {
        actions = queue();
        mountTab();
        expect(q('[data-compare]').textContent).toContain(why);
        const offered = [...field('zone').options].map((option) => option.value);
        expect(offered).toContain(zone('beta'));
        expect(offered).not.toContain(zone('vault'));
        expect(offered[0]).toBe('');
    });

    test('a picked zone and tier is what staying means; none means nothing is compared', async () => {
        actions = [];
        mountTab();
        await find();
        expect(q('[data-verdict="no_baseline"]').textContent).toContain('No zone picked to compare with.');
        expect(q('[data-stay]').textContent).toContain('No zone picked.');
        set('zone', zone('beta'));
        set('tier', '1');
        await find();
        expect(q('[data-stay]').textContent).toContain('Beta T1');
        expect(q('[data-verdict="better"]').textContent).toContain('faster than staying');
    });
});

describe('an answer', () => {
    test('a quicker zone: the verdict, a line a stage, staying beside it, and the gear it fought with', async () => {
        world.beta = flat(200_000, { hides: 10 });
        mountTab();
        await find();
        const hours = (TABLE[70] - TABLE[60]) / (200_000 * sharesOf(piece('basic_attack_charm')).attack);
        const stayed = hours * 2;
        const verdict = q('[data-verdict="better"]').textContent;
        expect(verdict).toBe(
            `About ${Math.round(stayed - hours)} h faster than staying: ${Math.round(hours)} h against ${Math.round(stayed)} h.`
        );
        const [stage] = all('[data-stage]');
        expect(text()).not.toContain('Not checked again');
        expect(stage.textContent).toContain('1. Attack 60 to 70');
        expect(stage.textContent).toContain('Beta T0');
        expect(stage.textContent).toContain('Charm: Basic Attack Charm');
        expect(stage.textContent).toContain('Attack XP/h');
        expect(stage.textContent).toContain('coins/h');
        expect(stage.textContent).toContain('0 deaths/h');
        expect(q('[data-stay]').textContent).toContain('Alpha T0, with Basic Attack Charm');
        expect(text()).toContain('Fought with what you wear now.');
        expect(io.store.get(KEY)).toMatchObject({ skill: 'attack', level: 70 });
        expect(host._setStatus).toHaveBeenLastCalledWith('The route search ended.');
    });

    test('today’s zone is already best: stay, with a near tie named', async () => {
        world.beta = flat(100_000, { hides: 10 });
        mountTab();
        await find();
        expect(q('[data-verdict="same"]').textContent).toContain('Stay where you are');
        expect(text()).toContain('As good, too close to call: Beta T0');
    });

    test('a combat level goal names the skills each stage moves', async () => {
        mountTab();
        set('skill', 'combat');
        set('level', String(combatLevel(Object.fromEntries(NAMES.map((name) => [name, 60]))).level + 3));
        await find();
        const [stage] = all('[data-stage]');
        expect(stage.textContent).toMatch(/^1\. Combat \d+ to \d+ \(.*\d+ to \d+.*\)/);
        expect(stage.textContent).toContain('XP/h in all');
    });

    test('charms: over the budget is left out with why; within it is bought with its cost and saving', async () => {
        io.market = { [item('advanced_attack_charm')]: { 5: {} } };
        io.prices[`${item('advanced_attack_charm')}|5`] = { ask: 900_000, bid: 800_000 };
        use(account({ worn: piece('basic_attack_charm'), coins: 9_000_000 }));
        mountTab();
        await find();
        const left = () => q('[data-charms-left]').textContent;
        expect(left()).toContain('Advanced Attack Charm +5: costs 900.0K, over your charm budget');
        expect(all('[data-buy]')).toHaveLength(0);
        set('budget', '2M');
        await find();
        expect(q('[data-buy]').textContent).toMatch(
            /^Buy Advanced Attack Charm \+5 for 900\.0K, worn from level 60\. Saves about [\d.]+ h\.$/
        );
        expect(text()).toContain('Charms to buy: 900.0K coins in all.');
        expect(all('[data-stage]')[0].textContent).toContain('(to buy)');
        expect(q('[data-split]').textContent).toContain('The charm saves');
    });

    test('most coins: route and staying hours side by side, however they compare', async () => {
        // More coins a kill and fewer XP: better coins, slower
        world.beta = flat(60_000, { hides: 100 });
        mountTab();
        set('objective', 'coins');
        await find();
        const verdict = q('[data-verdict="better"]').textContent;
        expect(verdict).toMatch(/Earns about .+ more coins an hour than staying \(.+\/h against .+\/h\)\./);
        expect(verdict).toMatch(/Route \d+ h, staying \d+ h\./);
        expect(io.store.get(KEY)).toMatchObject({ objective: 'coins' });
    });

    test('no charm worn or owned: the lines say no charm', async () => {
        use(account({}));
        mountTab();
        await find();
        expect(all('[data-stage]')[0].textContent).toContain('Charm: no charm');
        expect(q('[data-stay]').textContent).toContain('Alpha T0, with no charm');
        expect(text()).not.toContain('undefined');
    });

    test('a bought charm’s saving is left unsaid when unmeasured, and says when the goal needs it', () => {
        mountTab();
        const bought = (savesHours) => ({
            piece: piece('advanced_attack_charm'),
            cost: 900,
            fromLevel: 60,
            savesHours,
        });
        tab._route = { status: 'done', stages: [], charms: [bought(null), bought(Infinity)], charmCost: 1800 };
        tab.onShow();
        const [unmeasured, needed] = all('[data-buy]').map((line) => line.textContent);
        expect(unmeasured.endsWith('worn from level 60.')).toBe(true);
        expect(needed.endsWith('worn from level 60. The goal needs it.')).toBe(true);
    });

    test('what a search threw is said in words', () => {
        mountTab();
        const said = (error) => tab._errorText(error);
        expect(said(Object.assign(new Error('x'), { problem: 'fighter' }))).toContain('combat gear could not be read');
        expect(said(Object.assign(new Error('x'), { problem: 'game_data' }))).toContain('has not loaded yet');
        expect(said(new RangeError('[CombatRoute] no such goal'))).toBe('That cannot be searched: no such goal');
        expect(said(new Error('boom'))).toBe('The search failed: boom');
    });

    test('a budget that cannot be read is shown as the 0 it is searched as', async () => {
        mountTab();
        field('budget').value = 'lots';
        await find();
        expect(field('budget').value).toBe('0');
        field('budget').value = '5,000,000';
        await find();
        expect(field('budget').value).toBe('5000000');
    });

    test('a buff that ends before the route does, and a warning, are said under it', async () => {
        const state = account({ worn: piece('basic_attack_charm'), takenAt: Date.now() });
        const row = (what, endsAt) => ({ what, endsAt, actionTypes: null, buffs: [] });
        state.ambient.expiring = [row('Scroll of Wisdom', Date.now() + 2 * 3_600_000), row('Moo Pass', null)];
        use(state);
        mountTab();
        await find();
        const lines = all('[data-buff]').map((line) => line.textContent);
        expect(lines).toEqual([
            'Counts Scroll of Wisdom for the whole route, though it ends in 2 h.',
            'Counts Moo Pass for the whole route, though it ends at a time the game does not say.',
        ]);
        tab._route.warnings = ['In a slot Intelligence has not opened, still simulated: Fireball in slot 3.'];
        tab.onShow();
        expect(q('[data-warning]').textContent).toBe(tab._route.warnings[0]);
    });

    test('names from game data are text, not markup', async () => {
        const named = CLIENT.actionDetailMap[zone('alpha')];
        named.name = '<img src=x onerror=alert(1)>';
        mountTab();
        await find();
        delete named.name;
        expect(q('img')).toBeNull();
        expect(text()).toContain('<img src=x onerror=alert(1)>');
    });

    test('gear changed since, and a week gone by, are said when the tab is opened again', async () => {
        use(account({ worn: piece('basic_attack_charm'), takenAt: Date.now() }));
        mountTab();
        await find();
        expect(q('[data-age]')).toBeNull();
        const next = account({ worn: piece('basic_attack_charm'), takenAt: Date.now(), level: 65 });
        use(next);
        tab.onShow();
        expect(q('[data-age]')).toBeNull();
        next.kits[COMBAT].equipment['/item_locations/two_hand'] = piece('mayhem_flail', 9);
        tab.onShow();
        expect(q('[data-age]').textContent).toContain('changed since this was found: find it again.');
        use(account({ worn: piece('basic_attack_charm'), takenAt: Date.now() }));
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86_400_000);
        tab.onShow();
        expect(q('[data-age]').textContent).toBe('This route is more than a week old: find it again.');
    });
});

describe('what an answer may not say', () => {
    const ironCow = () => {
        dataManager.currentCharacterGameMode = 'ironcow';
        use(account({ gameMode: 'ironcow', worn: piece('basic_attack_charm') }));
    };
    afterEach(() => {
        dataManager.currentCharacterGameMode = null;
    });

    test('a zone the second check refuses is in no line, and the next best is what it names', async () => {
        world.beta = ({ seed }) => ({ xp: 300_000, deaths: seed > 2 ? 1.3 : 0.7, hides: 10 });
        world.gamma = flat(150_000, { hides: 10 });
        mountTab();
        await find();
        expect(q('[data-verdict="better"]')).not.toBeNull();
        expect(all('[data-stage]')[0].textContent).toContain('Gamma T0');
        expect(text()).not.toContain('Beta');
    });

    test('no real difference, or worse: nothing to buy and nothing saved, and the charm is not owned', async () => {
        io.market = { [item('basic_attack_charm')]: { 12: {} } };
        io.prices[`${item('basic_attack_charm')}|12`] = { ask: 2_000_000, bid: 1_900_000 };
        use(account({ worn: piece('basic_attack_charm'), coins: 9_000_000 }));
        mountTab();
        tab._route = await combatRoute(
            io.state,
            {
                goal: { skillHrid: skill('attack'), level: 70 },
                today: { zoneHrid: zone('alpha'), difficultyTier: 0 },
                places: [{ zoneHrid: zone('alpha'), difficultyTier: 0 }],
                charms: [piece('basic_attack_charm', 12)],
                charmBudget: 5_000_000,
            },
            {},
            {
                runSimulation,
                concurrency: () => 2,
                capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false }),
            }
        );
        expect(tab._route.charmCost).toBe(2_000_000);
        for (const [verdict, buys] of [
            ['better', true],
            ['tie', false],
            ['worse', false],
        ]) {
            tab._route = { ...tab._route, verdict };
            tab.onShow();
            expect(all('[data-buy]')).toHaveLength(buys ? 1 : 0);
            expect(text().includes('Charms to buy')).toBe(buys);
            expect(q('[data-split]') !== null).toBe(buys);
            expect(/[Ss]aves/.test(text())).toBe(buys);
            expect(all('[data-stage]')[0].textContent).toContain(buys ? '(to buy)' : '(not owned)');
        }
    });

    test('an Iron Cow: one wording in the form, the verdict, every stage and the stay box, never coins', async () => {
        ironCow();
        world.beta = flat(100_000, { hides: 30 });
        mountTab();
        expect(field('objective').textContent).toContain('Most drop value an hour');
        set('objective', 'coins');
        await find();
        const said = [q('[data-verdict="better"]'), ...all('[data-stage]'), q('[data-stay]')].map(
            (node) => node.textContent
        );
        expect(said[0]).toMatch(
            /^Drops are worth about .+ more an hour than staying \(.+; Iron Cow value, not coins\)\./
        );
        for (const line of said) {
            expect(line).toContain('Iron Cow value, not coins');
            expect(line.replaceAll('Iron Cow value, not coins', '')).not.toContain('coins');
        }
    });

    test('an Iron Cow with nothing of a known value is told so in the same words', () => {
        const goal = { skillHrid: skill('attack'), level: 70 };
        const said = statusText({
            status: 'unpriced',
            stages: [],
            reached: 60,
            goal,
            unpriced: [],
            valuedAt: 'vendor',
        });
        expect(said).toContain("no zone's drops have a known value");
        expect(said).not.toContain('coins');
    });

    test('coins that cannot be compared: the verdict says why, and both lines carry their marks', async () => {
        const client = structuredClone(CLIENT);
        client.itemDetailMap[item('chest')] = { hrid: item('chest'), name: 'Odd Chest', isOpenable: true };
        client.itemDetailMap[item('mystery')] = { hrid: item('mystery'), name: 'Mystery', isTradable: true };
        const one = (name) => ({ itemHrid: item(name), dropRate: 1, minCount: 1, maxCount: 1 });
        client.openableLootDropMap = { [item('chest')]: [one('delta_hide'), one('mystery')] };
        client.combatMonsterDetailMap['/monsters/alpha'].dropTable.push({ ...one('chest'), minDifficultyTier: 0 });
        io.client = client;
        dataManager.initClientData = client;
        world.beta = flat(100_000, { hides: 40 });
        mountTab();
        set('objective', 'coins');
        await find();
        const verdict = q('[data-verdict="not_comparable"]').textContent;
        expect(verdict).toContain(
            'The coins cannot be compared with staying: part of what is in Odd Chest has no price (where you are).'
        );
        expect(verdict).toMatch(
            /By what is known, [\d.]+K\/h against at least [\d.]+K\/h\. Route \d+ h, staying \d+ h\./
        );
        expect(q('[data-stay]').textContent).toMatch(/at least [\d.]+K coins\/h/);
        expect(verdict).not.toContain('Earns');
    });

    test('pieces not owned, what stood in for them, and food out of stock', async () => {
        const state = account({ worn: piece('basic_attack_charm') });
        const head = '/item_locations/head';
        Object.assign(state.combat, { from: 'loadout:12', food: [{ hrid: item('stew'), triggers: null }, null, null] });
        Object.assign(state.kits[COMBAT], {
            missing: [
                { slot: head, ...piece('red_hat', 10) },
                { slot: '/item_locations/hands', ...piece('blue_gloves') },
            ],
            missingDrinks: [item('coffee')],
        });
        state.kits[COMBAT].equipment[head] = piece('old_hat', 2);
        use(state);
        mountTab();
        await find();
        expect(all('[data-kit]').map((line) => line.textContent)).toEqual([
            'You do not own Red Hat +10 of that loadout: fought with Old Hat +2 in its place.',
            'You do not own Blue Gloves of that loadout: fought with that slot empty.',
            `Out of stock: ${CLIENT.itemDetailMap[item('stew')].name ?? 'Stew'}, ${CLIENT.itemDetailMap[item('coffee')].name ?? 'Coffee'}. The fights count on it all the same.`,
        ]);
        expect(text()).toContain('Fought with your default combat loadout.');
    });

    test('fights of an earlier search are counted apart, and one fight is one', async () => {
        mountTab();
        await find();
        const { fights, reused } = tab._route.looked;
        expect(reused).toBe(0);
        expect(text()).toContain(`. ${fights} fights simulated.`);
        await find();
        expect(text()).toContain(`. 0 fights simulated, ${fights} reused from the last search.`);
        const said = (looked) => {
            tab._route = { ...tab._route, looked: { ...tab._route.looked, ...looked } };
            tab.onShow();
            return text();
        };
        expect(said({ fights: 1, reused: 164 })).toContain('. 1 fight simulated, 164 reused from the last search.');
        expect(said({ fights: 1, reused: 0 })).toContain('. 1 fight simulated.');
    });

    test('while skilling with no combat loadout, the outfit fought in is called the skilling one', async () => {
        actions = [{ actionHrid: '/actions/milking/cow', ordinal: 1, partyID: 0 }];
        mountTab();
        await find();
        expect(text()).toContain('Fought with your skilling outfit, since you have no default combat loadout.');
        // Said of when it was searched, not of now
        actions = fighting('alpha');
        tab.onShow();
        expect(text()).toContain('Fought with your skilling outfit');
    });

    test('following the route from an idle start never calls it out of date', async () => {
        actions = [];
        const items = [{ ...piece('basic_attack_charm'), count: 1 }];
        const worn = account({ items, takenAt: Date.now() });
        use({
            ...worn,
            combat: { ...worn.combat, from: 'loadout:12' },
            kits: { [COMBAT]: { ...worn.kits[COMBAT], from: 'loadout:12' } },
        });
        world.beta = flat(130_000, { hides: 10 });
        mountTab();
        set('skill', 'attack');
        await find();
        expect(all('[data-stage]')[0].textContent).toContain('Basic Attack Charm');
        actions = fighting('beta');
        use(account({ items, worn: piece('basic_attack_charm'), takenAt: Date.now() }));
        tab.onShow();
        expect(q('[data-age]')).toBeNull();
    });
});

describe('every way it can end, through Find route', () => {
    test.each([
        ['reached', () => set('level', '50'), 'You are already at Attack 60.'],
        ['above_cap', () => set('level', '500'), 'Attack 500 cannot be reached: the most is 200.'],
        ['not_trained', () => set('skill', 'magic'), 'give no Magic XP'],
        [
            'nothing_clears',
            () => ALL.forEach((name) => (world[name] = flat(1000, { stuck: true }))),
            'No zone is cleared with your gear from Attack 60 on. No stage could be built.',
        ],
        [
            'too_deadly',
            () => {
                ALL.forEach((name) => (world[name] = flat(100_000, { deaths: 3, hides: 1 })));
                set('deaths', '0');
            },
            'over 0 deaths an hour (the least is 3). Allow more deaths',
        ],
        [
            'failed',
            () => ALL.forEach((name) => (world[name] = flat(1000, { fails: 'worker lost' }))),
            'The simulation failed from Attack 60 on: worker lost.',
        ],
        [
            'unpriced',
            () => {
                io.prices = {};
                set('objective', 'coins');
            },
            "no zone's coins are known. No price for Alpha Hide",
        ],
    ])('%s', async (status, arrange, words) => {
        mountTab();
        arrange();
        await find();
        expect(q(`[data-status="${status}"]`).textContent).toContain(words);
        expect(text()).not.toContain('undefined');
        expect(text()).not.toContain('NaN');
        expect(q('[data-action="stop"]').style.display).toBe('none');
    });

    test('a zone lost part way keeps the stages up to there, with no verdict', async () => {
        ZONES.forEach((name) => (world[name] = ({ levels }) => ({ xp: 50_000, stuck: levels.attack > 75 })));
        world.test_field = world.beta;
        world.alpha = ({ levels }) => ({ xp: 100_000, stuck: levels.attack > 75 && levels.attack < 200 });
        mountTab();
        set('level', '90');
        await find();
        expect(q('[data-status="nothing_clears"]').textContent).toContain('The stages up to there are below.');
        expect(all('[data-stage]').length).toBeGreaterThan(0);
        expect(q('[data-verdict]')).toBeNull();
    });

    test('Stop before any stage, and progress on the way', async () => {
        const hold = holdSimulations();
        mountTab();
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        expect(q('[data-action="find"]').style.display).toBe('none');
        press('stop');
        hold.release();
        await finished();
        expect(q('[data-status="stopped"]').textContent).toBe('Stopped before any stage was found.');
        expect(signals.every((signal) => signal.aborted)).toBe(true);
    });

    test('Stop part way shows the choice so far and says it was not checked', async () => {
        let count = 0;
        const simulate = io.simulate;
        io.simulate = (...args) => {
            count++;
            // The fresh seeds begin: the first look is whole
            if (args[0].seed === 3 && count > 0) press('stop');
            return simulate(...args);
        };
        const seen = [];
        mountTab();
        const progress = q('[data-progress]');
        new MutationObserver(() => seen.push(progress.textContent)).observe(progress, { childList: true });
        await find();
        expect(q('[data-status="stopped"]').textContent).toContain('This is the choice so far, to Attack 70');
        expect(all('[data-stage]')[0].textContent).toContain('Not checked again');
        expect(seen.some((line) => /^Trying zones \(point 1 of 2\): fight \d+ of about 220$/.test(line))).toBe(true);
    });

    test('another character logs in: the run stops and nothing of it is left', async () => {
        const hold = holdSimulations();
        mountTab();
        set('budget', '7M');
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        dataManager.currentCharacterId = 8;
        dataManager.emit('character_switching', {});
        hold.release();
        await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(tab.isBusy()).toBe(false);
        expect(text()).toBe('');
        expect(field('budget').value).toBe('0');
        expect(q('[data-action="find"]').style.display).toBe('');
    });

    test('the game saying a switch is under way is said as it is', async () => {
        const simulate = io.simulate;
        io.simulate = (...args) => {
            switching = true;
            return simulate(...args);
        };
        mountTab();
        await find();
        expect(q('[data-status="character_changed"]').textContent).toBe(
            'Your character changed, so the search was dropped.'
        );
        expect(all('[data-stage]')).toHaveLength(0);
    });

    test('refusals start nothing: another run, a basket confirmation, test rules, no game data', async () => {
        mountTab();
        busyElsewhere = true;
        press('find');
        expect(text()).toBe('Another simulation is running. Stop it or wait for it to finish.');
        busyElsewhere = false;
        confirming = true;
        press('find');
        expect(text()).toContain('Another simulation is running.');
        confirming = false;
        io.refusal = 'The Route search runs on live rules only.';
        press('find');
        expect(text()).toBe('The Route search runs on live rules only.');
        io.refusal = null;
        io.state = null;
        dataManager.getSkills.mockReturnValue([]);
        dataManager.getEquipment.mockReturnValue(new Map());
        await find();
        expect(text()).toBe('The game data has not loaded yet. Try again in a moment.');
        expect(fought).toEqual([]);
    });

    test('closing the tab stops the run and lets the listeners go', async () => {
        const hold = holdSimulations();
        const off = vi.spyOn(dataManager, 'off');
        mountTab();
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        tab.detach();
        hold.release();
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(document.querySelector('.mwi-csim-route')).toBeNull();
        expect(off.mock.calls.map(([event]) => event)).toEqual(['character_switching', 'character_initialized']);
        tab = null;
    });
});

describe('the words', () => {
    const route = (more) => ({
        verdict: 'worse',
        objective: 'fastest',
        hours: 118,
        coins: { known: true, perHour: 500_000 },
        stay: { status: 'ok', hours: 90, atLeast: false, coins: { known: true, perHour: 900_000 } },
        ...more,
    });

    test('never “better” when there is nothing fair to compare with, and coins show both hours', () => {
        expect(verdictText(route())).toBe('Stay where you are: the route takes 118 h, staying 90 h.');
        expect(verdictText(route({ verdict: 'tie' }))).toContain('No real difference from staying');
        expect(verdictText(route({ verdict: 'better', stay: { status: 'ok', hours: 149, atLeast: true } }))).toBe(
            'At least 31 h faster than staying: 118 h against more than 149 h.'
        );
        const coins = (more) => verdictText(route({ objective: 'coins', hours: 558, ...more }));
        expect(coins({ verdict: 'worse' })).toContain('(900.0K/h against 500.0K/h). Route 558 h, staying 90 h.');
        expect(coins({ verdict: 'tie' })).toContain('Route 558 h, staying 90 h.');
        const unknown = { status: 'ok', hours: 429, coins: { known: false, perHour: null } };
        expect(coins({ verdict: 'stay_unknown', stay: unknown })).toBe(
            'The route takes 558 h. Nothing to compare with: its coins are not known. Route 558 h, staying 429 h.'
        );
        for (const [status, why] of [
            ['cannot_clear', 'you do not clear it'],
            ['failed', 'could not be simulated'],
        ]) {
            const said = verdictText(route({ verdict: 'stay_unknown', stay: { status, hours: null } }));
            expect(said).toContain(why);
            expect(said).not.toContain('faster');
        }
        const never = route({ verdict: 'only_route', stay: { status: 'never', hours: null } });
        expect(verdictText(never)).toBe('Staying never gets there. The route takes 118 h.');
        const deadly = route({ verdict: 'only_route', stay: { status: 'ok', hours: 90, tooDeadly: true } });
        expect(verdictText(deadly)).toContain('Staying dies more often than your limit allows.');
        expect(verdictText(route({ verdict: 'no_baseline', stay: null }))).not.toContain('faster');
        expect(verdictText(route({ verdict: null }))).toBe('');
    });

    test('figures that round to the same are told apart by one more digit', () => {
        const stay = (hours) => ({ status: 'ok', hours, atLeast: false, coins: { known: true, perHour: 31_720 } });
        expect(verdictText(route({ verdict: 'better', hours: 16.9, stay: stay(17.3) }))).toBe(
            'About 0.4 h faster than staying: 16.9 h against 17.3 h.'
        );
        expect(verdictText(route({ verdict: 'worse', hours: 17.4, stay: stay(16.8) }))).toBe(
            'Stay where you are: the route takes 17.4 h, staying 16.8 h.'
        );
        // No difference is what a tie says
        expect(verdictText(route({ verdict: 'tie', hours: 17.4, stay: stay(16.8) }))).toContain('17 h against 17 h');
        const coins = route({ verdict: 'better', objective: 'coins', hours: 9, stay: stay(9) });
        coins.coins = { known: true, perHour: 31_740 };
        expect(verdictText(coins)).toContain('(31.74K/h against 31.72K/h)');
        const deadly = (maxDeathsPerHour, leastDeaths) =>
            statusText({ status: 'too_deadly', reached: 60, goal: { combatLevel: 90 }, maxDeathsPerHour, leastDeaths });
        expect(deadly(0, 0.01)).toContain('over 0 deaths an hour (the least is 0.01)');
        expect(deadly(1, 1.04)).toContain('over 1 deaths an hour (the least is 1.04)');
        expect(deadly(1, 3)).toContain('(the least is 3)');
    });

    test('a verdict on coins says which side is a floor', () => {
        const partial = [item('chest')];
        const coins = { known: true, perHour: 500_000, partial };
        const stay = { status: 'ok', hours: 90, atLeast: false, coins: { known: true, perHour: 300_000 } };
        expect(verdictText(route({ verdict: 'better', objective: 'coins', coins, stay }))).toBe(
            'Earns at least 200.0K more coins an hour than staying (at least 500.0K/h against 300.0K/h). ' +
                'Route 118 h, staying 90 h.'
        );
        const unsure = [
            { why: 'unmeasured', side: 'route', items: [item('beta_hide')] },
            { why: 'estimated', side: 'both', items: [item('stew')] },
        ];
        const said = verdictText(route({ verdict: 'not_comparable', objective: 'coins', stay, unsure }));
        expect(said).toContain(
            'cannot be compared with staying: it is not known how much Beta Hide the market buys (on the route); ' +
                'the price of Stew is only an estimate.'
        );
    });

    test('a stop while working out staying, and a goal at its combat level', () => {
        const goal = { combatLevel: 90 };
        expect(statusText({ status: 'stopped', stages: [{ confirmed: true }], reached: 90, goal })).toBe(
            'Stopped. The stages reach Combat level 90; they were not compared with staying.'
        );
        expect(statusText({ status: 'reached', goal, fromLevel: 95 })).toBe('You are already at Combat level 95.');
        expect(statusText({ status: 'done', goal })).toBe('');
    });

    test('coins that are unknown, a floor, limited or unmeasured say so, never 0', () => {
        expect(coinRateText({ known: false, perHour: null, unpriced: [item('alpha_hide')] })).toBe(
            'coins unknown (no price for Alpha Hide)'
        );
        expect(coinRateText({ known: false, perHour: null })).toBe('coins not worked out');
        const hides = ['a', 'b', 'c', 'd', 'e'].map((name) => item(name));
        const marked = coinRateText({
            known: true,
            perHour: -12_000,
            partial: hides,
            estimated: hides,
            limitedBy: hides,
            unmeasured: hides,
        });
        expect(marked).toContain('at least -12.0K coins/h');
        expect(marked).toContain('estimated prices, held to what the market buys');
        expect(marked).toContain('market size unknown for A, B, C and 2 more');
        expect(coinRateText({ known: true, perHour: 3000, valuedAt: 'vendor' })).toBe(
            'drops worth 3.0K/h (Iron Cow value, not coins)'
        );
    });
});

describe('in the Combat Sim panel', () => {
    const panel = () => document.querySelector('#mwi-csim-status').textContent;
    const shown = (id) => document.querySelector(`#mwi-csim-${id}-content`).style.display;

    beforeEach(() => {
        combatSimUI.buildPanel();
        tab = combatSimUI._routeTab;
        document.querySelector('#mwi-csim-tab-route').click();
    });
    afterEach(() => {
        combatSimUI.destroy();
        tab = null;
    });

    test('the sixth tab shows its pane alone', () => {
        expect(shown('route')).toBe('flex');
        expect(panel()).toBe('Set a goal and click Find route.');
        document.querySelector('#mwi-csim-tab-results').click();
        expect(shown('route')).toBe('none');
        expect(shown('results')).toBe('flex');
    });

    test('while a route runs every other run button refuses, and the run survives a tab switch', async () => {
        const hold = holdSimulations();
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        const refusal = 'A route search is running. Stop it on the Route tab first.';
        for (const [button, tabId] of [
            ['#mwi-csim-run', 'configure'],
            ['#mwi-csim-seek-run', 'seek'],
            ['#mwi-csim-upgrade-run', 'upgrade'],
        ]) {
            document.querySelector(`#mwi-csim-tab-${tabId}`).click();
            combatSimUI._setStatus('');
            document.querySelector(button).click();
            await Promise.resolve();
            expect(panel()).toBe(refusal);
        }
        combatSimUI._setStatus('');
        await combatSimUI._onSimulateAllZones();
        expect(panel()).toBe(refusal);
        expect(combatSimUI._isBusy()).toBe(true);
        expect(combatSimUI._minimizedSummary()).toContain('Running · ');
        expect(signals.some((signal) => signal.aborted)).toBe(false);
        hold.release();
        await finished();
        document.querySelector('#mwi-csim-tab-route').click();
        expect(all('[data-stage]').length).toBeGreaterThan(0);
        expect(combatSimUI._isBusy()).toBe(false);
    });

    test.each(['isRunning', '_runStarting', '_upgradeRunning'])(
        'while another run holds %s, Find route refuses',
        (flag) => {
            combatSimUI[flag] = true;
            press('find');
            expect(text()).toBe('Another simulation is running. Stop it or wait for it to finish.');
            expect(signals).toEqual([]);
            combatSimUI[flag] = false;
        }
    );

    test('closing the panel leaves the search running, and reopening shows its progress and then its answer', async () => {
        const hold = holdSimulations();
        combatSimUI.show();
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        combatSimUI.hide();
        expect(tab.isBusy()).toBe(true);
        expect(signals.some((signal) => signal.aborted)).toBe(false);
        combatSimUI.show();
        expect(q('[data-action="stop"]').style.display).toBe('');
        expect(q('[data-progress]').textContent).not.toBe('');
        combatSimUI.hide();
        hold.release();
        await finished();
        combatSimUI.show();
        expect(q('[data-status]')).toBeNull();
        expect(all('[data-stage]').length).toBeGreaterThan(0);
    });

    test('reopening on the Route tab says what is being fought now', () => {
        combatSimUI.show();
        expect(q('[data-compare]').textContent).toContain('Alpha T0');
        combatSimUI.hide();
        actions = fighting('gamma', 2);
        combatSimUI.show();
        expect(q('[data-compare]').textContent).toBe('Compare with: Gamma T2, where you fight now.');
    });

    test('a charm the budget holds alone, but not after the one bought first, is listed as left out', async () => {
        for (const [name, level] of [
            ['advanced_attack_charm', 5],
            ['expert_attack_charm', 5],
        ]) {
            io.market[item(name)] = { [level]: {} };
            io.prices[`${item(name)}|${level}`] = { ask: 900_000, bid: 800_000 };
        }
        use(account({ worn: piece('basic_attack_charm'), coins: 9_000_000 }));
        set('level', '90');
        set('budget', '1M');
        await find();
        expect(all('[data-buy]').map((line) => line.textContent)).toEqual([
            expect.stringContaining('Buy Advanced Attack Charm +5'),
        ]);
        expect(q('[data-charms-left]').textContent).toContain(
            'Expert Attack Charm +5: costs 900.0K, more than your charm budget has left after the charms bought first'
        );
    });

    test.each([
        ['nothing new', {}, null],
        ['past the first part', { attack: 72 }, 'You have leveled past the first part: find it again.'],
        ['at the goal', { attack: 80 }, 'You have reached the goal since this route was found.'],
    ])('levels gained since the route was found: %s', async (_name, levels, said) => {
        // Beta is the quicker zone only below 70, so the way has two parts
        world.beta = ({ levels: at }) => ({ xp: at.attack < 70 ? 300_000 : 50_000, hides: 10 });
        use(account({ worn: piece('basic_attack_charm'), takenAt: Date.now() }));
        set('level', '80');
        await find();
        expect(all('[data-stage]').length).toBeGreaterThan(1);
        use(account({ worn: piece('basic_attack_charm'), takenAt: Date.now(), levels }));
        document.querySelector('#mwi-csim-tab-results').click();
        document.querySelector('#mwi-csim-tab-route').click();
        expect(q('[data-age]')?.textContent ?? null).toBe(said);
    });

    test('teardown of the feature lets the run and the tab go', async () => {
        const hold = holdSimulations();
        press('find');
        await vi.waitFor(() => expect(hold.waiting.length).toBeGreaterThan(0));
        combatSimUI.destroy();
        hold.release();
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(document.querySelector('.mwi-csim-route')).toBeNull();
        expect(combatSimUI._routeTab).toBeNull();
    });
});
