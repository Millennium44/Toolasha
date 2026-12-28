/**
 * Dungeon Tracker UI Interactions
 * Handles all user interactions: dragging, toggles, button clicks
 */

import dungeonTracker from './dungeon-tracker.js';
import dungeonTrackerChatAnnotations from './dungeon-tracker-chat-annotations.js';
import dungeonTrackerStorage from './dungeon-tracker-storage.js';
import config from '../../core/config.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { bringPanelToFront } from '../../utils/panel-z-index.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { makeResizable } from '../../utils/floating-panel.js';
import { saveGeometry, clearSize, savedSize } from '../../utils/panel-geometry.js';

/** Key of the tracker's size in the shared panelGeometry record (its position lives in its own ui-state record) */
export const GEOMETRY_KEY = 'dungeonTracker';
/** A panel wider than this share of the window is brought wholly on screen when it opens (a phone, in practice) */
const FILLS_SCREEN_SHARE = 0.6;
/** Smallest the user may drag the tracker; the auto-sized panel's own min-width is wider */
const MIN_RESIZE_WIDTH = 250;
const MIN_RESIZE_HEIGHT = 120;

/**
 * How many team-and-dungeon pairs may be offered as buttons before the panel is
 * too vague to answer at all. Six fills the dialog; a longer list is a filter
 * the player has not set yet, not a choice they can read.
 */
const MAX_BASELINE_CHOICES = 6;

/** Why the confirm names what it names, so the target is never a silent pick */
const RUN_NOTE = 'This is the run in progress.';
const FILTER_NOTE = 'This is what the run history is filtered to.';
const FALLBACK_NOTE =
    'The panel is not filtered to one dungeon and no run is in progress, so this is your most recent run.';

/**
 * The team half of a `teamKey::dungeonName` marker key.
 * @param {string} statsKey - Marker key
 * @returns {string} Comma-separated player names, or '' when malformed
 */
function teamOfStatsKey(statsKey) {
    const at = statsKey.indexOf('::');
    return at === -1 ? '' : statsKey.slice(0, at);
}

/**
 * The dungeon half of a `teamKey::dungeonName` marker key.
 * @param {string} statsKey - Marker key
 * @returns {string} Dungeon name
 */
function dungeonOfStatsKey(statsKey) {
    const at = statsKey.indexOf('::');
    return at === -1 ? statsKey : statsKey.slice(at + 2);
}

class DungeonTrackerUIInteractions {
    constructor(state, chartRef, historyRef) {
        this.state = state;
        this.chart = chartRef;
        this.history = historyRef;
        this.isDragging = false;
        this.dragOffset = { x: 0, y: 0 };
        this.timerRegistry = createTimerRegistry();
        // Store drag handlers for cleanup
        this.dragMoveHandler = null;
        this.dragUpHandler = null;
        // The size the user dragged the panel to, or null while it is auto-sized
        this.userSize = null;
        this.detachResize = null;
    }

    /**
     * Setup all interactions
     * @param {HTMLElement} container - Main container element
     * @param {Object} callbacks - Callback functions {onUpdate, onUpdateChart, onUpdateHistory}
     */
    setupAll(container, callbacks) {
        this.container = container;
        this.callbacks = callbacks;

        this.setupDragging();
        this.setupCollapseButton();
        this.setupKeysToggle();
        this.setupRunHistoryToggle();
        this.setupGroupingControls();
        this.setupBackfillButton();
        this.setupClearAll();
        this.setupAverageBaseline();
        this.setupChartToggle();
        this.setupChartPopout();
        this.setupRoiToggle();
        this.setupResetPositionButton();
        this.setupFilterIndicator();
        this.setupKeepOnScreen();
        this.setupResize();
    }

    /**
     * Pull a dragged tracker back on screen whenever its size or the window changes. The drag
     * keeps 100px of the panel visible, but measured at the width it had then: collapsing a panel
     * dragged far left (or a narrower window, a phone turned) left all of it off screen with no
     * header to grab and no reset button to press. Visual only: the saved position is a drag's,
     * so a phone pulling the panel in does not move it on a desktop sharing the same state.
     */
    setupKeepOnScreen() {
        if (this.resizeHandler) window.removeEventListener('resize', this.resizeHandler);
        this.resizeHandler = () => {
            this.applyUserSize();
            this.keepOnScreen({ fit: true });
        };
        window.addEventListener('resize', this.resizeHandler);
        // After the first layout, when the panel's real width is known
        this.timerRegistry.scheduleTimeout(() => this.keepOnScreen({ fit: true }), 0);
    }

    /**
     * Give the panel a resize grip. The grip is a child of the container itself, which neither
     * scrolls nor is rebuilt (the content area inside it scrolls, and only its children are
     * redrawn), so it survives every update. Until the user drags it the panel stays auto-sized.
     */
    setupResize() {
        this.detachResize?.();
        const container = this.container;
        if (!container) return;
        this.detachResize = makeResizable(container, {
            minWidth: MIN_RESIZE_WIDTH,
            minHeight: MIN_RESIZE_HEIGHT,
            onStart: () => this.prepareResize(),
            onResize: (size) => this.onUserResize(size),
            onReset: () => this.resetSize(),
        });
        this.setGripVisible(!this.state.isCollapsed);
        this.restoreSize(container);
    }

    /**
     * Called as a grip drag begins, before the panel is measured. An auto-sized panel's own 480px floor
     * would stop the first drag from narrowing it, and a panel still centered by its transform would have
     * its grip trail the pointer at half speed, so: drop the floor to the resize minimum and pin the spot
     * as left/top pixels. Visual only; the saved position (state.position) stays as it was.
     */
    prepareResize() {
        const container = this.container;
        if (!container || this.state.isCollapsed) return;
        const style = container.style;
        style.minWidth = `min(${MIN_RESIZE_WIDTH}px, calc(100vw - 20px))`;
        if (style.transform && style.transform !== 'none') {
            const rect = container.getBoundingClientRect();
            style.transform = 'none';
            style.left = `${rect.left}px`;
            style.top = `${rect.top}px`;
        }
    }

    /**
     * Read the saved size and apply it, unless the panel went away or was resized meanwhile.
     * @param {HTMLElement} container - The panel this was asked about
     */
    async restoreSize(container) {
        const saved = await savedSize(GEOMETRY_KEY);
        if (this.container !== container || this.userSize) return;
        if (!(saved?.width > 0) || !(saved?.height > 0)) return;
        this.userSize = { width: saved.width, height: saved.height };
        this.applyUserSize();
        this.keepOnScreen({ fit: true });
    }

    /**
     * A drag of the grip ended: remember the size. A collapsed tracker has nothing to size
     * (its grip is hidden), so a resize reaching here while collapsed is not saved.
     * @param {{width: number, height: number}} size - Pixels
     */
    onUserResize(size) {
        if (this.state.isCollapsed) return;
        this.userSize = { width: size.width, height: size.height };
        saveGeometry(GEOMETRY_KEY, this.userSize);
        this.applyUserSize();
        this.keepOnScreen({ fit: true });
    }

    /**
     * Put the saved size on the panel, capped: never wider than the screen less 20px and never
     * taller than the screen below its top (the same cap that keeps its bottom on screen). Nothing
     * for an auto-sized panel; a collapsed one drops the inline size so a saved height cannot
     * hold it open.
     */
    applyUserSize() {
        if (!this.container || !this.userSize) return;
        const style = this.container.style;
        if (this.state.isCollapsed) {
            style.width = '';
            style.height = '';
            return;
        }
        const top = this.container.getBoundingClientRect().top;
        style.width = `min(${this.userSize.width}px, calc(100vw - 20px))`;
        style.height = `min(${this.userSize.height}px, ${this.state.heightCap(top)})`;
        // The auto-sized panel's 480px floor would stop a drag narrower
        style.minWidth = `min(${MIN_RESIZE_WIDTH}px, calc(100vw - 20px))`;
    }

    /** Back to auto-sized: forget the saved size (not the rest of the record) and drop the inline size. */
    resetSize() {
        this.userSize = null;
        clearSize(GEOMETRY_KEY);
        if (this.container) {
            this.container.style.width = '';
            this.container.style.height = '';
            // The auto-sized panel's floor, which a resize lowered
            this.container.style.minWidth = this.state.isCollapsed
                ? 'min(250px, calc(100vw - 20px))'
                : 'min(480px, calc(100vw - 20px))';
            // Narrower again: a spot that left 100px of the wide panel on screen may leave none of this one
            this.keepOnScreen({ fit: true });
        }
    }

    /**
     * @param {boolean} visible - Whether the grip shows (hidden while collapsed)
     */
    setGripVisible(visible) {
        const grip = this.container?.querySelector?.('.toolasha-resize-grip');
        if (grip) grip.style.display = visible ? '' : 'none';
    }

    /**
     * Where a panel of this size may sit: at least MIN_VISIBLE_PX of it inside the window on
     * either side, and its header never above the top or below the last MIN_VISIBLE_PX.
     * @param {number} x - Wanted left
     * @param {number} y - Wanted top
     * @param {number} width - The panel's width now
     * @returns {{x: number, y: number}}
     */
    clampPosition(x, y, width) {
        const minVisiblePx = 100;
        return {
            x: Math.min(Math.max(-width + minVisiblePx, x), window.innerWidth - minVisiblePx),
            y: Math.min(Math.max(0, y), window.innerHeight - minVisiblePx),
        };
    }

    /**
     * Re-apply the drag's bounds to a dragged panel at its current size; nothing for a default one.
     * @param {{fit?: boolean}} [options] - `fit`: opened, restored, expanded or resized, so a phone gets all of it
     */
    keepOnScreen({ fit = false } = {}) {
        if (!this.container || !this.state.position || this.isDragging) return;
        const rect = this.container.getBoundingClientRect();
        if (!(rect.width > 0)) return;
        const kept = this.clampPosition(rect.left, rect.top, rect.width);
        // On a phone the panel is most of the screen: 100px of it is an unreadable strip, and the spot it opens at
        // usually comes from a drag in a wider window. A drag made here may still leave it part way off.
        const fillsScreen = fit && rect.width > window.innerWidth * FILLS_SCREEN_SHARE;
        const x = fillsScreen ? Math.max(0, Math.min(rect.left, window.innerWidth - rect.width)) : kept.x;
        const { y } = kept;
        if (x === rect.left && y === rect.top) return;
        this.container.style.left = `${x}px`;
        this.container.style.top = `${y}px`;
        this.container.style.maxHeight = this.state.heightCap(y);
        this.container.style.transform = 'none';
    }

    /**
     * Setup dragging functionality
     */
    setupDragging() {
        const header = this.container.querySelector('#mwi-dt-header');
        if (!header) return;

        // A finger has to work like a cursor: mousedown never fires on touch,
        // and without touch-action the browser claims the gesture for scrolling
        header.style.touchAction = 'none';
        header.addEventListener('pointerdown', (e) => {
            // Don't drag if clicking collapse or reset-position buttons
            if (
                e.target.id === 'mwi-dt-collapse-btn' ||
                e.target.id === 'mwi-dt-reset-position-btn' ||
                e.target.id === 'mwi-dt-close-btn'
            ) {
                return;
            }

            // A collapsed tracker lives in the HUD band, below the game's own
            // dialogs; raising it into the panel band on a drag left it over
            // every game panel opened afterwards
            if (!this.state.isCollapsed) bringPanelToFront(this.container);
            this.isDragging = true;
            const rect = this.container.getBoundingClientRect();
            this.dragOffset = {
                x: e.clientX - rect.left,
                y: e.clientY - rect.top,
            };
            header.style.cursor = 'grabbing';
        });

        // Remove old handlers if they exist
        if (this.dragMoveHandler) {
            document.removeEventListener('pointermove', this.dragMoveHandler);
        }
        if (this.dragUpHandler) {
            document.removeEventListener('pointerup', this.dragUpHandler);
            document.removeEventListener('pointercancel', this.dragUpHandler);
        }

        // Create and store new handlers
        this.dragMoveHandler = (e) => {
            if (!this.isDragging) return;

            let x = e.clientX - this.dragOffset.x;
            let y = e.clientY - this.dragOffset.y;

            // Keep at least 100px of the tracker visible, its header below the top
            ({ x, y } = this.clampPosition(x, y, this.container.getBoundingClientRect().width));

            // Save position (disables default centering)
            this.state.position = { x, y };

            // Apply position
            this.container.style.left = `${x}px`;
            this.container.style.top = `${y}px`;
            this.container.style.maxHeight = this.state.heightCap(y);
            this.container.style.transform = 'none'; // Disable centering transform
        };

        this.dragUpHandler = () => {
            if (this.isDragging) {
                this.isDragging = false;
                const header = this.container.querySelector('#mwi-dt-header');
                if (header) header.style.cursor = 'move';
                // The height cap depends on the top the panel was dropped at: re-apply it, then pull on screen
                this.applyUserSize();
                this.keepOnScreen();
                this.state.save();
            }
        };

        document.addEventListener('pointermove', this.dragMoveHandler);
        document.addEventListener('pointerup', this.dragUpHandler);
        document.addEventListener('pointercancel', this.dragUpHandler);
    }

    /**
     * Setup collapse button
     */
    setupCollapseButton() {
        const collapseBtn = this.container.querySelector('#mwi-dt-collapse-btn');
        if (!collapseBtn) return;

        collapseBtn.addEventListener('click', () => {
            this.toggleCollapse();
        });
    }

    /**
     * Setup keys toggle
     */
    setupKeysToggle() {
        const keysHeader = this.container.querySelector('#mwi-dt-keys-header');
        if (!keysHeader) return;

        keysHeader.addEventListener('click', () => {
            this.toggleKeys();
        });
    }

    /**
     * Setup run history toggle
     */
    setupRunHistoryToggle() {
        const runHistoryHeader = this.container.querySelector('#mwi-dt-run-history-header');
        if (!runHistoryHeader) return;

        runHistoryHeader.addEventListener('click', (e) => {
            // Don't toggle if clicking the clear or backfill buttons
            if (e.target.id === 'mwi-dt-clear-all' || e.target.closest('#mwi-dt-clear-all')) return;
            if (e.target.id === 'mwi-dt-backfill-btn' || e.target.closest('#mwi-dt-backfill-btn')) return;
            if (e.target.id === 'mwi-dt-avg-reset' || e.target.closest('#mwi-dt-avg-reset')) return;
            this.toggleRunHistory();
        });
    }

    /**
     * Setup grouping and filtering controls
     */
    setupGroupingControls() {
        // Group by dropdown
        const groupBySelect = this.container.querySelector('#mwi-dt-group-by');
        if (groupBySelect) {
            groupBySelect.value = this.state.groupBy;
            groupBySelect.addEventListener('change', (e) => {
                this.state.groupBy = e.target.value;
                this.state.save();
                // Clear expanded groups when grouping changes (different group labels)
                this.state.expandedGroups.clear();
                if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
            });
        }

        // Filter dungeon dropdown
        const filterDungeonSelect = this.container.querySelector('#mwi-dt-filter-dungeon');
        if (filterDungeonSelect) {
            filterDungeonSelect.addEventListener('change', (e) => {
                this.state.filterDungeon = e.target.value;
                // A hand-picked value, not auto-scope's — the next run start must
                // not overwrite it
                this.state.isDungeonFilterManual = true;
                this.state.noteHandPick();
                this.syncAutoTeam();
                this.state.save();
                this.updateFilterIndicator();
                if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
            });
        }

        // Filter tier dropdown
        const filterTierSelect = this.container.querySelector('#mwi-dt-filter-tier');
        if (filterTierSelect) {
            filterTierSelect.addEventListener('change', (e) => {
                this.state.filterTier = e.target.value;
                // A hand-picked value, not auto-scope's — the next run start must
                // not overwrite it
                this.state.isTierFilterManual = true;
                this.state.noteHandPick();
                this.syncAutoTeam();
                this.state.save();
                this.updateFilterIndicator();
                if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
            });
        }

        // Filter team dropdown
        const filterTeamSelect = this.container.querySelector('#mwi-dt-filter-team');
        if (filterTeamSelect) {
            filterTeamSelect.addEventListener('change', (e) => {
                this.state.filterTeam = e.target.value;
                this.state.isTeamFilterManual = true;
                this.state.noteHandPick();
                this.state.save();
                this.updateFilterIndicator();
                if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
            });
        }

        // Filter character dropdown. Unlike the two above it has a value the
        // moment the panel opens — "this character" — so the control is seeded
        // from state rather than left on its first option.
        const filterCharacterSelect = this.container.querySelector('#mwi-dt-filter-character');
        if (filterCharacterSelect) {
            filterCharacterSelect.value = this.state.filterCharacter;
            filterCharacterSelect.addEventListener('change', (e) => {
                this.state.filterCharacter = e.target.value;
                this.state.save();
                // The dungeon and team lists are built from the runs on show,
                // and a different character has different teams
                this.state.expandedGroups.clear();
                if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
            });
        }
    }

    /** After a hand-picked dungeon or tier, move an auto Team with it and show it in its dropdown */
    syncAutoTeam() {
        if (!this.state.applyAutoTeam()) return;
        const select = this.container.querySelector('#mwi-dt-filter-team');
        if (!select) return;
        const team = this.state.filterTeam;
        if (![...select.options].some((option) => option.value === team)) {
            const option = document.createElement('option');
            option.value = team;
            option.textContent = team;
            select.add(option);
        }
        select.value = team;
    }

    /**
     * Setup the always-visible "filtered" indicator. The dungeon/team filters
     * persist across sessions while their controls sit inside the collapsed run
     * history section, so a returning session with a stale filter would
     * otherwise show "No runs match filters" with no visible cause.
     */
    setupFilterIndicator() {
        const indicator = this.container.querySelector('#mwi-dt-filter-indicator');
        if (!indicator) return;

        indicator.addEventListener('click', () => {
            this.state.clearFilters();
            this.state.save();

            const filterDungeonSelect = this.container.querySelector('#mwi-dt-filter-dungeon');
            if (filterDungeonSelect) filterDungeonSelect.value = 'all';
            const filterTierSelect = this.container.querySelector('#mwi-dt-filter-tier');
            if (filterTierSelect) filterTierSelect.value = 'all';
            const filterTeamSelect = this.container.querySelector('#mwi-dt-filter-team');
            if (filterTeamSelect) filterTeamSelect.value = 'all';

            this.updateFilterIndicator();

            if (this.callbacks.onUpdateHistory) this.callbacks.onUpdateHistory();
            if (this.callbacks.onUpdateChart) this.callbacks.onUpdateChart();
        });

        this.updateFilterIndicator();
    }

    /**
     * Show or hide the "filtered" indicator based on current filter state.
     */
    updateFilterIndicator() {
        const indicator = this.container.querySelector('#mwi-dt-filter-indicator');
        if (!indicator) return;
        indicator.style.display = this.state.hasActiveFilters() ? 'inline-flex' : 'none';
    }

    /**
     * Setup clear all button
     */
    setupClearAll() {
        const clearBtn = this.container.querySelector('#mwi-dt-clear-all');
        if (!clearBtn) return;

        clearBtn.addEventListener('click', async () => {
            // A run being fought now is not history yet: it stays, and is recorded when it ends
            const inProgressStart = dungeonTracker.getInProgressRunStart?.() ?? null;
            const confirmed = await askChoice({
                title: 'Delete all run history',
                message:
                    'Delete ALL run history data?\n\nThis cannot be undone!' +
                    (inProgressStart === null ? '' : '\n\nThe run in progress is kept and recorded when it ends.'),
                choices: [
                    { value: 'delete', label: 'Delete everything', tone: 'danger' },
                    { value: null, label: 'Cancel' },
                ],
            });
            if (confirmed) {
                try {
                    // Clear unified storage completely
                    await dungeonTrackerStorage.clearAllRuns({ inProgressStart });
                    alert('All run history cleared.');

                    // Refresh both history and chart display
                    if (this.callbacks.onUpdateHistory) await this.callbacks.onUpdateHistory();
                    if (this.callbacks.onUpdateChart) await this.callbacks.onUpdateChart();

                    // Reset chat annotations so run numbers restart from #1
                    await dungeonTrackerChatAnnotations.refreshRunCounts();
                } catch (error) {
                    console.error('[Dungeon Tracker UI Interactions] Clear all history error:', error);
                    alert('Failed to clear run history. Check console for details.');
                }
            }
        });
    }

    /**
     * Setup the "average starts here" marker button.
     *
     * Not a clear: it stamps a baseline for one dungeon so the party-chat
     * average stops reaching back past it, and every run stays in storage,
     * in the panel and in the run-number sequence. That is the whole point —
     * a build or ability change makes the old runs a bad comparison without
     * making them worth deleting.
     */
    setupAverageBaseline() {
        const resetBtn = this.container.querySelector('#mwi-dt-avg-reset');
        if (!resetBtn) return;

        resetBtn.addEventListener('click', async () => {
            try {
                const target = await this._averageBaselineTargets();
                const statsKey = await this._chooseAverageBaselineTarget(target);
                if (!statsKey) return;

                // No stamp of our own: the storage side uses the server's clock, as the runs do
                await dungeonTrackerStorage.setAverageBaseline(statsKey);
                // Re-annotate so the chat lines already on screen recompute
                await dungeonTrackerChatAnnotations.refreshRunCounts();
                // The header average, pace chip and key runway all read the marker
                if (this.callbacks?.onUpdateHistory) this.callbacks.onUpdateHistory();
            } catch (error) {
                console.error('[Dungeon Tracker UI Interactions] Average baseline error:', error);
                alert('Failed to set the average baseline. Check console for details.');
            }
        });
    }

    /**
     * Which team-and-dungeon the panel is actually showing.
     *
     * In order of how strongly it states what the player means:
     *  1. the run in progress — the header names it, and nothing on screen is a
     *     louder statement of intent than the dungeon being run right now;
     *  2. the run-history filters the player set, which is what the run list,
     *     the chart and the stats above the button are all describing;
     *  3. nothing at all, which is not resolved here — the caller falls back to
     *     the newest stored run and says in the confirm that it did.
     *
     * A live run only names a team once the party's key counts have arrived
     * (the same roster the save path files the finished run under). Until then
     * — and for the provisional card shown for a run that was already going at
     * page load — the dungeon is still known, so it narrows the candidates
     * rather than naming one outright.
     *
     * @returns {Promise<{keys: string[], source: 'run'|'filters'|'none'}>}
     *   Distinct `teamKey::dungeonName` keys, newest run first, and what named
     *   them. More than one key means the panel is genuinely ambiguous.
     */
    async _averageBaselineTargets() {
        const state = this.state || {};
        const run = dungeonTracker.getCurrentRun?.() || dungeonTracker.getPendingDungeon?.() || null;
        const liveDungeon = run?.dungeonName && run.dungeonName !== 'Unknown' ? run.dungeonName : null;
        const liveTeam = Object.keys(run?.keyCountsMap || {}).sort();
        if (liveDungeon && liveTeam.length > 0) {
            return { keys: [`${liveTeam.join(',')}::${liveDungeon}`], source: 'run' };
        }

        // The live dungeon acts as a filter the player did not have to set
        const filterDungeon = liveDungeon || state.filterDungeon || 'all';
        // An automatic team narrows nothing here, as in the header: it may have no runs to mark
        const filterTeam = (state.isTeamFilterManual && state.filterTeam) || 'all';
        const filterTier = state.filterTier || 'all';
        const narrowed = filterDungeon !== 'all' || filterTeam !== 'all' || filterTier !== 'all';

        // The same runs the panel is listing, narrowed the same way, so a
        // candidate can never be something the player is not looking at
        const runs = await dungeonTrackerStorage.getRunsForCharacter(state.filterCharacter);
        const keys = [];
        for (const stored of runs || []) {
            if (!stored?.teamKey || !stored?.dungeonName) continue;
            if (filterDungeon !== 'all' && stored.dungeonName !== filterDungeon) continue;
            if (filterTeam !== 'all' && stored.teamKey !== filterTeam) continue;
            if (filterTier !== 'all' && String(stored.tier) !== filterTier) continue;
            const key = `${stored.teamKey}::${stored.dungeonName}`;
            if (!keys.includes(key)) keys.push(key);
        }
        return { keys, source: narrowed ? 'filters' : 'none' };
    }

    /**
     * Confirm the marker's target with the player, and never mark one they were
     * not shown. One candidate is confirmed by name; several are offered as the
     * choice itself, because silently picking one of them is the bug this
     * replaced. Returns null for every answer that must not write.
     *
     * @param {{keys: string[], source: 'run'|'filters'|'none'}} target - From
     *   {@link DungeonTrackerUIInteractions#_averageBaselineTargets}
     * @returns {Promise<string|null>} The `teamKey::dungeonName` to mark, or null
     */
    async _chooseAverageBaselineTarget({ keys, source }) {
        // A panel saying nothing about what it shows still has a defensible
        // answer — the run that just finished — but the confirm has to admit
        // that is where the name came from, since the panel did not supply it
        if (source === 'none' && keys.length !== 1) {
            const latest = await dungeonTrackerStorage.latestStatsKey();
            if (!latest) {
                alert('No runs recorded yet, so there is no average to restart.');
                return null;
            }
            return (await this._confirmAverageBaseline(latest, FALLBACK_NOTE)) ? latest : null;
        }

        if (keys.length === 0) {
            alert("No runs match the panel's filters, so there is no average to restart.");
            return null;
        }

        if (keys.length === 1) {
            const note = source === 'run' ? RUN_NOTE : source === 'filters' ? FILTER_NOTE : '';
            return (await this._confirmAverageBaseline(keys[0], note)) ? keys[0] : null;
        }

        // Too many to read as buttons: narrowing the filters is the fix, and
        // guessing on the player's behalf is exactly what must not happen
        if (keys.length > MAX_BASELINE_CHOICES) {
            alert(
                `The panel is showing ${keys.length} different team-and-dungeon combinations, ` +
                    'so there is no single average to restart. Filter the run history down to the ' +
                    'one you mean, then press this again.'
            );
            return null;
        }

        const chosen = await askChoice({
            title: 'Which average should start here?',
            message:
                'The panel is showing more than one team and dungeon, so pick the one to start ' +
                'from now on.\n\nEarlier runs of it stop counting toward its average. Nothing is ' +
                'deleted — every run keeps its number and stays in the history.',
            choices: [
                ...keys.map((key) => ({
                    value: key,
                    label: dungeonOfStatsKey(key),
                    hint: `Team: ${teamOfStatsKey(key).split(',').join(', ')}`,
                })),
                { value: null, label: 'Cancel' },
            ],
        });
        return chosen || null;
    }

    /**
     * Ask about one named team-and-dungeon.
     * @param {string} statsKey - `teamKey::dungeonName`
     * @param {string} note - One line saying where that name came from
     * @returns {Promise<boolean>} Whether the player said yes
     */
    async _confirmAverageBaseline(statsKey, note) {
        const team = teamOfStatsKey(statsKey).split(',').join(', ');
        const confirmed = await askChoice({
            title: 'Start the average here',
            message:
                `Start the party chat average for ${dungeonOfStatsKey(statsKey)} from now on?\n\n` +
                `Team: ${team}\n` +
                (note ? `${note}\n` : '') +
                '\nEarlier runs stop counting toward the average. Nothing is deleted — ' +
                'every run keeps its number and stays in the history.',
            choices: [
                { value: 'mark', label: 'Start here' },
                { value: null, label: 'Cancel' },
            ],
        });
        return Boolean(confirmed);
    }

    /**
     * Setup chart toggle
     */
    setupChartToggle() {
        const chartHeader = this.container.querySelector('#mwi-dt-chart-header');
        if (!chartHeader) return;

        chartHeader.addEventListener('click', (e) => {
            // Don't toggle if clicking the pop-out button
            if (e.target.closest('#mwi-dt-chart-popout-btn')) return;

            this.toggleChart();
        });
    }

    /**
     * Setup the ROI board toggle
     */
    setupRoiToggle() {
        const roiHeader = this.container.querySelector('#mwi-dt-roi-header');
        if (!roiHeader) return;

        roiHeader.addEventListener('click', () => {
            this.toggleRoi();
        });
    }

    /**
     * Setup chart pop-out button
     */
    setupChartPopout() {
        const popoutBtn = this.container.querySelector('#mwi-dt-chart-popout-btn');
        if (!popoutBtn) return;

        popoutBtn.addEventListener('click', (e) => {
            e.stopPropagation(); // Prevent toggle
            this.chart.createPopoutModal();
        });
    }

    /**
     * Setup backfill button
     */
    setupBackfillButton() {
        const backfillBtn = this.container.querySelector('#mwi-dt-backfill-btn');
        if (!backfillBtn) return;

        backfillBtn.addEventListener('click', async () => {
            // Change button text to show loading
            backfillBtn.textContent = '⟳ Processing...';
            backfillBtn.disabled = true;

            try {
                // Run backfill
                const result = await dungeonTracker.backfillFromChatHistory();

                // Show result message
                if (result.runsAdded > 0) {
                    alert(`Backfill complete!\n\nRuns added: ${result.runsAdded}\nTeams: ${result.teams.length}`);
                } else {
                    alert('No new runs found to backfill.');
                }

                // Refresh both history and chart display
                if (this.callbacks.onUpdateHistory) await this.callbacks.onUpdateHistory();
                if (this.callbacks.onUpdateChart) await this.callbacks.onUpdateChart();

                // Sync chat annotations with newly stored run data
                await dungeonTrackerChatAnnotations.refreshRunCounts();
            } catch (error) {
                console.error('[Dungeon Tracker UI Interactions] Backfill error:', error);
                alert('Backfill failed. Check console for details.');
            } finally {
                // Reset button
                backfillBtn.textContent = '⟳ Backfill';
                backfillBtn.disabled = false;
            }
        });
    }

    /**
     * Toggle collapse state
     */
    toggleCollapse() {
        this.state.isCollapsed = !this.state.isCollapsed;

        if (this.state.isCollapsed) {
            this.applyCollapsedState();
        } else {
            this.applyExpandedState();
        }

        // If no custom position, update to new default position
        if (!this.state.position) {
            this.state.updatePosition(this.container);
        } else {
            // Just update width and stacking for custom positions — the full
            // updatePosition (which sets both) is skipped once the user has
            // dragged the panel, so a collapse/expand here must still move the
            // z-index between the HUD band (collapsed, below the game's UI) and
            // the panel band (expanded, above it). Without this an expanded
            // dragged panel kept its collapsed Z_HUD and the game's ability
            // cooldown numbers showed through it.
            this.container.style.zIndex = this.state.isCollapsed ? config.Z_HUD : config.Z_FLOATING_PANEL;
            this.container.style.minWidth = this.state.isCollapsed
                ? 'min(250px, calc(100vw - 20px))'
                : 'min(480px, calc(100vw - 20px))';
            // The panel changed width: a position that kept 100px of the old width on screen may keep none of this one
            this.keepOnScreen({ fit: !this.state.isCollapsed });
        }

        // After the width/min-width above: a collapsed panel drops its inline size, an expanded one regains it
        this.applyUserSize();
        this.setGripVisible(!this.state.isCollapsed);
        this.keepOnScreen({ fit: !this.state.isCollapsed });

        this.state.save();
    }

    /**
     * Apply collapsed state appearance
     */
    applyCollapsedState() {
        const content = this.container.querySelector('#mwi-dt-content');
        const collapseBtn = this.container.querySelector('#mwi-dt-collapse-btn');

        if (content) content.style.display = 'none';
        if (collapseBtn) collapseBtn.textContent = '▲';
    }

    /**
     * Apply expanded state appearance
     */
    applyExpandedState() {
        const content = this.container.querySelector('#mwi-dt-content');
        const collapseBtn = this.container.querySelector('#mwi-dt-collapse-btn');

        if (content) content.style.display = 'flex';
        if (collapseBtn) collapseBtn.textContent = '▼';
    }

    /**
     * Toggle keys expanded state
     */
    toggleKeys() {
        this.state.isKeysExpanded = !this.state.isKeysExpanded;

        if (this.state.isKeysExpanded) {
            this.applyKeysExpandedState();
        } else {
            this.applyKeysCollapsedState();
        }

        this.state.save();
    }

    /**
     * Apply keys expanded state
     */
    applyKeysExpandedState() {
        const keysList = this.container.querySelector('#mwi-dt-keys-list');
        const keysToggle = this.container.querySelector('#mwi-dt-keys-toggle');

        if (keysList) keysList.style.display = 'block';
        if (keysToggle) keysToggle.textContent = '▲';
    }

    /**
     * Apply keys collapsed state
     */
    applyKeysCollapsedState() {
        const keysList = this.container.querySelector('#mwi-dt-keys-list');
        const keysToggle = this.container.querySelector('#mwi-dt-keys-toggle');

        if (keysList) keysList.style.display = 'none';
        if (keysToggle) keysToggle.textContent = '▼';
    }

    /**
     * Toggle run history expanded state
     */
    toggleRunHistory() {
        this.state.isRunHistoryExpanded = !this.state.isRunHistoryExpanded;

        if (this.state.isRunHistoryExpanded) {
            this.applyRunHistoryExpandedState();
        } else {
            this.applyRunHistoryCollapsedState();
        }

        this.state.save();
    }

    /**
     * Apply run history expanded state
     */
    applyRunHistoryExpandedState() {
        const runList = this.container.querySelector('#mwi-dt-run-list');
        const runHistoryToggle = this.container.querySelector('#mwi-dt-run-history-toggle');
        const controls = this.container.querySelector('#mwi-dt-controls');

        if (runList) runList.style.display = 'block';
        if (runHistoryToggle) runHistoryToggle.textContent = '▲';
        if (controls) controls.style.display = 'block';
    }

    /**
     * Apply run history collapsed state
     */
    applyRunHistoryCollapsedState() {
        const runList = this.container.querySelector('#mwi-dt-run-list');
        const runHistoryToggle = this.container.querySelector('#mwi-dt-run-history-toggle');
        const controls = this.container.querySelector('#mwi-dt-controls');

        if (runList) runList.style.display = 'none';
        if (runHistoryToggle) runHistoryToggle.textContent = '▼';
        if (controls) controls.style.display = 'none';
    }

    /**
     * Toggle chart expanded/collapsed
     */
    toggleChart() {
        this.state.isChartExpanded = !this.state.isChartExpanded;

        if (this.state.isChartExpanded) {
            this.applyChartExpandedState();
        } else {
            this.applyChartCollapsedState();
        }

        this.state.save();
    }

    /**
     * Apply chart expanded state
     */
    applyChartExpandedState() {
        const chartContainer = this.container.querySelector('#mwi-dt-chart-container');
        const toggle = this.container.querySelector('#mwi-dt-chart-toggle');

        if (chartContainer) {
            chartContainer.style.display = 'block';
            // Render chart after becoming visible (longer delay for initial page load)
            if (this.callbacks.onUpdateChart) {
                this.timerRegistry.scheduleTimeout(() => this.callbacks.onUpdateChart(), 300);
            }
        }
        if (toggle) toggle.textContent = '▼';
    }

    /**
     * Apply chart collapsed state
     */
    applyChartCollapsedState() {
        const chartContainer = this.container.querySelector('#mwi-dt-chart-container');
        const toggle = this.container.querySelector('#mwi-dt-chart-toggle');

        if (chartContainer) chartContainer.style.display = 'none';
        if (toggle) toggle.textContent = '▶';
    }

    /**
     * Toggle the ROI board open or closed
     */
    toggleRoi() {
        this.state.isRoiExpanded = !this.state.isRoiExpanded;

        if (this.state.isRoiExpanded) {
            this.applyRoiExpandedState();
        } else {
            this.applyRoiCollapsedState();
        }

        this.state.save();
    }

    /**
     * Apply ROI board expanded state: show it and draw it, since a collapsed
     * board is never drawn
     */
    applyRoiExpandedState() {
        const roiContainer = this.container.querySelector('#mwi-dt-roi-container');
        const toggle = this.container.querySelector('#mwi-dt-roi-toggle');

        if (roiContainer) {
            roiContainer.style.display = 'block';
            if (this.callbacks.onUpdateRoi) this.callbacks.onUpdateRoi();
        }
        if (toggle) toggle.textContent = '▼';
    }

    /**
     * Apply ROI board collapsed state
     */
    applyRoiCollapsedState() {
        const roiContainer = this.container.querySelector('#mwi-dt-roi-container');
        const toggle = this.container.querySelector('#mwi-dt-roi-toggle');

        if (roiContainer) roiContainer.style.display = 'none';
        if (toggle) toggle.textContent = '▶';
    }

    /**
     * Apply initial states
     */
    applyInitialStates() {
        // Apply initial collapsed state
        if (this.state.isCollapsed) {
            this.applyCollapsedState();
        }

        // Apply initial keys expanded state
        if (this.state.isKeysExpanded) {
            this.applyKeysExpandedState();
        }

        // Apply initial run history expanded state
        if (this.state.isRunHistoryExpanded) {
            this.applyRunHistoryExpandedState();
        }

        // Apply the initial chart state, either way: the markup starts with the chart showing
        if (this.state.isChartExpanded) {
            this.applyChartExpandedState();
        } else {
            this.applyChartCollapsedState();
        }

        // The ROI board starts closed unless it was left open
        if (this.state.isRoiExpanded) {
            this.applyRoiExpandedState();
        }
    }

    /**
     * Setup the in-header button that resets the tracker to its default position.
     * Position clamping keeps a dragged panel on-screen, but a user who just wants
     * it back in the default spot still needs a manual way to do that.
     */
    setupResetPositionButton() {
        const resetBtn = this.container.querySelector('#mwi-dt-reset-position-btn');
        if (!resetBtn) return;

        resetBtn.addEventListener('click', (e) => {
            e.stopPropagation(); // Don't start a drag from the header
            this.resetPosition();
        });
    }

    /**
     * Reset dungeon tracker position to default (center)
     */
    resetPosition() {
        // Clear saved position (re-enables default centering) and size (back to auto)
        this.state.position = null;
        this.resetSize();

        // Re-apply position styling
        this.state.updatePosition(this.container);

        // Save updated state
        this.state.save();

        // Show brief notification
        this.showNotification('Dungeon Tracker position and size reset');
    }

    /**
     * Show temporary notification message
     * @param {string} message - Notification text
     */
    showNotification(message) {
        const notification = document.createElement('div');
        // In a span: a text node on the root cannot take the text zoom, which scales the root's children
        const text = document.createElement('span');
        text.textContent = message;
        notification.appendChild(text);
        notification.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            background: rgba(74, 158, 255, 0.95);
            color: white;
            padding: 12px 24px;
            border-radius: 6px;
            font-family: 'Segoe UI', sans-serif;
            font-size: 14px;
            font-weight: bold;
            z-index: ${config.Z_NOTIFICATION};
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
            pointer-events: none;
        `;

        markToolashaSurface(notification, 'popover');
        document.body.appendChild(notification);

        // Fade out and remove after 2 seconds
        this.timerRegistry.scheduleTimeout(() => {
            notification.style.transition = 'opacity 0.3s ease';
            notification.style.opacity = '0';
            this.timerRegistry.scheduleTimeout(() => notification.remove(), 300);
        }, 2000);
    }

    cleanup() {
        this.detachResize?.();
        this.detachResize = null;
        this.userSize = null;
        if (this.resizeHandler) {
            window.removeEventListener('resize', this.resizeHandler);
            this.resizeHandler = null;
        }
        // Remove document-level drag listeners
        if (this.dragMoveHandler) {
            document.removeEventListener('pointermove', this.dragMoveHandler);
            this.dragMoveHandler = null;
        }
        if (this.dragUpHandler) {
            document.removeEventListener('pointerup', this.dragUpHandler);
            document.removeEventListener('pointercancel', this.dragUpHandler);
            this.dragUpHandler = null;
        }

        this.timerRegistry.clearAll();
    }
}

export default DungeonTrackerUIInteractions;
