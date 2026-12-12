/**
 * Labyrinth Best Level Display
 * Injects "Best: N" badges into the Labyrinth Automation tab's skip threshold cells
 */

import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import labyrinthTracker from './labyrinth-tracker.js';
import { getAnnotationContainer, pruneEmptyAnnotationContainers } from './labyrinth-annotations.js';
import { labyrinthCratesInForce } from '../../utils/labyrinth-session.js';

class LabyrinthBestLevel {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.updateHandler = null;
        this.automationClickHandler = null;
        this.automationButton = null;
    }

    /**
     * Initialize the best level display
     */
    initialize() {
        if (!config.getSetting('labyrinthTracker')) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        // Watch for the Labyrinth tab bar to appear, then attach click listener to Automation tab
        const unregister = domObserver.onClass(
            'LabyrinthBestLevel',
            'LabyrinthPanel_tabsComponentContainer',
            (container) => this.attachAutomationClickListener(container)
        );
        this.unregisterHandlers.push(unregister);

        // Watch for skip threshold cells to appear and inject badges
        const unregisterSkip = domObserver.onClass(
            'LabyrinthBestLevel_skipThreshold',
            'LabyrinthPanel_skipThreshold',
            () => this.refreshAll()
        );
        this.unregisterHandlers.push(unregisterSkip);

        // Catch cells that were already in the DOM before observers registered.
        // @run-at document-start: the settle delay starts from the shared observer's
        // actual-ready signal (immediate if it is already attached), not module init,
        // so cells rendered during the readiness gap are not missed.
        this.unregisterHandlers.push(
            domObserver.onReady('LabyrinthBestLevelCatchUp', () => {
                this.catchupTimer = setTimeout(() => this.refreshAll(), 500);
            })
        );

        // Re-inject all badges when tracker records a new best
        this.updateHandler = () => this.refreshAll();
        labyrinthTracker.onUpdate(this.updateHandler);

        // The gap counts the tea crate picked, which the player can change with the rows on screen
        const onSetting = () => this.refreshAll();
        dataManager.on('setting_updated', onSetting);
        this.unregisterHandlers.push(() => dataManager.off('setting_updated', onSetting));
        // ...and an open run keeps the crate it was entered with, so the gap moves when a run starts or ends
        const onLabyrinth = () => this.refreshAll();
        webSocketHook.on('labyrinth_updated', onLabyrinth);
        this.unregisterHandlers.push(() => webSocketHook.off('labyrinth_updated', onLabyrinth));

        // Widen the labyrinth automation section to accommodate badge text.
        // Cells wrap so the shared annotation line renders below the native
        // value/buttons (order applies within the annotation container).
        this.styleEl = document.createElement('style');
        this.styleEl.id = 'mwi-labyrinth-best-style';
        this.styleEl.textContent = `
            [class*="LabyrinthPanel_automationContent"] { max-width: 36rem !important; }
            [class*="LabyrinthPanel_skipThreshold"] { display: flex; align-items: center; flex-wrap: wrap; }
            .mwi-labyrinth-best { order: 99; }
        `;
        document.head.appendChild(this.styleEl);

        this.isInitialized = true;
    }

    /**
     * Disable and clean up
     */
    disable() {
        try {
            if (this.catchupTimer) {
                clearTimeout(this.catchupTimer);
                this.catchupTimer = null;
            }

            if (this.updateHandler) {
                labyrinthTracker.offUpdate(this.updateHandler);
                this.updateHandler = null;
            }

            if (this.automationButton && this.automationClickHandler) {
                this.automationButton.removeEventListener('click', this.automationClickHandler);
                this.automationClickHandler = null;
                this.automationButton = null;
            }

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            document.querySelectorAll('.mwi-labyrinth-best').forEach((el) => el.remove());
            pruneEmptyAnnotationContainers();

            if (this.styleEl) {
                this.styleEl.remove();
                this.styleEl = null;
            }

            this.isInitialized = false;
        } catch (error) {
            console.error('[Labyrinth Best Level] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Find the Automation tab button and attach a click listener to it
     * @param {Element} container - The LabyrinthPanel_tabsComponentContainer element
     */
    attachAutomationClickListener(container) {
        const buttons = Array.from(container.querySelectorAll('button[role="tab"]'));
        const automationBtn = buttons.find((btn) => btn.textContent.trim().startsWith('Automation'));

        if (!automationBtn) {
            return;
        }

        // Remove previous listener if we re-attached (e.g. panel re-mounted)
        if (this.automationButton && this.automationClickHandler) {
            this.automationButton.removeEventListener('click', this.automationClickHandler);
        }

        this.automationButton = automationBtn;
        this.automationClickHandler = () => {
            // Small delay to let React render the tab content
            setTimeout(() => this.refreshAll(), 100);
        };

        automationBtn.addEventListener('click', this.automationClickHandler);

        // If the Automation tab is already active, inject badges immediately
        if (automationBtn.getAttribute('aria-selected') === 'true') {
            setTimeout(() => this.refreshAll(), 100);
        }
    }

    /**
     * Extract room HRID from the row containing this cell by reading the SVG use href.
     * Returns /monsters/<slug> for combat rooms or /skills/<slug> for skilling rooms.
     * @param {Element} cell - Skip threshold cell (div inside a <td>)
     * @returns {string|null} Room HRID or null
     */
    extractRoomHrid(cell) {
        try {
            const row = cell.closest('tr');
            if (!row) {
                return null;
            }

            const useEl = row.querySelector('[class*="LabyrinthPanel_roomLabel"] use');
            if (!useEl) {
                return null;
            }

            const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
            if (!href) {
                return null;
            }

            const slug = href.split('#')[1];
            if (!slug) {
                return null;
            }

            const prefix = href.includes('skills_sprite') ? '/skills/' : '/monsters/';
            return `${prefix}${slug}`;
        } catch (error) {
            console.error('[LabyrinthBestLevel] Error extracting room HRID:', error);
            return null;
        }
    }

    /**
     * Get the character's current level for a skill HRID.
     * @param {string} skillHrid - e.g. "/skills/milking"
     * @returns {number|null}
     */
    _getCharSkillLevel(skillHrid) {
        const skills = dataManager.getSkills();
        if (!skills) return null;
        const skill = skills.find((s) => s.skillHrid === skillHrid);
        return skill?.level ?? null;
    }

    /**
     * The skill levels the tea crate in force adds (5, 10 or 15 by tier): the open run's own crate while a run
     * is open, else the one picked in the Labyrinth settings.
     * @param {string} roomHrid - e.g. "/skills/milking"
     * @returns {{name: string, levels: number}} 0 levels with no crate picked
     */
    _teaCrateBonus(roomHrid) {
        const crateHrid = labyrinthCratesInForce(dataManager.characterData).tea || '';
        const gameData = dataManager.getInitClientData();
        const buffs = gameData?.labyrinthCrateDetailMap?.[crateHrid];
        const typeHrid = `/buff_types/${roomHrid.split('/').pop()}_level`;
        const levels = Array.isArray(buffs) ? (buffs.find((buff) => buff.typeHrid === typeHrid)?.flatBoost ?? 0) : 0;
        return {
            name: gameData?.itemDetailMap?.[crateHrid]?.name || (crateHrid ? 'Tea crate' : 'No tea crate'),
            levels,
        };
    }

    /**
     * Inject a "Best: N" badge into the skip threshold cell.
     * For skilling rows, also shows "(+offset)": how far the best level is above the character's own
     * level plus the skill levels the tea crate picked for the run adds.
     * @param {Element} cell - The LabyrinthPanel_skipThreshold div
     * @param {number} bestLevel - Best level to display
     * @param {string|null} roomHrid - Room HRID (e.g. "/skills/milking" or "/monsters/...")
     */
    injectBadge(cell, bestLevel, roomHrid) {
        let text = `Best: ${bestLevel}`;
        let tooltip = null;

        if (roomHrid && roomHrid.startsWith('/skills/')) {
            const charLevel = this._getCharSkillLevel(roomHrid);
            if (charLevel !== null) {
                const crate = this._teaCrateBonus(roomHrid);
                const effectiveLevel = charLevel + crate.levels;
                const offset = bestLevel - effectiveLevel;
                if (offset > 0) {
                    text += ` (+${offset})`;
                    tooltip =
                        `Your level: ${charLevel}\n` +
                        `${crate.name}: +${crate.levels}\n` +
                        `Effective: ${effectiveLevel}\n` +
                        `\n` +
                        `Best: ${bestLevel}\n` +
                        `Gap: +${offset}`;
                }
            }
        }

        const existing = cell.querySelector('.mwi-labyrinth-best');
        if (existing) {
            existing.textContent = text;
            if (tooltip) {
                existing.title = tooltip;
                existing.style.cursor = 'help';
            } else {
                existing.removeAttribute('title');
                existing.style.cursor = '';
            }
            return;
        }

        const badge = document.createElement('span');
        badge.className = 'mwi-labyrinth-best';
        badge.textContent = text;
        badge.style.cssText = 'font-size:0.75rem;opacity:0.75;white-space:nowrap;';
        if (tooltip) {
            badge.title = tooltip;
            badge.style.cursor = 'help';
        }

        getAnnotationContainer(cell).appendChild(badge);
    }

    /**
     * Process all visible skipThreshold cells and inject badges where data exists
     */
    refreshAll() {
        document.querySelectorAll('[class*="LabyrinthPanel_skipThreshold"]').forEach((cell) => {
            const monsterHrid = this.extractRoomHrid(cell);
            if (!monsterHrid) {
                return;
            }

            const bestLevel = labyrinthTracker.getBestLevel(monsterHrid);
            if (bestLevel !== null) {
                this.injectBadge(cell, bestLevel, monsterHrid);
            }
        });
    }
}

const labyrinthBestLevel = new LabyrinthBestLevel();
export default labyrinthBestLevel;
