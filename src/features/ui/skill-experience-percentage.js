/**
 * Skill Experience Percentage Display
 * Shows XP progress percentage in the left sidebar skill list
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { formatPercentage } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { getSkillHridFromIconHref, getIconHref } from '../../utils/game-lookups.js';
import { levelProgressPercent } from '../../utils/skill-progress.js';

class SkillExperiencePercentage {
    constructor() {
        this.isActive = false;
        this.unregisterHandlers = [];
        this.processedBars = new Set();
        this.isInitialized = false;
        this.updateInterval = null;
        this.timerRegistry = createTimerRegistry();
        this.progressBarObservers = new Map(); // Track MutationObservers for each progress bar
    }

    /**
     * Setup setting change listener (always active, even when feature is disabled)
     */
    setupSettingListener() {
        // Listen for main toggle changes (schema key for this feature is 'expPercentage')
        config.onSettingChange('expPercentage', (enabled) => {
            if (enabled) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });
    }

    /**
     * Initialize the display system
     */
    initialize() {
        if (!config.isFeatureEnabled('skillExperiencePercentage')) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        this.isActive = true;
        this.registerObservers();

        // Setup observers for any existing progress bars. @run-at document-start: bars rendered
        // before the shared observer attaches to document.body are invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        this.unregisterHandlers.push(
            domObserver.onReady('SkillExpPercentageCatchUp', () => {
                const existingProgressBars = document.querySelectorAll('[class*="NavigationBar_currentExperience"]');
                existingProgressBars.forEach((progressBar) => {
                    this.setupProgressBarObserver(progressBar);
                });
            })
        );

        this.isInitialized = true;
    }

    /**
     * Register DOM observers
     */
    registerObservers() {
        // Watch for progress bars appearing
        const unregister = domObserver.onClass(
            'SkillExpPercentage',
            'NavigationBar_currentExperience',
            (progressBar) => {
                this.setupProgressBarObserver(progressBar);
            }
        );
        this.unregisterHandlers.push(unregister);
    }

    /**
     * Setup MutationObserver for a progress bar to watch for style changes
     * @param {HTMLElement} progressBar - The progress bar element
     */
    setupProgressBarObserver(progressBar) {
        // Skip if we're already observing this progress bar
        if (this.progressBarObservers.has(progressBar)) {
            return;
        }

        // Initial update
        this.updateSkillPercentage(progressBar);

        // Watch for style attribute changes (width percentage updates)
        const unwatch = createMutationWatcher(
            progressBar,
            () => {
                this.updateSkillPercentage(progressBar);
            },
            {
                attributes: true,
                attributeFilter: ['style'],
            }
        );

        // Store the observer so we can clean it up later
        this.progressBarObservers.set(progressBar, unwatch);
    }

    /**
     * How far through its level a bar's skill is. From the skill's actual experience, so a stuck or
     * lagging bar cannot put a wrong figure here; the bar's width only answers when the experience
     * cannot (not loaded yet, a skill at the cap, a row that cannot be named).
     * @param {Element} progressBar - The progress bar element
     * @returns {number|null} 0 to 100, or null when neither source has a figure
     */
    percentageFor(progressBar) {
        const navEntry = progressBar.closest('[class*="NavigationBar_nav"]');
        const label = navEntry?.querySelector('[class*="NavigationBar_label"]')?.textContent.trim();
        const skillHrid =
            (navEntry && getSkillHridFromIconHref(getIconHref(navEntry, 'skills_sprite'))) ||
            (label ? `/skills/${label.toLowerCase()}` : null);
        const skill = skillHrid && dataManager.characterData?.characterSkills?.find((s) => s.skillHrid === skillHrid);
        const fromExperience = skill
            ? levelProgressPercent(skill.experience, skill.level, dataManager.getInitClientData()?.levelExperienceTable)
            : null;
        if (fromExperience !== null) return fromExperience;

        const fromBar = parseFloat(progressBar.style.width);
        return Number.isNaN(fromBar) ? null : fromBar;
    }

    /**
     * Update a single skill's percentage display
     * @param {Element} progressBar - The progress bar element
     */
    updateSkillPercentage(progressBar) {
        // Get the skill container (contentContainer)
        const skillContainer = progressBar.parentNode?.parentNode;
        if (!skillContainer) return;

        // Constrain contentContainer width so the SVG icon keeps its space
        // The nav is block layout; without this, our injected span makes
        // contentContainer wider, squeezing the icon (e.g. Cheesesmithing)
        if (!skillContainer.style.maxWidth) {
            // Marked so disable() can take off what it put on the game's node, and only that
            skillContainer.dataset.mwiExpPctMaxWidth = '1';
            skillContainer.style.maxWidth = 'calc(100% - 30px)';
        }

        // Get the level display container (first child of skill container)
        const levelContainer = skillContainer.children[0];
        if (!levelContainer) return;

        // Find the NavigationBar_level span to set its width
        const levelSpan = skillContainer.querySelector('[class*="NavigationBar_level"]');
        if (levelSpan) {
            if (levelSpan.dataset.mwiExpPctWidth === undefined)
                levelSpan.dataset.mwiExpPctWidth = levelSpan.style.width;
            levelSpan.style.width = 'auto';
        }

        const percentage = this.percentageFor(progressBar);
        if (percentage === null) return;

        // Format with 1 decimal place (convert from percentage to decimal first). Rounded down, so a skill a few
        // experience short of its level does not read 100.0%; the epsilon keeps float noise from costing a step
        const shown = Math.floor(percentage * 10 + 1e-7) / 10;
        const formattedPercentage = formatPercentage(shown / 100, 1);

        // Check if we already have a percentage span
        let percentageSpan = levelContainer.querySelector('.mwi-exp-percentage');

        if (percentageSpan) {
            // Update existing span
            if (percentageSpan.textContent !== formattedPercentage) {
                percentageSpan.textContent = formattedPercentage;
            }
        } else {
            // Create new span
            percentageSpan = document.createElement('span');
            percentageSpan.className = 'mwi-exp-percentage';
            percentageSpan.textContent = formattedPercentage;
            percentageSpan.style.fontSize = '0.875rem';
            percentageSpan.style.color = config.SCRIPT_COLOR_MAIN;

            // Insert percentage before children[1] (same as original)
            levelContainer.insertBefore(percentageSpan, levelContainer.children[1]);
        }
    }

    /**
     * Refresh colors (called when settings change)
     */
    refresh() {
        // Update all existing percentage spans with new color
        const percentageSpans = document.querySelectorAll('.mwi-exp-percentage');
        percentageSpans.forEach((span) => {
            span.style.color = config.COLOR_ACCENT;
        });
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            this.timerRegistry.clearAll();
            this.updateInterval = null;

            // Disconnect all progress bar observers
            this.progressBarObservers.forEach((unwatch) => {
                unwatch();
            });
            this.progressBarObservers.clear();

            // Remove all percentage spans
            document.querySelectorAll('.mwi-exp-percentage').forEach((span) => span.remove());

            // And the sizing they needed on the game's own nodes: the width cap squeezed the row, and the level
            // span's width was the game's
            document.querySelectorAll('[data-mwi-exp-pct-max-width]').forEach((el) => {
                el.style.maxWidth = '';
                delete el.dataset.mwiExpPctMaxWidth;
            });
            document.querySelectorAll('[data-mwi-exp-pct-width]').forEach((el) => {
                el.style.width = el.dataset.mwiExpPctWidth;
                delete el.dataset.mwiExpPctWidth;
            });

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            this.processedBars.clear();
            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Skill Experience Percentage] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const skillExperiencePercentage = new SkillExperiencePercentage();

skillExperiencePercentage.setupSettingListener();

export default skillExperiencePercentage;
