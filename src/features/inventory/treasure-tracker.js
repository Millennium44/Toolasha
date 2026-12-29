/**
 * Treasure Tracker
 *
 * Keeps a ledger of every chest you open, and shows whether they paid out.
 *
 * Toolasha already prices a chest before you open it, in tooltips and in net
 * worth. That is a claim about the long run. This is the record of whether the
 * long run has turned up: how many you have opened, what came out, and what the
 * drop tables said should have.
 *
 * The tracking runs whenever the feature is on, whether or not the panel is
 * open — a ledger you have to remember to start is a ledger with nothing in it
 * when you finally want to read it. Only the drawing waits for the panel.
 *
 * The arithmetic is in `utils/chest-tally.js`. This module listens, stores, and
 * draws.
 *
 * The idea is TReasure's, from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The panel
 * is Toolasha's own.
 */

import config from '../../core/config.js';
import settingsStorage from '../../core/settings-storage.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { getItemPrice, getItemPriceInfo, getPricingMode } from '../../utils/market-data.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import {
    recordOpening,
    resetTally,
    mergeStoredTally,
    purgeScrollRows,
    chestPerformance,
    chestBreakdown,
    summariseTally,
    tallyTotals,
    sortSummary,
    SORT_MODES,
    expectedLootPerChest,
    changedExpectation,
} from '../../utils/chest-tally.js';
import { DROP_RECORD_KEY, noteDropTables, chestChanges } from '../../utils/chest-drop-changes.js';
import { isTestServer } from '../../utils/game-server.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { MINIMUM_MARK } from '../../utils/chest-value-minimum.js';
import {
    registerFloatingPanel,
    unregisterFloatingPanel,
    bringPanelToFront,
    PANEL_Z_CAP,
} from '../../utils/panel-z-index.js';
import { SURFACE_ATTRIBUTE } from '../../utils/surface-marker.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { row, blank, ROW_COLORS } from '../../utils/overlay-format.js';
import { makeDraggable, makeResizable, panelHeightCap } from '../../utils/floating-panel.js';
import { isMobileMode } from '../../utils/mobile.js';
import {
    BUTTON_LOOK,
    GAME_COLORS,
    GAME_FRAME,
    setButtonRest,
    setButtonVariant,
    styleGameButton,
} from '../../utils/game-look.js';
import {
    restoreGeometry,
    saveGeometry,
    clearPosition,
    saveOpenState,
    reopenIfLeftOpen,
} from '../../utils/panel-geometry.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import {
    toExport,
    fromToolashaExport,
    fromTreasureExport,
    fromEdibleTools,
    findEdibleToolsData,
    mergeTally,
} from '../../utils/chest-import.js';
import {
    DUNGEON_TOKEN_HRIDS,
    calculateDungeonTokenValue,
    calculateLabyrinthItemValue,
    SEAL_HRIDS,
    labyrinthRewardValue,
    labyrinthTokenValue,
    shopPurchasePriceByMode,
} from '../../utils/token-valuation.js';
import { findBestTaskShopValue, TASK_TOKEN_HRID } from '../../utils/task-shop-value.js';
import { expectedValueCalculator } from '../../utils/bundle-bridge.js';
import { COWBELL_BAG_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { readScoped, readScopedChecked, writeScoped } from '../../utils/character-key.js';
import { createPersistedRecord } from '../../utils/persisted-record.js';
import { toCsv, csvFilename, downloadCsv } from '../../utils/csv-export.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';

/**
 * The ledger and the panel's preferences.
 *
 * Both are scoped per character — the chests one character opened are not the
 * other's, and the value settings are a per-character judgement — and resolved
 * at each read and write, since the user switches characters without reloading.
 * The pre-scoping global values are adopted by the main character once.
 *
 * The ledger is kept through a persisted record (`utils/persisted-record.js`):
 * a read that cannot be made leaves the ledger in hand rather than blanking it,
 * and a save folds the stored ledger under it — count by count, the larger
 * winning, see `mergeStoredTally` — rather than writing over it. Resets and
 * imports are the writes that mean to replace, and say so.
 */
const STORAGE_KEY = 'treasureTally';
const SETTINGS_KEY = 'treasureSettings';
const ADOPT_LEGACY = { migrate: 'adopt' };
/**
 * Guards the one-time purge of scroll rows a build before this one recorded
 * in the ledger. Same shape as `settings-storage.js`'s `DEFAULT_REWRITES`
 * flags: read and written per character, and set even when there was nothing
 * to purge, so a fresh install or an already-clean ledger never pays for this
 * again. See `purgeScrollRows` in `chest-tally.js` for why the purge itself
 * has to go through a reset rather than a plain delete.
 *
 * Under `toolasha_local_`, so it stays on the device that did the work. The
 * flag answers "has THIS stored ledger been purged", which is a property of one
 * browser's storage rather than of the account — the same reasoning that keeps
 * the storage-persistence stamp device-local. Syncing it would let a second
 * device be told the purge was done while its own copy still held the rows: a
 * pull carrying a dozen stamped-empty buckets can be refused by
 * `mergeStoredTally`'s mass-reset guard (`RESET_FOLD_LIMIT`, twelve, against
 * exactly twelve scrolls today), and a device that skipped its own purge on the
 * strength of a synced flag would then keep them for the life of the install.
 * Device-local, every device purges its own ledger and the fold never matters.
 */
const SCROLL_PURGE_FLAG_KEY = 'toolasha_local_treasureScrollPurge';
const PANEL_ID = 'toolasha-treasure-panel';
const POPUP_ID = 'toolasha-treasure-popup';
/** Where each of the two is remembered; they are moved and sized independently */
const PANEL_GEOMETRY_KEY = 'treasurePanel';
const POPUP_GEOMETRY_KEY = 'treasurePopup';
/** What the ledger opens at before anyone has resized it */
const DEFAULT_PANEL = { width: 720, height: 560 };
/** How small the panel may be dragged — never wider than the phone it is on */
const MIN_PANEL = { width: 320, height: 200 };
/** A control a finger can hit, per the usual 32px floor */
const TOUCH_TARGET = 32;

/** How long the "waiting for chest data" poll keeps asking before giving up */
const DATA_WAIT_LIMIT_MS = 5 * 60 * 1000;
/** Header space kept clear on the right, so nothing flows under the close button */
const CLOSE_GUTTER = { pointer: 28, touch: TOUCH_TARGET + 6 };
/** The game's own dialog, which the popup wants to sit beside */
const LOOT_DIALOG_SELECTOR = '[class*="Modal_modal"]:not([class*="Modal_modalContainer"])';
/**
 * The chest's loot dialog and this popup are what the player opened the chest to see, so both sit above
 * every floating panel (a Combat Sim left open, say) rather than underneath it. The game's dialog gets the
 * layer just above the floating-panel band; the popup the one above that, so it stays clickable over the
 * dialog's backdrop.
 */
const LOOT_DIALOG_Z = PANEL_Z_CAP + 1;
const POPUP_Z = PANEL_Z_CAP + 2;
/** Gap between the two, and how far off a screen edge the popup may not go */
const DIALOG_GAP = 12;
const EDGE_MARGIN = 8;
/** The least height a popup squeezed beside the dialog is given; narrower gaps make it overlap instead */
const MIN_POPUP_HEIGHT = 120;
/**
 * The dialog is rendered by React in response to the same message that brings us
 * the loot, so it is reliably absent at the moment we are told about it. These
 * bound how long to keep looking.
 */
const DIALOG_TRIES = 12;
const DIALOG_RETRY_MS = 60;

const COLORS = GAME_COLORS;

/** Beyond this far from expectation, a chest is worth remarking on */
const NOTABLE_RATIO = 0.05;

/**
 * How to value an item the market will not price.
 *
 * Capes, quivers and cloaks are untradable, so there is no market answer and any
 * figure is a judgement. `token` prices one at what its tokens would otherwise
 * have bought, `mirror` at a Mirror of Protection, `zero` says it is worth
 * nothing to you. The choice moves a chest's verdict a long way, which is why it
 * is a setting rather than a constant.
 */
const CAPE_VALUE_CYCLE = { token: 'mirror', mirror: 'zero', zero: 'token' };
const CAPE_VALUE_LABEL = { token: 'Token value', mirror: 'Mirror value', zero: 'No value' };

/**
 * How to value a scroll, which is its own question: a scroll is neither equipment
 * (a Mirror of Protection stands in for a cape, not for a scroll) nor a token. It
 * is worth what the labyrinth or the shop would have charged for it, or nothing.
 */
const SCROLL_VALUE_CYCLE = { token: 'zero', zero: 'token' };
const SCROLL_VALUE_LABEL = { token: 'Scrolls: token value', zero: 'Scrolls: no value' };

/** The sub-grids of an item row, shared with the label row above the rows */
const ACTUAL_GRID = '15px 1fr 1fr 54px';
const EXPECTED_GRID = '1fr 1fr 8px 1fr 1fr';
/** The popup's item icon. The icon column below is this plus 1px, so with the rows' 3px gap it leaves 4px before Qty. */
const OPENING_ICON_SIZE = 18;
/** The least a figure column gets: "123.45K" at 11px, so a narrow popup never cuts a number to "1.2…" */
const OPENING_FIGURE_FLOOR = 46;
/** The popup's one-line item row: icon, qty, value, vs exp., expected qty, expected value */
const OPENING_GRID =
    `${OPENING_ICON_SIZE + 1}px repeat(2, minmax(${OPENING_FIGURE_FLOOR}px, 1fr)) 46px ` +
    `repeat(2, minmax(${OPENING_FIGURE_FLOOR}px, 1fr))`;
/**
 * The narrowest the popup can be and still hold that grid: icon + 46px + four floors + five 3px gaps, plus the
 * body's 9px side padding, the frame's 1px border, and room for the body's vertical scrollbar (10px in game), so a
 * long chest does not push the grid into a sideways scroll as well.
 */
const POPUP_SCROLLBAR_ROOM = 10;
const OPENING_MIN_WIDTH =
    OPENING_ICON_SIZE + 1 + 46 + 4 * OPENING_FIGURE_FLOOR + 5 * 3 + 2 * 9 + 2 + POPUP_SCROLLBAR_ROOM;

/** What each expanded-chest heading's sub-columns mean */
const COLUMN_HELP = [
    'The last opening of this chest. Per item: how many dropped (Qty), what they were worth (Value), ' +
        'and how that compares with what one chest is expected to pay (vs exp.).',
    'Every opening together. Per item: total dropped (Qty), what it was worth (Value), ' +
        'and how that compares with what the openings were expected to pay (vs exp.).',
    'What the drop table owes. Left of the bar, per chest: expected quantity and value. ' +
        'Right of the bar, over every opening: expected quantity and value.',
];

const MIRROR_HRID = '/items/mirror_of_protection';
const COWBELL_HRID = '/items/cowbell';
const COWBELL_BAG_HRID = '/items/bag_of_10_cowbells';
const COWBELLS_PER_BAG = 10;

const DEFAULT_SETTINGS = {
    capeValue: 'token',
    // An older saved settings object has no field here and reads as token value
    scrollValue: 'token',
    valueCowbells: true,
    hiddenChests: [],
    popupPinned: false,
    sortMode: 'luck',
    // The popup's own row order: null (the drop table's order) or { key, dir }. Not the full panel's sortMode.
    popupSort: null,
    // Which chests are expanded to their item breakdown. Remembered so a panel
    // reopened later — or after the page reloads — comes back open on the chest
    // you were actually looking at, rather than the collapsed list every panel
    // starts with.
    expandedChests: [],
};

/**
 * How a chest's return reads against expectation.
 * A beat above +1000% reads as a multiple of expected ("100×", whole number: past +1000% the ratio is already 11 or
 * more) because "+9900.0%" is cut off in the popup's narrow column. `title` always carries the exact percent.
 * @param {number|null} ratio - actual ÷ expected, or null with nothing opened
 * @returns {{text: string, color: string, title: string}}
 */
export function formatReturn(ratio) {
    if (ratio === null || ratio === undefined) return { text: '—', color: COLORS.textDim, title: '' };

    const percent = (ratio - 1) * 100;
    const sign = percent >= 0 ? '+' : '';
    const title = `${sign}${percent.toFixed(1)}%`;
    const text = percent > 1000 ? `${Math.round(ratio)}×` : title;

    if (percent > NOTABLE_RATIO * 100) return { text, color: COLORS.good, title };
    if (percent < -NOTABLE_RATIO * 100) return { text, color: COLORS.bad, title };
    return { text, color: COLORS.textDim, title };
}

/**
 * The expected total beside an actual one ("· exp 131.29M"), so the percent on the right has its base on screen.
 * Both totals leave out unpriced items, and the hover says so when the chest has any.
 * @param {{expectedValue?: number, items?: Array<{unpriced?: boolean}>}} performance - From chestPerformance
 * @returns {HTMLElement} An empty span when there is nothing expected to show
 */
export function expectedNote(performance) {
    const note = document.createElement('span');
    note.dataset.role = 'expected-total';
    const expected = performance?.expectedValue;
    if (!(expected > 0)) return note;
    note.textContent = ` · exp ${formatLargeNumber(Math.round(expected))}`;
    note.style.color = COLORS.textDim;
    note.title = performance.items?.some((item) => item.unpriced)
        ? 'What the drop table says to expect. Items with no price are left out of this and of the value beside it.'
        : 'What the drop table says to expect.';
    for (const item of performance.items || []) {
        if (item.changed) note.title += `\n${itemName(item.itemHrid)}: ${changeNote(item.changed)}`;
    }
    return note;
}

/** A local date the short way: "Dec 23" */
function shortDate(t) {
    return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** An expected count per box in a hover, where zero is plain "0" */
function expectedText(count) {
    return count > 0 ? smallCount(count) : '0';
}

/**
 * Why an item is owed something other than today's table over every opening, or why it is not judged at all.
 * @param {Object} changed - From `changedExpectation`
 * @returns {string}
 */
export function changeNote(changed) {
    const { changes, now, opened, since, expected } = changed;
    const added = changes.length === 1 && changes[0].before === 0;
    const day = shortDate(changes[0].t);
    const dates = changes.map((change) => shortDate(change.t)).join(' and ');
    if (expected === null) {
        const what = added ? `Added on ${day}. How many you opened since` : `Changed on ${dates}. When you opened them`;
        return `${what} is not recorded, so it is left out of the comparison.`;
    }
    const sinceText = since.toLocaleString('en-US');
    const allText = opened.toLocaleString('en-US');
    if (added) {
        return (
            `Added to this box on ${day}: expected over the ${sinceText} opened since that day, ` +
            `not all ${allText}. That whole day counts, including openings before the change.`
        );
    }
    const counts =
        changes.length === 1
            ? `${expectedText(changes[0].before)} before, ${expectedText(now)} since`
            : changes
                  .map((change, i) => {
                      const next = expectedText(i + 1 < changes.length ? changes[i + 1].before : now);
                      return `${i === 0 ? `${expectedText(change.before)}, then ` : ''}${next} from ${shortDate(change.t)}`;
                  })
                  .join(', then ');
    return (
        `Changed on ${dates}, expected count per box: ${counts}. ${sinceText} of ${allText} were opened since ` +
        `${day}. The day of a change counts as after it.`
    );
}

/** What the game calls a scroll; see {@link isScrollItem} */
const SCROLL_CATEGORY = '/item_categories/scroll';
const LABYRINTH_TOKEN_HRID = '/items/labyrinth_token';

/**
 * An item hrid as a readable name, falling back to the hrid's own last segment
 * so an item the game data does not know about still reads as something.
 * @param {string} itemHrid - Item
 * @returns {string} Name
 */
export function itemName(itemHrid) {
    const details = dataManager.getItemDetails?.(itemHrid);
    if (details?.name) return details.name;
    return itemHrid.replace('/items/', '').replace(/_/g, ' ');
}

/**
 * Where the game itself puts an item, for the "Game order" sort.
 *
 * @param {string} itemHrid - Item
 * @returns {number|null} The game's sort index, or null when it has none
 */
export function itemSortIndex(itemHrid) {
    const value = dataManager.getItemDetails?.(itemHrid)?.sortIndex;
    // Number(null) is 0, which would read as "the game puts this first"
    if (value === null || value === undefined || value === '') return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
}

/**
 * Whether an opened item is a scroll rather than a chest.
 *
 * A scroll arrives as the same `loot_opened` message a chest does, but it pays
 * out a buff and no items: it has no entry in `openableLootDropMap`, so there is
 * nothing to weigh what it gave against, and it lands in the ledger as a row
 * reading "0 · —" forever. Measured on the live client (2026-09-17): every
 * openable with a drop table is `/item_categories/loot`, and all twelve scrolls
 * (the `seal_of_*` hrids, named "Scroll Of …") are `/item_categories/scroll`.
 *
 * The category, not the name: a name check would read as English-only and break
 * on a translated client.
 *
 * @param {string} itemHrid - What was opened
 * @returns {boolean} True when the game calls it a scroll
 */
export function isScrollItem(itemHrid) {
    return dataManager.getItemDetails?.(itemHrid)?.categoryHrid === SCROLL_CATEGORY;
}

/**
 * What the game would print for the buffs a scroll granted ("Buffs Granted:" in its Opened Loot
 * dialog): one `{ name, amount, durationSecs }` per grant.
 *
 * The game reads each grant's `typeHrid` as a personal buff type and takes the boost from
 * `personalBuffTypeDetailMap[typeHrid].buff` (`flatBoost || ratioBoost`), not from the message;
 * `duration` is nanoseconds there. A grant the client data cannot resolve falls back to a boost
 * carried on the message itself, and failing that is shown by name alone. Fixtures are built from
 * the game's handler (no live `loot_opened` scroll capture yet).
 *
 * @param {Array|undefined} grantedBuffs - `loot_opened.grantedBuffs`
 * @returns {Array<{name: string, amount: number|null, durationSecs: number|null}>} Empty for absent/empty input
 */
export function describeGrantedBuffs(grantedBuffs) {
    if (!Array.isArray(grantedBuffs)) return [];
    const clientData = dataManager.getInitClientData?.();
    const out = [];
    for (const grant of grantedBuffs) {
        if (!grant || typeof grant.typeHrid !== 'string') continue;
        const buff = clientData?.personalBuffTypeDetailMap?.[grant.typeHrid]?.buff;
        const boost = buff ? buff.flatBoost || buff.ratioBoost : grant.flatBoost || grant.ratioBoost;
        const buffTypeHrid = buff?.typeHrid || grant.typeHrid;
        const known = clientData?.buffTypeDetailMap?.[buffTypeHrid]?.name;
        const slug = String(buffTypeHrid).split('/').pop().replace(/_/g, ' ');
        const name = known || slug.replace(/\b\w/g, (c) => c.toUpperCase());
        const duration = Number(grant.duration);
        out.push({
            name,
            amount: Number.isFinite(Number(boost)) && Number(boost) > 0 ? Number(boost) : null,
            durationSecs: Number.isFinite(duration) && duration > 0 ? duration / 1e9 : null,
        });
    }
    return out;
}

/** A scroll's duration the short way: "1h", "30m", "1h 30m" */
function grantDuration(secs) {
    const minutes = Math.round(secs / 60);
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return [h ? `${h}h` : '', m || !h ? `${m}m` : ''].filter(Boolean).join(' ');
}

/**
 * One granted buff as a line: "+60% Rare Find for 1h".
 * @param {{name: string, amount: number|null, durationSecs: number|null}} buff
 * @returns {string}
 */
export function formatGrantedBuff(buff) {
    const amount = buff.amount === null ? '' : `+${Math.round(buff.amount * 1000) / 10}% `;
    const duration = buff.durationSecs === null ? '' : ` for ${grantDuration(buff.durationSecs)}`;
    return `${amount}${buff.name}${duration}`;
}

/**
 * Whether an item is wearable equipment (capes, quivers, cloaks), the only kind
 * of untradable a Mirror of Protection can stand in for.
 * @param {string} itemHrid - Item
 * @returns {boolean}
 */
function isEquipmentItem(itemHrid) {
    return Boolean(dataManager.getItemDetails?.(itemHrid)?.equipmentDetail);
}

/**
 * A tally without its scroll rows.
 *
 * An hrid the game data cannot name is kept: unknown is not the same as a
 * scroll, and dropping it would lose a real chest.
 *
 * @param {Object} tally - The ledger
 * @returns {Object} The ledger, scroll rows removed
 */
export function withoutScrolls(tally) {
    const scrolls = Object.keys(tally || {}).filter((hrid) => isScrollItem(hrid));
    if (scrolls.length === 0) return tally || {};

    const next = { ...tally };
    for (const hrid of scrolls) delete next[hrid];
    return next;
}

/**
 * A count small enough that rounding it would say the wrong thing.
 *
 * A rare owed 0.002 of itself per chest rounds to zero, which reads as the chest
 * owing you nothing rather than a one-in-five-hundred chance.
 *
 * @param {number} count - Expected count
 * @returns {string} Readable count
 */
export function smallCount(count) {
    if (count >= 10) return formatLargeNumber(Math.round(count));
    if (count >= 1) return count.toFixed(2);
    if (count >= 0.001) return count.toFixed(3);
    return count.toExponential(1);
}

/**
 * Below this, an expected count rounds to nothing on the row.
 *
 * Two decimals is what the row shows, so anything under 0.005 would print as
 * "0.00 expected" — a line claiming the chest owed you nothing, which is both
 * wrong and the least interesting thing on screen.
 */
const NEGLIGIBLE_EXPECTED = 0.005;

/**
 * Drop the rows that say nothing.
 *
 * A chest's drop table runs to thirty-odd entries, most of them equipment at
 * rates so long that a lifetime of opening owes you a hundredth of one. Listed,
 * they read "0, 0.00 expected, -100%" — three figures agreeing that nothing
 * happened, pushing the rows that did happen off the bottom.
 *
 * Anything that actually dropped is kept however unlikely it was, because that
 * is precisely the row worth seeing.
 *
 * @param {Array<Object>} items - From `chestPerformance`
 * @returns {Array<Object>} The ones worth a line
 */
export function worthShowing(items) {
    return (items || []).filter(
        (item) => (item.actualCount || 0) > 0 || (item.expectedCount || 0) >= NEGLIGIBLE_EXPECTED || item.changed
    );
}

/**
 * How an opening item compares with what the drop table owed: actual / expected, or null where there is no
 * expectation to divide by. An unpriced item compares counts, since it has a drop rate but no value.
 * @param {Object} item - From `chestPerformance`
 * @returns {number|null}
 */
export function openingRatio(item) {
    if (item.unpriced) return item.expectedCount > 0 ? item.actualCount / item.expectedCount : null;
    return item.expectedValue > 0 ? item.actualValue / item.expectedValue : null;
}

/**
 * The popup's sortable columns. `read` returns the number to order by, or null where the column has no honest
 * figure for the row (no price, nothing owed): those rows go last in either direction, never in as a zero.
 */
export const POPUP_SORT_COLUMNS = {
    qty: { label: 'Qty', read: (item) => item.actualCount ?? 0 },
    value: { label: 'Value', read: (item) => (item.unpriced ? null : item.actualValue) },
    vs: { label: 'vs exp.', read: (item) => openingRatio(item) },
    expQty: { label: 'Exp. qty', read: (item) => item.expectedCount ?? 0 },
    expVal: { label: 'Exp. val', read: (item) => (item.unpriced ? null : item.expectedValue) },
};

/**
 * A stored popup sort, or null when it is missing or names a column that no longer exists.
 * @param {*} sort
 * @returns {{key: string, dir: 'asc'|'desc'}|null}
 */
export function cleanPopupSort(sort) {
    if (!sort || !Object.hasOwn(POPUP_SORT_COLUMNS, sort.key)) return null;
    return { key: sort.key, dir: sort.dir === 'asc' ? 'asc' : 'desc' };
}

/**
 * What a click on a heading does: a new column starts descending, the active one flips to ascending, and
 * the active ascending one goes back to the drop table's order.
 * @param {{key: string, dir: string}|null} current
 * @param {string} key - The heading clicked
 * @returns {{key: string, dir: 'asc'|'desc'}|null}
 */
export function nextPopupSort(current, key) {
    if (!current || current.key !== key) return { key, dir: 'desc' };
    return current.dir === 'desc' ? { key, dir: 'asc' } : null;
}

/**
 * The opening's items in the chosen order. Rows with no figure for the column keep their drop-table order at
 * the end in both directions; ties keep drop-table order too.
 * @param {Array<Object>} items - Already filtered by `worthShowing`
 * @param {{key: string, dir: string}|null} sort
 * @returns {Array<Object>} A new array
 */
export function sortOpeningItems(items, sort) {
    const clean = cleanPopupSort(sort);
    if (!clean) return [...items];
    const sign = clean.dir === 'asc' ? 1 : -1;
    const read = POPUP_SORT_COLUMNS[clean.key].read;
    const missing = (value) => value === null || value === undefined || Number.isNaN(value);
    return items
        .map((item, index) => ({ item, index, value: read(item) }))
        .sort((a, b) => {
            const aMissing = missing(a.value);
            const bMissing = missing(b.value);
            if (aMissing !== bMissing) return aMissing ? 1 : -1;
            if (aMissing) return a.index - b.index;
            return sign * (a.value - b.value) || a.index - b.index;
        })
        .map((entry) => entry.item);
}

/**
 * Which side of the book loot is being valued at, as a word.
 *
 * Toolasha prices through the profit pricing mode rather than pinning to bid,
 * so this is a setting rather than a constant — and a figure whose basis is not
 * stated cannot be compared with anybody else's.
 *
 * @returns {string} `bid`, `ask` or `average`
 */
export function pricingBasis() {
    return getPricingMode('profit', 'sell');
}

/** The chest-summary export, one row per chest kind */
export const TREASURE_SUMMARY_COLUMNS = [
    { key: 'chest', label: 'Chest' },
    { key: 'chestHrid', label: 'Chest Hrid' },
    { key: 'opened', label: 'Opened' },
    { key: 'actualValue', label: 'Actual Value' },
    { key: 'expectedValue', label: 'Expected Value' },
    { key: 'difference', label: 'Difference' },
    { key: 'ratio', label: 'Ratio' },
    { key: 'perChestValue', label: 'Per-Chest Value' },
];

/** The per-item export, one row per item per chest kind */
export const TREASURE_DETAIL_COLUMNS = [
    { key: 'chest', label: 'Chest' },
    { key: 'chestHrid', label: 'Chest Hrid' },
    { key: 'item', label: 'Item' },
    { key: 'itemHrid', label: 'Item Hrid' },
    { key: 'actualCount', label: 'Actual Count' },
    { key: 'expectedCount', label: 'Expected Count' },
    { key: 'actualValue', label: 'Actual Value' },
    { key: 'expectedValue', label: 'Expected Value' },
    { key: 'unpriced', label: 'Unpriced' },
];

/**
 * The ledger as CSV rows, one per chest kind you have actually opened.
 *
 * Two exports rather than one file of mixed shapes: a summary row and an item
 * line have different columns, and a CSV that alternates between them cannot be
 * sorted, summed or pivoted — which is the only reason to want a CSV. The
 * summary answers "which chest let me down"; the detail file underneath it is
 * the same ledger one item per row, ready to pivot.
 *
 * @param {Array<Object>} rows - From `summariseTally`
 * @param {Function} [nameOf] - `(itemHrid) => string`, injectable for tests
 * @returns {Array<Object>} Rows for `TREASURE_SUMMARY_COLUMNS`
 */
export function buildTreasureSummaryRows(rows, nameOf = itemName) {
    return (rows || [])
        .filter((row) => row.opened > 0)
        .map((row) => ({
            chest: nameOf(row.chestHrid),
            chestHrid: row.chestHrid,
            opened: row.opened,
            actualValue: row.actualValue,
            expectedValue: row.expectedValue,
            difference: row.difference,
            // Null with nothing priced, which the CSV writes as an empty cell
            // rather than a claim of zero
            ratio: row.ratio,
            perChestValue: row.perChestValue,
        }));
}

/**
 * The same ledger one item per row: what each opened chest paid, against what
 * its drop table owed. Filtered the way the panel filters — anything that
 * dropped is kept, and an expectation too small to print is left out.
 *
 * @param {Array<Object>} rows - From `summariseTally`
 * @param {Function} [nameOf] - `(itemHrid) => string`, injectable for tests
 * @returns {Array<Object>} Rows for `TREASURE_DETAIL_COLUMNS`
 */
export function buildTreasureDetailRows(rows, nameOf = itemName) {
    return (rows || [])
        .filter((row) => row.opened > 0)
        .flatMap((row) =>
            worthShowing(row.items).map((item) => ({
                chest: nameOf(row.chestHrid),
                chestHrid: row.chestHrid,
                item: nameOf(item.itemHrid),
                itemHrid: item.itemHrid,
                actualCount: item.actualCount,
                // Empty, not 0, for an item left out because it is not recorded how many could have paid it
                expectedCount: item.changed?.expected === null ? '' : item.expectedCount,
                actualValue: item.actualValue,
                expectedValue: item.changed?.expected === null ? '' : item.expectedValue,
                unpriced: Boolean(item.unpriced),
            }))
        );
}

/**
 * Turn a content-sized popup into one with a height of its own.
 *
 * A chest with thirty drop-table rows makes a popup taller than the screen, and
 * the rows that matter are the ones off the bottom — so it has to be capped. It
 * used to be capped with `max-height`, which was the bug: the resize grip writes
 * `height`, and a `max-height` sitting above it means dragging the corner
 * downwards changes a number that nothing renders. The popup could be made
 * wider and never taller.
 *
 * Measuring once and writing the result as a plain height caps it just the same
 * and leaves `height` as the only thing deciding how tall it is.
 *
 * @param {HTMLElement} popup - Already in the document, so it can be measured
 * @param {number} [viewportHeight] - The window, for tests
 * @returns {number} The height it was given
 */
export function capHeightToWindow(popup, viewportHeight = window.innerHeight) {
    // Rounded up: offsetHeight rounds a fractional height down, and the pixel it drops is enough to make the body scroll
    const natural = Math.ceil(popup.getBoundingClientRect().height) || popup.offsetHeight;
    // As tall as the window allows, so only a list that cannot fit on screen scrolls
    const height = Math.min(natural, Math.max(0, Math.round(viewportHeight - 2 * EDGE_MARGIN)));
    popup.style.height = `${height}px`;
    return height;
}

/**
 * Where the treasure popup goes so it never covers the game's loot dialog.
 *
 * Beside the dialog when the window is wide enough: right of it, else left of it, top-aligned. On a phone
 * neither side has room, and the old fallback (the left edge) put the popup over the dialog and its Close
 * button. There it goes above or below the dialog instead, whichever has the room; when neither fits it
 * whole, it takes the larger gap and is given that gap as its height, so it scrolls rather than overlaps -
 * unless that gap is under {@link MIN_POPUP_HEIGHT} (a dialog filling the screen), where it overlaps the top of
 * the dialog at that minimum height instead of collapsing to a sliver.
 *
 * @param {{left:number,right:number,top:number,bottom:number}} anchor - The dialog's rect
 * @param {{width:number,height:number}} self - The popup's size
 * @param {{width:number,height:number}} viewport - The window
 * @returns {{left:number, top:number, height?:number}} Position, and a height when it had to shrink
 */
export function placeBesideDialog(anchor, self, viewport) {
    const rightOf = anchor.right + DIALOG_GAP;
    const leftOf = anchor.left - self.width - DIALOG_GAP;
    const fitsRight = rightOf + self.width <= viewport.width - EDGE_MARGIN;
    const fitsLeft = leftOf >= EDGE_MARGIN;
    if (fitsRight || fitsLeft) {
        // Top-aligned with the dialog, nudged up only if the popup would hang off the bottom
        const maxTop = viewport.height - self.height - EDGE_MARGIN;
        return { left: fitsRight ? rightOf : leftOf, top: Math.max(EDGE_MARGIN, Math.min(anchor.top, maxTop)) };
    }

    const left = Math.max(EDGE_MARGIN, Math.min(anchor.left, viewport.width - self.width - EDGE_MARGIN));
    const above = anchor.top - DIALOG_GAP - EDGE_MARGIN;
    const below = viewport.height - anchor.bottom - DIALOG_GAP - EDGE_MARGIN;
    if (self.height <= above) return { left, top: anchor.top - DIALOG_GAP - self.height };
    if (self.height <= below) return { left, top: anchor.bottom + DIALOG_GAP };

    // Neither gap holds it whole, so it shrinks to the larger gap and scrolls - but only down to a height worth
    // reading. A dialog that fills the screen leaves a gap of a few pixels (or none, which the caller read as
    // "no height given" and left the popup at its natural size, over the dialog), so below the floor it
    // overlaps instead: pinned to the top edge at the floor height, covering the top of the dialog. (An earlier
    // phone report had the dialog's Close at its bottom, so the top is the part given up; that is not checked
    // against the game's DOM.) No height is ever written taller than the screen can show.
    const room = Math.max(1, viewport.height - 2 * EDGE_MARGIN);
    const minHeight = Math.min(MIN_POPUP_HEIGHT, self.height, room);
    const larger = Math.max(above, below);
    if (larger < minHeight) return { left, top: EDGE_MARGIN, height: minHeight };
    if (above >= below) return { left, top: EDGE_MARGIN, height: Math.min(above, room) };
    return { left, top: anchor.bottom + DIALOG_GAP, height: Math.min(below, room) };
}

class TreasureTracker {
    constructor() {
        this.isInitialized = false;
        /** The character whose saved settings `this.settings` holds, once `initialize()` has read them */
        this.settingsLoadedFor = undefined;
        /** The saved settings could not be read, so the defaults in hand must not be saved over them */
        this.settingsUnread = false;
        /** The cowbell choice read on its own for a character whose tracker is off: `{ charId, value }` */
        this.cowbellPreference = null;
        /** The character a stand-alone cowbell read is under way for */
        this.cowbellPreferenceLoading = undefined;
        this.tally = {};
        /**
         * Scroll openings this session, by scroll: `{ opened, last: [granted buffs] }`. Display only
         * and not persisted: a scroll has no place in the chest ledger (see `isScrollItem`).
         */
        this.scrollGrants = {};
        this.ledger = createPersistedRecord({
            base: STORAGE_KEY,
            store: 'settings',
            empty: () => ({}),
            merge: mergeStoredTally,
            label: 'TreasureTracker',
            onPulled: () => this._refreshFromPull(),
        });
        this.lootOpenedHandler = null;
        this.panel = null;
        this.contentEl = null;
        this.headerEl = null;
        this.expanded = new Set();
        this.isDragging = false;
        this.popup = null;
        this._dialogRetry = null;
        this._dialogWatch = null;
        this.settings = { ...DEFAULT_SETTINGS };
        this.configMode = false;
        /** The per-day opening record, handed in by its recorder: `{ load, fold, dayId, start, stop }` */
        this.openingSource = null;
        /** This character's day rows, copied from the recorder: `{ firstDay, days }`, or null until read */
        this.openingDays = null;
        /** Openings that arrived while the day rows were being read, or null when no read is out */
        this._daysPending = null;
        /** The game-wide drop table record (`chest-drop-changes.js`), or null until read */
        this.dropRecord = null;
        /** The drop map the record was last checked against */
        this._checkedDropMap = null;
        /**
         * Bumped by {@link disable}, which is what a character switch runs
         * before the arriving character's `initialize()`. Anything that
         * suspended under the departing character — an `initialize()` parked in
         * its loads, a confirmation dialog waiting on a human — compares this
         * on the way back and stands down rather than adopting the departing
         * character's ledger or writing over the arriving character's.
         */
        this._generation = 0;
        /** Bumped by every write that means to replace the ledger (reset, import), so a pull's re-read can tell */
        this._replaced = 0;
    }

    /**
     * A ticket saying which character the work about to suspend belongs to.
     *
     * The id alone is not enough: a reconnect re-initializes the same character,
     * so the generation has to move too. And the generation alone is not enough
     * either — `characterKey()` builds its key from
     * `getCurrentCharacterId()`, which moves the moment the switch settles,
     * before `disable()` has had a turn.
     * @returns {{generation: number, charId: string|null}} Pass to {@link _stillOurs}
     */
    _owner() {
        return { generation: this._generation, charId: dataManager.getCurrentCharacterId?.() ?? null };
    }

    /**
     * @param {{generation: number, charId: string|null}} owner - From {@link _owner}
     * @returns {boolean} Whether the character it was taken under is still the one in hand
     */
    _stillOurs(owner) {
        return (
            owner.generation === this._generation && (dataManager.getCurrentCharacterId?.() ?? null) === owner.charId
        );
    }

    /**
     * Whether an answer to a dialog may still be acted on.
     *
     * The wait is unbounded — a human decides when it ends — so the character
     * can be a different one by the time it does, and every one of these
     * answers ends in a `replace: true` write, which is a full overwrite of
     * whoever's ledger is current. Refusing silently would read as the button
     * being broken, so it says why — and says which of the two it was. A
     * character switch is the usual reason, but `disable()` also bumps the
     * generation when the tracker's own setting is turned off, and telling
     * somebody who did that they switched characters sends them looking for a
     * switch that never happened.
     * @param {{generation: number, charId: string|null}} owner - Taken before the dialog opened
     * @returns {boolean} Whether to go ahead
     */
    _answerStillApplies(owner) {
        if (this._stillOurs(owner)) return true;
        const switched = (dataManager.getCurrentCharacterId?.() ?? null) !== owner.charId;
        window.alert(
            switched
                ? 'You switched characters while that was open, so your chest history was left alone.'
                : 'The treasure tracker was turned off and on again while that was open, so your chest ' +
                      'history was left alone.'
        );
        return false;
    }

    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('treasureTracker')) return;
        this.isInitialized = true;
        // Until the saved settings are in hand, an edit would save the defaults over them
        this.settingsUnread = true;
        const owner = this._owner();

        // An unreadable store keeps whatever ledger is in hand rather than
        // starting a blank one that the next chest would write over the stored one
        this.ledger.set(this.tally);
        await this.ledger.load();
        // A switch landing in the load ran `disable()`, which cleared the tally
        // and dropped the ledger — and then the arriving character's own
        // `initialize()`. Carrying on here re-seeded `this.tally` from the
        // DEPARTING character's ledger over that cleared state, so their counts
        // were saved under the arriving character's key on the next chest, and
        // registered a second `loot_opened` handler that nothing could remove.
        if (!this._stillOurs(owner)) return;
        this.tally = this.ledger.get();
        await this._purgeScrollRowsOnce(owner);
        if (!this._stillOurs(owner)) return;
        const { ok, value: saved } = await readScopedChecked(SETTINGS_KEY, 'settings', ADOPT_LEGACY);
        if (!this._stillOurs(owner)) return;
        this.settingsUnread = !ok;
        if (saved) this.settings = { ...DEFAULT_SETTINGS, ...saved };
        this.settingsLoadedFor = owner.charId;
        // Reapplied every initialize, not just the first: a character switch
        // re-initializes the same instance, and the previous character's
        // expanded chests would otherwise still be sitting in `this.expanded`
        // when the new one's settings load.
        this.expanded = new Set(this.settings.expandedChests || []);

        // A panel reopened at start-up is created before this runs, so it drew
        // the whole chest list against an empty ledger and read "Nothing opened
        // yet" until it was closed and opened again. It is a no-op when the
        // panel is not up, which is the usual case.
        this._render();

        // Symmetric with `disable()`: registration removes whatever is already
        // registered first, so overwriting the field can never strand a handler
        // the unregister can no longer name. Two live handlers would record
        // every chest opening twice.
        if (this.lootOpenedHandler) webSocketHook.off('loot_opened', this.lootOpenedHandler);
        this.lootOpenedHandler = (data, context) => this._onLootOpened(data, context);
        webSocketHook.on('loot_opened', this.lootOpenedHandler);

        // After the handler, in the same turn, so no opening falls between the read and the counting of it
        this.openingSource?.start?.();
        this._loadOpeningDays();
        this._checkDropTables();

        registerCommand({
            name: 'Treasure Tracker',
            row: 'treasure',
            hint: 'Chests opened and what came out',
            run: () => this.toggle(),
        });
    }

    /**
     * Take the per-day opening record, which the chest ledger has no dates to replace. Registered by the recorder
     * rather than imported, since the recorder imports this module.
     * @param {{load: Function, fold: Function, dayId: Function, start?: Function, stop?: Function}} source
     */
    useOpeningRecord(source) {
        this.openingSource = source;
    }

    /** A sync pull brought days the copy does not hold: read them again */
    openingRecordPulled() {
        if (this.isInitialized) this._loadOpeningDays();
    }

    /**
     * Read this character's day rows and keep a copy that this tracker counts further openings into itself: the
     * recorder folds an opening only after an await, which would leave the popup one opening behind.
     * @returns {Promise<void>}
     */
    async _loadOpeningDays() {
        const source = this.openingSource;
        if (!source) return;
        const owner = this._owner();
        const pending = [];
        this._daysPending = pending;
        try {
            const rows = await source.load();
            if (this._daysPending !== pending || !this._stillOurs(owner)) return;
            // Copied before anything else runs: the recorder's rows are live and it is about to add to them
            const days = {};
            let firstDay = null;
            for (const row of rows) {
                days[row.d] = structuredClone(row);
                if (!firstDay || row.d < firstDay) firstDay = row.d;
            }
            this.openingDays = { firstDay, days };
            for (const opening of pending) this._foldOpeningDay(opening);
            this._daysPending = null;
            this._redraw();
        } catch (error) {
            console.error('[TreasureTracker] Reading the daily chest record failed:', error);
        }
    }

    /** Add one opening to the copy of the day rows */
    _foldOpeningDay({ day, chestHrid, count, gainedItems }) {
        if (!this.openingDays) return;
        this.openingDays.firstDay ??= day;
        this.openingDays.days[day] ??= { d: day, openings: {} };
        this.openingSource.fold(this.openingDays.days[day], chestHrid, count, gainedItems);
    }

    /**
     * Note any drop table change since this device last looked. Writes only its own record, and only on a change.
     * @returns {Promise<void>}
     */
    async _checkDropTables() {
        const data = dataManager.getInitClientData?.();
        const dropMap = data?.openableLootDropMap;
        if (!dropMap || dropMap === this._checkedDropMap) return;
        this._checkedDropMap = dropMap;
        try {
            const result = await storage.update(
                DROP_RECORD_KEY,
                (current) => noteDropTables(current, dropMap, data.versionTimestamp, Date.now()),
                'settings'
            );
            // A read or write that failed is tried again on a later draw
            if (!result) {
                this._checkedDropMap = null;
                return;
            }
            const firstRead = !this.dropRecord;
            this.dropRecord = result.value ?? null;
            if (firstRead || result.written) this._redraw();
        } catch (error) {
            this._checkedDropMap = null;
            console.error('[TreasureTracker] Checking the drop tables failed:', error);
        }
    }

    /** Redraw the panel and the overlay tile after something the expectations rest on has arrived */
    _redraw() {
        priceFeed++;
        if (this.isInitialized && this.panel) this._render();
    }

    /**
     * The entries of one chest that are not owed by today's table over every opening.
     * @param {string} chestHrid - The chest
     * @returns {Object|undefined} `{ [itemHrid]: changedExpectation(...) }`
     */
    _changed(chestHrid) {
        const entry = this.tally?.[chestHrid];
        const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[chestHrid];
        if (!entry?.opened || !dropTable) return undefined;

        const perChest = expectedLootPerChest(dropTable);
        const changes = chestChanges(this.dropRecord, chestHrid, isTestServer());
        const changed = {};
        for (const [itemHrid, list] of Object.entries(changes)) {
            changed[itemHrid] = changedExpectation(
                entry,
                chestHrid,
                itemHrid,
                perChest[itemHrid] || 0,
                list,
                this.openingDays,
                this.openingSource?.dayId
            );
        }
        return changed;
    }

    /**
     * Take in a ledger a sync pull wrote under the running page.
     *
     * `initialize()`'s pattern: the tally in hand is put back into the record so the load folds the stored
     * ledger under it. A chest opened while the read was out is in `this.tally` but not yet in the record, so
     * it is folded back in with the stored-ledger merge rather than lost. The panel is redrawn only when it is
     * open and something changed (`_render` does nothing without one).
     * @returns {Promise<void>}
     */
    async _refreshFromPull() {
        if (!this.isInitialized) return;
        // The pull that moved the ledger may have moved the day rows with it
        this._loadOpeningDays();
        const owner = this._owner();
        const held = this.tally;
        const replaced = this._replaced;
        this.ledger.set(held);
        if (!(await this.ledger.load())) return;
        if (!this._stillOurs(owner)) return;
        if (replaced !== this._replaced) {
            // A reset or import-replace landed while the read was out. The load folded the stored ledger's
            // larger counts under it, so the record is put back to what the replace meant before its write runs.
            this.ledger.set(this.tally);
            return;
        }
        const folded = this.tally === held ? this.ledger.get() : mergeStoredTally(this.ledger.get(), this.tally);
        if (JSON.stringify(folded) === JSON.stringify(this.tally)) return;
        this.tally = folded;
        this._render();
    }

    disable() {
        // Before anything else, so work suspended under the departing character
        // — a parked `initialize()`, an open confirmation dialog — finds the
        // number moved however this call goes on to fare
        this._generation += 1;
        try {
            unregisterCommand('Treasure Tracker');
            if (this.lootOpenedHandler) {
                webSocketHook.off('loot_opened', this.lootOpenedHandler);
                this.lootOpenedHandler = null;
            }
            this.openingSource?.stop?.();
            this._removePanel();
            this._removePopup();
            // The ledger is one character's. Dropped so the re-initialize that
            // follows a character switch reads the arriving character's, rather
            // than saving this one's under their key on the next chest.
            this.tally = {};
            this.openingDays = null;
            this._daysPending = null;
            this.scrollGrants = {};
            this.ledger.reset();
            this.settings = { ...DEFAULT_SETTINGS };
            // Those defaults are no character's saved choice: the alchemy lines' cowbell worth reads the saved one
            // again (on its own while the tracker is off) rather than taking "counted" from the reset
            this.settingsLoadedFor = undefined;
            this.settingsUnread = false;
            this.cowbellPreference = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Treasure Tracker] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Record an opening and redraw if anyone is looking.
     *
     * The ledger is one character's, and it is the arriving character's from the
     * moment the switch re-initializes this feature. A chest the departing character
     * opened whose message lands after that would be folded into the wrong lifetime
     * tally — and pop up over the wrong character's screen — so an opening from a
     * socket that no longer owns the active character is dropped.
     *
     * @param {Object} data - `loot_opened` message
     * @param {{socket?: Object}|null} [context] - Delivery context from the WebSocket hook
     */
    _onLootOpened(data, context) {
        // Optional-call for the same reason as the other dataManager reaches here:
        // Core is a separate bundle in the split build, and "not yet loaded" has to
        // mean permissive rather than throw
        if (dataManager.isFromActiveSocket?.(context) === false) return;

        const chestHrid = data?.openedItem?.itemHrid;
        if (!chestHrid) return;
        // A scroll is not treasure: it pays a buff, has no drop table, and would
        // sit in the ledger as a row with nothing to measure. No popup either.
        if (isScrollItem(chestHrid)) {
            this._recordScrollGrant(chestHrid, data);
            return;
        }

        const count = data.openedItem.count || 1;
        this.tally = recordOpening(this.tally, chestHrid, count, data.gainedItems);
        this._save();
        if (this.openingSource) {
            const day = this.openingSource.dayId(Date.now());
            const opening = { day, chestHrid, count, gainedItems: data.gainedItems };
            this._daysPending?.push(opening);
            this._foldOpeningDay(opening);
        }
        this._checkDropTables();
        if (this.panel) this._render();
        if (config.getSetting('treasureTracker_popup')) this._showOpening(chestHrid);
    }

    /**
     * Remember the buffs a scroll just granted, for the panel's "Scroll buffs" lines. Nothing is
     * recorded for a message with no grants (absent or empty `grantedBuffs`).
     * @param {string} scrollHrid - The scroll opened
     * @param {Object} data - `loot_opened` message
     */
    _recordScrollGrant(scrollHrid, data) {
        const last = describeGrantedBuffs(data?.grantedBuffs);
        if (last.length === 0) return;
        const previous = this.scrollGrants[scrollHrid];
        this.scrollGrants = {
            ...this.scrollGrants,
            [scrollHrid]: { opened: (previous?.opened || 0) + (data.openedItem.count || 1), last },
        };
        if (this.panel) this._render();
    }

    /**
     * The session's scroll openings and what each granted, under the chest rows. Display only: a
     * buff is not coin, so none of it is in any total above.
     * @returns {HTMLElement|null} Null when no scroll has been opened this session
     */
    _scrollSection() {
        const hrids = Object.keys(this.scrollGrants);
        if (hrids.length === 0) return null;

        const section = document.createElement('div');
        section.dataset.mwiScrollBuffs = 'true';
        Object.assign(section.style, { marginTop: '8px', paddingTop: '6px', borderTop: `1px solid ${COLORS.border}` });
        const heading = document.createElement('div');
        heading.textContent = 'Scroll buffs this session (not counted in the totals)';
        heading.style.fontWeight = '600';
        heading.style.marginBottom = '3px';
        section.appendChild(heading);

        for (const hrid of hrids) {
            const entry = this.scrollGrants[hrid];
            const line = document.createElement('div');
            line.textContent = `${itemName(hrid)} ×${entry.opened}: ${entry.last.map(formatGrantedBuff).join(', ')}`;
            section.appendChild(line);
        }
        return section;
    }

    /**
     * Show what the opening that just happened paid, against what it owed.
     *
     * Beside the game's own "Opened Loot" dialog, because that dialog answers
     * "what did I get" and leaves the only interesting question — "was that
     * good?" — to a feeling. The counts are the same ones on screen; the second
     * line under each is what the drop table said to expect.
     *
     * @param {string} chestHrid - What was opened
     */
    _showOpening(chestHrid) {
        const entry = this.tally[chestHrid];
        if (!entry?.last) return;

        const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[chestHrid];
        const opening = chestPerformance(entry.last, dropTable, this._priceOf());
        const lifetime = chestPerformance(entry, dropTable, this._priceOf(), this._changed(chestHrid));

        this._removePopup();
        this.popup = this._buildPopup(chestHrid, opening, lifetime);
        document.body.appendChild(this.popup);
        // Its own layer above the panel band (see POPUP_Z), so it is never renumbered underneath a panel
        registerFloatingPanel(this.popup, { managedZ: false });
        capHeightToWindow(this.popup);
        this._raiseLootDialog(0);

        // Size is always remembered; where it goes is not, unless you have
        // pinned it by moving it. Asking for the position back regardless was
        // most of why the popup stopped appearing beside the chest dialog — a
        // stale position was reapplied on every opening, and if the dialog was
        // not found within the retries the popup simply stayed there.
        //
        // Placed after the size is back rather than before, because placement
        // measures the popup and a width applied afterwards would move the edge
        // it was measured against.
        const pinned = this.settings.popupPinned;
        // Kept out of sight until it has somewhere to be. The stored size is an
        // IndexedDB read away and the game's dialog a few frames away; showing
        // the popup at its default corner meanwhile and then jumping it beside
        // the dialog read as the popup opening in the wrong place
        this.popup.style.visibility = 'hidden';
        if (!pinned) this._placeBesideDialog(0);
        // The popup this restore is for. A storage read takes long enough for
        // the player to close one chest and open the next, and the continuation
        // below would then size and reveal the *new* popup using the old one's
        // stored geometry — or, worse, un-hide a popup whose own restore is
        // still in flight. Identity is checked rather than mere existence
        const popup = this.popup;
        restoreGeometry(popup, POPUP_GEOMETRY_KEY, { width: OPENING_MIN_WIDTH, height: 120 }, { position: pinned })
            .then(() => {
                // The height fits the chest being shown, not the chest the popup was
                // once resized on. capHeightToWindow already sized it to its content
                // above; restoring a stored height on top of that clipped every
                // chest with more rows than the one the resize happened on. Width is
                // the half of a resize worth keeping, and it changes how rows wrap —
                // so the height is re-fitted after the width lands.
                if (this.popup !== popup) return;
                this.popup.style.height = '';
                capHeightToWindow(this.popup);
                if (pinned) {
                    this.popup.style.visibility = '';
                    return;
                }
                // The width just landed, so the edge it was placed against may have
                // moved: place once more — quietly, because the first round of
                // retries may still be waiting on the dialog and this pass must
                // neither start a second round nor reveal the popup in the corner
                this._placeBesideDialog(DIALOG_TRIES, { quiet: true });
            })
            .catch((error) => {
                // The popup is hidden until the restore says where it goes; a
                // restore that rejects (a storage read that failed) would otherwise
                // leave it hidden for ever — better in the default corner than not
                // there at all
                console.error('[TreasureTracker] Restoring the popup geometry failed:', error);
                if (this.popup === popup) this.popup.style.visibility = '';
            });
    }

    /**
     * Put the popup beside the game's Opened Loot dialog.
     *
     * The two are read together — the game's counts on the left, whether they
     * were good on the right — so a popup pinned to a screen corner makes you
     * look back and forth across the whole window.
     *
     * Measured after mounting, because the height depends on how many items the
     * chest paid out — and retried, because the dialog is rendered from the same
     * message that brings us the loot and is reliably not there yet on the first
     * look. Falls back to the top-right corner once the retries run out, which
     * is what happens when a chest is opened by a route that raises no dialog.
     *
     * @param {number} tries - How many attempts have been made
     * @param {Object} [options]
     * @param {boolean} [options.quiet=false] - A re-placement after the size
     *   came back: never retries and never reveals the popup itself, since
     *   the original round of retries is still the one deciding when it shows
     */
    /**
     * Lift the game's loot dialog above every floating panel, so a Combat Sim left open does not hide it.
     * The dialog's stacking comes from its outermost fixed ancestor (the modal root with the backdrop), so
     * that is what is raised; it is the game's own element and goes away with the dialog. Retried while
     * React is still rendering it, and dropped once this popup is no longer the one showing.
     * @param {number} tries - Attempts made so far
     * @private
     */
    _raiseLootDialog(tries) {
        const popup = this.popup;
        if (!popup) return;
        const dialog = document.querySelector(LOOT_DIALOG_SELECTOR);
        if (!dialog) {
            if (tries >= DIALOG_TRIES) return;
            setTimeout(() => {
                if (this.popup === popup) this._raiseLootDialog(tries + 1);
            }, DIALOG_RETRY_MS);
            return;
        }
        let root = null;
        for (let el = dialog; el && el !== document.body; el = el.parentElement) {
            if (getComputedStyle(el).position === 'fixed') root = el;
        }
        if (root) root.style.zIndex = String(LOOT_DIALOG_Z);
    }

    _placeBesideDialog(tries, { quiet = false } = {}) {
        if (!this.popup) return;

        const dialog = document.querySelector(LOOT_DIALOG_SELECTOR);
        // Not up yet — the message that told us about the loot is the same one
        // React is still rendering the dialog from
        if (!dialog || !dialog.getBoundingClientRect().width) {
            if (quiet) return;
            if (tries >= DIALOG_TRIES) {
                // No dialog to sit beside: the default corner it is, and shown
                this._stopDialogWait();
                this.popup.style.visibility = '';
                return;
            }
            if (tries === 0) this._watchForDialog();
            const retry = setTimeout(() => this._placeBesideDialog(tries + 1), DIALOG_RETRY_MS);
            this._dialogRetry = retry;
            return;
        }

        const anchor = dialog.getBoundingClientRect();
        const self = this.popup.getBoundingClientRect();
        if (!self.width) {
            if (!quiet) {
                this._stopDialogWait();
                this.popup.style.visibility = '';
            }
            return;
        }

        this._stopDialogWait();
        const place = placeBesideDialog(anchor, self, { width: window.innerWidth, height: window.innerHeight });
        if (place.height) this.popup.style.height = `${place.height}px`;
        Object.assign(this.popup.style, {
            left: `${place.left}px`,
            top: `${place.top}px`,
            right: 'auto',
            visibility: '',
        });
    }

    /**
     * Place the popup the moment the game's dialog is in the page. The retry timer alone left it
     * behind whenever timers were running late, as they are just after returning to a hidden tab,
     * while the dialog itself comes straight from the socket message. The timer stays for a chest
     * opened by a route that raises no dialog.
     */
    _watchForDialog() {
        this._dialogWatch?.disconnect();
        const popup = this.popup;
        this._dialogWatch = new MutationObserver(() => {
            if (this.popup !== popup) {
                this._stopDialogWait();
                return;
            }
            if (document.querySelector(LOOT_DIALOG_SELECTOR)?.getBoundingClientRect().width) {
                this._placeBesideDialog(DIALOG_TRIES);
            }
        });
        this._dialogWatch.observe(document.body, { childList: true, subtree: true });
    }

    /** Stop waiting for the dialog, by timer and by observer. */
    _stopDialogWait() {
        clearTimeout(this._dialogRetry);
        this._dialogRetry = null;
        this._dialogWatch?.disconnect();
        this._dialogWatch = null;
    }

    /**
     * Write the ledger back, folding the stored one under it — or, for a
     * reset or an import, replacing it outright.
     * @param {Object} [options]
     * @param {boolean} [options.replace=false] - Write the ledger as-is; for
     *   the writes whose point is that counts go away
     */
    _save({ replace = false } = {}) {
        if (replace) this._replaced += 1;
        this.ledger.set(this.tally);
        this.ledger.save({ overwrite: replace }).catch((error) => {
            console.error('[TreasureTracker] Saving the chest tally failed:', error);
        });
    }

    /**
     * Purge scroll rows a build before this one recorded in the ledger, once
     * per character.
     *
     * `withoutScrolls` keeps them out of what is drawn, but the buckets are
     * still in storage — see `purgeScrollRows` in `chest-tally.js` for why a
     * reset, not a plain delete, is what actually removes them for good, and
     * `mergeStoredTally` for the merge contract that leans on.
     *
     * The flag is read and written the same way `settings-storage.js`'s
     * default-rewrite records are: set even when there was nothing to purge,
     * so a clean ledger is never charged for this again, and left unset on a
     * read that could not be made or a write that did not land, so the next
     * load tries again rather than losing the purge.
     *
     * @param {{generation: number, charId: string|null}} owner - From
     *   `_owner()`, taken before this ran; checked after every await so a
     *   character switch mid-purge stands this down rather than writing the
     *   departing character's purge under the arriving character's flag, or
     *   the arriving character's purged tally under the departing one's key
     */
    async _purgeScrollRowsOnce(owner) {
        try {
            // A scroll is told from a chest by its game-data category, so a
            // pass made before the static client data has loaded finds no
            // scrolls anywhere — and would then set the flag, recording a
            // purge that never happened as done for this character for good.
            // The ordering is real, not hypothetical: data-manager polls for
            // that data for up to thirty seconds after load
            // (`tryLoadStaticData`) while features initialize off
            // `init_character_data`. Stand down and let the next load do it.
            if (!dataManager.getInitClientData?.()?.itemDetailMap) return;

            const done = await readScoped(SCROLL_PURGE_FLAG_KEY, 'settings', false);
            if (!this._stillOurs(owner)) return;
            if (done) return;

            const purged = purgeScrollRows(this.tally, isScrollItem);
            if (purged !== this.tally) {
                this.tally = purged;
                this.ledger.set(this.tally);
                const written = await this.ledger.save();
                if (!this._stillOurs(owner)) return;
                // A write that did not land must not be recorded as done: the
                // scroll rows are still sitting in storage, unstamped, ready
                // to be folded back in by the very next save — which is
                // exactly the failure a plain delete would have had every time.
                if (written === false) return;
            }

            await writeScoped(SCROLL_PURGE_FLAG_KEY, true, 'settings', true);
        } catch (error) {
            console.error('[TreasureTracker] Purging scroll rows failed:', error);
        }
    }

    /**
     * Open the panel, or raise it if it is already up.
     * @param {Object} [options] - `remember: false` when reopening at start-up,
     *   so restoring a panel is not itself recorded as opening one
     */
    show({ remember = true } = {}) {
        if (remember) saveOpenState(PANEL_GEOMETRY_KEY, true);
        if (this.panel && document.body.contains(this.panel)) {
            bringPanelToFront(this.panel);
            return;
        }
        this._createPanel();
    }

    /** Close it, and stop reopening it */
    hide() {
        saveOpenState(PANEL_GEOMETRY_KEY, false);
        this._removePanel();
    }

    /** Open if closed, close if open */
    toggle() {
        if (this.panel && document.body.contains(this.panel)) this.hide();
        else this.show();
    }

    /**
     * Reopen if the page was left with this panel up.
     *
     * The panel only; the chest popup is deliberately not restored. It is a
     * reaction to opening something, and a popup about a chest opened yesterday
     * reappearing on load would be a stale answer to a question nobody asked.
     */
    restore() {
        reopenIfLeftOpen(PANEL_GEOMETRY_KEY, () => this.show({ remember: false }));
    }

    /**
     * Your measured return on one chest kind, for the profit adjustment.
     *
     * Actual value out against the drop table's expectation, both priced at
     * today's prices through the panel's own price source — so the ratio says
     * "my openings run this far off the table", never "prices moved". This is
     * the treasure rate the dungeon profit option applies.
     *
     * @param {string} chestHrid - The chest item
     * @returns {{ratio: number, opened: number}|null} Null before anything has
     *   been opened, without a drop table, or when nothing could be priced
     */
    measuredReturn(chestHrid) {
        try {
            const entry = this.tally?.[chestHrid];
            const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[chestHrid];
            if (!entry?.opened || !dropTable) return null;

            const lifetime = chestPerformance(entry, dropTable, this._priceOf(), this._changed(chestHrid));
            if (!(lifetime.expectedValue > 0) || !Number.isFinite(lifetime.ratio)) return null;
            return { ratio: lifetime.ratio, opened: lifetime.opened };
        } catch (error) {
            console.error('[TreasureTracker] Measuring a chest return failed:', error);
            return null;
        }
    }

    /**
     * The rows to draw, and their totals.
     * @returns {{rows: Array<Object>, totals: Object}}
     */
    _summary() {
        const dropTables = dataManager.getInitClientData()?.openableLootDropMap || {};
        // `_purgeScrollRowsOnce` removes any scroll rows a build before this
        // one left in the ledger, but this filter stays: nothing new is
        // recorded for a scroll (see the early return in _onLootOpened), so
        // it is only ever defensive — a ledger the purge has not yet reached
        // (an unreadable flag read, a write that has not landed) or a stray
        // row folded in from a peer that has not purged either.
        const rows = summariseTally(
            withoutScrolls(this.tally),
            dropTables,
            this._priceOf(),
            (itemHrid) => this._chosenZero(itemHrid),
            (chestHrid) => this._changed(chestHrid)
        );
        // Totals are taken before sorting, because they are the same figures
        // whichever way the rows are ordered
        const totals = tallyTotals(rows);
        return { rows: sortSummary(rows, this.settings.sortMode, itemName, itemSortIndex), totals };
    }

    /**
     * The one price source both the ledger and the popup read through, so a
     * chest cannot look lucky merely because two views priced it differently.
     * @returns {Function} `(itemHrid) => number|null`
     */
    _priceOf() {
        return (itemHrid) => {
            // Coins are the base currency and never appear on the market
            if (itemHrid === '/items/coin') return 1;
            if (itemHrid === COWBELL_HRID) return this._cowbellValue();

            const market = getItemPrice(itemHrid, { context: 'profit', side: 'sell' });
            if (market > 0) return market;

            // No market answer: an untradable reward, which is a judgement call
            return this._untradableValue(itemHrid);
        };
    }

    /**
     * What a cowbell is worth, if anything.
     *
     * Cowbells are not tradable; bags of ten are. So the value of one is a bag's
     * price less the tax you pay selling it, split ten ways — the same route
     * `expected-value-calculator.js` takes, including its Iron Cow exemption:
     * a character with no market access pays no bag tax.
     *
     * @returns {number|null} Coins per cowbell, or null when they are not counted
     */
    _cowbellValue() {
        if (!this.settings.valueCowbells) return null;

        const bag = getItemPrice(COWBELL_BAG_HRID, { context: 'profit', side: 'sell' });
        if (!(bag > 0)) return null;
        const tax = isIronCowCharacter() ? 0 : COWBELL_BAG_TAX;
        return floorPriceAfterTax(bag, tax) / COWBELLS_PER_BAG;
    }

    /**
     * A cowbell's worth for other features that follow this tracker's choice (the alchemy "Instead of" lines'
     * crate values): 0 when cowbells are set to zero here, null when they count but no bag is priced.
     * @returns {number|null}
     */
    cowbellWorth() {
        const counted = this._cowbellsCounted();
        if (counted === null) return null;
        if (!counted) return 0;
        // A real order-book bid only: a custom or estimated bag price is no sale, and these lines leave estimates out
        const info = getItemPriceInfo(COWBELL_BAG_HRID, { context: 'profit', side: 'sell', marketQuote: true });
        if (!(info?.price > 0) || info.source !== 'book') return null;
        const tax = isIronCowCharacter() ? 0 : COWBELL_BAG_TAX;
        return floorPriceAfterTax(info.price, tax) / COWBELLS_PER_BAG;
    }

    /**
     * Whether this character counts cowbells, from their saved choice even while the tracker is off.
     *
     * The tracker reads its settings only in `initialize()`, which a player with the tracker off never runs; the
     * defaults would then count cowbells against a saved "Cowbells at zero". So the choice is read on its own here,
     * once per character, and null until it arrives or while no character is known (the caller shows no cowbell
     * worth meanwhile).
     * @returns {boolean|null}
     */
    _cowbellsCounted() {
        const charId = dataManager.getCurrentCharacterId?.() ?? null;
        // No character yet: nothing to read or cache, since a default cached under a null id would match the
        // next null lookup and count cowbells against a saved "Cowbells at zero"
        if (charId === null) return null;
        if (this.settingsLoadedFor === charId) return Boolean(this.settings.valueCowbells);
        if (this.cowbellPreference?.charId === charId) return this.cowbellPreference.value;
        if (this.cowbellPreferenceLoading !== charId) this._readCowbellPreference(charId);
        return null;
    }

    /**
     * Read one character's saved cowbell choice without starting the tracker.
     * @param {string|null} charId - The character it is read for; a switch before it lands drops it
     */
    async _readCowbellPreference(charId) {
        this.cowbellPreferenceLoading = charId;
        try {
            const saved = await readScoped(SETTINGS_KEY, 'settings', null, ADOPT_LEGACY);
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== charId) return;
            this.cowbellPreference = { charId, value: saved?.valueCowbells ?? DEFAULT_SETTINGS.valueCowbells };
        } catch (error) {
            console.error('[TreasureTracker] Reading the cowbell setting failed:', error);
        } finally {
            if (this.cowbellPreferenceLoading === charId) this.cowbellPreferenceLoading = undefined;
        }
    }

    /**
     * What an untradable reward is worth, under the current setting.
     *
     * Read from the game's own shop data rather than a hardcoded price list, so
     * a shop change does not quietly leave the figure a version behind.
     *
     * @param {string} itemHrid - The item
     * @returns {number|null} A value, or null to leave it out of the comparison
     */
    _untradableValue(itemHrid) {
        // A scroll has its own switch, whatever the cape button says
        if (isScrollItem(itemHrid)) {
            return this.settings.scrollValue === 'zero' ? null : this._tokenValue(itemHrid);
        }

        // Tokens and nested containers are valued by the valuers the rest of Toolasha
        // uses, in every cape mode; null (never 0) when that valuer has nothing yet
        const derived = this._derivedValue(itemHrid);
        if (derived !== undefined) return derived;

        // Only equipment answers to the cape button. A Mirror of Protection stands
        // in for a cape; it is not what a token, a nested chest, a cache, a crate
        // or a task item is worth, so those take the token path in every mode.
        if (!isEquipmentItem(itemHrid)) return this._tokenValue(itemHrid);

        const mode = this.settings.capeValue;
        if (mode === 'zero') return null;
        if (mode === 'mirror') return getItemPrice(MIRROR_HRID, { context: 'profit', side: 'sell' }) || null;
        return this._tokenValue(itemHrid);
    }

    /**
     * Whether a setting counts this untradable reward as nothing, which is the player's choice and not a
     * missing price. Follows {@link _cowbellValue} and {@link _untradableValue}'s two 'zero' answers.
     * @param {string} itemHrid - The item
     * @returns {boolean}
     */
    _chosenZero(itemHrid) {
        if (itemHrid === COWBELL_HRID) return !this.settings.valueCowbells;
        if (isScrollItem(itemHrid)) return this.settings.scrollValue === 'zero';
        return (
            this.settings.capeValue === 'zero' &&
            isEquipmentItem(itemHrid) &&
            this._derivedValue(itemHrid) === undefined
        );
    }

    /**
     * What a currency token or a container found inside a chest is worth.
     *
     * Each goes through the valuer the rest of Toolasha already uses, which
     * keeps its own pricing side and tax convention — none is added here:
     * dungeon tokens through their shop (`calculateDungeonTokenValue`), the
     * labyrinth token through the labyrinth shop, a task token through the task
     * shop, and a chest, cache, crate or gift through its expected contents —
     * untaxed, like every tradable drop this panel prices directly. The
     * expected-value calculator is read through the bundle bridge (the one copy
     * that ran `initialize()`); it values its own contents and never calls back
     * into this tracker, so a container cannot loop here.
     *
     * @param {string} itemHrid - The item
     * @returns {number|null|undefined} Coins; null when the valuer has no answer
     *   yet (never 0); undefined when the item is neither a token nor a container
     */
    _derivedValue(itemHrid) {
        const positive = (value) => (value > 0 ? value : null);

        if (DUNGEON_TOKEN_HRIDS.has(itemHrid)) return positive(calculateDungeonTokenValue(itemHrid));

        if (itemHrid === LABYRINTH_TOKEN_HRID) {
            const shopMap = dataManager.getInitClientData()?.labyrinthShopItemDetailMap;
            if (!shopMap) return null;
            return positive(
                labyrinthTokenValue(shopMap, (hrid) => getItemPrice(hrid, { context: 'profit', side: 'sell' }))
            );
        }

        if (itemHrid === TASK_TOKEN_HRID) {
            // The task shop prices an openable line through the calculator, so before it is
            // ready the best line (and the token) would be undervalued
            if (!this._evReady()) return null;
            // A best line whose contents could not all be priced is a floor, and Treasure has no
            // partial-price notion to carry that: leave the token unpriced rather than low
            const best = findBestTaskShopValue();
            return best?.partialDrops > 0 ? null : positive(best?.perToken);
        }

        const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[itemHrid];
        if (Array.isArray(dropTable) && dropTable.length > 0) {
            if (!this._evReady()) return null;
            // Untaxed, like Treasure's tradable prices. A container with any drop nobody can
            // price is a lower bound; there is no partial-price notion to carry that, so unpriced
            const result = expectedValueCalculator().calculateContainerValue(itemHrid, null, {
                path: new Set([itemHrid]),
                truncated: false,
                gross: true,
            });
            return result?.missingCount > 0 ? null : positive(result?.expectedValue);
        }

        return undefined;
    }

    /**
     * Whether the shared expected-value calculator is ready, asking it to start when it is not.
     *
     * Its registry entry is gated by the item tooltip setting, so with that off nothing else
     * ever initializes it. Treasure asks the one shared copy (through the bridge) to start,
     * once at a time, and redraws when it lands. The tooltip setting is not touched.
     * @returns {boolean} True when the calculator can answer now
     */
    _evReady() {
        const calculator = expectedValueCalculator();
        if (!calculator) return false;
        if (calculator.isInitialized) return true;
        if (!this._evInitPending && typeof calculator.initialize === 'function') {
            this._evInitPending = true;
            Promise.resolve(calculator.initialize())
                .catch((error) => console.error('[TreasureTracker] Expected-value init failed:', error))
                .finally(() => {
                    this._evInitPending = false;
                    if (!this.isInitialized || !calculator.isInitialized) return;
                    priceFeed++;
                    if (this.panel) this._render();
                });
        }
        return false;
    }

    /**
     * What the shop (or the labyrinth shop) charges for an item, in coins.
     * @param {string} itemHrid - The item
     * @returns {number|null} A value, or null when no shop sells it
     */
    _tokenValue(itemHrid) {
        // Token value: what the tokens it costs would otherwise have bought.
        //
        // Every cost on the line, not `costs[0]`: a line whose first cost is coins
        // used to have `/items/coin` handed to the dungeon-token valuer, which
        // produced a plausible-looking number for a currency that is worth exactly
        // 1, and a line paid for in two currencies was charged for one of them.
        // `shopPurchasePriceByMode` sums a line properly and divides by
        // `outputCount`, valuing each currency as a dungeon token or at its sell price.
        // A seal is worth what decomposing it returns, not the tokens the labyrinth shop charges for it
        if (SEAL_HRIDS.has(itemHrid)) {
            const seal = calculateLabyrinthItemValue(itemHrid);
            return seal?.value > 0 ? seal.value : null;
        }

        const data = dataManager.getInitClientData();
        const shop = data?.shopItemDetailMap || {};
        const shopPrice = shopPurchasePriceByMode(itemHrid, [shop]);
        if (shopPrice > 0) return shopPrice;

        // The labyrinth keeps its own shop under its own map, and the scrolls a
        // combat chest drops are in it and nowhere else. Without this they price
        // at nothing and vanish from the contents rather than showing a value —
        // which is what "the ported Treasure is missing the scrolls" was.
        return labyrinthRewardValue(itemHrid, data?.labyrinthShopItemDetailMap, (hrid) =>
            getItemPrice(hrid, { context: 'profit', side: 'sell' })
        );
    }

    _saveSettings() {
        if (this.settingsUnread) {
            console.warn(
                '[TreasureTracker] Not saving: the saved settings have not been read. Reload if this keeps happening'
            );
            return;
        }
        writeScoped(SETTINGS_KEY, this.settings, 'settings').catch((error) => {
            console.error('[TreasureTracker] Saving treasure settings failed:', error);
        });
    }

    /**
     * The item sprite sheet the game is on today.
     *
     * Read off any icon already on the page rather than pinned, because the URL
     * carries a build hash the game regenerates.
     * @returns {string} Sprite URL, or '' if none is on screen yet
     */
    _spriteUrl() {
        if (this._sprite) return this._sprite;
        const use = document.querySelector('svg use[href*="items_sprite"]');
        this._sprite = use?.getAttribute('href')?.split('#')[0] || '';
        return this._sprite;
    }

    /**
     * @param {string} itemHrid - Item to draw
     * @param {number} size - Pixels
     * @returns {SVGElement|HTMLElement} An icon, or a spacer if the sheet is unknown
     */
    _icon(itemHrid, size = 18) {
        const sprite = this._spriteUrl();
        if (!sprite) {
            const spacer = document.createElement('span');
            spacer.style.width = `${size}px`;
            return spacer;
        }
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.style.flex = '0 0 auto';
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `${sprite}#${itemHrid.split('/').pop()}`);
        svg.appendChild(use);
        return svg;
    }

    /**
     * Build the just-opened popup.
     * @param {string} chestHrid - What was opened
     * @param {Object} opening - Performance of this opening
     * @param {Object} lifetime - Performance of every opening of this chest
     * @returns {HTMLElement} The popup
     */
    _buildPopup(chestHrid, opening, lifetime) {
        const popup = document.createElement('div');
        popup.id = POPUP_ID;
        Object.assign(popup.style, {
            position: 'fixed',
            top: '80px',
            right: '40px',
            zIndex: String(POPUP_Z),
            width: '340px',
            maxWidth: 'calc(100vw - 16px)',
            ...GAME_FRAME,
            color: COLORS.text,
            fontSize: '11px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        const touch = isMobileMode();
        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            // The same treatment the panel's header has, for the same reason:
            // the title is a chest name and some of them are long, so on a
            // narrow screen a title pushed against a close button in the flow
            // is a close button pushed off the end.
            flexWrap: 'wrap',
            gap: '8px',
            padding: '7px 8px 7px 11px',
            // Room kept clear on the right for the close button, which sits
            // outside the flow below
            paddingRight: `${touch ? CLOSE_GUTTER.touch : CLOSE_GUTTER.pointer}px`,
            position: 'relative',
            borderBottom: `1px solid ${COLORS.border}`,
            cursor: 'move',
            userSelect: 'none',
        });
        const title = document.createElement('span');
        title.textContent = `Treasure — ${itemName(chestHrid)}`;
        title.style.fontWeight = '600';
        header.appendChild(title);

        // Out of the flow entirely and pinned to the popup's top right corner,
        // so the way out of it is in the same place whatever the title does
        const closeBtn = this._headerButton('✕', () => this._removePopup());
        closeBtn.title = 'Close';
        Object.assign(closeBtn.style, { position: 'absolute', top: '3px', right: '4px' });
        if (touch) {
            Object.assign(closeBtn.style, {
                minWidth: `${TOUCH_TARGET}px`,
                minHeight: `${TOUCH_TARGET}px`,
                fontSize: '16px',
            });
        }
        header.appendChild(closeBtn);
        popup.appendChild(header);

        const body = document.createElement('div');
        // Scrolls rather than grows, so a chest that paid out twenty items does
        // not make a popup taller than the window
        Object.assign(body.style, { padding: '6px 9px 8px', flex: '1', overflow: 'auto', minHeight: '0' });
        popup.appendChild(body);

        const subtitle = document.createElement('div');
        subtitle.textContent = `Last opening (×${opening.opened})`;
        subtitle.style.fontWeight = '600';
        subtitle.style.marginBottom = '3px';
        body.appendChild(subtitle);

        const verdict = formatReturn(opening.ratio);
        const summary = document.createElement('div');
        Object.assign(summary.style, { display: 'flex', justifyContent: 'space-between', marginBottom: '7px' });
        // The side of the book the figure is on, said out loud, as TReasure
        // does. Toolasha prices loot through the profit pricing mode rather than
        // always at bid, so the same chest can be worth 45.44K here and 43.1K
        // there — and without the word there is no way to tell that apart from
        // one of them being wrong.
        const paid = document.createElement('span');
        paid.textContent = formatLargeNumber(Math.round(opening.actualValue));
        paid.style.color = verdict.color;
        const basis = document.createElement('span');
        basis.textContent = ` ${pricingBasis()}`;
        basis.style.color = COLORS.textDim;
        basis.title =
            'Which side of the market these values are taken from. ' +
            'Set by the profit pricing mode in Toollennium’s settings.';
        paid.appendChild(basis);
        paid.appendChild(expectedNote(opening));
        const pct = document.createElement('span');
        pct.textContent = verdict.text;
        pct.style.color = verdict.color;
        summary.appendChild(paid);
        summary.appendChild(pct);
        body.appendChild(summary);

        // Only the rows are redrawn on a sort, so the popup keeps its place, scroll and size
        const shown = worthShowing(opening.items);
        const labelRow = this._openingLabelRow(cleanPopupSort(this.settings.popupSort), (key) => {
            const next = nextPopupSort(cleanPopupSort(this.settings.popupSort), key);
            this.settings.popupSort = next;
            this._saveSettings();
            this._paintOpeningHeadings(labelRow, next);
            paintRows(next);
        });
        body.appendChild(labelRow);
        const paintRows = (sort) => {
            for (const old of body.querySelectorAll('[data-role="opening-row"]')) old.remove();
            let anchor = labelRow;
            for (const item of sortOpeningItems(shown, sort)) {
                const row = this._openingRow(item);
                row.dataset.role = 'opening-row';
                anchor.after(row);
                anchor = row;
            }
        };
        paintRows(cleanPopupSort(this.settings.popupSort));

        const total = document.createElement('div');
        Object.assign(total.style, {
            display: 'flex',
            justifyContent: 'space-between',
            borderTop: `1px solid ${COLORS.border}`,
            marginTop: '7px',
            paddingTop: '6px',
        });
        const lifeVerdict = formatReturn(lifetime.ratio);
        const totalLabel = document.createElement('span');
        totalLabel.textContent = `All ${lifetime.opened} opened`;
        const totalValue = document.createElement('span');
        totalValue.textContent = `${formatLargeNumber(Math.round(lifetime.actualValue))} · ${lifeVerdict.text}`;
        totalValue.style.color = lifeVerdict.color;
        totalLabel.appendChild(expectedNote(lifetime));
        total.appendChild(totalLabel);
        total.appendChild(totalValue);
        body.appendChild(total);

        const full = document.createElement('button');
        full.textContent = 'View full stats';
        styleGameButton(full, 'primary');
        full.style.width = '100%';
        full.addEventListener('click', (event) => {
            // The popup stays. It is the thing you were reading when you decided
            // you wanted more, and closing it to answer that is taking away the
            // question along with it.
            event.stopPropagation();
            this.show();
        });
        // Outside the scrolling body, so a popup squeezed above the dialog on a phone still shows it. On a touch
        // screen the resize handle is 26 px, so the button sits clear above that.
        const footer = document.createElement('div');
        Object.assign(footer.style, { flexShrink: '0', padding: `0 9px ${touch ? '26px' : '8px'}` });
        footer.appendChild(full);
        popup.appendChild(footer);

        // Moving it says "here, for now" — it no longer flips the
        // follows-the-dialog setting, which lives in the settings gear alone.
        // Moving-to-pin read as the popup silently changing its own setting:
        // one nudge and it stopped following the chest dialog with nothing on
        // screen saying why. The position is still saved, so a popup that *is*
        // pinned keeps opening where it was last put.
        this._detachPopupDrag = makeDraggable(popup, header, (position) => {
            saveGeometry(POPUP_GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this._detachPopupResize = makeResizable(popup, {
            minWidth: OPENING_MIN_WIDTH,
            minHeight: 120,
            onResize: (size) => saveGeometry(POPUP_GEOMETRY_KEY, size),
        });

        this.popupMinimizeCtl = attachMinimize({
            panel: popup,
            header,
            body,
            panelKey: POPUP_GEOMETRY_KEY,
            beforeEl: closeBtn,
            accent: COLORS.text,
        });

        // Dismissed by clicking away from it, the way the game's own loot dialog
        // and MCS's treasure pane both behave. Deferred by a tick so the click
        // that *opened* it does not immediately close it again.
        //
        // Pinning does not disable this, though it used to. The two are separate
        // questions — pinning says where the popup opens, not that it should
        // stay on screen — and conflating them meant that pinning it once, which
        // for a while a single click on its header was enough to do, silently
        // took the dismissal away as well.
        this._onOutsideClick = (event) => {
            if (!this.popup || this.popup.contains(event.target)) return;
            // The full-stats panel is this popup's own offspring; clicking in it
            // is not clicking away
            if (this.panel?.contains(event.target)) return;
            // Nor is a click on another Toolasha panel — minimizing a Combat Sim
            // left open, say. The game's loot dialog survives that click too: it
            // closes only on its own backdrop, which the panel sits above.
            if (event.target?.closest?.(`[${SURFACE_ATTRIBUTE}]`)) return;
            this._removePopup();
        };
        const arm = setTimeout(() => document.addEventListener('mousedown', this._onOutsideClick, true), 0);
        this._popupArm = arm;

        return popup;
    }

    /**
     * The column headings of the popup's item rows, once, above the first row. Same grid as the rows.
     * @returns {HTMLElement}
     */
    _openingLabelRow(sort = null, onSort = null) {
        const band = document.createElement('div');
        band.dataset.role = 'opening-labels';
        Object.assign(band.style, {
            display: 'grid',
            gridTemplateColumns: OPENING_GRID,
            gap: '3px',
            fontSize: '10px',
            color: COLORS.textDim,
            paddingBottom: '2px',
            borderBottom: `1px solid ${COLORS.border}`,
            marginBottom: '2px',
        });
        // Dropped (Qty, Value, vs exp.), then what the drop table owed (Qty, Value)
        const columns = [null, 'qty', 'value', 'vs', 'expQty', 'expVal'];
        const touch = isMobileMode();
        columns.forEach((key, index) => {
            const span = this._span(key ? POPUP_SORT_COLUMNS[key].label : '');
            span.style.textAlign = index === 1 ? 'left' : 'right';
            if (key && onSort) {
                span.dataset.sortKey = key;
                span.setAttribute('role', 'button');
                span.tabIndex = 0;
                span.style.cursor = 'pointer';
                span.style.userSelect = 'none';
                if (touch) span.style.minHeight = `${TOUCH_TARGET - 8}px`;
                span.addEventListener('click', () => onSort(key));
                span.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSort(key);
                    }
                });
            }
            band.appendChild(span);
        });
        band.title =
            'Left of the bar: what dropped, what it was worth, and how that compares with what was owed. ' +
            'Right of it: what the drop table owed for this opening.' +
            (onSort
                ? ' Click a heading to sort by it; click again to reverse, and once more for the drop-table order.'
                : '');
        this._paintOpeningHeadings(band, sort);
        return band;
    }

    /**
     * Mark the active heading with an arrow (down is largest first) and leave the others plain.
     * @param {HTMLElement} band - From `_openingLabelRow`
     * @param {{key: string, dir: string}|null} sort
     */
    _paintOpeningHeadings(band, sort) {
        for (const span of band.querySelectorAll('[data-sort-key]')) {
            const key = span.dataset.sortKey;
            const active = Boolean(sort) && sort.key === key;
            const label = POPUP_SORT_COLUMNS[key].label;
            span.textContent = active ? `${sort.dir === 'asc' ? '▴' : '▾'} ${label}` : label;
            span.style.color = active ? COLORS.text : COLORS.textDim;
            span.style.fontWeight = active ? '600' : '';
            span.setAttribute('aria-sort', active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
        }
    }

    /**
     * One item on one line: what dropped, what it was worth, how that compares, then what was owed.
     * The headings are in `_openingLabelRow`, once above the rows.
     *
     * @param {Object} item - From `chestPerformance`
     * @returns {HTMLElement} The row
     */
    _openingRow(item) {
        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'grid',
            gridTemplateColumns: OPENING_GRID,
            gap: '3px',
            alignItems: 'center',
            padding: '1px 0',
            fontVariantNumeric: 'tabular-nums',
        });
        if (item.unpriced) {
            row.title =
                'Nothing will price this, so it counts towards neither side of the total — but the count against ' +
                'what was owed still holds, and that is what the percentage here is.';
        }

        // Value where there is a price, counts where there is not. An item
        // nothing will price still has a drop rate, and "four when you were owed
        // two and a quarter" is the same fact whether or not the market has an
        // opinion — it is only the *total* it cannot join.
        const ratio = openingRatio(item);
        const verdict = formatReturn(ratio);

        const actualCount = this._span(formatLargeNumber(item.actualCount));
        // An item nothing can price gets a row and no figure. A dash says "this
        // came out and is not counted"; a zero would say the chest gave you
        // something worthless, which is a different and wrong claim.
        const actualValue = this._span(item.unpriced ? '—' : formatLargeNumber(Math.round(item.actualValue)));
        actualValue.style.color = item.unpriced ? COLORS.textDim : COLORS.good;
        actualValue.style.textAlign = 'right';
        const diff = this._span(verdict.text);
        diff.style.color = verdict.color;
        diff.title = verdict.title;
        diff.style.textAlign = 'right';

        // Small expectations are the interesting ones — a rare owed 0.02 of
        // itself rounds to nothing and would read as owing zero
        const expectedCount = this._span(
            item.expectedCount < 10 ? item.expectedCount.toFixed(2) : formatLargeNumber(Math.round(item.expectedCount))
        );
        expectedCount.style.color = COLORS.textDim;
        expectedCount.style.textAlign = 'right';
        const expectedValue = this._span(
            item.unpriced ? 'no price' : formatLargeNumber(Math.round(item.expectedValue))
        );
        expectedValue.style.color = COLORS.textDim;
        expectedValue.style.textAlign = 'right';

        row.append(
            this._icon(item.itemHrid, OPENING_ICON_SIZE),
            actualCount,
            actualValue,
            diff,
            expectedCount,
            expectedValue
        );
        return row;
    }

    /** Take down the last opening's figures, for a walk that moves on to its next stack. */
    closeOpening() {
        this._removePopup();
    }

    /** @private */
    _removePopup() {
        this._stopDialogWait();
        clearTimeout(this._popupArm);
        this._popupArm = null;
        if (this._onOutsideClick) {
            document.removeEventListener('mousedown', this._onOutsideClick, true);
            this._onOutsideClick = null;
        }
        this._detachPopupDrag?.();
        this._detachPopupDrag = null;
        this._detachPopupResize?.();
        this._detachPopupResize = null;
        this.popupMinimizeCtl?.destroy();
        this.popupMinimizeCtl = null;
        if (!this.popup) return;
        unregisterFloatingPanel(this.popup);
        this.popup.remove();
        this.popup = null;
    }

    _createPanel() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        Object.assign(this.panel.style, {
            position: 'fixed',
            top: '80px',
            right: '80px',
            zIndex: String(config.Z_FLOATING_PANEL),
            // Clamped so the first open on a phone is not wider than the screen
            width: `min(${DEFAULT_PANEL.width}px, 92vw)`,
            height: panelHeightCap(DEFAULT_PANEL.height),
            ...GAME_FRAME,
            color: COLORS.text,
            fontSize: '13px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        this.panel.appendChild(this._createHeader());

        this.contentEl = document.createElement('div');
        Object.assign(this.contentEl.style, { padding: '8px 10px', overflow: 'auto', flex: '1' });
        this.panel.appendChild(this.contentEl);

        this._detachDrag = makeDraggable(this.panel, this.headerEl, (position) => {
            saveGeometry(PANEL_GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this._detachResize = makeResizable(this.panel, {
            minWidth: MIN_PANEL.width,
            minHeight: MIN_PANEL.height,
            onResize: (size) => saveGeometry(PANEL_GEOMETRY_KEY, size),
        });

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);
        // The minimum is what the clamp is allowed to shrink a restored panel
        // to, so a 420 that no phone can honour is a minimum that hands the
        // panel back wider than the screen
        restoreGeometry(this.panel, PANEL_GEOMETRY_KEY, MIN_PANEL);

        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header: this.headerEl,
            body: this.contentEl,
            panelKey: PANEL_GEOMETRY_KEY,
            beforeEl: this.headerEl.lastElementChild,
            accent: COLORS.text,
            summary: () => this._minimizedSummary(),
        });

        this._render();
    }

    _createHeader() {
        const touch = isMobileMode();
        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            // The controls wrap onto a second line rather than pushing each
            // other off the side. On a 400px phone the row — title, two value
            // chips, gear, sort picker — was wider than the panel, and the one
            // thing it pushed off the end was the close button.
            flexWrap: 'wrap',
            gap: '6px',
            cursor: 'move',
            padding: '7px 8px 7px 11px',
            // Room kept clear on the right for the close button, which sits
            // outside the flow below
            paddingRight: `${touch ? CLOSE_GUTTER.touch : CLOSE_GUTTER.pointer}px`,
            position: 'relative',
            borderBottom: `1px solid ${COLORS.border}`,
            userSelect: 'none',
        });
        this.headerEl = header;

        const title = document.createElement('span');
        title.textContent = 'Treasure';
        title.style.fontWeight = '600';
        title.style.marginRight = '4px';

        // Both toggles change what every figure in the panel means, so they sit
        // in the header showing their current state rather than hidden behind
        // the gear
        this.capeBtn = this._toggleButton(
            () => CAPE_VALUE_LABEL[this.settings.capeValue],
            'Untradable equipment — capes, quivers, cloaks — has no market price. ' +
                'Value it at what its tokens would have bought, at a Mirror of Protection, or at nothing. ' +
                'Scrolls are not affected. Tokens and chests found inside chests are valued at what they buy, ' +
                'or at their expected contents.',
            () => {
                this.settings.capeValue = CAPE_VALUE_CYCLE[this.settings.capeValue] || 'token';
                this._saveSettings();
                this._refreshToggles();
                this._render();
            }
        );

        this.scrollBtn = this._toggleButton(
            () => SCROLL_VALUE_LABEL[this.settings.scrollValue] || SCROLL_VALUE_LABEL.token,
            'Scrolls are not tradable. Value them at what the labyrinth or shop would have charged, or at nothing.',
            () => {
                this.settings.scrollValue = SCROLL_VALUE_CYCLE[this.settings.scrollValue] || 'zero';
                this._saveSettings();
                this._refreshToggles();
                this._render();
            }
        );

        this.cowbellBtn = this._toggleButton(
            () => (this.settings.valueCowbells ? 'Cowbells counted' : 'Cowbells at zero'),
            'Cowbells are not tradable; bags of ten are. Counted, one is worth a bag less tax, split ten ways.',
            () => {
                this.settings.valueCowbells = !this.settings.valueCowbells;
                this._saveSettings();
                this._refreshToggles();
                this._render();
            }
        );

        const gear = this._headerButton('⚙', () => {
            this.configMode = !this.configMode;
            // Selected, it is the lit shade and stays lit under the pointer; unselected, it is a bare glyph again
            if (this.configMode) setButtonRest(gear, BUTTON_LOOK.quiet.hover, BUTTON_LOOK.quiet.hover);
            else setButtonVariant(gear, 'icon');
            this._render();
        });
        gear.title = 'Show or hide chests, and import or export your history';

        const picker = this._sortPicker();
        // Pushed to the right of whichever line it lands on, which is what the
        // old flex-1 spacer did on the one line there used to be
        picker.style.marginLeft = 'auto';

        // Out of the flow entirely and pinned to the panel's top right corner:
        // whatever the other controls do at whatever width, the way out of the
        // panel is in the same place and on screen.
        const closeBtn = this._headerButton('✕', () => this.hide());
        closeBtn.title = 'Close';
        Object.assign(closeBtn.style, {
            position: 'absolute',
            top: '3px',
            right: '4px',
        });
        if (touch) {
            Object.assign(closeBtn.style, {
                minWidth: `${TOUCH_TARGET}px`,
                minHeight: `${TOUCH_TARGET}px`,
                fontSize: '16px',
            });
        }

        header.append(title, this.capeBtn, this.scrollBtn, this.cowbellBtn, gear, picker, closeBtn);
        this._refreshToggles();
        return header;
    }

    /**
     * How the chest list is ordered.
     *
     * In the header rather than above the list because the header is built once,
     * and a `<select>` rebuilt by the panel's redraw would shut its own dropdown
     * under the pointer.
     *
     * @returns {HTMLSelectElement}
     */
    _sortPicker() {
        const picker = document.createElement('select');
        picker.classList.add('toolasha-select');
        picker.title =
            'How to order the chests. Luck answers "which one let me down"; ' +
            'the alphabet answers "where is the one I am looking for".';
        Object.assign(picker.style, {
            background: BUTTON_LOOK.quiet.rest,
            border: 'none',
            borderRadius: 'var(--radius-sm, 0.25rem)',
            color: COLORS.text,
            cursor: 'pointer',
            fontWeight: '600',
            fontSize: '0.75rem',
            height: 'calc(var(--button-height-normal, 1.875rem) - 0.375rem)',
            padding: '0 4px',
            maxWidth: '130px',
        });

        for (const mode of SORT_MODES) {
            const option = document.createElement('option');
            option.value = mode.key;
            option.textContent = mode.label;
            picker.appendChild(option);
        }
        // Its value is set by `_refreshToggles`, along with the other header
        // controls, because the settings arrive after the header is built
        this.sortPicker = picker;

        // The header is what you drag the panel by, so a pointer that came down
        // on the picker must not also start a drag
        picker.addEventListener('mousedown', (event) => event.stopPropagation());
        picker.addEventListener('change', () => {
            this.settings.sortMode = picker.value;
            this._saveSettings();
            this._render();
        });
        return picker;
    }

    /**
     * A header control that shows what it is currently set to.
     *
     * The label is a function rather than a string because these are cycled
     * rather than pressed, and a button that does not say where it landed leaves
     * you clicking through to find out.
     *
     * @param {Function} label - Returns the current label
     * @param {string} title - Hover explanation
     * @param {Function} onClick - Handler
     * @returns {HTMLButtonElement}
     */
    _toggleButton(label, title, onClick) {
        const button = document.createElement('button');
        button.title = title;
        styleGameButton(button, 'quiet', true);
        button.style.whiteSpace = 'nowrap';
        button._label = label;
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    /** Put the current setting back on the face of each toggle */
    _refreshToggles() {
        for (const button of [this.capeBtn, this.scrollBtn, this.cowbellBtn]) {
            if (!button?._label) continue;
            button.textContent = button._label();
            // Dimmed when the setting means "count this as nothing", so the
            // panel says at a glance that something is being left out
            const counting = !/zero|no value/i.test(button.textContent);
            button.style.opacity = counting ? '1' : '0.7';
        }

        // The header is built once, and a panel reopened at start-up builds it
        // before the settings have come back from storage — so it sat there
        // claiming "Token value / Cowbells counted / Luck" whatever you had
        // actually chosen, until it was closed and opened again.
        if (this.sortPicker && this.sortPicker !== document.activeElement) {
            const known = SORT_MODES.some((mode) => mode.key === this.settings.sortMode);
            this.sortPicker.value = known ? this.settings.sortMode : 'luck';
        }
    }

    /**
     * The gear panel: which chests to show, and moving history in or out.
     * @returns {HTMLElement}
     */
    _configSection() {
        const section = document.createElement('div');
        Object.assign(section.style, {
            padding: '7px 8px',
            marginBottom: '6px',
            border: `1px solid ${COLORS.border}`,
            borderRadius: 'var(--radius-sm, 0.25rem)',
        });

        const hint = document.createElement('div');
        hint.textContent = 'Click 👁 to show or hide a chest. Hidden chests are still tracked.';
        hint.style.color = COLORS.textDim;
        hint.style.marginBottom = '6px';
        hint.style.fontSize = '11px';
        section.appendChild(hint);

        const buttons = document.createElement('div');
        Object.assign(buttons.style, { display: 'flex', gap: '6px', flexWrap: 'wrap' });

        buttons.appendChild(this._actionButton('Export', () => this._exportHistory()));
        buttons.appendChild(this._actionButton('Import', () => this._importHistory()));
        buttons.appendChild(this._actionButton('Import from Edible Tools', () => this._importEdibleTools()));

        // The CSV pair appears only once something has been opened — a ledger
        // with nothing in it has no rows to write, and a button that saves an
        // empty file reads as the button breaking
        if (this._summary().rows.some((row) => row.opened > 0)) {
            const chestsCsv = this._actionButton('Chests CSV', () => this._exportSummaryCsv());
            chestsCsv.title = 'One row per chest kind: opened, actual and expected value, ratio. Raw numbers.';
            buttons.appendChild(chestsCsv);

            const itemsCsv = this._actionButton('Items CSV', () => this._exportDetailCsv());
            itemsCsv.title = 'One row per item per chest: counts and values against the drop table. Raw numbers.';
            buttons.appendChild(itemsCsv);
        }

        // Always here, saying which way it is set. It used to appear only while
        // the popup was pinned, so pressing it made the button itself disappear
        // — which reads as the button breaking rather than as the setting
        // changing.
        const pin = this._actionButton(
            this.settings.popupPinned ? 'Popup stays where you put it' : 'Popup follows the chest dialog',
            () => {
                this.settings.popupPinned = !this.settings.popupPinned;
                this._saveSettings();
                // Unpinning forgets where it was put, but not how big it was —
                // dropping the size too would be an unasked-for second change
                if (!this.settings.popupPinned) clearPosition(POPUP_GEOMETRY_KEY);
                this._render();
            }
        );
        pin.title =
            'The popup normally opens beside the game’s Opened Loot dialog. ' +
            'Dragging it says "stay here" instead; this puts it back to following.';
        buttons.appendChild(pin);

        const wipe = this._actionButton('Delete all history', async () => {
            const owner = this._owner();
            const confirmed = await askChoice({
                title: 'Delete all chest history',
                message: 'Every chest opening recorded so far. This cannot be undone.',
                choices: [
                    { value: 'delete', label: 'Delete everything', tone: 'danger' },
                    { value: null, label: 'Cancel' },
                ],
            });
            if (!confirmed) return;
            // "Delete everything" answered after a switch deleted the ARRIVING
            // character's whole history, irrecoverably
            if (!this._answerStillApplies(owner)) return;

            this.tally = resetTally(this.tally);
            this._save({ replace: true });
            this._render();
        });
        wipe.style.color = COLORS.bad;
        wipe.style.marginLeft = 'auto';
        buttons.appendChild(wipe);

        section.appendChild(buttons);
        return section;
    }

    /**
     * @param {string} text - Label
     * @param {Function} onClick - Handler
     * @returns {HTMLButtonElement}
     */
    _actionButton(text, onClick) {
        const button = document.createElement('button');
        button.textContent = text;
        styleGameButton(button, 'quiet', true);
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    /** The chest summary as a CSV download, built at click time */
    _exportSummaryCsv() {
        try {
            const rows = buildTreasureSummaryRows(this._summary().rows);
            if (!rows.length) return;
            downloadCsv(csvFilename('treasure-chests'), toCsv(rows, TREASURE_SUMMARY_COLUMNS));
        } catch (error) {
            console.error('[TreasureTracker] CSV export failed:', error);
        }
    }

    /** The per-item ledger as a CSV download, built at click time */
    _exportDetailCsv() {
        try {
            const rows = buildTreasureDetailRows(this._summary().rows);
            if (!rows.length) return;
            downloadCsv(csvFilename('treasure-chest-items'), toCsv(rows, TREASURE_DETAIL_COLUMNS));
        } catch (error) {
            console.error('[TreasureTracker] CSV export failed:', error);
        }
    }

    /** Write the ledger to a file */
    _exportHistory() {
        try {
            const file = toExport(this.tally, this.settings, settingsStorage.currentCharacterName || '');
            const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);

            const link = document.createElement('a');
            link.href = url;
            link.download = `toolasha-treasure-${new Date().toISOString().slice(0, 10)}.json`;
            link.click();
            URL.revokeObjectURL(url);
        } catch (error) {
            console.error('[TreasureTracker] Export failed:', error);
            window.alert('Could not write the export file.');
        }
    }

    /** Read a ledger from a file, ours or TReasure's */
    _importHistory() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/json,.json';

        // Taken when the picker is opened, not when a file comes back: choosing
        // one is an unbounded wait too, and the import ends in a full overwrite
        const owner = this._owner();
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) return;

            try {
                const json = JSON.parse(await file.text());
                // Ours first, since a TReasure file is anything with chests and
                // ours would otherwise be read by the looser reader
                const read = fromToolashaExport(json) || fromTreasureExport(json);
                if (!read) {
                    window.alert('That file is not a Toollennium or TReasure chest export.');
                    return;
                }

                const chests = Object.keys(read.tally).length;
                const mode = await this._askImportMode(`Import ${chests} chest${chests === 1 ? '' : 's'}.`);
                if (!mode) return;
                if (!this._answerStillApplies(owner)) return;

                if (!(await this._applyImport(read.tally, mode, owner))) return;
                if (Object.keys(read.settings || {}).length) {
                    this.settings = { ...this.settings, ...read.settings };
                    this._saveSettings();
                    this._refreshToggles();
                }
                this._render();
            } catch (error) {
                console.error('[TreasureTracker] Import failed:', error);
                window.alert('Could not read that file.');
            }
        });
        input.click();
    }

    /**
     * Put an imported ledger into the one held and save it.
     *
     * An add counts onto what is held, so what is held has to be the whole count first: another tab may have
     * stored more openings, or a reset, that this one has not read. The stored ledger is folded in before the
     * add. A ledger that cannot be read refuses the import, since a sum on a stale count is folded by the larger
     * number later and would lose openings.
     *
     * The add itself runs in one step after the read, on `this.tally` as it is then, so a chest opened or a
     * second import confirmed while the read was out is counted once.
     *
     * @param {Object} incoming - The imported tally
     * @param {string} mode - `'append'` or `'replace'`
     * @param {{generation: number, charId: string|null}} owner - Taken before the import began
     * @returns {Promise<boolean>} Whether it was imported; the player has been told when it was not
     */
    async _applyImport(incoming, mode, owner) {
        if (mode === 'append') {
            const replaced = this._replaced;
            this.ledger.set(this.tally);
            const readable = await this.ledger.load();
            if (!this._answerStillApplies(owner)) return false;
            if (!readable) {
                window.alert('Your saved chest history could not be read, so nothing was imported. Try again.');
                return false;
            }
            // A delete or replacing import confirmed during the read is the newest word; the read predates it
            if (replaced === this._replaced) this.tally = mergeStoredTally(this.ledger.get(), this.tally);
        }
        this.tally = mergeTally(this.tally, incoming, mode, Date.now());
        this._save({ replace: mode !== 'append' });
        return true;
    }

    /**
     * Ask what to do with an imported ledger.
     *
     * Three answers, and three buttons. Squeezing them into OK and Cancel means a
     * sentence explaining which is which, which has to be read twice and can
     * still be read wrong — and reading it wrong overwrites a history that took
     * months to accumulate.
     *
     * @param {string} message - What is about to be imported
     * @returns {Promise<string|null>} `'append'`, `'replace'`, or null to do nothing
     */
    async _askImportMode(message) {
        return askChoice({
            title: 'Import chest history',
            message,
            choices: [
                { value: 'append', label: 'Add', hint: 'Add these counts to what you already have', tone: 'primary' },
                {
                    value: 'replace',
                    label: 'Replace',
                    hint: 'Throw away your history and use the file',
                    tone: 'danger',
                },
                { value: null, label: 'Cancel', hint: 'Leave your history alone' },
            ],
        });
    }

    /** Read Edible Tools' chest history out of its own storage */
    async _importEdibleTools() {
        const owner = this._owner();
        try {
            const raw = window.localStorage.getItem('Edible_Tools');
            if (!raw) {
                window.alert('No Edible Tools data found in this browser.');
                return;
            }

            const found = findEdibleToolsData(
                JSON.parse(raw),
                dataManager.getCurrentCharacterId?.(),
                settingsStorage.currentCharacterName
            );
            if (!found) {
                window.alert('Edible Tools is installed, but has no chest history for this character.');
                return;
            }

            // It keys everything by display name, so the translation needs an
            // index built from the game data as it stands today
            const itemDetails = dataManager.getInitClientData()?.itemDetailMap || {};
            const nameToHrid = {};
            for (const [hrid, detail] of Object.entries(itemDetails)) {
                if (detail?.name) nameToHrid[detail.name] = hrid;
            }

            const { tally, unmatched } = fromEdibleTools(found, nameToHrid);
            const chests = Object.keys(tally).length;
            if (!chests) {
                window.alert('None of the Edible Tools entries matched an item this game knows about.');
                return;
            }

            const warning = unmatched.length
                ? `\n\n${unmatched.length} name${unmatched.length === 1 ? '' : 's'} could not be matched and will be left out:\n` +
                  unmatched.slice(0, 8).join(', ')
                : '';
            const mode = await this._askImportMode(
                `Import ${chests} chest${chests === 1 ? '' : 's'} from Edible Tools.${warning}`
            );
            if (!mode) return;
            if (!this._answerStillApplies(owner)) return;

            if (!(await this._applyImport(tally, mode, owner))) return;
            this._render();
        } catch (error) {
            console.error('[TreasureTracker] Edible Tools import failed:', error);
            window.alert('Could not read the Edible Tools data.');
        }
    }

    /**
     * @param {string} text - Label
     * @param {Function} onClick - Handler
     * @returns {HTMLButtonElement}
     */
    _headerButton(text, onClick) {
        const button = document.createElement('button');
        button.textContent = text;
        styleGameButton(button, 'icon', true);
        button.style.fontSize = '14px';
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    _removePanel() {
        this._stopWaiting();
        this._detachDrag?.();
        this._detachDrag = null;
        this._detachResize?.();
        this._detachResize = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;
        if (!this.panel) return;
        unregisterFloatingPanel(this.panel);
        this.panel.remove();
        this.panel = null;
        this.contentEl = null;
        this.headerEl = null;
        this.sortPicker = null;
    }

    _render() {
        if (!this.contentEl) return;
        // The header carries settings too, and they arrive from storage after
        // it is built
        this._refreshToggles();
        if (this.isInitialized) this._checkDropTables();
        this.contentEl.replaceChildren();

        const { rows, totals } = this._summary();
        // What the folded header says, kept from this draw
        this._lastTotals = rows.length ? totals : null;
        if (!rows.length) {
            const empty = document.createElement('div');
            empty.style.color = COLORS.textDim;
            empty.style.padding = '8px 2px';
            // Reached only before the game's data has loaded — the list is
            // every chest in the game, not only the ones you have opened
            empty.textContent = 'Waiting for the game to send its chest data…';
            this.contentEl.appendChild(empty);
            const earlyScrolls = this._scrollSection();
            if (earlyScrolls) this.contentEl.appendChild(earlyScrolls);

            // And look again shortly. A panel reopened at start-up is drawn
            // before the game has sent anything, and nothing else redraws it —
            // so the message stayed up for the rest of the session and read as
            // a panel that had stopped working.
            this._waitForChestData();
            return;
        }
        this._stopWaiting();

        if (this.configMode) this.contentEl.appendChild(this._configSection());
        this.contentEl.appendChild(this._totalsRow(totals));

        const hidden = new Set(this.settings.hiddenChests || []);
        for (const row of rows) {
            // Hidden chests stay in the ledger and in the totals; they are only
            // kept off a list that would otherwise be forty rows long
            if (!this.configMode && hidden.has(row.chestHrid)) continue;
            this.contentEl.appendChild(this._chestRow(row, hidden.has(row.chestHrid)));
        }

        const scrolls = this._scrollSection();
        if (scrolls) this.contentEl.appendChild(scrolls);
    }

    /**
     * Draw again once the game has sent its chest data.
     *
     * A timer rather than an event, because the drop tables arrive with the
     * client data rather than with a message of their own, and the one event
     * that would do — `character_initialized` — has usually already fired by the
     * time a restored panel asks. It stops itself the moment there is something
     * to draw, and when the panel closes.
     *
     * It also gives up. If the data has not arrived in five minutes it is not
     * coming this session, and a poll that summarises every chest in the game
     * once a second forever is a poll that outlives its own reason. Reopening
     * the panel starts a fresh attempt. A hidden tab is skipped outright —
     * nobody is reading the message it would replace.
     */
    _waitForChestData() {
        if (this._dataWait) return;
        const startedAt = Date.now();
        this._dataWait = setInterval(() => {
            if (!this.contentEl) return this._stopWaiting();
            if (Date.now() - startedAt > DATA_WAIT_LIMIT_MS) return this._stopWaiting();
            if (document.hidden) return;
            if (this._summary().rows.length) this._render();
        }, 1000);
    }

    _stopWaiting() {
        clearInterval(this._dataWait);
        this._dataWait = null;
    }

    /**
     * @param {Object} totals - From `tallyTotals`
     * @returns {HTMLElement}
     */
    /**
     * The folded header's line: the totals row's figures, from the last draw.
     * @returns {string|null}
     * @private
     */
    _minimizedSummary() {
        const totals = this._lastTotals;
        if (!totals) return null;
        const verdict = formatReturn(totals.ratio);
        const opened = totals.opened ? `${totals.opened} opened` : 'Nothing opened yet';
        return `${opened} \u00b7 ${formatLargeNumber(Math.round(totals.actualValue))} of ${formatLargeNumber(
            Math.round(totals.expectedValue)
        )} \u2014 ${verdict.text}`;
    }

    _totalsRow(totals) {
        const wrapper = document.createElement('div');
        Object.assign(wrapper.style, {
            display: 'flex',
            justifyContent: 'space-between',
            padding: '6px 4px 8px',
            borderBottom: `1px solid ${COLORS.border}`,
            marginBottom: '6px',
            fontWeight: '600',
        });

        const left = document.createElement('span');
        left.textContent = totals.opened ? `${totals.opened} chests opened` : 'Nothing opened yet';

        const right = document.createElement('span');
        const verdict = formatReturn(totals.ratio);
        right.style.color = verdict.color;
        right.textContent = `${formatLargeNumber(Math.round(totals.actualValue))} of ${formatLargeNumber(
            Math.round(totals.expectedValue)
        )} — ${verdict.text}`;

        wrapper.appendChild(left);
        wrapper.appendChild(right);
        return wrapper;
    }

    /**
     * One chest: a header that reads like the game's own item lines, and the
     * three-column breakdown underneath when expanded.
     *
     * @param {Object} row - From `summariseTally`
     * @param {boolean} isHidden - Whether it is currently hidden from the list
     * @returns {HTMLElement}
     */
    _chestRow(row, isHidden = false) {
        const wrapper = document.createElement('div');
        wrapper.style.marginBottom = '2px';

        const untouched = !row.opened;

        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '7px',
            padding: '4px 5px',
            cursor: 'pointer',
            borderRadius: '3px',
            background: 'transparent',
        });
        header.addEventListener('mouseover', () => (header.style.background = 'rgba(255, 255, 255, 0.08)'));
        header.addEventListener('mouseout', () => (header.style.background = 'transparent'));

        const isExpanded = this.expanded.has(row.chestHrid);
        const caret = this._span(isExpanded ? '−' : '+');
        caret.style.color = COLORS.textDim;
        caret.style.width = '9px';

        const name = document.createElement('span');
        name.style.fontWeight = '600';
        name.append(itemName(row.chestHrid) + ' ');
        // What one chest is worth on average, beside its name — the figure the
        // rest of the row is measured against
        const floor = row.perChestMinimum ? MINIMUM_MARK : '';
        const ev = this._span(`(${floor}${formatLargeNumber(Math.round(row.perChestValue))})`);
        if (floor) ev.title = 'A drop with no price is left out, so a chest is worth at least this.';
        ev.style.color = COLORS.textDim;
        ev.style.fontWeight = 'normal';
        name.appendChild(ev);

        const count = this._span(row.opened ? `×${row.opened}` : '');
        count.style.color = COLORS.textDim;
        count.style.marginLeft = 'auto';
        // A narrow panel wraps the chest name rather than cutting the count to "×…"
        count.style.flexShrink = '0';

        const verdict = formatReturn(row.ratio);
        const diff = this._span(verdict.text);
        diff.style.color = verdict.color;
        diff.style.minWidth = '58px';
        diff.style.textAlign = 'right';

        const reset = document.createElement('button');
        reset.textContent = 'Reset';
        styleGameButton(reset, 'quiet', true);
        reset.title = `Forget every ${itemName(row.chestHrid)} opening`;
        reset.addEventListener('click', (event) => {
            // Without this the click also toggles the row it sits in
            event.stopPropagation();
            if (!window.confirm(`Forget all ${row.opened} ${itemName(row.chestHrid)} openings?`)) return;
            this.tally = resetTally(this.tally, row.chestHrid);
            // A fold, not a replace: memory can be behind storage after a sync pull that landed without a
            // reload, and an overwrite would drop every OTHER chest's pulled counts. The reset bucket carries
            // a fresh `since` stamp, so it still wins whole over a stale copy of itself
            this._save();
            this._render();
        });

        // A chest you have never opened has no verdict to show and nothing to
        // reset; it is here to be looked up, so it is dimmed rather than
        // decorated with empty controls
        if (untouched) {
            header.style.opacity = '0.65';
            header.append(caret, this._icon(row.chestHrid, 16), name, count);
        } else {
            header.append(caret, this._icon(row.chestHrid, 16), name, count, diff, reset);
        }

        if (this.configMode) {
            header.style.opacity = isHidden ? '0.45' : '1';
            header.appendChild(this._visibilityButton(row.chestHrid, isHidden));
        }

        header.addEventListener('click', () => {
            // In config mode the row is a thing to show or hide, not to expand
            if (this.configMode) return;
            if (this.expanded.has(row.chestHrid)) this.expanded.delete(row.chestHrid);
            else this.expanded.add(row.chestHrid);
            this.settings.expandedChests = [...this.expanded];
            this._saveSettings();
            this._render();
        });

        wrapper.appendChild(header);
        if (isExpanded && !this.configMode) wrapper.appendChild(this._itemBreakdown(row));
        return wrapper;
    }

    /**
     * The eye that shows or hides one chest.
     *
     * Hiding only affects the list. The chest is still tracked and still counted
     * in the totals — a hidden chest that stopped being recorded would make the
     * ledger quietly wrong rather than merely shorter.
     *
     * @param {string} chestHrid - The chest
     * @param {boolean} isHidden - Its current state
     * @returns {HTMLButtonElement}
     */
    _visibilityButton(chestHrid, isHidden) {
        const button = document.createElement('button');
        button.textContent = isHidden ? '🚫' : '👁';
        button.title = isHidden ? 'Show this chest in the list' : 'Hide this chest from the list';
        // Hidden reads as the plain fill, shown as the selected one
        styleGameButton(button, 'quiet', true);
        setButtonRest(button, isHidden ? BUTTON_LOOK.quiet.rest : BUTTON_LOOK.quiet.hover);
        button.style.marginLeft = '6px';
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            const hidden = new Set(this.settings.hiddenChests || []);
            if (hidden.has(chestHrid)) hidden.delete(chestHrid);
            else hidden.add(chestHrid);

            this.settings = { ...this.settings, hiddenChests: [...hidden] };
            this._saveSettings();
            this._render();
        });
        return button;
    }

    /**
     * The three views of one chest, side by side.
     *
     * Last opening, every opening, and what was owed — read across a row rather
     * than down a column, because the question is always "how does this compare
     * with that" and one column alone cannot answer it. The item order is shared
     * by all three, so a row means the same item in each.
     *
     * @param {Object} row - From `summariseTally`, carrying the chest hrid
     * @returns {HTMLElement}
     */
    _itemBreakdown(row) {
        const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[row.chestHrid];
        const { last, total, items } = chestBreakdown(
            this.tally[row.chestHrid],
            dropTable,
            this._priceOf(),
            this._changed(row.chestHrid)
        );

        const wrap = document.createElement('div');
        Object.assign(wrap.style, {
            padding: '5px 5px 8px',
            borderRadius: '0 0 var(--radius-sm, 0.25rem) var(--radius-sm, 0.25rem)',
            // Every figure is a number in a column; proportional digits make
            // columns of them jitter as the values change
            fontVariantNumeric: 'tabular-nums',
        });

        wrap.appendChild(
            this._headerBand(
                [`LAST (×${last.opened || 0})`, `TOTAL (×${total.opened})`, `EXPECTED (×1 / ×${total.opened})`],
                COLUMN_HELP
            )
        );
        wrap.appendChild(this._summaryBand(last, total));
        wrap.appendChild(this._columnLabelBand());

        for (const item of items) wrap.appendChild(this._breakdownRow(item));
        return wrap;
    }

    /**
     * @param {string[]} titles - Three column titles
     * @returns {HTMLElement}
     */
    _headerBand(titles, hovers = []) {
        const band = this._threeColumns();
        Object.assign(band.style, { fontSize: '10px', fontWeight: '600', color: COLORS.textDim, padding: '1px 0' });
        titles.forEach((title, index) => {
            const cell = document.createElement('div');
            cell.textContent = title;
            if (hovers[index]) cell.title = hovers[index];
            cell.style.textAlign = 'center';
            band.appendChild(cell);
        });
        return band;
    }

    /**
     * Names the sub-columns every item row is drawn in, on the same grids
     * `_actualCell` and `_expectedCell` use so each label sits over its figures.
     * @returns {HTMLElement}
     */
    _columnLabelBand() {
        const band = this._threeColumns();
        Object.assign(band.style, { fontSize: '9px', color: COLORS.textDim, opacity: '0.8', padding: '0 0 2px' });
        band.dataset.role = 'column-labels';

        // Each label takes its column's alignment: the counts beside the icon and the
        // per-chest count are left-aligned, everything else is right-aligned
        const grid = (template, labels, leftAligned) => {
            const cell = document.createElement('div');
            Object.assign(cell.style, { display: 'grid', gridTemplateColumns: template, gap: '4px' });
            labels.forEach((label, index) => {
                const span = this._span(label);
                span.style.textAlign = leftAligned.includes(index) ? 'left' : 'right';
                cell.appendChild(span);
            });
            return cell;
        };
        const actual = ['', 'Qty', 'Value', 'vs exp.'];
        band.append(
            grid(ACTUAL_GRID, actual, [1]),
            grid(ACTUAL_GRID, actual, [1]),
            grid(EXPECTED_GRID, ['Qty', 'Value', '', 'Qty', 'Value'], [0])
        );
        return band;
    }

    /**
     * The verdict under each column title.
     * @param {Object} last - Performance of the last opening
     * @param {Object} total - Performance of every opening
     * @returns {HTMLElement}
     */
    _summaryBand(last, total) {
        const band = this._threeColumns();
        Object.assign(band.style, {
            fontSize: '11px',
            borderBottom: `1px solid ${COLORS.border}`,
            paddingBottom: '4px',
            marginBottom: '3px',
        });

        const cells = [
            { value: last.actualValue, ratio: last.ratio },
            { value: total.actualValue, ratio: total.ratio },
            { value: total.expectedValue, ratio: null },
        ];
        for (const { value, ratio } of cells) {
            const verdict = formatReturn(ratio);
            const cell = document.createElement('div');
            cell.style.textAlign = 'center';
            cell.style.color = ratio === null ? COLORS.textDim : verdict.color;
            cell.textContent =
                ratio === null
                    ? formatLargeNumber(Math.round(value))
                    : `${formatLargeNumber(Math.round(value))} (${verdict.text})`;
            band.appendChild(cell);
        }
        return band;
    }

    /**
     * The outer three-column frame every band shares, so the titles, the summary
     * and every item line stack in the same places.
     * @returns {HTMLElement}
     */
    _threeColumns() {
        const el = document.createElement('div');
        Object.assign(el.style, {
            display: 'grid',
            gridTemplateColumns: '1fr 1fr 1.35fr',
            gap: '10px',
            alignItems: 'center',
        });
        return el;
    }

    /**
     * One item across all three columns.
     * @param {Object} item - From `chestBreakdown`
     * @returns {HTMLElement}
     */
    _breakdownRow(item) {
        const rowEl = this._threeColumns();
        Object.assign(rowEl.style, { fontSize: '11px', padding: '1px 0' });

        rowEl.appendChild(this._actualCell(item, item.lastCount, item.lastValue, item.lastRatio));
        const total = this._actualCell(item, item.totalCount, item.totalValue, item.totalRatio);
        const expected = this._expectedCell(item);
        if (item.changed) {
            total.title = expected.title = changeNote(item.changed);
            if (item.changed.expected === null) total.lastElementChild.textContent = '—';
        }
        rowEl.appendChild(total);
        rowEl.appendChild(expected);
        return rowEl;
    }

    /**
     * What dropped, what it was worth, and how that compares.
     *
     * A fixed sub-grid rather than flex, so counts, values and percentages line
     * up down the column instead of drifting with the width of the number above.
     *
     * @param {Object} item - The item, for its icon
     * @param {number} count - What dropped
     * @param {number} value - What it was worth
     * @param {number|null} ratio - Against expectation
     * @returns {HTMLElement}
     */
    _actualCell(item, count, value, ratio) {
        const cell = document.createElement('div');
        Object.assign(cell.style, {
            display: 'grid',
            gridTemplateColumns: ACTUAL_GRID,
            gap: '4px',
            alignItems: 'center',
        });

        const verdict = formatReturn(ratio);
        const countEl = this._span(formatLargeNumber(count));
        const valueEl = this._span(value > 0 ? formatLargeNumber(Math.round(value)) : '');
        valueEl.style.color = COLORS.good;
        valueEl.style.textAlign = 'right';
        const diffEl = this._span(ratio === null ? '' : verdict.text);
        diffEl.style.color = verdict.color;
        diffEl.title = verdict.title;
        diffEl.style.textAlign = 'right';

        cell.append(this._icon(item.itemHrid, 13), countEl, valueEl, diffEl);
        return cell;
    }

    /**
     * What one chest owed, and what the whole run owed.
     * @param {Object} item - From `chestBreakdown`
     * @returns {HTMLElement}
     */
    _expectedCell(item) {
        const cell = document.createElement('div');
        Object.assign(cell.style, {
            display: 'grid',
            gridTemplateColumns: EXPECTED_GRID,
            gap: '4px',
            alignItems: 'center',
            color: COLORS.textDim,
        });

        const perChest = this._span(
            item.changed ? expectedText(item.expectedPerChest) : smallCount(item.expectedPerChest)
        );
        const perChestValue = this._span(formatLargeNumber(Math.round(item.expectedPerChestValue)));
        perChestValue.style.textAlign = 'right';
        const divider = this._span('|');
        divider.style.textAlign = 'center';
        // The asterisk marks a figure that is not today's table over every opening; the hover says why
        const leftOut = item.changed?.expected === null;
        const overall = this._span(
            item.changed ? `${leftOut ? '—' : expectedText(item.expectedTotal)}*` : smallCount(item.expectedTotal)
        );
        overall.style.textAlign = 'right';
        const overallValue = this._span(leftOut ? '—' : formatLargeNumber(Math.round(item.expectedTotalValue)));
        overallValue.style.textAlign = 'right';

        cell.append(perChest, perChestValue, divider, overall, overallValue);
        return cell;
    }

    /**
     * @param {string} text - Content
     * @returns {HTMLElement}
     */
    _span(text) {
        const span = document.createElement('span');
        span.textContent = text;
        span.style.whiteSpace = 'nowrap';
        span.style.overflow = 'hidden';
        span.style.textOverflow = 'ellipsis';
        return span;
    }
}

const treasureTracker = new TreasureTracker();

// Reopen if the page was left with the panel up. At module scope rather than in
// `initialize`, because the feature's initialize is gated on a setting and the
// panel outliving a refresh is not the same question as the tracker running.
treasureTracker.restore();

// Registered at module scope so the overlay has the row whether or not this
// feature has started yet. It draws nothing until a chest has been opened.
/**
 * How many price feeds have landed.
 *
 * `_summary()` prices every item of every chest's drop table against what
 * actually dropped, and the overlay tile asked it to do that once a second for a
 * verdict that only moves when a chest is opened or a price changes.
 */
let priceFeed = 0;

marketAPI.on(() => {
    priceFeed++;
});

// Tokens and nested chests are priced through the expected-value calculator,
// which recomputes (and publishes again) when one of its own settings changes.
// A recompute that finishes between overlay ticks leaves `isInitialized` true
// as before, so the tile's key would not move without this
dataManager.on('expected_value_initialized', () => {
    priceFeed++;
    if (treasureTracker.isInitialized && treasureTracker.panel) treasureTracker._render();
});

/**
 * What the Treasure tile would summarise, without summarising it.
 *
 * How many of each kind of chest have been opened, the price feed, and the two
 * settings that decide what an unpriceable reward is worth. Opened counts are
 * enough to stand for the ledger: nothing adds items to a chest's tally without
 * adding to its opened count, and the reset, merge and import paths all move it
 * too. The drop tables themselves are static game data, and the sort mode
 * reorders rows this tile does not draw.
 *
 * @returns {string}
 */
function treasureVersion() {
    if (!treasureTracker.isInitialized) return 'blank';

    const ledger = Object.entries(treasureTracker.tally || {}).map(([chestHrid, entry]) => {
        // The loot total as well as the opened count: an import in replace mode
        // can land a different haul under the same number of openings, and the
        // verdict is a comparison of the haul against the drop table
        const loot = Object.values(entry?.loot || {}).reduce((sum, count) => sum + count, 0);
        return `${chestHrid}:${entry?.opened || 0}:${loot}`;
    });
    const settings = treasureTracker.settings || {};
    return [
        ledger.join(','),
        priceFeed,
        // Which side of the book the rewards are priced at is a setting of its
        // own, and it moves every figure on the tile without touching the ledger
        getPricingMode('profit', 'sell'),
        settings.capeValue,
        settings.scrollValue,
        settings.valueCowbells ? 1 : 0,
        // Tokens and nested chests are valued by the expected-value calculator and
        // the token valuers; the calculator coming ready moves them
        expectedValueCalculator()?.isInitialized ? 1 : 0,
        config.getSettingValue?.('expectedValue_respectPricingMode', true) ? 1 : 0,
    ].join('|');
}

registerRow({
    key: 'treasure',
    empty: 'No chests opened',
    name: 'Treasure',
    defaultSize: { width: 200, height: 30 },
    version: treasureVersion,
    render: (container) => {
        if (!treasureTracker.isInitialized) return blank(container);

        const { totals } = treasureTracker._summary();
        if (!totals.opened) return blank(container);

        const verdict = formatReturn(totals.ratio);
        row(container, [
            // The chest itself rather than the overlay's generic chest glyph:
            // this tile is about chests specifically, and the item art says so
            // at a glance where a symbol has to be learned
            { icon: 'large_treasure_chest', size: 16 },
            { text: `${formatLargeNumber(totals.opened)} chests`, color: ROW_COLORS.dim },
            { text: verdict.text, color: verdict.color, bold: true, push: true },
        ]);
        container.title = `${formatLargeNumber(Math.round(totals.difference))} against expectation over every chest opened.`;
    },
    onOpen: () => treasureTracker.toggle(),
});

export default treasureTracker;
