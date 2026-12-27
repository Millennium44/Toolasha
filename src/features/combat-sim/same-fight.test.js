/**
 * When two simulations count as the same fight, and what a shared result may and may not be.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import { getGameData, setGameData } from './engine/game-data.js';
import { createFightShare, exactText, fightKey, otherExperience } from './same-fight.js';
import {
    EARRINGS,
    MAIN_HAND,
    RING,
    TRINKET,
    TWO_HAND,
    ZONE_HRID,
    fighter,
    fightGameData,
    runEngine,
} from './same-fight.fixture.js';

const gameData = fightGameData();
const fight = (change = () => {}, extra = {}) => {
    const dto = fighter();
    change(dto);
    return {
        gameData,
        playerDTOs: [dto, fighter('player2')],
        zoneHrid: ZONE_HRID,
        difficultyTier: 0,
        hours: 1,
        communityBuffs: { comExp: 0, comDrop: 0 },
        seed: 7,
        taskDamageMode: 'off',
        ...extra,
    };
};
const level = (slot, enhancementLevel) => (dto) => {
    dto.equipment[slot].enhancementLevel = enhancementLevel;
};
const room = (hrid, to) => (dto) => {
    dto.houseRooms[`/house_rooms/${hrid}`] = to;
};

describe('fights that are the same', () => {
    test.each([
        ['two jewels with the same stats, either one a level up', level(RING, 6), level(EARRINGS, 6)],
        ['two rooms with the same bonus, either one a level up', room('kitchen', 2), room('garden', 2)],
        ['a task badge with task damage off', level(TRINKET, 10), () => {}],
    ])('%s: one key, and the engine gives the same result to the bit', (_name, one, other) => {
        expect(fightKey(fight(one))).not.toBeNull();
        expect(fightKey(fight(one))).toBe(fightKey(fight(other)));
        const result = runEngine(fight(one));
        expect(result.encounters).toBeGreaterThan(10);
        expect(result).toEqual(runEngine(fight(other)));
    });
});

describe('fights that differ in one thing', () => {
    const buff = { uniqueHrid: '/buff_uniques/g', typeHrid: '/buff_types/damage', ratioBoost: 0.1, flatBoost: 0 };
    test.each([
        ['one enhancement level', level(MAIN_HAND, 6)],
        ['a jewel off', (dto) => (dto.equipment[RING] = null)],
        ['a room that also adds damage', room('gym', 2)],
        ['a skill level', (dto) => dto.attackLevel++],
        ['a skill the fight does not read', (dto) => (dto.cookingLevel = 5)],
        ['an ability level', (dto) => dto.abilities[0].level++],
        ['ability order', (dto) => dto.abilities.reverse()],
        ['a trigger', (dto) => (dto.abilities[0].triggers = [])],
        ['a drink', (dto) => (dto.drinks[0] = { hrid: '/items/dragon_scale_coffee', triggers: null })],
        ['a guild buff', (dto) => dto.guildCombatBuffs.push(buff)],
        ['a scroll', (dto) => dto.scrollBuffs.push('/buff_types/damage')],
        ['Moo Pass', (dto) => (dto.mooPass = true)],
        ['a task', (dto) => dto.taskMonsterHrids.push('/monsters/test_brute')],
        ['the level-gap penalty', (dto) => (dto.debuffOnLevelGap = -0.1)],
        ['a field this module has never heard of', (dto) => (dto.newThing = 1)],
    ])('%s is another fight', (_name, change) => {
        expect(fightKey(fight(change))).not.toBeNull();
        expect(fightKey(fight(change))).not.toBe(fightKey(fight()));
    });

    test.each([
        ['the seed', { seed: 8 }],
        ['the zone', { zoneHrid: '/actions/combat/other' }],
        ['the tier', { difficultyTier: 1 }],
        ['a community buff', { communityBuffs: { comExp: 1, comDrop: 0 } }],
        ['the task damage mode', { taskDamageMode: 'everyFight' }],
        ['the respawn time', { playerRespawnSeconds: 60 }],
        ['a run that credits damage to teammates', { creditDamage: true }],
        ['a precision target', { precision: { target: 1 } }],
        ['who is in the party', { playerDTOs: [fighter()] }],
    ])('%s is another fight', (_name, extra) => {
        expect(fightKey(fight(() => {}, extra))).not.toBe(fightKey(fight()));
    });

    test('the same change on another party member is another fight', () => {
        const mine = fight(level(RING, 6));
        const theirs = fight();
        level(RING, 6)(theirs.playerDTOs[1]);
        expect(fightKey(mine)).not.toBe(fightKey(theirs));
    });

    test('a task badge counts once task damage does', () => {
        const extra = { taskDamageMode: 'everyFight' };
        expect(fightKey(fight(level(TRINKET, 10), extra))).not.toBe(fightKey(fight(() => {}, extra)));
    });

    test('a bulwark and a mace with the same stats are two fights: the engine asks for a bulwark by name', () => {
        const twoHand = (hrid) => (dto) => {
            dto.equipment[MAIN_HAND] = null;
            dto.equipment[TWO_HAND] = { hrid, enhancementLevel: 0 };
        };
        const bulwark = fight(twoHand('/items/spiked_bulwark'));
        const mace = fight(twoHand('/items/great_mace'));
        expect(fightKey(bulwark)).not.toBe(fightKey(mace));
    });

    test.each([
        ['damage type', { damageType: '/damage_types/fire' }],
        ['combat style', { combatStyleHrids: ['/combat_styles/slash'] }],
        ['training', { primaryTraining: '/skills/attack' }],
        ['speed', { attackInterval: 2e9 }],
    ])('two weapons that differ only in %s are two fights', (_name, stats) => {
        const data = fightGameData();
        data.itemDetailMap['/items/other_mace'] = structuredClone(data.itemDetailMap['/items/mace']);
        Object.assign(data.itemDetailMap['/items/other_mace'].equipmentDetail.combatStats, stats);
        const swap = (dto) => (dto.equipment[MAIN_HAND].hrid = '/items/other_mace');
        const key = fightKey(fight(swap, { gameData: data }));
        expect(key).not.toBeNull();
        expect(key).not.toBe(fightKey(fight(() => {}, { gameData: data })));
    });

    test.each([
        [
            'a charm of another skill',
            '/equipment_types/charm',
            { focusTraining: '/skills/attack' },
            { focusTraining: '/skills/melee' },
        ],
        ['a pouch with a slot more', '/equipment_types/pouch', { foodSlots: 1 }, { foodSlots: 2 }],
    ])('%s is another fight', (_name, type, one, other) => {
        const data = fightGameData();
        const piece = (combatStats) => ({ equipmentDetail: { type, combatStats, combatEnhancementBonuses: {} } });
        data.itemDetailMap['/items/one'] = piece(one);
        data.itemDetailMap['/items/other'] = piece(other);
        const keys = ['/items/one', '/items/other'].map((hrid) =>
            fightKey(fight((dto) => (dto.equipment[type] = { hrid, enhancementLevel: 0 }), { gameData: data }))
        );
        expect(keys).not.toContain(null);
        expect(keys[0]).not.toBe(keys[1]);
    });

    test('jewel stats that add up to a hair apart are two fights', () => {
        // 0.1 + 0.2 + 0.3 and 0.3 + 0.2 + 0.1 are different numbers
        const data = fightGameData();
        data.itemDetailMap['/items/ring'].equipmentDetail.combatStats = { armor: 0.1 };
        data.itemDetailMap['/items/earrings'].equipmentDetail.combatStats = { armor: 0.3 };
        data.itemDetailMap['/items/mace'].equipmentDetail.combatStats.armor = 0.2;
        const other = structuredClone(data);
        other.itemDetailMap['/items/ring'].equipmentDetail.combatStats = { armor: 0.3 };
        other.itemDetailMap['/items/earrings'].equipmentDetail.combatStats = { armor: 0.1 };
        const plain = (dto) => [RING, EARRINGS].forEach((slot) => level(slot, 0)(dto));
        const keys = [data, other].map((given) => fightKey(fight(plain, { gameData: given })));
        expect(new Set(keys).size).toBe(2);
    });
});

describe('no key', () => {
    test.each([
        ['no shared seed', () => fight(() => {}, { seed: null })],
        ['no seed given', () => fight(() => {}, { seed: undefined })],
        ['a piece the game data does not have', () => fight((dto) => (dto.equipment[RING].hrid = '/items/gone'))],
        ['a function on the DTO', () => fight((dto) => (dto.hook = () => 1))],
        ['a Map on the DTO', () => fight((dto) => (dto.kills = new Map([['a', 1]])))],
        ['a Set in the params', () => fight(() => {}, { extra: new Set([1]) })],
        ['no game data', () => fight(() => {}, { gameData: null })],
    ])('%s', (_name, build) => {
        expect(fightKey(build())).toBeNull();
    });

    test('the engine keeps the game data it had, key or no key', () => {
        const held = { mine: true };
        setGameData(held);
        fightKey(fight());
        expect(getGameData()).toBe(held);
        fightKey(fight((dto) => (dto.equipment[RING].hrid = '/items/gone')));
        expect(getGameData()).toBe(held);
        setGameData(null);
    });
});

describe('exactText', () => {
    test('tells apart what JSON would write the same', () => {
        const values = [
            null,
            undefined,
            NaN,
            Infinity,
            -Infinity,
            0,
            -0,
            '0',
            'null',
            [],
            {},
            [undefined],
            { a: undefined },
        ];
        expect(new Set(values.map(exactText)).size).toBe(values.length);
        expect(exactText(0.1 + 0.2)).not.toBe(exactText(0.3));
        expect(exactText(['a,b'])).not.toBe(exactText(['a', 'b']));
    });

    test('keeps the order of keys, which decides how floats add up', () => {
        expect(exactText({ a: 1, b: 2 })).not.toBe(exactText({ b: 2, a: 1 }));
    });
});

describe('a build that differs in experience alone', () => {
    const CHARM = '/equipment_types/charm';
    const data = fightGameData();
    const charm = (combatStats) => ({
        name: 'charm',
        equipmentDetail: { type: CHARM, combatStats, combatEnhancementBonuses: {} },
    });
    Object.assign(data.itemDetailMap, {
        '/items/attack_charm': charm({ focusTraining: '/skills/attack', attackExperience: 0.1 }),
        '/items/magic_charm': charm({ focusTraining: '/skills/magic', magicExperience: 0.1 }),
        '/items/wisdom_charm': charm({ combatExperience: 0.03 }),
        '/items/hard_charm': charm({ combatExperience: 0.03, smashDamage: 0.1 }),
        '/items/wisdom_coffee': {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.15, duration: 3e11 }] },
        },
    });
    const at = (change, extra = {}) => ({ ...fight(change, extra), gameData: data });
    const wear = (hrid) => (dto) => {
        dto.equipment[CHARM] = { hrid, enhancementLevel: 0 };
    };

    /** The same shape and exact values, experience to float rounding */
    function expectSame(derived, simulated) {
        for (const [hrid, gained] of Object.entries(simulated.experienceGained)) {
            for (const [skill, amount] of Object.entries(gained)) {
                expect(derived.experienceGained[hrid][skill] / (amount || 1)).toBeCloseTo(amount ? 1 : 0, 10);
            }
        }
        simulated.timeChunks.forEach((chunk, i) => {
            for (const [hrid, amount] of Object.entries(chunk.xp)) {
                expect(derived.timeChunks[i].xp[hrid] / (amount || 1)).toBeCloseTo(amount ? 1 : 0, 10);
            }
        });
        const rest = ({ experienceGained: _xp, timeChunks, ...other }) => ({
            ...other,
            timeChunks: timeChunks.map(({ xp: _chunkXp, ...chunk }) => chunk),
        });
        expect(rest(derived)).toEqual(rest(simulated));
    }

    test.each([
        ['a charm for the skill the style trains', wear('/items/attack_charm'), {}],
        ['a charm the style does not train', wear('/items/magic_charm'), {}],
        ['a bonus on every skill', wear('/items/wisdom_charm'), {}],
        ['a room', room('kitchen', 2), {}],
        ['Moo Pass', (dto) => (dto.mooPass = true), {}],
        ['a scroll of wisdom', (dto) => dto.scrollBuffs.push('/buff_types/wisdom'), {}],
        ['community EXP', () => {}, { communityBuffs: { comExp: 5, comDrop: 0 } }],
        [
            'a guild buff',
            (dto) => dto.guildCombatBuffs.push({ typeHrid: '/buff_types/wisdom', flatBoost: 0.02, ratioBoost: 0 }),
            {},
        ],
    ])('%s: worked out from the other run, as the engine gives it', (_name, change, extra) => {
        const known = at(wear('/items/attack_charm'), { hours: 5 });
        const wanted = at(
            (dto) => {
                wear('/items/attack_charm')(dto);
                change(dto);
            },
            { hours: 5, ...extra }
        );
        const [from, simulated] = [runEngine(known), runEngine(wanted)];
        const before = structuredClone(from);
        expectSame(otherExperience(known, wanted)(from), simulated);
        // The known run is the baseline every other option reads
        expect(from).toEqual(before);
    });

    test('a fight that is the same one keeps its result to the last digit', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const known = at(() => {}, { seed });
            // Task damage is off, so the badge's level changes nothing
            const wanted = at(level(TRINKET, 10), { seed });
            const from = runEngine(known);
            expect(otherExperience(known, wanted)(from)).toEqual(from);
        }
    });

    test('for another party member, only theirs changes', () => {
        const known = at();
        const wanted = at();
        wanted.playerDTOs[1].houseRooms['/house_rooms/kitchen'] = 2;
        const from = runEngine(known);
        const derived = otherExperience(known, wanted)(from);
        expectSame(derived, runEngine(wanted));
        expect(derived.experienceGained.player1.attack).toBeCloseTo(from.experienceGained.player1.attack, 6);
        expect(derived.experienceGained.player2.attack).toBeGreaterThan(from.experienceGained.player2.attack);
    });

    test.each([
        ['a charm that also hits harder', wear('/items/hard_charm'), {}],
        ['a room that also adds damage', room('gym', 2), {}],
        ['a jewel level', level(RING, 6), {}],
        ['a skill level', (dto) => dto.attackLevel++, {}],
        ['the level-gap penalty', (dto) => (dto.debuffOnLevelGap = -0.1), {}],
        ['community drops', () => {}, { communityBuffs: { comExp: 0, comDrop: 1 } }],
        ['another seed', () => {}, { seed: 8 }],
        ['no seed', () => {}, { seed: null }],
        ['a field this module has never heard of', (dto) => (dto.newThing = 1), {}],
        ['a coffee whose wisdom comes and goes', (dto) => (dto.drinks[0] = { hrid: '/items/wisdom_coffee' }), {}],
    ])('%s: not told, so it is simulated', (_name, change, extra) => {
        expect(otherExperience(at(), at(change, extra))).toBeNull();
    });

    test('a coffee both builds drink, or a teammate drinks, leaves it to the simulation', () => {
        const coffee = (params, member) => {
            params.playerDTOs[member].drinks[0] = { hrid: '/items/wisdom_coffee', triggers: null };
            return params;
        };
        for (const member of [0, 1]) {
            expect(otherExperience(coffee(at(), member), coffee(at(room('kitchen', 2)), member))).toBeNull();
        }
    });

    test('experience bonuses are read nowhere else in the engine', () => {
        // A new read (a fight that asks for wisdom) has to end this shortcut before this list changes
        const dir = new URL('./engine/', import.meta.url);
        const reads = {};
        for (const file of [...readdirSync(dir), '../combat-sim-worker-entry.js', '../combat-sim-runner.js']) {
            if (!file.endsWith('.js') || /\.(test|fixture)\.js$/.test(file)) continue;
            const code = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
            const found = code.match(/\b(combatExperience|focusTraining|[a-z]+Experience\b(?=')|SLOT\.wisdom)\b/g);
            if (found) reads[file] = found.length;
        }
        // Every one of them builds a stat; `sim-result.js` is the only reader
        expect(reads).toEqual({
            'combat-unit.js': 6,
            'equipment.js': 1,
            'monster.js': 1,
            'player.js': 9,
            'sim-result.js': 6,
        });
    });
});

describe('what the engine reads from the parts the key resolves', () => {
    // The key swaps gear, talismans and house rooms for what the engine makes of them. A new read of one of them
    // (or of task damage outside its gate) has to be added to `resolvedBuild` before this list changes
    test('is what it was when the key was written', () => {
        const dir = new URL('./engine/', import.meta.url);
        const reads = {};
        // The worker entry and the runner hand the builds over without looking into them
        for (const file of [...readdirSync(dir), '../combat-sim-worker-entry.js', '../combat-sim-runner.js']) {
            if (!file.endsWith('.js') || /\.(test|fixture)\.js$/.test(file)) continue;
            const code = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
            const found = code.match(/\b(equipment|houseRooms|talismans|taskDamage)\b(?!\.js)/g);
            if (!found) continue;
            reads[file] = {};
            for (const name of found) reads[file][name] = (reads[file][name] || 0) + 1;
        }
        // Every mention in code, declarations and arguments included
        expect(reads).toEqual({
            // The bulwark check, and the house buffs folded into the permanent ones
            'combat-unit.js': { equipment: 1, houseRooms: 3, taskDamage: 1 },
            // Each one behind `appliesTaskDamage`
            'combat-utilities.js': { taskDamage: 3 },
            'equipment.js': { equipment: 2 },
            'monster.js': { taskDamage: 1 },
            'player.js': { equipment: 12, houseRooms: 2, talismans: 8, taskDamage: 1 },
            'talisman-combat.js': { talismans: 4 },
        });
    });
});

describe('sharing a run', () => {
    const share = (simulate, over = () => false) => createFightShare({ simulate, over });

    test('runs asked for together are one run, and each gets its own copy', async () => {
        const simulate = vi.fn(async () => ({ deaths: { me: 1 } }));
        const fights = share(simulate);
        const [a, b] = await Promise.all([fights.run(fight(level(RING, 6))), fights.run(fight(level(EARRINGS, 6)))]);
        expect(simulate).toHaveBeenCalledTimes(1);
        a.deaths.me = 99;
        expect(b.deaths.me).toBe(1);
        expect((await fights.run(fight(level(RING, 6)))).deaths.me).toBe(1);
    });

    test('other hours are another run', async () => {
        const simulate = vi.fn(async ({ hours }) => ({ hours }));
        const fights = share(simulate);
        await fights.run(fight());
        expect(await fights.run(fight(() => {}, { hours: 6 }))).toEqual({ hours: 6 });
        expect(fights.holds(fightKey(fight()), 1)).toBe(true);
        expect(fights.holds(fightKey(fight()), 2)).toBe(false);
    });

    test('without a shared seed every run is its own', async () => {
        const simulate = vi.fn(async () => ({}));
        const fights = share(simulate);
        await fights.run(fight(() => {}, { seed: null }));
        await fights.run(fight(() => {}, { seed: null }));
        expect(simulate).toHaveBeenCalledTimes(2);
        expect(fights.holds(null, 1)).toBe(false);
    });

    test('a failed run is not reused: the one waiting on it runs its own', async () => {
        const simulate = vi.fn().mockRejectedValueOnce(new Error('worker died')).mockResolvedValue({ ok: 1 });
        const fights = share(simulate);
        const [first, second] = await Promise.allSettled([fights.run(fight()), fights.run(fight())]);
        expect(first.reason.message).toBe('worker died');
        expect(second.value).toEqual({ ok: 1 });
        expect(simulate).toHaveBeenCalledTimes(2);
    });

    test('Stop ends the ones waiting without starting another run', async () => {
        let stopped = false;
        const simulate = vi.fn(async () => {
            stopped = true;
            throw new Error('Cancelled');
        });
        const fights = share(simulate, () => stopped);
        const ended = await Promise.allSettled([fights.run(fight()), fights.run(fight())]);
        expect(ended.map((entry) => entry.reason.message)).toEqual(['Cancelled', 'Cancelled']);
        expect(simulate).toHaveBeenCalledTimes(1);
        expect(fights.holds(fightKey(fight()), 1)).toBe(false);
    });

    test('a failure that ends the search a moment later starts nothing for the ones waiting', async () => {
        let over = false;
        const simulate = vi.fn().mockRejectedValue(new Error('Cancelled'));
        const fights = share(simulate, () => over);
        // The owner's failure passes through several awaits before the search counts as failed
        const owner = (async () => {
            try {
                await (async () => await fights.run(fight()))();
            } catch (error) {
                for (let i = 0; i < 20; i++) await null;
                over = true;
                throw error;
            }
        })();
        const ended = await Promise.allSettled([owner, fights.run(fight()), fights.run(fight())]);
        expect(ended.map((entry) => entry.reason.message)).toEqual(['Cancelled', 'Cancelled', 'Cancelled']);
        expect(simulate).toHaveBeenCalledTimes(1);
    });

    test('a result nobody else will ask for is let go', async () => {
        const fights = share(async () => ({ ok: 1 }));
        expect(await fights.run(fight(), { keep: () => false })).toEqual({ ok: 1 });
        expect(fights.holds(fightKey(fight()), 1)).toBe(false);
    });
});
