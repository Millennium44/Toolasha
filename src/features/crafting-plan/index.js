/**
 * Crafting Plan Feature
 * Shows the cheapest way to obtain a crafted item by comparing
 * buy vs craft at each material tier, and — when the guided walk is on —
 * steps through that plan one confirmation at a time.
 *
 * The merged task-board walk (`task-crafting-train.js`) ships in this bundle
 * because it is this plan and this walk, but it is its own registry feature so
 * that either can be turned off without the other.
 */

import config from '../../core/config.js';
import craftingPlanDisplay from './crafting-plan-display.js';
import craftingPlanWalk, { CRAFTING_PLAN_STARTER } from './crafting-plan-walk.js';

const PLAN_SETTING = 'actionPanel_bestCraftingPlan';

/** Undoes the settings listeners below */
let unsubscribers = [];

/**
 * Bring the plan panel in line with its own setting. The registry keeps this feature running while any
 * of its settings is on, so with the guided walk on, the plan's switch is neither a start nor a stop there.
 */
function followPlanSetting() {
    if (config.getSetting(PLAN_SETTING)) {
        craftingPlanDisplay.initialize();
        return;
    }
    if (!craftingPlanDisplay.isInitialized) return;
    // disable() lets go the materials a plan's own walk claimed, so that walk ends with it. A merged task
    // walk or an Iron Cow one holds its own and carries on
    const endWalk = craftingPlanDisplay.ownsRunningWalk();
    craftingPlanDisplay.disable();
    if (endWalk) craftingPlanWalk.stop('');
}

export default {
    name: 'Crafting Plan',
    initialize: () => {
        craftingPlanDisplay.initialize();
        // Gated on its own setting inside; the display's button is too
        craftingPlanWalk.initialize();
        if (unsubscribers.length === 0) {
            unsubscribers = [
                config.onSettingChange(PLAN_SETTING, followPlanSetting),
                // A whole-map reload (a sync pull) fires no per-key change
                config.onSettingsLoaded(followPlanSetting),
            ];
        }
    },
    disable: () => {
        unsubscribers.forEach((off) => off());
        unsubscribers = [];
        craftingPlanDisplay.disable();
        // An Iron Cow queue walk in progress is not this feature's to end
        craftingPlanWalk.disable(CRAFTING_PLAN_STARTER);
    },
    /** The walk itself, for tests and for anything that wants to drive it */
    walk: craftingPlanWalk,
};
