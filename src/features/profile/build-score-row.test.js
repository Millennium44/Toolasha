import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    characterData: null,
    combined: null,
    equipment: [],
    guildBuffMap: {},
    talismans: null,
    wsHandlers: {},
    dmHandlers: {},
    rows: {},
    scoreResult: { total: 42 },
    toggles: 0,
    scoreSource: null,
    networth: {},
    stamp: 'a',
    bench: {
        enhancingLevel: 100,
        toolBonus: 5,
        speedBonus: 0,
        teas: { blessed: false },
        guzzlingBonus: 1,
        blessedTeaBonus: 0,
    },
    priceVersion: 1,
    priceListeners: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => (key.startsWith('networth_') ? game.networth[key] : game.setting) },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        get characterGuildBuffMap() {
            return game.guildBuffMap;
        },
        getCombinedData: () => game.combined,
        hasTalismansLoaded: () => Array.isArray(game.talismans),
        getSlottedTalismans: () => (game.talismans || []).filter((t) => t.slotIndex >= 1),
        getEquipment: () => game.equipment,
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => {
        game.rows[definition.key] = definition;
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        get priceVersion() {
            return game.priceVersion;
        },
        on: (listener) => game.priceListeners.add(listener),
        off: (listener) => game.priceListeners.delete(listener),
    },
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({ pricingStamp: () => game.stamp }));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => game.bench }));
vi.mock('./score-calculator.js', () => ({
    calculateCombatScore: async () => {
        if (game.scoreGate) await game.scoreGate;
        return game.scoreResult;
    },
}));
vi.mock('./build-score-panel.js', () => ({
    buildScorePanel: {
        toggle: () => {
            game.toggles += 1;
        },
        isOpen: () => game.panelOpen === true,
        render: () => {
            game.renders += 1;
        },
    },
    setScoreSource: (source) => {
        game.scoreSource = source;
    },
}));

const { ownProfileData, buildFingerprint, ensureOwnScore, scorePricingStamp } = await import('./build-score-row.js');
const buildScore = (await import('./build-score-row.js')).default;

describe('ownProfileData', () => {
    beforeEach(() => {
        game.characterData = null;
        game.combined = null;
        game.equipment = [];
        game.guildBuffMap = {};
    });

    test('null before the character has loaded', () => {
        expect(ownProfileData()).toBeNull();
    });

    test('null when combined data is not yet available', () => {
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = null;

        expect(ownProfileData()).toBeNull();
    });

    test('assembles equipment, abilities, and house rooms into a profile_shared shape', () => {
        game.characterData = {
            characterAbilities: [{ abilityHrid: '/abilities/fireball', level: 5 }],
            combatUnit: { combatAbilities: [{ abilityHrid: '/abilities/fireball' }] },
        };
        game.combined = { characterHouseRoomMap: { '/house_rooms/brewery': { level: 3 } } };
        game.equipment = [
            ['/item_locations/head', { itemHrid: '/items/helmet', enhancementLevel: 5 }],
            ['/item_locations/feet', null],
        ];
        game.guildBuffMap = { '/guild_buffs/force': { level: 2 } };

        const profile = ownProfileData();

        expect(profile.profile.wearableItemMap).toEqual({
            '/item_locations/head': {
                itemLocationHrid: '/item_locations/head',
                itemHrid: '/items/helmet',
                enhancementLevel: 5,
            },
        });
        expect(profile.profile.equippedAbilities).toEqual([{ abilityHrid: '/abilities/fireball', level: 5 }]);
        expect(profile.profile.characterHouseRoomMap).toEqual({ '/house_rooms/brewery': { level: 3 } });
        expect(profile.profile.characterGuildBuffMap).toEqual({ '/guild_buffs/force': { level: 2 } });
        expect(profile.profile.hideWearableItems).toBe(false);
    });

    test('an unenhanced item defaults enhancementLevel to 0', () => {
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = { characterHouseRoomMap: {} };
        game.equipment = [['/item_locations/head', { itemHrid: '/items/helmet' }]];

        expect(ownProfileData().profile.wearableItemMap['/item_locations/head'].enhancementLevel).toBe(0);
    });

    test('an equipped ability with no matching characterAbilities entry falls back to its own level, then 1', () => {
        game.characterData = {
            characterAbilities: [],
            combatUnit: { combatAbilities: [{ abilityHrid: '/abilities/ice_spike', level: 7 }] },
        };
        game.combined = { characterHouseRoomMap: {} };

        expect(ownProfileData().profile.equippedAbilities).toEqual([{ abilityHrid: '/abilities/ice_spike', level: 7 }]);

        game.characterData.combatUnit.combatAbilities = [{ abilityHrid: '/abilities/ice_spike' }];
        expect(ownProfileData().profile.equippedAbilities).toEqual([{ abilityHrid: '/abilities/ice_spike', level: 1 }]);
    });
});

describe('talismans in the own profile', () => {
    const row = (slotIndex, grades, extra = {}) => ({
        id: 100 + slotIndex,
        talismanTypeHrid: '/talisman_types/combat',
        slotIndex,
        modifiers: grades.map((grade) => ({ hrid: '/talisman_modifiers/armor', grade })),
        ...extra,
    });
    const shape = (slotIndex, grades) => {
        const { talismanTypeHrid, modifiers } = row(slotIndex, grades);
        return { talismanTypeHrid, modifiers, slotIndex };
    };

    beforeEach(() => {
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = { characterHouseRoomMap: {} };
        game.equipment = [];
    });

    afterEach(() => {
        game.talismans = null;
    });

    test.each([
        ['a server without talismans sends no field', null, undefined],
        ['none slotted is an empty list', [row(0, [3])], []],
        [
            'only slotted ones, in the shared shape, without the id or a pending roll',
            [row(1, [1], { pendingModifiers: row(1, [6]).modifiers }), row(0, [2])],
            [shape(1, [1])],
        ],
    ])('%s', (_name, talismans, expected) => {
        game.talismans = talismans;
        expect(ownProfileData().profile.slottedTalismans).toEqual(expected);
    });

    test.each([
        ['none sent and none slotted', null, [], false],
        ['a slotted talisman', [], [row(1, [1])], false],
        ['a changed grade', [row(1, [1])], [row(1, [2])], false],
        ['a moved slot', [row(1, [1])], [row(2, [1])], false],
        ['lines in another order', [row(1, [1, 2])], [row(1, [2, 1])], true],
    ])('the fingerprint: %s', (_name, before, after, same) => {
        game.talismans = before;
        const first = buildFingerprint(ownProfileData());
        game.talismans = after;
        expect(buildFingerprint(ownProfileData()) === first).toBe(same);
    });
});

describe('BuildScore', () => {
    beforeEach(() => {
        game.setting = true;
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = { characterHouseRoomMap: {} };
        game.equipment = [];
        game.guildBuffMap = {};
        game.wsHandlers = {};
        game.scoreResult = { total: 42 };
        buildScore.disable();
        buildScore.score = null;
        buildScore.computedAt = 0;
        buildScore.running = false;
        buildScore.stamp = null;
        game.stamp = 'a';
        game.priceVersion = 1;
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('disabled by setting, ensureWatching does not subscribe', () => {
        game.setting = false;
        buildScore.ensureWatching();

        expect(game.wsHandlers.items_updated).toBeUndefined();
    });

    test('ensureWatching computes an initial score', async () => {
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        expect(buildScore.score).toEqual({ total: 42 });
    });

    test('a slotted talisman is scored at once, inside the rate limit, and redraws an open panel', async () => {
        game.talismans = [];
        buildScore.ensureWatching();
        await vi.advanceTimersByTimeAsync(0);
        game.panelOpen = true;
        game.renders = 0;
        game.talismans = [{ slotIndex: 1, talismanTypeHrid: '/talisman_types/combat', modifiers: [{ grade: 3 }] }];
        game.scoreResult = { total: 50 };
        game.dmHandlers.talismans_updated();
        await vi.advanceTimersByTimeAsync(3000);

        expect(buildScore.score).toEqual({ total: 50 });
        expect(game.renders).toBe(1);
        game.panelOpen = false;
        game.talismans = null;
    });

    test('a second ensureWatching call does not re-subscribe', () => {
        buildScore.ensureWatching();
        const handler = game.wsHandlers.items_updated;
        buildScore.ensureWatching();

        expect(game.wsHandlers.items_updated).toBe(handler);
    });

    test('a burst of change events is debounced into a single recompute', async () => {
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();
        buildScore.computedAt = 0; // allow another refresh

        game.scoreResult = { total: 99 };

        game.wsHandlers.items_updated();
        game.wsHandlers.house_rooms_updated();
        game.wsHandlers.items_updated();

        await vi.advanceTimersByTimeAsync(3000);

        expect(buildScore.score).toEqual({ total: 99 });
    });

    test('a fresh score within the minimum interval is not recomputed', async () => {
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        game.scoreResult = { total: 999 };
        await buildScore.refresh();

        expect(buildScore.score).toEqual({ total: 42 });
    });

    test.each([
        ['a new set of prices', () => game.priceListeners.forEach((listener) => listener({ full: true }))],
        ['guild shrine levels', () => game.dmHandlers.guild_shrine_levels_updated()],
        ['a guild shrine upgrade', () => game.dmHandlers.guild_buffs_updated()],
        // Equipping or unequipping an ability moves no item, so no items_updated comes with it
        ['an ability equipped or unequipped', () => game.dmHandlers.abilities_updated()],
    ])('%s landing just after the first score is scored once the interval is up', async (_name, arrive) => {
        buildScore.ensureWatching();
        await vi.advanceTimersByTimeAsync(0);
        expect(buildScore.score).toEqual({ total: 42 });

        game.scoreResult = { total: 99 };
        arrive();
        await vi.advanceTimersByTimeAsync(29_000);
        expect(buildScore.score).toEqual({ total: 42 });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(buildScore.score).toEqual({ total: 99 });
    });

    test('a single patched price does not rescore the build', async () => {
        buildScore.ensureWatching();
        await vi.advanceTimersByTimeAsync(0);
        game.scoreResult = { total: 99 };
        game.priceListeners.forEach((listener) => listener({ full: false }));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(buildScore.score).toEqual({ total: 42 });
    });

    test('switched off, it stops listening for prices and shrines', () => {
        buildScore.ensureWatching();
        expect(game.priceListeners.size).toBe(1);
        buildScore.disable();
        expect(game.priceListeners.size).toBe(0);
        expect(game.dmHandlers.guild_shrine_levels_updated).toBeUndefined();
        expect(game.dmHandlers.guild_buffs_updated).toBeUndefined();
        expect(game.dmHandlers.abilities_updated).toBeUndefined();
    });

    test('a zero-total result does not overwrite a previously good score', async () => {
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();
        buildScore.computedAt = 0;

        game.scoreResult = { total: 0 };
        await buildScore.refresh();

        expect(buildScore.score).toEqual({ total: 42 });
    });

    // A score of zero is never taken, so a character with nothing, and one with only skilling gear, read
    // "Scoring your build" for ever
    const emptyResult = () => ({
        total: 0,
        skillerTotal: 0,
        breakdown: { houses: [], abilities: [], equipment: [], guildShrines: [] },
    });

    test('an empty build scores zero for the panel, and nowhere else', async () => {
        game.scoreResult = emptyResult();
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        expect(game.scoreSource()).toEqual(emptyResult());
        expect(buildScore.score).toBeNull();
    });

    test('a build with only skilling gear shows it to the panel', async () => {
        game.equipment = [['/equipment_types/milking_tool', { itemHrid: '/items/cheese_brush', enhancementLevel: 4 }]];
        game.scoreResult = { ...emptyResult(), skillerTotal: 2.5 };
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        expect(game.scoreSource().skillerTotal).toBe(2.5);
        expect(buildScore.score).toBeNull();
    });

    test('worn gear that came back as zero is still waiting, not scored', async () => {
        game.equipment = [['/equipment_types/head', { itemHrid: '/items/cheese_helmet', enhancementLevel: 0 }]];
        game.scoreResult = emptyResult();
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        expect(game.scoreSource()).toBeNull();
    });

    test('a real score replaces the zero, and a character switch drops it', async () => {
        game.scoreResult = emptyResult();
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();

        game.scoreResult = { total: 42 };
        await buildScore.refresh();
        expect(game.scoreSource()).toEqual({ total: 42 });

        buildScore.disable();
        expect(buildScore.zeroScore).toBeNull();
    });

    test('disable clears the score and stops listening', () => {
        buildScore.ensureWatching();
        buildScore.score = { total: 42 };

        buildScore.disable();

        expect(buildScore.score).toBeNull();
        expect(buildScore.watching).toBe(false);
        expect(game.wsHandlers.items_updated).toBeUndefined();
    });

    test('refresh is a no-op with no assembled profile (character not loaded)', async () => {
        game.characterData = null;
        await buildScore.refresh();

        expect(buildScore.score).toBeNull();
    });

    test('character_switching clears the score, since this module lives outside the feature registry', async () => {
        // build-score-row.js has no initialize()/cleanup() in feature-registry.js
        // — it starts lazily from the overlay row's render — so nothing but a
        // direct dataManager listener can catch a character switch. Without it,
        // MIN_INTERVAL_MS and "ensureWatching is a no-op once watching" together
        // meant the departing character's score kept showing under the arriving
        // character's name until their own equipment or house changed, not just
        // for a redraw or two.
        buildScore.ensureWatching();
        await vi.runAllTimersAsync();
        expect(buildScore.score).toEqual({ total: 42 });

        game.dmHandlers.character_switching();

        expect(buildScore.score).toBeNull();
        expect(buildScore.watching).toBe(false);
    });

    test('a refresh in flight when the character switches must not repopulate the departed score', async () => {
        // calculateCombatScore prices every worn item and can simulate enhancement
        // chains — slow enough that a character switch can land while it is still
        // running. character_switching clears the score and detaches the
        // listeners synchronously; the profile snapshot the gated call closed over
        // still describes the departing character, and its `finally` still runs.
        let releaseGate;
        game.scoreGate = new Promise((resolve) => {
            releaseGate = resolve;
        });
        game.scoreResult = { total: 42 };

        buildScore.ensureWatching();
        // Let the microtask queue advance to the gated await inside refresh().
        await Promise.resolve();
        await Promise.resolve();

        game.dmHandlers.character_switching();
        expect(buildScore.score).toBeNull();

        releaseGate();
        await vi.runAllTimersAsync();

        expect(buildScore.score).toBeNull();

        game.scoreGate = null;
    });
});

describe('the tile and the panel behind it', () => {
    beforeEach(() => {
        game.setting = true;
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = { characterHouseRoomMap: {} };
        game.wsHandlers = {};
        game.toggles = 0;
        buildScore.disable();
        buildScore.score = null;
        buildScore.computedAt = 0;
    });

    test('double-clicking the tile toggles the breakdown panel', () => {
        game.rows.buildScore.onOpen();

        expect(game.toggles).toBe(1);
    });

    test('opening from the tile points a closed panel back at your own build', () => {
        // A profile's breakdown link had pointed the panel at someone else's score
        const ownReader = game.scoreSource;
        game.scoreSource = () => ({ total: 999 });
        game.panelOpen = false;
        buildScore.score = { total: 42 };

        game.rows.buildScore.onOpen();

        expect(game.scoreSource()).toEqual({ total: 42 });
        expect(game.scoreSource).toBe(ownReader);
        expect(game.toggles).toBe(1);
        game.panelOpen = false;
    });

    test('a panel already open is only toggled, not re-pointed', () => {
        const ownReader = game.scoreSource;
        game.scoreSource = () => ({ total: 999 });
        game.panelOpen = true;

        game.rows.buildScore.onOpen();

        expect(game.scoreSource()).toEqual({ total: 999 });
        expect(game.toggles).toBe(1);
        game.panelOpen = false;
        game.scoreSource = ownReader;
    });

    test('the panel is given a way to read the same figure the tile shows', () => {
        buildScore.score = { total: 42 };

        expect(typeof game.scoreSource).toBe('function');
        expect(game.scoreSource()).toEqual({ total: 42 });
    });

    test('asking for the score is what starts the watcher, so opening the panel first still works', () => {
        expect(game.wsHandlers.items_updated).toBeUndefined();

        game.scoreSource();

        expect(game.wsHandlers.items_updated).toBeDefined();
    });
});

/**
 * The Build Score tile's `version()`.
 *
 * The score is recomputed on the game's own item and house messages, debounced,
 * and left on `buildScore.score` — so between those messages the tile was
 * rebuilding an identical line sixty times a minute. The version is a transcript
 * of that object at the one decimal the tile draws.
 */
describe('the Build Score tile summarises its own inputs', () => {
    const version = () => game.rows.buildScore.version();

    test('no score yet is one settled version', () => {
        buildScore.score = null;
        expect(version()).toBe('blank');
        expect(version()).toBe(version());
    });

    test('it holds still while the score does', () => {
        buildScore.score = { total: 42.5, equipment: 20, ability: 10, house: 5, skillerTotal: 7.5 };
        expect(version()).toBe(version());
    });

    test('the total moving moves it', () => {
        buildScore.score = { total: 42.5, equipment: 20, ability: 10, house: 5, skillerTotal: 7.5 };
        const before = version();

        buildScore.score = { total: 43.5, equipment: 21, ability: 10, house: 5, skillerTotal: 7.5 };
        expect(version()).not.toBe(before);
    });

    test('and so does a component that only shows in the tooltip', () => {
        // The tooltip is part of the tile: a version keyed on the total alone
        // would leave the breakdown behind whenever two components traded places
        buildScore.score = { total: 42.5, equipment: 20, ability: 10, house: 5, skillerTotal: 7.5 };
        const before = version();

        buildScore.score = { total: 42.5, equipment: 15, ability: 15, house: 5, skillerTotal: 7.5 };
        expect(version()).not.toBe(before);
    });

    test('a total that stops being complete redraws, so the tile gets its "at least" mark', () => {
        // An unpriced piece worn in an empty slot leaves every number where it was
        const figures = { total: 42.5, equipment: 20, ability: 10, house: 5, skillerTotal: 7.5 };
        buildScore.score = { ...figures, incomplete: false };
        const before = version();

        buildScore.score = { ...figures, incomplete: true };
        expect(version()).not.toBe(before);
    });
});

describe('ensureOwnScore', () => {
    beforeEach(() => {
        game.setting = true;
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        game.combined = { characterHouseRoomMap: {} };
        game.equipment = [];
        game.scoreResult = { total: 42 };
        game.stamp = 'a';
        game.priceVersion = 1;
        game.networth = {};
        buildScore.disable();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('the stamp is the pricing inputs plus the order-book version', () => {
        expect(scorePricingStamp()).toBe('a|1|market|13|100,5,0,false,1,0,0');
        game.priceVersion = 2;
        expect(scorePricingStamp()).toBe('a|2|market|13|100,5,0,false,1,0,0');
    });

    test('the enhancing bench the score costs pieces on is in the stamp', () => {
        const before = scorePricingStamp();
        const saved = game.bench;
        game.bench = { ...saved, enhancingLevel: 120 };
        expect(scorePricingStamp()).not.toBe(before);
        game.bench = { ...saved, teas: { blessed: true } };
        expect(scorePricingStamp()).not.toBe(before);
        game.bench = saved;
    });

    test('the high-enhancement valuation settings are in the stamp, since pricingStamp() lacks them', () => {
        const before = scorePricingStamp();
        game.networth = { networth_highEnhancementUseCost: true };
        const useCost = scorePricingStamp();
        expect(useCost).not.toBe(before);
        game.networth = { networth_highEnhancementUseCost: true, networth_highEnhancementMinLevel: 11 };
        expect(scorePricingStamp()).not.toBe(useCost);
        game.networth = {};
    });

    test('a score held under the same stamp is returned without recomputing', async () => {
        const first = await ensureOwnScore({ stamp: scorePricingStamp() });
        expect(first).toEqual({ total: 42 });
        game.scoreResult = { total: 99 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 42 });
    });

    test('with no score yet it waits for the first one to land, up to the timeout', async () => {
        game.characterData = null;
        const waiting = ensureOwnScore({ stamp: scorePricingStamp(), timeoutMs: 15000 });
        await vi.advanceTimersByTimeAsync(2000);
        // The character finishes loading while it waits
        game.characterData = { characterAbilities: [], combatUnit: { combatAbilities: [] } };
        await vi.advanceTimersByTimeAsync(1000);
        expect(await waiting).toEqual({ total: 42 });
    });

    test('and gives up with null when no score lands in time', async () => {
        game.characterData = null;
        const waiting = ensureOwnScore({ stamp: scorePricingStamp(), timeoutMs: 3000 });
        await vi.advanceTimersByTimeAsync(3500);
        expect(await waiting).toBeNull();
    });

    test('after a gear swap with the pricing unchanged, the score of the old build is not handed back', async () => {
        game.equipment = [['/item_locations/head', { itemHrid: '/items/helmet', enhancementLevel: 5 }]];
        game.scoreResult = { total: 100 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 100 });
        // Items updated, the debounced refresh has not run, and the minimum interval has not passed
        game.equipment = [['/item_locations/head', { itemHrid: '/items/helmet', enhancementLevel: 12 }]];
        game.scoreResult = { total: 900 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 900 });
        // Nothing changed since: the held score is returned without scoring again
        game.scoreResult = { total: 1 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 900 });
    });

    test('a changed ability level or house room is a different build too', async () => {
        game.scoreResult = { total: 100 };
        await ensureOwnScore({ stamp: scorePricingStamp() });
        game.combined = { characterHouseRoomMap: { '/house_rooms/gym': { level: 3 } } };
        game.scoreResult = { total: 120 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 120 });
        game.characterData = {
            characterAbilities: [{ abilityHrid: '/abilities/fireball', level: 9 }],
            combatUnit: { combatAbilities: [{ abilityHrid: '/abilities/fireball' }] },
        };
        game.scoreResult = { total: 150 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 150 });
    });

    test('a score computed before a pricing change is recomputed, not handed back stale', async () => {
        await ensureOwnScore({ stamp: scorePricingStamp() });
        game.stamp = 'b';
        game.scoreResult = { total: 99 };
        expect(await ensureOwnScore({ stamp: scorePricingStamp() })).toEqual({ total: 99 });
        expect(buildScore.stamp).toBe('b|1|market|13|100,5,0,false,1,0,0');
    });
});

describe('the Build Score tooltip marks every figure that is a floor', () => {
    const score = {
        total: 42.5,
        equipment: 20,
        ability: 10,
        house: 5,
        skillerTotal: 7.5,
        guildShrine: 3,
        guildShrineCombat: 1,
        guildShrineTokens: 4,
    };
    const hover = () => {
        const element = () => ({ style: {}, textContent: '' });
        vi.stubGlobal('document', { createElement: element });
        const container = { style: {}, replaceChildren: () => {}, append: () => {}, title: '' };
        game.rows.buildScore.render(container);
        vi.unstubAllGlobals();
        return container.title;
    };

    test.each([
        ['unknown', { talismanCombat: 4 }, null],
        ['none slotted', { talismanKnown: true, talismanCombat: 0 }, null],
        ['some', { talismanKnown: true, talismanCombat: 4 }, 'Without talismans: 38.5\n'],
        [
            'incomplete',
            { talismanKnown: true, talismanCombat: 4, incomplete: true },
            'Without talismans: \u2265 38.5\n',
        ],
    ])('the total without talismans: %s', (_name, extra, expected) => {
        buildScore.score = { ...score, ...extra };
        const title = hover();
        if (expected) expect(title).toContain(expected);
        else expect(title).not.toContain('Without talismans');
    });

    test('an unpriced skilling piece or shrine credit marks its own line, not a whole figure', () => {
        buildScore.score = { ...score, skillerIncomplete: true, guildShrineUnpricedCredits: 2 };
        expect(hover()).toContain('Skiller \u2265 7.5');
        expect(hover()).toContain('Guild shrines \u2265 3.0');
    });

    test('a complete score carries no mark', () => {
        buildScore.score = { ...score, skillerIncomplete: false, guildShrineUnpricedCredits: 0 };
        expect(hover()).not.toContain('\u2265');
    });
});
