/**
 * A custom tab sorted by alchemy profit: each item ranked by the pick and figure the tab's "Queue alchemy" walk
 * uses under "Most profit first" (`utils/transmute-queue-items.js`), so items nobody would pay near the asking price
 * for come after the ones somebody would. It is the ranking only: the walk itself also
 * places a catalyst's users first, and passes over stacks under one action's bulk and items already queued. Market
 * bundle only.
 *
 * The calculator is not cheap, so each item's pick is kept until something that changes a figure moves (`_stamp`),
 * and picks are worked out in slices: a layout pass spends at most `SLICE_MS`, a timer does the rest, and the tab is
 * laid out once when the last one is in. Which items a price reaches is not cheap to know (container, shop and cape
 * values reach across items), so a moved price ranks every item again, with the old ranking shown meanwhile.
 */

import config from '../../../core/config.js';
import dataManager from '../../../core/data-manager.js';
import marketAPI from '../../../api/marketplace.js';
import { alchemyProfitCalculator, expectedValueCalculator } from '../../../utils/bundle-bridge.js';
import { resolveActionContext, withSharedActionContexts } from '../../../utils/action-context.js';
import { saleBuyers } from '../../../utils/alchemy-buyers.js';
import {
    alchemyActionBlock,
    availableAlchemyActions,
    orderByAlchemyPick,
    rankAlchemyActions,
} from '../../../utils/transmute-queue-items.js';

const ALCHEMY_TYPE = '/action_types/alchemy';
/** How long a layout pass, or one turn of the timer, spends ranking */
export const SLICE_MS = 8;
/** Unranked items a tab works out in one pass whatever is left of the slice */
const FEW = 4;

/**
 * Whether a tab asks for this order: the option, on a tab that still has its Queue alchemy button.
 * @param {Object|null|undefined} tab
 * @returns {boolean}
 */
export const isAlchemySorted = (tab) => tab?.transmuteButton === true && tab.alchemySort === true;

/**
 * @param {Array<Object>} tabs
 * @returns {boolean} Whether any tab, nested ones included, asks for this order
 */
export const anyAlchemySorted = (tabs) =>
    (tabs || []).some((tab) => isAlchemySorted(tab) || anyAlchemySorted(tab.children));

export default class AlchemySortPicks {
    constructor() {
        this._settingsEpoch = 0;
        this.reset();
    }

    /** Forget every pick: the tabs were torn down, or another character's are coming */
    reset() {
        clearTimeout(this._timer);
        this._timer = null;
        this._picks = new Map(); // hrid → pick: what is shown
        this._rebuild = null; // {todo, into, urgent}: the next ranking, not yet shown
        this._fill = new Set(); // Items not ranked yet
        this._retry = null; // {todo, found}: figureless items tried again while the grid is held
        this._owed = false; // Something is waiting for the grid to be let go
        this.version = 0; // Moves whenever what is shown does
        this.stamp = null;
        this._heldStamp = null;
        this._loaded = null;
        this._characterId = null;
        this._itemDetailMap = null;
        this._valuesAsked = false;
        this._buyers = undefined; // This pass's buy offers
        this._isHeld = () => false;
        this._onDone = () => {};
    }

    /**
     * A setting may move a figure (pricing mode, sell tax, valuations), so every one dates the picks.
     * @param {() => void} [onSnapshot] - New prices landed
     * @returns {Array<Function>} The unsubscribers
     */
    listen(onSnapshot) {
        const moved = () => {
            this._settingsEpoch += 1;
        };
        // A snapshot landing can bring figures that were missing; nothing else lays the tabs out for it
        const onPrices = (change) => {
            if (change?.full !== false) onSnapshot?.();
        };
        marketAPI.on?.(onPrices);
        return [config.onAnySettingChange?.(moved), config.onSettingsLoaded?.(moved), () => marketAPI.off?.(onPrices)];
    }

    /**
     * Start a layout pass: rank again what a moved input dates, as far as one slice goes.
     * @param {() => boolean} isHeld - The player is pointing at the grid or dragging, so no tile may move under it
     * @param {() => void} onDone - Called once when ranking finished off the layout pass
     */
    refresh(isHeld, onDone) {
        this._isHeld = isHeld;
        this._onDone = onDone;
        this._left = SLICE_MS;
        const characterId = dataManager.getCurrentCharacterId?.();
        const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
        const otherGame = characterId !== this._characterId || itemDetailMap !== this._itemDetailMap;
        // Picks made before the prices or the expected values were in are not worth holding
        const loaded = `${Boolean(marketAPI.lastFetchTimestamp)}|${(expectedValueCalculator()?.completions ?? 0) > 0}`;
        const urgent = otherGame || loaded !== this._loaded;
        const stamp = this._stamp();

        if (!urgent && this.stamp !== null && isHeld()) {
            if (stamp !== this.stamp) this._owed = true;
            // Held picks stay; an item with no figure has no place to lose, so it is tried again beside them
            if (stamp !== this.stamp && stamp !== this._heldStamp) {
                this._heldStamp = stamp;
                const todo = [...this._picks.keys()].filter((hrid) => !this._picks.get(hrid));
                this._retry = todo.length ? { todo, found: new Map() } : null;
            }
        } else {
            this._owed = false;
            this._characterId = characterId;
            this._itemDetailMap = itemDetailMap;
            this._loaded = loaded;
            if (otherGame) {
                this._picks = new Map();
                this._rebuild = null;
                this._retry = null;
                this._fill.clear();
                this.version += 1;
            }
            if (stamp !== this.stamp || urgent) {
                this.stamp = stamp;
                this._rebuild = this._picks.size ? { todo: [...this._picks.keys()], into: new Map(), urgent } : null;
                this._retry = null;
                this._fill.clear();
            }
        }
        this._work();
        this._schedule();
    }

    /** @private @returns {boolean} Whether any item is still to be ranked */
    _pending() {
        return Boolean(this._rebuild?.todo.length || this._retry?.todo.length) || this._fill.size > 0;
    }

    /**
     * Whether a ranking is waiting for the grid to be let go, told once: the caller lays the tabs out again.
     * @returns {boolean}
     */
    takeOwed() {
        const owed = this._owed;
        this._owed = false;
        return owed;
    }

    /** @private Rank until the slice is spent, and show a finished ranking unless the grid is held */
    _work() {
        const calculator = alchemyProfitCalculator();
        if (!calculator) return;
        this._buyers = undefined;
        withSharedActionContexts(() => {
            const job = this._rebuild;
            if (job) {
                while (job.todo.length && this._left > 0) {
                    const hrid = job.todo.pop();
                    job.into.set(hrid, this._compute(hrid, calculator));
                }
                if (!job.todo.length) {
                    if (job.urgent || !this._isHeld()) {
                        this._picks = job.into;
                        this._rebuild = null;
                        this.version += 1;
                    } else this._owed = true;
                }
            }
            const retry = this._retry;
            if (retry) {
                while (retry.todo.length && this._left > 0) {
                    const hrid = retry.todo.pop();
                    const pick = this._compute(hrid, calculator);
                    if (pick) retry.found.set(hrid, pick);
                }
                if (!retry.todo.length) {
                    for (const [hrid, pick] of retry.found) this._picks.set(hrid, pick);
                    if (retry.found.size) this.version += 1;
                    this._retry = null;
                }
            }
            for (const hrid of this._fill) {
                if (this._left <= 0) break;
                this._fill.delete(hrid);
                this._add(hrid, calculator);
            }
        });
    }

    /** @private */
    _schedule() {
        if (this._timer || !this._pending()) return;
        this._timer = setTimeout(() => {
            this._timer = null;
            // A switch mid-ranking: the next layout pass starts over for whoever is now playing
            if (dataManager.getCurrentCharacterId?.() !== this._characterId) return;
            this._left = SLICE_MS;
            const before = this.version;
            this._work();
            if (this._pending()) this._schedule();
            else if (this.version !== before) this._onDone();
        }, 0);
    }

    /** @private Rank an item new to the shown picks, and to the ranking being built */
    _add(hrid, calculator) {
        const pick = this._compute(hrid, calculator);
        this._picks.set(hrid, pick);
        this._rebuild?.into.set(hrid, pick);
        this.version += 1;
    }

    /**
     * Essence and crate drops price only once the expected-value calculator has run, and it runs only when
     * something starts it.
     * @param {Function} onReady - Called once it has
     * @returns {Promise<void>}
     */
    async requestValues(onReady) {
        const calculator = expectedValueCalculator();
        if (this._valuesAsked || !calculator || calculator.isInitialized) return;
        this._valuesAsked = true;
        try {
            await calculator.initialize?.();
        } catch (error) {
            console.error('[CustomTabs] Expected value start failed:', error);
            return;
        }
        onReady();
    }

    /**
     * A tab's tiles with the ones the walk would queue first, best first; every other one (enhanced, no alchemy
     * action, level too low, no figure) keeps its place after them. While any item of the tab is still unranked the
     * tiles come back as they were.
     * @param {Array<HTMLElement>} tiles - In the order the tab shows without this sort
     * @param {(tile: HTMLElement) => string|null} hridOf - The tile's hrid, `+N` included
     * @returns {Array<HTMLElement>} A new array of the same tiles
     */
    order(tiles, hridOf) {
        const calculator = alchemyProfitCalculator();
        if (!calculator) return [...tiles];
        const rows = [];
        const seen = new Set();
        tiles.forEach((tile, tabIndex) => {
            const hrid = hridOf(tile);
            if (!hrid || /\+\d+$/.test(hrid) || seen.has(hrid)) return;
            seen.add(hrid);
            rows.push({ hrid, tile, tabIndex });
        });
        let waiting = false;
        // A few newcomers to a ranked tab are worked out whatever is left of the slice: leaving one for later
        // would show the whole tab unsorted meanwhile
        const few = rows.filter(({ hrid }) => !this._picks.has(hrid)).length <= FEW;
        this._buyers = undefined;
        withSharedActionContexts(() => {
            for (const { hrid } of rows) {
                if (this._picks.has(hrid)) continue;
                if (this._left > 0 || few) this._add(hrid, calculator);
                else {
                    this._fill.add(hrid);
                    waiting = true;
                }
            }
        });
        if (waiting) {
            this._schedule();
            return [...tiles];
        }
        const steps = rows.map((row) => ({ ...row, pick: this._picks.get(row.hrid) })).filter((step) => step.pick);
        const first = orderByAlchemyPick(steps, 'profit', steps, (step) => step.pick).map((step) => step.tile);
        const placed = new Set(first);
        return [...first, ...tiles.filter((tile) => !placed.has(tile))];
    }

    /**
     * The walk's pick for an item, null when it would not queue it by a figure. Its time comes off the slice.
     * @private
     * @returns {Object|null}
     */
    _compute(hrid, calculator) {
        const start = performance.now();
        const actions = availableAlchemyActions(dataManager.getItemDetails?.(hrid)).filter(
            (type) => !alchemyActionBlock(type, hrid, calculator)
        );
        // Read once a pass: undefined until one item needs it, null where buyers do not matter
        if (actions.length && this._buyers === undefined) this._buyers = saleBuyers();
        const pick = actions.length ? rankAlchemyActions(hrid, actions, calculator, 0, this._buyers) : null;
        this._left -= performance.now() - start;
        return pick;
    }

    /** @private Everything that moves an alchemy figure, the gear and teas the calculator wears included */
    _stamp() {
        let context = null;
        try {
            context = resolveActionContext(ALCHEMY_TYPE);
        } catch {
            // Each calculation resolves its own
        }
        const gear = [...(context?.equipment?.values?.() || [])]
            .map((item) => `${item?.itemHrid || ''}+${item?.enhancementLevel || 0}`)
            .sort()
            .join(',');
        const drinks = (context?.drinks || []).map((drink) => drink?.itemHrid || '').join(',');
        const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === '/skills/alchemy')?.level;
        const data = dataManager.characterData;
        const rooms = [...(dataManager.getHouseRooms?.()?.values?.() || [])].map(
            (room) => `${room?.houseRoomHrid}:${room?.level}`
        );
        // A seal, an achievement, a guild or a MooPass buff moves a rate without moving the buff state version
        const buffs = [
            dataManager.personalActionTypeBuffsMap,
            data?.achievementActionTypeBuffsMap,
            data?.guildActionTypeBuffsMap,
            data?.mooPassActionTypeBuffsMap,
        ].map((map) => map?.[ALCHEMY_TYPE] || null);
        const values = expectedValueCalculator();
        return JSON.stringify([
            dataManager.getCurrentCharacterId?.(),
            level,
            dataManager.getBuffStateVersion?.(),
            marketAPI.lastFetchTimestamp,
            marketAPI.priceVersion,
            values?.completions,
            this._settingsEpoch,
            gear,
            drinks,
            rooms,
            data?.communityBuffs || null,
            buffs,
        ]);
    }
}
