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
 * The fold for the Combat Sim budget baskets `{v, active, names, B, saved, at}`: part by part, each part (basket
 * B's pins and exclusions, each name, the open tab, each basket's saved figures) from the side whose stamp in `at`
 * is later, a tie to the incoming side. So a rename on one device and a pin in basket B on another both survive; two
 * devices changing the same part keep the later change whole. A record from a later version wins whole over an
 * older one (it may carry parts this fold does not know), and anything that is not a record is folded as
 * `mergeFieldRecord` folds it.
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
        B: [(rec) => rec.B, (out, value) => (out.B = value)],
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
