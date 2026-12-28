/**
 * Guild XP Display
 * Injects XP/hr stats, charts, and sortable columns into
 * the Guild Overview, Members, and Guild Leaderboard tabs.
 */

import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { markAsProfileLink } from '../chat/chat-profile-link.js';
import { guildXPTracker } from './guild-xp-tracker.js';
import { idleWeekEnabled, nowMs, onIdleWeekWritten, readIdleWeek, summarizeWeek } from './guild-idle-week.js';
import { findTrialsRoot, isTrialsSetupTab } from './guild-trials-scrape.js';
import {
    ensureTrialMaxxingStyle,
    gameStatusRow,
    liftAboveTrialMaxxingIntro,
    removeTrialMaxxingStyle,
    unfollowTrialMaxxingIntro,
    syncTrialMaxxingTable,
} from '../../utils/trialmaxxing-dom.js';
import { GAME_TILE_CSS } from '../../utils/game-look.js';
import { BUILDING_PATTERNS, readBuildingBonus } from './guild-trials-store.js';
import { formatDateTime } from '../../utils/formatters.js';
import { openPlayerProfile } from '../../utils/profile-command.js';
import storage from '../../core/storage.js';
import { saveCollapsed, wasCollapsed } from '../../utils/panel-geometry.js';

import { createTimerRegistry } from '../../utils/timer-registry.js';
import { fNum, rankBadge, addColumn, makeColumnSortable, readMemberName } from '../../utils/table-columns.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { nameMap } from './name-key.js';

/** Whether the trial-signups block is folded; hydrated from storage, survives redraws */
let trialSignupsCollapsed = false;
let trialSignupsHydration = null;
function hydrateTrialSignupsCollapsed() {
    // Memoised as the promise, not a flag: the first render draws before the
    // read lands, and needs something to await so it can apply the remembered
    // fold — a boolean latch left it drawn unfolded on every reload
    if (!trialSignupsHydration) {
        trialSignupsHydration = (async () => {
            try {
                trialSignupsCollapsed = (await storage.get('guildTrialSignupsCollapsed', 'settings', false)) === true;
            } catch {
                /* an unreadable preference is just the default */
            }
        })();
    }
    return trialSignupsHydration;
}

const CSS_PREFIX = 'mwi-guild-xp';
/** Below this a rate is labeled with its span, and nothing is projected from it */
const SHORT_SPAN_MS = 15 * 60 * 1000;

/**
 * The Overview blocks a player can fold, each remembered on this device (panel-geometry's collapsed flag, under
 * `guildOverview:<key>`). `idleWeek` is the This week table inside the Idle members block.
 */
export const OVERVIEW_FOLD_KEYS = ['lastHour', 'lastDay', 'week', 'archives', 'idle', 'idleWeek'];
const foldStoreKey = (key) => `guildOverview:${key}`;

/**
 * A block's label as a fold header: a chevron, the label, and a summary shown only while folded.
 * @param {string} key - One of OVERVIEW_FOLD_KEYS
 * @param {string} labelHTML - The label, as HTML
 * @param {string} [summary] - Text shown after the label while folded (the block's headline figure)
 * @returns {string} HTML
 */
function foldHeaderHTML(key, labelHTML, summary = '') {
    const summaryHTML = summary ? `<span data-fold-summary style="display: none;"> · ${summary}</span>` : '';
    return `<div class="GuildPanel_label__-A63g" data-fold-key="${key}" style="cursor: pointer; user-select: none;"><span data-fold-chevron style="display: inline-block; width: 1em;">▾</span>${labelHTML}${summaryHTML}</div>`;
}

// ─── Formatting helpers ─────────────────────────────────────────────────────

/**
 * " · as of 14:05" for the idle list's header: guildmates' actions arrive with the login snapshot and roster
 * refreshes, not as they change, so the list is only as fresh as the last roster. The date is added when the
 * roster is from another day.
 * @param {number|null|undefined} at - When the roster was sent (epoch ms)
 * @param {number} [now] - Clock
 * @returns {string} HTML, or '' when no time is known
 */
export function rosterAsOfHTML(at, now = Date.now()) {
    if (!Number.isFinite(at) || at <= 0) return '';
    const when = new Date(at);
    const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const sameDay = when.toDateString() === new Date(now).toDateString();
    const label = sameDay ? time : `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
    return `<span data-idle-as-of style="font-weight: normal; color: var(--color-space-300);" title="Members' actions as the game last sent them (at login or a roster refresh); the game does not send them as they change."> · as of ${label}</span>`;
}

/**
 * Format a duration in ms to a human-readable string.
 * @param {number} rawMs
 * @returns {string}
 */
function formatTimeLeft(rawMs) {
    const m1 = 60 * 1000;
    const h1 = 60 * 60 * 1000;
    const d1 = 24 * 60 * 60 * 1000;
    const w1 = 7 * d1;

    // Rounded up as a whole: rounding the minutes alone wrote "1 hour 60 minutes"
    const ms = Math.ceil(rawMs / m1) * m1;
    const w = Math.floor(ms / w1);
    const d = Math.floor((ms % w1) / d1);
    const h = Math.floor((ms % d1) / h1);
    const m = Math.floor((ms % h1) / m1);

    const s = (n) => (n === 1 ? '' : 's');
    const parts = [];

    if (w >= 1) parts.push(`${w} week${s(w)}`);
    if (d >= 1) parts.push(`${d} day${s(d)}`);
    if (ms < w1 && h >= 1) parts.push(`${h} hour${s(h)}`);
    if (ms < 6 * h1 && m >= 1) parts.push(`${m} minute${s(m)}`);

    return parts.join(' ') || '< 1 minute';
}

// ─── Chart rendering ────────────────────────────────────────────────────────

/**
 * Build a bar chart HTML string from chart data.
 * @param {Array<{t: number, tD: number, xpH: number}>} chart
 * @returns {string} HTML
 */
function buildChart(chart) {
    if (chart.length === 0) return '<div style="color: var(--color-disabled);">Not enough data for chart</div>';

    // Truncate outliers at 2x the median
    let maxXPH = 0;
    let tDSum = 0;
    let hasTruncated = false;

    if (chart.length >= 2) {
        const sorted = chart.slice().sort((a, b) => a.xpH - b.xpH);
        const per50 = sorted[Math.floor(chart.length / 2)].xpH;

        for (const d of chart) {
            if (d.xpH > per50 * 2) {
                d.truncated = true;
                hasTruncated = true;
            }
        }
    }

    for (const d of chart) {
        tDSum += d.tD;
        if (!d.truncated) {
            maxXPH = Math.max(maxXPH, d.xpH);
        }
    }

    if (hasTruncated) {
        maxXPH *= 1.1;
    }

    if (maxXPH <= 0) return '';

    const minT = chart[0].t;
    const maxT = chart[chart.length - 1].t;

    // Horizontal legend (day boundaries)
    const hLegend = [];
    const lastDayStart = new Date(maxT);
    lastDayStart.setHours(0, 0, 0, 0);
    let lt = lastDayStart.getTime();

    while (lt > minT) {
        hLegend.unshift({ t: lt });
        lt = new Date(lt);
        lt.setDate(lt.getDate() - 1);
        lt = lt.getTime();
    }

    if (hLegend.length === 0) {
        hLegend.unshift({ t: minT });
    } else if (hLegend[0].t - minT > tDSum / 10) {
        hLegend.unshift({ t: minT });
    }

    if (hLegend.length > 0 && maxT - hLegend[hLegend.length - 1].t > tDSum / 10) {
        hLegend.push({ t: maxT });
    }

    // Build bars
    let barsHTML = '';
    for (const d of chart) {
        const heightPct = ((d.truncated ? maxXPH : d.xpH) / maxXPH) * 100;
        const widthPct = (d.tD / tDSum) * 100;
        const bgStyle = d.truncated
            ? 'background-image: linear-gradient(45deg, var(--color-space-300) 25%, transparent 25%, transparent 50%, var(--color-space-300) 50%, var(--color-space-300) 75%, transparent 75%); background-size: 10px 10px;'
            : 'background-color: var(--color-space-300);';

        barsHTML += `<div class="${CSS_PREFIX}__bar"
            style="height: ${heightPct}%; width: ${widthPct}%; border-right: 1px solid var(--color-space-700); box-sizing: border-box; ${bgStyle}"
            data-xph="${d.xpH}"
            ${d.truncated ? 'data-truncated="true"' : ''}
            data-t="${d.t}"></div>`;
    }

    // Build legend
    let legendHTML = '';
    for (let i = 0; i < hLegend.length; i++) {
        const d = hLegend[i];
        const leftPct = ((d.t - minT) / tDSum) * 100;
        // Clamp first label left-aligned, last label right-aligned, middle labels centered
        let labelTransform = 'translate(-50%, 0)';
        if (i === 0 && leftPct < 10) labelTransform = 'translate(0, 0)';
        else if (i === hLegend.length - 1 && leftPct > 90) labelTransform = 'translate(-100%, 0)';
        legendHTML += `<div style="position: absolute; top: 0; left: ${leftPct}%; flex-direction: column;">
            <div style="width: 1px; height: 8px; background-color: var(--color-space-300);"></div>
            <div style="font-size: 10px; width: 80px; transform: ${labelTransform};">${formatDateTime(new Date(d.t), { includeSeconds: false })}</div>
        </div>`;
    }

    return `
        <div class="${CSS_PREFIX}" style="
            display: grid;
            grid-template-columns: auto auto 1fr;
            grid-template-rows: 1fr auto;
            width: calc(100% - 56px);
            height: calc(100% - 28px * 3 - 14px);
            margin-top: 28px;
            margin-left: 28px;
            gap: 2px;
        ">
            <div style="display: flex; flex-direction: column; justify-content: space-between; height: 100%;">
                <div style="font-size: 10px; transform: translate(0, -50%);">${fNum(maxXPH)}</div>
                <div style="font-size: 10px;">${fNum(maxXPH / 2)}</div>
                <div style="font-size: 10px; transform: translate(0, 50%);">0</div>
            </div>
            <div style="display: flex; flex-direction: column; justify-content: space-between; height: 100%;">
                <div style="width: 8px; height: 1px; background-color: var(--color-space-300);"></div>
                <div style="width: 8px; height: 1px; background-color: var(--color-space-300);"></div>
                <div style="width: 8px; height: 1px; background-color: var(--color-space-300);"></div>
            </div>
            <div style="flex: 1 1; display: flex; align-items: flex-end; height: 100%;">
                ${barsHTML}
            </div>
            <div></div>
            <div></div>
            <div style="flex: 0 0; position: relative; height: 28px; overflow: visible;">
                ${legendHTML}
            </div>
        </div>`;
}

// ─── Display class ──────────────────────────────────────────────────────────

class GuildXPDisplay {
    constructor() {
        this.initialized = false;
        this.unregisterObservers = [];
        this.timerRegistry = createTimerRegistry();
        this._activityCellCache = nameMap();
        /** Overview blocks folded on this device; read once at initialize, so a redraw can apply them at once */
        this._folded = new Set();
    }

    /** Read which Overview blocks were left folded, then redraw an open Overview to match. */
    async _loadFolds() {
        const folded = new Set();
        for (const key of OVERVIEW_FOLD_KEYS) {
            if (await wasCollapsed(foldStoreKey(key))) folded.add(key);
        }
        if (!this.initialized) return;
        this._folded = folded;
        if (folded.size > 0) this._refreshOverviewIfVisible();
    }

    /**
     * Show or hide each fold body under `root` to match the saved state, and wire its header to toggle it.
     * @param {HTMLElement} root - Element holding fold headers
     */
    _applyFolds(root) {
        root.querySelectorAll('[data-fold-key]').forEach((header) => {
            this._showFold(header);
            if (header.dataset.foldWired) return;
            header.dataset.foldWired = '1';
            header.addEventListener('click', (event) => {
                // A name inside a header would be a profile link; only the header itself folds
                if (event.target.closest('[data-profile-link]')) return;
                const key = header.dataset.foldKey;
                const folded = !this._folded.has(key);
                if (folded) this._folded.add(key);
                else this._folded.delete(key);
                this._showFold(header);
                void this._saveFold(key, folded);
            });
        });
    }

    /**
     * Remember one block's fold on this device. A failed write only loses the memory of it, not the fold on screen.
     * @param {string} key - One of OVERVIEW_FOLD_KEYS
     * @param {boolean} folded - Whether it is now folded
     */
    async _saveFold(key, folded) {
        try {
            await saveCollapsed(foldStoreKey(key), folded);
        } catch (error) {
            console.error('[GuildXPDisplay] Saving a fold failed:', error);
        }
    }

    /** @param {HTMLElement} header - A fold header; its body is the sibling marked with the same key */
    _showFold(header) {
        const key = header.dataset.foldKey;
        const folded = this._folded.has(key);
        const body = header.parentElement?.querySelector(`[data-fold-body="${key}"]`);
        if (body) {
            // Back to the body's own display when opened, not '' (the This week columns are a flex row)
            if (body.dataset.foldDisplay === undefined) body.dataset.foldDisplay = body.style.display;
            body.style.display = folded ? 'none' : body.dataset.foldDisplay;
        }
        const chevron = header.querySelector('[data-fold-chevron]');
        if (chevron) chevron.textContent = folded ? '▸' : '▾';
        const summary = header.querySelector('[data-fold-summary]');
        if (summary) summary.style.display = folded ? '' : 'none';
        header.title = folded ? 'Click to show' : 'Click to fold away (remembered on this device)';
        // A whole block shrinks to its header; the This week table folds inside the idle block instead
        if (key === 'idleWeek') return;
        const block = header.closest('.GuildPanel_dataBlock__3qVhK');
        if (!block) return;
        if (block.dataset.foldHeight === undefined) block.dataset.foldHeight = block.style.height || '';
        block.style.height = folded ? 'auto' : block.dataset.foldHeight;
        block.style.minHeight = folded ? '0' : '';
    }

    initialize() {
        if (this.initialized) return;

        // No blanket guildXPDisplay gate here: the Overview idle list, the Trials
        // signup roster/whisper template, and the Members-table extras below are
        // switched by their own settings and must keep working with the XP/hr
        // parts (rates, rankings, weekly chart) turned off. Each render path
        // gates its own XP/hr-only output on guildXPDisplay instead.

        // Watch for Guild panel tabs
        const unregOverview = domObserver.onClass('GuildXPDisplay-Overview', 'GuildPanel_dataGrid', (el) =>
            this._renderOverview(el)
        );
        this.unregisterObservers.push(unregOverview);
        void this._loadFolds();

        // The tally is saved after the roster arrives (storage debounces the write), so a block drawn on that
        // message read the record before it; draw it again once the write commits
        this.unregisterObservers.push(
            onIdleWeekWritten((guildId) => {
                if (String(guildXPTracker.getOwnGuildID()) !== String(guildId)) return;
                const grid = document.querySelector('[class*="GuildPanel_dataGrid"]');
                if (grid?.querySelector('[data-idle-week]')) void this._fillIdleWeek(grid);
            })
        );

        const unregMembers = domObserver.onClass('GuildXPDisplay-Members', 'GuildPanel_membersTable', (el) =>
            this._renderMembers(el)
        );
        this.unregisterObservers.push(unregMembers);

        // Watch for guild leaderboard tab (only process tables inside GuildPanel)
        const unregLeaderboard = domObserver.onClass(
            'GuildXPDisplay-Leaderboard',
            'LeaderboardPanel_leaderboardTable',
            (el) => {
                if (el.closest('[class*="GuildPanel"]')) this._renderGuildLeaderboard(el);
            }
        );
        this.unregisterObservers.push(unregLeaderboard);

        // The trials tab's own container class has never been verified against a
        // live client, and hanging the whole injection off it means one wrong
        // guess takes the block off the screen with nothing logged — which is
        // what happened to `guild-trials.js`. `GuildPanel_tileSummary` is
        // verified and every trial card carries one, so a card appearing is the
        // signal, and `findTrialsRoot` works out what to draw into.
        const unregTrials = domObserver.onClass(
            'GuildXPDisplay-Trials',
            ['GuildPanel_trialsContent', 'GuildPanel_trialsTab', 'GuildPanel_tileSummary'],
            () => {
                const root = findTrialsRoot();
                if (root) this._renderTrialSignups(root);
            }
        );
        this.unregisterObservers.push(unregTrials);

        // Live refresh on data updates
        this._boundRefreshOverview = () => this._refreshOverviewIfVisible();
        this._boundRefreshMembers = () => this._refreshMembersIfVisible();
        this._boundRefreshTrials = () => {
            const el = findTrialsRoot();
            if (el) this._renderTrialSignups(el);
        };
        this._boundRefreshLeaderboard = (data) => {
            if (data?.leaderboardCategory !== 'guild') return;
            // Listeners run while the game is still reading the message, so redraw after it has: it updates
            // the rows in place and would leave guilds new to the page without cells
            clearTimeout(this._leaderboardTimer);
            this._leaderboardTimer = setTimeout(() => this._refreshGuildLeaderboardIfVisible(), 0);
        };

        webSocketHook.on('guild_updated', this._boundRefreshOverview);
        webSocketHook.on('guild_characters_updated', this._boundRefreshOverview);
        webSocketHook.on('guild_characters_updated', this._boundRefreshMembers);
        webSocketHook.on('guild_characters_updated', this._boundRefreshTrials);
        webSocketHook.on('guild_updated', this._boundRefreshTrials);
        webSocketHook.on('guild_trial_signup_updated', this._boundRefreshTrials);
        webSocketHook.on('leaderboard_updated', this._boundRefreshLeaderboard);

        this.unregisterObservers.push(() => {
            webSocketHook.off('guild_updated', this._boundRefreshOverview);
            webSocketHook.off('guild_characters_updated', this._boundRefreshOverview);
            webSocketHook.off('guild_characters_updated', this._boundRefreshMembers);
            webSocketHook.off('guild_characters_updated', this._boundRefreshTrials);
            webSocketHook.off('guild_updated', this._boundRefreshTrials);
            webSocketHook.off('guild_trial_signup_updated', this._boundRefreshTrials);
            webSocketHook.off('leaderboard_updated', this._boundRefreshLeaderboard);
            clearTimeout(this._leaderboardTimer);
        });

        this.initialized = true;

        // Intercept clicks on Weekly XP column before React's string sort fires.
        // Uses document-level capturing so we run before React's delegated handler.
        // Identifies the column by its stable CSS class (not textContent, which changes
        // when the user switches between Status and Contributions tabs on the same DOM element).
        this._weeklyXPSortDir = 'desc';
        this._weeklyXPClickHandler = (e) => {
            const th = e.target.closest('[class*="GuildPanel_weeklyExperience"]');
            if (!th) return;
            e.stopPropagation();
            e.stopImmediatePropagation();

            const table = th.closest('table');
            if (!table) return;
            const thead = table.querySelector('thead tr');
            if (!thead) return;
            const colIdx = Array.from(thead.children).indexOf(th);
            const tbody = table.querySelector('tbody');
            if (!tbody || colIdx < 0) return;

            this._weeklyXPSortDir = this._weeklyXPSortDir === 'desc' ? 'asc' : 'desc';
            const dir = this._weeklyXPSortDir;

            const rows = Array.from(tbody.children);
            rows.sort((a, b) => {
                const av = this._parseWeeklyXP(a.children[colIdx]?.textContent?.trim() || '');
                const bv = this._parseWeeklyXP(b.children[colIdx]?.textContent?.trim() || '');
                return dir === 'asc' ? av - bv : bv - av;
            });
            for (const row of rows) tbody.appendChild(row);
        };
        document.addEventListener('click', this._weeklyXPClickHandler, true);
        this.unregisterObservers.push(() => document.removeEventListener('click', this._weeklyXPClickHandler, true));
    }

    // ─── Overview tab ────────────────────────────────────────────────────────

    _renderOverview(dataGridEl) {
        // Remove previous injection
        dataGridEl.querySelectorAll(`.${CSS_PREFIX}`).forEach((el) => el.remove());

        const guildName = guildXPTracker.getOwnGuildName();
        // The idle list is independent of the guild being tracked by name — but
        // there is currently nothing else to draw without it, so this keeps the
        // pre-existing behavior rather than changing what each part requires.
        if (!guildName) return;

        // The rates, rankings and chart below are the XP/hr parts proper; they
        // stay off when guildXPDisplay is off, same as before this module's
        // other settings were decoupled from it.
        const xpDisplayOn = config.getSetting('guildXPDisplay', true);

        let statsHTML = '';
        let chartHTML = '';
        let archivesHTML = '';
        let rateValue = 0;
        if (xpDisplayOn) {
            const stats = guildXPTracker.getGuildStats(guildName);

            // XP/h stats row
            // Fewer than two readings is no rate at all, which a 0 would state as fact. A rate over a few minutes
            // is one or two grants scaled up, and the last pair can be days apart, so both say their span
            const byHour = stats.lastHourXPH > 0;
            const rateKnown = byHour || stats.lastSpanMs !== 0;
            const rateSpanMs = byHour ? stats.hourSpanMs : stats.lastSpanMs;
            const short = (ms) => ms > 0 && ms < SHORT_SPAN_MS;
            const over = (ms) => ` (over ${formatTimeLeft(ms)})`;
            const rateNote = short(rateSpanMs) || rateSpanMs > 60 * 60 * 1000 ? over(rateSpanMs) : '';
            const rateLabel = `${byHour ? 'Last hour XP/h' : 'Last XP/h'}${rateNote}`;
            const dayLabel = `Last day XP/h${short(stats.daySpanMs) ? over(stats.daySpanMs) : ''}`;
            rateValue = stats.lastHourXPH > 0 ? stats.lastHourXPH : stats.lastXPH;

            const rateText = rateKnown ? fNum(rateValue) : '—';
            const dayText = stats.daySpanMs !== 0 ? fNum(stats.lastDayXPH) : '—';

            statsHTML = `
            <div class="GuildPanel_dataBlockGroup__1d2rR ${CSS_PREFIX}">
                <div class="GuildPanel_dataBlock__3qVhK">
                    ${foldHeaderHTML('lastHour', rateLabel, rateText)}
                    <div class="GuildPanel_value__Hm2I9" data-fold-body="lastHour">${rateText}</div>
                </div>
                <div class="GuildPanel_dataBlock__3qVhK">
                    ${foldHeaderHTML('lastDay', dayLabel, dayText)}
                    <div class="GuildPanel_value__Hm2I9" data-fold-body="lastDay">${dayText}</div>
                </div>
            </div>`;

            // Chart row
            chartHTML = `
            <div class="GuildPanel_dataBlockGroup__1d2rR ${CSS_PREFIX}" style="grid-column: 1 / 3; max-width: none;">
                <div class="GuildPanel_dataBlock__3qVhK" style="height: 240px;">
                    ${foldHeaderHTML('week', 'Last week XP/h')}
                    <div data-fold-body="week">${buildChart(stats.chart)}</div>
                </div>
            </div>`;

            // No projection from a span too short to be a rate
            archivesHTML = this._buildArchivesHTML(short(rateSpanMs) ? 0 : rateValue);
        }

        const idleHTML = this._buildIdleHTML();
        dataGridEl.insertAdjacentHTML('beforeend', statsHTML + archivesHTML + idleHTML + chartHTML);
        this._applyFolds(dataGridEl);

        void this._fillIdleWeek(dataGridEl);

        // Idle names fill "/profile Name" on click, same as chat names do
        dataGridEl.querySelectorAll('[data-idle-member]').forEach((el) => {
            markAsProfileLink(el, el.dataset.idleMember);
        });

        // Attach chart bar event listeners
        dataGridEl.querySelectorAll(`.${CSS_PREFIX}__bar`).forEach((bar) => {
            bar.addEventListener('mouseenter', this._onBarEnter);
            bar.addEventListener('mouseleave', this._onBarLeave);
        });

        if (!xpDisplayOn) return;

        // Time to level and next member slot are both projections off the XP/hr
        // rate above, so they are XP/hr parts too.
        const timeToLevel = guildXPTracker.getTimeToLevel(guildName);
        const nextSlotHTML = this._buildNextMemberSlotHTML(guildXPTracker.getNextMemberSlotETA(guildName));
        if (timeToLevel !== null || nextSlotHTML) {
            const ttlHTML =
                timeToLevel !== null
                    ? `<div class="${CSS_PREFIX}" style="color: var(--color-space-300); font-size: 13px;">${formatTimeLeft(timeToLevel)}</div>`
                    : '';
            // Find the "Exp to Next Level" data block and append
            const dataBlocks = dataGridEl.querySelectorAll('.GuildPanel_dataBlock__3qVhK');
            for (const block of dataBlocks) {
                const label = block.querySelector('.GuildPanel_label__-A63g');
                if (label && label.textContent.includes('Exp to')) {
                    block.insertAdjacentHTML('beforeend', ttlHTML + nextSlotHTML);
                    break;
                }
            }
        }
    }

    /**
     * Build the "Next Guild Level Slot (+1)" line HTML from tracker ETA info.
     * Deliberately never claims to predict Guild Hall capacity increases - only the
     * level-earned +1 base slot, which is the only thing this data can prove.
     * @param {null|{targetLevel: number, xpRemaining: number, status: string, etaMs?: number, rateBasis?: string, rateValue?: number}} slotEta
     * @returns {string} HTML, or '' if unavailable
     */
    _buildNextMemberSlotHTML(slotEta) {
        if (!slotEta) return '';

        let etaText;
        let tooltip = '';
        if (slotEta.status === 'ok') {
            etaText = formatTimeLeft(slotEta.etaMs);
            tooltip = `ETA based on ${slotEta.rateBasis} average: ${fNum(slotEta.rateValue)} XP/h`;
        } else if (slotEta.status === 'zero-rate') {
            etaText = 'no recent gains';
            tooltip = `No guild XP gained in the last ${slotEta.rateBasis === '24h' ? '24 hours' : 'hour'}`;
        } else {
            etaText = 'collecting data';
        }

        return `<div class="${CSS_PREFIX}" style="color: var(--color-space-300); font-size: 13px; margin-top: 4px;"${tooltip ? ` title="${tooltip}"` : ''}>
            <span style="color: #9ca3af;">Next Guild Level Slot (+1):</span> Lv ${slotEta.targetLevel} · ${fNum(slotEta.xpRemaining)} XP remaining · ${etaText}
        </div>`;
    }

    /**
     * What the Archives is worth, without pretending it is missing from the figures.
     *
     * The Archives grants "+5% Guild Experience" per level, and the obvious
     * wiring — multiply the tracked XP by it — would be wrong twice over. Every
     * figure on this panel is a *measurement*: guild XP is read from
     * `guild.experience` and each member's from `guildChar.guildExperience`, and
     * the rates are differences between two of those readings over real time.
     * The game reports XP it has already awarded, so the Archives bonus is
     * inside every one of those numbers before this script ever sees them.
     * Applying it again would inflate the panel by the bonus, and the more a
     * guild had invested in the Archives the more wrong it would be.
     *
     * So the honest use of the bonus is the counterfactual the player cannot
     * measure: what the *next* level would add, at the rate they are already
     * earning. That is a projection and is labelled as one.
     *
     * @param {number} rateValue - The XP/h figure above this row
     * @returns {string} HTML, or '' when no Archives level has been seen
     */
    _buildArchivesHTML(rateValue) {
        try {
            const archives = readBuildingBonus({ pattern: BUILDING_PATTERNS.archives });
            if (!archives.hrid || !(archives.level > 0) || !Number.isFinite(archives.bonus)) return '';

            const perLevel = archives.rules?.bonusPerLevel ?? 0.05;
            const current = Math.round(archives.bonus * 100);
            const next = Math.round((archives.bonus + perLevel) * 100);

            // At the measured rate, one more level is worth this much an hour.
            // Derived from the *base* rate the bonus is applied to, not from the
            // bonused rate, or the step would be overstated by the bonus itself
            const base = Number.isFinite(rateValue) ? rateValue / (1 + archives.bonus) : null;
            const gain = base === null ? null : base * perLevel;

            const detail =
                gain === null || !(gain > 0)
                    ? ''
                    : ` — Lv.${archives.level + 1} would add about ${fNum(Math.round(gain))} XP/h at this rate`;

            return `
            <div class="GuildPanel_dataBlockGroup__1d2rR ${CSS_PREFIX}" style="grid-column: 1 / 3; max-width: none;">
                <div class="GuildPanel_dataBlock__3qVhK" style="padding: 8px 12px; height: auto; min-height: 0;">
                    ${foldHeaderHTML('archives', `Archives Lv.${archives.level} · +${current}% guild XP`)}
                    <div data-fold-body="archives" style="font-size: 12px; line-height: 1.6; color: var(--color-space-300);">
                        Already included in the figures above — the game reports the experience it has awarded,
                        bonus and all${detail} (+${next}% total).
                    </div>
                </div>
            </div>`;
        } catch (error) {
            console.error('[GuildXPDisplay] Reading the Archives bonus failed:', error);
            return '';
        }
    }

    _buildIdleHTML() {
        if (!config.getSetting('guildIdleDisplay', true)) return '';

        const memberList = guildXPTracker.getMemberList();
        if (memberList.length === 0) return '';

        // Idle = no action running (actionType empty) — the same signal the
        // game's Activity column uses. Actions keep running while offline, so
        // online status doesn't matter; hidden-status members are included
        // too since only their action state is shown, not their presence.
        const idleMembers = memberList
            .filter((m) => !m.actionType)
            .sort((a, b) => (b.isOnline ? 1 : 0) - (a.isOnline ? 1 : 0) || a.name.localeCompare(b.name));

        const namesStr =
            idleMembers.length === 0
                ? '<span style="color: var(--color-success);">None</span>'
                : idleMembers
                      .map((m) => {
                          const online = m.isOnline && !m.hideOnlineStatus;
                          const title = m.hideOnlineStatus
                              ? 'No action running'
                              : `${m.isOnline ? 'Online' : 'Offline'}, no action running`;
                          return `<span style="color: ${online ? '#f0a830' : '#8a90a5'}; cursor: pointer;" title="${title}" data-idle-member="${m.name}">${m.name}</span>`;
                      })
                      .join(', ');

        return `
            <div class="GuildPanel_dataBlockGroup__1d2rR ${CSS_PREFIX}" style="grid-column: 1 / 3; max-width: none;">
                <div class="GuildPanel_dataBlock__3qVhK" style="padding: 8px 12px; height: auto; min-height: 0;">
                    ${foldHeaderHTML('idle', `Idle members (${idleMembers.length})${rosterAsOfHTML(guildXPTracker.getMemberListAt?.())}`)}
                    <div data-fold-body="idle">
                    <div style="font-size: 13px; line-height: 1.6; max-height: 120px; overflow-y: auto;">${namesStr}</div>
                    ${idleWeekEnabled() ? '<div data-idle-week style="margin-top: 6px; font-size: 12px; line-height: 1.5; color: var(--color-space-300); overflow-wrap: anywhere; max-height: 240px; overflow-y: auto;"></div>' : ''}
                    </div>
                </div>
            </div>`;
    }

    /**
     * Fill the "This week" line under the idle list from the stored tally. The record is read fresh on every draw
     * (a sync pull may have changed it), and the line is dropped if the panel was redrawn, closed or switched to
     * another guild while the read was in flight.
     * @param {HTMLElement} dataGridEl - The Overview grid the placeholder sits in
     */
    async _fillIdleWeek(dataGridEl) {
        try {
            await this._drawIdleWeek(dataGridEl);
        } catch (error) {
            console.error('[GuildXPDisplay] Drawing the idle week failed:', error);
        }
    }

    /** @param {HTMLElement} dataGridEl - See {@link _fillIdleWeek} */
    async _drawIdleWeek(dataGridEl) {
        const host = dataGridEl.querySelector('[data-idle-week]');
        if (!host) return;
        const guildId = guildXPTracker.getOwnGuildID();
        const roster = guildXPTracker.getMemberList();
        if (guildId == null) return;
        const record = await readIdleWeek(guildId); // never throws; null when unreadable
        if (!host.isConnected || !idleWeekEnabled() || String(guildXPTracker.getOwnGuildID()) !== String(guildId))
            return;
        // Roster not loaded yet: names are unknown, so no block rather than ids
        if (record === null || roster.length === 0) return;

        const now = nowMs();
        const { checks, members } = summarizeWeek(
            record,
            now,
            roster.map((m) => m.characterID)
        );
        const names = new Map(roster.map((m) => [String(m.characterID), m.name]));
        host.title =
            'Checks are taken when a guild roster arrives (your page load or a synced device), at most one per ' +
            '10 minutes, not continuously, so this counts snapshots, not hours. It covers the last 7 days, up to now.';
        host.textContent = '';
        if (checks === 0) {
            host.textContent = 'Last 7 days: no idle checks yet.';
            return;
        }
        const head = document.createElement('div');
        head.dataset.foldKey = 'idleWeek';
        head.style.cssText =
            'font-weight: 600; color: var(--color-space-200, #c8cbe0); cursor: pointer; user-select: none;';
        const chevron = document.createElement('span');
        chevron.dataset.foldChevron = '';
        chevron.style.cssText = 'display: inline-block; width: 1em;';
        head.append(chevron, `Last 7 days · ${checks} check${checks === 1 ? '' : 's'}`);
        host.appendChild(head);
        if (members.length === 0) {
            const none = document.createElement('div');
            none.dataset.foldBody = 'idleWeek';
            none.textContent = 'Nobody was idle.';
            host.appendChild(none);
            this._applyFolds(host);
            return;
        }
        // A table rather than a sentence per member: name, count and time each in a column of their own, so the
        // eye can run down any one of them. Split into two tables side by side (read down the left, then the
        // right) so a long list takes half the height; on a narrow panel the second wraps under the first.
        const cell = (text, extra = '') => {
            const el = document.createElement('span');
            el.textContent = text;
            if (extra) el.style.cssText = extra;
            return el;
        };
        const headStyle = 'font-size: 11px; color: var(--color-space-400, #8a90a5);';
        const buildTable = (rows) => {
            const table = document.createElement('div');
            table.dataset.idleWeekTable = '';
            table.style.cssText =
                'display: grid; grid-template-columns: auto auto auto auto; column-gap: 10px; row-gap: 1px; ' +
                'width: max-content; max-width: 100%; text-align: left; align-items: center;';
            table.append(
                cell('Member', headStyle),
                cell('Idle', `${headStyle} grid-column: span 2;`),
                cell('Last idle', headStyle)
            );
            for (const row of rows) {
                // A rolling week can hold today's weekday twice (today, and the same day last week), so today is
                // named as such
                const lastDate = new Date(row.lastIdleAt);
                const time = lastDate.toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
                const last =
                    lastDate.toDateString() === new Date(now).toDateString()
                        ? `Today ${time}`
                        : `${lastDate.toLocaleString(undefined, { weekday: 'short' })} ${time}`;
                const name = names.get(row.id);
                const who = cell(name || row.id, 'overflow-wrap: anywhere;');
                who.dataset.idleRow = '';
                // Same profile link as the idle names above (a member no longer in the roster has no name to open)
                if (name) markAsProfileLink(who, name);
                const count = cell(
                    `${row.idle} / ${row.seen}`,
                    'text-align: right; font-variant-numeric: tabular-nums;'
                );
                count.title = `Idle in ${row.idle} of the ${row.seen} checks taken while they were in the guild`;
                const bar = document.createElement('span');
                bar.style.cssText =
                    'display: inline-block; width: 36px; height: 6px; border-radius: 3px; ' +
                    'background: rgba(255, 255, 255, 0.12); overflow: hidden;';
                const fill = document.createElement('span');
                const share = row.seen > 0 ? Math.min(1, row.idle / row.seen) : 0;
                fill.style.cssText = `display: block; height: 100%; width: ${Math.round(share * 100)}%; background: #f0a830;`;
                bar.appendChild(fill);
                table.append(who, count, bar, cell(last, 'font-variant-numeric: tabular-nums;'));
            }
            return table;
        };
        const wrap = document.createElement('div');
        wrap.dataset.idleWeekColumns = '';
        wrap.dataset.foldBody = 'idleWeek';
        wrap.style.cssText =
            'display: flex; flex-wrap: wrap; justify-content: center; align-items: flex-start; ' +
            'column-gap: 32px; row-gap: 6px; margin-top: 4px;';
        // A short list stays one table; two halves of two rows each would only scatter it
        const half = members.length > 4 ? Math.ceil(members.length / 2) : members.length;
        wrap.appendChild(buildTable(members.slice(0, half)));
        if (half < members.length) wrap.appendChild(buildTable(members.slice(half)));
        host.appendChild(wrap);
        this._applyFolds(host);
    }

    _refreshOverviewIfVisible() {
        const dataGridEl = document.querySelector('[class*="GuildPanel_dataGrid"]');
        if (dataGridEl) {
            this._renderOverview(dataGridEl);
        }
    }

    // ─── Members tab ─────────────────────────────────────────────────────────

    _renderMembers(el) {
        // The class watched for is also part of the table's container's (`GuildPanel_membersTableContainer`), so
        // both arrive here: everything hangs off the table, once
        const tableEl = el.closest('table') || el.querySelector('table');
        if (!tableEl) return;

        // Another script can take the table over, and let go of it, at any time after we drew
        if (!tableEl._mwiBesideObserver) {
            // At most one pass a frame, so that whatever it may one day disagree with cannot freeze the page
            let frame = null;
            const beside = new MutationObserver(() => {
                frame ??= requestAnimationFrame(() => {
                    frame = null;
                    syncTrialMaxxingTable(tableEl, CSS_PREFIX);
                });
            });
            beside.observe(tableEl, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
            tableEl._mwiBesideObserver = beside;
            this.unregisterObservers.push(() => {
                beside.disconnect();
                if (frame !== null) cancelAnimationFrame(frame);
                delete tableEl._mwiBesideObserver;
            });
        }

        // Skip if already injected
        if (tableEl.querySelector(`.${CSS_PREFIX}`)) return;

        // Set up a tab-switch observer once per table element.
        // React reuses the same DOM element across the Status/Contributions tabs,
        // updating header text in place. We detect that by watching the thead for
        // changes to game-owned headers, then re-inject our columns for the new view.
        if (!tableEl._mwiTabObserver) {
            const theadTrEl = tableEl.querySelector('thead tr');
            if (theadTrEl) {
                const getGameHeaders = () =>
                    Array.from(theadTrEl.children)
                        .filter((th) => !th.classList.contains(CSS_PREFIX))
                        .map((th) => th.textContent.trim())
                        .join('|');
                let lastHeaders = getGameHeaders();

                const obs = new MutationObserver(() => {
                    const cur = getGameHeaders();
                    if (cur === lastHeaders) return;
                    lastHeaders = cur;
                    tableEl.querySelectorAll(`.${CSS_PREFIX}`).forEach((el) => el.remove());
                    setTimeout(() => {
                        this._injectMembersColumns(tableEl);
                        this._highlightMembersRows(tableEl);
                        // In the same task as the new headers, before anything else can read their arrows
                        syncTrialMaxxingTable(tableEl, CSS_PREFIX);
                    }, 50);
                });
                obs.observe(theadTrEl, { childList: true, subtree: true, characterData: true });
                tableEl._mwiTabObserver = obs;
                this.unregisterObservers.push(() => obs.disconnect());
            }
        }

        this._injectMembersColumns(tableEl);
        this._highlightMembersRows(tableEl);
        syncTrialMaxxingTable(tableEl, CSS_PREFIX);
    }

    _injectMembersColumns(tableEl) {
        const guildID = guildXPTracker.getOwnGuildID();
        if (!guildID) return;

        const memberList = guildXPTracker.getMemberList();
        if (memberList.length === 0) return;

        // Widen the container
        // The table's own class holds "GuildPanel_membersTab" too, so its container is asked for by name first
        const containerEl =
            tableEl.closest('[class*="GuildPanel_membersTableContainer"]') ||
            tableEl.closest('[class*="GuildPanel_membersTab"]');
        if (containerEl) {
            containerEl.style.maxWidth = '1100px';
        }

        // Build name → characterID map from table rows
        const tbodyEl = tableEl.querySelector('tbody');
        if (!tbodyEl) return;

        const rows = Array.from(tbodyEl.children);
        const nameToCharId = nameMap();
        for (const member of memberList) {
            nameToCharId[member.name] = member.characterID;
        }

        // Calculate stats for each row
        const allStats = [];
        for (const row of rows) {
            const name = readMemberName(row.children[0]);
            const charId = nameToCharId[name];
            const memberStats = charId ? guildXPTracker.getMemberStats(charId) : { lastXPH: 0, lastDayXPH: 0 };
            const meta = charId ? guildXPTracker.getMemberMeta(charId) : null;
            const xp = charId ? guildXPTracker.getMemberXP(charId) : 0;

            allStats.push({
                name,
                charId,
                lastXPH: memberStats.lastXPH,
                lastDayXPH: memberStats.lastDayXPH,
                gameMode: meta?.gameMode || 'standard',
                joinTime: meta?.joinTime || null,
                xp: xp || 0,
                inactiveTime: meta?.inactiveTime || null,
                isOnline: meta?.isOnline || false,
                hideOnlineStatus: meta?.hideOnlineStatus || false,
            });
        }

        // Compute rankings
        const byLastXPH = allStats.slice().sort((a, b) => b.lastXPH - a.lastXPH);
        const byLastDayXPH = allStats.slice().sort((a, b) => b.lastDayXPH - a.lastDayXPH);
        for (let i = 0; i < byLastXPH.length; i++) byLastXPH[i].lastXPH_rank = i + 1;
        for (let i = 0; i < byLastDayXPH.length; i++) byLastDayXPH[i].lastDayXPH_rank = i + 1;

        const theadTr = tableEl.querySelector('thead tr');
        if (!theadTr) return;

        // Find Activity column index — its presence indicates the Status tab.
        const activityIndex = Array.from(theadTr.children).findIndex((el) => el.textContent.trim() === 'Activity');
        const isStatusTab = activityIndex >= 0;
        const insertAfter = theadTr.children.length - 1;

        const gameModes = { standard: 'MC', ironcow: 'IC', legacy_ironcow: 'LC' };
        const showGameMode = config.getSetting('guildMembersShowGameMode', false);
        const showJoined = config.getSetting('guildMembersShowJoined', true);
        // Last XP/h and Last day XP/h are XP/hr-rate columns — they stay off with
        // guildXPDisplay off, independent of their own column setting.
        const xpDisplayOn = config.getSetting('guildXPDisplay', true);
        const showLastXPH = xpDisplayOn && config.getSetting('guildMembersShowLastXPH', true);
        const showLastDayXPH = xpDisplayOn && config.getSetting('guildMembersShowLastDayXPH', true);
        const activityTab = config.getSettingValue('guildMembersActivityTab', 'contributions');

        // Joined column — Status tab only
        if (isStatusTab) {
            // Snapshot the game's native Activity cell HTML for each member so we can
            // replay it verbatim on the Contributions tab (sprites, "Xd ago" text, etc.)
            const activityColIdx = activityIndex;
            for (const row of rows) {
                const name = readMemberName(row.children[0]);
                const cell = row.children[activityColIdx];
                if (name && cell) {
                    this._activityCellCache[name] = cell.innerHTML;
                }
            }

            let styleEl = document.getElementById('mwi-guild-activity-hide');
            if (!styleEl) {
                styleEl = document.createElement('style');
                styleEl.id = 'mwi-guild-activity-hide';
                document.head.appendChild(styleEl);
            }
            if (activityTab === 'contributions') {
                styleEl.textContent = `
                    [class*="GuildPanel_activity"] { display: none !important; }`;
            } else {
                styleEl.textContent = '';
            }

            if (showGameMode) {
                addColumn(tableEl, CSS_PREFIX, {
                    name: 'Game Mode',
                    insertAfter,
                    data: allStats.map((s) => s.gameMode),
                    format: (v) => gameModes[v] || v || '',
                    makeSortable: true,
                    sortId: 'gameMode',
                    sortData: allStats.map((s) => s.gameMode || ''),
                });
            }

            if (showJoined) {
                addColumn(tableEl, CSS_PREFIX, {
                    name: 'Joined',
                    insertAfter,
                    data: allStats.map((s) => s.joinTime),
                    format: (v) =>
                        v
                            ? `<span style="white-space: nowrap;">${formatDateTime(new Date(v), { includeTime: false, includeYear: true })}</span>`
                            : '',
                    makeSortable: true,
                    sortId: 'joinTime',
                    sortData: allStats.map((s) => (s.joinTime ? +new Date(s.joinTime) : 0)),
                });
            }
            return;
        }

        // Contributions tab columns
        let colOffset = 0;

        if (showLastXPH) {
            addColumn(tableEl, CSS_PREFIX, {
                name: 'Last XP/h',
                insertAfter: insertAfter + colOffset,
                data: allStats.map((s) => s.lastXPH),
                format: (v, i) => {
                    if (!v || v <= 0) return '';
                    return `${fNum(v)} ${rankBadge(allStats[i].lastXPH_rank)}`;
                },
                makeSortable: true,
                sortId: 'lastXPH',
                sortData: allStats.map((s) => s.lastXPH),
            });
            colOffset++;
        }

        // Last day XP/h column — Contributions tab
        if (showLastDayXPH) {
            addColumn(tableEl, CSS_PREFIX, {
                name: 'Last day XP/h',
                insertAfter: insertAfter + colOffset,
                data: allStats.map((s) => s.lastDayXPH),
                format: (v, i) => {
                    if (!v || v <= 0) return '';
                    return `${fNum(v)} ${rankBadge(allStats[i].lastDayXPH_rank)}`;
                },
                makeSortable: true,
                sortId: 'lastDayXPH',
                sortData: allStats.map((s) => s.lastDayXPH),
            });
            colOffset++;
        }

        // Activity column — Contributions tab (uses cached HTML from game's Status tab render)
        if (activityTab !== 'status') {
            addColumn(tableEl, CSS_PREFIX, {
                name: 'Activity',
                insertAfter: insertAfter + colOffset,
                data: allStats.map((s) => ({
                    cached: this._activityCellCache[s.name] ?? null,
                    inactiveTime: s.inactiveTime,
                    isOnline: s.isOnline,
                    hide: s.hideOnlineStatus,
                })),
                format: (v) => {
                    if (v.cached !== null) return v.cached;
                    // Fallback: text-based when Status tab hasn't been visited this session
                    if (v.hide) return '–';
                    if (v.isOnline) return '<span style="color:#4ade80; font-size:14px;" title="Online">●</span>';
                    if (!v.inactiveTime) return '–';
                    const ms = Date.now() - new Date(v.inactiveTime).getTime();
                    const days = Math.floor(ms / 86400000);
                    const hours = Math.floor(ms / 3600000);
                    const mins = Math.floor(ms / 60000);
                    if (days > 0) return `${days}d ago`;
                    if (hours > 0) return `${hours}h ago`;
                    return mins > 0 ? `${mins}m ago` : 'just now';
                },
                makeSortable: true,
                sortId: 'activityTime',
                sortData: allStats.map((s) => {
                    if (s.hideOnlineStatus) return Infinity;
                    if (s.isOnline) return 0;
                    if (!s.inactiveTime) return Infinity;
                    return Date.now() - new Date(s.inactiveTime).getTime();
                }),
            });
        }

        // Make existing columns sortable
        const nameHeader = theadTr.children[0];
        if (nameHeader && !nameHeader.querySelector('.mwi-col-sort-icon')) {
            makeColumnSortable(nameHeader, {
                sortId: 'name',
                valueGetter: (trEl) => readMemberName(trEl.children[0]),
            });
        }

        // Guild Exp column
        const expHeader = Array.from(theadTr.children).find((el) => el.textContent.includes('Guild Exp'));
        if (expHeader && !expHeader.querySelector('.mwi-col-sort-icon')) {
            makeColumnSortable(expHeader, {
                sortId: 'xp',
                valueGetter: (trEl) => {
                    const name = readMemberName(trEl.children[0]);
                    const stat = allStats.find((s) => s.name === name);
                    return stat?.xp || 0;
                },
            });
        }

        // Role column
        const rolePriority = { Leader: 1, General: 2, Officer: 3, Member: 4 };
        const roleHeader = Array.from(theadTr.children).find((el) => el.textContent.trim() === 'Role');
        if (roleHeader && !roleHeader.querySelector('.mwi-col-sort-icon')) {
            const roleColIndex = Array.from(theadTr.children).indexOf(roleHeader);
            makeColumnSortable(roleHeader, {
                sortId: 'role',
                valueGetter: (trEl) => {
                    const text = trEl.children[roleColIndex]?.textContent?.trim() || '';
                    return rolePriority[text] ?? 99;
                },
            });
        }

        // Activity column
        const activityHeader = Array.from(theadTr.children).find((el) => el.textContent.trim() === 'Activity');
        if (activityHeader && !activityHeader.querySelector('.mwi-col-sort-icon')) {
            makeColumnSortable(activityHeader, {
                sortId: 'activity',
                valueGetter: (trEl) => {
                    const cell = trEl.children[Array.from(theadTr.children).indexOf(activityHeader)];
                    if (!cell) return Infinity;
                    const text = cell.textContent?.trim() || '';
                    // Parse "Xd ago" format
                    const daysMatch = text.match(/(\d+)d\s*ago/);
                    if (daysMatch) return parseInt(daysMatch[1], 10) * 1440;
                    // Active players with SVG activity icons — group by href fragment
                    const useEl = cell.querySelector('use');
                    if (useEl) {
                        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
                        return href;
                    }
                    // Fallback
                    return text || Infinity;
                },
            });
        }

        // Status column
        const statusHeader = Array.from(theadTr.children).find((el) => el.textContent.trim() === 'Status');
        if (statusHeader && !statusHeader.querySelector('.mwi-col-sort-icon')) {
            makeColumnSortable(statusHeader, {
                sortId: 'status',
                valueGetter: (trEl) => {
                    const statusColIndex = Array.from(theadTr.children).indexOf(statusHeader);
                    const text = trEl.children[statusColIndex]?.textContent?.trim() || '';
                    return text === 'Online' ? 0 : 1;
                },
            });
        }

        // Weekly XP numeric sort is handled by a document-level capturing interceptor
        // in initialize() — see _weeklyXPClickHandler.
    }

    _highlightMembersRows(tableEl) {
        const tbodyEl = tableEl.querySelector('tbody');
        if (!tbodyEl) return;
        const rows = Array.from(tbodyEl.children);
        const theadTr = tableEl.querySelector('thead tr');

        // Highlight self-player row
        const selfName = dataManager.getCurrentCharacterName();
        if (selfName) {
            for (const row of rows) {
                if (readMemberName(row.children[0]) === selfName) {
                    row.style.backgroundColor = 'rgba(74, 222, 128, 0.1)';
                    break;
                }
            }
        }

        // Highlight inactive players using whichever Activity column is present
        // (game's on Status tab, or our injected one on Contributions tab)
        const activityHeader =
            theadTr && Array.from(theadTr.children).find((el) => el.textContent.trim() === 'Activity');
        if (activityHeader) {
            const actColIndex = Array.from(theadTr.children).indexOf(activityHeader);
            for (const row of rows) {
                if (selfName && readMemberName(row.children[0]) === selfName) continue;
                const cell = row.children[actColIndex];
                if (!cell) continue;
                const text = cell.textContent?.trim() || '';
                const daysMatch = text.match(/(\d+)d\s*ago/);
                if (daysMatch) {
                    const days = parseInt(daysMatch[1], 10);
                    row.style.backgroundColor = days >= 10 ? 'rgba(239, 68, 68, 0.15)' : 'rgba(251, 146, 60, 0.12)';
                }
            }
        }
    }

    _refreshMembersIfVisible() {
        // Members tab re-renders fully on data change, so DOM observer will re-fire.
        // No explicit refresh needed.
    }

    // ─── Trials tab ──────────────────────────────────────────────────────────

    _renderTrialSignups(trialsContentEl) {
        if (!config.getSetting('guildTrialSignupDisplay', true)) return;

        // Remove previous injection — everywhere it may have landed, not only
        // under the root being drawn into now, or the copy left on the tab this
        // is no longer allowed to draw on would stay there
        document.querySelectorAll('.mwi-trial-signups').forEach((el) => el.remove());

        // Who has not signed up is a question about the *setup* tab. The root
        // finder answers for either tab, so this drew the roster over the In
        // Progress tab as well — reported after a trial advanced a tier, which
        // is when that tab redraws and the observer fires again.
        if (!isTrialsSetupTab(trialsContentEl)) return;

        const memberList = guildXPTracker.getMemberList();
        if (!memberList.length) return;

        const currentWeek = guildXPTracker.getCurrentWeekStartAt();
        const unsignedSkilling = [];
        const unsignedCombat = [];

        for (const member of memberList) {
            const meta = guildXPTracker.getMemberMeta(member.characterID);
            if (!meta) continue;

            // Members who joined after this week's reset are ineligible until next week
            if (currentWeek && meta.joinTime && new Date(meta.joinTime) >= new Date(currentWeek)) continue;

            const signedUpThisWeek = currentWeek && meta.signupWeekStartAt === currentWeek;

            if (!signedUpThisWeek || !meta.signedUpSkillingTrialHrid) {
                unsignedSkilling.push(meta.name);
            }
            if (!signedUpThisWeek || !meta.signedUpCombatTrialHrid) {
                unsignedCombat.push(meta.name);
            }
        }

        unsignedSkilling.sort((a, b) => a.localeCompare(b));
        unsignedCombat.sort((a, b) => a.localeCompare(b));

        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-trial-signups';
        wrapper.style.cssText = `
            margin: 8px 0 4px;
            padding: 8px 12px;
            ${GAME_TILE_CSS}
            font-size: 12px;
            line-height: 1.6;
            text-align: left;
        `;

        const makeList = (label, names) => {
            const color = names.length === 0 ? '#4ade80' : '#f0a830';
            const nameStr =
                names.length === 0
                    ? 'All signed up ✓'
                    : names
                          .map(
                              (n) =>
                                  `<span class="mwi-trial-name" data-name="${n}" style="cursor:pointer; text-decoration:underline dotted; color:${color};">${n}</span>`
                          )
                          .join('<span style="color:#6b7280;">, </span>');
            return `<div><span style="color:#9ca3af;">${label} (${names.length} unsigned):</span> <span style="color:${color};">${nameStr}</span></div>`;
        };

        // A hundred-name list twice over is most of the tab; it folds from
        // its heading, and the fold is remembered
        const header = document.createElement('div');
        header.style.cssText = 'cursor:pointer; color:#9ca3af; user-select:none;';
        const drawHeader = () => {
            header.textContent =
                `${trialSignupsCollapsed ? '▸' : '▾'} Trial signups — ` +
                `Skilling ${unsignedSkilling.length} · Combat ${unsignedCombat.length} unsigned`;
        };
        drawHeader();
        header.title = 'Click to fold or unfold the unsigned lists. Remembered across reloads.';

        const body = document.createElement('div');
        body.innerHTML = makeList('Skilling', unsignedSkilling) + makeList('Combat', unsignedCombat);
        body.style.display = trialSignupsCollapsed ? 'none' : '';

        // The remembered fold arrives from IndexedDB after the block is
        // already drawn on the first render of a session — apply it when it
        // lands, unless the user has toggled by hand in the meantime (the
        // same late-restore-respects-the-user rule panel-minimize follows)
        let foldInteracted = false;
        hydrateTrialSignupsCollapsed().then(() => {
            if (foldInteracted || !body.isConnected) return;
            body.style.display = trialSignupsCollapsed ? 'none' : '';
            drawHeader();
        });

        header.addEventListener('click', () => {
            foldInteracted = true;
            trialSignupsCollapsed = !trialSignupsCollapsed;
            body.style.display = trialSignupsCollapsed ? 'none' : '';
            drawHeader();
            storage.set('guildTrialSignupsCollapsed', trialSignupsCollapsed, 'settings');
        });

        wrapper.append(header, body);
        ensureTrialMaxxingStyle(CSS_PREFIX);

        // The status row is a place to put this, not a condition for having it.
        // Requiring it meant an unverified class name could withhold the whole
        // block — the list of who has not signed up does not depend on the game
        // drawing a status line above it, and the tab's first card is a
        // perfectly good anchor when there is none.
        const statusRow = gameStatusRow(trialsContentEl);
        const firstCard = trialsContentEl.querySelector('[class*="GuildPanel_tileSummary"]');
        const anchor = firstCard?.closest('[class*="GuildPanel_tile"]:not([class*="GuildPanel_tileSummary"])');
        if (!liftAboveTrialMaxxingIntro(trialsContentEl, wrapper)) {
            if (statusRow) statusRow.insertAdjacentElement('afterend', wrapper);
            else if (anchor) anchor.insertAdjacentElement('beforebegin', wrapper);
            else trialsContentEl.insertAdjacentElement('afterbegin', wrapper);
        }

        wrapper.querySelectorAll('.mwi-trial-name').forEach((el) => {
            el.title = 'Click to draft a whisper. Right-click to open their profile.';
            el.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                openPlayerProfile(el.dataset.name, { logPrefix: 'TrialSignups' });
            });
            el.addEventListener('click', () => {
                const name = el.dataset.name;
                const chatInput = document.querySelector('[class*="Chat_chatInputContainer"] input');
                if (!chatInput) return;
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                const DEFAULT_TEMPLATE = "/w {name} Why haven't you signed up for your trial(s) yet?!";
                let template =
                    config.getSettingValue('guildTrialWhisperTemplate', DEFAULT_TEMPLATE) || DEFAULT_TEMPLATE;
                if (Array.isArray(template)) {
                    template = template
                        .map((item) => (item.type === 'variable' ? item.key : (item.value ?? '')))
                        .join('');
                }
                setter.call(chatInput, String(template).replace('{name}', name));
                chatInput.dispatchEvent(new Event('input', { bubbles: true }));
                chatInput.focus();
            });
        });
    }

    /**
     * Parse a Weekly XP cell value, handling K (thousands) and M (millions) suffixes.
     * @param {string} raw
     * @returns {number}
     */
    _parseWeeklyXP(raw) {
        const m = raw.match(new RegExp(`^(${gameDigitsSource()})(K|M)?$`, 'i'));
        if (!m) return 0;
        const num = parseGameNumber(m[1]);
        const mult = m[2]?.toUpperCase() === 'M' ? 1_000_000 : m[2]?.toUpperCase() === 'K' ? 1_000 : 1;
        return num * mult;
    }

    // ─── Guild Leaderboard tab ───────────────────────────────────────────────

    _renderGuildLeaderboard(tableEl) {
        // Every column this draws is an XP/hr rate or ranking off it — there is
        // no independent part of the leaderboard injection to keep.
        if (!config.getSetting('guildXPDisplay', true)) return;
        if (tableEl.querySelector(`th.${CSS_PREFIX}`)) return;

        const allHistories = guildXPTracker.getAllGuildHistories();
        if (!allHistories || Object.keys(allHistories).length === 0) return;

        const containerEl = tableEl.closest('[class*="LeaderboardPanel_content"]');
        if (containerEl) containerEl.style.maxWidth = '1000px';

        const tbodyEl = tableEl.querySelector('tbody');
        if (!tbodyEl) return;

        const rows = Array.from(tbodyEl.children);
        const theadTr = tableEl.querySelector('thead tr');
        if (!theadTr) return;

        const allStats = [];
        for (const row of rows) {
            const name = readMemberName(row.children[1]);
            const stats = name ? guildXPTracker.getGuildStats(name) : { lastXPH: 0, lastDayXPH: 0 };
            allStats.push({ name, lastXPH: stats.lastXPH, lastDayXPH: stats.lastDayXPH });
        }

        const byLastXPH = allStats.slice().sort((a, b) => b.lastXPH - a.lastXPH);
        const byLastDayXPH = allStats.slice().sort((a, b) => b.lastDayXPH - a.lastDayXPH);
        for (let i = 0; i < byLastXPH.length; i++) byLastXPH[i].lastXPH_rank = i + 1;
        for (let i = 0; i < byLastDayXPH.length; i++) byLastDayXPH[i].lastDayXPH_rank = i + 1;

        const insertAfter = theadTr.children.length - 1;

        addColumn(tableEl, CSS_PREFIX, {
            name: 'Last XP/h',
            insertAfter,
            data: allStats.map((s) => s.lastXPH),
            format: (v, i) => (!v || v <= 0 ? '' : `${fNum(v)} ${rankBadge(allStats[i].lastXPH_rank)}`),
            makeSortable: true,
            sortId: 'lastXPH',
            skipFirst: true,
            sortData: allStats.map((s) => s.lastXPH),
        });

        addColumn(tableEl, CSS_PREFIX, {
            name: 'Last day XP/h',
            insertAfter: insertAfter + 1,
            data: allStats.map((s) => s.lastDayXPH),
            format: (v, i) => (!v || v <= 0 ? '' : `${fNum(v)} ${rankBadge(allStats[i].lastDayXPH_rank)}`),
            makeSortable: true,
            sortId: 'lastDayXPH',
            skipFirst: true,
            sortData: allStats.map((s) => s.lastDayXPH),
        });

        const rankHeader = Array.from(theadTr.children).find((el) => el.textContent.trim() === 'Rank');
        if (rankHeader && !rankHeader.querySelector('.mwi-col-sort-icon')) {
            makeColumnSortable(rankHeader, {
                sortId: 'rank',
                skipFirst: true,
                valueGetter: (trEl) => {
                    const text = trEl.children[0]?.textContent?.replace(/[^\d]/g, '');
                    return text ? parseInt(text, 10) : 0;
                },
            });
        }
    }

    _refreshGuildLeaderboardIfVisible() {
        const tableEl = document.querySelector('[class*="GuildPanel"] [class*="LeaderboardPanel_leaderboardTable"]');
        if (tableEl) {
            tableEl.querySelectorAll(`th.${CSS_PREFIX}, td.${CSS_PREFIX}`).forEach((el) => el.remove());
            // The fresh headers show no sort; a remembered one would make the first click sort lowest first.
            // The Rank header is the game's own and keeps its arrow
            if (tableEl.dataset.sortId !== 'rank') {
                delete tableEl.dataset.sortId;
                delete tableEl.dataset.sortDirection;
            }
            this._renderGuildLeaderboard(tableEl);
        }
    }

    // ─── Chart tooltip handlers ──────────────────────────────────────────────

    _onBarEnter(event) {
        const el = event.target;
        const xpH = parseFloat(el.dataset.xph);
        const t = parseInt(el.dataset.t, 10);
        const truncated = el.dataset.truncated === 'true';

        const bb = el.getBoundingClientRect();
        const dbb = document.body.getBoundingClientRect();

        const tooltipHTML = `<div role="tooltip"
            class="${CSS_PREFIX}__tooltip MuiPopper-root MuiTooltip-popper css-112l0a2"
            style="position: absolute; inset: auto auto 0px 0px; margin: 0px; transform: translate(${Math.floor(bb.x - dbb.x)}px, ${Math.floor(bb.y - dbb.bottom)}px) translate(-50%, 0);"
            data-popper-placement="top">
            <div class="MuiTooltip-tooltip MuiTooltip-tooltipPlacementTop css-1spb1s5" style="opacity: 1;">
                <div class="ItemTooltipText_itemTooltipText__zFq3A">
                    <div class="ItemTooltipText_name__2JAHA">
                        <span>${formatDateTime(new Date(t), { includeSeconds: false })}</span>
                    </div>
                    <div>
                        <span>${fNum(xpH)} XP/h${truncated ? ' (anomalous)' : ''}</span>
                    </div>
                </div>
            </div>
        </div>`;

        // Remove existing tooltip
        document.body.querySelectorAll(`.${CSS_PREFIX}__tooltip`).forEach((el) => el.remove());
        document.body.insertAdjacentHTML('beforeend', tooltipHTML);
    }

    _onBarLeave() {
        document.body.querySelectorAll(`.${CSS_PREFIX}__tooltip`).forEach((el) => el.remove());
    }

    // ─── Cleanup ─────────────────────────────────────────────────────────────

    disable() {
        for (const unregister of this.unregisterObservers) {
            unregister();
        }
        this.unregisterObservers = [];
        this.timerRegistry.clearAll();

        // Remove all injected elements
        document.querySelectorAll(`.${CSS_PREFIX}`).forEach((el) => el.remove());
        document.querySelectorAll(`.${CSS_PREFIX}__tooltip`).forEach((el) => el.remove());
        document.getElementById('mwi-guild-activity-hide')?.remove();
        removeTrialMaxxingStyle();
        unfollowTrialMaxxingIntro();

        this.initialized = false;
    }
}

const guildXPDisplay = new GuildXPDisplay();

export default {
    name: 'Guild XP Display',
    initialize: () => guildXPDisplay.initialize(),
    cleanup: () => {
        try {
            return guildXPDisplay.disable();
        } catch (error) {
            console.error('[Guild XP Display] Disable failed part-way:', error);
        } finally {
            guildXPDisplay.initialized = false;
        }
    },
};

// Named alongside the default the same way `guild-trials.js` exports its
// singleton, so the tab injections can be driven directly in tests
export { guildXPDisplay };
