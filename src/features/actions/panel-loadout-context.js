/**
 * The gear and teas an action panel's figures are for: the loadout picked in the game's own Loadout picker, which is
 * what Start and Add to Queue send. Without a readable picker the skill's default pick stands
 * (`resolveActionContext`).
 */

import config from '../../core/config.js';
import { resolveActionContext, resolveLoadoutContext } from '../../utils/action-context.js';
import { loadoutStore } from '../skilling-optimizer/skilling-setup.js';
import { readPanelLoadoutChoice } from './panel-loadout-picker.js';

/** Where each panel's picker was found, so a press does not walk the whole tree again */
const pickers = new WeakMap();

/**
 * @param {Element|null} panel
 * @returns {number|null} The picked loadout id (0 for "No Loadout"), or null when there is no pick to follow
 */
export function pickedLoadoutId(panel) {
    if (!panel || !config.getSetting?.('loadoutSnapshot')) return null;
    if (typeof loadoutStore()?.getAllSnapshots !== 'function') return null;
    const id = readPanelLoadoutChoice(panel, pickers)?.id;
    return Number.isFinite(id) ? id : null;
}

/**
 * What the panel's pick puts on, or nothing to override.
 * @param {Element|null} panel - The action panel
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {{loadoutId: number, context: {equipment: Map, drinks: Array}|null, loadoutName: string|null}|null} Null when there is no
 *   pick to follow; `loadoutName` is set for a saved loadout only
 */
export function pickedPanelContext(panel, actionTypeHrid) {
    const loadoutId = pickedLoadoutId(panel);
    if (loadoutId === null) return null;
    const snapshot = loadoutId > 0 ? loadoutStore().getSnapshotById?.(loadoutId) : null;
    return {
        loadoutId,
        context: resolveLoadoutContext(actionTypeHrid, loadoutId),
        loadoutName: snapshot?.name ?? null,
    };
}

/**
 * The gear and teas for the panel's figures: the picked loadout's, else the skill default's.
 * @param {Element|null} panel
 * @param {string} actionTypeHrid
 * @returns {{equipment: Map, drinks: Array}}
 */
export function panelActionContext(panel, actionTypeHrid) {
    return pickedPanelContext(panel, actionTypeHrid)?.context ?? resolveActionContext(actionTypeHrid);
}

/**
 * Call `onChange` when the panel's Loadout pick changes.
 * @param {Element} panel
 * @param {Function} onChange
 * @param {number|null} [drawnId] - The pick the figures on screen were drawn with, when an await lay between
 * @returns {Function} Stop watching
 */
export function watchPanelLoadout(panel, onChange, drawnId) {
    if (typeof MutationObserver === 'undefined') return () => {};
    // A search that found no picker is remembered until the game changes the panel
    const forgetMiss = () => {
        if (!pickers.get(panel)?.path) pickers.delete(panel);
    };
    forgetMiss();
    let drawn = drawnId === undefined ? pickedLoadoutId(panel) : drawnId;
    let queued = false;
    const check = () => {
        queued = false;
        if (!panel.isConnected) return;
        forgetMiss();
        const now = pickedLoadoutId(panel);
        if (now === drawn) return;
        drawn = now;
        try {
            onChange();
        } catch (error) {
            console.error('[PanelLoadout] Redraw after a loadout pick failed:', error);
        }
    };
    const schedule = () => {
        if (queued) return;
        queued = true;
        // After the game's own handler has taken the pick
        setTimeout(check, 0);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(panel, { childList: true, characterData: true, subtree: true });
    panel.addEventListener('change', schedule);
    if (drawnId !== undefined) schedule();
    return () => {
        observer.disconnect();
        panel.removeEventListener('change', schedule);
    };
}
