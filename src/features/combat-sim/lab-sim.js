/**
 * Lab Sim Feature Module
 * Integrates the labyrinth simulator into the game's Labyrinth page.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import labSimUI from './lab-sim-ui.js';
import { cancelSimulation } from './combat-sim-runner.js';
import { isMobileMode } from '../../utils/mobile.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { createSimTabButton, removeSimTabStyleIfUnused } from './sim-tab-button.js';

const BUTTON_CLASS = 'toolasha-lab-sim-btn';

class LabSim {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('labSim')) return;

        this.isInitialized = true;

        // The panel is large and most sessions never open it: it is built the first time it is asked for.
        // Two things ask without a press on the Lab Sim button: a labyrinth tile, and a panel left open
        this._openRequestHandler = (event) => {
            // Once built, the panel listens for itself
            if (labSimUI.panel) return;
            labSimUI.buildPanel();
            labSimUI.openPreconfigured(event.detail || {});
        };
        document.addEventListener('mwi-labsim-open', this._openRequestHandler);
        labSimUI.reopenWhenReady(() => this.isInitialized);

        registerCommand({
            name: 'Lab Simulator',
            hint: 'Simulate a labyrinth run',
            run: () => this._toggle(),
        });
        registerCommand({
            name: 'Labyrinth Run Forecast',
            hint: 'Forecast a whole labyrinth run on your setup (Lab Sim, Run tab)',
            run: () => this._openForecast(),
        });

        const unregister = domObserver.onClass('LabSimButton', 'LabyrinthPanel_tabsComponentContainer', (node) => {
            this._injectButton(node);
        });
        this.unregisterHandlers.push(unregister);

        // @run-at document-start: a labyrinth panel rendered before the shared observer attaches
        // to document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('LabSimButtonCatchUp', () => {
                const existingPanel = document.querySelector('[class*="LabyrinthPanel_tabsComponentContainer"]');
                if (existingPanel) {
                    this._injectButton(existingPanel);
                }
            })
        );
    }

    /**
     * @param {HTMLElement} tabsContainer - The LabyrinthPanel_tabsComponentContainer element
     */
    _injectButton(tabsContainer) {
        if (!tabsContainer || tabsContainer.querySelector(`.${BUTTON_CLASS}`)) return;

        const innerContainer = tabsContainer.querySelector('[class*="TabsComponent_tabsContainer"] > div > div > div');
        if (!innerContainer) return;

        const button = createSimTabButton('Lab Sim', BUTTON_CLASS, () => {
            this._toggle();
        });

        innerContainer.appendChild(button);

        // On a phone the labyrinth tab bar overflows and the game's MUI scroller
        // clips it with the scroll arrows hidden, so the tabs past the right edge
        // — Lab Sim, appended last, among them — cannot be reached. Let the bar
        // scroll natively on mobile so a swipe brings them into view. Applied to
        // whichever scroll container the build has, once, and only on mobile.
        if (isMobileMode()) {
            for (const selector of ['[class*="MuiTabs-scroller"]', '[class*="TabsComponent_tabsContainer"]']) {
                const scroller = tabsContainer.querySelector(selector);
                if (scroller && scroller.dataset.mwiScrollable !== '1') {
                    scroller.style.overflowX = 'auto';
                    scroller.style.webkitOverflowScrolling = 'touch';
                    scroller.dataset.mwiScrollable = '1';
                }
            }
        }
    }

    /** Open the panel on its Run tab */
    _openForecast() {
        labSimUI.buildPanel();
        labSimUI.showForecast();
    }

    /** Show or hide the panel, building it on first use. */
    _toggle() {
        labSimUI.buildPanel();
        labSimUI.toggle();
    }

    /**
     * Whether a Lab Sim run, upgrade analysis or verification is in progress.
     * @returns {boolean} True while one is going
     */
    isBusy() {
        return Boolean(labSimUI._isLabBusy?.());
    }

    disable() {
        try {
            unregisterCommand('Lab Simulator');
            unregisterCommand('Labyrinth Run Forecast');
            for (const unregister of this.unregisterHandlers) {
                unregister();
            }
            this.unregisterHandlers = [];
            document.removeEventListener('mwi-labsim-open', this._openRequestHandler);

            cancelSimulation();
            labSimUI.destroy();

            document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((btn) => btn.remove());
            removeSimTabStyleIfUnused();

            this.isInitialized = false;
        } catch (error) {
            console.error('[Lab Simulator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const labSim = new LabSim();
export default labSim;
