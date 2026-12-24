import { describe, test, expect } from 'vitest';
import {
    newAttributionState,
    noteActions,
    findCaster,
    findActors,
    attributeTick,
    foldEvents,
    isDamagingAction,
    foldEnemies,
    foldTeam,
    REFLECT_ACTION,
    UNATTRIBUTED_ACTION,
    seedMonsterAttacks,
    seedBattle,
} from './damage-attribution.js';

const monster = (cHP, dmgCounter = 0, critCounter = 0) => ({ cHP, dmgCounter, critCounter });
const tick = (mMap, pMap) => ({ mMap, pMap });

describe('findCaster', () => {
    test('is whoever’s mana went down', () => {
        // The payload never says who hit, and only the caster's mana falls
        const state = newAttributionState();
        findCaster({ 0: { cMP: 100 }, 1: { cMP: 100 } }, state);

        expect(findCaster({ 0: { cMP: 100 }, 1: { cMP: 70 } }, state)).toBe('1');
    });

    test('solo needs no mana at all', () => {
        // Otherwise an auto-attacking character never registers a hit
        const state = newAttributionState();
        expect(findCaster({ 0: { cMP: 100 } }, state)).toBe('0');
    });

    test('a party with nobody spending credits nobody rather than a guess', () => {
        const state = newAttributionState();
        findCaster({ 0: { cMP: 100 }, 1: { cMP: 100 } }, state);
        expect(findCaster({ 0: { cMP: 100 }, 1: { cMP: 100 } }, state)).toBeNull();
    });

    test('mana going up is not a cast', () => {
        const state = newAttributionState();
        findCaster({ 0: { cMP: 50 }, 1: { cMP: 50 } }, state);
        expect(findCaster({ 0: { cMP: 80 }, 1: { cMP: 80 } }, state)).toBeNull();
    });
});

describe('attributeTick', () => {
    function started(hp = 1000) {
        const state = newAttributionState();
        attributeTick(tick({ 0: monster(hp) }, { 0: { cMP: 100 } }), state);
        return state;
    }

    test('a rising damage counter with lost health is a hit', () => {
        const state = started();
        const events = attributeTick(tick({ 0: monster(600, 1) }, { 0: { cMP: 90 } }), state);

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '0', monsterIndex: '0', amount: 400, isMiss: false });
    });

    test('health falling with no counter rise is a bleed, counted as its own class', () => {
        // Real damage, and it used to vanish: the per-player tables disagreed
        // with the party total by exactly the damage-over-time volume. Filed
        // under `dot` rather than under whatever ability happened to be
        // mid-cast, and carrying no swing of its own
        const state = started();
        const events = attributeTick(tick({ 0: monster(900, 0) }, { 0: { cMP: 100 } }), state);

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '0', amount: 100, isDot: true, action: 'dot' });
    });

    test('a counter rise with no health lost is a miss', () => {
        // The one case a health diff can never express on its own
        const state = started();
        const [event] = attributeTick(tick({ 0: monster(1000, 1) }, { 0: { cMP: 90 } }), state);

        expect(event.isMiss).toBe(true);
        expect(event.amount).toBe(0);
    });

    test('a rising crit counter marks the hit', () => {
        const state = started();
        const [event] = attributeTick(tick({ 0: monster(500, 1, 1) }, { 0: { cMP: 90 } }), state);
        expect(event.isCrit).toBe(true);
    });

    test('a monster seen for the first time is not hit for its whole bar', () => {
        const state = newAttributionState();
        expect(attributeTick(tick({ 0: monster(1000, 5) }, { 0: { cMP: 100 } }), state)).toEqual([]);
    });

    test('the hit carries what the player was preparing', () => {
        const state = started();
        noteActions(state, { 0: { preparingAbilityHrid: '/abilities/smack' } });

        const [event] = attributeTick(tick({ 0: monster(500, 1) }, { 0: { cMP: 90 } }), state);
        expect(event.action).toBe('/abilities/smack');
    });

    test('an auto-attack is labelled as one', () => {
        const state = started();
        noteActions(state, { 0: { isPreparingAutoAttack: true } });

        expect(attributeTick(tick({ 0: monster(500, 1) }, { 0: { cMP: 90 } }), state)[0].action).toBe('auto');
    });

    test('several monsters hit in one tick each get an event', () => {
        const state = newAttributionState();
        attributeTick(tick({ 0: monster(100), 1: monster(100) }, { 0: { cMP: 100 } }), state);

        const events = attributeTick(tick({ 0: monster(90, 1), 1: monster(40, 1) }, { 0: { cMP: 90 } }), state);
        expect(events.map((event) => event.amount).sort((a, b) => a - b)).toEqual([10, 60]);
    });

    test('nothing at all is nothing, not a crash', () => {
        expect(attributeTick(null, newAttributionState())).toEqual([]);
    });
});

describe('foldEvents', () => {
    const hit = (over) => ({ playerIndex: '0', amount: 100, action: 'auto', isCrit: false, isMiss: false, ...over });

    test('sums damage, hits and crits per player', () => {
        const tally = foldEvents({}, [hit({}), hit({ isCrit: true }), hit({ playerIndex: '1', amount: 50 })]);

        expect(tally['0']).toMatchObject({ damage: 200, hits: 2, crits: 1 });
        expect(tally['1']).toMatchObject({ damage: 50, hits: 1 });
    });

    test('a miss is a swing that happened, so it counts even when filtered out', () => {
        // Dropping it would flatter the hit rate of whatever was cast
        const tally = foldEvents({}, [hit({ isMiss: true, action: 'idle' })]);
        expect(tally['0'].misses).toBe(1);
        expect(tally['0'].hits).toBe(0);
    });

    test('the non-damaging filter drops damage credited while idle', () => {
        const tally = foldEvents({}, [hit({ action: 'idle' })]);
        expect(tally['0'].damage).toBe(0);
    });

    test('and can be turned off', () => {
        const tally = foldEvents({}, [hit({ action: 'idle' })], { filterNonDamaging: false });
        expect(tally['0'].damage).toBe(100);
    });

    test('a heal is not damage of the other sign', () => {
        const tally = foldEvents({}, [hit({ isHeal: true, amount: 300 })]);
        expect(tally['0'].damage).toBe(0);
    });

    test('damage is broken down by what was cast', () => {
        const tally = foldEvents({}, [hit({ action: '/abilities/smack' }), hit({ action: 'auto', amount: 40 })]);

        expect(tally['0'].byAbility['/abilities/smack'].damage).toBe(100);
        expect(tally['0'].byAbility.auto.damage).toBe(40);
    });

    test('folding twice accumulates rather than replacing', () => {
        const tally = foldEvents({}, [hit({})]);
        foldEvents(tally, [hit({})]);
        expect(tally['0'].damage).toBe(200);
    });
});

describe('isDamagingAction', () => {
    test('idle is not an attack', () => {
        expect(isDamagingAction('idle')).toBe(false);
    });

    test('an auto-attack and a named ability are', () => {
        expect(isDamagingAction('auto')).toBe(true);
        expect(isDamagingAction('/abilities/smack')).toBe(true);
    });

    test('the caller can name more', () => {
        expect(isDamagingAction('/abilities/heal', new Set(['/abilities/heal']))).toBe(false);
    });
});

describe('foldEnemies', () => {
    const nameOf = (index) => ({ 0: 'Rat', 1: 'Wolf' })[index] || null;

    test('damage lands against the monster that took it', () => {
        const tally = foldEnemies(
            {},
            [
                { monsterIndex: '0', amount: 100, isCrit: false, isMiss: false },
                { monsterIndex: '1', amount: 40, isCrit: true, isMiss: false },
                { monsterIndex: '0', amount: 60, isCrit: false, isMiss: false },
            ],
            nameOf
        );

        expect(tally.Rat).toMatchObject({ damage: 160, hits: 2, crits: 0 });
        expect(tally.Wolf).toMatchObject({ damage: 40, hits: 1, crits: 1 });
    });

    test('a kill is counted and is not also a hit', () => {
        // A death is not a swing; counting it as one adds a phantom hit
        const tally = foldEnemies({}, [{ monsterIndex: '0', isKill: true }], nameOf);

        expect(tally.Rat).toMatchObject({ kills: 1, hits: 0, damage: 0 });
    });

    test('a bleed kill still counts, though no counter moved', () => {
        // The killing blow can land on a tick with no hit at all, and those are
        // the long fights — exactly the ones worth measuring
        const tally = foldEnemies({}, [{ monsterIndex: '1', isKill: true }], nameOf);

        expect(tally.Wolf.kills).toBe(1);
    });

    test('damage on a monster it cannot name is kept under its own row, with its kills', () => {
        // Dropped, the enemy rows would fall short of the team total they break down
        const events = [{ monsterIndex: '9', amount: 500, isMiss: false }];
        const tally = foldEnemies({}, events, nameOf);
        const players = foldEvents({}, [{ ...events[0], playerIndex: '0', action: 'auto' }], { nameOf });

        expect(tally['Unknown enemy']).toMatchObject({ damage: 500, hits: 1 });
        expect(players['0'].byEnemy['Unknown enemy']).toMatchObject({ damage: 500, hits: 1 });
    });

    test('misses count as swings against the monster', () => {
        const tally = foldEnemies({}, [{ monsterIndex: '0', amount: 0, isMiss: true }], nameOf);

        expect(tally.Rat).toMatchObject({ misses: 1, hits: 0, damage: 0 });
    });

    test('a kill on a monster it cannot name lands in the Unknown enemy bucket instead of being dropped', () => {
        // Unlike damage, a kill is never simply left out: the per-player kill
        // tally (damage-tracker.js's `kills`) has no name gate at all, so a
        // dropped kill here read as a missing kill rather than a missing name
        const tally = foldEnemies({}, [{ monsterIndex: '9', isKill: true }], nameOf);

        expect(tally['Unknown enemy']).toMatchObject({ kills: 1, damage: 0, hits: 0 });
        expect(tally.Rat).toBeUndefined();
    });

    test('kills on several unnamed monsters accumulate in the one Unknown enemy bucket', () => {
        const tally = foldEnemies(
            {},
            [
                { monsterIndex: '9', isKill: true },
                { monsterIndex: '10', isKill: true },
                { monsterIndex: '0', isKill: true },
            ],
            nameOf
        );

        expect(tally['Unknown enemy'].kills).toBe(2);
        expect(tally.Rat.kills).toBe(1);
        // Every kill landed somewhere: the per-monster total (named + unknown)
        // sums to the number of kill events, exactly as the per-player total
        // (a player's kills, or damage-tracker.js's `unownedKills`) does
        const totalKills = Object.values(tally).reduce((sum, enemy) => sum + enemy.kills, 0);
        expect(totalKills).toBe(3);
    });
});

describe('kills in a tick', () => {
    test('a monster reaching zero emits a kill', () => {
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 100, dmgCounter: 0 } }, pMap: { 0: { cMP: 50 } } }, state);
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 1 } }, pMap: { 0: { cMP: 40 } } }, state);

        expect(events.filter((event) => event.isKill)).toHaveLength(1);
    });

    test('a monster already dead is not killed twice', () => {
        // It stays in the payload at zero health until the battle turns over
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 1 } }, pMap: { 0: { cMP: 50 } } }, state);
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 1 } }, pMap: { 0: { cMP: 50 } } }, state);

        expect(events.filter((event) => event.isKill)).toHaveLength(0);
    });

    test('names the player who owned the killing tick', () => {
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 100, dmgCounter: 0 } }, pMap: { 3: { cMP: 50 } } }, state);
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 1 } }, pMap: { 3: { cMP: 40 } } }, state);

        expect(events.find((event) => event.isKill)).toMatchObject({ monsterIndex: '0', killerIndex: '3' });
    });

    test('a bleed kill goes to the tick’s owner too', () => {
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 100, dmgCounter: 4 } }, pMap: { 1: { cMP: 50 } } }, state);
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 4 } }, pMap: { 1: { cMP: 50 } } }, state);

        expect(events.find((event) => event.isKill).killerIndex).toBe('1');
    });

    test('a kill on a shared tick is nobody’s, not a fraction', () => {
        const crowd = Object.fromEntries([...Array(6)].map((_, index) => [index, { cHP: 100, cMP: 50 }]));
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 100, dmgCounter: 0 } }, pMap: crowd }, state, { soloFallback: false });
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 1 } }, pMap: crowd }, state, {
            soloFallback: false,
        });

        expect(events.filter((event) => !event.isKill)).toHaveLength(6);
        expect(events.find((event) => event.isKill).killerIndex).toBeNull();
    });

    test('a kill on a tick nobody is present in is nobody’s', () => {
        const state = newAttributionState();
        attributeTick({ mMap: { 0: { cHP: 100, dmgCounter: 0 } }, pMap: {} }, state, { soloFallback: false });
        const events = attributeTick({ mMap: { 0: { cHP: 0, dmgCounter: 0 } }, pMap: {} }, state, {
            soloFallback: false,
        });

        expect(events).toEqual([{ monsterIndex: '0', isKill: true, killerIndex: null }]);
    });

    test('a kill event does not reach the player tally', () => {
        const tally = foldEvents({}, [{ playerIndex: '0', monsterIndex: '0', isKill: true }]);
        expect(tally['0']).toBeUndefined();
    });
});

describe('foldEvents, split by enemy', () => {
    const nameOf = (index) => ({ 0: 'Rat', 1: 'Wolf' })[index] || null;

    test('a player carries what they did to each monster', () => {
        const tally = foldEvents(
            {},
            [
                { playerIndex: '0', monsterIndex: '0', amount: 100, action: 'auto', isMiss: false },
                { playerIndex: '0', monsterIndex: '1', amount: 40, action: 'auto', isMiss: false },
            ],
            { nameOf }
        );

        expect(tally['0'].byEnemy.Rat).toMatchObject({ damage: 100, hits: 1 });
        expect(tally['0'].byEnemy.Wolf).toMatchObject({ damage: 40, hits: 1 });
    });

    test('two players fighting different monsters are not merged', () => {
        // One kiting while another burns the boss is two fights; a party-wide
        // enemy total averages them into neither
        const tally = foldEvents(
            {},
            [
                { playerIndex: '0', monsterIndex: '0', amount: 100, action: 'auto', isMiss: false },
                { playerIndex: '1', monsterIndex: '1', amount: 900, action: 'auto', isMiss: false },
            ],
            { nameOf }
        );

        expect(tally['0'].byEnemy.Wolf).toBeUndefined();
        expect(tally['1'].byEnemy.Rat).toBeUndefined();
    });

    test('the split names the ability used against each monster', () => {
        const tally = foldEvents(
            {},
            [{ playerIndex: '0', monsterIndex: '0', amount: 100, action: '/abilities/cleave', isMiss: false }],
            { nameOf }
        );

        expect(tally['0'].byEnemy.Rat.byAbility['/abilities/cleave'].damage).toBe(100);
    });

    test('without a name resolver the player tally is unchanged', () => {
        // The split is extra; a caller that cannot name monsters still gets its
        // players, abilities and totals
        const tally = foldEvents({}, [
            { playerIndex: '0', monsterIndex: '0', amount: 100, action: 'auto', isMiss: false },
        ]);

        expect(tally['0'].damage).toBe(100);
        expect(tally['0'].byEnemy).toEqual({});
    });
});

describe('the acting ability, tick by tick', () => {
    /**
     * A tick where the player casts (mana falls) and one monster takes a hit.
     * @param {number} mana - The player's mana after this tick
     * @param {number} health - The monster's health after this tick
     * @param {number} counter - Its damage counter after this tick
     * @param {Object} preparing - What the player is preparing, in tick spelling
     * @returns {Object}
     */
    const tick = (mana, health, counter, preparing = {}) => ({
        pMap: { 0: { cMP: mana, ...preparing } },
        mMap: { 0: { cHP: health, dmgCounter: counter } },
    });

    test('a tick payload names the ability under its own spelling', () => {
        // `new_battle` writes preparingAbilityHrid; a tick abbreviates it to
        // abilityHrid. Reading only the long one leaves the label frozen at
        // whatever was being prepared when the fight began.
        const state = newAttributionState();
        noteActions(state, { 0: { abilityHrid: '/abilities/cleave' } });

        expect(state.actions['0']).toBe('/abilities/cleave');
    });

    test('an auto-attack is recognised under its own spelling too', () => {
        const state = newAttributionState();
        noteActions(state, { 0: { isAutoAtk: true } });

        expect(state.actions['0']).toBe('auto');
    });

    test('an entry naming neither an ability nor an auto-attack keeps the action already known', () => {
        // The tick omits `isAutoAtk` rather than sending false. Reading the
        // absence as idle dropped real, counter-confirmed hits through the
        // non-damaging filter: 12 of them, 4,671 damage, on the five-player run
        const state = newAttributionState();
        noteActions(state, { 0: { isAutoAtk: true }, 1: { abilityHrid: '/abilities/entangle' } });
        noteActions(state, { 0: { cHP: 100, atkCounter: 4 }, 1: { cHP: 90, atkCounter: 9 } });

        expect(state.actions).toMatchObject({ 0: 'auto', 1: '/abilities/entangle' });
    });

    test('an explicit false with no ability, or no history at all, is still idle', () => {
        const state = newAttributionState();
        noteActions(state, { 0: { isAutoAtk: true } });
        noteActions(state, { 0: { isAutoAtk: false }, 1: { cHP: 100 } });

        expect(state.actions).toMatchObject({ 0: 'idle', 1: 'idle' });
    });

    test('a hit is credited to what was prepared before it, not after', () => {
        // The ability that lands on this tick was cast before the payload
        // arrived; by now the player has started the next one. Reading the
        // label from this tick would credit every hit to its successor.
        const state = newAttributionState();

        noteActions(state, { 0: { abilityHrid: '/abilities/first' } });
        attributeTick(tick(100, 1000, 0), state);

        // The hit lands while the player has moved on to the second ability
        const events = attributeTick(tick(90, 800, 1, { abilityHrid: '/abilities/second' }), state);

        expect(events[0].action).toBe('/abilities/first');
    });

    test('the label changes as the fight goes on', () => {
        // Frozen at the first ability, one ability takes the whole fight —
        // which is the shape of the bug this catches
        const state = newAttributionState();

        noteActions(state, { 0: { abilityHrid: '/abilities/first' } });
        attributeTick(tick(100, 1000, 0), state);

        const first = attributeTick(tick(90, 800, 1), state);
        noteActions(state, { 0: { abilityHrid: '/abilities/second' } });
        const second = attributeTick(tick(80, 600, 2), state);

        expect(first[0].action).toBe('/abilities/first');
        expect(second[0].action).toBe('/abilities/second');
    });
});

describe('a swing landing while a non-damaging ability is prepared', () => {
    const ABILITIES = {
        '/abilities/toughness': {
            abilityEffects: [
                {
                    effectType: '/ability_effect_types/buff',
                    targetType: 'self',
                    buffs: [{ typeHrid: '/buff_types/armor' }],
                },
            ],
        },
        '/abilities/smack': {
            abilityEffects: [
                {
                    effectType: '/ability_effect_types/damage',
                    targetType: 'enemy',
                    combatStyleHrid: '/combat_styles/smash',
                    damageType: '/damage_types/physical',
                },
            ],
        },
    };

    /** A started fight whose one player is preparing `ability` */
    const preparing = (ability) => {
        const state = newAttributionState();
        attributeTick(tick({ 0: monster(1000, 0) }, { 0: { cMP: 100 } }), state);
        noteActions(state, { 0: { abilityHrid: ability } });
        return state;
    };

    test('a hit is the auto-attack, not the buff', () => {
        // KikiMeter's field report: Toughness and Invincible showing damage
        const state = preparing('/abilities/toughness');
        const [event] = attributeTick(tick({ 0: monster(800, 1) }, { 0: { cMP: 100 } }), state, {
            abilityDetailMap: ABILITIES,
        });

        expect(event).toMatchObject({ amount: 200, isDot: false, action: 'auto' });
    });

    test('so is a miss', () => {
        const state = preparing('/abilities/toughness');
        const [event] = attributeTick(tick({ 0: monster(1000, 1) }, { 0: { cMP: 100 } }), state, {
            abilityDetailMap: ABILITIES,
        });

        expect(event).toMatchObject({ isMiss: true, action: 'auto' });
    });

    test('a damaging ability keeps its label', () => {
        const state = preparing('/abilities/smack');
        const [event] = attributeTick(tick({ 0: monster(800, 1) }, { 0: { cMP: 90 } }), state, {
            abilityDetailMap: ABILITIES,
        });

        expect(event.action).toBe('/abilities/smack');
    });

    test('an ability the game data does not know is not guessed at', () => {
        const state = preparing('/abilities/something_new');
        const [event] = attributeTick(tick({ 0: monster(800, 1) }, { 0: { cMP: 100 } }), state, {
            abilityDetailMap: ABILITIES,
        });

        expect(event.action).toBe('/abilities/something_new');
    });

    test('without game data the label is what it always was', () => {
        const state = preparing('/abilities/toughness');
        const [event] = attributeTick(tick({ 0: monster(800, 1) }, { 0: { cMP: 100 } }), state);

        expect(event.action).toBe('/abilities/toughness');
    });

    test('a bleed tick keeps its own label', () => {
        const state = preparing('/abilities/toughness');
        const [event] = attributeTick(tick({ 0: monster(900, 0) }, { 0: { cMP: 100 } }), state, {
            abilityDetailMap: ABILITIES,
        });

        expect(event).toMatchObject({ isDot: true, action: 'dot' });
    });
});

describe('the presence rung, and the party-of-one rung below it', () => {
    test('a spectated tick credits the only unit in it — that is whose action it is', () => {
        // From the guild trial capture: the boss lost 1,405 health on a tick
        // whose only `pMap` entry was being hit at the time. This used to be
        // refused as "the delta showed one person, not one person acting" —
        // and the party recording proved that reading wrong: the server groups
        // each tick by actor, the boss's own hit counter rose in the same
        // breath, and health a boss loses while striking somebody is that
        // somebody's reflect
        const state = newAttributionState();
        const tick = (hp, dmg) => ({
            pMap: { 1: { cHP: 2612, mHP: 2612, cMP: 2180 } },
            mMap: { 0: { cHP: hp, dmgCounter: dmg } },
        });

        attributeTick(tick(454_807, 301), state, { soloFallback: false });
        noteActions(state, tick(454_807, 301).pMap);
        const events = attributeTick(tick(453_402, 302), state, { soloFallback: false });

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '1', amount: 1_405 });
    });

    test('a lone player with nothing changed about them owns the tick too', () => {
        // Their DoT ticking is why the server put them in the delta at all
        const state = newAttributionState();
        const before = { pMap: { 2: { cHP: 900, cMP: 400 } }, mMap: { 0: { cHP: 5_000, dmgCounter: 7 } } };
        attributeTick(before, state, { soloFallback: false });
        noteActions(state, before.pMap);

        const events = attributeTick(
            { pMap: { 2: { cHP: 900, cMP: 400 } }, mMap: { 0: { cHP: 4_800, dmgCounter: 8 } } },
            state,
            { soloFallback: false }
        );

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '2', amount: 200 });
    });

    test('two mana drops on one tick separate nobody', () => {
        // Synchronized builds cast on the same tick; "whoever iterated last"
        // is key order, not attribution — the tick falls through
        const state = newAttributionState();
        findCaster({ 0: { cMP: 100 }, 1: { cMP: 100 } }, state);

        expect(findCaster({ 0: { cMP: 80 }, 1: { cMP: 70 } }, state)).toBeNull();
    });

    test('this client’s own solo fight still credits its one character', () => {
        const state = newAttributionState();
        const tick = (hp, dmg) => ({ pMap: { 0: { cHP: 100, cMP: 50 } }, mMap: { 0: { cHP: hp, dmgCounter: dmg } } });

        attributeTick(tick(1000, 0), state);
        noteActions(state, tick(1000, 0).pMap);
        const events = attributeTick(tick(900, 1), state);

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '0', amount: 100 });
    });
});

describe('damage over time and reflect', () => {
    const bleedState = () => {
        const state = newAttributionState();
        attributeTick(tick({ 0: monster(1000, 3) }, { 0: { cMP: 100 } }), state);
        return state;
    };

    test('un-countered health loss is credited, apart from the hit counts', () => {
        const state = bleedState();
        const tally = foldEvents({}, attributeTick(tick({ 0: monster(880, 3) }, { 0: { cMP: 100 } }), state));

        expect(tally['0'].damage).toBe(120);
        expect(tally['0'].dotDamage).toBe(120);
        // A bleed is not a swing: nothing here is a hit, a crit or a miss
        expect(tally['0'].hits).toBe(0);
        expect(tally['0'].crits).toBe(0);
        expect(tally['0'].misses).toBe(0);
        // Counted on its own, so the swing/tick MIX is recoverable — the damage
        // subtotal alone cannot say how many ticks made it up
        expect(tally['0'].dotTicks).toBe(1);
    });

    test('a hit on the same run still counts as a hit and only as a hit', () => {
        const state = bleedState();
        const events = [
            ...attributeTick(tick({ 0: monster(880, 3) }, { 0: { cMP: 100 } }), state),
            ...attributeTick(tick({ 0: monster(600, 4) }, { 0: { cMP: 90 } }), state),
        ];
        const tally = foldEvents({}, events, { filterNonDamaging: false });

        expect(tally['0'].hits).toBe(1);
        expect(tally['0'].damage).toBe(400);
        expect(tally['0'].dotDamage).toBe(120);
        expect(tally['0'].dotTicks).toBe(1);
    });

    test('health rising with no counter is not damage', () => {
        const state = bleedState();
        expect(attributeTick(tick({ 0: monster(1000, 3) }, { 0: { cMP: 100 } }), state)).toEqual([]);
    });

    test('the per-enemy tally carries it too, without a swing', () => {
        const state = bleedState();
        const events = attributeTick(tick({ 0: monster(880, 3) }, { 0: { cMP: 100 } }), state);
        const enemies = foldEnemies({}, events, () => 'Trial Badger');

        expect(enemies['Trial Badger'].damage).toBe(120);
        expect(enemies['Trial Badger'].dotDamage).toBe(120);
        expect(enemies['Trial Badger'].hits).toBe(0);
    });
});

describe('a collision too big to adjudicate', () => {
    /** n players, all present, none of them separable by counter or mana */
    const crowd = (count) => Object.fromEntries([...Array(count)].map((_, index) => [index, { cHP: 100, cMP: 50 }]));

    const seeded = (count) => {
        const state = newAttributionState();
        state.lastSwing = '0';
        attributeTick({ pMap: crowd(count), mMap: { 0: monster(10_000, 1) } }, state);
        return state;
    };

    test('a small one in this client’s own fight still falls to the last swinger', () => {
        const state = seeded(3);
        const { actors, shared } = findActors(crowd(3), state);

        expect(shared).toBe(false);
        expect(actors).toEqual(['0']);
    });

    test('a small one on a spectated trial is split among those present', () => {
        // Deliberately reversed for the trial path. The last lone riser in a
        // 57-slot wave is usually not in the tick: 261 of 268 small unresolved
        // damage ticks on a real trial went to an absent `lastSwing`
        const state = seeded(3);
        state.lastSwing = '41';
        const { actors, shared } = findActors(crowd(3), state, { soloFallback: false });

        expect(shared).toBe(true);
        expect(actors).toEqual(['0', '1', '2']);
    });

    test('and the split conserves the tick’s damage', () => {
        const state = seeded(2);
        state.lastSwing = '41';
        const events = attributeTick({ pMap: crowd(2), mMap: { 0: monster(9_400, 2) } }, state, {
            soloFallback: false,
        });

        expect(events.map((event) => event.playerIndex)).toEqual(['0', '1']);
        expect(events.reduce((sum, event) => sum + event.amount, 0)).toBeCloseTo(600, 9);
        expect(events.every((event) => event.weight === 0.5)).toBe(true);
    });

    test('a spectated tick with nobody present credits nobody', () => {
        const state = seeded(3);
        state.lastSwing = '41';
        const events = attributeTick({ pMap: {}, mMap: { 0: monster(9_000, 2) } }, state, { soloFallback: false });

        expect(events.filter((event) => event.playerIndex !== undefined)).toEqual([]);
    });

    test('the last swinger can still be asked for explicitly', () => {
        const state = seeded(3);
        expect(findActors(crowd(3), state, { soloFallback: false, lastSwingFallback: true })).toEqual({
            actors: ['0'],
            shared: false,
        });
    });

    test('a big one is split equally between everybody present', () => {
        const state = seeded(20);
        const { actors, shared } = findActors(crowd(20), state, { soloFallback: false });

        expect(shared).toBe(true);
        expect(actors).toHaveLength(20);
    });

    test('the split sums to exactly the tick’s damage', () => {
        const state = seeded(7);
        const events = attributeTick({ pMap: crowd(7), mMap: { 0: monster(9_300, 2) } }, state, {
            soloFallback: false,
        });

        expect(events).toHaveLength(7);
        expect(events.reduce((sum, event) => sum + event.amount, 0)).toBeCloseTo(700, 9);

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        const total = Object.values(tally).reduce((sum, row) => sum + row.damage, 0);
        expect(total).toBeCloseTo(700, 9);
        // Seven fractional swings are one swing, so a hit count still means what it says
        const hits = Object.values(tally).reduce((sum, row) => sum + row.hits, 0);
        expect(hits).toBeCloseTo(1, 9);
    });

    test('a shared tick answers no single caster', () => {
        const state = seeded(20);
        expect(findCaster(crowd(20), state, { soloFallback: false })).toBeNull();
    });

    test('a lone counter rise in a crowd is split, not credited', () => {
        // Deliberately reversed, like the mana rung above it, and for a reason
        // outside this module: the server used to stream `atkCounter` for the
        // viewer's own unit alone, so a lone rise meant "the one player we can
        // see acted". It now streams counters for every present player, so a
        // lone rise in a full snapshot means one of a whole roster ticked over
        // first. On a 150,642-tick trial, crediting the riser moved 1,332 ticks
        // and 100,379 damage onto one name. The tick falls to the equal split.
        const state = newAttributionState();
        const before = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 7 } };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 8 } };

        const { actors, shared } = findActors(swinging, state, { soloFallback: false });
        expect(shared).toBe(true);
        expect(actors).toHaveLength(20);
    });

    test('a counter still names one person in a small collision', () => {
        // The rung's original and still-valid purpose: with a couple of units
        // in play a lone counter rise really is the swinger, and the gate must
        // not touch that case
        const state = newAttributionState();
        const before = { ...crowd(3), 2: { cHP: 100, cMP: 50, atkCounter: 7 } };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = { ...crowd(3), 2: { cHP: 100, cMP: 50, atkCounter: 8 } };

        expect(findActors(swinging, state, { soloFallback: false })).toEqual({ actors: ['2'], shared: false });
    });

    test('the counter gate moves with the threshold the caller passes', () => {
        // The bound is the equal split's own, not a second number
        const state = newAttributionState();
        const before = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 7 } };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 8 } };

        expect(findActors(swinging, state, { soloFallback: false, collisionThreshold: 50 })).toEqual({
            actors: ['5'],
            shared: false,
        });
    });

    test('a lone player in a tick is still theirs, counter or not', () => {
        // The presence rung sits below the gated one and reads this tick's own
        // payload, so a solo tick is unaffected by the crowd rule
        const state = newAttributionState();
        attributeTick({ pMap: { 4: { cHP: 100, cMP: 50, atkCounter: 2 } }, mMap: { 0: monster(10_000, 1) } }, state);

        expect(findActors({ 4: { cHP: 100, cMP: 50, atkCounter: 3 } }, state, { soloFallback: false })).toEqual({
            actors: ['4'],
            shared: false,
        });
    });

    test('two counters rising in a crowd are split, as they always were', () => {
        const state = newAttributionState();
        const before = {
            ...crowd(20),
            5: { cHP: 100, cMP: 50, atkCounter: 7 },
            9: { cHP: 100, cMP: 50, atkCounter: 4 },
        };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = {
            ...crowd(20),
            5: { cHP: 100, cMP: 50, atkCounter: 8 },
            9: { cHP: 100, cMP: 50, atkCounter: 5 },
        };

        const { actors, shared } = findActors(swinging, state, { soloFallback: false });
        expect(shared).toBe(true);
        expect(actors).toHaveLength(20);
    });

    test('the gated split still sums to exactly the tick’s damage', () => {
        // Conservation across the path the gate now routes a lone riser down
        const state = newAttributionState();
        const before = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 7 } };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = { ...crowd(20), 5: { cHP: 100, cMP: 50, atkCounter: 8 } };

        const events = attributeTick({ pMap: swinging, mMap: { 0: monster(9_100, 2) } }, state, {
            soloFallback: false,
        });

        expect(events).toHaveLength(20);
        expect(events.reduce((sum, event) => sum + event.amount, 0)).toBeCloseTo(900, 9);

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        const total = Object.values(tally).reduce((sum, row) => sum + row.damage, 0);
        expect(total).toBeCloseTo(900, 9);
    });

    test('and the ungated small-collision path conserves it too', () => {
        const state = newAttributionState();
        const before = { ...crowd(3), 2: { cHP: 100, cMP: 50, atkCounter: 7 } };
        attributeTick({ pMap: before, mMap: { 0: monster(10_000, 1) } }, state);
        const swinging = { ...crowd(3), 2: { cHP: 100, cMP: 50, atkCounter: 8 } };

        const events = attributeTick({ pMap: swinging, mMap: { 0: monster(9_100, 2) } }, state, {
            soloFallback: false,
        });

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '2', amount: 900 });
    });

    test('a lone mana drop still names one person in a party small enough to adjudicate', () => {
        const state = seeded(3);
        const casting = { ...crowd(3), 2: { cHP: 100, cMP: 10 } };

        expect(findActors(casting, state, { soloFallback: false })).toEqual({ actors: ['2'], shared: false });
    });

    test('a lone mana drop in a crowd is coincidence, not attribution', () => {
        // Deliberately reversed from what this file used to assert. In a
        // twenty-player trial most of the roster auto-attacks and never spends
        // mana, so the single member whose mana moved is the only one who
        // *could* leave a trace — not the only one who acted. KikiMeter's field
        // hardening capped the rung at the same threshold after measuring the
        // bias it produces. The tick falls through to the equal split instead.
        const state = seeded(20);
        const casting = { ...crowd(20), 5: { cHP: 100, cMP: 10 } };

        const { actors, shared } = findActors(casting, state, { soloFallback: false });
        expect(shared).toBe(true);
        expect(actors).toHaveLength(20);
    });

    test('the gate moves with the threshold the caller passes', () => {
        const state = seeded(20);
        const casting = { ...crowd(20), 5: { cHP: 100, cMP: 10 } };

        expect(findActors(casting, state, { soloFallback: false, collisionThreshold: 50 })).toEqual({
            actors: ['5'],
            shared: false,
        });
    });
});

describe('damage nobody could be credited with', () => {
    const party = (count) => Object.fromEntries([...Array(count)].map((_, index) => [index, { cHP: 100, cMP: 50 }]));

    /** A trial-path state whose one monster starts at `hp` */
    const spectated = (hp = 10_000) => {
        const state = newAttributionState();
        attributeTick({ pMap: party(3), mMap: { 0: monster(hp, 1) } }, state, { soloFallback: false });
        return state;
    };

    test('is dropped unless the caller asks for it', () => {
        const state = spectated();
        expect(attributeTick({ pMap: {}, mMap: { 0: monster(9_000, 1) } }, state, { soloFallback: false })).toEqual([]);
    });

    test('is its own event when asked for, bleed or hit', () => {
        const state = spectated();
        const options = { soloFallback: false, unattributed: true };
        const [bleed] = attributeTick({ pMap: {}, mMap: { 0: monster(9_000, 1) } }, state, options);
        const [hit] = attributeTick({ pMap: {}, mMap: { 0: monster(8_500, 2, 1) } }, state, options);

        expect(bleed).toMatchObject({
            playerIndex: null,
            amount: 1_000,
            isUnattributed: true,
            isDot: true,
            weight: 1,
            action: UNATTRIBUTED_ACTION,
        });
        expect(hit).toMatchObject({ amount: 500, isUnattributed: true, isDot: false, isCrit: true });
    });

    test('a miss or a heal nobody owns is not emitted', () => {
        const state = spectated();
        const options = { soloFallback: false, unattributed: true };

        expect(attributeTick({ pMap: {}, mMap: { 0: monster(10_000, 2) } }, state, options)).toEqual([]);
        expect(attributeTick({ pMap: {}, mMap: { 0: monster(10_400, 3) } }, state, options)).toEqual([]);
    });

    test('a personal small collision with no swinger yet is unattributed too', () => {
        const state = newAttributionState();
        attributeTick({ pMap: party(2), mMap: { 0: monster(1_000, 0) } }, state);
        const events = attributeTick({ pMap: party(2), mMap: { 0: monster(700, 1) } }, state, { unattributed: true });

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: null, amount: 300, isUnattributed: true });
    });

    test('never reaches a player row, and the enemy still took it', () => {
        const state = spectated();
        const events = attributeTick({ pMap: {}, mMap: { 0: monster(9_000, 1) } }, state, {
            soloFallback: false,
            unattributed: true,
        });

        expect(foldEvents({}, events, { filterNonDamaging: false })).toEqual({});
        const enemies = foldEnemies({}, events, () => 'Trial Badger');
        expect(enemies['Trial Badger']).toMatchObject({ damage: 1_000, unattributedDamage: 1_000, hits: 0 });
    });

    test('the team total is every point of health lost, with the unattributed share named', () => {
        const state = spectated();
        const options = { soloFallback: false, unattributed: true };
        const team = {};
        const players = {};
        const ticks = [
            // Owned by the one player present
            { pMap: { 1: { cHP: 100, cMP: 50 } }, mMap: { 0: monster(9_600, 2) } },
            // Split between two
            { pMap: party(2), mMap: { 0: monster(9_000, 3) } },
            // Nobody present
            { pMap: {}, mMap: { 0: monster(8_750, 3) } },
            // A miss, which moves nothing
            { pMap: { 2: { cHP: 100, cMP: 50 } }, mMap: { 0: monster(8_750, 4) } },
        ];
        for (const payload of ticks) {
            const events = attributeTick(payload, state, options);
            foldTeam(team, events);
            foldEvents(players, events, { filterNonDamaging: false });
        }

        expect(team).toEqual({ damage: 1_250, attributed: 1_000, unattributed: 250, unattributedEvents: 1 });
        const rows = Object.values(players).reduce((sum, row) => sum + row.damage, 0);
        expect(rows).toBeCloseTo(team.attributed, 9);
    });
});

describe('reflect', () => {
    const SHELL = '/abilities/spike_shell';
    /** A player entry: health, attack counter */
    const unit = (cHP, atkCounter = 0) => ({ cHP, cMP: 50, atkCounter });
    const crowd = (count, hp = 100) => Object.fromEntries([...Array(count)].map((_, index) => [index, unit(hp)]));

    test('a tank struck while their shell is up owns their thorns, labelled by the ability', () => {
        // A thorns tick moves the monster's hit counter: without buff state it
        // is filed as a swing under whatever the tank was preparing
        const state = newAttributionState();
        noteActions(state, { 2: { isAutoAtk: true } });
        attributeTick({ pMap: { 2: unit(900, 5) }, mMap: { 0: monster(10_000, 1) } }, state);

        const events = attributeTick({ pMap: { 2: unit(850, 5) }, mMap: { 0: monster(9_880, 2) } }, state, {
            reflecting: (index) => (index === '2' ? SHELL : null),
        });

        expect(events).toEqual([
            expect.objectContaining({ playerIndex: '2', amount: 120, isReflect: true, isDot: false, action: SHELL }),
        ]);
        const tally = foldEvents({}, events);
        expect(tally['2']).toMatchObject({ damage: 120, hits: 0, crits: 0, misses: 0, dotDamage: 0 });
        expect(tally['2'].byAbility[SHELL].damage).toBe(120);
        expect(foldEnemies({}, events, () => 'Rat').Rat).toMatchObject({ damage: 120, hits: 0 });
    });

    test('without buff state the same tick is the swing it always was', () => {
        const state = newAttributionState();
        noteActions(state, { 2: { isAutoAtk: true } });
        attributeTick({ pMap: { 2: unit(900, 5) }, mMap: { 0: monster(10_000, 1) } }, state);

        const [event] = attributeTick({ pMap: { 2: unit(850, 5) }, mMap: { 0: monster(9_880, 2) } }, state);
        expect(event).toMatchObject({ action: 'auto', isDot: false });
        expect(event.isReflect).toBeUndefined();
    });

    test('a tank who swung on the tick, or was not hurt, is swinging', () => {
        const reflecting = new Set(['2']);
        const swinging = newAttributionState();
        noteActions(swinging, { 2: { isAutoAtk: true } });
        attributeTick({ pMap: { 2: unit(900, 5) }, mMap: { 0: monster(10_000, 1) } }, swinging);
        const [swing] = attributeTick({ pMap: { 2: unit(850, 6) }, mMap: { 0: monster(9_880, 2) } }, swinging, {
            reflecting,
        });

        const unhurt = newAttributionState();
        noteActions(unhurt, { 2: { isAutoAtk: true } });
        attributeTick({ pMap: { 2: unit(900, 5) }, mMap: { 0: monster(10_000, 1) } }, unhurt);
        const [hit] = attributeTick({ pMap: { 2: unit(900, 5) }, mMap: { 0: monster(9_880, 2) } }, unhurt, {
            reflecting,
        });

        expect(swing.action).toBe('auto');
        expect(hit.action).toBe('auto');
    });

    test('a bleed tick stays a bleed', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 2: unit(900) }, mMap: { 0: monster(10_000, 1) } }, state);
        const [event] = attributeTick({ pMap: { 2: unit(850) }, mMap: { 0: monster(9_880, 1) } }, state, {
            reflecting: { 2: SHELL },
        });

        expect(event).toMatchObject({ isDot: true, action: 'dot' });
    });

    test('a set names no ability, so the generic label is used', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 2: unit(900) }, mMap: { 0: monster(10_000, 1) } }, state);
        const [event] = attributeTick({ pMap: { 2: unit(850) }, mMap: { 0: monster(9_880, 2) } }, state, {
            reflecting: new Set([2]),
        });

        expect(event.action).toBe(REFLECT_ACTION);
    });

    describe('on a spectated trial', () => {
        const trial = (reflecting) => ({ soloFallback: false, reflecting });

        test('one struck reflector owns a crowd tick outright', () => {
            const state = newAttributionState();
            attributeTick({ pMap: crowd(20), mMap: { 0: monster(10_000, 1) } }, state, trial());

            const struck = { ...crowd(20), 7: unit(60) };
            const events = attributeTick(
                { pMap: struck, mMap: { 0: monster(9_500, 2) } },
                state,
                trial(new Map([[7, SHELL]]))
            );

            expect(events).toEqual([
                expect.objectContaining({ playerIndex: '7', amount: 500, action: SHELL, weight: 1 }),
            ]);
        });

        test('two struck reflectors separate nobody', () => {
            const state = newAttributionState();
            attributeTick({ pMap: crowd(20), mMap: { 0: monster(10_000, 1) } }, state, trial());

            const struck = { ...crowd(20), 7: unit(60), 9: unit(70) };
            const { actors, shared } = findActors(struck, state, trial({ 7: SHELL, 9: SHELL }));
            expect(shared).toBe(true);
            expect(actors).toHaveLength(20);
        });

        test('a reflector who was not struck is not the source', () => {
            const state = newAttributionState();
            attributeTick({ pMap: crowd(20), mMap: { 0: monster(10_000, 1) } }, state, trial());

            const { shared } = findActors({ ...crowd(20), 4: unit(60) }, state, trial({ 7: SHELL }));
            expect(shared).toBe(true);
        });

        test('it settles a small collision too', () => {
            const state = newAttributionState();
            attributeTick({ pMap: crowd(2), mMap: { 0: monster(10_000, 1) } }, state, trial());

            expect(findActors({ 0: unit(100), 1: unit(40) }, state, trial({ 1: SHELL }))).toEqual({
                actors: ['1'],
                shared: false,
            });
        });

        test('and without buff state a struck tank in a crowd is split as before', () => {
            const state = newAttributionState();
            attributeTick({ pMap: crowd(20), mMap: { 0: monster(10_000, 1) } }, state, trial());

            const { shared } = findActors({ ...crowd(20), 7: unit(60) }, state, trial());
            expect(shared).toBe(true);
        });
    });
});

describe('an area attack, target by target', () => {
    // KikiMeter scores an AoE per target (3 of 4 hit is 75%) and does not count
    // a dead monster as a miss. Each monster here is classified on its own, a
    // miss being that target's counter rising with its health unchanged
    const four = (hp) =>
        Object.fromEntries([0, 1, 2, 3].map((index) => [index, monster(hp[index], index < 3 ? 1 : 0)]));

    test('three targets hit and one missed are three hits and one miss', () => {
        const state = newAttributionState();
        noteActions(state, { 0: { isAutoAtk: true } });
        attributeTick(tick(four([1000, 1000, 1000, 1000]), { 0: { cMP: 100 } }), state);
        const events = attributeTick(
            tick(
                { 0: monster(800, 2), 1: monster(700, 2), 2: monster(900, 2), 3: monster(1000, 1) },
                { 0: { cMP: 90 } }
            ),
            state
        );
        const tally = foldEvents({}, events);

        expect(tally['0']).toMatchObject({ hits: 3, misses: 1, damage: 600 });
        expect(tally['0'].hits / (tally['0'].hits + tally['0'].misses)).toBe(0.75);
    });

    test('a monster already dead is not a target, so not a miss', () => {
        const state = newAttributionState();
        noteActions(state, { 0: { isAutoAtk: true } });
        attributeTick(tick(four([1000, 1000, 1000, 0]), { 0: { cMP: 100 } }), state);
        // The corpse stays in the payload, counter unmoved, while the live three are struck
        const events = attributeTick(
            tick({ 0: monster(800, 2), 1: monster(700, 2), 2: monster(900, 2), 3: monster(0, 0) }, { 0: { cMP: 90 } }),
            state
        );

        expect(events.filter((event) => event.monsterIndex === '3')).toEqual([]);
        expect(foldEvents({}, events)['0']).toMatchObject({ hits: 3, misses: 0 });
    });
});

describe('a paid swing in a crowd tick', () => {
    // Tier 1 of a 53-player Trial Swarm (test server, 2026-08-29), trimmed to six
    // of the 53 players present. Slot 12 casts Mana Spring: its attack counter
    // rises 3 → 4, its mana falls, and all four monsters' damage counters rise
    // once. The mana it restores is why the whole roster is in the tick. Entries
    // are verbatim; the baseline is each unit's last state before the cast.
    const unit = (cHP, cMP, mMP, atkCounter, abilityHrid, int, dmgCounter) => ({
        cHP,
        mHP: 2202,
        cMP,
        mMP,
        isActive: true,
        leftCombat: false,
        atkCounter,
        abilityHrid,
        int,
        dmgCounter,
        critCounter: 0,
    });
    const bystanders = {
        0: unit(2202, 1982, 2202, 4, '/abilities/firestorm', 802183221, 1),
        1: unit(2202, 2428, 2638, 4, '/abilities/frost_surge', 821289128, 1),
        2: unit(2202, 2473, 2638, 3, '/abilities/frost_surge', 1055578309, 0),
        3: unit(2202, 2483, 2638, 3, '/abilities/entangle', 1583367463, 0),
        4: unit(2202, 2473, 2638, 3, '/abilities/mana_spring', 1053631974, 0),
    };
    const insect = (cHP, atkCounter, dmgCounter, critCounter, int, ability) => ({
        cHP,
        mHP: 336600,
        cMP: 220000,
        mMP: 220000,
        isActive: true,
        leftCombat: false,
        atkCounter,
        ...(ability ? { abilityHrid: ability } : { isAutoAtk: true }),
        int,
        dmgCounter,
        critCounter,
    });
    const baseline = {
        type: 'guild_battle_updated',
        battleId: 1,
        tier: 1,
        pMap: { ...bystanders, 12: unit(2202, 2503, 2638, 3, '/abilities/mana_spring', 801861601, 1) },
        mMap: {
            0: insect(299970, 2, 32, 29, 1063337956),
            1: insect(312440, 1, 17, 17, 1248266296),
            2: insect(319221, 1, 17, 17, 1202034211),
            3: insect(316465, 1, 17, 16, 1421800947, '/abilities/fireball'),
        },
    };
    const cast = {
        type: 'guild_battle_updated',
        battleId: 1,
        tier: 1,
        pMap: { ...bystanders, 12: unit(2202, 2438, 2638, 4, '/abilities/frost_surge', 801861601, 1) },
        mMap: {
            0: insect(296329, 2, 33, 29, 1063337956),
            1: insect(312440, 1, 18, 18, 1248266296),
            2: insect(314827, 1, 18, 17, 1202034211),
            3: insect(315742, 1, 18, 16, 1421800947, '/abilities/fireball'),
        },
    };

    const replay = () => {
        const state = newAttributionState();
        attributeTick(baseline, state, { soloFallback: false, unattributed: true });
        noteActions(state, baseline.pMap);
        return attributeTick(cast, state, { soloFallback: false, unattributed: true });
    };

    test('stays with the swinger however many players are present', () => {
        const events = replay().filter((event) => !event.isKill);

        expect(new Set(events.map((event) => event.playerIndex))).toEqual(new Set(['12']));
        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['12']).toMatchObject({ damage: 3641 + 4394 + 723, hits: 3, misses: 1 });
        expect(tally['12'].byAbility['/abilities/mana_spring'].damage).toBe(8758);
    });

    test('with two swingers in the crowd, the splats are shared between them and no bystander', () => {
        // Slot 2's attack counter rises on the same tick, and every player
        // carries its counter, as the stream does: which swing landed on which
        // monster is unknowable, so neither swinger may take it all by slot order
        const both = {
            ...cast,
            pMap: { ...cast.pMap, 2: unit(2202, 2400, 2638, 4, '/abilities/frost_surge', 1055578309, 0) },
        };
        const state = newAttributionState();
        attributeTick(baseline, state, { soloFallback: false, unattributed: true });
        noteActions(state, baseline.pMap);
        const events = attributeTick(both, state, { soloFallback: false, unattributed: true }).filter(
            (event) => !event.isKill
        );

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        for (const bystander of ['0', '1', '3', '4']) expect(tally[bystander]?.damage || 0).toBe(0);
        expect(tally['2'].damage).toBeCloseTo(tally['12'].damage, 6);
        expect(tally['2'].damage + tally['12'].damage).toBeCloseTo(8758, 6);
    });

    test('a counter up by two coalesced two attacks and takes two shares to one', () => {
        const both = {
            ...cast,
            pMap: { ...cast.pMap, 2: unit(2202, 2400, 2638, 5, '/abilities/frost_surge', 1055578309, 0) },
        };
        const state = newAttributionState();
        attributeTick(baseline, state, { soloFallback: false, unattributed: true });
        noteActions(state, baseline.pMap);
        const events = attributeTick(both, state, { soloFallback: false, unattributed: true }).filter(
            (event) => !event.isKill
        );

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['2'].damage).toBeCloseTo(2 * tally['12'].damage, 6);
        expect(tally['2'].damage + tally['12'].damage).toBeCloseTo(8758, 6);
    });

    // Slot 12 is a known single-target swinger (auto-attack), slot 2 casts an unknown ability that may be an
    // area swing; both counters rise once with the whole roster present
    const mixed = (baseMonsters, castMonsters, areaSwings = true) => {
        const state = newAttributionState();
        const swinger12 = (atkCounter) => {
            const { abilityHrid: _ability, ...rest } = unit(2202, 2503, 2638, atkCounter, null, 801861601, 1);
            return { ...rest, isAutoAtk: true };
        };
        const before = {
            ...baseline,
            pMap: {
                ...bystanders,
                2: unit(2202, 2473, 2638, 3, '/abilities/frost_surge', 1055578309, 0),
                12: swinger12(3),
            },
            mMap: baseMonsters,
        };
        const after = {
            ...cast,
            pMap: {
                ...bystanders,
                2: unit(2202, 2400, 2638, areaSwings ? 4 : 3, '/abilities/frost_surge', 1055578309, 0),
                12: swinger12(4),
            },
            mMap: castMonsters,
        };
        attributeTick(before, state, { soloFallback: false, unattributed: true });
        noteActions(state, before.pMap);
        return attributeTick(after, state, { soloFallback: false, unattributed: true });
    };

    test('a single-target swing spent on one monster takes no share of the next monster’s hit', () => {
        const events = mixed(
            { 0: insect(299970, 2, 32, 29, 1063337956), 1: insect(312440, 1, 17, 17, 1248266296) },
            { 0: insect(296329, 2, 34, 29, 1063337956), 1: insect(311000, 1, 18, 18, 1248266296) }
        ).filter((event) => !event.isKill && event.monsterIndex === '1');

        expect(events.length).toBeGreaterThan(0);
        expect(new Set(events.map((event) => event.playerIndex))).toEqual(new Set(['2']));
        expect(events.reduce((sum, event) => sum + event.amount * event.weight, 0)).toBeCloseTo(1440, 6);
    });

    test('a single-target swinger shared across three monsters is credited at most its one swing', () => {
        // The area swinger (slot 2) sits before the single-target one (slot 12) in the payload, and its per-monster
        // count resets on every monster; slot 12's one swing must be spent by what it is credited, not re-offered
        const events = mixed(
            {
                0: insect(299970, 2, 32, 29, 1063337956),
                1: insect(312440, 1, 17, 17, 1248266296),
                2: insect(319221, 1, 17, 17, 1202034211),
            },
            {
                0: insect(299170, 2, 33, 29, 1063337956),
                1: insect(311640, 1, 18, 18, 1248266296),
                2: insect(318421, 1, 18, 17, 1202034211),
            }
        ).filter((event) => !event.isKill && event.playerIndex === '12');

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['12'].hits).toBeLessThanOrEqual(1 + 1e-9);
        expect(tally['12'].damage).toBeLessThanOrEqual(800 + 1e-6);
    });

    test('a fractional single-target balance is not credited once per splat on a later monster', () => {
        // Monster 0 shares one splat evenly (slot 12 is left with half a swing), then monster 1 takes two splats
        // against the one area swing: the single-target swinger is credited no more than its one attack, and the
        // area swinger no more than one hit on that monster
        const events = mixed(
            { 0: insect(299970, 2, 32, 29, 1063337956), 1: insect(312440, 1, 17, 17, 1248266296) },
            { 0: insect(299170, 2, 33, 29, 1063337956), 1: insect(310440, 1, 19, 18, 1248266296) }
        ).filter((event) => !event.isKill);

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['12'].hits).toBeLessThanOrEqual(1 + 1e-9);
        // An area swing rings each monster it reaches, so its cap is one hit per monster, not one in all
        const onMonster1 = (player) =>
            events
                .filter((event) => event.monsterIndex === '1' && event.playerIndex === player)
                .reduce((sum, event) => sum + event.weight, 0);
        expect(onMonster1('12')).toBeCloseTo(0.5, 6);
        expect(onMonster1('2')).toBeCloseTo(1, 6);

        // The 1.5 splats of weight left 500 of monster 1's 2000 with no owner: it stays in the team total as
        // unattributed, adds no hit to anyone, and the team total is the health the monsters actually lost
        const team = foldTeam({}, events);
        expect(team.damage).toBeCloseTo(800 + 2000, 6);
        expect(team.unattributed).toBeCloseTo(500, 6);
        expect(events.filter((event) => event.isUnattributed && event.weight !== 1)).toEqual([]);
        expect(tally[null]).toBeUndefined();
    });

    test('capped shared splats emit only positive-weight swing events', () => {
        // A swing event of weight 0 folds as a whole hit, so a capped-out owner must not appear at all. Monster 1
        // takes three rises after slot 12 was left with half a swing on monster 0
        const events = mixed(
            { 0: insect(299970, 2, 32, 29, 1063337956), 1: insect(312440, 1, 17, 17, 1248266296) },
            { 0: insect(299170, 2, 33, 29, 1063337956), 1: insect(309440, 1, 20, 18, 1248266296) }
        ).filter((event) => !event.isKill);

        const swings = events.filter((event) => !event.isUnattributed && event.playerIndex !== null);
        expect(swings.filter((event) => !(event.weight > 0))).toEqual([]);
        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['12'].hits).toBeLessThanOrEqual(1 + 1e-9);
        const team = foldTeam({}, events);
        expect(team.damage).toBeCloseTo(800 + 3000, 6);
    });

    test('a paid killing splat from the only swinger in a crowd makes the kill theirs', () => {
        const events = mixed(
            { 0: insect(4000, 2, 32, 29, 1063337956), 3: insect(316465, 1, 17, 16, 1421800947) },
            { 0: insect(0, 2, 33, 29, 1063337956), 3: insect(316465, 1, 17, 16, 1421800947) },
            false
        );

        const kills = events.filter((event) => event.isKill);
        expect(kills).toEqual([{ monsterIndex: '0', isKill: true, killerIndex: '12' }]);
    });

    test('in a small tick two swingers that kill a monster leave the kill unowned', () => {
        // Two players, each counter up by one, two splats that kill: which landed last is unknowable
        const pair = (p2, p12) => ({ 2: p2, 12: p12 });
        const before = {
            ...baseline,
            pMap: pair(baseline.pMap[2], baseline.pMap[12]),
            mMap: { 0: insect(3000, 2, 32, 29, 1063337956) },
        };
        const after = {
            ...cast,
            pMap: pair(
                unit(2202, 2400, 2638, 4, '/abilities/frost_surge', 1055578309, 0),
                unit(2202, 2438, 2638, 4, '/abilities/frost_surge', 801861601, 1)
            ),
            mMap: { 0: insect(0, 2, 34, 29, 1063337956) },
        };
        const state = newAttributionState();
        attributeTick(before, state, { soloFallback: false, unattributed: true });
        noteActions(state, before.pMap);
        const kills = attributeTick(after, state, { soloFallback: false, unattributed: true }).filter(
            (event) => event.isKill
        );

        expect(kills).toHaveLength(1);
        expect(kills[0].killerIndex).toBeNull();
    });

    test('several splats on one monster keep the swing-count shares of the first', () => {
        // Counters up by 2 and 1, three equal splats on one monster: 2:1, not what the slot order leaves behind
        const both = {
            ...cast,
            pMap: {
                ...cast.pMap,
                2: unit(2202, 2400, 2638, 5, '/abilities/frost_surge', 1055578309, 0),
                12: unit(2202, 2438, 2638, 4, '/abilities/frost_surge', 801861601, 1),
            },
            mMap: { 0: insect(299970 - 3000, 2, 35, 29, 1063337956) },
        };
        const before = { ...baseline, mMap: { 0: baseline.mMap[0] } };
        const state = newAttributionState();
        attributeTick(before, state, { soloFallback: false, unattributed: true });
        noteActions(state, before.pMap);
        const events = attributeTick(both, state, { soloFallback: false, unattributed: true }).filter(
            (event) => !event.isKill
        );

        const tally = foldEvents({}, events, { filterNonDamaging: false });
        expect(tally['2'].damage).toBeCloseTo(2000, 6);
        expect(tally['12'].damage).toBeCloseTo(1000, 6);
        expect(tally['2'].hits).toBeCloseTo(2, 6);
        expect(tally['12'].hits).toBeCloseTo(1, 6);
    });

    test('leaves the tick’s total exactly what the monsters lost', () => {
        const team = foldTeam({}, replay());
        expect(team.damage).toBeCloseTo(8758, 6);
        expect(team.attributed).toBeCloseTo(8758, 6);
        expect(team.unattributed).toBe(0);
    });
});

describe('a monster respawning into a slot', () => {
    const unit = (cHP, mHP, dmgCounter) => ({ cHP, mHP, dmgCounter, critCounter: 0 });

    test('a changed maximum re-baselines the slot and registers nothing', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(200, 1000, 4) } }, state);

        // A different monster in the same slot: full bar, fresh counters
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(2000, 2000, 0) } }, state);

        expect(events).toEqual([]);
        expect(state.monstersHP['0']).toBe(2000);
        expect(state.monstersMaxHP['0']).toBe(2000);
    });

    test('a residual-health respawn registers nothing either', () => {
        // The dangerous shape: the slot still had health, so the diff would
        // have been counted as real damage rather than ignored as a heal
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(900, 1000, 4) } }, state);
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(400, 500, 9) } }, state);

        expect(events).toEqual([]);
    });

    test('a same-maximum replacement with a reset splat counter registers nothing', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(900, 1000, 4) } }, state);

        // The replacement was already hurt before the next sparse update arrived.
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(700, 1000, 0) } }, state);

        expect(events).toEqual([]);
        expect(state.monstersHP['0']).toBe(700);
        expect(state.dmgCounter['0']).toBe(0);

        const next = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(640, 1000, 1) } }, state);
        expect(next).toHaveLength(1);
        expect(next[0].amount).toBe(60);
    });

    test('an absent splat counter after a positive one still counts health loss', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(900, 1000, 4) } }, state);

        // A sparse older payload states health but no splat counter; absence is not a reset to zero.
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: { cHP: 700, mHP: 1000 } } }, state);

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ amount: 200, isDot: true, playerIndex: '0' });
    });

    test('a restored counter seeds a new baseline instead of replaying unseen splats', () => {
        const state = newAttributionState();
        const player = (atkCounter) => ({ cMP: 50, atkCounter, isAutoAtk: true });
        attributeTick({ pMap: { 0: player(10) }, mMap: { 0: { ...unit(900, 1000, 4), critCounter: 2 } } }, state);

        const missing = attributeTick({ pMap: { 0: player(10) }, mMap: { 0: { cHP: 700, mHP: 1000 } } }, state);
        const restored = attributeTick(
            { pMap: { 0: player(11) }, mMap: { 0: { ...unit(650, 1000, 5), critCounter: 2 } } },
            state
        );
        const next = attributeTick(
            { pMap: { 0: player(12) }, mMap: { 0: { ...unit(610, 1000, 6), critCounter: 3 } } },
            state
        );

        expect(missing).toMatchObject([{ amount: 200, isDot: true }]);
        expect(restored).toMatchObject([{ amount: 50, isDot: true, isCrit: false }]);
        expect(next).toMatchObject([{ amount: 40, isDot: false, isCrit: true }]);
    });

    test('the tick after the re-baseline counts normally', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(200, 1000, 4) } }, state);
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(2000, 2000, 0) } }, state);
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(1700, 2000, 1) } }, state);

        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ amount: 300, isDot: false });
    });

    test('the same maximum throughout is one monster and counts as one', () => {
        const state = newAttributionState();
        attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(1000, 1000, 0) } }, state);
        const events = attributeTick({ pMap: { 0: { cMP: 50 } }, mMap: { 0: unit(940, 1000, 1) } }, state);

        expect(events).toHaveLength(1);
        expect(events[0].amount).toBe(60);
    });
});

describe('health spent on an ability by its own caster', () => {
    const INSANITY = '/abilities/insanity';
    const abilityDetailMap = {
        '/abilities/insanity': {
            abilityEffects: [{ targetType: 'self', effectType: '/ability_effect_types/spend_hp', spendHpRatio: 0.3 }],
        },
    };
    /** A battle opened against one monster of 1,000 health casting Insanity */
    const opened = (monsterCasts = INSANITY) => {
        const state = newAttributionState();
        noteActions(state, { 0: { isPreparingAutoAttack: true, attackAttemptCounter: 1, damageSplatCounter: 0 } });
        state.playersHP = { 0: 500 };
        state.playersAtk = { 0: 1 };
        state.playersDmg = { 0: 0 };
        state.monstersHP = { 0: 1000 };
        state.dmgCounter = { 0: 0 };
        state.critCounter = { 0: 0 };
        seedMonsterAttacks(state, 0, { attackAttemptCounter: 1, preparingAbilityHrid: monsterCasts });
        return state;
    };
    const run = (state, mob, player) =>
        attributeTick({ mMap: { 0: mob }, pMap: player ? { 0: player } : {} }, state, { abilityDetailMap });
    const paid = { cHP: 700, atkCounter: 2, dmgCounter: 1, critCounter: 0, isAutoAtk: true };

    test('is no event at all', () => {
        const state = opened();
        expect(run(state, paid)).toEqual([]);
        expect(state.lastSelfPaid.monsters).toEqual({ 0: 300 });
    });

    test('a hit landing on the same tick keeps its own part', () => {
        const events = run(opened(), { ...paid, cHP: 600, dmgCounter: 2 }, { cHP: 500, atkCounter: 2, dmgCounter: 0 });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '0', amount: 100, isMiss: false });
        expect(events[0].isDot).toBeFalsy();
    });

    test('a bleed landing on the same tick keeps its own part', () => {
        const events = run(opened(), { ...paid, cHP: 650 }, { cHP: 500, atkCounter: 1, dmgCounter: 0 });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ amount: 50, isDot: true });
    });

    test('is taken off once per cast, of the health there was', () => {
        const state = opened();
        run(state, { ...paid, isAutoAtk: false, abilityHrid: INSANITY });
        expect(run(state, { ...paid, cHP: 490, atkCounter: 3, dmgCounter: 2 })).toEqual([]);
        // The next attack is an ordinary one: its health loss is a hit again
        const [event] = run(
            state,
            { ...paid, cHP: 400, atkCounter: 4, dmgCounter: 3 },
            { cHP: 500, atkCounter: 2, dmgCounter: 0 }
        );
        expect(event.amount).toBe(90);
    });

    test('another ability costs nothing, and so does Insanity while it is only being prepared', () => {
        const hit = { ...paid, cHP: 700 };
        const player = { cHP: 500, atkCounter: 2, dmgCounter: 0 };
        expect(run(opened('/abilities/smack'), hit, player)[0].amount).toBe(300);
        expect(run(opened(), { ...hit, atkCounter: 1 }, player)[0].amount).toBe(300);
    });

    test('a cast left over from the battle before charges nothing to the monster now in its slot', () => {
        const state = opened();
        state.monstersHP = {};
        state.dmgCounter = {};
        run(state, { ...paid, cHP: 900 });
        const [event] = run(
            state,
            { ...paid, cHP: 800, atkCounter: 3, dmgCounter: 2 },
            { cHP: 500, atkCounter: 2, dmgCounter: 0 }
        );
        expect(event.amount).toBe(100);
    });

    test('an interrupted cast costs nothing, so the smaller hit after it stays a hit', () => {
        const [event] = run(opened(), { ...paid, cHP: 880 }, { cHP: 500, atkCounter: 2, dmgCounter: 0 });
        expect(event).toMatchObject({ playerIndex: '0', amount: 120, isMiss: false });
    });

    test('a regeneration tick or a heal can hide part of a cost that was paid', () => {
        const state = opened();
        state.selfPaid.monsters.mana = { 0: 50 };
        expect(run(state, { ...paid, cHP: 720, cMP: 60 }).filter((event) => event.amount > 0)).toEqual([]);

        const healed = opened();
        seedMonsterAttacks(healed, 1, { attackAttemptCounter: 1, preparingAbilityHrid: '/abilities/heal' });
        healed.monstersHP[1] = 800;
        const events = attributeTick(
            {
                mMap: { 0: { ...paid, cHP: 720 }, 1: { cHP: 800, atkCounter: 2, dmgCounter: 0, critCounter: 0 } },
                pMap: {},
            },
            healed,
            {
                abilityDetailMap: {
                    ...abilityDetailMap,
                    '/abilities/heal': { abilityEffects: [{ effectType: '/ability_effect_types/heal' }] },
                },
            }
        );
        expect(events.filter((event) => event.amount > 0)).toEqual([]);
    });

    test('a parried attack on the same tick as the cast is a parry, not a bleed', () => {
        const state = opened();
        noteActions(state, { 0: { isPreparingAutoAttack: true, combatDetails: { combatStats: { parry: 0.1 } } } });
        const events = run(
            state,
            { ...paid, cHP: 600, atkCounter: 3, dmgCounter: 2 },
            { cHP: 500, atkCounter: 1, dmgCounter: 0 }
        );
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ playerIndex: '0', amount: 100 });
        expect(events[0].isDot).toBeFalsy();
    });

    test('a counter is marked and kept beside the row it is filed in', () => {
        const state = opened();
        noteActions(state, { 0: { isPreparingAutoAttack: true, combatDetails: { combatStats: { parry: 0.1 } } } });
        state.counterStats = { 0: { parry: true, echo: false, strikesBack: false } };
        const events = run(state, { cHP: 900, atkCounter: 3, dmgCounter: 1 }, { cHP: 500, atkCounter: 1 });
        const tally = foldEvents({}, events);

        expect(events[0]).toMatchObject({ counter: 'parry', amount: 100 });
        expect(tally[0].byAbility.auto.damage).toBe(100);
        expect(tally[0].counters.auto.parry).toEqual({ damage: 100, hits: 1, crits: 0, misses: 0 });
    });

    test('a blow that landed on a parrier who also strikes back is not marked a parry', () => {
        const state = opened();
        noteActions(state, { 0: { isPreparingAutoAttack: true } });
        state.counterStats = { 0: { parry: true, echo: false, strikesBack: true } };
        const events = run(
            state,
            { cHP: 900, atkCounter: 3, dmgCounter: 1 },
            { cHP: 400, atkCounter: 1, dmgCounter: 1 }
        );

        expect(events).toHaveLength(1);
        expect(events[0].counter).toBeUndefined();
    });

    // Inferred from the monsters' casts: no recording has a player casting one
    test('a player paying for their own cast was not struck, so no reflect answers', () => {
        const state = opened(null);
        state.selfPaid.players.casting = { 0: INSANITY };
        const events = attributeTick(
            {
                mMap: { 0: { cHP: 950, atkCounter: 2, dmgCounter: 1, critCounter: 0 } },
                pMap: { 0: { cHP: 350, atkCounter: 2, dmgCounter: 1 } },
            },
            state,
            { abilityDetailMap, reflecting: () => '/abilities/spike_shell' }
        );
        expect(state.lastSelfPaid.players).toEqual({ 0: 150 });
        expect(events.some((event) => event.isReflect)).toBe(false);
    });
});

describe('a second splat beside a cast by somebody with Echo', () => {
    /** One swing by player 0, who has Echo, and two splats of 500 on the monster, with `count` players in the tick */
    const cast = (count) => {
        const state = newAttributionState();
        const players = {};
        const pMap = {};
        for (let index = 0; index < count; index++) {
            players[index] = {
                preparingAbilityHrid: '/abilities/smack',
                attackAttemptCounter: 1,
                damageSplatCounter: 0,
                combatDetails: { combatStats: index === 0 ? { echo: 0.1 } : {} },
            };
            pMap[index] = { cHP: 100, atkCounter: index === 0 ? 2 : 1, dmgCounter: 0 };
            state.playersAtk[index] = 1;
        }
        noteActions(state, players);
        state.monstersHP = { 0: 5000 };
        state.dmgCounter = { 0: 0 };
        state.critCounter = { 0: 0 };
        seedMonsterAttacks(state, 0, { attackAttemptCounter: 1 });
        const mMap = { 0: { cHP: 4000, atkCounter: 1, dmgCounter: 2, critCounter: 0 } };
        const dealt = {};
        for (const event of attributeTick({ mMap, pMap }, state)) {
            dealt[event.playerIndex] = (dealt[event.playerIndex] || 0) + event.amount;
        }
        return dealt;
    };

    test('is theirs when nobody else is in the tick', () => {
        expect(cast(1)).toEqual({ 0: 1000 });
    });

    test('is the other player’s bleed in a tick of two', () => {
        expect(cast(2)).toEqual({ 0: 500, 1: 500 });
    });

    test('is a bleed split between everybody in a crowd', () => {
        const dealt = cast(20);
        expect(dealt[0]).toBeCloseTo(525);
        expect(dealt[19]).toBeCloseTo(25);
    });
});

describe('a reflect wearer in a tick with others', () => {
    const RETRIBUTION = '/abilities/retribution';
    /** Three players known, the last swing by player 9, who is not in the tick; the monster attacks and is answered */
    const answer = (pMap, wearers) => {
        const state = newAttributionState();
        state.lastSwing = '9';
        state.monstersHP = { 0: 5000 };
        state.dmgCounter = { 0: 0 };
        state.critCounter = { 0: 0 };
        for (const index of Object.keys(pMap)) {
            state.playersAtk[index] = 1;
            state.playersHP[index] = 1000;
            (state.playersDmg ||= {})[index] = 0;
        }
        seedMonsterAttacks(state, 0, { attackAttemptCounter: 1 });
        const mMap = { 0: { cHP: 4800, atkCounter: 2, dmgCounter: 1, critCounter: 0 } };
        return attributeTick({ mMap, pMap }, state, {
            reflecting: (index) => (wearers.includes(index) ? RETRIBUTION : null),
        }).map(({ playerIndex, amount, isReflect }) => ({ playerIndex, amount, isReflect }));
    };
    const player = (cHP, dmgCounter) => ({ cHP, atkCounter: 1, dmgCounter });

    test('keeps the reflect when the attack missed their health', () => {
        expect(answer({ 0: player(1000, 1), 1: player(1000, 0) }, ['0'])).toEqual([
            { playerIndex: '0', amount: 200, isReflect: true },
        ]);
    });

    test('two struck wearers share it', () => {
        expect(answer({ 0: player(900, 1), 1: player(900, 1), 2: player(1000, 0) }, ['0', '1'])).toEqual([
            { playerIndex: '0', amount: 100, isReflect: true },
            { playerIndex: '1', amount: 100, isReflect: true },
        ]);
    });

    test('a struck wearer comes before one who only bled', () => {
        expect(answer({ 0: player(1000, 1), 1: player(900, 0) }, ['0', '1'])).toEqual([
            { playerIndex: '0', amount: 200, isReflect: true },
        ]);
    });
});

describe('whose splat it is when a bystander is in the tick', () => {
    const MAIM = '/abilities/maim';
    const SMACK = '/abilities/smack';
    const damages = { effectType: '/ability_effect_types/damage', targetType: 'enemy' };
    const abilityDetailMap = {
        [MAIM]: { abilityEffects: [{ ...damages, damageOverTimeRatio: 1, damageOverTimeDuration: 9e9 }] },
        [SMACK]: { abilityEffects: [damages] },
    };
    const START = 1_000_000;

    /**
     * A party facing one monster.
     * @param {Array<Object>} members - `{casting, stats, kit}`; no stats or kit is a build never stated
     * @param {Object} [monsterStats] - The monster's combat stats
     * @returns {Function} `(now, {swings, present, struck, attacks, splats, lost}) => {slot: damage}`
     */
    const fight = (members, monsterStats = {}) => {
        const state = newAttributionState();
        const players = members.map(({ casting, stats, kit }) => ({
            preparingAbilityHrid: casting,
            isPreparingAutoAttack: !casting,
            attackAttemptCounter: 1,
            damageSplatCounter: 0,
            combatAbilities: kit?.map((abilityHrid) => ({ abilityHrid })),
            combatDetails: { combatStats: stats },
        }));
        noteActions(state, { ...players });
        const swung = members.map(() => 1);
        const rung = members.map(() => 0);
        swung.forEach((count, index) => (state.playersAtk[index] = count));
        const monster = { cHP: 100_000, atkCounter: 1, dmgCounter: 0, critCounter: 0 };
        state.monstersHP = { 0: monster.cHP };
        state.dmgCounter = { 0: 0 };
        state.critCounter = { 0: 0 };
        seedMonsterAttacks(state, 0, { attackAttemptCounter: 1, combatDetails: { combatStats: monsterStats } });
        return (now, { swings = [], present, struck = [], attacks = 0, splats, lost }) => {
            swings.forEach((index) => (swung[index] += 1));
            struck.forEach((index) => (rung[index] += 1));
            monster.cHP -= lost;
            monster.atkCounter += attacks;
            monster.dmgCounter += splats;
            const pMap = {};
            for (const index of present) pMap[index] = { cHP: 100, atkCounter: swung[index], dmgCounter: rung[index] };
            const dealt = {};
            for (const event of attributeTick({ mMap: { 0: { ...monster } }, pMap }, state, {
                abilityDetailMap,
                now,
            })) {
                const key = `${event.playerIndex}:${event.action.split('/').pop()}`;
                dealt[key] = (dealt[key] || 0) + event.amount;
            }
            return dealt;
        };
    };
    const echoer = { casting: SMACK, stats: { echo: 0.1 }, kit: [SMACK] };
    const maimer = { casting: MAIM, stats: {}, kit: [MAIM] };

    test.each([[maimer], [{ casting: MAIM }]])(
        'a bleed that is due beside an Echo caster stays the bleeder’s',
        (other) => {
            const tick = fight([echoer, other]);
            tick(START, { swings: [1], present: [1], splats: 1, lost: 300 });
            const both = { swings: [0], present: [0, 1], splats: 2, lost: 200 };
            expect(tick(START + 3000, both)).toEqual({ '0:smack': 100, '1:dot': 100 });
            // Not due for another two seconds, and over after the third tick
            expect(tick(START + 4000, both)).toEqual({ '0:smack': 200 });
            expect(tick(START + 12_000, both)).toEqual({ '0:smack': 200 });
        }
    );

    test('a cast that missed starts no bleed', () => {
        const tick = fight([echoer, maimer]);
        tick(START, { swings: [1], present: [1], splats: 1, lost: 0 });
        expect(tick(START + 3000, { swings: [0], present: [0, 1], splats: 2, lost: 200 })).toEqual({ '0:smack': 200 });
    });

    test('two bleeds due at once are shared by those who cast them', () => {
        const tick = fight([maimer, maimer, echoer]);
        tick(START, { swings: [0], present: [0], splats: 1, lost: 300 });
        tick(START + 100, { swings: [1], present: [1], splats: 1, lost: 300 });
        const dealt = tick(START + 3050, { present: [0, 1, 2], splats: 2, lost: 200 });
        expect(dealt).toEqual({ '0:dot': 100, '1:dot': 100 });
    });

    test('several who can parry share a counter nothing separates, an unknown build among them', () => {
        const swordsman = { stats: { parry: 0.08 }, kit: [] };
        const answered = { present: [0, 1, 2], attacks: 1, splats: 1, lost: 90 };
        expect(fight([swordsman, swordsman, maimer])(START, answered)).toEqual({ '0:auto': 45, '1:auto': 45 });
        expect(fight([swordsman, {}, maimer])(START, answered)).toEqual({ '0:auto': 45, '1:auto': 45 });
        expect(fight([{}, maimer, echoer])(START, answered)).toEqual({ '0:auto': 90 });
    });

    test('thorns that ring the parrier name them; without thorns the attack landed, and nobody is', () => {
        const swordsman = { casting: SMACK, stats: { parry: 0.08 }, kit: [SMACK] };
        const answered = { present: [0, 1], struck: [0], attacks: 1, splats: 1, lost: 90 };
        expect(fight([swordsman, swordsman], { physicalThorns: 0.1 })(START, answered)).toEqual({ '0:auto': 90 });
        expect(fight([swordsman, maimer])(START, answered)).toEqual({});
    });
});

describe('seedBattle', () => {
    test('takes the stated health and counters, and forgets the units of the battle before', () => {
        const state = newAttributionState();
        const wave = [
            { currentHitpoints: 900, maxHitpoints: 1000, damageSplatCounter: 4, criticalDamageSplatCounter: 1 },
            // A trimmed statement: the maximum alone, which is what a fresh monster has
            { combatDetails: { maxHitpoints: 500 } },
        ];
        seedBattle(state, { players: [{ currentHitpoints: 70 }, {}], monsters: wave });
        expect(state).toMatchObject({
            monstersHP: { 0: 900, 1: 500 },
            monstersMaxHP: { 0: 1000, 1: 500 },
            dmgCounter: { 0: 4, 1: 0 },
            critCounter: { 0: 1, 1: 0 },
            playersHP: { 0: 70 },
        });

        state.bleeds[1] = [{ playerIndex: '0', at: 0, ticks: 3 }];
        seedBattle(state, { players: [{}], monsters: [{ currentHitpoints: 30 }] });
        expect(state).toMatchObject({ monstersHP: { 0: 30 }, monstersMaxHP: {}, playersHP: {} });
        expect(Object.keys(state.monstersHP)).toEqual(['0']);
        expect(Object.values(state.bleeds).flat()).toEqual([]);

        // A tick that says nothing about its units clears nothing it should not: no message, no units
        seedBattle(state, undefined);
        expect(state.monstersHP).toEqual({});
    });
});
