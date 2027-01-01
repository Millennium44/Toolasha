/**
 * "Get it by transmuting": the Item Dictionary section (an ability book's calculator, or the want box of any other
 * item another item transmutes into) and the Best Items Lookup tab. One evaluation serves both; the box draws two summary
 * lines over the same table, folded.
 *
 * Any item whose transmute drop table lists the viewed item is a source (a book is worded as a book; any other
 * item by its name).
 *
 * The module is inline in two bundles (combat: the dictionary; actions: the Lookup tab), so each has its own
 * live-section set, price subscription and fold memory. That is safe because each mode is only created in one of
 * them, and each mode keeps its fold under its own key. Every source is costed (its price,
 * source items per book with returned copies re-transmuted, net cost per book after reselling its other drops)
 * and listed in a table; the cheapest priced one is the default and a click or the picker overrides it. The
 * chosen one gets its totals, a likely range, the editable prices and a verdict against buying the book. The arithmetic is `utils/book-transmute.js`; this file reads the
 * game, prices the inputs and draws.
 *
 * Each other drop is Sold, Kept or Retransmuted, with the Alchemy Lookup's labels and its All rows control
 * (Best, Sell, Retransmute, Keep); the choices live in the open panel only and are never saved. Retransmuted
 * drops are fed back as sources (`chainPlan`). Offered where `canRetransmuteItem` says the item can be
 * transmuted and it is itself a source of the book. Unlike the Lookup, no time is charged at a gold rate: the
 * comparison is coins against coins.
 *
 * Reused rather than reimplemented:
 *  - the success rate and the per-attempt catalyst and tea cost come from the alchemy calculator's
 *    `calculateTransmuteAttemptTerms` (alchemy level, the live drinks, the catalyst; the same terms the
 *    retransmute figure uses), or `calculateTransmuteMetrics` when that has no price to work with
 *  - the coin fee is `getAlchemyCoinCost`
 *  - prices follow the profit pricing mode: buys on its buy side (custom prices and the Tester shop floor
 *    included, `resolveItemPrice`), resales on its sell side after market tax
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import alchemyLookup from '../market/alchemy-lookup.js';
import selfUseWanted from '../market/self-use-wanted.js';
import { alchemyProfitCalculator } from '../../utils/bundle-bridge.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { getItemPriceInfo, onProfitPriceInputsChange } from '../../utils/market-data.js';
import { resolveItemPrice, calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import {
    transmuteSourcesOf,
    chainPlan,
    sourceItemRange,
    transmuteVerdict,
    transmuteOrderVerdict,
    tooRareForRange,
} from '../../utils/book-transmute.js';
import { RETRANSMUTE_SETTING, canRetransmuteItem, retransmuteGoldRate } from '../../utils/retransmute-value.js';
import { parseShorthandAmount } from '../../utils/number-parser.js';
import { effectiveInventory } from '../../utils/inventory-reservations.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';

/** The setting `retransmuteGoldRate` reads (the Lookup's own gold rate); a change redraws an open section */
const GOLD_RATE_SETTING = 'actionPanel_craftingPlanGoldPerHour';
import { formatKMB, numberFormatter, timeReadable } from '../../utils/formatters.js';

/** The catalyst choices offered; null reads the catalyst set in the alchemy panel */
const CATALYST_CHOICES = [
    { value: 'best', label: 'Best catalyst', choice: 'best' },
    { value: '', label: 'As set in alchemy panel', choice: null },
    { value: 'typeSpecific', label: 'Type-specific catalyst', choice: 'typeSpecific' },
    { value: 'prime', label: 'Prime catalyst', choice: 'prime' },
];

/** What Best tries, in tie-break order (the first of equal cost wins), and how each is named */
const ACCENT = '#4ade80';
const ACCENT_BG = 'rgba(74, 222, 128, 0.22)';
const BEST_CANDIDATES = ['none', 'typeSpecific', 'prime'];
/** `prepare` hands the page back after this long reading prices and attempt terms */
const PREPARE_SLICE_MS = 8;
const CATALYST_NAMES = { none: 'No catalyst', typeSpecific: 'Type-specific catalyst', prime: 'Prime catalyst' };

/**
 * Where the section is drawn. Each remembers its own fold (this device only: `toolasha_local_`): the dictionary's
 * whole section starts open, the Lookup tab's full table starts folded under its summary lines.
 */
const FOLDS = {
    dictionary: { key: 'toolasha_local_transmuteSectionOpen', fallback: true },
    box: { key: 'toolasha_local_transmuteBoxTableOpen', fallback: false },
};
/** The saved open state per place once read this session; absent until then */
const openPrefs = new Map();

/**
 * Game messages that change the attempt terms (level, drinks, buffs, talismans, the character): every open section
 * reads its figures again a moment after one, never in the redraw a keystroke makes. Gear arrives in items_updated,
 * which also fires on every loot, so a gear change waits for the next price move or a reopen
 */
const SETUP_EVENTS = [
    'skills_updated',
    'consumables_updated',
    'buffs_updated',
    'personal_buffs_updated',
    'talismans_updated',
    'character_switched',
];
/** The pause after a setup message before the sections read again (a burst of them is one read) */
const SETUP_REFRESH_MS = 1000;
let setupTimer = null;
/**
 * @returns {void}
 */
function scheduleSetupRefresh() {
    if (setupTimer) clearTimeout(setupTimer);
    setupTimer = setTimeout(() => {
        setupTimer = null;
        refreshLiveSections();
    }, SETUP_REFRESH_MS);
}
/** Ranges one section remembers (amounts and drop choices it has shown) */
const RANGE_CACHE_SIZE = 16;
/** The simulator, through a seam a test can count calls on */
export const rangeSimulator = { run: sourceItemRange };
/**
 * @param {Object} input - As for `sourceItemRange`
 * @returns {{low: number, high: number, median: number}|null}
 */
function simulateRange(input) {
    return rangeSimulator.run(input);
}

/**
 * Whole inputs over the mean an order uses: buying whole inputs runs that many more of everything.
 * @param {Object} plan
 * @param {number} wanted
 * @param {number} [bulk=1]
 * @returns {number}
 */
function orderScale(plan, wanted, bulk = 1) {
    const mean = plan.sourceItemsPerBook * wanted;
    const count = needCount(plan, wanted, bulk);
    return mean > 0 && count > 0 ? count / mean : 1;
}

/**
 * The player's own rules, which the dictionary and the Lookup tab both cost transmute routes by (the Lookup
 * passes its own presses and All rows choice on top): each other drop starts where the keep list starts it
 * (`alchemyLookup.startModeOf`), the Retransmute setting, Keep counted at the buy price, the Iron Cow wording,
 * and the copies held.
 */
export const PLAYER_RULES = Object.freeze({
    startMode: (hrid) => alchemyLookup.startModeOf?.(hrid) ?? null,
    retransmuteAllowed: () => config.getSetting(RETRANSMUTE_SETTING) !== false,
    keptAtBuyPrice: true,
    valued: () => cannotBuy(),
    heldOf: (hrid) => effectiveInventory(hrid, 0),
});

/** Source rows the table shows before "Show all": the cheapest, plus the one shown */
export const TABLE_ROWS = 8;

/**
 * Save the open state of one place. Each key is written out, so the sync key scan can see it (both are
 * device-local: `toolasha_local_`).
 * @param {'dictionary'|'box'} mode
 * @param {boolean} open
 * @returns {Promise<void>}
 */
function saveOpenPref(mode, open) {
    if (mode === 'box') return storage.set('toolasha_local_transmuteBoxTableOpen', open, 'settings');
    return storage.set('toolasha_local_transmuteSectionOpen', open, 'settings');
}

/**
 * Read the saved open state of one place.
 * @param {'dictionary'|'box'} [mode='dictionary']
 * @returns {Promise<boolean>}
 */
/**
 * Load the keep list and its choices for the current character, as the Lookup does before it costs anything.
 * @returns {Promise<void>}
 */
export async function loadKeepList() {
    try {
        await selfUseWanted.load?.();
        await selfUseWanted.loadChoices?.();
    } catch (error) {
        console.error('[BookTransmute] Loading the keep list failed:', error);
    }
}

export async function loadOpenPref(mode = 'dictionary') {
    const fold = FOLDS[mode] || FOLDS.dictionary;
    if (openPrefs.has(mode)) return openPrefs.get(mode);
    let saved = fold.fallback;
    try {
        const stored = await storage.get(fold.key, 'settings', fold.fallback);
        saved = fold.fallback ? stored !== false : stored === true;
    } catch (error) {
        console.error('[BookTransmute] Could not read the section state:', error);
    }
    if (!openPrefs.has(mode)) openPrefs.set(mode, saved);
    return openPrefs.get(mode);
}

/**
 * Items to buy for a number of targets: the mean, rounded up, and up again to whole actions when an action uses
 * several items (ten essences an action), since a part action cannot run.
 * @param {Object} plan - From `chainPlan`
 * @param {number} wanted - Whole targets
 * @param {number} [bulk=1] - Items an action uses
 * @returns {number}
 */
export function needCount(plan, wanted, bulk = 1) {
    const total = Math.ceil(plan.sourceItemsPerBook * wanted - 1e-9);
    const per = Math.max(1, Math.floor(Number(bulk) || 1));
    return Math.ceil(total / per) * per;
}

/** Sections on screen, redrawn when prices move; one subscription serves them all (it cannot be undone) */
const liveSections = new Set();
let subscribed = false;

/**
 * Redraw every live section, dropping the ones whose modal has gone.
 * @returns {void}
 */
function refreshLiveSections() {
    for (const section of [...liveSections]) {
        if (!section.element.isConnected) {
            section.dispose();
            continue;
        }
        section.refreshDefaults();
    }
}

/**
 * Forget every section (the feature was turned off).
 * @returns {void}
 */
export function disposeTransmuteSections(mode = null) {
    for (const section of [...liveSections]) if (!mode || section.mode === mode) section.dispose();
    if (mode) openPrefs.delete(mode);
    else openPrefs.clear();
}

/**
 * @param {string} text
 * @returns {string}
 */
function esc(text) {
    return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

/**
 * The buy price of an item under the profit pricing mode: a quote, a custom price or the shop's, never a
 * craft-cost estimate. An official-value stand-in for a book with no quote is a price, but is marked estimated.
 * @param {string} hrid
 * @returns {{price: number|null, estimated: boolean}}
 */
function buyDefault(hrid) {
    const result = resolveItemPrice(hrid, { context: 'profit', side: 'buy' });
    if (result.production || result.price === null || result.price === undefined) {
        return { price: null, estimated: false };
    }
    return { price: result.price, estimated: Boolean(result.estimated) };
}

/**
 * The sell price of an item under the profit pricing mode, before tax.
 * @param {string} hrid
 * @returns {{price: number|null, estimated: boolean}}
 */
function sellDefault(hrid) {
    const info = getItemPriceInfo(hrid, { context: 'profit', side: 'sell' });
    if (info.price === null || info.price === undefined) return { price: null, estimated: false };
    return { price: info.price, estimated: Boolean(info.estimated) };
}

/**
 * What one attempt on a source item needs, for this character.
 * @param {Object} source - From `transmuteSourcesOf`
 * @param {string|null} catalystChoice - null reads the alchemy panel's catalyst
 * @returns {{successRate: number, hoursPerAttempt: number|null, perAttemptCost: number, coinPerAttempt: number, extraPerAttempt: number,
 *   extrasKnown: boolean, fromBase: boolean}}
 */
function attemptTerms(source, catalystChoice) {
    const calculator = alchemyProfitCalculator();
    const details = dataManager.getItemDetails(source.hrid);
    const bulk = source.bulkMultiplier || 1;
    let terms = null;
    try {
        terms =
            calculator?.calculateTransmuteAttemptTerms?.(source.hrid, { useLiveSetup: true, catalystChoice }) ?? null;
    } catch (error) {
        console.error('[BookTransmute] Could not read the attempt terms:', error);
    }
    if (terms && terms.successRate > 0) {
        const coinPerAttempt = (terms.coinCost || 0) / (terms.bulkMultiplier || bulk);
        // Catalyst and tea are charged per action; an action uses `bulk` items
        const extraPerAttempt =
            ((terms.catalystCostPerAttempt || 0) + (terms.teaCostPerAttempt || 0)) / (terms.bulkMultiplier || bulk);
        // The Lookup's own time per attempt: one action's share of an hour, over the items an action uses
        // (`retransmuteBookValue`, retransmute-value.js: goldRate / actionsPerHour / bulkMultiplier)
        const hoursPerAttempt =
            terms.actionsPerHour > 0 ? 1 / terms.actionsPerHour / (terms.bulkMultiplier || bulk) : null;
        return {
            successRate: terms.successRate,
            hoursPerAttempt,
            coinPerAttempt,
            extraPerAttempt,
            perAttemptCost: coinPerAttempt + extraPerAttempt,
            catalystHrid: terms.catalystHrid,
            // A drink with no price leaves the tea spend partial: unknown, not zero
            extrasKnown: terms.spendIncomplete !== true,
            fromBase: false,
        };
    }

    // No price for the source, so the calculator has no terms: the rate still has none of that to wait for
    let successRate = null;
    let actionsPerHour = null;
    try {
        const metrics = calculator?.calculateTransmuteMetrics?.(source.hrid, true, null, catalystChoice);
        successRate = metrics?.successRate;
        actionsPerHour = metrics?.actionsPerHour;
    } catch (error) {
        console.error('[BookTransmute] Could not read the success rate:', error);
    }
    // A measured rate of 0 means the input cannot succeed; only a calculator with no figure at all falls back to the
    // table's base rate. (The under-level penalty alone never gets there: it keeps at least a tenth of the base rate.)
    const measuredZero = terms?.successRate === 0 || successRate === 0;
    if (measuredZero) successRate = 0;
    const fromBase = !measuredZero && !(successRate > 0);
    const coinPerAttempt = getAlchemyCoinCost(details, 'transmute') / bulk;
    return {
        successRate: fromBase ? source.baseSuccessRate : successRate,
        hoursPerAttempt: actionsPerHour > 0 ? 1 / actionsPerHour / bulk : null,
        coinPerAttempt,
        extraPerAttempt: 0,
        perAttemptCost: coinPerAttempt,
        extrasKnown: false,
        fromBase,
    };
}

/**
 * What the time of a chain's attempts is worth: hours per book at the Lookup's gold rate (the setting's value,
 * `retransmuteGoldRate`, as `retransmuteBookValue` charges it: rate / actions per hour / items per action).
 * @param {Object} plan - From `chainPlan`
 * @param {number} goldRate - Gold per hour, 0 when unset
 * @param {Map<string, Object>} members - Each carries `hoursPerAttempt`
 * @returns {{state: 'none'|'unknown'|'ok', cost: number|null}} `none`: no gold rate; `unknown`: some attempt has
 *   no action speed. Neither counts time, and neither is free time
 */
function timeState(plan, goldRate, members) {
    if (!(goldRate > 0)) return { state: 'none', cost: null };
    if (!plan.transmuted.every((hrid) => members.get(hrid)?.hoursPerAttempt > 0)) {
        return { state: 'unknown', cost: null };
    }
    return { state: 'ok', cost: plan.hoursPerBook * goldRate };
}

/** The Lookup's labels, in its words; the explanations are this panel's own */
const MODE_LABELS = { keep: 'K', sell: 'S', retransmute: 'R' };
const MODE_TITLES = { keep: 'Keep', sell: 'Sell', retransmute: 'Retransmute' };
const ALL_ROWS = [
    ['best', 'Best', 'Best: each output is whichever pays more, Sell or Retransmute. This panel only.'],
    ['sell', 'Sell', 'Sell: every output is worth its sale after tax. This panel only.'],
    ['retransmute', 'Retransmute', 'Retransmute: every output that offers it is transmuted again. This panel only.'],
    ['keep', 'Keep', 'Keep: every output is kept, counted as worth nothing. This panel only.'],
];

/**
 * Build the section for an item (an ability book, or anything else another item transmutes into), or nothing when
 * no item transmutes into it.
 *
 * @param {Object} input
 * @param {string} input.targetHrid - The item wanted
 * @param {'dictionary'|'box'} [input.mode='dictionary'] - `dictionary`: the Item Dictionary section, all of it
 *   under one fold. `box`: the Lookup tab's transmute route, two summary lines (what to transmute, how much to buy) always drawn,
 *   with the table and the verdict under a "Full table" fold
 * @param {() => (number|null)} [input.goldRate] - The caller's own gold rate for the time (null: the setting)
 * @param {() => void} [input.onChange] - Called after each draw, so a caller showing `figures()` can redraw
 * @returns {{element: HTMLElement, update: (books: number|null) => void, refreshDefaults: () => void,
 *   figures: () => (Map|null), choose: (hrid: string) => void, dispose: () => void, mode: string}|null}
 */
export function createTransmuteSection({
    targetHrid,
    mode = 'dictionary',
    goldRate = null,
    onChange = null,
    startMode = PLAYER_RULES.startMode,
    retransmuteAllowed = PLAYER_RULES.retransmuteAllowed,
    keptAtBuyPrice = PLAYER_RULES.keptAtBuyPrice,
    valued = PLAYER_RULES.valued,
    heldOf = PLAYER_RULES.heldOf,
}) {
    /**
     * What copies of a source the player holds save, for an amount: each held copy is charged at its sell price
     * after tax instead of its buy price, over the copies the amount uses on average (the Lookup's rule,
     * `computeGetIt`). Nothing without a `heldOf`, a sell price, or a spread.
     * @param {Object} e - An evaluation
     * @param {number} wanted
     * @returns {{discount: number, used: number, held: number}}
     */
    const heldSaving = (e, wanted) => {
        const none = { discount: 0, used: 0, held: 0 };
        if (typeof heldOf !== 'function' || !e.plan || !(wanted > 0)) return none;
        const held = Math.max(0, Number(heldOf(e.source.hrid)) || 0);
        if (!(held > 0) || !Number.isFinite(e.sourcePrice)) return { ...none, held };
        const bid = sellDefault(e.source.hrid).price;
        if (bid === null) return { ...none, held };
        const perCopy = e.sourcePrice - calculatePriceAfterTax(bid);
        // The order buys whole inputs ("Need about"): held copies stand in for that many
        const used = Math.min(held, needCount(e.plan, wanted, e.source.bulkMultiplier));
        return perCopy > 0 ? { discount: used * perCopy, used, held } : { ...none, held, used };
    };
    /** Market value wording (Iron Cow): no buying framing */
    const isValued = () => typeof valued === 'function' && valued() === true;
    /**
     * Where a drop with no press of its own starts, from the caller's own choices (the Lookup: the keep list, its
     * Keep / Sell / Ignore / All rows choice). Null: the section's Best search chooses.
     * @param {string} hrid
     * @returns {'keep'|'sell'|'retransmute'|'ignore'|null}
     */
    const startOf = (hrid) => {
        if (typeof startMode !== 'function') return null;
        let start = startMode(hrid);
        if (typeof start === 'string' && start.startsWith('retransmute-else:')) {
            start = retransmutable(hrid) ? 'retransmute' : start.slice('retransmute-else:'.length);
        }
        if (start === 'retransmute' && !canRetransmuteHere()) return 'sell';
        return ['keep', 'sell', 'retransmute', 'ignore'].includes(start) ? start : null;
    };
    /**
     * Whether a drop may be transmuted again: the Retransmute setting (or the caller's own rule), and a gold rate,
     * which a retransmute figure needs (the Lookup's rule, `retransmuteBookValue`)
     */
    const canRetransmuteHere = () =>
        (typeof retransmuteAllowed !== 'function' || retransmuteAllowed() !== false) && goldRateNow() > 0;
    /** The gold rate time is charged at: the caller's own (the Lookup's), else the setting */
    const goldRateNow = () => {
        const own = typeof goldRate === 'function' ? goldRate() : null;
        return Number.isFinite(own) && own >= 0 ? own : retransmuteGoldRate();
    };
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
    const sources = transmuteSourcesOf(targetHrid, itemDetailMap);
    if (sources.length === 0) return null;
    const box = mode === 'box';
    const foldMode = box ? 'box' : 'dictionary';

    const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
    const targetName = nameOf(targetHrid);
    // A book keeps its own words; any other item is named
    const isBook = Boolean(itemDetailMap?.[targetHrid]?.abilityBookDetail);
    const words = isBook
        ? {
              count: (n) => (n === 1 ? 'book' : 'books'),
              per: 'per book',
              column: 'Book',
              net: `Cost per ${targetName}`,
              others: 'Other books you also get',
              none: 'No books needed.',
              one: 'the book',
          }
        : {
              count: () => targetName,
              per: 'each',
              column: 'Item',
              net: 'Cost each',
              others: 'Other items you also get',
              none: 'None needed.',
              one: `one ${targetName}`,
          };
    const sourceHrids = new Set(sources.map((s) => s.hrid));
    /** A drop can be transmuted again here when it is itself a source of the target and the game can transmute it */
    const retransmutable = (hrid) => sourceHrids.has(hrid) && canRetransmuteItem(hrid);
    const sourceByHrid = new Map(sources.map((s) => [s.hrid, s]));
    /**
     * Every item a source's figures can depend on: its drops, and theirs through every other source it reaches.
     * A drop's Keep/Sell/Retransmute choice cannot move a source that never reaches it.
     */
    const reachOf = new Map();
    for (const source of sources) {
        const seen = new Set();
        const queue = [source.hrid];
        while (queue.length) {
            const hrid = queue.shift();
            for (const drop of sourceByHrid.get(hrid)?.table || []) {
                const next = drop?.itemHrid;
                if (!next || next === targetHrid || seen.has(next)) continue;
                seen.add(next);
                if (sourceByHrid.has(next)) queue.push(next);
            }
        }
        reachOf.set(source.hrid, [...seen].sort());
    }
    /** Drops some source makes other than itself: only their choice can change a figure */
    const crossDrops = new Set();
    for (const source of sources) {
        for (const drop of source.table) {
            if (drop?.itemHrid && drop.itemHrid !== source.hrid && drop.itemHrid !== targetHrid) {
                crossDrops.add(drop.itemHrid);
            }
        }
    }

    const state = {
        books: null,
        /** The section (or the box's full table) is unfolded; a folded dictionary section does no work */
        open: openPrefs.get(foldMode) ?? FOLDS[foldMode].fallback,
        /** The saved open state is known, so the section may draw */
        ready: openPrefs.has(foldMode),
        /** Every source row, not only the cheapest few */
        showAll: false,
        userToggled: false,
        /** The Details fold, kept through redraws */
        detailsOpen: false,
        disposed: false,
        books2: null,
        /** The source the player picked (picker or row click); null follows the cheapest until Reset */
        chosenHrid: null,
        // The caller's best source (the Lookup's top transmute route), shown while the player picked none here
        leadHrid: null,
        /** 'best' (the cheapest of no, type-specific and prime catalyst per source), null (the alchemy panel's), or a forced one */
        catalystChoice: 'best',
        /** The All rows choice every drop starts from */
        allRows: 'best',
        /** hrid -> a drop's own choice ('keep' | 'sell' | 'retransmute') */
        modes: new Map(),
        /** "role:hrid" -> typed price; absent means "use the default" */
        overrides: new Map(),
    };

    const element = document.createElement('div');
    element.className = box ? 'tillLevelTransmute bt-box' : 'tillLevelTransmute';
    element.style.cssText = box
        ? 'margin-top: 4px;'
        : 'margin-top: 12px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.2);';

    const inputStyle =
        'width: 7ch; padding: 1px 3px; box-sizing: content-box; font-size: 0.85em; background: #2a2a2a; color: white; border: 1px solid #555; border-radius: 3px;';
    const selectStyle = 'padding: 2px 4px; background: #2a2a2a; color: white; border: 1px solid #555;';
    const buttonStyle =
        'padding: 1px 6px; font-size: 0.85em; background: #2a2a2a; color: white; border: 1px solid #555; border-radius: 3px; cursor: pointer;';

    element.innerHTML = `
        ${box ? '<div class="bt-summary" style="font-size: 0.95em;"><div class="bt-best"></div><div class="bt-need-summary"></div><div class="bt-box-verdict" style="font-size: 0.95em;"></div></div>' : ''}
        <div class="bt-head" style="display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; margin-bottom: 6px;${box ? ' margin-top: 4px;' : ''}">
            <button type="button" class="bt-toggle" style="background: none; border: none; color: inherit; font: inherit; font-weight: ${box ? 'normal' : 'bold'}; padding: 0; cursor: pointer;"></button>
            <div class="bt-pickers" style="display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px;"></div>
        </div>
        <div class="bt-body">
            <div class="bt-verdict" style="font-size: 0.95em;"></div>
            <div class="bt-table" style="margin-top: 8px; font-size: 0.9em; overflow-x: auto;"></div>
            <div class="bt-allbar" style="display: flex; gap: 4px; align-items: center; margin-top: 6px; flex-wrap: wrap;"></div>
            <details class="bt-details" style="margin-top: 8px; font-size: 0.95em;">
                <summary style="cursor: pointer; color: #999;">Details</summary>
                <div class="bt-plan"></div>
            </details>
        </div>
    `;
    const toggle = element.querySelector('.bt-toggle');
    const pickers = element.querySelector('.bt-pickers');
    const bodyBox = element.querySelector('.bt-body');
    const tableBox = element.querySelector('.bt-table');
    const allBar = element.querySelector('.bt-allbar');
    const planBox = element.querySelector('.bt-plan');
    const verdictBox = element.querySelector('.bt-verdict');
    const detailsBox = element.querySelector('.bt-details');
    detailsBox.addEventListener('toggle', () => {
        if (state.detailsOpen === detailsBox.open) return;
        state.detailsOpen = detailsBox.open;
        // The box simulates the range only while Details is open: draw it now
        if (box && state.detailsOpen) draw();
    });

    /**
     * Show or hide everything under the heading, to match `state.open`.
     * @returns {void}
     */
    function applyOpen() {
        toggle.textContent = `${state.open ? '\u25BE' : '\u25B8'} ${box ? 'Full table' : 'Get it by transmuting'}`;
        toggle.setAttribute('aria-expanded', String(state.open));
        bodyBox.style.display = state.open ? '' : 'none';
        pickers.style.display = state.open ? 'flex' : 'none';
    }
    toggle.addEventListener('click', () => {
        state.userToggled = true;
        state.open = !state.open;
        openPrefs.set(foldMode, state.open);
        applyOpen();
        try {
            Promise.resolve(saveOpenPref(foldMode, state.open)).catch((error) => {
                console.error('[BookTransmute] Could not save the section state:', error);
            });
        } catch (error) {
            console.error('[BookTransmute] Could not save the section state:', error);
        }
        // Unfolding changes no input: the figures already worked out are reused
        if (state.open) refreshDefaults(false);
    });

    // ---- pickers ----
    let sourceSelect = null;
    if (sources.length > 1) {
        sourceSelect = document.createElement('select');
        sourceSelect.className = 'bt-source';
        sourceSelect.style.cssText = selectStyle;
        for (const source of sources) {
            const option = document.createElement('option');
            option.value = source.hrid;
            option.textContent = source.name;
            sourceSelect.appendChild(option);
        }
        sourceSelect.addEventListener('change', () => {
            state.chosenHrid = sourceSelect.value;
            render();
        });
        const label = document.createElement('label');
        label.textContent = 'Transmute ';
        label.appendChild(sourceSelect);
        pickers.appendChild(label);
    }
    const catalystSelect = document.createElement('select');
    catalystSelect.className = 'bt-catalyst';
    catalystSelect.style.cssText = selectStyle;
    for (const entry of CATALYST_CHOICES) {
        const option = document.createElement('option');
        option.value = entry.value;
        option.textContent = entry.label;
        catalystSelect.appendChild(option);
    }
    catalystSelect.addEventListener('change', () => {
        state.catalystChoice = CATALYST_CHOICES.find((c) => c.value === catalystSelect.value)?.choice ?? null;
        renderAfterWork();
    });
    const catalystLabel = document.createElement('label');
    catalystLabel.textContent = 'Catalyst ';
    catalystLabel.appendChild(catalystSelect);
    pickers.appendChild(catalystLabel);
    const bestNote = document.createElement('span');
    bestNote.className = 'bt-best-note';
    bestNote.style.cssText = 'color: #999; font-size: 0.9em;';
    pickers.appendChild(bestNote);

    // ---- the other drops: All rows control ----
    const sideHrids = [
        ...new Set(sources.flatMap((s) => s.table.map((d) => d?.itemHrid)).filter((h) => h && h !== targetHrid)),
    ];
    const allLabel = document.createElement('span');
    allLabel.style.color = '#999';
    allLabel.textContent = 'All rows:';
    allBar.appendChild(allLabel);
    for (const [choice, label, title] of ALL_ROWS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'bt-allrows-choice';
        button.dataset.choice = choice;
        button.textContent = label;
        button.title =
            choice === 'best' && typeof startMode === 'function'
                ? 'Start over from the Lookup choices: each output starts where the Lookup starts it. This panel only.'
                : choice === 'keep' && keptAtBuyPrice
                  ? 'Keep: every output is kept, counted at its buy price. This panel only.'
                  : title;
        button.style.cssText = buttonStyle;
        button.addEventListener('click', () => {
            // An All rows press starts every row over, as in the Lookup
            state.allRows = choice;
            state.modes.clear();
            renderAfterWork();
        });
        allBar.appendChild(button);
    }
    const reset = document.createElement('button');
    reset.className = 'bt-reset';
    reset.textContent = 'Reset';
    reset.title = 'Reset the typed prices and every row choice to the defaults. This panel only.';
    reset.style.cssText = buttonStyle + ' margin-left: auto;';
    reset.addEventListener('click', () => {
        state.overrides.clear();
        state.modes.clear();
        state.allRows = 'best';
        state.chosenHrid = null;
        refreshDefaults();
    });
    allBar.appendChild(reset);

    // ---- one table: every book with its prices (buy for a source and the target, resale for a drop), what to do
    // when it drops, and what it costs to make the target from it ----
    const rows = [
        ...sources.map((s) => ({ hrid: s.hrid, role: 'buy', label: `${s.name} (${isValued() ? 'value' : 'buy'})` })),
        { hrid: targetHrid, role: 'buy', label: `${targetName} (${isValued() ? 'value' : 'buy'})` },
        ...sideHrids.map((hrid) => ({ hrid, role: 'sell', label: `${nameOf(hrid)} (sell)` })),
    ];
    const rowOf = (hrid, role) => rows.find((r) => r.hrid === hrid && r.role === role);
    const priceKey = (row) => `${row.role}:${row.hrid}`;

    /** hrid -> the table row of a source, with the cells the figures fill (once the table is built) */
    const sourceRows = new Map();
    /** hrid -> the table row of a drop that is no source */
    const sideRows = new Map();
    let showAllButton = null;
    let tableBuilt = false;
    /**
     * Put the price in use in a row's box: the typed one, else the market's.
     * @param {Object} row
     * @returns {void}
     */
    function showPrice(row) {
        const typed = state.overrides.get(priceKey(row));
        const price = typed === undefined ? priceOf(row) : typed;
        row.input.value = price === null ? '' : String(typed === undefined ? Math.round(price * 100) / 100 : price);
    }

    /**
     * Build the price fields, drop choices and table rows the first time the table is shown: a Philosopher's Stone
     * has over a hundred inputs, and a folded section shows none of them.
     * @returns {void}
     */
    function ensureTable() {
        if (tableBuilt) return;
        tableBuilt = true;
        const segmentStyle = (mode) =>
            `${buttonStyle} padding: 1px 5px; border-radius: ${mode === 'keep' ? '3px 0 0 3px' : mode === 'retransmute' ? '0 3px 3px 0' : '0'}; ${mode === 'keep' ? '' : 'margin-left: -1px;'}`;
        for (const row of rows) {
            const input = document.createElement('input');
            input.type = 'text';
            input.inputMode = 'numeric';
            input.className = 'bt-price';
            input.dataset.hrid = row.hrid;
            input.dataset.role = row.role;
            input.title = row.label;
            input.setAttribute('aria-label', row.label);
            input.style.cssText = inputStyle;
            input.addEventListener('input', () => {
                if (input.value.trim() === '') state.overrides.delete(priceKey(row));
                else {
                    // As the other amount boxes read it ("1k", "1,000"); text that is no amount keeps the last good price
                    const typed = parseShorthandAmount(input.value);
                    if (typed === null) return;
                    state.overrides.set(priceKey(row), typed);
                }
                renderAfterWork();
            });
            // Left with text that is no amount: show the price in use
            input.addEventListener('change', () => {
                if (input.value.trim() !== '' && parseShorthandAmount(input.value) === null) showPrice(row);
            });
            row.input = input;
            if (row.role === 'sell') {
                row.modeButtons = {};
                row.choices = document.createElement('span');
                row.choices.style.cssText = 'display: inline-flex; gap: 3px;';
                for (const mode of ['keep', 'sell', 'retransmute']) {
                    if (mode === 'retransmute' && !retransmutable(row.hrid)) continue;
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'bt-mode';
                    button.dataset.hrid = row.hrid;
                    button.dataset.mode = mode;
                    button.textContent = MODE_LABELS[mode];
                    button.title =
                        mode === 'keep' && keptAtBuyPrice ? 'Keep (counted at its buy price)' : MODE_TITLES[mode];
                    button.style.cssText = segmentStyle(mode);
                    button.addEventListener('click', () => {
                        state.modes.set(row.hrid, mode);
                        renderAfterWork();
                    });
                    row.modeButtons[mode] = button;
                    row.choices.appendChild(button);
                }
            }
        }

        const cellStyle = 'padding: 1px 4px 1px 0;';
        const nameStyle = `${cellStyle} white-space: nowrap;`;
        const table = document.createElement('table');
        table.style.cssText = 'border-collapse: collapse; width: 100%; table-layout: auto;';
        table.innerHTML = `<thead><tr style="text-align: left; color: #999;">
            <th style="${cellStyle}">${words.column}</th><th style="${cellStyle}">${isValued() ? 'Value' : 'Buy'}</th><th style="${cellStyle}">Sell</th>
            <th style="${cellStyle}" title="What to do with it when it drops: Keep, Sell or Retransmute. This panel only.">Drop</th>
            <th style="${cellStyle}" title="What one ${esc(targetName)} costs you this way; a negative cost (green) is a gain">${words.net}</th>
        </tr></thead>`;
        const tbody = document.createElement('tbody');
        table.appendChild(tbody);
        tableBox.appendChild(table);
        // Many inputs (a hundred items make a Philosopher's Stone): the cheapest few, and a way to see the rest
        if (sources.length > TABLE_ROWS) {
            showAllButton = document.createElement('button');
            showAllButton.type = 'button';
            showAllButton.className = 'bt-show-all';
            showAllButton.style.cssText = buttonStyle + ' margin-top: 4px;';
            showAllButton.addEventListener('click', () => {
                state.showAll = !state.showAll;
                render();
            });
            tableBox.appendChild(showAllButton);
        }

        const addBookRow = (hrid, kind) => {
            const tr = document.createElement('tr');
            const cells = {};
            const cell = (name, node) => {
                const td = document.createElement('td');
                td.style.cssText = name === 'name' ? nameStyle : cellStyle;
                if (typeof node === 'string') td.textContent = node;
                else if (node) td.appendChild(node);
                tr.appendChild(td);
                cells[name] = td;
            };
            const buy = kind === 'target' || sources.some((s) => s.hrid === hrid) ? rowOf(hrid, 'buy') : null;
            const sell = rowOf(hrid, 'sell');
            cell('name', nameOf(hrid));
            cell('buy', buy?.input || '');
            cell('sell', sell?.input || '\u2014');
            cell('modes', sell?.choices || (kind === 'target' ? '' : '\u2014'));
            cell('net', kind === 'target' ? '(target)' : '');
            if (kind === 'target') tr.className = 'bt-targetrow';
            else if (kind === 'side') {
                tr.className = 'bt-siderow';
                sideRows.set(hrid, tr);
            } else {
                tr.className = 'bt-row';
                tr.dataset.hrid = hrid;
                tr.style.cursor = 'pointer';
                tr.addEventListener('click', (event) => {
                    if (event.target.closest?.('input, button')) return;
                    state.chosenHrid = hrid;
                    render();
                });
                sourceRows.set(hrid, { tr, cells });
            }
            tbody.appendChild(tr);
        };
        for (const s of sources) addBookRow(s.hrid, 'source');
        for (const hrid of sideHrids) if (!sourceHrids.has(hrid)) addBookRow(hrid, 'side');
        addBookRow(targetHrid, 'target');
    }

    /**
     * The price a row uses: what was typed, else the market's.
     * @param {{hrid: string, role: string}} row
     * @returns {number|null}
     */
    function priceOf(row) {
        const typed = state.overrides.get(priceKey(row));
        if (typed !== undefined && Number.isFinite(typed)) return typed;
        return defaultOf(row).price;
    }

    /**
     * The market's price for a row, and whether it is an estimate.
     * @param {{hrid: string, role: string}} row
     * @returns {{price: number|null, estimated: boolean}}
     */
    function readDefault(hrid, side) {
        return side === 'buy' ? buyDefault(hrid) : sellDefault(hrid);
    }

    function defaultOf(row) {
        // Read once per reprice: the Best search reads every price thousands of times a draw, and a price with no
        // quote can fall back to a whole production-cost estimate
        const key = priceKey(row);
        if (!defaultsCache.has(key)) {
            defaultsCache.set(key, readDefault(row.hrid, row.role));
        }
        return defaultsCache.get(key);
    }

    /**
     * Whether the price a row uses is an estimate: never one the player typed.
     * @param {{hrid: string, role: string}} row
     * @returns {boolean}
     */
    function estimatedOf(row) {
        const typed = state.overrides.get(priceKey(row));
        if (typed !== undefined && Number.isFinite(typed)) return false;
        return defaultOf(row).estimated;
    }

    /**
     * Put the market's price in every field nothing was typed in, and redraw. A folded dictionary section does nothing.
     * @param {boolean} [reprice=true] - Read every remembered figure again
     * @param {'now'|'none'} [when='now'] - 'none': no draw (the box's owner draws it when it pushes the amount)
     * @returns {void}
     */
    function refreshDefaults(reprice = true, when = 'now') {
        // Prices (or the pricing mode, the setup) moved: every remembered figure is read again, folded or not, so an
        // unfold never draws from a price that has since moved
        if (reprice) invalidate();
        if ((!state.open && !box) || !state.ready || state.disposed) return;
        if (state.open) ensureTable();
        for (const row of rows) {
            if (!row.input) continue;
            showPrice(row);
        }
        if (when === 'now') render();
    }

    // ---- the figures ----

    /** Attempt terms per "source|catalyst", read again on every reprice */
    const termsCache = new Map();
    /** Market prices per row, read again on every reprice */
    const defaultsCache = new Map();
    /** Bumped by every reprice and gold rate change: part of the evaluation key */
    let inputsVersion = 0;
    /** The last evaluation and what it was worked out from; an amount change alone reuses it */
    let evaluationCache = { key: null, evaluations: null };
    /** Each catalyst's evaluation for the inputs named by `key`: `prepare` fills it a catalyst a task */
    let catalystRuns = { key: null, runs: new Map() };
    /**
     * Forget every remembered price, attempt term and evaluation.
     * @returns {void}
     */
    function invalidate() {
        termsCache.clear();
        defaultsCache.clear();
        inputsVersion++;
        evaluationCache = { key: null, evaluations: null };
        catalystRuns = { key: null, runs: new Map() };
    }
    /**
     * What the evaluations are worked out from (the amount wanted is not part of it).
     * @returns {string}
     */
    function evaluationKey() {
        // As set in the alchemy panel reads the panel's catalyst live, so that one choice is read on every draw
        if (state.catalystChoice === null) {
            for (const key of [...termsCache.keys()]) if (key.endsWith('|null')) termsCache.delete(key);
            evaluationCache = { key: null, evaluations: null };
            catalystRuns = { key: null, runs: new Map() };
        }
        return JSON.stringify([
            inputsVersion,
            goldRateNow(),
            canRetransmuteHere(),
            typeof startMode === 'function' ? sideHrids.map(startOf) : null,
            state.catalystChoice,
            state.allRows,
            [...state.modes],
            [...state.overrides],
        ]);
    }
    /**
     * Every source costed, reused while nothing it depends on has changed (the amount wanted is not one of them).
     * @returns {Object[]}
     */
    function evaluationsNow() {
        const key = evaluationKey();
        // Best's catalyst is chosen for the order (whole inputs, spares, held copies), so the amount is part of it
        const wanted = Math.ceil(state.books) > 0 ? Math.ceil(state.books) : null;
        // So are the copies held: they cost the order less, and can turn the pick (#1457). The per-catalyst runs
        // under it never read them, so only the pick is redone.
        const held =
            wanted !== null && typeof heldOf === 'function'
                ? sources.map((source) => Math.max(0, Number(heldOf(source.hrid)) || 0)).join(',')
                : '';
        if (evaluationCache.key !== key || evaluationCache.wanted !== wanted || evaluationCache.held !== held) {
            evaluationCache = { key, wanted, held, evaluations: evaluateAll(key, wanted) };
        }
        return evaluationCache.evaluations;
    }
    /**
     * One catalyst's evaluation, remembered for these inputs.
     * @param {string|null} choice
     * @param {string} key - From `evaluationKey`
     * @returns {Object[]}
     */
    function evaluateAtFor(choice, key) {
        if (catalystRuns.key !== key) catalystRuns = { key, runs: new Map() };
        if (!catalystRuns.runs.has(choice)) catalystRuns.runs.set(choice, evaluateAt(choice));
        return catalystRuns.runs.get(choice);
    }
    /**
     * Work every source out a catalyst a task, so the draw that follows only reads it: a long source list never holds
     * the page for all four catalysts at once. The first time, the prices and each source's attempt terms (the costly
     * reads of a cold start) are read first, yielding every few milliseconds.
     * @param {() => Promise<void>} [yieldFn]
     * @returns {Promise<void>}
     */
    async function prepare(yieldFn = () => new Promise((resolve) => setTimeout(resolve, 0))) {
        if (!state.ready || state.disposed) return;
        if (state.catalystChoice === 'best') {
            let sliceStart = Date.now();
            const pace = async () => {
                if (Date.now() - sliceStart < PREPARE_SLICE_MS) return true;
                await yieldFn();
                sliceStart = Date.now();
                return !state.disposed;
            };
            for (const hrid of new Set([...sources.map((source) => source.hrid), targetHrid, ...sideHrids])) {
                for (const role of ['buy', 'sell']) {
                    defaultOf({ hrid, role });
                    if (!(await pace())) return;
                }
            }
            for (const choice of [...BEST_CANDIDATES, null]) {
                for (const source of sources) {
                    const termsKey = `${source.hrid}|${choice}`;
                    if (termsCache.has(termsKey)) continue;
                    termsCache.set(termsKey, attemptTerms(source, choice));
                    if (!(await pace())) return;
                }
            }
            for (const choice of [...BEST_CANDIDATES, null]) {
                const key = evaluationKey();
                if (state.disposed) return;
                if (catalystRuns.key === key && catalystRuns.runs.has(choice)) continue;
                evaluateAtFor(choice, key);
                await yieldFn();
            }
        }
        if (!state.disposed) evaluationsNow();
    }
    /**
     * A press in the box: work the sources out in slices, then draw (and tell the owner). The dictionary draws at once.
     * @returns {Promise<void>}
     */
    async function renderAfterWork() {
        if (!box) {
            render();
            return;
        }
        const pending = ++pressVersion;
        await prepare();
        if (pending === pressVersion && !state.disposed) render();
    }
    let pressVersion = 0;

    /**
     * What each source costs to attempt, for a catalyst.
     * @param {string|null} catalystChoice - 'none', 'typeSpecific', 'prime', or null for the alchemy panel's
     * @returns {{terms: Map<string, Object>, members: Map<string, Object>}}
     */
    function readMembers(catalystChoice) {
        // One draw asks the alchemy calculator once per source and catalyst, however often it is asked here
        const termsOf = (s) => {
            const key = `${s.hrid}|${catalystChoice}`;
            if (!termsCache.has(key)) termsCache.set(key, attemptTerms(s, catalystChoice));
            return termsCache.get(key);
        };
        const terms = new Map(sources.map((s) => [s.hrid, termsOf(s)]));
        const members = new Map(
            sources.map((s) => [
                s.hrid,
                {
                    successRate: terms.get(s.hrid).successRate,
                    table: s.table,
                    perAttemptCost: terms.get(s.hrid).perAttemptCost,
                    hoursPerAttempt: terms.get(s.hrid).hoursPerAttempt ?? 0,
                },
            ])
        );
        return { terms, members, goldRate: goldRateNow() };
    }

    /**
     * The choice each other drop is worked with. A row's own press and the All rows choice are taken as given.
     * Best chooses the rest by the result: the cheapest net cost per book (time counted when it is) of any
     * source, over the Sell / Retransmute choices of the drops it is free to set. It starts from every free drop
     * sold and from every one transmuted again, takes the better, then flips one drop at a time while that
     * lowers the cost. A drop with no sell price cannot be sold, so it starts (and stays) retransmuted where it
     * can be; one nothing can transmute is sold.
     * @param {Object} shared - `{terms, members, goldRate}`
     * @returns {Map<string, 'keep'|'sell'|'retransmute'>}
     */
    function effectiveModes(shared) {
        const fixed = new Map();
        const free = [];
        for (const hrid of sideHrids) {
            const own = state.modes.get(hrid);
            let mode = null;
            if (own) mode = own;
            else if (state.allRows === 'sell' || state.allRows === 'keep') mode = state.allRows;
            else if (state.allRows === 'retransmute' && retransmutable(hrid)) mode = 'retransmute';
            else mode = startOf(hrid);
            if (mode === 'retransmute' && !retransmutable(hrid)) mode = 'sell';
            if (mode) fixed.set(hrid, mode);
            else if (!retransmutable(hrid)) fixed.set(hrid, 'sell');
            // The caller's Retransmute setting is off: what the search would choose is sold
            else if (!canRetransmuteHere() && crossDrops.has(hrid)) fixed.set(hrid, 'sell');
            // Only ever its own source's return, which is always transmuted again: no choice moves a figure
            else if (!crossDrops.has(hrid)) fixed.set(hrid, 'retransmute');
            else free.push(hrid);
        }
        const unsellable = new Set(free.filter((hrid) => priceOf(rowOf(hrid, 'sell')) === null));
        const choosable = free.filter((hrid) => !unsellable.has(hrid));

        // A source's figures depend only on the choices of what it reaches: the search re-costs only the sources a
        // flip can move
        const memo = new Map();
        const evaluateMemo = (source, modes) => {
            const key = `${source.hrid}|${reachOf
                .get(source.hrid)
                .map((h) => modes.get(h) || '')
                .join(',')}`;
            if (!memo.has(key)) memo.set(key, evaluate(source, { ...shared, modes }));
            return memo.get(key);
        };
        const costOf = (modes) => {
            const ok = sources.map((source) => evaluateMemo(source, modes)).filter((e) => e.net?.status === 'ok');
            const quoted = ok.filter((e) => !e.sourceEstimated);
            return Math.min(Infinity, ...(quoted.length ? quoted : ok).map((e) => e.net.costPerBook));
        };
        const build = (choice) => {
            const modes = new Map(fixed);
            for (const hrid of unsellable) modes.set(hrid, 'retransmute');
            for (const hrid of choosable) modes.set(hrid, choice.get(hrid));
            return modes;
        };
        const all = (mode) => new Map(choosable.map((hrid) => [hrid, mode]));

        let choice = all('sell');
        let cost = costOf(build(choice));
        const again = all('retransmute');
        const againCost = costOf(build(again));
        if (againCost < cost - 1e-9) {
            choice = again;
            cost = againCost;
        }
        for (let pass = 0; pass < 6; pass++) {
            let changed = false;
            for (const hrid of choosable) {
                const flipped = new Map(choice);
                flipped.set(hrid, choice.get(hrid) === 'sell' ? 'retransmute' : 'sell');
                const flippedCost = costOf(build(flipped));
                if (flippedCost < cost - 1e-9) {
                    choice = flipped;
                    cost = flippedCost;
                    changed = true;
                }
            }
            if (!changed) break;
        }
        return build(choice);
    }

    /**
     * One source costed: its chain, and the net cost per book when every input it needs has a price.
     * @param {Object} source
     * @param {Object} shared - `{terms, members, modes}`
     * @returns {Object}
     */
    function evaluate(source, { terms: termsBy, members, modes, goldRate }) {
        const terms = termsBy.get(source.hrid);
        const again = sideHrids.filter((h) => modes.get(h) === 'retransmute');
        const plan = chainPlan({ sourceHrid: source.hrid, targetHrid, members, retransmute: again });
        const sourcePrice = priceOf(rowOf(source.hrid, 'buy'));
        const sidePrices = {};
        const sideModes = {};
        for (const side of plan?.sides || []) {
            const chosen = modes.get(side.itemHrid);
            if (chosen === 'keep' && keptAtBuyPrice) {
                // Kept, worth what buying it costs (the Lookup's Keep): its buy price, no tax
                sidePrices[side.itemHrid] = readDefault(side.itemHrid, 'buy').price;
                sideModes[side.itemHrid] = 'sell';
                continue;
            }
            const price = priceOf(rowOf(side.itemHrid, 'sell'));
            sidePrices[side.itemHrid] = price === null ? null : calculatePriceAfterTax(price);
            // Ignore counts as nothing, as the dictionary's Keep does
            sideModes[side.itemHrid] = chosen === 'keep' || chosen === 'ignore' ? 'keep' : 'sell';
        }
        const targetPrice = priceOf(rowOf(targetHrid, 'buy'));
        // Ranking needs no book price: cost per book is the same whatever the book costs
        const time = plan ? timeState(plan, goldRate, members) : { state: 'none', cost: null };
        const net = plan
            ? transmuteVerdict({
                  plan,
                  books: 1,
                  sourcePrice,
                  targetPrice: 0,
                  sidePrices,
                  sideModes,
                  timeCostPerBook: time.cost,
              })
            : null;
        // Prices the figures stand on that are estimates (official values, not quotes); a kept drop is not priced
        const estimated = [];
        if (estimatedOf(rowOf(source.hrid, 'buy'))) estimated.push(source.hrid);
        if (estimatedOf(rowOf(targetHrid, 'buy'))) estimated.push(targetHrid);
        for (const side of plan?.sides || []) {
            // A drop kept at its buy price stands on the buy side's quote, not the sell side's
            if (modes.get(side.itemHrid) === 'keep' && keptAtBuyPrice) {
                if (readDefault(side.itemHrid, 'buy').estimated) estimated.push(side.itemHrid);
            } else if (sideModes[side.itemHrid] !== 'keep' && estimatedOf(rowOf(side.itemHrid, 'sell'))) {
                estimated.push(side.itemHrid);
            }
        }
        const members2 = new Map([...members].filter(([hrid]) => plan?.transmuted.includes(hrid)));
        return {
            source,
            terms,
            modes,
            plan,
            sourcePrice,
            sidePrices,
            sideModes,
            targetPrice,
            net,
            chain: members2,
            again,
            estimated,
            sourceEstimated: estimated.includes(source.hrid),
            // Every book the chain transmutes needs its catalyst and tea spend; one without a figure leaves it out
            incomplete: plan ? plan.transmuted.filter((hrid) => !termsBy.get(hrid)?.extrasKnown) : [],
            time,
            goldRate,
        };
    }

    /**
     * Every source costed at one catalyst, with the drop choices that catalyst gives.
     * @param {string|null} catalystChoice
     * @returns {Object[]} One evaluation per source; each carries its `modes` and `catalyst`
     */
    function evaluateAt(catalystChoice) {
        const shared = readMembers(catalystChoice);
        shared.modes = effectiveModes(shared);
        return sources.map((s) => ({ ...evaluate(s, shared), catalyst: catalystChoice }));
    }

    /**
     * Every source costed. Under Best each source takes the catalyst (none, type-specific, prime) with the lowest
     * cost for the amount wanted: the whole order the verdict costs (whole inputs, spares, held copies), so a small
     * order is never given the catalyst that only wins per book. With no amount, the net cost per book. A catalyst
     * whose spend has no figure (unpriced) is unknown and never wins; a source with no catalyst that qualifies, or no
     * priced net cost to compare, falls back to the alchemy panel's catalyst and says so.
     * @param {string} key - From `evaluationKey`
     * @param {number|null} wanted - The amount wanted
     * @returns {Object[]}
     */
    function evaluateAll(key, wanted = null) {
        if (state.catalystChoice !== 'best') return evaluateAt(state.catalystChoice);
        const runs = new Map([...BEST_CANDIDATES, null].map((choice) => [choice, evaluateAtFor(choice, key)]));
        const qualifies = (e) => e.plan && e.net?.status === 'ok' && e.incomplete.length === 0;
        const costOf = (e) => {
            if (!(wanted > 0)) return e.net.costPerBook;
            // Ranked on cost, which needs no price for the item itself
            const order = verdictOf(e, wanted, { targetPrice: 0 });
            return order.status === 'ok' ? order.costTotal : e.net.costPerBook * wanted;
        };
        return sources.map((_, i) => {
            let best = null;
            let bestCost = Infinity;
            for (const choice of BEST_CANDIDATES) {
                const e = runs.get(choice)[i];
                if (!qualifies(e)) continue;
                const cost = costOf(e);
                if (!best || cost < bestCost - 1e-9) {
                    best = e;
                    bestCost = cost;
                }
            }
            return best ? { ...best, bestFallback: false } : { ...runs.get(null)[i], bestFallback: true };
        });
    }

    /**
     * Say which catalyst Best chose for the shown source.
     * @param {Object} chosen
     * @returns {void}
     */
    function renderBestNote(chosen) {
        if (state.catalystChoice === null) {
            const hrid = chosen.terms.catalystHrid;
            const name =
                hrid === undefined ? "the alchemy panel's catalyst" : hrid ? nameOf(hrid) : CATALYST_NAMES.none;
            bestNote.textContent = `As set: ${name} (${(chosen.terms.successRate * 100).toFixed(1)}%)`;
            return;
        }
        if (state.catalystChoice !== 'best') {
            bestNote.textContent = '';
            return;
        }
        bestNote.textContent = chosen.bestFallback
            ? "Best: not comparable here (a price or catalyst spend is missing), using the alchemy panel's catalyst"
            : `Best: ${CATALYST_NAMES[chosen.catalyst]} (${(chosen.terms.successRate * 100).toFixed(1)}%)`;
    }

    /**
     * @returns {void}
     */
    /**
     * The cheapest source and the one shown (the player's pick, else the cheapest).
     * @param {Object[]} evaluations
     * @returns {{cheapest: Object|null, chosen: Object}}
     */
    function pick(evaluations) {
        // The cheapest net cost among sources with every price known; an unpriced source never wins
        // A source priced by an estimate never beats one with a real quote; it leads only when all are estimated
        const ok = evaluations.filter((e) => e.net?.status === 'ok');
        const quoted = ok.filter((e) => !e.sourceEstimated);
        let cheapest = null;
        // Held copies lower a source's cost for the amount wanted, as the Lookup ranks it
        const wanted = Math.ceil(state.books);
        const costOf = (e) => {
            if (!(wanted > 0)) return e.net.costPerBook;
            // Ranked on cost, which needs no price for the item itself
            const order = verdictOf(e, wanted, { targetPrice: 0 });
            return order.status === 'ok' ? order.costPerBook : e.net.costPerBook;
        };
        for (const e of quoted.length ? quoted : ok) {
            if (!cheapest || costOf(e) < costOf(cheapest)) cheapest = e;
        }
        const chosen =
            evaluations.find((e) => e.source.hrid === state.chosenHrid) ||
            evaluations.find((e) => e.source.hrid === state.leadHrid && e.plan) ||
            cheapest ||
            evaluations[0];
        return { cheapest, chosen };
    }

    /**
     * Draw, then tell the caller the figures may have moved.
     * @returns {void}
     */
    /**
     * A draw waiting for its own task (`update` with `defer`, `lead`): the caller asked for it and already has the
     * figures, so no `onChange` (which would draw the caller's page again)
     */
    let renderTimer = null;
    function renderSoon() {
        if (renderTimer !== null) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            if (!state.disposed) draw();
        }, 0);
    }
    function render() {
        clearTimeout(renderTimer);
        renderTimer = null;
        draw();
        if (onChange && state.ready && !state.disposed) onChange();
    }

    /**
     * @returns {void}
     */
    function draw() {
        // A folded section (or one still reading whether it is folded) does no work; the box's summary lines are
        // always on screen, so the box works folded too
        if ((!state.open && !box) || !state.ready || state.disposed) return;
        const evaluations = evaluationsNow();
        const { cheapest, chosen } = pick(evaluations);
        if (sourceSelect) sourceSelect.value = chosen.source.hrid;
        renderBestNote(chosen);
        for (const button of allBar.querySelectorAll('.bt-allrows-choice')) {
            button.setAttribute('aria-pressed', String(button.dataset.choice === state.allRows));
            button.style.background = button.dataset.choice === state.allRows ? '#4a4a4a' : '#2a2a2a';
        }
        if (box) renderSummary(evaluations, cheapest, chosen);
        // A folded box shows only its summary: the table, Details and the range wait for the unfold
        if (box && !state.open) return;
        ensureTable();
        for (const row of rows) {
            for (const [mode, button] of Object.entries(row.modeButtons || {})) {
                const pressed = chosen.modes.get(row.hrid) === mode;
                button.setAttribute('aria-pressed', String(pressed));
                button.style.background = pressed ? ACCENT_BG : '#2a2a2a';
                button.style.borderColor = pressed ? ACCENT : '#555';
                button.style.color = pressed ? ACCENT : 'white';
                button.style.position = pressed ? 'relative' : '';
            }
        }
        if (detailsBox.open !== state.detailsOpen) detailsBox.open = state.detailsOpen;
        renderTable(evaluations, cheapest, chosen);
        renderPlan(chosen, chosen.modes);
        renderVerdict(chosen);
    }

    /**
     * The time a number of targets takes, when every item the chain transmutes has an action speed.
     * @param {Object} chosen
     * @param {number} wanted
     * @returns {number|null} Seconds
     */
    function secondsFor(chosen, wanted) {
        const { plan } = chosen;
        if (!plan || !plan.transmuted.every((hrid) => chosen.chain.get(hrid)?.hoursPerAttempt > 0)) return null;
        return plan.hoursPerBook * wanted * orderScale(plan, wanted, chosen.source.bulkMultiplier) * 3600;
    }

    /**
     * The box's two lines: what to transmute (Best, or the input the player picked), and how much of it to buy
     * with the coins and the time. Drawn from the same evaluation the table and the verdict use.
     * @param {Object[]} evaluations
     * @param {Object|null} cheapest
     * @param {Object} chosen
     * @returns {void}
     */
    function renderSummary(evaluations, cheapest, chosen) {
        const bestLine = element.querySelector('.bt-best');
        const needBox = element.querySelector('.bt-need-summary');
        const verdictLine = element.querySelector('.bt-box-verdict');
        // Every early ending below leaves no verdict; only a drawn need line gets one
        verdictLine.innerHTML = '';
        const muted = (text) => `<span style="color: #999;">${text}</span>`;
        if (!evaluations.some((e) => e.plan)) {
            bestLine.innerHTML = muted(`Nothing can be transmuted into ${esc(targetName)} with this character.`);
            needBox.innerHTML = '';
            return;
        }
        const picked = state.chosenHrid !== null && chosen.source.hrid === state.chosenHrid;
        const catalystName = (() => {
            if (state.catalystChoice === 'best' && !chosen.bestFallback) return CATALYST_NAMES[chosen.catalyst];
            if (state.catalystChoice && state.catalystChoice !== 'best') return CATALYST_NAMES[state.catalystChoice];
            const hrid = chosen.terms.catalystHrid;
            return hrid === undefined ? "the alchemy panel's catalyst" : hrid ? nameOf(hrid) : CATALYST_NAMES.none;
        })();
        const rate = chosen.plan ? ` (${(chosen.terms.successRate * 100).toFixed(1)}%)` : '';
        if (!picked && !cheapest) {
            bestLine.innerHTML =
                `Best: ${muted('no input has a price, so none can be ranked. Enter one under Full table.')}` +
                `<div>Shown: transmute <strong>${esc(chosen.source.name)}</strong> + ${esc(catalystName)}${rate}</div>`;
        } else {
            bestLine.innerHTML = `${picked ? 'Chosen' : 'Best'}: transmute <strong>${esc(chosen.source.name)}</strong> + ${esc(catalystName)}${rate}`;
        }
        if (!chosen.plan) {
            needBox.innerHTML = muted(
                `${esc(chosen.source.name)} cannot be transmuted into ${esc(targetName)} with this character.`
            );
            return;
        }
        if (!(state.books > 0)) {
            needBox.innerHTML = muted('Enter how many you want.');
            return;
        }
        const wanted = Math.ceil(state.books);
        const count = needCount(chosen.plan, wanted, chosen.source.bulkMultiplier);
        const parts = [`Need about <strong>${numberFormatter(count)}</strong> ${esc(chosen.source.name)}`];
        const order = orderLine(chosen, wanted);
        parts.push(order.coins);
        const seconds = secondsFor(chosen, wanted);
        if (seconds !== null) parts.push(`~${timeReadable(seconds)}`);
        if (order.spares) parts.push(order.spares);
        needBox.innerHTML = parts.join(' · ');
        // The same verdict against buying the dictionary shows
        const lines = verdictLines(chosen);
        if (lines) verdictLine.innerHTML = lines.missing || `${lines.headline}<div>${lines.breakeven}</div>`;
    }

    /**
     * Fill the figure cells of each source row.
     * @param {Object[]} evaluations
     * @param {Object|null} cheapest
     * @param {Object} chosen
     * @returns {void}
     */
    function renderTable(evaluations, cheapest, chosen) {
        for (const e of evaluations) {
            const { tr, cells } = sourceRows.get(e.source.hrid);
            const isChosen = e === chosen;
            tr.style.background = isChosen ? 'rgba(255,255,255,0.1)' : '';
            cells.name.textContent = `${e.source.name}${isChosen ? ' \u2605' : ''}`;
            let net;
            let gain = false;
            if (!e.plan) net = 'cannot make it';
            else if (e.net.status === 'ok') {
                net = formatKMB(Math.round(e.net.costPerBook));
                gain = Math.round(e.net.costPerBook) < 0;
                if (e.sourceEstimated) net += ' (estimated)';
                if (e.incomplete.length) net += ' (catalyst/tea not counted)';
            } else {
                const names = e.net.missing.map((m) =>
                    m === 'source' ? e.source.name : m === 'target' ? targetName : nameOf(m)
                );
                net = `unpriced (${names.join(', ')})`;
            }
            cells.net.innerHTML = `${gain ? `<span style="color: ${config.COLOR_PROFIT}" title="A negative cost: you come out ahead">${esc(net)}</span>` : esc(net)}${cheapest === e ? ' <strong title="Cheapest source">\u2713</strong>' : ''}`;
        }
        if (!showAllButton) return;
        // The cheapest few priced sources, then the unpriced, then the ones that cannot make it; the shown one always
        // Priced by net cost, unpriced by fewest inputs per target
        const rank = (e) => {
            if (!e.plan) return [2, 0];
            return e.net?.status === 'ok' ? [0, e.net.costPerBook] : [1, e.plan.sourceItemsPerBook];
        };
        const order = [...evaluations].sort((x, y) => {
            const [gx, vx] = rank(x);
            const [gy, vy] = rank(y);
            return gx - gy || vx - vy;
        });
        const visible = new Set(order.slice(0, TABLE_ROWS).map((e) => e.source.hrid));
        visible.add(chosen.source.hrid);
        for (const [hrid, { tr }] of sourceRows) tr.style.display = state.showAll || visible.has(hrid) ? '' : 'none';
        // A drop that is no source shows while some shown source makes it
        for (const [hrid, tr] of sideRows) {
            const shown =
                state.showAll || [...visible].some((s) => sourceByHrid.get(s).table.some((d) => d?.itemHrid === hrid));
            tr.style.display = shown ? '' : 'none';
        }
        showAllButton.textContent = state.showAll
            ? `Show the cheapest ${TABLE_ROWS}`
            : `Show all ${numberFormatter(sources.length)} inputs`;
    }

    /**
     * The simulated range for a chosen source, kept by everything the simulation reads (the source, the amount, what
     * is transmuted again and each one's rate and table), so a redraw with the same inputs never simulates again
     */
    const rangeCache = new Map();
    function rangeOf(chosen, wanted) {
        // The simulation rolls each item on its own. Whether the game rolls once per action of ten essences is not
        // measured, and if it does the real spread is wider: no range is better than a falsely narrow one
        if (chosen.source.bulkMultiplier > 1 || !chosen.plan) return null;
        // In the box the range is only in Details: no simulation while it is shut
        if (box && !state.detailsOpen) return null;
        // Too rare a route to simulate in the time a draw has
        if (tooRareForRange(chosen.plan.attemptsPerBook)) return null;
        const key = JSON.stringify([
            chosen.source.hrid,
            wanted,
            [...chosen.again].sort(),
            [...chosen.chain].map(([hrid, m]) => [hrid, m.successRate]),
        ]);
        if (!rangeCache.has(key)) {
            if (rangeCache.size >= RANGE_CACHE_SIZE) rangeCache.delete(rangeCache.keys().next().value);
            rangeCache.set(
                key,
                simulateRange({
                    members: chosen.chain,
                    retransmute: chosen.again,
                    sourceHrid: chosen.source.hrid,
                    targetHrid,
                    books: wanted,
                })
            );
        }
        return rangeCache.get(key);
    }

    /**
     * The Details body: rate, fees, the books' range and the time.
     * @param {Object} chosen
     * @param {Map<string, string>} modes
     * @returns {void}
     */
    function renderPlan(chosen, modes) {
        const { source, terms, plan } = chosen;
        if (!plan) {
            planBox.innerHTML = `<span style="color: #999;">${esc(source.name)} cannot be transmuted into ${esc(targetName)} with this character.</span>`;
            return;
        }
        const sourceName = esc(source.name);
        const books = state.books;
        const lines = [];
        lines.push(
            `${sourceName} success rate: <strong>${(terms.successRate * 100).toFixed(1)}%</strong>` +
                (terms.fromBase ? ' (base rate; alchemy bonuses unavailable)' : '') +
                `, ${numberFormatter(Math.round(terms.coinPerAttempt))} coins per attempt`
        );
        const again = plan.transmuted.filter((h) => h !== source.hrid).map((h) => esc(nameOf(h)));
        lines.push(
            `Per ${esc(targetName)}: <strong>${plan.sourceItemsPerBook.toFixed(1)}</strong> ${sourceName} ` +
                `(${plan.attemptsPerBook.toFixed(1)} attempts` +
                (plan.selfPerAttempt > 0 ? ', returned copies transmuted again' : '') +
                (again.length ? `; also transmuting ${again.join(', ')}` : '') +
                ')' +
                (source.bulkMultiplier > 1
                    ? `; ${numberFormatter(source.bulkMultiplier)} go into each action, so counts round up to that`
                    : '')
        );
        if (chosen.incomplete.length) {
            const names = chosen.incomplete.map((h) => esc(nameOf(h))).join(', ');
            lines.push(
                `<span style="color: #999;">Catalyst and tea spend of ${names} not counted (the alchemy calculator has no figure).</span>`
            );
        }

        if (books > 0) {
            const wanted = Math.ceil(books);
            const noun = esc(words.count(wanted));
            const total = needCount(plan, wanted, source.bulkMultiplier);
            const range = rangeOf(chosen, wanted);
            lines.push(
                `For ${numberFormatter(wanted)} ${noun}: about <strong>${numberFormatter(total)}</strong> ${sourceName}` +
                    (range
                        ? `, likely ${numberFormatter(range.low)} to ${numberFormatter(range.high)} (10th to 90th percentile)`
                        : '') +
                    `; ${formatKMB(Math.ceil(plan.runningCostPerBook * wanted * orderScale(plan, wanted, source.bulkMultiplier)))} coins in fees`
            );
            if (chosen.time.state === 'ok') {
                // The whole order, as the fee above and the box's need line count it
                const seconds = secondsFor(chosen, wanted);
                const worth = chosen.time.cost * wanted * orderScale(plan, wanted, source.bulkMultiplier);
                lines.push(
                    `Time: ~${timeReadable(seconds)} for ${numberFormatter(wanted)} ${noun}, worth ~${formatKMB(Math.round(worth))} at your gold rate (${formatKMB(Math.round(chosen.goldRate))}/hr, from your gold rate setting)`
                );
            } else if (chosen.time.state === 'unknown') {
                lines.push('<span style="color: #999;">Time not counted: no action speed for this source.</span>');
            } else {
                lines.push(
                    '<span style="color: #999;">No gold rate set: time not counted (set Your gold rate in settings).</span>'
                );
            }
            if (plan.sides.length) {
                const sides = plan.sides
                    .map(
                        (s) =>
                            `${esc(nameOf(s.itemHrid))} ${numberFormatter(Math.round(s.perBook * wanted))}` +
                            (modes.get(s.itemHrid) === 'keep'
                                ? ' (kept)'
                                : modes.get(s.itemHrid) === 'ignore'
                                  ? ' (ignored)'
                                  : '')
                    )
                    .join(', ');
                lines.push(`${words.others}: ${sides}`);
            }
        } else {
            lines.push(`<span style="color: #999;">${words.none}</span>`);
        }
        lines.push(
            `<span style="color: #999;">${isValued() ? 'Values (the Value column)' : 'Buy prices'} follow your profit pricing mode; resale prices are taxed. Blank means no price known. Choices here are not saved.</span>`
        );
        planBox.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
    }

    /**
     * The coins an order of `wanted` takes (the whole inputs, less what the spares are worth) and the spares it
     * leaves: one figure for the box's need line and the dictionary's.
     * @param {Object} chosen
     * @param {number} wanted
     * @returns {{coins: string, spares: string}} HTML
     */
    function orderLine(chosen, wanted) {
        const muted = (text) => `<span style="color: #999;">${text}</span>`;
        // The coins need no price for the item itself
        const order = chosen.net?.status === 'ok' ? verdictOf(chosen, wanted, { targetPrice: 0 }) : null;
        let coins;
        if (order?.status === 'ok') {
            // The coins for the count shown (the order: whole inputs, less what the spares are worth)
            const total = order.coinsOnly.costTotal;
            const figure =
                total < 0 ? `earns ~${formatKMB(Math.round(-total))}` : `~${formatKMB(Math.round(total))} coins`;
            // Only an estimate the coin figure reads: the target's own price never enters it
            const estimated = chosen.estimated.some((h) => h !== targetHrid);
            coins = `<span title="For the count shown: the inputs ${isValued() ? 'at their market value' : 'bought'}, coin fees, catalyst and tea, less what the other outputs sell for after tax (${keptAtBuyPrice ? 'kept ones count at their buy price, ignored ones as nothing' : 'kept ones count as nothing'})">${figure}${chosen.incomplete.length ? ' (catalyst/tea not counted)' : ''}${estimated ? ' (estimated)' : ''}${order.partial ? ' (spares unpriced)' : ''}</span>`;
        } else {
            const names = (chosen.net?.missing || []).map((m) =>
                m === 'source' ? chosen.source.name : m === 'target' ? targetName : nameOf(m)
            );
            coins = muted(`cost unknown (no price for ${esc(names.join(', '))})`);
        }
        // Whole inputs make more than the amount: the spares, worth what their choice says
        const count = order?.status === 'ok' ? Math.round(order.spareTargets) : 0;
        const spares = count >= 1 ? `(leaves ~${numberFormatter(count)} spare ${esc(targetName)})` : '';
        return { coins, spares };
    }

    /**
     * How much of the shown source to buy, without opening Details: the count with its likely range and the fees.
     * @param {Object} chosen
     * @param {number} wanted - Whole books
     * @returns {string} HTML; empty when the source has no plan
     */
    function needLine(chosen, wanted) {
        const { plan, source } = chosen;
        if (!plan) return '';
        const range = rangeOf(chosen, wanted);
        const total = needCount(plan, wanted, source.bulkMultiplier);
        const order = orderLine(chosen, wanted);
        return (
            `Need about <strong>${numberFormatter(total)}</strong> ${esc(source.name)} for ${numberFormatter(wanted)} ${esc(words.count(wanted))}` +
            (range ? ` (likely ${numberFormatter(range.low)} to ${numberFormatter(range.high)})` : '') +
            ` \u00B7 ${formatKMB(Math.ceil(plan.runningCostPerBook * wanted * orderScale(plan, wanted, source.bulkMultiplier)))} in fees` +
            (order.coins ? ` \u00B7 ${order.coins}` : '') +
            (order.spares ? ` \u00B7 ${order.spares}` : '')
        );
    }

    /**
     * The verdict against buying, above the table: the headline (time counted when a gold rate is set, with the
     * coins-only figure beside it), the break-even price, then what the figures leave out.
     * @param {Object} chosen
     * @returns {void}
     */
    function renderVerdict(chosen) {
        const lines = verdictLines(chosen);
        if (!lines) {
            verdictBox.innerHTML = '';
            return;
        }
        // The box shows the verdict in its summary, above the table: the table's copy would only repeat it
        if (lines.missing) {
            verdictBox.innerHTML = box ? '' : lines.missing;
            return;
        }
        const wanted = Math.ceil(state.books);
        verdictBox.innerHTML = `
            ${box ? '' : `${lines.headline}<div>${lines.breakeven}</div>`}
            <div class="bt-need">${needLine(chosen, wanted)}</div>
            ${chosen.estimated.length ? `<div style="color: #999; font-size: 0.9em;">Estimated: ${esc(chosen.estimated.map((h) => nameOf(h) + ' price').join(', '))} (no market quote, an official value stands in).</div>` : ''}
            ${chosen.incomplete.length ? `<div style="color: #999; font-size: 0.9em;">Not complete: catalyst and tea spend of ${esc(chosen.incomplete.map(nameOf).join(', '))} is unknown and left out.</div>` : ''}
        `;
    }

    /**
     * The verdict against buying, as lines of HTML: the dictionary's verdict block and the box's summary share it.
     * @param {Object} chosen
     * @returns {{missing?: string, headline?: string, breakeven?: string}|null} Null with nothing to compare
     */
    function verdictLines(chosen) {
        const { source, plan } = chosen;
        if (!plan || !(state.books > 0)) return null;
        const verdict = verdictOf(chosen, Math.ceil(state.books));
        if (verdict.status === 'missing') {
            const names = verdict.missing.map((m) =>
                m === 'source' ? source.name : m === 'target' ? targetName : nameOf(m)
            );
            return {
                missing: `<span style="color: #999;">Enter a price for ${esc(names.join(', '))} to compare with ${isValued() ? 'its market value' : 'buying'}.</span>`,
            };
        }
        const wanted = Math.ceil(state.books);
        const perBook = Math.round(Math.abs(verdict.savingPerBook));
        const total = Math.round(Math.abs(verdict.savingTotal));
        const headline = isValued()
            ? verdict.transmuteBetter
                ? `Transmuting ${esc(source.name)} is worth <strong>${formatKMB(perBook)}</strong> more ${words.per} than its market value (${formatKMB(total)} total for ${numberFormatter(wanted)})`
                : `Its value is higher by <strong>${formatKMB(perBook)}</strong> ${words.per} (${formatKMB(total)} total for ${numberFormatter(wanted)})`
            : verdict.transmuteBetter
              ? `Transmuting ${esc(source.name)} saves <strong>${formatKMB(perBook)}</strong> ${words.per} (${formatKMB(total)} total for ${numberFormatter(wanted)})`
              : `Buying is cheaper by <strong>${formatKMB(perBook)}</strong> ${words.per} (${formatKMB(total)} total for ${numberFormatter(wanted)})`;
        const breakeven = verdict.noPurchase
            ? `The ${esc(source.name)} you hold cover the order: nothing to buy, so no price to stay under.`
            : verdict.neverWorthIt
              ? `Not worth transmuting ${esc(source.name)} at any price (running costs alone exceed ${esc(words.one)}).`
              : `Worth transmuting while ${esc(source.name)} ${isValued() ? 'is valued' : 'costs'} under <strong>${formatKMB(Math.floor(verdict.breakevenSourcePrice))}</strong>.`;
        const coins = verdict.coinsOnly;
        const coinsPart = verdict.timeCounted
            ? ` <span style="font-size: 0.9em;">(on coins alone: ${
                  coins.savingPerBook > 0
                      ? `transmuting saves ${formatKMB(Math.round(coins.savingPerBook))} ${words.per}`
                      : `${isValued() ? 'its value is higher' : 'buying is cheaper'} by ${formatKMB(Math.round(-coins.savingPerBook))} ${words.per}`
              })</span>`
            : '';
        return {
            headline: `<div style="color: ${verdict.transmuteBetter ? '#4ade80' : '#f87171'};">${verdict.timeCounted ? 'Counting time: ' : ''}${headline}${coinsPart}</div>`,
            breakeven,
        };
    }

    /**
     * The verdict against buying for one source and amount: the dictionary's line, the box's and `figures` all read it.
     * @param {Object} e - An evaluation
     * @param {number} wanted
     * @returns {Object}
     */
    /**
     * What one spare target (made beyond the amount wanted, because whole inputs are bought) is worth, by its choice:
     * its own press here, else All rows (Keep / Sell), else where the caller starts it; Sell by default. Kept or
     * ignored: nothing. Sold (or transmuted again, which nothing here models for the item itself): its sell price
     * after tax, once; null when it has none.
     * @returns {number|null}
     */
    function spareTargetValue() {
        const mode =
            state.modes.get(targetHrid) ??
            (state.allRows === 'keep' || state.allRows === 'sell' ? state.allRows : startOf(targetHrid)) ??
            'sell';
        if (mode === 'keep' || mode === 'ignore') return 0;
        const price = spareTargetPrice();
        return price === null || price === undefined ? null : calculatePriceAfterTax(price);
    }

    /** A spare target's sell price before tax. */
    function spareTargetPrice() {
        const row = rowOf(targetHrid, 'sell');
        // Read once per reprice, as every other default
        return row ? priceOf(row) : defaultOf({ hrid: targetHrid, role: 'sell' }).price;
    }

    /**
     * The verdict for an order of `wanted`: the whole inputs it takes less what the spares are worth, held copies
     * charged at their sell price after tax (`transmuteOrderVerdict`).
     * @param {Object} e - An evaluation
     * @param {number} wanted
     * @returns {Object}
     */
    /**
     * Attempts on the source itself per book (copies of other outputs transmuted again are not on it).
     * @param {Object} plan
     * @returns {number}
     */
    function sourceAttempts(plan) {
        return plan.attemptsByMember?.[0] ?? plan.attemptsPerBook;
    }

    function verdictOf(e, wanted, { targetPrice = e.targetPrice } = {}) {
        const verdict = transmuteOrderVerdict({
            plan: e.plan,
            books: wanted,
            count: needCount(e.plan, wanted, e.source.bulkMultiplier),
            spareTargetValue: spareTargetValue(),
            sourcePrice: e.sourcePrice,
            targetPrice,
            sidePrices: e.sidePrices,
            sideModes: e.sideModes,
            timeCostPerBook: e.time.cost,
        });
        const { discount, used } = heldSaving(e, wanted);
        if (verdict.status !== 'ok' || !(discount > 0)) return verdict;
        // Held copies stand in at their own value: the threshold is for the copies still to buy
        const heldValue = e.sourcePrice - discount / used;
        const bought = verdict.count - used;
        const held = (v) => {
            const savingPerBook = v.savingPerBook + discount / wanted;
            // What the inputs bought may cost in all, before the order stops saving: the item's worth, less the rest
            // of the order and the held copies at their value. Below that value a held copy counts at the buy price
            // like the rest (the cheaper of the two), so a threshold under it is the all-bought one
            const room = v.savingTotal + verdict.count * e.sourcePrice - used * heldValue;
            const allBought = (v.savingTotal + verdict.count * e.sourcePrice) / verdict.count;
            const breakeven = bought <= 0 ? null : allBought < heldValue ? allBought : room / bought;
            return {
                ...v,
                costTotal: v.costTotal - discount,
                costPerBook: v.costPerBook - discount / wanted,
                savingPerBook,
                savingTotal: v.savingTotal + discount,
                transmuteBetter: savingPerBook > 0,
                // Every input held: nothing to buy, so no price to stay under
                noPurchase: bought <= 0,
                breakevenSourcePrice: breakeven === null ? null : Math.max(0, breakeven),
                neverWorthIt: breakeven !== null && breakeven <= 0,
            };
        };
        return { ...held(verdict), coinsOnly: held(verdict.coinsOnly), heldDiscount: discount };
    }

    const section = {
        element,
        mode: foldMode,
        /**
         * Every source's figures for the amount wanted, from the evaluation the section draws: what a caller that
         * ranks routes (the Lookup) shows, so the two never disagree. Null until the section is ready.
         * @returns {Map<string, Object>|null} By source: `{saving, savingPerUnit, costPerUnit, sideValue, count, runs,
         *   seconds, catalystHrid, chosen, estimated, outputs}`; `saving` is null when a price is missing. `outputs` are the
         *   order's other outputs and spare targets that count for something, as `linesBacking` reads them
         */
        figures() {
            if (!state.ready || state.disposed) return null;
            const out = new Map();
            const wanted = Math.ceil(state.books);
            if (!(wanted > 0)) return out;
            const evaluations = evaluationsNow();
            const { chosen } = pick(evaluations);
            for (const e of evaluations) {
                if (!e.plan) continue;
                const verdict = verdictOf(e, wanted);
                const ok = verdict.status === 'ok';
                const bulk = Math.max(1, Math.floor(Number(e.source.bulkMultiplier) || 1));
                const count = needCount(e.plan, wanted, bulk);
                const holding = heldSaving(e, wanted);
                const scale = wanted * orderScale(e.plan, wanted, bulk);
                const outputs = (e.plan.sides || [])
                    .filter((side) => e.sideModes[side.itemHrid] !== 'keep')
                    .map((side) => ({
                        itemHrid: side.itemHrid,
                        units: side.perBook * scale,
                        value: (e.sidePrices[side.itemHrid] ?? 0) * side.perBook * scale,
                        // The price before tax, which may be a usual or typed one that nobody lists at
                        credited: priceOf(rowOf(side.itemHrid, 'sell')) ?? 0,
                        kept: e.modes.get(side.itemHrid) === 'keep',
                    }));
                // Kept or ignored spares are worth nothing here, so nothing of them is sold
                const spareValue = ok ? spareTargetValue() : 0;
                if (spareValue > 0) {
                    outputs.push({
                        itemHrid: targetHrid,
                        units: verdict.spareTargets,
                        value: verdict.spareTargets * spareValue,
                        credited: spareTargetPrice() ?? 0,
                    });
                }
                out.set(e.source.hrid, {
                    saving: ok ? verdict.savingTotal : null,
                    held: holding.held,
                    heldUsed: holding.used,
                    heldDiscount: ok ? holding.discount : 0,
                    savingPerUnit: ok ? verdict.savingPerBook : null,
                    costPerUnit: ok ? verdict.costPerBook : null,
                    sideValue: ok ? verdict.sideValuePerBook * wanted : null,
                    count,
                    // Spare targets the whole inputs make beyond the amount; an unpriced one leaves the saving a floor
                    spareTargets: ok ? verdict.spareTargets : 0,
                    partial: ok ? verdict.partial : false,
                    // Every transmute action the order takes (copies transmuted again included), as the time counts them
                    runs: (e.plan.attemptsPerBook * wanted * orderScale(e.plan, wanted, bulk)) / bulk,
                    // The actions on the source alone (what Repeat on it takes), and the attempts on each other output
                    // transmuted again after it
                    sourceRuns: (sourceAttempts(e.plan) * wanted * orderScale(e.plan, wanted, bulk)) / bulk,
                    retransmutes: (e.plan.attemptsByMember ?? [])
                        .map((attempts, i) => ({
                            itemHrid: e.plan.transmuted[i],
                            attempts: attempts * wanted * orderScale(e.plan, wanted, bulk),
                        }))
                        .filter((entry, i) => i > 0 && entry.attempts > 0),
                    // Catalyst or tea spend with no figure: the cost is left short and the saving is a ceiling
                    incomplete: ok ? e.incomplete.slice() : [],
                    // The source's price is an estimate (no seller lists it): the figures are not a real quote
                    estimated: Boolean(e.sourceEstimated),
                    seconds: secondsFor(e, wanted),
                    catalystHrid: e.terms.catalystHrid ?? null,
                    chosen: e === chosen,
                    outputs,
                });
            }
            return out;
        },
        /**
         * Show one source, as a press on its table row does.
         * @param {string} hrid
         * @returns {void}
         */
        /**
         * Show this source unless the player picked one here: the caller's own best (the Lookup's top transmute
         * route), so the two name the same input. No `onChange`.
         * @param {string|null} hrid
         */
        lead(hrid) {
            if (state.leadHrid === (hrid ?? null)) return;
            state.leadHrid = hrid ?? null;
            if (state.chosenHrid === null) renderSoon();
        },
        choose(hrid) {
            if (!sources.some((s) => s.hrid === hrid)) return;
            state.chosenHrid = hrid;
            render();
        },
        /**
         * The number wanted changed.
         * @param {number|null} books
         * @returns {void}
         */
        /**
         * @param {number|null} books
         * @param {{defer?: boolean}} [options] - `defer`: draw in a task of its own (the caller reads `figures()`,
         *   which needs no drawing, and draws its own page first)
         */
        update(books, { defer = false } = {}) {
            state.books = Number.isFinite(books) ? books : null;
            if (defer) renderSoon();
            else render();
        },
        refreshDefaults,
        prepare,
        /**
         * Stop watching: the section is gone or the feature is off.
         * @returns {void}
         */
        dispose() {
            clearTimeout(renderTimer);
            renderTimer = null;
            state.disposed = true;
            liveSections.delete(section);
            unwatchGoldRate?.();
            unwatchGoldRate = null;
        },
    };

    // The time line follows the gold rate setting while the section is open
    let unwatchGoldRate = config.onSettingChange?.(GOLD_RATE_SETTING, () => {
        if (!element.isConnected) section.dispose();
        else {
            inputsVersion++;
            render();
        }
    });

    applyOpen();
    // The box draws when its owner pushes the amount (the Lookup works the sources out in slices first): a draw here
    // would work every source out in the task that builds it
    if (state.ready) refreshDefaults(true, box ? 'none' : 'now');
    else {
        // The first section of the session: wait for the saved fold state before drawing anything
        (async () => {
            const open = await loadOpenPref(foldMode);
            // The keep list the start of each drop reads (cached per character; the Lookup loads it the same way)
            if (startMode === PLAYER_RULES.startMode) await loadKeepList();
            if (state.disposed) return;
            state.ready = true;
            if (!state.userToggled) state.open = open;
            applyOpen();
            refreshDefaults();
        })();
    }
    liveSections.add(section);
    if (!subscribed) {
        subscribed = true;
        onProfitPriceInputsChange(refreshLiveSections);
        for (const event of SETUP_EVENTS) dataManager.on?.(event, scheduleSetupRefresh);
    }
    return section;
}
