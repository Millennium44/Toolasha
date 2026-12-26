/**
 * Which Alchemy item the Optimizer tab prices: the one chosen, else the one running, else the best one now.
 *
 * "Best now" is Best Items' own ranking (alchemy-best-items.js), for the character as it is: its live level, its
 * Alchemy loadout, its pricing. One answer is kept, with the key of everything it was worked out from.
 */

import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { isAlchemyContextApplicable, resolveActiveAlchemyItemContext } from '../../utils/tea-optimizer.js';
import alchemyBestItems from '../alchemy/alchemy-best-items.js';
import { shopUnitPrice } from '../alchemy/alchemy-rankings.js';
import { watchedStockMoved } from '../../utils/alchemy-buys.js';

export const ALCHEMY_ACTION_TYPES = ['decompose', 'coinify', 'transmute', 'unrefine'];
/** What Best Items ranks; it has no Unrefine table */
const RANKED_TYPES = ['coinify', 'decompose', 'transmute'];
const TOP_COUNT = 5;

/** How each source is named beside the item */
export const SOURCE_LABELS = { selected: 'selected', running: 'running action', best: 'best item now' };

/** @param {string} actionType @returns {string} e.g. `Decompose` */
export function actionTypeName(actionType) {
    return actionType.charAt(0).toUpperCase() + actionType.slice(1);
}

/** @param {{actionType: string, itemHrid: string, enhancementLevel?: number}} context @returns {string} */
export function describeContext({ actionType, itemHrid, enhancementLevel = 0 }) {
    const name = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.name || itemHrid;
    return `${actionTypeName(actionType)} ${name}${enhancementLevel ? ` +${enhancementLevel}` : ''}`;
}

/** @returns {boolean} Whether the item can be put through that action at all */
export function canRun(context) {
    return isAlchemyContextApplicable(context, dataManager.getInitClientData()?.itemDetailMap);
}

function isTicked(actionType, selectedActionHrids) {
    return !selectedActionHrids || selectedActionHrids.has(`/actions/alchemy/${actionType}`);
}

/**
 * An item to buy is bought where Best Items buys it: at the shop's price when its "NPC shop prices" box is on and that
 * is cheaper. The running action keeps the market's, which is what the Alchemy panel charges it.
 */
function pricedToBuy(context) {
    if (!alchemyBestItems.shopPricesOn()) return context;
    return { ...context, inputBuyOverride: shopUnitPrice };
}

/** The ranking of the best items, and which item the tab is on */
export class AlchemyBasis {
    constructor() {
        this.generation = 0;
        this.clear();
    }

    /** Forget everything (another character); a ranking still running is dropped when it ends */
    clear() {
        this.generation++;
        this.answer = null;
        this.pending = null;
        this.failedKey = null;
    }

    _typesFor(selectedActionHrids) {
        return RANKED_TYPES.filter((type) => isTicked(type, selectedActionHrids));
    }

    _key(selectedActionHrids) {
        return `${this._typesFor(selectedActionHrids).join(',')}|${alchemyBestItems.topItemsKey()}`;
    }

    /**
     * @param {Set<string>|null} selectedActionHrids
     * @returns {Array<Object>|null} The best items now, best first; null while they are not worked out
     */
    top(selectedActionHrids) {
        return this._held(selectedActionHrids)?.rows ?? null;
    }

    _held(selectedActionHrids) {
        const answer = this.answer;
        // Stock bought or used up moves the buying limit, so an answer that leaned on it no longer holds
        if (answer?.key !== this._key(selectedActionHrids) || watchedStockMoved(answer.watch)) return null;
        return answer;
    }

    /** @returns {boolean} Whether the last ranking for these inputs threw */
    failed(selectedActionHrids) {
        return this.failedKey !== null && this.failedKey === this._key(selectedActionHrids);
    }

    /**
     * Work out the best items unless the answer in hand still holds. Calls that want the same answer share one run.
     * @param {Set<string>|null} selectedActionHrids
     * @returns {Promise<Array<Object>|null>} Null when it was dropped (a character switch) or could not be ranked
     */
    async rank(selectedActionHrids) {
        const held = this.top(selectedActionHrids);
        if (held) return held;
        const types = this._typesFor(selectedActionHrids);
        const wanted = types.join(',');
        if (this.pending?.wanted === wanted) return this.pending.promise;

        const generation = this.generation;
        const characterId = dataManager.getCurrentCharacterId?.();
        const run = { wanted, promise: null };
        const isCurrent = () =>
            generation === this.generation &&
            this.pending === run &&
            characterId === dataManager.getCurrentCharacterId?.();
        run.promise = (async () => {
            try {
                // Prices, gear or a box moving while it ran leave an answer for the old state: one more pass
                for (let attempt = 0; attempt < 3; attempt++) {
                    await alchemyBestItems.loadPrefs();
                    if (!isCurrent()) return null;
                    const key = this._key(selectedActionHrids);
                    const best = await alchemyBestItems.topSellingItems(TOP_COUNT, { types, isCurrent });
                    if (!best || !isCurrent()) return null;
                    this.answer = { key, ...best };
                    this.failedKey = null;
                    if (key === this._key(selectedActionHrids)) return best.rows;
                }
                return null;
            } catch (error) {
                console.error('[SkillingOptimizer] Ranking Alchemy items failed:', error);
                if (isCurrent()) this.failedKey = this._key(selectedActionHrids);
                return null;
            } finally {
                if (this.pending === run) this.pending = null;
            }
        })();
        this.pending = run;
        return run.promise;
    }

    /**
     * The item to price, and where it came from.
     * @param {Object|null} chosen - The item picked by hand
     * @param {Set<string>|null} selectedActionHrids
     * @returns {{context: Object|null, source: string|null, reason: string, needsRanking: boolean, row: Object|null}}
     *   With no `context`, `reason` says why there is no gold to show. `row` is the ranking's own row for a best item
     */
    resolve(chosen, selectedActionHrids) {
        const none = { context: null, source: null, reason: '', needsRanking: false, row: null };
        if (chosen) {
            if (!canRun(chosen)) return { ...none, reason: `${describeContext(chosen)} is not possible in the game.` };
            if (!isTicked(chosen.actionType, selectedActionHrids)) {
                return { ...none, reason: `${actionTypeName(chosen.actionType)} is not ticked in Actions.` };
            }
            return { ...none, context: pricedToBuy(chosen), source: 'selected' };
        }
        const running = resolveActiveAlchemyItemContext();
        if (running && canRun(running) && isTicked(running.actionType, selectedActionHrids)) {
            return { ...none, context: running, source: 'running' };
        }
        if (!this._typesFor(selectedActionHrids).length) {
            return { ...none, reason: 'Best Items ranks Coinify, Decompose and Transmute only. Pick an item.' };
        }
        const held = this._held(selectedActionHrids);
        if (!held) {
            const reason = this.failed(selectedActionHrids)
                ? 'The best item could not be worked out. Pick an item.'
                : 'Still working out the best item.';
            return { ...none, reason, needsRanking: true };
        }
        // The best one whose market volume could be checked, not always the first listed
        const row = held.pick;
        if (row) {
            const context = pricedToBuy({ actionType: row.action, itemHrid: row.itemHrid, enhancementLevel: 0 });
            return { ...none, context, source: 'best', row };
        }
        return {
            ...none,
            reason: marketAPI.isLoaded?.()
                ? 'No Alchemy item earns gold at current prices. Pick an item to plan one anyway.'
                : 'Market prices are not loaded yet.',
        };
    }
}
