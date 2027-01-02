/**
 * Custom Inventory Tabs — Data Module
 * Manages tab configuration storage and CRUD operations.
 * All mutating helpers return new objects (never mutate in place).
 */

import { serverNow } from '../../../core/server-clock.js';
import storage from '../../../core/storage.js';
import { stampAfter } from '../../../utils/deletion-tombstones.js';
import { createCuratedRecord } from '../../../utils/persisted-record.js';
import { registerSyncMerge } from '../../../utils/sync-merge-registry.js';
import { stableStringify } from '../../../utils/stable-stringify.js';
import { otherBeltHrid, resolveStoredHrid } from '../../../utils/talisman-belt-aliases.js';

const STORAGE_KEY = 'inventoryTabs_config';
const STORE = 'settings';

/** The mark that fills a tab with the gear the loadouts wear (`custom-tabs-loadout-mark.js`) */
export const LOADOUT_RULE_ID = 'loadouts';
const CONFIG_VERSION = 1;

export const LINEBREAK_HRID = '__linebreak__';

/**
 * How long a deletion is remembered.
 *
 * The sync-merge registration below explains why the union has to keep
 * everything either side has: without time information a pull cannot tell a
 * tab the other device has not seen yet from one this device deleted, so it
 * keeps both. A tombstone supplies exactly that missing fact, and only needs
 * to outlive the slowest device's catch-up - a month of not opening the game
 * on the other device is well past the point where reviving a stale tab is
 * the worse outcome than carrying the record forever.
 */
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How many item deletions are remembered at once, across every tab.
 *
 * Item tombstones outnumber tab ones by roughly the number of items a tab
 * holds, and they all live inside the ONE settings key this config occupies -
 * the store's key-count budget (`STORE_KEY_BUDGETS.settings`, 500 keys) is
 * untouched by them, so the number to watch is bytes in that record, not keys.
 * One entry is an hrid and a millisecond stamp, about 55 bytes of JSON
 * (`"/items/azure_alembic+5":1757000000000,`) plus ~40 bytes once per tab for
 * the uuid bucket key. 500 entries is therefore ~30 KB - the same order as a
 * heavily used config's own tab list, and small against any quota - while
 * 30 days of unbounded deleting is bounded by nothing at all. Oldest entries
 * are evicted first: the newest deletion is the one a peer has least likely
 * seen yet, and an evicted tombstone degrades to the old behaviour for that
 * one item (a peer that still carries it revives it), never to data loss.
 */
export const MAX_ITEM_TOMBSTONES = 500;

/**
 * Generate a unique ID
 * @returns {string}
 */
export function makeId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    // Fallback for older browsers
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

/**
 * Build the character-scoped storage key
 * @param {string} characterId
 * @returns {string}
 */
function getStorageKey(characterId) {
    return `${characterId}_${STORAGE_KEY}`;
}

/**
 * Return a blank config
 * @returns {Object}
 */
function defaultConfig() {
    return { version: CONFIG_VERSION, tabs: [], selectedTabId: null };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * A tab's modification stamp, treating an unstamped tab as beginning-of-time.
 * @param {Object} tab
 * @returns {number}
 */
function stampOf(tab) {
    const at = Number(tab?.updatedAt);
    return Number.isFinite(at) ? at : 0;
}

/**
 * When a tab's ITEM LIST last changed: the later of `updatedAt` and `itemsUpdatedAt`.
 *
 * `itemsUpdatedAt` dates item-list changes alone. The loadout paths (a binding sync, an orphaned binding cleanup, an
 * enhancement-level swap) set only it, since they run on their own on every device and an `updatedAt` from them
 * would let that automatic sync win the tab's name and color over a rename made elsewhere. Without any stamp, their
 * re-adds were invisible to `foldItemList` and lost to a peer's older tombstones. A record from before the field
 * reads 0 here and falls back to `updatedAt`. Unstamped on both is 0, as `stampOf`.
 * @param {Object} tab
 * @returns {number}
 */
function itemsStampOf(tab) {
    const at = Number(tab?.itemsUpdatedAt);
    return Math.max(stampOf(tab), Number.isFinite(at) ? at : 0);
}

/** A tab's own fields: what `ownStampOf` dates, alongside the order of its children */
const OWN_FIELDS = [
    'name',
    'color',
    'transmuteButton',
    'alchemySort',
    'sellButton',
    'openLootButton',
    'readBooksButton',
];

/** @returns {boolean} Whether this is a rule id a tab can store: lowercase letters and dashes, 1 to 32 */
export const isRuleId = (id) => typeof id === 'string' && /^[a-z-]{1,32}$/.test(id);

/**
 * When a tab's OWN fields last changed: its name, its color and the order of its children.
 *
 * `updatedAt` dates every edit to a tab and to any tab under it, since an edit to a nested tab still stamps each
 * ancestor (`_stampNode`). Judged by it alone, a parent renamed on one device lost to any later edit of one of its
 * children on the other. `ownUpdatedAt` dates the own fields alone, so the two merge independently
 * (`mergeSubtree`).
 *
 * It counts only while `ownStampBase` still equals `updatedAt`: this build writes both with every stamp, so a
 * mismatch means something that does not know the field (an older build, the upstream script sharing the key)
 * stamped the tab since, maybe for a rename, and the tab falls back to `updatedAt` as before. A record without
 * the fields reads the same way, so it merges exactly as it always did.
 * @param {Object} tab
 * @returns {number}
 */
function ownStampOf(tab) {
    const at = stampOf(tab);
    const own = Number(tab?.ownUpdatedAt);
    const base = Number(tab?.ownStampBase);
    if (tab?.ownUpdatedAt == null || tab?.ownStampBase == null) return at;
    if (!Number.isFinite(own) || !Number.isFinite(base) || base !== at || own > at) return at;
    return own;
}

/**
 * When a tab's ITEM ORDER was last edited, for the merge to take the order and line breaks from.
 *
 * An edit that leaves the item list alone (a header switch, a rename or color, anything to its subtabs) dates the
 * tab (`updatedAt`, so the edit is taken everywhere) without touching its items, so it
 * keeps the order's earlier date in `itemOrderAt`. As the own stamp, it counts only while `itemOrderBase` still
 * equals `updatedAt`: a later stamp by anything else (an order edit, which drops both fields, or an older build)
 * makes `updatedAt` the date again, as for a record without them.
 * @param {Object} tab
 * @returns {number}
 */
function orderStampOf(tab) {
    const at = stampOf(tab);
    const order = Number(tab?.itemOrderAt);
    if (tab?.itemOrderAt == null || tab?.itemOrderBase == null) return at;
    if (!Number.isFinite(order) || Number(tab.itemOrderBase) !== at || order > at) return at;
    return order;
}

/**
 * Date a tab's item list (mutates the tab), later than any stamp it already holds.
 *
 * A stamp written on a fast clock before the server clock was known can sit ahead of `at`; stamping `at` over
 * it (or leaving it) would date this edit before an earlier one, so a peer's copy of the old edit would win.
 * @param {Object} tab
 * @param {number} at
 */
export function stampItems(tab, at) {
    if (!tab || typeof tab !== 'object') return;
    const held = Number(tab.itemsUpdatedAt);
    // Level with `at` is the same instant (a removal's tombstone already dated it); only a stamp ahead is stepped past
    tab.itemsUpdatedAt = held > at ? stampAfter([held], at) : Math.max(held || 0, at);
}

/**
 * A config's deletion tombstones (`tabId → when`), absent map included.
 * @param {Object} config
 * @returns {Object<string, number>}
 */
function tombstonesOf(config) {
    const removed = config?.removed;
    return removed && typeof removed === 'object' ? removed : {};
}

/**
 * Union two tombstone maps, the later deletion winning per id.
 * @param {Object} a
 * @param {Object} b
 * @returns {Object<string, number>}
 */
function unionTombstones(a, b) {
    const out = {};
    for (const [id, at] of Object.entries(a)) out[id] = Number(at) || 0;
    for (const [id, at] of Object.entries(b)) {
        const when = Number(at) || 0;
        if (!(id in out) || when > out[id]) out[id] = when;
    }
    return out;
}

/**
 * A config's Clear All records (`opId → { at, ids, prior }`), malformed entries dropped.
 *
 * A record is one Clear All, written once by `clearAllTabs` and never edited:
 * every copy of a tab named in `ids` whose stamp is below `at` is deleted by it.
 * It names ids, never a time range, so a tab the clearing device did not know
 * about is untouched however the clocks disagree. `prior` is the subset of
 * `ids` that was already tombstoned when the clear ran; those were not taken by
 * the clear, so a revived ancestor must not bring them back (`applyClears`).
 * Records written before `prior` existed have none and read as all-live.
 * @param {Object} config
 * @returns {Object<string, {at: number, ids: string[], prior: string[]}>}
 */
function clearRecordsOf(config) {
    const records = config?.clearedAll;
    if (!records || typeof records !== 'object') return {};
    const out = {};
    for (const [opId, record] of Object.entries(records)) {
        const at = Number(record?.at);
        if (!Number.isFinite(at) || !Array.isArray(record?.ids)) continue;
        const named = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
        out[opId] = { at, ids: named(record.ids), prior: named(record.prior) };
    }
    return out;
}

/**
 * Union two Clear All record maps by operation id. Records are immutable, so
 * the same id on both sides is the same record; ours is kept.
 * @param {Object} a
 * @param {Object} b
 * @returns {Object<string, {at: number, ids: string[], prior: string[]}>}
 */
function unionClearRecords(a, b) {
    return { ...a, ...b };
}

/**
 * The Clear All deletion time per tab id, the latest record naming it winning.
 * @param {Object<string, {at: number, ids: string[]}>} records
 * @returns {Map<string, number>}
 */
function clearTimesOf(records) {
    const times = new Map();
    for (const { at, ids } of Object.values(records)) {
        for (const id of ids) if (!(times.get(id) >= at)) times.set(id, at);
    }
    return times;
}

/**
 * The Clear All time per tab id that a record names as already deleted before
 * it ran (`prior`), the latest record winning.
 * @param {Object<string, {at: number, prior: string[]}>} records
 * @returns {Map<string, number>}
 */
function priorTimesOf(records) {
    const times = new Map();
    for (const { at, prior } of Object.values(records)) {
        for (const id of prior) if (!(times.get(id) >= at)) times.set(id, at);
    }
    return times;
}

/**
 * Apply Clear All records to a subtree: drop every copy stamped before the
 * clear that named it. Mirrors `applyTombstones` in one respect - a surviving
 * ancestor (edited after the clear) brings back the descendants that same
 * clear took with it - and departs from it in another: an UNSTAMPED tab is
 * deleted too. The tombstone path spares unstamped tabs because a tombstone
 * cannot tell a legacy tab from a stale one; a record names exactly the ids
 * the player cleared, and sparing them would let the read-back fold of the
 * pre-clear copy undo a Clear All of a legacy layout on its first save.
 *
 * A `prior` id (already tombstoned when the clear ran) is judged on its own
 * stamp alone: the revival rule exists for tabs the clear took together with
 * their parent, and a tab deleted before the clear was never part of that.
 * Dropping it here also leaves its older tombstone untouched, since
 * `applyTombstones` never sees the tab.
 * @param {Object} tab
 * @param {Map<string, number>} clearAt
 * @param {Map<string, number>} priorAt
 * @param {number} [revivedAt] - Clear an ancestor survived
 * @returns {Object|null}
 */
function applyClears(tab, clearAt, priorAt, revivedAt = -1) {
    if (!tab || typeof tab !== 'object') return null;
    const before = priorAt.get(tab.id);
    if (before !== undefined && stampOf(tab) < before) return null;
    const at = clearAt.get(tab.id);
    let revived = revivedAt;
    if (at !== undefined) {
        if (stampOf(tab) >= at || at <= revivedAt) {
            if (at > revived) revived = at;
        } else return null;
    }
    const children = Array.isArray(tab.children) ? tab.children : null;
    if (!children || children.length === 0) return tab;
    const kept = children.map((child) => applyClears(child, clearAt, priorAt, revived)).filter(Boolean);
    if (kept.length === children.length && kept.every((child, i) => child === children[i])) return tab;
    return { ...tab, children: kept };
}

/**
 * A config's item-deletion tombstones (`tabId -> itemHrid -> when`), absent
 * map included. Buckets are per tab because that is the scope an item lives
 * in: the same hrid removed from one tab and kept in another is two facts.
 * @param {Object} config
 * @returns {Object<string, Object<string, number>>}
 */
function itemGravesOf(config) {
    const graves = config?.removedItems;
    return graves && typeof graves === 'object' ? graves : {};
}

/**
 * Union two item-tombstone maps, the later deletion winning per (tab, item).
 * Buckets are rebuilt rather than shared, so the caller may clear entries out
 * of the result without reaching into either input.
 * @param {Object} a
 * @param {Object} b
 * @returns {Object<string, Object<string, number>>}
 */
function unionItemGraves(a, b) {
    const out = {};
    for (const source of [a, b]) {
        for (const [tabId, bucket] of Object.entries(source)) {
            if (!bucket || typeof bucket !== 'object') continue;
            const into = out[tabId] || (out[tabId] = {});
            for (const [hrid, at] of Object.entries(bucket)) {
                const when = Number(at) || 0;
                if (!(hrid in into) || when > into[hrid]) into[hrid] = when;
            }
        }
    }
    for (const [tabId, bucket] of Object.entries(out)) {
        if (Object.keys(bucket).length === 0) delete out[tabId];
    }
    return out;
}

/**
 * Hold the item-tombstone map to `MAX_ITEM_TOMBSTONES` entries, newest kept.
 * @param {Object} graves
 * @param {number} [max]
 * @returns {Object} The map, a new one only if something had to go
 */
function capItemGraves(graves, max = MAX_ITEM_TOMBSTONES) {
    const flat = [];
    for (const [tabId, bucket] of Object.entries(graves)) {
        for (const [hrid, at] of Object.entries(bucket)) flat.push([tabId, hrid, Number(at) || 0]);
    }
    if (flat.length <= max) return graves;
    flat.sort((one, two) => two[2] - one[2]);
    const out = {};
    for (const [tabId, hrid, at] of flat.slice(0, max)) {
        const into = out[tabId] || (out[tabId] = {});
        into[hrid] = at;
    }
    return out;
}

/**
 * Fold one tab's item list against the rival copy of the same tab.
 *
 * Items are a COLLECTION the user builds an entry at a time, not a property of
 * the tab, so resolving them by the tab's `updatedAt` the way a rename is
 * resolved loses one device's addition whenever the other device touched the
 * same tab later. They are unioned instead - the winner's list in the winner's
 * order, then whatever only the loser has, appended - and item tombstones
 * supply the fact a bare union lacks: which absences are deletions.
 *
 * A tombstone is judged per COPY, exactly as `applyTombstones` judges a tab's:
 * a copy that still holds the item and was stamped at or after the deletion is
 * evidence the deletion is stale news (the item was re-added, or the tombstone
 * predates this copy's whole history), so the item survives and the tombstone
 * is cleared. An UNSTAMPED copy is never deleted from, for the same reason an
 * unstamped tab is not: the ordering is unknowable and a hand-built list is the
 * wrong thing to guess about. The one case this deliberately gives up on is a
 * deletion CONCURRENT with an unrelated edit to the same tab on the other
 * device - that copy's stamp outlives the deletion though it never saw it, and
 * the item comes back. Reviving one item costs a click; a fold that loses one
 * costs the user something they cannot see is gone.
 *
 * Every stamp here is the copy's ITEMS stamp (`itemsStampOf`), so an item-list
 * change the loadout paths made without touching `updatedAt` still counts.
 *
 * Line breaks are exempt from all of it: they are positional decoration, may
 * repeat, and so have no identity to key a tombstone or a de-duplication by.
 * The winner's line-break layout is the one that survives.
 * @param {Object} winner - The copy whose fields and order win
 * @param {Object} loser
 * @param {Object<string, number>|undefined} graves - This tab's tombstones
 * @param {Array<Array<string>>} cleared - Appended to: [tabId, hrid] to forget
 * @returns {Array<string>} The merged list (the winner's own array if unchanged)
 */
function foldItemList(winner, loser, graves, cleared) {
    const mine = Array.isArray(winner.items) ? winner.items : [];
    const theirs = Array.isArray(loser.items) ? loser.items : [];
    const union = [...mine];
    const seen = new Set(mine);
    for (const hrid of theirs) {
        if (typeof hrid !== 'string' || hrid === LINEBREAK_HRID || seen.has(hrid)) continue;
        seen.add(hrid);
        union.push(hrid);
    }
    const unioned = union.length === mine.length ? mine : union;
    if (!graves || Object.keys(graves).length === 0) return unioned;

    const revived = [];
    // Deletions a copy in this fold made itself: see the cap below
    const proven = new Set();
    const kept = union.filter((hrid) => {
        const at = graves[hrid];
        if (at === undefined || hrid === LINEBREAK_HRID) return true;
        const holding = [];
        const lacking = [];
        (mine.includes(hrid) ? holding : lacking).push(itemsStampOf(winner));
        (theirs.includes(hrid) ? holding : lacking).push(itemsStampOf(loser));
        if (!holding.some((stamp) => stamp === 0 || at <= stamp)) {
            if (lacking.some((stamp) => stamp !== 0 && stamp >= at)) proven.add(hrid);
            return false;
        }
        revived.push(hrid);
        return true;
    });
    const sameAsMine = (list) =>
        list.length === mine.length && list.every((hrid, i) => hrid === mine[i]) ? mine : list;

    // The mass-delete cap, per tab: a tab's item list is a curated list of its
    // own, and "most of this tab emptied itself on a load" is the same accident
    // as "most of my tabs vanished". Refused whole rather than partly, for the
    // same reason - a half-applied fold is a list the user cannot reason about
    // - and the tombstones stay in the map un-applied, so a real bulk clear-out
    // still wins once the surviving copy carries a stamp that proves it came
    // after. The threshold is the tab one: more than two items AND more than
    // half, since a two-item list has no majority worth protecting.
    //
    // A PROVEN deletion is outside it: one where a copy in this fold that lacks
    // the item was stamped at or after its tombstone. Every helper that takes an
    // item out of a tab writes the tombstone and the tab's stamp at the same
    // instant, so that copy is the one that made the removal, not a record
    // asserting one for a copy it never held. Capping those undid every bulk move
    // out of a tab (three items moved out of six came back on the next sync, and
    // sat in both tabs). The cap judges only the rest - tombstones no lacking
    // copy backs - against what is left once the proven ones are gone, as the
    // Clear All records are kept out of the tab cap. An unstamped lacking copy
    // proves nothing.
    const provenEntries = proven.size > 0 ? union.filter((hrid) => proven.has(hrid)).length : 0;
    const dropped = union.length - kept.length - provenEntries;
    const real = union.filter((hrid) => hrid !== LINEBREAK_HRID).length - provenEntries;
    if (dropped > 2 && dropped * 2 > real) {
        console.warn(
            `[CustomTabs] Refusing a fold that would delete ${dropped} of ${real} items from tab ` +
                `"${winner.name ?? winner.id}" at once; keeping every item and holding the item ` +
                'tombstones back un-applied.'
        );
        return proven.size > 0 ? sameAsMine(union.filter((hrid) => !proven.has(hrid))) : unioned;
    }
    for (const hrid of revived) cleared.push([winner.id, hrid]);
    return sameAsMine(kept);
}

/**
 * What a marked tab holds beside `rule`, its first mark: `ruleMore` is `{at, also, picks}`. It counts only while `at`
 * is the tab's `ruleAt`: a build that does not know it changes `rule` and `ruleAt` and leaves it behind, and that
 * later choice stands.
 * @returns {?Object}
 */
function ruleMoreOf(tab) {
    const more = tab?.ruleMore;
    return more && typeof more === 'object' && Number(more.at) === (Number(tab.ruleAt) || 0) ? more : null;
}

/** @returns {string[]} The ids of the marks that fill a tab, `rule` first; none for a tab of picks alone */
export function marksOf(tab) {
    if (typeof tab?.rule !== 'string' || tab.rule === '') return [];
    const also = ruleMoreOf(tab)?.also;
    const more = Array.isArray(also) ? also.filter((id) => typeof id === 'string' && id !== '') : [];
    return [...new Set([tab.rule, ...more])];
}

/** @returns {boolean} Whether the player's picked items are in the tab: always with no mark, else when ticked */
export function picksShown(tab) {
    return marksOf(tab).length === 0 || ruleMoreOf(tab)?.picks === true;
}

/**
 * Which of two copies of a tab has the later word on its rule, by `ruleAt` alone (set and clear both write it); equal
 * dates, which only a hand-made record or two devices in one millisecond have, are told apart by the rule id.
 *
 * The rule is not one of the OWN_FIELDS: a build that does not know it copies those, and their date, from one copy
 * onto another and leaves the rule behind, so their date says nothing about the rule beside it. `rule` and `ruleAt`
 * are both unknown to such a build and so never come apart.
 * @returns {?Object} The copy whose rule stands, or null where the two agree
 */
function ruleWinner(a, b) {
    const [atA, atB] = [Number(a.ruleAt) || 0, Number(b.ruleAt) || 0];
    const [ruleA, ruleB] = [a.rule ?? '', b.rule ?? ''];
    // At one date and rule, the copy holding the extras of it wins over one an older build stripped them from
    const more = (tab) => (ruleMoreOf(tab) ? JSON.stringify([marksOf(tab), picksShown(tab)]) : '');
    const [moreA, moreB] = [more(a), more(b)];
    if (atA === atB && ruleA === ruleB && moreA === moreB) return null;
    if (atA !== atB) return atA > atB ? a : b;
    if (ruleA !== ruleB) return ruleA > ruleB ? a : b;
    return moreA > moreB ? a : b;
}

/**
 * Merge two copies of one top-level subtree, tab by tab.
 *
 * Each tab's own fields (name, color) and the order of its children come from
 * the copy whose own fields changed last (`ownStampOf`), the `winner` side on a
 * tie, so a rename made on one device survives a sibling, or a child of the same
 * tab, edited later on the other. Everything else (the open state, bindings)
 * follows the newer copy by `updatedAt`, except the rule (`ruleWinner`). ITEMS are folded from both copies
 * (`foldItemList`). CHILDREN are unioned by id: the children in the own-newer
 * copy's order, then any child only the other copy has, appended in its order
 * with its whole subtree. A child only one side has
 * is either new there or deleted on the other side; this cannot tell which, so
 * it keeps it and leaves the deletion to the tombstones and removal records
 * `mergeConfigs` applies to the result. Keeping the newer copy's children whole
 * instead dropped a nested tab created on the device that edited its root
 * earlier.
 *
 * Pairing is by id across the whole subtree, and a child is appended only when
 * its id appears nowhere in the copy it is missing from, so a tab never shows up
 * twice. No helper moves a tab between parents, so that guard is for a record
 * written by something else.
 * @param {Object} winner - The root copy with the newer stamp (ours on a tie)
 * @param {Object} loser
 * @param {Object} graves - The config-level item-tombstone map
 * @param {Array<Array<string>>} cleared - Appended to: [tabId, hrid] to forget
 * @returns {Object} The winner, a new copy only where something actually changed
 */
function mergeSubtree(winner, loser, graves, cleared) {
    const index = (tabs, byId) => {
        for (const node of Array.isArray(tabs) ? tabs : []) {
            if (node && typeof node === 'object' && node.id != null && !byId.has(node.id)) byId.set(node.id, node);
            index(node?.children, byId);
        }
        return byId;
    };
    const winnerById = index([winner], new Map());
    const loserById = index([loser], new Map());
    const isNode = (node) => node && typeof node === 'object' && node.id != null;

    // `w` is the copy from the winner's tree, `l` its rival from the loser's (either may be the newer)
    const mergeNode = (w, l) => {
        if (!l || l === w) return w;
        const [newer, older] = stampOf(l) > stampOf(w) ? [l, w] : [w, l];
        // The own fields and the child order follow the copy whose own fields changed last (`ownStampOf`); for a
        // record without the own stamp that is the newer copy, as before
        const ownNewer = ownStampOf(l) > ownStampOf(w) ? l : w;
        // The item order and line breaks follow the last edit of the list, which a header switch is not
        const orderNewer = orderStampOf(older) > orderStampOf(newer) ? older : newer;
        const orderMoved = orderNewer !== newer;
        const items = foldItemList(orderNewer, orderMoved ? newer : older, graves[newer.id], cleared);

        const ownKids = Array.isArray(w.children) ? w.children : [];
        const rivalKids = Array.isArray(l.children) ? l.children : [];
        const mergedOwn = ownKids.map((child) => (isNode(child) ? mergeNode(child, loserById.get(child.id)) : child));
        const mergedById = new Map();
        ownKids.forEach((child, i) => {
            if (isNode(child)) mergedById.set(child.id, mergedOwn[i]);
        });
        // A rival child the winner's tree holds nowhere: new on that side, or deleted on this one (judged later)
        const rivalOnly = rivalKids.filter((child) => isNode(child) && !winnerById.has(child.id));
        // An own child the loser's tree holds nowhere is kept where it is; one it holds is paired above
        let children;
        if (ownNewer === w) children = [...mergedOwn, ...rivalOnly];
        else {
            const placed = new Set();
            children = [];
            for (const child of rivalKids) {
                if (!isNode(child)) continue;
                if (mergedById.has(child.id)) {
                    children.push(mergedById.get(child.id));
                    placed.add(child.id);
                } else if (!winnerById.has(child.id)) children.push(child);
            }
            for (const [i, child] of ownKids.entries()) {
                if (!isNode(child)) children.push(mergedOwn[i]);
                else if (!placed.has(child.id)) children.push(mergedOwn[i]);
            }
        }

        // The item list is folded from both copies, so its date is the later of the two
        const olderItemsAt = Number(older.itemsUpdatedAt);
        const itemsAtChanged = Number.isFinite(olderItemsAt) && !(Number(newer.itemsUpdatedAt) >= olderItemsAt);
        const newerKids = Array.isArray(newer.children) ? newer.children : null;
        const childrenChanged =
            !newerKids || children.length !== newerKids.length || children.some((child, i) => child !== newerKids[i]);
        const keepChildren = !newerKids && children.length === 0;
        const ownMoved = ownNewer !== newer;
        const ruled = ruleWinner(w, l);
        const ruleMoved = ruled !== null && ruled !== newer;
        // The copy without the standing rule is no older, so a build that does not know `rule` would keep its own on
        // that tie and upload it again for good. 1 ms past it, never by the clock: every device computes the same
        // record, and the older build takes it whole
        const outdate = ruled !== null && stampOf(ruled === w ? l : w) >= stampOf(ruled);
        if (
            !ruleMoved &&
            !outdate &&
            items === newer.items &&
            (keepChildren || !childrenChanged) &&
            !itemsAtChanged &&
            !ownMoved &&
            !orderMoved
        ) {
            return newer;
        }
        const next = { ...newer };
        if (items !== newer.items) next.items = items;
        if (!keepChildren && childrenChanged) next.children = children;
        if (itemsAtChanged) next.itemsUpdatedAt = olderItemsAt;
        if (ruleMoved) {
            for (const field of ['rule', 'ruleAt', 'ruleMore']) {
                if (Object.hasOwn(ruled, field)) next[field] = ruled[field];
                else delete next[field];
            }
        }
        if (outdate) next.updatedAt = stampOf(newer) + 1;
        // Both dates below count only beside the `updatedAt` they were written with
        if (orderMoved || outdate) {
            next.itemOrderAt = orderStampOf(orderNewer);
            next.itemOrderBase = stampOf(next);
        }
        if (ownMoved) {
            // The other copy's own fields, dated by their own stamp, under the newer copy's `updatedAt`
            for (const field of OWN_FIELDS) {
                if (Object.hasOwn(ownNewer, field)) next[field] = ownNewer[field];
                else delete next[field];
            }
        }
        if (ownMoved || outdate) {
            next.ownUpdatedAt = ownStampOf(ownNewer);
            next.ownStampBase = stampOf(next);
        }
        return next;
    };
    return mergeNode(winner, loser);
}

/**
 * Drop every tab in a subtree whose id was deleted after that copy was last
 * touched, and clear the tombstone of every tab that survives it (the tab was
 * re-created or edited after the deletion, so the deletion is stale news).
 *
 * Applied through the whole tree, not just the top level: `removeTab` takes a
 * subtree with it, so a nested id can be tombstoned while its root survives.
 *
 * An UNSTAMPED tab is never deleted by a tombstone. `stampOf` answers 0 for
 * every tab written before stamps existed (pre-3.22.0), and a tombstone's
 * `deletedAt` is a Date.now()-scale number, so the plain comparison made ANY
 * tombstone beat EVERY legacy tab — and this runs at LOAD, not only on sync, so
 * a stored `removed` map naming legacy tabs pruned them off disk on the next
 * page load. When the stamp is 0 the ordering is genuinely unknowable, and for
 * a list the user authored by hand the safe answer is to keep the tab and drop
 * the tombstone: reviving one deleted tab costs a second click, losing a
 * curated tree costs an evening.
 *
 * A REVIVED SUBTREE comes back whole. `removeTab` tombstones the root and every
 * descendant at the same instant, so when the root's tombstone turns out to be
 * stale news — the other device edited the subtree after the deletion — every
 * descendant tombstone from that same removal is stale news too. Comparing each
 * descendant against its own stamp instead resurrected the root carrying only
 * the children that happened to be edited and silently dropped the untouched
 * siblings, which is the one outcome worse than either "deleted" or "kept".
 * `revivedAt` carries the cleared ancestor's `deletedAt` down: a descendant
 * tombstone no newer than it belongs to the removal that was just undone, while
 * a NEWER one is an independent later deletion and still applies.
 * @param {Object} tab
 * @param {Object<string, number>} removed - Mutated: surviving ids are cleared
 * @param {number} [revivedAt] - Deletion an ancestor was just revived from
 * @returns {Object|null} The tab (a new copy only if a descendant was dropped)
 */
function applyTombstones(tab, removed, revivedAt = -1) {
    if (!tab || typeof tab !== 'object') return null;
    const deletedAt = removed[tab.id];
    let revived = revivedAt;
    if (deletedAt !== undefined) {
        if (stampOf(tab) === 0 || deletedAt <= stampOf(tab) || deletedAt <= revivedAt) {
            delete removed[tab.id];
            if (deletedAt > revived) revived = deletedAt;
        } else return null;
    }
    const children = Array.isArray(tab.children) ? tab.children : null;
    if (!children || children.length === 0) return tab;
    const kept = children.map((child) => applyTombstones(child, removed, revived)).filter(Boolean);
    if (kept.length === children.length && kept.every((child, i) => child === children[i])) return tab;
    return { ...tab, children: kept };
}

/**
 * Every tab in a tree, nested ones included.
 * @param {Array} tabs
 * @returns {number}
 */
function _countTabs(tabs) {
    let n = 0;
    for (const tab of tabs) {
        if (!tab || typeof tab !== 'object') continue;
        n += 1;
        if (Array.isArray(tab.children)) n += _countTabs(tab.children);
    }
    return n;
}

/**
 * Depth-first: does any tab in this tree carry the id?
 * @param {Array} tabs
 * @param {string} id
 * @returns {boolean}
 */
function _treeHasId(tabs, id) {
    for (const tab of tabs) {
        if (tab?.id === id) return true;
        if (Array.isArray(tab?.children) && _treeHasId(tab.children, id)) return true;
    }
    return false;
}

/**
 * Fold a stored config under the one in memory — the read-back fold (see
 * `createCuratedRecord`) and the sync merge below both run through here, and
 * both hand the side that must win as the SECOND argument.
 *
 * Tabs are unioned by id. Where both sides carry an id the newer `updatedAt`
 * wins, unstamped counting as beginning-of-time so a stamped copy beats an
 * unstamped one and two unstamped copies fall back to ours. A tab whose id
 * carries a tombstone newer than that copy is dropped from both sides; one
 * touched after the deletion survives and clears the tombstone. Nested tabs
 * follow the same rules inside each root (`mergeSubtree`): unioned by id, the
 * newer copy of each tab winning its fields and its child order, and the
 * tombstones applied through the whole tree.
 *
 * ITEMS are the exception to "the newer tab wins". A tab's item list is a
 * collection two devices add to independently, so it is unioned per tab
 * (`foldItemList`) against per-item tombstones, and only the tab's other
 * fields follow the newer stamp. Taking the newer tab wholesale silently
 * dropped whatever the other device had added to it since the last sync. Tab
 * ORDER
 * comes from the side with the newer `orderUpdatedAt` (order is a property of
 * the list, not of any one tab), falling back to stored-then-new as before.
 * Clear All records (`clearedAll`, see `clearAllTabs`) are unioned by
 * operation and applied before the tombstones, outside the mass-delete cap.
 * @param {Object} stored - The config as read back / the side that loses ties
 * @param {Object} memory - The config as held / the side that wins ties
 * @returns {Object} The merged config
 */
function mergeConfigs(stored, memory) {
    const theirs = stored && typeof stored === 'object' ? stored : {};
    const ours = memory && typeof memory === 'object' ? memory : {};
    const theirTabs = Array.isArray(theirs.tabs) ? theirs.tabs : [];
    const ourTabs = Array.isArray(ours.tabs) ? ours.tabs : [];

    // Per-tab: the newer stamp wins, ours on a tie (two unstamped copies tie).
    // Where both sides carry an id the winner's ITEMS are folded against the
    // loser's rather than replacing them - see `foldItemList`.
    const itemGraves = unionItemGraves(itemGravesOf(theirs), itemGravesOf(ours));
    const clearedItems = [];
    const byId = new Map();
    for (const tab of theirTabs) if (tab?.id != null) byId.set(tab.id, tab);
    for (const tab of ourTabs) {
        if (tab?.id == null) continue;
        const rival = byId.get(tab.id);
        if (!rival) {
            byId.set(tab.id, tab);
            continue;
        }
        const [winner, loser] = stampOf(rival) > stampOf(tab) ? [rival, tab] : [tab, rival];
        byId.set(tab.id, mergeSubtree(winner, loser, itemGraves, clearedItems));
    }
    // An item that survived its own tombstone has outlived it (`foldItemList`)
    for (const [tabId, hrid] of clearedItems) {
        const bucket = itemGraves[tabId];
        if (!bucket) continue;
        delete bucket[hrid];
        if (Object.keys(bucket).length === 0) delete itemGraves[tabId];
    }

    // Clear All first, outside the mass-delete cap: a cleared layout has no surviving tab to out-stamp
    // a peer's stale copy, so a capped Clear All would come back forever. Exempt by construction only
    // for what it names - copies of its own ids stamped before it - and the cap below then counts
    // only what is left, so a large clear never dilutes the ratio for an unrelated deletion.
    const clearRecords = unionClearRecords(clearRecordsOf(theirs), clearRecordsOf(ours));
    const clearAt = clearTimesOf(clearRecords);
    const priorAt = priorTimesOf(clearRecords);
    if (clearAt.size > 0) {
        for (const [id, tab] of [...byId]) {
            const kept = applyClears(tab, clearAt, priorAt);
            if (kept) byId.set(id, kept);
            else byId.delete(id);
        }
    }

    // Tombstones: the union of both sides, newest deletion per id. Applied to a
    // TRIAL copy first, so the mass-delete cap below can decline the whole
    // application rather than half of it (`applyTombstones` mutates the map it
    // is handed, clearing the ids that survived).
    const union = unionTombstones(tombstonesOf(theirs), tombstonesOf(ours));
    const trialRemoved = { ...union };
    const trialById = new Map();
    for (const [id, tab] of byId) {
        const kept = applyTombstones(tab, trialRemoved);
        if (kept) trialById.set(id, kept);
    }

    // A single fold must never empty a curated list. Tombstones are the one
    // thing in this merge that can delete, they arrive from a store or a peer
    // that may be wrong about them, and "most of the user's tabs vanished at
    // once" is never the outcome the user wanted from a load. So a fold that
    // would drop more than half the tabs — and more than two, since a
    // two-tab list has no majority worth protecting — keeps every tab and
    // holds the tombstones back UN-APPLIED. They stay in the map, so a
    // genuinely widespread deletion still wins later, once the surviving tabs
    // carry stamps that prove the deletion came after them.
    const before = _countTabs([...byId.values()]);
    const after = _countTabs([...trialById.values()]);
    const dropped = before - after;
    const capped = dropped > 2 && dropped * 2 > before;
    let removed = union;
    if (capped) {
        console.warn(
            `[CustomTabs] Refusing a fold that would delete ${dropped} of ${before} tabs at once; ` +
                `keeping every tab and holding ${Object.keys(union).length} tombstone(s) back un-applied. ` +
                'If the deletions are real they will apply again once the surviving tabs are edited.'
        );
    } else {
        byId.clear();
        for (const [id, tab] of trialById) byId.set(id, tab);
        removed = trialRemoved;
    }

    // Order: from the side that reordered last, ids only one side has appended
    const theirOrderAt = Number(theirs.orderUpdatedAt) || 0;
    const ourOrderAt = Number(ours.orderUpdatedAt) || 0;
    const idsOf = (tabs) => tabs.map((tab) => tab?.id).filter((id) => id != null);
    const [primary, secondary] =
        ourOrderAt > theirOrderAt ? [idsOf(ourTabs), idsOf(theirTabs)] : [idsOf(theirTabs), idsOf(ourTabs)];
    const order = [...primary, ...secondary.filter((id) => !primary.includes(id))];
    const tabs = order.map((id) => byId.get(id)).filter(Boolean);

    const preferred = ours.selectedTabId ?? theirs.selectedTabId ?? null;
    let selectedTabId = null;
    if (preferred != null && _treeHasId(tabs, preferred)) selectedTabId = preferred;
    else if (theirs.selectedTabId != null && _treeHasId(tabs, theirs.selectedTabId)) {
        selectedTabId = theirs.selectedTabId;
    }

    const merged = { ...defaultConfig(), ...theirs, ...ours, tabs, selectedTabId };

    // Neither field is written unless something asked for it, so a config that
    // predates stamps merges to exactly the shape it always did
    if (Object.keys(removed).length > 0) merged.removed = removed;
    else delete merged.removed;
    const cappedItemGraves = capItemGraves(itemGraves);
    if (Object.keys(cappedItemGraves).length > 0) merged.removedItems = cappedItemGraves;
    else delete merged.removedItems;
    const orderAt = Math.max(theirOrderAt, ourOrderAt);
    if (orderAt > 0) merged.orderUpdatedAt = orderAt;
    else delete merged.orderUpdatedAt;
    if (Object.keys(clearRecords).length > 0) merged.clearedAll = clearRecords;
    else delete merged.clearedAll;
    return merged;
}

/**
 * Give every tab in a tree the shape the read helpers assume.
 *
 * `_findNode`, `_walkTabs`, `getAssignedItemSet` and `collectItemsAboveTab` all
 * reach `tab.children.length` and iterate `tab.items` unguarded, so a single
 * node missing either field throws and the whole panel stops drawing — and,
 * once that config is in hand, keeps throwing on every load until the key is
 * cleared by hand. Three things write this key without going through the CRUD
 * helpers: an imported layout file, a sync pull, and the upstream script that
 * shares `<charId>_inventoryTabs_config` in the same database. None of them is
 * obliged to produce the shape this module builds, so the shape is imposed on
 * the way in rather than trusted.
 *
 * Deliberately conservative: only the two fields that crash are filled, other
 * keys are carried through untouched, and the only tabs dropped are the ones
 * `mergeConfigs` already drops (non-objects and ids it cannot key by).
 * @param {*} tabs
 * @returns {Array<Object>} The tree, every node with `items` and `children`
 */
function normalizeTabs(tabs) {
    if (!Array.isArray(tabs)) return [];
    const out = [];
    for (const tab of tabs) {
        if (!tab || typeof tab !== 'object' || tab.id == null) continue;
        out.push({
            ...tab,
            items: Array.isArray(tab.items) ? tab.items.filter((hrid) => typeof hrid === 'string') : [],
            children: normalizeTabs(tab.children),
        });
    }
    return out;
}

/**
 * Forget deletions older than `TOMBSTONE_MAX_AGE_MS`.
 *
 * Item tombstones age on the same clock as tab ones - the age is sized to the
 * slowest device's catch-up, which is a property of the devices, not of what
 * was deleted - and are additionally held to `MAX_ITEM_TOMBSTONES`, since a
 * month of deleting items is a much larger number than a month of deleting
 * tabs.
 * @param {Object} config
 * @param {number} [now]
 * @returns {Object} The config, tombstone maps replaced only if some expired
 */
function pruneTombstones(config, now = serverNow()) {
    let out = config;
    const removed = out?.removed;
    if (removed && typeof removed === 'object') {
        const kept = Object.fromEntries(
            Object.entries(removed).filter(([, at]) => now - (Number(at) || 0) < TOMBSTONE_MAX_AGE_MS)
        );
        if (Object.keys(kept).length !== Object.keys(removed).length) {
            if (Object.keys(kept).length === 0) {
                const { removed: _expired, ...rest } = out;
                out = rest;
            } else out = { ...out, removed: kept };
        }
    }

    // A Clear All record ages with the tombstones it wrote: past that age a copy
    // stale enough to predate it is past every other deletion's reach as well
    const clears = out?.clearedAll;
    if (clears && typeof clears === 'object') {
        const kept = Object.fromEntries(
            Object.entries(clearRecordsOf(out)).filter(([, record]) => now - record.at < TOMBSTONE_MAX_AGE_MS)
        );
        if (Object.keys(kept).length !== Object.keys(clears).length) {
            if (Object.keys(kept).length === 0) {
                const { clearedAll: _expired, ...rest } = out;
                out = rest;
            } else out = { ...out, clearedAll: kept };
        }
    }

    const graves = out?.removedItems;
    if (!graves || typeof graves !== 'object') return out;
    let expired = false;
    const keptGraves = {};
    for (const [tabId, bucket] of Object.entries(graves)) {
        if (!bucket || typeof bucket !== 'object') {
            expired = true;
            continue;
        }
        const fresh = Object.entries(bucket).filter(([, at]) => now - (Number(at) || 0) < TOMBSTONE_MAX_AGE_MS);
        if (fresh.length !== Object.keys(bucket).length) expired = true;
        if (fresh.length > 0) keptGraves[tabId] = Object.fromEntries(fresh);
    }
    const capped = capItemGraves(keptGraves);
    if (!expired && capped === keptGraves) return out;
    if (Object.keys(capped).length === 0) {
        const { removedItems: _gone, ...rest } = out;
        return rest;
    }
    return { ...out, removedItems: capped };
}

/**
 * A config as the player holds it, for comparing two copies: the shape `loadConfig` imposes (defaults filled,
 * every tab with `items` and `children`), the empty tombstone maps `mergeConfigs` deletes left out, and the
 * selected tab left out too - which tab is open is where this device was looking, not a tab, an item or a
 * deletion, and a fold takes the download's selection whenever this device has none.
 * @param {Object} config
 * @returns {string} Canonical text
 */
function tabContentOf(config) {
    const { selectedTabId: _view, ...rest } = {
        ...defaultConfig(),
        ...(config && typeof config === 'object' ? config : {}),
    };
    const out = { ...rest, tabs: normalizeTabs(rest.tabs) };
    for (const field of ['removed', 'removedItems', 'clearedAll']) {
        const value = out[field];
        if (value && typeof value === 'object' && Object.keys(value).length === 0) delete out[field];
    }
    return stableStringify(out);
}

/**
 * Whether a fold of the pulled config leaves every tab, item, deletion record and order this device holds as it
 * is. Strict on everything but the two view-state/shape points above: a different stamp, name, color, open state,
 * item order, tombstone or an extra field is a difference and is written.
 * @param {Object} local - The copy this device stores
 * @param {Object} folded - What the pull's fold produced
 * @returns {boolean}
 */
function sameTabContent(local, folded) {
    return tabContentOf(local) === tabContentOf(folded);
}

/**
 * A pull folds the gist's config into the one on disk instead of replacing it.
 *
 * The key is character-scoped with the id FIRST (`<charId>_inventoryTabs_config`),
 * so the registry's `base` matcher cannot say it and a predicate does. Local
 * wins per tab id and the union keeps everything either side has: without
 * per-tab timestamps, "which side is newer" is unknowable, and a pull that
 * replaced the key wholesale was reverting days of tab work to whatever the
 * gist last saw. Per-tab `updatedAt` stamps and deletion tombstones (see
 * `TOMBSTONE_MAX_AGE_MS`) supply the time information the config itself lacked,
 * so within a tombstone's lifetime the fold no longer guesses: the newer edit
 * wins, and a deletion is no longer undone by a device that still carries the
 * tab. Configs written before the stamps existed fall back to the old rule.
 */
registerSyncMerge({
    store: STORE,
    match: (key) => key === STORAGE_KEY || key.endsWith(`_${STORAGE_KEY}`),
    // mergeConfigs favours its second argument per tab, which is the
    // registry's incoming-wins contract: an upload that chose this device's
    // copy as the incoming side must have its legacy (unstamped) tabs win.
    // A pull is the one fold where local must not be erased by a tie
    merge: (local, incoming) => mergeConfigs(local, incoming),
    localWinsOnPull: true,
    // A fold that reorders nothing and adds no tab, item or tombstone is not news, however the stored text differs
    sameAs: sameTabContent,
    label: 'Custom inventory tabs',
    // A pull may replace the stored config under a running page. Every save decides inside its own write's
    // transaction (`foldOverBaseline`): a stored copy still the one the panel last took in or wrote is written over
    // whole, as before; one that moved (a pull, another tab) is folded under the panel's copy, after the panel's
    // own deletions since that copy are taken out of it, so neither the pulled tabs nor a deletion made here is
    // lost. Folding every save through `mergeConfigs` alone would not do: it never lets a tombstone delete an
    // UNSTAMPED (pre-3.22.0) tab or item, and its mass-delete caps refuse a large deletion no stamp proves. The
    // panel takes the pulled copy in through `CustomTabsUI._adoptPulledConfig`. A backup restore still latches the key.
    liveSafe: true,
});

/**
 * Every tab in a tree by id, nested ones included.
 * @param {Array} tabs
 * @param {Map<*, Object>} [into]
 * @returns {Map<*, Object>}
 */
function tabsById(tabs, into = new Map()) {
    for (const tab of Array.isArray(tabs) ? tabs : []) {
        if (!tab || typeof tab !== 'object' || tab.id == null) continue;
        if (!into.has(tab.id)) into.set(tab.id, tab);
        tabsById(tab.children, into);
    }
    return into;
}

/** @param {Object} tab @returns {string} The tab and its subtree in canonical text */
const tabText = (tab) => stableStringify(normalizeTabs([tab]));

/**
 * A stored config without what the panel deleted.
 *
 * Two kinds of evidence, either enough:
 *
 * - Against `baseline`, the copy the panel last took in or wrote: a tab the baseline has, the panel's copy has
 *   nowhere, and the stored copy holds exactly as the baseline did was removed here and touched by nobody since.
 *   An item the baseline's copy of a tab holds, the panel's copy lacks and the stored copy still holds was taken
 *   out here. This covers a layout replaced by an import, which removes tabs without tombstones.
 * - Against the panel's own tombstones: a tab or item the panel's copy lacks and has a deletion record for, whose
 *   stored copy is unstamped or was stamped before the deletion. This covers a deletion the baseline has already
 *   moved past (an adoption that folded in an edit whose write had not landed yet).
 *
 * Each is dropped from the stored copy. What the stored copy changed or added after the deletion (a pull, another
 * tab) is left for `mergeConfigs` to judge. This is what lets a deletion of an unstamped tab or item, or a large
 * one the mass-delete caps would refuse (of tabs, or of items no stamp proves removed), survive a fold that a pull
 * made necessary.
 * @param {Object} stored - As stored now
 * @param {Object} baseline - What the panel's copy was read from or last wrote
 * @param {Object} held - The panel's copy
 * @returns {Object} The stored config, pruned (a copy)
 */
function withoutLocalDeletions(stored, baseline, held) {
    const baseTabs = tabsById(baseline?.tabs);
    const heldTabs = tabsById(held?.tabs);
    const removed = tombstonesOf(held);
    const graves = itemGravesOf(held);
    /** Whether a deletion at `at` came after everything this copy records (an unstamped copy records nothing) */
    const outlives = (at, copy, stamp = stampOf) =>
        Number.isFinite(Number(at)) && (stamp(copy) === 0 || Number(at) > stamp(copy));
    const prune = (tabs) => {
        const out = [];
        for (const tab of Array.isArray(tabs) ? tabs : []) {
            if (!tab || typeof tab !== 'object') continue;
            const base = tab.id != null ? baseTabs.get(tab.id) : undefined;
            if (tab.id != null && !heldTabs.has(tab.id)) {
                if (base && tabText(tab) === tabText(base)) continue;
                if (removed[tab.id] !== undefined && outlives(removed[tab.id], tab)) continue;
            }
            const next = { ...tab };
            const mine = tab.id != null ? heldTabs.get(tab.id) : undefined;
            if (mine && Array.isArray(tab.items)) {
                const had = new Set(base && Array.isArray(base.items) ? base.items : []);
                const has = new Set(Array.isArray(mine.items) ? mine.items : []);
                const buried = graves[tab.id] || {};
                // Taken out here: by its deletion record when it has one, so a stored copy touched after the
                // deletion (re-added on another device) keeps it; else by the baseline, when the stored copy has not
                // been touched since the baseline's
                const takenOut = (hrid) => {
                    if (buried[hrid] !== undefined) return outlives(buried[hrid], tab, itemsStampOf);
                    return had.has(hrid) && itemsStampOf(tab) <= itemsStampOf(base);
                };
                next.items = tab.items.filter((hrid) => hrid === LINEBREAK_HRID || has.has(hrid) || !takenOut(hrid));
            }
            if (Array.isArray(tab.children)) next.children = prune(tab.children);
            out.push(next);
        }
        return out;
    };
    return { ...stored, tabs: prune(stored?.tabs) };
}

/**
 * What a save of the panel's copy writes over the stored config. See the `liveSafe` note on the registration.
 * @param {Object} stored - As stored now
 * @param {Object} held - The copy being saved
 * @param {Object|null} baseline - What the panel's copy was read from or last wrote; null when it has none
 * @returns {{value: Object, whole: boolean}} The value, and whether it is the held copy written whole
 */
function foldOverBaseline(stored, held, baseline) {
    if (!baseline || tabContentOf(pruneTombstones(stored)) === tabContentOf(pruneTombstones(baseline))) {
        return { value: held, whole: true };
    }
    return { value: mergeConfigs(withoutLocalDeletions(stored, baseline, held), held), whole: false };
}

/**
 * One curated record per character, under the exact key the config has always
 * lived at (`<charId>_inventoryTabs_config`, built here rather than through
 * character-key.js, so `scoped: false`). A read that cannot be made leaves the
 * config in hand rather than blanking it, and no write goes out over a store
 * that could not be read first; once the config has been read back, what the
 * panel holds is the config and a removed tab stays removed.
 * @type {Map<string, Object>}
 */
const records = new Map();

/**
 * The tabs as stored right now, past what any page holds. A write still waiting out its debounce is not in them.
 * @param {string} characterId - Whose tabs
 * @returns {Promise<Array<Object>|null>} The tree (empty when nothing is stored), or null when it cannot be read
 */
export async function readStoredTabs(characterId) {
    try {
        const probed = await storage.tryGet(getStorageKey(characterId), STORE);
        return probed ? normalizeTabs(probed.found ? probed.value?.tabs : []) : null;
    } catch (error) {
        console.error('[CustomTabs] Reading the stored tabs failed:', error);
        return null;
    }
}

/** The configs `loadConfig` handed out of a store it could read */
const readConfigs = new WeakSet();

/**
 * Whether a config `loadConfig` answered came from a readable store. An unreadable load answers the config in hand,
 * or an empty one, which is not the player's arrangement.
 * @param {Object|null} config - What `loadConfig` returned
 * @returns {boolean}
 */
export function configWasRead(config) {
    return Boolean(config) && readConfigs.has(config);
}

/**
 * @param {string} characterId
 * @returns {Object} The character's record
 */
function recordFor(characterId) {
    let record = records.get(characterId);
    if (!record) {
        /**
         * The empty configs the record makes for itself. An authoritative load folds what it read under one of
         * them, and that is a read, not a panel that deleted everything
         */
        const blanks = new WeakSet();
        /**
         * Each copy a save was asked for (and each fold made of it) -> the ask: the baseline it was asked against,
         * the adoption count then, and the copy itself. A write lands up to a debounce after it was asked, and by
         * then an adoption may have moved the baseline onto what a pull brought; judged against that, the pulled
         * tabs the copy never had would read as deletions made here
         */
        const asks = new WeakMap();
        const state = { baseline: null, adoptions: 0, trusted: false, asks };
        /** The baseline a fold of `held` is judged against */
        const baselineFor = (held) => {
            const ask = asks.get(held);
            // A save landed since in the same adoption is this copy's own ancestor too, and the nearer one
            if (!ask || ask.adoptions === state.adoptions) return state.baseline;
            return ask.base;
        };
        record = createCuratedRecord({
            base: getStorageKey(characterId),
            store: STORE,
            scoped: false,
            empty: () => {
                const blank = defaultConfig();
                blanks.add(blank);
                return blank;
            },
            // Every fold reaches this, the one inside a save's own transaction included (`keepMerging`): which of
            // them may write the held copy whole is decided against the panel's baseline, not trusted after a load
            keepMerging: true,
            merge: (stored, held) => {
                if (blanks.has(held)) return mergeConfigs(stored, held);
                const baseline = baselineFor(held);
                if (baseline) {
                    const { value } = foldOverBaseline(stored, held, baseline);
                    // The fold is what the record writes next: it is still the same ask
                    const ask = asks.get(held);
                    if (ask && value && typeof value === 'object' && value !== held) asks.set(value, ask);
                    return value;
                }
                // No baseline yet: as the curated record always did, trust the held copy only after a readable load
                return state.trusted ? held : mergeConfigs(stored, held);
            },
            label: 'CustomTabs',
        });
        const { load, reset } = record;
        record.load = async (options) => {
            state.trusted = false;
            const readable = await load(options);
            state.trusted = readable;
            return readable;
        };
        record.reset = () => {
            state.trusted = false;
            reset();
        };
        record._tabsState = state;
        records.set(characterId, record);
    }
    return record;
}

/**
 * The panel now holds `config` for this character: the copy its saves are judged against (see
 * `foldOverBaseline`). Only the panel's own adoption of a load calls this; a reader that loads the config for its own
 * use (the bulk-sell assistant) does not, since the panel may still hold an older copy.
 * @param {string} characterId
 * @param {Object} config - The config the panel took in
 * @returns {void}
 */
export function adoptConfigBaseline(characterId, config) {
    if (!characterId || !config) return;
    const state = recordFor(characterId)._tabsState;
    state.adoptions += 1;
    state.baseline = clone(config);
}

/**
 * Load the tab config for a character.
 *
 * A readable load returns what is stored; one that cannot be made returns the
 * config last held for this character (the default when there is none) and
 * leaves the next save merging rather than overwriting.
 *
 * The record is SHARED — the panel, the bulk-sell assistant, and the reload on
 * every `character_initialized` all reach the same handle through `records` —
 * so this must never blank its memory and then go away to await a probe. It
 * used to: `record.set(defaultConfig())` ran before `record.load()`, and for
 * the length of an IndexedDB round trip the shared record held an empty
 * config. Anything that saved in that window folded its write against
 * emptiness, and a second `loadConfig` overlapping the first captured the
 * blank as its own "previous" and handed the panel an empty config back.
 * `authoritative: true` gets the same result — stored wins over held — with
 * the discarding moved to after the probe returns, so the window never exists
 * and an edit that lands mid-load is still folded in.
 * @param {string} characterId
 * @param {{strict?: boolean}} [options] - `strict`: throw when the store cannot be read, instead of returning the held config
 * @returns {Promise<Object>} { version, tabs, selectedTabId }
 */
export async function loadConfig(characterId, { strict = false, over = null } = {}) {
    if (!characterId) return defaultConfig();
    const record = recordFor(characterId);
    // `over`: the copy the caller holds, folded under what is stored rather than discarded for it. A sync pull's
    // adoption passes the panel's copy, so an edit whose write has not landed yet (storage reads the disk, not its
    // write queue) is neither dropped from the panel nor moved past by the baseline
    if (over) record.set(clone(over));
    const readable = await record.load({ authoritative: !over });
    // A caller that must know it holds what is STORED (a sync pull's adoption) asks for the throw; the rest keep
    // the config in hand, as before
    if (strict && !readable) throw new Error('[CustomTabs] The stored tab config could not be read');
    const saved = record.get();
    const raw = !saved || !Array.isArray(saved.tabs) ? defaultConfig() : { ...defaultConfig(), ...saved };
    // Age pruning only. A tombstone whose id names no tab here is not dead
    // weight: it is the record of a deletion, and the one thing that stops a
    // peer device's sync push from reviving the tab. Pruning it because the id
    // is absent would make every deletion single-load-lived - the id is
    // *always* absent after the deletion applied. The clamp above protects
    // unstamped copies and import hygiene protects re-imports, so the only
    // copies a surviving tombstone can still delete are the synced ones it is
    // meant to.
    const config = pruneTombstones(raw);
    config.tabs = normalizeTabs(config.tabs);
    record.set(config);
    if (readable) readConfigs.add(config);
    return config;
}

/**
 * Whether a sync pull wrote this character's tab config.
 * @param {string} characterId - The character whose config is held
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @returns {boolean} True when the pulled keys include `<characterId>_inventoryTabs_config`
 */
export function pullWroteConfig(characterId, written) {
    if (!characterId) return false;
    const keys = written?.[STORE];
    return Array.isArray(keys) && keys.includes(getStorageKey(characterId));
}

/**
 * Persist the tab config for a character
 * @param {string} characterId
 * @param {Object} config
 * @returns {Promise<boolean|undefined>} Whether the write landed
 */
export async function saveConfig(characterId, config) {
    if (!characterId) return;
    const record = recordFor(characterId);
    const state = record._tabsState;
    // The baseline becomes the copy the panel saved once it lands, whether it was written whole or folded: never the
    // fold, which can carry what a pull brought and the panel has not taken in, so that its absence would read as a
    // deletion here. Only when this copy is what was written: a reader's load in between (the bulk-sell assistant)
    // can replace the record's copy before the save runs, and then this edit never reached the disk. And never past
    // an adoption made since it was asked
    const ask = state.baseline ? { base: state.baseline, adoptions: state.adoptions, lineage: clone(config) } : null;
    if (ask) state.asks.set(config, ask);
    record.set(config);
    const written = await record.save();
    if (written && ask && state.adoptions === ask.adoptions && state.asks.get(record.get()) === ask) {
        state.baseline = ask.lineage;
    }
    return written;
}

/**
 * Make an imported layout file safe to adopt as this character's config.
 *
 * A file used to be restored verbatim, which produced a config that destroyed
 * itself:
 *
 * - It carried the exporter's `removed` and `removedItems` maps. Tombstones
 *   name ids, the file
 *   names the same ids, and the next `loadConfig` applied one to the other —
 *   the imported tabs deleted themselves on the next page load. Stripped.
 * - Its tabs were unstamped, so every fold treated them as beginning-of-time
 *   and any tombstone or rival copy outranked them. Every imported tab is
 *   stamped `updatedAt = now`: it IS the newest thing that happened to this
 *   config, which is exactly what an import is.
 * - Its ids were the exporter's ids. Two characters importing one file — the
 *   ordinary way a layout is shared, including with yourself — ended up with
 *   different tabs under the same id, and any merge that saw both treated them
 *   as one tab and picked a winner. Fresh ids per tab end that at the source.
 *   Structure is preserved (children stay under their parent) and
 *   `selectedTabId` is remapped; nothing else in a config references a tab id
 *   (loadout bindings are keyed by loadout NAME and hold item hrids), so the
 *   remap is complete.
 *
 * `orderUpdatedAt` is left to the caller's config shape: the export no longer
 * writes one, and a file that still carries an old one is stamped forward here
 * so the imported order is the current order.
 *
 * @param {Object} parsed - The parsed layout file, minus its `_toolasha` marker
 * @param {number} [now]
 * @returns {Object} A config safe to hold and save
 */
export function sanitizeImportedConfig(parsed, now = serverNow()) {
    const {
        removed: _removed,
        removedItems: _removedItems,
        // Another config's Clear All names that config's ids; it is sync bookkeeping, like the tombstones
        clearedAll: _clearedAll,
        ...rest
    } = parsed && typeof parsed === 'object' ? parsed : {};
    const idMap = new Map();
    const rebuild = (tabs) =>
        (Array.isArray(tabs) ? tabs : [])
            .filter((tab) => tab && typeof tab === 'object')
            .map((tab) => {
                const id = makeId();
                if (tab.id != null) idMap.set(tab.id, id);
                // `items` is normalized for the same reason the ids are replaced:
                // the file came from outside and the read helpers iterate it
                // unguarded (see `normalizeTabs`)
                // Another config's item date: the import's own `updatedAt` dates the list here
                // and its own-fields date (`ownStampOf`): the import's `updatedAt` dates them all
                const {
                    itemsUpdatedAt: _itemsAt,
                    ownUpdatedAt: _ownAt,
                    ownStampBase: _ownBase,
                    itemOrderAt: _orderAt,
                    itemOrderBase: _orderBase,
                    ...fields
                } = tab;
                // Its rule date is another config's too
                const [, ...also] = marksOf(fields);
                const picks = picksShown(fields);
                delete fields.ruleAt;
                delete fields.ruleMore;
                if (!isRuleId(fields.rule)) delete fields.rule;
                else {
                    fields.ruleAt = now;
                    const more = also.filter(isRuleId);
                    if (more.length || picks) fields.ruleMore = { at: now, also: more, picks };
                }
                return {
                    ...fields,
                    id,
                    updatedAt: now,
                    items: Array.isArray(tab.items) ? tab.items.filter((hrid) => typeof hrid === 'string') : [],
                    children: rebuild(tab.children),
                };
            });
    const tabs = rebuild(rest.tabs);
    const selectedTabId = rest.selectedTabId != null ? (idMap.get(rest.selectedTabId) ?? null) : null;
    return { ...defaultConfig(), ...rest, tabs, selectedTabId, orderUpdatedAt: now };
}

/**
 * Replace a layout with an imported file: the file made safe (`sanitizeImportedConfig`), and every tab of the layout
 * it replaces recorded as removed, as Clear All records it (`clearAllTabs`).
 *
 * The imported tabs carry fresh ids, so without a record for the old ones the next fold with any copy still holding
 * them (the gist, another device, the read-back of the pre-import copy) unioned both id sets and the player had every
 * tab twice. The replaced layout's own deletion records are kept, so a tab deleted before the import stays deleted.
 * @param {Object|null} current - The layout being replaced
 * @param {Object} parsed - The parsed layout file, minus its `_toolasha` marker
 * @param {number} [now]
 * @returns {Object} The config to hold and save
 */
export function importLayout(current, parsed, now = serverNow()) {
    const imported = sanitizeImportedConfig(parsed, now);
    if (!current || typeof current !== 'object' || !Array.isArray(current.tabs)) return imported;
    const cleared = clearAllTabs(current, now);
    const out = { ...imported };
    for (const field of ['removed', 'removedItems', 'clearedAll']) {
        const value = cleared[field];
        if (value && typeof value === 'object' && Object.keys(value).length > 0) out[field] = value;
    }
    out.orderUpdatedAt = Math.max(Number(imported.orderUpdatedAt) || 0, Number(cleared.orderUpdatedAt) || 0);
    return out;
}

/**
 * Test-only: drop every per-character record held here.
 *
 * The records are keyed by character id and deliberately outlive any one panel,
 * so in a test file they also outlive the test that created them: a record that
 * has already read a character's config folds the next save against what it
 * holds rather than against what the (by then re-seeded) store says.
 * @returns {void}
 */
export function _resetConfigRecords() {
    records.clear();
}

/** @returns {Promise<*>} The pending writes, for tests and shutdown */
export function flushConfigWrites() {
    return Promise.all([...records.values()].map((record) => record.flushed()));
}

// ---------------------------------------------------------------------------
// Deep-clone helper (structuredClone with fallback)
// ---------------------------------------------------------------------------

function clone(obj) {
    if (typeof structuredClone === 'function') return structuredClone(obj);
    return JSON.parse(JSON.stringify(obj));
}

// ---------------------------------------------------------------------------
// Modification stamps
//
// Every helper that CHANGES what a tab holds stamps that tab's `updatedAt`, so
// a fold can tell which side edited it last instead of guessing (see
// `mergeConfigs`). Pure-view state deliberately does NOT stamp: `setTabOpen`,
// `setAllTabsOpen` and a change of `selectedTabId` say where the user is
// looking, not what the tab is, and a fold that read them as edits would let
// collapsing a tree on one device outrank a rename on another.
//
// Reordering the tab LIST is not a change to any one tab, so `moveTab` stamps
// a config-level `orderUpdatedAt` instead, and the merge takes the order from
// whichever side reordered last.
// ---------------------------------------------------------------------------

/**
 * A tab's new date: `at`, or one past any stamp it already holds ahead of that.
 * @param {Object} tab
 * @param {number} at
 * @returns {number}
 */
function _stampPast(tab, at) {
    return stampAfter(
        [tab.updatedAt, tab.itemsUpdatedAt].filter((stamp) => Number(stamp) > at),
        at
    );
}

/**
 * Date one tab (mutates): `updatedAt` always, and the own stamp (`ownStampOf`) with it, moved to the new date for
 * an edit of the tab's own fields and otherwise kept at what it read before, so a child or item edit does not date
 * the name. `ownStampBase` records the `updatedAt` the own stamp was written beside.
 * @param {Object} tab
 * @param {number} at
 * @param {boolean} own - The edit changed the tab's own fields (name, color, child order)
 * @param {boolean} [keepOrder=false] - The edit left every item list as it was (`orderStampOf`)
 */
function _restamp(tab, at, own, keepOrder = false) {
    const ownBefore = ownStampOf(tab);
    const orderBefore = orderStampOf(tab);
    tab.updatedAt = _stampPast(tab, at);
    if (keepOrder) {
        tab.itemOrderAt = orderBefore;
        tab.itemOrderBase = tab.updatedAt;
    } else {
        delete tab.itemOrderAt;
        delete tab.itemOrderBase;
    }
    tab.ownUpdatedAt = own ? tab.updatedAt : ownBefore;
    tab.ownStampBase = tab.updatedAt;
}

/**
 * Stamp a tab and every ancestor of it (mutates). The merge pairs nested tabs by
 * id (`mergeSubtree`), and builds before that merge resolved whole top-level
 * subtrees by the root's stamp alone, so an edit to a nested tab is still an
 * edit to every ancestor's `updatedAt`. Only the tab itself, and only for an
 * edit of its own fields, moves its own stamp.
 * @param {Array} tabs
 * @param {string} id
 * @param {number} at
 * @param {boolean} [own=false] - The edit changed the tab's own fields
 * @param {boolean} [keepOrder=false] - The edit left every item list as it was
 * @returns {boolean} Whether the id was found
 */
function _stampNode(tabs, id, at, own = false, keepOrder = false) {
    for (const tab of tabs) {
        if (tab.id === id) {
            _restamp(tab, at, own, keepOrder);
            return true;
        }
        if (tab.children?.length && _stampNode(tab.children, id, at, own, keepOrder)) {
            // An edit further down leaves this tab's own item list as it was
            _restamp(tab, at, false, true);
            return true;
        }
    }
    return false;
}

/**
 * Stamp a tab as modified now. No-op when the id is not in the tree.
 * @param {Object} config - Mutated in place (callers pass their fresh clone)
 * @param {string} tabId
 * @param {number} [at]
 * @param {{own?: boolean, keepOrder?: boolean}} [options] - `own`: the edit changed the tab's own fields (name,
 *   color, child order); `keepOrder`: it left every item list as it was
 * @returns {Object} The same config
 */
function stampTab(config, tabId, at = serverNow(), { own = false, keepOrder = false } = {}) {
    if (tabId != null && Array.isArray(config?.tabs)) _stampNode(config.tabs, tabId, at, own, keepOrder);
    return config;
}

/**
 * Record a deletion, so a device that still carries the tab does not revive it.
 * The whole subtree is recorded: `removeTab` takes the descendants with it, and
 * no helper moves a tab out of its parent, so none of them can be alive
 * elsewhere under a different root.
 * @param {Object} config - Mutated in place
 * @param {Object} tab - The tab being removed
 * @param {number} [at]
 */
function tombstone(config, tab, at = serverNow()) {
    if (!config.removed || typeof config.removed !== 'object') config.removed = {};
    _walkTabs([tab], (node) => {
        config.removed[node.id] = at;
    });
}

/**
 * Record an item's removal from a tab, so neither a peer device's copy nor the
 * config on disk revives it through the item union (see `foldItemList`).
 *
 * EVERY path that takes an hrid out of a `tab.items` must call this, the
 * derived ones (a loadout binding sync, an orphaned binding cleanup, an
 * enhancement-level swap) included: the read-back fold at save time folds the
 * stored copy under the held one, so an untombstoned removal is undone by the
 * very next save, not only by a sync.
 *
 * Line breaks are not recorded - they repeat, so they have no identity to key
 * a tombstone by, and the union never duplicates them.
 * @param {Object} config - Mutated in place (callers pass their fresh clone)
 * @param {string} tabId
 * @param {string} itemHrid
 * @param {number} [at]
 * @returns {Object} The same config
 */
export function tombstoneItem(config, tabId, itemHrid, at = serverNow()) {
    if (!config || tabId == null || typeof itemHrid !== 'string' || itemHrid === LINEBREAK_HRID) return config;
    if (!config.removedItems || typeof config.removedItems !== 'object') config.removedItems = {};
    const bucket = config.removedItems[tabId] || (config.removedItems[tabId] = {});
    // Later than the tab's own item stamp too, so a peer copy holding the item at that stamp loses to this removal
    const held = Array.isArray(config.tabs) ? _findNode(config.tabs, tabId)?.tab : undefined;
    // `updatedAt` too: foldItemList judges a copy's items by itemsStampOf, the later of the two fields
    const ahead = [bucket[itemHrid], held?.itemsUpdatedAt, held?.updatedAt].filter((stamp) => Number(stamp) > at);
    const graveAt = stampAfter(ahead, at);
    bucket[itemHrid] = graveAt;
    if (held && !(Number(held.itemsUpdatedAt) >= graveAt)) held.itemsUpdatedAt = graveAt;
    config.removedItems = capItemGraves(config.removedItems);
    return config;
}

/**
 * Forget an item's removal, because it is back in the tab - the counterpart of
 * `addTab` clearing a re-created tab's own tombstone.
 * @param {Object} config - Mutated in place
 * @param {string} tabId
 * @param {string} itemHrid
 * @returns {Object} The same config
 */
export function clearItemTombstone(config, tabId, itemHrid) {
    const bucket = config?.removedItems?.[tabId];
    if (!bucket || bucket[itemHrid] === undefined) return config;
    delete bucket[itemHrid];
    if (Object.keys(bucket).length === 0) delete config.removedItems[tabId];
    if (Object.keys(config.removedItems).length === 0) delete config.removedItems;
    return config;
}

// ---------------------------------------------------------------------------
// CRUD helpers — all return a new config object
// ---------------------------------------------------------------------------

/**
 * Add a tab (at root level or inside a parent)
 * @param {Object} config
 * @param {string|null} parentId - null for root level
 * @param {string} name
 * @returns {Object} { config, tabId }
 */
export function addTab(config, parentId, name) {
    const c = clone(config);
    const now = serverNow();
    const tab = {
        id: makeId(),
        name,
        color: null,
        open: false,
        items: [],
        children: [],
        updatedAt: now,
    };
    if (!parentId) {
        c.tabs.push(tab);
    } else {
        const result = _findNode(c.tabs, parentId);
        if (result) {
            result.tab.children.push(tab);
            result.tab.open = true;
            stampTab(c, parentId, now, { keepOrder: true });
        } else {
            c.tabs.push(tab);
        }
    }
    // Ids are fresh UUIDs, so this only matters if a caller ever re-creates a
    // known id — then the tab must outlive its own tombstone
    if (c.removed && typeof c.removed === 'object') delete c.removed[tab.id];
    return { config: c, tabId: tab.id };
}

/**
 * Remove a tab (and all its descendants)
 * @param {Object} config
 * @param {string} tabId
 * @returns {Object} new config
 */
export function removeTab(config, tabId) {
    const c = clone(config);
    if (c.selectedTabId === tabId) c.selectedTabId = null;
    const result = _findNode(c.tabs, tabId);
    if (!result) return c;
    const now = serverNow();
    tombstone(c, result.tab, now);
    recordRemoval(c, result.tab, now);
    const parentId = result.parent?.id ?? null;
    _removeFromArray(c.tabs, tabId);
    if (parentId) stampTab(c, parentId, now, { keepOrder: true });
    return c;
}

/**
 * Record a hand deletion as a one-operation removal record in `clearedAll` (the shape `clearAllTabs` writes),
 * naming the removed tab and every descendant and nothing else.
 *
 * The tombstone alone cannot carry this deletion to an UNSTAMPED (pre-3.22.0) copy: `applyTombstones` keeps an
 * unstamped tab and forgets the tombstone, so the next pull of a gist still holding that tab unstamped brought it
 * back as a second copy next to its stamped twin. A record names exactly the ids the player removed, and
 * `applyClears` deletes every copy of them stamped before it, unstamped ones included; a copy edited after it (on
 * another device) survives as it does a tombstone. Its `at` is placed past every stamp in the removed subtree, so a
 * copy no newer than the one the player saw is reached even when that copy was stamped by a clock running ahead.
 * One new record per removal under a fresh id: records are unioned by operation id and never edited.
 * @param {Object} config - Mutated in place
 * @param {Object} tab - The tab being removed
 * @param {number} now
 */
function recordRemoval(config, tab, now) {
    const ids = [];
    let at = now;
    _walkTabs([tab], (node) => {
        if (node?.id == null) return;
        ids.push(node.id);
        at = Math.max(at, stampOf(node) + 1);
    });
    if (ids.length === 0) return;
    config.clearedAll = { ...clearRecordsOf(config), [makeId()]: { at, ids, prior: [] } };
}

/**
 * Remove every tab, as one operation that survives sync.
 *
 * Writes a Clear All record (`clearedAll[opId] = { at, ids, prior }`, see
 * `applyClears`) naming every tab id this config knows: each live tab, nested
 * ones included, and each id already tombstoned, so a stale peer still
 * carrying a tab deleted earlier cannot bring it back past the mass-delete cap
 * either. `at` is one time for the whole clear, so a parent edited after it
 * revives the children it took, and it is placed past every stamp and deletion
 * on file rather than at `now`: a tab last stamped by a clock running ahead
 * would otherwise outlive the clear on the next fold. Existing tombstones are
 * left as they are (a lower rewrite would weaken one written by a fast clock),
 * and live tabs get an ordinary tombstone at `at` as well, for clients that
 * predate the record.
 * @param {Object} config
 * @param {number} [now]
 * @returns {Object} new config
 */
export function clearAllTabs(config, now = serverNow()) {
    const c = clone(config);
    if (!c.removed || typeof c.removed !== 'object') c.removed = {};
    const live = [];
    _walkTabs(Array.isArray(c.tabs) ? c.tabs : [], (tab) => {
        if (tab?.id != null) live.push(tab);
    });
    let at = now;
    for (const tab of live) at = Math.max(at, stampOf(tab) + 1);
    for (const when of Object.values(c.removed)) at = Math.max(at, (Number(when) || 0) + 1);
    for (const { at: earlier } of Object.values(clearRecordsOf(c))) at = Math.max(at, earlier + 1);
    const prior = new Set(Object.keys(c.removed));
    const ids = new Set(prior);
    for (const tab of live) {
        ids.add(tab.id);
        prior.delete(tab.id);
        c.removed[tab.id] = at;
    }
    if (ids.size === 0) return c;
    c.clearedAll = { ...clearRecordsOf(c), [makeId()]: { at, ids: [...ids], prior: [...prior] } };
    c.tabs = [];
    c.selectedTabId = null;
    c.orderUpdatedAt = Number(c.orderUpdatedAt) >= now ? stampAfter([c.orderUpdatedAt], now) : now;
    return c;
}

/**
 * Create one top-level tab per category, populated with its items. Categories with no items, and
 * categories whose name already matches a tab anywhere in the tree, are skipped, so running it
 * again never duplicates a tab.
 * @param {Object} config
 * @param {Array<{name: string, items: string[]}>} categories
 * @returns {{ config: Object, added: number }} `added`: how many tabs were created
 */
export function importCategoryTabs(config, categories) {
    let c = clone(config);
    const existingNames = new Set();
    _walkTabs(c.tabs, (tab) => existingNames.add(tab.name));
    let added = 0;
    for (const cat of categories) {
        if (!cat?.name || !cat.items?.length || existingNames.has(cat.name)) continue;
        const result = addTab(c, null, cat.name);
        c = result.config;
        for (const hrid of cat.items) c = addItem(c, result.tabId, hrid);
        existingNames.add(cat.name);
        added++;
    }
    return { config: c, added };
}

/**
 * Rename a tab
 * @param {Object} config
 * @param {string} tabId
 * @param {string} name
 * @returns {Object} new config
 */
export function renameTab(config, tabId, name) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        result.tab.name = name;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Set a tab's accent color
 * @param {Object} config
 * @param {string} tabId
 * @param {string|null} color
 * @returns {Object} new config
 */
export function setTabColor(config, tabId, color) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        result.tab.color = color;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Show or hide a tab's "Queue alchemy" header button (stored as `transmuteButton`). Off is stored as no field at all, so a tab that never
 * turned it on keeps the shape every older build wrote; a build that does not know the field ignores it.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} on
 * @returns {Object} new config
 */
export function setTabTransmuteButton(config, tabId, on) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        if (on) result.tab.transmuteButton = true;
        else delete result.tab.transmuteButton;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Order a tab by the profit per hour of each item's best alchemy action (stored as `alchemySort`, applied only while
 * `transmuteButton` is on). Off is no field at all, as for {@link setTabTransmuteButton}. The tab's `items` are never
 * reordered.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} on
 * @returns {Object} new config
 */
export function setTabAlchemySort(config, tabId, on) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        if (on) result.tab.alchemySort = true;
        else delete result.tab.alchemySort;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Show or hide a tab's "Bulk sell" header button (stored as `sellButton`). Off is no field at all, as for
 * {@link setTabTransmuteButton}.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} on
 * @returns {Object} new config
 */
export function setTabSellButton(config, tabId, on) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        if (on) result.tab.sellButton = true;
        else delete result.tab.sellButton;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Fill a tab by marks, by the items the player picked, or both. Stored as `rule` (the first mark's id) and, where there
 * is more to say, `ruleMore` (`marksOf`); no mark is no field at all. The picked items stay stored either way. A tab
 * with loadout bindings takes no new mark but the loadout one, whose bindings go on keeping its picks up to date; one
 * that got others too, through a sync, can still give them up one by one.
 * @param {Object} config
 * @param {string} tabId
 * @param {string[]} markIds
 * @param {boolean} picks - Ignored with no mark, where the picks are all there is
 * @returns {Object} new config
 */
export function setTabFill(config, tabId, markIds, picks) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result) return c;
    // A date kept from elsewhere (an older build's import) can be ahead of this device's: the change goes past it
    const heldRuleAt = result.tab.ruleAt;
    const [first, ...also] = [...new Set(markIds)];
    if (first !== undefined) {
        const bound = Object.keys(result.tab.loadoutBindings ?? {}).length > 0;
        // An id already stored is not judged again: one this build cannot read must not refuse the other ticks
        const held = marksOf(result.tab);
        const allowed = (id) => held.includes(id) || (bound ? id === LOADOUT_RULE_ID : isRuleId(id));
        if (![first, ...also].every(allowed)) return c;
        result.tab.rule = first;
    } else {
        if (result.tab.rule === undefined) return c;
        delete result.tab.rule;
    }
    delete result.tab.ruleMore;
    stampTab(c, tabId, serverNow(), { keepOrder: true });
    // Kept by a clear too, so a copy that still holds the rule is known to be behind (`ruleWinner`)
    result.tab.ruleAt = stampAfter([heldRuleAt], result.tab.updatedAt);
    if (first !== undefined && (also.length || picks)) {
        result.tab.ruleMore = { at: result.tab.ruleAt, also, picks: picks === true };
    }
    return c;
}

/** Fill a tab by one mark alone, or (null) by the picked items alone ({@link setTabFill}) */
export function setTabRule(config, tabId, ruleId) {
    return setTabFill(config, tabId, ruleId ? [ruleId] : [], !ruleId);
}

/**
 * Show or hide a tab's "Open loot" header button (stored as `openLootButton`). Off is no field at all, as for
 * {@link setTabTransmuteButton}.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} on
 * @returns {Object} new config
 */
export function setTabOpenLootButton(config, tabId, on) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        if (on) result.tab.openLootButton = true;
        else delete result.tab.openLootButton;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Show or hide a tab's "Read books" header button (stored as `readBooksButton`). Off is no field at all, as for
 * {@link setTabTransmuteButton}.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} on
 * @returns {Object} new config
 */
export function setTabReadBooksButton(config, tabId, on) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        if (on) result.tab.readBooksButton = true;
        else delete result.tab.readBooksButton;
        stampTab(c, tabId, serverNow(), { own: true, keepOrder: true });
    }
    return c;
}

/**
 * Move a tab to a new position within its parent's children (or root)
 * @param {Object} config
 * @param {string} tabId
 * @param {number} newIndex - target index in the parent's children array
 * @returns {Object} new config
 */
export function moveTab(config, tabId, newIndex) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result) return c;

    const arr = result.parent ? result.parent.children : c.tabs;
    const oldIndex = arr.findIndex((t) => t.id === tabId);
    if (oldIndex === -1) return c;

    const [moved] = arr.splice(oldIndex, 1);
    const clampedIndex = Math.max(0, Math.min(newIndex, arr.length));
    arr.splice(clampedIndex, 0, moved);
    // Order belongs to the list, not the tab: the config carries the stamp, and
    // a nested reorder also touches the parent that owns that child list
    const now = serverNow();
    // Past an order stamp still held from before the clock was corrected, or the stored order wins the fold
    c.orderUpdatedAt = Number(c.orderUpdatedAt) >= now ? stampAfter([c.orderUpdatedAt], now) : now;
    // The parent's child order is one of its own fields
    if (result.parent) stampTab(c, result.parent.id, now, { own: true, keepOrder: true });
    return c;
}

/**
 * The name a tab stores an item under: a belt saved before the 2026-12-13 rename is held under its old hrid
 * while its tile, the item menu and a drag all name it by the new one. The stored name is used as is, never
 * rewritten, so an older build still reads the tab.
 * @param {Object} tab
 * @param {string} itemHrid - Possibly with a `+N` level
 * @returns {string} The hrid the tab holds for this item, or itemHrid when it holds neither name
 */
function storedItemHrid(tab, itemHrid) {
    return resolveStoredHrid(itemHrid, (hrid) => tab.items.includes(hrid));
}

/**
 * Every name a tab holds one item under: both, when an Add to Tab under the new name joined an old-name row.
 * @param {Object} tab
 * @param {string} itemHrid - Possibly with a `+N` level
 * @returns {string[]} The stored names, the asked one first; [itemHrid] when the tab holds neither
 */
function storedItemHrids(tab, itemHrid) {
    const [, base, level = ''] = /^(.*?)(\+\d+)?$/.exec(itemHrid);
    const other = otherBeltHrid(base);
    const held = [itemHrid, ...(other ? [other + level] : [])].filter((hrid) => tab.items.includes(hrid));
    return held.length ? held : [itemHrid];
}

/**
 * Add an item to a tab (no-op if already present)
 * @param {Object} config
 * @param {string} tabId
 * @param {string} itemHrid
 * @returns {Object} new config
 */
export function addItem(config, tabId, itemHrid) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result && !result.tab.items.includes(storedItemHrid(result.tab, itemHrid))) {
        const now = serverNow();
        result.tab.items.push(itemHrid);
        clearItemTombstone(c, tabId, itemHrid);
        stampItems(result.tab, now);
        stampTab(c, tabId, now);
    }
    return c;
}

/**
 * Insert an item at a specific index in a tab's items array (no-op if already present)
 * @param {Object} config
 * @param {string} tabId
 * @param {string} itemHrid
 * @param {number} index - Position to insert at (clamped to array bounds)
 * @returns {Object} new config
 */
export function insertItem(config, tabId, itemHrid, index) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result && !result.tab.items.includes(storedItemHrid(result.tab, itemHrid))) {
        const clamped = Math.max(0, Math.min(index, result.tab.items.length));
        result.tab.items.splice(clamped, 0, itemHrid);
        clearItemTombstone(c, tabId, itemHrid);
        const now = serverNow();
        stampItems(result.tab, now);
        stampTab(c, tabId, now);
    }
    return c;
}

/**
 * Move an item from one tab to another (atomic remove + insert)
 * @param {Object} config
 * @param {string} sourceTabId - Tab to remove from
 * @param {string} targetTabId - Tab to insert into
 * @param {string} itemHrid
 * @param {number} [insertIndex] - Position in target tab (appends if omitted)
 * @returns {Object} new config
 */
export function moveItem(config, sourceTabId, targetTabId, itemHrid, insertIndex) {
    if (sourceTabId === targetTabId) return config;
    const c = clone(config);
    const now = serverNow();
    // A target that is gone (a pull can delete it mid-drag, before the redraw) would take the item out of the source
    // and put it nowhere
    if (!_findNode(c.tabs, targetTabId)) return config;
    // Remove from source
    const source = _findNode(c.tabs, sourceTabId);
    // The name the source tab holds it under moves, so a belt dragged by its new name does not leave its old-name
    // row behind (and the tombstone names the row that was taken out)
    const taken = source ? storedItemHrids(source.tab, itemHrid) : [itemHrid];
    const moved = taken[0];
    if (source) {
        source.tab.items = source.tab.items.filter((h) => !taken.includes(h));
        for (const hrid of taken) tombstoneItem(c, sourceTabId, hrid, now);
        stampItems(source.tab, now);
        stampTab(c, sourceTabId, now);
    }
    // Insert into target, unless it already holds the item under either name
    const target = _findNode(c.tabs, targetTabId);
    if (target && !target.tab.items.includes(storedItemHrid(target.tab, moved))) {
        if (insertIndex !== undefined) {
            const clamped = Math.max(0, Math.min(insertIndex, target.tab.items.length));
            target.tab.items.splice(clamped, 0, moved);
        } else {
            target.tab.items.push(moved);
        }
        clearItemTombstone(c, targetTabId, moved);
        stampItems(target.tab, now);
        stampTab(c, targetTabId, now);
    }
    return c;
}

/**
 * Append a line break sentinel to a tab's items array.
 * Multiple line breaks are allowed, so no duplicate check is performed.
 * @param {Object} config
 * @param {string} tabId
 * @returns {Object} new config
 */
export function addLineBreak(config, tabId) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        result.tab.items.push(LINEBREAK_HRID);
        const now = serverNow();
        stampItems(result.tab, now);
        stampTab(c, tabId, now);
    }
    return c;
}

/**
 * Reorder an item within a tab's items array
 * @param {Object} config
 * @param {string} tabId
 * @param {number} fromIndex
 * @param {number} toIndex
 * @returns {Object} new config
 */
export function reorderItem(config, tabId, fromIndex, toIndex) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result) return c;
    const items = result.tab.items;
    if (fromIndex < 0 || fromIndex >= items.length) return c;
    const clamped = Math.max(0, Math.min(toIndex, items.length - 1));
    const [moved] = items.splice(fromIndex, 1);
    items.splice(clamped, 0, moved);
    const now = serverNow();
    stampItems(result.tab, now);
    stampTab(c, tabId, now);
    return c;
}

/**
 * Remove an item from a tab
 * @param {Object} config
 * @param {string} tabId
 * @param {string} itemHrid
 * @returns {Object} new config
 */
export function removeItem(config, tabId, itemHrid) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) {
        const now = serverNow();
        const stored = storedItemHrids(result.tab, itemHrid);
        result.tab.items = result.tab.items.filter((h) => !stored.includes(h));
        for (const hrid of stored) tombstoneItem(c, tabId, hrid, now);
        stampItems(result.tab, now);
        stampTab(c, tabId, now);
    }
    return c;
}

/**
 * Remove a single item at a specific index from a tab.
 * Preferred over removeItem when duplicates may exist (e.g. line breaks).
 * @param {Object} config
 * @param {string} tabId
 * @param {number} index
 * @returns {Object} new config
 */
export function removeItemAtIndex(config, tabId, index) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result && index >= 0 && index < result.tab.items.length) {
        const now = serverNow();
        const [gone] = result.tab.items.splice(index, 1);
        tombstoneItem(c, tabId, gone, now);
        stampItems(result.tab, now);
        stampTab(c, tabId, now);
    }
    return c;
}

/**
 * Toggle a tree node open/closed.
 *
 * Deliberately unstamped: which nodes are expanded is where the user is
 * looking, not what the tab holds, and stamping it would let a collapse on one
 * device outrank a real edit on another.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} open
 * @returns {Object} new config
 */
export function setTabOpen(config, tabId, open) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (result) result.tab.open = open;
    return c;
}

/**
 * Set the open state on every tab in the tree (including nested children).
 * Unstamped for the same reason as `setTabOpen`.
 * @param {Object} config
 * @param {boolean} open
 * @returns {Object} new config
 */
export function setAllTabsOpen(config, open) {
    const c = clone(config);
    const walk = (tabs) => {
        for (const tab of tabs) {
            tab.open = open;
            if (tab.children?.length) walk(tab.children);
        }
    };
    walk(c.tabs);
    return c;
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

/**
 * Depth-first search for a tab by ID
 * @param {Object} config
 * @param {string} tabId
 * @returns {{ tab: Object, parent: Object|null } | null}
 */
export function findTab(config, tabId) {
    return _findNode(config.tabs, tabId);
}

/**
 * Collect all assigned itemHrids across every tab
 * @param {Object} config
 * @returns {Set<string>}
 */
export function getAssignedItemSet(config) {
    const set = new Set();
    _walkTabs(config.tabs, (tab) => {
        for (const hrid of tab.items) {
            if (hrid !== LINEBREAK_HRID) set.add(hrid);
        }
    });
    return set;
}

/**
 * Collect itemHrids from a tab and all its descendants
 * @param {Object} tab - A single TabNode
 * @returns {Set<string>}
 */
export function collectTabItems(tab) {
    const set = new Set();
    _walkTabs([tab], (t) => {
        for (const hrid of t.items) set.add(hrid);
    });
    return set;
}

/**
 * Collect itemHrids from every tab that appears above a tab in the panel's
 * top-to-bottom display order (depth-first pre-order). The tab itself, its
 * descendants, and everything below it are not included.
 * @param {Object} config
 * @param {string} tabId
 * @returns {Set<string>}
 */
export function collectItemsAboveTab(config, tabId) {
    const set = new Set();
    let found = false;
    const walk = (tabs) => {
        for (const tab of tabs) {
            if (found) return;
            if (tab.id === tabId) {
                found = true;
                return;
            }
            for (const hrid of tab.items) {
                if (hrid !== LINEBREAK_HRID) set.add(hrid);
            }
            if (tab.children.length > 0) walk(tab.children);
        }
    };
    walk(config.tabs);
    return set;
}

/**
 * What a tab takes from the inventory before the tabs below it get a turn: the one claim rule the renderer
 * (`custom-tabs-ui.js`, both layout passes) and {@link shownTabEntries} share.
 * An open tab draws its own items and its children draw theirs. A collapsed tab draws nothing: it still claims its
 * own items when "Items visible in topmost tab only" is on (otherwise it releases them to the tabs below), and its
 * children, hidden with it, always keep theirs.
 * @param {{open?: boolean}} tab
 * @param {boolean} topTabPriority - The `inventoryTabs_topTabPriority` setting
 * @returns {{own: boolean, descendants: boolean}} Whether the tab claims its own items; whether it claims every
 *   descendant's items (a collapsed tab) rather than leaving each child to claim its own
 */
export function tabClaimPlan(tab, topTabPriority) {
    const open = Boolean(tab?.open);
    return { own: open || Boolean(topTabPriority), descendants: !open };
}

/**
 * Every item a tab's turn in the renderer finds already taken: what the tabs above it claim, by `tabClaimPlan`.
 * Null when the tab is not drawn at all (a collapsed ancestor hides it) or does not exist.
 * @param {Object} config
 * @param {string} tabId
 * @param {boolean} topTabPriority
 * @param {Map<string, string>} [owners] - Filled with each claimed item and the name of the first tab claiming it
 * @returns {Set<string>|null}
 */
export function claimedBeforeTab(config, tabId, topTabPriority, owners) {
    const claimed = new Set();
    const add = (tab) => {
        for (const hrid of tab.items) {
            if (hrid === LINEBREAK_HRID) continue;
            if (!claimed.has(hrid)) owners?.set(hrid, tab.name);
            claimed.add(hrid);
        }
    };
    const addAll = (tab) => {
        add(tab);
        tab.children.forEach(addAll);
    };
    let found = false;
    const walk = (tabs) => {
        for (const tab of tabs) {
            if (found) return;
            if (tab.id === tabId) {
                found = true;
                return;
            }
            const plan = tabClaimPlan(tab, topTabPriority);
            if (plan.own) add(tab);
            if (plan.descendants) tab.children.forEach(addAll);
            else walk(tab.children);
        }
    };
    walk(config?.tabs || []);
    return found ? claimed : null;
}

/**
 * The entries a tab draws, in its own order: the tab's `items` less what the tabs above it have claimed
 * ({@link claimedBeforeTab}, so an earlier tab's open or collapsed state and the topmost-tab setting count).
 * Line breaks are dropped. With no config (or a tab the config no longer holds) it is the tab's own entries; a tab a
 * collapsed ancestor hides draws none.
 * @param {Object|null|undefined} config
 * @param {{id?: string, items: string[]}} tab
 * @param {{topTabPriority?: boolean}} [options]
 * @returns {string[]}
 */
export function shownTabEntries(config, tab, { topTabPriority = true } = {}) {
    const items = (tab?.items || []).filter((hrid) => hrid !== LINEBREAK_HRID);
    if (!config?.tabs || !tab?.id || !findTab(config, tab.id)) return items;
    const claimed = claimedBeforeTab(config, tab.id, topTabPriority);
    if (!claimed) return [];
    return items.filter((hrid) => !claimed.has(hrid));
}

// ---------------------------------------------------------------------------
// Loadout binding helpers
// ---------------------------------------------------------------------------

/**
 * Strip the +N enhancement suffix from an HRID to get the base item
 * @param {string} hrid - e.g. "/items/sword+3"
 * @returns {string} e.g. "/items/sword"
 */
export function getBaseHrid(hrid) {
    const plusIdx = hrid.lastIndexOf('+');
    if (plusIdx === -1) return hrid;
    const suffix = hrid.substring(plusIdx + 1);
    return /^\d+$/.test(suffix) ? hrid.substring(0, plusIdx) : hrid;
}

/**
 * What a binding's list says about its loadout, for the id to prove it still belongs to the binding: the base items,
 * sorted, so an enhancement level moving does not change it.
 * @param {string[]} items
 * @returns {string}
 */
export function bindingSignature(items) {
    return [...new Set((items || []).map(getBaseHrid))].sort().join('|');
}

/**
 * Record which items were added from a loadout
 *
 * `loadoutId` is stored beside the name in `tab.loadoutBindingIds` (`{ [loadoutName]: { id, sig } }`, optional), `sig`
 * being the binding's `bindingSignature` as this build last wrote it. The id is trusted only while `sig` still matches
 * the binding, so a binding another build rewrote or replaced (it never touches the id) is read by name again. A name
 * that already holds items from another loadout (no id on record, or a different one) is ambiguous, so its id is
 * dropped and readers fall back to the name, as they do for a record from before ids existed.
 * @param {Object} config
 * @param {string} tabId
 * @param {string} loadoutName
 * @param {string[]} items - HRIDs added from this loadout
 * @param {string|number} [loadoutId] - The loadout's id
 * @returns {Object} new config
 */
export function addLoadoutBinding(config, tabId, loadoutName, items, loadoutId) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result) return c;
    if (!result.tab.loadoutBindings) result.tab.loadoutBindings = {};
    const isNew = !Object.hasOwn(result.tab.loadoutBindings, loadoutName);
    // `isNew` is an own-key test: a loadout may be named "constructor"
    const existing = isNew ? [] : result.tab.loadoutBindings[loadoutName] || [];
    // Merge new items into the binding (avoid duplicates)
    const merged = new Set(existing);
    for (const h of items) merged.add(h);
    result.tab.loadoutBindings[loadoutName] = [...merged];
    const recorded = result.tab.loadoutBindingIds?.[loadoutName];
    const recordedId = recorded && typeof recorded === 'object' ? recorded.id : undefined;
    if (loadoutId !== undefined && loadoutId !== null && loadoutId !== '') {
        const id = String(loadoutId);
        if (isNew || (recordedId === id && recorded.sig === bindingSignature(existing))) {
            if (!result.tab.loadoutBindingIds) result.tab.loadoutBindingIds = {};
            result.tab.loadoutBindingIds[loadoutName] = {
                id,
                sig: bindingSignature(result.tab.loadoutBindings[loadoutName]),
            };
        } else if (recorded !== undefined) {
            delete result.tab.loadoutBindingIds[loadoutName];
            if (Object.keys(result.tab.loadoutBindingIds).length === 0) delete result.tab.loadoutBindingIds;
        }
    }
    return c;
}

/**
 * The loadout a binding means, by its recorded id.
 *
 * Null when no id is recorded, it is not among the snapshots (an older record, a deleted loadout), or its signature no
 * longer matches the binding (another build rewrote it, so the id may be another binding's), and the caller goes by
 * name. Otherwise the id wins even when another loadout now holds the bound name (the loadout was renamed).
 * @param {Object} snapshots - The loadout snapshots, by loadout id
 * @param {Object} tab - The tab holding the binding
 * @param {string} loadoutName - The bound name
 * @returns {Object|null} The snapshot, or null to go by name
 */
export function snapshotForBinding(snapshots, tab, loadoutName) {
    const entry = tab?.loadoutBindingIds?.[loadoutName];
    if (!entry || typeof entry !== 'object' || entry.id === undefined || !snapshots) return null;
    if (entry.sig !== bindingSignature(tab.loadoutBindings?.[loadoutName])) return null;
    return snapshots[entry.id] || null;
}

/**
 * Check whether any other loadout binding on the tab still references an item
 * @param {Object} tab
 * @param {string} excludeLoadoutName - Binding to skip (the one being synced)
 * @param {string} itemHrid
 * @returns {boolean}
 */
function isBoundElsewhere(tab, excludeLoadoutName, itemHrid) {
    for (const [name, items] of Object.entries(tab.loadoutBindings || {})) {
        if (name === excludeLoadoutName) continue;
        if (items.includes(itemHrid)) return true;
    }
    return false;
}

/**
 * Sync a tab's loadout binding against a new snapshot.
 * Matches items by base HRID to detect enhancement level changes.
 * Items still referenced by another binding on the same tab are preserved.
 *
 * The binding is the loadout as last synced, and what the next sync diffs against, so it has to
 * be kept even when the tab's items did not move (an item removed from the tab by hand and then
 * dropped from the loadout): `bindingChanged` says it moved on and the config needs saving.
 * @param {Object} config
 * @param {string} tabId
 * @param {string} loadoutName
 * @param {string[]} newSnapshotItems - Current items from the loadout snapshot
 * @returns {{ config: Object, changed: boolean, bindingChanged: boolean }} `changed`: the tab's
 *   items changed
 */
export function syncLoadoutBinding(config, tabId, loadoutName, newSnapshotItems) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result || !result.tab.loadoutBindings?.[loadoutName]) {
        return { config: c, changed: false, bindingChanged: false };
    }

    const tab = result.tab;
    const oldBound = tab.loadoutBindings[loadoutName];
    const oldByBase = new Map(oldBound.map((h) => [getBaseHrid(h), h]));
    const newByBase = new Map(newSnapshotItems.map((h) => [getBaseHrid(h), h]));
    let changed = false;
    // One time for every tombstone and the items stamp, so the removals read as made by this copy
    const now = serverNow();

    // Enhancement level changed → swap in items[]
    for (const [base, newHrid] of newByBase) {
        const oldHrid = oldByBase.get(base);
        if (oldHrid && oldHrid !== newHrid) {
            const idx = tab.items.indexOf(oldHrid);
            if (idx === -1) continue;
            if (isBoundElsewhere(tab, loadoutName, oldHrid)) {
                // Another loadout on this tab still uses the old item — keep it
                // and add the new one alongside
                if (!tab.items.includes(newHrid)) {
                    tab.items.push(newHrid);
                    clearItemTombstone(c, tabId, newHrid);
                    changed = true;
                }
            } else if (tab.items.includes(newHrid)) {
                tab.items.splice(idx, 1);
                tombstoneItem(c, tabId, oldHrid, now);
                changed = true;
            } else {
                tab.items[idx] = newHrid;
                tombstoneItem(c, tabId, oldHrid, now);
                clearItemTombstone(c, tabId, newHrid);
                changed = true;
            }
        }
    }

    // Items removed from loadout → remove from items[] unless another binding
    // on this tab still references them
    for (const [base, oldHrid] of oldByBase) {
        if (newByBase.has(base)) continue;
        if (isBoundElsewhere(tab, loadoutName, oldHrid)) continue;
        const filtered = tab.items.filter((h) => h !== oldHrid);
        if (filtered.length !== tab.items.length) {
            tab.items = filtered;
            tombstoneItem(c, tabId, oldHrid, now);
            changed = true;
        }
    }

    // Items added to loadout → append to items[]
    for (const [base, newHrid] of newByBase) {
        if (!oldByBase.has(base) && !tab.items.includes(newHrid)) {
            tab.items.push(newHrid);
            clearItemTombstone(c, tabId, newHrid);
            changed = true;
        }
    }

    // Items only, never `updatedAt`: an automatic sync must not win the tab's name and color (`itemsStampOf`)
    if (changed) stampItems(tab, now);

    // Update binding to reflect new state
    const bindingChanged =
        oldBound.length !== newSnapshotItems.length || oldBound.some((h, i) => h !== newSnapshotItems[i]);
    // The id moves with the binding only when it still proved itself against the binding this sync started from. A
    // stale id (another build rewrote the binding, so its sig no longer matches) is dropped, never re-signed: a fresh
    // sig would make it trusted again and pull the tab onto that unrelated loadout on the next update
    const entry = tab.loadoutBindingIds?.[loadoutName];
    const idProven = entry?.id !== undefined && entry.sig === bindingSignature(oldBound);
    tab.loadoutBindings[loadoutName] = [...newSnapshotItems];
    if (idProven) {
        entry.sig = bindingSignature(newSnapshotItems);
    } else if (entry !== undefined) {
        delete tab.loadoutBindingIds[loadoutName];
        if (Object.keys(tab.loadoutBindingIds).length === 0) delete tab.loadoutBindingIds;
    }
    return { config: c, changed, bindingChanged };
}

/**
 * Remove orphaned bindings (loadout no longer exists) and their exclusive items.
 * Items that appear in other remaining bindings are preserved.
 * @param {Object} config
 * @param {string} tabId
 * @param {Set<string>} currentSnapshotNames - Set of loadout names that currently exist, plus any binding name whose
 *   loadout is still found by its id (a renamed loadout is not an orphan)
 * @returns {{ config: Object, changed: boolean }}
 */
export function cleanOrphanedBindings(config, tabId, currentSnapshotNames) {
    const c = clone(config);
    const result = _findNode(c.tabs, tabId);
    if (!result || !result.tab.loadoutBindings) return { config: c, changed: false };

    const tab = result.tab;
    const orphanedNames = Object.keys(tab.loadoutBindings).filter((n) => !currentSnapshotNames.has(n));
    if (orphanedNames.length === 0) return { config: c, changed: false };

    // Collect items still tracked by non-orphaned bindings
    const stillBound = new Set();
    for (const [name, items] of Object.entries(tab.loadoutBindings)) {
        if (!orphanedNames.includes(name)) {
            items.forEach((h) => stillBound.add(h));
        }
    }

    // Remove orphaned bindings and their exclusive items
    const now = serverNow();
    for (const orphanName of orphanedNames) {
        const orphanItems = tab.loadoutBindings[orphanName] || [];
        for (const hrid of orphanItems) {
            if (!stillBound.has(hrid)) {
                const shorter = tab.items.filter((h) => h !== hrid);
                if (shorter.length !== tab.items.length) {
                    tombstoneItem(c, tabId, hrid, now);
                    // Items only, as `syncLoadoutBinding`
                    stampItems(tab, now);
                }
                tab.items = shorter;
            }
        }
        delete tab.loadoutBindings[orphanName];
        if (tab.loadoutBindingIds) delete tab.loadoutBindingIds[orphanName];
    }
    if (tab.loadoutBindingIds && Object.keys(tab.loadoutBindingIds).length === 0) delete tab.loadoutBindingIds;

    return { config: c, changed: true };
}

// ---------------------------------------------------------------------------
// Internal tree traversal helpers
// ---------------------------------------------------------------------------

/**
 * Find a node by id in a tab tree, returning { tab, parent }
 * @param {Array} tabs
 * @param {string} id
 * @param {Object|null} parent
 * @returns {{ tab: Object, parent: Object|null } | null}
 */
function _findNode(tabs, id, parent = null) {
    for (const tab of tabs) {
        if (tab.id === id) return { tab, parent };
        if (tab.children.length > 0) {
            const found = _findNode(tab.children, id, tab);
            if (found) return found;
        }
    }
    return null;
}

/**
 * Remove a node by id from a tab tree (mutates the array)
 * @param {Array} tabs
 * @param {string} id
 * @returns {boolean} true if removed
 */
function _removeFromArray(tabs, id) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx !== -1) {
        tabs.splice(idx, 1);
        return true;
    }
    for (const tab of tabs) {
        if (_removeFromArray(tab.children, id)) return true;
    }
    return false;
}

/**
 * Walk all tabs depth-first, calling fn(tab) on each
 * @param {Array} tabs
 * @param {Function} fn
 */
function _walkTabs(tabs, fn) {
    for (const tab of tabs) {
        fn(tab);
        if (tab.children.length > 0) _walkTabs(tab.children, fn);
    }
}
