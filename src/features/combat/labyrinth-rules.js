/**
 * Which game rules a labyrinth fight was fought under
 *
 * A recorded fight tests the simulator only while the game still plays by the rules it was fought under. The
 * live server took the Constellation patch with no new Toolasha version, so neither the script version nor the
 * record's shape tells a fight from before it. This module names the rules, and sorts recorded fights into the
 * ones fought under the rules now loaded, the ones fought under others, and the ones nothing can place.
 *
 * What counts as a change of rules, any one of:
 * - the patch marker in the game data (the Constellation Temple), the marker `simBuild` was introduced for;
 * - `gameVersion`. It names a release and not a build: it stayed `v1.20260927.0` through five test-server
 *   patches in December 2026. It is the only sign of a rule that lives in the server's code (a parry's heal);
 * - the numbers this fight drew on: the monster and its abilities, and the saved build's items and abilities.
 *   Patches between two `gameVersion`s are data-only and show here.
 * `versionTimestamp` moves with every build of the data, so it never separates fights by itself; an equal one
 * proves that nothing changed. New items, texts, prices and sort order change none of these.
 *
 * An error may only leave a fight as unknown. It must never count a fight from other rules as a current one.
 *
 * Pure apart from its caches: no data manager and no storage, so any bundle can read recorded fights with it.
 */

import { hasPatchGameData } from '../../utils/patch-gate.js';
import { isTestServer } from '../../utils/game-server.js';

/** When the live server (and its CN address, the same server) came back up with the Constellation patch */
export const LIVE_PATCH_AT = Date.parse('2026-12-24T02:15:00Z');

/**
 * The test server took the same rules in steps: 2026-12-04, 12-13, 12-19, 12-21 and 12-22. A fight with no stamp
 * from between the first step and the day after the last cannot be placed.
 */
export const TEST_PATCH_FIRST_AT = Date.parse('2026-12-04T00:00:00Z');
export const TEST_PATCH_DONE_AT = Date.parse('2026-12-23T00:00:00Z');

/** The live hosts; the sim sites the script also runs on are neither server */
const LIVE_HOSTNAMES = new Set([
    'www.milkywayidle.com',
    'milkywayidle.com',
    'www.milkywayidlecn.com',
    'milkywayidlecn.com',
]);

const BEFORE = 'before';
const CONSTELLATION = 'constellation';

/** Starts every digest; bump it when what a digest covers changes, or old digests would read as other rules */
const DIGEST_FORMAT = '1';

/** Fields of a data entry that no fight reads */
const NOT_A_RULE = new Set([
    'name',
    'description',
    'sortIndex',
    'experience',
    'dropTable',
    'rareDropTable',
    'levelRequirements',
    'noncombatStats',
    'noncombatEnhancementBonuses',
]);

/** Fields of a saved build the labyrinth simulator ignores, as `replayBuildKey` leaves them out */
const NOT_FOUGHT_WITH = new Set([
    'food',
    'drinks',
    'scrollBuffs',
    'tokenUpgrades',
    'communityBuffLevels',
    'guildShrineLevels',
    'taskMonsterHrids',
    'taskMonsterRemaining',
    'triggers',
]);

/**
 * The server a hostname belongs to.
 * @param {string} [hostname]
 * @returns {'live'|'test'|null} Null for a host that is not the game
 */
export function rulesServer(hostname) {
    const host = String(hostname ?? globalThis.location?.hostname ?? '').toLowerCase();
    if (isTestServer(host)) return 'test';
    return LIVE_HOSTNAMES.has(host) ? 'live' : null;
}

/**
 * The rules a moment fell under, for a record that says nothing but when it was made.
 * @param {number} at - Milliseconds since the epoch
 * @param {'live'|'test'|null} server
 * @returns {'before'|'constellation'|null} Null when the moment cannot be placed
 */
function eraAt(at, server) {
    if (!(at > 0)) return null;
    if (server === 'live') return at < LIVE_PATCH_AT ? BEFORE : CONSTELLATION;
    if (server === 'test') {
        if (at < TEST_PATCH_FIRST_AT) return BEFORE;
        return at >= TEST_PATCH_DONE_AT ? CONSTELLATION : null;
    }
    return null;
}

/**
 * The rules now loaded.
 *
 * `era` is null when the game data is missing, and when it is a tab's old copy from before a patch its server
 * already runs: what is fought then follows rules this tab cannot see.
 *
 * @param {Object|null|undefined} clientData - initClientData
 * @param {Object} [options]
 * @param {string} [options.hostname] - Overrides the page's own, for tests
 * @param {number} [options.at] - The moment asked about
 * @returns {{server: string|null, era: string|null, stale: boolean, gameVersion: string|null,
 *   dataVersion: string|null, clientData: Object|null}}
 */
export function labyrinthRulesNow(clientData, { hostname, at = Date.now() } = {}) {
    const server = rulesServer(hostname);
    const loaded = clientData?.actionDetailMap ? (hasPatchGameData(clientData) ? CONSTELLATION : BEFORE) : null;
    const stale = loaded === BEFORE && eraAt(at, server) === CONSTELLATION;
    return {
        server,
        era: stale ? null : loaded,
        stale,
        gameVersion: clientData?.gameVersion ? String(clientData.gameVersion) : null,
        dataVersion: clientData?.versionTimestamp ? String(clientData.versionTimestamp) : null,
        clientData: clientData || null,
    };
}

/** Digests worked out so far, per copy of the game data: a pool asks the same few again for every fight */
const digestCache = new WeakMap();

/** An entry with the fields no fight reads left out and its keys in order */
function ruleFields(value) {
    if (Array.isArray(value)) return value.map(ruleFields);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const key of Object.keys(value).sort()) if (!NOT_A_RULE.has(key)) out[key] = ruleFields(value[key]);
    return out;
}

/** A short digest of plain data: two independent 32-bit rolls and the length */
function digestOf(value) {
    const text = JSON.stringify(ruleFields(value)) ?? '';
    let h1 = 5381;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = (Math.imul(h1, 33) ^ c) >>> 0;
        h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    }
    return `${DIGEST_FORMAT}:${h1.toString(36)}${h2.toString(36)}${text.length.toString(36)}`;
}

/** The digest cached under one owner for one copy of the game data */
function cachedDigest(clientData, owner, build) {
    let known = digestCache.get(clientData);
    if (!known) digestCache.set(clientData, (known = { rooms: new Map(), builds: new WeakMap() }));
    const store = typeof owner === 'string' ? known.rooms : known.builds;
    if (!store.has(owner)) store.set(owner, build());
    return store.get(owner);
}

/**
 * The numbers of the monster in a room and of the abilities it uses.
 * @param {Object|null} clientData
 * @param {string} monsterHrid
 * @returns {string|null} Null for a room without a monster, or one the data does not know
 */
function roomDigest(clientData, monsterHrid) {
    const monster = clientData?.combatMonsterDetailMap?.[monsterHrid];
    if (!monster) return null;
    return cachedDigest(clientData, String(monsterHrid), () => {
        const abilities = Array.isArray(monster.abilities) ? monster.abilities : [];
        return digestOf([
            monster,
            // With their default triggers, which are when a monster uses them
            abilities.map((ability) => clientData.abilityDetailMap?.[ability?.abilityHrid]),
            clientData.combatTriggerDependencyDetailMap,
        ]);
    });
}

/** Every hrid a saved build names, in the parts of it the labyrinth simulator reads */
function hridsIn(value, found = new Set()) {
    if (typeof value === 'string') {
        if (value.startsWith('/')) found.add(value);
    } else if (Array.isArray(value)) {
        for (const entry of value) hridsIn(entry, found);
    } else if (value && typeof value === 'object') {
        for (const [key, entry] of Object.entries(value)) {
            if (NOT_FOUGHT_WITH.has(key)) continue;
            // A house room is a key with its level beside it, and one at level 0 is not part of the build
            if (key.startsWith('/') && entry) found.add(key);
            hridsIn(entry, found);
        }
    }
    return found;
}

/**
 * The numbers behind a saved build: what the data says of its items, abilities, house rooms, crates and talismans.
 * @param {Object|null} clientData
 * @param {Object|null|undefined} inputs - Saved replay inputs
 * @returns {string|null} Null without a build or without item data
 */
function buildDigest(clientData, inputs) {
    if (!inputs?.playerDTO || !clientData?.itemDetailMap) return null;
    return cachedDigest(clientData, inputs, () =>
        digestOf([
            clientData.enhancementLevelTotalBonusMultiplierTable,
            [...hridsIn([inputs.playerDTO, inputs.crates])]
                .sort()
                .map((hrid) => [
                    hrid,
                    clientData.itemDetailMap[hrid]?.equipmentDetail,
                    clientData.abilityDetailMap?.[hrid],
                    clientData.houseRoomDetailMap?.[hrid]?.actionBuffs,
                    clientData.houseRoomDetailMap?.[hrid]?.globalBuffs,
                    clientData.labyrinthCrateDetailMap?.[hrid],
                    clientData.talismanModifierDetailMap?.[hrid],
                ])
                .filter((row) => row.slice(1).some((entry) => entry !== undefined)),
        ])
    );
}

/**
 * The stamp for a fight that opens now. Only what was seen is written; which rules it amounts to is worked out by
 * the reader, so a later build can still tell apart what this one could not.
 *
 * @param {ReturnType<typeof labyrinthRulesNow>|null} now
 * @param {{monsterHrid?: string, replayInputs?: Object|null}} [fight]
 * @returns {Object|null} Null while no game data is loaded: the fight's time then has to place it
 */
export function rulesStamp(now, { monsterHrid = '', replayInputs = null } = {}) {
    if (!now?.clientData?.actionDetailMap) return null;
    const stamp = {
        server: now.server,
        // What the data showed, even in a tab whose data was out of date; the reader holds it against the time
        era: hasPatchGameData(now.clientData) ? CONSTELLATION : BEFORE,
        gameVersion: now.gameVersion,
        dataVersion: now.dataVersion,
    };
    const room = roomDigest(now.clientData, monsterHrid);
    const build = buildDigest(now.clientData, replayInputs);
    if (room) stamp.room = room;
    if (build) stamp.build = build;
    return stamp;
}

const text = (value) => (typeof value === 'string' && value ? value.slice(0, 64) : null);

/**
 * A stamp as it is stored: known fields only, detached from the caller's object.
 * @param {*} stamp - From {@link rulesStamp}
 * @returns {Object|null}
 */
export function copyRulesStamp(stamp) {
    if (stamp?.era !== BEFORE && stamp?.era !== CONSTELLATION) return null;
    const copy = {
        server: stamp.server === 'live' || stamp.server === 'test' ? stamp.server : null,
        era: stamp.era,
        gameVersion: text(stamp.gameVersion),
        dataVersion: text(stamp.dataVersion),
    };
    if (text(stamp.room)) copy.room = text(stamp.room);
    if (text(stamp.build)) copy.build = text(stamp.build);
    return copy;
}

/** When a record began and ended, from whichever of its clocks it carries */
function spanOf(record) {
    const at = (value) => (Number(value) > 0 ? Number(value) : 0);
    const end = at(record?.resolvedAt) || at(record?.endedAt) || at(record?.lastTickAt);
    const start =
        at(record?.battleStartedAt) ||
        at(record?.startedAt) ||
        (end ? end - Math.max(0, Number(record?.seconds) || 0) * 1000 : 0);
    return { start, end: Math.max(start, end) };
}

/** The era of a record: its stamp where the time does not contradict it, else its time alone */
function eraOf(record, server) {
    const { start, end } = spanOf(record);
    const stamp = record?.rules;
    if (stamp?.era) {
        // A tab that kept its old data after the server restarted with new rules
        if (stamp.era === BEFORE && eraAt(start, stamp.server ?? server) === CONSTELLATION) return null;
        return stamp.era;
    }
    const era = eraAt(start, server);
    // Running while the server went down for the patch
    return era === eraAt(end, server) ? era : null;
}

/** Whether two digests agree, differ, or cannot be compared */
function digestsDiffer(was, is) {
    if (!was || !is || was.split(':')[0] !== is.split(':')[0]) return null;
    return was !== is;
}

/**
 * Whether a recorded fight was fought under the rules now loaded.
 *
 * @param {Object} record - A recorded attempt, or a logged room
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @param {Object|null} [inputs] - The saved build, when the record only references it
 * @returns {'current'|'older'|'unknown'} `older` is any other set of rules, which in practice is an earlier one
 */
export function rulesOf(record, now, inputs = record?.replayInputs) {
    const era = eraOf(record, now?.server ?? null);
    if (!era || !now?.era) return 'unknown';
    if (era !== now.era) return 'older';

    const stamp = record.rules;
    if (!stamp?.era) {
        // No numbers to compare, so the loaded data must be no newer than the fight
        const builtAt = Date.parse(now.dataVersion ?? '');
        return builtAt <= spanOf(record).start ? 'current' : 'unknown';
    }
    if (stamp.gameVersion !== now.gameVersion) return stamp.gameVersion && now.gameVersion ? 'older' : 'unknown';
    if (stamp.dataVersion && stamp.dataVersion === now.dataVersion) return 'current';

    const room = digestsDiffer(stamp.room, roomDigest(now.clientData, record.monsterHrid));
    // Null for a fight stamped without its build, too: whether its gear changed cannot be told
    const build = digestsDiffer(stamp.build, buildDigest(now.clientData, inputs));
    if (room || build) return 'older';
    return room === false && build === false ? 'current' : 'unknown';
}

/**
 * A reader of {@link rulesOf} for one pool. Fights of one build share a single copy of it, so the copies are
 * found first; a pool read straight from storage holds the build on one fight and its id on the others.
 *
 * @param {Array<Object>} attempts - The whole pool
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {function(Object): ('current'|'older'|'unknown')}
 */
export function poolRulesReader(attempts, now) {
    const builds = new Map();
    for (const attempt of attempts || []) {
        if (attempt?.replayBuildId && attempt.replayInputs) builds.set(attempt.replayBuildId, attempt.replayInputs);
    }
    return (attempt) => rulesOf(attempt, now, attempt?.replayInputs || builds.get(attempt?.replayBuildId) || null);
}

/**
 * Sort a pool by the rules its fights were fought under.
 * @param {Array<Object>} attempts
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {{current: Array<Object>, older: Array<Object>, unknown: Array<Object>}}
 */
export function splitByRules(attempts, now) {
    const read = poolRulesReader(attempts, now);
    const out = { current: [], older: [], unknown: [] };
    for (const attempt of attempts || []) out[read(attempt)].push(attempt);
    return out;
}

/**
 * Every number a player can bring to a combat room, or to a skilling one.
 *
 * A running count spans builds and keeps none of them, so it cannot be held to the gear it was made with the way a
 * single fight is. It is held to all gear instead: new equipment starts the count again, a change to prices, texts
 * or recipes does not.
 *
 * @param {Object|null} clientData
 * @param {boolean} combat - Combat numbers, else skilling ones
 * @returns {string}
 */
function gearDigest(clientData, combat) {
    return cachedDigest(clientData, combat ? 'gear:combat' : 'gear:skilling', () => {
        const values = (map, read) =>
            Object.keys(map || {})
                .sort()
                .map((hrid) => [hrid, ...read(map[hrid] || {})])
                .filter((row) => row.slice(1).some((value) => value && Object.keys(value).length > 0));
        return digestOf([
            clientData.enhancementLevelTotalBonusMultiplierTable,
            values(clientData.itemDetailMap, ({ equipmentDetail: gear }) =>
                combat
                    ? [gear?.combatStats, gear?.combatEnhancementBonuses]
                    : [gear?.noncombatStats, gear?.noncombatEnhancementBonuses]
            ),
            values(clientData.houseRoomDetailMap, (room) => [room.actionBuffs, room.globalBuffs]),
            values(clientData.talismanModifierDetailMap, (line) => [line.keys, line.gradeValues]),
            clientData.labyrinthCrateDetailMap,
            combat ? clientData.abilityDetailMap : null,
        ]);
    });
}

/**
 * What a running count needs to know of the rules it is counted under.
 *
 * `sighting` is the exact data in use, for telling whether anything changed between two looks at a floor.
 * `keyFor` is the rules one room is under, and is what counts are filed under.
 *
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {{sighting: string, keyFor: function(string): string}|null} Null when the rules cannot be told
 */
export function countingRules(now) {
    if (!now?.era) return null;
    const base = `${now.era}|${now.gameVersion ?? ''}`;
    return {
        sighting: `${base}|${now.dataVersion ?? ''}`,
        keyFor: (subjectHrid) => {
            const room = roomDigest(now.clientData, subjectHrid);
            return `${base}|${room ?? ''}|${gearDigest(now.clientData, !String(subjectHrid).startsWith('/skills/'))}`;
        },
    };
}

/**
 * Whether a count last touched at this moment holds nothing from after the patch.
 * @param {number} at - Milliseconds since the epoch; 0 for a count from before counts were given a clock, which
 *   every build that has run on the patched live server gives them
 * @param {'live'|'test'|null} server
 * @returns {boolean}
 */
export function countedBeforePatch(at, server) {
    if (!(Number(at) > 0)) return server === 'live';
    return eraAt(Number(at), server) === BEFORE;
}

const fights = (count) => `${count} fight${count === 1 ? '' : 's'}`;

/**
 * The sentence for the fights a reading left out.
 * @param {{older?: number, unknown?: number}} counts
 * @param {{stale?: boolean}|null} [now] - The rules now loaded, to say when they are out of date
 * @returns {string} Empty when nothing was left out
 */
export function leftOutText({ older = 0, unknown = 0 } = {}, now = null) {
    const parts = [];
    if (older > 0) parts.push(`${fights(older)} from before the patch not counted`);
    if (unknown > 0) {
        parts.push(
            now?.stale
                ? `${fights(unknown)} not counted: this tab still has the game data from before the patch, reload it`
                : `${fights(unknown)} not counted, as the game rules at the time are not known`
        );
    }
    return parts.join(' · ');
}
