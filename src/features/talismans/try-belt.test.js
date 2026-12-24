import { beforeEach, describe, expect, test, vi } from 'vitest';
import { BELT_ITEMS, CURRENT_BELT_ITEMS } from '../../__fixtures__/talisman-bonuses.js';

const live = vi.hoisted(() => ({ inventory: null, equipment: null, skills: null, mode: 'standard' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => live.inventory,
        getEquipment: () => live.equipment,
        getSkills: () => live.skills,
        getCurrentCharacterGameMode: () => live.mode,
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => fallback, getSetting: () => undefined },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => {
        throw new Error('every test hands its own prices in');
    },
}));

const {
    beltChoices,
    defaultTriedBelt,
    describeTriedBelt,
    noUsableBeltText,
    pickerNote,
    readBeltFacts,
    triedBeltCost,
    triedBeltKey,
    withTriedBelt,
} = await import('./try-belt.js');

const SMALL = '/items/talisman_belt';
const DRAGON = '/items/dragon_belt';
const ORION = '/items/orions_belt';
const STAR = '/items/orions_belt_refined';
const items = CURRENT_BELT_ITEMS;

/** getItemPriceInfo-shaped, from `{hrid@level: price | {price, source}}` */
const prices =
    (table) =>
    (hrid, { enhancementLevel, side, context }) => {
        expect(side).toBe('buy');
        expect(context).toBe('profit');
        const hit = table[`${hrid}@${enhancementLevel}`];
        if (hit === undefined) return { price: null, source: null };
        return typeof hit === 'number' ? { price: hit, source: 'book' } : hit;
    };
const bag = (itemHrid, enhancementLevel = 0, count = 1) => ({
    itemLocationHrid: '/item_locations/inventory',
    itemHrid,
    enhancementLevel,
    count,
});
const facts = () => readBeltFacts(true, items);
const pick = (table) => {
    const f = facts();
    return defaultTriedBelt(beltChoices(items, f), f, prices(table));
};

beforeEach(() => {
    live.inventory = [];
    live.equipment = new Map();
    live.skills = [{ skillHrid: '/skills/total_level', level: 1700 }];
    live.mode = 'standard';
});

describe('the belt to start on', () => {
    test('the cheapest one at +0 that the levels allow, whatever its size', () => {
        expect(pick({ [`${SMALL}@0`]: 9e7, [`${DRAGON}@0`]: 5e7, [`${ORION}@0`]: 8e8 })).toEqual({
            hrid: DRAGON,
            level: 0,
        });
        live.skills[0].level = 1249;
        expect(pick({ [`${SMALL}@0`]: 9e7, [`${DRAGON}@0`]: 5e7 })).toEqual({ hrid: SMALL, level: 0 });
    });

    test('two at one price: the larger', () => {
        expect(pick({ [`${SMALL}@0`]: 5e7, [`${ORION}@0`]: 5e7 }).hrid).toBe(ORION);
    });

    test('an estimate is not a quote, and an unpriced belt is never the cheapest', () => {
        expect(
            pick({ [`${SMALL}@0`]: { price: 1000, source: 'value', estimated: true }, [`${ORION}@0`]: 8e8 }).hrid
        ).toBe(ORION);
        // An own price is
        expect(pick({ [`${SMALL}@0`]: { price: 1000, source: 'custom' }, [`${ORION}@0`]: 8e8 }).hrid).toBe(SMALL);
    });

    test('none priced: the lowest belt the levels allow', () => {
        expect(pick({})).toEqual({ hrid: SMALL, level: 0 });
    });

    test('one in the bag comes before a cheaper one to buy, at the level it is held at', () => {
        live.inventory = [bag(DRAGON, 3), bag(DRAGON, 7), bag('/items/coin', 0, 5)];
        expect(pick({ [`${SMALL}@0`]: 1 })).toEqual({ hrid: DRAGON, level: 7 });
        // The best one held, when there are several kinds
        live.inventory.push(bag(STAR, 0));
        expect(pick({})).toEqual({ hrid: STAR, level: 0 });
        // Not one the level does not allow
        live.skills[0].level = 1300;
        expect(pick({}).hrid).toBe(DRAGON);
    });

    test('a used-up stack or a belt somewhere else is not held', () => {
        live.inventory = [bag(ORION, 0, 0), { ...bag(ORION, 2), itemLocationHrid: '/item_locations/belt' }];
        expect(facts().held).toEqual([]);
    });

    test('a belt held under its old name is the same belt', () => {
        live.inventory = [bag('/items/medium_talisman_belt', 4)];
        expect(pick({})).toEqual({ hrid: DRAGON, level: 4 });
        // And the other way round, on game data that still lists the old names
        const f = readBeltFacts(true, BELT_ITEMS);
        expect(f.held).toEqual([{ hrid: '/items/medium_talisman_belt', level: 4, where: 'bag' }]);
        live.inventory = [bag(ORION, 1)];
        expect(readBeltFacts(true, BELT_ITEMS).held[0].hrid).toBe('/items/large_talisman_belt');
    });

    test('no belt the level allows: none is picked, and it says why', () => {
        live.skills[0].level = 812;
        expect(pick({ [`${SMALL}@0`]: 1 })).toBeNull();
        expect(noUsableBeltText(beltChoices(items, facts()))).toBe(
            'No belt fits your level yet: Talisman Belt needs total level 1000, you have 812. Pick one to try it anyway.'
        );
    });

    test('a level that has not loaded is not a level too low', () => {
        live.skills = null;
        const f = facts();
        const choices = beltChoices(items, f);
        expect(choices.every((c) => c.usable === null)).toBe(true);
        const belt = defaultTriedBelt(choices, f, prices({}));
        expect(belt.hrid).toBe(SMALL);
        const tried = describeTriedBelt(belt, items, f, prices({}));
        expect(pickerNote(belt, choices, f, tried)).toBe(
            'Belt price not known: none for sale at +0; needs total level 1000 (your level has not loaded).'
        );
    });

    test('an Iron Cow starts on the lowest belt, prices or not', () => {
        live.mode = 'ironcow';
        expect(pick({ [`${ORION}@0`]: 1 }).hrid).toBe(SMALL);
        expect(triedBeltCost({ hrid: ORION, level: 0 }, facts(), prices({ [`${ORION}@0`]: 1 }))).toEqual({
            kind: 'ironcow',
            price: null,
        });
    });
});

describe('what it costs', () => {
    test('a level with no listing is not priced from +0', () => {
        const table = prices({ [`${ORION}@0`]: 8e8 });
        expect(triedBeltCost({ hrid: ORION, level: 0 }, facts(), table)).toEqual({ kind: 'priced', price: 8e8 });
        expect(triedBeltCost({ hrid: ORION, level: 5 }, facts(), table)).toEqual({ kind: 'unpriced', price: null });
    });

    test('held: free at its own level only', () => {
        live.inventory = [bag(ORION, 5)];
        const table = prices({ [`${ORION}@6`]: 9e8 });
        expect(triedBeltCost({ hrid: ORION, level: 5 }, facts(), table)).toEqual({ kind: 'bag', price: 0 });
        const belt = { hrid: ORION, level: 6 };
        const f = facts();
        const tried = describeTriedBelt(belt, items, f, table);
        expect(tried.cost).toEqual({ kind: 'priced', price: 9e8 });
        expect(pickerNote(belt, beltChoices(items, f), f, tried)).toBe('900.0M coins to buy now; you have one at +5.');
    });

    test('worn on the character while the measured loadout has none: free, and said', () => {
        live.equipment.set('/item_locations/belt', { itemHrid: ORION, enhancementLevel: 2 });
        const f = facts();
        expect(triedBeltCost({ hrid: ORION, level: 2 }, f, prices({}))).toEqual({ kind: 'worn', price: 0 });
        expect(defaultTriedBelt(beltChoices(items, f), f, prices({}))).toEqual({ hrid: ORION, level: 2 });
    });

    test("a teammate gets none of this character's bag, level or game mode", () => {
        live.inventory = [bag(ORION, 5)];
        live.mode = 'ironcow';
        live.skills[0].level = 1;
        const f = readBeltFacts(false, items);
        expect(f).toEqual({ isSelf: false, held: [], levels: null, ironCow: false });
        const belt = { hrid: ORION, level: 5 };
        const tried = describeTriedBelt(belt, items, f, prices({ [`${ORION}@5`]: 1e9 }));
        expect(pickerNote(belt, beltChoices(items, f), f, tried)).toBe(
            '1.0B coins to buy now; needs total level 1500 (their level is not known here).'
        );
    });
});

test('a tried belt goes on a copy: the build is not changed', () => {
    const dto = Object.freeze({
        hrid: '/players/1',
        equipment: Object.freeze({ '/equipment_types/head': { hrid: 'h' } }),
    });
    const out = withTriedBelt(dto, { hrid: STAR, level: 3 });
    expect(out.equipment).toEqual({
        '/equipment_types/head': { hrid: 'h' },
        '/equipment_types/belt': { hrid: STAR, enhancementLevel: 3 },
    });
    expect(dto.equipment['/equipment_types/belt']).toBeUndefined();
    expect(triedBeltKey({ hrid: STAR, level: 3 })).toBe(`${STAR}@3`);
    expect(triedBeltKey(null)).toBe('');
});

test('priced at the lowest one for sale, whatever side the pricing mode buys at', () => {
    // The live market file of 2026-12-24 20:06 UTC: a Dragon Belt had an offer at 20M and sellers from 996M
    const book = {
        [SMALL]: { ask: 285_000_000, bid: 256_000_000 },
        [DRAGON]: { ask: 996_000_000, bid: 20_080_000 },
        [ORION]: { ask: null, bid: 457_600_000 },
        [STAR]: { ask: null, bid: 417_600_000 },
    };
    // A profit mode that buys at the offers, unless the caller names a side of the book
    const optimistic = (hrid, { enhancementLevel, mode = 'bid' }) => {
        const price = enhancementLevel === 0 ? book[hrid][mode] : null;
        return { price, source: price === null ? null : 'book' };
    };
    const f = { isSelf: true, held: [], levels: { '/skills/total_level': 1980 }, ironCow: false };
    expect(defaultTriedBelt(beltChoices(items, f), f, optimistic)).toEqual({ hrid: SMALL, level: 0 });
    expect(triedBeltCost({ hrid: DRAGON, level: 0 }, f, optimistic)).toEqual({ kind: 'priced', price: 996_000_000 });
    expect(triedBeltCost({ hrid: ORION, level: 0 }, f, optimistic)).toEqual({ kind: 'unpriced', price: null });
});
