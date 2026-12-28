/**
 * The Combat Sim and Lab Sim panel keys a sync pull may replace under a running page.
 *
 * Every settings key without a registered merge is latched when a pull writes it, and the
 * sync then asks for a reload. These are the simulators' remembered choices and results:
 * each is registered here with a fold and marked `liveSafe`, and each panel re-reads the
 * keys it owns when a pull lands (`onSyncPullApplied` in `lab-sim-ui.js` and
 * `combat-sim-ui.js`), so the pull applies without a reload.
 *
 * Registered here rather than in the panels so a test can check the whole list without
 * building a panel. This module imports nothing but the registry.
 *
 * Keys owned by a store module register there instead: `labSimComparisonRuns` and
 * `labSimComparisonBaseline` (`lab-sim-comparison.js`), `combatSimTriggerLastResult`
 * (`trigger-result-cache.js`), `zoneSimRates`, `allZonesSnapshot`, `simConsumableRates` and
 * `simConsumableRatesByZone` (`utils/all-zones-snapshot.js`) and
 * `labSimSkillingLoadouts` (`lab-skilling-loadouts.js`).
 */
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { stableStringify } from '../../utils/stable-stringify.js';

/** The Lab Sim panel's per-character keys, all in `settings` */
export const LAB_SIM_KEYS = Object.freeze({
    upgradeDimensions: 'labSimUpgradeDimensions',
    upgradeScope: 'labSimUpgradeScope',
    upgradeLevelSource: 'labSimUpgradeLevelSource',
    swapAuraOnly: 'labSimSwapAuraOnly',
    shrineCapToGuild: 'labSimShrineCapToGuild',
    upgradeRoomLevels: 'labSimUpgradeRoomLevels',
    upgradeTargetFloor: 'labSimUpgradeTargetFloor',
    upgradeInputs: 'labSimUpgradeInputs',
    legacyUpgradeMode: 'labSimUpgradeMode',
    skillingRoomLevels: 'labSimSkillingRoomLevels',
    skillingTargetClear: 'labSimSkillingTargetClear',
    skillingTargetFloor: 'labSimSkillingTargetFloor',
    skillingInputs: 'labSimSkillingInputs',
    tokenBuffLevels: 'labSimTokenBuffLevels',
    checkedSwaps: 'labSimCheckedSwaps',
    triggerChoices: 'labSimTriggerChoices',
});

/**
 * The Lab Sim panel's keys that belong to the device, not a character, all in `settings`. The Cards | Table pick
 * is `{wide, narrow}`, each null until picked on that form factor. An older build never reads it and a build with
 * no record uses the defaults, so it can be rolled back without losing anything.
 */
export const LAB_SIM_GLOBAL_KEYS = Object.freeze({
    resultsView: 'labSimResultsView',
});

/** The Combat Sim panel's keys in `settings`: per character unless marked global */
export const COMBAT_SIM_KEYS = Object.freeze({
    upgradeModes: 'combatSimUpgradeModes',
    triggerChoices: 'combatSimTriggerChoices',
    swapAuraOnly: 'combatSimSwapAuraOnly',
    shrineCapToGuild: 'combatSimShrineCapToGuild',
    budgetConstraints: 'combatSimBudgetConstraints',
    // Basket B, the basket names, the open tab and each basket's saved figures (basket A's pins stay above)
    budgetBaskets: 'combatSimBudgetBaskets',
    houseNonCombatBundle: 'combatSimHouseNonCombatBundle',
    resimCloseCalls: 'combatSimResimCloseCalls',
    upgradeInputs: 'combatSimUpgradeInputs',
    // `{zoneHrid, tier}`: the zone last picked on Configure
    lastZone: 'combatSimLastZone',
    // Global from here down
    upgradeColumns: 'combatSimUpgradeColumns',
    resultsCollapsed: 'combatSimResultsCollapsed',
    allZonesMaxTierFood: 'combatSimAllZonesMaxTierFood',
    allZonesScoreScale: 'combatSimAllZonesScoreScale',
    allZonesIncludeDungeons: 'combatSimAllZonesIncludeDungeons',
    bestiaryPlanHours: 'combatSimBestiaryPlanHours',
    bestiaryPlanMode: 'combatSimBestiaryPlanMode',
    bestiaryPlanPoints: 'combatSimBestiaryPlanPoints',
    bestiaryPlanTotal: 'combatSimBestiaryPlanTotal',
    bestiaryPlanTolerance: 'combatSimBestiaryPlanTolerance',
    bestiaryPlanMinClear: 'combatSimBestiaryPlanMinClear',
});

/**
 * The sim editor's remembered Loadout pick, per character, in `settings`. Deliberately NOT
 * live-safe: a built editor never re-reads it (reopening keeps the player's scenario, edits
 * and all), and applying a pulled loadout under it would throw those edits away. So a pull
 * of it still latches and asks for a reload, which is when the editor reads it. The same holds for
 * `simEditorLoadoutId`, the remembered pick's loadout id, which is read with the name.
 */
export const SIM_EDITOR_LOADOUT_KEY = 'simEditorLoadoutName';

/** The remembered upgrade analyses (`upgrade-results-store.js`), per character, in `combatExport` */
export const UPGRADE_RESULTS_KEYS = Object.freeze({
    combat: 'combatSimUpgradeResults',
    lab: 'labSimUpgradeResults-fullkit',
});

/**
 * The fold for a single remembered choice: the incoming value, as a whole-key write would.
 *
 * The sync's baseline already keeps this device's value when only this device moved (it
 * swaps the arguments), so this is the whole-key rule, kept, for a key that may be live.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The other side's value
 * @returns {*} `incoming`
 */
export function incomingWins(local, incoming) {
    return incoming;
}

/**
 * The fold for a saved result `{savedAt, ...}`: the later save wins, a tie goes to the
 * incoming side. Anything that is not a record — a `null` written by Clear — is taken as
 * the incoming side's word, so a clear travels.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The other side's value
 * @returns {*} The later record
 */
export function laterSavedAtWins(local, incoming) {
    const savedAt = (value) =>
        value && typeof value === 'object' && !Array.isArray(value) ? Number(value.savedAt) : NaN;
    const mine = savedAt(local);
    const theirs = savedAt(incoming);
    if (Number.isFinite(mine) && Number.isFinite(theirs) && mine > theirs) return local;
    return incoming;
}

/**
 * The fold for the Triggers chip's choices `{scope, include, ...}`: both sides' fields,
 * the incoming one winning a field both have.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The other side's value
 * @returns {*} The combined record
 */
export function mergeFieldRecord(local, incoming) {
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isRecord(incoming)) return isRecord(local) ? local : incoming;
    if (!isRecord(local)) return incoming;
    return { ...local, ...incoming };
}

/**
 * Basket B's per-id record, kept beside `B` in the baskets record as `bStamps`:
 * `{at, sig, floor, ids: {id: [state, stamp]}}`, state `'pin'`, `'exclude'` or `''` (removed: a tombstone, kept
 * so a pin removed on one device does not come back from another that still holds it). `at` and `sig` are the
 * `at.B` and the content of the `B` it was written with; `floor` is the stamp an id absent from `ids` was removed
 * as of (a record from before the stamps knew B only whole).
 *
 * Top level, not under `at`, so an older build carries it untouched: its fold spreads both records and its save
 * spreads the stored one. An older build that changes `B` leaves `bStamps` describing a `B` it no longer matches;
 * `sig` and `at` then disagree, and the record is read as an older build would read it: every id as of `at.B`,
 * an absent id removed as of `at.B`.
 */
export const BASKET_B_STAMPS = 'bStamps';

/** A stored `[[id, label], ...]` list as a Map, skipping damaged entries */
function basketPairs(list) {
    const map = new Map();
    if (!Array.isArray(list)) return map;
    for (const pair of list) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] !== '') {
            map.set(pair[0], String(pair[1] ?? pair[0]));
        }
    }
    return map;
}

/** FNV-1a of a string, as 8 hex digits */
function fnv1a(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * The state of every id a basket B names: a pin beats an exclusion of the same id
 * @param {*} b - `{pins, excludes}` as stored
 * @returns {Map<string, {s: string, label: string}>}
 */
function basketBContent(b) {
    const pins = basketPairs(b?.pins);
    const excludes = basketPairs(b?.excludes);
    const out = new Map();
    for (const [id, label] of excludes) out.set(id, { s: 'exclude', label });
    for (const [id, label] of pins) out.set(id, { s: 'pin', label });
    return out;
}

/**
 * The signature of a basket B's content (ids and states, not labels), for telling whether `bStamps` was written
 * with this B
 * @param {Map<string, {s: string}>} content - From `basketBContent`
 * @returns {string}
 */
function basketBSignature(content) {
    const rows = [...content].map(([id, { s }]) => `${s === 'pin' ? 'p' : 'x'}${id}`).sort();
    return fnv1a(rows.join('\n'));
}

/**
 * What a baskets record says of each id in basket B, with when.
 * @param {*} rec - The baskets record
 * @returns {{ids: Map<string, {s: string, t: number, label?: string}>, floor: number, atB: number}} `floor`: the
 *   stamp an id not in `ids` was removed as of
 */
export function basketBStates(rec) {
    const atB = Number(rec?.at?.B) || 0;
    const content = basketBContent(rec?.B);
    const stamps = rec?.[BASKET_B_STAMPS];
    const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    const trusted =
        isObj(stamps) && isObj(stamps.ids) && Number(stamps.at) === atB && stamps.sig === basketBSignature(content);
    const ids = new Map();
    if (!trusted) {
        // Whole as of `at.B`, as an older build reads it: what B holds, and nothing else
        for (const [id, { s, label }] of content) ids.set(id, { s, t: atB, label });
        return { ids, floor: atB, atB };
    }
    const floor = Math.max(0, Number(stamps.floor) || 0);
    for (const [id, entry] of Object.entries(stamps.ids)) {
        if (!Array.isArray(entry)) continue;
        const t = Number(entry[1]);
        if (!Number.isFinite(t)) continue;
        const held = content.get(id);
        // The signature matched, so the state is B's own; a stamp is read only where the states agree
        if ((held?.s || '') !== (entry[0] || '')) continue;
        ids.set(id, held ? { s: held.s, t, label: held.label } : { s: '', t });
    }
    // An id B holds with no stamp (damaged): as of `at.B`
    for (const [id, { s, label }] of content) if (!ids.has(id)) ids.set(id, { s, t: atB, label });
    return { ids, floor, atB };
}

/** Order states on a tie of stamps, so a fold gives the same answer whichever side is local */
const STATE_RANK = { pin: 2, exclude: 1, '': 0 };

/**
 * Lay basket B's per-id states back out as the record's `B`, `bStamps` and `at.B`.
 * @param {Map<string, {s: string, t: number, label?: string}>} ids
 * @param {number} floor
 * @param {number} atB - At least this
 * @returns {{B: {pins: Array, excludes: Array}, stamps: Object, atB: number}}
 */
function layOutBasketB(ids, floor, atB) {
    let top = Math.max(0, Number(atB) || 0, floor);
    for (const { t } of ids.values()) top = Math.max(top, t);
    const ordered = [...ids].sort(([idA, a], [idB, b]) => a.t - b.t || (idA < idB ? -1 : idA > idB ? 1 : 0));
    const pins = [];
    const excludes = [];
    const stampIds = {};
    const content = new Map();
    for (const [id, { s, t, label }] of ordered) {
        stampIds[id] = [s, t];
        if (s === 'pin') pins.push([id, label ?? id]);
        else if (s === 'exclude') excludes.push([id, label ?? id]);
        if (s) content.set(id, { s });
    }
    return {
        B: { pins, excludes },
        stamps: { at: top, sig: basketBSignature(content), floor, ids: stampIds },
        atB: top,
    };
}

/**
 * Basket B after this tab's operations, for the tab's own save: the stored states with each id an operation left
 * in a different state stamped `now` (or just above the stamp it replaces, when that is later). An operation that leaves an id as stored keeps the stored stamp, so replaying
 * one already written never outdates another device's later change.
 * @param {*} rec - The stored baskets record
 * @param {{pins: Map<string, string>, excludes: Map<string, string>}} next - The stored B with the operations
 *   replayed on it
 * @param {number} now - The stamp
 * @returns {{B: {pins: Array, excludes: Array}, stamps: Object, atB: number}}
 */
export function stampBasketB(rec, next, now) {
    const { ids, floor, atB } = basketBStates(rec);
    const after = new Map();
    for (const [id, label] of next.excludes) after.set(id, { s: 'exclude', label });
    for (const [id, label] of next.pins) after.set(id, { s: 'pin', label });
    // A change outranks the state it was made over, even one stamped by a device whose clock runs ahead
    const stampOver = (held) => Math.max(now, (held ? held.t : floor) + 1);
    const out = new Map(ids);
    for (const [id, held] of ids) {
        if (held.s && !after.has(id)) out.set(id, { s: '', t: stampOver(held) });
    }
    for (const [id, { s, label }] of after) {
        const held = ids.get(id);
        out.set(id, held && held.s === s ? { ...held, label } : { s, t: stampOver(held), label });
    }
    return layOutBasketB(out, floor, Math.max(atB, now));
}

/**
 * Fold two records' basket B id by id: each id from the side that changed it later, an id one side never knew
 * from the other, a tie of stamps to the stronger state (pin, then exclusion). The same answer whichever side is
 * local.
 * @param {*} local
 * @param {*} incoming
 * @returns {{B: {pins: Array, excludes: Array}, stamps: Object, atB: number}}
 */
export function foldBasketB(local, incoming) {
    const a = basketBStates(local);
    const b = basketBStates(incoming);
    const out = new Map();
    for (const id of new Set([...a.ids.keys(), ...b.ids.keys()])) {
        const x = a.ids.get(id) ?? { s: '', t: a.floor };
        const y = b.ids.get(id) ?? { s: '', t: b.floor };
        let pick;
        if (x.t !== y.t) pick = x.t > y.t ? x : y;
        else if (x.s !== y.s) pick = STATE_RANK[x.s] > STATE_RANK[y.s] ? x : y;
        else pick = String(x.label ?? '') >= String(y.label ?? '') ? x : y;
        out.set(id, pick);
    }
    return layOutBasketB(out, Math.max(a.floor, b.floor), Math.max(a.atB, b.atB));
}

/**
 * The fold for the Combat Sim budget baskets `{v, active, names, B, bStamps, saved, at}`: part by part, each part
 * (each name, the open tab, each basket's saved figures) from the side whose stamp in `at` is later, a tie to the
 * incoming side, and basket B id by id (`foldBasketB`). So a rename on one device and a pin in basket B on another
 * both survive, and so do two pins made on two devices; a pin removed on one device stays removed. A record from a
 * later version wins whole over an older one (it may carry parts this fold does not know), and anything that is
 * not a record is folded as `mergeFieldRecord` folds it.
 * @param {*} local - This device's stored value
 * @param {*} incoming - The other side's value
 * @returns {*} The combined record
 */
export function mergeBudgetBaskets(local, incoming) {
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isRecord(incoming)) return isRecord(local) ? local : incoming;
    if (!isRecord(local)) return incoming;
    const version = (rec) => Number(rec.v) || 0;
    if (version(local) > 1 || version(incoming) > 1) return version(local) > version(incoming) ? local : incoming;
    const stamp = (rec, part) => Number(rec.at?.[part]) || 0;
    const parts = {
        nameA: [(rec) => rec.names?.A, (out, value) => (out.names.A = value)],
        nameB: [(rec) => rec.names?.B, (out, value) => (out.names.B = value)],
        active: [(rec) => rec.active, (out, value) => (out.active = value)],
        savedA: [(rec) => rec.saved?.A, (out, value) => (out.saved.A = value)],
        savedB: [(rec) => rec.saved?.B, (out, value) => (out.saved.B = value)],
    };
    const out = { ...local, ...incoming, names: {}, saved: {}, at: {} };
    for (const [part, [read, write]] of Object.entries(parts)) {
        const from = stamp(local, part) > stamp(incoming, part) ? local : incoming;
        const value = read(from);
        if (value !== undefined) write(out, value);
        if (stamp(from, part)) out.at[part] = stamp(from, part);
    }
    const hasB = (rec) => rec.B !== undefined || rec[BASKET_B_STAMPS] !== undefined || stamp(rec, 'B') > 0;
    if (hasB(local) || hasB(incoming)) {
        const basket = foldBasketB(local, incoming);
        out.B = basket.B;
        out[BASKET_B_STAMPS] = basket.stamps;
        if (basket.atB) out.at.B = basket.atB;
    }
    return out;
}

/**
 * Register one key as live-safe.
 * @param {string} store - Object store
 * @param {string} base - The key, scoped or global (`base` matches both forms)
 * @param {Function} merge - The fold
 * @param {string} label - For the pull summary
 */
function register(store, base, merge, label) {
    registerSyncMerge({ store, base, merge, label, liveSafe: true });
}

const LAB_LABELS = {
    upgradeDimensions: 'Lab Sim upgrade sets',
    upgradeScope: 'Lab Sim upgrade fights',
    upgradeLevelSource: 'Lab Sim room level source',
    swapAuraOnly: 'Lab Sim signature swaps only',
    shrineCapToGuild: 'Lab Sim shrine cap',
    upgradeRoomLevels: 'Lab Sim room-level search',
    upgradeTargetFloor: 'Lab Sim target floor',
    upgradeInputs: 'Lab Sim upgrade tab inputs',
    legacyUpgradeMode: 'Lab Sim upgrade mode (old)',
    skillingRoomLevels: 'Lab Sim skilling room-level search',
    skillingTargetClear: 'Lab Sim skilling target clear',
    skillingTargetFloor: 'Lab Sim skilling target floor',
    skillingInputs: 'Lab Sim skilling tab inputs',
    tokenBuffLevels: 'Lab Sim token levels',
    checkedSwaps: 'Lab Sim checked swaps',
    triggerChoices: 'Lab Sim trigger tuning choices',
};
for (const [name, base] of Object.entries(LAB_SIM_KEYS)) register('settings', base, incomingWins, LAB_LABELS[name]);
register('settings', LAB_SIM_GLOBAL_KEYS.resultsView, incomingWins, 'Lab Sim results view');

const COMBAT_LABELS = {
    upgradeModes: 'Combat Sim upgrade sets',
    triggerChoices: 'Combat Sim trigger choices',
    swapAuraOnly: 'Combat Sim signature swaps only',
    shrineCapToGuild: 'Combat Sim shrine cap',
    budgetConstraints: 'Combat Sim budget pins and exclusions',
    budgetBaskets: 'Combat Sim budget baskets',
    houseNonCombatBundle: 'Combat Sim all non-combat rooms +1',
    resimCloseCalls: 'Combat Sim re-sim close calls',
    upgradeInputs: 'Combat Sim upgrade level, steps and hours boxes',
    lastZone: 'Combat Sim last picked zone',
    upgradeColumns: 'Combat Sim upgrade columns',
    resultsCollapsed: 'Combat Sim minimized results sections',
    allZonesMaxTierFood: 'Combat Sim max-tier food',
    allZonesScoreScale: 'Combat Sim zones score scale',
    allZonesIncludeDungeons: 'Combat Sim zones include dungeons',
    bestiaryPlanHours: 'Bestiary plan hours',
    bestiaryPlanMode: 'Bestiary plan mode',
    bestiaryPlanPoints: 'Bestiary plan points',
    bestiaryPlanTotal: 'Bestiary plan total',
    bestiaryPlanTolerance: 'Bestiary plan tolerance',
    bestiaryPlanMinClear: 'Bestiary plan minimum clear rate',
};
for (const [name, base] of Object.entries(COMBAT_SIM_KEYS)) {
    const merge =
        name === 'triggerChoices' ? mergeFieldRecord : name === 'budgetBaskets' ? mergeBudgetBaskets : incomingWins;
    register('settings', base, merge, COMBAT_LABELS[name]);
}

// `SIM_EDITOR_LOADOUT_KEY` is left unregistered on purpose: see its declaration

// Read fresh whenever a panel opens; a pull redraws a restored table, never one a run drew; never written
// back from memory (a save is a new run, a clear writes null)
register('combatExport', UPGRADE_RESULTS_KEYS.combat, laterSavedAtWins, 'Combat Sim remembered upgrades');
register('combatExport', UPGRADE_RESULTS_KEYS.lab, laterSavedAtWins, 'Lab Sim remembered upgrades');

/**
 * Which of a panel's keys a pull wrote, for the character on screen.
 * @param {Record<string, Array<string>>|undefined} written - The pull's keys, by store
 * @param {string} store - Object store
 * @param {Record<string, string>} keys - Name → storage key as the panel resolves it now
 * @returns {Set<string>} The names whose key the pull wrote
 */
export function pulledNames(written, store, keys) {
    const landed = new Set(written?.[store] || []);
    const names = new Set();
    for (const [name, key] of Object.entries(keys)) if (key && landed.has(key)) names.add(name);
    return names;
}

/**
 * What a panel last read from or wrote to each key of a group it saves together.
 *
 * A group save reads every control and used to write every key, so the first change
 * after a pull put this page's copy of the other keys back over the pulled ones. With
 * this memo the save writes only the keys whose value differs from what the page last
 * saw in storage — the one the player just changed.
 */
export class StoredValueMemo {
    constructor() {
        /** @type {Map<string, string>} storage key → stable text of the value */
        this._seen = new Map();
        /** @type {Set<string>} keys whose stored state this page has observed (read, or written) since the last clear */
        this._observed = new Set();
    }

    /**
     * Whether this page has observed what a key stores (a read that worked, or a write it made).
     * A key not observed may hold a record this page has not seen, so a grouped save leaves it alone.
     * @param {string} key - Full storage key
     * @returns {boolean}
     */
    observed(key) {
        return this._observed.has(key);
    }

    /**
     * Note that a read worked and found nothing stored under the key: any value then differs.
     * @param {string} key - Full storage key
     */
    markAbsent(key) {
        this._observed.add(key);
        this._seen.delete(key);
    }

    /**
     * Note the value a key holds in storage now.
     * @param {string} key - Full storage key
     * @param {*} value - Its value
     */
    remember(key, value) {
        this._observed.add(key);
        this._seen.set(key, stableStringify(value ?? null));
    }

    /**
     * Whether writing `value` would change what the page last saw stored under `key`.
     * A key never seen counts as changed.
     * @param {string} key - Full storage key
     * @param {*} value - The value about to be written
     * @returns {boolean}
     */
    differs(key, value) {
        return this._seen.get(key) !== stableStringify(value ?? null);
    }

    /**
     * Take back a note made for a write that then failed, so the next save tries it again. A note
     * made since, for another value, is left alone.
     * @param {string} key - Full storage key
     * @param {*} value - The value whose write failed
     */
    forget(key, value) {
        if (this._seen.get(key) === stableStringify(value ?? null)) this._seen.delete(key);
    }

    /**
     * Note a value as stored as its write starts, and take the note back if the write fails.
     *
     * Noted before the write lands, not after: a debounced write resolves only when it fires,
     * seconds later, and a save in between would otherwise write the same value again.
     * @param {string} key - Full storage key
     * @param {*} value - The value being written
     * @param {Promise<boolean|*>} write - The write; `false` or a rejection is a failure
     * @returns {Promise<void>} Settles with the write; rethrows its error
     */
    async track(key, value, write) {
        this.remember(key, value);
        let ok = false;
        try {
            ok = (await write) !== false;
        } finally {
            if (!ok) this.forget(key, value);
        }
    }

    /** Forget everything, e.g. on a character switch */
    clear() {
        this._seen.clear();
        this._observed.clear();
    }
}
