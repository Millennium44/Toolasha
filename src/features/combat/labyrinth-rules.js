/**
 * Which game rules a labyrinth fight was fought under
 *
 * A recorded fight tests the simulator only while the game still plays by the rules it was fought under. The
 * live server took the Constellation patch with no new Toolasha version, so neither the script version nor the
 * record's shape tells a fight from before it. This module names the rules, and sorts recorded fights into the
 * ones fought under the rules now loaded, the ones fought under others, and the ones nothing can place.
 *
 * What counts as a change of rules, any one of:
 * - a patch in `RULE_CHANGES`, seen in the game data and dated for the fights that carry no stamp. No matching
 *   numbers bring a fight back across one;
 * - the numbers this fight drew on: the monster and its abilities, and the saved build's items and abilities;
 * - `gameVersion`, where those numbers cannot all be compared. It names a release and not a build: it stayed
 *   `v1.20260927.0` through five test-server patches in December 2026, and moves for releases that change nothing
 *   a fight reads. With every number the same it is taken for one of those.
 * `versionTimestamp` moves with every build of the data, so it never separates fights by itself; an equal one
 * proves that nothing changed. New items, texts, prices and sort order change none of these.
 *
 * An error may only leave a fight as unknown. It must never count a fight from other rules as a current one.
 *
 * Pure apart from its caches: no data manager and no storage, so any bundle can read recorded fights with it.
 */

import { hasPatchGameData } from '../../utils/patch-gate.js';
import { isTestServer } from '../../utils/game-server.js';
import { getItemDetailResolved } from '../../utils/talisman-belt-aliases.js';

/** The live hosts; the sim sites the script also runs on are neither server */
const LIVE_HOSTNAMES = new Set([
    'www.milkywayidle.com',
    'milkywayidle.com',
    'www.milkywayidlecn.com',
    'milkywayidlecn.com',
]);

/** The rules before the first of `RULE_CHANGES` */
const BEFORE = 'before';

/**
 * The patches known to have changed how a labyrinth fight goes, oldest first. Add one here when a patch does that in
 * the server's code, where no number in the game data shows it.
 *
 * `inData` tells from the game data that the patch is in. `live` and `test` are when each server took it: the last
 * moment surely before it, and the first surely after.
 *
 * Constellation: the live server (and its CN address, the same server) came back up with it at 02:15 UTC. The test
 * server took it in steps, 2026-12-04, 12-13, 12-19, 12-21 and 12-22, so a fight there with no stamp cannot be placed
 * until the day after the last.
 */
export const RULE_CHANGES = [
    {
        era: 'constellation',
        inData: hasPatchGameData,
        live: [Date.parse('2026-12-24T02:15:00Z'), Date.parse('2026-12-24T02:15:00Z')],
        test: [Date.parse('2026-12-04T00:00:00Z'), Date.parse('2026-12-23T00:00:00Z')],
    },
];

const ERAS = [BEFORE, ...RULE_CHANGES.map((change) => change.era)];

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
 * @returns {string|null} One of `ERAS`; null when the moment cannot be placed
 */
function eraAt(at, server) {
    if (!(at > 0) || !server) return null;
    let era = BEFORE;
    for (const change of RULE_CHANGES) {
        const [from, done] = change[server];
        if (at < from) return era;
        if (at < done) return null;
        era = change.era;
    }
    return era;
}

/** The rules the game data shows */
const eraIn = (clientData) => RULE_CHANGES.findLast((change) => change.inData(clientData))?.era ?? BEFORE;

/** Whether one era came before another; false when either is not known */
const isEarlier = (era, than) => ERAS.includes(era) && ERAS.indexOf(era) < ERAS.indexOf(than);

/**
 * When a build of the game data was made. The server writes nanoseconds, and a date with more than three decimals is
 * left to each browser to read or refuse.
 * @param {string|null|undefined} version - `versionTimestamp`
 * @returns {number} Milliseconds since the epoch, or NaN
 */
export function dataBuiltAt(version) {
    return Date.parse(String(version ?? '').replace(/(\.\d{3})\d+/, '$1'));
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
    const loaded = clientData?.actionDetailMap ? eraIn(clientData) : null;
    const stale = isEarlier(loaded, eraAt(at, server));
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
        // With their default triggers, which are when a monster uses them
        const details = abilities.map((ability) => clientData.abilityDetailMap?.[ability?.abilityHrid]);
        return digestOf([monster, details, triggerRows(clientData, details)]);
    });
}

/** The rows of the trigger table that these abilities' triggers go by */
function triggerRows(clientData, value) {
    const used = new Set();
    const collect = (entry) => {
        if (!entry || typeof entry !== 'object') return;
        if (typeof entry.dependencyHrid === 'string') used.add(entry.dependencyHrid);
        for (const child of Object.values(entry)) collect(child);
    };
    collect(value);
    return [...used].sort().map((hrid) => [hrid, clientData.combatTriggerDependencyDetailMap?.[hrid]]);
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
                    getItemDetailResolved(clientData.itemDetailMap, hrid)?.equipmentDetail,
                    clientData.abilityDetailMap?.[hrid],
                    clientData.houseRoomDetailMap?.[hrid]?.actionBuffs,
                    clientData.houseRoomDetailMap?.[hrid]?.globalBuffs,
                    clientData.labyrinthCrateDetailMap?.[hrid],
                    clientData.talismanModifierDetailMap?.[hrid]?.keys,
                    clientData.talismanModifierDetailMap?.[hrid]?.gradeValues,
                ])
                .filter((row) => row.slice(1).some((entry) => entry !== undefined)),
            triggerRows(clientData, inputs.playerDTO.abilities),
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
        era: eraIn(now.clientData),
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
    if (!ERAS.includes(stamp?.era)) return null;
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
        if (isEarlier(stamp.era, eraAt(start, stamp.server ?? server))) return null;
        // One this build has not heard of comes from a newer build's list
        return ERAS.includes(stamp.era) ? stamp.era : null;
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
 * @returns {'current'|'older'|'earlierVersion'|'unknown'} `older` is across one of `RULE_CHANGES`; `earlierVersion`
 *   is a change between two of those: other numbers, or another release whose numbers cannot all be compared
 */
export function rulesOf(record, now, inputs = record?.replayInputs) {
    const era = eraOf(record, now?.server ?? null);
    if (!era || !now?.era) return 'unknown';
    if (era !== now.era) return 'older';

    const stamp = record.rules;
    if (!stamp?.era) {
        // No numbers to compare, so the loaded data must be no newer than the fight
        return dataBuiltAt(now.dataVersion) <= spanOf(record).start ? 'current' : 'unknown';
    }
    if (stamp.dataVersion && stamp.dataVersion === now.dataVersion) return 'current';

    const room = digestsDiffer(stamp.room, roomDigest(now.clientData, record.monsterHrid));
    const build = digestsDiffer(stamp.build, buildDigest(now.clientData, inputs));
    if (room || build) return 'earlierVersion';
    // Every number the same, so a new release that changed none of them
    if (room === false && build === false) return 'current';
    if (!stamp.gameVersion || !now.gameVersion) return 'unknown';
    if (stamp.gameVersion !== now.gameVersion) return 'earlierVersion';
    // Stamped without its build: the same release and the same monster have to do. A build that was stamped and is
    // no longer held is a comparison known to be missing
    return room === false && !stamp.build ? 'current' : 'unknown';
}

/**
 * Give the fights of a pool that carry no stamp the one they would have been given, while that can still be told.
 *
 * An unstamped fight counts only until the game data is next rebuilt; after that nothing says which numbers it was
 * fought with. A fight that reads as current now was fought with the numbers now loaded, so they are its stamp. One
 * whose build is not held gets a stamp without it, as a fight whose start was missed does. `inferred` marks a stamp
 * worked out this way and not seen as the fight opened, so a later build can judge it again. No reader asks yet.
 *
 * @param {Array<Object>} attempts - The whole pool; not changed
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {Array<Object>} `attempts` itself when there is nothing to add
 */
export function stampCurrentFights(attempts, now) {
    if (!now?.era) return attempts;
    let changed = false;
    const stamped = attempts.map((attempt) => {
        if (attempt?.rules || rulesOf(attempt, now) !== 'current') return attempt;
        const { monsterHrid, replayInputs } = attempt;
        changed = true;
        return { ...attempt, rules: { ...rulesStamp(now, { monsterHrid, replayInputs }), inferred: true } };
    });
    return changed ? stamped : attempts;
}

/**
 * A reader of {@link rulesOf} for one pool. Fights of one build share a single copy of it, so the copies are
 * found first; a pool read straight from storage holds the build on one fight and its id on the others.
 *
 * @param {Array<Object>} attempts - The whole pool
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {function(Object): ('current'|'older'|'earlierVersion'|'unknown')}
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
 * @returns {{current: Array<Object>, older: Array<Object>, earlierVersion: Array<Object>, unknown: Array<Object>}}
 */
export function splitByRules(attempts, now) {
    const read = poolRulesReader(attempts, now);
    const out = { current: [], older: [], earlierVersion: [], unknown: [] };
    for (const attempt of attempts || []) out[read(attempt)].push(attempt);
    return out;
}

/**
 * What a running count needs to know of the rules it is counted under.
 *
 * `sighting` is the exact data in use, for telling whether anything changed between two looks at a floor.
 * `keyFor` is the rules one room is under, and is what counts are filed under: the patch, the release and the
 * monster's numbers. A count spans builds and keeps none of them, so gear is not part of it, and with gear
 * unchecked a new release starts the count again.
 *
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {{sighting: string, keyFor: function(string): string}|null} Null when the rules cannot be told
 */
export function countingRules(now) {
    if (!now?.era) return null;
    const base = `${now.era}|${now.gameVersion ?? ''}`;
    return {
        sighting: `${base}|${now.dataVersion ?? ''}`,
        keyFor: (subjectHrid) => `${base}|${roomDigest(now.clientData, subjectHrid) ?? ''}`,
    };
}

/**
 * What `countingRules().keyFor` was for a fight when it was fought, which is the share of the record it was counted in.
 * @param {Object} fight - A recorded attempt
 * @returns {string|null} Null when nothing says: a stamp put on later is on a fight no share was kept for
 */
export function countedUnder(fight) {
    const stamp = fight?.rules;
    if (!stamp?.era || stamp.inferred) return null;
    return `${stamp.era}|${stamp.gameVersion ?? ''}|${stamp.room ?? ''}`;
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

/**
 * How many fights a split left out, by reason.
 * @param {ReturnType<typeof splitByRules>} split
 * @returns {{older: number, earlierVersion: number, unknown: number}}
 */
export function leftOutCounts({ older, earlierVersion, unknown }) {
    return { older: older.length, earlierVersion: earlierVersion.length, unknown: unknown.length };
}

/** How many that is in all */
export const leftOutTotal = ({ older = 0, earlierVersion = 0, unknown = 0, unmarked = 0 } = {}) =>
    older + earlierVersion + unknown + unmarked;

/**
 * The sentence for the fights a reading left out.
 * @param {{older?: number, earlierVersion?: number, unknown?: number, unmarked?: number}} counts - As
 *   `leftOutCounts` gives them; `unmarked` only comes from a zone split, which has that reason
 * @param {{stale?: boolean}|null} [now] - The rules now loaded, to say when they are out of date
 * @param {string} [noun] - What was counted, in the singular
 * @returns {string} Empty when nothing was left out
 */
export function leftOutText(
    { older = 0, earlierVersion = 0, unknown = 0, unmarked = 0 } = {},
    now = null,
    noun = 'fight'
) {
    const fights = (count) => `${count} ${noun}${count === 1 ? '' : 's'}`;
    const parts = [];
    if (unmarked > 0) parts.push(`${fights(unmarked)} from before the marking of game rules not counted`);
    if (older > 0) parts.push(`${fights(older)} from before the patch not counted`);
    if (earlierVersion > 0) parts.push(`${fights(earlierVersion)} from an earlier game version not counted`);
    if (unknown > 0) {
        parts.push(
            now?.stale
                ? `${fights(unknown)} not counted: this tab still has the game data from before the patch, reload it`
                : `${fights(unknown)} not counted, as the game rules at the time are not known`
        );
    }
    return parts.join(' · ');
}

/*
 * The same mark for a zone fight, as the Sim Accuracy check records it. Its `room` is every monster the zone can
 * spawn and its `build` a loadout snapshot, food and drinks included: a zone fight eats them.
 */

/** Every monster a zone's spawn tables name, bosses included */
function zoneMonsters(value, found = new Set()) {
    if (!value || typeof value !== 'object') return found;
    for (const [key, entry] of Object.entries(value)) {
        if (key === 'combatMonsterHrid' && typeof entry === 'string' && entry) found.add(entry);
        else zoneMonsters(entry, found);
    }
    return found;
}

/**
 * The numbers of a zone: its spawn tables and buffs, and every monster they name.
 * @param {Object|null} clientData
 * @param {string} zoneHrid
 * @returns {string|null} Null for a zone the data does not know
 */
function zoneDigest(clientData, zoneHrid) {
    const action = clientData?.actionDetailMap?.[zoneHrid];
    if (!action?.combatZoneInfo) return null;
    return cachedDigest(clientData, `zone:${zoneHrid}`, () =>
        digestOf([
            action.combatZoneInfo,
            action.buffs,
            // Kept apart from the rest: a room's digest leaves experience out, and this check compares it
            [...zoneMonsters(action.combatZoneInfo)]
                .sort()
                .map((hrid) => [roomDigest(clientData, hrid), clientData.combatMonsterDetailMap?.[hrid]?.experience]),
        ])
    );
}

/** Every hrid a loadout snapshot names, consumables and triggers included */
function loadoutHrids(value, found = new Set()) {
    if (typeof value === 'string') {
        if (value.startsWith('/')) found.add(value);
    } else if (value && typeof value === 'object') {
        for (const [key, entry] of Object.entries(value)) {
            if (!Array.isArray(value) && key.startsWith('/') && entry) found.add(key);
            loadoutHrids(entry, found);
        }
    }
    return found;
}

/**
 * The numbers behind a loadout snapshot.
 * @param {Object|null} clientData
 * @param {Object|null|undefined} loadout - From `captureLoadoutSnapshot`
 * @returns {string|null} Null without a snapshot or without item data
 */
function loadoutDigest(clientData, loadout) {
    if (!loadout || !clientData?.itemDetailMap) return null;
    return cachedDigest(clientData, loadout, () =>
        digestOf([
            clientData.enhancementLevelTotalBonusMultiplierTable,
            [...loadoutHrids(loadout)].sort().map((hrid) => {
                const item = getItemDetailResolved(clientData.itemDetailMap, hrid);
                return [
                    hrid,
                    item?.equipmentDetail,
                    item?.consumableDetail,
                    clientData.abilityDetailMap?.[hrid],
                    clientData.houseRoomDetailMap?.[hrid]?.actionBuffs,
                    clientData.houseRoomDetailMap?.[hrid]?.globalBuffs,
                    clientData.talismanModifierDetailMap?.[hrid]?.keys,
                    clientData.talismanModifierDetailMap?.[hrid]?.gradeValues,
                ];
            }),
            triggerRows(clientData, loadout),
        ])
    );
}

/**
 * The stamp for zone fights under the data now loaded.
 * @param {ReturnType<typeof labyrinthRulesNow>|null} now
 * @param {{zoneHrid?: string|null, loadout?: Object|null}} [fought]
 * @returns {Object|null} Null while no game data is loaded
 */
export function zoneRulesStamp(now, { zoneHrid = null, loadout = null } = {}) {
    const stamp = rulesStamp(now);
    if (!stamp) return null;
    const room = zoneDigest(now.clientData, zoneHrid);
    const build = loadoutDigest(now.clientData, loadout);
    if (room) stamp.room = room;
    if (build) stamp.build = build;
    return stamp;
}

/**
 * Whether marked zone fights, or a check of them, were made under the rules now loaded.
 *
 * @param {{rules?: Object, zoneHrid?: string, loadout?: Object, startedAt?: number, endedAt?: number,
 *   seconds?: number}} record
 * @param {ReturnType<typeof labyrinthRulesNow>} now
 * @returns {'current'|'older'|'earlierVersion'|'unknown'|'unmarked'} `unmarked` is from before marks were kept;
 *   the others are as {@link rulesOf} gives them
 */
export function zoneRulesOf(record, now) {
    const stamp = record?.rules;
    if (!stamp?.era) return 'unmarked';
    const era = eraOf(record, now?.server ?? null);
    if (!era || !now?.era) return 'unknown';
    if (era !== now.era) return 'older';
    if (stamp.dataVersion && stamp.dataVersion === now.dataVersion) return 'current';

    const room = digestsDiffer(stamp.room, zoneDigest(now.clientData, record.zoneHrid));
    const build = digestsDiffer(stamp.build, loadoutDigest(now.clientData, record.loadout));
    if (room || build) return 'earlierVersion';
    // Every number the same; fights recorded without a snapshot have only the zone to compare
    if (room === false && (build === false || (!stamp.build && !record.loadout))) return 'current';
    if (stamp.gameVersion && now.gameVersion && stamp.gameVersion !== now.gameVersion) return 'earlierVersion';
    return 'unknown';
}
