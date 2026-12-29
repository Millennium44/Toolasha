/**
 * Action Time Display Module
 *
 * Displays estimated completion time for queued actions.
 * Uses WebSocket data from data-manager instead of DOM scraping.
 *
 * Features:
 * - Appends stats to game's action name (queue count, time/action, actions/hr)
 * - Shows time estimates below (total time → completion time)
 * - Updates automatically on action changes
 * - Queue tooltip enhancement (time for each action + total)
 */

import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import marketAPI from '../../api/marketplace.js';
import { calculateGatheringProfit } from './gathering-profit.js';
import profitCalculator from '../market/profit-calculator.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import itemFlowRecorder from '../networth/item-flow-recorder.js';
import { GATHERING_ACTION_TYPES, lootEntryValue } from '../networth/gold-sources.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { alchemyLevelRequirement as sharedAlchemyLevelRequirement } from '../../utils/alchemy-level.js';
import { getAlchemyCoinCost, getAlchemyTypeFromActionHrid } from '../../utils/alchemy-fees.js';
import { timeReadable, formatWithSeparator, formatDateTime, formatLargeNumber } from '../../utils/formatters.js';
import { calculateEfficiencyMultiplier, getActionEfficiencyContext } from '../../utils/efficiency.js';
import { getEssenceFindBonus, getRareFindParts } from '../../utils/bonus-revenue-calculator.js';
import { processingConversions } from '../../utils/gathering-processing.js';
import { parseGatheringQuantityBonus, parseEquipmentTalismanBuff } from '../../utils/equipment-parser.js';
import { calculateExpPerHour, calculateLevelFromActions } from '../../utils/experience-calculator.js';
import { getCommunityGatheringQuantity } from '../../utils/community-buffs.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { isMobileMode } from '../../utils/mobile.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import {
    parseArtisanBonus,
    getDrinkConcentration,
    parseGatheringBonus,
    parseGourmetBonus,
} from '../../utils/tea-parser.js';
import { getItemPriceInfo, getRawMarketAskPrice } from '../../utils/market-data.js';
import { resolveActionContext, resolveLoadoutContext } from '../../utils/action-context.js';
import { upgradeOutputLevels } from '../../utils/upgrade-enhancement.js';
import { affordableActions } from '../../utils/material-calculator.js';
import { capProfitData, sellsFromProfitData, liquidityMarkerHtml } from '../../utils/liquidity-cap.js';
import { badgeHtml, calibrationBadgeFor } from '../../utils/calibration-badge.js';
import {
    calculateProductionActionTotalsFromBase,
    calculateGatheringActionTotalsFromBase,
    calculateActionsPerHour,
    calculateEffectiveActionsPerHour,
    calculatePriceAfterTax,
} from '../../utils/profit-helpers.js';
import { calculateEnhancementPredictions } from '../enhancement/enhancement-xp.js';
import { calcXpPerAction } from '../alchemy/alchemy-rankings.js';
import { BASE_SUCCESS_RATES } from '../../utils/enhancement-calculator.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { MIN_ACTION_TIME_SECONDS } from '../../utils/profit-constants.js';
import { compareActionQueueOrder, runningAction } from '../../utils/combat-actions.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { sellTaxMarkerHtml } from '../../utils/sell-tax-marker.js';
import {
    ALL_ZONES_SNAPSHOT_KEY,
    ALL_ZONES_SNAPSHOT_SAVED_EVENT,
    ALL_ZONES_SNAPSHOT_STORE,
    ZONE_SIM_RATES_KEY,
    loadAllZonesSnapshot,
    loadZoneSimRates,
    fightKitOf,
    loadoutSignature,
    gapMark,
    gapSentence,
    zoneFromSnapshot,
    zoneSimRateFor,
    zoneSimRateKey,
} from '../../utils/all-zones-snapshot.js';
import { characterKey } from '../../utils/character-key.js';
import { netInputPerAttempt } from '../../utils/transmute-self-return.js';
import { mirrorRunSteps } from '../../utils/mirror-route.js';
import { drinkEffectConcentration, SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { loadoutSnapshot, combatSimUI } from '../../utils/bundle-bridge.js';

/**
 * Format a completion Date as a clock string, respecting user's time/date format settings.
 * @param {Date} completionTime
 * @param {boolean} includeDate - Whether to include the date portion
 * @returns {string}
 */
function formatCompletionTime(completionTime, includeDate) {
    return formatDateTime(completionTime, { includeDate, includeTime: true, includeSeconds: true });
}

/**
 * The moment a duration from now ends.
 *
 * Added to the epoch, not to the local clock fields: `setSeconds(getSeconds() + n)` is
 * wall-clock arithmetic, so a duration that crosses a daylight-saving change printed a finish
 * time an hour out (fall-back) or relied on the nonexistent-hour rollover (spring-forward).
 * @param {number} seconds - Seconds from now
 * @returns {Date}
 */
function dateAfterSeconds(seconds) {
    return new Date(Date.now() + seconds * 1000);
}

/**
 * Format a reachable queue row's cumulative completion suffix.
 * @param {number} accumulatedTime - Seconds from now until this row finishes
 * @param {boolean} [estimated=false] - Whether any preceding duration is estimated
 * @param {string} [style] - absolute, relative or both
 * @returns {string} A leading-space-prefixed suffix
 */
export function buildQueueCompletionText(
    accumulatedTime,
    estimated = false,
    style = config.getSettingValue('actionQueue_completionTimeStyle', 'absolute')
) {
    if (!['absolute', 'relative', 'both'].includes(style)) style = 'absolute';
    const parts = [];
    if (style === 'relative' || style === 'both') parts.push(`in ${timeReadable(accumulatedTime)}`);
    if (style === 'absolute' || style === 'both') {
        const completionDate = dateAfterSeconds(accumulatedTime);
        const isToday = completionDate.toDateString() === new Date().toDateString();
        parts.push(formatCompletionTime(completionDate, !isToday));
    }
    if (parts.length === 0) return '';
    return ` ${estimated ? '~' : ''}${parts.join(' · ')}`;
}

/**
 * The action bar's time display mode, tolerating the checkbox it used to be.
 *
 * The key migration rewrites a stored boolean once, but an older build syncing from another
 * device, or a downgrade and back, can put one there again afterwards. Read raw, `false` is not
 * `'none'` and would show both figures to a player who had turned them off.
 * @param {*} value - Stored setting value
 * @returns {string} both, relative, absolute or none
 */
export function normalizeTimeRemainingMode(value) {
    if (value === true) return 'both';
    if (value === false) return 'none';
    return ['both', 'relative', 'absolute', 'none'].includes(value) ? value : 'both';
}

/**
 * Format the action bar's relative and absolute estimates independently.
 * @param {string} mode - both, relative, absolute or none
 * @param {string} relativeText
 * @param {string} absoluteText
 * @returns {string}
 */
export function buildActionTimeText(mode, relativeText, absoluteText) {
    if (mode === 'relative') return relativeText;
    if (mode === 'absolute') return absoluteText;
    if (mode === 'none') return '';
    return `${relativeText} → ${absoluteText}`;
}

// Marks a native QueuedActions edit-menu once Toolasha has enhanced it, so the width contract
// below and the row-wrapping rules only ever apply to that specific popup - never to unrelated
// MUI tooltips/poppers elsewhere in the game.
// The one protection item that is spent on every attempt rather than only on a failure: it
// guarantees the enhancement, so both the attempt count and its cost are exact.
const PHILOSOPHERS_MIRROR_HRID = '/items/philosophers_mirror';

/** The one catalyst that is not type-specific */
const PRIME_CATALYST_HRID = '/items/prime_catalyst';

/** Coinify's action hrid — the only alchemy action whose "Cash" line this file draws */
const COINIFY_ACTION_HRID = '/actions/alchemy/coinify';

/** What the optional Cowbells line prices a coinify row's cash against */
const BAG_OF_10_COWBELLS_HRID = '/items/bag_of_10_cowbells';

const QUEUE_EDIT_MENU_MARKER_CLASS = 'toolasha-queue-edit-menu-enhanced';
// Added beside the marker while `actionQueue_compactRows` is on: two lines per row instead of up to six
const QUEUE_EDIT_MENU_COMPACT_CLASS = 'toolasha-queue-edit-menu-compact';
const QUEUE_EDIT_MENU_STYLE_ID = 'toolasha-queue-edit-menu-width-styles';

// How often item-flow-recorder's change notifications may repaint the "so far this run" row.
// A gathering loop can complete every few seconds, each one a notification; without this a
// fast loop would thrash the row every completion for no visible benefit.
const RUN_SO_FAR_REDRAW_THROTTLE_MS = 2000;

// How much later than the run itself the recorder's first stretch may start and still count as
// full coverage. A reload, the feature being toggled on, or storage recovering from a quota all
// cost the recorder a handful of seconds before it is watching again; a gap past this is a run
// that was already under way, not a slow start.
const RUN_COVERAGE_TOLERANCE_MS = 2 * 60 * 1000;

// Both classes, so a compact rule outranks the plain width contract it overrides
const COMPACT_MENU = `${QUEUE_EDIT_MENU_MARKER_CLASS}.${QUEUE_EDIT_MENU_COMPACT_CLASS}`;

// The native popup declares no width, so it sizes to its intrinsic content and Toolasha's own
// injected timing/profit rows drive it: measured 164px with short rows and 338px once a row
// carries a completion clock and a profit figure. 414px is the preferred desktop inner width; on constrained
// viewports it shrinks continuously (min() formula) rather than switching at a fixed breakpoint,
// staying fully on-screen. dvw is preferred where supported, falling back to vw. The box the game
// draws around the menu has its own cap (336px on a 412px phone), hence the 100%: a wider menu
// put the delete buttons past the edge.
const QUEUE_EDIT_MENU_CSS = `
.${QUEUE_EDIT_MENU_MARKER_CLASS} {
    width: min(414px, calc(100vw - 64px));
    max-width: min(414px, 100%);
    min-width: min(280px, 100%);
    box-sizing: border-box;
    overflow-x: hidden;
}
@supports (width: 100dvw) {
    .${QUEUE_EDIT_MENU_MARKER_CLASS} {
        width: min(414px, calc(100dvw - 64px));
    }
}
.${QUEUE_EDIT_MENU_MARKER_CLASS} .mwi-queue-action-time,
.${QUEUE_EDIT_MENU_MARKER_CLASS} .mwi-queue-action-profit,
.${QUEUE_EDIT_MENU_MARKER_CLASS} .mwi-queue-action-xp {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    box-sizing: border-box;
}
/* A native queue row combines its drag handle, text column and delete button in one flex line.
   Toollennium's extra time/profit text can make that line wider than the popup unless the row may
   wrap and the text column may shrink. Keep the trailing delete control inside the visible menu. */
.${QUEUE_EDIT_MENU_MARKER_CLASS} [class*="QueuedActions_action__"] {
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
}
.${QUEUE_EDIT_MENU_MARKER_CLASS} [class*="QueuedActions_actionText"] {
    flex: 1 1 0%;
    min-width: 0;
    overflow-wrap: anywhere;
}
/* flex-basis:0 keeps the row's line-fit check from treating a long "Complete at" date as a
   reason to wrap the whole row; if a row still wraps, pin the delete button to the right edge. */
.${QUEUE_EDIT_MENU_MARKER_CLASS} [class*="QueuedActions_action__"] [class*="Button_warning__"] {
    margin-left: auto;
}
/* Compact rows. The text column becomes a wrapping flex line: the game's own name and count first, its
   "Use: <catalyst>" line after them, then a full-width break (::after, order 2), then every figure Toollennium
   appends (order 3). Styling only, so the game's nodes and its drag handling are untouched. */
.${COMPACT_MENU} [class*="QueuedActions_action__"] + [class*="QueuedActions_action__"] {
    border-top: 1px solid rgba(255, 255, 255, 0.11);
}
.${COMPACT_MENU} [class*="QueuedActions_actionText"] {
    display: flex;
    flex-flow: row wrap;
    align-items: baseline;
    column-gap: 10px;
    font-size: 13px;
    line-height: 1.3;
}
.${COMPACT_MENU} [class*="QueuedActions_actionText"] [class*="QueuedActions_text__"] {
    font-size: inherit;
    line-height: inherit;
}
.${COMPACT_MENU} [class*="QueuedActions_actionText"]::after {
    content: '';
    order: 2;
    flex: 0 0 100%;
    height: 0;
}
.${COMPACT_MENU} [class*="QueuedActions_actionText"] > [class*="mwi-queue-"] {
    order: 3;
    width: auto;
    margin-top: 0 !important;
}
/* Coinify's Cash (and Cowbells) follow Profit on the same line in compact rows */
.${COMPACT_MENU} .mwi-queue-action-profit br {
    display: none;
}
.${COMPACT_MENU} .mwi-queue-action-profit br + span {
    margin-left: 8px;
}
/* Kept apart from the rules above: a browser without :has() drops only these. 540px is the width at which a time,
   clock, material count, profit and XP share one line; the game caps the box around the menu at 480px. */
@supports selector(:has(*)) {
    .${COMPACT_MENU} {
        width: min(540px, calc(100vw - 64px));
        max-width: min(540px, 100%);
    }
    .MuiTooltip-tooltip:has(> .${COMPACT_MENU}) {
        max-width: min(572px, calc(100vw - 32px)) !important;
    }
    /* The row's middle line, present only when the count follows it: fills what line one has left */
    .${COMPACT_MENU} [class*="QueuedActions_text__"] + div:has(+ div:not([class*="mwi-"])):not([class*="mwi-"]) {
        order: 1;
        flex: 1 1 60px;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    /* An enhancing row's middle line is its target and protection levels, which must never be cut: it opens line two */
    .${COMPACT_MENU}
        [class*="QueuedActions_text__"]:has(use[*|href*="#enhancing"])
        + div:has(+ div:not([class*="mwi-"])):not([class*="mwi-"]) {
        order: 3;
        flex: 0 1 auto;
        white-space: normal;
        font-size: 0.9em;
    }
}
/* A phone's popup is about 348px: the figures are tightened so time, profit and XP can share line two. XP
   stays whole (the time may still wrap, or a dated clock would be cut off), and the Profit/Value word goes (the sign
   and color stay). An alchemy row leaves its catalyst to the footer, which names each with its count. Profit
   carries its rate, so it may wrap between its figures, never inside one. */
@media (pointer: coarse) and (max-width: 600px) {
    /* 16px wider than the desktop formula gives a 412px phone: line two needs it */
    .${COMPACT_MENU} {
        width: min(540px, calc(100vw - 48px));
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] {
        column-gap: 5px;
        font-size: 12px;
    }
    /* The name gives way, ellipsized (full text in its title), so the count stays beside it on line one. The game
       lays this box out as flex (number, icon, name, loadout) with a rule ours does not outrank, so the ellipsis
       belongs on the name's own span */
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > [class*="QueuedActions_text__"] {
        flex: 1000 1 0%;
        min-width: 4em;
        max-width: max-content;
        overflow: hidden;
        white-space: nowrap;
    }
    .${COMPACT_MENU} [class*="QueuedActions_text__"] > span:last-of-type {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > div:not([class*="mwi-"]):not([class*="QueuedActions_text__"]) {
        white-space: nowrap;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > [class*="mwi-queue-"] {
        font-size: 10.5px !important;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > .mwi-queue-action-xp {
        white-space: nowrap;
        overflow-wrap: normal;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > .mwi-queue-action-catalysts {
        display: none;
    }
    /* The game's "Use: <catalyst>" line, only where our count was drawn: that is what puts it in the footer */
    .${COMPACT_MENU}
        [class*="QueuedActions_actionText"]:has(> .mwi-queue-action-catalysts)
        > [class*="QueuedActions_text__"]
        + div:has(+ div:not([class*="mwi-"])):not([class*="mwi-"]) {
        display: none;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"] > .mwi-queue-action-profit {
        overflow-wrap: normal;
    }
    .${COMPACT_MENU} .mwi-queue-action-profit span {
        white-space: nowrap;
    }
    .${COMPACT_MENU} .mwi-queue-value-label {
        display: none;
    }
    /* A Coinify row carries Cash as well, the one line two that is too wide: a little tighter, so XP stays on it */
    .${COMPACT_MENU} [class*="QueuedActions_actionText"]:has(> .mwi-queue-action-profit br) {
        column-gap: 4px;
    }
    .${COMPACT_MENU} [class*="QueuedActions_actionText"]:has(> .mwi-queue-action-profit br) > [class*="mwi-queue-"] {
        font-size: 9.5px !important;
    }
    .${COMPACT_MENU} .mwi-queue-action-profit br + span {
        margin-left: 4px;
    }
}
/* The game's delete button is 18x17: a finger gets about 30px, without the button taking any more of the row */
@media (pointer: coarse) {
    .${QUEUE_EDIT_MENU_MARKER_CLASS} [class*="QueuedActions_action__"] [class*="Button_warning__"] {
        position: relative;
        /* The game's button clips its overflow, which would cut the hit area below off */
        overflow: visible !important;
    }
    .${QUEUE_EDIT_MENU_MARKER_CLASS} [class*="QueuedActions_action__"] [class*="Button_warning__"]::after {
        content: '';
        position: absolute;
        inset: -6px;
    }
    /* The footer's ⓘ is 20x13: about 40px for a finger, mostly upward, since the popup ends just below it. The
       margins take back what the padding adds, so its line stays as tall and as wide */
    #mwi-queue-total-time [data-mwi-queue-note-toggle] {
        padding: 20px 16px 8px !important;
        margin: -20px -10px -8px;
    }
}
`;

/**
 * The "Profit: " or "Value: " lead of a queue row's figure, in a span a phone's compact rows hide.
 * @param {string} label - Profit or Value
 * @returns {string} HTML
 */
function queueValueLabelHtml(label) {
    return `<span class="mwi-queue-value-label">${label}: </span>`;
}

/**
 * The "(rate/hr)" that follows a queue total, signed like the total it was divided from.
 * @param {number} total - The figure shown
 * @param {number|null} seconds - The time that figure was earned over
 * @returns {string} Text with its leading space, or '' without a finite positive duration
 */
function queueRateText(total, seconds) {
    if (!Number.isFinite(total) || !Number.isFinite(seconds) || seconds <= 0) return '';
    const perHour = (total * 3600) / seconds;
    return ` (${total < 0 ? '-' : ''}${formatLargeNumber(Math.abs(Math.round(perHour)))}/hr)`;
}

/**
 * Draw the queue footer: time, value and XP on one line, catalysts on a smaller one under it. With nothing
 * but a time, the line keeps its "Total time:" lead. An open catalyst note stays open across a redraw.
 * @param {HTMLElement} totalDiv - The footer element; its title, if any, is carried onto each figure
 * @param {Object} parts - What to show
 * @param {string} parts.timeText - The "Total time: …" line
 * @param {{name: string, html: string, why?: string}|null} [parts.value] - Total profit or estimated value, and
 *   why it is unknown when it is
 * @param {{name: string, html: string}|null} [parts.xp] - Total XP
 * @param {{html: string, notes: string[]}|null} [parts.catalysts] - The catalyst line
 * @param {boolean} [parts.noteOpen] - Whether the note was open on the footer this one replaces
 */
function renderQueueFooter(totalDiv, { timeText, value = null, xp = null, catalysts = null, noteOpen = false }) {
    const current = totalDiv.querySelector('[data-mwi-queue-note]');
    const open = current ? !current.hidden : noteOpen;

    let html = timeText;
    if (value || xp) {
        const figures = [{ name: 'Total time', html: timeText.replace(/^Total time: /, '') }, value, xp];
        html = figures
            .filter(Boolean)
            .map(
                (figure) =>
                    `<span data-mwi-queue-figure="${figure.name}" style="display: inline-block;">${figure.html}</span>`
            )
            .join(' · ');
    }

    if (catalysts) {
        const notes = catalysts.notes;
        const toggle = notes.length
            ? ` <button type="button" data-mwi-queue-note-toggle aria-expanded="${open}" aria-label="About these figures" ` +
              'style="background: none; border: none; color: inherit; font: inherit; cursor: help; padding: 0 6px;">ⓘ</button>'
            : '';
        const note = notes.length ? `<div data-mwi-queue-note${open ? '' : ' hidden'}>${notes.join('<br>')}</div>` : '';
        html += `<div style="font-weight: normal; font-size: 0.85em;">${catalysts.html}${toggle}${note}</div>`;
    }

    totalDiv.innerHTML = html;

    for (const figure of totalDiv.querySelectorAll('[data-mwi-queue-figure]')) {
        const name = figure.dataset.mwiQueueFigure;
        const lead = value?.why && name === value.name ? `${name} unknown: ${value.why}` : name;
        figure.title = totalDiv.title ? `${lead.replace(/\.$/, '')}. ${totalDiv.title}` : lead;
    }
    const button = totalDiv.querySelector('[data-mwi-queue-note-toggle]');
    if (button) {
        button.title = catalysts.notes.join(' ');
        button.addEventListener('click', (event) => {
            // The footer sits inside the game's queue popup: the press is ours alone
            event.preventDefault();
            event.stopPropagation();
            const note = totalDiv.querySelector('[data-mwi-queue-note]');
            note.hidden = !note.hidden;
            button.setAttribute('aria-expanded', String(!note.hidden));
        });
    }
}

/**
 * ActionTimeDisplay class manages the time display panel and queue tooltips
 */

/**
 * Inline sizing this module has put on the header's action name and its ancestors, so it can be
 * handed back exactly: element -> property -> { prior, ours }. `prior` is what the element held
 * before the first write (value and priority, '' when absent), `ours` is what this module last
 * left there. Restoring only touches a property whose current value is still `ours`, so a value
 * the game wrote in between is never overwritten, and an element the game has since replaced
 * simply has nothing recorded.
 * @type {Map<Element, Map<string, {prior: {value: string, priority: string}, ours: {value: string, priority: string}}>>}
 */
const widthEdits = new Map();

/** Drop records of elements the game has removed from the page. */
function pruneWidthEdits() {
    for (const el of widthEdits.keys()) {
        if (!el.isConnected) widthEdits.delete(el);
    }
}

/**
 * Set one inline property, remembering what was there before the first time.
 * @param {HTMLElement} el - Element to size
 * @param {string} prop - CSS property name
 * @param {string} value - New value
 * @param {string} priority - 'important' or ''
 */
function setSizing(el, prop, value, priority = 'important') {
    let props = widthEdits.get(el);
    if (!props) {
        props = new Map();
        widthEdits.set(el, props);
    }
    if (!props.has(prop)) {
        props.set(prop, {
            prior: { value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) },
            ours: { value: '', priority: '' },
        });
    }
    el.style.setProperty(prop, value, priority);
    props.get(prop).ours = { value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) };
}

/**
 * Hand properties back to what they held before this module touched them. A property is left
 * alone when it was never edited here or when something else has rewritten it since.
 * @param {HTMLElement} el - Element to restore
 * @param {string[]} [only] - Restrict to these properties; all recorded ones when omitted
 */
function restoreSizing(el, only) {
    const props = widthEdits.get(el);
    if (!props) return;
    for (const [prop, { prior, ours }] of [...props]) {
        if (only && !only.includes(prop)) continue;
        props.delete(prop);
        const nowValue = el.style.getPropertyValue(prop);
        const nowPriority = el.style.getPropertyPriority(prop);
        if (nowValue !== ours.value || nowPriority !== ours.priority) continue;
        if (prior.value) el.style.setProperty(prop, prior.value, prior.priority);
        else el.style.removeProperty(prop);
    }
    if (props.size === 0) widthEdits.delete(el);
}

/** Hand every element this module sized back to how the game left it. */
function restoreAllSizing() {
    for (const el of [...widthEdits.keys()]) restoreSizing(el);
}

/**
 * Whether an element in the action-name row was put there by a script rather
 * than by the game — Toolasha's own annotations all carry an `mwi-` class or
 * id, and anything else following that convention is equally not part of the
 * action's name.
 * @param {Element} node - A child of the action name element
 * @returns {boolean}
 */
function isScriptAnnotation(node) {
    const className = typeof node.className === 'string' ? node.className : '';
    return className.includes('mwi-') || String(node.id || '').startsWith('mwi-');
}

/** Below this many seconds the boundary is not worth a tooltip about it. */
const PARTIAL_PROGRESS_NOTE_THRESHOLD_SECONDS = 0.05;

/**
 * A small "ⓘ" the ETA line carries whenever it has subtracted time already spent on the
 * action currently in progress, so the boundary `getElapsedSecondsInCurrentUnit` tracks is
 * named rather than left as an unexplained few seconds of drift between what the queue count
 * implies and what the clock actually shows.
 *
 * Pure and returns markup rather than a DOM node because it slots straight into the
 * template-literal `innerHTML` builds the ETA line already uses, and disappears with them
 * whenever that line is cleared or replaced.
 *
 * @param {number} elapsedInCurrentUnit - Seconds already spent on the in-progress unit,
 *   from `dataManager.getElapsedSecondsInCurrentUnit`
 * @returns {string} HTML, or '' when there is nothing worth explaining
 */
export function partialProgressNote(elapsedInCurrentUnit) {
    if (!(elapsedInCurrentUnit > PARTIAL_PROGRESS_NOTE_THRESHOLD_SECONDS)) return '';
    const seconds = elapsedInCurrentUnit.toFixed(1);
    return (
        ` <span title="Counts only what's left: ${seconds}s already spent on the action in progress is not ` +
        `charged again" style="cursor:help; opacity:0.6;">ⓘ</span>`
    );
}

/**
 * The inventory count trailing an action name, e.g. "Coinify: Item (4,312)" → 4312.
 *
 * Digits only, no decimal — an inventory count is always a whole number — and
 * grouped by the game's current locale, not always a comma: a hardcoded
 * `[\d,]+` reads "(4.312)" as "(4)" in a period-grouping locale, long before
 * the value is even parsed.
 *
 * @param {string} actionNameText - The action name, with any appended stats already stripped
 * @returns {number|null} The count, or null when the text carries none
 */
export function parseInventoryCountFromActionName(actionNameText) {
    const match = String(actionNameText || '').match(new RegExp(`\\((${gameDigitsSource({ decimal: false })})\\)$`));
    if (!match) return null;
    const count = Math.trunc(parseGameNumber(match[1]));
    return Number.isFinite(count) ? count : null;
}

/** Older than this and a simulated combat rate is still used, but flagged (as the planner does) */
const COMBAT_SIM_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a read of the all-zones snapshot is reused before the queue reads it again */
const COMBAT_SNAPSHOT_REFRESH_MS = 30 * 1000;

/** What a counted combat row reads when there is no rate to time it with */
const COMBAT_UNKNOWN_TEXT = '[? · no sim rate]';

/**
 * What a combat row's value line reads when the row has a rate but the mode's figure is not in
 * the reading it came from — a run stored before the gross was kept, or one taken with no market
 * prices. Shaped after {@link COMBAT_UNKNOWN_TEXT} so the two read as the same kind of answer.
 */
const COMBAT_VALUE_UNKNOWN_TEXT = '[? · no sim value]';

/**
 * What a row's experience line reads when the row exists but no XP figure could be worked out —
 * a fight whose stored simulation predates the field, or a skilling action the game grants no
 * `experienceGain` for (alchemy and enhancing both). Shaped after {@link COMBAT_VALUE_UNKNOWN_TEXT}
 * so all three read as the same kind of answer.
 */
const QUEUE_XP_UNKNOWN_TEXT = '[? · no xp figure]';

/**
 * Which figure the panel's value mode asks a combat row for, and what it is called.
 *
 * `profit` is the net the simulation made; `estimated_value` is the gross its drops fetch after
 * the sale tax, before the consumables are paid for — the same distinction the market rows draw
 * between `totalProfit` and `totalRevenue`.
 */
const COMBAT_VALUE_FIELDS = {
    profit: { perHour: 'profitPerHour', total: 'profitTotal', label: 'Profit' },
    estimated_value: { perHour: 'revenuePerHour', total: 'revenueTotal', label: 'Value' },
};

/** How long a row's "sim 24h" button simulates its zone for */
const ZONE_SIM_HOURS = 24;

/** The class of the rate/error line beside an eligible combat row, cleared with the rest on redraw */
const ZONE_SIM_CLASS = 'mwi-queue-zone-sim';

/** The class of the panel's own header line, which carries the "sim 24h" button */
const QUEUE_SIM_HEADER_CLASS = 'mwi-queue-sim-header';

/**
 * A cheap signature of a set of single-zone rates, so a re-read can tell whether anything changed.
 * @param {Object|null|undefined} rates - `{[key]: entry}`
 * @returns {string} The signature
 */
function zoneSimRatesStamp(rates) {
    if (!rates) return '';
    return Object.keys(rates)
        .sort()
        .map((key) => `${key}@${rates[key]?.savedAt ?? ''}`)
        .join(';');
}

/**
 * What the header's button reads while a sweep is running.
 *
 * The per-row button said `simulating… N%`; a sweep covers several rows, so it says which run it
 * is on as well — `simulating… 2/4 40%` — in the same vocabulary.
 *
 * @param {{done: number, total: number, percent: number}} sweep - The running sweep
 * @returns {string} The button's label
 */
function queueSimButtonLabel(sweep) {
    const at = Math.min(sweep.done + 1, sweep.total);
    return `simulating… ${at}/${sweep.total} ${sweep.percent}%`;
}

/**
 * How long ago, said the way a sentence says it.
 *
 * The same wording as `ageLabel` in `features/planner/combat-rates.js`, repeated rather than
 * imported: that module imports the simulator UI, which is its own bundle.
 *
 * @param {number} ageMs - Milliseconds since the run
 * @returns {string} e.g. "3d ago"
 */
function simAgeLabel(ageMs) {
    const hour = 60 * 60 * 1000;
    if (!Number.isFinite(ageMs) || ageMs < 0) return 'at an unknown time';
    if (ageMs < 60_000) return 'just now';
    if (ageMs < hour) return `${Math.floor(ageMs / 60_000)}m ago`;
    if (ageMs < 24 * hour) return `${Math.floor(ageMs / hour)}h ago`;
    return `${Math.floor(ageMs / (24 * hour))}d ago`;
}

/**
 * Whose gear a stored all-zones run was measured in, against the loadout a queued fight uses.
 *
 * Only a run started from a named loadout can match, and only by name — which is a label, not a
 * guarantee, since the simulator's editor can be changed after a loadout is applied. Every other
 * source is gear this row cannot be compared with, and says so.
 *
 * @param {{source: string, name: string|null}|null} runLoadout - From `snapshotLoadout`
 * @param {{known: boolean, name: string|null}} rowLoadout - The row's loadout; `known` false
 *   when the row names a loadout that could not be looked up, `name` null for no loadout
 * @returns {{flag: string|null, sentence: string}} A flag for the row, and the tooltip's wording
 */
function compareCombatGear(runLoadout, rowLoadout) {
    const rowLabel = rowLoadout.name ? `your ${rowLoadout.name} loadout` : 'no loadout';
    const caveat = 're-run the all-zones sim in the gear this fight uses before trusting it.';

    if (runLoadout?.source !== 'loadout' || !runLoadout.name) {
        const how =
            runLoadout?.source === 'editor'
                ? 'gear set up by hand in the simulator'
                : runLoadout?.source === 'worn'
                  ? 'the gear worn at the time'
                  : 'gear the run did not record';
        return {
            flag: 'unknown gear',
            sentence: `Simulated in ${how}, which may not be what this fight uses — ${caveat}`,
        };
    }

    const runLabel = `your ${runLoadout.name} loadout`;
    if (!rowLoadout.known) {
        return {
            flag: 'unknown gear',
            sentence: `Simulated in ${runLabel}; which loadout this action uses could not be read — ${caveat}`,
        };
    }
    if (rowLoadout.name !== runLoadout.name) {
        return {
            flag: 'other gear',
            sentence: `Simulated in ${runLabel}, but this action uses ${rowLabel} — ${caveat}`,
        };
    }
    return {
        flag: null,
        sentence:
            `Simulated in ${runLabel}, which this action also uses ` +
            '(matched by name — edits made in the simulator after applying it are not seen).',
    };
}

/**
 * A counted combat row's time, out of the last all-zones simulation.
 *
 * The game counts a fight in waves ("Fight 580 times" is 580 waves), and the simulator's
 * `encounters` counter moves once per cleared wave, so remaining ÷ encounters per hour is the
 * time left. That figure is a simulation: it is always marked `~` and labelled `sim`, and its
 * tooltip says how old the run is and what gear it ran in. A row with nothing to divide by is
 * `unknown`, never a time.
 *
 * A dungeon is always unknown: its count is runs, and a snapshot's `encountersPerHour` counts
 * the waves inside them.
 *
 * Pure, so the arithmetic and the wording can be tested without a queue.
 *
 * @param {Object} input
 * @param {Object} input.actionObj - The queued action
 * @param {Object} input.actionDetails - Its action details
 * @param {Object|null} input.snapshot - From `loadAllZonesSnapshot`
 * @param {{known: boolean, name: string|null, signature?: string|null}} input.rowLoadout - The
 *   loadout the row fights in
 * @param {Object|null} [input.zoneRate] - From `zoneSimRateFor`, for this row's zone, tier and
 *   loadout id: a single-zone run from the row's "sim 24h" button, preferred when present
 * @param {number} [input.now=Date.now()] - The clock
 * @returns {{kind: 'estimate'|'unknown'|'infinite', seconds: number|null, flags: Array<string>,
 *   rateFlags: Array<string>|null, text: string, title: string, source?: string,
 *   profitPerHour: number|null, profitTotal: number|null, revenuePerHour: number|null,
 *   revenueTotal: number|null, xpPerHour: number|null, xpTotal: number|null}|null} Null for a row that is not
 *   combat. `rateFlags` is the reading's own flags, or null when the row has no reading at all —
 *   an empty array is what "this row already has a fresh rate" means. `profitPerHour` is the
 *   simulated net per hour and `profitTotal` what this row's run is expected to make;
 *   `revenuePerHour` and `revenueTotal` are the same two figures gross of consumables, for the
 *   panel's "Estimated Value" mode. Each is null when the reading could not say — a run stored
 *   before the gross was kept has no revenue — and never a zero standing in for "unknown".
 */
export function estimateCombatQueueRow({
    actionObj,
    actionDetails,
    snapshot,
    rowLoadout,
    zoneRate = null,
    now = Date.now(),
}) {
    const isCombat =
        actionDetails?.type === '/action_types/combat' || Boolean(actionObj?.actionHrid?.includes('/combat/'));
    if (!isCombat) return null;

    const picked = pickCombatRowReading({ actionObj, actionDetails, snapshot, rowLoadout, zoneRate, now });

    if (!actionObj.hasMaxCount) {
        // No count, so no total — but the rate the row would be fought at is still worth saying,
        // and it comes from the same reading a counted row would have been timed by.
        return {
            kind: 'infinite',
            seconds: null,
            flags: [],
            text: '[∞]',
            title: '',
            rateFlags: picked.reading ? picked.reading.flags : null,
            gaps: picked.reading?.gaps,
            profitPerHour: picked.reading?.profitPerHour ?? null,
            profitTotal: null,
            revenuePerHour: picked.reading?.revenuePerHour ?? null,
            revenueTotal: null,
            xpPerHour: picked.reading?.xpPerHour ?? null,
            xpTotal: null,
        };
    }

    if (!picked.reading) {
        return {
            kind: 'unknown',
            seconds: null,
            flags: [],
            text: COMBAT_UNKNOWN_TEXT,
            title: `No time estimate: ${picked.why}`,
            rateFlags: null,
            profitPerHour: null,
            profitTotal: null,
            revenuePerHour: null,
            revenueTotal: null,
            xpPerHour: null,
            xpTotal: null,
        };
    }

    const { reading, useZoneRate } = picked;
    const remaining = Math.max(0, (Number(actionObj.maxCount) || 0) - (Number(actionObj.currentCount) || 0));
    const seconds = (remaining / reading.rate) * 3600;

    const title = [
        `Estimated, not measured: ${formatWithSeparator(remaining)} waves left at ` +
            `${formatWithSeparator(Math.round(reading.rate))} waves/h, ${reading.source}.`,
        ...reading.sentences,
    ].join(' ');

    // The total and the rate come from the same reading as the time, so a row's two figures can
    // never disagree about which simulation they were taken from. A reading that carried no profit
    // (a run written before the field, or one taken with no market data) has no total — never a
    // total of zero, which would read as "this fight earns nothing".
    const profitPerHour = Number.isFinite(reading.profitPerHour) ? reading.profitPerHour : null;
    const profitTotal = profitPerHour === null ? null : (profitPerHour * seconds) / 3600;
    const revenuePerHour = Number.isFinite(reading.revenuePerHour) ? reading.revenuePerHour : null;
    const revenueTotal = revenuePerHour === null ? null : (revenuePerHour * seconds) / 3600;
    // The same rule for experience: a run stored before `xpPerHour` was kept has no XP at all,
    // never an XP of zero, which would read as "this fight teaches nothing".
    const xpPerHour = Number.isFinite(reading.xpPerHour) ? reading.xpPerHour : null;
    const xpTotal = xpPerHour === null ? null : (xpPerHour * seconds) / 3600;

    return {
        kind: 'estimate',
        seconds,
        flags: reading.flags,
        text: `[~${timeReadable(seconds)} · ${['sim', ...reading.flags].join(', ')}]`,
        title,
        rateFlags: reading.flags,
        source: useZoneRate ? 'zone' : 'allZones',
        gaps: reading.gaps,
        profitPerHour,
        profitTotal,
        revenuePerHour,
        revenueTotal,
        xpPerHour,
        xpTotal,
    };
}

/**
 * Which stored reading a combat row is answered from, or why it cannot be.
 *
 * Split out of {@link estimateCombatQueueRow} so a `Fight ∞` row — which has no count to time,
 * but does have a rate worth quoting — resolves its reading by exactly the rule a counted row
 * does, rather than by a second copy of it.
 *
 * @param {Object} input - As {@link estimateCombatQueueRow} takes them
 * @returns {{reading: Object|null, useZoneRate: boolean, why: string|null}} The reading and which
 *   store it came from, or the sentence saying why there is none
 */
function pickCombatRowReading({ actionObj, actionDetails, snapshot, rowLoadout, zoneRate, now }) {
    const none = (why) => ({ reading: null, useZoneRate: false, why });

    if (actionDetails?.combatZoneInfo?.isDungeon) {
        return none("a dungeon's count is runs, and the all-zones sim rates dungeons in waves.");
    }

    const tier = Number(actionObj.difficultyTier) || 0;
    const where = `${actionDetails?.name || actionObj.actionHrid}${tier > 0 ? ` T${tier}` : ''}`;
    const safeRowLoadout = rowLoadout || { known: false, name: null };
    const zone = snapshot ? zoneFromSnapshot(snapshot, actionObj.actionHrid, tier) : null;
    const allZonesUsable = Boolean(zone && zone.encountersPerHour !== null);
    const allZonesGear = allZonesUsable ? compareCombatGear(zone.loadout, safeRowLoadout) : null;

    // Which reading times the row. A single-zone rate was simulated in this row's own loadout (it
    // is looked up by the loadout id the row carries), so it wins — unless the all-zones run was
    // in the same gear *and* is newer, in which case the fresher reading of the same gear stands.
    const useZoneRate =
        Boolean(zoneRate) &&
        !(allZonesUsable && allZonesGear.flag === null && (zone.savedAt ?? 0) > (zoneRate.savedAt ?? 0));

    if (!useZoneRate && !allZonesUsable) {
        const button = ', or use the panel’s “sim 24h” button.';
        if (!snapshot) {
            return none(`run an all-zones sim in the Combat Simulator to time counted fights${button}`);
        }
        if (!zone) {
            return none(`your all-zones run has no result for ${where}${button}`);
        }
        return none(
            `your all-zones run for ${where} has no wave rate (it predates one, or cleared no waves) — re-run it${button}`
        );
    }

    const reading = useZoneRate
        ? describeZoneSimRate(zoneRate, safeRowLoadout, where, now)
        : describeAllZonesRate(zone, allZonesGear, where, now);
    return { reading, useZoneRate, why: null };
}

/**
 * Age wording and the stale flag for a stored reading.
 * @param {number|null} savedAt - When the run finished
 * @param {number} now - The clock
 * @returns {{age: string, stale: boolean}}
 */
function simReadingAge(savedAt, now) {
    const ageMs = Number.isFinite(savedAt) ? Math.max(0, now - savedAt) : null;
    return {
        age: ageMs === null ? 'at an unknown time' : simAgeLabel(ageMs),
        stale: ageMs === null || ageMs > COMBAT_SIM_STALE_AFTER_MS,
    };
}

/**
 * What an all-zones row says about itself.
 * @param {Object} zone - From `zoneFromSnapshot`, with a rate
 * @param {{flag: string|null, sentence: string}} gear - From `compareCombatGear`
 * @param {string} where - The zone and tier, as a reader says them
 * @param {number} now - The clock
 * @returns {{rate: number, profitPerHour: number|null, revenuePerHour: number|null,
 *   xpPerHour: number|null, source: string, flags: Array<string>, sentences: Array<string>}}
 */
function describeAllZonesRate(zone, gear, where, now) {
    const { age, stale } = simReadingAge(zone.savedAt, now);
    const flags = [];
    if (stale) flags.push('stale');
    if (gear.flag) flags.push(gear.flag);
    return {
        rate: zone.encountersPerHour,
        gaps: zone.gaps,
        profitPerHour: Number.isFinite(zone.profitPerHour) ? zone.profitPerHour : null,
        revenuePerHour: Number.isFinite(zone.revenuePerHour) ? zone.revenuePerHour : null,
        // Summed across skills, as the simulator totals it — never a per-skill breakdown
        xpPerHour: Number.isFinite(zone.xpPerHour) ? zone.xpPerHour : null,
        source: `the rate simulated for ${where} in your all-zones run ${age}`,
        flags,
        sentences: [stale ? 'That run is over a week old.' : null, gear.sentence].filter(Boolean),
    };
}

/**
 * What a single-zone rate (from a row's "sim 24h" button) says about itself.
 *
 * It was simulated in the loadout with this row's id, so there is no name to compare; what can
 * still be wrong is that the loadout was edited after the run, which the signature catches.
 *
 * @param {Object} zoneRate - From `zoneSimRateFor`
 * @param {{known: boolean, name: string|null, signature?: string|null}} rowLoadout - The row's loadout now
 * @param {string} where - The zone and tier, as a reader says them
 * @param {number} now - The clock
 * @returns {{rate: number, profitPerHour: number|null, revenuePerHour: number|null,
 *   xpPerHour: number|null, source: string, flags: Array<string>, sentences: Array<string>}}
 */
export function describeZoneSimRate(zoneRate, rowLoadout, where, now = Date.now()) {
    const { age, stale } = simReadingAge(zoneRate.savedAt, now);
    const hours = Number.isFinite(zoneRate.hours) ? `${formatWithSeparator(Math.round(zoneRate.hours))}h` : 'a';
    const flags = [];
    if (stale) flags.push('stale');

    let gearSentence;
    if (zoneRate.loadoutId === '0') {
        gearSentence =
            'Simulated in the gear worn when the run started, since this action uses no loadout — ' +
            'if you have changed gear since, run it again.';
    } else {
        const label = `your ${zoneRate.loadoutName || rowLoadout?.name || 'saved'} loadout`;
        const changed =
            zoneRate.signature !== null &&
            rowLoadout?.signature !== null &&
            rowLoadout?.signature !== undefined &&
            zoneRate.signature !== rowLoadout.signature;
        if (changed) {
            flags.push('gear changed');
            // Edited, or the gear kept in its blank slots differs
            gearSentence = `Simulated in ${label}, which has changed since — run it again before trusting it.`;
        } else {
            gearSentence = `Simulated in ${label}, the loadout this action uses (matched by loadout id).`;
        }
    }

    return {
        rate: zoneRate.encountersPerHour,
        gaps: zoneRate.gaps,
        profitPerHour: Number.isFinite(zoneRate.profitPerHour) ? zoneRate.profitPerHour : null,
        revenuePerHour: Number.isFinite(zoneRate.revenuePerHour) ? zoneRate.revenuePerHour : null,
        // Summed across skills, as the simulator totals it — never a per-skill breakdown
        xpPerHour: Number.isFinite(zoneRate.xpPerHour) ? zoneRate.xpPerHour : null,
        source: `from a ${hours} solo simulation of ${where} ${age}`,
        flags,
        sentences: [stale ? 'That run is over a week old.' : null, gearSentence].filter(Boolean),
    };
}

class ActionTimeDisplay {
    constructor() {
        this._sellTaxExcludedRows = new WeakSet(); // Queue rows whose value was computed without the sell tax
        this.displayElement = null;
        this.profitElement = null;
        this.runElement = null;
        this.isInitialized = false;
        this.updateTimer = null;
        this.unregisterQueueObserver = null;
        this.actionNameObserver = null;
        this.queueMenuObserver = null; // Observer for queue menu mutations
        this.unregisterActionNameObserver = null;
        this.characterInitHandler = null; // Handler for character switch
        this.buffsUpdatedHandler = null; // Repaints the bar when worn gear or drinks change mid-run
        this.consumablesUpdatedHandler = null; // Repaints the bar when the drink slots change mid-run
        this.actionCompletedHandler = null; // Repaints the bar as an endless action completes
        this.activeProfitCalculationId = null; // Track active profit calculation to prevent race conditions
        this.activeBarProfitId = null;
        this.waitForPanelTimeout = null;
        this.retryUpdateTimeout = null;
        this.cleanupRegistry = createCleanupRegistry();
        // Teardown for the action bar display alone, so it can be removed while the queue
        // annotations (on `cleanupRegistry`) keep running
        this.barCleanupRegistry = createCleanupRegistry();
        /** The hover text compact width put on the game's action name, so only that is taken off */
        this._actionNameTitle = null;
        /** Whether the display elements' teardown is already in `barCleanupRegistry` */
        this.displayCleanupRegistered = false;
        this.barActive = false;
        // The action/actionDetails pair updateRunSoFar last drew for, so an
        // item-flow-recorder change notification can redraw the same row
        // without waiting for the header to move (see initializeItemFlowRedraw)
        this._lastRunAction = null;
        this._lastRunActionDetails = null;
        this._runSoFarRedrawTimer = null;
        this._runSoFarRedrawPending = false;
        this._unsubscribeItemFlowChange = null;
        // The last all-zones snapshot and single-zone rates read for combat row times:
        // {key, snapshot, rates, fetchedAt}
        this._combatSnapshotCache = null;
        this._combatSnapshotLoading = null;
        // The edit menu last drawn, so a snapshot arriving after it can redraw it
        this._lastQueueMenu = null;
        // Single-zone runs started from a row's button, by zoneSimRateKey: {percent, ownerKey}
        this._zoneSimRuns = new Map();
        // The last failed outcome of a run, by zoneSimRateKey: {message, ownerKey}
        this._zoneSimErrors = new Map();
        // The header button's sweep while it runs: {ownerKey, total, done, percent}
        this._zoneSimSweep = null;
    }

    /**
     * The single-zone rates for the character now logged in, as last read.
     *
     * Read alongside the snapshot, into the same cache and under the same rule: nothing is
     * answered for a character until a read for that character has landed.
     *
     * @returns {Object|null} `{[key]: entry}`, or null when none has been read for this character
     */
    getZoneSimRates() {
        // Starts or refreshes the shared read, exactly as a snapshot lookup does
        this.getCombatSnapshot();
        const cache = this._combatSnapshotCache;
        try {
            return cache?.key === characterKey(ALL_ZONES_SNAPSHOT_KEY) ? cache.rates || null : null;
        } catch {
            return null;
        }
    }

    /**
     * The single-zone rate stored for a queued fight's zone, tier and loadout id.
     * @param {Object} actionObj - The queued action
     * @returns {Object|null} From `zoneSimRateFor`
     */
    rowZoneSimRate(actionObj) {
        return zoneSimRateFor(
            this.getZoneSimRates(),
            actionObj?.actionHrid,
            Number(actionObj?.difficultyTier) || 0,
            actionObj?.characterLoadoutID || 0
        );
    }

    /**
     * The all-zones snapshot for the character now logged in, as last read.
     *
     * The queue is drawn synchronously and the snapshot lives in IndexedDB, so this answers
     * from a cache and starts a read when the cache is missing, belongs to another character, or
     * is older than {@link COMBAT_SNAPSHOT_REFRESH_MS}. Until a read lands for this character the
     * answer is null, which draws combat rows as unknown — never another character's rate.
     *
     * @returns {Object|null} The snapshot, or null when none has been read for this character
     */
    getCombatSnapshot() {
        let key = null;
        try {
            key = characterKey(ALL_ZONES_SNAPSHOT_KEY);
        } catch (error) {
            console.error('[ActionTimeDisplay] Resolving the all-zones snapshot key failed:', error);
            return null;
        }
        const cache = this._combatSnapshotCache;
        const current = cache?.key === key;
        if (!current || Date.now() - cache.fetchedAt > COMBAT_SNAPSHOT_REFRESH_MS) {
            this.refreshCombatSnapshot({ redraw: true });
        }
        return current ? cache.snapshot : null;
    }

    /**
     * Read the all-zones snapshot into the cache.
     *
     * With `redraw`, an open edit menu is drawn again when the read changes what combat rows can
     * say — the first read for a character, or a newer run — so a row drawn as unknown while the
     * read was in flight does not stay that way.
     *
     * @param {Object} [options]
     * @param {boolean} [options.redraw=false] - Redraw the open edit menu if the answer changed
     * @returns {Promise<void>}
     */
    async refreshCombatSnapshot({ redraw = false } = {}) {
        if (this._combatSnapshotLoading) return this._combatSnapshotLoading;
        const run = async () => {
            try {
                const key = characterKey(ALL_ZONES_SNAPSHOT_KEY);
                const [snapshot, rates] = await Promise.all([loadAllZonesSnapshot(), loadZoneSimRates()]);
                // A character switch inside the read: this answer is for someone else
                if (characterKey(ALL_ZONES_SNAPSHOT_KEY) !== key) return;
                const previous = this._combatSnapshotCache;
                const changed =
                    previous?.key !== key ||
                    (previous.snapshot?.savedAt ?? null) !== (snapshot?.savedAt ?? null) ||
                    zoneSimRatesStamp(previous.rates) !== zoneSimRatesStamp(rates);
                this._combatSnapshotCache = { key, snapshot, rates, fetchedAt: Date.now() };
                if (redraw && changed) this.redrawQueueMenu();
            } catch (error) {
                console.error('[ActionTimeDisplay] Reading the all-zones snapshot failed:', error);
            }
        };
        this._combatSnapshotLoading = run();
        try {
            await this._combatSnapshotLoading;
        } finally {
            this._combatSnapshotLoading = null;
        }
    }

    /**
     * A sync pull landed: if it wrote this character's snapshot or single-zone rates, re-read them.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     */
    async _onSyncPullApplied(written) {
        const landed = written?.[ALL_ZONES_SNAPSHOT_STORE] || [];
        if (
            !landed.includes(characterKey(ALL_ZONES_SNAPSHOT_KEY)) &&
            !landed.includes(characterKey(ZONE_SIM_RATES_KEY))
        ) {
            return;
        }
        await this._rereadCombatSnapshot();
    }

    /**
     * Read the snapshot again now and redraw an open edit menu if it changed: a sync pull landed, or this page's
     * own combat sim stored a new all-zones run (nothing else tells an open menu, whose rows would otherwise
     * wait out the refresh interval and then only redraw on the next menu mutation).
     * @returns {Promise<void>}
     */
    async _rereadCombatSnapshot() {
        // Expire rather than clear: rows keep drawing from the old cache until the read lands
        if (this._combatSnapshotCache) this._combatSnapshotCache = { ...this._combatSnapshotCache, fetchedAt: 0 };
        // A read already in flight may have started before the write; let it settle, then read again
        if (this._combatSnapshotLoading) await this._combatSnapshotLoading;
        await this.refreshCombatSnapshot({ redraw: true });
    }

    /**
     * Re-read the snapshot when this page's own combat sim stores a new all-zones run (a finished sweep or a
     * re-price): a sync pull is not the only way it changes under an open edit menu. Removed with the registry.
     */
    _listenForSnapshotSaves() {
        if (this._snapshotSavedHandler) return;
        this._snapshotSavedHandler = () => this._rereadCombatSnapshot();
        dataManager.on(ALL_ZONES_SNAPSHOT_SAVED_EVENT, this._snapshotSavedHandler);
        this.cleanupRegistry.registerCleanup(() => {
            if (this._snapshotSavedHandler) {
                dataManager.off(ALL_ZONES_SNAPSHOT_SAVED_EVENT, this._snapshotSavedHandler);
                this._snapshotSavedHandler = null;
            }
        });
    }

    /**
     * Draw the edit menu again, the way its own mutation watcher does.
     */
    redrawQueueMenu() {
        const queueMenu = this._lastQueueMenu;
        if (!queueMenu?.isConnected) return;
        // Our own injection mutates the menu; the watcher is detached first and reattached by
        // injectQueueTimes, exactly as the watcher's callback does
        if (this.queueMenuObserver) {
            this.queueMenuObserver();
            this.queueMenuObserver = null;
        }
        this.injectQueueTimes(queueMenu);
    }

    /**
     * Bring an already-open QueuedActions edit menu in line with the `actionQueue` setting after
     * it changes at runtime while `actionBar_enabled` keeps this module running. `initializeQueueObserver`'s
     * `domObserver.onClass` callback only fires for menus that mount after the change, and
     * `injectQueueTimes` itself no-ops when `actionQueue` is off, so neither one revisits a menu
     * that was already open: the width-pin marker and the injected queue rows would otherwise be
     * stuck at whatever they were when the setting changed. Toggles the marker and either injects
     * or strips the queue annotations to match. A closed menu needs nothing.
     */
    revisitOpenQueueMenu() {
        const queueMenu = this.openQueueMenu();
        if (!queueMenu) return;

        const queueEnabled = Boolean(config.getSetting('actionQueue'));
        this.syncQueueMenuClasses(queueMenu);

        if (this.queueMenuObserver) {
            this.queueMenuObserver();
            this.queueMenuObserver = null;
        }

        if (queueEnabled) {
            this.injectQueueTimes(queueMenu);
            this.setupQueueMenuObserver(queueMenu);
            return;
        }

        this._stripQueueAnnotations(queueMenu);
    }

    /**
     * The QueuedActions edit menu on the page now. `_lastQueueMenu` is only set once rows were drawn.
     * @returns {Element|null}
     */
    openQueueMenu() {
        return this._lastQueueMenu?.isConnected
            ? this._lastQueueMenu
            : document.querySelector('[class*="QueuedActions_queuedActionsEditMenu"]');
    }

    /**
     * Put the width marker and the compact-rows class on an edit menu, or take them off, to match the settings.
     * @param {Element|null|undefined} queueMenu - The QueuedActions edit menu element
     */
    syncQueueMenuClasses(queueMenu) {
        if (!queueMenu) return;
        const queueEnabled = Boolean(config.getSetting('actionQueue'));
        const compact = queueEnabled && Boolean(config.getSettingValue('actionQueue_compactRows', true));
        queueMenu.classList.toggle(QUEUE_EDIT_MENU_MARKER_CLASS, queueEnabled);
        queueMenu.classList.toggle(QUEUE_EDIT_MENU_COMPACT_CLASS, compact);
        this.syncQueueNameTitles(queueMenu, compact);
    }

    /**
     * A phone's compact rows may ellipsize a long name, so each name carries its full text as its title.
     * Only titles written here are rewritten or removed.
     * @param {Element} queueMenu - The QueuedActions edit menu element
     * @param {boolean} compact - Whether the rows are compact
     */
    syncQueueNameTitles(queueMenu, compact) {
        for (const name of queueMenu.querySelectorAll('[class*="QueuedActions_text__"]')) {
            if (name.title && !name.dataset.mwiNameTitle) continue;
            if (compact) {
                name.title = name.textContent.trim();
                name.dataset.mwiNameTitle = 'true';
            } else if (name.dataset.mwiNameTitle) {
                name.removeAttribute('title');
                delete name.dataset.mwiNameTitle;
            }
        }
    }

    /**
     * Strip everything `injectQueueTimes` added to an open QueuedActions edit menu: the per-row
     * time/profit/xp divs, the zone-sim rows and header, and the total-time element. The
     * width-pin marker is handled by the caller (toggled in `revisitOpenQueueMenu`, removed
     * outright in `disable`) since the two teardowns want it left in different states.
     * @param {Element} queueMenu - The QueuedActions edit menu element
     */
    _stripQueueAnnotations(queueMenu) {
        queueMenu.querySelectorAll('.mwi-queue-action-time').forEach((el) => el.remove());
        queueMenu.querySelectorAll('.mwi-queue-action-profit').forEach((el) => el.remove());
        queueMenu.querySelectorAll('.mwi-queue-action-xp').forEach((el) => el.remove());
        queueMenu.querySelectorAll('.mwi-queue-action-catalysts').forEach((el) => el.remove());
        queueMenu.querySelectorAll(`.${ZONE_SIM_CLASS}`).forEach((el) => el.remove());
        queueMenu.querySelectorAll(`.${QUEUE_SIM_HEADER_CLASS}`).forEach((el) => el.remove());
        const existingTotal = document.querySelector('#mwi-queue-total-time');
        if (existingTotal) {
            existingTotal.remove();
        }
    }

    /**
     * The loadout a queued action fights in, by the id the action carries.
     *
     * The loadout store is keyed by the server's loadout id; the character data's own loadout
     * map is the fallback for a store that has not loaded. A zero or missing id is "no loadout".
     *
     * @param {Object} actionObj - The queued action
     * @returns {{known: boolean, name: string|null, signature: string|null}} The name, whether the
     *   lookup succeeded, and what the stored loadout wears now (null when the store has none)
     */
    resolveRowLoadout(actionObj) {
        const id = actionObj?.characterLoadoutID;
        if (!id) return { known: true, name: null, signature: null };
        try {
            const store = loadoutSnapshot() || bundledLoadoutSnapshot;
            const stored = store?.snapshots?.[String(id)] || null;
            const name = stored?.name || dataManager.characterData?.characterLoadoutMap?.[String(id)]?.name || null;
            if (!name) return { known: false, name: null, signature: null };
            const fight = fightKitOf(
                stored,
                typeof store?.resolveEquipment === 'function' ? store.resolveEquipment(stored) : stored?.equipment,
                {
                    worn: dataManager.getEquipment?.(),
                    slotted: dataManager.getSlottedTalismans?.(),
                    owned: dataManager.getCharacterTalismans?.(),
                    itemDetailMap: dataManager.getInitClientData?.()?.itemDetailMap,
                }
            );
            return { known: true, name, signature: loadoutSignature(stored, fight.equipment, fight.talismans) };
        } catch (error) {
            console.error('[ActionTimeDisplay] Resolving a queued action loadout failed:', error);
            return { known: false, name: null, signature: null };
        }
    }

    /**
     * A counted combat row's estimate, or null for any other row.
     *
     * `Fight ∞` rows return null too: they keep going through the existing path, which is what
     * draws them `[∞]`.
     *
     * @param {Object} actionObj - The queued action
     * @param {Object} actionDetails - Its action details
     * @returns {Object|null} From {@link estimateCombatQueueRow}
     */
    combatRowEstimate(actionObj, actionDetails) {
        if (!actionObj?.hasMaxCount) return null;
        return this.combatRowReading(actionObj, actionDetails);
    }

    /**
     * Any combat row's reading, `Fight ∞` included.
     *
     * The counted case is {@link combatRowEstimate}; an endless one is read for its rate alone —
     * the panel still draws it `[∞]` through the general path, and only the profit figure and
     * the header button's freshness test need what the simulation said about it.
     *
     * @param {Object} actionObj - The queued action
     * @param {Object} actionDetails - Its action details
     * @returns {Object|null} From {@link estimateCombatQueueRow}
     */
    combatRowReading(actionObj, actionDetails) {
        if (actionDetails?.type !== '/action_types/combat' && !actionObj?.actionHrid?.includes('/combat/')) {
            return null;
        }
        try {
            return estimateCombatQueueRow({
                actionObj,
                actionDetails,
                snapshot: this.getCombatSnapshot(),
                rowLoadout: this.resolveRowLoadout(actionObj),
                zoneRate: this.rowZoneSimRate(actionObj),
            });
        } catch (error) {
            console.error('[ActionTimeDisplay] Estimating a combat row failed:', error);
            return {
                kind: 'unknown',
                seconds: null,
                flags: [],
                rateFlags: null,
                profitPerHour: null,
                profitTotal: null,
                revenuePerHour: null,
                revenueTotal: null,
                xpPerHour: null,
                xpTotal: null,
                text: COMBAT_UNKNOWN_TEXT,
                title: 'No time estimate: it could not be worked out.',
            };
        }
    }

    /**
     * Whether a queued fight is one the panel's "sim 24h" button can give a rate.
     *
     * Any non-dungeon combat row, counted or `Fight ∞`: a counted row uses the rate for its time,
     * an endless one shows the rate itself. Dungeons are left out for the reason their time is
     * unknown — the game counts runs, the simulator waves. Nothing is offered with the Combat
     * Simulator switched off.
     *
     * @param {Object} actionObj - The queued action
     * @param {Object} actionDetails - Its action details
     * @returns {boolean}
     */
    zoneSimEligible(actionObj, actionDetails) {
        if (!actionObj?.actionHrid) return false;
        if (actionDetails?.type !== '/action_types/combat' && !actionObj.actionHrid.includes('/combat/')) {
            return false;
        }
        if (actionDetails?.combatZoneInfo?.isDungeon) return false;
        return Boolean(config.getSetting('combatSim'));
    }

    /**
     * Draw the line beside an eligible combat row: the last failure if there was one, and — on a
     * `Fight ∞` row — the rate itself. The button that starts a run lives on the panel's header,
     * not here; one press there covers every row that needs one.
     *
     * @param {HTMLElement} actionDiv - The row
     * @param {Object} actionObj - The queued action
     * @param {Object} actionDetails - Its action details
     */
    appendZoneSimLine(actionDiv, actionObj, actionDetails) {
        try {
            if (!this.zoneSimEligible(actionObj, actionDetails)) return;
            const ownerKey = characterKey(ALL_ZONES_SNAPSHOT_KEY);
            const tier = Number(actionObj.difficultyTier) || 0;
            const key = zoneSimRateKey(actionObj.actionHrid, tier, actionObj.characterLoadoutID || 0);
            const failure = this._zoneSimErrors.get(key);

            // Sits inline after the row's time, so nothing here adds a line to the queue
            const line = document.createElement('span');
            line.className = ZONE_SIM_CLASS;
            line.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.9em;
                margin-left: 6px;
                display: inline-flex;
                gap: 6px;
                align-items: center;
                flex-wrap: wrap;
                vertical-align: middle;
            `;

            if (!actionObj.hasMaxCount) {
                const rate = this.rowZoneSimRate(actionObj);
                if (rate) {
                    const reading = describeZoneSimRate(
                        rate,
                        this.resolveRowLoadout(actionObj),
                        `${actionDetails?.name || actionObj.actionHrid}${tier > 0 ? ` T${tier}` : ''}`
                    );
                    const note = document.createElement('span');
                    note.className = 'mwi-queue-zone-sim-rate';
                    note.textContent = `~${formatWithSeparator(Math.round(rate.encountersPerHour))} waves/h · ${[
                        'sim',
                        ...reading.flags,
                    ].join(', ')}`;
                    note.title = [`Estimated, not measured: ${reading.source}.`, ...reading.sentences].join(' ');
                    line.appendChild(note);
                }
            }

            if (failure?.ownerKey === ownerKey) {
                const error = document.createElement('span');
                error.className = 'mwi-queue-zone-sim-error';
                error.style.color = config.COLOR_WARNING || '#ffa500';
                error.textContent = failure.message;
                line.appendChild(error);
            }

            if (!line.childNodes.length) return;

            const times = actionDiv.querySelectorAll('.mwi-queue-action-time');
            const container = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
            (times[times.length - 1] || container || actionDiv).appendChild(line);
        } catch (error) {
            console.error('[ActionTimeDisplay] Drawing a zone sim line failed:', error);
        }
    }

    /**
     * Run a row's single-zone simulation.
     *
     * One run per zone, tier and loadout at a time: a click while one is running does nothing.
     * The run itself lives in the simulator bundle and is reached through the bundle bridge; it
     * never opens the simulator panel. A failure, an unresolvable loadout included, is kept and
     * drawn on the row.
     *
     * @param {Object} actionObj - The queued action
     * @returns {Promise<Object|null>} The run's outcome, or null when no run was started
     */
    async startZoneSim(actionObj) {
        const tier = Number(actionObj?.difficultyTier) || 0;
        const loadoutId = actionObj?.characterLoadoutID || 0;
        const key = zoneSimRateKey(actionObj?.actionHrid, tier, loadoutId);
        if (this._zoneSimRuns.has(key)) return null;

        let ownerKey;
        try {
            ownerKey = characterKey(ALL_ZONES_SNAPSHOT_KEY);
        } catch (error) {
            console.error('[ActionTimeDisplay] Resolving the character for a zone sim failed:', error);
            return null;
        }

        const sim = combatSimUI();
        if (typeof sim?.simulateZoneRate !== 'function') {
            const outcome = { ok: false, error: 'The Combat Simulator is not loaded, so nothing was simulated.' };
            this._zoneSimErrors.set(key, { message: outcome.error, ownerKey });
            this.redrawQueueMenu();
            return outcome;
        }

        this._zoneSimRuns.set(key, { percent: 0, ownerKey });
        this._zoneSimErrors.delete(key);
        this.redrawQueueMenu();

        let outcome;
        try {
            outcome = await sim.simulateZoneRate(
                { zoneHrid: actionObj.actionHrid, difficultyTier: tier, loadoutId, hours: ZONE_SIM_HOURS },
                { onProgress: (percent) => this.updateZoneSimProgress(key, percent) }
            );
        } catch (error) {
            console.error('[ActionTimeDisplay] Zone sim failed:', error);
            outcome = { ok: false, error: `Simulation failed: ${error?.message || 'unknown error'}` };
        } finally {
            this._zoneSimRuns.delete(key);
        }

        if (!outcome?.ok) {
            this._zoneSimErrors.set(key, { message: outcome?.error || 'Simulation failed.', ownerKey });
        } else {
            // Straight into the cache for the character it was run for, so the row does not wait
            // for the next read of storage to show it
            const cache = this._combatSnapshotCache;
            if (cache?.key === ownerKey) {
                cache.rates = { ...(cache.rates || {}), [key]: outcome.entry };
            }
        }
        this.redrawQueueMenu();
        return outcome;
    }

    /**
     * Show the running sweep's progress on the header button, without redrawing the whole menu.
     * @param {string} key - The run's zoneSimRateKey
     * @param {number} percent - 0–100
     */
    updateZoneSimProgress(key, percent) {
        const run = this._zoneSimRuns.get(key);
        const rounded = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
        if (!run || run.percent === rounded) return;
        run.percent = rounded;

        const queueMenu = this._lastQueueMenu;
        if (!queueMenu?.isConnected) return;
        // A text change is a childList mutation to the menu's own watcher; detach it around the
        // write, and reattach only if it was attached (an async profit pass may own it)
        const wasWatching = Boolean(this.queueMenuObserver);
        if (wasWatching) {
            this.queueMenuObserver();
            this.queueMenuObserver = null;
        }
        const sweep = this._zoneSimSweep;
        if (sweep && sweep.key === key) {
            sweep.percent = rounded;
            for (const button of queueMenu.querySelectorAll('.mwi-queue-sim-all-button')) {
                button.textContent = queueSimButtonLabel(sweep);
            }
        }
        if (wasWatching) this.setupQueueMenuObserver(queueMenu);
    }

    /**
     * Whether a combat row may show a value figure at all.
     *
     * Behind the panel's own value toggle, and nothing else. Both value modes can be answered: a
     * stored rate now carries the simulation's gross as well as its net, so `estimated_value` has
     * a figure of its own instead of borrowing the net one. A rate stored before the gross was
     * kept still cannot answer that mode, and {@link combatRowValueFigures} says so on the row
     * rather than falling back.
     *
     * @returns {boolean}
     */
    combatValueApplies() {
        return Boolean(config.getSettingValue('actionQueue_showValue', true));
    }

    /**
     * Which of a reading's figures the panel's value mode asks for.
     * @returns {{perHour: string, total: string, label: string}} From {@link COMBAT_VALUE_FIELDS}
     */
    combatValueFields() {
        const mode = config.getSettingValue('actionQueue_valueMode', 'profit');
        return COMBAT_VALUE_FIELDS[mode] || COMBAT_VALUE_FIELDS.profit;
    }

    /**
     * Why the mode's figure is missing from a reading that otherwise has a rate.
     * @returns {string} The row's hover text
     */
    combatValueMissingTitle() {
        return config.getSettingValue('actionQueue_valueMode', 'profit') === 'estimated_value'
            ? 'No estimated value: this fight’s stored simulation kept only a net figure. Re-run the ' +
                  'sim to value this row in Estimated Value mode.'
            : 'No profit figure: this fight’s stored simulation was taken with no market prices. ' +
                  'Re-run the sim to value this row.';
    }

    /**
     * What a combat row's value line reads, or null when there is nothing to say at all.
     *
     * A counted row gets the total for its own run and the rate it rests on; an endless one has
     * no total, so it gets the rate alone. Both figures always share a sign — the total is the
     * rate times a duration — so only the leading one carries it.
     *
     * Three outcomes, not two. A row with no reading at all says nothing, exactly as its time
     * cell shows no figure. A row that has a reading the current mode cannot answer — a rate
     * stored before the gross was kept, read in Estimated Value mode — says `[? · no sim value]`
     * and why, mirroring the `[? · no sim rate]` its time cell shows when the rate is the thing
     * missing. It never falls back to the other mode's figure, and never prints a zero.
     *
     * @param {Object|null} combat - From {@link estimateCombatQueueRow}
     * @returns {{label: string, text: string, negative: boolean, unknown?: boolean,
     *   title?: string}|null}
     */
    combatRowValueFigures(combat) {
        if (!this.combatValueApplies()) return null;
        // `rateFlags` is null exactly when the row has no reading behind it
        if (!combat || combat.rateFlags === null || combat.rateFlags === undefined) return null;
        const fields = this.combatValueFields();
        const perHour = Number.isFinite(combat[fields.perHour]) ? combat[fields.perHour] : null;
        if (perHour === null) {
            return {
                label: fields.label,
                text: COMBAT_VALUE_UNKNOWN_TEXT,
                negative: false,
                unknown: true,
                title: this.combatValueMissingTitle(),
            };
        }
        const total = Number.isFinite(combat[fields.total]) ? combat[fields.total] : null;
        const money = (value) => formatLargeNumber(Math.abs(Math.round(value)));
        const negative = (total === null ? perHour : total) < 0;
        const sign = negative ? '-' : '+';
        const revenue = fields.perHour === 'revenuePerHour';
        const figure =
            total === null
                ? `${sign}${money(perHour)}/hr`
                : `${sign}${money(total)} (${negative ? '-' : ''}${money(perHour)}/hr)`;
        const text = `${gapMark(combat.gaps, { revenue })}${figure}`;
        return { label: fields.label, text, negative, note: gapSentence(combat.gaps, { revenue }) };
    }

    /**
     * Draw a combat row's expected profit, under its time.
     *
     * Its own line rather than a suffix on the time: the panel is 414px at its widest and the
     * time already carries a completion clock, so a figure appended to it would wrap mid-number.
     *
     * @param {HTMLElement} actionDiv - The row
     * @param {Object|null} combat - From {@link estimateCombatQueueRow}
     */
    appendCombatRowProfit(actionDiv, combat) {
        try {
            const figures = this.combatRowValueFigures(combat);
            if (!figures) return;
            const color = figures.negative
                ? config.getSettingValue('color_loss', '#f87171')
                : config.getSettingValue('color_profit', '#4ade80');
            const profitDiv = document.createElement('div');
            profitDiv.className = 'mwi-queue-action-profit';
            profitDiv.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.85em;
                margin-top: 2px;
            `;
            // An unknown figure keeps its word: "[? · no sim value]" alone says nothing about what is missing
            profitDiv.innerHTML = figures.unknown
                ? `${figures.label}: ${figures.text}`
                : `${queueValueLabelHtml(figures.label)}<span style="color: ${color};">${figures.text}</span>`;
            const title =
                figures.title ||
                (figures.label === 'Value'
                    ? 'Estimated, not measured: the simulated rate for this fight, over the time this row is ' +
                      'expected to take. What its drops sell for after tax, before the consumables it drinks.'
                    : 'Estimated, not measured: the simulated rate for this fight, over the time this row is ' +
                      'expected to take. Net of the consumables the simulation drank.');
            profitDiv.title = figures.note ? `${title} ${figures.note}` : title;
            const container = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
            (container || actionDiv).appendChild(profitDiv);
        } catch (error) {
            console.error('[ActionTimeDisplay] Drawing a combat row profit failed:', error);
        }
    }

    /**
     * Fold one combat row's expected profit into the panel's running value total.
     *
     * A row with no total of its own does not contribute a zero — it marks the total incomplete,
     * the same way a fight with no time marks the time total `+ [?]`.
     *
     * Which figure is folded in follows the panel's value mode, so the total and the rows under
     * it are always quoting the same question's answer.
     *
     * @param {{total: number, hasAny: boolean, incomplete: boolean}} tally - Mutated in place
     * @param {Object|null} combat - From {@link estimateCombatQueueRow}
     */
    addCombatValue(tally, combat) {
        if (!combat || !this.combatValueApplies()) return;
        const fields = this.combatValueFields();
        const total = Number.isFinite(combat[fields.total]) ? combat[fields.total] : null;
        if (total === null) {
            tally.incomplete = true;
            return;
        }
        tally.total += total;
        tally.hasAny = true;
        if (Number.isFinite(combat.seconds) && combat.seconds > 0) {
            tally.seconds = (tally.seconds || 0) + combat.seconds;
        } else {
            tally.untimed = true;
        }
        // What any row's figure left out or estimated, the total did too
        for (const key of ['unpricedDrops', 'unpricedCosts', 'estimatedCosts']) {
            if (combat.gaps?.[key]?.length) tally[key] = [...(tally[key] || []), ...combat.gaps[key]];
        }
    }

    /**
     * Mark the panel's value total short by a row that can never be valued.
     *
     * A row the queue runs forever and cannot cost — a gathering action set to Repeat ∞, which
     * has no materials to bound it — contributes nothing to the total, and a total that prints
     * without saying so reads as the whole queue's worth. `+ [?]` is the same admission the time
     * total makes through `hasUnknown`, and the same one a counted fight with no simulated rate
     * already makes here.
     *
     * A Repeat-∞ crafting or alchemy row is not this case: its materials bound it, so it has a
     * count, a figure, and nothing to admit.
     *
     * Enhancing rows are left out because no enhancing row is ever valued, bounded or not —
     * marking only the endless ones would say the panel had lost a figure it never had.
     *
     * @param {{total: number, hasAny: boolean, incomplete: boolean}} tally - Mutated in place
     * @param {Object} actionDetails - The row's action details
     */
    markValueUnbounded(tally, actionDetails) {
        if (!tally || !this.combatValueApplies()) return;
        if (actionDetails?.type === '/action_types/enhancing') return;
        tally.incomplete = true;
    }

    /**
     * Whether the queue's experience figures are switched on.
     *
     * Its own setting, not the value toggle's: a player who wants XP on the rows may not want
     * profit there, and the reverse.
     *
     * @returns {boolean}
     */
    queueXpApplies() {
        return Boolean(config.getSettingValue('actionQueue_showXp', false));
    }

    /**
     * What a row's experience line reads, or null when the row shows no line at all.
     *
     * Shaped exactly like {@link combatRowValueFigures}, and for the same reason: a row with a
     * total says both the total and the rate it rests on, an endless one says the rate alone,
     * and a row whose figure could not be worked out says `[? · no xp figure]` rather than
     * printing a zero.
     *
     * @param {{perHour: number|null, total: number|null}|null} xp - From {@link combatRowXp} or
     *   {@link skillingRowXp}
     * @returns {{text: string, unknown: boolean}|null}
     */
    queueXpFigures(xp) {
        if (!this.queueXpApplies() || !xp) return null;
        const perHour = Number.isFinite(xp.perHour) ? xp.perHour : null;
        if (perHour === null) return { text: QUEUE_XP_UNKNOWN_TEXT, unknown: true, reason: xp.reason || null };
        const total = Number.isFinite(xp.total) ? xp.total : null;
        const amount = (value) => formatLargeNumber(Math.round(value));
        return {
            text: total === null ? `${amount(perHour)}/hr` : `${amount(total)} (${amount(perHour)}/hr)`,
            unknown: false,
        };
    }

    /**
     * A combat row's experience, out of the same stored reading that timed it.
     *
     * `xpPerHour` is the simulator's total across every skill the fight trains, not a per-skill
     * breakdown, so the row says one number. It is subject to exactly the freshness and gear
     * rules the row's profit figure is, because it comes from the same reading. A reading that
     * carried no XP — a run stored before the field — has no figure, and the panel's total goes
     * short rather than quietly low.
     *
     * @param {Object|null} combat - From {@link estimateCombatQueueRow}
     * @returns {{perHour: number|null, total: number|null}|null} Null when the row has no
     *   reading behind it at all
     */
    combatRowXp(combat) {
        if (!combat || combat.rateFlags === null || combat.rateFlags === undefined) return null;
        return {
            perHour: Number.isFinite(combat.xpPerHour) ? combat.xpPerHour : null,
            total: Number.isFinite(combat.xpTotal) ? combat.xpTotal : null,
        };
    }

    /**
     * A skilling row's experience, worked out from game data rather than simulated.
     *
     * {@link calculateExpPerHour} is the repo's one answer to "what does this action teach": base
     * `experienceGain`, every wisdom source (equipment, house rooms, community buff, drinks,
     * achievements, Moo Pass, personal and guild buffs) plus skill-specific Charm Experience, over
     * an action time and efficiency that already carry their own buffs. Alchemy carries no
     * `experienceGain`: its XP comes from the queued item, see {@link alchemyRowXp}. An action with
     * no figure either way (enhancing) says so instead of reading as zero.
     *
     * The row's count is completions, the same figure the profit pass spends, so the total is the
     * per-action XP times it.
     *
     * @param {string} actionHrid - The queued action
     * @param {number} count - Completions this row will perform, 0 when it is endless
     * @param {Object} [actionObj] - The queued action itself; alchemy needs its primaryItemHash
     * @returns {{perHour: number|null, total: number|null}} Never null: a skilling row always
     *   shows a line, even when that line is the admission that it has no figure
     */
    skillingRowXp(actionHrid, count, actionObj = null) {
        try {
            if (dataManager.getActionDetails(actionHrid)?.type === '/action_types/alchemy') {
                return this.alchemyRowXp(actionObj, count);
            }
            // The row's own gear, charm and teas, as its time is worked out with (none for a row with no loadout id)
            const details = dataManager.getActionDetails(actionHrid);
            const expData = calculateExpPerHour(actionHrid, this.queuedActionContext(details, actionObj), {
                taskSpeed: true,
            });
            if (!expData || !Number.isFinite(expData.modifiedXP)) return { perHour: null, total: null };
            const perHour = Number.isFinite(expData.expPerHour) ? expData.expPerHour : null;
            const actionsCount = Number.isFinite(count) ? count : 0;
            return { perHour, total: actionsCount > 0 ? expData.modifiedXP * actionsCount : null };
        } catch (error) {
            console.error('[ActionTimeDisplay] Working out a queued row’s experience failed:', error);
            return { perHour: null, total: null };
        }
    }

    /**
     * The success rate, attempts per hour and (coinify) coins per attempt of a queued alchemy
     * row, for its XP and Cash lines: the row's profit result when it has one, else the
     * calculator's price-independent metrics for the same item, catalyst and context. An
     * unpriced input leaves the profit unknown, never the item's success rate or payout. Never
     * read for a profit figure: the fallback carries none.
     * @param {Object|null} actionObj - The queued alchemy action
     * @returns {{successRate: number, actionsPerHour: number, incomePerAttempt?: number}|null}
     */
    alchemyRowMetrics(actionObj) {
        if (!actionObj?.primaryItemHash) return null;
        const profitData = this.calculateAlchemyProfitForAction(actionObj);
        if (profitData) return profitData;
        const alchemyType = getAlchemyTypeFromActionHrid(actionObj.actionHrid);
        if (!['coinify', 'decompose', 'transmute'].includes(alchemyType)) return null;
        const { itemHrid } = this.parseItemHash(actionObj.primaryItemHash);
        if (!itemHrid) return null;
        const catalystChoice = this.queuedCatalystChoice(actionObj);
        const context = this.queuedActionContext(dataManager.getActionDetails(actionObj.actionHrid), actionObj);
        if (alchemyType === 'transmute') {
            return (
                alchemyProfitCalculator.calculateTransmuteMetrics?.(itemHrid, true, null, catalystChoice, context) ??
                null
            );
        }
        return (
            alchemyProfitCalculator.calculateAlchemyMetrics?.(
                alchemyType,
                itemHrid,
                true,
                null,
                catalystChoice,
                context
            ) ?? null
        );
    }

    /**
     * A queued alchemy row's experience, from the item it alchemizes.
     *
     * The alchemy panel's own figure: base XP from the item's level and the alchemy type, times
     * wisdom and Charm Experience, with a failed attempt teaching a tenth. The success rate and
     * the efficiency-inclusive attempts per hour are the ones the row's profit line uses.
     *
     * @param {Object|null} actionObj - The queued alchemy action
     * @param {number} count - Attempts this row will perform, 0 when it is endless
     * @returns {{perHour: number|null, total: number|null, reason?: string}} `reason` names why
     *   a row has no figure, for its tooltip
     */
    alchemyRowXp(actionObj, count) {
        const none = { perHour: null, total: null };
        if (!actionObj?.primaryItemHash) return none;
        const { itemHrid } = this.parseItemHash(actionObj.primaryItemHash);
        const alchemyType = getAlchemyTypeFromActionHrid(actionObj.actionHrid);
        const metrics = this.alchemyRowMetrics(actionObj);
        if (!itemHrid || !alchemyType || !metrics) return none;
        if (!Number.isFinite(metrics.successRate) || !Number.isFinite(metrics.actionsPerHour)) return none;

        const itemLevel = dataManager.getItemDetails(itemHrid)?.itemLevel || 0;
        const xpPerAction = calcXpPerAction(alchemyType, itemLevel, metrics.successRate);
        if (!(xpPerAction > 0)) return none;
        const attempts = Number.isFinite(count) ? count : 0;
        return {
            perHour: xpPerAction * metrics.actionsPerHour,
            total: attempts > 0 ? xpPerAction * attempts : null,
        };
    }

    /**
     * Draw a row's expected experience, under its profit line.
     *
     * Its own line for the reason the profit line is one: the panel is 414px at its widest, and a
     * figure appended to either of the others would wrap mid-number.
     *
     * @param {HTMLElement} actionDiv - The row
     * @param {{perHour: number|null, total: number|null}|null} xp - From {@link combatRowXp} or
     *   {@link skillingRowXp}
     */
    appendQueueRowXp(actionDiv, xp) {
        try {
            const figures = this.queueXpFigures(xp);
            if (!figures) return;
            const color = config.getSettingValue('color_info', '#60a5fa');
            const xpDiv = document.createElement('div');
            xpDiv.className = 'mwi-queue-action-xp';
            xpDiv.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                font-size: 0.85em;
                margin-top: 2px;
            `;
            xpDiv.innerHTML = figures.unknown
                ? `XP: ${figures.text}`
                : `XP: <span style="color: ${color};">${figures.text}</span>`;
            xpDiv.title = figures.unknown
                ? figures.reason ||
                  'No experience figure: this row’s XP could not be worked out — a fight whose stored ' +
                      'simulation predates the field, or an action the game grants no experience value for.'
                : 'Estimated, not measured: experience for this row, summed across every skill it trains, ' +
                  'with wisdom, Charm Experience and efficiency repeats included.';
            const container = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
            (container || actionDiv).appendChild(xpDiv);
        } catch (error) {
            console.error('[ActionTimeDisplay] Drawing a queued row’s experience failed:', error);
        }
    }

    /**
     * Fold one row's expected experience into the panel's running XP total.
     *
     * A row with no total of its own — no figure at all, or a figure with nothing to bound it —
     * does not contribute a zero. It marks the total incomplete, exactly as the profit total and
     * the time total already say when a row they sum could not answer.
     *
     * @param {{total: number, hasAny: boolean, incomplete: boolean}} tally - Mutated in place
     * @param {{perHour: number|null, total: number|null}|null} xp - From {@link combatRowXp} or
     *   {@link skillingRowXp}, or null for a row with nothing behind it
     */
    addQueueXp(tally, xp) {
        if (!tally || !this.queueXpApplies()) return;
        const total = Number.isFinite(xp?.total) ? xp.total : null;
        if (total === null) {
            tally.incomplete = true;
            return;
        }
        tally.total += total;
        tally.hasAny = true;
    }

    /**
     * The panel's Total XP line, or '' when there is nothing to say.
     *
     * `+ [?]` for the same reason the other two totals carry it: a total short a row must say so
     * rather than read low.
     *
     * @param {{total: number, hasAny: boolean, incomplete: boolean}} tally - The running XP tally
     * @returns {{name: string, html: string}|null} The footer's XP figure, or null when there is none
     */
    queueXpTotalPart(tally) {
        if (!this.queueXpApplies() || !tally?.hasAny) return null;
        const color = config.getSettingValue('color_info', '#60a5fa');
        const incomplete = tally.incomplete ? ' + [?]' : '';
        const amount = formatLargeNumber(Math.round(tally.total));
        return { name: 'Total XP', html: `<span style="color: ${color};">${amount}</span> XP${incomplete}` };
    }

    /**
     * Whether a queued fight's rate is fresh enough that the header button should skip it.
     *
     * Fresh means the row has a reading and that reading carries no flags — exactly the flags the
     * row text already shows: `stale` for a run over a week old, and `other gear`, `unknown gear`
     * or `gear changed` for a run this fight's loadout cannot be compared with. There is no second
     * notion of freshness here; a row that reads clean is one nothing would be learned by re-running.
     *
     * @param {Object} actionObj - The queued action
     * @param {Object} actionDetails - Its action details
     * @returns {boolean}
     */
    rowHasFreshRate(actionObj, actionDetails) {
        const reading = this.combatRowReading(actionObj, actionDetails);
        return Array.isArray(reading?.rateFlags) && reading.rateFlags.length === 0;
    }

    /**
     * Every queued fight the header's button covers, in queue order.
     *
     * Two rows in the same zone, tier and loadout are one simulation, so the second is dropped:
     * running it twice would produce the same rate and cost the time again.
     *
     * @returns {Array<{actionObj: Object, actionDetails: Object, key: string, fresh: boolean}>}
     */
    collectQueueSimTargets() {
        try {
            const actions = [...(dataManager.getCurrentActions() || [])].sort(compareActionQueueOrder);
            const seen = new Set();
            const targets = [];
            for (const actionObj of actions) {
                const actionDetails = dataManager.getActionDetails(actionObj?.actionHrid);
                if (!actionDetails || !this.zoneSimEligible(actionObj, actionDetails)) continue;
                const key = zoneSimRateKey(
                    actionObj.actionHrid,
                    Number(actionObj.difficultyTier) || 0,
                    actionObj.characterLoadoutID || 0
                );
                if (seen.has(key)) continue;
                seen.add(key);
                targets.push({
                    actionObj,
                    actionDetails,
                    key,
                    fresh: this.rowHasFreshRate(actionObj, actionDetails),
                });
            }
            return targets;
        } catch (error) {
            console.error('[ActionTimeDisplay] Collecting the combat rows in the queue failed:', error);
            return [];
        }
    }

    /**
     * Draw the panel's header line: one "sim 24h" button for the whole queue.
     *
     * Replaces the per-row buttons. Nothing is drawn when the queue holds no fight that could be
     * simulated; when every fight already reads clean the button is there but disabled, saying so,
     * rather than looking pressable and then doing nothing.
     *
     * @param {HTMLElement} queueMenu - The edit menu
     */
    appendQueueSimHeader(queueMenu) {
        try {
            if (!config.getSettingValue('actionQueue_zoneSimButton', true)) return;
            const targets = this.collectQueueSimTargets();
            if (!targets.length) return;

            const ownerKey = characterKey(ALL_ZONES_SNAPSHOT_KEY);
            const sweep = this._zoneSimSweep?.ownerKey === ownerKey ? this._zoneSimSweep : null;
            const stale = targets.filter((target) => !target.fresh);

            const line = document.createElement('div');
            line.className = QUEUE_SIM_HEADER_CLASS;
            line.style.cssText = `
                display: flex;
                gap: 6px;
                align-items: center;
                justify-content: center;
                flex-wrap: wrap;
                margin-bottom: 6px;
                font-size: 0.85em;
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
            `;

            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'mwi-queue-sim-all-button';
            button.disabled = Boolean(sweep) || stale.length === 0;
            button.textContent = sweep ? queueSimButtonLabel(sweep) : 'sim 24h';
            button.title = sweep
                ? 'Simulating the queued fights that need a rate, one at a time.'
                : stale.length === 0
                  ? 'Every queued fight already has a fresh rate, so there is nothing to simulate.'
                  : `Simulate ${stale.length} queued fight${stale.length === 1 ? '' : 's'} solo for 24 hours, ` +
                    'each in the loadout it uses, and time the rows from that. Fights that already have a ' +
                    'fresh rate are skipped. Runs locally; nothing is sent to the game.';
            button.style.cssText = `
                font-size: inherit;
                padding: 0 6px;
                border-radius: 3px;
                border: 1px solid var(--border-color, ${config.COLOR_BORDER});
                background: transparent;
                color: inherit;
                cursor: ${sweep ? 'progress' : button.disabled ? 'default' : 'pointer'};
            `;
            button.addEventListener('mousedown', (event) => event.stopPropagation());
            button.addEventListener('pointerdown', (event) => event.stopPropagation());
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.runQueueSimSweep();
            });
            line.appendChild(button);

            // Beside the panel's own title rather than on a line of its own. The
            // title is a plain block div, so it is switched to flex to seat the
            // button next to the text; the game rebuilds the node on every render,
            // so the style never outlives the menu it was applied to. The class
            // hash (`QueuedActions_label__1lTOW`) changes between game builds, so
            // it is matched by prefix, and a miss falls back to the old line above
            // the queue rather than dropping the button.
            const title = queueMenu.querySelector('[class*="QueuedActions_label"]');
            if (title) {
                title.style.display = 'flex';
                title.style.alignItems = 'center';
                title.style.justifyContent = 'center';
                title.style.gap = '8px';
                line.style.marginBottom = '0';
                title.appendChild(line);
            } else {
                queueMenu.insertAdjacentElement('afterbegin', line);
            }

            // The note is a sentence, and the panel is 414px at its widest, so it
            // stays on its own line under the title instead of beside the button.
            if (!sweep && stale.length === 0) {
                const note = document.createElement('div');
                note.className = `${QUEUE_SIM_HEADER_CLASS} mwi-queue-sim-all-note`;
                note.textContent = 'every queued fight already has a fresh rate';
                note.style.cssText = `
                    text-align: center;
                    margin-bottom: 6px;
                    font-size: 0.85em;
                    color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                `;
                (title || queueMenu).insertAdjacentElement(title ? 'afterend' : 'afterbegin', note);
            }
        } catch (error) {
            console.error('[ActionTimeDisplay] Drawing the queue sim header failed:', error);
        }
    }

    /**
     * Simulate every queued fight that needs a rate, one at a time.
     *
     * One sweep at a time: a second press while one runs starts nothing, so the button is safe to
     * press twice. Each run is a heavy simulation, so they are awaited in turn rather than raced.
     *
     * The character is captured before the first await and checked again before and after each
     * run: a sweep must never file one character's rate under another's key, nor keep simulating
     * a queue that is no longer on screen. A closed panel ends it the same way.
     *
     * @returns {Promise<{ok: boolean, simulated: number, reason?: string}|null>} Null when a sweep
     *   was already running
     */
    async runQueueSimSweep() {
        if (this._zoneSimSweep) return null;

        let ownerKey;
        try {
            ownerKey = characterKey(ALL_ZONES_SNAPSHOT_KEY);
        } catch (error) {
            console.error('[ActionTimeDisplay] Resolving the character for a queue sim sweep failed:', error);
            return null;
        }

        const targets = this.collectQueueSimTargets().filter((target) => !target.fresh);
        if (!targets.length) return { ok: true, simulated: 0, reason: 'fresh' };

        const sweep = { ownerKey, total: targets.length, done: 0, percent: 0, key: null };
        this._zoneSimSweep = sweep;
        this.redrawQueueMenu();

        let simulated = 0;
        try {
            for (const target of targets) {
                if (this._zoneSimSweep !== sweep) break;
                if (!this._lastQueueMenu?.isConnected || !this.sweepIsStillForOwner(ownerKey)) break;
                sweep.key = target.key;
                sweep.percent = 0;
                await this.startZoneSim(target.actionObj);
                // The run took minutes; whoever is logged in now may not be who started it. The
                // run that just finished was filed under the key it started with, so it counts;
                // what must not happen is the next one starting for somebody else.
                if (this._zoneSimSweep !== sweep) break;
                simulated += 1;
                sweep.done += 1;
                if (!this.sweepIsStillForOwner(ownerKey)) break;
            }
        } finally {
            if (this._zoneSimSweep === sweep) this._zoneSimSweep = null;
        }

        this.redrawQueueMenu();
        return { ok: true, simulated };
    }

    /**
     * Whether the character now logged in is the one a running sweep started for.
     * @param {string} ownerKey - The storage key captured when the sweep started
     * @returns {boolean}
     */
    sweepIsStillForOwner(ownerKey) {
        try {
            return characterKey(ALL_ZONES_SNAPSHOT_KEY) === ownerKey;
        } catch {
            return false;
        }
    }

    /**
     * Whether anything this module draws is switched on: the action bar display, or the queued
     * actions annotations. The queue's sub-settings (value, XP, "sim 24h") only draw inside rows
     * `actionQueue` gates, so they do not count on their own.
     * @returns {boolean}
     */
    shouldEnable() {
        return Boolean(config.getSetting('actionBar_enabled') || config.getSetting('actionQueue'));
    }

    /**
     * Initialize the action time display
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        // Set up setting change listeners for all action bar toggles (registered once,
        // before the enabled check, so toggling the feature back on works without a reload)
        if (!this.settingListenersRegistered) {
            this.settingListenersRegistered = true;
            const actionBarSettings = [
                'actionBar_enabled',
                'actionQueue',
                'actionBar_compactWidth',
                'actionBar_showQueueCount',
                'actionBar_showActionDuration',
                'actionBar_showActionsPerHour',
                'actionBar_showTimeRemaining',
                'actionQueue_completionTimeStyle',
                'actionQueue_compactRows',
                'profitCalc_pricingMode',
                ...PATIENT_TICK_SETTING_KEYS,
                IRONCOW_VALUATION_SETTING,
                'profitCalc_excludeSellTax',
                'profitCalc_liquidityShare',
            ];
            for (const key of actionBarSettings) {
                config.onSettingChange(key, (newValue) => {
                    if (key === 'actionBar_enabled' || key === 'actionQueue') {
                        this.applyEnabledSettings(key === 'actionBar_enabled' && Boolean(newValue));
                        // `actionQueue` switching off (or back on) while `actionBar_enabled` keeps
                        // the module running never reaches `initializeQueueObserver`'s callback again
                        // — that only fires for menus mounted after the change — so an already-open
                        // edit menu has to be revisited by hand.
                        if (key === 'actionQueue' && this.isInitialized) this.revisitOpenQueueMenu();
                        return;
                    }
                    if (key === 'actionQueue_compactRows') {
                        // Styling only: the open menu's rows need no redraw
                        this.syncQueueMenuClasses(this.openQueueMenu());
                    } else if (key === 'actionQueue_completionTimeStyle') {
                        this.redrawQueueMenu();
                    } else if (key === 'profitCalc_excludeSellTax') {
                        // Queue rows hold the old figures too, and the bar may be off
                        if (this.barActive) this.updateDisplay();
                        this.redrawQueueMenu();
                    } else if (this.barActive) this.updateDisplay();
                });
            }
        }

        if (!this.shouldEnable()) {
            return;
        }

        // Shared by the bar and the queue: a switch also resets the queue's async profit guard
        // and abandons a running "sim 24h" sweep, so this stays wired with the bar off.
        if (!this.characterInitHandler) {
            this.characterInitHandler = () => {
                this.handleCharacterSwitch();
            };
            dataManager.on('character_initialized', this.characterInitHandler);
            this.cleanupRegistry.registerCleanup(() => {
                if (this.characterInitHandler) {
                    dataManager.off('character_initialized', this.characterInitHandler);
                    this.characterInitHandler = null;
                }
            });
        }

        // A live-safe sync pull replaces the stored snapshot / single-zone rates under this page: drop the
        // cache so the next read re-reads them instead of waiting out the refresh interval
        if (!this._unsubscribePulls) {
            this._unsubscribePulls = onSyncPullApplied((written) => this._onSyncPullApplied(written));
            this.cleanupRegistry.registerCleanup(() => {
                this._unsubscribePulls?.();
                this._unsubscribePulls = null;
            });
        }

        this._listenForSnapshotSaves();

        this.cleanupRegistry.registerCleanup(() => {
            if (this.queueMenuObserver) {
                this.queueMenuObserver();
                this.queueMenuObserver = null;
            }
        });

        // Initialize queue tooltip observer
        this.initializeQueueObserver();

        // Initialize queue hover tooltip observer
        this.initializeQueueTooltipObserver();

        this.isInitialized = true;

        if (config.getSetting('actionBar_enabled')) {
            this.enableBar();
        }
    }

    /**
     * Bring the module in line with `actionBar_enabled` and `actionQueue` after one of them
     * changed: start it, stop it, or add or remove only the bar display.
     * @param {boolean} barTurnedOn - The change was `actionBar_enabled` switching on
     */
    applyEnabledSettings(barTurnedOn) {
        if (!this.shouldEnable()) {
            this.disable();
            return;
        }
        if (!this.isInitialized) {
            this.initialize().catch((error) => {
                console.error('[ActionTimeDisplay] Re-initialization failed:', error);
            });
            return;
        }
        if (!config.getSetting('actionBar_enabled')) {
            this.disableBar();
        } else if (barTurnedOn) {
            this.enableBar();
        }
    }

    /**
     * Wire the action bar display: the widgets under the header's action name and everything
     * that repaints them. Its teardown lives in `barCleanupRegistry` so the bar can be removed
     * while the queue annotations keep running.
     */
    enableBar() {
        if (this.barActive) {
            return;
        }
        this.barActive = true;
        const registry = this.barCleanupRegistry;

        // Listen for actions_updated so display refreshes when new actions arrive via WebSocket
        // (the DOM updates optimistically before the WS message, so the mutation observer fires
        // before characterActions is populated — this ensures we retry once the data is available)
        if (!this.actionsUpdatedHandler) {
            this.actionsUpdatedHandler = () => {
                this.updateDisplay();
            };
            dataManager.on('actions_updated', this.actionsUpdatedHandler);
            registry.registerCleanup(() => {
                if (this.actionsUpdatedHandler) {
                    dataManager.off('actions_updated', this.actionsUpdatedHandler);
                    this.actionsUpdatedHandler = null;
                }
            });
        }

        // The running action runs on the gear and drinks worn now, so a re-equip, loadout swap or tea change
        // mid-run moves the bar's time, efficiency and XP; an endless action's header text never changes to
        // prompt a repaint, so the buff messages do
        if (!this.buffsUpdatedHandler) {
            this.buffsUpdatedHandler = () => {
                this.updateDisplay();
            };
            dataManager.on('buffs_updated', this.buffsUpdatedHandler);
            registry.registerCleanup(() => {
                if (this.buffsUpdatedHandler) {
                    dataManager.off('buffs_updated', this.buffsUpdatedHandler);
                    this.buffsUpdatedHandler = null;
                }
            });
        }

        // The drinks the bar counts are read from the drink slots, which arrive in their own message. A tea
        // swapped, or one whose last cup ran out, changes them with no promise the buff message comes after
        if (!this.consumablesUpdatedHandler) {
            this.consumablesUpdatedHandler = () => {
                this.updateDisplay();
            };
            dataManager.on('consumables_updated', this.consumablesUpdatedHandler);
            registry.registerCleanup(() => {
                if (this.consumablesUpdatedHandler) {
                    dataManager.off('consumables_updated', this.consumablesUpdatedHandler);
                    this.consumablesUpdatedHandler = null;
                }
            });
        }

        // An endless action's header text never changes, so nothing above repaints the bar as the run goes on:
        // a level gained mid-run raises its efficiency, and every completion spends the materials its limit
        // and time are counted from. A counted action's header changes with each completion and repaints then.
        if (!this.actionCompletedHandler) {
            this.actionCompletedHandler = () => {
                const running = runningAction(dataManager.getCurrentActions?.() || []);
                if (!running || running.hasMaxCount || running.actionHrid?.includes('/combat/')) return;
                this.updateDisplay();
            };
            dataManager.on('action_completed', this.actionCompletedHandler);
            registry.registerCleanup(() => {
                if (this.actionCompletedHandler) {
                    dataManager.off('action_completed', this.actionCompletedHandler);
                    this.actionCompletedHandler = null;
                }
            });
        }

        // The recorder initializes in a background task well after this feature does, and an
        // infinite gathering action's header never changes — nothing else would prompt the
        // "so far this run" row to look again once the recorder has something to say. Subscribe
        // once; the handler itself is idempotent to re-registration guards below.
        if (!this._unsubscribeItemFlowChange) {
            this._unsubscribeItemFlowChange = itemFlowRecorder.onChange(() => this.scheduleRunSoFarRedraw());
            registry.registerCleanup(() => {
                if (this._unsubscribeItemFlowChange) {
                    this._unsubscribeItemFlowChange();
                    this._unsubscribeItemFlowChange = null;
                }
            });
        }

        registry.registerCleanup(() => {
            if (this._runSoFarRedrawTimer) {
                clearTimeout(this._runSoFarRedrawTimer);
                this._runSoFarRedrawTimer = null;
                this._runSoFarRedrawPending = false;
            }
        });

        registry.registerCleanup(() => {
            const actionNameElement = document.querySelector('div[class*="Header_actionName"]');
            if (actionNameElement) {
                this.clearAppendedStats(actionNameElement);
            }
        });

        registry.registerCleanup(() => this.restoreActionBarWidth());

        registry.registerCleanup(() => {
            if (this.waitForPanelTimeout) {
                clearTimeout(this.waitForPanelTimeout);
                this.waitForPanelTimeout = null;
            }
        });

        registry.registerCleanup(() => {
            if (this.retryUpdateTimeout) {
                clearTimeout(this.retryUpdateTimeout);
                this.retryUpdateTimeout = null;
            }
        });

        registry.registerCleanup(() => {
            if (this.updateTimer) {
                clearInterval(this.updateTimer);
                this.updateTimer = null;
            }
        });

        registry.registerCleanup(() => {
            if (this.actionNameObserver) {
                this.actionNameObserver();
                this.actionNameObserver = null;
            }
        });

        registry.registerCleanup(() => {
            if (this.unregisterActionNameObserver) {
                this.unregisterActionNameObserver();
                this.unregisterActionNameObserver = null;
            }
        });

        // Wait for action name element to exist
        this.waitForActionPanel();

        this.initializeActionNameWatcher();
    }

    /**
     * Remove the action bar display and stop everything that repaints it, leaving the queue
     * annotations running.
     */
    disableBar() {
        try {
            this.barCleanupRegistry.cleanupAll();
        } catch (error) {
            console.error('[Action Time Display] Removing the action bar failed part-way:', error);
        } finally {
            this.barActive = false;
            this.displayElement = null;
            this.profitElement = null;
            this.runElement = null;
            this.activeBarProfitId = null;
            this._lastRunAction = null;
            this._lastRunActionDetails = null;
        }
    }

    /**
     * Initialize observer for queue tooltip
     */
    initializeQueueObserver() {
        this.ensureQueueEditMenuStyles();

        // Register with centralized DOM observer to watch for queue menu
        this.unregisterQueueObserver = domObserver.onClass(
            'ActionTimeDisplay-Queue',
            'QueuedActions_queuedActionsEditMenu',
            (queueMenu) => {
                // The width pin exists for the rows `actionQueue` injects; with the bar keeping
                // this module up and the queue off, the menu is left at its native size.
                // classList.add is a no-op if already present, so repeated mounts/reorders of the
                // same element can never duplicate the marker.
                this.syncQueueMenuClasses(queueMenu);

                this.injectQueueTimes(queueMenu);

                this.setupQueueMenuObserver(queueMenu);
            }
        );

        this.cleanupRegistry.registerCleanup(() => {
            if (this.unregisterQueueObserver) {
                this.unregisterQueueObserver();
                this.unregisterQueueObserver = null;
            }
        });

        this.cleanupRegistry.registerCleanup(() => {
            removeStyles(QUEUE_EDIT_MENU_STYLE_ID);
        });
    }

    /**
     * Inject the Queued Actions edit-menu width stylesheet once. Idempotent so re-initializing
     * (e.g. disabling and re-enabling the feature) never appends a duplicate `<style>` element.
     */
    ensureQueueEditMenuStyles() {
        if (document.getElementById(QUEUE_EDIT_MENU_STYLE_ID)) {
            return;
        }
        addStyles(QUEUE_EDIT_MENU_CSS, QUEUE_EDIT_MENU_STYLE_ID);
    }

    /**
     * Initialize observer for queue hover tooltip (the MUI Tooltip that appears on hover over "+N Queued Actions")
     */
    initializeQueueTooltipObserver() {
        tooltipObserver.subscribe('queue-tooltip-timing', (element, eventType) => {
            if (eventType !== 'opened') return;

            // Identify queue tooltip by its unique class
            const tooltipContent = element.querySelector('[class*="QueuedActions_queuedActionsTooltip"]');
            if (!tooltipContent) return;

            this.injectQueueTimesTooltip(tooltipContent);
        });

        this.cleanupRegistry.registerCleanup(() => {
            tooltipObserver.unsubscribe('queue-tooltip-timing');
        });
    }

    /**
     * Inject time display into queue hover tooltip
     * Reuses matchActionFromDiv and calculation logic from injectQueueTimes,
     * but simplified (no mutation observer, no async profit).
     * @param {HTMLElement} tooltipContent - The QueuedActions_queuedActionsTooltip container
     */
    injectQueueTimesTooltip(tooltipContent) {
        if (!config.getSetting('actionQueue')) return;
        try {
            const currentActions = dataManager.getCurrentActions();
            if (!currentActions || currentActions.length === 0) return;

            const actionDivs = tooltipContent.querySelectorAll('[class*="QueuedActions_action__"]');
            if (actionDivs.length === 0) return;

            // A popper can be reused after the queue, inventory, completion style, or even its
            // row elements change. Recalculate on each opening; the observer already delivers
            // one opening per mount, and sweeping our previous nodes keeps it idempotent.
            tooltipContent
                .querySelectorAll('.mwi-queue-action-time, .mwi-queue-tooltip-total')
                .forEach((el) => el.remove());

            const inventoryLookup = this.buildInventoryLookup(dataManager.getInventory());

            let accumulatedTime = 0;
            let hasInfinite = false;
            // Sticky: once a row's figure rests on credited expected yield, every clock built
            // on the running total after it does too.
            let hasEstimate = false;
            // A counted fight with no simulated rate: the queue does end, but not at a time
            // anyone can say, so every clock after it is withheld and the total is incomplete
            let hasUnknown = false;
            // Rows no queued action could be matched to: they add no time, so a total built
            // without them is a floor, never a complete figure
            let unmatchedRows = 0;

            // Include current action time in total (same as edit menu)
            const currentActionTime = this.calculateCurrentActionTime(currentActions, inventoryLookup);
            if (currentActionTime) {
                if (currentActionTime.hasInfinite) {
                    hasInfinite = true;
                } else {
                    accumulatedTime += currentActionTime.totalTime;
                }
                if (currentActionTime.hasUnknown) hasUnknown = true;
                if (currentActionTime.isEstimated) hasEstimate = true;
            }

            // Track used action IDs to prevent duplicate matching
            const usedActionIds = new Set();
            if (currentActionTime?.actionId) {
                usedActionIds.add(currentActionTime.actionId);
            }

            for (const actionDiv of actionDivs) {
                const actionObj = this.matchActionFromDiv(actionDiv, currentActions, usedActionIds);

                if (!actionObj) {
                    this.appendTimeToActionDiv(actionDiv, '[Unknown action]');
                    hasUnknown = true;
                    unmatchedRows++;
                    continue;
                }

                usedActionIds.add(actionObj.id);

                const actionDetails = dataManager.getActionDetails(actionObj.actionHrid);
                if (!actionDetails) continue;

                // A counted fight is timed from the last all-zones sim, or read as unknown. It
                // spends nothing from the ledger: the walk has never costed combat consumables.
                const combat = this.combatRowEstimate(actionObj, actionDetails);
                if (combat) {
                    let combatText = combat.text;
                    if (combat.kind === 'estimate') {
                        // An unbounded predecessor never hands the queue on. Keep this row's
                        // own duration visible, but do not present it as part of the reachable
                        // queue total (or as a reason to mark that total estimated).
                        if (!hasInfinite) {
                            accumulatedTime += combat.seconds;
                            hasEstimate = true;
                        }
                        if (!hasInfinite && !hasUnknown) {
                            combatText += buildQueueCompletionText(accumulatedTime, true);
                        }
                    } else {
                        hasUnknown = true;
                    }
                    this.appendTimeToActionDiv(actionDiv, combatText, combat.title);
                    continue;
                }

                // The walk costs each row against what its predecessors left, so a counted
                // row is shown for what it can actually run, not for what it asked.
                const result = this.calculateSingleQueueActionTime(actionObj, actionDetails, inventoryLookup, {
                    limitCountedByMaterials: true,
                });

                // The queue is walked in order, so this row's materials are gone before the
                // next row is costed — otherwise every row claims the whole starting bag.
                this.deductQueueActionMaterials(inventoryLookup, actionDetails, actionObj, result);

                if (result.isTrulyInfinite) {
                    hasInfinite = true;
                } else if (!hasInfinite) {
                    accumulatedTime += result.actionTimeSeconds;
                }
                if (!hasInfinite && result.materialLimitIsEstimated) hasEstimate = true;

                // Format time text
                let timeText;
                if (result.isTrulyInfinite) {
                    timeText = '[∞]';
                } else if (result.isInfinite && result.materialLimit !== null) {
                    const timeStr = timeReadable(result.totalTime);
                    const mark = result.materialLimitIsEstimated ? '~' : '';
                    timeText = `[${timeStr} · ${result.limitLabel}: ${mark}${formatLargeNumber(result.materialLimit)}]`;
                } else {
                    const timeStr = timeReadable(result.totalTime);
                    timeText = `[${timeStr}]`;
                }

                // Add completion time
                if (!hasInfinite && !hasUnknown && !result.isTrulyInfinite) {
                    timeText += buildQueueCompletionText(accumulatedTime, hasEstimate);
                }

                this.appendTimeToActionDiv(actionDiv, timeText);
            }

            // Add total time at bottom of tooltip
            const actionsContainer = tooltipContent.querySelector('[class*="QueuedActions_actions"]');
            if (actionsContainer) {
                const totalDiv = document.createElement('div');
                totalDiv.className = 'mwi-queue-tooltip-total';
                totalDiv.style.cssText = `
                    color: ${config.COLOR_TOOLTIP_INFO};
                    font-weight: bold;
                    margin-top: 8px;
                    padding-top: 6px;
                    border-top: 1px solid rgba(0, 0, 0, 0.2);
                    text-align: center;
                    font-size: 0.85em;
                `;

                let totalText;
                const totalMark = hasEstimate ? '~' : '';
                if (hasInfinite) {
                    totalText =
                        accumulatedTime > 0
                            ? `Total: ${totalMark}${timeReadable(accumulatedTime)} + [∞]`
                            : 'Total: [∞]';
                } else if (hasUnknown) {
                    totalText =
                        accumulatedTime > 0
                            ? `Total: ${totalMark}${timeReadable(accumulatedTime)} + [?]`
                            : 'Total: [?]';
                } else {
                    totalText = `Total: ${totalMark}${timeReadable(accumulatedTime)}`;
                }
                totalDiv.textContent = totalText;
                totalDiv.title = this.unmatchedRowsTitle(unmatchedRows);
                actionsContainer.appendChild(totalDiv);
            }
        } catch (error) {
            console.error('[Action Time Display] Error injecting queue tooltip times:', error);
        }
    }

    /**
     * The hover text for a queue total that skipped rows it could not identify.
     * @param {number} unmatchedRows - Rows no queued action could be matched to
     * @returns {string} Empty when nothing was skipped
     */
    unmatchedRowsTitle(unmatchedRows) {
        return unmatchedRows > 0
            ? `At least this long: ${unmatchedRows} queue ${unmatchedRows === 1 ? 'row' : 'rows'} could not be identified and ${unmatchedRows === 1 ? 'is' : 'are'} not counted.`
            : '';
    }

    /**
     * Append a time display div to an action div in the queue tooltip
     * @param {HTMLElement} actionDiv - The action container div
     * @param {string} text - Time text to display
     * @param {string} [title] - Hover text saying what the figure rests on
     */
    appendTimeToActionDiv(actionDiv, text, title = '') {
        const timeDiv = document.createElement('div');
        timeDiv.className = 'mwi-queue-action-time';
        timeDiv.style.cssText = `
            color: ${config.COLOR_TOOLTIP_INFO};
            font-size: 0.85em;
            margin-top: 2px;
        `;
        timeDiv.textContent = text;
        if (title) timeDiv.title = title;

        const actionTextContainer = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
        if (actionTextContainer) {
            actionTextContainer.appendChild(timeDiv);
        } else {
            actionDiv.appendChild(timeDiv);
        }
    }

    /**
     * Calculate time for the currently active action (for total time calculation)
     *
     * Also spends that action's materials out of `inventoryLookup`: it runs ahead of every
     * queued row, so the rows after it must be costed against what it leaves.
     * @param {Array} currentActions - All current actions from dataManager
     * @param {Object} inventoryLookup - Inventory lookup map, mutated by the deduction
     * @returns {Object|null} { totalTime, hasInfinite, hasUnknown, isEstimated, actionId } or null —
     *      `hasUnknown` for a counted fight with no simulated rate, `isEstimated` for one with
     */
    calculateCurrentActionTime(currentActions, inventoryLookup) {
        const actionNameElement = document.querySelector('div[class*="Header_actionName"]');
        if (!actionNameElement || !actionNameElement.textContent) return null;

        const actionNameText = this.getCleanActionName(actionNameElement);
        const sorted = [...currentActions].sort(compareActionQueueOrder);
        const currentAction = this.matchCurrentActionFromText(sorted.slice(0, 1), actionNameText);

        if (!currentAction) return null;

        const actionDetails = dataManager.getActionDetails(currentAction.actionHrid);
        if (!actionDetails) return null;

        const combat = this.combatRowEstimate(currentAction, actionDetails);
        if (combat) {
            const estimated = combat.kind === 'estimate';
            return {
                totalTime: estimated ? combat.seconds : 0,
                hasInfinite: false,
                hasUnknown: !estimated,
                isEstimated: estimated,
                actionId: currentAction.id,
            };
        }

        const result = this.calculateSingleQueueActionTime(currentAction, actionDetails, inventoryLookup, {
            limitCountedByMaterials: true,
        });
        this.deductQueueActionMaterials(inventoryLookup, actionDetails, currentAction, result);

        return {
            totalTime: result.actionTimeSeconds,
            hasInfinite: result.isTrulyInfinite,
            // The currently-running action can be capped by the same kind of estimated
            // material limit a queued row can — an enhancing row's expected-protection draw,
            // or a counted/infinite row capped by a non-exact material read. Dropping this
            // left the queue tooltip total unmarked whenever ONLY the running action (no
            // queued row) carried the estimate.
            isEstimated: result.materialLimitIsEstimated === true,
            actionId: currentAction.id,
        };
    }

    /**
     * What one completion of a gathering or production row adds to its skill, and where that skill stands when the
     * row starts: the character's level and experience plus what the rows ahead of it earn.
     * Enhancing and alchemy have no fixed experience per action and answer null, as on the action panel.
     * @param {Object} actionDetails - Action details from game data
     * @param {Object} actionObj - The queued action
     * @param {Object|null} inventoryLookup - The queue's running ledger, which carries the experience earned so far
     * @param {Object|null} [actionContext] - Gear and drinks to use instead of the row's own
     * @returns {{skillHrid: string, xpEach: number, skillLevel: number, level: number, xp: number, table: Object}|null}
     */
    rowSkillProgress(actionDetails, actionObj, inventoryLookup, actionContext = null) {
        const skillHrid = actionDetails?.experienceGain?.skillHrid;
        if (!skillHrid || !(actionDetails.experienceGain.value > 0)) return null;
        if (actionDetails.type === '/action_types/alchemy' || actionDetails.type === '/action_types/enhancing')
            return null;
        const skill = dataManager.getSkills()?.find((entry) => entry.skillHrid === skillHrid);
        const table = dataManager.getInitClientData()?.levelExperienceTable;
        if (!skill || !table) return null;
        const context = actionContext ?? this.queuedActionContext(actionDetails, actionObj);
        const xpEach = calculateExpPerHour(actionDetails.hrid ?? actionObj?.actionHrid, context)?.modifiedXP;
        if (!(xpEach > 0)) return null;
        const xp = (skill.experience || 0) + (inventoryLookup?.xpBySkill?.[skillHrid] || 0);
        let level = skill.level;
        while (table[level + 1] !== undefined && xp >= table[level + 1]) level += 1;
        return { skillHrid, xpEach, skillLevel: skill.level, level, xp, table };
    }

    /**
     * The timed actions a gathering or production row takes for `count` queued ones. Efficiency repeats cost no
     * time, and every level gained on the way (in this row or in one ahead of it) adds 1% to it, as the action
     * panel's "Total time" counts it.
     * @param {Object} actionDetails - Action details from game data
     * @param {Object} actionObj - The queued action
     * @param {number} count - Queued actions the row performs
     * @param {{totalEfficiency: number, levelEfficiencyDeficit?: number}} stats - From `calculateActionStats`
     * @param {Object|null} [inventoryLookup] - The queue's running ledger
     * @param {Object|null} [actionContext] - Gear and drinks to use instead of the row's own
     * @returns {number} Whole timed actions, Infinity for an endless row
     */
    baseActionsForRow(actionDetails, actionObj, count, stats, inventoryLookup = null, actionContext = null) {
        const { totalEfficiency, levelEfficiencyDeficit = 0 } = stats;
        const flat = Math.ceil(count / calculateEfficiencyMultiplier(totalEfficiency));
        if (!Number.isFinite(count) || count <= 0) return flat;
        const start = this.rowSkillProgress(actionDetails, actionObj, inventoryLookup, actionContext);
        if (!start) return flat;
        const { level, skillLevel, xp, xpEach, table } = start;
        const levelsToCome = table[level + 1] !== undefined && xp + count * xpEach >= table[level + 1];
        const gained = level - skillLevel;
        if (gained <= 0 && !levelsToCome) return flat;
        // One second an action, so the time that comes back is the number of timed actions
        return Math.round(
            calculateLevelFromActions(
                level,
                xp,
                count,
                totalEfficiency + Math.max(0, gained - levelEfficiencyDeficit),
                1,
                xpEach,
                table,
                Math.max(0, levelEfficiencyDeficit - gained)
            ).timeElapsed
        );
    }

    /**
     * Put a row's experience on the ledger, so the rows behind it start at the level it leaves.
     * @param {Object} inventoryLookup - The queue's running ledger
     * @param {Object} actionDetails - Action details from game data
     * @param {Object} actionObj - The queued action
     * @param {number} performed - Queued actions the row performs
     */
    bankRowExperience(inventoryLookup, actionDetails, actionObj, performed) {
        const progress = this.rowSkillProgress(actionDetails, actionObj, inventoryLookup);
        if (!progress) return;
        const earned = (inventoryLookup.xpBySkill ??= {});
        earned[progress.skillHrid] = (earned[progress.skillHrid] || 0) + progress.xpEach * performed;
    }

    /**
     * Calculate time for a single queued action
     * @param {Object} actionObj - Action object from dataManager cache
     * @param {Object} actionDetails - Action details from dataManager
     * @param {Object} inventoryLookup - Inventory lookup map
     * @param {Object} [options] - {limitCountedByMaterials} — cap a counted row's request at
     *   what the lookup can actually pay for. Off by default: this helper also answers for a
     *   single, unqueued action, where the whole bag is the right basis and the requested
     *   count is what the player asked to run. Only the queue walks, which cost each row
     *   against a running ledger, ask for the cap. `actionContext` ({equipment, drinks}) times
     *   the action with that gear instead of the worn gear (a panel's resolved context).
     *   `countSelfReturns: false` costs a transmute's input without crediting its expected
     *   self-returns, for a caller that must not promise supply random rolls may not deliver.
     * @returns {Object} { totalTime, actionTimeSeconds, count, baseActionsNeeded, isTrulyInfinite,
     *      isInfinite, materialLimit, limitType, limitLabel, materialLimitIsEstimated, isEnhancing }
     */
    calculateSingleQueueActionTime(actionObj, actionDetails, inventoryLookup, options = {}) {
        const isEnhancing = actionDetails.type === '/action_types/enhancing';
        const isInfinite = !actionObj.hasMaxCount || actionObj.actionHrid.includes('/combat/');

        let totalTime = 0;
        let actionTimeSeconds = 0;
        let count = 0;
        let baseActionsNeeded = 0;
        let isTrulyInfinite = false;
        let materialLimit = null;
        let limitType = null;
        let limitLabel = '';
        let materialLimitIsEstimated = false;
        // Set only for a row whose time is an average it can run past: the longest it can take, Infinity for no bound
        let longestSeconds = null;

        if (isEnhancing) {
            const enhancingTime = this.calculateEnhancingQueueTime(actionObj, actionDetails, inventoryLookup, options);
            if (enhancingTime) {
                longestSeconds = enhancingTime.longestSeconds ?? null;
                count = enhancingTime.count;
                totalTime = enhancingTime.totalTime;
                actionTimeSeconds = enhancingTime.totalTime;
                // Set only when the cap actually bound, as in the non-enhancing branch: an
                // enhancing row inside its materials rests on the player's request, not on a
                // material channel, and must not be labelled — or marked — as if it did.
                if (enhancingTime.limitType) {
                    materialLimit = enhancingTime.limitCount;
                    limitType = enhancingTime.limitType;
                }
                // Independent of the label: an uncounted row's figure comes straight from the
                // material limit, which counts the expected protection draw, so it can rest on
                // an estimate without any channel being named as what bound it.
                if (enhancingTime.materialLimitIsEstimated === true) {
                    materialLimitIsEstimated = true;
                }
            } else if (isInfinite) {
                isTrulyInfinite = true;
                totalTime = Infinity;
            }
        } else {
            const timeData = this.calculateActionTime(
                actionDetails,
                actionObj.actionHrid,
                actionObj,
                options.actionContext ?? null
            );
            if (!timeData) {
                return {
                    totalTime: 0,
                    actionTimeSeconds: 0,
                    count: 0,
                    baseActionsNeeded: 0,
                    isTrulyInfinite: isInfinite,
                    isInfinite,
                    materialLimit: null,
                    limitType: null,
                    limitLabel: '',
                    materialLimitIsEstimated: false,
                    isEnhancing,
                };
            }

            const { actionTime } = timeData;

            if (isInfinite) {
                const artisanBonus = this.getArtisanBonusForAction(
                    actionDetails,
                    actionObj,
                    options.actionContext ?? null
                );

                const limitResult = this.calculateMaterialLimit(
                    actionDetails,
                    inventoryLookup,
                    artisanBonus,
                    actionObj,
                    { countSelfReturns: options.countSelfReturns !== false }
                );
                if (limitResult) {
                    materialLimit = limitResult.maxActions;
                    limitType = limitResult.limitType;
                    materialLimitIsEstimated = limitResult.isEstimated === true;
                }
            }

            isTrulyInfinite = isInfinite && materialLimit === null;

            if (!isInfinite) {
                count = actionObj.maxCount - actionObj.currentCount;
                if (options.limitCountedByMaterials) {
                    const capped = this.capCountedRequestByMaterials(count, actionDetails, inventoryLookup, actionObj, {
                        countSelfReturns: options.countSelfReturns !== false,
                    });
                    count = capped.count;
                    if (capped.limitType !== null) {
                        materialLimit = capped.count;
                        limitType = capped.limitType;
                        materialLimitIsEstimated = capped.isEstimated;
                    }
                }
            } else if (materialLimit !== null) {
                count = materialLimit;
            }

            if (!isTrulyInfinite && count > 0) {
                baseActionsNeeded = this.baseActionsForRow(
                    actionDetails,
                    actionObj,
                    count,
                    timeData,
                    inventoryLookup,
                    options.actionContext ?? null
                );
                // Scoped by (id, currentCount), so this only ever subtracts for the action
                // actually in progress — a queued action gets 0 back and is unaffected
                const elapsedInCurrentUnit = dataManager.getElapsedSecondsInCurrentUnit(
                    actionObj.id,
                    actionObj.currentCount,
                    actionTime
                );
                totalTime = Math.max(0, baseActionsNeeded * actionTime - elapsedInCurrentUnit);
                actionTimeSeconds = totalTime;
            } else if (isTrulyInfinite) {
                totalTime = Infinity;
            }
        }

        // Derive limit label
        if (limitType === 'gold') {
            limitLabel = 'gold';
        } else if (limitType && limitType.startsWith('material:')) {
            limitLabel = 'mat';
        } else if (limitType && limitType.startsWith('upgrade:')) {
            limitLabel = 'upgrade';
        } else {
            limitLabel = 'max';
        }

        return {
            totalTime,
            actionTimeSeconds,
            count,
            baseActionsNeeded,
            isTrulyInfinite,
            isInfinite,
            materialLimit,
            limitType,
            limitLabel,
            materialLimitIsEstimated,
            isEnhancing,
            longestSeconds,
        };
    }

    /**
     * Initialize observer for action name element replacement
     */
    initializeActionNameWatcher() {
        if (this.unregisterActionNameObserver) {
            return;
        }

        this.unregisterActionNameObserver = domObserver.onClass(
            'ActionTimeDisplay-ActionName',
            'Header_actionName',
            (actionNameElement) => {
                if (!actionNameElement) {
                    return;
                }

                this.createDisplayPanel();
                this.setupActionNameObserver(actionNameElement);
                this.updateDisplay();
            }
        );
    }

    /**
     * Setup mutation observer for queue menu reordering
     * @param {HTMLElement} queueMenu - Queue menu container element
     */
    setupQueueMenuObserver(queueMenu) {
        if (!queueMenu) {
            return;
        }

        if (this.queueMenuObserver) {
            this.queueMenuObserver();
            this.queueMenuObserver = null;
        }

        this.queueMenuObserver = createMutationWatcher(
            queueMenu,
            () => {
                // Disconnect to prevent infinite loop (our injection triggers mutations)
                if (this.queueMenuObserver) {
                    this.queueMenuObserver();
                    this.queueMenuObserver = null;
                }

                // Queue DOM changed (reordering) - re-inject times
                // NOTE: Reconnection happens inside injectQueueTimes after async completes
                this.injectQueueTimes(queueMenu);
            },
            {
                childList: true,
                subtree: true,
            }
        );
    }

    /**
     * Handle character switch
     * Clean up old observers and re-initialize for new character's action panel
     */
    handleCharacterSwitch() {
        // Cancel any active profit calculations to prevent stale data. Both guards, not just the
        // action-card one: the bar's own calculation writes into `this.profitElement` at whatever
        // node that points to when it resolves, so leaving `activeBarProfitId` matching lets the
        // old character's figure land in the row created for the new one.
        this.activeProfitCalculationId = null;
        this.activeBarProfitId = null;

        // Abandon a running "sim 24h" sweep: the loop checks the sweep it started is still the
        // one on the instance, so clearing it here is what ends it, and nothing it simulates
        // after this point is filed for the character now logged in.
        this._zoneSimSweep = null;

        // Clear appended stats from old character's action panel (before it's removed)
        const oldActionNameElement = document.querySelector('div[class*="Header_actionName"]');
        if (oldActionNameElement) {
            this.clearAppendedStats(oldActionNameElement);
        }
        this.restoreActionBarWidth();

        // Disconnect old action name observer (watching removed element)
        if (this.actionNameObserver) {
            this.actionNameObserver();
            this.actionNameObserver = null;
        }

        // Clear display element reference (already removed from DOM by game)
        this.displayElement = null;
        this.profitElement = null;
        this.runElement = null;
        // The run row's last action is the departing character's; a recorder notification
        // arriving before the first redraw for the new one would repaint it into the new row
        this._lastRunAction = null;
        this._lastRunActionDetails = null;

        // Re-initialize action panel display for new character
        if (this.barActive) this.waitForActionPanel();
    }

    /**
     * Wait for action panel to exist in DOM
     */
    async waitForActionPanel() {
        // Try to find action name element (use wildcard for hash-suffixed class)
        const actionNameElement = document.querySelector('div[class*="Header_actionName"]');

        if (actionNameElement) {
            this.createDisplayPanel();
            this.setupActionNameObserver(actionNameElement);
            this.updateDisplay();
        } else {
            // Not found, try again in 200ms
            if (this.waitForPanelTimeout) {
                clearTimeout(this.waitForPanelTimeout);
            }
            // Released when it fires: this polls every 200 ms for as long as the header is
            // missing, and each poll left one more spent timer id in the registry.
            let releaseTimeout = null;
            this.waitForPanelTimeout = setTimeout(() => {
                this.waitForPanelTimeout = null;
                releaseTimeout?.();
                this.waitForActionPanel();
            }, 200);
            releaseTimeout = this.barCleanupRegistry.registerTimeout(this.waitForPanelTimeout);
        }
    }

    /**
     * Setup MutationObserver to watch action name changes
     * @param {HTMLElement} actionNameElement - The action name DOM element
     */
    setupActionNameObserver(actionNameElement) {
        // Disconnect any observer already running before replacing it. Both
        // waitForActionPanel() and the persistent Header_actionName watcher call
        // this on a character switch, and without this a second call would orphan
        // the first observer — its disconnect handle overwritten and lost. That
        // leaked observer keeps watching the element, and since updateDisplay()
        // only disconnects the *current* this.actionNameObserver before appending
        // its stats span, the leaked one fires on that append and re-triggers
        // updateDisplay in an unbounded loop that freezes the tab. (Ported from
        // upstream Celasha/Toolasha#623.)
        if (this.actionNameObserver) {
            this.actionNameObserver();
            this.actionNameObserver = null;
        }

        // Watch for text content changes in the action name element
        this.actionNameObserver = createMutationWatcher(
            actionNameElement,
            () => {
                this.updateDisplay();
            },
            {
                childList: true,
                characterData: true,
                subtree: true,
            }
        );
    }

    /**
     * Create the display panel in the DOM
     */
    createDisplayPanel() {
        if (this.displayElement && this.displayElement.isConnected) {
            return; // Already created and still in the DOM
        }
        this.displayElement = null;
        this.profitElement = null;
        this.runElement = null;

        // Remove any orphaned copies of our injected elements before creating fresh ones.
        // The game can swap out the action-name subtree in a way that drops one of our two
        // tracked siblings from `this` without removing it from the live DOM (e.g. only the
        // time-display node gets torn down while the profit node survives elsewhere) — a
        // plain `this.profitElement = document.createElement(...)` reassignment would then
        // orphan the old node, leaving two "#mwi-action-profit-display" elements on the page
        // showing stale-vs-fresh data (same rate, different "remaining", since the queue moved
        // on between the two renders). Querying by data attribute — rather than
        // getElementById, which only ever returns the first match — guarantees every stray
        // duplicate is cleared, keying the idempotent injection so exactly one of each exists.
        document.querySelectorAll('[data-mwi-action-bar-widget="time"]').forEach((el) => el.remove());
        document.querySelectorAll('[data-mwi-action-bar-widget="profit"]').forEach((el) => el.remove());
        document.querySelectorAll('[data-mwi-action-bar-widget="run"]').forEach((el) => el.remove());

        const actionNameContainer = document.querySelector('div[class*="Header_actionName"]');
        if (!actionNameContainer) {
            return;
        }

        // NOTE: Width overrides are now applied in updateDisplay() after we know if it's combat
        // This prevents HP/MP bar width issues when loading directly on combat actions

        // Create display element
        this.displayElement = document.createElement('div');
        this.displayElement.id = 'mwi-action-time-display';
        this.displayElement.setAttribute('data-mwi-action-bar-widget', 'time');
        this.displayElement.style.cssText = `
            font-size: 0.9em;
            color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
            margin-top: 2px;
            line-height: 1.4;
            text-align: left;
            white-space: pre-wrap;
        `;

        // Insert after action name
        actionNameContainer.parentNode.insertBefore(this.displayElement, actionNameContainer.nextSibling);

        // Create profit element (below time display)
        this.profitElement = document.createElement('div');
        this.profitElement.id = 'mwi-action-profit-display';
        this.profitElement.setAttribute('data-mwi-action-bar-widget', 'profit');
        this.profitElement.style.cssText = `
            font-size: 0.9em;
            color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
            line-height: 1.4;
            text-align: left;
            white-space: pre-wrap;
        `;
        this.displayElement.parentNode.insertBefore(this.profitElement, this.displayElement.nextSibling);

        // Create "so far this run" element (below the profit line)
        this.runElement = document.createElement('div');
        this.runElement.id = 'mwi-action-run-display';
        this.runElement.setAttribute('data-mwi-action-bar-widget', 'run');
        this.runElement.style.cssText = `
            font-size: 0.9em;
            color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
            line-height: 1.4;
            text-align: left;
            white-space: pre-wrap;
        `;
        this.profitElement.parentNode.insertBefore(this.runElement, this.profitElement.nextSibling);

        // Once per bar lifetime, not once per creation: the game remounts the header's
        // action name, and each remount recreates these elements. The teardown reads the
        // current elements off `this`, so one registration covers every remount.
        if (this.displayCleanupRegistered) {
            return;
        }
        this.displayCleanupRegistered = true;
        this.barCleanupRegistry.registerCleanup(() => {
            this.displayCleanupRegistered = false;
            if (this.displayElement && this.displayElement.parentNode) {
                this.displayElement.parentNode.removeChild(this.displayElement);
            }
            this.displayElement = null;
            if (this.profitElement && this.profitElement.parentNode) {
                this.profitElement.parentNode.removeChild(this.profitElement);
            }
            this.profitElement = null;
            if (this.runElement && this.runElement.parentNode) {
                this.runElement.parentNode.removeChild(this.runElement);
            }
            this.runElement = null;
        });
    }

    /**
     * Update the display with current action data
     */
    updateDisplay() {
        // Don't paint while settings are mid-switch or not yet character-loaded —
        // a stale actionBar_compactWidth read here is how the bar could load compact
        // even though the setting is off
        if (!config.characterSettingsLoaded || dataManager.getIsCharacterSwitching()) {
            return;
        }

        if (!this.displayElement) {
            this.createDisplayPanel();
            if (!this.displayElement) {
                return;
            }
        }

        if (!this.displayElement.isConnected) {
            this.createDisplayPanel();
            if (!this.displayElement) {
                return;
            }
        }

        // Get current action - read from game UI which is always correct
        // The game updates the DOM immediately when actions change
        // Use wildcard selector to handle hash-suffixed class names
        const actionNameElement = document.querySelector('div[class*="Header_actionName"]');

        // CRITICAL: Disconnect observer before making changes to prevent infinite loop
        if (this.actionNameObserver) {
            this.actionNameObserver();
            this.actionNameObserver = null;
        }

        if (!actionNameElement || !actionNameElement.textContent) {
            this.displayElement.innerHTML = '';
            this.clearBarProfit();
            this.clearRunSoFar();
            // Clear any appended stats from the game's div
            this.clearAppendedStats(actionNameElement);
            // Reconnect observer
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        // Parse action name from DOM
        // Format can be: "Action Name (#123)", "Action Name (123)", "Action Name: Item (123)", etc.
        // First, strip any stats we previously appended
        const actionNameText = this.getCleanActionName(actionNameElement);

        // Check if no action is running ("Doing nothing...")
        if (actionNameText.includes('Doing nothing')) {
            this.displayElement.innerHTML = '';
            this.clearBarProfit();
            this.clearRunSoFar();
            this.clearAppendedStats(actionNameElement);
            // Reconnect observer
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        // Extract inventory count from parentheses (e.g., "Coinify: Item (4312)" -> 4312)
        const inventoryCount = parseInventoryCountFromActionName(actionNameText);

        // Find the matching action in cache
        const cachedActions = dataManager.getCurrentActions();
        let action;

        // Match against the front action under the game's queue order (party
        // actions first, then ordinal). dataManager keeps that order; the sort
        // is a cheap guard.
        if (cachedActions.length > 0) {
            const sorted = cachedActions.sort(compareActionQueueOrder);
            action = this.matchCurrentActionFromText(sorted.slice(0, 1), actionNameText);
        }

        if (!action) {
            this.displayElement.innerHTML = '';
            // The profit line too: it was the previous action's, and this
            // header is the labyrinth's (or a name nothing queued matches), so
            // it had been left standing under the wrong activity
            this.clearBarProfit();
            this.clearRunSoFar();
            this.clearAppendedStats(actionNameElement);
            // The name matched nothing queued, which the labyrinth does every
            // time — its header reads "Labyrinth - Mimic Lv.252" and no action
            // is called that. The width policy only needs the action's type,
            // and the queue gives that without going through the header text.
            const frontHrid = runningAction(cachedActions)?.actionHrid ?? null;
            const frontType = frontHrid ? dataManager.getActionDetails(frontHrid)?.type : null;
            if (frontType) this.applyActionBarWidth(actionNameElement, frontType === '/action_types/combat');
            // Only retry if no cached actions (data not loaded yet).
            // If cached actions exist but none match, data updated before DOM —
            // the mutation observer will trigger updateDisplay when DOM catches up.
            if (cachedActions.length === 0) {
                this.scheduleUpdateRetry();
            }
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        const actionDetails = dataManager.getActionDetails(action.actionHrid);
        if (!actionDetails) {
            this.displayElement.innerHTML = '';
            this.clearBarProfit();
            this.clearRunSoFar();
            this.clearAppendedStats(actionNameElement);
            // Reconnect observer
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        // Skip combat actions - no time display for combat
        if (actionDetails.type === '/action_types/combat') {
            this.displayElement.innerHTML = '';
            this.clearBarProfit();
            this.clearRunSoFar();
            this.clearAppendedStats(actionNameElement);

            this.applyActionBarWidth(actionNameElement, true);

            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        // Handle enhancing actions with specialized display
        if (actionDetails.type === '/action_types/enhancing') {
            this.clearBarProfit();
            this.clearRunSoFar();
            this.buildEnhancingDisplay(action, actionDetails, actionNameElement);
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        // Re-apply CSS override on every update to prevent game's CSS from truncating text
        // ONLY for non-combat actions (combat needs normal width for HP/MP bars)
        // Use setProperty with 'important' to ensure we override game's styles

        this.applyActionBarWidth(actionNameElement, false);

        // Get character data. The running action runs on the gear and drinks worn now (whatever loadout
        // it started under), unlike a queued row, which gets its own loadout's; an action with no loadout
        // id keeps worn gear and the per-skill drinks. One context feeds speed, efficiency, the tea and Gourmet bonuses.
        const runningContext = this.queuedActionContext(actionDetails, action);
        const equipment = runningContext?.equipment ?? dataManager.getEquipment();
        const runningDrinks = runningContext?.drinks ?? resolveActionContext(actionDetails.type).drinks;
        const skills = dataManager.getSkills();
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};

        // For alchemy actions, use item level for efficiency calculation (not action requirement)
        const levelRequirementOverride = this.alchemyLevelRequirement(actionDetails, action, itemDetailMap);

        // Use shared calculator
        const stats = calculateActionStats(actionDetails, {
            skills,
            equipment,
            itemDetailMap,
            actionHrid: action.actionHrid, // Pass action HRID for task detection
            includeCommunityBuff: true,
            includeBreakdown: false,
            actionContext: { equipment, drinks: runningDrinks },
            levelRequirementOverride,
        });

        if (!stats) {
            // Reconnect observer
            this.reconnectActionNameObserver(actionNameElement);
            return;
        }

        const { actionTime, totalEfficiency } = stats;
        const baseActionsPerHour = calculateActionsPerHour(actionTime);

        // Efficiency model:
        // - Queue input counts completed actions (including instant repeats)
        // - Efficiency adds instant repeats with no extra time
        // - Time is based on time-consuming actions (queuedActions / avgActionsPerBaseAction)
        // - Materials are consumed per completed action, including repeats
        // Calculate average queued actions completed per time-consuming action
        const avgActionsPerBaseAction = calculateEfficiencyMultiplier(totalEfficiency);

        // Calculate actions per hour WITH efficiency (total action completions including instant repeats)
        const actionsPerHourWithEfficiency = calculateEffectiveActionsPerHour(
            baseActionsPerHour,
            avgActionsPerBaseAction
        );

        // Calculate items per hour based on action type
        let itemsPerHour;

        // Gathering action types (need special handling for dropTable)
        const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

        // Production action types that benefit from Gourmet Tea
        const PRODUCTION_TYPES = ['/action_types/brewing', '/action_types/cooking'];

        if (
            actionDetails.dropTable &&
            actionDetails.dropTable.length > 0 &&
            GATHERING_TYPES.includes(actionDetails.type)
        ) {
            // Gathering action - use dropTable with gathering quantity bonus
            // Every entry of the table: a zone action drops several items at partial rates, and the
            // gathering profit calculator counts all of them (items per base action before bonuses)
            const baseItemsPerAction = actionDetails.dropTable.reduce(
                (sum, drop) => sum + (drop.dropRate ?? 1) * ((drop.minCount + drop.maxCount) / 2),
                0
            );

            // Calculate gathering quantity bonus (same as gathering-profit.js)
            const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
            const gatheringTea = parseGatheringBonus(runningDrinks, itemDetailMap, drinkConcentration);

            // Community buff — strength and which skills it covers both come from game data
            const communityGathering = getCommunityGatheringQuantity(actionDetails.type);

            // Achievement buffs
            const achievementGathering = dataManager.getAchievementBuffFlatBoost(
                actionDetails.type,
                '/buff_types/gathering'
            );

            // Personal buff (Scroll of Gathering)
            const personalGathering = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/gathering');

            // Equipment (gathering tools carry a flat gatheringQuantity noncombat stat) — same
            // source and terms as efficiency.js's getActionEfficiencyContext gathering total
            const equipmentGathering = parseGatheringQuantityBonus(equipment, itemDetailMap);

            // Total gathering bonus (all additive)
            const totalGathering =
                gatheringTea + communityGathering + achievementGathering + personalGathering + equipmentGathering;

            // Apply gathering bonus to average amount
            // Talisman Abundance triples the gathered amount with its chance: (1 + 2 x chance) in expectation
            const abundance = talismanStat(equipment, SKILLING_SPECIAL_STATS.abundance);
            const itemsPerAction = baseItemsPerAction * (1 + totalGathering) * (1 + 2 * abundance);

            // Items per hour = actions × (Σ drop rate × avg amount) × efficiency
            itemsPerHour = baseActionsPerHour * itemsPerAction * avgActionsPerBaseAction;
        } else if (actionDetails.outputItems && actionDetails.outputItems.length > 0) {
            // Production action - use outputItems
            const outputAmount = actionDetails.outputItems[0].count || 1;
            itemsPerHour = baseActionsPerHour * outputAmount * avgActionsPerBaseAction;

            // Apply Gourmet bonus for brewing/cooking (extra items chance)
            if (PRODUCTION_TYPES.includes(actionDetails.type)) {
                const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
                const gourmetBonus =
                    parseGourmetBonus(
                        runningDrinks,
                        itemDetailMap,
                        drinkEffectConcentration(equipment, actionDetails.type, drinkConcentration)
                    ) +
                    // A Seal of Gourmet adds to the tea's chance, as in efficiency.js and the profit figures
                    dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/gourmet') +
                    parseEquipmentTalismanBuff(equipment, '/buff_types/gourmet');

                // Gourmet gives a chance for extra items (e.g., 0.1344 = 13.44% more items)
                const gourmetBonusItems = itemsPerHour * gourmetBonus;
                itemsPerHour += gourmetBonusItems;
            }
        } else {
            // Alchemy: what an action gives depends on the item, the success roll and the catalyst, so there is
            // no one count to show, and the action count repeated as items would be wrong
            itemsPerHour = null;
        }

        // Calculate material limit for infinite actions
        let materialLimit = null;
        let limitType = null;
        if (!action.hasMaxCount) {
            // Get inventory and calculate Artisan bonus
            const inventory = dataManager.getInventory();
            const inventoryLookup = this.buildInventoryLookup(inventory);
            const artisanBonus = this.getArtisanBonusForAction(actionDetails, action);

            // Calculate max actions based on materials and costs
            const limitResult = this.calculateMaterialLimit(actionDetails, inventoryLookup, artisanBonus, action, {
                countSelfReturns: false,
            });
            if (limitResult) {
                materialLimit = limitResult.maxActions;
                limitType = limitResult.limitType;
            }
        }

        let limitingItemHrid = null;
        if (limitType?.startsWith('material:')) {
            limitingItemHrid = limitType.slice('material:'.length);
        } else if (limitType === 'gold') {
            limitingItemHrid = '/items/coin';
        }

        // Get queue size for display (total queued, doesn't change)
        // For infinite actions with inventory count, use that; otherwise use maxCount or Infinity
        let queueSizeDisplay;
        if (action.hasMaxCount) {
            queueSizeDisplay = action.maxCount;
        } else if (materialLimit !== null) {
            // Material-limited infinite action - show infinity but we'll add "max: X" separately
            queueSizeDisplay = Infinity;
        } else if (inventoryCount !== null) {
            queueSizeDisplay = inventoryCount;
        } else {
            queueSizeDisplay = Infinity;
        }

        // Get remaining actions for time calculation
        // For infinite actions, use material limit if available, then inventory count
        let remainingQueuedActions;
        if (action.hasMaxCount) {
            // Finite action: maxCount is the target, currentCount is progress toward that target.
            // Shown for what its materials can actually buy, the rule every queue row follows,
            // so the bar cannot promise a count the inputs stop short of while the queue panel's
            // line for the same running action says otherwise.
            remainingQueuedActions = this.capCountedRequestByMaterials(
                action.maxCount - action.currentCount,
                actionDetails,
                this.buildInventoryLookup(dataManager.getInventory()),
                action
            ).count;
        } else if (materialLimit !== null) {
            // Infinite action limited by materials (materialLimit is queued actions)
            remainingQueuedActions = materialLimit;
        } else if (inventoryCount !== null) {
            // Infinite action: currentCount is lifetime total, so just use inventory count directly
            remainingQueuedActions = inventoryCount;
        } else {
            remainingQueuedActions = Infinity;
        }

        // Calculate time-consuming actions needed
        const baseActionsNeeded = this.baseActionsForRow(actionDetails, action, remainingQueuedActions, stats);
        // Subtract what the in-progress base action has already run for. baseActionsNeeded
        // counts that unit as a whole one, so without this the ETA re-anchors to a fresh full
        // action on every reload/remount and walks later each time.
        const elapsedInCurrentUnit = dataManager.getElapsedSecondsInCurrentUnit(
            action.id,
            action.currentCount,
            actionTime
        );
        const totalTimeSeconds = Math.max(0, baseActionsNeeded * actionTime - elapsedInCurrentUnit);

        // Transmute recycle estimate: how much longer the input lasts once its expected
        // self-returns are fed back in. Only while the input is what ends the run — a counted
        // run performs its count however many copies come back, and a run ended by catalysts
        // or coins is not stretched by returned inputs.
        let recycleTimeSeconds = null;
        if (
            actionDetails.hrid?.includes('transmute') &&
            actionDetails.type === '/action_types/alchemy' &&
            action.primaryItemHash &&
            !action.hasMaxCount &&
            config.getSetting('actionBar_showRecycleTime')
        ) {
            const { itemHrid: transmuteItemHrid } = this.parseItemHash(action.primaryItemHash);
            if (transmuteItemHrid && limitType === `material:${transmuteItemHrid}`) {
                const transmuteItemDetails = itemDetailMap[transmuteItemHrid] ?? null;
                const net = this.getAlchemyNetInputPerAction(actionDetails, transmuteItemDetails, action);
                const bulkMultiplier = transmuteItemDetails?.alchemyDetail?.bulkMultiplier || 1;
                if (net.isEstimated && net.perAction > 0) {
                    recycleTimeSeconds = (totalTimeSeconds * bulkMultiplier) / net.perAction;
                }
            }
        }

        // Calculate completion time
        const completionTime = dateAfterSeconds(totalTimeSeconds);

        // Format time strings (timeReadable handles days/hours/minutes properly)
        const timeStr = timeReadable(totalTimeSeconds);

        // Format completion time
        const now = new Date();
        const isToday = completionTime.toDateString() === now.toDateString();
        const clockTime = formatCompletionTime(completionTime, !isToday);

        // Build display HTML
        // Line 1: Append stats to game's action name div
        const statsToAppend = [];

        // Queue count
        if (config.getSetting('actionBar_showQueueCount')) {
            if (queueSizeDisplay !== Infinity) {
                statsToAppend.push(`(${queueSizeDisplay.toLocaleString()} queued)`);
            } else if (materialLimit !== null) {
                let limitLabel = '';
                if (limitType === 'gold') {
                    limitLabel = 'gold limit';
                } else if (limitType && limitType.startsWith('material:')) {
                    limitLabel = 'mat limit';
                } else if (limitType && limitType.startsWith('upgrade:')) {
                    limitLabel = 'upgrade limit';
                } else {
                    limitLabel = 'max';
                }
                statsToAppend.push(`(∞ · ${limitLabel}: ${formatLargeNumber(materialLimit)})`);
            } else {
                statsToAppend.push(`(∞)`);
            }
        }

        // Time per action
        if (config.getSetting('actionBar_showActionDuration')) {
            statsToAppend.push(`${actionTime.toFixed(2)}s/action`);
        }

        // Actions/hr and items/hr
        if (config.getSetting('actionBar_showActionsPerHour')) {
            statsToAppend.push(
                `${actionsPerHourWithEfficiency.toFixed(0)} actions/hr` +
                    (itemsPerHour === null ? '' : ` (${itemsPerHour.toFixed(0)} items/hr)`)
            );
        }

        // Append to game's div (with marker for cleanup)
        this.appendStatsToActionName(actionNameElement, statsToAppend.join(' · '));

        // Line 2: Time estimates in our div
        const timeRemainingMode = normalizeTimeRemainingMode(
            config.getSettingValue('actionBar_showTimeRemaining', 'both')
        );
        if (
            timeRemainingMode !== 'none' &&
            remainingQueuedActions !== Infinity &&
            !isNaN(remainingQueuedActions) &&
            remainingQueuedActions > 0
        ) {
            const itemIconHtml = this.getItemIconHtml(limitingItemHrid);
            const matsLabel = itemIconHtml ? `${itemIconHtml}:` : '';
            let recycleHtml = '';
            if (recycleTimeSeconds !== null) {
                const recycleCompletion = dateAfterSeconds(recycleTimeSeconds);
                const recycleTimeStr = timeReadable(recycleTimeSeconds);
                const recycleIsToday = recycleCompletion.toDateString() === new Date().toDateString();
                const recycleClockTime = formatCompletionTime(recycleCompletion, !recycleIsToday);
                const recycleText = buildActionTimeText(timeRemainingMode, recycleTimeStr, recycleClockTime);
                recycleHtml = `<span style="color:#4dd0a0; margin-left:12px; font-size:11px;">Est. w/ recycle: ${recycleText}</span>`;
            }
            const progressNote = partialProgressNote(elapsedInCurrentUnit);
            const timeText = buildActionTimeText(timeRemainingMode, timeStr, clockTime);
            this.displayElement.innerHTML = `<span style="display: inline-flex; flex-wrap: nowrap; align-items: baseline; gap: 0.25em;"><span>⏱</span>${matsLabel} ${timeText}${progressNote}</span>${recycleHtml}`;
        } else {
            this.displayElement.innerHTML = '';
        }

        // Line 3: Profit display (async, non-blocking)
        this.updateActionBarProfit(action, remainingQueuedActions, totalTimeSeconds);

        // Line 4: "So far this run" — synchronous, from the item flow recorder's
        // own in-memory ledger, so it draws on the same pass as the time line
        this.updateRunSoFar(action, actionDetails);

        // Reconnect observer to watch for game's updates
        this.reconnectActionNameObserver(actionNameElement);
    }

    /**
     * Reconnect action name observer after making our changes
     * @param {HTMLElement} actionNameElement - Action name element
     */
    reconnectActionNameObserver(actionNameElement) {
        if (!actionNameElement) {
            return;
        }

        if (this.actionNameObserver) {
            this.actionNameObserver();
        }

        this.actionNameObserver = createMutationWatcher(
            actionNameElement,
            () => {
                this.updateDisplay();
            },
            {
                childList: true,
                characterData: true,
                subtree: true,
            }
        );
    }

    /**
     * Build and display enhancing-specific stats in the action bar
     * @param {Object} action - Current action object from dataManager
     * @param {Object} actionDetails - Action details
     * @param {HTMLElement} actionNameElement - Action name DOM element
     * @param {string} displayMode - Display mode ('full', 'compact', 'minimal')
     */
    buildEnhancingDisplay(action, actionDetails, actionNameElement) {
        // Parse primaryItemHash to get item HRID and current enhancement level
        if (!action.primaryItemHash) {
            this.displayElement.innerHTML = '';
            this.clearAppendedStats(actionNameElement);
            return;
        }

        const { itemHrid, level: currentLevel } = this.parseItemHash(action.primaryItemHash);
        if (!itemHrid) {
            this.displayElement.innerHTML = '';
            this.clearAppendedStats(actionNameElement);
            return;
        }

        const targetLevel = action.enhancingMaxLevel || 0;
        const protectFrom = action.enhancingProtectionMinLevel || 0;

        if (targetLevel <= currentLevel) {
            this.displayElement.innerHTML = '';
            this.clearAppendedStats(actionNameElement);
            return;
        }

        // Get predictions from the enhancement calculator
        const predictions = calculateEnhancementPredictions(
            itemHrid,
            currentLevel,
            targetLevel,
            protectFrom,
            this.enhancementRowOptions(action)
        );
        if (!predictions) {
            this.displayElement.innerHTML = '';
            this.clearAppendedStats(actionNameElement);
            return;
        }

        const { expectedAttempts, expectedProtections, perActionTime, successMultiplier } = predictions;

        // Detect Philosopher's Mirror — guarantees success on every attempt
        let protectionItemHrid = null;
        if (action.secondaryItemHash) {
            const { itemHrid: secItemHrid } = this.parseItemHash(action.secondaryItemHash);
            protectionItemHrid = secItemHrid;
        }
        if (!protectionItemHrid && action.enhancingProtectionItemHrid) {
            protectionItemHrid = action.enhancingProtectionItemHrid;
        }
        const usesMirror = protectionItemHrid === PHILOSOPHERS_MIRROR_HRID;
        // The game spends the mirror only from max(1, Protect From) up (measured 2026-12-12). Below that each step is
        // an ordinary attempt with the mirror kept, and a failure there ends the run, so no expected count reaches
        // the target: the line gives the climb if none fail and names where the mirror starts
        const mirrorFrom = Math.max(1, protectFrom);
        const mirrorNotYet = usesMirror && currentLevel < mirrorFrom;
        // A +0 item never runs with a mirror in the slot
        const mirrorNever = usesMirror && currentLevel < 1;

        const effectiveAttempts = usesMirror
            ? mirrorRunSteps({ itemHrid, startLevel: currentLevel, targetLevel, protectFrom }).length
            : expectedAttempts;
        const effectiveProtections = usesMirror ? 0 : expectedProtections;

        // Calculate current level success rate
        const baseRate = currentLevel < BASE_SUCCESS_RATES.length ? BASE_SUCCESS_RATES[currentLevel] : 30;
        const actualSuccessRate = usesMirror && !mirrorNotYet ? 100 : Math.min(100, baseRate * successMultiplier);

        // Determine the material limit. The count itself is not displayed — an enhancing
        // action is always Repeat ∞ in practice — only the time it buys.
        let materialLimit = null;
        let limitingItemHrid = null;
        // A limit that rests on the expected protection draw is not an exact count of actions
        let materialLimitIsEstimated = false;
        // A mirror row whose bag covers the whole climb is ended by its target, which the line must not call materials
        let endsAtTarget = false;

        if (!action.hasMaxCount) {
            // Infinite action — one limit, covering both the per-attempt enhancement costs and
            // the expected protection draw (and the Philosopher's Mirror, spent every attempt).
            // Computing a second protection cap here is what let the action bar and the queue
            // ledger drift; `calculateMaterialLimit` is now the only place that decides.
            const inventory = dataManager.getInventory();
            const inventoryLookup = this.buildInventoryLookup(inventory);
            const limitResult = this.calculateMaterialLimit(actionDetails, inventoryLookup, 0, action);
            if (limitResult) {
                materialLimit = limitResult.maxActions;
                endsAtTarget = limitResult.limitType === null;
                // Extract item HRID from limitType (e.g. "material:/items/foo" → "/items/foo")
                if (limitResult.limitType?.startsWith('material:')) {
                    limitingItemHrid = limitResult.limitType.slice('material:'.length);
                }
                materialLimitIsEstimated = limitResult.isEstimated === true;
            }
        }

        const elapsedInCurrentUnit = dataManager.getElapsedSecondsInCurrentUnit(
            action.id,
            action.currentCount,
            perActionTime
        );
        const materialTime =
            materialLimit !== null ? Math.max(0, materialLimit * perActionTime - elapsedInCurrentUnit) : null;

        // Enhancing is never combat; the width policy is the same one every other action gets
        this.applyActionBarWidth(actionNameElement, false);

        // Build stats line — enhancing is always infinite, so skip queue count display
        const statsToAppend = [];

        if (config.getSetting('actionBar_showActionDuration')) {
            statsToAppend.push(`${perActionTime.toFixed(2)}s/action`);
        }
        statsToAppend.push(`${actualSuccessRate.toFixed(1)}% success`);
        statsToAppend.push(
            mirrorNever
                ? 'a mirror does not run on a +0 item'
                : mirrorNotYet
                  ? `${formatWithSeparator(effectiveAttempts)} to target if none fail · ${
                        mirrorFrom >= targetLevel ? 'mirror never used' : `mirror from +${mirrorFrom}`
                    }`
                  : `~${formatWithSeparator(effectiveAttempts)} to target`
        );

        if (protectFrom > 0 && effectiveProtections > 0) {
            statsToAppend.push(`~${formatWithSeparator(effectiveProtections)} protections`);
        }

        this.appendStatsToActionName(actionNameElement, statsToAppend.join(' · '));

        // Line 2: Time estimate — always material-based for enhancing
        const timeRemainingMode = normalizeTimeRemainingMode(
            config.getSettingValue('actionBar_showTimeRemaining', 'both')
        );
        if (timeRemainingMode !== 'none' && materialTime !== null && materialTime > 0 && isFinite(materialTime)) {
            const timeStr = timeReadable(materialTime);

            const completionTime = dateAfterSeconds(materialTime);

            const now = new Date();
            const isToday = completionTime.toDateString() === now.toDateString();
            const clockTime = formatCompletionTime(completionTime, !isToday);

            const itemIconHtml = this.getItemIconHtml(limitingItemHrid);
            const matsLabel = endsAtTarget ? '' : itemIconHtml ? `${itemIconHtml}:` : 'Mats:';
            const timeText = buildActionTimeText(timeRemainingMode, timeStr, clockTime);
            const labelled = [matsLabel, timeText].filter(Boolean).join(' ');
            this.displayElement.innerHTML = `<span style="display: inline-flex; flex-wrap: nowrap; align-items: baseline; gap: 0.25em;"><span>⏱</span>${labelled} (${materialLimitIsEstimated ? '~' : ''}${formatWithSeparator(materialLimit)} actions)</span>`;
        } else {
            this.displayElement.innerHTML = '';
        }
    }

    /**
     * Calculate time for an enhancing action in the queue
     * Uses enhancement predictions to determine realistic time based on min(queued, expected attempts)
     *
     * What limits an enhancing row is its per-attempt bill: `enhancementCosts` on the item
     * being enhanced, plus the expected protection draw (`getEnhancingProtectionDraw`).
     * `calculateMaterialLimit` and `deductQueueActionMaterials` cost it against both, from the
     * same helper, so nothing that binds here can disagree with what the ledger charges. The
     * item itself is not consumed — it comes back at a new level — so it is not a channel.
     *
     * A protection draw is an expectation, so a figure it bound carries `materialLimitIsEstimated`
     * and is rendered with the `~` marker rather than as an exact count.
     *
     * @param {Object} actionObj - Action object from dataManager
     * @param {Object} actionDetails - Action details
     * @param {Object} inventoryLookup - Inventory lookup maps; read, never mutated
     * @param {Object} [options] - {limitCountedByMaterials} — cap a counted row at what its
     *   per-attempt costs can pay for, the same rule every other action type follows. Off by
     *   default: this helper also answers for a single, unqueued action, where the whole bag
     *   is the right basis and the requested count is what the player asked to run.
     * @returns {Object|null} `{ count, totalTime }`, carrying `limitType`, `limitCount` and
     *   `materialLimitIsEstimated` as well when the cap actually bound, or null if cannot calculate
     */
    calculateEnhancingQueueTime(actionObj, actionDetails, inventoryLookup, options = {}) {
        if (!actionObj.primaryItemHash) return null;

        const { itemHrid, level: currentLevel } = this.parseItemHash(actionObj.primaryItemHash);
        if (!itemHrid) return null;

        const targetLevel = actionObj.enhancingMaxLevel || 0;
        const protectFrom = actionObj.enhancingProtectionMinLevel || 0;

        if (targetLevel <= currentLevel) return null;

        const predictions = calculateEnhancementPredictions(itemHrid, currentLevel, targetLevel, protectFrom, {
            ...this.enhancementRowOptions(actionObj),
            withAttemptsWithin: true,
        });
        if (!predictions || predictions.expectedAttempts <= 0) return null;

        const perActionTime = predictions.perActionTime;

        // With a Philosopher's Mirror in the slot the climb is one action per level, and none at all at +0
        let usesMirror = false;
        if (actionObj.secondaryItemHash) {
            const { itemHrid: secItemHrid } = this.parseItemHash(actionObj.secondaryItemHash);
            if (secItemHrid === '/items/philosophers_mirror') usesMirror = true;
        }
        if (!usesMirror && actionObj.enhancingProtectionItemHrid === '/items/philosophers_mirror') {
            usesMirror = true;
        }

        // A row's figure and the time built on it, capped by materials where the caller asked
        // for it. `elapsed` belongs to the attempt already running, so it is subtracted after
        // the cap rather than scaled with it.
        //
        // `bagLimit` is the uncounted shape's equivalent of `cap`: a Repeat ∞ row is never
        // handed a request to cap, its figure *is* the material limit, and when that limit is
        // what stopped it the row has a channel to name just like a capped counted one. Without
        // it the row drew a bare `[time]` and said nothing about the materials that bound it.
        const settle = (rawCount, estimatedFromLimit = false, bagLimit = null, averageWithin = null) => {
            let finalCount = Number.isFinite(rawCount) ? Math.max(0, rawCount) : 0;
            let cap = null;
            if (options.limitCountedByMaterials && actionObj.hasMaxCount) {
                // Ceil, because an expected-attempts count is fractional and the shared helper
                // answers in whole actions: the cap must bind on 10 available against an
                // expected 10.4, and must not round 10.4 down to 10 when nothing binds.
                const capped = this.capCountedRequestByMaterials(
                    Math.ceil(finalCount),
                    actionDetails,
                    inventoryLookup,
                    actionObj
                );
                if (capped.limitType !== null) {
                    finalCount = capped.count;
                    cap = capped;
                }
            }
            const typicalCount = finalCount;
            if (averageWithin) finalCount = Math.min(finalCount, averageWithin(Math.min(queuedActions, paidCount)));
            const elapsed = dataManager.getElapsedSecondsInCurrentUnit(
                actionObj.id,
                actionObj.currentCount,
                perActionTime
            );
            const totalTime = Math.max(0, finalCount * perActionTime - elapsed);
            if (!cap) {
                // The bag is what stopped an uncounted row only when the row ran all the way
                // into it. A row that reaches its target level first is bounded by the
                // enhancement, not by a material channel, and must not be labelled as if it
                // were — the same rule the counted branch follows through `cap.limitType`.
                if (bagLimit?.limitType && Number.isFinite(bagLimit.count) && typicalCount >= bagLimit.count) {
                    return {
                        count: finalCount,
                        limitCount: bagLimit.count,
                        totalTime,
                        limitType: bagLimit.limitType,
                        materialLimitIsEstimated: estimatedFromLimit,
                    };
                }
                // An uncapped row can still rest on an estimate: an uncounted row's figure comes
                // from the material limit directly, and that limit counts the protection draw.
                return estimatedFromLimit
                    ? { count: finalCount, totalTime, materialLimitIsEstimated: true }
                    : { count: finalCount, totalTime };
            }
            return {
                count: finalCount,
                limitCount: cap.count,
                totalTime,
                limitType: cap.limitType,
                materialLimitIsEstimated: cap.isEstimated || estimatedFromLimit,
            };
        };

        // An uncounted row's figure is the material limit itself; a counted one asks for what
        // the player typed and `settle` caps it. The mirror path takes the same two steps, so
        // a "Repeat ∞" mirror row is bounded by its bill the way every other row is.
        let queuedActions;
        let estimatedFromLimit = false;
        let bagLimit = null;
        if (actionObj.hasMaxCount) {
            queuedActions = actionObj.maxCount - actionObj.currentCount;
        } else {
            const limitResult = this.calculateMaterialLimit(actionDetails, inventoryLookup, 0, actionObj);
            queuedActions = limitResult?.maxActions ?? Infinity;
            estimatedFromLimit = limitResult?.isEstimated === true;
            if (limitResult?.limitType) {
                bagLimit = { count: limitResult.maxActions, limitType: limitResult.limitType };
            }
        }

        // The most attempts the row can take if luck is against it, which its average says nothing about: what was
        // asked for, or what the materials pay for. A limit resting on expected protection draws is no such bound
        let longestCount = queuedActions;
        let paidCount = Infinity;
        if (actionObj.hasMaxCount && options.limitCountedByMaterials) {
            const paid = this.capCountedRequestByMaterials(queuedActions, actionDetails, inventoryLookup, actionObj);
            if (paid.limitType !== null) {
                paidCount = paid.count;
                if (!paid.isEstimated) longestCount = paid.count;
            }
        } else if (!actionObj.hasMaxCount && estimatedFromLimit) {
            longestCount = Infinity;
        }

        if (usesMirror) {
            // A +0 row never runs. It names the mirror as what stops it, counted or not, so the queue total and the
            // activity page do not take the zero for an answer that could not be worked out
            if (currentLevel < 1) return { count: 0, totalTime: 0, limitType: 'mirror', limitCount: 0 };

            // A mirror guarantees the attempt, so exactly one attempt per level remains
            const actions = mirrorRunSteps({
                itemHrid,
                startLevel: currentLevel,
                targetLevel,
                protectFrom,
                maxActions: queuedActions,
            }).length;
            return settle(actions, estimatedFromLimit, bagLimit);
        }

        // The unrounded expectation: the whole-number one is for display, and on a short climb it is up to 13% off
        const expectedAttempts = predictions.expectedAttemptsExact ?? predictions.expectedAttempts;
        const realisticActions =
            queuedActions === Infinity ? expectedAttempts : Math.min(queuedActions, expectedAttempts);
        // The run stops at the target or at the last attempt it may make, whichever comes first, so its average is
        // below both: the smaller of the two read up to 1.75 times too long. The smaller one still picks the label
        const averageWithin = (most) => predictions.expectedAttemptsWithin?.(most) ?? Infinity;

        const settled = settle(realisticActions, estimatedFromLimit, bagLimit, averageWithin);
        if (!(longestCount > settled.count)) return settled;
        return { ...settled, longestSeconds: settled.totalTime + (longestCount - settled.count) * perActionTime };
    }

    parseActionNameFromDom(actionNameText) {
        // Strip ALL trailing parentheses groups (e.g., "(T3) (Party)" or "(50)")
        // This handles combat tiers and party indicators: "Infernal Abyss (T3) (Party)" → "Infernal Abyss"
        const actionNameMatch = actionNameText.match(/^(.+?)(?:\s*\([^)]+\))*$/);
        const fullNameFromDom = actionNameMatch ? actionNameMatch[1].trim() : actionNameText;

        if (fullNameFromDom.includes(':')) {
            const parts = fullNameFromDom.split(':');
            return {
                actionNameFromDom: parts[0].trim(),
                itemNameFromDom: parts.slice(1).join(':').trim(),
            };
        }

        return {
            actionNameFromDom: fullNameFromDom,
            itemNameFromDom: null,
        };
    }

    buildItemHridFromName(itemName) {
        return `/items/${itemName
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, '')
            .replace(/\s+/g, '_')}`;
    }

    /**
     * Parse primaryItemHash to extract item HRID and enhancement level
     * Handles both formats:
     *   "/item_locations/inventory::/items/cheese_sword::1" (3 parts)
     *   "161296::/item_locations/inventory::/items/cheese_sword::5" (4 parts)
     * @param {string} hash - primaryItemHash string
     * @returns {Object} {itemHrid, level} or {itemHrid: null, level: 0} on failure
     */
    parseItemHash(hash) {
        try {
            const parts = hash.split('::');

            // Find the part that starts with /items/
            const itemHrid = parts.find((part) => part.startsWith('/items/')) || null;

            // Level is the last part if it's numeric (not a path)
            let level = 0;
            const lastPart = parts[parts.length - 1];
            if (lastPart && !lastPart.startsWith('/')) {
                const parsed = parseInt(lastPart, 10);
                if (!isNaN(parsed)) {
                    level = parsed;
                }
            }

            return { itemHrid, level };
        } catch {
            return { itemHrid: null, level: 0 };
        }
    }

    /**
     * Apply the action bar's width policy.
     *
     * Kept apart from the time display because the two need different things:
     * the display must know exactly which action is running, while the width
     * only needs to know whether it is a fight. A labyrinth room's header reads
     * "Labyrinth - Mimic Lv.252", which never equals any action's name, so the
     * lookup driving the display finds nothing there — and while the width rode
     * on that lookup, entering the labyrinth left the bar at whatever width the
     * previous action had set, until a redraw dropped it to the game's narrow
     * default with nothing left to put it back.
     *
     * @param {HTMLElement} actionNameElement - The header's action name element
     * @param {boolean} isCombat - Combat leaves the name element alone so the
     *   game's own HP/MP bars size themselves; only the parents are opened up
     */
    applyActionBarWidth(actionNameElement, isCombat) {
        if (!actionNameElement) return;
        const compact = config.getSetting('actionBar_compactWidth') || isMobileMode();
        const parent1 = actionNameElement.parentElement;
        const parent2 = parent1?.parentElement;
        const SIZING = ['overflow', 'text-overflow', 'white-space', 'max-width', 'width', 'min-width'];
        pruneWidthEdits();

        if (compact && isCombat) {
            // Hand the whole column back to the game: whatever this module set goes back to what was
            // there before, and nothing the game wrote is cleared
            restoreSizing(actionNameElement, SIZING);
            let parent = parent1;
            for (let levels = 0; parent && levels < 5; levels++) {
                restoreSizing(parent, SIZING);
                parent = parent.parentElement;
            }
            return;
        }

        if (compact) {
            setSizing(actionNameElement, 'max-width', '800px');
            setSizing(actionNameElement, 'overflow', 'hidden');
            setSizing(actionNameElement, 'text-overflow', 'clip');
            setSizing(actionNameElement, 'white-space', 'nowrap');
            restoreSizing(actionNameElement, ['width']);
            for (const parent of [parent1, parent2]) {
                if (parent) restoreSizing(parent, ['max-width', 'width', 'overflow']);
            }
            return;
        }

        if (isCombat) {
            restoreSizing(actionNameElement, SIZING);
        } else {
            setSizing(actionNameElement, 'overflow', 'visible');
            setSizing(actionNameElement, 'text-overflow', 'clip');
            setSizing(actionNameElement, 'white-space', 'nowrap');
            setSizing(actionNameElement, 'max-width', 'none');
            setSizing(actionNameElement, 'width', 'auto');
        }
        for (const parent of [parent1, parent2]) {
            if (!parent) continue;
            setSizing(parent, 'max-width', 'none');
            setSizing(parent, 'width', 'auto');
            setSizing(parent, 'overflow', 'visible');
        }
    }

    /**
     * Give back every inline size this module put on the header, as it was before. Called when the
     * bar or the whole feature is switched off, and when the character changes.
     */
    restoreActionBarWidth() {
        restoreAllSizing();
    }

    /**
     * Whether an action's item hash is the item a header or queue row names. An enhanced item is
     * named with its level ("Enhancer Bottoms +12"), which is neither part of the item's name nor of
     * its hrid: the level is compared with the hash's own.
     * @param {string} hash - The action's primaryItemHash
     * @param {string} label - The item part of the header or row text
     * @param {(name: string) => string} toHrid - The caller's name-to-hrid guess, the fallback
     * @returns {boolean}
     */
    hashNamesItem(hash, label, toHrid) {
        const { itemHrid, level } = this.parseItemHash(hash);
        const leveled = /^(.+?)\s*\+(\d+)$/.exec(label);
        if (leveled && Number(leveled[2]) !== level) return false;
        const name = leveled ? leveled[1] : label;
        if (itemHrid && dataManager.getItemDetails(itemHrid)?.name === name) return true;
        return hash.includes(toHrid(name));
    }

    matchCurrentActionFromText(currentActions, actionNameText) {
        const { actionNameFromDom, itemNameFromDom } = this.parseActionNameFromDom(actionNameText);
        const itemHridFromDom = this.buildItemHridFromName(itemNameFromDom || actionNameFromDom);

        return currentActions.find((currentAction) => {
            const actionDetails = dataManager.getActionDetails(currentAction.actionHrid);
            if (!actionDetails) {
                return false;
            }

            // Enhancing actions: DOM shows item name (e.g. "Cheese Sword +1"), not "Enhance: ..."
            // Match by checking if the action is enhancing and primaryItemHash contains the base item
            if (actionDetails.type === '/action_types/enhancing' && currentAction.primaryItemHash) {
                // Strip enhancement level suffix (e.g. "Cheese Sword +1" → "Cheese Sword")
                const baseItemName = actionNameFromDom.replace(/\s*\+\d+$/, '');
                const baseItemHrid = this.buildItemHridFromName(baseItemName);
                if (currentAction.primaryItemHash.includes(baseItemHrid)) {
                    return true;
                }
            }

            const outputItems = actionDetails.outputItems || [];
            const dropTable = actionDetails.dropTable || [];
            const matchesOutput = outputItems.some((item) => item.itemHrid === itemHridFromDom);
            const matchesDrop = dropTable.some((drop) => drop.itemHrid === itemHridFromDom);
            const matchesName =
                actionDetails.name === actionNameFromDom ||
                (actionNameFromDom.includes('★') && actionDetails.name === actionNameFromDom.replace(/\s*★/, ' (R)')) ||
                (actionNameFromDom.includes('(R)') &&
                    actionDetails.name === actionNameFromDom.replace(/\s*\(R\)/, ' ★'));

            if (!matchesName && !matchesOutput && !matchesDrop) {
                return false;
            }

            if (itemNameFromDom && currentAction.primaryItemHash) {
                return this.hashNamesItem(currentAction.primaryItemHash, itemNameFromDom, (name) =>
                    this.buildItemHridFromName(name)
                );
            }

            return true;
        });
    }

    scheduleUpdateRetry(attempt = 0) {
        if (this.retryUpdateTimeout || attempt >= 3) {
            return;
        }

        const delays = [150, 300, 500];
        // Released when it fires, so spent retries do not accumulate in the registry
        let releaseTimeout = null;
        this.retryUpdateTimeout = setTimeout(() => {
            this.retryUpdateTimeout = null;
            releaseTimeout?.();
            this.updateDisplay();
            if (!this.displayElement || !this.displayElement.innerHTML) {
                this.scheduleUpdateRetry(attempt + 1);
            }
        }, delays[attempt]);
        releaseTimeout = this.barCleanupRegistry.registerTimeout(this.retryUpdateTimeout);
    }

    /**
     * Get clean action name from element, stripping any stats we appended
     * @param {HTMLElement} actionNameElement - Action name element
     * @returns {string} Clean action name text
     */
    getCleanActionName(actionNameElement) {
        // Walk direct children to join their text with spaces, preserving word boundaries
        // that textContent would collapse (e.g. <span>Dragon</span><span>Fruit</span> → "Dragon Fruit")
        //
        // Every annotation is skipped, not just this feature's own. The row is
        // shared: the battle counter appends "· Attempt #3", the labyrinth
        // readouts append "[Clear ~85%]". Folding those into the name stops it
        // matching any action in the queue, and the failed match takes the
        // width override down with it — the action bar reverts to the game's
        // narrow default for as long as an annotation happens to be showing.
        const parts = [];
        for (const node of actionNameElement.childNodes) {
            if (node.nodeType === 1 && isScriptAnnotation(node)) continue;
            const text = node.textContent.trim();
            if (text) parts.push(text);
        }
        return parts.join(' ').replace(/\s+/g, ' ').trim();
    }

    /**
     * Clear any stats we previously appended to action name, and the hover text that repeats them
     * @param {HTMLElement} actionNameElement - Action name element
     */
    clearAppendedStats(actionNameElement) {
        if (!actionNameElement) return;
        if (this._actionNameTitle && actionNameElement.getAttribute('title') === this._actionNameTitle) {
            actionNameElement.removeAttribute('title');
        }
        this._actionNameTitle = null;
        const markerSpan = actionNameElement.querySelector('.mwi-appended-stats');
        if (markerSpan) {
            markerSpan.remove();
        }
    }

    /**
     * Append stats to game's action name element
     * @param {HTMLElement} actionNameElement - Action name element
     * @param {string} statsText - Stats text to append
     */
    appendStatsToActionName(actionNameElement, statsText) {
        // Clear any previous appended stats
        this.clearAppendedStats(actionNameElement);

        // Get clean action name before appending stats
        const cleanActionName = this.getCleanActionName(actionNameElement);

        // Create marker span for our additions
        const statsSpan = document.createElement('span');
        statsSpan.className = 'mwi-appended-stats';

        // Check compact width toggle
        const compactWidth = config.getSetting('actionBar_compactWidth') || isMobileMode();

        if (compactWidth) {
            // COMPACT MODE: Truncate stats if too long
            statsSpan.style.cssText = `
                color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                display: inline-block;
                max-width: 400px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                vertical-align: bottom;
            `;
            // Set full text as tooltip on both stats span and parent element
            const fullText = cleanActionName + ' ' + statsText;
            statsSpan.setAttribute('title', fullText);
            actionNameElement.setAttribute('title', fullText);
            this._actionNameTitle = fullText;
        } else {
            // FULL WIDTH and MINIMAL modes: Show all stats
            statsSpan.style.cssText = `color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});`;
            // Remove tooltip in full width mode
            actionNameElement.removeAttribute('title');
        }

        statsSpan.textContent = ' ' + statsText;

        // Append to action name element
        actionNameElement.appendChild(statsSpan);
    }

    /**
     * Calculate action time for a given action
     * @param {Object} actionDetails - Action details from data manager
     * @param {string} actionHrid - Action HRID for task detection (optional)
     * @param {Object|null} [actionObj] - The queued action; an alchemy action's level efficiency
     *   is measured against the item it alchemizes, which only its primaryItemHash names
     * @param {{equipment?: Map, drinks?: Array}|null} [actionContext] - An explicit equipment and
     *   drinks context (a panel's resolved one); worn gear and the resolved drinks when omitted
     * @returns {Object} {actionTime, totalEfficiency} or null if calculation fails
     */
    calculateActionTime(actionDetails, actionHrid = null, actionObj = null, actionContext = null) {
        const skills = dataManager.getSkills();
        // A queued action runs with the loadout it was queued under, not the per-skill default
        // loadout and not necessarily what is worn now; an explicit context still wins
        const context = actionContext ?? this.queuedActionContext(actionDetails, actionObj);
        const equipment = context?.equipment ?? dataManager.getEquipment();
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
        actionContext = context;

        // Use shared calculator with same parameters as main display
        return calculateActionStats(actionDetails, {
            skills,
            equipment,
            itemDetailMap,
            actionHrid, // Pass action HRID for task detection
            includeCommunityBuff: true,
            includeBreakdown: false,
            actionContext,
            levelRequirementOverride: this.alchemyLevelRequirement(actionDetails, actionObj, itemDetailMap),
        });
    }

    /**
     * The gear and drinks a queued action runs with: its own characterLoadoutID (a saved
     * loadout, or 0 for the gear worn now). Null for an action that carries no loadout id, so
     * callers keep the per-skill resolution they always had.
     * @param {Object} actionDetails - Action details
     * @param {Object|null} actionObj - The queued action
     * @returns {{equipment: Map, drinks: Array}|null}
     */
    queuedActionContext(actionDetails, actionObj) {
        if (!actionDetails?.type || typeof actionObj?.characterLoadoutID !== 'number') return null;
        return resolveLoadoutContext(actionDetails.type, actionObj.characterLoadoutID, {
            running: this.isRunningAction(actionObj),
        });
    }

    /**
     * Whether this queue entry is the action the game is running now (not one queued behind it).
     * @param {Object|null} actionObj - A queue entry
     * @returns {boolean}
     */
    isRunningAction(actionObj) {
        if (!actionObj) return false;
        const running = runningAction(dataManager.getCurrentActions?.() || []);
        if (!running) return false;
        return running === actionObj || (running.id !== undefined && running.id === actionObj.id);
    }

    /**
     * The gear a queued enhancing row is predicted with. A queued row under a saved loadout is
     * timed and rolled on that loadout's detected stats; a row queued on "No Loadout" (id 0), and
     * the row running now (the server runs it on the gear worn now, whatever loadout it started
     * under), keep the live buff maps as their time base. A row with no loadout id keeps the
     * per-skill default it always had.
     * @param {Object|null} actionObj - The queued action
     * @returns {{actionContext?: Object, timeFromContext?: boolean}} Options for
     *   `calculateEnhancementPredictions`
     */
    enhancementRowOptions(actionObj) {
        const id = actionObj?.characterLoadoutID;
        if (typeof id !== 'number' || !Number.isFinite(id)) return {};
        const running = this.isRunningAction(actionObj);
        return {
            actionContext: resolveLoadoutContext('/action_types/enhancing', id, { running }),
            timeFromContext: id > 0 && !running,
        };
    }

    /**
     * The level an alchemy action's level efficiency is measured from: the alchemized item's
     * level, not the action's own requirement (1 for every alchemy action). The action bar and
     * the alchemy profit calculator both measure it this way; a queued row that did not would
     * credit an alchemist the whole of their level as efficiency.
     * @param {Object} actionDetails - Action details
     * @param {Object|null} actionObj - The queued action, carrying primaryItemHash
     * @param {Object} [itemDetailMap] - Item details by hrid
     * @returns {number|undefined} The item level, or undefined for anything else
     */
    alchemyLevelRequirement(actionDetails, actionObj, itemDetailMap = null) {
        return sharedAlchemyLevelRequirement(actionDetails, actionObj, itemDetailMap, (hrid) =>
            dataManager.getItemDetails(hrid)
        );
    }

    /**
     * Build an inline SVG icon HTML string for an item HRID.
     * Returns an empty string if the sprite URL cannot be found or no HRID given.
     * @param {string|null} itemHrid - e.g. "/items/mirror_of_protection"
     * @returns {string} HTML string with an inline <svg> element, or ''
     */
    getItemIconHtml(itemHrid) {
        if (!itemHrid) return '';
        const spriteEl = document.querySelector('use[href*="items_sprite"]');
        if (!spriteEl) return '';
        const spriteUrl = spriteEl.getAttribute('href')?.split('#')[0];
        if (!spriteUrl) return '';
        const symbolId = itemHrid.replace('/items/', '');
        return `<svg width="16" height="16" style="vertical-align: middle; margin: 0 1px;"><use href="${spriteUrl}#${symbolId}"></use></svg>`;
    }

    /**
     * Build inventory lookup maps for fast material queries
     * @param {Array} inventory - Character inventory items
     * @returns {Object} Lookup maps by HRID and enhancement
     */
    buildInventoryLookup(inventory) {
        const byHrid = {};
        const byEnhancedKey = {};

        // Provenance: item hrids whose balance has an estimated component, credited from
        // an earlier row's expected yield rather than counted in the bag. A figure resting
        // on one of these has to say so; a figure resting only on stock in hand must not.
        const estimatedHrids = new Set();

        if (!Array.isArray(inventory)) {
            return { byHrid, byEnhancedKey, estimatedHrids };
        }

        for (const item of inventory) {
            if (item.itemLocationHrid !== '/item_locations/inventory') {
                continue;
            }

            const count = item.count || 0;
            if (!count) {
                continue;
            }

            byHrid[item.itemHrid] = (byHrid[item.itemHrid] || 0) + count;

            const enhancementLevel = item.enhancementLevel || 0;
            const enhancedKey = `${item.itemHrid}::${enhancementLevel}`;
            byEnhancedKey[enhancedKey] = (byEnhancedKey[enhancedKey] || 0) + count;
        }

        return { byHrid, byEnhancedKey, estimatedHrids };
    }

    /**
     * The protection item one attempt of an enhancing row draws, and how much of it.
     *
     * A protection item is not a flat per-attempt cost like `enhancementCosts`: it is spent
     * only on an attempt that fails, so what an attempt costs is an expectation. The
     * enhancement prediction already produces one for the whole start→target climb —
     * `expectedProtections`, the Markov expectation of failures at or above the protect
     * level — and dividing it by `expectedAttempts` gives the per-attempt draw. Deriving a
     * second estimate here would let the two drift.
     *
     * `calculateMaterialLimit` and `deductQueueActionMaterials` both read this one helper, so
     * the count a row is displayed for and the count the ledger charges it cannot disagree.
     * That mutual dependence is the whole reason protections were left out until now: a limit
     * that counted them against a ledger that did not would contradict itself.
     *
     * The Philosopher's Mirror is the exception. It replaces the item's enhancement costs rather
     * than adding to them, so both readers take its bill step by step from
     * {@link getMirrorRowSteps} instead of from `perAction`.
     *
     * @param {Object} actionDetails - Action detail object for the row
     * @param {Object} actionObj - Character action object (carries the item hashes and the
     *      protection configuration)
     * @returns {{itemHrid: string, perAction: number, isEstimated: boolean}|null} The draw,
     *      or null when no protection is configured — in which case nothing about the row
     *      changes. `perAction` is 0 for a protection that is configured but cannot be
     *      quantified: it caps nothing, and `isEstimated` says the figure is not a promise.
     */
    getEnhancingProtectionDraw(actionDetails, actionObj) {
        if (actionDetails?.type !== '/action_types/enhancing') return null;
        if (!actionObj?.primaryItemHash) return null;

        // The secondary slot is where the game puts the item actually loaded into the action;
        // `enhancingProtectionItemHrid` is the configured fallback. Same precedence the action
        // bar's own enhancing readout uses.
        let protectionItemHrid = null;
        // The enhancement level of the stack the game spends from; an item the config names
        // without a hash is the +0 stack
        let protectionStackLevel = 0;
        if (actionObj.secondaryItemHash) {
            const parsed = this.parseItemHash(actionObj.secondaryItemHash);
            protectionItemHrid = parsed.itemHrid;
            protectionStackLevel = protectionItemHrid ? parsed.level : 0;
        }
        if (!protectionItemHrid) {
            protectionItemHrid = actionObj.enhancingProtectionItemHrid || null;
            protectionStackLevel = 0;
        }
        // No protection configured — every figure stays exactly what it was
        if (!protectionItemHrid) return null;

        if (protectionItemHrid === PHILOSOPHERS_MIRROR_HRID) {
            return { itemHrid: protectionItemHrid, perAction: 1, isEstimated: false, isPhilosophersMirror: true };
        }

        // A protection item the client data does not know is not evidence of unlimited
        // protection, and capping the row at zero over it would be worse still. It caps
        // nothing and marks the figure instead, so the row never reads as an exact promise.
        const unquantified = { itemHrid: protectionItemHrid, perAction: 0, isEstimated: true };
        if (!config.getSetting('actionPanel_enhanceMatLimitProtections')) return null;
        if (!dataManager.getItemDetails(protectionItemHrid)) return unquantified;

        const { itemHrid, level: currentLevel } = this.parseItemHash(actionObj.primaryItemHash);
        const targetLevel = actionObj.enhancingMaxLevel || 0;
        const protectFrom = actionObj.enhancingProtectionMinLevel || 0;
        if (!itemHrid || targetLevel <= currentLevel) return unquantified;

        // Protection is configured but never reached on this climb: genuinely zero draws, not
        // an unknown one, so the row is exactly what it was without protection.
        // Below +2 the game never protects (Protect From 0 or 1 is kept as typed but does nothing)
        if (protectFrom < 2 || protectFrom >= targetLevel) return null;

        const predictions = calculateEnhancementPredictions(
            itemHrid,
            currentLevel,
            targetLevel,
            protectFrom,
            this.enhancementRowOptions(actionObj)
        );
        // The unrounded expectations: 1.4 protections read as 1, or 0.4 as none, moved the draw by up to half
        const attempts = predictions?.expectedAttemptsExact ?? predictions?.expectedAttempts;
        const protections = predictions?.expectedProtectionsExact ?? predictions?.expectedProtections;
        if (!Number.isFinite(attempts) || attempts <= 0) return unquantified;
        if (!Number.isFinite(protections) || protections <= 0) return unquantified;

        const perAction = protections / attempts;
        if (!Number.isFinite(perAction) || perAction <= 0) return unquantified;
        // The item protecting itself: the game spends one stack of it, the copy on the bench is
        // not in play, and the keep-N setting holds copies back. Any other protection item is
        // counted as it always was
        if (protectionItemHrid === itemHrid) {
            const enabled = config.getSetting('enhanceSim_protectFromStock') === true;
            const reserve = enabled
                ? Math.max(0, Math.floor(Number(config.getSettingValue('enhanceSim_protectStockReserve', 2)) || 0))
                : 0;
            return {
                itemHrid: protectionItemHrid,
                perAction,
                isEstimated: true,
                selfStack: {
                    level: protectionStackLevel,
                    benchCopies: currentLevel === protectionStackLevel ? 1 : 0,
                    reserve,
                },
            };
        }
        return { itemHrid: protectionItemHrid, perAction, isEstimated: true, stackLevel: protectionStackLevel };
    }

    /**
     * The steps of a Philosopher's Mirror row the bag pays for, by the rule in {@link mirrorRunSteps}. An ordinary
     * step also needs a copy one level lower in the bag, which it does not spend.
     *
     * @param {Object} actionObj - Character action object
     * @param {Object} byEnhancedKey - Stock by `hrid::level`; read, never mutated
     * @returns {{steps: Array<Array<{itemHrid: string, level: number, count: number}>>, shortOf: string|null}} One
     *   bill per step from the current level, and the item that stops the row before its target (null for none,
     *   and for a +0 item, which no purchase would get running)
     */
    getMirrorRowSteps(actionObj, byEnhancedKey) {
        const { itemHrid, level: currentLevel } = this.parseItemHash(actionObj.primaryItemHash);
        // The copy on the bench is not spare
        const left = { [`${itemHrid}::${currentLevel}`]: (byEnhancedKey[`${itemHrid}::${currentLevel}`] || 0) - 1 };
        const stock = (part) => {
            const key = `${part.itemHrid}::${part.level}`;
            left[key] ??= byEnhancedKey[key] || 0;
            return key;
        };
        const steps = [];
        for (const step of mirrorRunSteps({
            itemHrid,
            itemDetails: dataManager.getItemDetails(itemHrid),
            startLevel: currentLevel,
            targetLevel: actionObj.enhancingMaxLevel || 0,
            protectFrom: actionObj.enhancingProtectionMinLevel || 0,
        })) {
            if (step.hold && left[stock(step.hold)] < 1) return { steps, shortOf: step.hold.itemHrid };
            for (const part of step.spend) {
                const key = stock(part);
                if (left[key] < part.count) return { steps, shortOf: part.itemHrid };
                left[key] -= part.count;
            }
            steps.push(step.spend);
        }
        return { steps, shortOf: null };
    }

    /**
     * Calculate maximum actions possible based on inventory materials
     * @param {Object} actionDetails - Action detail object
     * @param {Object|Array} inventoryLookup - Inventory lookup maps or raw inventory array
     * @param {number} artisanBonus - Artisan material reduction (0-1 decimal)
     * @param {Object} actionObj - Character action object (for primaryItemHash)
     * @param {Object} [options] - Rules
     * @param {boolean} [options.countSelfReturns=true] - Whether a transmute's expected
     *   self-returns stretch its input into more attempts. The action bar passes false: it shows
     *   the input-count floor and states the self-return estimate on its own line.
     * @param {boolean} [options.ignoreCatalyst=false] - Leave the catalyst out of the limit, for the
     *   queue's catalyst estimate: a row capped by the catalysts it holds can never show a shortage
     * @returns {Object|null} {maxActions: number, limitType: string, isEstimated: boolean} or null if unlimited
     */
    calculateMaterialLimit(actionDetails, inventoryLookup, artisanBonus, actionObj = null, options = {}) {
        const { countSelfReturns = true, ignoreCatalyst = false } = options;
        if (!actionDetails || !inventoryLookup) {
            return null;
        }

        // Materials are consumed per queued action. Efficiency only affects time, not materials.

        const lookup = Array.isArray(inventoryLookup) ? this.buildInventoryLookup(inventoryLookup) : inventoryLookup;
        const byHrid = lookup?.byHrid || {};
        const byEnhancedKey = lookup?.byEnhancedKey || {};

        // A limit is an estimate when any channel it is costed against carries credited
        // expected yield — not only the binding one. An estimate that turns out low could
        // bind after all, so the answer is only as certain as its weakest input.
        const estimatedHrids = lookup?.estimatedHrids;
        let usedEstimate = false;
        const noteProvenance = (itemHrid) => {
            if (estimatedHrids?.has(itemHrid)) usedEstimate = true;
        };

        // Check for primaryItemHash (ONLY for Alchemy actions: Coinify, Decompose, Transmute)
        // Crafting actions also have primaryItemHash but should use the standard input/upgrade logic
        // Format: "characterID::itemLocation::itemHrid::enhancementLevel"
        const isEnhancingAction = actionDetails.type === '/action_types/enhancing';
        if (isEnhancingAction && actionObj && actionObj.primaryItemHash) {
            const { itemHrid, level: benchLevel } = this.parseItemHash(actionObj.primaryItemHash);
            if (itemHrid) {
                const itemData = dataManager.getItemDetails(itemHrid);
                const costs = itemData?.enhancementCosts;
                let minLimit = Infinity;
                let limitingType = 'unknown';

                // The protection channel. `deductQueueActionMaterials` spends the same draw
                // from the same helper, so what binds here is also what is charged.
                const protection = this.getEnhancingProtectionDraw(actionDetails, actionObj);
                if (protection?.isPhilosophersMirror) {
                    const { steps, shortOf } = this.getMirrorRowSteps(actionObj, byEnhancedKey);
                    noteProvenance(protection.itemHrid);
                    // Null when the bag covers the whole climb: the target ends the row, not a material
                    const limitType = shortOf === '/items/coin' ? 'gold' : shortOf ? `material:${shortOf}` : null;
                    return { maxActions: steps.length, limitType, isEstimated: usedEstimate };
                }
                const protectionLevel = protection?.selfStack?.level ?? protection?.stackLevel ?? 0;

                if (Array.isArray(costs) && costs.length > 0) {
                    for (const cost of costs) {
                        noteProvenance(cost.itemHrid);
                        // The game spends the +0 stack of a cost (a grandmaster charm takes +0 trainee charms),
                        // so enhanced copies buy nothing. A trainee charm costs itself: the bench copy is not spare,
                        const benchCopies = cost.itemHrid === itemHrid && benchLevel === 0 ? 1 : 0;
                        const available = Math.max(0, (byEnhancedKey[`${cost.itemHrid}::0`] || 0) - benchCopies);
                        // and one that protects itself spends the same stack twice over
                        const alsoProtects = protection?.itemHrid === cost.itemHrid && protectionLevel === 0;
                        const perAttempt = cost.count + (alsoProtects ? protection.perAction : 0);
                        const maxFromThis = Math.floor(available / perAttempt);
                        if (maxFromThis < minLimit) {
                            minLimit = maxFromThis;
                            limitingType = cost.itemHrid.includes('coin') ? 'gold' : `material:${cost.itemHrid}`;
                        }
                    }
                }

                if (protection?.isEstimated) {
                    // Sticky even when protections are not what binds: a draw that turns out
                    // heavier than expected could bind after all.
                    usedEstimate = true;
                }
                if (protection && protection.perAction > 0) {
                    noteProvenance(protection.itemHrid);
                    let availableProtections = byHrid[protection.itemHrid] || 0;
                    if (!protection.selfStack && typeof protection.stackLevel === 'number') {
                        // The game spends the exact stack the secondary slot names (hrid and
                        // level), not copies at other levels; the ledger spends the same key
                        availableProtections = byEnhancedKey[`${protection.itemHrid}::${protection.stackLevel}`] || 0;
                    }
                    if (protection.selfStack) {
                        // Only the stack the run draws from, less the copy on the bench and the
                        // copies the player keeps back
                        const { level, benchCopies, reserve } = protection.selfStack;
                        const stack = byEnhancedKey[`${protection.itemHrid}::${level}`] || 0;
                        availableProtections = Math.max(0, stack - benchCopies - reserve);
                    }
                    const maxFromProtection = Math.floor(availableProtections / protection.perAction);
                    if (maxFromProtection < minLimit) {
                        minLimit = maxFromProtection;
                        limitingType = `material:${protection.itemHrid}`;
                    }
                }

                if (minLimit !== Infinity) {
                    return { maxActions: minLimit, limitType: limitingType, isEstimated: usedEstimate };
                }
            }
        }

        const isAlchemyAction = actionDetails.type === '/action_types/alchemy';
        if (isAlchemyAction && actionObj && actionObj.primaryItemHash) {
            const { itemHrid: alchItemHrid, level: enhancementLevel } = this.parseItemHash(actionObj.primaryItemHash);
            if (alchItemHrid) {
                let minLimit = Infinity;
                let limitType = 'unknown';

                noteProvenance(alchItemHrid);
                const enhancedKey = `${alchItemHrid}::${enhancementLevel}`;
                const availableCount = byEnhancedKey[enhancedKey] || 0;
                const alchItemDetails = dataManager.getItemDetails(alchItemHrid);
                // Net of self-returns: a transmute that hands its own input back keeps going on
                // the returned copies until the stack runs dry, so the stack buys more attempts
                // than it holds (five capes lasted twenty attempts live). An expected figure.
                const inputPerAction = countSelfReturns
                    ? this.getAlchemyNetInputPerAction(actionDetails, alchItemDetails, actionObj)
                    : { perAction: alchItemDetails?.alchemyDetail?.bulkMultiplier || 1, isEstimated: false };
                if (inputPerAction.isEstimated) usedEstimate = true;
                const maxFromItem = Math.floor(availableCount / inputPerAction.perAction);
                if (maxFromItem < minLimit) {
                    minLimit = maxFromItem;
                    limitType = `material:${alchItemHrid}`;
                }

                // Alchemy coin fees are not in the game's action data — actionDetails.coinCost
                // is 0 for every alchemy action, so gold could never be the limiting material.
                // The formulas live in utils/alchemy-fees.js, shared with every other fee site.
                const alchemyType = getAlchemyTypeFromActionHrid(actionDetails.hrid);
                const alchemyCoinCost =
                    alchemyType && alchemyType !== 'coinify' ? getAlchemyCoinCost(alchItemDetails, alchemyType) : 0;

                if (alchemyCoinCost > 0) {
                    noteProvenance('/items/coin');
                    const availableGold = byHrid['/items/coin'] || 0;
                    const maxFromGold = Math.floor(availableGold / alchemyCoinCost);
                    if (maxFromGold < minLimit) {
                        minLimit = maxFromGold;
                        limitType = 'gold';
                    }
                }

                if (actionObj.secondaryItemHash && !ignoreCatalyst) {
                    const { itemHrid: catalystHrid } = this.parseItemHash(actionObj.secondaryItemHash);
                    if (catalystHrid) {
                        noteProvenance(catalystHrid);
                        const availableCatalyst = byHrid[catalystHrid] || 0;
                        const catalystPerAttempt = this.getQueuedCatalystPerAttempt(
                            actionDetails,
                            alchItemDetails,
                            actionObj
                        );
                        if (catalystPerAttempt > 0) {
                            const maxFromCatalyst = Math.floor(availableCatalyst / catalystPerAttempt);
                            if (maxFromCatalyst < minLimit) {
                                minLimit = maxFromCatalyst;
                                limitType = `material:${catalystHrid}`;
                            }
                        }
                    }
                }

                if (minLimit === Infinity) return null;
                return { maxActions: minLimit, limitType, isEstimated: usedEstimate };
            }
        }

        // Check if action requires input materials or has costs
        const hasInputItems = actionDetails.inputItems && actionDetails.inputItems.length > 0;
        const hasUpgradeItem = actionDetails.upgradeItemHrid;
        const hasCoinCost = actionDetails.coinCost && actionDetails.coinCost > 0;

        if (!hasInputItems && !hasUpgradeItem && !hasCoinCost) {
            return null; // No materials or costs required - unlimited
        }

        let minLimit = Infinity;
        let limitType = 'unknown';

        // Check gold/coin constraint (if action has a coin cost)
        if (hasCoinCost) {
            noteProvenance('/items/coin');
            const availableGold = byHrid['/items/coin'] || 0;
            const maxActionsFromGold = Math.floor(availableGold / actionDetails.coinCost);

            if (maxActionsFromGold < minLimit) {
                minLimit = maxActionsFromGold;
                limitType = 'gold';
            }
        }

        // Production spends only +0 copies of an input, and the upgrade slot only the stack
        // the queued action selected (the game's own counter reads that one stack), so an
        // enhanced copy elsewhere in the bag buys nothing.
        const upgradeLevel = this.getProductionUpgradeLevel(actionDetails, actionObj);

        // Check input items (affected by Artisan Tea). An item that is ALSO the
        // upgrade item (every advanced+ charm reuses its own lower tier as the
        // upgrade slot) is billed once here — the artisan-reduced input count
        // plus the unreduced +1 for the upgrade — rather than as two independent
        // constraints against the same stock, which let the less-restrictive of
        // the two hide the real, larger per-action cost. Only when the selected
        // upgrade stack is the +0 one is it the same stock.
        let upgradeAccountedFor = false;
        if (hasInputItems) {
            for (const inputItem of actionDetails.inputItems) {
                noteProvenance(inputItem.itemHrid);
                const availableCount = byEnhancedKey[`${inputItem.itemHrid}::0`] || 0;

                // Apply Artisan reduction to required materials
                let requiredPerAction = inputItem.count * (1 - artisanBonus);
                if (hasUpgradeItem === inputItem.itemHrid && upgradeLevel === 0) {
                    requiredPerAction += 1;
                    upgradeAccountedFor = true;
                }

                // Not a plain floor: IEEE division under-reads exact multiples of a
                // fractional artisan-reduced cost (8880 / 8.88 → 999.999…), see affordableActions
                const maxActions = affordableActions(availableCount, requiredPerAction);

                if (maxActions < minLimit) {
                    minLimit = maxActions;
                    limitType = `material:${inputItem.itemHrid}`;
                }
            }
        }

        // Check upgrade item (NOT affected by Artisan Tea) — skipped when it was
        // already folded into an input's per-action cost above.
        if (hasUpgradeItem && !upgradeAccountedFor) {
            noteProvenance(hasUpgradeItem);
            const availableCount = byEnhancedKey[`${hasUpgradeItem}::${upgradeLevel}`] || 0;

            if (availableCount < minLimit) {
                minLimit = availableCount;
                limitType = `upgrade:${hasUpgradeItem}`;
            }
        }

        if (minLimit === Infinity) {
            return null;
        }

        return { maxActions: minLimit, limitType, isEstimated: usedEstimate };
    }

    /**
     * Enhancement level of the upgrade stack a queued production action consumes.
     *
     * The queued action names its upgrade stack in `primaryItemHash`. A hash naming some other
     * item (or none) leaves the +0 stack, which is what an action without a selection draws.
     *
     * @param {Object} actionDetails - Action detail object for the row
     * @param {Object|null} actionObj - Character action object (carries the item hashes)
     * @returns {number} Enhancement level, 0 when no stack is selected
     */
    getProductionUpgradeLevel(actionDetails, actionObj) {
        const upgradeHrid = actionDetails?.upgradeItemHrid;
        if (!upgradeHrid || !actionObj?.primaryItemHash) return 0;
        const { itemHrid, level } = this.parseItemHash(actionObj.primaryItemHash);
        return itemHrid === upgradeHrid && Number.isFinite(level) && level > 0 ? level : 0;
    }

    /**
     * The catalysts one queued alchemy row will use, for the "catalysts: ~N" line and the footer.
     *
     * The draw per attempt is the one the material limit and the ledger already use
     * ({@link getAlchemyQueuedSuccessRate}: a catalyst is spent on each success). The attempts are
     * the row's own: a counted row's remaining request, or, for an endless row, the attempts that
     * fit in the sim window. Both are capped by everything the row needs except its catalyst, so a
     * row never claims catalysts for attempts its input or coins cannot pay for, and a row whose
     * catalysts bind still shows the shortfall instead of being cut to what is held.
     *
     * @param {Object} actionDetails - Action detail object
     * @param {Object} actionObj - The queued (or running) action
     * @param {Object} inventoryLookup - The queue's running ledger; read, never mutated
     * @returns {{catalystHrid: string, needed: number, windowed: boolean, windowBound: boolean, attempts: number}|null} Null for a
     *   row that is not an alchemy action with a catalyst set
     */
    queueCatalystNeed(actionDetails, actionObj, inventoryLookup) {
        try {
            if (actionDetails?.type !== '/action_types/alchemy' || !actionObj?.secondaryItemHash) return null;
            if (!actionObj.primaryItemHash || !getAlchemyTypeFromActionHrid(actionObj.actionHrid)) return null;
            const { itemHrid: catalystHrid } = this.parseItemHash(actionObj.secondaryItemHash);
            const { itemHrid: alchItemHrid } = this.parseItemHash(actionObj.primaryItemHash);
            if (!catalystHrid || !alchItemHrid) return null;
            const windowed = !actionObj.hasMaxCount;
            let attempts;
            if (windowed) {
                const timeData = this.calculateActionTime(actionDetails, actionObj.actionHrid, actionObj);
                if (!timeData || !(timeData.actionTime > 0)) return null;
                attempts = Math.floor(
                    (ZONE_SIM_HOURS * 3600 * calculateEfficiencyMultiplier(timeData.totalEfficiency)) /
                        timeData.actionTime
                );
            } else {
                attempts = Math.max(0, Math.floor(actionObj.maxCount - actionObj.currentCount));
            }
            const limit = this.calculateMaterialLimit(
                actionDetails,
                inventoryLookup,
                this.getArtisanBonusForAction(actionDetails, actionObj),
                actionObj,
                { ignoreCatalyst: true }
            );
            // Whether the 24 hour window is what stops the count, rather than the input or coins running out
            let windowBound = windowed;
            if (limit && Number.isFinite(limit.maxActions)) {
                const held = Math.max(0, limit.maxActions);
                if (held <= attempts) windowBound = false;
                attempts = Math.min(attempts, held);
            }
            const alchItemDetails = dataManager.getItemDetails(alchItemHrid);
            const perAttempt = this.getQueuedCatalystPerAttempt(actionDetails, alchItemDetails, actionObj);
            if (!(perAttempt > 0) || !Number.isFinite(attempts)) return null;
            // The figure rests on retransmuting when the row's own copies come back (self-return) or
            // its input is an earlier transmute row's expected output
            const retransmuted =
                this.getAlchemyNetInputPerAction(actionDetails, alchItemDetails, actionObj).isEstimated ||
                inventoryLookup?.transmuteOutputHrids?.has(alchItemHrid) === true;
            return {
                catalystHrid,
                needed: Math.ceil(attempts * perAttempt - 1e-9),
                windowed,
                windowBound,
                attempts,
                retransmuted,
            };
        } catch (error) {
            console.error('[ActionTimeDisplay] Working out a queued row’s catalysts failed:', error);
            return null;
        }
    }

    /**
     * Fold one row's catalyst need into the footer tally.
     * @param {{byHrid: Object, windowed: boolean}} tally - The running tally
     * @param {{catalystHrid: string, needed: number, windowed: boolean}|null} need - From {@link queueCatalystNeed}
     * @param {boolean} [behindEndless=false] - The row sits behind an endless action, so it is counted as if that ends
     */
    addCatalystNeed(tally, need, behindEndless = false) {
        if (!need) return;
        if (behindEndless) tally.behindEndless = true;
        tally.byHrid[need.catalystHrid] = (tally.byHrid[need.catalystHrid] || 0) + need.needed;
        if (need.windowed) tally.windowed = true;
        if (need.retransmuted) tally.retransmuted = true;
    }

    /**
     * Draw a row's catalyst estimate on its own line, as the XP line does.
     * @param {HTMLElement} actionDiv - The row
     * @param {{catalystHrid: string, needed: number, windowed: boolean, windowBound: boolean}|null} need - From
     *   {@link queueCatalystNeed}
     */
    appendQueueRowCatalysts(actionDiv, need) {
        if (!need) return;
        const div = document.createElement('div');
        div.className = 'mwi-queue-action-catalysts';
        div.style.cssText = `
            color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
            font-size: 0.85em;
            margin-top: 2px;
        `;
        // The row's time and "mat: N" cover everything it holds, so a figure the window cut short says so
        div.textContent = `catalysts: ~${formatLargeNumber(need.needed)}${need.windowBound ? ' in 24h' : ''}`;
        div.title = need.windowed
            ? 'Catalysts this endless row uses over the 24 hour sim window, capped by the input and coins it holds.'
            : 'Catalysts this row uses for the actions still queued, capped by the input and coins it holds.';
        const container = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
        (container || actionDiv).appendChild(div);
    }

    /**
     * The footer's catalyst line, or null when no queued row uses a catalyst.
     * @param {{byHrid: Object, windowed: boolean}} tally - What the rows need, by catalyst
     * @param {Object} held - Inventory counts by hrid at the start of the pass
     * @returns {{html: string, notes: string[]}|null} Each catalyst's need against what is held, and the notes
     *   on how the need was counted
     */
    queueCatalystTotalPart(tally, held) {
        const hrids = Object.keys(tally?.byHrid || {}).filter((hrid) => tally.byHrid[hrid] > 0);
        if (hrids.length === 0) return null;
        const entries = hrids.map((hrid) => {
            const needed = tally.byHrid[hrid];
            const have = held?.[hrid] || 0;
            const name = dataManager.getItemDetails(hrid)?.name || hrid;
            if (have < needed) {
                return `<span style="color: ${config.COLOR_LOSS};">${name}: need ~${formatLargeNumber(needed)}, have ${formatLargeNumber(have)}</span>`;
            }
            return `<span>${name}: ~${formatLargeNumber(needed)} of ${formatLargeNumber(have)}</span>`;
        });
        const notes = [
            tally.windowed ? '(∞ actions counted over the sim window)' : '',
            tally.behindEndless ? '(counted as if the endless action before it ends)' : '',
            tally.retransmuted ? '(expected, counting retransmuted outputs)' : '',
        ].filter(Boolean);
        return { html: entries.join(' · '), notes };
    }

    /**
     * Catalyst draw per alchemy action. A catalyst is spent only on the attempts that succeed,
     * so the base success rate is both the per-action cost and the divisor the limit uses.
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} alchItemDetails - Item details for the item being alchemized
     * @returns {number} Catalysts consumed per action
     */
    getAlchemyCatalystRate(actionDetails, alchItemDetails) {
        if (actionDetails?.hrid?.includes('decompose')) return 0.6;
        if (actionDetails?.hrid?.includes('transmute')) {
            return alchItemDetails?.alchemyDetail?.transmuteSuccessRate || 0.5;
        }
        return 0.7;
    }

    /**
     * Input copies one alchemy attempt uses up, net of what it hands back.
     *
     * Every attempt consumes `bulkMultiplier` copies; a successful transmute that rolls its own
     * input returns the drop's average count of them per bulk unit. For anything but a transmute
     * with a self-return branch this is the bulk multiplier exactly.
     *
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} alchItemDetails - Item details for the item being alchemized
     * @param {Object|null} actionObj - The queued action, for its item and catalyst hashes
     * @returns {{perAction: number, isEstimated: boolean}} Copies per attempt, and whether that
     *   rests on an expected self-return
     */
    getAlchemyNetInputPerAction(actionDetails, alchItemDetails, actionObj) {
        const bulkMultiplier = alchItemDetails?.alchemyDetail?.bulkMultiplier || 1;
        const exact = { perAction: bulkMultiplier, isEstimated: false };
        if (getAlchemyTypeFromActionHrid(actionDetails?.hrid) !== 'transmute') return exact;
        const { itemHrid, level: inputLevel } = this.parseItemHash(actionObj?.primaryItemHash || '');
        // A self-return arrives as a +0 copy: it cannot refill an enhanced input's own stack
        if (inputLevel > 0) return exact;
        const selfDrop = (alchItemDetails?.alchemyDetail?.transmuteDropTable || []).find(
            (drop) => drop?.itemHrid === itemHrid
        );
        const dropRate = Number(selfDrop?.dropRate);
        if (!itemHrid || !(dropRate > 0)) return exact;
        const successRate = this.getAlchemyQueuedSuccessRate(actionDetails, alchItemDetails, actionObj);
        // A drop's count is per bulk unit; a success returns it for every copy the attempt took
        const selfShare = bulkMultiplier * dropRate * this.getDropAverageCount(selfDrop);
        // A return at or past one attempt's consumption would never run dry; the input
        // count is then the only honest bound
        const net = netInputPerAttempt(bulkMultiplier, successRate, selfShare);
        return { perAction: net.perAttempt, isEstimated: net.isEstimated };
    }

    /**
     * The chance the setup a queued alchemy row runs with keeps a catalyst a success would use up
     * (the talisman's Conservation), resolved as the profit calculator resolves it.
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} actionObj - The queued action, for its loadout
     * @returns {number} Chance 0..1
     */
    getQueuedConservation(actionDetails, actionObj) {
        try {
            const equipment =
                this.queuedActionContext(actionDetails, actionObj)?.equipment ??
                resolveActionContext(actionDetails.type)?.equipment ??
                dataManager.getEquipment?.();
            const kept = Number(talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation)) || 0;
            return Math.min(1, Math.max(0, kept));
        } catch (error) {
            console.error('[ActionTimeDisplay] Reading a queued row’s Conservation failed:', error);
            return 0;
        }
    }

    /**
     * Catalysts one attempt of a queued alchemy row uses: a catalyst per success, less the share
     * the equipped talisman's Conservation keeps (as the profit calculator charges it). The one
     * figure the material limit, the timing ledger and the shown need all read. Catalysts only:
     * the input and self-return maths never see Conservation.
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} alchItemDetails - Item details for the item being alchemized
     * @param {Object|null} actionObj - The queued action
     * @returns {number} Catalysts per attempt
     */
    getQueuedCatalystPerAttempt(actionDetails, alchItemDetails, actionObj) {
        const successRate = this.getAlchemyQueuedSuccessRate(actionDetails, alchItemDetails, actionObj);
        return successRate * (1 - this.getQueuedConservation(actionDetails, actionObj));
    }

    /**
     * The success rate a queued alchemy action will actually run at: the base rate raised by
     * its own catalyst and the live tea, lowered by the under-level penalty — the calculator's
     * formula, the one the game's panel shows (Mooberry Donut coinify 74.2%, 91.7% with Prime).
     *
     * A catalyst is spent on every success, so this is its draw per attempt; the base rate
     * alone under-reads a Prime Catalyst's draw by a quarter and lets the catalyst limit claim
     * attempts the stack cannot pay for. Falls back to the base rate when the calculator
     * cannot answer.
     *
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} alchItemDetails - Item details for the item being alchemized
     * @param {Object|null} actionObj - The queued action, for its secondaryItemHash
     * @returns {number} Success rate 0..1
     */
    getAlchemyQueuedSuccessRate(actionDetails, alchItemDetails, actionObj) {
        const fallback = this.getAlchemyCatalystRate(actionDetails, alchItemDetails);
        try {
            const alchemyType = getAlchemyTypeFromActionHrid(actionDetails?.hrid);
            const calc = alchemyProfitCalculator;
            if (typeof calc?.calculateSuccessRateBreakdown !== 'function') return fallback;
            const baseRate = calc.baseSuccessRateFor?.(alchemyType, alchItemDetails);
            if (!(baseRate > 0)) return fallback;
            const { itemHrid: catalystHrid } = this.parseItemHash(actionObj?.secondaryItemHash || '');
            const catalystBonus = calc.catalystSuccessBonus?.(catalystHrid || null) || 0;
            // The row's own loadout supplies the tea and the alchemy level it is penalised at; a
            // row with no loadout id keeps the live buffs and the per-skill default gear
            const context = this.queuedActionContext(actionDetails, actionObj);
            const levelPenalty =
                (context
                    ? calc.getUnderLevelPenalty?.(alchItemDetails?.itemLevel || 1, null, {
                          drinkSlots: context.drinks,
                          equipment: context.equipment,
                      })
                    : calc.getUnderLevelPenalty?.(alchItemDetails?.itemLevel || 1)) || 0;
            const teaBonus = calc.successBonusFromContext?.(context) ?? null;
            const rate = calc.calculateSuccessRateBreakdown(baseRate, catalystBonus, teaBonus, levelPenalty)?.total;
            return Number.isFinite(rate) && rate > 0 ? rate : fallback;
        } catch (error) {
            console.error('[ActionTimeDisplay] Working out a queued alchemy success rate failed:', error);
            return fallback;
        }
    }

    /**
     * Artisan material reduction currently in effect for an action type.
     * @param {Object} actionDetails - Action detail object
     * @param {Object|null} [actionObj] - The queued action, whose loadout supplies the drinks
     * @param {{equipment?: Map, drinks?: Array}|null} [actionContext] - An explicit context
     * @returns {number} Reduction as a 0-1 decimal
     */
    getArtisanBonusForAction(actionDetails, actionObj = null, actionContext = null) {
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
        // resolveActionContext drops a drink that is slotted but out of stock and no
        // longer buffed — a raw equipment/slot read would keep crediting the
        // discount after the tea is gone, contradicting the Missing Materials panel.
        const { equipment, drinks: activeDrinks } =
            actionContext ??
            this.queuedActionContext(actionDetails, actionObj) ??
            resolveActionContext(actionDetails.type);
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
        return parseArtisanBonus(
            activeDrinks,
            itemDetailMap,
            drinkEffectConcentration(equipment, actionDetails.type, drinkConcentration)
        );
    }

    /**
     * Cap a counted queue row's request at what its materials can actually buy.
     *
     * A counted row — "produce 500" — used to be displayed for all 500 while the ledger it
     * fed spent only the 40 it could pay for, so the row contradicted itself and every
     * "Complete at" clock after it was wrong. Both figures now come from the same limit.
     *
     * The rule is the one already chosen for limits: report the real remainder, zero
     * included. A row that can perform nothing shows no time rather than promising work
     * that will not happen.
     *
     * `limitType` is returned only when the cap actually binds. An unlimited row's figure
     * rests on the request the player typed, not on a material channel, so reporting one
     * would mislabel why it stops — and mark an exact figure as an estimate.
     *
     * @param {number} requested - Actions the row still asks for (maxCount − currentCount)
     * @param {Object} actionDetails - Action detail object for the row
     * @param {Object} inventoryLookup - Maps from buildInventoryLookup; read, never mutated
     * @param {Object} actionObj - Character action object (carries the item hashes)
     * @param {Object} [limitOptions] - Passed to `calculateMaterialLimit` ({countSelfReturns})
     * @returns {{count: number, limitType: string|null, isEstimated: boolean}} Capped count,
     *      always a finite non-negative integer
     */
    capCountedRequestByMaterials(requested, actionDetails, inventoryLookup, actionObj, limitOptions = {}) {
        // Neither a display nor the ledger may ever see Infinity, NaN or a negative
        const count = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
        const unlimited = { count, limitType: null, isEstimated: false };
        if (!inventoryLookup || !actionDetails) return unlimited;

        const artisanBonus = this.getArtisanBonusForAction(actionDetails, actionObj);
        const limitResult = this.calculateMaterialLimit(
            actionDetails,
            inventoryLookup,
            artisanBonus,
            actionObj,
            limitOptions
        );
        if (!limitResult || !Number.isFinite(limitResult.maxActions)) return unlimited;

        const cap = Math.max(0, Math.floor(limitResult.maxActions));
        if (cap >= count) return unlimited;
        return { count: cap, limitType: limitResult.limitType, isEstimated: limitResult.isEstimated === true };
    }

    /**
     * Expected quantity for one drop-table entry, whose count is a range.
     * @param {Object} drop - Entry carrying minCount/maxCount, or a flat count
     * @returns {number} Average quantity per drop
     */
    getDropAverageCount(drop) {
        const min = Number.isFinite(drop?.minCount) ? drop.minCount : (drop?.count ?? 1);
        const max = Number.isFinite(drop?.maxCount) ? drop.maxCount : min;
        return (min + max) / 2;
    }

    /**
     * What one performed action of a queued row puts back into the bag.
     *
     * Split by provenance, because the two tiers are trusted differently. A deterministic
     * output (`outputItems`) is as good as stock in hand and the row resting on it stays
     * exact. An expected value — a drop rate, a min/max range, an alchemy success roll — is
     * a projection, and every figure downstream of it has to be marked as one.
     *
     * Alchemy outputs are not on the action: `/actions/alchemy/*` carries no outputItems and
     * no drop table at all. The item being alchemized carries them, in `alchemyDetail`, which
     * is where the profit calculator reads them from too — `decomposeItems` for decompose,
     * `transmuteDropTable` for transmute, and for coinify the `sellPrice x bulk x 5` formula
     * that has no table behind it. All three land only on a successful attempt, so all three
     * are expected values. Unrefine is left uncredited: nothing in the repo establishes what
     * it yields, and crediting nothing understates rather than overstates.
     *
     * Enhancing is excluded on purpose — its output is the same item at a higher level, not
     * a material anything downstream consumes as such.
     *
     * Efficiency is not applied, matching the spend: the ledger costs the queued action
     * count, not the free repeats efficiency grants.
     *
     * @param {Object} actionDetails - Action detail object for the row
     * @param {Object} actionObj - Character action object (carries the item hashes)
     * @returns {{deterministic: Array<Object>, estimated: Array<Object>}} Per one performed
     *      action, each entry {itemHrid, count}
     */
    getQueueActionOutputs(actionDetails, actionObj) {
        const outputs = { deterministic: [], estimated: [] };
        if (!actionDetails) return outputs;
        if (actionDetails.type === '/action_types/enhancing') return outputs;

        if (actionDetails.type === '/action_types/alchemy') {
            const { itemHrid } = this.parseItemHash(actionObj?.primaryItemHash || '');
            if (!itemHrid) return outputs;
            const alchItemDetails = dataManager.getItemDetails(itemHrid);
            const alchemyDetail = alchItemDetails?.alchemyDetail;
            if (!alchemyDetail) return outputs;

            const bulkMultiplier = alchemyDetail.bulkMultiplier || 1;
            // The same success rate the catalyst draw is costed at, so the two sides of one
            // attempt cannot disagree
            const successRate = this.getAlchemyQueuedSuccessRate(actionDetails, alchItemDetails, actionObj);
            const alchemyType = getAlchemyTypeFromActionHrid(actionDetails.hrid);

            if (alchemyType === 'coinify') {
                outputs.estimated.push({
                    itemHrid: '/items/coin',
                    count: (alchItemDetails.sellPrice || 0) * bulkMultiplier * 5 * successRate,
                });
            } else if (alchemyType === 'transmute') {
                // The self-return is netted out of the input spend instead
                const netsSelfReturn = this.getAlchemyNetInputPerAction(
                    actionDetails,
                    alchItemDetails,
                    actionObj
                ).isEstimated;
                for (const drop of alchemyDetail.transmuteDropTable || []) {
                    if (netsSelfReturn && drop.itemHrid === itemHrid) continue;
                    outputs.estimated.push({
                        itemHrid: drop.itemHrid,
                        count: (drop.dropRate ?? 1) * this.getDropAverageCount(drop) * bulkMultiplier * successRate,
                    });
                }
            } else if (alchemyType === 'decompose') {
                for (const output of alchemyDetail.decomposeItems || []) {
                    outputs.estimated.push({
                        itemHrid: output.itemHrid,
                        count: (output.count || 0) * bulkMultiplier * successRate,
                    });
                }
            }
            return outputs;
        }

        const bonuses = this.getQueueOutputBonuses(actionDetails, actionObj);
        for (const output of actionDetails.outputItems || []) {
            outputs.deterministic.push({ itemHrid: output.itemHrid, count: output.count || 0 });
            // Gourmet's free copies are a chance each, so they are expected; an upgrade craft has none
            if (bonuses.gourmet > 0 && !actionDetails.upgradeItemHrid) {
                outputs.estimated.push({ itemHrid: output.itemHrid, count: (output.count || 0) * bonuses.gourmet });
            }
        }
        const expected = (drop) => (drop.dropRate ?? 1) * this.getDropAverageCount(drop);
        for (const drop of actionDetails.dropTable || []) {
            const gathered = expected(drop) * bonuses.gathered;
            // Processing turns the whole stack of a completion into its processed form, or none of it
            const conversion = bonuses.processing > 0 ? bonuses.conversions.get(drop.itemHrid) : null;
            const share = conversion ? bonuses.processing : 0;
            outputs.estimated.push({ itemHrid: drop.itemHrid, count: gathered * (1 - share) });
            if (conversion) {
                outputs.estimated.push({
                    itemHrid: conversion.outputItemHrid,
                    count: (gathered * share) / conversion.conversionRatio,
                });
            }
        }
        for (const drop of actionDetails.essenceDropTable || []) {
            outputs.estimated.push({ itemHrid: drop.itemHrid, count: expected(drop) * bonuses.essence });
        }
        for (const drop of actionDetails.rareDropTable || []) {
            outputs.estimated.push({ itemHrid: drop.itemHrid, count: expected(drop) * bonuses.rare });
        }
        return outputs;
    }

    /**
     * What the gear and drinks of a queued gathering or production row add to its outputs, from the same readers
     * the profit calculators use. The multipliers are 1 and the chances 0 when they cannot be worked out.
     * @param {Object} actionDetails - Action detail object for the row
     * @param {Object} actionObj - The queued action, for its loadout
     * @returns {{gourmet: number, gathered: number, processing: number, conversions: Map, essence: number,
     *   rare: number}} Free copies per item made, the gathered amount's multiplier (gathering quantity and
     *   Abundance), the chance a completion's stack is processed and into what, and the two find multipliers
     */
    getQueueOutputBonuses(actionDetails, actionObj) {
        const none = { gourmet: 0, gathered: 1, processing: 0, conversions: new Map(), essence: 1, rare: 1 };
        try {
            const gameData = dataManager.getInitClientData();
            const actionContext =
                this.queuedActionContext(actionDetails, actionObj) ?? resolveActionContext(actionDetails.type);
            const bonuses = getActionEfficiencyContext(actionDetails, { gameData, actionContext });
            const { equipment } = actionContext;
            const itemDetailMap = gameData?.itemDetailMap || {};
            const processing = Math.min(1, Math.max(0, bonuses.processingBonus || 0));
            return {
                gourmet: bonuses.gourmetBonus || 0,
                gathered: (1 + (bonuses.totalGathering || 0)) * (1 + 2 * (bonuses.abundance || 0)),
                processing,
                conversions: processing > 0 ? processingConversions(gameData?.actionDetailMap) : none.conversions,
                essence: 1 + getEssenceFindBonus(actionDetails.type, equipment, itemDetailMap) / 100,
                rare: 1 + getRareFindParts(actionDetails.type, equipment, itemDetailMap).total / 100,
            };
        } catch (error) {
            console.error('[ActionTimeDisplay] Working out a queued row’s output bonuses failed:', error);
            return none;
        }
    }

    /**
     * Credit one queued action's outputs into the queue-walk ledger.
     *
     * Only rows after this one can draw on them, which the walk order already gives: the
     * callers credit a row after costing it and before costing the next.
     *
     * Balances may become fractional — an expected 41.6 essence is a better basis than 41 or
     * 42 — and stay that way in the ledger. `calculateMaterialLimit` floors at the point of
     * use, so a limit of 41.6 actions still displays as 41.
     *
     * @param {Object} inventoryLookup - Maps from buildInventoryLookup; mutated in place
     * @param {Object} actionDetails - Action detail object for the row being credited
     * @param {Object} actionObj - Character action object (carries the item hashes)
     * @param {number} performed - Actions the row actually performs
     * @param {boolean} creditStochastic - Whether expected yields count, or deterministic only
     * @returns {void}
     */
    creditQueueActionOutputs(inventoryLookup, actionDetails, actionObj, performed, creditStochastic) {
        if (!(performed > 0)) return;
        const byHrid = inventoryLookup?.byHrid;
        const byEnhancedKey = inventoryLookup?.byEnhancedKey;
        if (!byHrid || !byEnhancedKey) return;
        if (!(inventoryLookup.estimatedHrids instanceof Set)) {
            inventoryLookup.estimatedHrids = new Set();
        }

        // Produced items arrive unenhanced, so the level-0 stack is the one that moves — the
        // same key the alchemy branch of the limit reads. The exception is an upgrade craft,
        // whose output carries part of the consumed copy's level (see below).
        const gain = (itemHrid, amount, isEstimated, level = 0) => {
            if (!itemHrid || !Number.isFinite(amount) || amount <= 0) return;
            byHrid[itemHrid] = Math.max(0, (byHrid[itemHrid] || 0) + amount);
            const key = `${itemHrid}::${level}`;
            byEnhancedKey[key] = Math.max(0, (byEnhancedKey[key] || 0) + amount);
            if (isEstimated) inventoryLookup.estimatedHrids.add(itemHrid);
        };

        // An upgrade craft consumes a selected stack and outputs at floor(0.7 x its level) (or
        // the full level for a retain-all recipe). Crediting that to +0 would let a later +0
        // recipe spend stock that does not exist at +0. A fractional target is the chance of
        // one more level: the deterministic credit leaves it uncertain (nothing credited), the
        // expected credit splits by chance.
        const upgradeInputLevel = actionDetails.upgradeItemHrid
            ? this.getProductionUpgradeLevel(actionDetails, actionObj)
            : 0;
        const outputLevels = upgradeOutputLevels(upgradeInputLevel, {
            retainAll: Boolean(actionDetails.retainAllEnhancement),
        });

        const outputs = this.getQueueActionOutputs(actionDetails, actionObj);
        for (const output of outputs.deterministic) {
            if (actionDetails.upgradeItemHrid && outputLevels.length > 0) {
                const floorLevel = outputLevels[0].level;
                if (creditStochastic && outputLevels.length > 1) {
                    for (const { level, weight } of outputLevels) {
                        gain(output.itemHrid, output.count * performed * weight, true, level);
                    }
                } else if (outputLevels.length === 1) {
                    // A whole transferred level is certain
                    gain(output.itemHrid, output.count * performed, false, floorLevel);
                }
                // A fractional target rolls floor or floor+1 per copy, so no exact-level stack is
                // certain: the conservative ledger leaves it uncredited rather than promising a
                // later row copies that may have rolled the other level.
                continue;
            }
            gain(output.itemHrid, output.count * performed, false);
        }
        if (creditStochastic) {
            for (const output of outputs.estimated) {
                gain(output.itemHrid, output.count * performed, true);
                // Remembered so a later transmute row resting on this output can say so
                if (actionDetails.hrid?.includes('transmute') && output.count > 0) {
                    if (!(inventoryLookup.transmuteOutputHrids instanceof Set)) {
                        inventoryLookup.transmuteOutputHrids = new Set();
                    }
                    inventoryLookup.transmuteOutputHrids.add(output.itemHrid);
                }
            }
        }
    }

    /**
     * Spend one queued action's materials out of a queue-walk inventory ledger, and credit
     * back what it produces.
     *
     * The queue runs in order, so every action after the first can only draw on what its
     * predecessors left behind. `calculateSingleQueueActionTime` is deliberately pure with
     * respect to the lookup it is handed — it also serves single-action displays, where the
     * whole bag genuinely is the correct basis — so the running ledger lives here, called
     * from the callers' loops between rows.
     *
     * Every channel `calculateMaterialLimit` counts is spent here. A channel that can limit a
     * row but is never spent would leave later rows costed against materials already used.
     *
     * @param {Object} inventoryLookup - Maps from buildInventoryLookup; mutated in place
     * @param {Object} actionDetails - Action detail object for the row being spent
     * @param {Object} actionObj - Character action object (carries the item hashes)
     * @param {Object} timing - The row's timing, needing only {count, isTrulyInfinite}
     * @param {Object} [options] - {creditStochastic} — false credits deterministic outputs only,
     *   which is what the activity projection wants: it warns about an idle alt, so an expected
     *   yield that may not arrive must not push its deadline out. {ignoreCatalyst} — true neither
     *   caps the row by its catalyst nor spends it: the footer's "what would the queue need"
     *   ledger, where a shortfall must not shrink the rows after it
     * @returns {number} Actions actually paid for, which is what the row performs
     */
    deductQueueActionMaterials(inventoryLookup, actionDetails, actionObj, timing, options = {}) {
        const byHrid = inventoryLookup?.byHrid;
        const byEnhancedKey = inventoryLookup?.byEnhancedKey;
        if (!byHrid || !byEnhancedKey || !actionDetails || !timing) return 0;
        // An unbounded action never hands the queue back, so nothing after it is reachable and
        // no finite quantity describes what it consumes.
        if (timing.isTrulyInfinite) return 0;

        const artisanBonus = this.getArtisanBonusForAction(actionDetails, actionObj);

        // What the row performs, not what it asked for: a request for 500 backed by materials
        // for 40 consumes 40. The queue walks now cap a counted row's displayed count the same
        // way, so this clamp agrees with the display rather than contradicting it; it stays
        // because a caller that passes a raw count (the edit menu's current-action block) must
        // still be charged only for what it can pay for.
        //
        // Whole actions, except for enhancing: its count is an expected number of attempts, spent as expected.
        let performed = Number.isFinite(timing.count) ? Math.max(0, timing.count) : 0;
        if (actionDetails.type !== '/action_types/enhancing') performed = Math.floor(performed);
        // A caller that credits no expected yield also counts no expected self-return: the same
        // random roll cannot fund the next action here and be ignored on the credit side.
        const creditStochastic = options.creditStochastic !== false;
        const limit = this.calculateMaterialLimit(actionDetails, inventoryLookup, artisanBonus, actionObj, {
            countSelfReturns: creditStochastic,
            ignoreCatalyst: options.ignoreCatalyst === true,
        });
        if (limit && Number.isFinite(limit.maxActions)) {
            performed = Math.min(performed, Math.max(0, limit.maxActions));
        }
        if (performed <= 0) return 0;
        if (options.ignoreCatalyst !== true)
            this.bankRowExperience(inventoryLookup, actionDetails, actionObj, performed);
        const credit = () => {
            this.creditQueueActionOutputs(inventoryLookup, actionDetails, actionObj, performed, creditStochastic);
            return performed;
        };

        // byHrid holds the total across enhancement levels and byEnhancedKey the per-level
        // stack; both have to fall or the alchemy branch and the generic branch disagree.
        const spend = (itemHrid, amount, enhancementLevel = 0) => {
            if (!itemHrid || !(amount > 0)) return;
            byHrid[itemHrid] = Math.max(0, (byHrid[itemHrid] || 0) - amount);
            const key = `${itemHrid}::${enhancementLevel}`;
            byEnhancedKey[key] = Math.max(0, (byEnhancedKey[key] || 0) - amount);
        };

        if (actionDetails.type === '/action_types/enhancing' && actionObj?.primaryItemHash) {
            const { itemHrid } = this.parseItemHash(actionObj.primaryItemHash);
            const costs = itemHrid ? dataManager.getItemDetails(itemHrid)?.enhancementCosts : null;
            const hasCosts = Array.isArray(costs) && costs.length > 0;
            // The same draw the limit was computed from, so the row is charged for exactly
            // the attempts it was displayed for. A fractional balance is fine — the ledger
            // already carries expected quantities, and the limit floors at the point of use.
            const protection = this.getEnhancingProtectionDraw(actionDetails, actionObj);
            if (protection?.isPhilosophersMirror) {
                const { steps } = this.getMirrorRowSteps(actionObj, byEnhancedKey);
                for (const bill of steps.slice(0, performed)) {
                    for (const part of bill) spend(part.itemHrid, part.count, part.level);
                }
                return performed;
            }
            const drawsProtection = protection ? protection.perAction > 0 : false;
            if (hasCosts || drawsProtection) {
                if (hasCosts) {
                    for (const cost of costs) {
                        spend(cost.itemHrid, cost.count * performed);
                    }
                }
                if (drawsProtection) {
                    spend(
                        protection.itemHrid,
                        protection.perAction * performed,
                        protection.stackLevel ?? protection.selfStack?.level ?? 0
                    );
                }
                return performed;
            }
        }

        if (actionDetails.type === '/action_types/alchemy' && actionObj?.primaryItemHash) {
            const { itemHrid, level } = this.parseItemHash(actionObj.primaryItemHash);
            if (itemHrid) {
                const alchItemDetails = dataManager.getItemDetails(itemHrid);
                // Net of self-returns, which the output credit leaves out, so the limit that
                // counted them and the spend that pays for them agree
                const inputPerAction = creditStochastic
                    ? this.getAlchemyNetInputPerAction(actionDetails, alchItemDetails, actionObj)
                    : { perAction: alchItemDetails?.alchemyDetail?.bulkMultiplier || 1 };
                spend(itemHrid, performed * inputPerAction.perAction, level);

                // The fee is absent from the game's action data; utils/alchemy-fees.js is the
                // one place that states it, and the limit is computed from the same call.
                const alchemyType = getAlchemyTypeFromActionHrid(actionDetails.hrid);
                const alchemyCoinCost =
                    alchemyType && alchemyType !== 'coinify' ? getAlchemyCoinCost(alchItemDetails, alchemyType) : 0;
                spend('/items/coin', performed * alchemyCoinCost);

                if (actionObj.secondaryItemHash && options.ignoreCatalyst !== true) {
                    const { itemHrid: catalystHrid } = this.parseItemHash(actionObj.secondaryItemHash);
                    spend(
                        catalystHrid,
                        performed * this.getQueuedCatalystPerAttempt(actionDetails, alchItemDetails, actionObj)
                    );
                }
                return credit();
            }
        }

        if (actionDetails.coinCost > 0) {
            spend('/items/coin', performed * actionDetails.coinCost);
        }
        for (const inputItem of actionDetails.inputItems || []) {
            spend(inputItem.itemHrid, performed * inputItem.count * (1 - artisanBonus));
        }
        // Upgrade items are not reduced by Artisan, and come out of the selected stack,
        // matching the limit
        if (actionDetails.upgradeItemHrid) {
            spend(actionDetails.upgradeItemHrid, performed, this.getProductionUpgradeLevel(actionDetails, actionObj));
        }
        return credit();
    }

    /**
     * Whether a queue row's label names this particular queued action.
     *
     * A tiered combat zone's row reads "Gobo Planet (T3)" while the action is named
     * "Gobo Planet" — the tier is `difficultyTier` on the *queued action*, never part of
     * `actionDetailMap[...].name`. Comparing the row text to the name verbatim therefore
     * failed for every tiered zone, and the caller's fallback (build an item hrid out of
     * the row text and look for it in the outputs) found nothing for "/items/gobo_planet_(t3)"
     * — so the row rendered "[Unknown action]" while untiered zones matched fine.
     *
     * The annotation is *rebuilt* from the candidate action rather than stripped off the
     * text with a pattern. Stripping would be a guess about the rendering (the tier could
     * be a sibling element the row's `textContent` merely concatenates) and, worse, a
     * trailing-parenthesis strip can eat a genuine part of a name. Rebuilding cannot: a
     * row only matches when it reads exactly as this action at exactly this tier.
     *
     * @param {string} labelFromDiv - The row's action-name text, `#N` already removed
     * @param {Object} actionDetails - The candidate's `actionDetailMap` entry
     * @param {Object} actionObj - The candidate queued action, for its `difficultyTier`
     * @returns {boolean}
     */
    queueRowNamesAction(labelFromDiv, actionDetails, actionObj) {
        if (actionDetails?.name === labelFromDiv) return true;
        const tier = Number(actionObj?.difficultyTier) || 0;
        return tier > 0 && labelFromDiv === `${actionDetails?.name} (T${tier})`;
    }

    /**
     * Match a queue row to its queued action.
     *
     * The row's "#N" label is its position in the queue sorted by ordinal (#1 is the running
     * action), so `sortedByOrdinal[N - 1]` is the row's action in any game language and with
     * any number of identical rows. The row's text is only a cross-check: it can show that the
     * label points at a stale queue (the row names some other action and not the one the label
     * picked), in which case the row is left unmapped rather than guessed. A row with no label,
     * or one past the end of the queue, falls back to matching by its text alone.
     * @param {HTMLElement} actionDiv - The queue action div element
     * @param {Array} cachedActions - Array of actions from dataManager
     * @param {Set} [usedActionIds] - Actions already given to earlier rows
     * @returns {Object|null} Matched action object or null
     */
    matchActionFromDiv(actionDiv, cachedActions, usedActionIds = new Set()) {
        // Find the action text element within the div
        const actionTextContainer = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
        if (!actionTextContainer) {
            return null;
        }

        // The first child div contains the action name: "#3 🧪 Coinify: Foraging Essence"
        const firstChildDiv = actionTextContainer.querySelector('[class*="QueuedActions_text__"]');
        if (!firstChildDiv) {
            return null;
        }

        // Check if this is an enhancing action by looking at the SVG icon
        const svgIcon = firstChildDiv.querySelector('svg use');
        const isEnhancingAction = svgIcon && svgIcon.getAttribute('href')?.includes('#enhancing');

        // Get the text content (format: "#3Coinify: Foraging Essence" - no space after number!)
        const fullText = firstChildDiv.textContent.trim();

        // Remove position number: "#3Coinify: Foraging Essence" → "Coinify: Foraging Essence"
        // Note: No space after the number in the actual text
        const actionNameText = fullText.replace(/^#\d+/, '').trim();
        const position = Number(/^#(\d+)/.exec(fullText)?.[1]);

        const sorted = [...cachedActions].sort(compareActionQueueOrder);
        const rowTextNames = this.queueRowTextMatcher(actionNameText, isEnhancingAction);
        const byText = () => sorted.find((a) => !usedActionIds.has(a.id) && rowTextNames(a)) ?? null;

        const labeled = position >= 1 ? sorted[position - 1] : undefined;
        if (labeled && !usedActionIds.has(labeled.id)) {
            if (rowTextNames(labeled)) return labeled;
            // The label and the text disagree. If the text positively names a different action
            // the queue has moved under the open menu; otherwise the text is simply not
            // readable (another game language) and the label stands.
            const other = byText();
            return other && other.id !== labeled.id ? null : labeled;
        }
        return byText();
    }

    /**
     * Build the predicate that says whether a queued action is the one a row's text names.
     * @param {string} actionNameText - The row's text with its "#N" removed
     * @param {boolean} isEnhancingAction - Whether the row carries the enhancing icon
     * @returns {function(Object): boolean}
     */
    queueRowTextMatcher(actionNameText, isEnhancingAction) {
        // Handle enhancing actions specially
        if (isEnhancingAction) {
            // For enhancing, the text is just the item name (e.g., "Cheese Sword")
            const itemName = actionNameText.replace(/\s*\+\d+$/, '');
            const itemHrid = '/items/' + itemName.toLowerCase().replace(/\s+/g, '_');

            return (a) => {
                const actionDetails = dataManager.getActionDetails(a.actionHrid);
                if (!actionDetails || actionDetails.type !== '/action_types/enhancing') {
                    return false;
                }

                // Match on primaryItemHash (the item being enhanced)
                return !!a.primaryItemHash && a.primaryItemHash.includes(itemHrid);
            };
        }

        // Parse action name (same logic as main display)
        let actionNameFromDiv, itemNameFromDiv;
        if (actionNameText.includes(':')) {
            const parts = actionNameText.split(':');
            actionNameFromDiv = parts[0].trim();
            itemNameFromDiv = parts.slice(1).join(':').trim();
        } else {
            actionNameFromDiv = actionNameText;
            itemNameFromDiv = null;
        }

        // Match action from cache (same logic as main display)
        return (a) => {
            const actionDetails = dataManager.getActionDetails(a.actionHrid);
            if (!actionDetails) {
                return false;
            }

            if (!this.queueRowNamesAction(actionNameFromDiv, actionDetails, a)) {
                const itemHridFromDiv = itemNameFromDiv
                    ? `/items/${itemNameFromDiv.toLowerCase().replace(/\s+/g, '_')}`
                    : `/items/${actionNameFromDiv.toLowerCase().replace(/\s+/g, '_')}`;
                const outputItems = actionDetails.outputItems || [];
                const dropTable = actionDetails.dropTable || [];
                const matchesOutput = outputItems.some((item) => item.itemHrid === itemHridFromDiv);
                const matchesDrop = dropTable.some((drop) => drop.itemHrid === itemHridFromDiv);

                if (!matchesOutput && !matchesDrop) {
                    return false;
                }
            }

            // If there's an item name, match on primaryItemHash
            if (itemNameFromDiv && a.primaryItemHash) {
                return this.hashNamesItem(
                    a.primaryItemHash,
                    itemNameFromDiv,
                    (name) => `/items/${name.toLowerCase().replace(/\s+/g, '_')}`
                );
            }

            return true;
        };
    }

    /**
     * Inject time display into queue tooltip
     * @param {HTMLElement} queueMenu - Queue menu container element
     */
    injectQueueTimes(queueMenu) {
        // The setting this section is named for; the value rows are created in
        // here too, so off means the queue is left entirely untouched
        if (!config.getSetting('actionQueue')) return;

        // Track if we need to reconnect observer at the end
        let shouldReconnectObserver = false;

        try {
            // Get all queued actions
            const currentActions = dataManager.getCurrentActions();
            if (!currentActions || currentActions.length === 0) {
                return;
            }

            // Find all action divs in the queue (individual actions only, not wrapper or text containers)
            const actionDivs = queueMenu.querySelectorAll('[class*="QueuedActions_action__"]');
            if (actionDivs.length === 0) {
                return;
            }

            const inventoryLookup = this.buildInventoryLookup(dataManager.getInventory());
            this._lastQueueMenu = queueMenu;
            // A redraw after a reorder leaves new names under old titles
            this.syncQueueNameTitles(queueMenu, queueMenu.classList.contains(QUEUE_EDIT_MENU_COMPACT_CLASS));

            // Clear all existing time, profit and experience displays to prevent duplicates.
            // The experience line is appended per pass like the profit line, so it has to be
            // swept with it: without this a row grew a fresh `XP:` line on every redraw, and
            // the stale ones stayed behind at whatever rate was known when they were drawn.
            queueMenu.querySelectorAll('.mwi-queue-action-time').forEach((el) => el.remove());
            queueMenu.querySelectorAll('.mwi-queue-action-profit').forEach((el) => el.remove());
            queueMenu.querySelectorAll('.mwi-queue-action-xp').forEach((el) => el.remove());
            queueMenu.querySelectorAll('.mwi-queue-action-catalysts').forEach((el) => el.remove());
            queueMenu.querySelectorAll(`.${ZONE_SIM_CLASS}`).forEach((el) => el.remove());
            queueMenu.querySelectorAll(`.${QUEUE_SIM_HEADER_CLASS}`).forEach((el) => el.remove());
            const existingTotal = document.querySelector('#mwi-queue-total-time');
            const noteOpen = existingTotal?.querySelector('[data-mwi-queue-note]')?.hidden === false;
            if (existingTotal) {
                existingTotal.remove();
            }

            // Observer is already disconnected by callback - we'll reconnect in finally
            shouldReconnectObserver = true;

            let accumulatedTime = 0;
            let hasInfinite = false;
            // Sticky, as in the tooltip: a clock built on a running total that includes an
            // estimated row is itself an estimate.
            let hasEstimate = false;
            // As in the tooltip: a counted fight with no simulated rate ends at a time nobody can
            // say, so the clocks after it are withheld and the total says it is incomplete
            let hasUnknown = false;
            // Rows no queued action could be matched to; as in the tooltip they make the total
            // a floor rather than a complete figure
            let unmatchedRows = 0;
            // Whether the total leans on a simulated combat rate, or on a material limit that
            // rests on an expected draw rather than a guaranteed count — either way `hasEstimate`
            // carries the mark; these two are tracked separately only so the total's hover text
            // can say which reason applies.
            let usesSimRate = false;
            let hasMaterialLimitEstimate = false;
            const actionsToCalculate = []; // Store actions for async profit calculation (with time in seconds)
            // What the rows the market pass cannot answer contribute to the panel's value
            // total, and whether any of them could not be answered at all. The combat rows are
            // not in `actionsToCalculate`: their figure comes from a stored simulation, not from
            // the market calculators, and a row with no figure marks the total incomplete rather
            // than adding a zero. A row that runs forever with nothing to bound it marks it the
            // same way, for the same reason.
            const valueTally = { total: 0, hasAny: false, incomplete: false };
            // The same bookkeeping for experience, kept separately because it is behind its own
            // setting and because a row can have one figure without the other: a fight's XP comes
            // from the stored simulation, a skilling row's from game data, and either can be
            // missing on its own. A row with no XP total marks this tally incomplete rather than
            // adding a zero, so the footer's Total XP says `+ [?]` instead of reading low.
            const xpTally = { total: 0, hasAny: false, incomplete: false };
            // Catalysts the alchemy rows will use, against what the bag held before the ledger
            // spent anything (a second lookup: the ledger below is mutated row by row)
            const catalystTally = { byHrid: {}, windowed: false, behindEndless: false, retransmuted: false };
            const heldAtStart = this.buildInventoryLookup(dataManager.getInventory()).byHrid;
            // The same queue walked as if every catalyst were on hand: the timing ledger above caps a row
            // by the catalysts held, so two rows would each claim the input the first one's shortfall left
            const catalystLedger = this.buildInventoryLookup(dataManager.getInventory());

            // Detect current action from DOM so we can avoid double-counting
            let currentAction = null;
            const actionNameElement = document.querySelector('div[class*="Header_actionName"]');
            if (actionNameElement && actionNameElement.textContent) {
                const actionNameText = this.getCleanActionName(actionNameElement);
                const sorted = [...currentActions].sort(compareActionQueueOrder);
                currentAction = this.matchCurrentActionFromText(sorted.slice(0, 1), actionNameText);
            }

            // Calculate time for current action to include in total
            // Always include current action time, even if it appears in queue
            if (currentAction) {
                const actionDetails = dataManager.getActionDetails(currentAction.actionHrid);
                const currentCombat = actionDetails ? this.combatRowEstimate(currentAction, actionDetails) : null;
                if (currentCombat) {
                    // A counted fight spends nothing from the ledger, and its value comes from the
                    // same simulated reading its time does rather than from the profit pass below
                    this.addCombatValue(valueTally, currentCombat);
                    this.addQueueXp(xpTally, this.combatRowXp(currentCombat));
                    if (currentCombat.kind === 'estimate') {
                        accumulatedTime += currentCombat.seconds;
                        hasEstimate = true;
                        usesSimRate = true;
                    } else {
                        hasUnknown = true;
                    }
                } else if (actionDetails) {
                    const isEnhancing = actionDetails.type === '/action_types/enhancing';

                    // Check if infinite BEFORE calculating count
                    const isInfinite = !currentAction.hasMaxCount || currentAction.actionHrid.includes('/combat/');

                    let actionTimeSeconds = 0; // Time spent on this action (for profit calculation)
                    let count = 0; // Queued action count for profit calculation
                    let baseActionsNeeded = 0; // Time-consuming actions for time calculation
                    let wholeSeconds = 0; // As actionTimeSeconds, without taking off the time already spent

                    if (isEnhancing) {
                        // Enhancing: use enhancement-specific time calculation, capped at what
                        // its per-attempt costs can pay for like every other counted row
                        const enhancingTime = this.calculateEnhancingQueueTime(
                            currentAction,
                            actionDetails,
                            inventoryLookup,
                            { limitCountedByMaterials: true }
                        );
                        if (enhancingTime) {
                            count = enhancingTime.count;
                            actionTimeSeconds = enhancingTime.totalTime;
                            accumulatedTime += enhancingTime.totalTime;
                            // As in the queued-row branch below: the currently-running action
                            // can rest on the same expected-protection-draw estimate a queued
                            // row can, and the total must carry the mark for it too.
                            if (enhancingTime.materialLimitIsEstimated === true) {
                                hasEstimate = true;
                                hasMaterialLimitEstimate = true;
                            }
                        } else if (isInfinite) {
                            hasInfinite = true;
                            this.markValueUnbounded(valueTally, actionDetails);
                        }
                    } else if (isInfinite) {
                        // Check for material limit on infinite actions
                        const artisanBonus = this.getArtisanBonusForAction(actionDetails, currentAction);

                        // Calculate action stats to get efficiency
                        const timeData = this.calculateActionTime(
                            actionDetails,
                            currentAction.actionHrid,
                            currentAction
                        );
                        if (timeData) {
                            const { actionTime } = timeData;
                            const limitResult = this.calculateMaterialLimit(
                                actionDetails,
                                inventoryLookup,
                                artisanBonus,
                                currentAction
                            );

                            // Not `|| null`: a limit of 0 is a real answer (the bag is empty),
                            // and coercing it to null would report the action as infinite
                            const materialLimit = limitResult ? limitResult.maxActions : null;

                            // As in the queued-row branch below: an estimated cap on the
                            // currently-running action must reach the total's mark too.
                            if (limitResult?.isEstimated === true) {
                                hasEstimate = true;
                                hasMaterialLimitEstimate = true;
                            }

                            if (materialLimit === null) {
                                // Endless and unbounded: no count, so no figure, and the total
                                // must not print as if this row were worth nothing
                                hasInfinite = true;
                                this.markValueUnbounded(valueTally, actionDetails);
                            }

                            if (materialLimit !== null) {
                                // Material-limited infinite action - calculate time
                                count = materialLimit; // Max queued actions based on materials
                                baseActionsNeeded = this.baseActionsForRow(
                                    actionDetails,
                                    currentAction,
                                    count,
                                    timeData,
                                    inventoryLookup
                                );
                                const elapsedInCurrentUnit = dataManager.getElapsedSecondsInCurrentUnit(
                                    currentAction.id,
                                    currentAction.currentCount,
                                    actionTime
                                );
                                const totalTime = Math.max(0, baseActionsNeeded * actionTime - elapsedInCurrentUnit);
                                accumulatedTime += totalTime;
                                actionTimeSeconds = totalTime;
                                wholeSeconds = baseActionsNeeded * actionTime;
                            }
                        } else {
                            // Could not calculate action time
                            hasInfinite = true;
                            this.markValueUnbounded(valueTally, actionDetails);
                        }
                    } else {
                        // Counted row: shown for what its materials can actually buy, the same
                        // rule the shared helper applies for the queue tooltip. This block
                        // duplicates that timing logic inline; the two must stay in step.
                        const capped = this.capCountedRequestByMaterials(
                            currentAction.maxCount - currentAction.currentCount,
                            actionDetails,
                            inventoryLookup,
                            currentAction
                        );
                        count = capped.count;
                        // As in the queued-row branch below: an estimated cap on the
                        // currently-running action must reach the total's mark too.
                        if (capped.isEstimated) {
                            hasEstimate = true;
                            hasMaterialLimitEstimate = true;
                        }
                        const timeData = this.calculateActionTime(
                            actionDetails,
                            currentAction.actionHrid,
                            currentAction
                        );
                        if (timeData) {
                            const { actionTime } = timeData;

                            // Calculate time-consuming actions needed
                            baseActionsNeeded = this.baseActionsForRow(
                                actionDetails,
                                currentAction,
                                count,
                                timeData,
                                inventoryLookup
                            );
                            const elapsedInCurrentUnit = dataManager.getElapsedSecondsInCurrentUnit(
                                currentAction.id,
                                currentAction.currentCount,
                                actionTime
                            );
                            const totalTime = Math.max(0, baseActionsNeeded * actionTime - elapsedInCurrentUnit);
                            accumulatedTime += totalTime;
                            actionTimeSeconds = totalTime;
                            wholeSeconds = baseActionsNeeded * actionTime;
                        }
                    }

                    // The current action runs before every queued row, so its materials are
                    // gone by the time those rows are costed.
                    //
                    // No `isTrulyInfinite` is passed, deliberately. The flag the helper
                    // wants means "endless AND unbounded by materials"; the `isInfinite`
                    // in scope here only means "queued with no count", which is also true
                    // of a Repeat-∞ action that materials cap at 27k actions — and that
                    // one must spend. Passing it would silence exactly the case that has
                    // to be charged. `count` is 0 for an action with no count, so the
                    // helper's own `performed <= 0` guard is what stops the endless case,
                    // and a material-limited one still spends what it performs.
                    const currentNeed = this.queueCatalystNeed(actionDetails, currentAction, catalystLedger);
                    this.addCatalystNeed(catalystTally, currentNeed);
                    this.deductQueueActionMaterials(
                        catalystLedger,
                        actionDetails,
                        currentAction,
                        { count: currentNeed ? currentNeed.attempts : count },
                        { ignoreCatalyst: true }
                    );
                    this.deductQueueActionMaterials(inventoryLookup, actionDetails, currentAction, { count });

                    // The running action has no row of its own in the edit menu, but it is part of
                    // every total the footer prints, so its experience is folded in here. A count
                    // of 0 — endless and unbounded — has no total, and marks the tally short.
                    this.addQueueXp(xpTally, this.skillingRowXp(currentAction.actionHrid, count, currentAction));

                    // Store action for profit calculation (done async after UI renders)
                    // Skip enhancing actions — no profit applies. Gated on the actions left, not the time:
                    // a last unit already past its estimated time floors to 0 seconds but still pays
                    if (baseActionsNeeded > 0 && !isEnhancing) {
                        // A copy of the whole action, so nothing the profit pass reads can be left
                        // behind: without `id` the running row was no longer recognised as running
                        // and its Profit used the saved loadout while its time used the worn gear.
                        // A copy, not the action itself: the sell-tax marks key on this object.
                        actionsToCalculate.push({
                            ...currentAction,
                            timeSeconds: actionTimeSeconds,
                            rateSeconds: wholeSeconds,
                            count: count,
                            baseActionsNeeded: baseActionsNeeded,
                        });
                    }
                }
            }

            // Now process queued actions by reading from each div
            // Each div shows a queued action, and we match it to cache by name
            // Track used action IDs to prevent duplicate matching (e.g., two identical infinite actions)
            const usedActionIds = new Set();

            // CRITICAL FIX: Always mark current action as used to prevent queue from matching it
            // The isCurrentActionInQueue flag only controls whether we add current action time to total
            if (currentAction) {
                usedActionIds.add(currentAction.id);
            }

            for (let divIndex = 0; divIndex < actionDivs.length; divIndex++) {
                const actionDiv = actionDivs[divIndex];

                // Match this div's action from the cache (excluding already-matched actions)
                const actionObj = this.matchActionFromDiv(actionDiv, currentActions, usedActionIds);

                if (!actionObj) {
                    // Could not match action - show unknown
                    const timeDiv = document.createElement('div');
                    timeDiv.className = 'mwi-queue-action-time';
                    timeDiv.style.cssText = `
                        color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                        font-size: 0.85em;
                        margin-top: 2px;
                    `;
                    timeDiv.textContent = '[Unknown action]';
                    hasUnknown = true;
                    unmatchedRows++;

                    const actionTextContainer = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
                    if (actionTextContainer) {
                        actionTextContainer.appendChild(timeDiv);
                    } else {
                        actionDiv.appendChild(timeDiv);
                    }

                    continue;
                }

                // Mark this action as used for subsequent divs
                usedActionIds.add(actionObj.id);

                const actionDetails = dataManager.getActionDetails(actionObj.actionHrid);
                if (!actionDetails) {
                    console.warn('[Action Time Display] Unknown queued action:', actionObj.actionHrid);
                    continue;
                }
                const isReachable = !hasInfinite;

                // A counted fight: timed from the last all-zones sim, or read as unknown
                const combat = this.combatRowEstimate(actionObj, actionDetails);
                if (combat) {
                    let combatText = combat.text;
                    if (combat.kind === 'estimate') {
                        if (isReachable) {
                            accumulatedTime += combat.seconds;
                            hasEstimate = true;
                            usesSimRate = true;
                        }
                        if (!hasInfinite && !hasUnknown) {
                            combatText += buildQueueCompletionText(accumulatedTime, true);
                        }
                    } else {
                        hasUnknown = true;
                    }

                    const combatDiv = document.createElement('div');
                    combatDiv.className = 'mwi-queue-action-time';
                    combatDiv.style.cssText = `
                    color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                    font-size: 0.85em;
                    margin-top: 2px;
                `;
                    combatDiv.textContent = combatText;
                    combatDiv.title = combat.title;
                    const combatTextContainer = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
                    (combatTextContainer || actionDiv).appendChild(combatDiv);
                    this.appendZoneSimLine(actionDiv, actionObj, actionDetails);
                    this.appendCombatRowProfit(actionDiv, combat);
                    if (isReachable) this.addCombatValue(valueTally, combat);
                    const combatXp = this.combatRowXp(combat);
                    this.appendQueueRowXp(actionDiv, combatXp);
                    if (isReachable) this.addQueueXp(xpTally, combatXp);
                    continue;
                }

                const isEnhancing = actionDetails.type === '/action_types/enhancing';
                // A counted fight has already `continue`d above, so this only ever catches a
                // `Fight ∞` row — whose experience comes from its stored reading, not from
                // `experienceGain`, which a combat action does not carry
                const isCombatRow =
                    actionDetails.type === '/action_types/combat' || actionObj.actionHrid.includes('/combat/');

                // Check if infinite BEFORE calculating count
                const isInfinite = !actionObj.hasMaxCount || actionObj.actionHrid.includes('/combat/');

                let totalTime;
                let actionTimeSeconds = 0;
                let baseActionsNeeded = 0;
                let count = 0;
                let isTrulyInfinite = false;
                let materialLimit = null;
                let limitType = null;
                let materialLimitIsEstimated = false;

                if (isEnhancing) {
                    // Enhancing: use enhancement-specific time calculation, capped at what its
                    // per-attempt costs can pay for like every other counted row
                    const enhancingTime = this.calculateEnhancingQueueTime(actionObj, actionDetails, inventoryLookup, {
                        limitCountedByMaterials: true,
                    });
                    if (enhancingTime) {
                        count = enhancingTime.count;
                        totalTime = enhancingTime.totalTime;
                        actionTimeSeconds = enhancingTime.totalTime;
                        if (isReachable) accumulatedTime += enhancingTime.totalTime;
                        // Only when the cap bound, as in the non-enhancing branch below
                        if (enhancingTime.limitType) {
                            materialLimit = enhancingTime.limitCount;
                            limitType = enhancingTime.limitType;
                        }
                        // As in the shared helper: the estimate marker is not tied to a named
                        // channel, because an uncounted row's figure is the material limit itself
                        if (enhancingTime.materialLimitIsEstimated === true) {
                            materialLimitIsEstimated = true;
                        }
                    } else if (isInfinite) {
                        isTrulyInfinite = true;
                        hasInfinite = true;
                        totalTime = Infinity;
                    } else {
                        totalTime = 0;
                    }
                } else {
                    // Non-enhancing: use standard calculation
                    // Calculate action time first to get efficiency
                    const timeData = this.calculateActionTime(actionDetails, actionObj.actionHrid, actionObj);
                    if (!timeData) continue;

                    const { actionTime } = timeData;

                    // Calculate material limit for infinite actions
                    if (isInfinite) {
                        const artisanBonus = this.getArtisanBonusForAction(actionDetails, actionObj);

                        const limitResult = this.calculateMaterialLimit(
                            actionDetails,
                            inventoryLookup,
                            artisanBonus,
                            actionObj
                        );

                        if (limitResult) {
                            materialLimit = limitResult.maxActions;
                            limitType = limitResult.limitType;
                            materialLimitIsEstimated = limitResult.isEstimated === true;
                        }
                    }

                    // Determine if truly infinite (no material limit)
                    isTrulyInfinite = isInfinite && materialLimit === null;

                    if (isTrulyInfinite) {
                        hasInfinite = true;
                    }

                    // Calculate count for finite actions or material-limited infinite actions
                    if (!isInfinite) {
                        // As in the shared helper: a counted row is displayed for what it can
                        // actually run. `materialLimit` is set only when the cap binds, so an
                        // unlimited counted row keeps its plain `[time]` bracket.
                        const capped = this.capCountedRequestByMaterials(
                            actionObj.maxCount - actionObj.currentCount,
                            actionDetails,
                            inventoryLookup,
                            actionObj
                        );
                        count = capped.count;
                        if (capped.limitType !== null) {
                            materialLimit = capped.count;
                            limitType = capped.limitType;
                            materialLimitIsEstimated = capped.isEstimated;
                        }
                    } else if (materialLimit !== null) {
                        count = materialLimit;
                    }

                    // Calculate total time for this action
                    if (isTrulyInfinite) {
                        totalTime = Infinity;
                    } else {
                        // Calculate time-consuming actions needed
                        baseActionsNeeded = this.baseActionsForRow(
                            actionDetails,
                            actionObj,
                            count,
                            timeData,
                            inventoryLookup
                        );
                        totalTime = baseActionsNeeded * actionTime;
                        if (isReachable) accumulatedTime += totalTime;
                        actionTimeSeconds = totalTime;
                    }
                }

                // Read before this row spends its materials: its own input and coins cap it
                const catalystNeed = this.queueCatalystNeed(actionDetails, actionObj, catalystLedger);
                this.addCatalystNeed(catalystTally, catalystNeed, !isReachable);
                this.deductQueueActionMaterials(
                    catalystLedger,
                    actionDetails,
                    actionObj,
                    { count: catalystNeed ? catalystNeed.attempts : count, isTrulyInfinite },
                    { ignoreCatalyst: true }
                );

                // Spend this row's materials before the next row is costed — the queue runs in
                // order, so without this every row claims the whole starting bag
                this.deductQueueActionMaterials(inventoryLookup, actionDetails, actionObj, {
                    count,
                    isTrulyInfinite,
                });

                // Store action for profit calculation (done async after UI renders)
                // Skip enhancing actions — no profit applies
                if (actionTimeSeconds > 0 && !isTrulyInfinite && !isEnhancing) {
                    // A copy of the whole action (its id, loadout and catalyst included), as for the
                    // running row above; the computed figures override the game's own fields
                    actionsToCalculate.push({
                        ...actionObj,
                        timeSeconds: actionTimeSeconds,
                        count: count,
                        baseActionsNeeded: baseActionsNeeded,
                        isReachable,
                        divIndex: divIndex, // Store index to match back to DOM element
                    });
                }

                if (isReachable && materialLimitIsEstimated) {
                    hasEstimate = true;
                    hasMaterialLimitEstimate = true;
                }

                // Format completion time
                let completionText = '';
                if (!hasInfinite && !hasUnknown && !isTrulyInfinite) {
                    completionText = buildQueueCompletionText(accumulatedTime, hasEstimate);
                }

                // Create time display element
                const timeDiv = document.createElement('div');
                timeDiv.className = 'mwi-queue-action-time';
                timeDiv.style.cssText = `
                    color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                    font-size: 0.85em;
                    margin-top: 2px;
                `;

                if (isTrulyInfinite) {
                    timeDiv.textContent = '[∞]';
                } else if (isInfinite && materialLimit !== null) {
                    // Material-limited infinite action
                    let limitLabel = '';
                    if (limitType === 'gold') {
                        limitLabel = 'gold';
                    } else if (limitType && limitType.startsWith('material:')) {
                        limitLabel = 'mat';
                    } else if (limitType && limitType.startsWith('upgrade:')) {
                        limitLabel = 'upgrade';
                    } else {
                        limitLabel = 'max';
                    }
                    const timeStr = timeReadable(totalTime);
                    const mark = materialLimitIsEstimated ? '~' : '';
                    timeDiv.textContent = `[${timeStr} · ${limitLabel}: ${mark}${formatLargeNumber(materialLimit)}]${completionText}`;
                } else {
                    const timeStr = timeReadable(totalTime);
                    timeDiv.textContent = `[${timeStr}]${completionText}`;
                }

                // Find the actionText container and append inside it
                const actionTextContainer = actionDiv.querySelector('[class*="QueuedActions_actionText"]');
                if (actionTextContainer) {
                    actionTextContainer.appendChild(timeDiv);
                } else {
                    // Fallback: append to action div
                    actionDiv.appendChild(timeDiv);
                }

                // A Fight ∞ row: no time to give, but the header's button can still fetch it a
                // rate, and a rate is a profit per hour even with no total to put it against
                if (isTrulyInfinite) {
                    this.appendZoneSimLine(actionDiv, actionObj, actionDetails);
                    const infiniteCombat = this.combatRowReading(actionObj, actionDetails);
                    if (infiniteCombat) {
                        this.appendCombatRowProfit(actionDiv, infiniteCombat);
                        if (isReachable) this.addCombatValue(valueTally, infiniteCombat);
                        const infiniteXp = this.combatRowXp(infiniteCombat);
                        this.appendQueueRowXp(actionDiv, infiniteXp);
                        // A rate with no run to apply it to: the row shows the rate, the total
                        // goes short, exactly as it does for the profit figure beside it
                        if (isReachable) this.addQueueXp(xpTally, infiniteXp);
                    } else if (isReachable) {
                        // Nothing to value this row by, and it never ends: the total says so
                        this.markValueUnbounded(valueTally, actionDetails);
                    }
                }

                // Create empty profit div for this action (will be populated asynchronously)
                // Skip enhancing actions — no profit applies
                if (
                    !isTrulyInfinite &&
                    actionTimeSeconds > 0 &&
                    !isEnhancing &&
                    config.getSettingValue('actionQueue_showValue', true)
                ) {
                    const profitDiv = document.createElement('div');
                    profitDiv.className = 'mwi-queue-action-profit';
                    profitDiv.dataset.divIndex = divIndex;
                    profitDiv.style.cssText = `
                        color: var(--text-color-secondary, ${config.COLOR_TEXT_SECONDARY});
                        font-size: 0.85em;
                        margin-top: 2px;
                    `;
                    // Leave empty - will be filled by async calculation
                    profitDiv.textContent = '';

                    if (actionTextContainer) {
                        actionTextContainer.appendChild(profitDiv);
                    } else {
                        actionDiv.appendChild(profitDiv);
                    }
                }

                // Every non-combat row's experience, endless ones included, under the profit line
                // the async pass will fill. It comes from game data rather than from a simulation,
                // so it is known the moment the row is drawn and needs no second pass. A row that
                // never ends has a rate but no total, and marks the footer short the way its
                // profit line already does.
                if (!isCombatRow) {
                    const skillXp = this.skillingRowXp(actionObj.actionHrid, isTrulyInfinite ? 0 : count, actionObj);
                    this.appendQueueRowXp(actionDiv, skillXp);
                    if (isReachable) this.addQueueXp(xpTally, skillXp);
                }
                this.appendQueueRowCatalysts(actionDiv, catalystNeed);
            }

            // One button for the whole queue, above the rows it covers
            this.appendQueueSimHeader(queueMenu);

            // Add total time at bottom (includes current action + all queued)
            const totalDiv = document.createElement('div');
            totalDiv.id = 'mwi-queue-total-time';
            totalDiv.style.cssText = `
                color: var(--text-color-primary, ${config.COLOR_TEXT_PRIMARY});
                font-weight: bold;
                margin-top: 12px;
                padding: 8px;
                border-top: 1px solid var(--border-color, ${config.COLOR_BORDER});
                text-align: center;
            `;

            // Build total time text
            // Marked whenever any row it sums was itself an estimate — a simulated combat rate,
            // a material limit resting on an expected draw, or both — so a queue with neither
            // reads exactly as it always has
            const simMark = hasEstimate ? '~' : '';
            let totalText = '';
            if (hasInfinite) {
                // Show finite time first, then add infinity indicator
                if (accumulatedTime > 0) {
                    totalText = `Total time: ${simMark}${timeReadable(accumulatedTime)} + [∞]`;
                } else {
                    totalText = 'Total time: [∞]';
                }
            } else if (hasUnknown) {
                // Not [∞]: a counted fight does end, the queue just cannot say when
                totalText =
                    accumulatedTime > 0
                        ? `Total time: ${simMark}${timeReadable(accumulatedTime)} + [?]`
                        : 'Total time: [?]';
            } else {
                totalText = `Total time: ${simMark}${timeReadable(accumulatedTime)}`;
            }

            // Total XP and the catalysts are written here rather than only in the async pass
            // because they need nothing from the market: a queue with the value line switched off,
            // or with nothing the market can answer, still shows them.
            const footerParts = {
                xp: this.queueXpTotalPart(xpTally),
                catalysts: this.queueCatalystTotalPart(catalystTally, heldAtStart),
                noteOpen,
            };
            if (unmatchedRows > 0) totalDiv.title = this.unmatchedRowsTitle(unmatchedRows);

            // Say why the total is marked when a material limit is the reason (or part of it) —
            // the sim-rate case is already explained on the combat row itself
            if (hasMaterialLimitEstimate) {
                const estimateTitle = usesSimRate
                    ? 'Estimated, not measured: includes both a simulated combat rate and a material limit resting on an expected draw.'
                    : 'Estimated, not measured: a material limit in this total rests on an expected draw, not a guaranteed count.';
                totalDiv.title = totalDiv.title ? `${totalDiv.title} ${estimateTitle}` : estimateTitle;
            }

            // After the title, which each figure carries too
            renderQueueFooter(totalDiv, { timeText: totalText, ...footerParts });

            // Insert after queue menu
            queueMenu.insertAdjacentElement('afterend', totalDiv);

            // Calculate profit asynchronously (non-blocking). The combat rows have no market
            // calculation to wait for, but their total is written by the same pass so the panel
            // only ever shows one value line.
            const marketRows = actionsToCalculate.length > 0 && marketAPI.isLoaded();
            // `incomplete` alone is not enough to start the pass: with nothing to total, there
            // is no figure for a `+ [?]` to qualify, and the value line stays off entirely — the
            // same as a queue of nothing but fights with no simulated rate.
            if ((marketRows || valueTally.hasAny) && config.getSettingValue('actionQueue_showValue', true)) {
                // Async will handle observer reconnection after updates complete
                shouldReconnectObserver = false;
                this.calculateAndDisplayTotalProfit(
                    totalDiv,
                    marketRows ? actionsToCalculate : [],
                    totalText,
                    queueMenu,
                    valueTally,
                    footerParts
                );
            }
        } catch (error) {
            console.error('[Toolasha] Error injecting queue times:', error);
        } finally {
            // Reconnect observer only if async didn't take over
            if (shouldReconnectObserver) {
                this.setupQueueMenuObserver(queueMenu);
            }
        }
    }

    /**
     * Calculate and display total profit asynchronously (non-blocking)
     * @param {HTMLElement} totalDiv - The total display div element
     * @param {Array} actionsToCalculate - Array of {actionHrid, timeSeconds, count, baseActionsNeeded, divIndex} objects
     * @param {string} baseText - Base text (time) to prepend
     * @param {HTMLElement} queueMenu - Queue menu element to reconnect observer after updates
     * @param {{total: number, hasAny: boolean, incomplete: boolean}} [valueTally] - What the
     *   rows the market pass cannot answer contribute, and whether any row had no figure to
     *   contribute at all — a fight with no simulated rate, or a row that runs forever with
     *   nothing to bound it
     * @param {Object} [footerParts] - The XP and catalyst parts of {@link renderQueueFooter}, redrawn
     *   alongside the value so the footer never loses them when this pass replaces the total's markup
     */
    async calculateAndDisplayTotalProfit(
        totalDiv,
        actionsToCalculate,
        baseText,
        queueMenu,
        valueTally = null,
        footerParts = {}
    ) {
        // Generate unique ID for this calculation to prevent race conditions
        const calculationId = Date.now() + Math.random();
        this.activeProfitCalculationId = calculationId;

        try {
            let totalProfit = 0;
            let hasProfitData = false;
            let hasIncompleteProfitData = Boolean(valueTally?.incomplete);
            let hasSellTaxExcluded = false;
            // The total's rate divides by the time of exactly the rows the total counts
            let profitSeconds = 0;
            let hasUntimedProfit = false;

            // Create all profit calculation promises at once (parallel execution)
            const profitPromises = actionsToCalculate.map(
                (action) =>
                    Promise.race([
                        this.calculateProfitForAction(action),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 500)),
                    ]).catch(() => null) // Convert rejections to null
            );

            // Wait for all calculations to complete in parallel
            const results = await Promise.allSettled(profitPromises);

            // Check if this calculation is still valid (character might have switched)
            if (this.activeProfitCalculationId !== calculationId) {
                return;
            }

            // Aggregate results and update individual action profit displays
            results.forEach((result, index) => {
                const actionProfit = result.status === 'fulfilled' && result.value !== null ? result.value : null;

                if (actionProfit !== null) {
                    // Update individual action's profit display
                    const action = actionsToCalculate[index];
                    if (action.isReachable !== false) {
                        totalProfit += actionProfit;
                        hasProfitData = true;
                        const seconds = action.rateSeconds ?? action.timeSeconds;
                        if (Number.isFinite(seconds) && seconds > 0) profitSeconds += seconds;
                        else hasUntimedProfit = true;
                        if (this._sellTaxExcludedRows.has(action)) hasSellTaxExcluded = true;
                    }
                    if (action.divIndex !== undefined) {
                        const profitDiv = document.querySelector(
                            `.mwi-queue-action-profit[data-div-index="${action.divIndex}"]`
                        );
                        if (profitDiv) {
                            const profitColor =
                                actionProfit >= 0
                                    ? config.getSettingValue('color_profit', '#4ade80')
                                    : config.getSettingValue('color_loss', '#f87171');
                            // A minus, not a bare number: the colour alone carried the sign, and a
                            // loss read as a gain to anyone who could not tell the two reds apart
                            const profitSign = actionProfit >= 0 ? '+' : '-';
                            const valueLabel =
                                config.getSettingValue('actionQueue_valueMode', 'profit') === 'estimated_value'
                                    ? 'Value'
                                    : 'Profit';
                            let html = `${queueValueLabelHtml(valueLabel)}<span style="color: ${profitColor};">${profitSign}${formatLargeNumber(Math.abs(Math.round(actionProfit)))}${queueRateText(actionProfit, action.timeSeconds)}</span>`;
                            html += sellTaxMarkerHtml(this._sellTaxExcludedRows.has(action), config.COLOR_WARNING);
                            html += this.buildQueueCoinifyCashLine(action);
                            profitDiv.innerHTML = html;
                        }
                    }
                } else {
                    const action = actionsToCalculate[index];
                    if (action.isReachable !== false) hasIncompleteProfitData = true;
                    // No Profit line (unknown, never a zero), but a coinify row's Cash does not
                    // depend on the price of what went in, so it still shows
                    if (action.divIndex !== undefined) {
                        const cashHtml = this.buildQueueCoinifyCashLine(action).replace(/^<br>/, '');
                        const profitDiv = cashHtml
                            ? document.querySelector(`.mwi-queue-action-profit[data-div-index="${action.divIndex}"]`)
                            : null;
                        if (profitDiv) profitDiv.innerHTML = cashHtml;
                    }
                }
            });

            // The combat rows' own figures, out of the same simulated readings that timed them
            if (valueTally?.hasAny) {
                totalProfit += valueTally.total;
                hasProfitData = true;
                if (valueTally.untimed || !valueTally.seconds) hasUntimedProfit = true;
                else profitSeconds += valueTally.seconds;
            }

            // Update display with value
            if (hasProfitData || hasIncompleteProfitData) {
                // Get value mode setting to determine label and color
                const valueMode = config.getSettingValue('actionQueue_valueMode', 'profit');
                const isEstimatedValue = valueMode === 'estimated_value';

                // Estimated value is always positive (revenue), so always use profit color
                // Profit can be negative, so use appropriate color
                const valueColor =
                    isEstimatedValue || totalProfit >= 0
                        ? config.getSettingValue('color_profit', '#4ade80')
                        : config.getSettingValue('color_loss', '#f87171');
                // As on the rows: a negative total says so in the number, not only in its colour
                const valueSign = totalProfit >= 0 ? '+' : '-';
                const valueLabel = isEstimatedValue ? 'Estimated value' : 'Total profit';
                // Said in the figure itself, so a gross value is never read as profit
                const valueWord = isEstimatedValue ? ' value' : '';
                const rate = hasUntimedProfit ? '' : queueRateText(totalProfit, profitSeconds);
                // A row that could not be valued — a fight with no simulated rate, or one that
                // runs forever with nothing to bound it — leaves the total short, and says so the
                // way the time total says it: `+ [?]`, not a quietly smaller number
                const incomplete = hasIncompleteProfitData ? ' + [?]' : '';
                const amount = hasProfitData
                    ? `<span style="color: ${valueColor};">${gapMark(valueTally, { revenue: isEstimatedValue })}${valueSign}${formatLargeNumber(Math.abs(Math.round(totalProfit)))}${valueWord}${rate}</span>${incomplete}${sellTaxMarkerHtml(hasSellTaxExcluded, config.COLOR_WARNING)}`
                    : `<span style="color: #aaa;">${isEstimatedValue ? 'value' : 'profit'} unknown</span>`;
                renderQueueFooter(totalDiv, {
                    ...footerParts,
                    timeText: baseText,
                    value: {
                        name: valueLabel,
                        html: amount,
                        why: hasProfitData
                            ? ''
                            : 'nothing in this total has both an end and a known value. Actions behind an endless one are not counted.',
                    },
                });
            }
        } catch (error) {
            console.warn('[Action Time Display] Error calculating total profit:', error);
        } finally {
            // CRITICAL: Reconnect mutation observer after ALL DOM updates are complete
            // This prevents infinite loop by ensuring observer only reconnects once all profit divs are updated
            this.setupQueueMenuObserver(queueMenu);
        }
    }

    /**
     * Calculate profit or estimated value for a single action based on action count
     * @param {Object} action - Action object with {actionHrid, timeSeconds, count, baseActionsNeeded}
     * @returns {Promise<number|null>} Total value (profit or revenue) or null if unavailable
     */
    async calculateProfitForAction(action) {
        this._sellTaxExcludedRows.delete(action);
        const actionDetails = dataManager.getActionDetails(action.actionHrid);
        if (!actionDetails) {
            return null;
        }

        const valueMode = config.getSettingValue('actionQueue_valueMode', 'profit');

        // Get profit data (already has profitPerAction calculated)
        let profitData = null;
        let isAlchemy = false;

        if (actionDetails.type === '/action_types/alchemy' && action.primaryItemHash) {
            profitData = this.calculateAlchemyProfitForAction(action);
            isAlchemy = !!profitData;
        }

        if (!profitData) {
            // The row's own gear and drinks (null for a row with no loadout id: the default pick)
            const actionContext = this.queuedActionContext(actionDetails, action);
            const gatheringProfit = await calculateGatheringProfit(action.actionHrid, { actionContext });
            if (gatheringProfit) {
                profitData = gatheringProfit;
            } else if (actionDetails.outputItems?.[0]?.itemHrid) {
                // Named, because the panel is showing one action: without it the calculator
                // could answer about a different recipe that happens to yield the same item
                profitData = await profitCalculator.calculateProfit(actionDetails.outputItems[0].itemHrid, {
                    actionHrid: action.actionHrid,
                    upgradeItemLevel: this.getProductionUpgradeLevel(actionDetails, action),
                    actionContext,
                });
            }
        }

        if (!profitData) {
            return null;
        }

        const hasMissingPriceData = Boolean(
            profitData.hasMissingPrices || (isAlchemy && profitData.unpricedOutputs?.length > 0)
        );
        const hasMissingRevenuePrices = isAlchemy
            ? hasMissingPriceData
            : profitData.baseOutputs
              ? [
                    ...(profitData.baseOutputs || []),
                    ...(profitData.gourmetBonuses || []),
                    ...(profitData.processingConversions || []),
                    ...(profitData.bonusRevenue?.bonusDrops || []),
                ].some((output) => output.missingPrice) || Boolean(profitData.bonusRevenue?.hasMissingPrices)
              : (profitData.outputPriceMissing && !profitData.outputPriceEstimated) ||
                Boolean(profitData.bonusRevenue?.hasMissingPrices) ||
                (profitData.bonusRevenue?.bonusDrops || []).some((drop) => drop.missingPrice);

        if (hasMissingPriceData && (valueMode !== 'estimated_value' || hasMissingRevenuePrices)) {
            return null;
        }

        const actionsCount = action.count ?? 0;
        if (!actionsCount) {
            return 0;
        }

        if (typeof profitData.actionsPerHour !== 'number') {
            return null;
        }

        if (isAlchemy) {
            // An alchemy row's revenue is net of the tax on each sold output, so under the personal-use
            // switch both its profit and its estimated value leave the tax out, and both are marked
            if (profitData.excludeSellTax) this._sellTaxExcludedRows.add(action);
            const profitPerAction = profitData.profitPerHour / profitData.actionsPerHour;
            const totalProfit = profitPerAction * actionsCount;
            if (valueMode === 'estimated_value') {
                const revenuePerAction = (profitData.revenuePerHour || 0) / profitData.actionsPerHour;
                return revenuePerAction * actionsCount;
            }
            return totalProfit;
        }

        // The row is flagged so the queue can mark a figure computed without the sell tax. Estimated
        // value is gross revenue, identical with or without the tax, so only profit mode is marked.
        if (profitData.excludeSellTax && valueMode !== 'estimated_value') this._sellTaxExcludedRows.add(action);

        // Drinks are charged over the row's own time, which counts the task badge and the levels gained on the way
        const hoursTaken = Number.isFinite(action.timeSeconds) ? action.timeSeconds / 3600 : null;

        if (profitData.baseOutputs) {
            const totals = calculateGatheringActionTotalsFromBase({
                actionsCount,
                hoursTaken,
                actionsPerHour: profitData.actionsPerHour,
                baseOutputs: profitData.baseOutputs,
                bonusDrops: profitData.bonusRevenue?.bonusDrops || [],
                processingRevenueBonusPerAction: profitData.processingRevenueBonusPerAction,
                processingConversions: profitData.processingConversions,
                gourmetRevenueBonusPerAction: profitData.gourmetRevenueBonusPerAction,
                drinkCostPerHour: profitData.drinkCostPerHour,
                efficiencyMultiplier: profitData.efficiencyMultiplier || 1,
                excludeSellTax: profitData.excludeSellTax,
            });
            return valueMode === 'estimated_value' ? totals.totalRevenue : totals.totalProfit;
        }

        const totals = calculateProductionActionTotalsFromBase({
            actionsCount,
            hoursTaken,
            actionsPerHour: profitData.actionsPerHour,
            outputAmount: profitData.outputAmount || 1,
            outputPrice: profitData.outputPrice,
            priceAfterTax: profitData.priceAfterTax,
            gourmetBonus: profitData.gourmetBonus || 0,
            bonusDrops: profitData.bonusRevenue?.bonusDrops || [],
            materialCosts: profitData.materialCosts,
            totalTeaCostPerHour: profitData.totalTeaCostPerHour,
            efficiencyMultiplier: profitData.efficiencyMultiplier || 1,
            excludeSellTax: profitData.excludeSellTax,
            prosperityCoinsPerAction: profitData.prosperityCoinsPerAction || 0,
        });

        return valueMode === 'estimated_value' ? totals.totalRevenue : totals.totalProfit;
    }

    /**
     * The catalyst a queued alchemy action carries, as the calculator's catalyst choice.
     *
     * Read from the action's own secondaryItemHash. The calculator's "live setup" reads the
     * catalyst slot of whichever alchemy panel happens to be open, which for a queued row is
     * another action's catalyst, or none at all when no alchemy panel is showing.
     *
     * @param {Object} action - The queued action
     * @returns {'none'|'typeSpecific'|'prime'} The catalyst choice
     */
    queuedCatalystChoice(action) {
        const { itemHrid } = this.parseItemHash(action?.secondaryItemHash || '');
        if (!itemHrid) return 'none';
        if (itemHrid === PRIME_CATALYST_HRID) return 'prime';
        return itemHrid.startsWith('/items/catalyst_of_') ? 'typeSpecific' : 'none';
    }

    /**
     * Calculate alchemy profit for a queued action using the alchemy profit calculator.
     * @param {Object} action - Action object with {actionHrid, primaryItemHash, secondaryItemHash}
     * @returns {Object|null} Profit data with profitPerHour and actionsPerHour, or null
     */
    calculateAlchemyProfitForAction(action) {
        const { itemHrid, level: enhancementLevel } = this.parseItemHash(action.primaryItemHash);
        if (!itemHrid) return null;

        const actionHrid = action.actionHrid;
        const catalystChoice = this.queuedCatalystChoice(action);

        // Gear, tea and the alchemy level come from the row's own loadout (null for a row with no loadout
        // id: the per-skill pick), the same context its time and success rate use; the running row reads
        // the gear worn now. The catalyst is the queued action's own. Coinify and decompose receive the
        // choice as their sixth argument, mirroring transmute's catalystChoice; a calculator
        // that does not read it falls back to the open panel's catalyst.
        const rowContext = this.queuedActionContext(dataManager.getActionDetails(actionHrid), action);
        // The bar and the queue follow the personal-use sell-tax switch, as their other rows do.
        const taxOptions = { honorExcludeSellTax: true };
        if (actionHrid === '/actions/alchemy/coinify') {
            return alchemyProfitCalculator.calculateCoinifyProfit(
                itemHrid,
                enhancementLevel || 0,
                true,
                null,
                rowContext,
                catalystChoice,
                null,
                taxOptions
            );
        } else if (actionHrid === '/actions/alchemy/transmute') {
            return alchemyProfitCalculator.calculateTransmuteProfit(
                itemHrid,
                true,
                null,
                catalystChoice,
                rowContext,
                enhancementLevel || 0,
                null,
                taxOptions
            );
        } else if (actionHrid === '/actions/alchemy/decompose') {
            return alchemyProfitCalculator.calculateDecomposeProfit(
                itemHrid,
                enhancementLevel || 0,
                true,
                null,
                rowContext,
                catalystChoice,
                null,
                taxOptions
            );
        } else if (actionHrid === '/actions/alchemy/unrefine') {
            return (
                alchemyProfitCalculator.calculateUnrefineProfit?.(
                    itemHrid,
                    enhancementLevel || 0,
                    true,
                    null,
                    rowContext,
                    taxOptions
                ) ?? null
            );
        }

        return null;
    }

    /**
     * The Cowbells line under a coinify Cash figure, when the setting is on and the bag has a
     * live price. Reads the market's raw ask — never the Iron Cow valuation `getItemPrice`
     * would substitute on an IC character — because this converts a coin total into units of a
     * tradable good, not into another value estimate.
     * @param {number} cash - Coins the row is expected to pay out (a total, or a rate — the
     *   suffix on the number is the caller's, this only names the unit it converts into)
     * @param {string} [suffix=''] - Appended after "Cowbells", e.g. '/hr' to match a rate line
     * @returns {string} HTML fragment, or empty when the setting is off or the bag is unpriced
     */
    buildCoinifyCowbellsLine(cash, suffix = '') {
        if (!config.getSettingValue('actionQueue_coinifyCashAsCowbells', false)) return '';
        const bagPrice = getRawMarketAskPrice(BAG_OF_10_COWBELLS_HRID);
        if (typeof bagPrice !== 'number' || bagPrice <= 0) return '';
        const cowbellPrice = bagPrice / 10;
        const cowbells = cash / cowbellPrice;
        return ` <span style="color:#888;">(≈ ${formatLargeNumber(Math.round(cowbells))} Cowbells${suffix})</span>`;
    }

    /**
     * "Cash" for a coinify action: the coins the coinify step itself pays out, as opposed to
     * Profit, which nets that against the value of the items coinified. Coins are never taxed,
     * so this is just the row's own success rate (the same catalyst/tea combo Profit already
     * used) times its coins-per-success figure, over however many attempts the row covers.
     * @param {Object} profitData - What `calculateCoinifyProfit` returned for this row
     * @param {number} attempts - Attempts the row covers — a counted/material-limited row's
     *   total, or (for a per-hour figure) its `actionsPerHour`
     * @returns {number|null} Coins, or null when the calculator gave no per-attempt figure
     */
    coinifyCashFor(profitData, attempts) {
        if (!profitData || typeof profitData.incomePerAttempt !== 'number') return null;
        if (typeof attempts !== 'number' || !Number.isFinite(attempts)) return null;
        return profitData.incomePerAttempt * attempts;
    }

    /**
     * The "Cash" line (plus its optional Cowbells line) for a queued coinify row, appended after
     * the row's own Profit line. Empty for every other action type, or when there is no
     * per-attempt figure at all (the item cannot be coinified). An unpriced input still has one:
     * the coins do not depend on what went in.
     * @param {Object} action - Queued action with {actionHrid, primaryItemHash, count}
     * @returns {string} HTML fragment (possibly empty)
     */
    buildQueueCoinifyCashLine(action) {
        if (action.actionHrid !== COINIFY_ACTION_HRID || !action.primaryItemHash) return '';
        const actionsCount = action.count ?? 0;
        if (!actionsCount) return '';

        // Price-independent: an unpriced input leaves Profit unknown, not the coins paid out
        const cashTotal = this.coinifyCashFor(this.alchemyRowMetrics(action), actionsCount);
        if (cashTotal === null) return '';

        const cashColor = config.getSettingValue('color_profit', '#4ade80');
        const tooltip =
            'Coins the coinify step pays out. Profit is lower because it subtracts the value of the items coinified.';
        let html =
            `<br><span style="color:#888;" title="${tooltip}">Cash:</span> ` +
            `<span style="color: ${cashColor};" title="${tooltip}">+${formatLargeNumber(Math.round(cashTotal))}</span>`;
        html += this.buildCoinifyCowbellsLine(cashTotal);
        return html;
    }

    /**
     * The action bar's coinify "Cash: +N/hr" line (and its Cowbells line), from the row's profit
     * result or, when the input is unpriced, the calculator's price-independent metrics.
     * @param {Object} action - The running coinify action
     * @param {Object|null} [profitData] - Its profit result, when there is one
     * @returns {string} HTML starting with `<br>`, or empty when there is no per-attempt figure
     */
    barCoinifyCashHtml(action, profitData = null) {
        const metrics = typeof profitData?.incomePerAttempt === 'number' ? profitData : this.alchemyRowMetrics(action);
        const cashPerHour = this.coinifyCashFor(metrics, metrics?.actionsPerHour);
        if (cashPerHour === null) return '';
        const cashColor = config.getSettingValue('color_profit', '#4ade80');
        const tooltip =
            'Coins the coinify step pays out. Profit is lower because it subtracts the value of the items coinified.';
        return (
            `<br><span style="color:#888;" title="${tooltip}">Cash:</span> ` +
            `<span style="color:${cashColor}; font-weight:600;" title="${tooltip}">+${formatLargeNumber(Math.round(cashPerHour))}/hr</span>` +
            this.buildCoinifyCowbellsLine(cashPerHour, '/hr')
        );
    }

    /**
     * Calculate and display profit in the action bar for the current action.
     * @param {Object} action - Current action object from dataManager
     * @param {number} remainingActions - Remaining queued actions (Infinity if unlimited)
     */
    /**
     * Blank the bar's profit line and cancel any calculation still in flight
     * for it — the header has moved to an action that has no profit to show
     * (the labyrinth, combat, nothing queued), and a calculation that started
     * for the previous one must not land on it.
     */
    clearBarProfit() {
        this.activeBarProfitId = null;
        if (this.profitElement) this.profitElement.innerHTML = '';
    }

    /**
     * Blank the "so far this run" line — same occasions as `clearBarProfit()`:
     * the header has moved to an action with nothing to show for it.
     */
    clearRunSoFar() {
        if (this.runElement) this.runElement.innerHTML = '';
        // Nothing is running for this row any more, so a change notification
        // that arrives before the header moves on must not repaint over this
        // blank with a pair from whatever ran before it.
        this._lastRunAction = null;
        this._lastRunActionDetails = null;
    }

    /**
     * Ask for a repaint of the "so far this run" row the next time
     * `item-flow-recorder.js` reports a change — a load landing, a completion
     * folding in, or rows clearing on a character switch.
     *
     * Leading-edge with a trailing catch-up: the first notification in a quiet
     * period redraws immediately (so the very first "recorder is ready" signal
     * shows up without delay), and any that arrive before the throttle window
     * closes are collapsed into one trailing redraw at the end of it, so a fast
     * gathering loop's stream of completions repaints the row a couple of times
     * a second rather than once per completion.
     */
    scheduleRunSoFarRedraw() {
        if (this._runSoFarRedrawTimer) {
            this._runSoFarRedrawPending = true;
            return;
        }
        this.redrawRunSoFar();
        this._runSoFarRedrawTimer = setTimeout(() => {
            this._runSoFarRedrawTimer = null;
            if (this._runSoFarRedrawPending) {
                this._runSoFarRedrawPending = false;
                this.redrawRunSoFar();
            }
        }, RUN_SO_FAR_REDRAW_THROTTLE_MS);
    }

    /** Repaint the run row for whatever it was last drawn for, if anything is still running. */
    redrawRunSoFar() {
        if (!this._lastRunAction || !this._lastRunActionDetails) return;
        this.updateRunSoFar(this._lastRunAction, this._lastRunActionDetails);
    }

    /**
     * "So far this run": actions completed and what the drops are worth at
     * today's prices, for the action currently running.
     *
     * Gathering only — foraging, woodcutting, milking — because that is all
     * `item-flow-recorder.js` watches; every other action type leaves the row
     * blank rather than guess. Synchronous and cheap: the recorder keeps its
     * rows in memory once loaded, so this never blocks a paint the way the
     * profit line's calculators do.
     *
     * `action.currentCount` is the game's own completions count for this
     * queued run — it counts from when the run itself started, not from when
     * the script did, unlike anything this component could track on its own.
     * A nonzero count with nothing recorded means recording began after the
     * run did (a reload, the feature toggled on, storage recovering from a
     * quota) — the row says so rather than print a lying zero. A run that
     * simply has not completed anything yet (count 0) is not that: it is
     * ordinary, and the row stays blank until it has something to show.
     *
     * A run only partly covered — recording started partway through it rather
     * than not at all, past `RUN_COVERAGE_TOLERANCE_MS` — is not shown beside
     * the game's whole-run `currentCount`: that pairing reads as if the whole
     * run earned a partial run's value. Instead the row names the recorded
     * window itself ("Since HH:MM: +value", with the date when that window began on
     * an earlier day) with no action count, since the
     * recorder does not store how many completions its window covers either.
     *
     * @param {Object} action - The running action
     * @param {Object} actionDetails - Its action details
     */
    updateRunSoFar(action, actionDetails) {
        if (!this.runElement) return;
        // Cached regardless of what follows, so a later item-flow-recorder change
        // notification (scheduleRunSoFarRedraw) can redraw exactly this call —
        // including the "nothing recorded yet" case below, which is the one a
        // redraw exists to correct.
        this._lastRunAction = action;
        this._lastRunActionDetails = actionDetails;
        if (!config.getSetting('actionBar_showProfit')) {
            this.runElement.innerHTML = '';
            return;
        }
        if (!GATHERING_ACTION_TYPES.includes(actionDetails.type)) {
            this.runElement.innerHTML = '';
            return;
        }

        const completed = Number(action.currentCount) || 0;
        if (completed <= 0) {
            this.runElement.innerHTML = '';
            return;
        }

        const run = action.id ?? action.actionHrid;
        const totals = itemFlowRecorder.getCachedRunGathering(run);

        if (!totals?.gained || Object.keys(totals.gained).length === 0) {
            this.runElement.innerHTML =
                '<span style="color:#888;">This run:</span> ' +
                '<span style="color:#888;">started before recording</span>';
            return;
        }

        // The same sale the panel's profit/hr assumes for a drop: the player's Sell side, net of market tax
        // (none for an Iron Cow, nor under the personal-use sell-tax exclusion)
        const untaxed = config.getSettingValue('profitCalc_excludeSellTax', false) === true;
        // A drop with no order on the Sell side (only a value-map estimate) is unpriced, as the panel's profit/hr
        // treats it: counted as nothing, and the figure is marked as a floor
        let unpriced = false;
        const value = lootEntryValue({ drops: totals.gained }, (itemHrid, level) => {
            const { price, estimated } = getItemPriceInfo(itemHrid, {
                enhancementLevel: level,
                context: 'profit',
                side: 'sell',
            });
            if (price === null || estimated) {
                unpriced = true;
                return null;
            }
            return untaxed ? price : calculatePriceAfterTax(price);
        });
        const color =
            value >= 0
                ? config.getSettingValue('color_profit', '#4ade80')
                : config.getSettingValue('color_loss', '#f87171');
        const sign = value >= 0 ? '+' : '';
        const valueHtml = `<span style="color:${color}; font-weight:600;"${unpriced ? ' title="Some drops have no order on your selling side and are counted as nothing"' : ''}>${sign}${formatLargeNumber(Math.abs(Math.round(value)))}${unpriced ? '*' : ''}</span>`;

        // `currentCount` is the game's whole-run figure; `totals` only ever covers what the
        // recorder actually watched. Pairing them is only honest when recording began at or
        // before the run did — otherwise a run that started long before the recorder was
        // watching reads as if a full run's worth of actions produced a partial run's value.
        // A gap within the tolerance is treated as full coverage: a reload, the feature being
        // turned on, or storage recovering from a quota all cost a few seconds, not minutes, so
        // this only distinguishes a run genuinely older than its first recorded stretch.
        const runStart = Date.parse(action.createdAt);
        // A run can also go on unwatched in the middle — the tab closed overnight while an
        // endless gather kept going offline — and the value then covers only the watched
        // stretches however early the first of them began
        const unwatchedInside = totals.unwatchedMs > 0;
        const coversWholeRun =
            !unwatchedInside && (!Number.isFinite(runStart) || totals.from - runStart <= RUN_COVERAGE_TOLERANCE_MS);

        if (coversWholeRun) {
            this.runElement.innerHTML =
                `<span style="color:#888;">This run:</span> ${completed.toLocaleString()} actions · ` + valueHtml;
            return;
        }

        // Partial coverage: show the recorded window's own value, honestly, with no action
        // count — the recorder does not store how many completions its window covers, and
        // pairing the game's whole-run count with this partial value is exactly the misreading
        // this branch exists to avoid.
        // An endless run's recording can reach back past midnight, and a bare clock time then
        // reads as today; the day is named only when it is not today, as completion times do.
        const fromDate = new Date(totals.from);
        const startedToday = fromDate.toDateString() === new Date().toDateString();
        const sinceTime = formatDateTime(fromDate, { includeDate: !startedToday, includeSeconds: false });
        const label = unwatchedInside ? `Watched since ${sinceTime}` : `Since ${sinceTime}`;
        this.runElement.innerHTML = `<span style="color:#888;">${label}:</span> ${valueHtml}`;
    }

    /**
     * What a gathering or production result spends on drinks an hour (0 for any other shape).
     * @param {Object|null} profitData - From the gathering or production profit calculator
     * @returns {number} Coins per hour
     */
    drinkCostPerHour(profitData) {
        const cost = Number(profitData?.baseOutputs ? profitData.drinkCostPerHour : profitData?.totalTeaCostPerHour);
        return Number.isFinite(cost) ? cost : 0;
    }

    /**
     * A profit result at the pace the action really runs at. The calculators know nothing of tasks, so while the
     * action is one, the worn task badge speeds up everything that is counted by the action, but not the drinks,
     * which are bought by the hour. The 3 second floor of an action still holds.
     * @param {string} actionHrid - The running action
     * @param {Object|null} profitData - From the profit calculators; never changed
     * @returns {{profitData: Object|null, sells: Array<Object>|null}} `sells` is what the faster pace has to sell, for
     *   the volume cap; null when the pace is the calculator's own
     */
    taskBadgePace(actionHrid, profitData) {
        const own = { profitData, sells: null };
        const { profitPerHour, actionsPerHour } = profitData ?? {};
        if (!(actionsPerHour > 0) || typeof profitPerHour !== 'number') return own;
        if (!dataManager.isTaskAction?.(actionHrid)) return own;
        const badge = 1 + (dataManager.getTaskSpeedBonus() || 0) / 100;
        const pace = Math.min(3600 / MIN_ACTION_TIME_SECONDS, actionsPerHour * badge) / actionsPerHour;
        if (!(pace > 1)) return own;
        const drinks = this.drinkCostPerHour(profitData);
        return {
            profitData: {
                ...profitData,
                actionsPerHour: actionsPerHour * pace,
                profitPerHour: (profitPerHour + drinks) * pace - drinks,
            },
            sells: sellsFromProfitData(profitData).map((sold) => ({ ...sold, unitsPerHour: sold.unitsPerHour * pace })),
        };
    }

    /**
     * Fill the action bar's "Profit: X/hr · remaining Y" line for the running action.
     * @param {Object} action - The running action
     * @param {number} remainingActions - Queued actions left, Infinity for an endless run
     * @param {number|null} [remainingSeconds] - The time shown for them, which the drinks are charged over
     * @returns {Promise<void>}
     */
    async updateActionBarProfit(action, remainingActions, remainingSeconds = null) {
        if (!this.profitElement) return;
        if (!config.getSetting('actionBar_showProfit')) {
            this.profitElement.innerHTML = '';
            return;
        }

        const calcId = Date.now() + Math.random();
        this.activeBarProfitId = calcId;

        try {
            const actionHrid = action.actionHrid;
            const actionDetails = dataManager.getActionDetails(actionHrid);
            if (!actionDetails) {
                this.profitElement.innerHTML = '';
                return;
            }

            let profitData = null;

            if (actionDetails.type === '/action_types/alchemy' && action.primaryItemHash) {
                profitData = this.calculateAlchemyProfitForAction(action);
            }

            if (!profitData) {
                const actionContext = this.queuedActionContext(actionDetails, action);
                const gatheringProfit = await calculateGatheringProfit(actionHrid, { actionContext });
                if (gatheringProfit) {
                    profitData = gatheringProfit;
                } else if (actionDetails.outputItems?.[0]?.itemHrid) {
                    profitData = await profitCalculator.calculateProfit(actionDetails.outputItems[0].itemHrid, {
                        actionHrid,
                        upgradeItemLevel: this.getProductionUpgradeLevel(actionDetails, action),
                        actionContext,
                    });
                }
            }

            // Display seam: the quoted pace is bounded by how fast the outputs
            // actually trade. A copy — the calculators themselves stay raw for
            // every non-display consumer.
            const badge = this.taskBadgePace(actionHrid, profitData);
            profitData = await capProfitData(badge.profitData, badge.sells);

            if (this.activeBarProfitId !== calcId) return;

            const unknownProfitHtml = '<span style="color:#888;">Profit:</span> <span style="color:#aaa;">-- ⚠</span>';

            if (!profitData || typeof profitData.profitPerHour !== 'number') {
                // A coinify whose input has no price: Profit is unknown, the coins it pays are not
                const cashHtml = actionHrid === COINIFY_ACTION_HRID ? this.barCoinifyCashHtml(action) : '';
                this.profitElement.innerHTML = cashHtml ? unknownProfitHtml + cashHtml : '';
                return;
            }

            const hasMissingPrices = Boolean(
                profitData.hasMissingPrices ||
                (actionDetails.type === '/action_types/alchemy' && profitData.unpricedOutputs?.length > 0)
            );
            if (hasMissingPrices) {
                const cashHtml = actionHrid === COINIFY_ACTION_HRID ? this.barCoinifyCashHtml(action, profitData) : '';
                this.profitElement.innerHTML = unknownProfitHtml + cashHtml;
                return;
            }

            const profitPerHour = profitData.profitPerHour;
            const profitColor =
                profitPerHour >= 0
                    ? config.getSettingValue('color_profit', '#4ade80')
                    : config.getSettingValue('color_loss', '#f87171');
            const sign = profitPerHour >= 0 ? '+' : '';

            let html = `<span style="color:#888;">Profit:</span> <span style="color:${profitColor}; font-weight:600;">${sign}${formatLargeNumber(Math.abs(Math.round(profitPerHour)))}/hr</span>`;

            html += sellTaxMarkerHtml(profitData.excludeSellTax, config.COLOR_WARNING);

            // A capped figure is never shown silently
            if (profitData.liquidityLimit) {
                html += liquidityMarkerHtml(profitData.liquidityLimit, { compact: true });
            }

            // The forecast's track record against finished runs, from the cached ledger
            html += badgeHtml(calibrationBadgeFor(actionDetails.type, { actionHrid }));

            if (isFinite(remainingActions) && remainingActions > 0 && profitData.actionsPerHour > 0) {
                // From the uncapped rate: the volume cap bounds how fast outputs sell per hour, not
                // what one action earns, so a count of actions is worth its full per-action margin
                // (the queue's row for the same run is uncapped too)
                const perActionBasis = Number.isFinite(profitData.uncappedProfitPerHour)
                    ? profitData.uncappedProfitPerHour
                    : profitPerHour;
                const completionsPerHour = profitData.actionsPerHour * (profitData.efficiencyMultiplier || 1);
                // Drinks are bought by the hour, so they are charged over the time shown on the bar
                const drinksPerHour = this.drinkCostPerHour(profitData);
                const hoursLeft = Number.isFinite(remainingSeconds)
                    ? remainingSeconds / 3600
                    : remainingActions / completionsPerHour;
                const remainingProfit =
                    ((perActionBasis + drinksPerHour) / completionsPerHour) * remainingActions -
                    drinksPerHour * hoursLeft;
                const remColor =
                    remainingProfit >= 0
                        ? config.getSettingValue('color_profit', '#4ade80')
                        : config.getSettingValue('color_loss', '#f87171');
                const remSign = remainingProfit >= 0 ? '+' : '';
                html += ` <span style="color:#888;">·</span> <span style="color:#888;">remaining</span> <span style="color:${remColor}; font-weight:600;">${remSign}${formatLargeNumber(Math.abs(Math.round(remainingProfit)))}</span>`;
            }

            // Coinify's own cash rate, alongside Profit rather than in place of it — Profit
            // nets out what went in, Cash is what the coinify step alone pays out
            if (actionHrid === COINIFY_ACTION_HRID) {
                html += this.barCoinifyCashHtml(action, profitData);
            }

            if (this.activeBarProfitId !== calcId) return;
            this.profitElement.innerHTML = html;
        } catch {
            if (this.activeBarProfitId === calcId) {
                this.profitElement.innerHTML = '';
            }
        }
    }

    /**
     * Disable the action time display (cleanup)
     */
    disable() {
        try {
            // A QueuedActions edit menu opened before this module was switched off keeps its
            // injected rows and width-pin marker forever otherwise: applyEnabledSettings() only
            // revisits an open menu when `actionQueue` itself changes, and cleanupAll() below only
            // tears down observers/listeners, never DOM this module already wrote into that menu.
            const queueMenu = this.openQueueMenu();
            if (queueMenu) {
                queueMenu.classList.remove(QUEUE_EDIT_MENU_MARKER_CLASS, QUEUE_EDIT_MENU_COMPACT_CLASS);
                this.syncQueueNameTitles(queueMenu, false);
                this._stripQueueAnnotations(queueMenu);
            }
            this._lastQueueMenu = null;

            this.cleanupRegistry.cleanupAll();
            this.barCleanupRegistry.cleanupAll();
            this.restoreActionBarWidth();
            this.displayElement = null;
            this.profitElement = null;
            this.runElement = null;
            this.updateTimer = null;
            this.unregisterQueueObserver = null;
            this.actionNameObserver = null;
            this.queueMenuObserver = null;
            this.characterInitHandler = null;
            this.waitForPanelTimeout = null;
            this.activeProfitCalculationId = null;
            this.activeBarProfitId = null;
            this._zoneSimSweep = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Action Time Display] Disable failed part-way:', error);
        } finally {
            this.barActive = false;
            this.isInitialized = false;
        }
    }
}

const actionTimeDisplay = new ActionTimeDisplay();

export default actionTimeDisplay;
