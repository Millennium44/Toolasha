/**
 * Data Manager Module
 * Central hub for accessing game data
 *
 * Uses official API: localStorageUtil.getInitClientData()
 * Listens to WebSocket messages for player data updates
 */

import webSocketHook from './websocket.js';
import performanceMonitor from '../utils/performance-monitor.js';
import connectionState from './connection-state.js';
import storage from './storage.js';
import { recordReloadPrompt } from './reload-log.js';
import {
    mergeOwnedAbilities,
    reconcileEquippedAbilities,
    applyAbilityProgress,
    equippedAbilitiesFromBattle,
    slotBattleKit,
    abilityKitsDiffer,
} from './character-abilities.js';
import {
    extractGuildShrineData,
    loadGuildShrineLevels,
    saveGuildShrineLevels,
    buffMapBelongsTo,
    mapSize,
} from './guild-shrine-store.js';
import { mergeMarketListings } from '../utils/market-listings.js';
import { taskSpeedParts } from '../utils/enhancement-steps.js';
import { SCROLL_BUFF_VALUES } from '../utils/scroll-buff-values.js';
import { BELT_LOCATION, computeTalismanBonuses, attachTalismanBonuses } from '../utils/talisman-bonuses.js';

/** Quiet time before a simulator snapshot refresh writes: a trailing debounce, restarted by every event */
const SIM_SNAPSHOT_REFRESH_MS = 4000;
import { compareActionQueueOrder, runningAction, runningCombatAction } from '../utils/combat-actions.js';

/**
 * Whether two plain hrid -> value maps hold the same entries.
 *
 * Only ever used on the guild buff and building-level maps, which are flat
 * objects of numbers, so a shallow comparison is the whole comparison.
 * @param {Object|null|undefined} a - Left map
 * @param {Object|null|undefined} b - Right map
 * @returns {boolean} True when both hold the same keys and values
 */
function shallowEqualMaps(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    for (const key of aKeys) {
        if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false;
    }
    return true;
}

/**
 * What in the drink slots decides a buff: per action type, each slot's drink and whether it is on. The
 * countdowns the game streams while a drink runs are left out.
 * @param {Map<string, Array<Object|null>>} map - Action type to its drink slot rows
 * @returns {string} The signature
 */
function drinkSlotsSignature(map) {
    return [...map.entries()]
        .map(
            ([actionTypeHrid, drinks]) =>
                `${actionTypeHrid}=` +
                (drinks || [])
                    .map((row, index) =>
                        row ? `${row.slotIndex ?? index}:${row.itemHrid ?? ''}:${row.isActive !== false}` : '-'
                    )
                    .join(',')
        )
        .sort()
        .join('|');
}

/** Retries of the static-data load before giving up (60 x 500 ms = 30 s). */
const MAX_STATIC_DATA_ATTEMPTS = 60;

/** Switches closer together than this skip the expensive feature teardown. */
const RAPID_SWITCH_WINDOW_MS = 1000;

/**
 * Ticks of the 500 ms fallback poll before an *evidenced* missed payload is
 * acted on (10 x 500 ms = 5 s).
 *
 * Not a guess at how slow a login can be: this path only runs once the hook has
 * reported that it attached to an already-open socket, which means the opening
 * payload was delivered before we were listening and no amount of further
 * waiting will produce it. The five seconds are only there so a socket that
 * opened during our own startup gets a fair chance to deliver a late
 * `init_character_data` through the getter before we call it lost.
 */
const EARLY_RECOVERY_ATTEMPTS = 10;

/**
 * Marks that this tab has already spent its one automatic recovery reload.
 *
 * `sessionStorage` and not the storage module on purpose: this has to be
 * readable synchronously, before a reload is decided on, and it has to survive
 * that reload while being scoped to the one tab. IndexedDB is async and shared
 * across tabs, so it can answer neither question. A tab that reloads and lands
 * in the same state again therefore stops and asks, instead of looping.
 *
 * Cleared the moment a load does produce a character payload — see
 * {@link DataManager#_clearRecoveryGuards} — so the mark means "this failure",
 * not "this tab, forever".
 */
const RELOAD_GUARD_KEY = 'toolasha.missedCharacterData.autoReloaded';

/**
 * Marks that this tab has already spent its one recovery socket close.
 *
 * Same storage and the same reasoning as {@link RELOAD_GUARD_KEY}: read
 * synchronously, scoped to the one tab, and survives the reload the close falls
 * back to — so a tab that closes, reconnects into the same broken state and
 * then reloads cannot start closing sockets again on the page that comes back.
 * A read that throws is taken as "already used", because failing towards not
 * closing costs a reload and failing the other way is a loop.
 *
 * Cleared with the reload mark once a payload arrives; see
 * {@link DataManager#_clearRecoveryGuards}.
 */
const SOCKET_CLOSE_GUARD_KEY = 'toolasha.missedCharacterData.socketClosed';

/**
 * Both once-per-tab recovery marks, for the one place that clears them.
 *
 * They are cleared together and only together: each is spent on one half of a
 * single recovery attempt, and what makes that attempt finished is the payload
 * arriving, which ends both halves at once.
 */
const RECOVERY_GUARD_KEYS = [SOCKET_CLOSE_GUARD_KEY, RELOAD_GUARD_KEY];

/**
 * How long the reconnect is given to deliver a fresh `init_character_data`
 * before the reload takes over.
 *
 * Derived from what the reconnect actually costs, not rounded to taste. The
 * live capture showed the client constructing new sockets within about two
 * seconds of a close it never asked for; on top of that sits one handshake and
 * one server push, call it another two on a slow link. Eight seconds is that
 * four-second budget doubled, so a single failed first attempt and its backoff
 * still fit. It also keeps the whole recovery — five seconds of evidence
 * gathering plus this — at thirteen seconds, comfortably inside the
 * thirty-second backstop this path replaced, so nothing waits longer than it
 * used to.
 */
const RECONNECT_RECOVERY_WINDOW_MS = 8000;

/** Events that count as the player having started using this page. */
const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel'];

/**
 * Where the "reload by itself" preference is mirrored, for the one reader that
 * cannot use the settings store.
 *
 * The setting itself lives in the normal per-character store like every other
 * one. That store is unreachable here: it is keyed by character id, and this
 * decision is made ~5 seconds into a page where the character payload never
 * arrived, so there is no character id and `config.getSetting()` answers from
 * `SCHEMA_DEFAULTS` — it would report the shipped `true` to a player who had
 * turned it off, in exactly the situation the setting exists for.
 *
 * So config mirrors the value here every time it is loaded or changed, and this
 * is what the recovery reads. `localStorage` and not the storage module for the
 * same reasons `RELOAD_GUARD_KEY` above uses `sessionStorage`: it has to be
 * readable synchronously, before anything else has loaded. `localStorage`
 * rather than `sessionStorage` because the preference has to outlive the tab.
 *
 * Global, not per character. The point where it is consulted has no character
 * to scope it to, so a per-character mirror could not be looked up at all. It
 * holds the value of the last character whose settings were loaded — which, on
 * a page that has just failed to load one, is the character most likely to be
 * logging in again.
 *
 * Values are the strings `'1'` and `'0'`. Absent means no character's settings
 * have ever been mirrored on this browser (a fresh install, first load), and
 * the schema default applies.
 */
export const RELOAD_RECOVERY_SETTING_MIRROR_KEY = 'toolasha.missedCharacterData.autoReload';

/**
 * Merge a collections delta into the held rows by itemHrid.
 * @param {Array<Object>} held - Current rows
 * @param {Array<Object>} delta - Rows from the message
 * @returns {Array<Object>} New list
 */
function mergeCollectionRows(held, delta) {
    const merged = [...held];
    for (const row of delta) {
        const index = merged.findIndex((r) => r.itemHrid === row.itemHrid);
        if (index >= 0) merged[index] = row;
        else merged.push(row);
    }
    return merged;
}

/**
 * Whether two item records are the same inventory row. The game keys its rows by `hash`
 * (character, location, item and enhancement level); `id` stands in where a record has none.
 * @param {Object} a - Item record
 * @param {Object} b - Item record
 * @returns {boolean} True when they are the same row, or when neither key can tell them apart
 */
function isSameItemRow(a, b) {
    if (a.hash && b.hash) return a.hash === b.hash;
    return a.id === undefined || b.id === undefined || a.id === b.id;
}

/** The localStorage key the game keeps its compressed client data under (`localStorageUtil.Keys.initClientData`) */
const GAME_CLIENT_DATA_KEY = 'initClientData';

/**
 * Milliseconds of a game data version (an ISO timestamp, sometimes with nanoseconds, as
 * "2026-12-04T05:50:49.874059347Z"). Fraction digits past the third are dropped, since not
 * every engine parses them.
 * @param {*} version - versionTimestamp
 * @returns {number} Milliseconds, or NaN when it is not a timestamp
 */
function versionTime(version) {
    if (typeof version !== 'string') return NaN;
    return Date.parse(version.replace(/(\.\d{3})\d+/, '$1'));
}

/**
 * Whether one game data version is later than another, compared as dates.
 * @param {*} candidate - The version that might replace the held one
 * @param {*} held - The version held
 * @returns {boolean} True only when both are timestamps and the candidate is later
 */
function isNewerVersion(candidate, held) {
    const a = versionTime(candidate);
    const b = versionTime(held);
    return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

/**
 * Whether a payload is a usable copy of the game's static data: an object with a
 * version and the maps nearly every reader depends on.
 * @param {*} data - Candidate init client data
 * @returns {boolean} True when it can replace the held copy
 */
function isUsableClientData(data) {
    if (!data || typeof data !== 'object') return false;
    if (typeof data.versionTimestamp !== 'string' || !data.versionTimestamp) return false;
    for (const key of ['itemDetailMap', 'actionDetailMap']) {
        const map = data[key];
        if (!map || typeof map !== 'object' || Object.keys(map).length === 0) return false;
    }
    return true;
}

/**
 * Monster -> combat zone sortIndex, and the set of boss monsters, built from the
 * combat zones (dungeons excluded). Built into new containers so a caller can
 * swap them in together with the data they came from.
 * @param {Object} clientData - Init client data
 * @returns {{sortIndexMap: Map<string, number>, bossHrids: Set<string>}} The indexes
 */
function buildMonsterIndexes(clientData) {
    const sortIndexMap = new Map();
    const bossHrids = new Set();

    for (const action of Object.values(clientData?.actionDetailMap || {})) {
        // Skip non-combat actions and dungeons
        if (action?.type !== '/action_types/combat' || action.combatZoneInfo?.isDungeon) {
            continue;
        }

        const sortIndex = action.sortIndex;
        const regularMonsters = action.combatZoneInfo?.fightInfo?.randomSpawnInfo?.spawns || [];
        // Boss monsters (every 10 battles)
        const bossMonsters = action.combatZoneInfo?.fightInfo?.bossSpawns || [];

        for (const boss of bossMonsters) {
            if (boss.combatMonsterHrid) bossHrids.add(boss.combatMonsterHrid);
        }

        for (const spawn of [...regularMonsters, ...bossMonsters]) {
            const monsterHrid = spawn.combatMonsterHrid;
            if (!monsterHrid) continue;
            // A monster in several zones takes the earliest one (lowest sortIndex)
            if (!sortIndexMap.has(monsterHrid) || sortIndex < sortIndexMap.get(monsterHrid)) {
                sortIndexMap.set(monsterHrid, sortIndex);
            }
        }
    }

    return { sortIndexMap, bossHrids };
}

class DataManager {
    constructor() {
        this.webSocketHook = webSocketHook;

        // Static game data (items, actions, monsters, abilities, etc.)
        this.initClientData = null;
        // True once initClientData came off the socket rather than the game's stored copy
        this._clientDataFromWire = false;

        // The latest order-book push, kept so a market feature switched on while a book is already open can
        // draw from it instead of waiting for the next push (the game's Refresh button)
        this._lastOrderBooks = null;
        this._lastOrderBooksAt = 0;

        // Player data (updated via WebSocket)
        this.characterData = null;
        this.characterSkills = null;
        this.characterItems = null;
        // id -> position in characterItems, so a changed item is found without
        // scanning the whole inventory. Null means "not built yet".
        this._itemIndexById = null;
        this._itemIndexLength = 0;
        this.characterActions = [];
        this.characterQuests = []; // Active quests including tasks
        this.characterEquipment = new Map();
        this.characterHouseRooms = new Map(); // House room HRID -> {houseRoomHrid, level}
        this.actionTypeDrinkSlotsMap = new Map(); // Action type HRID -> array of drink items
        // Bumped whenever equipment or drink slots change; memo keys elsewhere
        // (enhancement-pricing's production-cost cache) compare against it so a
        // figure computed under old gear/drink buffs is not served after a change.
        this.buffStateVersion = 0;
        // The running action and the loadout id it carries, as last seen: see _noteRunningLoadout
        this._runningLoadoutSignature = null;
        this.characterGuildBuffMap = {}; // Guild buff HRID -> {guildBuffHrid, level}
        this.guildBuildingLevelMap = {}; // Building/shrine HRID -> level
        this.guildShrineCapturedAt = null; // When the shrine levels above were read off the wire
        this.guildShrineHydrated = false; // True while those levels come from storage rather than a live message
        this.guildShrineHydration = null; // In-flight hydration, for callers that want to wait
        this._guildBuffMapKnown = false; // A message this session carried the map, even an empty one
        this._guildBuildingMapKnown = false;
        this.guildShrineGuildId = null; // Guild the persisted shrine levels belong to
        this.monsterSortIndexMap = new Map(); // Monster HRID -> combat zone sortIndex
        this.bossMonsterHrids = new Set(); // Monster HRIDs that appear in bossSpawns
        this.battleData = null; // Current battle data (for Combat Sim export on Steam)
        // When this tab received `battleData` (ms). In memory only, so a teammate's newer shared profile can be
        // told apart from an older fight: the message's own combatStartTime is the combat action's start
        this.battleDataReceivedAt = null;

        // Whether an unrecognised item_marks_updated shape has already been logged this
        // session — logged once, not per message, so a wrong assumption about the payload
        // key does not spam the console for the rest of the session.
        this._itemMarksUnknownShapeLogged = false;

        // A characterItemMarks list that arrived from the arriving character's own
        // socket while a character switch was still clearing/replacing `characterData`
        // — see the item_marks_updated handler and its use in `_handleInitCharacterData`.
        // Keyed to the socket it arrived from ({socket, marks}), not just the marks
        // themselves: during an overlapping A→B→C switch, `activeSocket` is rebound to
        // C synchronously while B's queued `_handleInitCharacterData` can still be
        // awaiting its teardown, so a mark update from C can be stashed here while B's
        // handler is the next one to look at this slot. Keying it lets B recognise the
        // stash is not its own and leave it alone for C's own handler to consume; a
        // single unkeyed slot let B eat it, leaving C with stale lock state until
        // another mark update happened to arrive. Null means there is nothing waiting.
        this._pendingItemMarksUpdate = null;
        // The latest accepted loadout map received before its character's queued init lands.
        // Socket and announced character identity keep a later C update out of B's init.
        this._pendingLoadoutsUpdate = null;

        // Who this character last fought alongside, from `new_battle`'s `players`.
        //
        // `characterData.partyInfo` is what `init_character_data` carried, replaced by each
        // `party_updated` message since. Before that message exists (and for a client that
        // missed one) it is login's only, so a party joined or left after the page loaded is invisible to it until a
        // reload — and during a dungeon the game empties `partySlotMap` outright.
        // The battle payload names every member with their id, which is the same
        // pair the slot map carries, so it can stand in for it. Its limit is that it
        // only moves when a fight starts: a party changed while idle is not seen
        // until the next battle. Shape: {members: [{characterID, characterName}], updatedAt}.
        this.battlePartyRoster = null;

        // When the `init_character_data` that `characterData.partyInfo` came from
        // arrived, on the clock `battlePartyRoster.updatedAt` uses. A login payload
        // re-sent to the same character (a reconnect, not a reload) postdates the
        // last fight, and is the one reading of a party changed while idle that
        // reaches the client.
        this.partyInfoReceivedAt = null;

        // Where `characterData.partyInfo` came from: 'login' (init_character_data) or 'party'
        // (a `party_updated` message, which the game replaces its own partyInfo with).
        this.partyInfoSource = 'login';

        // When the front action's currently in-progress base action unit started:
        // { actionId, currentCount, unitStartTime }. Callers that model "time remaining"
        // count that in-flight unit as a whole one, so without this an ETA re-anchors to a
        // full fresh action on every reload/remount. Persisted per character in the
        // `actionProgress` store and validated against the live (actionId, currentCount)
        // pair before it is ever trusted — see _syncActionUnitBoundary.
        this.actionUnitBoundary = null;

        // Character tracking for switch detection
        this.currentCharacterId = null;
        this.currentCharacterName = null;
        this.currentCharacterGameMode = null;
        this.isCharacterSwitching = false;
        this.lastCharacterSwitchTime = 0; // Prevent rapid-fire switch loops
        this._switchChain = null; // Serialises overlapping init_character_data handling

        // Which WebSocket owns the character whose state these fields hold.
        //
        // A character switch does not swap one connection for another cleanly: the
        // departing character's socket is still open, and still delivering, while the
        // arriving character's socket is already sending its opening state. Nothing in
        // an items_updated or a skills_updated says which character it is for, so a
        // late message from the old socket used to be applied to the new character's
        // inventory and skills as though it were theirs.
        //
        // Bound to whichever socket delivered the most recent init_character_data — see
        // the handler in setupMessageHandlers, which binds it synchronously, before the
        // work is queued. Null means "no socket has ever been seen", which is
        // permissive: see _isFromActiveSocket.
        this.activeSocket = null;
        // Bound synchronously with the socket, before currentCharacterId can move after teardown.
        this.activeSocketCharacterId = null;
        this._activeSocketAwaitingCharacter = false;
        this._activeSocketInitGeneration = 0;
        // The hold on the arriving login's messages while its init waits for storage or for a departing
        // character's teardown: {generation, characterId, hold, installed}. Null when nothing is being held.
        this._loginHold = null;

        // Event listeners
        this.eventListeners = new Map();

        // Achievement buff cache (action type → buff type → flat boost)
        this.achievementBuffCache = {
            source: null,
            byActionType: new Map(),
        };

        // Personal buffs from seals (personal_buffs_updated WebSocket message)
        this.personalActionTypeBuffsMap = {};

        // Per-action-type scroll simulation (Set of buffTypeHrids to simulate)
        this.scrollSimulationByActionType = {};

        // Handle to the "we missed this login's character data" toast, so the
        // offer can be taken back if a late init_character_data does arrive.
        // Null means no offer is standing; it is only ever set once per page.
        this.missedCharacterDataPrompt = null;
        this.missedCharacterDataLogEntry = null;

        // True once the missed-payload diagnostic has been said. The early
        // recovery path and the 30-second backstop can both reach it, and the
        // second one to arrive must not repeat the console block.
        this._missedCharacterDataReported = false;

        // True once the player has done anything to this page. The automatic
        // recovery reload is only ever taken on a page nobody has touched yet,
        // because that is the only page where a reload provably discards
        // nothing the player did.
        this._pageInteracted = false;
        this._interactionWatchInstalled = false;

        // True once this page has closed the game socket to force a reconnect.
        // The session mark guards across the fallback reload; this guards
        // within the page, where no storage is involved at all.
        this._reconnectRecoveryAttempted = false;

        // Handle to the wait for the reconnect's payload, so cleanup can drop
        // it. Null when no reconnect is being waited on.
        this._reconnectRecoveryTimeout = null;

        // Retry interval for loading static game data
        this.loadRetryInterval = null;
        this.fallbackInterval = null;

        // Setup WebSocket message handlers
        this.setupMessageHandlers();
        this._watchStoredClientData();
    }

    /**
     * Initialize the Data Manager
     * Call this after game loads (or immediately - will retry if needed)
     */
    initialize() {
        this.cleanupIntervals();

        // Try to load static game data using official API
        const success = this.tryLoadStaticData();

        // If failed, set up retry polling.
        //
        // Capped like the fallback poll below: the game either exposes its
        // static data within a few seconds or it never will (a broken build, a
        // page that is not the game), and an uncapped 500 ms interval polls a
        // dead object for the rest of the session.
        if (!success && !this.loadRetryInterval) {
            let staticDataAttempts = 0;
            this.loadRetryInterval = setInterval(() => {
                staticDataAttempts++;

                if (this.tryLoadStaticData()) {
                    this.cleanupIntervals();
                    return;
                }

                if (staticDataAttempts >= MAX_STATIC_DATA_ATTEMPTS) {
                    console.error(
                        '[DataManager] Static game data not available after 30 seconds; giving up on retry polling.'
                    );
                    if (this.loadRetryInterval) {
                        clearInterval(this.loadRetryInterval);
                        this.loadRetryInterval = null;
                    }
                }
            }, 500); // Retry every 500ms
        }

        // FALLBACK: Continuous polling for missed init_character_data (should not be needed with @run-at document-start)
        // Extended timeout for slower connections/computers (Steam, etc.)
        let fallbackAttempts = 0;
        const maxAttempts = 60; // Poll for up to 30 seconds (60 × 500ms)

        const stopFallbackInterval = () => {
            if (this.fallbackInterval) {
                clearInterval(this.fallbackInterval);
                this.fallbackInterval = null;
            }
        };

        this._watchForUserInteraction();

        this.fallbackInterval = setInterval(() => {
            fallbackAttempts++;

            // Stop if character data received via WebSocket
            if (this.characterData) {
                stopFallbackInterval();
                return;
            }

            // The hook can prove the payload was missed rather than merely late.
            // When it has, there is nothing to wait for: recover now instead of
            // leaving the script visibly dead for another twenty-five seconds.
            if (fallbackAttempts >= EARLY_RECOVERY_ATTEMPTS && this._canRecoverEarly()) {
                stopFallbackInterval();
                this._recoverMissedCharacterData();
                return;
            }

            // Give up after max attempts
            if (fallbackAttempts >= maxAttempts) {
                this._reportMissingCharacterData();
                stopFallbackInterval();
            }
        }, 500); // Check every 500ms
    }

    /**
     * Whether the missed one-shot payload has been *demonstrated*, rather than
     * merely suspected from a timeout.
     *
     * All three have to hold together:
     * - no character data, obviously;
     * - frames are arriving, so the hook is installed and delivering — this is
     *   what separates a missed message from a hook that never installed;
     * - the hook attached to a socket that was already past its handshake, so
     *   the opening payload for this connection went to the game before we were
     *   listening. Without this last one the state is indistinguishable from a
     *   slow login, and the thirty-second backstop stays in charge.
     *
     * The flag on its own is not enough. A page where another userscript has
     * replaced `window.WebSocket` with a non-native wrapper always attaches
     * through the `MessageEvent.data` path and so always sets it — but on such
     * a page `init_character_data` still arrives through that same getter, and
     * the first condition rules the recovery out.
     *
     * @returns {boolean}
     * @private
     */
    _canRecoverEarly() {
        if (this.characterData) return false;
        if (this.webSocketHook?.attachedAfterSocketOpen !== true) return false;
        return (Number(this.webSocketHook?.messagesSeen) || 0) > 0;
    }

    /**
     * Recover from a demonstrably missed `init_character_data`.
     *
     * There is no way to fetch the payload back. It is server state pushed once
     * per connection: the game persists none of it (`localStorageUtil` exposes
     * `getInitClientData` and `getMarketItemValues`, both static), and asking
     * the server for it would mean sending a message the client itself does not
     * send at this point, which this script does not do. A *new connection* is
     * the only thing that makes the server send it again.
     *
     * There are two ways to get one, and this takes the cheap one first:
     *
     * 1. Close the socket. The client opens a new one on its own — watched live:
     *    two fresh sockets constructed within a couple of seconds of a close it
     *    never requested, frames still arriving, the game itself unbothered — and
     *    the tab keeps everything a reload would have thrown away.
     * 2. Reload. Certain, and expensive: typing, scroll position, open panels,
     *    all gone.
     *
     * The close is not kept as the whole recovery because a client that did
     * *not* reconnect would be left with no socket at all, which is worse than
     * the dead script it started from. So it is tried first and the reload sits
     * behind it, unchanged and with every gate it has today, for when the
     * payload does not come back inside
     * {@link RECONNECT_RECOVERY_WINDOW_MS}.
     *
     * Both halves are taken automatically only on a page where they provably
     * cost nothing — see {@link _reloadRecoveryBlockedReason} for what
     * "provably" means. When that does not hold, the reload is offered instead
     * and the console says which condition stopped it.
     * @private
     */
    _recoverMissedCharacterData() {
        const messagesSeen = Number(this.webSocketHook?.messagesSeen) || 0;

        if (!this._missedCharacterDataReported) {
            this._missedCharacterDataReported = true;
            console.error(
                `[DataManager] Character data never arrived, and the hook attached to a game socket that was already open — ${messagesSeen} later messages have come through it fine. init_character_data is sent once, just after the socket opens, so this connection's copy went to the game before Toollennium was listening, and nothing replays it.`
            );
        }

        if (this._tryReconnectRecovery()) {
            return;
        }

        this._reloadNowOrOffer();
    }

    /**
     * Try the cheap recovery: close the socket and let the client reconnect.
     *
     * Gated on {@link _reloadRecoveryBlockedReason} — the *same* conditions the
     * automatic reload is gated on, deliberately, so the close never runs
     * anywhere the reload would not have. The argument for reusing them rather
     * than letting the close go unconditional:
     *
     * - The setting says "Reload the page by itself when Toolasha misses the
     *   login data", and its help text promises the page reloads itself. A
     *   player who turned that off asked not to have their session acted on
     *   without being asked, and the close is such an action: it is cheap, but
     *   it is cheap *only if the client reconnects*. That step is strongly
     *   evidenced and not proven, and if it ever fails the player loses the
     *   game connection too — a worse page than the dead one they had. The
     *   player who declined automatic recovery is not the one who should absorb
     *   the risk of the unproven step.
     * - The interaction gate costs nothing to keep and bounds the blast radius:
     *   a page the player has started using is left alone entirely, as today.
     * - The once-per-tab *reload* guard is deliberately NOT inherited. That was
     *   the original rule, on the reasoning that a tab which reloaded and came
     *   back into the same failure is looping. It had it backwards: such a tab
     *   has proved the expensive recovery does not work, while the cheap one has
     *   not been tried and cannot loop, because it carries its own separate
     *   mark. Under the old rule that page was offered the very reload that had
     *   just failed it. See {@link _reconnectRecoveryBlockedReason}.
     *
     * So the rule is: **the close happens wherever the player has consented and
     * has not started using the page**, and the reload becomes what happens when
     * the close does not work — or when the close has already been spent.
     *
     * @returns {boolean} True when a close was taken and the reconnect is being
     *   waited on. False means fall through to the reload, unchanged.
     * @private
     */
    _tryReconnectRecovery() {
        if (this._reconnectRecoveryBlockedReason()) return false;
        if (this._reconnectRecoveryAlreadyAttempted()) return false;
        if (typeof this.webSocketHook?.closeActiveGameSocket !== 'function') return false;

        // Recorded before it is taken, for the same reason the reload is: an
        // unrecorded close is an unguarded one.
        if (!this._markReconnectRecoveryAttempted()) return false;

        if (!this.webSocketHook.closeActiveGameSocket()) {
            // No live socket to close — a non-browser host, or a connection
            // that has already gone. Exactly the path that shipped before.
            return false;
        }

        console.error(
            `[DataManager] Recovering: closing the game socket so the client reconnects and the server resends the payload. Nothing is sent on it. Falling back to a reload in ${RECONNECT_RECOVERY_WINDOW_MS / 1000} seconds if the payload does not arrive.`
        );

        this._reconnectRecoveryTimeout = setTimeout(() => {
            this._reconnectRecoveryTimeout = null;
            this._afterReconnectRecoveryWindow();
        }, RECONNECT_RECOVERY_WINDOW_MS);

        return true;
    }

    /**
     * Decide, once the reconnect has had its window, whether it worked.
     *
     * `characterData` is set by the `init_character_data` handler and by
     * nothing else, so its presence here is the payload having come back down
     * a connection the client made on its own — the whole point of the close.
     * @private
     */
    _afterReconnectRecoveryWindow() {
        if (this.characterData) {
            console.log(
                '[DataManager] Recovered: the client reconnected on its own and the server resent the character payload. No reload needed.'
            );
            return;
        }

        console.error(
            `[DataManager] The reconnect did not produce a character payload within ${RECONNECT_RECOVERY_WINDOW_MS / 1000} seconds; falling back to the reload.`
        );
        this._reloadNowOrOffer({ afterFailedReconnect: true });
    }

    /**
     * Reload to recover the payload, or offer the reload when it may not be
     * taken. Exactly the behaviour that shipped before the socket close was put
     * in front of it, gates and all.
     *
     * The gates are re-read here rather than reused from the close: a window
     * has passed since then, and a player who has started using the page in the
     * meantime must not have it reloaded under them.
     *
     * @param {Object} [options] - Reload options
     * @param {boolean} [options.afterFailedReconnect] - True when a recovery
     *   close has already been taken, which changes what the toast can honestly
     *   claim about the game
     * @private
     */
    _reloadNowOrOffer(options = {}) {
        const blockedReason = this._reloadRecoveryBlockedReason();
        if (blockedReason) {
            console.error(
                `[DataManager] Recovery attempted; the automatic reload was not taken because ${blockedReason}. Offering it instead.`
            );
            this._offerReloadForMissedCharacterData(options);
            return;
        }

        if (!this._markReloadRecoveryAttempted()) {
            this._offerReloadForMissedCharacterData(options);
            return;
        }

        console.error('[DataManager] Recovering: reloading the page once to make the server resend the payload.');
        this._performReload();
    }

    /**
     * Whether this tab has already spent its one recovery socket close.
     *
     * The in-memory flag is what stops a loop inside one page — a reconnect
     * that lands in the same broken state finds it set. The session mark is
     * what carries the same answer across the fallback reload. A read that
     * throws is "already used"; see {@link SOCKET_CLOSE_GUARD_KEY}.
     * @returns {boolean}
     * @private
     */
    _reconnectRecoveryAlreadyAttempted() {
        if (this._reconnectRecoveryAttempted) return true;
        try {
            return window.sessionStorage?.getItem(SOCKET_CLOSE_GUARD_KEY) === '1';
        } catch {
            return true;
        }
    }

    /**
     * Record the recovery close before performing it.
     *
     * @returns {boolean} True when the mark is in place and the close may go
     *   ahead. False means storage refused the write, and the caller falls
     *   through to the reload path, which applies its own guard.
     * @private
     */
    _markReconnectRecoveryAttempted() {
        this._reconnectRecoveryAttempted = true;
        try {
            window.sessionStorage.setItem(SOCKET_CLOSE_GUARD_KEY, '1');
            return true;
        } catch (error) {
            console.error('[DataManager] Could not record the recovery reconnect; not closing the socket:', error);
            return false;
        }
    }

    /**
     * Why the automatic reload must not be taken, or null when it may be.
     *
     * A reload is only free on a page the session has not started on. Each of
     * these is a way that stops being true:
     * - the player asked to be asked: the setting is off, or its mirror cannot
     *   be read at all. Off never means "do nothing" — the toast below is the
     *   same offer, made rather than taken.
     * - already used: this tab reloaded once for this same failure and came back
     *   into it. Reloading again is a loop, and a loop is worse than a dead
     *   script — so the second time it asks instead.
     * - the player has touched the page: a click, a keypress, a scroll. Anything
     *   they have typed or opened since the load would be thrown away, and the
     *   five-second window exists precisely so this is almost never the case.
     * - there is nothing to reload (no window, no location), which is every
     *   non-browser host this module is loaded in.
     *
     * @returns {string|null} A reason phrase for the log, or null to proceed
     * @private
     */
    _reloadRecoveryBlockedReason() {
        if (typeof window === 'undefined' || typeof window.location?.reload !== 'function') {
            return 'this page has no window to reload';
        }
        const shared = this._recoveryConsentBlockedReason();
        if (shared) return shared;
        if (this._reloadRecoveryAlreadyAttempted()) {
            return 'this tab has already reloaded once for the same failure and came back into it';
        }
        return null;
    }

    /**
     * The conditions both halves of the recovery answer to.
     *
     * Consent and the player's own use of the page: neither the close nor the
     * reload may be taken against them. What is deliberately *not* here is the
     * once-per-tab reload mark — see {@link _reconnectRecoveryBlockedReason}.
     *
     * @returns {string|null} A reason phrase for the log, or null to proceed
     * @private
     */
    _recoveryConsentBlockedReason() {
        const preference = this._autoReloadPreference();
        if (preference === 'off') {
            return 'automatic recovery is turned off in the settings';
        }
        if (preference === 'unset') {
            // The setting ships off, so nothing mirrored is not "no answer yet,
            // assume the default is fine" — the default *is* off. This branch
            // exists rather than folding into 'off' so the log says which of
            // the two it was: a player who chose no, or one who has never seen
            // the switch.
            return 'automatic recovery has not been turned on, and it ships off';
        }
        if (preference === 'unreadable') {
            return 'the automatic-recovery setting could not be read, and an unreadable preference is not consent';
        }
        if (this._pageInteracted) {
            return 'the player has already started using this page and a reload would discard it';
        }
        return null;
    }

    /**
     * Why the socket close must not be taken, or null when it may be.
     *
     * The same consent and interaction gates as the reload, and pointedly *not*
     * the reload's once-per-tab mark. A tab that reloaded for this failure and
     * came back into it has proved the expensive recovery does not work here;
     * the cheap one has not been tried, cannot discard anything, and carries its
     * own separate once-per-tab guard, so allowing it cannot loop. Refusing it
     * there left the player being offered the reload they had just been failed
     * by. Measured in the live client before this changed: with the reload mark
     * set, the close was refused and never wrote its own mark.
     *
     * @returns {string|null} A reason phrase for the log, or null to proceed
     * @private
     */
    _reconnectRecoveryBlockedReason() {
        return this._recoveryConsentBlockedReason();
    }

    /**
     * What the player has said about reloading automatically.
     *
     * Read straight out of the mirror rather than through `config`, and not
     * only because `config.js` imports this module and cannot be imported back.
     * Late binding through `window.Toolasha.Core.*` — the documented way a Core
     * file reaches a later bundle — would work and would still be wrong: it
     * would reach a real `config` whose settings map, on this page, holds
     * nothing but schema defaults, and get back `true` for a player who had
     * turned it off. The problem is the load order, not the import, so the fix
     * has to be a value that is readable before the settings store is. See
     * {@link RELOAD_RECOVERY_SETTING_MIRROR_KEY}.
     *
     * @returns {'on'|'off'|'unset'|'unreadable'} `unset` when nothing has been
     *   mirrored yet — a fresh install's first load — so the schema default
     *   applies; `unreadable` when storage refused the read.
     * @private
     */
    _autoReloadPreference() {
        try {
            const stored = window.localStorage?.getItem(RELOAD_RECOVERY_SETTING_MIRROR_KEY);
            if (stored === null || stored === undefined) return 'unset';
            return stored === '1' ? 'on' : 'off';
        } catch {
            // Site data blocked, a hardened profile, a sandboxed frame. The
            // preference may well be "off" and there is no way to find out, so
            // this falls towards asking rather than towards reloading.
            return 'unreadable';
        }
    }

    /**
     * Mirror the "reload by itself" preference where the recovery can read it.
     *
     * Called by config every time this character's settings are loaded and
     * every time the switch is flipped — config is the only thing that knows
     * the real value, and this is the only thing that can read it at the moment
     * it matters.
     *
     * A refused write is logged and left. The mirror then holds either the
     * previous value or nothing; nothing reads as `unset`, which takes the
     * schema default. On a browser storing nothing at all the read throws too,
     * and that falls towards asking.
     * @param {boolean} enabled - Whether the automatic reload is turned on
     * @returns {void}
     */
    rememberAutoReloadPreference(enabled) {
        try {
            window.localStorage?.setItem(RELOAD_RECOVERY_SETTING_MIRROR_KEY, enabled ? '1' : '0');
        } catch (error) {
            console.warn('[DataManager] Could not record the automatic-reload preference:', error);
        }
    }

    /**
     * Whether this tab has already spent its one automatic reload.
     *
     * A `sessionStorage` read that throws (a browser with site data blocked,
     * a hardened profile) is read as "yes, already used": failing towards not
     * reloading can only cost a toast, while failing the other way is the
     * reload loop this guard exists to prevent.
     * @returns {boolean}
     * @private
     */
    _reloadRecoveryAlreadyAttempted() {
        try {
            return window.sessionStorage?.getItem(RELOAD_GUARD_KEY) === '1';
        } catch {
            return true;
        }
    }

    /**
     * Record the automatic reload before performing it, so the page that comes
     * back cannot take a second one.
     *
     * @returns {boolean} True when the mark is in place and the reload may go
     *   ahead. False means storage refused the write, and an unrecorded reload
     *   is an unguarded one — exactly the loop this must never cause — so the
     *   caller falls back to offering it.
     * @private
     */
    _markReloadRecoveryAttempted() {
        try {
            window.sessionStorage.setItem(RELOAD_GUARD_KEY, '1');
            return true;
        } catch (error) {
            console.error('[DataManager] Could not record the recovery reload; not reloading:', error);
            return false;
        }
    }

    /**
     * Give this tab its recovery back, now that a load has demonstrably worked.
     *
     * Both marks say "already spent". Nothing used to unspend them, and
     * `sessionStorage` outlives a reload, so what the comments describe as
     * "once per failure" was in practice once per *tab*, for the life of that
     * tab: a tab that recovered at breakfast would, hours and a dozen clean
     * logins later, go straight to the toast on the next miss. The comments'
     * intent is to stop a loop — "this tab reloaded once for this same failure
     * and came back into it" — and a load that produced a character payload is
     * exactly the proof that it is not the same failure any more.
     *
     * Called with the payload in hand, not merely when a socket opens: a socket
     * that opens and then misses its one-shot message is the failure, so
     * clearing on `open` would clear the guard in the very case it exists for
     * and re-arm the loop.
     *
     * Every storage access is individually non-fatal. A tab that cannot clear
     * the marks is left exactly where it is today — recovery unavailable — which
     * costs a toast, never a loop.
     * @private
     */
    _clearRecoveryGuards() {
        // The in-memory twin of the close mark. Cleared alongside the stored
        // one so the two cannot disagree within a page: leaving it set would
        // keep refusing the close on a page that has been told it may try again.
        this._reconnectRecoveryAttempted = false;

        for (const key of RECOVERY_GUARD_KEYS) {
            try {
                window.sessionStorage?.removeItem(key);
            } catch {
                // Site data blocked, a hardened profile, a non-browser host.
                // The mark stays set and recovery stays unavailable in this
                // tab — the behaviour that shipped, and never a loop.
            }
        }
    }

    /**
     * Note that the player has begun using this page.
     *
     * Capture-phase and `once` per event type, so the listeners remove
     * themselves after the first interaction and cost nothing for the rest of
     * the session. Installed from `initialize()` rather than the constructor:
     * the constructor runs at module evaluation, which on a userscript at
     * `document-start` can be before there is a document to listen on.
     * @private
     */
    _watchForUserInteraction() {
        if (this._interactionWatchInstalled) return;
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

        this._interactionWatchInstalled = true;
        const mark = () => {
            this._pageInteracted = true;
        };
        for (const type of INTERACTION_EVENTS) {
            window.addEventListener(type, mark, { capture: true, once: true, passive: true });
        }
    }

    /**
     * Perform the recovery reload.
     *
     * Its own method so both callers — the automatic path and the toast's
     * button — go through one place, and so a test can watch for it without
     * navigating the test environment.
     * @private
     */
    _performReload() {
        window.location.reload();
    }

    /**
     * Say why the character payload never arrived, telling the two causes apart.
     *
     * `init_character_data` is sent once, right after the socket opens, and
     * nothing ever replays it. If our `MessageEvent.data` getter was installed a
     * moment late — a slow start, several userscripts sharing the page — that one
     * message is gone for the whole session, while the very same hook goes on
     * delivering every later message perfectly. The script then looks completely
     * dead (no character id, empty inventory) with a working hook underneath.
     *
     * So the state is decided by whether *any* frame has reached the hook:
     * - nothing at all: the hook really may have failed, and the original
     *   wording is the right one;
     * - frames arriving, no character payload: the hook is fine and the one-shot
     *   message was missed. Saying "WebSocket hook may have failed" here sends
     *   the reader hunting a hook that is demonstrably working — that sentence
     *   is why this failure needed a live probe to diagnose.
     * @private
     */
    _reportMissingCharacterData() {
        // Number() rather than a truthiness check so a hook stub without the
        // counter (older build, a test double) is read as "unknown", i.e. zero,
        // and keeps the conservative original message.
        const messagesSeen = Number(this.webSocketHook?.messagesSeen) || 0;

        if (this._missedCharacterDataReported) {
            // The early recovery path already said all of this and acted on it.
            return;
        }
        this._missedCharacterDataReported = true;

        if (messagesSeen === 0) {
            console.error(
                '[DataManager] Character data not received after 30 seconds. WebSocket hook may have failed.'
            );
            return;
        }

        console.error(
            `[DataManager] Character data not received after 30 seconds, but ${messagesSeen} other WebSocket messages have arrived — the hook is working. init_character_data is sent once, just after the socket opens, and this page started listening too late to catch it; nothing replays it. Reload the page to recover.`
        );

        // Why the automatic reload did not fire here: this path is the backstop
        // for the case the hook could *not* prove. It attached to the game's
        // socket during the handshake, so the opening payload should have
        // reached us and something else has gone wrong — a cause a reload may
        // not fix. Reloading a page on a guess is not recovery, so it is offered
        // rather than taken. See `_canRecoverEarly` for the evidenced case.
        console.error(
            '[DataManager] Automatic recovery was not attempted: the hook was in place before this socket opened, so the payload should not have been missed and the cause is something else. Offering a reload.'
        );

        this._offerReloadForMissedCharacterData();
    }

    /**
     * Offer the reload that recovers a missed character payload, for every case
     * where taking it automatically would not be safe.
     *
     * Reloading is the only recovery there is (see the commit body for the
     * routes that were ruled out). {@link _recoverMissedCharacterData} takes it
     * without asking on a page that has proven the payload was missed and that
     * nobody has touched yet; everything else — an unproven cause, a tab that
     * has already tried it, a page the player has started using — arrives here,
     * because an unconditional `location.reload()` could land mid-dungeon. One
     * persistent toast, shown at most once per page, dismissed the moment a real
     * `init_character_data` turns up late.
     *
     * @param {Object} [options] - Offer options
     * @param {boolean} [options.afterFailedReconnect] - True when the recovery
     *   already closed the socket and no reconnect brought the payload back.
     *   The usual "the game itself is unaffected" line is then false — there is
     *   no socket — so a different sentence is used.
     * @private
     */
    _offerReloadForMissedCharacterData(options = {}) {
        if (this.missedCharacterDataPrompt) return;

        try {
            if (typeof window === 'undefined') return;

            // Late-bound through the published global on purpose: this module is
            // in the Core bundle, which loads before Utils, so importing the
            // toast here would either fail or duplicate it into both bundles.
            const showToast = window.Toolasha?.Utils?.toast?.showToast;
            if (typeof showToast !== 'function') return;

            const message = options.afterFailedReconnect
                ? "Toollennium missed this login's character data, so its panels are empty, and reconnecting did not bring it back. Reload the page when convenient to restore Toollennium and the game connection."
                : "Toollennium missed this login's character data, so its panels are empty. The game itself is unaffected — reload the page when convenient to bring Toollennium back.";

            const logEntry = recordReloadPrompt({
                source: 'recovery',
                kind: 'recovery',
                message,
                records: ['Character data (init_character_data)'],
                characterId: this.getCurrentCharacterId?.() ?? null,
            });
            this.missedCharacterDataLogEntry = logEntry;
            this.missedCharacterDataPrompt =
                showToast(message, {
                    kind: 'warn',
                    duration: 0,
                    action: {
                        label: 'Reload the page',
                        onClick: () => {
                            logEntry.settle('reloaded');
                            this._performReload();
                        },
                    },
                    onClose: () => logEntry.settle('dismissed'),
                }) || null;
        } catch (error) {
            // A page with no DOM, or a Utils bundle that never loaded, must not
            // turn a diagnostic into a thrown error inside an interval callback.
            console.error('[DataManager] Could not offer the recovery reload:', error);
        }
    }

    /**
     * Take the reload offer away once genuine character data lands.
     *
     * The real `init_character_data` always wins: if it turns up after the
     * 30-second mark the prompt is stale, and leaving it up would tell the
     * player to reload a session that has just recovered on its own.
     * @private
     */
    _dismissMissedCharacterDataPrompt() {
        const prompt = this.missedCharacterDataPrompt;
        if (!prompt) return;

        this.missedCharacterDataPrompt = null;
        try {
            prompt.dismiss?.();
        } catch {
            // Already gone (dismissed by hand, or its container removed)
        }
    }

    /**
     * Cleanup polling intervals
     */
    cleanupIntervals() {
        if (this.loadRetryInterval) {
            clearInterval(this.loadRetryInterval);
            this.loadRetryInterval = null;
        }

        if (this.fallbackInterval) {
            clearInterval(this.fallbackInterval);
            this.fallbackInterval = null;
        }

        if (this._reconnectRecoveryTimeout) {
            clearTimeout(this._reconnectRecoveryTimeout);
            this._reconnectRecoveryTimeout = null;
        }

        if (this._simSnapshotRefreshTimer) {
            clearTimeout(this._simSnapshotRefreshTimer);
            this._simSnapshotRefreshTimer = null;
        }
    }

    /**
     * Attempt to load static game data
     * @returns {boolean} True if successful, false if needs retry
     * @private
     */
    tryLoadStaticData() {
        try {
            if (typeof localStorageUtil !== 'undefined' && typeof localStorageUtil.getInitClientData === 'function') {
                // A copy taken off the socket is the server's current data. The
                // game stores that same copy, but storing a multi-MB value can
                // fail, so the stored one may be older: never trade down to it.
                if (this._clientDataFromWire && this.initClientData) return true;
                const data = localStorageUtil.getInitClientData();
                if (data && Object.keys(data).length > 0) {
                    const indexes = buildMonsterIndexes(data);
                    this.initClientData = data;
                    this.monsterSortIndexMap = indexes.sortIndexMap;
                    this.bossMonsterHrids = indexes.bossHrids;

                    return true;
                }
            }
            return false;
        } catch (error) {
            console.error('[Data Manager] Failed to load init_client_data:', error);
            return false;
        }
    }

    /**
     * The game's official market-value map, decompressed by the game's own util.
     *
     * Published since the 8/13/2026 update: an estimated value for every item and
     * enhancement level — the figure behind the inventory's "Total Market Value"
     * and the tradable range. Raw reader only; caching and band derivation live in
     * utils/market-values.js. The util may be absent (before a character loads), so
     * a missing util is a normal no-data, not an error.
     * @returns {{marketValuesVersion: number, marketItemValues: Object}|null}
     */
    getMarketItemValues() {
        try {
            if (typeof localStorageUtil !== 'undefined' && typeof localStorageUtil.getMarketItemValues === 'function') {
                return localStorageUtil.getMarketItemValues();
            }
            return null;
        } catch (error) {
            console.error('[Data Manager] Failed to read market item values:', error);
            return null;
        }
    }

    /**
     * Handle one init_character_data message.
     *
     * Runs serialised behind {@link _switchChain}: the teardown below suspends,
     * and a second init running through it concurrently would apply the newer
     * character's data to the older character's arrays.
     * @param {object} data - The init_character_data payload
     * @param {number} arrivedAt - When the message arrived, for rapid-switch detection
     * @param {Object|null} [ownerSocket] - The socket this init came from, captured
     *   synchronously by `_bindActiveSocket` before this call was even queued behind
     *   `_switchChain`. Used to tell whether a stashed `_pendingItemMarksUpdate`
     *   belongs to THIS call's character rather than a later one queued behind it.
     * @param {number|null} [ownerInitGeneration] - The exact queued init, including repeated same-socket inits
     * @private
     */
    async _handleInitCharacterData(data, arrivedAt, ownerSocket = null, ownerInitGeneration = null) {
        // Detect character switch
        const newCharacterId = data.character?.id;
        const newCharacterName = data.character?.name;

        // Validate character data before processing
        if (!newCharacterId || !newCharacterName) {
            console.error('[DataManager] Invalid character data received:', {
                hasCharacter: !!data.character,
                hasId: !!newCharacterId,
                hasName: !!newCharacterName,
            });
            return; // Don't process invalid character data
        }

        // Track whether this is a character switch or first load
        let isCharacterSwitch = false;

        // Check if this is a character switch (not first load)
        if (this.currentCharacterId && this.currentCharacterId !== newCharacterId) {
            isCharacterSwitch = true;

            // Rapid-switch detection.
            //
            // The guard this replaces has been wrong twice. First it
            // `return`ed, throwing away the whole message: the new
            // character's data was never stored, so every reader went on
            // serving the previous character's skills, items and actions
            // until another init arrived. Then it kept the data update but
            // skipped `character_switching`/`character_switched` when two
            // switches landed under a second apart — and those events are
            // not incidental to a switch, they *are* the switch. They are
            // what reloads the per-character settings and what gives every
            // feature its one chance to persist and clear the departing
            // character's state, and skipping them left the second character
            // running on the first character's settings until some later,
            // slower switch happened to fix it. Four characters in one
            // browser is exactly the case that never gets that slow switch.
            //
            // Both halves of the lifecycle now always fire, in the same order
            // and at the same points as a slow switch. The expensive part —
            // tearing down and re-initialising a hundred features — is
            // coalesced in feature-registry instead, which is the module that
            // owns the feature layer and already serializes the whole
            // lifecycle: a burst tears down once and re-initialises once, for
            // whichever character is still current when it settles. See
            // setupCharacterSwitchHandler().
            const now = arrivedAt;
            const isRapidSwitch = Boolean(
                this.lastCharacterSwitchTime && now - this.lastCharacterSwitchTime < RAPID_SWITCH_WINDOW_MS
            );

            // Raised before the first await, not after: everything from here to
            // the re-init belongs to the departing character, and a message
            // landing in one of those suspension points must see that a switch
            // is in flight rather than write into the old character's state.
            this.isCharacterSwitching = true;
            // A snapshot written for the departing character does not carry over: refreshes resume only after
            // this session writes one for a character again (coming back to this one included)
            this._simSnapshotCharacterId = null;
            if (this._simSnapshotRefreshTimer) {
                clearTimeout(this._simSnapshotRefreshTimer);
                this._simSnapshotRefreshTimer = null;
            }
            // Marks along the switch (names prefixed `switch:`, `to` says which
            // switch in a burst): the departing character's waits, split.
            performanceMonitor.mark('switch:requested', { to: newCharacterId, rapid: isRapidSwitch });

            if (isRapidSwitch) {
                console.warn(
                    '[Toolasha] Rapid character switch (<1s since last); feature teardown will be coalesced with the rest of the burst'
                );
            }
            this.lastCharacterSwitchTime = now;

            // Flush pending storage writes before anything tears down.
            //
            // This used to be a `setTimeout(…, 0)` whose promise nobody
            // waited for, so the flush raced the switch: the writes it was
            // draining belong to the *old* character, and a feature that
            // rewrote its state during cleanup could land on top of them.
            // Awaiting it costs one macrotask and makes the ordering real.
            //
            // Run for a rapid switch too. The writes being drained belong to
            // the character that is departing *this* switch, and a burst
            // departs a different character each time; skipping the flush
            // mid-burst leaves those writes to be picked up after
            // currentCharacterId has moved on.
            try {
                if (storage && typeof storage.flushAll === 'function') {
                    await storage.flushAll();
                }
            } catch (error) {
                console.error('[Toolasha] Failed to flush storage before character switch:', error);
            }

            performanceMonitor.mark('switch:storageFlushed', { to: newCharacterId });

            // Emit character_switching event (cleanup phase).
            //
            // Before currentCharacterId moves, always: a listener that reads
            // "the current character" here is persisting the departing one's
            // state, and this is its only chance to.
            //
            // Awaited: a listener that persists the departing character's
            // state must land before the teardown below starts clearing that
            // state out from under it.
            await this.emit('character_switching', {
                oldId: this.currentCharacterId,
                newId: newCharacterId,
                oldName: this.currentCharacterName,
                newName: newCharacterName,
            });

            // The awaited emit above includes the feature layer's teardown
            performanceMonitor.mark('switch:teardownDone', { to: newCharacterId });

            // Update character tracking
            this.currentCharacterId = newCharacterId;
            this.currentCharacterName = newCharacterName;
            this.currentCharacterGameMode = data.character?.gameMode || null;

            // Clear old character data
            this.characterData = null;
            this.characterMonsters = null;
            this.characterCollections = null;
            this.characterCollectionsAt = null;
            this.characterSkills = null;
            this.characterItems = null;
            this._itemIndexById = null;
            this.characterActions = [];
            this.characterQuests = [];
            this.characterEquipment.clear();
            this.characterHouseRooms.clear();
            this.actionTypeDrinkSlotsMap.clear();
            this.buffStateVersion++;
            this._runningLoadoutSignature = null;
            this.personalActionTypeBuffsMap = {};
            this.characterGuildBuffMap = {};
            this.guildBuildingLevelMap = {};
            this.guildShrineCapturedAt = null;
            this.guildShrineHydrated = false;
            this.guildShrineHydration = null;
            this._guildBuffMapKnown = false;
            this._guildBuildingMapKnown = false;
            this.guildShrineGuildId = null;
            this.battleData = null;
            this.battleDataReceivedAt = null;
            this.battlePartyRoster = null;
            this.actionUnitBoundary = null;

            // Reset switching flag (cleanup complete, ready for re-init)
            this.isCharacterSwitching = false;
            performanceMonitor.mark('switch:dataCleared', { to: newCharacterId });

            // Emit character_switched event (ready for re-init).
            // Paired with character_switching — one of each, per switch,
            // always, so feature-registry never sees a re-init without a
            // teardown or a teardown without a re-init to answer it.
            this.emit('character_switched', {
                newId: newCharacterId,
                newName: newCharacterName,
            });
        } else if (!this.currentCharacterId) {
            // First load - set character tracking
            this.currentCharacterId = newCharacterId;
            this.currentCharacterName = newCharacterName;
            this.currentCharacterGameMode = data.character?.gameMode || null;
        }

        // Process new character data normally
        this.characterData = data;
        if (
            this.activeSocket === ownerSocket &&
            this._activeSocketInitGeneration === ownerInitGeneration &&
            String(this.activeSocketCharacterId) === String(newCharacterId)
        )
            this._activeSocketAwaitingCharacter = false;
        const pendingLoadouts = this._pendingLoadoutsUpdate;
        if (
            pendingLoadouts?.socket === ownerSocket &&
            pendingLoadouts.initGeneration === ownerInitGeneration &&
            (!pendingLoadouts.characterId || String(pendingLoadouts.characterId) === String(newCharacterId))
        ) {
            this._pendingLoadoutsUpdate = null;
            this.characterData.characterLoadoutMap = pendingLoadouts.loadoutMap;
        }
        this.partyInfoReceivedAt = arrivedAt;
        this.partyInfoSource = 'login';
        // A mark update from this same character's socket that arrived while the
        // switch above was still clearing/replacing characterData — see the
        // item_marks_updated handler — is applied now that characterData is this
        // character's own object, rather than lost to it never having landed
        // anywhere durable. Only THIS call's own stash: during an overlapping
        // A→B→C switch, a stash left behind while B was still suspended can belong
        // to C, queued right behind it — applying it here would hand B a lock list
        // that was never verified as theirs, and leave it unclaimed for C's own
        // handler below. `characterID` on each entry (when present) is a second,
        // independent check against the same mistake.
        if (this._pendingItemMarksUpdate && this._pendingItemMarksUpdate.socket === ownerSocket) {
            const pendingMarks = this._pendingItemMarksUpdate.marks;
            this._pendingItemMarksUpdate = null;
            // A malformed entry must not throw here: this runs inside the character switch, and a
            // throw would abort the whole init instead of just dropping an unusable mark list
            const belongsToThisCharacter =
                Array.isArray(pendingMarks) &&
                pendingMarks.every(
                    (mark) =>
                        mark && typeof mark === 'object' && (!mark.characterID || mark.characterID === newCharacterId)
                );
            if (belongsToThisCharacter) {
                this.characterData.characterItemMarks = pendingMarks;
            }
        }
        this.characterSkills = data.characterSkills;
        this.characterItems = data.characterItems;
        this._itemIndexById = null; // Rebuilt lazily against the new inventory
        this.characterActions = [...data.characterActions];
        this._sortActionsByOrdinal();
        this._noteRunningLoadout();
        this.characterQuests = data.characterQuests || [];

        // Re-establish the current-unit timing boundary for whatever action is now
        // front-most. A reload or a switch back to this character keeps a still-valid
        // boundary instead of discarding it; anything else falls back to a fresh one.
        await this._restoreActionUnitBoundary(newCharacterId);

        // Build equipment map. From nothing: the login list is the whole of what is worn, and a reconnect
        // to the same character has not been through the switch's clearing above
        this.characterEquipment.clear();
        this.updateEquipmentMap(data.characterItems);

        // Build house room map
        this.updateHouseRoomMap(data.characterHouseRoomMap);

        // Build drink slots map (tea buffs)
        this.updateDrinkSlotsMap(data.actionTypeDrinkSlotsMap);
        // The character's talismans arrive with the init snapshot; a memo built before them is stale
        this.buffStateVersion++;

        // Load personal buffs (seal buffs from Labyrinth). A login without them means none are running, which
        // a reconnect must take as well: one that ended while disconnected sends nothing later
        this.personalActionTypeBuffsMap = data.personalActionTypeBuffsMap || {};

        // Load guild buff levels and shrine/building levels
        this.characterGuildBuffMap = data.characterGuildBuffMap || {};
        this.guildBuildingLevelMap = data.guildBuildingLevelMap || {};
        if (mapSize(this.characterGuildBuffMap) > 0 || mapSize(this.guildBuildingLevelMap) > 0) {
            this.guildShrineCapturedAt = Date.now();
            this.guildShrineHydrated = false;
        }

        // A login that leaves a map out says nothing about it, so that gap is
        // filled from the last reading; a live message later overwrites it.
        // A login that carries one is the answer even when it is empty (a new
        // guild that has built nothing sends `{}`): the saved reading may be
        // from a guild the character has left. Not awaited, so a slow
        // IndexedDB cannot hold up feature initialization.
        this._guildBuffMapKnown = Boolean(data.characterGuildBuffMap);
        this._guildBuildingMapKnown = Boolean(data.guildBuildingLevelMap);
        this.guildShrineHydration = this.hydrateGuildShrineLevels();

        // Clear switching flag
        this.isCharacterSwitching = false;

        // Emit character_initialized event (trigger feature initialization)
        // Include flag to indicate if this is a character switch vs first load
        // IMPORTANT: Mutate data object instead of spreading to avoid copying MB of data
        // characterData, not `data`: a listing update replaces the object, and features read this one
        this.characterData._isCharacterSwitch = isCharacterSwitch;
        this.emit('character_initialized', this.characterData);

        connectionState.handleCharacterInitialized(data);

        // What this login's socket sent while the work above was under way, once the listeners of that event have
        // run: a feature resets or takes its baseline from the login there, so a message it saw before would be
        // forgotten or counted twice. This timer is set after the one `emit` defers to, so it runs next, whether
        // or not anybody listens. A login that starts meanwhile has already ended this hold (see _bindActiveSocket)
        if (this._loginHold?.generation !== ownerInitGeneration) return;
        this._loginHold.installed = true;
        await new Promise((resolve) => setTimeout(resolve, 0));
        this._endLoginHold(ownerInitGeneration, newCharacterId);
    }

    /**
     * Setup WebSocket message handlers
     * Listens for game data updates
     */
    setupMessageHandlers() {
        // Static game data, sent when the stored copy is older than the server's
        // (the first load after a game patch). Not tied to the active socket: it
        // is the same for every character.
        this.webSocketHook.on('init_client_data', (data) => {
            try {
                this._applyWireClientData(data);
            } catch (error) {
                console.error('[Data Manager] init_client_data handling failed:', error);
            }
        });

        // Handle init_character_data (player data on login/refresh)
        //
        // The body suspends (storage flush, awaited listeners), so two inits
        // arriving close together would otherwise interleave mid-teardown.
        // They are queued behind one another instead; the arrival timestamp is
        // captured here so the rapid-switch guard still measures when the
        // messages showed up, not when the queue got round to them.
        this.webSocketHook.on('init_character_data', (data, context) => {
            const arrivedAt = Date.now();

            // Genuine data always beats the recovery offer, however late it is:
            // taken back here, synchronously, rather than after the queued
            // handler runs, so the player is never told to reload a session
            // that has already recovered.
            this._dismissMissedCharacterDataPrompt();

            // The payload is in hand, so this tab's one recovery close and one
            // recovery reload are spent on a failure that is over. Gated on the
            // payload naming a character, because that is what
            // _handleInitCharacterData insists on before it stores anything: a
            // malformed message is not a load that worked.
            if (data?.character?.id && data.character?.name) {
                this._clearRecoveryGuards();
            }

            // Bind ownership HERE, synchronously, and not inside
            // _handleInitCharacterData. That handler runs deferred behind
            // _switchChain — it may not start until a previous init's storage flush
            // and awaited character_switching listeners have finished. Everything the
            // old socket delivers during that drain would still be accepted if the
            // binding waited for the handler to run, which is precisely the window
            // this is meant to close.
            const ownerInitGeneration = this._bindActiveSocket(data, context);

            const ownerSocket = context?.socket ?? null;
            this._switchChain = (this._switchChain || Promise.resolve())
                .then(() => this._handleInitCharacterData(data, arrivedAt, ownerSocket, ownerInitGeneration))
                .catch((error) => {
                    console.error('[DataManager] init_character_data handling failed:', error);
                    // The flag is raised before the teardown; a throw part way
                    // through it would otherwise block feature init for good.
                    this.isCharacterSwitching = false;
                    // A stash left over from this failed switch belongs to a characterData
                    // that never landed; applying it to whatever init succeeds next would
                    // hand that character marks that were never verified as theirs. Only
                    // drop it here when it is actually this failed call's own stash — one
                    // belonging to a different (still in-flight, or already-succeeded)
                    // socket must survive for that socket's own handler to consume.
                    if (this._pendingItemMarksUpdate?.socket === ownerSocket) {
                        this._pendingItemMarksUpdate = null;
                    }
                    const pendingLoadouts = this._pendingLoadoutsUpdate;
                    if (
                        pendingLoadouts?.socket === ownerSocket &&
                        pendingLoadouts.initGeneration === ownerInitGeneration &&
                        (!pendingLoadouts.characterId ||
                            String(pendingLoadouts.characterId) === String(data?.character?.id))
                    ) {
                        this._pendingLoadoutsUpdate = null;
                    }
                    // Nor may it go on holding this socket's messages from every listener
                    this._endLoginHold(ownerInitGeneration, data?.character?.id);
                });
            return this._switchChain;
        });

        // Handle actions_updated (action queue changes)
        this.webSocketHook.on('actions_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            // Merge exactly as the game client's own handler does, so the cached
            // queue is the list the game renders: a finished action is dropped, a
            // known id is replaced where it stands, a new one is appended, and the
            // list is re-sorted only when an ordinal moved or an action arrived.
            // Replacing in place rather than dropping and re-appending is what
            // keeps equal sort keys in the game's order. The id index keeps a full
            // queue reorder (30-odd actions against a 30-entry list) to one pass.
            let list = [...this.characterActions];
            let indexById = null;
            let changed = false;
            for (const action of data.endCharacterActions || []) {
                if (!action) continue;
                if (action.isDone) {
                    list = list.filter((existing) => existing.id !== action.id);
                    indexById = null;
                    continue;
                }
                if (!indexById) {
                    indexById = new Map();
                    for (let i = 0; i < list.length; i++) {
                        if (!indexById.has(list[i].id)) indexById.set(list[i].id, i);
                    }
                }
                const index = indexById.get(action.id);
                if (index === undefined) {
                    indexById.set(action.id, list.length);
                    list.push(action);
                    changed = true;
                } else {
                    if (list[index].ordinal !== action.ordinal) changed = true;
                    list[index] = action;
                }
            }
            this.characterActions = list;
            if (changed) this._sortActionsByOrdinal();

            // A different action taking the front slot starts that action's first unit now
            this._syncActionUnitBoundary();
            this._noteRunningLoadout();

            this.emit('actions_updated', data);
        });

        // The login copy of the loadouts is what later readers trust, so it follows the game's updates
        this.webSocketHook.on('loadouts_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            const loadoutMap = data?.characterLoadoutMap;
            if (!loadoutMap || typeof loadoutMap !== 'object' || Array.isArray(loadoutMap)) return;
            const ownerId = this.activeSocket ? this.activeSocketCharacterId : null;
            const expectedId = ownerId || (!this.isCharacterSwitching ? this.currentCharacterId : null);
            if (
                Object.values(loadoutMap).some(
                    (loadout) =>
                        !loadout ||
                        typeof loadout !== 'object' ||
                        (expectedId && loadout.characterID && String(loadout.characterID) !== String(expectedId))
                )
            )
                return;
            if (!this.isFromInitializedCharacter(context) || !this.characterData) {
                // The arriving connection is already active while the departing character's flush
                // and teardown are still awaited. Keep its latest map, including an intentional
                // empty map, for that connection's init instead of changing the departing data.
                this._pendingLoadoutsUpdate = {
                    socket: context?.socket ?? null,
                    characterId: ownerId,
                    initGeneration: this._activeSocketInitGeneration,
                    loadoutMap,
                };
                return;
            }
            this.characterData.characterLoadoutMap = loadoutMap;
        });

        // Handle action_completed (action progress)
        this.webSocketHook.on('action_completed', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            const action = data.endCharacterAction;
            if (action.isDone === false) {
                for (let i = 0; i < this.characterActions.length; i++) {
                    if (this.characterActions[i].id === action.id) {
                        // Replace the entire cached action with fresh data from the server
                        // This keeps primaryItemHash, enhancingMaxLevel, etc. up to date
                        this.characterActions[i] = action;
                        break;
                    }
                }
                // A repeating action is requeued with a higher ordinal in place
                this._sortActionsByOrdinal();
            }
            // Before any emit below, so a listener reads figures for the action now running
            this._noteRunningLoadout();

            // An `isDone: false` continuation is the server telling us one unit finished and
            // the next began — the one instant we can date a unit boundary from directly
            this._syncActionUnitBoundary();

            // A task's progress rides here, not on quests_updated (read live 2026-12-12: {id, currentCount: 1,
            // goalCount: 236, …} on the action that advanced it, an empty list on one that did not).
            // Not between two characters, while the lists are cleared: a late action's task is the old one's
            if (this.characterItems) this._mergeQuests(data.endCharacterQuests);

            // CRITICAL: Update inventory from action_completed (this is how inventory updates during gathering!)
            if (data.endCharacterItems && Array.isArray(data.endCharacterItems) && this.characterItems) {
                for (const endItem of data.endCharacterItems) {
                    // Only update inventory items
                    if (endItem.itemLocationHrid !== '/item_locations/inventory') {
                        continue;
                    }

                    // Find and update the item in inventory
                    const index = this._itemIndexOf(endItem.id);
                    if (index !== -1) {
                        // Update existing item
                        this._noteDrinkStockChange(
                            endItem.itemHrid ?? this.characterItems[index].itemHrid,
                            this._inventoryCountOf(this.characterItems[index]),
                            endItem.count || 0
                        );
                        if (endItem.count === 0) {
                            // Used up (a craft took the last of it): gone, as in items_updated
                            this.characterItems.splice(index, 1);
                            this._itemIndexById = null;
                        } else {
                            this.characterItems[index].count = endItem.count;
                        }
                    } else if (endItem.count !== 0) {
                        // Add new item to inventory
                        this._noteDrinkStockChange(endItem.itemHrid, 0, endItem.count || 0);
                        this._pushItem(endItem);
                    }
                }

                // Notify items_updated listeners (e.g. networth) of the inventory change
                this.emit('items_updated', data);
            }

            // CRITICAL: Update skill experience from action_completed (this is how XP updates in real-time!)
            if (data.endCharacterSkills && Array.isArray(data.endCharacterSkills) && this.characterSkills) {
                for (const updatedSkill of data.endCharacterSkills) {
                    const skill = this.characterSkills.find((s) => s.skillHrid === updatedSkill.skillHrid);
                    if (skill) {
                        // Update experience (and level if it changed)
                        skill.experience = updatedSkill.experience;
                        if (updatedSkill.level !== undefined) {
                            skill.level = updatedSkill.level;
                        }
                    }
                }
            }

            // Ability experience ticks during a fight. Progress only — the kit
            // itself is never reshuffled from here (see character-abilities.js)
            if (Array.isArray(data.endCharacterAbilities) && this.characterData) {
                this.characterData.characterAbilities = mergeOwnedAbilities(
                    this.characterData.characterAbilities,
                    data.endCharacterAbilities
                );
                if (this.characterData.combatUnit) {
                    this.characterData.combatUnit.combatAbilities = applyAbilityProgress(
                        this.characterData.combatUnit.combatAbilities,
                        data.endCharacterAbilities
                    );
                }
            }

            this.emit('action_completed', data);
        });

        // Handle abilities_updated (equip, unequip, level up)
        //
        // Nothing applied these before, so `combatUnit.combatAbilities` was
        // frozen at whatever login reported and every ability change since was
        // invisible to the combat sim. That is most visible around the
        // labyrinth, which equips a loadout per room and restores on exit:
        // equipment tracked those swaps because items_updated was handled, and
        // abilities did not because this message was not.
        this.webSocketHook.on('abilities_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.applyAbilityUpdates(data.endCharacterAbilities)) {
                this.emit('abilities_updated', data);
            }
        });

        // talismans_updated: a delta, like abilities_updated. The game merges `endCharacterTalismans`
        // into its map by id and then removes `deletedTalismanIds` (updateCharacterTalismans).
        this.webSocketHook.on('talismans_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            // Never applied to a departing character: one that lands mid-switch is held for the
            // arriving character (see _bindActiveSocket), and anything else is dropped here.
            if (!this.isFromInitializedCharacter(context) || !this.characterData) return;
            if (this.applyTalismanUpdates(data)) {
                this.scheduleSimulatorSnapshotRefresh();
                this.emit('talismans_updated', data);
            }
        });

        // party_updated: the game replaces its partyInfo wholesale on every change (join, leave,
        // leader, status), so the stored copy is replaced the same way.
        this.webSocketHook.on('party_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            this.applyPartyUpdate(data);
        });

        // character_stats_updated: fires on gear, house, buff and level changes with the whole
        // recomputed combatUnit and noncombatStats.
        this.webSocketHook.on('character_stats_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            this.applyCharacterStats(data);
        });

        // The Bestiary, as the Achievements tab fetches it (`get_monsters`):
        // one row per monster with its defeated count. Nothing asks for it
        // here — it arrives when the tab is opened or refreshed
        this.webSocketHook.on('monsters_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            if (!Array.isArray(data?.monsters)) return;
            this.characterMonsters = data.monsters;
            this.characterMonstersAt = this._messageTime();
            this.emit('monsters_updated', data);
        });

        // The Collections log, as the Achievements tab fetches it: one row per
        // collected item with its count. An item never collected is absent
        // (count 0). Like the Bestiary, it arrives only when the tab is opened
        this.webSocketHook.on('collections_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            if (!Array.isArray(data?.collections)) return;
            // A delta, as the game merges it: rows replace by itemHrid, new items are added. With
            // nothing held yet (null = not loaded, kept distinct from []) the list is taken as given
            this.characterCollections = Array.isArray(this.characterCollections)
                ? mergeCollectionRows(this.characterCollections, data.collections)
                : data.collections;
            this.characterCollectionsAt = this._messageTime();
            this.emit('collections_updated', data);
        });

        // Handle items_updated (inventory/equipment changes)
        this.webSocketHook.on('items_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (data.endCharacterItems) {
                if (!this.characterItems) {
                    this.emit('items_updated', data);
                    return;
                }
                // Update inventory items in-place (endCharacterItems contains only changed items, not full inventory)
                for (const item of data.endCharacterItems) {
                    const index = this._itemIndexOf(item.id);
                    if (index !== -1) {
                        const held = this.characterItems[index];
                        this._noteDrinkStockChange(
                            item.itemHrid ?? held.itemHrid,
                            this._inventoryCountOf(held),
                            this._inventoryCountOf({ ...held, ...item })
                        );
                        if (item.count === 0) {
                            // count 0 means removed from this location (e.g. equipped from inventory)
                            this.characterItems.splice(index, 1);
                            // Every position after the hole moved; cheaper to
                            // rebuild than to patch, and removals are rare next
                            // to the count updates above.
                            this._itemIndexById = null;
                        } else {
                            // Update existing item (count and location may have changed, e.g. unequip)
                            this.characterItems[index] = { ...this.characterItems[index], ...item };
                        }
                    } else if (item.count > 0) {
                        // New item in inventory or equipment slot
                        this._noteDrinkStockChange(item.itemHrid, 0, this._inventoryCountOf(item));
                        this._pushItem(item);
                    }
                }

                this.updateEquipmentMap(data.endCharacterItems);
            }

            this.emit('items_updated', data);
        });

        // Handle market_listings_updated (this character's own market orders — character-
        // scoped, unlike the global order books below)
        this.webSocketHook.on('market_listings_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (!this.characterData || !Array.isArray(data?.endMarketListings)) {
                return;
            }

            const currentListings = Array.isArray(this.characterData.myMarketListings)
                ? this.characterData.myMarketListings
                : [];
            const updatedListings = mergeMarketListings(currentListings, data.endMarketListings);

            this.characterData = {
                ...this.characterData,
                myMarketListings: updatedListings,
            };

            this.emit('market_listings_updated', {
                ...data,
                myMarketListings: updatedListings,
            });
        });

        // Handle market_item_order_books_updated (order book updates). Genuinely global
        // market data — the same book whichever character is looking at it — so it is
        // deliberately left unguarded by the socket-ownership check.
        this.webSocketHook.on('market_item_order_books_updated', (data) => {
            if (data?.marketItemOrderBooks) {
                this._lastOrderBooks = data;
                this._lastOrderBooksAt = this._messageTime();
            }
            this.emit('market_item_order_books_updated', data);
        });

        // Handle market_item_values_updated (the official value map refreshing
        // mid-session). Global market data like the order books above, so it is
        // deliberately left unguarded by the socket-ownership check. Without it
        // the value map is only ever re-read out of localStorage on a 30-second
        // throttle, so every consumer of the official values — networth's
        // officialValue source, the tradable-band clamp — trails a refresh.
        this.webSocketHook.on('market_item_values_updated', (data) => {
            this.emit('market_item_values_updated', data);
        });

        // Handle action_type_consumable_slots_updated (when user changes tea assignments)
        // updateDrinkSlotsMap clears the whole map before refilling, which is
        // only safe because this message always carries EVERY action type, not
        // just the changed one — measured on the test server 2026-08-29 by
        // swapping one crafting tea: all 13 action types in every payload, and
        // the message also streams during consumption with the full map each
        // time. A partial payload here would silently strip the other skills'
        // drink costs from the profit calculators until reload.
        this.webSocketHook.on('action_type_consumable_slots_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            // Update drink slots map with new consumables
            if (data.actionTypeDrinkSlotsMap) {
                this.updateDrinkSlotsMap(data.actionTypeDrinkSlotsMap);
            }
            // The simulator exports read food and drink off characterData, which is otherwise
            // the login snapshot; a slot swapped since then must reach them.
            if (this.characterData) {
                if (data.actionTypeFoodSlotsMap)
                    this.characterData.actionTypeFoodSlotsMap = data.actionTypeFoodSlotsMap;
                if (data.actionTypeDrinkSlotsMap) {
                    this.characterData.actionTypeDrinkSlotsMap = data.actionTypeDrinkSlotsMap;
                }
            }

            this.emit('consumables_updated', data);
        });

        // The live-buff family below. Every derived `*ActionTypeBuffsMap` on `characterData` was
        // written once, at init_character_data, and never again — so a house upgrade, an
        // achievement, a MooPass change, a re-equip, a tea swap or a guild buff purchase left
        // every reader (enhancement XP, action timing, the labyrinth clear rate, the tea
        // optimizer) computing against login-time buffs for the rest of the session. The server
        // replaces each map wholesale, so mirroring it is an assignment, not a merge; `undefined`
        // means "absent from this message" and is left alone, while an explicit empty map is a
        // real "those buffs are gone" and must be stored.

        // Handle consumable_buffs_updated (when buffs expire/refresh)
        this.webSocketHook.on('consumable_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (data.consumableActionTypeBuffsMap !== undefined && this.characterData) {
                this.characterData.consumableActionTypeBuffsMap = data.consumableActionTypeBuffsMap;
            }

            this.emit('consumable_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle community_buffs_updated (anyone donating changes levels and
        // expiry). Without this, every community buff level reads as it was at
        // login — the tea optimizer, efficiency and profit calculators all go
        // quietly stale as the server buff moves.
        // Server-wide buffs, the same for every character on the world — left unguarded
        // by the socket-ownership check for the same reason as the order books.
        this.webSocketHook.on('community_buffs_updated', (data) => {
            if (this.characterData) {
                if (Array.isArray(data.communityBuffs)) {
                    this.characterData.communityBuffs = data.communityBuffs;
                }
                if (data.communityActionTypeBuffsMap !== undefined) {
                    this.characterData.communityActionTypeBuffsMap = data.communityActionTypeBuffsMap;
                }
            }
            this.emit('community_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle personal_buffs_updated (seal buffs from Labyrinth)
        this.webSocketHook.on('personal_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (data.personalActionTypeBuffsMap !== undefined) {
                // Null is the game's own "none" here, and every reader indexes the map
                this.personalActionTypeBuffsMap = data.personalActionTypeBuffsMap || {};
                if (this.characterData) {
                    this.characterData.personalActionTypeBuffsMap = data.personalActionTypeBuffsMap;
                }
            }
            if (data.characterBuffs !== undefined && this.characterData) {
                this.characterData.characterBuffs = data.characterBuffs || [];
            }

            this.emit('personal_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle house_rooms_updated (when user upgrades house rooms)
        this.webSocketHook.on('house_rooms_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            // Update house room map with new levels. `updateHouseRoomMap` merges the
            // payload into the init snapshot on purpose — the message names the rooms
            // that changed, not the whole house — so nothing may assign the payload over
            // `characterData.characterHouseRoomMap` afterwards: that drops every room the
            // message did not mention, and the simulators' player DTO reads that map.
            if (data.characterHouseRoomMap !== undefined) {
                this.updateHouseRoomMap(data.characterHouseRoomMap);
            }
            if (data.houseActionTypeBuffsMap !== undefined && this.characterData) {
                this.characterData.houseActionTypeBuffsMap = data.houseActionTypeBuffsMap;
            }

            this.emit('house_rooms_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle achievement_buffs_updated (an achievement completing changes its action buffs)
        this.webSocketHook.on('achievement_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (data.achievementActionTypeBuffsMap !== undefined && this.characterData) {
                this.characterData.achievementActionTypeBuffsMap = data.achievementActionTypeBuffsMap;
            }

            this.emit('achievement_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle moo_pass_buffs_updated (a subscription starting, lapsing or changing tier)
        this.webSocketHook.on('moo_pass_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData) {
                if (data.mooPassBuffs !== undefined) this.characterData.mooPassBuffs = data.mooPassBuffs;
                if (data.mooPassActionTypeBuffsMap !== undefined) {
                    this.characterData.mooPassActionTypeBuffsMap = data.mooPassActionTypeBuffsMap;
                }
            }

            this.emit('moo_pass_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle equipment_buffs_updated (every re-equip, enhancement and loadout swap)
        this.webSocketHook.on('equipment_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData) {
                if (data.equipmentActionTypeBuffsMap !== undefined) {
                    this.characterData.equipmentActionTypeBuffsMap = data.equipmentActionTypeBuffsMap;
                }
                if (data.equipmentTaskActionBuffs !== undefined) {
                    this.characterData.equipmentTaskActionBuffs = data.equipmentTaskActionBuffs;
                }
            }

            this.emit('equipment_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle guild_buffs_updated (purchased shrine levels + the action buffs they grant).
        // The shrine *building's* unlocked cap rides on other guild traffic and is captured by
        // the shape-matched wildcard handler above, not here.
        this.webSocketHook.on('guild_buffs_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (data.guildActionTypeBuffsMap !== undefined && this.characterData) {
                this.characterData.guildActionTypeBuffsMap = data.guildActionTypeBuffsMap;
            }

            this.emit('guild_buffs_updated', data);
            this.emit('buffs_updated', data);
        });

        // Handle guild_updated / guild_characters_updated: the login copy of the guild must follow a
        // leave, a create or a join, or every reader keeps judging the player by the guild they left.
        // `guild: null` and `{}` are real data (a guildless character), not "not loaded". Each message
        // replaces its whole map. The shrine building levels are not written here: the shape-matched
        // wildcard handler (captureGuildShrineData) owns them and their persistence.
        // isFromInitializedCharacter, not just the active socket: between a new login binding its socket
        // and init swapping characterData, a guild message must not land in the previous character.
        // These handlers must register before the feature listeners that compare a frame's guild with
        // characterData.guild (guild-trials.js, guild-trial-damage.js); data-manager sets up first.
        this.webSocketHook.on('guild_updated', (data, context) => {
            if (!this.isFromInitializedCharacter(context) || !this.characterData || !data) return;
            if (data.guild !== undefined) this.characterData.guild = data.guild;
            if (data.guildWeeklyTrialSet !== undefined) {
                this.characterData.guildWeeklyTrialSet = data.guildWeeklyTrialSet;
            }
            if (data.guildTrialScheduleHourOffset !== undefined) {
                this.characterData.guildTrialScheduleHourOffset = data.guildTrialScheduleHourOffset;
            }
        });

        this.webSocketHook.on('guild_characters_updated', (data, context) => {
            if (!this.isFromInitializedCharacter(context) || !this.characterData || !data) return;
            const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
            if (isMap(data.guildCharacterMap)) this.characterData.guildCharacterMap = data.guildCharacterMap;
            if (isMap(data.guildSharableCharacterMap)) {
                this.characterData.guildSharableCharacterMap = data.guildSharableCharacterMap;
            }
            // The game replaces its sign-up levels from this message, an absent map meaning none
            this.characterData.guildTrialSignupLevelMap = isMap(data.guildTrialSignupLevelMap)
                ? data.guildTrialSignupLevelMap
                : {};
        });

        // Handle character_blocks_updated: the game replaces its whole block list from this message
        // (`blockedCharacterMap`, character id -> name; `{}` is a real, empty list). The login copy must follow
        // a mid-session block or unblock, or every reader keeps judging senders by the login-time list.
        // isFromInitializedCharacter: a late update from the departing character's socket must not set the
        // arriving character's list.
        this.webSocketHook.on('character_blocks_updated', (data, context) => {
            if (!this.isFromInitializedCharacter(context) || !this.characterData || !data) return;
            const map = data.blockedCharacterMap;
            if (map && typeof map === 'object' && !Array.isArray(map)) {
                this.characterData.blockedCharacterMap = map;
            }
        });

        // Handle skills_updated (when user gains skill levels)
        this.webSocketHook.on('skills_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            // The game's own handler reads `endCharacterSkills` (a partial list, merged by skillHrid) and
            // `endCharacterAbilities`; a full `characterSkills` is still accepted if one ever arrives
            if (Array.isArray(data.characterSkills)) {
                this.characterSkills = data.characterSkills;
                // Keep one array: action_completed levels mutate this.characterSkills in place,
                // and the simulator exports read characterData.characterSkills.
                if (this.characterData) this.characterData.characterSkills = data.characterSkills;
            }
            if (Array.isArray(data.endCharacterSkills)) {
                this.mergeSkillUpdates(data.endCharacterSkills);
            }
            if (this.applyAbilityUpdates(data.endCharacterAbilities)) {
                this.emit('abilities_updated', data);
            }

            this.emit('skills_updated', data);
        });

        // Combat triggers: all_combat_triggers_updated replaces both maps whole (a loadout
        // switch), combat_triggers_updated edits one ability's or consumable's list. Neither was
        // applied before, so characterData's trigger maps stayed at their login values and an
        // edited trigger did not reach the sim exports or the networth "equipped" set until a
        // reload. Synchronous with no await, so the socket guard is the whole character check:
        // a character swap replaces characterData and rebinds the socket before any of the
        // arriving character's messages are dispatched.
        this.webSocketHook.on('all_combat_triggers_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData) {
                if (data.abilityCombatTriggersMap !== undefined) {
                    this.characterData.abilityCombatTriggersMap = data.abilityCombatTriggersMap;
                }
                if (data.consumableCombatTriggersMap !== undefined) {
                    this.characterData.consumableCombatTriggersMap = data.consumableCombatTriggersMap;
                }
            }

            this.emit('all_combat_triggers_updated', data);
        });

        this.webSocketHook.on('combat_triggers_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData) {
                const isAbility = data.combatTriggerTypeHrid === '/combat_trigger_types/ability';
                if (isAbility && data.abilityHrid) {
                    this.characterData.abilityCombatTriggersMap = {
                        ...(this.characterData.abilityCombatTriggersMap || {}),
                        [data.abilityHrid]: data.combatTriggers,
                    };
                } else if (!isAbility && data.itemHrid) {
                    this.characterData.consumableCombatTriggersMap = {
                        ...(this.characterData.consumableCombatTriggersMap || {}),
                        [data.itemHrid]: data.combatTriggers,
                    };
                }
            }

            this.emit('combat_triggers_updated', data);
        });

        // Achievements completed or progressed mid-session. An incremental set, merged by
        // achievementHrid; without it characterData.characterAchievements (achievement combat
        // buffs in the sim exports and the Sim Editor) only reflected achievements as of login.
        this.webSocketHook.on('achievements_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData && Array.isArray(data.achievements) && data.achievements.length > 0) {
                const achievements = [...(this.characterData.characterAchievements || [])];
                for (const updated of data.achievements) {
                    if (!updated?.achievementHrid) continue;
                    const index = achievements.findIndex((a) => a?.achievementHrid === updated.achievementHrid);
                    if (index !== -1) achievements[index] = updated;
                    else achievements.push(updated);
                }
                this.characterData.characterAchievements = achievements;
            }

            this.emit('achievements_updated', data);
        });

        // Handle new_battle (combat start - for Combat Sim export on Steam)
        this.webSocketHook.on('new_battle', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            // Store battle data (includes party consumables)
            this.battleData = data;
            this.battleDataReceivedAt = this._messageTime();

            this._notePartyFromBattle(data);

            // The only message that carries the equipped kit whole rather than
            // as a delta, so it is the backstop: whatever the labyrinth did to
            // the loadout, the first battle after it settles the question.
            const battleKit = equippedAbilitiesFromBattle(data, {
                characterId: this.currentCharacterId,
                characterName: this.currentCharacterName,
            });
            const previous = this.characterData?.combatUnit?.combatAbilities;
            const fromBattle = battleKit
                ? slotBattleKit(battleKit, previous, this.characterData?.characterAbilities)
                : null;
            if (fromBattle && fromBattle.length > 0) {
                if (this.setEquippedAbilities(fromBattle) && abilityKitsDiffer(previous, fromBattle)) {
                    this.emit('abilities_updated', {
                        endCharacterAbilities: fromBattle,
                        source: 'new_battle',
                    });
                }
            }
        });

        // Guild shrine levels arrive on whichever message the server attaches
        // them to, and usually only once the guild panel has been opened. They
        // are matched by shape rather than by message type so a rename upstream
        // cannot quietly stop the capture — the check is two property reads.
        // Guarded like the rest: the levels it captures are cleared on a character
        // switch and re-read for the arriving character, so they are character-scoped
        // state even though the guild they describe may be shared. Registered after
        // the init handler above, and wildcards are dispatched after typed handlers,
        // so the arriving character's own init has already bound its socket by the
        // time this sees it.
        this.webSocketHook.on('*', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;
            // A login is the one message that is never held, so on a switch this sees it while the departing
            // character's state is still in place. That login's levels are set when it is installed.
            const departing = this.currentCharacterId && this.currentCharacterId !== data?.character?.id;
            if (data?.type === 'init_character_data' && departing) return;
            this.captureGuildShrineData(data);
        });

        // Handle character_info_updated (task slot changes, cooldown timestamps, etc.)
        this.webSocketHook.on('character_info_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData && data.characterInfo) {
                this.characterData.characterInfo = data.characterInfo;
            }
            this.emit('character_info_updated', data);
        });

        // Handle setting_updated (labyrinth skip thresholds, crate selection, etc.)
        this.webSocketHook.on('setting_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (this.characterData && data.characterSetting) {
                this.characterData.characterSetting = data.characterSetting;
            }
            this.emit('setting_updated', data);
        });

        // Handle labyrinth_updated: the game keeps the whole object as `characterLabyrinth` and
        // replaces it on every message (`null` included). The login copy is `characterData.labyrinth`;
        // without this it stayed at what login reported, so readers of the last run's torch, shroud,
        // beacon and crate tiers (the consumables panel's restock list, the run ledger's start-up read)
        // kept naming the tier from before the session's runs.
        this.webSocketHook.on('labyrinth_updated', (data, context) => {
            // Not just the active socket: while a new login is still loading, characterData is the old character's
            if (!this.isFromInitializedCharacter(context)) return;
            if (!this.characterData || !data || data.labyrinth === undefined) return;
            this.characterData.labyrinth = data.labyrinth;
        });

        // Handle quests_updated (keep characterQuests in sync mid-session)
        this.webSocketHook.on('quests_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            this._mergeQuests(data.endCharacterQuests);
            this.emit('quests_updated', data);
        });

        // Handle item_marks_updated (Favorite/Lock marks on items).
        //
        // init_character_data carries the initial `characterItemMarks` list as part of
        // `data` itself — see `_handleInitCharacterData`, which stores the whole payload
        // as `this.characterData` — so nothing special is needed there. This keeps that
        // list current for the rest of the session.
        //
        // Confirmed live on the test server: `{ type, characterItemMarks: [...] }`, the
        // full list under the same key `init_character_data` uses (unlocking everything
        // sends `characterItemMarks: []`, not an absent field). Still never throw on an
        // unexpected shape — log once and leave the existing marks in place — in case a
        // future patch changes it.
        //
        // `_bindActiveSocket` binds the arriving character's socket synchronously, before
        // `_handleInitCharacterData` (which can suspend for a while — storage flush,
        // awaited switch listeners) ever replaces `characterData` with that character's
        // own init. A mark update from that same (now active) socket can arrive in that
        // gap, while `characterData` still belongs to (or has just been cleared of) the
        // DEPARTING character — writing into it there is later thrown away wholesale when
        // the init snapshot lands, or dropped outright against a still-null characterData,
        // either way leaving the arriving character on stale lock state until some later
        // mark update happens to arrive. `isCharacterSwitching` is true for exactly that
        // window (see `_handleInitCharacterData`), so a message that clears the active-socket
        // check while it is still true is stashed instead, and applied once that same
        // handler replaces `characterData` — see the assignment there.
        this.webSocketHook.on('item_marks_updated', (data, context) => {
            if (!this._isFromActiveSocket(context)) return;

            if (!Array.isArray(data?.characterItemMarks)) {
                if (!this._itemMarksUnknownShapeLogged) {
                    this._itemMarksUnknownShapeLogged = true;
                    console.warn(
                        '[DataManager] item_marks_updated arrived in an unrecognised shape; ignoring it. Payload keys:',
                        data && typeof data === 'object' ? Object.keys(data) : typeof data
                    );
                }
                return;
            }

            if (this.isCharacterSwitching) {
                // Keyed to the socket this arrived from, so the queued handler that
                // consumes it can tell whether it is its own — see the field comment
                // and `_handleInitCharacterData`.
                this._pendingItemMarksUpdate = { socket: context?.socket ?? null, marks: data.characterItemMarks };
                return;
            }

            if (!this.characterData) return;
            this.characterData.characterItemMarks = data.characterItemMarks;
        });
    }

    /**
     * Record which socket owns the character this init_character_data announces.
     *
     * Called synchronously from the init handler, before the handling itself is
     * queued — see the call site for why the timing is the whole point.
     *
     * @param {Object} data - The init_character_data payload
     * @param {{socket?: Object}|null} context - Delivery context from the WebSocket hook
     * @returns {number|null} The queued init identity, or null for an invalid init
     * @private
     */
    _bindActiveSocket(data, context) {
        // An init rejected by _handleInitCharacterData must not replace a working connection or
        // leave it waiting forever for character data that will never be installed.
        if (!data?.character?.id || !data.character.name) return null;
        // A newer login of the same character replaces one still loading. Its payload carries the state, but not
        // the events: a chest opened, a chat line. So what was held goes out first, to everyone, while the older
        // socket is still the active one; the newer payload then replaces whatever state it changed. For another
        // character, or one a switch has not yet made current, the new hold below drops it instead. A login that is
        // installed and only waiting for its listeners always delivers: its character is the one in place.
        if (
            this._loginHold?.installed ||
            (this._loginHold &&
                String(this._loginHold.characterId) === String(data.character.id) &&
                String(this.currentCharacterId) === String(data.character.id))
        ) {
            this._loginHold.hold.release();
        }
        const initGeneration = ++this._activeSocketInitGeneration;
        if (context?.socket) {
            this.activeSocket = context.socket;
            this.activeSocketCharacterId = data?.character?.id ?? null;
            this._activeSocketAwaitingCharacter = true;
            // Every login suspends before it is fully installed: a switch on the teardown, and all of them on
            // the stored action boundary. What its socket sends meanwhile used to be written into the state it
            // was about to replace, and read against that state by every feature. The hook keeps it from all
            // of them until _endLoginHold.
            const hold = this.webSocketHook.holdMessages?.(context.socket);
            this._loginHold = hold ? { generation: initGeneration, characterId: data.character.id, hold } : null;
            return initGeneration;
        }

        // No socket context. If the character is changing, the socket currently bound
        // belongs to the character who is leaving, and keeping it would mean accepting
        // exactly the messages this is here to reject — so fail closed to "unknown",
        // which is permissive but at least not actively wrong. If the character is not
        // changing (first login, a reconnect for the same character, or a test that
        // drives the handler directly) there is nothing to unbind.
        const incomingId = data?.character?.id;
        if (incomingId && this.currentCharacterId && this.currentCharacterId !== incomingId) {
            this.activeSocket = null;
            this.activeSocketCharacterId = null;
            this._activeSocketAwaitingCharacter = false;
            this._loginHold?.hold.drop();
            this._loginHold = null;
        }
        return initGeneration;
    }

    /**
     * End the hold on a login's messages (see {@link _bindActiveSocket}).
     *
     * Installed, or failed with that character already in place, they are delivered. Failed on a switch before
     * the character changed, they are dropped: the state is still the departing character's.
     * @param {number|null} generation - The init that ended; a later one's hold is left alone
     * @param {string|number} characterId - The character that init named
     * @private
     */
    _endLoginHold(generation, characterId) {
        if (!this._loginHold || this._loginHold.generation !== generation) return;
        const ending = this._loginHold;
        if (String(this.currentCharacterId) === String(characterId)) ending.hold.release();
        else ending.hold.drop();
        // A listener may have caused another login meanwhile, whose hold this now is
        if (this._loginHold === ending) this._loginHold = null;
    }

    /**
     * When the message being handled arrived: now, unless it was held and is being applied late. Only for
     * the synchronous part of a handler.
     * @returns {number} Epoch milliseconds
     * @private
     */
    _messageTime() {
        return this.webSocketHook.messageTime?.() ?? Date.now();
    }

    /**
     * Whether an update belongs to the character whose feature state is currently installed.
     * An accepted arriving socket can precede currentCharacterId by an awaited flush/teardown,
     * or even precede the queued init handler that raises isCharacterSwitching.
     * @param {{socket?: Object}|null} [context] - Delivery context from the WebSocket hook
     * @returns {boolean} Whether raw feature listeners may use the current character-scoped state
     */
    isFromInitializedCharacter(context) {
        if (
            !this._isFromActiveSocket(context) ||
            this.isCharacterSwitching ||
            (this.activeSocket && this._activeSocketAwaitingCharacter)
        )
            return false;
        return (
            !this.activeSocket ||
            !this.activeSocketCharacterId ||
            String(this.activeSocketCharacterId) === String(this.currentCharacterId)
        );
    }

    /**
     * Whether a character-scoped update may be applied to the current character.
     *
     * True unless the update is provably from a stale connection: some socket has been
     * bound by an accepted init_character_data, and this message came from a different
     * one. Permissive whenever no socket is bound — before the first init, and for
     * every caller that invokes a handler without a delivery context — so this never
     * becomes a requirement that each payload identify its own character.
     *
     * @param {{socket?: Object}|null} [context] - Delivery context from the WebSocket hook
     * @returns {boolean} True when the update belongs to the active character
     */
    _isFromActiveSocket(context) {
        return !this.activeSocket || context?.socket === this.activeSocket;
    }

    /**
     * The same check, for the features that subscribe to `webSocketHook` directly.
     *
     * A feature that records something per character off a raw message — the chest
     * ledgers are the ones that do — has the same problem DataManager does and no way
     * to see the binding otherwise. A method rather than a module-level export on
     * purpose: in the split production build `src/core/data-manager.js` resolves to
     * this singleton at `Toolasha.Core.dataManager`, so a bare exported function is
     * not reachable from another bundle but a method on the singleton is.
     *
     * @param {{socket?: Object}|null} [context] - Delivery context from the WebSocket hook
     * @returns {boolean} True when the message belongs to the active character
     */
    isFromActiveSocket(context) {
        return this._isFromActiveSocket(context);
    }

    /**
     * Update equipment map from character items
     * @param {Array} items - Character items array
     */
    updateEquipmentMap(items) {
        let equipmentChanged = false;
        for (const item of items) {
            if (item.itemLocationHrid !== '/item_locations/inventory') {
                if (item.count === 0) {
                    // A swap sends the arriving piece and the departing one as two rows, in either order: as in
                    // the game's own handler, only the row still held in the slot empties it
                    const held = this.characterEquipment.get(item.itemLocationHrid);
                    if (held && isSameItemRow(held, item)) this.characterEquipment.delete(item.itemLocationHrid);
                } else {
                    this.characterEquipment.set(item.itemLocationHrid, item);
                }
                equipmentChanged = true;
            }
        }
        // Delta messages only carry items that changed, so any non-inventory
        // item here means a slot changed and equipment-dependent memos are stale
        if (equipmentChanged) {
            this.buffStateVersion++;
            // The belt scales every slotted talisman, and a simulator imports it with them
            if (items.some((item) => item.itemLocationHrid === BELT_LOCATION)) {
                this.scheduleSimulatorSnapshotRefresh();
            }
        }
    }

    /**
     * How many of a character item sit in the inventory (0 for an equipped or slotted record).
     * @param {Object} record - Character item record
     * @returns {number} Inventory count
     * @private
     */
    _inventoryCountOf(record) {
        return record?.itemLocationHrid === '/item_locations/inventory' ? record.count || 0 : 0;
    }

    /**
     * A drink going from none to some in the inventory (or back) changes which drink slots buff
     * the next action, and so every figure keyed on the buff version: the Artisan Tea discount in
     * a production cost, a tea's Gathering or Efficiency in a rate. Only that edge moves the
     * version: the inventory changes on nearly every action, and a count going 7 to 6 changes nothing.
     * Drinks only, found by category, so a saved loadout's drink (not in the live slots) counts too.
     * @param {string} itemHrid - The item whose inventory count changed
     * @param {number} before - Inventory count before the change
     * @param {number} after - Inventory count after the change
     * @private
     */
    _noteDrinkStockChange(itemHrid, before, after) {
        if (!itemHrid || before > 0 === after > 0) return;
        if (this.getItemDetails(itemHrid)?.categoryHrid !== '/item_categories/drink') return;
        this.buffStateVersion++;
    }

    /**
     * Update house room map from character house room data
     * @param {Object} houseRoomMap - Character house room map
     */
    updateHouseRoomMap(houseRoomMap) {
        if (!houseRoomMap) {
            return;
        }

        // Merged, since an upgrade's message may name only the room that changed. The init snapshot is
        // what the simulators' player DTO reads, and the room map below what the profit figures read
        const rooms = { ...(this.characterData?.characterHouseRoomMap || {}), ...houseRoomMap };
        if (this.characterData) this.characterData.characterHouseRoomMap = rooms;

        this.characterHouseRooms.clear();
        for (const room of Object.values(rooms)) {
            this.characterHouseRooms.set(room.houseRoomHrid, room);
        }
    }

    /**
     * Update drink slots map from character data
     * @param {Object} drinkSlotsMap - Action type drink slots map
     */
    updateDrinkSlotsMap(drinkSlotsMap) {
        if (!drinkSlotsMap) {
            return;
        }

        const before = drinkSlotsSignature(this.actionTypeDrinkSlotsMap);
        this.actionTypeDrinkSlotsMap.clear();
        for (const [actionTypeHrid, drinks] of Object.entries(drinkSlotsMap)) {
            this.actionTypeDrinkSlotsMap.set(actionTypeHrid, drinks || []);
        }
        // The game resends the whole map each time a drink is used, with only the countdowns moved. Bumping on
        // every copy threw away every figure keyed on the version (Best Items' own-stock rows emptied on each
        // action). Only a different drink in a slot, or one turned on or off, changes a buff.
        if (drinkSlotsSignature(this.actionTypeDrinkSlotsMap) !== before) this.buffStateVersion++;
    }

    /**
     * Merge a partial `endCharacterSkills` list into the held skills by skillHrid, in place, and
     * keep characterData.characterSkills on the same array. Unknown skills are appended.
     *
     * @param {Array<Object>} updates - `endCharacterSkills` from the message
     */
    mergeSkillUpdates(updates) {
        if (!Array.isArray(this.characterSkills)) {
            this.characterSkills = updates.map((u) => ({ ...u }));
        } else {
            for (const update of updates) {
                const skill = this.characterSkills.find((s) => s.skillHrid === update.skillHrid);
                if (skill) Object.assign(skill, update);
                else this.characterSkills.push({ ...update });
            }
        }
        if (this.characterData) this.characterData.characterSkills = this.characterSkills;
    }

    /**
     * Replace `characterData.partyInfo` with a `party_updated` message's, as the game does.
     *
     * A message that moves the party out of 'battling' also drops the roster the last fight named:
     * that roster is older than this message, and without the drop a party disbanded while idle
     * would be read as still standing. While 'battling' the slot map can be empty (the game does
     * that for a whole dungeon), so the fight's roster is kept.
     *
     * Emits `party_roster_updated` ({members, source}) when who is in the party moved, and
     * `party_status_changed` ({status, previousStatus, started, stopped}) when the party entered or
     * left 'battling'. Neither raises any alert.
     *
     * @param {Object} data - `party_updated` message data
     * @returns {boolean} True when applied
     */
    applyPartyUpdate(data) {
        // The data of a character being switched away from must not be written into; a message
        // that omits partyInfo (or sends null) is the game's own replacement with nothing.
        if (this.isCharacterSwitching || !this.characterData || !data || typeof data !== 'object') return false;

        const keyOf = (party) =>
            party.members
                .map((member) => member.characterID)
                .sort()
                .join(',');
        const before = keyOf(this.getPartyMembers());
        const previousStatus = this.characterData.partyInfo?.party?.status ?? null;

        this.characterData.partyInfo = data.partyInfo ?? null;
        // Strictly after the fight roster it may share a millisecond with: a tie would go to the older source.
        this.partyInfoReceivedAt = Math.max(this._messageTime(), (this.battlePartyRoster?.updatedAt ?? 0) + 1);
        this.partyInfoSource = 'party';

        const status = data.partyInfo?.party?.status ?? null;
        // The game's PartyStatus values: creating, recruiting, battling, disbanded.
        if (status !== 'battling') this.battlePartyRoster = null;

        const roster = this.getPartyMembers();
        if (keyOf(roster) !== before) {
            this.emit('party_roster_updated', {
                members: roster.members.map((member) => ({ ...member })),
                source: roster.source,
            });
        }

        const started = previousStatus !== 'battling' && status === 'battling';
        const stopped = previousStatus === 'battling' && status !== 'battling';
        if (started || stopped) {
            this.emit('party_status_changed', { status, previousStatus, started, stopped });
        }
        return true;
    }

    /**
     * Take a `character_stats_updated` message's recomputed `combatUnit` and `noncombatStats`.
     *
     * The unit is replaced whole (the game does the same), except `combatAbilities`: the equipped
     * kit is kept current by the ability messages and the stored one stays authoritative when there
     * is one; the message's is used only when nothing is stored.
     *
     * @param {Object} data - `character_stats_updated` message data
     * @returns {boolean} True when applied
     */
    applyCharacterStats(data) {
        if (
            this.isCharacterSwitching ||
            !this.characterData ||
            !data?.combatUnit ||
            typeof data.combatUnit !== 'object'
        ) {
            return false;
        }

        const stored = this.characterData.combatUnit?.combatAbilities;
        const next = { ...data.combatUnit };
        if (Array.isArray(stored)) next.combatAbilities = stored;
        this.characterData.combatUnit = next;
        if (data.noncombatStats && typeof data.noncombatStats === 'object') {
            this.characterData.noncombatStats = data.noncombatStats;
        }

        this.emit('character_stats_updated', {
            combatDetails: next.combatDetails || null,
            noncombatStats: this.characterData.noncombatStats || null,
        });
        return true;
    }

    /**
     * Apply a `talismans_updated` delta to `characterData.characterTalismans`.
     *
     * Merge by id, then delete, in the order the game's own handler uses. Rows that name a
     * different character than the current one are refused, so a stray message cannot put
     * another character's talismans in this character's list.
     *
     * @param {{endCharacterTalismans?: Array<Object>, deletedTalismanIds?: Array<number>}} data - Message payload
     * @returns {boolean} True when the list was changed
     */
    applyTalismanUpdates(data) {
        if (!this.characterData || !data || typeof data !== 'object') return false;
        const updates = Array.isArray(data.endCharacterTalismans) ? data.endCharacterTalismans : [];
        const deletedIds = Array.isArray(data.deletedTalismanIds) ? data.deletedTalismanIds : [];
        if (updates.length === 0 && deletedIds.length === 0) return false;

        const expectedId = this.currentCharacterId;
        const validUpdates = updates.filter(
            (row) =>
                row &&
                typeof row === 'object' &&
                row.id !== undefined &&
                row.id !== null &&
                !(expectedId && row.characterID && String(row.characterID) !== String(expectedId))
        );

        const current = Array.isArray(this.characterData.characterTalismans)
            ? this.characterData.characterTalismans
            : [];
        const byId = new Map(current.map((row) => [String(row.id), row]));
        for (const row of validUpdates) byId.set(String(row.id), row);
        for (const id of deletedIds) byId.delete(String(id));

        this.characterData.characterTalismans = [...byId.values()];
        // Every memo keyed on the buff state is also keyed on the talismans a reader folds in
        this.buffStateVersion++;
        return true;
    }

    /**
     * Whether the character's talisman list has been delivered at all. A server without
     * talismans never sends one, which is not the same as a character who owns none.
     * @returns {boolean}
     */
    hasTalismansLoaded() {
        return Array.isArray(this.characterData?.characterTalismans);
    }

    /**
     * Every talisman the character owns, slotted or not.
     * @returns {Array<Object>} Never null; empty when none are owned or none were delivered
     */
    getCharacterTalismans() {
        const list = this.characterData?.characterTalismans;
        return Array.isArray(list) ? [...list] : [];
    }

    /**
     * The talismans sitting in a belt slot, ordered by slot. slotIndex is 1-based on the wire
     * (slots 1..3); an unslotted talisman carries 0. Anything that is not an integer >= 1
     * (0, -1, missing) reads as unslotted.
     * @returns {Array<Object>} Never null
     */
    getSlottedTalismans() {
        return this.getCharacterTalismans()
            .filter((row) => Number.isInteger(row.slotIndex) && row.slotIndex >= 1)
            .sort((x, y) => x.slotIndex - y.slotIndex);
    }

    /**
     * Apply an `endCharacterAbilities` delta to both ability views.
     *
     * The learned list (`characterAbilities`, which carries experience) and the
     * equipped kit (`combatUnit.combatAbilities`) are updated from the same
     * message, because a level-up and an equip arrive in the same shape and a
     * reader of one must not see a state the other has moved past.
     *
     * @param {Array<Object>} updates - `endCharacterAbilities` from the message
     * @returns {boolean} True when something was applied
     */
    applyAbilityUpdates(updates) {
        if (!this.characterData || !Array.isArray(updates) || updates.length === 0) return false;

        this.characterData.characterAbilities = mergeOwnedAbilities(this.characterData.characterAbilities, updates);

        if (!this.characterData.combatUnit) {
            this.characterData.combatUnit = {};
        }
        this.characterData.combatUnit.combatAbilities = reconcileEquippedAbilities(
            this.characterData.combatUnit.combatAbilities,
            updates
        );

        return true;
    }

    /**
     * Replace the equipped kit outright with a list the server sent whole.
     * @param {Array<Object>} abilities - Equipped abilities, in slot order
     * @returns {boolean} True when the kit was replaced
     */
    setEquippedAbilities(abilities) {
        if (!this.characterData || !Array.isArray(abilities)) return false;

        if (!this.characterData.combatUnit) {
            this.characterData.combatUnit = {};
        }
        this.characterData.combatUnit.combatAbilities = abilities.map((entry) => ({ ...entry }));
        this.characterData.characterAbilities = mergeOwnedAbilities(this.characterData.characterAbilities, abilities);

        return true;
    }

    /**
     * The abilities currently equipped, in slot order.
     *
     * This is the authoritative read for anything that asks "what is this
     * character fighting with" — it reflects every ability message applied since
     * login, not just the state login reported.
     *
     * @returns {Array<Object>} Copies of the equipped ability entries
     */
    getEquippedAbilities() {
        const equipped = this.characterData?.combatUnit?.combatAbilities;
        return Array.isArray(equipped) ? equipped.map((entry) => ({ ...entry })) : [];
    }

    /**
     * Position of an inventory item by id, or -1.
     *
     * Backed by an id -> index map so a burst of item updates does not walk the
     * inventory once per changed item. The map is rebuilt whenever it cannot be
     * trusted — `characterItems` is public and other code may replace or
     * reorder it — which makes this a cache rather than a second source of truth.
     * @param {string} id - Character item id
     * @returns {number} Index into characterItems, or -1 when absent
     * @private
     */
    _itemIndexOf(id) {
        const items = this.characterItems;
        if (!Array.isArray(items)) return -1;

        if (!this._itemIndexById || this._itemIndexLength !== items.length) {
            this._rebuildItemIndex();
        }

        const index = this._itemIndexById.get(id);
        if (index === undefined) return -1;
        if (items[index] && items[index].id === id) return index;

        // The array was reordered under us; rebuild once and answer from it
        this._rebuildItemIndex();
        const rebuilt = this._itemIndexById.get(id);
        return rebuilt === undefined ? -1 : rebuilt;
    }

    /**
     * Rebuild the id -> index map from characterItems.
     * @private
     */
    _rebuildItemIndex() {
        const map = new Map();
        const items = this.characterItems;
        if (Array.isArray(items)) {
            for (let i = 0; i < items.length; i++) {
                map.set(items[i].id, i);
            }
        }
        this._itemIndexById = map;
        // Length, not map size: duplicate ids would make the two disagree
        // forever and rebuild the map on every single lookup.
        this._itemIndexLength = Array.isArray(items) ? items.length : 0;
    }

    /**
     * Append an item to the inventory, keeping the index map in step.
     * @param {Object} item - Character item record
     * @private
     */
    _pushItem(item) {
        this.characterItems.push(item);
        if (this._itemIndexById) {
            this._itemIndexById.set(item.id, this.characterItems.length - 1);
            this._itemIndexLength = this.characterItems.length;
        }
    }

    /**
     * Every ability the character has learned, with level and experience.
     * @returns {Array<Object>} Copies of the learned ability entries
     */
    getLearnedAbilities() {
        const owned = this.characterData?.characterAbilities;
        return Array.isArray(owned) ? owned.map((entry) => ({ ...entry })) : [];
    }

    /**
     * Take guild shrine levels off any message that happens to carry them.
     * @param {Object} data - Parsed WebSocket message
     * @returns {boolean} True when live state changed
     */
    captureGuildShrineData(data) {
        const captured = extractGuildShrineData(data);
        if (!captured) return false;

        // A late message from the previous character's socket, arriving after
        // a switch, names its owner in every buff row — refuse the whole
        // capture rather than persist one character's levels under another's
        // key (which is exactly what used to happen)
        if (!buffMapBelongsTo(captured.characterGuildBuffMap, this.currentCharacterId)) {
            return false;
        }

        // "Present on the message" is not "different from what we hold".
        // Several message types carry these maps unchanged on every tick, and
        // treating each as a change meant a storage write and a
        // guild_shrine_levels_updated event — with every listener's redraw
        // behind it — for state that had not moved.
        let changed = false;
        // Even an empty map is news the first time: until then every level reads as unknown
        const firstWord = captured.characterGuildBuffMap !== undefined && !this.isGuildBuffMapKnown();
        if (captured.characterGuildBuffMap !== undefined) {
            this._guildBuffMapKnown = true;
            if (!shallowEqualMaps(this.characterGuildBuffMap, captured.characterGuildBuffMap)) {
                this.characterGuildBuffMap = captured.characterGuildBuffMap;
                changed = true;
            }
        }
        if (captured.guildBuildingLevelMap !== undefined) {
            this._guildBuildingMapKnown = true;
            if (!shallowEqualMaps(this.guildBuildingLevelMap, captured.guildBuildingLevelMap)) {
                this.guildBuildingLevelMap = captured.guildBuildingLevelMap;
                changed = true;
            }
        }
        if (!changed) {
            if (firstWord) {
                this.emit('guild_shrine_levels_updated', {
                    capturedAt: this.guildShrineCapturedAt,
                    fromStorage: false,
                });
            }
            return false;
        }

        this._guildShrineLiveReadings = (this._guildShrineLiveReadings || 0) + 1;
        this.guildShrineCapturedAt = this._messageTime();
        this.guildShrineHydrated = false;
        this.guildShrineGuildId = captured.guildId ?? this.guildShrineGuildId ?? null;
        this.persistGuildShrineLevels();
        this.emit('guild_shrine_levels_updated', {
            capturedAt: this.guildShrineCapturedAt,
            fromStorage: false,
        });

        return true;
    }

    /**
     * Write the current shrine levels down so the next session starts with them.
     * @returns {Promise<boolean>} True when a record was written
     */
    async persistGuildShrineLevels() {
        return saveGuildShrineLevels(
            this.currentCharacterId,
            {
                characterGuildBuffMap: this.characterGuildBuffMap,
                guildBuildingLevelMap: this.guildBuildingLevelMap,
                guildId: this.guildShrineGuildId ?? null,
                capturedAt: this.guildShrineCapturedAt || Date.now(),
            },
            {
                characterGuildBuffMap: this._guildBuffMapKnown,
                guildBuildingLevelMap: this._guildBuildingMapKnown,
            }
        );
    }

    /**
     * Fill empty shrine levels from the last persisted reading.
     *
     * Only the maps no message has carried yet are filled, and only if a live message
     * has not landed while the read was in flight — a stale reading is worth
     * having when there is nothing, and worth nothing when there is something.
     *
     * @returns {Promise<boolean>} True when anything was hydrated
     */
    async hydrateGuildShrineLevels() {
        try {
            const buffsWanted = () => !this._guildBuffMapKnown && mapSize(this.characterGuildBuffMap) === 0;
            const buildingsWanted = () => !this._guildBuildingMapKnown && mapSize(this.guildBuildingLevelMap) === 0;
            if (!buffsWanted() && !buildingsWanted()) return false;

            // Fixed for a character-switch race: this call is deliberately not
            // awaited by its caller (see the comment at the call site), so a
            // second switch can complete — clearing and re-populating this same
            // instance's maps for a different, possibly differently-guilded
            // character — while this IndexedDB read is still in flight below.
            const targetCharacterId = this.currentCharacterId;
            const liveReadings = this._guildShrineLiveReadings;
            const record = await loadGuildShrineLevels(targetCharacterId);
            if (!record) return false;

            // The read landed after a newer switch moved on. `record` is the
            // departed character's own reading, correctly keyed and internally
            // consistent for *them* — applying it now would stamp it onto
            // whoever is current now. `buffMapBelongsTo` below only catches this
            // for `characterGuildBuffMap`, and only when its rows are non-empty
            // and carry an explicit owner; `guildBuildingLevelMap` carries no
            // per-row owner at all (it is the *guild's* levels, not the
            // character's), so an empty buff map plus a populated building map —
            // an ordinary reading for a player who has bought no guild buffs —
            // would sail through unblocked and hand one guild's shrine levels to
            // a character in a different guild entirely.
            if (this.currentCharacterId !== targetCharacterId) return false;

            // A record contaminated before the capture was owner-checked —
            // another character's buff rows under this character's key — is
            // ignored, and the next clean capture overwrites it
            if (!buffMapBelongsTo(record.characterGuildBuffMap, this.currentCharacterId)) {
                console.warn('[DataManager] Persisted shrine levels belong to another character; ignoring the record');
                return false;
            }

            let filled = false;
            if (buffsWanted() && mapSize(record.characterGuildBuffMap) > 0) {
                this.characterGuildBuffMap = record.characterGuildBuffMap;
                filled = true;
            }
            // A live message that landed during the read is newer than the record in what it names
            const liveLanded = this._guildShrineLiveReadings !== liveReadings;
            const liveGuildId = liveLanded ? this.guildShrineGuildId : null;
            const otherGuild =
                liveGuildId != null && record.guildId != null && String(liveGuildId) !== String(record.guildId);
            if (!otherGuild && buildingsWanted() && mapSize(record.guildBuildingLevelMap) > 0) {
                this.guildBuildingLevelMap = record.guildBuildingLevelMap;
                filled = true;
            }
            if (!filled) return false;

            this.guildShrineCapturedAt = record.capturedAt || null;
            this.guildShrineHydrated = true;
            this.guildShrineGuildId = liveGuildId ?? record.guildId ?? null;
            // That message's save ran before the other map was back, and wrote it down empty
            if (liveLanded) this.persistGuildShrineLevels();
            this.emit('guild_shrine_levels_updated', {
                capturedAt: this.guildShrineCapturedAt,
                fromStorage: true,
            });
            return true;
        } catch (error) {
            console.error('[DataManager] Failed to hydrate guild shrine levels:', error);
            return false;
        }
    }

    /**
     * When the guild shrine levels currently in memory were read off the wire.
     * @returns {number|null} Epoch milliseconds, or null when none have ever been seen
     */
    getGuildShrineCapturedAt() {
        return this.guildShrineCapturedAt;
    }

    /**
     * Whether the shrine levels in memory came from storage rather than this session.
     * @returns {boolean} True when hydrated from a persisted reading
     */
    isGuildShrineHydrated() {
        return this.guildShrineHydrated;
    }

    /**
     * Wait for the startup hydration of guild shrine levels, if one is running.
     * @returns {Promise<void>} Resolves once hydration has settled
     */
    async whenGuildShrineLevelsReady() {
        if (this.guildShrineHydration) {
            await this.guildShrineHydration;
        }
    }

    /**
     * Get static game data
     * @returns {Object} Init client data (items, actions, monsters, etc.)
     */
    getInitClientData() {
        return this.initClientData;
    }

    /**
     * Get combined game data (static + character)
     * Used for features that need both static data and player data
     * @returns {Object} Combined data object
     */
    getCombinedData() {
        if (!this.initClientData) {
            return null;
        }

        return {
            ...this.initClientData,
            // Character-specific data
            characterItems: this.characterItems || [],
            myMarketListings: this.characterData?.myMarketListings || [],
            characterHouseRoomMap: Object.fromEntries(this.characterHouseRooms),
            characterAbilities: this.characterData?.characterAbilities || [],
            combatAbilities: this.getEquippedAbilities(),
            abilityCombatTriggersMap: this.characterData?.abilityCombatTriggersMap || {},
        };
    }

    /**
     * Get item details by HRID
     * @param {string} itemHrid - Item HRID (e.g., "/items/cheese")
     * @returns {Object|null} Item details
     */
    getItemDetails(itemHrid) {
        return this.initClientData?.itemDetailMap?.[itemHrid] || null;
    }

    /**
     * Get action details by HRID
     * @param {string} actionHrid - Action HRID (e.g., "/actions/milking/cow")
     * @returns {Object|null} Action details
     */
    getActionDetails(actionHrid) {
        return this.initClientData?.actionDetailMap?.[actionHrid] || null;
    }

    /**
     * Keep `characterActions` in the game's queue order: party actions
     * (`partyID` non-zero) first, then ascending `ordinal`, stable — the
     * comparator the game client sorts its own list with
     * (`compareActionQueueOrder`). Ordinal alone is not that order: an action
     * moved into the first queued slot behind a party fight got an ordinal far
     * below the fight's (-4294967077 against 0, seen live) and still ran after it.
     */
    _sortActionsByOrdinal() {
        this.characterActions.sort(compareActionQueueOrder);
    }

    /**
     * Get player's current actions, in the game's queue order (party actions
     * first, then ascending ordinal).
     * For "which action is running", use `runningAction()` from
     * `utils/combat-actions.js` rather than reading `[0]`.
     * @returns {Array} Current action queue
     */
    getCurrentActions() {
        return [...this.characterActions];
    }

    /**
     * Time already spent inside the currently in-progress base action unit, so a caller
     * modelling "time remaining" does not charge that partial unit as a whole one.
     *
     * Fails closed: returns 0 whenever there is no boundary for this exact
     * (actionId, currentCount) pair — cold start, a unit that completed while the page was
     * closed, a different action — which is precisely the pre-fix "assume it just started"
     * behaviour, rather than inventing a partial estimate from a boundary we cannot vouch for.
     * @param {number} actionId - id of the action currently in progress
     * @param {number} currentCount - that action's currentCount at the moment being asked about
     * @param {number} unitDurationSeconds - full duration of one base action, used to clamp
     * @returns {number} Elapsed seconds, in [0, unitDurationSeconds]
     */
    getElapsedSecondsInCurrentUnit(actionId, currentCount, unitDurationSeconds) {
        if (!Number.isFinite(unitDurationSeconds) || unitDurationSeconds <= 0) return 0;

        const boundary = this.actionUnitBoundary;
        if (!boundary || boundary.actionId !== actionId || boundary.currentCount !== currentCount) {
            return 0;
        }
        if (!Number.isFinite(boundary.unitStartTime)) return 0;

        const elapsedSeconds = (Date.now() - boundary.unitStartTime) / 1000;
        return Math.min(Math.max(0, elapsedSeconds), unitDurationSeconds);
    }

    /**
     * The front action under the game's queue order, or null when the queue is empty.
     * @returns {Object|null}
     */
    _getFrontAction() {
        let front = null;
        for (const action of this.characterActions) {
            if (!front || compareActionQueueOrder(action, front) < 0) front = action;
        }
        return front;
    }

    /**
     * Reconcile the tracked boundary against the live front action.
     *
     * A no-op while the front action's (id, currentCount) is unchanged — that is the same
     * in-progress unit, and resetting its start time is exactly the bug being fixed. Otherwise
     * the boundary is re-anchored to now, which is right when the pair changed because we just
     * watched it change (an `action_completed` continuation, or a new action taking the front
     * slot) and is the safe fail-closed default when we are seeing the pair for the first time.
     */
    _syncActionUnitBoundary() {
        const front = this._getFrontAction();

        if (!front) {
            this.actionUnitBoundary = null;
            return;
        }

        const existing = this.actionUnitBoundary;
        if (existing && existing.actionId === front.id && existing.currentCount === front.currentCount) {
            return;
        }

        this.actionUnitBoundary = {
            actionId: front.id,
            currentCount: front.currentCount,
            unitStartTime: this._messageTime(),
        };

        this._persistActionUnitBoundary();
    }

    /**
     * Write the current boundary through to the `actionProgress` store, keyed by character.
     * One small record, written only when the boundary actually moves (once per completed
     * base action), and debounced by the storage module on top of that.
     */
    async _persistActionUnitBoundary() {
        if (!this.currentCharacterId || !this.actionUnitBoundary) return;
        try {
            await storage.set(String(this.currentCharacterId), this.actionUnitBoundary, 'actionProgress');
        } catch (error) {
            console.error('[DataManager] Failed to persist action unit boundary:', error);
        }
    }

    /**
     * Restore the persisted boundary on login, reload or a switch back to this character.
     *
     * The stored record is only trusted while its (actionId, currentCount) still matches the
     * live front action. Any mismatch means at least one unit completed unobserved, so the
     * stored start time no longer describes anything real and _syncActionUnitBoundary lays
     * down a fresh fail-closed boundary instead.
     * @param {string|number} characterId - Character the persisted record belongs to
     */
    async _restoreActionUnitBoundary(characterId) {
        this.actionUnitBoundary = null;

        const front = this._getFrontAction();
        if (!front || !characterId) {
            this._syncActionUnitBoundary();
            return;
        }

        try {
            const persisted = await storage.get(String(characterId), 'actionProgress', null);
            if (
                persisted &&
                persisted.actionId === front.id &&
                persisted.currentCount === front.currentCount &&
                Number.isFinite(persisted.unitStartTime)
            ) {
                this.actionUnitBoundary = persisted;
            }
        } catch (error) {
            console.error('[DataManager] Failed to restore action unit boundary:', error);
        }

        this._syncActionUnitBoundary();
    }

    /**
     * Get player's equipped items
     * @returns {Map} Equipment map (slot HRID -> item)
     */
    getEquipment() {
        // The copy carries the live talisman bonuses (empty without a belt), so the
        // equipment parsers that rebuild skilling bonuses from this Map count them like gear
        return attachTalismanBonuses(new Map(this.characterEquipment), this.getLiveTalismanBonuses());
    }

    /**
     * What the slotted talismans give with the belt worn right now: the share a reader that rebuilds skilling
     * bonuses from equipment must add. A reader of the server's totals (`characterData.noncombatStats`) must NOT
     * add it, the server already counted it. Empty with no belt or no talismans.
     * Memoized on the buff state version, which talismans_updated and every equipment change bump.
     * @returns {{noncombat: Object, buffs: Object, combat: Object}} Do not mutate
     */
    getLiveTalismanBonuses() {
        const initData = this.initClientData;
        const list = this.characterData?.characterTalismans;
        const belt = this.characterEquipment.get(BELT_LOCATION) || null;
        const memo = this._liveTalismanMemo;
        if (
            memo &&
            memo.version === this.buffStateVersion &&
            memo.initData === initData &&
            memo.list === list &&
            memo.belt === belt
        ) {
            return memo.value;
        }
        const value = computeTalismanBonuses({
            talismans: this.getSlottedTalismans(),
            belt,
            itemDetailMap: initData?.itemDetailMap,
            modifierDetailMap: initData?.talismanModifierDetailMap,
            enhancementTable: initData?.enhancementLevelTotalBonusMultiplierTable,
        });
        this._liveTalismanMemo = { version: this.buffStateVersion, initData, list, belt, value };
        return value;
    }

    /**
     * Fingerprint of the equipment/drink-slot state, for memos computed from it.
     *
     * Bumped whenever the equipment map or the drink slots change (equip,
     * unequip, drink change, character switch). A cache entry that stores the
     * version it was computed under, and misses when the versions differ, is
     * exactly as fresh as the buffs — without the cache owner wiring its own
     * listeners into every message that can move gear.
     * @returns {number} Monotonic counter; only equality is meaningful
     */
    getBuffStateVersion() {
        return this.buffStateVersion;
    }

    /**
     * Bump the buff state version because the saved loadouts now put on other gear, teas or talismans, or another
     * one is the default. The loadout store calls this, only on a real change: a skill's costs use its default
     * loadout, and nothing worn moves when that is edited.
     */
    noteLoadoutsChanged() {
        this.buffStateVersion++;
    }

    /**
     * Bump the buff state version when the running action, or the loadout id it carries, changed.
     *
     * While an action runs, `resolveActionContext` answers for its type with the loadout that action was started with
     * (0, "No Loadout", is the worn kit), not the skill's default. A memo keyed on the version must miss when that
     * pick moves, even though nothing worn changed (a restart with No Loadout over the same gear). Only a changed
     * pair bumps: every `action_completed` continuation calls this, and a bump re-prices networth and the badges.
     */
    _noteRunningLoadout() {
        const running = runningAction(this.characterActions);
        // By action type, which is what the pick reads: the queue moving on to another action of the same skill under
        // the same loadout changes nothing. The hrid stands in until the game data has loaded.
        const kind = running ? this.getActionDetails(running.actionHrid)?.type || running.actionHrid || '' : '';
        const signature = running ? `${kind}|${running.characterLoadoutID ?? ''}` : null;
        if (signature === this._runningLoadoutSignature) return;
        this._runningLoadoutSignature = signature;
        this.buffStateVersion++;
    }

    /**
     * Refresh the character snapshot external combat simulators import from.
     *
     * Called when this tab opens a simulator. `characterData` already carries live skills,
     * owned abilities and the equipped kit; the inventory and drink slots are kept beside it,
     * so they are folded back in here. Stamped with the character this tab is playing, which
     * is the id the simulator link carries.
     * @param {{light?: boolean}} [options] - `light` writes only the character snapshot and its stamp
     *   (the background refresh); without it the client-data and battle bridges are refreshed too, as the
     *   moment a simulator opens needs
     * @returns {boolean} True if a snapshot was written
     */
    saveSimulatorSnapshot(options = {}) {
        const characterId = this.currentCharacterId;
        if (!this.characterData || characterId == null || this.isCharacterSwitching) return false;
        const snapshot = { ...this.characterData };
        if (Array.isArray(this.characterItems)) snapshot.characterItems = this.characterItems;
        if (this.actionTypeDrinkSlotsMap.size > 0) {
            snapshot.actionTypeDrinkSlotsMap = Object.fromEntries(this.actionTypeDrinkSlotsMap);
        }
        // characterData's shrine map is login's; the simulator page has only this snapshot, so a login that
        // left the map out would drop every shrine buff. An empty live map counts once a message has carried
        // it: the character left the guild.
        if (this._guildBuffMapKnown || mapSize(this.characterGuildBuffMap) > 0) {
            snapshot.characterGuildBuffMap = this.characterGuildBuffMap;
        }
        // partyInfo is only what the last login payload carried. A party named by a fight since then
        // replaces it, so a member who left is not imported and one who joined is.
        const party = this.getPartyMembers();
        if (party.source === 'battle') {
            // A fight names no loadouts; the slot map's choice for each member is kept for the Metz export
            const loadoutIds = new Map(
                Object.values(snapshot.partyInfo?.partySlotMap || {}).map((slot) => [
                    String(slot?.characterID),
                    slot?.characterLoadoutID,
                ])
            );
            const seat = (member, index) => {
                const characterLoadoutID = loadoutIds.get(String(member.characterID));
                return [String(index + 1), characterLoadoutID ? { ...member, characterLoadoutID } : member];
            };
            snapshot.partyInfo = {
                ...(snapshot.partyInfo || {}),
                partySlotMap: Object.fromEntries(party.members.map(seat)),
            };
        }
        // The party's zone and tier are login's too. A bridged simulator export has only this snapshot
        // to read them from, so a running fight's zone replaces them; with none running they stay.
        const running = runningCombatAction(this.getCurrentActions(), { includeFinished: true });
        if (running?.actionHrid) {
            snapshot.partyInfo = {
                ...(snapshot.partyInfo || {}),
                party: {
                    ...(snapshot.partyInfo?.party || {}),
                    actionHrid: running.actionHrid,
                    difficultyTier: running.difficultyTier || 0,
                },
            };
        }
        const owner = { characterId, characterName: this.currentCharacterName };
        if (options.light) {
            return this.webSocketHook.writeCombatSimCharacterSnapshot?.(snapshot, owner) ?? false;
        }
        const written = this.webSocketHook.saveCombatSimSnapshot?.(snapshot, owner) ?? false;
        // From now on this session keeps the snapshot current (see scheduleSimulatorSnapshotRefresh)
        if (written) this._simSnapshotCharacterId = characterId;
        return written;
    }

    /**
     * Rewrite the simulator snapshot shortly after a change a simulator imports (talismans, the belt), but
     * only when this session already wrote one for the character being played: a player who never opens a
     * simulator pays nothing. A trailing debounce: every event restarts the wait, so a burst (a talisman
     * reroll sends many updates) writes once, after it settles. Only the character snapshot is rewritten,
     * not the client-data or battle bridges. Nothing is written for another character or during a switch.
     */
    scheduleSimulatorSnapshotRefresh() {
        if (this._simSnapshotCharacterId == null) return;
        if (String(this._simSnapshotCharacterId) !== String(this.currentCharacterId)) return;
        if (this._simSnapshotRefreshTimer) clearTimeout(this._simSnapshotRefreshTimer);
        this._simSnapshotRefreshTimer = setTimeout(() => {
            this._simSnapshotRefreshTimer = null;
            // Re-checked when it runs: the player may have switched characters in the meantime
            if (this.isCharacterSwitching) return;
            if (String(this._simSnapshotCharacterId) !== String(this.currentCharacterId)) return;
            try {
                this.saveSimulatorSnapshot({ light: true });
            } catch (error) {
                console.error('[DataManager] Simulator snapshot refresh failed:', error);
            }
        }, SIM_SNAPSHOT_REFRESH_MS);
    }

    /**
     * Get MooPass buffs
     * @returns {Array} MooPass buffs array (empty if no MooPass)
     */
    getMooPassBuffs() {
        return this.characterData?.mooPassBuffs || [];
    }

    /**
     * Get the current character's server-resolved offline-progress hour cap. Never reconstructed
     * from purchased upgrades — this is the exact value the server sends.
     * @returns {number|null} Offline hour cap, or null if not yet known
     */
    getOfflineHourCap() {
        return this.characterData?.characterInfo?.offlineHourCap ?? null;
    }

    /**
     * Get the current character's MooPass expiry timestamp, if any.
     * @returns {number|null} Epoch ms, or null if no MooPass / not yet known
     */
    getMooPassExpireTime() {
        const raw = this.characterData?.characterInfo?.mooPassExpireTime;
        if (raw == null) return null;
        // The server sends this as an ISO string on characterInfo; other callers of
        // characterInfo read levels rather than dates, so the normalisation lives here.
        const ms = typeof raw === 'number' ? raw : Date.parse(raw);
        return Number.isFinite(ms) ? ms : null;
    }

    /**
     * Get player's house rooms
     * @returns {Map} House room map (room HRID -> {houseRoomHrid, level})
     */
    getHouseRooms() {
        return new Map(this.characterHouseRooms);
    }

    /**
     * Get house room level
     * @param {string} houseRoomHrid - House room HRID (e.g., "/house_rooms/brewery")
     * @returns {number} Room level (0 if not found)
     */
    getHouseRoomLevel(houseRoomHrid) {
        const room = this.characterHouseRooms.get(houseRoomHrid);
        return room?.level || 0;
    }

    /**
     * Get character's purchased level for a guild buff
     * @param {string} guildBuffHrid - Guild buff HRID (e.g., "/guild_buffs/force_combat")
     * @returns {number} Current purchased level (0 if not purchased)
     */
    getCharacterGuildBuffLevel(guildBuffHrid) {
        return this.characterGuildBuffMap[guildBuffHrid]?.level || 0;
    }

    /**
     * Whether this character's bought buff levels have been read, live or from the saved reading. Without this a
     * level of 0 may only mean that nothing has said yet
     * @returns {boolean}
     */
    isGuildBuffMapKnown() {
        return this._guildBuffMapKnown || Object.keys(this.characterGuildBuffMap).length > 0;
    }

    /**
     * Get guild shrine or building level
     * @param {string} hrid - Building/shrine HRID (e.g., "/guild_shrines/force")
     * @returns {number} Current guild building level (0 if not in a guild or not built)
     */
    getGuildBuildingLevel(hrid) {
        return this.guildBuildingLevelMap[hrid] || 0;
    }

    /**
     * Whether the building levels have been read, live or from the saved reading. Without this a level of 0 may
     * only mean that nothing has said yet
     * @returns {boolean}
     */
    isGuildBuildingMapKnown() {
        return this._guildBuildingMapKnown || Object.keys(this.guildBuildingLevelMap).length > 0;
    }

    /**
     * Get active drink items for an action type
     * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/brewing")
     * @returns {Array} Array of drink items (empty if none)
     */
    getActionDrinkSlots(actionTypeHrid) {
        return this.actionTypeDrinkSlotsMap.get(actionTypeHrid) || [];
    }

    /**
     * Record the party the server just put this character into a fight with.
     *
     * Only the client's own fights count: the payload must name this character,
     * which a spectated stream never does. A member with no id is no use to
     * anything downstream — a loadout is looked up by character id — so a roster
     * that cannot be keyed whole is not taken at all rather than taken in part.
     *
     * The message repeats throughout a fight, so the event fires only when the
     * membership actually moves; a panel listening to it is not redrawn per tick.
     *
     * @param {Object} data - `new_battle` message data
     * @private
     */
    _notePartyFromBattle(data) {
        const players = Array.isArray(data?.players) ? data.players : null;
        if (!players || players.length === 0) return;

        const members = [];
        let sawSelf = false;
        for (const player of players) {
            const characterID = player?.character?.id;
            if (!characterID) return;
            if (characterID === this.currentCharacterId) sawSelf = true;
            members.push({ characterID, characterName: player?.character?.name || '' });
        }
        if (!sawSelf) return;

        const keyOf = (list) =>
            list
                .map((member) => member.characterID)
                .sort()
                .join(',');
        const previous = keyOf(this.getPartyMembers().members);

        this.battlePartyRoster = { members, updatedAt: this._messageTime() };
        // Announce what readers now get, not the fight's own list: a solo fight fought while a
        // party is still forming does not change who the party is.
        const roster = this.getPartyMembers();
        if (keyOf(roster.members) === previous) return;

        this.emit('party_roster_updated', {
            members: roster.members.map((member) => ({ ...member })),
            source: roster.source,
        });
    }

    /**
     * Who this character is grouped with, and how fresh that reading is.
     *
     * Two sources, and the newer one wins: the roster the last fight named, and
     * the slot map `init_character_data` carried, kept current by `party_updated`
     * (a client that missed one still lags until a fight starts or the login
     * payload is re-sent). A slot map
     * naming nobody is not a reading: the game empties it for the whole of a
     * dungeon run, so the fight's roster stands. `source` is what a caller shows
     * the user — `'battle'` can lag a party changed while idle, `'login'` lags
     * every change since that payload arrived, `'party'` is as live as the last message.
     *
     * @returns {{members: Array<{characterID: string, characterName: string}>, source: string, updatedAt: number|null}}
     */
    getPartyMembers() {
        const partyInfo = this.characterData?.partyInfo;
        // A disbanded party names nobody, whatever its slot map still holds.
        const slots = partyInfo?.party?.status === 'disbanded' ? null : partyInfo?.partySlotMap;
        // Slot entries carry ids only (characterID, characterLoadoutID, isLeader); the game reads names
        // from sharableCharacterMap, and the last fight's roster is the second source.
        const sharable = partyInfo?.sharableCharacterMap || {};
        const fightNames = new Map(
            (this.battlePartyRoster?.members || []).map((m) => [String(m.characterID), m.characterName])
        );
        const members = slots
            ? Object.values(slots)
                  .filter((member) => member?.characterID)
                  .map((member) => ({
                      characterID: member.characterID,
                      characterName:
                          member.characterName ||
                          sharable[member.characterID]?.name ||
                          fightNames.get(String(member.characterID)) ||
                          '',
                  }))
            : [];
        const loginAt = Number.isFinite(this.partyInfoReceivedAt) ? this.partyInfoReceivedAt : null;

        const battle = this.battlePartyRoster;
        const loginIsNewer = members.length > 0 && loginAt !== null && !(battle?.updatedAt >= loginAt);
        // A party still forming is not in any fight: a fight started meanwhile is the character's
        // own solo action, and its one-name roster says nothing about who the party is.
        const status = partyInfo?.party?.status;
        const partyForming = members.length > 1 && (status === 'creating' || status === 'recruiting');
        if (battle?.members?.length && !loginIsNewer && !partyForming) {
            return {
                members: battle.members.map((member) => ({ ...member })),
                source: 'battle',
                updatedAt: battle.updatedAt,
            };
        }

        return {
            members,
            source: members.length ? this.partyInfoSource || 'login' : 'none',
            updatedAt: members.length ? loginAt : null,
        };
    }

    /**
     * The latest `market_item_order_books_updated` payload, whether or not any feature was listening when it
     * arrived. Market data is the same book for every character, so a character switch leaves it in place.
     * @returns {{marketItemOrderBooks: Object}|null} The last push, or null when none has arrived
     */
    getLastOrderBooks() {
        return this._lastOrderBooks;
    }

    /**
     * When the last order-book push arrived.
     * @returns {number} Epoch milliseconds; 0 when none has arrived
     */
    getLastOrderBooksAt() {
        return this._lastOrderBooksAt;
    }

    /**
     * Get current character ID
     * @returns {string|null} Character ID or null
     */
    getCurrentCharacterId() {
        return this.currentCharacterId;
    }

    /**
     * Get current character name
     * @returns {string|null} Character name or null
     */
    getCurrentCharacterName() {
        return this.currentCharacterName;
    }

    /**
     * Get current character game mode
     * @returns {string|null} Game mode ('ironcow', 'standard', etc.) or null
     */
    getCurrentCharacterGameMode() {
        return this.currentCharacterGameMode;
    }

    /**
     * Check if character is currently switching
     * @returns {boolean} True if switching
     */
    getIsCharacterSwitching() {
        return this.isCharacterSwitching;
    }

    /**
     * Get community buff level
     * @param {string} buffTypeHrid - Buff type HRID (e.g., "/community_buff_types/production_efficiency")
     * @returns {number} Buff level (0 if not active)
     */
    getCommunityBuffLevel(buffTypeHrid) {
        if (!this.characterData?.communityBuffs) {
            return 0;
        }

        const buff = this.characterData.communityBuffs.find((b) => b.hrid === buffTypeHrid);
        return buff?.level || 0;
    }

    /**
     * Get achievement buffs for an action type
     * Achievement buffs are provided by the game based on completed achievement tiers
     * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/foraging")
     * @returns {Object} Buff object with stat bonuses (e.g., {gatheringQuantity: 0.02}) or empty object
     */
    getAchievementBuffs(actionTypeHrid) {
        if (!this.characterData?.achievementActionTypeBuffsMap) {
            return {};
        }

        return this.characterData.achievementActionTypeBuffsMap[actionTypeHrid] || {};
    }

    /**
     * Get achievement buff flat boost for an action type and buff type
     * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/foraging")
     * @param {string} buffTypeHrid - Buff type HRID (e.g., "/buff_types/wisdom")
     * @returns {number} Flat boost value (decimal) or 0 if not found
     */
    getAchievementBuffFlatBoost(actionTypeHrid, buffTypeHrid) {
        const achievementMap = this.characterData?.achievementActionTypeBuffsMap;
        if (!achievementMap) {
            return 0;
        }

        if (this.achievementBuffCache.source !== achievementMap) {
            this.achievementBuffCache = {
                source: achievementMap,
                byActionType: new Map(),
            };
        }

        const actionCache = this.achievementBuffCache.byActionType.get(actionTypeHrid) || new Map();
        if (actionCache.has(buffTypeHrid)) {
            return actionCache.get(buffTypeHrid);
        }

        const achievementBuffs = achievementMap[actionTypeHrid];
        if (!Array.isArray(achievementBuffs)) {
            actionCache.set(buffTypeHrid, 0);
            this.achievementBuffCache.byActionType.set(actionTypeHrid, actionCache);
            return 0;
        }

        const buff = achievementBuffs.find((entry) => entry?.typeHrid === buffTypeHrid);
        const flatBoost = buff?.flatBoost || 0;
        actionCache.set(buffTypeHrid, flatBoost);
        this.achievementBuffCache.byActionType.set(actionTypeHrid, actionCache);
        return flatBoost;
    }

    /**
     * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/enhancing")
     * @param {string} buffTypeHrid - Buff type HRID (e.g., "/buff_types/enhancing_success")
     * @returns {number} Ratio boost value (decimal) or 0 if not found
     */
    getAchievementBuffRatioBoost(actionTypeHrid, buffTypeHrid) {
        const achievementMap = this.characterData?.achievementActionTypeBuffsMap;
        if (!achievementMap) return 0;

        const achievementBuffs = achievementMap[actionTypeHrid];
        if (!Array.isArray(achievementBuffs)) return 0;

        const buff = achievementBuffs.find((entry) => entry?.typeHrid === buffTypeHrid);
        return buff?.ratioBoost || 0;
    }

    /**
     * Get personal buff flat boost for an action type and buff type (seal buffs from Labyrinth).
     * When scroll simulation is armed for this action type, returns max(active, simulated).
     * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/foraging")
     * @param {string} buffTypeHrid - Buff type HRID (e.g., "/buff_types/efficiency")
     * @returns {number} Flat boost value (decimal) or 0 if not found
     */
    getPersonalBuffFlatBoost(actionTypeHrid, buffTypeHrid) {
        const activeValue = this._getActivePersonalBuff(actionTypeHrid, buffTypeHrid);
        const simSet = this.scrollSimulationByActionType[actionTypeHrid];
        if (simSet?.has(buffTypeHrid)) {
            return Math.max(activeValue, SCROLL_BUFF_VALUES[buffTypeHrid] ?? 0);
        }
        return activeValue;
    }

    /**
     * @param {string} actionTypeHrid
     * @param {string} buffTypeHrid
     * @returns {number}
     */
    _getActivePersonalBuff(actionTypeHrid, buffTypeHrid) {
        const personalBuffs = this.personalActionTypeBuffsMap[actionTypeHrid];
        if (!Array.isArray(personalBuffs)) return 0;
        const buff = personalBuffs.find((entry) => entry?.typeHrid === buffTypeHrid);
        return buff?.flatBoost || 0;
    }

    /**
     * Arm scroll simulation for a specific action type before running calculations.
     * @param {string} actionTypeHrid
     * @param {Set<string>} buffTypeSet - Set of buffTypeHrids to simulate
     */
    setScrollSimulation(actionTypeHrid, buffTypeSet) {
        if (buffTypeSet?.size > 0) {
            this.scrollSimulationByActionType[actionTypeHrid] = buffTypeSet;
        } else {
            delete this.scrollSimulationByActionType[actionTypeHrid];
        }
    }

    /**
     * Disarm scroll simulation for a specific action type after calculations are done.
     * @param {string} actionTypeHrid
     */
    clearScrollSimulation(actionTypeHrid) {
        delete this.scrollSimulationByActionType[actionTypeHrid];
    }

    /**
     * Returns true when a scroll buff is being simulated (simulated value > active value).
     * Used by display code to decide whether to show the scroll sprite on a buff row.
     * @param {string} actionTypeHrid
     * @param {string} buffTypeHrid
     * @returns {boolean}
     */
    isBuffBeingSimulated(actionTypeHrid, buffTypeHrid) {
        const simSet = this.scrollSimulationByActionType[actionTypeHrid];
        if (!simSet?.has(buffTypeHrid)) return false;
        return (SCROLL_BUFF_VALUES[buffTypeHrid] ?? 0) > this._getActivePersonalBuff(actionTypeHrid, buffTypeHrid);
    }

    /**
     * Get player's skills
     * @returns {Array|null} Character skills
     */
    getSkills() {
        return this.characterSkills ? [...this.characterSkills] : null;
    }

    /**
     * Get player's inventory
     * @returns {Array|null} Character items
     */
    /**
     * The Bestiary as last fetched: one row per monster with its defeated count.
     * @returns {Array<{monsterHrid: string, count: number, tierData?: string}>|null} Null until the
     *   Achievements → Bestiary tab has loaded it this session
     */
    getCharacterMonsters() {
        return this.characterMonsters || null;
    }

    /**
     * When the Bestiary was last fetched.
     * @returns {number|null} Epoch milliseconds, null before the first reading
     */
    getCharacterMonstersAt() {
        return this.characterMonstersAt || null;
    }

    /**
     * The Collections log as last fetched: one row per collected item with its count.
     * @returns {Array<{characterID?: number, itemHrid: string, count: number, enhancementData?: string}>|null}
     *   Null until the Achievements → Collections tab has loaded it this session
     */
    getCharacterCollections() {
        return this.characterCollections || null;
    }

    /**
     * The character's own achievement list: one row per achievement the server
     * has a record for, `{achievementHrid, isCompleted}`, kept current by
     * `achievements_updated`. Not every row is known to carry progress; callers
     * must not read a missing field as zero.
     * @returns {Array<{achievementHrid: string, isCompleted: boolean}>|null} Null when no character list is loaded
     */
    getCharacterAchievements() {
        const list = this.characterData?.characterAchievements;
        return Array.isArray(list) ? list : null;
    }

    getInventory() {
        return this.characterItems ? [...this.characterItems] : null;
    }

    /**
     * Get player's market listings
     * @returns {Array} Market listings array
     */
    getMarketListings() {
        return this.characterData?.myMarketListings ? [...this.characterData.myMarketListings] : [];
    }

    /**
     * Get the current blocked character map { [characterId]: name }
     * @returns {Object} Blocked character map, or empty object if not available
     */
    getBlockedCharacterMap() {
        return this.characterData?.blockedCharacterMap || {};
    }

    /**
     * Whether an item (at a given enhancement level) carries a given mark kind.
     *
     * A mark's range is inclusive on both ends — `isMarked(ranges, level) = ranges.some(r =>
     * level >= r.min && level <= r.max)` in the client. "All levels" is stored as
     * `{minEnhancementLevel: 0, maxEnhancementLevel: 1000}` rather than a separate flag, so no
     * special-casing is needed here beyond the inclusive range check.
     *
     * @param {string} itemHrid - The item
     * @param {'favorite'|'lock'} kind - Which mark to check for
     * @param {number} enhancementLevel - The enhancement level to check
     * @returns {boolean} True if any mark of that kind covers this item at this level
     * @private
     */
    _hasItemMark(itemHrid, kind, enhancementLevel) {
        const marks = this.characterData?.characterItemMarks;
        if (!Array.isArray(marks) || marks.length === 0) return false;
        return marks.some(
            (mark) =>
                mark.itemHrid === itemHrid &&
                mark.kind === kind &&
                enhancementLevel >= (mark.minEnhancementLevel ?? 0) &&
                enhancementLevel <= (mark.maxEnhancementLevel ?? 0)
        );
    }

    /**
     * Whether an item is Locked at a given enhancement level.
     *
     * A Locked item cannot be sold to the shop or listed on the market — see the
     * marketplace panel's own "This item is locked and cannot be sold." message. On a
     * server that has not shipped item marks yet, `characterItemMarks` never arrives and
     * this always reports false, matching today's behavior exactly.
     *
     * @param {string} itemHrid - The item
     * @param {number} [enhancementLevel] - The enhancement level to check; defaults to 0
     * @returns {boolean} True if the item is locked at this level
     */
    isItemLocked(itemHrid, enhancementLevel = 0) {
        return this._hasItemMark(itemHrid, 'lock', enhancementLevel);
    }

    /**
     * Whether an item is marked Favorite at a given enhancement level.
     *
     * @param {string} itemHrid - The item
     * @param {number} [enhancementLevel] - The enhancement level to check; defaults to 0
     * @returns {boolean} True if the item is favorited at this level
     */
    isItemFavorite(itemHrid, enhancementLevel = 0) {
        return this._hasItemMark(itemHrid, 'favorite', enhancementLevel);
    }

    /**
     * Apply the changed quests a message carries. An absent quest is unchanged.
     * @param {Array<Object>|null|undefined} updatedQuests - `endCharacterQuests`
     * @private
     */
    _mergeQuests(updatedQuests) {
        if (!Array.isArray(updatedQuests) || updatedQuests.length === 0) return;
        if (!Array.isArray(this.characterQuests)) this.characterQuests = [];

        for (const updatedQuest of updatedQuests) {
            const index = this.characterQuests.findIndex((q) => q.id === updatedQuest.id);
            if (index !== -1) {
                this.characterQuests[index] = updatedQuest;
            } else {
                this.characterQuests.push(updatedQuest);
            }
        }
        // Remove quests that left the board: claimed, or discarded (the server keeps the
        // id and sends status '/quest_status/discarded', captured live on the test server)
        this.characterQuests = this.characterQuests.filter(
            (q) => q.status !== '/quest_status/claimed' && q.status !== '/quest_status/discarded'
        );
    }

    /**
     * Whether the character still has an unfinished tutorial quest. Claimed and discarded both count as
     * finished (quests_updated also drops both from characterQuests).
     * @returns {boolean}
     */
    hasTutorialQuest() {
        return (this.characterQuests || []).some(
            (quest) =>
                quest.category === '/quest_category/tutorial' &&
                quest.status !== '/quest_status/claimed' &&
                quest.status !== '/quest_status/discarded'
        );
    }

    /**
     * Get active task action HRIDs
     * @returns {Array<string>} Array of action HRIDs that are currently active tasks
     */
    getActiveTaskActionHrids() {
        if (!this.characterQuests || this.characterQuests.length === 0) {
            return [];
        }

        return this.characterQuests
            .filter(
                (quest) =>
                    quest.category === '/quest_category/random_task' &&
                    quest.status === '/quest_status/in_progress' &&
                    quest.actionHrid
            )
            .map((quest) => quest.actionHrid);
    }

    /**
     * Get the monster HRIDs named by the character's active combat tasks.
     *
     * `taskDamage` from task badges and trinkets pays only while the monster
     * being fought is one of these, so the combat simulator needs the list to
     * decide the bonus per encounter rather than per run.
     *
     * @returns {Array<string>} Monster HRIDs of in-progress combat tasks, possibly empty
     */
    getActiveTaskMonsterHrids() {
        if (!this.characterQuests || this.characterQuests.length === 0) {
            return [];
        }

        return this.characterQuests
            .filter(
                (quest) =>
                    quest.category === '/quest_category/random_task' &&
                    quest.status === '/quest_status/in_progress' &&
                    quest.monsterHrid
            )
            .map((quest) => quest.monsterHrid);
    }

    /**
     * How many more kills each active combat task still wants.
     *
     * The simulator's task bonus stops when the task does, so it needs the
     * REMAINING count — `goalCount - currentCount` — not the goal. Two tasks
     * can name the same monster, and then their remainders add: the bonus runs
     * until both are satisfied. A task whose progress already meets its goal
     * reports 0 rather than a negative number, and pays nothing.
     *
     * @returns {Object<string, number>} Monster HRID → kills still needed
     */
    getActiveTaskMonsterRemaining() {
        const remaining = {};
        if (!this.characterQuests || this.characterQuests.length === 0) {
            return remaining;
        }

        for (const quest of this.characterQuests) {
            if (
                quest.category !== '/quest_category/random_task' ||
                quest.status !== '/quest_status/in_progress' ||
                !quest.monsterHrid
            ) {
                continue;
            }
            const left = Math.max((Number(quest.goalCount) || 0) - (Number(quest.currentCount) || 0), 0);
            remaining[quest.monsterHrid] = (remaining[quest.monsterHrid] || 0) + left;
        }

        return remaining;
    }

    /**
     * Check if an action is currently an active task
     * @param {string} actionHrid - Action HRID to check
     * @returns {boolean} True if action is an active task
     */
    isTaskAction(actionHrid) {
        const activeTasks = this.getActiveTaskActionHrids();
        return activeTasks.includes(actionHrid);
    }

    /**
     * Base and enhancement parts of a worn item's task speed, with the game's enhancement table.
     * @param {Object} itemDetail - Item from itemDetailMap
     * @param {number} enhancementLevel
     * @returns {{base: number, enhancement: number}} Fractions (0.15 is 15%)
     */
    getTaskSpeedParts(itemDetail, enhancementLevel) {
        return taskSpeedParts(
            itemDetail,
            enhancementLevel,
            this.initClientData?.enhancementLevelTotalBonusMultiplierTable
        );
    }

    /**
     * Get task speed bonus from equipped task badges
     * @returns {number} Task speed percentage (e.g., 15 for 15%)
     */
    getTaskSpeedBonus() {
        if (!this.characterEquipment || !this.initClientData) {
            return 0;
        }

        let totalTaskSpeed = 0;

        // Task badges are in trinket slot
        const trinketLocation = '/item_locations/trinket';
        const equippedItem = this.characterEquipment.get(trinketLocation);

        if (!equippedItem || !equippedItem.itemHrid) {
            return 0;
        }

        const itemDetail = this.initClientData.itemDetailMap[equippedItem.itemHrid];
        if (!itemDetail || !itemDetail.equipmentDetail) {
            return 0;
        }

        const taskSpeed = itemDetail.equipmentDetail.noncombatStats?.taskSpeed || 0;
        if (taskSpeed === 0) {
            return 0;
        }

        // base + table[level] * bonus, as the game adds it (bonus already includes the 5x trinket slot)
        const { base, enhancement } = this.getTaskSpeedParts(itemDetail, equippedItem.enhancementLevel || 0);
        totalTaskSpeed = (base + enhancement) * 100; // Convert to percentage

        return totalTaskSpeed;
    }

    /**
     * Build monster-to-sortIndex mapping from combat zone data
     * Used for sorting combat tasks by zone progression order
     * @private
     */
    buildMonsterSortIndexMap() {
        if (!this.initClientData || !this.initClientData.actionDetailMap) {
            return;
        }
        const indexes = buildMonsterIndexes(this.initClientData);
        this.monsterSortIndexMap = indexes.sortIndexMap;
        this.bossMonsterHrids = indexes.bossHrids;
    }

    /**
     * Take a newer copy of the static game data off the wire.
     *
     * The game sends `init_client_data` when the version it holds in localStorage
     * is older than the server's: the first load after a game patch. Toolasha
     * reads the stored copy at startup, before that message arrives, so without
     * this it ran a whole session on the pre-patch data. The message is the full
     * data (the game stores the message object itself), so it is used as is.
     *
     * The swap is all or nothing: the payload is checked and the indexes built
     * aside before anything is assigned, so a bad payload or a throw leaves the
     * old data and indexes in place. A copy of the version already held does
     * nothing. Consumers that derive caches from the data listen for
     * `client_data_updated`.
     * @param {Object} data - Parsed `init_client_data` message
     * @param {Object} [options]
     * @param {boolean} [options.fromWire=true] - False for a copy another tab stored
     * @returns {boolean} True when the held data was replaced
     * @private
     */
    _applyWireClientData(data, { fromWire = true } = {}) {
        if (!isUsableClientData(data)) {
            console.warn('[Data Manager] Ignored an init_client_data without the expected game data');
            return false;
        }
        const previousVersion = this.initClientData?.versionTimestamp ?? null;
        if (this.initClientData && previousVersion === data.versionTimestamp) return false;

        let indexes;
        try {
            indexes = buildMonsterIndexes(data);
        } catch (error) {
            console.error('[Data Manager] Kept the held game data; the new copy could not be indexed:', error);
            return false;
        }

        this.initClientData = data;
        this.monsterSortIndexMap = indexes.sortIndexMap;
        this.bossMonsterHrids = indexes.bossHrids;
        if (fromWire) this._clientDataFromWire = true;

        // Nothing left for the startup poll to find
        if (this.loadRetryInterval) {
            clearInterval(this.loadRetryInterval);
            this.loadRetryInterval = null;
        }

        if (previousVersion) {
            console.log(`[Data Manager] Game data updated: ${previousVersion} -> ${data.versionTimestamp}`);
        }
        this.emit('client_data_updated', { previousVersion, versionTimestamp: data.versionTimestamp });
        return true;
    }

    /**
     * Follow the game's stored client data when another tab replaces it.
     *
     * The game asks the server for new data only when the version it stores is
     * stale, and it reads that version when it connects, a while after Toolasha
     * read the stored copy at startup. If another tab took a patch's data in
     * between, this tab's server sends nothing and the game loads the stored copy
     * instead, so no `init_client_data` reaches the socket. The browser's
     * `storage` event (fired only in the other tabs) catches that write; the
     * multi-MB copy is decompressed only for the game's own key.
     * @private
     */
    _watchStoredClientData() {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
        window.addEventListener('storage', (event) => {
            if (event.key !== GAME_CLIENT_DATA_KEY) return;
            try {
                if (
                    typeof localStorageUtil === 'undefined' ||
                    typeof localStorageUtil.getInitClientData !== 'function'
                ) {
                    return;
                }
                const stored = localStorageUtil.getInitClientData();
                // Newer only, as the startup read: a stored copy never trades the held one down
                const held = this.initClientData?.versionTimestamp;
                if (held && !isNewerVersion(stored?.versionTimestamp, held)) return;
                this._applyWireClientData(stored, { fromWire: false });
            } catch (error) {
                console.error('[Data Manager] Failed to follow the stored game data:', error);
            }
        });
    }

    /**
     * Find the combat zone actionHrid that contains a given monster
     * @param {string} monsterHrid - Monster HRID (e.g., "/monsters/bear")
     * @returns {string|null} Zone actionHrid or null
     */
    getCombatZoneForMonster(monsterHrid) {
        if (!this.initClientData?.actionDetailMap) return null;

        for (const [zoneHrid, action] of Object.entries(this.initClientData.actionDetailMap)) {
            if (action.type !== '/action_types/combat') continue;

            const spawns = action.combatZoneInfo?.fightInfo?.randomSpawnInfo?.spawns || [];
            const bosses = action.combatZoneInfo?.fightInfo?.bossSpawns || [];

            for (const spawn of [...spawns, ...bosses]) {
                if (spawn.combatMonsterHrid === monsterHrid) {
                    return zoneHrid;
                }
            }
        }
        return null;
    }

    /**
     * Get zone sortIndex for a monster (for task sorting)
     * @param {string} monsterHrid - Monster HRID (e.g., "/monsters/rat")
     * @returns {number} Zone sortIndex (999 if not found)
     */
    getMonsterSortIndex(monsterHrid) {
        return this.monsterSortIndexMap.get(monsterHrid) ?? 999;
    }

    /**
     * Check if a monster is a boss (appears in bossSpawns of any combat zone)
     * @param {string} monsterHrid - Monster HRID (e.g., "/monsters/crystal_colossus")
     * @returns {boolean} True if the monster is a boss
     */
    isBossMonster(monsterHrid) {
        return this.bossMonsterHrids.has(monsterHrid);
    }

    /**
     * Get monster HRID from display name (for task sorting)
     * @param {string} monsterName - Monster display name (e.g., "Jerry")
     * @returns {string|null} Monster HRID or null if not found
     */
    getMonsterHridFromName(monsterName) {
        if (!this.initClientData || !this.initClientData.combatMonsterDetailMap) {
            return null;
        }

        // Search for monster by display name
        for (const [hrid, monster] of Object.entries(this.initClientData.combatMonsterDetailMap)) {
            if (monster.name === monsterName) {
                return hrid;
            }
        }

        return null;
    }

    /**
     * Register event listener
     * @param {string} event - Event name
     * @param {Function} callback - Handler function
     */
    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, []);
        }
        this.eventListeners.get(event).push(callback);
    }

    /**
     * Unregister event listener
     * @param {string} event - Event name
     * @param {Function} callback - Handler function to remove
     */
    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            const index = listeners.indexOf(callback);
            if (index > -1) {
                listeners.splice(index, 1);
            }
        }
    }

    /**
     * Emit event to all listeners
     * Only character_switching is critical (must run immediately for proper cleanup)
     * All other events including character_switched and character_initialized are deferred
     * @param {string} event - Event name
     * @param {*} data - Event data
     * @returns {Promise<void>|undefined} For critical events, a promise that settles once every
     *   async listener has, so a caller that must not proceed until they have can await it.
     *   Deferred events return undefined — there is nothing to wait for.
     */
    emit(event, data) {
        // Snapshot at emit time. Lifecycle listeners commonly unregister themselves
        // during character_switching; iterating the live array would shift entries and
        // deterministically skip the next cleanup handler. Deferred events must also not
        // be delivered to listeners that subscribed after the event was emitted.
        const listeners = [...(this.eventListeners.get(event) || [])];

        // Only character_switching must run immediately (cleanup phase)
        // character_switched can be deferred - it just schedules re-init anyway
        const isCritical = event === 'character_switching';

        if (isCritical) {
            // Run immediately on main thread.
            //
            // An async listener's promise is collected and handed back so the
            // emitter can wait for it: the queue snapshot of the departing
            // character is written here, and the re-init that reads it back
            // begins as soon as this returns.
            const settled = [];
            for (const listener of listeners) {
                try {
                    const result = listener(data);
                    if (result && typeof result.then === 'function') {
                        settled.push(
                            Promise.resolve(result).catch((error) => {
                                console.error(`[Data Manager] Error in ${event} listener:`, error);
                            })
                        );
                    }
                } catch (error) {
                    console.error(`[Data Manager] Error in ${event} listener:`, error);
                }
            }
            return settled.length > 0 ? Promise.all(settled) : undefined;
        } else {
            // Defer all other events to prevent main thread blocking
            setTimeout(() => {
                // The snapshot fixes *which* listeners this event goes to, but a
                // tick is long enough for a feature to be disabled in between —
                // a character switch tears down a hundred of them — and calling
                // a listener whose feature has already cleaned up is how a
                // handler ends up reading a nulled panel. Deliver only to
                // listeners that were in the snapshot and are still registered.
                const live = this.eventListeners.get(event);
                if (!live || live.length === 0) return;
                const stillRegistered = new Set(live);
                // Timed as one batch: the whole loop is one macrotask, and one
                // macrotask is what a stall is made of — so this is the number
                // the stall ledger's attribution wants (see startStallWatch)
                const startedAt = performanceMonitor.enabled ? performance.now() : 0;
                for (const listener of listeners) {
                    if (!stillRegistered.has(listener)) continue;
                    try {
                        listener(data);
                    } catch (error) {
                        console.error(`[Data Manager] Error in ${event} listener:`, error);
                    }
                }
                if (startedAt) performanceMonitor.record(`event:${event}`, performance.now() - startedAt);
            }, 0);
        }
    }
}

const dataManager = new DataManager();

export default dataManager;
