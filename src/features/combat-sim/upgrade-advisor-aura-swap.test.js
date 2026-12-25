/**
 * The build-guide swap generator must offer the aura group's OR-alternative.
 *
 * A magic loadout running Mystic Aura should be offered Mystic Aura → Critical
 * Aura, and it was not: the generator ran every guide offer through a
 * style-from-buff-data heuristic that reads a universal aura (Critical Aura) as
 * some other style and vetoes it. The guide's own set is style-correct by
 * construction, so on the guide path the heuristic must not run — these tests
 * lock that in with a Critical Aura whose buff data deliberately misclassifies.
 */

import { afterEach, describe, test, expect } from 'vitest';
import dataManager from '../../core/data-manager.js';
import { generateCandidates } from './upgrade-advisor.js';

function gameData(criticalAuraEffects) {
    const magicAura = (name) => ({
        name,
        isSpecialAbility: true,
        abilityEffects: [{ buffs: [{ typeHrid: '/buff_types/damage', multiplierForSkillHrid: '/skills/magic' }] }],
    });
    const spell = (name) => ({
        name,
        isSpecialAbility: false,
        abilityEffects: [{ combatStyleHrid: '/combat_styles/magic' }],
    });
    return {
        itemDetailMap: {
            '/items/blooming_trident': {
                name: 'Blooming Trident',
                equipmentDetail: { type: '/equipment_types/two_hand', combatStats: { magicDamage: 100 } },
            },
        },
        abilityDetailMap: {
            '/abilities/mystic_aura': magicAura('Mystic Aura'),
            '/abilities/critical_aura': {
                name: 'Critical Aura',
                isSpecialAbility: true,
                abilityEffects: criticalAuraEffects,
            },
            '/abilities/elemental_affinity': spell('Elemental Affinity'),
            '/abilities/precision': spell('Precision'),
            '/abilities/ice_spear': spell('Ice Spear'),
            '/abilities/entangle': spell('Entangle'),
        },
    };
}

/** A Nature loadout (Blooming Trident) running Mystic Aura, plus two off-guide fire spells */
const player = () => ({
    equipment: { '/equipment_types/two_hand': { hrid: '/items/blooming_trident' } },
    abilities: [
        { hrid: '/abilities/mystic_aura', level: 30 },
        { hrid: '/abilities/elemental_affinity', level: 43 },
        { hrid: '/abilities/precision', level: 72 },
        { hrid: '/abilities/smoke_burst', level: 47 },
        { hrid: '/abilities/fireball', level: 48 },
    ],
});

const offersAuraSwap = (gd) =>
    generateCandidates(player(), gd, 'ability_swap').some(
        (c) => c.upgradeHrid === '/abilities/critical_aura' && c.replacesHrid === '/abilities/mystic_aura'
    );

describe('aura group OR-alternative is offered on the guide path', () => {
    test('a universal Critical Aura is offered', () => {
        expect(offersAuraSwap(gameData([{ buffs: [{ typeHrid: '/buff_types/critical_rate' }] }]))).toBe(true);
    });

    test('offered even when Critical Aura buff data reads as another style', () => {
        const misclassifying = [
            { buffs: [{ typeHrid: '/buff_types/critical_rate', multiplierForSkillHrid: '/skills/melee' }] },
        ];
        expect(offersAuraSwap(gameData(misclassifying))).toBe(true);
    });
});

describe('a book the character cannot read is not offered', () => {
    // Real requirements: Ice Spear's book needs Intelligence 20, Critical Aura's 40 (initClientData 2026-12-22)
    const withBooks = () => {
        const data = gameData([{ buffs: [{ typeHrid: '/buff_types/critical_rate' }] }]);
        // An off-guide ability the game data knows, so there is something to swap Ice Spear in for
        data.abilityDetailMap['/abilities/fireball'] = data.abilityDetailMap['/abilities/entangle'];
        for (const [id, level] of [
            ['ice_spear', 20],
            ['critical_aura', 40],
        ]) {
            data.itemDetailMap[`/items/${id}`] = {
                abilityBookDetail: { levelRequirements: [{ skillHrid: '/skills/intelligence', level }] },
            };
        }
        return data;
    };
    const offered = (over, options = { isSelf: false }) => {
        const dto = { ...player(), ...over };
        const candidates = generateCandidates(
            dto,
            withBooks(),
            'ability_swap',
            0,
            'increment',
            false,
            null,
            null,
            0,
            null,
            null,
            0,
            options
        );
        return ['critical_aura', 'ice_spear'].filter((id) =>
            candidates.some((candidate) => candidate.upgradeHrid === `/abilities/${id}`)
        );
    };
    // The last two slots empty, so Ice Spear fills one instead of replacing
    const emptySlot = () => ({ abilities: [...player().abilities.slice(0, 3), null, null] });

    afterEach(() => {
        dataManager.characterData = null;
    });

    test('swaps and empty slots are held to the Intelligence level, at the level counting as met', () => {
        expect(offered({ intelligenceLevel: 19 })).toEqual([]);
        expect(offered({ intelligenceLevel: 20 })).toEqual(['ice_spear']);
        expect(offered({ intelligenceLevel: 40 })).toEqual(['critical_aura', 'ice_spear']);
        expect(offered({ intelligenceLevel: 19, ...emptySlot() })).toEqual([]);
        expect(offered({ intelligenceLevel: 40, ...emptySlot() })).toEqual(['critical_aura', 'ice_spear']);
    });

    test('a level never known is not held against it', () => {
        expect(offered({ intelligenceLevel: 1, intelligenceUnknown: true })).toEqual(['critical_aura', 'ice_spear']);
        expect(offered({ intelligenceLevel: 1, unknownLevels: ['intelligenceLevel'] })).toHaveLength(2);
        expect(offered({})).toHaveLength(2);
    });

    test('one the live character learned already is offered, to them only', () => {
        dataManager.characterData = { characterAbilities: [{ abilityHrid: '/abilities/critical_aura', level: 5 }] };
        expect(offered({ intelligenceLevel: 19 }, { isSelf: true })).toEqual(['critical_aura']);
        expect(offered({ intelligenceLevel: 19 }, { isSelf: false })).toEqual([]);
    });
});
