/**
 * The achievements of the 2026-12-24 patch that name a slot, an equipment set or a resource level rather than
 * one thing. Entries are copied from the live game data.
 */
import { describe, expect, test } from 'vitest';
import { readiness, resolveAchievement } from './achievement-finisher-resolve.js';

const gear = (type, levelRequirements) => ({ equipmentDetail: { type, levelRequirements } });
const levels = (level, ...skills) => skills.map((skill) => ({ skillHrid: `/skills/${skill}`, level }));
const total = (level) => [{ skillHrid: '/skills/total_level', level }];

const data = {
    itemDetailMap: {
        '/items/talisman_belt': gear('/equipment_types/belt', total(1000)),
        '/items/dragon_belt': gear('/equipment_types/belt', total(1250)),
        '/items/guzzling_pouch': gear('/equipment_types/pouch', total(1250)),
        '/items/explorers_hat': gear('/equipment_types/head', levels(100, 'cooking', 'brewing')),
        '/items/explorers_watch_refined': gear(
            '/equipment_types/off_hand',
            levels(115, 'cheesesmithing', 'crafting', 'tailoring')
        ),
        '/items/explorers_compass': {},
    },
    actionDetailMap: {
        '/actions/milking/holy_cow': {
            type: '/action_types/milking',
            levelRequirement: { skillHrid: '/skills/milking', level: 80 },
            dropTable: [{ itemHrid: '/items/holy_milk' }],
        },
        '/actions/milking/eternal_holy_cow': {
            type: '/action_types/milking',
            levelRequirement: { skillHrid: '/skills/milking', level: 100 },
            dropTable: [
                { itemHrid: '/items/holy_milk', dropRate: 1 },
                { itemHrid: '/items/eternal_milk', dropRate: 0.1 },
            ],
        },
        '/actions/woodcutting/ancient_arcane_tree': {
            type: '/action_types/woodcutting',
            levelRequirement: { skillHrid: '/skills/woodcutting', level: 100 },
            dropTable: [{ itemHrid: '/items/arcane_log' }, { itemHrid: '/items/ancient_log' }],
        },
    },
};

const achievement = (slug, description) => ({
    hrid: `/achievements/${slug}`,
    steamAchievementId: `ach_${slug}`,
    description,
});

describe('patch achievements', () => {
    test('"Equip any belt" lists every belt and no pouch', () => {
        const res = resolveAchievement(achievement('equip_belt', 'Equip any belt'), data);

        expect(res).toMatchObject({ kind: 'equip', candidates: ['/items/dragon_belt', '/items/talisman_belt'] });
    });

    test('a belt row reads the total level gate', () => {
        const res = resolveAchievement(achievement('equip_belt', 'Equip any belt'), data);

        const ready = readiness(res, {
            skillLevels: new Map([['/skills/total_level', 1100]]),
            combatLevel: 130,
            inventory: [],
            buyPrice: (hrid) => (hrid === '/items/dragon_belt' ? 5 : 9),
            ironCow: false,
        });

        expect(ready).toMatchObject({ buyHrid: '/items/talisman_belt', levelMet: true });
        expect(ready.level).toMatchObject({ skillHrid: '/skills/total_level', have: 1100, need: 1000 });
    });

    test("Explorer's equipment lists the worn pieces, not the compass", () => {
        const res = resolveAchievement(
            achievement('equip_explorers_equipment', "Equip any Explorer's equipment (watch, hat, gloves, or boots)"),
            data
        );

        expect(res.candidates).toEqual(['/items/explorers_hat', '/items/explorers_watch_refined']);
    });

    test('a level resource achievement picks a level 100 gathering action the character can do', () => {
        const res = resolveAchievement(
            achievement('gather_level_100_resource', 'Gather an Eternal Milk, Ancient Log, or Ethereal Fiber'),
            data
        );
        expect(res.candidates.map((cand) => cand.actionHrid)).toEqual([
            '/actions/milking/eternal_holy_cow',
            '/actions/woodcutting/ancient_arcane_tree',
        ]);

        const ready = readiness(res, {
            skillLevels: new Map([
                ['/skills/milking', 90],
                ['/skills/woodcutting', 101],
            ]),
            inventory: [],
            buyPrice: () => null,
            sellPrice: () => 50,
            ironCow: false,
        });

        expect(ready).toMatchObject({ actionHrid: '/actions/woodcutting/ancient_arcane_tree', levelMet: true });
        expect(ready.resale).toBeUndefined();
    });
});
