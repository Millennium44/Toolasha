/**
 * Effective damage: who caused each hit. The players' figures must add up to the party's damage exactly, and a
 * teammate's share must be what the party would really have lost without the effect.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { effectiveDps } from '../party-figures.js';
import Ability from './ability.js';
import CombatSimulator from './combat-simulator.js';
import { EXPOSED_BUFF_TYPE } from './combat-unit.js';
import CombatUtilities from './combat-utilities.js';
import { DamageCredit } from './damage-credit.js';
import { setGameData } from './game-data.js';
import Monster from './monster.js';
import { clearSimRng, random, randomSetup, randomSpawn, seedSimRng } from './rng.js';
import {
    BULWARK,
    CURSER,
    DUNGEON,
    FLAIL,
    GAME_DATA,
    HEALER,
    PARRIER,
    PIERCER,
    SPEAR,
    TALISMANS,
    TRIDENT,
    build,
    dto,
    run as fight,
} from './seeded-fight.fixture.js';

const run = (options) => fight({ credit: true, ...options });

afterEach(() => {
    vi.restoreAllMocks();
    clearSimRng();
    setGameData(null);
});

const sum = (values) => Object.values(values).reduce((total, value) => total + value, 0);
const partyOf = (count) => Array.from({ length: count }, (_, i) => `player${i + 1}`);

describe('the party adds up', () => {
    // Two of each aura and debuff: duplicates, and a teammate's effect over the dealer's own
    const parties = [
        ['a zone', { party: [BULWARK, SPEAR, PIERCER] }],
        ['two casters of every aura', { party: [SPEAR, SPEAR, PIERCER, PIERCER, TRIDENT], tier: 1 }],
        ['a dungeon', { party: [BULWARK, CURSER, PARRIER, FLAIL, HEALER], zone: DUNGEON }],
        ['talismans: echo, overkill, shatter, smite', { party: [SPEAR, PIERCER, TRIDENT], mechanics: TALISMANS }],
        ['the rules before the patch', { party: [BULWARK, SPEAR, CURSER, TRIDENT], rules: false }],
    ];

    test.each(parties)('%s', (_name, options) => {
        const result = run({ hours: 1, ...options });
        const players = partyOf(options.party.length);
        const party = players.reduce((total, hrid) => total + result.totalDamageDealt[hrid], 0);
        // The clock taken out, so the sum can be compared exactly
        const figures = players.map((hrid) => effectiveDps({ ...result, simulatedTime: 1e9 }, hrid));

        expect(sum(Object.values(result.damageHelped).map(sum))).toBeGreaterThan(0);
        expect(figures.reduce((total, { effective }) => total + effective, 0)).toBe(party);
        for (const { given, own, effective } of figures) {
            expect(given).toBeLessThan(own);
            expect(effective).toBeGreaterThan(0);
        }
        for (const [dealer, helpers] of Object.entries(result.damageHelped)) {
            expect(players).toContain(dealer);
            for (const [helper, damage] of Object.entries(helpers)) {
                expect(players).toContain(helper);
                expect(helper).not.toBe(dealer);
                expect(damage).toBeGreaterThanOrEqual(0);
            }
        }
    });

    test('nothing is recorded for one player alone or in a labyrinth', () => {
        expect(run({ party: [SPEAR], hours: 0.2 }).damageHelped).toBe(null);
        expect(run({ party: [dto('fury_spear', [], { food: false })], room: 60, hours: 0.2 }).damageHelped).toBe(null);
    });

    test.each(parties)('%s: the same fight, to the next draw, whether it is recorded or not', (_name, options) => {
        const played = (credit) => {
            const { damageHelped, ...rest } = fight({ hours: 1, ...options, credit });
            const draws = [random(), randomSpawn(), randomSetup()];
            const text = JSON.stringify([rest, draws], (key, value) => (key === 'timestamp' ? undefined : value));
            return { damageHelped, text };
        };
        const [off, on] = [played(false), played(true)];
        expect(off.damageHelped).toBe(null);
        expect(sum(Object.values(on.damageHelped).map(sum))).toBeGreaterThan(0);
        expect(on.text === off.text).toBe(true);
    });

    test('a party that brings nothing for each other keeps its own damage', () => {
        const plain = dto('parry_sword', ['cleave']);
        const result = run({ party: [plain, plain], hours: 0.5, rules: false });
        expect(sum(Object.values(result.damageHelped).map(sum))).toBe(0);
    });

    test('it crosses from the worker to the page', () => {
        const result = run({ party: [SPEAR, PIERCER], hours: 0.5 });
        expect(structuredClone(result).damageHelped).toEqual(result.damageHelped);
    });
});

/** Two players and an ogre too big to die, with `buffs` put on whom they say */
function duel(source, buffs, { rules = true, mechanics } = {}) {
    setGameData({ ...GAME_DATA, dragonPlanetRules: rules });
    const [dealer, helper, second] = [source, SPEAR, PIERCER].map((from, i) => build(from, i));
    const ogre = new Monster('/monsters/test_ogre');
    if (mechanics) {
        dealer._equipmentStats();
        dealer.talismanMechanics = { ...mechanics };
    }
    const units = { dealer, helper, second, ogre };
    for (const unit of Object.values(units)) {
        unit.zoneBuffs = [];
        unit.reset(0);
    }
    for (const { on, by = 'helper', type, ratio = 0, flat = 0, unique = type, duration = 1e15 } of buffs) {
        units[on].addBuff(
            {
                uniqueHrid: '/buff_uniques/' + unique,
                typeHrid: type === 'exposed' ? EXPOSED_BUFF_TYPE : '/buff_types/' + type,
                ratioBoost: ratio,
                flatBoost: flat,
                duration,
            },
            0,
            units[by]
        );
    }
    return units;
}

/** Many attacks of `source` on `target`, shared out as the simulator does; the damage and what was credited of it */
function attacks(units, { from = 'dealer', on = 'ogre', ability, only, count = 40000, pace = null } = {}) {
    const effect = ability ? new Ability('/abilities/' + ability, 40).abilityEffects[0] : null;
    seedSimRng(11);
    const credit = new DamageCredit();
    const [source, target] = [units[from], units[on]];
    let damage = 0;
    for (let i = 0; i < count; i++) {
        source.combatDetails.currentHitpoints = target.combatDetails.currentHitpoints = 1e9;
        const result = CombatUtilities.processAttack(source, target, effect);
        if (only) result[only === 'thornDamageDone' ? 'retaliationDamageDone' : 'thornDamageDone'] = 0;
        damage += source.isPlayer ? result.damageDone : result.thornDamageDone + result.retaliationDamageDone;
        credit.attack(source, target, effect, result, pace);
    }
    return { damage, helped: credit.moved.player1 ?? {} };
}

describe('a share is what the damage would drop by without the effect', () => {
    // Each fought twice from one seed, with the effect and without: the engine itself is the reference
    test.each([
        ['Amplify', SPEAR, [{ on: 'dealer', type: 'physical_amplify', flat: 0.3 }]],
        ['crit chance', SPEAR, [{ on: 'dealer', type: 'critical_rate', flat: 0.2 }]],
        ['crit chance, ranged', PIERCER, [{ on: 'dealer', type: 'critical_rate', flat: 0.2 }]],
        ['damage taken', SPEAR, [{ on: 'ogre', type: 'damage_taken', flat: 0.3 }]],
        ['armor, by ratio', SPEAR, [{ on: 'ogre', type: 'armor', ratio: -0.4 }]],
        ['armor, flat and past zero', SPEAR, [{ on: 'ogre', type: 'armor', flat: -90 }]],
        ['fire resistance', TRIDENT, [{ on: 'ogre', type: 'fire_resistance', flat: -30 }]],
        ['expose', SPEAR, [{ on: 'ogre', type: 'exposed', ratio: -0.4 }]],
        ['evasion', SPEAR, [{ on: 'ogre', type: 'evasion', ratio: -0.4 }]],
    ])('%s', (_name, source, buffs) => {
        const { damage, helped } = attacks(duel(source, buffs));
        const without = attacks(duel(source, []));
        const lost = 1 - without.damage / damage;
        expect(lost).toBeGreaterThan(0.05);
        expect(Math.abs(helped.player2 / damage - lost)).toBeLessThan(0.012);
    });

    const AMPLIFY = { on: 'dealer', type: 'physical_amplify', flat: 0.3 };
    const CRIT = { on: 'dealer', type: 'critical_rate', flat: 0.3 };
    const ARMOR = { on: 'ogre', type: 'armor', flat: -90 };
    const EVASION = { on: 'ogre', type: 'evasion', ratio: -0.4 };

    // Abilities roll from their own flat damage and ratio, and some add accuracy or the caster's armor
    test.each([
        ['penetrating_strike', 'Amplify', SPEAR, AMPLIFY],
        ['penetrating_strike', 'crit chance', SPEAR, CRIT],
        ['penetrating_strike', 'armor', SPEAR, ARMOR],
        ['penetrating_strike', 'evasion', SPEAR, EVASION],
        ['steady_shot', 'crit chance', CURSER, CRIT],
        ['steady_shot', 'evasion', CURSER, { ...EVASION, ratio: -0.8 }],
        ['shield_bash', 'crit chance', BULWARK, CRIT],
        ['shield_bash', 'Amplify', BULWARK, AMPLIFY],
        ['fireball', 'crit chance', TRIDENT, CRIT],
        ['fireball', 'fire resistance', TRIDENT, { on: 'ogre', type: 'fire_resistance', flat: -30 }],
    ])('%s: %s', (ability, _name, source, buff) => {
        const { damage, helped } = attacks(duel(source, [buff]), { ability });
        const lost = 1 - attacks(duel(source, []), { ability }).damage / damage;
        expect(lost).toBeGreaterThan(0.02);
        expect(Math.abs(helped.player2 / damage - lost)).toBeLessThan(0.012);
    });

    test('armor on crits that Shatter pierces', () => {
        const own = { on: 'dealer', by: 'dealer', type: 'critical_rate', flat: 1 };
        const mechanics = { shatter: 1 };
        const { damage, helped } = attacks(duel(SPEAR, [own, ARMOR], { mechanics }));
        const without = attacks(duel(SPEAR, [own], { mechanics }));
        expect(Math.abs(helped.player2 / damage - (1 - without.damage / damage))).toBeLessThan(0.012);
    });

    test.each([
        ['thorns', 'Amplify', 'thornDamageDone', AMPLIFY],
        ['thorns', 'armor', 'thornDamageDone', ARMOR],
        ['thorns', 'expose', 'thornDamageDone', { on: 'ogre', type: 'exposed', ratio: -0.4 }],
        ['retaliation', 'Amplify', 'retaliationDamageDone', AMPLIFY],
        ['retaliation', 'armor', 'retaliationDamageDone', ARMOR],
    ])('%s: %s', (_kind, _name, only, buff) => {
        const hit = { from: 'ogre', on: 'dealer', only };
        const { damage, helped } = attacks(duel(BULWARK, [buff]), hit);
        const lost = 1 - attacks(duel(BULWARK, []), hit).damage / damage;
        expect(lost).toBeGreaterThan(0.05);
        expect(Math.abs(helped.player2 / damage - lost)).toBeLessThan(0.012);
    });

    test('crit damage', () => {
        // Crit chance from the dealer's own gear, so there are crits to raise
        const own = { on: 'dealer', by: 'dealer', type: 'critical_rate', flat: 0.5 };
        const raised = { on: 'dealer', type: 'critical_damage', flat: 0.4 };
        const { damage, helped } = attacks(duel(SPEAR, [own, raised]));
        const without = attacks(duel(SPEAR, [own]));
        expect(Math.abs(helped.player2 / damage - (1 - without.damage / damage))).toBeLessThan(0.012);
    });

    test('thorns and retaliation, through the monster’s debuffs', () => {
        const hit = { from: 'ogre', on: 'dealer' };
        const { damage, helped } = attacks(duel(BULWARK, [{ on: 'ogre', type: 'damage_taken', flat: 0.3 }]), hit);
        const without = attacks(duel(BULWARK, []), hit);
        expect(damage).toBeGreaterThan(0);
        expect(Math.abs(helped.player2 / damage - (1 - without.damage / damage))).toBeLessThan(0.012);
    });

    test('attack speed counts on autos, cast speed on spells with no cooldown, neither on the rest', () => {
        const speed = [{ on: 'dealer', type: 'attack_speed', ratio: 0.25 }];
        const units = duel(SPEAR, speed);
        const share = 1 - units.dealer.combatDetails.combatStats.attackInterval / plainInterval();
        const autos = attacks(units, { pace: 'auto', count: 500 });
        expect(autos.helped.player2 / autos.damage).toBeCloseTo(share, 4);
        expect(attacks(units, { pace: null, count: 500 }).helped).toEqual({});
        expect(attacks(units, { pace: 'cast', count: 500 }).helped).toEqual({});

        const caster = duel(TRIDENT, [{ on: 'dealer', type: 'cast_speed', flat: 0.25 }]);
        const casts = attacks(caster, { pace: 'cast', count: 500 });
        const total = 1 + caster.dealer.combatDetails.combatStats.castSpeed;
        expect(casts.helped.player2 / casts.damage).toBeCloseTo(0.25 / total, 4);
        expect(attacks(caster, { pace: 'auto', count: 500 }).helped).toEqual({});
    });
    const plainInterval = () => duel(SPEAR, []).dealer.combatDetails.combatStats.attackInterval;
});

describe('who gets it', () => {
    test('several effects together get what the hit would lose without all of them, no more', () => {
        const buffs = [
            { on: 'dealer', type: 'physical_amplify', flat: 0.5 },
            { on: 'ogre', by: 'second', type: 'damage_taken', flat: 0.5 },
            { on: 'ogre', by: 'second', type: 'armor', ratio: -0.5 },
        ];
        const { damage, helped } = attacks(duel(SPEAR, buffs));
        const without = attacks(duel(SPEAR, []));
        const lost = 1 - without.damage / damage;
        expect(Math.abs((helped.player2 + helped.player3) / damage - lost)).toBeLessThan(0.012);
        // Scaled down together: each keeps its place against the others
        expect(helped.player3).toBeGreaterThan(helped.player2);
    });

    test("a teammate's aura over the dealer's own counts for the difference alone", () => {
        const amplify = { on: 'dealer', type: 'physical_amplify' };
        const own = { ...amplify, by: 'dealer', flat: 0.1 };
        const both = attacks(duel(SPEAR, [own, { ...amplify, flat: 0.15 }]), { count: 500 });
        expect(both.helped.player2 / both.damage).toBeCloseTo(0.05 / 1.15, 4);
        // The weaker one adds nothing
        expect(attacks(duel(SPEAR, [own, { ...amplify, flat: 0.05 }]), { count: 500 }).helped).toEqual({});
    });

    test("once the dealer's own runs out, the teammate's counts in full", () => {
        const amplify = { on: 'dealer', type: 'physical_amplify' };
        const units = duel(SPEAR, [
            { ...amplify, by: 'dealer', flat: 0.1, duration: 10 },
            { ...amplify, flat: 0.15 },
        ]);
        const share = () => {
            const { damage, helped } = attacks(units, { count: 500 });
            return helped.player2 / damage;
        };
        expect(share()).toBeCloseTo(0.05 / 1.15, 4);
        units.dealer.removeExpiredBuffs(10);
        expect(share()).toBeCloseTo(0.15 / 1.15, 4);
    });

    test('of two teammates casting the same aura, the stronger gets only what it adds', () => {
        const amplify = { on: 'dealer', type: 'physical_amplify' };
        const share = (first, second) => {
            const buffs = [
                { ...amplify, flat: first },
                { ...amplify, by: 'second', flat: second },
            ];
            const { damage, helped } = attacks(duel(SPEAR, buffs), { count: 500 });
            return [helped.player2 ?? 0, helped.player3 ?? 0].map((credit) => credit / damage);
        };
        const [weaker, stronger] = share(0.1, 0.2);
        expect(weaker).toBe(0);
        expect(stronger).toBeCloseTo(0.1 / 1.2, 4);
        // Either could go and nothing would be lost
        expect(share(0.2, 0.2)).toEqual([0, 0]);
    });

    test('of three copies of a debuff, the strongest counts over the next, the dealer’s own included', () => {
        const taken = { on: 'ogre', type: 'damage_taken' };
        const { damage, helped } = attacks(
            duel(SPEAR, [
                { ...taken, by: 'dealer', flat: 0.05 },
                { ...taken, flat: 0.2 },
                { ...taken, by: 'second', flat: 0.3 },
            ]),
            { count: 500 }
        );
        expect(Object.keys(helped)).toEqual(['player3']);
        expect(helped.player3 / damage).toBeCloseTo(0.1 / 1.3, 4);
    });

    test("the dealer's own debuff and a monster's own buff move nothing", () => {
        const units = duel(SPEAR, [
            { on: 'ogre', by: 'dealer', type: 'damage_taken', flat: 0.3 },
            { on: 'ogre', by: 'ogre', type: 'armor', ratio: -0.3 },
            { on: 'dealer', by: 'ogre', type: 'critical_rate', flat: 0.3 },
        ]);
        expect(attacks(units, { count: 500 }).helped).toEqual({});
    });

    test('Amplify raises thorns under the patch only', () => {
        const buffs = [{ on: 'dealer', type: 'physical_amplify', flat: 0.3 }];
        const hit = { from: 'ogre', on: 'dealer', count: 2000 };
        expect(attacks(duel(BULWARK, buffs), hit).helped.player2).toBeGreaterThan(0);
        expect(attacks(duel(BULWARK, buffs, { rules: false }), hit).helped).toEqual({});
    });
});

test('the list of teammates’ buffs kept on a unit is always the one a fresh look would give', () => {
    let checked = 0;
    const fresh = (unit) => {
        const kept = unit.buffsFromOtherPlayers().map((entry) => [entry.buff, entry.kind, entry.owner, entry.sources]);
        unit._playerBuffs = null;
        const built = unit.buffsFromOtherPlayers().map((entry) => [entry.buff, entry.kind, entry.owner, entry.sources]);
        const byKey = (a, b) => a[0].uniqueHrid.localeCompare(b[0].uniqueHrid);
        kept.sort(byKey);
        built.sort(byKey);
        checked += built.length;
        return kept.length === built.length && kept.every((entry, i) => entry.every((part, k) => part === built[i][k]));
    };
    const original = DamageCredit.prototype.attack;
    let stale = 0;
    vi.spyOn(DamageCredit.prototype, 'attack').mockImplementation(function (source, target, ...rest) {
        if (!fresh(source) || !fresh(target)) stale++;
        return original.call(this, source, target, ...rest);
    });
    run({ party: [SPEAR, SPEAR, PIERCER, PIERCER, PARRIER], zone: DUNGEON, hours: 0.5 });
    run({ party: [BULWARK, CURSER, CURSER, FLAIL, HEALER], hours: 0.5 });
    expect(checked).toBeGreaterThan(1000);
    expect(stale).toBe(0);
});

test('damage over time is shared as the hit that started it, tick by tick', () => {
    const ticks = [];
    const original = CombatSimulator.prototype.processDamageOverTimeTickEvent;
    vi.spyOn(CombatSimulator.prototype, 'processDamageOverTimeTickEvent').mockImplementation(function (event) {
        const before = sum(this.damageCredit.moved[event.sourceRef.hrid] ?? {});
        const dealt = this.simResult.totalDamageDealt[event.sourceRef.hrid] ?? 0;
        original.call(this, event);
        if (!event.sourceRef.isPlayer) return;
        ticks.push({
            share: (event.helpers ?? []).reduce((total, { share }) => total + share, 0),
            damage: this.simResult.totalDamageDealt[event.sourceRef.hrid] - dealt,
            moved: sum(this.damageCredit.moved[event.sourceRef.hrid] ?? {}) - before,
        });
    });
    run({ party: [TRIDENT, SPEAR, dto('elements_trident', ['mystic_aura', 'firestorm'])], hours: 0.5 });
    expect(ticks.filter(({ share }) => share > 0).length).toBeGreaterThan(20);
    for (const { share, damage, moved } of ticks) expect(Math.abs(moved - share * damage)).toBeLessThan(0.01);
});

test('every effect an ability puts on teammates or enemies is credited or known not to be', () => {
    const credited = {
        allAllies: [
            ...['physical', 'water', 'nature', 'fire'].map((element) => element + '_amplify'),
            'critical_rate',
            'critical_damage',
            'attack_speed',
            'cast_speed',
        ],
        enemies: ['damage_taken', 'armor', 'water_resistance', 'nature_resistance', 'fire_resistance', 'evasion'],
    };
    const known = {
        allAllies: ['healing_amplify', 'evasion', 'armor', 'mp_regen'].concat(
            ['water', 'nature', 'fire'].map((element) => element + '_resistance')
        ),
        // These lower what a monster deals, or how often
        enemies: ['damage', 'accuracy', 'attack_speed'],
    };
    const strays = [];
    for (const ability of Object.values(GAME_DATA.abilityDetailMap)) {
        for (const { targetType, buffs } of ability.abilityEffects ?? []) {
            const side = targetType === 'allAllies' ? 'allAllies' : /enem/i.test(targetType) ? 'enemies' : null;
            for (const { typeHrid } of (side && buffs) || []) {
                const type = typeHrid.replace('/buff_types/', '');
                if (![...credited[side], ...known[side]].includes(type)) strays.push(`${ability.hrid} ${type}`);
            }
        }
    }
    expect(strays).toEqual([]);
});
