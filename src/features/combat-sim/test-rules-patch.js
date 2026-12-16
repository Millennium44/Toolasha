/**
 * Test-server rules patch: build, prove and apply
 *
 * The Combat Sim's "Simulate with test-server rules" setting runs the simulator on a copy of the live game data with
 * the test server's changes laid over it. The changes ship as a patch: per covered map, the entries the test server
 * added or changed (whole entries, so nothing is merged field by field) and the keys it removed, built by
 * `scripts/build-test-rules-patch.mjs` from a saved live and a saved test `initClientData`.
 *
 * The patch only applies to the live data it was built against. It records that data's `versionTimestamp` and a
 * hash of every covered map, and {@link testRulesBaseMismatch} refuses anything else: a patch laid over data it was
 * not diffed from would mix two games silently.
 *
 * `sortIndex` is left out of the comparison except in {@link TEST_RULES_ORDERED_MAPS}: the test server renumbers it
 * on nearly every item, and a patch that carried those renumberings would be several times larger for no change a
 * fight can see. The combat actions, their categories and the monsters keep the test server's numbering, since the
 * zone pickers order by it. An added entry carries its own `sortIndex` (it is carried whole); a changed entry
 * elsewhere keeps live's.
 *
 * Pure functions only. Nothing here reads the data manager or the host, so the build script and tests run it as is.
 */

/** Patch format version; bumped when the shape below changes */
export const TEST_RULES_PATCH_FORMAT = 1;

/**
 * The `initClientData` keys the simulator reads (the game-data payload, the editor, the zone pickers, the
 * labyrinth and shrine readers), plus the talisman maps only the test server has. Every one is proven equal to the
 * test server's after the patch, whether or not it changed.
 */
export const TEST_RULES_MAPS = [
    'itemDetailMap',
    'actionDetailMap',
    'abilityDetailMap',
    'combatMonsterDetailMap',
    'combatStyleDetailMap',
    'damageTypeDetailMap',
    'houseRoomDetailMap',
    'combatTriggerDependencyDetailMap',
    'combatTriggerConditionDetailMap',
    'combatTriggerComparatorDetailMap',
    'enhancementLevelTotalBonusMultiplierTable',
    'abilitySlotsLevelRequirementList',
    'openableLootDropMap',
    'labyrinthCrateDetailMap',
    'levelExperienceTable',
    'talismanModifierDetailMap',
    'talismanInfo',
    'talismanTypeDetailMap',
    'talismanIconDetailMap',
    'buffTypeDetailMap',
    'equipmentTypeDetailMap',
    'itemLocationDetailMap',
    'itemCategoryDetailMap',
    'actionCategoryDetailMap',
    'actionTypeDetailMap',
    'guildBuffDetailMap',
    'chatIconDetailMap',
    'achievementDetailMap',
    'communityBuffTypeDetailMap',
    'guildBuildingDetailMap',
    'skillDetailMap',
];

/**
 * The maps whose entries' own `sortIndex` is carried: the zone pickers order combat actions (and their categories)
 * by it, and the test server renumbers them around the new zones. Elsewhere it is left out (it renumbers nearly
 * every item, and nothing the sim shows sorts on it).
 */
export const TEST_RULES_ORDERED_MAPS = ['actionDetailMap', 'actionCategoryDetailMap', 'combatMonsterDetailMap'];

/**
 * One entry as the patch compares it: `sortIndex` removed at every depth, except an ordered map's entry keeps its
 * own top-level one.
 * @param {*} entry
 * @param {boolean} keepSort
 * @returns {*}
 */
function comparableEntry(entry, keepSort) {
    const stripped = withoutSortIndex(entry);
    if (keepSort && isKeyed(entry) && Object.prototype.hasOwnProperty.call(entry, 'sortIndex')) {
        stripped.sortIndex = entry.sortIndex;
    }
    return stripped;
}

/**
 * A copy of a value with every `sortIndex` key removed, at any depth.
 * @param {*} value
 * @returns {*}
 */
export function withoutSortIndex(value) {
    if (Array.isArray(value)) return value.map(withoutSortIndex);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
            if (key !== 'sortIndex') out[key] = withoutSortIndex(value[key]);
        }
        return out;
    }
    return value;
}

/**
 * Deep equality with object keys compared as sets (order ignored), arrays in order.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
export function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
        return Number.isNaN(a) && Number.isNaN(b);
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    const keysA = Object.keys(a);
    if (keysA.length !== Object.keys(b).length) return false;
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, key) || !deepEqual(a[key], b[key])) return false;
    }
    return true;
}

/** Whether a value is a plain keyed object (not an array, not null) */
function isKeyed(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * FNV-1a over a value, with object keys visited in sorted order so key order never changes the hash. Fed piece by
 * piece rather than through one giant string: the item map alone is megabytes.
 * @param {*} value
 * @returns {string} 8 hex digits
 */
export function stableHash(value) {
    let hash = 0x811c9dc5;
    const feed = (text) => {
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
    };
    const walk = (node) => {
        if (Array.isArray(node)) {
            feed('[');
            for (const item of node) {
                walk(item);
                feed(',');
            }
            feed(']');
        } else if (node && typeof node === 'object') {
            feed('{');
            for (const key of Object.keys(node).sort()) {
                feed(JSON.stringify(key));
                feed(':');
                walk(node[key]);
                feed(',');
            }
            feed('}');
        } else {
            feed(node === undefined ? 'u' : JSON.stringify(node));
        }
    };
    walk(value);
    return hash.toString(16).padStart(8, '0');
}

/**
 * One hash per covered map, so a mismatch can say which map moved.
 * @param {Object} clientData - initClientData
 * @param {string[]} [maps]
 * @returns {Object<string, string>} map name → hash ('absent' for a map the data lacks)
 */
export function baseMapHashes(clientData, maps = TEST_RULES_MAPS) {
    const hashes = {};
    for (const name of maps) {
        hashes[name] = clientData?.[name] === undefined ? 'absent' : stableHash(clientData[name]);
    }
    return hashes;
}

/**
 * How one changed entry differs: its changed top-level fields (sortIndex aside), and the ones it dropped. An entry
 * that is not a keyed object on both sides is carried whole as `{whole: value}`.
 * @param {*} before - Live entry
 * @param {*} after - Test entry
 * @returns {{set?: Object, unset?: string[]}|{whole: *}}
 */
function entryChange(before, after, keepSort = false) {
    if (!isKeyed(before) || !isKeyed(after)) return { whole: after };
    const set = {};
    const unset = [];
    for (const field of Object.keys(after)) {
        if (field === 'sortIndex') {
            if (keepSort && before.sortIndex !== after.sortIndex) set.sortIndex = after.sortIndex;
            continue;
        }
        if (
            !Object.prototype.hasOwnProperty.call(before, field) ||
            !deepEqual(withoutSortIndex(before[field]), withoutSortIndex(after[field]))
        ) {
            set[field] = after[field];
        }
    }
    for (const field of Object.keys(before)) {
        if (field === 'sortIndex' && !keepSort) continue;
        if (!Object.prototype.hasOwnProperty.call(after, field)) unset.push(field);
    }
    const change = {};
    if (Object.keys(set).length) change.set = set;
    if (unset.length) change.unset = unset;
    return change;
}

/**
 * The patch that turns `live` into `test` over the covered maps.
 *
 * Per map, one of:
 * - `{ set: {key: entry}, merge: {key: {set: {field: value}, unset: [field]}}, del: [key] }` for a keyed map present
 *   on both sides: added entries carried whole in `set`; a changed entry (sortIndex aside) as only its changed
 *   top-level fields in `merge` (a field the test server dropped in `unset`); keys the test server removed in `del`
 *   (the deletion marker). Empty parts are left out;
 * - `{ replace: value }` for a map only the test server has, or one that is not keyed (a table or list);
 * - `{ remove: true }` for a map only live has.
 * A map with no difference gets no entry.
 *
 * @param {Object} live - Live initClientData
 * @param {Object} test - Test-server initClientData
 * @param {string[]} [maps]
 * @returns {Object} The patch
 */
export function buildTestRulesPatch(live, test, maps = TEST_RULES_MAPS, orderedMaps = TEST_RULES_ORDERED_MAPS) {
    const patchMaps = {};
    for (const name of maps) {
        const keepSort = orderedMaps.includes(name);
        const before = live?.[name];
        const after = test?.[name];
        if (before === undefined && after === undefined) continue;
        if (after === undefined) {
            patchMaps[name] = { remove: true };
            continue;
        }
        if (!isKeyed(before) || !isKeyed(after)) {
            if (!deepEqual(withoutSortIndex(before), withoutSortIndex(after))) patchMaps[name] = { replace: after };
            continue;
        }
        const set = {};
        const merge = {};
        const del = [];
        for (const key of Object.keys(after)) {
            if (!Object.prototype.hasOwnProperty.call(before, key)) {
                set[key] = after[key];
            } else if (!deepEqual(comparableEntry(before[key], keepSort), comparableEntry(after[key], keepSort))) {
                merge[key] = entryChange(before[key], after[key], keepSort);
            }
        }
        for (const key of Object.keys(before)) {
            if (!Object.prototype.hasOwnProperty.call(after, key)) del.push(key);
        }
        const change = {};
        if (Object.keys(set).length) change.set = set;
        if (Object.keys(merge).length) change.merge = merge;
        if (del.length) change.del = del;
        if (Object.keys(change).length) patchMaps[name] = change;
    }
    return {
        format: TEST_RULES_PATCH_FORMAT,
        base: {
            versionTimestamp: live?.versionTimestamp ?? null,
            gameVersion: live?.gameVersion ?? null,
            mapHashes: baseMapHashes(live, maps),
        },
        target: {
            versionTimestamp: test?.versionTimestamp ?? null,
            gameVersion: test?.gameVersion ?? null,
        },
        coveredMaps: [...maps],
        orderedMaps: maps.filter((name) => orderedMaps.includes(name)),
        maps: patchMaps,
    };
}

/**
 * Live data with the patch laid over it, as a new object. Nothing in `base` is modified: a patched map is a new
 * object holding the live entries plus the patch's, and every map the patch does not touch is the live one by
 * reference (read-only, as the live data is to every reader).
 * @param {Object} base - Live initClientData
 * @param {Object} patch - From {@link buildTestRulesPatch}
 * @returns {Object} The overlaid copy
 */
export function applyTestRulesPatch(base, patch) {
    const out = { ...base };
    for (const [name, change] of Object.entries(patch?.maps || {})) {
        if (change.remove) {
            delete out[name];
        } else if (Object.prototype.hasOwnProperty.call(change, 'replace')) {
            out[name] = change.replace;
        } else {
            const merged = { ...(base?.[name] || {}), ...(change.set || {}) };
            for (const [key, entry] of Object.entries(change.merge || {})) {
                if (Object.prototype.hasOwnProperty.call(entry, 'whole')) {
                    merged[key] = entry.whole;
                    continue;
                }
                // A new entry object: the live one is shared with every other reader and never written
                const next = { ...(base?.[name]?.[key] || {}), ...(entry.set || {}) };
                for (const field of entry.unset || []) delete next[field];
                merged[key] = next;
            }
            for (const key of change.del || []) delete merged[key];
            out[name] = merged;
        }
    }
    return out;
}

/**
 * The covered maps where `apply(live, patch)` differs from `test` (sortIndex aside, except an ordered map's entries'
 * own): empty when the patch is proven.
 * @param {Object} live
 * @param {Object} test
 * @param {Object} patch
 * @returns {string[]} Map names that failed
 */
export function proveTestRulesPatch(live, test, patch) {
    const applied = applyTestRulesPatch(live, patch);
    const failed = [];
    const ordered = patch.orderedMaps || [];
    for (const name of patch.coveredMaps || TEST_RULES_MAPS) {
        const keepSort = ordered.includes(name);
        const a = applied[name];
        const b = test?.[name];
        const same =
            keepSort && isKeyed(a) && isKeyed(b)
                ? Object.keys(a).length === Object.keys(b).length &&
                  Object.keys(b).every(
                      (key) =>
                          Object.prototype.hasOwnProperty.call(a, key) &&
                          deepEqual(comparableEntry(a[key], true), comparableEntry(b[key], true))
                  )
                : deepEqual(withoutSortIndex(a), withoutSortIndex(b));
        if (!same) failed.push(name);
    }
    return failed;
}

/**
 * Why the patch must not be laid over this data, or null when it may.
 *
 * Refused when the data already carries talismans (live has caught up, or this is the test server's own data),
 * when its `versionTimestamp` is not the one the patch was built against, or when any covered map hashes
 * differently from the base.
 *
 * @param {Object|null} clientData - The data about to be overlaid
 * @param {Object|null} patch
 * @param {Object} [options]
 * @param {Function} [options.hashes] - Map-hash function (tests); defaults to {@link baseMapHashes}
 * @returns {{code: string, message: string, maps?: string[]}|null}
 */
export function testRulesBaseMismatch(clientData, patch, { hashes = baseMapHashes } = {}) {
    if (!patch || patch.format !== TEST_RULES_PATCH_FORMAT) {
        return { code: 'no-patch', message: 'The test-server rules data did not load.' };
    }
    if (!clientData) return { code: 'no-data', message: 'Game data has not loaded yet.' };
    if (clientData.talismanModifierDetailMap) {
        return {
            code: 'already-patched',
            message: 'This game data already has talismans: the test-server changes are already here.',
        };
    }
    if ((clientData.versionTimestamp ?? null) !== patch.base?.versionTimestamp) {
        return {
            code: 'base-changed',
            message: 'Live data changed since this preview was built. It returns with a Toolasha update.',
        };
    }
    const maps = patch.coveredMaps || TEST_RULES_MAPS;
    const now = hashes(clientData, maps);
    const moved = maps.filter((name) => now[name] !== patch.base?.mapHashes?.[name]);
    if (moved.length) {
        return {
            code: 'base-changed',
            message: 'Live data changed since this preview was built. It returns with a Toolasha update.',
            maps: moved,
        };
    }
    return null;
}

/**
 * Item fields that cannot move what a piece costs: its stats, its text and its place in a list. (The live test patch
 * changes only these on live items, apart from a few sale values.)
 */
const COST_NEUTRAL_ITEM_FIELDS = new Set([
    'equipmentDetail',
    'consumableDetail',
    'alchemyDetail',
    'sortIndex',
    'name',
    'description',
]);

/**
 * The fields of an action that decide what its outputs cost: what goes in, what comes out and what it upgrades. Its
 * time, its XP, its buffs and its drops do not (the test patch retimes dozens of recipes).
 */
const COST_ACTION_FIELDS = ['function', 'type', 'inputItems', 'outputItems', 'upgradeItemHrid', 'retainAllEnhancement'];

/** Whole-table inputs of a cost: when one differs, every row that reads it has no live figure */
const COST_GLOBAL_TABLES = [
    ['levelExperienceTable', '*ability-levels'],
    ['guildBuffDetailMap', '*guild-shrine'],
    ['communityBuffTypeDetailMap', '*community-buff'],
];

/**
 * An entry's JSON without the fields a cost never reads (or with only the fields it does, when `only` is given).
 * @param {*} entry
 * @param {Set<string>|null} neutral
 * @param {string[]|null} [only]
 * @returns {string}
 */
function costShape(entry, neutral, only = null) {
    if (!isKeyed(entry)) return JSON.stringify(entry ?? null);
    const kept = {};
    for (const key of Object.keys(entry).sort()) {
        if (only ? only.includes(key) : !neutral.has(key)) kept[key] = entry[key];
    }
    return JSON.stringify(kept);
}

/**
 * The hrids whose cost on the test server is not the cost the live game data gives them.
 *
 * Pricing stays on the live market and reads the live tables, so a figure for one of these would be a live number
 * on test rules: an item the test server adds (no live price), a piece whose recipe, enhancement costs or sale value
 * changed, the output of a changed or new recipe (and, through recipes, anything built from one of those), a house
 * room whose upgrade costs changed, an ability only the test server has. Everything else is the same entry in both,
 * so reading the live table for it gives the overlay's answer. A cost row that names any of these is left unpriced.
 *
 * `*ability-levels`, `*guild-shrine` and `*community-buff` stand for a whole table that differs: every row that
 * reads it is unpriced.
 *
 * @param {Object|null} base - The live initClientData the overlay was made from
 * @param {Object|null} overlay - The overlaid copy
 * @returns {Set<string>}
 */
export function costDivergentHrids(base, overlay) {
    const out = new Set();
    const baseMap = (name) => base?.[name] || {};
    const overlayMap = (name) => overlay?.[name] || {};

    // The two maps' differing entries, by hrid
    const differing = (name, neutral, only = null) => {
        const b = baseMap(name);
        const o = overlayMap(name);
        const hrids = [];
        for (const key of new Set([...Object.keys(b), ...Object.keys(o)])) {
            if (b[key] === o[key]) continue;
            if (!(key in b) || !(key in o) || costShape(b[key], neutral, only) !== costShape(o[key], neutral, only)) {
                hrids.push(key);
            }
        }
        return hrids;
    };

    // Pieces whose cost-relevant entry changed or is new. Only a piece the live market has no figure for (new) or
    // one built differently (a changed recipe) carries that into what is built from it; a changed vendor value does
    // not move the price of what is crafted from it
    const carries = new Set();
    for (const hrid of differing('itemDetailMap', COST_NEUTRAL_ITEM_FIELDS)) {
        out.add(hrid);
        if (!(hrid in baseMap('itemDetailMap'))) carries.add(hrid);
    }
    for (const hrid of differing('abilityDetailMap', new Set(['sortIndex', 'name', 'description']))) {
        // An ability's price is its book's: only an ability the test server adds has none on the live market
        if (!(hrid in baseMap('abilityDetailMap'))) out.add(hrid);
    }
    for (const hrid of differing('houseRoomDetailMap', new Set(['sortIndex', 'name', 'description']))) {
        const same = JSON.stringify(baseMap('houseRoomDetailMap')[hrid]?.upgradeCostsMap ?? null);
        if (same !== JSON.stringify(overlayMap('houseRoomDetailMap')[hrid]?.upgradeCostsMap ?? null)) out.add(hrid);
    }

    // Recipes: what a changed or new action outputs (either version) is built differently on the test server
    const outputsOf = (action) => (action?.outputItems || []).map((output) => output?.itemHrid).filter(Boolean);
    for (const hrid of differing('actionDetailMap', null, COST_ACTION_FIELDS)) {
        if (hrid.startsWith('/actions/combat/')) continue;
        out.add(hrid);
        for (const output of [
            ...outputsOf(baseMap('actionDetailMap')[hrid]),
            ...outputsOf(overlayMap('actionDetailMap')[hrid]),
        ]) {
            out.add(output);
            carries.add(output);
        }
    }
    // ...and whatever is built from one of those, to a fixed point
    const actions = Object.values(overlayMap('actionDetailMap')).filter(
        (a) => !a?.hrid?.startsWith('/actions/combat/')
    );
    for (let grew = true; grew;) {
        grew = false;
        for (const action of actions) {
            const inputs = [...(action.inputItems || []).map((input) => input?.itemHrid), action.upgradeItemHrid];
            if (!inputs.some((hrid) => hrid && carries.has(hrid))) continue;
            for (const output of outputsOf(action)) {
                if (!carries.has(output)) {
                    out.add(output);
                    carries.add(output);
                    grew = true;
                }
            }
        }
    }

    for (const [name, sentinel] of COST_GLOBAL_TABLES) {
        if (base?.[name] === overlay?.[name]) continue;
        if (JSON.stringify(base?.[name] ?? null) !== JSON.stringify(overlay?.[name] ?? null)) out.add(sentinel);
    }
    return out;
}
