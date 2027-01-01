/**
 * Settings Storage Module
 * Handles persistence of settings to chrome.storage.local
 */

import storage from './storage.js';
import { settingsGroups } from './settings-schema.js';
import { DEVICE_LOCAL_SETTING_IDS } from './device-local-settings.js';
import { isTabConfigKey, restampRestoredTabConfig } from '../utils/restored-tab-config.js';
import { restampRestoredRecord } from '../utils/restored-curated-records.js';

/**
 * Whether a schema type stores its state as a boolean (.isTrue)
 * @param {string} type - Setting type from the schema
 * @returns {boolean}
 */
/**
 * The one value a stored or built setting entry carries: `.value` when it
 * has one, else `.isTrue`.
 * @param {Object} entry - A settings-map entry
 * @returns {*} Its value
 */
function valueOf(entry) {
    if (!entry || typeof entry !== 'object') return undefined;
    return Object.hasOwn(entry, 'value') ? entry.value : entry.isTrue;
}

/**
 * What a change stamp is taken on: the value, and whether the player typed it (`entry.typed`, on the bench fields
 * of the enhancement simulator). Typing the value already stored is a change, so the mark reaches other devices.
 */
function stampedValue(entry) {
    return entry?.typed === true ? [valueOf(entry), 'typed'] : valueOf(entry);
}

function isBooleanType(type) {
    return type === 'checkbox' || type === 'checkboxWithButton';
}

/**
 * A stored value reduced to the form two of them should be compared in.
 *
 * Only colors need it so far: `<input type="color">` always hands back
 * lowercase hex, while a schema default may be written any way at all
 * (`color_remaining_xp` says `#FFFFFF`), so a byte comparison reads two
 * spellings of the same white as a disagreement between characters. Used for
 * the carry-over's comparisons only — what gets *stored* is always the entry as
 * the character wrote it.
 *
 * @param {Object} entry - A settings-map entry
 * @param {string} [type] - The schema type of the setting
 * @returns {*} Its value, normalised for comparison
 */
function comparableValue(entry, type) {
    const value = valueOf(entry);
    return type === 'color' && typeof value === 'string' ? value.trim().toLowerCase() : value;
}

/**
 * Schema defaults that changed after release, and the value they changed from.
 *
 * A changed schema default only reaches a fresh install. The saved map is
 * written whole — every setting the schema had at save time is in it, chosen or
 * not — so an existing user holds the *old* default as an explicit stored
 * value, and the merge below faithfully restores it forever. That is right for
 * a setting the user actually picked and wrong for one they never touched, and
 * storage cannot tell the two apart.
 *
 * So each entry is rewritten exactly once, guarded by a persisted flag: an old
 * default is nudged to the new one on the first load that sees it, and after
 * that the user's value is theirs. Someone who deliberately re-picks the old
 * value keeps it, because the flag has already been set.
 *
 * `from` is the value being replaced — anything else stays put, since a user
 * who chose a third option was never sitting on the old default.
 */
const DEFAULT_REWRITES = [
    // Replaying the live fight runs the real combat engine hundreds of times
    // mid-fight; it should be opt-in rather than something every player pays for
    { id: 'labyrinthLiveCombatSim', field: 'isTrue', from: true, to: false },
    // Routing unrevealed rooms as clearable sends players through rooms that
    // turn out to need a shroud they did not bring
    { id: 'labyrinthPathUnknownMode', field: 'value', from: 'clearable', to: 'shroud' },
    // enhanceSim_baseItemCraftingCost's schema default moved false -> true, but
    // this one is not the "existing user's choice" case the other entries
    // above are not touching: its only reader used to be config.isFeatureEnabled
    // via the legacy features map, which answered true for any key outside
    // that map regardless of what was stored — so the checkbox never actually
    // gated anything. A stored `false` here, whether from an untouched default
    // or from a player who ticked it off believing it did something, was
    // equally inert either way and cannot represent a real preference. Now
    // that the gate reads the schema (see config.js's isFeatureEnabled), that
    // stored false would start being honoured for the first time and silently
    // flip the enhancement path's base-item cost for every existing user.
    // Nudging it to the new default restores the behaviour everyone already
    // had.
    { id: 'enhanceSim_baseItemCraftingCost', field: 'isTrue', from: false, to: true },
    // Batch v3. The listing-age dropdown's default is 'both', but an existing
    // character never sees it: KEY_MIGRATIONS derives the dropdown from the
    // three switches it replaced, so anyone whose old switches were off or
    // partly on landed short of the new default. The maintainer asked for every
    // existing character to be moved to 'both' once (2026-09-17); a character
    // that re-picks a narrower option afterwards keeps it, as the flag is set.
    { batch: 'v3', id: 'market_listingAge', field: 'value', from: 'off', to: 'both' },
    { batch: 'v3', id: 'market_listingAge', field: 'value', from: 'myListings', to: 'both' },
    { batch: 'v3', id: 'market_listingAge', field: 'value', from: 'orderBook', to: 'both' },
    // Batch v4. A K mark now means "sell" by default (the maintainer asked for it, 2026-10-10), and
    // existing characters move too, including ones already stored as 'keep'. The marks themselves
    // are retired separately (features/market/self-use-wanted.js stamps its record), since marks
    // made under "keep these" would invert silently. A character that re-picks 'keep' afterwards
    // stays on it, as the flag is set.
    { batch: 'v4', id: 'selfUse_markMeaning', field: 'value', from: 'keep', to: 'sell' },
    // Batch v5. The "Instead of buying" lines lead with the hourly saving by default, for everyone
    // (maintainer, 2026-12-16). Existing characters stored 'perUnit', the old default, and move once;
    // a character that re-picks 'perUnit' afterwards keeps it, as the flag is set.
    { batch: 'v5', id: 'itemTooltip_alchemyInsteadHeadline', field: 'value', from: 'perUnit', to: 'perHour' },
];

/**
 * Checkbox defaults that flipped for NEW players only (mostly false -> true).
 *
 * Add the id here in the same change that flips a schema default, with
 * `previous` set to the value existing players were running on. A player who
 * already has a saved settings map and no stored entry for the id (they never
 * touched it) is written `previous` once, so the flip never reaches them. A
 * fresh install has no saved map and takes the schema default; a stored value,
 * either way, is left alone.
 *
 * Needed because loadSettings builds from schema defaults and overlays only the
 * stored keys, and because nothing else stores an untouched switch: the
 * what's-new hold-back (`whatsNew_newDefaultsOff`) only persists switches that
 * arrive enabled, so a player on it still has no stored false for an id that
 * was already in their known list. Not a DEFAULT_REWRITES case — nothing stored
 * is rewritten, only absent ids are filled in.
 *
 * Checked on every load (see applyPinnedPreviousDefaults): a map missing one of
 * these ids is an older player's, and the id is stored as its previous value.
 */
const PINNED_PREVIOUS_DEFAULTS = [
    { batch: 'p1', id: 'market_enhanceProfitPerHour', previous: false },
    { batch: 'p1', id: 'labyrinthMissingSuppliesButton', previous: false },
    { batch: 'p1', id: 'labyrinthRoomDistribution', previous: false },
    { batch: 'p1', id: 'enhanceSim_protectionMarketplaceButton', previous: false },
    { batch: 'p1', id: 'combatProfileButton', previous: false },
    { batch: 'p1', id: 'guildMembersShowGameMode', previous: false },
    // The other way round: on by default until 2026-11, off for new players since
    { batch: 'p2', id: 'guildTrialAutoOpenScoreboard', previous: true },
    // Scroll chips on every action panel: on for new players only. Nothing is selected by default, so a
    // new player's figures are the real ones until they press a chip; existing players keep it off and are
    // offered it once in the update popup (whats-new-core.js REOFFERED_SETTINGS)
    { batch: 'p3', id: 'simulateScrollEffects', previous: false },
    { batch: 'p3', id: 'itemTooltip_multiActionProfit', previous: false },
    // Ability books under Current Assets: on for new players only (2026-11-05); existing players keep the
    // split they had, and the update popup offers the switch once (whats-new-core.js REOFFERED_SETTINGS)
    { batch: 'p4', id: 'networth_abilityBooksAsInventory', previous: false },
    // Upgrade advisors priced by the preferred acquisition route: on for new players only (2026-11-11); an
    // existing player keeps the advisor's own quote until they turn it on
    { batch: 'p5', id: 'upgradeAdvisor_compareRoutes', previous: false },
    // The split sync layout: on for new players only (2026-12-05). Untouched, it only picks the layout of a new
    // gist (a write follows the gist's own), and an existing player's new gist stays readable to older builds
    { batch: 'p6', id: 'sync_splitGist', previous: false },
    // The Enhancement Tracker (itself off by default) only on the Enhancing screen: for new players only (2026-12-31)
    { batch: 'p7', id: 'enhancementTracker_showOnlyOnEnhancingScreen', previous: false },
];

/**
 * Settings a player chooses only by setting them, one at a time: a write that lands a whole map (an import, a
 * copy to other characters, Reset to defaults, a save with no dirty tracking) stamps a value it changes for these
 * as a fill, never as a choice. (It is also device-local in sync, sync-payload DEVICE_LOCAL_SETTING_IDS, so a
 * pull or a full-backup restore never chooses it either.)
 *
 * `sync_splitGist` chosen means "write the split layout over any gist", which locks out every device on a build
 * older than 3.97.0; left unchosen, sync follows the layout the gist already has (sync-manager `_writeLayout`),
 * and switches a chunk gist to split only once its manifest shows every writer reads it (sync-devices.js).
 * Its default is on for new installs, so a map from a new install, landed whole, would otherwise read as that
 * choice made.
 */
const CHOSEN_BY_HAND_ONLY = ['sync_splitGist'];

/** The batch an entry belongs to when it does not name one */
const DEFAULT_REWRITE_BATCH = 'v2';

/**
 * Pass as `saveSettings`' second argument to write the whole map, every id of
 * it, over what is stored — the deliberate reset to defaults. Named rather than
 * implied by omission so a caller that simply forgot to say what it changed
 * cannot silently get the destructive write. See `saveSettings`.
 *
 * Reached as `settingsStorage.SAVE_ALL_KEYS` rather than as a named export:
 * rollup maps this module to the `Toolasha.Core.settingsStorage` global, so a
 * caller in another bundle gets the singleton and nothing else — a named import
 * would compile to `undefined` there and quietly fall through to the scoped
 * write. Hanging it off the singleton means every bundle reads the one symbol.
 * @type {symbol}
 */
const SAVE_ALL_KEYS = Symbol('settings.saveAllKeys');

/**
 * Flag prefix; the batch name and character key complete it.
 *
 * A new batch gets a new name rather than bumping one shared suffix, so adding
 * one cannot re-run the older entries over a value the user has since re-picked
 * by hand — the older batch's flag stays set and its entries stay done.
 */
const DEFAULT_REWRITE_FLAG_KEY = 'settings_default_rewrites';

/**
 * Checkboxes that became selects, and the select value each boolean stands for.
 *
 * Read on every load, not once: an older build loaded on the same profile, or
 * synced in from another device, keeps writing the bare `.isTrue` shape after
 * the one-time key migration has run. That write is the newest intent, and
 * without this the select would fall back to its schema default.
 */
const BOOLEAN_TO_SELECT = {
    actionBar_showTimeRemaining: (isTrue) => (isTrue ? 'both' : 'none'),
    formatting_useKMBFormat: (isTrue) => (isTrue ? 'compact' : 'full'),
};

/**
 * Settings replaced by other settings, carried across once.
 *
 * Not a DEFAULT_REWRITES case: no default changed. A setting was split, and a
 * user who had the old one on must find the new ones on. Each `from` that is
 * stored on is copied as on into every `to` the stored map does not already
 * have a value for; a `from` that is off or absent writes nothing, which leaves
 * the new settings on their schema default.
 *
 * The old entry is left where it is. The save paths carry ids the schema no
 * longer names, so it would survive anyway — and keeping it means an older
 * build loaded on the same profile still reads the value it knows.
 *
 * Every entry carries a `once` id, and the ids that have run are recorded per
 * character, so each entry runs exactly once for a save file no matter how many
 * entries are added later. A single batch flag could not do that: adding an
 * entry meant bumping the flag, which re-ran every older entry too — harmless
 * for the seeding entries (they stand back from an id that already holds a
 * value) and not harmless at all for a reconciling one, which overwrites ids
 * the user may since have re-picked by hand. See {@link applyKeyMigrations}.
 */
const KEY_MIGRATIONS = [
    // This action-bar choice used to be one checkbox controlling both figures.
    // Replace the stored entry itself so a later save never carries the old
    // `.isTrue` field alongside the select's value.
    {
        once: 'actionBarTimeDisplay',
        reconcile: (saved) => {
            const old = saved.actionBar_showTimeRemaining;
            if (!old || Object.hasOwn(old, 'value') || !Object.hasOwn(old, 'isTrue')) return {};
            return {
                actionBar_showTimeRemaining: {
                    id: 'actionBar_showTimeRemaining',
                    type: 'select',
                    value: BOOLEAN_TO_SELECT.actionBar_showTimeRemaining(old.isTrue),
                },
            };
        },
    },
    // A short-lived upstream build placed the queue choice in Action Bar before
    // moving it to Action Queue. Preserve that choice if such a map is imported.
    {
        once: 'queueCompletionTimeStyleRename',
        from: ['actionBar_completionTimeStyle'],
        to: 'actionQueue_completionTimeStyle',
        derive: ([value]) => (['absolute', 'relative', 'both'].includes(value) ? value : undefined),
    },
    // The patient tick became one switch per side; the old one moved both
    {
        once: 'patientTickSides',
        from: 'profitCalc_patientTick',
        to: ['profitCalc_patientTickBuy', 'profitCalc_patientTickSell'],
    },
    // Eleven labyrinth sim-budget settings became three. A reconciling entry:
    // it decides for itself which ids to write, because two of the survivors
    // are ids the user already has stored
    { once: 'labyrinthSimBudget', reconcile: deriveLabyrinthSimBudget },
    // The alchemy "Instead of buying" gold rate and the crafting plan's gold/hr were
    // two boxes for one number, what an hour of the player's time is worth
    { once: 'timeValueGoldPerHour', reconcile: mergeTimeValueGoldPerHour },
    // Three switches answered one question — where to show listing age — and
    // nothing stopped a player setting them incoherently. The top-order-age
    // column is one of the two My Listings age columns, so it rides that side
    {
        once: 'marketListingAge',
        from: ['market_showListingAge', 'market_showTopOrderAge', 'market_showEstimatedListingAge'],
        to: 'market_listingAge',
        derive: ([listed, topOrder, orderBook]) => {
            const mine = Boolean(listed) || Boolean(topOrder);
            const book = Boolean(orderBook);
            if (mine && book) return 'both';
            if (mine) return 'myListings';
            if (book) return 'orderBook';
            return 'off';
        },
    },
    // The stack-value badge under two sort states, plus a second badge system on
    // the same tile. Both on is not expressible: the stack value wins, because
    // the category and custom-tab totals add up exactly what it shows
    {
        once: 'inventoryValueBadges',
        from: ['invSort_showBadges', 'invSort_badgesOnNone', 'invBadgePrices'],
        to: 'inv_valueBadges',
        derive: ([whenSorting, onNone, itemPrices]) => {
            if (onNone === 'Ask') return 'alwaysAsk';
            if (onNone === 'Bid') return 'alwaysBid';
            if (whenSorting) return 'sorting';
            if (itemPrices) return 'prices';
            return 'off';
        },
    },
];

/**
 * The alchemy gold rate folded into the crafting plan's gold/hr, which is now the one
 * "time value" setting. The crafting value wins when both are set; the old key is
 * dropped either way (a `null` entry deletes it).
 *
 * @param {Object} saved - The stored settings map (never null here)
 * @returns {Object<string, Object|null>} Entries by id; null removes the id
 */
function mergeTimeValueGoldPerHour(saved) {
    const OLD = 'itemTooltip_alchemyInsteadGoldPerHour';
    const NEW = 'actionPanel_craftingPlanGoldPerHour';
    if (!Object.hasOwn(saved, OLD)) return {};
    const next = { [OLD]: null };
    const oldValue = saved[OLD] ? Number(valueOf(saved[OLD])) : 0;
    const newValue = saved[NEW] ? Number(valueOf(saved[NEW])) : 0;
    if (oldValue > 0 && !(newValue > 0)) {
        next[NEW] = { id: NEW, type: 'number', value: oldValue };
    }
    return next;
}

/**
 * The labyrinth sim budget: eleven settings reconciled into three.
 *
 * Four "Uncapped" checkboxes (floor map, Automation tab, Single Sim, Upgrade),
 * two precisions with disagreeing defaults, and five ceilings in two units all
 * described one thing — how long a labyrinth simulation may run. They are now
 * `labyrinthSimCaps`, `labyrinthSimPrecision` and `labyrinthSimMaxHours`.
 *
 * Unlike the `from`/`to` entries above, this one *reconciles* rather than
 * seeds: two of the three survivors are ids the user already has stored, so a
 * stored value is the thing being merged, not a reason to stand back. Each rule
 * below is chosen so nobody has to re-pick anything and nobody's existing run
 * gets shorter:
 *
 * - **Caps.** Any one of the four uncaps stored on means the user had asked
 *   some panel to run to precision, so the merged choice is 'precision'. All
 *   four off — or absent — is 'capped', today's default.
 * - **Precision.** `labyrinthSimPrecision` survives: it governs four surfaces
 *   to the Automation tab's one, it has a real default (1) where the
 *   automation knob's 0 was a "follow the other one" sentinel, and the schema
 *   test pins its help text. A user who tuned only the automation knob (a real
 *   value, map precision still at its default) gets that value carried across,
 *   since it was their one deliberate choice about precision.
 * - **Hours.** The largest of the three stored ceilings wins. A ceiling is a
 *   backstop rather than a target, so taking the max cannot turn an answer the
 *   user gets today into a "(capped)" one. Unattended floor passes do not pay
 *   for that generosity: they keep their own tighter bound in
 *   `labyrinth-sim-cache.js`.
 *
 * The two per-panel max-*fights* numbers are not carried: the merged capped
 * rule uses the module's standard fight budget, which is exactly what both of
 * them defaulted to.
 *
 * @param {Object} saved - The stored settings map (never null here)
 * @returns {Object<string, Object>} New entries by id, for ids that should change
 */
function deriveLabyrinthSimBudget(saved) {
    const next = {};
    const stored = (id) => (saved[id] ? valueOf(saved[id]) : undefined);

    // Caps: a brand-new id, so it is only ever written here — and only when a
    // panel was actually uncapped. All four off means 'capped', which is the
    // schema default the loader already supplies, so writing it would be churn
    // on every existing player's first load for no change in behaviour.
    const anyUncapped = [
        'labyrinthTileUncapped',
        'labyrinthAutomationUncapped',
        'labyrinthSimUncapped',
        'labyrinthUpgradeUncapped',
    ].some((id) => Boolean(stored(id)));
    if (anyUncapped && !saved.labyrinthSimCaps) {
        next.labyrinthSimCaps = { id: 'labyrinthSimCaps', type: 'select', value: 'precision' };
    }

    // Precision: the automation knob only wins when it was the only one tuned
    const mapPrecision = Number(stored('labyrinthSimPrecision'));
    const autoPrecision = Number(stored('labyrinthAutomationSimPrecision'));
    const mapUntouched = !(mapPrecision > 0) || mapPrecision === 1;
    if (autoPrecision > 0 && autoPrecision !== mapPrecision && mapUntouched) {
        next.labyrinthSimPrecision = {
            id: 'labyrinthSimPrecision',
            type: 'number',
            value: Math.min(10, Math.max(0.1, autoPrecision)),
        };
    }

    // Hours: the most generous of the ceilings the user actually had
    const hours = ['labyrinthRecommendSimHours', 'labyrinthSimMaxHours', 'labyrinthUpgradeMaxHours']
        .map((id) => Number(stored(id)))
        .filter((value) => value > 0);
    if (hours.length) {
        const merged = Math.min(100000, Math.max(1, Math.floor(Math.max(...hours))));
        if (merged !== Number(stored('labyrinthSimMaxHours'))) {
            next.labyrinthSimMaxHours = { id: 'labyrinthSimMaxHours', type: 'number', value: merged };
        }
    }

    return next;
}

/**
 * Per character, the `once` ids of the key migrations that have already run.
 *
 * Add a new entry to KEY_MIGRATIONS with a `once` id nothing has recorded and
 * it runs on the next load, for everyone, without disturbing the entries that
 * ran before it. Nothing here ever needs bumping.
 */
const KEY_MIGRATION_STATE_KEY = 'settings_key_migrations_applied';

/**
 * The batch flags earlier builds set, and what each of them means was applied.
 *
 * Read only when a save file has no record of its own — the first load on a
 * build that has this — and newest first, so a profile carrying both is read as
 * the later one. Without this a profile flagged under a batch would re-run every
 * entry that batch had already applied, which is the failure the per-entry
 * record exists to stop.
 */
const LEGACY_KEY_MIGRATION_FLAGS = [
    {
        key: 'settings_key_migrations_v2',
        entries: ['patientTickSides', 'labyrinthSimBudget', 'marketListingAge', 'inventoryValueBadges'],
    },
    { key: 'settings_key_migrations_v1', entries: ['patientTickSides'] },
];

// Task data stored per character under a `_<charId>` suffix, outside the
// settings map (task-reroll-protection.js / task-auto-reroll.js) — copied along
// with the map so "make this alt like my main" carries the task lists too
const TASK_CHARACTER_SCOPED_PREFIXES = ['taskProtectedHrids', 'taskAutoRerollHrids'];

/**
 * Key prefixes that must never travel in a settings file, in or out.
 *
 * The literal is repeated from `utils/full-backup.js`'s
 * `DEVICE_LOCAL_KEY_PREFIXES` rather than imported: this is a Core module and
 * Core loads before Utils, so a module-level import of the shared constant
 * would be undefined at load. A test pins the two lists together instead.
 *
 * `toolasha_local_` holds the preserved chat history
 * (`features/chat/chat-history-persistence.js`) — every chat tab's markup,
 * whisper tabs included. Out, because a settings export is exactly the file
 * people paste into a chat when they want help with a setting. In, because a
 * file written by an older build (or by another player) can still carry the
 * key, and importing it would plant someone else's whispers on this machine
 * exactly as if they had been typed here — the same both-directions rule the
 * sync payload and the full backup already follow.
 *
 * `toolasha_sync_` is the sync's per-device bookkeeping (see full-backup.js).
 */
const DEVICE_LOCAL_KEY_PREFIXES = ['toolasha_local_', 'toolasha_sync_'];

/**
 * The settings that are credentials (the GitHub token, the sync passphrase): the schema's masked fields. A
 * settings export never carries them, and an import that lacks one keeps the one this device holds.
 * @returns {string[]} Setting ids
 */
function secretSettingIds() {
    return Object.values(settingsGroups).flatMap((group) =>
        Object.entries(group.settings)
            .filter(([, definition]) => definition.type === 'password')
            .map(([id]) => id)
    );
}

/**
 * A stored settings map without its credentials, in the form it was stored in (object or JSON text). One that
 * cannot be read as a map cannot be shown to be free of them, so it is left out.
 * @param {*} value - Stored value
 * @returns {*} The cleaned copy, or undefined to leave the key out
 */
function withoutSecrets(value) {
    const map = parseMap(value);
    if (!map) return undefined;
    const cleaned = { ...map };
    for (const id of secretSettingIds()) delete cleaned[id];
    return typeof value === 'string' ? JSON.stringify(cleaned) : cleaned;
}

/**
 * A stored entry holding a setting's schema default, in the shape of another entry for it.
 * @param {string} id - Setting id
 * @param {Object} shape - An entry for that id
 * @returns {Object}
 */
function defaultEntry(id, shape) {
    const definition = Object.values(settingsGroups).find((group) => group.settings[id])?.settings[id];
    const entry = { ...shape };
    if (Object.hasOwn(entry, 'isTrue')) entry.isTrue = definition?.default ?? false;
    if (Object.hasOwn(entry, 'value')) entry.value = definition?.default ?? '';
    return entry;
}

/**
 * The sync settings (the sync group). A settings file never sets any of them: files get shared, and another
 * player's could start this device syncing, widen what it uploads, or stop a running sync.
 * @returns {string[]} Setting ids
 */
function syncSettingIds() {
    return Object.keys(settingsGroups.sync?.settings ?? {});
}

/**
 * An imported settings map with the listed settings taken from this device, never from the file: what is stored
 * here stays, and nothing stored here means nothing written.
 * @param {*} value - The map from the file (object or JSON text)
 * @param {Object|null} before - The map this device holds under the same key
 * @param {Iterable<string>} held - The settings this device keeps
 * @returns {*} The value to write, in the form it came in
 */
function withHeldSettings(value, before, held) {
    const map = parseMap(value);
    if (!map) return value;
    const next = { ...map };
    let changed = false;
    for (const id of held) {
        if (before?.[id] !== undefined) next[id] = before[id];
        else if (id in next) delete next[id];
        else continue;
        changed = true;
    }
    if (!changed) return value;
    return typeof value === 'string' ? JSON.stringify(next) : next;
}

/**
 * An imported character map for a device with nothing stored: the held ids that a load would otherwise pin to an
 * older player's value are written as a new install has them.
 * @param {*} value - The map to write, held ids already left out
 * @param {*} original - The map from the file
 * @param {Set<string>} held - Ids a file never sets
 * @returns {{map: *, filled: Set<string>}} The map, and the ids written as defaults
 */
function withNewInstallValues(value, original, held) {
    const map = parseMap(value);
    const asked = parseMap(original);
    const filled = new Set();
    if (!map || !asked) return { map: value, filled };
    const next = { ...map };
    for (const { id } of PINNED_PREVIOUS_DEFAULTS) {
        if (!held.has(id) || next[id] || !asked[id]) continue;
        next[id] = defaultEntry(id, asked[id]);
        filled.add(id);
    }
    return { map: next, filled };
}

/**
 * A map that is this player's own copy (the settings mirror), with any credential it lacks filled from this device.
 * @param {*} value - The mirrored map
 * @param {Object|null} before - The map this device holds under the same key
 * @returns {*} The value to write
 */
function withLocalSecrets(value, before) {
    const map = parseMap(value);
    if (!map) return value;
    return withHeldSettings(
        value,
        before,
        secretSettingIds().filter((id) => valueOf(before?.[id]) && !valueOf(map[id]))
    );
}

/**
 * Whether a file's sync settings (credentials aside, which are reported on their own) differ from this device's.
 * The device-wide map speaks for a device; a character's own copy only where that map has no entry.
 * @param {Array<Object|null>} fileMaps - The file's maps, the device-wide one first
 * @param {Array<Object|null>} localMaps - This device's maps, in the same order
 * @returns {boolean} True when the file asked for something else
 */
function syncSettingsDiffer(fileMaps, localMaps) {
    const secrets = secretSettingIds();
    return syncSettingIds()
        .filter((id) => !secrets.includes(id))
        .some((id) => {
            const asked = fileMaps.find((map) => map?.[id])?.[id];
            if (!asked) return false;
            const held = localMaps.find((map) => map?.[id])?.[id];
            return valueOf(asked) !== (held ? valueOf(held) : settingsGroups.sync.settings[id].default);
        });
}

/**
 * Where the settings that belong to the account rather than to a character live.
 *
 * Deliberately under the same `script_settingsMap` prefix as the per-character
 * maps: `sync-payload.js` redacts, and preserves on the way back in, every key
 * that starts with it, so the token in here is stripped from an upload and never
 * planted by a pull for free. `_shared` is not a character id — ids are numeric —
 * so nothing that walks the known-characters roster can collide with it.
 */
const SHARED_SETTINGS_KEY = 'script_settingsMap_shared';

/**
 * Where each settings map's per-setting change stamps live:
 * `settings_changedAt_<map key>` → `{settingId: {at, seq, system?}}`.
 *
 * `at` is this device's clock when the stored value of that setting last
 * changed here, and `seq` the sync counter this device had reached then (a
 * tie-break only). Cross-device sync reads them so the later change of a
 * setting two devices both changed is the one kept
 * (`features/sync/sync-payload.js`, which repeats this literal — a feature
 * cannot be imported from core).
 *
 * Every path that writes a settings map stamps what it changed in the same
 * transaction, by comparing the entries before and after
 * (`_writeMapWithStamps`), so no path can forget a setting it touched and no
 * reader can see a new value under its old stamp. A write the player did not make — the first-load seed,
 * a key migration, a default rewrite, the account-wide carry-over — stamps
 * `{at: 0, system: true}`: older than any change a person made, so it never
 * beats one, while still saying "this build has an opinion here" against a
 * device that has never stamped the setting at all.
 */
const SETTING_STAMPS_PREFIX = 'settings_changedAt_';

/** Web Lock a settings read-modify-write holds, across every tab of the origin */
const SETTINGS_WRITE_LOCK = 'toolasha-settings-write';

/** Longest a save waits for that lock before writing without it */
const SETTINGS_WRITE_LOCK_WAIT_MS = 10000;

/** The sync's own record of how far this device has got, read for `seq` above */
const SYNC_SEQ_KEY = 'toolasha_sync_lastSyncedSeq';

/**
 * A settings map as an object, whether it was stored as one or as JSON text.
 * @param {*} value - Stored value
 * @returns {Object|null} The map, or null when it is not one
 */
function parseMap(value) {
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            return null;
        }
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * JSON with object keys sorted, so two equal entries compare equal.
 * @param {*} value - Any JSON value
 * @returns {string} Canonical text
 */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/**
 * Whole schema groups that belong to the device rather than to one character.
 *
 * `sync` because a GitHub token authenticates the *player*, not a character.
 * `colors` because a palette is how the script looks on this screen: nobody
 * wants their profit green on the main and a different green on the alt, and
 * before this every one of the 28 swatches had to be re-picked per character.
 */
const SHARED_SETTING_GROUPS = ['sync', 'colors'];

/**
 * Individual device-wide ids, for groups that are shared only in part.
 *
 * Number formatting is a reading preference — how *this player* likes to read a
 * number — not a per-character one. Quiet hours are the clock on the wall, and
 * the wall does not change when the character does. The rest of `notifications`
 * deliberately stays per character: a combat alt wanting death alerts while a
 * crafting alt does not is a real preference.
 *
 * The two thread settings describe the *machine*: how many cores there are to
 * spend on a simulation is not a question a character has its own answer to.
 * They are shared here and, unlike everything else in this map, carved out of
 * sync — an 8-core desktop's number landing on a laptop would quietly make the
 * simulator worse there. See `DEVICE_LOCAL_SETTING_IDS` in
 * `features/sync/sync-payload.js`.
 *
 * The two update-check settings describe the *install*: how often this copy of
 * the script asks whether a newer one exists has nothing to do with which
 * character is logged in. They do travel with sync, the same way the colors do.
 *
 * Text size, font and the game-text pair are how this player reads, like the
 * number format. They joined without a flag bump: they were new settings when
 * they joined, so no per-character value existed for a carry-over to find.
 *
 * The character-select status is shown on a screen no character is logged in on, for all of them at once, so
 * it has one answer. It was per character first, and v4 of the flag carries an existing "off" over.
 */
const SHARED_SETTING_IDS = [
    'formatting_useKMBFormat',
    'formatting_precision',
    'notifications_quietHoursEnabled',
    'notifications_quietHoursStart',
    'notifications_quietHoursEnd',
    'combatSim_maxThreads',
    'combatSim_uncapThreads',
    'combatSim_maxConcurrentSims',
    'combatSim_resimMaxMinutes',
    'labSim_allFightsSimBudget',
    'updateCheck',
    'updateCheckHours',
    'ui_textScale',
    'ui_fontFamily',
    'ui_gameText',
    'ui_gameTextScale',
    'characterSelect_activityStatus',
];

/**
 * Set once the one-time carry-over from the per-character maps has run and its
 * write actually landed. Device-wide, not per character: the carry-over reads
 * every character's map in one pass.
 *
 * Bump the suffix whenever the shared set grows, and name the ids that joined in
 * {@link SHARED_SCOPE_JOINED_IDS}. The carry-over never reconsiders an id the shared map already answers, nor,
 * on a device that ran the previous one, an id that one left per character because characters disagreed.
 *
 * Kept on this device (`LOCAL_ONLY_KEY_PREFIXES` in `sync-payload.js`): each device has its own per-character
 * copies to look at, and a flag pulled from another would skip them.
 */
const SHARED_SCOPE_FLAG_KEY = 'settings_shared_scope_v4';

/** The flag of the carry-over before this one */
const PREVIOUS_SHARED_SCOPE_FLAG_KEY = 'settings_shared_scope_v3';

/** The ids that joined the shared set with the current flag */
const SHARED_SCOPE_JOINED_IDS = ['characterSelect_activityStatus'];

/**
 * Where a carry-over that could not decide records what it found. Nothing shows it any more: the notice
 * never shipped, and settings-ui clears the record once per page. See
 * {@link SettingsStorage#migrateSharedSettings}.
 */
const SHARED_SCOPE_CONFLICT_KEY = 'settings_shared_scope_conflicts';

/**
 * Written on every entry this build creates for a setting whose default has changed (`formerDefaults` in the
 * schema). A stored entry without it was written by an older build, which held the former default for an untouched
 * field: the current default in it is therefore a value the player typed. Older builds ignore the field.
 */
const DEFAULTS_REV = 2;

/**
 * Whether a stored entry holds a value the player typed on a build from before the default changed.
 * @param {string} id - Setting id
 * @param {Object} stored - The stored entry
 * @returns {boolean}
 */
function typedOnOlderBuild(id, stored) {
    if (stored.defaultsRev !== undefined) return false;
    for (const group of Object.values(settingsGroups)) {
        const definition = group.settings[id];
        if (definition) {
            return Boolean(definition.formerDefaults) && canonical(stored.value) === canonical(definition.default);
        }
    }
    return false;
}

/**
 * Merge one stored entry onto a freshly built schema entry.
 *
 * Shared by the per-character merge and the account-wide overlay, so the two
 * cannot drift on the awkward cases below.
 *
 * @param {Object} target - Entry built from the schema, mutated in place
 * @param {Object} savedValue - The stored entry
 * @returns {void}
 */
function mergeStoredEntry(target, savedValue) {
    if (!target || !savedValue || typeof savedValue !== 'object') return;
    // Cleared too: the target may be the entry in hand, whose mark another tab has since reset
    if (savedValue.typed === true || typedOnOlderBuild(target.id, savedValue)) target.typed = true;
    else delete target.typed;
    // A non-boolean setting never keeps `.isTrue`: config's setters write
    // whichever field an entry already has, so a stray one would take the next
    // choice and leave `.value` at its default after a reload.
    if (Object.hasOwn(savedValue, 'isTrue') && isBooleanType(target.type)) {
        target.isTrue = savedValue.isTrue;
    }
    if (Object.hasOwn(savedValue, 'value')) {
        if (isBooleanType(target.type)) {
            // A boolean setting keeps its state in `.isTrue`, so a stored
            // `.value` beside it is not a second opinion — it is either the
            // old checkboxWithButton shape (which persisted its boolean in
            // `.value` alone) or the write of a setter that put the new
            // answer in the wrong field. Both mean `.value` holds the newer
            // intent, so it wins and the entry rebuilt from the schema keeps
            // no `.value` at all.
            //
            // The one case this gets wrong: a settings-panel change (which
            // wrote `.isTrue`) made AFTER the stray `.value` write in the
            // same session leaves `.isTrue` as the newer intent, and this
            // prefers `.value`. That window is narrow, cannot recur now the
            // setter deletes the field it did not write, and the alternative
            // is that every player who ticked a box on the buggy build stays
            // stuck with the value they tried to change.
            target.isTrue = !!savedValue.value;
        } else {
            target.value = savedValue.value;
        }
    }
}

class SettingsStorage {
    constructor() {
        this.storageKey = 'script_settingsMap'; // Legacy global key (used as template)
        this.storageArea = 'settings';
        this.currentCharacterId = null;
        this.currentCharacterName = null;
        this.knownCharactersKey = 'known_character_ids';
        /** Tail of the settings-write queue; see `_serializeWrite` */
        this._writeQueue = Promise.resolve();
        /**
         * Whether the last `loadSettings()` could actually read the store.
         * `storage.getJSON` answers a read that could not be made with the
         * default, which a loader takes for "nothing saved yet" — and the
         * next whole-map write would then put the schema defaults over the
         * user's settings. `false` says the map that came back is defaults
         * standing in for settings that could not be read, not settings.
         */
        this.lastLoadReadable = true;
        /**
         * What each map `loadSettings()` returned could read, by the map itself. Two loads overlap on a
         * character switch, and a flag on this instance would answer for whichever finished last.
         */
        this._loadReadability = new WeakMap();
        /** See SAVE_ALL_KEYS — carried on the instance so it crosses bundles */
        this.SAVE_ALL_KEYS = SAVE_ALL_KEYS;
        /** The account-wide settings map's storage key */
        this.SHARED_SETTINGS_KEY = SHARED_SETTINGS_KEY;
    }

    /**
     * Set the current character ID and name.
     * Must be called after character_initialized event.
     * @param {string} characterId
     * @param {string} [characterName]
     */
    setCharacterId(characterId, characterName) {
        this.currentCharacterId = characterId;
        if (characterName) this.currentCharacterName = characterName;
    }

    /**
     * Get the storage key for current character
     * Falls back to global key if no character ID set
     * @returns {string} Storage key
     */
    getCharacterStorageKey() {
        if (this.currentCharacterId) {
            return `${this.storageKey}_${this.currentCharacterId}`;
        }
        return this.storageKey; // Fallback to global key
    }

    /**
     * The setting IDs the *previous* build saved, before any merging.
     *
     * The saved map is written whole, so its keys are a fingerprint of the
     * schema of whatever script wrote it — including the upstream fork, which
     * uses the same storage keys. Diffing the current schema against this is
     * how a first run tells "arrived from another build of Toolasha, with
     * settings worth respecting" from "genuinely fresh install".
     *
     * @returns {Promise<Array<string>|null>} Stored IDs, or null when nothing
     *   has ever been saved
     */
    async storedSettingIds() {
        const saved = await storage.getJSON(this.getCharacterStorageKey(), this.storageArea, null);
        return saved ? Object.keys(saved) : null;
    }

    /**
     * Like `storedSettingIds`, but says whether the read itself worked. A
     * timed-out or failed read answers `{ readable: false }`, never an empty
     * list: callers that treat "nothing saved" as a fresh install must not be
     * handed a storage outage as one.
     * @returns {Promise<{readable: boolean, ids: Array<string>|null}>}
     */
    async tryStoredSettingIds() {
        const key = this.getCharacterStorageKey();
        const probed = await storage.tryGet(key, this.storageArea);
        if (probed === null) return { readable: false, ids: null };
        const saved = probed.found ? storage.parseJSON(probed.value, key, null) : null;
        return { readable: true, ids: saved ? Object.keys(saved) : null };
    }

    /**
     * The setting ids a player has changed, read from the change stamps of the character's map and of the
     * device-wide map. A stamp that is neither a system write (seed, migration, rewrite, pin) nor a fill
     * (a default this install added) is a value a person chose, here or on a synced device. A setting
     * left at its default has none, and neither has one set to the value it already had.
     * @returns {Promise<{readable: boolean, ids: Set<string>}>} `readable` false when a stamp record could not
     *   be read; a caller about to overwrite a value must then treat every id as changed
     */
    async tryPlayerChangedSettingIds() {
        const ids = new Set();
        for (const mapKey of [this.getCharacterStorageKey(), SHARED_SETTINGS_KEY]) {
            const key = `${SETTING_STAMPS_PREFIX}${mapKey}`;
            const probed = await storage.tryGet(key, this.storageArea);
            if (probed === null) return { readable: false, ids };
            const stamps = probed.found ? storage.parseJSON(probed.value, key, null) : null;
            if (!stamps || typeof stamps !== 'object' || Array.isArray(stamps)) continue;
            for (const [id, stamp] of Object.entries(stamps)) {
                if (stamp && typeof stamp === 'object' && !stamp.system && !stamp.fill) ids.add(id);
            }
        }
        return { readable: true, ids };
    }

    /**
     * Load all settings from storage
     * Merges saved values with defaults from settings-schema
     * @returns {Promise<Object>} Settings map
     */
    async loadSettings() {
        const characterKey = this.getCharacterStorageKey();
        // Whose key that is, captured with it: the migration below runs after
        // two awaits and used to read `this.currentCharacterId` afresh, so a
        // switch in the gap seeded the departing character's key and filed the
        // arriving character in the known-characters roster off the same load.
        const characterId = this.currentCharacterId;
        const characterName = this.currentCharacterName;
        // Probe first: "absent" and "could not be read" must not look alike
        // here, because the migration below treats absent as "first run for
        // this character" and writes, and the caller treats the result as
        // the settings to save back.
        //
        // The probe already read the raw value off the same key — a second
        // `getJSON` round trip just to JSON-parse it would be a redundant
        // IndexedDB transaction on every settings load, doubling this key's
        // exposure to slow transactions when the main thread or the
        // browser's IDB task queue is under load. Parse what the probe
        // already has instead.
        const probed = await storage.tryGet(characterKey, this.storageArea);
        const characterReadable = probed !== null;
        let sharedReadable = characterReadable;
        let sharedDamaged = false;
        this.lastLoadReadable = characterReadable;
        let saved = null;
        /** The ids the stored map held as it was read, before a migration or pin adds any; null when there was none */
        let storedIds = null;

        if (characterReadable) {
            saved = probed.found ? storage.parseJSON(probed.value, characterKey, null) : null;

            // Migration: If this is a character-specific key and it doesn't exist
            // Copy from global template (old 'script_settingsMap' key)
            if (characterId && !saved) {
                const globalTemplate = await storage.getJSON(this.storageKey, this.storageArea, null);
                if (globalTemplate) {
                    // Copy global template to this character
                    saved = globalTemplate;
                    // A copied template's untouched defaults and pins stay what they were: stamped as plain
                    // system values they would outrank another device's pin in a sync fold
                    await this._writeMapWithStamps(characterKey, saved, null, {
                        system: true,
                        carryFrom: this.storageKey,
                    });
                }
            }

            if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
                const ids = Object.keys(saved);
                if (ids.length > 0) storedIds = ids;
            }

            // Migrations first: a rewrite entry may name an id a migration derives
            saved = await this.applyKeyMigrations(saved, characterKey);
            saved = await this.applyDefaultRewrites(saved, characterKey);
            saved = await this.applyPinnedPreviousDefaults(saved, characterKey);

            // Every load, not only the first: a character taken off the roster by hand (the Copy Settings
            // dialog's remove) keeps its settings map, so a first-run-only add would never list it again.
            // Writes only when the entry is missing or renamed. Before the shared-settings pass, which names
            // each character's map from the roster.
            if (characterId) await this.addToKnownCharacters(characterId, characterName);
            await this.migrateSharedSettings(characterKey);
        } else {
            console.warn(`[SettingsStorage] ${characterKey} could not be read; answering with schema defaults`);
        }

        const settings = {};

        // Build default settings from config
        for (const group of Object.values(settingsGroups)) {
            for (const [settingId, settingDef] of Object.entries(group.settings)) {
                settings[settingId] = {
                    id: settingId,
                    desc: settingDef.label,
                    type: settingDef.type || 'checkbox',
                };

                if (settingDef.formerDefaults) settings[settingId].defaultsRev = DEFAULTS_REV;

                // Set default value
                if (isBooleanType(settingDef.type)) {
                    settings[settingId].isTrue = settingDef.default ?? false;
                } else {
                    settings[settingId].value = settingDef.default ?? '';
                }

                // Copy other properties
                if (settingDef.options && typeof settingDef.options !== 'function') {
                    settings[settingId].options = settingDef.options;
                }
                if (settingDef.min !== undefined) {
                    settings[settingId].min = settingDef.min;
                }
                if (settingDef.max !== undefined) {
                    settings[settingId].max = settingDef.max;
                }
                if (settingDef.step !== undefined) {
                    settings[settingId].step = settingDef.step;
                }
            }
        }

        // Merge saved settings
        if (saved) {
            for (const [settingId, savedValue] of Object.entries(saved)) {
                if (settings[settingId]) mergeStoredEntry(settings[settingId], savedValue);
            }

            for (const [settingId, fromBoolean] of Object.entries(BOOLEAN_TO_SELECT)) {
                const entry = saved[settingId];
                if (!settings[settingId] || !entry || typeof entry !== 'object') continue;
                if (Object.hasOwn(entry, 'isTrue') && !Object.hasOwn(entry, 'value')) {
                    settings[settingId].value = fromBoolean(entry.isTrue);
                }
            }
        }

        // The account-wide settings go on last, over whatever this character's
        // map happens to hold for them. A stale per-character copy is left
        // alone rather than cleaned up, so an older build loaded on the same
        // profile still finds the token it knows about.
        if (characterReadable) {
            // "None saved" and "could not be read" differ here too
            const { readable, map: read, damaged } = await this._readSharedSettings();
            sharedReadable = readable;
            sharedDamaged = Boolean(damaged);
            // An existing player's device-wide pins, on the map just read (see _pinSharedPreviousDefaults)
            const shared = readable && saved ? await this._pinSharedPreviousDefaults(saved, read) : read;
            if (shared) {
                for (const settingId of this.sharedSettingIds()) {
                    if (settings[settingId] && shared[settingId]) {
                        mergeStoredEntry(settings[settingId], shared[settingId]);
                    }
                }
            }
        }

        this._loadReadability.set(settings, {
            character: characterReadable,
            shared: sharedReadable,
            // A device-wide map that is there but holds no map left defaults in this one, so the load is partial
            storedIds: sharedReadable && !sharedDamaged ? storedIds : null,
        });
        return settings;
    }

    /**
     * What a map `loadSettings()` returned could read.
     * @param {Object} settings - The map
     * @returns {{character: boolean, shared: boolean, storedIds: string[]|null}|null} Whether each store read
     *   worked; with `shared` false the device-wide settings in it are defaults or an old per-character copy.
     *   `storedIds` are the ids the character's stored map held as read, null when none was stored or any part of
     *   the load was not read (settings history then keeps no copy). Null for any other object.
     */
    readabilityOf(settings) {
        return this._loadReadability.get(settings) ?? null;
    }

    /**
     * Whether storage lists a key of the settings store as damaged on disk this session.
     * @param {string} key - Storage key
     * @returns {boolean} True when its own read failed with `NotReadableError`
     * @private
     */
    _isDamaged(key) {
        try {
            return (storage.damagedRecords?.() || []).some(
                (entry) => entry.store === this.storageArea && entry.key === key
            );
        } catch {
            return false;
        }
    }

    /**
     * The setting ids that belong to the device rather than to one character.
     *
     * {@link SHARED_SETTING_GROUPS} in full, taken from the schema so a swatch
     * added later is shared without anyone remembering to list it, plus the
     * named {@link SHARED_SETTING_IDS} from groups that are only part shared.
     * An id the schema does not have is dropped rather than invented, so a
     * rename shows up as a setting that stopped being shared instead of as a
     * ghost entry in the shared map.
     *
     * @returns {string[]} Setting ids stored device-wide
     */
    sharedSettingIds() {
        const ids = SHARED_SETTING_GROUPS.flatMap((group) => Object.keys(settingsGroups[group]?.settings ?? {}));
        const known = new Set(Object.values(settingsGroups).flatMap((group) => Object.keys(group.settings ?? {})));
        return [...ids, ...SHARED_SETTING_IDS.filter((id) => known.has(id))];
    }

    /**
     * The stored account-wide settings map, and whether the read worked. A failed read is never "none stored":
     * a writer taking it for that would replace the whole map, token and passphrase with it, with its own ids.
     * @returns {Promise<{readable: boolean, map: Object|null, damaged?: boolean}>} The map, null when none or
     *   unreadable; `damaged` when something is stored that is not a map
     * @private
     */
    async _readSharedSettings() {
        const probed = await storage.tryGet(SHARED_SETTINGS_KEY, this.storageArea);
        if (probed === null) return { readable: false, map: null };
        const map = probed.found ? storage.parseJSON(probed.value, SHARED_SETTINGS_KEY, null) : null;
        const usable = map && typeof map === 'object' ? map : null;
        return { readable: true, map: usable, damaged: probed.found && !usable };
    }

    /**
     * One device-wide setting's stored entry, read now. Another tab that changed it wrote the shared map, but
     * this tab's config keeps what it loaded until a reload; a reader that must act on the device's current
     * choice (sync, deciding how to write) asks here.
     * @param {string} settingId - A shared setting id
     * @returns {Promise<{readable: boolean, entry: Object|null}>} The stored entry (null when none is stored),
     *   and whether the read worked; a failed read is never "none stored"
     */
    async readSharedSetting(settingId) {
        const { readable, map } = await this._readSharedSettings();
        const entry = map && Object.hasOwn(map, settingId) ? map[settingId] : null;
        return { readable, entry: entry && typeof entry === 'object' ? entry : null };
    }

    /**
     * One device-wide setting's stored entry and whether a person chose it, both read from the device-wide map
     * and its own change stamps, now. A character map's stamp is not consulted: it can describe a value the
     * device-wide map has since replaced (another character's Reset to defaults), and a choice must describe
     * the value it is read with. A stamp that is a fill, a pin or another system write is not a choice; no
     * stored entry is no choice. A read that fails answers `readable: false`, never "not chosen" silently.
     * @param {string} settingId - A shared setting id
     * @returns {Promise<{readable: boolean, entry: Object|null, chosen: boolean}>} The entry, and whether it
     *   was chosen
     */
    async readSharedSettingChoice(settingId) {
        // The map and its stamps on one transaction, so the stamp read describes the value read: another tab's
        // choice landing between two separate reads could otherwise pair a fill value with a chosen stamp
        const stampKey = `${SETTING_STAMPS_PREFIX}${SHARED_SETTINGS_KEY}`;
        const reads = await storage.tryGetMany([SHARED_SETTINGS_KEY, stampKey], this.storageArea);
        if (!reads) return { readable: false, entry: null, chosen: false };
        const mapRead = reads.get(SHARED_SETTINGS_KEY);
        const parsedMap = mapRead?.found ? storage.parseJSON(mapRead.value, SHARED_SETTINGS_KEY, null) : null;
        const map = parsedMap && typeof parsedMap === 'object' ? parsedMap : null;
        const rawEntry = map && Object.hasOwn(map, settingId) ? map[settingId] : null;
        const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : null;
        const probed = reads.get(stampKey);
        const stamps = probed?.found ? storage.parseJSON(probed.value, stampKey, null) : null;
        const stamp = stamps && typeof stamps === 'object' ? stamps[settingId] : null;
        const chosen = Boolean(entry) && Boolean(stamp) && typeof stamp === 'object' && !stamp.system && !stamp.fill;
        return { readable: true, entry, chosen };
    }

    /**
     * Carry the account-wide settings out of the per-character maps, once.
     *
     * Before this, every alt needed its own GitHub token pasted in by hand.
     * The values already stored per character are the ones to keep, so the
     * first load on a build that has this collects them and writes them to
     * {@link SHARED_SETTINGS_KEY}.
     *
     * **The conflict rule.** Storage carries no per-key write time, so "most
     * recent" cannot be read back off disk. Instead, for each id:
     *
     * - Values equal to the schema default are ignored — an untouched default
     *   is not a choice, and letting one count would hand a fresh alt's empty
     *   token to the whole account. This is what keeps the color group quiet:
     *   every character has a *stored* value for all 28 swatches, because the
     *   map is written whole, so without this rule a device with three alts
     *   would report 28 disagreements that nobody ever made. With it, a
     *   palette only speaks up where somebody actually picked a color.
     * - "Equal to the default" is read the way the setting is read, not
     *   byte for byte: a color compares case-insensitively, because a picker
     *   writes `#ffffff` where the schema happens to say `#FFFFFF` and that is
     *   the same white, not a disagreement.
     * - Every character that does hold a real value agreeing: that value wins.
     * - They disagree: **the character in session right now wins**, if it has a
     *   real value of its own. It is the profile being played, the closest
     *   thing to "most recently written" available here, and the one whose
     *   settings panel the player is about to look at.
     * - They disagree and the character in session has no value of its own:
     *   nothing is decided. The id stays per character exactly as it is today,
     *   and the player is told rather than guessed at.
     *
     * Nothing is ever deleted: the losing values stay in their own character's
     * map, so switching to that alt and pressing "Copy settings to my other
     * characters" re-shares from there. Every disagreement, resolved or not, is
     * recorded under {@link SHARED_SCOPE_CONFLICT_KEY} for the sync feature to
     * surface, so the outcome is never silent. A record still waiting to be
     * shown is added to rather than replaced, so a carry-over that runs again
     * because the shared set grew cannot swallow the previous run's notice.
     *
     * Idempotent, and written before it is recorded: an id the shared map
     * already answers is never reconsidered, a refused write leaves the flag
     * unset so the next load tries again, and a listing that could not be made
     * declines rather than deciding off a partial view.
     *
     * @param {string} characterKey - Storage key of the character in session
     * @returns {Promise<void>}
     */
    async migrateSharedSettings(characterKey) {
        try {
            if (await storage.get(SHARED_SCOPE_FLAG_KEY, this.storageArea, false)) return;
            const previousRun = await storage.tryGet(PREVIOUS_SHARED_SCOPE_FLAG_KEY, this.storageArea);
            if (previousRun === null) return; // Could not see what was decided before; retry next load
            const undecided =
                previousRun.found && previousRun.value ? SHARED_SCOPE_JOINED_IDS : this.sharedSettingIds();

            const keys = await storage.tryGetAllKeys(this.storageArea);
            if (!Array.isArray(keys)) return; // Could not list; decide nothing, retry next load

            const mapKeys = keys.filter(
                (key) =>
                    key !== SHARED_SETTINGS_KEY && (key === this.storageKey || key.startsWith(`${this.storageKey}_`))
            );

            const sharedRead = await this._readSharedSettings();
            if (!sharedRead.readable) return; // Could not see what is answered; decide nothing, retry next load
            const existing = sharedRead.map ?? {};
            const defaults = this.buildDefaults();
            const maps = [];
            for (const key of mapKeys) {
                // A map that cannot be read (damaged on disk, a failed read) is not a map with nothing to
                // share: deciding without it could hand another character's value to the account and set the
                // flag for good. Decide nothing; the next load tries again
                const probed = await storage.tryGet(key, this.storageArea);
                if (probed === null) return;
                const map = probed.found ? storage.parseJSON(probed.value, key, null) : null;
                if (map && typeof map === 'object') maps.push({ key, map });
            }

            const names = new Map(
                (await this.getKnownCharacters()).map((character) => [
                    `${this.storageKey}_${character.id}`,
                    character.name,
                ])
            );
            const nameFor = (key) => names.get(key) ?? key.slice(this.storageKey.length + 1) ?? key;

            const carried = {};
            const conflicts = [];

            for (const settingId of undecided) {
                if (settingId in existing) continue; // Already answered — never reconsidered
                const type = defaults[settingId]?.type;
                const defaultValue = comparableValue(defaults[settingId], type);
                const candidates = maps
                    .map(({ key, map }) => ({ key, entry: map[settingId] }))
                    .filter(({ entry }) => entry && typeof entry === 'object')
                    .map((candidate) => ({ ...candidate, value: comparableValue(candidate.entry, type) }))
                    .filter(({ value }) => value !== undefined && value !== '' && value !== defaultValue);
                if (candidates.length === 0) continue;

                const distinct = new Set(candidates.map((candidate) => JSON.stringify(candidate.value ?? null)));
                let winner = candidates[0];
                if (distinct.size > 1) {
                    const mine = candidates.find((candidate) => candidate.key === characterKey);
                    conflicts.push({
                        id: settingId,
                        resolved: Boolean(mine),
                        winner: mine ? nameFor(mine.key) : null,
                        characters: candidates.map((candidate) => nameFor(candidate.key)),
                    });
                    if (!mine) continue; // Left per character; the player is told instead
                    winner = mine;
                }
                carried[settingId] = { ...winner.entry };
            }

            if (Object.keys(carried).length > 0) {
                // On the map as it stands now, adding only what it still lacks: another tab may have saved a
                // device-wide setting (a token, say) since it was read above
                const written = await this._serializeWrite(async () => {
                    const { readable, map } = await this._readSharedSettings();
                    if (!readable) return false;
                    const now = map ?? {};
                    const missing = Object.keys(carried).filter((id) => !(id in now));
                    if (missing.length === 0) return true;
                    const next = { ...now };
                    for (const id of missing) next[id] = carried[id];
                    return this._writeMapWithStamps(SHARED_SETTINGS_KEY, next, now, { system: true });
                });
                // Storage answers a refused or failed write with false, not a
                // throw. Recording over an unwritten map would strand every
                // character on its own token forever.
                if (!written) return;
            }
            if (conflicts.length > 0) {
                // A previous run's record may still be waiting to be shown —
                // the carry-over runs again whenever the shared set grows. Keep
                // what it found, minus anything this pass has just re-decided.
                const previous = await storage.getJSON(SHARED_SCOPE_CONFLICT_KEY, this.storageArea, null);
                const kept = Array.isArray(previous?.conflicts)
                    ? previous.conflicts.filter((old) => !conflicts.some((fresh) => fresh.id === old?.id))
                    : [];
                await storage.setJSON(
                    SHARED_SCOPE_CONFLICT_KEY,
                    { at: Date.now(), conflicts: [...kept, ...conflicts] },
                    this.storageArea,
                    true
                );
            }
            await storage.set(SHARED_SCOPE_FLAG_KEY, true, this.storageArea, true);
        } catch (error) {
            // Same rule as the rewrites and key migrations: a failure must not
            // cost the user a value, and an unrecorded pass retries next load
            console.error('[SettingsStorage] Shared-settings carry-over failed:', error);
        }
    }

    /**
     * What the account-wide carry-over could not decide on its own. Read only by tests now; see
     * {@link SHARED_SCOPE_CONFLICT_KEY}.
     * @returns {Promise<{at: number, conflicts: Array<Object>}|null>}
     */
    async sharedScopeConflicts() {
        const record = await storage.getJSON(SHARED_SCOPE_CONFLICT_KEY, this.storageArea, null);
        return record && Array.isArray(record.conflicts) && record.conflicts.length > 0 ? record : null;
    }

    /**
     * Forget the carry-over's conflict record, once it has been shown.
     * @returns {Promise<void>}
     */
    async clearSharedScopeConflicts() {
        await storage.delete(SHARED_SCOPE_CONFLICT_KEY, this.storageArea);
    }

    /**
     * Write the account-wide settings this save touched to the shared map.
     *
     * Only the ids named by `settingIds` are written, over whatever is stored,
     * so a client holding a stale map cannot revert an account-wide setting
     * another character changed while it was open.
     *
     * @param {Object} settings - The caller's settings map
     * @param {Iterable<string>} settingIds - Shared ids this save is carrying
     * @param {Iterable<string>|null} [userIds] - The ids the player asked to change, for the stamps; every
     *   carried id when omitted. Null: only ids already stored whose value moved (see `_planStamps`).
     * @param {boolean} [wholeMap=false] - The save writes every id (Reset to defaults) or copies them, not a
     *   person's picks: see CHOSEN_BY_HAND_ONLY
     * @returns {Promise<boolean>} Whether every requested shared entry was written
     * @private
     */
    async _writeSharedEntries(settings, settingIds, userIds = undefined, wholeMap = false) {
        const ids = [...settingIds].filter((id) => settings?.[id]);
        if (ids.length === 0) return true;
        const sharedRead = await this._readSharedSettings();
        if (!sharedRead.readable) {
            console.warn('[SettingsStorage] Device-wide settings not saved: the stored ones could not be read first');
            return false;
        }
        const stored = sharedRead.map ?? {};
        const next = { ...stored };
        for (const id of ids) next[id] = { ...settings[id] };
        const stampIds = userIds === undefined ? ids : userIds;
        return this._writeMapWithStamps(SHARED_SETTINGS_KEY, next, stored, {
            ids: stampIds ? new Set(stampIds) : null,
            wholeMap,
        });
    }

    /**
     * Rewrite stored values still sitting on a superseded schema default, once.
     *
     * See DEFAULT_REWRITES for why this is needed at all. A flag per batch is
     * stored per character, beside that character's settings, so each save file
     * is nudged exactly once per batch — and the flag is set even when there is
     * nothing to rewrite (a fresh install, which already has the new defaults),
     * so a later change of mind is never second-guessed.
     *
     * Runs after {@link applyKeyMigrations}, because an entry may name an id
     * that only exists once a migration has derived it.
     *
     * @param {Object|null} saved - The stored settings map, or null when none
     * @param {string} characterKey - Storage key the map was loaded from
     * @returns {Promise<Object|null>} The map to merge, rewrites applied
     */
    async applyDefaultRewrites(saved, characterKey) {
        let current = saved;
        for (const batch of new Set(DEFAULT_REWRITES.map((entry) => entry.batch || DEFAULT_REWRITE_BATCH))) {
            current = await this._applyRewriteBatch(current, characterKey, batch);
        }
        return current;
    }

    /**
     * One batch of {@link DEFAULT_REWRITES}, under its own persisted flag.
     *
     * @param {Object|null} saved - The stored settings map, or null when none
     * @param {string} characterKey - Storage key the map was loaded from
     * @param {string} batch - Which batch to apply
     * @returns {Promise<Object|null>} The map to merge, that batch applied
     */
    async _applyRewriteBatch(saved, characterKey, batch) {
        const flagKey = `${DEFAULT_REWRITE_FLAG_KEY}_${batch}_${characterKey}`;
        try {
            if (await this._readDoneRecord(flagKey)) return saved;

            let next = saved;
            for (const entry of DEFAULT_REWRITES) {
                if ((entry.batch || DEFAULT_REWRITE_BATCH) !== batch) continue;
                const { id, field, from, to } = entry;
                const stored = saved?.[id];
                if (!stored || stored[field] !== from) continue;
                // Copy rather than mutate the loaded map, so a caller holding
                // the same object does not see it change underneath them
                next = next === saved ? { ...saved } : next;
                next[id] = { ...stored, [field]: to };
            }

            if (next !== saved) {
                // Storage answers a refused or failed write with false, not a
                // throw. The flag waits for a load whose write lands: set over an
                // unsaved map, it would stop the rewrite for good and a reload
                // would find the old default back.
                if (!(await this._writeMapWithStamps(characterKey, next, saved, { system: true }))) return next;
            }
            await storage.set(flagKey, true, this.storageArea, true);
            return next;
        } catch (error) {
            // A failed rewrite must not cost the user their settings; the flag
            // stays unset, so the next load tries again
            console.error('[SettingsStorage] Default rewrite failed:', error);
            return saved;
        }
    }

    /**
     * Keep existing players on the old default of a flipped checkbox, once.
     *
     * See {@link PINNED_PREVIOUS_DEFAULTS}. A null map (fresh install) pins
     * nothing and leaves the batch open, so a map that arrives later from sync or an
     * import is still reconciled; a map this install writes itself holds every id.
     *
     * @param {Object|null} saved - The stored settings map, or null when none
     * @param {string} characterKey - Storage key the map was loaded from
     * @returns {Promise<Object|null>} The map to merge, absent ids pinned
     */
    async applyPinnedPreviousDefaults(saved, characterKey) {
        // Runs on every load, with no "done" flag: a flag goes stale the moment a map is replaced
        // (an import, a copy from another character, a sync pull of an older map), and the check
        // is a handful of lookups. A map this install wrote holds every id, and a stored value is never
        // touched, so only an older map missing an id is ever pinned. No map yet pins nothing.
        if (!saved) return saved;
        let next = saved;
        for (const entry of PINNED_PREVIOUS_DEFAULTS) {
            if (saved[entry.id]) continue;
            next = next === saved ? { ...saved } : next;
            next[entry.id] = { id: entry.id, type: 'checkbox', isTrue: entry.previous };
        }
        if (next === saved) return saved;
        try {
            // Pins go onto what is on disk, not onto `saved`: an earlier step's refused write leaves
            // `saved` holding changes that must stay unsaved until their own retry.
            const onDisk = await storage.getJSON(characterKey, this.storageArea, null);
            // No map on disk means an earlier step's write (the template copy) failed: writing the
            // pins alone would leave a partial map that blocks that retry and drops every other
            // setting. Keep the pins in memory only; the next load pins again once the map exists.
            if (!onDisk) return next;
            const persisted = { ...onDisk };
            for (const id of Object.keys(next)) {
                if (!saved[id] && !persisted[id]) persisted[id] = next[id];
            }
            // A pin is a guess about an untouched switch, not an opinion: marked so a sync merge lets any
            // real value, stamped or not, beat it (see localStampWins)
            await this._writeMapWithStamps(characterKey, persisted, onDisk, { system: true, pin: true });
        } catch (error) {
            console.error('[SettingsStorage] Pinning previous defaults failed:', error);
        }
        return next;
    }

    /**
     * A pinned id that is device-wide (the split sync layout) is read from the device-wide map first, which an
     * older install may never have written it to. While a character switch empties the loaded settings, or for
     * a new character with no map yet, the reader then falls back to the schema default, the new players' value.
     * So an existing player's value (this character's stored one, else the previous default) is written there
     * too, once, as a pin, when the device-wide map lacks it and the value differs from the schema default (the
     * value that fallback already gives needs no write). Only that id is written; a stored device-wide value is
     * never touched.
     * @param {Object} characterMap - This character's stored map, pins applied
     * @param {Object|null} sharedMap - The device-wide map as this load read it (readable), or null for none
     * @returns {Promise<Object|null>} The device-wide map to overlay: with the pins when they were written
     * @private
     */
    async _pinSharedPreviousDefaults(characterMap, sharedMap) {
        const sharedIds = new Set(this.sharedSettingIds());
        const pinned = PINNED_PREVIOUS_DEFAULTS.filter((entry) => sharedIds.has(entry.id));
        if (pinned.length === 0) return sharedMap;
        // What to pin, decided on the map this load read; written under the settings-write lock, on the map as it
        // stands then, adding only a pin still missing: another tab's device-wide save in between (a token, a
        // passphrase, a layout chosen by hand) is kept, never put back to what this load read
        const defaults = this.buildDefaults();
        const pins = {};
        for (const entry of pinned) {
            if (sharedMap?.[entry.id]) continue;
            const own = characterMap?.[entry.id];
            const value =
                own && typeof own === 'object'
                    ? { ...own }
                    : { id: entry.id, type: 'checkbox', isTrue: entry.previous };
            if (valueOf(value) === valueOf(defaults[entry.id])) continue;
            pins[entry.id] = value;
        }
        if (Object.keys(pins).length === 0) return sharedMap;
        try {
            return await this._serializeWrite(async () => {
                const { readable, map } = await this._readSharedSettings();
                if (!readable) return sharedMap;
                const stored = map ?? {};
                const missing = Object.keys(pins).filter((id) => !stored[id]);
                if (missing.length === 0) return stored;
                const next = { ...stored };
                for (const id of missing) next[id] = pins[id];
                const written = await this._writeMapWithStamps(SHARED_SETTINGS_KEY, next, stored, {
                    system: true,
                    pin: true,
                });
                return written ? next : stored;
            });
        } catch (error) {
            console.error('[SettingsStorage] Pinning previous defaults in the device-wide map failed:', error);
            return sharedMap;
        }
    }

    /**
     * Carry replaced settings over to the settings that replaced them, once.
     *
     * See KEY_MIGRATIONS. Same shape as {@link applyDefaultRewrites}: the record
     * is stored per character beside that character's settings and written even
     * when there is nothing to carry (a fresh install has only the new
     * settings), and the migrated map is written back straight away so the new
     * ids are stored rather than living in memory until something else happens
     * to save.
     *
     * What is recorded is which entries have run, not that "the batch" has. An
     * entry that has already run is skipped while the rest of the batch still
     * goes ahead, so a reconciling entry — which by design overwrites ids that
     * already hold stored values — can never be replayed over a choice the user
     * made after it ran.
     *
     * @param {Object|null} saved - The stored settings map, or null when none
     * @param {string} characterKey - Storage key the map was loaded from
     * @returns {Promise<Object|null>} The map to merge, migrations applied
     */
    async applyKeyMigrations(saved, characterKey) {
        const stateKey = `${KEY_MIGRATION_STATE_KEY}_${characterKey}`;
        try {
            let applied = new Set();
            let recordReadable = true;
            try {
                applied = await this._appliedKeyMigrations(stateKey, characterKey);
            } catch (error) {
                // Which entries have run is unknown. Skipping them all could lose one for good: the next save
                // fills every id the stored map lacks with its default, and the entry then finds it answered.
                // So every entry runs, but may only fill an id the map lacks, never replace or remove a stored
                // one, and nothing is recorded: the next load that can read the record does the rest
                recordReadable = false;
                console.warn('[SettingsStorage] Key migrations limited to missing settings:', error);
            }
            const pending = KEY_MIGRATIONS.filter((migration) => !applied.has(migration.once));
            if (pending.length === 0) return saved;

            let next = saved;
            for (const { from, to, derive, reconcile } of pending) {
                // A reconciling migration works out for itself which ids to
                // write — including ids that already hold a stored value, which
                // is the whole point when several old settings are being merged
                // into one of their own number. See deriveLabyrinthSimBudget.
                if (reconcile) {
                    if (!saved) continue;
                    for (const [id, entry] of Object.entries(reconcile(saved))) {
                        if (!recordReadable && (entry === null || saved[id])) continue;
                        next = next === saved ? { ...saved } : next;
                        if (entry === null) delete next[id];
                        else next[id] = entry;
                    }
                    continue;
                }

                // Several old keys folded into one new one: the new value is a
                // function of all of them, so the whole set is read at once
                if (derive) {
                    if (saved?.[to]) continue; // Already answered under the new key
                    if (!from.some((id) => saved?.[id])) continue; // Nothing stored to carry
                    const value = derive(from.map((id) => (saved?.[id] ? valueOf(saved[id]) : undefined)));
                    if (value === undefined) continue;
                    next = next === saved ? { ...saved } : next;
                    next[to] = { id: to, type: 'select', value };
                    continue;
                }

                // valueOf, and truthiness: a boolean the loader would read as on
                // (including the old `.value` shape) is on here too
                if (!saved?.[from] || !valueOf(saved[from])) continue;
                for (const id of to) {
                    // A value already stored for the new id is the newer intent
                    if (saved[id]) continue;
                    next = next === saved ? { ...saved } : next;
                    next[id] = { id, type: 'checkbox', isTrue: true };
                }
            }

            if (next !== saved) {
                // Storage answers a refused or failed write with false, not a
                // throw. The record waits for a load whose write lands: written
                // over an unsaved map, it would stop the carry for good and a
                // reload would find the new settings off.
                if (!(await this._writeMapWithStamps(characterKey, next, saved, { system: true }))) return next;
            }
            if (!recordReadable) return next;
            // The union, not just this pass: an id recorded by a build that has
            // an entry this one does not must not be forgotten, or that entry
            // would run again on the next downgrade-then-upgrade.
            const recorded = [...new Set([...applied, ...KEY_MIGRATIONS.map((migration) => migration.once)])];
            await storage.setJSON(stateKey, recorded, this.storageArea, true);
            return next;
        } catch (error) {
            // Same rule as the default rewrites: a failed migration must not
            // cost the user their settings, and an unrecorded entry retries next
            // load
            console.error('[SettingsStorage] Key migration failed:', error);
            return saved;
        }
    }

    /**
     * A record of what has already been done to a save file (a rewrite batch's flag, the migrations applied).
     *
     * A read that failed is not "not done yet": taken for that, a one-time rewrite runs again over a value
     * the player has since picked by hand. So it throws, and the caller changes no stored value until a load
     * that can read the record.
     * @param {string} key - The record's storage key
     * @returns {Promise<*>} The record, or null when none is stored
     * @throws {Error} When the record could not be read
     * @private
     */
    async _readDoneRecord(key) {
        const probed = await storage.tryGet(key, this.storageArea);
        if (probed === null) throw new Error(`${key} could not be read`);
        return probed.found ? storage.parseJSON(probed.value, key, null) : null;
    }

    /**
     * Which key migrations this character's save file has already had.
     *
     * @param {string} stateKey - Where the per-character record lives
     * @param {string} characterKey - Storage key of the settings map itself
     * @returns {Promise<Set<string>>} The `once` ids already applied
     * @private
     */
    async _appliedKeyMigrations(stateKey, characterKey) {
        const state = await this._readDoneRecord(stateKey);
        if (Array.isArray(state)) return new Set(state);

        for (const { key, entries } of LEGACY_KEY_MIGRATION_FLAGS) {
            if (await this._readDoneRecord(`${key}_${characterKey}`)) return new Set(entries);
        }
        return new Set();
    }

    /**
     * Forget which key migrations a character's save file has had, so the next
     * load reconciles the map it now holds.
     *
     * For the paths that replace a settings map wholesale with one from
     * somewhere else — another character, or a settings file. The map is the
     * other profile's and the record is this one's, so a map written by a build
     * that predates a merge arrives carrying the retired ids and none of the
     * ids that replaced them, while this profile's record says there is nothing
     * left to carry. The settings the user chose then read as never chosen.
     *
     * Safe precisely because the record is per entry: re-running is now
     * re-running against a map that has not had these entries.
     *
     * @param {string} characterKey - Storage key of the settings map
     * @returns {Promise<void>}
     * @private
     */
    async _clearKeyMigrationState(characterKey) {
        await storage.delete(`${KEY_MIGRATION_STATE_KEY}_${characterKey}`, this.storageArea);
        for (const { key } of LEGACY_KEY_MIGRATION_FLAGS) {
            await storage.delete(`${key}_${characterKey}`, this.storageArea);
        }
    }

    /**
     * Forget the key-migration record for every settings map among `keys` that
     * landed without a migration record of its own alongside it.
     *
     * The shared half of {@link _clearKeyMigrationState}'s callers:
     * `importSettings` and sync's `applyPayload` both write a batch of storage
     * keys from somewhere else in one pass, and both need the same answer to
     * "which of the maps that just landed brought their own record, and which
     * are stuck with this profile's stale one". `copySettingsFromCharacter`
     * does not use this — it always writes exactly one map and never a record
     * beside it, so it calls {@link _clearKeyMigrationState} directly.
     *
     * @param {Iterable<string>} keys - Storage keys written in this batch
     * @returns {Promise<void>}
     */
    async reconcileKeyMigrationState(keys) {
        const landedMaps = new Set();
        const landedState = new Set();

        for (const key of keys) {
            // The account-wide map holds only ids no key migration has ever
            // touched, and has no migration record of its own to reconcile
            if (key === SHARED_SETTINGS_KEY) continue;
            if (key.startsWith(this.storageKey)) landedMaps.add(key);
            for (const prefix of [KEY_MIGRATION_STATE_KEY, ...LEGACY_KEY_MIGRATION_FLAGS.map((f) => f.key)]) {
                if (key.startsWith(`${prefix}_`)) landedState.add(key.slice(prefix.length + 1));
            }
        }

        for (const mapKey of landedMaps) {
            if (landedState.has(mapKey)) continue;
            await this._clearKeyMigrationState(mapKey);
        }
    }

    /**
     * Build default settings from schema without touching storage
     * Used during early initialization before character ID is known
     * @returns {Object} Settings map with schema defaults only
     */
    buildDefaults() {
        const settings = {};

        for (const group of Object.values(settingsGroups)) {
            for (const [settingId, settingDef] of Object.entries(group.settings)) {
                settings[settingId] = {
                    id: settingId,
                    desc: settingDef.label,
                    type: settingDef.type || 'checkbox',
                };
                if (settingDef.formerDefaults) settings[settingId].defaultsRev = DEFAULTS_REV;

                if (isBooleanType(settingDef.type)) {
                    settings[settingId].isTrue = settingDef.default ?? false;
                } else {
                    settings[settingId].value = settingDef.default ?? '';
                }

                // This map gets stored: Reset to defaults and a save before settings load both write it. A
                // function (a list worked out when the panel draws) cannot be stored, and one in the map
                // fails the whole write, as `loadSettings` above already allows for.
                if (settingDef.options && typeof settingDef.options !== 'function') {
                    settings[settingId].options = settingDef.options;
                }
                if (settingDef.min !== undefined) {
                    settings[settingId].min = settingDef.min;
                }
                if (settingDef.max !== undefined) {
                    settings[settingId].max = settingDef.max;
                }
                if (settingDef.step !== undefined) {
                    settings[settingId].step = settingDef.step;
                }
            }
        }

        return settings;
    }

    /**
     * Save all settings to storage, keeping entries this build does not know.
     *
     * `loadSettings()` builds its map from the schema and merges saved values
     * onto it, so a stored id the current schema has no entry for never reaches
     * the map — and this write is whole, so the next save erased it. That is
     * fine for a setting genuinely retired, and wrong for the case that
     * actually happens: a device on an older build pulls settings written by a
     * newer one (`sync-payload.js` folds the incoming map onto the local one,
     * so the newer ids DO land on disk), and the first toggle on the old build
     * strips every one of them. Upgrading that device later then finds those
     * settings back at their shipped defaults, with no sign they were ever
     * chosen. The same applies to the upstream fork, which writes its own ids
     * to these very keys.
     *
     * So an id the caller's map does not mention is carried over from what is
     * stored rather than dropped. `loadSettings()` emits every id in the
     * schema, so the only ids that can be carried are ones this build does not
     * have — nothing the user can turn off is kept alive by this.
     *
     * A store that cannot be read still gets the write: losing the change the
     * player just made is a worse answer than losing ids this build cannot show
     * them anyway.
     *
     * `dirtyKeys` narrows the write to the ids the caller actually changed.
     * Without it this method writes the caller's whole map, which means a client
     * holding a map it loaded ten minutes ago reverts every setting another
     * client has changed since — a second tab or a second browser on the same
     * character is enough, and neither shows any sign of it. With it, what is
     * stored is the base and only the named ids (plus any id stored does not
     * have at all, so a genuinely new setting still lands) are written over it.
     *
     * @param {Object} settings - Settings map
     * @param {Iterable<string>|symbol|null} [dirtyKeys=null] - The ids this
     *   caller changed, `settingsStorage.SAVE_ALL_KEYS` to write the map whole,
     *   or null for a caller with no dirty tracking (writes whole, as it always did)
     * @returns {Promise<boolean>} Whether both the character and shared writes landed
     */
    saveSettings(settings, dirtyKeys = null) {
        // The key is taken now, not when the queued write runs — see
        // setSetting's character-switch test
        const characterKey = this.getCharacterStorageKey();
        return this._serializeWrite(() => this._saveSettingsTo(characterKey, settings, dirtyKeys));
    }

    /**
     * Resolves once every settings save asked for so far has settled, those queued while it waits included.
     * @returns {Promise<void>}
     */
    async whenSaved() {
        let last;
        do {
            last = this._writeQueue;
            await last;
        } while (last !== this._writeQueue);
    }

    /**
     * Run a read-modify-write of the settings store after every one queued
     * before it.
     *
     * Each save reads the stored map, lays its own ids over it and writes the
     * result. Two saves in flight together both read the same stored map, so
     * the second write put back what the first had changed: tick two checkboxes
     * in quick succession and the first reverted on the next reload, though
     * the panel showed it on until then.
     *
     * @param {function(): Promise<*>} write - The whole read-modify-write
     * @returns {Promise<*>} What the write resolves to
     * @private
     */
    _serializeWrite(write) {
        const run = this._writeQueue.then(() => this._withCrossTabLock(write));
        this._writeQueue = run.catch(() => {});
        return run;
    }

    /**
     * Run a settings read-modify-write under an origin-wide lock, so two tabs saving at once cannot both read
     * the same stored map and stamps and each write over the other's change.
     *
     * The in-tab queue above cannot see another tab, and IndexedDB only orders single transactions: the read
     * (map and stamps) and the write that follows are separate ones. Without the lock the second tab's write
     * puts back the first tab's setting, or drops its change stamp, which the sync merge then reads as "never
     * changed". Best effort: no Web Locks, a page already closing (a lock request would queue behind the
     * teardown) or a lock that never grants runs the write unlocked, as it always did.
     * @param {function(): Promise<*>} write - The whole read-modify-write
     * @returns {Promise<*>} What the write resolves to
     * @private
     */
    async _withCrossTabLock(write) {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (!locks || typeof locks.request !== 'function' || storage._closingForTeardown) return write();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), SETTINGS_WRITE_LOCK_WAIT_MS) : null;
        let granted = false;
        try {
            return await locks.request(SETTINGS_WRITE_LOCK, controller ? { signal: controller.signal } : {}, () => {
                granted = true;
                if (timer) clearTimeout(timer);
                return write();
            });
        } catch (error) {
            // A write that ran and threw is the caller's to see; a request that never granted, for any reason
            // (timeout abort, SecurityError, NotSupportedError, InvalidStateError in bfcache), writes unlocked.
            // After the 10 s timeout this can race a stuck holder, by design: a late save beats a lost one.
            if (granted) throw error;
            return write();
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * The body of {@link saveSettings}, against a key fixed by the caller.
     * @param {string} characterKey - Storage key captured when the save was asked for
     * @param {Object} settings - Settings map
     * @param {Iterable<string>|symbol|null} dirtyKeys - As for saveSettings
     * @returns {Promise<boolean>} Whether both the character and shared writes landed
     * @private
     */
    async _saveSettingsTo(characterKey, settings, dirtyKeys) {
        // A read that failed for now refuses the write. The map in hand may be stale (config never takes another
        // tab's writes into it), and written whole it would put an old value under the newer stamp that tab left,
        // which then wins on every device. The caller keeps its dirty ids and saves again. A record damaged on
        // disk never reads again: the map in hand, which a working read loaded, is then the player's only copy,
        // and is written. Only the ids this save changed are stamped now there.
        const probed = await storage.tryGet(characterKey, this.storageArea);
        if (probed === null && !this._isDamaged(characterKey)) {
            console.warn(`[SettingsStorage] Settings not saved: ${characterKey} could not be read first; will retry`);
            return false;
        }
        let stored = probed?.found ? probed.value : null;
        if (typeof stored === 'string') {
            try {
                stored = JSON.parse(stored);
            } catch {
                stored = null;
            }
        }

        let toWrite = settings;
        const scoped = dirtyKeys !== null && dirtyKeys !== undefined && dirtyKeys !== SAVE_ALL_KEYS;
        const dirtyIds = scoped ? (dirtyKeys instanceof Set ? dirtyKeys : new Set(dirtyKeys)) : null;
        if (stored && typeof stored === 'object') {
            if (scoped) {
                // Stored is the base, so every id this client did not touch keeps
                // whatever another client last wrote for it — including ids this
                // build has no schema entry for, which fall out of the loop below
                // and are therefore carried for free.
                const dirty = dirtyKeys instanceof Set ? dirtyKeys : new Set(dirtyKeys);
                toWrite = { ...stored };
                for (const [id, entry] of Object.entries(settings || {})) {
                    if (dirty.has(id) || !(id in stored)) toWrite[id] = entry;
                }
            } else {
                const foreign = Object.keys(stored).filter((id) => !(id in (settings || {})));
                if (foreign.length > 0) {
                    toWrite = { ...settings };
                    for (const id of foreign) toWrite[id] = stored[id];
                }
            }
        }

        // Written in one transaction with its change stamps, so no reader sees a new value under an old
        // stamp. Stamped as the player's: what this save was asked to change (a reset is asked to change
        // everything) and whose value moved. An id written only because the stored map lacked it — a setting
        // newer than the save file, filled in from its default — is not a choice and is stamped as a fill.
        // Without dirty tracking the save says nothing about intent, so only ids already stored whose value
        // moved count.
        const userIds = this._userIds(settings, dirtyKeys);
        const wholeMap = dirtyKeys === SAVE_ALL_KEYS;
        const stampOptions = { ids: userIds, fill: true, wholeMap };
        // A scoped save is rebased onto what is stored when it writes: the base above was read before the stamp
        // planning and the queue's other awaits, and a sync pull may have landed in between
        let landed = null;
        if (scoped && stored && typeof stored === 'object') {
            landed = await this._writeRebased(characterKey, settings, dirtyIds, stored, toWrite, stampOptions);
        }
        if (landed === null) landed = await this._writeMapWithStamps(characterKey, toWrite, stored, stampOptions);
        if (!landed) return false;

        // The account-wide settings go to their own key as well as staying in
        // this character's map. Staying keeps a downgrade working and adds no
        // exposure the token did not already have; the shared key is what every
        // character reads. A scoped save carries only the ids it changed; the
        // deliberate reset (SAVE_ALL_KEYS) and a caller with no dirty tracking
        // carry the lot, so "Reset to defaults" clears the account-wide
        // settings too rather than leaving a token the panel cannot explain.
        const sharedIds = this.sharedSettingIds();
        const scopedSave = dirtyKeys !== null && dirtyKeys !== undefined && dirtyKeys !== SAVE_ALL_KEYS;
        const sharedToWrite = scopedSave
            ? sharedIds.filter((id) => (dirtyKeys instanceof Set ? dirtyKeys : new Set(dirtyKeys)).has(id))
            : sharedIds;
        return this._writeSharedEntries(settings, sharedToWrite, userIds ? sharedToWrite : null, wholeMap);
    }

    /**
     * Write a scoped save's ids over what is stored at the moment of the write, with their stamps, in one
     * transaction. The ids the save did not change keep whatever is stored then (a pulled value included), and
     * an id whose stored value already equals the save's keeps its stored stamp.
     * @param {string} mapKey - The settings map's storage key
     * @param {Object} settings - The map in hand
     * @param {Set<string>} dirty - The ids the save was asked to change
     * @param {Object} stored - The map as the save read it
     * @param {Object} toWrite - `stored` with the dirty ids (and any it lacked) laid over it
     * @param {Object} stampOptions - As for `_planStamps`
     * @returns {Promise<boolean|null>} Whether the write landed; null when it could not be rebased, and the
     *   caller writes the map whole as it did before
     * @private
     */
    async _writeRebased(mapKey, settings, dirty, stored, toWrite, stampOptions) {
        if (typeof storage.updateMany !== 'function') return null;
        const stampKey = `${SETTING_STAMPS_PREFIX}${mapKey}`;
        let planned = null;
        let base = {};
        try {
            const probed = await storage.tryGet(stampKey, this.storageArea);
            if (probed === null) return null;
            const existing = probed.found ? storage.parseJSON(probed.value, stampKey, null) : null;
            if (existing && typeof existing === 'object' && !Array.isArray(existing)) base = existing;
            planned = await this._planStamps(mapKey, stored, toWrite, stampOptions);
        } catch (error) {
            console.error('[SettingsStorage] Could not stamp changed settings:', error);
            return null;
        }
        const delta = planned
            ? Object.keys(planned).filter((id) => canonical(planned[id]) !== canonical(base[id]))
            : [];
        const moved = delta.find((id) => !planned[id]?.fill && !planned[id]?.system);
        const mine = Object.keys(toWrite).filter((id) => dirty.has(id) || !(id in stored));
        const parse = (value) => {
            let parsed = value;
            if (typeof parsed === 'string') {
                try {
                    parsed = JSON.parse(parsed);
                } catch {
                    return null;
                }
            }
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        };
        const result = await storage.updateMany(this.storageArea, [mapKey, stampKey], (values) => {
            const current = parse(values[mapKey]);
            if (!current) {
                return planned ? { [mapKey]: toWrite, [stampKey]: planned } : { [mapKey]: toWrite };
            }
            const next = { ...current };
            const nextStamps = { ...(parse(values[stampKey]) || {}) };
            let stampsMoved = false;
            for (const id of mine) {
                // A default fill is only for an id still absent now: a pull may have stored a chosen value since
                if (!dirty.has(id) && Object.hasOwn(current, id)) continue;
                const differs =
                    !Object.hasOwn(current, id) ||
                    canonical(stampedValue(current[id])) !== canonical(stampedValue(toWrite[id]));
                next[id] = toWrite[id];
                if (!differs) continue;
                const stamp = delta.includes(id) ? planned[id] : moved ? planned[moved] : null;
                if (stamp) {
                    nextStamps[id] = { ...stamp };
                    stampsMoved = true;
                }
            }
            return stampsMoved ? { [mapKey]: next, [stampKey]: nextStamps } : { [mapKey]: next };
        });
        return result === null ? null : true;
    }

    /**
     * The ids a save was asked to change, for the change stamps.
     * @param {Object} settings - The map being saved
     * @param {Iterable<string>|symbol|null} dirtyKeys - As for saveSettings
     * @returns {Set<string>|null} The ids, or null for a save with no dirty tracking
     * @private
     */
    _userIds(settings, dirtyKeys) {
        if (dirtyKeys === null || dirtyKeys === undefined) return null;
        if (dirtyKeys === SAVE_ALL_KEYS) return new Set(Object.keys(settings || {}));
        return dirtyKeys instanceof Set ? dirtyKeys : new Set(dirtyKeys);
    }

    /**
     * Write a settings map together with the stamps for what it changed, in one storage transaction, so a
     * tab close or a sync read between the two cannot see a new value under its old stamp. Every path that
     * writes a settings map comes through here. A stamp that cannot be planned costs only the tie-break on a
     * setting two devices both changed, so the map is then written alone, and never fails for it.
     * @param {string} mapKey - The settings map's storage key
     * @param {*} value - What to store (an import may carry a map as JSON text)
     * @param {Object|null} before - The map as stored before the write
     * @param {Object} stampOptions - As for `_planStamps`
     * @param {Object|null} [after] - The map `value` stands for, when it is not the map itself
     * @returns {Promise<boolean>} Whether the write landed
     * @private
     */
    async _writeMapWithStamps(mapKey, value, before, stampOptions, after = value) {
        let stamps = null;
        try {
            stamps = await this._planStamps(mapKey, before, after, stampOptions);
        } catch (error) {
            console.error('[SettingsStorage] Could not stamp changed settings:', error);
        }
        if (!stamps) return (await storage.setJSON(mapKey, value, this.storageArea, true)) !== false;
        const stampKey = `${SETTING_STAMPS_PREFIX}${mapKey}`;
        return (await storage.setMany({ [mapKey]: value, [stampKey]: stamps }, this.storageArea)) !== false;
    }

    /**
     * The stamps a settings-map write should land with, for the settings whose VALUE it changes.
     *
     * Values, not entries: an entry also carries its label and option list,
     * which change between builds without anyone choosing anything.
     *
     * Which ids may count is the caller's to say. `ids` names the ones a
     * person asked to change; one of those that was missing before counts too,
     * since turning on a setting newer than the save file is a choice. Without
     * `ids`, only an id already stored whose value moved counts — unless
     * `absentIsChange` (a whole map the player chose to land: an import, a
     * copy) or `system` (the seed, a migration, a rewrite), where everything
     * written counts.
     *
     * System writes stamp `{at: 0, system: true}`: older than any change a
     * person made, so they never beat one in a merge.
     *
     * `fill` stamps the ids written only because the stored map lacked them
     * (defaults this install filled in, not choices) as `{at: 0, system: true,
     * fill: true}`. A sync merge ranks a fill below every other value (see
     * `localStampWins`), so a fresh browser's defaults cannot override what an
     * existing profile holds, pinned previous defaults included. A fill never
     * overwrites a stamp that exists, and a later real change replaces it.
     *
     * `carryFrom` names a template map whose fill and pin stamps go onto this
     * map's, for a character seeded from it.
     *
     * @param {string} mapKey - The settings map's storage key
     * @param {Object|null} before - The map as stored before the write
     * @param {Object|null} after - The map as written
     * `wholeMap` says `ids` names every id (Reset to defaults) or a copy, not a person's picks: see
     * CHOSEN_BY_HAND_ONLY.
     *
     * @param {{system?: boolean, pin?: boolean, ids?: Set<string>|null, absentIsChange?: boolean, fill?: boolean,
     *   carryFrom?: string|null, wholeMap?: boolean}} [options] - What may count
     * @returns {Promise<Object|null>} The new stamp map, or null when nothing about the stamps changes
     * @private
     */
    async _planStamps(
        mapKey,
        before,
        after,
        {
            system = false,
            pin = false,
            ids = null,
            absentIsChange = false,
            fill = false,
            carryFrom = null,
            wholeMap = false,
            fillOnly = null,
        } = {}
    ) {
        const old = before && typeof before === 'object' ? before : {};
        const next = after && typeof after === 'object' ? after : {};
        const absentCounts = system || absentIsChange || Boolean(ids);
        const candidates = ids ? [...ids].filter((id) => Object.hasOwn(next, id)) : Object.keys(next);
        const changed = candidates.filter((id) =>
            Object.hasOwn(old, id)
                ? canonical(stampedValue(old[id])) !== canonical(stampedValue(next[id]))
                : absentCounts
        );
        // A write that lands a whole map (an import, a copy, a reset, a save with no dirty tracking) does not choose
        // the settings that must only ever be chosen by hand: their changed values are stamped as fills, which lose
        // to every pin and real value in a sync merge (see sync-payload `localStampWins`)
        const byHand = Boolean(ids) && !wholeMap && !absentIsChange;
        const unchosen = system
            ? []
            : changed.filter((id) => fillOnly?.has(id) || (!byHand && CHOSEN_BY_HAND_ONLY.includes(id)));
        const removed = Object.keys(old).filter((id) => !Object.hasOwn(next, id));
        const filled = fill ? Object.keys(next).filter((id) => !Object.hasOwn(old, id) && !ids?.has(id)) : [];
        if (changed.length === 0 && removed.length === 0 && filled.length === 0 && !carryFrom) return null;

        // A read that could not be made must not look like no stamps: starting from nothing, the write would put
        // that over the whole record, and every other setting would lose to an older value from another device
        const existingKey = `${SETTING_STAMPS_PREFIX}${mapKey}`;
        const probed = await storage.tryGet(existingKey, this.storageArea);
        if (probed === null) throw new Error(`${existingKey} could not be read`);
        const existing = probed.found ? storage.parseJSON(probed.value, existingKey, null) : null;
        const stamps = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
        let moved = changed.length > 0 || removed.length > 0;
        if (changed.length > 0) {
            let stamp;
            if (system) {
                stamp = pin ? { at: 0, seq: null, system: true, pin: true } : { at: 0, seq: null, system: true };
            } else {
                const rawSeq = await storage.get(SYNC_SEQ_KEY, this.storageArea, null);
                const seq = Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : null;
                stamp = { at: Date.now(), seq };
            }
            // A change outranks the stamp it was made over, even one from a device whose clock runs ahead: the sync
            // merge keeps the later stamp, so a plain `now` below the held one handed the setting back
            for (const id of changed) {
                const held = Number(stamps[id]?.at);
                stamps[id] =
                    system || !Number.isFinite(held) || held < stamp.at ? { ...stamp } : { ...stamp, at: held + 1 };
            }
            for (const id of unchosen) stamps[id] = { at: 0, seq: null, system: true, fill: true };
        }
        for (const id of removed) delete stamps[id];
        for (const id of filled) {
            if (Object.hasOwn(stamps, id)) continue;
            stamps[id] = { at: 0, seq: null, system: true, fill: true };
            moved = true;
        }
        if (carryFrom) {
            const source = await storage.getJSON(`${SETTING_STAMPS_PREFIX}${carryFrom}`, this.storageArea, null);
            if (source && typeof source === 'object' && !Array.isArray(source)) {
                for (const [id, stamp] of Object.entries(source)) {
                    if (!stamp?.fill && !stamp?.pin) continue;
                    stamps[id] = { ...stamp };
                    moved = true;
                }
            }
        }
        return moved ? stamps : null;
    }

    /**
     * Save a settings map that was never read back, without writing over what
     * the user had.
     *
     * For a map built from schema defaults because the store could not be
     * read, a key still at its default says nothing about the user's choice,
     * so the stored entry keeps it; a key moved off its default is a choice
     * made this session and wins. Refuses outright when the store cannot be
     * read now either — a blind write of defaults is the accident this exists
     * to prevent. A store with nothing under the key is written whole.
     *
     * @param {Object} settings - Settings map, as `loadSettings()` shapes it
     * @returns {Promise<boolean>} Whether a write landed
     */
    saveSettingsKeepingStored(settings) {
        const characterKey = this.getCharacterStorageKey();
        return this._serializeWrite(() => this._saveKeepingStoredTo(characterKey, settings));
    }

    /**
     * The body of {@link saveSettingsKeepingStored}, against a key fixed by the caller.
     * @param {string} characterKey - Storage key captured when the save was asked for
     * @param {Object} settings - Settings map
     * @returns {Promise<boolean>} Whether a write landed
     * @private
     */
    async _saveKeepingStoredTo(characterKey, settings) {
        const probed = await storage.tryGet(characterKey, this.storageArea);
        if (probed === null) {
            console.warn(`[SettingsStorage] Settings not saved: ${characterKey} could not be read first`);
            return false;
        }

        let stored = probed.found ? probed.value : null;
        if (typeof stored === 'string') {
            try {
                stored = JSON.parse(stored);
            } catch {
                stored = null;
            }
        }
        const defaults = this.buildDefaults();
        // Only a shared id this session actually moved off its default can be a
        // choice worth writing account-wide; the rest of the map is defaults
        // standing in for settings that were never read.
        const touchedShared = this.sharedSettingIds().filter(
            (id) => settings?.[id] && id in defaults && valueOf(settings[id]) !== valueOf(defaults[id])
        );

        // A choice this session made is a value moved off its default; the rest
        // of this map is defaults standing in for settings never read
        const chosen = new Set(
            Object.keys(settings || {}).filter(
                (id) => !(id in defaults) || valueOf(settings[id]) !== valueOf(defaults[id])
            )
        );
        if (!stored || typeof stored !== 'object') {
            const written = await this._writeMapWithStamps(characterKey, settings, null, { ids: chosen, fill: true });
            if (!written) return false;
            return this._writeSharedEntries(settings, touchedShared);
        }

        const merged = { ...stored };
        for (const [settingId, entry] of Object.entries(settings || {})) {
            const untouched = settingId in defaults && valueOf(entry) === valueOf(defaults[settingId]);
            if (!(settingId in merged) || !untouched) merged[settingId] = entry;
        }
        const written = await this._writeMapWithStamps(characterKey, merged, stored, { ids: chosen, fill: true });
        if (!written) return false;
        return this._writeSharedEntries(settings, touchedShared);
    }

    /**
     * Add character to known characters list, storing name alongside ID.
     * Migrates old flat-array format ([id, id]) to object format ([{id, name}]).
     * @param {string} characterId
     * @param {string} characterName
     * @returns {Promise<void>}
     */
    async addToKnownCharacters(characterId, characterName) {
        // The game sends the id as a NUMBER and the stored list holds STRINGS,
        // so a strict compare against the raw value never matched — every call
        // pushed a fresh duplicate of the same character, and rosters grew into
        // the hundreds. Everything below works in strings.
        const id = String(characterId);
        // A read that could not be made is not an empty roster: writing `[this one]` over it would drop every
        // other character, and the sync would carry the loss to the other devices
        const probed = await storage.tryGet(this.knownCharactersKey, this.storageArea);
        if (probed === null) return;
        const raw = probed.found ? storage.parseJSON(probed.value, this.knownCharactersKey, []) : [];
        const list = this._normalizeKnownCharacters(raw);
        const existing = list.find((c) => c.id === id);
        if (existing) {
            if (characterName && existing.name !== characterName) {
                existing.name = characterName;
                await storage.setJSON(this.knownCharactersKey, list, this.storageArea, true);
            } else if (list.length !== raw.length) {
                // The normalize pass collapsed historic duplicates — keep that
                await storage.setJSON(this.knownCharactersKey, list, this.storageArea, true);
            }
        } else {
            list.push({ id, name: characterName || id });
            await storage.setJSON(this.knownCharactersKey, list, this.storageArea, true);
        }
    }

    /**
     * Normalise stored known-characters to [{id, name}] regardless of legacy
     * format, one entry per id.
     *
     * Rosters written before the id-type fix hold the same character dozens of
     * times (a number-vs-string compare never found the existing entry), so
     * duplicates are collapsed here: one entry per id, keeping the best name
     * seen for it — a real name over an id echoed as one.
     *
     * @param {Array} raw
     * @returns {Array<{id: string, name: string}>}
     * @private
     */
    _normalizeKnownCharacters(raw) {
        if (!Array.isArray(raw)) return [];
        const byId = new Map();
        for (const entry of raw) {
            const normalized =
                typeof entry === 'object' && entry !== null
                    ? { id: String(entry.id), name: entry.name || String(entry.id) }
                    : { id: String(entry), name: String(entry) };
            const kept = byId.get(normalized.id);
            // Later entries win, except a real name is never replaced by an id echo
            if (!kept || normalized.name !== normalized.id || kept.name === kept.id) {
                byId.set(normalized.id, normalized);
            }
        }
        return [...byId.values()];
    }

    /**
     * Get list of known characters as [{id, name}] objects.
     *
     * Reads self-heal: a roster the duplicate bug inflated is collapsed and,
     * when that changed anything, written back, so the fix applies itself on
     * the first read after updating.
     *
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    async getKnownCharacters() {
        const raw = await storage.getJSON(this.knownCharactersKey, this.storageArea, []);
        const list = this._normalizeKnownCharacters(raw);
        if (Array.isArray(raw) && list.length !== raw.length) {
            await storage.setJSON(this.knownCharactersKey, list, this.storageArea, true);
        }
        return list;
    }

    /**
     * Take a character off the known-characters roster, for one that no longer exists (a deleted character
     * stays listed in the Copy Settings dialog forever otherwise).
     *
     * Only the roster entry goes. The character's saved settings map is left where it is, so removing a
     * character that is still played loses nothing: its next load lists it again (see `loadSettings`), with
     * its own settings. The character in play is never removed, nor anything while no character is known.
     *
     * @param {string|number} characterId - The character to remove
     * @returns {Promise<boolean>} True when an entry was removed and the shorter roster was written
     */
    async removeKnownCharacter(characterId) {
        const id = String(characterId ?? '');
        const isCurrent = () => !this.currentCharacterId || String(this.currentCharacterId) === id;
        if (!id || isCurrent()) return false;
        const probed = await storage.tryGet(this.knownCharactersKey, this.storageArea);
        if (probed === null || !probed.found) return false;
        const list = this._normalizeKnownCharacters(storage.parseJSON(probed.value, this.knownCharactersKey, []));
        const kept = list.filter((character) => character.id !== id);
        if (kept.length === list.length) return false;
        // A switch onto that character while the roster was read
        if (isCurrent()) return false;
        const written = await storage.setJSON(this.knownCharactersKey, kept, this.storageArea, true);
        return written !== false;
    }

    /**
     * A settings map as stored, and whether the read worked. A failed read is never "none stored": a writer that
     * keeps some of what is there would drop it all.
     * @param {string} key - The map's storage key
     * @returns {Promise<{readable: boolean, map: Object|null}>} The map, null when none or unreadable
     * @private
     */
    async _readMap(key) {
        const probed = await storage.tryGet(key, this.storageArea);
        if (probed === null) return { readable: false, map: null };
        return { readable: true, map: probed.found ? parseMap(probed.value) : null };
    }

    /**
     * A character's settings as stored now, whichever tab wrote them, after every save this tab asked for before.
     * Read only: no migration runs.
     * @param {string} characterId
     * @param {Object|null} [inHand] - The map this page holds for that character: it answers what is not stored.
     *   Without it, only what is stored is in the map
     * @param {Set<string>} [unsaved] - Ids whose value in hand is newer than the stored one
     * @returns {Promise<{map: Object, storedIds: string[]|null}|null>} The settings, and the ids the character's own
     *   map holds (null when it has none); null when they could not be read
     */
    readStoredSettings(characterId, inHand = null, unsaved = new Set()) {
        const mapKey = `${this.storageKey}_${characterId}`;
        // Copied before anything is awaited: the page's map is changed in place
        const map = {};
        for (const [id, entry] of Object.entries(inHand || this.buildDefaults())) map[id] = { ...entry };
        return this._serializeWrite(async () => {
            const own = await this._readMap(mapKey);
            const shared = await this._readSharedSettings();
            if (!own.readable || !shared.readable || shared.damaged) return null;
            const held = new Set();
            const lay = (id, stored) => {
                if (!map[id] || !stored || typeof stored !== 'object') return;
                held.add(id);
                if (unsaved.has(id)) return;
                mergeStoredEntry(map[id], stored);
                if (BOOLEAN_TO_SELECT[id] && Object.hasOwn(stored, 'isTrue') && !Object.hasOwn(stored, 'value')) {
                    map[id].value = BOOLEAN_TO_SELECT[id](stored.isTrue);
                }
            };
            for (const [id, stored] of Object.entries(own.map || {})) lay(id, stored);
            for (const id of this.sharedSettingIds()) lay(id, shared.map?.[id]);
            if (!inHand) for (const id of Object.keys(map)) if (!held.has(id)) delete map[id];
            return { map, storedIds: own.map && Object.keys(own.map).length > 0 ? Object.keys(own.map) : null };
        });
    }

    /**
     * The map to copy onto a character, with Iron Cow mode left as that character has it. The mode is never
     * carried: off would unlock an iron cow's market features, on would lock a market character with no
     * snapshot to go back to. Where either side has it on, the settings it holds off stay the target's too.
     * @param {Object} source - The map being copied
     * @param {Object|null} before - The target's stored map
     * @param {Iterable<string>} modeManagedIds - The settings Iron Cow mode holds
     * @returns {{map: Object, filled: Set<string>}} The map to write, and the ids in it that are this install's
     *   defaults rather than anyone's choice
     * @private
     */
    _keepIronCowMode(source, before, modeManagedIds, alsoHold = []) {
        const sourceOn = valueOf(source.ironCow_enabled);
        const targetOn = valueOf(before?.ironCow_enabled);
        const held = ['ironCow_enabled', ...(sourceOn || targetOn ? modeManagedIds : []), ...alsoHold];
        // A target with no map takes the defaults, so a first run does not read the held ids as new to it. One
        // with a map keeps lacking what it lacked: the loader answers those, pinning what an older player had
        const local = before ?? {};
        const filled = new Set();
        if (!before) {
            for (const id of held) {
                if (!source[id]) continue;
                local[id] = defaultEntry(id, source[id]);
                filled.add(id);
            }
        }
        return { map: withHeldSettings(source, local, held), filled };
    }

    /**
     * Sync current settings to a specified subset of characters.
     * @param {Object} settings - Current settings to copy
     * @param {string[]} targetIds - IDs to sync to (omit to sync to all others)
     * @param {Iterable<string>} [modeManagedIds] - The settings Iron Cow mode holds; a target with the mode on keeps
     *   its own values of these
     * @returns {Promise<number>} Number of characters synced
     */
    async syncSettingsToAllCharacters(settings, targetIds, modeManagedIds = []) {
        // The source is whoever was current when the button was pressed — the
        // character `settings` was read off. Re-reading it after the awaits
        // below would exclude the wrong character from the targets and copy the
        // wrong character's task lists.
        const sourceId = this.currentCharacterId;
        const knownCharacters = await this.getKnownCharacters();
        let syncedCount = 0;

        const targets = targetIds
            ? knownCharacters.filter((c) => targetIds.includes(c.id))
            : knownCharacters.filter((c) => c.id !== sourceId);

        const taskScopedValues = await Promise.all(
            TASK_CHARACTER_SCOPED_PREFIXES.map((prefix) =>
                storage.getJSON(`${prefix}_${sourceId}`, this.storageArea, null)
            )
        );

        for (const character of targets) {
            if (character.id === sourceId) continue;
            const characterKey = `${this.storageKey}_${character.id}`;
            const { readable, map: before } = await this._readMap(characterKey);
            // A target that cannot be read could be an iron cow: leave it rather than write over its mode
            if (!readable) continue;
            const { map, filled } = this._keepIronCowMode(settings, before, modeManagedIds);
            let targetWritten = await this._writeMapWithStamps(characterKey, map, before, {
                absentIsChange: true,
                fillOnly: filled,
            });

            for (let i = 0; i < TASK_CHARACTER_SCOPED_PREFIXES.length; i++) {
                if (taskScopedValues[i] === null) continue;
                const targetKey = `${TASK_CHARACTER_SCOPED_PREFIXES[i]}_${character.id}`;
                const written = await storage.setJSON(targetKey, taskScopedValues[i], this.storageArea, true);
                if (written === false) targetWritten = false;
            }
            if (targetWritten) syncedCount++;
        }

        return syncedCount;
    }

    /**
     * Merge a handful of setting entries into every other known character's
     * stored map, leaving the rest of their settings alone.
     *
     * The whole-map copies above are the "make this alt like my main" gesture;
     * this is the narrow one — a few keys that describe a device rather than a
     * playstyle, such as the sync group's token and switches.
     *
     * A known character with nothing stored is skipped rather than seeded: a
     * map holding six keys would, on that character's next load, read as a
     * settings map written by some other build of the script and set off the
     * first-run reconciliation. It is named in the result instead.
     *
     * @param {Object} entries - Setting entries by id, shaped as loadSettings() writes them
     * @returns {Promise<{copied: Array<{id: string, name: string}>, skipped: Array<{id: string, name: string}>}>}
     */
    async copySettingEntriesToOtherCharacters(entries) {
        const ids = Object.keys(entries || {});
        const copied = [];
        const skipped = [];
        if (ids.length === 0) return { copied, skipped };

        // Account-wide ids among them go to the shared map as well, which is
        // where every character reads them from — this is how the player
        // resolves a carry-over that could not decide for itself.
        // A copy carries this tab's values, not a person's pick of each: a setting chosen only by hand
        // (CHOSEN_BY_HAND_ONLY) is landed as a fill, here and in the character maps below
        const sharedWritten = await this._writeSharedEntries(
            entries,
            this.sharedSettingIds().filter((id) => ids.includes(id)),
            undefined,
            true
        );
        if (!sharedWritten) throw new Error('The device-wide settings could not be written');

        // Fixed for the whole walk: the loop awaits a read and a write per
        // character, and a switch part way through would start excluding a
        // different character from "the other characters".
        const sourceId = String(this.currentCharacterId);

        for (const character of await this.getKnownCharacters()) {
            if (String(character.id) === sourceId) continue;
            const characterKey = `${this.storageKey}_${character.id}`;
            const stored = await storage.getJSON(characterKey, this.storageArea, null);
            if (!stored || typeof stored !== 'object' || Object.keys(stored).length === 0) {
                skipped.push(character);
                continue;
            }
            const merged = { ...stored };
            for (const id of ids) merged[id] = { ...entries[id] };
            const written = await this._writeMapWithStamps(characterKey, merged, stored, {
                ids: new Set(ids),
                wholeMap: true,
            });
            if (written) copied.push(character);
            else skipped.push(character);
        }

        return { copied, skipped };
    }

    /**
     * Copy another character's whole settings map onto the current character.
     *
     * The inverse of the sync buttons: they push this character's settings out,
     * this pulls another character's settings in — the one-click "make this new
     * alt like my main" a fresh character wants. The map is written whole, the
     * same shape a normal save uses, so the caller only has to reload config.
     *
     * @param {string} sourceId - The character to copy settings from
     * @param {Iterable<string>} [modeManagedIds] - The settings Iron Cow mode holds (see `_keepIronCowMode`)
     * @param {(map: Object, snapshot: Object|null, key: string) => {map: Object, hold: string[]}} [ownValues] - The source map with
     *   the mode's released settings as its player had them, given a `tryGet` of the source's snapshot
     * @returns {Promise<boolean>} True when a map was found and written
     */
    async copySettingsFromCharacter(sourceId, modeManagedIds = [], ownValues = null) {
        if (!sourceId || !this.currentCharacterId || String(sourceId) === String(this.currentCharacterId)) {
            return false;
        }
        // The destination is the character the user was on when they pressed
        // the button, not whoever is current when the source map comes back —
        // a switch during the read would otherwise overwrite the arriving
        // character's settings with a map they never asked for.
        const destinationKey = this.getCharacterStorageKey();
        const sourceMap = await storage.getJSON(`${this.storageKey}_${sourceId}`, this.storageArea, null);
        if (!sourceMap || typeof sourceMap !== 'object' || Object.keys(sourceMap).length === 0) {
            return false;
        }
        if (this.getCharacterStorageKey() !== destinationKey) {
            console.warn('[SettingsStorage] Settings not copied: the character changed while the source map loaded');
            return false;
        }
        const snapshotKey = `toolasha_ironCowSnapshot_${sourceId}`;
        const snapshot = ownValues && (await storage.tryGet(snapshotKey, this.storageArea));
        const { readable, map: before } = await this._readMap(destinationKey);
        if (!readable || this.getCharacterStorageKey() !== destinationKey) return false;
        const source = ownValues ? ownValues(sourceMap, snapshot, snapshotKey) : { map: sourceMap, hold: [] };
        const { map, filled } = this._keepIronCowMode(source.map, before, modeManagedIds, source.hold);
        const options = { absentIsChange: true, fillOnly: filled };
        if (!(await this._writeMapWithStamps(destinationKey, map, before, options))) return false;
        // The map is the source character's; the migration record left behind is
        // this character's, and it describes a map that is no longer here. A
        // source last written by a build that predates a merge would otherwise
        // keep its retired ids forever and never gain the ids that replaced
        // them. See _clearKeyMigrationState.
        await this._clearKeyMigrationState(destinationKey);
        return true;
    }

    /**
     * The known characters, other than the current one, that actually have
     * settings saved — the only ones worth offering as a copy source.
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    async charactersWithSettings() {
        const known = await this.getKnownCharacters();
        const withSettings = [];
        for (const character of known) {
            if (String(character.id) === String(this.currentCharacterId)) continue;
            const map = await storage.getJSON(`${this.storageKey}_${character.id}`, this.storageArea, null);
            if (map && typeof map === 'object' && Object.keys(map).length > 0) {
                withSettings.push(character);
            }
        }
        return withSettings;
    }

    /**
     * Get a single setting value
     * @param {string} settingId - Setting ID
     * @param {*} defaultValue - Default value if not found
     * @returns {Promise<*>} Setting value
     */
    async getSetting(settingId, defaultValue = null) {
        const settings = await this.loadSettings();
        const setting = settings[settingId];

        if (!setting) {
            return defaultValue;
        }

        // Return boolean for checkbox settings
        if (isBooleanType(setting.type)) {
            return setting.isTrue ?? defaultValue;
        }

        // Return value for other settings
        return setting.value ?? defaultValue;
    }

    /**
     * Set a single setting value
     * @param {string} settingId - Setting ID
     * @param {*} value - New value
     * @returns {Promise<void>}
     */
    async setSetting(settingId, value, { typed } = {}) {
        // Captured before the load, checked after it. `loadSettings()` reads
        // the key that was current when it started, and `saveSettings()` below
        // asks for the key that is current when it runs — so a character switch
        // landing in that gap wrote the departing character's whole settings
        // map, plus this edit, under the arriving character's key.
        const characterKey = this.getCharacterStorageKey();
        const settings = await this.loadSettings();
        if (this.getCharacterStorageKey() !== characterKey) {
            console.warn(
                `[SettingsStorage] Setting '${settingId}' not saved: the character changed while settings loaded`
            );
            return;
        }
        if (!this.readabilityOf(settings)?.character) {
            // The map in hand is defaults standing in for settings that could
            // not be read; writing it back would put them over the user's
            console.warn(`[SettingsStorage] Setting '${settingId}' not saved: settings could not be read first`);
            return;
        }

        if (!settings[settingId]) {
            console.warn(`Setting '${settingId}' not found`);
            return;
        }

        // Update value
        if (isBooleanType(settings[settingId].type)) {
            settings[settingId].isTrue = value;
        } else {
            settings[settingId].value = value;
        }
        if (typed === true) settings[settingId].typed = true;
        else if (typed === false) delete settings[settingId].typed;

        // Freshly loaded a few lines up, so a whole-map write would be correct
        // here too — but naming the one id it changed costs nothing and keeps a
        // concurrent client's change made during that gap.
        await this.saveSettings(settings, [settingId]);
    }

    /**
     * Reset all settings to defaults
     * @returns {Promise<void>}
     */
    async resetToDefaults() {
        // Clear per-character settings so loadSettings() returns defaults
        const characterKey = this.getCharacterStorageKey();
        await storage.delete(characterKey, this.storageArea);
    }

    /**
     * Export all settings as JSON (full dump of settings store)
     * Includes global keys and every character's keys.
     * Excludes transient cache data, and the GitHub token and sync passphrase in every settings map.
     * @returns {Promise<string>} JSON string
     */
    async exportSettings() {
        const allData = await storage.getAll(this.storageArea);

        // Transient caches, and anything device-local. `toolasha_local_` is the
        // prefix the sync payload and the full backup both strip
        // (`LOCAL_ONLY_KEY_PREFIXES` in features/sync/sync-payload.js,
        // `DEVICE_LOCAL_KEY_PREFIXES` in utils/full-backup.js); this export is
        // the third way the settings store leaves the machine and was the one
        // still carrying them. See DEVICE_LOCAL_KEY_PREFIXES above.
        const EXCLUDE_PREFIXES = ['marketplace_cache', ...DEVICE_LOCAL_KEY_PREFIXES];
        const exported = {};

        for (const [key, value] of Object.entries(allData)) {
            if (EXCLUDE_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
            const safe = key.startsWith(this.storageKey) ? withoutSecrets(value) : value;
            if (safe !== undefined) exported[key] = safe;
        }

        return JSON.stringify(exported, null, 2);
    }

    /**
     * What to tell a player who just saved a full backup: unlike {@link exportSettings}, it holds the settings maps
     * whole, the credentials in them included, so that a restore puts them back.
     * @returns {Promise<string>} The warning, or '' when no stored map holds a credential. Settings that cannot be
     *   read answer with the warning, since they may hold one
     */
    async backupSecretsNotice() {
        const names = { sync_token: 'GitHub token', sync_passphrase: 'sync passphrase' };
        const secrets = secretSettingIds();
        const found = new Set();
        const keys = await storage.tryGetAllKeys(this.storageArea);
        const mapKeys = (keys ?? []).filter((key) => String(key).startsWith(this.storageKey));
        const maps = await Promise.all(mapKeys.map((key) => this._readMap(key)));
        const unread = keys === null || maps.some(({ readable }) => !readable);
        for (const id of secrets) if (unread || maps.some(({ map }) => valueOf(map?.[id]))) found.add(id);
        if (found.size === 0) return '';
        return (
            `This file ${unread ? 'may hold' : 'holds'} your ${[...found].map((id) => names[id] ?? id).join(' and ')}, ` +
            'in plain text. Keep it to yourself; to share settings, use Export Settings, which leaves them out.'
        );
    }

    /**
     * The device-wide ids a file's device-wide map lacks because they were at their default where it was written
     * (that map holds only what someone changed). Taken only when this character's copy in the file is the
     * default and no other character's copy disagrees, so a stale per-character value is never applied.
     * @param {Object} data - The parsed file
     * @param {string|null} characterId - The importing character
     * @param {Object|null} before - The device-wide map stored here
     * @param {Set<string>} held - Ids a file never sets
     * @returns {Object} Entries to lay over the stored map
     * @private
     */
    _fileSharedDefaults(data, characterId, before, held) {
        const shared = parseMap(data[SHARED_SETTINGS_KEY]);
        const own = parseMap(data[`${this.storageKey}_${characterId}`]);
        if (!shared || !own || !before) return {};
        const others = Object.keys(data)
            .filter((key) => key.startsWith(`${this.storageKey}_`) && key !== SHARED_SETTINGS_KEY)
            .map((key) => parseMap(data[key]));
        const entries = {};
        for (const id of this.sharedSettingIds()) {
            if (held.has(id) || shared[id] || !own[id] || !before[id]) continue;
            const asDefault = canonical(valueOf(defaultEntry(id, own[id])));
            if (others.every((map) => !map?.[id] || canonical(valueOf(map[id])) === asDefault)) entries[id] = own[id];
        }
        return entries;
    }

    /**
     * Import settings from JSON
     * Only imports global keys and keys matching the current character ID.
     * Character-specific keys for other characters are skipped.
     *
     * A settings map that arrives without a migration record of its own — a file
     * written by a build older than a merge — leaves this profile's record
     * describing a map it no longer holds, and the retired ids in the file would
     * never be carried to the ids that replaced them. The record is cleared for
     * exactly those maps, so the next load reconciles what was imported.
     *
     * A file never sets a sync setting, the GitHub token and passphrase least of all: settings files get shared, and
     * another player's token would point this device's sync at their gist. Nor a machine setting (thread counts and
     * the like). This device keeps what it has of those, including nothing. The device-wide map holds only some
     * ids, so the file's are laid over the stored one rather than replacing it.
     *
     * @param {string} jsonString - JSON string
     * @param {Object} [options] - How to read it
     * @param {boolean} [options.ownData] - The JSON is this player's own copy (the settings mirror), not a file
     * @param {() => Promise<boolean>} [options.beforeWrite] - Awaited once the file is known to be usable and before
     *   anything is written; false stops the import there
     * @returns {Promise<{imported: number, skipped: number, ignoredCredentials?: boolean, keptSync?: boolean}
     *   |{unreadable: true}|{cancelled: true}|null>} Import result; `unreadable` when a stored map could not be read, null for any
     *   other failure. Either failure may follow a partial write once the first map has landed
     */
    async importSettings(jsonString, { ownData = false, beforeWrite } = {}) {
        try {
            const data = JSON.parse(jsonString);
            // A settings export is one flat key → value map. Anything else would
            // have its top-level keys written into the settings store as if they
            // were settings: an array's indices, or — the likely mistake, the
            // two files sit side by side — a full backup's `formatVersion`,
            // `exportedAt` and `stores`, the last being the whole database as a
            // single settings key, reported back as "3 keys imported".
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                console.error('[Settings Storage] Import refused: the file is not a settings export');
                return null;
            }
            if ('formatVersion' in data && data.stores && typeof data.stores === 'object') {
                console.error('[Settings Storage] Import refused: this is a full backup; use Restore Backup instead');
                return null;
            }
            const currentCharId = this.currentCharacterId;
            let imported = 0;
            let skipped = 0;
            /** Keys this import actually wrote, handed to reconcileKeyMigrationState below */
            const importedKeys = [];

            // A settings map this import would write that is not a map (a damaged or hand-edited file) refuses
            // the whole file before anything is written: stored, it would replace every setting under that key
            const writtenMaps = [this.storageKey, SHARED_SETTINGS_KEY];
            if (currentCharId) writtenMaps.push(`${this.storageKey}_${currentCharId}`);
            const unusable = writtenMaps.find((key) => Object.hasOwn(data, key) && !parseMap(data[key]));
            if (unusable) {
                console.error(`[Settings Storage] Import refused: ${unusable} in the file is not a settings map`);
                return null;
            }

            const knownCharacters = new Set((await this.getKnownCharacters()).map((character) => character.id));
            if (data[this.knownCharactersKey]) {
                for (const character of this._normalizeKnownCharacters(data[this.knownCharactersKey])) {
                    knownCharacters.add(character.id);
                }
            }

            // A character removed from the roster can still have its settings map
            // here. Its id is as much "another character" as a listed one, and
            // short game ids miss the digit-run pattern below.
            // The lookup only widens the skip set; if it cannot be made the import still runs.
            let localKeys = [];
            try {
                const listed = await storage.tryGetAllKeys(this.storageArea);
                if (Array.isArray(listed)) localKeys = listed;
            } catch (error) {
                console.warn('[Settings Storage] Could not list local keys for import; continuing without:', error);
            }
            const mapPrefix = `${this.storageKey}_`;
            for (const localKey of localKeys) {
                if (
                    typeof localKey === 'string' &&
                    localKey.startsWith(mapPrefix) &&
                    // The device-wide map is no character's: taken for one, the file's copy was skipped
                    localKey !== SHARED_SETTINGS_KEY &&
                    localKey.length > mapPrefix.length
                ) {
                    knownCharacters.add(localKey.slice(mapPrefix.length));
                }
            }

            // Every key this file writes, then every map behind them, all before the first write
            const entries = [];
            for (const [key, value] of Object.entries(data)) {
                // Excluded on the way out and just as much on the way in; see
                // DEVICE_LOCAL_KEY_PREFIXES. Not counted as skipped — skipped is
                // "belongs to another character", which the summary offers to
                // explain, and this is "never travels" with nothing to explain.
                if (DEVICE_LOCAL_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
                // The file's stamps describe when the settings changed on the
                // machine that exported them. Importing is a change made now,
                // and it is stamped as one below
                if (key.startsWith(SETTING_STAMPS_PREFIX)) continue;

                const charIdMatch =
                    key.match(/_([0-9a-f]{24})$/i) ||
                    key.match(/_(\d{10,})$/) ||
                    this._matchKnownCharacterSuffix(key, knownCharacters);

                if (charIdMatch) {
                    const keyCharId = charIdMatch[1];
                    if (currentCharId && keyCharId !== String(currentCharId)) {
                        skipped++;
                        continue;
                    }
                }
                entries.push([key, value]);
            }

            const stored = new Map();
            const mapKeys = entries.map(([key]) => key).filter((key) => key.startsWith(this.storageKey));
            for (const key of new Set([...writtenMaps, ...mapKeys])) {
                const { readable, map } = await this._readMap(key);
                if (!readable) {
                    console.error(`[Settings Storage] Import refused: ${key} could not be read`);
                    return { unreadable: true };
                }
                stored.set(key, map);
            }

            const held = new Set([...syncSettingIds(), ...secretSettingIds(), ...DEVICE_LOCAL_SETTING_IDS]);
            // The device-wide map first: it speaks for the device where a character's copy says otherwise
            const speaking = [SHARED_SETTINGS_KEY, `${this.storageKey}_${currentCharId}`, this.storageKey];
            const fileMaps = speaking.map((key) => parseMap(data[key]));
            const ignoredCredentials =
                !ownData && fileMaps.some((map) => secretSettingIds().some((id) => valueOf(map?.[id])));
            const keptSync =
                !ownData &&
                syncSettingsDiffer(
                    fileMaps,
                    speaking.map((key) => stored.get(key))
                );

            if (beforeWrite && !(await beforeWrite())) return { cancelled: true };

            for (const [key, value] of entries) {
                const isMap = key.startsWith(this.storageKey);
                const written = isMap
                    ? // Read again and written under the settings-write lock: another tab's save since the reads
                      // above (a token typed there) is what this device now holds
                      await this._serializeWrite(async () => {
                          const { readable, map: before } = await this._readMap(key);
                          if (!readable) return 'unreadable';
                          let incoming = value;
                          let filled = null;
                          if (ownData) incoming = withLocalSecrets(value, before);
                          else {
                              incoming = withHeldSettings(value, before, held);
                              if (key === SHARED_SETTINGS_KEY) {
                                  const defaults = this._fileSharedDefaults(data, currentCharId, before, held);
                                  incoming = { ...before, ...defaults, ...parseMap(incoming) };
                              } else if (!before && !stored.get(this.storageKey)) {
                                  // Nothing stored: a held id left out would read as an older player's map and be
                                  // pinned to the old default, so it is written as what a new install has
                                  ({ map: incoming, filled } = withNewInstallValues(incoming, value, held));
                              }
                          }
                          return this._writeMapWithStamps(
                              key,
                              incoming,
                              before,
                              { absentIsChange: true, fillOnly: filled },
                              parseMap(incoming)
                          );
                      })
                    : (await storage.setJSON(
                          key,
                          // Restored tabs, goals, watchlist rows and layouts are newer than any deletion the gist
                          // still carries (restored-tab-config.js, restored-curated-records.js)
                          isTabConfigKey(key) ? restampRestoredTabConfig(value) : restampRestoredRecord(key, value),
                          this.storageArea,
                          true
                      )) !== false;
                if (!written || written === 'unreadable') {
                    await this.reconcileKeyMigrationState(importedKeys);
                    console.error(`[Settings Storage] Import stopped: ${key} could not be written`);
                    return written === 'unreadable' ? { unreadable: true } : null;
                }
                imported++;
                importedKeys.push(key);
            }

            await this.reconcileKeyMigrationState(importedKeys);

            const result = { imported, skipped };
            if (ignoredCredentials) result.ignoredCredentials = true;
            if (keptSync) result.keptSync = true;
            return result;
        } catch (error) {
            console.error('[Settings Storage] Import failed:', error);
            return null;
        }
    }

    /**
     * Check if a key ends with a known character ID suffix
     * @param {string} key - Storage key
     * @param {Set<string>} knownIds - Set of known character ID strings
     * @returns {Array|null} Match array with captured ID at index 1, or null
     * @private
     */
    _matchKnownCharacterSuffix(key, knownIds) {
        const lastUnderscore = key.lastIndexOf('_');
        if (lastUnderscore === -1) return null;
        const suffix = key.substring(lastUnderscore + 1);
        if (knownIds.has(suffix)) {
            return [key, suffix];
        }
        return null;
    }
}

const settingsStorage = new SettingsStorage();

export default settingsStorage;
