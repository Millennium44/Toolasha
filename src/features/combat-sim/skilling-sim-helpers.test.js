/**
 * What the editor's state means to a labyrinth skilling room.
 *
 * Two things are worth pinning down here. The first is that the community buffs
 * reach the room *at all*: the Experience buff has been on the DTO since the
 * adapter was written and was dropped on the floor on the way in, so every
 * XP-per-room figure the skilling tab printed — including the baseline the
 * Experience token and the Scholar shrine are ranked against — was computed as
 * though the server's most permanently-running buff were switched off.
 *
 * The second is which buffs are worth *simulating*. A candidate that cannot move
 * the room being run is a room evaluation spent proving +0.00% and a row that
 * reads as a considered verdict rather than a question nobody asked.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ initData: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initData,
    },
}));

// The test server reads as having talismans even without the table
const server = vi.hoisted(() => ({ test: true }));
vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => server.test }));

const {
    buildCommunityBuffsForSkill,
    generateSkillingCommunityBuffCandidates,
    buildEquipmentBuffsForSkill,
    buildOverridesForSkill,
    buildHouseBuffsForSkill,
    MAX_COMMUNITY_BUFF_LEVEL,
} = await import('./skilling-sim-helpers.js');

/** Every buff running, so a test only has to say which one it is asking about. */
const ALL_BUFFS = { productionEfficiency: 5, enhancingSpeed: 5, gatheringQuantity: 3, experience: 7 };

const typesFor = (levels, actionTypeHrid) => buildCommunityBuffsForSkill(levels, actionTypeHrid).map((b) => b.typeHrid);
const keysFor = (levels, actionTypes) =>
    generateSkillingCommunityBuffCandidates(levels, actionTypes).map((c) => c.buffKey);
const candidateFor = (levels, actionTypes, buffKey) =>
    generateSkillingCommunityBuffCandidates(levels, actionTypes).find((c) => c.buffKey === buffKey);

beforeEach(() => {
    game.initData = null;
});

describe('the community buffs a room is actually run under', () => {
    test('production efficiency reaches a production room', () => {
        expect(typesFor(ALL_BUFFS, '/action_types/cooking')).toContain('/buff_types/efficiency');
    });

    test('and not a gathering one', () => {
        expect(typesFor(ALL_BUFFS, '/action_types/milking')).not.toContain('/buff_types/efficiency');
    });

    test('gathering quantity reaches a gathering room, where it is the double-progress chance', () => {
        expect(typesFor(ALL_BUFFS, '/action_types/foraging')).toContain('/buff_types/gathering');
        expect(typesFor(ALL_BUFFS, '/action_types/cooking')).not.toContain('/buff_types/gathering');
    });

    test('enhancing speed reaches the enhancing room alone', () => {
        expect(typesFor(ALL_BUFFS, '/action_types/enhancing')).toContain('/buff_types/action_speed');
        expect(typesFor(ALL_BUFFS, '/action_types/brewing')).not.toContain('/buff_types/action_speed');
    });

    test('the Experience buff reaches every room, which it never used to reach any of', () => {
        // The bug this file exists for: the level was read off the character,
        // carried on the DTO, and then never turned into a `/buff_types/wisdom`
        // — so the tab's XP baseline was the one with the buff switched off
        for (const actionType of ['/action_types/cooking', '/action_types/milking', '/action_types/enhancing']) {
            expect(typesFor(ALL_BUFFS, actionType)).toContain('/buff_types/wisdom');
        }
    });

    test('a buff that is not running contributes nothing', () => {
        expect(
            buildCommunityBuffsForSkill({ productionEfficiency: 0, experience: 0 }, '/action_types/cooking')
        ).toEqual([]);
        expect(buildCommunityBuffsForSkill(null, '/action_types/cooking')).toEqual([]);
    });

    test('a level is worth its base plus one step per level past the first', () => {
        const [buff] = buildCommunityBuffsForSkill({ productionEfficiency: 5 }, '/action_types/cooking');

        expect(buff.flatBoost).toBeCloseTo(0.14 + 4 * 0.003, 10);
    });

    test('and the game data wins over the constants when it has loaded', () => {
        game.initData = {
            communityBuffTypeDetailMap: {
                '/community_buff_types/production_efficiency': {
                    name: 'Production Efficiency',
                    buff: { typeHrid: '/buff_types/efficiency', flatBoost: 0.5, flatBoostLevelBonus: 0.1 },
                    usableInActionTypeMap: { '/action_types/cooking': true },
                },
            },
        };

        const [buff] = buildCommunityBuffsForSkill({ productionEfficiency: 3 }, '/action_types/cooking');

        expect(buff.flatBoost).toBeCloseTo(0.5 + 2 * 0.1, 10);
    });

    test('including its own answer to which skills a buff is for', () => {
        // `usableInActionTypeMap` is the game's list rather than one kept here,
        // so a rebalance that moves a buff does not leave this a patch behind
        game.initData = {
            communityBuffTypeDetailMap: {
                '/community_buff_types/production_efficiency': {
                    buff: { typeHrid: '/buff_types/efficiency', flatBoost: 0.14, flatBoostLevelBonus: 0.003 },
                    usableInActionTypeMap: { '/action_types/milking': true },
                },
            },
        };

        expect(typesFor({ productionEfficiency: 5 }, '/action_types/milking')).toContain('/buff_types/efficiency');
        expect(typesFor({ productionEfficiency: 5 }, '/action_types/cooking')).not.toContain('/buff_types/efficiency');
    });
});

describe('which community buffs are worth a simulation', () => {
    test('a Cooking run is not offered the gathering buff', () => {
        // It is the double-progress chance of a Foraging room and nothing at all
        // in a Cooking one, so the row could only ever come back +0.00%
        expect(keysFor(ALL_BUFFS, ['/action_types/cooking'])).not.toContain('gatheringQuantity');
    });

    test('a Foraging run is', () => {
        expect(keysFor(ALL_BUFFS, ['/action_types/foraging'])).toContain('gatheringQuantity');
    });

    test('production efficiency goes to the production skills only', () => {
        expect(keysFor(ALL_BUFFS, ['/action_types/cooking'])).toContain('productionEfficiency');
        expect(keysFor(ALL_BUFFS, ['/action_types/woodcutting'])).not.toContain('productionEfficiency');
    });

    test('enhancing speed goes to the enhancing room, and efficiency does not', () => {
        // An enhancing room clears on success rate and speed;
        // `computeEnhancingClearWithParams` never reads the efficiency term
        const keys = keysFor(ALL_BUFFS, ['/action_types/enhancing']);

        expect(keys).toContain('enhancingSpeed');
        expect(keys).not.toContain('productionEfficiency');
    });

    test('the Experience buff is offered wherever a room pays XP, which is everywhere', () => {
        expect(keysFor(ALL_BUFFS, ['/action_types/cooking'])).toContain('experience');
        expect(keysFor(ALL_BUFFS, ['/action_types/enhancing'])).toContain('experience');
    });

    test('a run over every skill pools what any of them can feel', () => {
        const keys = keysFor(ALL_BUFFS, ['/action_types/cooking', '/action_types/foraging', '/action_types/enhancing']);

        expect(keys).toEqual(
            expect.arrayContaining(['productionEfficiency', 'enhancingSpeed', 'gatheringQuantity', 'experience'])
        );
    });

    test('a run over nothing offers nothing', () => {
        expect(generateSkillingCommunityBuffCandidates(ALL_BUFFS, [])).toEqual([]);
    });
});

describe('the level a community buff is offered at', () => {
    test('the cap is twenty, which is what the game calls max', () => {
        expect(MAX_COMMUNITY_BUFF_LEVEL).toBe(20);
    });

    test('a buff at the cap has no next level to donate for, so it gets no row', () => {
        const keys = keysFor({ ...ALL_BUFFS, experience: 20 }, ['/action_types/cooking']);

        expect(keys).not.toContain('experience');
        expect(keys).toContain('productionEfficiency');
    });

    test('one below the cap still does', () => {
        expect(keysFor({ experience: 19 }, ['/action_types/cooking'])).toContain('experience');
    });

    test('a buff nobody is running is offered from nothing to its first level', () => {
        const candidate = candidateFor({ experience: 0 }, ['/action_types/enhancing'], 'experience');

        expect(candidate.currentLevel).toBe(0);
        expect(candidate.upgradeLevel).toBe(1);
        expect(candidate.description).toContain('Lv0 → Lv1');
    });
});

describe('what a community buff row carries', () => {
    test('a wisdom level changes what a room pays, not how often it clears', () => {
        const candidate = candidateFor({ experience: 4 }, ['/action_types/cooking'], 'experience');

        expect(candidate.metric).toBe('xpPerRoom');
    });

    test('every other one is read on the clear rate', () => {
        const candidate = candidateFor({ productionEfficiency: 4 }, ['/action_types/cooking'], 'productionEfficiency');

        expect(candidate.metric).toBe('clearRate');
    });

    test('the cowbell rate is the game’s own, and unknown rather than free without it', () => {
        // Cowbells per minute of uptime — the only price a community buff has.
        // The level itself is the whole server's donated minutes, which is why
        // the row carries no gold cost to be ranked on
        expect(candidateFor({ experience: 1 }, ['/action_types/cooking'], 'experience').cowbellCost).toBe(null);

        game.initData = {
            communityBuffTypeDetailMap: {
                '/community_buff_types/experience': {
                    name: 'Experience',
                    buff: { typeHrid: '/buff_types/wisdom', flatBoost: 0.2, flatBoostLevelBonus: 0.005 },
                    cowbellCost: 20,
                },
            },
        };

        expect(candidateFor({ experience: 1 }, ['/action_types/cooking'], 'experience').cowbellCost).toBe(20);
    });

    test('a candidate says what it is, so the panel can put it in its own table', () => {
        const candidate = candidateFor({ experience: 1 }, ['/action_types/cooking'], 'experience');

        expect(candidate.type).toBe('community_buff');
        expect(candidate.buffHrid).toBe('/community_buff_types/experience');
    });
});

describe('the equipment side, which the community buffs sit beside', () => {
    const ITEMS = {
        '/items/pot': {
            equipmentDetail: { type: '/equipment_types/cooking_tool', noncombatStats: { cookingSpeed: 0.2 } },
        },
        '/items/chisel': {
            equipmentDetail: { type: '/equipment_types/crafting_tool', noncombatStats: { craftingSpeed: 0.2 } },
        },
        '/items/axe': {
            equipmentDetail: {
                type: '/equipment_types/woodcutting_tool',
                noncombatStats: { woodcuttingSpeed: 0.2, woodcuttingSuccess: 0.05, gatheringQuantity: 0.15 },
            },
        },
        '/items/hammer': {
            equipmentDetail: {
                type: '/equipment_types/cheesesmithing_tool',
                noncombatStats: { cheesesmithingSpeed: 0.2, cheesesmithingSuccess: 0.04 },
            },
        },
    };

    describe('Challenge Success (patch of 2026-12-04)', () => {
        const CAPE = {
            '/items/artificer_cape': {
                equipmentDetail: {
                    type: '/equipment_types/back',
                    noncombatStats: { craftingChallengeSuccess: 0.02 },
                },
            },
        };
        const kit = { '/equipment_types/back': { hrid: '/items/artificer_cape', enhancementLevel: 0 } };
        const success = (buffs) => buffs.find((b) => b.typeHrid === '/buff_types/crafting_success')?.ratioBoost;

        test('gear and the kit talismans raise the skill success term', () => {
            expect(success(buildEquipmentBuffsForSkill(kit, '/action_types/crafting', CAPE))).toBeCloseTo(0.02, 10);
            expect(
                success(
                    buildEquipmentBuffsForSkill(kit, '/action_types/crafting', CAPE, {
                        craftingChallengeSuccess: 0.01,
                        skillingChallengeSuccess: 0.005,
                    })
                )
            ).toBeCloseTo(0.035, 10);
        });

        test("the Explorer gear's double progress reaches any skill's room", () => {
            const HAT = {
                '/items/explorers_hat': {
                    equipmentDetail: {
                        type: '/equipment_types/head',
                        noncombatStats: { cookingEfficiency: 0.15, skillingChallengeDoubleProgress: 0.02 },
                    },
                },
            };
            const hat = { '/equipment_types/head': { hrid: '/items/explorers_hat', enhancementLevel: 0 } };
            const double = (skill) =>
                buildEquipmentBuffsForSkill(hat, `/action_types/${skill}`, HAT).find(
                    (b) => b.typeHrid === '/buff_types/labyrinth_double_progress'
                )?.flatBoost;
            expect(double('cooking')).toBeCloseTo(0.02, 10);
            expect(double('milking')).toBeCloseTo(0.02, 10);
        });
    });

    test('a kit reaches the room as a speed and an efficiency, and nothing else', () => {
        const buffs = buildEquipmentBuffsForSkill(
            { '/equipment_types/cooking_tool': { hrid: '/items/pot', enhancementLevel: 0 } },
            '/action_types/cooking',
            ITEMS
        );

        expect(buffs.map((b) => b.typeHrid)).toEqual(['/buff_types/action_speed']);
    });

    test('a gathering tool carries its success and gathering-quantity stats too', () => {
        const buffs = buildEquipmentBuffsForSkill(
            { '/equipment_types/woodcutting_tool': { hrid: '/items/axe', enhancementLevel: 0 } },
            '/action_types/woodcutting',
            ITEMS
        );

        const byType = Object.fromEntries(buffs.map((b) => [b.typeHrid, b]));
        expect(byType['/buff_types/woodcutting_success']).toMatchObject({ ratioBoost: 0.05 });
        expect(byType['/buff_types/gathering']).toMatchObject({ flatBoost: 0.15 });
    });

    test('cheesesmithing carries its success stat', () => {
        const buffs = buildEquipmentBuffsForSkill(
            { '/equipment_types/cheesesmithing_tool': { hrid: '/items/hammer', enhancementLevel: 0 } },
            '/action_types/cheesesmithing',
            ITEMS
        );

        expect(buffs.find((b) => b.typeHrid === '/buff_types/cheesesmithing_success')).toMatchObject({
            ratioBoost: 0.04,
        });
    });

    test('so another skill’s tool contributes exactly nothing — which is why it is not simmed', () => {
        const buffs = buildEquipmentBuffsForSkill(
            { '/equipment_types/crafting_tool': { hrid: '/items/chisel', enhancementLevel: 5 } },
            '/action_types/cooking',
            ITEMS
        );

        expect(buffs).toEqual([]);
    });
});

/**
 * Several community buff levels at once.
 *
 * "Gathering Quantity Lv3 → Lv8" is one row and one clear-rate evaluation
 * instead of five, which is the question a player with a donation plan is
 * actually asking. It changes nothing about the cost, because a community buff
 * has no per-level cost to change.
 */
describe('a community buff target level in the skilling tab', () => {
    const GATHERING = ['/action_types/foraging'];

    test('the row spans from where the buff is to where it was asked for', () => {
        const [candidate] = generateSkillingCommunityBuffCandidates({ gatheringQuantity: 3 }, GATHERING, 8).filter(
            (c) => c.buffKey === 'gatheringQuantity'
        );

        expect(candidate).toMatchObject({ currentLevel: 3, upgradeLevel: 8, levelsBought: 5 });
        expect(candidate.description).toContain('Lv3 → Lv8');
    });

    test('a target at or below where it already is falls back to one level up', () => {
        const [candidate] = generateSkillingCommunityBuffCandidates({ gatheringQuantity: 9 }, GATHERING, 4).filter(
            (c) => c.buffKey === 'gatheringQuantity'
        );

        expect(candidate.upgradeLevel).toBe(10);
    });

    test('and the ceiling holds, whatever was typed', () => {
        const [candidate] = generateSkillingCommunityBuffCandidates({ gatheringQuantity: 3 }, GATHERING, 99).filter(
            (c) => c.buffKey === 'gatheringQuantity'
        );

        expect(candidate.upgradeLevel).toBe(MAX_COMMUNITY_BUFF_LEVEL);
    });

    test('no target at all is the one-level-up it has always been', () => {
        const [candidate] = generateSkillingCommunityBuffCandidates({ gatheringQuantity: 3 }, GATHERING).filter(
            (c) => c.buffKey === 'gatheringQuantity'
        );

        expect(candidate.upgradeLevel).toBe(4);
    });
});

describe('the crates a skilling forecast is run under', () => {
    test('only the tea crate counts; the coffee and food crates do not reach a skilling room', () => {
        const wisdom = { typeHrid: '/buff_types/wisdom', flatBoost: 0.15, ratioBoost: 0 };
        const crateMap = {
            '/items/expert_tea_crate': [wisdom],
            '/items/expert_coffee_crate': [wisdom],
            '/items/expert_food_crate': [{ typeHrid: '/buff_types/hp_regen', flatBoost: 0.01, ratioBoost: 0 }],
        };
        const overrides = buildOverridesForSkill(
            { equipment: {}, houseRooms: {}, tokenUpgrades: {}, communityBuffLevels: {} },
            '/action_types/cheesesmithing',
            ['/items/expert_tea_crate', '/items/expert_coffee_crate', '/items/expert_food_crate'],
            { itemDetailMap: {}, houseRoomDetailMap: {}, labyrinthCrateDetailMap: crateMap }
        );
        expect(overrides.crateBuffs).toEqual([wisdom]);
    });
});

describe('the kit talismans reach the room like the labyrinth loadout reader sums them', () => {
    const ITEMS = {
        '/items/axe': {
            equipmentDetail: { type: '/equipment_types/woodcutting_tool', noncombatStats: { woodcuttingSpeed: 0.2 } },
        },
    };
    const kit = { '/equipment_types/woodcutting_tool': { hrid: '/items/axe', enhancementLevel: 0 } };
    const talismans = {
        woodcuttingSpeed: 0.05661,
        skillingSpeed: 0.01258,
        woodcuttingEfficiency: 0.03,
        skillingEfficiency: 0.01,
        gatheringQuantity: 0.02,
        milkingSpeed: 0.5, // another skill's line: not this room's
    };
    const byType = (buffs) => Object.fromEntries(buffs.map((b) => [b.typeHrid, b]));

    test('speed, efficiency and gathering add to the gear, and another skill line does not', () => {
        const buffs = byType(buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, talismans));
        expect(buffs['/buff_types/action_speed'].flatBoost).toBeCloseTo(0.2 + 0.05661 + 0.01258, 10);
        expect(buffs['/buff_types/efficiency'].flatBoost).toBeCloseTo(0.04, 10);
        expect(buffs['/buff_types/gathering'].flatBoost).toBeCloseTo(0.02, 10);
    });

    test('Abundance (triple the resources gathered) adds nothing: here gathering quantity is double progress', () => {
        const withLine = buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, {
            ...talismans,
            abundance: 0.04,
        });
        expect(withLine).toEqual(buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, talismans));
    });

    test('no talismans (a live server, no belt, a loadout without any) leaves the gear figures untouched', () => {
        const without = buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS);
        expect(buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, null)).toEqual(without);
        expect(buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, {})).toEqual(without);
        expect(byType(without)['/buff_types/action_speed'].flatBoost).toBeCloseTo(0.2, 10);
    });

    test('the skill own line is its own Action Experience buff, Skilling Experience stays wisdom', () => {
        server.test = true;
        const buffs = byType(
            buildEquipmentBuffsForSkill(kit, '/action_types/woodcutting', ITEMS, {
                skillingExperience: 0.0126,
                woodcuttingExperience: 0.03,
                milkingExperience: 0.5,
            })
        );
        expect(buffs['/buff_types/wisdom'].flatBoost).toBeCloseTo(0.0126, 10);
        expect(buffs['/buff_types/action_experience'].ratioBoost).toBeCloseTo(0.03, 10);
    });

    describe('scaled at use from the belt the editor has on', () => {
        const BELTS = {
            ...ITEMS,
            '/items/large_talisman_belt': {
                equipmentDetail: {
                    type: '/equipment_types/belt',
                    combatStats: { talismanSlots: 3, talismanPower: 0.2 },
                    combatEnhancementBonuses: { talismanPower: 0.004 },
                },
            },
        };
        const gameData = {
            itemDetailMap: BELTS,
            houseRoomDetailMap: {},
            labyrinthCrateDetailMap: {},
            enhancementLevelTotalBonusMultiplierTable: [0, 1, 2.1, 3.3, 4.6, 6, 7.5, 9.1, 10.8, 12.6, 14.5],
            talismanModifierDetailMap: {
                '/talisman_modifiers/woodcutting_speed': {
                    targetHrid: '/talisman_modifier_targets/noncombat_stat',
                    keys: ['WoodcuttingSpeed'],
                    isPercent: true,
                    gradeValues: [0.03, 0.045, 0.06, 0.075, 0.09, 0.12],
                },
            },
        };
        const list = [{ slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/woodcutting_speed', grade: 2 }] }];
        const speedWith = (belt) =>
            byType(
                buildOverridesForSkill(
                    { equipment: { ...kit, ...belt }, talismans: list },
                    '/action_types/woodcutting',
                    [],
                    gameData
                ).equipmentBuffs
            )['/buff_types/action_speed'].flatBoost;
        const beltAt = (enhancementLevel) => ({
            '/equipment_types/belt': { hrid: '/items/large_talisman_belt', enhancementLevel },
        });

        test('Large belt +10 gives power 0.258, +0 gives 0.2: the editor belt level moves the figure', () => {
            expect(speedWith(beltAt(10))).toBeCloseTo(0.2 + 0.045 * 1.258, 10);
            expect(speedWith(beltAt(0))).toBeCloseTo(0.2 + 0.045 * 1.2, 10);
        });

        test('a removed belt counts nothing', () => {
            expect(speedWith({})).toBeCloseTo(0.2, 10);
        });
    });
});

describe('house rooms as the game data shapes them', () => {
    // Real 2026-12-24 entries: the scope is on the room, never on the buff
    const perLevel = (typeHrid, flat, ratio = 0) => ({
        typeHrid,
        flatBoost: flat,
        flatBoostLevelBonus: flat,
        ratioBoost: ratio,
        ratioBoostLevelBonus: ratio,
    });
    const ROOMS = {
        '/house_rooms/log_shed': {
            usableInActionTypeMap: { '/action_types/woodcutting': true },
            actionBuffs: [perLevel('/buff_types/efficiency', 0.015)],
            globalBuffs: [],
        },
        '/house_rooms/observatory': {
            usableInActionTypeMap: { '/action_types/enhancing': true },
            actionBuffs: [
                perLevel('/buff_types/action_speed', 0.01),
                perLevel('/buff_types/enhancing_success', 0, 0.0005),
            ],
            globalBuffs: [],
        },
    };
    const levels = { '/house_rooms/log_shed': 3, '/house_rooms/observatory': 3 };

    test("a skill's own room reaches it", () => {
        const [buff, ...rest] = buildHouseBuffsForSkill(levels, '/action_types/woodcutting', ROOMS);
        expect(rest).toEqual([]);
        expect(buff.typeHrid).toBe('/buff_types/efficiency');
        expect(buff.flatBoost).toBeCloseTo(0.045, 10);
    });

    test('both Observatory buffs reach enhancing', () => {
        const buffs = buildHouseBuffsForSkill(levels, '/action_types/enhancing', ROOMS);
        expect(buffs.map((b) => b.typeHrid)).toEqual(['/buff_types/action_speed', '/buff_types/enhancing_success']);
    });

    test("and another skill's room does not", () => {
        expect(buildHouseBuffsForSkill(levels, '/action_types/cooking', ROOMS)).toEqual([]);
    });
});

describe("the kit's own experience", () => {
    const piece = (noncombatStats) => ({ equipmentDetail: { noncombatStats } });
    const ITEMS = {
        '/items/philosophers_necklace': piece({ skillingExperience: 0.03 }),
        '/items/master_alchemy_charm': piece({ alchemyExperience: 0.065 }),
    };
    const kit = {
        '/equipment_types/neck': { hrid: '/items/philosophers_necklace', enhancementLevel: 0 },
        '/equipment_types/charm': { hrid: '/items/master_alchemy_charm', enhancementLevel: 0 },
    };
    const boost = (buffs, type) => buffs.find((b) => b.typeHrid === `/buff_types/${type}`);

    test('Skilling Experience is wisdom and the skill experience its own factor', () => {
        const buffs = buildEquipmentBuffsForSkill(kit, '/action_types/alchemy', ITEMS);
        expect(boost(buffs, 'wisdom').flatBoost).toBeCloseTo(0.03, 10);
        expect(boost(buffs, 'action_experience').ratioBoost).toBeCloseTo(0.065, 10);
    });

    test('an enhanced charm, necklace and celestial tool scale as the game does', () => {
        // +10 reads 14.5 steps of the item's noncombatEnhancementBonuses
        const items = {
            ...ITEMS,
            '/items/celestial_alembic': piece({ alchemyExperience: 0.04 }),
        };
        const enhanced = {
            '/equipment_types/neck': { hrid: '/items/philosophers_necklace', enhancementLevel: 10 },
            '/equipment_types/charm': { hrid: '/items/master_alchemy_charm', enhancementLevel: 10 },
            '/equipment_types/alchemy_tool': { hrid: '/items/celestial_alembic', enhancementLevel: 10 },
        };
        const buffs = buildEquipmentBuffsForSkill(enhanced, '/action_types/alchemy', items);
        expect(boost(buffs, 'wisdom').flatBoost).toBeCloseTo(0.03 + 14.5 * 0.003, 10);
        // The tool sits in a 1x slot: its bonus is 2% of its base per step
        expect(boost(buffs, 'action_experience').ratioBoost).toBeCloseTo(
            0.065 + 14.5 * 0.0065 + 0.04 + 14.5 * 0.0008,
            10
        );
    });

    test("another skill's charm adds nothing", () => {
        const buffs = buildEquipmentBuffsForSkill(kit, '/action_types/cooking', ITEMS);
        expect(boost(buffs, 'wisdom').flatBoost).toBeCloseTo(0.03, 10);
        expect(boost(buffs, 'action_experience')).toBeUndefined();
    });
});
