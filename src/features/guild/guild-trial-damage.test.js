/** @vitest-environment happy-dom */

/**
 * Per-player damage in a guild combat trial.
 *
 * The arithmetic is `utils/damage-attribution.js`' and is tested there. What is
 * worth asserting here is the thing this module actually adds: the gate. A
 * feature that credits the wrong fights is worse than one that credits none, so
 * most of this file is about battles that must *not* count.
 *
 * A DOM is opted into for the whole file rather than a few tests, because the
 * spectated path reads the fight view's own tiles to work out *which* trial is
 * being watched — and that identification is exactly what the panels get wrong
 * when it is missing.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    buildEndGuildBattle,
    buildGuildBattleUpdated,
    buildGuildTrialStatsUpdated,
    buildGuildUpdated,
    buildNewGuildBattle,
    FIXTURE_GUILD_ID,
} from '../../__fixtures__/wire/guild-trial.js';

const game = vi.hoisted(() => ({
    clientData: {},
    wsHandlers: {},
    loadouts: [],
    ownName: null,
    ownId: null,
    // The identity read, indirected so a test can make the character change
    // *between* two reads of it — the swap race `_ownIdentity` has to survive.
    // Null means "answer with `ownId`", which is every other test.
    readOwnId: null,
    storedRoster: null,
    // Set by a test that keeps rosters per `<guild>|<character>` as the store does; null answers every read with
    // `storedRoster`, which is every other test
    rosterKeys: null,
    storedStats: null,
    loadStats: null,
    statsSaves: [],
    testServer: false,
    casts: [],
    // characterId → name, as `guildXPTracker.memberMeta` would answer it —
    // the whole-guild roster (and its trial sign-ups), kept regardless of
    // whether this trial's own messages ever named the id themselves
    guildMembers: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.clientData,
        getCurrentCharacterName: () => game.ownName,
        getCurrentCharacterId: () => (game.readOwnId ? game.readOwnId() : game.ownId),
    },
}));
// The roster persistence reaches IndexedDB through the store; here it is a
// field on the fixture, so a test can seed "a previous session wrote this"
vi.mock('../../utils/game-server.js', () => ({
    isTestServer: () => game.testServer === true,
    gameOrigin: () => 'https://www.milkywayidle.com',
    liveGameOrigin: (o) => o,
}));
vi.mock('./guild-trials-store.js', () => ({
    applyTrialClear: (record) => record,
    loadTrialClearedAt: async () => 0,
    archiveEarlierCycles: (record) => record,
    archiveFinishedCycle: (record) => record,
    loadTrialRoster: async (guildName, characterId) => {
        if (!game.rosterKeys) return game.storedRoster;
        return game.rosterKeys[`${guildName ?? ''}|${characterId ?? ''}`] ?? null;
    },
    saveTrialRoster: async (entry) => {
        game.storedRoster = entry;
        if (game.rosterKeys) game.rosterKeys[`${entry.guildName ?? ''}|${entry.ownerId ?? ''}`] = entry;
        return true;
    },
    // `loadStats`, when a test sets it, answers per scope (and may hold the read
    // open); every save records the scope it was filed under
    loadTrialStats: async (_now, scope) =>
        game.loadStats ? game.loadStats(scope) : game.storedStats || { weekStart: 0, trials: {} },
    saveTrialStats: async (blob, scope) => {
        game.storedStats = blob;
        game.statsSaves.push({ blob, scope });
        return true;
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.wsHandlers[type] = handler;
        },
        off: (type) => delete game.wsHandlers[type],
    },
}));
// The spectated path resolves unit names against the captured builds, which live
// in IndexedDB and are never what a test here is about
vi.mock('./guild-loadout-capture.js', () => ({
    guildLoadoutCapture: { seen: () => game.loadouts, forPlayer: () => null },
    default: { seen: () => game.loadouts, forPlayer: () => null },
}));

// The class accumulator reaches storage through the abilities session; here it
// is a list, so a test can assert what the stream fed it
vi.mock('./guild-trial-abilities.js', () => ({
    default: {
        noteAbilityCast: (name, hrid) => {
            game.casts.push([name, hrid]);
            return true;
        },
        setLiveTrialSource: (source) => {
            game.liveTrialSource = source;
        },
    },
}));

// The whole-guild roster this module falls back to for an id its own
// messages never happened to name. Kept as a fixture map rather than the
// real singleton, whose `guild_updated` wiring is not what this file tests.
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getMemberMeta: (characterId) => {
            const name = game.guildMembers[String(characterId)];
            return name ? { name } : null;
        },
    },
}));

const {
    attributionCoverage,
    battleMonsterNames,
    bossHpCeiling,
    compareTrialStats,
    encounterOf,
    encounterOfMonster,
    encounterComponentMap,
    estimateDamageSplit,
    GUILD_BATTLE_MESSAGE,
    guildTrialDamage,
    isTrialBattle,
    MIN_SECONDS,
    liveBossDebuffs,
    liveTrialSplit,
    REFLECT_WINDOW_MS,
    SPECTATED_TRIAL_NOTE,
    summariseTrialDamage,
    TRIAL_BADGE_WINDOW_MS,
} = await import('./guild-trial-damage.js');

/** The six ticks the wire capture kept, byte for byte */
const { TRIAL_WIRE_DUMP: wireDump } = await import('./guild-trial-wire-dump.fixture.js');

/** And the five message types a later, fuller recording found */
const { END_GUILD_BATTLE, GUILD_BATTLE_TICKS, NEW_GUILD_BATTLE } = await import('./guild-trial-messages.fixture.js');

/** The row every name-less slot folds into */
const { UNNAMED_ROW_NAME, unnamedRowName } = await import('./guild-trial-units.js');

/**
 * One player in a tick, with the counters attribution reads.
 * @param {number} atk - Attack counter
 * @param {number} hp - Current health
 * @returns {Object} A `pMap` entry
 */
function player(atk, hp = 100) {
    // Auto-attacking rather than idle: a hit credited while nothing is being
    // prepared is a lingering effect, and `foldEvents` drops it by default
    return { atkCounter: atk, cHP: hp, isAutoAtk: true };
}

/**
 * One monster in a tick.
 * @param {number} hp - Current health
 * @param {number} damageCount - Damage counter
 * @returns {Object} An `mMap` entry
 */
function monster(hp, damageCount) {
    return { cHP: hp, dmgCounter: damageCount, critCounter: 0 };
}

describe('encounterOf', () => {
    test('finds the encounter in a card name', () => {
        expect(encounterOf('Trial Chameleon')).toBe('chameleon');
        expect(encounterOf('Jellyfish Lv.170')).toBe('jellyfish');
    });

    test('is null for anything else', () => {
        expect(encounterOf('Milking')).toBeNull();
        expect(encounterOf('')).toBeNull();
        expect(encounterOf(null)).toBeNull();
    });
});

describe('encounterOfMonster — composite trials', () => {
    // Trial Swarm fights four differently named monsters, none of which reduces to
    // 'swarm'. The game's trial→monster listing is what names them.
    const clientData = {
        guildTrialDetailMap: {
            '/guild_trials/swarm': {
                name: 'Trial Swarm',
                monsterHrids: [
                    '/monsters/trial_beetle',
                    '/monsters/trial_dragonfly',
                    '/monsters/trial_wasp',
                    '/monsters/trial_firefly',
                ],
            },
            '/guild_trials/jellyfish': { name: 'Trial Jellyfish', monsterHrids: ['/monsters/trial_jellyfish'] },
        },
        combatMonsterDetailMap: { '/monsters/trial_dragonfly': { name: 'Trial Dragonfly' } },
    };

    test('resolves Swarm from any of its four monsters, by display name or hrid', () => {
        expect(encounterOfMonster('Trial Dragonfly', clientData)).toBe('swarm');
        expect(encounterOfMonster('/monsters/trial_beetle', clientData)).toBe('swarm');
        expect(encounterOfMonster('/monsters/trial_firefly', clientData)).toBe('swarm');
    });

    test('a single-monster trial still resolves by its own name, with no data needed', () => {
        expect(encounterOfMonster('Trial Jellyfish', clientData)).toBe('jellyfish');
        expect(encounterOfMonster('Trial Chameleon')).toBe('chameleon');
    });

    test('a non-trial monster is still null', () => {
        expect(encounterOfMonster('Cow', clientData)).toBeNull();
    });

    test('the component map covers only monsters that do not resolve on their own', () => {
        const map = encounterComponentMap(clientData);
        expect(map.get('trial dragonfly')).toBe('swarm');
        expect(map.get('trial wasp')).toBe('swarm');
        // Trial Jellyfish resolves by its own name, so it is never in the map.
        expect(map.has('trial jellyfish')).toBe(false);
    });
});

describe('isTrialBattle', () => {
    test('a monster that says it is a trial arms the tally on its own', () => {
        const verdict = isTrialBattle({ monsterNames: ['Trial Hedgehog'], trialNames: [] });
        expect(verdict.isTrial).toBe(true);
        expect(verdict.encounter).toBe('hedgehog');
    });

    test('this week’s encounter counts', () => {
        const verdict = isTrialBattle({ monsterNames: ['Chameleon'], trialNames: ['Trial Chameleon'] });
        expect(verdict.isTrial).toBe(true);
        expect(verdict.encounter).toBe('chameleon');
    });

    test('a different encounter does not', () => {
        const verdict = isTrialBattle({ monsterNames: ['Badger'], trialNames: ['Trial Chameleon'] });
        expect(verdict.isTrial).toBe(false);
    });

    test('an ordinary zone does not, and says why', () => {
        const verdict = isTrialBattle({ monsterNames: ['Chimerical Beast'], trialNames: ['Trial Chameleon'] });
        expect(verdict.isTrial).toBe(false);
        expect(verdict.reason).toMatch(/not this week/i);
        // Names what it saw and what it wanted: the reason as it stood could not
        // be acted on from a bug report, which is how a broken gate survived
        expect(verdict.reason).toContain('Chimerical Beast');
        expect(verdict.reason).toContain('chameleon');
    });

    test('an hrid is as good as a name', () => {
        const verdict = isTrialBattle({
            monsterNames: ['/monsters/chameleon'],
            trialNames: ['Trial Chameleon'],
        });
        expect(verdict.isTrial).toBe(true);
        expect(verdict.encounter).toBe('chameleon');
    });

    test('with no combat trial on record nothing but a named trial counts', () => {
        expect(isTrialBattle({ monsterNames: ['Chameleon'], trialNames: [] }).isTrial).toBe(false);
        expect(isTrialBattle({ monsterNames: ['Chameleon'], trialNames: ['Milking'] }).isTrial).toBe(false);
    });
});

describe('battleMonsterNames', () => {
    test('reads the name the payload carries', () => {
        expect(battleMonsterNames({ monsters: [{ name: 'Trial Swarm' }] })).toEqual(['Trial Swarm']);
    });

    test('every spelling, not the first one that exists', () => {
        // The live payload carries both, and the display name is the one that a
        // localised client changes — taking it and stopping threw away the only
        // stable identifier the battle had
        game.clientData = { combatMonsterDetailMap: { '/monsters/chameleon': { name: 'Chameleon' } } };
        const names = battleMonsterNames({
            monsters: [{ hrid: '/monsters/chameleon', name: 'Chamäleon' }],
        });
        expect(names).toContain('/monsters/chameleon');
        expect(names).toContain('Chamäleon');
        expect(names).toContain('Chameleon');
    });

    test('falls back to the hrid, through client data where it has it', () => {
        game.clientData = { combatMonsterDetailMap: { '/monsters/trial_badger': { name: 'Trial Badger' } } };
        expect(battleMonsterNames({ monsters: { 0: { combatMonsterHrid: '/monsters/trial_badger' } } })).toEqual([
            '/monsters/trial_badger',
            'Trial Badger',
        ]);

        game.clientData = {};
        expect(battleMonsterNames({ monsters: { 0: { hrid: '/monsters/trial_badger' } } })).toEqual([
            '/monsters/trial_badger',
        ]);
    });

    test('a fight this client would otherwise not have recognised, from the live export', () => {
        // The reported case: the party was visibly fighting the week's combat
        // trial and the gate reported "the monsters are not this week's trial
        // encounter", with fights: 0. An hrid nobody looked at said otherwise.
        game.clientData = {};
        const names = battleMonsterNames({
            monsters: [{ hrid: '/monsters/trial_chameleon', isPlayer: false }],
        });
        expect(isTrialBattle({ monsterNames: names, trialNames: ['Trial Chameleon'] })).toMatchObject({
            isTrial: true,
            encounter: 'chameleon',
        });
    });
});

describe('bossHpCeiling', () => {
    test('sums every boss’s health bar and counts them', () => {
        const sheets = {
            1: { maxHitpoints: 664125 },
            2: { maxHitpoints: 724500 },
            3: { maxHitpoints: 784875 },
        };
        expect(bossHpCeiling(sheets)).toEqual({ hp: 2173500, fights: 3 });
    });

    test('skips sheets with no usable health', () => {
        const sheets = { 1: { maxHitpoints: 664125 }, 2: { maxHitpoints: null }, 3: {} };
        expect(bossHpCeiling(sheets)).toEqual({ hp: 664125, fights: 1 });
    });

    test('an empty or missing map is a zero ceiling, not a throw', () => {
        expect(bossHpCeiling({})).toEqual({ hp: 0, fights: 0 });
        expect(bossHpCeiling(null)).toEqual({ hp: 0, fights: 0 });
    });

    test('a multi-enemy tier counts its whole wave, not the representative bar', () => {
        // A two-badger tier records both bars as waveHitpoints; the ceiling must
        // use that, or a party total that dropped both reads as over-attributing.
        const sheets = {
            1: { maxHitpoints: 479895, waveHitpoints: 959790 },
            2: { maxHitpoints: 552000, waveHitpoints: 1104000 },
        };
        expect(bossHpCeiling(sheets)).toEqual({ hp: 2063790, fights: 2 });
    });

    test('falls back to the single bar when no wave total was recorded', () => {
        const sheets = { 1: { maxHitpoints: 479895, waveHitpoints: null } };
        expect(bossHpCeiling(sheets)).toEqual({ hp: 479895, fights: 1 });
    });
});

describe('summariseTrialDamage', () => {
    test('shares are of the party’s attributed damage', () => {
        const summary = summariseTrialDamage({
            tally: {
                0: { damage: 750, hits: 10, crits: 2, misses: 0 },
                1: { damage: 250, hits: 5, crits: 0, misses: 5 },
            },
            names: { 0: 'Tib', 1: 'Moo' },
            deaths: { 1: 2 },
            seconds: 100,
        });

        expect(summary.players.map((entry) => entry.name)).toEqual(['Tib', 'Moo']);
        expect(summary.players[0].share).toBeCloseTo(75);
        expect(summary.players[0].dps).toBeCloseTo(7.5);
        expect(summary.players[1].deaths).toBe(2);
        expect(summary.players[1].accuracy).toBeCloseTo(0.5);
        expect(summary.totalDamage).toBe(1000);
    });

    test('a rate needs enough of a fight to divide by', () => {
        const summary = summariseTrialDamage({
            tally: { 0: { damage: 10, hits: 1, crits: 0, misses: 0 } },
            seconds: 1,
        });
        expect(summary.players[0].dps).toBeNull();
        expect(summary.partyDps).toBeNull();
        // The share is still real — it needs no clock
        expect(summary.players[0].share).toBeCloseTo(100);
    });

    test('no swings is not a nought per cent hit rate', () => {
        const summary = summariseTrialDamage({ tally: { 0: { damage: 0, hits: 0, crits: 0, misses: 0 } } });
        expect(summary.players[0].accuracy).toBeNull();
        expect(summary.players[0].critRate).toBeNull();
    });

    test('the per-ability split the tally already keeps is surfaced on the row', () => {
        // `foldEvents` files every attributed event under `byAbility`; the
        // scoreboard's expandable rows read it off the player row in the same
        // shape the run-side tracker uses — biggest first, action named
        const summary = summariseTrialDamage({
            tally: {
                0: {
                    damage: 600,
                    hits: 12,
                    crits: 2,
                    misses: 1,
                    byAbility: {
                        auto: { damage: 200, hits: 8, crits: 1, misses: 1 },
                        '/abilities/fireball': { damage: 400, hits: 4, crits: 1, misses: 0 },
                    },
                },
            },
            names: { 0: 'Tib' },
            seconds: 100,
        });

        expect(summary.players[0].abilities).toEqual([
            { action: '/abilities/fireball', damage: 400, hits: 4, crits: 1, misses: 0 },
            { action: 'auto', damage: 200, hits: 8, crits: 1, misses: 1 },
        ]);
    });

    test('kills ride on the row, and the summary totals them', () => {
        const summary = summariseTrialDamage({
            tally: { 0: { damage: 600, hits: 1, kills: 3 }, 1: { damage: 400, hits: 1 } },
            names: { 0: 'Tib', 1: 'Moo' },
        });
        expect(summary.players.map((row) => [row.name, row.kills])).toEqual([
            ['Tib', 3],
            ['Moo', 0],
        ]);
        expect(summary.totalKills).toBe(3);
    });

    test('a tally row with no per-ability map carries an empty list, not a crash', () => {
        const summary = summariseTrialDamage({ tally: { 0: { damage: 10, hits: 1, crits: 0, misses: 0 } } });
        expect(summary.players[0].abilities).toEqual([]);
    });
});

describe('attributionCoverage', () => {
    test('three names under a party of seven is partial, and says how partial', () => {
        // The export that prompted this: a spectated Chameleon with seven on the
        // roster, three of whom earned a damage row because the stream carried no
        // other player's counters and only a lone-present tick could be split
        const coverage = attributionCoverage({
            participants: 7,
            roster: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} },
            players: [
                { name: 'BOOB', damage: 7783 },
                { name: 'RICK', damage: 6933 },
                { name: 'NPD', damage: 5181 },
            ],
            countedNames: [],
        });
        expect(coverage).toEqual({ party: 7, attributed: 3, counterConfirmed: 0, partial: true });
    });

    test('a full party is not partial', () => {
        const coverage = attributionCoverage({
            participants: 2,
            players: [
                { name: 'Tib', damage: 600 },
                { name: 'Moo', damage: 400 },
            ],
            countedNames: ['Tib'],
        });
        expect(coverage.partial).toBe(false);
        expect(coverage.counterConfirmed).toBe(1);
    });

    test('a party of unknown size cannot claim coverage, so it is not partial', () => {
        const coverage = attributionCoverage({
            participants: null,
            roster: {},
            players: [{ name: 'BOOB', damage: 7783 }],
        });
        expect(coverage.party).toBeNull();
        expect(coverage.partial).toBe(false);
    });

    test('the roster stands in when the party size was never stated', () => {
        const coverage = attributionCoverage({
            roster: { 0: {}, 1: {}, 2: {}, 3: {} },
            players: [{ name: 'BOOB', damage: 7783 }],
        });
        expect(coverage.party).toBe(4);
        expect(coverage.partial).toBe(true);
    });

    test('a row with no damage is not counted as attributed', () => {
        const coverage = attributionCoverage({
            participants: 3,
            players: [
                { name: 'BOOB', damage: 7783 },
                { name: 'Ghost', damage: 0 },
            ],
        });
        expect(coverage.attributed).toBe(1);
        expect(coverage.partial).toBe(true);
    });
});

describe('the live tracker', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T12:00:00Z'));
        game.clientData = {};
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    /**
     * Drive one trial fight: two players, one of whom does all the swinging.
     * @param {string} monsterName - What is being fought
     */
    function fight(monsterName) {
        game.wsHandlers.new_battle({
            battleId: 7,
            monsters: [{ name: monsterName }],
            players: [
                { character: { name: 'Tib' }, isPreparingAutoAttack: true },
                { character: { name: 'Moo' }, isPreparingAutoAttack: true },
            ],
        });

        game.wsHandlers.battle_updated({
            battleId: 7,
            pMap: { 0: player(1), 1: player(1) },
            mMap: { 0: monster(1000, 0) },
        });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({
            battleId: 7,
            pMap: { 0: player(2) },
            mMap: { 0: monster(600, 1) },
        });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({
            battleId: 7,
            pMap: { 1: player(2) },
            mMap: { 0: monster(400, 2) },
        });
    }

    test('splits a trial fight per player', () => {
        fight('Trial Chameleon');

        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.active).toBe(true);
        expect(breakdown.encounter).toBe('chameleon');
        expect(breakdown.totalDamage).toBe(600);

        const byName = Object.fromEntries(breakdown.players.map((entry) => [entry.name, entry.damage]));
        expect(byName).toEqual({ Tib: 400, Moo: 200 });
    });

    test('an ordinary zone is not attributed at all', () => {
        fight('Chimerical Beast');

        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.active).toBe(false);
        expect(breakdown.measured).toBe(false);
        expect(breakdown.totalDamage).toBe(0);
    });

    test('the zone after a trial does not inherit the trial’s tally', () => {
        fight('Trial Chameleon');
        const before = guildTrialDamage.breakdown().totalDamage;

        game.wsHandlers.new_battle({
            battleId: 8,
            monsters: [{ name: 'Chimerical Beast' }],
            players: [{ character: { name: 'Tib' }, isPreparingAutoAttack: true }],
        });
        game.wsHandlers.battle_updated({
            battleId: 8,
            pMap: { 0: player(9) },
            mMap: { 0: monster(1_000_000, 0) },
        });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({
            battleId: 8,
            pMap: { 0: player(10) },
            mMap: { 0: monster(1, 1) },
        });

        expect(guildTrialDamage.breakdown().totalDamage).toBe(before);
    });

    test('a fight already under way when the page loaded counts for nothing', () => {
        game.wsHandlers.battle_updated({
            battleId: 42,
            pMap: { 0: player(1) },
            mMap: { 0: monster(500, 1) },
        });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({
            battleId: 42,
            pMap: { 0: player(2) },
            mMap: { 0: monster(100, 2) },
        });

        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.totalDamage).toBe(0);
        expect(breakdown.reason).toMatch(/already under way/i);
    });

    test('deaths come off the same feed', () => {
        fight('Trial Chameleon');
        game.wsHandlers.battle_updated({ battleId: 7, pMap: { 1: player(2, 0) }, mMap: {} });

        const moo = guildTrialDamage.breakdown().players.find((entry) => entry.name === 'Moo');
        expect(moo.deaths).toBe(1);
    });

    test('a tier is a new fight and adds to the same trial', () => {
        fight('Trial Chameleon');
        const first = guildTrialDamage.breakdown().totalDamage;

        game.wsHandlers.new_battle({
            battleId: 9,
            monsters: [{ name: 'Trial Chameleon' }],
            players: [
                { character: { name: 'Tib' }, isPreparingAutoAttack: true },
                { character: { name: 'Moo' }, isPreparingAutoAttack: true },
            ],
        });
        game.wsHandlers.battle_updated({ battleId: 9, pMap: { 0: player(5) }, mMap: { 0: monster(900, 0) } });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({ battleId: 9, pMap: { 0: player(6) }, mMap: { 0: monster(800, 1) } });

        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.totalDamage).toBe(first + 100);
        expect(breakdown.fights).toBe(2);
    });

    test('the week’s trial name arriving mid-fight arms the tally', () => {
        // The record learns this week's combat card when the guild panel is
        // first drawn, which is routinely after the party has started swinging.
        // Deciding only on `new_battle` left that whole fight unattributed.
        guildTrialDamage.setTrialNames([]);
        game.wsHandlers.new_battle({
            battleId: 11,
            monsters: [{ hrid: '/monsters/chameleon', name: 'Chameleon' }],
            players: [{ character: { name: 'Tib' }, isPreparingAutoAttack: true }],
        });
        expect(guildTrialDamage.breakdown().active).toBe(false);

        guildTrialDamage.setTrialNames(['Trial Chameleon']);

        const armed = guildTrialDamage.breakdown();
        expect(armed.active).toBe(true);
        expect(armed.encounter).toBe('chameleon');
        expect(armed.fights).toBe(1);

        game.wsHandlers.battle_updated({ battleId: 11, pMap: { 0: player(5) }, mMap: { 0: monster(900, 0) } });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({ battleId: 11, pMap: { 0: player(6) }, mMap: { 0: monster(800, 1) } });
        expect(guildTrialDamage.breakdown().totalDamage).toBe(100);
    });

    test('what the fight was called is carried into the breakdown', () => {
        fight('Chimerical Beast');
        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.monsterNames).toContain('Chimerical Beast');
        expect(breakdown.trialNames).toEqual(['Trial Chameleon']);
    });

    test('a reading older than the hour a trial runs for is withdrawn', () => {
        fight('Trial Chameleon');
        expect(guildTrialDamage.breakdown().measured).toBe(true);

        vi.advanceTimersByTime(2 * 60 * 60 * 1000);
        const breakdown = guildTrialDamage.breakdown();
        expect(breakdown.stale).toBe(true);
        expect(breakdown.measured).toBe(false);
    });

    test('a slot re-dealt to a different player at the next tier is not a revive of the last one', () => {
        // Tib dies in slot 0 at the end of the tier
        game.wsHandlers.new_battle({
            battleId: 20,
            monsters: [{ name: 'Trial Chameleon' }],
            players: [{ character: { name: 'Tib' }, isPreparingAutoAttack: true }],
        });
        game.wsHandlers.battle_updated({
            battleId: 20,
            pMap: { 0: { atkCounter: 1, cHP: 1923, mHP: 1923, isAutoAtk: true } },
            mMap: { 0: monster(1_000_000, 0) },
        });
        vi.advanceTimersByTime(1000);
        game.wsHandlers.battle_updated({
            battleId: 20,
            pMap: { 0: { atkCounter: 1, cHP: 0, mHP: 1923, isAutoAtk: true } },
            mMap: { 0: monster(999_000, 1) },
        });

        // The next tier's own `new_battle` re-deals slot 0 to a different
        // player, entering full — not the same player coming back from zero
        game.wsHandlers.new_battle({
            battleId: 21,
            monsters: [{ name: 'Trial Chameleon' }],
            players: [{ character: { name: 'Moo' }, isPreparingAutoAttack: true }],
        });
        game.wsHandlers.battle_updated({
            battleId: 21,
            pMap: { 0: { atkCounter: 1, cHP: 1923, mHP: 1923, isAutoAtk: true } },
            mMap: { 0: monster(618_000, 0) },
        });

        const moo = guildTrialDamage.breakdown().support.players.find((entry) => entry.name === 'Moo');
        expect(moo.revives).toBe(0);
        expect(moo.healingReceived).toBe(0);
    });
});

/**
 * The split nobody can measure.
 *
 * The fallback when nobody has watched the fight. The gate above never arms —
 * a trial is not on this client's own battle feed — and until somebody opens the
 * In Progress fight view there is nothing streamed either, so this is what the
 * panels draw. Everything here is about it being *labelled* an estimate and
 * about nobody being quietly dropped from it.
 */
describe('estimateDamageSplit', () => {
    /**
     * A captured sheet.
     * @param {string} name - Whose
     * @param {number} damage - `autoAttackDamage`
     * @param {number} at - When it was captured
     * @returns {Object} A loadout snapshot
     */
    const sheet = (name, damage, at = 1) => ({
        name,
        at,
        // Nanoseconds on the wire, as the recorded sheets show: 3s a swing
        stats: { attackInterval: 3_000_000_000, autoAttackDamage: damage },
    });

    test('shares the members’ own sheets out, biggest first', () => {
        const split = estimateDamageSplit({
            loadouts: [sheet('Moo', 0.3), sheet('Tib', 0.9)],
            members: ['Tib', 'Moo'],
        });

        expect(split.players.map((row) => row.name)).toEqual(['Tib', 'Moo']);
        expect(split.players[0].dps).toBeCloseTo(0.3, 9); // 0.9 over 3s
        expect(split.players[0].share).toBeCloseTo(75, 6);
        expect(split.total).toBeCloseTo(0.4, 9);
    });

    test('a member with no captured build is named, not dropped', () => {
        // A leaderboard that silently omits three people reads as three people
        // who did nothing
        const split = estimateDamageSplit({
            loadouts: [sheet('Tib', 0.9)],
            members: ['Tib', 'Ada', 'Moo'],
        });

        expect(split.players.map((row) => row.name)).toEqual(['Tib']);
        expect(split.unestimated).toEqual(['Ada', 'Moo']);
        expect(split.covered).toBe(1);
        expect(split.of).toBe(3);
    });

    test('with no roster it covers whoever has been seen', () => {
        const split = estimateDamageSplit({ loadouts: [sheet('Tib', 0.9), sheet('Moo', 0.3)] });
        expect(split.of).toBe(2);
        expect(split.unestimated).toEqual([]);
    });

    test('a sheet that cannot say is unestimated rather than zero', () => {
        const split = estimateDamageSplit({
            loadouts: [{ name: 'Tib', stats: { attackInterval: 0, autoAttackDamage: 0.9 } }],
            members: ['Tib'],
        });

        expect(split.players).toEqual([]);
        expect(split.unestimated).toEqual(['Tib']);
        expect(split.total).toBe(0);
    });

    test('the oldest sheet is reported, because a build is a photograph', () => {
        const split = estimateDamageSplit({ loadouts: [sheet('Tib', 0.9, 500), sheet('Moo', 0.3, 200)] });
        expect(split.oldestAt).toBe(200);
    });

    test('nothing at all is an empty split rather than a throw', () => {
        expect(estimateDamageSplit().players).toEqual([]);
        expect(estimateDamageSplit({}).of).toBe(0);
    });
});

describe('the reason a split is never measured', () => {
    test('says the mechanic rather than implying a fight was missed', () => {
        expect(SPECTATED_TRIAL_NOTE).toContain('fight view has been opened');
        // Observed live: the stream keeps flowing while other tabs are
        // browsed, so the note must not claim only an open-view stretch counts
        expect(SPECTATED_TRIAL_NOTE).toContain('keeps flowing');
        expect(SPECTATED_TRIAL_NOTE).not.toContain('simulated');

        const verdict = isTrialBattle({ monsterNames: ['Granite Golem'], trialNames: ['Trial Chameleon'] });
        expect(verdict.isTrial).toBe(false);
        expect(verdict.reason).toContain('fight view');
        // And still carries what the payload called them, for the next report
        expect(verdict.reason).toContain('Granite Golem');
    });

    test('a guild party during the trial hour is still not a trial fight', () => {
        // The battles a client sees during the hour are its own grinding, guild
        // party or not — counting them would report an evening as the trial
        const verdict = isTrialBattle({
            monsterNames: ['/monsters/magnetic_golem', 'Stalactite Golem'],
            trialNames: ['Trial Chameleon'],
        });
        expect(verdict.isTrial).toBe(false);
    });
});

/**
 * The spectator stream, replayed from the capture that found it.
 *
 * Every tick here is one the game actually sent — six consecutive
 * `guild_battle_updated` messages from a minute of watching a T2 Trial
 * Chameleon, kept verbatim in `guild-trial-wire-dump.fixture.json`. Asserting
 * against invented ticks would test the invention.
 */
describe('the spectated trial fight', () => {
    const at = new Date('2026-08-05T22:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    /**
     * Replay the capture, a quarter of a second apart as the game sends it.
     * @param {number} [count] - How many of the six ticks to send
     */
    function replay(count = wireDump.length) {
        wireDump.slice(0, count).forEach((tick, index) => {
            vi.setSystemTime(at + index * 250);
            game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        });
    }

    test('the stream is listened to at all', () => {
        expect(typeof game.wsHandlers[GUILD_BATTLE_MESSAGE]).toBe('function');
    });

    test('the boss’s own bar is read to the unit, and is the pool', () => {
        replay();

        const { pool } = guildTrialDamage.breakdown();
        // The last tick of the capture, and 618,000 is the T2 Chameleon pool
        expect(pool).toMatchObject({ current: 453_402, max: 618_000, tier: 2 });
    });

    test('a tick with several enemies sums them into one pool', () => {
        // A two-badger wave: the pool is their combined health, not the first bar,
        // or the clear reads at half the HP it takes to finish the tier
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 9,
            tier: 1,
            pMap: {},
            mMap: { 0: { cHP: 300_000, mHP: 590_640 }, 1: { cHP: 445_376, mHP: 590_640 } },
        });

        const { pool } = guildTrialDamage.breakdown();
        expect(pool.current).toBe(745_376);
        expect(pool.max).toBe(1_181_280);
        // And says how many monsters it summed, so the panel can tell the
        // whole wave from the one slot a refresh mid-tier names first
        expect(pool.slots).toBe(2);
    });

    test('a pool the stream has named only part of says so', () => {
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 9,
            tier: 1,
            pMap: {},
            mMap: { 0: { cHP: 300_000, mHP: 590_640 } },
        });
        expect(guildTrialDamage.breakdown().pool).toMatchObject({ current: 300_000, max: 590_640, slots: 1 });
    });

    test('a tick carrying one monster of the wave does not re-price the pool as that monster', () => {
        // The stream is a *delta* stream: in an hour of Trial Swarm, 42,844 of
        // 58,139 ticks carried exactly one of the four monsters and only 4,237
        // carried all of them. Summing "every monster in this tick" therefore
        // published a pool of whatever subset happened to arrive — a four-monster
        // wave reading as one monster's bar — and the panel's five-second sampler
        // then read every one of those jumps as a boss cleared. See `_readPool`.
        const wave = {
            battleId: 9,
            tier: 1,
            pMap: {},
            mMap: {
                0: { cHP: 300_000, mHP: 300_000 },
                1: { cHP: 200_000, mHP: 200_000 },
                2: { cHP: 100_000, mHP: 100_000 },
                3: { cHP: 50_000, mHP: 50_000 },
            },
        };
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wave);
        // …and then a tick about slot 1 alone, which is what the stream mostly sends
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ ...wave, mMap: { 1: { cHP: 190_000, mHP: 200_000 } } });

        const { pool } = guildTrialDamage.breakdown();
        expect(pool.max).toBe(650_000);
        expect(pool.current).toBe(640_000);
    });

    test('the fight view is swept once a second, not once a tick', () => {
        // Sixty ticks a second, each sweeping the document twice, for a view
        // that repaints far slower. The portraits are therefore held for a
        // second — the resolution still runs per tick, so a name can still be
        // corrected, but a portrait that appears mid-second waits for it.
        const portraits = (names) =>
            `<div class="BattlePanel_playersArea__a">${names
                .map(
                    (name) =>
                        `<div class="CombatUnit_combatUnit__u"><div class="CombatUnit_name__n">${name}</div></div>`
                )
                .join('')}</div>`;
        const held = document.body.innerHTML;
        document.body.innerHTML = portraits([]);
        const tick = { battleId: 11, tier: 1, pMap: { 0: { cHP: 100, mHP: 100 } }, mMap: {} };
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().names['0'].source).toBe('placeholder');

        document.body.innerHTML = portraits(['Sarin']);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().names['0'].source).toBe('placeholder');

        vi.setSystemTime(at + 1000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().names['0']).toMatchObject({ name: 'Sarin' });
        document.body.innerHTML = held;
    });

    test('a wave’s monsters are forgotten when the next wave starts', () => {
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 9,
            tier: 1,
            pMap: {},
            mMap: { 0: { cHP: 300_000, mHP: 300_000 }, 1: { cHP: 200_000, mHP: 200_000 } },
        });
        // The next tier is a fresh wave; its first tick names one slot, and the
        // last wave's other slot must not still be in the sum
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 9,
            tier: 2,
            pMap: {},
            mMap: { 0: { cHP: 330_000, mHP: 330_000 } },
        });

        const { pool } = guildTrialDamage.breakdown();
        expect(pool.max).toBe(330_000);
        expect(pool.current).toBe(330_000);
    });

    test('the tier is taken from the payload, not reasoned about', () => {
        replay();
        expect(guildTrialDamage.breakdown().tier).toBe(2);
    });

    test('it arms without a gate, because only a trial produces this message', () => {
        // No `new_battle`, no monster names, no encounter to recognise
        replay();

        const report = guildTrialDamage.breakdown();
        expect(report.active).toBe(true);
        expect(report.source).toBe('spectated');
        expect(report.reason).toBe(SPECTATED_TRIAL_NOTE);
    });

    test('damage taken and healing received fill from the player’s own health', () => {
        replay();

        // 2612 → 2577 → 2612 → 2499 across the capture: 35 then 113 taken, 35 healed.
        // Rows are keyed by identity now — the unnamed row, for a slot never
        // named — because a raw index does not survive the per-tier slot re-deal
        const row = guildTrialDamage
            .breakdown()
            .support.players.find((entry) => entry.name === `${UNNAMED_ROW_NAME} (1 player)`);
        expect(row.damageTaken).toBe(35 + 113);
        expect(row.healingReceived).toBe(35);
    });

    test('the boss is never a row in the player table', () => {
        replay();

        const report = guildTrialDamage.breakdown();
        for (const row of report.support.players) expect(row.name).not.toBe('Player 1');
        // Its 618,000 health is a pool reading, not somebody's damage taken
        expect(report.support.totals.damageTaken).toBeLessThan(1000);
    });

    test('the lone unit in a tick owns it — the 1,405 is the tank\u2019s reflect', () => {
        // The capture's `pMap` entries carry no `atkCounter`, and the boss lost
        // 1,405 health on a tick whose only player was being *hit*. This module
        // once refused that tick as unattributable; the party recording that
        // calibrated the hybrid rungs proved the refusal wrong — the server
        // groups ticks by actor, the boss's own hit counter rose in the same
        // breath, and health a boss loses while striking somebody is that
        // somebody's thorns. Measured, and credited to the one unit present.
        replay();

        const report = guildTrialDamage.breakdown();
        expect(report.totalDamage).toBe(1_405);
        expect(report.players).toHaveLength(1);
        // Nothing names the unit, so it is the one unnamed row
        expect(report.players[0].name).toBe(`${UNNAMED_ROW_NAME} (1 player)`);
        expect(report.players[0].measured).toBe(true);
        // Still true, and still exported: no *player-side* counters were seen
        expect(report.splitFromCounters).toBe(false);
    });

    test('what the stream did and did not carry is counted, so a caption can say which', () => {
        replay();

        const { spectator } = guildTrialDamage.breakdown();
        expect(spectator.ticks).toBe(6);
        expect(spectator.playerActionTicks).toBe(0);
        // Five of the six carried the boss; the first had an empty `mMap`
        expect(spectator.bossTicks).toBe(5);
    });

    test('with the players’ counters present the split is made', () => {
        // The same shape with `atkCounter` on the player, which is what the
        // capture would have shown on a tick where somebody swung
        const swing = (atk, dmg, hp) => ({
            type: 'guild_battle_updated',
            battleId: 1,
            tier: 2,
            pMap: { 1: { cHP: 2612, mHP: 2612, cMP: 2180, mMP: 2180, atkCounter: atk, isAutoAtk: true } },
            mMap: { 0: { cHP: hp, mHP: 618_000, dmgCounter: dmg, critCounter: 0 } },
        });

        game.wsHandlers[GUILD_BATTLE_MESSAGE](swing(1, 1, 618_000));
        vi.setSystemTime(at + 250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](swing(2, 2, 617_000));

        const report = guildTrialDamage.breakdown();
        expect(report.splitFromCounters).toBe(true);
        expect(report.totalDamage).toBe(1000);
        expect(report.players[0].damage).toBe(1000);
    });

    test('a revive at the new tier is not a heal, and the death still counts', () => {
        // The game starts everyone fresh and alive at each tier, so a unit
        // dead at the end of one and full at the start of the next crossed a
        // baseline drop, not a healer
        const tick = (tier, hp) => ({
            type: 'guild_battle_updated',
            battleId: 1,
            tier,
            pMap: { 1: { cHP: hp, mHP: 1923, cMP: 1000, mMP: 1923 } },
            mMap: { 0: { cHP: 500_000, mHP: 618_000 } },
        });

        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(2, 1923));
        vi.setSystemTime(at + 250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(2, 0));
        vi.setSystemTime(at + 500);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(3, 1923));

        const report = guildTrialDamage.breakdown();
        const row = report.support.players.find((entry) => entry.name === `${UNNAMED_ROW_NAME} (1 player)`);
        expect(row.healingReceived).toBe(0);
        expect(row.deaths).toBe(1);
    });

    test('a new tier is a new wave, not a 618,000-point heal', () => {
        const tick = (tier, hp) => ({
            type: 'guild_battle_updated',
            battleId: 1,
            tier,
            pMap: {},
            mMap: { 0: { cHP: hp, mHP: 618_000, dmgCounter: 1 } },
        });

        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(2, 10_000));
        vi.setSystemTime(at + 250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(3, 669_500));

        const report = guildTrialDamage.breakdown();
        // The fresh boss is a first sighting again, so nothing is diffed off it
        expect(report.totalDamage).toBe(0);
        expect(report.tier).toBe(3);
        expect(report.fights).toBe(2);
    });

    test('a member is identified by the health and mana their build states', () => {
        // The capture's player reads mHP 2612 / mMP 2180, and exactly one
        // captured sheet says Max HP 2,612 and Max MP 2,180
        game.loadouts = [
            {
                name: 'ICMeow',
                at: 1,
                rows: [
                    { label: 'Max HP', value: '2,612' },
                    { label: 'Max MP', value: '2,180' },
                ],
            },
            {
                name: 'Cream',
                at: 1,
                rows: [
                    { label: 'Max HP', value: '1,923' },
                    { label: 'Max MP', value: '1,923' },
                ],
            },
        ];
        replay();

        const report = guildTrialDamage.breakdown();
        expect(report.names['1']).toEqual({ name: 'ICMeow', source: 'vitals' });
        expect(report.support.players[0].name).toBe('ICMeow');
        expect(report.nameCoverage).toMatchObject({ named: 1, of: 1 });
    });

    test('a unit nothing can name is a placeholder, and says so', () => {
        replay();

        const report = guildTrialDamage.breakdown();
        expect(report.names['1']).toEqual({ name: 'Player 2', source: 'placeholder' });
        expect(report.nameCoverage.placeholders).toEqual(['Player 2']);
    });

    test('a malformed tick is logged rather than thrown', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => game.wsHandlers[GUILD_BATTLE_MESSAGE](null)).not.toThrow();
        expect(() => game.wsHandlers[GUILD_BATTLE_MESSAGE]({ pMap: 'nonsense' })).not.toThrow();
        spy.mockRestore();
    });
});

describe('the boss’s own sheet', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-05T22:00:00Z'));
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    /** The popup the fight view opens when the boss is clicked */
    const bossUnit = (level, hp) => ({
        unit: {
            character: { name: 'Trial Chameleon' },
            combatDetails: {
                combatLevel: level,
                maxHitpoints: hp,
                combatStats: { rangedDamage: 462, rangedAccuracy: 971, stabEvasion: 432 },
            },
        },
    });

    test('is kept per tier, from the level it states', () => {
        // Lv.110 is the second rung of the ladder, and 618,000 is its pool
        game.wsHandlers.battle_unit_fetched(bossUnit(110, 618_000));

        const sheets = guildTrialDamage.breakdown().bossSheets;
        expect(sheets[2]).toMatchObject({ name: 'Trial Chameleon', tier: 2, level: 110, maxHitpoints: 618_000 });
        expect(sheets[2].stats.rangedDamage).toBe(462);
    });

    test('two tiers sit side by side, which is what makes them worth keeping', () => {
        game.wsHandlers.battle_unit_fetched(bossUnit(110, 618_000));
        game.wsHandlers.battle_unit_fetched(bossUnit(120, 669_500));

        expect(Object.keys(guildTrialDamage.breakdown().bossSheets).sort()).toEqual(['2', '3']);
    });

    test('the stream’s tier wins over the sheet’s level while it is running', () => {
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);
        game.wsHandlers.battle_unit_fetched(bossUnit(999, 618_000));

        expect(guildTrialDamage.breakdown().bossSheets[2]).toBeTruthy();
    });

    test('a guild member’s sheet is not a boss sheet', () => {
        game.wsHandlers.battle_unit_fetched({
            unit: { character: { name: 'ICMeow' }, combatDetails: { combatLevel: 153, maxHitpoints: 2612 } },
        });
        expect(guildTrialDamage.breakdown().bossSheets).toEqual({});
    });

    test('an ordinary zone monster clicked during the hour is not one either', () => {
        game.wsHandlers.battle_unit_fetched({
            unit: {
                name: 'Granite Golem',
                combatMonsterHrid: '/monsters/granite_golem',
                combatDetails: { combatLevel: 110 },
            },
        });
        expect(guildTrialDamage.breakdown().bossSheets).toEqual({});
    });
});

describe('which trial is being watched', () => {
    const at = new Date('2026-08-05T22:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon', 'Trial Hedgehog']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('the pool carries no encounter when nothing can name it', () => {
        // Reported: two combat trials this week, both cards barless, and an
        // unnamed pool stood in for both — so a Chameleon fight was reported as
        // "Trial Hedgehog — cleared 0 tiers". Unnamed now means unclaimed
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);

        const { pool, encounter } = guildTrialDamage.breakdown();
        expect(encounter).toBeNull();
        expect(pool.encounter).toBeNull();
    });

    test('the fight view’s boss tile names it', () => {
        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>';
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);

        const report = guildTrialDamage.breakdown();
        expect(report.encounter).toBe('chameleon');
        expect(report.bossName).toBe('Trial Chameleon');
        expect(report.pool.encounter).toBe('chameleon');
    });

    test('one click on the boss names it, and outlives the view closing', () => {
        game.wsHandlers.battle_unit_fetched({
            unit: {
                character: { name: 'Trial Chameleon' },
                combatDetails: { combatLevel: 110, maxHitpoints: 618_000 },
            },
        });
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);

        expect(guildTrialDamage.breakdown().pool.encounter).toBe('chameleon');
    });

    test('a new battle drops the identity rather than carrying it over', () => {
        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>';
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);
        expect(guildTrialDamage.breakdown().encounter).toBe('chameleon');

        // The view is shut and a different fight starts streaming
        document.body.innerHTML = '';
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ ...wireDump[1], battleId: 2 });

        expect(guildTrialDamage.breakdown().encounter).toBeNull();
    });

    test('the monsters area is not queried on every tick', () => {
        // `_identifyEncounter` early-returns once the encounter is known, so
        // the expensive case is the ordinary one: background spectating with
        // the fight view shut, where nothing ever sets it and the
        // `[class*="BattlePanel_monstersArea"]` query — an attribute-substring
        // match no browser can index — ran on all 150,642 ticks of a trial
        document.body.innerHTML = '';
        const query = vi.spyOn(document, 'querySelector');
        try {
            const tick = { battleId: 21, tier: 1, pMap: { 0: { cHP: 100, mHP: 100 } }, mMap: {} };
            const monsters = () => query.mock.calls.filter(([sel]) => String(sel).includes('monstersArea')).length;

            for (let index = 0; index < 40; index += 1) game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);

            expect(monsters()).toBe(1);
        } finally {
            query.mockRestore();
        }
    });

    test('a fight view opened mid-fight is still picked up, within a second', () => {
        // The throttle must not cost the identification. The view is shut for
        // the first ticks and opens later in the same wave
        document.body.innerHTML = '';
        const tick = { battleId: 22, tier: 1, pMap: { 0: { cHP: 100, mHP: 100 } }, mMap: {} };
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().encounter).toBeNull();

        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>';

        // Inside the interval the answer is still the held one…
        vi.setSystemTime(at + 999);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().encounter).toBeNull();

        // …and a second is the worst case
        vi.setSystemTime(at + 1000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
        expect(guildTrialDamage.breakdown().encounter).toBe('chameleon');
        expect(guildTrialDamage.breakdown().bossName).toBe('Trial Chameleon');
    });

    test('a wave boundary re-arms the probe rather than making it wait', () => {
        document.body.innerHTML = '';
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 23, tier: 1, pMap: {}, mMap: {} });
        expect(guildTrialDamage.breakdown().encounter).toBeNull();

        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>';
        // The same instant, so only the re-arm can make this identify
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 23, tier: 2, pMap: {}, mMap: {} });

        expect(guildTrialDamage.breakdown().encounter).toBe('chameleon');
    });

    test('the caches change no attributed number', () => {
        // The point of both of them. The six captured ticks are replayed with
        // the caches doing their job, then replayed again with both defeated
        // per tick, and every figure the module publishes is compared
        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>' +
            '<div class="BattlePanel_playersArea__a">' +
            '<div class="CombatUnit_combatUnit__u"><div class="CombatUnit_name__n">Sarin</div></div>' +
            '</div>';
        game.loadouts = [{ name: 'Sarin', at: at - 1000, rows: [], stats: {} }];

        /**
         * Replay the capture, optionally dropping both caches before each tick.
         * @param {boolean} defeat - Whether to force the uncached path
         * @returns {string} The published report
         */
        const run = (defeat) => {
            guildTrialDamage.reset();
            wireDump.forEach((tick, index) => {
                vi.setSystemTime(at + index * 250);
                if (defeat) {
                    guildTrialDamage.encounterProbeAt = 0;
                    guildTrialDamage.fightViewCache = null;
                }
                game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
            });
            return JSON.stringify(guildTrialDamage.breakdown());
        };

        expect(run(false)).toBe(run(true));
    });

    test('a tier change within one battle keeps it', () => {
        document.body.innerHTML =
            '<div class="BattlePanel_monstersArea__d">' +
            '<div class="CombatUnit_combatUnit__b"><div class="CombatUnit_name__c">Trial Chameleon</div></div>' +
            '</div>';
        game.wsHandlers[GUILD_BATTLE_MESSAGE](wireDump[1]);
        document.body.innerHTML = '';
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ ...wireDump[1], tier: 3 });

        expect(guildTrialDamage.breakdown().encounter).toBe('chameleon');
    });
});

/**
 * Which slot the watcher is standing in.
 *
 * This used to be read off the stream: `guild_battle_updated` carried
 * `atkCounter` for one unit — the recording client's own — so "the only counted
 * slot" *was* the watcher. The game now sends counters for every present player
 * (57 of 57 slots in the replayed trial, in every tick bucket), so that test is
 * never true again and the derivation had to move to the roster, which states
 * slot → `characterId` and can be matched against the character we are.
 */
describe('the watcher’s own slot', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.ownId = null;
        game.readOwnId = null;
        game.storedRoster = null;
        game.guildMembers = {};
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Badger']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        game.ownId = null;
        game.readOwnId = null;
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    /** A tick where every slot in the roster carries counters, as the game now sends them */
    const everyoneCounts = () => ({
        battleId: 1,
        tier: 1,
        pMap: Object.fromEntries(
            Array.from({ length: 30 }, (unused, index) => [index, { cHP: 1500, mHP: 1554, atkCounter: 3 }])
        ),
        mMap: {},
    });

    test('the roster’s character id finds the watcher, whatever the counters cover', () => {
        game.ownName = 'Player20';
        game.ownId = 900020;
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](everyoneCounts());

        // The old rule's precondition is gone: the whole party is counted
        expect(guildTrialDamage.countedSlots.size).toBe(30);
        // …and the watcher is still found, because the roster says where they are
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: '19', name: 'Player20', characterId: 900020 });
    });

    test('a spectated new battle notes the roster’s counter stats for bleed attribution', () => {
        // Without them a bleed tick on a monster-attack tick stayed a counted hit
        // for every member, since nobody was known to be unable to counter
        const withParry = structuredClone(NEW_GUILD_BATTLE);
        withParry.players[0] = {
            ...withParry.players[0],
            combatDetails: { ...(withParry.players[0].combatDetails || {}), combatStats: { parry: 0.08 } },
        };
        game.wsHandlers.new_guild_battle(withParry);

        expect(guildTrialDamage.state.counterStats?.[0]).toBeTruthy();
    });

    test('an id the roster does not list leaves the slot unknown', () => {
        // Watching a trial you are not fighting in. Refusing to guess is the
        // whole point: a wrong own slot is somebody else's damage under your name
        game.ownName = 'Spectator';
        game.ownId = 999999;
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](everyoneCounts());

        expect(guildTrialDamage._ownIdentity().slot).toBeNull();
    });

    test('with no roster and no id map, a lone counted slot is not the watcher', () => {
        // The rung that used to answer here read one counted slot as the
        // viewer, from a stream that sent counters for the viewer alone. The
        // game now sends them for every present player and `countedSlots`
        // accumulates over the wave, so one counted slot means one player was
        // ever present — while spectating, whoever was fighting. Neither
        // exact-id source can speak, so the honest answer is null.
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 3000, mHP: 3100 }, 2: { cHP: 2600, mHP: 2612, atkCounter: 4 } },
            mMap: {},
        });

        expect(guildTrialDamage.roster).toEqual({});
        expect(guildTrialDamage.slotIds).toEqual({});
        expect(guildTrialDamage.countedSlots.size).toBe(1);
        // The name is still read — it is who is at the keyboard — but it binds
        // to no slot, which is what `allowed()` gates on
        expect(guildTrialDamage._ownIdentity()).toEqual({
            slot: null,
            name: 'MillenniumTest',
            characterId: 900002,
        });
    });

    test('and the watcher’s row reads as a placeholder rather than a name', () => {
        // The cost the maintainer accepted, stated as an assertion: with the
        // rung gone the counted slot is named "Player 3", and `nameCoverage`
        // reports it as a placeholder so the report can say so. A guess would
        // have been a figure to act on; a placeholder is correctable.
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        // Two ticks: `countedSlots` is filled after the naming pass, so the
        // removed rung only ever had something to say from the second tick on
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 3000, mHP: 3100 }, 2: { cHP: 2600, mHP: 2612, atkCounter: 4 } },
            mMap: {},
        });
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 2990, mHP: 3100 }, 2: { cHP: 2590, mHP: 2612, atkCounter: 5 } },
            mMap: {},
        });

        const report = guildTrialDamage.breakdown();
        expect(report.names['2'].source).toBe('placeholder');
        expect(report.nameCoverage.placeholders).toContain(report.names['2'].name);
        // …and nothing anywhere wears the watcher's name off a guess
        for (const entry of Object.values(report.names)) expect(entry.name).not.toBe('MillenniumTest');
    });

    test('the roster still answers where a lone slot is counted', () => {
        // The removal takes nothing from the exact-id rungs: same one-counted-
        // slot shape, but the game stated who holds it.
        game.ownName = 'Player20';
        game.ownId = 900020;
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 1,
            tier: 1,
            pMap: { 19: { cHP: 1620, mHP: 1620, atkCounter: 4 } },
            mMap: {},
        });

        expect(guildTrialDamage.countedSlots.size).toBe(1);
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: '19', name: 'Player20', characterId: 900020 });
    });

    test('the id map still answers where a lone slot is counted', () => {
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers.new_guild_battle({
            type: 'new_guild_battle',
            battleId: 4,
            tier: 1,
            players: [{ character: { id: 900001 } }, { character: { id: 900002 } }, { character: { id: 900003 } }],
            monsters: [],
        });
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 4,
            tier: 1,
            pMap: { 2: { cHP: 1500, mHP: 1554, atkCounter: 3 } },
            mMap: {},
        });

        expect(guildTrialDamage.roster).toEqual({});
        expect(guildTrialDamage.countedSlots).toEqual(new Set(['2']));
        // The counted slot is 2; the id map says the watcher is slot 1, and the
        // id map is what is believed
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: '1', name: 'MillenniumTest', characterId: 900002 });
    });

    test('a character switch with a lone counted slot still binds nobody', () => {
        game.ownName = 'MillenniumTest';
        let reads = 0;
        game.readOwnId = () => (reads++ === 0 ? 900002 : 900003);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 3000, mHP: 3100 }, 2: { cHP: 2600, mHP: 2612, atkCounter: 4 } },
            mMap: {},
        });

        reads = 0;
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: null, name: null, characterId: null });
    });

    test('a character switch mid-resolution binds nobody', () => {
        // The documented race: identity is mutable global state, so it is read
        // before the derivation and verified after it. A switch between the two
        // reads yields no own slot at all — the departing character's name must
        // never be pinned to the arriving character's slot.
        game.ownName = 'Player20';
        let reads = 0;
        game.readOwnId = () => (reads++ === 0 ? 900020 : 900021);
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](everyoneCounts());

        reads = 0;
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: null, name: null, characterId: null });
    });
});

/**
 * The messages a guild trial actually opens and closes with.
 *
 * Replayed from a guildmate's raw recording — 81,725 events across one trial
 * hour — kept verbatim in `guild-trial-messages.fixture.js`. `new_guild_battle`
 * is the message this feature spent three rounds working around the absence of.
 */
/**
 * The slot → character id map, and the row that used to say "Player N".
 *
 * The watcher's own row fell back to a placeholder whenever the tier-opening
 * `new_guild_battle` was missed — a refresh mid-tier, with the next one an hour
 * away — because the only thing that knew which slot was theirs was the named
 * roster, and the named roster is wiped per wave and refilled from exactly that
 * message. It also drops any slot it cannot put a *name* to, though the payload
 * states that slot's `character.id` regardless. The id map keeps those ids.
 *
 * The stakes are one-sided, and every test here is about the wrong half: the
 * `own` rung in `resolveUnitNames` claims its slot ahead of portrait and vitals
 * evidence, so a wrong own slot pins the watcher's name to a guildmate's damage
 * where a missing one merely leaves a correctable placeholder. Exact id match
 * or nothing.
 */
describe('the watcher’s slot from the id map', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();

    /** A tier opening whose players carry ids and no names at all — the trimmed payload */
    const idsOnly = (battleId = 1, tier = 1) => ({
        type: 'new_guild_battle',
        battleId,
        tier,
        players: [{ character: { id: 900001 } }, { character: { id: 900002 } }, { character: { id: 900003 } }],
        monsters: [],
    });

    /** A tick of that fight, with everybody counted as the game now sends them */
    const tick = (battleId = 1, tier = 1) => ({
        battleId,
        tier,
        pMap: {
            0: { cHP: 1500, mHP: 1554, atkCounter: 3 },
            1: { cHP: 1500, mHP: 1554, atkCounter: 3 },
            2: { cHP: 1500, mHP: 1554, atkCounter: 3 },
        },
        mMap: {},
    });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.ownId = null;
        game.readOwnId = null;
        game.storedRoster = null;
        game.guildMembers = {};
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Badger']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        game.ownId = null;
        game.readOwnId = null;
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('an unnamed roster still says which slot is the watcher’s', () => {
        // Nothing can name these slots — the payload trimmed the names and the
        // guild roster is empty — so `rosterFromBattle` gives back nothing at
        // all. The ids it discarded are the whole answer to "which one is me".
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers.new_guild_battle(idsOnly());
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick());

        expect(guildTrialDamage.roster).toEqual({});
        expect(guildTrialDamage.slotIds).toEqual({ 0: 900001, 1: 900002, 2: 900003 });
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: '1', name: 'MillenniumTest', characterId: 900002 });
        // …and the name binds, where the row used to read "Player 2"
        expect(guildTrialDamage.breakdown().names['1']).toMatchObject({ name: 'MillenniumTest', source: 'own' });
    });

    test('an id the map does not list yields a placeholder, not a guess', () => {
        // Watching a trial you are not in. Two other slots are counted and
        // unnamed; naming one of them yours would be the whole failure mode
        game.ownName = 'Spectator';
        game.ownId = 999999;
        game.wsHandlers.new_guild_battle(idsOnly());
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick());

        expect(guildTrialDamage._ownIdentity().slot).toBeNull();
        const names = guildTrialDamage.breakdown().names;
        for (const entry of Object.values(names)) expect(entry.name).not.toBe('Spectator');
    });

    test('a previous battle’s map cannot answer for this one', () => {
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers.new_guild_battle(idsOnly(1, 1));
        expect(guildTrialDamage._ownIdentity().slot).toBe('1');

        // A different fight starts and states nothing: the slots have re-dealt,
        // so last fight's map describes whoever now holds those indexes
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(2, 1));

        expect(guildTrialDamage.slotIds).toEqual({});
        expect(guildTrialDamage._ownIdentity().slot).toBeNull();
    });

    test('a new tier of the same battle re-deals the map too', () => {
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers.new_guild_battle(idsOnly(1, 1));
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick(1, 2));

        // `players[]` is re-stated per tier in an order that is not stable, so
        // the tier boundary voids the map exactly as it voids the roster
        expect(guildTrialDamage.slotIds).toEqual({});
        expect(guildTrialDamage._ownIdentity().slot).toBeNull();
    });

    test('a character switch mid-resolution binds nobody', () => {
        // Identity is mutable global state: read before the walk, verified
        // after it. The departing character's name must never land on the
        // arriving character's slot.
        game.ownName = 'MillenniumTest';
        game.wsHandlers.new_guild_battle(idsOnly());
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick());

        let reads = 0;
        game.readOwnId = () => (reads++ === 0 ? 900002 : 900003);
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: null, name: null, characterId: null });
    });

    test('the named roster still wins where it applies', () => {
        // The map is a second source, not a replacement: the roster answers
        // first and its answer is unchanged by any of this
        game.ownName = 'Player20';
        game.ownId = 900020;
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        expect(Object.keys(guildTrialDamage.roster).length).toBe(30);
        expect(guildTrialDamage._ownIdentity()).toEqual({ slot: '19', name: 'Player20', characterId: 900020 });
    });

    test('the map survives a refresh mid-tier and is adopted', async () => {
        // The case the whole change exists for: `new_guild_battle` fires once
        // per tier, so a refresh has nothing on the wire to wait for
        game.ownName = 'MillenniumTest';
        game.ownId = 900002;
        game.wsHandlers.new_guild_battle(idsOnly());
        expect(game.storedRoster).toMatchObject({ battleId: 1, tier: 1, ownerId: 900002 });
        expect(game.storedRoster.slotIds).toEqual({ 0: 900001, 1: 900002, 2: 900003 });

        // The refresh: a fresh page-load holds none of the in-memory state
        guildTrialDamage.cleanup();
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        await vi.advanceTimersByTimeAsync(0);

        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick());
        expect(guildTrialDamage.breakdown().names['1']).toMatchObject({ name: 'MillenniumTest', source: 'own' });
    });

    test('a stored map another character wrote is refused', async () => {
        // Same battle, same tier, different character at the keyboard. The map
        // is only ever read to answer "which slot is me", and a map recorded by
        // somebody else is refused outright rather than trusted to not match.
        game.storedRoster = {
            battleId: 1,
            tier: 1,
            roster: {},
            slotIds: { 0: 900001, 1: 900002, 2: 900003 },
            ownerId: 900002,
            at: Date.now(),
        };
        game.ownName = 'OtherCharacter';
        game.ownId = 900003;
        guildTrialDamage.cleanup();
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        await vi.advanceTimersByTimeAsync(0);

        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick());

        expect(guildTrialDamage.slotIds).toEqual({});
        expect(guildTrialDamage._ownIdentity().slot).toBeNull();
        const names = guildTrialDamage.breakdown().names;
        for (const entry of Object.values(names)) expect(entry.name).not.toBe('OtherCharacter');
    });
});

describe('the tier-opening message', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        game.guildMembers = {};
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Badger']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('the roster names every unit, in slot order', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[1]);

        const report = guildTrialDamage.breakdown();
        // Verified against the recording: pMap key "19" is players[19]
        expect(report.names['19']).toMatchObject({ name: 'Player20', source: 'roster' });
        expect(report.names['0']).toMatchObject({ name: 'Player01', source: 'roster' });
        expect(report.nameCoverage.placeholders).toEqual([]);
        expect(report.nameCoverage.of).toBe(30);
    });

    test('a character id comes with each name, so a unit can be known to be you', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        expect(guildTrialDamage.breakdown().roster['19']).toMatchObject({ name: 'Player20' });
        expect(guildTrialDamage.breakdown().roster['0'].characterId).toBe(900001);
    });

    test('a slot the battle names by id only is still named, from the guild roster', () => {
        // Reported live, in a 48-player trial: rows read "Player 7", "Player
        // 10", "Player 36" for real members interleaved with real names
        // elsewhere. The message that opens each tier had carried the id for
        // these slots but not the name; the guild already knows it.
        game.guildMembers = { 900001: 'Atlan', 900002: 'Bilibili' };
        const trimmed = {
            ...NEW_GUILD_BATTLE,
            players: NEW_GUILD_BATTLE.players.map((player, index) =>
                index < 2 ? { ...player, character: { id: player.character.id }, name: undefined } : player
            ),
        };
        game.wsHandlers.new_guild_battle(trimmed);

        const report = guildTrialDamage.breakdown();
        expect(report.names['0']).toMatchObject({ name: 'Atlan', source: 'roster' });
        expect(report.names['1']).toMatchObject({ name: 'Bilibili', source: 'roster' });
        expect(report.nameCoverage.placeholders).toEqual([]);
    });

    test('an id the guild roster does not know either falls through, rather than a wrong guess', () => {
        game.guildMembers = {};
        const trimmed = {
            ...NEW_GUILD_BATTLE,
            players: NEW_GUILD_BATTLE.players.map((player, index) =>
                index === 0 ? { ...player, character: { id: player.character.id }, name: undefined } : player
            ),
        };
        game.wsHandlers.new_guild_battle(trimmed);
        // Slot 0 earns no roster entry, so it is only named once a tick asks
        // `resolveUnitNames` to place it — nothing else can match it here
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            type: 'guild_battle_updated',
            battleId: 1,
            tier: 1,
            pMap: { 0: { cHP: 100, mHP: 100 } },
            mMap: {},
        });

        const report = guildTrialDamage.breakdown();
        expect(report.names['0'].source).toBe('placeholder');
    });

    test('the roster outranks a name already resolved from a build', () => {
        // A viewer who joined mid-tier matched by vitals; the roster then states
        // the answer, and a stated answer is not overruled by an inferred one
        game.loadouts = [
            {
                name: 'SomebodyElse',
                at: 1,
                rows: [
                    { label: 'Max HP', value: '1,620' },
                    { label: 'Max MP', value: '1,929' },
                ],
            },
        ];
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
        expect(guildTrialDamage.breakdown().names['19'].source).toBe('vitals');

        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
        expect(guildTrialDamage.breakdown().names['19']).toMatchObject({ name: 'Player20', source: 'roster' });
    });

    test('a tick’s abilityHrid is filed under the player who cast it', () => {
        game.casts = [];
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const tick = {
            ...GUILD_BATTLE_TICKS[1],
            pMap: {
                0: { cHP: 100, mHP: 100, abilityHrid: '/abilities/fireball' },
                1: { cHP: 100, mHP: 100, isAutoAtk: true },
            },
        };
        game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);

        // Slot 0 is named by the roster; slot 1 carried no ability, so nothing
        // is filed for it — an auto-attack classifies nobody
        expect(game.casts).toEqual([['Player01', '/abilities/fireball']]);
    });

    test('a slot no source could name files nothing', () => {
        // A placeholder is a slot, not a person, and evidence attached to one
        // would move to somebody else at the next tier's re-deal
        game.casts = [];
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            type: 'guild_battle_updated',
            battleId: 77,
            tier: 1,
            pMap: { 4: { cHP: 100, mHP: 100, abilityHrid: '/abilities/fireball' } },
            mMap: {},
        });

        expect(game.casts).toEqual([]);
    });

    test('a page refresh mid-tier reads the roster back, for the same battle only', async () => {
        // `new_guild_battle` fires once per tier and never again, so a refresh
        // lost every name until the next tier: "Player 2" and "Player 3" on a
        // leaderboard whose roster had been on the wire minutes earlier
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        expect(game.storedRoster).toMatchObject({ battleId: 1 });

        // The refresh: a fresh page-load holds none of the in-memory state
        guildTrialDamage.cleanup();
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        await vi.advanceTimersByTimeAsync(0);

        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
        expect(guildTrialDamage.breakdown().names['19']).toMatchObject({ name: 'Player20', source: 'roster' });
    });

    test('another battle’s stored roster stays unused', async () => {
        game.storedRoster = {
            battleId: 999,
            roster: { 19: { name: 'SomebodyElse', characterId: 1 } },
            at: Date.now(),
        };
        guildTrialDamage.cleanup();
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        await vi.advanceTimersByTimeAsync(0);

        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
        expect(guildTrialDamage.breakdown().names['19'].source).toBe('placeholder');
    });

    test('a stored roster another character or another guild wrote lends no names', async () => {
        // Same battle id and tier — every capture reads battleId 1 — but not this watcher's
        const stored = (extra) => ({
            battleId: GUILD_BATTLE_TICKS[2].battleId,
            tier: GUILD_BATTLE_TICKS[2].tier,
            roster: { 19: { name: 'SomebodyElse', characterId: 1 } },
            slotIds: {},
            at: Date.now(),
            ...extra,
        });
        const refresh = async () => {
            guildTrialDamage.cleanup();
            guildTrialDamage.storedRoster = null;
            guildTrialDamage.initialize();
            await vi.advanceTimersByTimeAsync(0);
            game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
            return guildTrialDamage.breakdown().names['19'];
        };

        game.ownId = 888;
        game.storedRoster = stored({ ownerId: 777 });
        expect((await refresh()).source).toBe('placeholder');

        game.storedRoster = stored({ ownerId: 888, guildName: 'Milky Way' });
        guildTrialDamage.setGuildName('Andromeda', 888);
        expect((await refresh()).source).toBe('placeholder');

        // The same character in the same guild still gets its names back
        game.storedRoster = stored({ ownerId: 888, guildName: 'Andromeda' });
        expect((await refresh()).name).toBe('SomebodyElse');
        guildTrialDamage.setGuildName(null, null);
        game.ownId = null;
    });

    test('two alts of one guild each read back their own roster, never the other’s', async () => {
        game.rosterKeys = {};
        try {
            game.ownId = 888;
            guildTrialDamage.setGuildName('Milky Way', 888);
            game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
            expect(game.rosterKeys['Milky Way|888']).toMatchObject({ battleId: 1, ownerId: 888 });

            // The alt arrives: the main's roster in hand is dropped, and the alt's own scope (empty) is read
            game.ownId = 999;
            guildTrialDamage.setGuildName('Milky Way', 999);
            await vi.advanceTimersByTimeAsync(0);
            expect(guildTrialDamage.storedRoster).toBeNull();
            guildTrialDamage.cleanup();
            guildTrialDamage.initialize();
            await vi.advanceTimersByTimeAsync(0);
            game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
            expect(guildTrialDamage.breakdown().names['19'].source).toBe('placeholder');

            // Back on the main, a refresh still finds its names
            game.ownId = 888;
            guildTrialDamage.setGuildName('Milky Way', 888);
            guildTrialDamage.cleanup();
            guildTrialDamage.storedRoster = null;
            guildTrialDamage.initialize();
            await vi.advanceTimersByTimeAsync(0);
            game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
            expect(guildTrialDamage.breakdown().names['19']).toMatchObject({ name: 'Player20', source: 'roster' });
        } finally {
            game.rosterKeys = null;
            guildTrialDamage.setGuildName(null, null);
            game.ownId = null;
        }
    });

    test('a refresh reads the roster back once the guild’s name arrives after start-up', async () => {
        game.rosterKeys = {};
        try {
            game.ownId = 888;
            guildTrialDamage.setGuildName('Milky Way', 888);
            game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

            // The refresh: start-up knows the character but not yet the guild
            guildTrialDamage.cleanup();
            guildTrialDamage.setGuildName(null, 888);
            guildTrialDamage.storedRoster = null;
            guildTrialDamage.initialize();
            await vi.advanceTimersByTimeAsync(0);
            expect(guildTrialDamage.storedRoster).toBeNull();
            guildTrialDamage.setGuildName('Milky Way', 888);
            await vi.advanceTimersByTimeAsync(0);

            game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[2]);
            expect(guildTrialDamage.breakdown().names['19']).toMatchObject({ name: 'Player20', source: 'roster' });
        } finally {
            game.rosterKeys = null;
            guildTrialDamage.setGuildName(null, null);
            game.ownId = null;
        }
    });

    test('a roster read that lands after a tier began does not replace the newer one', async () => {
        game.rosterKeys = {};
        try {
            game.ownId = 888;
            guildTrialDamage.setGuildName('Milky Way', 888);
            const older = {
                battleId: 1,
                tier: 1,
                roster: {},
                slotIds: {},
                ownerId: 888,
                guildName: 'Milky Way',
                at: 1,
            };
            game.rosterKeys['Milky Way|888'] = older;
            // …and under the unscoped read a build before per-character keys made
            game.rosterKeys['|'] = older;
            const reading = guildTrialDamage._restoreStoredRoster();
            game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
            const fresh = guildTrialDamage.storedRoster;
            await reading;
            expect(guildTrialDamage.storedRoster).toBe(fresh);
        } finally {
            game.rosterKeys = null;
            guildTrialDamage.setGuildName(null, null);
            game.ownId = null;
        }
    });

    test('a stored duplicate of the watcher’s name heals on the next tick', () => {
        // The user's own export, verbatim: names held {0: MillenniumTest
        // (portrait), 2: MillenniumTest (vitals)} with countedSlots ['2'] —
        // the ended-trial summary ranked the user at positions 1 and 3 while
        // SarinTest went missing. The resolver now refuses the watcher's name
        // anywhere but the slot an exact character-id match puts them in, so
        // the next tick corrects the stored mislabel. Nothing here states an
        // id — no roster, no `new_guild_battle` — so that slot is unknown and
        // *both* copies go, leaving placeholders the portrait or vitals may
        // still fill. That is the point of dropping the counted-slot guess: it
        // would have re-pinned the name to slot 2 on nothing but a counter.
        game.ownName = 'MillenniumTest';
        // A wave is under way…
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 3000, mHP: 3100 }, 2: { cHP: 2600, mHP: 2612, atkCounter: 4 } },
            mMap: {},
        });
        // …and holds the poisoned state the old build wrote: the watcher's
        // name on two slots at once
        guildTrialDamage.unitNames = {
            0: { name: 'MillenniumTest', source: 'portrait' },
            2: { name: 'MillenniumTest', source: 'vitals' },
        };
        guildTrialDamage.names = { 0: 'MillenniumTest', 2: 'MillenniumTest' };
        guildTrialDamage.countedSlots.add('2');

        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 7,
            tier: 1,
            pMap: { 0: { cHP: 2990, mHP: 3100 }, 2: { cHP: 2590, mHP: 2612, atkCounter: 5 } },
            mMap: {},
        });

        const names = guildTrialDamage.breakdown().names;
        expect(names['2'].source).toBe('placeholder');
        expect(names['0'].name).not.toBe('MillenniumTest');
        // …and the summary the ended-trial report reads from carries the fix:
        // the duplicate is gone, and the name is on nobody rather than on a
        // slot picked out by a counter
        const wearingIt = Object.values(guildTrialDamage.names).filter((name) => name === 'MillenniumTest');
        expect(wearingIt).toHaveLength(0);
    });

    test('the boss sheet arrives without anybody clicking anything', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const sheet = guildTrialDamage.breakdown().bossSheets[1];
        expect(sheet).toMatchObject({
            name: 'Trial Badger',
            tier: 1,
            hrid: '/monsters/trial_badger',
            maxHitpoints: 429_000,
            source: 'new_guild_battle',
        });
        // Ten minutes, in nanoseconds on the wire
        expect(sheet.enrageTimerMs).toBe(600_000);
        expect(sheet.stats.combatLevel).toBe(100);
    });

    test('a two-enemy wave records both bars as its wave total, keeping one as the sheet', () => {
        // The fixture fields two Trial Badgers; the representative sheet keeps one
        // bar, but the wave total is both, so the ceiling can price the whole kill
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const sheet = guildTrialDamage.breakdown().bossSheets[1];
        expect(sheet.maxHitpoints).toBe(429_000);
        expect(sheet.waveHitpoints).toBe(858_000);
        expect(sheet.waveCount).toBe(2);
    });

    test('and confirms the participant rule again', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const report = guildTrialDamage.breakdown();
        expect(report.participants).toBe(30);
        // 330,000 base health with thirty in the trial: 330,000 × 1.30
        expect(report.bossSheets[1].maxHitpoints).toBe(Math.round(330_000 * 1.3));
    });

    test('it identifies the encounter without the fight view being open', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const report = guildTrialDamage.breakdown();
        expect(report.encounter).toBe('badger');
        expect(report.bossName).toBe('Trial Badger');
    });

    test('it is the tier boundary, so a fresh wave is never read as a heal', () => {
        const serverStart = Date.parse(NEW_GUILD_BATTLE.combatStartTime);
        vi.setSystemTime(serverStart + 415);
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        // The fight view opened a while into the tier: what the boss lost unwatched is nobody's here
        vi.setSystemTime(serverStart + 60_000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            ...GUILD_BATTLE_TICKS[0],
            mMap: { 0: { cHP: 10_000, mHP: 429_000, dmgCounter: 5 } },
        });

        vi.setSystemTime(serverStart + 200_000 + 415);
        game.wsHandlers.new_guild_battle({
            ...NEW_GUILD_BATTLE,
            tier: 2,
            combatStartTime: new Date(serverStart + 200_000).toISOString(),
        });
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            ...GUILD_BATTLE_TICKS[0],
            tier: 2,
            mMap: { 0: { cHP: 468_000, mHP: 468_000, dmgCounter: 6 } },
        });

        const report = guildTrialDamage.breakdown();
        expect(report.tier).toBe(2);
        expect(report.totalDamage).toBe(0);
        // And the boundary is stamped, so a tier's duration is exact
        expect(report.tierStarts).toEqual({ 1: serverStart, 2: serverStart + 200_000 });
    });

    test('tier starts keep known server times through late restatements', () => {
        const serverStart = Date.parse(NEW_GUILD_BATTLE.combatStartTime);
        vi.setSystemTime(serverStart + 415);
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        vi.setSystemTime(serverStart + 30_000);
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        expect(guildTrialDamage.breakdown().tierStarts[1]).toBe(serverStart);

        const withoutStamp = structuredClone(NEW_GUILD_BATTLE);
        delete withoutStamp.combatStartTime;
        vi.setSystemTime(serverStart + 60_000);
        game.wsHandlers.new_guild_battle(withoutStamp);
        expect(guildTrialDamage.breakdown().tierStarts[1]).toBe(serverStart);
    });

    test('tier starts preserve the first receipt when the server time is unavailable', () => {
        const withoutStamp = structuredClone(NEW_GUILD_BATTLE);
        delete withoutStamp.combatStartTime;
        game.wsHandlers.new_guild_battle(withoutStamp);

        vi.setSystemTime(at + 30_000);
        game.wsHandlers.new_guild_battle(withoutStamp);
        expect(guildTrialDamage.breakdown().tierStarts[1]).toBe(at);
    });

    test('the end message closes the trial rather than leaving it to go quiet', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        expect(guildTrialDamage.breakdown().active).toBe(true);

        vi.setSystemTime(at + 3_600_000);
        game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);

        const report = guildTrialDamage.breakdown();
        expect(report.active).toBe(false);
        expect(report.endedAt).toBe(at + 3_600_000);
    });

    test('another trial’s ending is not this one’s', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers.end_guild_battle({
            type: 'end_guild_battle',
            battleId: 9,
            trialHrid: '/guild_combat/chameleon',
        });

        expect(guildTrialDamage.breakdown().endedAt).toBeNull();
    });

    test('a malformed opening message is logged rather than thrown', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => game.wsHandlers.new_guild_battle(null)).not.toThrow();
        expect(() => game.wsHandlers.new_guild_battle({ players: 'nope', monsters: 7 })).not.toThrow();
        expect(() => game.wsHandlers.end_guild_battle(undefined)).not.toThrow();
        spy.mockRestore();
    });
});

describe('only your own damage is measured', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    test('the slot the game streams counters for is recorded, and it is one', () => {
        // 4,939 of 81,641 ticks carried counters, always on a single entry —
        // index 19, the recording client's own character
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        for (const tick of GUILD_BATTLE_TICKS) game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);

        const report = guildTrialDamage.breakdown();
        expect(report.countedSlots).toEqual(['19']);
        expect(report.countedNames).toEqual(['Player20']);
        expect(report.splitFromCounters).toBe(true);
    });

    test('a row says whether it is the measured one', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);

        const swing = (atk, dmg, hp) => ({
            type: 'guild_battle_updated',
            battleId: 1,
            tier: 1,
            pMap: { 19: { cHP: 1620, mHP: 1620, cMP: 1929, mMP: 1929, atkCounter: atk, isAutoAtk: true } },
            mMap: { 0: { cHP: hp, mHP: 429_000, dmgCounter: dmg, critCounter: 0 } },
        });

        game.wsHandlers[GUILD_BATTLE_MESSAGE](swing(1, 1, 429_000));
        vi.setSystemTime(at + 250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](swing(2, 2, 428_000));

        const row = guildTrialDamage.breakdown().players.find((entry) => entry.name === 'Player20');
        expect(row.measured).toBe(true);
        expect(row.damage).toBe(1000);
    });
});

describe('the game’s own end-of-trial stats, saved for comparison', () => {
    const at = new Date('2026-08-14T18:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        game.storedStats = null;
        game.guildMembers = {};
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    test('reported totals are named through the roster and exposed for comparison', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        guildTrialDamage.encounter = 'badger';
        game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 900001,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 1_000_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 50_000,
                },
                {
                    characterId: 900002,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 400_000,
                    healingDone: 20_000,
                    premitigatedDamageTaken: 10_000,
                },
                // A skilling line and an unknown character id are both dropped.
                {
                    characterId: 900001,
                    trialHrid: '/guild_skilling/crafting',
                    damageDealt: 999,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
                {
                    characterId: 111111,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 123,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.reported.Player01).toEqual({ damage: 1_000_000, healing: 0, taken: 50_000 });
        expect(report.reported.Player02).toEqual({ damage: 400_000, healing: 20_000, taken: 10_000 });
        expect(Object.keys(report.reported)).toEqual(['Player01', 'Player02']);
    });

    test('an id this trial never happened to name is still named, from the guild roster', () => {
        // No `new_guild_battle` at all this test — a viewer whose tab opened
        // after every tier's opening message had already gone by. The
        // end-of-trial stats carry the id regardless, and the guild roster
        // is what fills in the name `characterNames` never got a chance to.
        game.guildMembers = { 900007: 'Cleric' };
        guildTrialDamage.encounter = 'badger';
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 900007,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 250_000,
                    healingDone: 5_000,
                    premitigatedDamageTaken: 1_000,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.reported.Cleric).toEqual({ damage: 250_000, healing: 5_000, taken: 1_000 });
    });

    describe('members nothing can name', () => {
        afterEach(() => {
            game.ownId = null;
            game.guildMembers = {};
            game.storedStats = null;
            game.statsSaves = [];
            guildTrialDamage.storedStats = {};
        });
        const line = (characterId, damageDealt) => ({
            characterId,
            trialHrid: '/guild_combat/badger',
            damageDealt,
            healingDone: 0,
            premitigatedDamageTaken: 0,
        });
        // 900001 and 900002 are named by the battle's roster; 911103 and 911104 by nothing until later
        const send = async (ids) => {
            game.wsHandlers.guild_trial_stats_updated({ guildTrialStatList: ids.map((id) => line(id, id % 10)) });
            await vi.advanceTimersByTimeAsync(1000);
        };

        /** Everything a message leaves behind that is stored, synced or read by the ledger */
        const written = async (ids, { lateRoster = false } = {}) => {
            vi.setSystemTime(at);
            game.ownId = 111;
            game.statsSaves = [];
            game.storedStats = null;
            guildTrialDamage.reset();
            guildTrialDamage.storedStats = {};
            guildTrialDamage.statsScope = { guildName: 'Milky Way', characterId: 111 };
            game.guildMembers = {};
            game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
            guildTrialDamage.encounter = 'badger';
            // A watched fight, so the live save and the measured snapshot have something in them
            for (const tick of GUILD_BATTLE_TICKS.slice(0, 3)) {
                game.wsHandlers[GUILD_BATTLE_MESSAGE](tick);
                await vi.advanceTimersByTimeAsync(1000);
            }
            game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);
            await send(ids);
            if (lateRoster) game.guildMembers = { 911103: 'Late', 911104: 'Later' };
            const report = guildTrialDamage.breakdown();
            await vi.advanceTimersByTimeAsync(1000);
            const stored = JSON.stringify({
                saves: game.statsSaves,
                live: guildTrialDamage._serializeLive(),
                names: guildTrialDamage.characterNames,
                reported: report.reported,
                measured: report.reportedMeasured,
                storedStats: report.storedStats,
            });
            return { stored, report };
        };

        test('are written nowhere: the writes match a message without them', async () => {
            const named = await written([900001, 900002]);
            const mixed = await written([900001, 900002, 911103, 911104]);
            const { live, measured } = JSON.parse(named.stored);
            expect(live).toBeTruthy();
            expect(Object.keys(measured).length).toBeGreaterThan(0);
            const late = await written([900001, 900002, 911103, 911104], { lateRoster: true });
            const nobody = await written([911103, 911104]);

            expect(mixed.stored).toBe(named.stored);
            expect(late.stored).toBe(named.stored);
            // A message naming nobody leaves what no message at all leaves
            expect(nobody.stored).toBe((await written([])).stored);
            expect(nobody.report.reported).toBe(null);
            // Only the screen rows differ
            expect(mixed.report.reportedUnnamed).toEqual({
                [unnamedRowName(2)]: { damage: 7, healing: 0, taken: 0 },
            });
            expect(late.report.reportedUnnamed).toEqual({
                Late: { damage: 3, healing: 0, taken: 0 },
                Later: { damage: 4, healing: 0, taken: 0 },
            });
            expect(nobody.report.reportedUnnamed).toBe(null);
        });

        test('a message naming nobody shows once the names arrive, and goes with the next fight', async () => {
            const nobody = await written([911103, 911104], { lateRoster: true });
            expect(Object.keys(nobody.report.reportedUnnamed)).toEqual(['Late', 'Later']);

            game.wsHandlers.new_guild_battle({ ...NEW_GUILD_BATTLE, battleId: 777 });
            expect(guildTrialDamage.breakdown().reportedUnnamed).toBe(null);
        });
    });

    test('a different trial’s stats do not land on this one', () => {
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        guildTrialDamage.encounter = 'hedgehog';
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 900001,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 1,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
            ],
        });
        expect(guildTrialDamage.breakdown().reported).toBe(null);
    });

    test('the other combat trial’s stats are stored as a roster, without a measurement claim', async () => {
        // The other boss fight's members were never in any message this client
        // watched — the guild roster is what names their ids
        game.guildMembers = { 910011: 'Tank', 910012: 'Cleric' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        guildTrialDamage.encounter = 'hedgehog';
        game.wsHandlers.end_guild_battle({ ...END_GUILD_BATTLE, trialHrid: '/guild_combat/hedgehog' });
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 900001,
                    trialHrid: '/guild_combat/hedgehog',
                    damageDealt: 500_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
                {
                    characterId: 910011,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 750_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 2_000,
                },
                {
                    characterId: 910012,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 0,
                    healingDone: 90_000,
                    premitigatedDamageTaken: 0,
                },
                // A skilling line still files nowhere
                {
                    characterId: 910011,
                    trialHrid: '/guild_skilling/crafting',
                    damageDealt: 999,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        // The comparison card's own pair is still only the spectated encounter's
        expect(Object.keys(report.reported)).toEqual(['Player01']);
        // …but the unwatched fight's roster is stored beside it, which is what
        // the attendance ledger reads as participation evidence
        expect(Object.keys(report.storedStats).sort()).toEqual(['badger', 'hedgehog']);
        expect(Object.keys(report.storedStats.badger.reported).sort()).toEqual(['Cleric', 'Tank']);
        expect(report.storedStats.badger.reported.Tank).toEqual({ damage: 750_000, healing: 0, taken: 2_000 });
        // A roster, not a measurement: nothing was watched there, and the
        // entry says so rather than claiming a measurement that found nobody
        expect(report.storedStats.badger.measured).toBe(null);
        expect(report.storedStats.hedgehog.measured).not.toBe(null);
        // …and both reach disk, so a refresh (and the recorder) read them back.
        // The write is fire-and-forget, so let its microtasks settle first
        await vi.advanceTimersByTimeAsync(0);
        expect(Object.keys(game.storedStats.trials).sort()).toEqual(['badger', 'hedgehog']);
        expect(game.storedStats.trials.badger.measured).toBe(null);
    });

    test('with no spectated encounter, two trials’ stats claim no card but both are stored', () => {
        game.guildMembers = { 910011: 'Tank', 910012: 'Cleric' };
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 910011,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 1,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
                {
                    characterId: 910012,
                    trialHrid: '/guild_combat/hedgehog',
                    damageDealt: 2,
                    healingDone: 0,
                    premitigatedDamageTaken: 0,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        // Guessing which of the two was watched would pin the measurement to
        // the wrong fight, so neither becomes the session's own pair
        expect(report.reported).toBe(null);
        expect(Object.keys(report.storedStats).sort()).toEqual(['badger', 'hedgehog']);
        expect(report.storedStats.badger.measured).toBe(null);
        expect(report.storedStats.hedgehog.measured).toBe(null);
    });

    test('a lone group on a client that measured nothing is a roster, not a measurement', () => {
        // The cycle's other combat fight ends first, before this client has
        // watched a single tick — no encounter, no spectator stream, no own
        // fight. "There is only one group it can be" is true of the *trial*,
        // but claiming it as this client's own would store `measured: {}` — a
        // watched-and-split-nobody claim the accuracy card draws as the
        // attribution failing — for a fight nobody here saw.
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 910011,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 750_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 2_000,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.reported).toBe(null);
        expect(report.storedStats.badger.reported.Tank.damage).toBe(750_000);
        expect(report.storedStats.badger.measured).toBe(null);
    });

    test('a lone group still becomes the session’s own once something was actually measured', () => {
        game.guildMembers = { 910011: 'Tank' };
        // The own-battle gate armed once this session, even though the
        // encounter itself was never identified — the lone group is the trial
        // that measurement belongs to
        guildTrialDamage.fights = 1;
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 910011,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 750_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 2_000,
                },
            ],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.reported).not.toBe(null);
        expect(report.storedStats.badger.measured).not.toBe(null);
    });

    test('a re-statement with nothing watched beside it does not erase the stored measurement', async () => {
        // First: the watched fight's stats land while the session still knows
        // its encounter, so the pair is stored with a measurement claim
        game.guildMembers = { 910011: 'Tank' };
        guildTrialDamage.encounter = 'badger';
        const stats = {
            guildTrialStatList: [
                {
                    characterId: 910011,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 750_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 2_000,
                },
            ],
        };
        game.wsHandlers.guild_trial_stats_updated(stats);
        await vi.advanceTimersByTimeAsync(0);
        const storedMeasured = game.storedStats.trials.badger.measured;
        expect(storedMeasured).not.toBe(null);

        // Then the same trial's rows arrive again after a reset — a websocket
        // re-delivery, or a later message re-stating an earlier fight. The
        // session no longer knows the encounter and measured nothing, so the
        // new entry carries `measured: null` — which must not overwrite the
        // week's only measurement for that fight on disk.
        guildTrialDamage.reset();
        game.wsHandlers.guild_trial_stats_updated(stats);
        await vi.advanceTimersByTimeAsync(0);

        expect(game.storedStats.trials.badger.reported.Tank.damage).toBe(750_000);
        expect(game.storedStats.trials.badger.measured).toEqual(storedMeasured);
    });

    // Player30 is the slot GUILD_BATTLE_TICKS[0] measures: stats rows must name people the fight measured
    const badgerStats = {
        guildTrialStatList: [
            {
                characterId: 900030,
                trialHrid: '/guild_combat/badger',
                damageDealt: 750_000,
                healingDone: 0,
                premitigatedDamageTaken: 2_000,
            },
        ],
    };

    test('a stats message arriving mid-fight is filed as a roster, never paired with the live tally', () => {
        // The game re-sends the message whenever its own Stats panel is opened;
        // one landing while the next fight is being watched describes an earlier trial
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[0]);
        game.wsHandlers.guild_trial_stats_updated(badgerStats);

        const report = guildTrialDamage.breakdown();
        expect(report.reported).toBe(null);
        expect(report.storedStats.badger.reported.Player30.damage).toBe(750_000);
        expect(report.storedStats.badger.measured).toBe(null);
    });

    test('the totals for a fight the game ended are paired with it however late they are fetched', () => {
        // The game sends them only when somebody opens its Combat Trial Stats
        // panel: a trial on the test server ended with no stats message at all,
        // and they arrived minutes later, when the panel was opened
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[0]);
        game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);

        vi.setSystemTime(at + 7 * 60_000);
        game.wsHandlers.guild_trial_stats_updated(badgerStats);
        expect(guildTrialDamage.breakdown().reported).toEqual({
            Player30: { damage: 750_000, healing: 0, taken: 2_000 },
        });
        expect(guildTrialDamage.breakdown().storedStats.badger.measured).not.toBe(null);
    });

    test('a stats message in a later trial week is filed as a roster, even with the old fight still held', () => {
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[0]);
        game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);

        vi.setSystemTime(at + 8 * 24 * 60 * 60_000);
        game.wsHandlers.guild_trial_stats_updated(badgerStats);
        expect(guildTrialDamage.breakdown().reported).toBe(null);
        expect(guildTrialDamage.breakdown().storedStats.badger.measured).toBe(null);
    });

    test('a quiet stream’s ending keeps the short window: a view shut mid-fight is not the end', () => {
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[0]);

        // Long enough for the stream to be called stale, and past the window
        vi.setSystemTime(at + 10 * 60_000);
        expect(guildTrialDamage.breakdown().endedByGame).toBe(false);
        game.wsHandlers.guild_trial_stats_updated(badgerStats);
        expect(guildTrialDamage.breakdown().reported).toBe(null);
    });

    test('the reconciliation still lands for an end the client missed, once the stream has gone quiet', () => {
        // The trace's own timing: the totals came 27.9 s after the end
        game.guildMembers = { 910011: 'Tank' };
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](GUILD_BATTLE_TICKS[0]);

        vi.setSystemTime(at + 28_000);
        game.wsHandlers.guild_trial_stats_updated(badgerStats);
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
        expect(guildTrialDamage.breakdown().storedStats.badger.measured).not.toBe(null);
    });

    test('a new trial does not inherit the previous one’s reported totals or boss sheets', () => {
        // First trial: Badger, tiers 1 and 2, plus its game-reported totals
        game.wsHandlers.new_guild_battle(NEW_GUILD_BATTLE);
        guildTrialDamage.encounter = 'badger';
        game.wsHandlers.end_guild_battle(END_GUILD_BATTLE);
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                {
                    characterId: 900001,
                    trialHrid: '/guild_combat/badger',
                    damageDealt: 1_000_000,
                    healingDone: 0,
                    premitigatedDamageTaken: 50_000,
                },
            ],
        });
        game.wsHandlers.new_guild_battle({ ...NEW_GUILD_BATTLE, tier: 2 });
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
        expect(Object.keys(guildTrialDamage.breakdown().bossSheets).sort()).toEqual(['1', '2']);

        // A different combat trial: a new battle id and a different encounter —
        // the badger's tier 2 sheet was never reached this trial and must not
        // linger to inflate this trial's damage ceiling, and the badger's
        // reported totals are a different trial's answer to a different card
        game.wsHandlers.new_guild_battle({
            ...NEW_GUILD_BATTLE,
            battleId: 2,
            tier: 1,
            monsters: [{ ...NEW_GUILD_BATTLE.monsters[0], hrid: '/monsters/trial_hedgehog', name: 'Trial Hedgehog' }],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.reported).toBe(null);
        expect(Object.keys(report.bossSheets)).toEqual(['1']);
        expect(report.bossSheets[1].name).toBe('Trial Hedgehog');
    });

    test('compareTrialStats pairs measured against reported with a delta', () => {
        const rows = compareTrialStats({
            reported: {
                Player01: { damage: 1000, healing: 0, taken: 100 },
                Player02: { damage: 500, healing: 0, taken: 0 },
            },
            measured: { Player01: { damage: 900, healing: 0, taken: 100 } },
        });
        // Ordered by reported damage, Player01 first.
        expect(rows.map((r) => r.name)).toEqual(['Player01', 'Player02']);
        expect(rows[0].damage.deltaPct).toBeCloseTo(-10);
        expect(rows[0].taken.deltaPct).toBe(0);
        // Player02 was never measured — 0 vs 500 reads as −100%.
        expect(rows[1].damage.deltaPct).toBeCloseTo(-100);
    });
});

describe('the week’s stats belong to one guild and character', () => {
    const at = new Date('2026-08-14T18:00:00Z').getTime();
    const tankStats = {
        guildTrialStatList: [
            {
                characterId: 910011,
                trialHrid: '/guild_combat/badger',
                damageDealt: 750_000,
                healingDone: 0,
                premitigatedDamageTaken: 2_000,
            },
        ],
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.storedStats = null;
        game.loadStats = null;
        game.statsSaves = [];
        game.testServer = false;
        game.guildMembers = { 910011: 'Tank' };
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.setGuildName(null, null);
        guildTrialDamage.cleanup();
        game.loadStats = null;
        vi.useRealTimers();
    });

    test('a character switch empties the comparisons at once and reads the arriving scope back', async () => {
        const held = { badger: { reported: { Tank: { damage: 1, healing: 0, taken: 0 } }, measured: null, at } };
        game.loadStats = async (scope) => ({ weekStart: 0, trials: scope?.guildName === 'Milky Way' ? held : {} });

        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);
        expect(Object.keys(guildTrialDamage.breakdown().storedStats)).toEqual(['badger']);

        guildTrialDamage.setGuildName(null, 222);
        expect(guildTrialDamage.breakdown().storedStats).toEqual({});
        await vi.advanceTimersByTimeAsync(0);
        expect(guildTrialDamage.breakdown().storedStats).toEqual({});
    });

    test('a save whose read straddles a switch files under the scope it arrived in and leaves memory alone', async () => {
        game.loadStats = async () => ({ weekStart: 0, trials: {} });
        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);

        // Every read from here on is held open until released
        const pending = [];
        game.loadStats = () => new Promise((resolve) => pending.push(() => resolve({ weekStart: 0, trials: {} })));
        game.wsHandlers.guild_trial_stats_updated(tankStats);
        expect(Object.keys(guildTrialDamage.storedStats)).toEqual(['badger']);

        // The switch lands while the save's read is still out
        guildTrialDamage.setGuildName('Andromeda', 111);
        for (const release of pending) release();
        await vi.advanceTimersByTimeAsync(0);

        expect(game.statsSaves).toHaveLength(1);
        expect(game.statsSaves[0].scope).toEqual({ guildName: 'Milky Way', characterId: 111 });
        expect(guildTrialDamage.breakdown().storedStats).toEqual({});
    });

    test('on the test server, stats with no fight held are filed under their own arrival’s cycle', async () => {
        // With no cycle the save was unioned into whichever cycle's blob was
        // stored — the previous one's, on a week with several
        game.testServer = true;
        game.loadStats = async () => ({ weekStart: 0, trials: {} });
        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);
        game.wsHandlers.guild_trial_stats_updated(tankStats);
        await vi.advanceTimersByTimeAsync(0);
        expect(game.statsSaves.at(-1).scope.cycleAt).toBe(at);

        // Live files as it always has
        game.testServer = false;
        game.wsHandlers.guild_trial_stats_updated(tankStats);
        await vi.advanceTimersByTimeAsync(0);
        expect(game.statsSaves.at(-1).scope.cycleAt).toBeUndefined();
    });

    test('on the test server, the week’s stats are read back only once a fight names the cycle', async () => {
        // An unscoped read before any fight is held brought the previous
        // cycle's comparisons back as this one's
        game.testServer = true;
        const reads = [];
        const earlier = { badger: { reported: { Tank: { damage: 1, healing: 0, taken: 0 } }, measured: null, at } };
        game.loadStats = async (scope) => {
            reads.push(scope);
            return { weekStart: 0, trials: Number.isFinite(scope?.cycleAt) ? {} : earlier };
        };
        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toEqual([]);
        expect(guildTrialDamage.breakdown().storedStats).toEqual({});

        vi.setSystemTime(at + 60_000);
        game.wsHandlers.new_guild_battle({
            battleId: 1,
            tier: 1,
            combatStartTime: new Date(at + 59_000).toISOString(),
            players: [{ character: { id: 910011, name: 'Tank' } }],
            monsters: [{ hrid: '/monsters/trial_badger', name: 'Trial Badger', combatDetails: {} }],
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toHaveLength(1);
        expect(Number.isFinite(reads[0].cycleAt)).toBe(true);
        expect(guildTrialDamage.breakdown().storedStats).toEqual({});
    });

    test('on live, the week’s stats are read back straight away as before', async () => {
        const reads = [];
        game.loadStats = async (scope) => {
            reads.push(scope);
            return { weekStart: 0, trials: {} };
        };
        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toHaveLength(1);
        expect(reads[0].cycleAt).toBeUndefined();
    });

    test('comparisons filed before the guild was known move onto the guild’s key', async () => {
        game.loadStats = async () => ({ weekStart: 0, trials: {} });
        guildTrialDamage.setGuildName(null, 111);
        await vi.advanceTimersByTimeAsync(0);
        game.wsHandlers.guild_trial_stats_updated(tankStats);
        await vi.advanceTimersByTimeAsync(0);

        guildTrialDamage.setGuildName('Milky Way', 111);
        await vi.advanceTimersByTimeAsync(0);
        expect(game.statsSaves.at(-1).scope).toEqual({ guildName: 'Milky Way', characterId: 111 });
        expect(Object.keys(game.statsSaves.at(-1).blob.trials)).toEqual(['badger']);
        expect(Object.keys(guildTrialDamage.breakdown().storedStats)).toEqual(['badger']);
    });
});

describe('personal combat does not leak into a spectated trial', () => {
    const at = new Date('2026-08-14T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = 'MillenniumTest';
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        // This week's trial is the Chameleon, so a personal fight against a
        // Chameleon would otherwise be mistaken for the trial by name alone.
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    // A spectated tick — enough to arm the stream and stamp `spectator.lastAt`.
    const guildTick = (hp) => ({
        type: 'guild_battle_updated',
        battleId: 7,
        tier: 2,
        pMap: { 3: { cHP: 1620, mHP: 1620, cMP: 1929, mMP: 1929 } },
        mMap: { 0: { cHP: hp, mHP: 618_000 } },
    });

    test('a member farming while watching In Progress is not folded into the split', () => {
        // Spectating.
        game.wsHandlers[GUILD_BATTLE_MESSAGE](guildTick(618_000));
        vi.setSystemTime(at + 250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](guildTick(617_000));

        // Meanwhile the client is farming a Chameleon zone — a personal fight
        // whose monster name matches the trial, exactly the case that used to be
        // mistaken for it. Its 50,000 of damage must not reach the trial: with the
        // spectator stream live, `battle_updated` is dropped as personal combat.
        vi.setSystemTime(at + 500);
        game.wsHandlers.new_battle({
            battleId: 999,
            monsters: [{ name: 'Chameleon', currentHitpoints: 100_000, maxHitpoints: 100_000 }],
            players: { 0: { character: { name: 'MillenniumTest' } } },
        });
        vi.setSystemTime(at + 750);
        game.wsHandlers.battle_updated({
            battleId: 999,
            pMap: { 0: { cHP: 3000, mHP: 3000, cMP: 500, mMP: 500, atkCounter: 1, isAutoAtk: true } },
            mMap: { 0: { cHP: 50_000, mHP: 100_000, dmgCounter: 1, critCounter: 0 } },
        });

        const report = guildTrialDamage.breakdown();
        // The personal 50,000 never lands, and the module stays a spectator.
        // The 1,000 the boss lost on the stream does — these ticks carry no
        // monster hit counter, so it is counted as un-countered damage.
        expect(report.totalDamage).toBe(1000);
        expect(report.source).toBe('spectated');
        expect(report.players.some((row) => row.name === 'MillenniumTest')).toBe(false);
    });

    test('once the spectator stream goes quiet, a real solo fight counts again', () => {
        game.wsHandlers[GUILD_BATTLE_MESSAGE](guildTick(618_000));

        // Long after the last spectated tick — the stream has stopped — a genuine
        // solo-participant fight against the trial is measured as before.
        vi.setSystemTime(at + 30_000);
        game.wsHandlers.new_battle({
            battleId: 42,
            monsters: [{ name: 'Chameleon', currentHitpoints: 100_000, maxHitpoints: 100_000 }],
            players: { 0: { character: { name: 'MillenniumTest' } } },
        });
        expect(guildTrialDamage.breakdown().active).toBe(true);
    });
});

describe('per-name history is immutable across wave boundaries', () => {
    // The live regression: at "1 fight watched" NPD ranked with 156.2K; 32
    // seconds and one tier rollover later NPD read 24.3K while Caicedo gained
    // 166K — totals swapped between names, because the trial-long tally was
    // index-keyed and `new_guild_battle` re-deals `players[]` per tier in an
    // order that is not stable. Damage banked under a name must never move.
    const at = new Date('2026-08-03T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    const roster = (tier, names) => ({
        battleId: 9,
        tier,
        players: names.map((name, index) => ({ character: { id: index + 100, name } })),
        monsters: [{ hrid: '/monsters/trial_chameleon', name: 'Trial Chameleon', combatDetails: {} }],
    });
    const tick = (tier, pMap, bossHp, bossDmg, offsetMs) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 9,
            tier,
            pMap,
            mMap: { 0: { cHP: bossHp, mHP: 650_000, dmgCounter: bossDmg, critCounter: 0 } },
        });
    };
    const totals = () => Object.fromEntries(guildTrialDamage.breakdown().players.map((row) => [row.name, row.damage]));

    test('a tier rollover that re-deals the slots moves no banked damage between names', () => {
        // Tier 3: Rick is slot 0, NPD slot 1
        game.wsHandlers.new_guild_battle(roster(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250); // NPD 150K
        tick(3, { 0: { atkCounter: 2 } }, 400_000, 2, 500); // Rick 100K

        const before = totals();
        expect(before).toEqual({ NPD: 150_000, Rick: 100_000 });

        // Tier 4: the same two people, the slots REVERSED
        game.wsHandlers.new_guild_battle(roster(4, ['NPD', 'Rick']));
        tick(4, { 0: { atkCounter: 5 }, 1: { atkCounter: 5 } }, 650_000, 0, 750);
        tick(4, { 0: { atkCounter: 6 } }, 620_000, 1, 1000); // NPD (slot 0 now) 30K

        const after = totals();
        expect(after).toEqual({ NPD: 180_000, Rick: 100_000 });
        // The invariant the screenshots broke: banked per-name damage only climbs
        for (const [name, damage] of Object.entries(before)) {
            expect(after[name] ?? 0).toBeGreaterThanOrEqual(damage);
        }
    });

    test('the own-counter slot re-confirms per wave, never carried across a re-deal', () => {
        game.wsHandlers.new_guild_battle(roster(3, ['Rick', 'NPD']));
        tick(3, { 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 640_000, 1, 250);
        expect(guildTrialDamage.breakdown().countedSlots).toEqual(['1']);

        // The rollover clears the binding outright…
        game.wsHandlers.new_guild_battle(roster(4, ['NPD', 'Rick']));
        expect(guildTrialDamage.breakdown().countedSlots).toEqual([]);

        // …and the new wave's counters re-confirm it at the new slot
        tick(4, { 0: { atkCounter: 7 } }, 650_000, 0, 500);
        tick(4, { 0: { atkCounter: 8 } }, 640_000, 1, 750);
        expect(guildTrialDamage.breakdown().countedSlots).toEqual(['0']);
    });

    test('support figures bank by name across the same boundary', () => {
        game.wsHandlers.new_guild_battle(roster(3, ['Rick', 'NPD']));
        tick(3, { 1: { cHP: 2000, mHP: 2600 } }, 650_000, 0, 0);
        tick(3, { 1: { cHP: 1400, mHP: 2600 } }, 650_000, 0, 250); // NPD takes 600

        game.wsHandlers.new_guild_battle(roster(4, ['NPD', 'Rick']));
        tick(4, { 0: { cHP: 2600, mHP: 2600 } }, 650_000, 0, 500);
        tick(4, { 0: { cHP: 2350, mHP: 2600 } }, 650_000, 0, 750); // NPD takes 250 more

        const rows = guildTrialDamage.breakdown().support.players;
        expect(rows.find((row) => row.name === 'NPD').damageTaken).toBe(850);
        expect(rows.find((row) => row.name === 'Rick')).toBeUndefined();
    });

    test('a new trial (a genuine battle-id rollover) does not inherit the previous one’s banked damage', () => {
        // Tier 3 of one trial: Rick and NPD both swing, banked at the tier
        // rollover exactly as the sibling test above proves
        game.wsHandlers.new_guild_battle(roster(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250); // NPD 150K
        tick(3, { 0: { atkCounter: 2 } }, 400_000, 2, 500); // Rick 100K
        expect(totals()).toEqual({ NPD: 150_000, Rick: 100_000 });

        // A different combat trial entirely: a new battle id, a fresh tier 1,
        // a different encounter. Rick and NPD's Chameleon damage was banked
        // under a previous trial (`bankedTally`/`bankedDeaths`/`bankedSupport`)
        // and must not linger here — the same stale-carryover pattern
        // `753785712` fixed for `reported`/`bossSheets`, but `bankedTally` and
        // its siblings were never cleared on the same battle-id rollover
        game.wsHandlers.new_guild_battle({
            battleId: 10,
            tier: 1,
            players: [{ character: { id: 200, name: 'Zeta' } }],
            monsters: [{ hrid: '/monsters/trial_hedgehog', name: 'Trial Hedgehog', combatDetails: {} }],
        });

        const report = guildTrialDamage.breakdown();
        expect(report.totalDamage).toBe(0);
        expect(totals()).toEqual({});
    });

    /**
     * A roster whose character ids follow the names rather than the slots, so a
     * restatement that moves a name moves an id with it.
     */
    const IDS = { Rick: 100, NPD: 101, Zeta: 102 };
    const dealt = (tier, names, extra = {}) => ({
        battleId: 9,
        tier,
        players: names.map((name) => ({ character: { id: IDS[name], name } })),
        monsters: [{ hrid: '/monsters/trial_chameleon', name: 'Trial Chameleon', combatDetails: {} }],
        ...extra,
    });

    test('a same-tier restatement that re-deals the slots banks the wave under the names that earned it', () => {
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250); // NPD 150K

        // Same battle, same tier, the slots dealt the other way round
        game.wsHandlers.new_guild_battle(dealt(3, ['NPD', 'Rick']));
        expect(totals()).toEqual({ NPD: 150_000 });

        // The new occupants' counters are a fresh baseline, not a swing
        tick(3, { 0: { atkCounter: 9 }, 1: { atkCounter: 9 } }, 500_000, 1, 500);
        tick(3, { 1: { atkCounter: 10 } }, 450_000, 2, 750); // Rick, slot 1 now, 50K
        expect(totals()).toEqual({ NPD: 150_000, Rick: 50_000 });
    });

    test('an identical restatement is not a boundary, and a new wave number is', () => {
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { wave: 1 }));
        const fights = guildTrialDamage.breakdown().fights;

        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { wave: 1 }));
        expect(guildTrialDamage.breakdown().fights).toBe(fights);

        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { wave: 2 }));
        expect(guildTrialDamage.breakdown().fights).toBe(fights + 1);
    });

    test('every tier of one trial keeps its damage though battle id stays put and each tier restamps its start', () => {
        // The 2026-09-07 trace: battleId 1 on all sixteen tiers, combatStartTime new on each
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { combatStartTime: '2026-08-03T16:00:00.1Z' }));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250); // NPD 150K

        game.wsHandlers.new_guild_battle(dealt(4, ['NPD', 'Rick'], { combatStartTime: '2026-08-03T16:54:00.1Z' }));
        expect(totals()).toEqual({ NPD: 150_000 });
    });

    test('a second trial behind the same battle id and tier starts afresh', () => {
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { combatStartTime: '2026-08-03T16:00:00.1Z' }));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250);
        expect(guildTrialDamage.breakdown().seconds).toBeGreaterThan(0);

        // Three hours on, the next cycle: nothing on the wire but the start time differs
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD'], { combatStartTime: '2026-08-03T19:00:00.1Z' }));
        expect(totals()).toEqual({});
        expect(guildTrialDamage.breakdown().seconds).toBe(0);
    });

    test('a different encounter behind the same battle id and tier is another trial', () => {
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250);

        game.wsHandlers.new_guild_battle({
            ...dealt(3, ['Zeta']),
            monsters: [{ hrid: '/monsters/trial_hedgehog', name: 'Trial Hedgehog', combatDetails: {} }],
        });
        const report = guildTrialDamage.breakdown();
        expect(totals()).toEqual({});
        expect(report.encounter).toBe('hedgehog');
    });

    test('a lower tier after the game’s end is the next trial, not more of this one', () => {
        game.wsHandlers.new_guild_battle(dealt(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 1: { atkCounter: 2 } }, 500_000, 1, 250);
        game.wsHandlers.end_guild_battle({ battleId: 9, trialHrid: '/guild_combat/chameleon' });

        vi.setSystemTime(at + 60 * 60_000);
        tick(1, { 0: { atkCounter: 1 } }, 650_000, 0, 60 * 60_000);
        expect(totals()).toEqual({});
        expect(guildTrialDamage.breakdown().active).toBe(true);
    });

    /**
     * The elapsed denominator is the other half of the same carryover. It is
     * accumulated from the gaps between ticks across every tier of a trial (a
     * tier boundary is not a new fight, which is why it has to survive one),
     * and a second trial in the same session used to start from the first
     * trial's total — dividing its own damage by an hour nobody in it fought.
     */
    test('a new trial starts its elapsed denominator from zero', () => {
        game.wsHandlers.new_guild_battle(roster(3, ['Rick', 'NPD']));
        tick(3, { 0: { atkCounter: 1 }, 1: { atkCounter: 1 } }, 650_000, 0, 0);
        tick(3, { 0: { atkCounter: 2 } }, 500_000, 1, 250);
        tick(3, { 1: { atkCounter: 2 } }, 400_000, 2, 500);
        expect(guildTrialDamage.breakdown().seconds).toBeGreaterThan(0);

        game.wsHandlers.new_guild_battle({
            battleId: 10,
            tier: 1,
            players: [{ character: { id: 200, name: 'Zeta' } }],
            monsters: [{ hrid: '/monsters/trial_hedgehog', name: 'Trial Hedgehog', combatDetails: {} }],
        });

        expect(guildTrialDamage.breakdown().seconds).toBe(0);
    });
});

describe('the trial ends and its figures stop moving', () => {
    const at = new Date('2026-08-19T16:00:00Z').getTime();

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    const opening = (battleId = 11) => ({
        battleId,
        tier: 2,
        players: [{ character: { id: 501, name: 'Rick' } }],
        monsters: [{ hrid: '/monsters/trial_chameleon', name: 'Trial Chameleon', combatDetails: {} }],
    });
    const tick = (offsetMs, bossHp, bossDmg, battleId = 11) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId,
            tier: 2,
            pMap: { 0: { cHP: 2000, mHP: 2000, cMP: 500, mMP: 500, atkCounter: bossDmg } },
            mMap: { 0: { cHP: bossHp, mHP: 650_000, dmgCounter: bossDmg, critCounter: 0 } },
        });
    };
    const endTrial = (offsetMs) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers.end_guild_battle({ battleId: 11, trialHrid: '/guild_combat/chameleon' });
    };

    test('the elapsed denominator freezes at the end and the DPS with it', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);
        endTrial(11_000);

        const ended = guildTrialDamage.breakdown();
        expect(ended.frozen).toBe(true);
        expect(ended.seconds).toBeGreaterThan(MIN_SECONDS);
        expect(ended.partyDps).toBeGreaterThan(0);

        // An hour of wall clock later, with nothing on the wire
        vi.setSystemTime(at + 60 * 60_000);
        const later = guildTrialDamage.breakdown();
        expect(later.seconds).toBe(ended.seconds);
        expect(later.partyDps).toBe(ended.partyDps);
    });

    test('a tick trailing in after the end does not extend it, re-arm it, or add to it', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);
        endTrial(11_000);
        const ended = guildTrialDamage.breakdown();
        expect(ended.active).toBe(false);
        expect(ended.endedByGame).toBe(true);
        expect(ended.endedBy).toBe('end_guild_battle');

        // Same battle, same tier, the boss down another 10,000
        tick(11_200, 240_000, 41);
        const after = guildTrialDamage.breakdown();
        expect(after.seconds).toBe(ended.seconds);
        // Re-arming here is what restarted the recorder on a finished trial
        expect(after.active).toBe(false);
        expect(after.endedAt).toBe(ended.endedAt);
        expect(after.endedByGame).toBe(true);
        expect(after.totalDamage).toBe(ended.totalDamage);
        expect(after.spectator.trailingTicks).toBe(1);
    });

    test('a new wave after the game’s end re-arms the measurement', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);
        endTrial(11_000);

        vi.setSystemTime(at + 12_000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 11,
            tier: 3,
            pMap: { 0: { cHP: 2000, mHP: 2000, cMP: 500, mMP: 500, atkCounter: 50 } },
            mMap: { 0: { cHP: 700_000, mHP: 700_000, dmgCounter: 0, critCounter: 0 } },
        });
        const report = guildTrialDamage.breakdown();
        expect(report.active).toBe(true);
        expect(report.endedAt).toBeNull();
        expect(report.endedByGame).toBe(false);
        expect(report.frozen).toBe(false);
    });

    test('a quiet stream that ticks again in the same tier resumes, without the silence counted', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);

        vi.setSystemTime(at + 10_000 + 3.5 * 60_000);
        const stale = guildTrialDamage.breakdown();
        expect(stale.staleStream).toBe(true);
        expect(stale.endedBy).toBe('stale');
        expect(stale.endedByGame).toBe(false);

        // The fight view is reopened during the same tier
        tick(10_000 + 4 * 60_000, 200_000, 41);
        const resumed = guildTrialDamage.breakdown();
        expect(resumed.active).toBe(true);
        expect(resumed.frozen).toBe(false);
        expect(resumed.staleStream).toBe(false);
        expect(resumed.endedAt).toBeNull();
        expect(resumed.endedBy).toBeNull();
        // Four unwatched minutes are not four minutes of fighting
        expect(resumed.seconds).toBe(stale.seconds);

        tick(10_000 + 4 * 60_000 + 250, 190_000, 42);
        const later = guildTrialDamage.breakdown();
        expect(later.seconds).toBeCloseTo(stale.seconds + 0.25);
        expect(later.totalDamage).toBeGreaterThan(stale.totalDamage);
    });

    test('a later trial first watched mid-tier, off ticks alone, is not folded into the last one', () => {
        // battleId is 1 on every trial; the last one ended at tier 2 and this
        // one's view is opened hours later at tier 5 with no opening message
        game.wsHandlers.new_guild_battle({ ...opening(1), combatStartTime: new Date(at).toISOString() });
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step, 1);
        endTrial(11_000);
        const first = guildTrialDamage.breakdown();
        expect(first.tierStarts[2]).toBe(at);

        const later = 3 * 60 * 60_000;
        const laterTick = (offsetMs, bossHp, bossDmg) => {
            vi.setSystemTime(at + later + offsetMs);
            game.wsHandlers[GUILD_BATTLE_MESSAGE]({
                battleId: 1,
                tier: 5,
                pMap: { 0: { cHP: 2000, mHP: 2000, cMP: 500, mMP: 500, atkCounter: bossDmg } },
                mMap: { 0: { cHP: bossHp, mHP: 900_000, dmgCounter: bossDmg, critCounter: 0 } },
            });
        };
        for (let step = 1; step <= 20; step += 1) laterTick(step * 250, 900_000 - step * 1_000, step);

        const second = guildTrialDamage.breakdown();
        expect(second.totalDamage).toBeLessThan(first.totalDamage);
        expect(second.seconds).toBeLessThan(first.seconds);
        // The last trial's tier 1 would time this one's whole-fight rate
        expect(second.tierStarts).toEqual({});
        expect(second.fightStartMs).toBeNull();
    });

    test('a later trial’s tier opening drops the last trial’s tier starts', () => {
        game.wsHandlers.new_guild_battle({ ...opening(1), tier: 1, combatStartTime: new Date(at).toISOString() });
        vi.setSystemTime(at + 5 * 60_000);
        game.wsHandlers.new_guild_battle({ ...opening(1), combatStartTime: new Date(at + 5 * 60_000).toISOString() });
        expect(Object.keys(guildTrialDamage.breakdown().tierStarts)).toEqual(['1', '2']);

        // Three hours on, the next trial is first seen at its tier 3 opening
        const next = at + 3 * 60 * 60_000;
        vi.setSystemTime(next);
        game.wsHandlers.new_guild_battle({ ...opening(1), tier: 3, combatStartTime: new Date(next).toISOString() });
        const report = guildTrialDamage.breakdown();
        expect(report.tierStarts).toEqual({ 3: next });
        expect(report.fightStartMs).toBe(next);
    });

    test('the spectated battle rides on the breakdown, for the board’s once-per-fight auto-open', () => {
        // `guild-trials.js` returns early on a missing `guildBattleId`, so
        // without it on the breakdown the board never auto-opened at all
        expect(guildTrialDamage.breakdown().guildBattleId).toBeNull();
        game.wsHandlers.new_guild_battle(opening(1));
        expect(guildTrialDamage.breakdown().guildBattleId).toBe(1);
        expect(guildTrialDamage.breakdown().fightSeenAt).toBe(at);

        // Steady across the fight's tiers, restamped for the next fight
        vi.setSystemTime(at + 5 * 60_000);
        game.wsHandlers.new_guild_battle({ ...opening(1), tier: 3 });
        expect(guildTrialDamage.breakdown().fightSeenAt).toBe(at);
        vi.setSystemTime(at + 3 * 60 * 60_000);
        game.wsHandlers.new_guild_battle({ ...opening(1), tier: 4 });
        expect(guildTrialDamage.breakdown().fightSeenAt).toBe(at + 3 * 60 * 60_000);
    });

    test('the trial clock and the fight’s start ride on the breakdown, for a whole-fight rate', () => {
        const status = (combat) => ({ guild: { currentTrialsData: JSON.stringify({ combat }) } });
        game.wsHandlers.new_guild_battle({ ...opening(), combatStartTime: '2026-08-03T16:00:01.606Z' });
        expect(guildTrialDamage.breakdown().fightStartMs).toBe(Date.parse('2026-08-03T16:00:01.606Z'));
        expect(guildTrialDamage.breakdown().combatBudget).toBeNull();

        vi.setSystemTime(at + 30_000);
        game.wsHandlers.guild_updated(
            status({ status: 'in_progress', parties: { a: { done: false } }, budgetRemainingMs: 1_200_000 })
        );
        expect(guildTrialDamage.breakdown().combatBudget).toEqual({ remainingMs: 1_200_000, at: at + 30_000 });

        guildTrialDamage.reset();
        expect(guildTrialDamage.breakdown().combatBudget).toBeNull();
    });

    test('the trial clock is read off each party, where live payloads state it', () => {
        // The party shape `CURRENT_TRIALS_DATA_SKILLING` captured, under the
        // combat kind: no kind-level budget at all
        const party = (budgetRemainingMs, tierStartedAtMs, done = false) => ({
            highestTier: 3,
            budgetRemainingMs,
            tierStartedAtMs,
            highestTierReachedAtMs: tierStartedAtMs,
            done,
        });
        game.wsHandlers.new_guild_battle(opening());
        vi.setSystemTime(at + 30_000);
        game.wsHandlers.guild_updated({
            guild: {
                currentTrialsData: JSON.stringify({
                    combat: {
                        status: 'in_progress',
                        parties: {
                            '/guild_combat/chameleon': party(2_000_000, at - 60_000),
                            '/guild_combat/badger': party(2_010_000, at - 70_000),
                            '/guild_combat/hedgehog': party(1_500_000, at - 20_000, true),
                        },
                    },
                }),
            },
        });
        // As of the chameleon's own clear, on this clock: the newest stamp
        // (the hedgehog's, at − 20 s) bounds the offset at 50 s
        expect(guildTrialDamage.breakdown().combatBudget).toEqual({
            remainingMs: 2_000_000,
            at: at - 10_000,
            serverAt: at - 60_000,
        });

        // A reading after the held fight ended keeps the one taken while it ran
        endTrial(40_000);
        vi.setSystemTime(at + 50_000);
        game.wsHandlers.guild_updated({
            guild: {
                currentTrialsData: JSON.stringify({
                    combat: {
                        status: 'in_progress',
                        parties: { '/guild_combat/badger': party(1_900_000, at + 45_000) },
                    },
                }),
            },
        });
        expect(guildTrialDamage.breakdown().combatBudget.at).toBe(at - 10_000);
    });

    test('the trial clock counts from the party’s own clear, not from when the message arrived', () => {
        // Receipt is 10 minutes after the party's clear: a skilling party's
        // bank a second before receipt pins the offset, and the budget holds
        // from the combat party's clear. Counted from receipt, the fight's span
        // came out 10 minutes short and every game-total rate 10 minutes high.
        const status = {
            guild: {
                currentTrialsData: JSON.stringify({
                    skilling: {
                        status: 'in_progress',
                        parties: {
                            '/guild_skilling/milking': {
                                highestTier: 2,
                                budgetRemainingMs: 1_000_000,
                                tierStartedAtMs: at + 599_000,
                                highestTierReachedAtMs: at + 599_000,
                                done: false,
                            },
                        },
                    },
                    combat: {
                        status: 'in_progress',
                        parties: {
                            '/guild_combat/badger': {
                                highestTier: 3,
                                budgetRemainingMs: 2_000_000,
                                tierStartedAtMs: at,
                                highestTierReachedAtMs: at,
                                done: false,
                            },
                        },
                    },
                }),
            },
        };
        game.wsHandlers.new_guild_battle(opening());
        vi.setSystemTime(at + 600_000);
        game.wsHandlers.guild_updated(status);
        expect(guildTrialDamage.breakdown().combatBudget).toEqual({
            remainingMs: 2_000_000,
            at: at + 1_000,
            serverAt: at,
        });
    });

    test('the trial clock is seeded from the character’s own payload after a reload', () => {
        const party = (budgetRemainingMs, tierStartedAtMs) => ({
            highestTier: 3,
            budgetRemainingMs,
            tierStartedAtMs,
            highestTierReachedAtMs: tierStartedAtMs,
            done: false,
        });
        const guild = (budget) => ({
            currentTrialsData: JSON.stringify({
                combat: { status: 'in_progress', parties: { '/guild_combat/badger': party(budget, at - 60_000) } },
            }),
        });
        game.ownId = 7;
        vi.setSystemTime(at + 10_000);
        // Another character's payload is not this one's
        game.wsHandlers.init_character_data({ character: { id: 8 }, guild: guild(2_000_000) });
        expect(guildTrialDamage.breakdown().combatBudget).toBeNull();

        game.wsHandlers.init_character_data({ character: { id: 7 }, guild: guild(2_000_000) });
        expect(guildTrialDamage.breakdown().combatBudget).toMatchObject({ remainingMs: 2_000_000, at: at + 10_000 });

        // A live status outranks the seed, and a later seed never replaces it.
        // Its budget holds from the party's clear, which the first message's
        // receipt bounded at 70 s after the stamp
        vi.setSystemTime(at + 20_000);
        game.wsHandlers.guild_updated({ guild: guild(1_900_000) });
        game.wsHandlers.init_character_data({ character: { id: 7 }, guild: guild(2_500_000) });
        expect(guildTrialDamage.breakdown().combatBudget).toMatchObject({ remainingMs: 1_900_000, at: at + 10_000 });
        game.ownId = null;
    });

    test('a login payload read back long after it was sent seeds nothing', () => {
        const guild = {
            currentTrialsData: JSON.stringify({
                combat: {
                    status: 'in_progress',
                    parties: {
                        '/guild_combat/badger': {
                            highestTier: 3,
                            budgetRemainingMs: 2_000_000,
                            tierStartedAtMs: at - 60_000,
                            highestTierReachedAtMs: at - 60_000,
                            done: false,
                        },
                    },
                },
            }),
        };
        game.ownId = 7;
        // Sent three hours ago: the trial it describes is over
        vi.setSystemTime(at + 3 * 60 * 60_000);
        const stale = { character: { id: 7 }, currentTimestamp: new Date(at).toISOString(), guild };
        game.wsHandlers.init_character_data(stale);
        expect(guildTrialDamage.breakdown().combatBudget).toBeNull();

        // Sent a second ago: its server clock bounds the offset at a second,
        // tighter than the minute its stamp alone would
        vi.setSystemTime(at + 1_000);
        game.wsHandlers.init_character_data({ ...stale, currentTimestamp: new Date(at).toISOString() });
        expect(guildTrialDamage.breakdown().combatBudget).toMatchObject({ remainingMs: 2_000_000, at: at - 59_000 });
        game.ownId = null;
    });

    test('the guild’s own trial status ends it too, but only once seen in progress', () => {
        const status = (combat) => ({ guild: { currentTrialsData: JSON.stringify({ combat }) } });
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);

        // Never seen in progress since the reset: a finished record says nothing about this fight
        game.wsHandlers.guild_updated(status({ status: 'completed', parties: { a: { done: true } } }));
        expect(guildTrialDamage.breakdown().endedAt).toBeNull();

        game.wsHandlers.guild_updated(status({ status: 'in_progress', parties: { a: { done: false } } }));
        expect(guildTrialDamage.breakdown().active).toBe(true);

        vi.setSystemTime(at + 12_000);
        game.wsHandlers.guild_updated(status({ status: 'in_progress', parties: { a: { done: true } } }));
        const ended = guildTrialDamage.breakdown();
        expect(ended.active).toBe(false);
        expect(ended.frozen).toBe(true);
        expect(ended.endedAt).toBe(at + 12_000);
        expect(ended.endedByGame).toBe(true);
        expect(ended.endedBy).toBe('guild_updated');

        tick(12_200, 240_000, 41);
        expect(guildTrialDamage.breakdown().active).toBe(false);
    });

    test('an end message naming another battle is not this one’s', () => {
        game.wsHandlers.new_guild_battle(opening());
        tick(250, 640_000, 1);
        game.wsHandlers.end_guild_battle({ battleId: 99, trialHrid: '/guild_combat/chameleon' });
        expect(guildTrialDamage.breakdown().endedAt).toBeNull();
        expect(guildTrialDamage.breakdown().active).toBe(true);
    });

    test('an opening message landing after the tier’s first ticks does not refill the pool', () => {
        const sheet = (hp) => [
            { hrid: '/monsters/trial_chameleon', name: 'Trial Chameleon', currentHitpoints: hp, maxHitpoints: 650_000 },
        ];
        game.wsHandlers.new_guild_battle({ ...opening(), monsters: sheet(650_000) });
        tick(250, 600_000, 1);

        // Tier 3's first tick beats its opening message
        vi.setSystemTime(at + 1_000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 11,
            tier: 3,
            pMap: {},
            mMap: { 0: { cHP: 500_000, mHP: 650_000, dmgCounter: 0, critCounter: 0 } },
        });
        game.wsHandlers.new_guild_battle({ ...opening(), tier: 3, monsters: sheet(650_000) });
        vi.setSystemTime(at + 1_250);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 11, tier: 3, pMap: {}, mMap: {} });

        expect(guildTrialDamage.breakdown().pool.current).toBe(500_000);
    });

    test('a new trial stream starts the clock again', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);
        endTrial(11_000);

        vi.setSystemTime(at + 20_000);
        game.wsHandlers.new_guild_battle(opening(12));
        expect(guildTrialDamage.breakdown().frozen).toBe(false);
    });

    test('a stream that simply stops is called ended after three quiet minutes', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);

        // Two minutes of quiet is a long wave transition, not an ending
        vi.setSystemTime(at + 10_000 + 2 * 60_000);
        expect(guildTrialDamage.breakdown().staleStream).toBe(false);

        // Three and a half is a trial that ended without saying so
        vi.setSystemTime(at + 10_000 + 3.5 * 60_000);
        const stale = guildTrialDamage.breakdown();
        expect(stale.staleStream).toBe(true);
        expect(stale.frozen).toBe(true);
        expect(stale.active).toBe(false);
        expect(stale.endedAt).toBeTruthy();

        const seconds = stale.seconds;
        vi.setSystemTime(at + 30 * 60_000);
        expect(guildTrialDamage.breakdown().seconds).toBe(seconds);
    });

    test('a personal fight inside the reconciliation window changes nothing', () => {
        game.wsHandlers.new_guild_battle(opening());
        for (let step = 1; step <= 40; step += 1) tick(step * 250, 650_000 - step * 10_000, step);
        endTrial(11_000);
        const before = guildTrialDamage.breakdown();

        // The player goes straight back to farming. The stats message is still
        // eight seconds out, and it is the other half of the comparison.
        vi.setSystemTime(at + 20_000);
        game.wsHandlers.new_battle({
            battleId: 4242,
            monsters: [{ name: 'Chameleon', currentHitpoints: 100_000, maxHitpoints: 100_000 }],
            players: { 0: { character: { name: 'Rick' } } },
        });
        vi.setSystemTime(at + 20_250);
        game.wsHandlers.battle_updated({
            battleId: 4242,
            pMap: { 0: { cHP: 3000, mHP: 3000, cMP: 500, mMP: 500, atkCounter: 1 } },
            mMap: { 0: { cHP: 50_000, mHP: 100_000, dmgCounter: 1, critCounter: 0 } },
        });

        const after = guildTrialDamage.breakdown();
        expect(after.totalDamage).toBe(before.totalDamage);
        expect(after.seconds).toBe(before.seconds);
        expect(after.encounter).toBe(before.encounter);

        // …and the game's own totals still land on the trial they belong to
        vi.setSystemTime(at + 22_000);
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                { characterId: 501, trialHrid: '/guild_combat/chameleon', damageDealt: 400_000, healingDone: 0 },
            ],
        });
        expect(guildTrialDamage.breakdown().reported).toEqual({
            Rick: { damage: 400_000, healing: 0, taken: 0 },
        });
    });

    test('once the totals have landed, the next personal fight is judged normally', () => {
        game.wsHandlers.new_guild_battle(opening());
        tick(250, 640_000, 1);
        endTrial(1000);
        game.wsHandlers.guild_trial_stats_updated({
            guildTrialStatList: [
                { characterId: 501, trialHrid: '/guild_combat/chameleon', damageDealt: 10_000, healingDone: 0 },
            ],
        });

        vi.setSystemTime(at + 20_000);
        game.wsHandlers.new_battle({
            battleId: 4243,
            monsters: [{ name: 'Abyssal Imp' }],
            players: { 0: { character: { name: 'Rick' } } },
        });
        expect(guildTrialDamage.breakdown().reason).toContain('not this week’s trial encounter');
    });
});

describe('the split a live portrait may be badged with', () => {
    const at = 1_800_000_000_000;

    /** A tracker stub with just the two things the accessor consults */
    const tracker = (lastAt, report) => ({ spectator: { lastAt }, breakdown: () => report });

    const measured = {
        measured: true,
        players: [{ name: 'Player01', damage: 100, dps: 10, share: 100 }],
        partyDps: 10,
        seconds: 10,
    };

    test('a stream that ticked a moment ago hands over its rows', () => {
        expect(liveTrialSplit(at, tracker(at - 1000, measured))).toEqual({
            players: measured.players,
            partyDps: 10,
            seconds: 10,
        });
    });

    test('a stream gone quiet answers null rather than last hour’s figures', () => {
        // Not an empty table: a caller that gets rows back should be able to
        // draw them without a second liveness check of its own
        expect(liveTrialSplit(at, tracker(at - TRIAL_BADGE_WINDOW_MS - 1, measured))).toBeNull();
    });

    test('a trial nothing was measured for answers null', () => {
        expect(liveTrialSplit(at, tracker(at - 1000, { measured: false, players: [] }))).toBeNull();
    });

    test('a client that has never spectated answers null', () => {
        expect(liveTrialSplit(at, tracker(0, measured))).toBeNull();
        expect(liveTrialSplit(at, {})).toBeNull();
    });
});

describe('reflect and unattributed damage on the spectated stream', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();
    const names = ['Tank', 'Ann', 'Bo', 'Cy', 'Di'];

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
    });

    const roster = (tier, order = names) => ({
        battleId: 9,
        tier,
        players: order.map((name) => ({ character: { id: names.indexOf(name) + 100, name } })),
        monsters: [{ hrid: '/monsters/trial_chameleon', name: 'Trial Chameleon', combatDetails: {} }],
    });
    const tick = (tier, pMap, mMap, offsetMs) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 9, tier, pMap, mMap });
    };
    const boss = (hp, dmg) => ({ 0: { cHP: hp, mHP: 650_000, dmgCounter: dmg, critCounter: 0 } });
    /** All five present; `hurt` slots lose 1,000 health, and `extra` merges into a slot's entry */
    const crowd = (hurt = [], extra = {}) =>
        Object.fromEntries(
            names.map((_, slot) => [
                slot,
                { atkCounter: 1, cHP: hurt.includes(slot) ? 4000 : 5000, ...(extra[slot] || {}) },
            ])
        );
    const totals = () => Object.fromEntries(guildTrialDamage.breakdown().players.map((row) => [row.name, row.damage]));

    /** Tier 3 opened, a baseline tick, and the tank casting Spike Shell */
    function tankCastsSpikeShell() {
        game.wsHandlers.new_guild_battle(roster(3));
        tick(3, crowd(), boss(650_000, 0), 0);
        tick(3, { 0: { atkCounter: 2, cHP: 5000, abilityHrid: '/abilities/spike_shell' } }, boss(650_000, 0), 250);
    }

    test('a struck tank with Spike Shell up owns the crowd tick their thorns dealt', () => {
        tankCastsSpikeShell();
        // Five present, nobody swung, only the tank was hit, and the boss lost 5,000
        tick(3, crowd([0], { 0: { atkCounter: 2 } }), boss(645_000, 1), 10_000);

        expect(totals()).toEqual({ Tank: 5000 });
    });

    test('thorns get a per-ability row of their own, apart from the swings made under Spike Shell', () => {
        tankCastsSpikeShell();
        // Two present and the tank alone swung: a swing, labelled with what was prepared
        tick(3, { 0: { atkCounter: 3, cHP: 5000 }, 1: { atkCounter: 1, cHP: 5000 } }, boss(645_000, 1), 500);
        // The crowd tick the thorns dealt
        tick(3, crowd([0], { 0: { atkCounter: 3 } }), boss(641_000, 2), 1000);

        const tank = guildTrialDamage.breakdown().players.find((row) => row.name === 'Tank');
        const rows = Object.fromEntries(tank.abilities.map((row) => [row.action, row]));
        expect(rows['/abilities/spike_shell']).toMatchObject({ damage: 5000, hits: 1 });
        expect(rows['reflect:/abilities/spike_shell']).toMatchObject({ damage: 4000, hits: 0, crits: 0 });
        // Thorns are damage, not a swing
        expect(tank).toMatchObject({ damage: 9000, hits: 1 });
    });

    test('a cast older than the window no longer claims the tick', () => {
        tankCastsSpikeShell();
        tick(3, crowd([0], { 0: { atkCounter: 2 } }), boss(645_000, 1), 250 + REFLECT_WINDOW_MS + 1);

        expect(totals()).toEqual({ Tank: 1000, Ann: 1000, Bo: 1000, Cy: 1000, Di: 1000 });
    });

    test('a wave boundary forgets the cast and the health baselines with the slots', () => {
        tankCastsSpikeShell();
        // Tier 4 re-deals: the tank's old slot now holds Ann
        game.wsHandlers.new_guild_battle(roster(4, ['Ann', 'Tank', 'Bo', 'Cy', 'Di']));
        expect(guildTrialDamage.state.playersHP).toEqual({});
        expect(guildTrialDamage.reflectCasts).toEqual({});
        expect(guildTrialDamage.support.lastHealAt).toEqual({});

        tick(4, crowd(), boss(650_000, 0), 500);
        // Nobody's counter moves against this wave's baseline: a swing of Ann's
        // would be hers outright, which is not what this is about
        tick(4, crowd([0]), boss(645_000, 1), 1000);
        // Ann was struck in the tank's old slot, and has no reflect of her own
        expect(totals().Ann).toBe(1000);
        expect(totals().Tank).toBe(1000);
    });

    test('health lost on a tick with nobody present stays in the team total', () => {
        game.wsHandlers.new_guild_battle(roster(3));
        tick(3, crowd(), boss(650_000, 0), 0);
        tick(3, crowd(), boss(640_000, 1), 250); // 10K split five ways
        tick(3, {}, boss(637_000, 1), 500); // 3K nobody could be credited with

        const { team, totalDamage } = guildTrialDamage.breakdown();
        expect(totalDamage).toBe(10_000);
        expect(team).toMatchObject({ damage: 13_000, attributed: 10_000, unattributed: 3000 });
    });

    test('a kill counts for the tick’s sole owner and banks under their name; a shared one for the team', () => {
        game.wsHandlers.new_guild_battle(roster(3));
        tick(3, crowd(), boss(650_000, 0), 0);
        // Two present, the tank alone swung: the tick, the bar and the kill are the tank's
        tick(3, { 0: { atkCounter: 2, cHP: 5000 }, 1: { atkCounter: 1, cHP: 5000 } }, boss(0, 1), 250);

        // Tier 4 re-deals the tank into slot 1; the crowd shares the next kill
        game.wsHandlers.new_guild_battle(roster(4, ['Ann', 'Tank', 'Bo', 'Cy', 'Di']));
        tick(4, crowd(), boss(650_000, 0), 500);
        tick(4, crowd(), boss(0, 1), 750);

        const report = guildTrialDamage.breakdown();
        const kills = Object.fromEntries(report.players.map((row) => [row.name, row.kills]));
        expect(kills).toEqual({ Tank: 1, Ann: 0, Bo: 0, Cy: 0, Di: 0 });
        expect(report.totalKills).toBe(1);
        expect(report.team).toMatchObject({ kills: 2, unownedKills: 1 });
    });

    test('another trial starts its team total afresh', () => {
        game.wsHandlers.new_guild_battle(roster(3));
        tick(3, crowd(), boss(650_000, 0), 0);
        tick(3, {}, boss(640_000, 1), 250);
        expect(guildTrialDamage.breakdown().team.damage).toBe(10_000);

        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 10, tier: 1, pMap: crowd(), mMap: boss(650_000, 0) });
        expect(guildTrialDamage.breakdown().team).toEqual({
            damage: 0,
            attributed: 0,
            unattributed: 0,
            kills: 0,
            unownedKills: 0,
        });
    });
});

describe('what the trial meter hands to attribution', () => {
    const at = new Date('2026-11-02T22:00:10Z').getTime();
    const bleeds = [
        { effectType: '/ability_effect_types/damage', damageOverTimeRatio: 1, damageOverTimeDuration: 9e9 },
    ];

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = { abilityDetailMap: { '/abilities/maim': { abilityEffects: bleeds } } };
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        game.clientData = {};
    });

    const tick = (seconds, pMap, mMap) => {
        vi.setSystemTime(at + seconds * 1000);
        game.wsHandlers[GUILD_BATTLE_MESSAGE](buildGuildBattleUpdated('opening', { pMap, mMap }));
    };
    const member = (atkCounter, over = {}) => ({ cHP: 2398, mHP: 2398, cMP: 2000, atkCounter, dmgCounter: 0, ...over });
    // The opening message states 325,600 health, no splats, and one attack begun
    const boss = (cHP, dmgCounter) => ({ 0: { cHP, mHP: 325_600, atkCounter: 1, dmgCounter, critCounter: 0 } });
    const damageOf = (index) => guildTrialDamage.tally[index]?.damage || 0;

    test('the first hit of a tier counts', () => {
        game.wsHandlers.new_guild_battle(buildNewGuildBattle());
        tick(1, { 0: member(1) }, {});
        tick(2, { 0: member(2) }, boss(325_000, 1));

        expect(guildTrialDamage.breakdown().team.damage).toBe(600);
        expect(damageOf(0)).toBe(600);
    });

    test('a tier joined after hits have landed does not count them again', () => {
        const [opening] = buildNewGuildBattle().monsters;
        game.wsHandlers.new_guild_battle(
            buildNewGuildBattle({ monsters: [{ ...opening, currentHitpoints: 300_000, damageSplatCounter: 40 }] })
        );
        tick(1, { 0: member(1) }, {});
        tick(2, { 0: member(2) }, boss(299_400, 41));

        expect(guildTrialDamage.tally[0]).toMatchObject({ damage: 600, hits: 1 });
    });

    test('a first hit after a quiet opening counts, and health lost before the view opened does not', () => {
        game.wsHandlers.new_guild_battle(buildNewGuildBattle());
        tick(4, { 0: member(2) }, boss(325_000, 1));
        expect(damageOf(0)).toBe(600);

        // Opened a minute in, and the first tick names no monster
        game.wsHandlers.new_guild_battle(buildNewGuildBattle({ tier: 2, wave: 2 }));
        tick(64, { 0: member(2) }, {});
        tick(65, { 0: member(3) }, boss(200_000, 90));
        // The first tier's 600 and nothing more
        expect(guildTrialDamage.breakdown().totalDamage).toBe(600);
        tick(66, { 0: member(4) }, boss(199_300, 91));
        expect(guildTrialDamage.breakdown().totalDamage).toBe(1300);
    });
});

describe('debuff timers on the spectated boss', () => {
    const at = new Date('2026-08-03T16:00:00Z').getTime();
    const detailMap = {
        '/abilities/ice_spear': {
            name: 'Ice Spear',
            abilityEffects: [
                {
                    targetType: 'enemy',
                    effectType: '/ability_effect_types/damage',
                    buffs: [
                        { uniqueHrid: '/buff_uniques/ice_spear', typeHrid: '/buff_types/attack_speed', duration: 8e9 },
                    ],
                },
            ],
        },
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = { abilityDetailMap: detailMap };
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Chameleon']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        game.clientData = {};
    });

    const tick = (tier, pMap, mMap, offsetMs) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({ battleId: 9, tier, pMap, mMap });
    };
    const boss = (hp, dmg, fields = {}) => ({
        0: { cHP: hp, mHP: 650_000, dmgCounter: dmg, critCounter: 0, ...fields },
    });
    const iceSpearLands = () => {
        tick(3, { 0: { atkCounter: 1, cHP: 5000, abilityHrid: '/abilities/ice_spear' } }, boss(650_000, 0), 0);
        tick(3, { 0: { atkCounter: 2, cHP: 5000 } }, boss(640_000, 1), 250);
    };

    test('an Ice Spear seen landing puts its game-data timer on the boss while the stream is live', () => {
        iceSpearLands();

        expect(liveBossDebuffs(at + 1000).get('0')).toEqual([
            expect.objectContaining({ key: '/abilities/ice_spear', kind: 'debuff', expiresAt: at + 8250 }),
        ]);
        expect(liveBossDebuffs(at + 250 + TRIAL_BADGE_WINDOW_MS + 1)).toBeNull();
    });

    test('a new wave forgets the last wave’s boss timers', () => {
        iceSpearLands();
        tick(4, { 0: { atkCounter: 9, cHP: 5000 } }, boss(650_000, 0), 500);

        expect(liveBossDebuffs(at + 600).size).toBe(0);
    });

    test('a stun is standing for as long as the stream states it', () => {
        tick(3, { 0: { atkCounter: 1, cHP: 5000 } }, boss(650_000, 0), 0);
        tick(3, {}, boss(650_000, 0, { isStunned: true }), 250);
        expect(liveBossDebuffs(at + 300).get('0')[0]).toMatchObject({ kind: 'stun', expiresAt: null });

        tick(3, {}, boss(649_000, 1), 2250);
        expect(liveBossDebuffs(at + 2300).size).toBe(0);
    });

    test('a client that never spectated has no boss timers to draw', () => {
        expect(liveBossDebuffs(at)).toBeNull();
    });
});

describe('a trial first watched mid-tier, before any roster', () => {
    // The live report: the page opened a couple of minutes into a trial, so the
    // tier in progress never had its `new_guild_battle`. Every slot of that
    // stretch banked under "Player N" at the next tier and stayed a separate
    // row from the same member's named one — 45 of them. Here the unannounced
    // tier 3 deals Bo, Wat, Dee, Ada, Cy; tier 4 re-deals them Ada, Bo, Cy, Dee, Wat.
    const at = new Date('2026-09-13T20:00:00Z').getTime();
    const DISTINCT = { Ada: [1000, 500], Bo: [1100, 500], Cy: [1200, 500], Dee: [1300, 500], Wat: [1400, 500] };
    let vitals = DISTINCT;
    const TIER3 = ['Bo', 'Wat', 'Dee', 'Ada', 'Cy'];
    const TIER4 = ['Ada', 'Bo', 'Cy', 'Dee', 'Wat'];

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        vitals = DISTINCT;
        game.clientData = {};
        game.loadouts = [];
        game.ownName = 'Wat';
        game.ownId = null;
        game.storedRoster = null;
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
        guildTrialDamage.setTrialNames(['Trial Hedgehog']);
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
        game.ownName = null;
        game.loadouts = [];
    });

    /** The spectate view: the watcher's own tile, the rest as lines in slot order without the watcher */
    const drawView = (deal, watcher = 'Wat') => {
        const own = deal.includes(watcher)
            ? `<div class="CombatUnit_combatUnit__a"><div class="CombatUnit_name__b">${watcher}</div></div>`
            : '';
        const lines = deal
            .filter((name) => name !== watcher)
            .map((name) => `<div class="MiniUnit_miniUnit__c"><div class="MiniUnit_name__d">${name}</div></div>`)
            .join('');
        document.body.innerHTML = `<div class="BattlePanel_playersArea__p">${own}<div>${lines}</div></div>`;
    };
    const unit = (name, extra = {}) => ({
        cHP: vitals[name][0],
        mHP: vitals[name][0],
        cMP: vitals[name][1],
        mMP: vitals[name][1],
        isAutoAtk: true,
        ...extra,
    });
    const roster = (tier, deal) => ({
        battleId: 1,
        tier,
        wave: 1,
        players: deal.map((name) => ({
            character: { id: 100 + Object.keys(vitals).indexOf(name), name },
            maxHitpoints: vitals[name][0],
            maxManapoints: vitals[name][1],
        })),
        monsters: [{ hrid: '/monsters/trial_hedgehog', name: 'Trial Hedgehog', combatDetails: {} }],
    });
    const tick = (tier, pMap, bossHp, bossDmg, offsetMs) => {
        vi.setSystemTime(at + offsetMs);
        game.wsHandlers[GUILD_BATTLE_MESSAGE]({
            battleId: 1,
            tier,
            pMap,
            mMap: { 0: { cHP: bossHp, mHP: 650_000, dmgCounter: bossDmg, critCounter: 0 } },
        });
    };
    /** Tier 3 seen from its middle: every slot present, then Bo (slot 0) 100K and Ada (slot 3) 50K */
    const tier3 = () => {
        const everyone = Object.fromEntries(TIER3.map((name, slot) => [slot, unit(name, { atkCounter: 1 })]));
        tick(3, everyone, 650_000, 0, 0);
        tick(3, { 0: { atkCounter: 2 } }, 550_000, 1, 1200);
        tick(3, { 3: { atkCounter: 2 } }, 500_000, 2, 2400);
        tick(3, { 4: { atkCounter: 1 } }, 500_000, 2, 3600);
    };
    /** Tier 4, announced: Ada (slot 0 now) 30K */
    const tier4 = () => {
        vi.setSystemTime(at + 4000);
        game.wsHandlers.new_guild_battle(roster(4, TIER4));
        const everyone = Object.fromEntries(TIER4.map((name, slot) => [slot, unit(name, { atkCounter: 5 })]));
        tick(4, everyone, 650_000, 0, 4200);
        tick(4, { 0: { atkCounter: 6 } }, 620_000, 1, 5400);
    };
    const totals = () => Object.fromEntries(guildTrialDamage.breakdown().players.map((row) => [row.name, row.damage]));
    const unnamed = (count) => `${UNNAMED_ROW_NAME} (${count} players)`;

    test('the fight view’s tiles name the unannounced tier, and it banks under those names', () => {
        drawView(TIER3);
        tier3();
        drawView(TIER4);
        tier4();

        // Before the fix: {"Player 1": 100K, "Player 4": 50K, Ada: 30K}
        expect(totals()).toEqual({ Bo: 100_000, Ada: 80_000 });
        expect(guildTrialDamage.breakdown().totalDamage).toBe(180_000);
    });

    test('with no fight view to read, the stretch is one unnamed row with its player count', () => {
        tier3();
        tier4();

        const { players, totalDamage, support } = guildTrialDamage.breakdown();
        expect(players.map((row) => row.name)).toEqual([unnamed(5), 'Ada']);
        expect(players[0]).toMatchObject({ damage: 150_000, unnamed: true, unnamedPlayers: 5 });
        expect(totalDamage).toBe(180_000);
        // The support table folds the same stretch into the same row
        expect(support.players.filter((row) => row.name.startsWith(UNNAMED_ROW_NAME))).toHaveLength(1);
        expect(attributionCoverage({ participants: 5, players }).attributed).toBe(1);
    });

    test('tiles still showing another deal name nobody', () => {
        // The view drawn in tier 4's order while tier 3's slots are live
        drawView(TIER4);
        tier3();
        tier4();

        expect(totals()).toEqual({ [unnamed(5)]: 150_000, Ada: 30_000 });
    });

    test('neighbours in the watcher’s own gear stay unnamed, and the rest of the tier is named', () => {
        // Bo wears exactly Wat's vitals, so the watcher could hold slot 0 or 1
        vitals = { ...DISTINCT, Bo: DISTINCT.Wat };
        drawView(TIER3);
        tier3();
        drawView(TIER4);
        tier4();

        expect(totals()).toEqual({ [unnamed(2)]: 100_000, Ada: 80_000 });
    });

    test('a captured build lets the tiles name the wave while it is still live', () => {
        // Bo and Dee share a build, and so do Ada and Cy: the vitals alone name
        // nobody, but they rule out every arrangement of the tiles but one
        vitals = { Ada: [1000, 500], Bo: [1100, 500], Cy: [1000, 500], Dee: [1100, 500], Wat: [1400, 500] };
        game.loadouts = Object.entries(vitals).map(([name, [hp, mp]]) => ({
            name,
            at: 1,
            rows: [
                { label: 'Max HP', value: String(hp) },
                { label: 'Max MP', value: String(mp) },
            ],
        }));
        drawView(TIER3);
        tier3();

        expect(totals()).toEqual({ Bo: 100_000, Ada: 50_000 });
        expect(guildTrialDamage.breakdown().names[1]).toMatchObject({ name: 'Wat', source: 'tiles' });
    });

    test('a watched-from-the-start trial is unchanged by the tiles', () => {
        const run = (withView) => {
            guildTrialDamage.reset();
            document.body.innerHTML = '';
            vi.setSystemTime(at - 1000);
            game.wsHandlers.new_guild_battle(roster(3, TIER3));
            if (withView) drawView(TIER3);
            tier3();
            if (withView) drawView(TIER4);
            tier4();
            const breakdown = guildTrialDamage.breakdown();
            return { totals: totals(), total: breakdown.totalDamage, taken: breakdown.support.totals.damageTaken };
        };
        const without = run(false);
        expect(without.totals).toEqual({ Bo: 100_000, Ada: 80_000 });
        expect(run(true)).toEqual(without);
    });
});

describe('the ability session learns the running trial from the lifecycle', () => {
    test('the source it is given answers with the current encounter', () => {
        const before = guildTrialDamage.encounter;
        try {
            guildTrialDamage.encounter = 'badger';
            expect(game.liveTrialSource().encounter).toBe('badger');
            guildTrialDamage.encounter = 'swarm';
            expect(game.liveTrialSource().encounter).toBe('swarm');
        } finally {
            guildTrialDamage.encounter = before;
        }
    });
});

describe('trial stats are matched to their guild and fight, whenever they arrive (real wire shapes)', () => {
    const at = new Date('2026-11-02T22:00:00Z').getTime();
    const SWARM = '/guild_combat/swarm';
    const JELLYFISH = '/guild_combat/jellyfish';

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(at);
        game.clientData = {};
        game.loadouts = [];
        game.ownName = null;
        game.storedRoster = null;
        game.storedStats = null;
        game.guildMembers = {};
        guildTrialDamage.storedRoster = null;
        guildTrialDamage.initialize();
        guildTrialDamage.reset();
    });

    afterEach(() => {
        guildTrialDamage.cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    /** Swings by slots 0 and 1 on the real tick shape, so both are measured */
    function swing(tier, atk, hp, dmg) {
        const late = buildGuildBattleUpdated('late');
        const unit = late.pMap['37'];
        const boss = late.mMap['3'];
        game.wsHandlers[GUILD_BATTLE_MESSAGE](
            buildGuildBattleUpdated('late', {
                battleId: 1,
                tier,
                pMap: { 0: { ...unit, atkCounter: atk }, 1: { ...unit, atkCounter: atk } },
                mMap: { 0: { ...boss, cHP: hp, dmgCounter: dmg } },
            })
        );
    }

    /** The swarm fight, watched from tier 1, then ended by the game */
    function watchSwarm({ end = true } = {}) {
        game.wsHandlers.new_guild_battle(buildNewGuildBattle());
        swing(1, 1, 300_000, 0);
        vi.setSystemTime(at + 500);
        swing(1, 2, 290_000, 1);
        if (end) game.wsHandlers.end_guild_battle(buildEndGuildBattle());
    }

    /** A second, jellyfish fight with its own members */
    function watchJellyfish(ids) {
        const base = buildNewGuildBattle();
        game.wsHandlers.new_guild_battle(
            buildNewGuildBattle({
                battleId: 2,
                combatStartTime: new Date(at + 50 * 60_000).toISOString(),
                players: ids.map((id) => ({
                    ...structuredClone(base.players[0]),
                    character: { ...base.players[0].character, id, name: `Jelly${id}` },
                    name: `Jelly${id}`,
                })),
                monsters: [{ ...base.monsters[0], hrid: '/monsters/trial_jellyfish', name: 'Trial Jellyfish' }],
            })
        );
        game.wsHandlers[GUILD_BATTLE_MESSAGE](
            buildGuildBattleUpdated('late', {
                battleId: 2,
                tier: 1,
                mMap: { 0: buildGuildBattleUpdated('late').mMap['3'] },
            })
        );
    }

    const row = (message, characterId, hrid) =>
        message.guildTrialStatList.find((r) => r.characterId === characterId && r.trialHrid === hrid);

    test('an on-time message pairs, and a repeat of it changes nothing and adds no record', () => {
        watchSwarm();
        const message = buildGuildTrialStatsUpdated();
        vi.setSystemTime(at + 28_000);
        game.wsHandlers.guild_trial_stats_updated(message);
        const first = guildTrialDamage.breakdown();
        expect(first.reported.FixtureCharacter.damage).toBe(row(message, 900001, SWARM).damageDealt);
        expect(first.reported.FixtureCharacter.taken).toBe(row(message, 900001, SWARM).premitigatedDamageTaken);
        const measured = structuredClone(first.reportedMeasured);
        expect(first.storedStats.swarm.measured).toEqual(measured);

        // Opening the game's Stats re-sends it, minutes later
        vi.setSystemTime(at + 9 * 60_000);
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        const again = guildTrialDamage.breakdown();
        expect(again.reported).toEqual(first.reported);
        expect(again.reportedMeasured).toEqual(measured);
        expect(Object.keys(again.storedStats)).toEqual(Object.keys(first.storedStats));
    });

    test('a message 10 minutes after the end pairs with the fight it describes', () => {
        watchSwarm();
        vi.setSystemTime(at + 10 * 60_000);
        const message = buildGuildTrialStatsUpdated();
        game.wsHandlers.guild_trial_stats_updated(message);
        const report = guildTrialDamage.breakdown();
        expect(report.reported.Player02.damage).toBe(row(message, 900002, SWARM).damageDealt);
        expect(report.storedStats.swarm.measured).not.toBe(null);
    });

    test('an automatic message followed by a later click: the click is a harmless repeat', () => {
        watchSwarm();
        vi.setSystemTime(at + 8_000);
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        const auto = structuredClone(guildTrialDamage.breakdown().reported);
        vi.setSystemTime(at + 20 * 60_000);
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        expect(guildTrialDamage.breakdown().reported).toEqual(auto);
    });

    test('combat and skilling rows share a message: only combat is read, per trial, damage taken included', () => {
        watchSwarm();
        const message = buildGuildTrialStatsUpdated();
        vi.setSystemTime(at + 30_000);
        game.wsHandlers.guild_trial_stats_updated(message);
        const report = guildTrialDamage.breakdown();
        const mine = message.guildTrialStatList.filter((r) => r.characterId === 900001 && r.trialHrid === SWARM);
        expect(mine).toHaveLength(1);
        expect(report.reported.FixtureCharacter).toEqual({
            damage: mine[0].damageDealt,
            healing: mine[0].healingDone,
            taken: mine[0].premitigatedDamageTaken,
        });
        expect(mine[0].premitigatedDamageTaken).toBeGreaterThan(0);
        // Skilling-only members have no combat row and never appear
        const skillingOnly = message.guildTrialStatList.find(
            (r) =>
                r.trialHrid.startsWith('/guild_skilling/') &&
                !message.guildTrialStatList.some(
                    (c) => c.characterId === r.characterId && c.trialHrid.startsWith('/guild_combat/')
                )
        );
        expect(skillingOnly).toBeDefined();
        expect(Object.keys(report.storedStats)).toEqual(['swarm', 'jellyfish'].filter((k) => k in report.storedStats));
    });

    test('a character with two rows for one trial is summed', () => {
        watchSwarm();
        const message = buildGuildTrialStatsUpdated();
        const split = { ...row(message, 900001, SWARM) };
        message.guildTrialStatList.push({ ...split, damageDealt: 5, healingDone: 2, premitigatedDamageTaken: 3 });
        vi.setSystemTime(at + 30_000);
        game.wsHandlers.guild_trial_stats_updated(message);
        expect(guildTrialDamage.breakdown().reported.FixtureCharacter).toEqual({
            damage: split.damageDealt + 5,
            healing: split.healingDone + 2,
            taken: split.premitigatedDamageTaken + 3,
        });
    });

    test('another guild’s message is ignored outright, even inside the window', () => {
        game.wsHandlers.guild_updated(buildGuildUpdated());
        watchSwarm();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.setSystemTime(at + 20_000);
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated({ guildId: FIXTURE_GUILD_ID + 1 }));
        const report = guildTrialDamage.breakdown();
        expect(report.reported).toBe(null);
        expect(report.storedStats).toEqual({});
        expect(warn).toHaveBeenCalled();

        // Its own guild's copy, right after, still pairs
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
    });

    test('a message without a guildId, or to a client that does not know its guild, is accepted as before', () => {
        watchSwarm();
        vi.setSystemTime(at + 20_000);
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated({ guildId: null }));
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
        guildTrialDamage.reported = null;
        guildTrialDamage.reportedMeasured = null;
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated({ guildId: 4242 }));
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
    });

    test('Stats opened while a newer fight runs never overwrite it, and the older fight’s rows are filed apart', () => {
        game.wsHandlers.guild_updated(buildGuildUpdated());
        watchSwarm();
        const message = buildGuildTrialStatsUpdated();
        const jellyIds = [
            ...new Set(message.guildTrialStatList.filter((r) => r.trialHrid === JELLYFISH).map((r) => r.characterId)),
        ].slice(0, 3);
        game.guildMembers = Object.fromEntries(jellyIds.map((id) => [id, `Jelly${id}`]));
        vi.setSystemTime(at + 50 * 60_000);
        watchJellyfish(jellyIds);

        game.wsHandlers.guild_trial_stats_updated(message);
        const report = guildTrialDamage.breakdown();
        expect(report.encounter).toBe('jellyfish');
        expect(report.reported).toBe(null);
        expect(report.storedStats.jellyfish.measured).toBe(null);
        expect(report.storedStats.swarm.measured).toBe(null);
    });

    test('a message for another run of the same trial, naming other people, is not paired', () => {
        watchSwarm();
        const message = buildGuildTrialStatsUpdated({
            keep: (r) => r.trialHrid === SWARM && r.characterId > 900006,
        });
        game.guildMembers = Object.fromEntries(
            message.guildTrialStatList.slice(0, 4).map((r) => [r.characterId, `Other${r.characterId}`])
        );
        vi.setSystemTime(at + 20_000);
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        game.wsHandlers.guild_trial_stats_updated(message);
        expect(guildTrialDamage.breakdown().reported).toBe(null);
        expect(info).toHaveBeenCalledWith(expect.stringContaining('matched no recorded fight'), expect.any(String));
    });

    test('no recorded fight: the rows are filed as a roster, nothing is paired, and it is logged', () => {
        game.guildMembers = { 900001: 'FixtureCharacter' };
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        const report = guildTrialDamage.breakdown();
        expect(report.reported).toBe(null);
        expect(report.storedStats.swarm.reported.FixtureCharacter).toBeDefined();
        expect(report.storedStats.swarm.measured).toBe(null);
        expect(info).toHaveBeenCalled();
    });

    test('partial rows, and a member the rows leave out, still pair', () => {
        watchSwarm();
        const message = buildGuildTrialStatsUpdated({
            keep: (r) => r.trialHrid === SWARM && r.characterId !== 900003 && r.characterId <= 900004,
        });
        vi.setSystemTime(at + 40_000);
        game.wsHandlers.guild_trial_stats_updated(message);
        const report = guildTrialDamage.breakdown();
        expect(Object.keys(report.reported).sort()).toEqual(['FixtureCharacter', 'Player02', 'Player04']);
        expect(report.reportedMeasured.FixtureCharacter).toBeDefined();
    });

    test('a personal fight after the window leaves an unreconciled ended trial alone', () => {
        watchSwarm();
        vi.setSystemTime(at + 10 * 60_000);
        const before = guildTrialDamage.breakdown();
        game.wsHandlers.new_battle({
            battleId: 555,
            monsters: [{ name: 'Cow', currentHitpoints: 10, maxHitpoints: 10 }],
            players: { 0: { character: { name: 'Somebody' } } },
        });
        game.wsHandlers.battle_updated({ battleId: 556, pMap: {}, mMap: {} });
        const after = guildTrialDamage.breakdown();
        expect(after.reason).toBe(before.reason);
        expect(after.monsterNames).toEqual(before.monsterNames);
        expect(after.endedByGame).toBe(true);

        // …and the message still pairs
        game.wsHandlers.guild_trial_stats_updated(buildGuildTrialStatsUpdated());
        expect(guildTrialDamage.breakdown().reported).not.toBe(null);
    });
});
