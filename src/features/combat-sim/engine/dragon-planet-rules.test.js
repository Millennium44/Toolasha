/**
 * The 2026-12-04 combat patch on the test server: tier stamina and experience, and a monster's
 * first ability use. Each rule is driven through its real call path with the old and the new
 * rule, by the game-data flag the main thread ships to the worker and by the host fallback.
 *
 * Live numbers (Golem Cave, `new_battle` checked 2026-12-04): granite golem (stamina 170,
 * experience 330) T1 HP 2950 / MP 2475, T5 HP 9550 / MP 6175. Experience follows the client's
 * getScaledExperience as of the 2026-12-06 test patch (bundle main.0f8b5657):
 * (1 + 0.6t + 0.15t(t-1)) * (xp + 5t), so golem T1 536 / T5 2485 and stalactite (stamina 150,
 * experience 280) T2 725 / T3 1091.5.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import { setGameData } from './game-data.js';
import { seedSimRng, clearSimRng } from './rng.js';
import Monster from './monster.js';

const GOLEM = '/monsters/granite_golem';
const STALACTITE = '/monsters/stalactite_golem';

const ABILITY_BASE = {
    manaCost: 0,
    castDuration: 0,
    isSpecialAbility: false,
    abilityEffects: [],
    defaultCombatTriggers: [],
};
// Cooldowns in nanoseconds, as the game sends them
const COOLDOWN = 10e9;
const ABILITY_DETAIL_MAP = {
    '/abilities/smack': { ...ABILITY_BASE, hrid: '/abilities/smack', cooldownDuration: COOLDOWN },
    '/abilities/guardian_aura': { ...ABILITY_BASE, hrid: '/abilities/guardian_aura', cooldownDuration: COOLDOWN },
    '/abilities/insanity': { ...ABILITY_BASE, hrid: '/abilities/insanity', cooldownDuration: COOLDOWN },
    '/abilities/invincible': { ...ABILITY_BASE, hrid: '/abilities/invincible', cooldownDuration: COOLDOWN },
    '/abilities/promote': { ...ABILITY_BASE, hrid: '/abilities/promote', cooldownDuration: COOLDOWN },
    '/abilities/revive': { ...ABILITY_BASE, hrid: '/abilities/revive', cooldownDuration: COOLDOWN },
};

function combatDetails(stamina) {
    return {
        staminaLevel: stamina,
        intelligenceLevel: 170,
        attackLevel: 170,
        meleeLevel: 170,
        defenseLevel: 170,
        rangedLevel: 170,
        magicLevel: 170,
        attackInterval: 3e9,
        combatStats: { combatStyleHrids: ['/combat_styles/smash'], attackInterval: 0, armor: 0 },
    };
}

function seed(rulesFlag) {
    setGameData({
        ...(rulesFlag === undefined ? {} : { dragonPlanetRules: rulesFlag }),
        abilityDetailMap: ABILITY_DETAIL_MAP,
        combatMonsterDetailMap: {
            [GOLEM]: {
                enrageTime: 0,
                experience: 330,
                abilities: Object.keys(ABILITY_DETAIL_MAP).map((abilityHrid) => ({
                    abilityHrid,
                    level: 1,
                    minDifficultyTier: 0,
                })),
                combatDetails: combatDetails(170),
            },
            [STALACTITE]: { enrageTime: 0, experience: 280, abilities: [], combatDetails: combatDetails(150) },
        },
    });
}

function monsterAt(hrid, tier, roomLevel = 0) {
    const monster = new Monster(hrid, tier, roomLevel, true);
    monster.updateCombatDetails();
    return monster;
}

afterEach(() => {
    setGameData(null);
    clearSimRng();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('tier scaling of monster stamina and experience (2026-12-04)', () => {
    test('new rule: the live Golem Cave figures', () => {
        seed(true);
        const t1 = monsterAt(GOLEM, 1);
        expect(t1.combatDetails.maxHitpoints).toBe(2950);
        expect(t1.combatDetails.maxManapoints).toBe(2475);
        expect(t1.experience).toBeCloseTo(536, 9);

        const t5 = monsterAt(GOLEM, 5);
        expect(t5.combatDetails.maxHitpoints).toBe(9550);
        expect(t5.combatDetails.maxManapoints).toBe(6175);
        expect(t5.experience).toBeCloseTo(2485, 9);

        expect(monsterAt(STALACTITE, 2).experience).toBeCloseTo(725, 9);
        expect(monsterAt(STALACTITE, 3).experience).toBeCloseTo(1091.5, 9);
    });

    test('new rule: tier 0 is untouched', () => {
        seed(true);
        const t0 = monsterAt(GOLEM, 0);
        expect(t0.staminaLevel).toBe(170);
        expect(t0.experience).toBe(330);
    });

    test('old rule: stamina follows the other levels at 0.25 per tier, experience stays linear', () => {
        seed(false);
        const t5 = monsterAt(GOLEM, 5);
        expect(t5.staminaLevel).toBeCloseTo(2.25 * (170 + 100), 9);
        expect(t5.staminaLevel).not.toBe(3.5 * (170 + 100));
        expect(t5.experience).toBeCloseTo(3.5 * 355, 9);
        // Defense and the 0.25 levels are the same under both rules
        expect(t5.attackLevel).toBeCloseTo(2.25 * 270, 9);
    });

    test('new rule leaves non-stamina levels alone', () => {
        seed(true);
        const t5 = monsterAt(GOLEM, 5);
        expect(t5.attackLevel).toBeCloseTo(2.25 * 270, 9);
        expect(t5.defenseLevel).toBeCloseTo(1.75 * 270, 9);
    });

    test('with no flag in the payload the host decides: test server new, live old', () => {
        seed(undefined);
        vi.stubGlobal('location', { hostname: 'www.milkywayidle.com' });
        expect(monsterAt(GOLEM, 5).combatDetails.maxHitpoints).not.toBe(9550);
        vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
        expect(monsterAt(GOLEM, 5).combatDetails.maxHitpoints).toBe(9550);
    });

    test('the Labyrinth and guild trials run at tier 0: no tier term, new rule or old', () => {
        seed(true);
        const lab = monsterAt(GOLEM, 0, 200);
        expect(lab.staminaLevel).toBeCloseTo(340, 9);
        expect(lab.experience).toBe(330);
    });
});

describe('monsters first ability use (2026-12-04)', () => {
    /** The fraction of its cooldown at which each ability first becomes available */
    function openers(monster, spawnTime = 0) {
        const byHrid = {};
        for (const ability of monster.abilities.filter(Boolean)) {
            byHrid[ability.hrid] = (ability.lastUsed + ability.cooldownDuration - spawnTime) / ability.cooldownDuration;
        }
        return byHrid;
    }
    const FAST = ['/abilities/guardian_aura', '/abilities/insanity', '/abilities/invincible'];
    const FAST_NAMED = ['/abilities/promote', '/abilities/revive'];

    test('new rule: 30-70% for ordinary abilities, 10-40% for auras and the four named ones', () => {
        seed(true);
        seedSimRng(12345);
        const lowest = { ordinary: 1, fast: 1 };
        const highest = { ordinary: 0, fast: 0 };
        for (let i = 0; i < 400; i++) {
            const monster = monsterAt(GOLEM, 0);
            monster.resetCooldowns(0);
            const at = openers(monster);
            const ordinary = at['/abilities/smack'];
            expect(ordinary).toBeGreaterThanOrEqual(0.3 - 1e-9);
            expect(ordinary).toBeLessThan(0.7 + 1e-9);
            lowest.ordinary = Math.min(lowest.ordinary, ordinary);
            highest.ordinary = Math.max(highest.ordinary, ordinary);
            for (const hrid of [...FAST, ...FAST_NAMED]) {
                expect(at[hrid]).toBeGreaterThanOrEqual(0.1 - 1e-9);
                expect(at[hrid]).toBeLessThan(0.4 + 1e-9);
                lowest.fast = Math.min(lowest.fast, at[hrid]);
                highest.fast = Math.max(highest.fast, at[hrid]);
            }
        }
        // The draw really covers each range, not one end of it
        expect(lowest.ordinary).toBeLessThan(0.35);
        expect(highest.ordinary).toBeGreaterThan(0.65);
        expect(lowest.fast).toBeLessThan(0.15);
        expect(highest.fast).toBeGreaterThan(0.35);
    });

    test('new rule: the draw endpoints and a mid draw map exactly, offset from the spawn time', () => {
        seed(true);
        const monster = monsterAt(GOLEM, 0);
        const draw = vi.spyOn(Math, 'random');
        draw.mockReturnValue(0);
        monster.resetCooldowns(5e9);
        expect(openers(monster, 5e9)['/abilities/smack']).toBeCloseTo(0.3, 9);
        expect(openers(monster, 5e9)['/abilities/revive']).toBeCloseTo(0.1, 9);
        draw.mockReturnValue(0.5);
        monster.resetCooldowns(5e9);
        expect(openers(monster, 5e9)['/abilities/smack']).toBeCloseTo(0.5, 9);
        expect(openers(monster, 5e9)['/abilities/insanity']).toBeCloseTo(0.25, 9);
    });

    test('new rule: keeps the haste adjustment', () => {
        seed(true);
        const monster = monsterAt(GOLEM, 0);
        monster.combatDetails.combatStats.abilityHaste = 100; // cooldown halves
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        monster.resetCooldowns(0);
        const smack = monster.abilities.find((a) => a?.hrid === '/abilities/smack');
        // Available at 0.5 of the hasted 5s cooldown
        expect(smack.lastUsed + COOLDOWN / 2).toBeCloseTo(COOLDOWN / 4, -3);
    });

    test('new rule applies in the Labyrinth and guild trials (roomLevel > 0), not exactly half', () => {
        seed(true);
        const monster = monsterAt(GOLEM, 0, 150);
        const draw = vi.spyOn(Math, 'random');
        draw.mockReturnValue(0);
        monster.resetCooldowns(0);
        expect(openers(monster)['/abilities/smack']).toBeCloseTo(0.3, 9);
        draw.mockReturnValue(0.99);
        monster.resetCooldowns(0);
        expect(openers(monster)['/abilities/smack']).toBeCloseTo(0.696, 3);
    });

    test('old rule: a zone monster opens at 50-100%, the Labyrinth at exactly 50%', () => {
        seed(false);
        const zone = monsterAt(GOLEM, 0);
        const draw = vi.spyOn(Math, 'random');
        draw.mockReturnValue(0);
        zone.resetCooldowns(0);
        expect(openers(zone)['/abilities/smack']).toBeCloseTo(0.5, 9);
        draw.mockReturnValue(0.99);
        zone.resetCooldowns(0);
        expect(openers(zone)['/abilities/smack']).toBeCloseTo(0.995, 3);
        // An aura is not special on the old rule
        expect(openers(zone)['/abilities/guardian_aura']).toBeCloseTo(0.995, 3);

        const lab = monsterAt(GOLEM, 0, 150);
        draw.mockReturnValue(0.99);
        lab.resetCooldowns(0);
        expect(openers(lab)['/abilities/smack']).toBeCloseTo(0.5, 9);
    });

    test('with no flag in the payload the host decides', () => {
        seed(undefined);
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
        const monster = monsterAt(GOLEM, 0);
        monster.resetCooldowns(0);
        expect(openers(monster)['/abilities/smack']).toBeCloseTo(0.3, 9);
        vi.stubGlobal('location', { hostname: 'www.milkywayidle.com' });
        monster.resetCooldowns(0);
        expect(openers(monster)['/abilities/smack']).toBeCloseTo(0.5, 9);
    });
});
