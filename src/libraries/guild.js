/**
 * Guild Library
 * Guild XP, credits, roster, trials and the Guild Trial Simulator, the chat features, the achievement hints,
 * the Dungeon Shop Planner and the talisman window features
 *
 * Loads after the combat library and before the ui library. It was split out of
 * the combat bundle (and the trial simulator out of the sim bundle) when both sat
 * near the 2 MB @require ceiling.
 *
 * Exports to: window.Toolasha.Guild
 */

// Guild
import guildXPTracker, { guildXPTracker as guildXPTrackerInstance } from '../features/guild/guild-xp-tracker.js';
// Namespace-imported so a ui bundle import of these five roots reads this copy instead of
// inlining the whole guild graph (the externals map in rollup.config.js points here)
import * as guildTokenValue from '../features/guild/guild-token-value.js';
import * as guildTrialStore from '../features/guild/guild-trials-store.js';
import * as guildTrialsModule from '../features/guild/guild-trials.js';
import guildXPDisplay from '../features/guild/guild-xp-display.js';
import guildCreditValue, { shrinePlanner } from '../features/guild/guild-credit-value.js';
import guildRosterView from '../features/guild/guild-roster-view.js';
import guildProfileBack from '../features/guild/guild-profile-back.js';
import guildTrials, { guildTrials as guildTrialsStore } from '../features/guild/guild-trials.js';
import * as guildTrialExport from '../features/guild/guild-trial-recorder.js';
import guildTrialScoreboard from '../features/guild/guild-trial-scoreboard.js';
import guildTrialLedgerView from '../features/guild/guild-trial-ledger-view.js';
import guildMemberSkills from '../features/guild/guild-member-skills.js';
import trialGearGuard from '../features/guild/trial-gear-guard.js';
// The live trial stream, read by the combat bundle's unit badges and monster stat check through the
// stand-in singletonOwnership gives them (rollup.config.js)
import guildTrialDamage from '../features/guild/guild-trial-damage.js';
// Side-effect import: registers the Guild Trials overlay row
import '../features/guild/guild-trials-row.js';

// Guild Trial Simulator (it reaches the sim engine through Toolasha.Sim)
import guildTrialSim from '../features/combat-sim/guild-trial-sim.js';

// Moved out of the ui bundle, which sat near the 2,097,152 byte @require ceiling (#1419). None has a
// caller in another bundle beyond the entrypoint's registry and bundle-bridge's riskOfRuinUI() and ironCowFarmPanel().
import riskOfRuinUI from '../features/risk-of-ruin/risk-of-ruin-ui.js';
import leaderboardXPTracker from '../features/leaderboard/leaderboard-xp-tracker.js';
import leaderboardXPDisplay from '../features/leaderboard/leaderboard-xp-display.js';
import leaderboardRankBadges from '../features/leaderboard/leaderboard-rank-badges.js';
import ironCowFarmPanel from '../features/ironcow/ironcow-panel.js';

// What a game update changed for this character. Its only reader is the entrypoint's registry; it is here because the
// ui bundle is nearly full
import patchChanges from '../features/patch-changes/patch-changes.js';

// Chat, moved out of the ui bundle for the same reason (the 2,097,152 byte @require ceiling). The entrypoint's
// registry is the only reader; chat commands import the guild modules above, so they share this bundle's copies.
import chatCommands from '../features/chat/chat-commands.js';
import partyBadgeSplit from '../features/chat/party-badge-split.js';
import chatProfileLink from '../features/chat/chat-profile-link.js';
import mentionTracker from '../features/chat/mention-tracker.js';
import popOutChat from '../features/chat/pop-out-chat.js';
import whisperBack from '../features/chat/whisper-back.js';
import chatBlockList from '../features/chat/chat-block-list.js';
import chatHistoryExtender from '../features/chat/chat-history-extender.js';
import chat24hrTimestamps from '../features/chat/chat-24hr-timestamps.js';
import chatCalculator from '../features/chat/chat-calculator.js';
import chatLeftColumn from '../features/chat/chat-left-column.js';

// Moved out of the market bundle for the same reason. No module imports either of them.
import achievementFinisher from '../features/collection/achievement-finisher.js';
import dungeonShopPlanner from '../features/inventory/dungeon-shop-planner.js';

// The Craft Planner window. Only the entrypoint's registry reads it; here because this library has the room
import craftPlanner, { craftPlannerHandoff } from '../features/craft-planner/craft-planner-ui.js';

// The talisman window features, moved out of the ui bundle for the same reason. No ui module imports them; the
// Talismans ranking (actions and simui) reaches the reroll advisor at call time through Toolasha.Guild.
import talismanWindowValues from '../features/equipment/talisman-window-values.js';
import talismanTooltip from '../features/equipment/talisman-tooltip.js';
import talismanRollButtons from '../features/equipment/talisman-roll-buttons.js';
import talismanRerollAdvisor from '../features/equipment/talisman-reroll-advisor.js';

// Export to global namespace
const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

// Published by the market library until that reached its size ceiling; their public names stay where they were.
toolashaRoot.Market.achievementFinisher = achievementFinisher;
toolashaRoot.Market.dungeonShopPlanner = dungeonShopPlanner;

toolashaRoot.Guild = {
    achievementFinisher,
    dungeonShopPlanner,
    guildXPTracker,
    // The live tracker (roster, sign-ups, week): guildXPTracker above is only its registration record
    guildXPTrackerInstance,
    guildXPDisplay,
    guildCreditValue,
    // The live planner's two calls for the sims' shrine rows: guildCreditValue above is only its registration record
    shrinePlanner,
    guildRosterView,
    guildProfileBack,
    guildTrials,
    // The trials singleton (guildName + record) and the recorder's export
    // builder, read through bundle-bridge by the exportTrialData console helper
    guildTrialsStore,
    guildTrialExport,
    guildTokenValue,
    guildTrialStore,
    guildTrialsModule,
    guildTrialScoreboard,
    guildTrialLedgerView,
    // Read by the Trial Sim's skilling assignment for members' captured skill levels
    guildMemberSkills,
    trialGearGuard,
    guildTrialDamage,
    guildTrialSim,
    riskOfRuinUI,
    leaderboardXPTracker,
    leaderboardXPDisplay,
    leaderboardRankBadges,
    ironCowFarmPanel,
    patchChanges,
    craftPlanner,
    // The shrine planner's "Plan" button: craftPlanner above may be only its registration record
    craftPlannerHandoff,
    chatCommands,
    chatProfileLink,
    partyBadgeSplit,
    whisperBack,
    mentionTracker,
    popOutChat,
    chatBlockList,
    chatHistoryExtender,
    chat24hrTimestamps,
    chatCalculator,
    chatLeftColumn,
    talismanWindowValues,
    talismanTooltip,
    talismanRollButtons,
    talismanRerollAdvisor,
};

// Console-driven debug tools, kept out of the feature namespaces because
// nothing registers or schedules them — they only run when typed
toolashaRoot.Debug = {
    ...(toolashaRoot.Debug || {}),
    guildXp: () => guildXPTracker.debugState(),
};

console.log('[Toolasha] Guild library loaded');
