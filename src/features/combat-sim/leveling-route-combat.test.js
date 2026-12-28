/**
 * The combat route on made-up zones whose rates the tests set, fought by a stand-in for the simulator under the real
 * `stageFights` and `stageRates`, and once on the real engine. Every figure asked for is worked out here from the rates
 * the zone was given, never read back from the module.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const io = vi.hoisted(() => ({ prices: {}, market: {} }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: undefined }),
        set: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        setJSON: async () => true,
        flushAll: async () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_id, value) => value,
        onSettingChange: () => {},
        offSettingChange: () => {},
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

import dataManager from '../../core/data-manager.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildInitCharacterData,
    itemRow,
    loadoutRow,
    WIRE_ID,
} from '../../__fixtures__/account-states.js';
import { ENHANCEMENT_TABLE } from '../../__fixtures__/wire/enhancement-scaling.js';
import { stateFromWire } from '../../utils/account-state.js';
import { combatLevel } from '../../utils/combat-level.js';
import { _resetMarketValues } from '../../utils/market-values.js';
import { GAME_DATA } from './engine/seeded-fight.fixture.js';
import { combatRoute, gridOf, routeAge, routePath } from './leveling-route-combat.js';
import { runEngine } from './same-fight.fixture.js';

const COMBAT = '/action_types/combat';
const CHARM = '/item_locations/charm';
const FIELD = '/actions/combat/test_field';
const HOUR_NS = 3600e9;
const NAMES = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const item = (name) => `/items/${name}`;
const skill = (name) => `/skills/${name}`;
const zone = (name) => `/actions/combat/${name}`;
const place = (name, difficultyTier = 0) => ({ zoneHrid: zone(name), difficultyTier });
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

const deps = (more = {}) => ({
    runSimulation,
    concurrency: () => 2,
    capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    ...more,
});
const allPlaces = ZONES.flatMap((name) => [0, 1, 2, 3].map((tier) => place(name, tier)));
const attackTo = (level, more = {}) => ({
    goal: { skillHrid: skill('attack'), level },
    today: place('alpha'),
    places: allPlaces,
    charms: [],
    ...more,
});
const route = (state, request, options = {}, more = {}) => combatRoute(state, request, options, deps(more));

/** Every tier of a zone the same */
const flat =
    (xp, more = {}) =>
    () => ({ xp, ...more });
const zonesOf = (stages) =>
    stages.map(({ zoneHrid, difficultyTier }) => `${zoneHrid.split('/').pop()} T${difficultyTier}`);

beforeEach(() => {
    noise = 0;
    fought = [];
    world = {
        alpha: flat(100_000, { hides: 10 }),
        beta: flat(60_000, { hides: 10 }),
        gamma: flat(50_000, { hides: 10 }),
        delta: flat(40_000, { hides: 10 }),
    };
    io.prices = Object.fromEntries(ZONES.map((name) => [`${item(`${name}_hide`)}|0`, { ask: 1100, bid: 1000 }]));
    io.market = {};
    dataManager.initClientData = CLIENT;
    dataManager.characterData = { character: { id: 7, gameMode: 'standard' }, communityBuffs: [] };
    dataManager.currentCharacterId = 7;
});
afterEach(() => {
    vi.restoreAllMocks();
    _resetMarketValues();
});

describe('the hours and the levels', () => {
    test('each skill rises by its own XP, and the hours are the trained skill’s own', async () => {
        world.beta = flat(200_000);
        const worn = piece('basic_attack_charm', 5);
        const result = await route(account({ worn }), attackTo(65));
        expect(result.status).toBe('done');
        const shares = sharesOf(worn);
        const hours = (TABLE[65] - TABLE[60]) / (200_000 * shares.attack);
        expect(result.hours).toBeCloseTo(hours, 6);
        // Not the total XP, which would make it look a third quicker
        expect(result.hours).toBeGreaterThan(
            ((TABLE[65] - TABLE[60]) / (200_000 * (shares.attack + shares.melee))) * 1.2
        );
        const [stage] = result.stages;
        expect(stage.xp[skill('attack')]).toBeCloseTo(TABLE[65] - TABLE[60], 3);
        expect(stage.xp[skill('melee')]).toBeCloseTo(hours * 200_000 * shares.melee, 3);
        expect(stage.xpPerHour[skill('melee')]).toBeCloseTo(200_000 * shares.melee, 3);
        expect(Object.keys(stage.xp)).toEqual([skill('attack'), skill('melee')]);
        expect(stage).toMatchObject({ fromLevel: 60, toLevel: 65, charm: worn, deathsPerHour: 0, sure: 'clear' });
        const melee = TABLE[60] + stage.xp[skill('melee')];
        expect(stage.to[skill('melee')]).toBe(TABLE.findLastIndex((xp) => xp <= melee));
    });

    test('a zone that gets better on the way takes over where the lines between two points cross', async () => {
        // Level by level: beta 90,000 at 60 and 2,000 more a level, alpha 100,000: they meet at 65
        world.beta = ({ levels }) => ({ xp: 90_000 + 2000 * (levels.attack - 60) });
        const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(70));
        expect(zonesOf(result.stages)).toEqual(['alpha T0', 'beta T0']);
        expect(result.stages[0].toLevel).toBe(result.stages[1].fromLevel);
        expect(result.stages[0].toLevel).toBeGreaterThanOrEqual(65);
        expect(result.stages[0].toLevel).toBeLessThanOrEqual(66);
        const { attack } = sharesOf(piece('basic_attack_charm'));
        const own = Array.from({ length: 10 }, (_, index) => {
            const speed = Math.max(100_000, 90_000 + 2000 * (index + 0.5));
            return (TABLE[61 + index] - TABLE[60 + index]) / (speed * attack);
        }).reduce((sum, each) => sum + each, 0);
        expect(result.hours).toBeCloseTo(own, 0);
        expect(result.verdict).toBe('better');
        expect(result.plan).toBe('route');
    });

    test('it simulates again before any skill has risen more than ten levels, 100 hours a seed', async () => {
        const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(85));
        expect(result.status).toBe('done');
        const { points } = result.looked;
        expect(points[0]).toBe(60);
        expect(points.at(-1)).toBe(85);
        points.slice(1).forEach((level, index) => expect(level - points[index]).toBeLessThanOrEqual(10));
        expect(fought.every(({ hours }) => hours >= 100)).toBe(true);
        expect(new Set(fought.map(({ seed }) => seed))).toEqual(new Set([1, 2, 3, 4]));
    });

    test('a combat level goal is reached by the game’s own formula', async () => {
        const state = account({ levels: { attack: 70, melee: 72, defense: 50 }, worn: piece('basic_attack_charm') });
        const from = combatLevel(Object.fromEntries(NAMES.map((n) => [n, state.skills[skill(n)].level]))).level;
        const charms = ['attack', 'melee', 'defense'].map((name) => piece(`basic_${name}_charm`, 5));
        const items = charms.map((each) => ({ ...each, count: 1 }));
        const result = await route({ ...state, items }, { ...attackTo(0), goal: { combatLevel: from + 4 }, charms });
        expect(result).toMatchObject({ status: 'done', fromLevel: from, reached: from + 4 });
        const last = result.stages.at(-1).to;
        expect(combatLevel(Object.fromEntries(NAMES.map((n) => [n, last[skill(n)]]))).level).toBe(from + 4);
        // Each level joined to the one before
        result.stages.slice(1).forEach((stage, index) => expect(stage.from).toEqual(result.stages[index].to));
    });

    test('a way that levels a skill the combat level does not count alone is not taken for the shortest', () => {
        const xp = Object.fromEntries(NAMES.map((name) => [name, TABLE[60]]));
        const plain = (name, shares) => ({ piece: piece(name), cost: 0, requires: [], focus: name, shares });
        const charms = [plain('a', { attack: 0.7, melee: 0.3 }), plain('b', { melee: 1 }), plain('c', { stamina: 1 })];
        const path = routePath({ xp, goal: { skill: null, level: 63 }, charms, table: TABLE, budget: 0 });
        const alone = charms.map((each) =>
            routePath({ xp, goal: { skill: null, level: 63 }, charms: [each], table: TABLE, budget: 0 })
        );
        for (const other of alone.filter(Boolean)) expect(path.fightXp).toBeLessThanOrEqual(other.fightXp * 1.001);
        for (const step of gridOf(path.slices, TABLE)) expect(step.length).toBeGreaterThan(0);
    });
});

describe('never a confident route that is slower than staying', () => {
    test('today’s zone is always in the result, with the seeds the route is judged by', async () => {
        world.beta = flat(130_000);
        const result = await route(account(), attackTo(66));
        expect(result.stay).toMatchObject({ ...place('alpha'), status: 'ok', atLeast: false });
        const share = sharesOf().attack;
        expect(result.stay.hours).toBeCloseTo((TABLE[66] - TABLE[60]) / (100_000 * share), 6);
        expect(result.sameZone.hours).toBeCloseTo(result.stay.hours, 6);
        expect(result.hours).toBeCloseTo(result.stay.hours / 1.3, 6);
        expect(result.verdict).toBe('better');
        const stayed = fought.filter(({ name, tier }) => name === 'alpha' && tier === 0).map(({ seed }) => seed);
        expect(stayed).toEqual(expect.arrayContaining([3, 4]));
    });

    test.each([
        ['the same', 1],
        ['half a percent slower', 0.995],
        ['two percent slower', 0.98],
    ])('with every other zone %s and noisy fights, no route in 150 is called better', async (_what, factor) => {
        noise = 0.02;
        const verdicts = [];
        for (let salt = 0; salt < 50; salt++) {
            world = { salt, alpha: flat(100_000) };
            for (const name of ['beta', 'gamma', 'delta']) world[name] = flat(100_000 * factor);
            const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(75));
            verdicts.push(result.verdict);
        }
        expect(verdicts.filter((verdict) => verdict === 'better')).toEqual([]);
        expect(new Set(verdicts).has('same')).toBe(true);
    });

    test('a tie from start to end stays put and says so', async () => {
        world.beta = flat(100_300);
        world.gamma = flat(100_000);
        const result = await route(account(), attackTo(75));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result).toMatchObject({ status: 'done', verdict: 'same', plan: 'stay' });
        expect(result.stages[0].sure).toBe('tied');
        expect(result.stages[0].rivals[0]).toMatchObject({ ...place('beta'), tied: true });
    });

    test('a switch for a gain inside the noise is not suggested, one beyond it is', async () => {
        world.beta = flat(100_900);
        expect(zonesOf((await route(account(), attackTo(66))).stages)).toEqual(['alpha T0']);
        world.beta = flat(103_000);
        expect(zonesOf((await route(account(), attackTo(66))).stages)).toEqual(['beta T0']);
    });

    test('a route ahead of staying by less than the noise is a tie, and the plan is to stay', async () => {
        // One level more on the same charm: a fifth of a percent
        const items = [{ ...piece('basic_attack_charm', 1), count: 1 }];
        const request = attackTo(66, { charms: [piece('basic_attack_charm', 1)] });
        const result = await route(account({ worn: piece('basic_attack_charm'), items }), request);
        expect(result.hours).toBeLessThan(result.stay.hours);
        expect(result.stay.hours - result.hours).toBeLessThan(result.stay.hoursNoise + result.hoursNoise);
        expect(result).toMatchObject({ verdict: 'tie', plan: 'stay' });
    });

    test('without today’s zone nothing is called better', async () => {
        const result = await route(account(), attackTo(66, { today: null }));
        expect(result).toMatchObject({
            status: 'done',
            stay: null,
            sameZone: null,
            verdict: 'no_baseline',
            plan: null,
        });
    });

    test.each([
        ['cannot be cleared', { xp: 5000, stuck: true }, 'cannot_clear'],
        ['fails', { fails: 'boom' }, 'failed'],
    ])('today’s zone that %s has no hours, and nothing is claimed against it', async (_what, made, status) => {
        world.alpha = () => made;
        const result = await route(account(), attackTo(66));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.stay).toMatchObject({ status, hours: null, coins: null });
        expect(result).toMatchObject({ verdict: 'stay_unknown', plan: null });
    });

    test('today’s charm that never trains the skill, and today’s zone over the player’s deaths', async () => {
        const worn = piece('basic_melee_charm');
        const items = [{ ...piece('basic_attack_charm'), count: 1 }];
        const never = await route(account({ worn, items }), attackTo(66, { charms: [piece('basic_attack_charm')] }));
        expect(never.stay).toMatchObject({ status: 'never', hours: null });
        expect(never).toMatchObject({ status: 'done', verdict: 'only_route', plan: 'route' });

        world.alpha = flat(100_000, { deaths: 9 });
        const deadly = await route(account(), attackTo(66, { maxDeathsPerHour: 5 }));
        expect(zonesOf(deadly.stages)).toEqual(['beta T0']);
        expect(deadly.stay).toMatchObject({ status: 'ok', tooDeadly: true, deathsPerHour: 9 });
        expect(deadly).toMatchObject({ verdict: 'only_route', plan: 'route' });
    });

    test('a much slower zone of today is followed only as far as it takes to tell', async () => {
        world.beta = flat(1_000_000);
        const result = await route(account(), attackTo(100));
        expect(result.stay.atLeast).toBe(true);
        expect(result.stay.hours).toBeGreaterThan(result.hours * 1.5);
        expect(result.stay.coins.total).toBeNull();
        expect(result.verdict).toBe('better');
    });
});

describe('zones that are not on offer', () => {
    test('one over the player’s deaths is left out, at every level of the way', async () => {
        world.beta = ({ levels }) => ({ xp: 300_000, deaths: Math.max(0, 10 - (levels.attack - 60)) });
        const result = await route(
            account({ worn: piece('basic_attack_charm') }),
            attackTo(80, { maxDeathsPerHour: 3 })
        );
        expect(zonesOf(result.stages)).toEqual(['alpha T0', 'beta T0']);
        // Three deaths an hour at level 67
        expect(result.stages[1].fromLevel).toBeGreaterThanOrEqual(67);
        expect(result.stages[1].fromLevel).toBeLessThanOrEqual(68);
        expect(result.stages[1].deathsPerHour).toBeLessThanOrEqual(3);
        expect(result.notOffered.zones.tooDeadly).toContainEqual({ ...place('beta', 2), deathsPerHour: 10 });
        const free = await route(account({ worn: piece('basic_attack_charm') }), attackTo(80));
        expect(zonesOf(free.stages)).toEqual(['beta T0']);
    });

    test('a limit of none at all is a limit', async () => {
        world.beta = flat(300_000, { deaths: 0.01 });
        const result = await route(account(), attackTo(66, { maxDeathsPerHour: 0 }));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
    });

    test('one it could not clear ten levels ago is asked again, and never on a line from nothing', async () => {
        world.beta = ({ levels }) => ({ xp: 300_000, stuck: levels.attack < 65 });
        const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(90));
        expect(zonesOf(result.stages)).toEqual(['alpha T0', 'beta T0']);
        // Clear at the second point, so on offer from there and not from the first
        expect(result.stages[1].fromLevel).toBe(result.looked.points[1]);
        expect(result.notOffered.zones.cannotClear).toContainEqual(place('beta', 2));
    });

    test('fights that fail are named with why, and are not a rate of 0', async () => {
        world.beta = ({ tier }) => (tier === 2 ? { fails: 'worker lost' } : { xp: 60_000 });
        const result = await route(account(), attackTo(66));
        expect(result.notOffered.zones.failed).toEqual([{ ...place('beta', 2), why: 'failed', reason: 'worker lost' }]);
        expect(result.status).toBe('done');
    });

    test('dungeons and tiers past a zone’s last are not asked', async () => {
        world.test_field = flat(10);
        await route(account(), attackTo(61, { places: undefined }));
        const names = new Set(fought.map(({ name }) => name));
        expect(names).toEqual(new Set([...ZONES, 'test_field']));
        expect(Math.max(...fought.filter(({ name }) => name === 'alpha').map(({ tier }) => tier))).toBe(3);
    });

    test('a zone named twice, and one named without a tier, are asked once', async () => {
        world.beta = flat(200_000);
        const places = [{ zoneHrid: zone('beta') }, place('beta'), place('beta'), place('beta', 1)];
        const result = await route(account(), attackTo(62, { places, today: { zoneHrid: zone('alpha') } }));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.stay).toMatchObject(place('alpha'));
        const asked = fought.map((fight) => JSON.stringify(fight));
        expect(new Set(asked).size).toBe(asked.length);
    });

    test('the climb finds the best tier, above or below the first one asked', async () => {
        const peak =
            (best) =>
            ({ tier }) => ({ xp: 100_000 - 20_000 * Math.abs(tier - best) });
        world.beta = ({ tier }) => ({ xp: 2 * peak(3)({ tier }).xp });
        expect(zonesOf((await route(account(), attackTo(62))).stages)).toEqual(['beta T3']);
        world.beta = ({ tier }) => ({ xp: 2 * peak(0)({ tier }).xp });
        expect(zonesOf((await route(account(), attackTo(62))).stages)).toEqual(['beta T0']);
    });
});

describe('a zone the second check refuses', () => {
    const worn = () => account({ worn: piece('basic_attack_charm') });
    /** Fine with the seeds that choose, over a limit of 1 with those that check */
    const lucky =
        (xp) =>
        ({ seed }) => ({ xp, deaths: seed > 2 ? 1.3 : 0.7 });
    /** The zones called as good */
    const names = (stages) =>
        stages.flatMap(({ rivals }) =>
            rivals.filter(({ tied }) => tied).map((rival) => zonesOf([rival])[0].split(' ')[0])
        );
    const limited = (level, more = {}) => attackTo(level, { maxDeathsPerHour: 1, ...more });

    test.each([
        ['more deaths than it seemed', { deaths: 2.6 }],
        ['a boss one seed never brings down', { stuck: true }],
    ])('%s: the next best is checked in turn, before today’s wins', async (_what, bad) => {
        world.beta = ({ seed }) => ({ xp: 300_000, ...(seed === 4 ? { deaths: 9, ...bad } : {}) });
        // Far behind beta, so it was not even looked at along the way
        world.gamma = flat(150_000);
        const result = await route(worn(), limited(75));
        expect(result).toMatchObject({ status: 'done', verdict: 'better' });
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
        expect(result.stages[0].confirmed).toBe(true);
        expect(names(result.stages)).not.toContain('beta');
        const checked = fought.filter(({ name, seed }) => name === 'gamma' && seed > 2);
        expect(checked.length).toBeGreaterThan(0);
    });

    test('it is never called as good as today’s zone, and the start counts it among those over the limit', async () => {
        world.beta = lucky(130_000);
        const result = await route(worn(), limited(75));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result.verdict).toBe('same');
        expect(names(result.stages)).not.toContain('beta');
        const over = result.notOffered.zones.tooDeadly;
        expect(over.find(({ zoneHrid }) => zoneHrid === zone('beta')).deathsPerHour).toBeCloseTo(1.3, 9);
    });

    test('today’s zone refused itself is not named beside the one that is left', async () => {
        world.alpha = lucky(100_000);
        world.beta = flat(100_300);
        const result = await route(worn(), limited(75));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(names(result.stages)).not.toContain('alpha');
        expect(result.verdict).toBe('only_route');
    });

    test('with today’s zone over the limit too, a clean zone far behind is found', async () => {
        world = { alpha: flat(100_000, { deaths: 5 }), beta: lucky(300_000), gamma: flat(60_000), delta: flat(30_000) };
        const result = await route(worn(), limited(75));
        expect(result).toMatchObject({ status: 'done', verdict: 'only_route' });
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
    });

    test('a zone lost at one level only leaves the route there and comes back after it', async () => {
        world.beta = ({ seed, levels }) => ({ xp: 300_000, stuck: seed === 3 && levels.attack === 80 });
        world.gamma = flat(150_000);
        const result = await route(worn(), attackTo(110));
        expect(zonesOf(result.stages)).toEqual(['beta T0', 'gamma T0', 'beta T0']);
        expect(names([result.stages[1]])).not.toContain('beta');
        expect([result.stages[1].fromLevel, result.stages[1].toLevel]).toEqual([70, 90]);
    });

    test('one refused only ten levels on is asked no second time where it was fine', async () => {
        world.beta = ({ seed, levels, tier }) => ({
            xp: 300_000,
            stuck: seed === 3 && tier > 0 && levels.attack === 70,
        });
        world.gamma = flat(150_000);
        const result = await route(
            worn(),
            attackTo(85, {
                places: allPlaces.filter(
                    ({ zoneHrid, difficultyTier }) => zoneHrid !== zone('beta') || difficultyTier === 2
                ),
            })
        );
        expect(zonesOf(result.stages)).toEqual(['gamma T0', 'beta T2']);
        const asked = fought.map((fight) => JSON.stringify(fight));
        expect(new Set(asked).size).toBe(asked.length);
    });

    test('for the most coins too: the zone that pays least and is left alone is found', async () => {
        // Gamma pays a tenth of beta, so nothing was asked about its market; beta is not cleared from 70 on
        world = {
            alpha: flat(30_000, { hides: 5, deaths: 5 }),
            beta: ({ levels }) => ({ xp: 100_000, hides: 50, stuck: levels.attack >= 70 }),
            gamma: flat(150_000, { hides: 5 }),
            delta: flat(40_000, { hides: 5 }),
        };
        const result = await route(worn(), limited(85, { objective: 'coins' }));
        expect(result.status).toBe('done');
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
    });

    test('for the most coins, one the second seed of the first look takes off the list gives way too', async () => {
        world = {
            alpha: flat(100_000, { hides: 5, deaths: 5 }),
            beta: ({ seed }) => ({ xp: 100_000, hides: 50, deaths: seed === 2 ? 3 : 0.7 }),
            gamma: flat(100_000, { hides: 5 }),
            delta: flat(100_000, { hides: 5, deaths: 5 }),
        };
        const result = await route(worn(), limited(75, { objective: 'coins' }));
        expect(result.status).toBe('done');
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
    });

    test('for the most coins, one the second seed finds too slow gives way to the quick one', async () => {
        world = {
            alpha: ({ seed }) => ({ xp: seed === 2 ? 98_000 : 100_500, hides: 40 }),
            beta: flat(200_000, { hides: 10 }),
            gamma: flat(60_000, { hides: 1, deaths: 5 }),
            delta: flat(60_000, { hides: 1, deaths: 5 }),
        };
        const places = allPlaces.filter(({ difficultyTier }) => difficultyTier === 0);
        const result = await route(worn(), limited(75, { objective: 'coins', places, today: null }));
        expect(result.status).toBe('done');
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
    });

    test('for the most coins, a quick zone the fresh seeds clear counts, and the slow one beside it goes', async () => {
        // The first look has beta over the limit, so alpha at 40% of its speed is picked; checked, beta is under it
        world = {
            alpha: flat(80_000, { hides: 20 }),
            beta: ({ seed }) => ({ xp: 200_000, hides: 30, deaths: seed > 2 ? 0.8 : 1.2 }),
            gamma: flat(60_000, { hides: 5 }),
            delta: flat(50_000, { hides: 5 }),
        };
        const result = await route(worn(), limited(75, { objective: 'coins', today: { ...place('beta') } }));
        expect(result.status).toBe('done');
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
    });

    test('a zone the first look loses half way gives way to one far behind it', async () => {
        // No second check is needed for this: beta is not cleared at 70 with any seed, gamma was never asked there
        world = {
            alpha: ({ levels }) => ({ xp: 100_000, stuck: levels.attack >= 70 }),
            beta: ({ levels }) => ({ xp: 300_000, stuck: levels.attack >= 70 }),
            gamma: flat(60_000),
            delta: flat(30_000),
        };
        const result = await route(worn(), attackTo(80));
        expect(result.status).toBe('done');
        expect(result.reached).toBe(80);
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
    });

    test('when every zone is refused, the least deaths named are over the limit', async () => {
        world = Object.fromEntries(ZONES.map((name, index) => [name, lucky(100_000 - 20_000 * index)]));
        const result = await route(worn(), limited(75));
        expect(result).toMatchObject({ status: 'too_deadly', stages: [], verdict: null });
        expect(result.leastDeaths).toBeCloseTo(1.3, 9);
    });

    test('a zone ahead by the first look is checked, and gets the stage, when the pick turned out less', async () => {
        // Beta is the best by the first look and no better than today's by the second
        world.beta = ({ seed }) => ({ xp: seed > 2 ? 100_000 : 130_000 });
        world.gamma = flat(125_000);
        const result = await route(worn(), attackTo(75));
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
        expect(result).toMatchObject({ verdict: 'better', stages: [{ confirmed: true, sure: 'clear' }] });
    });

    test.each([
        ['while the next one is checked', ({ name, seed }) => name === 'gamma' && seed > 2],
        [
            'at a later level of the same check',
            ({ name, seed, levels }) => name === 'beta' && seed > 2 && levels.attack > 60,
        ],
        ['with only one of its two fights in', ({ name, seed }) => name === 'alpha' && seed === 4],
    ])('stopped %s, it is not the choice so far', async (_when, at) => {
        for (const bad of [{ stuck: true }, { deaths: 9 }]) {
            // The last case knows a boss not brought down from one fight; deaths take both
            if (bad.deaths && _when.startsWith('with only')) continue;
            world.beta = ({ seed }) => ({ xp: 300_000, ...(seed > 2 ? bad : {}) });
            world.gamma = flat(150_000);
            const stop = new AbortController();
            const stopping = async (params) => {
                const name = params.zoneHrid.split('/').pop();
                if (at({ name, seed: params.seed, levels: levelsIn(params.playerDTOs[0]) })) {
                    // The others of the batch finish first
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    stop.abort();
                    throw new Error('Simulation canceled.');
                }
                return runSimulation(params);
            };
            const result = await route(worn(), limited(65), { signal: stop.signal }, { runSimulation: stopping });
            expect(result).toMatchObject({ status: 'stopped', verdict: null });
            // Nor is a higher tier of it, which nobody asked with the fresh seeds yet
            const named = result.stages.flatMap((stage) => zonesOf([stage, ...stage.rivals]));
            expect(named.filter((name) => name.startsWith('beta'))).toEqual([]);
        }
    });
});

describe('a zone one unlucky seed puts over the limit', () => {
    const worn = () => account({ worn: piece('basic_attack_charm') });
    const seeds =
        (deaths, xp = 100_000) =>
        ({ seed }) => ({ xp, deaths: deaths[seed - 1] });
    const limited = (level, more = {}) => attackTo(level, { maxDeathsPerHour: 1, places: lowest, ...more });
    const lowest = allPlaces.filter(({ difficultyTier }) => difficultyTier === 0);
    const deadly = flat(100_000, { deaths: 5 });
    const seedsOf = (zoneName) => [...new Set(fought.filter(({ name }) => name === zoneName).map(({ seed }) => seed))];

    test('is fought with the other seeds before the way is given up, and goes by the average', async () => {
        world = { alpha: seeds([1.2, 0.5, 0.6, 0.6]), beta: deadly, gamma: deadly, delta: deadly };
        const result = await route(worn(), limited(75, { today: place('beta') }));
        expect(result).toMatchObject({ status: 'done', verdict: 'only_route' });
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result.stages[0]).toMatchObject({ confirmed: true });
        expect(result.stages[0].deathsPerHour).toBeCloseTo(0.725, 6);
        // One far over the limit costs no more fights
        expect([seedsOf('gamma'), seedsOf('delta')]).toEqual([[1], [1]]);
    });

    test('also once the second check has refused the quicker ones', async () => {
        world = {
            alpha: seeds([1.2, 0.5, 0.6, 0.6]),
            beta: seeds([0.5, 0.5, 3, 3], 120_000),
            gamma: deadly,
            delta: deadly,
        };
        const result = await route(worn(), limited(65, { today: place('gamma') }));
        expect(result.status).toBe('done');
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
    });

    test('at one level on the way only', async () => {
        const at70 = seeds([1.4, 0.5, 0.6, 0.6]);
        world = {
            alpha: ({ seed, levels }) => ({ xp: 100_000, deaths: levels.attack === 70 ? at70({ seed }).deaths : 0.5 }),
            beta: deadly,
            gamma: deadly,
            delta: deadly,
        };
        const result = await route(worn(), limited(85, { today: null }));
        expect(result).toMatchObject({ status: 'done', reached: 85 });
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
    });

    test('over it by the average too: too deadly, and the least is that average', async () => {
        world = { alpha: seeds([1.2, 1.1, 1.3, 1.2]), beta: deadly, gamma: deadly, delta: deadly };
        const result = await route(worn(), limited(75, { today: null }));
        expect(result.status).toBe('too_deadly');
        expect(result.leastDeaths).toBeCloseTo(1.2, 6);
    });

    test('one the second check refused gets no second chance', async () => {
        world = { alpha: seeds([0.2, 0.2, 1.5, 1.5]), beta: deadly, gamma: deadly, delta: deadly };
        const result = await route(worn(), limited(75, { today: null }));
        expect(result).toMatchObject({ status: 'too_deadly', stages: [] });
    });

    test('at another level it has to stand by the second check’s own seeds', async () => {
        // Asked again at the start, where it is over all the same; at 70 it was lucky with the seeds that chose it
        const beta = ({ seed, levels }) => ({
            xp: 120_000,
            deaths: levels.attack < 65 ? 1.2 : levels.attack < 75 ? [0.6, 0.6, 1.3, 1.3][seed - 1] : 0.6,
        });
        world = { alpha: seeds([1.2, 0.5, 0.6, 0.6]), beta, gamma: deadly, delta: deadly };
        const result = await route(worn(), limited(85, { today: null }));
        expect(seedsOf('beta')).toEqual(expect.arrayContaining([1, 2, 3, 4]));
        expect(result).toMatchObject({ status: 'done', reached: 85 });
        expect(zonesOf(result.stages)).toEqual(['alpha T0', 'beta T0']);
        // 1.3 at 70 and 0.6 at 80 by those: under 1 from the middle of level 74 on
        expect(result.stages[1].fromLevel).toBe(74);
    });

    test('three at most, the least deadly first', async () => {
        world = {
            alpha: seeds([1.8, 1.8, 1.8, 1.8]),
            beta: seeds([1.5, 1.5, 1.5, 1.5]),
            gamma: seeds([1.4, 1.4, 1.4, 1.4]),
            delta: seeds([1.6, 1.6, 1.6, 1.6]),
        };
        const result = await route(worn(), limited(65, { today: null }));
        expect(result.status).toBe('too_deadly');
        expect(seedsOf('alpha')).toEqual([1]);
        for (const name of ['beta', 'gamma', 'delta']) expect(seedsOf(name)).toEqual([1, 2, 3, 4]);
    });
});

describe('a rival the fresh seeds put ahead', () => {
    const worn = () => account({ worn: piece('basic_attack_charm') });
    const lowest = allPlaces.filter(({ difficultyTier }) => difficultyTier === 0);
    /** As good as today's zone by the seeds that choose, 4% ahead by those that check */
    const late =
        (more = {}) =>
        ({ seed }) => ({ xp: seed > 2 ? 104_000 : 100_000, ...more });

    test('takes the place of the pick, so staying is not “already the best way”', async () => {
        world = { alpha: flat(100_000), beta: late(), gamma: flat(50_000), delta: flat(50_000) };
        const result = await route(worn(), attackTo(75, { places: lowest }));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.verdict).toBe('better');
        expect(result.hours).toBeCloseTo(result.stay.hours / 1.04, 1);
        expect(result.stages[0].rivals.every(({ behind }) => behind >= 0)).toBe(true);
    });

    test('not one that only the seeds which found it put ahead: it is as good, and staying stays the way', async () => {
        world = { alpha: flat(100_000), beta: flat(100_000), gamma: flat(50_000), delta: flat(50_000) };
        world.beta = ({ seed }) => ({ xp: seed === 3 || seed === 4 ? 104_000 : 100_000 });
        const result = await route(worn(), attackTo(75, { places: lowest }));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result).toMatchObject({ verdict: 'same', stages: [{ sure: 'tied' }] });
        expect(result.stages[0].rivals[0]).toMatchObject({ ...place('beta'), tied: true });
        // Over the deaths limit by the new seeds, it is not even as good
        world.beta = ({ seed }) => ({ xp: seed > 2 ? 104_000 : 100_000, deaths: seed > 4 ? 2 : 0 });
        const deadly = await route(worn(), attackTo(75, { places: lowest, maxDeathsPerHour: 1 }));
        expect(deadly).toMatchObject({ verdict: 'same', stages: [{ sure: 'clear' }] });
        expect(deadly.stages[0].rivals.map(({ zoneHrid }) => zoneHrid)).not.toContain(zone('beta'));
    });

    test('the furthest ahead of several, once a stage', async () => {
        const further = ({ seed }) => ({ xp: seed > 2 ? 108_000 : 100_000 });
        world = { alpha: flat(100_000), beta: late(), gamma: further, delta: flat(50_000) };
        const result = await route(worn(), attackTo(75, { places: lowest }));
        expect(zonesOf(result.stages)).toEqual(['gamma T0']);
    });

    test('not one that is ahead by less than the noise, or over the deaths limit by them', async () => {
        world = { alpha: flat(100_000), beta: late({}), gamma: flat(50_000), delta: flat(50_000) };
        world.beta = ({ seed }) => ({ xp: seed > 2 ? 100_600 : 100_000 });
        const near = await route(worn(), attackTo(75, { places: lowest }));
        expect(near).toMatchObject({ verdict: 'same' });
        expect(zonesOf(near.stages)).toEqual(['alpha T0']);
        world.beta = ({ seed }) => ({ ...late()({ seed }), deaths: seed > 2 ? 2 : 0 });
        const over = await route(worn(), attackTo(75, { places: lowest, maxDeathsPerHour: 1 }));
        expect(over).toMatchObject({ verdict: 'same' });
        expect(zonesOf(over.stages)).toEqual(['alpha T0']);
    });

    test('for the most coins too, but not one too slow for that goal', async () => {
        const coins = { objective: 'coins', places: lowest };
        world = { alpha: flat(100_000, { hides: 20 }), beta: flat(100_000), gamma: flat(50_000), delta: flat(50_000) };
        world.beta = ({ seed }) => ({ xp: 100_000, hides: seed > 2 ? 22 : 20 });
        const result = await route(worn(), attackTo(75, coins));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.verdict).toBe('better');
        world.beta = ({ seed }) => ({ xp: seed > 2 ? 45_000 : 55_000, hides: seed > 2 ? 22 : 20 });
        const slow = await route(worn(), attackTo(75, coins));
        expect(zonesOf(slow.stages)).toEqual(['alpha T0']);
    });
});

describe('every way it can end', () => {
    test('already there', async () => {
        for (const goal of [{ skillHrid: skill('attack'), level: 60 }, { combatLevel: 10 }]) {
            const result = await route(account(), { ...attackTo(0), goal });
            expect(result).toMatchObject({ status: 'reached', stages: [], hours: 0, verdict: null });
        }
        expect(fought).toEqual([]);
    });

    test('up to the last level, and past it', async () => {
        const last = await route(account({ level: 198 }), attackTo(200));
        expect(last).toMatchObject({ status: 'done', reached: 200 });
        fought = [];
        expect(await route(account({ level: 198 }), attackTo(201))).toMatchObject({ status: 'above_cap', cap: 200 });
        const most = await route(account(), { ...attackTo(0), goal: { combatLevel: 500 } });
        expect(most).toMatchObject({ status: 'above_cap', cap: 200, stages: [] });
        expect(fought).toEqual([]);
    });

    test('a skill at the cap takes no more, and the others go on', async () => {
        const result = await route(
            account({ levels: { melee: 200, attack: 150 }, worn: piece('basic_attack_charm') }),
            attackTo(160)
        );
        expect(result).toMatchObject({ status: 'done', reached: 160 });
        expect(result.stages[0].to[skill('melee')]).toBe(200);
    });

    test('nothing this weapon and these charms train', async () => {
        const magic = { goal: { skillHrid: skill('magic'), level: 61 } };
        const items = [{ ...piece('basic_magic_charm'), count: 1 }];
        const result = await route(account({ items }), attackTo(0, { ...magic, charms: [piece('basic_magic_charm')] }));
        expect(result).toMatchObject({ status: 'not_trained', stages: [], verdict: null });
    });

    test('nothing clears, at any level or at these', async () => {
        for (const name of ZONES) world[name] = flat(5000, { stuck: true });
        expect(await route(account(), attackTo(66))).toMatchObject({
            status: 'nothing_clears',
            stages: [],
            reached: 60,
        });
        // The fighter that may wear every charm clears them; this one does not
        for (const name of ZONES) world[name] = ({ levels }) => ({ xp: 5000, stuck: levels.attack < 200 });
        const result = await route(account(), attackTo(66));
        expect(result).toMatchObject({ status: 'nothing_clears', stages: [], hours: 0, reached: 60, plan: null });
        expect(result.notOffered.zones.cannotClear.length).toBeGreaterThan(3);
    });

    test('a zone lost half way keeps the stages up to there', async () => {
        for (const name of ZONES) world[name] = ({ levels }) => ({ xp: 50_000, stuck: levels.attack > 75 });
        world.alpha = ({ levels }) => ({ xp: 100_000, stuck: levels.attack > 75 && levels.attack < 200 });
        const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(90));
        expect(result.status).toBe('nothing_clears');
        expect(result.reached).toBe(70);
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result.stages[0]).toMatchObject({ fromLevel: 60, toLevel: 70, confirmed: true });
        expect(result).toMatchObject({ verdict: null, plan: null });
    });

    test('every zone over the player’s deaths', async () => {
        for (const name of ZONES) world[name] = flat(50_000, { deaths: name === 'beta' ? 4 : 8 });
        const result = await route(account(), attackTo(66, { maxDeathsPerHour: 2 }));
        expect(result).toMatchObject({ status: 'too_deadly', leastDeaths: 4, stages: [], verdict: null });
    });

    test('every fight failing', async () => {
        for (const name of ZONES) world[name] = flat(0, { fails: 'no worker' });
        expect(await route(account(), attackTo(66))).toMatchObject({
            status: 'failed',
            reason: 'no worker',
            stages: [],
        });
    });

    test('one zone only', async () => {
        const result = await route(account(), attackTo(75, { places: [place('alpha')] }));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result).toMatchObject({ status: 'done', verdict: 'same' });
        expect(result.stages[0].rivals).toEqual([]);
    });

    test.each([
        ['charms', 1],
        ['zones', 12],
        ['confirm', null],
        ['stay', null],
    ])('stopped in the %s part, it says what it finished', async (phase, after) => {
        world.beta = ({ levels }) => ({ xp: 90_000 + 2000 * (levels.attack - 60) });
        const stop = new AbortController();
        // The two last parts are found by what is asked in them
        const onProgress = (at) => {
            if (at.phase === phase && (after === null || at.fights >= after)) stop.abort();
        };
        const state = account({
            worn: piece('basic_attack_charm'),
            items: [{ ...piece('basic_attack_charm', 9), count: 1 }],
        });
        const result = await route(state, attackTo(80, { charms: [piece('basic_attack_charm', 9)] }), {
            signal: stop.signal,
            onProgress,
        });
        expect(result).toMatchObject({ status: 'stopped', stoppedIn: phase, verdict: null, plan: null });
        expect(result.looked.fights).toBeGreaterThan(0);
        if (phase === 'charms') expect(result.stages).toEqual([]);
        if (phase === 'confirm') expect(result.stages.every((stage) => stage.confirmed === false)).toBe(true);
        if (phase === 'stay') expect(result.stages.every((stage) => stage.confirmed)).toBe(true);
        if (phase === 'confirm' || phase === 'stay') expect(result.reached).toBe(80);
        expect(result.stay).toBeNull();
    });

    test('stopped part way along, the stages reach the last point that was looked at', async () => {
        const stop = new AbortController();
        const onProgress = ({ phase, point }) => phase === 'zones' && point === 2 && stop.abort();
        const result = await route(account({ worn: piece('basic_attack_charm') }), attackTo(90), {
            signal: stop.signal,
            onProgress,
        });
        expect(result).toMatchObject({ status: 'stopped', stoppedIn: 'zones', reached: 70 });
        expect(result.stages).toHaveLength(1);
        expect(result.stages[0]).toMatchObject({ toLevel: 70, confirmed: false });
    });

    test('stopped before it began, nothing is simulated', async () => {
        const result = await route(account(), attackTo(66), { signal: AbortSignal.abort() });
        expect(result).toMatchObject({ status: 'stopped', stages: [], verdict: null });
        expect(fought).toEqual([]);
    });

    test('another character logged in: nothing of the first one is given', async () => {
        const onProgress = ({ phase }) => {
            if (phase === 'confirm') dataManager.currentCharacterId = 8;
        };
        const result = await route(account(), attackTo(66), { onProgress });
        const nothing = { status: 'character_changed', stages: [], verdict: null, plan: null };
        expect(result).toEqual(nothing);

        // While the last market volume is looked up, with no fight after it
        dataManager.currentCharacterId = 7;
        let calls = 0;
        let last = Infinity;
        const capProfitRate = async ({ goldPerHour }) => {
            if (++calls === last) dataManager.currentCharacterId = 8;
            return { goldPerHour, capped: false };
        };
        expect((await route(account(), attackTo(66), {}, { capProfitRate })).status).toBe('done');
        [last, calls] = [calls, 0];
        expect(await route(account(), attackTo(66), {}, { capProfitRate })).toEqual(nothing);
        expect(calls).toBe(last);
    });

    test('a request that makes no sense is refused before anything runs', async () => {
        const bad = [
            { goal: {} },
            { goal: { skillHrid: '/skills/milking', level: 70 } },
            { goal: { skillHrid: skill('attack'), level: 70.5 } },
            { objective: 'loot' },
            { maxDeathsPerHour: -1 },
            { maxDeathsPerHour: NaN },
        ];
        for (const more of bad) await expect(route(account(), attackTo(70, more))).rejects.toThrow(RangeError);
        await expect(route(account(), attackTo(70), { hours: 50 })).rejects.toThrow(RangeError);
        await expect(route(account(), attackTo(70), { seeds: [1] })).rejects.toThrow(RangeError);
        await expect(route(account(), attackTo(70), { confirmSeeds: [2, 3] })).rejects.toThrow(RangeError);
        await expect(route(account({ combat: null }), attackTo(70))).rejects.toMatchObject({ problem: 'fighter' });
        expect(fought).toEqual([]);
    });
});

describe('charms', () => {
    const offer = (name, level, ask) => {
        io.prices[`${item(name)}|${level}`] = { ask, bid: ask * 0.9 };
        io.market[item(name)] = { ...io.market[item(name)], [level]: {} };
    };

    test('one that asks for a level reached half way is put on at that level', async () => {
        const charms = [piece('expert_attack_charm', 5)];
        const items = charms.map((each) => ({ ...each, count: 1 }));
        const worn = piece('basic_attack_charm');
        const result = await route(account({ worn, items }), attackTo(85, { charms }));
        expect(result.stages.map((stage) => [stage.charm.itemHrid, stage.fromLevel, stage.toLevel])).toEqual([
            [item('basic_attack_charm'), 60, 75],
            [item('expert_attack_charm'), 75, 85],
        ]);
        expect(result.charms.map(({ owned, cost, fromLevel }) => [owned, cost, fromLevel])).toEqual([
            [true, 0, 60],
            [true, 0, 75],
        ]);
        const hours = ([from, to], shares) => (TABLE[to] - TABLE[from]) / (100_000 * shares.attack);
        expect(result.hours).toBeCloseTo(hours([60, 75], sharesOf(worn)) + hours([75, 85], sharesOf(charms[0])), 6);
        // The same zone all along, so what it gains is the charm's
        expect(result.sameZone.hours).toBeCloseTo(result.hours, 6);
    });

    test('one not owned carries its cost and what it saves, the cheapest of those as good', async () => {
        offer('advanced_attack_charm', 0, 400_000);
        offer('advanced_attack_charm', 5, 900_000);
        offer('advanced_attack_charm', 10, 90_000_000);
        const state = account({ coins: 1_000_000 });
        const result = await route(state, attackTo(75, { charms: undefined }));
        expect(result.charms).toHaveLength(1);
        expect(result.charms[0]).toMatchObject({ piece: piece('advanced_attack_charm', 5), owned: false });
        expect(result.charms[0].cost).toBeGreaterThanOrEqual(800_000);
        expect(result.charms[0].cost).toBeLessThanOrEqual(1_000_000);
        expect(result.charmCost).toBe(result.charms[0].cost);
        expect(result.stages[0].charmOwned).toBe(false);
        const without = (TABLE[75] - TABLE[60]) / (100_000 * sharesOf().attack);
        expect(result.hours + result.charms[0].savesHours).toBeCloseTo(without, 4);
        expect(result.notOffered.charms).toContainEqual(
            expect.objectContaining({ itemHrid: item('expert_attack_charm'), why: 'no_price' })
        );
    });

    test('without the coins, or for the most coins, nothing is bought, and both say so', async () => {
        offer('advanced_attack_charm', 5, 900_000);
        const poor = await route(account({ coins: 4000 }), attackTo(75, { charms: undefined }));
        expect(poor.charmCost).toBe(0);
        const why = (result, name) => result.notOffered.charms.find((each) => each.itemHrid === item(name))?.why;
        expect(why(poor, 'advanced_attack_charm')).toBe('coins');
        const saver = await route(
            account({ coins: 9_000_000 }),
            attackTo(75, { charms: undefined, objective: 'coins' })
        );
        expect(saver.charmCost).toBe(0);
        expect(why(saver, 'advanced_attack_charm')).toBe('not_bought');
    });

    test('one the budget holds alone, but not after an earlier purchase, is named too', async () => {
        offer('advanced_attack_charm', 5, 900_000);
        offer('expert_attack_charm', 5, 900_000);
        const state = account({ coins: 9_000_000 });
        const result = await route(state, attackTo(90, { charms: undefined, charmBudget: 1_000_000 }));
        const expert = result.notOffered.charms.filter((each) => each.itemHrid === item('expert_attack_charm'));
        expect(expert).toEqual([{ ...piece('expert_attack_charm', 5), why: 'budget', after: true, cost: 900_000 }]);
        const both = await route(state, attackTo(90, { charms: undefined, charmBudget: 2_000_000 }));
        expect(both.notOffered.charms.filter((each) => each.after)).toEqual([]);
    });

    test('a charm over the budget is not bought and says so; no budget given is all the coins', async () => {
        offer('advanced_attack_charm', 5, 900_000);
        const state = account({ coins: 9_000_000 });
        const ask = (charmBudget) => route(state, attackTo(75, { charms: undefined, charmBudget }));
        const why = (result) =>
            result.notOffered.charms.find((each) => each.itemHrid === item('advanced_attack_charm'))?.why;
        const none = await ask(0);
        expect(none.charmCost).toBe(0);
        expect(why(none)).toBe('budget');
        // The shop's 5,000 trainee charm fits this budget, the dearer one does not
        const some = await ask(500_000);
        expect(some.charms.map(({ piece: bought }) => bought.itemHrid)).toEqual([item('trainee_attack_charm')]);
        expect(some.charmCost).toBe(5000);
        expect(why(some)).toBe('budget');
        for (const budget of [undefined, null, 2_000_000]) {
            const bought = await ask(budget);
            expect(bought.charmCost).toBeGreaterThan(0);
            expect(why(bought)).toBeUndefined();
        }
        // Over the coins is said first: the budget is not what is in the way
        const poor = await route(account({ coins: 4000 }), attackTo(75, { charms: undefined, charmBudget: 500_000 }));
        expect(why(poor)).toBe('coins');
        await expect(ask(-1)).rejects.toThrow(RangeError);
    });

    test('the best of those held is used, one of another skill and one that changes the fight are not', async () => {
        const items = [
            { ...piece('basic_attack_charm', 3), count: 3 },
            { ...piece('basic_attack_charm', 8), count: 1 },
            { ...piece('basic_attack_charm', 12), count: 0 },
            { ...piece('sharp_attack_charm', 0), count: 1 },
            { ...piece('mayhem_flail', 2), count: 4 },
        ];
        const result = await route(account({ items }), attackTo(66, { charms: undefined }));
        expect(result.stages[0]).toMatchObject({ charm: piece('basic_attack_charm', 8), charmOwned: true });
        expect(result.charmCost).toBe(0);
        const refused = result.notOffered.charms;
        expect(refused).toContainEqual(
            expect.objectContaining({ ...piece('sharp_attack_charm'), why: 'changes_fight' })
        );
        expect(refused.some(({ itemHrid }) => /flail|magic|basic_attack/.test(itemHrid))).toBe(false);
    });

    test.each(['standard', 'ironcow'])('a %s login, its charms found by the route itself', async (gameMode) => {
        const clientData = {
            ...ACCOUNT_CLIENT_DATA,
            ...CLIENT,
            houseRoomDetailMap: ACCOUNT_CLIENT_DATA.houseRoomDetailMap,
            actionDetailMap: { ...ACCOUNT_CLIENT_DATA.actionDetailMap, ...CLIENT.actionDetailMap },
            itemDetailMap: { ...ACCOUNT_CLIENT_DATA.itemDetailMap, ...CLIENT.itemDetailMap },
        };
        const base = buildInitCharacterData();
        const data = buildInitCharacterData({
            character: { id: WIRE_ID, name: 'Player01', gameMode },
            characterSkills: base.characterSkills.map((row) =>
                NAMES.includes(row.skillHrid.split('/').pop()) ? { ...row, level: 60, experience: TABLE[60] + 5 } : row
            ),
            characterItems: [
                ...base.characterItems,
                itemRow('mayhem_flail', { enhancementLevel: 7 }),
                itemRow('basic_attack_charm', { enhancementLevel: 2 }),
                itemRow('basic_attack_charm', { enhancementLevel: 6, count: 3 }),
            ],
            characterLoadoutMap: {
                20: loadoutRow(
                    'Flail',
                    COMBAT,
                    { two_hand: ['mayhem_flail'], charm: ['basic_attack_charm', 2] },
                    {
                        useExactEnhancement: true,
                        abilityMap: { 2: '/abilities/fracturing_impact' },
                    }
                ),
            },
        });
        const state = stateFromWire(data, undefined, { clientData });
        dataManager.initClientData = clientData;
        dataManager.characterData = data;
        dataManager.currentCharacterId = WIRE_ID;
        offer('advanced_attack_charm', 5, 1_000_000);
        const result = await route(state, attackTo(75, { charms: undefined }));
        expect(result).toMatchObject({ status: 'done', reached: 75 });
        const [bought] = result.charms;
        if (gameMode === 'standard') {
            expect(bought).toMatchObject({ piece: piece('advanced_attack_charm', 5), owned: false });
            expect(result.charmCost).toBeGreaterThan(0);
        } else {
            // No market for it: the best of the three held
            expect(bought).toMatchObject({ piece: piece('basic_attack_charm', 6), owned: true, cost: 0 });
            expect(result.charmCost).toBe(0);
        }
        expect(result.stay.charm).toMatchObject(piece('basic_attack_charm', 2));
    });

    test('one whose own fight fails is named with why, and the others go on', async () => {
        // The one worn raises all XP, so each of the others takes a fight of its own
        const client = structuredClone(CLIENT);
        client.itemDetailMap[item('basic_attack_charm')].equipmentDetail.combatStats.combatExperience = 0.1;
        dataManager.initClientData = client;
        const failing = async (params) => {
            const { hrid } = params.playerDTOs[0].equipment['/equipment_types/charm'] ?? {};
            if (hrid === item('advanced_attack_charm')) throw new Error('worker lost');
            return runSimulation(params);
        };
        const state = account({
            worn: piece('basic_attack_charm'),
            items: [{ ...piece('advanced_attack_charm'), count: 1 }],
        });
        const request = attackTo(66, { charms: undefined });
        const result = await route(state, request, { gameData: client }, { runSimulation: failing });
        expect(result.status).toBe('done');
        expect(result.notOffered.charms).toContainEqual({
            ...piece('advanced_attack_charm'),
            why: 'failed',
            reason: 'worker lost',
        });
    });

    test('an Iron Cow buys from the shop alone', async () => {
        offer('advanced_attack_charm', 5, 1000);
        dataManager.characterData.character.gameMode = 'ironcow';
        const state = account({ coins: 9_000_000, gameMode: 'ironcow' });
        const result = await route(state, attackTo(75, { charms: undefined }));
        expect(result.charms.map(({ piece: put, cost }) => [put, cost])).toEqual([
            [piece('trainee_attack_charm'), 5000],
        ]);
        expect(result.notOffered.charms).toContainEqual(
            expect.objectContaining({ itemHrid: item('advanced_attack_charm'), why: 'no_price' })
        );
    });
});

describe('the most coins on the way', () => {
    const coins = (level, more = {}) => attackTo(level, { objective: 'coins', ...more });

    test('the zone that pays best among those not much slower than the quickest', async () => {
        world.beta = flat(80_000, { hides: 30 });
        world.gamma = flat(45_000, { hides: 90 });
        const result = await route(account(), coins(66));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        // Gamma pays three times as much and is too slow to stand beside it
        expect(result.stages[0].sure).toBe('clear');
        expect(result.stages[0].rivals.some(({ zoneHrid }) => zoneHrid === zone('gamma'))).toBe(false);
        // Also when the quickest sets the pace with its coins not looked up, being far from the best
        const sold = await route(account(), coins(66, { today: place('beta') }));
        expect(sold.verdict).toBe('same');
        expect(sold.stages[0].rivals.some(({ zoneHrid }) => zoneHrid === zone('gamma'))).toBe(false);
        expect(result.stages[0].coins).toMatchObject({ known: true, unpriced: [], limitedBy: [] });
        expect(result.coins.perHour).toBeCloseTo(3 * result.stay.coins.perHour, 6);
        expect(result.coins.total).toBeCloseTo(result.coins.perHour * result.hours, 3);
        expect(result.verdict).toBe('better');
    });

    test('a zone of today that pays more but is far slower is not left for less', async () => {
        world.gamma = flat(20_000, { hides: 90 });
        const result = await route(account(), coins(66, { today: place('gamma') }));
        expect(zonesOf(result.stages)).not.toEqual(['gamma T0']);
        expect(result).toMatchObject({ verdict: 'worse', plan: 'stay' });
    });

    test('a drop without a price makes the coins unknown, not smaller', async () => {
        world.beta = flat(80_000, { hides: 1000 });
        delete io.prices[`${item('beta_hide')}|0`];
        const result = await route(account(), coins(66));
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result.notOffered.zones.unpriced).toContainEqual({ ...place('beta', 2), items: [item('beta_hide')] });
        // The quickest does not need its coins known; what it makes stays unknown
        world.beta = flat(300_000, { hides: 1000 });
        const quick = await route(account(), attackTo(66));
        expect(zonesOf(quick.stages)).toEqual(['beta T0']);
        expect(quick.stages[0].coins).toMatchObject({
            known: false,
            total: null,
            perHour: null,
            unpriced: [item('beta_hide')],
        });
        expect(quick.coins).toMatchObject({ known: false, total: null });
    });

    test('everything unpriced', async () => {
        io.prices = {};
        const result = await route(account(), coins(66));
        expect(result).toMatchObject({ status: 'unpriced', stages: [], verdict: null });
        expect(result.unpriced).toContain(item('alpha_hide'));
        const fastest = await route(account(), attackTo(66));
        expect(fastest).toMatchObject({ status: 'done', coins: { known: false, total: null } });
    });

    test('today’s zone without a price leaves nothing to compare with', async () => {
        delete io.prices[`${item('alpha_hide')}|0`];
        const result = await route(account(), coins(66));
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.stay.coins).toMatchObject({ known: false, perHour: null });
        expect(result).toMatchObject({ verdict: 'stay_unknown', plan: null });
    });

    test('what the market does not take of a drop is not counted, and the drop is named', async () => {
        world.beta = flat(80_000, { hides: 30 });
        // Ten beta hides an hour are all that sell; nobody knows how many alpha hides do
        const capProfitRate = async ({ goldPerHour, sells: [{ itemHrid, unitsPerHour }] }) => {
            if (itemHrid === item('alpha_hide')) return { goldPerHour, capped: false, unmeasured: [{ itemHrid }] };
            const part = itemHrid === item('beta_hide') ? Math.min(1, 10 / unitsPerHour) : 1;
            return { goldPerHour: goldPerHour * part, capped: part < 1 };
        };
        const result = await route(account(), coins(66), {}, { capProfitRate });
        // Held to ten an hour it pays what alpha does, so there is no reason to move
        expect(zonesOf(result.stages)).toEqual(['alpha T0']);
        expect(result.stages[0].coins.unmeasured).toEqual([item('alpha_hide')]);
        const there = await route(account(), coins(66, { today: place('beta') }), {}, { capProfitRate });
        expect(there.stages[0].coins.limitedBy).toEqual([item('beta_hide')]);
        expect(there.coins.perHour).toBeCloseTo(result.coins.perHour, 6);
        const quick = await route(
            account(),
            attackTo(66, { today: place('beta'), places: [place('beta')] }),
            {},
            {
                capProfitRate,
            }
        );
        expect(quick.coins.perHour).toBeCloseTo(result.coins.perHour, 6);
    });
});

describe('coins that cannot be compared', () => {
    const coins = (more = {}) => attackTo(66, { objective: 'coins', ...more });
    /** A chest `zone` drops one of a kill, holding a hide and what nothing prices */
    const withChest = (...names) => {
        const client = structuredClone(CLIENT);
        client.itemDetailMap[item('chest')] = { hrid: item('chest'), name: 'Chest', isOpenable: true };
        client.itemDetailMap[item('mystery')] = { hrid: item('mystery'), name: 'Mystery', isTradable: true };
        const holds = (name) => ({ itemHrid: item(name), dropRate: 1, minCount: 1, maxCount: 1 });
        client.openableLootDropMap = { [item('chest')]: [holds('delta_hide'), holds('mystery')] };
        for (const name of names) {
            client.combatMonsterDetailMap[`/monsters/${name}`].dropTable.push({
                ...holds('chest'),
                minDifficultyTier: 0,
            });
        }
        dataManager.initClientData = client;
        return client;
    };

    test('a chest with an unpriced content where the player stays: more coins elsewhere is not proved', async () => {
        world.alpha = flat(100_000, { hides: 10 });
        world.beta = flat(100_000, { hides: 40 });
        const gameData = withChest('alpha');
        const result = await route(account(), coins(), { gameData });
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result.stay.coins.partial).toEqual([item('chest')]);
        expect(result).toMatchObject({ verdict: 'not_comparable', plan: null });
        expect(result.unsure).toEqual([{ why: 'partial', side: 'stay', items: [item('chest')] }]);
    });

    test('the same chest on the route’s side only adds to a lead', async () => {
        world.beta = flat(100_000, { hides: 40 });
        const result = await route(account(), coins(), { gameData: withChest('beta') });
        expect(result).toMatchObject({ verdict: 'better', unsure: [] });
        expect(result.coins.partial).toEqual([item('chest')]);
        // The player's zone pays more by what is known, and the chest might make up for it
        world.beta = flat(20_000, { hides: 90 });
        const worse = await route(account(), coins({ today: place('beta') }), { gameData: withChest('alpha') });
        expect(zonesOf(worse.stages)).toEqual(['alpha T0']);
        expect(worse).toMatchObject({ verdict: 'not_comparable', plan: null });
    });

    test('the chest on both sides: what is in it counts for the side that gets more of them', async () => {
        world.beta = flat(100_000, { hides: 40 });
        const more = await route(account(), coins(), { gameData: withChest('alpha', 'beta') });
        expect(more).toMatchObject({ verdict: 'better', unsure: [] });
    });

    const market =
        (known) =>
        async ({ goldPerHour, sells: [{ itemHrid }] }) =>
            known.includes(itemHrid)
                ? { goldPerHour, capped: false }
                : { goldPerHour, capped: false, unmeasured: [{ itemHrid }] };

    test('a drop whose market nobody measured, on the route only: the lead may not be there', async () => {
        world.beta = flat(100_000, { hides: 15 });
        const capProfitRate = market([item('alpha_hide')]);
        const result = await route(account(), coins(), {}, { capProfitRate });
        expect(zonesOf(result.stages)).toEqual(['beta T0']);
        expect(result).toMatchObject({ verdict: 'not_comparable', plan: null });
        expect(result.unsure).toEqual([{ why: 'unmeasured', side: 'route', items: [item('beta_hide')] }]);
    });

    test('on the player’s side only it can only make staying worse', async () => {
        world.beta = flat(100_000, { hides: 15 });
        const capProfitRate = market([item('beta_hide')]);
        const result = await route(account(), coins(), {}, { capProfitRate });
        expect(result).toMatchObject({ verdict: 'better', unsure: [] });
        expect(result.stay.coins.unmeasured).toEqual([item('alpha_hide')]);
    });

    test('more of the one drop nobody measured, however little, is all the lead there is', async () => {
        const client = structuredClone(CLIENT);
        client.combatMonsterDetailMap['/monsters/beta'].dropTable[0].itemHrid = item('alpha_hide');
        dataManager.initClientData = client;
        world.alpha = flat(100_000, { hides: 100 });
        for (const hides of [102, 104, 106]) {
            world.beta = flat(100_000, { hides });
            const result = await route(account(), coins(), { gameData: client }, { capProfitRate: market([]) });
            expect(zonesOf(result.stages)).toEqual(['beta T0']);
            expect(result).toMatchObject({ verdict: 'not_comparable', plan: null });
            expect(result.unsure).toEqual([{ why: 'unmeasured', side: 'both', items: [item('alpha_hide')] }]);
        }
    });

    test('a small unmeasured drop beside a large lead does not take the verdict away', async () => {
        world.beta = flat(100_000, { hides: 90 });
        const client = structuredClone(CLIENT);
        client.combatMonsterDetailMap['/monsters/beta'].dropTable.push({
            itemHrid: item('delta_hide'),
            dropRate: 0.01,
            minCount: 1,
            maxCount: 1,
            minDifficultyTier: 0,
        });
        dataManager.initClientData = client;
        const capProfitRate = market([item('alpha_hide'), item('beta_hide')]);
        const result = await route(account(), coins(), { gameData: client }, { capProfitRate });
        expect(result.coins.unmeasured).toEqual([item('delta_hide')]);
        expect(result).toMatchObject({ verdict: 'better', unsure: [] });
    });

    test('an estimated price of food counts for what the route eats more of it', async () => {
        const eats = (perHour) => async (params) => {
            const result = await runSimulation(params);
            const count = perHour[params.zoneHrid.split('/').pop()] * params.hours;
            return { ...result, consumablesUsed: { player1: { [item('stew')]: count } } };
        };
        world.beta = flat(100_000, { hides: 15 });
        // No order for it either way: the game's own value stands in
        vi.spyOn(dataManager, 'getMarketItemValues').mockReturnValue({
            marketValuesVersion: 1,
            marketItemValues: { [item('stew')]: { 0: 100 } },
        });
        _resetMarketValues();
        const near = await route(
            account(),
            coins(),
            {},
            { runSimulation: eats({ alpha: 10, beta: 11, gamma: 10, delta: 10 }) }
        );
        expect(near.stay.coins.estimated).toEqual([item('stew')]);
        expect(near).toMatchObject({ verdict: 'better', unsure: [] });
        world.beta = flat(100_000, { hides: 20 });
        const far = await route(
            account(),
            coins(),
            {},
            { runSimulation: eats({ alpha: 10, beta: 70, gamma: 10, delta: 10 }) }
        );
        expect(zonesOf(far.stages)).toEqual(['beta T0']);
        expect(far).toMatchObject({ verdict: 'not_comparable' });
        expect(far.unsure).toEqual([{ why: 'estimated', side: 'both', items: [item('stew')] }]);
    });

    test('staying carries every mark of its coins, for either goal', async () => {
        const capProfitRate = async ({ goldPerHour }) => ({ goldPerHour: goldPerHour / 2, capped: true });
        world.beta = flat(200_000, { hides: 10 });
        const result = await route(account(), attackTo(66), { gameData: withChest('alpha') }, { capProfitRate });
        expect(result.stay.coins).toMatchObject({
            unpriced: [],
            partial: [item('chest')],
            estimated: [],
            limitedBy: expect.arrayContaining([item('alpha_hide')]),
            unmeasured: [],
            valuedAt: null,
        });
        delete io.prices[`${item('alpha_hide')}|0`];
        const unknown = await route(account(), attackTo(66));
        expect(unknown.stay.coins).toMatchObject({ known: false, unpriced: [item('alpha_hide')] });
    });
});

describe('what the route rests on', () => {
    test('a character read again unchanged needs no new fight; new gear, buffs or levels do', async () => {
        const kept = new Map();
        const state = account();
        const first = await route(state, attackTo(66), { kept });
        expect(first.looked.fights).toBe(fought.length);
        fought = [];
        const again = await route({ ...state, takenAt: state.takenAt + 5000 }, attackTo(66), { kept });
        expect(fought).toEqual([]);
        expect(again.looked).toMatchObject({ fights: 0, reused: first.looked.fights });
        expect(first.looked.reused).toBe(0);
        expect(again.stages).toEqual(first.stages);
        const buffed = { ...state, ambient: { ...state.ambient, guildBuffs: { [COMBAT]: [{ typeHrid: '/x' }] } } };
        await route(buffed, attackTo(66), { kept });
        expect(fought.length).toBeGreaterThan(5);
        fought = [];
        await route(account({ level: 61 }), attackTo(66), { kept });
        expect(fought.length).toBeGreaterThan(5);
    });

    test('it tells an old route, other gear and another character; levels gained are not other gear', async () => {
        const state = account();
        const result = await route(state, attackTo(66));
        const later = { ...account({ level: 63 }), takenAt: state.takenAt + 1000 };
        const hour = 3600_000;
        expect(routeAge(result, later, state.takenAt + hour)).toEqual({
            ageMs: hour,
            stale: false,
            otherGear: false,
            otherCharacter: false,
            passed: null,
        });
        expect(routeAge(result, account({ level: 66 }), state.takenAt).passed).toBe('goal');
        const two = { ...result, stages: [{ ...result.stages[0], toLevel: 63 }] };
        expect(routeAge(two, later, state.takenAt).passed).toBe('first');
        // A part of a combat-level way that starts and ends on one level is past when what it raises is
        const combat = {
            basis: result.basis,
            goal: { combatLevel: 200 },
            stages: [{ fromLevel: 1, toLevel: 1, from: { [skill('attack')]: 60 }, to: { [skill('attack')]: 64 } }],
        };
        expect(routeAge(combat, later, state.takenAt).passed).toBeNull();
        expect(routeAge(combat, account({ level: 64 }), state.takenAt).passed).toBe('first');
        expect(routeAge(result, later, state.takenAt + 7 * 24 * hour).stale).toBe(true);
        expect(routeAge(result, account({ worn: piece('basic_attack_charm') }), state.takenAt).otherGear).toBe(true);
        expect(routeAge(result, { ...later, characterId: 8 }, state.takenAt).otherCharacter).toBe(true);
    });

    test('following the route is not other gear: starting the fight, its charms, levels, food running out', async () => {
        const items = [{ ...piece('basic_attack_charm'), count: 1 }];
        const idle = account({ items });
        const loadout = { ...idle.combat, from: 'loadout:12' };
        const kit = { ...idle.kits[COMBAT], from: 'loadout:12', drinks: [item('coffee'), null, null] };
        const read = { ...idle, combat: loadout, kits: { [COMBAT]: kit } };
        const result = await route(read, attackTo(66, { charms: undefined }));
        expect(result.charms.map((charm) => charm.piece)).toEqual([piece('basic_attack_charm')]);
        const other = (state) => routeAge(result, state, idle.takenAt).otherGear;
        expect(other(read)).toBe(false);
        expect(other(idle)).toBe(false);
        expect(other(account({ items, worn: piece('basic_attack_charm') }))).toBe(false);
        const leveled = account({ items, level: 63 });
        leveled.combat.abilities[0].level += 2;
        expect(other(leveled)).toBe(false);
        // What fights is another matter
        expect(other(account({ items, worn: piece('basic_attack_charm', 3) }))).toBe(true);
        expect(other(account({ items, worn: piece('basic_defense_charm') }))).toBe(true);
        const book = account({ items });
        book.combat.abilities[0].level += 30;
        expect(other(book)).toBe(true);
        const fed = account({ items });
        fed.combat.food = [{ hrid: item('cake'), triggers: null }, null, null];
        expect(other(fed)).toBe(true);
        const armed = account({ items });
        armed.kits[COMBAT].equipment['/item_locations/two_hand'] = piece('mayhem_flail', 9);
        expect(other(armed)).toBe(true);
    });

    test('pieces of the loadout that are not owned, what stands in, and food out of stock are named', async () => {
        const state = account({ items: [{ ...piece('cake'), count: 3 }] });
        const [head, hands] = ['/item_locations/head', '/item_locations/hands'];
        Object.assign(state.kits[COMBAT], {
            from: 'loadout:12',
            missing: [
                { slot: head, ...piece('red_hat', 10) },
                { slot: hands, ...piece('blue_gloves', 5) },
            ],
            missingDrinks: [item('coffee')],
        });
        state.kits[COMBAT].equipment[head] = piece('old_hat', 2);
        const slotted = (name) => ({ hrid: item(name), triggers: null });
        state.combat.food = [slotted('cake'), slotted('stew'), null];
        state.combat.drinks = [slotted('coffee'), null, null];
        const result = await route(state, attackTo(66));
        expect(result.kit).toEqual({
            missing: [
                { slot: head, wanted: piece('red_hat', 10), instead: piece('old_hat', 2) },
                { slot: hands, wanted: piece('blue_gloves', 5), instead: null },
            ],
            outOfStock: [item('stew'), item('coffee')],
        });
        expect((await route(account(), attackTo(66))).kit).toEqual({ missing: [], outOfStock: [] });
    });

    test('buffs that end before the route does are named', async () => {
        const state = account();
        const row = (hours, actionTypes) => ({ what: 'a', endsAt: state.takenAt + hours * 3600_000, actionTypes });
        state.ambient.expiring = [row(0.01, null), row(1e6, null), row(0.01, ['/action_types/milking'])];
        const result = await route(state, attackTo(66));
        expect(result.endingBuffs).toEqual([row(0.01, null)]);
    });

    test('the state and the request are not changed', async () => {
        const freeze = (value) => {
            if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(freeze);
            return value;
        };
        const state = freeze(account({ worn: piece('basic_attack_charm') }));
        const result = await route(state, freeze(attackTo(75)));
        expect(result.status).toBe('done');
    });
});

test('on the real engine, a route is what the engine’s own fights come to', async () => {
    const hrids = [0, 2].map((difficultyTier) => ({ zoneHrid: FIELD, difficultyTier }));
    const state = account({ level: 125, worn: piece('basic_attack_charm', 5) });
    const engine = async (params) => runEngine(params);
    const request = { goal: { skillHrid: skill('attack'), level: 127 }, today: hrids[0], places: hrids, charms: [] };
    const result = await combatRoute(state, request, {}, deps({ runSimulation: engine }));
    expect(result.status).toBe('done');
    const [stage] = result.stages;
    // Two levels of one skill in one zone: between the engine's own rate at either end
    const rate = (levels) => {
        const each = [3, 4].map((seed) => {
            const fight = runEngine({
                gameData: { ...CLIENT, talismansEnabled: false, dragonPlanetRules: true },
                playerDTOs: [
                    {
                        hrid: 'player1',
                        ...Object.fromEntries(NAMES.map((name) => [`${name}Level`, levels[skill(name)]])),
                        equipment: {
                            '/equipment_types/two_hand': { hrid: item('mayhem_flail'), enhancementLevel: 7 },
                            '/equipment_types/charm': { hrid: item('basic_attack_charm'), enhancementLevel: 5 },
                        },
                        food: [null, null, null],
                        drinks: [null, null, null],
                        abilities: state.combat.abilities,
                        houseRooms: {},
                        debuffOnLevelGap: 0,
                    },
                ],
                zoneHrid: stage.zoneHrid,
                difficultyTier: stage.difficultyTier,
                hours: 100,
                communityBuffs: { mooPass: false, comExp: 0, comDrop: 0 },
                seed,
                taskDamageMode: 'off',
            });
            return fight.experienceGained.player1.attack / 100;
        });
        return (each[0] + each[1]) / 2;
    };
    const ends = [rate(stage.from), rate(stage.to)];
    const perHour = stage.xpPerHour[skill('attack')];
    expect(perHour).toBeGreaterThan(Math.min(...ends) * 0.9999);
    expect(perHour).toBeLessThan(Math.max(...ends) * 1.0001);
    expect(stage.hours).toBeCloseTo((TABLE[127] - TABLE[125]) / perHour, 6);
});
