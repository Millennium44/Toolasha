/**
 * When one run stops being the same run.
 *
 * The tally is keyed by battle slot, which is a position in *this* fight rather
 * than an identity. That is fine while the fight keeps the same shape and wrong
 * the moment it does not: leave a party of five and slot 0 stops being whoever
 * it was, while slots 1 to 4 stop being anybody at all.
 *
 * Both symptoms came from the same cause and both are here — four people who
 * had left still listed, and your own name on two rows at once.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const listeners = vi.hoisted(() => ({}));

/** Enough of the ability map for a class to be read off a cast */
const ABILITIES = vi.hoisted(() => ({
    '/abilities/entangle': {
        abilityEffects: [
            {
                effectType: '/ability_effect_types/damage',
                combatStyleHrid: '/combat_styles/magic',
                damageType: '/damage_types/nature',
            },
        ],
    },
    '/abilities/fireball': {
        abilityEffects: [
            {
                effectType: '/ability_effect_types/damage',
                combatStyleHrid: '/combat_styles/magic',
                damageType: '/damage_types/fire',
            },
        ],
    },
    '/abilities/heal': {
        abilityEffects: [{ effectType: '/ability_effect_types/heal', targetType: 'ally' }],
    },
    '/abilities/cleave': {
        abilityEffects: [
            {
                effectType: '/ability_effect_types/damage',
                combatStyleHrid: '/combat_styles/slash',
                damageType: '/damage_types/physical',
            },
        ],
    },
    '/abilities/spike_shell': {
        abilityEffects: [
            {
                targetType: 'self',
                effectType: '/ability_effect_types/buff',
                buffs: [{ uniqueHrid: '/buff_uniques/spike_shell', typeHrid: '/buff_types/thorns', duration: 30e9 }],
            },
        ],
    },
    '/abilities/toughness': {
        abilityEffects: [
            {
                targetType: 'self',
                effectType: '/ability_effect_types/buff',
                buffs: [{ uniqueHrid: '/buff_uniques/toughness', typeHrid: '/buff_types/armor', duration: 20e9 }],
            },
        ],
    },
}));

/** Enough of the item map for a weapon passive to be resolved to its family */
const ITEMS = vi.hoisted(() => ({
    '/items/test_blooming_trident': {
        equipmentDetail: {
            type: '/equipment_types/two_hand',
            combatStats: {
                combatStyleHrids: ['/combat_styles/magic'],
                damageType: '/damage_types/nature',
                bloom: 0.38,
            },
        },
    },
    '/items/test_crossbow': {
        equipmentDetail: {
            type: '/equipment_types/two_hand',
            combatStats: {
                combatStyleHrids: ['/combat_styles/ranged'],
                damageType: '/damage_types/physical',
                pierce: 0.3,
            },
        },
    },
}));

/** Who is logged in and what they wield; nobody by default */
const OWN = vi.hoisted(() => ({ name: null, equipment: null }));

/** name (lowercased) → `{weaponHrid, kit}`, as `profile-manager.js` would answer */
const SHARED_CLASS_EVIDENCE = vi.hoisted(() => ({}));

vi.mock('../../core/profile-manager.js', () => ({
    sharedClassEvidenceFor: (name) =>
        SHARED_CLASS_EVIDENCE[
            String(name || '')
                .trim()
                .toLowerCase()
        ] || null,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: ABILITIES, itemDetailMap: ITEMS }),
        getCurrentCharacterName: () => OWN.name,
        getEquipment: () => OWN.equipment,
    },
}));
const labFight = vi.hoisted(() => ({ on: true }));
vi.mock('./labyrinth-activity.js', () => ({ isLabyrinthFightActive: () => labFight.on }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] = handler),
        off: (type) => delete listeners[type],
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => null },
}));

const tracker = await import('./damage-tracker.js');
const { sessionKeyFor, battleBreakdown, manaSamples, damageBreakdown, runClasses } = tracker;

afterEach(() => {
    for (const key of Object.keys(SHARED_CLASS_EVIDENCE)) delete SHARED_CLASS_EVIDENCE[key];
});

const battle = (names, combatStartTime = '2026-08-03T01:00:00Z') => ({
    combatStartTime,
    players: names.map((name) => ({ name })),
});

describe('naming a run', () => {
    test('the same party in the same run is the same key', () => {
        expect(sessionKeyFor(battle(['Millennium44', 'Gold999']))).toBe(
            sessionKeyFor(battle(['Millennium44', 'Gold999']))
        );
    });

    test('somebody leaving is a different run', () => {
        // The screenshot case: a party of five, then alone, and the four who
        // left were still in the DPS table
        const party = sessionKeyFor(battle(['Millennium44', 'Gold999', 'Briggsy99', 'heymouse', 'Overdark']));
        const alone = sessionKeyFor(battle(['Millennium44']));

        expect(alone).not.toBe(party);
    });

    test('somebody joining is too', () => {
        expect(sessionKeyFor(battle(['Millennium44']))).not.toBe(sessionKeyFor(battle(['Millennium44', 'Gold999'])));
    });

    test('the same party starting a new run is a different run', () => {
        // Which is why the roster alone is not enough
        const first = sessionKeyFor(battle(['Millennium44'], '2026-08-03T01:00:00Z'));
        const second = sessionKeyFor(battle(['Millennium44'], '2026-08-03T04:00:00Z'));

        expect(second).not.toBe(first);
    });

    test('a message with nobody in it names nothing', () => {
        // Rather than a key that every other empty message would also match,
        // which would reset the run on every one of them
        expect(sessionKeyFor({ players: [] })).toBeNull();
        expect(sessionKeyFor(null)).toBeNull();
    });

    test('a party in a different order is a different key, and that is fine', () => {
        // Slots are what the tally is keyed by, so a reordered party genuinely
        // cannot keep its figures — resetting is the correct outcome, not a
        // limitation being worked around
        expect(sessionKeyFor(battle(['A', 'B']))).not.toBe(sessionKeyFor(battle(['B', 'A'])));
    });
});

/**
 * What the tracker carries about the fight on screen, driven tick by tick.
 *
 * The new figures — a monster's remaining health, its enrage clock, each
 * player's mana series — exist so the portrait meters can estimate honestly,
 * which means the cases worth testing are the ones where a stale or invented
 * value would be a lie: a health bar surviving a battle nothing announced, a
 * sheet with no enrage timer growing one.
 */
describe('the fight on screen', () => {
    /** A `new_battle` with one player and one fully described monster */
    const announce = (monster = {}) =>
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: 'You', isPreparingAutoAttack: true } },
            monsters: {
                0: {
                    name: 'Eye',
                    combatDetails: { maxHitpoints: 1000 },
                    currentHitpoints: 1000,
                    ...monster,
                },
            },
        });

    const tick = ({ battleId = 1, atk = 1, mana = 100, monsterHP, dmg = 0 } = {}) =>
        listeners.battle_updated({
            battleId,
            pMap: { 0: { atkCounter: atk, cMP: mana, isAutoAtk: true } },
            mMap: monsterHP === undefined ? {} : { 0: { cHP: monsterHP, dmgCounter: dmg, mHP: 1000 } },
        });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
    });

    test('a new run at another difficulty takes its own health bars, and a reset keeps them', () => {
        const at = (combatStartTime, maxHitpoints) =>
            listeners.new_battle({
                combatStartTime,
                players: { 0: { name: 'You', isPreparingAutoAttack: true } },
                monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints }, currentHitpoints: maxHitpoints } },
            });
        const bar = () => battleBreakdown().enemies['0'].maxHP;

        at('2026-08-03T01:00:00Z', 7600);
        // The same run: a weakened spawn does not lower the bar
        at('2026-08-03T01:00:00Z', 7000);
        expect(bar()).toBe(7600);

        at('2026-08-03T02:00:00Z', 1800);
        expect(bar()).toBe(1800);

        // Same fight still on screen after the panel's Reset
        tracker.resetDamageTracker();
        expect(bar()).toBe(1800);
    });

    test('health is seeded by the battle statement and kept current by ticks', () => {
        announce();

        // Known before anybody has touched it, from `new_battle` itself
        expect(battleBreakdown().enemies['0'].hp).toBe(1000);
        expect(battleBreakdown().enemies['0'].maxHP).toBe(1000);

        tick({ monsterHP: 1000 });
        vi.setSystemTime(Date.now() + 1000);
        tick({ atk: 2, monsterHP: 900, dmg: 1 });

        const enemy = battleBreakdown().enemies['0'];
        expect(enemy.hp).toBe(900);
        expect(enemy.damage).toBe(100);
        expect(enemy.dps).toBeCloseTo(100);
    });

    test('a monster stated without health has none, not a full bar', () => {
        // A weakened spawn is a real thing, and guessing "full" would
        // overstate every time-to-kill drawn from it
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: 'You' } },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 } } },
        });

        expect(battleBreakdown().enemies['0'].hp).toBeNull();
    });

    test('the enrage clock comes from the sheet, anchored at the spawn', () => {
        // Three minutes in nanoseconds, spawned at 01:00:00
        announce({ enrageTimerDuration: 180e9, spawnTime: '2026-08-03T01:00:00Z' });

        const enemy = battleBreakdown().enemies['0'];
        expect(enemy.enrageAt).toBe(Date.parse('2026-08-03T01:03:00Z'));
    });

    test('a sheet with no timer, or no spawn time, counts down to nothing', () => {
        announce({ enrageTimerDuration: 180e9 });
        expect(battleBreakdown().enemies['0'].enrageAt).toBeNull();
    });

    test('the seed survives the battle it announces and no other', () => {
        announce();
        tick({ battleId: 7 });
        // The first tick of the announced battle changes the id; wiping the
        // seed here would blank every bar until its monster reported
        expect(battleBreakdown().enemies['0'].hp).toBe(1000);

        // A second id change nothing announced is a battle this map knows
        // nothing about, and last battle's bars must not be worn by it
        tick({ battleId: 8 });
        expect(battleBreakdown().enemies['0']).toBeUndefined();
    });

    test('a battleId change clears "this fight" too, not just its counters', () => {
        // Same reconnect trigger as the seed test above: the id changes without
        // a `new_battle` announcing the new fight. This-fight totals are reset
        // in every other per-battle counter in that branch (state.dmgCounter,
        // battleHP, ...) but `battle` itself — the players/enemies tally behind
        // battleBreakdown(), the portrait "cur" DPS line, and wave-clear/TTK —
        // was not, so the finished fight's numbers used to blend into the new
        // one's.
        announce();
        tick({ battleId: 7, atk: 1, monsterHP: 1000, dmg: 0 });
        tick({ battleId: 7, atk: 2, monsterHP: 900, dmg: 1 });
        expect(battleBreakdown().enemies['0'].damage).toBeGreaterThan(0);

        // A second id change, nothing announced: a brand-new battle whose only
        // tick this fight does no damage
        tick({ battleId: 8, atk: 1, monsterHP: 1000, dmg: 0 });
        expect(battleBreakdown().enemies['0'].damage).toBe(0);
        expect(battleBreakdown().players['0']).toBeUndefined();
    });

    test('each player’s mana readings accumulate for the runway', () => {
        announce();
        tick({ mana: 300 });
        vi.setSystemTime(Date.now() + 6000);
        tick({ mana: 240 });
        vi.setSystemTime(Date.now() + 6000);
        tick({ mana: 180 });

        const samples = manaSamples()['0'];
        expect(samples).toHaveLength(3);
        expect(samples[0].mana).toBe(300);
        expect(samples[2].mana).toBe(180);
    });

    test('a reload mid-fight keeps what it tallied once the battle is named', () => {
        // Ticks first — the page came up mid-fight and nothing has named the run
        tick({ battleId: 1, atk: 1, monsterHP: 1000, dmg: 0 });
        tick({ battleId: 1, atk: 2, monsterHP: 900, dmg: 1 });
        expect(tracker.damageBreakdown().players[0]?.name).toBe('Player 1');
        expect(tracker.damageBreakdown().players[0]?.damage).toBe(100);

        // The battle statement for the same fight: the name fills in, the tally stays
        announce();
        const row = tracker.damageBreakdown().players[0];
        expect(row?.name).toBe('You');
        expect(row?.damage).toBe(100);

        // A later statement with a different roster is still a new run
        listeners.new_battle({
            combatStartTime: '2026-08-03T02:00:00Z',
            players: { 0: { name: 'SomebodyElse' } },
            monsters: { 0: { name: 'Eye' } },
        });
        expect(tracker.damageBreakdown().players).toEqual([]);
    });

    test('a reload whose slots outnumber the roster it is then given starts over', () => {
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } },
            mMap: { 0: { cHP: 1000, dmgCounter: 0, mHP: 1000 } },
        });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 }, 1: { atkCounter: 1 } },
            mMap: { 0: { cHP: 900, dmgCounter: 1, mHP: 1000 } },
        });
        expect(tracker.damageBreakdown().players.length).toBeGreaterThan(0);

        // Solo now — slot 1 is nobody, so the ticks before this were another party's
        announce();
        expect(tracker.damageBreakdown().players).toEqual([]);
    });

    test('a fight joined midway files what it cannot name under Unknown enemy, so the rows add up', () => {
        // Three in the party, two of the same monster, and no `new_battle` to name them
        const units = (atk, hp, counter) =>
            listeners.battle_updated({
                battleId: 7,
                pMap: {
                    0: { atkCounter: atk, isAutoAtk: true },
                    1: { atkCounter: 1, isAutoAtk: true },
                    2: { atkCounter: 1, isAutoAtk: true },
                },
                mMap: {
                    0: { cHP: hp, dmgCounter: counter, mHP: 1000 },
                    1: { cHP: 1000, dmgCounter: 0, mHP: 1000 },
                },
            });
        units(1, 1000, 0);
        units(2, 900, 1);
        units(3, 0, 2);

        const run = tracker.damageBreakdown();
        expect(run.team.damage).toBe(1000);
        expect(run.enemies).toEqual([expect.objectContaining({ name: 'Unknown enemy', damage: 1000, kills: 1 })]);
        expect(run.players[0].enemies).toEqual([
            expect.objectContaining({ name: 'Unknown enemy', damage: 1000, kills: 1 }),
        ]);
    });

    test('a new session forgets the mana series with everything else', () => {
        announce();
        tick({ mana: 300 });

        // A different roster is a different run, and its mana is not this one's
        listeners.new_battle({
            combatStartTime: '2026-08-03T02:00:00Z',
            players: { 0: { name: 'SomebodyElse' } },
            monsters: { 0: { name: 'Eye' } },
        });

        expect(manaSamples()['0']).toBeUndefined();
    });
});

describe('a labyrinth run held as one session', () => {
    beforeEach(() => {
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
    });

    const seed = (players, monsters, combatStartTime) => listeners.new_battle({ combatStartTime, players, monsters });

    const swing = (atk, hp, dmg, battleId = 1) =>
        listeners.battle_updated({
            battleId,
            pMap: { 0: { atkCounter: atk, isAutoAtk: true } },
            mMap: { 0: { cHP: hp, dmgCounter: dmg, mHP: 1000 } },
        });

    test('a new room does not reset the tally, even though its combatStartTime differs', () => {
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });

        seed({ 0: { name: 'You', isPreparingAutoAttack: true } }, { 0: { name: 'Eye', currentHitpoints: 1000 } }, 'r1');
        swing(1, 900, 1);

        // A different room, a different combatStartTime — outside a labyrinth
        // this is a new session and the first room's damage would be gone
        seed(
            { 0: { name: 'You', isPreparingAutoAttack: true } },
            { 0: { name: 'Wolf', currentHitpoints: 1000 } },
            'r2'
        );
        swing(2, 900, 1, 2);

        expect(damageBreakdown().players[0].damage).toBe(200);
    });

    test('isActive going false ends the run and the next room starts fresh', () => {
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });
        seed({ 0: { name: 'You', isPreparingAutoAttack: true } }, { 0: { name: 'Eye', currentHitpoints: 1000 } }, 'r1');
        swing(1, 900, 1);

        listeners.labyrinth_updated({ labyrinth: { isActive: false } });
        seed(
            { 0: { name: 'You', isPreparingAutoAttack: true } },
            { 0: { name: 'Wolf', currentHitpoints: 1000 } },
            'afterwards'
        );

        expect(damageBreakdown().players).toEqual([]);
    });

    test('a regular zone fought while the run stays open is its own session', () => {
        // The run is still `isActive` after the character walks out to fight Fly
        listeners.labyrinth_updated({ labyrinth: { isActive: true, startedAt: 'run1' } });
        seed({ 0: { name: 'You', isPreparingAutoAttack: true } }, { 0: { name: 'Eye', currentHitpoints: 1000 } }, 'r1');
        swing(1, 900, 1);

        labFight.on = false;
        try {
            seed(
                { 0: { name: 'You', isPreparingAutoAttack: true } },
                { 0: { name: 'Fly', currentHitpoints: 1000 } },
                'zone'
            );
            expect(damageBreakdown().players).toEqual([]);
        } finally {
            labFight.on = true;
        }
    });
});

describe('the class read off a run', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
    });

    const announce = () =>
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: 'Alice' }, 1: { name: 'Bob' } },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });

    const tick = (pMap) => listeners.battle_updated({ battleId: 1, pMap, mMap: {} });

    test('what each slot was seen preparing names its class', () => {
        announce();
        tick({ 0: { preparingAbilityHrid: '/abilities/fireball' }, 1: { preparingAbilityHrid: '/abilities/heal' } });
        tick({ 0: { preparingAbilityHrid: '/abilities/fireball' }, 1: { isAutoAtk: true } });

        const classes = runClasses();
        expect(classes['0']?.key).toBe('fireMage');
        expect(classes['1']?.key).toBe('healer');
    });

    test('the verdict rides the breakdown row, and is null before any cast', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: 'Alice' } },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });
        const swing = (atk, hp, dmg, ability) =>
            listeners.battle_updated({
                battleId: 1,
                pMap: {
                    0: { atkCounter: atk, ...(ability ? { preparingAbilityHrid: ability } : { isAutoAtk: true }) },
                },
                mMap: { 0: { cHP: hp, dmgCounter: dmg, mHP: 1000 } },
            });

        // Auto-attacks land, and say nothing about the build
        swing(1, 1000, 0);
        swing(2, 950, 1);
        expect(damageBreakdown().players.find((row) => row.name === 'Alice')?.classTag).toBeNull();

        swing(3, 900, 2, '/abilities/fireball');
        swing(4, 850, 3, '/abilities/fireball');

        const alice = damageBreakdown().players.find((row) => row.name === 'Alice');
        expect(alice?.classTag?.key).toBe('fireMage');
        expect(alice?.classTag?.short).toBe('FIRE');
    });

    test('an auto-attacker is read off the weapon on their sheet, before any cast', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: {
                    name: 'Alice',
                    combatAbilities: [],
                    combatDetails: {
                        combatStats: {
                            combatStyleHrids: ['/combat_styles/ranged'],
                            damageType: '/damage_types/physical',
                        },
                    },
                },
                1: {
                    name: 'Bob',
                    combatAbilities: [{ abilityHrid: '/abilities/heal' }],
                    combatDetails: {
                        combatStats: { combatStyleHrids: ['/combat_styles/magic'], damageType: '/damage_types/nature' },
                    },
                },
            },
            monsters: { 0: { name: 'Eye' } },
        });
        tick({ 0: { isAutoAtk: true }, 1: { isAutoAtk: true } });

        const classes = runClasses();
        expect(classes['0']?.key).toBe('ranged');
        expect(classes['1']?.key).toBe('healer');
    });

    test('the kit a new_battle states on the player names a healer before any cast', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: { name: 'Alice' },
                1: { name: 'Bob', combatAbilities: [{ abilityHrid: '/abilities/heal' }] },
            },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });
        tick({ 0: { isAutoAtk: true }, 1: { isAutoAtk: true } });

        expect(runClasses()['1']?.key).toBe('healer');
    });

    test('a fetched Battle Info sheet names the weapon, and its passive outranks the abilities', () => {
        announce();
        // Bob has only ever been seen swinging a melee ability — the reported
        // failure shape: the crossbow wielder read as Melee off their kit
        tick({ 1: { preparingAbilityHrid: '/abilities/cleave' } });
        expect(runClasses()['1']?.key).toBe('melee');

        // Opening his Battle Info fetches the real sheet, pierce and all
        listeners.battle_unit_fetched({
            unit: {
                character: { name: 'Bob' },
                combatDetails: {
                    combatStats: {
                        pierce: 0.3,
                        combatStyleHrids: ['/combat_styles/ranged'],
                        damageType: '/damage_types/physical',
                    },
                },
                combatAbilities: [{ abilityHrid: '/abilities/cleave' }],
            },
        });

        expect(runClasses()['1']?.key).toBe('ranged');
        // Alice's slot is untouched by Bob's sheet
        expect(runClasses()['0']).toBeUndefined();
    });

    test('a guild trial unit sheet sharing a slot name is ignored', () => {
        announce();
        tick({ 1: { preparingAbilityHrid: '/abilities/cleave' } });
        listeners.battle_unit_fetched({
            isGuildBattle: true,
            unit: {
                character: { name: 'Bob' },
                combatDetails: { combatStats: { pierce: 0.3, combatStyleHrids: ['/combat_styles/ranged'] } },
            },
        });
        expect(runClasses()['1']?.key).toBe('melee');
    });

    test('a fetched monster sheet matches no slot and changes nothing', () => {
        announce();
        tick({ 0: { preparingAbilityHrid: '/abilities/fireball' } });

        expect(() =>
            listeners.battle_unit_fetched({
                unit: { name: 'Eye', combatDetails: { combatStats: { pierce: 0.3 } } },
            })
        ).not.toThrow();
        expect(() => listeners.battle_unit_fetched(null)).not.toThrow();
        expect(runClasses()['0']?.key).toBe('fireMage');
    });

    test('threat is read against the party’s own baseline, not as a bare nonzero flag', () => {
        // Every sheet carries a baseline threat the moment it enters combat —
        // three ordinary members near 100-110 and one real tank at 400. Passing
        // no baseline at all (the bug) tags all four Tank off "nonzero"; the
        // fix's median baseline (107.5) only clears for the real outlier.
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: { name: 'Alice', combatAbilities: [], combatDetails: { combatStats: { threat: 100 } } },
                1: { name: 'Bob', combatAbilities: [], combatDetails: { combatStats: { threat: 105 } } },
                2: { name: 'Carol', combatAbilities: [], combatDetails: { combatStats: { threat: 110 } } },
                3: { name: 'Dave', combatAbilities: [], combatDetails: { combatStats: { threat: 400 } } },
            },
            monsters: { 0: { name: 'Eye' } },
        });

        const classes = runClasses();
        expect(classes['3']?.key).toBe('tank');
        expect(classes['0']).toBeUndefined();
        expect(classes['1']).toBeUndefined();
        expect(classes['2']).toBeUndefined();
    });

    test('a new run starts with no evidence', () => {
        announce();
        tick({ 0: { preparingAbilityHrid: '/abilities/fireball' }, 1: {} });
        expect(runClasses()['0']?.key).toBe('fireMage');

        listeners.new_battle({
            combatStartTime: '2026-08-03T02:00:00Z',
            players: { 0: { name: 'SomebodyElse' } },
            monsters: { 0: { name: 'Eye' } },
        });
        expect(runClasses()).toEqual({});
    });

    test('a slot with nothing live yet is read off a shared profile', () => {
        // Bob has neither cast anything nor had a sheet fetched this run — the
        // old behaviour left him blank. A profile_shared for him (opened, say,
        // from the guild roster) cached his weapon before this fight even
        // started, and that is enough for a verdict.
        SHARED_CLASS_EVIDENCE.bob = { weaponHrid: '/items/test_crossbow', kit: null };
        announce();
        tick({ 0: { preparingAbilityHrid: '/abilities/fireball' } });

        const classes = runClasses();
        expect(classes['0']?.key).toBe('fireMage');
        expect(classes['1']?.key).toBe('ranged');
        expect(classes['1']?.basis).toContain('passive');
    });

    test('anything seen live still wins over a shared profile', () => {
        // The cache says Bob wields a crossbow; what he is actually casting
        // this run says otherwise, and the live evidence must not be shadowed
        SHARED_CLASS_EVIDENCE.bob = { weaponHrid: '/items/test_crossbow', kit: null };
        announce();
        tick({ 1: { preparingAbilityHrid: '/abilities/heal' } });

        expect(runClasses()['1']?.key).toBe('healer');
    });

    test('a shared profile is matched by name, case- and whitespace-insensitively', () => {
        SHARED_CLASS_EVIDENCE.bob = { weaponHrid: '/items/test_crossbow', kit: null };
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: ' Bob ' } },
            monsters: { 0: { name: 'Eye' } },
        });

        expect(runClasses()['0']?.key).toBe('ranged');
    });

    test('a player with no shared evidence and nothing live gets no verdict, as before', () => {
        announce();
        expect(runClasses()).toEqual({});
    });
});

/**
 * The attribution engine's opt-in inputs, as the tracker feeds them: game data
 * for the buff-cast relabel, and a reflect source so a tank's thorns become the
 * reflect's own ability row instead of hits under whatever was being prepared.
 */
describe('the engine as the tracker wires it', () => {
    const SPIKE = '/abilities/spike_shell';
    const START = Date.parse('2026-08-03T01:00:00Z');

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(START);
        tracker.default.initialize();
        tracker.setFilterNonDamaging(false);
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
    });

    /** A tank (slot 0) and a damage dealer (slot 1) against one monster */
    const announce = (tank = {}) =>
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: { name: 'Tank', currentHitpoints: 1000, isPreparingAutoAttack: true, ...tank },
                1: { name: 'Dps', currentHitpoints: 1000, isPreparingAutoAttack: true },
            },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 5000 }, currentHitpoints: 5000 } },
        });

    const at = (ms) => vi.setSystemTime(START + ms);

    /**
     * The thorns shape: a monster attacks, the tank loses health and does not
     * swing, and the monster loses health with its hit counter rising
     */
    const thorns = (tankHP, monsterHP, dmg, pMap = {}) =>
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { cHP: tankHP, atkCounter: 5, ...pMap } },
            mMap: { 0: { cHP: monsterHP, dmgCounter: dmg, mHP: 5000, atkCounter: dmg } },
        });

    const abilityRow = (hrid) =>
        damageBreakdown()
            .players.find((row) => row.index === '0')
            ?.abilities.find((a) => a.action === hrid);

    test('a remembered Spike Shell cast turns thorns into its own row, with no hit', () => {
        announce();
        at(100);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { cHP: 1000, atkCounter: 5, abilityHrid: SPIKE } },
            mMap: {},
        });
        // It lands: the attack counter rises
        at(400);
        listeners.battle_updated({ battleId: 1, pMap: { 0: { cHP: 1000, atkCounter: 6, isAutoAtk: true } }, mMap: {} });
        at(5000);
        thorns(950, 4900, 1, { atkCounter: 6 });

        const row = abilityRow(SPIKE);
        expect(row?.damage).toBe(100);
        expect(row?.hits).toBe(0);
        expect(damageBreakdown().players.find((p) => p.index === '0').hits).toBe(0);
        expect(tracker.reflectDiagnostics().sources['0']).toBe('castWindow');
        expect(tracker.reflectDiagnostics().damage.castWindow).toBe(100);
    });

    test('past the window the same shape is a swing again', () => {
        announce();
        at(100);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { cHP: 1000, atkCounter: 5, abilityHrid: SPIKE } },
            mMap: {},
        });
        at(40_000);
        thorns(950, 4900, 1, { isAutoAtk: true });

        expect(abilityRow(SPIKE)).toBeUndefined();
        expect(damageBreakdown().players.find((p) => p.index === '0').hits).toBe(1);
    });

    test('a buff map stated by new_battle is read instead, and says so', () => {
        announce({
            combatBuffMap: {
                '/buff_uniques/spike_shell': {
                    uniqueHrid: '/buff_uniques/spike_shell',
                    duration: 30e9,
                    startTime: new Date(START).toISOString(),
                },
            },
        });
        at(5000);
        thorns(950, 4900, 1);

        expect(abilityRow(SPIKE)?.damage).toBe(100);
        expect(tracker.reflectDiagnostics().sources['0']).toBe('buffMap');
        expect(tracker.reflectDiagnostics().damage.buffMap).toBe(100);
        expect(tracker.reflectDiagnostics().buffMapSlots).toEqual(['0']);
    });

    test('player health is seeded from new_battle, so the first thorns of a wave count', () => {
        // Without the seed the tank's first reading is a baseline, not "hurt"
        announce({
            combatBuffMap: {
                '/buff_uniques/spike_shell': { uniqueHrid: '/buff_uniques/spike_shell', duration: 30e9 },
            },
        });
        at(1000);
        thorns(990, 4950, 1);
        expect(abilityRow(SPIKE)?.damage).toBe(50);
    });

    test('a hit landing while a buff is prepared is filed under auto attack', () => {
        announce({ isPreparingAutoAttack: false, preparingAbilityHrid: '/abilities/toughness' });
        at(1000);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 6 } },
            mMap: { 0: { cHP: 4800, dmgCounter: 1, mHP: 5000 } },
        });
        // One more tick so the swing counter has a baseline, then the hit
        at(1500);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 7 } },
            mMap: { 0: { cHP: 4600, dmgCounter: 2, mHP: 5000 } },
        });

        const actions = damageBreakdown()
            .players.find((p) => p.index === '0')
            .abilities.map((a) => a.action);
        expect(actions).toContain('auto');
        expect(actions).not.toContain('/abilities/toughness');
    });
});

describe('kills per player', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
    });

    const announce = (players) =>
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players,
            monsters: {
                0: { name: 'Eye', combatDetails: { maxHitpoints: 100 }, currentHitpoints: 100 },
                1: { name: 'Rat', combatDetails: { maxHitpoints: 100 }, currentHitpoints: 100 },
            },
        });

    test('the owner of the killing tick gets the kill, filed under the monster too', () => {
        announce({
            0: { name: 'Alice', isPreparingAutoAttack: true },
            1: { name: 'Bob', isPreparingAutoAttack: true },
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, mMap: {} });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 }, 1: { atkCounter: 1 } },
            mMap: { 0: { cHP: 0, dmgCounter: 1, mHP: 100 } },
        });

        const alice = damageBreakdown().players.find((row) => row.name === 'Alice');
        expect(alice.kills).toBe(1);
        expect(alice.enemies.find((row) => row.name === 'Eye').kills).toBe(1);
        expect(damageBreakdown().unownedKills).toBe(0);
        expect(damageBreakdown().enemies.find((row) => row.name === 'Eye').kills).toBe(1);
    });

    test('a kill on a tick split across a crowd is the monster’s and nobody’s', () => {
        const names = ['A', 'B', 'C', 'D'];
        announce(Object.fromEntries(names.map((name, index) => [index, { name, isPreparingAutoAttack: true }])));
        const everyone = Object.fromEntries(names.map((_, index) => [index, { cMP: 100 }]));
        listeners.battle_updated({ battleId: 1, pMap: everyone, mMap: {} });
        listeners.battle_updated({ battleId: 1, pMap: everyone, mMap: { 1: { cHP: 0, dmgCounter: 1, mHP: 100 } } });

        const breakdown = damageBreakdown();
        expect(breakdown.players.every((row) => row.kills === 0)).toBe(true);
        expect(breakdown.unownedKills).toBe(1);
        expect(breakdown.enemies.find((row) => row.name === 'Rat').kills).toBe(1);
    });

    test('a new run forgets them', () => {
        announce({ 0: { name: 'Alice', isPreparingAutoAttack: true } });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 1 } },
            mMap: { 0: { cHP: 0, dmgCounter: 1, mHP: 100 } },
        });
        expect(damageBreakdown().players[0].kills).toBe(1);

        tracker.resetDamageTracker();
        expect(damageBreakdown().players).toEqual([]);
        expect(damageBreakdown().unownedKills).toBe(0);
    });
});

describe('the team total', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
    });

    const rows = () => damageBreakdown().players.reduce((sum, row) => sum + row.damage, 0);

    test('health lost on a tick nobody can be credited with is in the team total and named', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: { name: 'Alice', isPreparingAutoAttack: true },
                1: { name: 'Bob', isPreparingAutoAttack: true },
            },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });
        // A tick naming no player in a party of two, before anybody has swung
        listeners.battle_updated({ battleId: 1, pMap: {}, mMap: { 0: { cHP: 950, mHP: 1000 } } });
        // Then Alice swings for 100
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1 } }, mMap: {} });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 } },
            mMap: { 0: { cHP: 850, dmgCounter: 1, mHP: 1000 } },
        });

        const { team, enemies } = damageBreakdown();
        expect(rows()).toBe(100);
        expect(team.unattributed).toBe(50);
        expect(team.damage).toBe(150);
        expect(team.damage).toBe(rows() + team.unattributed + team.filtered);
        // The monster really lost it, so its row carries it too
        expect(enemies.find((row) => row.name === 'Eye').damage).toBe(150);
    });

    test('a credited hit the non-damaging filter keeps off the rows is named as filtered', () => {
        // The filter is module state that outlives a cleanup, and other tests turn it off
        tracker.setFilterNonDamaging(true);
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: { 0: { name: 'Alice', isPreparingAutoAttack: false } },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1 } }, mMap: {} });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 } },
            mMap: { 0: { cHP: 800, dmgCounter: 1, mHP: 1000 } },
        });

        const { team } = damageBreakdown();
        expect(rows()).toBe(0);
        expect(team.filtered).toBe(200);
        expect(team.unattributed).toBe(0);
        expect(team.damage).toBe(rows() + team.unattributed + team.filtered);
    });
});

describe('healing done', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        vi.useRealTimers();
        OWN.name = null;
        OWN.equipment = null;
    });

    const EYE = { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } };

    test('a Bloom wearer’s sheet earns the proc on the lowest ally; a full-mana ally’s own rise is nobody’s', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: {
                    name: 'Trident',
                    currentHitpoints: 2000,
                    maxHitpoints: 2000,
                    currentManapoints: 500,
                    preparingAbilityHrid: '/abilities/entangle',
                    combatDetails: { magicMaxDamage: 1000, combatStats: { bloom: 0.38 } },
                },
                1: {
                    name: 'Noir',
                    currentHitpoints: 600,
                    maxHitpoints: 2000,
                    currentManapoints: 1000,
                    isPreparingAutoAttack: true,
                    combatDetails: { combatStats: {} },
                },
            },
            monsters: EYE,
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1, cHP: 2000, mHP: 2000, cMP: 500 } } });
        vi.setSystemTime(Date.now() + 1000);
        // Entangle cast; the ally lowest going in rises
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2, cHP: 2000, mHP: 2000, cMP: 450 }, 1: { cHP: 760, mHP: 2000, cMP: 1000 } },
        });
        vi.setSystemTime(Date.now() + 1000);
        // Noir alone, mana full: their own regeneration, which nothing taught
        listeners.battle_updated({ battleId: 1, pMap: { 1: { cHP: 802, mHP: 2000, cMP: 1000 } } });

        const { healing } = damageBreakdown();
        expect(healing.players).toHaveLength(1);
        expect(healing.players[0]).toMatchObject({ name: 'Trident', healing: 160 });
        expect(healing.players[0].abilities).toEqual([{ action: 'bloom:/abilities/entangle', healing: 160 }]);
        expect(healing.uncredited).toBe(42);
        expect(healing.total + healing.uncredited + healing.regen).toBe(202);
    });

    test('with no sheet stated, this character’s own equipped weapon still says Bloom is there', () => {
        OWN.name = 'Me';
        OWN.equipment = new Map([['/equipment_types/two_hand', { itemHrid: '/items/test_blooming_trident' }]]);
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: {
                    name: 'Me',
                    currentHitpoints: 2000,
                    maxHitpoints: 2000,
                    currentManapoints: 500,
                    preparingAbilityHrid: '/abilities/entangle',
                },
                1: { name: 'Ally', currentHitpoints: 600, maxHitpoints: 2000, currentManapoints: 1000 },
            },
            monsters: EYE,
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1, cHP: 2000, mHP: 2000, cMP: 500 } } });
        vi.setSystemTime(Date.now() + 1000);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2, cHP: 2000, mHP: 2000, cMP: 450 }, 1: { cHP: 900, mHP: 2000, cMP: 1000 } },
        });

        const { healing } = damageBreakdown();
        // No magicMaxDamage to bound it by, so the whole rise on the target is the proc's
        expect(healing.players[0]).toMatchObject({ name: 'Me', healing: 300 });
        expect(healing.players[0].abilities[0].action).toBe('bloom:/abilities/entangle');
        expect(healing.uncredited).toBe(0);
    });

    test('a heal lands on the healer’s row, a regeneration tick lands nowhere, and a healer with no damage is listed', () => {
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players: {
                0: {
                    name: 'Healer',
                    currentHitpoints: 1000,
                    currentManapoints: 500,
                    preparingAbilityHrid: '/abilities/heal',
                },
                1: { name: 'Tank', currentHitpoints: 400, currentManapoints: 500, isPreparingAutoAttack: true },
            },
            monsters: { 0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 } },
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1, cMP: 500, cHP: 1000 } }, mMap: {} });
        vi.setSystemTime(Date.now() + 1000);
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2, cMP: 400, cHP: 1000 }, 1: { cHP: 700, mHP: 2000, cMP: 500 } },
            mMap: {},
        });
        vi.setSystemTime(Date.now() + 1000);
        listeners.battle_updated({ battleId: 1, pMap: { 1: { cHP: 750, mHP: 2000, cMP: 520 } }, mMap: {} });

        const { healing, players } = damageBreakdown();
        expect(healing.players).toHaveLength(1);
        expect(healing.players[0]).toMatchObject({ name: 'Healer', healing: 300 });
        expect(healing.players[0].abilities).toEqual([{ action: '/abilities/heal', healing: 300 }]);
        expect(healing.regen).toBe(50);
        expect(healing.total).toBe(300);
        expect(players.find((row) => row.name === 'Healer')).toBeUndefined();
    });
});

describe('the hit tape ring', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
        OWN.name = null;
        vi.useRealTimers();
    });

    const announce = (players) =>
        listeners.new_battle({
            combatStartTime: '2026-08-03T01:00:00Z',
            players,
            monsters: {
                0: { name: 'Eye', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 },
                1: { name: 'Rat', combatDetails: { maxHitpoints: 1000 }, currentHitpoints: 1000 },
            },
        });

    test('keeps your own single-owner hits, a miss and a crit included, and not a kill or a teammate', () => {
        OWN.name = 'Alice';
        announce({
            0: { name: 'Alice', isPreparingAutoAttack: true },
            1: { name: 'Bob', isPreparingAutoAttack: true },
        });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, mMap: {} });
        // Alice hits the Eye for 100
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 }, 1: { atkCounter: 1 } },
            mMap: { 0: { cHP: 900, dmgCounter: 1, critCounter: 0, mHP: 1000 } },
        });
        // Alice misses
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 3 }, 1: { atkCounter: 1 } },
            mMap: { 0: { cHP: 900, dmgCounter: 2, critCounter: 0, mHP: 1000 } },
        });
        // Bob crits the Rat
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 3 }, 1: { atkCounter: 2 } },
            mMap: { 1: { cHP: 500, dmgCounter: 1, critCounter: 1, mHP: 1000 } },
        });

        const hits = tracker.recentHits(Date.now());
        expect(hits.map((hit) => [hit.kind, hit.amount])).toEqual([
            ['hit', 100],
            ['miss', 0],
        ]);
    });

    test('forgets hits older than a minute, and a new run forgets them all', () => {
        OWN.name = 'Alice';
        announce({ 0: { name: 'Alice', isPreparingAutoAttack: true } });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 1 } }, mMap: {} });
        listeners.battle_updated({
            battleId: 1,
            pMap: { 0: { atkCounter: 2 } },
            mMap: { 0: { cHP: 900, dmgCounter: 1, mHP: 1000 } },
        });
        expect(tracker.recentHits(Date.now())).toHaveLength(1);
        expect(tracker.recentHits(Date.now() + 61_000)).toEqual([]);

        tracker.resetDamageTracker();
        expect(tracker.recentHits(Date.now())).toEqual([]);
    });

    test('a busy minute is capped rather than growing without bound', () => {
        OWN.name = 'Alice';
        announce({ 0: { name: 'Alice', isPreparingAutoAttack: true } });
        listeners.battle_updated({ battleId: 1, pMap: { 0: { atkCounter: 0 } }, mMap: {} });
        for (let i = 1; i <= 700; i++) {
            listeners.battle_updated({
                battleId: 1,
                pMap: { 0: { atkCounter: i } },
                mMap: { 0: { cHP: 1000 - i, dmgCounter: i, mHP: 100_000 } },
            });
        }
        expect(tracker.recentHits(Date.now())).toHaveLength(600);
    });
});
