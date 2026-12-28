/**
 * The Iron Bell cycle on the action bar.
 *
 * While a leg of the Iron Bell loop is the running action (the Star Fruit forage, its decompose,
 * or the essence's coinify), a line under the game's action bar says what the panel would:
 * how many bells the coins on hand buy without starving the queue, what is left of the queued
 * cycle and when it ends, what it earns by then, and where the gold runs out if it does.
 *
 * One line shows. The rest is its hover text (a tap shows and hides it where nothing hovers), marked
 * with ⓘ. A warning, a line in the warning color that the player has to act on, is never folded away.
 * At phone width the first line is a short form, and a tap shows the whole sentence before the rest.
 *
 * Shown only to an Iron Cow character, only while Iron Bell Farming is on (this is started and
 * stopped by the panel's own feature lifetime), and only while a loop leg is running. Every number
 * is `bellBudget` and `summarizeCycle` over one `walkQueueCoins` walk — the panel's own reserve,
 * not a second copy of it.
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { formatDateTime, formatKMB, formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import { runningAction } from '../../utils/combat-actions.js';
import { actionTimeDisplay } from '../../utils/bundle-bridge.js';
import { lacksHover } from '../../utils/mobile.js';
import { MARKET_MOBILE_QUERY } from '../market/market-mobile-layout.js';
import { isIronCowMode, readCharacterState } from './ironcow-plan.js';
import { resolveLoopItems } from './loop-items.js';
import { cowbellPricing } from './starfruit-loop.js';
import { bellBudget, walkQueueCoins, withBatchStages } from './coin-reserve.js';
import ironCowRuntime from './ironcow-runtime.js';
import { nextSetStages } from './ironbell-next-set.js';
import { onIronBellLive } from './ironbell-live.js';
import {
    ESTIMATE_NOTE,
    UNQUOTED_NOTE,
    UNREADABLE_NOTE,
    keptNote,
    loopLegOf,
    stoppedNote,
    summarizeCycle,
} from './ironbell-cycle.js';

const STRIP_ATTR = 'data-mwi-ironbell-strip';
/** How long a burst of coin or queue updates settles before the strip redraws */
const REDRAW_MS = 300;
/** The "ends in" clock and a remounted bar are picked up this often even with nothing else moving */
const TICK_MS = 30_000;

const COLORS = { dim: '#9aa3b5', good: '#7fd6a3', warn: '#ffb020' };

/** @param {number} value - Coins @returns {string} */
const coins = (value) => (Number.isFinite(value) ? formatKMB(Math.round(value)) : '—');

/** @param {number} n - A count @param {string} word - Singular @returns {string} */
const plural = (n, word) => `${word}${n === 1 ? '' : 's'}`;

/**
 * A bell count in short form, cut rather than rounded so it never names more bells than can be bought.
 * @param {number} count - Whole bells
 * @returns {string} e.g. "38.8M" for 38,881,550
 */
function shortCount(count) {
    let unit = 1;
    while (count >= unit * 1000) unit *= 1000;
    const step = Math.max(1, unit / 10);
    return formatKMB(Math.floor(count / step) * step);
}

/** @returns {MediaQueryList|null} The phone-width query, where the environment has one */
const phoneQuery = () => (typeof window.matchMedia === 'function' ? window.matchMedia(MARKET_MOBILE_QUERY) : null);

/**
 * A clock time `seconds` from now, with the date when it is not today.
 * @param {number} seconds - From now
 * @returns {string} e.g. "11-04 3:05 PM"
 */
function clockAfter(seconds) {
    const at = new Date(Date.now() + seconds * 1000);
    const today = at.toDateString() === new Date().toDateString();
    return formatDateTime(at, { includeDate: !today, includeSeconds: false });
}

/**
 * What the strip says, as plain data: lines of `{text, color, title}`. A first line too long for a
 * phone also carries `short`.
 *
 * Kept apart from the DOM so every ending can be tested by what it says.
 *
 * @returns {Array<{text: string, color: string, title: string}>} Empty when the strip does not apply
 */
export function stripLines() {
    // Cheap gate first: Iron Bell Farming is on by default for every character, and reading the
    // character (a full inventory pass) on every redraw is only worth it for an Iron Cow
    if (!isIronCowMode(dataManager.getCurrentCharacterGameMode?.())) return [];
    let state;
    try {
        state = readCharacterState();
    } catch (error) {
        console.error('[IronCow] Reading the character for the action-bar strip failed:', error);
        return [];
    }
    if (!state || !isIronCowMode(state.gameMode)) return [];

    const loopItems = resolveLoopItems();
    const running = runningAction(dataManager.getCurrentActions?.() || []);
    if (!loopLegOf(running, loopItems)) return [];

    // The actions bundle not loaded yet: say nothing rather than "could not be read"
    const engine = actionTimeDisplay();
    if (!engine) return [];
    const walked = walkQueueCoins(engine);
    if (!walked) {
        return [
            {
                text: 'Iron Bell: the queue could not be read in full',
                short: 'Iron Bell: queue not fully read',
                color: COLORS.dim,
                title: UNREADABLE_NOTE,
            },
        ];
    }

    const pricing = cowbellPricing({ buyNow: true });
    // With the panel's switch on, the next set (the batch in the Queue helper) is held back for too, exactly as the panel does
    // (`nextSetStages` is the one place it is worked out), so the two show the same number
    let budgetWalk = walked;
    let keepsNextSet = false;
    let nextSetUnknown = false;
    if (ironCowRuntime.keepBatchCash) {
        // The spec belongs to the character the panel published it for: never another one's, and never none
        if (ironCowRuntime.owner !== dataManager.getCurrentCharacterId?.() || !ironCowRuntime.batchSpec) {
            nextSetUnknown = true;
        } else {
            const nextSet = nextSetStages(
                ironCowRuntime.loop,
                ironCowRuntime.batchSpec,
                state,
                dataManager.getCurrentActions?.() || [],
                walked
            );
            if (nextSet?.stages?.length) {
                budgetWalk = withBatchStages(walked, nextSet.stages);
                keepsNextSet = budgetWalk !== walked;
            }
        }
    }
    const budget = bellBudget(budgetWalk, state.coins, pricing);
    const bellPrice = budget.status === 'ok' ? pricing.price : null;
    const cap = dataManager.getOfflineHourCap?.();
    const cycle = summarizeCycle(walked, { coins: state.coins, loopItems, bellPrice, offlineCapHours: cap });
    const lines = [];

    // (a) Spendable on Iron Bells now
    if (budget.status === 'ok') {
        const { reserve, buffer, spenders, estimated, can } = budget;
        const approx = estimated ? '~' : '';
        const kept = keptNote(reserve, spenders, coins, buffer);
        lines.push({
            text:
                `Iron Bell: spend now ${approx}${formatWithSeparator(can.bells)} bells ` +
                `(${formatWithSeparator(can.bags)} ${plural(can.bags, 'bag')}) · keeps ${approx}${coins(reserve)} for the queue` +
                (keepsNextSet ? ' and the next set' : '') +
                (nextSetUnknown ? ' (next set not counted: open Iron Bell Farming)' : ''),
            short: `Iron Bell: ${approx}${shortCount(can.bells)} bells now`,
            color: can.bells > 0 ? COLORS.good : COLORS.dim,
            title:
                `Out of your ${coins(state.coins)}. ${kept}${estimated ? ESTIMATE_NOTE : ''}` +
                `${stoppedNote(budget.stoppedAt)} Whole bags of ten, rounded down, all at the cheapest listing ` +
                `(${coins(pricing.price * 10)} a bag). Same figure as the Iron Bell Farming panel.`,
        });
    } else {
        lines.push({
            text: 'Iron Bell: no cowbell price to buy at',
            short: 'Iron Bell: no cowbell price',
            color: COLORS.dim,
            title: budget.status === 'unquoted' ? UNQUOTED_NOTE : 'The bag of ten cowbells has no price.',
        });
    }

    // (b) + (e) The whole cycle left, and what it earns
    const { legs } = cycle;
    const counts =
        `${formatWithSeparator(legs.forage)} forage · ${formatWithSeparator(legs.decompose)} decompose · ` +
        `${formatWithSeparator(legs.coinify)} coinify left`;
    let when;
    if (cycle.endless) when = `${cycle.endless} repeats forever, so the cycle has no end`;
    else if (cycle.seconds === null) when = 'end time unknown (a fight in the queue cannot be timed)';
    else when = `ends ${clockAfter(cycle.seconds)} (in ${timeReadable(cycle.seconds)})`;
    const approx = cycle.estimated ? '~' : '';
    const sign = cycle.net >= 0 ? '+' : '−';
    const gold = `${approx}${sign}${coins(Math.abs(cycle.net))} gold`;
    const bellsBy =
        cycle.netBells === null
            ? ''
            : ` (${approx}${formatWithSeparator(Math.floor(cycle.netBells))} bells, ` +
              `${cycle.netBags} ${plural(cycle.netBags, 'bag')})`;
    const by = cycle.endless ? 'up to that row' : 'by then';
    const other = cycle.otherActions > 0 ? ` · ${formatWithSeparator(cycle.otherActions)} other actions` : '';
    lines.push({
        text: `Cycle: ${counts}${other} · ${when} · ${gold}${bellsBy} ${by}`,
        color: COLORS.dim,
        title:
            `The whole queue as it stands, the running action included: coinify pays ${approx}${coins(cycle.earned)}, ` +
            `fees take ${coins(cycle.fees)}. Coinify proceeds are an expectation (its rolls can fail). ` +
            'Bells are the net gold at the bag price you can buy at now. The horizon is the queue, not ' +
            'your offline window.',
    });

    // (c) The offline cap, when the cycle outlasts it
    if (cycle.outlastsCap) {
        lines.push({
            text: `Offline cap ${cycle.capHours}h: away from the game, the queue stops ${cycle.capHours}h after you leave`,
            color: COLORS.dim,
            title: 'The game runs actions offline only up to your offline hour cap; log in before it to keep the cycle going.',
        });
    }

    // (d) Where the gold runs out
    if (cycle.shortfall) {
        const { label, atSeconds, short } = cycle.shortfall;
        const at =
            atSeconds === null
                ? 'later in the queue'
                : atSeconds <= 0
                  ? 'now'
                  : `at ${clockAfter(atSeconds)} (in ${timeReadable(atSeconds)})`;
        lines.push({
            text: `⚠ Gold runs out on ${label} ${at}: ${coins(short)} short`,
            color: COLORS.warn,
            title:
                `The fees of every queued row, in order, against your ${coins(state.coins)}, with no coinify ` +
                `proceeds counted on. ${label} stalls once it can no longer pay its fee.`,
        });
    }
    return lines;
}

/**
 * Which lines of the strip show and which fold under the one that does.
 * @param {Array<{text: string, color: string, title: string}>} lines - From stripLines
 * @returns {{shown: Array<Object>, lead: Object|null, folded: Array<Object>}} `lead` is the shown line
 *     that carries the folded ones: the first that is not a warning
 */
export function foldLines(lines) {
    const lead = lines.find((line) => line.color !== COLORS.warn) || null;
    return {
        shown: lines.filter((line) => line === lead || line.color === COLORS.warn),
        lead,
        folded: lines.filter((line) => line !== lead && line.color !== COLORS.warn),
    };
}

class IronBellStrip {
    constructor() {
        this.node = null;
        this.active = false;
        /** Whether a tap has opened the folded lines */
        this.expanded = false;
        this._timer = null;
        this._tick = null;
        this._schedule = () => {
            clearTimeout(this._timer);
            this._timer = setTimeout(() => this.render(), REDRAW_MS);
        };
        this._offs = [];
    }

    /** Begin watching. Called from the Iron Bell Farming feature's initialize(). */
    start() {
        if (this.active) return;
        this.active = true;
        // The queue, the coins, the prices and the protection setting, on the one subscription the panel shares
        this._offs.push(onIronBellLive(this._schedule));
        // The game remounts the header's action name; put the strip back under it
        const offDom = domObserver.onClass?.('IronBellStrip', 'Header_actionName', this._schedule, { debounce: true });
        if (offDom) this._offs.push(offDom);
        // Rotating the phone swaps the short first line and the full one
        const width = phoneQuery();
        if (width?.addEventListener) {
            width.addEventListener('change', this._schedule);
            this._offs.push(() => width.removeEventListener('change', this._schedule));
        }
        this._tick = setInterval(() => this.render(), TICK_MS);
        this.render();
    }

    /** Stop watching and take the strip off the page. Called from the feature's disable(). */
    stop() {
        this.active = false;
        for (const off of this._offs.splice(0)) {
            try {
                off();
            } catch (error) {
                console.error('[IronCow] Strip teardown failed:', error);
            }
        }
        clearTimeout(this._timer);
        clearInterval(this._tick);
        this._timer = null;
        this._tick = null;
        this.expanded = false;
        this._removeNode();
    }

    _removeNode() {
        this.node?.remove();
        this.node = null;
        // A copy the game's remount left behind
        document.querySelectorAll(`[${STRIP_ATTR}]`).forEach((el) => el.remove());
    }

    /** Draw the strip against the queue, coins and prices as they stand now */
    render() {
        if (!this.active) return;
        let lines = [];
        try {
            lines = stripLines();
        } catch (error) {
            console.error('[IronCow] Drawing the action-bar strip failed:', error);
            lines = [];
        }
        const anchor =
            document.querySelector('[data-mwi-action-bar-widget="run"]') ||
            document.querySelector('div[class*="Header_actionName"]');
        if (!lines.length || !anchor?.parentNode) {
            // Gone because it no longer applies: it comes back closed. A missing bar is the game remounting it
            if (!lines.length) this.expanded = false;
            this._removeNode();
            return;
        }
        if (!this.node || !this.node.isConnected) {
            this._removeNode();
            this.node = document.createElement('div');
            this.node.setAttribute(STRIP_ATTR, '');
            this.node.style.cssText = 'font-size: 0.85em; line-height: 1.4; text-align: left; white-space: pre-wrap;';
        }
        if (anchor.nextSibling !== this.node) anchor.parentNode.insertBefore(this.node, anchor.nextSibling);
        const { shown, lead, folded } = foldLines(lines);
        const touch = lacksHover();
        const phone = Boolean(phoneQuery()?.matches);
        const wanted = [];
        for (const line of shown) {
            const short = phone && line === lead ? line.short : undefined;
            if (line !== lead || (!folded.length && !short)) {
                wanted.push(line);
                continue;
            }
            // The short form stands for its own sentence too, which then leads what a tap opens
            const behind = short ? [line, ...folded] : folded;
            const own = short ? [] : [line.title];
            const tap = touch || Boolean(short);
            wanted.push({
                text: `${short || line.text} ⓘ`,
                color: line.color,
                title: [...own, ...behind.map((each) => `${each.text}\n${each.title}`)].filter(Boolean).join('\n\n'),
                cursor: tap ? 'pointer' : 'help',
                tap,
            });
            if (tap && this.expanded) wanted.push(...behind);
        }
        this._paint(wanted);
    }

    /**
     * Bring the rows up to date in place: replacing one would close the tooltip open on it, and the
     * folded lines can only be read there.
     * @param {Array<{text: string, color: string, title: string, cursor?: string, tap?: boolean}>} wanted
     */
    _paint(wanted) {
        wanted.forEach(({ text, color, title, cursor = '', tap = false }, index) => {
            const row = this.node.children[index] || this.node.appendChild(this._row());
            if (row.textContent !== text) row.textContent = text;
            if (row.dataset.color !== color) {
                row.dataset.color = color;
                row.style.color = color;
            }
            if ((row.getAttribute('title') || '') !== (title || '')) {
                if (title) row.title = title;
                else row.removeAttribute('title');
            }
            if (row.style.cursor !== cursor) row.style.cursor = cursor;
            if (!tap) {
                if (row.hasAttribute('role')) {
                    row.removeAttribute('role');
                    row.removeAttribute('aria-expanded');
                }
                return;
            }
            const expanded = String(this.expanded);
            if (row.getAttribute('role') !== 'button') row.setAttribute('role', 'button');
            if (row.getAttribute('aria-expanded') !== expanded) row.setAttribute('aria-expanded', expanded);
        });
        while (this.node.children.length > wanted.length) this.node.lastElementChild.remove();
    }

    /**
     * An empty row. Its tap handler is attached here, once, and acts only while the row is the one that opens.
     * @returns {HTMLDivElement}
     */
    _row() {
        const row = document.createElement('div');
        row.addEventListener('click', () => {
            if (row.getAttribute('role') !== 'button') return;
            this.expanded = !this.expanded;
            this.render();
        });
        return row;
    }
}

const ironBellStrip = new IronBellStrip();
export default ironBellStrip;
