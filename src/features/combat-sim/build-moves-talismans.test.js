/**
 * The talismans and the belt as moves of the best-build search. Every price and item here is made up; the talisman
 * lines are the game's table, and the shapes (equipment keyed by full slot hrid, `characterTalismans` records, DTO
 * talismans) are the game's.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({ inventory: [], talismans: [], loaded: true, asks: {}, total: 420 }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => world.inventory,
        getCharacterTalismans: () => world.talismans,
        hasTalismansLoaded: () => world.loaded,
        getSkills: () => (world.total ? [{ skillHrid: '/skills/total_level', level: world.total }] : []),
        getCurrentCharacterId: () => 1,
        getGuildBuildingLevel: () => 0,
        getInitClientData: () => ({ itemDetailMap: {} }),
        get characterData() {
            return { characterAbilities: [] };
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => 'ask',
    getItemPrices: (hrid, level = 0) => {
        const ask = world.asks[`${hrid}@${level}`];
        return ask === undefined ? null : { ask, bid: null, askEstimated: false };
    },
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    outputTaxRate: () => 0.04,
    resolveItemPrice: () => ({ price: 1, custom: false, partial: false }),
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => false }));
vi.mock('../../utils/inventory-reservations.js', () => ({ reservedElsewhere: () => 0 }));

const { buildMoves } = await import('./build-moves.js');
const { createTalismanOwnership, talismanChanges, talismanSharedWith, tidyTalismans } =
    await import('./build-moves-talismans.js');
const { searchBuild, searchExtras } = await import('./build-search.js');
const { COMBAT_MODIFIER_DETAILS } = await import('../../__fixtures__/talisman-combat-modifiers.js');

const BELT = '/equipment_types/belt';
const belt = (name, talismanSlots, totalLevel = 100) => [
    `/items/${name}`,
    {
        name,
        itemLevel: 1,
        isTradable: true,
        categoryHrid: '/item_categories/equipment',
        equipmentDetail: {
            type: BELT,
            levelRequirements: [{ skillHrid: '/skills/total_level', level: totalLevel }],
            combatStats: { talismanSlots, talismanPower: 0.1 },
            combatEnhancementBonuses: { talismanPower: 0.002 },
        },
    },
];

const gameData = {
    talismansEnabled: true,
    talismanModifierDetailMap: {
        ...COMBAT_MODIFIER_DETAILS,
        '/talisman_modifiers/abundance': { name: 'Abundance', talismanTypeHrid: '/talisman_types/skilling' },
    },
    itemDetailMap: Object.fromEntries([
        belt('one_belt', 1),
        belt('two_belt', 2),
        belt('three_belt', 3),
        belt('high_belt', 3, 1500),
    ]),
    enhancementLevelTotalBonusMultiplierTable: [0, 1, 2.1],
    abilityDetailMap: {},
    abilitySlotsLevelRequirementList: [0, 1, 1, 20, 50, 90],
    actionDetailMap: {},
};

const line = (name, grade) => ({ hrid: `/talisman_modifiers/${name}`, grade });
const A = [line('ability_damage', 3)];
const B = [line('critical_damage', 4)];
const C = [line('armor', 2)];
const SKILL = [line('abundance', 2)];
const slotted = (slotIndex, modifiers) => ({ slotIndex, modifiers: modifiers.map((m) => ({ ...m })) });
let id = 0;
const owns = (modifiers, slotIndex = 0, type = 'combat', extra = {}) => ({
    id: ++id,
    slotIndex,
    talismanTypeHrid: `/talisman_types/${type}`,
    modifiers,
    pendingModifiers: null,
    ...extra,
});
const bag = (name, level = 0) => ({
    itemHrid: `/items/${name}`,
    itemLocationHrid: '/item_locations/inventory',
    enhancementLevel: level,
    count: 1,
});

/** A build wearing `name` (none when null) with the records in its slots */
const build = (name, ...talismans) => ({
    equipment: name ? { [BELT]: { hrid: `/items/${name}`, enhancementLevel: 0 } } : {},
    talismans,
    abilities: [],
    food: [],
    drinks: [],
});

const make = (base, extra = {}) => buildMoves({ base, gameData, ...extra });
const all = (ledger) => [...ledger.moves, ...ledger.extraMoves];
const names = (ledger) =>
    all(ledger)
        .map((move) => move.name)
        .filter((name) => /talisman|^belt/.test(name));
/** The move applied to a copy, or null when it does not fit */
const run = (ledger, from, name) => {
    const move = all(ledger).find((entry) => entry.name === name);
    if (!move) return null;
    const copy = structuredClone(from);
    return move.apply(copy) === false ? null : copy;
};
/** Every build one talisman or belt move from another */
const reach = (ledger, from) =>
    all(ledger)
        .filter((move) => /talisman|^belt/.test(move.name))
        .map((move) => run(ledger, from, move.name))
        .filter(Boolean);
const wornIn = (dto) => dto.talismans.map((t) => `${t.slotIndex}:${t.modifiers[0].hrid.split('/').pop()}`).join(' ');

beforeEach(() => {
    world.inventory = [];
    world.talismans = [];
    world.loaded = true;
    world.asks = {};
    world.total = 420;
});

describe('without talismans', () => {
    const base = build('one_belt');
    const others = { inventory: [bag('one_belt'), bag('two_belt')] };

    test('a game with no talisman data, or a character with none, searches what it did before', () => {
        world.talismans = [owns(A)];
        const off = buildMoves({ base, gameData: { ...gameData, talismansEnabled: false }, ...others });
        world.talismans = [];
        const none = make(base, others);
        expect(names(off)).toEqual([]);
        expect(names(none)).toEqual([]);
        expect(off.moves).toHaveLength(none.moves.length);
        expect([off.talismansSearched, none.talismansSearched]).toEqual([false, false]);
        // A skilling talisman is nothing to search with either
        world.talismans = [owns(SKILL, 1, 'skilling')];
        expect(names(make(build('one_belt', slotted(1, SKILL)), others))).toEqual([]);
    });

    test('with no talisman data a changed list has no price, as before', () => {
        world.talismans = [owns(A)];
        const off = buildMoves({ base, gameData: { ...gameData, talismansEnabled: false } });
        expect(off.costOf({ ...base, talismans: [slotted(1, A)] })).toBe(Infinity);
    });
});

describe('a talisman is one piece', () => {
    test('an owned one costs nothing; a second copy, other lines or an average roll have no price', () => {
        world.talismans = [owns(A), owns(B)];
        const ledger = make(build('two_belt'));
        const cost = (...list) => ledger.costOf(build('two_belt', ...list));
        expect(cost(slotted(1, A), slotted(2, B))).toBe(0);
        expect(cost(slotted(1, A), slotted(2, A))).toBe(Infinity);
        expect(cost(slotted(1, C))).toBe(Infinity);
        expect(cost(slotted(1, [{ ...A[0], grade: 4 }]))).toBe(Infinity);
        expect(cost({ slotIndex: 1, modifiers: [{ ...A[0], share: 0.5 }] })).toBe(Infinity);
        // A dead slot holds the piece all the same
        expect(cost(slotted(1, A), slotted(3, A))).toBe(Infinity);
        expect(ledger.explainCost(build('two_belt', slotted(1, C))).unpriced).toEqual(['talismans']);
    });

    test('two with the same lines are two, and a pending roll is not a line', () => {
        world.talismans = [owns(A, 1), owns(A, 0, 'combat', { pendingModifiers: [B] })];
        const base = build('two_belt', slotted(1, A));
        const ledger = make(base);
        expect(ledger.costOf(build('two_belt', slotted(1, A), slotted(2, A)))).toBe(0);
        expect(ledger.costOf(build('two_belt', slotted(1, B)))).toBe(Infinity);
        expect(wornIn(run(ledger, base, 'talisman_2=ability_damage@3'))).toBe('1:ability_damage 2:ability_damage');
        expect(names(ledger).filter((name) => name.includes('critical'))).toEqual([]);
    });

    test('no move puts one piece in two slots', () => {
        world.talismans = [owns(A, 1), owns(B)];
        const base = build('three_belt', slotted(1, A));
        const ledger = make(base);
        const seen = [base, ...reach(ledger, base)];
        for (const from of [...seen]) seen.push(...reach(ledger, from));
        for (const dto of seen) {
            const sigs = (dto.talismans || []).map((t) => t.modifiers[0].hrid);
            expect(new Set(sigs).size).toBe(sigs.length);
        }
        expect(seen.length).toBeGreaterThan(5);
    });

    test('a talisman that matches its piece exactly has no second one from a better talisman', () => {
        const low = [line('armor', 2)];
        const high = [line('armor', 4), line('attack_speed', 3)];
        world.talismans = [owns(low, 2), owns(high)];
        const base = build('two_belt', slotted(2, low));
        const ledger = make(base);
        const twice = build('two_belt', slotted(1, low), slotted(2, low));
        expect(ledger.costOf(twice)).toBe(Infinity);
        expect(run(ledger, base, 'talisman_1=armor@2')).toBeNull();
        // The same for a reroll row whose target is what the other slot wears
        expect(createTalismanOwnership(base.talismans, world.talismans).missing(twice.talismans)).toHaveLength(1);
    });

    test('a random walk over the moves never holds more of a talisman than is owned', () => {
        const low = [line('armor', 2)];
        const high = [line('armor', 4), line('attack_speed', 3)];
        world.talismans = [owns(low, 2), owns(high), owns(A, 1), owns(B), owns(B), owns(C)];
        world.inventory = [bag('one_belt'), bag('two_belt'), bag('three_belt')];
        const base = build('two_belt', slotted(1, A), slotted(2, low));
        const ledger = make(base);
        const moves = all(ledger).filter((move) => /talisman|^belt/.test(move.name));
        const key = (t) => t.modifiers.map((m) => `${m.hrid}@${m.grade}`).join();
        const count = (list, sig) => list.filter((t) => key(t) === sig).length;
        let state = 7;
        const random = (n) => (state = (state * 48271) % 2147483647) % n;
        let dto = base;
        for (let step = 0; step < 400; step++) {
            const next = structuredClone(dto);
            if (moves[random(moves.length)].apply(next) === false) continue;
            dto = next;
            for (const t of dto.talismans) {
                expect(count(dto.talismans, key(t))).toBeLessThanOrEqual(count(world.talismans, key(t)));
            }
        }
    });

    test('a talisman lowered on Configure is its own piece, once', () => {
        world.talismans = [owns(A, 1)];
        const weak = [line('ability_damage', 1)];
        const ownership = createTalismanOwnership([slotted(1, weak)], world.talismans);
        expect(ownership.covers([slotted(2, weak)])).toBe(true);
        expect(ownership.covers([slotted(1, weak), slotted(2, A)])).toBe(false);
        expect(ownership.missing([slotted(1, weak), slotted(2, A)])).toHaveLength(1);
    });
});

describe('single moves', () => {
    test('a swap and back to the worn one, and no move that only empties a slot', () => {
        world.talismans = [owns(A, 1), owns(B)];
        const base = build('one_belt', slotted(1, A));
        const ledger = make(base);
        const swapped = run(ledger, base, 'talisman_1=critical_damage@4');
        expect(wornIn(swapped)).toBe('1:critical_damage');
        expect(run(ledger, swapped, 'talisman_1=worn')).toEqual(base);
        expect(run(ledger, base, 'talisman_1=worn')).toBeNull();
        expect(names(ledger).filter((name) => name.includes('=none'))).toEqual([]);
        // No slot 2 on this belt
        expect(run(ledger, base, 'talisman_2=critical_damage@4')).toBeNull();
    });

    test('a worn skilling talisman takes a slot and can be replaced, and put back', () => {
        world.talismans = [owns(SKILL, 1, 'skilling'), owns(B)];
        const base = build('one_belt', slotted(1, SKILL));
        const ledger = make(base);
        const swapped = run(ledger, base, 'talisman_1=critical_damage@4');
        expect(wornIn(swapped)).toBe('1:critical_damage');
        expect(ledger.costOf(swapped)).toBe(0);
        expect(run(ledger, swapped, 'talisman_1=worn')).toEqual(base);
    });

    test('two Specials are both offered: the engine judges them', () => {
        world.talismans = [owns([line('echo', 2)]), owns([line('smite', 3)])];
        const base = build('two_belt', slotted(1, [line('echo', 2)]));
        const ledger = make(base);
        expect(wornIn(run(ledger, base, 'talisman_2=smite@3'))).toBe('1:echo 2:smite');
    });
});

describe('the belt', () => {
    test('a spare belt is a move, a listed one only up to budget, and an unpriced one never', () => {
        world.talismans = [owns(A, 1)];
        world.inventory = [bag('one_belt')];
        const base = build('one_belt', slotted(1, A));
        expect(names(make(base)).filter((name) => name.startsWith('belt=two'))).toEqual([]);
        world.asks = { '/items/two_belt@0': 500 };
        const bought = make(base, { mode: 'budget', budget: 1000 });
        expect(bought.costOf(run(bought, base, 'belt=two_belt+0'))).toBe(500);
        expect(names(bought).filter((name) => name.startsWith('belt=three'))).toEqual([]);
        expect(bought.costOf(build('three_belt', slotted(1, A)))).toBe(Infinity);
    });

    test.each([
        ['under the total level it asks', 420],
        ['with a total level that is not known', 0],
    ])('a belt is refused %s: no move, no pair, no price', (_what, total) => {
        world.total = total;
        world.talismans = [owns(A, 1), owns(B)];
        world.inventory = [bag('one_belt'), bag('high_belt')];
        world.asks = { '/items/high_belt@1': 500 };
        const base = build('one_belt', slotted(1, A));
        const ledger = make(base, { mode: 'budget', budget: 1000 });
        expect(names(ledger).filter((name) => name.includes('high_belt'))).toEqual([]);
        const high = build('high_belt', slotted(1, A));
        expect(ledger.costOf(high)).toBe(Infinity);
        expect(ledger.mayWear(high)).toBe(false);
        // The belt already worn is never refused
        expect(ledger.mayWear(base)).toBe(true);
        expect(make(high).mayWear(high)).toBe(true);
    });

    test('a belt whose total level is met is offered', () => {
        world.total = 1500;
        world.talismans = [owns(A, 1)];
        world.inventory = [bag('one_belt'), bag('high_belt')];
        const ledger = make(build('one_belt', slotted(1, A)));
        expect(names(ledger)).toContain('belt=high_belt+0');
    });

    test('a smaller belt leaves talismans where they are, and can take the one it would cut', () => {
        world.talismans = [owns(A, 1), owns(B, 2)];
        world.inventory = [bag('one_belt'), bag('two_belt')];
        const base = build('two_belt', slotted(1, A), slotted(2, B));
        const ledger = make(base);
        const small = run(ledger, base, 'belt=one_belt+0');
        expect(wornIn(small)).toBe('1:ability_damage 2:critical_damage');
        const pair = run(ledger, base, 'belt=one_belt+0&talisman_1=critical_damage@4');
        expect(wornIn(pair)).toBe('1:critical_damage');
        expect(pair.equipment[BELT].hrid).toBe('/items/one_belt');
        expect(ledger.costOf(pair)).toBe(0);
        expect(run(ledger, pair, 'belt=worn').equipment).toEqual(base.equipment);
    });

    test('a smaller belt is paired only with a talisman held past its slots', () => {
        world.talismans = [owns(A, 1), owns(B, 2), owns(C)];
        world.inventory = [bag('one_belt'), bag('two_belt')];
        const base = build('two_belt', slotted(1, A), slotted(2, B));
        const pairs = names(make(base)).filter((name) => name.startsWith('belt=one_belt+0&'));
        const ledger = make(base);
        expect(pairs.filter((name) => run(ledger, base, name))).toEqual([
            'belt=one_belt+0&talisman_1=critical_damage@4',
        ]);
    });

    test('a talisman idle past the belt’s slots is one still to try', () => {
        world.talismans = [owns(A, 1), owns(B, 2)];
        world.inventory = [];
        const extras = make(build('one_belt', slotted(1, A), slotted(2, B))).extraMoves.map((move) => move.name);
        expect(extras).toContain('talisman_1=critical_damage@4');
    });

    test('the belt and talismans are a list of their own, and the pairs close it', () => {
        world.talismans = [owns(A, 1), owns(B)];
        world.inventory = [bag('one_belt'), bag('two_belt')];
        const ledger = make(build('one_belt', slotted(1, A)));
        expect(ledger.moves.map((move) => move.name).filter((name) => /talisman|belt/.test(name))).toEqual([]);
        const extras = ledger.extraMoves.map((move) => move.name);
        expect(extras).toContain('belt=two_belt+0');
        const firstPair = extras.findIndex((name) => name.includes('&talisman_'));
        expect(firstPair).toBeGreaterThan(0);
        expect(extras.slice(firstPair).every((name) => name.includes('&talisman_'))).toBe(true);
    });

    test('nothing to try when every talisman is slotted and there is no other belt', () => {
        world.talismans = [owns(A, 1)];
        world.inventory = [];
        expect(make(build('one_belt', slotted(1, A))).extraMoves).toEqual([]);
        world.talismans = [owns(A, 1), owns(B)];
        expect(make(build('one_belt', slotted(1, A))).extraMoves.length).toBeGreaterThan(0);
    });

    test('a bigger belt comes with a talisman for its new slot, once', () => {
        world.talismans = [owns(A, 1), owns(B)];
        world.inventory = [bag('one_belt'), bag('three_belt')];
        const base = build('one_belt', slotted(1, A));
        const ledger = make(base);
        const pairs = names(ledger)
            .filter((name) => name.startsWith('belt=three_belt+0&'))
            .filter((name) => run(ledger, base, name));
        expect(pairs).toEqual(['belt=three_belt+0&talisman_2=critical_damage@4']);
        const pair = run(ledger, base, pairs[0]);
        expect(wornIn(pair)).toBe('1:ability_damage 2:critical_damage');
        // Back on the small belt, what the search put into a slot it does not have goes with it
        expect(wornIn(run(ledger, pair, 'belt=worn'))).toBe('1:ability_damage');
    });

    test('with no belt worn, a belt comes with a talisman', () => {
        world.talismans = [owns(B)];
        world.inventory = [bag('one_belt')];
        const base = build(null);
        delete base.talismans;
        const ledger = make(base);
        const pair = run(ledger, base, 'belt=one_belt+0&talisman_1=critical_damage@4');
        expect(wornIn(pair)).toBe('1:critical_damage');
        expect(ledger.costOf(pair)).toBe(0);
        expect(run(ledger, pair, 'belt=none')).toEqual(base);
    });

    test('tidying leaves the starting records past the slots alone', () => {
        const start = build('two_belt', slotted(1, A), slotted(2, B));
        const dto = build('one_belt', slotted(1, A), slotted(2, B), slotted(3, C));
        tidyTalismans(dto, start, gameData);
        expect(wornIn(dto)).toBe('1:ability_damage 2:critical_damage');
    });
});

describe('the search finds a pair neither half of which helps', () => {
    test('a belt with a second slot and the talisman for it', async () => {
        world.talismans = [owns(A, 1), owns(B)];
        world.inventory = [bag('one_belt'), bag('two_belt')];
        const base = build('one_belt', slotted(1, A));
        const ledger = make(base);
        // Only the two together are worth anything: the belt alone gains nothing, the talisman has nowhere to go
        const measure = async (dto, _hours, seed) => {
            const two = dto.equipment[BELT].hrid === '/items/two_belt';
            const b = dto.talismans.some((t) => t.slotIndex === 2 && t.modifiers[0].hrid === B[0].hrid);
            return 1000 + (two && b ? 100 : 0) + (seed % 3) / 1000;
        };
        const found = await searchExtras({
            start: base,
            moves: ledger.extraMoves,
            guess: (dto) => ledger.guess(dto, 'xp'),
            costOf: ledger.costOf,
            measure,
            limits: { hours: 450, seed: 1 },
        });
        expect(wornIn(found.build)).toBe('1:ability_damage 2:critical_damage');
        expect(found.simHours).toBeLessThanOrEqual(450);
        expect(found.leftOut).toBe(0);
    });

    test('the search before it is the same with a bag of talismans and belts as without', async () => {
        const base = {
            ...build('one_belt', slotted(1, A)),
            drinks: [{ hrid: '/items/made_up_coffee' }],
        };
        const run = async (talismans, inventory) => {
            world.talismans = talismans;
            world.inventory = inventory;
            const ledger = make(base);
            const asked = [];
            const measure = async (dto, hours, seed) => {
                asked.push([JSON.stringify(dto), hours, seed]);
                return 1000 + (dto.drinks[0] ? 0 : 50) + (dto.equipment[BELT] ? 0 : 1);
            };
            const found = await searchBuild({ base, moves: ledger.moves, costOf: ledger.costOf, measure });
            return { asked, found, names: ledger.moves.map((move) => move.name) };
        };
        const without = await run([], []);
        const withThem = await run(
            [owns(A, 1), owns(B), owns(C)],
            [bag('one_belt'), bag('two_belt'), bag('three_belt')]
        );
        expect(without.asked.length).toBeGreaterThan(0);
        expect(withThem).toEqual(without);
    });

    test('what does not fit the hours is left out, best guess first', async () => {
        const many = ['ability_damage', 'critical_damage', 'armor', 'ability_haste', 'auto_attack_damage'];
        world.talismans = many.flatMap((name) => [1, 2, 3, 4, 5, 6].map((grade) => owns([line(name, grade)])));
        const base = build('three_belt');
        const ledger = make(base);
        const seen = [];
        const found = await searchExtras({
            start: base,
            moves: ledger.extraMoves,
            guess: (dto) => ledger.guess(dto, 'xp'),
            costOf: ledger.costOf,
            measure: async (dto) => {
                seen.push(dto.talismans);
                return 1000;
            },
            limits: { hours: 200, seed: 1 },
        });
        // 200 h less the 128 of a check: 18 runs of 4 h, one of them the start's, of 30 talismans for slot 1
        expect(found.leftOut).toBe(30 - 17);
        expect(found.simHours).toBeLessThanOrEqual(200);
        expect(found.path).toEqual([]);
        // Armor is defensive: a quarter of what its grade counts elsewhere, so it is not among the first
        expect(seen.slice(1).some((list) => list[0].modifiers[0].hrid.endsWith('armor'))).toBe(false);
    });
});

describe('what changes, in words', () => {
    test('each slot, what a smaller belt leaves idle, and who else wears the piece', () => {
        const from = build('two_belt', slotted(1, A), slotted(2, B));
        const to = build('one_belt', slotted(1, C), slotted(2, B));
        expect(talismanChanges(from, to, gameData, [{ sig: '/talisman_modifiers/armor@2', names: ['Boss'] }])).toEqual([
            'Talisman slot 1: Ability Damage G3 → Armor G2 (you have it, also worn by Boss)',
            'Talisman slot 2: Critical Damage G4 does nothing with this belt (it has 1 slot)',
        ]);
        expect(talismanChanges(build('one_belt', slotted(2, B)), build('two_belt', slotted(2, B)), gameData)).toEqual([
            'Talisman slot 2: Critical Damage G4 counts with this belt',
        ]);
        expect(
            talismanChanges(build(null), build('two_belt', slotted(2, B)), gameData).concat(
                talismanChanges(build('one_belt', slotted(1, A)), build(null, slotted(1, A)), gameData)
            )
        ).toEqual([
            'Talisman slot 2: empty → Critical Damage G4 (you have it)',
            'Talisman slot 1: Ability Damage G3 does nothing with this belt (there is none)',
        ]);
    });

    test('a skilling talisman is named as one', () => {
        expect(
            talismanChanges(build('one_belt', slotted(1, SKILL)), build('one_belt', slotted(1, B)), gameData)
        ).toEqual(['Talisman slot 1: Abundance G2 (skilling) → Critical Damage G4 (you have it)']);
    });

    test('a piece no loadout wears is taken first', () => {
        world.talismans = [owns(A), owns(A), owns(B)];
        const [first, , third] = world.talismans;
        const loadouts = [
            { name: 'Boss', isCombat: true, talismanIds: new Set([String(first.id), String(third.id)]) },
            { name: 'Mill', isCombat: false, talismanIds: new Set([String(world.talismans[1].id)]) },
        ];
        const shared = (...list) =>
            talismanSharedWith(build('two_belt'), build('two_belt', ...list), world.talismans, loadouts);
        expect(shared(slotted(1, A))).toEqual([]);
        expect(shared(slotted(1, A), slotted(2, A))).toEqual([
            { sig: '/talisman_modifiers/ability_damage@3', names: ['Boss'] },
        ]);
        expect(shared(slotted(1, B))).toEqual([{ sig: '/talisman_modifiers/critical_damage@4', names: ['Boss'] }]);
    });
});
