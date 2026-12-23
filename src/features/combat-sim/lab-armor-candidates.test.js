/**
 * Tests for the forced Lab Sim armor candidates: style matching, enhancement
 * resolution, and the set combinations.
 */

import { describe, test, expect } from 'vitest';
import {
    ANCHORBOUND_HRIDS,
    DEFAULT_ARMOR_ENHANCEMENT,
    findElementalArmor,
    findElementalWeapon,
    findTopTierArmor,
    getEquippedWeapon,
    generateLabArmorCandidates,
    getLoadoutElements,
    getWeaponStyleFamily,
    labelItemWithLevel,
    resolveItemEnhancement,
    styleFamilyOfStats,
} from './lab-armor-candidates.js';

const BODY = '/equipment_types/body';
const LEGS = '/equipment_types/legs';

function armor(name, type, itemLevel, combatStats) {
    return { name, itemLevel, equipmentDetail: { type, combatStats } };
}

function gameData() {
    return {
        itemDetailMap: {
            '/items/anchorbound_plate_body': armor('Anchorbound Plate Body', BODY, 95, { armor: 50 }),
            '/items/anchorbound_plate_legs': armor('Anchorbound Plate Legs', LEGS, 95, { armor: 40 }),
            '/items/kraken_tunic': armor('Kraken Tunic', BODY, 95, { rangedDamage: 0.1, rangedAccuracy: 0.08 }),
            '/items/kraken_chaps': armor('Kraken Chaps', LEGS, 95, { rangedDamage: 0.08 }),
            '/items/maelstrom_plate_body': armor('Maelstrom Plate Body', BODY, 95, { smashDamage: 0.1 }),
            '/items/maelstrom_plate_legs': armor('Maelstrom Plate Legs', LEGS, 95, { slashDamage: 0.08 }),
            '/items/old_tunic': armor('Old Tunic', BODY, 60, { rangedDamage: 0.05 }),
            '/items/kraken_tunic_refined': armor('Kraken Tunic (R)', BODY, 95, { rangedDamage: 0.2 }),
            '/items/bow': armor('Bow', '/equipment_types/two_hand', 90, { rangedDamage: 1 }),
            '/items/sword': armor('Sword', '/equipment_types/main_hand', 90, { slashDamage: 1 }),
            '/items/staff': armor('Staff', '/equipment_types/two_hand', 90, { magicDamage: 1 }),
        },
    };
}

function player(equipment) {
    return { hrid: 'player1', equipment };
}

describe('styleFamilyOfStats', () => {
    test('classifies by the dominant offensive stat', () => {
        expect(styleFamilyOfStats({ rangedDamage: 0.1 })).toBe('ranged');
        expect(styleFamilyOfStats({ magicDamage: 0.1 })).toBe('magic');
        expect(styleFamilyOfStats({ slashDamage: 0.1 })).toBe('melee');
        expect(styleFamilyOfStats({ stabAccuracy: 0.1 })).toBe('melee');
    });

    test('treats elemental amplify as magic', () => {
        expect(styleFamilyOfStats({ fireAmplify: 0.05 })).toBe('magic');
    });

    test('armor with no offensive stats is style-neutral', () => {
        expect(styleFamilyOfStats({ armor: 50, evasion: 10 })).toBe('defensive');
        expect(styleFamilyOfStats(null)).toBe('defensive');
    });
});

describe('getWeaponStyleFamily', () => {
    test('reads a two-handed weapon', () => {
        expect(getWeaponStyleFamily(player({ '/equipment_types/two_hand': { hrid: '/items/bow' } }), gameData())).toBe(
            'ranged'
        );
    });

    test('reads a main-hand weapon', () => {
        expect(
            getWeaponStyleFamily(player({ '/equipment_types/main_hand': { hrid: '/items/sword' } }), gameData())
        ).toBe('melee');
    });

    test('falls back to neutral when unarmed', () => {
        expect(getWeaponStyleFamily(player({}), gameData())).toBe('defensive');
    });
});

describe('findTopTierArmor', () => {
    test('picks the top item level matching the weapon style', () => {
        expect(findTopTierArmor(BODY, 'ranged', gameData()).hrid).toBe('/items/kraken_tunic');
        expect(findTopTierArmor(BODY, 'melee', gameData()).hrid).toBe('/items/maelstrom_plate_body');
    });

    test('never returns a lower tier just because the style matches', () => {
        // Old Tunic is ranged too, but two tiers down
        expect(findTopTierArmor(BODY, 'ranged', gameData()).itemLevel).toBe(95);
    });

    test('falls back to style-neutral armor when no top-tier piece matches', () => {
        // Nothing at the top tier is magic, so the neutral plate wins
        expect(findTopTierArmor(BODY, 'magic', gameData()).hrid).toBe('/items/anchorbound_plate_body');
    });

    test('skips refined variants', () => {
        expect(findTopTierArmor(BODY, 'ranged', gameData()).hrid).not.toBe('/items/kraken_tunic_refined');
    });

    test('returns null for a slot with no armor', () => {
        expect(findTopTierArmor('/equipment_types/pouch', 'melee', gameData())).toBe(null);
    });
});

describe('resolveItemEnhancement', () => {
    const hrid = '/items/anchorbound_plate_body';

    test('uses the equipped level first', () => {
        const dto = player({ [BODY]: { hrid, enhancementLevel: 12 } });
        const inventory = [{ itemHrid: hrid, enhancementLevel: 3, count: 1 }];
        expect(resolveItemEnhancement(hrid, dto, inventory)).toBe(12);
    });

    test('falls back to the best copy in inventory', () => {
        const inventory = [
            { itemHrid: hrid, enhancementLevel: 4, count: 1, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: hrid, enhancementLevel: 9, count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(resolveItemEnhancement(hrid, player({}), inventory)).toBe(9);
    });

    test('counts a copy the character is wearing that the analyzed loadout does not list', () => {
        const inventory = [
            { itemHrid: hrid, enhancementLevel: 15, count: 1, itemLocationHrid: '/item_locations/body' },
            { itemHrid: hrid, enhancementLevel: 4, count: 1, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(resolveItemEnhancement(hrid, player({}), inventory)).toBe(15);
        // A worn row without a count is one copy
        expect(
            resolveItemEnhancement(hrid, player({}), [
                { itemHrid: hrid, enhancementLevel: 6, itemLocationHrid: '/item_locations/body' },
            ])
        ).toBe(6);
    });

    test('a loadout wearing a lower level than the character holds is sized at the best held copy', () => {
        const dto = player({ [BODY]: { hrid, enhancementLevel: 3 } });
        const inventory = [{ itemHrid: hrid, enhancementLevel: 9, count: 1, itemLocationHrid: '/item_locations/body' }];
        expect(resolveItemEnhancement(hrid, dto, inventory)).toBe(9);
        // Nothing held (a party member): the loadout's own level stands
        expect(resolveItemEnhancement(hrid, dto, null)).toBe(3);
    });

    test('ignores empty stacks and copies escrowed by a market listing', () => {
        const inventory = [
            { itemHrid: hrid, enhancementLevel: 15, count: 1, itemLocationHrid: '/item_locations/marketplace' },
            { itemHrid: hrid, enhancementLevel: 11, count: 0, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(resolveItemEnhancement(hrid, player({}), inventory)).toBe(DEFAULT_ARMOR_ENHANCEMENT);
    });

    test('defaults when neither equipped nor owned', () => {
        expect(resolveItemEnhancement(hrid, player({}), [])).toBe(7);
        expect(resolveItemEnhancement(hrid, player({}), null)).toBe(7);
    });
});

describe('generateLabArmorCandidates', () => {
    const rangedLoadout = () => player({ '/equipment_types/two_hand': { hrid: '/items/bow' } });

    test('offers both sets alone, as pairs, and crossed', () => {
        const candidates = generateLabArmorCandidates(rangedLoadout(), gameData(), []);

        const singles = candidates.filter((c) => Object.keys(c.addedSlots).length === 1);
        const pairs = candidates.filter((c) => Object.keys(c.addedSlots).length === 2);

        // Anchorbound body, Anchorbound legs, Kraken tunic, Kraken chaps
        expect(singles).toHaveLength(4);
        // 2 body options x 2 legs options
        expect(pairs).toHaveLength(4);

        const pairKeys = pairs.map((c) => `${c.addedSlots[BODY].hrid}+${c.addedSlots[LEGS].hrid}`).sort();
        expect(pairKeys).toEqual([
            '/items/anchorbound_plate_body+/items/anchorbound_plate_legs',
            '/items/anchorbound_plate_body+/items/kraken_chaps',
            '/items/kraken_tunic+/items/anchorbound_plate_legs',
            '/items/kraken_tunic+/items/kraken_chaps',
        ]);
    });

    test('defaults every piece to +7 when none are owned', () => {
        const candidates = generateLabArmorCandidates(rangedLoadout(), gameData(), []);
        for (const candidate of candidates) {
            for (const item of Object.values(candidate.addedSlots)) {
                expect(item.enhancementLevel).toBe(7);
            }
        }
    });

    test('uses owned and equipped levels per piece', () => {
        const dto = player({
            '/equipment_types/two_hand': { hrid: '/items/bow' },
            [BODY]: { hrid: '/items/anchorbound_plate_body', enhancementLevel: 13 },
        });
        const inventory = [
            {
                itemHrid: '/items/kraken_tunic',
                enhancementLevel: 5,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const candidates = generateLabArmorCandidates(dto, gameData(), inventory);

        const anchorBody = candidates.find((c) => c.addedSlots[BODY]?.hrid === '/items/anchorbound_plate_body');
        const krakenBody = candidates.find((c) => c.addedSlots[BODY]?.hrid === '/items/kraken_tunic');
        expect(anchorBody.addedSlots[BODY].enhancementLevel).toBe(13);
        expect(krakenBody.addedSlots[BODY].enhancementLevel).toBe(5);
    });

    test('skips the combination already worn', () => {
        const dto = player({
            '/equipment_types/two_hand': { hrid: '/items/bow' },
            [BODY]: { hrid: '/items/kraken_tunic', enhancementLevel: 7 },
        });
        const candidates = generateLabArmorCandidates(dto, gameData(), []);

        // The body-only Kraken swap is a no-op; the pairs that include it are not
        const bodyOnlyKraken = candidates.find(
            (c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[BODY]?.hrid === '/items/kraken_tunic'
        );
        expect(bodyOnlyKraken).toBeUndefined();
        expect(candidates.some((c) => c.addedSlots[LEGS]?.hrid === '/items/kraken_chaps')).toBe(true);
    });

    test('credits the gear it replaces and clears nothing', () => {
        const dto = player({
            '/equipment_types/two_hand': { hrid: '/items/bow' },
            [BODY]: { hrid: '/items/old_tunic', enhancementLevel: 4 },
        });
        const candidates = generateLabArmorCandidates(dto, gameData(), []);
        const bodySwap = candidates.find(
            (c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[BODY]?.hrid === '/items/kraken_tunic'
        );

        expect(bodySwap.type).toBe('cross_slot');
        expect(bodySwap.clearedSlots).toEqual([]);
        expect(bodySwap.removedItems).toEqual([{ hrid: '/items/old_tunic', enhancementLevel: 4 }]);
        expect(bodySwap.description).toBe('Old Tunic +4 → Kraken Tunic +7');
    });

    test('describes a pair as one swap of both pieces', () => {
        const dto = player({
            '/equipment_types/two_hand': { hrid: '/items/bow' },
            [BODY]: { hrid: '/items/old_tunic', enhancementLevel: 4 },
        });
        const candidates = generateLabArmorCandidates(dto, gameData(), []);
        const pair = candidates.find(
            (c) =>
                c.addedSlots[BODY]?.hrid === '/items/anchorbound_plate_body' &&
                c.addedSlots[LEGS]?.hrid === '/items/anchorbound_plate_legs'
        );

        expect(pair.description).toBe('Old Tunic +4 + empty → Anchorbound Plate Body +7 + Anchorbound Plate Legs +7');
        expect(pair.removedItems).toEqual([{ hrid: '/items/old_tunic', enhancementLevel: 4 }]);
    });

    test('shows per-piece levels when a pair mixes them', () => {
        const dto = player({ '/equipment_types/two_hand': { hrid: '/items/bow' } });
        const inventory = [
            {
                itemHrid: '/items/anchorbound_plate_legs',
                enhancementLevel: 10,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const candidates = generateLabArmorCandidates(dto, gameData(), inventory);
        const pair = candidates.find(
            (c) =>
                c.addedSlots[BODY]?.hrid === '/items/anchorbound_plate_body' &&
                c.addedSlots[LEGS]?.hrid === '/items/anchorbound_plate_legs'
        );

        expect(pair.description).toBe('empty + empty → Anchorbound Plate Body +7 + Anchorbound Plate Legs +10');
    });

    test('no swap label ends in an aggregate level any more', () => {
        // "… → Royal Fire Robe Top + Royal Fire Robe Bottoms (+7)" claimed one
        // level for the whole change and said nothing about the gear coming off.
        // Every piece on both sides carries its own now, so the trailing bracket
        // has no job left — and a `(+7/+10)` fallback nobody could map back onto
        // the pieces it belonged to goes with it.
        const dto = player({
            '/equipment_types/two_hand': { hrid: '/items/bow' },
            [BODY]: { hrid: '/items/old_tunic', enhancementLevel: 4 },
        });

        for (const candidate of generateLabArmorCandidates(dto, gameData(), [])) {
            expect(candidate.description).not.toMatch(/\(\+[\d/+]+\)$/);
            // Both sides of the arrow, item by item
            const [from, to] = candidate.description.split(' → ');
            expect(to.split(' + ')).toHaveLength(Object.keys(candidate.addedSlots).length);
            expect(from.split(' + ')).toHaveLength(Object.keys(candidate.addedSlots).length);
        }
    });

    test('labels one item at a time', () => {
        expect(labelItemWithLevel('Kraken Tunic', 7)).toBe('Kraken Tunic +7');
        // A +0 piece is written the way the game writes it, with no "+0" on it
        expect(labelItemWithLevel('Kraken Tunic', 0)).toBe('Kraken Tunic');
        expect(labelItemWithLevel('Kraken Tunic')).toBe('Kraken Tunic');
    });

    test('describes an empty slot as empty', () => {
        const candidates = generateLabArmorCandidates(rangedLoadout(), gameData(), []);
        const bodySwap = candidates.find(
            (c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[BODY]?.hrid === '/items/kraken_tunic'
        );
        expect(bodySwap.description).toBe('empty → Kraken Tunic +7');
        expect(bodySwap.removedItems).toEqual([]);
    });

    test('collapses duplicates when Anchorbound is itself the top-tier match', () => {
        // A melee-neutral loadout picks the Anchorbound plate as top tier too
        const dto = player({});
        const candidates = generateLabArmorCandidates(dto, gameData(), []);
        const keys = candidates.map((c) =>
            Object.entries(c.addedSlots)
                .map(([slot, item]) => `${slot}=${item.hrid}`)
                .sort()
                .join('|')
        );
        expect(new Set(keys).size).toBe(keys.length);
    });

    test('returns nothing without game data', () => {
        expect(generateLabArmorCandidates(player({}), null, [])).toEqual([]);
        expect(generateLabArmorCandidates(null, gameData(), [])).toEqual([]);
    });

    test('exports the Anchorbound pieces it forces', () => {
        expect(ANCHORBOUND_HRIDS).toEqual(['/items/anchorbound_plate_body', '/items/anchorbound_plate_legs']);
    });

    describe('a held ★ copy of a forced piece', () => {
        const LEGS_R = '/items/anchorbound_plate_legs_refined';
        const withStar = () => {
            const data = gameData();
            data.itemDetailMap[LEGS_R] = armor('Anchorbound Plate Legs ★', LEGS, 95, { armor: 55 });
            return data;
        };
        const copy = (itemHrid, enhancementLevel, itemLocationHrid = '/item_locations/inventory') => ({
            itemHrid,
            enhancementLevel,
            count: 1,
            itemLocationHrid,
        });
        const legsOf = (candidates) => candidates.map((c) => c.addedSlots[LEGS]).filter(Boolean);

        test('is offered in place of the plain piece, alone and in every pair, at the level held', () => {
            const candidates = generateLabArmorCandidates(rangedLoadout(), withStar(), [copy(LEGS_R, 10)]);
            const stars = legsOf(candidates).filter((piece) => piece.hrid === LEGS_R);
            // Alone, and with each of the two body options
            expect(stars).toHaveLength(3);
            for (const piece of stars) expect(piece.enhancementLevel).toBe(10);
            const single = candidates.find(
                (c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[LEGS]?.hrid === LEGS_R
            );
            expect(single.description).toBe('empty → Anchorbound Plate Legs ★ +10');
            // The plain piece at the assumed +7 is worse than the ★ +10 held, so it is not offered at all
            expect(legsOf(candidates).some((p) => p.hrid === '/items/anchorbound_plate_legs')).toBe(false);
        });

        test('a held ★ below a plain copy held higher leaves both offered', () => {
            const candidates = generateLabArmorCandidates(rangedLoadout(), withStar(), [
                copy(LEGS_R, 5),
                copy('/items/anchorbound_plate_legs', 12),
            ]);
            const legs = legsOf(candidates).map((p) => `${p.hrid}@${p.enhancementLevel}`);
            expect(legs).toContain(`${LEGS_R}@5`);
            expect(legs).toContain('/items/anchorbound_plate_legs@12');
        });

        test('worn by the character now (another loadout) counts as held', () => {
            const candidates = generateLabArmorCandidates(rangedLoadout(), withStar(), [
                copy(LEGS_R, 12, '/item_locations/legs'),
            ]);
            expect(legsOf(candidates).filter((p) => p.hrid === LEGS_R && p.enhancementLevel === 12)).toHaveLength(3);
        });

        test('never offered unowned, or when the copy is escrowed by a market listing', () => {
            // `kraken_tunic_refined` is in the game data and never held
            for (const inventory of [[], [copy(LEGS_R, 10, '/item_locations/marketplace')]]) {
                const candidates = generateLabArmorCandidates(rangedLoadout(), withStar(), inventory);
                const hrids = candidates.flatMap((c) => Object.values(c.addedSlots).map((p) => p.hrid));
                expect(hrids).not.toContain(LEGS_R);
                expect(hrids).not.toContain('/items/kraken_tunic_refined');
            }
        });

        test('the loadout already wearing it at that level gets no row for it alone', () => {
            const dto = player({
                '/equipment_types/two_hand': { hrid: '/items/bow' },
                [LEGS]: { hrid: LEGS_R, enhancementLevel: 10 },
            });
            const candidates = generateLabArmorCandidates(dto, withStar(), [copy(LEGS_R, 10, '/item_locations/legs')]);
            expect(
                candidates.some((c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[LEGS]?.hrid === LEGS_R)
            ).toBe(false);
            // Still paired with a body piece, at the level worn
            expect(legsOf(candidates).filter((p) => p.hrid === LEGS_R)).toHaveLength(2);
        });
    });
});

describe('elemental magic armor', () => {
    const NATURE = '/damage_types/nature';
    const FIRE = '/damage_types/fire';

    /** Mirrors the reported loadout: a Nature trident cast alongside Fireball. */
    function magicGameData() {
        return {
            itemDetailMap: {
                '/items/anchorbound_plate_body': armor('Anchorbound Plate Body', BODY, 95, { armor: 50 }),
                '/items/anchorbound_plate_legs': armor('Anchorbound Plate Legs', LEGS, 95, { armor: 40 }),
                '/items/royal_fire_robe_top': armor('Royal Fire Robe Top', BODY, 95, { fireAmplify: 0.12 }),
                '/items/royal_fire_robe_bottoms': armor('Royal Fire Robe Bottoms', LEGS, 95, { fireAmplify: 0.1 }),
                '/items/royal_nature_robe_top': armor('Royal Nature Robe Top', BODY, 95, { natureAmplify: 0.12 }),
                '/items/royal_nature_robe_bottoms': armor('Royal Nature Robe Bottoms', LEGS, 95, {
                    natureAmplify: 0.1,
                }),
                '/items/old_nature_robe_top': armor('Old Nature Robe Top', BODY, 70, { natureAmplify: 0.2 }),
                '/items/blooming_trident': armor('Blooming Trident', '/equipment_types/main_hand', 95, {
                    magicDamage: 0.5,
                    natureAmplify: 0.3,
                    damageType: NATURE,
                }),
                '/items/blazing_trident': armor('Blazing Trident', '/equipment_types/main_hand', 95, {
                    magicDamage: 0.5,
                    fireAmplify: 0.3,
                    damageType: FIRE,
                }),
                '/items/flame_wand': armor('Flame Wand', '/equipment_types/main_hand', 80, {
                    magicDamage: 0.3,
                    damageType: FIRE,
                }),
            },
            abilityDetailMap: {
                '/abilities/fireball': { abilityEffects: [{ damageType: FIRE }] },
                '/abilities/firestorm': { abilityEffects: [{ damageType: FIRE }] },
                '/abilities/entangle': { abilityEffects: [{ damageType: NATURE }] },
                '/abilities/haste': { abilityEffects: [{ damageType: '' }] },
            },
        };
    }

    const natureTridentWithFireSpells = () => ({
        hrid: 'player1',
        equipment: { '/equipment_types/main_hand': { hrid: '/items/blooming_trident' } },
        abilities: [{ hrid: '/abilities/fireball' }, { hrid: '/abilities/firestorm' }, null],
    });

    describe('getLoadoutElements', () => {
        test('reports the weapon element first, then ability elements', () => {
            expect(getLoadoutElements(natureTridentWithFireSpells(), magicGameData())).toEqual([NATURE, FIRE]);
        });

        test('collapses to one element when weapon and spells agree', () => {
            const dto = {
                equipment: { '/equipment_types/main_hand': { hrid: '/items/blooming_trident' } },
                abilities: [{ hrid: '/abilities/entangle' }],
            };
            expect(getLoadoutElements(dto, magicGameData())).toEqual([NATURE]);
        });

        test('orders ability elements by how many abilities use them', () => {
            const dto = {
                equipment: {},
                abilities: [
                    { hrid: '/abilities/fireball' },
                    { hrid: '/abilities/firestorm' },
                    { hrid: '/abilities/entangle' },
                ],
            };
            expect(getLoadoutElements(dto, magicGameData())).toEqual([FIRE, NATURE]);
        });

        test('ignores abilities that deal no elemental damage', () => {
            const dto = { equipment: {}, abilities: [{ hrid: '/abilities/haste' }] };
            expect(getLoadoutElements(dto, magicGameData())).toEqual([]);
        });

        test('returns nothing for a physical loadout', () => {
            expect(
                getLoadoutElements(player({ '/equipment_types/two_hand': { hrid: '/items/bow' } }), gameData())
            ).toEqual([]);
        });
    });

    describe('findElementalArmor', () => {
        test('picks the top-tier piece amplifying that element', () => {
            expect(findElementalArmor(BODY, NATURE, magicGameData()).hrid).toBe('/items/royal_nature_robe_top');
            expect(findElementalArmor(BODY, FIRE, magicGameData()).hrid).toBe('/items/royal_fire_robe_top');
        });

        test('does not drop a tier for a bigger amplify', () => {
            // Old Nature Robe Top amplifies more but is 25 levels down
            expect(findElementalArmor(BODY, NATURE, magicGameData()).itemLevel).toBe(95);
        });

        test('returns null when nothing amplifies the element', () => {
            expect(findElementalArmor(BODY, '/damage_types/water', magicGameData())).toBe(null);
            expect(findElementalArmor(BODY, '/damage_types/physical', magicGameData())).toBe(null);
        });
    });

    test('offers both robe sets when the weapon and spells differ', () => {
        const candidates = generateLabArmorCandidates(natureTridentWithFireSpells(), magicGameData(), []);
        const bodyHrids = new Set(candidates.map((c) => c.addedSlots[BODY]?.hrid).filter(Boolean));

        expect(bodyHrids).toContain('/items/royal_nature_robe_top');
        expect(bodyHrids).toContain('/items/royal_fire_robe_top');
        expect(bodyHrids).toContain('/items/anchorbound_plate_body');

        // 3 body options x 3 legs options
        expect(candidates.filter((c) => Object.keys(c.addedSlots).length === 2)).toHaveLength(9);
    });

    test('offers only the matching set when weapon and spells agree', () => {
        const dto = {
            equipment: { '/equipment_types/main_hand': { hrid: '/items/blooming_trident' } },
            abilities: [{ hrid: '/abilities/entangle' }],
        };
        const candidates = generateLabArmorCandidates(dto, magicGameData(), []);
        const bodyHrids = new Set(candidates.map((c) => c.addedSlots[BODY]?.hrid).filter(Boolean));

        expect(bodyHrids).toContain('/items/royal_nature_robe_top');
        expect(bodyHrids).not.toContain('/items/royal_fire_robe_top');
    });

    test('pairs each robe set with itself and across sets', () => {
        const candidates = generateLabArmorCandidates(natureTridentWithFireSpells(), magicGameData(), []);
        const pairKeys = candidates
            .filter((c) => Object.keys(c.addedSlots).length === 2)
            .map((c) => `${c.addedSlots[BODY].hrid}+${c.addedSlots[LEGS].hrid}`);

        expect(pairKeys).toContain('/items/royal_nature_robe_top+/items/royal_nature_robe_bottoms');
        expect(pairKeys).toContain('/items/royal_fire_robe_top+/items/royal_fire_robe_bottoms');
        expect(pairKeys).toContain('/items/anchorbound_plate_body+/items/royal_nature_robe_bottoms');
    });
});

describe('elemental weapon swaps', () => {
    const NATURE = '/damage_types/nature';
    const FIRE = '/damage_types/fire';

    function magicGameData() {
        return {
            itemDetailMap: {
                '/items/anchorbound_plate_body': armor('Anchorbound Plate Body', BODY, 95, { armor: 50 }),
                '/items/anchorbound_plate_legs': armor('Anchorbound Plate Legs', LEGS, 95, { armor: 40 }),
                '/items/royal_fire_robe_top': armor('Royal Fire Robe Top', BODY, 95, { fireAmplify: 0.12 }),
                '/items/royal_fire_robe_bottoms': armor('Royal Fire Robe Bottoms', LEGS, 95, { fireAmplify: 0.1 }),
                '/items/royal_nature_robe_top': armor('Royal Nature Robe Top', BODY, 95, { natureAmplify: 0.12 }),
                '/items/royal_nature_robe_bottoms': armor('Royal Nature Robe Bottoms', LEGS, 95, {
                    natureAmplify: 0.1,
                }),
                '/items/blooming_trident': armor('Blooming Trident', '/equipment_types/main_hand', 95, {
                    magicDamage: 0.5,
                    damageType: NATURE,
                }),
                '/items/blazing_trident': armor('Blazing Trident', '/equipment_types/main_hand', 95, {
                    magicDamage: 0.5,
                    damageType: FIRE,
                }),
                '/items/flame_wand': armor('Flame Wand', '/equipment_types/main_hand', 95, {
                    magicDamage: 0.4,
                    damageType: FIRE,
                }),
            },
            abilityDetailMap: {
                '/abilities/fireball': { abilityEffects: [{ damageType: FIRE }] },
                '/abilities/entangle': { abilityEffects: [{ damageType: NATURE }] },
            },
        };
    }

    const natureTridentFireSpells = () => ({
        hrid: 'player1',
        equipment: { '/equipment_types/main_hand': { hrid: '/items/blooming_trident', enhancementLevel: 7 } },
        abilities: [{ hrid: '/abilities/fireball' }],
    });

    describe('getEquippedWeapon', () => {
        test('reports the weapon slot, name and damage type', () => {
            expect(getEquippedWeapon(natureTridentFireSpells(), magicGameData())).toMatchObject({
                slot: '/equipment_types/main_hand',
                hrid: '/items/blooming_trident',
                damageType: NATURE,
            });
        });

        test('returns null when unarmed', () => {
            expect(getEquippedWeapon({ equipment: {} }, magicGameData())).toBe(null);
        });
    });

    describe('findElementalWeapon', () => {
        test('prefers the same weapon class in the other element', () => {
            const weapon = getEquippedWeapon(natureTridentFireSpells(), magicGameData());
            // Flame Wand is also fire and same tier, but a Trident maps to a Trident
            expect(findElementalWeapon(weapon, FIRE, magicGameData()).hrid).toBe('/items/blazing_trident');
        });

        test('never returns the weapon already equipped', () => {
            const weapon = getEquippedWeapon(natureTridentFireSpells(), magicGameData());
            expect(findElementalWeapon(weapon, NATURE, magicGameData())).toBe(null);
        });

        test('returns null for an element with no weapon', () => {
            const weapon = getEquippedWeapon(natureTridentFireSpells(), magicGameData());
            expect(findElementalWeapon(weapon, '/damage_types/water', magicGameData())).toBe(null);
        });
    });

    test('sims the spells-element weapon alone and with its robes', () => {
        const candidates = generateLabArmorCandidates(natureTridentFireSpells(), magicGameData(), []);
        const withWeapon = candidates.filter((c) => c.addedSlots['/equipment_types/main_hand']);

        expect(withWeapon).toHaveLength(2);
        for (const candidate of withWeapon) {
            expect(candidate.addedSlots['/equipment_types/main_hand'].hrid).toBe('/items/blazing_trident');
        }

        const full = withWeapon.find((c) => Object.keys(c.addedSlots).length === 3);
        expect(full.addedSlots[BODY].hrid).toBe('/items/royal_fire_robe_top');
        expect(full.addedSlots[LEGS].hrid).toBe('/items/royal_fire_robe_bottoms');
        expect(full.description).toBe(
            'Blooming Trident +7 + empty + empty → Blazing Trident +7 + Royal Fire Robe Top +7 + Royal Fire Robe Bottoms +7'
        );
    });

    test('a held ★ copy of the spells-element weapon is tried the same two ways, at its held level', () => {
        const data = magicGameData();
        data.itemDetailMap['/items/blazing_trident_refined'] = armor(
            'Blazing Trident ★',
            '/equipment_types/main_hand',
            95,
            { magicDamage: 0.6, damageType: FIRE }
        );
        const inventory = [
            {
                itemHrid: '/items/blazing_trident_refined',
                enhancementLevel: 10,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const candidates = generateLabArmorCandidates(natureTridentFireSpells(), data, inventory);
        const weapons = candidates
            .map((c) => c.addedSlots['/equipment_types/main_hand'])
            .filter(Boolean)
            .map((piece) => `${piece.hrid}@${piece.enhancementLevel}`)
            .sort();
        // The held ★ +10 is better than the plain one at +7, which is not offered
        expect(weapons).toEqual(['/items/blazing_trident_refined@10', '/items/blazing_trident_refined@10']);
    });

    test('the weapon with its robes uses the ★ robes held, never plain ones at an assumed level', () => {
        const data = magicGameData();
        data.itemDetailMap['/items/royal_fire_robe_top_refined'] = armor('Royal Fire Robe Top ★', BODY, 95, {
            fireAmplify: 0.15,
        });
        data.itemDetailMap['/items/royal_fire_robe_bottoms_refined'] = armor('Royal Fire Robe Bottoms ★', LEGS, 95, {
            fireAmplify: 0.13,
        });
        const held = (itemHrid, enhancementLevel) => ({
            itemHrid,
            enhancementLevel,
            count: 1,
            itemLocationHrid: '/item_locations/inventory',
        });
        const inventory = [
            held('/items/royal_fire_robe_top_refined', 10),
            held('/items/royal_fire_robe_bottoms_refined', 5),
        ];
        const full = generateLabArmorCandidates(natureTridentFireSpells(), data, inventory)
            .filter((c) => Object.keys(c.addedSlots).length === 3)
            .map((c) =>
                [BODY, LEGS].map((slot) => `${c.addedSlots[slot].hrid}@${c.addedSlots[slot].enhancementLevel}`)
            );
        // The ★ top +10 beats a plain +7; the ★ bottoms +5 do not, so both bottoms are tried
        expect(full).toEqual([
            ['/items/royal_fire_robe_top_refined@10', '/items/royal_fire_robe_bottoms@7'],
            ['/items/royal_fire_robe_top_refined@10', '/items/royal_fire_robe_bottoms_refined@5'],
        ]);
    });

    test('robes already worn add no second row for the weapon', () => {
        const dto = natureTridentFireSpells();
        dto.equipment[BODY] = { hrid: '/items/royal_fire_robe_top', enhancementLevel: 9 };
        dto.equipment[LEGS] = { hrid: '/items/royal_fire_robe_bottoms', enhancementLevel: 9 };
        const withWeapon = generateLabArmorCandidates(dto, magicGameData(), []).filter(
            (c) => c.addedSlots['/equipment_types/main_hand']
        );
        expect(withWeapon.map((c) => Object.keys(c.addedSlots).length)).toEqual([1]);
    });

    describe('level requirements', () => {
        const needs = (item, skill, level) => {
            item.equipmentDetail.levelRequirements = [{ skillHrid: `/skills/${skill}`, level }];
        };
        /** The game's own requirements: 95 for the plain tier (Defense for plate), 110 for a ★ robe */
        const leveledData = () => {
            const data = magicGameData();
            const map = data.itemDetailMap;
            map['/items/royal_fire_robe_top_refined'] = armor('Royal Fire Robe Top ★', BODY, 95, { fireAmplify: 0.15 });
            for (const [hrid, item] of Object.entries(map)) {
                if (hrid.includes('anchorbound')) needs(item, 'defense', 95);
                else needs(item, 'magic', hrid.endsWith('_refined') ? 110 : 95);
            }
            return data;
        };
        const heldStar = [
            {
                itemHrid: '/items/royal_fire_robe_top_refined',
                enhancementLevel: 10,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const offered = (dto) =>
            new Set(
                generateLabArmorCandidates(dto, leveledData(), heldStar).flatMap((c) =>
                    Object.values(c.addedSlots).map((piece) => piece.hrid)
                )
            );

        test('pieces the character cannot equip are not offered, and a ★ it cannot equip keeps the plain one', () => {
            const hrids = offered({ ...natureTridentFireSpells(), magicLevel: 100, defenseLevel: 80 });
            expect([...hrids].filter((hrid) => hrid.includes('anchorbound'))).toEqual([]);
            expect(hrids.has('/items/royal_fire_robe_top_refined')).toBe(false);
            expect(hrids.has('/items/royal_fire_robe_top')).toBe(true);
            expect(hrids.has('/items/blazing_trident')).toBe(true);
        });

        test('robes out of reach fall back to the best ones it can equip, per slot', () => {
            const data = leveledData();
            const map = data.itemDetailMap;
            for (const [tier, level] of [
                ['old', 50],
                ['mid', 80],
            ]) {
                map[`/items/${tier}_fire_robe_top`] = armor(`${tier} top`, BODY, level, { fireAmplify: 0.05 });
                needs(map[`/items/${tier}_fire_robe_top`], 'magic', level);
            }
            map['/items/old_fire_robe_bottoms'] = armor('old bottoms', LEGS, 50, { fireAmplify: 0.05 });
            needs(map['/items/old_fire_robe_bottoms'], 'magic', 50);
            const rows = (dto) => generateLabArmorCandidates(dto, data, []).map((c) => c.addedSlots);

            const dto = { ...natureTridentFireSpells(), magicLevel: 85, defenseLevel: 80 };
            const top = { hrid: '/items/mid_fire_robe_top', enhancementLevel: 7 };
            const bottoms = { hrid: '/items/old_fire_robe_bottoms', enhancementLevel: 7 };
            expect(rows(dto)).toEqual([{ [BODY]: top }, { [LEGS]: bottoms }, { [BODY]: top, [LEGS]: bottoms }]);

            // Worn at the level it is held at: only the other slot is a change
            const wearing = { ...dto, equipment: { ...dto.equipment, [BODY]: { ...top } } };
            expect(rows(wearing).filter((slots) => slots[BODY] && !slots[LEGS])).toEqual([]);

            // Already in the top robe, whatever its levels: nothing lower is offered for that slot
            for (const hrid of ['/items/royal_fire_robe_top', '/items/royal_fire_robe_top_refined']) {
                const best = { ...dto, equipment: { ...dto.equipment, [BODY]: { hrid, enhancementLevel: 5 } } };
                expect(rows(best).some((slots) => slots[BODY]?.hrid === top.hrid)).toBe(false);
            }
        });

        test("a style's armor out of reach falls back within the style, never to another style's", () => {
            const data = gameData();
            const map = data.itemDetailMap;
            for (const [hrid, item] of Object.entries(map)) {
                if (/plate/.test(hrid)) needs(item, 'defense', 70);
                else if (/kraken/.test(hrid)) needs(item, 'ranged', 95);
                else if (/old_tunic/.test(hrid)) needs(item, 'ranged', 60);
            }
            const dto = {
                ...player({ '/equipment_types/two_hand': { hrid: '/items/bow', enhancementLevel: 0 } }),
                rangedLevel: 80,
                defenseLevel: 75,
            };
            const hrids = new Set(
                generateLabArmorCandidates(dto, data, []).flatMap((c) => Object.values(c.addedSlots).map((p) => p.hrid))
            );
            expect(hrids).toEqual(
                new Set(['/items/anchorbound_plate_body', '/items/anchorbound_plate_legs', '/items/old_tunic'])
            );
        });

        test('with the levels, or with levels not known, every piece is offered', () => {
            for (const levels of [{ magicLevel: 110, defenseLevel: 95 }, {}]) {
                const hrids = offered({ ...natureTridentFireSpells(), ...levels });
                expect(hrids.has('/items/anchorbound_plate_body')).toBe(true);
                expect(hrids.has('/items/royal_fire_robe_top_refined')).toBe(true);
            }
        });
    });

    test('credits the weapon it replaces', () => {
        const candidates = generateLabArmorCandidates(natureTridentFireSpells(), magicGameData(), []);
        const weaponOnly = candidates.find(
            (c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots['/equipment_types/main_hand']
        );

        expect(weaponOnly.removedItems).toEqual([{ hrid: '/items/blooming_trident', enhancementLevel: 7 }]);
        expect(weaponOnly.clearedSlots).toEqual([]);
    });

    test('leaves the weapon alone when the spells match its element', () => {
        const dto = {
            equipment: { '/equipment_types/main_hand': { hrid: '/items/blooming_trident', enhancementLevel: 7 } },
            abilities: [{ hrid: '/abilities/entangle' }],
        };
        const candidates = generateLabArmorCandidates(dto, magicGameData(), []);
        expect(candidates.some((c) => c.addedSlots['/equipment_types/main_hand'])).toBe(false);
    });
});

describe('cape options', () => {
    const BACK = '/equipment_types/back';

    function capeGameData() {
        return {
            itemDetailMap: {
                '/items/sinister_cape': armor('Sinister Cape', BACK, 95, {
                    slashDamage: 0.05,
                    armor: 40,
                    evasion: 20,
                }),
                '/items/enchanted_cloak': armor('Enchanted Cloak', BACK, 95, { magicDamage: 0.08 }),
                '/items/chimerical_quiver': armor('Chimerical Quiver', BACK, 95, { rangedDamage: 0.08 }),
                '/items/old_cape': armor('Old Cape', BACK, 60, { slashDamage: 0.2 }),
                '/items/sinister_cape_refined': armor('Sinister Cape (R)', BACK, 95, {
                    slashDamage: 0.07,
                    armor: 55,
                }),
                '/items/enchanted_cloak_refined': armor('Enchanted Cloak (R)', BACK, 95, { magicDamage: 0.11 }),
                '/items/staff': armor('Staff', '/equipment_types/main_hand', 95, { magicDamage: 1 }),
                '/items/bow': armor('Bow', '/equipment_types/two_hand', 95, { rangedDamage: 1 }),
                '/items/sword': armor('Sword', '/equipment_types/main_hand', 95, { slashDamage: 1 }),
            },
        };
    }

    const capesIn = (candidates) =>
        candidates
            .filter((c) => Object.keys(c.addedSlots).length === 1 && c.addedSlots[BACK])
            .map((c) => c.addedSlots[BACK]);

    test('a magic loadout is offered both its own cloak and the melee cape', () => {
        const dto = {
            equipment: { '/equipment_types/main_hand': { hrid: '/items/staff' } },
            abilities: [],
        };
        const hrids = capesIn(generateLabArmorCandidates(dto, capeGameData(), [])).map((c) => c.hrid);

        expect(hrids).toContain('/items/enchanted_cloak');
        expect(hrids).toContain('/items/sinister_cape');
        expect(hrids).not.toContain('/items/chimerical_quiver');
    });

    test('a ranged loadout is offered its quiver and the melee cape', () => {
        const dto = { equipment: { '/equipment_types/two_hand': { hrid: '/items/bow' } }, abilities: [] };
        const hrids = capesIn(generateLabArmorCandidates(dto, capeGameData(), [])).map((c) => c.hrid);

        expect(hrids).toContain('/items/chimerical_quiver');
        expect(hrids).toContain('/items/sinister_cape');
    });

    test('the reverse holds: wearing the melee cape still offers the style cape', () => {
        const dto = {
            equipment: {
                '/equipment_types/main_hand': { hrid: '/items/staff' },
                [BACK]: { hrid: '/items/sinister_cape', enhancementLevel: 5 },
            },
            abilities: [],
        };
        const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), []));

        // The equipped cape is skipped as a no-op; its counterpart is offered
        expect(capes.map((c) => c.hrid)).not.toContain('/items/sinister_cape');
        expect(capes.map((c) => c.hrid)).toContain('/items/enchanted_cloak');
    });

    test('matches the worn level when the alternative is not owned better', () => {
        const dto = {
            equipment: {
                '/equipment_types/main_hand': { hrid: '/items/staff' },
                [BACK]: { hrid: '/items/sinister_cape', enhancementLevel: 5 },
            },
            abilities: [],
        };
        const inventory = [
            {
                itemHrid: '/items/enchanted_cloak',
                enhancementLevel: 2,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), inventory));
        const cloak = capes.find((c) => c.hrid === '/items/enchanted_cloak');

        // Owning a worse copy shouldn't drag the comparison below the worn cape
        expect(cloak.enhancementLevel).toBe(5);
    });

    test('uses a better owned copy over the worn level', () => {
        const dto = {
            equipment: {
                '/equipment_types/main_hand': { hrid: '/items/staff' },
                [BACK]: { hrid: '/items/sinister_cape', enhancementLevel: 5 },
            },
            abilities: [],
        };
        const inventory = [
            {
                itemHrid: '/items/enchanted_cloak',
                enhancementLevel: 10,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), inventory));
        const cloak = capes.find((c) => c.hrid === '/items/enchanted_cloak');

        // A +10 cloak in the bank is what would actually be worn
        expect(cloak.enhancementLevel).toBe(10);
    });

    describe('a cape the character wears that the analyzed loadout does not list', () => {
        const quiverDto = () => ({
            equipment: {
                '/equipment_types/two_hand': { hrid: '/items/bow' },
                [BACK]: { hrid: '/items/chimerical_quiver', enhancementLevel: 5 },
            },
            abilities: [],
        });
        const back = (itemHrid, enhancementLevel, location = '/item_locations/back') => ({
            itemHrid,
            enhancementLevel,
            count: 1,
            itemLocationHrid: location,
        });
        const levels = (dto, inventory) => {
            const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), inventory));
            return Object.fromEntries(capes.map((c) => [c.hrid, c.enhancementLevel]));
        };

        test('a worn refined +7 raises the refined row; the plain +5 spare still sets the plain row', () => {
            const inventory = [
                back('/items/sinister_cape', 5, '/item_locations/inventory'),
                back('/items/sinister_cape_refined', 7),
            ];
            const out = levels(quiverDto(), inventory);
            expect(out['/items/sinister_cape']).toBe(5);
            expect(out['/items/sinister_cape_refined']).toBe(7);
        });

        test('plain and refined are matched separately, each at its own best', () => {
            const inventory = [
                back('/items/sinister_cape', 9),
                back('/items/sinister_cape_refined', 3, '/item_locations/inventory'),
            ];
            const out = levels(quiverDto(), inventory);
            expect(out['/items/sinister_cape']).toBe(9);
            // 3 is below the +5 worn quiver, so the worn level stands
            expect(out['/items/sinister_cape_refined']).toBe(5);
        });

        test('an owned copy lower than worn never drags the row below the worn level', () => {
            const out = levels(quiverDto(), [back('/items/sinister_cape_refined', 2)]);
            expect(out['/items/sinister_cape_refined']).toBe(5);
        });

        test('nothing owned (no inventory, as for a party member) uses the worn level', () => {
            for (const inventory of [null, []]) {
                const out = levels(quiverDto(), inventory);
                expect(out['/items/sinister_cape']).toBe(5);
                expect(out['/items/sinister_cape_refined']).toBe(5);
            }
        });

        test('a copy on a market listing is not owned', () => {
            const out = levels(quiverDto(), [back('/items/sinister_cape_refined', 7, '/item_locations/marketplace')]);
            expect(out['/items/sinister_cape_refined']).toBe(5);
        });
    });

    test('offers the refined variant of each cape alongside the plain one', () => {
        const dto = {
            equipment: {
                '/equipment_types/main_hand': { hrid: '/items/staff' },
                [BACK]: { hrid: '/items/sinister_cape', enhancementLevel: 5 },
            },
            abilities: [],
        };
        const hrids = capesIn(generateLabArmorCandidates(dto, capeGameData(), [])).map((c) => c.hrid);

        expect(hrids).toContain('/items/sinister_cape_refined');
        expect(hrids).toContain('/items/enchanted_cloak');
        expect(hrids).toContain('/items/enchanted_cloak_refined');
    });

    test('refined capes follow the same level rule', () => {
        const dto = {
            equipment: {
                '/equipment_types/main_hand': { hrid: '/items/staff' },
                [BACK]: { hrid: '/items/sinister_cape', enhancementLevel: 5 },
            },
            abilities: [],
        };
        const inventory = [
            {
                itemHrid: '/items/sinister_cape_refined',
                enhancementLevel: 8,
                count: 1,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), inventory));

        expect(capes.find((c) => c.hrid === '/items/sinister_cape_refined').enhancementLevel).toBe(8);
        expect(capes.find((c) => c.hrid === '/items/enchanted_cloak').enhancementLevel).toBe(5);
    });

    test('skips a refined variant the game does not have', () => {
        const data = capeGameData();
        delete data.itemDetailMap['/items/enchanted_cloak_refined'];
        const dto = { equipment: { '/equipment_types/main_hand': { hrid: '/items/staff' } }, abilities: [] };
        const hrids = capesIn(generateLabArmorCandidates(dto, data, [])).map((c) => c.hrid);

        expect(hrids).toContain('/items/enchanted_cloak');
        expect(hrids).not.toContain('/items/enchanted_cloak_refined');
    });

    test('falls back to the usual level rule with no cape equipped', () => {
        const dto = { equipment: { '/equipment_types/main_hand': { hrid: '/items/staff' } }, abilities: [] };
        const capes = capesIn(generateLabArmorCandidates(dto, capeGameData(), []));

        for (const cape of capes) expect(cape.enhancementLevel).toBe(DEFAULT_ARMOR_ENHANCEMENT);
    });

    test('a melee loadout gets one cape family, not a duplicate', () => {
        const dto = { equipment: { '/equipment_types/main_hand': { hrid: '/items/sword' } }, abilities: [] };
        const hrids = capesIn(generateLabArmorCandidates(dto, capeGameData(), [])).map((c) => c.hrid);

        expect(hrids).toEqual(['/items/sinister_cape', '/items/sinister_cape_refined']);
    });

    test('never drops a tier for a cape with bigger stats', () => {
        const dto = { equipment: { '/equipment_types/main_hand': { hrid: '/items/sword' } }, abilities: [] };
        const hrids = capesIn(generateLabArmorCandidates(dto, capeGameData(), [])).map((c) => c.hrid);

        expect(hrids).not.toContain('/items/old_cape');
    });
});
