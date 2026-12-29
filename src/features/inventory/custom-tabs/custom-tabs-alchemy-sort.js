/**
 * A custom tab sorted by alchemy profit: its items in the order the tab's "Queue alchemy" walk queues them under
 * "Most profit first", by the same pick and figure (`utils/transmute-queue-items.js`). Market bundle only.
 *
 * The calculator is not cheap, so each item's pick is kept until something that changes a figure moves (`_stamp`).
 */

import config from '../../../core/config.js';
import dataManager from '../../../core/data-manager.js';
import marketAPI from '../../../api/marketplace.js';
import { alchemyProfitCalculator, expectedValueCalculator } from '../../../utils/bundle-bridge.js';
import { resolveActionContext, withSharedActionContexts } from '../../../utils/action-context.js';
import {
    alchemyActionBlock,
    availableAlchemyActions,
    orderByAlchemyPick,
    rankAlchemyActions,
} from '../../../utils/transmute-queue-items.js';

const ALCHEMY_TYPE = '/action_types/alchemy';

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
        this._picks = new Map();
        this.stamp = null;
        this._characterId = null;
        this._itemDetailMap = null;
        this._valuesAsked = false;
    }

    /**
     * A setting may move a figure (pricing mode, sell tax, valuations), so every one dates the picks.
     * @returns {Array<Function>} The unsubscribers
     */
    listen() {
        const moved = () => {
            this._settingsEpoch += 1;
        };
        return [config.onAnySettingChange?.(moved), config.onSettingsLoaded?.(moved)];
    }

    /**
     * Drop the picks when what they were worked out from has moved.
     * @param {boolean} hold - Keep them (the player is pointing at the grid or dragging), so no tile moves under it
     */
    refresh(hold) {
        // Another character's picks are never held, wherever the pointer rests
        const characterId = dataManager.getCurrentCharacterId?.();
        if (hold && this.stamp !== null && characterId === this._characterId) return;
        this._characterId = characterId;
        const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
        const stamp = this._stamp();
        if (stamp === this.stamp && itemDetailMap === this._itemDetailMap) return;
        this._picks.clear();
        this.stamp = stamp;
        this._itemDetailMap = itemDetailMap;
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
     * action, level too low, no figure) keeps its place after them.
     * @param {Array<HTMLElement>} tiles - In the order the tab shows without this sort
     * @param {(tile: HTMLElement) => string|null} hridOf - The tile's hrid, `+N` included
     * @returns {Array<HTMLElement>} A new array of the same tiles
     */
    order(tiles, hridOf) {
        const calculator = alchemyProfitCalculator();
        if (!calculator) return [...tiles];
        return withSharedActionContexts(() => {
            const steps = [];
            const seen = new Set();
            tiles.forEach((tile, tabIndex) => {
                const hrid = hridOf(tile);
                if (!hrid || /\+\d+$/.test(hrid) || seen.has(hrid)) return;
                seen.add(hrid);
                const pick = this._pick(hrid, calculator);
                if (pick) steps.push({ hrid, tile, tabIndex, pick });
            });
            const first = orderByAlchemyPick(steps, 'profit', steps, (step) => step.pick).map((step) => step.tile);
            const placed = new Set(first);
            return [...first, ...tiles.filter((tile) => !placed.has(tile))];
        });
    }

    /** @private @returns {Object|null} The walk's pick for an item, null when it would not queue it by a figure */
    _pick(hrid, calculator) {
        if (!this._picks.has(hrid)) {
            const actions = availableAlchemyActions(dataManager.getItemDetails?.(hrid)).filter(
                (type) => !alchemyActionBlock(type, hrid, calculator)
            );
            this._picks.set(hrid, actions.length ? rankAlchemyActions(hrid, actions, calculator) : null);
        }
        return this._picks.get(hrid);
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
            values?.generation,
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
