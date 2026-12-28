/**
 * Remaining XP Display
 * Shows remaining XP to next level on skill bars in the left navigation panel
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { getSkillHridFromIconHref, getIconHref } from '../../utils/game-lookups.js';
import { experienceToNextLevel } from '../../utils/skill-progress.js';

/**
 * Take Remaining XP's own label off a span. The XP tracker puts its rate span inside the same element, so a span
 * holding a rate stays (marked as the tracker's) with only the label text removed.
 * @param {HTMLElement} el - A `.mwi-remaining-xp` span
 */
function removeOwnDisplay(el) {
    if (!el.querySelector('.mwi-xp-rate')) {
        el.remove();
        return;
    }
    for (const node of [...el.childNodes]) {
        if (node.nodeType === 3) node.remove();
    }
    el.dataset.xpTrackerOwned = '1';
}

class RemainingXP {
    constructor() {
        this.initialized = false;
        this.updateInterval = null;
        this.unregisterObservers = [];
        this.timerRegistry = createTimerRegistry();
        this.progressBarObservers = new Map(); // Track MutationObservers for each progress bar
    }

    /**
     * Initialize the remaining XP display
     */
    initialize() {
        if (this.initialized) return;

        // Watch for skill buttons appearing
        this.watchSkillButtons();

        // Setup observers for any existing progress bars
        const existingProgressBars = document.querySelectorAll('[class*="currentExperience"]');
        existingProgressBars.forEach((progressBar) => {
            this.setupProgressBarObserver(progressBar);
        });

        this.initialized = true;
    }

    /**
     * Watch for skill buttons in the navigation panel and other skill displays
     */
    watchSkillButtons() {
        // Watch for left navigation bar skills (non-combat skills)
        const unregisterNav = domObserver.onClass(
            'RemainingXP-NavSkillBar',
            'NavigationBar_currentExperience',
            (progressBar) => {
                this.setupProgressBarObserver(progressBar);
            }
        );
        this.unregisterObservers.push(unregisterNav);

        // Wait for character data to be loaded before setting up observers
        const initHandler = () => {
            // Setup observers for all progress bars once character data is ready
            // No delay needed - character data is available, update immediately
            const progressBars = document.querySelectorAll('[class*="currentExperience"]');
            progressBars.forEach((progressBar) => {
                this.setupProgressBarObserver(progressBar);
                // Force immediate update since bars are already rendered
                this.updateSingleSkillBar(progressBar);
            });
        };

        dataManager.on('character_initialized', initHandler);

        // Check if character data already loaded (in case we missed the event)
        if (dataManager.characterData) {
            initHandler();
        }

        this.unregisterObservers.push(() => {
            dataManager.off('character_initialized', initHandler);
        });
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
        this.addRemainingXP(progressBar);

        // Watch for style attribute changes (width percentage updates)
        const unwatch = createMutationWatcher(
            progressBar,
            () => {
                this.updateSingleSkillBar(progressBar);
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
     * Update a single skill bar with remaining XP
     * @param {HTMLElement} progressBar - The progress bar element
     */
    updateSingleSkillBar(progressBar) {
        // Remove existing XP display for this progress bar
        const progressContainer = progressBar.parentNode;
        if (progressContainer) {
            const existingDisplay = progressContainer.querySelector('.mwi-remaining-xp');
            if (existingDisplay) {
                removeOwnDisplay(existingDisplay);
            }
        }

        // Add updated XP display
        this.addRemainingXP(progressBar);
    }

    /**
     * The nav entry a progress bar belongs to and the skill it names
     * @param {HTMLElement} progressBar - The progress bar element
     * @returns {string|null} Skill HRID or English name
     */
    skillOfBar(progressBar) {
        // Combat sub-skills have their own entry; a regular skill uses the standard navigation link
        const navEntry = progressBar.closest('[class*="NavigationBar_subSkills"]')
            ? progressBar.closest('[class*="NavigationBar_nav"]')
            : progressBar.closest('[class*="NavigationBar_navigationLink"]');
        if (!navEntry) return null;

        // The icon sprite names the skill whatever the game language; the label text is the fallback
        const skillHrid = getSkillHridFromIconHref(getIconHref(navEntry, 'skills_sprite'));
        const labelText = navEntry.querySelector('[class*="NavigationBar_label"]')?.textContent.trim();
        return skillHrid || labelText || null;
    }

    /**
     * Whether any skill bar on screen has a figure to show. None at the level cap, where the health
     * check must not read the missing text as a failure.
     * @returns {boolean}
     */
    expectsDisplay() {
        return [...document.querySelectorAll('[class*="NavigationBar_currentExperience"]')].some((bar) => {
            const skill = this.skillOfBar(bar);
            return Boolean(skill) && this.calculateRemainingXP(skill) !== null;
        });
    }

    /**
     * Add remaining XP display to a skill bar
     * @param {HTMLElement} progressBar - The progress bar element
     */
    addRemainingXP(progressBar) {
        try {
            const skill = this.skillOfBar(progressBar);
            if (!skill) return;

            const remainingXP = this.calculateRemainingXP(skill);
            if (remainingXP === null) return;

            // Find the progress bar container (parent of the progress bar)
            const progressContainer = progressBar.parentNode;
            if (!progressContainer) return;

            // Check if we already added XP display here (prevent duplicates)
            const existing = progressContainer.querySelector('.mwi-remaining-xp');
            if (existing && !existing.dataset.xpTrackerOwned) return;

            // Build style with optional text shadow
            const useBlackBorder = config.getSetting('skillRemainingXP_blackBorder', true);
            const textShadow = useBlackBorder
                ? 'text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 0 3px #000;'
                : '';

            if (existing) {
                // The XP tracker made this span to hold its rate: take it over instead of adding a second one
                existing.insertBefore(
                    document.createTextNode(`${formatLargeNumber(remainingXP)} XP left`),
                    existing.firstChild
                );
                existing.style.color = config.COLOR_REMAINING_XP;
                existing.style.fontWeight = '600';
                if (useBlackBorder) existing.style.textShadow = textShadow.replace(/^text-shadow:\s*|;$/g, '');
                delete existing.dataset.xpTrackerOwned;
                return;
            }

            // Create the remaining XP display
            const xpDisplay = document.createElement('span');
            xpDisplay.className = 'mwi-remaining-xp';
            xpDisplay.textContent = `${formatLargeNumber(remainingXP)} XP left`;

            xpDisplay.style.cssText = `
                font-size: 11px;
                color: ${config.COLOR_REMAINING_XP};
                display: block;
                margin-top: -8px;
                text-align: center;
                width: 100%;
                font-weight: 600;
                pointer-events: none;
                ${textShadow}
            `;

            // Insert after the progress bar
            progressContainer.insertBefore(xpDisplay, progressBar.nextSibling);
        } catch {
            // Silent fail - don't spam console with errors
        }
    }

    /**
     * XP left in the level, from the skill's actual experience. Not from the bar: its width is only
     * what the page currently shows, and a stuck or lagging bar must not become a wrong number here.
     * @param {string} skillRef - The skill's HRID ("/skills/milking"), or its English name ("Milking")
     * @returns {number|null} Remaining XP, or null at the cap or when the figures are not loaded
     */
    calculateRemainingXP(skillRef) {
        const skillHrid = skillRef.startsWith('/skills/') ? skillRef : `/skills/${skillRef.toLowerCase()}`;

        const skill = dataManager.characterData?.characterSkills?.find((s) => s.skillHrid === skillHrid);
        if (!skill) return null;

        const remaining = experienceToNextLevel(
            skill.experience,
            skill.level,
            dataManager.getInitClientData()?.levelExperienceTable
        );
        return remaining === null ? null : Math.ceil(remaining);
    }

    /**
     * Disable the remaining XP display
     */
    disable() {
        try {
            if (this.updateInterval) {
                clearInterval(this.updateInterval);
                this.updateInterval = null;
            }

            this.timerRegistry.clearAll();

            // Disconnect all progress bar observers
            this.progressBarObservers.forEach((unwatch) => {
                unwatch();
            });
            this.progressBarObservers.clear();

            // Unregister observers
            this.unregisterObservers.forEach((unregister) => unregister());
            this.unregisterObservers = [];

            // Remove all XP displays
            document.querySelectorAll('.mwi-remaining-xp').forEach(removeOwnDisplay);

            this.initialized = false;
        } catch (error) {
            console.error('[Remaining XP] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const remainingXP = new RemainingXP();

export default remainingXP;
