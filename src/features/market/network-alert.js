/**
 * Network Alert Display
 * Shows a warning message when market data cannot be fetched
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';

class NetworkAlert {
    constructor() {
        this.container = null;
        this.unregisterHandlers = [];
        this.isVisible = false;
        /** What is wrong right now, or null once a fetch has succeeded; outlives the header element */
        this.message = null;
    }

    /**
     * Initialize network alert display
     */
    initialize() {
        // Called once per page, before settings load, so the setting is judged at every draw instead of here
        this.unregisterHandlers.push(
            config.onSettingChange('networkAlert', (enabled) => {
                if (!enabled) this._conceal();
                else if (this.message) this.show(this.message);
            })
        );

        // 1. Watch for header to appear (handles SPA navigation)
        const unregister = domObserver.onClass('NetworkAlert', 'Header_totalLevel', (elem) => {
            this.prepareContainer(elem);
        });
        this.unregisterHandlers.push(unregister);

        // 2. Cover a header that exists already. @run-at document-start: a header rendered
        // before the shared observer attaches to document.body is invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        this.unregisterHandlers.push(
            domObserver.onReady('NetworkAlertCatchUp', () => {
                const existingElem = document.querySelector('[class*="Header_totalLevel"]');
                if (existingElem) {
                    this.prepareContainer(existingElem);
                }
            })
        );
    }

    /**
     * Prepare container but don't show yet
     * @param {Element} totalLevelElem - Total level element
     */
    prepareContainer(totalLevelElem) {
        // Check if already prepared
        if (this.container && document.body.contains(this.container)) {
            return;
        }

        // Remove any existing container
        if (this.container) {
            this.container.remove();
        }

        // Create container (hidden by default)
        this.container = document.createElement('div');
        this.container.className = 'mwi-network-alert';
        this.container.style.cssText = `
            display: none;
            font-size: 0.875rem;
            font-weight: 500;
            color: #ff4444;
            text-wrap: nowrap;
            margin-left: 16px;
        `;

        // Insert after total level (or after networth if it exists)
        const networthElem = totalLevelElem.parentElement.querySelector('.mwi-networth-header');
        if (networthElem) {
            networthElem.insertAdjacentElement('afterend', this.container);
        } else {
            totalLevelElem.insertAdjacentElement('afterend', this.container);
        }

        // The game redrew its header (or drew it after the fetch failed): the trouble is not over
        if (this.message && config.getSetting('networkAlert')) this._reveal();
    }

    /**
     * Show the network alert
     * @param {string} message - Alert message to display
     */
    show(message = '⚠️ Market data unavailable') {
        this.message = message;
        if (!config.getSetting('networkAlert')) {
            return;
        }

        if (!this.container || !document.body.contains(this.container)) {
            // Try to prepare container if not ready
            const totalLevelElem = document.querySelector('[class*="Header_totalLevel"]');
            if (totalLevelElem) {
                this.prepareContainer(totalLevelElem);
            } else {
                // Header not found, fallback to console
                console.warn('[Network Alert]', message);
                return;
            }
        }

        this._reveal();
    }

    /** Put the current message on screen, if there is somewhere to put it */
    _reveal() {
        if (!this.container) return;
        this.container.textContent = this.message;
        this.container.style.display = 'block';
        this.isVisible = true;
    }

    /**
     * Hide the network alert: market data loaded
     */
    hide() {
        this.message = null;
        this._conceal();
    }

    /** Take the message off screen without forgetting it */
    _conceal() {
        if (this.container && document.body.contains(this.container)) {
            this.container.style.display = 'none';
            this.isVisible = false;
        }
    }

    /**
     * Cleanup
     */
    disable() {
        this.hide();

        if (this.container) {
            this.container.remove();
            this.container = null;
        }

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
    }
}

const networkAlert = new NetworkAlert();

export default networkAlert;
