/**
 * Talisman tooltip
 *
 * Every talisman the game draws (chat links, profiles, your own list) shows the same tooltip on hover or tap. This
 * adds what the talisman costs to make, the figure the build score counts for it, and beside each line the value the
 * viewer's worn Talisman Belt turns it into.
 *
 * The talisman is read from the React props above the tooltip, and its lines are matched by order, never by their
 * translated text. A tooltip whose rows do not agree with the props is left alone. Only siblings of the game's own
 * elements are added, so React can redraw and remove its nodes freely.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { talismanCostToMake } from '../../utils/bundle-bridge.js';
import dom from '../../utils/dom.js';
import { formatKMB } from '../../utils/formatters.js';
import { fiberFor } from '../../utils/react-click.js';
import { scaledLineText, wornTalismanPower } from './talisman-window-values.js';

const TOOLTIP_CLASS = 'Talisman_talismanTooltip';
const LINE_SELECTOR = '[class*="Talisman_modifierLine"]';
const GRADE_SELECTOR = '[class*="Talisman_grade"]';
const SCALED_CLASS = 'toolasha-talisman-tip-scaled';
const FOOTER_CLASS = 'toolasha-talisman-tip';
const COST_CLASS = 'toolasha-talisman-tip-cost';
const NOTE_CLASS = 'toolasha-talisman-tip-note';
const STYLE_ID = 'toolasha-talisman-tip-style';

// A narrow tooltip drops the scaled value to its own line, still on the right, instead of squeezing the name
const STYLES = `
[class*="Talisman_modifierLine"]:has(> .${SCALED_CLASS}) { flex-wrap: wrap; justify-content: flex-end; }
[class*="Talisman_modifierLine"]:has(> .${SCALED_CLASS}) > [class*="Talisman_label"] { margin-right: auto; }
.${SCALED_CLASS} { display: inline-block; margin-left: 6px; white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
.${FOOTER_CLASS} { margin-top: 6px; padding-top: 4px; border-top: 1px solid rgba(255, 255, 255, 0.25); text-align: left; }
.${COST_CLASS} { min-height: 1.4em; line-height: 1.4; }
.${NOTE_CLASS} { opacity: 0.7; line-height: 1.4; }
`;

/**
 * The talisman a tooltip is drawn for: the `talisman` prop of the component that rendered it (the tooltip's popper
 * is a React portal, so the component stays among its fiber's parents).
 * @param {Element} tooltip
 * @returns {{talismanTypeHrid: string, modifiers: Array<{hrid: string, grade: number}>}|null}
 */
function talismanOf(tooltip) {
    let fiber = fiberFor(tooltip);
    for (let hops = 0; fiber && hops < 60; hops++, fiber = fiber.return) {
        const talisman = fiber.memoizedProps?.talisman;
        if (talisman?.talismanTypeHrid && Array.isArray(talisman.modifiers)) return talisman;
    }
    return null;
}

/** The tooltip's line elements when they agree with the talisman's lines (count and grades), else null */
function linesOf(tooltip, talisman) {
    const lines = Array.from(tooltip.querySelectorAll(LINE_SELECTOR));
    if (lines.length !== talisman.modifiers.length) return null;
    const agree = lines.every((line, i) => {
        const digits = /\d+/.exec(line.querySelector(GRADE_SELECTOR)?.textContent || '');
        return digits && Number(digits[0]) === talisman.modifiers[i]?.grade;
    });
    return agree ? lines : null;
}

/**
 * Put each line's belt value after the game's own value. They share one width, so both sets of values line up in
 * right-aligned columns; a line with no belt value keeps the room empty. Nothing is added when no line has one.
 * @param {Element[]} lines
 * @param {Array<string|null>} texts - By line
 */
function alignColumn(lines, texts) {
    // A character more than the longest, for an arrow wider than a digit
    const width = `${Math.max(0, ...texts.map((text) => text?.length || 0)) + 1}ch`;
    const any = texts.some(Boolean);
    lines.forEach((line, i) => {
        let added = line.querySelector(`.${SCALED_CLASS}`);
        if (!any) {
            added?.remove();
            return;
        }
        if (!added) {
            added = document.createElement('span');
            added.className = SCALED_CLASS;
            line.appendChild(added);
        }
        const text = texts[i] || '';
        if (added.textContent !== text) added.textContent = text;
        if (added.style.minWidth !== width) added.style.minWidth = width;
    });
}

/** "Cost to make: ~1.24B", or "at least" when something in it has no price */
function costText(worth) {
    return `Cost to make: ${worth.incomplete ? 'at least ' : '~'}${formatKMB(worth.cost, 2)}`;
}

/** Take what this feature added out of one tooltip */
function strip(tooltip) {
    for (const el of tooltip.querySelectorAll(`.${SCALED_CLASS}, .${FOOTER_CLASS}`)) el.remove();
}

class TalismanTooltip {
    constructor() {
        this.initialized = false;
        this.unregisterObserver = null;
        this.tooltips = new Map();
        // Bumped by disable and a character switch: a cost asked for before either draws nothing
        this.generation = 0;
        this._handlers = {};
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting('talismanTooltip')) return;

        dom.addStyles(STYLES, STYLE_ID);
        this._handlers = { character_switching: () => this.clear() };
        for (const [event, handler] of Object.entries(this._handlers)) dataManager.on(event, handler);
        this.unregisterObserver = domObserver.onClass('TalismanTooltip', TOOLTIP_CLASS, (node) => this.watch(node));
        this.initialized = true;

        for (const open of document.querySelectorAll(`[class*="${TOOLTIP_CLASS}"]`)) this.watch(open);
    }

    /**
     * Draw on a tooltip and follow it: the game redraws an open one when the talisman changes.
     * @param {Element} tooltip
     */
    watch(tooltip) {
        if (!this.initialized || !tooltip) return;
        this.prune();
        if (!this.tooltips.has(tooltip)) {
            const state = { observer: new MutationObserver(() => this.draw(tooltip)), signature: null, worth: null };
            this.tooltips.set(tooltip, state);
        }
        this.draw(tooltip);
    }

    /** Forget tooltips the game has closed */
    prune() {
        for (const [tooltip, state] of this.tooltips) {
            if (tooltip.isConnected) continue;
            state.observer.disconnect();
            this.tooltips.delete(tooltip);
        }
    }

    draw(tooltip) {
        const state = this.tooltips.get(tooltip);
        if (!state) return;
        state.observer.disconnect();
        try {
            this.render(tooltip, state);
        } catch (error) {
            console.error('[TalismanTooltip] Drawing failed:', error);
        } finally {
            state.observer.observe(tooltip, { childList: true, subtree: true, characterData: true });
        }
    }

    render(tooltip, state) {
        const talisman = talismanOf(tooltip);
        const lines = talisman && linesOf(tooltip, talisman);
        if (!lines) {
            state.signature = null;
            strip(tooltip);
            return;
        }

        const modifierDetailMap = dataManager.getInitClientData?.()?.talismanModifierDetailMap;
        const power = wornTalismanPower();
        const texts = lines.map((_line, i) => {
            const { hrid, grade } = talisman.modifiers[i];
            return scaledLineText(hrid, grade, power, modifierDetailMap);
        });
        const scaled = texts.some(Boolean);
        alignColumn(lines, texts);

        const signature = [talisman.talismanTypeHrid, ...talisman.modifiers.map((m) => `${m.hrid}:${m.grade}`)].join();
        const ask = signature !== state.signature ? talismanCostToMake() : null;
        if (signature !== state.signature) {
            state.signature = signature;
            // undefined: being worked out; null: nothing to show
            state.worth = ask ? undefined : null;
        }
        this.footer(tooltip, state.worth, scaled);
        dom.fixTooltipOverflow(tooltip.closest('.MuiTooltip-popper') || tooltip);
        if (ask) this.fill(tooltip, state, ask, talisman);
    }

    /**
     * The cost line and the belt footnote under the tooltip; neither leaves no footer.
     * @param {Element} tooltip
     * @param {{cost: number, incomplete: boolean}|null|undefined} worth - undefined keeps the line's room
     * @param {boolean} scaled - Whether any line carries a belt value
     */
    footer(tooltip, worth, scaled) {
        let footer = tooltip.querySelector(`.${FOOTER_CLASS}`);
        if (worth === null && !scaled) {
            footer?.remove();
            return;
        }
        if (!footer) {
            footer = document.createElement('div');
            footer.className = FOOTER_CLASS;
        }
        const row = (className, text) => {
            let el = footer.querySelector(`.${className}`);
            if (text === null) {
                el?.remove();
                return;
            }
            if (!el) {
                el = document.createElement('div');
                el.className = className;
                if (className === COST_CLASS) footer.prepend(el);
                else footer.append(el);
            }
            if (el.textContent !== text) el.textContent = text;
        };
        row(COST_CLASS, worth === null ? null : worth ? costText(worth) : 'Cost to make: …');
        row(NOTE_CLASS, scaled ? '→ = with your belt' : null);
        // Last, also after the game adds its pending note below what was there
        if (tooltip.lastElementChild !== footer) tooltip.appendChild(footer);
    }

    /** Put the cost in once it is worked out, if this tooltip still shows the talisman it was asked for */
    async fill(tooltip, state, costToMake, talisman) {
        const { signature } = state;
        const generation = this.generation;
        let worth = null;
        try {
            worth = await costToMake(talisman);
        } catch (error) {
            console.error('[TalismanTooltip] Costing the talisman failed:', error);
        }
        if (generation !== this.generation || !tooltip.isConnected || state.signature !== signature) return;
        state.worth = worth;
        this.draw(tooltip);
    }

    /** Take everything this feature drew out of the document and forget the open tooltips */
    clear() {
        this.generation += 1;
        for (const [tooltip, state] of this.tooltips) {
            state.observer.disconnect();
            strip(tooltip);
        }
        this.tooltips.clear();
    }

    disable() {
        try {
            for (const [event, handler] of Object.entries(this._handlers)) dataManager.off(event, handler);
            this._handlers = {};
            this.unregisterObserver?.();
            this.unregisterObserver = null;
            this.clear();
            document.getElementById(STYLE_ID)?.remove();
        } catch (error) {
            console.error('[TalismanTooltip] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const talismanTooltip = new TalismanTooltip();

export default talismanTooltip;
