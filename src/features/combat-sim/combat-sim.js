/**
 * Combat Simulator Feature Module
 * Integrates the combat simulator engine into the Toolasha UI
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import combatSimUI from './combat-sim-ui.js';
import { cancelSimulation } from './combat-sim-runner.js';
import { cancelAllZonesSimulation } from './all-zones-runner.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { watchLoadoutModals } from './loadout-sim-button.js';
import { createSimTabButton, removeSimTabStyleIfUnused } from './sim-tab-button.js';
import { injectBestZoneButton, BEST_ZONE_BUTTON_CLASS, BEST_ZONE_SETTING } from './best-zone-box.js';

const BUTTON_CLASS = 'toolasha-combat-sim-btn';

class CombatSim {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
    }

    /**
     * Initialize the combat simulator feature
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('combatSim')) {
            return;
        }

        this.isInitialized = true;

        // The panel is large and most sessions never open it: it is built the first time it is asked for
        combatSimUI.buildOnDemand = true;
        // A panel left open comes back without a press
        combatSimUI.reopenWhenReady(() => this.isInitialized);

        registerCommand({
            name: 'Combat Simulator',
            hint: 'Simulate a fight',
            run: () => this._toggle(),
        });

        // Watch for the combat panel appearing and inject the button
        const unregister = domObserver.onClass('CombatSimButton', 'CombatPanel_combatPanel', (node) => {
            this._injectButton(node);
        });
        this.unregisterHandlers.push(unregister);

        // "Best zone" in the item menu, for items that drop in combat
        this.unregisterHandlers.push(
            domObserver.onClass('CombatSimBestZone', 'Item_actionMenu', (menu) => {
                injectBestZoneButton(menu, combatSimUI);
            })
        );
        const offBestZone = (enabled) => {
            if (enabled) return;
            combatSimUI.closeBestZone();
            document.querySelectorAll(`.${BEST_ZONE_BUTTON_CLASS}`).forEach((btn) => btn.remove());
        };
        config.onSettingChange(BEST_ZONE_SETTING, offBestZone);
        this.unregisterHandlers.push(() => config.offSettingChange?.(BEST_ZONE_SETTING, offBestZone));

        // "Open in sim" on the game's View Loadout modal; inert on a build without View Loadout
        this.unregisterHandlers.push(watchLoadoutModals());

        // @run-at document-start: a combat panel rendered before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('CombatSimButtonCatchUp', () => {
                const existingPanel = document.querySelector('[class*="CombatPanel_combatPanel"]');
                if (existingPanel) {
                    this._injectButton(existingPanel);
                }
            })
        );
    }

    /** Show or hide the panel, building it on first use. */
    _toggle() {
        combatSimUI.buildPanel();
        combatSimUI.toggle();
    }

    /**
     * Inject the Combat Sim toggle button into a combat panel
     * @param {HTMLElement} combatPanel - The combat panel element
     */
    _injectButton(combatPanel) {
        if (!combatPanel || combatPanel.querySelector(`.${BUTTON_CLASS}`)) {
            return;
        }

        // Find the tabs container within the combat panel
        const tabsContainer = combatPanel.querySelector('[class*="TabsComponent_tabsContainer"] > div > div > div');

        if (!tabsContainer) {
            return;
        }

        const button = createSimTabButton('Combat Sim', BUTTON_CLASS, () => {
            this._toggle();
        });

        tabsContainer.appendChild(button);
    }

    /**
     * Disable the combat simulator feature and clean up
     */
    disable() {
        try {
            unregisterCommand('Combat Simulator');
            for (const unregister of this.unregisterHandlers) {
                unregister();
            }
            this.unregisterHandlers = [];

            cancelSimulation();
            cancelAllZonesSimulation();
            combatSimUI.buildOnDemand = false;
            combatSimUI.destroy();

            // Remove all injected buttons
            document.querySelectorAll(`.${BEST_ZONE_BUTTON_CLASS}`).forEach((btn) => btn.remove());
            document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((btn) => btn.remove());
            removeSimTabStyleIfUnused();

            this.isInitialized = false;
        } catch (error) {
            console.error('[Combat Simulator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const combatSim = new CombatSim();
export default combatSim;
