/**
 * One ledger of who has already claimed what is in the bag.
 *
 * Every planning feature in this script computes its shortfall the same way and
 * on its own: what the plan needs, minus what the inventory holds. Each of them
 * is right in isolation and the set of them is wrong together — two plans that
 * each need 500 logs both read the same 500 logs as theirs, both report nothing
 * missing, and the second one discovers the truth when the first has already
 * spent them. Nothing in the script had a place to write down "these 500 are
 * spoken for", so nothing could.
 *
 * This is that place. A feature `reserve()`s the lines its current plan needs
 * under an owner id of its own, and asks `effectiveInventory()` for what is left
 * once *everyone else's* claims come off — never its own, or a plan would
 * subtract itself from itself and grow a shortfall on every recompute.
 *
 * ## What a reservation is
 *
 * A claim, not a counter. `reserve(owner, lines)` REPLACES that owner's lines
 * rather than adding to them, because a plan has one current need and the point
 * is what it wants now, not the sum of everything it has ever wanted. That is
 * also what makes the sync fold below newer-`updatedAt`-wins per owner rather
 * than a union of counts: two devices holding one plan hold two versions of one
 * claim, and the later version is the claim.
 *
 * ## When it does nothing
 *
 * The `inventoryReservations` setting is off by default, and off means off at
 * the seam rather than in each consumer: `effectiveInventory()` answers the
 * held count untouched, `reservedElsewhere()` answers zero, and `reserve()`
 * writes nothing at all. A consumer therefore behaves exactly as it did before
 * this module existed without having to branch on the setting for anything but
 * its own visibility line.
 *
 * `release()` and `releaseMissing()` are the exception and run either way: they
 * only ever remove a claim, so they cannot make a figure wrong, and a release
 * refused while off is a claim left in storage for a panel the player has since
 * closed — which comes back as a phantom when the setting is switched on again.
 * The stored ledger is not wiped when the setting goes off, so an accidental
 * toggle does not discard the persistent goal-planner and crafting-plan
 * claims.
 *
 * ## Owners that go away
 *
 * A reservation outliving its owner is worse than no reservation: it holds
 * stock back from every plan for a goal the player deleted last week. Two
 * mechanisms, because the owners are of two kinds:
 *
 * - **Observable.** The goal planner knows its full goal list every time it
 *   replans, so `releaseMissing(prefix, liveIds)` drops every `goal:` owner
 *   that is no longer on it. Transient owners (an open panel, the sell queue)
 *   release themselves when they close.
 * - **Not observable.** A crafting-plan owner is keyed by the item the panel
 *   was showing; nothing ever announces that the player is done with it. Those
 *   expire by age — {@link RESERVATION_TTL_MS}, seven days — swept on load and
 *   on every write. Expiry always fails safe: the stock comes back, which is
 *   the behaviour of the whole feature being off.
 *
 * Either way the removal has to be *written down* rather than merely done. The
 * ledger is synced, so an owner that is simply gone is indistinguishable from
 * one this device has never seen, and the fold puts a peer's still-live copy
 * back. See {@link RELEASED_KEY}.
 *
 * Adapted from MWITools procurementAssistant, CC-BY-NC-SA-4.0, see
 * third-party/mwitools/.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import storage from '../core/storage.js';

import { characterKey } from './character-key.js';
import { createPersistedRecord } from './persisted-record.js';
import { onSyncPullApplied, registerSyncMerge } from './sync-merge-registry.js';

/** Unscoped key for the reservation ledger; the real key carries the character id */
export const RESERVATIONS_KEY = 'inventoryReservationLedger';

/** The setting that switches the whole feature on; off is the shipped default */
export const RESERVATIONS_SETTING = 'inventoryReservations';

/** Object store the ledger lives in */
const STORE = 'settings';

/**
 * Only stock sitting in the bag can be claimed; equipped and listed copies cannot.
 *
 * Exported so every other "how much do I have" consumer in the script counts
 * a copy the same way this ledger does — an equipped or listed copy is not
 * spendable on a craft, and `getInventory()` returns all three kinds mixed
 * into one array with only this field telling them apart.
 */
export const INVENTORY_LOCATION = '/item_locations/inventory';

/**
 * How long a reservation nobody has restamped survives.
 *
 * Long enough that a plan the player comes back to next weekend is still
 * holding its materials, short enough that a browser crash mid-panel does not
 * hide stock from every other plan indefinitely. Owners whose deletion IS
 * observable are released the moment it is, and do not wait for this.
 */
export const RESERVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where the ledger remembers the owners it has RELEASED.
 *
 * The ledger is synced, and a removal that leaves no trace cannot be told from
 * an owner this device has simply never seen. `delete ledger[owner]` was
 * exactly that: {@link mergeReservations} folds per owner, finds no local
 * entry — precisely because it was deleted — and writes the peer's still-live
 * copy straight back. A plan the player finished, deleted or closed the panel
 * on then holds stock back from every other plan for up to
 * {@link RESERVATION_TTL_MS}, with nothing on screen to say why.
 *
 * So a release writes a tombstone here instead of nothing, the fold unions the
 * two sides' tombstones — a removal only ever moves forward — and applies them
 * to both sides on the way through.
 *
 * Shape: `{[ownerId]: releasedAt}`. Nothing but the moment, because the owner
 * id is the key and nothing displays a tombstone. `releasedAt` is *the moment
 * of the release*, not the released claim's own `updatedAt`, and the
 * difference matters: a peer may have restamped the claim later than this
 * device's copy without this device having pulled it, so pruning on the copy
 * we happened to hold would drop the tombstone while a newer stale copy was
 * still alive. The release moment bounds every copy that could exist.
 *
 * It lives inside the ledger rather than beside it in a key of its own so that
 * one fold sees both halves at once: a tombstone and the claim it suppresses
 * can never arrive in the wrong order, and there is no second record to keep
 * in step. The cost is one reserved id in the owner namespace, kept out of
 * sight by {@link allReservations} and refused by {@link reserve}.
 */
export const RELEASED_KEY = '__released';

/** A runaway ledger is a slow read on every shortfall in the script */
const MAX_OWNERS = 200;
/** Per owner: a bill of materials, not a catalogue */
const MAX_LINES_PER_OWNER = 200;

/**
 * A stamp as a number every cap can sort by: one that cannot be read ranks below every real one.
 * @param {*} stamp - An `updatedAt` or a release moment
 * @returns {number} The stamp, or -Infinity
 */
function rankStamp(stamp) {
    const value = Number(stamp);
    return Number.isFinite(value) ? value : -Infinity;
}

/**
 * The ids a cap keeps: the `max` newest by `stampOf`, an owner id breaking a tie.
 *
 * One ordering for every cap, on this device and in the sync folds alike. A cap that broke ties by key
 * order evicted one set of owners here and another in a fold of the same entries (a `reserveMany`
 * stamps all of its owners with one moment), and the fold of this device's own gist copy then differed
 * from it. Newest first means a cap never keeps a claim older than one it evicts.
 *
 * @param {Array<string>} ids - The candidates
 * @param {(id: string) => *} stampOf - Each candidate's stamp
 * @param {number} max - How many to keep
 * @returns {Array<string>} The ids to evict; empty when there are no more than `max`
 */
function evictedByCap(ids, stampOf, max) {
    if (ids.length <= max) return [];
    const ranked = ids.map((id) => [id, rankStamp(stampOf(id))]);
    ranked.sort(([idA, a], [idB, b]) => (a !== b ? a - b : idA < idB ? -1 : idA > idB ? 1 : 0));
    return ranked.slice(0, ranked.length - max).map(([id]) => id);
}

/**
 * Hold a ledger to {@link MAX_OWNERS} claims, evicting the oldest. Tombstones are not counted.
 * @param {Object} ledger - The ledger, mutated in place
 * @returns {boolean} Whether anything was evicted
 */
function capOwners(ledger) {
    const ids = Object.keys(ledger).filter((id) => id !== RELEASED_KEY);
    const evicted = evictedByCap(ids, (id) => ledger[id]?.updatedAt, MAX_OWNERS);
    for (const id of evicted) delete ledger[id];
    return evicted.length > 0;
}

/**
 * Hold a set of tombstones to {@link MAX_OWNERS}, evicting the oldest releases.
 * @param {Object<string, number>} released - The tombstones, mutated in place
 * @returns {boolean} Whether anything was evicted
 */
function capTombstones(released) {
    const evicted = evictedByCap(Object.keys(released), (id) => released[id], MAX_OWNERS);
    for (const id of evicted) delete released[id];
    return evicted.length > 0;
}

/**
 * @typedef {Object} ReservationLine
 * @property {string} itemHrid - The item claimed
 * @property {number} enhancementLevel - Which copy; 0 for a plain material
 * @property {number} count - Units claimed
 */

/**
 * @typedef {Object} Reservation
 * @property {string} label - Human name for the visibility line ("Goal: Cheese sword")
 * @property {number} updatedAt - When this claim was last made, in epoch ms
 * @property {Array<ReservationLine>} lines - What the owner claims
 * @property {string} [enhances] - The item a goal's claim is for enhancing; the panels enhancing it leave the
 *   claim out. An older build ignores it, and a claim stored without it counts everywhere
 */

/**
 * Two devices' ledgers as one: per owner, the claim that was made later.
 *
 * Not a union of counts and not a max. An owner's lines are one plan's current
 * need — replaced wholesale on every recompute — so two copies of one owner are
 * two versions of one claim, and summing them would double the claim of any
 * plan that had been recomputed on both devices. A copy with no usable stamp
 * loses to one that has a stamp, and to nothing else; a tie resolves to the
 * incoming copy on the registry's `(local, incoming)` convention.
 *
 * Newer-wins alone, though, is newer-wins against the owners this device
 * RELEASED — an owner with no local entry loses to a peer's copy every time,
 * which is exactly how a finished plan came back as a live claim. So the two
 * sides' {@link RELEASED_KEY} tombstones are folded first, as a union, and
 * applied to both sides: the incoming one because it may carry a claim this
 * device released, the local one because it may carry a claim the peer
 * released and this device has not dropped yet. What is written back is that
 * union less the tombstones a later claim has outlived, held to the same caps
 * the writers apply (see {@link foldLedgers}).
 *
 * @param {Object|*} local - This device's ledger
 * @param {Object|*} incoming - The downloaded ledger
 * @returns {Object} The folded ledger
 */
export function mergeReservations(local, incoming) {
    return foldLedgers(local, incoming, null);
}

/**
 * {@link mergeReservations}, with the tombstones to write out given separately from those that suppress.
 *
 * Every tombstone of both sides suppresses. What is written is `written` when given (the sync folds
 * age theirs), else that same union, and it loses the tombstone of any owner whose claim survived the
 * fold: that claim was made after the release, and `reserve()` drops the tombstone of an owner it
 * claims for again. Keeping it here handed this device's own gist copy back with a tombstone the
 * device had dropped, an echo on every reopened crafting-plan panel. The owner cap runs first, so a
 * claim it evicts keeps its tombstone; then the tombstone cap.
 *
 * @param {*} local - This device's ledger
 * @param {*} incoming - The other side's ledger
 * @param {Object<string, number>|null} written - The tombstones to write, or null for the union
 * @returns {Object} The folded ledger
 */
function foldLedgers(local, incoming, written) {
    const out = {};
    const base = local && typeof local === 'object' ? local : {};
    const fresh = incoming && typeof incoming === 'object' ? incoming : {};
    const released = mergeTombstones(base[RELEASED_KEY], fresh[RELEASED_KEY]);
    const kept = written ? { ...written } : { ...released };

    for (const [owner, reservation] of Object.entries(base)) {
        if (owner === RELEASED_KEY) continue;
        if (reservation && typeof reservation === 'object' && !isReleased(released, owner, reservation)) {
            out[owner] = reservation;
        }
    }
    for (const [owner, reservation] of Object.entries(fresh)) {
        if (owner === RELEASED_KEY) continue;
        if (!reservation || typeof reservation !== 'object') continue;
        if (isReleased(released, owner, reservation)) continue;
        const held = out[owner];
        const mine = Number(held?.updatedAt);
        const theirs = Number(reservation.updatedAt);
        const keepMine = held && Number.isFinite(mine) && (!Number.isFinite(theirs) || mine > theirs);
        if (!keepMine) out[owner] = reservation;
    }
    // The caps every writer here applies, so the fold keeps what each device kept: without them a gist
    // copy uploaded before an eviction folded the evicted entry back, and a pull of this device's own
    // copy differed from it. Every tombstone above has already suppressed; only what is written is capped.
    capOwners(out);
    // A claim still standing here was made after its owner's release (an older one was suppressed above),
    // so its tombstone has nothing left to decide. Only after the owner cap: a claim the cap evicted takes
    // nothing with it, and its tombstone stays to keep a third device's released copy from coming back
    for (const owner of Object.keys(kept)) {
        if (owner in out) delete kept[owner];
    }
    capTombstones(kept);
    if (Object.keys(kept).length) out[RELEASED_KEY] = kept;
    return out;
}

/**
 * Fold two sets of tombstones: the union, keeping the later release per owner.
 *
 * A union because a removal only moves forward — a device that has not seen a
 * release holds no entry for it, and letting its silence win is the release
 * coming undone, which is the whole bug. The *later* of two releases for one
 * owner because that is the one that is still true: an owner id is reused (a
 * crafting plan is keyed by the item its panel was showing, and the player
 * reopens it), so release-claim-release is ordinary, and the last release is
 * the one whose moment bounds every stale copy still in flight. Symmetric in
 * both arguments, so a pull reads the same whichever side it arrives on.
 *
 * @param {*} local - This device's tombstones
 * @param {*} incoming - The downloaded tombstones
 * @returns {Object<string, number>} Owner id → the moment it was released
 */
function mergeTombstones(local, incoming) {
    const out = {};
    for (const side of [local, incoming]) {
        if (!side || typeof side !== 'object') continue;
        for (const [ownerId, at] of Object.entries(side)) {
            // A tombstone that cannot be placed in time cannot be pruned by the
            // TTL either, so it is not kept at all — an unbounded ledger is the
            // thing this must not become, and losing one is a resurrection of
            // one claim, which the TTL sweep already bounds
            const stamp = Number(at);
            if (!ownerId || ownerId === RELEASED_KEY || !Number.isFinite(stamp) || !(stamp > 0)) continue;
            if (!(ownerId in out) || stamp > out[ownerId]) out[ownerId] = stamp;
        }
    }
    return out;
}

/**
 * Whether a claim is past {@link RESERVATION_TTL_MS}, by the rule {@link sweepExpired} applies.
 * @param {*} reservation - The claim
 * @param {number} now - Epoch ms
 * @returns {boolean} Whether the sweep would drop it
 */
function isExpired(reservation, now) {
    const stamp = Number(reservation?.updatedAt);
    return !Number.isFinite(stamp) || now - stamp > RESERVATION_TTL_MS;
}

/**
 * A ledger's claims without the expired ones; the tombstones are passed through untouched.
 * @param {*} ledger - One side of a fold
 * @param {number} now - Epoch ms
 * @returns {Object} The live claims, plus the side's {@link RELEASED_KEY} entry when it has one
 */
function liveClaims(ledger, now) {
    const out = {};
    if (!ledger || typeof ledger !== 'object') return out;
    for (const [ownerId, reservation] of Object.entries(ledger)) {
        if (ownerId === RELEASED_KEY || !isExpired(reservation, now)) out[ownerId] = reservation;
    }
    return out;
}

/**
 * A side's tombstones without those past {@link RESERVATION_TTL_MS}, by the rule {@link sweepTombstones} applies.
 * @param {*} released - One side's tombstones
 * @param {number} now - Epoch ms
 * @returns {Object<string, *>} The ones still able to decide something
 */
function liveTombstones(released, now) {
    const out = {};
    if (!released || typeof released !== 'object') return out;
    for (const [ownerId, at] of Object.entries(released)) {
        const stamp = Number(at);
        if (Number.isFinite(stamp) && !(now - stamp > RESERVATION_TTL_MS)) out[ownerId] = at;
    }
    return out;
}

/**
 * {@link mergeReservations} for sync, with what has expired left out of the sides that are aged.
 *
 * An expired claim or tombstone is not news. The load sweep deletes them from this device's ledger and
 * leaves nothing behind, so a fold that brought back the gist's copy of one handed every pull a claim
 * this device had already let go of. Its next load swept it again, the next merged push carried it up
 * again, and with one device that was a reload prompt every cycle.
 *
 * Every tombstone, expired or not, still suppresses: a local claim the sweep has not reached yet stays
 * covered by a peer's release. Only the tombstones written out are aged. A claim stamped at or before
 * a release expires no later than the release does, so an expired tombstone never decides a claim that
 * is still live.
 *
 * @param {*} local - This device's ledger
 * @param {*} incoming - The other side's ledger
 * @param {number} now - Epoch ms
 * @param {boolean} ageLocal - Also age this device's side
 * @returns {Object} The folded ledger
 */
function foldLiveReservations(local, incoming, now, ageLocal) {
    const base = local && typeof local === 'object' ? local : {};
    const fresh = incoming && typeof incoming === 'object' ? incoming : {};
    const written = mergeTombstones(
        ageLocal ? liveTombstones(base[RELEASED_KEY], now) : base[RELEASED_KEY],
        liveTombstones(fresh[RELEASED_KEY], now)
    );
    return foldLedgers(ageLocal ? liveClaims(base, now) : base, liveClaims(fresh, now), written);
}

/**
 * The fold an upload builds the gist's copy with: both sides aged, so the gist sheds what every
 * device has swept. It leaves this device's stored ledger alone, so aging this side here drops
 * nothing this device holds.
 * @param {*} local - One side
 * @param {*} incoming - The other side; ties go here
 * @param {number} [now] - Epoch ms, injectable for tests
 * @returns {Object} The folded ledger
 */
function mergeReservationsForUpload(local, incoming, now = Date.now()) {
    return foldLiveReservations(local, incoming, now, true);
}

/**
 * The fold a pull applies: only the incoming side is aged.
 *
 * This device's side is aged by its own load sweep, not here. Aged here as well, a pull of this
 * device's own uploaded copy differed from the local ledger whenever a claim had expired since the
 * last load, which read as news from the gist. Folded this way, a pull of this device's own copy
 * changes nothing.
 * @param {*} local - This device's ledger
 * @param {*} incoming - The ledger coming down
 * @param {number} [now] - Epoch ms, injectable for tests
 * @returns {Object} The folded ledger
 */
function mergeReservationsForPull(local, incoming, now = Date.now()) {
    return foldLiveReservations(local, incoming, now, false);
}

/**
 * Whether a tombstone covers this copy of an owner's claim.
 *
 * Covered means the claim was made no later than the release: it is the copy
 * that was released, or an older one. A claim stamped *after* the release is a
 * genuinely new claim on a reused owner id and survives — which is how a
 * re-claim travels to a peer that still holds the tombstone, with no revival
 * flag to sync. A claim with no usable stamp is covered, matching
 * {@link sweepExpired}, which expires a stampless claim at once for the same
 * reason: nothing can ever say when it was made.
 *
 * @param {Object<string, number>} released - Folded tombstones
 * @param {string} ownerId - The owner
 * @param {Object} reservation - The claim being folded
 * @returns {boolean} Whether to drop it
 */
function isReleased(released, ownerId, reservation) {
    if (!(ownerId in released)) return false;
    const stamp = Number(reservation?.updatedAt);
    return !Number.isFinite(stamp) || stamp <= released[ownerId];
}

/**
 * The ledger as owners only, with the tombstones kept out of sight.
 *
 * Every caller that treats the ledger as "owner id → reservation" goes through
 * here, so the reserved id cannot be mistaken for a plan by anything that
 * iterates. The common ledger has no tombstones at all and is returned as-is.
 *
 * @param {Object} ledger - The stored ledger
 * @returns {Object} Owner id → reservation
 */
function ownersOnly(ledger) {
    if (!ledger || typeof ledger !== 'object') return {};
    if (!(RELEASED_KEY in ledger)) return ledger;
    const out = {};
    for (const [ownerId, reservation] of Object.entries(ledger)) {
        if (ownerId !== RELEASED_KEY) out[ownerId] = reservation;
    }
    return out;
}

/**
 * Write down that an owner's claim was released, so no copy can bring it back.
 * @param {Object} ledger - The ledger, mutated in place
 * @param {string} ownerId - The owner released
 * @param {number} now - Epoch ms
 * @returns {void}
 */
function tombstone(ledger, ownerId, now) {
    const released = ledger[RELEASED_KEY] && typeof ledger[RELEASED_KEY] === 'object' ? ledger[RELEASED_KEY] : {};
    released[ownerId] = now;
    ledger[RELEASED_KEY] = released;
}

/*
 * Registered so a cross-device sync PULL folds the two ledgers instead of
 * writing one over the other: a claim made on the phone this morning and one
 * made on the desktop this afternoon are two different plans' claims, and a
 * whole-key write drops whichever the payload did not carry.
 * See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE,
    base: RESERVATIONS_KEY,
    // Two parameters each, so the registry's third argument can never reach the clock
    merge: (local, incoming) => mergeReservationsForUpload(local, incoming),
    // Its own pull fold, which ages only the incoming side (see mergeReservationsForPull). Without one, a
    // pull where only this device moved folds through `merge` with the sides turned round
    pull: (local, incoming) => mergeReservationsForPull(local, incoming),
    // Every write folds inside its own transaction, and the claims in memory take the pulled ones in
    // (`adoptPulled`). A restore is a rollback and still latches
    livePullSafe: () => true,
    label: 'Inventory reservations',
});

/** @type {Set<() => void>} */
const changeListeners = new Set();

/**
 * Be told when the held claims change: a reserve, a release, an orphan sweep or a reset.
 * These emit no `items_updated`, so a table that shows spare stock redraws from this.
 * @param {() => void} listener - Called after memory has changed; must not throw
 * @returns {() => void} Unsubscribe
 */
export function onReservationsChanged(listener) {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
}

/**
 * Tell the subscribers the claims in memory changed. One listener's throw never reaches the others.
 * @returns {void}
 */
function notifyChanged() {
    for (const listener of [...changeListeners]) {
        try {
            listener();
        } catch (error) {
            console.error('[InventoryReservations] A change listener threw:', error);
        }
    }
}

/**
 * The ledger as stored, per character.
 *
 * Per character and nothing else would do: the iron cow's plans have no call on
 * the market character's bag. A plain persisted record rather than a curated
 * one — an owner's entry is replaced or explicitly released, never edited, so
 * folding the stored ledger under memory cannot resurrect anything the player
 * removed; what it does do is keep a second tab's claims alive across this
 * tab's writes, which is the whole point of the ledger.
 *
 * 'discard' rather than 'adopt': there is no legacy global ledger to inherit.
 */
const record = createPersistedRecord({
    base: RESERVATIONS_KEY,
    store: STORE,
    empty: () => ({}),
    merge: mergeReservations,
    migrate: 'discard',
    label: 'InventoryReservations',
});

/** Whose ledger is in memory, so a character switch never spends the other's bag */
let owner = null;

/** A return to the same character is a new session, not permission to finish their old edit. */
let generation = 0;

/** The in-flight or finished load for the character in `owner`, so it happens once */
let loading = null;

/**
 * Owner id to the actions its claim is for, as the claim was made (see {@link reserve}'s `actions`).
 *
 * In memory only and never stored: a panel drawn for one of those actions is drawn for that same job, and must
 * not count the job's own claim as somebody else's. A claim that arrived from storage or a sync has no entry
 * here; what its plan makes is still readable from its id, see {@link worksOn}.
 * @type {Map<string, Set<string>>}
 */
const claimActions = new Map();

/** Claims read in place of the ledger's while {@link withDraftClaims} runs: owner to its entry, null for none */
let drafts = null;

/**
 * Read the ledger as it would be with these claims in it, for a consumer that settles several owners, each against
 * the ones before, and writes them once. Nothing is stored and nobody is told.
 * @param {Map<string, {lines: Array<Object>, label?: string, enhances?: string|null, actions?: Array<string>}>} claims
 * @param {() => *} read - Synchronous; every reader it calls sees the claims
 * @returns {*} What `read` returned
 */
export function withDraftClaims(claims, read) {
    const outer = drafts;
    drafts = claims;
    try {
        return read();
    } finally {
        drafts = outer;
    }
}

/** Owner ids that spell out the items their plan makes: `<prefix><itemHrid>[+<itemHrid>...]` */
const PLAN_OWNER_PREFIXES = ['craftingPlan:', 'taskWalk:', 'equipmentWatch:'];

/** A locked Equipment Watch card: `equipmentWatch:<itemHrid>[::<level>]` */
const isCard = (ownerId) => typeof ownerId === 'string' && ownerId.startsWith('equipmentWatch:');

/**
 * Whether a claim is held for the job an action belongs to: the action is one of those the claim was made for, or
 * it makes an item the owner's plan is for.
 * @param {string} ownerId - The claim's owner
 * @param {Array<string>} actionHrids - The actions a reader is drawing for
 * @returns {boolean}
 */
function worksOn(ownerId, actionHrids) {
    const drafted = drafts?.get(ownerId)?.actions;
    const actions = drafted ? new Set(drafted) : claimActions.get(ownerId);
    if (actions && actionHrids.some((hrid) => actions.has(hrid))) return true;
    const prefix = PLAN_OWNER_PREFIXES.find((start) => ownerId.startsWith(start));
    if (!prefix) return false;
    const targets = ownerId.slice(prefix.length).split('::')[0].split('+');
    const actionMap = dataManager.getInitClientData?.()?.actionDetailMap;
    return actionHrids.some((hrid) => targets.includes(actionMap?.[hrid]?.outputItems?.[0]?.itemHrid));
}

/**
 * Point the record at the character logged in now.
 * @returns {void}
 */
function claim() {
    const who = dataManager.getCurrentCharacterId?.() || null;
    if (who === owner) return;
    generation += 1;
    record.reset();
    putBack.clear();
    // The in-flight read belongs to the character just left. `record.reset()`
    // has pulled the record out from under it, so it will come back having
    // loaded nothing — and an `ensureLoaded()` that awaited it would hand the
    // arriving character an EMPTY ledger that the next overwrite-save would
    // file under their key, losing every claim they had stored. Dropped here
    // so the next caller starts a read of its own.
    loading = null;
    claimActions.clear();
    owner = who;
}

/**
 * Whether work that awaited storage still belongs to the ledger in memory.
 * Check the live id too: a write can resume before the switch event calls `claim()`.
 * @param {number} askedIn - Generation captured before waiting
 * @returns {boolean} Whether the caller may still use the ledger
 */
function isCurrent(askedIn) {
    return askedIn === generation && owner === (dataManager.getCurrentCharacterId?.() || null);
}

/**
 * Whether the reservation ledger is switched on.
 *
 * Every read and write in this module goes through it, so "off" is one branch
 * here rather than one in each of the five consumers — and off is bit-for-bit
 * the behaviour before the ledger existed.
 * @returns {boolean} True when reservations are honoured
 */
export function reservationsEnabled() {
    try {
        return config.getSetting(RESERVATIONS_SETTING) === true;
    } catch {
        return false;
    }
}

/**
 * Drop reservations nobody has restamped inside {@link RESERVATION_TTL_MS}.
 * @param {Object} ledger - The ledger to sweep, mutated in place
 * @param {number} now - Epoch ms
 * @returns {boolean} Whether anything was dropped
 */
function sweepExpired(ledger, now) {
    let dropped = false;
    for (const [id, reservation] of Object.entries(ledger)) {
        if (id === RELEASED_KEY) continue;
        const stamp = Number(reservation?.updatedAt);
        // A stampless entry is one this version did not write; it expires at
        // once rather than never, since nothing can ever restamp it
        if (!Number.isFinite(stamp) || now - stamp > RESERVATION_TTL_MS) {
            delete ledger[id];
            dropped = true;
        }
    }
    return sweepTombstones(ledger, now) || dropped;
}

/**
 * Drop the tombstones that can no longer change an outcome.
 *
 * {@link RESERVATION_TTL_MS} is the exact bound, and it is already the rule
 * this file lives by rather than a horizon invented for the tombstones. A
 * tombstone released at R only ever suppresses claims stamped at or before R,
 * and the sweep above drops every claim older than one TTL wherever it came
 * from — so once `now - R` passes the TTL there is no copy left anywhere that
 * the tombstone could still be deciding about, and it goes. Exact, not merely
 * sound: a claim stamped at R itself is suppressed right up to that moment.
 *
 * The count cap is the second half of the bound, for a session that churns
 * more than {@link MAX_OWNERS} owners inside one TTL window. It evicts the
 * oldest, which are the ones closest to being pruned anyway.
 *
 * @param {Object} ledger - The ledger, mutated in place
 * @param {number} now - Epoch ms
 * @returns {boolean} Whether anything was dropped
 */
function sweepTombstones(ledger, now) {
    const released = ledger[RELEASED_KEY];
    if (!released || typeof released !== 'object') return false;

    let dropped = false;
    for (const [ownerId, at] of Object.entries(released)) {
        const stamp = Number(at);
        if (!Number.isFinite(stamp) || now - stamp > RESERVATION_TTL_MS) {
            delete released[ownerId];
            dropped = true;
        }
    }

    if (capTombstones(released)) dropped = true;

    // An empty container is a key every reader would have to keep skipping and
    // every sync payload would have to keep carrying
    if (!Object.keys(released).length) {
        delete ledger[RELEASED_KEY];
        dropped = true;
    }
    return dropped;
}

/**
 * Cut what has expired out of the stored ledger.
 * @param {string} storedKey - The character's ledger key
 * @param {number} now - Epoch ms
 * @returns {Promise<Object|null>} As `storage.update`
 */
function sweepStored(storedKey, now) {
    return storage.update(
        storedKey,
        (stored) => {
            if (!stored || typeof stored !== 'object') return undefined;
            const next = structuredClone(stored);
            return sweepExpired(next, now) ? next : undefined;
        },
        STORE
    );
}

/**
 * Read the ledger back from storage, whatever the setting says.
 *
 * Separate from {@link loadReservations} because a release must be able to load
 * while the feature is off: a claim can only be removed by rewriting the record
 * it lives in, and refusing the load is what leaves the claim behind. Nothing
 * that reads the ledger for a figure goes through here — every one of those
 * gates on {@link reservationsEnabled} in its own right — so an off-switch load
 * changes no number anywhere.
 *
 * @returns {Promise<Object>} The ledger, expired owners already dropped
 */
async function readLedger() {
    try {
        claim();
        const askedIn = generation;
        const storedKey = characterKey(RESERVATIONS_KEY);
        const before = JSON.stringify(ownersOnly(record.get()));
        const loaded = await record.load({ authoritative: true });
        if (!isCurrent(askedIn)) return {};
        const now = Date.now();
        if (sweepExpired(record.get(), now)) {
            // An expired claim carries no tombstone, so a fold would bring it straight back: it has to be cut from
            // the stored record. Cut there, in one transaction, by what is stored: never by this tab's copy, which
            // another tab may have added to or renewed since it was read
            await sweepStored(storedKey, now);
            if (!isCurrent(askedIn)) return {};
            // What another tab renewed is still stored, and this copy has just dropped it
            await record.load();
            if (!isCurrent(askedIn)) return {};
            sweepExpired(record.get(), now);
        }
        const ledger = record.get();
        if (!isCurrent(askedIn)) return {};
        // Start-up, enabling the feature and a character switch adopt stored claims with no reserve() call;
        // a table drawn against the empty ledger needs telling
        if (loaded !== false && JSON.stringify(ownersOnly(ledger)) !== before) notifyChanged();
        return ledger;
    } catch (error) {
        console.error('[InventoryReservations] Loading the ledger failed:', error);
        return {};
    }
}

/**
 * Read the ledger back from storage.
 *
 * Call once at start-up and after a character switch; every other entry point
 * reads what is already in memory, because a shortfall is recomputed on every
 * keystroke and must not await storage.
 *
 * @returns {Promise<Object>} The ledger, expired owners already dropped; empty while the feature is off
 */
export async function loadReservations() {
    if (!reservationsEnabled()) return {};
    return ownersOnly(await readLedger());
}

/**
 * Read the ledger back once per character, from wherever first needs it.
 *
 * `effectiveInventory` and its friends are called from render paths and cannot
 * await anything, so somebody has to have loaded the ledger before they run.
 * Every async entry point here does this, which means the first `reserve()`,
 * `release()` or explicit `loadReservations()` of a session is enough and no
 * consumer has to remember a boot step.
 *
 * Goes through {@link readLedger} rather than {@link loadReservations} so that a
 * release still has the stored record in hand while the feature is off.
 *
 * @returns {Promise<number>} The requesting generation, checked by writers after their await
 */
async function ensureLoaded() {
    claim();
    const askedIn = generation;
    if (record.isLoaded()) return askedIn;
    if (!loading) loading = readLedger();
    const pending = loading;
    try {
        await pending;
    } finally {
        // An older character's read must not clear the arriving character's shared load.
        if (loading === pending) loading = null;
    }
    return askedIn;
}

/**
 * The ledger held in memory. Empty while the feature is off.
 * @returns {Object} Owner id → reservation
 */
export function allReservations() {
    if (!reservationsEnabled()) return {};
    claim();
    const held = ownersOnly(record.get());
    return drafts ? { ...held, ...Object.fromEntries(drafts) } : held;
}

/**
 * Normalise what a consumer asked to reserve.
 * @param {Array<Object>|*} lines - Raw lines
 * @returns {Array<ReservationLine>} Positive whole claims, one per item+level
 */
function cleanLines(lines) {
    const byKey = new Map();
    for (const line of Array.isArray(lines) ? lines : []) {
        const itemHrid = line?.itemHrid;
        if (typeof itemHrid !== 'string' || !itemHrid) continue;
        // `Number.isFinite`, not just `> 0`: an Infinity that reached the
        // ledger would claim every copy of the item from every other plan and
        // print as "∞ reserved", and nothing downstream re-checks it
        const count = Math.floor(Number(line.count) || 0);
        if (!Number.isFinite(count) || !(count > 0)) continue;
        const enhancementLevel = Math.max(0, Math.floor(Number(line.enhancementLevel) || 0));
        const key = `${itemHrid}|${enhancementLevel}`;
        const held = byKey.get(key);
        // One plan naming an item twice wants the sum of the two lines: it is
        // one claim being described in parts, not two claims
        if (held) held.count += count;
        else byKey.set(key, { itemHrid, enhancementLevel, count });
    }
    return [...byKey.values()].slice(0, MAX_LINES_PER_OWNER);
}

/**
 * A claim's or a release's stamp as a number, 0 when there is none to read.
 * @param {*} stamp - As stored
 * @returns {number} The stamp
 */
function stampOf(stamp) {
    return Number.isFinite(Number(stamp)) ? Number(stamp) : 0;
}

/**
 * The stamp for a claim being made now: later than the claim it replaces and than a release of the same owner,
 * or the fold would keep the old claim or take this one for the released copy. Either can be ahead of this
 * clock (another device's), or in the same millisecond.
 * @param {Object} ledger - The ledger
 * @param {string} ownerId - The owner
 * @param {number} now - Epoch ms
 * @returns {number} The stamp
 */
function claimStamp(ledger, ownerId, now) {
    const held = ledger[ownerId] ? stampOf(ledger[ownerId].updatedAt) + 1 : 0;
    const released = stampOf(ledger[RELEASED_KEY]?.[ownerId]);
    return Math.max(now, held, released ? released + 1 : 0);
}

/**
 * The stamp for a release being made now: no earlier than the claim it lets go.
 * @param {Object} ledger - The ledger, still holding the claim
 * @param {string} ownerId - The owner
 * @param {number} now - Epoch ms
 * @returns {number} The stamp
 */
function releaseStamp(ledger, ownerId, now) {
    return Math.max(now, stampOf(ledger[ownerId]?.updatedAt), stampOf(ledger[RELEASED_KEY]?.[ownerId]));
}

/**
 * What a write stores: this tab's ledger folded into the stored one, the owners it changed stamped against
 * what is stored, and what has expired cut.
 * @param {*} stored - The stored ledger
 * @param {Object} mine - This tab's ledger as the write was asked for
 * @param {Array<string>} owners - The owners this write claimed or released
 * @param {number} now - Epoch ms
 * @param {Map<string, number>} [onlyMissing] - Claims made only for want of one, see {@link putBack}
 * @returns {Object|undefined} The ledger to store; undefined when it is what is stored
 */
function foldForWrite(stored, mine, owners, now, onlyMissing = new Map()) {
    const base = stored && typeof stored === 'object' ? stored : {};
    if (onlyMissing.size) {
        const live = structuredClone(base);
        sweepExpired(live, now);
        mine = { ...mine };
        for (const [ownerId, knownRelease] of onlyMissing) {
            // Claimed or let go by another tab since this one read the ledger: that stands
            if (live[ownerId] || stampOf(live[RELEASED_KEY]?.[ownerId]) > knownRelease) delete mine[ownerId];
        }
    }
    const next = mergeReservations(structuredClone(base), mine);
    for (const ownerId of owners) {
        if (mine[ownerId]) {
            const updatedAt = Math.max(stampOf(mine[ownerId].updatedAt), claimStamp(base, ownerId, 0));
            next[ownerId] = { ...mine[ownerId], updatedAt };
            if (next[RELEASED_KEY]) {
                delete next[RELEASED_KEY][ownerId];
                if (!Object.keys(next[RELEASED_KEY]).length) delete next[RELEASED_KEY];
            }
        } else if (mine[RELEASED_KEY]?.[ownerId]) {
            const at = releaseStamp(base, ownerId, stampOf(mine[RELEASED_KEY][ownerId]));
            delete next[ownerId];
            tombstone(next, ownerId, at);
        }
    }
    sweepExpired(next, now);
    capOwners(next);
    return JSON.stringify(next) === JSON.stringify(base) ? undefined : next;
}

/** Writes asked for and not yet settled */
const writing = new Set();

/**
 * Claims `reserveMany` put in memory only because the owner held none, until their write lands: owner id to the
 * release it may go over (0 for none). Every write asked for meanwhile carries them, and each gives way to what
 * storage holds for the owner by then. A later claim or release of the owner here is an ordinary edit again.
 * @type {Map<string, number>}
 */
const putBack = new Map();

/**
 * Once written, a claim that was only put back is what storage holds: its own, or the one it gave way to.
 * @param {Array<string>} owners - The owners the write put back
 * @param {Object} stored - The ledger as stored
 * @returns {void}
 */
function settlePutBack(owners, stored) {
    const ledger = record.get();
    let changed = false;
    for (const ownerId of owners) {
        if (!putBack.delete(ownerId)) continue;
        if (JSON.stringify(ledger[ownerId]) === JSON.stringify(stored[ownerId])) continue;
        changed = true;
        if (stored[ownerId]) ledger[ownerId] = structuredClone(stored[ownerId]);
        else delete ledger[ownerId];
        const released = stampOf(stored[RELEASED_KEY]?.[ownerId]);
        if (released) tombstone(ledger, ownerId, released);
    }
    if (changed) notifyChanged();
}

/**
 * Store this tab's edit in one `storage.update`, so no other tab's write lands between the read it is stamped
 * against and the write.
 * @param {Array<string>} owners - The owners just claimed or released in memory
 * @param {Map<string, number>} [onlyMissing] - Those claimed only for want of one, see {@link putBack}
 * @returns {Promise<boolean>} Whether a write landed
 */
function commit(owners, onlyMissing = new Map()) {
    for (const ownerId of owners) {
        if (onlyMissing.has(ownerId)) putBack.set(ownerId, onlyMissing.get(ownerId));
        else putBack.delete(ownerId);
    }
    const giveWay = new Map(putBack);
    const storedKey = characterKey(RESERVATIONS_KEY);
    const askedIn = generation;
    const mine = structuredClone(record.get());
    const write = (async () => {
        let result = null;
        try {
            const now = Date.now();
            result = await storage.update(
                storedKey,
                (stored) => foldForWrite(stored, mine, owners, now, giveWay),
                STORE
            );
        } catch (error) {
            console.error('[InventoryReservations] Writing the ledger failed:', error);
        }
        // Refused or failed: the record's own save retries it, unless the character has moved on
        if (!result) {
            if (askedIn !== generation) return false;
            for (const ownerId of onlyMissing.keys()) putBack.delete(ownerId);
            return record.save();
        }
        if (askedIn === generation) settlePutBack([...onlyMissing.keys()], result.value || {});
        // Taken into memory by the last write only: an earlier one would put back what a later one changed
        if (askedIn === generation && writing.size === 1) adopt(result.value);
        return true;
    })();
    writing.add(write);
    const done = () => writing.delete(write);
    write.then(done, done);
    return write;
}

/**
 * Take what a write stored into memory: other tabs' claims, and this one's stamps as they were stored.
 * @param {*} stored - The stored ledger
 * @returns {void}
 */
function adopt(stored) {
    const ledger = record.get();
    const before = JSON.stringify(ownersOnly(ledger));
    const next = mergeReservations(structuredClone(stored), ledger);
    for (const key of Object.keys(ledger)) delete ledger[key];
    Object.assign(ledger, next);
    if (JSON.stringify(ownersOnly(ledger)) !== before) notifyChanged();
}

/**
 * Take the claims and releases a sync pull stored into the ledger in memory. The newer stamp of each owner stands,
 * so a claim made here since is kept and one released on the other device goes.
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @returns {Promise<void>}
 */
async function adoptPulled(written) {
    if (!(written?.[STORE] || []).includes(characterKey(RESERVATIONS_KEY))) return;
    const askedIn = generation;
    // A first read still running may have read the ledger from before the pull
    if (loading) await loading;
    if (!isCurrent(askedIn) || !record.isLoaded()) return;
    const probe = await storage.tryGet(characterKey(RESERVATIONS_KEY), STORE);
    if (!probe?.found || !isCurrent(askedIn)) return;
    const stored = structuredClone(probe.value);
    sweepExpired(stored, Date.now());
    adopt(stored);
}

onSyncPullApplied(adoptPulled);

/**
 * Record what one owner currently claims, replacing whatever it claimed before.
 *
 * Replacing rather than adding is the contract: an owner has one current need.
 * A `reserve` with no usable lines is a `release` — a plan that needs nothing
 * holds nothing.
 *
 * @param {string} ownerId - Stable id for the plan, goal or queue making the claim
 * @param {Array<{itemHrid: string, count: number, enhancementLevel?: number}>} lines - What it needs
 * @param {Object} [options]
 * @param {string} [options.label] - What to call this owner in another consumer's shortfall line
 * @param {Array<string>} [options.actions] - The actions this claim is for, so a reader passing one as
 *   `forAction` leaves the claim out. Remembered for this session, never stored
 * @returns {Promise<boolean>} Whether a write landed
 */
export async function reserve(ownerId, lines, { label = '', actions = [] } = {}) {
    if (!reservationsEnabled() || typeof ownerId !== 'string' || !ownerId || ownerId === RELEASED_KEY) return false;
    const clean = cleanLines(lines);
    if (!clean.length) return release(ownerId);

    try {
        const askedIn = await ensureLoaded();
        if (!isCurrent(askedIn) || !reservationsEnabled()) return false;
        // A ledger that could not be READ takes no claim: the caps and the sweep
        // below would be working from this session's claims alone. The record
        // only stays unloaded when the probe was unreadable.
        if (!record.isLoaded()) {
            console.warn('[InventoryReservations] Not reserving: the ledger could not be read first');
            return false;
        }
        const ledger = record.get();
        const now = Date.now();
        sweepExpired(ledger, now);
        ledger[ownerId] = {
            label: String(label || ownerId),
            updatedAt: claimStamp(ledger, ownerId, now),
            lines: clean,
        };
        claimActions.set(ownerId, new Set(actions));
        notifyChanged();
        // The claim is stamped `now`, later than any tombstone the sweep just
        // left standing, so the fold would keep it either way — dropping the
        // entry is housekeeping, not correctness, and it is what keeps a
        // reopened crafting-plan panel from carrying its own gravestone about
        if (ledger[RELEASED_KEY]) {
            delete ledger[RELEASED_KEY][ownerId];
            if (!Object.keys(ledger[RELEASED_KEY]).length) delete ledger[RELEASED_KEY];
        }

        // A cap that evicts the oldest claims rather than refusing the new one:
        // the newest claim is the one the player is looking at
        capOwners(ledger);

        // Folded with what is stored, never written over it: another tab of this character may hold claims this
        // one has not read. The fold applies the same releases and caps, so what was dropped here stays dropped
        return await commit([ownerId]);
    } catch (error) {
        console.error('[InventoryReservations] Reserving failed:', error);
        return false;
    }
}

/**
 * Restate a claim that is already held, at once: the ledger in memory is right before this returns, so a reader
 * that cannot wait (a sell press) sees it. The write to storage follows on its own. For a guided walk, whose
 * materials change with the bag while it runs. Does nothing for an owner holding no claim.
 * @param {string} ownerId - The claim's owner
 * @param {Array<{itemHrid: string, count: number, enhancementLevel?: number}>} lines - What it needs now
 * @param {Object} [options] - As {@link reserve}'s
 * @param {string} [options.label]
 * @param {Array<string>} [options.actions]
 * @returns {boolean} Whether the claim changed
 */
export function restate(ownerId, lines, { label = '', actions = [] } = {}) {
    if (!reservationsEnabled() || !record.isLoaded() || owner !== (dataManager.getCurrentCharacterId?.() || null)) {
        return false;
    }
    const current = record.get()[ownerId];
    if (!current) return false;
    const clean = cleanLines(lines);
    if (clean.length && JSON.stringify(current.lines) === JSON.stringify(clean)) return false;
    if (clean.length) {
        const updatedAt = claimStamp(record.get(), ownerId, Date.now());
        record.get()[ownerId] = { label: String(label || current.label), updatedAt, lines: clean };
        claimActions.set(ownerId, new Set(actions));
    } else {
        // Nothing left to claim: released here rather than by `release`, which overwrites the stored ledger
        const at = releaseStamp(record.get(), ownerId, Date.now());
        delete record.get()[ownerId];
        tombstone(record.get(), ownerId, at);
    }
    notifyChanged();
    // Folded, not overwritten: another tab of this character may have claimed since this one read the ledger,
    // and only this owner's claim is being restated (newest per owner wins, releases stay released)
    commit([ownerId]).catch((error) => console.error('[InventoryReservations] Restating failed:', error));
    return true;
}

/**
 * Record the claims of many owners in ONE ledger write.
 *
 * The same contract as {@link reserve} per entry (replace, and an entry with no
 * usable lines is a release), but one read-modify-write and one save for the
 * whole set: a consumer with a hundred owners paid a hundred saves, a few
 * seconds each, to restate them one by one. The edits are made to the in-memory
 * ledger and saved once, so storage ends up holding either the old set or the
 * new one, never a prefix of it.
 *
 * @param {Array<{ownerId: string, lines: Array<Object>, label?: string, enhances?: string, actions?: Array<string>,
 *   actionsOnly?: boolean}>} entries - The claims. `actions` as {@link reserve}'s; with `actionsOnly` the claim stands
 *   as it is and only those are given again, which a reload forgets
 * @param {Object} [options]
 * @param {() => boolean} [options.abandoned] - Checked after the ledger loads, the only await before the
 *   edit; true means the caller's context (the character) has moved on and nothing is written
 * @param {boolean} [options.missingOnly] - Claim only for owners holding nothing, and release nobody: for
 *   putting back claims from figures that may be older than the ones standing
 * @param {boolean} [options.evenReleased] - With `missingOnly`, claim for a released owner too: for a consumer
 *   that released it itself and is taking that back
 * @returns {Promise<boolean>} Whether a write landed
 */
export async function reserveMany(entries, { abandoned, missingOnly = false, evenReleased = false } = {}) {
    if (!reservationsEnabled() || !Array.isArray(entries) || !entries.length) return false;
    try {
        const askedIn = await ensureLoaded();
        if (!isCurrent(askedIn) || !reservationsEnabled() || abandoned?.()) return false;
        // See `reserve`: a ledger that could not be read must not be overwritten
        if (!record.isLoaded()) {
            console.warn('[InventoryReservations] Not reserving: the ledger could not be read first');
            return false;
        }
        if (missingOnly) {
            // Another tab or device may have released or claimed since this ledger was read
            await record.load();
            if (!isCurrent(askedIn) || abandoned?.()) return false;
        }
        const ledger = record.get();
        const now = Date.now();
        sweepExpired(ledger, now);
        const changed = [];
        const onlyMissing = new Map();
        let renamed = false;
        for (const entry of entries) {
            const ownerId = entry?.ownerId;
            if (typeof ownerId !== 'string' || !ownerId || ownerId === RELEASED_KEY) continue;
            if (entry.actionsOnly) {
                const known = claimActions.get(ownerId);
                if (known?.size === entry.actions.length && entry.actions.every((hrid) => known.has(hrid))) continue;
                claimActions.set(ownerId, new Set(entry.actions));
                renamed = true;
                continue;
            }
            const clean = cleanLines(entry.lines);
            // A released claim is not missing: it was let go on purpose
            const released = !evenReleased && ledger[RELEASED_KEY]?.[ownerId];
            if (missingOnly && (ownerId in ledger || released || !clean.length)) continue;
            if (!clean.length) {
                // A plan that needs nothing holds nothing: same as `release`
                if (ownerId in ledger) {
                    const at = releaseStamp(ledger, ownerId, now);
                    delete ledger[ownerId];
                    tombstone(ledger, ownerId, at);
                    changed.push(ownerId);
                }
                continue;
            }
            const updatedAt = claimStamp(ledger, ownerId, now);
            if (missingOnly) onlyMissing.set(ownerId, stampOf(ledger[RELEASED_KEY]?.[ownerId]));
            ledger[ownerId] = { label: String(entry.label || ownerId), updatedAt, lines: clean };
            if (entry.enhances) ledger[ownerId].enhances = String(entry.enhances);
            if (entry.actions) claimActions.set(ownerId, new Set(entry.actions));
            if (ledger[RELEASED_KEY]) {
                delete ledger[RELEASED_KEY][ownerId];
                if (!Object.keys(ledger[RELEASED_KEY]).length) delete ledger[RELEASED_KEY];
            }
            changed.push(ownerId);
        }
        if (!changed.length) {
            if (renamed) notifyChanged();
            return false;
        }
        sweepTombstones(ledger, now);
        capOwners(ledger);
        notifyChanged();
        return await commit(changed, onlyMissing);
    } catch (error) {
        console.error('[InventoryReservations] Reserving failed:', error);
        return false;
    }
}

/**
 * Drop an owner's claim.
 *
 * Runs whether or not the feature is on. A release only ever removes a claim,
 * so it can make no figure wrong; refusing one is what leaves a claim in
 * storage for a panel that has since closed, to surface as a phantom the next
 * time the setting is switched back on. The stored ledger is never wiped
 * wholesale on the setting going off for the opposite reason — the goal
 * planner's and crafting plan's claims outlive a mistaken toggle.
 *
 * @param {string} ownerId - The owner
 * @returns {Promise<boolean>} Whether a write landed
 */
export async function release(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId === RELEASED_KEY) return false;
    try {
        const askedIn = await ensureLoaded();
        if (!isCurrent(askedIn)) return false;
        const ledger = record.get();
        if (!(ownerId in ledger)) return false;
        const now = Date.now();
        const at = releaseStamp(ledger, ownerId, now);
        delete ledger[ownerId];
        // Not just `delete`: a peer that has not released yet still holds this
        // claim, and the fold cannot tell a deletion from a claim it has never
        // seen. See {@link RELEASED_KEY}.
        tombstone(ledger, ownerId, at);
        sweepTombstones(ledger, now);
        notifyChanged();
        return await commit([ownerId]);
    } catch (error) {
        console.error('[InventoryReservations] Releasing failed:', error);
        return false;
    }
}

/**
 * Release every owner under `prefix` that is not on `liveIds` — an orphan sweep
 * for a consumer that can see its own full list of owners.
 *
 * The goal planner is the case: it replans from the whole goal list, so a
 * `goal:` owner missing from that list is a goal the player deleted, and its
 * claim must go with it.
 *
 * Like {@link release}, runs regardless of the setting: it only ever removes.
 *
 * @param {string} prefix - Owner-id prefix this consumer owns, e.g. `'goal:'`
 * @param {Iterable<string>} liveIds - Owner ids that still exist
 * @returns {Promise<number>} How many claims were dropped
 */
export async function releaseMissing(prefix, liveIds) {
    if (typeof prefix !== 'string' || !prefix) return 0;
    try {
        const askedIn = await ensureLoaded();
        if (!isCurrent(askedIn)) return 0;
        const live = new Set(liveIds || []);
        const ledger = record.get();
        const now = Date.now();
        const dropped = [];
        for (const id of Object.keys(ledger)) {
            if (id === RELEASED_KEY || !id.startsWith(prefix) || live.has(id)) continue;
            const at = releaseStamp(ledger, id, now);
            delete ledger[id];
            // Same reason as {@link release}: a deleted goal whose claim is
            // only deleted comes back from the first peer that has not replanned
            tombstone(ledger, id, at);
            dropped.push(id);
        }
        if (dropped.length) {
            sweepTombstones(ledger, now);
            notifyChanged();
            await commit(dropped);
        }
        return dropped.length;
    } catch (error) {
        console.error('[InventoryReservations] Orphan sweep failed:', error);
        return 0;
    }
}

/**
 * How many unenhanced-at-`enhancementLevel` copies are in the bag.
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @returns {number} Units held
 */
export function heldInInventory(itemHrid, enhancementLevel = 0) {
    const items = dataManager.getInventory?.();
    if (!Array.isArray(items)) return 0;
    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    let total = 0;
    for (const item of items) {
        if (item?.itemHrid !== itemHrid) continue;
        if (item.itemLocationHrid !== INVENTORY_LOCATION) continue;
        if ((item.enhancementLevel || 0) !== level) continue;
        total += item.count || 0;
    }
    return total;
}

/**
 * How much of each claim the action queue is already holding: units a queued step of a plan will use are the same
 * units the plan claimed, so a reader that takes both off its stock must take them once. A unit is credited to one
 * claim only (two plans sharing a queued step each still need their own), and as many are credited as can be: a
 * step two plans share goes to whichever plan has no other queued step to cover its claim.
 * @param {Array<{ownerId: string, count: number}>} claims - The claims a reader deducts, for one item and level
 * @param {Object<string, number>|null} queuedBy - Units of that item each queued action will use
 * @returns {Map<string, number>} Owner to the units of its claim the queue already holds
 */
function creditQueued(claims, queuedBy) {
    const credit = new Map();
    const steps = Object.entries(queuedBy || {}).filter(([, units]) => units > 0);
    if (!steps.length) return credit;

    const owners = claims.map(({ ownerId, count }) => ({
        ownerId,
        spare: count,
        steps: new Set(steps.map(([hrid]) => hrid).filter((hrid) => worksOn(ownerId, [hrid]))),
        from: new Map(),
    }));
    const give = (owner, hrid, units) => owner.from.set(hrid, (owner.from.get(hrid) || 0) + units);
    /** Place up to `units` of one step, moving another step's units to a different claim when that makes room */
    const place = (hrid, units, tried) => {
        for (const owner of owners) {
            if (tried.has(owner) || !owner.steps.has(hrid)) continue;
            tried.add(owner);
            if (owner.spare > 0) {
                const placed = Math.min(units, owner.spare);
                owner.spare -= placed;
                give(owner, hrid, placed);
                return placed;
            }
            for (const [other, held] of owner.from) {
                if (other === hrid || !(held > 0)) continue;
                const moved = place(other, Math.min(units, held), tried);
                if (!(moved > 0)) continue;
                give(owner, other, -moved);
                give(owner, hrid, moved);
                return moved;
            }
        }
        return 0;
    };
    for (const [hrid, units] of steps) {
        let left = units;
        while (left > 0) {
            const placed = place(hrid, left, new Set());
            if (!(placed > 0)) break;
            left -= placed;
        }
    }
    for (const owner of owners) {
        credit.set(
            owner.ownerId,
            [...owner.from.values()].reduce((sum, units) => sum + units, 0)
        );
    }
    return credit;
}

/**
 * Who else has claimed an item, and how much each of them claims.
 *
 * This is what a visibility line is built from: a shortfall that exists only
 * because another plan got there first is not a shortfall the player can
 * understand from the number alone.
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner, whose own claim never counts
 *   (several, when their claims are for the same work)
 * @param {string|Array<string>|null} [options.forAction] - The action (or actions) the asker is drawing for. A
 *   claim held for the same job is left out too: a plan that claimed what the bag holds for it would otherwise
 *   have the panel of its own craft ask the player to buy it again
 * @param {Object<string, number>|null} [options.queuedBy] - For a reader that also takes the action queue's inputs
 *   off its stock, and only then: units of this item each queued action will use. A claim's units that a queued step
 *   of its own plan will use are left out, or they would be deducted twice
 * @param {string|null} [options.enhancing] - The item on an enhancing panel: a goal's claim for enhancing it is
 *   not someone else's there, whether or not the goal planner is running
 * @returns {{total: number, byOwner: Array<{ownerId: string, label: string, count: number}>}}
 *   Claims by everyone else, largest first
 */
export function reservationDetail(
    itemHrid,
    enhancementLevel = 0,
    { excludeOwner = null, forAction = null, queuedBy = null, enhancing = null } = {}
) {
    if (!reservationsEnabled() || typeof itemHrid !== 'string') return { total: 0, byOwner: [] };

    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    const asking = [excludeOwner].flat();
    const drawnFor = [forAction].flat().filter(Boolean);
    const forCard = asking.some(isCard);
    const claims = [];

    for (const [ownerId, reservation] of Object.entries(allReservations())) {
        if (asking.includes(ownerId) || (enhancing && reservation?.enhances === enhancing)) continue;
        let count = 0;
        for (const line of reservation?.lines || []) {
            if (line?.itemHrid !== itemHrid || (line.enhancementLevel || 0) !== level) continue;
            count += Math.max(0, Number(line.count) || 0);
        }
        if (!(count > 0)) continue;
        // Two locked cards on one recipe each need their own: a card never reads another's claim as its own job's
        if (drawnFor.length && !(forCard && isCard(ownerId)) && worksOn(ownerId, drawnFor)) continue;
        claims.push({ ownerId, label: reservation.label || ownerId, count });
    }

    const credit = creditQueued(claims, queuedBy);
    const byOwner = claims
        .map((claim) => ({ ...claim, count: claim.count - (credit.get(claim.ownerId) || 0) }))
        .filter((claim) => claim.count > 0);
    const total = byOwner.reduce((sum, claim) => sum + claim.count, 0);
    byOwner.sort((a, b) => b.count - a.count);
    return { total, byOwner };
}

/**
 * How many units of an item everyone but `excludeOwner` has claimed.
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner
 * @param {string|Array<string>|null} [options.forAction] - See {@link reservationDetail}
 * @param {Object<string, number>|null} [options.queuedBy] - See {@link reservationDetail}
 * @returns {number} Units claimed elsewhere; zero while the feature is off
 */
export function reservedElsewhere(
    itemHrid,
    enhancementLevel = 0,
    { excludeOwner = null, forAction = null, queuedBy = null, enhancing = null } = {}
) {
    return reservationDetail(itemHrid, enhancementLevel, { excludeOwner, forAction, queuedBy, enhancing }).total;
}

/**
 * What is actually available to one owner: what is held, less everyone else's
 * claims, floored at zero.
 *
 * `held` is the seam that keeps this usable by consumers that count "held"
 * their own way — the action calculator adds bought-but-unclaimed market units,
 * the goal planner counts only the bag. Pass yours and the ledger only does the
 * subtracting; omit it and the bag is counted here.
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner, whose own claim is not deducted
 * @param {string|Array<string>|null} [options.forAction] - See {@link reservationDetail}
 * @param {Object<string, number>|null} [options.queuedBy] - See {@link reservationDetail}
 * @param {number} [options.held] - Units held, if the caller counts them itself
 * @returns {number} Units this owner may plan against
 */
export function effectiveInventory(
    itemHrid,
    enhancementLevel = 0,
    { excludeOwner = null, forAction = null, queuedBy = null, enhancing = null, held } = {}
) {
    const owned = held === undefined ? heldInInventory(itemHrid, enhancementLevel) : Math.max(0, Number(held) || 0);
    if (!reservationsEnabled()) return owned;
    return Math.max(
        0,
        owned - reservedElsewhere(itemHrid, enhancementLevel, { excludeOwner, forAction, queuedBy, enhancing })
    );
}

/**
 * Inventory rows with everyone else's claims already taken out of them, for a
 * consumer that works over the raw row list rather than item by item.
 *
 * Rows are returned in the order they arrived, with claimed counts reduced and
 * fully-claimed rows dropped; the array is a copy, so the caller cannot write
 * through it into `dataManager`'s inventory. Returned as-is while the feature
 * is off, which is what keeps such a consumer bit-for-bit unchanged.
 *
 * @param {Array<Object>} rows - Inventory rows from `dataManager.getInventory()`
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner
 * @param {string|Array<string>|null} [options.forAction] - See {@link reservationDetail}
 * @returns {Array<Object>} Rows the asking owner may plan against
 */
export function effectiveInventoryRows(rows, { excludeOwner = null, forAction = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    if (!reservationsEnabled()) return list;

    // What the others claim, read off the ledger once: a long bag against many goals was a pass per item
    const asking = [excludeOwner].flat();
    const drawnFor = [forAction].flat().filter(Boolean);
    // One budget per item+level, spent across however many rows carry it, so a
    // stack split over two rows is not decremented twice
    const budget = new Map();
    for (const [ownerId, reservation] of Object.entries(allReservations())) {
        if (asking.includes(ownerId) || (drawnFor.length && worksOn(ownerId, drawnFor))) continue;
        for (const line of reservation?.lines || []) {
            const key = `${line?.itemHrid}|${line?.enhancementLevel || 0}`;
            budget.set(key, (budget.get(key) || 0) + Math.max(0, Number(line?.count) || 0));
        }
    }
    const out = [];
    for (const row of list) {
        if (!row?.itemHrid) continue;
        const level = row.enhancementLevel || 0;
        const key = `${row.itemHrid}|${level}`;
        const claimed = budget.get(key) || 0;
        const count = row.count || 0;
        // A claim is on bag copies: a worn or listed copy can neither pay it nor be spent by a recipe, so it
        // passes through untouched and never uses up the budget. A row with no location is a bag row.
        if (row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION) {
            out.push(row);
            continue;
        }
        if (claimed <= 0) {
            out.push(row);
            continue;
        }
        const taken = Math.min(claimed, count);
        budget.set(key, claimed - taken);
        if (count - taken > 0) out.push({ ...row, count: count - taken });
    }
    return out;
}

/**
 * One line naming who has claimed an item, and how much of it they hold.
 *
 * Empty string when nothing else has claimed it, so a caller can append it
 * unconditionally. Says nothing about a shortfall: a caller whose requirement
 * is at a different scale from the bag (a per-unit plan beside a whole-run
 * bill) can state the claim honestly without inventing a figure to put beside
 * it. {@link shortfallNote} is this line with such a figure, for the callers
 * that genuinely have one.
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner
 * @param {string|Array<string>|null} [options.forAction] - See {@link reservationDetail}
 * @param {Object<string, number>|null} [options.queuedBy] - See {@link reservationDetail}
 * @returns {string} e.g. `300 reserved by "Goal: Cheese sword"`
 */
export function reservationNote(
    itemHrid,
    enhancementLevel = 0,
    { excludeOwner = null, forAction = null, queuedBy = null, enhancing = null } = {}
) {
    const { total, byOwner } = reservationDetail(itemHrid, enhancementLevel, {
        excludeOwner,
        forAction,
        queuedBy,
        enhancing,
    });
    if (!(total > 0) || !byOwner.length) return '';

    const [largest, ...rest] = byOwner;
    // Named individually up to two claimants; past that the list is longer than
    // the fact it is explaining
    let who = `"${largest.label}"`;
    if (rest.length === 1) who += ` and "${rest[0].label}"`;
    else if (rest.length > 1) who += ` and ${rest.length} other plans`;

    return `${total.toLocaleString()} reserved by ${who}`;
}

/**
 * One line saying why a shortfall exists that the bag does not explain.
 *
 * Empty string when nothing else has claimed the item, so a caller can append
 * it unconditionally.
 *
 * @param {number} short - The shortfall being reported
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel] - Which copy
 * @param {Object} [options]
 * @param {string|Array<string>|null} [options.excludeOwner] - The asking owner
 * @param {string|Array<string>|null} [options.forAction] - See {@link reservationDetail}
 * @param {Object<string, number>|null} [options.queuedBy] - See {@link reservationDetail}
 * @returns {string} e.g. `120 short — 300 reserved by "Goal: Cheese sword"`
 */
export function shortfallNote(
    short,
    itemHrid,
    enhancementLevel = 0,
    { excludeOwner = null, forAction = null, queuedBy = null, enhancing = null } = {}
) {
    const note = reservationNote(itemHrid, enhancementLevel, { excludeOwner, forAction, queuedBy, enhancing });
    if (!note) return '';
    return `${Math.max(0, Math.floor(Number(short) || 0)).toLocaleString()} short — ${note}`;
}

/**
 * Test-only: forget the ledger in memory and whose it was.
 * @returns {void}
 */
export function _resetReservations() {
    generation += 1;
    record.reset();
    claimActions.clear();
    putBack.clear();
    owner = null;
    loading = null;
    notifyChanged();
}

/**
 * Read the ledger back if this is the first thing this session to want it.
 * @returns {Promise<void>}
 */
export async function ensureReservationsLoaded() {
    if (!reservationsEnabled()) return;
    await ensureLoaded();
}

/**
 * Whether the ledger can be trusted to be read: the feature is off (nothing is claimed) or a readable load has
 * completed. A caller that must not act on an empty-because-unread ledger awaits {@link ensureReservationsLoaded}
 * and then asks this.
 * @returns {boolean}
 */
export function reservationsReadable() {
    if (!reservationsEnabled()) return true;
    claim();
    return record.isLoaded();
}

/*
 * The render paths that ask what is available cannot await a load, and the
 * first of them can run before anything has reserved anything — so a page that
 * had claims stored would spend its first seconds planning as though it had
 * none. Settings are what say whether the ledger is even on, so the read is
 * hung off the moment they land, and off the switch being turned on later.
 * Both are optional so a test double that is only `getSetting` still works.
 */
config.onSettingsLoaded?.(() => {
    if (reservationsEnabled()) ensureLoaded().catch(() => {});
});
config.onSettingChange?.(RESERVATIONS_SETTING, (on) => {
    if (on) ensureLoaded().catch(() => {});
    else _resetReservations();
});

/*
 * A switch moves the whole ledger: the arriving character's claims are in their
 * own record and the departing character's are none of their business. Nothing
 * else announces it — every entry point notices lazily, in `claim()` — and the
 * paths that ask what is available cannot await, so without this the arriving
 * character plans against an EMPTY ledger (every claim invisible, every plan
 * reporting stock another plan has taken) until the next write happens to load
 * it. Reading it here also bumps the record's generation at the moment of the
 * switch, which is what makes a save queued by the departing character stand
 * down instead of landing under the arriving character's key.
 *
 * `character_switched` rather than `character_switching`: the id has moved by
 * then, so the read is of the arriving character's record, and a release the
 * departing character's teardown started still ran against theirs.
 */
dataManager.on?.('character_switched', () => {
    if (reservationsEnabled()) ensureLoaded().catch(() => {});
    else _resetReservations();
});

/** @returns {Promise<*>} The pending writes, for tests and shutdown */
export async function flushReservationWrites() {
    await Promise.allSettled([...writing]);
    return record.flushed();
}

export default {
    RESERVATIONS_KEY,
    RESERVATIONS_SETTING,
    RESERVATION_TTL_MS,
    RELEASED_KEY,
    onReservationsChanged,
    reservationsEnabled,
    loadReservations,
    ensureReservationsLoaded,
    allReservations,
    reserve,
    reserveMany,
    release,
    releaseMissing,
    heldInInventory,
    reservationDetail,
    reservedElsewhere,
    effectiveInventory,
    effectiveInventoryRows,
    reservationNote,
    shortfallNote,
    mergeReservations,
};
