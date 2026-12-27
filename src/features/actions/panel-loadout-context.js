/**
 * The gear and teas an action panel's figures are for: the loadout picked in the game's own Loadout picker, which is
 * what Start and Add to Queue send. Without a readable picker the skill's default pick stands
 * (`resolveActionContext`).
 */

import config from '../../core/config.js';
import { resolveActionContext, resolveLoadoutContext, withActionContext } from '../../utils/action-context.js';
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
    // Nothing is watching this panel, so nothing would ever retry a remembered miss
    if (!watched.has(panel)) forgetMiss(panel);
    if (typeof loadoutStore()?.getAllSnapshots !== 'function') return null;
    const id = readPanelLoadoutChoice(panel, pickers)?.id;
    return Number.isFinite(id) ? id : null;
}

/**
 * What the panel's pick puts on, or nothing to override.
 * @param {Element|null} panel - The action panel
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {{loadoutId: number, context: {equipment: Map, drinks: Array}|null, loadoutName: string|null}|null} Null
 *   when there is no pick to follow; `loadoutName` is set for a saved loadout only
 */
export function pickedPanelContext(panel, actionTypeHrid) {
    const loadoutId = pickedLoadoutId(panel);
    if (loadoutId === null) return null;
    const snapshot = loadoutId > 0 ? loadoutStore().getSnapshotById?.(loadoutId) : null;
    // A pick this build has no loadout for is not followed: the figures and their label are the default's
    if (loadoutId > 0 && !snapshot) return null;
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
 * Draw a panel's figures with every calculator under them reading the panel's pick.
 * @param {Element|null} panel
 * @param {string} actionTypeHrid
 * @param {Function} draw - Synchronous
 * @returns {*} What `draw` returns
 */
export function underPanelPick(panel, actionTypeHrid, draw) {
    const picked = pickedPanelContext(panel, actionTypeHrid);
    return picked ? withActionContext(actionTypeHrid, picked.context, draw) : draw();
}

/** One observer per panel, shared by everything that follows its pick */
const watched = new WeakMap();

/** A search that found no picker is remembered until the game adds something to the panel */
function forgetMiss(panel) {
    if (!pickers.get(panel)?.path) pickers.delete(panel);
}

function openWatch(panel) {
    const followers = new Set();
    let queued = false;
    let added = false;
    const check = () => {
        queued = false;
        if (!panel.isConnected) return;
        if (added) forgetMiss(panel);
        added = false;
        const now = pickedLoadoutId(panel);
        for (const follower of [...followers]) {
            if (!followers.has(follower) || follower.drawn === now) continue;
            follower.drawn = now;
            try {
                follower.onChange();
            } catch (error) {
                console.error('[PanelLoadout] Redraw after a loadout pick failed:', error);
            }
        }
    };
    const schedule = () => {
        if (queued) return;
        queued = true;
        // After the game's own handler has taken the pick
        setTimeout(check, 0);
    };
    const observer = new MutationObserver((mutations) => {
        added ||= mutations.some((mutation) => mutation.addedNodes.length > 0);
        schedule();
    });
    observer.observe(panel, { childList: true, characterData: true, subtree: true });
    panel.addEventListener('change', schedule);
    forgetMiss(panel);
    return {
        followers,
        schedule,
        close: () => {
            observer.disconnect();
            panel.removeEventListener('change', schedule);
        },
    };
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
    let watch = watched.get(panel);
    if (!watch) {
        watch = openWatch(panel);
        watched.set(panel, watch);
    }
    const follower = { onChange, drawn: drawnId === undefined ? pickedLoadoutId(panel) : drawnId };
    watch.followers.add(follower);
    if (drawnId !== undefined) watch.schedule();
    return () => {
        watch.followers.delete(follower);
        if (watch.followers.size || watched.get(panel) !== watch) return;
        watch.close();
        watched.delete(panel);
    };
}
