/**
 * The walk behind a custom inventory tab's "Open loot" and "Read books" buttons.
 *
 * It takes the tab's stacks one at a time, in tab order. There is no panel: while it runs, the walk's controls sit
 * on the spot where the header button was pressed, above the game's windows, and do not move when the inventory
 * scrolls or redraws. The main button covers that spot at one width for the whole walk. What a stack is, which game
 * button acts on it and what counts as done belong to the walk's kind.
 *
 * The controls are wider than the header button, so the header makes room for them: a style rule for that tab's
 * header widens the button to the controls' width, which moves the tab name clear, and adds a line below for what
 * the walk has to say, the closing summary included. A rule rather than inline styles, since the header is redrawn
 * whenever the inventory changes.
 *
 * The game closes its item popup on a press outside it. Every press on the controls reaches that listener except
 * the one on the main button while it acts, which would close the popup it is about to press. A popup that is still
 * up anyway is pressed outside by the walk before it brings up the next one.
 *
 * **Two presses per stack, one game action.** The first (the header button, then Next) brings up the game's own item
 * popup for the stack, with the amount set: client state only. The second presses the game's button once, on the
 * live button found again on the next task, through its own React handler. The stack is finished only when the
 * server answers, so a press the game ignores is reported, never assumed. A press of the game's own button counts
 * the same. Nothing advances to the next stack by itself.
 *
 * The walk lives in memory: a reload, a character switch, the tab's button going away or the x ends it. One walk at
 * a time, of any kind.
 */

import dataManager from '../../core/data-manager.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import transmuteQueueWalk, { ACCEPT_TIMEOUT_MS } from '../alchemy/transmute-queue-walk.js';
import { isDisabledButton } from '../alchemy/transmute-queue-game.js';
import {
    amountInput,
    clickInventoryTile,
    dismissItemMenus,
    findItemMenu,
    itemMenus,
    setAmount,
} from './open-loot-game.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';

export const PANEL_ID = 'mwi-open-loot-walk';
/**
 * Above the "Opened Loot" window, which Treasure Tracker lifts to PANEL_Z_CAP + 1 (its popup to + 2), so Next can
 * be pressed while the loot is still on screen
 */
export const WALK_Z = PANEL_Z_CAP + 3;
/** How often the popup is looked at while it is being brought up */
const TICK_MS = 100;
/** How long the amount is put right: auto-all presses All up to 400 ms after the popup opens */
const SETTLE_MS = 1500;
/** How long a dismissed popup is given to leave before it is pressed outside again, and how often at most */
const DISMISS_MS = 400;
const MAX_DISMISSALS = 2;
/** How often the header is checked for the tab's button, and how long it may be missing (a redraw) */
const WATCH_MS = 250;
const HEADER_GONE_MS = 1000;
/** How long the closing summary stays when nothing is pressed */
export const SUMMARY_MS = 15000;
/** The main button's width for the whole walk, so no label moves either of its edges */
const MAIN_WIDTH = 150;
/** The controls' width and a line's height, where the page cannot be measured */
const CONTROLS_WIDTH = 220;
const LINE_HEIGHT = 18;
const ROOM_STYLE_ID = 'mwi-tab-walk-room';
/** The game flags a message sent within 100 ms of an untrusted click: keep the walk's own well clear of a press */
const SYNTHETIC_GAP_MS = 150;
/** When the tile is clicked again if no popup has appeared, and how many clicks at most */
const RECLICK_MS = 400;
const MAX_CLICKS = 3;
const WARN_COLOR = '#f5c542';

/**
 * Each state the player may have to act on: the full sentence (hover) and the few words beside the button.
 * @param {string} verb - The walk's button word
 * @param {string} gameButton - The game's button word
 */
function textsFor(verb, gameButton) {
    return {
        noTile: ["Can't find the stack in the inventory. Show the inventory and press again.", 'show the inventory'],
        noMenu: [`The item popup did not open. Press ${verb} to try again.`, 'no popup, press again'],
        closed: [`The item popup was not open. Press ${verb} again once it shows.`, 'popup was closed, press again'],
        stuck: ['Another item popup would not close. Close it yourself.', 'close the other popup'],
        amount: (count) => [
            `Amount set to ${formatWithSeparator(count)}. Press ${verb} again.`,
            'amount set, press again',
        ],
        noButton: [
            `Can't tell the game's ${gameButton} button apart here. Press it yourself.`,
            `press the game's ${gameButton}`,
        ],
        disabled: [`The game's ${gameButton} button is not enabled.`, `${gameButton} is disabled`],
        went: [`The game's ${gameButton} button went away. Press ${verb} again.`, 'press again'],
        noAnswer: [`The game didn't answer. Check the inventory, then press ${verb} again.`, 'no answer, press again'],
    };
}

/** Every walk there is, so that only one runs and only one summary shows */
const WALKS = new Set();

export class TabWalk {
    /** @param {Object} kind - What this walk does with a stack: see `lootKind` and `booksKind` */
    constructor(kind) {
        this.kind = kind;
        this.text = textsFor(kind.verb, kind.gameButton);
        WALKS.add(this);
        this.active = false;
        this.timers = createTimerRegistry();
        /** Timers that outlive a step: the header watch, the closing summary, a popup's second dismissal */
        this.watch = createTimerRegistry();
        this.unsubscribers = [];
        this.summaryCleanup = null;
        this._reset();
    }

    /** @private */
    _reset() {
        this.tabId = null;
        this.characterId = null;
        this.steps = [];
        this.index = 0;
        this.skipped = [];
        this.opened = [];
        this.waiting = false;
        /** After a stack is finished or gone: the line saying so, until Next */
        this.result = null;
        /** Set with `result` when the same stack has more to do, so Next brings it up again */
        this.again = false;
        /** A state to say, as `[sentence, few words]` */
        this.message = null;
        /** The header button's rectangle at the press that started the walk */
        this.spot = null;
        /** The controls' full width, kept free in the header */
        this.roomWidth = 0;
        /** The header's place when the controls were put on it: what is said goes on its last line */
        this.headerSpot = null;
        /** The window's width then */
        this.placedAt = null;
        /** When the walk last dispatched an untrusted event of its own */
        this.syntheticAt = 0;
    }

    /** The step waiting to be opened, or null */
    currentStep() {
        return this.active && !this.result ? this.steps[this.index] || null : null;
    }

    /** Whether a walk is running for a tab: its header keeps the button meanwhile @param {string} tabId */
    isRunningFor(tabId) {
        return this.active && this.tabId === tabId;
    }

    /**
     * Start a walk over a tab's items and bring up the first stack's popup.
     * @param {{tabId: string, anchor: Element, entries: Array<string>}} params - `anchor`: the header button pressed
     * @returns {{started: boolean, message: string}}
     */
    start({ tabId = null, anchor = null, entries = [] } = {}) {
        const running = [...WALKS].find((walk) => walk.active);
        if (running) {
            const message = running === this ? this.kind.running : `Stop the ${running.kind.name} walk first.`;
            return { started: false, message };
        }
        // The next press clears the last walk's summary, whether or not it can start one
        for (const walk of WALKS) {
            walk.watch.clearAll();
            walk._removeControls();
        }
        if (transmuteQueueWalk?.active) return { started: false, message: 'Stop the alchemy walk first.' };
        if (craftingPlanWalk?.active) return { started: false, message: 'Stop the crafting walk first.' };
        const refusal = this.kind.refusal();
        if (refusal) return { started: false, message: refusal };
        const { items, skipped } = this.kind.classify(entries);
        if (items.length === 0) return { started: false, message: this.kind.nothing(skipped) };
        this._reset();
        this.tabId = tabId;
        this.spot = anchor?.getBoundingClientRect() || null;
        this.characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.skipped = [...skipped];
        this.steps = items.map((item) => ({ ...item }));
        this.active = true;
        this._listen();
        this._watchHeader();
        this.kind.started(this);
        this._beginStep(0);
        return { started: true, message: '' };
    }

    /**
     * End the walk once the tab's header no longer carries the button: the view was left, the tab removed or hidden
     * under a closed parent, or the button turned off. A header merely scrolled away or hidden still has it.
     * @private
     */
    _watchHeader() {
        let missingSince = null;
        const look = () => {
            if (!this.active) return;
            const drawn = [...document.querySelectorAll(`.${this.kind.buttonClass}`)].some(
                (button) => button.dataset.tabId === this.tabId
            );
            // While the game hides the inventory, the custom tabs put their redraw off and the header is gone
            const inventory = document.querySelector('[class*="Inventory_items"]');
            const unseen = !inventory || inventory.closest('[class*="TabPanel_hidden"]');
            if (drawn || unseen) missingSince = null;
            else if (missingSince === null) missingSince = Date.now();
            else if (Date.now() - missingSince >= HEADER_GONE_MS) {
                this._end('left');
                return;
            }
            this.watch.scheduleTimeout(look, WATCH_MS);
        };
        this.watch.scheduleTimeout(look, WATCH_MS);
    }

    /** @private */
    _listen() {
        this.unsubscribers.push(...this.kind.listen(this));
        const onItems = () => this.kind.itemsChanged(this);
        dataManager.on('items_updated', onItems);
        this.unsubscribers.push(() => dataManager.off?.('items_updated', onItems));
        const onSwitch = () => this._end('switched');
        dataManager.on('character_switching', onSwitch);
        this.unsubscribers.push(() => dataManager.off?.('character_switching', onSwitch));
        // A turned phone or a resized window: keep the controls inside it
        const onResize = () => this._render();
        window.addEventListener('resize', onResize);
        this.unsubscribers.push(() => window.removeEventListener('resize', onResize));
    }

    /** Whether the walk's character is still the one playing; ends the walk when not. @private */
    _sameCharacter() {
        if (dataManager.getCurrentCharacterId?.() === this.characterId) return true;
        this._end('switched');
        return false;
    }

    /**
     * Show a stack and bring up its popup. A stack that can no longer be opened is skipped.
     * @param {number} index
     * @private
     */
    _beginStep(index) {
        this.timers.clearAll();
        this.result = null;
        this.again = false;
        this.waiting = false;
        this.message = null;
        this.index = index;
        const step = this.steps[index];
        if (!step) {
            this._end('done');
            return;
        }
        const now = this.kind.now(step.hrid);
        if (now.count <= 0) {
            // A stack with books still to read ran out on its own: that is not a stack left out
            if (!step.done) this.skipped.push({ hrid: step.hrid, name: step.name, reason: now.reason });
            this._beginStep(index + 1);
            return;
        }
        Object.assign(step, now);
        step.gone = false;
        this.kind.begin(step);
        this._present(step);
    }

    /**
     * Client state only: close the loot window and any other item popup, click the stack's tile and put the amount
     * in its popup.
     * @param {Object} step
     * @private
     */
    _present(step) {
        this.timers.clearAll();
        this.kind.beforePresent();
        step.problem = null;
        let settleFrom = null;
        let startedAt = null;
        let clicks = 0;
        let clickedAt = 0;
        let dismissals = 0;
        let dismissedAt = 0;
        const look = () => {
            if (this.currentStep() !== step || this.waiting) return;
            if (startedAt === null) startedAt = Date.now();
            const before = step.problem;
            let menu = findItemMenu(step.hrid);
            let stale = itemMenus().filter((other) => other !== menu);
            if (stale.length && dismissals < MAX_DISMISSALS) {
                if (dismissals === 0 || Date.now() - dismissedAt >= DISMISS_MS) {
                    dismissals++;
                    dismissedAt = Date.now();
                    // The press outside closes this stack's popup too, if it was up: click its tile again
                    this._dismiss();
                    clicks = 0;
                }
                menu = findItemMenu(step.hrid);
                stale = itemMenus().filter((other) => other !== menu);
            }
            // Nothing is brought up until the old popups are gone, or have outlasted every try
            const waitingForOld =
                stale.length && (dismissals < MAX_DISMISSALS || Date.now() - dismissedAt < DISMISS_MS);
            if (!waitingForOld) {
                // The time to put the amount right runs from the tile click, not from the wait for old popups
                if (settleFrom === null) settleFrom = Date.now();
                if (menu) {
                    step.problem = stale.length ? this.text.stuck : null;
                    if (Date.now() - settleFrom <= SETTLE_MS) setAmount(menu, step.count);
                } else if (clicks < MAX_CLICKS && (clicks === 0 || Date.now() - clickedAt >= RECLICK_MS)) {
                    clicks++;
                    clickedAt = Date.now();
                    this.syntheticAt = clickedAt;
                    step.problem = clickInventoryTile(step.hrid) ? null : this.text.noTile;
                } else if (Date.now() - settleFrom > SETTLE_MS && !step.problem) {
                    step.problem = this.text.noMenu;
                }
            }
            if (before !== step.problem) this._render();
            const settling = settleFrom === null || Date.now() - settleFrom <= SETTLE_MS;
            if (settling && Date.now() - startedAt <= SETTLE_MS * 4) this.timers.scheduleTimeout(look, TICK_MS);
        };
        // On the next task: the press that asked for this is still bubbling, and would close what it brings up
        this.timers.scheduleTimeout(look, 0);
        this._render();
    }

    /** @private */
    _dismiss() {
        if (dismissItemMenus()) this.syntheticAt = Date.now();
    }

    /**
     * The player's main button: Next after a finished stack, else Open.
     * @returns {boolean} Whether a press was sent to the game
     */
    press() {
        // Another walk started since from somewhere else: it has the presses now
        if (this.active && (transmuteQueueWalk?.active || craftingPlanWalk?.active)) {
            this._end('stopped');
            return false;
        }
        if (this.active && this.result) {
            // Next, or Done on the last stack
            if (this._sameCharacter()) {
                this.kind.beforePresent();
                this._beginStep(this.again ? this.index : this.index + 1);
            }
            return false;
        }
        const step = this.currentStep();
        if (!step || !this._sameCharacter() || this.waiting) return false;
        const blocked = this.kind.blocked();
        if (blocked) return this._say(blocked);

        const now = this.kind.now(step.hrid);
        if (now.count <= 0) {
            this._drop(step, now.reason);
            return false;
        }
        Object.assign(step, now);
        const menu = findItemMenu(step.hrid);
        if (!menu) {
            // Closed, or showing another item: bring it back and leave the open to the next press
            this.message = null;
            this._present(step);
            // With no tile to click, the step's own state says why
            return this._say(step.problem === this.text.noTile ? null : this.text.closed);
        }
        // A changed amount only fixes the box: the game's button still holds the old one until it redraws
        if (!amountInput(menu)) return this._say(this.text.noButton);
        if (!setAmount(menu, step.count)) {
            return this._say(this.text.amount(step.count));
        }
        const button = this.kind.findButton(menu, step.count);
        if (!button) return this._say(this.text.noButton);
        if (isDisabledButton(button)) return this.kind.disabled(this, step, button);

        this.timers.clearAll();
        this.waiting = true;
        this.message = null;
        this.kind.sending(step);
        this._render();
        // After the player's own click has finished, on the live button as it is then. One call of the button's own
        // handler and no DOM click behind it: nothing here can press twice
        this.timers.scheduleTimeout(
            () => {
                if (this.currentStep() !== step || !this.waiting || !this._sameCharacter()) return;
                const liveMenu = findItemMenu(step.hrid);
                const live =
                    liveMenu && !this.kind.blocked() && Number(amountInput(liveMenu)?.value) === step.count
                        ? this.kind.findButton(liveMenu, step.count)
                        : null;
                const how =
                    live && !isDisabledButton(live)
                        ? clickThroughReact(live, { reactFirst: true, ownHandlerOnly: true })
                        : 'none';
                if (how === 'none') {
                    this.waiting = false;
                    this._say(this.kind.blocked() || this.text.went);
                }
            },
            Math.max(0, this.syntheticAt + SYNTHETIC_GAP_MS - Date.now())
        );
        this.timers.scheduleTimeout(() => {
            if (this.currentStep() !== step || !this.waiting) return;
            this.waiting = false;
            this._say(this.text.noAnswer);
        }, ACCEPT_TIMEOUT_MS);
        return true;
    }

    /** The player's Skip: the next stack's popup, nothing sent. */
    skip() {
        const step = this.currentStep();
        if (!step || this.waiting || !this._sameCharacter()) return;
        this.skipped.push({ hrid: step.hrid, name: step.name, reason: 'skipped' });
        this._beginStep(this.index + 1);
    }

    /** The player's x. */
    stop() {
        if (this.active) this._end('stopped');
        else this._removeControls();
    }

    /** @private */
    _drop(step, reason) {
        step.gone = true;
        this.skipped.push({ hrid: step.hrid, name: step.name, reason });
        this._finishStep(`${step.name}: ${reason}`);
        // Said beside the button too: the player did not ask for this skip
        if (this.active) this._say([`${step.name}: ${reason}`, `${step.name}: ${reason}`]);
    }

    /** Show what happened and wait for Next, or Done after the last stack. @private */
    _finishStep(text) {
        this.timers.clearAll();
        this.waiting = false;
        this.message = null;
        this.result = text;
        this._render();
    }

    /** @private */
    _skippedLines() {
        return this.skipped.map((item) =>
            item.reason === 'skipped' ? `Skipped ${item.name}` : `Skipped ${item.name}: ${item.reason}`
        );
    }

    /**
     * @param {'done'|'stopped'|'switched'|'left'} how
     * @private
     */
    _end(how) {
        const unconfirmed = this.waiting;
        this.timers.clearAll();
        this.watch.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this.waiting = false;
        // A summary only for a walk the player finished, with something to say
        let summary = this.kind.summary(this);
        if (unconfirmed) summary += ` · last ${this.kind.verb.toLowerCase()} unconfirmed`;
        if ((how === 'done' || how === 'stopped') && summary !== this.kind.empty) this._showSummary(summary);
        else this._removeControls();
        this._closePopups();
    }

    /** Close the walk's last popup, look again once a fading one should have gone, and say if it stayed. @private */
    _closePopups() {
        this._dismiss();
        if (!itemMenus().length) return;
        this.watch.scheduleTimeout(() => {
            this._dismiss();
            this.watch.scheduleTimeout(() => {
                const note = document.querySelector(`#${PANEL_ID}[data-active="false"] [data-role="note"]`);
                if (!note || !itemMenus().length) return;
                note.textContent += ' · close the item popup';
                this._placeSummary(note.parentElement);
            }, DISMISS_MS);
        }, DISMISS_MS);
    }

    /** @private */
    _say(message) {
        this.message = message;
        this._render();
        return false;
    }

    /* ---------- Controls ---------- */

    /**
     * Where the controls go: the main button covers the pressed header button's spot, and keeps its width. Skip
     * and x follow it, under it when there is no room to the right. The header keeps the room they take free.
     * @private
     */
    _place(box) {
        const spot = this.spot;
        const height = spot?.height || (hasCoarsePointer() ? 28 : 18);
        const windowWidth = window.innerWidth || 0;
        const width = Math.max(MAIN_WIDTH, Math.ceil(spot?.width || 0));
        const left = Math.max(4, Math.min(spot?.left ?? 8, windowWidth - width - 4));
        const top = Math.max(4, Math.min(spot?.top ?? 80, (window.innerHeight || 0) - height - 4));
        Object.assign(box.style, {
            left: `${Math.round(left)}px`,
            top: `${Math.round(top)}px`,
            maxWidth: `${Math.max(width, windowWidth - Math.round(left) - 4)}px`,
        });
        // The text size setting zooms a surface's children: undo it for the sizes, so the button covers the spot
        const zoom = parseFloat(getComputedStyle(box.firstElementChild).zoom) || 1;
        for (const button of box.querySelectorAll('button')) button.style.height = `${Math.round(height / zoom)}px`;
        box.querySelector('[data-role="open"]').style.width = `${Math.round(width / zoom)}px`;
        if (!this.roomWidth && this.currentStep()) {
            // Measured with Skip showing, once: the room stays the same through every state
            const widths = [...box.querySelectorAll('button')].map((button) => button.getBoundingClientRect().width);
            const measured = widths.every((value) => value > 0) ? widths.reduce((a, b) => a + b, 0) + 8 : 0;
            this.roomWidth = Math.ceil(measured || CONTROLS_WIDTH);
        }
        // Again at a new width, which lays the header out anew. A new height alone is a phone's address bar
        if (this.roomWidth && this.placedAt !== windowWidth) {
            this.placedAt = windowWidth;
            this._makeRoom(this.roomWidth, 0);
            const header = this._header();
            const moved = header?.querySelector(`.${this.kind.buttonClass}`)?.getBoundingClientRect();
            this.headerSpot = header?.getBoundingClientRect() || null;
            // Too full a row puts the widened button on its next line: the controls go with it
            if (moved?.width && spot && (moved.left !== spot.left || moved.top !== spot.top)) {
                this.spot = { left: moved.left, top: moved.top, width: spot.width, height: spot.height };
                this._place(box);
                return;
            }
        }
        this._placeNote(box, this.roomWidth);
    }

    /** The header of the walk's tab, as it is drawn now. @private */
    _header() {
        return (
            [...document.querySelectorAll('.toolasha-ct-section-header')].find(
                (header) => header.dataset.tabId === this.tabId
            ) || null
        );
    }

    /**
     * Keep room in the tab's header.
     * @param {number} width - What the header button is widened to; 0 leaves it as it is
     * @param {number} line - The height of a line added below; 0 adds none
     * @private
     */
    _makeRoom(width, line) {
        const id = String(this.tabId).replace(/["\\]/g, '\\$&');
        const header = `.toolasha-ct-section-header[data-tab-id="${id}"]`;
        const rules = [];
        if (width) {
            rules.push(
                `${header} { flex-wrap: wrap; }`,
                `${header} .${this.kind.buttonClass} { box-sizing: border-box; width: ${width}px; }`,
                `${header} .toolasha-ct-section-name { position: static; flex: 1 1 64px; min-width: 64px; }`
            );
        }
        if (line) rules.push(`${header} { padding-bottom: ${line + 4}px; }`);
        let style = document.getElementById(ROOM_STYLE_ID);
        if (!style) {
            style = document.createElement('style');
            style.id = ROOM_STYLE_ID;
            document.head.appendChild(style);
        }
        const css = rules.join('\n');
        if (style.textContent !== css) style.textContent = css;
    }

    /**
     * Put the line of words on a line of the header's own, clear of the buttons, the tab name and the item tiles.
     * @param {HTMLElement} box
     * @param {number} width - The room kept for the buttons meanwhile
     * @returns {number} Where the line starts, from the top of the window
     * @private
     */
    _placeNote(box, width) {
        const note = box.querySelector('[data-role="note"]');
        const boxTop = parseFloat(box.style.top) || 0;
        note.style.marginTop = '0px';
        const line = note.hidden ? 0 : Math.ceil(note.getBoundingClientRect().height) || LINE_HEIGHT;
        this._makeRoom(width, line);
        const height = this._header()?.getBoundingClientRect().height || 0;
        const under = boxTop + (this.spot?.height || LINE_HEIGHT) + 2;
        // From where the header was, since the controls stay put while it scrolls
        const top = height && this.headerSpot ? this.headerSpot.top + height - line - 2 : under;
        // With no buttons above it the line goes there wherever they were: the header may have lost their row since
        if (!line || !width) return top;
        const zoom = parseFloat(getComputedStyle(note).zoom) || 1;
        if (top > under) note.style.marginTop = `${Math.round((top - under) / zoom)}px`;
        return top;
    }

    /** @private */
    _ensureControls() {
        let box = document.getElementById(PANEL_ID);
        if (box) return box;
        box = document.createElement('div');
        box.id = PANEL_ID;
        Object.assign(box.style, {
            position: 'fixed',
            zIndex: String(WALK_Z),
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '2px',
            // Only the buttons and the text take presses; the box itself covers nothing
            pointerEvents: 'none',
        });
        const row = document.createElement('div');
        row.dataset.role = 'buttons';
        Object.assign(row.style, { display: 'flex', flexWrap: 'wrap', gap: '2px 4px' });
        const add = (role, text, onClick) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.dataset.role = role;
            Object.assign(button.style, {
                boxSizing: 'border-box',
                background: GAME_COLORS.raisedMore,
                border: `1px solid ${GAME_COLORS.border}`,
                borderRadius: '3px',
                color: GAME_COLORS.text,
                cursor: 'pointer',
                fontFamily: 'inherit',
                fontSize: '11px',
                lineHeight: '1.3',
                padding: '0 4px',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                minWidth: hasCoarsePointer() ? '28px' : '0',
                pointerEvents: 'auto',
            });
            // The game closes its item popup on a press outside it, and "Open N" must not be that press. Every
            // other press reaches the game, which closes a popup the walk is done with
            for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend']) {
                button.addEventListener(type, (event) => {
                    if (button.dataset.opens) event.stopPropagation();
                });
            }
            button.addEventListener('click', (event) => {
                // Read before the press: Next turns into "Open N" inside this very click
                if (button.dataset.opens) event.stopPropagation();
                // The second click of a double click is not a second decision
                if (!(event.detail > 1)) onClick();
            });
            row.appendChild(button);
        };
        add('open', '', () => this.press());
        add('skip', 'Skip', () => this.skip());
        add('stop', '×', () => this.stop());
        const note = document.createElement('div');
        note.dataset.role = 'note';
        Object.assign(note.style, {
            background: GAME_FRAME.background,
            border: GAME_FRAME.border,
            borderRadius: '3px',
            padding: '0 4px',
            fontSize: '11px',
            lineHeight: '1.4',
            pointerEvents: 'auto',
        });
        box.append(row, note);
        markToolashaSurface(box, 'panel');
        document.body.appendChild(box);
        return box;
    }

    /** @private */
    _render() {
        if (typeof document === 'undefined' || !this.active) return;
        const box = this._ensureControls();
        box.dataset.active = 'true';
        box.dataset.kind = this.kind.id;
        const role = (name) => box.querySelector(`[data-role="${name}"]`);
        const open = role('open');
        const skip = role('skip');
        const step = this.currentStep();
        const title = [];
        const notes = [];
        let worse = null;
        // Only an "Open N" press keeps itself from the game (see _ensureControls)
        open.dataset.opens = step ? 'true' : '';
        if (step) {
            const info = this.kind.describe(step);
            // A press that takes fewer than the stack says so: "Read 1 of 470"
            const amount =
                info.uses < step.count
                    ? `${formatWithSeparator(info.uses)} of ${formatWithSeparator(step.count)}`
                    : formatWithSeparator(step.count);
            open.textContent = `${this.kind.verb} ${amount} · ${this.index + 1}/${this.steps.length}`;
            title.push(...info.title);
            const state = this.kind.blocked() || this.message || step.problem;
            if (state) {
                title.push(state[0]);
                notes.push(state[1]);
            }
            title.push(...info.warnTitle);
            notes.push(...info.notes);
            worse = info.worse;
        } else {
            const next = this.steps[this.index + 1];
            const left = this.again ? this.kind.now(this.steps[this.index].hrid).count : 0;
            if (left > 0) {
                open.textContent = `${this.kind.verb} ${formatWithSeparator(left)} more · ${this.index + 1}/${this.steps.length}`;
            } else {
                open.textContent = next
                    ? `Next · ${this.index + 2}/${this.steps.length}`
                    : `Done · ${this.steps.length}/${this.steps.length}`;
            }
            title.push(this.result);
            if (next && !left) title.push(`Next: ${next.name}`);
            if (this.message) notes.push(this.message[1]);
        }
        title.push(...this._skippedLines());
        open.title = title.join('\n');
        open.disabled = this.waiting;
        open.style.opacity = this.waiting ? '0.5' : '1';
        skip.hidden = !step;
        skip.disabled = this.waiting;
        // A warning colors the button it is about: Skip when selling beats opening
        const mark = (button, on) => {
            button.style.borderColor = on ? WARN_COLOR : GAME_COLORS.border;
            button.style.color = on ? WARN_COLOR : GAME_COLORS.text;
        };
        mark(open, notes.length > 0 && !worse);
        mark(skip, Boolean(worse));
        const note = role('note');
        note.textContent = notes.join(' · ');
        note.title = open.title;
        note.style.color = WARN_COLOR;
        note.hidden = notes.length === 0;
        this._place(box);
    }

    /**
     * The controls give way to a line under the tab's name, until the next walk or a while.
     * @param {string} text
     * @private
     */
    _showSummary(text) {
        const box = this._ensureControls();
        box.dataset.active = 'false';
        box.querySelector('[data-role="buttons"]').style.display = 'none';
        const note = box.querySelector('[data-role="note"]');
        note.hidden = false;
        note.textContent = text;
        note.title = [...this.kind.summaryHover(this), ...this._skippedLines()].join('\n');
        note.style.color = GAME_COLORS.good;
        note.addEventListener('click', () => this._removeControls());
        this._placeSummary(box);
        const clear = () => this._removeControls();
        dataManager.on('character_switching', clear);
        this.summaryCleanup = () => dataManager.off?.('character_switching', clear);
        this.watch.scheduleTimeout(clear, SUMMARY_MS);
    }

    /**
     * The summary alone, across the header's added line.
     * @param {HTMLElement} box
     * @private
     */
    _placeSummary(box) {
        const windowWidth = window.innerWidth || 0;
        const header = this.headerSpot?.width ? this.headerSpot : null;
        const left = Math.max(4, header ? header.left + 10 : (this.spot?.left ?? 8));
        const right = Math.min(windowWidth - 4, header ? header.left + header.width - 4 : windowWidth);
        box.style.left = `${Math.round(Math.min(left, Math.max(4, windowWidth - CONTROLS_WIDTH - 4)))}px`;
        box.style.maxWidth = `${Math.max(0, Math.round(right - parseFloat(box.style.left)))}px`;
        box.style.top = `${Math.round(this.spot?.top ?? 80)}px`;
        const top = this._placeNote(box, 0);
        box.querySelector('[data-role="note"]').style.marginTop = '0px';
        const line = box.getBoundingClientRect().height || LINE_HEIGHT;
        box.style.top = `${Math.round(Math.max(4, Math.min(top, (window.innerHeight || 0) - line - 4)))}px`;
    }

    /** @private */
    _removeControls() {
        this.summaryCleanup?.();
        this.summaryCleanup = null;
        if (typeof document !== 'undefined') {
            document.getElementById(PANEL_ID)?.remove();
            document.getElementById(ROOM_STYLE_ID)?.remove();
        }
    }

    /** Tear everything down (tests, a feature disable). */
    reset() {
        this.timers.clearAll();
        this.watch.clearAll();
        this.unsubscribers.forEach((fn) => fn());
        this.unsubscribers = [];
        this.active = false;
        this._removeControls();
        this._reset();
    }
}
