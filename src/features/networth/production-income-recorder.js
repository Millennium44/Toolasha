/**
 * Production and offline income, recorded per day.
 *
 * ## Why this has to exist
 *
 * Every other source the gold attribution reads is already written down
 * somewhere: combat and gathering drops in the loot log, alchemy in its session
 * stores, enhancing in its sessions, trades in the ledger. Production is not.
 * The loot log does record what a cooking action produced, but never what it
 * consumed — and a production action that turns two hundred thousand of inputs
 * into two hundred and ten thousand of outputs added ten thousand to the
 * account, not two hundred and ten. Reading only the log would report the
 * gross as income and overstate a day of crafting several times over.
 *
 * So this records both halves as the actions complete, and stores the day's
 * running totals.
 *
 * ## What it can and cannot see
 *
 * The recipe and the number of actions completed are known exactly; the outputs
 * are what the recipe says they are, with Gourmet's extra output at its expected
 * value, and the inputs are the recipe's with Artisan's reduction at its average
 * and one upgrade item per action. Rare extra drops from a production action
 * are *not* counted here — they land in the loot log, and counting them in both
 * places would be worse than counting them in neither. This is why the
 * attribution panel labels production as an estimate and everything else as
 * measured.
 *
 * Offline progress is recorded from the Welcome Back payload as it arrives.
 * Nothing that happened before this recorder existed can be recovered, which is
 * what the panel's coverage line is for.
 *
 * ## Storage
 *
 * One record per calendar month in the `networthHistory` store, holding one
 * small row per day. A day's row is rewritten as the day goes on; every earlier
 * month is settled and never touched again (see `utils/chunked-history.js`).
 * Deliberately not a new object store: adding one costs a database version bump,
 * and a per-month record beside the net worth series it is read with fits the
 * store's key budget without one.
 */

import storage from '../../core/storage.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { calculateOfflineEconomics } from '../../utils/offline-economics-calculator.js';
import { expectedValueCalculator } from '../../utils/bundle-bridge.js';
import { createChunkedHistory, timeChunkId } from '../../utils/chunked-history.js';
import { getItemPrice } from '../../utils/market-data.js';
import { withAbsurdAsksHeld } from '../../utils/market-values.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { upgradeOutputLevels } from '../../utils/upgrade-enhancement.js';
import { getDrinkConcentration, parseGourmetBonus } from '../../utils/tea-parser.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { drinkEffectConcentration, drinkOutcomes, mixOutcomes } from '../../utils/talisman-bonuses.js';
import { parseEquipmentTalismanBuff } from '../../utils/equipment-parser.js';
import { PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { localDayId, dayStart } from './gold-sources.js';
import { registerDayRowRetention, pruneDayRows, foldPulledDays } from './day-row-retention.js';

const STORE_NAME = 'networthHistory';
const RECORD_PREFIX = 'prodIncomeRec';

/** Beyond this, a day's row is dropped — the panel's longest window is 30 days */
const RETENTION_DAYS = 400;

/*
 * The same window, told to sync: without it a day this recorder pruned stayed in the gist and every pull
 * wrote it back (see day-row-retention.js).
 */
registerDayRowRetention({
    store: STORE_NAME,
    recordPrefix: RECORD_PREFIX,
    days: RETENTION_DAYS,
    granularity: 'month',
});

/**
 * Which chunk a day row belongs to. Named so a row mutation can record the month it
 * touched without reaching into the store.
 * @param {Object} row - A day row
 * @returns {string} Chunk id
 */
const rowChunkId = (row) => timeChunkId(dayStart(row?.d), 'month');

/** Reads of the saved days one completion waits through while logins keep replacing them */
const MAX_RECORD_READS = 5;

/**
 * A day's production and offline income.
 *
 * `outputValue` and `inputValue` are kept apart rather than netted, so the panel
 * can show what a day of production grossed as well as what it actually added.
 *
 * @typedef {Object} ProductionDay
 * @property {string} d - Local day id, `YYYY-MM-DD`
 * @property {number} outputValue - What the recipes produced, at market
 * @property {number} inputValue - What they consumed, at market
 * @property {number} actions - Actions completed and valued
 * @property {number} offlineProfit - Net Welcome Back income recorded that day: `offlineBase` plus
 *   every entry of `offlineSessions`
 * @property {Object<string, number>} [offlineSessions] - Each Welcome Back session's net income, keyed
 *   by the offline window it covered, so two copies of a day union exactly
 * @property {number} [offlineBase] - Offline income recorded before sessions were kept apart
 * @property {Object<string, Object<string, Object<number, number|null>>>} [offlineLevels] - By id in
 *   `offlineSessions`: what each level of an enhanced item was counted at (`countedLevels` of
 *   offline-economics-calculator.js), and the level change itself. Absent for a session with none, or recorded by an older build
 * @property {Object<string, boolean>} [offlinePartial] - Ids of `offlineSessions` whose figure left an
 *   unpriced item out (`isPartial` from the offline economics). Absent means every session was whole, which
 *   is how an older record reads; an older build ignores it and copies it along with the row
 * @property {number} [unpricedActions] - Actions left out because an input or
 *   output had no market price; the day's production figure is short by these
 */

/**
 * @param {Object<string, number>} sessions - Offline sessions
 * @returns {number} Their total
 */
const sumOf = (sessions) => Object.values(sessions).reduce((total, value) => total + num(value), 0);

/**
 * @param {ProductionDay} row - A day row
 * @returns {Object<string, number>|null} The row's offline sessions, or null for a legacy row
 */
function sessionsOf(row) {
    const sessions = row?.offlineSessions;
    return sessions && typeof sessions === 'object' ? sessions : null;
}

/**
 * @param {ProductionDay} row - A day row
 * @returns {Object<string, boolean>} The flagged session ids, empty when none
 */
export function partialSessionsOf(row) {
    const flags = row?.offlinePartial;
    return flags && typeof flags === 'object' ? flags : {};
}

/**
 * @param {ProductionDay} row - A day row
 * @returns {Object<string, Object>} The levels each session id was counted at, empty when none
 */
export function offlineLevelsOf(row) {
    const levels = row?.offlineLevels;
    return levels && typeof levels === 'object' ? levels : {};
}

/**
 * The levels of two copies' sessions: each from the copy whose figure the merge keeps, or the other when it
 * holds the same figure (an older build can have dropped them from one).
 * @param {ProductionDay} a - The copy whose figure wins
 * @param {ProductionDay} b - The other
 * @param {Object<string, number>} sessions - The merged sessions
 * @returns {Object<string, Object>}
 */
function mergeOfflineLevels(a, b, sessions) {
    const levels = {};
    for (const [id, figure] of Object.entries(sessions)) {
        const from = [a, b].find((row) => sessionsOf(row)?.[id] === figure && offlineLevelsOf(row)[id]);
        if (from) levels[id] = offlineLevelsOf(from)[id];
    }
    return levels;
}

/**
 * A row's offline income split into its base and kept-apart sessions. A row with
 * no sessions is all base.
 * @param {ProductionDay} row - A day row
 * @returns {{base: number, sessions: Object<string, number>|null}} The split
 */
function offlineParts(row) {
    const sessions = sessionsOf(row);
    if (!sessions) return { base: num(row?.offlineProfit), sessions: null };
    // The base is what the total holds beyond the sessions: the same as `offlineBase` for a row this
    // build wrote, and for a row an older build added to by its scalar total alone, that addition too
    return { base: num(row.offlineProfit) - sumOf(sessions), sessions };
}

/**
 * The offline income of two copies of one day.
 * @param {ProductionDay} a - One copy
 * @param {ProductionDay} b - The other
 * @returns {{profit: number, base: number, sessions: Object<string, number>|null,
 *   partial: Object<string, boolean>, levels: Object<string, Object>}} The merged income; `sessions` is null when neither copy keeps sessions
 *   apart; `partial` is the union of both copies' flags (a session short on one copy is short)
 */
function mergeOffline(a, b) {
    const pa = offlineParts(a);
    const pb = offlineParts(b);
    const partial = { ...partialSessionsOf(b), ...partialSessionsOf(a) };
    const base = Math.abs(pb.base) > Math.abs(pa.base) ? pb.base : pa.base;
    if (!pa.sessions && !pb.sessions) return { profit: base, base, sessions: null, partial, levels: {} };
    const sessions = { ...(pb.sessions || {}), ...(pa.sessions || {}) };
    let profit = base;
    for (const value of Object.values(sessions)) profit += num(value);
    return { profit, base, sessions, partial, levels: mergeOfflineLevels(a, b, sessions) };
}

/**
 * @param {ProductionDay} row - A day row
 * @param {{profit: number, sessions: Object<string, number>|null, partial: Object<string, boolean>}} merged - Merged offline income
 * @returns {boolean} Whether the row already is that offline income, so it can be returned as is
 */
function sameOffline(row, merged) {
    const sessions = sessionsOf(row);
    const flags = Object.keys(partialSessionsOf(row));
    if (flags.length !== Object.keys(merged.partial).length || !flags.every((k) => k in merged.partial)) return false;
    const levels = Object.keys(offlineLevelsOf(row));
    if (levels.length !== Object.keys(merged.levels).length || !levels.every((k) => k in merged.levels)) return false;
    if (!merged.sessions) return !sessions && num(row.offlineProfit) === merged.profit;
    if (!sessions || num(row.offlineProfit) !== merged.profit) return false;
    const keys = Object.keys(merged.sessions);
    return keys.length === Object.keys(sessions).length && keys.every((k) => k in sessions);
}

/**
 * Two copies of one day's row, as the one row the day has.
 *
 * A day's row is rewritten all day, and a sync brings two versions of it
 * together: the one a device pushed, and the one another device pulled and
 * kept adding to. Kept side by side, every reader summed both and the day's
 * production and offline income counted twice.
 *
 * The rows carry no device id and no update stamp, so a copy that was extended
 * cannot be told from one recorded separately on another device. Taking the
 * further-along copy is exact for the first, which is how a synced day
 * diverges, and can only undercount the second — never count an action twice.
 * Summing would be exact for the second and double every synced day.
 *
 * Each half is taken whole from one copy, so the figures that net against each
 * other always come from the same recording:
 * - production (`outputValue`, `inputValue`, `actions`): the copy with more
 *   actions; on a tie, the larger gross;
 * - offline income: sessions are kept by id and unioned, so signed sessions that
 *   partly cancel still merge exactly. A row from before sessions were kept apart
 *   has only a scalar `offlineProfit`, taken as the base; of two bases the one
 *   further from zero wins (the legacy rule);
 * - `unpricedActions`: the larger count.
 * A tie throughout keeps the first copy, which in a fold is this device's.
 *
 * @param {ProductionDay} a - One copy (this device's, in a fold)
 * @param {ProductionDay} b - The other
 * @returns {ProductionDay} The merged row
 */
export function mergeProductionDays(a, b) {
    if (!a) return b;
    if (!b) return a;
    const actionsA = num(a.actions);
    const actionsB = num(b.actions);
    const grossA = num(a.outputValue) + num(a.inputValue);
    const grossB = num(b.outputValue) + num(b.inputValue);
    const production = actionsB > actionsA || (actionsB === actionsA && grossB > grossA) ? b : a;
    const offline = mergeOffline(a, b);
    const unpriced = Math.max(num(a.unpricedActions), num(b.unpricedActions));

    for (const copy of [a, b]) {
        if (production === copy && unpriced === num(copy.unpricedActions) && sameOffline(copy, offline)) return copy;
    }

    const out = {
        ...a,
        outputValue: num(production.outputValue),
        inputValue: num(production.inputValue),
        actions: num(production.actions),
        offlineProfit: offline.profit,
    };
    delete out.offlineSessions;
    delete out.offlineBase;
    delete out.offlinePartial;
    delete out.offlineLevels;
    if (Object.keys(offline.levels).length > 0) out.offlineLevels = offline.levels;
    if (Object.keys(offline.partial).length > 0) out.offlinePartial = offline.partial;
    if (offline.sessions) {
        out.offlineSessions = offline.sessions;
        out.offlineBase = offline.base;
    }
    if (unpriced > 0) out.unpricedActions = unpriced;
    else delete out.unpricedActions;
    return out;
}

/**
 * @param {*} value
 * @returns {number} The value, or 0 when it is not a finite number
 */
function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

/**
 * An unenhanced unit at market; coins, which some recipes take, at face value.
 * @param {string} itemHrid - Item
 * @param {number} [enhancementLevel] - Enhancement level to price at; recipe inputs are
 *   always +0, but the upgrade item is priced at the stack the action selected and the output at the level it
 *   carried over
 * @returns {number|null} Coins per unit, or null when unpriced
 */
function unitPrice(itemHrid, enhancementLevel = 0) {
    if (itemHrid === '/items/coin') return 1;
    return withAbsurdAsksHeld(() => getItemPrice(itemHrid, { enhancementLevel, context: 'networth' }));
}

/**
 * Enhancement level of the upgrade stack a completed production action drew from.
 *
 * The action names its upgrade stack in `primaryItemHash`
 * (`char1::/item_locations/inventory::/items/rainbow_sword::5`, last segment the level); a
 * hash naming some other item, or none, means the +0 stack — the same shape and reasoning as
 * `action-time-display.js`'s `getProductionUpgradeLevel`.
 *
 * @param {string} upgradeItemHrid - The recipe's upgrade item
 * @param {Object} action - `endCharacterAction`
 * @returns {number} Enhancement level, 0 when no matching stack is named
 */
function upgradeLevelFromAction(upgradeItemHrid, action) {
    if (!upgradeItemHrid || !action?.primaryItemHash) return 0;
    const { itemHrid, level } = parseItemHash(action.primaryItemHash);
    return itemHrid === upgradeItemHrid && Number.isFinite(level) && level > 0 ? level : 0;
}

/**
 * What one output unit of a completed action is worth, at the enhancement level it came out at.
 *
 * An upgrade recipe carries its upgrade item's level over: all of it for a refinement, 70% for the rest, the
 * decimal being the chance of one more (see `upgrade-enhancement.js`). The message lists the stacks that changed,
 * so it says which of the two it was; a batch that made both is taken at their chances.
 *
 * @param {string} itemHrid - The output item
 * @param {number} upgradeLevel - Enhancement level of the upgrade item consumed, 0 without one
 * @param {Object} details - The action's details
 * @param {Array<Object>} [changedItems] - The message's `endCharacterItems`
 * @returns {number|null} Coins per unit, or null when a level it came out at has no price
 */
function outputUnitPrice(itemHrid, upgradeLevel, details, changedItems) {
    let levels = upgradeOutputLevels(upgradeLevel, { retainAll: Boolean(details.retainAllEnhancement) });
    if (levels.length > 1 && Array.isArray(changedItems)) {
        const seen = levels.filter(({ level }) =>
            changedItems.some((row) => row?.itemHrid === itemHrid && (row.enhancementLevel || 0) === level)
        );
        if (seen.length === 1) levels = [{ level: seen[0].level, weight: 1 }];
    }
    let value = 0;
    for (const { level, weight } of levels) {
        const unit = unitPrice(itemHrid, level);
        if (!Number.isFinite(unit)) return null;
        value += unit * weight;
    }
    return value;
}

/**
 * The gear and drinks the character has on right now, for an action type.
 *
 * Not `resolveActionContext`: that prefers a saved loadout for the skill —
 * including a non-default one the action never selected — because it answers
 * "what would this action wear", which is right for a forecast and wrong for a
 * record. When a queued action does carry a loadout, the game puts it on as the
 * action starts and says so (`items_updated`,
 * `action_type_consumable_slots_updated`), so what is worn at completion is
 * already the loadout's, and anything else was never worn at all.
 *
 * A drink counts while it can still buff the action: in stock, or out of stock
 * with its last cup's buff still running — the same rule the forecasts apply.
 *
 * @param {string} actionType - e.g. `/action_types/cooking`
 * @returns {{equipment: Map, drinks: Array}}
 */
function wornContext(actionType) {
    const inventory = dataManager.getInventory?.() || [];
    const inStock = (hrid) => inventory.some((i) => i.itemHrid === hrid && (i.count || 0) > 0);
    const stillRunning = (d) => d?.isActive === true && (d?.duration || 0) > 0;
    const drinks = (dataManager.getActionDrinkSlots?.(actionType) || []).filter(
        (d) => d?.itemHrid && (inStock(d.itemHrid) || stillRunning(d))
    );
    return { equipment: dataManager.getEquipment?.() || new Map(), drinks };
}

/**
 * Artisan and Gourmet as they stand for an action type, from the drinks and gear
 * the character is actually wearing as the action completes. Invigoration (a
 * talisman chance to double the drinks' effects on cooking and brewing) is
 * weighted in as its two outcomes, as the forecasts do; both figures are expected
 * values over the batch and linear in each, so the weighted mix is exact. The
 * flat personal and talisman Gourmet buffs are not drink effects and stay outside it.
 * @param {string} actionType - e.g. `/action_types/cooking`
 * @returns {{artisan: number, gourmet: number}} Both as decimals
 */
function recipeBuffs(actionType) {
    try {
        const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap || {};
        const { equipment, drinks } = wornContext(actionType);
        const artisan = artisanBonusFor({ equipment, drinks, itemDetailMap, actionType }) || 0;
        const concentration = getDrinkConcentration(equipment, itemDetailMap);
        const drinkGourmet = mixOutcomes(
            drinkOutcomes(equipment, actionType).map(({ outcome, weight }) => ({
                weight,
                value:
                    parseGourmetBonus(
                        drinks,
                        itemDetailMap,
                        drinkEffectConcentration(equipment, actionType, concentration, outcome)
                    ) || 0,
            }))
        );
        const gourmet =
            drinkGourmet +
            (dataManager.getPersonalBuffFlatBoost?.(actionType, '/buff_types/gourmet') || 0) +
            parseEquipmentTalismanBuff(equipment, '/buff_types/gourmet');
        return { artisan: Math.min(Math.max(artisan, 0), 1), gourmet: Math.max(gourmet, 0) };
    } catch (error) {
        console.error('[ProductionIncome] Reading artisan and gourmet failed:', error);
        return { artisan: 0, gourmet: 0 };
    }
}

class ProductionIncomeRecorder {
    constructor() {
        this._store = createChunkedHistory({
            storeName: STORE_NAME,
            prefix: RECORD_PREFIX,
            legacyKey: (charId) => `prodIncome_${charId}`,
            groupOf: rowChunkId,
            compare: (a, b) => String(a?.d || '').localeCompare(String(b?.d || '')),
            // One row per day, rewritten as the day goes on: two copies of a
            // day are two versions of one row, not two rows
            identityOf: (row) => row?.d,
            mergeCopies: mergeProductionDays,
            // The recorder's own pruning, applied to a folded chunk so a sync cannot hand back a pruned day
            pruneIncoming: pruneDayRows(RETENTION_DAYS),
            // Rows are folded by the day merge wherever two copies meet, and every write goes through the folding
            // chunk write, so a pull lands under the running page
            liveSafe: true,
            label: 'ProductionIncome',
        });
        this._store.onRefreshed?.((charId, rows, removed) => this._adoptPulled(charId, rows, removed));

        /** The rows as they stand, which is the truth between debounced writes */
        this._rows = [];
        /** Months whose rows moved since the last save, so the rest are not re-serialised */
        this._touchedChunks = new Set();
        /** Whose rows those are */
        this._charId = null;
        /** The read in flight, so concurrent recordings wait on one of them */
        this._loading = null;
        /** characterActionId → the `currentCount` last seen, to derive a delta */
        this._counts = new Map();
        /** Completions waiting on the read: `{id, count, recountable}` */
        this._pending = new Set();
        /**
         * Bumped whenever the character changes. Anything read under an old
         * generation belongs to the character who left, and adopting it would
         * file their days under the arriving character's key.
         */
        this._generation = 0;
        this._handlers = null;
        this.isActive = false;
    }

    /**
     * Take in the days a sync pull brought for this character, which the store has already adopted. Folded
     * into the rows as they stand now, so a fall recorded since the pull started is kept.
     * @param {string} charId - Whose rows
     * @param {Array<Object>} rows - Days the store did not hold, or held an older copy of
     * @param {Array<Object>} [removed] - Days a deletion the pull brought took out
     */
    _adoptPulled(charId, rows, removed = []) {
        // A load in flight reads the pulled rows itself
        if (charId !== this._charId || this._loading) return;
        const next = foldPulledDays(this._rows, rows, removed, mergeProductionDays);
        if (next) this._rows = next;
    }

    /** @returns {string|null} Whose record, or null before login */
    _currentCharId() {
        return dataManager.getCurrentCharacterId?.() || null;
    }

    /**
     * Start recording.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.isActive) return;

        this._handlers = {
            actionCompleted: (data) => this._onActionCompleted(data),
            actionsUpdated: (data) => this._seedCounts(data?.endCharacterActions),
            characterInitialized: (data) => this._onCharacterInitialized(data),
            characterSwitching: () => {
                // Not theirs to record any more, even if this character comes back before the read lands
                for (const pending of this._pending) pending.recountable = true;
                this._forget();
            },
        };

        dataManager.on('action_completed', this._handlers.actionCompleted);
        dataManager.on('actions_updated', this._handlers.actionsUpdated);
        dataManager.on('character_initialized', this._handlers.characterInitialized);
        dataManager.on('character_switching', this._handlers.characterSwitching);

        this.isActive = true;
        // Started mid-session: the queue already carries each action's counter
        this._seedCounts(dataManager.getCurrentActions?.());
        await this.load();
        if (!this.isActive) return;
        // This starts after the page has drawn, long after the one `character_initialized` that carried this
        // login's offline summary has fired. The data manager keeps that payload, so it is read from there
        this._recordOffline(dataManager.characterData);
    }

    /** Stop recording and drop the listeners. */
    cleanup() {
        if (!this._handlers) return;
        dataManager.off('action_completed', this._handlers.actionCompleted);
        dataManager.off('actions_updated', this._handlers.actionsUpdated);
        dataManager.off('character_initialized', this._handlers.characterInitialized);
        dataManager.off('character_switching', this._handlers.characterSwitching);
        this._handlers = null;
        this.isActive = false;
    }

    /** Forget the departing character's rows, so they are never written under the arriving one's key. */
    _forget() {
        this._forgetHistory();
        this._counts.clear();
    }

    /** Retire only saved-history ownership, preserving a newly seeded live baseline. */
    _forgetHistory() {
        this._generation += 1;
        this._rows = [];
        this._touchedChunks.clear();
        this._charId = null;
        this._loading = null;
        this._store.forget();
    }

    /**
     * Every recorded day, oldest first.
     *
     * A save hands the chunked store the whole list as the truth, and anything
     * the list does not mention has its record deleted — so a recording that
     * ran before the read landed would erase every month it had not seen. Every
     * write below therefore goes through this first, and concurrent callers
     * share the one read rather than racing two.
     *
     * @returns {Promise<Array<ProductionDay>>} The rows
     */
    async load() {
        const charId = this._currentCharId();
        if (!charId) return [];
        // Read-only consumers can run while the switch listener is inactive.
        if (this._charId !== null && this._charId !== charId) this._forgetHistory();
        if (this._charId === charId && !this._loading) return [...this._rows];

        const generation = this._generation;

        if (!this._loading) {
            this._charId = charId;
            this._loading = (async () => {
                const rows = await this._store.load(charId);
                // The character switched while the read was in flight: these
                // are the departing character's days, and `_forget()` has
                // already cleared the fields this would otherwise refill
                if (this._generation !== generation) return;
                if (this._currentCharId() !== charId) {
                    // This read still owns the cache, but its character left.
                    // A later return must reload rather than treat [] as loaded.
                    this._forgetHistory();
                    return;
                }
                this._rows = rows;
            })();
        }

        try {
            await this._loading;
        } finally {
            if (this._generation === generation) this._loading = null;
        }
        return this._generation === generation && this._currentCharId() === charId ? [...this._rows] : [];
    }

    /**
     * The row for a day, created if the day is new.
     * @param {string} day - Local day id
     * @returns {ProductionDay} The live row
     */
    _rowFor(day) {
        let row = this._rows.find((entry) => entry.d === day);
        if (!row) {
            row = { d: day, outputValue: 0, inputValue: 0, actions: 0, offlineProfit: 0 };
            this._rows.push(row);
        }
        // Every mutation of a row goes through here, so this is the complete list of
        // months the next save has to re-serialise
        this._touchedChunks.add(rowChunkId(row));
        return row;
    }

    /**
     * Drop rows past retention and queue the write.
     *
     * Not awaited: the write is debounced, so its promise resolves when the
     * timer fires rather than when the data lands, and the entrypoint's
     * `flushAll()` on unload is what makes the last one stick.
     */
    _save() {
        if (!this._charId) return;

        const floor = localDayId(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
        const kept = this._rows.filter((row) => row.d >= floor);
        if (kept.length !== this._rows.length) this._rows = kept;

        // Retention can take days out of an older month without touching a row; the
        // store's per-chunk entry count is what notices that behind the hint.
        const changedChunks = this._touchedChunks;
        this._touchedChunks = new Set();
        this._store.save(this._charId, this._rows, { changedChunks });
    }

    /**
     * Record the outputs and inputs of a completed production action.
     * @param {Object} data - The `action_completed` payload
     * @returns {Promise<void>}
     */
    async _onActionCompleted(data) {
        try {
            if (!config.getSetting('networth_goldSources')) return;
            if (storage.isQuotaExceeded?.()) return;

            const action = data?.endCharacterAction;
            const actionHrid = action?.actionHrid;
            if (!actionHrid) return;

            const details = dataManager.getActionDetails(actionHrid);
            if (!details || !PRODUCTION_TYPES.includes(details.type)) return;

            const completed = this._completedSince(action);
            if (completed <= 0) return;

            // A missing price on either half is not a zero. An unpriced *input*
            // used to be skipped while its outputs were still counted, which
            // reports a recipe's whole gross as income — the exact overstatement
            // this recorder exists to avoid. So an action either has both halves
            // priced or it is not valued at all, and the day counts how many it
            // had to leave out so the panel can say the figure is short
            // Gourmet adds output and Artisan removes input, both as expected values
            // over the batch; the upgrade item is one per action and never reduced
            const { artisan, gourmet } = recipeBuffs(details.type);

            const upgradeLevel = upgradeLevelFromAction(details.upgradeItemHrid, action);

            let outputValue = 0;
            let unpriced = false;
            for (const output of details.outputItems || []) {
                const unit = outputUnitPrice(output.itemHrid, upgradeLevel, details, data.endCharacterItems);
                if (Number.isFinite(unit)) outputValue += unit * (output.count || 0) * (1 + gourmet) * completed;
                else if ((output.count || 0) > 0) unpriced = true;
            }

            let inputValue = 0;
            for (const inputItem of details.inputItems || []) {
                const unit = unitPrice(inputItem.itemHrid);
                if (Number.isFinite(unit)) inputValue += unit * (inputItem.count || 0) * (1 - artisan) * completed;
                else if ((inputItem.count || 0) > 0) unpriced = true;
            }
            if (details.upgradeItemHrid) {
                const unit = unitPrice(details.upgradeItemHrid, upgradeLevel);
                if (Number.isFinite(unit)) inputValue += unit * completed;
                else unpriced = true;
            }

            if (!unpriced && outputValue === 0 && inputValue === 0) return;
            if (!this._currentCharId()) return;

            if (!(await this._loadForCompletion(action))) return;

            const row = this._rowFor(localDayId(Date.now()));
            if (unpriced) {
                row.unpricedActions = (row.unpricedActions || 0) + completed;
            } else {
                row.outputValue += outputValue;
                row.inputValue += inputValue;
                row.actions += completed;
            }
            this._save();
        } catch (error) {
            console.error('[ProductionIncome] Recording a completed action failed:', error);
        }
    }

    /**
     * Read the saved days for a completed action, again if a login of the same character drops the read.
     *
     * Recorded after such a login only when nothing else can count it: its offline summary is empty, and its
     * counter for the action is not behind this one (the next message's delta would count it again).
     *
     * @param {Object} action - `endCharacterAction`
     * @returns {Promise<boolean>} Whether the rows are in hand and the completion is still to be recorded
     */
    async _loadForCompletion(action) {
        const charId = this._currentCharId();
        const pending = { id: action.id, count: Number(action.currentCount) || 0, recountable: false };
        this._pending.add(pending);
        try {
            for (let read = 0; read < MAX_RECORD_READS; read++) {
                const generation = this._generation;
                await this.load();
                if (this._currentCharId() !== charId) return false;
                if (this._generation === generation) return true;
                if (pending.recountable) return false;
            }
            return false;
        } finally {
            this._pending.delete(pending);
        }
    }

    /**
     * Baseline each queued action's counter before its first `action_completed`.
     *
     * Only sound from the queue between messages (login, `actions_updated`): by
     * the time an `action_completed` is handled, the cached queue already holds
     * that message's counter. An id already baselined keeps its own figure.
     *
     * @param {Array<Object>|null|undefined} actions - Character actions
     */
    _seedCounts(actions) {
        if (!Array.isArray(actions)) return;
        for (const action of actions) {
            const id = action?.id;
            if (id === undefined || id === null || action.isDone || this._counts.has(id)) continue;
            this._counts.set(id, Number(action.currentCount) || 0);
        }
    }

    /**
     * How many actions completed since the last message for this action.
     *
     * `currentCount` is a running counter the server sends, and efficiency procs
     * make it jump by more than one — so the delta is the honest count and a
     * bare `+1` per message would undercount a fast crafting run badly. The
     * baseline comes from the queue (`_seedCounts`), so a run's first batched
     * message is measured too; an id with no baseline counts as one. A
     * counter that went backwards is a new action wearing an old id; that
     * message counts as one and re-baselines.
     *
     * @param {Object} action - `endCharacterAction`
     * @returns {number} Actions completed
     */
    _completedSince(action) {
        const id = action?.id;
        const current = Number(action?.currentCount) || 0;
        if (id === undefined || id === null) return 1;

        const previous = this._counts.get(id);
        // Delete before setting so the entry moves to the end of the insertion
        // order: without it the eviction below drops the *first-seen* id, which
        // on a long-running action is the one still ticking, and re-baselining
        // it costs the next delta
        this._counts.delete(id);
        this._counts.set(id, current);

        // The map would otherwise grow with every action the character ever
        // queues over a long session
        if (this._counts.size > 200) {
            const oldest = this._counts.keys().next().value;
            this._counts.delete(oldest);
        }

        if (previous === undefined || current <= previous) return 1;
        return current - previous;
    }

    /**
     * Record a Welcome Back session's net income.
     * @param {Object} data - The `character_initialized` payload
     */
    _onCharacterInitialized(data) {
        try {
            for (const pending of this._pending) {
                const entry = data?.characterActions?.find((action) => action.id === pending.id);
                const behind = entry && (Number(entry.currentCount) || 0) < pending.count;
                if (behind || data?.offlineItems?.length > 0) pending.recountable = true;
            }
            this._forget();
            // The login snapshot already includes every completion made while no
            // page was connected; only what completes from here on is recorded
            this._seedCounts(data?.characterActions ?? dataManager.getCurrentActions?.());
            this._recordOffline(data);
        } catch (error) {
            console.error('[ProductionIncome] Reading the offline summary failed:', error);
        }
    }

    /**
     * Record the offline session a login payload carries, once however often the payload is read.
     * @param {Object|null} data - The `init_character_data` payload
     */
    _recordOffline(data) {
        try {
            if (!config.getSetting('networth_goldSources')) return;

            const offlineItems = data?.offlineItems || [];
            if (offlineItems.length === 0) return;
            // A payload kept from before a switch is not the arriving character's session
            const owner = data.character?.id;
            if (owner !== undefined && owner !== null && String(owner) !== String(this._currentCharId())) return;

            const when = Date.parse(data.currentTimestamp);
            const day = localDayId(Number.isFinite(when) ? when : Date.now());

            // The rows have to be read before one of them is added to, or the
            // save would take this single row for the whole history.
            // Gated on the character, not on the generation the read started
            // in: a switch landing inside it must not file the departing
            // character's session under the arriving one's key, but a second
            // login of the same character (a dropped connection) moves the
            // generation too, and the server never sends this session again.
            const charId = this._currentCharId();
            const record = async () => {
                // A session is valued once and kept, so not before the chests it may hold have their values
                await expectedValueCalculator()?.initialize?.();
                if (this._currentCharId() !== charId) return;
                // Kept in net worth's history for good, so read as the online rows are
                const economics = withAbsurdAsksHeld(() =>
                    calculateOfflineEconomics({
                        offlineItems,
                        currentTimestamp: data.currentTimestamp,
                        lastOfflineTime: data.character?.lastOfflineTime,
                    })
                );
                if (!Number.isFinite(economics?.profit) || economics.profit === 0) return;
                // Until a read lands that nothing has dropped since: the rows in hand are then the saved ones
                let generation;
                do {
                    generation = this._generation;
                    await this.load();
                    if (this._currentCharId() !== charId) return;
                } while (this._generation !== generation || this._charId !== charId);
                const row = this._rowFor(day);
                const id = `${data.character?.lastOfflineTime ?? ''}|${data.currentTimestamp ?? ''}`;
                if (!sessionsOf(row)) {
                    // Rows from before sessions were kept apart: what is there is the base
                    row.offlineBase = num(row.offlineProfit);
                    row.offlineSessions = {};
                } else {
                    // An older build may have added to the total alone; that residual is base too
                    row.offlineBase = num(row.offlineProfit) - sumOf(row.offlineSessions);
                }
                if (id in row.offlineSessions) return;
                row.offlineSessions[id] = economics.profit;
                // Flagged beside the figure, never in it: an unpriced item counted as 0, so the profit is a
                // best reading and the panel says so
                if (economics.isPartial) row.offlinePartial = { ...partialSessionsOf(row), [id]: true };
                // Kept with the figure: whether an enhanced item's level change is in it is not told by later prices
                if (Object.keys(economics.countedLevels || {}).length > 0) {
                    row.offlineLevels = { ...offlineLevelsOf(row), [id]: economics.countedLevels };
                }
                row.offlineProfit = num(row.offlineBase) + sumOf(row.offlineSessions);
                this._save();
            };
            record().catch((error) => console.error('[ProductionIncome] Recording offline income failed:', error));
        } catch (error) {
            console.error('[ProductionIncome] Reading the offline summary failed:', error);
        }
    }
}

const productionIncomeRecorder = new ProductionIncomeRecorder();
export default productionIncomeRecorder;
