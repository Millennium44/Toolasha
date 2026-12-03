/**
 * View Loadout
 *
 * The game's "View Loadout" (party member menu, guild trial roster), in one place.
 *
 * ## What the game does
 *
 * The game core — the fiber object that also carries `handleViewProfile` — has
 * `handleViewLoadout(characterId, context, kind = '')`. It sends
 * `{type: 'view_loadout', viewLoadoutData: {characterId, context, kind}}`, the
 * server answers `{type: 'loadout_shared', loadout}` and the game opens a
 * "<Name>'s Loadout" modal. The reply does not echo the character id or the
 * context: the item and ability rows carry `characterID`, and
 * `sharableCharacter.name` names the player, so a reply is matched to the request
 * in flight by those.
 *
 * `loadout` carries `sharableCharacter`, `hasLoadout`, `wearableItemMap` (keyed
 * `/item_locations/<slot>`), `equippedAbilities`, `combatConsumables`,
 * `abilityCombatTriggersMap` and `consumableCombatTriggersMap` — no skill levels,
 * house rooms or buffs; those still come from a shared profile.
 *
 * ## Rules this module keeps
 *
 * - One user click, at most one request: {@link fetchLoadout} asks for exactly one
 *   player, from a click handler, through the game's own `handleViewLoadout` — never
 *   a raw socket send. The game enforces this too: its `messageSend` flags a message
 *   `isAuto` when an untrusted click (ours, closing the modal) landed in the last
 *   100 ms and no trusted one did, and the server does not answer an `isAuto`
 *   `view_loadout`. Measured on the test server; not something to work around.
 * - Feature-detected: a game build without `handleViewLoadout` (the live server,
 *   until it gets the update) answers `false` from {@link isViewLoadoutAvailable},
 *   {@link fetchLoadout} requests nothing, and the passive capture never fires
 *   because no `loadout_shared` ever arrives.
 * - Every `loadout_shared` is remembered, whoever asked for it — the user's own
 *   clicks in game included.
 *
 * ## What survives a reload
 *
 * Captures live in memory, kept per current character: a character switch hides
 * the previous character's captures, and the next capture drops them from memory.
 *
 * Party captures are also saved, because fetching them back costs one real click
 * per member, and the fallback, a member's cached profile, shows whatever they wore
 * when it was last opened (often skilling gear from hours before), which the sim
 * then fights in. What is saved, under the device-local settings key
 * {@link PARTY_LOADOUTS_STORAGE_KEY} (never synced, exported or backed up):
 * - only `context: 'party'` captures with a loadout, whose own rows name the member
 *   they are filed under, made while a known character was logged in. A guild
 *   trial or unknown-context capture stays in memory only;
 * - per logged-in character, the newest {@link MAX_PERSISTED_PER_OWNER}, for the
 *   {@link MAX_PERSISTED_OWNERS} most recently active characters, so two tabs on
 *   two characters do not empty each other's;
 * - for {@link PERSISTED_MAX_AGE_MS} (a day, the age a cached profile is called
 *   stale at). Older entries are dropped on every write and never restored, and a
 *   restored one stops being answered once it passes that age. The sim labels
 *   every loadout with its age, so a restored one reads as old as it is.
 *
 * {@link restorePartyLoadouts} reads them back once storage is open, into a set
 * kept beside the live store. The readers ({@link getLoadouts}, {@link getLoadout})
 * answer the newer of the two per player and request, so a reply captured while the
 * restore was still reading wins over its older saved copy, and an entry saved
 * under another logged-in character only ever shows for that character. A party
 * reply with no loadout removes the member's saved one, and leaves a removal marker
 * (`removed: {<owner>: {<member>: <ms>}}`, kept as long as an entry) so another tab's
 * older copy of it is not written back or restored. A failed read or write leaves the
 * in-memory store working exactly as it did before anything was saved.
 *
 * Shared across bundles as `Toolasha.Utils.viewLoadout` (see rollup.config.js), so
 * the capture the entrypoint starts is the store every feature reads.
 */

import dataManager from '../core/data-manager.js';
import storage from '../core/storage.js';
import webSocketHook from '../core/websocket.js';
import { getGameCore } from './profile-command.js';

/** The game's context enum for `handleViewLoadout` */
export const VIEW_LOADOUT_CONTEXT = Object.freeze({ Party: 'party', GuildTrial: 'guild_trial' });

/** How long {@link fetchLoadout} waits for the reply */
export const FETCH_TIMEOUT_MS = 5000;

/** How long {@link fetchLoadout} waits for the game's modal to appear so it can close it */
export const MODAL_WAIT_MS = 1500;

/** Poll step while waiting for the modal */
const MODAL_POLL_MS = 50;

/** A user's "View Loadout" click lends its context to a reply arriving within this window */
const USER_CLICK_WINDOW_MS = 5000;

/** Captures kept; the oldest go first. A guild roster is ~50, several times over. */
const MAX_ENTRIES = 300;

/** The settings-store key party captures are saved under; `toolasha_local_` keeps it on this device */
export const PARTY_LOADOUTS_STORAGE_KEY = 'toolasha_local_partyLoadouts';

/** A saved party capture older than this is dropped and never restored (a day, as `PROFILE_STALE_MS`) */
export const PERSISTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Saved captures per logged-in character, newest kept. A party is five; this leaves room for a rotating group. */
export const MAX_PERSISTED_PER_OWNER = 15;

/** Logged-in characters whose saved captures are kept, most recently captured first. A loadout is ~10 KB. */
export const MAX_PERSISTED_OWNERS = 4;

/** Removal markers kept per logged-in character, newest kept; a marker is one number */
const MAX_REMOVED_PER_OWNER = 50;

/** A saved capture stamped further ahead of this clock than this is not believed: it would never expire */
const FUTURE_SLACK_MS = 60 * 1000;

/** The game's modal title: "<Name>'s Loadout" */
const LOADOUT_TITLE_RE = /^(.+?)['’]s\s+Loadout$/i;

/** How long an availability answer is reused; renders ask on every redraw and the fiber walk is not free */
const AVAILABILITY_TTL_MS = 5000;

/**
 * @typedef {Object} CapturedLoadout
 * @property {string|null} characterId - The player's character id as a string; null when neither
 *   the request nor the reply said (a `hasLoadout:false` reply to nobody's request)
 * @property {string|null} name - `sharableCharacter.name`
 * @property {string|null} context - 'party', 'guild_trial', or null when not known
 * @property {string|null} kind - The request's kind, or null when not known
 * @property {boolean} hasLoadout - The server's own flag; false means there is no loadout to use
 * @property {boolean} requested - True when {@link fetchLoadout} asked for it
 * @property {number} capturedAt - Epoch ms
 * @property {string|null} ownerCharacterId - The character that was logged in when it arrived
 * @property {Object} loadout - The raw `loadout` payload; treat as read-only
 */

/** key → CapturedLoadout; insertion order is age order */
const store = new Map();
/** `<owner>|<entry key>` → a CapturedLoadout read back from storage; see {@link restorePartyLoadouts} */
const restored = new Map();
/** Subscribers to {@link onLoadoutCaptured} */
const listeners = new Set();
/** Subscribers to {@link onPartyLoadoutsRestored} */
const restoreListeners = new Set();
/** The one restore this page runs, once started */
let restorePromise = null;
/** Saves run one at a time, each folded into what is stored when it lands (another tab may have written since) */
let writeChain = Promise.resolve();
/** Bumped by {@link _resetViewLoadout}, so a restore or save begun before it changes nothing after */
let generation = 0;

let captureStarted = false;
/** The request {@link fetchLoadout} is waiting on: `{characterId, name, context, kind, owner, resolve}` */
let inFlight = null;
/** True while a {@link fetchLoadout} is waiting on its reply or its modal */
let running = false;
/** `{at, context}` of the user's last "View Loadout" click */
let lastUserClick = null;
/** `{at, core}` of the last availability answer */
let availabilityCache = null;

/**
 * Normalize a character id for comparison.
 * @param {*} value
 * @returns {string|null}
 */
function idKey(value) {
    if (value === null || value === undefined || value === '') return null;
    return String(value);
}

/**
 * Normalize a name for comparison.
 * @param {*} value
 * @returns {string}
 */
function nameKey(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase();
}

/** @returns {string|null} The logged-in character's id */
function currentOwner() {
    return idKey(dataManager.getCurrentCharacterId?.());
}

/**
 * The character a reply belongs to, read off its own rows.
 * @param {Object} loadout - The `loadout` payload
 * @returns {string|null}
 */
export function characterIdFromLoadout(loadout) {
    if (!loadout || typeof loadout !== 'object') return null;
    for (const row of Object.values(loadout.wearableItemMap || {})) {
        const id = idKey(row?.characterID);
        if (id) return id;
    }
    for (const row of Array.isArray(loadout.equippedAbilities) ? loadout.equippedAbilities : []) {
        const id = idKey(row?.characterID);
        if (id) return id;
    }
    return idKey(loadout.sharableCharacter?.id);
}

/**
 * The game core, when it can view loadouts.
 * @returns {Object|null}
 */
function viewLoadoutCore() {
    const now = Date.now();
    if (availabilityCache && now - availabilityCache.at < AVAILABILITY_TTL_MS) {
        const cached = availabilityCache.core;
        if (!cached || typeof cached.handleViewLoadout === 'function') return cached;
    }
    let core = null;
    try {
        const found = getGameCore();
        core = typeof found?.handleViewLoadout === 'function' ? found : null;
    } catch (error) {
        console.error('[ViewLoadout] Looking up the game core failed:', error);
    }
    availabilityCache = { at: now, core };
    return core;
}

/**
 * Whether this game build has View Loadout. False on a build without it (the live
 * server before the update) and before the game has mounted.
 * @returns {boolean}
 */
export function isViewLoadoutAvailable() {
    return viewLoadoutCore() !== null;
}

/**
 * The context of a user's "View Loadout" click, from where it was clicked.
 *
 * The game's menu may render in a portal with no panel around it, which answers
 * null — a capture with an unknown context, which the sim does not use as a party
 * loadout.
 * @param {Element} element
 * @returns {string|null}
 */
function contextOfClick(element) {
    for (let node = element; node && node !== document.body; node = node.parentElement) {
        const className = typeof node.className === 'string' ? node.className : '';
        if (/Guild/.test(className)) return VIEW_LOADOUT_CONTEXT.GuildTrial;
        if (/Party/.test(className)) return VIEW_LOADOUT_CONTEXT.Party;
    }
    return null;
}

/**
 * Remember a user's own "View Loadout" click, so the reply can carry its context.
 * @param {MouseEvent} event
 */
function noteUserClick(event) {
    if (!event?.isTrusted) return;
    let node = event.target instanceof Element ? event.target : null;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
        if ((node.textContent || '').trim() === 'View Loadout') {
            // Owned by whoever clicked: an old socket can still answer after a switch
            lastUserClick = { at: Date.now(), context: contextOfClick(node), owner: currentOwner() };
            return;
        }
    }
}

/**
 * Which capture an entry is, within one logged-in character's.
 *
 * Context, kind and action type are all part of what was asked for: a player holds a
 * build per action type and per trial kind, and one reply must not replace another's
 * (a skilling loadout opened from the roster used to evict the combat one fetched a
 * moment earlier for the same player and context).
 * @param {CapturedLoadout} entry
 * @returns {string}
 */
function entryKey(entry) {
    const who = entry.characterId ? `id:${entry.characterId}` : `name:${nameKey(entry.name)}`;
    return `${entry.context ?? ''}|${entry.kind ?? ''}|${entry.loadout?.actionTypeHrid ?? ''}|${who}`;
}

/**
 * Store a capture, dropping the previous character's and the oldest past the cap.
 * @param {CapturedLoadout} entry
 */
function remember(entry) {
    for (const [key, existing] of store) {
        if (existing.ownerCharacterId !== entry.ownerCharacterId) store.delete(key);
    }
    const key = entryKey(entry);
    store.delete(key);
    store.set(key, entry);
    while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value);
}

/**
 * Whether a reply answers the request in flight. A reply whose rows name another
 * character, or whose player has another name, belongs to someone else — a late
 * reply to a timed-out request, or the user's own click.
 * @param {Object} request
 * @param {string|null} rowId
 * @param {string|null} name
 * @returns {boolean}
 */
function answers(request, rowId, name) {
    if (!request) return false;
    if (rowId) return rowId === request.characterId;
    if (request.name && name) return nameKey(request.name) === nameKey(name);
    return true;
}

/**
 * The `loadout_shared` handler.
 * @param {Object} data - The parsed message
 */
export function handleLoadoutShared(data) {
    const loadout = data?.loadout;
    if (!loadout || typeof loadout !== 'object') return;

    const name = loadout.sharableCharacter?.name || null;
    const rowId = characterIdFromLoadout(loadout);
    const now = Date.now();

    // The game does not echo which click or request a reply is for, and a click
    // does not record which player it was for. Both travel the one socket, so
    // replies come back in the order they were asked: while a manual click in
    // another context and a Toolasha request are both unanswered, the first
    // reply belongs to whichever was sent first. A reply that names a different
    // character than the request still goes to the click whatever the order.
    const recentClick = lastUserClick && now - lastUserClick.at <= USER_CLICK_WINDOW_MS ? lastUserClick : null;
    const clickAskedFirst =
        recentClick &&
        inFlight &&
        // Send order only holds within one socket: a click made on a character
        // since switched away from says nothing about this character's request
        recentClick.owner === inFlight.owner &&
        recentClick.context !== inFlight.context &&
        recentClick.at < inFlight.sentAt;

    const request = !clickAskedFirst && answers(inFlight, rowId, name) ? inFlight : null;
    const click = !request && recentClick ? recentClick : null;
    // A click answers at most one reply: once claimed, a later reply (the
    // request's own) must not find it again.
    if (click) lastUserClick = null;

    /** @type {CapturedLoadout} */
    const entry = {
        characterId: request ? request.characterId : rowId,
        name: name || request?.name || null,
        context: request ? request.context : (click?.context ?? null),
        kind: request ? request.kind : null,
        hasLoadout: loadout.hasLoadout !== false,
        requested: Boolean(request),
        capturedAt: now,
        ownerCharacterId: request ? request.owner : click ? click.owner : currentOwner(),
        loadout,
    };

    // A reply to a request made before a character switch belongs to nobody logged in now
    if (entry.ownerCharacterId === currentOwner()) {
        remember(entry);
        persistCapture(entry);
        for (const listener of [...listeners]) {
            try {
                listener(entry);
            } catch (error) {
                console.error('[ViewLoadout] Capture listener failed:', error);
            }
        }
    }

    if (request) {
        inFlight = null;
        request.resolve(entry);
    }
}

/**
 * Start remembering every `loadout_shared`. Idempotent; the entrypoint calls it at
 * startup, and {@link fetchLoadout} makes sure of it.
 */
export function startLoadoutCapture() {
    if (captureStarted) return;
    captureStarted = true;
    webSocketHook.on('loadout_shared', handleLoadoutShared);
    if (typeof document !== 'undefined') document.addEventListener('click', noteUserClick, true);
}

/**
 * Stop the capture. The store is kept.
 */
export function stopLoadoutCapture() {
    if (!captureStarted) return;
    captureStarted = false;
    webSocketHook.off('loadout_shared', handleLoadoutShared);
    if (typeof document !== 'undefined') document.removeEventListener('click', noteUserClick, true);
}

/**
 * Hear about every capture as it lands.
 * @param {(entry: CapturedLoadout) => void} listener
 * @returns {() => void} Unsubscribe
 */
export function onLoadoutCaptured(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/**
 * Every capture made under the current character, newest last: this page's, and the
 * party ones restored from storage that no newer capture of this page replaces.
 * @returns {CapturedLoadout[]}
 */
export function getLoadouts() {
    const owner = currentOwner();
    const now = Date.now();
    // Saved copies first, so a live capture of the same player and request replaces an older one
    const newest = new Map();
    for (const entry of restored.values()) {
        if (entry.ownerCharacterId === owner && isSavable(entry, now)) newest.set(entryKey(entry), entry);
    }
    for (const entry of store.values()) {
        if (entry.ownerCharacterId !== owner) continue;
        const key = entryKey(entry);
        const saved = newest.get(key);
        if (!saved || entry.capturedAt >= saved.capturedAt) newest.set(key, entry);
    }
    return [...newest.values()].sort((a, b) => a.capturedAt - b.capturedAt).map((entry) => ({ ...entry }));
}

/**
 * The newest captured loadout for a player.
 *
 * A player can hold a different loadout per context (a party build, a trial
 * build), so pass the context you mean. Omitting it answers the newest of any
 * context, including captures whose context is unknown.
 *
 * @param {string|number} characterIdOrName - Character id, or the player's name (case-insensitive)
 * @param {string|null} [context] - 'party', 'guild_trial', or null for unknown-context captures only
 * @param {string|null} [kind] - The request's kind ('combat', 'skilling'), or null for captures made
 *   without one (the user's own clicks); omitted answers any kind
 * @returns {CapturedLoadout|null} A copy of the entry; its `loadout` is shared and read-only
 */
export function getLoadout(characterIdOrName, context, kind) {
    const id = idKey(characterIdOrName);
    const name = nameKey(characterIdOrName);
    if (!id && !name) return null;
    const all = getLoadouts().filter(
        (entry) => (context === undefined || entry.context === context) && (kind === undefined || entry.kind === kind)
    );
    const byId = all.filter((entry) => entry.characterId && entry.characterId === id);
    const pool = byId.length ? byId : all.filter((entry) => entry.name && nameKey(entry.name) === name);
    if (!pool.length) return null;
    return pool.reduce((newest, entry) => (entry.capturedAt >= newest.capturedAt ? entry : newest));
}

/**
 * Whether a capture is one this module saves, and a saved one it may still answer: a party
 * loadout whose rows name the member it is filed under, from a known logged-in character,
 * no older than {@link PERSISTED_MAX_AGE_MS}.
 * @param {CapturedLoadout|null} entry
 * @param {number} now
 * @returns {boolean}
 */
function isSavable(entry, now) {
    if (!entry || entry.context !== VIEW_LOADOUT_CONTEXT.Party || entry.hasLoadout !== true) return false;
    const member = idKey(entry.characterId);
    if (!idKey(entry.ownerCharacterId) || !member) return false;
    if (!entry.loadout || typeof entry.loadout !== 'object') return false;
    // The rows say whose loadout this is. A reply matched to its request by name alone, or filed
    // under anyone else, is never saved: a reload must not hand one player's gear to another
    if (characterIdFromLoadout(entry.loadout) !== member) return false;
    const at = entry.capturedAt;
    return (
        typeof at === 'number' && Number.isFinite(at) && at <= now + FUTURE_SLACK_MS && now - at <= PERSISTED_MAX_AGE_MS
    );
}

/**
 * A capture in the shape it is saved and restored in, ids as strings.
 * @param {*} entry
 * @returns {CapturedLoadout|null}
 */
function toSaved(entry) {
    if (!entry || typeof entry !== 'object') return null;
    return {
        characterId: idKey(entry.characterId),
        name: typeof entry.name === 'string' ? entry.name : null,
        context: typeof entry.context === 'string' ? entry.context : null,
        kind: typeof entry.kind === 'string' ? entry.kind : null,
        hasLoadout: entry.hasLoadout === true,
        requested: entry.requested === true,
        capturedAt: entry.capturedAt,
        ownerCharacterId: idKey(entry.ownerCharacterId),
        loadout: entry.loadout,
    };
}

/**
 * The saved captures in a stored record, by logged-in character; anything unreadable,
 * filed under another character than its bucket, or past the age limit is left out.
 * @param {*} raw - The stored record
 * @param {number} now
 * @returns {Object<string, CapturedLoadout[]>}
 */
function readSaved(raw, now, removed = readRemoved(raw, now)) {
    const owners = {};
    const buckets = raw && typeof raw === 'object' && raw.owners && typeof raw.owners === 'object' ? raw.owners : {};
    for (const [owner, list] of Object.entries(buckets)) {
        if (!idKey(owner) || !Array.isArray(list)) continue;
        const kept = list
            .map(toSaved)
            .filter(
                (entry) => entry?.ownerCharacterId === owner && isSavable(entry, now) && !isRemovedBy(removed, entry)
            );
        if (kept.length) owners[owner] = kept;
    }
    return owners;
}

/**
 * Whether a removal time is one to believe: a finite epoch ms, not ahead of this clock and
 * no older than {@link PERSISTED_MAX_AGE_MS}. Anything else is no marker at all, never
 * "remove everything".
 * @param {*} at
 * @param {number} now
 * @returns {boolean}
 */
function isLiveRemoval(at, now) {
    return (
        typeof at === 'number' && Number.isFinite(at) && at <= now + FUTURE_SLACK_MS && now - at <= PERSISTED_MAX_AGE_MS
    );
}

/**
 * The removal markers in a stored record: per logged-in character, per member, when a party
 * reply said the member has no loadout. Unreadable or expired ones are left out.
 * @param {*} raw - The stored record
 * @param {number} now
 * @returns {Object<string, Object<string, number>>}
 */
function readRemoved(raw, now) {
    const removed = {};
    const owners = raw && typeof raw === 'object' && raw.removed && typeof raw.removed === 'object' ? raw.removed : {};
    if (Array.isArray(owners)) return removed;
    for (const [owner, members] of Object.entries(owners)) {
        if (!idKey(owner) || !members || typeof members !== 'object' || Array.isArray(members)) continue;
        for (const [member, at] of Object.entries(members)) {
            if (!idKey(member) || !isLiveRemoval(at, now)) continue;
            removed[owner] = removed[owner] || {};
            removed[owner][member] = at;
        }
    }
    return removed;
}

/**
 * Whether a removal marker strictly newer than the capture covers it: a capture made at or
 * after the "no loadout" reply always stands.
 * @param {Object<string, Object<string, number>>} removed
 * @param {CapturedLoadout} entry
 * @returns {boolean}
 */
function isRemovedBy(removed, entry) {
    const at = removed[idKey(entry?.ownerCharacterId)]?.[idKey(entry?.characterId)];
    return typeof at === 'number' && entry.capturedAt < at;
}

/**
 * The markers to store: per character the newest {@link MAX_REMOVED_PER_OWNER}, for the
 * {@link MAX_PERSISTED_OWNERS} characters that removed most recently. Bounded on their own,
 * so a marker never pushes another character's saved captures out.
 * @param {Object<string, Object<string, number>>} removed
 * @param {number} now
 * @returns {Object<string, Object<string, number>>}
 */
function packRemoved(removed, now) {
    const buckets = [];
    for (const [owner, members] of Object.entries(removed)) {
        const kept = Object.entries(members)
            .filter(([member, at]) => idKey(member) && isLiveRemoval(at, now))
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX_REMOVED_PER_OWNER);
        if (kept.length) buckets.push([owner, kept]);
    }
    buckets.sort((a, b) => b[1][0][1] - a[1][0][1]);
    return Object.fromEntries(
        buckets.slice(0, MAX_PERSISTED_OWNERS).map(([owner, kept]) => [owner, Object.fromEntries(kept)])
    );
}

/**
 * The record to store: per character the newest capture per player and request, the newest
 * {@link MAX_PERSISTED_PER_OWNER} of those, for the {@link MAX_PERSISTED_OWNERS} characters
 * that captured most recently, less any capture a removal marker covers; and the markers.
 * @param {Object<string, CapturedLoadout[]>} owners
 * @param {Object<string, Object<string, number>>} removed
 * @param {number} now
 * @returns {{version: number, owners: Object<string, CapturedLoadout[]>, removed: Object}}
 */
function packSaved(owners, removed, now) {
    const buckets = [];
    for (const [owner, list] of Object.entries(owners)) {
        const newest = new Map();
        for (const entry of list) {
            if (entry?.ownerCharacterId !== owner || !isSavable(entry, now) || isRemovedBy(removed, entry)) continue;
            const key = entryKey(entry);
            if (!newest.has(key) || entry.capturedAt > newest.get(key).capturedAt) newest.set(key, toSaved(entry));
        }
        const kept = [...newest.values()].sort((a, b) => b.capturedAt - a.capturedAt).slice(0, MAX_PERSISTED_PER_OWNER);
        if (kept.length) buckets.push([owner, kept]);
    }
    buckets.sort((a, b) => b[1][0].capturedAt - a[1][0].capturedAt);
    // Still version 1: a build without markers reads `owners` alone and ignores `removed`
    return {
        version: 1,
        owners: Object.fromEntries(buckets.slice(0, MAX_PERSISTED_OWNERS)),
        removed: packRemoved(removed, now),
    };
}

/**
 * This page's restored captures for one logged-in character.
 * @param {string} owner
 * @returns {CapturedLoadout[]}
 */
function restoredFor(owner) {
    return [...restored.values()].filter((entry) => entry.ownerCharacterId === owner);
}

/**
 * Change one character's saved captures. Runs after every save queued before it, as a fold
 * into the record stored when the write lands (another tab may have written), and also folds
 * in what this page restored or captured, so an empty or unreadable record cannot wipe them.
 * Removal markers in the record (another tab's included) cover this page's restored copies
 * too: a covered one is neither written back nor kept here. A failure is logged and leaves
 * memory as it was.
 * @param {string} owner
 * @param {(list: CapturedLoadout[]) => CapturedLoadout[]} change
 * @param {{member: string, at: number}|null} [removal] - A marker to record for this owner
 */
function queueSave(owner, change, removal = null) {
    const at = generation;
    writeChain = writeChain
        .then(async () => {
            if (at !== generation) return;
            // Applied to the record present when the write lands, inside its own transaction, which
            // IndexedDB serializes across tabs: two tabs saving at once both keep their captures
            const fold = (stored) => {
                const now = Date.now();
                const removed = readRemoved(stored, now);
                if (removal && isLiveRemoval(removal.at, now)) {
                    const mine = (removed[owner] = removed[owner] || {});
                    mine[removal.member] = Math.max(mine[removal.member] ?? -Infinity, removal.at);
                }
                // Delete-only, so running the fold more than once (the fallback below) changes nothing more
                for (const [key, entry] of restored) {
                    if (isRemovedBy(removed, entry)) restored.delete(key);
                }
                const owners = readSaved(stored, now, removed);
                owners[owner] = change([...(owners[owner] || []), ...restoredFor(owner)]);
                return packSaved(owners, removed, now);
            };
            // Written as given only if the fold itself fails: this character's captures alone
            const fallback = fold(null);
            const saved = await storage.set(PARTY_LOADOUTS_STORAGE_KEY, fallback, 'settings', true, { fold });
            if (saved === false) console.warn('[ViewLoadout] Party loadouts could not be saved');
        })
        .catch((error) => console.error('[ViewLoadout] Saving party loadouts failed:', error));
}

/**
 * Save a party capture, or forget a member's saved one when the newer reply has no loadout.
 * @param {CapturedLoadout} entry
 */
function persistCapture(entry) {
    if (entry.context !== VIEW_LOADOUT_CONTEXT.Party) return;
    const owner = idKey(entry.ownerCharacterId);
    if (!owner) return;
    const saved = toSaved(entry);
    if (isSavable(saved, entry.capturedAt)) {
        // The restored copy follows too: a character switch drops this page's live captures from
        // memory, and coming back must find this one, not the older copy read at startup
        const key = `${owner}|${entryKey(saved)}`;
        const held = restored.get(key);
        if (!held || held.capturedAt <= saved.capturedAt) restored.set(key, { ...saved, restored: true });
        queueSave(owner, (list) => [...list, saved]);
        return;
    }
    const member = idKey(entry.characterId);
    if (entry.hasLoadout !== false || !member) return;
    // Newer news than any saved loadout: the member has none selected now
    const older = (other) => other.characterId === member && other.capturedAt < entry.capturedAt;
    for (const [key, other] of restored) {
        if (other.ownerCharacterId === owner && older(other)) restored.delete(key);
    }
    queueSave(owner, (list) => list.filter((other) => !older(other)), { member, at: entry.capturedAt });
}

/**
 * Read the saved party captures back. Call once storage is open (the entrypoint does);
 * later calls answer the first one's promise. The characters are told apart when read:
 * an entry shows only while the character that captured it is logged in.
 * @returns {Promise<number>} How many entries were restored; 0 when none or the read failed
 */
export function restorePartyLoadouts() {
    if (restorePromise) return restorePromise;
    const at = generation;
    restorePromise = (async () => {
        let stored = null;
        try {
            stored = await storage.get(PARTY_LOADOUTS_STORAGE_KEY, 'settings', null);
        } catch (error) {
            console.error('[ViewLoadout] Restoring party loadouts failed:', error);
            return 0;
        }
        if (at !== generation) return 0;
        let count = 0;
        const now = Date.now();
        const removed = readRemoved(stored, now);
        // A capture this page made before another tab's newer "no loadout" reply is not offered either
        for (const [key, entry] of restored) {
            if (isRemovedBy(removed, entry)) restored.delete(key);
        }
        for (const [owner, list] of Object.entries(readSaved(stored, now, removed))) {
            for (const entry of list) {
                const key = `${owner}|${entryKey(entry)}`;
                const held = restored.get(key);
                if (held && held.capturedAt >= entry.capturedAt) continue;
                restored.set(key, { ...entry, restored: true });
                count++;
            }
        }
        if (count) {
            for (const listener of [...restoreListeners]) {
                try {
                    listener(count);
                } catch (error) {
                    console.error('[ViewLoadout] Restore listener failed:', error);
                }
            }
        }
        return count;
    })();
    return restorePromise;
}

/**
 * Hear when saved party captures have been restored (once a page, and only when there were
 * any). Restored entries are not announced through {@link onLoadoutCaptured}: nothing new
 * arrived from the game.
 * @param {(count: number) => void} listener
 * @returns {() => void} Unsubscribe
 */
export function onPartyLoadoutsRestored(listener) {
    restoreListeners.add(listener);
    return () => restoreListeners.delete(listener);
}

/** Settles once every queued save has — for tests */
export function _partyLoadoutsSaved() {
    return writeChain;
}

/** Where the game's loadout modal is mounted; the generic modal kept as a fallback */
export const LOADOUT_MODAL_SELECTOR = '[class*="SharableProfile_modalContainer"], [class*="Modal_modalContainer"]';

/**
 * The game's open loadout modals.
 * @param {ParentNode} [root=document]
 * @returns {Array<{container: Element, title: Element, name: string}>}
 */
export function findLoadoutModals(root = document) {
    if (!root?.querySelectorAll) return [];
    const found = [];
    // Measured on the test server: the game builds this modal from its profile-modal
    // parts (`SharableProfile_modalContainer`), not the generic `Modal_` ones
    for (const container of root.querySelectorAll(LOADOUT_MODAL_SELECTOR)) {
        const title = findLoadoutTitle(container);
        if (title) found.push({ container, ...title });
    }
    return found;
}

/**
 * A modal's "<Name>'s Loadout" title, matched on the whole text of a small element
 * so a paragraph mentioning a loadout is not mistaken for one.
 * @param {Element} container
 * @returns {{title: Element, name: string}|null}
 */
export function findLoadoutTitle(container) {
    for (const element of container.querySelectorAll('*')) {
        if (element.childElementCount > 3) continue;
        const text = (element.textContent || '').trim();
        if (!text || text.length > 64) continue;
        const match = text.match(LOADOUT_TITLE_RE);
        if (match) return { title: element, name: match[1].trim() };
    }
    return null;
}

/**
 * Close one of the game's loadout modals.
 * @param {{container: Element}} modal
 * @returns {boolean} True when a close button was clicked
 */
function closeModal(modal) {
    const button =
        modal.container.querySelector('[class*="SharableProfile_closeButton"]') ||
        modal.container.querySelector('[class*="Modal_closeButton"]') ||
        modal.container.querySelector('button[aria-label*="lose"]');
    if (!button) return false;
    button.click();
    return true;
}

/**
 * Wait for the loadout modal a request opened, then close it.
 * @param {string|null} name - The player's name; any loadout modal when null
 * @param {number} waitMs
 * @returns {Promise<boolean>} True when a modal was closed
 */
async function closeLoadoutModalFor(name, waitMs) {
    const wanted = nameKey(name);
    for (let waited = 0; ; waited += MODAL_POLL_MS) {
        const modals = findLoadoutModals();
        const modal = wanted ? modals.find((entry) => nameKey(entry.name) === wanted) : modals[modals.length - 1];
        if (modal) return closeModal(modal);
        if (waited >= waitMs) return false;
        await new Promise((resolve) => setTimeout(resolve, MODAL_POLL_MS));
    }
}

/**
 * Ask the game for one member's loadout and wait for the reply.
 * @param {Object} core - The game core
 * @param {{characterId: string, rawId: *, name: string|null}} member
 * @param {string} context
 * @param {string} kind
 * @param {number} timeoutMs
 * @returns {Promise<CapturedLoadout|null>} Null on timeout or a failed call
 */
function requestOne(core, member, context, kind, timeoutMs) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (inFlight === request) inFlight = null;
            resolve(null);
        }, timeoutMs);
        const request = {
            characterId: member.characterId,
            name: member.name,
            context,
            kind,
            owner: currentOwner(),
            // When this request went out, so a reply that could equally be a
            // more recent manual click's own answer can be told apart from it
            sentAt: Date.now(),
            resolve: (entry) => {
                clearTimeout(timer);
                resolve(entry);
            },
        };
        inFlight = request;
        try {
            core.handleViewLoadout(member.rawId, context, kind);
        } catch (error) {
            console.error('[ViewLoadout] handleViewLoadout failed:', error);
            clearTimeout(timer);
            if (inFlight === request) inFlight = null;
            resolve(null);
        }
    });
}

/**
 * @typedef {Object} FetchResult
 * @property {'done'|'no_reply'|'unavailable'|'busy'|'character_switched'|'invalid'} status
 *   - 'done': the reply arrived; `entry` is the capture (check `entry.hasLoadout`)
 *   - 'no_reply': nothing within the timeout, or the game's handler threw
 *   - 'unavailable': this game build has no View Loadout; nothing was requested
 *   - 'busy': another fetch is still waiting; nothing was requested
 *   - 'character_switched': the logged-in character changed while waiting
 *   - 'invalid': the member had no character id; nothing was requested
 * @property {CapturedLoadout|null} entry
 */

/**
 * Fetch one player's loadout through the game's own View Loadout — call it from a
 * user's click, once per click.
 *
 * Sends exactly one request, waits for the reply (up to `timeoutMs`), and closes the
 * modal the game opens for it. A reply is matched to the player asked for by its
 * rows' `characterID`, or by name when it has no rows (`hasLoadout:false`); anything
 * else arriving meanwhile is still captured, under its own character. A second call
 * while one is waiting is refused rather than queued: queueing would send a request
 * with no click behind it, which the game marks `isAuto` and the server ignores.
 *
 * @param {{characterId?: *, characterID?: *, name?: string, characterName?: string}} member - The
 *   player; the id is passed to the game as given (party rosters hold numbers)
 * @param {string} [context='party'] - One of {@link VIEW_LOADOUT_CONTEXT}
 * @param {string} [kind=''] - '' for party; the roster's kind for a guild trial
 * @param {Object} [options]
 * @param {number} [options.timeoutMs=FETCH_TIMEOUT_MS]
 * @param {number} [options.modalWaitMs=MODAL_WAIT_MS]
 * @param {boolean} [options.closeGameModal=true] - False leaves the game's modal open for the user
 * @returns {Promise<FetchResult>}
 */
export async function fetchLoadout(member, context = VIEW_LOADOUT_CONTEXT.Party, kind = '', options = {}) {
    const { timeoutMs = FETCH_TIMEOUT_MS, modalWaitMs = MODAL_WAIT_MS, closeGameModal = true } = options;
    const rawId = member?.characterId ?? member?.characterID;
    const target = { characterId: idKey(rawId), rawId, name: member?.name ?? member?.characterName ?? null };

    if (!target.characterId) return { status: 'invalid', entry: null };
    if (running) return { status: 'busy', entry: null };
    const core = viewLoadoutCore();
    if (!core) return { status: 'unavailable', entry: null };

    startLoadoutCapture();
    running = true;
    const owner = currentOwner();
    try {
        const entry = await requestOne(core, target, context, kind, timeoutMs);
        if (currentOwner() !== owner) return { status: 'character_switched', entry: null };
        if (closeGameModal) await closeLoadoutModalFor(entry?.name || target.name, entry ? modalWaitMs : 0);
        return entry ? { status: 'done', entry } : { status: 'no_reply', entry: null };
    } finally {
        running = false;
        inFlight = null;
    }
}

/**
 * Whether a {@link fetchLoadout} is waiting on its reply or its modal.
 * @returns {boolean}
 */
export function isFetchingLoadout() {
    return running;
}

/** Forget everything and stop listening — for tests */
export function _resetViewLoadout() {
    stopLoadoutCapture();
    store.clear();
    listeners.clear();
    restored.clear();
    restoreListeners.clear();
    restorePromise = null;
    writeChain = Promise.resolve();
    generation += 1;
    inFlight = null;
    running = false;
    lastUserClick = null;
    availabilityCache = null;
}
