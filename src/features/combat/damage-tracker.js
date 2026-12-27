/**
 * Damage tracker
 *
 * Per-player, per-ability damage, derived from a payload that attributes nothing.
 *
 * `combat-dps.js` already answers "how much damage is this party doing" by
 * diffing total health. That is enough for a tile and not enough for anything
 * else: it cannot say who is doing it, with what, how often they miss, or how
 * often they crit. Those are the questions a DPS panel exists to answer, and
 * none of them survives summing a side.
 *
 * ## How attribution works
 *
 * There is no attribution field. The caster is worked out from a ladder —
 * attack counters, then presence, then whose mana fell, falling back to an
 * equal split only when a crowd is too large to separate — and a hit is a
 * monster's `dmgCounter` rising rather than its health falling —
 * the arithmetic is in `utils/damage-attribution.js` with tests, including the
 * cases that make it worth having: a bleed is not a hit, a miss is a hit for
 * nothing, and a monster seen for the first time has not been hit at all.
 *
 * ## Why it is separate from combat-dps
 *
 * They measure different things and would disagree. `combat-dps` counts every
 * point of health a side lost, including bleeds nobody cast and damage while the
 * counters were not yet known; this counts only attributable hits. The tile's
 * total is the honest one for "output"; this one is honest for "who and what".
 * Merging them would force one of those to be wrong.
 *
 * The model is DPs', from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The code is
 * Toolasha's own.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { sharedClassEvidenceFor } from '../../core/profile-manager.js';
import {
    newAttributionState,
    noteActions,
    attributeTick,
    foldEvents,
    foldEnemies,
    UNKNOWN_ENEMY,
    foldTeam,
    clearBattle,
    seedBattle,
} from '../../utils/damage-attribution.js';
import combatStatsDataCollector from '../combat-stats/combat-stats-data-collector.js';
import { pushManaSample } from './combat-estimates.js';
import { recoverMonsterNames } from '../../utils/battle-panel-monsters.js';
import { inferClass, newCastLog, noteCast } from '../../utils/class-inference.js';
import { ownWeaponHrid } from '../../utils/class-weapon.js';
import { abilityActionLabel } from '../../utils/damage-board.js';
import { isLabyrinthFightActive } from './labyrinth-activity.js';
import { newLabyrinthSessionState, noteLabyrinthUpdate, labyrinthSessionKey } from '../../utils/labyrinth-session.js';
import {
    foldHealingTick,
    healingUnitStats,
    newHealingState,
    resetHealingBaselines,
    seedHealingState,
} from '../../utils/healing-done.js';
import {
    newReflectState,
    noteReflectBuffs,
    noteReflectCasts,
    noteReflectEvents,
    reflectingFor,
    reflectSummary,
} from '../../utils/reflect-state.js';
import { advanceFightClock, monstersDown, newFightClock, noteFightStart } from '../../utils/fight-clock.js';
import { newTimeSplit, noteInterval, settleStall } from '../../utils/time-split.js';
import {
    createLiveSessionPersister,
    isRestorable,
    liveSessionKey,
    liveSessionRestoreEnabled,
    loadLiveSession,
    mergeCounts,
} from '../../utils/live-session-persist.js';

/** Where the live session is saved, and what its payload is called */
const LIVE_STORE = 'combatStats';
const LIVE_KIND = 'damage';

/** The counters this tick is measured against */
let state = newAttributionState();

/**
 * Who has Spike Shell or Retribution up — see `utils/reflect-state.js`. Without
 * it a reflect is a hit filed under whatever the tank was preparing.
 */
let reflect = newReflectState();

/** Player index → damage, hits, crits, misses, and the same by ability */
let tally = {};

/** Player index → display name, from `new_battle` */
let names = {};

/**
 * Player index → what they have been seen preparing this run, for the class
 * guess. The same evidence the trial scoreboard uses, gathered the same way:
 * a tick says what each slot is casting, and the modal style of that is the
 * role. Reset with the run, like the tally — a new party is new evidence.
 */
let castLogs = {};

/**
 * Player index → the kit and sheet stated for the slot — by `new_battle`, and
 * by `battle_unit_fetched` when someone's Battle Info is opened mid-run: the
 * equipped abilities and the combat stats (weapon style, element, threat, and
 * the weapon passives the class inference reads the wielded weapon off).
 * What answers before anyone has cast — an auto-attacker never will, and
 * their weapon still says what they are. Reset with the run.
 */
let sheets = {};

/** Who is fighting and since when; a change is a new run — see `sessionKeyFor` */
let sessionKey = null;

/**
 * Whether the current fight is inside an active labyrinth run, and the key
 * held constant for the whole of it — see `utils/labyrinth-session.js`. A
 * room's own `combatStartTime` would otherwise reset this tally at every
 * door, since each room is genuinely a different `sessionKeyFor` reading.
 */
let labyrinthSession = newLabyrinthSessionState();

/** Monster name → damage, hits, crits, misses and kills */
let enemyTally = {};

/**
 * Player index → `{total, byEnemy}`: the kills whose killing tick that player
 * owned outright. A shared tick, or one nobody could be credited with, is
 * counted in `unownedKills` instead — whole kills, never fractions of one.
 */
let kills = {};

/** Kills whose killing tick had no single owner; with the player kills they add up to the enemy kills */
let unownedKills = 0;

/**
 * Everything the monsters lost this run, credited or not — `foldTeam`'s tally.
 * The player rows sum only what a player was credited with, so this is what a
 * team headline has to be, with the uncredited share named beside it.
 */
let team = {};

/** Healing credited to whoever did it — see `utils/healing-done.js` */
let healState = newHealingState();

/**
 * The `startedAt` this run began with. Kept through a restore, where
 * `startedAt` itself is moved so wall-clock logging skips the time the page was
 * shut — so this, not `startedAt`, is what says "the same run".
 */
let sessionOrigin = 0;

/** `{savedAt, at}` once this run was carried over a page refresh; null otherwise */
let restoredFrom = null;

/** A saved session read back at startup, waiting for the first `new_battle` to prove it is this run */
let pendingRestore = null;

/** Bumped whenever a read in flight stops being wanted: a restart, a manual reset */
let restoreGeneration = 0;

/** `new_battle`s since `initialize`; only the first may adopt a saved session */
let battlesSinceInit = 0;

/** True while the saved session is being read: until it is decided, the copy on disk is the better one */
let restoreLoading = false;

/**
 * This fight only, cleared when the next one starts.
 *
 * The session tally answers "how has this run gone"; a portrait wants "how is
 * this fight going", and they diverge exactly when it matters — the fight you
 * are looking at is the one you can still do something about.
 *
 * Enemies are keyed by **slot** here rather than by name, unlike the session
 * tally. Two Veyes in one wave are two different fights against the same
 * monster, and a rate that averaged them would be on both tiles and true of
 * neither. A slot is stable for the length of a battle, which is exactly how
 * long this lives.
 */
let battle = { players: {}, enemies: {}, seconds: 0 };

/**
 * Monster index → `{name, enrageAt}`, from `new_battle`.
 *
 * Rebuilt every battle, because an index is a slot in this fight rather than an
 * identity — slot 0 is a rat now and a wolf in ninety seconds, and a stale map
 * credits one monster's damage to the other. `enrageAt` is when the monster
 * enrages (ms since epoch), from its sheet's `enrageTimerDuration` anchored at
 * `spawnTime`; null when the sheet carries neither.
 */
let monsters = {};

/**
 * Monster slot → its latest reported health, for time-to-kill.
 *
 * Seeded from `new_battle` — the one message that states every monster's
 * health at once — and then kept current from each tick's `mMap`, which is a
 * delta and only mentions the monsters the server touched. A slot never
 * reported is null, and stays null rather than being guessed at full.
 */
let battleHP = {};

/**
 * Whether `battleHP` was just seeded by a `new_battle` that the next tick's
 * battle-id change is about to announce. Without this flag the first tick of
 * every battle would wipe the seed it just received; without the *wipe*, a
 * reload that never saw `new_battle` would show last battle's health bars on
 * this battle's monsters.
 */
let battleSeeded = false;

/**
 * Player index → recent `{at, mana}` readings, for the mana runway.
 *
 * Kept across battles on purpose: a drain is only visible over a stretch
 * longer than one fight. Reset with the session, like the tally.
 */
let manaSeries = {};

/** Monster name → its full health bar, which is what a kill is worth */
let monsterHealth = {};

/** Whether this session has seen a battle begin; see the taken tracker for why */
let announced = false;

let startedAt = 0;
/** What part of the time between ticks was fighting — see `utils/fight-clock.js` */
let clock = newFightClock();
let seconds = 0;
/** Where the rest of the session's time went — see `utils/time-split.js` */
let timeSplit = newTimeSplit();
let battleId = null;

/**
 * Whether damage credited while no ability was preparing is dropped.
 *
 * On by default, as MCS has it: a hit that lands while the player is idle is
 * usually a lingering effect rather than an attack, and counting it inflates
 * whatever happens to be next in the rotation.
 */
let filterNonDamaging = true;

/** Below this the averages are one fight's luck rather than a measurement */
const MIN_SECONDS = 5;

/**
 * The same idea for a single fight, but far shorter.
 *
 * A fight lasts seconds, so waiting five of them to give a rate would mean most
 * fights never got one. One second is enough to divide by without the first hit
 * reading as an enormous rate.
 */
const MIN_BATTLE_SECONDS = 1;

/** @returns {boolean} */
/** How far back the hit tape reaches, and the most hits it keeps however busy the fight */
export const HIT_TAPE_MS = 60_000;
const HIT_TAPE_MAX = 600;

/**
 * The last minute of hits credited to one player alone, oldest first, for the Per-player panel's hit tape:
 * `{at, playerIndex, name, amount, kind}` where kind is hit, crit, miss, dot or reflect. In memory only and
 * cleared with the run; never saved with the session.
 */
let hitTape = [];

/**
 * Keep this tick's single-owner hits for the tape. Kills and heals are not hits, and a tick split between
 * players (or credited to nobody) says nothing about whose bar it was.
 * @param {Array<Object>} events - From `attributeTick`
 * @param {number} now - Clock
 */
function noteHitTape(events, now) {
    for (const event of events) {
        if (event.isKill || event.isHeal || event.isUnattributed) continue;
        if (event.playerIndex === null || event.playerIndex === undefined) continue;
        if ((event.weight ?? 1) < 1) continue;
        const kind = event.isMiss
            ? 'miss'
            : event.isDot
              ? 'dot'
              : event.isReflect
                ? 'reflect'
                : event.isCrit
                  ? 'crit'
                  : 'hit';
        hitTape.push({
            at: now,
            playerIndex: event.playerIndex,
            name: names[event.playerIndex] || null,
            amount: Number(event.amount) || 0,
            kind,
        });
    }
    let drop = 0;
    while (drop < hitTape.length && hitTape[drop].at <= now - HIT_TAPE_MS) drop++;
    if (hitTape.length - drop > HIT_TAPE_MAX) drop = hitTape.length - HIT_TAPE_MAX;
    if (drop) hitTape = hitTape.slice(drop);
}

/**
 * This character's hits over the last minute, oldest first.
 *
 * Matched by name, as the portraits are: a slot is a seat in one fight. With no name to match (a reload
 * before any battle named the party) a run with a single player is taken to be this character's.
 *
 * @param {number} [now] - Clock
 * @returns {Array<{at: number, amount: number, kind: string}>}
 */
export function recentHits(now = Date.now()) {
    const recent = hitTape.filter((hit) => hit.at > now - HIT_TAPE_MS && hit.at <= now);
    const self = dataManager.getCurrentCharacterName?.() || null;
    if (self && recent.some((hit) => hit.name === self)) return recent.filter((hit) => hit.name === self);
    const slots = new Set(recent.map((hit) => hit.playerIndex));
    if (slots.size === 1 && recent.every((hit) => !hit.name)) return recent;
    return [];
}

export function isFilteringNonDamaging() {
    return filterNonDamaging;
}

/**
 * @param {boolean} value - Whether to drop damage credited while idle
 */
export function setFilterNonDamaging(value) {
    filterNonDamaging = Boolean(value);
}

/**
 * Forget the run and measure again from here — the panel's Reset.
 *
 * Ended on purpose, so the saved copy goes too: a refresh straight after must
 * not bring back the run that was just thrown away.
 */
export function resetDamageTracker() {
    beginRun();
    pendingRestore = null;
    restoreGeneration += 1;
    restoreLoading = false;
    persister.discard();
}

/** Start an empty run in memory, leaving any saved session alone */
function beginRun() {
    state = newAttributionState();
    hitTape = [];
    reflect = newReflectState();
    sessionKey = null;
    tally = {};
    castLogs = {};
    sheets = {};
    enemyTally = {};
    kills = {};
    unownedKills = 0;
    team = {};
    healState = newHealingState();
    battle = { players: {}, enemies: {}, seconds: 0 };
    battleHP = {};
    manaSeries = {};
    seconds = 0;
    clock = newFightClock();
    timeSplit = newTimeSplit();
    startedAt = Date.now();
    sessionOrigin = startedAt;
    restoredFrom = null;
}

/**
 * Each player's recent mana readings, for the runway estimate.
 *
 * @returns {Object} Player index → array of `{at, mana}`, oldest first
 */
export function manaSamples() {
    return manaSeries;
}

/**
 * Which source said each slot's reflect was up, and how much reflect damage each
 * source produced — the buff-map reading has never been checked against a live
 * personal payload, so this is how it gets checked.
 *
 * @returns {{sources: Object, buffMapSlots: string[], casts: Object, damage: {buffMap: number, castWindow: number}}}
 */
export function reflectDiagnostics() {
    return reflectSummary(reflect);
}

/**
 * What has happened in the fight on screen right now.
 *
 * Enemies cover every slot the battle has named or reported — not only the
 * ones already hit — so a tile can carry a health figure before the party has
 * touched its monster. `hp`, `maxHP` and `enrageAt` are null when the payload
 * never stated them.
 *
 * @returns {{seconds: number, players: Object, enemies: Object}} Keyed by slot;
 *   players are `{name, damage, dps}`, enemies add `hp`, `maxHP` and
 *   `enrageAt`. `dps` is null until there is enough of a fight to divide by —
 *   a different thing from zero, and it must not be drawn as one.
 */
export function battleBreakdown() {
    const measurable = battle.seconds >= MIN_BATTLE_SECONDS;
    const rate = (damage) => (measurable ? damage / battle.seconds : null);

    const players = {};
    for (const [index, damage] of Object.entries(battle.players)) {
        players[index] = { name: names[index] || null, damage, dps: rate(damage) };
    }

    const enemies = {};
    const slots = new Set([...Object.keys(battle.enemies), ...Object.keys(battleHP), ...Object.keys(monsters)]);
    for (const index of slots) {
        const damage = battle.enemies[index] || 0;
        const name = monsters[index]?.name || null;
        enemies[index] = {
            name,
            damage,
            dps: rate(damage),
            hp: battleHP[index] ?? null,
            maxHP: name ? (monsterHealth[name] ?? null) : null,
            enrageAt: monsters[index]?.enrageAt ?? null,
        };
    }

    return { seconds: battle.seconds, players, enemies };
}

/**
 * What each player has done this run.
 *
 * @returns {{seconds: number, players: Array<Object>}} Players biggest first,
 *   each with `damage`, `dotDamage`, `dps`, `hits`, `crits`, `misses`, `accuracy`, `critRate`
 *   and an `abilities` list. `dps` is null until there is enough of a run to
 *   divide by.
 */
/**
 * Record what each slot was preparing on one tick, as evidence for its class.
 * Auto-attacks and idling are not casts and `noteCast` drops them itself.
 * @param {Object} players - `pMap` from a tick, or `players` from `new_battle`
 */
function noteCasts(players) {
    for (const [index, player] of Object.entries(players || {})) {
        const ability = player?.preparingAbilityHrid || player?.abilityHrid;
        if (!ability) continue;
        noteCast((castLogs[index] ||= newCastLog()), ability);
    }
}

/**
 * A representative "everyone has this" threat reading for the current party.
 *
 * The median of every captured slot's sheet-stated threat — the middle of the
 * pack rather than the mean, so one true tank pulling the average up cannot
 * raise the bar against themselves. Mirrors the guild trial scoreboard's own
 * baseline (`guild-trial-abilities.js`'s `_partyThreatBaseline`) for the same
 * reason: every unit's sheet carries a nonzero threat the moment it enters
 * combat, so without a baseline to compare against, `inferClass`'s threat
 * rule degrades to "nonzero" and tags an ordinary auto-attacker or buffer as
 * Tank before it ever reads their weapon style. Null under two readings — a
 * baseline of one is not a baseline, and `inferClass` falls back to its own
 * "nonzero" reading in that case.
 *
 * @returns {number|null}
 */
function partyThreatBaseline() {
    const threats = Object.values(sheets)
        .map((entry) => Number(entry?.stats?.threat))
        .filter((value) => Number.isFinite(value) && value > 0)
        .sort((a, b) => a - b);
    if (threats.length < 2) return null;
    const mid = Math.floor(threats.length / 2);
    return threats.length % 2 === 0 ? (threats[mid - 1] + threats[mid]) / 2 : threats[mid];
}

/**
 * The role each slot appears to be playing, from its casts this run — or,
 * failing that, from a shared profile.
 *
 * A slot with no live sheet and no live cast has nothing this run has shown
 * about it, which used to mean no verdict at all: an auto-attacker who never
 * fetched a Battle Info and never cast an identifying ability stayed blank
 * for the whole fight. `profile-manager.js`'s shared-profile cache
 * (`sharedClassEvidenceFor`, filled from `profile_shared` in `websocket.js`)
 * is consulted only for such a slot — anything actually seen live, sheet or
 * cast, still wins outright, because it is evidence from *this* run and the
 * cache may be old.
 *
 * @param {Object} [abilityDetailMap] - Game data; read from the client data by default
 * @param {Object} [itemDetailMap] - Game data, for the weapon-passive rule; read from the client by default
 * @returns {Object} Player index → verdict from `inferClass`, absent where nothing supports one
 */
export function runClasses(
    abilityDetailMap = dataManager.getInitClientData?.()?.abilityDetailMap || {},
    itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap || {}
) {
    const out = {};
    // The one slot whose weapon need not be guessed: this character's own
    const ownName = dataManager.getCurrentCharacterName?.() || null;
    const ownWeapon = ownName ? ownWeaponHrid() : null;
    const partyThreat = partyThreatBaseline();

    const indices = new Set([...Object.keys(sheets), ...Object.keys(castLogs)]);
    // A slot with neither is only worth a second look when a shared profile
    // has something to say about it — most slots never get one
    for (const [index, name] of Object.entries(names)) {
        if (!name || indices.has(index)) continue;
        if (sharedClassEvidenceFor(name)) indices.add(index);
    }

    for (const index of indices) {
        const hasLiveEvidence = Boolean(sheets[index] || castLogs[index]);
        const shared = hasLiveEvidence ? null : sharedClassEvidenceFor(names[index]);
        const sharedStats = shared?.weaponHrid
            ? itemDetailMap?.[shared.weaponHrid]?.equipmentDetail?.combatStats
            : null;

        const verdict = inferClass(
            {
                casts: castLogs[index] || null,
                kit: sheets[index]?.kit || shared?.kit || null,
                stats: sheets[index]?.stats || sharedStats || null,
                weaponHrid: ownWeapon && names[index] === ownName ? ownWeapon : null,
                partyThreat,
            },
            abilityDetailMap,
            itemDetailMap
        );
        if (verdict) out[index] = verdict;
    }
    return out;
}

/**
 * Keep what `new_battle` states about each slot's build.
 * @param {Object} players - The `players` map from `new_battle`
 */
function noteSheets(players) {
    for (const [index, player] of Object.entries(players || {})) {
        const abilities = player?.combatAbilities;
        const kit = Array.isArray(abilities)
            ? abilities.filter((entry) => entry?.abilityHrid).map((entry) => ({ hrid: entry.abilityHrid }))
            : null;
        const stats = player?.combatDetails?.combatStats || null;
        const magicMaxDamage = Number(player?.combatDetails?.magicMaxDamage) || null;
        if (kit?.length || stats) sheets[index] = { kit, stats, magicMaxDamage };
    }
    healUnits = null;
}

/** Player index → `healingUnitStats`, rebuilt lazily after sheets or names change */
let healUnits = null;

/**
 * Each slot's life-steal, Bloom and heal-amplify figures, for crediting healing.
 *
 * Off the stated sheets. This character's own slot, when no sheet states bloom,
 * takes its equipped weapon's `bloom` from `itemDetailMap`: enough to know the
 * proc is there, not to bound its size or amplify, so both caps go unbounded.
 *
 * @returns {Object} Player index → `healingUnitStats`, absent where nothing was stated
 */
function healingUnits() {
    if (healUnits) return healUnits;
    const out = {};
    for (const [index, sheet] of Object.entries(sheets)) {
        const stats = healingUnitStats(sheet?.stats, sheet?.magicMaxDamage ?? null);
        if (stats) out[index] = stats;
    }
    const ownName = dataManager.getCurrentCharacterName?.() || null;
    const ownIndex = ownName ? Object.keys(names).find((index) => names[index] === ownName) : undefined;
    if (ownIndex !== undefined && !(out[ownIndex]?.bloom > 0)) {
        const weapon = ownWeaponHrid();
        const detail = weapon ? dataManager.getInitClientData?.()?.itemDetailMap?.[weapon] : null;
        const bloom = Number(detail?.equipmentDetail?.combatStats?.bloom);
        if (Number.isFinite(bloom) && bloom > 0) {
            out[ownIndex] = {
                lifeSteal: 0,
                magicMaxDamage: null,
                ...(out[ownIndex] || {}),
                healingAmplify: out[ownIndex]?.healingAmplify ?? null,
                bloom,
            };
        }
    }
    healUnits = out;
    return out;
}

export function damageBreakdown() {
    const measurable = seconds >= MIN_SECONDS;
    const classes = runClasses();

    const players = Object.entries(tally).map(([index, entry]) => {
        const swings = entry.hits + entry.misses;
        return {
            index,
            name: names[index] || `Player ${Number(index) + 1}`,
            // The class guess, from what this slot was seen casting this run
            // and the kit and weapon `new_battle` stated for it; null only
            // when nothing supports one
            classTag: classes[index] || null,
            damage: entry.damage,
            // The part of `damage` no swing counter confirmed — a bleed
            // ticking. Inside the total, named separately so a breakdown can
            // say "incl. X DoT". A detected reflect is its own ability row
            dotDamage: entry.dotDamage || 0,
            // Rounded here and nowhere earlier: a tick shared between the
            // players present carries a fractional swing, and the ledger keeps
            // the fraction so the sum stays exact
            hits: Math.round(entry.hits),
            crits: Math.round(entry.crits),
            misses: Math.round(entry.misses),
            // Null rather than zero: no swings is not a 0% hit rate, it is
            // nothing to compute one from
            accuracy: swings > 0 ? entry.hits / swings : null,
            critRate: entry.hits > 0 ? entry.crits / entry.hits : null,
            dps: measurable ? entry.damage / seconds : null,
            // Killing blows this player's tick owned outright
            kills: kills[index]?.total || 0,
            // The counter-attacks inside the ability rows, by ability and kind
            counters: entry.counters || null,
            abilities: Object.entries(entry.byAbility)
                .map(([action, stats]) => ({ action, ...stats }))
                .sort((a, b) => b.damage - a.damage),
            enemies: Object.entries(entry.byEnemy || {})
                .map(([name, stats]) => ({
                    name,
                    ...stats,
                    kills: kills[index]?.byEnemy?.[name] || 0,
                    dps: measurable ? stats.damage / seconds : null,
                    abilities: Object.entries(stats.byAbility || {})
                        .map(([action, ability]) => ({ action, ...ability }))
                        .sort((a, b) => b.damage - a.damage),
                }))
                .sort((a, b) => b.damage - a.damage),
        };
    });

    const enemies = Object.entries(enemyTally).map(([name, entry]) => {
        const swings = entry.hits + entry.misses;
        return {
            name,
            damage: entry.damage,
            dotDamage: entry.dotDamage || 0,
            hits: Math.round(entry.hits),
            crits: Math.round(entry.crits),
            misses: Math.round(entry.misses),
            kills: entry.kills,
            // What a kill is worth: the health bar it took to empty. Null when
            // the monster has never been seen alive this session, because a
            // guess here would be a claim about how hard the fight was.
            maxHP: monsterHealth[name] ?? null,
            // Health the killed ones spent on their own abilities (Insanity), which nobody destroyed
            selfPaid: entry.selfPaid || 0,
            accuracy: swings > 0 ? entry.hits / swings : null,
            critRate: entry.hits > 0 ? entry.crits / entry.hits : null,
            dps: measurable ? entry.damage / seconds : null,
            abilities: Object.entries(entry.byAbility || {})
                .map(([action, stats]) => ({ action, ...stats }))
                .sort((a, b) => b.damage - a.damage),
        };
    });

    // The team headline. `attributed` counts every credited point whatever its
    // label, and the rows drop what the non-damaging filter holds back, so the
    // gap between the two is named too: rows + unattributed + filtered = damage
    const rowDamage = players.reduce((sum, row) => sum + row.damage, 0);
    const teamDamage = team.damage || 0;
    const filtered = Math.max(0, (team.attributed || 0) - rowDamage);
    const teamRow = {
        damage: teamDamage,
        attributed: team.attributed || 0,
        unattributed: team.unattributed || 0,
        unattributedEvents: team.unattributedEvents || 0,
        // Sub-point differences are the fold's floating point, not held-back damage
        filtered: filtered < 0.5 ? 0 : filtered,
        dps: measurable ? teamDamage / seconds : null,
    };

    // Wall clock against time actually swinging. The gap between them is what
    // walking between fights costs, which is the figure DPs leads its enemy
    // card with — a rotation cannot fix it and a zone change can.
    const logging = startedAt ? (Date.now() - startedAt) / 1000 : 0;

    return {
        seconds,
        startedAt,
        // Which run this is, unchanged by a restore — see `sessionOrigin`
        sessionId: sessionOrigin,
        // True until a battle has named the run and any saved one was taken or passed over: a save made now
        // could replace the run a refresh is about to carry on
        undecided: !sessionKey || restoreLoading || Boolean(pendingRestore),
        // Set when this run was carried over a page refresh
        restored: restoredFrom ? { ...restoredFrom } : null,
        logging,
        unownedKills,
        team: teamRow,
        // Where the session's time went, up to the last combat message
        time: timeSplit.lastAt
            ? {
                  // From the first battle message, never less than the parts it holds
                  session: Math.max(seconds + timeSplit.wait / 1000, timeSplit.span / 1000),
                  wait: timeSplit.wait / 1000,
                  players: Object.entries(names)
                      .filter(([, name]) => name)
                      .map(([index, name]) => ({
                          name,
                          deadInFight: (timeSplit.players[index]?.inFight || 0) / 1000,
                          deadInWait: (timeSplit.players[index]?.inWait || 0) / 1000,
                      })),
              }
            : null,
        // Party health lost, over the fighting it was measured in
        taken: team.taken || 0,
        takenSeconds: team.takenSeconds || 0,
        // Set for a run restored from a save that did not record counters or deaths
        splitPartial: Boolean(team.splitPartial),
        // A player who only healed has no damage row, so healing is its own list
        healing: {
            total: healState.total,
            // Rises no heal, life-steal or Bloom accounts for; on nobody's row
            uncredited: healState.uncredited || 0,
            regen: healState.regen,
            revived: healState.revived,
            shared: healState.shared,
            hps: measurable ? healState.total / seconds : null,
            players: Object.entries(healState.players)
                .map(([index, row]) => ({
                    index,
                    name: names[index] || `Player ${Number(index) + 1}`,
                    classTag: classes[index] || null,
                    healing: row.healing,
                    hps: measurable ? row.healing / seconds : null,
                    abilities: Object.entries(row.byAbility)
                        .map(([action, amount]) => ({ action, healing: amount }))
                        .sort((a, b) => b.healing - a.healing),
                }))
                .sort((a, b) => b.healing - a.healing),
        },
        players: players.sort((a, b) => b.damage - a.damage),
        enemies: enemies.sort((a, b) => b.damage - a.damage),
    };
}

/**
 * A monster's readable name.
 *
 * The payload carries an hrid and sometimes a name; the hrid is the reliable
 * one, so it is what the fallback derives from.
 *
 * @param {Object} monster - From `new_battle`
 * @returns {string|null}
 */
function monsterName(monster) {
    // `name` first, because that is what the payload actually carries — a
    // recorded battle has `name` and `hrid` and neither of the two hrid
    // spellings this used to look for
    if (monster?.name) return monster.name;

    const hrid = monster?.combatMonsterHrid || monster?.monsterHrid || monster?.hrid;
    if (!hrid) return null;

    const detail = dataManager.getInitClientData?.()?.combatMonsterDetailMap?.[hrid];
    return detail?.name || String(hrid).split('/').pop().replace(/_/g, ' ');
}

/**
 * What a kill of each monster is worth, from the tick rather than the roster.
 *
 * Every monster a tick mentions carries `mHP`, its full health — on all 292
 * monster entries across two recorded runs, agreeing with `new_battle` every
 * time. Taking it here rather than only at the start of a battle means a monster
 * first met after a reload is priced like any other, without the battle panel
 * having to be read for it.
 *
 * @param {Object} mMap - The tick's monsters
 */
function noteMonsterHealth(mMap) {
    for (const [index, monster] of Object.entries(mMap || {})) {
        const name = monsters[index]?.name;
        const max = Number(monster?.mHP);

        // The largest seen, since a weakened spawn would understate the bar
        if (name && Number.isFinite(max) && max > (monsterHealth[name] || 0)) monsterHealth[name] = max;
    }
}

/**
 * @param {string} action - `auto`, `idle`, or an ability hrid
 * @returns {string} Something readable
 */
export function actionLabel(action) {
    // One naming rule for every panel that prints an action — the trial
    // scoreboard resolves through the same helper with the same map
    return abilityActionLabel(action, dataManager.getInitClientData?.()?.abilityDetailMap);
}

/**
 * Which run this is: who is in it, and when it started.
 *
 * Either half alone is not enough. The same party starting a new zone is a new
 * run, and the same zone with somebody gone is a different run measuring
 * different people — and a tally keyed by battle slot cannot survive the second
 * without handing one person's damage to whoever inherits their slot.
 *
 * @param {Object} data - `new_battle` message
 * @returns {string|null} A key, or null when the message cannot say
 */
export function sessionKeyFor(data) {
    const players = Object.values(data?.players || {});
    if (!players.length) return null;

    const roster = players.map((player) => player?.name || player?.character?.name || '?').join(',');
    return `${roster}|${data?.combatStartTime || ''}`;
}

/**
 * Borrow the party's names from the last run, so a reload does not draw the
 * party as "Player 1" through "Player 5".
 *
 * Damage arrives on `battle_updated`, which is constant, but names arrive on
 * `new_battle`, which in a dungeon is a wave apart — so after a refresh the DPS
 * table filled with real numbers against placeholder names until the next wave.
 *
 * The collector's snapshot is built from `new_battle`'s player list in order, so
 * its index is this index. It is a guess only in that the party could have
 * changed while the page was away, and the next `new_battle` overwrites it.
 */
function seedNames() {
    try {
        const players = combatStatsDataCollector.getLatestData()?.players || [];
        players.forEach((player, index) => {
            if (player?.name) names[index] = player.name;
        });
    } catch (error) {
        console.error('[DamageTracker] Borrowing names from the last run failed:', error);
    }
}

/** @returns {string|null} Where this character's live session is saved */
function liveKey() {
    return liveSessionKey('Damage', dataManager.getCurrentCharacterId?.() ?? null);
}

/**
 * The run's tallies, for saving.
 *
 * Only what a refresh cannot re-measure. Left out on purpose: the attribution
 * baselines (`state`, the reflect state, the healing baselines), which describe
 * units on screen at the moment of saving and would read the page's absence as
 * one enormous tick; the fight scope and its health map, which the next battle
 * replaces anyway; the mana runway samples, which are a recent window in time;
 * and the labyrinth flag, which only a live `labyrinth_updated` may set.
 *
 * @returns {Object|null} The payload, or null when there is no named run worth saving
 */
function serializeDamageSession() {
    const characterId = dataManager.getCurrentCharacterId?.() ?? null;
    // A saved run not yet decided on is better than this one, which may be a fraction of it
    if (!sessionKey || characterId === null || restoreLoading || pendingRestore) return null;
    if (!Object.keys(tally).length && !(team.damage > 0) && !(healState.total > 0)) return null;
    return {
        characterId,
        sessionKey,
        sessionOrigin,
        logging: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
        seconds,
        tally,
        enemyTally,
        kills,
        unownedKills,
        team,
        timeSplit: { span: timeSplit.span, wait: timeSplit.wait, players: timeSplit.players },
        castLogs,
        sheets,
        monsterHealth,
        heal: {
            players: healState.players,
            total: healState.total,
            uncredited: healState.uncredited,
            regen: healState.regen,
            revived: healState.revived,
            shared: healState.shared,
            regenAmount: healState.regenAmount,
        },
    };
}

const persister = createLiveSessionPersister({
    storeName: LIVE_STORE,
    kind: LIVE_KIND,
    label: 'DamageTracker',
    keyFor: liveKey,
    serialize: serializeDamageSession,
});

/**
 * Fold the saved session into this one, if the battle just announced is the same run.
 *
 * Called at the first `new_battle` after startup, once `sessionKey` holds that
 * battle's key: the roster in slot order plus `combatStartTime` (or the
 * labyrinth run's key), so a match means the same people in the same seats.
 * The ticks folded since the reload are the same run's too and are added to,
 * not replaced. Baselines are not restored — this battle has already seeded
 * its own.
 *
 * @param {number} [now] - Clock
 * @returns {boolean} Whether it was adopted
 */
function adoptPendingRestore(now = Date.now()) {
    const saved = pendingRestore;
    pendingRestore = null;
    if (!saved || !sessionKey || saved.sessionKey !== sessionKey) return false;
    const characterId = dataManager.getCurrentCharacterId?.() ?? null;
    if (!isRestorable(saved, { kind: LIVE_KIND, characterId, now })) return false;

    mergeCounts(tally, saved.tally);
    mergeCounts(enemyTally, saved.enemyTally);
    mergeCounts(kills, saved.kills);
    unownedKills += Number(saved.unownedKills) || 0;
    mergeCounts(team, saved.team);
    if (saved.timeSplit) {
        timeSplit.span += Number(saved.timeSplit.span) || 0;
        timeSplit.wait += Number(saved.timeSplit.wait) || 0;
        mergeCounts(timeSplit.players, saved.timeSplit.players);
    } else {
        team.splitPartial = 1;
        // All an older save can say of its time is how much of it was fighting
        timeSplit.span += (Number(saved.seconds) || 0) * 1000;
    }

    const heal = saved.heal || {};
    mergeCounts(healState.players, heal.players);
    // A save from before `uncredited` existed has none, and adds nothing to it
    for (const field of ['total', 'uncredited', 'regen', 'revived', 'shared']) {
        healState[field] += Number(heal[field]) || 0;
    }
    // Learned per slot, and the slots are the same people
    healState.regenAmount = { ...(heal.regenAmount || {}), ...healState.regenAmount };

    for (const [index, log] of Object.entries(saved.castLogs || {})) {
        const live = castLogs[index];
        castLogs[index] = live && Object.keys(live.counts || {}).length ? mergeCounts(live, log) : log;
    }
    sheets = { ...(saved.sheets || {}), ...sheets };
    healUnits = null;
    for (const [name, max] of Object.entries(saved.monsterHealth || {})) {
        if (Number.isFinite(max) && max > (monsterHealth[name] || 0)) monsterHealth[name] = max;
    }

    // Measured time only, which never included the page being shut
    seconds += Number(saved.seconds) || 0;
    // Wall clock resumes where the saved run stood, so logging skips the gap too
    startedAt -= Math.max(0, Number(saved.logging) || 0);
    if (Number.isFinite(saved.sessionOrigin)) sessionOrigin = saved.sessionOrigin;
    restoredFrom = { savedAt: saved.savedAt, at: now };
    persister.note();
    return true;
}

/**
 * Read this character's saved session back, to wait for the run to prove itself.
 * @param {number} generation - `restoreGeneration` when the read began
 * @param {string|number} characterId - Who was logged in when it began
 */
async function loadPendingRestore(generation, characterId) {
    const saved = await loadLiveSession(liveSessionKey('Damage', characterId), LIVE_STORE);
    if (generation !== restoreGeneration) return;
    restoreLoading = false;
    if (!saved) return;
    // Captured before the read: a switch while it was out makes it another character's
    if (String(dataManager.getCurrentCharacterId?.() ?? '') !== String(characterId)) return;
    pendingRestore = saved;
    // The first battle statement arrived while the read was out, and it still decides
    if (battlesSinceInit === 1) adoptPendingRestore();
    else if (battlesSinceInit > 1) pendingRestore = null;
}

/**
 * Whether a tick mentions a monster slot that has no name yet, which is the only
 * case where reading names off the battle panel can change anything.
 * @param {Object} mMap - The tick's monsters
 * @returns {boolean}
 */
function hasUnnamedSlot(mMap) {
    return Object.keys(mMap || {}).some((index) => !monsters[index]);
}

let onNewBattle = null;
let onBattleUpdated = null;
let onUnitFetched = null;
let onLabyrinthUpdated = null;

export default {
    name: 'Damage Tracker',
    initialize: () => {
        beginRun();
        seedNames();

        battlesSinceInit = 0;
        pendingRestore = null;
        restoreGeneration += 1;
        restoreLoading = false;
        persister.start();
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        if (characterId !== null && liveSessionRestoreEnabled()) {
            restoreLoading = true;
            loadPendingRestore(restoreGeneration, characterId);
        }

        onLabyrinthUpdated = (data) => {
            try {
                noteLabyrinthUpdate(labyrinthSession, data);
            } catch (error) {
                console.error('[DamageTracker] Reading a labyrinth update failed:', error);
            }
        };

        onNewBattle = (data, context) => {
            try {
                announced = true;
                const players = data?.players || {};

                // Leaving a party is a new session, and the run before it is not
                // this run. The tally is keyed by battle slot, so without this
                // the four people who left stayed in the DPS table forever — and
                // worse, your own name landed on two rows, because you were slot
                // 3 in the party and slot 0 alone. The roster and the start time
                // together are the session, which is how MCS names one too.
                //
                // Except the first statement after a reload: ticks arrived before
                // anything named the run, and the damage they carried belongs to
                // the fight still on screen. Wiping it here showed "Player 1"
                // filling in, then a reset, then the same fight from zero. An
                // unnamed run adopts the first name it is given — as long as the
                // slots seen so far all belong to this roster, which is what a
                // roster that changed while the page was away would fail.
                // Overridden while a labyrinth run is active: every room is
                // its own `combatStartTime`, so the roster-based key would
                // read each door as a new run and reset this tally at every
                // one of them
                const key = labyrinthSessionKey(labyrinthSession, sessionKeyFor(data), isLabyrinthFightActive());
                if (key && key !== sessionKey) {
                    const seenSlots = Object.keys(state.party || {});
                    const adoptable = sessionKey === null && seenSlots.every((index) => index in (players || {}));
                    if (!adoptable) {
                        beginRun();
                        names = {};
                        // Another run may be another difficulty, with other bars. Not in beginRun: the
                        // panel's Reset keeps the fight on screen, whose bars are still right
                        monsterHealth = {};
                    }
                }
                sessionKey = key || sessionKey;

                // The first battle after startup is the one that can say whether a
                // saved session is this run
                battlesSinceInit += 1;
                if (battlesSinceInit === 1 && pendingRestore) adoptPendingRestore();

                noteInterval(timeSplit, {
                    now: Date.now(),
                    fought: 0,
                    over: monstersDown(clock),
                    players,
                    roster: true,
                });
                noteFightStart(clock, data, Date.now(), context?.socket);
                seedBattle(state, data);
                noteCasts(players);
                noteSheets(players);
                noteReflectCasts(reflect, players, Date.now());
                noteReflectBuffs(reflect, players, dataManager.getInitClientData?.()?.abilityDetailMap);
                seedHealingState(healState, players);

                // Rebuilt rather than merged, for the same reason the monster map
                // below is: an index is a slot in this fight. Every battle names
                // every player, so nothing is lost by starting fresh.
                names = {};
                for (const [index, player] of Object.entries(players)) {
                    names[index] = player?.name || player?.character?.name || null;
                }

                // The fight on screen is a new one, so what was on the portraits
                // belongs to the last one
                battle = { players: {}, enemies: {}, seconds: 0 };
                battleHP = {};
                battleSeeded = true;

                // Rebuilt rather than merged: an index is a slot in this fight,
                // and last fight's slot 0 was a different monster
                monsters = {};
                for (const [index, monster] of Object.entries(data?.monsters || {})) {
                    const maxHP = Number(monster?.combatDetails?.maxHitpoints ?? monster?.maxHitpoints);
                    const hp = Number(
                        monster?.currentHitpoints ?? monster?.combatDetails?.currentHitpoints ?? monster?.cHP
                    );

                    const name = monsterName(monster);
                    if (!name) continue;

                    // The enrage clock, where the sheet states one: a duration
                    // in nanoseconds anchored at the spawn. Either half missing
                    // means no countdown rather than a guessed one.
                    const enrageMs = Number(monster?.enrageTimerDuration) / 1e6 || null;
                    const spawnMs = Date.parse(monster?.spawnTime ?? '');
                    monsters[index] = {
                        name,
                        enrageAt: enrageMs && Number.isFinite(spawnMs) ? spawnMs + enrageMs : null,
                    };

                    // Stated current health, never assumed full — a weakened
                    // spawn is a real thing and inventing the difference would
                    // overstate the time to kill
                    if (Number.isFinite(hp)) battleHP[index] = hp;

                    // The largest seen, since a weakened spawn would understate
                    // what killing one is worth
                    if (Number.isFinite(maxHP) && maxHP > (monsterHealth[name] || 0)) monsterHealth[name] = maxHP;
                }
                persister.note();
            } catch (error) {
                console.error('[DamageTracker] Reading a new battle failed:', error);
            }
        };

        onBattleUpdated = (data, context) => {
            try {
                const now = Date.now();

                // A new battle is a new set of units, so the counters belong to
                // somebody else and comparing against them invents huge hits
                if (data?.battleId !== battleId) {
                    battleId = data?.battleId;

                    // The attribution baseline is per battle too, but `new_battle`
                    // has usually just seeded it for exactly this battle, and
                    // wiping that seed here would throw away the very statement
                    // this fix exists to use — the first hit would go right back
                    // to being lost to a first-sighting skip. Only a battle
                    // nothing announced (a reload mid-run) starts from nothing,
                    // the same condition `battleHP` below is guarded on.
                    if (!battleSeeded) {
                        clearBattle(state);
                        resetHealingBaselines(healState);
                    }

                    // This-fight-only totals belong to the battle that just ended,
                    // same as every other per-battle counter reset in this branch —
                    // otherwise a reconnect that skips this battle's `new_battle`
                    // (see the `announced` reset below) keeps blending the previous
                    // fight's players/enemies/seconds into what the portraits and
                    // wave-clear estimates present as "this fight".
                    battle = { players: {}, enemies: {}, seconds: 0 };

                    // The health map is per battle too, but `new_battle` has
                    // usually just rebuilt it for exactly this battle, and
                    // wiping that seed would blank every bar until its monster
                    // was next mentioned. Only a battle nothing announced — a
                    // reload mid-run — starts from nothing.
                    // Its names go with them: recovery only fills an unnamed slot, so a kept
                    // name would file the new monsters' damage under the last fight's.
                    if (!battleSeeded) {
                        battleHP = {};
                        monsters = {};
                    }

                    // `announced` says whether *this* battle got a `new_battle`,
                    // not whether the session ever saw one. Left true across a
                    // battleId change, a reconnect that skips this wave's
                    // `new_battle` (server resumes with `battle_updated` only)
                    // would never re-run the `mMap` name-recovery fallback below,
                    // so `monsters` keeps the previous battle's names on every
                    // slot they occupied — misattributing every hit on the new
                    // battle's actual monsters. Resetting here is a no-op for a
                    // normally-announced battle: `onNewBattle` already fills
                    // `monsters` for every slot, so the fallback's `!monsters[index]`
                    // guard has nothing left to fill.
                    announced = false;
                }
                // The seed is for the first tick after it, whether or not the id moved (every labyrinth room
                // is battle 1); left standing it would spare the next unannounced battle the clearing
                battleSeeded = false;

                // A reload mid-fight never saw this battle's `new_battle`, so
                // nothing here knows what it is fighting — and an unnamed enemy
                // is dropped from the enemy tally rather than shown, which makes
                // the kill counts quietly short. The game is drawing the names.
                // Every tick until a battle is announced, not just while the map
                // is empty: `mMap` is a delta, so a wave arrives one monster at a
                // time and stopping early names the first and no other.
                // Only while a slot this tick mentions is still unnamed: the read
                // is a page-wide search plus a walk of every monster tile, and
                // the first tick after each `new_battle` resets `announced`, so
                // without this it ran on every tick of every fight only to have
                // each name it found thrown away by the guard below.
                if (!announced && hasUnnamedSlot(data?.mMap)) {
                    for (const [index, name] of Object.entries(recoverMonsterNames(data?.mMap))) {
                        if (!monsters[index]) monsters[index] = { name };
                    }
                }

                noteMonsterHealth(data?.mMap);

                // The latest health per slot, for time-to-kill. Read before
                // attribution so a killing blow shows the bar at zero rather
                // than where it was a tick ago.
                for (const [index, monster] of Object.entries(data?.mMap || {})) {
                    const hp = Number(monster?.currentHitpoints ?? monster?.cHP);
                    if (Number.isFinite(hp)) battleHP[index] = hp;
                }

                // Each player's mana reading, for the runway. The series keeps
                // its own window; nothing here decides what a drain is.
                for (const [index, player] of Object.entries(data?.pMap || {})) {
                    const mana = Number(player?.cMP);
                    if (Number.isFinite(mana)) pushManaSample((manaSeries[index] ||= []), now, mana);
                }

                // A map on this tick is what is on the unit now, so it is read
                // before the thorns it may explain
                const abilityDetailMap = dataManager.getInitClientData?.()?.abilityDetailMap;
                noteReflectBuffs(reflect, data?.pMap, abilityDetailMap);
                const healthBefore = { ...state.playersHP };
                const events = attributeTick(data, state, {
                    // A hit landing while a buff or heal is prepared is the
                    // auto-attack before it, not the buff's damage
                    abilityDetailMap,
                    // Health lost on a tick nobody can be credited with is still
                    // lost; it goes to the enemy rows here and nowhere per player
                    unattributed: true,
                    reflecting: reflectingFor(reflect, now, abilityDetailMap),
                    now,
                });
                noteReflectEvents(reflect, events);
                const nameOf = (index) => monsters[index]?.name || null;
                foldEvents(tally, events, { filterNonDamaging, nameOf });
                foldEnemies(enemyTally, events, nameOf);
                foldTeam(team, events);
                noteHitTape(events, now);

                // Part of a dead monster's health bar was its own doing. Counted when it dies,
                // since the bars are counted by the kill
                const spent = (battle.selfPaid ||= {});
                for (const [index, amount] of Object.entries(state.lastSelfPaid.monsters)) {
                    spent[index] = (spent[index] || 0) + amount;
                }
                for (const event of events) {
                    const name = event.isKill ? nameOf(event.monsterIndex) : null;
                    if (!name || !spent[event.monsterIndex]) continue;
                    enemyTally[name].selfPaid = (enemyTally[name].selfPaid || 0) + spent[event.monsterIndex];
                    delete spent[event.monsterIndex];
                }

                // Credited only to a tick's sole owner, so a kill on a shared or
                // ownerless tick stays a kill of the monster and nobody's
                for (const event of events) {
                    if (!event.isKill) continue;
                    if (event.killerIndex === null || event.killerIndex === undefined) {
                        unownedKills += 1;
                        continue;
                    }
                    const entry = (kills[event.killerIndex] ||= { total: 0, byEnemy: {} });
                    entry.total += 1;
                    const name = nameOf(event.monsterIndex) || UNKNOWN_ENEMY;
                    entry.byEnemy[name] = (entry.byEnemy[name] || 0) + 1;
                }

                // The same events again, by slot and for this fight only. Folded
                // here rather than derived from the session tally because the
                // session tally has already lost the slot — it keys enemies by
                // name, which is the right choice for a run and the wrong one
                // for two identical monsters standing side by side.
                for (const event of events) {
                    if (event.isKill || event.isMiss || event.isHeal) continue;
                    const amount = event.amount || 0;
                    if (!amount) continue;

                    if (event.playerIndex !== null && event.playerIndex !== undefined) {
                        battle.players[event.playerIndex] = (battle.players[event.playerIndex] || 0) + amount;
                    }
                    if (event.monsterIndex !== null && event.monsterIndex !== undefined) {
                        battle.enemies[event.monsterIndex] = (battle.enemies[event.monsterIndex] || 0) + amount;
                    }
                }

                // After attributing, never before: the hit on this tick was cast
                // by what was prepared before it, and by the time the payload
                // arrives the player has started the next thing. Reading this
                // only once at `new_battle` froze the label at whatever was
                // being prepared when the fight began, which credited the whole
                // fight to one ability — and to the wrong one.
                // Before the actions move on: a heal that landed now was cast by
                // what was being prepared going into this tick
                foldHealingTick(healState, data?.pMap, state.actions, abilityDetailMap, {
                    events,
                    selfPaid: state.lastSelfPaid.players,
                    units: healingUnits(),
                });

                noteActions(state, data?.pMap);
                noteCasts(data?.pMap);
                noteReflectCasts(reflect, data?.pMap, now);

                // From the battle's start to its last kill; the respawn between is no fight
                const over = monstersDown(clock);
                const timing = advanceFightClock(clock, data, now, context?.socket);
                const { ms: counted, battleMs = counted, tickMs = counted, stallGap } = timing;
                if (stallGap) settleStall(timeSplit, tickMs);
                // A player's dead time is this tick's alone, never a whole backlog settled on one tick
                noteInterval(timeSplit, { now, fought: tickMs, over, players: data?.pMap });
                const fought = counted / 1000;
                seconds += fought;
                // Health the party lost, less what a player spent on their own ability
                for (const [index, player] of Object.entries(data?.pMap || {})) {
                    const lost = healthBefore[index] - (state.lastSelfPaid.players[index] || 0) - Number(player?.cHP);
                    if (lost > 0) team.taken = (team.taken || 0) + lost;
                }
                team.takenSeconds = (team.takenSeconds || 0) + fought;
                battle.seconds = Math.max(0, battle.seconds + battleMs / 1000);
                persister.note();
            } catch (error) {
                console.error('[DamageTracker] Reading a combat tick failed:', error);
            }
        };

        onUnitFetched = (message) => {
            try {
                // A guild trial's unit sheet rides the same message flagged
                // `isGuildBattle`; the game keeps it apart from the party's own.
                // A spectated player can share a name with a party slot.
                if (message?.isGuildBattle) return;
                // Clicking a unit's Battle Info fetches its full sheet — the
                // one message that states another player's weapon (as the
                // passive and style on `combatStats`) mid-run, where
                // `new_battle` may have carried nothing for them. Matched by
                // name onto the current slots; a monster's sheet has no
                // `character` and matches nobody.
                const unit = message?.unit;
                const name = unit?.character?.name;
                const stats = unit?.combatDetails?.combatStats;
                if (!name || !stats || typeof stats !== 'object') return;

                const abilities = unit.combatAbilities;
                const kit = Array.isArray(abilities)
                    ? abilities.filter((entry) => entry?.abilityHrid).map((entry) => ({ hrid: entry.abilityHrid }))
                    : null;
                const magicMaxDamage = Number(unit.combatDetails.magicMaxDamage) || null;
                for (const [index, slotName] of Object.entries(names)) {
                    if (slotName !== name) continue;
                    sheets[index] = { kit: kit ?? sheets[index]?.kit ?? null, stats, magicMaxDamage };
                }
                healUnits = null;
            } catch (error) {
                console.error('[DamageTracker] Reading a fetched unit sheet failed:', error);
            }
        };

        webSocketHook.on('new_battle', onNewBattle);
        webSocketHook.on('battle_updated', onBattleUpdated);
        webSocketHook.on('battle_unit_fetched', onUnitFetched);
        webSocketHook.on('labyrinth_updated', onLabyrinthUpdated);
    },
    cleanup: () => {
        // Written before anything is cleared: on a character switch this runs
        // while the departing character is still the current one
        persister.stop();
        pendingRestore = null;
        restoreGeneration += 1;
        restoreLoading = false;
        if (onNewBattle) webSocketHook.off('new_battle', onNewBattle);
        if (onBattleUpdated) webSocketHook.off('battle_updated', onBattleUpdated);
        if (onUnitFetched) webSocketHook.off('battle_unit_fetched', onUnitFetched);
        if (onLabyrinthUpdated) webSocketHook.off('labyrinth_updated', onLabyrinthUpdated);
        onNewBattle = null;
        onBattleUpdated = null;
        onUnitFetched = null;
        onLabyrinthUpdated = null;
        labyrinthSession = newLabyrinthSessionState();
        names = {};
        monsters = {};
        monsterHealth = {};
        battleSeeded = false;
        announced = false;
        beginRun();
    },
};
