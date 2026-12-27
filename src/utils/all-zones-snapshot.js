/**
 * All-zones snapshot
 *
 * Where a finished all-zones sim run is kept, and how it is read back.
 *
 * Extracted from `combat-sim-ui.js` so the surfaces that only *read* the
 * snapshot — the profit panel comparing a dungeon to your best solo zone, the
 * pinned actions page, the planner — do not have to import the whole simulator
 * UI to get two string constants and a loader. Stateless, so the production
 * bundle split can hold a copy on each side without anything diverging.
 */

import storage from '../core/storage.js';
import { characterKey, readScoped } from './character-key.js';
import { currentBuildEntries, fromCurrentBuild, simBuild } from './script-version.js';
import { registerSyncMerge } from './sync-merge-registry.js';
import { overlayLoadoutOnWorn } from './loadout-equipment.js';
import { resolveLoadoutTalismans, talismanIdsAfterLoadout } from './talisman-bonuses.js';

/** Where a finished all-zones run is kept, for anything that ranks zones later */
export const ALL_ZONES_SNAPSHOT_KEY = 'allZonesSnapshot';

/**
 * The store it goes in.
 *
 * `combatExport` rather than a new store: it already holds what the combat sim
 * produces for other features to read, and adding an object store means a
 * database version bump every consumer pays for.
 */
export const ALL_ZONES_SNAPSHOT_STORE = 'combatExport';

/**
 * The `dataManager` event the combat sim emits once it has stored a new all-zones snapshot (a finished sweep, or
 * a re-price that was written). Readers that stay open on screen redraw from storage when they hear it.
 */
export const ALL_ZONES_SNAPSHOT_SAVED_EVENT = 'all_zones_snapshot_saved';

/**
 * Write a snapshot out, immediately.
 *
 * Immediate rather than debounced: a run people wait ten minutes for is exactly
 * the thing a reload three seconds later must not lose.
 *
 * @param {Object} snapshot - From `buildAllZonesSnapshot`
 * @returns {Promise<boolean>} Whether it was stored
 */
export async function saveAllZonesSnapshot(snapshot) {
    try {
        return await storage.setJSON(
            characterKey(ALL_ZONES_SNAPSHOT_KEY),
            { ...snapshot, scriptVersion: simBuild() },
            ALL_ZONES_SNAPSHOT_STORE,
            true
        );
    } catch (error) {
        console.error('[AllZonesSnapshot] Saving the all-zones snapshot failed:', error);
        return false;
    }
}

/**
 * Re-save a snapshot of a sweep already on screen, unless a newer one is stored.
 *
 * For a re-price: the sweep's own record is updated, but a snapshot that landed after the sweep (a sync pull
 * folds in the other device's later run) must not be replaced by this older one wearing a fresh `savedAt`.
 * The check and the write are one storage update, so a pull cannot land between them.
 *
 * @param {Object} snapshot - From `buildAllZonesSnapshot`
 * @param {number|null} sweepSavedAt - `savedAt` of the snapshot this sweep last wrote; null when unknown
 * @returns {Promise<boolean>} Whether it was stored (false: a newer snapshot is stored, or the write failed)
 */
export async function resaveAllZonesSnapshot(snapshot, sweepSavedAt) {
    try {
        const result = await storage.update(
            characterKey(ALL_ZONES_SNAPSHOT_KEY),
            (current) => {
                // Snapshots are stored as objects (`setJSON`); anything else has no readable stamp
                const stored = current && typeof current === 'object' ? current : null;
                if (Number(stored?.savedAt) > Number(sweepSavedAt)) return undefined;
                return { ...snapshot, scriptVersion: simBuild() };
            },
            ALL_ZONES_SNAPSHOT_STORE
        );
        return Boolean(result?.written);
    } catch (error) {
        console.error('[AllZonesSnapshot] Re-saving the all-zones snapshot failed:', error);
        return false;
    }
}

/**
 * The last all-zones run, if there is one.
 * @returns {Promise<Object|null>} Snapshot, or null when nothing usable is stored
 */
export async function loadAllZonesSnapshot() {
    try {
        // Discard any legacy global snapshot: a sim run against another
        // character's gear is actively misleading, so no adoption.
        const saved = await readScoped(ALL_ZONES_SNAPSHOT_KEY, ALL_ZONES_SNAPSHOT_STORE, null, { migrate: 'discard' });
        return fromCurrentBuild(saved) && Array.isArray(saved.zones) ? saved : null;
    } catch (error) {
        console.error('[AllZonesSnapshot] Reading the all-zones snapshot failed:', error);
        return null;
    }
}

/**
 * What a simulated profit left out, to be stored beside it: the drops nothing priced in full (counted as 0, or a
 * chest at its priced contents) and the
 * consumables and dungeon keys nothing priced (counted as free).
 *
 * @param {Object|null} revenue - From `calculateSimRevenue`
 * @returns {{unpricedDrops: string[], unpricedCosts: string[]}|{}} Empty when the revenue does not say, which a
 *   reader takes as "not known", never as "nothing left out". `estimatedCosts` is added, only when there are any, for
 *   the running costs priced from the game's value map alone
 */
export function unpricedFields(revenue) {
    if (!Array.isArray(revenue?.unpricedDrops)) return {};
    return {
        // A chest with some content nothing prices leaves that content out, so it is a floor as well
        unpricedDrops: [...revenue.unpricedDrops, ...(revenue.partialDrops || [])],
        unpricedCosts: [...(revenue.unpricedConsumables || []), ...(revenue.unpricedKeys || [])],
        ...(revenue.estimatedConsumables?.length ? { estimatedCosts: [...revenue.estimatedConsumables] } : {}),
    };
}

/**
 * The stored form of {@link unpricedFields} read back. A record written before the fields has none.
 * @param {Object} record - A stored zone row or single-zone rate
 * @returns {{gaps?: {unpricedDrops: string[], unpricedCosts: string[]}}} Spread into the row read out
 */
function storedGaps(record) {
    const { unpricedDrops, unpricedCosts, estimatedCosts } = record;
    if (!Array.isArray(unpricedDrops) || !Array.isArray(unpricedCosts)) return {};
    const estimated = Array.isArray(estimatedCosts) && estimatedCosts.length ? { estimatedCosts } : {};
    return { gaps: { unpricedDrops, unpricedCosts, ...estimated } };
}

/**
 * The mark in front of a simulated figure that left something out, as the Combat Sim's own tables draw it:
 * "≥" for unpriced drops (a floor), "≤" for unpriced running costs (a ceiling), "?" for both, else "~" for
 * a running cost that is only an estimate. Revenue has no costs in it, so only drops mark it.
 * @param {{unpricedDrops?: string[], unpricedCosts?: string[], estimatedCosts?: string[]}|undefined} gaps - Undefined when not known
 * @param {{revenue?: boolean}} [options] - The figure is gross revenue
 * @returns {string} '≥ ', '≤ ', '? ', '~' or ''
 */
export function gapMark(gaps, { revenue = false } = {}) {
    const drops = Boolean(gaps?.unpricedDrops?.length);
    const costs = !revenue && Boolean(gaps?.unpricedCosts?.length);
    if (drops && costs) return '? ';
    if (drops) return '≥ ';
    if (costs) return '≤ ';
    return !revenue && gaps?.estimatedCosts?.length ? '~' : '';
}

/**
 * The same, in words, for a tooltip.
 * @param {{unpricedDrops?: string[], unpricedCosts?: string[], estimatedCosts?: string[]}|undefined} gaps - Undefined when not known
 * @param {{revenue?: boolean}} [options] - The figure is gross revenue
 * @returns {string} A sentence, or '' when nothing was left out
 */
export function gapSentence(gaps, { revenue = false } = {}) {
    if (!gaps) return 'Whether any item had no price is not known for this simulation.';
    const names = (hrids) => hrids.map((hrid) => String(hrid).split('/').pop().replace(/_/g, ' ')).join(', ');
    const parts = [];
    if (gaps.unpricedDrops?.length)
        parts.push(`No full price for ${names(gaps.unpricedDrops)}: what has none counts as 0.`);
    if (!revenue && gaps.unpricedCosts?.length) {
        parts.push(`No price for ${names(gaps.unpricedCosts)}: running costs counted as free.`);
    }
    if (!revenue && gaps.estimatedCosts?.length) {
        parts.push(`No listing for ${names(gaps.estimatedCosts)}: that running cost is an estimate.`);
    }
    return parts.join(' ');
}

/**
 * The snapshot's row for one particular zone at one particular tier.
 *
 * For the surfaces that compare a *measured* run against what the sim promised
 * for the same place — same shape as {@link bestSoloZone} so a caller can hold
 * either. Tiers must match exactly, with an unstated tier read as 0 on both
 * sides: tier 2 of a zone is a different fight from tier 0, and quoting one
 * against a run in the other would be a comparison of nothing. A row without a
 * finite `profitPerHour` is no answer, not an answer of zero.
 *
 * `encountersPerHour` and `loadout` are the same kind of answer. Snapshots are
 * persisted per character and runs written by earlier builds carry neither, so
 * both read as `null` when absent — never as a rate of zero, which would tell a
 * caller a fight takes forever, and never as a loadout that matches nothing.
 * A caller wanting a duration must check for `null` and say it has no reading.
 *
 * @param {Object|null} snapshot - From {@link loadAllZonesSnapshot}
 * @param {string} zoneHrid - The zone being measured, e.g. `/actions/combat/fly`
 * @param {number} [difficultyTier] - Its difficulty tier
 * @returns {{zoneName: string, zoneHrid: string, difficultyTier: number,
 *   profitPerHour: number, revenuePerHour: number|null, xpPerHour: number|null,
 *   encountersPerHour: number|null, savedAt: number|null, fingerprint: string|null,
 *   loadout: {source: string, name: string|null}|null}|null}
 *   The row, or null when the snapshot has none
 */
export function zoneFromSnapshot(snapshot, zoneHrid, difficultyTier = 0) {
    if (!zoneHrid) return null;

    const zones = Array.isArray(snapshot?.zones) ? snapshot.zones : [];
    const zone = zones.find(
        (entry) => entry?.zoneHrid === zoneHrid && (entry.difficultyTier ?? 0) === (difficultyTier ?? 0)
    );
    if (!zone || !Number.isFinite(zone.profitPerHour)) return null;

    return {
        zoneName: zone.zoneName || zone.zoneHrid,
        zoneHrid: zone.zoneHrid,
        difficultyTier: zone.difficultyTier ?? 0,
        profitPerHour: zone.profitPerHour,
        ...storedGaps(zone),
        // The gross the zone's drops fetch after sale tax, before consumables. A run written
        // before the field has none, and null is the answer — never the net figure standing in
        // for it, which would quote a profit under a revenue label.
        revenuePerHour: Number.isFinite(zone.revenuePerHour) ? zone.revenuePerHour : null,
        xpPerHour: Number.isFinite(zone.xpPerHour) ? zone.xpPerHour : null,
        // A rate of zero would read as "this fight never ends"; a run that
        // predates the field has no reading at all, and says so
        encountersPerHour:
            Number.isFinite(zone.encountersPerHour) && zone.encountersPerHour > 0 ? zone.encountersPerHour : null,
        savedAt: snapshot.savedAt ?? null,
        fingerprint: snapshot.fingerprint ?? null,
        loadout: snapshotLoadout(snapshot),
    };
}

/**
 * How many players a stored run was simulated with, if it recorded it.
 *
 * The other half of a Bestiary projection off a stored run. `simResult.deaths`
 * is a party-wide body count, so the credit a run earns *you* is divided by the
 * party (see `bestiary.js`'s `creditsPerKill`), and a snapshot written before
 * this field existed cannot say what to divide by. Null is that answer, never 1
 * standing in for it: 1 would silently quote a three-player run's kills as if
 * they were all yours, which is the bug this field exists to prevent. A caller
 * with a null hands it to `resolvePartySize` along with the player's configured
 * fallback.
 *
 * @param {Object|null} snapshot - From {@link loadAllZonesSnapshot}
 * @returns {number|null} The recorded party size, or null when the run predates the field
 */
export function snapshotPartySize(snapshot) {
    const size = Math.floor(Number(snapshot?.partySize));
    return Number.isFinite(size) && size >= 1 ? size : null;
}

/**
 * The gear a stored run was configured from, or nothing if it did not say.
 *
 * The provenance half of a stored rate, following the precedent in
 * `features/planner/combat-rates.js`: a figure taken in the past is quoted with
 * its age (`savedAt`) and with enough about the gear for a reader to decide
 * whether it still applies. An all-zones run has no `characterLoadoutID` to
 * record — the simulator is configured from the editor's DTOs or from what the
 * character is wearing, and the editor only remembers the loadout it applied by
 * name — so what is stored is `{source, name}`: whether
 * the run came from a named loadout, from a hand-edited editor, or from worn
 * gear, and which loadout it started from when there was one.
 *
 * The consequence for a reader is worth stating plainly: with `source:
 * 'loadout'` a name can be compared against the loadout a queued action names,
 * and a mismatch means the rate is for other gear. With `'editor'`, `'worn'` or
 * a missing field there is no name to compare, and the only gear evidence is
 * `fingerprint` — which is opaque and produced inside the simulator bundle, so
 * a reader outside it can tell that two runs differ but not whether a run
 * matches any particular loadout.
 *
 * @param {Object|null} snapshot - From {@link loadAllZonesSnapshot}
 * @returns {{source: string, name: string|null}|null} Provenance, or null when
 *   the snapshot predates the field
 */
export function snapshotLoadout(snapshot) {
    const loadout = snapshot?.loadout;
    if (!loadout || typeof loadout !== 'object') return null;
    return { source: loadout.source || 'unknown', name: loadout.name || null };
}

/**
 * The snapshot's most profitable zone, dungeons excluded.
 *
 * The comparison this feeds is "what would my time earn solo instead", and a
 * dungeon is not an *instead* — it is the thing being compared. Exclusion is by
 * the caller's predicate because game data lives with the caller; a zone the
 * predicate cannot classify is kept, since most zones are not dungeons.
 *
 * @param {Object|null} snapshot - From {@link loadAllZonesSnapshot}
 * @param {Object} [options] - `{isDungeonZone}`
 * @param {Function} [options.isDungeonZone] - `(zoneHrid) => boolean`
 * @returns {{zoneName: string, zoneHrid: string, difficultyTier: number,
 *   profitPerHour: number, savedAt: number|null, fingerprint: string|null, failedCount: number}|null}
 */
export function bestSoloZone(snapshot, { isDungeonZone } = {}) {
    const zones = Array.isArray(snapshot?.zones) ? snapshot.zones : [];
    let best = null;

    for (const zone of zones) {
        if (!Number.isFinite(zone?.profitPerHour)) continue;
        if (typeof isDungeonZone === 'function' && isDungeonZone(zone.zoneHrid) === true) continue;
        if (!best || zone.profitPerHour > best.profitPerHour) best = zone;
    }
    if (!best) return null;

    return {
        zoneName: best.zoneName || best.zoneHrid,
        zoneHrid: best.zoneHrid,
        difficultyTier: best.difficultyTier ?? 0,
        profitPerHour: best.profitPerHour,
        ...storedGaps(best),
        savedAt: snapshot.savedAt ?? null,
        fingerprint: snapshot.fingerprint ?? null,
        // A zone that failed to simulate may have been the better one, so "best" is only best of those that ran
        failedCount: (snapshot.failedZones || []).filter(
            (failed) => typeof isDungeonZone !== 'function' || isDungeonZone(failed.zoneHrid) !== true
        ).length,
    };
}

// ---------------------------------------------------------------------------
// Single-zone rates
//
// A zone simulated on its own, in one particular loadout, from a queued fight's
// "sim 24h" button. Kept apart from the all-zones snapshot on purpose: that
// snapshot is one run in one set of gear, and its `loadout` and `fingerprint`
// describe every row in it. Writing a zone simulated in other gear into it
// would put two runs under one label, and every reader of the snapshot — the
// ranked list, the planner, the dungeon board — would quote the mixed figure
// as the run it says it is. Merging only when the gear matched was rejected
// too: the snapshot's gear evidence is a loadout *name* and an opaque
// fingerprint made inside the simulator, so "matches" cannot be decided
// honestly from here, and a merged row would still carry the other run's age.
//
// So: one small map per character, keyed by zone, tier and the server's
// loadout id (the id every queued action carries, so a row finds its own rate
// without comparing names). Each entry states its own age, hours and gear.
// ---------------------------------------------------------------------------

/** Where single-zone rates are kept, per character, in the same store as the snapshot */
export const ZONE_SIM_RATES_KEY = 'zoneSimRates';

/** How many single-zone rates are kept; the oldest go first */
export const ZONE_SIM_RATES_LIMIT = 100;

/**
 * The key one zone, tier and loadout is filed under.
 * @param {string} zoneHrid - e.g. `/actions/combat/fly`
 * @param {number} [difficultyTier=0] - Its tier
 * @param {number|string} [loadoutId=0] - The server's loadout id; 0 for "no loadout" (worn gear)
 * @returns {string} The key
 */
export function zoneSimRateKey(zoneHrid, difficultyTier = 0, loadoutId = 0) {
    return `${zoneHrid}|${Number(difficultyTier) || 0}|${String(loadoutId || 0)}`;
}

/** Whether a worn piece has any combat figure; an item the data does not describe is assumed to */
function canAffectAFight(item, itemDetailMap) {
    const detail = itemDetailMap?.[item?.itemHrid]?.equipmentDetail;
    if (!detail) return true;
    const has = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));
    return [detail.combatStats, detail.combatEnhancementBonuses].some((stats) => Object.values(stats || {}).some(has));
}

/**
 * The gear and talismans a queued fight's loadout is fought in, for {@link loadoutSignature}: the loadout's pieces
 * and talismans over what is worn and slotted now, without the worn pieces it does not name that do nothing in a
 * fight (tools, skilling-only gear).
 * Both the simulation and the queue row that checks it must read it this way.
 *
 * @param {Object} snapshot - A loadout of the current character
 * @param {Array<Object>} pieces - Its resolved equipment
 * @param {Object} state
 * @param {Map|null|undefined} state.worn - `dataManager.getEquipment()`
 * @param {Array<Object>|undefined} state.slotted - `dataManager.getSlottedTalismans()`
 * @param {Array<Object>|undefined} state.owned - `dataManager.getCharacterTalismans()`
 * @param {Object} [state.itemDetailMap]
 * @returns {{equipment: Array<Object>, talismans: Array<Object>}}
 */
export function fightKitOf(snapshot, pieces, { worn, slotted, owned, itemDetailMap }) {
    const named = new Set((pieces || []).map((piece) => piece.itemLocationHrid));
    const equipment = [...overlayLoadoutOnWorn(worn, pieces || [], itemDetailMap)]
        .filter(
            ([slot, item]) =>
                named.has(slot) || (!String(slot).endsWith('_tool') && canAffectAFight(item, itemDetailMap))
        )
        .map(([, item]) => item);
    const talismans = resolveLoadoutTalismans(talismanIdsAfterLoadout(snapshot?.talismanIdMap, slotted), owned);
    return { equipment, talismans };
}

/**
 * A comparable signature of what a stored loadout puts on and uses.
 *
 * Taken when a single-zone run starts and again when its rate is read, so a
 * loadout edited in between is caught: same id, different gear, and the rate
 * says so. Equipment includes enhancement levels because two copies of the
 * same item at different levels are materially different combat loadouts. A
 * caller with a "highest owned" loadout must pass the resolved equipment the
 * loadout would equip now rather than the snapshot's possibly stale levels.
 * Ability and consumable order and their equipped triggers are included: the
 * simulator tries them in order, and a different trigger changes when they run.
 * The v2 prefix keeps older signatures, which did not cover these changes,
 * from certifying that an unchanged item list still describes the same run.
 *
 * @param {Object|null} snapshot - A loadout snapshot (`equipment`, `abilities`, `food`, `drinks`)
 * @param {Array<Object>|null} [resolvedEquipment] - Equipment with the enhancement levels actually equipped
 * @param {Array<Object>|null} [talismans] - The loadout's resolved talismans (slot and lines). Part of the
 *   signature only when there are some, so a character without any keeps the signatures it already stored
 * @returns {string|null} The signature, or null with no snapshot
 */
export function loadoutSignature(snapshot, resolvedEquipment = snapshot?.equipment, talismans = null) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    // Match applyLoadoutSnapshotToDTO: only equipped entries use a trigger,
    // missing triggers mean the item's defaults, and [] means no conditions.
    const triggerMap = {
        ...(snapshot.abilityCombatTriggersMap || {}),
        ...(snapshot.consumableCombatTriggersMap || {}),
    };
    const entrySignature = (hrid) => {
        if (!hrid) return null;
        const raw = triggerMap[hrid];
        const triggers = Array.isArray(raw)
            ? raw.map((trigger) => [
                  trigger.dependencyHrid,
                  trigger.conditionHrid,
                  trigger.comparatorHrid,
                  trigger.value || 0,
              ])
            : null;
        return [hrid, triggers];
    };
    const equipment = (Array.isArray(resolvedEquipment) ? resolvedEquipment : [])
        .map((entry) => {
            if (!entry?.itemHrid) return '';
            const level = Number(entry.enhancementLevel);
            return `${entry.itemHrid}@${Number.isFinite(level) ? level : 0}`;
        })
        .filter(Boolean)
        .sort()
        .join(',');
    const abilities = (Array.isArray(snapshot.abilities) ? snapshot.abilities : [])
        .filter((entry) => entry?.abilityHrid)
        .map((entry) => entrySignature(entry.abilityHrid));
    const consumables = (list) => Array.from({ length: 3 }, (_, index) => entrySignature(list?.[index]?.itemHrid));
    const parts = [equipment, abilities, consumables(snapshot.food), consumables(snapshot.drinks)];
    const worn = (Array.isArray(talismans) ? talismans : [])
        .map((t) => [t?.slotIndex, (t?.modifiers || []).map((m) => `${m.hrid}@${m.grade}`)])
        .sort((x, y) => (x[0] || 0) - (y[0] || 0));
    if (worn.length > 0) parts.push(worn);
    return `v2:${JSON.stringify(parts)}`;
}

/**
 * Every single-zone rate stored for the character now logged in.
 * @returns {Promise<Object>} `{[key]: entry}`, empty when there are none
 */
export async function loadZoneSimRates() {
    try {
        const saved = await storage.getJSON(characterKey(ZONE_SIM_RATES_KEY), ALL_ZONES_SNAPSHOT_STORE, null);
        return saved && typeof saved.rates === 'object' && saved.rates !== null ? currentBuildEntries(saved.rates) : {};
    } catch (error) {
        console.error('[AllZonesSnapshot] Reading single-zone rates failed:', error);
        return {};
    }
}

/**
 * Store one single-zone rate, replacing any for the same zone, tier and loadout.
 *
 * The storage key is passed in, resolved when the run *started*: a run takes
 * a while, and a character switch inside it must not file one character's rate
 * under another's key.
 *
 * @param {string} storageKey - `characterKey(ZONE_SIM_RATES_KEY)` captured before the run
 * @param {Object} entry - `{zoneHrid, difficultyTier, loadoutId, encountersPerHour, savedAt, ...}`
 * @returns {Promise<boolean>} Whether it was stored
 */
export async function saveZoneSimRate(storageKey, entry) {
    try {
        if (!storageKey || !entry?.zoneHrid) return false;
        const stamped = { ...entry, scriptVersion: simBuild() };
        // One transaction against the newest value, a queued write included: a read and then a
        // separate write would put back a copy older than a sync pull that landed in between
        const result = await storage.update(
            storageKey,
            (current) => {
                const saved = storage.parseJSON(current ?? null, storageKey, null);
                const rates = {
                    ...(saved && typeof saved.rates === 'object' && saved.rates !== null ? saved.rates : {}),
                };
                rates[zoneSimRateKey(entry.zoneHrid, entry.difficultyTier, entry.loadoutId)] = stamped;
                const keys = Object.keys(rates);
                if (keys.length > ZONE_SIM_RATES_LIMIT) {
                    keys.sort((a, b) => (rates[a]?.savedAt || 0) - (rates[b]?.savedAt || 0));
                    for (const key of keys.slice(0, keys.length - ZONE_SIM_RATES_LIMIT)) delete rates[key];
                }
                return { version: 1, rates };
            },
            ALL_ZONES_SNAPSHOT_STORE
        );
        return Boolean(result);
    } catch (error) {
        console.error('[AllZonesSnapshot] Saving a single-zone rate failed:', error);
        return false;
    }
}

/**
 * Fold two devices' single-zone rate records `{version, rates}` for a sync.
 *
 * Each rate is filed under its zone, tier and loadout and says when it was saved, so the
 * two maps are joined: an entry only one side has is kept, the later save wins one both
 * have (a tie goes to the incoming side), and the oldest go first past
 * {@link ZONE_SIM_RATES_LIMIT}, as `saveZoneSimRate` trims. Nothing removes a rate but
 * that cap, so a join cannot bring back one that was taken out on purpose.
 * @param {*} local - This device's stored value (an object, or JSON text from an old write)
 * @param {*} incoming - The other side's value
 * @returns {*} The joined record, or whichever side is readable
 */
export function mergeZoneSimRates(local, incoming) {
    const read = (value) => {
        let parsed = value;
        if (typeof value === 'string') {
            try {
                parsed = JSON.parse(value);
            } catch {
                return null;
            }
        }
        return parsed && typeof parsed === 'object' && parsed.rates && typeof parsed.rates === 'object'
            ? parsed.rates
            : null;
    };
    const mine = read(local);
    const theirs = read(incoming);
    if (!theirs) return mine ? local : incoming;
    if (!mine) return incoming;
    const rates = { ...mine };
    for (const [key, entry] of Object.entries(theirs)) {
        if (!(Number(rates[key]?.savedAt) > Number(entry?.savedAt))) rates[key] = entry;
    }
    const keys = Object.keys(rates);
    if (keys.length > ZONE_SIM_RATES_LIMIT) {
        keys.sort((a, b) => (rates[a]?.savedAt || 0) - (rates[b]?.savedAt || 0));
        for (const key of keys.slice(0, keys.length - ZONE_SIM_RATES_LIMIT)) delete rates[key];
    }
    return { version: 1, rates };
}

// Live-safe: `loadZoneSimRates` reads storage every time it is asked (the queue display polls it), and
// `saveZoneSimRate` folds into what is stored rather than writing a copy it holds
registerSyncMerge({
    store: ALL_ZONES_SNAPSHOT_STORE,
    base: ZONE_SIM_RATES_KEY,
    merge: mergeZoneSimRates,
    label: 'Single-zone sim rates',
    liveSafe: true,
});

// ---------------------------------------------------------------------------
// Sync folds for the snapshot and the consumable rates
//
// All three records are simulator OUTPUTS stamped with `savedAt` (when the run finished) and
// `scriptVersion` (the build that produced them; a reader refuses another build's). A fold
// cannot mix the rows of two runs: the snapshot's gear evidence, hours and party size describe
// the whole run (see the note above `ZONE_SIM_RATES_KEY`). So the unit that is chosen between
// is a whole record, the newer `savedAt` winning and a tie going to the incoming side; the
// by-zone consumable map is the exception, since each entry in it is its own run and says
// when it was saved. A record the running build would refuse never beats one it would accept.
// ---------------------------------------------------------------------------

/** Where the last run's per-hour consumable use is kept, per character, in the same store */
export const SIM_CONSUMABLE_RATES_KEY = 'simConsumableRates';

/** Where each zone's per-hour consumable use is kept, per character, in the same store */
export const SIM_CONSUMABLE_RATES_BY_ZONE_KEY = 'simConsumableRatesByZone';

/**
 * Store one zone's consumable rates into the by-zone map, as one storage update.
 *
 * The zone is merged into whatever is stored when the write happens (a queued write included), so
 * a sync pull that landed after the caller decided to save cannot lose the other device's zones.
 * The key is passed in, resolved before any await, so a character switch cannot redirect the write.
 *
 * @param {string} storageKey - `characterKey(SIM_CONSUMABLE_RATES_BY_ZONE_KEY)` resolved by the caller
 * @param {string} zoneKey - `"zone|tier"`
 * @param {Object} record - This run's rate record
 * @returns {Promise<boolean>} Whether it was stored
 */
export async function saveSimConsumableRateForZone(storageKey, zoneKey, record) {
    try {
        if (!storageKey || !zoneKey) return false;
        const result = await storage.update(
            storageKey,
            (current) => {
                const saved = storage.parseJSON(current ?? null, storageKey, null);
                const map = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
                return { ...map, [zoneKey]: record };
            },
            ALL_ZONES_SNAPSHOT_STORE
        );
        return Boolean(result);
    } catch (error) {
        console.error('[AllZonesSnapshot] Saving a zone consumable rate failed:', error);
        return false;
    }
}

/**
 * Pick one of two whole run records: the readable one, the one this build wrote, then the later save.
 * @param {*} local - This device's record
 * @param {*} incoming - The other side's record
 * @returns {*} One of the two, unchanged
 */
function newerRunRecord(local, incoming) {
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isRecord(incoming)) return isRecord(local) ? local : incoming;
    if (!isRecord(local)) return incoming;
    const mine = fromCurrentBuild(local);
    const theirs = fromCurrentBuild(incoming);
    if (mine !== theirs) return mine ? local : incoming;
    return Number(local.savedAt) > Number(incoming.savedAt) ? local : incoming;
}

/**
 * Fold two devices' all-zones snapshots for a sync: the later run, whole.
 * @param {*} local - This device's stored snapshot
 * @param {*} incoming - The other side's snapshot
 * @returns {*} One of the two
 */
export function mergeAllZonesSnapshot(local, incoming) {
    return newerRunRecord(local, incoming);
}

/**
 * Fold two devices' last-run consumable rates for a sync: the later run, whole.
 * @param {*} local - This device's stored record
 * @param {*} incoming - The other side's record
 * @returns {*} One of the two
 */
export function mergeSimConsumableRates(local, incoming) {
    return newerRunRecord(local, incoming);
}

/**
 * Fold two devices' by-zone consumable rates for a sync: the union of the zones, the later run
 * winning a zone both have. A zone's entry is only ever replaced by another run of that zone,
 * so the join cannot bring back one that was taken out on purpose.
 * @param {*} local - This device's stored map `{ "zone|tier": record }`
 * @param {*} incoming - The other side's map
 * @returns {*} The joined map, or whichever side is a map
 */
export function mergeSimConsumableRatesByZone(local, incoming) {
    const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isMap(incoming)) return isMap(local) ? local : incoming;
    if (!isMap(local)) return incoming;
    const joined = { ...local };
    for (const [key, entry] of Object.entries(incoming)) {
        joined[key] = key in joined ? newerRunRecord(joined[key], entry) : entry;
    }
    return joined;
}

// Live-safe: the readers either read storage when asked (`loadAllZonesSnapshot`) or keep a cache that
// drops it when a pull announces these keys (`onSyncPullApplied`: the combat profit panel's solo-zone
// cache, the queue display's snapshot cache, the sim panels, and the Consumables panel's in-memory sim
// rates, which re-read while it is open and otherwise on its next show), and the sweep's own writers
// (`saveAllZonesSnapshot`, `_persistConsumableRates`) write a fresh run, which is the newest by construction
registerSyncMerge({
    store: ALL_ZONES_SNAPSHOT_STORE,
    base: ALL_ZONES_SNAPSHOT_KEY,
    merge: mergeAllZonesSnapshot,
    label: 'All-zones sim snapshot',
    liveSafe: true,
});
registerSyncMerge({
    store: ALL_ZONES_SNAPSHOT_STORE,
    base: SIM_CONSUMABLE_RATES_KEY,
    merge: mergeSimConsumableRates,
    label: 'Sim consumable rates',
    liveSafe: true,
});
registerSyncMerge({
    store: ALL_ZONES_SNAPSHOT_STORE,
    base: SIM_CONSUMABLE_RATES_BY_ZONE_KEY,
    merge: mergeSimConsumableRatesByZone,
    label: 'Sim consumable rates by zone',
    liveSafe: true,
});

/**
 * How many players a stored single-zone rate was simulated with, if it recorded it.
 *
 * The same reading as {@link snapshotPartySize}, for the single-zone rate
 * store instead of the all-zones snapshot: a rate saved before this field
 * existed cannot say what to divide a Bestiary projection by, and null is
 * that answer, never 1 standing in for it.
 *
 * @param {Object|null} entry - A stored single-zone rate entry (e.g. from {@link zoneSimRateFor})
 * @returns {number|null} The recorded party size, or null when the entry predates the field
 */
export function zoneSimRatePartySize(entry) {
    const size = Math.floor(Number(entry?.partySize));
    return Number.isFinite(size) && size >= 1 ? size : null;
}

/**
 * The stored single-zone rate for one zone, tier and loadout, if it is usable.
 *
 * Same rule as {@link zoneFromSnapshot}: a missing or non-positive rate is no
 * answer, never a rate of zero.
 *
 * @param {Object|null} rates - From {@link loadZoneSimRates}
 * @param {string} zoneHrid - The zone
 * @param {number} [difficultyTier=0] - Its tier
 * @param {number|string} [loadoutId=0] - The loadout the fight uses
 * @returns {{zoneHrid: string, difficultyTier: number, loadoutId: string, loadoutName: string|null,
 *   signature: string|null, encountersPerHour: number, profitPerHour: number|null,
 *   revenuePerHour: number|null, xpPerHour: number|null, hours: number|null,
 *   savedAt: number|null}|null}
 */
export function zoneSimRateFor(rates, zoneHrid, difficultyTier = 0, loadoutId = 0) {
    if (!rates || !zoneHrid) return null;
    const entry = rates[zoneSimRateKey(zoneHrid, difficultyTier, loadoutId)];
    if (!entry || !(Number.isFinite(entry.encountersPerHour) && entry.encountersPerHour > 0)) return null;
    const finite = (value) => (Number.isFinite(value) ? value : null);
    return {
        zoneHrid: entry.zoneHrid,
        difficultyTier: Number(entry.difficultyTier) || 0,
        loadoutId: String(entry.loadoutId || 0),
        loadoutName: entry.loadoutName || null,
        signature: entry.signature ?? null,
        encountersPerHour: entry.encountersPerHour,
        profitPerHour: finite(entry.profitPerHour),
        ...storedGaps(entry),
        // As in `zoneFromSnapshot`: absent in a rate stored before the field, and null rather
        // than the net figure
        revenuePerHour: finite(entry.revenuePerHour),
        xpPerHour: finite(entry.xpPerHour),
        hours: finite(entry.hours),
        savedAt: finite(entry.savedAt),
    };
}
