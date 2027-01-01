/**
 * The abilities of a TrialMaxxing combat assignment this character has not learned, listed under its box with
 * what their books cost. See `utils/trialmaxxing-dom.js` for what is read off the box and where ours may stand.
 *
 * The list is a node of our own directly after the box, never inside it, and it is written only when something
 * about it changed, so neither script's observers are fed by a pass that found nothing new.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { explainAbilityCost, heldBookCount } from '../../utils/ability-cost-calculator.js';
import { formatKMB } from '../../utils/formatters.js';
import { GAME_TILE_CSS } from '../../utils/game-look.js';
import { getItemPriceInfo, onProfitPriceInputsChange } from '../../utils/market-data.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { spriteIcon, spriteUrl } from '../../utils/overlay-format.js';
import {
    TM_ABILITIES_CLASS,
    assignedAbilityFragments,
    combatAssignmentPanel,
    isTrialMaxxingInstalled,
} from '../../utils/trialmaxxing-dom.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';

const SETTING = 'guildTrialTmAbilities';
const DIM = '#9aa0c8';

/**
 * @param {Element} panel - TrialMaxxing's assignment box
 * @returns {Array<{hrid: string, bookHrid: string, name: string, held: boolean, cost: number|null,
 *   estimated: boolean}>} The assigned abilities not learned, once each. Empty while the character's abilities
 *   or the game data are not loaded: unknown is not "not learned".
 */
export function unlearnedAssignedAbilities(panel) {
    const learned = dataManager.characterData?.characterAbilities;
    const data = dataManager.getInitClientData();
    const details = data?.abilityDetailMap;
    // Without the XP table a book count reads 0, which would draw as a cost of nothing
    if (dataManager.isCharacterSwitching || !Array.isArray(learned) || !details || !data.levelExperienceTable) {
        return [];
    }

    const known = new Set(learned.map((ability) => ability?.abilityHrid));
    const rows = [];
    for (const fragment of new Set(assignedAbilityFragments(panel))) {
        const hrid = `/abilities/${fragment}`;
        if (!Object.hasOwn(details, hrid) || known.has(hrid)) continue;
        const { bookHrid, books, held } = explainAbilityCost(hrid, 1, { heldBooks: heldBookCount(hrid) });
        // Nobody to buy from: no cost to state
        let cost = cannotBuy() ? null : 0;
        let estimated = false;
        if (books > 0 && !cannotBuy()) {
            // What buying it costs in the player's pricing mode; 0 is no quote, not a free book
            const info = getItemPriceInfo(bookHrid, { context: 'profit', side: 'buy', marketQuote: true });
            cost = info.price > 0 ? books * info.price : null;
            estimated = cost !== null && info.estimated;
        }
        rows.push({ hrid, bookHrid, name: details[hrid].name || fragment, held: held > 0, cost, estimated });
    }
    return rows;
}

/**
 * @param {Array<Object>} rows - From {@link unlearnedAssignedAbilities}
 * @returns {string} The total line, or '' when nothing left to buy has a price
 */
export function totalText(rows) {
    if (cannotBuy()) return '';
    const buying = rows.filter((row) => !row.held);
    const priced = buying.filter((row) => row.cost !== null);
    // A total of nothing priced says nothing the rows do not
    if (!priced.length) return '';
    const sum = priced.reduce((total, row) => total + row.cost, 0);
    const label = priced.length === buying.length ? 'Total' : 'Total so far';
    return `${label}: ${formatKMB(sum)}`;
}

/** @returns {HTMLElement} A span of text with its style */
function text(value, style) {
    const span = document.createElement('span');
    span.textContent = value;
    span.style.cssText = style;
    return span;
}

/** One ability: a button to its book's market page, or plain where the market would refuse */
function abilityRow(row) {
    const canOpen = !cannotBuy() && navigateToMarketplace.canOpen?.(row.bookHrid) !== false;
    const el = document.createElement(canOpen ? 'button' : 'div');
    el.dataset.ability = row.hrid;
    el.style.cssText =
        'display:flex; flex-wrap:wrap; align-items:center; gap:2px 8px; width:100%; min-width:0; ' +
        'box-sizing:border-box; padding:3px 0; margin:0; border:0; background:transparent; color:inherit; ' +
        `font:inherit; text-align:left; cursor:${canOpen ? 'pointer' : 'default'};`;
    if (canOpen) {
        el.type = 'button';
        el.title = 'Open the book on the market';
        el.addEventListener('click', () => navigateToMarketplace(row.bookHrid, 0));
    }

    const value = row.held
        ? 'you have the book, read it'
        : row.cost === null
          ? cannotBuy()
              ? ''
              : 'no price'
          : `${formatKMB(row.cost)}${row.estimated ? ' (estimate)' : ''}`;
    el.append(
        spriteIcon(row.hrid, 22, 'abilities'),
        text(row.name, 'min-width:0; overflow-wrap:anywhere;'),
        text('not learned', `color:${DIM};`),
        text(value, 'margin-left:auto; min-width:0; overflow-wrap:anywhere;')
    );
    return el;
}

/**
 * The list's own style. In the list form it takes the width and left edge TrialMaxxing gave its box; in the
 * compact form the box is in the tile grid, where the list needs a row to itself.
 * @param {HTMLElement} panel - The box
 * @returns {string} CSS
 */
function listStyle(panel) {
    const { width, marginLeft } = panel.style;
    const left = marginLeft || '0px';
    const size =
        panel.dataset.form === 'list' && width
            ? `width:${width}; margin-left:${left}; max-width:calc(100% - ${left});`
            : 'width:100%; max-width:100%;';
    return (
        `grid-column:1 / -1; box-sizing:border-box; min-width:0; ${size} margin-top:6px; padding:6px 9px; ` +
        `${GAME_TILE_CSS} font-size:12px; line-height:1.3; text-align:left;`
    );
}

class GuildTrialTmAbilities {
    constructor() {
        this.unregister = [];
        this.node = null;
        this.drawn = '';
        this.style = '';
        this.observer = null;
        this.watched = null;
    }

    /** Follow everything that can change the list. Asks for TrialMaxxing at each draw, not here */
    initialize() {
        if (this.unregister.length) return;
        const refresh = () => this.refresh();

        // Its box arriving or being redrawn carries none of the game's classes, so the guild observer misses it
        this.unregister.push(
            domObserver.onClass(
                'GuildTrialTmAbilities',
                ['tm-combat-assignment-panel', 'tm-combat-panel-head'],
                refresh
            )
        );
        for (const event of ['abilities_updated', 'items_updated', 'character_initialized']) {
            dataManager.on?.(event, refresh);
            this.unregister.push(() => dataManager.off?.(event, refresh));
        }
        this.unregister.push(onProfitPriceInputsChange(refresh));
        for (const key of [SETTING, 'ironCow_enabled']) {
            const off = config.onSettingChange?.(key, refresh);
            if (typeof off === 'function') this.unregister.push(off);
        }
        this.refresh();
    }

    /** Bring the list in line with the box. Cheap without one, and writes nothing that already stands */
    refresh() {
        if (!this.unregister.length) return;
        try {
            this._draw();
        } catch (error) {
            console.error('[GuildTrials] Listing the unlearned abilities failed:', error);
        }
    }

    _draw() {
        const wanted = config.getSetting(SETTING, true) && isTrialMaxxingInstalled();
        const panel = wanted ? combatAssignmentPanel() : null;
        if (!panel?.parentElement) {
            this.remove();
            return;
        }
        // Watched even with nothing to list: the box going away is what takes the list down
        this._watch(panel);
        const rows = unlearnedAssignedAbilities(panel);
        if (!rows.length) {
            this._removeNode();
            return;
        }

        if (!this.node) {
            this.node = document.createElement('div');
            this.node.className = TM_ABILITIES_CLASS;
        }
        const signature = JSON.stringify([rows, spriteUrl('abilities'), cannotBuy()]);
        if (this.drawn !== signature) {
            this.drawn = signature;
            const total = totalText(rows);
            this.node.replaceChildren(
                ...rows.map(abilityRow),
                ...(total ? [text(total, 'display:block; font-weight:600; padding-top:3px;')] : [])
            );
        }
        const style = listStyle(panel);
        if (this.style !== style) {
            this.style = style;
            this.node.style.cssText = style;
        }
        if (this.node.previousElementSibling !== panel) panel.after(this.node);
    }

    /** Follow the box being moved, taken away or resized */
    _watch(panel) {
        const host = panel.parentElement;
        if (this.watched?.panel === panel && this.watched.host === host) return;
        this.observer ||= new MutationObserver(() => this.refresh());
        this.observer.disconnect();
        this.observer.observe(host, { childList: true });
        this.observer.observe(panel, { attributes: true, attributeFilter: ['style', 'data-form'] });
        this.watched = { panel, host };
    }

    _removeNode() {
        this.node?.remove();
        this.node = null;
        this.drawn = '';
        this.style = '';
    }

    /** Take the list down and stop watching the box */
    remove() {
        this._removeNode();
        this.observer?.disconnect();
        this.watched = null;
    }

    /** Stop following and take the list down */
    cleanup() {
        for (const off of this.unregister.splice(0)) off();
        this.remove();
        this.observer = null;
    }
}

const guildTrialTmAbilities = new GuildTrialTmAbilities();

export default guildTrialTmAbilities;
