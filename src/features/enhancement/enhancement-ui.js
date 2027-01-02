/**
 * Enhancement Tracker Floating UI
 * Displays enhancement session statistics in a draggable panel
 * Based on Ultimate Enhancement Tracker v3.7.9
 */

import enhancementTracker from './enhancement-tracker.js';
import {
    SessionState,
    getSessionDuration,
    getCurrentLegCounters,
    mergedExpectation,
    hasPredictionLegs,
    getProtectionUsage,
    getGapAttempts,
    PHILOSOPHERS_MIRROR_HRID,
    getMirrorUsage,
    mergeSessions,
    finishedRunBlocker,
} from './enhancement-session.js';
import { attemptTailProbability, describeAttemptOutcome } from './attempt-percentile.js';
import { costVsExpected, hasUnpricedInput, valueVsCost } from './enhancement-profit.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { formatPercentage, formatLargeNumber } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeResizable } from '../../utils/floating-panel.js';
import { restoreGeometry, saveGeometry, saveOpenState, wasOpen } from '../../utils/panel-geometry.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { hasCoarsePointer } from '../../utils/mobile.js';

/** Storage key the panel's user-dragged size is remembered under. */
const GEOMETRY_KEY = 'enhancementTrackerPanel';
/** Flag in the per-character open-panel record: set when the player closed the tracker, absent otherwise */
const CLOSED_KEY = 'enhancementTrackerClosed';

/** Default size a fresh install opens at, and the floor `makeResizable` enforces. */
const DEFAULT_SIZE = { width: 350, height: 200 };

/**
 * Content's expanded max-height, in the collapse/expand transition.
 *
 * Not the panel's real height ceiling — that is whatever the resize grip was
 * dragged to, or `auto`. This only needs to be bigger than any realistic
 * resized height so the `max-height` transition (which animates 0 -> this on
 * expand) never itself becomes the thing capping the content.
 */
const EXPANDED_CONTENT_MAX_HEIGHT = '3000px';

// UI Style Constants: the game's plain look. `accent` marks the live row, status and blessed counts;
// good/bad stay green/red and gold stays on costs.
const STYLE = {
    colors: {
        primary: GAME_COLORS.frame,
        background: GAME_COLORS.background,
        border: GAME_COLORS.border,
        textPrimary: GAME_COLORS.text,
        textSecondary: GAME_COLORS.textDim,
        accent: '#9ec4ff',
        danger: GAME_COLORS.bad,
        success: GAME_COLORS.good,
        headerBg: 'transparent',
        gold: '#FFD700',
    },
    borderRadius: {
        small: '4px',
        medium: '8px',
        large: '12px',
    },
    transitions: {
        fast: 'all 0.15s ease',
        medium: 'all 0.25s ease',
    },
};

// Table styling
const compactTableStyle = `
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
    margin: 0;
`;

const compactHeaderStyle = `
    padding: 4px 6px;
    background: ${STYLE.colors.headerBg};
    border: 1px solid ${STYLE.colors.border};
    color: ${STYLE.colors.textPrimary};
    font-weight: bold;
    text-align: center;
`;

const compactCellStyle = `
    padding: 3px 6px;
    border: 1px solid ${GAME_COLORS.border};
    color: ${STYLE.colors.textPrimary};
`;

const mergeChipStyle = `
    background: none;
    border: 1px solid ${STYLE.colors.border};
    color: ${STYLE.colors.textPrimary};
    cursor: pointer;
    font-size: 11px;
    padding: 1px 8px;
    border-radius: 3px;
`;

/**
 * One session's headline figures as plain text, for the clipboard.
 *
 * Close enough to what the panel shows to tell the same story pasted into a
 * guild chat or a bug report, but flattened — the per-level table and the
 * predictions math underneath it don't survive a paste, and a wall of numbers
 * nobody asked for is worse than the few that answer "how did the run go".
 *
 * @param {Object} session - From `enhancementTracker.getCurrentSession()`
 * @param {Object} [options]
 * @param {string} [options.itemName] - Falls back to the session's own name/hrid
 * @param {Function} [options.formatNum] - Number formatter matching the panel
 * @param {Function} [options.formatDuration] - Seconds → readable duration
 * @returns {string}
 */
export function enhancementSessionText(
    session,
    { itemName, formatNum = (num) => String(Math.round(num)), formatDuration = (seconds) => `${seconds}s` } = {}
) {
    if (!session) return 'Enhancement Tracker\nNo session.';

    const name = itemName || session.itemName || session.itemHrid;
    const done = session.state === SessionState.COMPLETED;
    const lines = [
        'Enhancement Tracker',
        `${name} +${session.startLevel} → +${session.targetLevel}${done ? ' (completed)' : ' (in progress)'}`,
        `Duration: ${formatDuration(getSessionDuration(session))}`,
        `Attempts: ${session.totalAttempts || 0} ` +
            `(${session.totalSuccesses || 0} success, ${session.totalBlessed || 0} blessed, ` +
            `${session.totalFailures || 0} fail)`,
        ...(getGapAttempts(session) > 0
            ? [`${getGapAttempts(session)} attempts missed during a gap (not counted or costed)`]
            : []),
        `Protections used: ${getProtectionUsage(session).count}`,
        ...(getMirrorUsage(session).count > 0 ? [`Philosopher's Mirrors used: ${getMirrorUsage(session).count}`] : []),
        // A total that leaves an unpriced input out is a partial bill, and says so
        `Total cost: ${formatNum(session.totalCost || 0)}${hasUnpricedInput(session) ? ' (partial: an input had no price)' : ''}`,
    ];

    const duration = getSessionDuration(session);
    if (duration >= 5 && session.totalXP > 0) {
        const xpPerHour = Math.floor((session.totalXP / duration) * 3600);
        lines.push(`XP: ${formatNum(session.totalXP)} (${formatNum(xpPerHour)}/h)`);
    }

    // Cost against the prediction, at this run's own leg — the same comparison
    // the panel draws underneath the per-level table, just in words.
    const legForecast = hasPredictionLegs(session) ? mergedExpectation(session)?.expected : null;
    if (session.predictions || legForecast) {
        const cost = legForecast
            ? costVsExpected(session, null, legForecast)
            : costVsExpected(session, getCurrentLegCounters(session));
        if (cost) {
            const word = cost.diff >= 0 ? 'below' : 'above';
            lines.push(
                `Cost vs expected: ${formatNum(cost.expectedCost)} expected, ${cost.factor.toFixed(2)}x, ` +
                    `${formatNum(Math.abs(cost.diff))} ${word}`
            );
        }
    }

    return lines.join('\n');
}

/**
 * The note that a session missed attempts in a gap: a reload or dropped connection ran past one
 * attempt, so they are in neither its counts nor its spend. Distinct from the `*` on a total.
 * @param {number} missed - Attempts missed
 * @returns {string} HTML, empty when none
 */
function gapNoteHTML(missed) {
    if (!(missed > 0)) return '';
    return `
                <div class="enh-gap-note" style="font-size: 12px; margin-top: 4px; color: ${STYLE.colors.textSecondary};" title="These attempts completed while no page was connected. They are not in the counts or the cost.">
                    ${missed} attempt${missed === 1 ? '' : 's'} missed during a gap
                </div>`;
}

/**
 * Enhancement UI Manager
 */
class EnhancementUI {
    constructor() {
        this.floatingUI = null;
        this.currentViewingIndex = -1; // Index in sessions array (-1 = default to latest)
        this.updateDebounce = null;
        this.isDragging = false;
        this.unregisterScreenObserver = null;
        this.panelRemovalObserver = null;
        this.settingChangeHandlers = [];
        this.isOnEnhancingScreen = false;
        this.isCollapsed = false; // Track collapsed state
        this.manualHidden = false; // Closed by the player, which a reload keeps
        this.closedLoad = null; // The read of whether it was left closed, while it runs
        this.mergeMode = false; // Viewing a combined summary of several sessions
        this.mergeSelected = new Set(); // Session ids checked for the merge
        this.screenToggleButton = null; // In-panel show/hide button on the Enhancing screen
        this.updateInterval = null;
        this.timerRegistry = createTimerRegistry();
        this.dragHandle = null;
        this.dragMouseDownHandler = null;
        this.dragMoveHandler = null;
        this.dragUpHandler = null;
        this.detachResize = null;
        // The size to snap back to on expand — either the default, or whatever
        // the user last dragged the resize grip to.
        this.expandedWidth = DEFAULT_SIZE.width;
        this.expandedHeight = null;
    }

    /**
     * Initialize the UI
     */
    initialize() {
        this.createFloatingUI();
        this.restoreClosed();
        this.updateUI();

        registerCommand({
            name: 'Enhancement Tracker',
            row: 'enhancementSession',
            hint: 'Show or hide the enhancing cost/luck/worth-it panel',
            run: () => this.toggle(),
        });

        // Set up screen observer for visibility control
        this.setupScreenObserver();

        // Update UI every second during active sessions
        this.updateInterval = setInterval(() => {
            if (document.hidden) return;
            // The merge view is a snapshot the user is reading and clicking
            // through; a per-second rebuild would drop its checkbox state.
            if (this.mergeMode) return;
            const session = this.getCurrentSession();
            if (session && session.state === SessionState.TRACKING) {
                this.updateUI();
            }
        }, 1000);
        this.timerRegistry.registerInterval(this.updateInterval);
    }

    /**
     * Set up screen observer to detect Enhancing screen using centralized observer
     */
    setupScreenObserver() {
        // Check if main feature is enabled
        const trackerEnabled = config.getSetting('enhancementTracker');

        if (!trackerEnabled) {
            // Main feature disabled, hide tracker
            this.hide();
        } else {
            // Check if setting is enabled (default to false if undefined)
            const showOnlyOnEnhancingScreen = config.getSetting('enhancementTracker_showOnlyOnEnhancingScreen');

            if (showOnlyOnEnhancingScreen !== true) {
                // Setting is disabled or undefined, always show tracker
                this.isOnEnhancingScreen = true;
                this.updateVisibility();
            } else {
                // Setting enabled, check current screen
                this.checkEnhancingScreen();
                this.updateVisibility();
            }
        }

        // Register with centralized DOM observer for enhancing panel detection
        this.unregisterScreenObserver = domObserver.onClass(
            'EnhancementUI-ScreenDetection',
            'EnhancingPanel_enhancingPanel',
            (panel) => {
                this.isOnEnhancingScreen = true;
                this.updateVisibility();
                // A show/hide button on the Enhancing screen itself, like the
                // marketplace's Bulk Sell tab.
                this.injectScreenToggleButton(panel);
                // Setup removal observer when panel appears
                this.setupPanelRemovalObserver(panel);
            },
            { debounce: false }
        );

        // Setup setting change listeners (event-driven, no polling)
        this.setupSettingChangeListeners();

        // Check if panel already exists and setup removal observer
        const existingPanel = document.querySelector('[class*="EnhancingPanel_enhancingPanel"]');
        if (existingPanel) {
            this.isOnEnhancingScreen = true;
            this.updateVisibility();
            this.injectScreenToggleButton(existingPanel);
            this.setupPanelRemovalObserver(existingPanel);
        }
    }

    /**
     * Setup listeners for setting changes (replaces polling)
     */
    setupSettingChangeListeners() {
        // Listen for main tracker toggle
        const onTrackerChange = (enabled) => {
            // Off or on, a manual hide is over: the next time the feature starts, its panel shows
            this.setClosed(false);
            if (!enabled) {
                this.hide();
                // The Enhancing-screen toggle belongs to the feature; drop it.
                if (this.screenToggleButton) {
                    this.screenToggleButton.remove();
                    this.screenToggleButton = null;
                }
            } else {
                this.updateVisibility();
                const panel = document.querySelector('[class*="EnhancingPanel_enhancingPanel"]');
                if (panel) this.injectScreenToggleButton(panel);
            }
        };
        config.onSettingChange('enhancementTracker', onTrackerChange);
        this.settingChangeHandlers.push({ key: 'enhancementTracker', handler: onTrackerChange });

        // Listen for "show only on enhancing screen" toggle
        const onScreenSettingChange = (enabled) => {
            if (enabled !== true) {
                // Setting disabled - always show (if main tracker enabled)
                this.isOnEnhancingScreen = true;
            } else {
                // Setting enabled - check actual screen
                this.checkEnhancingScreen();
            }
            this.updateVisibility();
        };
        config.onSettingChange('enhancementTracker_showOnlyOnEnhancingScreen', onScreenSettingChange);
        this.settingChangeHandlers.push({
            key: 'enhancementTracker_showOnlyOnEnhancingScreen',
            handler: onScreenSettingChange,
        });

        // The worth-it line prices the piece on the player's Sell side: redraw when that side moves
        const onSellSideChange = () => this.scheduleUpdate();
        for (const key of ['profitCalc_pricingMode', ...PATIENT_TICK_SETTING_KEYS]) {
            config.onSettingChange(key, onSellSideChange);
            this.settingChangeHandlers.push({ key, handler: onSellSideChange });
        }
    }

    /**
     * Setup observer to detect when enhancing panel is removed from DOM
     * @param {HTMLElement} panel - The enhancing panel element
     */
    setupPanelRemovalObserver(panel) {
        // Disconnect existing observer if any
        if (this.panelRemovalObserver) {
            this.panelRemovalObserver.disconnect();
        }

        // Find MainPanel_mainPanel (grandparent) - the container itself gets replaced on navigation
        const subPanelContainer = panel.parentElement;
        const mainPanel = subPanelContainer?.parentElement;

        if (!mainPanel || !mainPanel.className?.includes?.('MainPanel_mainPanel')) {
            // Fallback: find by class
            const fallbackMainPanel = document.querySelector('[class*="MainPanel_mainPanel"]');
            if (!fallbackMainPanel) {
                return;
            }
            this.observeMainPanelForNavigation(fallbackMainPanel);
        } else {
            this.observeMainPanelForNavigation(mainPanel);
        }
    }

    /**
     * Observe MainPanel_mainPanel for navigation (subPanelContainer removal)
     * @param {HTMLElement} mainPanel - The main panel element to observe
     */
    observeMainPanelForNavigation(mainPanel) {
        this.panelRemovalObserver = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
                    for (const node of mutation.removedNodes) {
                        // Check if subPanelContainer was removed (contains the enhancing panel)
                        if (
                            node.nodeType === Node.ELEMENT_NODE &&
                            node.className?.includes?.('MainPanel_subPanelContainer')
                        ) {
                            // Check if EnhancingPanel was inside the removed container
                            const hadEnhancingPanel = node.querySelector('[class*="EnhancingPanel_enhancingPanel"]');
                            if (hadEnhancingPanel) {
                                this.isOnEnhancingScreen = false;
                                this.updateVisibility();
                                return;
                            }
                        }
                    }
                }
            }
        });

        this.panelRemovalObserver.observe(mainPanel, {
            childList: true,
        });
    }

    /**
     * Check if currently on Enhancing screen
     */
    checkEnhancingScreen() {
        const enhancingPanel = document.querySelector('[class*="EnhancingPanel_enhancingPanel"]');
        const wasOnEnhancingScreen = this.isOnEnhancingScreen;
        this.isOnEnhancingScreen = !!enhancingPanel;

        if (wasOnEnhancingScreen !== this.isOnEnhancingScreen) {
            this.updateVisibility();
        }
    }

    /**
     * Update visibility based on screen state and settings
     */
    updateVisibility() {
        const trackerEnabled = config.getSetting('enhancementTracker');
        const showOnlyOnEnhancingScreen = config.getSetting('enhancementTracker_showOnlyOnEnhancingScreen');

        // If main tracker is disabled, always hide
        if (!trackerEnabled) {
            this.hide();
        } else if (this.manualHidden || this.closedLoad) {
            // A manual toggle (command palette) wins over the auto-show logic
            // until the user toggles it back on.
            this.hide();
        } else if (showOnlyOnEnhancingScreen !== true) {
            this.show();
        } else if (this.isOnEnhancingScreen) {
            this.show();
        } else {
            this.hide();
        }
    }

    /**
     * Get currently viewed session
     */
    getCurrentSession() {
        const sessions = Object.values(enhancementTracker.getAllSessions());
        if (sessions.length === 0) return null;

        // Default to latest session on first load
        if (this.currentViewingIndex === -1) {
            this.currentViewingIndex = sessions.length - 1;
        }

        // Ensure index is valid
        if (this.currentViewingIndex >= sessions.length) {
            this.currentViewingIndex = sessions.length - 1;
        }
        if (this.currentViewingIndex < 0) {
            this.currentViewingIndex = 0;
        }

        return sessions[this.currentViewingIndex];
    }

    /**
     * Switch viewing to a specific session by ID
     * @param {string} sessionId - Session ID to view
     */
    switchToSession(sessionId) {
        const sessions = Object.values(enhancementTracker.getAllSessions());
        const index = sessions.findIndex((session) => session.id === sessionId);

        if (index !== -1) {
            this.currentViewingIndex = index;
        }
    }

    /**
     * Bring the panel up on one session, as Enhancing History's link to the run in progress does.
     * @param {string} sessionId
     */
    showSession(sessionId) {
        this.mergeMode = false;
        this.styleMergeButton();
        this.switchToSession(sessionId);
        this.reveal();
    }

    /**
     * Bring the panel up in merge mode with these sessions picked. Nothing is merged until the player
     * presses Merge there.
     * @param {string[]} sessionIds
     */
    openMerge(sessionIds) {
        this.mergeMode = true;
        this.mergeSelected = new Set(sessionIds);
        this.styleMergeButton();
        this.reveal();
    }

    /** Show the panel, undoing a manual hide or a collapse, and draw it */
    reveal() {
        this.setClosed(false);
        this.show();
        if (this.isCollapsed) this.toggleCollapse();
        if (this.floatingUI) bringPanelToFront(this.floatingUI);
        this.updateUI();
    }

    /**
     * Create the floating UI panel
     */
    createFloatingUI() {
        if (this.floatingUI && document.body.contains(this.floatingUI)) {
            return this.floatingUI;
        }

        // Main container
        this.floatingUI = document.createElement('div');
        this.floatingUI.id = 'enhancementFloatingUI';
        Object.assign(this.floatingUI.style, {
            position: 'fixed',
            top: '50px',
            right: '50px',
            zIndex: String(config.Z_FLOATING_PANEL),
            fontSize: '14px',
            padding: '0',
            borderRadius: GAME_FRAME.borderRadius,
            boxShadow: GAME_FRAME.boxShadow,
            overflow: 'hidden',
            // Clamped so the first open on a phone is not wider than the screen
            width: `min(${DEFAULT_SIZE.width}px, 92vw)`,
            minHeight: 'auto',
            background: GAME_FRAME.background,
            border: GAME_FRAME.border,
            color: STYLE.colors.textPrimary,
            display: 'flex',
            flexDirection: 'column',
            // No blanket transition here — a resize drag sets `width`/`height` on
            // every pointermove, and animating each of those makes the panel trail
            // behind the cursor. Collapse/expand applies its own transition just
            // for the moment it needs one.
        });

        // Create header
        const header = this.createHeader();
        this.floatingUI.appendChild(header);

        // Create content area
        const content = document.createElement('div');
        content.id = 'enhancementPanelContent';
        content.style.padding = '15px';
        content.style.flexGrow = '1';
        content.style.overflow = 'auto';
        content.style.transition = 'max-height 0.2s ease, opacity 0.2s ease';
        content.style.maxHeight = EXPANDED_CONTENT_MAX_HEIGHT;
        content.style.opacity = '1';
        this.floatingUI.appendChild(content);

        // Make draggable
        this.makeDraggable(header);

        // Make resizable — a grip in the bottom-right corner, matching every
        // other floating panel. Only the size is remembered (not position): the
        // panel already has its own drag-to-move that does not persist, and
        // this only has to answer the user having to redo a resize every load.
        this.detachResize = makeResizable(this.floatingUI, {
            minWidth: 280,
            minHeight: 160,
            onResize: ({ width, height }) => {
                this.expandedWidth = width;
                this.expandedHeight = height;
                saveGeometry(GEOMETRY_KEY, { width, height });
            },
        });

        // Add to page
        document.body.appendChild(this.floatingUI);
        registerFloatingPanel(this.floatingUI);

        restoreGeometry(this.floatingUI, GEOMETRY_KEY, DEFAULT_SIZE, { position: false }).then(() => {
            const width = parseFloat(this.floatingUI?.style.width);
            if (Number.isFinite(width)) this.expandedWidth = width;
            const height = parseFloat(this.floatingUI?.style.height);
            if (Number.isFinite(height)) this.expandedHeight = height;
        });

        return this.floatingUI;
    }

    /**
     * Create header with title and navigation
     */
    createHeader() {
        const header = document.createElement('div');
        header.id = 'enhancementPanelHeader';
        Object.assign(header.style, {
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            cursor: 'move',
            padding: '10px 15px',
            background: STYLE.colors.headerBg,
            borderBottom: `1px solid ${STYLE.colors.border}`,
            userSelect: 'none',
            flexShrink: '0',
        });

        // Top row: title and controls. The session counter used to live here
        // too, squeezed between the title and six control buttons — narrow
        // enough that "(2/5)" clipped to "(2". It gets its own row below
        // instead, where it always has the panel's full width to say its piece.
        const topRow = document.createElement('div');
        Object.assign(topRow.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '6px',
        });

        const title = document.createElement('span');
        title.textContent = 'Enhancement Tracker';
        Object.assign(title.style, {
            fontWeight: 'bold',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            minWidth: '0',
        });

        // Navigation container
        const navContainer = document.createElement('div');
        Object.assign(navContainer.style, {
            display: 'flex',
            gap: '2px',
            alignItems: 'center',
            flexShrink: '0',
        });

        // Previous session button
        const prevButton = this.createNavButton('◀', () => this.navigateSession(-1));

        // Next session button
        const nextButton = this.createNavButton('▶', () => this.navigateSession(1));

        // Merge button — combine several sessions into one summary
        const mergeButton = this.createMergeButton();

        // Copy the session on view to the clipboard as text
        const copyButton = this.createCopyButton();

        const closeButton = this.createCloseButton();

        // Collapse button
        const collapseButton = this.createCollapseButton();

        // Clear sessions button
        const clearButton = this.createClearButton();

        navContainer.appendChild(prevButton);
        navContainer.appendChild(nextButton);
        navContainer.appendChild(mergeButton);
        navContainer.appendChild(copyButton);
        navContainer.appendChild(collapseButton);
        navContainer.appendChild(clearButton);
        navContainer.appendChild(closeButton);
        // Height only: seven buttons have no width to spare at 250px
        if (hasCoarsePointer()) {
            for (const button of navContainer.children) button.style.minHeight = '28px';
        }

        topRow.appendChild(title);
        topRow.appendChild(navContainer);

        // Session counter, on its own row so it is never fighting the buttons
        // for space. Hidden (not just empty) when there is nothing to say, so
        // it doesn't leave a blank sliver under the title before any session
        // exists.
        const sessionCounter = document.createElement('span');
        sessionCounter.id = 'enhancementSessionCounter';
        Object.assign(sessionCounter.style, {
            fontSize: '12px',
            opacity: '0.7',
            whiteSpace: 'nowrap',
            display: 'none',
        });

        header.appendChild(topRow);
        header.appendChild(sessionCounter);
        // At phone width the 28px close button left the title too little room and it was cut off
        if (hasCoarsePointer()) {
            header.style.padding = '10px 8px';
            topRow.style.gap = '4px';
        }

        return header;
    }

    /**
     * The header's close button: the same hide as the "∑ Tracker" button and the command palette.
     * @returns {HTMLButtonElement}
     */
    createCloseButton() {
        const button = this.createNavButton('✕', (event) => {
            event.stopPropagation();
            this.toggle();
        });
        button.id = 'enhancementCloseButton';
        button.title = 'Close. Reopen with "∑ Tracker" on the Enhancing screen or from the command palette.';
        button.setAttribute('aria-label', 'Close the Enhancement Tracker');
        // The header drags the panel; a press on this button must not
        button.dataset.dragIgnore = 'true';
        if (hasCoarsePointer()) Object.assign(button.style, { minWidth: '28px', minHeight: '28px' });
        return button;
    }

    /**
     * Create navigation button
     */
    createNavButton(text, onClick) {
        const button = document.createElement('button');
        button.textContent = text;
        Object.assign(button.style, {
            background: 'none',
            border: 'none',
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '14px',
            padding: '2px 5px',
            borderRadius: '3px',
            transition: STYLE.transitions.fast,
        });

        button.addEventListener('mouseover', () => {
            button.style.color = STYLE.colors.accent;
            button.style.background = 'rgba(255, 255, 255, 0.1)';
        });
        button.addEventListener('mouseout', () => {
            button.style.color = STYLE.colors.textPrimary;
            button.style.background = 'none';
        });
        button.addEventListener('click', onClick);

        return button;
    }

    /**
     * Create the copy-session-as-text button.
     *
     * Puts the session currently in view on the clipboard as plain text, for
     * pasting into a guild chat or a bug report without a screenshot — the
     * same move Combat Statistics offers for a fight. Silently does nothing
     * without a session or a clipboard to write to, rather than a header
     * button that pops an error over a panel that otherwise has nothing to
     * say (no sessions yet is the panel's normal empty state, not a failure).
     */
    createCopyButton() {
        const button = document.createElement('button');
        button.innerHTML = '⧉';
        button.title = 'Copy the session in view to the clipboard as text';
        Object.assign(button.style, {
            background: 'none',
            border: 'none',
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '14px',
            padding: '2px 5px',
            borderRadius: '3px',
            transition: STYLE.transitions.fast,
        });

        button.addEventListener('mouseover', () => {
            button.style.color = STYLE.colors.accent;
            button.style.background = 'rgba(255, 255, 255, 0.1)';
        });
        button.addEventListener('mouseout', () => {
            button.style.color = STYLE.colors.textPrimary;
            button.style.background = 'none';
        });
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            const session = this.getCurrentSession();
            if (!session || !navigator.clipboard) return;

            const gameData = dataManager.getInitClientData();
            const itemName = gameData?.itemDetailMap?.[session.itemHrid]?.name;
            const text = enhancementSessionText(session, {
                itemName,
                formatNum: (num) => this.formatNumber(num),
                formatDuration: (seconds) => this.formatDuration(seconds),
            });

            navigator.clipboard
                .writeText(text)
                .then(() => {
                    const original = button.innerHTML;
                    button.innerHTML = '✓';
                    setTimeout(() => (button.innerHTML = original), 1200);
                })
                .catch((error) => console.error('[EnhancementUI] Copy failed:', error));
        });

        return button;
    }

    /**
     * Create clear sessions button
     */
    createClearButton() {
        const button = document.createElement('button');
        button.innerHTML = '🗑️';
        button.title = 'Clear all sessions';
        Object.assign(button.style, {
            background: 'none',
            border: 'none',
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '14px',
            padding: '2px 5px',
            borderRadius: '3px',
            transition: STYLE.transitions.fast,
            marginLeft: '2px',
        });

        button.addEventListener('mouseover', () => {
            button.style.color = STYLE.colors.danger;
            button.style.background = 'rgba(248, 113, 113, 0.15)';
        });
        button.addEventListener('mouseout', () => {
            button.style.color = STYLE.colors.textPrimary;
            button.style.background = 'none';
        });
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            if (confirm('Clear all enhancement sessions?')) {
                this.clearAllSessions();
            }
        });

        return button;
    }

    /**
     * Create collapse button
     */
    createCollapseButton() {
        const button = document.createElement('button');
        button.id = 'enhancementCollapseButton';
        button.innerHTML = '▼';
        button.title = 'Collapse panel';
        Object.assign(button.style, {
            background: 'none',
            border: 'none',
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '14px',
            padding: '2px 5px',
            borderRadius: '3px',
            transition: STYLE.transitions.fast,
        });

        button.addEventListener('mouseover', () => {
            button.style.color = STYLE.colors.accent;
            button.style.background = 'rgba(255, 255, 255, 0.1)';
        });
        button.addEventListener('mouseout', () => {
            button.style.color = STYLE.colors.textPrimary;
            button.style.background = 'none';
        });
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleCollapse();
        });

        return button;
    }

    /**
     * Create the merge-mode button. Toggles a combined view of several sessions.
     */
    createMergeButton() {
        const button = document.createElement('button');
        button.id = 'enhancementMergeButton';
        button.innerHTML = '∑';
        button.title = 'Merge sessions — combine several runs into one summary';
        Object.assign(button.style, {
            background: 'none',
            border: 'none',
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '16px',
            lineHeight: '1',
            padding: '2px 5px',
            borderRadius: '3px',
            transition: STYLE.transitions.fast,
        });

        button.addEventListener('mouseover', () => {
            if (this.mergeMode) return;
            button.style.color = STYLE.colors.accent;
            button.style.background = 'rgba(255, 255, 255, 0.1)';
        });
        button.addEventListener('mouseout', () => {
            this.styleMergeButton(button);
        });
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleMergeMode();
        });

        this.styleMergeButton(button);
        return button;
    }

    /**
     * Paint the merge button lit or unlit for the current mode.
     * @param {HTMLElement} [button] - Defaults to the header's merge button
     */
    styleMergeButton(button = document.getElementById('enhancementMergeButton')) {
        if (!button) return;
        if (this.mergeMode) {
            button.style.color = STYLE.colors.accent;
            button.style.background = 'rgba(255, 255, 255, 0.16)';
        } else {
            button.style.color = STYLE.colors.textPrimary;
            button.style.background = 'none';
        }
    }

    /**
     * Enter or leave the combined-summary view.
     */
    toggleMergeMode() {
        this.mergeMode = !this.mergeMode;
        if (this.mergeMode) {
            // A merge with nothing chosen defaults to every session of the item
            // currently in view — the common case of one item split across runs.
            if (this.mergeSelected.size === 0) {
                const current = this.getCurrentSession();
                const sessions = Object.values(enhancementTracker.getAllSessions());
                const kin = current ? sessions.filter((s) => s.itemHrid === current.itemHrid) : sessions;
                for (const session of kin) this.mergeSelected.add(session.id);
            }
        }
        this.styleMergeButton();
        this.updateUI();
    }

    /**
     * Make element draggable
     */
    makeDraggable(header) {
        let offsetX = 0;
        let offsetY = 0;

        // Pointer events so a finger works too; mousedown never fires on a
        // touchscreen, and touch-action:none stops the browser claiming the
        // gesture for scrolling
        header.style.touchAction = 'none';

        const onPointerMove = (event) => {
            if (this.isDragging) {
                const newLeft = event.clientX - offsetX;
                const newTop = event.clientY - offsetY;

                // Use absolute positioning during drag
                this.floatingUI.style.left = `${newLeft}px`;
                this.floatingUI.style.right = 'auto';
                this.floatingUI.style.top = `${newTop}px`;
            }
        };

        const onPointerUp = () => {
            this.isDragging = false;
            document.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('pointerup', onPointerUp);
            document.removeEventListener('pointercancel', onPointerUp);
            this.dragMoveHandler = null;
            this.dragUpHandler = null;
        };

        const onPointerDown = (event) => {
            bringPanelToFront(this.floatingUI);
            if (event.target.closest?.('[data-drag-ignore]')) return;
            this.isDragging = true;

            // Calculate offset from panel's current screen position
            const rect = this.floatingUI.getBoundingClientRect();
            offsetX = event.clientX - rect.left;
            offsetY = event.clientY - rect.top;

            this.dragMoveHandler = onPointerMove;
            this.dragUpHandler = onPointerUp;

            document.addEventListener('pointermove', onPointerMove);
            document.addEventListener('pointerup', onPointerUp);
            document.addEventListener('pointercancel', onPointerUp);
        };

        if (this.dragHandle && this.dragMouseDownHandler) {
            this.dragHandle.removeEventListener('pointerdown', this.dragMouseDownHandler);
        }

        this.dragHandle = header;
        this.dragMouseDownHandler = onPointerDown;

        header.addEventListener('pointerdown', onPointerDown);
    }

    /**
     * Toggle panel collapse state
     */
    toggleCollapse() {
        this.isCollapsed = !this.isCollapsed;
        const content = document.getElementById('enhancementPanelContent');
        const button = document.getElementById('enhancementCollapseButton');
        const grip = this.floatingUI.querySelector('.toolasha-resize-grip');

        // Collapse/expand is the one time the panel's width should visibly
        // animate; a resize drag sets the same property every pointermove and
        // must not inherit this or it would trail behind the cursor. Cleared
        // once the animation has had time to finish.
        this.floatingUI.style.transition = 'width 0.2s ease';
        this.timerRegistry.scheduleTimeout(() => {
            if (this.floatingUI) this.floatingUI.style.transition = '';
        }, 220);

        if (this.isCollapsed) {
            // Remember whatever size the resize grip left the panel at, so
            // expanding returns to it instead of snapping to the default.
            const currentWidth = parseFloat(this.floatingUI.style.width);
            if (Number.isFinite(currentWidth)) this.expandedWidth = currentWidth;
            if (this.floatingUI.style.height) {
                const currentHeight = parseFloat(this.floatingUI.style.height);
                if (Number.isFinite(currentHeight)) this.expandedHeight = currentHeight;
            }

            // Collapsed state
            content.style.maxHeight = '0px';
            content.style.opacity = '0';
            content.style.padding = '0 15px';
            button.innerHTML = '▶';
            button.title = 'Expand panel';
            this.floatingUI.style.width = '250px';
            // Let the panel shrink to just its header — an explicit resized
            // height would otherwise leave a blank gap below the collapsed content
            this.floatingUI.style.height = '';
            if (grip) grip.style.display = 'none';

            // Show compact summary after content fades
            this.timerRegistry.scheduleTimeout(() => {
                this.showCollapsedSummary();
            }, 200);
        } else {
            // Expanded state
            this.hideCollapsedSummary();
            content.style.maxHeight = EXPANDED_CONTENT_MAX_HEIGHT;
            content.style.opacity = '1';
            content.style.padding = '15px';
            button.innerHTML = '▼';
            button.title = 'Collapse panel';
            this.floatingUI.style.width = `${this.expandedWidth}px`;
            if (this.expandedHeight) this.floatingUI.style.height = `${this.expandedHeight}px`;
            if (grip) grip.style.display = '';
        }
    }

    /**
     * Show compact summary in collapsed state
     */
    showCollapsedSummary() {
        if (!this.isCollapsed) return;

        const session = this.getCurrentSession();
        const sessions = Object.values(enhancementTracker.getAllSessions());

        // Remove any existing summary
        this.hideCollapsedSummary();

        if (sessions.length === 0 || !session) return;

        const gameData = dataManager.getInitClientData();
        const itemDetails = gameData?.itemDetailMap?.[session.itemHrid];
        const itemName = itemDetails?.name || 'Unknown Item';

        const totalAttempts = session.totalAttempts;
        const totalSuccess = session.totalSuccesses;
        const successRate = totalAttempts > 0 ? Math.floor((totalSuccess / totalAttempts) * 100) : 0;
        const statusIcon = session.state === SessionState.COMPLETED ? '✅' : '🟢';

        const summary = document.createElement('div');
        summary.id = 'enhancementCollapsedSummary';
        Object.assign(summary.style, {
            padding: '10px 15px',
            fontSize: '12px',
            borderTop: `1px solid ${STYLE.colors.border}`,
            color: STYLE.colors.textPrimary,
        });

        summary.innerHTML = `
            <div style="font-weight: bold; margin-bottom: 4px;">${itemName} → +${session.targetLevel}</div>
            <div style="opacity: 0.8;">${statusIcon} ${totalAttempts} attempts | ${successRate}% rate</div>
        `;

        this.floatingUI.appendChild(summary);
    }

    /**
     * Hide collapsed summary
     */
    hideCollapsedSummary() {
        const summary = document.getElementById('enhancementCollapsedSummary');
        if (summary) {
            summary.remove();
        }
    }

    /**
     * Navigate between sessions
     */
    navigateSession(direction) {
        const sessions = Object.values(enhancementTracker.getAllSessions());
        if (sessions.length === 0) return;

        this.currentViewingIndex += direction;

        // Wrap around
        if (this.currentViewingIndex < 0) {
            this.currentViewingIndex = sessions.length - 1;
        } else if (this.currentViewingIndex >= sessions.length) {
            this.currentViewingIndex = 0;
        }

        this.updateUI();

        // Update collapsed summary if in collapsed state
        if (this.isCollapsed) {
            this.showCollapsedSummary();
        }
    }

    /**
     * Clear all sessions
     */
    async clearAllSessions() {
        await enhancementTracker.clearSessions();

        this.currentViewingIndex = 0;
        this.updateUI();

        // Hide collapsed summary if shown
        if (this.isCollapsed) {
            this.hideCollapsedSummary();
        }
    }

    /**
     * Update UI content (debounced)
     */
    scheduleUpdate() {
        if (this.updateDebounce) {
            this.timerRegistry.cancelTimeout(this.updateDebounce);
        }
        this.updateDebounce = this.timerRegistry.scheduleTimeout(() => this.updateUI(), 100);
    }

    /**
     * Update UI content (immediate)
     */
    updateUI() {
        if (!this.floatingUI || !document.body.contains(this.floatingUI)) {
            return;
        }

        const content = document.getElementById('enhancementPanelContent');
        if (!content) return;

        // Resolve current session index before updating counter
        // (getCurrentSession resolves the -1 sentinel to the latest index)
        const session = this.getCurrentSession();

        // Update session counter
        this.updateSessionCounter();

        const sessions = Object.values(enhancementTracker.getAllSessions());

        // No sessions
        if (sessions.length === 0) {
            content.innerHTML = `
                <div style="text-align: center; padding: 40px 20px; color: ${STYLE.colors.textSecondary};">
                    <div style="font-size: 32px; margin-bottom: 10px;">✧</div>
                    <div style="font-size: 14px;">Begin enhancing to populate data</div>
                </div>
            `;
            return;
        }

        // Merge mode: a checklist of sessions and their combined summary
        if (this.mergeMode) {
            this.renderMergeView(content, sessions);
            return;
        }

        if (!session) {
            content.innerHTML = '<div style="text-align: center; color: ${STYLE.colors.danger};">Invalid session</div>';
            return;
        }

        // Remember expanded state before updating
        const detailsId = `cost-details-${session.id}`;
        const detailsElement = document.getElementById(detailsId);
        const wasExpanded = detailsElement && detailsElement.style.display !== 'none';

        // Build UI content
        content.innerHTML = this.generateSessionHTML(session);

        // Restore expanded state after updating
        if (wasExpanded) {
            const newDetailsElement = document.getElementById(detailsId);
            if (newDetailsElement) {
                newDetailsElement.style.display = 'block';
            }
        }

        // Update collapsed summary if in collapsed state
        if (this.isCollapsed) {
            this.showCollapsedSummary();
        }
    }

    /**
     * Update session counter in header
     */
    updateSessionCounter() {
        const counter = document.getElementById('enhancementSessionCounter');
        if (!counter) return;

        const sessions = Object.values(enhancementTracker.getAllSessions());
        if (sessions.length === 0) {
            counter.textContent = '';
            counter.style.display = 'none';
        } else if (this.mergeMode) {
            counter.textContent = `(merge ${this.mergeSelected.size}/${sessions.length})`;
            counter.style.display = '';
        } else {
            counter.textContent = `(${this.currentViewingIndex + 1}/${sessions.length})`;
            counter.style.display = '';
        }
    }

    /**
     * Expected figures for a session that ran in several legs: the combined forecast rebuilt from
     * each leg's own prediction (see mergedExpectation) against all of the session's attempts and
     * protections. No percentile — a combination of different distributions has no single spread
     * to read the outcome against. The cost comparison uses the combined expectation.
     * @param {Object} session - Session object
     * @param {{expectedAttempts: number, expectedProtections: number, basis?: string, fromLevel?: number,
     *   toLevel?: number}} summed - From mergedExpectation
     * @returns {string} HTML
     */
    generateSummedPredictionHTML(session, summed) {
        const { expectedAttempts: expAtt, expectedProtections: expProt } = summed;
        const how =
            summed.basis === 'path'
                ? `Rebuilt from each run's own prediction (made on the stats you had at the time): the expected climb ` +
                  `+${summed.fromLevel} to +${summed.toLevel}, one step at a time. Each step is the average of the runs ` +
                  `that forecast it, weighted by how many attempts each run made at that step's starting level. ` +
                  `Expected cost uses this session's own average price per attempt and per protection.`
                : `Summed from each run's own prediction (made on the stats you had at the time), counting each run ` +
                  `only over the stretch it covered.`;
        const factor = (actual, expected) => {
            if (!(expected > 0)) return '—';
            const val = actual / expected;
            return (val < 0.01 ? val.toFixed(3) : val.toFixed(2)) + 'x';
        };
        const color = STYLE.colors.textSecondary;
        // Cost against the summed expectation, at this session's own unit prices
        const cost = costVsExpected(session, null, summed);
        let costHTML = '';
        if (cost) {
            const good = cost.diff >= 0;
            costHTML = `
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 2px; color: ${color};">
                <div><span>Expected Cost:</span><span> ${this.formatNumber(cost.expectedCost)}</span></div>
                <div><span>Cost Factor:</span><strong> ${cost.factor.toFixed(2)}x</strong></div>
            </div>
            <div style="font-size: 12px; margin-top: 2px; color: ${good ? STYLE.colors.success : STYLE.colors.danger};">
                💰 ${this.formatNumber(Math.abs(cost.diff))} ${good ? 'below' : 'above'} expected cost
            </div>`;
        }
        return `
            <div class="enh-summed-predictions" title="${how}">
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 4px;">
                <div style="color: ${color};"><span>Expected Attempts:</span><span> ${expAtt}</span></div>
                <div style="color: ${color};"><span>Expected Prots:</span><span> ${expProt}</span></div>
            </div>
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 2px; color: ${color};">
                <div><span>Attempt Factor:</span><strong> ${factor(session.totalAttempts || 0, expAtt)}</strong></div>
                <div><span>Prot Factor:</span><strong> ${factor(getProtectionUsage(session).count, expProt)}</strong></div>
            </div>
            ${costHTML}
            </div>`;
    }

    /**
     * Generate HTML for session display
     */
    generateSessionHTML(session) {
        const gameData = dataManager.getInitClientData();
        const itemDetails = gameData?.itemDetailMap?.[session.itemHrid];
        const itemName = itemDetails?.name || 'Unknown Item';

        // Calculate stats
        const totalAttempts = session.totalAttempts;
        const totalSuccess = session.totalSuccesses;
        const totalFailure = session.totalFailures;
        const totalBlessed = session.totalBlessed || 0;

        const duration = getSessionDuration(session);
        const durationText = this.formatDuration(duration);

        // Calculate XP/hour if we have enough data (at least 5 seconds + some XP)
        const xpPerHour = duration >= 5 && session.totalXP > 0 ? Math.floor((session.totalXP / duration) * 3600) : 0;

        // Status display
        const statusColor = session.state === SessionState.COMPLETED ? STYLE.colors.success : STYLE.colors.accent;
        const statusText = session.state === SessionState.COMPLETED ? 'Completed' : 'In Progress';

        // Build HTML
        let html = `
            <div style="margin-bottom: 10px; font-size: 13px;">
                <div style="display: flex; justify-content: space-between;">
                    <span>Item:</span>
                    <strong>${itemName}</strong>
                </div>
                <div style="display: flex; justify-content: space-between;">
                    <span>Target:</span>
                    <span>+${session.targetLevel}</span>
                </div>
                <div style="display: flex; justify-content: space-between;">
                    <span>Prot:</span>
                    <span>+${session.protectFrom}${session.mixedProtection ? ' (merged runs differ)' : ''}</span>
                </div>
                <div style="display: flex; justify-content: space-between; margin-top: 5px; color: ${statusColor};">
                    <span>Status:</span>
                    <strong>${statusText}</strong>
                </div>
            </div>
        `;

        // Per-level table
        html += this.generateLevelTable(session);

        // Summary stats
        html += `
            <div style="margin-top: 8px;">
                <div style="font-size: 13px;">
                    Attempts ${totalAttempts} · Successes ${totalSuccess} · Blessed ${totalBlessed} · Failures ${totalFailure}
                </div>${gapNoteHTML(getGapAttempts(session))}
                <div style="font-size: 13px; margin-top: 4px;">
                    <span>Prots Used:</span>
                    <strong> ${getProtectionUsage(session).count}</strong>
                </div>
            </div>`;

        // A session that ran in several legs (merged, or resumed under changed stats) is read
        // against the forecast rebuilt from its legs' own predictions, and against all of its attempts
        const summed = mergedExpectation(session)?.expected || null;

        // Predictions (if available)
        if (hasPredictionLegs(session)) {
            // Legs whose forecast cannot be combined honestly (one has no prediction, or the record
            // is from before every leg was kept) show a dash rather than a wrong figure
            html += summed
                ? this.generateSummedPredictionHTML(session, summed)
                : `
            <div class="enh-merged-runs" style="margin-top: 4px; display: flex; justify-content: space-between; font-size: 12px; color: ${STYLE.colors.textSecondary};">
                <span>Expected Attempts:</span>
                <span title="This session's runs have no complete set of predictions to combine">—</span>
            </div>`;
        } else if (session.predictions) {
            const predictions = session.predictions;
            const expAtt = predictions.expectedAttempts || 0;
            const expProt = predictions.expectedProtections || 0;

            // The prediction describes the current leg of the session. After an extension the
            // running totals still carry the earlier legs, so diff against the snapshot taken
            // at extend time — otherwise a +10 → +12 extension looks ten times over budget.
            const leg = getCurrentLegCounters(session);

            // Calculate factors (like Ultimate Tracker)
            // Use more precision for small values to avoid showing 0.00x
            // No scored attempt yet is no reading: 0.000x would claim the run is far ahead
            const scored = leg.attempts > 0;
            // Measured against the unrounded forecast: a run expected to take 1.4 attempts is not one of 1
            const rawAttFactor =
                scored && expAtt > 0 ? leg.attempts / (predictions.expectedAttemptsExact ?? expAtt) : null;
            const rawProtFactor =
                scored && expProt > 0 && leg.protections !== null
                    ? leg.protections / (predictions.expectedProtectionsExact ?? expProt)
                    : null;

            // Format with appropriate precision (more decimals for small values)
            const formatFactor = (val) => {
                if (val === null) return null;
                if (val < 0.01) return val.toFixed(3);
                return val.toFixed(2);
            };

            const attFactor = formatFactor(rawAttFactor);
            const protFactor = formatFactor(rawProtFactor);

            html += `
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 4px;">
                <div style="color: ${STYLE.colors.textSecondary};">
                    <span>Expected Attempts:</span>
                    <span> ${expAtt}</span>
                </div>
                <div style="color: ${STYLE.colors.textSecondary};">
                    <span>Expected Prots:</span>
                    <span> ${expProt}</span>
                </div>
            </div>`;

            if (attFactor || protFactor) {
                html += `
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 2px; color: ${STYLE.colors.textSecondary};">
                <div>
                    <span>Attempt Factor:</span>
                    <strong> ${attFactor ? attFactor + 'x' : '—'}</strong>
                </div>
                <div>
                    <span>Prot Factor:</span>
                    <strong> ${protFactor ? protFactor + 'x' : '—'}</strong>
                </div>
            </div>`;
            }

            // Cost vs expected: what this run paid against what the prediction
            // expected it to, at this run's own unit prices — so the gap is
            // attempt/protect luck, not market drift.
            const cost = costVsExpected(session, leg);
            if (cost) {
                const good = cost.diff >= 0;
                const color = good ? STYLE.colors.success : STYLE.colors.danger;
                const word = good ? 'below' : 'above';
                html += `
            <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 2px; color: ${STYLE.colors.textSecondary};">
                <div>
                    <span>Expected Cost:</span>
                    <span> ${this.formatNumber(cost.expectedCost)}</span>
                </div>
                <div>
                    <span>Cost Factor:</span>
                    <strong> ${cost.factor.toFixed(2)}x</strong>
                </div>
            </div>
            <div style="font-size: 12px; margin-top: 2px; color: ${color};">
                💰 ${this.formatNumber(Math.abs(cost.diff))} ${word} expected cost
            </div>`;
            }

            // A finished run read as a percentile of the predicted distribution.
            // The factor above says how far the run strayed; this says how often
            // a run strays that far, which is the only honest reading of one
            // draw against a heavy-tailed spread. Only for runs that reached
            // the target — a hand-stopped session is censored, not finished —
            // and only when the prediction stored its distribution. As calibration does, nor for a
            // run with attempts missed in a gap (the count is short) or with Philosopher's Mirrors
            // (the forecast knows nothing of them): both would read as luck that did not happen.
            if (finishedRunBlocker(session) === null) {
                const tail = attemptTailProbability(predictions, leg.attempts);
                if (tail !== null) {
                    html += `
            <div style="font-size: 11px; margin-top: 2px; color: ${STYLE.colors.textSecondary};">
                ${describeAttemptOutcome(predictions.expectedAttemptsExact ?? expAtt, leg.attempts, tail)}
            </div>`;
                }
            }

            // The factors above are only meaningful against a prediction made from this
            // character's real stats; say so when it was not
            if (predictions.paramsNote) {
                html += `
            <div style="font-size: 11px; margin-top: 2px; opacity: 0.6; color: ${STYLE.colors.textSecondary};">
                ${predictions.paramsNote}
            </div>`;
            }
        } else if (session.mergedFrom?.length > 0) {
            // Merged from runs of which at least one has no prediction: nothing honest to sum
            html += `
            <div class="enh-merged-runs" style="margin-top: 4px; display: flex; justify-content: space-between; font-size: 12px; color: ${STYLE.colors.textSecondary};">
                <span>Expected Attempts:</span>
                <span title="A run in this session has no prediction to sum">— (a run had no prediction)</span>
            </div>`;
        }

        html += `
            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>Total XP Gained:</span>
                <strong>${this.formatNumber(session.totalXP)}</strong>
            </div>

            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>Session Duration:</span>
                <strong>${durationText}</strong>
            </div>

            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>XP/Hour:</span>
                <strong>${xpPerHour > 0 ? this.formatNumber(xpPerHour) : 'Calculating...'}</strong>
            </div>
        `;

        // Material costs
        html += this.generateMaterialCostsHTML(session);

        // Was it worth it — the +N resale value against what it cost to get there
        html += this.generateWorthItHTML(session);

        return html;
    }

    /**
     * Render the merge view: a checklist of sessions and the combined summary of
     * the chosen ones.
     * @param {HTMLElement} content - The panel content element
     * @param {Array<Object>} sessions - All sessions
     */
    renderMergeView(content, sessions) {
        // Drop any selections whose session has since gone (e.g. cleared)
        const ids = new Set(sessions.map((session) => session.id));
        for (const id of [...this.mergeSelected]) {
            if (!ids.has(id)) this.mergeSelected.delete(id);
        }

        const chosen = sessions.filter((session) => this.mergeSelected.has(session.id));
        const merged = mergeSessions(chosen);

        // This view is redrawn on every attempt while a picked session is live, so it keeps what
        // the user had in hand: where the panel and the pick-list were scrolled to, and whether
        // the cost breakdown was open
        const listScroll = content.querySelector('.enh-merge-list')?.scrollTop || 0;
        const contentScroll = content.scrollTop || 0;
        const details = content.querySelector('#cost-details-merged');
        const detailsOpen = Boolean(details) && details.style.display !== 'none';

        content.innerHTML = this.generateMergeListHTML(sessions) + this.generateMergedSummaryHTML(merged);
        this.wireMergeControls(content, sessions);

        const list = content.querySelector('.enh-merge-list');
        if (list) list.scrollTop = listScroll;
        const newDetails = content.querySelector('#cost-details-merged');
        if (detailsOpen && newDetails) newDetails.style.display = 'block';
        content.scrollTop = contentScroll;
    }

    /**
     * Turn the picked sessions into one persisted session, after confirmation.
     * @returns {Promise<void>}
     */
    async commitMerge() {
        const ids = [...this.mergeSelected];
        const plan = enhancementTracker.planMerge(ids);
        if (!plan.ok) {
            alert(plan.reason);
            return;
        }
        const newest = plan.ordered[plan.ordered.length - 1];
        const name =
            dataManager.getInitClientData()?.itemDetailMap?.[newest.itemHrid]?.name || newest.itemName || 'item';
        const protect = newest.protectFrom ? `protect from +${newest.protectFrom}` : 'no protection';
        // Only runs that continue each other merge; show the chain so the player sees what is joined
        const chain = [plan.ordered[0].startLevel, ...plan.ordered.map((session) => session.currentLevel)]
            .map((level) => `+${level}`)
            .join(' → ');
        let message =
            `Merge ${plan.ordered.length} ${name} sessions into one?\n\n` +
            `They continue one another: ${chain}.\n\n` +
            'Their attempts, per-level results, costs, protections, XP and active time are combined, ' +
            'and the originals are removed. This cannot be undone.';
        if (plan.settingsDiffer) {
            message += `\n\nThey do not share one target and protection setup; the merged session keeps the most recent one's (+${newest.targetLevel}, ${protect}).`;
        }
        message +=
            "\n\nThe merged session's forecast is rebuilt from each run's own prediction, made on the stats you " +
            'had at the time: the predicted success rate at each level is averaged over the runs, weighted by ' +
            'the attempts each made at that level, and the expected attempts, protections and cost are the ' +
            "expected climb from the first run's start level to the target, one step at a time, weighted the " +
            'same way. It is not used for prediction calibration.';
        if (plan.protectionItemsDiffer) {
            message +=
                '\n\nThey used different protection items. The merged session lists the protection used ' +
                'per item. A later auto-resume continues it with a different protection item only while the ' +
                '"different protection item" auto-resume setting is on.';
        }
        if (newest.state === SessionState.TRACKING) {
            message += '\n\nThe most recent one is still in progress and keeps receiving attempts.';
        }
        if (!confirm(message)) return;

        const result = await enhancementTracker.mergeSessionsIntoOne(ids);
        if (!result.ok) {
            alert(result.reason);
            return;
        }
        // Show the merged session itself
        this.mergeMode = false;
        this.mergeSelected = new Set();
        this.styleMergeButton();
        this.switchToSession(result.id);
        this.updateUI();
    }

    /**
     * The pick-list: one checkable row per session.
     * @param {Array<Object>} sessions - All sessions
     * @returns {string} HTML
     */
    generateMergeListHTML(sessions) {
        const gameData = dataManager.getInitClientData();
        const rows = sessions
            .map((session, index) => {
                const itemName = gameData?.itemDetailMap?.[session.itemHrid]?.name || session.itemName || 'Unknown';
                const checked = this.mergeSelected.has(session.id) ? 'checked' : '';
                const done = session.state === SessionState.COMPLETED ? '✅' : '🟢';
                return `
                <label style="display: flex; align-items: center; gap: 8px; padding: 4px 2px; cursor: pointer; font-size: 12px; border-bottom: 1px solid ${STYLE.colors.border};">
                    <input type="checkbox" class="enh-merge-check" data-session-id="${session.id}" ${checked} style="cursor: pointer;" />
                    <span style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                        ${done} <strong>${itemName}</strong> → +${session.targetLevel}
                    </span>
                    <span style="opacity: 0.7;">${session.totalAttempts || 0} att</span>
                    <span style="opacity: 0.5; font-size: 11px;">#${index + 1}</span>
                </label>`;
            })
            .join('');

        return `
            <div style="margin-bottom: 10px;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                    <strong style="font-size: 13px;">Merge sessions</strong>
                    <span style="display: flex; gap: 6px;">
                        <button class="enh-merge-all" style="${mergeChipStyle}">All</button>
                        <button class="enh-merge-none" style="${mergeChipStyle}">None</button>
                    </span>
                </div>
                <div class="enh-merge-list" style="max-height: 160px; overflow-y: auto; border: 1px solid ${STYLE.colors.border}; border-radius: 4px; padding: 2px 6px;">
                    ${rows}
                </div>
                ${
                    this.mergeSelected.size >= 2
                        ? `<button class="enh-merge-commit" style="${mergeChipStyle} margin-top: 6px; width: 100%;" title="Combine the picked sessions into one stored session. The originals are removed.">Merge into one session</button>`
                        : ''
                }
            </div>`;
    }

    /**
     * The combined-summary card for the chosen sessions.
     * @param {Object|null} merged - From {@link mergeSessions}
     * @returns {string} HTML
     */
    generateMergedSummaryHTML(merged) {
        if (!merged || merged.count === 0) {
            return `<div style="text-align: center; padding: 20px; color: ${STYLE.colors.textSecondary}; font-size: 13px;">
                Pick sessions above to combine them.
            </div>`;
        }

        const successRate = merged.totalAttempts > 0 ? formatPercentage(merged.successRate, 1) : '0.0%';
        const durationText = this.formatDuration(merged.durationSeconds);
        const xpPerHour =
            merged.durationSeconds >= 5 && merged.totalXP > 0
                ? Math.floor((merged.totalXP / merged.durationSeconds) * 3600)
                : 0;

        const itemsLabel =
            merged.itemNames.length === 1
                ? merged.itemNames[0]
                : `${merged.itemNames.length} items (${merged.itemNames.slice(0, 3).join(', ')}${
                      merged.itemNames.length > 3 ? '…' : ''
                  })`;

        let html = `
            <div style="border-top: 1px solid ${STYLE.colors.border}; padding-top: 8px;">
                <div style="display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 4px;">
                    <span>Combined:</span>
                    <strong>${merged.count} session${merged.count === 1 ? '' : 's'}${merged.live ? ` <span style="color: ${STYLE.colors.accent};" title="A picked session is in progress; this view updates as attempts land">· live</span>` : ''}</strong>
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 13px;">
                    <span>Items:</span>
                    <strong style="max-width: 60%; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${itemsLabel}</strong>
                </div>
            </div>`;

        // Per-level table and material breakdown reuse the single-session renderers
        html += this.generateLevelTable(merged);

        html += `
            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <div><span>Total Attempts:</span><strong> ${merged.totalAttempts}</strong></div>
                <div><span>Prots Used:</span><strong> ${merged.protectionCount || 0}</strong></div>
            </div>${gapNoteHTML(getGapAttempts(merged))}
            <div style="margin-top: 4px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>Success Rate:</span>
                <strong>${successRate}</strong>
            </div>`;

        // A rough attempt factor if every chosen run carried a prediction
        if (merged.expectedAttempts > 0 && merged.expectedComplete !== false) {
            const factor = merged.totalAttempts / merged.expectedAttempts;
            html += `
            <div style="margin-top: 4px; display: flex; justify-content: space-between; font-size: 12px; color: ${STYLE.colors.textSecondary};">
                <div><span>Expected Attempts:</span><span> ${merged.expectedAttempts}</span></div>
                <div><span>Attempt Factor:</span><strong> ${factor.toFixed(2)}x</strong></div>
            </div>`;
        }

        html += `
            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>Total XP Gained:</span>
                <strong>${this.formatNumber(merged.totalXP)}</strong>
            </div>
            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>Combined Duration:</span>
                <strong>${durationText}</strong>
            </div>
            <div style="margin-top: 8px; display: flex; justify-content: space-between; font-size: 13px;">
                <span>XP/Hour:</span>
                <strong>${xpPerHour > 0 ? this.formatNumber(xpPerHour) : '—'}</strong>
            </div>`;

        html += this.generateMaterialCostsHTML(merged);

        return html;
    }

    /**
     * Attach listeners for the merge checklist. innerHTML drops any prior ones,
     * so this runs after every merge-view render.
     * @param {HTMLElement} content - The panel content element
     * @param {Array<Object>} sessions - All sessions
     */
    wireMergeControls(content, sessions) {
        for (const box of content.querySelectorAll('.enh-merge-check')) {
            box.addEventListener('change', (e) => {
                const id = e.target.getAttribute('data-session-id');
                if (e.target.checked) this.mergeSelected.add(id);
                else this.mergeSelected.delete(id);
                this.updateSessionCounter();
                this.renderMergeView(content, Object.values(enhancementTracker.getAllSessions()));
            });
        }

        const all = content.querySelector('.enh-merge-all');
        if (all) {
            all.addEventListener('click', () => {
                for (const session of sessions) this.mergeSelected.add(session.id);
                this.updateSessionCounter();
                this.renderMergeView(content, Object.values(enhancementTracker.getAllSessions()));
            });
        }
        const commit = content.querySelector('.enh-merge-commit');
        if (commit) {
            commit.addEventListener('click', async () => {
                try {
                    await this.commitMerge();
                } catch (error) {
                    console.error('[EnhancementUI] Merging sessions failed:', error);
                }
            });
        }
        const none = content.querySelector('.enh-merge-none');
        if (none) {
            none.addEventListener('click', () => {
                this.mergeSelected.clear();
                this.updateSessionCounter();
                this.renderMergeView(content, Object.values(enhancementTracker.getAllSessions()));
            });
        }
    }

    /**
     * "Worth it" line: the +N item's after-fee resale value minus the piece the
     * session started from minus what was spent. Shown only once the item has been enhanced;
     * says so plainly when the +N level has no market price to read.
     * @param {Object} session
     * @returns {string} HTML
     */
    generateWorthItHTML(session) {
        // What the piece fetches on the player's own Sell side, as the rest of their profit figures price a sale
        const worth = valueVsCost(session, (itemHrid, level) => {
            const info = getItemPriceInfo(itemHrid, { enhancementLevel: level, context: 'profit', side: 'sell' });
            return info.price === null ? null : { price: info.price, estimated: info.estimated };
        });
        if (!worth) return '';

        if (worth.valueN == null) {
            return `
            <div style="margin-top: 6px; font-size: 12px; opacity: 0.6; color: ${STYLE.colors.textSecondary};">
                💎 No market price to sell +${worth.level} at — worth-it unknown.
            </div>`;
        }

        if (worth.value0 == null) {
            return `
            <div style="margin-top: 6px; font-size: 12px; opacity: 0.6; color: ${STYLE.colors.textSecondary};">
                💎 No market price to sell the starting +${worth.baseLevel} item at — worth-it unknown.
            </div>`;
        }

        const color = worth.net >= 0 ? STYLE.colors.success : STYLE.colors.danger;
        const sign = worth.net >= 0 ? '+' : '−';
        const detailsId = `worth-details-${session.id}`;
        const feePct = (worth.sellTax * 100).toFixed(0);
        // Attempts a reload gap missed were never costed, so the net is at most what it reads
        const gapNote =
            worth.gapAttempts > 0
                ? `${worth.gapAttempts} attempt${worth.gapAttempts === 1 ? '' : 's'} missed during a gap ${
                      worth.gapAttempts === 1 ? 'is' : 'are'
                  } not costed`
                : '';
        const netPrefix = gapNote ? '≤ ' : '';

        // A row of the breakdown: label left, figure right.
        const row = (label, value, valueColor = STYLE.colors.textPrimary) => `
            <div style="display: flex; justify-content: space-between; margin-top: 2px; font-size: 12px;">
                <span style="color: ${STYLE.colors.textSecondary};">${label}</span>
                <span style="color: ${valueColor};">${value}</span>
            </div>`;

        let html = '<div style="margin-top: 6px; font-size: 13px;">';
        html += `
            <div style="display: flex; justify-content: space-between; cursor: pointer; font-weight: bold; padding: 3px 0;"
                 onclick="document.getElementById('${detailsId}').style.display = document.getElementById('${detailsId}').style.display === 'none' ? 'block' : 'none'">
                <span>💎 Worth it (net, click for details)</span>
                <span style="color: ${color};"${gapNote ? ` title="${gapNote}: the real net is lower"` : ''}>${netPrefix}${sign}${this.formatNumber(Math.abs(worth.net))}</span>
            </div>`;
        html += `<div id="${detailsId}" style="display: none; margin-left: 10px; margin-top: 3px;">`;
        html += row(`+${worth.level} sale value`, this.formatNumber(worth.valueN));
        html += row(`After ${feePct}% sell fee`, this.formatNumber(worth.netN));
        html += row(`Starting +${worth.baseLevel} value (after fee)`, `− ${this.formatNumber(worth.net0)}`);
        html += row('Spent enhancing', `− ${this.formatNumber(worth.spent)}`);
        if (gapNote) html += row(gapNote, 'net is at most', STYLE.colors.textSecondary);
        html += row('Net', `${netPrefix}${sign}${this.formatNumber(Math.abs(worth.net))}`, color);
        html += '</div></div>';
        return html;
    }

    /**
     * Generate per-level breakdown table
     */
    generateLevelTable(session) {
        // Get all levels with attempts
        const levelSet = new Set(Object.keys(session.attemptsPerLevel).map(Number));

        // Always include the current level (even if no attempts yet)
        if (session.currentLevel > 0) {
            levelSet.add(session.currentLevel);
        }

        const levels = Array.from(levelSet).sort((a, b) => b - a);

        if (levels.length === 0) {
            return '<div style="text-align: center; padding: 20px; color: ${STYLE.colors.textSecondary};">No attempts recorded yet</div>';
        }

        // Predicted rate per level, so the observed column has something to be read against.
        // successRates[i] is the chance of going from +i to +i+1, which is how the attempt
        // rows are keyed.
        // A session that ran in several predicted legs (merged, or resumed or extended with banked
        // legs, live leg included): the rate per level is each leg's predicted rate, weighted by
        // the attempts that leg made at the level, the same source as the headline figures
        const mergedRates = hasPredictionLegs(session) ? mergedExpectation(session)?.successRates || {} : null;
        const predictedRates = mergedRates || session.predictions?.successRates || null;

        let rows = '';
        for (const level of levels) {
            const levelData = session.attemptsPerLevel[level] || { success: 0, fail: 0, blessed: 0, successRate: 0 };
            const rate = formatPercentage(levelData.successRate, 1);
            const blessedCount = levelData.blessed || 0;
            const blessedSuffix =
                blessedCount > 0 ? ` <span style="color: ${STYLE.colors.accent};">(${blessedCount}✦)</span>` : '';
            const predicted = predictedRates?.[level]?.actualRate;
            const predictedText = typeof predicted === 'number' ? formatPercentage(predicted / 100, 1) : '—';
            const isCurrent = level === session.currentLevel;

            const rowStyle = isCurrent
                ? `
                background: rgba(255, 255, 255, 0.06);
                border-left: 3px solid ${STYLE.colors.accent};
                font-weight: bold;
            `
                : '';

            rows += `
                <tr style="${rowStyle}">
                    <td style="${compactCellStyle} text-align: center;">${level}</td>
                    <td style="${compactCellStyle} text-align: right;">${levelData.success}${blessedSuffix}</td>
                    <td style="${compactCellStyle} text-align: right;">${levelData.fail}</td>
                    <td style="${compactCellStyle} text-align: right;">${rate}</td>
                    <td style="${compactCellStyle} text-align: right; color: ${STYLE.colors.textSecondary};">${predictedText}</td>
                </tr>
            `;
        }

        return `
            <table style="${compactTableStyle}">
                <thead>
                    <tr>
                        <th style="${compactHeaderStyle}">Lvl</th>
                        <th style="${compactHeaderStyle}">Success</th>
                        <th style="${compactHeaderStyle}">Fail</th>
                        <th style="${compactHeaderStyle}">%</th>
                        <th style="${compactHeaderStyle}"${
                            mergedRates
                                ? ` title="Each run's predicted rate at this level, weighted by the attempts that run made at it"`
                                : ''
                        }>Pred %</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows}
                </tbody>
            </table>
        `;
    }

    /**
     * Generate material costs HTML (expandable)
     */
    generateMaterialCostsHTML(session) {
        // Check if there are any costs to display
        const hasMaterials = session.materialCosts && Object.keys(session.materialCosts).length > 0;
        const hasCoins = session.coinCost > 0;
        const protections = getProtectionUsage(session);
        const mirrors = getMirrorUsage(session);
        // A protection spent at no price is still spent: listed, so its zero is seen next to the partial total
        const hasProtection = protections.cost > 0 || protections.count > 0;
        const hasMirror = mirrors.count > 0;

        if (!hasMaterials && !hasCoins && !hasProtection && !hasMirror) {
            return '';
        }

        const gameData = dataManager.getInitClientData();
        const detailsId = `cost-details-${session.id}`;
        const unpriced = hasUnpricedInput(session);

        let html = '<div style="margin-top: 12px; font-size: 13px;">';

        // Collapsible header
        html += `
            <div style="display: flex; justify-content: space-between; cursor: pointer; font-weight: bold; padding: 5px 0;"
                 onclick="document.getElementById('${detailsId}').style.display = document.getElementById('${detailsId}').style.display === 'none' ? 'block' : 'none'">
                <span>💰 Total Cost (click for details)</span>
                <span style="color: ${STYLE.colors.gold};"${unpriced ? ' class="enh-cost-partial" title="An input had no price, so this total leaves it out"' : ''}>${this.formatNumber(session.totalCost)}${unpriced ? '*' : ''}</span>
            </div>
        `;

        // Expandable details section (hidden by default)
        html += `<div id="${detailsId}" style="display: none; margin-left: 10px; margin-top: 5px;">`;

        // Material costs
        if (hasMaterials) {
            html +=
                '<div style="margin-bottom: 8px; padding: 5px; background: rgba(255, 255, 255, 0.04); border-radius: 4px;">';
            html +=
                '<div style="font-weight: bold; margin-bottom: 3px; color: ${STYLE.colors.textSecondary};">Materials:</div>';

            for (const [itemHrid, data] of Object.entries(session.materialCosts)) {
                const itemDetails = gameData?.itemDetailMap?.[itemHrid];
                const itemName = itemDetails?.name || itemHrid;
                const unitCost = Math.floor(data.totalCost / data.count);

                html += `
                    <div style="display: flex; justify-content: space-between; margin-top: 2px; font-size: 12px;">
                        <span>${itemName}</span>
                        <span>${data.count} × ${this.formatNumber(unitCost)} = <span style="color: ${STYLE.colors.gold};">${this.formatNumber(data.totalCost)}</span></span>
                    </div>
                `;
            }
            html += '</div>';
        }

        // Coin costs
        if (hasCoins) {
            html += `
                <div style="display: flex; justify-content: space-between; margin-top: 2px; padding: 5px; background: rgba(255, 255, 255, 0.04); border-radius: 4px;">
                    <span style="font-weight: bold; color: ${STYLE.colors.textSecondary};">Coins (${session.coinCount || 0}×):</span>
                    <span style="color: ${STYLE.colors.gold};">${this.formatNumber(session.coinCost)}</span>
                </div>
            `;
        }

        // Protection costs
        if (hasProtection) {
            // One row per protection item: a merged session can hold runs protected by different ones
            for (const [hrid, entry] of Object.entries(protections.breakdown)) {
                const protectionItemName = hrid ? gameData?.itemDetailMap?.[hrid]?.name || 'Protection' : 'Protection';

                html += `
                <div class="enh-protection-row" style="display: flex; justify-content: space-between; margin-top: 2px; padding: 5px; background: rgba(255, 255, 255, 0.04); border-radius: 4px;">
                    <span style="font-weight: bold; color: ${STYLE.colors.textSecondary};">${protectionItemName} (${entry.count || 0}×):</span>
                    <span style="color: ${STYLE.colors.gold};">${this.formatNumber(entry.totalCost || 0)}</span>
                </div>
            `;
            }
        }

        // Philosopher's Mirrors are consumed, not a protection: a line of their own
        if (hasMirror) {
            const mirrorName = gameData?.itemDetailMap?.[PHILOSOPHERS_MIRROR_HRID]?.name || "Philosopher's Mirror";

            html += `
                <div class="enh-mirror-row" style="display: flex; justify-content: space-between; margin-top: 2px; padding: 5px; background: rgba(255, 255, 255, 0.04); border-radius: 4px;">
                    <span style="font-weight: bold; color: ${STYLE.colors.textSecondary};">${mirrorName} (${mirrors.count}×):</span>
                    <span style="color: ${STYLE.colors.gold};">${this.formatNumber(mirrors.cost)}</span>
                </div>
            `;
        }

        html += '</div>'; // Close details
        html += '</div>'; // Close container

        return html;
    }

    /**
     * Format number with commas
     */
    formatNumber(num) {
        return formatLargeNumber(Math.floor(num));
    }

    /**
     * Format duration (seconds to h:m:s)
     */
    formatDuration(seconds) {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;

        if (h > 0) {
            return `${h}h ${m}m ${s}s`;
        } else if (m > 0) {
            return `${m}m ${s}s`;
        } else {
            return `${s}s`;
        }
    }

    /**
     * Show the UI
     */
    show() {
        if (this.floatingUI) {
            this.floatingUI.style.display = 'flex';
        }
        this.syncScreenToggleButton();
    }

    /**
     * Hide the UI
     */
    hide() {
        if (this.floatingUI) {
            this.floatingUI.style.display = 'none';
        }
        this.syncScreenToggleButton();
    }

    /**
     * Add a show/hide button to the Enhancing screen, mirroring the
     * marketplace's Bulk Sell tab. It rides in the panel's top-right corner and
     * toggles the tracker exactly as the command-palette entry does — a manual
     * hide that the auto-show logic then leaves alone.
     * @param {HTMLElement} panel - The EnhancingPanel element
     */
    injectScreenToggleButton(panel) {
        if (!panel || !config.getSetting('enhancementTracker')) return;
        // One per panel; a fresh panel gets a fresh button.
        if (panel.querySelector('#toolashaEnhTrackerToggle')) {
            this.screenToggleButton = panel.querySelector('#toolashaEnhTrackerToggle');
            this.syncScreenToggleButton();
            return;
        }

        // The button is positioned against the panel, so the panel must be a
        // positioned ancestor.
        if (getComputedStyle(panel).position === 'static') {
            panel.style.position = 'relative';
        }

        const button = document.createElement('button');
        button.id = 'toolashaEnhTrackerToggle';
        button.type = 'button';
        button.textContent = '∑ Tracker';
        button.title = 'Show or hide the Enhancement Tracker';
        Object.assign(button.style, {
            position: 'absolute',
            top: '6px',
            right: '6px',
            zIndex: '5',
            background: GAME_COLORS.background,
            border: `1px solid ${STYLE.colors.primary}`,
            color: STYLE.colors.textPrimary,
            cursor: 'pointer',
            fontSize: '12px',
            lineHeight: '1',
            padding: '4px 10px',
            borderRadius: STYLE.borderRadius.small,
            transition: STYLE.transitions.fast,
        });
        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggle();
        });

        panel.appendChild(button);
        this.screenToggleButton = button;
        this.syncScreenToggleButton();
    }

    /**
     * Paint the Enhancing-screen toggle to match whether the tracker is showing.
     */
    syncScreenToggleButton() {
        const button = this.screenToggleButton;
        if (!button || !document.body.contains(button)) return;
        const visible = !!this.floatingUI && this.floatingUI.style.display !== 'none';
        button.style.opacity = visible ? '1' : '0.6';
        button.style.boxShadow = visible ? `0 0 8px ${BUTTON_LOOK.primary.rest}` : 'none';
    }

    /**
     * Toggle UI visibility. Remembers a manual hide so the auto-show logic does
     * not immediately bring it back (see updateVisibility). Called from the
     * command palette.
     */
    toggle() {
        if (!this.floatingUI) return;
        const isVisible = this.floatingUI.style.display !== 'none';
        this.setClosed(isVisible);
        if (isVisible) {
            this.hide();
        } else {
            this.show();
        }
    }

    /**
     * Note that the player closed the panel or asked for it, and keep that for this character's next load.
     * @param {boolean} closed
     */
    setClosed(closed) {
        // The player's word is newer than what the load is still reading
        this.closedLoad = null;
        this.manualHidden = closed;
        saveOpenState(CLOSED_KEY, closed);
    }

    /**
     * Read whether this character left the panel closed. It stays hidden meanwhile, so a closed one does not flash up.
     */
    async restoreClosed() {
        const load = {};
        this.closedLoad = load;
        const closed = await wasOpen(CLOSED_KEY);
        // Pressed, turned off or switched to another character since
        if (this.closedLoad !== load) return;
        this.closedLoad = null;
        this.manualHidden = closed;
        this.updateVisibility();
    }

    /**
     * Cleanup all UI resources
     */
    cleanup() {
        unregisterCommand('Enhancement Tracker');

        // Clear any pending update debounces
        if (this.updateDebounce) {
            clearTimeout(this.updateDebounce);
            this.updateDebounce = null;
        }

        // Disconnect panel removal observer
        if (this.panelRemovalObserver) {
            this.panelRemovalObserver.disconnect();
            this.panelRemovalObserver = null;
        }

        // Remove the in-panel Enhancing-screen toggle button
        if (this.screenToggleButton) {
            this.screenToggleButton.remove();
            this.screenToggleButton = null;
        }

        // Unregister setting change listeners
        for (const { key, handler } of this.settingChangeHandlers) {
            config.offSettingChange(key, handler);
        }
        this.settingChangeHandlers = [];

        if (this.updateInterval) {
            clearInterval(this.updateInterval);
            this.updateInterval = null;
        }

        // Unregister DOM observer
        if (this.unregisterScreenObserver) {
            this.unregisterScreenObserver();
            this.unregisterScreenObserver = null;
        }

        if (this.dragMoveHandler) {
            document.removeEventListener('pointermove', this.dragMoveHandler);
            this.dragMoveHandler = null;
        }

        if (this.dragUpHandler) {
            document.removeEventListener('pointerup', this.dragUpHandler);
            document.removeEventListener('pointercancel', this.dragUpHandler);
            this.dragUpHandler = null;
        }

        if (this.dragHandle && this.dragMouseDownHandler) {
            this.dragHandle.removeEventListener('pointerdown', this.dragMouseDownHandler);
        }

        this.dragHandle = null;
        this.dragMouseDownHandler = null;

        if (this.detachResize) {
            this.detachResize();
            this.detachResize = null;
        }

        this.timerRegistry.clearAll();

        // Remove floating UI from DOM
        if (this.floatingUI && this.floatingUI.parentNode) {
            unregisterFloatingPanel(this.floatingUI);
            this.floatingUI.parentNode.removeChild(this.floatingUI);
            this.floatingUI = null;
        }

        // Reset state
        this.isOnEnhancingScreen = false;
        this.isCollapsed = false;
        this.closedLoad = null;
        this.manualHidden = false;
        // Back to "the latest": a re-enable (a character switch) must not open on the oldest session
        this.currentViewingIndex = -1;
        this.isDragging = false;
    }
}

const enhancementUI = new EnhancementUI();

export default enhancementUI;
