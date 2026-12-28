/**
 * Dungeon Tracker UI State Management
 * Handles loading, saving, and managing UI state
 */

import config from '../../core/config.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import dataManager from '../../core/data-manager.js';
import { readScopedChecked, writeScoped } from '../../utils/character-key.js';

/**
 * Where the panel's own preferences live.
 *
 * Scoped per character — where the panel sits and what it is filtered to is a
 * per-character preference — and resolved at each read and write, since the
 * user switches characters without reloading. The pre-scoping global state is
 * adopted by the main character once.
 */
const UI_STATE_KEY = 'dungeonTracker_uiState';

/**
 * Who the panel's preferences belong to.
 * @returns {string|null} Character id, or null before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId?.() ?? null;
}

/** Show only runs this character recorded (the default), or every character's */
export const CHARACTER_FILTER_MINE = 'mine';
export const CHARACTER_FILTER_ALL = 'all';

class DungeonTrackerUIState {
    constructor() {
        // Collapse/expand states
        this.isCollapsed = false;
        this.isKeysExpanded = false;
        this.isRunHistoryExpanded = false;
        this.isChartExpanded = true; // Default: expanded
        this.isRoiExpanded = false; // The ROI board is a table of everything; opened on purpose

        // Position state
        this.position = null; // { x, y } or null for default

        // Grouping and filtering state
        this.groupBy = 'team'; // 'team' or 'dungeon'
        this.filterDungeon = 'all'; // 'all' or specific dungeon name
        this.filterTier = 'all'; // 'all' or a specific tier number (as a string)
        this.filterTeam = 'all'; // 'all' or specific team key

        // Whether each filter was chosen by hand from its dropdown (true) or is
        // still eligible to be pointed at the run in progress by `autoScopeToRun`
        // (false). A fresh 'all' default and an auto-scoped value both read false
        // here; only a dropdown `change` sets it true.
        this.isDungeonFilterManual = false;
        this.isTierFilterManual = false;
        this.isTeamFilterManual = false;

        // The run the filters last followed, `{ dungeon, tier, team }` with tier
        // and team null while unknown. Saved, so a reload is not a new run.
        this.scopedRun = null;
        // Whether the run last drawn had no team yet. Not saved.
        this.runTeamUnknown = false;

        // Whose runs to show. The run store is deliberately shared across
        // characters — a team run recorded by two of your own characters is one
        // run, and deduping it is the point — so the panel filters rather than
        // the store partitioning. Defaults to this character, which is what
        // "how am I doing" means when it is asked.
        this.filterCharacter = CHARACTER_FILTER_MINE;

        // Track expanded groups to preserve state across refreshes
        this.expandedGroups = new Set();

        /**
         * Whose preferences are in memory, or null when none have been loaded.
         * `save()` refuses to write anything else's: `writeScoped` resolves the
         * key when the write runs, so a panel still holding the departing
         * character's collapse, position and grouping would file them under the
         * arriving character on the first click.
         */
        this.owner = null;
    }

    /** Everything the constructor sets, for a load that has to start clean */
    _resetToDefaults() {
        this.isCollapsed = false;
        this.isKeysExpanded = false;
        this.isRunHistoryExpanded = false;
        this.isChartExpanded = true;
        this.isRoiExpanded = false;
        this.position = null;
        this.groupBy = 'team';
        this.filterDungeon = 'all';
        this.filterTier = 'all';
        this.filterTeam = 'all';
        this.isDungeonFilterManual = false;
        this.isTierFilterManual = false;
        this.isTeamFilterManual = false;
        this.scopedRun = null;
        this.runTeamUnknown = false;
        this.filterCharacter = CHARACTER_FILTER_MINE;
        this.expandedGroups.clear();
    }

    /**
     * Load saved state from storage.
     *
     * Defaults first, always. The panel is a singleton and its `load()` is what
     * a character switch re-runs: reading a character who has never opened the
     * panel used to leave every field but `filterCharacter` holding the last
     * character's — their collapse, their window position, their grouping and
     * their run-history filters, on a panel that then wrote all of it back
     * under the new character's key on the first click.
     */
    async load() {
        // Fixed before the read: a switch landing inside it must not apply one
        // character's stored preferences to another's panel
        const owner = currentOwner();
        this.owner = null;
        // Before the read, not after it: a load a switch supersedes returns
        // without adopting, and what it leaves behind must not be the character
        // it was reading for
        this._resetToDefaults();
        const { ok, value: savedState } = await readScopedChecked(UI_STATE_KEY, 'settings', { migrate: 'adopt' });
        if (currentOwner() !== owner) return;
        // Unreadable is not "never saved": with no owner, `save()` cannot put these defaults over the stored ones
        if (!ok) {
            console.warn(
                '[Dungeon Tracker UI] Panel preferences could not be read; changes are not saved until a reload'
            );
            return;
        }

        this.owner = owner;
        if (savedState) {
            this.isCollapsed = savedState.isCollapsed || false;
            this.isKeysExpanded = savedState.isKeysExpanded || false;
            this.isRunHistoryExpanded = savedState.isRunHistoryExpanded || false;
            // Expanded unless it was closed; a record from before the field was saved has none
            this.isChartExpanded = savedState.isChartExpanded !== false;
            this.isRoiExpanded = savedState.isRoiExpanded || false;
            this.position = savedState.position || null;

            // Load grouping/filtering state
            this.groupBy = savedState.groupBy || 'team';
            this.filterDungeon = savedState.filterDungeon || 'all';
            this.filterTier = savedState.filterTier || 'all';
            this.filterTeam = savedState.filterTeam || 'all';
            // A record saved before manual flags existed has no such property. Its filter
            // could only have been set by hand (auto-scope did not exist yet), so a non-'all'
            // value must be treated as manual; a record that does have the flag uses it as-is.
            this.isDungeonFilterManual =
                savedState.isDungeonFilterManual === undefined
                    ? this.filterDungeon !== 'all'
                    : savedState.isDungeonFilterManual === true;
            this.isTierFilterManual =
                savedState.isTierFilterManual === undefined
                    ? this.filterTier !== 'all'
                    : savedState.isTierFilterManual === true;
            // Team was only ever set by hand before this flag existed
            this.isTeamFilterManual =
                savedState.isTeamFilterManual === undefined
                    ? this.filterTeam !== 'all'
                    : savedState.isTeamFilterManual === true;
            // Absent (an older record) reads as no run followed, so the next run is a new one
            const scoped = savedState.scopedRun;
            this.scopedRun = scoped?.dungeon
                ? { dungeon: scoped.dungeon, tier: scoped.tier ?? null, team: scoped.team ?? null }
                : null;
            this.filterCharacter =
                savedState.filterCharacter === CHARACTER_FILTER_ALL ? CHARACTER_FILTER_ALL : CHARACTER_FILTER_MINE;
        }
    }

    /**
     * Save current state to storage.
     *
     * Refused when the preferences in memory are not this character's — see
     * {@link DungeonTrackerUIState#owner}.
     */
    async save() {
        if (this.owner !== currentOwner()) {
            console.warn(
                `[Dungeon Tracker UI] Not saving panel preferences: they belong to ${this.owner ?? 'no character yet'}`
            );
            return;
        }
        await writeScoped(
            UI_STATE_KEY,
            {
                isCollapsed: this.isCollapsed,
                isKeysExpanded: this.isKeysExpanded,
                isRunHistoryExpanded: this.isRunHistoryExpanded,
                isChartExpanded: this.isChartExpanded,
                isRoiExpanded: this.isRoiExpanded,
                position: this.position,
                groupBy: this.groupBy,
                filterDungeon: this.filterDungeon,
                filterTier: this.filterTier,
                filterTeam: this.filterTeam,
                isDungeonFilterManual: this.isDungeonFilterManual,
                isTierFilterManual: this.isTierFilterManual,
                isTeamFilterManual: this.isTeamFilterManual,
                scopedRun: this.scopedRun,
                filterCharacter: this.filterCharacter,
            },
            'settings',
            true
        );
    }

    /**
     * Whether a run-history filter is currently narrowing the run list in a way
     * the "Filtered" chip should call out. The filter controls live in a
     * collapsed section, so a session that starts with a filter still set from
     * last time would otherwise show an empty list with nothing on screen
     * explaining why.
     *
     * A value that `autoScopeToRun` set is not "filtered" for this purpose —
     * scoping to the run in progress is the default, not a narrowing the player
     * chose. Only a value picked from a dropdown lights the chip.
     * @returns {boolean} True if a manually-chosen filter is narrowing the list
     */
    hasActiveFilters() {
        return (
            (this.filterDungeon !== 'all' && this.isDungeonFilterManual) ||
            (this.filterTier !== 'all' && this.isTierFilterManual) ||
            (this.filterTeam !== 'all' && this.isTeamFilterManual)
        );
    }

    /**
     * Clear all run-history filters back to 'all', and hand Dungeon, Tier and Team
     * back to auto-scope: the next draw of the run in progress re-points them at
     * it. The remembered run is kept, so that draw is not a new run. Caller is
     * responsible for persisting (save()) and refreshing any dependent UI.
     */
    clearFilters() {
        this.filterDungeon = 'all';
        this.filterTier = 'all';
        this.filterTeam = 'all';
        this.isDungeonFilterManual = false;
        this.isTierFilterManual = false;
        this.isTeamFilterManual = false;
    }

    /**
     * Point the Dungeon, Tier and Team history filters at the run in progress.
     * Character is never touched.
     *
     * A run in another dungeon, tier or team than the one last followed replaces
     * all three, hand picks included. An unknown tier or team is never a
     * difference; on a new run it reads 'all' until known. Within the same run a
     * hand pick stays, except that a hand-picked 'All' dungeon or tier is
     * re-scoped (it mixes every dungeon together); All Teams stays.
     *
     * Idempotent: called on every 1 Hz tick of a live run, it only reports a
     * change the first time it sets a value.
     * @param {string|null|undefined} dungeonName - The run's dungeon name
     * @param {number|string|null|undefined} tier - The run's tier
     * @param {string|null|undefined} [teamKey] - The run's team key, as its saved record will carry it
     * @returns {boolean} True if a filter or the remembered run changed and the caller must sync and save
     */
    autoScopeToRun(dungeonName, tier, teamKey) {
        if (!dungeonName) return false;
        const tierStr = tier === null || tier === undefined ? null : String(tier);
        const team = teamKey || null;
        this.runTeamUnknown = team === null;
        const last = this.scopedRun;
        const differs = (before, now) => before !== null && now !== null && before !== now;

        if (!last || last.dungeon !== dungeonName || differs(last.tier, tierStr) || differs(last.team, team)) {
            this.scopedRun = { dungeon: dungeonName, tier: tierStr, team };
            this.filterDungeon = dungeonName;
            this.filterTier = tierStr ?? 'all';
            this.filterTeam = team ?? 'all';
            this.isDungeonFilterManual = false;
            this.isTierFilterManual = false;
            this.isTeamFilterManual = false;
            return true;
        }

        let changed = false;
        if ((last.tier === null && tierStr !== null) || (last.team === null && team !== null)) {
            this.scopedRun = { dungeon: dungeonName, tier: last.tier ?? tierStr, team: last.team ?? team };
            changed = true;
        }

        if ((!this.isDungeonFilterManual || this.filterDungeon === 'all') && this.filterDungeon !== dungeonName) {
            this.filterDungeon = dungeonName;
            this.isDungeonFilterManual = false;
            changed = true;
        }

        // An untiered run scopes the dungeon alone
        if (tierStr !== null) {
            if ((!this.isTierFilterManual || this.filterTier === 'all') && this.filterTier !== tierStr) {
                this.filterTier = tierStr;
                this.isTierFilterManual = false;
                changed = true;
            }
        }

        if (this.applyAutoTeam()) changed = true;

        return changed;
    }

    /**
     * Note a filter picked from a dropdown. Made while the run's team is unknown,
     * it forgets the remembered team, so learning the team is not a new run that
     * would drop the pick.
     */
    noteHandPick() {
        if (this.runTeamUnknown && this.scopedRun?.team) this.scopedRun = { ...this.scopedRun, team: null };
    }

    /**
     * Keep an auto Team in step with the Dungeon and Tier filters: the followed
     * run's team while they show that run (its dungeon, and its tier or All), and
     * All Teams otherwise, since that team's runs would leave the list empty. A
     * hand-picked team is left alone.
     * @returns {boolean} True if the Team filter changed
     */
    applyAutoTeam() {
        const run = this.scopedRun;
        if (this.isTeamFilterManual || !run) return false;
        const showsRun =
            this.filterDungeon === run.dungeon && (this.filterTier === 'all' || this.filterTier === run.tier);
        const team = showsRun ? run.team : 'all';
        if (team === null || team === this.filterTeam) return false;
        this.filterTeam = team;
        return true;
    }

    /**
     * Update container position and styling
     * @param {HTMLElement} container - Container element
     */
    /**
     * The tallest the panel may be with its top at `top`: down to 10px above the screen's bottom.
     * The content area scrolls inside it, so the panel's bottom stays on screen however tall the
     * header wraps (97px on a 412px phone, where a fixed "screen less 80px" content cap overran).
     * @param {number} top - The panel's top, in px
     * @returns {string} A CSS length
     */
    heightCap(top) {
        return `calc(100vh / var(--toolasha-text-zoom, 1) - ${Math.max(0, Math.round(top))}px - 10px)`;
    }

    updatePosition(container) {
        const zIndex = this.isCollapsed ? config.Z_HUD : config.Z_FLOATING_PANEL;
        const baseStyle = `
            position: fixed;
            z-index: ${zIndex};
            background: ${GAME_COLORS.background};
            border: 2px solid #4a9eff;
            border-radius: 8px;
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
            color: #fff;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
            max-width: calc(100vw - 20px);
            box-sizing: border-box;
            display: flex;
            flex-direction: column;
        `;

        // Never wider than the screen: 480px of min-width on a 390px phone
        // pushed half the tracker permanently off the right edge. The max-width
        // above does the same for content: the expanded panel's widest piece (the
        // ROI table, a long team name) made every row 800px on a 412px phone
        const minWidth = this.isCollapsed ? 'min(250px, calc(100vw - 20px))' : 'min(480px, calc(100vw - 20px))';

        if (this.position) {
            // Custom position (user dragged it) — clamped back on screen, since
            // it may have been saved in a wider window than this one
            const x = Math.max(0, Math.min(this.position.x, window.innerWidth - 60));
            const y = Math.max(0, Math.min(this.position.y, window.innerHeight - 40));
            container.style.cssText = `
                ${baseStyle}
                top: ${y}px;
                left: ${x}px;
                min-width: ${minWidth};
                max-height: ${this.heightCap(y)};
            `;
        } else if (this.isCollapsed) {
            // Collapsed: top-left (near action time display)
            container.style.cssText = `
                ${baseStyle}
                top: 10px;
                left: 10px;
                min-width: ${minWidth};
                max-height: ${this.heightCap(10)};
            `;
        } else {
            // Expanded: top-center
            container.style.cssText = `
                ${baseStyle}
                top: 10px;
                left: 50%;
                transform: translateX(-50%);
                min-width: ${minWidth};
                max-height: ${this.heightCap(10)};
            `;
        }
    }
}

const dungeonTrackerUIState = new DungeonTrackerUIState();

export default dungeonTrackerUIState;
