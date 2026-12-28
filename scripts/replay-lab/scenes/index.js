/** Every scene: the two halves, which state what a scene must show in two shapes (helpers-a.js, helpers-b.js) */
import market from './market.js';
import inventory from './inventory.js';
import networth from './networth.js';
import actions from './actions.js';
import alchemy from './alchemy.js';
import ui from './ui.js';
import settings from './settings.js';
import abilities from './abilities.js';
import account from './account.js';
import chat from './chat.js';
import collection from './collection.js';
import combat from './combat.js';
import combat_sim from './combat-sim.js';
import combat_stats from './combat-stats.js';
import crafting_plan from './crafting-plan.js';
import dev from './dev.js';
import enhancement from './enhancement.js';
import guild from './guild.js';
import house from './house.js';
import insights from './insights.js';
import ironcow from './ironcow.js';
import notifications from './notifications.js';
import patch_changes from './patch-changes.js';
import planner from './planner.js';
import profile from './profile.js';
import queue_monitor from './queue-monitor.js';
import risk_of_ruin from './risk-of-ruin.js';
import skilling_optimizer from './skilling-optimizer.js';
import tasks from './tasks.js';

export const FIRST_HALF = [...market, ...inventory, ...networth, ...actions, ...alchemy, ...ui, ...settings];

export const SECOND_HALF = [
    ...abilities,
    ...account,
    ...chat,
    ...collection,
    ...combat,
    ...combat_sim,
    ...combat_stats,
    ...crafting_plan,
    ...dev,
    ...enhancement,
    ...guild,
    ...house,
    ...insights,
    ...ironcow,
    ...notifications,
    ...patch_changes,
    ...planner,
    ...profile,
    ...queue_monitor,
    ...risk_of_ruin,
    ...skilling_optimizer,
    ...tasks,
];

export const SCENES = [...FIRST_HALF, ...SECOND_HALF];
