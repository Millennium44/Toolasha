/**
 * Bulk Sell Assistant
 *
 * Sells the whole inventory through the market one item at a time with one
 * game action per click. A Bulk Sell button in the marketplace tab bar (next
 * to Market History) shows/hides the floating control panel.
 * Start builds a queue of tradable inventory items —
 * optionally limited to one Toolasha custom inventory tab (children included);
 * for each item it navigates to its order book, decides between insta-selling
 * (ask supply exceeds bid demand, the front of the ask queue is older than
 * the configured threshold — the queue isn't moving —, the stack is under the
 * minimum listing value, or the ask−bid spread is under the configured
 * percentage) and posting a sell listing, then opens the matching modal with
 * the quantity prefilled.
 * Confirming (or closing) the modal advances to the next item automatically,
 * so after Start every sale is exactly one click — always in the same place.
 *
 * That click can be the game's own confirm button or the Confirm button on the
 * assistant's strip, which presses the game's for you so a long run never moves
 * the cursor. Both are the same sale: the strip's button only causes the press,
 * and the modal closing is still the one thing that advances the walk. So the
 * assistant does press the game's confirm button — but only for a press of
 * yours, only while the open modal is selling exactly the item, enhancement
 * level and quantity this step queued, and only once per step. One click of
 * yours is still one sale; it is no longer the game's button that has to
 * receive it.
 *
 * Confirm and Next occupy the strip's one primary slot — the button that would
 * otherwise sit idle between the two halves of every step — so a run is a
 * repeated click in one place rather than a press here, a press there. Skip
 * keeps its own slot beside it: sharing the primary slot would make an
 * impatient extra click skip an item that was one press from selling.
 *
 * An item the player already has listed, where another seller has since gone under that listing, comes with an offer
 * first: cancel the old listing, so that its units are posted together with the new ones. Every cancel and every
 * collect is one press on a button that names it (see `_offerCancel`); a timer never sends either.
 *
 * The same offer comes where the step would list at exactly the old listing's price and nobody stands behind it there:
 * one listing for all of them, at that price, in place of a second slot (see `joinListings`).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import {
    clampToBand,
    followedSellPrice,
    listingPastLowAsk,
    priceIncrement,
    usualPriceBounds,
} from '../../utils/market-values.js';
import {
    commitPriceInput,
    isPlayerPriceEdit,
    markSellSkipOverridden,
    setFormPrice,
    shownFormPrice,
} from '../../utils/marketplace-autofill.js';
import { listingAutoFillStrategy } from '../../utils/pricing-side-select.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import marketAPI from '../../api/marketplace.js';
import { loadConfig as loadTabConfig, findTab } from '../inventory/custom-tabs/custom-tabs-data.js';
import {
    fillKey,
    hasRuleTab,
    liveRules,
    marksOf,
    picksShown,
    tabSellSets,
} from '../inventory/custom-tabs/custom-tabs-rules.js';
import marketplaceShortcuts from './marketplace-shortcuts.js';
import { navigateToMarketplace, insertTabInOrder } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { MARKET_TAB_WATCH_SEL } from '../../utils/selectors.js';
import { createFloatingWidget } from '../../utils/floating-widget.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { styleGameButton, setButtonVariant } from '../../utils/game-look.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import {
    MAGNITUDE_SUFFIXES,
    gameDigitsSource,
    gameNumberSeparators,
    parseGameNumber,
    parseShorthandAmount,
    parseItemCount,
} from '../../utils/number-parser.js';
import { holdKey, collectHolds, collectHeldKeys } from './bulk-sell-holds.js';
import sellChoices from './bulk-sell-choices.js';
import {
    CanceledUnits,
    joinListings,
    listingSlots,
    ownRowAt,
    ownSellListings,
    uncollectedListings,
    undercutListings,
    withoutListings,
} from './bulk-sell-relist.js';
import { priceSlipHooks } from './price-slip-hooks.js';
import { getGameObject } from '../../utils/item-navigation.js';
import { showToast } from '../../utils/toast.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { calculateQueuedMaterialsForAction, unlimitedRowInputs } from '../../utils/material-calculator.js';
import {
    reservedElsewhere,
    ensureReservationsLoaded,
    reservationsReadable,
    reservationDetail,
} from '../../utils/inventory-reservations.js';
import { watchlistEntries } from '../inventory/watchlist.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import connectionState from '../../core/connection-state.js';
import { alchemyBeatsSelling } from './transmute-beats-selling.js';
import { beatsSellingHourText, measureItem } from './alchemy-hour-bound.js';
import { onServerNotice, SALE_REFUSAL_KEYS } from '../../utils/server-notices.js';
import { serverNow } from '../../core/server-clock.js';

/**
 * Whether the game has disabled a button. The vendor press goes through the React handler, which does not
 * look at `disabled`, so every press has to.
 * @param {HTMLButtonElement} button - The button
 * @returns {boolean}
 */
function isButtonDisabled(button) {
    return !!(
        button.disabled ||
        button.hasAttribute?.('disabled') ||
        button.getAttribute?.('aria-disabled') === 'true'
    );
}

/**
 * The coin total printed on the item menu's vendor button, whatever language the game is in: the first number,
 * with its magnitude letter if it carries one ("863K"). The words around it are never read.
 */
function vendorAmountPattern() {
    // Built per call from the game's own separators, so "399 996" (fr-FR) is read whole, not as 399
    return new RegExp(`${gameDigitsSource()}[kmbtq]?(?![a-z])`, 'i');
}

/**
 * Read a vendor-menu button's label without depending on its words.
 * @param {Element} button - A button in the item action menu
 * @returns {{amount: string, shape: string}|null} The printed total, and the label with that total blanked out
 *   (the part that changes when the button arms); null when the label has no number, so is not the vendor button
 */
function vendorLabel(button) {
    const text = String(button?.textContent ?? '').trim();
    const found = text.match(vendorAmountPattern());
    if (!found) return null;
    return { amount: found[0].replace(/[.,]+$/, ''), shape: text.replace(found[0], '#').toLowerCase() };
}

/**
 * Read a printed vendor total in the game's own number format ("4,56M" in de-DE, "4.56M" in en-US).
 * @param {string} amount - The figure from {@link vendorLabel}
 * @returns {{value: number, mantissa: number, places: number, abbreviated: boolean}} The total in coins, the
 *   printed number before its magnitude letter, how many decimal places it was printed with, and whether it
 *   carried a letter (so stands for a range, not a point). `value` is NaN when it is not a number
 */
function parseVendorAmount(amount) {
    const text = String(amount ?? '').trim();
    const letter = text.match(/[a-z]$/i)?.[0].toLowerCase() ?? '';
    const printed = letter ? text.slice(0, -1) : text;
    const { decimal } = gameNumberSeparators();
    const at = printed.lastIndexOf(decimal);
    const places = at >= 0 ? printed.length - at - 1 : 0;
    const mantissa = parseGameNumber(printed);
    const scale = letter ? MAGNITUDE_SUFFIXES[letter] : 1;
    return { value: scale ? mantissa * scale : NaN, mantissa, places, abbreviated: !!letter };
}

/** Bound on waiting for the vendor button to relabel after its arming click */
const VENDOR_ARM_WAIT_MS = 1000;
const VENDOR_ARM_POLL_MS = 50;
/**
 * How long the armed button must have stood before it is pressed. The game ignores a Confirm Sell For
 * that lands within a few tens of milliseconds of the arming click (measured on the test server
 * 2026-10-02: pressed 60 ms after arming, nothing sold; ~300 ms after, it sold every time)
 */
const VENDOR_CONFIRM_SETTLE_MS = 400;
/** How long after our confirm press a server refusal is still taken to be the answer to it */
const REFUSAL_WINDOW_MS = 10000;

const BUTTON_ID = 'mwi-bulk-sell-btn';
const CHIP_ID = 'mwi-bulk-sell-chip';
const PANEL_POSITION_KEY = 'bulkSellPanelPosition';
/** Whether the strip's full status line is folded out under the row */
const STATUS_EXPANDED_KEY = 'bulkSellStatusExpanded';
/** How wide the status line is held, whatever it currently says */
const STATUS_WIDTH = '340px';
/** The item's line at desktop width: the headline and the Auto / List / Now buttons beside it */
const LINE_WIDTH = '440px';
/** The per-item choice buttons, in order */
const CHOICE_BUTTONS = [
    ['auto', 'Auto', 'Decide by the rules'],
    ['list', 'List', 'Always post a sell listing for this item. Never below what the vendor pays.'],
    ['now', 'Now', 'Always sell this item to the buy orders. Never below the usual price floor.'],
];
/** The highest enhancement level a choice can be set for */
const MAX_CHOICE_LEVEL = 20;
/**
 * Every label the main button carries, so the shared widget can size it to the
 * widest of them once. This is the primary slot — Confirm and Next land here
 * so a run is one button, clicked repeatedly in one spot; Skip has its own
 * slot beside it precisely so it is never the thing an extra click lands on.
 */
const MAIN_LABELS = ['▶ Bulk Sell', '✔ Confirm', '▶ Next'];
/**
 * How long Retry waits after closing a stale modal or menu before it starts the step over, so the
 * close has landed before the item is opened again and a double press is absorbed by the wait
 */
const RETRY_DELAY_MS = 600;
/** Screen width at or under which the strip gives its status line a row of its own */
const NARROW_SCREEN_PX = 480;
/** The smallest tap target on a touch screen, as the reroll walk sizes its buttons */
const TOUCH_MIN_SIZE = '32px';
/**
 * Skip reasons where the step itself was refused on its merits: starting it over would only be
 * refused again, so Retry is not offered for them
 */
const NOT_RETRYABLE_NOTES = ['locked', 'favorite', 'held', 'no longer in inventory'];
/** The source that is not a tab: whatever the Watchlist is currently tracking */
const WATCHLIST_SOURCE = 'watchlist';

/**
 * The rules the assistant decides by, editable from its own panel.
 *
 * They live in the settings the decision already reads rather than in a copy,
 * so the panel and the settings page can never disagree. Here because the
 * moment you want to change one of these is the moment you are watching it make
 * the wrong call — not the moment you are reading the settings page.
 */
const TUNABLES = [
    {
        key: 'market_bulkSellMinListingValue',
        fallback: 1500000,
        label: 'Insta-sell stacks under',
        suffix: 'coins',
        coins: true,
        title: 'Stacks worth less than this (count × listing price) are insta-sold rather than using up a listing slot. 0 turns the rule off.',
    },
    {
        key: 'market_bulkSellSupplyRatio',
        fallback: 1,
        label: 'Insta-sell when supply beats demand by',
        suffix: '×',
        title: 'Insta-sell when sell-order supply exceeds buy-order demand times this. 1 = whenever sellers outnumber buyers; 0 turns the rule off.',
    },
    {
        key: 'market_bulkSellQueueDays',
        fallback: 2,
        label: 'Insta-sell when the front ask is older than',
        suffix: 'days',
        title: 'A sell queue whose front listing has waited this long is not moving, so joining it would not sell either. 0 turns the rule off.',
    },
    {
        key: 'market_bulkSellMaxSpreadPct',
        fallback: 0,
        label: 'Insta-sell when the spread is under',
        suffix: '%',
        title: 'When the listing price and the best bid are within this percentage of each other, a listing earns only a sliver over selling instantly — not worth the slot and the wait. 0 turns the rule off.',
    },
    {
        key: 'market_bulkSellMinPatientPremium',
        fallback: 0,
        label: 'Insta-sell when a listing earns under',
        suffix: 'coins',
        coins: true,
        title: 'The same idea in coins: what the whole stack would earn by waiting in the queue instead of selling instantly — (listing price − bid) × count, after market tax. Under this amount, insta-sell. 0 turns the rule off.',
    },
];
const MS_PER_DAY = 86400000;

/**
 * Whether an order form's price control shows a price. The sleeping control abbreviates ("4.03M"), so that text
 * stands for any price within its last shown digit.
 * @param {HTMLElement} modal - Modal container element
 * @param {number} price - The price looked for
 * @returns {boolean}
 */
function formShows(modal, price) {
    const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
    const input = row?.querySelector('input');
    const text = input ? input.value : row?.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.textContent;
    const shown = shownFormPrice(modal);
    const short = /(?:\.(\d+))?\s*([KMBT])/i.exec(text || '');
    if (!short) return shown === price;
    const unit = 1000 ** ('KMBT'.indexOf(short[2].toUpperCase()) + 1) / 10 ** (short[1]?.length || 0);
    return Math.abs(shown - price) < unit;
}

/**
 * Whether an event is the player pressing the game's own best price in a sell form. Toolasha's presses of it are
 * not trusted events.
 * @param {Event} event - An event caught on the form
 * @returns {boolean}
 */
function isBestPricePress(event) {
    return (
        event.type === 'click' &&
        event.isTrusted &&
        Boolean(event.target?.closest?.('[class*="MarketplacePanel_bestPrice"]'))
    );
}

/**
 * Whether the form's price control has only a shortened figure to read.
 * @param {HTMLElement} modal - Modal container element
 * @returns {boolean}
 */
function priceIsAbbreviated(modal) {
    const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
    if (!row || row.querySelector('input')) return false;
    return /[KMBT]/i.test(row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.textContent || '');
}

/**
 * Wake a price control that shows its price abbreviated, so the exact one can be read.
 * @param {HTMLElement} modal - Modal container element
 */
function wakeAbbreviatedPrice(modal) {
    const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
    if (!row || row.querySelector('input')) return;
    const display = row.querySelector('div[class*="MarketplacePanel_priceDisplay"]');
    if (/[KMBT]/i.test(display?.textContent || '')) display.click();
}

/** How long a Confirm waits for the price field to give its exact figure, and how often it looks */
const EXACT_PRICE_WAIT_MS = 500;
const EXACT_PRICE_POLL_MS = 50;

/** Said of a listing that pays less than the vendor while its offer is far below the usual price */
const BELOW_VENDOR = 'the lowest sell offer, after tax, is below what the vendor pays';

/**
 * What the game's confirming button in a sell modal says. Matched only after
 * the class check misses — a wrong button here is a sale of the wrong thing,
 * so the list is the exact labels rather than anything fuzzy.
 */
/**
 * The label on the game's own confirm button inside a sell modal.
 *
 * Read off the game's bundle rather than guessed: its string table defines
 * `sellNow:"Sell Now"`, `postSellOrder:"Post Sell Order"`,
 * `sellListing:"Sell Listing"`, `postSellListing:"Post Sell Listing"` (and the
 * four buy equivalents, which cannot appear here because the modal's header is
 * checked for a sell form first). The two `post…` strings are what the button
 * actually says, and neither was in this list — so the strip's Confirm found no
 * button and refused every time, which is what "the Confirm button isn't
 * working" turned out to be.
 *
 * These are localised. A client running in another language shows a translated
 * label, no entry here matches, and the press refuses with "the modal's own
 * confirm button was not found" — it fails closed and says so, and the game's
 * own button still works. The game exposes no i18next global to translate
 * through, so matching the English strings is the most that can be done from
 * here; `Button_sell` is tried first precisely because a class survives
 * translation.
 */
const CONFIRM_LABELS = [
    'post sell order',
    'post sell listing',
    'sell now',
    'sell listing',
    'sell',
    'post',
    'post listing',
    'list',
    'confirm',
];

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;

/**
 * Whether the loadout hold list was looked at at all.
 *
 * With Loadout Snapshot switched off nothing ever fills the snapshot store, so
 * `getAllSnapshots()` reports nothing and the hold list comes back empty — which
 * from the strip is indistinguishable from a character who has no loadouts. The
 * two are different facts and the second one is a comparison that never ran, so
 * the strip is told which it is looking at rather than left to imply the wrong
 * one by saying a count.
 *
 * @returns {boolean} True when the loadout store is one the hold list can read
 */
export function loadoutsChecked() {
    try {
        return config.getSetting('loadoutSnapshot') === true;
    } catch {
        return false;
    }
}

/**
 * Whether items marked Favorite in the game are held back from selling.
 * Read at sell time, not at init, so the setting applies without a reload.
 * @returns {boolean}
 */
export function favoritesHeld() {
    try {
        return Boolean(config.getSetting('market_bulkSellHoldFavorites'));
    } catch {
        return true;
    }
}

/**
 * The ledger owner the Sell Queue claims its stock under. Stock queued for sale is stock the player means to
 * sell, so it is the one claim a bulk sell must not hold back.
 */
const SELL_QUEUE_OWNER = 'sellQueue';

/**
 * Units of one item at one level that queued actions will consume or the player has reserved, and so must
 * not be offered for sale. Read from the same two sources the shopping list uses: the action queue's inputs
 * (`calculateQueuedMaterialsForAction`, an enhanced upgrade input keyed `hrid@level`) and the reservation
 * ledger (every owner but the Sell Queue's, and nothing at all while the ledger setting is off).
 *
 * The two are added. A queued craft does not say what it is for: it may be a plan's own step, or the same craft
 * queued for something else, and then both lots are needed. Keeping a lot twice only leaves it unsold.
 *
 * A source that cannot be read claims nothing: the stack is offered as it was before this check existed,
 * the way an unreadable hold provider is treated, rather than the sell queue stopping.
 *
 * @param {string} itemHrid - Item
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {Map<string, number>|null} [queued] - A queue map already read, to avoid reading it per stack
 * @returns {number} Units to keep back
 */
export function unitsKeptForPlans(itemHrid, enhancementLevel = 0, queued = null) {
    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    const key = level > 0 ? `${itemHrid}@${level}` : itemHrid;
    let claim = 0;
    if (unlimitedRowInputs().has(key)) return Number.MAX_SAFE_INTEGER;
    try {
        const map = queued || calculateQueuedMaterialsForAction(null);
        claim += map.get(key) || 0;
    } catch (error) {
        console.error('[BulkSellAssistant] Reading the action queue failed; nothing held back for it:', error);
    }
    try {
        claim += reservedElsewhere(itemHrid, level, { excludeOwner: SELL_QUEUE_OWNER });
    } catch (error) {
        console.error('[BulkSellAssistant] Reading reservations failed; nothing held back for them:', error);
    }
    return Math.max(0, Math.floor(claim));
}

/** What an unlimited queued row's inputs are said to be kept for */
const UNLIMITED_WORDS = 'queued actions or reservations';
/** Holders named in one place, and items named for each, before "and N more" */
const NAMED_AT_MOST = 3;
/** Past this a plan's name is cut: a task walk lists every one of its tasks */
const PLAN_NAME_LENGTH = 60;

/** What an owner is called when its claim carries no label */
const UNLABELED_HOLDERS = [
    ['goal:', 'a goal'],
    ['craftingPlan:', 'a crafting plan'],
    ['taskWalk:', 'a task walk'],
    ['budgetCalculator', 'the budget calculator'],
    ['missingMats', 'the missing materials panel'],
];

/**
 * A reservation's owner, as it reads after "kept for". The ledger answers the owner id where there is no label.
 * @param {{ownerId: string, label: string}} claim - One of `reservationDetail(...).byOwner`
 * @returns {string} e.g. `your goal Sinister Cape +10`
 */
function holderPhrase({ ownerId, label }) {
    if (!label || label === ownerId) {
        return UNLABELED_HOLDERS.find(([prefix]) => String(ownerId).startsWith(prefix))?.[1] || 'a reservation';
    }
    if (label === 'Budget calculator') return 'the budget calculator';
    if (label === 'Missing materials panel') return 'the missing materials panel';
    const cut = (name) => (name.length > PLAN_NAME_LENGTH ? `${name.slice(0, PLAN_NAME_LENGTH).trimEnd()}…` : name);
    const [, kind, name] = /^(Goal|Crafting plan|Task walk): (.+)$/.exec(label) || [];
    if (kind === 'Crafting plan') return `your crafting plan for ${cut(name)}`;
    if (kind === 'Task walk') return `your task walk for ${cut(name)}`;
    if (kind === 'Goal') {
        // The goal planner titles an item goal "Own X" and a coin goal "Have N coins"
        if (name.startsWith('Have ')) return `your goal to have ${cut(name.slice(5))}`;
        return `your goal ${cut(name.replace(/^Own /, ''))}`;
    }
    return cut(label);
}

/**
 * The reservations behind {@link unitsKeptForPlans}' ledger half, by name. For wording only.
 * @param {string} itemHrid - Item
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {{units: number, holders: Array<string>}} Nothing while the ledger is off or cannot be read
 */
function plansClaiming(itemHrid, enhancementLevel = 0) {
    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    try {
        const { total, byOwner } = reservationDetail(itemHrid, level, { excludeOwner: SELL_QUEUE_OWNER });
        return { units: Math.max(0, Math.floor(total)), holders: [...new Set(byOwner.map(holderPhrase))] };
    } catch (error) {
        console.error('[BulkSellAssistant] Reading who reserved an item failed:', error);
        return { units: 0, holders: [] };
    }
}

/** The first few of a list and how many more there are */
function capped(list) {
    return { shown: list.slice(0, NAMED_AT_MOST), more: Math.max(0, list.length - NAMED_AT_MOST) };
}

/** "a", "a and b", "a, b and c", or the first three "and N more" */
function listed(parts) {
    const { shown, more } = capped(parts);
    if (more) return `${shown.join(', ')} and ${more} more`;
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0] || '';
}

/**
 * Every piece of gear saved into a loadout, as hold keys.
 *
 * A loadout is a claim on an item: you are still using it, just not right now.
 * Selling one is not merely a mistake, it is a mistake you find out about the
 * next time you switch to that loadout and it is not there.
 *
 * Keyed by item and enhancement level, so a +10 in a loadout does not protect
 * the +0 you keep for melting.
 *
 * @returns {Array<string>} Hold keys
 */
export function loadoutHoldKeys() {
    return loadoutHolds().map((hold) => hold.key);
}

/**
 * Everything saved into a loadout that must not be sold, with the loadout it came from.
 *
 * Gear is held at the level the loadout names. Food and drinks are held by hrid (they carry no
 * enhancement level). Hrids in the loadout's food and drink slots are full hrids; empty slots are skipped.
 *
 * @returns {Array<{key: string, loadout: string}>} Hold key and loadout name (empty when unnamed)
 */
export function loadoutHolds() {
    const holds = [];
    if (!loadoutsChecked()) return holds;
    const store = loadoutSnapshot() || bundledLoadoutSnapshot;
    for (const snapshot of store.getAllSnapshots?.() || []) {
        const loadout = typeof snapshot?.name === 'string' ? snapshot.name : '';
        const add = (hrid, level) => holds.push({ key: holdKey(hrid, level), loadout });
        // Both the stored level and the resolved one are protected: a "highest
        // owned" loadout will wear the best copy owned now (the resolved key),
        // but the copy the snapshot was saved with may still be in the bags —
        // and a hold list that guards the wrong one lets the equipped copy sell
        for (const piece of snapshot.equipment || []) {
            if (piece?.itemHrid) add(piece.itemHrid, piece.enhancementLevel);
        }
        // Food and drinks the loadout brings into a fight: the next switch to it needs them in the bags
        for (const slot of [...(snapshot.food || []), ...(snapshot.drinks || [])]) {
            if (slot?.itemHrid) add(slot.itemHrid, 0);
        }
        for (const piece of store.resolveEquipment?.(snapshot) || []) {
            if (piece?.itemHrid) add(piece.itemHrid, piece.enhancementLevel);
        }
    }
    return holds;
}

/**
 * The enhancement level an item tile or item menu shows, 0 when it shows none. The game renders the
 * level span in a menu header whether or not the item is enhanced, empty for +0, so its presence alone
 * says nothing.
 * @param {Element} root
 * @returns {number}
 */
function shownEnhancementLevel(root) {
    const text = root?.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '';
    const match = text.match(/\+\s*(\d+)/);
    return match ? parseInt(match[1], 10) : 0;
}

/** Shown beside an insta-sell whose price is above the item's tradable range maximum */
/** How long after the sell modal closes the stack is still watched for the sale's inventory update */
const AFTER_CLOSE_WATCH_MS = 1500;
/** How long after a pressed confirm's form closes the bag has to fall before the sale counts as not made */
const SALE_ANSWER_WAIT_MS = 8000;
/** A press that would go out later than this after the player's own click is handed back instead */
const PRESS_MAX_LAG_MS = 100;
/** How long after the main button's meaning changed a press on it still counts as one for what it said before */
const RELIST_DEAD_MS = 600;
/** How long after the price moved under an open form a press may still have been made on the old one */
const REPRICE_READ_MS = 600;
/** How old the last book of an item may be to go by when the game sends none for its page, being open already */
const REUSED_BOOK_MAX_AGE_MS = 60 * 1000;
/** How long after an item was skipped for want of its order book that book still opens it, as on a slow page */
const LATE_BOOK_MS = 15 * 1000;
/** How far, in percent, an open form follows a drop in price without a press */
const FOLLOW_DOWN_PCT = 5;
/** How long a cancel or a collect waits for the game's answer before the strip says there was none */
const RELIST_ANSWER_WAIT_MS = 8000;
/** How long units that came back are awaited in the bag, and how long of that a newer order book is */
const RELIST_ARRIVE_WAIT_MS = 3000;
const RELIST_BOOK_WAIT_MS = 1000;
const RELIST_POLL_MS = 100;
/** A listing is not canceled on prices older than this */
const RELIST_BOOK_MAX_AGE_MS = 5 * 60 * 1000;
/** To join a listing the book has to be this new: anyone who has come in behind it since would lose it the place */
const RELIST_JOIN_BOOK_MAX_AGE_MS = 30 * 1000;
const ABOVE_BAND_WARNING = 'bid above the tradable range: the game may refuse it';

/**
 * A price as the strip says it: the shortest short form that is the exact figure, else every digit, so a step of one
 * price is never rounded out of sight.
 * @param {number} price
 * @returns {string}
 */
function stripPrice(price) {
    const whole = Math.round(price);
    for (const decimals of [1, 2, 3]) {
        const short = formatKMB(whole, decimals);
        if (Math.round(parseItemCount(short, NaN)) === whole) return short;
    }
    return formatWithSeparator(whole);
}

/** What a press on an older listing is about: another listing, or other units or price of it, is another question */
const askKey = (listing) => [listing?.id, listing?.units, listing?.items, listing?.price, listing?.join].join();

/**
 * A fragment of the status line as a sentence: first letter up, a full stop on the end.
 * @param {string} text - A fragment such as a reason or a refusal
 * @returns {string} The sentence, or '' for an empty fragment
 */
function sentence(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return '';
    const upper = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    return /[.!?…]$/.test(upper) ? upper : `${upper}.`;
}

class BulkSellAssistant {
    constructor() {
        this.isInitialized = false;
        this.watcher = null;
        this.chip = null;
        this.state = 'idle'; // idle | preparing | relisting | awaiting_confirm | awaiting_next | done
        this.queue = [];
        this.index = 0;
        this.current = null;
        this.decision = null;
        this.statusNote = '';
        /** What the idle and done states add under their headline (the held-back summary); '' for none */
        this.statusDetail = '';
        this.bookHandler = null;
        this.modalUnregister = null;
        this.bookTimeout = null;
        this.advanceTimeout = null;
        /** The wait between Retry closing a stale modal and starting the step over */
        this.retryTimeout = null;
        this.modalPoll = null;
        this.selectedTabId = 'all';
        this.panelPosition = null;
        /**
         * Other scripts' claims on inventory: name -> () => iterable of hold
         * keys. Kept deliberately ignorant of why anything is held — stock
         * waiting to be relisted, a crafting reserve, a gift — so nothing about
         * the reason has to live in here.
         */
        this.holdProviders = new Map();
        /** The sell form and the quantity the player last typed into it, or null */
        this._typedQuantity = null;
        /** name -> the `onPost` of a provider that asked to be told of posts */
        this.postListeners = new Map();
        /** Takes back what was last announced; null when nothing can be */
        this._retractPost = null;
        /** Item quantity held back, not stack count — a stack of 900 held back is 900, not 1 */
        this.heldCount = 0;
        /** The part of `heldCount` that named reservations account for, and each holder's item names */
        this.heldPlans = { units: 0, holders: new Map() };
        /** Of those, units held because an unlimited queue row consumes the item */
        this.heldUnlimited = 0;
        /** Whether the last queue build could read the loadout store at all */
        this.loadoutsChecked = true;
        /** Enhanced gear quantity the watchlist source declined to sweep up (item count, not stack count) */
        this.enhancedSkipped = 0;
        /** Loadout names (up to a few) behind the stacks held back by the last queue build */
        this.heldLoadouts = [];
        /** Favorite item quantity left out of the queue — marked Favorite in the game (item count, not stack count) */
        this.favoriteSkipped = 0;
        /** Locked item quantity left out of the queue — the game refuses to sell these (item count, not stack count) */
        this.lockedSkipped = 0;
        /** Names the player skipped because an alchemy action beats selling them, in the order skipped, for the end summary */
        this.keptToTransmute = [];
        /** The transmute hint worked out for the current step: {key, at, text} */
        this._transmuteHintMemo = null;
        this._hasTabs = false;
        this._tabPrefLoaded = false;
        /** The read of the remembered tab while it is under way, shared by all that has to wait for it */
        this._prefRead = null;
        /** Bumped by every pick (the picker or a tab's button), so an older read never overwrites a newer pick */
        this._selectionSeq = 0;
        /** Bumped by every picker fill, so only the newest one draws */
        this._populateSeq = 0;
        /** Gives the inventory tabs as the player holds them, edits not yet written included; see setTabConfigSource */
        this._tabSource = null;
        /** Told when the assistant starts or stops running, so a tab header can add or drop its button */
        this._readyListeners = new Set();
        /** Set while `_start()` builds its queue: a run under way before `state` says so. Its own object per run */
        this._building = null;
        /** Listing forms whose price the player set themselves: never written over, never refused */
        this._playerPricedForms = new WeakSet();
        /** Watches the open listing form of a step that passes over a low offer */
        this._listingHold = null;
        /** The step, by `_opSeq`, whose player asked for the skipped offer back */
        this._overrideSeq = null;
        this._overrideButton = null;
        /** A Confirm held while the price field wakes, and whether the press going on has had its wait */
        this._priceWait = null;
        this._priceWaited = false;
        this.toggleBtn = null;
        this.panelVisible = false;
        this.rulesOpen = false;
        this._ruleWatchOffs = [];
        /**
         * Whether the whole status line is folded out under the row. The strip
         * sits over the game, so one line stays the default; this remembers a
         * choice to see all of it the way the panel's other preferences are
         * remembered.
         */
        this.statusExpanded = false;
        /**
         * The queue step the strip's Confirm was pressed for, so a second press
         * of the same step does nothing. The index is part of it, so advancing
         * re-arms the button without anything having to reset this.
         */
        this._confirmedStep = null;
        /** Unsubscribe for the server-refusal watch of the step just pressed */
        this._refusalUnsub = null;
        /** Stops the passive watch for the player's own click on the sell modal's confirm button */
        this._nativeConfirmStop = null;
        this._refusalTimer = null;
        /**
         * Whether an order book has been opened since the player's last click
         * on the strip. That navigation is the click's one game action, so a
         * skip after it has to wait for Next rather than open another book.
         */
        this._navigatedSinceClick = false;
        // Bumped whenever a step's transient state is cleared (Stop, Skip, next step, teardown): openers,
        // quantity fills and their timeouts started under an older value are dead and must do nothing.
        this._opSeq = 0;
        /** Why the last Confirm press was refused, shown on the strip */
        this.confirmNote = '';
        /**
         * Units of the current step left over after a sale made in the game's own modal. While set, the
         * strip offers to sell the step again instead of moving on.
         */
        this._sellAgain = 0;
        /** The short watch for a sale the inventory reports after the modal already closed */
        this._afterCloseWatch = null;
        /** The order book the current step's decision was made on, kept to re-walk it if the stack changes */
        this._book = null;
        /** A step being re-opened for a new choice, for the headline */
        this._changingChoice = false;
        /** Whether Clear (every item's choice) is waiting for its confirm */
        this._clearAsked = false;
        this._clearNote = '';
        /** The choice the step's decision was made under */
        this._decidedFor = null;
        /** The price the listing form holds, where it differs from the decision it was read for */
        this._formPrice = null;
        this._decidedFor = null;
        this._unwatchChoices = null;
        /**
         * What the `relisting` state is on: `phase` is 'cancel' (offered), 'canceling', 'collect' (offered),
         * 'collecting', 'arriving' (units on their way to the bag) or 'price' (the book is older than the cancel)
         */
        this._relist = null;
        /** Units of canceled listings not posted again yet. Not a step's: Skip, Stop and Retry leave it */
        this._canceled = new CanceledUnits((itemHrid, level) => this._bagCount(itemHrid, level));
        /** Whether a listing of the step's item ended, or sold in part, since the order book in hand was sent */
        this._bookStale = false;
        /** When a sell listing of the player's last ended or sold in part, by `holdKey`: no older book is a price */
        this._listingMovedAt = new Map();
        /** When the order book of the step in hand came in */
        this._bookAt = 0;
        /** Whether that book is one from before the step (see `_onNoBook`) */
        this._bookReused = false;
        /** Until when an order book still opens the step that was skipped for want of one */
        this._lateBookUntil = 0;
        /** Until when a press on the main button is taken for one meant for its last label */
        this._mainHeldUntil = 0;
        this._mainHoldTimer = null;
        /** What a press on the main button did when the strip was last drawn (see `_noteMain`) */
        this._mainDid = null;
        /** The last thing it did, whatever dead moments came since */
        this._mainDidLast = '';
        /** Whether the player's own press asked for the next thing the main button will do (see `_noteMain`) */
        this._mainAsked = false;
        /** Until when no button of the strip takes a press: what stands under the finger may have changed */
        this._stripHeldUntil = 0;
        this._relistTimer = null;
        this._relistNoticeOff = null;
        this._leaveButton = null;
        this._listingsHandler = null;
        /** A step whose form was closed with units of a canceled listing still to post */
        this._notPosted = false;
        /** The step, by `_opSeq`, that was told its canceled units are not in the bag yet */
        this._missingToldSeq = null;
        /** The step that was held for a changed count, and the canceled units that were in the bag by then */
        this._countHeld = null;
        /** The price the strip last named, by step, and when it last went down */
        this._priceShown = null;
        this._droppedAt = 0;
        /** When the market last raised this step's price, and whether a press was already held for that */
        this._raisedAt = 0;
        this._raiseHeld = false;
        /**
         * What a drop is measured from: `price` is what the form opened at, or what a press went to since, and goes
         * up again with the market as far as `open`, the opening price. `asks` are the offers it was decided on, once
         * the choice was changed. Null until there was a price
         */
        this._agreed = null;
        /** Whether the step was decided on those because the present offers are too far under them */
        this._keptFar = false;
        /** An offer too far under that to follow by itself: its price, and what the step would list at */
        this._farOffer = null;
        /** Whether this step's press was already held for an older listing its price went under */
        this._strandTold = false;
        /** Places in the queue left unsold because every listing slot was taken */
        this._slotless = new Set();
        /** Places in the queue that were skipped, or whose form was closed with nothing sold */
        this._skippedSteps = new Set();
        /** Places in the queue of which something was sold, whatever became of the rest */
        this._soldSteps = new Set();
    }

    /**
     * What was left out of the queue and why.
     *
     * Counted and said rather than silently dropped: an item missing from a sell
     * run with no explanation is indistinguishable from a bug, and one of these
     * reasons — gear that is in a loadout — is the difference between a tidy
     * inventory and a loadout that stops working.
     *
     * @param {Object} [options] - `bare: true` for a sentence of its own
     * @returns {string}
     */
    _skipNote({ bare = false } = {}) {
        const parts = [];
        // Units a named plan keeps are said by name below, not counted here a second time
        const unnamed = this.heldCount - this.heldPlans.units;
        if (unnamed > 0) {
            const held = formatWithSeparator(unnamed);
            // "in a loadout" is only one of the reasons when loadouts were among
            // the things looked at
            const names = this.heldLoadouts.length ? `: ${this.heldLoadouts.join(', ')}` : '';
            const unlimited = this.heldUnlimited > 0 ? '; an unlimited queued action keeps its inputs whole' : '';
            parts.push(
                this.loadoutsChecked
                    ? `${held} held back (used by a loadout${names}, or claimed elsewhere${unlimited})`
                    : `${held} held back (claimed elsewhere${unlimited})`
            );
        }
        if (this.heldPlans.holders.size) parts.push(this._heldForPlansNote());
        // Said even though it is not a count: silence here, and a bare "0 held
        // back", both read as "nothing needed holding" when the truth is that
        // nothing was looked at, and the gear at risk is exactly the gear a
        // loadout is wearing
        if (!this.loadoutsChecked) parts.push('loadouts not checked (Loadout Snapshot is off)');
        if (this.enhancedSkipped > 0) {
            parts.push(
                `${formatWithSeparator(this.enhancedSkipped)} enhanced item${this.enhancedSkipped === 1 ? '' : 's'} skipped`
            );
        }
        if (this.favoriteSkipped > 0) {
            parts.push(`${formatWithSeparator(this.favoriteSkipped)} held: Favorite`);
        }
        if (this.lockedSkipped > 0) {
            parts.push(
                `${formatWithSeparator(this.lockedSkipped)} locked item${this.lockedSkipped === 1 ? '' : 's'} skipped`
            );
        }
        if (this.keptToTransmute.length > 0) parts.push(`Kept for alchemy: ${this.keptToTransmute.join(', ')}`);
        if (!parts.length) return '';
        return bare ? parts.join(' · ') : ` (${parts.join(', ')})`;
    }

    /**
     * The hint for the current step when transmuting, coinifying or decomposing beats selling it: the tooltip's own
     * figure, for a +0 item
     * only. Memoized per step for a short while, since the strip redraws often and the figure moves with prices.
     * @returns {string} The line, or '' for none
     */
    _transmuteHint() {
        if (!this.current || !config.getSetting('market_bulkSellTransmuteHint')) return '';
        if ((this.current.enhancementLevel || 0) !== 0) return '';
        if (this.state !== 'preparing' && this.state !== 'awaiting_confirm') return '';
        const key = this._stepKey();
        const memo = this._transmuteHintMemo;
        if (memo && memo.key === key && Date.now() - memo.at < 15_000) return memo.text;
        let text = '';
        try {
            const found = alchemyBeatsSelling(this.current.itemHrid);
            if (found) text = beatsSellingHourText(this.current.itemHrid, found);
        } catch (error) {
            console.error('[BulkSellAssistant] Transmute hint failed:', error);
        }
        this._transmuteHintMemo = { key, at: Date.now(), text };
        if (text) this._measureHinted(this.current.itemHrid, key);
        return text;
    }

    /**
     * Look up the volume of the item the hint is about, and redraw the step once it is known.
     * @param {string} itemHrid
     * @param {string} key - The step the hint is for
     */
    async _measureHinted(itemHrid, key) {
        try {
            if (!(await measureItem(itemHrid))) return;
            if (!this.current || this._stepKey() !== key) return;
            this._transmuteHintMemo = null;
            this._render();
        } catch (error) {
            console.error('[BulkSellAssistant] Measuring volume failed:', error);
        }
    }

    /** Skip was pressed while the hint was up: remember the item for the end summary, once per name */
    _noteKeptToTransmute() {
        if (!this._transmuteHint()) return;
        const name = this.current?.name || this.current?.itemHrid;
        if (name && !this.keptToTransmute.includes(name)) this.keptToTransmute.push(name);
    }

    /**
     * What the Watchlist is tracking, as the same key set a tab produces.
     *
     * Plain hrids: the watchlist tracks an item rather than an item at an
     * enhancement level, so every level of a tracked item is in scope — which
     * is what "sell what I am watching" means.
     *
     * @returns {Set<string>} Hrids
     */
    _watchlistItems() {
        try {
            // `hrid`, which is what a watchlist entry calls it. Reading
            // `itemHrid` — what an inventory item calls it — produced a set of
            // undefined, an empty source, and "no tradable items" against a
            // list of seventy.
            return new Set(watchlistEntries().map((entry) => entry.hrid));
        } catch (error) {
            console.error('[BulkSellAssistant] Reading the watchlist failed:', error);
            return new Set();
        }
    }

    /** Character-scoped storage key for the remembered tab selection */
    _tabPrefKey() {
        const charId = dataManager.getCurrentCharacterId();
        return charId ? `${charId}_bulkSell_lastTab` : null;
    }

    /**
     * Tells a caller that a hold may name a number: `{ key, units }` holds that many copies and leaves the rest to
     * be sold. An assistant without this reads strings only and ignores anything else, so a caller gives objects
     * only when this is `true`.
     * @type {boolean}
     */
    holdsUnits = true;

    /**
     * Tells a caller that `addHoldProvider` takes `onPost`: it is told of every post of an item it holds by number.
     * @type {boolean}
     */
    announcesPosts = true;

    /**
     * Register a claim on inventory, so those items are skipped by the sell
     * queue. The assistant never learns why — a caller supplies keys and takes
     * them away again when the claim ends.
     *
     *     const release = Toolasha.Market.bulkSellAssistant.addHoldProvider(
     *         'my-script',
     *         () => ['/items/cheese', { key: '/items/cheese_sword+3', units: 2 }]
     *     );
     *
     * @param {string} name - Identifies the caller, and reports its errors
     * @param {Function} provide - Returns an iterable of hold keys (the whole item) or `{ key, units }` (that
     *   many copies, on top of what queued actions and reservations keep). Called afresh each time a queue is
     *   built and again at a step's presses, so it can change during a run
     * @param {Object} [options]
     * @param {Function} [options.onPost] - Called, inside the press and before the game's button, with
     *   `{ itemHrid, enhancementLevel, units, price, side, replaces }` for a sell order about to be posted from the
     *   copies this caller does not hold: `price` is what the form holds (null when it cannot be read exactly),
     *   `side` is 'list' or 'sellNow', `replaces` the ids of canceled listings whose units may be among these. Only
     *   for an item it holds by number. If it throws, nothing is posted; an error with a `holdReason` string is a
     *   refusal, and that text is shown to the player. It may return a function, called when the post is known not
     *   to have gone through. It is not called back for a post nothing is known about. A post is made only with the
     *   exact price, and takes held copies only with a quantity the player typed
     * @returns {Function} Removes the provider
     */
    addHoldProvider(name, provide, { onPost } = {}) {
        if (typeof provide !== 'function') {
            throw new TypeError('addHoldProvider needs a function returning the keys to hold');
        }
        const id = String(name || 'anonymous');
        this.holdProviders.set(id, provide);
        if (typeof onPost === 'function') this.postListeners.set(id, onPost);
        else this.postListeners.delete(id);
        return () => this.removeHoldProvider(id);
    }

    /**
     * @param {string} name - The name it was registered under
     * @returns {boolean} Whether anything was removed
     */
    removeHoldProvider(name) {
        this.postListeners.delete(String(name));
        return this.holdProviders.delete(String(name));
    }

    /** The keys currently claimed, for a caller checking its own work */
    heldKeys() {
        return [...collectHeldKeys(this.holdProviders)];
    }

    /**
     * Let the inventory tabs panel give its tab config as it holds it. Its saves are written a few seconds late,
     * so a read of storage can miss an item just taken out of a tab and sell it.
     * @param {Function} source - Returns `{characterId, config, why}`; `why` says why a run must not trust it yet
     * @returns {Function} Removes the source
     */
    setTabConfigSource(source) {
        this._tabSource = source;
        return () => {
            if (this._tabSource === source) this._tabSource = null;
        };
    }

    /**
     * @param {Function} listener - Called with whether the assistant is running, each time that changes
     * @returns {Function} Removes the listener
     */
    onReadyChange(listener) {
        this._readyListeners.add(listener);
        return () => this._readyListeners.delete(listener);
    }

    _notifyReady() {
        const ready = this.isReady();
        for (const listener of this._readyListeners) {
            try {
                listener(ready);
            } catch (error) {
                console.error('[BulkSellAssistant] A ready listener failed:', error);
            }
        }
    }

    /** @returns {boolean} Whether the feature is on and set up */
    isReady() {
        return Boolean(this.isInitialized && this.bookHandler && config.getSetting('market_bulkSellAssistant'));
    }

    /** @returns {Object|null} The panel's tab config, when it holds the current character's */
    _liveTabConfig() {
        const held = this._tabSource?.();
        if (!held?.config?.tabs || held.characterId !== dataManager.getCurrentCharacterId()) return null;
        return held.config;
    }

    /** @returns {string|null} Why the panel's tabs cannot decide what is sold right now, or null */
    _tabsRefusal() {
        return this._liveTabConfig() ? this._tabSource().why || null : null;
    }

    /** The tab config: the panel's copy when there is one, else the stored one */
    async _readTabConfig() {
        return this._liveTabConfig() ?? (await loadTabConfig(dataManager.getCurrentCharacterId()));
    }

    /**
     * What a run on a tab sells from: the tab's items (child tabs included), less those of any tab above it. A tab
     * that fills by mark holds what its rule names, both as the tabs are drawn and by the live rules.
     * @returns {{tab: Object, tabItems: Set<string>, aboveItems: Set<string>}|null} Null when there is no such tab
     */
    _tabFilter(tabConfig, tabId) {
        const source = this._tabSource?.();
        return tabSellSets(tabConfig, tabId, {
            drawn: source?.characterId === dataManager.getCurrentCharacterId() ? source.drawnRules : undefined,
            live: liveRules(),
            topTabPriority: config.getSetting('inventoryTabs_topTabPriority'),
        });
    }

    /**
     * Whether the current step's item has left the tab this run sells from, as it stands now: a mark gone or moved,
     * or the tab changed. Only with a tab that fills by mark; without one a run keeps the queue Start built.
     * @returns {boolean}
     */
    _hasLeftTab() {
        const run = this._runTab;
        if (!run || !this.current) return false;
        const tabConfig = this._liveTabConfig() ?? run.config;
        if (!run.ruled && !hasRuleTab(tabConfig.tabs)) return false;
        const filter = this._tabFilter(tabConfig, run.tabId);
        if (!filter || fillKey(filter.tab) !== run.rule) return true;
        const key = holdKey(this.current.itemHrid, this.current.enhancementLevel);
        return !filter.tabItems.has(key) || filter.aboveItems.has(key);
    }

    /** Skip the current entry because it is no longer in the run's tab. */
    _skipLeftCurrent() {
        this._skip('no longer in the tab');
    }

    /** Whether an inventory row is a stack a run could offer at all */
    _isSellableStack(item, clientData) {
        if (item.itemLocationHrid !== '/item_locations/inventory') return false;
        if ((item.count || 0) <= 0) return false;
        if (item.itemHrid === '/items/coin') return false;
        return Boolean(clientData?.itemDetailMap?.[item.itemHrid]?.isTradable);
    }

    /**
     * Whether a run on this tab would have anything to look at. Holds, locks and reservations are left to the
     * run, which counts and reports them.
     * @param {Object} tabConfig
     * @param {string} tabId
     * @returns {boolean}
     */
    hasSellableItem(tabConfig, tabId) {
        const filter = this._tabFilter(tabConfig, tabId);
        if (!filter) return false;
        const clientData = dataManager.getInitClientData();
        return (dataManager.characterItems || []).some((item) => {
            if (!this._isSellableStack(item, clientData)) return false;
            const key = holdKey(item.itemHrid, item.enhancementLevel);
            return filter.tabItems.has(key) && !filter.aboveItems.has(key);
        });
    }

    /** @returns {boolean} Whether a run is under way, or being built */
    _isRunning() {
        return this._building !== null || (this.state !== 'idle' && this.state !== 'done');
    }

    /**
     * A tab header's "Bulk sell" press: open the marketplace and the panel with that tab picked. It starts
     * nothing; the player presses Start. A run under way keeps its tab.
     * @param {string} tabId
     * @returns {{ok: boolean, message: string}} `message` says why, for the button, when not ok
     */
    openForTab(tabId) {
        if (!this.isReady()) return { ok: false, message: 'Bulk Sell is off' };
        if (this._isRunning()) {
            this._showPanel();
            return { ok: false, message: 'Run in progress' };
        }
        const tabConfig = this._liveTabConfig();
        const ready = Boolean(tabConfig && findTab(tabConfig, tabId));
        // A panel already up must not be left offering another source: the pick moves even when the tab cannot
        // be read, and the picker then shows it as not found, which Start refuses
        if (ready || this.panelVisible) {
            // A finished run's summary and queue belong to the source it ran on
            this._stop('');
            this._selectionSeq++;
            this._tabPrefLoaded = true;
            this._prefRead = null;
            this.selectedTabId = tabId;
        }
        if (!ready) {
            if (this.panelVisible) this._populateTabSelect();
            return { ok: false, message: 'Tab not ready' };
        }
        const prefKey = this._tabPrefKey();
        if (prefKey) storage.set(prefKey, tabId, 'settings');
        return this._showPanel() ? { ok: true, message: '' } : { ok: false, message: 'Open the marketplace' };
    }

    /**
     * Show the panel (never hide it), opening the marketplace when it is not on screen.
     * @returns {boolean} False when the marketplace is not open and there is no way to open it
     */
    _showPanel() {
        this.panelVisible = true;
        const tabBar = this._findMarketTabBar();
        const onScreen = Boolean(tabBar?.getClientRects().length);
        let reachable = true;
        if (!onScreen) {
            // The game's own navigation entry, as the other features open the marketplace: the game's handler
            // for opening it from code takes an item, and no item is to be opened here
            const nav = [...document.querySelectorAll('[class*="NavigationBar_nav__"]')].find((entry) =>
                entry.querySelector('svg[aria-label="navigationBar.marketplace"]')
            );
            if (nav) clickThroughReact(nav);
            else reachable = false;
        }
        // With no marketplace in the page yet, the tab-strip watcher draws the panel when it mounts
        const mounted = this._findMarketTabBar();
        if (mounted) {
            this._ensureButton(mounted);
            if (!this.chip || !document.body.contains(this.chip)) this._buildPanel();
            else this._populateTabSelect();
            this._syncButton();
        }
        return reachable;
    }

    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_bulkSellAssistant')) return;
        this.isInitialized = true;

        // `isInitialized` is set *before* this read, so a `character_switching`
        // teardown landing inside it never made the switch's re-initialise
        // early-return. The resumed tail instead ran on top of a `cleanup()`
        // that had already dropped the order-book listener, the modal watcher
        // and the body mutation watcher and nulled the fields holding them, and
        // re-stored its own into those same fields — leaving the previous
        // `market_item_order_books_updated` handler and the previous mutation
        // watcher live with no handle left to remove them by. One leaked set
        // per switch: every order book the game pushes is processed N times
        // into the insta-sell / list decision, and a whole-body mutation
        // watcher keeps running the tab-bar scan for a feature that is gone.
        const ticket = captureOwner(this);
        try {
            this.panelPosition = await storage.get(PANEL_POSITION_KEY, 'settings', null);
            this.statusExpanded = Boolean(await storage.get(STATUS_EXPANDED_KEY, 'settings', false));
        } catch (error) {
            console.error('[BulkSellAssistant] Loading panel position failed:', error);
        }
        // Guards the whole resumed tail — the handler, the modal subscription
        // and the mutation watcher below.
        if (!stillOurs(ticket)) return;

        this._unwatchChoices?.();
        this._unwatchChoices = sellChoices.onChange(() => this._render());
        sellChoices.load();

        this.bookHandler = (data) => this._onOrderBook(data);
        dataManager.on('market_item_order_books_updated', this.bookHandler);
        this._listingsHandler = (data) => this._onListings(data);
        dataManager.on('market_listings_updated', this._listingsHandler);

        this.modalUnregister = domObserver.onClass('BulkSellAssistant', 'Modal_modalContainer', (modal) =>
            this._onModal(modal)
        );

        const ensureUI = () => {
            const tabBar = this._findMarketTabBar();
            if (!tabBar) {
                this._removeButton();
                this._removePanel();
                return;
            }
            this._ensureButton(tabBar);
            if (this.panelVisible) {
                if (this.chip && !document.body.contains(this.chip)) this.chip = null;
                if (!this.chip) this._buildPanel();
            } else {
                this._removePanel();
            }
        };
        // ensureUI() scans every tab strip on the page, so only wake for a change to a tab strip or to the
        // marketplace (a strip mounted hidden, or the visible copy swapping, shows up through its content
        // changing), or when the panel was taken out of the page from under us
        this.watcher = createMutationWatcher(
            document.body,
            (mutations) => {
                // Only while a marketplace is mounted: with it closed `panelVisible` stays true but there is
                // no panel to put back, and the bypass would run the tab scan for every batch of the session
                const panelDropped =
                    this.panelVisible && Boolean(this.toggleBtn) && !(this.chip && document.body.contains(this.chip));
                if (panelDropped || mutationsTouchSelector(mutations, MARKET_TAB_WATCH_SEL)) ensureUI();
            },
            { childList: true, subtree: true }
        );
        ensureUI();
        this._notifyReady();
    }

    /**
     * The marketplace top tab bar (Market Listings / My Listings / …), which
     * stays put across every subview — so the button never moves during a run.
     */
    _findMarketTabBar() {
        // The visible bar when the game has left a second, hidden marketplace
        // in the DOM — a button put into a hidden bar is one nobody can click
        let hidden = null;
        for (const tabBar of document.querySelectorAll('.MuiTabs-flexContainer[role="tablist"]')) {
            const hasMarketTabs = Array.from(tabBar.children).some((btn) =>
                btn.textContent.includes('Market Listings')
            );
            if (!hasMarketTabs) continue;
            if (tabBar.getClientRects().length) return tabBar;
            hidden = hidden || tabBar;
        }
        return hidden;
    }

    /**
     * Tab-bar toggle that shows/hides the floating panel. Cloned from a
     * native tab (same approach as the Market History tab) so it looks like
     * part of the game's tab bar.
     */
    _ensureButton(tabBar) {
        if (this.toggleBtn && tabBar.contains(this.toggleBtn)) {
            // Another feature's tab (Market History, Ledger, Stale) can land
            // on either side of us on a later rebuild — re-settle into the
            // preferred order every time; a no-op once it already matches
            insertTabInOrder(tabBar, this.toggleBtn, 'bulk-sell');
            return;
        }
        if (this.toggleBtn) this.toggleBtn.remove();

        const referenceTab = Array.from(tabBar.children).find((btn) => btn.textContent.includes('My Listings'));
        if (!referenceTab) return;

        const button = referenceTab.cloneNode(true);
        button.id = BUTTON_ID;
        button.title =
            'Bulk Sell \u2014 clears the inventory through the market one item at a time.\n\n' +
            'Start builds a queue of everything tradable, then for each item opens its order book, ' +
            'decides between insta-selling and posting a listing, and opens the matching modal with the ' +
            'quantity already filled in. After that every sale is one click, always in the same place: the ' +
            'game\u2019s own confirm button, or the panel\u2019s Confirm, which presses it for you. The ' +
            'panel\u2019s refuses unless the open modal is selling exactly what the current step queued, ' +
            'and works once per item \u2014 one click of yours is still one sale.\n\n' +
            'Works best pointed at a Toollennium inventory tab rather than the whole inventory: put the things ' +
            'you actually want gone in one tab and pick it in the panel, and nothing outside it can be sold ' +
            'by a mis-click. Items you also filed in a tab above the selected one are kept, not sold.\n\n' +
            'Click to show or hide the panel. Hiding it never stops a run.';
        const badge = button.querySelector('[class*="TabsComponent_badge"]');
        // The ⧉ marks it as opening a panel rather than switching the view.
        // Borrowing the game's tab styling made it read as a fifth place to
        // navigate to, and clicking it twice looked broken.
        if (badge) {
            badge.innerHTML = '<div style="text-align: center;"><div>\u29c9 Bulk Sell</div></div>';
        } else {
            button.textContent = '\u29c9 Bulk Sell';
        }
        button.classList.remove('Mui-selected');
        button.setAttribute('aria-selected', 'false');
        button.setAttribute('tabindex', '-1');
        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._togglePanel();
        });

        insertTabInOrder(tabBar, button, 'bulk-sell');
        this.toggleBtn = button;
        this._syncButton();
    }

    /** Hiding the panel never stops a run — reopening shows live progress */
    _togglePanel() {
        this.panelVisible = !this.panelVisible;
        if (this.panelVisible) {
            if (!this.chip || !document.body.contains(this.chip)) this._buildPanel();
        } else {
            this._removePanel();
        }
        this._syncButton();
    }

    /**
     * Show whether the panel is up: dimmed when closed, lit when open. An
     * underline alone is two pixels at the bottom edge of a tab that looks like
     * every other tab, which is not a state most people will notice.
     */
    _syncButton() {
        if (!this.toggleBtn) return;
        this.toggleBtn.style.boxShadow = this.panelVisible ? 'inset 0 -2px 0 0 #4a9eff' : '';
        this.toggleBtn.style.opacity = this.panelVisible ? '1' : '0.6';
    }

    /** Stop watching the settings the rule boxes show */
    _stopRuleWatch() {
        for (const off of this._ruleWatchOffs.splice(0)) off();
    }

    _removeButton() {
        if (this.toggleBtn) {
            this.toggleBtn.remove();
            this.toggleBtn = null;
        }
    }

    _removePanel() {
        this._stopFitStatus?.();
        this._stopFitStatus = null;
        this._fitStatus = null;
        this._stopRuleWatch();
        this.panelWidget?.remove();
        if (this.chip) {
            this.chip.remove();
            this.chip = null;
        }
    }

    /**
     * Floating control panel, fixed near the top-right so the click targets
     * never move between marketplace subviews or items.
     *
     * The strip itself — drag, position memory, status line, main button, gear
     * and ✕ — is the shared widget shell every guided walk in the script draws;
     * what is built here is only what is particular to selling: the source
     * picker and the Stop button.
     */
    _buildPanel() {
        // A rebuild without a removal (the old strip was taken off the page by something else) must not
        // leave the old strip's resize listeners behind
        this._stopFitStatus?.();
        this._stopFitStatus = null;
        this._fitStatus = null;
        this.panelWidget?.remove();
        const widget = createFloatingWidget({
            id: CHIP_ID,
            top: '70px',
            right: '24px',
            zIndex: 9000,
            positionKey: PANEL_POSITION_KEY,
            position: this.panelPosition,
            // Leaving the market takes the strip down; the next one opens where this one was dragged
            onMove: (position) => {
                this.panelPosition = position;
            },
            // The two halves of "the buttons never move": the status line stops
            // setting the strip's width, and the main button stops setting its
            // own. Everything else in the row that comes and goes is kept in
            // the layout below with `visibility` rather than `display`.
            statusWidth: STATUS_WIDTH,
            mainLabels: MAIN_LABELS,
        });
        const chip = widget.element;
        this.panelWidget = widget;
        chip.addEventListener(
            'click',
            (event) => {
                if (Date.now() >= this._stripHeldUntil) return;
                event.stopPropagation();
                event.preventDefault();
            },
            true
        );

        const tabSel = document.createElement('select');
        tabSel.className = `${CHIP_ID}-tab`;
        tabSel.classList.add('toolasha-select');
        tabSel.title =
            'What to sell. "Watchlist" is whatever the Watchlist is tracking, at every enhancement level. ' +
            'A Toollennium inventory tab sells only the items assigned to it (a parent tab includes its child tabs), ' +
            'and items also assigned to a tab above the selected one are kept rather than sold.';
        tabSel.style.cssText =
            // `display` says whether this character has tabs at all; once it
            // does, the picker keeps its slot in the row and only its
            // `visibility` changes, so hiding it mid-run moves nothing.
            'display:none; visibility:hidden; border:1px solid rgba(74,158,255,0.35); border-radius:5px; ' +
            'background:rgba(20,26,44,0.95); ' +
            'color:#cfd8ea; font-size:12px; padding:2px 4px; max-width:150px; cursor:pointer; font-family:inherit;';
        tabSel.addEventListener('change', () => {
            this._selectionSeq++;
            this.selectedTabId = tabSel.value;
            const prefKey = this._tabPrefKey();
            if (prefKey) storage.set(prefKey, tabSel.value, 'settings');
        });
        tabSel.addEventListener('focus', () => this._populateTabSelect());

        // The primary slot: Bulk Sell, then Confirm, then Next, one after the
        // other in the same place — a run is this one button clicked
        // repeatedly. What each click does depends on the state, decided in
        // `_onMainClick`.
        blockHeldKey(widget.main);
        widget.main.addEventListener('click', () => this._onMainClick());

        // Skip has its own slot beside the primary one, offered only while an
        // item is open (checking it or awaiting its confirm) — never sharing
        // the primary slot, where an impatient extra click would land on it
        // instead of a Confirm or a Next and skip a sale that was one press
        // away. A plain click listener and nothing else.
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = `${CHIP_ID}-skip`;
        skipBtn.textContent = '⏭ Skip';
        // Hidden with `visibility`, never `display`: a Skip that vanishes from
        // the layout takes its width with it and slides the buttons around it
        // sideways, which is the whole complaint.
        skipBtn.style.cssText =
            'visibility:hidden; border:0; border-radius:5px; background:rgba(255,255,255,0.1); color:#cfd8ea; ' +
            'font-weight:700; font-size:12px; padding:3px 7px; cursor:pointer; font-family:inherit;';
        skipBtn.addEventListener('click', () => {
            this._navigatedSinceClick = false;
            this._mainAsked = true;
            this._noteKeptToTransmute();
            this._skip('skipped');
        });

        // Retry sits with Skip: it starts the current item over (close what is open, open it again with the
        // amount filled in) for when a modal never came, the game refused the sale, or a step never landed.
        // It only prepares; the sale is still the player's own confirm, so it can never sell by itself.
        // Hidden with `visibility` like Skip, so its slot never moves the buttons around it.
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = `${CHIP_ID}-retry`;
        retryBtn.textContent = '↻';
        retryBtn.setAttribute('aria-label', 'Retry this item');
        retryBtn.title = 'Retry this item';
        styleGameButton(retryBtn, 'icon');
        Object.assign(retryBtn.style, {
            visibility: 'hidden',
            fontWeight: '700',
            fontSize: '13px',
            padding: '3px 6px',
            height: '',
        });
        retryBtn.addEventListener('mousedown', (event) => event.stopPropagation());
        retryBtn.addEventListener('click', () => this._onRetryClick());

        const stopBtn = document.createElement('button');
        stopBtn.className = `${CHIP_ID}-stop`;
        // Spelled out rather than an ✕, now that there is a close button beside
        // it. Two identical glyphs a few pixels apart, one abandoning a run and
        // one only hiding the panel, is a mis-click waiting to happen.
        stopBtn.textContent = 'Stop';
        stopBtn.title = 'Stop bulk selling';
        stopBtn.style.cssText =
            'visibility:hidden; border:0; border-radius:5px; background:rgba(244,67,54,0.25); color:#ff8a80; ' +
            'font-weight:700; font-size:12px; padding:3px 7px; cursor:pointer; font-family:inherit;';
        stopBtn.addEventListener('click', () => {
            this._mainAsked = true;
            this._stop('Stopped');
        });

        // Closing ends the run. The panel is the only thing showing what is
        // being sold and how far through it is, so leaving a run going behind a
        // closed panel would mean the next confirm click lands on a sale you
        // can no longer see coming. Hiding it from the tab still leaves it
        // running, because that is a different gesture with the panel's
        // progress one click away.
        widget.close.title = 'Close the panel. This also stops a run in progress.';
        widget.close.addEventListener('click', () => {
            if (this.state !== 'idle' && this.state !== 'done') {
                this._mainAsked = true;
                this._stop('Stopped');
            }
            this._togglePanel();
        });

        // The rules it decides by, one click away rather than on the settings
        // page. The moment you want to change one of these is the moment you
        // are watching it make the wrong call.
        widget.gear.title = 'Show the rules this decides by';
        widget.gear.addEventListener('click', () => {
            this.rulesOpen = widget.settingsOpen;
            this._renderRules();
        });

        // The status line is one line by choice, since the strip sits over the game, and it wraps only while it
        // warns. But the line it truncates is the one saying what is about to be sold and for how much. This
        // folds the whole of it out underneath, where it can grow downwards without moving anything in the row.
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = `${CHIP_ID}-more`;
        moreBtn.textContent = '▾';
        moreBtn.setAttribute('aria-label', 'Show or hide the status details');
        moreBtn.style.cssText =
            'border:0; border-radius:5px; background:rgba(255,255,255,0.08); color:#cfd8ea; font-size:11px; ' +
            'line-height:1; padding:3px 5px; cursor:pointer; font-family:inherit;';
        moreBtn.addEventListener('mousedown', (event) => event.stopPropagation());
        moreBtn.addEventListener('click', () => {
            this.statusExpanded = !this.statusExpanded;
            storage.set(STATUS_EXPANDED_KEY, this.statusExpanded, 'settings');
            this._render();
        });

        const detailBox = document.createElement('div');
        detailBox.className = `${CHIP_ID}-detail`;
        // Capped at the status line's own width, so folding it out never makes
        // the strip wider and never moves the buttons sideways
        detailBox.style.cssText =
            `display:none; max-width:${LINE_WIDTH}; white-space:normal; overflow-wrap:anywhere; ` +
            'font-size:11px; line-height:1.35; color:#cfd8ea; padding-top:2px;';

        // The item's line: the headline and, while a step is in hand, how this item is to be sold. One slot of a
        // fixed width, so nothing else in the row moves when the buttons come and go
        const line = document.createElement('span');
        line.className = `${CHIP_ID}-line`;
        const choiceBox = document.createElement('span');
        choiceBox.className = `${CHIP_ID}-choice`;
        choiceBox.style.cssText = 'display:none; align-items:center; gap:3px; flex:0 0 auto; white-space:nowrap;';
        const choiceLabel = document.createElement('span');
        choiceLabel.textContent = 'Sell it:';
        choiceLabel.style.cssText = 'font-size:11px; opacity:0.75; margin-right:2px;';
        choiceBox.appendChild(choiceLabel);
        for (const [choice, label, title] of CHOICE_BUTTONS) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `${CHIP_ID}-choice-${choice}`;
            button.dataset.choice = choice;
            button.textContent = label;
            button.dataset.title = title;
            styleGameButton(button, 'quiet', true);
            Object.assign(button.style, { fontSize: '11px', height: '', padding: '2px 6px' });
            if (hasCoarsePointer()) {
                button.style.minHeight = TOUCH_MIN_SIZE;
                button.style.minWidth = '44px';
            }
            button.addEventListener('mousedown', (event) => event.stopPropagation());
            button.addEventListener('click', () => this._onChoiceClick(choice));
            choiceBox.appendChild(button);
        }
        widget.row.insertBefore(line, widget.status);
        line.append(widget.status, choiceBox);

        widget.extras.append(moreBtn, tabSel);
        widget.row.insertBefore(retryBtn, widget.main);
        widget.row.insertBefore(skipBtn, widget.main);
        widget.row.insertBefore(stopBtn, widget.gear);
        chip.insertBefore(detailBox, widget.settings);
        widget.settings.classList.add(`${CHIP_ID}-rules`);

        // On a touch screen the strip's buttons are ~17px tall, too small to hit: a finger-sized floor,
        // with the same width floor on the icon-only ones, whose glyph alone is narrower than a fingertip
        if (hasCoarsePointer()) {
            for (const button of [widget.main, skipBtn, retryBtn, stopBtn, moreBtn, widget.gear, widget.close]) {
                button.style.minHeight = TOUCH_MIN_SIZE;
            }
            for (const button of [retryBtn, moreBtn, widget.gear, widget.close]) {
                button.style.minWidth = TOUCH_MIN_SIZE;
            }
        }

        // On a phone the buttons alone fill the strip and the status line, which gives up its width to
        // them, was left a sliver. Narrow, it takes a row of its own and wraps, so the headline is read whole.
        // The main button gets the first row to itself there: under a text that wraps, or beside buttons that go to
        // the next line as its label grows, it moved and left Stop where it had been.
        const statusDesktopCss =
            'flex:1 1 220px; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
        const lineCss = 'display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; min-width:0; ';
        widget.status.style.cssText = statusDesktopCss;
        line.style.cssText = `${lineCss}flex:1 1 0; width:${LINE_WIDTH}; max-width:${LINE_WIDTH};`;
        // At desktop width a refusal or warning wraps too: the ellipsis cut the held count off its end. Both
        // a resize and a redraw come through here, so neither undoes the other
        const fitStatus = () => {
            const narrow = window.innerWidth <= NARROW_SCREEN_PX;
            const urgent = widget.status.dataset.urgent === 'true';
            const fit = `${narrow}:${urgent}`;
            if (fit === widget.status.dataset.fit) return;
            widget.status.dataset.fit = fit;
            Object.assign(widget.main.style, { order: narrow ? '-1' : '', flex: narrow ? '1 0 100%' : '' });
            const wideCss = urgent
                ? 'flex:1 1 220px; min-width:0; white-space:normal; overflow-wrap:anywhere;'
                : statusDesktopCss;
            widget.status.style.cssText = narrow
                ? 'flex:1 1 100%; min-width:0; white-space:normal; overflow-wrap:anywhere;'
                : wideCss;
            line.style.cssText = narrow
                ? `${lineCss}flex:1 1 100%;`
                : `${lineCss}flex:1 1 0; width:${LINE_WIDTH}; max-width:${LINE_WIDTH};`;
        };
        this._fitStatus = fitStatus;
        fitStatus();
        window.addEventListener('resize', fitStatus);
        this._stopFitStatus = () => window.removeEventListener('resize', fitStatus);

        document.body.appendChild(chip);
        this.chip = chip;
        this._render();
        this._renderRules();
        this._populateTabSelect();
    }

    /**
     * The decision rules, as editable fields.
     *
     * Written straight into the settings the decision already reads, so this is
     * the same switch as the settings page rather than a copy of it — there is
     * no third place for the two to disagree in.
     */
    _renderRules() {
        const rules = this.chip?.querySelector(`.${CHIP_ID}-rules`);
        if (!rules) return;

        rules.style.display = this.rulesOpen ? 'flex' : 'none';
        if (!this.rulesOpen) return;

        // The boxes are built again below: watch the settings for the new ones only
        this._stopRuleWatch();
        rules.textContent = '';
        const border = document.createElement('div');
        border.style.cssText = 'border-top:1px solid rgba(74,158,255,0.25); margin-bottom:2px;';
        rules.appendChild(border);

        const note = document.createElement('div');
        note.textContent = 'Any one of these makes it insta-sell instead of listing. 0 turns a rule off.';
        note.style.cssText = 'color:#7d879c; font-size:11px; max-width:340px; white-space:normal;';
        rules.appendChild(note);

        for (const tunable of TUNABLES) {
            const line = document.createElement('label');
            line.style.cssText =
                'display:flex; align-items:center; gap:6px; font-size:11px; color:#cfd8ea; white-space:nowrap;';
            line.title = tunable.title;

            const text = document.createElement('span');
            text.textContent = tunable.label;
            text.style.cssText = 'flex:1;';

            const input = document.createElement('input');
            input.dataset.rule = tunable.key;
            if (tunable.coins) {
                // A coin amount takes shorthand (1m, 500k, 1.5b), which a number box refuses to hold
                input.type = 'text';
                input.inputMode = 'decimal';
            } else {
                input.type = 'number';
                input.min = '0';
            }
            input.value = String(config.getSettingValue(tunable.key, tunable.fallback));
            input.style.cssText =
                'width:90px; border:1px solid rgba(74,158,255,0.35); border-radius:4px; ' +
                'background:rgba(20,26,44,0.95); color:#cfd8ea; font-size:11px; padding:2px 4px; font-family:inherit;';
            // On change rather than on every keystroke: half a typed number is
            // a rule, and one that would be applied the moment it was typed
            input.addEventListener('change', () => {
                // A cleared box reads as '' and Number('') is 0, which switched the rule off
                const typed = input.value.trim();
                let value = NaN;
                if (typed !== '') value = tunable.coins ? (parseShorthandAmount(typed) ?? NaN) : Number(typed);
                if (!Number.isFinite(value) || value < 0) {
                    // Nonsense is refused: the saved rule stays and the box shows it again
                    input.value = String(config.getSettingValue(tunable.key, tunable.fallback));
                    return;
                }
                config.setSetting(tunable.key, value);
                input.value = String(value);
            });
            // Whatever a setting change skipped while the box was being typed in shows once the player leaves it
            input.addEventListener('blur', () => {
                input.value = String(config.getSettingValue(tunable.key, tunable.fallback));
            });
            // The chip is dragged by its background; a field you cannot click
            // into is not a field
            input.addEventListener('mousedown', (event) => event.stopPropagation());

            const suffix = document.createElement('span');
            suffix.textContent = tunable.suffix;
            suffix.style.cssText = 'color:#7d879c; width:38px;';

            line.append(text, input, suffix);
            rules.appendChild(line);
            // A change made elsewhere (the settings page, a sync) shows in the box, but never over what is being typed
            const off = config.onSettingChange?.(tunable.key, () => {
                if (!input.isConnected || input.ownerDocument.activeElement === input) return;
                input.value = String(config.getSettingValue(tunable.key, tunable.fallback));
            });
            if (typeof off === 'function') this._ruleWatchOffs.push(off);
        }

        const vendor = document.createElement('label');
        vendor.style.cssText = 'display:flex; align-items:center; gap:6px; font-size:11px; color:#cfd8ea;';
        vendor.title =
            'When the vendor pays at least what the market would net after tax, open the vendor sale instead. ' +
            'Unenhanced items only.';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = Boolean(config.getSetting('market_bulkSellVendorCheck'));
        box.addEventListener('mousedown', (event) => event.stopPropagation());
        box.addEventListener('change', () => config.setSetting('market_bulkSellVendorCheck', box.checked));
        const vendorText = document.createElement('span');
        vendorText.textContent = 'Vendor when the market is no better';
        vendor.append(box, vendorText);
        rules.appendChild(vendor);
    }

    /**
     * Fill the tab filter with the character's Toolasha inventory tabs.
     * Hidden entirely when no custom tabs exist. Options refresh on focus so
     * tab edits made mid-session show up; the rebuild is skipped when nothing
     * changed to avoid closing an open dropdown.
     */
    async _populateTabSelect() {
        const sel = this.chip?.querySelector(`.${CHIP_ID}-tab`);
        if (!sel) return;
        // Both reads below are the DEPARTING character's — the remembered tab id
        // is keyed by their character id, and the tab config is loaded under it.
        // `cleanup()` resets `_tabPrefLoaded` and `selectedTabId` on a switch
        // precisely so the arriving character re-reads their own; a resumed tail
        // wrote the departing character's remembered tab back over that reset,
        // and the arriving character's sell run was filtered by a tab that is
        // not theirs.
        const ticket = captureOwner(this);
        const fill = ++this._populateSeq;
        let tabs = [];
        try {
            if (!this._tabPrefLoaded) {
                this._tabPrefLoaded = true;
                const read = this._readTabPref().finally(() => {
                    if (this._prefRead === read) this._prefRead = null;
                });
                this._prefRead = read;
            }
            await this._prefRead;
            if (!stillOurs(ticket)) return;
            const tabConfig = await this._readTabConfig();
            if (!stillOurs(ticket)) return;
            tabs = tabConfig.tabs || [];
        } catch (error) {
            console.error('[BulkSellAssistant] Failed to load inventory tab config:', error);
        }
        // A newer fill is on its way or done; this one read older tabs
        if (!stillOurs(ticket) || fill !== this._populateSeq) return;

        // The Watchlist is a list of items like a tab is, so it belongs in the
        // same picker rather than as a second control beside it. Offered only
        // when it has something in it — an empty source would build an empty
        // queue and look like a broken button.
        const options = [{ value: 'all', label: 'All items' }];
        if (this._watchlistItems().size) options.push({ value: WATCHLIST_SOURCE, label: 'Watchlist' });
        const walk = (nodes, depth) => {
            for (const node of nodes) {
                options.push({ value: node.id, label: `${'\u00A0\u00A0'.repeat(depth)}${node.name}` });
                if (node.children?.length) walk(node.children, depth + 1);
            }
        };
        walk(tabs, 0);
        // A picked source that is gone stays picked, and Start refuses it. Falling back to "All items" made
        // the next press sell the whole inventory
        if (this.selectedTabId !== 'all' && !options.some((o) => o.value === this.selectedTabId)) {
            const label = this.selectedTabId === WATCHLIST_SOURCE ? 'Watchlist (empty)' : '(tab not found)';
            options.push({ value: this.selectedTabId, label });
        }

        this._hasTabs = options.length > 1;
        const signature = JSON.stringify(options);
        if (sel.dataset.signature !== signature) {
            sel.dataset.signature = signature;
            sel.textContent = '';
            for (const opt of options) {
                const o = document.createElement('option');
                o.value = opt.value;
                o.textContent = opt.label;
                sel.appendChild(o);
            }
        }
        sel.value = this.selectedTabId;
        this._render();
    }

    /** Take up this character's remembered tab, unless something was picked while it was being read */
    async _readTabPref() {
        const ticket = captureOwner(this);
        const picked = this._selectionSeq;
        const prefKey = this._tabPrefKey();
        try {
            const saved = prefKey ? await storage.get(prefKey, 'settings', null) : null;
            if (stillOurs(ticket) && saved && picked === this._selectionSeq) this.selectedTabId = saved;
        } catch (error) {
            // Every later fill waits on this same read: a rejection kept would leave the picker without tabs
            console.error('[BulkSellAssistant] Reading the remembered tab failed:', error);
        }
    }

    /**
     * Whether Retry is offered for the current step, and whether a press would do anything now.
     *
     * Offered while there is a step to start over; enabled only when nothing is in flight. A confirm that
     * was pressed and has not been refused is a sale on its way (the vendor arming wait likewise): starting
     * the step over then could offer the same stack twice, so Retry waits. A refusal clears the sent mark,
     * which is what lets Retry back in after the game turns a sale down.
     *
     * @returns {{offered: boolean, enabled: boolean, title: string}}
     */
    _retryState() {
        const none = { offered: false, enabled: false, title: '' };
        if (!this.current || this.index >= this.queue.length) return none;
        const ready =
            'Retry this item: close what is open and open it again with the amount filled in. ' +
            'It only gets the step ready; you still confirm the sale yourself.';
        if (this.state === 'preparing') {
            // Skipping on to the next item is already under way: there is no step here to start over
            if (this.advanceTimeout) return none;
            if (this.retryTimeout) return { offered: true, enabled: false, title: 'Retrying…' };
            return { offered: true, enabled: true, title: ready };
        }
        if (this.state === 'relisting') {
            const open = this._relistOpen();
            const waiting = 'The game has not answered yet. Retry comes back when it has.';
            return { offered: true, enabled: open, title: open ? ready : waiting };
        }
        if (this.state === 'awaiting_confirm') {
            if (this._confirmSent() || this._vendorArming) {
                return {
                    offered: true,
                    enabled: false,
                    title: 'The confirm was sent and the game has not answered yet, so retrying could sell twice. Retry comes back if the game refuses the sale.',
                };
            }
            return { offered: true, enabled: true, title: ready };
        }
        if (this.state === 'awaiting_next') {
            // A sale just made, a remainder to sell, or the bag still being watched for a late sale: this
            // step is not one to start over
            if (this._sellAgain > 0 || this._afterCloseWatch) return none;
            if (this.statusNote) {
                // Units of a canceled listing can still be on their way to an empty bag
                return NOT_RETRYABLE_NOTES.includes(this.statusNote) &&
                    !(this.statusNote === 'no longer in inventory' && this._canceledHere().length > 0)
                    ? none
                    : { offered: true, enabled: true, title: ready };
            }
            // Dealt with: a sale leaves nothing of the stack to start over; a window closed without selling does
            return this._liveCount() > 0 ? { offered: true, enabled: true, title: ready } : none;
        }
        return none;
    }

    /**
     * Split what the strip says into its headline and the detail the headline lacks. The headline is the
     * short first row (progress and the action); the detail adds only what it does not already say, so
     * the same words never appear twice.
     *
     * @returns {{headline: string, detail: string, urgent: boolean}} `urgent` is a refusal or warning the
     *   player has to see, so its detail is shown whether or not the row is folded out
     */
    _statusParts() {
        const name = this.current?.name || '';
        // Stacks, not items: the queue holds one entry per inventory stack, and "6/52" counts those. The word
        // is left off the row to keep it short; the Done line says "stacks" and a held-back count says items.
        const progress = this.queue.length ? `${Math.min(this.index + 1, this.queue.length)}/${this.queue.length}` : '';
        const lead = progress ? `${progress} · ` : '';
        const join = (...parts) => parts.filter(Boolean).join(' ');

        if (this.state === 'idle' || this.state === 'done') {
            const back = this._canceled.lines({ named: true }).join(' ');
            return {
                headline: this.statusNote || 'Sell every tradable item, one confirm each',
                detail: join(
                    back,
                    back ? 'Press Bulk Sell to post what is in your inventory.' : '',
                    sentence(this.statusDetail)
                ),
                urgent: false,
                pinned: Boolean(back) || this._slotless.size > 0,
            };
        }
        if (this.state === 'relisting') return this._relistParts(lead, name);
        if (this.state === 'preparing') {
            if (this.retryTimeout) {
                const verb = this._changingChoice ? 'Changing' : 'Retrying';
                return { headline: `${lead}${verb} ${name}…`, detail: '', urgent: false };
            }
            if (this.advanceTimeout) {
                // The step before has been skipped and the next is about to open
                const why = this.statusNote && this.statusNote !== 'skipped' ? ` (${this.statusNote})` : '';
                return { headline: `${lead}Moving on…`, detail: sentence(`Skipped ${name}${why}`), urgent: false };
            }
            const checking = this._transmuteHint();
            return {
                headline: `${lead}Checking ${name}…`,
                detail: checking,
                urgent: false,
                pinned: Boolean(checking),
            };
        }
        if (this.state === 'awaiting_confirm') {
            const d = this.decision;
            const verb = d?.vendor ? 'Vendor-sell' : d?.insta ? 'Insta-sell' : 'List';
            const held = d?.vendor ? null : this._heldPrice();
            const shown = this._stripPrice();
            const average = d?.insta && held === null ? '~' : '';
            // A blocked step says why until the player has typed a price of their own
            const action =
                d?.blocked && !(held !== null && this._formPrice.typed)
                    ? `${name}: ${d.blocked}`
                    : `${verb} ${formatWithSeparator(this.current.count)}× ${name} @ ${average}${stripPrice(shown)}` +
                      this._keptParts(this.current.count).short;
            // A warning the refusal already carries is not said twice
            const warning = d?.warning && !this.confirmNote.includes(d.warning) ? d.warning : '';
            const hint = this._confirmSent()
                ? 'Confirm sent — waiting for the game.'
                : d?.vendor
                  ? 'Click Sell For in the item menu, or press Confirm here.'
                  : d?.blocked
                    ? 'Type a price in the form, or press Skip.'
                    : 'Confirm in the modal, or press Confirm here.';
            const choiceNote = [d?.choiceNote, this.current.choiceSaveNote].filter(Boolean).map(sentence).join(' ');
            // Units in the bag are in the count above; those that are not would be left out in silence
            const missing = this._missingLines().join(' ');
            const far = this._confirmSent() ? '' : this._farOfferLine();
            const urgent = Boolean(this.confirmNote || far || warning || choiceNote || missing);
            const transmute = this._transmuteHint();
            return {
                // The mark ahead of the progress, so the first row says something needs a look even when the
                // detail under it is folded away
                headline: `${urgent ? '⚠ ' : ''}${lead}${action}`,
                pinned: Boolean(transmute),
                detail: join(
                    sentence(transmute),
                    this.confirmNote ? sentence(`can’t confirm: ${this.confirmNote}`) : '',
                    far,
                    sentence(warning),
                    choiceNote,
                    missing,
                    this._keptParts(this.current.count).full,
                    sentence(d?.reason),
                    // A refusal is what the player has to act on; the hint to confirm would contradict it
                    this.confirmNote || far ? '' : hint
                ),
                urgent,
            };
        }
        if (this.state === 'awaiting_next') {
            if (this._sellAgain > 0 && this._unsold) {
                return {
                    headline: `⚠ ${lead}${name} was not sold: the game did not answer`,
                    detail: 'Press Sell again to offer it again, or Skip to leave it.',
                    urgent: true,
                };
            }
            const back = this._backLines().join(' ');
            if (this._sellAgain > 0 && this._notPosted) {
                return {
                    headline: `⚠ ${lead}${name}: ${formatWithSeparator(this._sellAgain)} not posted yet`,
                    detail: join(back, 'Press Sell again to post them, or Skip to leave them.'),
                    urgent: true,
                };
            }
            if (this._sellAgain > 0) {
                const kept = this._keptParts(this._sellAgain);
                return {
                    headline: `${lead}${name}: ${formatWithSeparator(this._sellAgain)} left after the sale${kept.short}`,
                    detail: join(back, kept.full, 'Press Sell again for the rest, or Skip to leave it.'),
                    urgent: Boolean(back),
                };
            }
            if (this._afterCloseWatch) {
                return {
                    headline: `${lead}${name}: checking the bag…`,
                    detail: 'Waiting for the game to report any sale before moving on.',
                    urgent: false,
                };
            }
            if (this._slotless.has(this.index)) {
                const more = this._passOver().next < this.queue.length;
                return {
                    headline: `⚠ ${lead}Skipped ${name} (${this.statusNote})`,
                    detail: join(
                        back,
                        'Collect or cancel a listing in My Listings, then ↻ to list this one.',
                        more
                            ? 'Next goes to a stack that may sell without a slot.'
                            : 'Nothing else in this run is sure to sell without a slot, so Next ends it.'
                    ),
                    urgent: true,
                };
            }
            const more = this._passOver().next < this.queue.length;
            const retry = this._retryState().offered;
            const what = more
                ? `Press Next for the next item.${retry ? ' Or ↻ to open this one again.' : ''}`
                : retry && 'Press ↻ to open this one again.';
            const headline = this.statusNote
                ? `${lead}Skipped ${name}${this.statusNote === 'skipped' ? '' : ` (${this.statusNote})`}`
                : `${lead}${name} dealt with`;
            const unsaved = sentence(this.current?.choiceSaveNote);
            const detail = join(back, unsaved, what);
            return { headline, detail, urgent: Boolean(unsaved || back) };
        }
        return { headline: '', detail: '', urgent: false };
    }

    /**
     * Put the "use the skipped offer" button under the step's warning, when the step skips one.
     * @param {HTMLElement} detailBox - The strip's detail line, just rewritten
     */
    _renderOverrideButton(detailBox) {
        const offer = this._unskippedOffer();
        if (!offer) return;
        if (!this._overrideButton) {
            const button = document.createElement('button');
            button.type = 'button';
            styleGameButton(button, 'quiet', true);
            button.style.fontSize = '13px';
            button.style.display = 'block';
            button.style.marginTop = '4px';
            if (hasCoarsePointer()) button.style.minHeight = TOUCH_MIN_SIZE;
            button.addEventListener('mousedown', (event) => event.stopPropagation());
            button.addEventListener('click', () => this._useSkippedOffer(Number(button.dataset.price)));
            this._overrideButton = button;
        }
        this._overrideButton.dataset.price = String(offer.price);
        this._overrideButton.textContent = `Use ${formatWithSeparator(offer.price)}`;
        detailBox.appendChild(this._overrideButton);
    }

    _render() {
        this._noteMain();
        this._notePriceShown();
        if (!this.chip) return;
        const status = this.chip.querySelector(`.${CHIP_ID}-status`);
        const tabSel = this.chip.querySelector(`.${CHIP_ID}-tab`);
        const mainBtn = this.chip.querySelector(`.${CHIP_ID}-main`);
        const stopBtn = this.chip.querySelector(`.${CHIP_ID}-stop`);
        const skipBtn = this.chip.querySelector(`.${CHIP_ID}-skip`);
        const retryBtn = this.chip.querySelector(`.${CHIP_ID}-retry`);
        const detailBox = this.chip.querySelector(`.${CHIP_ID}-detail`);
        const moreBtn = this.chip.querySelector(`.${CHIP_ID}-more`);
        const setMain = (label, options) => {
            // Through a run the button keeps the width an offer gave it, so nothing else moves to where it was
            const keep = this.state !== 'idle' && this.state !== 'done';
            if (this.panelWidget?.setMainLabel) this.panelWidget.setMainLabel(label, { ...options, keep });
            else mainBtn.textContent = label;
        };
        // The headline in the row; what it lacks underneath when there is any, folded out by the toggle (or
        // held open while it carries a refusal); the whole of it on hover either way. No detail, no second
        // row — and the toggle keeps its slot but is not offered.
        const { headline, detail, urgent, pinned } = this._statusParts();
        // The transmute hint is held open: it is a reason to press Skip, so it is not folded away
        const remembered = sellChoices.count();
        const clearable = Boolean(remembered) || sellChoices.malformed();
        if (!clearable) this._clearAsked = false;
        const open =
            Boolean(this._clearNote) ||
            Boolean(detail && (urgent || pinned)) ||
            Boolean((detail || clearable) && this.statusExpanded);
        status.textContent = headline;
        status.title = detail ? `${headline}\n${detail}` : headline;
        status.dataset.urgent = String(urgent);
        this._fitStatus?.();
        if (detailBox) {
            detailBox.textContent = detail;
            detailBox.style.display = open ? '' : 'none';
            this._renderOverrideButton(detailBox);
            this._renderLeaveButton(detailBox);
            if (this._clearNote) {
                const failed = document.createElement('div');
                failed.className = `${CHIP_ID}-clear-failed`;
                failed.textContent = sentence(this._clearNote);
                detailBox.appendChild(failed);
            }
            if (clearable && this.statusExpanded) this._renderClearLine(detailBox, remembered);
        }
        this._renderChoice();
        if (moreBtn) {
            moreBtn.style.visibility = (detail || clearable) && !urgent && !pinned ? 'visible' : 'hidden';
            moreBtn.textContent = open ? '▴' : '▾';
            moreBtn.title = open ? 'Fold the details away' : 'Show the details under the headline';
            moreBtn.setAttribute('aria-expanded', String(open));
        }
        // A control that comes and goes keeps its slot in the row, so nothing
        // beside it slides sideways when it does
        const show = (element, visible) => {
            if (element) element.style.visibility = visible ? 'visible' : 'hidden';
        };
        // The primary slot enables or dims itself the same way in every
        // state, rather than each branch below repeating the three writes.
        const setMainEnabled = (wanted, title) => {
            const enabled = wanted && !this._mainHeld();
            mainBtn.disabled = !enabled;
            mainBtn.style.opacity = enabled ? '1' : '0.5';
            mainBtn.style.cursor = enabled ? 'pointer' : 'default';
            mainBtn.title = title;
        };
        // Retry: offered while a step can be started over, dimmed while a press could not be honored
        const retry = this._retryState();
        if (retryBtn) {
            show(retryBtn, retry.offered);
            retryBtn.disabled = !retry.enabled;
            retryBtn.style.opacity = retry.enabled ? '1' : '0.4';
            retryBtn.style.cursor = retry.enabled ? 'pointer' : 'default';
            if (retry.title) retryBtn.title = retry.title;
        }

        if (this.state === 'idle' || this.state === 'done') {
            tabSel.style.display = this._hasTabs ? '' : 'none';
            show(tabSel, this._hasTabs);
            show(skipBtn, false);
            tabSel.disabled = this._building !== null;
            setMain('▶ Bulk Sell');
            setMainEnabled(
                !this._building,
                'Queue every tradable inventory item (or only the selected Toollennium tab), most valuable stack first. Each item opens a prefilled sell modal — oversupplied or slow-queue items insta-sell to the best bid, others list at the ask. Confirming the modal — in the game or with this panel’s Confirm button — advances to the next item.'
            );
            show(stopBtn, false);
            return;
        }

        show(tabSel, false);
        show(stopBtn, true);
        if (this.state === 'preparing') {
            // Nothing to confirm yet — the primary slot holds Confirm's place
            // but stays dim until a decision is offered.
            setMain('✔ Confirm');
            setMainEnabled(false, 'Checking this item — nothing to confirm yet');
            show(skipBtn, true);
            skipBtn.title = this._transmuteHint()
                ? 'Leave this item unsold, to transmute it, and move on'
                : 'Skip this item';
        } else if (this.state === 'relisting') {
            const { label, title } = this._relistButton();
            setMain(label, { passing: true });
            setMainEnabled(this._relistOpen(), title);
            show(skipBtn, true);
            skipBtn.title = 'Leave this item as it is and move on';
        } else if (this.state === 'awaiting_confirm') {
            const d = this.decision;
            setMain('✔ Confirm');
            // Always armed while unsent; `_confirmTarget` refuses on press
            // unless the open surface (sell modal, or the item menu for a
            // vendor step) shows exactly what this step queued.
            if (this._confirmSent()) {
                setMainEnabled(false, 'Already confirmed — waiting for the game to close the modal or menu');
            } else if (d?.vendor) {
                setMainEnabled(
                    true,
                    'Press the item menu’s own Sell For button. Refuses unless the menu is open for exactly ' +
                        'the item, quantity and coin total this step queued.'
                );
            } else {
                setMainEnabled(
                    true,
                    'Press the sell modal’s own confirm button. Refuses unless the modal is open and ' +
                        'showing exactly the item and quantity this step queued.'
                );
            }
            show(skipBtn, true);
            skipBtn.title = this._transmuteHint()
                ? 'Close the modal, leave this item unsold to transmute it, and move on'
                : 'Close the modal and skip this item';
        } else if (this.state === 'awaiting_next' && this._sellAgain > 0) {
            setMain('▶ Sell again');
            setMainEnabled(true, 'Open this item again for what is left. Its own click, one game action.');
            show(skipBtn, true);
            skipBtn.title = 'Leave the remainder and move on to the next item';
        } else if (this.state === 'awaiting_next' && this._afterCloseWatch) {
            // The bag is still being watched for a late sale: Next now would skip its remainder
            setMain('⏳ Checking…');
            setMainEnabled(false, 'Waiting a moment for the inventory to report any sale before moving on');
            show(skipBtn, false);
        } else if (this.state === 'awaiting_next') {
            setMain('▶ Next');
            setMainEnabled(true, 'Open the next item. Its own click, so one click never does two game actions.');
            show(skipBtn, false);
        }
    }

    /** @returns {'list'|'now'|null} The choice on for the step in hand; null is Auto */
    _shownChoice() {
        if (!this.current) return null;
        if (this.current.choice !== undefined) return this.current.choice;
        return sellChoices.lookup(this.current.itemHrid, this.current.enhancementLevel);
    }

    /** Whether the step's choice can be changed now: never while a sale is, or may be, on its way */
    _choiceOpen() {
        if (!this.current || this.state === 'idle' || this.state === 'done') return false;
        if (this.advanceTimeout || this.retryTimeout || sellChoices.unreadable()) return false;
        if (this.state === 'awaiting_next') return !this._afterCloseWatch;
        // A form or item menu being opened for the step: nothing to replace until it is there
        if (this.state === 'preparing') return !this.decision && !this._vendorMenuPending;
        if (this.state === 'relisting') return this._relistOpen();
        return !this._confirmSent() && !this._vendorArming && !this._priceWait;
    }

    /** Draw the Auto / List / Now buttons */
    _renderChoice() {
        const box = this.chip?.querySelector(`.${CHIP_ID}-choice`);
        if (!box) return;
        const inHand = Boolean(this.current) && this.state !== 'idle' && this.state !== 'done';
        box.style.display = inHand ? 'inline-flex' : 'none';
        if (!inHand) return;
        // Between steps the item on screen is the one just skipped: the slot stays, the buttons do not
        box.style.visibility = this.advanceTimeout ? 'hidden' : 'visible';
        const shown = this._shownChoice() || 'auto';
        const enabled = this._choiceOpen();
        for (const button of box.querySelectorAll('button')) {
            const on = button.dataset.choice === shown;
            button.setAttribute('aria-pressed', String(on));
            setButtonVariant(button, on ? 'primary' : 'quiet');
            button.disabled = !enabled;
            button.style.opacity = enabled || on ? '1' : '0.5';
            button.style.cursor = enabled ? 'pointer' : 'default';
            button.title = sellChoices.unreadable()
                ? 'Your saved choices could not be read, so every item is Auto'
                : button.dataset.title;
        }
    }

    /**
     * The player's press of Auto, List or Now: remember it for this item and level, and decide the step in hand
     * again. No sale and no request to the server comes of it.
     * @param {'auto'|'list'|'now'} pressed
     */
    async _onChoiceClick(pressed) {
        if (!this._choiceOpen()) return;
        const choice = pressed === 'auto' ? null : pressed;
        if (this._shownChoice() === choice) return;
        const step = this.current;
        const { itemHrid, enhancementLevel } = step;
        const key = holdKey(itemHrid, enhancementLevel);
        const same = this._runEntries().filter((entry) => holdKey(entry.itemHrid, entry.enhancementLevel) === key);
        const token = this._pinChoice(same, choice);
        this._applyChoice();
        const result = await sellChoices.write([{ itemHrid, enhancementLevel, choice }], {
            onLanded: () => this._settlePins(token, true),
        });
        if (!result.ok && step.choiceUnsaved === token) {
            step.choiceSaveNote = `${result.why}, so it applies to this step only`;
        }
        this._settlePins(token, result.ok);
    }

    /** @returns {Array<Object>} The queue's entries, the step in hand among them */
    _runEntries() {
        return [...new Set([this.current, ...this.queue])].filter(Boolean);
    }

    /**
     * Put a choice the player just pressed on queue entries ahead of its save, so that no entry is decided from what
     * is still stored meanwhile.
     * @param {Array<Object>} entries
     * @param {'list'|'now'|null} choice
     * @returns {Object} The mark `_settlePins` knows this save by
     */
    _pinChoice(entries, choice) {
        const token = {};
        for (const entry of entries) {
            entry.choice = choice;
            entry.choicePinned = true;
            entry.choiceUnsaved = token;
            entry.choiceSaveNote = '';
        }
        return token;
    }

    /**
     * How a save ended. Saved: the other entries read it when they come up. Not saved: the step in hand keeps the
     * choice, through Retry and Sell again, and the others go back to what is stored.
     * @param {Object} token - From `_pinChoice`
     * @param {boolean} saved
     */
    _settlePins(token, saved) {
        for (const entry of this._runEntries()) {
            if (entry.choiceUnsaved !== token) continue;
            const inHand = entry === this.current;
            if (saved) {
                delete entry.choiceUnsaved;
                entry.choiceSaveNote = '';
            }
            if (!inHand) {
                delete entry.choice;
                delete entry.choicePinned;
                delete entry.choiceUnsaved;
            }
        }
        this._render();
    }

    /**
     * Bring the step in hand in line with the choice just put on it: decided again, its form or item menu replaced,
     * one still being opened included. A sale already sent is left alone.
     */
    _applyChoice() {
        // Its form comes up in place of the one the player was about to press on
        this._mainAsked = false;
        const deciding =
            this.state === 'preparing' &&
            !this.advanceTimeout &&
            !this.retryTimeout &&
            Boolean(this.decision || this._vendorMenuPending);
        // No form is open yet here, so there is none to replace. With an answer on its way the choice waits for it
        if (this.state === 'relisting' && this._relistOpen()) this._decideAndOpen(this._latestBook());
        else if (deciding || (this.state === 'awaiting_confirm' && !this._confirmSent())) this._redecide();
        else this._render();
    }

    /**
     * Decide the step in hand again for its new choice. A form that is still the right one stays as it is; one for
     * the other route is closed and the right one opened, from the order book already here.
     */
    _redecide() {
        const latest = this._latestBook() || { asks: [], bids: [] };
        this._overrideSeq = null;
        const old = this.decision;
        if (old && !old.insta && !old.vendor && this._book) {
            this._noteAgreed(old.price);
            if (this._agreed) this._agreed.asks = this._book.asks || [];
        }
        const { book, result, kept } = this._keepAgreed(latest, this._evaluateBook(latest));
        if (!result) {
            // Nothing this choice can go by: the form of the old choice must not stay under the new one
            this._navigatedSinceClick = true;
            this._skipNoOrders(book);
            return;
        }
        const plan = this._vendorPlan(result);
        const next = result.decision;
        const sameForm = plan
            ? Boolean(old?.vendor)
            : Boolean(old) &&
              !old.vendor &&
              Boolean(old.insta) === Boolean(next.insta) &&
              old.price === next.price &&
              old.blocked === next.blocked &&
              (kept || Boolean(old.exact) === Boolean(next.exact)) &&
              // The old choice can have kept an older listing from being offered for cancel
              !this._toCancel(result, book).length;
        if (sameForm) {
            this.decision = plan ? { ...old, choiceNote: this._vendorChoiceNote(result) } : next;
            this._book = book;
            this._decidedFor = this.current.choice ?? null;
            this.confirmNote = '';
            this._render();
            return;
        }
        const key = this._stepKey();
        const agreed = this._agreed;
        this._clearTransient();
        // Another choice is no agreement to a price far under the one that was on the strip
        this._agreed = agreed;
        this._dismissOpenSurfaces(true);
        this._navigatedSinceClick = true;
        this.decision = null;
        this.state = 'preparing';
        this._changingChoice = true;
        const opSeq = this._opSeq;
        this.retryTimeout = setTimeout(() => {
            this.retryTimeout = null;
            this._changingChoice = false;
            if (opSeq !== this._opSeq || this.state !== 'preparing' || this._stepKey() !== key) return;
            this._decideAndOpen(this._latestBook() || latest);
            this._render();
        }, RETRY_DELAY_MS);
        this._render();
    }

    /**
     * What the strip says when a chosen step goes to the vendor instead.
     * @param {Object} result - `_evaluateBook` result
     * @returns {string}
     */
    _vendorChoiceNote(result) {
        const { choiceRoute, choiceNote } = result?.decision || {};
        if (choiceRoute === 'now') return 'Now: the vendor pays more than the buy orders, so this sells to the vendor';
        if (choiceRoute === 'list')
            return 'List: a listing would pay less than the vendor, so this sells to the vendor';
        if (this.current.choice === 'now') {
            return 'Now: no buy order counts and the vendor pays more than a listing, so this sells to the vendor';
        }
        return choiceNote || '';
    }

    /**
     * Under the details: how many items have their own choice, and the way to clear them all.
     * @param {HTMLElement} detailBox - The strip's detail line, just rewritten
     * @param {number} count - Items with a choice
     */
    _renderClearLine(detailBox, count) {
        const row = document.createElement('div');
        row.className = `${CHIP_ID}-clear`;
        row.style.cssText = 'display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:4px;';
        const text = document.createElement('span');
        const items = count === 1 ? '1 item has its own choice' : `${count} items have their own choice`;
        const question = count === 1 ? 'Set it back to Auto?' : `Set all ${count} back to Auto?`;
        if (count) text.textContent = this._clearAsked ? question : items;
        else
            text.textContent = this._clearAsked ? 'Replace them and start again?' : 'Your saved choices cannot be read';
        row.appendChild(text);
        const add = (label, onPress) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            styleGameButton(button, 'quiet', true);
            if (hasCoarsePointer()) button.style.minHeight = TOUCH_MIN_SIZE;
            button.addEventListener('mousedown', (event) => event.stopPropagation());
            button.addEventListener('click', onPress);
            row.appendChild(button);
        };
        if (this._clearAsked) {
            add('Yes, clear', () => this._onClearChoices());
            add('Cancel', () => {
                this._clearAsked = false;
                this._render();
            });
        } else {
            add('Clear', () => {
                this._clearAsked = true;
                this._render();
            });
        }
        detailBox.appendChild(row);
    }

    /** Confirmed Clear: every item back to Auto, the step in hand included */
    async _onClearChoices() {
        this._clearAsked = false;
        this._clearNote = '';
        const had = Boolean(this.current) && Boolean(this._shownChoice() || this._decidedFor);
        // Every entry of the run is Auto from this press on, whenever the write lands
        const token = this._pinChoice(this._runEntries(), null);
        if (had) this._applyChoice();
        else this._render();
        const result = await sellChoices.clearAll({
            onLanded: () => {
                this._clearNote = '';
                this._settlePins(token, true);
            },
        });
        if (!result.ok) this._clearNote = `${result.why}, so nothing was cleared`;
        this._settlePins(token, result.ok);
    }

    /**
     * For another script on the page: the choices this character has saved. The caller gets a copy.
     * @returns {Promise<{characterId: *,
     *   choices: Array<{itemHrid: string, enhancementLevel: number, choice: 'list'|'now'}>}|null>} Whose they are and
     *   what they are, or null when Bulk Sell is off or the choices cannot be read; an item not listed is Auto
     */
    async getSellChoices() {
        if (!config.getSetting('market_bulkSellAssistant')) return null;
        return sellChoices.readList();
    }

    /**
     * For another script on the page: set or clear several choices at once. The caller asks the player before
     * calling. Only the saved choices change: a step already in hand stays as it was decided, and nothing is sold.
     *
     * @param {*} characterId - Whose choices these are, as `getSellChoices` named them
     * @param {Array<{itemHrid: string, enhancementLevel: number, choice: 'auto'|'list'|'now'}>} list
     * @returns {Promise<{ok: boolean, why?: string, set: number, cleared: number,
     *   refused: Array<{itemHrid: *, enhancementLevel: *, choice: *, why: string}>}>} `set` and `cleared` count
     *   what was stored (`cleared`: choices that were there and are Auto now); a refused entry is named with why. `ok` false means the save was not
     *   confirmed: a slow write can still land
     */
    async setSellChoices(characterId, list) {
        const refused = [];
        const fail = (why) => ({ ok: false, why, set: 0, cleared: 0, refused });
        if (!config.getSetting('market_bulkSellAssistant')) return fail('Bulk Sell is off');
        if (dataManager.isCharacterSwitching) return fail('a character switch is in progress');
        const current = dataManager.getCurrentCharacterId?.();
        if (!current || String(characterId) !== String(current)) return fail('the character does not match');
        if (!Array.isArray(list)) return fail('a list of choices is needed');
        const details = dataManager.getInitClientData()?.itemDetailMap;
        if (!details) return fail('the game data is not loaded');
        const wanted = new Map();
        for (const entry of list) {
            const { itemHrid, enhancementLevel, choice } = entry || {};
            let why = '';
            if (typeof itemHrid !== 'string' || !Object.hasOwn(details, itemHrid)) why = 'unknown item';
            else if (!details[itemHrid].isTradable || itemHrid === '/items/coin') why = 'the item is not tradable';
            else if (!Number.isInteger(enhancementLevel) || enhancementLevel < 0 || enhancementLevel > MAX_CHOICE_LEVEL)
                why = `the enhancement level must be a whole number from 0 to ${MAX_CHOICE_LEVEL}`;
            else if (!['auto', 'list', 'now'].includes(choice)) why = 'the choice must be auto, list or now';
            if (why) {
                refused.push({ itemHrid, enhancementLevel, choice, why });
                continue;
            }
            const key = holdKey(itemHrid, enhancementLevel);
            if (!wanted.has(key)) wanted.set(key, []);
            wanted.get(key).push({ itemHrid, enhancementLevel, choice });
        }
        const changes = [];
        for (const entries of wanted.values()) {
            // Two different answers for one item: neither is taken, rather than guessing which was meant
            if (entries.some((entry) => entry.choice !== entries[0].choice)) {
                for (const entry of entries) refused.push({ ...entry, why: 'listed twice with different choices' });
                continue;
            }
            const [{ itemHrid, enhancementLevel, choice }] = entries;
            changes.push({ itemHrid, enhancementLevel, choice: choice === 'auto' ? null : choice });
        }
        if (!changes.length) return { ok: true, set: 0, cleared: 0, refused };
        const result = await sellChoices.write(changes, { characterId: current });
        if (!result.ok) return fail(result.why);
        return { ok: true, set: result.set, cleared: result.cleared, refused };
    }

    /**
     * What the strip's Confirm was, or would be, pressed for.
     *
     * The index is in the key, so the moment the walk moves on the key changes
     * and the button arms itself again — nothing has to remember to reset it.
     * The item and count are in it too, so a queue rebuilt under the same index
     * is a different step.
     *
     * @returns {string|null} Null when there is no step to confirm
     */
    _stepKey() {
        if (!this.current) return null;
        return `${this.index}:${this.current.itemHrid}:${this.current.enhancementLevel}:${this.current.count}`;
    }

    /** Whether this step's confirm has already been pressed */
    _confirmSent() {
        const key = this._stepKey();
        return key !== null && this._confirmedStep === key;
    }

    /**
     * The item a marketplace modal is about, from its icon.
     * @param {HTMLElement} modal
     * @returns {string|null} Item hrid, or null when the icon can't be read
     */
    _modalItemHrid(modal) {
        // Plain `svg use`, then both attribute spellings: an escaped
        // `[xlink\:href]` in the selector is not portable across parsers
        let href = '';
        for (const use of modal.querySelectorAll('svg use')) {
            href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
            if (href) break;
        }
        const slug = href.match(/#(.+)$/)?.[1];
        return slug ? `/items/${slug}` : null;
    }

    /**
     * The item name in an item menu's header, which reads "<count> <Item Name>".
     * Compared for equality: a substring match let a queued "Milk" pass for a
     * "Verdant Milk" menu.
     * @param {HTMLElement} menu
     * @returns {string|null} Name with its leading count removed, or null when no header is found
     */
    _menuTitleName(menu) {
        const header = menu.querySelector('[class*="Item_name"]');
        const text = (header?.textContent || '').trim();
        return text ? text.replace(/^[\d,.]+[KMB]?\s+/, '') : null;
    }

    /**
     * The enhancement level the modal is set to.
     *
     * The label is a *sibling* of the field's wrapper in the game's markup, not
     * an ancestor of the input — so `input.closest('div')` sees only the input
     * and the old read matched nothing and returned 0 for every modal. That
     * made the level check vacuous for a +0 step and permanently wrong for an
     * enhanced one: the strip's Confirm refused every enhanced item with "the
     * modal is selling +0, not +3", which is a dead button again.
     *
     * So the ancestor is walked outward a level at a time — the same shape the
     * quantity finder uses — taking the tightest container that names
     * Enhancement Level and not Quantity, which is what keeps it off the
     * quantity field when both share an outer container.
     *
     * @param {HTMLElement} modal
     * @returns {number|null} Null when the modal has no enhancement field at
     *   all, which is what an unenhanceable item's modal looks like
     */
    _modalEnhancementLevel(modal) {
        const inputs = Array.from(modal.querySelectorAll('input'));
        for (let level = 0; level < 4; level++) {
            for (const input of inputs) {
                let parent = input.parentElement;
                for (let step = 0; step < level && parent; step++) parent = parent.parentElement;
                if (!parent) continue;
                const text = parent.textContent || '';
                if (text.includes('Enhancement Level') && !text.includes('Quantity')) {
                    return parseInt(String(input.value).replace(/[^0-9-]/g, ''), 10) || 0;
                }
            }
        }
        return null;
    }

    /**
     * The quantity typed into the modal — the same field the run prefilled.
     * @returns {number|null} Null when the field can't be found or read
     */
    _modalQuantity(modal) {
        const input = marketplaceShortcuts.findQuantityInput(modal);
        if (!input) return null;
        // The fields are text since the marketplace update, and the game groups
        // them with separators
        const value = parseInt(String(input.value).replace(/[^0-9-]/g, ''), 10);
        return Number.isFinite(value) ? value : null;
    }

    /**
     * The game's own confirming button inside the sell modal.
     *
     * The variant class first, because that is the game's own marking of "this
     * is the sell action"; the exact labels only as a fallback for a build that
     * renamed it. Anything the script itself injected is excluded — pressing
     * one of our own buttons would be a sale nobody asked for.
     *
     * @param {HTMLElement} modal
     * @returns {HTMLButtonElement|null}
     */
    _findModalConfirmButton(modal) {
        const candidates = Array.from(modal.querySelectorAll('button')).filter((btn) => {
            const cls = String(btn.className || '');
            return !cls.includes('Modal_closeButton') && !cls.includes('mwi-');
        });
        return (
            candidates.find((btn) => String(btn.className || '').includes('Button_sell')) ||
            candidates.find((btn) => CONFIRM_LABELS.includes(btn.textContent.trim().toLowerCase())) ||
            null
        );
    }

    /**
     * The button the strip's Confirm may press, or why it may not.
     *
     * This is the whole safety envelope of confirming from the strip: a
     * mis-timed press, a modal the player opened themselves, or a strip left
     * stale after the queue moved on must all refuse rather than sell. So
     * everything the step queued — the item, its enhancement level, the
     * quantity — has to be what the open modal is actually showing.
     *
     * @returns {{button: HTMLButtonElement}|{why: string}}
     */
    _confirmTarget() {
        if (this.state !== 'awaiting_confirm' || !this.current) return { why: 'there is no sale waiting' };
        if (this.current.choicePinned && (this.current.choice ?? null) !== this._decidedFor) {
            return { why: 'the choice changed; Retry, or Skip' };
        }
        // Units that came back after this form opened were to be listed again, not sold off by a rule
        if (this._listsAgain() && (this.decision?.insta || this.decision?.vendor)) {
            return { why: 'units of your old listing came back, so this is to be listed; press ↻' };
        }
        if (this.decision?.vendor) return this._vendorConfirmTarget();

        // Whatever left the step this way, a chosen listing is never pressed as a sale to the buy orders
        if (this.current.choice === 'list' && this.decision?.insta) {
            return { why: 'List is chosen, but this step sells to the buy orders; Retry, or Skip' };
        }

        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        if (!modal) return { why: 'the sell modal is not open' };
        const wrong = this._modalIdentityProblem(modal);
        if (wrong) return { why: wrong };
        const quantity = this._modalQuantity(modal);
        if (quantity === null) return { why: 'the modal quantity cannot be read' };
        if (quantity !== this.current.count) {
            return { why: `the modal says ${quantity}, not the queued ${this.current.count}` };
        }
        // Nothing this step would post by itself: only a price the player typed goes
        if (this.decision?.blocked && !this._playerPricedForms.has(modal)) {
            return { why: `${this.decision.blocked}; type a price in the form, or Skip` };
        }
        // While the ranges are off only the price on the strip is posted, or one the player typed
        if (this._listingPriceIsOurs(modal)) {
            const bid = this._refusedBid(this._latestBook());
            if (bid >= this._onGrid(this.decision.price)) {
                return {
                    why: `a buy offer of ${formatWithSeparator(bid)} is at or over this price; Retry, or type a price`,
                };
            }
            if (!this._formShowsPrice(modal)) {
                return {
                    why:
                        `the form still says ${formatWithSeparator(shownFormPrice(modal))}, not ` +
                        `${formatWithSeparator(this.decision.price)}; press again, or type a price in it`,
                    unpriced: modal,
                };
            }
        }

        const unsafe = this._choiceFormProblem(modal);
        if (unsafe) return { why: unsafe };
        const moved = this.decision?.insta ? null : this._listingPriceMoved(modal);
        if (moved) return { why: moved };

        const button = this._findModalConfirmButton(modal);
        if (!button) return { why: "the modal's own confirm button was not found" };
        if (isButtonDisabled(button)) return { why: "the modal's confirm button is disabled" };
        return { button };
    }

    /**
     * The book and the price the form holds are checked at the press, for every sale to the buy orders and for a
     * chosen listing: price auto-fill or a moved book can leave one that must never be sold at. A chosen listing
     * never goes in where it would sell into a buy order, typed price or not; a typed price is otherwise the player's.
     * @param {HTMLElement} modal - The open sell modal
     * @returns {string|null} Why it may not be pressed
     */
    _choiceFormProblem(modal) {
        if (this.decision?.insta) return this._sellNowFormProblem(modal);
        if (this.decision?.choiceRoute !== 'list') return null;
        const shown = shownFormPrice(modal);
        const bid = this._latestBook()?.bids?.[0]?.price ?? 0;
        // A shortened figure that would not wake may stand for less than it reads
        if (!Number.isFinite(shown) || priceIsAbbreviated(modal)) {
            return 'the price in the form cannot be read exactly; press the price, then Confirm';
        }
        if (bid > 0 && shown <= bid) {
            return (
                `List: ${formatWithSeparator(shown)} would sell straight to the buy order at ` +
                `${formatWithSeparator(bid)}; type a higher price, or Skip`
            );
        }
        if (this._overridden() || this._playerPricedForms.has(modal)) return null;
        const vendor = this._vendorPays();
        if (!(vendor > 0) || floorPriceAfterTax(shown, this._taxRate()) >= vendor) return null;
        return (
            `List: ${formatWithSeparator(shown)} in the form pays less after tax than the vendor ` +
            `(${formatWithSeparator(vendor)}); type a price, or Skip`
        );
    }

    /**
     * Nothing is posted at a price the strip has not shown. A form holding another gets it onto the strip and this
     * press is held; the next one posts at it.
     * @param {HTMLElement} modal - The open listing form
     * @returns {string|null} Why this press is held
     */
    _listingPriceMoved(modal) {
        if (!this.decision || !modal.querySelector('div[class*="MarketplacePanel_priceInputs"]')) return null;
        const held = shownFormPrice(modal);
        // Exactly: a control still asleep on a short figure gets that figure onto the strip first
        if (!(held > 0) || held === this._shownPrice()) return null;
        this._holdShownPrice(modal, held);
        return `the price in the form is ${formatWithSeparator(held)}; press again to post at that`;
    }

    /**
     * A Sell Now form fills every buy order at or above the price it names. At the press the orders are walked again:
     * where they now pay less than the strip says, the strip and the form are brought up to date and this press is
     * held. A form holding another price than the strip's is put right the same way. A price the player typed is
     * theirs once the strip shows it, though never below the usual-price floor.
     * @param {HTMLElement} modal - The open sell modal
     * @returns {string|null} Why this press is held
     */
    _sellNowFormProblem(modal) {
        const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
        if (!row && this.decision.choiceRoute === 'now') return 'Now: the form shows no price; Retry, or Skip';
        const book = this._latestBook();
        const usual = this._usualBounds(book);
        const shown = row ? shownFormPrice(modal) : NaN;
        if (usual && shown < usual.floor && this._playerPricedForms.has(modal)) {
            return `${formatWithSeparator(shown)} in the form is far below the usual price; type a higher one, or Skip`;
        }
        if (this._playerPricedForms.has(modal) && Number.isFinite(shown)) {
            if (formShows(modal, this._shownPrice())) return null;
            this._holdShownPrice(modal, shown);
            return `your price of ${formatWithSeparator(shown)} is now on the strip; press again to sell at it`;
        }
        if (book) {
            const bids = this._countedBids(book, usual);
            if (!bids.length) {
                // Nothing left to sell into: the step is decided again rather than left refusing
                this._redecide();
                // No choice was changed, so the headline does not say one is
                this._changingChoice = false;
                this._render();
                return 'the buy orders moved, so this was decided again; check it, then press again';
            }
            const walk = this._walkBids(bids);
            if (Math.round(walk.avg) < Math.round(this.decision.avgPrice ?? this.decision.price)) {
                this.decision = { ...this.decision, price: walk.price, avgPrice: walk.avg, netAvgPrice: walk.netAvg };
                this._formPrice = null;
                if (row) this._repriceForm(modal);
                return `the buy orders moved, so this now sells at ~${stripPrice(walk.avg)}; press again`;
            }
        }
        if (!row || formShows(modal, this.decision.price)) return null;
        this._formPrice = null;
        const done = this._repriceForm(modal) ? 'is put back' : 'is being put back';
        const was = Number.isFinite(shown) ? formatWithSeparator(shown) : 'empty';
        return `the form's price was ${was} and ${done}; press again`;
    }

    /**
     * Write the step's price into its Sell Now form, and the count back after it.
     * @returns {boolean} Whether the form took it
     */
    _repriceForm(modal) {
        const count = this.current.count;
        const written = this._setModalPrice(modal, this.decision.price);
        setTimeout(() => this._restoreModalQuantity(modal, count), 0);
        return written;
    }

    /** @returns {number} What the vendor pays for one of the step's item */
    _vendorPays() {
        return dataManager.getInitClientData?.()?.itemDetailMap?.[this.current.itemHrid]?.sellPrice || 0;
    }

    /** @returns {number} The market tax on the step's item */
    _taxRate() {
        return this.current.itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
    }

    /**
     * Whether the open modal is a sell form for the queued item at the queued enhancement level.
     * Shared by the press target and the live-count rewrite, so a modal the player opened for
     * something else is judged the same way by both.
     * @param {Element} modal - The open sell modal
     * @returns {string|null} Why it is not the queued sale, or null when it is
     */
    _modalIdentityProblem(modal) {
        // A Buy Now / Buy Listing modal of the same item and level is not ours to touch or to press
        const header = modal.querySelector('div[class*="MarketplacePanel_header"]')?.textContent || '';
        if (!header.includes('Sell Now') && !header.includes('Sell Listing')) {
            return 'the open modal is not a sell form';
        }
        // The step decided between selling now and listing. A form of the other kind is not the sale the
        // strip described: pressing it would fill at the bid where a listing at the ask was chosen
        if (this.decision && !this.decision.vendor && header.includes('Sell Now') !== Boolean(this.decision.insta)) {
            return this.decision.insta
                ? 'the open modal is a listing form, but this step sells instantly'
                : 'the open modal sells instantly, but this step lists';
        }
        const hrid = this._modalItemHrid(modal);
        if (!hrid) return 'the modal does not say what it is selling';
        if (hrid !== this.current.itemHrid) {
            const clientData = dataManager.getInitClientData();
            const name = clientData?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop();
            return `the modal is selling ${name}, not ${this.current.name}`;
        }
        const level = this._modalEnhancementLevel(modal);
        const wanted = this.current.enhancementLevel || 0;
        // No field at all is how an unenhanceable item's modal looks, so it
        // means +0, but only for a step that queued +0. A step that queued an
        // enhanced stack against a modal that will not say its level is a sale
        // whose level nothing has checked, and that is the one this guard is
        // for, so it refuses rather than assuming
        if (level === null) {
            if (wanted !== 0) return 'the modal does not say what enhancement level it is selling';
        } else if (level !== wanted) {
            return `the modal is selling +${level}, not +${wanted}`;
        }
        return null;
    }

    /**
     * The vendor step's counterpart of the modal checks: the game's "Sell For N
     * Coins" button in the open item action menu, or why it may not be pressed.
     *
     * Selectors (assumed from the game's markup, must be checked live): the menu
     * is `[class*="Item_actionMenu"]` (the one `_openVendorSell` waits for); the
     * item is read from its icon `svg use` href, falling back to the header
     * name equalling the queued item's name; the quantity is the menu's first
     * input; the button is found by its label `Sell For <amount> Coin(s)`, never
     * by position.
     *
     * The button is two-step in game: "Sell For N Coins" (first click only arms
     * it, no request) then "Confirm Sell For N Coins" (second click sells).
     *
     * @returns {{button: HTMLButtonElement, armed: boolean}|{why: string}}
     */
    _vendorConfirmTarget() {
        const menu = document.querySelector('[class*="Item_actionMenu"]');
        if (!menu) return { why: 'the item menu is not open' };
        // The vendor path only opens +0 stacks, so an enhanced step or a menu
        // showing a level is a sale this guard did not queue. The menu header
        // always carries the level span, empty for a +0 item, so only its text counts
        if ((this.current.enhancementLevel || 0) !== 0 || shownEnhancementLevel(menu) > 0) {
            return { why: 'the item menu is for an enhanced item, not the queued +0 stack' };
        }

        const hrid = this._modalItemHrid(menu);
        if (hrid) {
            if (hrid !== this.current.itemHrid) {
                const name = dataManager.getInitClientData()?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop();
                return { why: `the item menu is for ${name}, not ${this.current.name}` };
            }
        } else if (!this.current.name || this._menuTitleName(menu) !== this.current.name) {
            return { why: 'the item menu does not say what it is selling' };
        }

        const input = menu.querySelector('input');
        const quantity = input ? parseInt(String(input.value).replace(/[^0-9-]/g, ''), 10) : NaN;
        if (!Number.isFinite(quantity)) return { why: 'the item menu quantity cannot be read' };
        // "All" sells the whole stack, so anything kept back at press time is a sale this must not make
        if (this._keptNow() > 0) return { why: `part of this stack is kept for ${this._keptFor()}` };
        if (quantity !== this.current.count) {
            // The menu is filled with "All", so a stack that grew (or shrank) since the queue was built shows
            // its live size. That is still the queued stack — taken as the count only when it is exactly what
            // inventory holds of this +0 item right now; anything else is a menu this did not fill.
            if (!(quantity > 0) || quantity !== this._liveCount()) {
                return { why: `the item menu says ${quantity}, not the queued ${this.current.count}` };
            }
            this.current.count = quantity;
        }

        // Found by the number it prints, not by its words, so a game running in Chinese is read the same
        // way: no other button in this menu carries a figure. Several would be a menu this does not know.
        const found = Array.from(menu.querySelectorAll('button')).filter(
            (btn) => !String(btn.className || '').includes('mwi-') && vendorLabel(btn)
        );
        const button =
            found.length <= 1
                ? found[0]
                : found.find((btn) => String(btn.className || '').includes('Button_sell')) ||
                  found.find((btn) => /^(confirm\s+)?sell for\b/i.test(btn.textContent.trim()));
        if (!button) return { why: "the item menu's Sell For button was not found" };
        // clickThroughReact calls the React handler directly, which would sail past a disabled button
        if (isButtonDisabled(button)) return { why: "the item menu's Sell For button is disabled" };
        const armed = this._vendorButtonArmed(button);

        const amount = vendorLabel(button).amount;
        const { value: shown, mantissa, places, abbreviated } = parseVendorAmount(amount);
        const expected = this.current.count * (this.decision?.price || 0);
        if (!Number.isFinite(shown) || !(expected > 0)) return { why: 'the Sell For amount cannot be read' };
        // An abbreviated label ("863K") stands for a range, not a point: one unit of its last printed digit. The
        // game truncates (863,584 reads "863K", measured live), though a rounded read ("864K") has been assumed
        // before, so accept both: [shown - half a unit, shown + a unit). A label with no suffix is the exact total.
        const unit = abbreviated ? (shown / (mantissa || 1)) * 10 ** -places : 0;
        if (abbreviated ? expected < shown - unit / 2 || expected >= shown + unit : shown !== expected) {
            return { why: `Sell For says ${amount}, not the queued ${formatKMB(expected)}` };
        }
        return { button, armed };
    }

    /**
     * Whether the vendor button has been armed (relabeled by its first click). The English label says so
     * outright ("Confirm Sell For"); in any other language the label's words are not known, so the button
     * is armed once its label, with the total blanked out, no longer matches the one first seen on it.
     * @param {HTMLButtonElement} button - The vendor button
     * @returns {boolean}
     */
    _vendorButtonArmed(button) {
        if (/^confirm\b/i.test(button.textContent.trim())) return true;
        const shape = vendorLabel(button)?.shape;
        if (!this._vendorShapes) this._vendorShapes = new WeakMap();
        let first = this._vendorShapes.get(button);
        if (first === undefined) {
            // A button met for the first time is taken for unarmed only when nothing better is known. A menu this
            // run opened itself was seen unarmed (see `_noteFreshVendorMenu`), and every menu draws the same
            // words, so that shape is the baseline for a button that is already armed when first looked at.
            first = this._vendorUnarmedShape ?? shape;
            this._vendorShapes.set(button, first);
        }
        return shape !== first;
    }

    /**
     * Remember what an unarmed vendor button looks like in this language. Called for a menu the run opened
     * itself, whose Sell For button has not been clicked yet, so it is unarmed whatever its words.
     * @param {Element} menu - The freshly opened item menu
     */
    _noteFreshVendorMenu(menu) {
        if (!this._vendorShapes) this._vendorShapes = new WeakMap();
        for (const button of menu.querySelectorAll('button')) {
            const shape = vendorLabel(button)?.shape;
            if (shape === undefined || /^confirm\b/i.test(button.textContent.trim())) continue;
            // Already seen means the arming click was caught before this ran, and that sighting was pre-click
            if (!this._vendorShapes.has(button)) this._vendorShapes.set(button, shape);
            this._vendorUnarmedShape = this._vendorShapes.get(button);
        }
    }

    /**
     * Press the game's confirm button for this step.
     *
     * It presses rather than sells: the modal closing is still the only thing
     * that advances the walk, so this route and a press of the game's own
     * button are the same single path. Once per step — the button disables
     * itself and the step key makes a second press a no-op even if it does not.
     */
    /**
     * Before a market confirm, sell the stack as it stands now: the quantity was queued when the step was
     * prepared, and production or loot can move it before the press. Gone: the step is skipped. Changed: the
     * step takes the live count and the modal's quantity is rewritten, for the caller to hold the press; if
     * the modal will not take it, the press refuses with the leftover named, so no remainder is left unsaid.
     * The vendor step does the same check in its own target.
     *
     * An item still being produced grows between any two presses, so a step already held once sells the count
     * on the strip, and the rest is offered as after any sale. Not so where units of a canceled listing have come
     * in since.
     * @returns {boolean} True when the press may go on to the modal checks
     */
    _syncLiveCountForConfirm() {
        if (this.decision?.vendor) return true;
        const live = this._liveCount();
        if (live <= 0) {
            // The modal is closed only when it is the sell form this step opened; one the player swapped in
            // is theirs and stays open, the way the changed-count path leaves it
            const openModal = document.querySelector('[class*="Modal_modalContainer"]');
            const ours = !openModal || !this._modalIdentityProblem(openModal);
            // Still in the bag but all of it kept back now (a craft queued or a reservation made since the step
            // opened): said and counted as held, the way the step's own start says it, not as gone
            const raw = this._rawLiveCount();
            if (raw > 0 && this._keptNow() > 0) {
                this._countKeptAsHeld(raw);
                this._skip(`held for ${this._keptFor()}`, ours);
                return false;
            }
            this._skip('no longer in inventory', ours);
            return false;
        }
        const queued = this.current.count;
        if (live === queued) return true;
        const arrived = this._canceledArrived();
        const held = this._countHeld;
        if (live > queued && held?.step === this._opSeq && arrived <= held.arrived) return true;
        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        // A modal the player opened for another item or level is theirs: its quantity is not ours to
        // rewrite, so the press refuses the way the target check does and leaves it exactly as it was
        const wrong = modal ? this._modalIdentityProblem(modal) : null;
        if (wrong) {
            this.confirmNote = wrong;
            this._render();
            return false;
        }
        const refreshed = this._refreshDecisionForCount(live, modal);
        if (refreshed.why) {
            this.confirmNote = refreshed.why;
            this._render();
            return false;
        }
        this.current.count = live;
        this._countHeld = { step: this._opSeq, arrived };
        const input = modal ? marketplaceShortcuts.findQuantityInput(modal) : null;
        if (input) {
            nativeInputValueSetter.call(input, String(live));
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        // The game may work the quantity out again once it takes a new price, so the count is put back after that
        if (refreshed.repriced) setTimeout(() => this._restoreModalQuantity(modal, live), 0);
        const shown = modal ? this._modalQuantity(modal) : null;
        if (shown === live) {
            if (!refreshed.warning && !refreshed.repriced) return true;
            // The modal now holds the new count and price, so the game's own button sells what the strip says. A new
            // price is only the order's once the game has taken it, so this press never sells at it either
            this.confirmNote = refreshed.warning
                ? `${refreshed.warning}; press again to sell anyway`
                : `the stack changed from ${queued} to ${live}, so the minimum price is now ` +
                  `${formatKMB(this.decision.price)}; press again to sell`;
            this._render();
            return false;
        }
        this.confirmNote =
            shown !== null && shown < live
                ? `the stack is now ${live} but the modal only takes ${shown}; ${live - shown} would be left over`
                : `the stack changed from ${queued} to ${live}; the modal quantity could not be updated`;
        this._render();
        return false;
    }

    /**
     * Walk the order book the step was decided on again for a changed stack. The insta price is the
     * bid level that covers the whole count, so a bigger stack can need a lower level than the one the
     * modal was given; selling at the old price would fill only part of it. A switch between insta and
     * listing, or a price the modal will not take, refuses rather than submit a stale decision.
     * @param {number} live - The stack as it stands now
     * @param {HTMLElement|null} modal - The open sell modal
     * @returns {{why?: string, warning?: string, repriced?: boolean}} A reason when the press must refuse; the
     *   decision is replaced otherwise, with `warning` when the new decision carries one the old did not, and
     *   `repriced` when the form was given a new price
     */
    _refreshDecisionForCount(live, modal) {
        // Without the saved book (a vendor step, or a decision made some other way) there is nothing to walk
        if (!this._book || !this.decision || this.decision.vendor) return {};
        const queued = this.current.count;
        this.current.count = live;
        let next;
        try {
            next = this._evaluateBook(this._book);
        } finally {
            this.current.count = queued;
        }
        if (!next) return { why: `the stack changed from ${queued} to ${live} and the order book has no orders left` };
        if (next.insta !== this.decision.insta) {
            return {
                why:
                    `the stack changed from ${queued} to ${live}, which would now ` +
                    `${next.insta ? 'sell instantly' : 'be listed'} instead; skip this one and run it again`,
            };
        }
        const repriced = next.insta && next.decision.price !== this.decision.price;
        if (repriced) {
            if (!modal || !this._setModalPrice(modal, next.decision.price)) {
                return {
                    why:
                        `the stack changed from ${queued} to ${live} and needs a minimum price of ` +
                        `${formatKMB(next.decision.price)}, which the modal would not take; press again`,
                };
            }
        }
        const newlyWarned = Boolean(next.decision.warning) && !this.decision.warning;
        // A form already written to at the market's new price stays held at it
        const held = this.decision.exact && !next.insta && !next.decision.blocked;
        this.decision = held ? { ...next.decision, exact: true } : next.decision;
        // A warning the press would act on without the strip ever having shown it: the caller applies the new
        // count, then says it and holds the sale for the next press
        return newlyWarned ? { warning: next.decision.warning, repriced } : { repriced };
    }

    /**
     * Put the count back into a sell form that took a new price, unless the step or the form has moved on.
     * @param {HTMLElement} modal - The sell modal that was repriced
     * @param {number} count - The count the step sells
     */
    _restoreModalQuantity(modal, count) {
        if (!modal.isConnected || this.current?.count !== count || this._modalIdentityProblem(modal)) return;
        const input = marketplaceShortcuts.findQuantityInput(modal);
        if (!input || this._modalQuantity(modal) === count) return;
        nativeInputValueSetter.call(input, String(count));
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    /**
     * Write a price into the open sell modal's price field, waking the field first if it is still the
     * display the game draws until it is clicked, and have the game take it as the order's price. Same setter
     * and event as the prefill. The game takes it a moment later, so the same press must not go on to sell.
     * @param {HTMLElement} modal - The open sell modal
     * @param {number} price - The minimum price to sell at
     * @returns {boolean} Whether the field now shows the price
     */
    _setModalPrice(modal, price) {
        const row = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
        if (!row) return false;
        let input = row.querySelector('input');
        if (!input) {
            row.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.click();
            input = row.querySelector('input');
        }
        if (!input) return false;
        setReactInputValue(input, String(price), { focus: false });
        // A field that shows the price abbreviated cannot be read back; one that shows digits must match
        const shown = String(input.value);
        if (!/[a-z]/i.test(shown) && parseInt(shown.replace(/[^0-9]/g, ''), 10) !== price) return false;
        // Left as typed, the box shows the new price while the game still sells at the old one
        commitPriceInput(input);
        return true;
    }

    /**
     * Whether an open form's price is still this step's to set: a listing decided while the price ranges are off, in a
     * form the player has not priced themselves.
     * @param {HTMLElement} modal - The open sell modal
     * @returns {boolean}
     */
    _listingPriceIsOurs(modal) {
        return Boolean(this.decision?.exact) && !this._playerPricedForms.has(modal);
    }

    /**
     * Put the decided price into the listing form, while the price ranges are off. Left alone, the form opens at the
     * lowest offer of the moment, or wherever price auto-fill puts it.
     * @param {HTMLElement} modal - The open sell modal
     */
    _writeListingPrice(modal) {
        const opSeq = this._opSeq;
        const mayWrite = () =>
            opSeq === this._opSeq &&
            this._listingPriceIsOurs(modal) &&
            !this._modalIdentityProblem(modal) &&
            !this._formShowsPrice(modal);
        if (mayWrite()) setFormPrice(modal, this.decision.price, mayWrite);
    }

    /**
     * Keep the open form at the price the strip shows. Price auto-fill fills a form from the book of the moment, and
     * can get to it after this step's price went in: the game's own post button would then sell at that.
     * @param {HTMLElement} modal - The open sell modal
     */
    _holdListingPrice(modal) {
        this._stopHoldingListingPrice();
        const opSeq = this._opSeq;
        this._listingHold = setInterval(() => {
            if (!modal.isConnected || opSeq !== this._opSeq) {
                this._stopHoldingListingPrice();
                return;
            }
            if (this._listingPriceIsOurs(modal) && !this._formShowsPrice(modal)) {
                this._writeListingPrice(modal);
            }
            this._noteHeldPrice(modal);
        }, 300);
    }

    /**
     * Keep the strip on the price the form really holds, where that is not the decided one: the game's own fill,
     * price auto-fill and the player can each leave another. A Sell Now form is read only once the player priced it.
     * @param {HTMLElement} modal - The open sell modal
     */
    _noteHeldPrice(modal) {
        const decision = this.decision;
        if (this.state !== 'awaiting_confirm' || !decision || decision.vendor) return;
        if (decision.insta && !this._playerPricedForms.has(modal)) return;
        if (this._modalIdentityProblem(modal)) return;
        // While this step's own price is still to be written, what the form holds is not news
        if (this._listingPriceIsOurs(modal) && !this._formShowsPrice(modal)) return;
        const held = shownFormPrice(modal);
        // A sleeping control's short figure that fits what the strip says is no change
        if (!(held > 0) || formShows(modal, this._shownPrice())) return;
        this._holdShownPrice(modal, held);
    }

    /** Put the form's price on the strip */
    _holdShownPrice(modal, held) {
        const price = held === this.decision.price ? null : held;
        this._formPrice =
            price === null ? null : { decision: this.decision, price, typed: this._playerPricedForms.has(modal) };
        this._render();
    }

    /** @returns {number|null} The form's own price for the decision in hand, when it is not the decided one */
    _heldPrice() {
        return this._formPrice && this._formPrice.decision === this.decision ? this._formPrice.price : null;
    }

    /** @returns {number} The price the strip names for the step; for an untyped Sell Now, the form's minimum */
    _shownPrice() {
        return this._heldPrice() ?? this.decision.price;
    }

    /** @returns {number} The figure on the strip: a Sell Now step names what the orders pay on average */
    _stripPrice() {
        const { decision } = this;
        return this._heldPrice() ?? (decision?.insta && decision.avgPrice ? decision.avgPrice : decision?.price || 0);
    }

    /** Run by every draw: when the price on the strip goes down, whatever took it down but the player's own typing */
    _notePriceShown() {
        if (this.state !== 'awaiting_confirm' || !this.decision || this.decision.vendor) return;
        const price = this._stripPrice();
        const typed = this._heldPrice() !== null && this._formPrice.typed;
        const before = this._priceShown;
        if (before?.step === this._opSeq && price < before.price && !typed) this._droppedAt = Date.now();
        this._priceShown = { step: this._opSeq, price };
    }

    _stopHoldingListingPrice() {
        clearInterval(this._listingHold);
        this._listingHold = null;
    }

    /**
     * The order book of this step's item as the game last sent it, else the one the step was decided on.
     * @returns {Object|null}
     */
    _latestBook() {
        const sent = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
        const level = this.current.enhancementLevel || 0;
        const book = (sent?.itemHrid === this.current.itemHrid && sent.orderBooks?.[level]) || this._book;
        return this._withoutCanceled(book);
    }

    /**
     * The best buy offer, when it is one Bulk Sell will not sell into: far below the usual price.
     * @param {Object|null} book - The item's order book
     * @returns {number} 0 when there is none, or while the ranges are on
     */
    _refusedBid(book) {
        const usual = book ? this._usualBounds(book) : null;
        const bid = book?.bids?.[0]?.price ?? 0;
        return usual && bid < usual.floor ? bid : 0;
    }

    /**
     * What a listing that follows the lowest offer goes in at. It steps under that offer only while that stays above
     * the best buy offer: on or under it the listing would sell straight into it. Beside the player's own listing it
     * goes in at the same price.
     * @param {Object|null} book - The item's order book
     * @returns {number|null} Null with no sell offers
     */
    _followedPrice(book) {
        const price = followedSellPrice(book, this.current.enhancementLevel || 0, this._undercuts());
        const lowest = book?.asks?.[0]?.price;
        // One's own listing is never undercut, alone at that price or not
        if (price < lowest && ownRowAt(book.asks, lowest, this._ownListings())) return lowest;
        const stepped = price < lowest && price <= (book.bids?.[0]?.price ?? 0) ? lowest : price;
        return stepped;
    }

    /**
     * The price a form takes for this one: an offer off the price grid is snapped down when written into a form.
     * @param {number} price - A price above 0
     * @returns {number}
     */
    _onGrid(price) {
        return Math.max(2, price - (price % priceIncrement(price, this.current.enhancementLevel || 0)));
    }

    /** Whether the open form shows the step's price, as typed or as the form takes it */
    _formShowsPrice(modal) {
        return formShows(modal, this.decision.price) || formShows(modal, this._onGrid(this.decision.price));
    }

    /**
     * Whether a listing would leave the vendor's price on the table: the lowest offer is far below the usual price,
     * and what it pays after tax is less than the vendor pays. An item simply worth about that much is not.
     * @param {Object|null} book - The item's order book
     * @param {number} price - The listing price
     * @returns {boolean}
     */
    _belowVendor(book, price) {
        const usual = this._usualBounds(book);
        if (!usual || !(book?.asks?.[0]?.price < usual.floor)) return false;
        const vendor = dataManager.getInitClientData?.()?.itemDetailMap?.[this.current.itemHrid]?.sellPrice || 0;
        const tax = this.current.itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
        return floorPriceAfterTax(price, tax) < vendor;
    }

    /**
     * Why a listing at this price is not one to post without the player typing it, while the ranges are off.
     * @param {Object|null} book - The item's order book
     * @param {number} price - The listing price
     * @returns {string|null}
     */
    _listingBlock(book, price) {
        if (!(price > 0)) return null;
        // Taking the skipped offer back is the player's own choice, so only the warning stays for it
        if (!this._overridden() && this._belowVendor(book, price)) return BELOW_VENDOR;
        return this._refusedBid(book) >= price
            ? 'the lowest sell offer is at or under a buy offer far below the usual price'
            : null;
    }

    /** Whether this step's player asked for the skipped offer back */
    _overridden() {
        return this._overrideSeq === this._opSeq;
    }

    /** Whether the player's own listings go in one price under the lowest offer */
    _undercuts() {
        return Boolean(config.getSetting('fillMarketOrderPrice')) && listingAutoFillStrategy('sell') === 'undercut';
    }

    /**
     * What this step would list at were nothing skipped, from the last book the game sent.
     * @returns {{book: Object, price: number}|null} Null when the step skips nothing, or cannot be changed now
     */
    _unskippedOffer() {
        if (this.state !== 'awaiting_confirm' || !this.current || this._confirmSent()) return null;
        if (!this.decision?.listFloor || this.decision.insta || this.decision.vendor) return null;
        const { itemHrid } = this.current;
        const level = this.current.enhancementLevel || 0;
        const book = this._latestBook();
        if (!listingPastLowAsk(book, itemHrid, level, this._undercuts())) return null;
        const price = this._followedPrice(book);
        // An override never sells into a far too low buy offer
        return price > 0 && !(this._refusedBid(book) >= price) ? { book, price } : null;
    }

    /**
     * The strip's button: list this step at the offer it skipped, as if the setting were off. Fills the open form
     * and posts nothing. A book that moved since the button was drawn redraws it instead.
     * @param {number} named - The price on the button
     */
    _useSkippedOffer(named) {
        const offer = this._unskippedOffer();
        if (offer?.price !== named) {
            this._render();
            return;
        }
        const opSeq = this._opSeq;
        const level = this.current.enhancementLevel || 0;
        this._overrideSeq = opSeq;
        this._farOffer = null;
        // The button named this price
        this._agreed = null;
        this._book = offer.book;
        this.confirmNote = '';
        const { listFloor: _floor, warning: _warning, blocked: _blocked, held: _held, ...kept } = this.decision;
        const warning = this._belowVendor(offer.book, offer.price)
            ? BELOW_VENDOR
            : this._usualBounds(offer.book)?.warning;
        this.decision = { ...kept, price: offer.price, exact: true, ...(warning ? { warning } : {}) };
        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        if (modal && !this._modalIdentityProblem(modal)) {
            // The press is the newer word than anything typed before it
            this._playerPricedForms.delete(modal);
            markSellSkipOverridden(modal, this.current.itemHrid, level);
            setFormPrice(modal, offer.price, () => opSeq === this._opSeq && !this._modalIdentityProblem(modal));
        }
        this._render();
    }

    /**
     * Hold a Confirm while the open form's price control, showing its price abbreviated, gives up the exact one, then
     * go on with the same press. After {@link EXACT_PRICE_WAIT_MS} the press goes on anyway, judged on the digits
     * the form shows.
     * @returns {boolean} True when the press is being held
     */
    _awaitExactPrice() {
        if (this._priceWait) return true;
        if (this._priceWaited) return false;
        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        // Every form is compared with the strip's price at the press, so each needs its exact figure
        const judged = modal && this.decision && !this.decision.vendor;
        if (!judged || this._modalIdentityProblem(modal)) return false;
        wakeAbbreviatedPrice(modal);
        if (!priceIsAbbreviated(modal)) return false;
        const opSeq = this._opSeq;
        let waited = 0;
        this._priceWait = setInterval(() => {
            waited += EXACT_PRICE_POLL_MS;
            if (opSeq === this._opSeq && priceIsAbbreviated(modal) && waited < EXACT_PRICE_WAIT_MS) return;
            this._stopAwaitingPrice();
            if (opSeq !== this._opSeq) return;
            this._priceWaited = true;
            try {
                this._onConfirmClick();
            } finally {
                this._priceWaited = false;
            }
        }, EXACT_PRICE_POLL_MS);
        return true;
    }

    _stopAwaitingPrice() {
        clearInterval(this._priceWait);
        this._priceWait = null;
    }

    _onConfirmClick() {
        // A press while the vendor button is mid-arming would find it already
        // armed and sell, then the waiting press would sell again
        if (this._confirmSent() || this._vendorArming) return;
        // A lock landing in the gap between the modal opening and this click is
        // caught here too — see `_isCurrentLocked` — rather than only refusing the
        // press: the server would reject the sale either way, and a refusal note
        // the player has to notice and then press Skip for is a worse outcome than
        // the run just moving on, the same way an unmarketable item already does.
        if (this._isCurrentLocked()) {
            this._skipLockedCurrent();
            return;
        }
        if (this._isCurrentFavorite()) {
            this._skipFavoriteCurrent();
            return;
        }
        if (this._hasLeftTab()) {
            this._skipLeftCurrent();
            return;
        }
        if (this._isCurrentHeld()) {
            this._skipHeldCurrent();
            return;
        }
        const shown = this.current.count;
        if (!this._syncLiveCountForConfirm()) return;
        if (this._holdForCanceled(this.current.count > shown)) return;
        if (this._holdForMarket(shown)) return;
        if (this._awaitExactPrice()) return;
        const target = this._confirmTarget();
        if (target.why) {
            // Said on the strip rather than swallowed: a button that does
            // nothing and explains nothing is one you press again harder
            this.confirmNote = target.why;
            this._render();
            if (target.unpriced) this._writeListingPrice(target.unpriced);
            return;
        }
        // The vendor button is two-step: the first click only arms it (no game
        // request), the second sells. One press of ours must be one sale, so the
        // arming click is followed by a bounded wait for the armed label.
        if (target.armed === false) {
            this._armVendorThenPress(target.button);
            return;
        }
        // Armed already (by the player's own Sell For click, perhaps a moment ago): the game ignores a
        // confirm landing right after the arming, so it stands for the settle interval here too
        if (target.armed === true) {
            this._pressArmedVendorAfterSettle();
            return;
        }
        this._pressConfirm(target.button);
    }

    /**
     * Press an already-armed vendor button once it has stood for `VENDOR_CONFIRM_SETTLE_MS`, checking
     * again that the step, the menu and the armed button are all still the ones this press is for.
     */
    async _pressArmedVendorAfterSettle() {
        if (this._vendorArming) return;
        const key = this._stepKey();
        // The player may press the armed button themselves during the wait. Whether that click is the
        // sale depends on how long the button had stood armed, which `_trackVendorArming` recorded; an
        // arming it never saw is treated as long past
        const wait = this._beginVendorWait(key);
        const watch = wait.watch;
        watch.armedAt = this._vendorArmedAt;
        try {
            await new Promise((resolve) => setTimeout(resolve, VENDOR_CONFIRM_SETTLE_MS));
            if (!wait.live() || this.state !== 'awaiting_confirm' || this._stepKey() !== key || this._confirmSent())
                return;
            if (watch.menuClicked) {
                this.confirmNote = 'the item menu was clicked while Confirm waited, so it pressed nothing';
                this._render();
                return;
            }
            const settled = this._confirmTarget();
            if (settled.why || !settled.armed) {
                this.confirmNote = settled.why || 'the Sell For button was no longer armed, so it pressed nothing';
                this._render();
                return;
            }
            // Favorite is not enforced by the game the way Lock is: a mark landing during the settle
            // wait would otherwise still sell, so it is checked again right before the press
            if (this._isCurrentFavorite()) {
                this._skipFavoriteCurrent();
                return;
            }
            if (this._hasLeftTab()) {
                this._skipLeftCurrent();
                return;
            }
            if (this._isCurrentHeld()) {
                this._skipHeldCurrent();
                return;
            }
            this._pressConfirm(settled.button);
        } finally {
            this._endVendorWait(wait);
        }
    }

    /**
     * Start a vendor press's wait: mark arming in progress and watch the item menu. The wait is
     * registered so `_clearTransient` (Stop, Skip, teardown) can end it at once: its listener comes
     * down, the arming flag clears for a restarted run, and `live()` turns false so the sleeping
     * press returns without touching the new run's state.
     * @param {string} key - The step key the waiting press belongs to
     * @returns {{watch: Object, live: Function}} The wait
     */
    _beginVendorWait(key) {
        this._cancelVendorWait();
        const watch = this._watchMenuClicks(key);
        const wait = { watch, cancelled: false, live: () => !wait.cancelled };
        this._vendorWait = wait;
        this._vendorArming = true;
        // Retry holds off while the arming wait runs, so the strip is redrawn to say so
        this._render();
        return wait;
    }

    /** End a vendor press's wait; a wait already cancelled leaves the flags to whoever owns them now */
    _endVendorWait(wait) {
        wait.watch.stop();
        if (this._vendorWait !== wait) return;
        this._vendorWait = null;
        this._vendorArming = false;
        this._render();
    }

    _cancelVendorWait() {
        const wait = this._vendorWait;
        if (!wait) return;
        wait.cancelled = true;
        wait.watch.stop();
        this._vendorWait = null;
        this._vendorArming = false;
    }

    /**
     * Watch for clicks inside the item menu while a vendor press waits. The player's own click on the
     * armed "Confirm Sell For" button is that step's sale: it is let through, the step counts as sent
     * and the guard goes up (a listener added mid-dispatch skips this event), so a second click or a
     * double-click's other half is swallowed and our own press never follows. Clicks made while
     * `watch.ownClick` is set are ours and ignored.
     *
     * Except a click within `VENDOR_CONFIRM_SETTLE_MS` of the arming (`watch.armedAt`): the
     * game may ignore that one, so it only cancels our press and the step stays unsent — the button
     * stays clickable for a retry, and a sale that did go through closes the menu, which advances the
     * step anyway.
     * @param {string} key - The step key the waiting press belongs to
     * @returns {{menuClicked: boolean, ownClick: boolean, armedAt: number|null, stop: Function}} Live
     *   watch state
     */
    _watchMenuClicks(key) {
        const watch = { menuClicked: false, ownClick: false, armedAt: null, stop: null };
        const onClick = (event) => {
            if (watch.ownClick || !event.target?.closest?.('[class*="Item_actionMenu"]')) return;
            watch.menuClicked = true;
            const sold = event.target.closest('button');
            const early = watch.armedAt !== null && Date.now() - watch.armedAt < VENDOR_CONFIRM_SETTLE_MS;
            if (sold && !early && vendorLabel(sold) && this._vendorButtonArmed(sold)) {
                this._confirmedStep = key;
                this._guardSale(sold);
                this._render();
            }
        };
        document.addEventListener('click', onClick, true);
        watch.stop = () => document.removeEventListener('click', onClick, true);
        return watch;
    }

    /**
     * Record when the item menu's vendor button is armed (a click on an unarmed "Sell For"), by the
     * player or by us, for as long as this vendor step lasts. The game ignores a confirm landing soon
     * after the arming, so a player's own confirm click is only taken as the sale once the button has
     * stood armed for `VENDOR_CONFIRM_SETTLE_MS` — see `_watchMenuClicks`.
     */
    _trackVendorArming() {
        this._stopTrackingVendorArming();
        this._vendorArmedAt = null;
        const onClick = (event) => {
            const button = event.target?.closest?.('[class*="Item_actionMenu"] button');
            if (button && vendorLabel(button) && !this._vendorButtonArmed(button)) this._vendorArmedAt = Date.now();
        };
        document.addEventListener('click', onClick, true);
        this._vendorArmTracker = onClick;
    }

    _stopTrackingVendorArming() {
        if (!this._vendorArmTracker) return;
        document.removeEventListener('click', this._vendorArmTracker, true);
        this._vendorArmTracker = null;
        this._vendorArmedAt = null;
    }

    /**
     * Whether Bulk Sell has already put a form's price to the player: the step's price, untouched, that the strip
     * warned about or asked a second press for. A price it only followed was never asked about.
     * @param {Element} modal - The form
     * @param {number} price - Its price
     * @returns {boolean}
     */
    _agreesToPrice(modal, price) {
        return (
            this.state === 'awaiting_confirm' &&
            Boolean(this.current) &&
            Boolean(this.decision) &&
            !this.decision.vendor &&
            this.decision.price === price &&
            (Boolean(this.decision.warning) || this._askedPrice === `${this._stepKey()}|${price}`) &&
            !this._playerPricedForms.has(modal) &&
            !this._modalIdentityProblem(modal)
        );
    }

    /** Mark the step sent and press the game's button — the one game action of this step */
    _pressConfirm(button) {
        // Last line of defense for every route here: the button can be disabled between the target check and
        // the press (the arming wait, the settle wait), and the React-handler press ignores `disabled`
        if (isButtonDisabled(button)) {
            this.confirmNote = 'the confirm button is disabled, so it pressed nothing';
            this._render();
            return;
        }
        // A press that announces nothing leaves nothing of an earlier post to take back
        this._retractPost = null;
        // Read before the press: the label is what says this is the vendor sale
        const vendorSale = !!this.decision?.vendor && !!vendorLabel(button);
        const form = button.closest('[class*="Modal_modalContainer"]');
        // A price the player changed to one far off is asked about first, as their own press of the form is
        const question = vendorSale ? null : priceSlipHooks.hold?.(form);
        if (question) {
            this.confirmNote = question;
            this._render();
            return;
        }
        const untold = vendorSale ? null : this._announcePost(form);
        if (untold) {
            this.confirmNote = untold;
            this._render();
            return;
        }
        this.confirmNote = '';
        this._confirmedStep = this._stepKey();
        this._watchForRefusal();
        this._rearmCloseWatch();
        // Through the game's own handler, before the strip is redrawn. The vendor's Confirm Sell For
        // ignores a click without isTrusted (measured on the test server, 2026-10-02), and a market
        // confirm sent by a scripted click that comes late after the player's is silently dropped. Still
        // one press of ours for one sale.
        if (vendorSale) clickThroughReact(button, { reactFirst: true });
        else this._pressMarketConfirmNext();
        if (vendorSale) this._render();
        // Both routes (already armed, or armed by us) end here, so one place guards them
        if (vendorSale) this._guardSale(button);
    }

    /**
     * The market half of {@link _pressConfirm}: after Toolasha's own click handler has returned (so a
     * quantity just rewritten has been taken in by the game), press the live confirm, then redraw. Handed
     * back unpressed when the form changed meanwhile, or the page was too busy to press in time.
     */
    _pressMarketConfirmNext() {
        const key = this._confirmedStep;
        const generation = this._opSeq;
        const clickedAt = Date.now();
        const retract = this._retractPost;
        setTimeout(() => {
            if (
                generation !== this._opSeq ||
                this.state !== 'awaiting_confirm' ||
                this._confirmedStep !== key ||
                this._stepKey() !== key
            ) {
                retract?.();
                return;
            }
            // The marks can move between the press and this task
            if (this._hasLeftTab()) {
                retract?.();
                this._stopWatchingRefusal();
                this._confirmedStep = null;
                this._skipLeftCurrent();
                return;
            }
            const target = this._confirmTarget();
            let why = target.why || '';
            if (!why && Date.now() - clickedAt > PRESS_MAX_LAG_MS) {
                why = 'the page was too busy to send it in time, so press again';
            }
            const options = { reactFirst: true, ownHandlerOnly: true };
            if (!why && clickThroughReact(target.button, options) === 'none') {
                why = 'the game’s confirm could not be pressed, so press it yourself';
            }
            if (why) {
                retract?.();
                this._stopWatchingRefusal();
                this._confirmedStep = null;
                this.confirmNote = why;
            }
            this._render();
        }, 0);
    }

    /**
     * Listen for the server refusing the sale just pressed (locked item, order not fulfilled,
     * listing cap, spam protection). Without it a refused press looks like a slow server: the step
     * stays "confirm sent" with Confirm disabled until the player skips it. Live only for the step
     * pressed and a short window after the press; one refusal ends it.
     */
    _watchForRefusal() {
        this._stopWatchingRefusal();
        const stepKey = this._confirmedStep;
        const retract = this._retractPost;
        this._refusalUnsub = onServerNotice((notice) => {
            const refused = notice.level === 'error' && SALE_REFUSAL_KEYS.includes(notice.key);
            // The form closes at the press, so a refusal can come after the step has moved off it
            if (refused) retract?.();
            if (this.state !== 'awaiting_confirm' || this._confirmedStep !== stepKey || this._stepKey() !== stepKey) {
                if (refused) this._stopWatchingRefusal();
                return;
            }
            if (!refused) return;
            this._stopWatchingRefusal();
            this._releaseSaleGuard();
            this._confirmedStep = null;
            this.confirmNote = `the game refused the sale (${notice.key.replace('errorNotification.', '')})`;
            this._render();
        });
        // Past this window an error is no longer taken as the answer to this press
        this._refusalTimer = setTimeout(() => this._stopWatchingRefusal(), REFUSAL_WINDOW_MS);
    }

    _stopWatchingRefusal() {
        if (this._refusalTimer) {
            clearTimeout(this._refusalTimer);
            this._refusalTimer = null;
        }
        if (!this._refusalUnsub) return;
        this._refusalUnsub();
        this._refusalUnsub = null;
    }

    /**
     * Arm the vendor's "Sell For" button (UI-only click), wait up to about a
     * second for it to relabel as "Confirm Sell For" with the same amount, then
     * press it once. Not a background loop: bounded, inside the press handler,
     * and it gives up with a stated reason rather than retrying.
     *
     * Any click inside the item menu that is not this method's own ends the
     * wait without pressing. The player's own click on the button we armed is
     * that step's sale, and until the server answers the menu can still show
     * the armed label with the same item and quantity — pressing it then would
     * send a second sale.
     * @param {HTMLButtonElement} button - The unarmed Sell For button
     */
    async _armVendorThenPress(button) {
        if (this._vendorArming) return;
        const key = this._stepKey();
        const wait = this._beginVendorWait(key);
        const watch = wait.watch;
        try {
            watch.ownClick = true;
            watch.armedAt = Date.now();
            try {
                button.click();
            } finally {
                watch.ownClick = false;
            }
            let result = { why: 'the Sell For button did not arm in time' };
            for (let waited = 0; waited <= VENDOR_ARM_WAIT_MS; waited += VENDOR_ARM_POLL_MS) {
                await new Promise((resolve) => setTimeout(resolve, VENDOR_ARM_POLL_MS));
                if (!wait.live() || this.state !== 'awaiting_confirm' || this._stepKey() !== key || this._confirmSent())
                    return;
                if (watch.menuClicked) {
                    result = { why: 'the item menu was clicked while Confirm waited, so it pressed nothing' };
                    break;
                }
                const again = this._confirmTarget();
                // A refusal (amount changed, menu gone) ends the wait; an
                // unarmed-but-valid button is just not relabeled yet
                if (again.why || again.armed) {
                    result = again;
                    break;
                }
            }
            if (result.why) {
                this.confirmNote = result.why;
                this._render();
                return;
            }
            // Let the armed button stand before pressing it (see VENDOR_CONFIRM_SETTLE_MS), then check
            // again that nothing moved meanwhile
            await new Promise((resolve) => setTimeout(resolve, VENDOR_CONFIRM_SETTLE_MS));
            if (!wait.live() || this.state !== 'awaiting_confirm' || this._stepKey() !== key || this._confirmSent())
                return;
            if (watch.menuClicked) {
                this.confirmNote = 'the item menu was clicked while Confirm waited, so it pressed nothing';
                this._render();
                return;
            }
            const settled = this._confirmTarget();
            if (settled.why || !settled.armed) {
                this.confirmNote = settled.why || 'the Sell For button was no longer armed, so it pressed nothing';
                this._render();
                return;
            }
            // Favorite is not enforced by the game the way Lock is: a mark landing during the settle
            // wait would otherwise still sell, so it is checked again right before the press
            if (this._isCurrentFavorite()) {
                this._skipFavoriteCurrent();
                return;
            }
            if (this._hasLeftTab()) {
                this._skipLeftCurrent();
                return;
            }
            if (this._isCurrentHeld()) {
                this._skipHeldCurrent();
                return;
            }
            this._pressConfirm(settled.button);
        } finally {
            this._endVendorWait(wait);
        }
    }

    /**
     * After our press the menu still shows the armed Confirm Sell For button
     * until the server answers, so a player click (or one queued behind ours)
     * landing on it would send a second sale. Swallow clicks on that button in
     * the capture phase until the menu closes or the button is detached or
     * relabeled away from "Confirm Sell For", or the run is stopped/skipped
     * (_clearTransient). No wall-clock release: a slow server leaves the same
     * armed button open for as long as it takes.
     * @param {HTMLButtonElement} sold - The button our press clicked
     */
    _guardSale(sold) {
        this._releaseSaleGuard();
        const menuOpen = () => !!document.querySelector('[class*="Item_actionMenu"]');
        const onClick = (event) => {
            const target = event.target?.closest?.('[class*="Item_actionMenu"] button');
            if (!target || !vendorLabel(target)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        document.addEventListener('click', onClick, true);
        const poll = setInterval(() => {
            const armed = sold?.isConnected && this._vendorButtonArmed(sold);
            if (!menuOpen() || !armed) this._releaseSaleGuard();
        }, 100);
        this._saleGuard = { onClick, poll };
    }

    _releaseSaleGuard() {
        const guard = this._saleGuard;
        if (!guard) return;
        this._saleGuard = null;
        document.removeEventListener('click', guard.onClick, true);
        clearInterval(guard.poll);
    }

    /**
     * The primary slot's one action, which changes with the state so Confirm
     * and Next can share the same button: Start while idle, Confirm while a
     * sale is awaiting one, Next once the item is dealt with. Skip lives on
     * its own button precisely so it is never what a press here does — a
     * `preparing` click falls through and does nothing, because there is
     * nothing yet to confirm and skipping is the other button's job.
     */
    _onMainClick() {
        // A double press meant for the button's last label is not one for this one
        if (this._mainHeld()) return;
        // The flag is cleared only where the click is consumed: an ignored click
        // (a double-click's second press while `preparing`) must not erase the
        // navigation the first press already made, or a book that then fails
        // would auto-open the next one.
        if (this.state === 'idle' || this.state === 'done') {
            if (this._building) return;
            this._navigatedSinceClick = false;
            this._mainAsked = true;
            this._start();
        } else if (this.state === 'awaiting_next') {
            // Refuse while the late-sale watch runs (the disabled button already does; this covers a direct call)
            if (this._afterCloseWatch) return;
            this._navigatedSinceClick = false;
            this._mainAsked = true;
            // A remainder left by a sale is this same step again, with its live count; anything else moves on
            if (!(this._sellAgain > 0)) this._advance();
            this.state = 'preparing';
            this._render();
            this._prepareCurrent();
        } else if (this.state === 'relisting') {
            this._onRelistClick();
        } else if (this.state === 'awaiting_confirm') {
            this._navigatedSinceClick = false;
            this._onConfirmClick();
        }
    }

    /**
     * Retry: start the current step over from its beginning. Close whatever the step left open, then —
     * after a short wait for that to land — open the item again, fill the amount, and bring the modal back.
     *
     * It never sells. The step's confirm is the same press as ever, so one Retry is at most the one
     * navigation `_prepareCurrent` makes (the one game action of this click), and it is refused outright
     * while a confirm is on its way (see `_retryState`). The wait is a timer rather than an await, and
     * Stop, Skip, a character switch and the setting going off all clear it through `_clearTransient`;
     * it also re-checks that it is still this step's before it acts.
     */
    _onRetryClick() {
        if (!this._retryState().enabled) return;
        const key = this._stepKey();
        // Starting over asks again about a listing that was to be left
        delete this.current.left;
        this._clearTransient();
        this._dismissOpenSurfaces(true);
        // This click's one game action is the navigation the restarted step makes, so a failure along the
        // way waits for the player's Next instead of opening another item's book
        this._navigatedSinceClick = true;
        this._mainAsked = true;
        this.decision = null;
        this.state = 'preparing';
        const opSeq = this._opSeq;
        this.retryTimeout = setTimeout(() => {
            this.retryTimeout = null;
            // Stopped, skipped, switched away from: this restart belongs to a step that is over
            if (opSeq !== this._opSeq || this.state !== 'preparing' || this._stepKey() !== key) return;
            this._prepareCurrent();
        }, RETRY_DELAY_MS);
        this._render();
    }

    async _start() {
        this._clearNote = '';
        const building = {};
        this._building = building;
        // The picker and the button wait: a source picked now would show while the run sells the earlier one
        this._render();
        try {
            await this._buildRun();
        } finally {
            if (this._building === building) {
                this._building = null;
                this._render();
            }
        }
    }

    /** Build the queue from the picked source and open its first item */
    async _buildRun() {
        // A run belongs to the character who pressed Start. Two awaits below —
        // the inventory tab config and the loadout store's readiness — can span
        // a `character_switching` teardown, and everything after them reads the
        // character in hand: `dataManager.characterItems` is the ARRIVING
        // character's bag. A resumed tail therefore built a sell queue out of
        // somebody else's inventory, filtered by the departing character's tab,
        // and drove straight on into `_prepareCurrent()` — navigating the
        // marketplace and prefilling a sell modal for a run nobody started.
        const ticket = captureOwner(this);
        // Until the remembered tab has been read the pick still says All items
        if (this._prefRead) await this._prefRead;
        if (!stillOurs(ticket)) return;
        // Resolve the tab filter first: a Toolasha inventory tab stores plain
        // hrids for +0 items and "hrid+level" for enhanced ones
        let tabItems = null;
        let aboveItems = null;
        // Copies of a divided pile that belong to other tabs, by hold key
        let splitKeep = new Map();
        let watchedHrids = null;
        let tabName = '';
        let waitingForMarks = false;
        const sourceId = this.selectedTabId;
        this._runTab = null;
        if (sourceId === WATCHLIST_SOURCE) {
            watchedHrids = this._watchlistItems();
            tabName = 'Watchlist';
            if (!watchedHrids.size) {
                this.statusNote = 'Nothing on the watchlist';
                this.statusDetail = '';
                this.state = 'idle';
                this._render();
                return;
            }
        } else if (sourceId && sourceId !== 'all') {
            const refusal = this._tabsRefusal();
            if (refusal) {
                this.statusNote = refusal;
                this.statusDetail = '';
                this.state = 'idle';
                this._render();
                return;
            }
            try {
                const tabConfig = await this._readTabConfig();
                if (!stillOurs(ticket)) return;
                const filter = this._tabFilter(tabConfig, sourceId);
                if (!filter) {
                    this.statusNote = 'Selected tab no longer exists';
                    this.statusDetail = '';
                    this.state = 'idle';
                    this._render();
                    this._populateTabSelect();
                    return;
                }
                // Tabs above the selected one act as keep-lists: an item also
                // assigned to any of them is never sold
                ({ tabItems, aboveItems, keep: splitKeep } = filter);
                tabName = filter.tab.name;
                const rule = fillKey(filter.tab);
                waitingForMarks = !picksShown(filter.tab) && !marksOf(filter.tab).some((id) => liveRules()?.has(id));
                this._runTab = {
                    tabId: sourceId,
                    rule,
                    ruled: hasRuleTab(tabConfig.tabs),
                    config: tabConfig,
                };
            } catch (error) {
                console.error('[BulkSellAssistant] Failed to load inventory tab config:', error);
                this.statusNote = 'Could not load tab config';
                this.statusDetail = '';
                this.state = 'idle';
                this._render();
                return;
            }
        }

        // The snapshot store fills from storage asynchronously, and until it has,
        // `getAllSnapshots()` reports an empty {} — which is indistinguishable
        // from "this character has no loadouts". Start pressed in that window
        // built a queue with every piece of loadout gear in it, held back
        // nothing, and said "0 held back" while it did. `whenReady` is what the
        // store offers for exactly this, and it is bounded (it declares itself
        // ready at a deadline), so a store that never loads costs a pause, not
        // a stuck button.
        try {
            await (loadoutSnapshot() || bundledLoadoutSnapshot).whenReady?.();
        } catch (error) {
            console.error('[BulkSellAssistant] Waiting for loadout snapshots failed:', error);
        }
        if (!stillOurs(ticket)) return;

        // The reservation ledger is read before the queue is built: an unread ledger looks empty, and an
        // empty-looking one would offer stock the player reserved. Unreadable means no run, not a guess
        try {
            await ensureReservationsLoaded();
        } catch (error) {
            console.error('[BulkSellAssistant] Loading reservations failed:', error);
        }
        if (!stillOurs(ticket)) return;
        if (!reservationsReadable()) {
            this.statusNote = 'Reservations could not be read';
            this.statusDetail = '';
            this.state = 'idle';
            this._render();
            return;
        }

        // Read before the first decision; unreadable is Auto for every item, and the strip says so
        await sellChoices.load();
        if (!stillOurs(ticket)) return;

        const clientData = dataManager.getInitClientData();
        // Gear saved into a loadout is gear you are still using — just not right
        // now. Through the hold mechanism rather than a filter of its own, so it
        // is counted and reported like every other claim on the inventory.
        const providers = new Map(this.holdProviders);
        // Read once so the names behind each key can be reported alongside the keys
        const loadoutClaims = loadoutHolds();
        const loadoutsByKey = new Map();
        for (const { key, loadout } of loadoutClaims) {
            if (!loadoutsByKey.has(key)) loadoutsByKey.set(key, new Set());
            if (loadout) loadoutsByKey.get(key).add(loadout);
        }
        providers.set('loadouts', () => loadoutClaims.map((claim) => claim.key));
        // Recorded per build rather than read at render time, so the strip
        // reports the run it is describing and not the setting as it stands now
        this.loadoutsChecked = loadoutsChecked();
        const holds = this._readHolds(providers);
        let held = 0;
        let enhanced = 0;
        let locked = 0;
        let favorite = 0;
        // Read now, per queue build, so a settings change applies to the next run without a reload
        const holdFavorites = favoritesHeld();
        const heldLoadouts = new Set();
        // Read once per queue build, not per stack: the queue's inputs walk every queued action
        let queuedInputs = null;
        try {
            queuedInputs = calculateQueuedMaterialsForAction(null);
        } catch (error) {
            console.error('[BulkSellAssistant] Reading the action queue failed; nothing held back for it:', error);
            queuedInputs = new Map();
        }
        const claimLeft = new Map();
        const splitLeft = new Map(splitKeep);
        const offered = new Map();
        const unlimitedKeys = unlimitedRowInputs();
        let heldUnlimited = 0;
        // Which of the held units named reservations account for, shared across a key's stacks like `claimLeft`
        const planLeft = new Map();
        const planCounted = new Map();
        this.heldPlans = { units: 0, holders: new Map() };
        const items = (dataManager.characterItems || []).filter((item) => {
            if (!this._isSellableStack(item, clientData)) return false;
            const key = holdKey(item.itemHrid, item.enhancementLevel);
            // Held items are counted, not silently dropped: an item vanishing
            // from the sell queue with no explanation is indistinguishable from
            // a bug. Counted by quantity, not by stack — `characterItems`
            // entries are inventory stacks, and a player holding one stack of
            // 900 and one of 100 needs to read "1,000 held back", not "2".
            if (holds.whole.has(key)) {
                held += item.count || 0;
                for (const name of loadoutsByKey.get(key) || []) heldLoadouts.add(name);
                return false;
            }
            if (tabItems) {
                if (!tabItems.has(key)) return false;
                if (aboveItems.has(key)) return false;
            }
            // Matched on the hrid rather than the key: the watchlist tracks an
            // item, not an item at a level, so every level of a tracked item is
            // in scope. A tab is the other way round and keeps its own keys.
            if (watchedHrids) {
                if (!watchedHrids.has(item.itemHrid)) return false;
                // …which is exactly why enhanced gear is left out of it. The
                // list tracks "Gobo Defender"; matching every level of that
                // swept a +10 into the queue at six million coins. A tab names
                // the level it means, so it is trusted to mean it. Counted by
                // quantity for the same reason as `held` above.
                if ((item.enhancementLevel || 0) > 0) {
                    enhanced += item.count || 0;
                    return false;
                }
            }
            // A Locked item cannot be sold to the shop or listed on the market — the game
            // itself refuses the sale, so never queue it. Checked last, after the tab/
            // watchlist eligibility filters above: a locked stack outside the selected
            // source was never going to be queued anyway, and counting it here would
            // report "N locked items skipped" for stock the player never asked this run
            // to touch. `characterItemMarks` never arrives on a server that has not
            // shipped item marks yet, and `isItemLocked` then always reports false, so
            // this is a no-op there.
            if (dataManager.isItemLocked(item.itemHrid, item.enhancementLevel || 0)) {
                locked += item.count || 0;
                return false;
            }
            // Favorite is the game's own mark, read the way Lock is, at this stack's level (a mark's
            // range covers levels, so a +3 can be favorited while the +0 is not). Held, never sold.
            if (holdFavorites && dataManager.isItemFavorite?.(item.itemHrid, item.enhancementLevel || 0)) {
                favorite += item.count || 0;
                return false;
            }
            // What queued actions will consume, what the player reserved and the copies a caller holds are kept
            // back, added up; only the amount above them is offered. Allocated across a key's stacks in order, so
            // one claim is not taken twice
            if (!claimLeft.has(key))
                claimLeft.set(
                    key,
                    unitsKeptForPlans(item.itemHrid, item.enhancementLevel, queuedInputs) + (holds.units.get(key) || 0)
                );
            // Another tab's copies first; what is kept for plans comes on top of them
            const theirs = Math.min(splitLeft.get(key) || 0, item.count || 0);
            if (theirs > 0) splitLeft.set(key, splitLeft.get(key) - theirs);
            const keep = Math.min(claimLeft.get(key), (item.count || 0) - theirs);
            claimLeft.set(key, claimLeft.get(key) - keep);
            if (keep > 0) {
                held += keep;
                if (unlimitedKeys.has(key.replace('+', '@'))) heldUnlimited += keep;
                else {
                    const level = item.enhancementLevel || 0;
                    if (!planLeft.has(key)) planLeft.set(key, plansClaiming(item.itemHrid, level));
                    const plans = planLeft.get(key);
                    const named = Math.min(plans.units, keep);
                    plans.units -= named;
                    planCounted.set(item, named);
                    const name = clientData.itemDetailMap[item.itemHrid]?.name || item.itemHrid.split('/').pop();
                    this._noteHeldForPlans(level > 0 ? `${name} +${level}` : name, plans.holders, named);
                }
            }
            if (keep + theirs >= (item.count || 0)) return false;
            if (keep + theirs > 0) offered.set(item, (item.count || 0) - keep - theirs);
            return true;
        });
        this.heldCount = held;
        this.heldUnlimited = heldUnlimited;
        this.enhancedSkipped = enhanced;
        this.lockedSkipped = locked;
        this.favoriteSkipped = favorite;
        this.keptToTransmute = [];
        this.heldLoadouts = [...heldLoadouts].slice(0, 3);
        // Most expensive stack first: cached market unit price (ask, else bid) × count
        this.queue = items
            .map((item) => {
                const enhancementLevel = item.enhancementLevel || 0;
                const price = marketAPI.getPrice(item.itemHrid, enhancementLevel);
                return {
                    itemHrid: item.itemHrid,
                    enhancementLevel,
                    count: offered.get(item) ?? item.count,
                    counted: item.count - (offered.get(item) ?? item.count),
                    planCounted: planCounted.get(item) || 0,
                    // Held to what it was when the queue was built: a mark not yet brought down must not free it
                    splitKept: splitKeep.get(holdKey(item.itemHrid, enhancementLevel)) || 0,
                    name: clientData.itemDetailMap[item.itemHrid]?.name || item.itemHrid.split('/').pop(),
                    stackValue: (price?.ask ?? price?.bid ?? 0) * (offered.get(item) ?? item.count),
                };
            })
            .sort(
                (a, b) =>
                    b.stackValue - a.stackValue ||
                    a.name.localeCompare(b.name) ||
                    a.enhancementLevel - b.enhancementLevel
            );

        if (!this.queue.length) {
            this.statusNote = tabName ? `No tradable items in "${tabName}"` : 'No tradable items in inventory';
            if (waitingForMarks) this.statusNote = `"${tabName}" is waiting for marks`;
            this.statusDetail = this._skipNote({ bare: true });
            this.state = 'idle';
            this._render();
            return;
        }
        this.index = 0;
        this._slotless.clear();
        this._skippedSteps.clear();
        this._soldSteps.clear();
        // Say so rather than letting the count quietly differ from what is in
        // the inventory
        this.statusNote = this._skipNote({ bare: true });
        this._prepareCurrent();
    }

    /**
     * Whether the current queue entry has been locked since the queue was built.
     *
     * The queue-build filter in `_start` is a one-time snapshot of inventory: it
     * never sees a lock the player sets after pressing Start. `dataManager`'s copy
     * of `characterItemMarks` does update live, through `item_marks_updated`, so
     * checking it again — right before the run would otherwise open a sell form or
     * press Confirm on one — catches a lock that lands mid-run, where a stale queue
     * entry never would.
     *
     * @returns {boolean} True when the item this.current names is now locked
     */
    _isCurrentLocked() {
        if (!this.current) return false;
        return dataManager.isItemLocked(this.current.itemHrid, this.current.enhancementLevel || 0);
    }

    /** Whether the current queue entry has been marked Favorite since the queue was built. */
    _isCurrentFavorite() {
        if (!this.current || !favoritesHeld()) return false;
        return !!dataManager.isItemFavorite?.(this.current.itemHrid, this.current.enhancementLevel || 0);
    }

    /**
     * Whether the current queue entry has been claimed by a hold since the queue was built.
     *
     * The queue-build filter reads the hold providers and the loadout store once, but a provider
     * can start claiming stock (stock promised to a guildmate, gear saved into a loadout) while the
     * run is walking the queue, and the old read never sees it. Read again right before the step
     * opens a sell form or presses Confirm, the way Lock and Favorite are.
     *
     * A hold on a number of copies is not one: it shrinks the step's count (see `_keptNow`).
     *
     * @returns {boolean} True when a provider or a loadout now holds the whole of this item
     */
    _isCurrentHeld() {
        if (!this.current) return false;
        const providers = new Map(this.holdProviders);
        providers.set('loadouts', () => loadoutHoldKeys());
        return this._readHolds(providers).whole.has(holdKey(this.current.itemHrid, this.current.enhancementLevel));
    }

    /** `collectHolds`, saying which provider failed */
    _readHolds(providers) {
        return collectHolds(providers, (name, error) =>
            console.error(`[BulkSellAssistant] Hold provider "${name}" failed; its items are not held:`, error)
        );
    }

    /**
     * @returns {number} Copies of the current step's item that callers hold, read live; all of them when one holds
     *   the whole item, so a sale just made leaves no remainder to offer
     */
    _callerUnits() {
        if (!this.current) return 0;
        const key = holdKey(this.current.itemHrid, this.current.enhancementLevel);
        const { whole, units } = this._readHolds(this.holdProviders);
        return whole.has(key) ? Number.MAX_SAFE_INTEGER : units.get(key) || 0;
    }

    /**
     * Tell the callers holding this item by number of the post about to be made. Nothing is posted of an item one
     * holds whole. A form selling more than the callers leave free takes held copies with it: it goes unannounced
     * where the player typed that quantity, and is refused where the step or the game filled it.
     * @param {HTMLElement|null} modal - The open sell form
     * @returns {string|null} Why nothing may be posted
     */
    _announcePost(modal) {
        this._retractPost = null;
        if (!this.current || !modal) return null;
        const kept = this._callerUnits();
        if (kept === Number.MAX_SAFE_INTEGER) return 'all of this item is held now, so nothing was posted';
        const key = holdKey(this.current.itemHrid, this.current.enhancementLevel);
        const listeners = [...this.postListeners].filter(([name]) => {
            const provide = this.holdProviders.get(name);
            return provide && this._readHolds(new Map([[name, provide]])).units.has(key);
        });
        if (!listeners.length) return null;
        const units = this._modalQuantity(modal);
        if (units === null) return 'the modal quantity cannot be read';
        if (units > this._rawLiveCount() - kept) {
            const typed = this._typedQuantity;
            if (typed?.modal === modal && typed.units === units) return null;
            return 'this form takes held copies, so nothing was posted; press Confirm, or type the quantity';
        }
        const shown = shownFormPrice(modal);
        // A caller tells the order by its price, so a post it cannot be told of exactly is not made
        if (!(shown > 0) || priceIsAbbreviated(modal)) return 'press the price, then Confirm';
        const post = {
            itemHrid: this.current.itemHrid,
            enhancementLevel: this.current.enhancementLevel || 0,
            units,
            price: shown,
            side: this.decision?.insta ? 'sellNow' : 'list',
            replaces: this._canceledHere().map((entry) => entry.id),
        };
        const taken = [];
        const retract = () => {
            for (const [name, undo] of taken.splice(0)) {
                try {
                    undo();
                } catch (error) {
                    console.error(`[BulkSellAssistant] "${name}" failed to take back a post:`, error);
                }
            }
        };
        for (const [name, onPost] of listeners) {
            try {
                const undo = onPost({ ...post, replaces: [...post.replaces] });
                if (typeof undo === 'function') taken.push([name, undo]);
            } catch (error) {
                retract();
                if (typeof error?.holdReason === 'string' && error.holdReason) return error.holdReason.slice(0, 200);
                console.error(`[BulkSellAssistant] "${name}" could not be told of a post; not posting:`, error);
                return 'a caller could not be told about this post, so nothing was posted';
            }
        }
        this._retractPost = retract;
        return null;
    }

    /**
     * What the strip says of the units left out of a quantity it names: how many, and what they are kept for. Read
     * off the bag, so it always makes up the difference to the count shown, even where a claim has moved since.
     * @param {number} count - The quantity the strip names
     * @returns {{short: string, full: string}} For the headline and for the detail; '' where none are left out
     */
    _keptParts(count) {
        const { itemHrid, enhancementLevel } = this.current;
        const reserved = unitsKeptForPlans(itemHrid, enhancementLevel);
        const cut = Math.max(0, Math.min(reserved + this._callerUnits(), this._rawLiveCount() - count));
        if (!cut) return { short: '', full: '' };
        const forPlans = Math.min(reserved, cut);
        const parts = [
            [cut - forPlans, 'held', 'held for another claim'],
            [forPlans, 'reserved', `kept for ${listed(this._claimNames()) || 'queued actions or reservations'}`],
        ].filter(([units]) => units > 0);
        const say = (words) => parts.map((part) => `${formatWithSeparator(part[0])} ${part[words]}`).join(', ');
        return { short: ` · ${say(1)}`, full: sentence(say(2)) };
    }

    /** What the strip says the current step's kept units are kept for */
    _keptFor() {
        const names = this._claimNames();
        if (this._splitUnits() > 0) names.push('another tab');
        if (this._callerUnits() > 0) {
            // An unlimited row keeps the words it had
            return names[0] === UNLIMITED_WORDS ? 'another claim' : listed([...names, 'another claim']);
        }
        return listed(names) || 'queued actions or reservations';
    }

    /**
     * Who claims the current step's item: the action queue, then each reservation by name. An unlimited queued row
     * keeps the general words.
     * @returns {Array<string>} Empty where nothing is claimed
     */
    _claimNames() {
        const { itemHrid, enhancementLevel } = this.current;
        const key = enhancementLevel > 0 ? `${itemHrid}@${enhancementLevel}` : itemHrid;
        if (unlimitedRowInputs().has(key)) return [UNLIMITED_WORDS];
        let queued = 0;
        try {
            queued = calculateQueuedMaterialsForAction(null).get(key) || 0;
        } catch (error) {
            console.error('[BulkSellAssistant] Reading the action queue failed:', error);
        }
        return [...(queued > 0 ? ['queued actions'] : []), ...plansClaiming(itemHrid, enhancementLevel).holders];
    }

    /**
     * Note which reservations keep units that were just counted as held.
     * @param {string} itemName - The item, with its level
     * @param {Array<string>} holders - The holders, as phrases
     * @param {number} units - The units they account for
     */
    _noteHeldForPlans(itemName, holders, units) {
        if (!(units > 0) || !holders.length) return;
        this.heldPlans.units += units;
        for (const holder of holders) {
            if (!this.heldPlans.holders.has(holder)) this.heldPlans.holders.set(holder, new Set());
            this.heldPlans.holders.get(holder).add(itemName);
        }
    }

    /** @returns {string} e.g. `Kept for your goal Sinister Cape +10: Gobo Essence, Twilight Essence` */
    _heldForPlansNote() {
        const { shown, more } = capped([...this.heldPlans.holders]);
        const groups = shown.map(([holder, names]) => {
            const items = capped([...names]);
            return `${holder}: ${items.shown.join(', ')}${items.more ? ` and ${items.more} more` : ''}`;
        });
        if (more) groups.push(`and ${more} more`);
        return `Kept for ${groups.join('; ')}`;
    }

    /** Skip the current entry because a hold claimed it after the queue was built. */
    _skipHeldCurrent() {
        this.heldCount += this.current?.count || 0;
        this._skip('held');
    }

    /** Skip the current entry because it was found to be Favorite. */
    _skipFavoriteCurrent() {
        this.favoriteSkipped += this.current?.count || 0;
        this._skip('favorite');
    }

    /**
     * Skip the current entry because it was found to be locked, counted the same
     * way the queue-build filter counts one it finds locked up front.
     */
    _skipLockedCurrent() {
        this.lockedSkipped += this.current?.count || 0;
        this._skip('locked');
    }

    /**
     * How many of the current step's item, at its enhancement level, can be sold right now: those in inventory
     * less the units kept back for queued actions and reservations.
     * @returns {number}
     */
    _liveCount() {
        return Math.max(0, this._rawLiveCount() - this._keptNow());
    }

    /**
     * Add the current step's stack to the held count when it turns out all kept back, once: units already
     * counted (at the queue build, or by an earlier skip of this step that Retry restarted) are not added again.
     * @param {number} raw - The stack in the bag now, kept units included
     */
    _countKeptAsHeld(raw) {
        const counted = this.current.counted || 0;
        const added = Math.max(0, raw - counted);
        this.heldCount += added;
        const { itemHrid, enhancementLevel, name } = this.current;
        const key = enhancementLevel > 0 ? `${itemHrid}@${enhancementLevel}` : itemHrid;
        if (added > 0 && !unlimitedRowInputs().has(key)) {
            const plans = plansClaiming(itemHrid, enhancementLevel);
            const named = this.current.planCounted || 0;
            const units = Math.min(added, Math.max(0, plans.units - named));
            this._noteHeldForPlans(enhancementLevel > 0 ? `${name} +${enhancementLevel}` : name, plans.holders, units);
            this.current.planCounted = named + units;
        }
        this.current.counted = Math.max(counted, raw);
    }

    /**
     * Units of the current step's item kept back right now, read live at every press: a craft queued after
     * the step opened, a reservation made since, or a caller's hold that grew claims stock the step must not sell.
     * @returns {number}
     */
    _keptNow() {
        if (!this.current) return 0;
        const planned = unitsKeptForPlans(this.current.itemHrid, this.current.enhancementLevel);
        return planned + this._callerUnits() + this._splitUnits();
    }

    /** @returns {number} Copies of the current step's stack that other tabs hold */
    _splitUnits() {
        const run = this._runTab;
        const built = this.current?.splitKept || 0;
        if (!run || !this.current) return built;
        const filter = this._tabFilter(this._liveTabConfig() ?? run.config, run.tabId);
        const key = holdKey(this.current.itemHrid, this.current.enhancementLevel);
        return Math.max(built, filter?.keep.get(key) || 0);
    }

    /**
     * How many of the current step's item, at its enhancement level, sit in inventory, kept back or not.
     * @returns {number}
     */
    _rawLiveCount() {
        return this._bagCount(this.current?.itemHrid, this.current?.enhancementLevel || 0);
    }

    /** @returns {number} Units of an item at a level in inventory */
    _bagCount(itemHrid, level) {
        return (dataManager.characterItems || [])
            .filter(
                (item) =>
                    item.itemLocationHrid === '/item_locations/inventory' &&
                    item.itemHrid === itemHrid &&
                    (item.enhancementLevel || 0) === level
            )
            .reduce((sum, item) => sum + (item.count || 0), 0);
    }

    _prepareCurrent() {
        this._clearTransient();
        if (this.index >= this.queue.length) {
            this.state = 'done';
            // The skip summary set at Start is cleared by the first step, so the run's end is where
            // it is said: otherwise locked, held and enhanced stacks look silently missing
            const left = this._slotless.size;
            const total = this.queue.length;
            const unsold = [...this._skippedSteps].filter((index) => !this._soldSteps.has(index));
            const skipped = new Set([...this._slotless, ...unsold]).size;
            const stacks = `${total} stack${total === 1 ? '' : 's'} handled`;
            this.statusNote = skipped
                ? `Done — ${total - skipped} of ${stacks}, ${skipped} skipped`
                : `Done — ${stacks}`;
            const unlisted = left
                ? `${left} stack${left === 1 ? ' was' : 's were'} not listed: your listing slots are full. A rule may ` +
                  'still sell some of them now. Collect or cancel a listing and press Bulk Sell again'
                : '';
            this.statusDetail = [unlisted, this._skipNote({ bare: true })].filter(Boolean).join(' · ');
            this._render();
            return;
        }
        this.current = this.queue[this.index];
        this._slotless.delete(this.index);
        this._skippedSteps.delete(this.index);
        // Read afresh each time the item comes up, except while a press is not known to be saved: that one stays
        // with this entry through Retry and Sell again
        if (!this.current.choiceUnsaved) {
            delete this.current.choice;
            delete this.current.choicePinned;
            delete this.current.choiceSaveNote;
        }
        this.decision = null;
        this.state = 'preparing';
        this._render();

        if (this._skipUnsellable()) return;

        // The vendor comparison waits for the order book (`_decideAndOpen`): the book's own bid and ask are the
        // market side of it, where the cached prices that used to stand in here could be hours old
        this._vendorMenuPending = false;
        this._navigatedSinceClick = true;
        this._bookStale = false;
        this._bookReused = false;
        navigateToMarketplace(this.current.itemHrid, this.current.enhancementLevel);
        // No order book within the timeout → item isn't marketable right now
        this.bookTimeout = setTimeout(() => this._onNoBook(), 3000);
    }

    /**
     * The game sent no book for the step. With the item's page open already it may not, so the last one it sent for
     * the item serves while it is recent; an older one is asked for again, by a press and once a step. One from before
     * a listing of the player's own ended never serves: its lowest offer can be the very one that is gone.
     */
    _onNoBook() {
        const sent = dataManager.getLastOrderBooks?.()?.marketItemOrderBooks;
        const at = dataManager.getLastOrderBooksAt?.() || 0;
        this._followListings();
        const { itemHrid, enhancementLevel } = this.current;
        const outdated = at <= (this._listingMovedAt.get(holdKey(itemHrid, enhancementLevel || 0)) ?? -1);
        const recent = !outdated && Date.now() - at <= REUSED_BOOK_MAX_AGE_MS;
        if (sent?.itemHrid !== itemHrid || (!recent && !outdated && this.current.askedAgain)) {
            this._skip('no market data');
            this._lateBookUntil = Date.now() + LATE_BOOK_MS;
            return;
        }
        this.bookTimeout = null;
        // Nor does a choice pressed while the prices are asked for go by it
        this._bookStale = !recent;
        if (outdated) {
            const note = 'the prices could not be refreshed: the game sent none; press again, or Skip';
            this._enterRelist({ phase: 'price', note }, this._latestBook(), null);
            return;
        }
        this._bookAt = at;
        this._bookReused = true;
        if (recent) this._decideAndOpen(this._latestBook());
        else this._askAgain(this._latestBook(), null);
    }

    /** Have the present book loaded by the player's next press, which is one more request */
    _askAgain(book, asked) {
        this.current.askedAgain = true;
        this._enterRelist({ phase: 'price' }, book, asked);
    }

    /**
     * Skip the step when there is nothing of it that may be sold right now; otherwise take the count as it stands.
     * @returns {boolean} True when it was skipped
     */
    _skipUnsellable() {
        // Revalidate before doing anything the server could reject: the item this
        // step named may have been locked after the queue was built (see
        // `_isCurrentLocked`). Checked before the vendor path too — a vendor sale
        // never touches the marketplace order book, so nothing else here would
        // ever catch it.
        if (this._isCurrentLocked()) {
            this._skipLockedCurrent();
            return true;
        }
        if (this._isCurrentFavorite()) {
            this._skipFavoriteCurrent();
            return true;
        }
        if (this._hasLeftTab()) {
            this._skipLeftCurrent();
            return true;
        }
        if (this._isCurrentHeld()) {
            this._skipHeldCurrent();
            return true;
        }

        // The stack is sold as it stands now, not as it stood when the queue was built: production or
        // loot can grow it mid-run (a market sale of the old count would strand the difference, and the
        // vendor menu's "All" would no longer match). Gone entirely, there is nothing left to sell.
        const live = this._liveCount();
        if (live <= 0) {
            if (this._keptNow() > 0 && this._rawLiveCount() > 0) {
                this._countKeptAsHeld(this._rawLiveCount());
                this._skip(`held for ${this._keptFor()}`);
                return true;
            }
            this._skip('no longer in inventory');
            return true;
        }
        if (live !== this.current.count) this.current.count = live;
        return false;
    }

    /**
     * Vendor beats the market when its flat price matches or exceeds what the market path this step would
     * take pays net of the market tax (e.g. ask 100 → 96 net at the 4% tax, so a vendor paying 96 wins; a bag
     * of cowbells is taxed 18%, so 100 → 82). Runs once the order book is in, so the market side is the live
     * bid (when the rules insta-sell) or the listing price (when they list), not a cached price.
     * @param {{insta: boolean, askPrice: number, bidPrice: number}} result - `_evaluateBook` result
     * @returns {boolean} True when the vendor flow was opened
     */
    _tryVendorSell(result) {
        const plan = this._vendorPlan(result);
        if (!plan) return false;
        this._vendorNote = this._vendorChoiceNote(result);
        const opened = this._openVendorSell(plan.vendorPrice, plan.marketNet, result?.usualWarning ?? null);
        if (opened) this._vendorMenuPending = true;
        return opened;
    }

    /**
     * Whether this step belongs to the vendor, and at what figures. Changes nothing.
     * @param {Object} result - `_evaluateBook` result
     * @returns {{vendorPrice: number, marketNet: number}|null}
     */
    _vendorPlan(result) {
        if (!config.getSetting('market_bulkSellVendorCheck')) return null;
        if (this.current.enhancementLevel !== 0) return null;
        // Units of a canceled listing were to be listed again; only the player's own Now sells them off
        if (this._listsAgain()) return null;
        // A chosen listing with no sell offer is the player's to price; there is no listing figure to weigh
        if (result?.decision?.choiceRoute === 'list' && !result.askPrice) return null;
        // The vendor menu's "All" sells the whole stack, which would sell what is being kept back
        if (this._keptNow() > 0) return null;
        const vendorPrice = dataManager.getInitClientData()?.itemDetailMap?.[this.current.itemHrid]?.sellPrice || 0;
        if (vendorPrice <= 0) return null;
        // An insta sale fills best-first down the book, so its market side is what the whole stack really
        // fetches per unit (the walked fill's average), not the top bid. No in-band bid to sell into is no
        // market at all: the vendor wins when it pays anything
        const referencePrice = result?.insta
            ? Number(result.decision?.avgPrice) || 0
            : (result?.marketWorth ?? result?.askPrice) || result?.bidPrice || 0;
        if (referencePrice <= 0 && !result?.insta) return null;
        // Cowbell bags are taxed at 18%, everything else at MARKET_TAX — a flat
        // market rate here overstated the market side by 14% of the price and sent bags to the
        // market that the vendor actually beat
        const tax = this.current.itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
        // An insta fill's net was summed rung by rung in `_evaluateBook`; flooring the taxed average again
        // would understate a fill across several prices (25 and 6 net 24 + 5 = 29, not 2 × floor(15.5 × 0.96))
        const walkedNet = result?.insta ? Number(result.decision?.netAvgPrice) : NaN;
        const marketNet = Number.isFinite(walkedNet) ? walkedNet : Math.floor(referencePrice * (1 - tax));
        if (vendorPrice < marketNet) return null;
        // On a tie the player's own choice stands; the vendor takes the step only by paying more
        if (result?.decision?.choiceRoute && vendorPrice === marketNet) return null;
        return { vendorPrice, marketNet };
    }

    _onOrderBook(data) {
        if (this.state === 'awaiting_confirm') {
            if (data.marketItemOrderBooks?.itemHrid === this.current?.itemHrid) {
                this._bookAt = Date.now();
                this._bookStale = false;
                this._bookReused = false;
            }
            const far = this._farOffer?.price;
            if (this._followMarket() || far !== this._farOffer?.price) this._render();
        }
        const late = this.state === 'awaiting_next' && Date.now() < this._lateBookUntil;
        if (late && data.marketItemOrderBooks?.itemHrid === this.current?.itemHrid) {
            // It was only slow to come. Nothing is requested for it, and the main button is held as it changes
            this._lateBookUntil = 0;
            this._skippedSteps.delete(this.index);
            this.statusNote = '';
            this.state = 'preparing';
            this._render();
            if (this._skipUnsellable()) return;
        }
        if ((this.state !== 'preparing' && this.state !== 'relisting') || !this.current) return;
        // A book arriving while Retry waits to start the step over belongs to the attempt being discarded,
        // and one arriving after a skip, while the next item waits to open, is the skipped item's
        if (this.retryTimeout || this.advanceTimeout) return;
        // The vendor menu is on its way for this step: a second copy of the book must not decide it again
        if (this._vendorMenuPending) return;
        if (data.marketItemOrderBooks?.itemHrid !== this.current.itemHrid) return;
        clearTimeout(this.bookTimeout);
        this.bookTimeout = null;

        const orderBooks = data.marketItemOrderBooks.orderBooks;
        const book = Array.isArray(orderBooks)
            ? orderBooks[this.current.enhancementLevel]
            : orderBooks?.[String(this.current.enhancementLevel)];
        this._bookAt = Date.now();
        this._bookStale = false;
        this._bookReused = false;
        if (this.state === 'relisting' && this._relist.phase !== 'cancel' && this._relist.phase !== 'price') {
            // An answer is awaited, or units wait to be collected: decided from this book once that is done
            this._book = book || null;
            return;
        }
        this._decideAndOpen(book || null);
    }

    /**
     * Decide insta-sell vs listing per the order book, then open the matching
     * game modal (the quantity is prefilled when it appears).
     * Four configurable insta-sell rules (any one triggers, 0 disables it):
     * ask supply exceeds bid demand × the supply ratio, the front ask listing
     * has waited longer than the queue-age limit (queue isn't moving), the
     * stack is worth less than the minimum listing value (not worth a slot),
     * or the ask−bid spread is at most the configured percentage of the ask
     * (a listing's whole edge over insta-selling is the spread, and a sliver
     * of an edge is not worth the slot and the wait).
     */
    _decideAndOpen(sentBook) {
        const present = this._withoutCanceled(sentBook);
        const asked = this._relist;
        if (this.state === 'relisting') {
            this._endRelistWait();
            this._relist = null;
            this.state = 'preparing';
        }
        // Pinned to the step here: a choice saved elsewhere meanwhile applies the next time the item comes up
        if (!this.current.choicePinned) {
            this.current.choice = sellChoices.lookup(this.current.itemHrid, this.current.enhancementLevel);
        }
        this._decidedFor = this.current.choice ?? null;
        if (this._offerCollect(present, asked)) return;
        if (this._bookStale) {
            // Never a price, nor another cancel, from before a listing ended: the present book is one press away
            this._enterRelist({ phase: 'price' }, present, asked);
            return;
        }
        const { book, result, kept } = this._keepAgreed(present, this._evaluateBook(present));
        if (!result) {
            if (asked) this._navigatedSinceClick = true;
            this._skipNoOrders(book);
            return;
        }
        this._keptFar = kept;
        // The vendor takes this step, or a buy offer does: nothing is listed, so no older listing is in the way
        if (this._offerCancel(result, book, asked)) return;
        // Kept so a stack that grows before the press, or a changed choice, can be walked down the same book again
        this._book = book;
        // Vendor pays more than the market path would: the item menu replaces the market form for this step
        if (this._tryVendorSell(result)) return;
        if (!result.insta && this._refuseForSlots()) return;
        this.decision = result.decision;
        const { insta } = result;

        const opSeq = this._opSeq;
        const isStale = () => opSeq !== this._opSeq;
        const open = insta
            ? marketplaceShortcuts.clickInstantActionButton('Sell', 3000, isStale)
            : marketplaceShortcuts.clickListingButton('+ New Sell Listing', 'Button_sell', 3000, isStale);
        const offer = () => {
            if (isStale() || this.state !== 'preparing') return;
            this.state = 'awaiting_confirm';
            this._warnFar();
            this._render();
            this._watchClose();
        };
        open.then(offer).catch(() => {
            // Stopped, skipped or moved on: a late timeout is not this step's failure and must not
            // fall back, skip, or close whatever modal is open now
            if (isStale()) return;
            if (!insta) {
                this._skip('sell button not found');
                return;
            }
            // The insta Sell button wasn't there (the bid moved, or went out of range): list instead
            this._mainAsked = false;
            if (this._refuseForSlots()) return;
            // The decision as it stands now: the choice can have changed while the button was awaited
            const current = this.decision || result.decision;
            const choiceNote =
                current.choiceRoute === 'now'
                    ? 'Now: the game showed no Sell button, so this lists instead'
                    : current.choiceNote;
            this.decision = {
                insta: false,
                ...result.listing,
                avgPrice: null,
                reason: 'no sellable bid',
                ...(choiceNote ? { choiceNote } : {}),
            };
            marketplaceShortcuts
                .clickListingButton('+ New Sell Listing', 'Button_sell', 3000, isStale)
                .then(offer)
                .catch(() => {
                    if (!isStale()) this._skip('sell button not found');
                });
        });
    }

    /** @returns {Array<Object>} The player's sell listings of the step's item and level still on the market */
    _ownListings() {
        return ownSellListings(
            dataManager.getMarketListings?.(),
            this.current.itemHrid,
            this.current.enhancementLevel || 0
        );
    }

    /** A book without the rows of the player's listings that have ended: they are nobody's offer any more */
    _withoutCanceled(book) {
        this._followListings();
        return withoutListings(book, (id) => this._canceled.ended(id));
    }

    /** Take in which of the player's listings are still on the market */
    _followListings(rows = []) {
        if (dataManager.isCharacterSwitching) return;
        for (const { itemHrid, level } of this._canceled.follow(dataManager.getMarketListings?.(), rows)) {
            this._listingMovedAt.set(holdKey(itemHrid, level), Date.now());
        }
    }

    /** Units of canceled listings of the step's item that are not posted again, by what became of them */
    _canceledHere() {
        if (!this.current) return [];
        const entries = this._canceled.of(this.current.itemHrid, this.current.enhancementLevel || 0);
        if (!entries.some((entry) => entry.stage === 'unanswered') || dataManager.isCharacterSwitching) return entries;
        // The answer can have come with no message of its own, as when a reconnect loads the listings again
        const listings = dataManager.getMarketListings?.() || [];
        for (const entry of entries.filter(({ stage }) => stage === 'unanswered')) {
            const row = listings.find((kept) => kept?.id === entry.id);
            if (row) this._canceled.answer(entry, row);
            else if (this._rawLiveCount() > entry.baseline) this._canceled.vanished(entry);
        }
        return entries.filter((entry) => this._canceled.get(entry.id));
    }

    /** What the strip has to say about them */
    _backLines() {
        if (!this.current) return [];
        return this._canceled.lines({ itemHrid: this.current.itemHrid, level: this.current.enhancementLevel || 0 });
    }

    /** The same, for a form whose count already holds what is in the bag */
    _missingLines() {
        const outside = this._canceledHere().some((entry) => !this._canceled.hasArrived(entry));
        return outside ? this._backLines() : [];
    }

    /** @returns {number} Units of canceled listings of the step's item that are in the bag */
    _canceledInBag() {
        return this._canceledHere()
            .filter((entry) => entry.stage === 'bag')
            .reduce((sum, entry) => sum + entry.units, 0);
    }

    /** @returns {number} Units of canceled listings of the step's item that have been seen to reach the bag */
    _canceledArrived() {
        return this._canceledHere()
            .filter((entry) => entry.stage === 'bag' && this._canceled.hasArrived(entry))
            .reduce((sum, entry) => sum + entry.units, 0);
    }

    /**
     * Whether the step has to list: units of a canceled listing are in its count, or on their way, to be posted again,
     * so neither a rule nor the vendor gets them. Only the player's own Now does. Units still in My Listings are in
     * no count.
     */
    _listsAgain() {
        if (!this.current || this.current.choice === 'now') return false;
        return this._canceledHere().some(({ stage }) => stage === 'sent' || stage === 'bag');
    }

    /**
     * The price of the listing last canceled to be joined, while it still holds its units.
     * @param {Object|null} book - The item's order book
     * @returns {number} 0 when there is none, or a listing there would sell on the spot or is out of range
     */
    _joinedPrice(book) {
        if (!this._listsAgain()) return 0;
        const { itemHrid, enhancementLevel } = this.current;
        const price = this._canceled.joinPrice(itemHrid, enhancementLevel || 0, Date.now());
        if (!price) return 0;
        const inRange = clampToBand(price, this.current.itemHrid, this.current.enhancementLevel) === price;
        return inRange && !(book?.bids?.[0]?.price >= price) ? price : 0;
    }

    /**
     * What a press on the main button does now.
     * @returns {string} Empty while it does nothing
     */
    _mainDoes() {
        if (this.state === 'relisting') {
            const { phase, listing } = this._relist;
            return this._relistOpen() ? `${phase}:${this.index}:${askKey(listing)}` : '';
        }
        if (this.state === 'awaiting_confirm') {
            const { vendor, insta } = this.decision || {};
            return `confirm:${this.index}:${vendor ? 'vendor' : insta ? 'now' : 'list'}`;
        }
        if (this.state === 'awaiting_next') {
            if (this._afterCloseWatch) return '';
            return `${this._sellAgain > 0 ? 'again' : 'next'}:${this.index}`;
        }
        return this.state === 'preparing' || this._building ? '' : 'start';
    }

    /**
     * Hold the main button when what it does has changed without the player's press having asked for that (a new
     * order book, a timer, a message, a fallback), or when the change is to or from a question about an older
     * listing. What follows the player's own Next, Confirm or Stop is not held: a run is as fast as the presses.
     * Run by every draw, so it holds whichever way the step came to it.
     */
    _noteMain() {
        const does = this._mainDoes();
        if (does === this._mainDid) return;
        const first = this._mainDid === null;
        this._mainDid = does;
        const asks = [does, this._mainDidLast].some((what) => /^(cancel|collect|price):/.test(what));
        if (does && !first && (asks || !this._mainAsked)) this._holdMain();
        // A question about an older listing and its answer change what is on the strip, so no other button takes a
        // press then either: a second tap must never land on Stop
        if (asks && (does || this.state === 'preparing')) this._stripHeldUntil = Date.now() + RELIST_DEAD_MS;
        if (!does) return;
        this._mainDidLast = does;
        this._mainAsked = false;
    }

    /** Hold the main button for a moment: what it does has just changed under the player's finger */
    _holdMain() {
        this._releaseMain();
        this._mainHeldUntil = Date.now() + RELIST_DEAD_MS;
        this._mainHoldTimer = setTimeout(() => {
            this._releaseMain();
            this._render();
        }, RELIST_DEAD_MS);
    }

    _releaseMain() {
        clearTimeout(this._mainHoldTimer);
        this._mainHoldTimer = null;
        this._mainHeldUntil = 0;
    }

    _mainHeld() {
        return Date.now() < this._mainHeldUntil;
    }

    /** Whether the relisting step waits for the player, rather than for the game */
    _relistOpen() {
        return ['cancel', 'collect', 'price'].includes(this._relist?.phase);
    }

    /**
     * Put the step on something the player has to press for.
     * @param {Object} next - The new `_relist`
     * @param {Object|null} book - The order book it was decided on
     * @param {Object|null} before - What was asked until now; the same question keeps its note
     */
    _enterRelist(next, book, before) {
        const { listing } = next;
        const same = before?.phase === next.phase && askKey(before.listing) === askKey(listing);
        this._relist = {
            characterId: dataManager.getCurrentCharacterId?.(),
            baseline: this._rawLiveCount(),
            note: same ? before.note : '',
            ...next,
        };
        this._book = book;
        this.decision = null;
        this.state = 'relisting';
        this._render();
    }

    /**
     * The player's listings of the step's item worth canceling, where the step is one that lists: those another seller
     * has gone under, then those the new units can join without losing a place in line.
     * @param {Object|null} result - From `_evaluateBook`
     * @param {Object|null} book - The book it was decided on
     * @returns {Array<{id: number, units: number, price: number, cheaper?: number, join?: boolean}>}
     */
    _cancelable(result, book) {
        const decision = result?.decision;
        // Now lists only for want of a buy order, and sells what is in the bag once there is one
        if (!decision || decision.insta || decision.blocked || this.current.choice === 'now') return [];
        const settled = this._canceledHere().filter((entry) => entry.stage !== 'unanswered');
        const passed = new Set([...(this.current.left || []), ...settled.map((entry) => String(entry.id))]);
        const own = this._ownListings();
        const slots = this._listingSlots();
        // A canceled listing with coins to collect keeps its slot, so with none free its units could not be posted
        const stuck = (id) =>
            slots?.used >= slots?.cap && own.some((listing) => listing.id === id && listing.unclaimedCoinCount > 0);
        const from = { own, book, newPrice: decision.price };
        const joins = joinListings(from).filter(({ id, price }) => !stuck(id) && !this._stepsUnder(book, id, price));
        // Leaving a join is no answer to the same listing being gone under later
        // A held price is for the units that came off it: it takes no other listing down to it
        const under = decision.held ? [] : undercutListings(from);
        return [...under, ...joins].filter(
            ({ id, join }) => !passed.has(String(id)) && !(join && passed.has(`join:${id}`))
        );
    }

    /**
     * Whether posting again after a cancel would go under a seller at the listing's own price: one who undercuts
     * matches their own listing, but not the seller left ahead of it once it is gone.
     * @param {Object} book - The book with the listing still in it
     * @param {number} id - The listing
     * @param {number} price - Its price
     * @returns {boolean}
     */
    _stepsUnder(book, id, price) {
        const without = withoutListings(book, (row) => String(row) === String(id));
        const own = this._ownListings();
        const others = without.asks.some((row) => row.price === price && !ownRowAt([row], price, own));
        return others && this._evaluateBook(without).listing.price !== price;
    }

    /** The same, where the vendor does not take the step and the game's cancel can be reached */
    _toCancel(result, book) {
        if (this._vendorPlan(result) || !this._gameHandler('handleCancelMarketListing')) return [];
        return this._cancelable(result, book);
    }

    /**
     * Offer to cancel the player's older listing before the new one is posted in front of it.
     * @returns {boolean} True when the step now waits for that answer
     */
    _offerCancel(result, book, before) {
        const found = this._toCancel(result, book);
        if (!found.length) return false;
        if (this._bookReused) {
            // Nothing is canceled on a book from before the step; with no newer one to be had, there is no offer
            if (this.current.askedAgain) return false;
            this._askAgain(book, before);
            return true;
        }
        this._enterRelist({ phase: 'cancel', listing: found[0], more: found.slice(1) }, book, before);
        return true;
    }

    /**
     * Offer to collect what canceled listings of the step's item hold. Read from the game's own list, so it is there
     * after a reload and for a listing canceled anywhere.
     * @returns {boolean} True when the step now waits for that answer
     */
    _offerCollect(book, before) {
        const level = this.current.enhancementLevel || 0;
        const held = uncollectedListings(dataManager.getMarketListings?.(), this.current.itemHrid, level).find(
            ({ id }) => !this.current.left?.has(String(id))
        );
        if (!held || !this._gameHandler('handleClaimMarketListing')) return false;
        if (!this._canceled.get(held.id)) {
            this._canceled.add({ ...this._itemOfStep(), id: held.id, units: held.units, price: held.price }).stage =
                'uncollected';
        }
        this._enterRelist({ phase: 'collect', listing: held }, book, before);
        return true;
    }

    _itemOfStep() {
        const { itemHrid, enhancementLevel, name } = this.current;
        return { itemHrid, level: enhancementLevel || 0, name };
    }

    /**
     * One of the game's own market handlers.
     * @param {string} name
     * @returns {Function|null} Bound to the game, or null when it cannot be reached
     */
    _gameHandler(name) {
        try {
            const game = getGameObject();
            return typeof game?.[name] === 'function' ? game[name].bind(game) : null;
        } catch (error) {
            console.error(`[BulkSellAssistant] Finding ${name} failed:`, error);
            return null;
        }
    }

    /** The main button's one action while the step waits on an older listing */
    _onRelistClick() {
        if (!this._relistOpen()) return;
        // Whatever comes of this press, the next item's order book is not opened by it
        this._navigatedSinceClick = true;
        if (!config.getSetting('market_bulkSellAssistant')) {
            this._refuseRelist('Bulk Sell is off');
            return;
        }
        if (dataManager.isCharacterSwitching || this._relist.characterId !== dataManager.getCurrentCharacterId?.()) {
            this._refuseRelist('the character changed');
            return;
        }
        if (this._relist.phase === 'price') {
            this._prepareCurrent();
            return;
        }
        if (connectionState.isConnected?.() === false) {
            this._refuseRelist('the game is disconnected');
            return;
        }
        // No listing is canceled for an item that has left the tab; one already canceled is still collected
        if (this._relist.phase === 'cancel' && this._hasLeftTab()) {
            this._skipLeftCurrent();
            return;
        }
        if (this._relist.phase === 'cancel') this._pressCancel();
        else this._pressCollect();
    }

    _refuseRelist(why) {
        this._relist.note = why;
        this._render();
    }

    /** Send the cancel of the listing the button names, if every reason to is still there */
    _pressCancel() {
        const { listing } = this._relist;
        if (this._skipUnsellable()) return;
        const book = this._latestBook();
        const result = this._evaluateBook(book);
        const now = result && !this._vendorPlan(result) ? this._cancelable(result, book)[0] : null;
        if (!now || askKey(now) !== askKey(listing)) {
            // Sold in part, gone, nobody cheaper, or someone now behind it: drawn again, and this press sends nothing
            this._decideAndOpen(book);
            return;
        }
        if (Date.now() - this._bookAt > RELIST_BOOK_MAX_AGE_MS) {
            this._refuseRelist('these prices are old; press ↻ to check them again');
            return;
        }
        if (listing.join && Date.now() - this._bookAt > RELIST_JOIN_BOOK_MAX_AGE_MS) {
            this._askAgain(book, this._relist);
            return;
        }
        const cancel = this._gameHandler('handleCancelMarketListing');
        if (!cancel) {
            this._refuseRelist('the game’s cancel cannot be reached; press Leave it, or cancel it in My Listings');
            return;
        }
        const joined = listing.join ? { joinedAt: Date.now() } : {};
        this._canceled.add({ ...this._itemOfStep(), ...listing, ...joined });
        this._bookStale = true;
        this._sendRelist('canceling', 'cancel', () => cancel(listing.id));
    }

    /** Send the collect of the canceled listing the button names */
    _pressCollect() {
        const { listing } = this._relist;
        const held = uncollectedListings(
            dataManager.getMarketListings?.(),
            this.current.itemHrid,
            this.current.enhancementLevel || 0
        ).find(({ id }) => id === listing.id);
        if (!held) {
            // Collected elsewhere meanwhile
            const entry = this._canceled.get(listing.id);
            if (entry?.stage === 'uncollected') entry.stage = 'bag';
            this._awaitUnits();
            return;
        }
        if (held.items !== listing.items) {
            this._decideAndOpen(this._latestBook());
            return;
        }
        const claim = this._gameHandler('handleClaimMarketListing');
        if (!claim) {
            this._refuseRelist('the game’s collect cannot be reached; collect it in My Listings');
            return;
        }
        const entry = this._canceled.get(listing.id);
        if (entry && !entry.arrived) entry.baseline = this._rawLiveCount();
        this._sendRelist('collecting', 'collect', () => claim(listing.id));
    }

    /**
     * Send one request from the player's press and wait for the listing's row to answer it. The wait running out, or
     * an error notice, only changes what the strip says: nothing is ever sent again without a press.
     * @param {'canceling'|'collecting'} phase
     * @param {'cancel'|'collect'} back - What is offered again when no answer comes
     * @param {Function} send - The game's handler, called once
     */
    _sendRelist(phase, back, send) {
        this._endRelistWait();
        this._relist = { ...this._relist, phase, note: '' };
        const opSeq = this._opSeq;
        const unanswered = (note) => {
            if (opSeq !== this._opSeq || this._relist?.phase !== phase) return;
            this._relistUnanswered(back, note);
        };
        this._relistNoticeOff = onServerNotice((notice) => {
            if (notice.level !== 'error') return;
            unanswered(`the game said: ${notice.key.replace('errorNotification.', '')}`);
        });
        this._relistTimer = setTimeout(() => unanswered('the game has not answered'), RELIST_ANSWER_WAIT_MS);
        try {
            send();
        } catch (error) {
            // It may have gone out before it failed, so it is waited for like any other
            console.error('[BulkSellAssistant] The game’s listing handler failed:', error);
        }
        this._render();
    }

    /** No answer to a cancel or a collect: say so, and offer it again where the listing is still there */
    _relistUnanswered(back, note) {
        this._endRelistWait();
        const { listing } = this._relist;
        const entry = this._canceled.get(listing.id);
        if (entry?.stage === 'sent') entry.stage = 'unanswered';
        // The kept list can know more than any message heard here, as after a reconnect
        const row = (dataManager.getMarketListings?.() || []).find((kept) => kept?.id === listing.id);
        const ended = !row || (entry !== null && this._canceled.answer(entry, row));
        if (!row && entry) this._canceled.vanished(entry);
        if (ended && !(back === 'collect' && entry?.stage === 'uncollected')) {
            this._awaitUnits();
            return;
        }
        this._relist = { ...this._relist, phase: back, note: `${note}; look in My Listings before you press again` };
        this._holdMain();
        this._render();
    }

    _endRelistWait() {
        clearTimeout(this._relistTimer);
        clearInterval(this._relistTimer);
        this._relistTimer = null;
        this._relistNoticeOff?.();
        this._relistNoticeOff = null;
    }

    /**
     * The player's listings changed. Kept up whatever the run is doing: a cancel can be answered after the step it
     * was pressed in was skipped or stopped.
     * @param {{endMarketListings: Array<Object>}} data - The game's own rows; the kept list has already dropped a
     *   canceled listing with nothing to collect
     */
    _onListings(data) {
        const rows = Array.isArray(data?.endMarketListings) ? data.endMarketListings : [];
        let asked = null;
        let offerTouched = false;
        const ofStep = (row) =>
            row.itemHrid === this.current?.itemHrid &&
            (row.enhancementLevel || 0) === (this.current.enhancementLevel || 0);
        // Whoever bought from one of them bought the cheaper offers first, so the book in hand is old
        if (rows.some((row) => row?.isSell && ofStep(row) && this._canceled.shrank(row))) this._bookStale = true;
        this._followListings(rows);
        for (const row of rows) {
            if (!row?.isSell) continue;
            const onStep = this.state === 'relisting' && this._relist.listing?.id === row.id;
            let entry = this._canceled.get(row.id);
            if (!entry && onStep && row.status !== '/market_listing_status/active') {
                // Canceled in another place while it was on offer here: its units came back all the same
                entry = this._canceled.add({ ...this._itemOfStep(), ...this._relist.listing }, this._relist.baseline);
            }
            const ended = entry ? this._canceled.answer(entry, row) : false;
            if (onStep && ended) asked = row;
            else if (this.state === 'relisting' && ofStep(row)) offerTouched = true;
        }
        if (asked) this._awaitUnits();
        else if (offerTouched && this._relist.phase === 'cancel') this._decideAndOpen(this._latestBook());
        else if (this._canceled.size > 0 || this.state === 'relisting') this._render();
    }

    /**
     * A listing has ended: collect what it holds, or wait a moment for its units to reach the bag and for the order
     * book without it, then decide the step again. The wait running out sends nothing; what is missing is said.
     */
    _awaitUnits() {
        this._endRelistWait();
        // Whatever ended it, the prices in hand are from before
        this._bookStale = this._bookStale || this._relist.phase !== 'collecting';
        const { listing } = this._relist;
        const held = uncollectedListings(
            dataManager.getMarketListings?.(),
            this.current.itemHrid,
            this.current.enhancementLevel || 0
        ).some(({ id }) => id === listing.id);
        if (held) {
            this._decideAndOpen(this._latestBook());
            return;
        }
        this._relist = { ...this._relist, phase: 'arriving', note: '' };
        const started = Date.now();
        const settle = () => {
            const waited = Date.now() - started;
            const entry = this._canceled.get(listing.id);
            const here = !entry || this._canceled.hasArrived(entry);
            if (waited < RELIST_ARRIVE_WAIT_MS && !(here && (!this._bookStale || waited >= RELIST_BOOK_WAIT_MS)))
                return;
            this._endRelistWait();
            this._navigatedSinceClick = true;
            if (this._skipUnsellable()) return;
            this._decideAndOpen(this._latestBook());
        };
        this._relistTimer = setInterval(settle, RELIST_POLL_MS);
        this._render();
    }

    /** "Leave it": the older listings stay as they are, and the new units are posted */
    _onLeaveClick() {
        if (this.state !== 'relisting' || !['cancel', 'collect'].includes(this._relist.phase)) return;
        const { listing, more = [] } = this._relist;
        const keys = [listing, ...more].map(({ id, join }) => (join ? `join:${id}` : String(id)));
        this.current.left = new Set([...(this.current.left || []), ...keys]);
        this._navigatedSinceClick = true;
        if (this._skipUnsellable()) return;
        this._decideAndOpen(this._latestBook());
    }

    /** What the main button says while the step waits on an older listing */
    _relistButton() {
        const { phase, listing } = this._relist;
        const number = formatWithSeparator;
        if (phase === 'cancel') {
            return {
                label: `Cancel old ${number(listing.units)} @ ${number(listing.price)}`,
                title: 'Cancel this one listing, so its units are posted with the new ones. Nothing is posted yet.',
            };
        }
        if (phase === 'collect') {
            return {
                label: `Collect ${number(listing.items)}`,
                title: 'Collect what the canceled listing holds. Nothing is posted yet.',
            };
        }
        if (phase === 'price') {
            return { label: '▶ Check price', title: 'Load the present order book, then open the form for all of them' };
        }
        return { label: '⏳ Waiting…', title: 'Waiting for the game to answer' };
    }

    /**
     * The strip's text while the step waits on an older listing.
     * @param {string} lead - Progress
     * @param {string} name - The item
     * @returns {{headline: string, detail: string, urgent: boolean, pinned: boolean}}
     */
    _relistParts(lead, name) {
        const { phase, listing, more = [], note } = this._relist;
        const level = this.current.enhancementLevel || 0;
        const item = level > 0 ? `${name} +${level}` : name;
        const number = formatWithSeparator;
        const old = listing ? `${number(listing.units)} @ ${number(listing.price)}` : '';
        const says = {
            cancel: [
                `${item}: your older listing${more.length ? ` (1 of ${more.length + 1})` : ''}`,
                listing &&
                    (listing.join
                        ? `Join your ${number(listing.units)} already listed at ${number(listing.price)}: ` +
                          'one listing, same place in line.'
                        : `Someone sells at ${number(listing.cheaper)}, under your ${old}.`),
            ],
            canceling: [`${item}: canceling your old ${old}…`, ''],
            collect: [`${item}: your old listing is canceled`, 'Collect its units to post them with the rest.'],
            collecting: [`${item}: collecting…`, ''],
            arriving: [`${item}: checking the bag…`, ''],
            price: [`${item}: ${number(this._liveCount())} to post`, 'Prices may have moved, so check them first.'],
        }[phase];
        const back = phase === 'price' ? this._backLines().join(' ') : '';
        const kept = phase === 'price' ? this._keptParts(this._liveCount()) : { short: '', full: '' };
        return {
            headline: `${note ? '⚠ ' : ''}${lead}${says[0]}${kept.short}`,
            detail: [note ? sentence(note) : '', back, kept.full, says[1]].filter(Boolean).join(' '),
            urgent: Boolean(note),
            pinned: true,
        };
    }

    /**
     * Put "Leave it" under the offer.
     * @param {HTMLElement} detailBox - The strip's detail line, just rewritten
     */
    _renderLeaveButton(detailBox) {
        if (this.state !== 'relisting' || !['cancel', 'collect'].includes(this._relist.phase)) return;
        if (!this._leaveButton) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `${CHIP_ID}-leave`;
            styleGameButton(button, 'quiet', true);
            Object.assign(button.style, { fontSize: '13px', display: 'block', marginTop: '4px' });
            if (hasCoarsePointer()) button.style.minHeight = TOUCH_MIN_SIZE;
            button.title = 'Leave the old listing as it is and post the new units';
            button.addEventListener('mousedown', (event) => event.stopPropagation());
            button.addEventListener('click', () => this._onLeaveClick());
            this._leaveButton = button;
        }
        const count = 1 + (this._relist.more?.length || 0);
        this._leaveButton.textContent = count > 1 ? `Leave all ${count}` : 'Leave it';
        detailBox.appendChild(this._leaveButton);
    }

    /**
     * A Confirm for a step with units of a canceled listing: held once while some are not in the bag yet, and when
     * some have come in that the strip's count did not have.
     * @param {boolean} grew - Whether this press found more in the bag than the strip said
     * @returns {boolean} True when this press sells nothing
     */
    _holdForCanceled(grew) {
        const back = this._canceledHere().filter((entry) => entry.stage === 'bag');
        if (!back.length || !this.decision || this.decision.vendor) return false;
        const { insta } = this.decision;
        const late = !insta && back.some((entry) => !this._canceled.hasArrived(entry));
        const tellLate = late && this._missingToldSeq !== this._opSeq;
        const tellCount = grew && back.some((entry) => this._canceled.hasArrived(entry));
        if (!tellLate && !tellCount) return false;
        if (tellLate) this._missingToldSeq = this._opSeq;
        const count = formatWithSeparator(this.current.count);
        this.confirmNote = [
            tellCount ? `units of your old listing are in, so this now ${insta ? 'sells' : 'posts'} ${count}` : '',
            late ? `units of your old listing are not in your inventory yet` : '',
            `press again to ${insta ? 'sell' : 'post'}${late ? ' without them' : ''}`,
        ]
            .filter(Boolean)
            .join('; ');
        this._render();
        return true;
    }

    /**
     * Bring an open listing form to the price the present order book gives, through the same decision as the first
     * one. Not a price the player typed, nor one taken from an offer they chose to follow. The player's own offers
     * under the price shown are left out: another listing of theirs never lowers this one.
     *
     * A drop of more than 5% is not written into the form until the player's Confirm asks for it: the game's own
     * button would post it, and it may be a bait. The floor under the usual price is no help there, as it is known
     * only while `market_priceChecks` is on.
     * @param {boolean} [pressed] - Whether this is the player's Confirm, which goes to any price
     * @returns {boolean} Whether the decision changed
     */
    _followMarket(pressed = false) {
        this._farOffer = null;
        const old = this.decision;
        if (this.state !== 'awaiting_confirm' || !this.current || !old || old.insta || old.vendor) return false;
        if (this._confirmSent() || this._overridden()) return false;
        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        if (!modal || this._playerPricedForms.has(modal) || this._modalIdentityProblem(modal)) return false;
        const lower = this._ownListings().filter((listing) => listing.price < old.price);
        const mine = new Set(lower.map((listing) => String(listing.id)));
        const others = (book) => withoutListings(book, (id) => mine.has(String(id)));
        const book = others(this._latestBook());
        // With no offer left there is none to follow, and a price from the buy side would sell on the spot
        if (!book?.asks?.length) return false;
        // Only the offers move it, or a held price running out: a setting changed meanwhile is for the next step
        const offers = (from) => (from?.asks || []).map((row) => row.price).join();
        const lapsed = old.held && !this._joinedPrice(book);
        if (!lapsed && offers(book) === offers(others(this._book))) return false;
        const listing = this._evaluateBook(book)?.listing;
        if (!listing || (listing.price === old.price && listing.blocked === old.blocked)) return false;
        // With price checks on, an offer far below the usual price is a bait and is not followed at all, whether or
        // not the player has such offers skipped. With them off nothing here can tell
        const usual = this._usualBounds(book);
        if (usual?.usual && listing.price < usual.floor && listing.price < old.price) return false;
        this._noteAgreed(this._stripPrice());
        if (listing.price < old.price && this._isFar(listing.price)) {
            if (!pressed) {
                this._farOffer = { lowest: book.asks[0].price, price: listing.price };
                this.confirmNote = '';
                return false;
            }
            this._agreed.price = listing.price;
            // The player pressed past the strip saying the price moves far down, so it has been put to them
            this._askedPrice = `${this._stepKey()}|${listing.price}`;
        }
        const {
            price: _price,
            warning: _warning,
            listFloor: _floor,
            blocked: _blocked,
            exact: _exact,
            held: _held,
            ...kept
        } = old;
        // Exact: the form is written to and held at this figure, and nothing else is posted
        this.decision = { ...kept, ...listing, ...(listing.blocked ? {} : { exact: true }) };
        this._book = book;
        if (listing.price > old.price) {
            this._raisedAt = Date.now();
            // Never down: small rises between the drops must not lead past the 5% unseen
            const agreed = this._agreed;
            if (agreed) agreed.price = Math.max(agreed.price, Math.min(listing.price, agreed.open));
        }
        this.confirmNote = '';
        this._writeListingPrice(modal);
        return true;
    }

    /** Measure drops from this price, where nothing is measured from yet */
    _noteAgreed(price) {
        if (!this._agreed && price > 0) this._agreed = { price, open: price };
    }

    /** @returns {boolean} Whether a price is too far under the agreed one to be gone to without a press */
    _isFar(price) {
        return Boolean(this._agreed) && price * 100 < this._agreed.price * (100 - FOLLOW_DOWN_PCT);
    }

    /**
     * Decide on the offers the step's price was agreed on, with the buy offers of now, where the present offers would
     * list it too far under that price. The strip warns of them once the form is open, and a press goes to them.
     * @param {Object|null} book - The present book
     * @param {Object|null} result - What `_evaluateBook` made of it
     * @returns {{book: Object|null, result: Object|null, kept: boolean}} `kept` when it is not the present book's
     */
    _keepAgreed(book, result) {
        if (this._agreed?.asks && result?.listing?.price > 0 && this._isFar(result.listing.price)) {
            const before = this._withoutCanceled({ ...book, asks: this._agreed.asks });
            const again = this._evaluateBook(before);
            if (again) {
                // Held in the form: the game and price auto-fill would open it at the present offers
                const hold = (listing) => (listing && !listing.blocked ? { ...listing, exact: true } : listing);
                const decision = again.decision.insta ? again.decision : hold(again.decision);
                return { book: before, result: { ...again, decision, listing: hold(again.listing) }, kept: true };
            }
        }
        return { book, result, kept: false };
    }

    /** Bring the warning of a far offer up on a form that was opened over it */
    _warnFar() {
        if (this._keptFar) this._followMarket();
    }

    /** What the strip says of an offer too far down to follow by itself */
    _farOfferLine() {
        if (!this._farOffer) return '';
        const [lowest, price] = [this._farOffer.lowest, this._farOffer.price].map((value) =>
            formatWithSeparator(value)
        );
        const to = lowest === price ? 'there' : `to ${price}`;
        return (
            `Someone now sells at ${lowest}. Your first press moves the price ${to} and posts nothing; ` +
            'press again to post.'
        );
    }

    /**
     * An older listing of the player's that this open form would be posted in front of, where no cancel was offered:
     * the market went under it only after the form was opened. Said once a step.
     * @returns {{units: number, price: number, cheaper: number}|null}
     */
    _strandedByForm() {
        const modal = document.querySelector('[class*="Modal_modalContainer"]');
        if (this._strandTold || !modal || this._playerPricedForms.has(modal)) return null;
        if (!this.decision || this.decision.vendor || !this._gameHandler('handleCancelMarketListing')) return null;
        // Posting beside a listing that could have been joined costs a slot, not a place: no press is held for it
        return this._cancelable({ decision: this.decision }, this._latestBook()).find(({ join }) => !join) ?? null;
    }

    /**
     * Hold a press made on another count than the strip named, or on a price that has moved: always when it went down a moment before, once a step when it went
     * up, and always when the move is only seen now, as the form has not taken the new price yet. Once a step too
     * when it went under an older listing of the player's.
     * @param {number} shown - The count on the strip when the button was pressed
     * @returns {boolean} True when this press sells nothing
     */
    _holdForMarket(shown) {
        const seenNow = this._followMarket(true);
        const now = Date.now();
        const dropped = now - this._droppedAt < REPRICE_READ_MS;
        const raised = !this._raiseHeld && now - this._raisedAt < REPRICE_READ_MS;
        const stranded = this._strandedByForm();
        const { count } = this.current;
        const moved = seenNow || dropped || raised;
        if (!moved && !stranded && count === shown) return false;
        if (raised) this._raiseHeld = true;
        const number = formatWithSeparator;
        const { insta, blocked } = this.decision;
        const says = [];
        if (count !== shown) says.push(`the stack changed from ${number(shown)} to ${number(count)}`);
        if (moved && blocked) says.push('the price just changed; type a price in the form, or press Skip');
        else if (moved) says.push(`the price just changed to ${number(this._stripPrice())}`);
        if (stranded) {
            this._strandTold = true;
            says.push(
                `someone sells at ${number(stranded.cheaper)}, under your old ${number(stranded.units)} @ ` +
                    number(stranded.price),
                '↻ to cancel that one first, or press again to post'
            );
        } else if (!moved) says.push(`press again to ${insta ? 'sell' : 'post'} that`);
        else if (!blocked) says.push(`press again to ${insta ? 'sell' : 'post'} at that`);
        this.confirmNote = says.join('; ');
        this._render();
        return true;
    }

    /** Bulk Sell is going away with units of canceled listings unposted: the strip that names them goes too */
    _tellCanceled() {
        const lines = this._canceled.lines({ named: true });
        this._canceled.clear();
        this._listingMovedAt.clear();
        this._bookStale = false;
        if (!lines.length) return;
        const whose = dataManager.isCharacterSwitching ? ' (on the character you left)' : '';
        showToast(`Bulk Sell${whose}: ${lines.join(' ')}`, { kind: 'warn', duration: 0 });
    }

    /** @returns {{cap: number, used: number}|null} */
    _listingSlots() {
        return listingSlots(
            dataManager.characterData?.characterInfo?.marketListingCap,
            dataManager.getMarketListings?.()
        );
    }

    /**
     * Leave a step that has to list while every listing slot is taken: the game shows a notice where its sell button
     * would be. Told by the character's own limit, so in any language.
     * @returns {boolean} True when the step was left
     */
    _refuseForSlots() {
        const slots = this._listingSlots();
        if (!slots || slots.used < slots.cap) return false;
        // The player reads this one before anything else opens
        this._navigatedSinceClick = true;
        this._skip(`your listing slots are full, ${slots.used} of ${slots.cap}`);
        this._slotless.add(this.index);
        this._render();
        return true;
    }

    /** On to the next stack */
    _advance() {
        const { next, passed } = this._passOver();
        for (const index of passed) this._slotless.add(index);
        this.index = next;
    }

    /**
     * Where the run goes on: the next stack, or, once a stack was left for want of a listing slot and there is still
     * none, the next one that may sell without.
     * @returns {{next: number, passed: number[]}}
     */
    _passOver() {
        let next = this.index + 1;
        const passed = [];
        const slots = this._slotless.size > 0 ? this._listingSlots() : null;
        if (slots && slots.used >= slots.cap) {
            while (next < this.queue.length && !this._sellsWithoutSlot(this.queue[next])) passed.push(next++);
        }
        return { next, passed };
    }

    /**
     * Whether a stack not looked at yet may be sold with no listing slot free: by the player's own Now, by the vendor
     * or a rule on the cached prices, or because a listing of its own may be canceled or collected first. The rules
     * that need its order book (supply, queue age) are not asked, as that would be one press a stack.
     * @param {Object} entry - A place in the queue
     * @returns {boolean}
     */
    _sellsWithoutSlot({ itemHrid, enhancementLevel, count }) {
        const choice = sellChoices.lookup(itemHrid, enhancementLevel);
        if (choice === 'now') return true;
        const listings = dataManager.getMarketListings?.();
        if (ownSellListings(listings, itemHrid, enhancementLevel).length) return true;
        if (uncollectedListings(listings, itemHrid, enhancementLevel).length) return true;
        const { ask, bid } = marketAPI.getPrice(itemHrid, enhancementLevel) || {};
        if (!(ask > 0) && !(bid > 0)) return choice !== 'list';
        const tax = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
        const listed = floorPriceAfterTax(ask > 0 ? ask : bid, tax);
        const vendor = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.sellPrice || 0;
        if (config.getSetting('market_bulkSellVendorCheck') && !enhancementLevel && vendor > 0 && vendor >= listed) {
            return true;
        }
        if (choice === 'list' || !(bid > 0)) return false;
        if (!(ask > 0)) return true;
        const limit = (key, fallback) => {
            const raw = Number(config.getSettingValue(key, fallback));
            return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
        };
        return (
            count * ask < limit('market_bulkSellMinListingValue', 1500000) ||
            ((ask - bid) / ask) * 100 <= (limit('market_bulkSellMaxSpreadPct', 0) || -1) ||
            count * (listed - floorPriceAfterTax(bid, tax)) < limit('market_bulkSellMinPatientPremium', 0)
        );
    }

    /** Skip a step whose book has no order it can go by */
    _skipNoOrders(book) {
        const farBids = book?.bids?.length > 0 && this._usualBounds(book) !== null;
        this._skip(farBids ? 'only bids far below the usual price' : 'no orders');
    }

    /**
     * How far from the item's usual price this step's book may be followed, and what to tell the player when the
     * price cannot be trusted. Null while the game bounds prices itself.
     * @param {Object|null} book - The item's order book
     * @returns {{floor: number, ceiling: number, warning: string|null}|null}
     */
    _usualBounds(book) {
        const { itemHrid, enhancementLevel } = this.current;
        return usualPriceBounds(
            book?.asks?.[0]?.price ?? null,
            book?.bids?.[0]?.price ?? null,
            itemHrid,
            enhancementLevel || 0
        );
    }

    /**
     * The buy orders that may be sold into: inside the tradable range, and not far below the usual price.
     * @param {Object|null} book - The item's order book
     * @param {{floor: number}|null} usual - From `_usualBounds`
     * @returns {Array<Object>} Best first
     */
    _countedBids(book, usual) {
        return (book?.bids || []).filter((row) => {
            const clamped = clampToBand(row.price, this.current.itemHrid, this.current.enhancementLevel);
            return !(clamped > row.price) && !(usual && row.price < usual.floor);
        });
    }

    /**
     * What selling the step's count into these buy orders fetches.
     * @param {Array<Object>} bids - From `_countedBids`, not empty
     * @returns {{price: number, avg: number, netAvg: number|null, short: boolean}} The lowest price reached (what
     *   the form names), the average per unit, the average after tax, and whether the orders fall short
     */
    _walkBids(bids) {
        const tax = this._taxRate();
        let price = bids[0].price;
        let covered = 0;
        let proceeds = 0;
        // What the seller keeps: the tax floors per unit at each rung's own price, so the net of the walked fill
        // is the sum of each rung's floored net, not the floored net of the average
        let netProceeds = 0;
        for (const row of bids) {
            const available = Math.max(0, (row.orderQuantity ?? row.quantity ?? 0) - (row.filledQuantity ?? 0));
            const taken = Math.min(available, this.current.count - covered);
            covered += taken;
            proceeds += taken * row.price;
            netProceeds += taken * floorPriceAfterTax(row.price, tax);
            price = row.price;
            if (covered >= this.current.count) break;
        }
        return {
            price,
            avg: covered > 0 ? proceeds / covered : price,
            netAvg: covered > 0 ? netProceeds / covered : null,
            short: covered < this.current.count,
        };
    }

    /**
     * The insta-vs-listing decision for the current step's count against an order book. Pure: it
     * reads `this.current` and settings and changes nothing, so the press can run it again for a new count.
     * @param {Object|null} book - The item's order book
     * @returns {{insta: boolean, askPrice: number, askWorth: number, marketWorth: number, bidPrice: number,
     *   usualWarning: string|null,
     *   listing: {price: number, warning?: string, listFloor?: number}, decision: Object}|null} Null with no orders.
     *   `askPrice` is what a listing goes in at beside the asks, `askWorth` that price as far as it is believed,
     *   `marketWorth` what the vendor has to beat, and
     *   `listing` what the decision says when the step lists; `listFloor` is there when the lowest ask is passed over
     */
    _evaluateBook(book) {
        const asks = book?.asks || [];
        // While the game has its price ranges off a bid can stand at a tiny part of what the item is worth, and
        // a rule or the walk down the book would sell into it. Those do not count either: the item lists instead
        const usual = this._usualBounds(book);
        // A bid below the tradable range can't be insta-sold into — the game puts it under "Outside
        // current tradable range" and its Sell button holds an hourglass icon rather than text — so only
        // bids at or above the range minimum count toward insta-selling. With none left the item lists.
        const bids = this._countedBids(book, usual);
        // A chosen listing needs no offer to be opened: the player prices it
        if (!asks.length && !bids.length && this.current.choice !== 'list' && !this._listsAgain()) return null;

        const remaining = (rows) =>
            rows.reduce(
                (sum, row) => sum + Math.max(0, (row.orderQuantity ?? row.quantity ?? 0) - (row.filledQuantity ?? 0)),
                0
            );
        const askQty = remaining(asks);
        const bidQty = remaining(bids);

        const readNumberSetting = (key, fallback) => {
            const raw = Number(config.getSettingValue(key, fallback));
            return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
        };
        const queueDaysLimit = readNumberSetting('market_bulkSellQueueDays', 2);
        const supplyRatio = readNumberSetting('market_bulkSellSupplyRatio', 1);
        const minListingValue = readNumberSetting('market_bulkSellMinListingValue', 1500000);
        const maxSpreadPct = readNumberSetting('market_bulkSellMaxSpreadPct', 0);
        const minPatientPremium = readNumberSetting('market_bulkSellMinPatientPremium', 0);

        // With the skip setting on, a stray ask far below the usual price is not one to list beside: one Confirm would
        // then sell for next to nothing. The listing goes in past it, with the undercut the player's own listings are
        // filled with
        const overridden = this._overridden();
        const past = overridden
            ? null
            : listingPastLowAsk(book, this.current.itemHrid, this.current.enhancementLevel || 0, this._undercuts());

        let frontAskDays = 0;
        const created = (past ? past.beside : asks[0])?.createdTimestamp;
        if (created) {
            frontAskDays = Math.max(0, (serverNow() - new Date(created).getTime()) / MS_PER_DAY);
        }

        // The patient side is priced at what a listing could actually reach: a
        // listing outside the game's tradable range is rejected by the server,
        // so an unclamped ask overstates what waiting earns and can wrongly
        // choose listing. The bid stays raw on purpose — insta fills against
        // the real resting bid, wherever it happens to sit.
        // What a listing's form is to hold: the lowest offer, stepped under it when the player's own listings are
        // (never onto the best buy offer), and held to the tradable range. The rules, the vendor and the strip all go
        // by this one figure
        const followed = past ? past.price : (this._followedPrice(book) ?? asks[0]?.price ?? null);
        let askPrice = past?.price ?? clampToBand(followed, this.current.itemHrid, this.current.enhancementLevel) ?? 0;
        if (
            past &&
            askPrice < past.beside?.price &&
            (askPrice <= (book.bids?.[0]?.price ?? 0) || ownRowAt(asks, past.beside.price, this._ownListings()))
        ) {
            askPrice = past.beside.price;
        }
        // Units of a listing canceled to be joined go back at its price while nobody else sells at or under it.
        // Without this the next seller up, or nobody at all, would set the price once the listing is out of the book
        const joinAt = overridden ? 0 : this._joinedPrice(book);
        const mine = joinAt > 0 ? this._ownListings() : [];
        const held = joinAt > 0 && !asks.some((row) => row.price <= joinAt && !ownRowAt([row], row.price, mine));
        if (held) askPrice = joinAt;
        const bidPrice = bids[0]?.price ?? 0;
        // A listing follows an ask however high, but what waiting is worth is judged at a price someone may pay:
        // one ask at a hundred times the price would make every stack look worth listing
        const askWorth = usual ? Math.min(askPrice, usual.ceiling) : askPrice;
        const usualWarning = usual?.warning ?? null;
        // The vendor is weighed against no less than the floor of what is usual: an item-menu sale is not taken back,
        // and a bait ask would hand a dear item to the vendor
        const marketWorth = usual?.usual && askWorth > 0 ? Math.max(askWorth, usual.floor) : askWorth;

        // Value the stack at the (banded) ask — what a listing would target
        const stackValue = this.current.count * (askWorth || bidPrice || 0);
        // The listing's whole edge over insta-selling is the ask−bid spread.
        // With the game's finer price increments that edge is often a sliver,
        // and a sliver is not worth a listing slot plus the queue wait. Stated
        // both ways: as a share of the ask, and as the after-tax coins the
        // whole stack would earn by waiting.
        const spreadPct = askWorth > 0 && bidPrice > 0 ? ((askWorth - bidPrice) / askWorth) * 100 : null;
        const patientTax = this.current.itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
        const patientPremium =
            askWorth > 0 && bidPrice > 0
                ? // Each unit nets floor(price * (1 - tax)), so the premium is the units times the gap of the two nets
                  Math.max(
                      0,
                      this.current.count *
                          (floorPriceAfterTax(askWorth, patientTax) - floorPriceAfterTax(bidPrice, patientTax))
                  )
                : null;
        const supplyTriggered = supplyRatio > 0 && askQty > bidQty * supplyRatio;
        const ageTriggered = queueDaysLimit > 0 && frontAskDays > queueDaysLimit;
        const valueTriggered = minListingValue > 0 && stackValue < minListingValue;
        const spreadTriggered = maxSpreadPct > 0 && spreadPct !== null && spreadPct <= maxSpreadPct;
        const premiumTriggered = minPatientPremium > 0 && patientPremium !== null && patientPremium < minPatientPremium;
        // The player's own choice for this item and level, where it can be followed: Now needs a buy order that
        // counts (the filtered list, so never one below the floor), List needs an offer to price from
        const choice = this.current.choice || null;
        let choiceRoute = null;
        let choiceNote = sellChoices.unreadable() ? 'your saved choices could not be read, so this is Auto' : '';
        if (choice === 'now') {
            if (bids.length) choiceRoute = 'now';
            else if (!(book?.bids?.length > 0)) choiceNote = 'Now: there is no buy order, so this lists instead';
            else {
                const why = usual && book.bids[0].price < usual.floor ? 'far below the usual price' : 'out of range';
                choiceNote = `Now: the buy orders are ${why}, so this lists instead`;
            }
        } else if (choice === 'list') {
            choiceRoute = 'list';
        }
        // Units of a canceled listing in the count: no rule sells them off, and a sale the player asked for says so
        const listsAgain = this._listsAgain();
        if (listsAgain) choiceRoute = 'list';
        if (choiceRoute === 'now') {
            const back = this._canceledInBag();
            if (back > 0) choiceNote = `Now: this also sells the ${formatWithSeparator(back)} from your old listing`;
        }
        const ruled = supplyTriggered || ageTriggered || valueTriggered || spreadTriggered || premiumTriggered;
        // An override is of a listing's price: it never turns the step into selling into the bids
        const insta = !overridden && bids.length > 0 && (choiceRoute === 'now' || (choiceRoute !== 'list' && ruled));

        // The top bid's price only holds for the top bid's quantity. An insta
        // sell of the whole stack fills every bid at or above the price the
        // form names, so the price is walked down the book until the depth
        // covers the count — otherwise the modal claims a price the trade
        // cannot get and sells only part of the stack. The fill itself is
        // best-first: each unit sells at the best remaining bid, and only the
        // remainder the better levels could not absorb takes the walked price
        // — so what the run actually earns is the cumulative sum, and that
        // (as a per-unit average) is what the chip reports.
        let instaPrice = bids[0]?.price ?? 0;
        let instaAvg = instaPrice;
        let instaNetAvg = null;
        let depthShort = false;
        if (insta) {
            const walk = this._walkBids(bids);
            instaPrice = walk.price;
            instaAvg = walk.avg;
            instaNetAvg = walk.netAvg;
            depthShort = walk.short;
        }
        const listWarning = past?.warning ?? usualWarning;
        let price = askPrice || bidPrice || 0;
        // While the ranges are off a listing decision is the exact price the form is to show
        let blocked = usual ? this._listingBlock(book, price) : null;
        // A chosen listing never goes in below what the vendor pays, whether or not the vendor can be sold to here
        if (choiceRoute === 'list' && !overridden && !blocked && price > 0) {
            const vendor = this._vendorPays();
            if (floorPriceAfterTax(price, this._taxRate()) < vendor) {
                blocked =
                    `List: ${formatWithSeparator(price)} pays less after tax than the vendor ` +
                    `(${formatWithSeparator(vendor)})`;
            }
        }
        // With no sell offer there is nothing to price a listing from, and the buy price would sell it on the spot
        if (choiceRoute === 'list' && !asks.length && !held) {
            price = 0;
            blocked = 'List: nobody is selling this, so set your own price';
        }
        const warning = blocked || (overridden && this._belowVendor(book, price) ? BELOW_VENDOR : listWarning);
        const listing = {
            price,
            ...(warning ? { warning } : {}),
            ...(past ? { listFloor: held ? Math.min(past.floor, price) : past.floor } : {}),
            ...(blocked ? { blocked } : {}),
            ...((usual || held) && !blocked && price > 0 ? { exact: true } : {}),
            ...(held ? { held } : {}),
        };

        const ratioLabel = supplyRatio === 1 ? '' : ` ×${supplyRatio}`;
        const reason = held
            ? 'the price of the listing you canceled'
            : listsAgain && choice !== 'list'
              ? 'units of your old listing came back, so this lists'
              : choiceRoute
                ? `your choice: ${choiceRoute === 'now' ? 'sell now' : 'list'}`
                : insta
                  ? supplyTriggered
                      ? `supply ${formatKMB(askQty)} > demand ${formatKMB(bidQty)}${ratioLabel}`
                      : ageTriggered
                        ? `ask queue ~${frontAskDays.toFixed(1)}d`
                        : valueTriggered
                          ? `stack ${formatKMB(stackValue)} < ${formatKMB(minListingValue)} min`
                          : spreadTriggered
                            ? `spread ${spreadPct.toFixed(1)}% ≤ ${maxSpreadPct}%`
                            : `listing earns ~${formatKMB(Math.round(patientPremium))} < ${formatKMB(minPatientPremium)} premium`
                  : 'queue ok';
        const depthNote =
            insta && instaPrice < (bids[0]?.price ?? 0)
                ? `; fills best-first to ${formatKMB(instaPrice)} so the depth covers the stack` +
                  `${depthShort ? ' (book still short)' : ''}`
                : '';
        // Selling into a bid above the band maximum is still done; the game may refuse it, which is unverified,
        // so the strip says so before anything is pressed. Judged on the top bid, not the walked price: the fill
        // is best-first, so the top bid is always sold into, even when the walk ends inside the band
        const topBid = bids[0]?.price ?? 0;
        const aboveBand = insta && clampToBand(topBid, this.current.itemHrid, this.current.enhancementLevel) < topBid;
        return {
            insta,
            askPrice,
            askWorth,
            marketWorth,
            bidPrice,
            usualWarning,
            listing,
            decision: {
                insta,
                price: instaPrice,
                avgPrice: insta ? instaAvg : null,
                netAvgPrice: insta ? instaNetAvg : null,
                reason: reason + depthNote,
                ...(choiceRoute ? { choiceRoute } : {}),
                ...(choiceNote ? { choiceNote } : {}),
                ...(aboveBand ? { warning: ABOVE_BAND_WARNING } : {}),
                ...(usualWarning ? { warning: usualWarning } : {}),
                ...(insta ? {} : listing),
            },
        };
    }

    /**
     * Vendor path: open the item's inventory action menu, click "All" so the
     * whole stack is entered, and wait for the user's click on the game's
     * "Sell For … Coins" button (the one server action). Falls back to the
     * normal market flow when the inventory tile or menu can't be found.
     * @param {number} vendorPrice - Per-item vendor price
     * @param {number} marketNet - Per-item market price net of market tax
     * @param {string|null} [warning] - Why the market price it was weighed against may be wrong
     * @returns {boolean} Whether the vendor flow was opened
     */
    _openVendorSell(vendorPrice, marketNet, warning = null) {
        const iconName = this.current.itemHrid.split('/').pop();
        const tiles = document.querySelectorAll('[class*="Inventory_items"] [class*="Item_itemContainer"]');
        let tile = null;
        for (const container of tiles) {
            // Both spellings: many item icons carry only `xlink:href`
            const use = container.querySelector('svg use');
            const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
            if (!href.endsWith(`#${iconName}`)) continue;
            // Vendor path only runs for +0 items — skip enhanced variants
            if (shownEnhancementLevel(container) > 0) continue;
            tile = container;
            break;
        }
        // Tile not visible (inventory panel closed / filtered) — let the
        // caller fall back to the normal market flow
        if (!tile) return false;

        // From before the menu can open: an arming during the wait for it still counts
        this._trackVendorArming();
        // A menu that was not open before our click is fresh, so its Sell For button is unarmed
        const menuWasOpen = !!document.querySelector('[class*="Item_actionMenu"]');
        (tile.querySelector('[class*="Item_item"]') || tile).dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true })
        );

        // Wait for the menu, retrying once — clicking the tile again reopens
        // it if something dismissed the first attempt
        // A Skip, Stop or Retry inside the wait ends this step: a late menu belongs to the step that ended
        const opSeq = this._opSeq;
        const awaitMenu = (attempt) => {
            if (opSeq !== this._opSeq || this.state !== 'preparing') return;
            const menu = document.querySelector('[class*="Item_actionMenu"]');
            if (!menu) {
                if (attempt < 2) {
                    (tile.querySelector('[class*="Item_item"]') || tile).dispatchEvent(
                        new MouseEvent('click', { bubbles: true, cancelable: true })
                    );
                    setTimeout(() => awaitMenu(attempt + 1), 400);
                } else {
                    this._skip('item menu did not open');
                }
                return;
            }
            if (!menuWasOpen) this._noteFreshVendorMenu(menu);
            const allBtn = Array.from(menu.querySelectorAll('button')).find((b) => b.textContent.trim() === 'All');
            allBtn?.click();
            this.decision = {
                insta: false,
                vendor: true,
                price: vendorPrice,
                reason: `vendor ${formatKMB(vendorPrice)} ≥ market net ${formatKMB(marketNet)}`,
                ...(warning ? { warning } : {}),
                ...(this._vendorNote ? { choiceNote: this._vendorNote } : {}),
            };
            this.state = 'awaiting_confirm';
            this._render();
            this._watchClose('[class*="Item_actionMenu"]');
        };
        setTimeout(() => awaitMenu(1), 350);
        return true;
    }

    /** Prefill the quantity when the sell modal opens during a run */
    /**
     * Note a price the player types or presses into this step's form. What Toolasha writes does not count.
     * @param {HTMLElement} modal - The open sell modal
     */
    _watchPlayerPrice(modal) {
        const mark = (event) => {
            if (!isPlayerPriceEdit(event, modal) && !isBestPricePress(event)) return;
            this._playerPricedForms.add(modal);
            if (this._farOffer) {
                this._farOffer = null;
                this._render();
            }
            // Read once the game has taken the key or the press
            setTimeout(() => this._noteHeldPrice(modal), 0);
        };
        // Not `keydown`: a Tab through the field sets no price
        for (const type of ['input', 'click']) modal.addEventListener(type, mark, true);
    }

    _onModal(modal) {
        if (this.state !== 'preparing' && this.state !== 'awaiting_confirm') return;
        if (!this.current) return;
        // A modal appearing while Retry waits is the one being closed, not the restarted step's; one
        // appearing after a skip, while the next item waits to open, belongs to the skipped item
        if (this.retryTimeout || this.advanceTimeout) return;
        const header = modal.querySelector('div[class*="MarketplacePanel_header"]');
        const text = header?.textContent || '';
        if (!text.includes('Sell Now') && !text.includes('Sell Listing')) return;

        const count = this.current.count;
        const wantedHrid = this.current.itemHrid;
        const opSeq = this._opSeq;
        setTimeout(() => {
            // Stop or a new step since the modal opened: this fill belongs to a run that is over
            if (opSeq !== this._opSeq) return;
            // Checked here rather than above because the icon is not reliably in
            // the modal the instant the observer sees it. A modal about some
            // other item is one the player opened themselves during the run's
            // wait, and writing this step's quantity and price into it would be
            // the assistant editing a sale nobody asked it to touch. An icon it
            // cannot read is left alone the way it always was.
            const shown = this._modalItemHrid(modal);
            if (shown && shown !== wantedHrid) return;
            // A field the finder cannot positively identify is left alone
            // rather than written to. The alternative was the finder's old
            // positional guess, which in a woken sell modal is the PRICE field —
            // typing a stack count into it is a worse outcome than an unfilled
            // quantity the player types themselves, and the Confirm guard says
            // so at the point it matters
            const input = marketplaceShortcuts.findQuantityInput(modal);
            if (!input) return;
            nativeInputValueSetter.call(input, String(count));
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }, 120);

        // The price auto-fill has had its turn by now, so this is the last word unless the player types one. The
        // decision is read when the time comes: an insta sell that fell back to a listing has a new one
        if (text.includes('Sell Listing')) {
            // This step's own listing form is priced from here; one the player opened for something else is theirs
            const own = () => this.decision && !this.decision.vendor && !this._modalIdentityProblem(modal);
            if (own()) modal.dataset.mwiBulkSell = '1';
            // The step's form opened again after the override: nothing is to skip in it
            if (this._overridden()) {
                markSellSkipOverridden(modal, this.current.itemHrid, this.current.enhancementLevel || 0);
            }
            this._watchPlayerPrice(modal);
            setTimeout(() => {
                if (opSeq !== this._opSeq) return;
                // The icon that names the item can be drawn after the form is first seen
                if (own()) modal.dataset.mwiBulkSell = '1';
                this._writeListingPrice(modal);
                this._warnFar();
                if (this._farOffer) this._render();
            }, 200);
            this._holdListingPrice(modal);
        }

        // An insta sell's price must be the depth-walked one, not the game's
        // best-bid default: Sell Now fills every bid at or above the price the
        // form names, and the default only clears the top level's quantity.
        // The rebuilt price control sleeps as a display div until clicked, so
        // wake it first and write on the next beat.
        if (text.includes('Sell Now') && this.decision?.insta && this.decision.price > 0) {
            this._watchPlayerPrice(modal);
            const price = this.decision.price;
            setTimeout(() => {
                if (opSeq !== this._opSeq) return;
                const shown = this._modalItemHrid(modal);
                if (shown && shown !== wantedHrid) return;
                const priceRow = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
                if (!priceRow) return;
                if (!priceRow.querySelector('input')) {
                    priceRow.querySelector('div[class*="MarketplacePanel_priceDisplay"]')?.click();
                }
                setTimeout(() => {
                    if (opSeq !== this._opSeq) return;
                    const priceInput = priceRow.querySelector('input');
                    if (!priceInput) return;
                    // Not over one typed while the control was waking
                    if (this._playerPricedForms.has(modal)) return;
                    setReactInputValue(priceInput, String(price), { focus: false });
                    // Left as typed, the box shows the price while the game still sells at the old one
                    commitPriceInput(priceInput);
                    // The game may work the quantity out again once it takes a price, so the count is put back
                    setTimeout(() => this._restoreModalQuantity(modal, count), 0);
                }, 150);
            }, 200);
        }
    }

    /**
     * Watch for the player's own press of the sell modal's confirm button. That press is this step's sale just as
     * the strip's Confirm is, so the step counts as sent (Retry, the Confirm button and the status line all read
     * that mark) and the server-refusal watch starts. The click goes on to the game, unless a caller that holds
     * copies could not be told of the post: then it is stopped, with the reason in the strip. Live from the
     * modal being offered until it closes, the step moves on, or `_clearTransient` ends the run.
     *
     * The button is found the way `_confirmTarget` finds it (variant class first, label as the fallback)
     * and must belong to a sell form for the queued item and level. The quantity is not compared: a player
     * who edited it has still sold this stack. A click on any other button, or a form the game would not
     * take (a zero quantity), does not count.
     */
    _watchNativeConfirm() {
        this._stopWatchingNativeConfirm();
        const formOf = (event) => event.target?.closest?.('[class*="Modal_modalContainer"]');
        const submit = (event, modal, button) => {
            if (this.state !== 'awaiting_confirm' || !this.current || this.decision?.vendor) return;
            // Our own press marks the step before it clicks, and a second click changes nothing
            if (this._confirmSent()) return;
            if (!button || button !== this._findModalConfirmButton(modal) || isButtonDisabled(button)) return;
            if (this._modalIdentityProblem(modal)) return;
            const quantity = this._modalQuantity(modal);
            if (quantity !== null && quantity <= 0) return;
            const untold = this._announcePost(modal);
            if (untold) {
                // Before the game's own listeners: the press posts nothing
                event.preventDefault();
                event.stopImmediatePropagation();
                this.confirmNote = untold;
                this._render();
                return;
            }
            this.confirmNote = '';
            this._confirmedStep = this._stepKey();
            this._watchForRefusal();
            this._rearmCloseWatch();
            this._render();
        };
        // Clicks alone: Enter in the price or the quantity box only takes what was typed there and posts nothing,
        // and on the button it becomes its click
        const onClick = (event) => {
            const modal = formOf(event);
            if (modal) submit(event, modal, event.target.closest('button'));
        };
        // Only the player's own typing is trusted: the quantities written by script are not
        const onInput = (event) => {
            const modal = event.isTrusted && formOf(event);
            if (!modal || event.target !== marketplaceShortcuts.findQuantityInput(modal)) return;
            this._typedQuantity = { modal, units: this._modalQuantity(modal) };
        };
        const listeners = [
            ['click', onClick],
            ['input', onInput],
        ];
        for (const [type, listener] of listeners) document.addEventListener(type, listener, true);
        this._nativeConfirmStop = () => {
            for (const [type, listener] of listeners) document.removeEventListener(type, listener, true);
        };
    }

    _stopWatchingNativeConfirm() {
        if (!this._nativeConfirmStop) return;
        this._nativeConfirmStop();
        this._nativeConfirmStop = null;
    }

    /**
     * Advance to the next item when the given element closes — confirmed or
     * dismissed, either way this item is dealt with.
     * @param {string} [selector] - Element whose disappearance means done
     */
    _watchClose(selector = '[class*="Modal_modalContainer"]', carry = null) {
        // A second call would otherwise strand the first poller: it keeps its own
        // `seen` and keeps firing, and the two together can advance the run's
        // state twice for one closed modal
        if (this.modalPoll) {
            clearInterval(this.modalPoll);
            this.modalPoll = null;
        }
        this._stopWatchingNativeConfirm();
        let seen = !!carry?.seen;
        this._closeSelector = selector;
        // Only a market sell modal can leave a remainder; the vendor menu has its own quantity check
        const market = selector === '[class*="Modal_modalContainer"]';
        // The player may confirm in the game's own modal rather than from the strip; that is a sale on its
        // way just the same, so Retry has to wait for it
        if (market) this._watchNativeConfirm();
        // The most the stack stood at while the modal was open: a sale is the stack ending below it
        let peak = carry?.peak || 0;
        this._closePeak = peak;
        this.modalPoll = setInterval(() => {
            if (this.state !== 'awaiting_confirm') {
                clearInterval(this.modalPoll);
                this.modalPoll = null;
                this._stopWatchingNativeConfirm();
                return;
            }
            const open = !!document.querySelector(selector);
            if (open) {
                seen = true;
                // The bag itself, kept units included: a craft queued or a reservation made while the form is
                // open moves what may be sold, not what is there, and must not read as a sale
                if (market) peak = Math.max(peak, this._rawLiveCount());
                this._closePeak = peak;
            } else if (seen) {
                clearInterval(this.modalPoll);
                this.modalPoll = null;
                this._stopWatchingNativeConfirm();
                // Not straight to the next item: the click that closed this
                // modal has already done its one game action (the sale), and
                // opening the next item's book is another. The run waits for
                // its own Next press, so every server action has a click of
                // its own.
                this.state = 'awaiting_next';
                this._mainAsked = true;
                // A market post's refusal can still come: that watch runs out its own window
                if (!market) this._stopWatchingRefusal();
                if (market) this._noteRemainder(peak);
                this._render();
            }
        }, 200);
    }

    /**
     * A confirm was sent for this step: restart the close watch counting the surface as seen. The watch
     * otherwise advances only after a tick saw the surface open, and a tick can miss it (closed before the
     * first tick, or timers throttled in a background tab), which left the step on "waiting for the game to
     * close the modal" for good. The one poll is replaced, not added to; the peak carries forward, with the
     * live count read now, before the sale lands.
     */
    _rearmCloseWatch() {
        if (this.state !== 'awaiting_confirm' || !this.current) return;
        const vendor = !!this.decision?.vendor;
        const selector = vendor ? '[class*="Item_actionMenu"]' : '[class*="Modal_modalContainer"]';
        const peak = vendor
            ? 0
            : Math.max(this._closeSelector === selector ? this._closePeak || 0 : 0, this._rawLiveCount());
        this._watchClose(selector, { seen: true, peak });
    }

    /**
     * After the sell modal closed: if the stack ended below where it stood while the modal was open, a sale
     * happened, and whatever is still in the bag is not dealt with. The step stays current with the live
     * count and the player presses to sell it again. A closed modal with the stack unchanged is a cancel
     * (or a sale the inventory has not reported yet, so the stack is watched for a moment longer).
     * The game's own Confirm is never touched; this only reads the bag afterwards.
     * @param {number} peak - The stack's highest count seen while the modal was open
     */
    _noteRemainder(peak) {
        const key = this._stepKey();
        // A confirm that was pressed and leaves the stack where it was did not sell: the game closes the form
        // even when it drops the order. A form closed unpressed is a cancel
        const sent = this._confirmedStep === key && !this.decision?.vendor;
        const check = () => {
            if (this.state !== 'awaiting_next' || this._stepKey() !== key) return true;
            // A sale is the bag falling below its peak; what is left to sell again excludes what is kept back
            if (this._rawLiveCount() >= peak) return false;
            this._soldSteps.add(this.index);
            const live = this._liveCount();
            this._canceled.sold(this.current.itemHrid, this.current.enhancementLevel || 0, live);
            if (live > 0) {
                this.current.count = live;
                this._sellAgain = live;
                this.statusNote = '';
                this._render();
            }
            return true;
        };
        if (check()) return;
        const wait = sent ? SALE_ANSWER_WAIT_MS : AFTER_CLOSE_WATCH_MS;
        let until = Date.now() + wait;
        this._afterCloseWatch = setInterval(() => {
            // No answer can arrive with the game disconnected, so that time does not count against it
            if (sent && connectionState.isConnected?.() === false) until = Date.now() + wait;
            const answered = check();
            if (answered || Date.now() >= until) {
                if (!answered && sent) this._offerUnsold(peak);
                else if (!answered) this._offerNotPosted();
                if (!answered) this._skippedSteps.add(this.index);
                // Nothing sold: Next comes by the wait running out, not by a sale the player made
                this._mainAsked = answered;
                clearInterval(this._afterCloseWatch);
                this._afterCloseWatch = null;
                // The watch gates the Next button; redraw so it arms again however the watch ended
                if (this.state === 'awaiting_next') this._render();
            }
        }, 200);
    }

    /** The form was closed unpressed with units of a canceled listing in the bag: the step stays, however long */
    _offerNotPosted() {
        const live = this._liveCount();
        if (live <= 0 || !(this._canceledInBag() > 0)) return;
        this.current.count = live;
        this._sellAgain = live;
        this._notPosted = true;
    }

    /**
     * A pressed sale the game never showed: say so and keep this step to sell again. A sale that lands later
     * after all withdraws the offer (and Sell again counts the bag afresh either way).
     * @param {number} peak - The stack's highest count seen while the form was open
     */
    _offerUnsold(peak) {
        // What was told of it stands: the sale may only be late, and unannounced it would pass for one of the copies held
        const live = this._liveCount();
        if (live <= 0) return;
        this.current.count = live;
        // After the count is set: the key carries it
        const key = this._stepKey();
        this._sellAgain = live;
        this._unsold = true;
        this._lateSaleWatch = setInterval(() => {
            const gone = this.state !== 'awaiting_next' || this._stepKey() !== key;
            if (!gone && this._rawLiveCount() >= peak) return;
            clearInterval(this._lateSaleWatch);
            this._lateSaleWatch = null;
            if (gone) return;
            this._unsold = false;
            this._soldSteps.add(this.index);
            this._sellAgain = this._liveCount();
            this._canceled.sold(this.current.itemHrid, this.current.enhancementLevel || 0, this._sellAgain);
            if (this._sellAgain > 0) this.current.count = this._sellAgain;
            this._render();
        }, 200);
    }

    /**
     * Close what a step left open: its modal (so it can't linger over the next item) and, on the vendor
     * path, its item action menu, dismissed the way the game does it, via Escape. Used by Skip and Retry.
     * @param {boolean} [closeModal] - Whether to close the modal too
     */
    _dismissOpenSurfaces(closeModal = true) {
        if (closeModal) {
            document.querySelector('[class*="Modal_modalContainer"] [class*="Modal_closeButton"]')?.click();
        }
        if (document.querySelector('[class*="Item_actionMenu"]')) {
            document.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Escape',
                    code: 'Escape',
                    keyCode: 27,
                    which: 27,
                    bubbles: true,
                    cancelable: true,
                })
            );
        }
    }

    _skip(note, closeModal = true) {
        this._skippedSteps.add(this.index);
        this._clearTransient();
        this._dismissOpenSurfaces(closeModal);
        this.statusNote = note || '';
        // A skip the game caused (no book, no orders, no sell button) lands
        // after this click already opened an order book. Opening the next one
        // is a second game action, so it waits for the player's Next — and an
        // unbroken run of such items can never walk the queue on its own.
        // Units of a canceled listing are left unposted by this: the strip stays on them until Next
        if (this._navigatedSinceClick || this._backLines().length > 0) {
            if (this._navigatedSinceClick) this._mainAsked = false;
            this.state = 'awaiting_next';
            this._stopWatchingRefusal();
            this._render();
            return;
        }
        this._advance();
        this.state = 'preparing';
        // Set before the redraw: the strip tells "moving on" apart from "checking" by this timer
        this.advanceTimeout = setTimeout(() => this._prepareCurrent(), 600);
        this._render();
    }

    _stop(note) {
        this._clearTransient();
        this._navigatedSinceClick = false;
        this.state = 'idle';
        this.queue = [];
        this.index = 0;
        this._slotless.clear();
        this._skippedSteps.clear();
        this._soldSteps.clear();
        this.current = null;
        this.decision = null;
        this.statusNote = note || '';
        this._render();
    }

    _clearTransient() {
        this._stopHoldingListingPrice();
        this._stopAwaitingPrice();
        this._endRelistWait();
        this._relist = null;
        this._releaseMain();
        this._notPosted = false;
        this._lateBookUntil = 0;
        this._priceShown = null;
        this._droppedAt = 0;
        this._raisedAt = 0;
        this._raiseHeld = false;
        this._agreed = null;
        this._keptFar = false;
        this._farOffer = null;
        this._askedPrice = null;
        this._strandTold = false;
        this._changingChoice = false;
        // A form left open is the player's again
        for (const form of globalThis.document?.querySelectorAll('[data-mwi-bulk-sell]') ?? []) {
            delete form.dataset.mwiBulkSell;
        }
        this._opSeq++;
        this._stopWatchingRefusal();
        this._retractPost = null;
        this._cancelVendorWait();
        this._releaseSaleGuard();
        this._stopTrackingVendorArming();
        this._stopWatchingNativeConfirm();
        if (this.bookTimeout) {
            clearTimeout(this.bookTimeout);
            this.bookTimeout = null;
        }
        if (this.advanceTimeout) {
            clearTimeout(this.advanceTimeout);
            this.advanceTimeout = null;
        }
        if (this.retryTimeout) {
            clearTimeout(this.retryTimeout);
            this.retryTimeout = null;
        }
        if (this.modalPoll) {
            clearInterval(this.modalPoll);
            this.modalPoll = null;
        }
        this.statusNote = '';
        this.statusDetail = '';
        this.confirmNote = '';
        this._confirmedStep = null;
        // The order book belongs to the step it was fetched for
        this._book = null;
        this._sellAgain = 0;
        this._unsold = false;
        clearInterval(this._lateSaleWatch);
        this._lateSaleWatch = null;
        if (this._afterCloseWatch) {
            clearInterval(this._afterCloseWatch);
            this._afterCloseWatch = null;
        }
    }

    cleanup() {
        // First of all, so an `initialize()` parked on the panel-position read
        // cannot resume into the fields this teardown is about to null.
        // `disable()` funnels through here, so both teardown paths are covered.
        noteTeardown(this);
        this._tellCanceled();
        this._stop('');
        this._releaseMain();
        this._mainDid = null;
        this._mainDidLast = '';
        this._mainAsked = false;
        this._stripHeldUntil = 0;
        if (this.watcher) {
            this.watcher();
            this.watcher = null;
        }
        if (this.bookHandler) {
            dataManager.off('market_item_order_books_updated', this.bookHandler);
            this.bookHandler = null;
        }
        if (this._listingsHandler) {
            dataManager.off('market_listings_updated', this._listingsHandler);
            this._listingsHandler = null;
        }
        if (this.modalUnregister) {
            this.modalUnregister();
            this.modalUnregister = null;
        }
        this._removeButton();
        this._removePanel();
        this._stopRuleWatch();
        this.panelVisible = false;
        this._unwatchChoices?.();
        this._unwatchChoices = null;
        this._clearAsked = false;
        sellChoices.stop();

        // The remembered tab is this character's, and cleanup() is what a
        // character switch runs — the registry tears the feature down on
        // `character_switching` and initializes it again for the arriving
        // character. Left standing, `_tabPrefLoaded` made `_populateTabSelect`
        // skip its read, so `selectedTabId` went on holding a tab id out of the
        // *departing* character's inventory tab config (which is itself
        // per-character) and the sell queue was filtered by a tab the arriving
        // character does not have.
        this._tabPrefLoaded = false;
        this._prefRead = null;
        this._building = null;
        this.selectedTabId = 'all';

        this.isInitialized = false;
        this._notifyReady();
    }

    disable() {
        try {
            this.cleanup();
        } catch (error) {
            console.error('[Bulk Sell Assistant] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const bulkSellAssistant = new BulkSellAssistant();
priceSlipHooks.agrees = (modal, price) => bulkSellAssistant._agreesToPrice(modal, price);
export default bulkSellAssistant;
