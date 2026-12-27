/**
 * Loadout Snapshot
 *
 * Listens for `loadouts_updated` WebSocket messages to capture all loadout configurations
 * (equipment, abilities, consumables, enhancement levels) in real time.
 *
 * Stored snapshots are used by profit calculators to apply the correct tool/equipment
 * bonuses for a skill even when that loadout is not currently equipped.
 *
 * Skill matching: the loadout's actionTypeHrid (e.g. "/action_types/brewing") is compared
 * to the action type of the profit calculation. An "All Skills" loadout (empty actionTypeHrid)
 * is used as a fallback for skilling when no skill-specific default is found; combat never uses it.
 *
 * Priority (as the game's Start picker): skill default > all skills default > null (the gear worn now).
 * Combat: the combat default > null. A loadout that is not a default is never picked.
 */

import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import storage from '../../core/storage.js';
import { webSocketHook as sharedWebSocketHook } from '../../utils/bundle-bridge.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import {
    parseWearable,
    highestOwnedEnhancements,
    resolveEnhancementLevel,
    overlayLoadoutOnWorn,
} from '../../utils/loadout-equipment.js';
import {
    attachTalismanBonuses,
    computeLoadoutTalismanBonuses,
    talismanIdsAfterLoadout,
} from '../../utils/talisman-bonuses.js';

// Re-exported for this module's own existing callers and tests. New code
// wanting these pure helpers (e.g. a market-bundle tooltip) should import
// them from '../../utils/loadout-equipment.js' directly, rather than reaching
// into this module and pulling in its snapshot store and WebSocket
// subscription across a bundle boundary.
export { highestOwnedEnhancements, resolveEnhancementLevel };

const COMBAT_ACTION_TYPE = '/action_types/combat';
const STORAGE_KEY_PREFIX = 'loadout_snapshots';

/**
 * How long a caller waiting on the store will wait before giving up on it.
 *
 * The store only loads if the Loadout Snapshots feature is switched on; with it
 * off, nothing ever marks it ready. A wait that could never end would leave
 * every consumer gated on it permanently, so the deadline marks the store ready
 * anyway and the callers fall back to the pre-flag behaviour (whatever
 * `snapshots` holds, empty or not).
 */
const SNAPSHOT_READY_TIMEOUT_MS = 5000;

/**
 * Returns the active WebSocket hook instance.
 * In the multi-bundle production build each library bundles its own copy of websocket.js,
 * but only the Core library's instance has install() called on it.
 * Prefer window.Toolasha.Core.webSocketHook so listeners actually receive messages.
 * Falls back to the bundled copy for the dev standalone build (single bundle, one instance).
 */
function getWebSocketHook() {
    return sharedWebSocketHook() || webSocketHook;
}

/**
 * Get character-scoped storage key.
 * @returns {string}
 */
function getStorageKey() {
    const charId = dataManager.getCurrentCharacterId() || 'default';
    return `${STORAGE_KEY_PREFIX}_${charId}`;
}

/**
 * Convert a server loadout object into our snapshot format.
 * @param {Object} loadout - A loadout entry from characterLoadoutMap
 * @param {string} id - The server's own characterLoadoutID (the map key this
 *   loadout arrived under) — carried onto the snapshot itself so a caller that
 *   only has `getAllSnapshots()`'s flat array (not `this.snapshots`'s keys)
 *   can still identify one persistently, e.g. across a reorder or a deletion
 *   elsewhere that would otherwise shift its position in that array.
 * @returns {Object} snapshot
 */
function buildSnapshot(loadout, id) {
    // Parse equipment from wearableMap
    const equipment = [];
    for (const [locationHrid, hash] of Object.entries(loadout.wearableMap || {})) {
        const parsed = parseWearable(locationHrid, hash);
        if (parsed) equipment.push(parsed);
    }

    // Parse drinks
    const drinks = (loadout.drinkItemHrids || []).map((hrid) => ({
        itemHrid: hrid || '',
    }));

    // Parse food
    const food = (loadout.foodItemHrids || []).map((hrid) => ({
        itemHrid: hrid || '',
    }));

    // Parse abilities
    const abilities = [];
    for (const [slot, hrid] of Object.entries(loadout.abilityMap || {})) {
        if (hrid) abilities.push({ abilityHrid: hrid, slot: parseInt(slot, 10) });
    }

    // Only a server with talismans sends the map; omit it elsewhere rather than store an empty one
    const talismanFields =
        loadout.talismanIdMap && typeof loadout.talismanIdMap === 'object'
            ? { talismanIdMap: loadout.talismanIdMap }
            : {};

    return {
        id,
        name: loadout.name,
        actionTypeHrid: loadout.actionTypeHrid || '',
        isDefault: !!loadout.isDefault,
        useExactEnhancement: loadout.useExactEnhancement ?? false,
        ordinal: loadout.ordinal || 0,
        equipment,
        abilities,
        food,
        drinks,
        abilityCombatTriggersMap: loadout.abilityCombatTriggersMap || {},
        consumableCombatTriggersMap: loadout.consumableCombatTriggersMap || {},
        ...talismanFields,
        savedAt: Date.now(),
    };
}

/**
 * What a snapshot says, for telling a real change from a re-save: not when it was saved, and not the level of a
 * "highest owned" item, which is resolved when read and which `updateEnhancementLevel` moves in the stored copy.
 * @param {Object} snapshots - { [characterLoadoutID]: snapshot }
 * @returns {string}
 */
function snapshotsFingerprint(snapshots) {
    const entries = Object.keys(snapshots)
        .sort()
        .map((id) => {
            const { savedAt: _savedAt, equipment = [], ...rest } = snapshots[id];
            const worn = equipment
                .map((equip) => ({
                    ...equip,
                    enhancementLevel: rest.useExactEnhancement ? equip.enhancementLevel : null,
                }))
                .sort((a, b) => String(a.itemLocationHrid).localeCompare(String(b.itemLocationHrid)));
            return [id, rest, worn];
        });
    return JSON.stringify(entries);
}

/**
 * What the loadouts put on for a calculation: gear, teas, talismans, and which one is the default. A rename, a new
 * order, abilities, food and triggers price nothing, and neither does the server sending the same loadouts again.
 * The level of a "highest owned" item is left out as in {@link snapshotsFingerprint}.
 * @param {Object} snapshots - { [characterLoadoutID]: snapshot }
 * @returns {string} '[]' for none
 */
function wornSignature(snapshots) {
    const entries = Object.keys(snapshots)
        .sort()
        .map((id) => {
            const { actionTypeHrid, isDefault, useExactEnhancement, equipment, drinks, talismanIdMap } = snapshots[id];
            const worn = (equipment || [])
                .map((e) => [e.itemLocationHrid, e.itemHrid, useExactEnhancement ? e.enhancementLevel : null].join('|'))
                .sort();
            const teas = (drinks || []).map((drink) => drink?.itemHrid || '');
            const talismans = Object.entries(talismanIdMap || {}).sort(([a], [b]) => a.localeCompare(b));
            return [id, actionTypeHrid || '', !!isDefault, !!useExactEnhancement, worn, teas, talismans];
        });
    return JSON.stringify(entries);
}

class LoadoutSnapshot {
    constructor() {
        // `wornSignature` of the loadouts the buff state version last counted
        this._notedWorn = wornSignature({});
        this.snapshots = {}; // In-memory cache: { [characterLoadoutID]: snapshot }, name inside
        this.characterInitializedHandler = null;
        this.updateListeners = [];
        this.isInitialized = false;
        // Whether `snapshots` has been filled from its sources yet — storage
        // (IndexedDB, asynchronous) or a `loadouts_updated` message. An empty
        // `snapshots` says nothing on its own: before the load resolves it is
        // indistinguishable from a character with no loadouts at all, and a
        // consumer that cannot tell the two apart silently simulates the wrong
        // gear. Teardown resets readiness before the next character's data loads.
        this.snapshotsReady = false;
        this._readyWaiters = [];

        // No WebSocket subscription here. This module is inlined into every
        // production bundle, but only the combat bundle's copy is ever read
        // (directly or through the bundle bridge) — a constructor-time
        // subscription had all six copies rebuilding their private caches on
        // every loadouts_updated message, five of which nothing ever read.
        // The copy that gets used subscribes on its first actual access.
        this.loadoutsUpdatedHandler = null;
    }

    /**
     * Attach the `loadouts_updated` handler to the shared WebSocket hook, once.
     *
     * Called from every public entry point rather than the constructor, so only
     * a copy something actually reads (or initializes) pays for a live cache.
     * disable() clears the handler; the next access re-subscribes.
     * @private
     */
    _ensureSubscribed() {
        if (this.loadoutsUpdatedHandler) return;
        this.loadoutsUpdatedHandler = (data, context) => this._onLoadoutsUpdated(data, context);
        getWebSocketHook().on('loadouts_updated', this.loadoutsUpdatedHandler);
    }

    /**
     * Register a callback to be called whenever snapshots are updated.
     * @param {Function} fn
     */
    onUpdate(fn) {
        this._ensureSubscribed();
        this.updateListeners.push(fn);
    }

    /**
     * Remove a previously registered update callback.
     * @param {Function} fn
     */
    offUpdate(fn) {
        this.updateListeners = this.updateListeners.filter((l) => l !== fn);
    }

    _emitUpdate() {
        // One listener failing must not stop the others, nor `initialize()`, which now reaches this at login
        for (const fn of this.updateListeners) {
            try {
                fn();
            } catch (error) {
                console.error('[LoadoutSnapshot] Update listener failed:', error);
            }
        }
    }

    /**
     * Move the buff state version when the loadouts now put on something else. Costs priced with a saved loadout's
     * teas and gear are kept under that version, and an edited loadout or another default changes neither the worn
     * equipment nor the drink slots that otherwise move it. Called after every replacement of `snapshots`, before
     * the listeners run; a bump re-prices net worth and the badges, so the same loadouts again do nothing.
     * @private
     */
    _noteWorn() {
        const signature = wornSignature(this.snapshots);
        if (signature === this._notedWorn) return;
        this._notedWorn = signature;
        dataManager.noteLoadoutsChanged?.();
    }

    /**
     * Declare the store loaded, and release anything waiting on it.
     * @private
     */
    _markReady() {
        if (this.snapshotsReady) return;
        this.snapshotsReady = true;
        const waiters = this._readyWaiters;
        this._readyWaiters = [];
        for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.resolve(true);
        }
    }

    /**
     * Resolves once the store has been filled from storage (or from a
     * `loadouts_updated` message), so a caller that would otherwise read an
     * empty `snapshots` as "this character has no loadouts" can wait for the
     * real answer.
     *
     * Bounded: with the feature switched off nothing ever loads, so the
     * deadline marks the store ready and the wait resolves anyway. A wait from a
     * torn-down session still expires, but cannot mark the new session ready.
     * @param {number} [timeoutMs]
     * @returns {Promise<boolean>} Always true — the store is ready or has been
     *   declared ready by the deadline
     */
    whenReady(timeoutMs = SNAPSHOT_READY_TIMEOUT_MS) {
        this._ensureSubscribed();
        if (this.snapshotsReady) return Promise.resolve(true);
        return new Promise((resolve) => {
            const ticket = captureOwner(this);
            const waiter = { resolve, timer: null };
            this._readyWaiters.push(waiter);
            waiter.timer = setTimeout(() => {
                if (!stillOurs(ticket)) {
                    // Keep the old caller's bounded wait, without declaring a later character's
                    // still-loading store ready or releasing that character's new waiters.
                    this._readyWaiters = this._readyWaiters.filter((entry) => entry !== waiter);
                    resolve(true);
                    return;
                }
                this._markReady();
            }, timeoutMs);
        });
    }

    async initialize() {
        if (this.isInitialized) return;
        this.isInitialized = true;

        // Covers both the first subscription and re-registering after disable()
        this._ensureSubscribed();

        // Storage first, so a read of it can never land after the server's word below. loadouts_updated
        // does not fire at login, and one missed (the game played without this script, on another device, or
        // an older copy arriving by sync) would otherwise leave sold gear in every loadout for good.
        const ticket = captureOwner(this);
        if (Object.keys(this.snapshots).length === 0) {
            const storageKey = getStorageKey();
            // NOTE: getCurrentCharacterId() is set by the time this runs, because
            // features are initialized from inside the character_initialized
            // handler — so the key here is already character-scoped. The listener
            // below cannot correct it if it ever were not: that event has already
            // fired and will only come again on a character switch.
            const loaded = (await storage.getJSON(storageKey, 'settings', null)) || {};
            // The key was right when the read started; the adopt is a storage
            // round trip later. `initializeFeatures()` at boot is not on the
            // switch chain, so a switch landing inside this read resumes here
            // with another character current — and `disable()` clears
            // `snapshots` precisely so the arriving character's initialize will
            // read its own key. Adopting now puts the departing character's
            // gear back, which makes that guard see a full cache and skip the
            // read, and every write path below then files the departing
            // character's loadouts under the arriving character's key.
            //
            // The key comparison this replaces caught that switch and nothing
            // else. A *reconnect* — `disable()` then `initialize()` again under
            // the same character — leaves the key identical, so the suspended
            // call sailed through and re-ran the whole tail below on top of the
            // fresh call's: `characterInitializedHandler` holds one handle, so
            // the fresh call's `character_initialized` listener was orphaned,
            // live and unremovable, one per interrupted reconnect. Only the
            // ticket's generation counter tells the two calls apart.
            if (!stillOurs(ticket)) return;
            this.snapshots = loaded;

            // The reconcile notes its own; a store it agrees with is new to whatever was priced before this read
            if (!this._reconcileWithServer()) this._noteWorn();
        }

        // Whatever the load produced — snapshots, or a genuinely empty store —
        // is now the answer, so consumers can stop treating empty as "not yet"
        this._markReady();

        // Reload from the correct character-scoped key once character data is available
        this.characterInitializedHandler = async () => {
            const storageKey = getStorageKey();
            const fresh = (await storage.getJSON(storageKey, 'settings', null)) || {};
            // `character_initialized` is a deferred macrotask and this listener
            // is the module's own, so nothing serialises it against a further
            // switch — same reason as the read above
            if (getStorageKey() !== storageKey) return;
            const hadStored = Object.keys(fresh).length > 0;
            if (hadStored) this.snapshots = fresh;
            if (!this._reconcileWithServer() && hadStored) {
                this._noteWorn();
                this._emitUpdate();
            }
        };
        dataManager.on('character_initialized', this.characterInitializedHandler);
    }

    /**
     * Put the store right from the loadouts the server sent with the character data, the current word on them.
     * Writes and tells listeners only if something really differs, so an ordinary login stores nothing and gives
     * sync nothing to push. No map (not sent, or another character's) leaves the store as it is.
     * @returns {boolean} Whether the store changed
     * @private
     */
    _reconcileWithServer() {
        const loadoutMap = dataManager.characterData?.characterLoadoutMap;
        if (!loadoutMap) return false;

        const characterId = dataManager.getCurrentCharacterId?.();
        const next = {};
        for (const [id, loadout] of Object.entries(loadoutMap)) {
            if (!loadout.name) continue;
            if (characterId && loadout.characterID && String(loadout.characterID) !== String(characterId)) return false;
            next[id] = buildSnapshot(loadout, id);
        }
        if (snapshotsFingerprint(next) === snapshotsFingerprint(this.snapshots)) return false;

        this._carryLevels(next);
        this.snapshots = next;
        storage.setJSON(getStorageKey(), this.snapshots, 'settings');
        this._markReady();
        this._noteWorn();
        this._emitUpdate();
        return true;
    }

    /**
     * Give a freshly parsed set of loadouts the levels the store already worked out. The wearable hash usually
     * says +0, and `updateEnhancementLevel` keeps the real level of a "highest owned" item here for the readers
     * that take it as stored (inventory tab bindings among them). One loadout changing must not reset the rest,
     * and an item with no earlier level starts from the best copy owned, not the hash's +0. Pinned loadouts keep
     * the game's level.
     * @param {Object} next - { [characterLoadoutID]: snapshot }, from `buildSnapshot`; changed in place
     * @private
     */
    _carryLevels(next) {
        const owned = highestOwnedEnhancements();
        for (const [id, snapshot] of Object.entries(next)) {
            if (snapshot.useExactEnhancement) continue;
            const previous = this.snapshots[id]?.useExactEnhancement ? null : this.snapshots[id];
            for (const equip of snapshot.equipment) {
                const kept = previous?.equipment?.find(
                    (e) => e.itemLocationHrid === equip.itemLocationHrid && e.itemHrid === equip.itemHrid
                );
                equip.enhancementLevel = kept ? kept.enhancementLevel : resolveEnhancementLevel(snapshot, equip, owned);
            }
        }
    }

    /**
     * Handle a loadouts_updated WebSocket message.
     * Replaces all snapshots with the server's current state.
     * @param {Object} data - The WebSocket message payload
     * @param {{socket?: Object}} [context] - The connection that delivered this update
     */
    _onLoadoutsUpdated(data, context) {
        // Departing sockets can still deliver after a character switch. Match DataManager's guard
        // before replacing anything, including an empty map that would delete the arriving cache.
        if (dataManager.isFromActiveSocket?.(context) === false) return;
        // DataManager retains arriving updates until their character's init lands. Its socket is
        // active before old-character teardown, so socket acceptance alone is not enough here.
        if (dataManager.isFromInitializedCharacter?.(context) === false) return;
        const loadoutMap = data.characterLoadoutMap;
        if (!loadoutMap) {
            console.warn('[LoadoutSnapshot] loadouts_updated received but no characterLoadoutMap');
            return;
        }

        const characterId = dataManager.getCurrentCharacterId?.();
        const newSnapshots = {};
        for (const [id, loadout] of Object.entries(loadoutMap)) {
            // Use the same payload ownership check as login reconciliation. Reject the whole map
            // rather than persisting a partial set under the current character's storage key.
            if (characterId && loadout.characterID && String(loadout.characterID) !== String(characterId)) return;
            if (!loadout.name) continue;
            newSnapshots[id] = buildSnapshot(loadout, id);
        }

        // As the login reconcile does: an edit to one loadout must not drop every other one to the hash's level
        this._carryLevels(newSnapshots);
        this.snapshots = newSnapshots;
        storage.setJSON(getStorageKey(), this.snapshots, 'settings');
        // The server's own word on the loadouts — as loaded as the store gets,
        // whether or not initialize() has run yet
        this._markReady();
        this._noteWorn();
        this._emitUpdate();
    }

    /**
     * Update a snapshot equipment item's enhancement level.
     * Used when the highest owned enhancement of a loadout item changes (up or down).
     * @param {string} itemHrid - Base item HRID (e.g. "/items/sword")
     * @param {number} newLevel - New enhancement level (highest currently owned)
     * @returns {boolean} True if any snapshot was updated
     */
    updateEnhancementLevel(itemHrid, newLevel) {
        this._ensureSubscribed();
        let changed = false;
        for (const snapshot of Object.values(this.snapshots)) {
            // Exact-mode snapshots intentionally hold a frozen level — never auto-update them.
            if (snapshot.useExactEnhancement) continue;
            for (const eq of snapshot.equipment || []) {
                if (eq.itemHrid === itemHrid && eq.enhancementLevel !== newLevel) {
                    eq.enhancementLevel = newLevel;
                    snapshot.savedAt = Date.now();
                    changed = true;
                }
            }
        }
        if (changed) {
            storage.setJSON(getStorageKey(), this.snapshots, 'settings');
            this._emitUpdate();
        }
        return changed;
    }

    /**
     * Find the loadout the game's Start picker would send for an action type: the skill's own default, else the
     * All Skills default, else null (the gear worn now). Combat never uses an All Skills loadout (they are for
     * skilling only): the combat default, else null. A loadout that is not a default is never picked.
     * @param {string} actionTypeHrid - e.g. "/action_types/brewing"
     * @returns {Object|null} snapshot entry or null
     */
    _findSnapshot(actionTypeHrid) {
        this._ensureSubscribed();
        if (!config.getSetting('loadoutSnapshot')) return null;

        let skillDefault = null;
        let allSkillsDefault = null;

        for (const snapshot of Object.values(this.snapshots)) {
            if (!snapshot.isDefault) continue;
            if (snapshot.actionTypeHrid === actionTypeHrid) {
                skillDefault = snapshot;
            } else if (snapshot.actionTypeHrid === '' && actionTypeHrid !== COMBAT_ACTION_TYPE) {
                allSkillsDefault = snapshot;
            }
        }

        return skillDefault || allSkillsDefault || null;
    }

    /**
     * The saved loadout `getSnapshotForSkill` wears for this action type (same pick, same gates), or null when the
     * skill runs on the gear worn now. For labels: which loadout the numbers came from.
     * @param {string} actionTypeHrid
     * @returns {Object|null} snapshot entry
     */
    findSnapshotForSkill(actionTypeHrid) {
        const snapshot = this._findSnapshot(actionTypeHrid);
        return snapshot?.equipment?.length ? snapshot : null;
    }

    /**
     * Get a Map<itemLocationHrid, item> for the best loadout snapshot matching the given
     * action type. Returns null if no snapshot exists or the feature is disabled.
     * The returned Map has the same format as dataManager.getEquipment().
     * @param {string} actionTypeHrid
     * @returns {Map<string, Object>|null}
     */
    getSnapshotForSkill(actionTypeHrid) {
        const snapshot = this._findSnapshot(actionTypeHrid);
        if (!snapshot || !snapshot.equipment?.length) return null;
        // Through resolveEquipment, not the raw stored levels: this is the map
        // the enhancement and profit calculators wear, and reading it literally
        // quoted the enhancing outfit at the level it had when the loadout was
        // last saved — +12 gear the character had long since taken to +20
        // (reported 2026-08-29). Exact-pinned loadouts keep their frozen level
        // inside the resolver.
        return this.equipmentMapOf(snapshot);
    }

    /**
     * The equipment worn once a loadout is put on, as the Map the equipment parsers take: its pieces over the gear
     * worn now (a blank slot keeps the worn piece), carrying the talisman bonuses of that kit's belt and of the
     * talismans slotted after the load. Nothing is attached on a live server, or without a belt or talismans.
     * The result depends on worn gear and slotted talismans; both move `dataManager.getBuffStateVersion()`.
     * @param {Object} snapshot - From `snapshots` / `getAllSnapshots`, of the current character
     * @returns {Map<string, Object>} Map<itemLocationHrid, item>
     */
    equipmentMapOf(snapshot) {
        const initData = dataManager.getInitClientData?.();
        const map = overlayLoadoutOnWorn(
            dataManager.getEquipment?.(),
            this.resolveEquipment(snapshot),
            initData?.itemDetailMap
        );
        return attachTalismanBonuses(
            map,
            computeLoadoutTalismanBonuses({
                talismanIdMap: talismanIdsAfterLoadout(snapshot?.talismanIdMap, dataManager.getSlottedTalismans?.()),
                equipment: [...map].map(([slot, item]) => ({ ...item, itemLocationHrid: slot })),
                ownedTalismans: dataManager.getCharacterTalismans?.() || [],
                itemDetailMap: initData?.itemDetailMap,
                modifierDetailMap: initData?.talismanModifierDetailMap,
                enhancementTable: initData?.enhancementLevelTotalBonusMultiplierTable,
            })
        );
    }

    /**
     * The saved loadout with this server id, or null (feature off, unknown id).
     * @param {number} loadoutId - A characterLoadoutID
     * @returns {Object|null} snapshot entry
     */
    getSnapshotById(loadoutId) {
        this._ensureSubscribed();
        if (!config.getSetting('loadoutSnapshot')) return null;
        return this.snapshots[loadoutId] ?? null;
    }

    /**
     * Get the drink slots array for the best loadout snapshot matching the given
     * action type. Returns null if no snapshot exists or the feature is disabled.
     * The returned array has the same format as dataManager.getActionDrinkSlots().
     * @param {string} actionTypeHrid
     * @returns {Array<{itemHrid: string}>|null}
     */
    getSnapshotDrinksForSkill(actionTypeHrid) {
        const snapshot = this._findSnapshot(actionTypeHrid);
        if (!snapshot) return null;
        // Filter out empty slots so callers get only actual items
        const filled = (snapshot.drinks || []).filter((d) => d.itemHrid);
        return filled.length > 0 ? filled : null;
    }

    /**
     * Get all saved loadout snapshots as a flat array.
     * @returns {Array<Object>} Array of snapshot objects
     */
    getAllSnapshots() {
        this._ensureSubscribed();
        return Object.values(this.snapshots).sort((a, b) => a.ordinal - b.ordinal);
    }

    /**
     * The equipment a loadout would actually put on, at the levels it would
     * actually wear.
     *
     * A snapshot's stored enhancement level is only the truth for a loadout
     * pinned with "use exact enhancement". The default is the other way round —
     * the game equips the **highest copy you own** — and the wearable hash the
     * snapshot is parsed from routinely carries 0, or a level from before the
     * last enhancement. Reading it literally reports a refined cape at +0 while
     * the character is wearing it at +10, and every number computed from that
     * loadout is quietly wrong in the same direction.
     *
     * @param {Object} snapshot - From `snapshots` / `getAllSnapshots`
     * @returns {Array<{itemHrid: string, enhancementLevel: number, itemLocationHrid: string}>}
     */
    resolveEquipment(snapshot) {
        this._ensureSubscribed();
        const owned = highestOwnedEnhancements();
        return (snapshot?.equipment || []).map((equip) => ({
            ...equip,
            enhancementLevel: resolveEnhancementLevel(snapshot, equip, owned),
        }));
    }

    /**
     * Get the name and default status of the saved loadout being used for a given action type.
     * Returns an object with name and isDefault, or null if no snapshot exists or feature is disabled.
     * @param {string} actionTypeHrid
     * @returns {{ name: string, isDefault: boolean }|null}
     */
    getSnapshotInfoForSkill(actionTypeHrid) {
        const snapshot = this._findSnapshot(actionTypeHrid);
        if (!snapshot) return null;
        return { name: snapshot.name, isDefault: !!snapshot.isDefault };
    }

    disable() {
        // First of all, so an `initialize()` parked on the snapshot read cannot
        // resume into the handler field this teardown is about to null — on a
        // reconnect the storage key it checks is unchanged, so nothing else
        // would stop it.
        noteTeardown(this);
        try {
            if (this.loadoutsUpdatedHandler) {
                getWebSocketHook().off('loadouts_updated', this.loadoutsUpdatedHandler);
                this.loadoutsUpdatedHandler = null;
            }

            if (this.characterInitializedHandler) {
                dataManager.off('character_initialized', this.characterInitializedHandler);
                this.characterInitializedHandler = null;
            }

            this.updateListeners = [];
            this.isInitialized = false;

            // initialize()'s "only load if empty" guard exists so a
            // `loadouts_updated` message that arrived before this ran is not
            // clobbered by the storage read racing behind it — it assumes an
            // empty cache means nothing has loaded yet. Left un-cleared here,
            // that assumption breaks on a character switch: the next
            // initialize() sees the *previous* character's snapshots still
            // sitting in the cache, treats it as "already loaded", and skips
            // reading the new character's storage key entirely — profit
            // calculators keep applying the old character's gear until
            // `loadouts_updated` happens to fire again for this character.
            this.snapshots = {};
            this.snapshotsReady = false;
            this._noteWorn();
        } catch (error) {
            console.error('[Loadout Snapshots] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const loadoutSnapshot = new LoadoutSnapshot();

export default loadoutSnapshot;
