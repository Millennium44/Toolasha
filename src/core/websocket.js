/**
 * WebSocket Hook Module
 * Intercepts WebSocket messages from the MWI game server
 *
 * Uses WebSocket constructor wrapper for better performance than MessageEvent.prototype.data hooking
 */

import { setCurrentProfile, evidenceFromSharedProfile, noteSharedClassEvidence } from './profile-manager.js';
import storage from './storage.js';
import performanceMonitor from '../utils/performance-monitor.js';
import { gmGetValue, gmSetValue, gmDeleteValue } from '../utils/gm-traffic.js';
import {
    BATTLE_BRIDGE_INDEX_KEY,
    BATTLE_BRIDGE_KEY,
    BATTLE_BRIDGE_REQUEST_KEY,
    MAX_BATTLE_BRIDGE_CHARACTERS,
    battleBridgeKeyFor,
} from '../utils/battle-bridge-keys.js';

/**
 * Message types that bypass the content-hash deduplication.
 *
 * The content dedup drops a message only when it is byte-identical to the most
 * recent message of its type on the same socket and arrived within
 * CONTENT_DEDUP_WINDOW_MS. A type is listed here when two byte-identical
 * deliveries in a row must both count, or when it should always trigger UI
 * updates (profile_shared, battle_unit_fetched).
 *
 * The rationale entries below were written when the dedup compared only the
 * first 100 characters of every message with no time limit, which dropped
 * messages that differed past character 100. They are kept as the record of
 * why each type is listed; the 100-character argument no longer applies.
 *
 * - `abilities_updated`: equipping and unequipping the same ability produce
 *   messages whose first 100 characters are identical — type, character id and
 *   the opening ability hrid fill the window, and the slotNumber that says
 *   which way it went sits past it. Hashing them would drop the second and
 *   leave the equipped kit stuck on the first.
 * - `battle_updated`: consecutive combat ticks can open with identical text —
 *   same type, same battle, same unit ids — and differ only in hitpoints
 *   further in, so the 100-char hash would drop the update that matters.
 * - `new_battle`: the message every baseline is seeded from, and it opens with
 *   its type, its battle id and the first monster's hrid — a hundred
 *   characters two consecutive waves of the same zone fill identically. The
 *   content dedup used to forget at a hundred entries, so a hash that
 *   collided minutes ago could be gone and back again; the one that is dropped
 *   is the one that re-baselines the fight, and everything diffed afterwards
 *   is against the wrong units.
 * - `guild_battle_updated`: the guild trial's spectator stream, and the worst
 *   hash collision of the lot: every tick opens `{"type":"guild_battle_updated",
 *   "battleId":1,"tier":2,"pMap":{"1":{"cHP":…` — type, battle and tier fill
 *   the window on their own, so consecutive ticks are identical for far more
 *   than a hundred characters and only the health past it differs. Hashed, a
 *   whole trial collapses to one tick.
 * - `guild_skilling_updated` and the guild-trial lifecycle four: the rest of
 *   the guild-trial family, for the same reason and worse.
 *   `guild_skilling_updated` opens `{"type":"guild_skilling_updated",
 *   "trialHrid":"/guild_skilling/crafting","tier":10,"currentProgress":` — a
 *   hundred characters exactly, so every tick of an hour's skilling trial
 *   hashes identically and only `actionCounter`, right at the end, ever
 *   changes. The lifecycle four are short enough to fit inside the window
 *   whole, so a second trial of the same skill would silently drop its own
 *   start or end.
 * - `community_buffs_updated`: two donations to the same buff in a row produce
 *   messages whose first 100 characters are identical — type, buff id and hrid
 *   fill the window, and the changed expireTime/level sit past it — so the
 *   content hash would drop the extension and expiry alerts would fire against
 *   a stale clock.
 * - `loot_opened`: opening the same chest twice in a row produces two messages
 *   whose first 100 characters are identical — same type, same chest, same
 *   count — so the content hash would drop the second and the treasure ledger
 *   would undercount every repeat opening.
 * - the live-buff family (`house_rooms_updated`, `achievement_buffs_updated`,
 *   `moo_pass_buffs_updated`, `equipment_buffs_updated`, `personal_buffs_updated`,
 *   `guild_buffs_updated`): each replaces a whole action-type buff map, and two
 *   genuine consecutive updates share the type plus the first map key, so the
 *   100-character prefix hash collapses them and the second change is lost.
 * - `market_item_values_updated`: the payload opens with the whole value map,
 *   so two refreshes that leave the first few items unchanged share their first
 *   100 characters and the second — carrying every value that did move — would
 *   be dropped. Key order is the server's to choose, so this cannot be relied
 *   on to put the changing version field inside the window.
 * - `guild_updated`: guild updates open with the same guild id and name every
 *   time; what changed (xp, level, member counts) sits past the hash window,
 *   so a quick pair would drop the second and leave the guild panels a step
 *   behind.
 *
 * One Set lookup per message, rather than a chain of string comparisons on
 * every frame the socket delivers.
 */
/** Socket hosts of the game servers: live and test, international and CN mirror */
const GAME_SOCKET_HOSTS = [
    'api.milkywayidle.com',
    'api-test.milkywayidle.com',
    'api.milkywayidlecn.com',
    'api-test.milkywayidlecn.com',
];

const SKIP_DEDUP_TYPES = new Set([
    'quests_updated',
    'action_completed',
    'actions_updated',
    'items_updated',
    'market_item_order_books_updated',
    'market_item_values_updated',
    'market_listings_updated',
    'profile_shared',
    'battle_consumable_ability_updated',
    'abilities_updated',
    // A delta of whole rows; two updates sharing a prefix (same first talisman id) are still two updates.
    'talismans_updated',
    // Both open with a stable block (party id / the character object), so a genuine repeat would match the prefix.
    'party_updated',
    'character_stats_updated',
    'battle_unit_fetched',
    'battle_updated',
    'new_battle',
    'guild_battle_updated',
    'guild_skilling_updated',
    'new_guild_battle',
    'new_guild_skilling',
    'end_guild_battle',
    'end_guild_skilling',
    'action_type_consumable_slots_updated',
    // Server notices: the same refusal twice is two refusals, not one frame seen twice
    'error',
    'info',
    'consumable_buffs_updated',
    'community_buffs_updated',
    'house_rooms_updated',
    // Carries the full mark list; two lists sharing an unchanged first mark agree for far more
    // than the dedup prefix, so a lock toggled further down the list would be dropped as a repeat.
    'item_marks_updated',
    // A moderator's delete and undelete of one message differ only in isDeleted, which sits past
    // the dedup prefix; dropping the second leaves the message flagged deleted.
    'chat_message_updated',
    // The whole block list each time: a block repeated after an unblock is byte-identical to the
    // first, and a long list agrees past the prefix, so either would be dropped as a repeat.
    'character_blocks_updated',
    'achievement_buffs_updated',
    'moo_pass_buffs_updated',
    'equipment_buffs_updated',
    'personal_buffs_updated',
    'guild_buffs_updated',
    'character_info_updated',
    'labyrinth_updated',
    'loadouts_updated',
    'setting_updated',
    'labyrinth_room_progress',
    'loot_opened',
    'guild_updated',
    'leaderboard_updated',
    // Opening the same player's loadout twice gives the same reply; a dropped repeat would leave a
    // fetch waiting on a reply that already came, and the capture a step behind the server.
    'loadout_shared',
    // Two trigger edits in a row open with the same type and ability or item hrid; the changed
    // conditions sit past the prefix, so the second edit would be dropped as a repeat.
    'all_combat_triggers_updated',
    'combat_triggers_updated',
    'achievements_updated',
]);

/** How long an `action_completed` or `loot_opened` counts as a re-delivery of the same message */
const TTL_DEDUP_WINDOW_MS = 50;

/** How many characters from each end of a message go into the TTL dedup key */
const TTL_KEY_EDGE = 64;

/**
 * A cheap key for the short-TTL duplicate check: length plus the first and
 * last characters. Two messages of the same type that agree on all three
 * within 50 ms are a re-delivery, not two events — and keying the map on the
 * whole payload meant hashing several kilobytes of combat state per message.
 * @param {string} message - Raw message text
 * @returns {string}
 */
function ttlDedupKey(message) {
    if (message.length <= TTL_KEY_EDGE * 2) return `${message.length}:${message}`;
    return `${message.length}:${message.slice(0, TTL_KEY_EDGE)}${message.slice(-TTL_KEY_EDGE)}`;
}

/**
 * How long a byte-identical frame on one socket still counts as a re-delivery of the same frame.
 *
 * The content dedup exists for one case: the same physical frame reaching `processMessage` through
 * more than one interception path (the hooked `MessageEvent.data` getter, the per-socket listener,
 * another userscript re-dispatching the event). Those arrive within one task, milliseconds apart.
 * The slowest conceivable echo is a re-dispatch queued with `setTimeout`, which a hidden tab clamps
 * to about one second, so one second covers every path. The old map had no time limit at all, so a
 * whole-state message that returned to an earlier state (block, unblock, block again) was
 * byte-identical to the first and dropped as a "repeat" however long ago that was.
 */
const CONTENT_DEDUP_WINDOW_MS = 1000;

/** Messages longer than this get a whole-content hash in their dedup key, not just their edges */
const CONTENT_KEY_FULL_HASH_FROM = 256;

/**
 * A copy of a piece cut out of a message. An engine may keep a slice or a regex capture as a view into
 * the whole message, so one that is stored would keep its whole payload (the multi-MB
 * `init_client_data` among them) in memory.
 * @param {string} piece - A short part of a message
 * @returns {string}
 */
function freshCopy(piece) {
    return JSON.parse(JSON.stringify(piece));
}

/**
 * Key for the content dedup: length, both edges and (for long messages) an FNV-1a hash of every
 * character, so two messages that agree on a prefix, or on both edges, are still told apart. A
 * collision needs the same length, edges and 32-bit hash. One linear pass is cheaper than the
 * JSON.parse the message gets next.
 * The edges are copied ({@link freshCopy}), since the key outlives the message.
 * @param {string} message - Raw message text
 * @returns {string}
 */
function contentDedupKey(message) {
    if (message.length <= CONTENT_KEY_FULL_HASH_FROM) return `${message.length}:${message}`;
    let hash = 0x811c9dc5;
    for (let i = 0; i < message.length; i++) {
        hash = Math.imul(hash ^ message.charCodeAt(i), 0x01000193);
    }
    const edges = freshCopy(message.slice(0, TTL_KEY_EDGE) + message.slice(-TTL_KEY_EDGE));
    return `${message.length}:${hash >>> 0}:${edges}`;
}

/**
 * The only message types `saveCombatSimData` does anything for.
 *
 * Checked at the call site so the hundreds of other messages a minute do not
 * each pay for an async call that falls through every branch.
 */
const CLIENT_DATA_FINGERPRINT_KEY = 'toolasha_init_client_data_fp';

const COMBAT_SIM_MESSAGE_TYPES = new Set(['init_character_data', 'init_client_data', 'new_battle', 'profile_shared']);

/** How many shared profiles are kept in the export list. */
const MAX_STORED_PROFILES = 20;

/**
 * Types a hold never keeps back: the login that ends one, and the static game data, which every character
 * shares and the login itself is read against.
 */
const NEVER_HELD_TYPES = new Set(['init_character_data', 'init_client_data']);

/** Messages one hold keeps: many minutes of combat, so only a login that never finishes gets there */
const MAX_HELD_MESSAGES = 5000;

/** Distinct message types the per-type counter keeps (the game has about a hundred) */
const MAX_COUNTED_TYPES = 300;

/** Retries of the localStorage client-data capture before giving up (~2 min). */
const MAX_CLIENT_DATA_RETRIES = 60;

/**
 * Least time between two GM-storage writes of a character's bridged battle, for a userscript manager with
 * no `GM_addValueChangeListener` only.
 *
 * `new_battle` arrives at the start of every fight, and every `GM_setValue` rewrites the script's whole
 * value record (tens of MB, held twice by the browser until it collects garbage). So the battle is not
 * written periodically where a simulator page can ask for it: it is written when this tab opens a
 * simulator (see {@link WebSocketHook#flushBattleBridge}), when an import asks
 * ({@link WebSocketHook#watchBattleRequests}), and when the page closes or changes character. Without a
 * listener nothing can ask, so there the newest battle is still written once per interval.
 */
const BATTLE_BRIDGE_MIN_INTERVAL_MS = 60 * 1000;

class WebSocketHook {
    constructor() {
        this.isHooked = false;
        this.messageHandlers = new Map();
        // handler -> the call site that registered it, for the per-handler `ws:<type>:<label>` rows. Weak, so a
        // handler that is dropped takes its label with it
        this.handlerLabels = new WeakMap();
        // Handlers registered `atArrival`, which a hold does not keep waiting
        this.arrivalHandlers = new WeakSet();
        /** The hold in place, `{socket, messages, overflowed}`, or null. See {@link WebSocketHook#holdMessages} */
        this._hold = null;
        /** While a held message is being delivered, when it arrived (ms); null otherwise */
        this._lateArrival = null;
        this.socketEventHandlers = new Map();
        this.attachedSockets = new WeakSet();
        /**
         * Track processed message events to avoid duplicate handling when multiple hooks fire.
         *
         * We intercept messages through three paths:
         * 1) MessageEvent.prototype.data getter
         * 2) The WebSocket constructor subclass wrapper (attachSocketListeners on construct)
         * 3) Direct socket listeners in attachSocketListeners
         */
        this.processedMessageEvents = new WeakSet();

        /**
         * Last message seen per (socket, type): `{ key: contentDedupKey(message), ts }`, so a
         * re-delivery of the frame just handled collapses (same content, different event
         * objects). Only the most recent message of a type counts: A, B, A is three events.
         */
        this.processedMessages = new Map(); // `${socketKey}:${type}` -> { key, ts } (monotonic ms)
        this.recentActionCompleted = new Map(); // socket-scoped ttlDedupKey(message) -> timestamp (50ms TTL dedup)

        /**
         * Stable small integer per socket, for the dedup key prefixes above.
         * A WeakMap so a closed socket's id goes away with the socket itself.
         */
        this.socketDedupIds = new WeakMap();
        this.nextSocketDedupId = 1;

        /** Pristine MessageEvent.data getter, fetched lazily when a foreign hook breaks (null = unobtainable) */
        this.nativeDataGet = undefined;
        /** Newest `new_battle` not yet bridged to GM storage: `{message, owner}` or null */
        this.pendingBattleBridge = null;
        /**
         * This tab's newest `new_battle`, kept after it is written: GM storage is shared, so another
         * tab's trailing write can replace it, and opening a simulator from this tab rewrites it.
         */
        this.latestBattleBridge = null;
        /** Trailing-write timer for {@link WebSocketHook#pendingBattleBridge} */
        this.battleBridgeTimer = null;
        /** When a battle was last written to GM storage (ms) */
        this.lastBattleBridgeWriteAt = 0;
        /** Whether {@link WebSocketHook#watchBattleRequests} has registered */
        this.battleRequestsWatched = false;
        /** The foreign-hook diagnostic is said once, not per message */
        this.notedForeignHookFailure = false;
        /**
         * How many string frames have reached {@link processMessage} on this page.
         *
         * Only ever read as "has anything at all arrived": it is what separates a
         * hook that never installed from a hook that is delivering fine but missed
         * the one-shot `init_character_data` — see DataManager's startup
         * diagnostic. Counted before deduplication, because the question is
         * whether frames are being observed, not whether they were acted on.
         */
        this.messagesSeen = 0;
        /**
         * Messages dispatched to handlers this session, per type, for the performance export. Counted after the
         * duplicate drop and the parse, so it says what the handlers were given. One Map update per message, always on:
         * gating it on the monitor would leave a session measured only from the moment the panel opened.
         */
        this.typeCounts = new Map();
        /**
         * True once this hook has attached to a game socket that was *already
         * past the handshake* when it found it.
         *
         * This is the whole difference between "we might have missed the
         * one-shot payload" and "we cannot have". {@link wrapWebSocketConstructor}
         * attaches from inside the constructor, at readyState CONNECTING, so
         * every frame that connection will ever deliver — `init_character_data`
         * first among them — passes through us. The `MessageEvent.data` path
         * attaches on the first frame it is asked to read, by which time the
         * socket is OPEN and the opening payload has already been handed to the
         * game; nothing replays it.
         *
         * So a page in the dead-script state can be told apart from a page that
         * is merely still loading within milliseconds of the first frame,
         * instead of by waiting out a thirty-second timeout. DataManager's
         * startup recovery reads it — see `_canRecoverEarly`.
         */
        this.attachedAfterSocketOpen = false;

        /**
         * The game socket this hook is currently listening to, or null when
         * there is none.
         *
         * `currentWebSocket` above is the *constructor*; this is the instance.
         * Held strongly, unlike `attachedSockets` and `socketDedupIds`, because
         * a WeakSet cannot be asked "which one" — and cleared again the moment
         * that socket closes, so nothing outlives its connection.
         *
         * The one reader is {@link closeActiveGameSocket}.
         */
        this.activeGameSocket = null;

        /**
         * Sockets this script closed itself ({@link closeActiveGameSocket}).
         * Their close looks exactly like the game's "opened from another device
         * or window" close — 1005, clean — so a reader that acts on that close
         * asks {@link wasClosedByToolasha} first.
         */
        this.selfClosedSockets = new WeakSet();
        this.messageCleanupInterval = null;
        this.isSocketWrapped = false;
        this.originalWebSocket = null;
        this.currentWebSocket = null;
        this.clientDataRetryTimeout = null;
        /** Serialises overlapping profile_shared persistence (read-modify-write across awaits) */
        this._profileChain = null;
    }

    /**
     * Install the WebSocket hook
     * MUST be called before WebSocket connection is established
     * Uses MessageEvent.prototype.data hook (same method as MWI Tools)
     */
    install() {
        if (this.isHooked) {
            console.warn('[WebSocket Hook] Already installed');
            return;
        }

        this.wrapWebSocketConstructor();

        // Capture hook instance for closure
        const hookInstance = this;

        // Hook MessageEvent.prototype.data on the PAGE's prototype (via unsafeWindow)
        // Using the sandbox's MessageEvent fails when Tampermonkey isolates prototypes
        const pageMessageEvent = typeof unsafeWindow !== 'undefined' ? unsafeWindow.MessageEvent : MessageEvent;
        const dataProperty = Object.getOwnPropertyDescriptor(pageMessageEvent.prototype, 'data');
        const originalGet = dataProperty.get;

        dataProperty.get = function hookedGet() {
            const socket = this.currentTarget;

            // Only hook MWI game server (URL check handles non-WebSocket events safely)
            if (!hookInstance.isGameSocket(socket)) {
                return originalGet.call(this);
            }

            // Already processed — pass through without re-processing
            if (hookInstance.isMessageEventProcessed(this)) {
                return originalGet.call(this);
            }

            hookInstance.attachSocketListeners(socket);

            // `originalGet` is whatever the property held when Toolasha
            // installed — on a page with several userscripts that can be
            // another script's wrapper, and one of those throwing (seen live:
            // a foreign hook's character-switch teardown) would otherwise
            // break message delivery to this script and to the game alike.
            let message;
            try {
                message = originalGet.call(this);
            } catch (error) {
                message = hookInstance.readDataBypassingForeignHooks(this, error);
                if (message === undefined) throw error;
            }

            hookInstance.markMessageEventProcessed(this);
            // Whatever this getter returns is what the *game* reads from
            // `event.data`, so a throw in our own processing is a throw out of
            // the game's message handler. Our work costs at most the frame it
            // was for.
            try {
                hookInstance.processMessage(message, socket);
            } catch (error) {
                console.error('[WebSocket] Dropped a frame our processing could not handle:', error);
            }

            return message;
        };

        Object.defineProperty(pageMessageEvent.prototype, 'data', dataProperty);

        this.isHooked = true;
    }

    /**
     * Read a MessageEvent's data through a pristine native getter, sidestepping
     * a broken foreign hook.
     *
     * Several userscripts hook `MessageEvent.prototype.data` on this page, each
     * wrapping whichever getter it found — so the chain below Toolasha can
     * contain another script's wrapper, and that wrapper throwing (observed
     * live: a foreign hook's character-switch teardown raising mid-getter)
     * would silently cut message delivery to everything above it. The native
     * getter still exists untouched in a fresh same-origin frame; it is fetched
     * once, cached, and works across realms because it reads an internal slot
     * the realm does not partition.
     *
     * @param {MessageEvent} event - The event whose data the chain failed to produce
     * @param {Error} error - What the chain threw, for the one-time diagnostic
     * @returns {*} The data, or undefined when no native getter could be found
     */
    readDataBypassingForeignHooks(event, error) {
        if (this.nativeDataGet === undefined) {
            this.nativeDataGet = null;
            try {
                const iframe = document.createElement('iframe');
                iframe.style.display = 'none';
                // Same-origin so its realm's getter works on this realm's
                // events, but NO scripts: a frame that runs scripts is a frame
                // a userscript manager may inject every matching script into,
                // booting second copies of them against shared storage for the
                // few milliseconds this helper exists
                iframe.setAttribute('sandbox', 'allow-same-origin');
                (document.documentElement || document.body).appendChild(iframe);
                try {
                    const descriptor = Object.getOwnPropertyDescriptor(
                        iframe.contentWindow.MessageEvent.prototype,
                        'data'
                    );
                    if (typeof descriptor?.get === 'function') this.nativeDataGet = descriptor.get;
                } finally {
                    // Gone whether or not the read worked — a helper frame left
                    // in the document is a frame something else may notice
                    iframe.remove();
                }
            } catch (frameError) {
                console.error('[WebSocket] Could not obtain a native data getter:', frameError);
            }
        }
        if (!this.nativeDataGet) return undefined;

        if (!this.notedForeignHookFailure) {
            this.notedForeignHookFailure = true;
            console.warn(
                "[WebSocket] Another script's MessageEvent.data hook threw; reading past it with the native getter. Its error:",
                error
            );
        }
        try {
            return this.nativeDataGet.call(event);
        } catch {
            return undefined;
        }
    }

    /**
     * Check if a socket belongs to the game server.
     *
     * Duck-typed on purpose, and it must stay that way. Several MWI userscripts
     * replace `window.WebSocket` with a constructor of their own — sometimes
     * from another realm, since a Tampermonkey sandbox and the page do not share
     * prototypes — and against one of those `socket instanceof WebSocket` is
     * silently false. A gate written that way does not fail loudly; it simply
     * stops seeing the game's traffic on whichever page load another script won
     * the constructor. What identifies the game's socket is what it *is*: a URL
     * pointing at the game's server, and something to send on.
     *
     * @param {WebSocket|Object} socket - Anything socket-shaped
     * @returns {boolean} True if game socket
     */
    isGameSocket(socket) {
        if (!socket || typeof socket.url !== 'string') {
            return false;
        }

        return GAME_SOCKET_HOSTS.some((host) => socket.url.indexOf(`${host}/ws`) !== -1);
    }

    /**
     * Wrap the WebSocket constructor to attach lifecycle listeners
     */
    wrapWebSocketConstructor() {
        if (this.isSocketWrapped) {
            return;
        }

        const targetWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        if (typeof targetWindow === 'undefined' || !targetWindow.WebSocket) {
            return;
        }

        const hookInstance = this;

        const wrapConstructor = (OriginalWebSocket) => {
            if (!OriginalWebSocket || OriginalWebSocket.__toolashaWrapped) {
                hookInstance.currentWebSocket = OriginalWebSocket;
                return;
            }

            // Only subclass native WebSocket constructors. Third-party wrappers
            // (other userscripts replacing window.WebSocket) are passed through
            // as-is — Toolasha still intercepts via the MessageEvent.data hook,
            // which also attaches the per-socket listener on first read.
            const isNative = /\[native code\]/.test(Function.prototype.toString.call(OriginalWebSocket));
            if (!isNative) {
                hookInstance.currentWebSocket = OriginalWebSocket;
                return;
            }

            class ToolashaWebSocket extends OriginalWebSocket {
                constructor(...args) {
                    super(...args);
                    hookInstance.attachSocketListeners(this);
                }
            }

            ToolashaWebSocket.__toolashaWrapped = true;
            ToolashaWebSocket.__toolashaOriginal = OriginalWebSocket;

            hookInstance.originalWebSocket = OriginalWebSocket;
            hookInstance.currentWebSocket = ToolashaWebSocket;
        };

        wrapConstructor(targetWindow.WebSocket);

        Object.defineProperty(targetWindow, 'WebSocket', {
            configurable: true,
            get() {
                return hookInstance.currentWebSocket;
            },
            set(nextWebSocket) {
                wrapConstructor(nextWebSocket);
            },
        });
        this.isSocketWrapped = true;
    }

    /**
     * Attach lifecycle listeners to a socket
     * @param {WebSocket} socket - WebSocket instance
     */
    attachSocketListeners(socket) {
        if (!this.isGameSocket(socket)) {
            return;
        }

        // Before the dedup return, so this always names the most recent game
        // socket even if something re-attaches to one we have already seen.
        this.activeGameSocket = socket;

        if (this.attachedSockets.has(socket)) {
            return;
        }

        this.attachedSockets.add(socket);

        // Record whether the handshake had already finished when we got here.
        // 0 is CONNECTING — the constructor-wrapper path, where nothing has been
        // delivered yet. Anything else means the socket was live before this
        // hook saw it, so its one-shot opening payload is gone. Read defensively:
        // `isGameSocket` is duck-typed on purpose, and a foreign wrapper standing
        // in for a real socket need not expose a numeric readyState.
        if (typeof socket.readyState === 'number' && socket.readyState !== 0) {
            this.attachedAfterSocketOpen = true;
        }

        const events = ['open', 'close', 'error'];
        for (const eventName of events) {
            socket.addEventListener(eventName, (event) => {
                // A closed socket is not the active one any more, and holding
                // it would keep it alive for nothing. Only clear it if it is
                // still ours: during a character switch the departing socket
                // closes after the arriving one has already attached.
                if (eventName === 'close' && this.activeGameSocket === socket) {
                    this.activeGameSocket = null;
                }
                this.emitSocketEvent(eventName, event, socket);
            });
        }

        socket.addEventListener('message', (event) => {
            if (!event || this.isMessageEventProcessed(event)) {
                return;
            }

            // Mark BEFORE the first `event.data` read. That read goes through
            // the hooked MessageEvent.data getter, and on an unmarked event the
            // getter dispatches processMessage itself — after which this
            // listener dispatched again. The content-hash dedup silently
            // absorbed the echo for most types, but everything on the
            // skip-dedup list (battle_updated among them) reached every handler
            // twice, and raw tick captures came out half duplicates.
            this.markMessageEventProcessed(event);

            // This read runs the whole hooked-getter chain, foreign wrappers
            // included; one of them throwing must not cost this message
            let data;
            try {
                data = event.data;
            } catch (error) {
                data = this.readDataBypassingForeignHooks(event, error);
                if (data === undefined) return;
            }
            if (typeof data !== 'string') {
                return;
            }

            this.processMessage(data, socket);
        });
    }

    /**
     * Close the game socket, so the client opens a new one and the server
     * resends the payload it only sends per connection.
     *
     * The one caller is DataManager's startup recovery, for the case where
     * `init_character_data` provably went missing. Closing is the cheapest
     * thing that gets a fresh connection: the client reopens a socket it did
     * not close (observed live — two new sockets constructed within a couple of
     * seconds, frames continuing, the game unaffected), and unlike a reload it
     * discards nothing the tab holds.
     *
     * **Nothing is sent.** `close()` with no code and no reason is a protocol
     * close, not a message; this script never sends game traffic of its own,
     * and this must not become the exception.
     *
     * Only a socket that is OPEN is touched. CONNECTING is a socket that has
     * not had its chance yet, and CLOSING/CLOSED needs nothing from us. A
     * foreign wrapper standing in for a real socket need not expose a numeric
     * `readyState`, and is taken at its word — the same duck-typing
     * {@link isGameSocket} uses.
     *
     * @returns {boolean} True when a live game socket was asked to close, false
     *   when there was nothing to close or the close itself threw. False is the
     *   caller's signal to fall back to the recovery it had before this.
     */
    /**
     * Whether a socket was closed by this script rather than by the game or the
     * server.
     * @param {Object} socket - The socket a close event came from
     * @returns {boolean} True for a socket {@link closeActiveGameSocket} closed
     */
    wasClosedByToolasha(socket) {
        return !!socket && typeof socket === 'object' && this.selfClosedSockets.has(socket);
    }

    closeActiveGameSocket() {
        const socket = this.activeGameSocket;
        if (!socket || typeof socket.close !== 'function') {
            return false;
        }
        // 1 is OPEN.
        if (typeof socket.readyState === 'number' && socket.readyState !== 1) {
            return false;
        }

        try {
            // Marked before close(): the close event may be dispatched before
            // control comes back here in some hosts
            this.selfClosedSockets.add(socket);
            socket.close();
            return true;
        } catch (error) {
            this.selfClosedSockets.delete(socket);
            console.error('[WebSocket] Could not close the game socket for recovery:', error);
            return false;
        }
    }

    /**
     * A stable identity for one socket, used to scope the dedup maps below.
     *
     * Weakly held, so nothing here keeps a closed socket alive. Messages that
     * reach `processMessage` without a socket (tests, and any future caller
     * that has only the payload) share one `no-socket` scope, which is exactly
     * the pre-socket behaviour.
     *
     * @param {WebSocket|Object|null} socket - Originating socket when known
     * @returns {string} Dedup scope key
     */
    getSocketDedupKey(socket) {
        if (!socket || (typeof socket !== 'object' && typeof socket !== 'function')) return 'no-socket';

        let id = this.socketDedupIds.get(socket);
        if (!id) {
            id = this.nextSocketDedupId++;
            this.socketDedupIds.set(socket, id);
        }
        return `socket-${id}`;
    }

    isMessageEventProcessed(event) {
        if (!event || typeof event !== 'object') {
            return false;
        }

        return this.processedMessageEvents.has(event);
    }

    markMessageEventProcessed(event) {
        if (!event || typeof event !== 'object') {
            return;
        }

        this.processedMessageEvents.add(event);
    }

    /**
     * Process intercepted message
     * @param {string} message - JSON string from WebSocket
     * @param {WebSocket|Object|null} socket - The socket that delivered it, when known
     */
    processMessage(message, socket = null) {
        // Not every frame on this socket is a JSON string: binary frames arrive
        // as Blob/ArrayBuffer, and the dedup hash below calls `substring` on
        // whatever it is given. The socket listener already screens for this;
        // the `MessageEvent.data` getter path does not, and that one runs
        // inside the game's own read.
        if (typeof message !== 'string') {
            return;
        }

        // Before any dedup or parse: the startup diagnostic needs to know that
        // frames are arriving at all, even ones we go on to drop as duplicates.
        this.messagesSeen++;

        // Parse message type first to determine deduplication strategy
        let messageType;
        try {
            // Quick parse to get type (avoid full parse for duplicates)
            const typeMatch = message.match(/"type":"([^"]+)"/);
            // Copied: it becomes part of a key `processedMessages` keeps
            messageType = typeMatch ? freshCopy(typeMatch[1]) : null;
        } catch {
            // If regex fails, skip deduplication and process normally
            messageType = null;
        }

        const skipDedup = SKIP_DEDUP_TYPES.has(messageType);

        // Both dedup maps below exist to collapse the *same physical frame* reaching
        // more than one interception path. Two different sockets are never the same
        // frame: during a character switch the old connection is still closing while
        // the new one delivers its opening state, and the two characters' first
        // messages of a type agree for far more than a hundred characters. Keyed
        // globally, the new character's message was dropped as a duplicate of the old
        // character's — real data loss, not a saved parse. The socket scope makes the
        // key say which connection it came from.
        const socketKey = this.getSocketDedupKey(socket);

        if (!skipDedup) {
            // Collapse a re-delivery of the same frame, and only that: a message byte-identical to
            // the most recent one of its type on this socket, within CONTENT_DEDUP_WINDOW_MS. An
            // echo arrives right after its frame, so "most recent" still catches it, while A, B, A
            // is three events. Monotonic clock: a wall-clock step back must not freeze the entry.
            // One entry per (socket, type), so the map is bounded by the number of types.
            const now = performance.now();
            const lastKey = `${socketKey}:${messageType}`;
            const contentKey = contentDedupKey(message);
            const last = this.processedMessages.get(lastKey);
            if (last && last.key === contentKey && now - last.ts >= 0 && now - last.ts <= CONTENT_DEDUP_WINDOW_MS) {
                return; // The same frame again, moments later: skip
            }
            this.processedMessages.set(lastKey, { key: contentKey, ts: now });
        } else if (messageType === 'action_completed' || messageType === 'loot_opened') {
            // action_completed and loot_opened bypass the content-hash dedup (Gabriel's fix,
            // commit 1007215, and the treasure ledger respectively). The WeakSet guard catches
            // the same MessageEvent object reaching both remaining interception paths, but two
            // distinct MessageEvents wrapping the same payload (e.g. another userscript
            // re-dispatching, or a game reconnect replay) would both pass the WeakSet check and
            // call processMessage twice.
            // Use a short 50ms TTL keyed on the message's length and edges (see
            // `ttlDedupKey`) to collapse these duplicates. Two genuine consecutive
            // messages of either type are far enough apart that a repeat inside 50ms
            // is a duplicate rather than a second event.
            // The age is checked here as well as when pruning: pruning runs only when a message is accepted, so
            // an entry can be minutes old. Two openings of a chest that paid the same are byte-identical (the
            // rows carry no real timestamp), and the second was dropped however long after the first it came.
            const now = Date.now();
            const dedupKey = `${socketKey}:${messageType === 'loot_opened' ? message : ttlDedupKey(message)}`;
            const age = now - this.recentActionCompleted.get(dedupKey);
            if (age >= 0 && age <= TTL_DEDUP_WINDOW_MS) {
                return; // Duplicate from second listener — skip
            }
            this.recentActionCompleted.set(dedupKey, now);
            // Prune entries older than 50ms to keep memory bounded.
            // The loop variable used to be called `key` too, shadowing the
            // message's own key inside the loop — harmless as written, and one
            // edit away from pruning against the wrong string.
            for (const [pruneKey, ts] of this.recentActionCompleted) {
                if (now - ts > TTL_DEDUP_WINDOW_MS || ts > now) {
                    this.recentActionCompleted.delete(pruneKey);
                }
            }
        }

        try {
            const data = JSON.parse(message);
            const parsedMessageType = data.type;
            this.countMessageType(parsedMessageType);

            // Save critical data to GM storage for Combat Sim export.
            //
            // Four message types out of dozens are interesting here, and the
            // game sends hundreds of the others a minute. Calling an async
            // method for each allocated a promise and a microtask apiece just
            // to fall through every branch, so the type check moved out here.
            if (COMBAT_SIM_MESSAGE_TYPES.has(parsedMessageType)) {
                this.saveCombatSimData(parsedMessageType, message);
            }

            const hold = this._holdFor(parsedMessageType, socket);
            if (hold) {
                this._keepForRelease(hold, data);
                this._dispatch(data, { socket }, { atArrival: true });
                return;
            }
            this._dispatch(data, { socket });
            // After the dispatch: only now has dataManager taken (or refused) this copy
            if (parsedMessageType === 'init_client_data') this.releaseClientDataText(data);
        } catch (error) {
            console.error('[WebSocket] Failed to process message:', error);
        }
    }

    /**
     * Give one parsed message to its listeners: those of its type, then the wildcards.
     *
     * Every handler is called as `handler(data, { socket })`. The second argument is what lets a
     * stateful consumer tell the socket it is bound to from an old one that is still delivering after
     * a character switch; handlers written as `(data) => …` simply ignore it. A message delivered
     * late (see {@link holdMessages}) also carries `arrivedAt`.
     * @param {Object} data - The parsed message
     * @param {{socket: Object|null, arrivedAt?: number}} context - Delivery context
     * @param {{atArrival?: boolean}} [only] - `true` for just the at-arrival listeners, `false` for all the
     *   others, absent for everyone
     * @private
     */
    _dispatch(data, context, { atArrival } = {}) {
        const type = data.type;
        // While the pformance panel measures, each message's arrival and the
        // cost of our handlers for it go into the rolling stats — a stall
        // with no Toolasha work in it but a big game message just before it
        // points at the game's own processing (see recentEvents on stalls)
        const dispatchStartedAt = performanceMonitor.enabled ? performance.now() : 0;
        if (dispatchStartedAt && atArrival !== false) performanceMonitor.noteEvent(`ws:${type}`);

        const outerArrival = this._lateArrival;
        this._lateArrival = context.arrivedAt ?? null;
        try {
            this._callHandlers(type, type, data, context, atArrival, dispatchStartedAt);
            this._callHandlers('*', type, data, context, atArrival, dispatchStartedAt);
        } finally {
            this._lateArrival = outerArrival;
        }

        // One row per message: a held one's is written when it is delivered
        if (dispatchStartedAt && atArrival !== true) {
            performanceMonitor.record(`ws:${type}`, performance.now() - dispatchStartedAt);
        }
    }

    /**
     * Run the listeners registered under one key.
     * @param {string} key - The message type, or '*' for the wildcards
     * @param {string} type - The message type, for the log
     * @param {Object} data - The parsed message
     * @param {Object} context - Delivery context
     * @param {boolean|undefined} atArrival - Which listeners, as in {@link _dispatch}
     * @param {number} timed - Truthy while the performance monitor is measuring
     * @private
     */
    _callHandlers(key, type, data, context, atArrival, timed) {
        // Snapshot the array: a handler that off()s itself mid-dispatch would otherwise shift the
        // list under the loop and skip the next handler.
        for (const handler of [...(this.messageHandlers.get(key) || [])]) {
            if (atArrival !== undefined && this.arrivalHandlers.has(handler) !== atArrival) continue;
            const startedAt = timed ? performance.now() : 0;
            try {
                const result = handler(data, context);
                if (startedAt) this.recordHandlerTime(key, handler, startedAt);
                if (result instanceof Promise) {
                    result.catch((error) => {
                        console.error(`[WebSocket] Async handler error for ${type}:`, error);
                    });
                }
            } catch (error) {
                if (startedAt) this.recordHandlerTime(key, handler, startedAt);
                console.error(`[WebSocket] Handler error for ${type}:`, error);
            }
        }
    }

    /**
     * Keep back one socket's messages until its login is installed.
     *
     * A login waits on storage (and, on a switch, on the departing character's teardown) before its state is
     * in place, while its socket is already sending. Delivered at once, those messages were read against the
     * state from before the login by every listener that asks dataManager. Held here, they reach all
     * listeners afterwards, in the order they came. Only our own listeners wait; the game reads its frame as
     * always. Logins themselves and the static game data are never held, and other sockets are untouched.
     *
     * One hold at a time: a new one drops what the last still kept, so a caller that wants those messages
     * delivered releases the last one first. The caller must end its hold with `release()` or `drop()`; both do nothing on a hold that
     * has ended or been replaced.
     * @param {Object} socket - The arriving login's socket
     * @returns {{release: () => void, drop: () => void}} `release` delivers what was kept, `drop` discards it
     */
    holdMessages(socket) {
        const hold = { socket, messages: [], overflowed: false };
        this._hold = hold;
        return {
            release: () => this._releaseHold(hold),
            drop: () => {
                if (this._hold === hold) this._hold = null;
            },
        };
    }

    /**
     * The hold a message falls under, or null when it is to be delivered now.
     * @param {string} type - Message type
     * @param {Object|null} socket - The socket that delivered it
     * @returns {Object|null}
     * @private
     */
    _holdFor(type, socket) {
        if (!this._hold || !socket || this._hold.socket !== socket) return null;
        return NEVER_HELD_TYPES.has(type) ? null : this._hold;
    }

    /**
     * Add a message to a hold, dropping the oldest past {@link MAX_HELD_MESSAGES}.
     * @param {Object} hold - From {@link _holdFor}
     * @param {Object} data - The parsed message
     * @private
     */
    _keepForRelease(hold, data) {
        hold.messages.push({ data, arrivedAt: Date.now() });
        if (hold.messages.length <= MAX_HELD_MESSAGES) return;
        hold.messages.shift();
        if (hold.overflowed) return;
        hold.overflowed = true;
        console.error('[WebSocket] A login has not finished loading; its oldest waiting messages are being dropped');
    }

    /**
     * Deliver what a hold kept. The hold stays in place until its list is empty, so a message that a listener
     * causes to arrive meanwhile joins the end instead of overtaking the ones still waiting; a login that
     * starts meanwhile replaces the hold, and what is left of this one is dropped with it.
     * @param {Object} hold - The hold to end
     * @private
     */
    _releaseHold(hold) {
        while (this._hold === hold && hold.messages.length > 0) {
            const { data, arrivedAt } = hold.messages.shift();
            try {
                this._dispatch(data, { socket: hold.socket, arrivedAt }, { atArrival: false });
            } catch (error) {
                console.error('[WebSocket] Failed to deliver a held message:', error);
            }
        }
        if (this._hold === hold) this._hold = null;
    }

    /**
     * When the message being handled arrived: now, unless it was held and is being delivered late. Only for
     * the synchronous part of a handler; one that has the delivery context can read `context.arrivedAt`.
     * @returns {number} Epoch milliseconds
     */
    messageTime() {
        return this._lateArrival ?? Date.now();
    }

    /**
     * Count one dispatched message of a type.
     * @param {*} type - The parsed `type` field
     */
    countMessageType(type) {
        if (typeof type !== 'string') return;
        const seen = this.typeCounts.get(type);
        if (seen !== undefined) this.typeCounts.set(type, seen + 1);
        else if (this.typeCounts.size < MAX_COUNTED_TYPES) this.typeCounts.set(type, 1);
    }

    /**
     * Messages dispatched this session, per type.
     * @returns {Array<{type: string, count: number}>} Most frequent first
     */
    getTypeCounts() {
        return [...this.typeCounts].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count);
    }

    /**
     * One handler's share of a message's dispatch, as `ws:<type>:<label>` beside the per-type `ws:<type>` row.
     * Only called while the monitor is measuring.
     * @param {string} messageType - Message type ('*' for the wildcard handlers)
     * @param {Function} handler - The handler that ran
     * @param {number} startedAt - performance.now() before it ran
     * @private
     */
    recordHandlerTime(messageType, handler, startedAt) {
        const label = this.handlerLabels.get(handler) || handler.name || 'anonymous';
        performanceMonitor.recordDetail?.(`ws:${messageType}:${label}`, performance.now() - startedAt);
    }

    /**
     * Save combat sim data for export (cross-domain via GM storage + IndexedDB).
     * Character/client/battle data is saved to GM storage so the Shykai sim page can read it.
     * Profile shares are saved to IndexedDB for cross-session persistence.
     *
     * Every GM-bridged payload written here is also stamped with an ownership marker —
     * `{characterId, characterName, writtenAt}` — written to a namespaced *sibling* key
     * (`${key}_meta`) rather than wrapped around the payload itself. That keeps the raw
     * payload key byte-for-byte identical to what it always was, which matters because the
     * external Shykai combat sim page reads these exact GM keys directly (see the
     * cross-domain fallback comments on the keys below) — wrapping the payload would break
     * it. See combat-sim-integration.js / combat-sim-export.js for the read-side guard that
     * checks this stamp before trusting a GM-bridged value.
     * @param {string} messageType - Message type
     * @param {string} message - Raw message JSON string
     */
    async saveCombatSimData(messageType, message) {
        const hasGM = typeof GM_setValue !== 'undefined';
        try {
            // Save character/client/battle data to GM storage for cross-domain Shykai access
            if (hasGM && messageType === 'init_character_data') {
                // The writer's own character id/name must be read from THIS message, not from
                // dataManager: saveCombatSimData runs before dataManager's own init_character_data
                // handler (see processMessage), so dataManager.getCurrentCharacterId() would still
                // report the *previous* character during a character switch.
                let bridgeOwner = null;
                try {
                    const parsedCharacter = JSON.parse(message);
                    if (parsedCharacter.character?.id) {
                        this.bridgeCharacterId = parsedCharacter.character.id;
                        this.bridgeCharacterName = parsedCharacter.character.name || null;
                        bridgeOwner = {
                            characterId: this.bridgeCharacterId,
                            characterName: this.bridgeCharacterName,
                        };
                    }
                } catch {
                    /* ignore — meta write below falls back to the last known bridge character */
                }
                // Changing character: this tab will not be asked for the old one's battle again
                const held = this.latestBattleBridge?.owner?.characterId;
                if (bridgeOwner && held != null && String(held) !== String(bridgeOwner.characterId)) {
                    if (this.canAnswerBattleRequests()) this.writeNewestBattle();
                }
                setTimeout(() => {
                    try {
                        gmSetValue('toolasha_init_character_data', message);
                        this.writeBridgeMeta('toolasha_init_character_data_meta', bridgeOwner);
                    } catch {
                        /* ignore */
                    }
                }, 0);
            } else if (hasGM && messageType === 'init_client_data') {
                // Held in memory only. Tampermonkey keeps all of a script's GM values as one record that
                // every GM_setValue rewrites whole, and this payload is several MB of it; it is bridged
                // to the GM store when a simulator is opened (see bridgeClientData). The text is several
                // MB too, so it is dropped as soon as dataManager holds the parsed copy (see
                // releaseClientDataText).
                this.pendingClientData = { message, fingerprint: null };
            } else if (hasGM && messageType === 'new_battle') {
                // Held, not written per fight — see BATTLE_BRIDGE_MIN_INTERVAL_MS. The owner is
                // captured now: a later write can land after a character switch.
                this.queueBattleBridgeWrite(message, {
                    characterId: this.bridgeCharacterId,
                    characterName: this.bridgeCharacterName,
                });
            }

            // Save profile shares (when opening party member profiles)
            if (messageType === 'profile_shared') {
                const parsed = JSON.parse(message);

                // A profile_shared without a profile is a malformed or partial
                // message, not a profile. This used to read straight through
                // `parsed.profile` and throw, which the outer catch turned into
                // a console error for every such message.
                const profile = parsed?.profile;
                if (!profile) {
                    console.warn('[Toolasha] profile_shared carried no profile; ignoring');
                    return;
                }

                // Extract character info - try multiple sources for ID
                parsed.characterID =
                    profile.sharableCharacter?.id || profile.characterSkills?.[0]?.characterID || profile.character?.id;
                parsed.characterName = profile.sharableCharacter?.name || 'Unknown';
                parsed.timestamp = Date.now();

                // Validate we got a character ID
                if (!parsed.characterID) {
                    // Field names only: the error log is pasted into reports, and this is another player's profile
                    console.error(
                        '[Toolasha] profile_shared named no character; fields:',
                        Object.keys(profile).join(', ')
                    );
                    return;
                }

                // Store in memory for Steam users (works without GM storage)
                setCurrentProfile(parsed);

                // What this profile shows about the player's build, for
                // class-inference.js to fall back on when nothing live has
                // been seen from them — see profile-manager.js. Skipped for
                // the 'Unknown' placeholder name: a profile whose own
                // character link could not be read is not worth caching
                // under a name real players could someday share.
                if (parsed.characterName && parsed.characterName !== 'Unknown') {
                    noteSharedClassEvidence(parsed.characterName, evidenceFromSharedProfile(parsed));
                }

                // The read-modify-write below spans two awaits. Two profiles shared in the
                // same burst would both read the pre-existing list and the later write would
                // win, dropping the first profile from IndexedDB and the GM copy alike.
                // Serialise the whole body behind a per-hook chain so each share sees the
                // list the previous one left. (Same pattern as data-manager's _switchChain.)
                this._profileChain = (this._profileChain || Promise.resolve())
                    .then(() => this.persistSharedProfile(parsed, hasGM))
                    .catch((error) => {
                        console.error('[WebSocket] Failed to save shared profile:', error);
                    });
                await this._profileChain;
            }
        } catch (error) {
            console.error('[WebSocket] Failed to save Combat Sim data:', error);
        }
    }

    /**
     * Replace the bridged login snapshot with the character as this tab knows it now.
     *
     * The login-time `toolasha_init_character_data` is all an external simulator page can
     * read, and it goes stale as soon as the player gains an item, levels an ability or swaps
     * a tea. Rather than rewrite it on every inventory tick (a full-inventory serialize on
     * every action, for every player, whether or not they ever open a simulator), the game
     * tab refreshes it once, at the moment it opens a simulator. Synchronous so the snapshot
     * is in place before the new tab loads.
     * @param {Object} characterData - init_character_data-shaped object with current fields
     * @param {{characterId: string|number, characterName?: string|null}} owner - Character the snapshot belongs to
     * @returns {boolean} True if the snapshot was written
     */
    saveCombatSimSnapshot(characterData, owner) {
        if (typeof GM_setValue === 'undefined') return false;
        this.bridgeClientData();
        // The simulator reads the battle key too; hand it this tab's newest fight for the character
        // being opened, even if it was already written, since another game tab may have replaced
        // the shared key since. A battle left from a character this tab has switched away from is not.
        this.flushBattleBridge({ forceFor: owner?.characterId ?? null });
        return this.writeCombatSimCharacterSnapshot(characterData, owner);
    }

    /**
     * Write only the bridged character snapshot and its owner stamp: the light half of
     * {@link saveCombatSimSnapshot}, for refreshes that must not touch the client-data or battle bridges.
     * @param {Object} characterData - init_character_data-shaped object with current fields
     * @param {{characterId: string|number, characterName?: string|null}} owner - Character the snapshot belongs to
     * @returns {boolean} True if the snapshot was written
     */
    writeCombatSimCharacterSnapshot(characterData, owner) {
        if (typeof GM_setValue === 'undefined') return false;
        if (!characterData || owner?.characterId == null) return false;
        try {
            gmSetValue('toolasha_init_character_data', JSON.stringify(characterData));
            this.writeBridgeMeta('toolasha_init_character_data_meta', owner);
            return true;
        } catch (error) {
            console.error('[WebSocket] Simulator snapshot write failed:', error);
            return false;
        }
    }

    /**
     * The game data dataManager holds now. Late-bound: data-manager imports this module, so it cannot
     * be imported here.
     * @returns {Object|null} The held client data, or null when it cannot be reached or is empty
     * @private
     */
    liveClientData() {
        try {
            const data =
                typeof window !== 'undefined' ? window.Toolasha?.Core?.dataManager?.getInitClientData?.() : null;
            return data && typeof data === 'object' && Object.keys(data).length > 0 ? data : null;
        } catch (error) {
            console.error('[WebSocket] Reading the held client data failed:', error);
            return null;
        }
    }

    /**
     * Drop the kept `init_client_data` text once dataManager holds that copy; the bridge rebuilds it
     * from the parsed data when a simulator is opened. When dataManager does not hold it (unreachable,
     * or it refused the message) the text stays, with the version dataManager held instead.
     * @param {Object} data - The parsed `init_client_data` message, after its listeners ran
     * @private
     */
    releaseClientDataText(data) {
        const pending = this.pendingClientData;
        if (!pending) return;
        const live = this.liveClientData();
        if (live && (live === data || (data.versionTimestamp && live.versionTimestamp === data.versionTimestamp))) {
            this.pendingClientData = null;
        } else {
            pending.heldVersion = live?.versionTimestamp ?? null;
        }
    }

    /**
     * Where the client data to bridge comes from, read at each simulator opening: dataManager's copy
     * changes without a message too (a stored copy another tab wrote).
     * In order: kept message text dataManager has not moved past, dataManager's copy, the game's stored copy.
     * @returns {Object|null} As {@link WebSocketHook#cachedClientDataForBridge}
     * @private
     */
    clientDataForBridge() {
        const live = this.liveClientData();
        const pending = this.pendingClientData;
        if (pending) {
            if (!live || (live.versionTimestamp ?? null) === pending.heldVersion) return pending;
            this.pendingClientData = null;
        }
        if (live) return { message: JSON.stringify(live), fingerprint: null };
        return this.cachedClientDataForBridge();
    }

    /**
     * Copy the game's static client data to the GM bridge for the external simulator pages, but only
     * when the stored copy is not already this one. The simulator reads it from GM storage; the game
     * tab never does (it uses dataManager), so nothing else needs it there.
     * Fingerprint (length + FNV-1a over the text written) is kept in a small separate GM key, so an
     * unchanged copy costs no multi-MB write.
     * @returns {boolean} True if the client data was written
     */
    bridgeClientData() {
        if (typeof GM_setValue === 'undefined') return false;
        try {
            const pending = this.clientDataForBridge();
            if (!pending) return false;
            if (pending.fingerprint === null) {
                let hash = 2166136261;
                const text = pending.message;
                for (let i = 0; i < text.length; i++) {
                    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
                }
                pending.fingerprint = `${text.length}:${hash >>> 0}`;
            }
            // The small fingerprint can survive or sync without its multi-MB companion (see
            // settings-mirror.js), so the shortcut also needs the stored payload to be this one.
            // Only runs at sim open; a string compare is cheap next to the write it saves.
            if (
                typeof GM_getValue !== 'undefined' &&
                gmGetValue(CLIENT_DATA_FINGERPRINT_KEY, null) === pending.fingerprint &&
                (pending.message === null
                    ? !!gmGetValue('toolasha_init_client_data', null)
                    : gmGetValue('toolasha_init_client_data', null) === pending.message)
            ) {
                return false;
            }
            const message = pending.message ?? JSON.stringify(pending.load());
            gmSetValue('toolasha_init_client_data', message);
            // A failed meta stamp leaves the fingerprint unwritten so the next sim open retries
            if (!this.writeBridgeMeta('toolasha_init_client_data_meta')) return false;
            gmSetValue(CLIENT_DATA_FINGERPRINT_KEY, pending.fingerprint);
            return true;
        } catch (error) {
            console.error('[WebSocket] Client data bridge write failed:', error);
            return false;
        }
    }

    /**
     * The game's own cached init client data, for a load where dataManager holds none and no message
     * text is kept: the game replays its cached copy from localStorage unless its data version changed,
     * so nothing was pending and the simulator pages saw missing or stale data. Keyed by the data's
     * version timestamp, so an unchanged copy is recognized without serializing it; only a copy with
     * no version is hashed (which costs a serialize, once per sim open).
     * @returns {{message: null, fingerprint: string, load: function(): Object}|{message: string, fingerprint: null}|null}
     */
    cachedClientDataForBridge() {
        try {
            if (typeof localStorageUtil === 'undefined' || typeof localStorageUtil.getInitClientData !== 'function') {
                return null;
            }
            const data = localStorageUtil.getInitClientData();
            if (!data || Object.keys(data).length === 0) return null;
            const version = data.versionTimestamp;
            if (version === undefined || version === null || version === '') {
                return { message: JSON.stringify(data), fingerprint: null };
            }
            return { message: null, fingerprint: `v:${String(version)}`, load: () => data };
        } catch (error) {
            console.error('[WebSocket] Reading the cached client data failed:', error);
            return null;
        }
    }

    /**
     * Write one battle payload and its owner stamp to a GM slot. The readers trust the payload
     * only with a matching stamp, so the pair succeeds or is retried together.
     * @param {string} key - Payload key; the stamp goes to `${key}_meta`
     * @param {{message: string, owner: Object|null}} pending - Battle and its owner
     * @returns {boolean} True if both writes landed
     */
    writeBattleSlot(key, pending) {
        gmSetValue(key, pending.message);
        // When this tab received the battle, not when it was written: a simulator opening rewrites the newest
        // battle, and its write time would make an old fight look new beside a teammate's shared profile
        const extra = Number.isFinite(pending.receivedAt) ? { battleReceivedAt: pending.receivedAt } : null;
        return this.writeBridgeMeta(`${key}_meta`, pending.owner, extra);
    }

    /**
     * Note that a character has a per-character battle slot, deleting the slots of the earliest-listed
     * characters beyond {@link MAX_BATTLE_BRIDGE_CHARACTERS} so the keys do not accumulate. The index is shared
     * by every tab; a lost update at worst leaves one orphaned slot until that character fights again.
     * @param {string|number} characterId - Character just written
     * @returns {void}
     */
    recordBattleBridgeCharacter(characterId) {
        try {
            let index = [];
            if (typeof GM_getValue !== 'undefined') {
                const stored = JSON.parse(gmGetValue(BATTLE_BRIDGE_INDEX_KEY, null) || 'null');
                if (Array.isArray(stored)) index = stored.map(String);
            }
            const id = String(characterId);
            // Every GM write rewrites the script's whole value record, so a character already listed
            // costs nothing; order is first-listed, which is what pruning drops from
            if (index.includes(id)) return;
            const next = [id, ...index];
            for (const evicted of next.slice(MAX_BATTLE_BRIDGE_CHARACTERS)) {
                const key = battleBridgeKeyFor(evicted);
                if (typeof GM_deleteValue !== 'undefined') {
                    gmDeleteValue(key);
                    gmDeleteValue(`${key}_meta`);
                } else {
                    gmSetValue(key, '');
                    gmSetValue(`${key}_meta`, '');
                }
            }
            gmSetValue(BATTLE_BRIDGE_INDEX_KEY, JSON.stringify(next.slice(0, MAX_BATTLE_BRIDGE_CHARACTERS)));
        } catch (error) {
            console.error('[WebSocket] Battle bridge index update failed:', error);
        }
    }

    /**
     * Hold the newest `new_battle` for the GM bridge. Nothing is written here where a simulator page can
     * ask for it; otherwise it is written now if the last write is at least
     * {@link BATTLE_BRIDGE_MIN_INTERVAL_MS} old, and else when that much time has passed.
     * @param {string} message - Raw new_battle message JSON
     * @param {{characterId: string|number|null, characterName: string|null}} owner - Character it belongs to
     * @returns {void}
     */
    queueBattleBridgeWrite(message, owner) {
        // Set once, here, as the message arrives; every later write of this battle carries it unchanged
        this.pendingBattleBridge = { message, owner, receivedAt: Date.now() };
        this.latestBattleBridge = this.pendingBattleBridge;
        if (this.canAnswerBattleRequests()) {
            this.watchBattleRequests();
            return;
        }
        if (this.battleBridgeTimer !== null) return;
        const wait = Math.max(0, this.lastBattleBridgeWriteAt + BATTLE_BRIDGE_MIN_INTERVAL_MS - Date.now());
        this.battleBridgeTimer = setTimeout(() => this.flushBattleBridge(), wait);
    }

    /**
     * Whether this tab can hear a simulator page asking for its battle.
     * @returns {boolean}
     * @private
     */
    canAnswerBattleRequests() {
        return typeof GM_addValueChangeListener === 'function';
    }

    /**
     * Listen, once, for a simulator page's import asking for the newest battle, and write it at page close
     * for an import made after this tab is gone. Registered by the first battle, so only game tabs do.
     * @returns {void}
     * @private
     */
    watchBattleRequests() {
        if (this.battleRequestsWatched) return;
        this.battleRequestsWatched = true;
        try {
            GM_addValueChangeListener(BATTLE_BRIDGE_REQUEST_KEY, (_key, _old, value, remote) => {
                if (!remote) return;
                try {
                    const asked = JSON.parse(value || 'null')?.characterId;
                    // Only the tab playing that character: its own current one, not one it switched away from
                    if (asked == null || String(asked) !== String(this.bridgeCharacterId)) return;
                    if (String(this.latestBattleBridge?.owner?.characterId) !== String(asked)) return;
                    this.writeNewestBattle({ answer: true });
                } catch (error) {
                    console.error('[WebSocket] Battle request failed:', error);
                }
            });
        } catch (error) {
            console.error('[WebSocket] Battle request listener failed:', error);
        }
        storage.onBeforeTeardown?.(() => this.writeNewestBattle());
    }

    /**
     * Write this tab's newest battle to its character's slot, unless the slot already holds it or one
     * received later (another tab of the same character, which this one must not replace).
     * @param {{answer?: boolean}} [options] - `answer`: an import is waiting, so a slot left alone has its
     *     stamp's `writtenAt` renewed, which tells the simulator page it need not wait longer
     * @returns {boolean} True if the slot or its stamp was written
     * @private
     */
    writeNewestBattle({ answer = false } = {}) {
        const newest = this.latestBattleBridge;
        const characterId = newest?.owner?.characterId;
        if (characterId == null || typeof GM_setValue === 'undefined') return false;
        const key = battleBridgeKeyFor(characterId);
        try {
            if (typeof GM_getValue !== 'undefined') {
                const stored = JSON.parse(gmGetValue(`${key}_meta`, null) || 'null');
                if (stored?.battleReceivedAt >= newest.receivedAt && gmGetValue(key, null)) {
                    if (answer) gmSetValue(`${key}_meta`, JSON.stringify({ ...stored, writtenAt: Date.now() }));
                    return answer;
                }
            }
            if (!this.writeBattleSlot(key, newest)) return false;
            this.recordBattleBridgeCharacter(characterId);
        } catch (error) {
            console.error('[WebSocket] Battle bridge write failed:', error);
            return false;
        }
        if (this.pendingBattleBridge === newest) this.pendingBattleBridge = null;
        return true;
    }

    /**
     * Write the held `new_battle`, if any, to GM storage now.
     * @param {{forceFor?: string|number|null}} [options] - A simulator is opening for this character:
     *     rewrite this tab's newest battle when none is held and write the shared slot, but only for a
     *     battle that character owns
     * @returns {boolean} True if a battle was written
     */
    flushBattleBridge({ forceFor = null } = {}) {
        if (this.battleBridgeTimer !== null) {
            clearTimeout(this.battleBridgeTimer);
            this.battleBridgeTimer = null;
        }
        const ownedBySimCharacter = (battle) =>
            forceFor != null &&
            battle?.owner?.characterId != null &&
            String(battle.owner.characterId) === String(forceFor);
        const pending =
            this.pendingBattleBridge || (ownedBySimCharacter(this.latestBattleBridge) ? this.latestBattleBridge : null);
        if (!pending || typeof GM_setValue === 'undefined') return false;
        let written = false;
        try {
            const characterId = pending.owner?.characterId;
            // Another tab's battle must not replace the one a simulator was opened for, so each
            // character has its own slot. The legacy shared slot (read raw by an external simulator
            // page) is written only when a simulator is being opened, or when the owner is unknown.
            if (characterId != null) {
                written = this.writeBattleSlot(battleBridgeKeyFor(characterId), pending);
                if (written) this.recordBattleBridgeCharacter(characterId);
            }
            if (characterId == null || (written && ownedBySimCharacter(pending))) {
                written = this.writeBattleSlot(BATTLE_BRIDGE_KEY, pending);
            }
        } catch (error) {
            console.error('[WebSocket] Battle bridge write failed:', error);
        }
        if (!written) {
            // Keep the battle (unless a newer one replaced it) and retry after the interval; a forced
            // write of the already-written latest battle is held as pending so the retry still has it
            if (!this.pendingBattleBridge) this.pendingBattleBridge = pending;
            // Where an import can ask, it is the retry: a timer would rewrite the store on its own
            if (!this.canAnswerBattleRequests()) {
                this.battleBridgeTimer = setTimeout(() => this.flushBattleBridge(), BATTLE_BRIDGE_MIN_INTERVAL_MS);
            }
            return false;
        }
        if (this.pendingBattleBridge === pending) this.pendingBattleBridge = null;
        this.lastBattleBridgeWriteAt = Date.now();
        return true;
    }

    /**
     * Merge one shared profile into the stored profile list and persist it.
     *
     * Runs serialised behind `_profileChain` — see the call site. Everything here is
     * read-modify-write across awaits, so overlapping runs lose profiles.
     * @param {Object} parsed - The parsed profile_shared payload, already stamped
     * @param {boolean} hasGM - Whether GM_setValue is available for the cross-domain copy
     * @returns {Promise<void>}
     * @private
     */
    async persistSharedProfile(parsed, hasGM) {
        // Read and written in one transaction on every share, never from a copy held on
        // the hook: two game tabs are a supported setup, and each must join its profile to
        // whatever the other shared in the meantime.
        const joined = (current) => {
            const raw = storage.parseJSON(current ?? null, 'profile_list', null);
            // A corrupted or hand-edited record can be an object or a string; treating a
            // non-array as an empty list beats throwing away the write on `.filter`.
            const stored = Array.isArray(raw) ? raw : [];
            // Newest first, one entry per character, and only the last 20
            return [parsed, ...stored.filter((p) => p?.characterID !== parsed.characterID)].slice(
                0,
                MAX_STORED_PROFILES
            );
        };
        const outcome = await storage.update('profile_list', joined, 'combatExport');
        let profileList = outcome?.value;
        if (!outcome) {
            // Refused (a sync pull replaced the list and the page has not reloaded) or unreadable. The copy an
            // external page reads still takes this profile when the list can be read; a list that cannot is
            // not an empty one, and this profile alone would drop every other from that copy too.
            const read = await storage.tryGet('profile_list', 'combatExport');
            console.warn('[WebSocket] A shared profile was not saved: the saved profiles could not be updated');
            if (!read) return;
            profileList = joined(read.value);
        }
        if (hasGM) {
            try {
                gmSetValue('toolasha_profile_list', JSON.stringify(profileList));
                this.writeBridgeMeta('toolasha_profile_list_meta');
            } catch {
                /* ignore */
            }
        }
    }

    /**
     * Stamp a GM-bridged combat sim key with who wrote it and when, under a namespaced sibling
     * meta key (e.g. 'toolasha_init_character_data_meta'). Kept separate from the payload key so
     * the external Shykai sim page, which reads the raw payload key directly, is unaffected.
     * Uses the character last seen via init_character_data on this tab (`this.bridgeCharacterId` /
     * `this.bridgeCharacterName`) since that is the only writer identity reliably available
     * synchronously at write time.
     * @param {string} metaKey - Namespaced meta key to write, e.g. 'toolasha_init_character_data_meta'
     * @param {{characterId?: string|number|null, characterName?: string|null}|null} [owner]
     * @param {Object|null} [extra] - Further fields for this stamp (a battle's `battleReceivedAt`)
     * @returns {boolean} True if the meta key was written
     */
    writeBridgeMeta(metaKey, owner = null, extra = null) {
        if (typeof GM_setValue === 'undefined') return false;
        try {
            gmSetValue(
                metaKey,
                JSON.stringify({
                    characterId: owner?.characterId || this.bridgeCharacterId || null,
                    characterName: owner?.characterName || this.bridgeCharacterName || null,
                    writtenAt: Date.now(),
                    ...(extra || {}),
                })
            );
            return true;
        } catch (error) {
            console.error(`[WebSocket] Bridge meta write failed (${metaKey}):`, error);
            return false;
        }
    }

    /**
     * Capture init_client_data from localStorage (fallback method)
     * Called periodically since it may not come through WebSocket
     * Uses official game API to avoid manual decompression
     */
    async captureClientDataFromLocalStorage() {
        try {
            // Use official game API instead of manual localStorage access
            if (typeof localStorageUtil === 'undefined' || typeof localStorageUtil.getInitClientData !== 'function') {
                // API not ready yet, retry
                this.scheduleClientDataRetry();
                return;
            }

            // API returns parsed object and handles decompression automatically
            const clientDataObj = localStorageUtil.getInitClientData();
            if (!clientDataObj || Object.keys(clientDataObj).length === 0) {
                // Data not available yet, retry
                this.scheduleClientDataRetry();
                return;
            }

            // Verify it's init_client_data
            if (clientDataObj?.type === 'init_client_data') {
                this.clientDataRetryCount = 0;
                this.clearClientDataRetry();
            }
        } catch (error) {
            console.error('[WebSocket] Failed to capture client data from localStorage:', error);
            // Retry on error
            this.scheduleClientDataRetry();
        }
    }

    /**
     * Schedule a retry for client data capture
     */
    scheduleClientDataRetry() {
        this.clearClientDataRetry();

        // Capped: if the game's localStorage util has not produced client data
        // after a couple of minutes it is not going to, and the uncapped
        // version re-armed a 2 s timer for the rest of the session — on a page
        // that is not the game, forever.
        this.clientDataRetryCount = (this.clientDataRetryCount || 0) + 1;
        if (this.clientDataRetryCount > MAX_CLIENT_DATA_RETRIES) {
            console.warn('[WebSocket] Giving up on capturing init_client_data from localStorage');
            return;
        }

        this.clientDataRetryTimeout = setTimeout(() => this.captureClientDataFromLocalStorage(), 2000);
    }

    /**
     * Clear any pending client data retry
     */
    clearClientDataRetry() {
        if (this.clientDataRetryTimeout) {
            clearTimeout(this.clientDataRetryTimeout);
            this.clientDataRetryTimeout = null;
        }
    }

    /**
     * Cleanup any pending retry timeouts
     */
    cleanup() {
        this.clearClientDataRetry();
        if (this.battleBridgeTimer !== null) {
            clearTimeout(this.battleBridgeTimer);
            this.battleBridgeTimer = null;
        }
        this.pendingBattleBridge = null;
        this.latestBattleBridge = null;
        this._hold = null;
        this.processedMessages.clear();
    }

    /**
     * Register a handler for a specific message type
     * @param {string} messageType - Message type to handle (e.g., "init_character_data")
     * @param {Function} handler - Function to call when message received
     * @param {{atArrival?: boolean}} [options] - `atArrival` for a listener that must run the moment the message
     *   arrives, even while a login's messages are held back (see {@link holdMessages}): one paired with what
     *   the game draws from the same frame, or that measures the arrival itself. It may then see the state from
     *   before the login, so it must not read character state it cannot check
     */
    on(messageType, handler, { atArrival = false } = {}) {
        if (atArrival) this.arrivalHandlers.add(handler);
        if (!this.messageHandlers.has(messageType)) {
            this.messageHandlers.set(messageType, []);
        }
        const handlers = this.messageHandlers.get(messageType);
        if (!handlers.includes(handler)) {
            handlers.push(handler);
            // Named once, here, after the feature that registered it (this method's own frame skipped); a
            // handler registered for several types keeps the first site. Never a stack walk per message.
            if (!this.handlerLabels.has(handler)) {
                const site = performanceMonitor.registrationSite?.(['on']);
                if (site && site !== 'unknown') this.handlerLabels.set(handler, site);
            }
        }
    }

    /**
     * Register a handler for WebSocket lifecycle events
     * @param {string} eventType - Event type (open, close, error)
     * @param {Function} handler - Handler function
     */
    onSocketEvent(eventType, handler) {
        if (!this.socketEventHandlers.has(eventType)) {
            this.socketEventHandlers.set(eventType, []);
        }
        this.socketEventHandlers.get(eventType).push(handler);
    }

    /**
     * Unregister a handler
     * @param {string} messageType - Message type
     * @param {Function} handler - Handler function to remove
     */
    off(messageType, handler) {
        const handlers = this.messageHandlers.get(messageType);
        if (handlers) {
            const index = handlers.indexOf(handler);
            if (index > -1) {
                handlers.splice(index, 1);
            }
        }
    }

    /**
     * Unregister a WebSocket lifecycle handler
     * @param {string} eventType - Event type
     * @param {Function} handler - Handler function
     */
    offSocketEvent(eventType, handler) {
        const handlers = this.socketEventHandlers.get(eventType);
        if (handlers) {
            const index = handlers.indexOf(handler);
            if (index > -1) {
                handlers.splice(index, 1);
            }
        }
    }

    emitSocketEvent(eventType, event, socket) {
        const handlers = [...(this.socketEventHandlers.get(eventType) || [])];
        for (const handler of handlers) {
            try {
                handler(event, socket);
            } catch (error) {
                console.error(`[WebSocket] ${eventType} handler error:`, error);
            }
        }
    }
}

const webSocketHook = new WebSocketHook();

export default webSocketHook;
