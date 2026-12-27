/**
 * Task Claim Collector
 * Adds a "Claim Reward" proxy button to the task panel header next to the
 * "Highlight Task Items" button. One user click triggers one real click on the
 * first available Claim Reward button in the task list. React manages the original
 * buttons normally; this feature only reads and forwards clicks.
 */

import { GAME } from '../../utils/selectors.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import { claimButtonsIn } from './task-claim-buttons.js';

const PROXY_BTN_ID = 'mwi-claim-proxy-btn';

class TaskClaimCollector {
    constructor() {
        this.initialized = false;
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.mutationObserver = null;
        this.proxyButton = null;
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting('taskClaimCollector')) return;

        this.unregisterObserver = domObserver.onClass(
            'TaskClaimCollector',
            'TasksPanel_taskSlotCount',
            (headerElement) => this._onTaskPanelAppeared(headerElement)
        );

        // The observer only reports elements that appear. Switching the setting on (or a re-initialize)
        // with the Tasks panel already open would draw no button until the panel was closed and reopened,
        // so the panel that is already there is picked up once the shared observer is attached.
        this.unregisterReady = domObserver.onReady('TaskClaimCollectorCatchUp', () => {
            const header = document.querySelector(GAME.TASK_PANEL);
            if (header) this._onTaskPanelAppeared(header);
        });

        this.initialized = true;
    }

    _onTaskPanelAppeared(headerElement) {
        const taskList = document.querySelector(GAME.TASK_LIST);
        if (!taskList) return;

        this._ensureProxyButton(headerElement);
        this._updateProxyButton(taskList);

        if (this.mutationObserver) {
            this.mutationObserver.disconnect();
        }

        this.mutationObserver = new MutationObserver(() => {
            const list = document.querySelector(GAME.TASK_LIST);
            if (list) this._updateProxyButton(list);
        });

        this.mutationObserver.observe(taskList, { childList: true, subtree: true });
    }

    /**
     * Create the proxy button in the task panel header after "Highlight Task Items".
     */
    _ensureProxyButton(headerElement) {
        if (document.getElementById(PROXY_BTN_ID)) return;

        this.proxyButton = document.createElement('button');
        this.proxyButton.id = PROXY_BTN_ID;
        this.proxyButton.className = 'Button_button__1Fe9z Button_small__3fqC7';
        this.proxyButton.style.cssText = 'margin-left: 8px; min-width: 130px;';
        blockHeldKey(this.proxyButton);
        this.proxyButton.addEventListener('click', () => this._claimNext());

        const highlightBtn = headerElement.querySelector('[data-mwi-task-highlight]');
        if (highlightBtn) {
            highlightBtn.after(this.proxyButton);
        } else {
            headerElement.appendChild(this.proxyButton);
        }
    }

    /**
     * Update the proxy button label and visibility based on how many claims are available.
     */
    _updateProxyButton(taskList) {
        if (!this.proxyButton) return;

        const count = this._getClaimableButtons(taskList).length;
        if (count > 0) {
            this.proxyButton.textContent = count > 1 ? `Claim Reward (${count})` : 'Claim Reward';
            this.proxyButton.style.display = '';
        } else {
            this.proxyButton.style.display = 'none';
        }
    }

    /**
     * Return all enabled Claim Reward buttons in the task list, found by the game's claim-button class rather
     * than by the English label so a translated client still gets its proxy.
     */
    _getClaimableButtons(taskList) {
        return claimButtonsIn(taskList);
    }

    /**
     * Press the first available claim button in the task list: one user press,
     * one claim, made through the game's React handler (the game ignores some
     * untrusted `.click()`s on its claim button) with a plain click as the
     * fallback `clickThroughReact` already provides.
     */
    _claimNext() {
        const taskList = document.querySelector(GAME.TASK_LIST);
        if (!taskList) return;

        const claimable = this._getClaimableButtons(taskList);
        if (claimable.length > 0) {
            clickThroughReact(claimable[0], { reactFirst: true });
        }
    }

    disable() {
        try {
            if (this.mutationObserver) {
                this.mutationObserver.disconnect();
                this.mutationObserver = null;
            }

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }

            if (this.proxyButton) {
                this.proxyButton.remove();
                this.proxyButton = null;
            }

            this.initialized = false;
        } catch (error) {
            console.error('[Task Claim Collector] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const taskClaimCollector = new TaskClaimCollector();

export default taskClaimCollector;
