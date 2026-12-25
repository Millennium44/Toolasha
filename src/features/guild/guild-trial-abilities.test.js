/**
 * The trial-abilities session: what resets it, what does not, and what the
 * aura arithmetic is allowed to claim from a partial capture.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

import { _resetClassOverrides, setClassOverride } from '../../utils/class-override.js';

/**
 * What storage answers with, and the last thing written to it.
 *
 * `keys` is the disk as the module actually sees it — one entry per storage
 * key — because which key a session is written to and read back from is
 * itself load-bearing: the guild's name arrives after the module initialises,
 * and a read under the wrong key is a session lost.
 */
const disk = vi.hoisted(() => ({ value: null, saved: null, keys: {}, sets: 0, hold: false, queued: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key) => (key in disk.keys ? disk.keys[key] : disk.value),
        // A folding write is handed what is stored when it lands, as the real one is
        set: async (key, value, _store, _immediate, options) => {
            disk.sets += 1;
            const fold = options?.fold ?? null;
            if (disk.hold) {
                // Storage's debounce queue: a newer write takes the waiting one's place, and a fold queued over a
                // plain write folds into that write's value rather than the disk
                const existing = disk.queued[key];
                disk.queued[key] =
                    fold && existing && !existing.fold
                        ? { value: fold(existing.value, value) ?? value, fold: null }
                        : { value, fold };
                return;
            }
            const stored = key in disk.keys ? disk.keys[key] : undefined;
            const written = fold ? (fold(stored, value) ?? value) : value;
            disk.saved = written;
            disk.keys[key] = written;
        },
        // The ability plan rides in the same store; nothing here is about it
        tryGet: async (key) => ({ found: key in disk.keys, value: disk.keys[key] ?? null }),
    },
}));

/** Which character the tab is showing; the fallback key is built from it */
const game = vi.hoisted(() => ({ characterId: null, items: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: game.items }),
        getCurrentCharacterId: () => game.characterId,
    },
}));

/** Land every write the held queue is waiting on, each folding into the disk as it is now */
function releaseQueue() {
    disk.hold = false;
    for (const [key, { value, fold }] of Object.entries(disk.queued)) {
        const stored = key in disk.keys ? disk.keys[key] : undefined;
        const written = fold ? (fold(stored, value) ?? value) : value;
        disk.saved = written;
        disk.keys[key] = written;
    }
    disk.queued = {};
}

const { isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');
const {
    GuildTrialAbilities,
    sessionStorageKey,
    SESSION_MAX_AGE_MS,
    TRIAL_START_GRACE_MS,
    playerKey,
    normalizeRoster,
    mergeStoredSessions,
    dropRenamedPlayerDuplicates,
    captureFor,
    classSheet,
    expectedAuraHrids,
    aggregateAuras,
    auraCoverage,
} = await import('./guild-trial-abilities.js');
const { default: guildTrialPlan, parsePlan, comparePlan } = await import('./guild-trial-plan.js');

const NOW = 1_800_000_000_000;

/** An aura in the shape `isAuraAbility` detects — never a hardcoded list */
const aura = (name) => ({
    name,
    isSpecialAbility: true,
    abilityEffects: [{ effectType: '/ability_effect_types/buff', targetType: 'allAllies', buffs: [{}] }],
});

/** A plain attack, and a self-only special, neither of which is an aura */
const attack = (name) => ({ name, isSpecialAbility: false, abilityEffects: [] });
const selfBuff = (name) => ({
    name,
    isSpecialAbility: true,
    abilityEffects: [{ effectType: '/ability_effect_types/buff', targetType: 'self', buffs: [{}] }],
});

const GAME = {
    '/abilities/fierce_aura': aura('Fierce Aura'),
    '/abilities/aqua_aura': aura('Aqua Aura'),
    '/abilities/sweep': attack('Sweep'),
    '/abilities/vampirism': selfBuff('Vampirism'),
};

/** An authoritative loadout snapshot, in the `extractLoadout` shape */
function snap(name, characterId, abilities, over = {}) {
    return {
        name,
        characterId,
        abilities,
        abilitiesAuthoritative: true,
        source: 'battle_unit_fetched',
        at: NOW,
        ...over,
    };
}

/** A session with a roster, ready to capture into */
function session(roster = ['Alice', 'Bob']) {
    const s = new GuildTrialAbilities();
    s.guildName = 'Cats';
    s.setRoster(roster);
    return s;
}

beforeEach(() => {
    disk.value = null;
    disk.saved = null;
    disk.keys = {};
    disk.sets = 0;
    disk.hold = false;
    disk.queued = {};
    game.characterId = null;
    game.items = {};
});

describe('a write folds into the session another tab or device stored', () => {
    test('a capture stored elsewhere survives this tab’s next capture, and comes into memory', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const key = sessionStorageKey('Cats');
        // Another tab of the guild captured Bob into the same trial's session
        disk.keys[key] = {
            ...disk.keys[key],
            players: {
                ...disk.keys[key].players,
                [playerKey({ name: 'Bob', characterId: 2 })]: {
                    ...snap('Bob', 2, ['/abilities/aqua_aura']),
                    capturedAt: NOW,
                },
            },
        };

        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura'], { at: NOW + 1000 }), { at: NOW + 1000 });

        const stored = Object.values(disk.keys[key].players).map((player) => player.name);
        expect(stored.sort()).toEqual(['Alice', 'Bob']);
        expect(
            Object.values(s.session.players)
                .map((player) => player.name)
                .sort()
        ).toEqual(['Alice', 'Bob']);
        // The roster stays this tab's own
        expect(disk.keys[key].roster.map((member) => member.name)).toEqual(['Alice', 'Bob']);
    });

    test('a fold still in flight from before a recapture does not hand the old captures to the new session', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const before = s._sessionGeneration || 0;
        const old = { ...s.session };

        s.recapture(NOW + 1000);
        // The earlier write's fold lands now and tries to adopt the discarded session
        s._adoptStored(sessionStorageKey('Cats'), old, before);

        expect(s.session.players).toEqual({});
    });

    test('a recapture is written as it stands, not folded back into the old captures', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });

        s.recapture(NOW + 1000);

        expect(disk.keys[sessionStorageKey('Cats')].players).toEqual({});
    });
});

describe('the key before the guild name is known', () => {
    test('two characters do not share the fallback key', () => {
        // The same leak the trial record and the recorder were fixed for:
        // everything collected before the name arrives went to
        // `guildTrialAbilities_default`, which both characters read back
        expect(sessionStorageKey(null, 30404)).not.toBe(sessionStorageKey(null, 99));
        // A guild's key is per character too: two alts in one guild keep their own sessions
        expect(sessionStorageKey('Milky Way', 30404)).not.toBe(sessionStorageKey('Milky Way', 99));
        expect(sessionStorageKey('Milky Way', 30404)).toBe('guildTrialAbilities_Milky Way__30404');
        // No character known at all is still the old shared bucket
        expect(sessionStorageKey(null)).toBe('guildTrialAbilities_default');
    });

    test('an alt does not read back the session captured before the name arrived', async () => {
        game.characterId = 30404;
        const main = new GuildTrialAbilities();
        await main.initialize(null);
        main.setRoster(['Alice', 'Bob']);
        main.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(disk.keys[sessionStorageKey(null, 30404)]).toBeTruthy();

        game.characterId = 99;
        const alt = new GuildTrialAbilities();
        await alt.initialize(null);
        expect(alt.session).toBeNull();

        // …and the main still finds its own on the next load
        game.characterId = 30404;
        const again = new GuildTrialAbilities();
        await again.initialize(null);
        expect(Object.keys(again.session?.players || {})).toEqual(['id:1']);
    });
});

describe('alts of one guild keep their own session', () => {
    const SHARED = 'guildTrialAbilities_Cats';

    async function load(characterId) {
        game.characterId = characterId;
        const s = new GuildTrialAbilities();
        await s.initialize('Cats');
        return s;
    }

    test('each alt reads back its own captures after a reload, and a new trial for one leaves the other’s', async () => {
        const a = await load(30404);
        a.setRoster(['Alice', 'Bob']);
        a.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });

        const b = await load(99);
        b.setRoster(['Carol']);
        b.recordCapture(snap('Carol', 3, ['/abilities/aqua_aura']), { at: NOW });

        // A new trial for A writes a blank session whole
        a.noteTrialStart(NOW + SESSION_MAX_AGE_MS + 60_000);

        const reloadedB = await load(99);
        expect(Object.values(reloadedB.session.players).map((p) => p.name)).toEqual(['Carol']);
        const reloadedA = await load(30404);
        expect(reloadedA.session.players).toEqual({});
        // Neither wrote the shared key an older build reads
        expect(SHARED in disk.keys).toBe(false);
    });

    test('a character switch in the same guild never carries the departing alt’s session into the arriving one', async () => {
        const s = await load(30404);
        s.setRoster(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });

        // The switch as guild-trials.js runs it: the name is forgotten while the game still answers with the
        // departing character, then the guild's name arrives for the new one
        s.setGuildName(null);
        game.characterId = 99;
        await s.setGuildName('Cats');

        expect(s.session).toBeNull();
        expect(sessionStorageKey('Cats', 99) in disk.keys).toBe(false);
        expect(Object.keys(disk.keys[sessionStorageKey('Cats', 30404)].players)).toEqual(['id:1']);
    });

    test('the shared key of an older build is taken in once, under the alt’s own key, and left in place', async () => {
        disk.keys[SHARED] = {
            startedAt: NOW,
            lastActivityAt: NOW,
            guildName: 'Cats',
            captureTier: null,
            capturedTiers: [],
            completedAt: null,
            players: { 'id:1': { ...snap('Alice', 1, ['/abilities/fierce_aura']), capturedAt: NOW } },
            roster: [{ characterId: 1, name: 'Alice' }],
        };
        const before = JSON.stringify(disk.keys[SHARED]);

        const a = await load(30404);
        expect(Object.keys(a.session.players)).toEqual(['id:1']);
        expect(Object.keys(disk.keys[sessionStorageKey('Cats', 30404)].players)).toEqual(['id:1']);
        expect(JSON.stringify(disk.keys[SHARED])).toBe(before);

        // Once adopted, the alt's own key answers: a later change to the shared key is not read again
        disk.keys[SHARED] = { ...disk.keys[SHARED], players: {} };
        const again = await load(30404);
        expect(Object.keys(again.session.players)).toEqual(['id:1']);
    });

    test('a shared session of another guild is refused', async () => {
        disk.keys[SHARED] = {
            startedAt: NOW,
            guildName: 'Dogs',
            players: { 'id:1': { ...snap('Alice', 1, []), capturedAt: NOW } },
        };
        const a = await load(30404);
        expect(a.session).toBeNull();
        expect(sessionStorageKey('Cats', 30404) in disk.keys).toBe(false);
    });

    test('a first load mid-trial keeps the live captures from the shared key when a trial-start signal lands', async () => {
        const now = NOW + 20 * 60_000;
        disk.keys[SHARED] = {
            startedAt: NOW,
            lastActivityAt: now - 5000,
            guildName: 'Cats',
            captureTier: null,
            capturedTiers: [],
            completedAt: null,
            players: { 'id:1': { ...snap('Alice', 1, ['/abilities/fierce_aura']), capturedAt: NOW } },
            roster: [{ characterId: 1, name: 'Alice' }],
        };
        game.characterId = 30404;
        const a = new GuildTrialAbilities();
        const loading = a.initialize('Cats');
        a.noteTrialStart(now);
        await loading;
        expect(Object.keys(a.session.players)).toEqual(['id:1']);
        expect(Object.keys(disk.keys[sessionStorageKey('Cats', 30404)].players)).toEqual(['id:1']);
    });
});

describe('playerKey and roster plumbing', () => {
    test('characterId is the key; name only when there is no id', () => {
        expect(playerKey({ characterId: 7, name: 'Alice' })).toBe('id:7');
        expect(playerKey({ characterId: null, name: ' Alice ' })).toBe('name:alice');
    });

    test('normalizeRoster accepts names and objects and deduplicates', () => {
        expect(normalizeRoster(['Alice', { characterId: 2, name: 'Bob' }, 'Alice', '', null])).toEqual([
            { characterId: null, name: 'Alice' },
            { characterId: 2, name: 'Bob' },
        ]);
    });

    test('captureFor matches by id, by name key, and by name against id-keyed entries', () => {
        const players = {
            'id:1': { characterId: 1, name: 'Alice' },
            'name:bob': { characterId: null, name: 'Bob' },
        };
        expect(captureFor(players, { characterId: 1, name: 'Renamed' })).toBe(players['id:1']);
        expect(captureFor(players, { characterId: null, name: 'BOB' })).toBe(players['name:bob']);
        expect(captureFor(players, { characterId: null, name: 'alice' })).toBe(players['id:1']);
        expect(captureFor(players, { characterId: null, name: 'Cara' })).toBeNull();
    });

    test('an id-bearing roster rejects a same-name capture carrying a different id', () => {
        const players = {
            'id:1': { characterId: 1, name: 'Alice', abilitiesAuthoritative: true },
        };

        expect(captureFor(players, { characterId: 2, name: 'Alice' })).toBeNull();

        const nameOnly = {
            'name:alice': { characterId: null, name: 'Alice', abilitiesAuthoritative: true },
        };
        expect(captureFor(nameOnly, { characterId: 2, name: 'Alice' })).toBe(nameOnly['name:alice']);

        const conflictingNameKey = {
            'name:alice': { characterId: 1, name: 'Alice', abilitiesAuthoritative: true },
        };
        expect(captureFor(conflictingNameKey, { characterId: 2, name: 'Alice' })).toBeNull();
    });

    test('a stale same-name capture cannot transfer aura coverage or plan compliance to another id', () => {
        // Models a historical/rekeyed entry still present in the session; the
        // live roster contains only ID 2, even though both records say Alice.
        const s = session([{ characterId: 2, name: 'Alice' }]);
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });

        const view = s.state(GAME);
        expect(view.capturedCount).toBe(0);
        expect(view.coverage['/abilities/fierce_aura']).toBe('unknown');
        const compare = comparePlan(parsePlan('Alice: Fierce Aura', GAME), view.participants, GAME);
        expect(compare.byName.alice.status).toBe('uncaptured');
    });
});

describe('session reset rules', () => {
    test('a capture past the 65-minute window starts a new session', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(s.session.startedAt).toBe(NOW);

        s.recordCapture(snap('Bob', 2, []), { at: NOW + SESSION_MAX_AGE_MS + 1 });
        expect(s.session.startedAt).toBe(NOW + SESSION_MAX_AGE_MS + 1);
        expect(Object.keys(s.session.players)).toEqual(['id:2']);
    });

    test('a tier change does NOT reset — mixed tiers accumulate on one session', () => {
        const s = session();
        s.setTier(4);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.setTier(5);
        s.recordCapture(snap('Bob', 2, []), { at: NOW + 60_000 });

        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players)).toHaveLength(2);
        expect(s.session.captureTier).toBe(4);
        expect(s.session.capturedTiers).toEqual([4, 5]);
    });

    test('manual recapture throws the captures away', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.recapture(NOW + 1000);
        expect(s.session.players).toEqual({});
        expect(s.session.startedAt).toBe(NOW + 1000);
    });

    test('an explicit trial start resets, but not within the grace window', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });

        s.noteTrialStart(NOW + TRIAL_START_GRACE_MS - 1);
        expect(Object.keys(s.session.players)).toHaveLength(1);

        s.noteTrialStart(NOW + TRIAL_START_GRACE_MS + 1);
        expect(s.session.players).toEqual({});
    });

    test('a trial tick blanks a session from the previous trial, never the live one', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });

        // Per-tier re-fires inside the same trial change nothing
        s.noteTrialActivity(NOW + 30 * 60 * 1000);
        expect(Object.keys(s.session.players)).toHaveLength(1);
        expect(s.session.startedAt).toBe(NOW);

        // The next trial's first tick, a day later, opens onto a blank roster
        const nextTrial = NOW + 24 * 60 * 60 * 1000;
        s.noteTrialActivity(nextTrial);
        expect(s.session.players).toEqual({});
        expect(s.session.startedAt).toBe(nextTrial);
    });

    test('a rollover is not undone by a source still naming the previous encounter', async () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        let encounter = 'badger';
        s.setLiveTrialSource(() => encounter);
        expect(s._liveTrialKey()).toBe('badger');

        // The next trial opens with skilling, which the damage module never sees
        s.noteTrialActivity(NOW + 24 * 60 * 60 * 1000);
        expect(s._liveTrialKey()).toBeNull();
        expect(s.liveTrialKey).toBeNull();
        await Promise.resolve();
        expect(disk.saved?.trialKey ?? null).toBeNull();

        // A genuinely new encounter is picked up again
        encounter = 'swarm';
        expect(s._liveTrialKey()).toBe('swarm');
    });

    test('a source that resets and then names the same boss again is live again', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        let encounter = 'badger';
        s.setLiveTrialSource(() => encounter);
        s.noteTrialActivity(NOW + 24 * 60 * 60 * 1000);
        expect(s._liveTrialKey()).toBeNull();
        encounter = null;
        expect(s._liveTrialKey()).toBeNull();
        encounter = 'badger';
        expect(s._liveTrialKey()).toBe('badger');
    });

    test('a repeat of the same encounter is live again, while the stale instance stays suppressed', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        let reading = { encounter: 'badger', instance: 1 };
        s.setLiveTrialSource(() => reading);
        expect(s._liveTrialKey()).toBe('badger');
        s.noteTrialActivity(NOW + 24 * 60 * 60 * 1000);
        expect(s._liveTrialKey()).toBeNull();
        // Still the previous fight's instance: suppressed on every read
        expect(s._liveTrialKey()).toBeNull();
        // A new fight of the same boss, never passing through null
        reading = { encounter: 'badger', instance: 2 };
        expect(s._liveTrialKey()).toBe('badger');
    });

    test('a rollover by new_guild_battle whose source already advanced keeps the new encounter live', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        const rolloverAt = NOW + 24 * 60 * 60 * 1000;
        // The damage listener ran first: encounter and instance are already the new fight's
        const reading = { encounter: 'swarm', instance: rolloverAt };
        s.setLiveTrialSource(() => reading);

        s.noteTrialActivity(rolloverAt);
        expect(s._liveTrialKey()).toBe('swarm');
        // instance is fixed for the whole fight: later tiers stay live
        s.noteTrialActivity(rolloverAt + 10 * 60 * 1000);
        s.noteTrialActivity(rolloverAt + 20 * 60 * 1000);
        expect(s._liveTrialKey()).toBe('swarm');

        // The next trial opened by skilling still suppresses this fight's leftover reading
        const later = rolloverAt + 3 * 24 * 60 * 60 * 1000;
        s.noteTrialActivity(later);
        expect(s._liveTrialKey()).toBeNull();
    });

    test('a tick that rolls the session over drops last trial’s kept plan key', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.liveTrialKey = 'badger';

        // Inside the session window the key belongs to this trial
        s.noteTrialActivity(NOW + 30 * 60 * 1000);
        expect(s.liveTrialKey).toBe('badger');

        s.noteTrialActivity(NOW + 24 * 60 * 60 * 1000);
        expect(s.liveTrialKey).toBeNull();
    });

    test('a trial that runs past the hour — skilling hour into combat hour — keeps its session while it ticks', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });

        // Ticks every ten minutes for two and a half hours: a skilling hour and
        // a combat hour back to back, with the session begun at the whistle
        let t = NOW;
        for (let i = 0; i < 15; i++) {
            t += 10 * 60 * 1000;
            s.noteTrialActivity(t);
        }
        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players)).toHaveLength(1);

        // A capture well past the old sixty-five-minute clock lands in the same session
        s.recordCapture(snap('Bob', 2, []), { at: t, now: t });
        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players)).toHaveLength(2);

        // And an explicit "trial start" while it is still ticking is not a new trial
        s.noteTrialStart(t + 1000);
        expect(s.session.startedAt).toBe(NOW);

        // Silence for longer than a trial, then a tick: that is the next one
        s.noteTrialActivity(t + SESSION_MAX_AGE_MS + 1);
        expect(s.session.players).toEqual({});
    });

    test('a trial tick with no session at all is a no-op', () => {
        const s = session();
        s.noteTrialActivity(NOW);
        expect(s.session).toBeNull();
    });

    test('a wrong-guild name drops the session; the same guild keeps it', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.session.guildName = 'Cats';

        s.setGuildName('Cats');
        expect(s.session).not.toBeNull();

        s.setGuildName('Dogs');
        expect(s.session).toBeNull();
    });

    test('a session started before the guild was known still goes on a guild change', () => {
        const s = session();
        s.setGuildName('Cats');
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        // `_start` stamps the guild it knew, which was none
        s.session.guildName = null;

        s.setGuildName('Dogs');
        expect(s.session).toBeNull();
    });

    test('the first name to arrive keeps a session recorded before it', () => {
        const s = session();
        s.setGuildName(null);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.session.guildName = null;

        s.setGuildName('Cats');
        expect(s.session).not.toBeNull();
    });
});

describe('join key and roster changes', () => {
    test('a slot reorder cannot transplant abilities: characterId keys the capture', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        // The roster reorders; Alice's row moves but her capture does not
        s.setRoster(['Bob', 'Alice']);
        const rows = s.participants();
        expect(rows[1].name).toBe('Alice');
        expect(rows[1].capture.abilities).toEqual([{ hrid: '/abilities/fierce_aura', level: 70 }]);
        expect(rows[0].capture).toBeNull();
    });

    test('a re-capture of the same characterId replaces in place', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/sweep', level: 10 }]), { at: NOW });
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/aqua_aura', level: 20 }]), { at: NOW + 1000 });
        expect(Object.keys(s.session.players)).toEqual(['id:1']);
        expect(s.session.players['id:1'].abilities).toEqual([{ hrid: '/abilities/aqua_aura', level: 20 }]);
    });

    test('an id-carrying capture adopts an earlier id-less sighting of the same name', () => {
        const s = session();
        s.recordCapture(snap('Alice', null, [], { abilitiesAuthoritative: false, source: 'popup' }), { at: NOW });
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/sweep', level: 5 }]), { at: NOW + 1000 });
        expect(Object.keys(s.session.players)).toEqual(['id:1']);
    });

    test('a joining participant adds exactly one outstanding capture', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(s.state(GAME).outstanding.map((row) => row.name)).toEqual(['Bob']);

        s.setRoster(['Alice', 'Bob', 'Cara']);
        expect(s.state(GAME).outstanding.map((row) => row.name)).toEqual(['Bob', 'Cara']);
    });

    test('a departed player keeps the capture and is marked not-current', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        s.setRoster(['Bob']);
        const view = s.state(GAME);
        expect(view.rosterCount).toBe(1);
        expect(view.capturedCount).toBe(0);
        expect(view.notCurrent.map((player) => player.name)).toEqual(['Alice']);
    });
});

describe('what counts as captured', () => {
    test('an authoritative empty kit is genuinely empty: captured, no auras', () => {
        const s = session(['Alice']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        const view = s.state(GAME);
        expect(view.capturedCount).toBe(1);
        expect(view.complete).toBe(true);
        expect(view.auras).toEqual({});
        expect(view.coverage['/abilities/fierce_aura']).toBe('missing');
    });

    test('a stat-only capture stays outstanding', () => {
        const s = session(['Alice']);
        s.recordCapture(snap('Alice', 1, [], { abilitiesAuthoritative: false, source: 'popup' }), { at: NOW });
        const view = s.state(GAME);
        expect(view.capturedCount).toBe(0);
        expect(view.complete).toBe(false);
        expect(view.outstanding).toHaveLength(1);
        expect(view.coverage['/abilities/fierce_aura']).toBe('unknown');
    });

    test('a stat-only sighting never erases an authoritative kit', () => {
        const s = session(['Alice']);
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        s.recordCapture(snap('Alice', 1, [], { abilitiesAuthoritative: false, source: 'popup' }), { at: NOW + 500 });
        const view = s.state(GAME);
        expect(view.capturedCount).toBe(1);
        expect(view.auras['/abilities/fierce_aura'].provider).toBe('Alice');
    });
});

describe('the finished trial survives a reload', () => {
    beforeEach(() => {
        disk.value = null;
        disk.saved = null;
    });

    /** A completed 2/2 session as an earlier page-load persisted it */
    const storedSession = (startedAt) => ({
        startedAt,
        guildName: 'Cats',
        captureTier: 4,
        capturedTiers: [4],
        completedAt: startedAt + 60_000,
        players: {
            'id:1': {
                characterId: 1,
                name: 'Alice',
                capturedAt: startedAt + 30_000,
                capturedTier: 4,
                source: 'battle_unit_fetched',
                abilitiesAuthoritative: true,
                abilities: [{ hrid: '/abilities/fierce_aura', level: 70 }],
            },
            'id:2': {
                characterId: 2,
                name: 'Bob',
                capturedAt: startedAt + 60_000,
                capturedTier: 4,
                source: 'battle_unit_fetched',
                abilitiesAuthoritative: true,
                abilities: [],
            },
        },
        roster: [
            { characterId: 1, name: 'Alice' },
            { characterId: 2, name: 'Bob' },
        ],
    });

    test('a session older than the trial hour is kept, roster and all', async () => {
        // Two hours on: the trial is over, and the completed 8/8 view is
        // exactly what the panel is asked for — until the next trial's first
        // capture starts a fresh session
        disk.value = storedSession(NOW - 2 * 60 * 60_000);

        const s = new GuildTrialAbilities();
        await s.initialize('Cats');

        expect(s.session?.startedAt).toBe(NOW - 2 * 60 * 60_000);
        expect(s.roster.map((member) => member.name)).toEqual(['Alice', 'Bob']);
        const view = s.state(GAME);
        expect(view.capturedCount).toBe(2);
        expect(view.complete).toBe(true);
        expect(view.auras['/abilities/fierce_aura'].provider).toBe('Alice');
    });

    test('a wrong-guild session is still not adopted', async () => {
        disk.value = storedSession(NOW - 10 * 60_000);

        const s = new GuildTrialAbilities();
        await s.initialize('Dogs');

        expect(s.session).toBeNull();
        expect(s.roster).toEqual([]);
    });

    test('the next trial’s first capture still starts a fresh session', async () => {
        disk.value = storedSession(NOW - 2 * 60 * 60_000);

        const s = new GuildTrialAbilities();
        await s.initialize('Cats');
        s.recordCapture(snap('Cara', 3, []), { at: NOW });

        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players)).toEqual(['id:3']);
    });

    test('the roster rides along with every persisted session', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });

        expect(disk.saved?.roster?.map((member) => member.name)).toEqual(['Alice', 'Bob']);
    });
});

describe('the guild name arrives after the module does', () => {
    const CATS = 'guildTrialAbilities_Cats';

    /** A session on disk, as a page load would have written it */
    const onDisk = (startedAt, players, guildName = 'Cats') => ({
        startedAt,
        guildName,
        captureTier: 4,
        capturedTiers: [4],
        completedAt: null,
        players,
        roster: [
            { characterId: 1, name: 'Alice' },
            { characterId: 2, name: 'Bob' },
        ],
    });

    /** One captured player, as the session stores them */
    const stored = (characterId, name, at) => ({
        characterId,
        name,
        capturedAt: at,
        capturedTier: 4,
        source: 'battle_unit_fetched',
        abilitiesAuthoritative: true,
        abilities: [{ hrid: '/abilities/fierce_aura', level: 70 }],
    });

    test('a capture taken before the name arrived is found again on the next load', async () => {
        // The reported symptom: two players captured, a reload, and the panel
        // back at 0 — the writes went to the guild's key and the read did not
        const first = new GuildTrialAbilities();
        await first.initialize(null);
        first.setRoster(['Alice', 'Bob']);
        await first.setGuildName('Cats');
        first.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(disk.keys[CATS]).toBeTruthy();

        const next = new GuildTrialAbilities();
        await next.initialize(null);
        await next.setGuildName('Cats');

        expect(Object.keys(next.session?.players || {})).toEqual(['id:1']);
        expect(next.state(GAME).capturedCount).toBe(1);
    });

    test('the trial the session was compared as survives a reload', async () => {
        const first = new GuildTrialAbilities();
        await first.initialize('Cats');
        first.setRoster(['Alice', 'Bob']);
        first.setLiveTrial('Trial Badger');
        first.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(disk.keys[CATS].trialKey).toBe('badger');

        // Reloaded with trial tracking off: nothing but the stored copy names the trial
        const next = new GuildTrialAbilities();
        await next.initialize('Cats');
        expect(next._liveTrialKey()).toBe('badger');
    });

    test('a name arriving over a session in hand merges rather than strands it', async () => {
        disk.keys[CATS] = onDisk(NOW - 5 * 60_000, { 'id:2': stored(2, 'Bob', NOW - 4 * 60_000) });

        const s = new GuildTrialAbilities();
        await s.initialize(null);
        s.setRoster(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        await s.setGuildName('Cats');

        expect(Object.keys(s.session.players).sort()).toEqual(['id:1', 'id:2']);
        expect(s.session.startedAt).toBe(NOW - 5 * 60_000);
        expect(s.state(GAME).complete).toBe(true);
    });

    test('a capture landing while the restore is in flight is not swallowed by it', async () => {
        disk.keys[CATS] = onDisk(NOW - 10 * 60_000, { 'id:1': stored(1, 'Alice', NOW - 9 * 60_000) });

        const s = new GuildTrialAbilities();
        const pending = s.initialize('Cats');
        s.setRoster(['Alice', 'Bob']);
        s.recordCapture(snap('Bob', 2, []), { at: NOW });
        await pending;

        expect(Object.keys(s.session.players).sort()).toEqual(['id:1', 'id:2']);
    });

    test('a stored session from another guild is never merged in', async () => {
        disk.keys[CATS] = onDisk(NOW - 5 * 60_000, { 'id:2': stored(2, 'Bob', NOW - 4 * 60_000) }, 'Dogs');

        const s = new GuildTrialAbilities();
        await s.initialize(null);
        s.setRoster(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        await s.setGuildName('Cats');

        expect(Object.keys(s.session.players)).toEqual(['id:1']);
    });

    test('a previous trial’s stored session does not drag the start backwards', async () => {
        disk.keys[CATS] = onDisk(NOW - 3 * 60 * 60_000, { 'id:2': stored(2, 'Bob', NOW - 3 * 60 * 60_000) });

        const s = new GuildTrialAbilities();
        await s.initialize(null);
        s.setRoster(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        await s.setGuildName('Cats');

        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players)).toEqual(['id:1']);
    });
});

describe('a session continued in the combat hour is the skilling hour’s', () => {
    const MIN = 60_000;
    /** A trial ticked from its skilling whistle into the combat hour, with two kits read there */
    async function trialSoFar() {
        Object.assign(disk, { value: null, saved: null, keys: {}, queued: {}, hold: false });
        game.characterId = 1;
        const s = new GuildTrialAbilities();
        await s.initialize('Milky');
        s.noteTrialStart(NOW);
        for (let minute = 1; minute < 70; minute++) s.noteTrialActivity(NOW + minute * MIN);
        s.recordCapture(snap('Bob', 2, []), { at: NOW + 66 * MIN });
        s.recordCapture(snap('Cleo', 3, []), { at: NOW + 69 * MIN });
        return s;
    }
    const kits = (session) => Object.keys(session.players).sort();

    test('a reload whose first kit lands before the guild’s name keeps every kit read before it', async () => {
        await trialSoFar();
        const reloaded = new GuildTrialAbilities();
        await reloaded.initialize(null);
        reloaded.recordCapture(snap('Dave', 4, []), { at: NOW + 70 * MIN });
        await reloaded.setGuildName('Milky');

        expect(kits(reloaded.session)).toEqual(['id:2', 'id:3', 'id:4']);
        expect(kits(disk.keys[sessionStorageKey('Milky', 1)])).toEqual(['id:2', 'id:3', 'id:4']);
        expect(reloaded.session.startedAt).toBe(NOW);
    });

    test('a pull of a device that opened in the combat hour loses neither side, and later kits still save', async () => {
        const s = await trialSoFar();
        const key = sessionStorageKey('Milky', 1);
        const other = {
            startedAt: NOW + 68 * MIN,
            lastActivityAt: NOW + 69 * MIN,
            guildName: 'Milky',
            captureTier: null,
            capturedTiers: [],
            completedAt: null,
            players: {
                'id:9': {
                    characterId: 9,
                    name: 'Zed',
                    abilities: [],
                    abilitiesAuthoritative: true,
                    capturedAt: NOW + 69 * MIN,
                },
            },
        };
        expect(kits(mergeStoredSessions(other, disk.keys[key]))).toEqual(['id:2', 'id:3', 'id:9']);
        disk.keys[key] = mergeStoredSessions(disk.keys[key], other);
        s.recordCapture(snap('Dave', 4, []), { at: NOW + 71 * MIN });

        expect(kits(disk.keys[key])).toEqual(['id:2', 'id:3', 'id:4', 'id:9']);
        expect(kits(s.session)).toEqual(['id:2', 'id:3', 'id:4', 'id:9']);
    });

    test('a trial silent past the limit before the next began is still another trial', async () => {
        await trialSoFar();
        const reloaded = new GuildTrialAbilities();
        await reloaded.initialize(null);
        reloaded.recordCapture(snap('Dave', 4, []), { at: NOW + 69 * MIN + SESSION_MAX_AGE_MS + 1 });
        await reloaded.setGuildName('Milky');
        expect(kits(reloaded.session)).toEqual(['id:4']);
    });

    /** A copy of yesterday's trial on another device, kept active until now by Battle Info read since */
    const trialBefore = () => ({
        startedAt: NOW - 24 * 60 * MIN,
        lastActivityAt: NOW - 10 * MIN,
        guildName: 'Milky',
        captureTier: null,
        capturedTiers: [],
        completedAt: null,
        players: { 'id:9': { ...snap('Zed', 9, []), capturedAt: NOW - 10 * MIN } },
        roster: [],
        trialKey: 'badger',
    });

    test.each([
        ['in its skilling hour, naming no boss yet', null],
        ['in its combat hour, naming another boss', 'swarm'],
    ])('a pull of the trial before stays out of a trial %s', async (_when, encounter) => {
        Object.assign(disk, { value: null, saved: null, keys: {}, queued: {}, hold: false });
        game.characterId = 1;
        const key = sessionStorageKey('Milky', 1);
        const s = new GuildTrialAbilities();
        await s.initialize('Milky');
        s.setLiveTrialSource(() => encounter);
        s.noteTrialStart(NOW);
        s.recordCapture(snap('Bob', 2, []), { at: NOW + MIN });

        // Either device's copy may be the local one
        expect(kits(mergeStoredSessions(trialBefore(), disk.keys[key]))).toEqual(['id:2']);
        disk.keys[key] = mergeStoredSessions(disk.keys[key], trialBefore());
        await s.adoptPulled({ guildHistory: [key] });
        s.recordCapture(snap('Cleo', 3, []), { at: NOW + 2 * MIN });

        expect(kits(disk.keys[key])).toEqual(['id:2', 'id:3']);
        expect(kits(s.session)).toEqual(['id:2', 'id:3']);
        expect(s.session.startedAt).toBe(NOW);
    });

    test('a write or a restart onto the trial before’s stored copy keeps the two apart', async () => {
        Object.assign(disk, { value: null, saved: null, keys: {}, queued: {}, hold: false });
        game.characterId = 1;
        const key = sessionStorageKey('Milky', 1);
        disk.keys[key] = trialBefore();
        const s = new GuildTrialAbilities();
        await s.initialize(null);
        s.recordCapture(snap('Bob', 2, []), { at: NOW });
        await s.setGuildName('Milky');

        expect(kits(s.session)).toEqual(['id:2']);
        expect(kits(disk.keys[key])).toEqual(['id:2']);
        expect(s.session.startedAt).toBe(NOW);
    });

    test('one trial’s two hours naming different bosses are still one trial', async () => {
        Object.assign(disk, { value: null, saved: null, keys: {}, queued: {}, hold: false });
        game.characterId = 1;
        const key = sessionStorageKey('Milky', 1);
        const s = new GuildTrialAbilities();
        await s.initialize('Milky');
        // The last trial's fight; the damage module still names it until the next combat hour
        s.setLiveTrialSource(() => ({ encounter: 'badger', instance: NOW - 23 * 60 * MIN }));
        s.recordCapture(snap('Bob', 2, []), { at: NOW - 23 * 60 * MIN });
        // A kit read 25 minutes before the next start begins its session, ticked to the end of the skilling hour
        s.recordCapture(snap('Bob', 2, []), { at: NOW - 25 * MIN });
        for (let minute = 0; minute < 60; minute++) s.noteTrialActivity(NOW + minute * MIN);
        s.recordCapture(snap('Cleo', 3, []), { at: NOW + 59 * MIN });
        expect(disk.keys[key].trialKey).toBe('badger');

        // A second device opened late in the combat hour, against this trial's own boss
        const other = {
            ...trialBefore(),
            startedAt: NOW + 110 * MIN,
            lastActivityAt: NOW + 111 * MIN,
            trialKey: 'swarm',
        };
        expect(kits(mergeStoredSessions(disk.keys[key], other))).toEqual(['id:2', 'id:3', 'id:9']);
        expect(kits(mergeStoredSessions(other, disk.keys[key]))).toEqual(['id:2', 'id:3', 'id:9']);
    });

    test.each([
        ['read 35 minutes after the end', 0, 120, 155],
        ['read at the end, of a trial whose first kit came 60 minutes before it', -60, 115, 120],
        ['read 60 minutes after the end, the first having come 60 minutes before the start', -60, 120, 180],
    ])('a kit %s joins the ones read before a reload, and a second device’s', async (_when, first, last, late) => {
        Object.assign(disk, { value: null, saved: null, keys: {}, queued: {}, hold: false });
        game.characterId = 1;
        const key = sessionStorageKey('Milky', 1);
        const s = new GuildTrialAbilities();
        await s.initialize('Milky');
        s.recordCapture(snap('Bob', 2, []), { at: NOW + first * MIN });
        for (let minute = 0; minute <= last; minute++) s.noteTrialActivity(NOW + minute * MIN);
        s.recordCapture(snap('Cleo', 3, []), { at: NOW + last * MIN });

        const other = { ...trialBefore(), startedAt: NOW + late * MIN, lastActivityAt: NOW + late * MIN };
        expect(kits(mergeStoredSessions(disk.keys[key], other))).toEqual(['id:2', 'id:3', 'id:9']);
        expect(kits(mergeStoredSessions(other, disk.keys[key]))).toEqual(['id:2', 'id:3', 'id:9']);

        const reloaded = new GuildTrialAbilities();
        await reloaded.initialize(null);
        reloaded.recordCapture(snap('Dave', 4, []), { at: NOW + late * MIN });
        await reloaded.setGuildName('Milky');
        expect(kits(reloaded.session)).toEqual(['id:2', 'id:3', 'id:4']);
        expect(kits(disk.keys[key])).toEqual(['id:2', 'id:3', 'id:4']);
    });
});

describe('when a capture may end a session', () => {
    test('an old sheet folded in mid-trial does not restart the session', () => {
        // The adopt path hands over kits read minutes or an hour apart, all of
        // them arriving now. Only the arrival clock may end a session; the
        // stamp on the kit says when it was read, and nothing more
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW, now: NOW });
        s.recordCapture(snap('Bob', 2, []), { at: NOW + SESSION_MAX_AGE_MS + 1, now: NOW + 1000 });

        expect(s.session.startedAt).toBe(NOW);
        expect(Object.keys(s.session.players).sort()).toEqual(['id:1', 'id:2']);
    });

    test('a genuinely late arrival still starts the next trial’s session', () => {
        const s = session();
        s.recordCapture(snap('Alice', 1, []), { at: NOW, now: NOW });
        s.recordCapture(snap('Bob', 2, []), { at: NOW, now: NOW + SESSION_MAX_AGE_MS + 1 });

        expect(s.session.startedAt).toBe(NOW + SESSION_MAX_AGE_MS + 1);
        expect(Object.keys(s.session.players)).toEqual(['id:2']);
    });
});

describe('aura aggregation', () => {
    const captured = (name, characterId, abilities) => ({
        name,
        characterId,
        abilities,
        abilitiesAuthoritative: true,
    });

    test('expected auras come off the ability data, not a list', () => {
        expect(expectedAuraHrids(GAME).sort()).toEqual(['/abilities/aqua_aura', '/abilities/fierce_aura']);
    });

    test('highest level wins the provider slot; lower copies are redundant, listed once', () => {
        const auras = aggregateAuras(
            [
                captured('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 60 }]),
                captured('Bob', 2, [{ hrid: '/abilities/fierce_aura', level: 78 }]),
                captured('Cara', 3, [{ hrid: '/abilities/fierce_aura', level: 40 }]),
            ],
            GAME
        );
        const fierce = auras['/abilities/fierce_aura'];
        expect(fierce.highestLevel).toBe(78);
        expect(fierce.provider).toBe('Bob');
        expect(fierce.duplicateCount).toBe(2);
        expect(fierce.providers.map((provider) => provider.name)).toEqual(['Bob', 'Alice', 'Cara']);
    });

    test('different aura hrids are never duplicates of each other', () => {
        const auras = aggregateAuras(
            [
                captured('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 60 }]),
                captured('Bob', 2, [{ hrid: '/abilities/aqua_aura', level: 50 }]),
            ],
            GAME
        );
        expect(auras['/abilities/fierce_aura'].duplicateCount).toBe(0);
        expect(auras['/abilities/aqua_aura'].duplicateCount).toBe(0);
    });

    test('one player equipping the same hrid twice counts once', () => {
        const auras = aggregateAuras(
            [
                captured('Alice', 1, [
                    { hrid: '/abilities/fierce_aura', level: 60 },
                    { hrid: '/abilities/fierce_aura', level: 60 },
                ]),
            ],
            GAME
        );
        expect(auras['/abilities/fierce_aura'].providers).toHaveLength(1);
        expect(auras['/abilities/fierce_aura'].duplicateCount).toBe(0);
    });

    test('non-auras and non-authoritative entries contribute nothing', () => {
        const auras = aggregateAuras(
            [
                captured('Alice', 1, [
                    { hrid: '/abilities/sweep', level: 99 },
                    { hrid: '/abilities/vampirism', level: 99 },
                ]),
                { name: 'Bob', characterId: 2, abilities: [{ hrid: '/abilities/fierce_aura', level: 70 }] },
            ],
            GAME
        );
        expect(auras).toEqual({});
    });

    test('missing only at full authoritative coverage; unknown before', () => {
        expect(auraCoverage({}, GAME, false)['/abilities/fierce_aura']).toBe('unknown');
        expect(auraCoverage({}, GAME, true)['/abilities/fierce_aura']).toBe('missing');
        const covered = { '/abilities/fierce_aura': { providers: [{ name: 'Alice' }] } };
        expect(auraCoverage(covered, GAME, false)['/abilities/fierce_aura']).toBe('covered');
    });
});

describe('exportSnapshot', () => {
    let s;
    beforeEach(() => {
        s = session(['Alice', 'Bob']);
        s.setTier(4);
    });

    test('a partial session exports unknownAuras, never missingAuras', () => {
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        const out = s.exportSnapshot(GAME);
        expect(out.complete).toBe(false);
        expect(out.completedAt).toBeNull();
        expect(out.missingAuras).toBeUndefined();
        expect(out.unknownAuras).toEqual(['/abilities/aqua_aura']);
        expect(out.auras['/abilities/fierce_aura'].provider).toBe('Alice');
    });

    test('a complete session names what is provably missing', () => {
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        s.setTier(5);
        s.recordCapture(snap('Bob', 2, [{ hrid: '/abilities/sweep', level: 50 }]), { at: NOW + 1000 });

        const out = s.exportSnapshot(GAME);
        expect(out.complete).toBe(true);
        expect(out.completedAt).toBe(NOW + 1000);
        expect(out.captureTier).toBe(4);
        expect(out.capturedTiers).toEqual([4, 5]);
        expect(out.missingAuras).toEqual(['/abilities/aqua_aura']);
        expect(out.unknownAuras).toEqual([]);
        expect(out.players['1']).toMatchObject({ name: 'Alice', capturedTier: 4, abilitiesAuthoritative: true });
        expect(out.players['2']).toMatchObject({ name: 'Bob', capturedTier: 5 });
    });

    test('a joiner after completion un-completes the export', () => {
        s.setRoster(['Alice']);
        s.recordCapture(snap('Alice', 1, []), { at: NOW });
        expect(s.exportSnapshot(GAME).complete).toBe(true);

        s.setRoster(['Alice', 'Cara']);
        const out = s.exportSnapshot(GAME);
        expect(out.complete).toBe(false);
        expect(out.completedAt).toBeNull();
        expect(out.missingAuras).toBeUndefined();
    });

    test('a historical same-name capture does not export the current participant verdict', () => {
        const current = session([{ characterId: 2, name: 'Alice' }]);
        current.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        vi.spyOn(guildTrialPlan, 'parsed').mockReturnValue(parsePlan('Alice: Aqua Aura', GAME));

        try {
            const out = current.exportSnapshot(GAME);

            expect(out.players['1']).toMatchObject({ name: 'Alice', abilitiesAuthoritative: true });
            expect(out.players['1']).not.toHaveProperty('planVerdict');
        } finally {
            vi.restoreAllMocks();
        }
    });

    test('a renamed current participant verdict stays with its same-id capture', () => {
        const renamed = session([{ characterId: 1, name: 'Alicia' }]);
        renamed.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        vi.spyOn(guildTrialPlan, 'parsed').mockReturnValue(parsePlan('Alicia: Aqua Aura', GAME));

        try {
            const out = renamed.exportSnapshot(GAME);

            expect(out.players['1'].planVerdict).toMatchObject({
                name: 'Alicia',
                planName: 'Alicia',
                status: 'missing',
            });
        } finally {
            vi.restoreAllMocks();
        }
    });
});

describe('class tags from the ability stream', () => {
    /** Ability data with a style and an element on it, as `class-inference` reads */
    const STREAM_GAME = {
        ...GAME,
        '/abilities/fireball': {
            name: 'Fireball',
            abilityEffects: [
                {
                    effectType: '/ability_effect_types/damage',
                    combatStyleHrid: '/combat_styles/magic',
                    damageType: '/damage_types/fire',
                },
            ],
        },
        '/abilities/steady_shot': {
            name: 'Steady Shot',
            abilityEffects: [
                {
                    effectType: '/ability_effect_types/damage',
                    combatStyleHrid: '/combat_styles/ranged',
                    damageType: '/damage_types/physical',
                },
            ],
        },
        '/abilities/bloom': {
            name: 'Bloom',
            abilityEffects: [{ effectType: '/ability_effect_types/heal', targetType: 'lowestHpAlly' }],
        },
    };

    test('a member nobody has clicked still earns a tag from what they cast', () => {
        const s = session(['Alice', 'Bob']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('Alice', '/abilities/fireball');
        s.noteAbilityCast('Alice', '/abilities/fireball');

        const state = s.state(STREAM_GAME);
        const alice = state.participants.find((row) => row.name === 'Alice');

        // No capture at all — the row is still "needs Battle Info"
        expect(alice.captured).toBe(false);
        expect(alice.classTag).toMatchObject({ key: 'fireMage', label: 'Fire Mage' });
        expect(alice.classTag.evidence).toEqual(['/abilities/fireball']);
        // And a member nothing has been seen from stays blank rather than guessed
        expect(state.participants.find((row) => row.name === 'Bob').classTag).toBeNull();
    });

    test('the name key is case-insensitive, as the fight view’s spelling is not guaranteed', () => {
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('alice', '/abilities/steady_shot');

        expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('ranged');
    });

    test('a hand-set class overrides the inference, here and everywhere else a tag is drawn', async () => {
        // Reported: the Trial Abilities panel kept showing the auto-attacking
        // tank's inferred role instead of the class set for them from the
        // scoreboard's player menu — every other board applies the override
        // through `player-menu.js`, but this panel is fed straight from
        // `classOf`/`state()`, which never did
        _resetClassOverrides();
        try {
            const s = session(['Alice']);
            s.noteTrialStart(NOW);
            s.noteAbilityCast('Alice', '/abilities/steady_shot');
            expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('ranged');

            await setClassOverride('Alice', 'tank');

            const view = s.state(STREAM_GAME).participants[0].classTag;
            expect(view.key).toBe('tank');
            expect(view.manual).toBe(true);
            expect(view.basis).toBe('set by you');
            // The inferred verdict is kept alongside, not thrown away
            expect(view.inferred?.key).toBe('ranged');
        } finally {
            _resetClassOverrides();
        }
    });

    test('a healer is named by the heal, not by the damage they also do', () => {
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('Alice', '/abilities/fireball');
        s.noteAbilityCast('Alice', '/abilities/bloom');

        expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('healer');
    });

    test('a real cast beats a bare threat number — the misclassification this guards against', () => {
        // Every sheet carries a nonzero threat reading; a captured mage with
        // an observed fireball must not be reclassified tank off that alone
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('Alice', '/abilities/fireball');
        s.recordCapture(snap('Alice', 1, [], { stats: { threat: 4, combatStyleHrids: ['/combat_styles/smash'] } }), {
            at: NOW,
        });

        expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('fireMage');
    });

    test('threat on a captured sheet still tags a tank once nothing else is known', () => {
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.recordCapture(snap('Alice', 1, [], { stats: { threat: 4, combatStyleHrids: ['/combat_styles/smash'] } }), {
            at: NOW,
        });

        expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('tank');
    });

    test('a mage with an ordinary threat reading is not tank next to a party whose baseline sits near it', () => {
        // The reported scenario: atlan and bilibili both carried a moderate
        // Threat number and a mage kit — "guessed Fire Mage/Water Mage, Battle
        // Info says Tank" was the bug. A roster of several similar mages
        // establishes the baseline every one of them sits near, and the one
        // real tank sits well clear of it.
        const s = session(['Atlan', 'Bilibili', 'Cleric', 'Rogue', 'Tanky']);
        s.noteTrialStart(NOW);
        s.recordCapture(snap('Atlan', 1, [{ hrid: '/abilities/fireball' }], { stats: { threat: 208 } }), { at: NOW });
        s.recordCapture(snap('Bilibili', 2, [{ hrid: '/abilities/fireball' }], { stats: { threat: 195 } }), {
            at: NOW,
        });
        s.recordCapture(snap('Cleric', 3, [{ hrid: '/abilities/fireball' }], { stats: { threat: 220 } }), { at: NOW });
        s.recordCapture(snap('Rogue', 4, [{ hrid: '/abilities/fireball' }], { stats: { threat: 180 } }), { at: NOW });
        // The real tank: threat far above what everyone else's sheet shows,
        // and no damaging ability of their own to say otherwise
        s.recordCapture(snap('Tanky', 5, [], { stats: { threat: 1400 } }), { at: NOW });

        const state = s.state(STREAM_GAME);
        const byName = (name) => state.participants.find((row) => row.name === name).classTag.key;

        expect(byName('Atlan')).toBe('fireMage');
        expect(byName('Bilibili')).toBe('fireMage');
        expect(byName('Tanky')).toBe('tank');
    });

    test('a party threat baseline is what tells apart a blank-kit member near it from one well above it', () => {
        // No captured abilities for either — this exercises the baseline
        // arithmetic in guild-trial-abilities.js itself (rule 3 never fires
        // for either row), not the reordering covered above
        const s = session(['A', 'B', 'C', 'D', 'Tanky']);
        s.noteTrialStart(NOW);
        s.recordCapture(snap('A', 1, [], { stats: { threat: 200 } }), { at: NOW });
        s.recordCapture(snap('B', 2, [], { stats: { threat: 190 } }), { at: NOW });
        s.recordCapture(snap('C', 3, [], { stats: { threat: 210 } }), { at: NOW });
        s.recordCapture(snap('D', 4, [], { stats: { threat: 205 } }), { at: NOW });
        s.recordCapture(snap('Tanky', 5, [], { stats: { threat: 1400 } }), { at: NOW });

        const state = s.state(STREAM_GAME);
        const byName = (name) => state.participants.find((row) => row.name === name).classTag;

        expect(byName('A')).toBeNull();
        expect(byName('Tanky').key).toBe('tank');
    });

    test('the sheet’s own style tags a captured member whose casts were never streamed', () => {
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.recordCapture(
            snap('Alice', 1, [], { stats: { combatStyleHrids: ['/combat_styles/ranged'], damageType: '' } }),
            { at: NOW }
        );

        expect(s.state(STREAM_GAME).participants[0].classTag).toMatchObject({
            key: 'ranged',
            basis: expect.stringContaining('weapon style'),
        });
    });

    test('a new trial forgets the previous hour’s casts', () => {
        const s = session(['Alice']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('Alice', '/abilities/fireball');
        expect(s.state(STREAM_GAME).participants[0].classTag.key).toBe('fireMage');

        s.noteTrialStart(NOW + SESSION_MAX_AGE_MS + 1000);
        expect(s.state(STREAM_GAME).participants[0].classTag).toBeNull();
    });

    test('a captured player’s cast guess is checked against their Battle Info', () => {
        const s = session(['Alice', 'Bob', 'Cara']);
        s.noteTrialStart(NOW);
        // Alice casts fire and carries fire: agree. Bob casts fire but his
        // sheet is a healer's: disagree. Cara has cast nothing: untested
        s.noteAbilityCast('Alice', '/abilities/fireball');
        s.noteAbilityCast('Bob', '/abilities/fireball');
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fireball' }]), { at: NOW });
        s.recordCapture(snap('Bob', 2, [{ hrid: '/abilities/bloom' }]), { at: NOW });
        s.recordCapture(snap('Cara', 3, [{ hrid: '/abilities/fireball' }]), { at: NOW });

        const state = s.state(STREAM_GAME);
        const byName = Object.fromEntries(state.participants.map((row) => [row.name, row.classCheck]));
        expect(byName.Alice.agree).toBe(true);
        expect(byName.Bob.agree).toBe(false);
        expect(byName.Bob.guess.key).toBe('fireMage');
        expect(byName.Bob.actual.key).toBe('healer');
        expect(byName.Cara.agree).toBeNull();
        expect(state.classChecks).toEqual({ agree: 1, disagree: 1, untested: 1 });
    });

    test('the captured sheet keeps the weapon passives, and drops a sheet that says nothing', () => {
        const kept = classSheet({ threat: 12, pierce: 0.3, curse: 0, criticalRate: 0.2 });
        expect(kept).toMatchObject({ threat: 12, pierce: 0.3 });
        // A zero passive is no passive, and an unrelated stat is nobody's business
        expect(kept.curse).toBeUndefined();
        expect(kept.criticalRate).toBeUndefined();

        // A passive alone is worth keeping — it is the whole crossbow fix
        expect(classSheet({ pierce: 0.3 })).toMatchObject({ pierce: 0.3 });
        expect(classSheet({ criticalRate: 0.2 })).toBeNull();
    });

    test('the crossbow case: the fetched sheet’s pierce passive outranks the melee kit', () => {
        // The game's own item data says what pierce means — a ranged weapon's
        // passive — and the reported failure was this exact unit: a crossbow
        // in hand, melee abilities slotted, tagged Melee off the kit
        game.items = {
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
        };
        const MAP = {
            ...STREAM_GAME,
            '/abilities/cleave': {
                name: 'Cleave',
                abilityEffects: [
                    {
                        effectType: '/ability_effect_types/damage',
                        combatStyleHrid: '/combat_styles/slash',
                        damageType: '/damage_types/physical',
                    },
                ],
            },
        };
        const meleeKit = [{ hrid: '/abilities/cleave' }];

        // Never fetched: the kit is all there is, and the old answer stands
        const unfetched = session(['Alice']);
        unfetched.noteTrialStart(NOW);
        unfetched.recordCapture(snap('Alice', 1, meleeKit), { at: NOW });
        expect(unfetched.state(MAP).participants[0].classTag.key).toBe('melee');

        // Fetched: the Battle Info sheet carries the weapon's own passive
        const fetched = session(['Alice']);
        fetched.noteTrialStart(NOW);
        fetched.recordCapture(
            snap('Alice', 1, meleeKit, {
                stats: {
                    pierce: 0.3,
                    threat: 100,
                    combatStyleHrids: ['/combat_styles/ranged'],
                    damageType: '/damage_types/physical',
                },
            }),
            { at: NOW }
        );
        const tag = fetched.state(MAP).participants[0].classTag;
        expect(tag.key).toBe('ranged');
        expect(tag.basis).toContain('pierce');
    });

    test('a cast for a name with no session in hand starts no session', () => {
        const s = new GuildTrialAbilities();
        s.guildName = 'Cats';

        expect(s.noteAbilityCast('Alice', '/abilities/fireball')).toBe(true);
        expect(s.session).toBeNull();
    });

    test('classes() is the same verdicts keyed by lowercased name', () => {
        const s = session(['Alice', 'Bob']);
        s.noteTrialStart(NOW);
        s.noteAbilityCast('Alice', '/abilities/steady_shot');

        expect(s.classes(STREAM_GAME)).toEqual({ alice: expect.objectContaining({ key: 'ranged' }) });
        expect(s.state(STREAM_GAME).classes).toEqual(s.classes(STREAM_GAME));
    });
});

describe('merging two devices stored trial sessions', () => {
    const player = (name, extra = {}) => ({
        characterId: null,
        name,
        capturedAt: null,
        capturedTier: null,
        source: 'battle_unit_fetched',
        classStats: null,
        abilitiesAuthoritative: false,
        abilities: null,
        ...extra,
    });

    const session = (startedAt, players, extra = {}) => ({
        startedAt,
        lastActivityAt: startedAt,
        guildName: 'Some Guild',
        captureTier: null,
        capturedTiers: [],
        completedAt: null,
        players,
        roster: [],
        ...extra,
    });

    test('two devices each clicking half the party keep both halves', () => {
        const local = session(1000, { 'name:alice': player('Alice') }, { roster: ['Alice', 'Bob'] });
        const incoming = session(1200, { 'name:bob': player('Bob') }, { roster: ['Bob', 'Carol'] });

        const merged = mergeStoredSessions(local, incoming);

        expect(Object.keys(merged.players).sort()).toEqual(['name:alice', 'name:bob']);
        // The roster is the join key for every capture, so it is unioned too
        expect(merged.roster.map((member) => member.name).sort()).toEqual(['Alice', 'Bob', 'Carol']);
        expect(merged.startedAt).toBe(1000);
    });

    test('a stat-only sighting never demotes the other device authoritative kit', () => {
        const kit = [{ hrid: '/abilities/fierce_aura', level: 200 }];
        const captured = session(1000, {
            'name:alice': player('Alice', { abilities: kit, abilitiesAuthoritative: true, capturedAt: 1000 }),
        });
        const statOnly = session(1000, { 'name:alice': player('Alice') });

        for (const merged of [mergeStoredSessions(captured, statOnly), mergeStoredSessions(statOnly, captured)]) {
            expect(merged.players['name:alice'].abilitiesAuthoritative).toBe(true);
            expect(merged.players['name:alice'].abilities).toEqual(kit);
        }
    });

    test('sessions further apart than the trial hour are two trials, later wins', () => {
        const last = session(1_000_000, { 'name:alice': player('Alice') });
        const next = session(1_000_000 + SESSION_MAX_AGE_MS + 1, { 'name:bob': player('Bob') });

        expect(Object.keys(mergeStoredSessions(last, next).players)).toEqual(['name:bob']);
        expect(Object.keys(mergeStoredSessions(next, last).players)).toEqual(['name:bob']);
    });

    test('a session with no roster field merges without inventing one', () => {
        // Sessions persisted before the roster rode along carry no `roster`
        const legacy = { ...session(1000, { 'name:alice': player('Alice') }) };
        delete legacy.roster;
        const merged = mergeStoredSessions(legacy, session(1000, { 'name:bob': player('Bob') }, { roster: ['Bob'] }));

        expect(merged.roster.map((member) => member.name)).toEqual(['Bob']);
        expect(Object.keys(merged.players).sort()).toEqual(['name:alice', 'name:bob']);
    });

    test('an absent or startedAt-less side merges to the side that is usable', () => {
        const live = session(1000, { 'name:alice': player('Alice') });

        expect(mergeStoredSessions(null, live)).toBe(live);
        expect(mergeStoredSessions(live, null)).toBe(live);
        expect(mergeStoredSessions(live, { players: {} })).toBe(live);
        expect(mergeStoredSessions(null, null)).toBeNull();
    });

    test('capturedTiers are unioned rather than replaced', () => {
        const local = session(1000, {}, { capturedTiers: [3, 4], captureTier: 3 });
        const incoming = session(1000, {}, { capturedTiers: [4, 5], captureTier: 4 });

        expect(mergeStoredSessions(local, incoming).capturedTiers.sort()).toEqual([3, 4, 5]);
    });
});

describe('re-capture races across a merge', () => {
    const player = (name, extra = {}) => ({
        characterId: null,
        name,
        capturedAt: null,
        capturedTier: null,
        source: 'battle_unit_fetched',
        classStats: null,
        abilitiesAuthoritative: false,
        abilities: null,
        ...extra,
    });

    const session = (startedAt, players, extra = {}) => ({
        startedAt,
        lastActivityAt: startedAt,
        guildName: 'Some Guild',
        captureTier: null,
        capturedTiers: [],
        completedAt: null,
        players,
        roster: [],
        ...extra,
    });

    test('two authoritative captures of the same player: the newer capturedAt wins regardless of merge order', () => {
        const olderKit = [{ hrid: '/abilities/sweep', level: 5 }];
        const newerKit = [{ hrid: '/abilities/fierce_aura', level: 200 }];
        const staleSync = session(1000, {
            'name:alice': player('Alice', { abilities: olderKit, abilitiesAuthoritative: true, capturedAt: 1000 }),
        });
        const correctedLocal = session(1000, {
            'name:alice': player('Alice', { abilities: newerKit, abilitiesAuthoritative: true, capturedAt: 5000 }),
        });

        // Whichever side the more recent capture is passed as, it must win —
        // a pull that lands after a local re-capture must not resurrect the
        // kit that re-capture replaced
        for (const merged of [
            mergeStoredSessions(correctedLocal, staleSync),
            mergeStoredSessions(staleSync, correctedLocal),
        ]) {
            expect(merged.players['name:alice'].abilities).toEqual(newerKit);
            expect(merged.players['name:alice'].capturedAt).toBe(5000);
        }
    });
});

describe('a peer resurrecting a rekeyed player does not double the roster', () => {
    const player = (name, extra = {}) => ({
        characterId: null,
        name,
        capturedAt: null,
        capturedTier: null,
        source: 'battle_unit_fetched',
        classStats: null,
        abilitiesAuthoritative: false,
        abilities: null,
        ...extra,
    });

    const session = (startedAt, players, extra = {}) => ({
        startedAt,
        lastActivityAt: startedAt,
        guildName: 'Some Guild',
        captureTier: null,
        capturedTiers: [],
        completedAt: null,
        players,
        roster: [],
        ...extra,
    });

    test('the raw union still carries both keys (this is the bug, proven before the fix)', () => {
        // What `mergeSessions`'s player loop produces *before* the collapse
        // runs — a plain union of a local id-keyed player with a peer's
        // pre-rekey name-keyed sighting of the same person.
        const rawUnion = {
            'id:42': player('Alice', { characterId: 42 }),
            'name:alice': player('Alice'),
        };

        // Walking this roster the way any consumer does — by key — finds
        // Alice twice, once under each key. That is the double-counted row.
        const aliceRows = Object.entries(rawUnion).filter(([, entry]) => entry.name === 'Alice');
        expect(aliceRows).toHaveLength(2);
    });

    test('mergeSessions collapses a peer copy that never saw the rekey', () => {
        // Local device: recordCapture already rekeyed Alice onto her id and
        // dropped the name-only key.
        const local = session(1000, { 'id:42': player('Alice', { characterId: 42, capturedAt: 1000 }) });
        // Peer's stored copy predates the rekey it has not pulled yet.
        const stored = session(1000, { 'name:alice': player('Alice') });

        for (const merged of [mergeStoredSessions(local, stored), mergeStoredSessions(stored, local)]) {
            const aliceKeys = Object.keys(merged.players).filter((key) => merged.players[key].name === 'Alice');
            expect(aliceKeys).toEqual(['id:42']);
        }
    });

    test('the collapse keeps the counters from whichever side is missing them', () => {
        const kit = [{ hrid: '/abilities/fierce_aura', level: 200 }];
        // The id-keyed entry is freshly rekeyed and has not carried its kit
        // over yet; the resurrected name key still has it.
        const idOnly = session(1000, { 'id:42': player('Alice', { characterId: 42 }) });
        const nameHasTheKit = session(1000, {
            'name:alice': player('Alice', { abilities: kit, abilitiesAuthoritative: true, capturedAt: 900 }),
        });

        for (const merged of [mergeStoredSessions(idOnly, nameHasTheKit), mergeStoredSessions(nameHasTheKit, idOnly)]) {
            expect(Object.keys(merged.players)).toEqual(['id:42']);
            expect(merged.players['id:42'].abilitiesAuthoritative).toBe(true);
            expect(merged.players['id:42'].abilities).toEqual(kit);
            expect(merged.players['id:42'].characterId).toBe(42);
        }
    });

    test('the fold is order-independent', () => {
        const a = session(1000, { 'id:1': player('Alice', { characterId: 1 }) });
        const b = session(1000, { 'name:alice': player('Alice') });

        const ab = mergeStoredSessions(a, b);
        const ba = mergeStoredSessions(b, a);

        expect(Object.keys(ab.players)).toEqual(Object.keys(ba.players));
    });

    test('two different players who merely share a name are never collapsed', () => {
        // No id links these two rows to each other — an id-less "Bob" beside
        // an id-keyed "Bob" who really is a different Bob. Nothing here can
        // tell them apart except identity, so both must survive.
        const players = {
            'id:1': player('Bob', { characterId: 1 }),
            'id:2': player('Bob', { characterId: 2 }),
        };

        expect(dropRenamedPlayerDuplicates(players)).toEqual(players);
    });

    test('similar but not identical names are left alone', () => {
        const players = {
            'id:1': player('Bob', { characterId: 1 }),
            'name:bobby': player('Bobby'),
        };

        expect(dropRenamedPlayerDuplicates(players)).toEqual(players);
    });
});

describe('a sectioned plan follows the trial lifecycle, not the panel', () => {
    test('state and export compare only the running trial section once a live source says which', () => {
        const s = session(['Alice']);
        s.recordCapture(snap('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]), { at: NOW });
        const text = ['== Badger ==', 'Alice: Fierce Aura', '== Swarm ==', 'Alice: Sweep', 'Bob: Sweep'].join('\n');
        const plan = parsePlan(text, GAME);
        vi.spyOn(guildTrialPlan, 'parsed').mockReturnValue(plan);

        // No panel was opened, so nothing has called setLiveTrial: every section is compared
        expect(s.state(GAME).planCompare.summary.planLines).toBe(3);

        s.setLiveTrialSource(() => 'badger');
        expect(s.state(GAME).planCompare.summary.planLines).toBe(1);
        expect(s.exportSnapshot(GAME).players['1'].planVerdict.status).toBe('ok');

        s.setLiveTrialSource(() => 'swarm');
        expect(s.state(GAME).planCompare.summary.planLines).toBe(2);
        vi.restoreAllMocks();
    });

    test('a fresh trial session does not inherit the last trial section', () => {
        const s = session(['Alice']);
        s.setLiveTrial('Trial Badger');
        s.noteTrialStart(NOW + 7 * 24 * 60 * 60_000);
        expect(s._liveTrialKey()).toBeNull();
    });

    test('the running trial is remembered after the damage module forgets its encounter', () => {
        const s = session(['Alice']);
        let encounter = 'badger';
        s.setLiveTrialSource(() => encounter);
        expect(s._liveTrialKey()).toBe('badger');
        // Trial tracking switched off: the damage module resets and its encounter is gone
        encounter = null;
        expect(s._liveTrialKey()).toBe('badger');
    });

    test('the panel-set trial is forgotten on cleanup, so the next character is not compared against it', () => {
        const s = session(['Alice']);
        s.setLiveTrial('Trial Badger');
        expect(s._liveTrialKey()).toBe('badger');
        s.cleanup();
        expect(s._liveTrialKey()).toBeNull();
    });
});

describe('a sync pull of the session under a running page', () => {
    const KEY = sessionStorageKey('Cats');
    const HOUR = 60 * 60 * 1000;

    /** What a guildmate's device stored for a trial, as a pull writes it */
    function pulledSession({ startedAt, lastActivityAt, players }) {
        return {
            startedAt,
            lastActivityAt,
            guildName: 'Cats',
            captureTier: 4,
            capturedTiers: [4],
            completedAt: null,
            players: Object.fromEntries(
                players.map(([name, id, abilities]) => [
                    playerKey({ name, characterId: id }),
                    { ...snap(name, id, abilities), capturedAt: lastActivityAt, capturedTier: 4 },
                ])
            ),
            roster: [{ characterId: null, name: 'Bob' }],
            trialKey: null,
        };
    }

    const names = (players) =>
        Object.values(players || {})
            .map((player) => player.name)
            .sort();

    test('the session key is live-safe, so a pull does not latch it', () => {
        expect(isLiveSafeKey('guildHistory', KEY)).toBe(true);
        expect(isLiveSafeKey('guildHistory', 'guildTrialAbilities_default')).toBe(true);
        expect(isLiveSafeKey('guildHistory', 'guildTrialAbilities_char_42')).toBe(true);
    });

    test('a tick of the new trial before the pull is taken in keeps the guildmate’s captures', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        // A day later this tab's session is last trial's; a pull has just stored today's, with Bob in it
        const today = NOW + 24 * HOUR;
        disk.keys[KEY] = pulledSession({
            startedAt: today - 10 * 60 * 1000,
            lastActivityAt: today - 60 * 1000,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });

        s.noteTrialActivity(today);

        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
        expect(names(s.session.players)).toEqual(['Bob']);
        expect(s.session.startedAt).toBe(today - 10 * 60 * 1000);
    });

    test('a stored session naming another trial is not kept by the new trial’s tick, however recent', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;
        let encounter = 'badger';
        s.setLiveTrialSource(() => encounter);
        disk.keys[KEY] = {
            ...pulledSession({
                startedAt: today - 10 * 60 * 1000,
                lastActivityAt: today - 60 * 1000,
                players: [['Bob', 2, ['/abilities/aqua_aura']]],
            }),
            trialKey: 'dragon',
        };
        disk.hold = true;

        s.noteTrialActivity(today);
        // The new trial's encounter is known by the time the write lands
        encounter = 'cat';
        releaseQueue();

        expect(disk.keys[KEY].players).toEqual({});
        expect(s.session.players).toEqual({});
    });

    test('a stored session naming the same trial is kept', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;
        let encounter = 'badger';
        s.setLiveTrialSource(() => encounter);
        disk.keys[KEY] = {
            ...pulledSession({
                startedAt: today - 10 * 60 * 1000,
                lastActivityAt: today - 60 * 1000,
                players: [['Bob', 2, ['/abilities/aqua_aura']]],
            }),
            trialKey: 'cat',
        };
        disk.hold = true;

        s.noteTrialActivity(today);
        encounter = 'cat';
        releaseQueue();

        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
    });

    test('a capture that takes a rejected replacement’s place in the queue still discards the last trial', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const next = NOW + 10 * 60 * 1000;
        disk.hold = true;

        s.noteTrialStart(next);
        s.recordCapture(snap('Bob', 2, ['/abilities/aqua_aura'], { at: next + 1000 }), { at: next + 1000 });
        releaseQueue();

        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
        expect(names(s.session.players)).toEqual(['Bob']);
    });

    test('a trial-start signal before the pull is taken in keeps the guildmate’s captures', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;
        disk.keys[KEY] = pulledSession({
            startedAt: today - 60 * 1000,
            lastActivityAt: today - 30 * 1000,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });

        s.noteTrialStart(today);

        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
        expect(names(s.session.players)).toEqual(['Bob']);
    });

    test('a capture made before that write lands keeps the rule: a long trial’s pulled captures survive it', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        // Today's trial began more than the session window ago and is still being ticked on the other device
        const today = NOW + 24 * HOUR;
        disk.keys[KEY] = pulledSession({
            startedAt: today - 90 * 60 * 1000,
            lastActivityAt: today - 60 * 1000,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });
        disk.hold = true;

        s.noteTrialActivity(today);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura'], { at: today + 1000 }), { at: today + 1000 });
        releaseQueue();

        expect(names(disk.keys[KEY].players)).toEqual(['Alice', 'Bob']);
        expect(names(s.session.players)).toEqual(['Alice', 'Bob']);
    });

    test('a stored session of the last trial is still discarded by the new trial', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;

        s.noteTrialActivity(today);

        expect(disk.keys[KEY].players).toEqual({});
        expect(disk.keys[KEY].startedAt).toBe(today);
    });

    test('once the new trial has been written, a later trial stored elsewhere is not folded into it', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;
        s.noteTrialActivity(today);
        // Two days on, another tab stores the trial after that one; this tab, still on today's, captures
        const later = today + 24 * HOUR;
        disk.keys[KEY] = pulledSession({
            startedAt: later,
            lastActivityAt: later,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });

        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura'], { at: today + 1000 }), { at: today + 1000 });

        // The later trial stands on its own, as it did before
        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
        expect(names(s.session.players)).toEqual(['Alice']);
    });

    test('a later trial is never kept into this one, even when the new trial first wrote over nothing', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const today = NOW + 24 * HOUR;
        delete disk.keys[KEY];
        disk.hold = true;
        s.noteTrialActivity(today);
        // The next day's trial lands from elsewhere before this tab's write does
        const later = today + 24 * HOUR;
        disk.keys[KEY] = pulledSession({
            startedAt: later,
            lastActivityAt: later,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura'], { at: today + 1000 }), { at: today + 1000 });
        releaseQueue();

        expect(names(disk.keys[KEY].players)).toEqual(['Bob']);
        expect(disk.keys[KEY].startedAt).toBe(later);
        expect(names(s.session.players)).toEqual(['Alice']);
    });

    test('Recapture still throws away a pulled capture of the same trial', () => {
        const s = session(['Alice', 'Bob']);
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        disk.keys[KEY] = pulledSession({
            startedAt: NOW,
            lastActivityAt: NOW + 1000,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });

        s.recapture(NOW + 2000);

        expect(disk.keys[KEY].players).toEqual({});
        expect(s.session.players).toEqual({});
    });

    test('adoptPulled folds the pulled captures into memory without writing', async () => {
        const s = session(['Alice', 'Bob']);
        s.initialized = true;
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const pulled = pulledSession({
            startedAt: NOW - 1000,
            lastActivityAt: NOW + 500,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });
        disk.keys[KEY] = { ...pulled, players: { ...disk.keys[KEY].players, ...pulled.players } };
        const sets = disk.sets;

        const changed = await s.adoptPulled({ guildHistory: [KEY] });

        expect(changed).toBe(true);
        expect(names(s.session.players)).toEqual(['Alice', 'Bob']);
        expect(s.session.roster).toBeUndefined();
        expect(disk.sets).toBe(sets);
        // Both of the roster's two are captured now
        expect(s.session.completedAt).not.toBeNull();
    });

    test('adoptPulled ignores a pull of another key, another guild, or one overtaken by a new trial', async () => {
        const s = session(['Alice', 'Bob']);
        s.initialized = true;
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        const pulled = pulledSession({
            startedAt: NOW,
            lastActivityAt: NOW,
            players: [['Bob', 2, ['/abilities/aqua_aura']]],
        });
        disk.keys[KEY] = pulled;
        expect(await s.adoptPulled({ guildHistory: ['guildTrialAbilities_Dogs'] })).toBe(false);
        expect(await s.adoptPulled({ settings: [KEY] })).toBe(false);
        expect(names(s.session.players)).toEqual(['Alice']);

        disk.keys[KEY] = { ...pulled, guildName: 'Dogs' };
        expect(await s.adoptPulled({ guildHistory: [KEY] })).toBe(false);
        expect(names(s.session.players)).toEqual(['Alice']);

        disk.keys[KEY] = pulled;
        const reading = s.adoptPulled({ guildHistory: [KEY] });
        s.recapture(NOW + 1000);
        expect(await reading).toBe(false);
        expect(s.session.players).toEqual({});
    });

    test('adoptPulled of the session this tab wrote changes nothing and asks for no redraw', async () => {
        const s = session(['Alice', 'Bob']);
        s.initialized = true;
        s.recordCapture(snap('Alice', 1, ['/abilities/fierce_aura']), { at: NOW });
        expect(await s.adoptPulled({ guildHistory: [KEY] })).toBe(false);
        expect(names(s.session.players)).toEqual(['Alice']);
    });

    test('adoptPulled before the module is initialized reads nothing', async () => {
        const s = session(['Alice']);
        disk.keys[KEY] = pulledSession({ startedAt: NOW, lastActivityAt: NOW, players: [['Bob', 2, []]] });
        expect(await s.adoptPulled({ guildHistory: [KEY] })).toBe(false);
        expect(s.session).toBeNull();
    });
});
