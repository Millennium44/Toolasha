/**
 * Guild trials, while they are running.
 *
 * The game's In Progress tab shows a bar and a level. It does not say how fast
 * the bar is moving, whether the tier in front of the party is reachable before
 * the hour ends, what the tier after that will cost, or what any of it is worth
 * when the tokens are paid out on Friday. Those are the four questions a guild
 * actually argues about while a trial is live, and all four are answerable from
 * the bar plus the rules — which is what this draws.
 *
 * The rules themselves, and every formula derived from them, are pinned in
 * `guild-trials-math.js`; reading the panel is `guild-trials-scrape.js`; the
 * samples and the building levels are `guild-trials-store.js`. This file is the
 * wiring: observe the tab, take a reading every few seconds while it is open,
 * and put three blocks on the screen.
 *
 * ## What it can and cannot know
 *
 * **Rates are measured, not computed.** Nothing in the client's static data
 * gives a tier's required work or a trial boss's health, so the first reading of
 * a tier says "measuring" and the second gives a rate. That is also why samples
 * are persisted: a player who checks the tab twice a minute should not restart
 * the measurement each time.
 *
 * **Tier growth is exact, anchored on one observation.** Projecting the tier
 * after the current one needs the curve the totals grow along, which is not in
 * client data — but both kinds' curves are now known exactly (`exactTierTotal`:
 * a tenth of the first tier's work per skilling tier, `10 + level` for a combat
 * boss), and they are ratios, so the bar in hand anchors the whole ladder. The
 * fitted growth factor survives only as a fallback.
 *
 * **A skilling tier can be known from its bar alone.** The bar's target is
 * `base × (1 + 0.1 × (tier − 1)) × (1 + 0.01 × participants)`, and the base is
 * learned per skill the first time a stated tier, the target and the
 * participant count are on screen together — after which a mid-trial join on
 * the In Progress tab, which carries no tier at all, still knows which tier it
 * is watching (`tierFromWorkTarget`, `tierSource: 'work-ladder'`).
 *
 * **Tiers cleared is inferred from the tier on screen.** A trial starts at tier
 * 1 and climbs one at a time, so a trial showing tier 7 has banked six. This is
 * the only inference here that is not measured, and it is the one thing on the
 * block that nothing has ever confirmed — so the payout no longer rests on it:
 * the points come from what the cards state (below), which is checked against
 * the guild's own announcements. It still drives the "Banked N tiers" line and
 * where the pace projection starts from.
 *
 * **Token payouts are worth something, approximately.** Tokens have no market
 * price, but the guild shop trades them for guild credits and credits are priced
 * off the items that convert into them, so the payout rows carry a derived gold
 * figure labelled "via credit exchange" (`guild-token-value.js`). Without an
 * exchange rate the rows show the bare token count they always did.
 *
 * **Nothing arrives while the tab is shut.** This is the honest limit of the
 * whole feature and it is worth stating where somebody will read it: no socket
 * message carries a running trial's pool fill or a boss's health, so a reading
 * only exists because the tab was on screen when the sampler ran. A trial can
 * therefore be live, and this can have nothing to say about it, and both of
 * those can be true at once. Everything downstream — the blocks here, the
 * overlay tile in `guild-trials-row.js` — must say *that* rather than going
 * quiet, because a blank surface during a live trial is indistinguishable from a
 * broken one. It was reported as a broken one.
 *
 * **Zero is a claim, and usually the wrong one.** Three separate things used to
 * reach the screen as `0`: a tier that has not been seen because only the In
 * Progress tab was ever open (it carries no tier), a trial genuinely still on
 * its first tier, and a pace that could not be projected. The first is *unknown*
 * and the block now says which of the three it is, along with what to open to
 * fix it. A player who joins a trial midway sees the first of these until they
 * look at the Trials tab once, and it is not a failure of the arithmetic.
 *
 * **The game states what a trial has earned, and it wins.** The Trials tab's
 * cards carry an "840 pts" line, and four days of the guild's own chat
 * announcements say the sum of exactly those figures is the Guild Points the
 * guild is paid. So the payout block sums the cards. They are *Guild Points* —
 * base points with the Builder's Hall bonus already applied — which is the one
 * thing this file used to get wrong in both directions at once: it compared them
 * against the ladder's un-bonused figures and reported a disagreement on every
 * card of every week, and it looked each figure up under its own inference about
 * how many tiers were banked, missed by a tier every time, and fell back to the
 * ladder. Announced 2,880; panel said 2.4K.
 *
 * **A combat trial's DPS can be split per player.** The card's "Party DPS" is
 * measured off the boss bar and cannot say who is producing it. The fight itself
 * is an ordinary battle on the wire, so `guild-trial-damage.js` attributes it —
 * but only for fights this client is actually in, and only when the fight can be
 * shown to be the trial's.
 *
 * **Payout bonuses are 2% per level, both of them.** Guild Points scale with the
 * Builder's Hall and token payouts with the Treasury, and both in-game upgrade
 * popups confirm the same rule ("Guild Points: +20% → +22%" at Hall level 10,
 * "Guild Token Rewards: +10% → +12%" at Treasury level 5). The *levels* arrive
 * on guild traffic and are captured and persisted the moment they are seen. When
 * a level has not been seen the Builder's Hall bonus can still be recovered from
 * the cards themselves — a card states Guild Points for a tier whose base the
 * ladder knows, and the ratio is the bonus — and the Treasury, which has no such
 * shortcut, is left out of the token figures with the block saying so.
 *
 * **A combat card is health then mana.** Both bars belong to the boss, and only
 * the first is damage. The rate is accumulated across tier clears rather than
 * fitted to a falling bar, because a combat trial is a ladder of bosses and the
 * bar jumps *up* every time one dies — see `combatDamageRate`.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { isTestServer } from '../../utils/game-server.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { formatEta } from '../../utils/progress-eta.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { guildXPTracker } from './guild-xp-tracker.js';
import {
    EXTRA_TIER_POINTS,
    TRIAL_ACTIVE_MS,
    TRIAL_MAX_LEVEL,
    TRIAL_MAX_TIER,
    TRIAL_SKILLS,
    baseWorkFromObservations,
    combatDamageRate,
    estimateGrowthPerTier,
    etaMs,
    exactTierTotal,
    inferBuildersHallBonus,
    levelFromTier,
    nextTierPreview,
    parseCurrentTrialsData,
    partialTierCredit,
    payoutProjection,
    projectPace,
    projectTierTotal,
    ratePerMs,
    participantScale,
    tierFromWorkTarget,
    tierMarginalPoints,
    trialBankedBasePoints,
    trialFromHrid,
    trialWeekStart,
} from './guild-trials-math.js';
import guildTrialDamage, { attributionCoverage, encounterOf, encounterOfMonster } from './guild-trial-damage.js';
import guildTrialSkilling from './guild-trial-skilling.js';
import guildTrialStatsModal from './guild-trial-stats-modal.js';
import guildLoadoutCapture from './guild-loadout-capture.js';
import guildTrialRecorder, {
    buildTrialExport,
    downloadTrialExport,
    trialExportIsEmpty,
} from './guild-trial-recorder.js';
import guildTrialScoreboard from './guild-trial-scoreboard.js';
import trialHistory from './trial-history.js';
import guildTrialBossDebuffsUI from './guild-trial-boss-debuffs-ui.js';
import guildTrialUnitGrid from './guild-trial-unit-grid.js';
import { guildRosterPanel } from './guild-roster-view.js';
import guildMemberSkills from './guild-member-skills.js';
import guildTrialTrace, { describeTraceStatus } from './guild-trial-trace.js';
import guildTrialAbilities from './guild-trial-abilities.js';
import guildTrialAbilitiesFeature, { openTrialAbilitiesPanel } from './guild-trial-abilities-ui.js';
import { openTrialInputCapture, closeTrialInputCapture } from './guild-trial-input-capture.js';
import { openTrialLedgerPanel } from './guild-trial-ledger-view.js';
import { forecastTrial, trialWave } from './guild-trial-forecast.js';
import {
    earlyPaceHover,
    expectedRange,
    foldServerTierClears,
    INIT_PAYLOAD_FRESH_MS,
    initPayloadAgeMs,
    rangeHover,
    rateEvidence,
    serverClockOffset,
    tierClearTimes,
    tierTimingAsForecast,
    tierTimingForecast,
} from './guild-trial-tier-timing.js';
import { renderTierBadge } from './guild-trial-tier-badge.js';
import guildTrialAlerts from '../notifications/guild-trial-alerts.js';
import { describeGuildTokenGold } from './guild-token-value.js';
import {
    NOT_A_CLOCK_RE,
    classifyReadings,
    findTrialClockMs,
    findTrialsRoot,
    inFloatingDialog,
    matchTrialHrid,
    onTrialTab,
    parseClockMs,
    readPersonalStats,
    readTrialStatus,
    readTrialTiles,
    textLines,
} from './guild-trials-scrape.js';
import {
    archiveCycle,
    archiveEarlierCycles,
    archiveFinishedCycle,
    WEEK_ROLLOVER_REASON,
    trialHourStartedAt,
    emptyRecord,
    guildTrialsStorageKey,
    loadTrialRecord,
    loadTrialClearedAt,
    applyTrialClear,
    loadWorkBases,
    mergeTrialRecords,
    purgeLegacyTrialRecord,
    readPayoutBonuses,
    recordProvenance,
    recordScheduled,
    recordServerTiers,
    recordTileSample,
    rollRecordToWeek,
    saveTrialRecord,
    saveTrialRecordBeforeTeardown,
    saveWorkBases,
    scheduledFromPayload,
    weeklyTrialSetFrom,
    weeklyTrialsAfter,
    scrubWaveObservations,
    tileKey,
    tilePersonalStats,
} from './guild-trials-store.js';
import {
    FOREIGN_CYCLE_REASON,
    cyclePointsText,
    cycleTokensText,
    pastCycles,
    summariseArchivedCycle,
} from './guild-trial-history.js';
import {
    cycleTrialsOf,
    historyRowFor,
    liveTrialResults,
    resultCycleCap,
    trialHistoryBest,
    trialHistoryCell,
    trialHistoryCells,
    trialHistoryDetail,
    trialHistoryTiers,
    trialResultsHistory,
    trialResultsOf,
} from './guild-trial-results.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';

/** Class every injected element carries, so cleanup is one query */
const CSS_CLASS = 'mwi-trial-info';

/**
 * The inline style `_placeBlock` last wrote on each block, and what the browser read it back as, so an
 * unchanged style is not written again. Keyed by the element: a block the game tore down takes its entry with it.
 * @type {WeakMap<Element, {style: string, readBack: string}>}
 */
const writtenBlockStyles = new WeakMap();

/** Marks the scoreboard toggle beside the guild panel's tabs, so every copy can be found and removed */
const SCOREBOARD_TAB_ATTR = 'data-mwi-scoreboard-tab';

/**
 * The guild panel's own tab strip — Overview, Members, Trials and the rest.
 *
 * Found by role, never by the shared Tabs component's class: that class prefix
 * is carried by the strip's wrapper and its panels container as well as by the
 * tabs, so a substring match lands on the wrapper first. Two other strips are
 * refused: one inside a floating dialog (the trial stats modal's per-member tabs
 * are built off the same component and nested inside the panel), and one inside
 * a tab's own content, such as the Trials tab's Trials / In Progress pair.
 *
 * @param {Element} panel - The guild panel
 * @returns {Element|null} The `role="tablist"` element, or null
 */
export function guildPanelTabList(panel) {
    for (const list of panel?.querySelectorAll?.('[role="tablist"]') || []) {
        if (inFloatingDialog(list)) continue;
        const content = list.closest('[class*="TabsComponent_tabPanelsContainer"]');
        if (content && panel.contains(content)) continue;
        return list;
    }
    return null;
}

/** How often a reading is taken while the tab is open */
const SAMPLE_MS = 5000;

/**
 * The longest a sample that changed nothing but the cards' stated-points series waits to be saved.
 *
 * The Trials tab files a point sample on every card every five seconds even when nothing on it moved, and each save
 * reads, merges and writes the whole record (archive included) — tens of milliseconds of main thread for a series
 * that holds the same figure. Anything else a pass changes is saved at once, as before; see `_saveSampled`.
 */
export const POINTS_SAVE_MS = 60_000;

/**
 * What a sampler save would write, less what may wait for {@link POINTS_SAVE_MS}: the stated-points series
 * (`pointSamples`) and the time a card's badge was last read (`tierReadAt`, which every Trials-tab pass restamps
 * beside it). A bar-reading series is reduced to its length and ends, which is enough to see a sample added.
 * @param {Object|null} record - The record in hand
 * @returns {string|null} Null when it cannot be told, which saves at once
 */
export function sampleSaveSignature(record) {
    try {
        return JSON.stringify(record, (key, value) => {
            if (key === 'pointSamples' || key === 'tierReadAt') return undefined;
            if (key === 'samples' && Array.isArray(value)) return [value.length, value[0]?.t, value.at(-1)?.t];
            return value;
        });
    } catch {
        return null;
    }
}

/** Every trial starts here, which is what makes the first tier knowable */
const FIRST_TIER = 1;

/**
 * How stale a spectated pool reading may be before it stops standing in.
 *
 * The stream ticks several times a second while the fight view is open and stops
 * dead when it closes. Ten seconds is long enough to bridge a redraw and short
 * enough that a closed view stops feeding the card a health that is no longer
 * moving — which would read as a rate of zero on a trial that is running fine.
 */
const SPECTATED_POOL_FRESH_MS = 10_000;

/**
 * How old a trial's newest bar reading may be before it stops timing a kill.
 *
 * A card is sampled on every pass it carries a bar, so its newest sample is
 * this pass's unless nothing on screen is reading it: a Trials card whose fight
 * view has shut, or an In Progress card between tiers. A minute bridges the
 * latter; past it, a time-to-clear off the last reading is a figure from
 * whenever the view shut, redrawn unchanged on every pass.
 */
const READING_STALE_MS = 60_000;

/**
 * How old a bar reading may be and still teach a skill's base work.
 *
 * The record's last target survives tab switches, and a tier that cleared
 * while the tab was shut would pair the *old* target with the *new* badge —
 * a wrong base learned once states wrong tiers with confidence from then on.
 * Fifteen seconds matches the skilling stream's own freshness window.
 */
const WORK_BASE_LEARN_FRESH_MS = 15_000;

/**
 * The tag a learned work base carries to say it is one monster's.
 *
 * Bases learned before it existed may be off a two-Badger graft that had only
 * named one slot (a refresh mid-tier), or off the wave's sum: on a
 * multi-monster wave an untagged base is not to be trusted, and is dropped.
 * Single-monster encounters and skilling bases have one scale and keep theirs.
 */
const WORK_BASE_SCALE = 'monster';
const WORK_BASE_VERSION = 2;

/** What a card's level line looks like, for finding the node the tier badge belongs on */
const LEVEL_LINE_RE = /Lv\.\s*\d+/;

/** Where the folded history sections are remembered (the `settings` store; device-local, listed in `LOCAL_ONLY_KEY_PREFIXES`) */
const SECTION_FOLDS_KEY = 'guildTrialSectionFolds';

/**
 * How a fight's walked tier is worded: a range, "too early to say", or null to state it as a point.
 *
 * @param {{low: number, high: number, point?: number, early?: boolean}|null|undefined} range - From `expectedRange`
 * @returns {{text: string, hover: string}|null} Null when the range has no spread and is not early
 */
function rangedPace(range) {
    if (!range) return null;
    if (range.early) return { text: 'too early to say', hover: `\n${earlyPaceHover(range.point)}` };
    if (range.high > range.low) return { text: `~T${range.low}–${range.high}`, hover: rangeHover(range) };
    return null;
}

/**
 * A history section's heading as a button that folds it.
 * @param {string} key - The block key, carried in `data-fold`
 * @param {string} label - The heading
 * @param {string} title - The hover, already escaped
 * @param {boolean} collapsed - Whether the section is folded
 * @param {boolean} [inline] - Size to its label instead of a full-width row, so it can lead a row of figures
 * @returns {string} Markup
 */
function foldHeading(key, label, title, collapsed, inline = false) {
    const size = inline
        ? 'flex:none; width:auto; min-height:24px; margin:0;'
        : 'width:100%; min-height:32px; margin:0 0 2px;';
    return (
        `<button type="button" data-fold="${key}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${title}" ` +
        `style="display:flex; align-items:center; gap:6px; ${size} padding:0; ` +
        `background:none; border:0; cursor:pointer; text-align:left; color:${ACCENT}; font:inherit; font-weight:700;">` +
        `<span aria-hidden="true">${collapsed ? '▸' : '▾'}</span><span style="min-width:0; overflow-wrap:anywhere;">${label}</span></button>`
    );
}

/** The shade on every other Trial history row, faint on the game's dark panel */
const TRIAL_HISTORY_STRIPE = 'rgba(255,255,255,0.04)';

/** A Trial history row under the pointer, a step stronger than the stripe */
const TRIAL_HISTORY_HOVER = 'rgba(255,255,255,0.08)';

/** Cycles the Trial history table has a column for; earlier ones are in each row's hover */
const TRIAL_HISTORY_COLUMNS = 5;

const ACCENT = '#8fd3ff';
const DIM = '#9ca3af';
const GOOD = '#4ade80';
const WARN = '#f0a830';

/**
 * First-tier totals confirmed by direct observation, as cold-start seeds.
 *
 * The learned store answers first and overrides these; the seeds exist because
 * the store cannot cross a browser profile — the user's second account, in a
 * second browser, mid-joined a trial and had base and bar in front of it with
 * no way to connect them ("tier not known yet" over a bar reading 8,276/51,360
 * = 40,000 × 1.2 × 1.07 exactly). Each entry is backed by observations this
 * codebase already carries:
 *
 * - **crafting 40,000** — two guilds and an export: 49,920 = ×1.2×1.04 (T3,
 *   4 signed), 88,920 = ×1.9×1.17 (T10, 17 signed), and a full T2–T15 ladder
 *   41,600 × (1 + 0.1(t−1)) in the recorded week.
 * - **foraging 40,000** — a live trial watched through 40,800 / 44,880 /
 *   48,960 with 2 signed up.
 * - **alchemy 40,000** — a live card at 65,280 = ×1.6×1.02 (T7, 2 signed).
 * - **Trial Chameleon 550,000** — the pool bar's own ladder 550,000 / 600,000
 *   / 650,000 / 700,000 = (100 + 10t) × 5,000, with the HP bar exactly ×1.04
 *   beside it in a 4-participant guild and ×1.03 in a 3-participant one.
 * - **Trial Badger 330,000** — a `new_guild_battle` sheet: 429,000 with 30 in
 *   the trial, 330,000 × 1.3 exactly.
 *
 * Every observed skilling base has been 40,000, on every skill it has ever
 * been checked against, so all ten skilling trials are now seeded with it
 * rather than only the three that had been watched from the inside.
 *
 * That gap was not harmless. A base is *learned* only from a live progress bar
 * ({@link GuildTrials#_learnWorkBase}), and a bar only ever streams for a trial
 * this character joined — so an unjoined Milking or Tailoring card could never
 * learn one, and "learns on its first stated-tier moment" described a moment
 * that structurally never arrived. The work ladder was therefore unavailable
 * for exactly the cards with nothing else to go on. The learned store still
 * answers first and overrides these, so a skill that turns out to differ
 * corrects itself the moment somebody joins it.
 */
const SKILLING_WORK_BASE = 40_000;

const DEFAULT_WORK_BASES = {
    ...Object.fromEntries(TRIAL_SKILLS.map((skill) => [skill, SKILLING_WORK_BASE])),
    'trial chameleon': 550_000,
    'trial badger': 330_000,
};

/**
 * Which scale a combat reading is on, for pairing like with like.
 *
 * Every combat boss reading the sampler files says what it summed: `source`
 * is `pool` for the spectator stream's wave grafted onto a barless card, or
 * `cards` for the DOM's own bars (two same-named Badger cards are folded into
 * one by `mergeWaveTiles`), and `slots` is how many monsters went into it.
 *
 * A reading filed before the tag existed was a DOM bar or an untagged graft;
 * on a single-monster encounter — or one whose wave count nothing has
 * stated — either is the same one-card scale as `cards:1`, and the rate history
 * survives the upgrade. On a known multi-monster wave it is `card`, a scale of
 * its own: it may be one Badger or both, and nothing can say which.
 *
 * `pool:2` and `cards:2` are the same wave from two clocks — the stream per
 * tick, the DOM per redraw — and are kept apart for that reason. A wave known
 * to be one monster (Chameleon, Hedgehog, Jellyfish) is one boss's health
 * whichever reads it, so its graft is `cards:1` too and a tab switch does not
 * restart the rate, as before the readings were tagged.
 *
 * @param {Object|null} reading - A stored reading
 * @param {number|null} [waveCount] - The encounter's monster count, where known
 * @returns {string} `card`, or `<source>:<slots>`
 */
export function readingScale(reading, waveCount = null) {
    if (typeof reading?.source !== 'string') {
        return Number.isFinite(waveCount) && waveCount > 1 ? 'card' : 'cards:1';
    }
    const count = Number.isFinite(reading.waveCount) && reading.waveCount > 0 ? reading.waveCount : waveCount;
    if (count === 1 && reading.slots === 1) return 'cards:1';
    return `${reading.source}:${Number.isFinite(reading.slots) ? reading.slots : ''}`;
}

/**
 * A one-monster first-tier base, put on the scale of the reading it is meant to
 * identify.
 *
 * Every work base is one monster's (`DEFAULT_WORK_BASES`, and what
 * {@link GuildTrials#_learnWorkBase} stores). A reading that summed the whole
 * wave — both Badger cards, or the stream's pool — takes the base times the
 * wave's monster count; an untagged reading (a skilling bar, a single-boss
 * card filed before the tag) takes it as it is. A reading that summed fewer
 * monsters than the wave fields (one Badger card mounted, one slot named after
 * a refresh) is a fraction of the wave, and identifies no tier at all.
 *
 * @param {number|null} base - The one-monster base
 * @param {Object|null} reading - The reading the tier is read off, or null for a skilling bar
 * @returns {number|null} The base on the reading's scale, or null when none applies
 */
export function waveLadderBase(base, reading, waveCount = null) {
    if (!Number.isFinite(base) || base <= 0) return null;
    const monsters = readingMonsters(reading, waveCount);
    return monsters === null ? null : base * monsters;
}

/** How far a partial reading, scaled up to its wave, may sit from the target a tier was stated for */
const PARTIAL_WAVE_MARGIN = 0.01;

/**
 * How many monsters a combat reading stands for: 1 for an untagged reading,
 * the wave's count for one that summed the whole wave, null for a partial one.
 *
 * A reading tagged before the game data arrived carries no `waveCount`, and
 * reads against the count known now: one Badger card filed then is still one
 * of two.
 *
 * @param {Object|null} reading - A stored reading
 * @param {number|null} [waveCount] - The wave's monster count, for a reading that lacks one
 * @returns {number|null}
 */
export function readingMonsters(reading, waveCount = null) {
    if (typeof reading?.source !== 'string') return 1;
    const stated = Number.isFinite(reading.waveCount) && reading.waveCount > 0 ? reading.waveCount : null;
    const known = Number.isFinite(waveCount) && waveCount > 0 ? waveCount : null;
    const count = stated ?? known;
    const slots = Number.isFinite(reading.slots) && reading.slots > 0 ? reading.slots : null;
    // An encounter the game data does not describe counts what was summed
    const monsters = count ?? slots ?? 1;
    return slots !== null && slots < monsters ? null : monsters;
}

/**
 * Everything derivable about one trial, from its stored samples.
 *
 * Pure, and exported for tests: it takes a record and returns numbers, and never
 * touches the DOM, the clock or storage.
 *
 * @param {Object} record - A tile record from `guild-trials-store.js`
 * @param {Object} [options] - Context
 * @param {number} [options.participants] - Signed-up participants, for the next-tier caption
 * @param {number|null} [options.timeLeftMs] - Active time left in the trial
 * @param {number|null} [options.buildersHallBonus] - Builders Hall bonus fraction, for reading the card's points
 * @param {string|null} [options.phase] - `scheduled`, `live` or `completed`, for the first-tier rule
 * @param {number|null} [options.workBase] - The skill's learned first-tier work, for the work-ladder tier rung
 * @param {string|number|null} [options.characterId] - Whose personal figures the analysis reports
 * @param {number|null} [options.now] - The clock the time left was read at. Without it the newest
 *   reading is taken as current; with it, a reading older than {@link READING_STALE_MS} times nothing
 * @returns {{kind: string, tier: number|null, level: number|null, tiersClearedSoFar: number,
 *   rate: number|null, rateNote: string|null, remaining: number|null, total: number|null,
 *   etaMs: number|null, growthPerTier: number|null, next: Object|null, pace: Object|null,
 *   samples: number, timeLeftMs: number|null, tiers: Array<{tier: number, total: number}>,
 *   personalByTier: Object, readingAgeMs: number|null, readingStale: boolean,
 *   readingSuperseded: boolean}} Analysis. `readingSuperseded` is a stale reading known to be of a tier
 *   since cleared
 */
export function analyseTrial(
    record,
    {
        participants = 0,
        timeLeftMs = null,
        buildersHallBonus = null,
        phase = null,
        workBase = null,
        liveTierFloor = null,
        characterId = null,
        now = null,
        waveCount = null,
    } = {}
) {
    const samples = Array.isArray(record?.samples) ? record.samples : [];
    const kind = record?.kind === 'combat' ? 'combat' : 'skilling';

    // What the badge on the card means, which is not what this assumed.
    //
    // Watched through a live trial: after the first tier cleared the card read
    // "Lv.100, 236 pts, T1", and after the second "Lv.110, 354 pts, T2" — while
    // the pool on the In Progress tab was plainly the *third* one. So the badge
    // counts tiers **banked**, and the tier being fought is one past it. The old
    // rule (badge is the tier in progress, banked is one fewer) was wrong in
    // both directions at once and produced "Banked 1 tier" under a T2 badge.
    //
    // That also settles the completed case the same way, which is what the
    // points identity already said: a finished card's badge is what it reached.
    //
    // Before any badge exists, a running trial is on its first tier and has
    // banked nothing — every trial starts there. A card already stating points
    // is a mid-trial join and keeps the unknown-tier behaviour.
    const badge = Number.isFinite(record?.tier) ? record.tier : null;
    const statedPoints = Object.keys(record?.pointsByTier || {}).some(
        (entry) => Number(record.pointsByTier[entry]) > 0
    );
    const completed = Boolean(record?.completed);

    // Whether this trial has finished anything at all. The points are what say
    // so, and they are what tells the two readings of a badge apart:
    //
    //   "Lv.100, 0 pts, T1"   — tier one, in progress, nothing banked
    //   "Lv.100, 236 pts, T1" — tier one banked, tier two being fought
    //
    // Both were watched on the same card an hour apart. Without the points half
    // of that rule a combat card sitting at Lv.100 during the *skilling* hour
    // claimed a banked tier for a trial that had not started, and put it in the
    // payout.
    //
    // A card that *states* zero is the third reading, and it is a wipe: the
    // Hedgehog party fell before clearing tier one, so its card read "Lv.100,
    // 0 pts, Completed". Letting `completed` imply "earned" credited it the tier
    // it was fighting, and the block said "Banked 1 tier · finished" for a trial
    // that banked nothing. A stated zero outranks the completed badge; a card
    // whose points were never seen at all is unchanged.
    const statedZero = record?.points === 0;
    const earned = statedPoints || record?.points > 0 || (completed && !statedZero);
    const assumeFirst = phase === 'live' && badge === null && !earned;
    const observations = Array.isArray(record?.tiers) ? record.tiers : [];

    const history = samples.map((sample) => sample?.readings || []);
    const { bossIndex, poolIndex } = classifyReadings(history, kind);
    const index = kind === 'combat' ? bossIndex : poolIndex;
    const direction = kind === 'combat' ? -1 : 1;

    // Read ahead of the tier because the tier may now be derived *from* it: the
    // bar's target is the one thing the In Progress card does carry
    const latest = index === null ? null : samples[samples.length - 1]?.readings?.[index] || null;
    const total = Number.isFinite(latest?.max) ? latest.max : null;
    // The wave's size, from whichever stored reading has said it, else the
    // game data the caller resolved — a reading tagged before that data
    // arrived carries none of its own
    const statedWave =
        index === null
            ? null
            : (samples
                  .map((sample) => sample?.readings?.[index]?.waveCount)
                  .reverse()
                  .find((count) => Number.isFinite(count)) ?? null);
    const knownWave = statedWave ?? (Number.isFinite(waveCount) && waveCount > 0 ? waveCount : null);
    const latestMonsters = kind === 'combat' ? readingMonsters(latest, knownWave) : 1;
    const remaining = latest ? (direction === -1 ? latest.current : Math.max(0, latest.max - latest.current)) : null;

    // The tier being fought, which is what a rate, a pace and a forecast are
    // about — from the best of four rungs, each labelled so a caption can say
    // where the number came from:
    //
    // 1. **The badge** ('card'), read as the comment above explains it.
    // 2. **The socket** ('socket'): `guild_skilling_updated.tier` states the
    //    tier in progress outright, and the store keeps it as `liveTier`.
    // 3. **The work ladder** ('work-ladder'): the bar's target identifies the
    //    tier once the skill's base work is known — see `tierFromWorkTarget`.
    //    This is what makes a mid-trial join on the In Progress tab knowable
    //    without ever opening the Trials tab.
    // 4. **The first-tier rule** ('first-tier-rule'), as before.
    //
    // ## The rungs go stale at different speeds, and that decides who wins
    //
    // Live evidence, one moment, two tabs: the In Progress bar read
    // 17,353/99,840 — a target only T15 produces — while the panel said
    // "Banked 8 tiers" and "Next tier work (T10)". A `liveTier` of 9, stated
    // hours earlier when the trial genuinely was on tier 9, had been persisted
    // and never invalidated, and the rung order let it outrank the bar in
    // front of the player until a Trials-tab visit rewrote the badge.
    //
    // So staleness is now handled twice over:
    //
    // - A socket-stated tier is only believed **for the pool it was stated
    //   with**. The update carries `targetWorkValue`, the store keeps it as
    //   `liveTierTarget`, and the moment the bar's target no longer matches,
    //   the statement is about a tier that has since cleared and is dropped.
    // - Tiers only climb, so the winner is the **largest** valid rung — the
    //   badge and the socket can lag but never lead, and the work ladder reads
    //   the bar as it is *now*. Ties go to the stated sources over the derived
    //   one.
    //
    // The work ladder no longer needs the learned store to have spoken: any
    // correctly-filed tier observation from this trial backs the base out
    // (`baseWorkFromObservations`), so a record that once knew its tier keeps
    // knowing it as later tiers clear with the tab sitting open.
    const fromBadge = badge !== null ? (completed || !earned ? badge : badge + 1) : null;

    const socketTarget = Number.isFinite(record?.liveTierTarget) ? record.liveTierTarget : null;
    // A reading of part of a wave (one monster's max) is compared on the wave's scale, as `waveLadderBase`
    // prices a wave: its monsters share one maximum (Swarm's four did, in the 2026-11-02 capture). Not a plain
    // "the part cannot exceed the whole": one of four monsters stays under any earlier tier's target. A tier is
    // 3% or more above the last, so the margin only covers rounding.
    const partialWave = kind === 'combat' && latestMonsters === null;
    const waveTotal = partialWave ? (total * (latest.waveCount ?? knownWave)) / latest.slots : total;
    const socketStale =
        socketTarget !== null &&
        Number.isFinite(waveTotal) &&
        (partialWave
            ? Math.abs(waveTotal - socketTarget) > socketTarget * PARTIAL_WAVE_MARGIN
            : total !== socketTarget);
    const fromSocket = !completed && !socketStale && Number.isFinite(record?.liveTier) ? record.liveTier : null;

    // The guild payload's `highestTier` for this trial's party ('server'): tiers
    // banked, stated for every party whether this character joined or not, so
    // it places a mates' trial on the ladder on either tab. Believed only within
    // a trial's hour of that tier banking — a week holds more than one cycle,
    // and the last one's count is not this one's — and never without a clock to check
    // that against.
    const serverFresh =
        Number.isFinite(record?.serverTier) &&
        Number.isFinite(record?.serverTierAt) &&
        Number.isFinite(now) &&
        now - record.serverTierAt <= TRIAL_ACTIVE_MS;
    const serverBanked = serverFresh ? record.serverTier : null;
    const fromServer =
        serverBanked !== null && !completed
            ? record.serverDone
                ? Math.max(FIRST_TIER, serverBanked)
                : Math.min(serverBanked + 1, TRIAL_MAX_TIER)
            : null;

    // Only an observation above the first tier may seed the fallback base: a
    // tier-1 observation may be the first-tier rule's own filing, and a base
    // derived from it "confirms" tier 1 by construction — an assumption
    // relabelled as arithmetic. Combat records file both of a card's bars as
    // observations and the two sit on differently-scaled ladders, so the
    // observation fallback is a skilling-only shortcut; a combat base comes
    // from the learned store.
    const anchoredObservations = observations.filter((observation) => Number(observation?.tier) >= 2);
    const ladderBase =
        Number.isFinite(workBase) && workBase > 0
            ? workBase
            : kind === 'skilling'
              ? baseWorkFromObservations(anchoredObservations, participants, kind)
              : null;

    // A combat card's *second* bar is the cleaner tier anchor: it is the
    // tier's own pool, scaling purely with the tier's level — observed live as
    // 547,970/550,000 at T1 becoming 597,970/600,000 at T2, exactly 110 → 120
    // on a 5,000-per-unit base, with no participant factor to get right. The
    // boss health (first bar) carries the 1%-per-participant scale and backs
    // out the *same* base, so it still identifies the tier when the second bar
    // is absent, at the cost of needing the participant count.
    // Only a single monster's second bar: on a folded wave it is every
    // monster's mana summed, which no one-monster base describes
    const combatPoolTarget =
        kind === 'combat' && latestMonsters === 1 && Number.isFinite(samples[samples.length - 1]?.readings?.[1]?.max)
            ? samples[samples.length - 1].readings[1].max
            : null;
    // The base is one monster's; the bar may be the whole wave's. Two Trial
    // Badgers grafted off the spectator stream read 971,520 against a
    // one-Badger base, and the combat inverse put that ratio of two at T12 —
    // "On pace for 12 tiers", "Banked 11" — on a party that had barely cleared
    // one. See {@link waveLadderBase}.
    const bossLadderBase = waveLadderBase(ladderBase, kind === 'combat' ? latest : null, knownWave);
    // A base backed out of this trial's own totals carries the same party in it; a learned one does not
    const ladderParty = Number.isFinite(workBase) && workBase > 0 && !(participants > 0) ? null : participants;
    const fromWorkLadder = !completed
        ? ((combatPoolTarget !== null
              ? tierFromWorkTarget({ target: combatPoolTarget, baseWork: ladderBase, participants: 0, kind })
              : null) ??
          tierFromWorkTarget({
              target: total,
              baseWork: bossLadderBase,
              participants: ladderParty,
              kind,
          }))
        : null;

    // A tier the game is stating *now* — the socket's, for the very pool on
    // the bar, or the spectator stream flowing this render — is the answer, and
    // a derived tier only fills the gap where nothing states one. Letting the
    // largest rung win handed T12 off the work ladder the win over a fresh
    // stated T1; the badge and the guild payload stay in the race, because
    // they lag by a scrape and the ladder is what catches them up.
    const freshSocket = fromSocket !== null && socketTarget !== null && socketTarget === total ? fromSocket : null;
    const freshFloor = !completed && Number.isFinite(liveTierFloor) ? liveTierFloor : null;
    const statedNow = freshSocket !== null || freshFloor !== null;
    const derivedTier = statedNow ? null : fromWorkLadder;

    let tier = null;
    let tierSource = null;
    for (const [candidate, source] of [
        [fromBadge, 'card'],
        [fromSocket, 'socket'],
        [fromServer, 'server'],
        [derivedTier, 'work-ladder'],
    ]) {
        if (candidate === null || (tier !== null && candidate <= tier)) continue;
        tier = candidate;
        tierSource = source;
    }
    if (tier === null && assumeFirst && !(Number.isFinite(ladderBase) && Number.isFinite(total))) {
        // The first-tier rule stands down when the work ladder has actively
        // contradicted it: a known base and a target that fits no tier is not
        // a trial provably on tier one, whatever the rule would like to assume
        tier = FIRST_TIER;
        tierSource = 'first-tier-rule';
    }

    // The tier the spectator stream is stating *right now*, if the fight view is
    // open on this encounter. Unlike the persisted `liveTier` — which passes
    // through the staleness gate above because it may be hours old — this is
    // this render's own reading of a stream that is currently flowing, so it
    // cannot be stale: the game is saying, this instant, which tier is being
    // fought. It is applied as a floor (tiers only climb, so it can only raise
    // the count), which is what lets the In Progress fight view state the tier
    // after a refresh without waiting for a Trials-tab visit — the badge on that
    // tab is what the analysis otherwise falls back to, and it lags by a scrape.
    if (!completed && Number.isFinite(liveTierFloor) && (tier === null || liveTierFloor > tier)) {
        tier = liveTierFloor;
        tierSource = 'socket';
    }

    // What it has finished, which is what the payout is about. A trial climbs
    // one tier at a time from the first, so a stated or derived tier in
    // progress banks everything below it — that is how "Banked 2 tiers" is
    // known on a mid-trial join whose cards were never on screen.
    let bankedTiers = badge !== null && earned ? badge : 0;
    if ((tierSource === 'socket' || tierSource === 'work-ladder') && Number.isFinite(tier)) {
        bankedTiers = Math.max(bankedTiers, tier - 1);
    }
    // Stated as a count banked, so it is one whichever rung set the tier
    if (serverBanked !== null) bankedTiers = Math.max(bankedTiers, serverBanked);

    // Everything downstream of the tier — what is banked, what the payout is
    // worth, whether a pace can be walked — is unavailable rather than zero when
    // the tier has not been seen. The In Progress card carries no tier at all,
    // so a player who only ever opens that tab is in this state permanently, and
    // reporting it as "0 banked" is what made a live trial's payout read as
    // nothing at all.
    const tierKnown = Number.isFinite(tier);
    const tiersClearedSoFar = bankedTiers;
    // Whether the tier was stated *for the bar in hand*: the socket's own
    // statement with this pool as its target. The stream's floor is fresh but
    // not tied to the bar — at a tier clear it moves on a moment before the DOM
    // bar does — so it does not count.
    const tierMatchesBar = freshSocket !== null && tier === freshSocket;
    const pointsByTier = record?.pointsByTier && typeof record.pointsByTier === 'object' ? record.pointsByTier : {};

    const base = {
        kind,
        tier,
        tierKnown,
        // Where the tier came from, so a caption can say "assumed" or "derived
        // from the tier's work total" rather than implying the panel stated it
        tierSource,
        completed,
        // The card's own "840 pts", where it has been seen. It is Guild Points
        // rather than base points — see `trialBankedBasePoints` — so the Builders
        // Hall bonus is needed to divide it back down for the token arithmetic
        points: trialBankedBasePoints({
            type: kind,
            bankedTiers: tiersClearedSoFar,
            pointsByTier,
            buildersHallBonus,
            // Live rule since the guild patch: a card may state whole tiers plus a
            // partial one, so read the stated points as such rather than a mismatch.
            allowPartialTier: true,
        }),
        pointsByTier,
        // Set below for a combat trial whose readings straddle a tier clear
        rateNote: null,
        level: Number.isFinite(record?.level) ? record.level : null,
        tiersClearedSoFar,
        tierMatchesBar,
        rate: null,
        remaining: null,
        total: null,
        etaMs: null,
        growthPerTier: estimateGrowthPerTier(observations),
        next: null,
        pace: null,
        samples: samples.length,
        // The record's tier observations and per-tier personal stats, carried
        // through because the forecast reads them off the analysis. It always
        // did — `analysis.tiers` and `analysis.personalByTier` — and neither
        // field existed, so the skilling forecast walked with no ladder at
        // all: its first step past the current tier found nothing, broke with
        // 'unknown-next-tier', and "On pace for 13 tiers → T13" was a walk of
        // exactly one tier presented as the hour's verdict — on both tabs,
        // because a live forecast suppresses the exact-ladder pace row. The
        // success-decline model starved the same way, silently.
        tiers: observations,
        // …and the personal half of them read for *this* character only. The
        // record is the guild's and shared between alts; the footer's figures
        // are the reader's own, and a decline fitted across two characters'
        // readings is a curve through two different players
        personalByTier: tilePersonalStats(record, characterId).personalByTier,
        // Carried through so the block can tell "no pace because no clock" from
        // "no pace because no rate yet" — they read identically on screen and
        // only one of them is something the player can do anything about
        timeLeftMs: Number.isFinite(timeLeftMs) ? timeLeftMs : null,
        readingAgeMs: null,
        readingStale: false,
        readingSuperseded: false,
    };

    if (index === null) return base;

    const newestAt = samples[samples.length - 1]?.t;
    const readingAgeMs = Number.isFinite(now) && Number.isFinite(newestAt) ? Math.max(0, now - newestAt) : null;
    const readingStale = readingAgeMs !== null && readingAgeMs > READING_STALE_MS;
    // A stale reading may not even be of the tier in progress: the tier comes
    // from whichever rung is freshest — a badge re-read, the guild payload — and
    // the bar from whenever something last read it. Paired, they price T9's
    // ladder off T3's pool. It is known to be behind when the rungs read off the
    // bar itself place it below the tier, or when a tier has banked since it
    // was taken; a stale reading behind the tier anchors, paces and forecasts
    // nothing, and the tier-clear timing speaks for the trial instead.
    const barTier = derivedTier ?? fromSocket;
    const readingSuperseded =
        readingStale &&
        ((barTier !== null && Number.isFinite(tier) && barTier < tier) ||
            tierClearTimes(record, { now, windowed: isTestServer() }).some((clear) => clear.at > newestAt));

    const growthPerTier = base.growthPerTier;

    // A combat trial is a ladder of bosses, and its rate is damage rather than
    // movement along one bar: the readings straddle tier clears, where the bar
    // *rises* and the run-of-monotonic-samples fit gives up. See
    // `combatDamageRate` — this is the only reason a combat card ever produced a
    // "Party DPS" of nothing while the party was plainly killing things.
    let rate = null;
    let rateNote = null;
    if (kind === 'combat') {
        // One scale only: the newest reading's. One Badger's card and the
        // whole wave's graft land on the same record, and a pace walked from
        // the newest reading's remaining health needs a rate on that scale —
        // paired across the two, every tab switch was a phantom tier clear
        // The wave's size, from whichever reading has said it
        const scaleOf = (reading) => readingScale(reading, knownWave);
        const latestScale = scaleOf(latest);
        const measured = combatDamageRate(
            samples
                .filter((sample) => scaleOf(sample?.readings?.[index]) === latestScale)
                .map((sample) => ({
                    t: sample?.t,
                    current: sample?.readings?.[index]?.current,
                    max: sample?.readings?.[index]?.max,
                    // An untagged reading on a multi-monster wave is on no
                    // stated scale, and keeps the rescale guard
                    scale: latestScale === 'card' ? null : latestScale,
                })),
            { growthPerTier }
        );
        rate = measured.rate;
        if (measured.multiTier) {
            rateNote =
                'A tier cleared between two readings and the gap may have covered more than one, ' +
                'so the damage counted is a lower bound.';
        } else if (measured.boundaries > 0) {
            rateNote = 'Counted across a tier clear: what was left of the last boss plus what is off this one.';
        }
        if (measured.unwatched > 0) {
            rateNote =
                (rateNote ? `${rateNote}\n` : '') +
                'Measured over the stretches that were watched only: tiers cleared while nothing was reading ' +
                'this card are left out rather than counted as a slow fight.';
        }
    } else {
        // The current tier's readings only, by its target: a pool reset is only
        // seen as a fall when something was sampling across it, and a bar read
        // again tiers later can sit above the old tier's last reading
        const series = samples
            .filter((sample) => !Number.isFinite(total) || sample?.readings?.[index]?.max === total)
            .map((sample) => ({ t: sample?.t, value: sample?.readings?.[index]?.current }))
            .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.value));
        rate = ratePerMs(series, direction);
    }

    // The bar in hand is the one anchor whose tier label has been through the
    // full rung ladder above, and one anchor is all the exact ladder needs —
    // so when it exists it anchors *alone*. The stored observations' tier
    // labels are inference-quality: a stale badge files the same total under
    // two or three successive tiers (the recorded week holds exactly that),
    // and a misfiled observation that lands on a projected tier outvotes
    // everything through the nearest-anchor rule. Observed live: "Next tier
    // work (T11) 77.3K" under a bar whose own target read 85,600 — a ladder
    // that only climbs, priced downhill by a T9 target filed at T11. The
    // observations still anchor a record with no live bar, which is the case
    // they exist for.
    //
    // A reading of part of a wave — one Badger card mounted of two — is on no
    // ladder at all: its total is one monster's, and anchoring the wave's tier
    // to it priced the next tier and the pace at half the wave. It still has a
    // rate of its own (paired only with readings of its own scale), but it
    // anchors nothing and walks no pace; the stored observations, filed only
    // from whole readings, stand in.
    const partialReading = kind === 'combat' && latestMonsters === null;
    const liveAnchor =
        !readingSuperseded && !partialReading && Number.isFinite(tier) && Number.isFinite(total) && total > 0
            ? { tier, total }
            : null;
    const anchors = liveAnchor ? [liveAnchor] : observations;

    // The next tier's size, off the exact ladder first — both kinds' curves are
    // known exactly, so a preview no longer waits for a fit — with the fitted
    // growth kept only as the fallback for a trial neither rule covers
    const exactNext =
        Number.isFinite(tier) && tier + 1 <= TRIAL_MAX_TIER ? exactTierTotal({ kind, anchors, tier: tier + 1 }) : null;
    const next = Number.isFinite(exactNext)
        ? {
              tier: tier + 1,
              level: levelFromTier(tier + 1),
              total: exactNext,
              participantPenalty: participantScale(participants) - 1,
              growthPerTier: null,
          }
        : Number.isFinite(tier)
          ? nextTierPreview({ observations, currentTier: tier, participants })
          : null;

    // The pace walks the same ladder the next-tier row states, so the two can
    // never disagree. The fitted-growth walk this replaces starved with fewer
    // than two observed tiers: it stopped after the tier in hand with
    // `limitedBy: 'unknown-next-tier'`, and "2 banked + the tier in hand" was
    // then presented as a time verdict — a live trial that cleared far past T3
    // had been captioned "On pace for 3 tiers → T3".
    // A stale reading is walked from where it stood, with the time that was left
    // when it was taken — the old position priced against the clock now would
    // charge the party for the minutes nobody was reading it
    const paceTimeLeftMs = Number.isFinite(timeLeftMs) && readingStale ? timeLeftMs + readingAgeMs : timeLeftMs;
    const pace =
        !readingSuperseded &&
        !partialReading &&
        Number.isFinite(tier) &&
        Number.isFinite(remaining) &&
        Number.isFinite(paceTimeLeftMs) &&
        // …and not at all from a reading older than the hour it could belong to
        !(readingStale && paceTimeLeftMs > TRIAL_ACTIVE_MS)
            ? projectPace({
                  currentTier: tier,
                  remainingInTier: remaining,
                  rate,
                  timeLeftMs: paceTimeLeftMs,
                  totalForTier: (candidate) =>
                      exactTierTotal({ kind, anchors, tier: candidate }) ??
                      projectTierTotal({ observations, tier: candidate, growthPerTier }),
                  tiersAlreadyCleared: base.tiersClearedSoFar,
              })
            : null;

    // A combat fight walked at its measured damage is a flat rate held for the
    // hour. The bosses grow and the party's damage does not always keep up, so
    // the tier it reaches is stated as the range the shared rule gives, from
    // what the clear stamps show of the rate (a fight with none is one reading).
    // The tiers banked, which are real, are never widened.
    const rangeEvidence =
        kind === 'combat'
            ? rateEvidence(record, { kind, now, windowed: isTestServer() })
            : { intervals: 0, falling: 0 };
    const paceRange =
        kind === 'combat' &&
        pace &&
        pace.limitedBy !== 'unknown-next-tier' &&
        base.tiersClearedSoFar < TRIAL_MAX_TIER &&
        Number.isFinite(pace.tiersCleared)
            ? expectedRange({
                  point: pace.tiersCleared,
                  banked: base.tiersClearedSoFar,
                  intervals: Math.max(1, rangeEvidence.intervals),
                  falling: rangeEvidence.falling,
              })
            : null;

    return {
        ...base,
        rate,
        rateNote,
        remaining,
        total,
        paceRange,
        rangeEvidence,
        // A time-to-clear is only as current as the reading it divides
        etaMs: readingStale ? null : etaMs(remaining, rate),
        next,
        pace,
        readingAgeMs,
        readingStale,
        readingSuperseded,
    };
}

/**
 * Participants per trial, from the sign-ups the socket reports.
 *
 * The panel does not list who is in a trial, but every guild character carries
 * the hrid they signed up for, and the tracker already keeps those. Only members
 * whose sign-up belongs to the current week are counted — a stale hrid from last
 * week would inflate the 1%-per-head penalty.
 *
 * @param {Object} [tracker] - The XP tracker, injectable for tests
 * @returns {Object<string, number>} trial hrid → participant count
 */
export function participantCounts(tracker = guildXPTracker) {
    const currentWeek = tracker?.getCurrentWeekStartAt?.() || null;
    const counts = {};

    for (const member of tracker?.getMemberList?.() || []) {
        const meta = tracker?.getMemberMeta?.(member.characterID) || member;
        if (currentWeek && meta?.signupWeekStartAt !== currentWeek) continue;
        for (const hrid of [meta?.signedUpSkillingTrialHrid, meta?.signedUpCombatTrialHrid]) {
            if (hrid) counts[hrid] = (counts[hrid] || 0) + 1;
        }
    }

    return counts;
}

/**
 * Whether this character is in a given trial, as far as anything can tell.
 *
 * Three answers, and the third is why this exists. A trial's progress can only
 * ever be measured for a trial the player is *in*: the In Progress tab shows
 * their own trials and nothing else, so no reading will ever arrive for the
 * others. A card for somebody else's trial that says "measuring…" is promising
 * a number that cannot come, and it said so for the whole week.
 *
 * `null` means the sign-up sheet has not been seen — the XP tracker is where
 * that comes from and it can be switched off — and a caller must keep the older,
 * vaguer wording rather than accusing the player of not joining.
 *
 * @param {string} trialName - The card's trial name
 * @param {Object} [options] - Injectables, for tests
 * @param {Object} [options.tracker] - The XP tracker
 * @param {string|number|null} [options.characterId] - This character's id
 * @param {Object} [options.skilling] - The socket's own participant list
 * @returns {boolean|null} In it, not in it, or not knowable
 */
export function ownParticipation(
    trialName,
    { tracker = guildXPTracker, characterId, skilling = guildTrialSkilling } = {}
) {
    const id = characterId ?? dataManager.getCurrentCharacterId?.() ?? null;
    if (id === null || id === undefined) return null;

    // The game's own answer, when it has given one. `guild_skilling_updated`
    // carries `participantIds` — character ids of everyone in the trial — which
    // settles this without a sign-up sheet that may never have been on screen
    const stated = skilling?.participating?.(trialName, id);
    if (stated !== null && stated !== undefined) return stated;

    // The map is keyed by whatever the socket used; an id that arrived as a
    // number and is asked for as a string is the same member
    const meta =
        tracker?.getMemberMeta?.(id) || tracker?.getMemberMeta?.(String(id)) || tracker?.getMemberMeta?.(Number(id));
    if (!meta) return null;

    const currentWeek = tracker?.getCurrentWeekStartAt?.() || null;
    if (currentWeek && meta.signupWeekStartAt && meta.signupWeekStartAt !== currentWeek) return false;

    const hrids = [meta.signedUpSkillingTrialHrid, meta.signedUpCombatTrialHrid].filter(Boolean);
    if (!hrids.length) return false;

    return Boolean(matchTrialHrid(trialName, hrids));
}

/**
 * Who signed up for a trial, by name.
 *
 * The estimated per-player split needs a roster to cover, and a member with no
 * captured build must be *named* as unestimated rather than dropped — a
 * leaderboard that silently omits three people reads as three people who did
 * nothing. The count of these is what `participantCounts` already returns; this
 * is the same walk keeping the names.
 *
 * @param {string} trialName - The card's trial name
 * @param {Object} [tracker] - The XP tracker, injectable for tests
 * @returns {string[]} Member names, in roster order
 */
export function signedUpMembers(trialName, tracker = guildXPTracker) {
    const currentWeek = tracker?.getCurrentWeekStartAt?.() || null;
    const names = [];

    for (const member of tracker?.getMemberList?.() || []) {
        const meta = tracker?.getMemberMeta?.(member.characterID) || member;
        if (currentWeek && meta?.signupWeekStartAt !== currentWeek) continue;

        const hrids = [meta?.signedUpSkillingTrialHrid, meta?.signedUpCombatTrialHrid].filter(Boolean);
        if (!hrids.length || !matchTrialHrid(trialName, hrids)) continue;

        const name = meta?.name || member?.name || null;
        if (name && !names.includes(name)) names.push(name);
    }

    return names;
}

/**
 * Who is known to have signed up for a *different* trial of the same kind this week.
 *
 * Membership is only ever excluded on explicit current-week metadata: a member with no sign-up on record
 * (or a stale week) is unknown, not elsewhere, and stays in whatever roster the caller is estimating.
 *
 * @param {string} trialName - The card's trial name
 * @param {string|null} kind - 'combat' or 'skilling'; anything else compares both kinds
 * @param {Object} [tracker] - The XP tracker, injectable for tests
 * @returns {Set<string>} Lowercased names of members signed up for another trial
 */
export function signedUpElsewhere(trialName, kind, tracker = guildXPTracker) {
    const currentWeek = tracker?.getCurrentWeekStartAt?.() || null;
    const names = new Set();

    for (const member of tracker?.getMemberList?.() || []) {
        const meta = tracker?.getMemberMeta?.(member.characterID) || member;
        // No known current week means no way to tell a stale sign-up from a live one: exclude nobody
        if (!currentWeek || meta?.signupWeekStartAt !== currentWeek) continue;

        const hrids =
            kind === 'combat'
                ? [meta?.signedUpCombatTrialHrid]
                : kind === 'skilling'
                  ? [meta?.signedUpSkillingTrialHrid]
                  : [meta?.signedUpSkillingTrialHrid, meta?.signedUpCombatTrialHrid];
        const joined = hrids.filter(Boolean);
        if (!joined.length || matchTrialHrid(trialName, joined)) continue;

        const name = meta?.name || member?.name || null;
        if (name) names.add(String(name).toLowerCase());
    }

    return names;
}

/**
 * A number, or a dash.
 * @param {number|null} value - The number
 * @returns {string} Formatted
 */
function num(value) {
    return Number.isFinite(value) ? formatKMB(Math.round(value)) : '—';
}

/**
 * A rate, kept legible when it is small: whole-guild points tick at fractions
 * of a point per second, and rounding those to an integer printed "~0 pts/s"
 * over an ETA that plainly said otherwise.
 * @param {number|null} value - Units per second
 * @returns {string}
 */
function rateNum(value) {
    if (!Number.isFinite(value)) return '—';
    if (value >= 10) return formatKMB(Math.round(value));
    return String(Number(value.toFixed(value >= 1 ? 1 : 2)));
}

/**
 * A fraction as a percentage, without trailing noise.
 * @param {number|null} value - A fraction, e.g. 0.02
 * @returns {string} e.g. `2%`
 */
function formatPercent(value) {
    if (!Number.isFinite(value)) return '2%';
    const percent = value * 100;
    return `${Number.isInteger(percent) ? percent : Number(percent.toFixed(2))}%`;
}

/**
 * A number in full, with thousands separators, or a dash.
 *
 * The payout block uses this and not {@link num}. Everywhere else an
 * abbreviation is the right call — a rate of 5.0K dmg/s is easier to read than
 * 4,981 — but a payout is a figure the player checks against what the guild
 * announces, and "1.3K" cannot be checked against anything.
 *
 * @param {number|null} value - The number
 * @returns {string} Formatted
 */
function exact(value) {
    return Number.isFinite(value) ? formatWithSeparator(Math.round(value)) : '—';
}

/**
 * Text made safe to place between tags.
 * @param {*} text - Plain text
 * @returns {string} Escaped
 */
function escapeText(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Text made safe for a double-quoted attribute.
 * @param {*} text - Plain text
 * @returns {string} Escaped
 */
function escapeAttr(text) {
    return escapeText(text).replace(/"/g, '&quot;');
}

/**
 * What a card's Banked row adds about the trial's finished cycles: its best tier, and
 * the hover that lists every cycle and the date the best was reached.
 * @param {Object|null} row - The trial's row from `trialResultsHistory`, or null when it has none
 * @returns {{best: string, detail: string}|null} Null when the trial has no finished cycle yet
 */
export function pastTiersSummary(row) {
    if (!row || !row.weeks.some((week) => Number.isFinite(week.tier))) return null;
    return {
        best: `Best ${trialHistoryBest(row)}`,
        detail: `Past tiers: ${trialHistoryTiers(row, 6)}\n${trialHistoryDetail(row)}`,
    };
}

/**
 * A readout row: one label and one value on a two-column grid.
 *
 * Every row is the same shape, whatever its content, so the same row lines up
 * on every card: the label sits left in a fixed share of the row, the value
 * right-aligned in the rest. Either may wrap within its own column (at spaces —
 * a figure's unit is joined to it with a no-break space), so a long caption
 * grows its row downward instead of switching to another layout and shifting
 * its neighbors' alignment.
 *
 * @param {string} label - Left side
 * @param {string} value - Right side
 * @param {string} [color] - Value color
 * @param {string} [title] - Tooltip
 * @returns {string} HTML
 */
function line(label, value, color = GAME_COLORS.text, title = '') {
    const tip = title ? ` title="${title.replace(/"/g, '&quot;')}"` : '';
    const text = String(value ?? '');
    return (
        `<div data-mwi-row="1" style="display:grid; grid-template-columns:minmax(0,45%) minmax(0,1fr); ` +
        `align-items:baseline; column-gap:8px; margin:1px 0;"${tip}>` +
        `<span style="color:${GAME_COLORS.textDim}; overflow-wrap:break-word; hyphens:none;">${label}</span>` +
        `<span data-mwi-value="1" style="color:${color}; font-weight:600; text-align:right; ` +
        `overflow-wrap:break-word; line-height:1.35;">${text}</span></div>`
    );
}

/**
 * A label/value pair that sizes to its content, for a row of figures that wraps as whole pairs.
 *
 * The label never breaks (`white-space:nowrap`) and stays beside its value; a pair too wide for the row
 * moves down whole, and only a value longer than the row itself wraps.
 *
 * @param {string} label - Left side
 * @param {string} value - Right side
 * @param {string} [color] - Value color
 * @param {string} [title] - Tooltip
 * @returns {string} HTML
 */
function pair(label, value, color = GAME_COLORS.text, title = '') {
    const tip = title ? ` title="${title.replace(/"/g, '&quot;')}"` : '';
    return (
        `<div data-payout-pair="1" style="display:flex; align-items:baseline; gap:6px; flex:0 1 auto; ` +
        `max-width:100%;"${tip}>` +
        `<span style="color:${GAME_COLORS.textDim}; white-space:nowrap; flex:none;">${label}</span>` +
        `<span style="color:${color}; font-weight:600; min-width:0; overflow-wrap:anywhere;">` +
        `${String(value ?? '')}</span></div>`
    );
}

/**
 * A token payout, with what those tokens are approximately worth beside it.
 *
 * Tokens are the whole point of a trial week and a payout of forty thousand of
 * them means nothing without a scale. They have no market price, but the guild
 * shop trades them for credits and credits do have a gold value, so a derived
 * figure exists — and is labelled as derived, because it is a chain of two
 * conversions rather than a price. With no exchange rate and no credit price to
 * be had the caption is left exactly as it was: a bare token count.
 *
 * @param {number} tokens - Tokens paid
 * @param {string} baseTitle - The tooltip the row already had
 * @returns {{value: string, title: string}} Row value and tooltip
 */
export function tokenPayoutLine(tokens, baseTitle, { showGold = true } = {}) {
    // Exact, on both halves. This block's arithmetic reproduces the guild's own
    // announcement to the token — "1,320 tokens each" — and printing it as
    // "1.3K" throws away the only thing that makes it worth checking.
    const gold = showGold ? describeGuildTokenGold(tokens, 'ask', { exact: true }) : null;
    const count = exact(tokens);
    return {
        value: gold ? `${count} (${gold.text})` : count,
        title: gold ? `${baseTitle} ${gold.title}` : baseTitle,
    };
}

/**
 * Where the tier figure came from, as a caption sentence.
 *
 * The tier drives everything on the block — the pace, the ladder, the banked
 * count — and three of its four sources are inference rather than something the
 * game wrote on this card. A caption that implies the panel stated it is
 * claiming more than is known, so each rung says what it is.
 *
 * @param {Object} analysis - From {@link analyseTrial}
 * @returns {string} A sentence to append to a tooltip, or an empty string
 */
function tierProvenance(analysis) {
    if (analysis.tierSource === 'work-ladder') {
        if (analysis.kind === 'combat') {
            return (
                ' The tier is derived from the boss’s full health: the health bar’s maximum ' +
                'uniquely identifies the tier once the encounter’s base health is known, and ' +
                'this encounter’s has been learned from an earlier reading.'
            );
        }
        return (
            ' The tier is derived from the tier’s work total: the bar’s target uniquely ' +
            'identifies the tier once the skill’s base work is known, and this skill’s has ' +
            'been learned from an earlier reading.'
        );
    }
    if (analysis.tierSource === 'socket') {
        return ' The tier was stated outright by the game’s own trial update on the socket.';
    }
    if (analysis.tierSource === 'server') {
        return (
            ' The tier was stated by the guild’s own trial status, which the game sends for every ' +
            'party — the ones you did not join included — whichever tab is open.'
        );
    }
    if (analysis.tierSource === 'first-tier-rule') {
        return ' The tier is assumed: every trial starts at tier 1, and nothing has said otherwise.';
    }
    return '';
}

/**
 * What the trial has banked, as one row.
 *
 * Pulled out because all three phases want it and nothing else about them is
 * the same: it is the one figure that means what it says whether the trial has
 * not started, is running, or is over.
 *
 * @param {Object} analysis - From {@link analyseTrial}
 * @returns {string} HTML
 */
function bankedRow(analysis, past = null) {
    // The best tier of the finished cycles rides on the same row; the list of them and the dates are the hover's
    const withBest = (value) => (past ? `${value} · ${past.best}` : value);
    const hover = (text) => (past ? `${text}\n\n${past.detail}` : text);
    // A trial that ended on nothing is an outcome, not a reading that has not
    // arrived — and it is answered before "tier not seen yet", because a card
    // that wiped on tier one carries no badge either. Reported from exactly
    // that: the Hedgehog party fell before clearing the first tier, so its card
    // read Completed with no points and no badge, and this said "nothing yet —
    // tier 1 in progress" underneath it
    if (analysis.completed && !analysis.tiersClearedSoFar) {
        return line(
            'Banked',
            withBest('0 · fell before T1'),
            DIM,
            hover(
                'This trial is over and its card states no points, so nothing was banked: the party did not ' +
                    'finish the first tier. Zero here is a result rather than a figure still to arrive.'
            )
        );
    }

    if (!analysis.tierKnown) {
        return line(
            'Banked',
            withBest('—'),
            DIM,
            hover(
                'Tiers cleared are read off the tier on screen, and the In Progress card carries no tier. ' +
                    'Open the Trials tab beside it once — the tier is on the card there, and everything banked ' +
                    'follows from it. Nothing is lost meanwhile; the “—” is what is not yet known, not zero.'
            )
        );
    }

    if (analysis.tiersClearedSoFar === 0) {
        return line(
            'Banked',
            withBest(`0 · on T${analysis.tier}`),
            DIM,
            hover(
                'A trial starts at tier 1, so nothing is banked until the first tier completes.' +
                    tierProvenance(analysis)
            )
        );
    }

    return line(
        'Banked',
        withBest(`${analysis.tiersClearedSoFar}` + (analysis.completed ? ' · finished' : '')),
        DIM,
        hover(
            analysis.completed
                ? 'This trial is over, so the tier on the card is the tier it reached — and the points it ' +
                      'states are the ladder’s total for exactly that many tiers, which is what makes this ' +
                      'figure exact rather than inferred.'
                : analysis.tierSource === 'card'
                  ? 'The tier on the card counts what this trial has *finished* — it read T1 after the first ' +
                    'tier cleared and T2 after the second, while the pool on screen was the next one along. ' +
                    'So the tier being fought is one past the badge.'
                  : 'A trial climbs one tier at a time from the first, so everything below the tier in ' +
                    'progress is banked.' +
                    tierProvenance(analysis)
        )
    );
}

/**
 * The block drawn under one trial tile.
 * @param {Object} analysis - From {@link analyseTrial}
 * @param {number} participants - Signed-up participants
 * @param {Object} [breakdown] - Per-player damage, from `guildTrialDamage.breakdown()`
 * ## One row set per phase
 *
 * The three states of a trial are not one layout with rows switched off. A card
 * whose trial has not started has one thing to say; a card whose trial is over
 * has results and no process; only a running trial wants the projections. Drawn
 * as a single set with per-row guards, the screen filled with variations of
 * nothing — a scheduled card stacked "scheduled — nothing running yet" over
 * "tier not seen yet" over "no trial fight seen here", and a finished one
 * offered to fit a growth curve for a next tier that will never be fought.
 *
 * So the phase picks the row set, and the participation rule composes with it:
 * a trial this character did not join, once it is over, shows the facts the
 * Trials tab states about it and no rows about data that can no longer arrive.
 *
 * @param {Object} [options] - Context
 * @param {Object|null} [options.pastRow] - The trial's row from `trialResultsHistory`, for the Banked row's best
 * @param {boolean|null} [options.participating] - Whether this character is in this trial
 * @param {string|null} [options.phase] - `scheduled`, `live` or `completed`
 * @param {number|null} [options.startsInMs] - Countdown to the scheduled start
 * @param {Object|null} [options.forecast] - From `guild-trial-forecast.js`
 * @param {number|null} [options.deadlineMs] - Milliseconds of the trial's hour left, from
 *   the guild payload's own countdown rather than from a clock on the page. Judges the clear time; not drawn as a row
 * @returns {string} HTML
 */
export function renderTrialBlock(
    analysis,
    participants,
    breakdown = guildTrialDamage.breakdown(),
    {
        participating = null,
        phase = null,
        startsInMs = null,
        forecast = null,
        looseForecast = null,
        deadlineMs = null,
        pastRow = null,
    } = {}
) {
    const unit = analysis.kind === 'combat' ? 'dmg' : 'work';
    const rows = [];

    // T21 is the last trial tier the game has, so a trial that has banked it can
    // never reach another one and every next-tier estimate under it is about a
    // tier that does not exist. The card in the report read "Next tier in ~a few
    // seconds", "Before it ends ~0 more tiers" and "Expected ~T21" all at once,
    // which is three ways of saying nothing.
    //
    // The banked count is what settles it rather than `analysis.tier`: the tier
    // being *fought* is one past the badge, so a trial finished with the ladder
    // reports tier 22 — a number no rung of the ladder can mean — while "banked
    // 21" is the plain fact. A trial still fighting T21 has banked 20 and keeps
    // every row: reaching the top of the ladder is a real forecast.
    const atFinalTier =
        analysis.tiersClearedSoFar >= TRIAL_MAX_TIER ||
        looseForecast?.atFinalTier === true ||
        forecast?.atFinalTier === true;
    const finalTierRow = () =>
        line(
            'Final tier',
            `T${TRIAL_MAX_TIER} — nothing above it`,
            GOOD,
            `The ladder ends at T${TRIAL_MAX_TIER} (Lv.${TRIAL_MAX_LEVEL}) and this trial has cleared it, so ` +
                'there is no next tier to time, none left to fit in the hour, and nothing further to expect. ' +
                'What it banked stands below.'
        );

    // Nothing has started. One line, the countdown the header already states —
    // and the one number that CAN be said in advance: a combat trial opens on
    // tier 1 with the whole hour ahead, so the captured loadouts price a rough
    // projection before anything is measured.
    if (phase === 'scheduled') {
        const when = Number.isFinite(startsInMs) && startsInMs > 0 ? ` — starts in ${formatEta(startsInMs)}` : '';
        const scheduledRows = [
            line(
                'Trial',
                `scheduled${when}`,
                DIM,
                'The guild panel says this cycle has not started. Nothing is measured until it does, and ' +
                    'anything this script already holds belongs to the previous cycle.'
            ),
        ];
        if (forecast && forecast.tier !== null) {
            // The scoreboard's verdict on this same forecast: nothing is banked on a trial that has not
            // started, so a range that is early says "too early to say" here as there, never a bare tier
            const early = rangedPace(forecast.range);
            scheduledRows.push(
                line(
                    'If it started now',
                    (early ? early.text : `~T${forecast.tiersCleared}`) +
                        (Number.isFinite(forecast.enragedFrom) ? ' · fully enraged' : ''),
                    WARN,
                    'Walked from tier 1 over a full hour, at the party damage estimated from the loadouts ' +
                        'captured so far' +
                        (forecast.coverage ? ` (${forecast.coverage.known} of ${forecast.coverage.of} members)` : '') +
                        ' — a rough shape before anything is measured, priced from the game’s own tier data.' +
                        (early ? early.hover : '')
                )
            );
        }
        return scheduledRows.join('');
    }

    // Over. Results only: what it reached, what that is worth, and the rate it
    // ran at if one was ever measured. No next tier, no pace, no waiting.
    if (phase === 'completed') {
        if (Number.isFinite(analysis.rate)) {
            rows.push(
                line(
                    analysis.kind === 'combat' ? 'Final party DPS' : 'Final fill rate',
                    `${num(analysis.rate * 1000)}\u00a0${unit}/s`,
                    DIM,
                    'The last rate measured while this trial ran. It is not a live figure.'
                )
            );
        }
        rows.push(bankedRow(analysis, pastTiersSummary(pastRow)));
        return rows.join('');
    }

    // A trial this character did not join sends nothing: the In Progress tab
    // carries only their own trials, so no reading for this card will ever
    // arrive. Saying "measuring…" there promises a number that cannot come.
    // A rate on its record is one an alt measured, and once nothing refreshes
    // it that is no better than none. A card of your own is timed the same way
    // once its reading is of a tier since cleared, where there is timing to say
    // something instead.
    const notMine =
        (participating === false && (!Number.isFinite(analysis.rate) || analysis.readingStale)) ||
        (analysis.readingSuperseded === true && Number.isFinite(looseForecast?.sharePerMs));

    if (notMine) {
        // A trial you did not join has exactly one measurable signal: the times
        // its tiers banked, stated by the guild payload or else watched on the
        // badge. The stated points cannot be
        // one — they are a step function, flat between tiers and jumping at
        // each, so the points-per-second this used to print was a regression
        // over a staircase. See `guild-trial-tier-timing.js`.
        const loose = looseForecast;
        if (loose && Number.isFinite(loose.sharePerMs)) {
            // A fraction of the rate lost per tier, 0..50% (`declineFit`); a
            // rate that held or rose is walked flat and says nothing here
            const falling =
                Number.isFinite(loose.declinePerTier) && loose.declinePerTier > 0
                    ? ` (falling ~${(loose.declinePerTier * 100).toFixed(0)}%/tier)`
                    : '';
            const combat = analysis.kind === 'combat';
            // How each tier's total grows, in the words of its own ladder
            const ladderRule = combat
                ? 'each boss wave’s health scales with the tier’s level, as the game’s own monster data states it'
                : 'each pool is a tenth of the first tier’s work larger';
            // The measurement itself, which every figure below is built on and
            // which needs no work base to state
            if (Number.isFinite(loose.lastTierMs) && Number.isFinite(loose.lastTier)) {
                const rateFalling = Number.isFinite(loose.workPerSecond) ? '' : falling.replace('(', '(rate ');
                rows.push(
                    line(
                        'Last tier',
                        `T${loose.lastTier} took ${formatEta(loose.lastTierMs)}${rateFalling}`,
                        Number.isFinite(loose.workPerSecond) ? DIM : ACCENT,
                        `The time between the guild banking T${loose.lastTier - 1} and T${loose.lastTier}, as ` +
                            'the guild’s own trial status states each clear. The tiers ahead are walked from it: ' +
                            `${ladderRule}, and the rate is fitted to fall by a fraction each tier across the ` +
                            'last few timed, never by more than half.' +
                            (combat
                                ? '\nThe walk ends at the hour or the top of the ladder. A wipe or a party ' +
                                  'giving up is not modelled: the game ends a combat trial on its hour, and ' +
                                  'enrage makes a long tier dangerous rather than impossible.'
                                : '')
                    )
                );
            }
            if (Number.isFinite(loose.workPerSecond)) {
                rows.push(
                    line(
                        combat ? 'Est. DPS' : 'Est. fill',
                        `~${rateNum(loose.workPerSecond)}\u00a0${unit}/s${falling}`,
                        ACCENT,
                        (combat
                            ? 'The whole party’s damage per second on this trial, measured from how long it took ' +
                              `to kill the last wave${loose.intervals > 1 ? 's' : ''} — each wave’s health is ` +
                              'derived exactly from the game’s monster data, the tier’s level and the sign-ups, '
                            : 'The whole guild’s work rate on this trial, measured from how long they took to fill ' +
                              `the last tier${loose.intervals > 1 ? 's' : ''} — the pool a tier needs is derived ` +
                              'exactly, ') +
                            'and when each tier banked is stated by the guild’s own trial status. ' +
                            'Not your own ' +
                            'contribution, and not a bar reading: the live per-second bar only ever streams ' +
                            'for the trials you joined.' +
                            (falling
                                ? '\nThe rate falls as the tiers climb because every participant’s success ' +
                                  'rate does, fitted as a fraction lost per tier across the last few timed.'
                                : '')
                    )
                );
            }
            if (!atFinalTier && Number.isFinite(loose.etaMsToNextTier)) {
                rows.push(
                    line(
                        'Next tier in',
                        `~${formatEta(loose.etaMsToNextTier)}`,
                        GOOD,
                        `What is left of T${loose.currentTier}’s ${combat ? 'wave' : 'pool'} at the rate ` +
                            `projected for T${loose.currentTier}. It is derived — ${ladderRule} — and how much ` +
                            'of it is already done is the time since the last tier banked, spent at that rate.'
                    )
                );
            }
            if (!atFinalTier && Number.isFinite(loose.tiersBeforeEnd)) {
                // A wide estimate is a range of tiers, never a count stated as if it were sure
                const spread = loose.tiersBeforeEndRange;
                const ranged = spread && spread.high > spread.low;
                rows.push(
                    line(
                        'Before it ends',
                        ranged
                            ? `~${spread.low}–${spread.high} more tiers`
                            : `~${loose.tiersBeforeEnd} more tier${loose.tiersBeforeEnd === 1 ? '' : 's'}`,
                        DIM,
                        'Walked one tier at a time for the rest of the hour, each priced at its own projected ' +
                            'rate — not a time divided by a flat one. A tier only counts when it fits whole.' +
                            (ranged ? rangeHover(loose.range) : '')
                    )
                );
            }
        } else {
            rows.push(
                line(
                    'Rate',
                    loose?.reason || 'only trials you join',
                    DIM,
                    'The live per-second bar only ever streams for the trials this character joined, so no ' +
                        'measured rate arrives for the others. What can be measured instead is how long the ' +
                        'guild takes to clear a tier — so this waits until two tier clears are known. The ' +
                        'guild’s own trial status states each one as it banks, on any screen, from the moment ' +
                        'this page loaded; before that only a badge watched moving on the Trials tab counts, ' +
                        'because a card’s first sighting says nothing about when that tier actually banked.' +
                        '\nIts tier, points and sign-ups are read and shown below regardless.'
                )
            );
        }
    } else if (!Number.isFinite(analysis.rate)) {
        rows.push(line('Rate', analysis.samples < 2 ? 'measuring…' : 'no movement yet', DIM));
    } else {
        const perSecond = analysis.rate * 1000;
        const measuredFrom =
            analysis.kind === 'combat'
                ? 'Measured from the boss bar on this card — the health one; the second bar is its mana.'
                : 'Measured from the bar on this card, over its current tier only.';
        const staleNote = analysis.readingStale
            ? `Last read ${formatEta(analysis.readingAgeMs)} ago — nothing on screen is reading this trial ` +
              'now. Open the In Progress fight view to measure it again.'
            : null;
        rows.push(
            line(
                analysis.kind === 'combat' ? 'Party DPS' : 'Fill rate',
                `${num(perSecond)}\u00a0${unit}/s`,
                analysis.readingStale ? DIM : ACCENT,
                [measuredFrom, analysis.rateNote, staleNote].filter(Boolean).join('\n')
            )
        );

        // Two independent measurements of the same party: this one off the card's
        // bar, and `guild-trial-damage.js`' off the battle feed. They should
        // agree, and where they do not this says which of them to believe —
        // which used to be left to the reader, over a caption implying the split
        // was the doubtful one. It is not. Replayed against a traced hour of
        // Trial Swarm, the split totalled 0.015% off the game's own end-of-trial
        // figures (0.7% median per player) while the bar reading ran 2.4x over,
        // for the reason in `_readPool`.
        const attributed = breakdown?.measured ? breakdown.partyDps : null;
        if (Number.isFinite(attributed) && attributed > 0 && perSecond > 0) {
            const ratio = perSecond / attributed;
            if (ratio > 1.4 || ratio < 1 / 1.4) {
                rows.push(
                    line(
                        'Split disagrees',
                        `${num(attributed)}\u00a0${unit}/s`,
                        WARN,
                        'The per-player split adds up to a different party DPS than the bar does, and the ' +
                            'split is the one to believe: it is the fight itself, tick by tick, and replayed ' +
                            'against a whole trial it landed within 0.015% of the game’s own end-of-trial ' +
                            'totals.\nThe bar reading is the tier pool sampled every five seconds, and it ' +
                            'counts a boss cleared whenever the pool jumps — so a wave that dies and ' +
                            'respawns between two samples, or a stretch where nothing was sampled at all, ' +
                            'moves it and not the split.\nThe split is also only what this client watched: ' +
                            'it counts nothing from the time the fight view was shut, where the bar spans ' +
                            'that gap regardless.'
                    )
                );
            }
        }
        // The hour's remaining time is no longer a row of its own (the game states it), but it still
        // judges the projection: a clear time past it is the warning
        const pastDeadline = Number.isFinite(deadlineMs) && analysis.etaMs !== null && analysis.etaMs > deadlineMs;
        rows.push(
            line(
                analysis.kind === 'combat' ? 'Kill in' : 'Clears in',
                analysis.etaMs === null ? '—' : formatEta(analysis.etaMs),
                pastDeadline ? WARN : GOOD,
                `${formatWithSeparator(Math.round(analysis.remaining || 0))} of ${formatWithSeparator(
                    Math.round(analysis.total || 0)
                )} left${analysis.readingStale ? ` as of ${formatEta(analysis.readingAgeMs)} ago` : ''}.` +
                    (staleNote ? `\n${staleNote}` : '') +
                    (pastDeadline
                        ? `\nThis runs past the ${formatEta(deadlineMs)} left of the trial’s hour: this tier does ` +
                          'not clear in time.'
                        : '')
            )
        );
    }

    if (!analysis.pace && !notMine) {
        // Silently omitting the row was indistinguishable from the feature not
        // having this idea at all — and the no-clock case was the only one that
        // said so. A pace needs four things and going quiet about the other
        // three read as the same broken row.
        const missing =
            analysis.timeLeftMs === null
                ? {
                      text: 'no clock visible',
                      why:
                          'A pace needs the time left in the trial, and no countdown was found on this tab. ' +
                          'The game draws one while a trial is in progress — open the trial tab while it is running.',
                  }
                : !analysis.tierKnown
                  ? {
                        text: 'tier not known yet',
                        why:
                            'A pace walks up the tier ladder, and the In Progress card does not say which tier ' +
                            'this is. Open the Trials tab beside it once; the tier is on the card there.',
                    }
                  : !Number.isFinite(analysis.rate)
                    ? {
                          text: analysis.samples < 2 ? 'measuring…' : 'no movement yet',
                          why:
                              'A pace needs a measured rate, and a rate needs two readings taken while the tab ' +
                              'is open. Nothing arrives while it is shut.',
                      }
                    : { text: '—', why: 'Not enough of the tier is known to project one.' };

        rows.push(line('On pace for', missing.text, DIM, missing.why));
    }

    // One prediction, unless there are genuinely two things to say.
    //
    // "On pace for 4 tiers → T4" beside "Expected ~T3" is two bare numbers
    // disagreeing, and a reader cannot tell which to believe. They are the same
    // walk up the same derived ladder; the only thing that separates them is
    // whether the player's own success rate falling with each tier has been
    // measured yet. So: no measured slowdown, one row. A measured slowdown, two
    // rows that each say what they assume — and the second being lower is then
    // the point rather than a contradiction.
    const slowdown = Number.isFinite(forecast?.decline?.perTier) ? forecast.decline : null;
    // The count and the target are the same fact stated twice, so they are
    // derived from one number. They used to be computed separately — the count
    // from the tiers banked plus those the walk completed, the target from the
    // walk's last clear *or, when it completed none, the tier being fought* —
    // and at a tier boundary that reads "on pace for 4 tiers → T5", which is
    // two different claims in one sentence. A tier the walk enters and cannot
    // finish is not a tier, and must not move the target.
    const paceCaption = () => {
        const projected = analysis.pace.tiersCleared;
        const level = levelFromTier(projected);
        const tiers = `${projected} tier${projected === 1 ? '' : 's'}`;
        const target = projected ? ` → T${projected}${level ? ` (Lv.${level})` : ''}` : '';

        // A walk cut short by an unknown ladder is a floor, never a verdict: it
        // used to render "3 tiers → T3" for a walk that had merely run out of
        // ladder to climb, and the trial then cleared far past T3
        if (analysis.pace.limitedBy === 'unknown-next-tier') return `at least ${tiers}${target}`;
        // Nothing finished is nothing to point at
        if (!projected) return tiers;
        return `${tiers}${target}`;
    };

    // The flat projection is the current rate held for the whole hour. Once a
    // slowdown has been measured, that flat number is a fiction the panel used to
    // print in green beside the real one — "21 tiers → T21" next to "~T11" — and a
    // reader cannot tell it is the one to ignore. So it is shown only when there is
    // no measured slowdown to replace it; when there is, the Expected row stands
    // alone and the flat walk lives on in its tooltip.
    if (analysis.pace && !slowdown && (!forecast || forecast.tier === null)) {
        // A fight's flat damage rate is a range, or too early to say; see `rangedPace`
        const ranged = rangedPace(analysis.paceRange);
        rows.push(
            line(
                'On pace for',
                ranged ? ranged.text : paceCaption(),
                analysis.pace.limitedBy === 'ladder' && !ranged ? GOOD : WARN,
                'The rate measured now, held flat for the rest of the hour. A tier only counts when it fits ' +
                    'whole.' +
                    (ranged ? ranged.hover : '') +
                    (analysis.pace.limitedBy === 'unknown-next-tier'
                        ? '\nThe ladder past that tier is not known yet, so the walk stopped there — “at ' +
                          'least”, because the real pace may be higher.'
                        : '')
            )
        );
    }

    if (atFinalTier) {
        rows.push(finalTierRow());
    } else if (forecast && forecast.tier !== null) {
        // Enrage is escalation, not an ending: the boss gains a stack a minute
        // to ten, each +10% accuracy and +10% damage, and then stops. A tier
        // that takes that long is dangerous rather than impossible, and what the
        // projection cannot model is the deaths it may cost.
        const margin = Number.isFinite(forecast.enragedFrom) ? ' · fully enraged' : '';
        const cleared = forecast.tiersCleared;
        // A trial you did not join is projected from its tier-clear timings
        // rather than from a bar nobody here can see, and it always states an
        // expected tier: a walk that has measured the guild's own decline is
        // not the flat-rate pace this row otherwise contrasts against.
        const timing = forecast.source === 'tier-timing';
        // The flat comparison only exists where a pace was walked, and a pace
        // needs a live bar. An unjoined card has none, and reaching for it
        // unguarded is what turned a restored Expected row into a thrown render.
        const flat = analysis.pace ? analysis.pace.tiersCleared : null;
        // Until the rate has shown it is falling the end is a range, not a tier
        const range = timing && forecast.range && forecast.range.high > forecast.range.low ? forecast.range : null;
        // A fight's flat damage rate: a range, or too early to say
        const combatRanged = !slowdown && !timing ? rangedPace(forecast.range) : null;
        const combatNote = combatRanged ? combatRanged.hover : '';
        rows.push(
            line(
                slowdown || timing ? 'Expected' : 'On pace for',
                slowdown || timing
                    ? `~T${range ? `${range.low}–${range.high}` : cleared}${margin}`
                    : combatRanged
                      ? `${combatRanged.text}${forecast.range.early ? '' : margin}`
                      : `${cleared} tier${cleared === 1 ? '' : 's'}${cleared ? ` → T${cleared}` : ''}${margin}`,
                forecast.source === 'estimated' || combatRanged ? WARN : GOOD,
                timing
                    ? 'Walked from what each tier actually needs — derived from the game’s own ladder ' +
                          '— at the rate this guild is measured to be clearing them, taken from the ' +
                          `${forecast.measured} tier clears timed on this trial.` +
                          (forecast.decline
                              ? `\nThe rate falls about ${Math.abs(forecast.decline.perTier * 100).toFixed(0)}% ` +
                                'a tier as every participant’s success rate does, fitted across the ' +
                                `${forecast.decline.observations} tiers timed so far. It stops falling at ` +
                                `T${TRIAL_MAX_TIER}, where the trial level caps and nobody’s success rate drops ` +
                                'any further.'
                              : '\nOne tier has been timed, so the rate is held flat — a second timed tier ' +
                                'is what turns a reading into a trend.') +
                          '\nThe whole guild’s pace, not your own contribution.' +
                          rangeHover(range)
                    : forecast.source === 'measured'
                      ? 'Walked from the work or health each tier actually needs — derived from the game’s own ' +
                        'data and rules, not fitted — at the rate this party is measured to be producing.' +
                        (slowdown
                            ? `\nAssumes your success rate keeps falling about ${Math.abs(
                                  slowdown.perTier * 100
                              ).toFixed(1)} points a tier to its 5% floor, as measured across ` +
                              `${slowdown.observations} tiers. Past that point a tier is slow rather than ` +
                              'impossible.' +
                              (Number.isFinite(flat)
                                  ? '\nThe same rate held flat, ignoring the slowdown, would reach ' +
                                    `T${flat} — which is why that flatter number is not shown as the estimate.`
                                  : '')
                            : '') +
                        (Number.isFinite(forecast.enragedFrom)
                            ? `\nA fight this long reaches full enrage from T${forecast.enragedFrom}: the ` +
                              'boss gains a stack a minute to ten, ending at +100% damage and +100% ' +
                              'accuracy. Still killable — but expect deaths to slow this beyond the ' +
                              'projection.'
                            : '') +
                        combatNote
                      : 'Estimated from the loadouts captured so far' +
                        (forecast.coverage ? ` (${forecast.coverage.known} of ${forecast.coverage.of} members)` : '') +
                        ' — a rough shape rather than a measurement, until the party’s own damage has been seen.' +
                        combatNote
            )
        );
    } else if (forecast?.reason) {
        rows.push(line('Expected', 'not projectable', DIM, `${forecast.reason}.`));
    }

    if (atFinalTier) {
        // Nothing: the final-tier line above already said why there is no next
        // tier, and a size for one would be the same claim contradicted
    } else if (analysis.next) {
        const what = analysis.kind === 'combat' ? 'HP' : 'work';
        rows.push(
            line(
                `Next T${analysis.next.tier} ${what}`,
                num(analysis.next.total),
                DIM,
                (analysis.next.growthPerTier
                    ? `Fitted from the tiers seen this week (×${analysis.next.growthPerTier.toFixed(2)} per tier). `
                    : analysis.kind === 'combat'
                      ? 'Derived: boss health scales with the tier’s level, a rule the recorded tiers ' +
                        'reproduce exactly, anchored on the total this trial has actually shown. '
                      : 'Derived: each tier adds a tenth of the first tier’s work, which is what the pools ' +
                        'observed on a live trial do exactly, anchored on the total this trial has shown. ') +
                    `${participants} participant${participants === 1 ? '' : 's'} already add ` +
                    `+${Math.round(analysis.next.participantPenalty * 100)}% to it.`
            )
        );
    } else if (Number.isFinite(analysis.tier) && analysis.tier < TRIAL_MAX_TIER) {
        rows.push(line('Next tier', 'awaits a full tier', DIM));
    }

    rows.push(bankedRow(analysis, pastTiersSummary(pastRow)));

    return rows.join('');
}

/**
 * The damage breakdown as one tile may wear it.
 *
 * There is one measurement and, on a two-combat week, two combat cards — and
 * the whole breakdown used to land on both: Trial Hedgehog's panel showed
 * "Per player · 2 fights · watched" with the Chameleon fight's exact rows,
 * on a card reading "0 pts, not started". The measurement names the encounter
 * it watched, so a tile of any other encounter — or a skilling tile, whose
 * fill rate must never be compared against a fight's DPS — wears a scoped-out
 * copy: the identity facts stay, the measured figures and rows do not, and
 * the empty state says whose fight is actually being watched.
 *
 * A breakdown with no encounter of its own is passed through untouched: it
 * has not been identified yet, and "click the boss to identify" is already the
 * honest caption for that.
 *
 * @param {string} name - The tile's trial name
 * @param {Object} [breakdown] - From `guildTrialDamage.breakdown()`
 * @returns {Object} The breakdown this tile may show
 */
export function breakdownFor(name, breakdown = guildTrialDamage.breakdown()) {
    if (!breakdown || !breakdown.encounter) return breakdown;

    const encounter = encounterOf(name);
    if (encounter === breakdown.encounter) return breakdown;

    return {
        ...breakdown,
        measured: false,
        measuredSupport: false,
        players: [],
        totalDamage: 0,
        partyDps: null,
        pool: null,
        source: null,
        stale: false,
        support: { ...(breakdown.support || {}), players: [] },
        reason:
            `the watched fight is ${breakdown.bossName || breakdown.encounter}’s — ` +
            'no fights watched for this encounter',
    };
}

/**
 * Who in the party is producing the DPS the card is already showing.
 *
 * No longer drawn under the boss card itself — `renderTrialBlock` used to
 * append these rows under Party DPS / Kill in / On pace / Banked, but a
 * forty-eight-player trial turned that column into a scrolling player list
 * where the block was supposed to be a compact summary, and the per-player
 * detail already has a home of its own: the "Per-player" button opens
 * `guild-trial-scoreboard.js`'s dedicated view. Kept here, tested and
 * exported, as the narrow-column row format for wherever this compact form
 * is wanted again.
 *
 * Fed by the spectator stream: opening the In Progress fight view subscribes
 * this client to the trial's own battle ticks (`guild-trial-damage.js`). So
 * the empty state is an instruction rather than an apology — "open the fight
 * view", not "no trial fight seen here", which reads as a fight that could
 * have been seen and was not and was twice reported as a bug.
 *
 * @param {Object} breakdown - From `guildTrialDamage.breakdown()`
 * @returns {string[]} Rows of HTML, empty when there is nothing worth a row
 */
export function renderTrialPlayers(breakdown) {
    if (!breakdown) return [];

    if (!breakdown.measured) {
        // Four different nothings, and a player can act on three of them
        const watched = breakdown.source === 'spectated';
        // A fight is streaming and nothing has said which trial it is, so no
        // card may claim it. One click on the boss settles that
        const unidentified = watched && !breakdown.pool?.encounter;

        let value = 'open the fight view';
        if (breakdown.stale) value = 'last trial, not this one';
        else if (unidentified) value = 'click the boss to identify';
        else if (watched) value = 'watched, nothing attributed yet';

        let why =
            `${breakdown.reason}.\nOpen the In Progress fight view and this fills from the trial's own ` +
            'battle ticks. Until then the scoreboard estimates the split from the members\u2019 captured ' +
            'builds, and says so.';
        if (unidentified) {
            why =
                'A trial fight is being watched, but nothing has said which trial it is — the fight ' +
                'view\u2019s boss tile could not be read. Click the boss once and its figures attach to the ' +
                'right card. Until then they attach to none, rather than to every combat card that has no ' +
                'bar of its own.';
        } else if (watched) {
            why =
                'The fight is streaming but no damage tick has been attributed yet — the per-player split ' +
                'fills in as hits land on the boss. Damage taken, healing and mana come through the same ' +
                'ticks and are on the scoreboard.';
        }

        // A line rather than silence: an empty space under a combat card is
        // indistinguishable from the split having failed
        return [line('Per player', value, DIM, why)];
    }

    // How much of the party these rows actually cover. A spectated split names
    // its attacker by presence, so a member who never had a tick of their own
    // earns no row — three names at 100% under a party of seven is honest but
    // partial, and a header that says "3 of 7" is the difference between that
    // and a claim the party is three people
    const coverage = attributionCoverage(breakdown);
    const rows = [
        `<div style="margin-top:4px; color:${ACCENT}; font-weight:600;">` +
            `Per player · ${breakdown.fights} fight${breakdown.fights === 1 ? '' : 's'}` +
            `${coverage.partial ? ` · ${coverage.attributed} of ${coverage.party}` : ''}` +
            `${breakdown.source === 'spectated' ? ' · watched' : ''}</div>`,
    ];
    if (coverage.partial) {
        rows.push(
            `<div style="color:${DIM}; font-size:9px; line-height:1.4;" title="A spectated split names its ` +
                `attacker by which lone player changed on a tick the boss lost health; the other ` +
                `${coverage.party - coverage.attributed} of ${coverage.party} never had such a tick this window. ` +
                `Shares are of the attributed damage, and the party rate is a lower bound — the rest fill in as ` +
                `their hits land alone on the boss.">shares of the ${coverage.attributed} attributed; ` +
                `${coverage.party - coverage.attributed} not yet split out</div>`
        );
    }

    for (const player of breakdown.players) {
        const share = Number.isFinite(player.share) ? `${player.share.toFixed(0)}%` : '—';
        // No unit on the figure: the header names what this list is, the
        // tooltip has it in full, and in a 108px fight-view cell every saved
        // pixel is name — "B… 1.5K dmg/s · 36%" was the reported result of
        // spending them on a unit
        const dps = player.dps === null ? 'measuring…' : `${num(player.dps)}/s`;
        const deaths = player.deaths > 0 ? ` · ${player.deaths}✝` : '';

        rows.push(
            playerRow(
                player.name,
                `${dps} · ${share}${deaths}`,
                player.deaths > 0 ? WARN : GOOD,
                `${formatWithSeparator(Math.round(player.damage))} damage across ` +
                    `${formatWithSeparator(player.hits)} hits.\n` +
                    `Hit rate ${player.accuracy === null ? '—' : `${(player.accuracy * 100).toFixed(1)}%`}, ` +
                    `crit rate ${player.critRate === null ? '—' : `${(player.critRate * 100).toFixed(1)}%`}, ` +
                    `${player.deaths} death${player.deaths === 1 ? '' : 's'}.`
            )
        );
    }

    return rows;
}

/**
 * One player's row: name left, figures right, always one line.
 *
 * Not {@link line}, on purpose. That helper stacks a long *label* into a
 * full-width caption, which is right for "Next tier work (T3)" and wrong for a
 * roster: "MillenniumTest" is fourteen characters, so its figures dropped onto
 * a second line while "Orven" beside it kept one, and the list read as a
 * ragged mix of one- and two-line entries. And the column can be genuinely
 * tiny — the fight-view injection lands in a 108px grid cell — so the row is a
 * size down from the block and the name ellipsizes as tightly as it must. A
 * cut name is acceptable here and nowhere else: the tooltip opens with the
 * full name, and the figures are what the row is for.
 *
 * @param {string} name - The player
 * @param {string} value - Their figures
 * @param {string} color - Value color
 * @param {string} title - Tooltip; the full name is prepended, for when the row cuts it
 * @returns {string} HTML
 */
function playerRow(name, value, color, title) {
    const full = `${name} — ${title}`;
    return (
        `<div style="display:flex; justify-content:space-between; align-items:baseline; gap:4px; ` +
        `font-size:10px;" title="${full.replace(/"/g, '&quot;')}">` +
        `<span style="color:${DIM}; flex:1 1 auto; min-width:5ch; overflow:hidden; text-overflow:ellipsis; ` +
        `white-space:nowrap;">${name}</span>` +
        `<span style="color:${color}; font-weight:600; text-align:right; white-space:nowrap; ` +
        `flex:0 0 auto;">${value}</span></div>`
    );
}

/**
 * The recorded session's final per-player readings, as rows.
 *
 * The live per-player split dies with the fight view — the game tears the
 * battle down the moment the trial ends — but the recorder keeps thinned
 * snapshots of the same breakdown every fifteen seconds, persisted across
 * reloads, and the last snapshot is the final reading. Shares are recomputed
 * from the snapshot's own damage totals so the rows can never disagree with
 * themselves; a player the snapshot credits with nothing gets no row, because
 * a zero here would be a claim rather than an absence.
 *
 * Pure, and exported for tests: it takes a snapshot and returns markup, and
 * never touches the recorder, the clock or storage.
 *
 * @param {Object|null} snapshot - A `thinBreakdown` snapshot from the recorder
 * @returns {string[]} Rows of HTML; empty when nothing persisted is worth a row
 */
export function lastTrialPlayerRows(snapshot) {
    const players = Array.isArray(snapshot?.players)
        ? snapshot.players.filter((player) => Number(player?.damage) > 0 || Number(player?.deaths) > 0)
        : [];
    if (!players.length) return [];

    const total = players.reduce((sum, player) => sum + (Number(player.damage) || 0), 0);
    // A snapshot patched with the game's whole-trial totals has no matching
    // clock: its `seconds` are the watched stretch only, and dividing a
    // whole-trial total by them overstates every rate. Totals are shown instead.
    const seconds = snapshot.basis === 'game' ? 0 : Number(snapshot.seconds);
    const rows = [
        `<div style="margin-top:4px; color:${ACCENT}; font-weight:600;" title="The recorded session’s final ` +
            `per-player split — the last snapshot the trial recorder kept before the fight was torn down. ` +
            `Shares are of the damage the snapshot itself attributes.">Per player · final</div>`,
    ];

    // A snapshot patched with the game's whole-trial totals is not describing
    // "the recorded session" — the recorder may only have watched a slice of
    // the fight, and the server's own figure covers the whole of it
    const wholeTrial = snapshot.basis === 'game';
    for (const player of [...players].sort((a, b) => (Number(b.damage) || 0) - (Number(a.damage) || 0))) {
        const damage = Number(player.damage) || 0;
        const share = total > 0 ? `${((damage / total) * 100).toFixed(0)}%` : '—';
        const dps = seconds > 0 ? `${num(damage / seconds)}/s` : num(damage);
        const deaths = player.deaths > 0 ? ` · ${player.deaths}✝` : '';
        rows.push(
            playerRow(
                player.name,
                `${dps} · ${share}${deaths}`,
                player.deaths > 0 ? WARN : GOOD,
                `${formatWithSeparator(Math.round(damage))} damage ` +
                    (wholeTrial
                        ? "— the game's own whole-trial total, not just the stretch the recorder watched"
                        : 'across the recorded session') +
                    `, ${player.deaths || 0} death${player.deaths === 1 ? '' : 's'}. A final reading, not a live one.`
            )
        );
    }

    return rows;
}

/**
 * The one card a kind-wide footer can belong to, or nothing.
 *
 * The In Progress tab draws the player's own action stats once, in a footer,
 * with no statement of which card they are about. A bar answers it when there is
 * one; failing that the header's kind narrows it, and only a *single* match may
 * be taken — two skilling cards and a skilling header is an ambiguity, and
 * putting one trial's success rate on another's row is worse than losing it.
 *
 * @param {Array<Object>} tiles - Cards from `readTrialTiles`
 * @param {string|null} kind - From `readTrialStatus`
 * @returns {Object|null} The card, or null when it cannot be said
 */
export function soleTileOfKind(tiles, kind) {
    if (!kind) return tiles?.length === 1 ? tiles[0] : null;

    const matching = (tiles || []).filter((tile) => tile.kind === kind);
    return matching.length === 1 ? matching[0] : null;
}

/**
 * Fold the cards of a multi-enemy wave into a single tile.
 *
 * A guild combat wave can put several enemy cards on screen that share a name —
 * two "Trial Badger"s, each with its own health bar — and they are one encounter
 * with one HP pool to clear. Keyed by name (`tileKey` is kind + name), they
 * otherwise collide: `recordTileSample` drops all but the card sampled last, so
 * the clear is priced off one bar while the forecast's own wave total — summed
 * across the wave's monsters from client data — describes both. The two halves
 * disagree, and the current tier reads at roughly 1/N of its real HP.
 *
 * Summing the bar readings position-wise across same-key cards (index 0 is the
 * health bar the clear is measured from) makes the *measured* remaining and rate
 * describe the whole wave, so they line up with the forecast's summed base HP and
 * every figure downstream — kill time, tier pace, party DPS — is a wave figure.
 *
 * Same-key cards only ever appear together on the live wave; the Trials tab shows
 * one setup card per trial, so this is a no-op there.
 *
 * @param {Array<Object>} tiles - Cards from `readTrialTiles`
 * @returns {Array<Object>} One tile per wave, its readings summed across its cards
 */
export function mergeWaveTiles(tiles) {
    if (!Array.isArray(tiles) || tiles.length < 2) return tiles || [];

    const groups = new Map();
    const order = [];
    for (const tile of tiles) {
        const key = tileKey(tile);
        if (!groups.has(key)) {
            groups.set(key, [tile]);
            order.push(key);
        } else {
            groups.get(key).push(tile);
        }
    }

    return order.map((key) => {
        const group = groups.get(key);
        if (group.length === 1) return group[0];

        // Sum the bar readings position-wise: each card carries a health bar
        // (index 0, what the clear is priced from) and a mana bar, so the wave's
        // health is the sum of its enemies' health.
        const width = Math.max(...group.map((tile) => tile.readings?.length || 0));
        const readings = [];
        for (let index = 0; index < width; index += 1) {
            let current = 0;
            let max = 0;
            let seen = false;
            for (const tile of group) {
                const reading = tile.readings?.[index];
                if (!reading) continue;
                seen = true;
                current += reading.current || 0;
                max += reading.max || 0;
            }
            if (seen) readings.push({ current, max });
        }

        return {
            ...group[0],
            readings,
            // A wave is cleared only when every enemy in it is down
            completed: group.every((tile) => tile.completed),
            // The cards folded in, kept for anything that wants the members rather
            // than the summed pool (the block still anchors to the first)
            waveCards: group.map((tile) => tile.element),
            waveSize: group.length,
        };
    });
}

/**
 * Do something to the page without losing the reader's place.
 *
 * Inserting an element into a scrolling container makes the browser re-lay the
 * content out, and a container whose content changes height while the user is
 * partway down it is routinely scrolled back to the top. The trials panel
 * redraws every five seconds and on every observer burst, so "routinely" here
 * means "every few seconds, forever", which is what was reported.
 *
 * Every scrollable ancestor is recorded rather than only the nearest, because
 * the game nests scrolling boxes and it is not always the same one that moves.
 *
 * @param {Element} node - Where the change is happening
 * @param {Function} change - The mutation
 * @returns {*} Whatever `change` returned
 */
export function withScrollKept(node, change) {
    const kept = [];
    for (let el = node; el; el = el.parentElement) {
        if (typeof el.scrollTop === 'number' && el.scrollTop > 0) kept.push([el, el.scrollTop]);
    }
    const documentTop =
        typeof document !== 'undefined'
            ? document.scrollingElement?.scrollTop || document.documentElement?.scrollTop
            : 0;

    try {
        return change();
    } finally {
        for (const [el, top] of kept) {
            if (el.scrollTop !== top) el.scrollTop = top;
        }
        if (documentTop && document.scrollingElement && document.scrollingElement.scrollTop !== documentTop) {
            document.scrollingElement.scrollTop = documentTop;
        }
    }
}

/**
 * Put a card's block somewhere it takes a row of its own.
 *
 * Third attempt, and the first two are why this is a function rather than a
 * style string. Appended *into* the card, it sat under the card's own footer,
 * because a card places its last rows against its bottom edge rather than after
 * whatever it contains. Inserted after the card with `grid-column: 1 / -1`, it
 * stayed one cell wide — 126px against a 525px section — and pushed into the
 * next section's heading. The devtools screenshots say why: the cards are grid
 * items, the section labels ("Combat Trial") are *flex* items of an outer box,
 * and `-1` resolves against the **explicit** grid, so on a container whose
 * columns are implicit `1 / -1` is a single cell.
 *
 * So the container is measured rather than assumed:
 *
 * - **A grid with a real column template.** Span every track it declares —
 *   `1 / span N` rather than `1 / -1`, because that works on implicit tracks too.
 * - **A grid with no template.** There is no row to span; the block goes after
 *   the whole grid, where it is a sibling of the next section label instead of
 *   a cell squeezed between cards.
 * - **A flex container.** `flex-basis: 100%` on a wrapping row is a line of its
 *   own; on a non-wrapping one it would squash the cards, so that goes after the
 *   container too.
 * - **Anything else** is ordinary flow, where a block-level div is already a row.
 *
 * When the block ends up away from its card it is given the trial's name, since
 * "Banked 3 tiers" under a stack of cards has to say which one.
 *
 * @param {Element} root - The trials root; nothing is placed outside it
 * @param {Element} card - The card being described
 * @param {Element} block - The block to place
 * @param {string} [name] - The trial's name, for when the block lands away from its card
 * @returns {string} How it was placed: `spanned`, `after-card`, `after-container`, or `refused`
 */
/**
 * Whether a container is a non-wrapping flex row — one that squashes a block
 * added to it rather than letting it fall to its own line.
 * @param {Element} el - The container
 * @returns {boolean}
 */
function isSquashingRow(el) {
    // A row Toolasha stacked into a column is still the game's squashing row as far as every other block
    // is concerned: climbing must go on past it, or the payout lands inside the challenge area
    if (el?.dataset?.mwiStacked === '1') return true;
    if (!el || typeof getComputedStyle !== 'function') return false;
    const style = getComputedStyle(el);
    if (!(style?.display || '').includes('flex')) return false;
    // startsWith, not includes: 'nowrap' contains 'wrap', and reading it as a
    // wrapping row is how every squash guard in this file silently stood down
    if ((style?.flexWrap || '').startsWith('wrap')) return false;
    const direction = style?.flexDirection || 'row';
    return direction === 'row' || direction === 'row-reverse';
}

/**
 * Climb out of every nested non-wrapping flex row above an element.
 *
 * A block placed as a sibling of a card inside such a row steals the row's width
 * and squashes the card — the skilling In Progress panel nests two (`battleArea`
 * holds the roster and a `challengeArea`, both non-wrapping rows), so escaping one
 * level still lands the block in a row. This returns the highest element whose
 * parent is still a squashing row, so a block placed against it sits on its own
 * line in the first column, grid, or block ancestor. The element itself when it is
 * already in ordinary flow.
 * @param {Element} root - Nothing is escaped past this
 * @param {Element} start - Where to climb from
 * @returns {Element} The element to place a block against
 */
function escapeSquashingRows(root, start) {
    let anchor = start;
    while (anchor?.parentElement && anchor.parentElement !== root && isSquashingRow(anchor.parentElement)) {
        anchor = anchor.parentElement;
    }
    return anchor;
}

/** The shared full-width row that carries a section's forecast boxes beneath its tiles */
const BOX_ROW_CLASS = 'mwi-trial-box-row';

/**
 * The grid geometry of a multi-column grid, or null when the element is not one.
 * @param {Element} el - The candidate grid
 * @returns {{columns: number, template: string, columnGap: string}|null}
 */
function gridGeometry(el) {
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (!(style?.display || '').includes('grid')) return null;
    const template = style?.gridTemplateColumns || '';
    const tracks = template && template !== 'none' ? template.trim().split(/\s+/) : [];
    if (tracks.length <= 1) return null;
    const gap = style?.columnGap && style.columnGap !== 'normal' ? style.columnGap : '8px';
    return { columns: tracks.length, template, columnGap: gap };
}

/**
 * Drop a forecast box into its section's shared row beneath the tiles.
 *
 * One box per tile as a grid item does not give a row underneath: a section
 * whose tiles do not fill the last grid row (combat has two trials in a
 * four-column grid) would see the boxes flow into the empty cells *beside* the
 * tiles. So every box in a grid goes into a single Toolasha-owned row instead —
 * a full-width cell (`1 / span N`) deferred past the tiles (`order: 1`).
 *
 * The row mirrors the tile grid's own column template and gap, so each box sits
 * in its own column directly under the matching tile (four across for skilling,
 * two for combat) rather than wrapping to some width of its own. The boxes cap
 * their width at the column (`min(260px, 100%)`), so a narrower column just
 * shrinks the box to fit rather than overflowing.
 *
 * The layout that matters lives on this container, which the panel owns and the
 * per-block style reset never touches — so it holds where a grid property set on
 * the box itself was wiped on the next pass, dropping the box back beside its tile.
 *
 * @param {Element} grid - The multi-column grid the tiles live in
 * @param {{columns: number, template: string, columnGap: string}} geometry - Its geometry
 * @param {Element} block - The forecast box
 */
function placeInBoxRow(grid, geometry, block) {
    let row = null;
    for (const child of grid.children) {
        if (child.classList?.contains(BOX_ROW_CLASS)) {
            row = child;
            break;
        }
    }
    if (!row) {
        row = grid.ownerDocument.createElement('div');
        row.className = BOX_ROW_CLASS;
        row.style.cssText =
            `grid-column:1 / span ${geometry.columns}; order:1; width:100%;` +
            `display:grid; grid-template-columns:${geometry.template};` +
            `column-gap:${geometry.columnGap}; row-gap:8px; align-items:start; margin-top:8px;`;
        grid.appendChild(row);
    }
    row.appendChild(block);
}

/**
 * The live fight's boss grid, when a card belongs to one.
 *
 * Scoped by the monsters area rather than by "is a grid": the Trials setup tab
 * is grids all the way down, and a block landing in one of those belongs in the
 * shared box row beneath the tiles, not beside a tile. Only the In Progress
 * combat view puts its unit grid inside a `BattlePanel_monstersArea`, so that
 * ancestor is what separates the two.
 *
 * The card is not always inside the grid: a composite encounter (Trial Swarm)
 * has no card of its own and stands a synthetic tile on the monsters area
 * itself, so the grid is looked up beneath it as a last resort.
 *
 * @param {Element} card - The card, or synthetic tile element, a block belongs to
 * @returns {Element|null} The combat unit grid, or null outside a live fight
 */
function fightMonsterGrid(card) {
    const monstersArea = card?.closest?.('[class*="BattlePanel_monstersArea"]');
    if (!monstersArea) return null;
    const GRID = '[class*="BattlePanel_combatUnitGrid"]';
    if (card.matches?.(GRID)) return card;
    return card.closest?.(GRID) || monstersArea.querySelector?.(GRID) || null;
}

/**
 * Whether the trials content on screen is the In Progress view — the live
 * combat fight (`BattlePanel_monstersArea`) or the live skilling row
 * (`SkillingInstancePanel_challengeArea`) — rather than the Trials tab's
 * sign-up cards. Neither container exists on the Trials tab.
 * @param {Element} root - The trials content element
 * @returns {boolean}
 */
export function isInProgressView(root) {
    return Boolean(
        root?.querySelector?.('[class*="BattlePanel_monstersArea"], [class*="SkillingInstancePanel_challengeArea"]')
    );
}

/**
 * Take down what a readout changed on the game's layout: every stacked skilling row that no longer holds one,
 * and the phone-sized combat panel once no phone readout is left. (The fight grid itself is not changed: the
 * wide readout is a full-width item in it.) Called after any path that takes blocks down.
 * @param {ParentNode} [scope] - Where to look (the document by default)
 */
export function restoreFightGrids(scope = typeof document === 'undefined' ? null : document) {
    restoreStackedRows(scope);
    restorePhoneFight(scope);
}

/** Three columns of about this width, and the gap between them, are what the wide readout needs */
const WIDE_READOUT_COLUMN_PX = 170;
const WIDE_READOUT_GAP_PX = 24;

/**
 * Whether the combat fight's monsters area is too narrow for the three-column readout under the bosses.
 * An area that cannot be measured reads as wide.
 * @param {Element} grid - The fight's unit grid
 * @returns {boolean}
 */
function fightAreaNarrow(grid) {
    const area = grid?.closest?.('[class*="BattlePanel_monstersArea"]');
    const width = grid?.clientWidth || area?.clientWidth || 0;
    if (!(width > 0)) return false;
    return width < 3 * WIDE_READOUT_COLUMN_PX + 2 * WIDE_READOUT_GAP_PX;
}

/** The game's fight panel pieces a phone-sized trial fight reshapes, with the styles each one gets */
const PHONE_FIGHT_PARTS = [
    ['[class*="BattlePanel_combatConsumables"]', () => ({ display: 'none' })],
    [
        '[class*="BattlePanel_combatAbilityGrid"]',
        (el) => ({
            gridTemplateColumns: `repeat(${Math.max(1, el.children.length)}, 31.5px)`,
            gridAutoFlow: 'column',
        }),
    ],
    ['[class*="BattlePanel_combatAbilities"]', () => ({ width: 'auto', flex: '1 1 auto' })],
];

/**
 * The fight's battle area, which holds the monsters area, when the grid belongs to one.
 * @param {Element} grid - The fight's unit grid
 * @returns {Element|null}
 */
function fightBattleArea(grid) {
    return grid?.closest?.('[class*="BattlePanel_battleArea"]') || null;
}

/**
 * The game elements this file has marked (`data-mwi-phone`, `data-mwi-stacked`) and not yet put back.
 *
 * Kept here rather than found by an attribute search: the restores run on every render pass over the whole
 * document, and a search for a bare attribute is a walk of every node on the page that no index answers. Only
 * this file writes the marks, and each is added here as it is written and dropped as it is removed.
 */
const phoneMarked = new Set();
const stackedRows = new Set();

/**
 * The marked elements inside a scope, in document order — what `scope.querySelectorAll` of the mark answered.
 * An element the game has since torn down is dropped: it is nobody's to restore.
 * @param {Set<Element>} marked - One of the sets above
 * @param {ParentNode|null} scope - Where to look
 * @returns {Element[]}
 */
function markedIn(marked, scope) {
    if (!scope?.contains) return [];
    const found = [];
    for (const el of marked) {
        if (!el.isConnected) marked.delete(el);
        else if (scope !== el && scope.contains(el)) found.push(el);
    }
    return found.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
}

/**
 * Whether the fight is a guild trial on a phone-sized area, where the readout leaves the boss grid.
 * @param {Element} grid - The fight's unit grid
 * @returns {boolean}
 */
function phoneFightLayout(grid) {
    return !!grid && fightAreaNarrow(grid) && !!fightBattleArea(grid);
}

/**
 * Reshape the game's fight panel for a phone: consumables hidden, the ability row on one line. Idempotent, and
 * it records the inline values it replaces the first time so teardown can put them back.
 * @param {Element} grid - The fight's unit grid
 */
function applyPhoneFight(grid) {
    const panel = grid.closest?.('[class*="BattlePanel_battlePanel"]') || fightBattleArea(grid)?.parentElement;
    if (!panel) return;
    for (const [selector, styles] of PHONE_FIGHT_PARTS) {
        for (const el of panel.querySelectorAll(selector)) {
            const wanted = styles(el);
            if (el.dataset.mwiPhone === undefined) {
                phoneMarked.add(el);
                el.dataset.mwiPhone = JSON.stringify(
                    Object.fromEntries(Object.keys(wanted).map((k) => [k, el.style[k] || '']))
                );
            }
            for (const [key, value] of Object.entries(wanted)) {
                if (el.style[key] !== value) el.style[key] = value;
            }
        }
    }
}

/**
 * Put every phone-reshaped piece of the fight panel back, unless a phone readout is still on screen.
 * @param {ParentNode} scope - Where to look
 */
function restorePhoneFight(scope) {
    const marked = markedIn(phoneMarked, scope);
    if (!marked.length) return;
    if (scope.querySelector(`.${CSS_CLASS}[data-mwi-placement="fight-phone"]`)) return;
    for (const el of marked) {
        try {
            for (const [key, value] of Object.entries(JSON.parse(el.dataset.mwiPhone))) el.style[key] = value;
        } catch {
            /* a mark that cannot be read leaves the styles as the game has them */
        }
        delete el.dataset.mwiPhone;
        phoneMarked.delete(el);
    }
}

/** Padding around the stacked readout inside its row */
const SKILLING_ROW_SLACK = 16;

/**
 * Whether a skilling challenge row is too narrow for the wide, three-column readout.
 *
 * Every row is stacked (card above readout), so the readout has the row's full width to itself and the card's
 * width does not matter: the row needs the three columns, their gaps and a little padding, the same measure
 * `fightAreaNarrow` uses. Measured from the row, which the readout does not widen, so the answer does not
 * depend on the readout. A row that cannot be measured (hidden, not laid out) reads as wide.
 *
 * @param {Element} card - The game's card
 * @returns {boolean}
 */
export function skillingRowNarrow(card) {
    const row = card?.closest?.('[class*="SkillingInstancePanel_challengeArea"]');
    if (!row) return false;
    const rowWidth = row.clientWidth;
    if (!(rowWidth > 0)) return false;
    return rowWidth < 3 * WIDE_READOUT_COLUMN_PX + 2 * WIDE_READOUT_GAP_PX + SKILLING_ROW_SLACK;
}

/**
 * Put a stacked challenge row back to the direction the game gave it.
 * @param {Element} row - The challenge row
 */
function unstackRow(row) {
    if (row?.dataset?.mwiStacked !== '1') return;
    row.style.flexDirection = row.dataset.mwiStackedDirection || '';
    row.style.justifyContent = row.dataset.mwiStackedJustify || '';
    row.style.paddingTop = row.dataset.mwiStackedPadTop || '';
    row.style.paddingBottom = row.dataset.mwiStackedPadBottom || '';
    // The card may sit deeper than a direct child, so it is found by its mark
    for (const child of row.querySelectorAll('[data-mwi-stacked-margin]')) {
        const [top, bottom] = child.dataset.mwiStackedMargin.split('|');
        child.style.marginTop = top;
        child.style.marginBottom = bottom;
        delete child.dataset.mwiStackedMargin;
        if (child.dataset.mwiStackedSize !== undefined) {
            const [width, minWidth] = child.dataset.mwiStackedSize.split('|');
            child.style.width = width;
            child.style.minWidth = minWidth;
            delete child.dataset.mwiStackedSize;
        }
    }
    for (const text of row.querySelectorAll('[data-mwi-stacked-ws]')) {
        text.style.whiteSpace = text.dataset.mwiStackedWs;
        delete text.dataset.mwiStackedWs;
    }
    delete row.dataset.mwiStacked;
    stackedRows.delete(row);
    delete row.dataset.mwiStackedDirection;
    delete row.dataset.mwiStackedJustify;
    delete row.dataset.mwiStackedPadTop;
    delete row.dataset.mwiStackedPadBottom;
    if (!row.getAttribute('style')) row.removeAttribute('style');
}

/**
 * Restore every stacked challenge row that no longer holds a readout.
 * @param {ParentNode} scope - Where to look
 */
function restoreStackedRows(scope) {
    for (const row of markedIn(stackedRows, scope)) {
        if (!row.querySelector(`.${CSS_CLASS}[data-mwi-block^="tile:"]`)) unstackRow(row);
    }
}

/**
 * Markup for the stacked readout: every value stays on one line, and anything that is not a label/value row
 * spans the whole width of the wide grid.
 * @param {string} html - From {@link renderTrialBlock}
 * @param {boolean} wide - The three-column layout, where a value that still cannot fit is cut with an ellipsis
 * @returns {string}
 */
export function compactTrialHtml(html, wide) {
    const clip = wide ? ' overflow:hidden; text-overflow:ellipsis; min-width:0;' : '';
    const marked = html
        .split('data-mwi-value="1" style="')
        .join(`data-mwi-value="1" style="white-space:nowrap;${clip} `);
    if (typeof document === 'undefined') return marked;
    const template = document.createElement('template');
    template.innerHTML = marked;
    for (const child of template.content.children) {
        if (!child.hasAttribute('data-mwi-row')) child.style.gridColumn = '1 / -1';
    }
    return template.innerHTML;
}

export function placeTrialBlock(root, card, block, name = '') {
    // Belt and braces over the anchor filter in `readTrialTiles`. The reported
    // failure drew this whole block inside the boss's stat popup, which is
    // headed with a trial name over a level and so reads as a card to every
    // filter that looks at the card. Placement is the last point at which "this
    // is not the guild panel" can still be said
    if (inFloatingDialog(card)) return 'refused';
    delete block.dataset.mwiPlacement;

    // The live fight: the block is the last item in the boss grid, spanning every column, so it sits on
    // a row of its own under the bosses. Appended, never inserted after the anchor card — a wave of
    // several bosses folds into one tile anchored on the *first* of them, and the block belongs after the
    // last.
    const fightGrid = fightMonsterGrid(card);
    if (fightGrid && root?.contains?.(fightGrid)) {
        // A phone-sized fight has no room under the bosses (the monsters area scrolls): the readout is a
        // full-width sibling right after the battle area instead
        if (phoneFightLayout(fightGrid)) {
            block.dataset.mwiPlacement = 'fight-phone';
            fightBattleArea(fightGrid).insertAdjacentElement('afterend', block);
            applyPhoneFight(fightGrid);
            return 'fight-phone';
        }
        restorePhoneFight(root);
        // Last in the grid and spanning every column (`grid-column: 1 / -1` rides the style, which _placeBlock
        // reapplies): auto-placement starts a fresh row for it below the bosses, whatever their count
        fightGrid.appendChild(block);
        return 'fight-below';
    }

    // The skilling In Progress challenge row: always a column, the card centered above the readout. The
    // row is marked so every other block still climbs out of it (a column is not a "squashing" row). Only
    // the readout's own layout follows the row's width, and that rides its style, which _placeBlock reapplies.
    const challengeRow = card?.closest?.('[class*="SkillingInstancePanel_challengeArea"]');
    if (challengeRow && root?.contains?.(challengeRow)) {
        card.style.flexShrink = '0';
        if (challengeRow.dataset.mwiStacked !== '1') {
            stackedRows.add(challengeRow);
            challengeRow.dataset.mwiStacked = '1';
            challengeRow.dataset.mwiStackedDirection = challengeRow.style.flexDirection || '';
            challengeRow.dataset.mwiStackedJustify = challengeRow.style.justifyContent || '';
            challengeRow.dataset.mwiStackedPadTop = challengeRow.style.paddingTop || '';
            challengeRow.dataset.mwiStackedPadBottom = challengeRow.style.paddingBottom || '';
        }
        // The card centered in the space above the readout, the readout at the bottom
        if (card.dataset.mwiStackedMargin === undefined) {
            card.dataset.mwiStackedMargin = `${card.style.marginTop}|${card.style.marginBottom}`;
        }
        card.style.marginTop = 'auto';
        card.style.marginBottom = 'auto';
        // The game's card is a fixed width with its overflow hidden, and the progress text ("145,408 / 154,560")
        // needs more than that: let the card grow to fit its text, and never below the width it came with
        if (card.dataset.mwiStackedSize === undefined && card.offsetWidth > 0) {
            card.dataset.mwiStackedSize = `${card.style.width}|${card.style.minWidth}`;
            card.style.minWidth = `${card.offsetWidth}px`;
            card.style.width = 'max-content';
        }
        for (const text of card.querySelectorAll('[class*="ProgressBar_text"]')) {
            if (text.dataset.mwiStackedWs === undefined) text.dataset.mwiStackedWs = text.style.whiteSpace || '';
            text.style.whiteSpace = 'nowrap';
        }
        challengeRow.style.flexDirection = 'column';
        challengeRow.style.justifyContent = 'flex-start';
        challengeRow.style.paddingTop = '6px';
        challengeRow.style.paddingBottom = '4px';
        block.dataset.mwiPlacement = 'row-stacked';
        card.insertAdjacentElement('afterend', block);
        return 'row-stacked';
    }

    const container = card?.parentElement;
    if (!container || !root?.contains?.(container)) {
        card?.appendChild?.(block);
        return 'after-card';
    }

    const style = typeof getComputedStyle === 'function' ? getComputedStyle(container) : null;
    const display = style?.display || '';

    const afterContainer = () => {
        // Escape every nested non-wrapping row, not just this one: the skilling
        // panel puts the card two rows deep, so landing after the immediate
        // container still leaves the block in a row squashing the roster and card.
        const anchor = escapeSquashingRows(root, container);
        const outer = anchor.parentElement;
        if (!outer || !root.contains(outer)) {
            card.insertAdjacentElement('afterend', block);
            return 'after-card';
        }
        // The container we escaped to can itself be the tab's multi-column tile
        // grid — each trial tile is a single-column grid nested inside it — so a
        // box landing here belongs in the shared row beneath the tiles, not the
        // next cell beside one.
        const outerGrid = gridGeometry(outer);
        if (outerGrid) {
            placeInBoxRow(outer, outerGrid, block);
            return 'row';
        }
        block.style.width = '100%';
        block.style.flexBasis = '100%';
        // Placement can run again on the same block when a remount strands it,
        // and a heading per placement is a stutter of headings
        if (name && !block.querySelector('.mwi-trial-block-heading')) {
            block.insertAdjacentHTML('afterbegin', trialBlockHeading(name));
        }
        anchor.insertAdjacentElement('afterend', block);
        return 'after-container';
    };

    if (display.includes('grid')) {
        // A fight whose unit grid could not be named (the sidecar above takes
        // every grid that could). Its enemy grid is still not a tile grid:
        // gathering the box into a mirrored row would drop it in a narrow
        // unit-card column, so it falls through to full-width below the grid.
        const inFight = !!card?.closest?.('[class*="BattlePanel_monstersArea"]');
        const geometry = inFight ? null : gridGeometry(container);
        if (geometry) {
            placeInBoxRow(container, geometry, block);
            return 'row';
        }
        return afterContainer();
    }

    if (display.includes('flex')) {
        // startsWith: 'nowrap' contains 'wrap', which sent every non-wrapping
        // row down the wrapping path — a block dropped beside the card with
        // flex-basis 100% in a row that cannot wrap just squashes the card
        const wraps = (style?.flexWrap || '').startsWith('wrap');
        if (!wraps) return afterContainer();
        block.style.flexBasis = '100%';
        block.style.width = '100%';
        card.insertAdjacentElement('afterend', block);
        return 'after-card';
    }

    block.style.width = '100%';
    card.insertAdjacentElement('afterend', block);
    return 'after-card';
}

/**
 * A heading naming the trial a detached block belongs to.
 * @param {string} name - Trial name
 * @returns {string} HTML
 */
function trialBlockHeading(name) {
    return (
        `<div class="mwi-trial-block-heading" style="color:${ACCENT}; font-weight:600; ` +
        `margin-bottom:2px;">${name}</div>`
    );
}

/**
 * Whether a block still sits where its card's placement put it.
 *
 * Every placement {@link placeTrialBlock} makes leaves the block adjacent to
 * the card or to the card's container — so "still anchored" is a cheap
 * adjacency test, and failing it means the game has moved on underneath: React
 * re-parents cards as a fresh panel settles, and tears the boss card down and
 * remounts it at every wave boundary. Both were reported as the same symptom —
 * the readout drifting to the bottom of the view on first render, and the
 * panel order flipping to [payout][DPS][boss card] after a tier cleared,
 * because the remounted card arrived *after* the block that was placed beside
 * its predecessor.
 *
 * When the card is nested in a non-wrapping flex row, the placement escapes that
 * row (see {@link escapeSquashingRows}), so the only correct position is right
 * after the outermost such row — not beside the card, which would squash it. A
 * block that lands beside the card on first paint, before the game's flex styles
 * have computed, must therefore read as displaced so it is re-placed once they
 * have; treating "beside the card" as anchored is what left the skilling card
 * squashed to 44px even after the layout settled.
 *
 * @param {Element} block - The injected block
 * @param {Element} anchor - The card it belongs beside
 * @param {Element} [root] - The trials root, for the escape test; omitted keeps the plain adjacency check
 * @returns {boolean} True while the placement still holds
 */
export function blockNearAnchor(block, anchor, root = null) {
    // A box gathered into its section's shared row is placed — its home is that
    // row, not a spot beside the tile, so adjacency to the tile is the wrong test
    // and would re-place (and re-append) it on every pass.
    if (block?.parentElement?.classList?.contains(BOX_ROW_CLASS)) {
        return !root || root.contains(block);
    }
    // A stacked readout lives right after its card in the challenge column — adjacency IS its home, and the
    // escape rule below would evict it from the very row it belongs in
    if (block?.dataset?.mwiPlacement === 'row-stacked') {
        return !anchor?.isConnected || anchor.nextElementSibling === block;
    }
    // The live fight's sidecar is anchored on the first boss of the wave but
    // lives after the last, so adjacency to the anchor is the wrong test — it
    // reads a correctly placed sidecar as displaced and yanks it out on every
    // pass. Last child of the grid is the placement, and a boss that mounts
    // after it fails this and re-triggers placement, putting it back at the end.
    const fightGrid = fightMonsterGrid(anchor);
    // On a phone the readout follows the battle area, and reads as displaced the moment the area is wide again
    if (block?.dataset?.mwiPlacement === 'fight-phone') {
        if (!fightGrid) return true;
        return fightBattleArea(fightGrid)?.nextElementSibling === block && phoneFightLayout(fightGrid);
    }
    if (fightGrid && block?.parentElement === fightGrid) {
        return fightGrid.lastElementChild === block && !phoneFightLayout(fightGrid);
    }
    if (!anchor?.isConnected) return true; // nothing to re-anchor against
    if (root) {
        const escaped = escapeSquashingRows(root, anchor);
        // Nested in a squashing row: the block belongs after that row, full width
        if (escaped !== anchor) return escaped.nextElementSibling === block;
    }
    return (
        anchor.nextElementSibling === block ||
        anchor.parentElement?.nextElementSibling === block ||
        anchor.contains(block)
    );
}

/**
 * Where the trial the damage board was last auto-opened for is kept, per character.
 *
 * Device-local (`toolasha_local_`, kept out of sync, exports and backups): a
 * board closed by hand on this machine is this machine's panel state, as panel
 * positions are, and another device's choice is not one to pull over it.
 *
 * @param {string|number|null} characterId - The character in the tab
 * @returns {string} Storage key, in the `settings` store
 */
export function autoOpenedBoardStorageKey(characterId) {
    return `toolasha_local_guildTrialBoardAutoOpened_${characterId ?? 'none'}`;
}

/**
 * The trial a damage board auto-open is "once per".
 *
 * The encounter plus the trial week it runs in: one combat trial of an
 * encounter per week on live. Not the fight identity — the guild battle id is
 * always 1, and `fightSeenAt` is restamped whenever the damage module decides a
 * new fight began inside one trial, which reopened a board closed by hand. The
 * test server runs several cycles a week, so there the cycle's start is added
 * when one is known, to ten minutes (the start is derived through a clock
 * offset that tightens by a trip or so, and cycles are hours apart).
 *
 * @param {Object} options - What is known
 * @param {string|null} options.encounter - e.g. `chameleon`
 * @param {number|null} options.weekStart - The trial week, ms
 * @param {number|null} [options.cycleStart] - The cycle's start, client ms (test server only)
 * @returns {string|null} The key, or null when the encounter is not known yet
 */
export function autoOpenTrialKey({ encounter, weekStart, cycleStart = null }) {
    if (typeof encounter !== 'string' || !encounter || !Number.isFinite(weekStart)) return null;
    const cycle = Number.isFinite(cycleStart) ? `|${Math.round(cycleStart / 600_000) * 600_000}` : '';
    return `${encounter}|${weekStart}${cycle}`;
}

/**
 * The guild a trial snapshot was sent for, off the message that carried it.
 * @param {Object} [data] - A `guild_updated` or `init_character_data` payload
 * @returns {{guildId: string|null, guildName: string|null}} Spread onto the held snapshot
 */
function snapshotGuildOf(data) {
    const guild = data?.guild;
    const name = typeof guild?.name === 'string' && guild.name.trim() ? guild.name.trim() : null;
    return { guildId: guild?.id ?? null, guildName: name };
}

/**
 * Whether a held snapshot and a guild disagree on nothing both state.
 * @param {Object|null} held - `currentTrials`
 * @param {{guildId: *, guildName: *}} guild - The guild to compare with
 * @returns {boolean} False only when an id or a name is stated on both sides and differs
 */
function snapshotMatchesGuild(held, guild) {
    const heldId = held?.guildId ?? null;
    const id = guild?.guildId ?? null;
    if (heldId !== null && id !== null && String(heldId) !== String(id)) return false;
    const heldName = held?.guildName ?? null;
    const name = guild?.guildName ?? null;
    if (heldName && name && String(heldName).toLowerCase() !== String(name).toLowerCase()) return false;
    return true;
}

/**
 * Whether a held snapshot positively names a guild: it states an id or a name, and none of it disagrees.
 * @param {Object|null} held - `currentTrials`
 * @param {{guildId: *, guildName: *}} guild - The guild
 * @returns {boolean}
 */
function snapshotNamesGuild(held, guild) {
    const states = (held?.guildId ?? null) !== null || Boolean(held?.guildName);
    return states && snapshotMatchesGuild(held, guild);
}

class GuildTrials {
    constructor() {
        this.initialized = false;
        this._lifetime = 0;
        /** Whether this feature holds one of `guildLoadoutCapture`'s owner counts, to hand back exactly once */
        this._holdsCapture = false;
        /** The last switch-off's stand-down, which a switch-on waits for — see _watchInfoSetting() */
        this._standingDown = null;
        /** Unregisters the `guildTrialsInfo` listener that outlives cleanup — see _watchInfoSetting() */
        this.unwatchInfoSetting = null;
        this.unregister = [];
        this.timers = createTimerRegistry();
        this.record = null;
        /** The name the record is currently keyed by; null means the `default` key */
        this.guildName = null;
        /** Whether the record and work bases were re-checked once the game's data was there; see _rescrubOnGameData */
        this.gameDataScrubbed = false;
        /** Guards the one-shot adoption below against a second render starting it again */
        this.adopting = false;
        /** When the sampler last ran, so a sampler that has stopped can be noticed */
        this.lastTickAt = 0;
        /** {@link sampleSaveSignature} of the record the sampler last saved */
        this.savedSignature = null;
        /** When the sampler last sent the record to storage */
        this.lastSampleSaveAt = 0;
        /** Point samples held in memory that no save has carried yet */
        this.pointsPending = false;
        /** The trailing save of held point samples, while one is waiting */
        this.pointsFlushTimer = null;
        /** The sampler's interval id, kept so it can be re-armed */
        this.samplerId = null;
        /** Guild name seen on the socket, when the XP tracker is not the one who saw it */
        this.socketGuildName = null;
        /**
         * The last `currentTrialsData` read off `guild_updated`, with when it
         * arrived — `{combat, skilling, at}`. The one trial signal that does not
         * need the panel open; see {@link _noteCurrentTrials}.
         */
        this.currentTrials = null;
        /**
         * Every party's tier clears stated across the `guild_updated` messages
         * of this trial, on the server's clock — `{[kind]: {[partyKey]: {[tier]:
         * serverMs}}}`. Each message states only the tier banked now, and a
         * panel opened mid-hour needs the ones before it; see
         * `foldServerTierClears`.
         */
        this.serverTierClears = null;
        /**
         * The sign-up level map the game last stated, with the guild it was sent
         * for — `{guildId, map}` — or null while none has been seen (unknown,
         * which is not the same as nobody having signed up); see
         * {@link _noteSignupLevels}.
         */
        this.signupLevelMap = null;
        /** Folded history sections by block key; see {@link _foldsFor} */
        this.sectionFolds = {};
        this.foldsHydration = null;
        /**
         * Milliseconds to add to a server stamp to put it on this client's
         * clock, the tightest bound seen so far; see `serverClockOffset`. A
         * property of the two clocks, so it survives a character switch.
         */
        this.serverClockOffsetMs = null;
        /**
         * Client ms the last observed skilling hour started (test server only):
         * the payload stops stating it once that hour ends, and the cycle's combat
         * tiles are cut there rather than at the combat hour's start
         */
        this.cycleStartMs = null;
        /** The phase that message implies, used only where the page says nothing */
        this.socketPhase = null;
        /** The character whose record is in hand; a switch invalidates everything below it */
        this.characterId = null;
        /** True between a character switch and the arriving character's data landing */
        this.awaitingCharacter = false;
        /** Block key → the markup last drawn into it, so an unchanged pass touches nothing */
        this.blockHtml = new Map();
        /** When the record last went to storage; writes run at the sampling cadence, not the render one */
        this.lastRecordSaveAt = 0;
        /**
         * True while the stored record has not been read successfully — the
         * load found storage unreadable, so the in-memory record may be
         * missing everything on disk. The next save re-reads first and folds
         * the stored copy in (the write itself merges regardless).
         */
        this.recordUnread = false;
        /** Guards the re-read above against the sampler starting a second one */
        this.rereading = false;
        /** Where the cycle was last seen to be: scheduled, live or completed */
        this.phase = null;
        /** The last combat forecast, for the per-player panel to echo */
        this.lastForecast = null;
        /**
         * Learned first-tier work per skill, `{crafting: {baseWork, …}}`.
         * Game-wide rather than per guild — the base is the ladder's, confirmed
         * across guilds — so a character switch does not drop it.
         */
        this.workBases = {};
        /** The spectated pool this render is working from, and its encounter */
        this.watchedPool = null;
        /** How strong a claim the card that owns the guild-report context has */
        this.contextRank = 0;
        /** The recorder's last session, read back once for the finished-trial readout */
        this.lastSession = null;
        /** Whether that one-shot read has been made (or is in flight) */
        this.lastSessionChecked = false;
        /**
         * The trial ({@link autoOpenTrialKey}) the scoreboard has already been
         * auto-opened for — set once and never re-triggered for the same
         * trial, so closing it by hand does not pop it back open on the next
         * render pass, a reload, or a fight restamp. Persisted per character
         * ({@link autoOpenedBoardStorageKey}); `_autoOpenLoaded` says whether
         * this character's stored one has been read yet.
         */
        this._autoOpenedTrialKey = null;
        this._autoOpenLoaded = false;
        /** The toggle button injected beside the guild panel's own tabs */
        this._scoreboardTabButton = null;
    }

    async initialize() {
        if (this.initialized) return;
        // Watched before the gate below, and never unregistered: the setting is
        // the gate, so a listener that only exists once the gate has opened can
        // never see it being opened. Turning it off used to leave every block
        // already drawn sitting on the page — `_render` returns early and takes
        // nothing down — so the overlay stayed on over a settings checkbox that
        // said it was off, with no redraw to correct it.
        this._watchInfoSetting();
        if (!config.getSetting('guildTrialsInfo', true)) return;

        registerCommand({
            name: 'Trial Damage',
            hint: 'Damage and healing per player, ranked',
            run: () => guildTrialScoreboard.toggle(),
        });

        // Both of these are buttons under the trial cards on the In Progress
        // tab, which is to say: reachable only while the thing they are about
        // is on screen. Starting a capture is the one you most want *before*
        // you have gone looking.
        registerCommand({
            name: 'Start trial capture',
            hint: 'Record this trial, as the Record button does',
            kind: 'verb',
            run: () => {
                // `start` is idempotent, so asking twice is harmless — but
                // "already recording" and "capture started" are different
                // answers and the second would be a lie. 'button' is
                // load-bearing: it marks the session manual, so only the player
                // stops it, which is what pressing a thing to start it means
                if (guildTrialRecorder.recording) return 'already recording';
                guildTrialRecorder.start('button');
                return guildTrialRecorder.recording ? 'capture started' : 'could not start a capture';
            },
        });

        registerCommand({
            name: 'Export trial JSON',
            hint: "This week's trial record, as a file",
            kind: 'verb',
            run: async () => {
                const bundle = await buildTrialExport({ guildName: this.guildName });
                // An empty week is a well-formed bundle (the builder refuses
                // only mid guild/character switch, which the palette reports),
                // so handing the player a file full of nulls and calling it a
                // success would be the wrong answer twice over
                if (trialExportIsEmpty(bundle)) return 'nothing recorded this week';

                const filename = downloadTrialExport(bundle);
                if (!filename) throw new Error('the download could not be started');
                return filename;
            },
        });

        // Whatever a previous life left behind is not this one's. The merge
        // below is for readings taken by a tick that beat the load, not for a
        // record from before a cleanup
        this.record = null;

        // Listeners and the sampler first, before anything is awaited.
        //
        // This ordering is the fix for a recording that produced two samples in
        // forty minutes of a live trial with the tab open. Everything below the
        // first `await` — which is to say the sampler — only exists if every
        // promise above it settles, and a rejected or slow one takes the
        // five-second reading with it while leaving the DOM observer (registered
        // first, at the time) drawing blocks. The panel therefore *looked* like
        // it was working: it drew, on whatever DOM churn or guild message
        // happened to arrive, and sampled at that cadence rather than its own.
        //
        // Nothing here needs the record, because `_render` tolerates not having
        // one yet: a tick before the load lands writes into a fresh record and
        // the load merges into it rather than replacing it.
        this._armSampler();

        // A character switch invalidates every cached answer this feature holds.
        // Registered here, above the awaits, for the same reason the sampler is:
        // a reset that only exists once storage has answered is a reset that can
        // be skipped entirely.
        this._onCharacterSwitch = (event) => this._forgetCharacter(event?.newId ?? null);
        dataManager.on?.('character_switching', this._onCharacterSwitch);
        this.unregister.push(() => dataManager.off?.('character_switching', this._onCharacterSwitch));

        // Any guild panel node at all, rather than a list of guesses at what the
        // two trial tabs are called. The In Progress tab's card carries neither
        // a tile summary nor a level, so there is no narrower class this could
        // wait for without being wrong about one of the two tabs again — and
        // `findTrialsRoot` costs two `querySelector`s to answer "not this tab".
        // Debounced, so React's render burst is one call rather than hundreds.
        // `maxWait` is what keeps the debounce from starving on the In Progress
        // tab: its bar and countdown re-arm the 100ms timer without pause, which
        // used to defer first paint all the way to the next 5s sampler tick — the
        // "slowest tab to overlay". Bounded to 400ms, the tab now draws within
        // that of opening whatever the churn, while steady state still coalesces.
        this.unregister.push(
            domObserver.onClass('GuildTrials', 'GuildPanel_', () => this._onTab(findTrialsRoot()), {
                debounce: true,
                debounceDelay: 100,
                debounceMaxWait: 400,
            })
        );

        // The login payload's copy, until a `guild_updated` says otherwise —
        // now, and for each character that arrives later in this tab
        this._noteInitialTrials();
        this._onCharacterInit = (data) => this._noteInitialTrials(data);
        dataManager.on?.('character_initialized', this._onCharacterInit);
        this.unregister.push(() => dataManager.off?.('character_initialized', this._onCharacterInit));

        // Before `_refresh` below, which files the trials a `guild_updated` states and reads this map
        for (const type of ['guild_updated', 'guild_characters_updated', 'guild_trial_signup_updated']) {
            const onLevels = (data, context) => {
                if (dataManager.isFromActiveSocket?.(context) === false) return;
                this._noteSignupLevels(type, data);
            };
            webSocketHook.on(type, onLevels);
            this.unregister.push(() => webSocketHook.off(type, onLevels));
        }

        this._refresh = (data) => {
            this._noteGuildName(data);
            // Adoption starts even with the Guild page closed, so exports stop
            // using the old scope before the history's storage read completes.
            this._adoptGuildName().catch(() => {});
            this._noteCurrentTrials(data);
            // Recorded with the guild panel shut as well; the render below only
            // runs with a trial tab on screen
            this._fileServerTrials();
            this._render(findTrialsRoot());
        };
        for (const type of ['guild_updated', 'guild_characters_updated', 'guild_trial_signup_updated']) {
            webSocketHook.on(type, this._refresh);
        }
        // Point samples held back by the once-a-minute save land as the page closes
        if (typeof storage.onBeforeTeardown === 'function') {
            this.unregister.push(storage.onBeforeTeardown(() => this._flushPointsBeforeTeardown()));
        }
        this.unregister.push(() => {
            for (const type of ['guild_updated', 'guild_characters_updated', 'guild_trial_signup_updated']) {
                webSocketHook.off(type, this._refresh);
            }
        });

        // Both listen to the socket rather than to the panel, so they are
        // started here rather than on the tab appearing: a trial fight and a
        // unit popup both happen while the guild page is shut. `_publishTrialNames`
        // arms the damage gate from last session's record, so a fight is
        // recognised without the tab having been opened this session.
        if (config.getSetting('guildTrialTracking', true)) guildTrialDamage.initialize();
        this._followTracking();
        // The Capture inputs button follows the Trial Simulator setting at once,
        // not on the next sample
        this.unregister.push(config.onSettingChange('guildTrialSim', () => this._render(findTrialsRoot())));
        // The record is live-safe: a pull that wrote it is folded into memory here rather than latched
        this.unregister.push(onSyncPullApplied((written) => this._adoptPulledRecord(written)));
        guildTrialBossDebuffsUI.initialize();
        guildTrialUnitGrid.initialize();
        guildTrialSkilling.initialize();
        guildTrialStatsModal.initialize();
        guildTrialAlerts.initialize?.();
        guildTrialRecorder.initialize(this.guildName);
        // Saved trials for the damage board's History — trial-history.js
        trialHistory.start();
        guildMemberSkills.initialize(this.guildName).catch(() => {});
        guildTrialTrace.initialize?.();
        guildTrialAbilitiesFeature.initialize(this.guildName).catch(() => {});
        // One bucket for every character in the tab is what poisoned a guild's
        // record in the first place; nothing writes to it now, so it goes
        purgeLegacyTrialRecord().catch(() => {});

        this.initialized = true;

        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        const characterId = this.characterId;
        const lifetime = this._lifetime;
        this.guildName = this._resolveGuildName();
        guildTrialRecorder.setGuildName(this.guildName);
        guildTrialAbilities.setGuildName?.(this.guildName);
        guildTrialDamage.setGuildName?.(this.guildName, this.characterId);

        // Draw what is already on screen now, rather than waiting for DOM churn
        // or the five-second sampler. The observer above only fires on nodes
        // that mount or change after it was registered, so a Guild panel that
        // was open when this feature started stayed bare for up to a sampler
        // period (~3 s measured after the feature's own start). The guild name
        // and character are resolved just above, so the block is keyed right;
        // nothing is saved from this pass, because the stored record has not
        // been read yet and a save from a blank one is exactly what the load
        // below exists to prevent. The pass after the load redraws with it.
        this._drawWithoutSaving();

        // Three independent storage reads, awaited together rather than one
        // after another: serially they were three IndexedDB round trips before
        // the first panel could carry stored samples, which is a visible slice
        // of the reported lag on load
        this._holdsCapture = true;
        const [stored, storedBases, , autoOpened] = await Promise.all([
            loadTrialRecord(this.guildName, Date.now(), this.characterId, { guildId: this._guildId() }),
            loadWorkBases(),
            guildLoadoutCapture.initialize(),
            this._loadAutoOpenedKey(this.characterId),
        ]);
        // A read that could not be made leaves the in-memory record as it is:
        // the one a tick built in the meantime, or none — never a fresh week
        // written back over the stored one.
        //
        // A switch landing in those three reads has already run
        // `_forgetCharacter`, which cleared the record and started the arriving
        // character's own read; folding this one in would put the departing
        // character's guild readings into it, and the next save files them
        // under the arriving character's key.
        // Merged under whatever a tick learned while the read was in flight, so
        // a base observed seconds after startup is not thrown away by the load.
        // Before the character check below because work bases are the game's,
        // not one character's.
        this.workBases = { ...storedBases, ...this.workBases };
        this._purgeWorkBases();

        // Nor a run switched off during those reads: a later one does its own
        if (this.characterId !== characterId || this._lifetime !== lifetime) return;
        this._adoptAutoOpenedKey(autoOpened);
        this._adoptStored(stored);
        // The login payload was noted before the record was in hand
        this._fileServerTrials();
        this._publishTrialNames();
        // Redraw with the stored record merged in: the early pass above had
        // only this session's readings. A cleanup that landed in the reads
        // took the blocks down and must not have them put back.
        if (this.initialized) this._onTab(findTrialsRoot());
    }

    /**
     * One draw of whatever trial view is mounted, presentation only.
     *
     * The stored record and the learned work bases are not in yet, so what this pass samples (a
     * first-tier guess for a trial whose base is not known, footer stats filed under that tier)
     * would be merged into saved history by the load. It therefore draws from a throwaway record,
     * which is dropped afterwards, and saves nothing; the draw after the load is the one that records.
     * @returns {void}
     * @private
     */
    _drawWithoutSaving() {
        this._suppressSave = true;
        const held = this.record;
        this.record = null;
        try {
            this._onTab(findTrialsRoot());
        } catch (error) {
            console.error('[GuildTrials] The first draw failed:', error);
        } finally {
            this._suppressSave = false;
            this.record = held;
        }
    }

    /**
     * Follow `guildTrialsInfo` for as long as the page lives.
     *
     * Kept outside `this.unregister` because it has to outlive the cleanup that
     * would take it away: with the feature down, this listener is the only path
     * by which the setting can be turned back on without a reload. Registered
     * before the gate in `initialize` for the same reason, and the previous one
     * is dropped first so re-initialising cannot stack them.
     *
     * Turning it off stands the whole feature down, as a character switch does,
     * rather than merely stopping the blocks' refresh: `_render` returns early on
     * the same setting, so what was already injected would otherwise stay on
     * screen, and the Damage button, the recorder and the trial history ran on
     * under a master switch that said off.
     * @returns {void}
     * @private
     */
    _watchInfoSetting() {
        this.unwatchInfoSetting?.();
        this.unwatchInfoSetting = config.onSettingChange('guildTrialsInfo', (enabled) => {
            if (enabled) {
                this._startAfterStandDown().catch((error) => {
                    console.error('[GuildTrials] Starting up after the setting was turned on failed:', error);
                });
                return;
            }
            // Only a running feature: a repeated "off" must not hand back `guildLoadoutCapture`'s
            // owner count a second time, which would take its listeners from the guild roster
            if (this.initialized) this._standingDown = standDownGuildTrials();
            try {
                document.querySelectorAll(`.${CSS_CLASS}`).forEach((el) => el.remove());
                document.querySelectorAll(`.${BOX_ROW_CLASS}`).forEach((row) => {
                    if (!row.querySelector(`.${CSS_CLASS}`)) row.remove();
                });
            } catch (error) {
                console.error('[GuildTrials] Taking the trial blocks down failed:', error);
            }
        });
    }

    /**
     * Start again once a switch-off has finished: the trace's stand-down is async, and its tail would
     * wipe the state of a trace started under it.
     * @returns {Promise<void>}
     * @private
     */
    async _startAfterStandDown() {
        await this._standingDown;
        // Switched off again while that was finishing
        if (!config.getSetting('guildTrialsInfo', true)) return;
        await this.initialize();
    }

    /**
     * Start the five-second sampler, replacing any that is already running.
     *
     * Separate from {@link initialize} so it can be re-armed: the reading only
     * exists because something took it, and an interval that has been cleared —
     * by a cleanup that raced a re-initialisation, by a browser that throttled a
     * background tab into never rescheduling it — is indistinguishable on screen
     * from a trial nobody is running.
     */
    _armSampler() {
        if (this.samplerId) clearInterval(this.samplerId);
        this.samplerId = setInterval(() => this._tick(), SAMPLE_MS);
        this.timers.registerInterval(this.samplerId, 'guildTrials.sample');
    }

    /** One sampler tick: read the tab if it is open, and note that the sampler is alive */
    _tick() {
        this.lastTickAt = Date.now();
        this._rescrubOnGameData();
        const el = findTrialsRoot();
        if (el?.isConnected) this._render(el);
    }

    /**
     * The tab appeared or changed.
     * @param {Element|null} el - The trials content element
     */
    _onTab(el) {
        // A tab event is also proof of life for the sampler: if ticks have
        // stopped while the panel is plainly being drawn, the interval is gone
        // and the readings with it, so it is started again
        if (this.initialized && this.lastTickAt && Date.now() - this.lastTickAt > SAMPLE_MS * 3) {
            this._armSampler();
        }
        this._render(el);
        // Every tab of the guild panel, not only the trial ones — `el` is null
        // off it, but the panel and its own tab strip are still on screen
        this._ensureScoreboardTabButton();
    }

    /**
     * Drop everything belonging to the character that is leaving.
     *
     * The reported bug, and it was every cache at once. Switching characters in
     * one tab left the previous guild's finished trial on the new guild's Trials
     * tab — "Guild Points banked 2,880" beside a header reading 0, "Banked 5
     * tiers" on a card reading "0 pts" — and the warning line went so far as to
     * judge the *old* record's 840 pts against the *new* guild's Builder's Hall
     * level, which is two guilds' data in one sentence.
     *
     * Nothing here is recoverable by reloading one thing: the record, the guild
     * name and its socket-seen fallback, the encounters pushed into the damage
     * gate, and the recorder's open session all belong to the character that is
     * leaving. They are dropped together, and the record for the arriving
     * character is read back once the socket says who they are.
     */
    _forgetCharacter(newId = null) {
        // The leaving character's held point samples, saved under their own key while record, guild and id are
        // still theirs. Written in one transaction opened now rather than through `_persistRecord`, which re-reads
        // first when the stored copy was never read, and whose identity check after that read then refuses the
        // write: the switch below has already handed the tab to the arriving character
        this._flushPointsNow('a switch');
        try {
            closeTrialInputCapture();
            this.record = null;
            this.guildName = null;
            this.socketGuildName = null;
            this.characterId = newId;
            this.adopting = false;
            this.lastRecordSaveAt = 0;
            this.savedSignature = null;
            this.lastSampleSaveAt = 0;
            this.recordUnread = false;
            // The switch message arrives *before* the arriving character's own
            // data does, so for a moment every source of a guild name still
            // holds the departing one's. Adopting then would file the new
            // character's readings under the guild they just left — the leak,
            // one layer down. Nothing is adopted until the ids agree again.
            this.awaitingCharacter = true;

            // Nothing on screen belongs to the arriving character either, and it
            // comes off first: a later step failing must not leave the previous
            // guild's figures on a page that has already changed hands
            document.querySelectorAll(`.${CSS_CLASS}`).forEach((el) => el.remove());
            restoreFightGrids();
            this.blockHtml.clear();
            guildTrialScoreboard.close?.();
            // The departing character's closed board is theirs: the arriving
            // one's is read back with their record, and nothing auto-opens
            // until it is
            this._autoOpenedTrialKey = null;
            this._autoOpenLoaded = false;

            // The recorder closes its own open session first, and that close
            // folds it into the attendance ledger off the damage module's
            // still-live breakdown (`_accrue` reads `guildTrialDamage.breakdown()`
            // synchronously) — so it has to run before that breakdown is wiped
            // below, or a trial cut short by this very character switch would
            // be folded in with no encounter, no tier and no roster
            // The history save reads that same breakdown, for the same reason — trial-history.js
            trialHistory.flush();
            guildTrialRecorder.forget?.();
            guildTrialRecorder.setGuildName?.(null);
            // The gate's "this week's combat trials" is the old guild's answer
            guildTrialDamage.setTrialNames?.([]);
            guildTrialDamage.reset?.();
            // …and the week's measured-vs-reported blob, which `reset` keeps
            guildTrialDamage.setGuildName?.(null, newId);
            guildTrialAbilities.setGuildName?.(null);
            guildLoadoutCapture.setGuildName?.(null)?.catch?.(() => {});
            guildTrialAlerts.reset?.();
            guildMemberSkills.forget?.();
            // The skilling socket cache is keyed by trial name alone — no guild
            // or character scoping at all, unlike everything else here — so an
            // arriving character's card can be handed the departing character's
            // guild's own "Alchemy" reading for as long as `SKILLING_FRESH_MS`
            // still calls it fresh. `_withSocketSkilling` only grafts a socket
            // reading onto a card whose bar the DOM has not drawn yet, so this
            // shows up as an occasional wrong figure rather than a permanent
            // one — the card alternates between the real bar (once the DOM has
            // it) and the stale socket answer (whenever a render catches the
            // bar before the DOM does), for up to fifteen seconds after every
            // switch. A session with several alts read as a trial that would
            // not hold still.
            guildTrialSkilling.reset?.();
            // Same leak, one module over: the captured Trial Stats modal is also
            // keyed by trial name alone, and the scoreboard reads it by that name
            guildTrialStatsModal.reset?.();
            this.phase = null;
            // The socket's own reading of the guild that has just been left.
            // `currentTrials` is the only trial signal that arrives with the
            // panel shut, and `_trialBudgetMs` counts its `budgetRemainingMs`
            // down from when it landed — so the arriving character's card draws
            // the departing guild's hour ticking away, and only stops when that
            // hour would have run out anyway. `socketPhase` is the phase that
            // same message implied, which `_noteLifecycle` falls back on
            // wherever the page says nothing.
            this.currentTrials = null;
            // …and the tier clears it stated, which are the departing guild's parties
            this.serverTierClears = null;
            // …and the departing guild's sign-up levels
            this.signupLevelMap = null;
            this.socketPhase = null;
            // The forecast the per-player panel echoes, and the render state
            // that decides which card is allowed to replace it. Rebuilt every
            // render pass from a card, so with no card of the arriving
            // character's own there is nothing to displace the old one.
            this.lastForecast = null;
            this.watchedPool = null;
            this.contextRank = 0;
            // The recorder session cached for the last-trial readout is the
            // departing character's; the arriving one is asked for afresh
            this.lastSession = null;
            this.lastSessionChecked = false;

            // Re-read for whoever arrives. Not awaited on this path — the
            // character's own id lands on the same message that triggered this
            this._adoptArrivingCharacter(newId).catch(() => {});
        } catch (error) {
            console.error('[GuildTrials] Clearing the outgoing character failed:', error);
        }
    }

    /**
     * Fold a record a sync pull just wrote into the one in memory, the way a load does, so the panel shows the
     * other device's tiles and the next save carries this tab's on top. A pull for another guild's or another
     * character's key, or one that lands after the tab moved on, changes nothing.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     */
    async _adoptPulledRecord(written) {
        const guildName = this.guildName;
        const characterId = this.characterId;
        const lifetime = this._lifetime;
        if (!this.record) return;
        const key = guildTrialsStorageKey(guildName, characterId);
        if (!(written?.guildHistory || []).includes(key)) return;
        try {
            const stored = await loadTrialRecord(guildName, Date.now(), characterId, { guildId: this._guildId() });
            // Cleanup (the feature turned off) while the read was in flight: nothing to take in or redraw
            if (
                this._lifetime !== lifetime ||
                this.guildName !== guildName ||
                this.characterId !== characterId ||
                !this.record
            ) {
                return;
            }
            // An unreadable copy keeps what is held; the next save re-reads it anyway
            if (stored === null) return;
            // Another device's clear arrives as a stamp on the stored key: what memory holds from before it goes
            // too, or the union below would bring it back. The stamp itself is never put on memory
            const clearedAt = await loadTrialClearedAt(guildName, characterId);
            if (
                this._lifetime !== lifetime ||
                this.guildName !== guildName ||
                this.characterId !== characterId ||
                !this.record
            ) {
                return;
            }
            if (clearedAt > 0) this.record = applyTrialClear(this.record, clearedAt);
            this._adoptStored(stored);
            const root = findTrialsRoot();
            if (root?.isConnected) this._render(root);
        } catch (error) {
            console.error('[GuildTrials] Taking in a pulled trial record failed:', error);
        }
    }

    /**
     * Fold a record read from storage into the one in hand.
     *
     * `null` is a read that could not be made, not an empty week: the in-memory
     * record stands and is flagged so the next save re-reads before writing.
     * @param {Object|null} stored - What `loadTrialRecord` answered
     */
    _adoptStored(stored) {
        if (stored === null) {
            this.recordUnread = true;
            return;
        }
        this.recordUnread = false;
        // The record in hand may have been read from another key (the character's, before the guild's name was
        // known): a clear it carries is that key's, and must not cut this guild's data
        const held = this.record ? { ...this.record } : this.record;
        if (held) delete held.clearedAt;
        this.record = this._scrubRecord(mergeTrialRecords(stored, held));
    }

    /**
     * Forget the record in hand after the player cleared the stored ones.
     *
     * Without it the next archive or save would put the pre-clear tiles back, stamped after the clear. The stored
     * stub is left as it is; the next save folds under it.
     * @returns {void}
     */
    resetAfterClear() {
        if (!this.record) return;
        this.record = emptyRecord(trialWeekStart(Date.now()), { guildId: this._guildId() });
        this.recordUnread = false;
    }

    /**
     * Re-run the scrubs once the game's data has arrived, if they ran before it did.
     *
     * Both scrubs judge a wave by its monster count, which comes from `getInitClientData()`. A record adopted
     * (and work bases purged) before that data exists passed through them as no-ops, and the in-memory copies
     * kept the untagged tier observations and untrusted bases until the next save. There is no event for the
     * data arriving, so the sampler tick and every render check — a cheap read, and a one-shot once it answers.
     */
    _rescrubOnGameData() {
        if (this.gameDataScrubbed) return;
        try {
            // Unloaded is null in the game; an empty object is the same answer
            if (!Object.keys(dataManager.getInitClientData?.() || {}).length) return;
            this.gameDataScrubbed = true;
            if (this.record) this.record = this._scrubRecord(this.record);
            this._purgeWorkBases();
        } catch (error) {
            console.error('[GuildTrials] Re-scrubbing after the game data arrived failed:', error);
        }
    }

    /**
     * Drop the old bug's untagged tier observations from multi-monster waves.
     * Run on every load and inside every save's merge, so the stored copy is
     * cleaned on the first write rather than merged back. See
     * `scrubWaveObservations`.
     * @param {Object|null} record - A trial record
     * @returns {Object|null} The record, scrubbed
     */
    _scrubRecord(record) {
        try {
            return scrubWaveObservations(record, (name) => this._waveCount(name));
        } catch (error) {
            console.error('[GuildTrials] Scrubbing tier observations failed:', error);
            return record;
        }
    }

    /**
     * The sampler's save. Saved at once when the pass changed anything but the stated-points series (and the
     * badge read time beside it); a pass that only added point samples is saved at most once a
     * {@link POINTS_SAVE_MS} — the first at once, the rest held for one trailing save, so the newest minute is
     * never held for longer than that.
     * @param {number} now - Clock
     */
    _saveSampled(now) {
        const signature = sampleSaveSignature(this.record);
        if (signature !== null && signature === this.savedSignature && now - this.lastSampleSaveAt < POINTS_SAVE_MS) {
            this.pointsPending = true;
            if (this.pointsFlushTimer === null) {
                const wait = Math.max(0, this.lastSampleSaveAt + POINTS_SAVE_MS - now);
                // scheduleTimeout drops the id once it fires; registerTimeout kept every fired one until clearAll
                this.pointsFlushTimer = this.timers.scheduleTimeout(
                    () => {
                        this.pointsFlushTimer = null;
                        this._flushPoints();
                    },
                    wait,
                    'guildTrials.pointsFlush'
                );
            }
            return;
        }
        this.savedSignature = signature;
        this._clearPointsHold();
        this.lastSampleSaveAt = now;
        this._persistRecord();
    }

    /** Save the point samples held back by {@link _saveSampled}, if there are any */
    _flushPoints() {
        if (!this.pointsPending) return;
        this._clearPointsHold();
        this.lastSampleSaveAt = Date.now();
        this._persistRecord();
    }

    /** Nothing held: no pending point samples, no trailing save waiting */
    _clearPointsHold() {
        this.pointsPending = false;
        if (this.pointsFlushTimer !== null) {
            this.timers.cancelTimeout(this.pointsFlushTimer);
            this.pointsFlushTimer = null;
        }
    }

    /**
     * The held point samples, written as the page closes. Called by `storage.onBeforeTeardown`, before the
     * connection closes: the ordinary save reads storage on a later task the closing page never runs, so this
     * opens its read-merge-write transaction before returning.
     */
    _flushPointsBeforeTeardown() {
        this._flushPointsNow('page close');
    }

    /**
     * The held point samples, written in one read-merge-write transaction opened before this returns, under the
     * key, record and identity in hand at the call: for a moment after which none of them may be this tab's any
     * more (the page closing, a character switch). The fold merges what is stored, so a stored copy never read is
     * not written over.
     * @param {string} when - For the log line
     */
    _flushPointsNow(when) {
        if (!this.pointsPending || !this.record || this._suppressSave) return;
        this._clearPointsHold();
        try {
            saveTrialRecordBeforeTeardown(this.guildName, this.record, this.characterId, {
                guildId: this._guildId(),
                scrub: (record) => this._scrubRecord(record),
            })?.catch?.(() => {});
        } catch (error) {
            console.error(`[GuildTrials] Saving held point samples on ${when} failed:`, error);
        }
    }

    /**
     * Write the record, re-reading first when the stored copy was never read.
     *
     * Not awaited by the sampler: the write already merges what is stored under
     * the record in hand and refuses to write blind, so all this adds is that a
     * record held since a failed load learns what is on disk the first time
     * storage answers again — one key read, only while it is needed.
     * @param {Object} [options]
     * @param {boolean} [options.overwrite=false] - Write as-is; for the cycle archive only
     * @param {Object|null} [options.basis] - For an overwrite, the record before its tiles were put away: the write
     *   lands as-is only while storage holds nothing more than this (see `saveTrialRecord`)
     * @returns {Promise<boolean>} Whether the write was queued
     */
    async _persistRecord({ overwrite = false, basis = null } = {}) {
        // The first draw runs before the stored record is read; see `_drawWithoutSaving`
        if (this._suppressSave) return false;
        const guildName = this.guildName;
        const characterId = this.characterId;
        const guildId = this._guildId();
        try {
            if (this.recordUnread && !overwrite && !this.rereading) {
                this.rereading = true;
                try {
                    const stored = await loadTrialRecord(guildName, Date.now(), characterId, { guildId });
                    // The world may have moved while the read was in flight
                    if (this.characterId === characterId && this.guildName === guildName) {
                        this._adoptStored(stored);
                    }
                } finally {
                    this.rereading = false;
                }
                // Still unreadable: the save would be refused on the same read
                if (this.recordUnread) return false;
            }
            if (this.characterId !== characterId || this.guildName !== guildName || !this.record) return false;
            return await saveTrialRecord(guildName, this.record, characterId, {
                guildId,
                overwrite,
                ...(overwrite ? { basis } : {}),
                scrub: (record) => this._scrubRecord(record),
            });
        } catch (error) {
            console.error('[GuildTrials] Saving the trial record failed:', error);
            return false;
        }
    }

    /**
     * Read the arriving character's own record, once there is one to read.
     * @returns {Promise<void>}
     */
    async _adoptArrivingCharacter(characterId) {
        // Strictly the character's own record: the guild is not knowable yet, so
        // the character-scoped key is the only one that cannot be the last
        // guild's. `_adoptGuildName` merges it onto the guild's key later, once
        // a name has arrived that belongs to *this* character.
        guildTrialRecorder.setGuildName(null);
        guildTrialAbilities.setGuildName?.(null);
        guildTrialDamage.setGuildName?.(null, characterId);
        const [stored, autoOpened] = await Promise.all([
            loadTrialRecord(null, Date.now(), characterId, { guildId: this._guildId() }),
            this._loadAutoOpenedKey(characterId),
        ]);

        // Another switch may have happened while the read was in flight
        if (this.characterId !== characterId) return;
        this._adoptAutoOpenedKey(autoOpened);

        // Unreadable: the arriving character's record starts this week empty
        // (the departing one's is not theirs) and is folded in by the next save
        this.record = stored ?? emptyRecord(trialWeekStart(Date.now()), { guildId: this._guildId() });
        this.recordUnread = stored === null;
        // The arriving character's login payload may have landed during the read
        this._fileServerTrials();
        this._publishTrialNames();
    }

    /**
     * The guild's name, from whichever source has it.
     *
     * Three, in order of how directly they saw it. The XP tracker is the one
     * that is *supposed* to know, and it is also the one that can be switched
     * off in settings or can simply never have received a `guild_updated` — in
     * which case it answers null for the whole session and every reading is
     * filed under the `default` key, which is what was reported. The character's
     * own init payload carries `guild.name` and is present from login; the
     * socket's own `guild_updated` carries it too and is captured here rather
     * than being asked for.
     *
     * @returns {string|null} The name, or null when nothing has seen one
     */
    _resolveGuildName() {
        // Mid-switch every source still answers with the departing character's
        // guild. The ids agreeing again is what says the arriving character's
        // own data has landed
        if (this.awaitingCharacter) {
            const current = dataManager.getCurrentCharacterId?.() ?? null;
            if (current === null || current !== this.characterId) return null;
            this.awaitingCharacter = false;
        }

        return (
            guildXPTracker.getOwnGuildName?.() || this.socketGuildName || dataManager.characterData?.guild?.name || null
        );
    }

    /**
     * Note a guild name off a guild message.
     * @param {Object} [data] - A `guild_updated`-shaped payload
     */
    _noteGuildName(data) {
        const name = data?.guild?.name;
        if (typeof name === 'string' && name.trim()) this.socketGuildName = name.trim();
    }

    /**
     * What the guild message says about the trials in progress.
     *
     * The one lifecycle signal on this feature that does not need the panel
     * open. Every other one is scraped off the Trials tab, so a trial that runs
     * its whole hour while the player is fishing is invisible to the recorder
     * and to the ability capture alike; `guild_updated` arrives regardless, and
     * `currentTrialsData` on it states whether a combat trial is in progress
     * and how much of its hour is left.
     *
     * Strictly additive. What is read here arms the things that only need to
     * know a trial is running — it never sets the phase, because a phase read
     * off the page is a phase somebody can see and this parse may be describing
     * the moment before. {@link _noteLifecycle} consults it only when the page
     * said nothing at all.
     *
     * The character payload carries the same `currentTrialsData` as of login
     * ({@link _noteInitialTrials}); a `guild_updated` outranks it unless the login payload was sent
     * later (a reconnect), and only the socket's copy arms anything.
     *
     * @param {Object} [data] - A `guild_updated`-shaped payload
     * @param {Object} [options] - Where it came from
     * @param {'socket'|'init'} [options.source] - `guild_updated`, or `init_character_data`
     * @param {number|null} [options.serverNow] - The server's own clock when it was sent, where stated
     */
    _noteCurrentTrials(data, { source = 'socket', serverNow = null } = {}) {
        try {
            if (source === 'socket') {
                // A guild message landing mid character switch is the departing
                // character's guild until the ids agree again; held, it would be
                // filed into the arriving character's record
                if (this.awaitingCharacter) this._resolveGuildName();
                if (this.awaitingCharacter) return;
                // …and one naming a guild other than the character's own is not this guild's
                const sentFor = data?.guild?.id ?? null;
                const own = dataManager.characterData?.guild?.id ?? null;
                if (sentFor !== null && own !== null && String(sentFor) !== String(own)) return;
            }
            const read = parseCurrentTrialsData(data?.guild?.currentTrialsData ?? data?.currentTrialsData);
            if (!read) return;
            const offsetMs = Number.isFinite(this.serverClockOffsetMs) ? this.serverClockOffsetMs : 0;
            if (source === 'init' && this.currentTrials && this.currentTrials.source !== 'init') {
                // A socket snapshot outranks a login one only while it is the fresher: a reconnect's
                // init_character_data is read off the server's current state. Compare the two on the local
                // clock (the login payload's own send time, shifted by the clock offset, against when the
                // socket copy arrived); a login payload with no send time is taken as just received
                // With no clock offset known yet the two stamps are on different clocks and cannot be
                // compared: the login payload wins, as it does on a fresh login
                const initAt =
                    Number.isFinite(serverNow) && Number.isFinite(this.serverClockOffsetMs)
                        ? serverNow + offsetMs
                        : null;
                const held = this.currentTrials.at;
                if (initAt !== null && Number.isFinite(held) && initAt <= held) return;
            }

            // The game's own draw for the cycle, from the message that carries these trials: it joins the
            // saved list of a running hour so a party not yet named never reads as a trial that did not run.
            // Kept only where this session can tell it is the running cycle's (see weeklyTrialsAfter): the
            // draw has no stamp, and a leftover one would list a trial that ran as one that did not. What
            // it is told apart from rides on the snapshot, so it goes wherever the snapshot does
            const sameGuild = this.currentTrials && snapshotMatchesGuild(this.currentTrials, snapshotGuildOf(data));
            const { fresh: weeklyTrials, baseline: drawBaseline } = weeklyTrialsAfter(
                read,
                weeklyTrialSetFrom(data),
                sameGuild ? this.currentTrials.drawBaseline : null
            );
            const now = Date.now();
            // A login payload sent long ago (read back by a late start) is
            // dated when it was sent, and neither it nor its stamps bound the
            // offset: taken as received now, its countdowns ran late by its age
            // and it passed every freshness check
            const offset = Number.isFinite(this.serverClockOffsetMs) ? this.serverClockOffsetMs : 0;
            const age = source === 'init' && Number.isFinite(serverNow) ? now - serverNow - offset : null;
            if (age !== null && age > INIT_PAYLOAD_FRESH_MS) {
                this.currentTrials = {
                    ...read,
                    at: now - age,
                    source,
                    ...snapshotGuildOf(data),
                    weeklyTrials,
                    drawBaseline,
                };
                this.serverTierClears = foldServerTierClears(this.serverTierClears, read);
                return;
            }
            this.currentTrials = { ...read, at: now, source, ...snapshotGuildOf(data), weeklyTrials, drawBaseline };
            this.serverTierClears = foldServerTierClears(this.serverTierClears, read);
            this.serverClockOffsetMs = serverClockOffset(read, now, this.serverClockOffsetMs);
            // A server clock reading is later than every stamp beside it, so it
            // bounds the offset at least as tightly as they do
            if (Number.isFinite(serverNow)) {
                const bound = now - serverNow;
                this.serverClockOffsetMs = Number.isFinite(this.serverClockOffsetMs)
                    ? Math.min(this.serverClockOffsetMs, bound)
                    : bound;
            }
            if (source !== 'socket') return;

            const combat = read.combat;
            if (!combat) return;

            if (combat.inProgress && !combat.allDone) {
                // The trial is running, stated by the server. Both of these
                // debounce their own repeats, and both otherwise wait on
                // somebody opening the Trials tab.
                this.socketPhase = 'live';
                guildTrialRecorder.noteActivity?.('guild-updated', now);
                guildTrialAbilities.noteTrialActivity?.(now);
            } else if (this.socketPhase === 'live') {
                // It was running and is not any more — the status left
                // `in_progress`, or every party finished. Either is an ending,
                // and it is the only one that arrives with the panel shut.
                this.socketPhase = combat.allDone ? 'completed' : 'scheduled';
            }
        } catch (error) {
            console.error('[GuildTrials] Reading the guild’s trial status failed:', error);
        }
    }

    /**
     * Seed the guild's trial status from the character payload.
     *
     * `guild_updated` is sent on guild events only, which at the top tiers is
     * one every ten minutes or more, so after a reload the deadline and the
     * server tier waited that long. `init_character_data.guild` carries the same
     * `currentTrialsData`, and its `currentTimestamp` is the server's clock when
     * it was sent — so the clock offset is bounded from it the same way.
     *
     * Only the character now in the tab: a payload for another is ignored. One
     * sent more than `INIT_PAYLOAD_FRESH_MS` ago — read back by a late start —
     * is dated from its `currentTimestamp` and bounds nothing. Without a
     * `currentTimestamp` it is taken as just received: its stamps still bound
     * the offset from above, only more loosely the older it is.
     *
     * @param {Object|null} [data] - An `init_character_data` payload
     */
    _noteInitialTrials(data = dataManager.characterData) {
        try {
            const id = data?.character?.id ?? null;
            const current = dataManager.getCurrentCharacterId?.() ?? this.characterId ?? null;
            if (id !== null && current !== null && String(id) !== String(current)) return;
            // The login payload's sign-up levels, until a message restates them
            this._noteSignupLevels('init', data);
            // This character's guild states no trial: whatever is held is
            // another guild's or another cycle's, and must not be filed here
            if (data && !parseCurrentTrialsData(data?.guild?.currentTrialsData ?? data?.currentTrialsData)) {
                this.currentTrials = null;
                this.serverTierClears = null;
                return;
            }
            const serverNow = Date.parse(data?.currentTimestamp ?? '');
            this._noteCurrentTrials(data, {
                source: 'init',
                serverNow: Number.isFinite(serverNow) ? serverNow : null,
            });
            this._fileServerTrials();
        } catch (error) {
            console.error('[GuildTrials] Reading the login payload’s trial status failed:', error);
        }
    }

    /**
     * How much of the trial's hour is left, as the server counts it.
     *
     * The countdown is the trial's own party's where the payload carries one —
     * it does, per party, and not on the kind — and the kind's otherwise.
     *
     * A party's `budgetRemainingMs` is not as of the message: it is as of that
     * party's own last tier clear. `tierStartedAtMs + budgetRemainingMs` came to
     * the same instant for all four parties of one live capture, to within a
     * second, while their clears were ten seconds apart — so counting it down
     * from when the message arrived drew each party's deadline late by however
     * long ago that party last cleared. Its deadline is that sum, moved onto this
     * client's clock by `serverClockOffset`.
     *
     * Without the stamp or an offset, and for a kind-level countdown, the
     * snapshot is counted down from when it arrived, as before.
     *
     * @param {string} kind - `combat` or `skilling`
     * @param {number} [now=Date.now()] - Clock
     * @param {string|null} [name] - The card's trial name, for its own party's countdown
     * @returns {number|null} Milliseconds left, or null when nothing said or it has run out
     */
    _trialBudgetMs(kind, now = Date.now(), name = null) {
        const held = this.currentTrials;
        const entry = held?.[kind === 'skilling' ? 'skilling' : 'combat'];
        if (!entry?.inProgress) return null;
        const partyKey = name ? matchTrialHrid(name, Object.keys(entry.trials || {})) : null;
        const party = partyKey ? entry.trials[partyKey] : null;
        if (party?.done) return null;

        if (
            Number.isFinite(party?.budgetRemainingMs) &&
            Number.isFinite(party?.tierStartedAtMs) &&
            Number.isFinite(this.serverClockOffsetMs)
        ) {
            const left = party.tierStartedAtMs + party.budgetRemainingMs + this.serverClockOffsetMs - now;
            return left > 0 ? left : null;
        }

        const stated = Number.isFinite(party?.budgetRemainingMs) ? party.budgetRemainingMs : entry.budgetRemainingMs;
        if (!Number.isFinite(stated)) return null;

        const elapsed = Number.isFinite(held.at) ? Math.max(0, now - held.at) : 0;
        // Older than the budget it stated is a reading from a trial that has
        // since ended, and counting down past zero says nothing
        if (elapsed >= stated) return null;
        return stated - elapsed;
    }

    /**
     * Write each party of the guild payload onto its record tile.
     *
     * Runs from `_render` and from {@link _fileServerTrials}, off what
     * `_noteCurrentTrials` has held since: the payload arrives with the guild
     * panel shut, and a trial that ran its whole hour with the Trials tab closed
     * has no card to file anything else under. A kind the payload does not have
     * `in_progress`, or a payload older than a trial's hour, says nothing about
     * this cycle and writes nothing. Parties are keyed by trial hrid
     * (`/guild_skilling/<skill>`, `/guild_combat/<boss>`): a tile whose card
     * name joins to the hrid takes it, and with none the tile is started under
     * the name a card is filed by ({@link trialFromHrid}), so the next scrape
     * of that card lands on the same tile. A completed card is left as it is.
     *
     * @param {Object} record - The week's record
     * @param {number} now - Clock
     * @returns {Object} The record
     */
    _recordServerTiers(record, now) {
        try {
            const held = this.currentTrials;
            if (!record || !held || !Number.isFinite(held.at) || now - held.at > TRIAL_ACTIVE_MS) {
                return record;
            }
            const offset = Number.isFinite(this.serverClockOffsetMs) ? this.serverClockOffsetMs : null;

            let next = record;
            for (const kind of ['skilling', 'combat']) {
                const entry = held[kind];
                if (!entry) continue;
                // A kind that is no longer in progress still states its trials' final
                // Guild Points (a part-cleared last tier is paid in them, and they
                // arrive with the status flip), so it is read for those and nothing else
                const finished = !entry.inProgress;
                for (const [partyKey, party] of Object.entries(entry.trials || {})) {
                    if (!party) continue;
                    if (finished && !(party.points > 0)) continue;
                    const joined = Object.entries(next.tiles || {}).find(
                        ([, tile]) =>
                            (tile?.kind === 'combat' ? 'combat' : 'skilling') === kind &&
                            matchTrialHrid(tile?.name, [partyKey]) === partyKey
                    );
                    let key = joined?.[0] ?? null;
                    let create = null;
                    const cardDone = Boolean(joined?.[1]?.completed);
                    if (!joined) {
                        const trial = trialFromHrid(partyKey);
                        if (!trial || trial.kind !== kind) continue;
                        key = tileKey(trial);
                        create = { name: trial.name, kind: trial.kind };
                    } else if (cardDone && !finished) {
                        continue;
                    }
                    // A finished party's end percent, the game's own figure for the history (0.6471 → the card's
                    // "+64%"), for the tier it banked. Never a running party's: that is progress, not the result
                    const endProgress =
                        party.done && Number.isFinite(party.highestTier) && Number.isFinite(party.nextTierProgress)
                            ? { tier: party.highestTier, nextTierProgress: party.nextTierProgress }
                            : null;
                    // The party's own bank time, as its `tierSeenAt` stamp is: a
                    // message arrives whenever *any* party banks, so its receipt is
                    // another party's clear as often as this one's
                    const partyAt = Number.isFinite(party.highestTierReachedAtMs)
                        ? party.highestTierReachedAtMs
                        : party.tierStartedAtMs;
                    // The party's own deadline: the same absolute instant for every party, and
                    // `budgetRemainingMs` is as of its last clear
                    const deadlineAt =
                        offset !== null &&
                        Number.isFinite(party.tierStartedAtMs) &&
                        Number.isFinite(party.budgetRemainingMs)
                            ? party.tierStartedAtMs + party.budgetRemainingMs + offset
                            : null;
                    if (finished) {
                        // Only onto a tile this cycle's tier statement is already on, and fresh
                        // within the cycle: a completed payload outlives its cycle
                        const stampedAt = joined?.[1]?.serverTierAt;
                        if (!joined || !Number.isFinite(stampedAt) || now - stampedAt > 2 * TRIAL_ACTIVE_MS) continue;
                        if (cardDone) {
                            // A completed card is left as it is, all but the end percent the card cannot outrank
                            next = recordServerTiers(next, key, { at: stampedAt, seenAt: held.at, endProgress });
                            continue;
                        }
                        if (!party.done) {
                            next = recordServerTiers(next, key, { points: party.points, at: stampedAt });
                            continue;
                        }
                        // The party's last statement. A trial that runs to the clock goes done in the
                        // same message that flips the kind to completed, so this is the only place its
                        // done, its final tier and its end are ever stated
                        next = recordServerTiers(next, key, {
                            bankedTier: party.highestTier,
                            done: true,
                            at: offset !== null && Number.isFinite(partyAt) ? partyAt + offset : stampedAt,
                            seenAt: held.at,
                            deadlineAt,
                            points: party.points,
                            endProgress,
                        });
                        continue;
                    }

                    // No offset means no stamp was ever readable, and then there
                    // are no clears to place either
                    const clears = {};
                    if (offset !== null) {
                        for (const [tier, serverAt] of Object.entries(
                            this.serverTierClears?.[kind]?.[partyKey] || {}
                        )) {
                            clears[tier] = serverAt + offset;
                        }
                    }
                    next = recordServerTiers(next, key, {
                        bankedTier: party.highestTier,
                        done: party.done,
                        clears,
                        at: offset !== null && Number.isFinite(partyAt) ? partyAt + offset : held.at,
                        create,
                        seenAt: held.at,
                        deadlineAt,
                        // Null while the sign-up sheet or level map has not been loaded: unknown, not empty
                        signupLevels: this._signupLevelsFor(partyKey, kind, record.guildId ?? this._guildId()),
                        points: party.points,
                        endProgress,
                    });
                }
            }
            // Which trials the game says this cycle runs, so the history can tell one that did not
            // run from one this client saw nothing of. Only into the guild the payload was sent for
            const recordGuild = {
                guildId: record.guildId ?? this._guildId(),
                guildName: record.guildName ?? this.guildName,
            };
            if (snapshotNamesGuild(held, recordGuild)) {
                next = recordScheduled(
                    next,
                    scheduledFromPayload(held, { offset, cycleStart: record.cycleStart ?? this.cycleStartMs ?? null })
                );
            }
            return next;
        } catch (error) {
            console.error('[GuildTrials] Recording the guild payload’s tier clears failed:', error);
            return record;
        }
    }

    /**
     * Hold the sign-up level map the game states, whichever tab is open.
     *
     * `guildTrialSignupLevelMap` is `{characterId: {combatLevel, skillingTrialLevel}}`
     * for the members signed up. It arrives whole on the login payload, on
     * `guild_characters_updated` (which replaces the whole copy: an absent map
     * means none) and on `guild_updated`; `guild_trial_signup_updated` carries one
     * member's entry. A single member's entry is merged only into a map already
     * held, because a map started from one member would read as the whole sheet.
     * Kept with the guild it was sent for, and never filed under another.
     *
     * @param {'guild_updated'|'guild_characters_updated'|'guild_trial_signup_updated'|'init'} type - Where it came from
     * @param {Object|null} data - The payload
     */
    _noteSignupLevels(type, data) {
        try {
            if (this.awaitingCharacter) return;
            const own = dataManager.characterData?.guild?.id ?? null;
            const sentFor =
                type === 'guild_characters_updated'
                    ? (Object.values(data?.guildCharacterMap || {})[0]?.guildID ?? null)
                    : (data?.guild?.id ?? null);
            if (sentFor !== null && own !== null && String(sentFor) !== String(own)) return;
            const guildId = sentFor ?? own;

            if (type === 'guild_trial_signup_updated') {
                const held = this.signupLevelMap;
                const id = data?.characterId != null ? String(data.characterId) : null;
                const entry =
                    data?.trialSignupLevels && typeof data.trialSignupLevels === 'object'
                        ? data.trialSignupLevels
                        : null;
                const level = Number(entry?.skillingTrialLevel ?? data?.skillingTrialLevel);
                if (!id || !held?.map || !(Number.isFinite(level) && level > 0)) return;
                if (held.guildId !== null && guildId !== null && String(held.guildId) !== String(guildId)) return;
                this.signupLevelMap = {
                    guildId: held.guildId ?? guildId,
                    map: { ...held.map, [id]: { ...held.map[id], ...entry, skillingTrialLevel: level } },
                };
                return;
            }

            const map = data?.guildTrialSignupLevelMap;
            if (type === 'init' && this.signupLevelMap) {
                // A login payload read back late is older than what the socket has said since
                const age = initPayloadAgeMs(data, Date.now(), this.serverClockOffsetMs);
                if (!Number.isFinite(age) || age > INIT_PAYLOAD_FRESH_MS) return;
            }
            if (map && typeof map === 'object') {
                this.signupLevelMap = { guildId, map };
            } else if (type === 'guild_characters_updated') {
                this.signupLevelMap = { guildId, map: {} };
            }
        } catch (error) {
            console.error('[GuildTrials] Reading the sign-up levels failed:', error);
        }
    }

    /**
     * The levels of the members signed up to one trial, for its record tile.
     *
     * Skilling reads each member's `skillingTrialLevel` and combat their
     * `combatLevel`, out of the held map; who is signed up where comes from the
     * XP tracker's sign-ups, as {@link participantCounts} counts them.
     *
     * @param {string} partyKey - The trial's hrid
     * @param {'skilling'|'combat'} kind - Which ladder
     * @param {string|number|null} guildId - The guild the record belongs to
     * @param {Object} [tracker] - The XP tracker, injectable for tests
     * @returns {Object<string, number>|null} `{characterId: level}`; `{}` when nobody is signed up, null when the
     *   map or the roster has not been loaded (unknown, not empty), or is another guild's
     */
    _signupLevelsFor(partyKey, kind, guildId, tracker = guildXPTracker) {
        try {
            const held = this.signupLevelMap;
            if (!held?.map || typeof held.map !== 'object') return null;
            if (held.guildId !== null && guildId !== null && String(held.guildId) !== String(guildId)) return null;
            const members = tracker?.getMemberList?.();
            if (!Array.isArray(members) || !members.length) return null;

            const week = tracker.getCurrentWeekStartAt?.() || null;
            const levels = {};
            for (const member of members) {
                const meta = tracker.getMemberMeta?.(member.characterID) || member;
                if (week && meta?.signupWeekStartAt !== week) continue;
                const signedUp = kind === 'combat' ? meta?.signedUpCombatTrialHrid : meta?.signedUpSkillingTrialHrid;
                if (signedUp !== partyKey) continue;
                const entry = held.map[member.characterID];
                const level = Number(kind === 'combat' ? entry?.combatLevel : entry?.skillingTrialLevel);
                if (Number.isFinite(level) && level >= 1) levels[String(member.characterID)] = level;
            }
            return levels;
        } catch (error) {
            console.error('[GuildTrials] Reading who signed up to a trial failed:', error);
            return null;
        }
    }

    /**
     * Start this week's record if the one in hand is another week's.
     *
     * The finished week is archived into the history ({@link rollRecordToWeek})
     * rather than dropped, which is what "Past weeks" is drawn from. A record
     * naming another guild is not this guild's week and is dropped as before;
     * one from a later week (a clock set back) is not archived either.
     *
     * @param {number} now - Clock
     * @returns {boolean} Whether a finished week was archived (a fresh record started over nothing, or over
     *   another guild's, is not worth a save of its own)
     */
    _rollWeek(now) {
        const weekStart = trialWeekStart(now);
        if (this.record && this.record.weekStart === weekStart) return false;
        const context = { guildId: this._guildId(), guildName: this.guildName };
        const record = this.record;
        if (
            !record ||
            !Number.isFinite(record.weekStart) ||
            record.weekStart > weekStart ||
            recordProvenance(record, context) === 'foreign'
        ) {
            this.record = emptyRecord(weekStart, context);
            return false;
        }
        this.record = rollRecordToWeek(record, weekStart, {
            ...context,
            accuracy: guildTrialDamage.accuracySummary?.({ trace: guildTrialTrace.status?.() ?? null }) || null,
        });
        this.blockHtml.clear();
        return true;
    }

    /**
     * The trial week the guild payload's running hours belong to.
     *
     * The week the earliest hour in progress started in, so a trial that
     * straddles the Friday 00:00 UTC rollover stays with the week it started
     * in. The start is placed through the clock offset when one is known, and
     * on the server's clock otherwise (seconds out, which no week boundary
     * minds).
     *
     * @param {number} now - Clock
     * @returns {number|null} Week start, ms; null when no hour in progress states a start
     */
    _payloadWeek(now) {
        const held = this.currentTrials;
        if (!held || !Number.isFinite(held.at) || now - held.at > TRIAL_ACTIVE_MS) return null;
        const offset = Number.isFinite(this.serverClockOffsetMs) ? this.serverClockOffsetMs : 0;
        const starts = [held.skilling, held.combat]
            .map((entry) => trialHourStartedAt(entry, offset))
            .filter((start) => Number.isFinite(start));
        return starts.length ? trialWeekStart(Math.min(...starts)) : null;
    }

    /**
     * File the guild payload into the week its trials belong to.
     *
     * This week's record, as a rule. A payload whose hour began in the week
     * before — the last hour of a cycle running past the rollover — is filed
     * into that week's archived tiles instead, so the archive carries the
     * finished result and the new week does not start with last week's trial.
     *
     * @param {Object} record - The week's record
     * @param {number} now - Clock
     * @returns {Object} The record, the same object when nothing was written
     */
    _fileIntoPayloadWeek(record, now) {
        const week = this._payloadWeek(now);
        if (!record || week === null || week === record.weekStart) return this._recordServerTiers(record, now);
        if (week > record.weekStart) return record;
        // The test server's rollover leaves the running cycle on the record (`rollRecordToWeek`), so the record
        // is the cycle the payload's hour belongs to
        if (isTestServer()) return this._recordServerTiers(record, now);

        const history = Array.isArray(record.history) ? record.history : [];
        const index = history.findIndex(
            (cycle) =>
                cycle?.weekStart === week &&
                cycle?.reason === WEEK_ROLLOVER_REASON &&
                !Number.isFinite(cycle?.cycleFrom)
        );
        if (index === -1) return record;
        // The cycle's saved lists ride along, or an unchanged payload reads as a list not yet held
        // and rewrites the record on every message
        const archived = {
            weekStart: week,
            tiles: history[index].tiles || {},
            ...(history[index].scheduled ? { scheduled: history[index].scheduled } : {}),
        };
        const filed = this._recordServerTiers(archived, now);
        if (filed === archived) return record;
        const next = [...history];
        next[index] = {
            ...history[index],
            tiles: filed.tiles,
            ...(filed.scheduled ? { scheduled: filed.scheduled } : {}),
        };
        return { ...record, history: next };
    }

    /**
     * File the guild payload's trials into the record, whatever tab is open.
     *
     * Every other record write is `_render`'s, which returns early unless a
     * trial tab is on screen — so a player who never opened the Trials tab
     * recorded nothing, and a test-server week's earlier cycles were archived
     * as untouched cards. This is the same two steps `_render` takes around its
     * sampling, in the same order (an earlier cycle is put away before the new
     * cycle's tiers are filed, or they would go into the archive with it), run
     * off the payload alone.
     *
     * Nothing is written without a record of this character's own in hand: none
     * is read yet at startup or mid character or guild switch, and the record's
     * guild stamp would then be the departing one's. Those paths call this again once
     * the record is adopted: the load at startup, the arriving character's read
     * and login payload (a switch ends here once the character ids agree), and
     * a finished guild-name adoption. A record naming another guild is left to
     * `_healStaleRecord`, which archives it. Saved only when something changed;
     * the save re-checks the character and guild after its own await.
     *
     * @param {number} [now=Date.now()] - Clock
     * @returns {boolean} Whether the record changed
     */
    _fileServerTrials(now = Date.now()) {
        try {
            // The ids agreeing again is what ends a switch, and nothing else may
            // have asked yet: the arriving character's own record and login
            // payload are often the first things to land
            if (this.awaitingCharacter) this._resolveGuildName();
            if (!this.initialized || this.awaitingCharacter || !this.record || !this.currentTrials) return false;
            // Mid guild adoption the record in hand may be the guild just left
            // while the payload is the one joined; the next message files it
            if (this.adopting) return false;
            if (!config.getSetting('guildTrialsInfo', true)) return false;
            const current = dataManager.getCurrentCharacterId?.() ?? null;
            if (current !== null && this.characterId !== null && String(current) !== String(this.characterId)) {
                return false;
            }
            const provenance = recordProvenance(this.record, { guildId: this._guildId(), guildName: this.guildName });
            if (provenance === 'foreign') return false;
            // The snapshot is filed only into the record of the guild it was sent for
            const recordGuild = {
                guildId: this.record.guildId ?? this._guildId(),
                guildName: this.record.guildName ?? this.guildName,
            };
            if (!snapshotMatchesGuild(this.currentTrials, recordGuild)) return false;

            // The week rolled over with the tab shut: the same roll `_render` makes
            const rolled = this._rollWeek(now);

            const before = this.record;
            // Saves on its own when it archives
            this._archiveEarlierCycles(now);
            const archived = rolled || this.record !== before;
            const filed = this._fileIntoPayloadWeek(this.record, now);
            if (filed === this.record) {
                if (rolled) this._persistRecord();
                return archived;
            }
            this.record = filed;
            this._publishTrialNames();
            this._persistRecord();
            return true;
        } catch (error) {
            console.error('[GuildTrials] Filing the guild payload’s trials failed:', error);
            return false;
        }
    }

    /**
     * Whether the socket says a trial is still running.
     *
     * `false` only on the game's own word: an `end_guild_skilling` for it, its
     * party marked done, or its kind's status out of `in_progress` on a guild
     * payload from within the last hour. Anything less is `null`, not a no.
     *
     * @param {{kind: string, name: string}} record - A tile record
     * @param {number} [now=Date.now()] - Clock
     * @returns {boolean|null} Running, over, or not known
     */
    _trialRunning(record, now = Date.now()) {
        const kind = record?.kind === 'combat' ? 'combat' : 'skilling';
        if (kind === 'skilling' && guildTrialSkilling.endedFor?.(record?.name, now)) return false;

        const held = this.currentTrials;
        const entry = held?.[kind];
        if (!entry || !Number.isFinite(held.at) || now - held.at > TRIAL_ACTIVE_MS) return null;
        if (!entry.inProgress) return false;
        const partyKey = matchTrialHrid(record?.name, Object.keys(entry.trials || {}));
        if (partyKey && entry.trials[partyKey]?.done) return false;
        return true;
    }

    /**
     * Move the record onto the real guild's key, once the guild is known.
     *
     * The key is resolved lazily rather than at startup because at startup it is
     * not knowable: `guildXPTracker` learns the guild name from socket traffic
     * that has not arrived when features initialise, so every session began by
     * writing its samples to `guildTrials_default` and never revisiting the
     * question. Two guilds' worth of an alt's browsing went into the same bucket,
     * and the correctly-keyed record from the last session was never read.
     *
     * Absorbing rather than replacing: whatever is stored under the real name is
     * merged with what this session has already collected under `default`, so no
     * reading is stranded in either direction. The `default` entry is left where
     * it is — it costs nothing, and deleting the only other copy of a record on
     * the strength of a name that has just arrived is not a trade worth making.
     *
     * That absorption is right for `default → a name` and wrong for `one name →
     * another`, which is the same call because the only guard was
     * `name !== this.guildName`. A character who leaves one guild and joins
     * another without reloading took the merge path and wrote the guild they
     * left's tiles under the guild they joined's key — stamped as the new
     * guild, which also defeats the `foreign` provenance check on the next
     * load. A genuine guild change therefore replaces rather than merges.
     *
     * @returns {Promise<void>}
     */
    async _adoptGuildName() {
        const name = this._resolveGuildName();
        if (!name || name === this.guildName || this.adopting) return;

        this.adopting = true;
        const exportToken = guildTrialRecorder.beginGuildAdoption?.();
        let adopted = false;
        try {
            const changing = this.guildName !== null;
            const characterId = this.characterId;
            const stored = await loadTrialRecord(name, Date.now(), characterId, { guildId: this._guildId() });
            // The read is a storage round trip, and `_forgetCharacter` moves
            // `this.characterId` the moment a switch lands. Carrying on merged
            // the departing character's guild record into the arriving
            // character's — and then stamped it with the departing guild's name,
            // which is exactly what the `foreign` provenance check on the next
            // load reads as "own", so nothing downstream ever discards it.
            if (this.characterId !== characterId) return;
            if (changing) {
                // Nothing in hand belongs to the arriving guild. An unreadable
                // read starts the week empty and is flagged, exactly as the
                // arriving-character path does
                this.record = stored ?? emptyRecord(trialWeekStart(Date.now()), { guildId: this._guildId() });
                this.recordUnread = stored === null;
                // Same leak as the character-switch one: the skilling socket
                // cache is keyed by trial name alone, so the guild just left
                // behind can still answer for "Alchemy" on the guild just
                // joined for up to fifteen seconds
                guildTrialSkilling.reset?.();
                // …and the Trial Stats modal cache, keyed the same fragile way
                guildTrialStatsModal.reset?.();
                // …and the guild payload's snapshot, unless it is already the
                // joined guild's: a message with no readable trial data starts
                // the adoption and leaves the left guild's snapshot in hand,
                // which the filing would put into the joined guild's record
                const joined = { guildId: this._guildId(), guildName: name };
                if (!this.currentTrials || !snapshotNamesGuild(this.currentTrials, joined)) {
                    this.currentTrials = null;
                    this.serverTierClears = null;
                    this.socketPhase = null;
                }
                // The sign-up levels carry their own guild; another's are not the arriving guild's
                if (this.signupLevelMap && !snapshotNamesGuild({ guildId: this.signupLevelMap.guildId }, joined)) {
                    this.signupLevelMap = null;
                }
            } else {
                // The name is adopted either way; a record under it that could
                // not be read now is folded in by the next save's re-read
                this._adoptStored(stored);
            }
            this.guildName = name;
            guildTrialRecorder.setGuildName(name);
            guildTrialAbilities.setGuildName?.(name);
            guildTrialDamage.setGuildName?.(name, characterId);
            guildMemberSkills.setGuildName(name).catch(() => {});
            guildLoadoutCapture.setGuildName?.(name)?.catch?.(() => {});
            adopted = true;
            await this._persistRecord();
        } catch (error) {
            console.error('[GuildTrials] Moving the record onto the guild key failed:', error);
        } finally {
            guildTrialRecorder.endGuildAdoption?.(exportToken);
            this.adopting = false;
        }
        // A guild message that arrived during the adoption was not filed (see
        // `_fileServerTrials`); the record is now the guild's own, so it is
        // filed here rather than waiting on the next message
        if (adopted) this._fileServerTrials();
    }

    /**
     * Take a reading and redraw.
     * @param {Element|null} root - The trials content element
     */
    _render(root) {
        try {
            this._rescrubOnGameData();
            if (!root?.isConnected) return;
            if (!config.getSetting('guildTrialsInfo', true)) return;

            const now = Date.now();
            // A week's roll-over is a different ladder; the record for it starts
            // empty and stamped with whose it is, the finished week archived
            if (this._rollWeek(now) && !this._suppressSave) this._persistRecord();

            // Every card on either tab, bar or no bar. A Trials card carries the
            // tier, the points and the sign-ups; the In Progress card carries the
            // reading; `recordTileSample` takes a sample only from the one that
            // has something moving on it, and both write the identity of the same
            // trial under the same key.
            // Positive gate, before anything is read or written. The guild page
            // is one panel with several tabs and the root finder answers for the
            // whole of it, so "a guild panel exists" is not "a trial is on
            // screen" — which is how the payout block came to be drawn over the
            // Overview tab's notice board.
            if (!onTrialTab(root)) {
                this._reapBlocks(null, new Set());
                return;
            }

            // A multi-enemy wave draws one card per enemy under the same name;
            // fold them into a single wave tile so the clear is priced off the
            // whole HP pool rather than one bar (two "Trial Badger"s otherwise
            // collide on their key and the record keeps only one).
            const tiles = mergeWaveTiles(readTrialTiles(root));

            // One recursive text walk of the panel, shared by both readers below:
            // status and personal stats read the same root, and walking it twice
            // was a measurable slice of the per-pass cost on the live tab.
            const panelLines = textLines(root);

            // Where the cycle is decides what the record below even means. Read
            // before anything is folded in, because a stale record must not be
            // sampled into and then archived — the sample would go with it.
            const status = readTrialStatus(root, panelLines);
            this._healStaleRecord(status, tiles, now);
            this._archiveFinishedCycle(status, tiles, now);
            this._archiveEarlierCycles(now);
            // Any card actually running counts, whichever kind the header names
            const anyLive = tiles.some(
                (tile) => this._phaseFor(status, tile, this.record?.tiles?.[tileKey(tile)]) === 'live'
            );
            // The game stating that a trial has ended outranks a card that has not
            // been redrawn yet. `end_guild_battle` and `end_guild_skilling` are
            // the only signals this feature has ever had that are *certain*;
            // everything else is a phase inferred from a header or a badge
            const declaredOver = this._declaredOver(tiles);
            guildTrialRecorder.noteLifecycle?.(declaredOver ? 'completed' : anyLive ? 'live' : status.phase, now);
            // The player's own action stats live in the tab's footer rather than
            // on a card, so they are read once and attached to whichever trial
            // is the live one — the only card that can have produced them
            const personal = readPersonalStats(root, panelLines);
            const live = tiles.find((tile) => tile.readings.length > 0) || null;
            // Whose footer this is. A bar identifies the card outright, but the
            // card does not always have one — between tiers, and once the hour
            // ends, the In Progress card is a name and nothing else — and the
            // stats were then attached to no card at all, which is how a whole
            // trial's Success Rate readings never reached `personalByTier`
            const owner = live || soleTileOfKind(tiles, status.kind);
            // The spectator stream's own reading of the pool, when somebody has
            // the fight view open. Same number as the DOM bar, to the unit, but
            // per tick and with the tier stated rather than inferred
            const watched = this._spectatedPool(now);
            // Held for `_contextRank`, which decides which card the guild report
            // is about — and is asked once per card rather than once per render
            this.watchedPool = watched;
            this.contextRank = 0;
            this._maybeAutoOpenScoreboard(watched);
            // A composite trial (Trial Swarm) draws the In Progress fight view
            // four separately named monster cards — Beetle, Dragonfly, Wasp,
            // Firefly — none of which is a trial name, so `readTrialTiles` finds
            // no card to draw on and the tab stays blank. When a combat fight is
            // being watched and its encounter has no card of its own, stand a
            // tile in, anchored to the monsters area so its panel sits below the
            // fight, and let the watched pool graft onto it as on the Trials tab.
            if (watched?.encounter && !tiles.some((tile) => encounterOfMonster(tile.name) === watched.encounter)) {
                const monstersArea = root.querySelector('[class*="BattlePanel_monstersArea"]');
                const trialName = (guildTrialDamage.breakdown()?.trialNames || []).find(
                    (candidate) => encounterOf(candidate) === watched.encounter
                );
                if (monstersArea && trialName) {
                    tiles.push({
                        element: monstersArea,
                        name: trialName,
                        level: null,
                        tier: null,
                        kind: 'combat',
                        completed: false,
                        readings: [],
                        signups: null,
                        points: null,
                    });
                }
            }

            // Needed inside the sampling loop as well as the drawing one: the
            // work-ladder tier filing wants a participant count
            const counts = participantCounts();
            for (const tile of tiles) {
                const withPersonal = this._withWaveScale(
                    this._withSocketSkilling(
                        this._withSpectatedPool(tile === owner ? { ...tile, personal } : tile, watched),
                        now
                    )
                );
                // A running trial whose cards state nothing is on its first
                // tier, so its readings belong to T1 rather than to no tier at
                // all — which is what the growth fit needs them filed under
                const held = this.record.tiles?.[tileKey(tile)];
                const badge = Number.isFinite(withPersonal.tier) ? withPersonal.tier : held?.tier;
                // Whether the badge has anything banked behind it: an earned
                // badge counts tiers finished, so the pool on screen is one
                // past it; an unearned badge names the tier in progress itself
                const banked =
                    withPersonal.points > 0 ||
                    held?.points > 0 ||
                    Object.values(held?.pointsByTier || {}).some((points) => Number(points) > 0);

                // Which tier a live reading belongs to. The badge counts tiers
                // *finished*, so the pool on screen is the next one along; with
                // no badge yet, a running trial is on its first tier.
                const tilePhase = this._phaseFor(status, withPersonal, held);
                let readingTier = null;
                if (tilePhase === 'live' && withPersonal.readings.length) {
                    // The stream states the tier outright; failing that, the
                    // bar's own target identifies it once the skill's base work
                    // is known — the target moves the moment a tier clears,
                    // where a badge goes stale until the Trials tab is reopened
                    const ladderTier = this._workLadderTier(withPersonal, held, counts);
                    // The stream flowing this render states the tier too, on
                    // the In Progress tab where the card keeps its own bar and
                    // nothing is grafted; a derived tier only fills the gap
                    // — but only when the stream is reading the same bar: at a
                    // tier clear it names T+1 a moment before the DOM bar
                    // leaves T's pool, and filing that pair is a wrong ladder
                    const streamTier =
                        this.watchedPool?.max === withPersonal.readings[0]?.max
                            ? this._liveTierFloor(withPersonal)
                            : null;
                    if (Number.isFinite(withPersonal.socketTier)) readingTier = withPersonal.socketTier;
                    else if (Number.isFinite(withPersonal.spectatedTier)) readingTier = withPersonal.spectatedTier;
                    else if (Number.isFinite(streamTier)) readingTier = streamTier;
                    else if (ladderTier !== null) readingTier = ladderTier;
                    else if (Number.isFinite(badge)) readingTier = badge + (banked ? 1 : 0);
                    else if (this._workBase(withPersonal) === null && !banked && !(held?.tiers || []).length) {
                        // Nothing has ever placed this trial on the ladder —
                        // only then may the first-tier rule file the reading.
                        // With a base or an observation in hand and no match
                        // above, filing T1 would contradict the ladder.
                        readingTier = FIRST_TIER;
                    }
                }

                // Which tier the footer's stats describe, stated rather than
                // left to fall out of the reading's tier. They only ever landed
                // on a *live* card with a bar, so a whole skilling trial's worth
                // of Success Rate readings — the input the success-decline model
                // is built from — went into the flat `personal` and never into
                // `personalByTier`, which stayed empty across two exports.
                //
                // A footer read while a tier is filling belongs to that tier; one
                // read after it clears, or on a completed card, belongs to the
                // tier the card has just banked.
                const personalTier =
                    // The socket states the tier its own figures describe
                    (Number.isFinite(withPersonal.socketTier) ? withPersonal.socketTier : null) ??
                    readingTier ??
                    (Number.isFinite(badge) ? Math.max(FIRST_TIER, badge) : null) ??
                    held?.tier ??
                    null;

                const sampled = { ...withPersonal };
                if (readingTier !== null) sampled.readingTier = readingTier;
                if (Number.isFinite(personalTier)) sampled.personalTier = personalTier;

                this.record = recordTileSample(this.record, sampled, now, this.characterId);
            }
            // Every trial the guild payload states, on screen or not — a mates'
            // trial has no card on the In Progress tab, and its clears arrived
            // while the panel was shut
            this.record = this._fileIntoPayloadWeek(this.record, now);
            // Persisted at the sampling cadence, never the render cadence: the
            // observer fires on every React burst and this used to write the
            // full record — hundreds of samples per tile — to IndexedDB on
            // each one. Five seconds of samples is the most a crash can lose,
            // which is the sampling interval's own promise anyway.
            if (tiles.length && !this._suppressSave && now - this.lastRecordSaveAt >= SAMPLE_MS) {
                this.lastRecordSaveAt = now;
                this._saveSampled(now);
            }

            // A live reading on a real trial card is evidence a trial is running,
            // and the panel is only allowed to *veto* it. Requiring the header to
            // say "In Progress" as well meant auto-record never armed: the
            // header is on the Trials tab and the readings are on the In
            // Progress one, so the two conditions were rarely true at once.
            //
            // What made that requirement necessary in the first place — a guild
            // XP bar read as a trial card on the Overview tab — is closed twice
            // over now, by `isTrialName` matching a card's whole name and by
            // `onTrialTab` refusing a tab that is legibly something else.
            const livePhase = live ? this._phaseFor(status, live, this.record?.tiles?.[tileKey(live)]) : null;
            if (live && livePhase !== 'scheduled' && livePhase !== 'completed') {
                guildTrialRecorder.noteActivity('tab-reading', now);
            }
            // A fresh tick off the spectator stream is the strongest evidence a
            // trial is running that this feature has ever had — the fight itself
            // is on the wire — and it arrives on the tab where the game draws no
            // bar for the tab-reading rule to find
            if (watched) guildTrialRecorder.noteActivity('trial-stream', now);

            this._noteLifecycle(status, tiles, now);

            // Which encounters count as a trial fight this week. Pushed rather
            // than pulled so the damage module never imports this one
            this._publishTrialNames();

            // Asked again on every render rather than once at startup: the guild
            // name arrives on socket traffic, which is usually later than this
            // feature's initialisation. Not awaited — the drawing below does not
            // depend on which key the record is stored under, and a render that
            // waited on storage would drop a frame of the tab every time.
            this._adoptGuildName().catch(() => {});

            // Nothing is removed up front. A redraw that tears its own output
            // out of the page and puts it back re-lays the panel out, and the
            // browser answers by putting the scroll back at the top — every five
            // seconds, which is what the reported "keeps scrolling to the top"
            // is. Blocks are matched by key and updated in place instead, and
            // only a block whose trial has gone is removed. See `_placeBlock`.
            const drawn = new Set();
            const timeLeftMs = this._timeLeftMs(root);
            const bonuses = this._payoutBonuses();

            // One analysis per (tile, phase) per pass. The payout loop below
            // used to re-derive the very same figures from the very same
            // record — and an analysis walks up to 800 samples, so every tick
            // and every observer burst paid for the whole arithmetic twice.
            const analyses = new Map();
            const analysisFor = (key, record, participants, phase) => {
                const liveTierFloor = this._liveTierFloor(record);
                const cacheKey = `${key}|${phase ?? ''}|${participants}|${liveTierFloor ?? ''}`;
                if (!analyses.has(cacheKey)) {
                    analyses.set(
                        cacheKey,
                        analyseTrial(record, {
                            participants,
                            timeLeftMs,
                            buildersHallBonus: bonuses.buildersHall.bonus,
                            phase,
                            workBase: this._workBase(record),
                            liveTierFloor,
                            characterId: this.characterId,
                            now,
                            waveCount: record?.kind === 'combat' ? this._waveCount(record.name) : null,
                        })
                    );
                }
                return analyses.get(cacheKey);
            };

            if (!tiles.length) {
                // No cards — but the readings did not stop being true when the
                // game tore the DOM that carried them down. The record still
                // holds the finished trial's final figures, so they are drawn
                // from it, plainly marked as finished, until the next trial has
                // cards of its own (the normal path below draws then) or the
                // record empties — a week roll-over, or `_healStaleRecord`
                // archiving when the next cycle reads Scheduled. Render-only:
                // the sampling loop above saw no tiles, so nothing was written.
                if (this._renderLastTrial(root, counts, analysisFor, now)) drawn.add('last-trial');
                if (this._renderPayout(root, this._payoutTrials(status, counts, analysisFor, now), null, bonuses)) {
                    drawn.add('payout');
                }
                // The archive still has last cycles' figures to show — a trial
                // tab between weeks is exactly when they are asked for
                if (this._renderTrialHistory(root, now, bonuses)) drawn.add('trial-history');
                this._reapBlocks(root, drawn);
                return;
            }

            // Once a pass: every card's "Past tiers" line is read off it. The block below adds the running
            // cycle's finished trials; a card's "Past tiers" stays on finished cycles
            const storedResults = trialResultsOf(this.record);
            const pastTiers = this._trialHistory(now, bonuses, { results: storedResults });
            for (const tile of tiles) {
                const record = this.record.tiles[tileKey(tile)];
                if (!record) continue;

                // The card's own "1/28 signed up" beats the socket count where
                // it exists: it is the number the game is showing the player,
                // and it needs no name-to-hrid match to be believed
                const hrid = matchTrialHrid(tile.name, Object.keys(counts));
                const participants = record.signups?.signed ?? (hrid ? counts[hrid] : 0);
                const tilePhase = this._phaseFor(status, tile, record);
                const analysis = analysisFor(tileKey(tile), record, participants, tilePhase);
                this._learnWorkBase(tile, record, analysis, participants, now);

                // The guild's own fill rate on a trial nobody here joined,
                // measured from when its tiers banked — stated by the guild
                // payload, or watched on the badge — the only honest signal
                // such a card gives. See
                // `guild-trial-tier-timing.js` for why the stated points are
                // not one.
                // Not for a scheduled trial: its record still holds the last
                // cycle's clears, and the card owes a fresh tier-1 hour.
                const timing =
                    tilePhase === 'scheduled'
                        ? null
                        : tierTimingForecast(record, {
                              kind: analysis.kind,
                              participants,
                              workBase: this._timingBase(tile),
                              // The page's countdown, else this party's own
                              // deadline from the guild payload
                              timeLeftMs: timeLeftMs ?? this._trialBudgetMs(analysis.kind, now, tile.name),
                              now,
                              bankedTiers: analysis.tiersClearedSoFar,
                              windowed: isTestServer(),
                          });

                // What the card itself is labelled with, published on the tile
                // so the tab-wide badge injector can read it: past the level
                // cap the level no longer identifies the tier and the banked
                // count is the better number.
                // Written only on a change: an attribute set to the value it already holds still queues a
                // mutation record for every observer of the game's card, every pass
                const bankedText = String(analysis.tiersClearedSoFar ?? 0);
                if (tile.element?.dataset && tile.element.dataset.mwiTrialBanked !== bankedText) {
                    tile.element.dataset.mwiTrialBanked = bankedText;
                }
                this._badgeTile(tile, analysis);

                const key = `tile:${tileKey(tile)}`;
                drawn.add(key);
                // In the live fight the block is a grid item beside the bosses,
                // so it takes a boss card's width rather than a panel's. The
                // sizing has to be part of the base style: `_placeBlock`
                // reapplies the stored `cssText` on every later render, which
                // wipes anything set on the element at placement time.
                const fightGrid = fightMonsterGrid(tile.element);
                const inSkillingRow = !!tile.element?.closest?.('[class*="SkillingInstancePanel_challengeArea"]');
                // A skilling card sits over its readout in the challenge column, and the combat bosses sit over
                // theirs in the fight grid: either way the readout is a full-width block of rows
                const stackedReadout = inSkillingRow || !!fightGrid;
                const phoneFight = !!fightGrid && phoneFightLayout(fightGrid);
                const narrowRow = inSkillingRow
                    ? skillingRowNarrow(tile.element)
                    : !!fightGrid && fightAreaNarrow(fightGrid);
                // Keep the phone reshaping in step with the width on every pass (a new ability count, a remount)
                if (fightGrid && phoneFight) applyPhoneFight(fightGrid);
                else if (fightGrid) restorePhoneFight(root);
                this._placeBlock(root, key, {
                    // The card the block belongs beside, for the re-anchoring
                    // check below — the game tears cards down and remounts
                    // them at wave boundaries
                    anchored: (block) => blockNearAnchor(block, tile.element, root),
                    // Scoped to this tile's encounter: one measurement must
                    // not dress every combat card
                    html: ((markup) => (stackedReadout ? compactTrialHtml(markup, !narrowRow || phoneFight) : markup))(
                        renderTrialBlock(analysis, participants, breakdownFor(tile.name), {
                            participating: ownParticipation(tile.name),
                            phase: tilePhase,
                            startsInMs: status?.startsInMs ?? null,
                            forecast: this._forecast(tile, analysis, participants, tilePhase, timing),
                            looseForecast: timing,
                            deadlineMs: this._trialBudgetMs(tile.kind, now, tile.name),
                            pastRow: historyRowFor(pastTiers, tile.name),
                        })
                    ),
                    // A skilling or combat readout sits under its card or bosses: three columns when the room is
                    // wide, one when it is narrow. The layout is in the style, because `_placeBlock` reapplies this
                    // cssText every pass; a width change or a new boss count then needs no re-placement. In the
                    // fight grid it spans every column on a row of its own
                    style: stackedReadout
                        ? 'position:static; box-sizing:border-box; flex:none; width:100%; max-width:100%; ' +
                          'min-width:0; align-self:stretch; clear:none; margin:4px 0 0; ' +
                          'background:rgba(0,0,0,0.25); border-radius:6px; font-size:11px; line-height:1.3;' +
                          (fightGrid && !phoneFight ? 'grid-column:1 / -1; grid-row:auto; justify-self:stretch;' : '') +
                          (phoneFight
                              ? 'display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); column-gap:14px; ' +
                                'row-gap:0; padding:3px 8px; margin:2px 0;'
                              : narrowRow
                                ? 'display:block; padding:3px 8px;'
                                : 'display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); column-gap:24px; ' +
                                  'padding:4px 12px;')
                        : 'position:static; display:block; box-sizing:border-box; clear:both; ' +
                          'min-width:min(260px, 100%); max-width:520px; margin:6px 0 8px; padding:6px 10px; ' +
                          'background:rgba(0,0,0,0.25); border-radius:6px; font-size:11px; line-height:1.6;',
                    place: (block) => placeTrialBlock(root, tile.element, block, tile.name),
                });
            }

            // The payout is the *week's*, not this tab's. Summed from the record,
            // which keeps every trial's stated points whichever tab was open when
            // they were read — the two tabs were otherwise drawing the same
            // "Trial payout" title over different totals, because each summed
            // only the cards it could see.
            const trialsForPayout = this._payoutTrials(status, counts, analysisFor, now);

            if (this._renderPayout(root, trialsForPayout, tiles[0]?.element || null, bonuses)) {
                drawn.add('payout');
            }
            if (
                this._renderTrialHistory(
                    root,
                    now,
                    bonuses,
                    this._trialHistory(now, bonuses, { live: true, results: storedResults })
                )
            )
                drawn.add('trial-history');
            this._reapBlocks(root, drawn);
        } catch (error) {
            console.error('[GuildTrials] Drawing the trial panel failed:', error);
        }
    }

    /**
     * Every trial of the week, as the payout block wants them.
     *
     * From the record rather than from the cards on screen. The In Progress tab
     * shows one running pool and the Trials tab shows all the setup cards, so a
     * payout summed from what is visible said two different things under the
     * same title depending on which tab the reader was on — "banked 2,714" on
     * one and "banked 472" on the other, at the same moment. The record holds
     * every tile's stated points regardless of which tab was open when they were
     * read, which is exactly the sum wanted.
     *
     * @param {Object} status - From `readTrialStatus`
     * @param {Object} counts - Sign-ups per trial hrid
     * @param {Function} analysisFor - The render pass's shared, memoised analyser
     * @param {number} [now=Date.now()] - Clock
     * @returns {Array<Object>} One entry per trial the record knows
     */
    _payoutTrials(status, counts, analysisFor, now = Date.now()) {
        const trials = [];

        for (const [key, record] of Object.entries(this.record?.tiles || {})) {
            if (!record?.name) continue;

            const hrid = matchTrialHrid(record.name, Object.keys(counts));
            const participants = record.signups?.signed ?? (hrid ? counts[hrid] : 0);
            const phase = this._phaseFor(status, record);
            const analysis = analysisFor(key, record, participants, phase);
            // The pace walks the one clock on the page, which is the running
            // trial's. A trial that is not the one running — the skilling hour
            // over while the combat clock counts down, its record never marked
            // completed because its card was not on screen when it ended — was
            // paced on the other trial's hour and paid for tiers it cannot reach.
            // The page stating live outranks the payload, which may be a login
            // snapshot from just before the start; the payload only vetoes when
            // the page says nothing either way
            const running =
                phase === 'live' ||
                !(phase === 'completed' || phase === 'scheduled' || this._trialRunning(record) === false);
            const pace = running ? analysis.pace : null;
            // A trial with no bar to walk — the mates' trials, whose points pay
            // every member the same as the reader's own — is paced from its tier
            // clears instead, as its card's Expected row is
            //
            // Its clock is the page's countdown, else the party's own deadline
            // from the guild payload. With neither, the walk stops at the banked
            // tier, which is "no clock", not a projection of no more tiers.
            const walked =
                running && !pace
                    ? tierTimingForecast(record, {
                          kind: analysis.kind,
                          participants,
                          timeLeftMs: analysis.timeLeftMs ?? this._trialBudgetMs(analysis.kind, now, record.name),
                          now,
                          bankedTiers: analysis.tiersClearedSoFar,
                          windowed: isTestServer(),
                      })
                    : null;
            const timing = walked?.limitedBy === 'no-clock' ? null : tierTimingAsForecast(walked);

            // The pace is a range of tiers when its rule says so, and the money
            // derived from it must not read as surer than the tiers are. A pace
            // that is too early to state spans from what is banked to the flat
            // walk, the most it could be. The banked figures are real and never widen.
            const paceSpan = pace ? analysis.paceRange : (timing?.range ?? null);
            const projectedRange = !paceSpan
                ? null
                : paceSpan.early
                  ? { low: analysis.tiersClearedSoFar, high: paceSpan.point }
                  : { low: paceSpan.low, high: paceSpan.high };

            trials.push({
                name: record.name,
                type: record.kind,
                banked: analysis.tiersClearedSoFar,
                projectedRange: projectedRange && projectedRange.high > projectedRange.low ? projectedRange : null,
                projected: pace?.tiersCleared ?? timing?.tiersCleared ?? analysis.tiersClearedSoFar,
                // How far into the tier beyond `projected` the forecast reaches by
                // the hour's end, 0..1; that leftover progress pays out.
                partialFraction: pace?.partialFraction ?? timing?.partialFraction ?? 0,
                tierKnown: analysis.tierKnown,
                points: analysis.points,
                pointsByTier: analysis.pointsByTier,
            });
        }

        return trials;
    }

    /**
     * Where the cycle is *for one kind of trial*.
     *
     * A cycle runs the skilling hour and then the combat one, and the header
     * says which it is talking about — "Skilling Trial - In Progress". Applying
     * that phase to every card meant the Trial Chameleon card rendered live rows
     * during the skilling hour: "Rate: measuring…", "Banked: nothing yet — tier
     * 1 in progress", for a trial that had not started.
     *
     * A card of the kind the header names takes the header's phase. A card of
     * the other kind is waiting, unless it has evidence of its own — its own bar
     * moving is worth more than a header about its sibling.
     *
     * @param {Object} status - From `readTrialStatus`
     * @param {Object} tile - The card
     * @returns {string|null} The phase this card is in
     */
    _phaseFor(status, tile, record = null) {
        // The card's own "Completed" badge outranks everything. It is the game
        // stating the outcome of *this* trial, where the header is about
        // whichever one is running now — so after the skilling hour a finished
        // Foraging card kept rendering "Fill rate 52 work/s / Tier clears in
        // 3m" under a header reading "Combat Trial - In Progress". A finished
        // trial shows results, and neither a live set nor a waiting one.
        if (tile?.completed || record?.completed) return 'completed';

        const phase = status?.phase || null;
        // No status header at all is the everyday state of the In Progress tab
        // — the header lives on the Trials tab — and treating it as no phase
        // starved everything downstream that asks "is this live": the
        // first-tier rule never fired, and a live pool's readings were filed
        // under the record's stale badge instead of the tier being fought. A
        // bar on a card that nothing has declared over is a trial running.
        if (!phase) return tile?.readings?.length ? 'live' : null;
        // A header that does not name a kind is the old, single-trial case
        if (!status.kind || status.kind === tile.kind) return phase;

        // The other kind, not yet finished. Its own readings are the only thing
        // that can say it is running while the header is about its sibling
        if (tile.readings?.length) return 'live';
        return 'scheduled';
    }

    /**
     * What tier this trial should reach, with where the number came from.
     *
     * @param {Object} tile - The card
     * @param {Object} analysis - From `analyseTrial`
     * @param {number} participants - Members signed up
     * @returns {Object|null} The forecast
     */
    /**
     * Put the "T17" marker beside the card's own "Lv.260".
     *
     * The tab-wide observer in `guild-credit-value.js` badges every tile
     * summary it sees; this runs on the cards the trials feature is already
     * drawing beside, so the marker arrives with the block rather than waiting
     * for the next mutation — and it carries the banked count, which is what
     * the level cannot say once the level has capped at Lv.300.
     *
     * Idempotent by construction: `renderTierBadge` rewrites the badge already
     * on the line rather than appending a second one, so a card the game
     * re-renders keeps exactly one.
     *
     * @param {Object} tile - The card
     * @param {Object} analysis - From `analyseTrial`
     */
    _badgeTile(tile, analysis) {
        try {
            const element = tile?.element;
            if (!element?.querySelector) return;

            const holdsLevel = (node) => LEVEL_LINE_RE.test(node?.textContent || '');
            const summary =
                element.querySelector('[class*="GuildPanel_tileSummary"]') ||
                [...(element.querySelectorAll('*') || [])].find(
                    (node) => holdsLevel(node) && ![...node.children].some(holdsLevel)
                );
            if (!summary) return;
            renderTierBadge(summary, { bankedTiers: analysis?.tiersClearedSoFar ?? null });
        } catch (error) {
            console.error('[GuildTrials] Badging a tile with its tier failed:', error);
        }
    }

    _forecast(tile, analysis, participants, phase = null, timing = null) {
        try {
            // Scoped exactly as the block is: a Hedgehog forecast must not run
            // on the Chameleon fight's measured DPS
            const breakdown = breakdownFor(tile.name, guildTrialDamage.breakdown?.());
            // The card's own bar first: it covers everybody in the trial, where
            // the attributed figure covers only the fights this client was in
            const measuredDps =
                analysis.kind === 'combat' && Number.isFinite(analysis.rate)
                    ? analysis.rate * 1000
                    : (breakdown?.measured && breakdown.partyDps) || null;

            // Before the start nothing is measured, so the estimate is the party's captured loadouts — and the
            // party is whoever has signed up for THIS trial this week. Every captured loadout (last week's
            // fighters included) forecast a trial nobody had joined yet, and the same party for each trial.
            let loadouts = guildLoadoutCapture.seen?.() || [];
            if (phase === 'scheduled') {
                const signed = new Set(signedUpMembers(tile.name).map((name) => name.toLowerCase()));
                loadouts = loadouts.filter((entry) => signed.has(String(entry?.name || '').toLowerCase()));
            } else {
                // A live (or ended) estimate: a captured fighter known to be on another trial is not in this
                // one. A member with no sign-up on record stays counted, as before
                const elsewhere = signedUpElsewhere(tile.name, analysis.kind ?? null);
                if (elsewhere.size) {
                    loadouts = loadouts.filter((entry) => !elsewhere.has(String(entry?.name || '').toLowerCase()));
                }
            }
            const forecast = forecastTrial({
                analysis,
                clientData: dataManager.getInitClientData?.() || null,
                name: tile.name,
                participants,
                loadouts,
                measuredDps,
                // A scheduled trial forecasts from tier 1 with the whole hour
                scheduled: phase === 'scheduled',
            });
            // A trial nobody here joined never streams a bar, so the skilling
            // branch of `forecastTrial` can only ever answer "not projectable"
            // for it — which is why the maintainer's Milking and Woodcutting
            // cards had no expected tier while the joined Alchemy card did.
            // Tier-clear timing is what those cards *can* be projected from,
            // and it stands in wherever it has something to say.
            //
            // A combat forecast with no measured damage is a guess from captured
            // loadouts; beside a walk timed from the guild's own clears it was a
            // second, contradicting verdict ("7 tiers → T7" over "~14 more tiers")
            // on a trial only mates joined. The measured clears win.
            if (
                (!forecast || forecast.tier === null || forecast.source !== 'measured') &&
                timing &&
                phase !== 'scheduled'
            ) {
                const fromTiming = tierTimingAsForecast(timing);
                if (fromTiming) return fromTiming;
            }
            // Pushed to the per-player panel, which draws the same conclusion
            // beside the split rather than working it out a second time
            const rank = analysis.kind === 'combat' ? this._contextRank(tile, analysis) : 0;
            if (rank > 0 && rank >= this.contextRank) {
                this.contextRank = rank;
                this.lastForecast = forecast;
                guildTrialScoreboard.noteForecast?.(forecast);
                // What the guild-shareable report needs and cannot work out for
                // itself: which trial this is, what it banked, and how far into
                // the tier it was fighting the hour left it
                guildTrialScoreboard.noteContext?.({
                    trialName: tile.name,
                    tier: analysis.tier,
                    tiersCleared: analysis.tiersClearedSoFar,
                    // Who the estimated split has to account for. Nobody is
                    // dropped for having no captured build; they are listed
                    members: signedUpMembers(tile.name),
                    shortfall: {
                        remaining: analysis.remaining,
                        total: analysis.total,
                        unit: analysis.kind === 'combat' ? 'HP' : 'work',
                    },
                    // The archived cycles, already summarised, so the report's
                    // "Past weeks:" tail needs neither the record nor the store
                    pastWeeks: this._pastWeekSummaries(Date.now()),
                    // …and each trial's tier across them, for its "Trial history:" tail
                    trialHistory: this._trialHistory(Date.now()).rows.map(
                        (row) => `${row.name}: ${trialHistoryCells(row)}`
                    ),
                });
            }
            return forecast;
        } catch (error) {
            console.error('[GuildTrials] Forecasting the trial failed:', error);
            return null;
        }
    }

    /**
     * Throw away a record the page itself contradicts.
     *
     * The reported failure, after the storage keys were fixed: the poisoned copy
     * was already on disk and under the *new* guild's own key, so nothing about
     * provenance or keying could reach it. The page could, though — it was
     * saying "Scheduled", "0 pts" on every card and "1/22 signed up" while the
     * block above it claimed 2,880 points and five banked tiers.
     *
     * That contradiction is the signal. A cycle the game calls **scheduled**, on
     * a tab whose cards state nothing at all, cannot also be a cycle with tiers
     * banked in it — so whatever the record holds belongs to a finished cycle
     * and is archived. The same is done for a record whose provenance names
     * another guild, which is the case this can catch on its own.
     *
     * Deliberately not "delete anything that disagrees": a live trial routinely
     * has cards showing 0 pts before the first tier clears, which is why the
     * scheduled phase is required as well.
     *
     * @param {Object} status - From `readTrialStatus`
     * @param {Array<Object>} tiles - This pass's cards
     * @param {number} now - Clock
     */
    _healStaleRecord(status, tiles, now) {
        if (!this.record) return;

        const held = Object.values(this.record.tiles || {});
        if (!held.length) return;

        const provenance = recordProvenance(this.record, {
            guildId: this._guildId(),
            guildName: this.guildName,
        });
        if (provenance === 'foreign') {
            // What stands afterwards is this guild's own record: left naming the guild put away, it read as
            // foreign again (its next samples archived as that guild's) and every save judged the stored copy
            // of this guild's own week against the wrong name
            this.record = {
                ...archiveCycle(this.record, FOREIGN_CYCLE_REASON, now, {
                    accuracy: guildTrialDamage.accuracySummary?.({ trace: guildTrialTrace.status?.() ?? null }) || null,
                }),
                guildId: this._guildId() ?? null,
                guildName: this.guildName ?? null,
            };
            this.blockHtml.clear();
            return;
        }

        // The game says the next cycle has not started; the record says a cycle
        // is under way. The game is describing what is on screen
        const scheduled = status?.phase === 'scheduled';
        const cardsStateNothing =
            tiles.length > 0 && tiles.every((tile) => !tile.readings.length && !(tile.points > 0));
        const recordClaimsProgress = held.some(
            (tile) =>
                tile.samples?.length || tile.tier || tile.serverTier || Object.keys(tile.pointsByTier || {}).length
        );
        // …except that "Scheduled" is also what the header says for the rest of
        // the trial week once this week's cycle has finished: the week runs from
        // Friday 00:00 UTC, the cycle is held on one day of it, and after its
        // combat trial ends the cards are zeroed and the next cycle is scheduled.
        // A record stamped as this guild's, for this week (a record of any other
        // week never reaches here — `_render` starts that one empty), holding
        // progress, is that finished cycle — the one the "Last trial" block is
        // drawn from — and not a stale copy. Archiving it threw the week away
        // mid-week, reset the damage module before the game's totals had been
        // fetched, and, as the zeroed cards were sampled back into the same
        // week's record and archived again on later passes, filled the history
        // with empty copies of this week. A countdown reaching into a later week
        // says the same of a record with no provenance stamp.
        const nextStartsAt = Number.isFinite(status?.startsInMs) ? now + status.startsInMs : null;
        const nextCycleLaterWeek =
            nextStartsAt !== null && trialWeekStart(nextStartsAt) > (this.record.weekStart ?? trialWeekStart(now));
        const finishedThisWeek = provenance === 'own' || nextCycleLaterWeek;

        if (scheduled && cardsStateNothing && recordClaimsProgress && !finishedThisWeek) {
            console.warn('[GuildTrials] Archiving a finished cycle: the panel says the next one is scheduled');
            // Summarized before the reset below: `storedStats` outlives a reset
            // by design, but the week-guarded blob behind it is discarded the
            // moment the ladder rolls, so the archive is the last chance to
            // keep this cycle's attribution accuracy
            const basis = this.record;
            this.record = archiveCycle(this.record, 'a new cycle is scheduled', now, {
                accuracy: guildTrialDamage.accuracySummary?.({ trace: guildTrialTrace.status?.() ?? null }) || null,
            });
            this.blockHtml.clear();
            guildTrialDamage.reset?.();
            // The one write meant to lose tiles — they have just been archived,
            // and a merge would bring the stored copies back to life. Only what
            // the record held: a stored copy with more (a pull) is merged instead
            this._persistRecord({ overwrite: true, basis });
        }
    }

    /**
     * On the test server, archive a finished cycle once the game posts the next one's schedule.
     *
     * The test server posts the next cycle's trial list (the header "Scheduled", every card "0 pts") hours
     * before that cycle starts, and {@link _archiveEarlierCycles} cuts only at the start. Until then the
     * finished cycle stayed on the record and out of the history, and a trial that runs again had its new
     * card read onto the old tile: the old banked tier and "finished" drawn over the new "0 pts".
     *
     * Archived once, when all of these hold:
     * - the header says the next cycle is scheduled, and every card on the tab is a fresh one: no bar, not
     *   completed, no points;
     * - the record holds a result: a tile with points, a stated tier, a bar sample, or finished. A record of
     *   zeroed cards (the next cycle's, read after this archive) holds none, so this runs once;
     * - nothing of the cycle still runs: the payload has no kind in progress, no tile's party is stated
     *   running, and every tile with a result is finished or the cycle's two hours are over.
     *
     * The key is the one {@link archiveEarlierCycles} gives the same cycle when the next starts (see
     * `archiveFinishedCycle`), the cycle's own start a day on ({@link _nextCycleStart}). With no such start
     * known it waits for the next start, as before. Live is left
     * as it was: one cycle a week, closed by the weekly rollover.
     *
     * @param {Object} status - From `readTrialStatus`
     * @param {Array<Object>} tiles - This pass's cards
     * @param {number} now - Clock
     * @returns {boolean} Whether a cycle was archived
     */
    _archiveFinishedCycle(status, tiles, now) {
        try {
            if (!isTestServer() || !this.record || status?.phase !== 'scheduled') return false;
            const held = Object.values(this.record.tiles || {});
            if (!held.length || !tiles.length) return false;
            // Another guild's record is `_healStaleRecord`'s to put away
            const provenance = recordProvenance(this.record, { guildId: this._guildId(), guildName: this.guildName });
            if (provenance === 'foreign') return false;

            // Every card is the next cycle's, stating nothing yet
            if (tiles.some((tile) => tile.readings?.length || tile.completed || tile.points > 0)) return false;

            // A card's tier alone is not one: a scheduled card's level derives a tier with nothing banked
            const hasResult = (tile) =>
                Boolean(tile?.completed) ||
                Boolean(tile?.serverDone) ||
                tile?.serverTier > 0 ||
                tile?.points > 0 ||
                (tile?.samples || []).length > 0;
            const results = held.filter(hasResult);
            if (!results.length) return false;

            // Nothing of the cycle still running, on the payload's word or the record's
            const payload = this.currentTrials;
            const fresh = payload && Number.isFinite(payload.at) && now - payload.at <= TRIAL_ACTIVE_MS;
            if (fresh && ['skilling', 'combat'].some((kind) => payload[kind]?.inProgress && !payload[kind]?.allDone)) {
                return false;
            }
            if (held.some((tile) => this._trialRunning(tile, now) === true)) return false;
            const cycleStart = Number.isFinite(this.record.cycleStart) ? this.record.cycleStart : null;
            const hoursOver = cycleStart !== null && now >= cycleStart + 2 * TRIAL_ACTIVE_MS + 60_000;
            if (!hoursOver && !results.every((tile) => tile.completed || tile.serverDone)) return false;

            const nextStart = this._nextCycleStart(status, cycleStart, now);
            if (nextStart === null) return false;

            const next = archiveFinishedCycle(this.record, nextStart, {
                at: now,
                accuracy: guildTrialDamage.accuracySummary?.({ trace: guildTrialTrace.status?.() ?? null }) || null,
            });
            if (next === this.record) return false;
            console.warn('[GuildTrials] Archiving a finished cycle: the game has posted the next one');
            const basis = this.record;
            this.record = next;
            this.cycleStartMs = Number.isFinite(next.cycleStart) ? next.cycleStart : null;
            this.blockHtml.clear();
            // The one write meant to lose tiles, as in `_archiveEarlierCycles`: a merge would bring them back
            this._persistRecord({ overwrite: true, basis });
            return true;
        } catch (error) {
            console.error('[GuildTrials] Archiving a finished cycle failed:', error);
            return false;
        }
    }

    /**
     * When the scheduled cycle starts, to the minute.
     *
     * The finished cycle's own start a day on is the boundary the payload will state when the next one
     * starts, so it is taken when the header's countdown agrees with it (within a few minutes) or the header
     * states none. With no cycle start (synced copies carry it), or a countdown that disagrees (the trial
     * time moved), nothing is taken and the cycle waits for the next start, as before.
     *
     * @param {Object} status - From `readTrialStatus`
     * @param {number|null} cycleStart - The finished cycle's start, client ms
     * @param {number} now - Clock
     * @returns {number|null} Client ms; null when not known, or the start is not ahead
     */
    _nextCycleStart(status, cycleStart, now) {
        const minute = 60_000;
        if (cycleStart === null) return null;
        const byDay = Math.round((cycleStart + 24 * 3_600_000) / minute) * minute;
        // The countdown only confirms: its rounding is not known, and a key a minute off the one the next
        // start gives would file the cycle twice, where waiting for that start only files it late
        if (Number.isFinite(status?.startsInMs) && Math.abs(now + status.startsInMs - byDay) > 5 * minute) return null;
        return byDay > now ? byDay : null;
    }

    /**
     * On the test server, put away what an earlier cycle of this week left on the record.
     *
     * The test server runs several cycles in one trial week and the record is the
     * week's, so a card carried the last cycle's `completed`, points, samples and
     * clears. The guild payload states when the running hour started, and every
     * tile stamped before it is archived ({@link archiveEarlierCycles}). Live runs
     * one cycle a week, where `_healStaleRecord` already closes it, and is left
     * exactly as it was.
     *
     * Runs before this pass samples the cards, or a sample of the new cycle
     * would go into the archive with the old one.
     *
     * @param {number} now - Clock
     */
    _archiveEarlierCycles(now) {
        try {
            if (!isTestServer() || !this.record) return;
            const held = this.currentTrials;
            if (!held || !Number.isFinite(held.at) || now - held.at > TRIAL_ACTIVE_MS) return;

            const skillingStart = trialHourStartedAt(held.skilling, this.serverClockOffsetMs);
            if (Number.isFinite(skillingStart)) this.cycleStartMs = skillingStart;

            // Kept on the record as well as in memory: a reload during the combat
            // hour has no skilling start to observe, and without the boundary the
            // skilling hour's combat-card samples are filed as an earlier cycle.
            // Re-stamped only when it moves by more than the offset's drift, so
            // the record is not rewritten on every pass
            const remembered = this.cycleStartMs ?? this.record.cycleStart ?? null;
            const drifted =
                Number.isFinite(skillingStart) &&
                (!Number.isFinite(this.record.cycleStart) || Math.abs(this.record.cycleStart - skillingStart) > 60_000);
            const base = drifted ? { ...this.record, cycleStart: skillingStart, cycleStartAt: now } : this.record;

            const next = archiveEarlierCycles(base, held, {
                offset: this.serverClockOffsetMs,
                cycleStart: remembered,
                at: now,
                // The last point the damage module's summary still describes the
                // cycle being archived: the next cycle's stats replace it
                accuracy: guildTrialDamage.accuracySummary?.({ trace: guildTrialTrace.status?.() ?? null }) || null,
            });
            if (next === this.record) return;
            // Only the boundary moved, or a list nothing was archived with was dropped: an ordinary
            // merging save. The overwrite below is for the write that puts tiles away
            if (next === base || (next.tiles === base.tiles && next.history === base.history)) {
                this.record = next;
                this._persistRecord();
                return;
            }
            this.record = next;
            this.blockHtml.clear();
            // The one write meant to lose tiles, as in `_healStaleRecord`: a
            // merge would bring the stored copies back
            this._persistRecord({ overwrite: true, basis: base });
        } catch (error) {
            console.error('[GuildTrials] Archiving an earlier cycle failed:', error);
        }
    }

    /**
     * Tell the recorder and the alerts where the cycle is.
     * @param {Object} status - From `readTrialStatus`
     * @param {Array<Object>} tiles - This pass's cards
     * @param {number} now - Clock
     */
    _noteLifecycle(status, tiles, now) {
        // The page first, always. `socketPhase` fills in only where the tab said
        // nothing at all — a trial that started while the guild panel was shut
        // is a real transition and the only place it can be seen is the wire.
        // It never overrides: a stale parse must not un-say what is on screen.
        const phase = status?.phase || this.socketPhase || null;
        const previous = this.phase;
        if (phase && phase !== this.phase) this.phase = phase;

        // A trial going live is the one deterministic start the capture session
        // has: without it the session began at whichever capture happened to be
        // first and expired sixty-five minutes after *that*, which is a clock
        // that can run out in the middle of the next trial. Only a transition
        // counts — a page opened onto a trial already running has `previous`
        // null and must keep the session it just restored, which is this
        // trial's. `noteTrialStart` debounces the rest.
        if (phase === 'live' && previous && previous !== 'live') {
            guildTrialAbilities.noteTrialStart?.(now);
        }

        guildTrialAlerts.noteTrialStatus?.({
            phase,
            startsInMs: status?.startsInMs ?? null,
            trials: tiles.map((tile) => tile.name),
            at: now,
        });
    }

    /** @returns {string|null} The guild's id, from whichever source has it */
    _guildId() {
        return guildXPTracker.getOwnGuildID?.() || dataManager.characterData?.guild?.id || null;
    }

    /**
     * Draw one block, without disturbing the page when it has not changed.
     *
     * The whole of the scroll fix. `innerHTML` is only assigned when the markup
     * actually differs, and an element that is already in the right place is
     * left exactly where it is — so the common case, a five-second sample that
     * moved a figure by a hundred points, touches one text node and nothing
     * else. A block that has to move is moved with the scroll position of every
     * scrollable ancestor recorded and put back, because inserting into a
     * scrolling container is the other half of the same bug.
     *
     * @param {Element} root - The trials root
     * @param {string} key - Stable identity for this block
     * @param {Object} spec - `{html, style, place, onBuild}`; `place` inserts a fresh block
     * @returns {Element} The block
     */
    _placeBlock(root, key, { html, style, place, onBuild, anchored }) {
        const existing = root.querySelector(`.${CSS_CLASS}[data-mwi-block="${key}"]`);

        // Compared against what this drew last time rather than against the
        // element's own `innerHTML`: a block that has had listeners attached to
        // appended children no longer reads back as the markup it was built
        // from, and would therefore look changed on every single pass
        const unchanged = this.blockHtml.get(key) === html;

        if (existing) {
            // The game's own nodes move underneath a block that was placed
            // correctly: cards re-parent as a fresh panel settles, and the
            // boss card remounts at every wave boundary — leaving the block
            // where the old node used to be, which is how the readout ended up
            // below the payout and how the panel order flipped after a tier
            // cleared. Each block states what "still anchored" means for it,
            // and a block that is not is re-placed against the current DOM.
            //
            // Ahead of that: a full-width block that has ended up *inside* a
            // non-wrapping flex row is stealing that row's width and squashing
            // the card beside it (the skilling In Progress tab, where a block
            // placed by the pre-styles fallback squashed the unit icon to ~42px).
            // No block's correct home is ever such a row, so this holds for every
            // block type regardless of its own anchor test, and re-places it out
            // once the game's flex styles have computed.
            // A box gathered into its section's shared row is the common case on
            // the live tab, and it can neither be stuck (the row wraps, so it
            // never squashes a card) nor mis-anchored (its home is that row,
            // guaranteed at placement). Skipping it here avoids a
            // `getComputedStyle` squash probe per box every pass — the bulk of
            // the per-pass forced reflow. Blocks that live loose in the game's
            // own layout (the payout, the In Progress card readouts) still get
            // the full check, which is what re-places one out of a squashing row.
            const inBoxRow = existing.parentElement?.classList?.contains(BOX_ROW_CLASS);
            const inRow = existing.dataset?.mwiPlacement === 'row-stacked';
            if (inRow) {
                // Its home is the challenge row; only the anchor test (adjacency and the row's width) applies
                if (anchored && !anchored(existing)) withScrollKept(root, () => place(existing));
            } else if (!inBoxRow) {
                const stuckInRow = existing.parentElement && isSquashingRow(existing.parentElement);
                if (stuckInRow || (anchored && !anchored(existing))) {
                    withScrollKept(root, () => place(existing));
                }
            }
            if (!unchanged) {
                existing.innerHTML = html;
                this.blockHtml.set(key, html);
                onBuild?.(existing);
            }
            // The browser reads `cssText` back normalized ("position: static;" for "position:static;"), so
            // comparing the read-back with the string this writes never matched, and every block's inline
            // style was rewritten — and its style invalidated — on every pass. Compared instead against what
            // the last write of this same string read back as: a block whose style something else changed
            // since (a placement's width) still reads differently, and is reset exactly as before
            const written = writtenBlockStyles.get(existing);
            if (!(written && written.style === style && existing.style.cssText === written.readBack)) {
                existing.style.cssText = style;
                writtenBlockStyles.set(existing, { style, readBack: existing.style.cssText });
            }
            return existing;
        }

        const block = document.createElement('div');
        block.className = CSS_CLASS;
        block.dataset.mwiBlock = key;
        block.style.cssText = style;
        writtenBlockStyles.set(block, { style, readBack: block.style.cssText });
        block.innerHTML = html;
        this.blockHtml.set(key, html);
        onBuild?.(block);

        withScrollKept(root, () => place(block));
        return block;
    }

    /**
     * Remove blocks whose trial is no longer on screen.
     * @param {Element} root - The trials root
     * @param {Set<string>} drawn - Keys drawn this pass
     */
    _reapBlocks(root, drawn) {
        // Every block on the page, not only those under the root being drawn
        // into. A tab switch changes which element the root finder answers with,
        // and a block left under the previous one would never be looked at
        // again — it would simply stay on screen, which is what was reported
        const scope = typeof document === 'undefined' ? root : document;
        if (!scope?.querySelectorAll) return;

        for (const block of scope.querySelectorAll(`.${CSS_CLASS}`)) {
            const key = block.dataset?.mwiBlock;
            // A block with no key is from an older build, or from a redraw that
            // failed halfway; either way it is not this pass's and goes
            if (key && drawn.has(key)) continue;
            if (key) this.blockHtml.delete(key);
            block.remove();
        }
        restoreFightGrids(scope);

        // A section's shared box row that lost its last box is an empty
        // full-width cell left in the tile grid; drop it so it stops reserving
        // a row underneath the tiles
        for (const row of scope.querySelectorAll(`.${BOX_ROW_CLASS}`)) {
            if (!row.querySelector(`.${CSS_CLASS}`)) row.remove();
        }
    }

    /**
     * Active time left in the running trial, from any clock on the tab.
     *
     * The game draws a countdown; when it does, that is the authority. Falling
     * back to "a trial runs an hour, and it started when this script first saw
     * it" would be wrong for every player who opened the tab late, which is most
     * of them — so without a clock on screen there is no pace projection at all.
     *
     * The named status row is tried first and is no longer required: it is as
     * unverified as the tab container was, and it was the only source of a time
     * left, so a wrong guess about it took "On pace for" off the screen with
     * nothing said. {@link findTrialClockMs} looks for the clock instead.
     *
     * @param {Element} root - The trials content element
     * @returns {number|null} Milliseconds, or null when the tab shows no clock
     */
    _timeLeftMs(root) {
        const statusRow = root.querySelector('[class*="GuildPanel_eventStatusRow"]');
        const statusText = statusRow?.textContent || '';
        // The same refusals the clock finder applies, because the status row
        // earns none of them for free: the Trials tab's header is "Skilling
        // Trial - In Progress Thu 09:00 AM", and 09:00 parses as a nine-minute
        // countdown — which made the pace walk one tier further than the tile's
        // real 5m53s allowed, on that tab only. A bar reading ("15 / 60") is
        // refused for the same reason it is in `findTrialClockMs`.
        const fromStatus =
            statusText.includes('/') || NOT_A_CLOCK_RE.test(statusText) ? null : parseClockMs(statusText);
        if (fromStatus !== null) return Math.min(fromStatus, TRIAL_ACTIVE_MS);

        return findTrialClockMs(root, TRIAL_ACTIVE_MS);
    }

    /**
     * Both payout bonuses, from the best source that has one.
     *
     * The guild's own building levels first — they ride in on guild traffic as
     * `guildBuildingLevelMap`, the data manager captures them off any message
     * that carries one and persists them, and the confirmed rule is 2% per level
     * for both buildings. Failing that, the Builders Hall bonus can be recovered
     * from the cards themselves ({@link module:./guild-trials-math.inferBuildersHallBonus}),
     * because a card states Guild Points for a tier whose base the ladder knows
     * and the ratio between them is the bonus. Nothing fills in for an unknown
     * Treasury, and the block says so rather than quietly paying it as zero.
     *
     * @returns {{buildersHall: Object, treasury: Object}} Both, with their provenance
     */
    _payoutBonuses() {
        const bonuses = readPayoutBonuses();
        if (Number.isFinite(bonuses.buildersHall.bonus)) return bonuses;

        const inferred = inferBuildersHallBonus(
            Object.values(this.record?.tiles || {}).map((tile) => ({
                type: tile?.kind === 'combat' ? 'combat' : 'skilling',
                pointsByTier: tile?.pointsByTier,
            })),
            // The building's own step and ceiling, from the game's data where it
            // is loaded, so a rebalance moves this with it
            bonuses.buildersHall.rules
        );
        if (!inferred) return bonuses;

        return {
            ...bonuses,
            buildersHall: { ...bonuses.buildersHall, level: inferred.level, bonus: inferred.bonus, source: 'cards' },
        };
    }

    /**
     * The payout block: what is banked, and what the current pace would add.
     * @param {Element} root - The trials content element
     * @param {Array<{name: string, type: string, banked: number, projected: number}>} trials - This week's trials
     * @param {Element|null} [firstTile] - The topmost trial card, for placement when there is no status row
     * @param {Object} [payoutBonuses] - From {@link _payoutBonuses}; resolved here when omitted
     * @returns {boolean} Whether a payout block is on screen
     */
    _renderPayout(root, trials, firstTile = null, payoutBonuses = null) {
        if (!trials.length) return false;

        // The In Progress tab is a glance at a running trial, so the token gold
        // valuation and the missing-Treasury nag — both about pricing tokens, not
        // about the run — are held back there and kept for the Trials tab.
        const inProgress = /inProgress/i.test(root?.className || '');

        const bonuses = payoutBonuses || this._payoutBonuses();
        const buildersHallBonus = bonuses.buildersHall.bonus;
        const treasuryBonus = bonuses.treasury.bonus;

        const banked = payoutProjection({
            trials: trials.map((trial) => ({
                ...trial,
                tiersCleared: trial.banked,
                // The card's own figure where there is one, in both units: the
                // Guild Points it states outright — four days of the guild's chat
                // announcements say the sum of exactly these is what is earned —
                // and the base points recovered from it, which is what the token
                // arithmetic runs on. `trialBankedBasePoints` decides, and says so.
                basePointsOverride: trial.points?.source === 'ladder' ? undefined : trial.points?.basePoints,
                guildPointsOverride: trial.points?.guildPoints ?? undefined,
            })),
            buildersHallBonus,
            treasuryBonus,
        });
        // The pace's figure is the banked one plus what the tiers it projects
        // would add, rather than a second ladder walk from scratch. Rebuilding
        // it from the ladder made "on pace" come out *below* "banked" whenever
        // the cards had stated more than the ladder derives, which reads as the
        // trial going backwards.
        const projectTrials = (list) =>
            payoutProjection({
                trials: list.map((trial) => {
                    const extraTiers = Math.max(0, (trial.projected ?? trial.banked) - trial.banked);
                    const step = EXTRA_TIER_POINTS[trial.type] ?? 0;
                    const fromCards = trial.points?.source !== 'ladder';
                    const base = trial.points?.basePoints;
                    const stated = trial.points?.guildPoints;
                    // The pace ends part-way into the tier after `projected`, and that
                    // leftover progress pays out (0.5% per 1%, capped at 50%). Size it
                    // off that tier's marginal points. Live rule since the guild patch.
                    const marginal = tierMarginalPoints(trial.type, (trial.projected ?? 0) + 1) ?? 0;
                    const partialBasePoints = partialTierCredit(trial.partialFraction) * marginal;
                    return {
                        ...trial,
                        tiersCleared: trial.projected,
                        partialBasePoints,
                        basePointsOverride: fromCards && Number.isFinite(base) ? base + extraTiers * step : undefined,
                        guildPointsOverride:
                            fromCards && Number.isFinite(stated)
                                ? stated + extraTiers * step * (1 + (buildersHallBonus || 0))
                                : undefined,
                    };
                }),
                buildersHallBonus,
                treasuryBonus,
            });
        const projected = projectTrials(trials);
        // Where a trial's pace is a range of tiers, the figures it pays are a range too: the low and
        // high ends of every such trial together. An end keeps the point's part-tier credit only where it
        // sits at or below the point's own tier (the high end capped at the point): above it, one more whole
        // tier pays at least what the part-tier credit (at most half a tier) did, so the range holds the point
        const spread = trials.some((trial) => trial.projectedRange);
        const atEnd = (end) =>
            projectTrials(
                trials.map((trial) => {
                    if (!trial.projectedRange) return trial;
                    const tier = trial.projectedRange[end];
                    const atPoint = !(tier > (trial.projected ?? 0));
                    return {
                        ...trial,
                        projected: tier,
                        partialFraction: end === 'high' && atPoint ? trial.partialFraction : 0,
                    };
                })
            );
        const lowEnd = spread ? atEnd('low') : null;
        const highEnd = spread ? atEnd('high') : null;

        // Which of the three states the banked figure is in. They are three
        // different things and they all used to render as `0`, which is the one
        // reading that is never right.
        const anyTierKnown = trials.some((trial) => trial.tierKnown);
        // A card that states a points figure has already earned it — that is what
        // the chat announcement pays out — so it counts as banked even before
        // this script's own tier-on-screen inference says a tier has completed
        const anyBanked = trials.some(
            (trial) => trial.banked > 0 || Number.isFinite(trial.points?.quoted?.statedPoints)
        );

        const eligibleTitle = 'Half the total base points, paid to every member who joined before the week started.';
        const participantTitle = 'The eligible payout plus a further 50% of it for participating.';
        // A wide pace pays a range: the same arithmetic at the low and the high end of the tiers,
        // without the gold valuation, which would put a confident figure beside an open one
        const rangeNote =
            '\nThe pace is a range of tiers, not a tier, so this is the payout at each end of it — ' +
            'see the pace row for why. What is banked is not a range.';
        const ranged = (pick, title) => {
            const low = tokenPayoutLine(pick(lowEnd), title, { showGold: false });
            const high = tokenPayoutLine(pick(highEnd), title, { showGold: false });
            return { value: `~${low.value}–${high.value}`, title: `${title}${rangeNote}` };
        };
        const eligible = spread
            ? ranged((end) => end.eligibleTokens, eligibleTitle)
            : tokenPayoutLine(projected.eligibleTokens, eligibleTitle, { showGold: !inProgress });
        const participant = spread
            ? ranged((end) => end.participantTokens, participantTitle)
            : tokenPayoutLine(projected.participantTokens, participantTitle, { showGold: !inProgress });

        const bankedRow = !anyTierKnown
            ? pair(
                  'Guild Points banked',
                  'not known yet',
                  DIM,
                  'Banked points are counted from the tier on screen, and no card seen so far carries one — ' +
                      'the In Progress tab does not show a tier. Open the Trials tab once and this fills in. ' +
                      'It is unknown rather than zero.'
              )
            : !anyBanked
              ? pair(
                    'Guild Points banked',
                    'nothing banked yet',
                    DIM,
                    'A trial pays for tiers it has finished. This appears after the first tier completes.'
                )
              : pair('Guild Points banked', exact(banked.guildPoints), GOOD, this._pointsProvenance(trials));

        // Folded, the block is the heading alone: no summary, no buttons
        const collapsed = this._foldsFor().payout === true;
        const payoutHeading = foldHeading(
            'payout',
            'Payout &amp; tools',
            'The week’s Guild Points banked and on pace, and the tokens that pays. ' +
                (collapsed ? 'Open it for the figures and the buttons.' : 'Fold it to one short line.'),
            collapsed,
            !collapsed
        );

        const figures = [
            bankedRow,
            spread
                ? pair(
                      'Guild Points on pace',
                      `~${exact(lowEnd.guildPoints)}–${exact(highEnd.guildPoints)}`,
                      ACCENT,
                      `What the pace would add to what is banked, at each end of its range of tiers.${rangeNote}`
                  )
                : pair('Guild Points on pace', exact(projected.guildPoints), ACCENT),
            pair('Tokens, every eligible member', eligible.value, ACCENT, eligible.title),
            pair('Tokens, if you took part', participant.value, GOOD, participant.title),
        ];
        const rows = [];

        // The partial-tier rule (an unfinished tier paying 0.5% per 1% of
        // progress) is folded into the pace and banked figures silently now — the
        // explanatory note it used to print was clutter on the In Progress card.

        // Not a mismatch at all: a total banked across a Builder's Hall upgrade.
        // Points bank live, tier by tier, at the bonus in force when each tier
        // clears — so a guild that levels its Hall mid-trial has a card that is a
        // *mixture* of two bonuses and divides cleanly by neither. Confirmed by
        // the guild it happened to; see `MAX_MID_TRIAL_UPGRADE_LEVELS`
        // Prose for the Trials tab only, like the token gold valuation above:
        // the figures it explains stay on both tabs, but three sentences of
        // ladder provenance are reading matter, not a glance at a running trial
        const upgraded = trials.find((trial) => trial.points?.interpretation === 'mid-trial-upgrade');
        if (!inProgress && upgraded?.points?.quoted) {
            const { tier, statedPoints } = upgraded.points.quoted;
            const derived = upgraded.points.ladder;
            rows.push(
                `<div style="color:${DIM}; margin-top:4px;">` +
                    `${upgraded.name} T${tier} states ${formatWithSeparator(statedPoints)} pts, which is between ` +
                    `the ladder at this guild’s current +${Math.round((buildersHallBonus || 0) * 100)}% and at a ` +
                    'level or two below it — consistent with a Builder’s Hall upgrade during the trial. Points ' +
                    'bank live, so each tier is paid at the bonus in effect when it cleared and the total is a ' +
                    `mixture of the two. The card is used exactly as stated${
                        Number.isFinite(derived) ? `; the ladder’s own base is ${formatWithSeparator(derived)}` : ''
                    }.</div>`
            );
        }

        // A card that reads above the whole-tier total by up to half the next
        // tier's step is the partial-tier rule, not a disagreement — the card is
        // used exactly as stated, and the note that used to spell that out was
        // more clutter than help on the In Progress card, so it is not printed.

        // A genuine mismatch, which is now a much rarer thing to be. The warning
        // this replaces fired on every card of every week and blamed the ladder,
        // when what was actually happening is that a card states *Guild Points*
        // — the ladder's base figure with the Builders Hall bonus already on it.
        // With that understood the two agree exactly, and a disagreement left
        // over is worth reporting again.
        const disagreement = trials.find((trial) => trial.points?.interpretation === 'disagrees');
        if (disagreement?.points?.quoted) {
            const { tier, statedPoints } = disagreement.points.quoted;
            const hallLevel = bonuses.buildersHall.level;
            rows.push(
                `<div style="color:${WARN}; margin-top:4px;">` +
                    `${disagreement.name} T${tier} states ${formatWithSeparator(statedPoints)} pts, which is ` +
                    `neither the running total nor the per-tier step once the Builders Hall bonus ` +
                    `(+${Math.round((buildersHallBonus || 0) * 100)}% at level ${hallLevel || '?'}) is taken off. ` +
                    'The card is used as stated; the tier ladder here needs checking.</div>'
            );
        }

        // Builder's Hall moves the Guild Points themselves, so a level not yet seen
        // is worth flagging. Treasury only prices tokens, and a guild with no
        // Treasury levels adds nothing — the figures are already right at 0 — so its
        // absence is left unflagged rather than nagged about.
        if (!Number.isFinite(buildersHallBonus)) {
            rows.push(
                `<div style="color:${WARN}; margin-top:4px;">` +
                    'No Builder’s Hall level seen, so the Guild Points figures leave that bonus out — ' +
                    `each level adds ${formatPercent(bonuses.buildersHall.rules?.bonusPerLevel)}. ` +
                    'Open the guild Buildings tab once and it will be picked up, or set it in Toollennium settings. ' +
                    'The Guild Points row is still exact: it is what the cards themselves state.' +
                    '</div>'
            );
        }

        if (bonuses.buildersHall.source === 'cards') {
            rows.push(
                `<div style="color:${DIM}; margin-top:4px;">` +
                    `Builder’s Hall read as level ${bonuses.buildersHall.level} ` +
                    `(+${Math.round(buildersHallBonus * 100)}%) from the cards’ own points, ` +
                    'since no building level has arrived on guild traffic yet.</div>'
            );
        }

        // Built as markup rather than inserted straight away: `_placeBlock`
        // compares it with what is already on screen and leaves the page alone
        // when nothing moved, which is what keeps the scroll where the reader
        // put it. The buttons are appended after, since they carry listeners
        // that markup cannot
        this._placeBlock(root, 'payout', {
            // The payout's own placement rule, as a check: under the status
            // row when there is one, else directly above the first card — so a
            // boss card remounting after it can never leave the payout
            // stranded mid-list
            anchored: (block) => {
                const statusRow = root.querySelector('[class*="GuildPanel_eventStatusRow"]');
                if (statusRow) return statusRow.nextElementSibling === block;
                if (firstTile?.isConnected) {
                    // A combat fight's card lives inside the boss unit grid; a
                    // payout dropped in there becomes a grid item fighting the
                    // DPS sidecar for a cell — and dropped beside the monsters
                    // area it becomes a column between the two fields, pushing
                    // the fight into overflow. Its home is above the whole
                    // battle row, full width.
                    const monstersArea = firstTile.closest?.('[class*="BattlePanel_monstersArea"]');
                    if (monstersArea) {
                        const battleRow = escapeSquashingRows(root, monstersArea);
                        return block.nextElementSibling === battleRow;
                    }
                    return block.nextElementSibling === escapeSquashingRows(root, firstTile);
                }
                return root.firstElementChild === block;
            },
            // Open, the toggle leads the row of figures; the notes take their own full-width line below
            html:
                (collapsed
                    ? payoutHeading
                    : `<div data-payout-figures="1" style="display:flex; flex-wrap:wrap; align-items:baseline; ` +
                      `column-gap:18px; row-gap:2px; width:100%;">${payoutHeading}${figures.join('')}</div>` +
                      (rows.length ? `<div style="width:100%;">${rows.join('')}</div>` : '')) +
                // Folded, the block is one short line: the buttons go with the figures
                (collapsed ? '' : this._controlsHTML()),
            // Flat: the title, the four figures and the buttons flow on one
            // wrapping line instead of stacking half the panel tall — each
            // line() is a self-sizing chip once the container is a wrapping row
            style:
                'display:flex; flex-wrap:wrap; align-items:center; column-gap:18px; row-gap:2px;' +
                (collapsed ? 'margin:2px 0; padding:2px 10px;' : 'margin:8px 0 4px; padding:5px 12px;') +
                'background:rgba(0,0,0,0.25);' +
                'border-radius:6px; font-size:12px; line-height:1.5;',
            place: (block) => {
                // Under the game's own status row when there is one. Otherwise
                // above the first card — but escaping any non-wrapping row it sits
                // in first, so the block takes its own full-width line above the
                // roster instead of squeezing in beside the card (the skilling
                // panel nests the card two rows deep).
                const statusRow = root.querySelector('[class*="GuildPanel_eventStatusRow"]');
                const monstersArea = firstTile?.closest?.('[class*="BattlePanel_monstersArea"]');
                if (statusRow) {
                    statusRow.insertAdjacentElement('afterend', block);
                } else if (monstersArea?.parentElement && root.contains(monstersArea)) {
                    // Above the whole battle row — the row holding the roster
                    // field and the fight field — never inside it: a payout
                    // inserted beside the monsters area becomes a middle
                    // column, and the fight overflows off the panel's edge
                    block.style.width = '100%';
                    const battleRow = escapeSquashingRows(root, monstersArea);
                    battleRow.insertAdjacentElement('beforebegin', block);
                } else if (firstTile?.isConnected) {
                    block.style.width = '100%';
                    escapeSquashingRows(root, firstTile).insertAdjacentElement('beforebegin', block);
                } else {
                    root.insertAdjacentElement('afterbegin', block);
                }
            },
            onBuild: (block) => {
                this._bindControls(block);
                this._wireFolds(block, root, () => this._renderPayout(root, trials, firstTile, bonuses));
            },
        });

        // Kept while it is on screen: by the time the cycle reads "Completed"
        // the cards have been zeroed and there would be nothing left to report.
        // (The on-screen display no longer has that gap — `_renderLastTrial`
        // redraws the finished figures from the record — but this alert hook
        // still wants them noted while they are live.)
        guildTrialAlerts.notePayout?.({
            guildPoints: banked.guildPoints,
            eligibleTokens: projected.eligibleTokens,
            participantTokens: projected.participantTokens,
        });

        return true;
    }

    /**
     * The week's archived cycles, as summaries the line printer takes.
     *
     * Newest first, because the question is "how did we do lately". The bonuses
     * passed along are the guild's current ones — the token figure derived from
     * them is marked as derived, and `summariseArchivedCycle` refuses to apply
     * them to a cycle archived off another guild's record at all.
     *
     * @param {number} [now] - Clock
     * @param {Object} [bonuses] - From {@link _payoutBonuses}; resolved here when omitted
     * @returns {Array<Object>} One summary per archived cycle
     */
    _pastWeekSummaries(now = Date.now(), bonuses = null) {
        // One line per past week — a history already holding repeated archives
        // of one week, or this week's own, draws neither twice nor as "This week"
        const history = pastCycles(this.record?.history, now);
        if (!history.length) return [];

        const resolved = bonuses || this._payoutBonuses();
        return [...history].reverse().map((cycle) =>
            summariseArchivedCycle(cycle, {
                now,
                buildersHallBonus: resolved.buildersHall.bonus,
                treasuryBonus: resolved.treasury.bonus,
            })
        );
    }

    /**
     * The finished trial's readouts, drawn from the record after the game has
     * torn its cards down.
     *
     * When a trial ends the fight view is dismantled and the cards zeroed, and
     * every block anchored to them goes blank or goes away — while the final
     * Party DPS, the banked tiers, the stated points and the per-player split
     * are all still in persisted state (the trial record, and the recorder's
     * session snapshots). This renders those, headed as the finished trial's
     * results with when they were last read, and stands down by itself the
     * moment the next trial puts cards on screen or the record empties.
     *
     * Render-only, deliberately: a Completed-phase render must never write new
     * samples, and nothing here touches the record or the recorder.
     *
     * @param {Element} root - The trials content element
     * @param {Object} counts - Sign-ups per trial hrid
     * @param {Function} analysisFor - The render pass's shared, memoised analyser
     * @param {number} [now] - Clock
     * @returns {boolean} Whether a last-trial block is on screen
     */
    _renderLastTrial(root, counts, analysisFor, now = Date.now()) {
        const entries = Object.entries(this.record?.tiles || {}).filter(([, record]) => {
            if (!record?.name) return false;
            return Boolean(
                record.samples?.length ||
                record.pointSamples?.length ||
                Number.isFinite(record.tier) ||
                Number.isFinite(record.points) ||
                Object.keys(record.pointsByTier || {}).length
            );
        });
        if (!entries.length) return false;

        // When the figures were last read — the closest thing to an end time
        // the record carries. The trial ended at or after the last reading.
        let lastReadAt = null;
        for (const [, record] of entries) {
            for (const sample of [...(record.samples || []), ...(record.pointSamples || [])]) {
                if (Number.isFinite(sample?.t) && (lastReadAt === null || sample.t > lastReadAt)) {
                    lastReadAt = sample.t;
                }
            }
        }
        const allCompleted = entries.every(([, record]) => record.completed);
        const ago = Number.isFinite(lastReadAt) && now > lastReadAt ? formatEta(now - lastReadAt) : null;
        const when = ago ? ` · ${allCompleted ? 'ended' : 'last read'} ${ago} ago` : '';

        // The per-player split, from the recorder's persisted session. Read
        // back once; until it lands the rows are simply absent rather than
        // promised. Not attributed to a named trial — the snapshot does not
        // say whose fight it was — so it is one section after the trials.
        this._primeLastSession();

        const rows = [
            `<div style="color:${ACCENT}; font-weight:700; margin-bottom:2px;" ` +
                'title="The trial is over and the game has taken its cards down. These are the final ' +
                'readings this script recorded, kept until the next trial’s cards arrive. Nothing here ' +
                `is live.">Last trial — ${allCompleted ? 'finished' : 'final readings'}${when}</div>`,
        ];
        let anyCombat = false;
        for (const [key, record] of entries) {
            const hrid = matchTrialHrid(record.name, Object.keys(counts));
            const participants = record.signups?.signed ?? (hrid ? counts[hrid] : 0);
            const analysis = analysisFor(key, record, participants, 'completed');
            if (record.kind === 'combat') anyCombat = true;
            rows.push(trialBlockHeading(record.name));
            rows.push(renderTrialBlock(analysis, participants, breakdownFor(record.name), { phase: 'completed' }));
        }
        if (anyCombat) rows.push(...lastTrialPlayerRows(this._lastSessionSnapshot()));

        this._placeBlock(root, 'last-trial', {
            html: rows.join(''),
            style:
                'clear:both; min-width:min(260px, 100%); max-width:520px;' +
                'margin:8px 0 4px; padding:6px 10px; background:rgba(0,0,0,0.25);' +
                'border-radius:6px; font-size:11px; line-height:1.6;',
            place: (block) => root.insertAdjacentElement('beforeend', block),
        });
        return true;
    }

    /**
     * Make sure the recorder's last session has been asked for, once.
     *
     * The recorder's own open session is the freshest answer and free; the
     * persisted one needs an IndexedDB read, which must not happen per render
     * pass — so it is a one-shot, and a session that turns out not to exist is
     * remembered as checked rather than asked for again every tick.
     */
    _primeLastSession() {
        const open = guildTrialRecorder.session;
        if (open?.snapshots?.length) {
            this.lastSession = open;
            return;
        }
        if (this.lastSessionChecked) return;
        this.lastSessionChecked = true;
        // `_forgetCharacter` clears `lastSession` and re-arms this check, but a
        // read already in flight settles afterwards: the arriving character's
        // "Last trial" block then showed the departing character's final
        // readings and player rows
        const characterId = this.characterId;
        Promise.resolve(guildTrialRecorder.loadSession?.())
            .then((session) => {
                if (session && this.characterId === characterId) this.lastSession = session;
            })
            .catch(() => {});
    }

    /**
     * The last snapshot of the recorder session, when it is this week's.
     * @returns {Object|null} A `thinBreakdown` snapshot, or null
     */
    _lastSessionSnapshot() {
        const session = this.lastSession;
        if (!session) return null;
        // Another week's session is another trial's split, however well it kept
        if (Number.isFinite(session.weekStart) && session.weekStart !== this.record?.weekStart) return null;
        const snapshots = Array.isArray(session.snapshots) ? session.snapshots : [];
        return snapshots.length ? snapshots[snapshots.length - 1] : null;
    }

    /**
     * Which of the Trials tab's history sections are folded, `{[blockKey]: true}`.
     *
     * Read from the `settings` store once per session, as the Guild panel's
     * sign-ups fold is; a section never touched is expanded. A fold set before
     * the read lands is kept over what the read brings. The read redraws the
     * sections when it lands so a remembered fold applies on the first view.
     *
     * @returns {Object<string, boolean>} Live object; a missing key is expanded
     */
    _foldsFor() {
        if (!this.foldsHydration) {
            // The folds belong to the device, but the redraw below belongs to whoever was in the tab
            const characterId = this.characterId;
            this.foldsHydration = (async () => {
                try {
                    const stored = await storage.get(SECTION_FOLDS_KEY, 'settings', {});
                    if (stored && typeof stored === 'object') {
                        for (const [key, folded] of Object.entries(stored)) {
                            if (!(key in this.sectionFolds)) this.sectionFolds[key] = folded === true;
                        }
                    }
                } catch {
                    /* an unreadable preference is just the default */
                }
                if (this.characterId !== characterId) return;
                const root = findTrialsRoot();
                if (root?.isConnected) this._render(root);
            })();
        }
        return this.sectionFolds;
    }

    /**
     * Make a history block's heading fold its section.
     * @param {Element} block - The block just built
     * @param {Element} root - The trials content element
     * @param {Function|null} [refresh] - Redraws just this block, for a block that is not a history section
     */
    _wireFolds(block, root, refresh = null) {
        for (const button of block.querySelectorAll('[data-fold]')) {
            button.addEventListener('click', () => {
                const key = button.dataset.fold;
                this.sectionFolds[key] = !this.sectionFolds[key];
                // Not remembered across a reload if this write fails; the fold stands for the session
                Promise.resolve(storage.set(SECTION_FOLDS_KEY, { ...this.sectionFolds }, 'settings')).catch(() => {});
                if (refresh) {
                    refresh();
                    return;
                }
                this._renderTrialHistory(root);
            });
        }
    }

    /**
     * Every trial's tier across the finished cycles, from the record's results.
     * @param {number} [now] - Clock
     * @param {Object} [bonuses] - From {@link _payoutBonuses}; resolved here when omitted
     * @param {Object} [options] - What to include
     * @param {boolean} [options.live] - Lead with the running cycle's finished trials, read off the record and
     *   never stored. Only the Trial history block asks: a card's "Past tiers" and the report stay on finished cycles
     * @param {Array<Object>|null} [options.results] - This pass's `trialResultsOf`, so the fold runs once
     * @returns {{cycles: Array<Object>, rows: Array<Object>}} From `trialResultsHistory`
     */
    _trialHistory(now = Date.now(), bonuses = null, { live = false, results = null } = {}) {
        const resolved = bonuses || this._payoutBonuses();
        // Another guild's record is about to be archived as such, and its trials are never this guild's
        const own =
            live &&
            recordProvenance(this.record, { guildId: this._guildId(), guildName: this.guildName }) !== 'foreign';
        return trialResultsHistory(results || trialResultsOf(this.record), {
            now,
            cycleTrials: cycleTrialsOf(this.record),
            buildersHallBonus: resolved?.buildersHall?.bonus ?? null,
            live: own
                ? { results: liveTrialResults(this.record, now), cycleStart: this.record?.cycleStart ?? null }
                : null,
        });
    }

    /**
     * The "Trial history" block: one line per trial, its tier each finished
     * cycle, newest first, and its best. Not drawn at
     * all before any cycle has finished.
     *
     * @param {Element} root - The trials content element
     * @param {number} [now] - Clock
     * @param {Object} [bonuses] - From {@link _payoutBonuses}; resolved here when omitted
     * @param {Object|null} [history] - This pass's {@link _trialHistory}, so the fold runs once a pass
     * @returns {boolean} Whether the block is on screen
     */
    _renderTrialHistory(root, now = Date.now(), bonuses = null, history = null) {
        if (isInProgressView(root)) return false;
        const { cycles, rows } = history || this._trialHistory(now, bonuses, { live: true });
        // The cap of the server this is on: a cycle is a week on live, a few hours on the test server
        const kept = isTestServer() ? `the last ${resultCycleCap()} cycles` : `${resultCycleCap()} weeks`;
        if (!rows.length) return false;

        // One grid for the header and every row: the name, a column per cycle (newest
        // first), then the best. The same template on each row keeps the columns aligned
        // at 412 px and on a phone without a side scroll
        const shown = cycles.slice(0, TRIAL_HISTORY_COLUMNS);
        const hidden = cycles.length - shown.length;
        const grid =
            `display:grid; grid-template-columns:minmax(0,2fr) repeat(${shown.length},minmax(0,1fr)) minmax(0,0.8fr); ` +
            'column-gap:4px; align-items:baseline;';
        const cell = (text, color, title = '', weight = 400) =>
            `<span style="color:${color}; text-align:center; font-weight:${weight}; overflow-wrap:break-word;"` +
            `${title ? ` title="${escapeAttr(title)}"` : ''}>${escapeText(text)}</span>`;

        // The archived cycles' summaries, found by the identity the columns use, never by position
        const summaryOf = new Map();
        for (const summary of this._pastWeekSummaries(now, bonuses)) {
            if (summary.foreign || !Number.isFinite(summary.weekStart)) continue;
            summaryOf.set(`${summary.weekStart}|${summary.cycleFrom ?? ''}`, summary);
        }
        const summaryRow = (label, pick) =>
            `<div data-history-summary="${escapeAttr(label)}" style="${grid} border-top:1px solid rgba(255,255,255,0.1); ` +
            `margin-top:2px;">` +
            `<span style="color:${GAME_COLORS.text}; overflow-wrap:anywhere;">${escapeText(label)}</span>` +
            shown
                .map((cycle) => {
                    // The running cycle's payout is not final until it is archived: left blank until then, and
                    // its column then becomes the archived one with that cycle's own figures
                    if (cycle.live) {
                        return cell('', GAME_COLORS.textDim, 'Shown once the cycle is over and archived');
                    }
                    const summary = summaryOf.get(cycle.key);
                    return cell(summary ? pick(summary) : '—', GAME_COLORS.textDim);
                })
                .join('') +
            cell('', GAME_COLORS.text) +
            '</div>';

        const header =
            `<div style="${grid} font-size:10px; margin-top:2px;">` +
            '<span></span>' +
            shown.map((cycle) => cell(cycle.label, GAME_COLORS.textDim, cycle.label)).join('') +
            cell('Best', GAME_COLORS.textDim) +
            '</div>';

        const collapsed = this._foldsFor()['trial-history'] === true;
        const heading = foldHeading(
            'trial-history',
            'Trial history',
            'The tier each trial reached in every finished cycle this client saw, newest first, and ' +
                'its best. The running cycle leads as soon as one of its trials has finished; its Guild Points ' +
                `and Tokens fill in once the cycle is over. Kept for ${kept}, after the full cycle archive above is gone. &quot;n/r&quot; is a ` +
                'cycle the game&#39;s own list says the trial did not run in. &quot;—&quot; is a cycle with no ' +
                'result for that trial, where it ran or this client has no list of what ran; T0 is a real result. ' +
                'Hover a trial for every cycle and the date of its best.',
            collapsed
        );
        const html = [
            heading,
            ...(collapsed ? [] : [header]),
            // Every other trial row is shaded, by its place in this render, so a row reads across the columns;
            // the hover rule is scoped to this block's own rows
            ...(collapsed
                ? []
                : [
                      '<style>[data-mwi-block="trial-history"] [data-history-row]:hover' +
                          `{background:${TRIAL_HISTORY_HOVER} !important;}</style>`,
                  ]),
            ...(collapsed ? [] : rows).map((row, rowIndex) => {
                const detail = trialHistoryDetail(row);
                const stripe = rowIndex % 2 === 1 ? ` background:${TRIAL_HISTORY_STRIPE};` : '';
                return (
                    `<div data-history-row="${rowIndex}" style="${grid} border-radius:2px;${stripe}" ` +
                    `title="${escapeAttr(detail)}">` +
                    `<span style="color:${GAME_COLORS.text}; overflow-wrap:anywhere;">${escapeText(row.name)}</span>` +
                    shown
                        .map((cycle, index) => {
                            const week = row.weeks[index];
                            return cell(
                                trialHistoryCell(week),
                                GAME_COLORS.textDim,
                                week?.notRun ? 'The game did not run this trial that cycle' : ''
                            );
                        })
                        .join('') +
                    cell(trialHistoryBest(row), GAME_COLORS.text, '', 600) +
                    '</div>'
                );
            }),
            ...(collapsed
                ? []
                : [summaryRow('Guild Points', cyclePointsText), summaryRow('Tokens each', cycleTokensText)]),
            ...(!collapsed
                ? [
                      `<div data-history-key="1" style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:2px;">` +
                          'T15 63% = tier and progress reached · — = not tracked · blank = didn’t run' +
                          (shown.some((cycle) => cycle.live) ? ' or not finished yet' : '') +
                          (hidden > 0
                              ? ` · +${hidden} earlier ${hidden === 1 ? 'cycle' : 'cycles'} in each trial’s hover`
                              : '') +
                          '</div>',
                  ]
                : []),
        ].join('');

        this._placeBlock(root, 'trial-history', {
            html,
            onBuild: (block) => this._wireFolds(block, root),
            style:
                'margin:8px 0 4px; padding:8px 12px; background:rgba(0,0,0,0.25);' +
                'border-radius:6px; font-size:12px; line-height:1.7;',
            place: (block) => root.insertAdjacentElement('beforeend', block),
            // Its home is after the game's own content. The weekly reset rebuilds the tab and puts the game's nodes
            // back after it, which left the history at the top of the page: anything of the game's following it
            // means it is out of place, and it is moved back to the end
            anchored: (block) => {
                for (let next = block.nextElementSibling; next; next = next.nextElementSibling) {
                    if (!next.classList?.contains(CSS_CLASS)) return false;
                }
                return true;
            },
        });
        return true;
    }

    /**
     * The recorder's controls, and the way to the scoreboard.
     *
     * On the payout block because that is the one part of this feature the
     * player is already looking at while a trial runs. The console helper still
     * works and is still the programmatic path — the button calls the same
     * builder rather than a second copy of it, so the two cannot drift.
     *
     * @returns {string} The buttons, as markup
     */
    _controlsHTML() {
        const recording = guildTrialRecorder.recording;
        const button = (action, label, color, title) =>
            `<button data-action="${action}" title="${title.replace(/"/g, '&quot;')}" ` +
            `style="flex:1 1 auto; cursor:pointer; padding:3px 8px; border-radius:4px; font-size:11px;` +
            `border:1px solid ${color}66; background:transparent; color:${color};">${label}</button>`;

        // How good the recording is, not just that there is one. Only the
        // quality fields ride in the title, never the event count: this markup
        // is compared against the last pass to decide whether the block needs
        // rebuilding, and a figure that moves on every tick would rebuild it on
        // every tick. Gaps and reload stitches change rarely enough to be free.
        const traceQuality = describeTraceStatus(guildTrialTrace.status?.());

        return (
            '<div data-mwi-controls="1" style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap;">' +
            button(
                'record',
                recording ? '■ Stop recording' : '● Record trial',
                recording ? WARN : GOOD,
                recording
                    ? 'Stop the session and write it down. The export keeps it either way.'
                    : 'Start a session now. One starts by itself when a trial fight or a live reading is seen, ' +
                          'unless that is switched off in settings.'
            ) +
            button('export', '⤓ Export', ACCENT, 'Download everything captured this week as one JSON file.') +
            // The captured inputs feed only the Trial Simulator, so the helper is offered with it
            (config.getSetting('guildTrialSim') === true
                ? button(
                      'capture-inputs',
                      'Capture inputs',
                      ACCENT,
                      'Collect trial loadouts and profiles for combat and skilling, one click at a time.'
                  )
                : '') +
            (config.getSetting('guildTrialDiagnosticTrace', false)
                ? button(
                      'trace',
                      '⤓ Trace',
                      ACCENT,
                      'Download the raw trial combat stream captured this session as gzipped NDJSON. Large.' +
                          (traceQuality ? `\n\n${traceQuality}` : '')
                  )
                : '') +
            button('scoreboard', 'Per-player', ACCENT, 'Damage and healing per player, ranked.') +
            button(
                'abilities',
                'Abilities',
                ACCENT,
                'Each participant’s equipped abilities and party-wide aura coverage, captured one Battle Info at a time.'
            ) +
            button(
                'roster',
                'Roster',
                ACCENT,
                'Open the guild roster — each member’s share of the week’s XP and who has gone quiet.'
            ) +
            button(
                'ledger',
                'Ledger',
                ACCENT,
                'Attendance, contribution shares and attribution accuracy across the archived trial cycles.'
            ) +
            '</div>'
        );
    }

    /**
     * Attach the controls' listeners.
     *
     * Separate from the markup because the markup is compared against the last
     * pass to decide whether the page needs touching at all — and a listener
     * cannot be compared. The recording state is *in* the markup, so pressing
     * Record changes the signature and this runs again with the new label.
     *
     * @param {Element} block - The payout block, freshly built
     */
    _bindControls(block) {
        const on = (action, handler) =>
            block.querySelector(`[data-action="${action}"]`)?.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                handler();
            });

        on('record', () => {
            if (guildTrialRecorder.recording) guildTrialRecorder.stop('button');
            else guildTrialRecorder.start('button');
            this._render(findTrialsRoot());
        });
        on('export', async () => {
            try {
                const bundle = await buildTrialExport({ guildName: this.guildName });
                if (!downloadTrialExport(bundle)) throw new Error('The download could not be started.');
            } catch (error) {
                const control = block.querySelector('[data-action="export"]');
                if (control) {
                    control.textContent = 'Export failed — try again';
                    control.title = error.message;
                }
            }
        });
        on('trace', async () => {
            await guildTrialTrace.exportTrace();
        });
        on('capture-inputs', () => openTrialInputCapture());
        on('abilities', () => {
            // The roster and tier feed happens at open — the panel keeps itself
            // current from capture events after that. Only a roster that exists
            // is fed: after the trial ends the fight is torn down and the
            // breakdown has nobody, and feeding the empty list would blank the
            // panel's completed view of the last trial's captures.
            const breakdown = guildTrialDamage.breakdown?.() || {};
            const roster = Object.values(breakdown.roster || {});
            if (roster.length) guildTrialAbilities.setRoster?.(roster);
            // Only a real encounter replaces the key: with trial tracking off the
            // breakdown is empty, and null would erase the one the session kept
            if (breakdown.encounter) guildTrialAbilities.setLiveTrial?.(breakdown.encounter);
            if (breakdown.tier !== null && breakdown.tier !== undefined) guildTrialAbilities.setTier?.(breakdown.tier);
            openTrialAbilitiesPanel();
        });
        on('scoreboard', () => guildTrialScoreboard.toggle());
        on('roster', () => guildRosterPanel.toggle());
        on('ledger', () => openTrialLedgerPanel());
    }

    /**
     * The pool reading the spectator stream is carrying, if it is fresh.
     *
     * A guild trial's boss health is the pool, and `guild_battle_updated` states
     * it to the unit on every tick while the In Progress fight view is open —
     * which is a better source than the DOM bar in three ways: it does not wait
     * for a redraw, it survives the card scrolling out of view, and it comes with
     * the tier attached instead of inferred from a badge.
     *
     * Only used while it is *fresh*. A stale pool would keep injecting the last
     * health the fight view showed as though it were still moving, which is a
     * rate of zero on a trial that is running fine.
     *
     * @param {number} now - Clock
     * @returns {Object|null} `{current, max, tier}` or null
     */
    _spectatedPool(now) {
        const pool = guildTrialDamage.breakdown?.()?.pool;
        if (!pool || !Number.isFinite(pool.current) || !Number.isFinite(pool.max)) return null;
        if (!Number.isFinite(pool.at) || now - pool.at > SPECTATED_POOL_FRESH_MS) return null;
        return pool;
    }

    /**
     * Open the trial damage board the moment a trial fight starts being
     * watched, if the setting allows it.
     *
     * "Once per trial" is the trial itself ({@link autoOpenTrialKey}: the
     * encounter and the week, plus the cycle on the test server), not a fight
     * identity and not "once per render": `watched` goes null between ticks
     * whenever the pool reading goes stale for a moment, and the damage module
     * restamps a fight inside one trial. The key is recorded and saved whether
     * or not the board is still open a moment later, so closing it by hand keeps
     * it closed for the rest of that trial, across reloads too. Nothing opens
     * until this character's saved key has been read.
     *
     * @param {Object|null} watched - This render's `_spectatedPool` reading
     */
    _maybeAutoOpenScoreboard(watched) {
        if (!watched || !this._autoOpenLoaded) return;
        if (!config.getSetting('guildTrialAutoOpenScoreboard', false)) return;

        const breakdown = guildTrialDamage.breakdown?.() || {};
        // The game having already ended this fight is not "starting to be
        // watched" — a character switch landing on a finished trial's card
        // must not pop the board back open for a fight that is over
        if (breakdown.endedAt !== null && breakdown.endedAt !== undefined) return;
        if (breakdown.guildBattleId === null || breakdown.guildBattleId === undefined) return;

        const now = Date.now();
        const cycleStart = isTestServer() ? this._cycleStartFor(now) : null;
        // The test server keys each cycle apart; without the cycle stated, wait for it
        if (isTestServer() && cycleStart === null) return;
        const key = autoOpenTrialKey({
            encounter: watched.encounter ?? breakdown.encounter ?? null,
            weekStart: Number.isFinite(this.record?.weekStart) ? this.record.weekStart : trialWeekStart(now),
            cycleStart,
        });
        // Not known yet: the next tick has it, and a key without it would be one key for every trial
        if (key === null) return;
        if (this._autoOpenedTrialKey === key) return;
        this._autoOpenedTrialKey = key;
        const characterId = this.characterId;
        storage.set(autoOpenedBoardStorageKey(characterId), key, 'settings').catch((error) => {
            console.error('[GuildTrials] Saving the auto-opened trial failed:', error);
        });

        guildTrialScoreboard.open();
    }

    /**
     * The running cycle's start on the test server, from the guild payload.
     *
     * The combat hour's own start, and only that: every guild message of the
     * combat hour states it, the login payload after a reload included, which
     * is when the board opens. Placed on the server's clock until the clock
     * offset is known (seconds out, against a ten-minute bucket and an hour
     * that opens on the hour), so the bucket does not move when the offset
     * arrives. A second source — the skilling start once seen — would key one
     * cycle two ways between a session and a reload, so with no combat hour
     * stated this answers null and nothing auto-opens until one is.
     * @param {number} now - Clock
     * @returns {number|null} Client ms, or null when nothing says
     */
    _cycleStartFor(now) {
        const held = this.currentTrials;
        if (!held || !Number.isFinite(held.at) || now - held.at > TRIAL_ACTIVE_MS) return null;
        const offset = Number.isFinite(this.serverClockOffsetMs) ? this.serverClockOffsetMs : 0;
        const combatStart = trialHourStartedAt(held.combat, offset);
        return Number.isFinite(combatStart) ? combatStart : null;
    }

    /**
     * Read a character's saved auto-opened trial.
     * @param {string|number|null} characterId - Whose
     * @returns {Promise<string|null|undefined>} The key; null when none is saved; undefined when unreadable
     */
    async _loadAutoOpenedKey(characterId) {
        try {
            const value = await storage.get(autoOpenedBoardStorageKey(characterId), 'settings', null);
            return typeof value === 'string' ? value : null;
        } catch (error) {
            console.error('[GuildTrials] Reading the auto-opened trial failed:', error);
            return undefined;
        }
    }

    /**
     * Take a saved auto-opened trial as this character's.
     *
     * A key set in memory while the read was in flight is newer and stands. An
     * unreadable read leaves nothing to compare against, so the board may open
     * once, as it did before this was kept.
     * @param {string|null|undefined} stored - From {@link _loadAutoOpenedKey}
     */
    _adoptAutoOpenedKey(stored) {
        if (this._autoOpenedTrialKey === null && typeof stored === 'string') this._autoOpenedTrialKey = stored;
        this._autoOpenLoaded = true;
    }

    /**
     * A small toggle for the scoreboard, beside the guild panel's own tabs.
     *
     * Not a real tab — nothing here changes what the panel shows — so it is
     * cloned and stripped of tab semantics the same way `overlay-tab-button.js`
     * strips its own clone: no `Mui-selected`, no `aria-controls`, and a click
     * that never reaches the game's tab-switching listener. Idempotent and
     * cheap enough to call on every guild-panel mutation, because React tears
     * the strip down and rebuilds it on almost every render of that panel.
     */
    _ensureScoreboardTabButton() {
        const panel = document.querySelector('[class*="GuildPanel"]');
        const list = panel ? guildPanelTabList(panel) : null;

        // Every copy that is not a direct child of the strip goes: one left in a
        // strip React has since replaced, and the whole-strip clone an earlier
        // build stood up as a second tab row
        for (const stray of document.querySelectorAll(`[${SCOREBOARD_TAB_ATTR}]`)) {
            if (!list || stray.parentElement !== list || stray !== this._scoreboardTabButton) stray.remove();
        }
        if (!list) {
            this._scoreboardTabButton = null;
            return;
        }
        if (this._scoreboardTabButton?.parentElement === list) {
            this._syncScoreboardTabButton();
            return;
        }

        // A real tab of this strip, never the strip itself: the class selector
        // this used to pick its model with, `[class*="TabsComponent_tab"]`, is a
        // substring match, and the first element carrying it in the panel is
        // `TabsComponent_tabsContainer` — the wrapper of the whole strip. Cloning
        // that stood a second copy of every tab under the real row, and the badge
        // relabelled below was the copy's Overview tab
        const model = [...list.querySelectorAll('[role="tab"]')].find(
            (tab) => tab.closest('[role="tablist"]') === list
        );
        if (!model) return;

        const button = model.cloneNode(true);
        button.setAttribute(SCOREBOARD_TAB_ATTR, '');
        button.removeAttribute('id');
        button.title = 'Trial damage — who is carrying it, ranked.';
        button.classList.remove('Mui-selected');
        // Not a tab: it opens something rather than switching what the panel
        // shows, so it takes no part in the strip's selection or its tab order
        button.setAttribute('role', 'button');
        button.removeAttribute('aria-selected');
        button.setAttribute('tabindex', '-1');
        button.removeAttribute('aria-controls');
        // `cloneNode` copies the model tab's inline state along with its
        // classes, and `order` in particular would park this button on top of
        // whichever tab it was cloned from
        button.style.removeProperty('display');
        button.style.removeProperty('order');
        button.style.minWidth = 'auto';
        button.style.cursor = 'pointer';

        const badge = button.querySelector('[class*="TabsComponent_badge"]');
        if (badge) badge.innerHTML = '<div style="text-align:center;"><div>⚔ Damage</div></div>';
        else button.textContent = '⚔ Damage';

        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            guildTrialScoreboard.toggle();
            this._syncScoreboardTabButton();
        });

        list.appendChild(button);
        this._scoreboardTabButton = button;
        this._syncScoreboardTabButton();
    }

    /** Dim the tab button when the board is shut, so it says which state it is in */
    _syncScoreboardTabButton() {
        if (this._scoreboardTabButton) {
            this._scoreboardTabButton.style.opacity = guildTrialScoreboard.isOpen ? '1' : '0.6';
        }
    }

    /**
     * The tier the currently-flowing spectator stream states for a trial, or null.
     *
     * `_withSpectatedPool` only grafts the stream's *reading* onto a card that has
     * no bar of its own (the Trials tab), so on the In Progress fight view — where
     * the card carries the boss bars — the stream's stated tier never reached the
     * analysis, and the card fell back to the badge (a scrape behind) or the work
     * ladder (blind on an unseeded encounter). This hands `analyseTrial` the fresh
     * tier directly, as a floor: it is this render's reading of a live stream, so
     * unlike the persisted `liveTier` it cannot be stale.
     *
     * @param {Object} record - A trial's record, for its encounter
     * @returns {number|null}
     */
    _liveTierFloor(record) {
        const watched = this.watchedPool;
        if (!watched || !watched.encounter || !Number.isFinite(watched.tier)) return null;
        return encounterOf(record?.name) === watched.encounter ? watched.tier : null;
    }

    /**
     * Whether the game has said, outright, that the trials on screen are over.
     *
     * `end_guild_battle` and `end_guild_skilling` are the only certain lifecycle
     * signals this feature has. Everything else is a phase inferred from a
     * header that may name the other kind, or from a badge that may not have
     * been redrawn — and a session left running past the end of a trial is a
     * recording full of an hour of nothing.
     *
     * Every trial on screen has to be over, not merely one of them: a guild runs
     * the two kinds one after the other, and the skilling half ending is not the
     * hour ending.
     *
     * @param {Array<Object>} tiles - This pass's cards
     * @returns {boolean} True when nothing on screen is still running
     */
    _declaredOver(tiles) {
        if (!tiles?.length) return false;

        const combatOver = Boolean(guildTrialDamage.breakdown?.()?.endedAt);
        return tiles.every((tile) =>
            tile.kind === 'combat' ? combatOver : Boolean(guildTrialSkilling.endedFor?.(tile.name))
        );
    }

    /**
     * Put the socket's own reading of a skilling trial on its card.
     *
     * `guild_skilling_updated` states the pool, the tier, the participants and
     * the player's own action figures — every one of which this feature has
     * otherwise been scraping off a tab that has to be open, and every one of
     * which has had its own bug. Where it has spoken it is preferred: it is the
     * game's own statement, it carries the tier rather than requiring a badge
     * plus an assumption, and its personal figures arrive already attached to
     * the tier they describe.
     *
     * The DOM stays underneath all of it. Whether these messages reach a client
     * that is not looking at the trial is not something the capture can answer,
     * so this is a bonus signal and never a replacement: no socket update, and
     * the card is exactly as well served as it was.
     *
     * @param {Object} tile - A card from `readTrialTiles`
     * @param {number} now - Clock
     * @returns {Object} The card, with whatever the socket could add
     */
    _withSocketSkilling(tile, now) {
        if (tile.kind !== 'skilling') return tile;

        const ended = guildTrialSkilling.endedFor?.(tile.name) || null;
        const update = guildTrialSkilling.forTrial?.(tile.name, now) || null;
        if (!update && !ended) return tile;

        const next = { ...tile };

        // The game says it is over, and says what it banked. `end_guild_skilling`
        // arrived with tier 9 while tier 10 was in progress, which is the game's
        // own confirmation that a stated tier counts what is finished
        if (ended) {
            next.completed = true;
            if (Number.isFinite(ended.tier)) next.tier = ended.tier;
        }

        if (!update) return next;

        // The pool, to the unit. A card the game is already drawing a bar on
        // keeps its own numbers, so the two sources cannot disagree on screen
        if (update.reading && !tile.readings?.length) next.readings = [{ ...update.reading }];
        if (Number.isFinite(update.tier)) {
            next.socketTier = update.tier;
            // The pool the tier was stated with. A stated tier is only good
            // for as long as this is the bar's target — the target changes the
            // moment a tier clears, and a `liveTier` kept past that point is
            // the previous tier's answer wearing this one's label
            next.socketTierTarget = Number.isFinite(update.reading?.max) ? update.reading.max : null;
        }

        // The per-tier personal figures, which is what the DOM footer was read
        // for — and these come with their tier attached rather than inferred
        if (Object.keys(update.personal || {}).length) {
            next.personal = { ...(tile.personal || {}), ...update.personal };
        }
        return next;
    }

    /**
     * The learned first-tier total for a tile's skill or encounter.
     *
     * Keyed by the trial as the card names it — `Crafting` and the socket's
     * `/guild_skilling/crafting` both lower-case to `crafting`, and a combat
     * card's `Trial Chameleon` keys as itself. For a skilling trial the figure
     * is the skill's first-tier work; for combat it is the encounter's
     * first-tier boss health (Trial Chameleon's 550,000).
     *
     * @param {{kind: string, name: string}} tile - A card or a tile record
     * @returns {number|null} The base total, or null when it has not been learned
     */
    _workBase(tile) {
        if (tile?.kind !== 'skilling' && tile?.kind !== 'combat') return null;
        const key = String(tile?.name || '')
            .trim()
            .toLowerCase();
        const learned = this._workBaseTrusted(key, this.workBases[key]) ? this.workBases[key]?.baseWork : null;
        const base = learned ?? DEFAULT_WORK_BASES[key];
        return Number.isFinite(base) && base > 0 ? base : null;
    }

    /**
     * How many monsters a trial's wave fields, from the game's own data.
     * @param {string} name - The trial's name or key
     * @returns {number|null} The count, or null where the data does not say
     */
    _waveCount(name) {
        const wave = trialWave(name, dataManager.getInitClientData?.() || null);
        return Number.isFinite(wave?.count) && wave.count > 0 ? wave.count : null;
    }

    /**
     * Whether a learned base may be used: tagged as one monster's, or on an
     * encounter with only one monster to be confused with.
     *
     * Untagged bases on a multi-monster wave are the ones the old learning
     * could have taken off a partial graft or the wave's sum. The wave count
     * comes from the game data, which may not have arrived when the store is
     * read — an untagged base on an encounter the data cannot yet place is
     * kept until it can, and is checked again on every read.
     *
     * @param {string} key - The base's key (`trial badger`)
     * @param {Object|null} entry - The stored entry
     * @returns {boolean}
     */
    _workBaseTrusted(key, entry) {
        if (!entry) return false;
        if (entry.scale === WORK_BASE_SCALE && Number(entry.version) >= WORK_BASE_VERSION) return true;
        const count = this._waveCount(key);
        return !(count !== null && count > 1);
    }

    /**
     * Drop the untagged bases of multi-monster waves, in memory and on disk.
     *
     * A learned cache rather than a setting, so dropping one costs nothing but
     * a relearn — and keeping one kept T12 on a T1 Badger fight for good, since
     * the held-base guard keeps any base that explains the bar at some tier.
     */
    _purgeWorkBases() {
        try {
            const dropped = Object.keys(this.workBases).filter(
                (key) => !this._workBaseTrusted(key, this.workBases[key])
            );
            if (!dropped.length) return;
            this.workBases = Object.fromEntries(
                Object.entries(this.workBases).filter(([key]) => !dropped.includes(key))
            );
            saveWorkBases(this.workBases, { keep: (key, entry) => this._workBaseTrusted(key, entry) }).catch(() => {});
        } catch (error) {
            console.error('[GuildTrials] Purging work bases failed:', error);
        }
    }

    /**
     * The first tier's total a tier-clear timing is priced in.
     *
     * A skill's first-tier work, learned or seeded. For combat, the wave's
     * health from the game's monster data (every spawn summed: Trial Badger is
     * two Badgers), not the learned card base, which is one boss bar. Null for
     * an encounter the data does not describe, and the card then states tier
     * times without a damage rate.
     *
     * @param {{kind: string, name: string}} tile - A card
     * @returns {number|null} The base, before participants
     */
    _timingBase(tile) {
        if (tile?.kind !== 'combat') return this._workBase(tile);
        const wave = trialWave(tile.name, dataManager.getInitClientData?.() || null);
        return Number.isFinite(wave?.baseHp) && wave.baseHp > 0 ? wave.baseHp : null;
    }

    /**
     * The tier a live skilling bar's own target identifies, if it does.
     *
     * The participant count is resolved the way the drawing loop resolves it —
     * the card's own sign-up figure first, the tracker's sign-up sheet
     * otherwise — because the work formula needs the same count the analysis
     * uses everywhere else. The base is the learned one where the store has
     * it, and otherwise backed out of this trial's own filed observations, the
     * same way `analyseTrial` resolves it — so a record that once filed a tier
     * correctly keeps filing later tiers correctly as they clear.
     *
     * @param {Object} tile - The card, with any socket reading already folded in
     * @param {Object|null} held - The tile's stored record
     * @param {Object} counts - Sign-ups per trial hrid, from `participantCounts`
     * @returns {number|null} The tier, or null when the target fits no tier
     */
    _workLadderTier(tile, held, counts) {
        const kind = tile?.kind === 'combat' ? 'combat' : tile?.kind === 'skilling' ? 'skilling' : null;
        if (!kind) return null;

        const hrid = matchTrialHrid(tile.name, Object.keys(counts || {}));
        const participants = tile.signups?.signed ?? held?.signups?.signed ?? (hrid ? counts[hrid] : 0);
        // Tier-1 observations are excluded for the same reason `analyseTrial`
        // excludes them: they may be the first-tier rule's own filings — and
        // the observation fallback is skilling-only there for the same reason
        // it is here: a combat record's observations mix both bars' ladders
        const stated = (held?.tiers || []).filter((observation) => Number(observation?.tier) >= 2);
        const learnedBase = this._workBase(tile);
        const baseWork =
            learnedBase ?? (kind === 'skilling' ? baseWorkFromObservations(stated, participants, kind) : null);
        if (!Number.isFinite(baseWork) || baseWork <= 0) return null;

        // A combat card's second bar is the tier's own level-scaled pool and
        // needs no participant count; the first bar (boss health, participant-
        // scaled) is the fallback anchor, as in `analyseTrial`
        const poolTarget =
            kind === 'combat' &&
            readingMonsters(tile.readings?.[0], this._waveCount(tile.name)) === 1 &&
            Number.isFinite(tile.readings?.[1]?.max)
                ? tile.readings[1].max
                : null;
        const fromPool =
            poolTarget !== null ? tierFromWorkTarget({ target: poolTarget, baseWork, participants: 0, kind }) : null;
        // A grafted wave is read against the whole wave's base, as in
        // `analyseTrial`; a partial one identifies nothing
        const bossBase = waveLadderBase(
            baseWork,
            kind === 'combat' ? tile.readings?.[0] : null,
            kind === 'combat' ? this._waveCount(tile.name) : null
        );
        // A learned base has no party in it, so a missing count is unknown rather than none
        const party = learnedBase !== null && !(participants > 0) ? null : participants;
        return (
            fromPool ??
            tierFromWorkTarget({ target: tile.readings?.[0]?.max, baseWork: bossBase, participants: party, kind })
        );
    }

    /**
     * Learn a trial's first-tier total, the moment all three inputs line up.
     *
     * The tier, the bar's target and the participant count are each on screen
     * at different times, and only a moment that has all three can state the
     * base — `target / (shape(tier) × (1 + 0.01 × p))`, on either kind's
     * ladder. Once learned it identifies the tier from the bar alone — which
     * is what lets a mid-trial join on the In Progress tab know its tier
     * without ever opening the Trials tab. A skilling trial learns its skill's
     * base work; a combat trial learns its encounter's first-tier boss health.
     *
     * Guards, because a wrong base states wrong tiers with confidence:
     *
     * - Only a tier the game stated ('card', 'socket') teaches; the assumed and
     *   the derived rungs must never feed themselves.
     * - Only a *fresh* reading teaches. The record's last target survives tab
     *   switches, and a tier that cleared while the tab was shut would pair the
     *   old target with the new badge.
     * - A base already in hand that explains the current target at any whole
     *   tier is kept: relearning on a stale badge is how a constant drifts.
     *
     * @param {Object} tile - The card
     * @param {Object} record - Its stored record
     * @param {Object} analysis - From `analyseTrial`
     * @param {number} participants - The count the analysis used
     * @param {number} now - Clock
     */
    _learnWorkBase(tile, record, analysis, participants, now) {
        try {
            const kind = tile.kind === 'combat' ? 'combat' : tile.kind === 'skilling' ? 'skilling' : null;
            if (!kind) return;
            if (analysis.tierSource !== 'card' && analysis.tierSource !== 'socket') return;
            if (!Number.isFinite(analysis.tier)) return;

            const lastSample = record?.samples?.[record.samples.length - 1];
            if (!Number.isFinite(lastSample?.t) || now - lastSample.t > WORK_BASE_LEARN_FRESH_MS) return;

            // A combat card's second bar teaches with no participant count at
            // all — it is the tier's level-scaled pool. The first bar (or a
            // skilling bar) is participant-scaled and needs the count.
            // A folded wave's second bar is every monster's summed, and teaches nothing
            const poolTarget =
                kind === 'combat' && readingMonsters(lastSample?.readings?.[0], this._waveCount(tile.name)) === 1
                    ? Number(lastSample?.readings?.[1]?.max)
                    : NaN;
            const usingPool = Number.isFinite(poolTarget) && poolTarget > 0;
            const key = String(tile.name || '')
                .trim()
                .toLowerCase();

            // Learned on one monster's scale, always. A graft is the wave's
            // sum and is divided back down by the wave's count — and only a
            // whole wave teaches: one slot of two Badgers after a refresh is
            // 485,760 of a 971,520 wave, and learning off it gave a base the
            // whole wave then "explained" as T12
            let monsters = 1;
            const bossReading = kind === 'combat' ? lastSample?.readings?.[0] : null;
            if (!usingPool && typeof bossReading?.source === 'string') {
                // A tagged reading must say how much of the wave it is, and
                // be all of it
                const count = Number(bossReading.waveCount) || this._waveCount(key);
                const slots = Number(bossReading.slots);
                if (!(count > 0) || !(slots >= count)) return;
                monsters = count;
            }
            const target = usingPool ? poolTarget : analysis.total / monsters;
            if (!Number.isFinite(target)) return;
            if (!usingPool && !(participants > 0)) return;
            const scaledBy = usingPool ? 0 : participants;

            // A base in hand that explains the bar is kept: relearning on a
            // stale badge is how a constant drifts. Not when the game is
            // stating the tier this moment and the held base puts the bar on a
            // different one — that base is wrong, and keeping it is how a bad
            // one learned once stayed for good
            const heldEntry = this.workBases[key];
            const held = this._workBaseTrusted(key, heldEntry) ? heldEntry?.baseWork : null;
            const heldTier = Number.isFinite(held)
                ? tierFromWorkTarget({ target, baseWork: held, participants: scaledBy, kind })
                : null;
            // A grafted pool carries the tier the stream stated with it. When
            // the analysis has moved past it — the floor or the badge on T+1
            // while the newest whole pool is still T's, because T+1's first
            // pool was partial and refused — the pair describes two tiers and
            // teaches nothing at all
            const poolTier =
                bossReading?.source === 'pool' && Number.isFinite(bossReading.tier) ? bossReading.tier : null;
            if (poolTier !== null && poolTier !== analysis.tier) return;

            // Only a tier stated for this very bar may overrule a held base: the
            // socket's statement for this pool, or a graft whose own stated tier
            // is the analysed one. The stream's floor alone is not — at a tier
            // clear it names T+1 while the DOM bar still shows T's pool, and
            // relearning off that pair is a base ~9% wrong
            const statedForBar = analysis.tierMatchesBar === true || poolTier === analysis.tier;
            if (heldTier !== null && (!statedForBar || heldTier === analysis.tier)) return;

            const baseWork = baseWorkFromObservations([{ tier: analysis.tier, total: target }], scaledBy, kind);
            if (!Number.isFinite(baseWork) || baseWork <= 0) return;

            this.workBases = {
                ...this.workBases,
                [key]: {
                    baseWork,
                    scale: WORK_BASE_SCALE,
                    version: WORK_BASE_VERSION,
                    tier: analysis.tier,
                    target: analysis.total,
                    monsters,
                    participants,
                    learnedAt: now,
                },
            };
            saveWorkBases(this.workBases, { keep: (name, entry) => this._workBaseTrusted(name, entry) }).catch(
                () => {}
            );
        } catch (error) {
            console.error('[GuildTrials] Learning a work base failed:', error);
        }
    }

    /**
     * Whether a card is the one the watched figures belong to.
     *
     * Ranked rather than decided, because the guild-report context is pushed
     * once per combat card and the last one used to win — which on a two-combat
     * week meant the alphabetically-later trial narrated somebody else's fight.
     * A watched identity outranks everything; failing that, the card with live
     * readings; failing that, the card that has actually banked something.
     *
     * @param {Object} tile - The card
     * @param {Object} analysis - From `analyseTrial`
     * @returns {number} 0 when it has no claim at all
     */
    _contextRank(tile, analysis) {
        const watched = this.watchedPool?.encounter || null;
        if (watched) return encounterOf(tile.name) === watched ? 3 : 0;
        if (tile.readings?.length) return 2;
        return analysis?.tiersClearedSoFar > 0 ? 1 : 0;
    }

    /**
     * Put the watched pool on the combat card that has no reading of its own.
     *
     * Additive only: a card the game is already drawing a bar on keeps its own
     * numbers, so the two sources can never disagree on screen. What this covers
     * is the Trials tab, where the combat card carries a level and no bar at all
     * and every projection therefore said "measuring…" for the whole hour.
     *
     * @param {Object} tile - A card from `readTrialTiles`
     * @param {Object|null} pool - From {@link _spectatedPool}
     * @returns {Object} The card, with the reading attached when it had none
     */
    _withSpectatedPool(tile, pool) {
        if (!pool || tile.kind !== 'combat' || tile.readings?.length) return tile;
        // The reading belongs to the encounter that was watched and to no other.
        // A week with two combat trials has two barless cards, and standing in
        // for both put a Chameleon fight's pool on the Hedgehog card — which
        // then reported it under Hedgehog's name, tier ladder and banked count
        if (!pool.encounter || encounterOf(tile.name) !== pool.encounter) return tile;

        // The pool is the wave's sum, and only the *whole* wave is a reading
        // of anything. After a refresh mid-tier the stream names one Badger
        // before the other, and a one-slot pool grafted as the wave was filed
        // as the tier's total, taught a work base half the wave's, and paired
        // with the next whole reading as a tier clear
        const waveCount = this._waveCount(tile.name);
        const slots = Number.isFinite(pool.slots) ? pool.slots : null;
        if (waveCount !== null && slots !== null && slots < waveCount) return tile;

        return {
            ...tile,
            // Tagged as the wave's sum, with what it summed: the same card is
            // also read off one monster's DOM bar, on a different scale
            readings: [
                {
                    current: pool.current,
                    max: pool.max,
                    source: 'pool',
                    ...(slots !== null ? { slots } : {}),
                    ...(waveCount !== null ? { waveCount } : {}),
                    // The tier the stream stated with this very pool, so a
                    // later reader can tell it from the tier the analysis is on
                    ...(Number.isFinite(pool.tier) ? { tier: pool.tier } : {}),
                },
            ],
            spectatedTier: Number.isFinite(pool.tier) ? pool.tier : null,
            // The stream states the tier the same way the skilling socket does
            // (`new_battle.tier`), and it is persisted the same way — as
            // `liveTier`, paired with the boss health it was stated for, so it
            // expires the moment a cleared tier moves the bar's maximum on.
            // Without this a spectated combat trial's stated tier reached the
            // observation filing and never the analysis, and the card read
            // "tier not seen yet" through a fight whose tier was on the wire.
            ...(Number.isFinite(pool.tier)
                ? { socketTier: pool.tier, socketTierTarget: Number.isFinite(pool.max) ? pool.max : null }
                : {}),
        };
    }

    /**
     * Say what a combat card's own boss bar sums.
     *
     * The DOM's bars are folded per wave by `mergeWaveTiles` — both Trial
     * Badger cards into one 971,520 reading — but a wave whose second card has
     * not mounted is one Badger's 485,760 under the same key. Both are filed,
     * and the work ladder and the damage rate must know which they hold, so the
     * reading carries its card count and the wave's monster count, as a graft
     * does. A reading that already says (the graft) is left alone.
     *
     * @param {Object} tile - A card, after any graft
     * @returns {Object} The card, its boss reading tagged
     */
    _withWaveScale(tile) {
        const reading = tile?.readings?.[0];
        if (tile?.kind !== 'combat' || !reading || typeof reading.source === 'string') return tile;
        const waveCount = this._waveCount(tile.name);
        return {
            ...tile,
            readings: [
                {
                    ...reading,
                    source: 'cards',
                    slots: Number.isFinite(tile.waveSize) && tile.waveSize > 0 ? tile.waveSize : 1,
                    ...(waveCount !== null ? { waveCount } : {}),
                },
                ...tile.readings.slice(1),
            ],
        };
    }

    /**
     * Where the banked points figure came from, for the tooltip.
     * @param {Array<Object>} trials - This week's trials, as `_render` built them
     * @returns {string} A sentence
     */
    _pointsProvenance(trials) {
        const sources = new Set(trials.map((trial) => trial.points?.source).filter(Boolean));
        const cards =
            'Summed from the points each trial card states — the guild’s own end-of-trial announcement is ' +
            'the sum of exactly these figures, so this is the number that will be paid. They are Guild ' +
            'Points, with the Builder’s Hall bonus already in them; the token rows divide it back out.';

        if (sources.has('game') && sources.size === 1) return cards;
        if (sources.has('game') || sources.has('mixed')) {
            // Two things put a trial in `mixed`, and both are worth a sentence:
            // a card that was never on screen, and a card whose Guild Points are
            // exact but whose *base* had to come off the ladder because the
            // total was banked across a Builder's Hall upgrade
            const upgraded = trials.some((trial) => trial.points?.interpretation === 'mid-trial-upgrade');
            return (
                `${cards} Part of this total is derived from the tier ladder instead — for trials whose card ` +
                'was never on screen' +
                (upgraded
                    ? ', and for the base points behind a card banked across a Builder’s Hall upgrade, which ' +
                      'divides cleanly by neither bonus'
                    : '') +
                '.'
            );
        }
        return (
            'Derived from the tier ladder — 200 + 100 per extra tier for skilling, 400 + 200 for combat, ' +
            'times the Builder’s Hall bonus. Open the Trials tab and the game’s own “N pts” is used instead.'
        );
    }

    /**
     * Follow `guildTrialTracking` for as long as the feature is up.
     *
     * Off stops the trial meter without a reload. The recorder closes its open
     * session first, because that close folds off the still-live breakdown, as on
     * a character switch; then the damage module drops its socket listeners and
     * its tally, so no trial tick is attributed and no personal fight is held back
     * for one. On starts it listening again, re-scoped to this character and guild
     * and re-armed with this week's encounters. The watcher goes with the
     * feature's own cleanup, which stops the module either way.
     * @private
     */
    _followTracking() {
        this.unregister.push(
            config.onSettingChange('guildTrialTracking', (enabled) => {
                try {
                    if (enabled) {
                        guildTrialDamage.initialize();
                        guildTrialDamage.setGuildName?.(this.guildName, this.characterId);
                        this._publishTrialNames();
                        return;
                    }
                    if (guildTrialRecorder.recording) guildTrialRecorder.stop?.('trial tracking switched off');
                    trialHistory.flush();
                    guildTrialDamage.cleanup();
                } catch (error) {
                    console.error('[GuildTrials] Switching trial tracking failed:', error);
                }
            })
        );
    }

    /** Tell the damage tracker which encounters this week's combat trials are */
    _publishTrialNames() {
        const names = Object.values(this.record?.tiles || {})
            .filter((tile) => tile?.kind === 'combat' && tile?.name)
            .map((tile) => tile.name);
        guildTrialDamage.setTrialNames(names);
    }

    cleanup() {
        // Turned off: the held point samples are saved before the record's listeners and timers go
        try {
            this._flushPoints();
        } catch (error) {
            console.error('[GuildTrials] Saving held point samples on cleanup failed:', error);
        }
        unregisterCommand('Trial Damage');
        unregisterCommand('Start trial capture');
        unregisterCommand('Export trial JSON');
        for (const unregister of this.unregister) unregister();
        this.unregister = [];
        this.timers.clearAll();
        this.samplerId = null;
        this.lastTickAt = 0;
        // Re-enabled, the folds are read again rather than trusted from before
        this.foldsHydration = null;
        // Before the breakdown goes: the trial in hand is saved off it — trial-history.js
        trialHistory.stop();
        guildTrialDamage.cleanup();
        guildTrialBossDebuffsUI.cleanup();
        guildTrialUnitGrid.cleanup();
        guildTrialSkilling.cleanup();
        guildTrialStatsModal.cleanup();
        guildTrialRecorder.cleanup();
        // Listeners only; the trace's own memory is stood down by disable(),
        // which is async and so cannot run from this synchronous teardown
        guildTrialTrace.cleanup?.();
        guildTrialAbilitiesFeature.cleanup();
        guildTrialScoreboard.close();
        // Started from `initialize()` and stopped nowhere else: `_forgetCharacter`
        // calls `reset()`, which drops the pending start timer but keeps the chat
        // listener on purpose. With the feature switched off that listener stayed
        // up, so a guild-chat line could still raise a "trial has begun" alert for
        // a feature the player had turned off.
        guildTrialAlerts.cleanup?.();
        // Before the capture's own teardown: the skills tracker's `offCaptured`
        // handle is a subscription *to* `guildLoadoutCapture`, so it gives it
        // back while there is still something to give it back to. Nothing else
        // called this — the switch path uses `forget()`, which keeps the
        // `profile_shared` listener alive on purpose, so turning Guild Trials
        // off mid-session left the tracker recording with the very path that
        // kept its captures fresh now gone.
        guildMemberSkills.cleanup();
        // Once per hold: the registry's cleanup also runs after the setting has already stood the feature down, or
        // for a feature the setting never let start, and a second release would take the guild roster's hold
        if (this._holdsCapture) {
            this._holdsCapture = false;
            guildLoadoutCapture.cleanup();
        }
        this.blockHtml.clear();
        document.querySelectorAll(`.${CSS_CLASS}`).forEach((el) => el.remove());
        restoreFightGrids();
        this._scoreboardTabButton?.remove();
        document.querySelectorAll(`[${SCOREBOARD_TAB_ATTR}]`).forEach((el) => el.remove());
        this._scoreboardTabButton = null;
        this._autoOpenedTrialKey = null;
        this._autoOpenLoaded = false;
        // In-memory only: the persisted copy stays, and the next initialize
        // reads it back
        this.workBases = {};
        this.lastSession = null;
        this.lastSessionChecked = false;
        this.initialized = false;
        // A pull read still in flight from before the cleanup sees this move and takes nothing in
        this._lifetime = (this._lifetime || 0) + 1;
    }
}

const guildTrials = new GuildTrials();

/**
 * Stand the feature down, for a character switch or for its own setting going off.
 *
 * Async because the diagnostic trace has to flush the departing character's
 * pending lines under their keys and empty its memory before the arriving
 * character's initialize() reads their own manifest — a trace left in hand
 * makes `_restore()` short-circuit and the two characters share one trace.
 * @returns {Promise<void>}
 */
async function standDownGuildTrials() {
    try {
        closeTrialInputCapture();
        guildTrials.cleanup();
        await guildTrialTrace.disable?.();
    } catch (error) {
        console.error('[Guild Trials] Disable failed part-way:', error);
        guildTrials.initialized = false;
    }
}

export default {
    name: 'Guild Trials',
    initialize: () => guildTrials.initialize(),
    cleanup: standDownGuildTrials,
};

export { guildTrials };
