/**
 * The Craft Planner window: saved targets (items, house rooms and guild shrines), and the buy, gather, craft and obtain
 * lists of `craft-plan.js` for all of them from one bag. Buying is offered to characters that can buy, and only then is
 * a price read (`craft-plan-buying.js`).
 *
 * Nothing runs while the window is closed or folded. While it is open the lists are rebuilt at once on a queue,
 * level, gear or tea change and at most every two seconds on a bag change, leaving the add form alone. While a row's
 * number is being typed, and while a press is down, every redraw waits.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { withSharedActionContexts } from '../../utils/action-context.js';
import assetManifest from '../../utils/asset-manifest.js';
import { combatSimUI, missingMaterialsButton, shrinePlanner } from '../../utils/bundle-bridge.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { formatKMB, formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import { GAME_COLORS, GAME_FRAME, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import { ensureReservationsLoaded, onReservationsChanged } from '../../utils/inventory-reservations.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { navigateToAction } from '../../utils/item-navigation.js';
import { onProfitPriceInputsChange } from '../../utils/market-data.js';
import { hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import { clampPanelToViewport } from '../../utils/panel-geometry.js';
import { bringPanelToFront } from '../../utils/panel-z-index.js';
import { createPanel, panelNote } from '../../utils/simple-panel.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import { buildCraftPlan, defaultShrinePays, readCraftPlanState, wayToGet } from './craft-plan.js';
import {
    BILL_OWNER,
    billLines,
    boughtItems,
    buyPrice,
    buyTotal,
    canSwitch,
    cheapestSwitches,
    GOLD_RATE_SETTING,
    goldRate,
    judgePlan,
} from './craft-plan-buying.js';
import { startPlanButtons } from './craft-planner-buttons.js';
import {
    convertingItems,
    creditColor,
    payWith,
    readShrineState,
    shrineCap,
    shrineCosts,
    shrineName,
    TOKEN_PICK,
} from './craft-planner-shrine.js';
import {
    isCraftWalkRunning,
    refreshCraftWalk,
    startCraftWalk,
    stopCraftWalk,
    walkSteps,
} from './craft-planner-walk.js';
import {
    addTarget,
    addTargetOnce,
    asksSame,
    changeCraftTargets,
    keepStockTarget,
    countsTime,
    CRAFT_TARGETS_KEY,
    loadCraftTargets,
    lowerStart,
    markDone,
    moveTarget,
    newTarget,
    removeTarget,
    setAmount,
    setBuys,
    setCountTime,
    setPaused,
    setPick,
    shownTargets,
    unenhancedHeld,
    withAmount,
    withPause,
    withPick,
} from './craft-targets-store.js';

export const CRAFT_PLANNER_SETTING = 'craftPlanner';
const COMMAND_NAME = 'Craft Planner';
/** How often the lists are rebuilt for bag changes alone */
const BAG_INTERVAL_MS = 2000;
/** While making way: how often the action window is looked for, and how long a Go waits for it to open */
const LOOK_MS = 300;
const WINDOW_WAIT_MS = 2000;
/** A move between the bag and a listing arrives as two messages: read them once both are in */
const SETTLE_MS = 250;
/** After changes that have not paused for this long, a shorter pause will do to take them in */
const SETTLE_LONGEST_MS = 5000;
const SETTLE_BUSY_MS = 50;
/** How often a falling start is saved, so a steadily used stock does not write every build */
const LOW_SAVE_MS = 60000;
/** Changes that move the plan at once: the queue, levels, house rooms, gear and teas */
const NOW_EVENTS = [
    'actions_updated',
    'skills_updated',
    'house_rooms_updated',
    'consumables_updated',
    'buffs_updated',
    'talismans_updated',
];
const SUGGESTIONS = 8;
const SOURCE_NAMES = {
    coinShop: 'coin shop',
    tokenShop: 'token shop',
    taskShop: 'task shop',
    labyrinthShop: 'labyrinth shop',
    chest: 'chests',
    bonusDrop: 'skilling bonus drops',
    dungeon: 'dungeons',
    combat: 'combat',
    guildTrial: 'guild trials',
};
const QUIET = 'rgba(232, 236, 245, 0.5)';

const amount = (value) => (value < 100000 ? formatWithSeparator(value) : formatKMB(value));

/** How many of the things left out of the total are named */
const NAMED_UNCOUNTED = 3;

/** Two units under a day too ("23h 32m"), as the longer times have */
function duration(seconds) {
    const whole = Math.round(seconds);
    if (whole < 3600 || whole >= 86400) return timeReadable(seconds, { maxUnits: 2 });
    return `${Math.floor(whole / 3600)}h ${Math.floor((whole % 3600) / 60)}m`;
}

/** Every item whose name holds what was typed */
function itemsNamed(text) {
    return Object.entries(dataManager.getInitClientData().itemDetailMap).filter(
        ([hrid, item]) => hrid !== '/items/coin' && item.name.toLowerCase().includes(text)
    );
}

/** The number a row can change: an item's count, else the level */
const amountKey = (target) => (target.type === 'item' ? 'count' : 'targetLevel');

/** A target's name, without what it asks for */
function targetName(target) {
    const gameData = dataManager.getInitClientData();
    if (target.type === 'item') return gameData.itemDetailMap[target.itemHrid]?.name || 'Unknown item';
    if (target.type === 'shrine') {
        const buff = gameData.guildBuffDetailMap?.[target.buffHrid];
        return buff ? shrineName(buff) : 'Unknown shrine';
    }
    return gameData.houseRoomDetailMap?.[target.roomHrid]?.name || 'Unknown house room';
}

/**
 * Why a typed number cannot be the target's new one, or null
 * @param {Object} target
 * @param {string} text - As the field holds it
 * @param {Array<Object>} others - The other targets
 */
function amountProblem(target, text, others) {
    const value = Number(text);
    if (!text || !Number.isSafeInteger(value) || value < 1) return 'Enter a whole number of at least 1.';
    if (target.type === 'item') return null;
    const gameData = dataManager.getInitClientData();
    let current;
    let most;
    if (target.type === 'shrine') {
        const buff = gameData.guildBuffDetailMap?.[target.buffHrid];
        if (!buff) return 'This shrine is not in the game data.';
        const blocked = shrineBlock(target.buffHrid);
        if (blocked) return blocked;
        current = shrineLevel(target.buffHrid);
        most = shrineCap(gameData, buff);
    } else {
        const room = gameData.houseRoomDetailMap?.[target.roomHrid];
        if (!room) return 'This house room is not in the game data.';
        current = dataManager.getHouseRoomLevel(target.roomHrid) || 0;
        most = Math.max(0, ...Object.keys(room.upgradeCostsMap || {}).map(Number));
    }
    if (current >= most) return `${targetName(target)} is already at its top level.`;
    if (!(value > current && value <= most)) return `Enter a level from ${current + 1} to ${most}.`;
    // The store's duplicate rule: refused when the change is what makes another row ask for it already, or matches one
    const ask = (targetLevel) => ({ ...target, targetLevel });
    const same = others.find(
        (other) =>
            asksSame(other, ask(value)) && (other.targetLevel === value || !asksSame(other, ask(target.targetLevel)))
    );
    return same ? `Another row already plans level ${same.targetLevel}.` : null;
}

/** The game's window holding an action page, if one is open */
function actionWindow() {
    for (const page of document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]')) {
        const modal = page.closest('[class*="Modal_modal__"]');
        if (modal) return modal;
    }
    return null;
}

/** Whether two elements' boxes on screen cross */
function overlaps(one, other) {
    const a = one.getBoundingClientRect();
    const b = other.getBoundingClientRect();
    return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
}

function el(tag, style = {}, text = '') {
    const node = document.createElement(tag);
    Object.assign(node.style, style);
    if (text) node.textContent = text;
    return node;
}

function button(label, onClick, { variant = 'quiet', key = null, title = '' } = {}) {
    const node = el('button', { flex: '0 0 auto' }, label);
    node.type = 'button';
    styleGameButton(node, variant, true);
    if (hasCoarsePointer() || isMobileMode()) Object.assign(node.style, { minWidth: '32px', minHeight: '32px' });
    if (key) node.dataset.craftKey = key;
    if (title) node.title = title;
    node.addEventListener('click', onClick);
    return node;
}

function option(label, value) {
    const node = el('option', {}, label);
    node.value = value;
    return node;
}

function field(tag, key, style = {}) {
    const node = el(tag, {
        background: 'rgba(0, 0, 0, 0.25)',
        color: GAME_COLORS.text,
        border: `1px solid ${GAME_COLORS.border}`,
        borderRadius: '4px',
        padding: '3px 5px',
        minHeight: hasCoarsePointer() || isMobileMode() ? '32px' : '24px',
        minWidth: '0',
        ...style,
    });
    node.dataset.panelControl = `craft-${key}`;
    return node;
}

const emptyForm = () => ({
    kind: 'item',
    text: '',
    itemHrid: null,
    count: '1',
    roomHrid: '',
    buffHrid: '',
    level: '',
});

const GUILD_UNLOADED = 'Guild data is not loaded yet. Open your guild in the game.';

/** The level of a shrine buff the character has; null while it cannot be told */
function shrineLevel(buffHrid) {
    const shrine = readShrineState();
    return shrine.guild === 'ok' ? shrine.level(buffHrid) : null;
}

/** Why no shrine target can be added now, or null */
function shrineBlock(buffHrid) {
    if (readShrineState().guild === 'none') return 'You are not in a guild.';
    return shrineLevel(buffHrid) === null ? GUILD_UNLOADED : null;
}

/** Whether an item and a count can be asked for */
const asksFor = (itemHrid, count) =>
    Boolean(dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]) && Number.isSafeInteger(count) && count > 0;

/** "count more" of an item as a target that is never saved, counted from the copies held now */
function passingTarget(itemHrid, count) {
    const inventory = dataManager.getInventory();
    if (!inventory || !asksFor(itemHrid, count)) return null;
    const start = unenhancedHeld(inventory, { worn: true }).get(itemHrid) || 0;
    return { id: 'passing', type: 'item', itemHrid, count, mode: 'more', start };
}

const craftPlanner = {
    panel: null,
    offs: [],
    generation: 0,
    timer: null,
    timerDue: 0,
    /** Watches the action window while this window makes way for it */
    aside: null,
    /** Targets whose save failed, by character: kept until saved, removed or the page closes */
    unsavedBy: new Map(),
    /** The last "more" or "have" picked, for this session */
    mode: 'more',
    /** Targets whose done mark is being written */
    marking: new Set(),
    /** Targets a "Plan" press is still saving, by character and what they ask for */
    adding: new Map(),
    /** `planItem` calls still saving, so a second press answers with the first one's target */
    pendingItems: new Map(),
    /** Lower starts not saved yet, by character then target: `{start, startAt}` */
    lows: new Map(),
    lowTimer: null,
    lowSavedAt: 0,

    initialize() {
        if (this.panel || !config.getSetting(CRAFT_PLANNER_SETTING)) return;
        this._reset();
        this.spriteUrl = undefined;
        this.skillsUrl = null;
        this.panel = createPanel({
            id: 'craftPlanner',
            title: 'Craft Planner',
            size: {
                width: Math.min(480, window.innerWidth - 12),
                height: Math.min(560, window.innerHeight - 80),
            },
            // Redrawn on events only
            refreshMs: 2 ** 31 - 1,
            draw: (body, panel) => this._draw(body, panel),
        });
        // The close button and Escape go through this handle
        const hide = this.panel.hide;
        this.panel.hide = (options) => {
            // Closed by the player: a walk's end does not bring it back
            if (options?.remember !== false) this.hidForWalk = null;
            this._flushLows();
            this.openLine = null;
            hide(options);
        };
        registerCommand({
            name: COMMAND_NAME,
            hint: 'What to gather and craft for your targets',
            run: () => {
                this.panel?.show();
                this.panel?.expand();
                clampPanelToViewport(this.panel?.panel);
            },
        });

        const listen = (event, handler) => {
            dataManager.on(event, handler);
            this.offs.push(() => dataManager.off(event, handler));
        };
        for (const event of NOW_EVENTS) listen(event, () => this._touch(0));
        // What a shrine press was refused for has just arrived
        listen('guild_shrine_levels_updated', () => {
            if (this.message === GUILD_UNLOADED) {
                this.message = null;
                this._render();
            }
            this._touch(0);
        });
        listen('items_updated', () => {
            const gear = dataManager.getBuffStateVersion?.() !== this.builtVersion;
            this._touch(gear ? 0 : BAG_INTERVAL_MS, SETTLE_MS);
            this._settleSoon();
        });
        listen('market_listings_updated', () => {
            this._touch(BAG_INTERVAL_MS, SETTLE_MS);
            this._settleSoon();
        });
        listen('character_switching', () => {
            this.hidForWalk = null;
            this._flushLows();
        });
        listen('character_switched', () => this._reset());
        this.offs.push(onReservationsChanged(() => this._touch(BAG_INTERVAL_MS)));
        this.offs.push(onProfitPriceInputsChange(() => this._touch(BAG_INTERVAL_MS)));
        for (const key of [GOLD_RATE_SETTING, 'ironCow_enabled']) {
            this.offs.push(config.onSettingChange?.(key, () => this._touch(0)));
        }
        this.offs.push(storage.onWrite((write) => this._onWrite(write)));
        const shown = () => {
            if (document.hidden) this._flushLows();
            else if (this.stale) this._touch(0);
        };
        document.addEventListener('visibilitychange', shown);
        this.offs.push(() => document.removeEventListener('visibilitychange', shown));
        // A press that starts a drag keeps the focus, so an amount typed here would stay unsaved: leave it as a
        // press anywhere else does
        const dragStarted = (event) => {
            const active = document.activeElement;
            if (!event.defaultPrevented || !active?.dataset?.craftAmount) return;
            if (this.panel.panel?.contains(active) && !active.contains(event.target)) active.blur();
        };
        document.addEventListener('pointerdown', dragStarted);
        this.offs.push(() => document.removeEventListener('pointerdown', dragStarted));
        this.offs.push(craftingPlanWalk.onEnd?.(() => this._reopenAfterWalk()));
        const released = () => {
            if (!this.pressing) return;
            this.pressing = false;
            if (this.stale) this._touch(0);
        };
        this.offs.push(storage.onBeforeTeardown(() => this._flushLows()));
        for (const event of ['pointerup', 'pointercancel']) {
            document.addEventListener(event, released, true);
            this.offs.push(() => document.removeEventListener(event, released, true));
        }
        const pressedInside = (event) => {
            if (!this.notice || !this.panel.panel?.contains(event.target)) return;
            this.notice = null;
            this.panel.panel.querySelector('[data-craft-notice]')?.remove();
        };
        document.addEventListener('click', pressedInside, true);
        this.offs.push(() => document.removeEventListener('click', pressedInside, true));
        this.offs.push(startPlanButtons((ask) => this.planTarget(ask)));
    },

    disable() {
        this._endMakingWay();
        unregisterCommand(COMMAND_NAME);
        stopCraftWalk();
        for (const off of this.offs) off?.();
        this.offs = [];
        this.panel?.destroy();
        this.panel = null;
        this._reset();
    },

    /** Forget everything that belongs to one character */
    _reset() {
        this._flushLows();
        this._endMakingWay();
        this.hidForWalk = null;
        this.generation += 1;
        clearTimeout(this.lowTimer);
        this.lowTimer = null;
        clearTimeout(this.timer);
        this.timer = null;
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        this.settleSince = 0;
        this.lastSettled = 0;
        this.owner = null;
        this.record = null;
        this.loadState = 'none';
        this.message = null;
        this.openLine = null;
        this.form = emptyForm();
        this.addOpen = false;
        this.targetsOpen = false;
        /** The estimated items are named under the total */
        this.estimatesOpen = false;
        this.stale = false;
        /** A redraw of the whole window is waiting, not of the lists alone */
        this.full = false;
        /** Why a row's last typed number was refused: `{id, text}` */
        this.rowProblem = null;
        this.reread = false;
        this.pressing = false;
        this.lastBuilt = 0;
        this.planEl = null;
        this.loading = null;
        /** The target a "Plan" press brought up, marked in the list */
        this.shownId = null;
        /** Said under the form when a "Plan" press found its target saved already, until the next press */
        this.notice = null;
        /** Items whose Make / Buy switch is shown */
        this.opened = new Set();
        /** What the last "Set all cheapest" did, until the next change */
        this.cheapest = null;
    },

    /** Fetched on the first draw, so a window never opened asks for nothing */
    async _loadSprite() {
        this.spriteUrl = null;
        // Skill sprites are the house rooms' icons
        const [url, skills] = await Promise.all(['items', 'skills'].map((key) => assetManifest.getSpriteUrl(key)));
        this.spriteUrl = url;
        this.skillsUrl = skills;
        if (url || skills) this._touch(0);
    },

    _visible() {
        return Boolean(this.panel?.isOpen() && !this.panel.isMinimized());
    },

    /** Rebuild the lists, no sooner than `interval` after the last build */
    _touch(interval, settle = 0) {
        if (!this._visible()) return;
        const due = Math.max(Date.now() + settle, this.lastBuilt + interval);
        if (this.timer && this.timerDue <= due) return;
        clearTimeout(this.timer);
        this.timerDue = due;
        this.timer = setTimeout(() => {
            this.timer = null;
            this._redrawPlan();
        }, due - Date.now());
    },

    /** Replace the lists alone, keeping the form, the scroll position and the focused button */
    _redrawPlan() {
        // A list replaced under a press would swallow the click
        if (document.hidden || this.pressing) {
            this.stale = true;
            return;
        }
        if (!this._visible() || !this.planEl?.isConnected) return;
        // An open choice list would close under the player, and a number being typed would be lost
        const tag = document.activeElement?.tagName;
        if ((tag === 'SELECT' && this.planEl.contains(document.activeElement)) || this._typing()) {
            this.stale = true;
            return;
        }
        if (this.full) {
            this.panel.render();
            return;
        }
        const body = this.planEl.parentElement;
        const top = body.scrollTop;
        const focused = this.planEl.contains(document.activeElement) && document.activeElement.dataset.craftKey;
        const next = this._buildPlan();
        this.planEl.replaceWith(next);
        this.planEl = next;
        body.scrollTop = top;
        if (focused) next.querySelector(`[data-craft-key="${focused}"]`)?.focus({ preventScroll: true });
    },

    /** Whether a row's number field has the focus */
    _typing() {
        const active = document.activeElement;
        return Boolean(active?.dataset?.craftAmount && this.planEl?.contains(active));
    },

    /** Redraw the whole window, or keep it waiting while a number is typed or a press is down */
    _render() {
        if (this.pressing || this._typing()) {
            this.full = true;
            this.stale = true;
            return;
        }
        this.panel?.render();
    },

    _onWrite({ storeName, keys, origin } = {}) {
        if (origin === 'local' || (this.loadState !== 'loaded' && this.loadState !== 'loading')) return;
        if (storeName && storeName !== 'settings') return;
        if (keys && !keys.includes(`${CRAFT_TARGETS_KEY}_${this.owner}`)) return;
        // The load in flight may have read before this write: read again once it is done
        if (this.loadState === 'loading') this.reread = true;
        // A walk or a market list goes on behind a closed window, a phone's above all, and follows the record too
        else if (this._visible() || this._inUse()) this._load({ quiet: true });
        else this.loadState = 'none';
    },

    /** What was started from the plan follows it: the walk, and the open market list */
    _planChanged() {
        refreshCraftWalk();
        missingMaterialsButton()?.recountMaterialsList?.(BILL_OWNER);
    },

    /** Whether something started from the plan goes on, which a closed window does not end */
    _inUse() {
        return isCraftWalkRunning() || missingMaterialsButton()?.openBillOwner?.() === BILL_OWNER;
    },

    /**
     * The saved targets and what is bought, for as long as something started now goes on: as this window holds them
     * at the time, or the last it held for this character.
     * @returns {{targets: () => Array<Object>, buys: () => Set<string>}}
     */
    _follow() {
        const who = this.owner;
        let last = { targets: [], record: null };
        const now = () => {
            if (this.owner === who && this.loadState === 'loaded') {
                last = { targets: this._targets(), record: this.record };
            }
            return last;
        };
        now();
        return {
            targets: () => now().targets,
            buys: () => boughtItems(now().record),
        };
    },

    async _load({ quiet = false } = {}) {
        const who = this.owner;
        const generation = this.generation;
        if (!quiet) this.loadState = 'loading';
        let record = null;
        try {
            record = await loadCraftTargets(who);
            await ensureReservationsLoaded();
        } catch (error) {
            console.error('[CraftPlanner] Loading failed:', error);
        }
        if (generation !== this.generation || who !== dataManager.getCurrentCharacterId()) return;
        if (record === null) {
            // A reread that fails keeps the list already on screen
            if (quiet) return;
            this.loadState = 'unreadable';
        } else {
            if (quiet && JSON.stringify(record) === JSON.stringify(this.record)) return;
            this.record = record;
            this.loadState = 'loaded';
            this._planChanged();
        }
        // A reread changes the lists alone, which waits for a hidden tab and for a press to end
        if (quiet) this._touch(0);
        else this.panel?.render();
        if (this.reread) {
            this.reread = false;
            if (this.loadState === 'loaded') this._load({ quiet: true });
        }
    },

    /**
     * Save one edit, along with any target whose save failed before
     * @returns {Promise<boolean>} Whether it was saved, and its character is still the one shown
     */
    async _change(edit, added = null) {
        const who = this.owner;
        const generation = this.generation;
        const unsaved = this._unsaved(who);
        const carried = [...unsaved.values()];
        const record = await changeCraftTargets(who, ...carried.map(addTarget), edit);
        // Settled before the character check: a save that failed must not lose its target to a switch
        if (record) for (const target of carried) unsaved.delete(target.id);
        else if (added) unsaved.set(added.id, added);
        if (generation !== this.generation || who !== dataManager.getCurrentCharacterId()) return false;
        this.cheapest = null;
        if (record) {
            this.record = record;
            this.message = null;
        } else {
            this.message = added
                ? 'Not saved: storage could not be written. The target stays here until this page closes.'
                : 'Not saved: storage could not be written. Nothing was changed.';
        }
        // Whether or not it was saved: a target not saved yet carries its own edits
        this._planChanged();
        this._render();
        return Boolean(record);
    },

    /**
     * A "Plan" button on a game page: open the window on a target for what is there, adding one unless it is saved
     * already.
     * @param {Object} ask - `{type: 'item', itemHrid, count}`, `{type: 'house', roomHrid, targetLevel}` or
     *   `{type: 'shrine', buffHrid, targetLevel}`
     */
    async planTarget(ask) {
        if (!this.panel) return;
        const who = dataManager.getCurrentCharacterId();
        // What is held now, before anything is waited for
        const inventory = ask.type === 'item' ? dataManager.getInventory() : null;
        const fields = inventory
            ? { ...ask, mode: 'more', start: unenhancedHeld(inventory, { worn: true }).get(ask.itemHrid) || 0 }
            : { ...ask };
        this.notice = null;
        this.panel.show();
        this.panel.expand();
        this.panel.render();
        clampPanelToViewport(this.panel.panel);
        const generation = this.generation;
        const stale = () => generation !== this.generation || who !== dataManager.getCurrentCharacterId();
        await this.loading;
        if (stale() || this.loadState !== 'loaded') return;

        const met = this._metIds(ask);
        const saved = () => this._targets().find((target) => asksSame(target, ask, met));
        const key = `${who}|${ask.type}|${ask.itemHrid || `${ask.roomHrid || ask.buffHrid}:${ask.targetLevel}`}`;
        let addedId = null;
        if (!saved()) {
            if (this.adding.has(key)) return;
            if (ask.type === 'item' && !inventory) {
                this.message = 'Your bag is not loaded yet. Try again in a moment.';
                this.panel.render();
                return;
            }
            const blocked = ask.type === 'shrine' && shrineBlock(ask.buffHrid);
            if (blocked) {
                this.message = blocked;
                this.panel.render();
                return;
            }
            const release = this._claim(key);
            try {
                if (ask.type === 'shrine') fields.pays = await this._shrinePays(ask, who);
                const target = newTarget(fields);
                // The press was this character's, so the target is saved for them whoever is shown by now
                if (stale()) {
                    await this._saveFor(who, target, addTargetOnce(target));
                    return;
                }
                addedId = target.id;
                await this._change(addTargetOnce(target, met), target);
            } finally {
                release();
            }
            if (stale()) return;
        }
        const found = saved();
        this.shownId = found?.id || null;
        // Its count or level is left as it was, which the press would otherwise not show
        if (found && found.id !== addedId) {
            const paused = found.pause?.on ? ' It is paused: tick it to count it again.' : '';
            this.notice = `Already planned: ${this._askText(found)}. To change it, edit the number in its row.${paused}`;
        }
        this.targetsOpen = true;
        this.panel.render();
        this.panel.panel
            ?.querySelector(`[data-craft-target="${this.shownId}"]`)
            ?.scrollIntoView?.({ block: 'nearest' });
    },

    /**
     * Whether this character's targets are loaded, for a caller that has no window open. Asks for them when not.
     * @returns {boolean}
     */
    _ready() {
        const who = dataManager.getCurrentCharacterId();
        if (!this.panel || !who || !dataManager.getInitClientData()) return false;
        if (who !== this.owner) {
            this._reset();
            this.owner = who;
            this.panel.render();
        }
        if (this.loadState === 'none') this.loading = this._load();
        return this.loadState === 'loaded';
    },

    /**
     * Save "count more" of an item as a "Plan" press does, without bringing up the window.
     * @param {string} itemHrid
     * @param {number} count
     * @returns {Promise<{id: string, added: boolean, count: number}|null>} `added` false: saved already, and left as
     *   it is. Null when nothing was saved
     */
    async planItem(itemHrid, count) {
        const who = dataManager.getCurrentCharacterId();
        const inventory = dataManager.getInventory();
        if (!this.panel || !who || !inventory || !asksFor(itemHrid, count)) return null;
        const key = `${who}|item|${itemHrid}`;
        if (this.pendingItems.has(key)) return this.pendingItems.get(key);
        // What is held now, before anything is waited for
        const start = unenhancedHeld(inventory, { worn: true }).get(itemHrid) || 0;
        return this._savePending(who, key, { type: 'item', itemHrid, count, mode: 'more', start });
    },

    async _savePending(who, key, fields) {
        const saving = this._saveItem(who, key, fields);
        this.pendingItems.set(key, saving);
        try {
            return await saving;
        } catch (error) {
            console.error('[CraftPlanner] The target could not be saved:', error);
            return null;
        } finally {
            this.pendingItems.delete(key);
        }
    },

    /**
     * Keep in stock `short` more of an item than is held now: a "have" target, which asks again once they are used.
     * No target is added beside an open one of the item. Its only open "have" is raised to the new number, never
     * lowered; anything else is left as it is.
     * @param {string} itemHrid
     * @param {number} short
     * @returns {Promise<{added: boolean, raised: boolean, covers: boolean, paused: boolean}|{unmade: true}|null>}
     *   `covers` false: the target saved already asks for fewer. `unmade`: nothing crafts or gathers the item. Null when nothing was saved
     */
    async planStock(itemHrid, short) {
        const who = dataManager.getCurrentCharacterId();
        const inventory = dataManager.getInventory();
        if (!this.panel || !who || !inventory || !asksFor(itemHrid, short)) return null;
        const key = `${who}|item|${itemHrid}`;
        // What is held now, before anything is waited for
        const count = (unenhancedHeld(inventory, { worn: true }).get(itemHrid) || 0) + short;
        try {
            const state = readCraftPlanState();
            if (!state) return null;
            if (wayToGet(state, itemHrid).kind === 'other') return { unmade: true };
        } catch (error) {
            console.error('[CraftPlanner] How the item is made could not be worked out:', error);
            return null;
        }
        // Another press is saving this item
        if (this.pendingItems.has(key)) return null;
        try {
            return await this._keepStock(who, key, itemHrid, short, count);
        } catch (error) {
            console.error('[CraftPlanner] The target could not be saved:', error);
            return null;
        }
    },

    async _keepStock(who, key, itemHrid, short, count) {
        this._ready();
        const generation = this.generation;
        const stale = () => generation !== this.generation || who !== dataManager.getCurrentCharacterId();
        await this.loading;
        await this.adding.get(key);
        if (stale() || this.loadState !== 'loaded') return null;

        const buys = boughtItems(this.record);
        const judge = (targets) => {
            const plan = buildCraftPlan(targets, undefined, { buys });
            if (!plan.ready) throw new Error('The plan could not be worked out');
            return new Map(plan.targets.map((entry) => [targets[entry.index].id, entry]));
        };
        const unsaved = this._unsaved(who);
        const carried = [...unsaved.values()];
        const release = this._claim(key);
        let outcome;
        try {
            const target = newTarget({ type: 'item', itemHrid, count, mode: 'have' });
            outcome = await keepStockTarget(who, target, judge, carried.map(addTarget));
        } finally {
            release();
        }
        if (!outcome) return null;
        for (const target of carried) unsaved.delete(target.id);
        const { entry, added, raised, left, record } = outcome;
        if (!stale()) {
            this.record = record;
            if (added || raised) this.cheapest = null;
            this._planChanged();
            this._render();
        }
        const enough = entry.mode === 'more' ? (left ?? entry.count) >= short : entry.count >= count;
        return { added, raised, covers: added || raised || enough, paused: Boolean(entry.pause?.on) };
    },

    /**
     * Bring up the window with its targets listed
     * @param {string} [line] - The caller's result, shown at the top until the window closes
     */
    open(line = null) {
        if (!this.panel) return;
        this._ready();
        this.openLine = line;
        this.targetsOpen = true;
        this.panel.show();
        this.panel.expand();
        this.panel.render();
        clampPanelToViewport(this.panel.panel);
    },

    async _saveItem(who, key, fields) {
        this._ready();
        const generation = this.generation;
        const stale = () => generation !== this.generation || who !== dataManager.getCurrentCharacterId();
        await this.loading;
        // A "Plan" press is saving the same: its target is the answer
        await this.adding.get(key);
        if (stale() || this.loadState !== 'loaded') return null;

        const met = this._metIds(fields);
        const saved = () => this._targets().find((target) => asksSame(target, fields, met));
        const answer = (target, added) => ({ id: target.id, added, count: target.count });
        // Read in the write itself: another tab may have saved the same meanwhile, and whoever is shown may change
        let kept = null;
        const addOnce = (record) => {
            addTargetOnce(target, met)(record);
            kept = Object.values(record.targets).find((entry) => asksSame(entry, target, met));
        };
        const found = saved();
        if (found && !found.unsaved) return answer(found, false);
        // One a "Plan" press could not write is on screen only: written now, if storage takes it
        if (found) {
            await this._change(() => {});
            return this._unsaved(who).has(found.id) ? null : answer(found, true);
        }
        const target = newTarget(fields);
        const release = this._claim(key);
        try {
            await this._change(addOnce, target);
        } finally {
            release();
        }
        // Answered as not saved, so it is not kept to be written later either
        if (this._unsaved(who).delete(target.id)) {
            this.message = null;
            this._render();
            return null;
        }
        // Saved for the character who pressed, whoever is shown by now
        return kept ? answer(kept, kept.id === target.id) : null;
    },

    /**
     * The saved targets of some ids, as they stand. Gone ids are left out.
     * @param {string[]} ids
     * @returns {Array<{id: string, itemHrid: string|null, count: number|null, done: boolean, paused: boolean}>|null}
     *   Null while the targets are not loaded
     */
    targetsState(ids) {
        return this._answer(() => this._targetsState(ids), null);
    },

    /** A call from outside is never thrown at: its caller gets the "no answer" one */
    _answer(work, otherwise) {
        try {
            return work();
        } catch (error) {
            console.error('[CraftPlanner] A call from outside failed:', error);
            return otherwise;
        }
    },

    _targetsState(ids) {
        if (!this._ready()) return null;
        const targets = this._targets();
        const plan = buildCraftPlan(targets, undefined, { buys: boughtItems(this.record) });
        if (!plan.ready) return null;
        const done = new Set(plan.targets.filter((entry) => entry.done).map((entry) => targets[entry.index].id));
        return targets
            .filter((target) => ids.includes(target.id))
            .map((target) => ({
                id: target.id,
                itemHrid: target.itemHrid ?? null,
                count: target.count ?? null,
                done: Boolean(target.doneAt) || done.has(target.id),
                paused: Boolean(target.pause?.on),
            }));
    },

    /** Walk only these saved targets */
    walkTargets(ids, options) {
        return this._answer(() => this._walkTargets(ids, options), { started: false, why: 'not-loaded' });
    },

    _walkTargets(ids, options) {
        const refused = this._walkRefusal();
        if (refused) return refused;
        const follow = this._follow();
        const wanted = new Set(ids);
        const targets = () =>
            follow.targets().filter((target) => wanted.has(target.id) && !target.pause?.on && !target.doneAt);
        return this._walkFor(targets, follow.buys, options);
    },

    /** Walk one craft and its parts, with a target that is never saved */
    walkItem(itemHrid, count, options) {
        return this._answer(() => this._walkItem(itemHrid, count, options), { started: false, why: 'not-loaded' });
    },

    _walkItem(itemHrid, count, options) {
        const refused = this._walkRefusal();
        if (refused) return refused;
        const target = passingTarget(itemHrid, count);
        if (!target) return { started: false, why: 'nothing' };
        return this._walkFor(() => [target], this._follow().buys, options);
    },

    _walkRefusal() {
        if (!this.panel) return { started: false, why: 'off' };
        if (!this._ready()) return { started: false, why: 'not-loaded' };
        // A walk already running is the player's: it is never replaced from outside
        if (craftingPlanWalk.active) return { started: false, why: 'busy' };
        return dataManager.getInventory() ? null : { started: false, why: 'not-loaded' };
    },

    _walkFor(targets, buys, { onEnd } = {}) {
        if (!walkSteps(targets(), [], null, buys()).length) return { started: false, why: 'nothing' };
        if (!startCraftWalk(targets, buys, { onEnd })) return { started: false, why: 'busy' };
        // The walk is running whatever becomes of the window
        this._answer(() => this._makeWayForWalk(this.owner), null);
        return { started: true, why: null };
    },

    /**
     * What a walk of one craft would do now. Changes nothing.
     * @returns {{steps: number, buy: Array<{itemHrid: string, short: number}>,
     *   why: 'level'|'endless'|'queued'|null}|null} `steps`: how many the walk could queue now. `buy`: what it is short
     *   of and cannot gather or make. `why` there is no step, where the plan says: a level too low, an endless row in
     *   front, or everything queued already. Null while not loaded
     */
    previewItem(itemHrid, count) {
        return this._answer(() => this._previewItem(itemHrid, count), null);
    },

    _previewItem(itemHrid, count) {
        if (!this._ready()) return null;
        const target = passingTarget(itemHrid, count);
        if (!target) return null;
        const buys = boughtItems(this.record);
        const plan = buildCraftPlan([target], undefined, { buys });
        if (!plan.ready) return null;
        const steps = walkSteps([target], [], null, buys).length;
        const rows = [...plan.steps, ...plan.gather];
        let why = null;
        if (!steps) {
            if (rows.some((row) => row.level)) why = 'level';
            else if (plan.steps.some((row) => row.behind)) why = 'endless';
            else if (!plan.steps.length && plan.targets[0]?.covered) why = 'queued';
        }
        return {
            steps,
            why,
            buy: [...plan.buy, ...plan.other]
                .filter((row) => row.short > 0 && row.itemHrid !== '/items/coin')
                .map(({ itemHrid: hrid, short }) => ({ itemHrid: hrid, short })),
        };
    },

    /**
     * What a new shrine target pays with: the shrine planner's token choices, and items the player can get. The items
     * are read at the press, before anything is waited for; a read that fails leaves the colors for the player.
     */
    async _shrinePays({ buffHrid, targetLevel }, who) {
        let pays = {};
        let colors = [];
        try {
            const buff = dataManager.getInitClientData().guildBuffDetailMap[buffHrid];
            colors = [...(shrineCosts(buff, shrineLevel(buffHrid) || 0, targetLevel).credits?.keys() || [])];
            const state = readCraftPlanState();
            if (state) pays = defaultShrinePays(state, buffHrid, targetLevel);
        } catch (error) {
            console.error('[CraftPlanner] What pays for the shrine could not be worked out:', error);
        }
        try {
            const tokens = (await shrinePlanner()?.tokenPicks?.(colors)) || [];
            // After a switch the plan read is another character's
            if (who === dataManager.getCurrentCharacterId()) for (const color of tokens) pays[color] = TOKEN_PICK;
        } catch (error) {
            console.error('[CraftPlanner] The saved shrine plan could not be read:', error);
        }
        return pays;
    },

    /** Save a new target for a character that is no longer the one on screen */
    async _saveFor(who, target, edit) {
        if (!(await changeCraftTargets(who, edit))) this._unsaved(who).set(target.id, target);
    },

    /** Save a change to one target; a target not saved yet keeps it with itself */
    _editTarget(id, changed, edit) {
        const unsaved = this._unsaved(this.owner);
        if (unsaved.has(id)) unsaved.set(id, changed(unsaved.get(id)));
        this._change(edit);
    },

    _pick(id, creditHrid, pick) {
        this._editTarget(id, (target) => withPick(target, creditHrid, pick), setPick(id, creditHrid, pick));
    },

    /**
     * Mark a target as being saved, for a second press to see or wait for.
     * @returns {() => void} Says the save is over
     */
    _claim(key) {
        let over;
        this.adding.set(key, new Promise((resolve) => (over = resolve)));
        return () => {
            this.adding.delete(key);
            over();
        };
    },

    /** Saved "more" targets of the item that are met, whether or not they are marked yet */
    _metIds(ask) {
        if (ask.type !== 'item') return new Set();
        const targets = this._targets();
        try {
            const plan = buildCraftPlan(targets, undefined, { buys: boughtItems(this.record) });
            return new Set(plan.targets.filter((entry) => entry.done).map((entry) => targets[entry.index].id));
        } catch (error) {
            console.error('[CraftPlanner] The plan could not be worked out:', error);
            return new Set();
        }
    },

    _askText(target) {
        const name = targetName(target);
        if (target.type === 'item') {
            return `${name}, ${target.mode === 'have' ? `have ${amount(target.count)}` : `${amount(target.count)} more`}`;
        }
        if (target.type === 'shrine') return `${name}, level ${target.targetLevel}`;
        return `${name} level ${target.targetLevel}`;
    },

    /** The walk button's press: walk what the saved targets can queue now */
    _startWalk() {
        const who = dataManager.getCurrentCharacterId();
        if (who !== this.owner) return;
        const { targets, buys } = this._follow();
        if (!startCraftWalk(targets, buys)) {
            this._touch(0);
            return;
        }
        this._makeWayForWalk(who);
    },

    _makeWayForWalk(who) {
        // A phone's window is hidden for the walk, and a phone has no key to call it back. A closed one stays closed
        if (isMobileMode() && this.panel?.isOpen()) this.hidForWalk = who;
        this._showActionWindow();
    },

    /** The walk is over: put back the window it hid, unless the player or a character change has moved on */
    _reopenAfterWalk() {
        const who = this.hidForWalk;
        if (!who || craftingPlanWalk.active) return;
        this.hidForWalk = null;
        if (!this.panel || who !== dataManager.getCurrentCharacterId()) return;
        this.panel.show({ remember: false });
        this.panel.render();
        clampPanelToViewport(this.panel.panel);
    },

    /**
     * The Best zone box's Fight opened the game's window: make way as for a Go.
     * @param {string} message - What the box had still to say; may be empty
     * @returns {boolean} True when the bar shows it, somewhere the player can read it
     */
    _fightFromBox(message) {
        this._showActionWindow();
        const node = this.panel?.panel;
        const modal = actionWindow();
        const readable = node && modal && this.panel.isOpen() && !this.panel.isMinimized() && !overlaps(node, modal);
        if (!message || !readable) return false;
        this.fightHint = message;
        this.panel.render();
        return true;
    },

    /** Keep this window from covering the action window a Go or a walk step opens */
    _showActionWindow() {
        // A phone's window covers the whole screen
        if (isMobileMode()) {
            this.panel?.hide({ remember: false });
            return;
        }
        this._endMakingWay();
        const since = Date.now();
        const low = String(config.Z_HUD);
        /** The window and walk step last made way for, so a press that brings this window back is not undone */
        let done = null;
        let seen = false;
        const look = () => {
            const node = this.panel?.panel;
            if (!node?.isConnected) {
                this._endMakingWay();
                return;
            }
            const walking = isCraftWalkRunning();
            const modal = actionWindow();
            if (!modal) {
                if (done) this._comeBack();
                done = null;
                if (!walking && (seen || Date.now() - since > WINDOW_WAIT_MS)) this._endMakingWay();
                return;
            }
            seen = true;
            const step = walking ? craftingPlanWalk.index : 0;
            if (done?.modal === modal && done.step === step) return;
            if (!overlaps(node, modal)) return;
            done = { modal, step };
            // Under the game's own window; neither moved nor closed
            node.style.zIndex = low;
        };
        this.aside = setInterval(look, LOOK_MS);
        look();
    },

    /** Back among the floating panels, unless a press has already brought the window back */
    _comeBack() {
        const node = this.panel?.panel;
        if (node && node.style.zIndex === String(config.Z_HUD)) bringPanelToFront(node);
    },

    _endMakingWay() {
        // What Best zone said belongs to the window that has now gone
        if (this.fightHint) {
            this.fightHint = '';
            this.panel?.render();
        }
        if (!this.aside) return;
        clearInterval(this.aside);
        this.aside = null;
        this._comeBack();
    },

    /** The bottom bar: the walk button, or why there is nothing to walk */
    _buildWalkBar(plan, targets, buys) {
        const steps = walkSteps(targets, [], plan, buys);
        const count = steps.length;
        const gathers = steps.filter((step) => step.gather).length;
        const bar = el('div', {
            display: 'flex',
            position: 'sticky',
            bottom: '0',
            flexWrap: 'wrap',
            paddingTop: '4px',
            background: GAME_FRAME.background,
        });
        if (plan.blockedLine) {
            bar.appendChild(el('div', { flex: '1 1 100%', color: '#fbbf24' }, `⚠ ${plan.blockedLine}`));
        }
        // A phone: the list ends with room above the bar, and the body's own padding under it shows no list text
        if (isMobileMode()) Object.assign(bar.style, { marginTop: '6px', bottom: '-8px', paddingBottom: '8px' });
        let label = `▶ Walk what can start (${count})`;
        if (gathers) label = `▶ Walk gathering${count > gathers ? ' and crafts' : ''} (${count})`;
        const short = plan.steps.length || plan.gather.some((row) => row.short > 0);
        if (!count) label = short ? 'Nothing can start yet' : 'Nothing to craft';
        if (this.fightHint) bar.appendChild(el('div', { flex: '1 1 100%', color: '#fbbf24' }, this.fightHint));
        const walk = button(label, () => this._startWalk(), {
            variant: count ? 'primary' : 'quiet',
            key: 'walk',
            title: gathers ? 'One press queues one action: gathering first, then crafts' : '',
        });
        walk.style.flex = '1 1 auto';
        walk.disabled = !count;
        if (!count) walk.style.opacity = '0.5';
        bar.appendChild(walk);
        return bar;
    },

    _lows(characterId) {
        if (!this.lows.has(characterId)) this.lows.set(characterId, new Map());
        return this.lows.get(characterId);
    },

    _unsaved(characterId) {
        if (!this.unsavedBy.has(characterId)) this.unsavedBy.set(characterId, new Map());
        return this.unsavedBy.get(characterId);
    },

    _targets() {
        // A write that answered failure can still land: what the record holds is saved
        const unsaved = [...this._unsaved(this.owner).values()]
            .filter((target) => !this.record?.targets[target.id])
            .map((target) => ({ ...target, unsaved: true }));
        const lows = this._lows(this.owner);
        const saved = shownTargets(this.record).map((target) => {
            const low = lows.get(target.id);
            const lower = low && low.startAt === target.startAt && target.start > low.start;
            return lower ? { ...target, start: low.start } : target;
        });
        return [...saved, ...unsaved];
    },

    _draw(body, panel) {
        if (hasCoarsePointer() || isMobileMode()) {
            for (const node of panel?.firstElementChild?.querySelectorAll('button') || []) {
                Object.assign(node.style, { minWidth: '32px', minHeight: '32px' });
            }
        }
        this.planEl = null;
        if (this.spriteUrl === undefined) this._loadSprite();
        const who = dataManager.getCurrentCharacterId();
        if (!who || !dataManager.getInitClientData()) {
            body.appendChild(panelNote('Waiting for game data...'));
            return;
        }
        if (who !== this.owner) {
            this._reset();
            this.owner = who;
        }
        if (this.openLine) body.appendChild(panelNote(this.openLine));
        if (this.loadState === 'none') this.loading = this._load();
        if (this.loadState === 'loading') {
            body.appendChild(panelNote('Loading your targets...'));
            return;
        }
        if (this.loadState === 'unreadable') {
            body.appendChild(panelNote('Your saved targets could not be read. Nothing was changed.'));
            body.appendChild(
                button('Try again', () => {
                    this.loadState = 'none';
                    this.panel?.render();
                })
            );
            return;
        }

        this.full = false;
        if (!isMobileMode() || this.addOpen) body.appendChild(this._buildForm());
        else {
            body.appendChild(
                button(
                    '+ Add target',
                    () => {
                        this.addOpen = true;
                        this.panel?.render();
                    },
                    { variant: 'primary' }
                )
            );
        }
        if (this.message) {
            const note = panelNote(this.message);
            note.style.color = '#f87171';
            body.appendChild(note);
        }
        if (this.notice) {
            const note = panelNote(this.notice);
            note.dataset.craftNotice = 'true';
            body.appendChild(note);
        }
        this.planEl = this._buildPlan();
        body.appendChild(this.planEl);
    },

    _buildForm() {
        const form = this.form;
        const gameData = dataManager.getInitClientData();
        const box = el('div', { display: 'flex', flexDirection: 'column', gap: '4px', flex: '0 0 auto' });
        const row = el('div', { display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' });
        const suggestions = el('div', { display: 'flex', flexDirection: 'column', gap: '2px' });
        suggestions.dataset.craftSuggestions = 'true';
        const problem = el('div', { color: QUIET });
        // A redraw under a press on one of these buttons would swallow it
        box.addEventListener('pointerdown', (event) => {
            if (event.target.closest('button')) this.pressing = true;
        });

        const kind = field('select', 'kind');
        kind.append(option('Item', 'item'), option('House room', 'house'), option('Shrine', 'shrine'));
        kind.value = form.kind;
        kind.addEventListener('change', () => {
            form.kind = kind.value;
            this.panel?.render();
        });
        row.appendChild(kind);

        const submit = async () => {
            const fields = this._readForm();
            if (typeof fields === 'string') {
                problem.textContent = fields;
                return;
            }
            this.form = { ...emptyForm(), kind: form.kind, roomHrid: form.roomHrid, buffHrid: form.buffHrid };
            this.addOpen = false;
            // A shrine target's picks are its rows: a phone's folded list would hide them
            if (fields.type === 'shrine') this.targetsOpen = true;
            this.panel?.render();
            const who = this.owner;
            const generation = this.generation;
            if (fields.type === 'shrine') fields.pays = await this._shrinePays(fields, who);
            const target = newTarget(fields);
            if (generation !== this.generation || who !== dataManager.getCurrentCharacterId()) {
                this._saveFor(who, target, addTarget(target));
                return;
            }
            this._change(addTarget(target), target);
        };
        const number = (key, value, onInput) => {
            const input = field('input', key, { width: '48px' });
            input.type = 'number';
            input.min = '1';
            input.value = value;
            input.addEventListener('input', () => onInput(input.value));
            input.addEventListener('keydown', (event) => event.key === 'Enter' && submit());
            return input;
        };

        if (form.kind === 'item') {
            const search = field('input', 'search', { flex: '1 1 100px' });
            search.type = 'text';
            search.placeholder = 'search items';
            search.value = form.text;
            const suggest = () => this._suggest(suggestions, search);
            search.addEventListener('input', () => {
                form.text = search.value;
                form.itemHrid = null;
                problem.textContent = '';
                suggest();
            });
            search.addEventListener('keydown', (event) => event.key === 'Enter' && submit());
            suggest();
            const count = number('count', form.count, (value) => (form.count = value));
            count.title = 'How many';
            row.append(search, el('span', { color: QUIET }, 'x'), count, this._modeSwitch());
        } else if (form.kind === 'shrine') {
            const buffs = Object.entries(gameData.guildBuffDetailMap || {}).sort((a, b) =>
                shrineName(a[1]).localeCompare(shrineName(b[1]))
            );
            const shrine = field('select', 'shrine', { flex: '1 1 140px' });
            for (const [hrid, buff] of buffs) shrine.append(option(shrineName(buff), hrid));
            if (!form.buffHrid) form.buffHrid = buffs[0]?.[0] || '';
            shrine.value = form.buffHrid;
            const next = () => (shrineLevel(form.buffHrid) || 0) + 1;
            const level = number('level', form.level || String(next()), (value) => (form.level = value));
            level.title = 'Target level';
            shrine.addEventListener('change', () => {
                form.buffHrid = shrine.value;
                form.level = '';
                level.value = String(next());
            });
            row.append(shrine, el('span', { color: QUIET }, 'level'), level);
        } else {
            const rooms = Object.entries(gameData.houseRoomDetailMap || {}).sort((a, b) =>
                a[1].name.localeCompare(b[1].name)
            );
            const room = field('select', 'room', { flex: '1 1 140px' });
            for (const [hrid, detail] of rooms) room.append(option(detail.name, hrid));
            if (!form.roomHrid) form.roomHrid = rooms[0]?.[0] || '';
            room.value = form.roomHrid;
            const next = () => (dataManager.getHouseRoomLevel(form.roomHrid) || 0) + 1;
            const level = number('level', form.level || String(next()), (value) => (form.level = value));
            level.title = 'Target level';
            room.addEventListener('change', () => {
                form.roomHrid = room.value;
                form.level = '';
                level.value = String(next());
            });
            row.append(room, el('span', { color: QUIET }, 'level'), level);
        }
        row.appendChild(button('Add', submit, { variant: 'primary', key: 'add' }));
        box.append(row, suggestions, problem);
        return box;
    },

    /** "more" (on top of what is held now) or "have" (counting what is held) */
    _modeSwitch() {
        const group = el('span', { display: 'inline-flex', gap: '2px' });
        group.setAttribute('role', 'group');
        const picks = ['more', 'have'].map((mode) => {
            const pick = button(
                mode,
                () => {
                    this.mode = mode;
                    show();
                },
                {
                    key: `mode-${mode}`,
                    title: mode === 'more' ? 'This many on top of what you hold now' : 'Count what you already hold',
                }
            );
            pick.dataset.panelControl = `craft-mode-${mode}`;
            group.appendChild(pick);
            return [mode, pick];
        });
        const show = () => {
            for (const [mode, pick] of picks) {
                setButtonVariant(pick, mode === this.mode ? 'primary' : 'quiet');
                pick.setAttribute('aria-pressed', String(mode === this.mode));
            }
        };
        show();
        return group;
    },

    /** The item names matching what is typed, as buttons under the search box */
    _suggest(box, search) {
        box.replaceChildren();
        const text = this.form.text.trim().toLowerCase();
        if (!text || this.form.itemHrid) return;
        const items = itemsNamed(text)
            .sort(
                (a, b) =>
                    b[1].name.toLowerCase().startsWith(text) - a[1].name.toLowerCase().startsWith(text) ||
                    a[1].name.localeCompare(b[1].name)
            )
            .slice(0, SUGGESTIONS);
        if (!items.length) box.appendChild(panelNote('No item by that name.'));
        for (const [hrid, item] of items) {
            const pick = button(item.name, () => {
                this.form.itemHrid = hrid;
                this.form.text = item.name;
                search.value = item.name;
                box.replaceChildren();
            });
            pick.style.textAlign = 'left';
            box.appendChild(pick);
        }
    },

    /** @returns {Object|string} The target the form describes, or what is wrong with it */
    _readForm() {
        const form = this.form;
        const gameData = dataManager.getInitClientData();
        if (form.kind === 'item') {
            const text = form.text.trim().toLowerCase();
            let itemHrid =
                form.itemHrid ||
                Object.keys(gameData.itemDetailMap).find(
                    (hrid) => gameData.itemDetailMap[hrid].name.toLowerCase() === text
                );
            // Part of a name is enough when only one item has it
            const named = !itemHrid && text ? itemsNamed(text) : [];
            if (named.length === 1) itemHrid = named[0][0];
            const count = Math.floor(Number(form.count));
            if (!itemHrid) return 'Pick an item from the list.';
            if (!(count >= 1)) return 'Enter a count of at least 1.';
            if (this.mode === 'have') return { type: 'item', itemHrid, count, mode: 'have' };
            const inventory = dataManager.getInventory();
            // The start cannot be filled in later: by then the bag may already hold what was asked for
            if (!inventory) return 'Your bag is not loaded yet. Try again in a moment.';
            return {
                type: 'item',
                itemHrid,
                count,
                mode: 'more',
                start: unenhancedHeld(inventory, { worn: true }).get(itemHrid) || 0,
            };
        }
        if (form.kind === 'shrine') {
            const buff = gameData.guildBuffDetailMap?.[form.buffHrid];
            if (!buff) return 'Pick a shrine.';
            const blocked = shrineBlock(form.buffHrid);
            if (blocked) return blocked;
            const current = shrineLevel(form.buffHrid);
            const most = shrineCap(gameData, buff);
            const targetLevel = Math.floor(Number(form.level || current + 1));
            if (current >= most) return `${shrineName(buff)} is already at its top level.`;
            if (!(targetLevel > current && targetLevel <= most)) return `Enter a level from ${current + 1} to ${most}.`;
            return { type: 'shrine', buffHrid: form.buffHrid, targetLevel };
        }
        const room = gameData.houseRoomDetailMap?.[form.roomHrid];
        const current = dataManager.getHouseRoomLevel(form.roomHrid) || 0;
        const most = Math.max(0, ...Object.keys(room?.upgradeCostsMap || {}).map(Number));
        const targetLevel = Math.floor(Number(form.level || current + 1));
        if (!room) return 'Pick a house room.';
        if (current >= most) return `${room.name} is already at its top level.`;
        if (!(targetLevel > current && targetLevel <= most)) return `Enter a level from ${current + 1} to ${most}.`;
        return { type: 'house', roomHrid: form.roomHrid, targetLevel };
    },

    _buildPlan() {
        const box = el('div', { display: 'flex', flexDirection: 'column', gap: '7px', flex: '0 0 auto' });
        this.lastBuilt = Date.now();
        this.builtVersion = dataManager.getBuffStateVersion?.();
        this.stale = false;
        box.addEventListener('pointerdown', () => (this.pressing = true));
        const targets = this._targets();
        if (!targets.length) {
            box.appendChild(panelNote('No targets yet. Add an item, house room or shrine above.'));
            return box;
        }
        let plan = null;
        let state = null;
        const buys = boughtItems(this.record);
        try {
            withSharedActionContexts(() => {
                state = readCraftPlanState();
                plan = buildCraftPlan(targets, state, { buys });
            });
        } catch (error) {
            console.error('[CraftPlanner] The plan could not be worked out:', error);
        }
        const time = plan?.ready && this._buildTime(targets, plan);
        if (time) box.appendChild(time);
        box.appendChild(this._buildTargets(targets, plan));
        if (!plan) box.appendChild(panelNote('The lists could not be worked out.'));
        else if (!plan.ready) box.appendChild(panelNote('Waiting for game data...'));
        else if (targets.every((target) => target.pause?.on)) {
            box.appendChild(panelNote('All targets are paused.'));
            if (!this.settleTimer) this._settle(targets, plan);
        } else {
            if (!cannotBuy()) box.appendChild(this._buildBuyBar(targets));
            this._buildLists(box, plan, this._judge(targets, state, plan, buys));
            box.appendChild(this._buildWalkBar(plan, targets, buys));
            // Not between two messages of one change: the wait for them to pause settles it
            if (!this.settleTimer) this._settle(targets, plan);
        }
        return box;
    },

    /** The gold rate that making is charged at; 0 while the player's time is not counted */
    _rate() {
        return countsTime(this.record) ? goldRate() : 0;
    },

    /** How to judge an opened item, or null while none is open or no price can be told */
    _judge(targets, state, plan, buys) {
        if (!this.opened.size || cannotBuy() || !marketAPI.isLoaded()) return null;
        try {
            return judgePlan(targets, state, plan, { rate: this._rate(), buys });
        } catch (error) {
            console.error('[CraftPlanner] What buying and making cost could not be worked out:', error);
            return null;
        }
    },

    /** "Set all cheapest", whether the player's time counts in it, and what the last press did */
    _buildBuyBar(targets) {
        const touch = hasCoarsePointer() || isMobileMode();
        const bar = el('div', { display: 'flex', flexWrap: 'wrap', gap: '4px 10px', alignItems: 'center' });
        const loaded = marketAPI.isLoaded();
        const set = button('Set all cheapest', () => this._setCheapest(targets), {
            key: 'cheapest',
            title: loaded
                ? 'Put each material on Buy or Make, whichever costs less now'
                : 'Market prices are not loaded yet',
        });
        set.disabled = !loaded;
        if (!loaded) set.style.opacity = '0.5';
        const rate = goldRate();
        const label = el('label', {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            minHeight: touch ? '32px' : '16px',
        });
        const tick = el('input', touch ? { width: '18px', height: '18px' } : {});
        tick.type = 'checkbox';
        tick.dataset.craftKey = 'count-time';
        tick.disabled = !rate;
        tick.checked = Boolean(this._rate());
        tick.addEventListener('change', () => this._change(setCountTime(tick.checked)));
        const text = rate
            ? `count my time (${formatKMB(rate)}/h)`
            : 'count my time: set "Your gold rate (gold/hr)" in Toolasha\'s settings first';
        label.append(tick, el('span', rate ? {} : { color: QUIET }, text));
        bar.append(set, label);
        if (this.cheapest) {
            const note = el('div', { flex: '1 1 100%', color: QUIET }, this.cheapest);
            note.dataset.craftCheapest = 'true';
            bar.appendChild(note);
        }
        return bar;
    },

    async _setCheapest(targets) {
        if (this.owner !== dataManager.getCurrentCharacterId() || cannotBuy() || !marketAPI.isLoaded()) return;
        let done;
        try {
            const state = readCraftPlanState();
            if (!state) return;
            done = cheapestSwitches(targets, state, { rate: this._rate(), buys: boughtItems(this.record) });
        } catch (error) {
            console.error('[CraftPlanner] The cheapest sides could not be worked out:', error);
            this.message = 'The cheapest sides could not be worked out. Nothing was changed.';
            this._render();
            return;
        }
        if (done.changes.length && !(await this._change(setBuys(done.changes)))) return;
        const left = (count, why) => count && `${count} ${why} left as ${count === 1 ? 'it was' : 'they were'}`;
        const { buy, make, unpriced, unknown } = done;
        this.cheapest = buy + make + unpriced + unknown ? '' : 'Nothing here can be bought.';
        this.cheapest ||= [
            `${buy} on Buy`,
            `${make} on Make`,
            left(unpriced, 'without a price'),
            left(unknown, 'that could not be compared'),
        ]
            .filter(Boolean)
            .join(', ');
        this._render();
    },

    /** "Shop for these": the market list Missing Mats opens, on what is still short. Every purchase is the player's */
    async _shop() {
        const who = this.owner;
        const generation = this.generation;
        if (who !== dataManager.getCurrentCharacterId()) return;
        let opened = false;
        try {
            // What is short now: the rows on screen can be older than the bag the bill counts from
            const { targets, buys } = this._follow();
            const recount = () => {
                if (who !== dataManager.getCurrentCharacterId()) return null;
                const plan = buildCraftPlan(targets(), undefined, { buys: buys() });
                return plan.ready ? billLines(plan.buy) : null;
            };
            const lines = recount() || [];
            if (!lines.length) {
                this._touch(0);
                return;
            }
            // A phone's window covers the market
            if (isMobileMode()) this.panel?.hide({ remember: false });
            opened = Boolean(
                await missingMaterialsButton()?.openMaterialsList?.(lines, { ownerId: BILL_OWNER, recount })
            );
        } catch (error) {
            console.error('[CraftPlanner] The market list could not be opened:', error);
        }
        if (generation !== this.generation || who !== dataManager.getCurrentCharacterId()) return;
        if (opened) return;
        this.message = 'The market list could not be opened.';
        if (isMobileMode()) this.panel?.show();
        this._render();
    },

    /** Under an opened item: what buying and making cost, which is cheaper, and the switch */
    _buildSwitch(itemHrid, short, buying, judge) {
        const box = el('div', {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '4px',
            alignItems: 'center',
            paddingLeft: '22px',
        });
        box.dataset.craftSwitch = itemHrid;
        let text = 'prices are not loaded yet';
        if (!(short > 0)) text = 'nothing short';
        else if (marketAPI.isLoaded()) {
            text = 'the costs could not be worked out';
            try {
                if (judge) text = this._costText(judge(itemHrid));
            } catch (error) {
                console.error('[CraftPlanner] What an item costs could not be worked out:', error);
            }
        }
        box.appendChild(el('span', { flex: '1 1 160px', color: QUIET }, text));
        for (const [label, on] of [
            ['Make', false],
            ['Buy', true],
        ]) {
            const chosen = on === buying;
            const pick = button(label, () => !chosen && this._change(setBuys([[itemHrid, on]])), {
                key: `${on ? 'buy' : 'make'}-${itemHrid}`,
                variant: chosen ? 'primary' : 'quiet',
            });
            pick.setAttribute('aria-pressed', String(chosen));
            box.appendChild(pick);
        }
        return box;
    },

    _costText({ side, why, way, price, estimated, units, seconds, materials, roughMaterials, ungathered }) {
        const time = seconds === null || way.levelUnknown ? 'time unknown' : duration(seconds);
        const coins = (sum, rough) => `${rough ? '⚠ about ' : ''}${formatKMB(sum)}`;
        const parts = [price === null ? 'no price' : `to buy: ${coins(price * units, estimated)}`];
        if (way.level) parts.push('your level is too low to make it');
        else if (way.kind === 'gather') parts.push(`gather: ${time}`);
        else if (way.kind === 'craft') {
            const cost =
                materials === null ? 'materials of unknown cost' : `${coins(materials, roughMaterials)} of materials`;
            parts.push(`make: ${time}${materials === 0 ? ', no coins' : ` + ${cost}`}`);
            if (ungathered) parts.push('what you gather costs no coins');
        } else if (way.shop) parts.push(`coin shop: ${formatKMB(way.shop * units)}`);
        const counted = this._rate() ? ' with your time counted' : '';
        const verdicts = {
            cheaper: `${{ craft: 'making', gather: 'gathering', other: 'the coin shop' }[way.kind]} is cheaper${counted}`,
            tie: `both cost the same${counted}`,
            free: 'gathering costs only time',
            unknown: 'cannot be compared',
            estimated: 'not compared: a price is only an estimate',
        };
        parts.push(side === 'buy' && why === 'cheaper' ? `buying is cheaper${counted}` : verdicts[why]);
        return parts.filter(Boolean).join(' · ');
    },

    /**
     * The total of the unqueued work and of what to buy, and what has no time or price.
     * @returns {HTMLElement|null} Null with nothing to say
     */
    _buildTime(targets, plan) {
        const time = plan.time;
        if (!time) return null;
        const gameData = dataManager.getInitClientData();
        const names = [
            ...time.uncounted.map((hrid) => gameData.itemDetailMap[hrid]?.name || hrid.split('/').pop()),
            ...plan.unknown.map((entry) => targetName(targets[entry.index])),
            ...plan.targets.flatMap((entry) =>
                (entry.shrine?.colors || [])
                    .filter((color) => !color.item)
                    .map((color) => `${creditColor(color.creditHrid)} credits`)
            ),
        ];
        const uncounted = [...new Set(names)];
        const parts = [
            ['gather', time.gather],
            ['craft', time.craft],
        ].filter(([, seconds]) => seconds !== null);
        const bill = this._buildBill(plan.buy || []);
        if (!parts.length && !uncounted.length && !time.queued && !bill) return null;
        const box = el('div', { display: 'flex', flexDirection: 'column', gap: '1px' });
        box.dataset.craftTime = 'true';
        const heads = el('div', { display: 'flex', flexWrap: 'wrap', gap: '2px 16px', fontWeight: '600' });
        if (parts.length || time.queued || bill) box.appendChild(heads);
        // Queued work still has to run, whether or not anything else can be timed
        if (!parts.length && time.queued) heads.appendChild(el('span', {}, 'TIME LEFT: only what is queued'));
        if (parts.length) {
            const total = parts.reduce((sum, [, seconds]) => sum + seconds, 0);
            const queued = time.queued ? ' + what is queued' : '';
            heads.appendChild(el('span', {}, `TIME LEFT: ${duration(total)}${queued}`));
            const split = parts.map(([label, seconds]) => `${label} ${duration(seconds)}`).join(' · ');
            box.appendChild(el('div', { color: QUIET }, split));
        }
        if (uncounted.length) {
            const more = uncounted.length - NAMED_UNCOUNTED;
            const shown = uncounted.slice(0, NAMED_UNCOUNTED).join(', ');
            box.appendChild(el('div', { color: QUIET }, `not counted: ${shown}${more > 0 ? `, +${more} more` : ''}`));
        }
        if (bill?.estimated) {
            const named = `estimated from the game's item value, no listing: ${bill.estimated}`;
            const total = el('button', {
                padding: '0',
                border: 'none',
                background: 'none',
                color: 'inherit',
                font: 'inherit',
                cursor: 'pointer',
                minHeight: hasCoarsePointer() || isMobileMode() ? '32px' : '16px',
            });
            total.type = 'button';
            total.textContent = `TO BUY: ${bill.text}`;
            // Hover names them; a tap has no hover, and shows the line
            total.title = named;
            total.dataset.craftKey = 'estimated';
            total.setAttribute('aria-expanded', String(this.estimatesOpen));
            total.addEventListener('click', () => {
                this.estimatesOpen = !this.estimatesOpen;
                this._redrawPlan();
            });
            heads.appendChild(total);
            if (this.estimatesOpen) box.appendChild(el('div', { color: QUIET }, named));
        } else if (bill) heads.appendChild(el('span', {}, `TO BUY: ${bill.text}`));
        if (bill?.unpriced) box.appendChild(el('div', { color: QUIET }, `not priced: ${bill.unpriced}`));
        return box;
    },

    /**
     * What the bought items cost and the names of those with no price
     * @returns {{text: string, unpriced?: string, estimated?: string}|null} Null with nothing short on Buy
     */
    _buildBill(rows) {
        if (!rows.some((row) => row.short > 0)) return null;
        if (!marketAPI.isLoaded()) return { text: 'prices are not loaded yet' };
        const { total, unpriced, estimated, short } = buyTotal(rows);
        const names = (hrids) => hrids.map((itemHrid) => targetName({ type: 'item', itemHrid })).join(', ');
        if (unpriced.length === short) return { text: 'no price', unpriced: names(unpriced) };
        // Without the unpriced ones the sum is a floor, as Missing Mats shows it
        const floor = unpriced.length ? '≥ ' : '';
        return {
            text: `${estimated.length ? '⚠ about ' : ''}${floor}${formatKMB(total)}`,
            unpriced: names(unpriced),
            estimated: names(estimated),
        };
    },

    /**
     * A bag or listing change: look at the "more" targets once the changes pause, at most every few seconds. A listing
     * arrives as two messages, the bag's first, and between them the items are gone: each change starts the wait again.
     * A stream of changes that never pauses that long is given a shorter pause after a while.
     */
    _settleSoon() {
        const now = Date.now();
        if (!this.settleTimer) this.settleSince = now;
        clearTimeout(this.settleTimer);
        const quiet = now - this.settleSince < SETTLE_LONGEST_MS ? SETTLE_MS : SETTLE_BUSY_MS;
        const wait = Math.max(quiet, this.lastSettled + BAG_INTERVAL_MS - now);
        this.settleTimer = setTimeout(() => {
            this.settleTimer = null;
            this._settleFromBag();
        }, wait);
    },

    /**
     * Remember what the bag now says about the "more" targets, window or none: one met and then used up would
     * otherwise read as never made. Draws nothing. The targets are read once if they are not held yet.
     */
    async _settleFromBag() {
        const who = dataManager.getCurrentCharacterId();
        if (!this.panel || !who || !dataManager.getInitClientData()) return;
        try {
            if (who !== this.owner) {
                this._reset();
                this.owner = who;
            }
            this.lastSettled = Date.now();
            if (this.loadState === 'none') {
                this.loading = this._load();
                await this.loading;
                // Left for the window to try again, which says so
                if (this.loadState === 'unreadable') this.loadState = 'none';
            }
            if (who !== this.owner || this.loadState !== 'loaded') return;
            const targets = this._targets();
            if (!targets.some((target) => target.mode === 'more' && !target.doneAt && !target.unsaved)) return;
            const plan = buildCraftPlan(targets, undefined, { buys: boughtItems(this.record) });
            if (plan.ready) this._settle(targets, plan);
        } catch (error) {
            console.error('[CraftPlanner] The bag change could not be taken in:', error);
        }
    },

    /**
     * Take what a plan found about the "more" targets. A met one is saved at once; a lower start is kept here and
     * saved at most once a minute. A window being drawn does this, and {@link _settleFromBag} after a bag change,
     * which the drawing leaves it to.
     */
    _settle(targets, plan) {
        const who = this.owner;
        // Never one character's targets against another's bag
        if (who !== dataManager.getCurrentCharacterId()) return;
        const lows = this._lows(who);
        const marks = [];
        for (const entry of plan.targets) {
            const target = targets[entry.index];
            if (target.unsaved || target.doneAt) continue;
            if (entry.lower !== undefined && target.start > entry.lower) {
                lows.set(target.id, { start: entry.lower, startAt: target.startAt });
            }
            if (entry.reached !== undefined && !this.marking.has(target.id)) {
                marks.push([target.id, entry.reached, target.count]);
            }
        }
        const wait = this.lowSavedAt + LOW_SAVE_MS - Date.now();
        if (marks.length || (lows.size && wait <= 0)) this._flushLows(marks);
        else if (lows.size && !this.lowTimer) this.lowTimer = setTimeout(() => this._flushLows(), wait);
    },

    /**
     * Save the lower starts kept for the window's character, and any done marks, in one write. The write is asked for
     * before anything is awaited, so a closing page still makes it.
     * @param {Array<[string, number, number]>} [marks] - Target id, the count held that met it and the count it asked
     */
    async _flushLows(marks = []) {
        const who = this.owner;
        if (!who) return;
        const generation = this.generation;
        const lows = this._lows(who);
        const carried = [...lows];
        if (!carried.length && !marks.length) return;
        clearTimeout(this.lowTimer);
        this.lowTimer = null;
        if (carried.length) this.lowSavedAt = Date.now();
        for (const [id] of marks) this.marking.add(id);
        // The starts first: a done mark raises the others past them
        const record = await changeCraftTargets(
            who,
            ...carried.map(([id, low]) => lowerStart(id, low.start, low.startAt)),
            ...marks.map(([id, reached, count]) => markDone(id, reached, count))
        );
        for (const [id] of marks) this.marking.delete(id);
        // A failed write changes nothing: the lower starts stay here, and the next build marks again
        if (!record) return;
        for (const [id, low] of carried) if (lows.get(id) === low) lows.delete(id);
        if (generation !== this.generation) return;
        this.record = record;
        this._touch(0);
    },

    _buildTargets(targets, plan) {
        const gameData = dataManager.getInitClientData();
        const list = el('div', { display: 'flex', flexDirection: 'column', gap: '3px' });
        if (isMobileMode()) {
            // A folded list hides the pick a shrine target may be waiting for
            const unpaid = plan?.targets.some((entry) => entry.shrine?.colors.some((color) => !color.item));
            const count = `${targets.length} target${targets.length === 1 ? '' : 's'}`;
            const label = `${count}${unpaid ? ', pick what pays' : ''} ${this.targetsOpen ? '▾' : '▸'}`;
            list.appendChild(
                button(
                    label,
                    () => {
                        this.targetsOpen = !this.targetsOpen;
                        this._redrawPlan();
                    },
                    { key: 'fold' }
                )
            );
            if (!this.targetsOpen) return list;
        }
        targets.forEach((target, index) => {
            const row = el('div', { display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' });
            row.dataset.craftTarget = target.id;
            if (target.id === this.shownId) row.style.outline = `1px solid ${GAME_COLORS.text}`;
            const paused = Boolean(target.pause?.on);
            row.appendChild(this._tick(target));
            row.appendChild(el('span', { color: QUIET }, `${index + 1}.`));
            const done = plan?.targets[index]?.done ? '✓ ' : '';
            let before = `${done}${targetName(target)}, `;
            let after = '';
            if (target.type === 'item') {
                row.appendChild(this._icon(target.itemHrid));
                if (target.mode === 'have') before += 'have ';
                else after = ' more';
            } else if (target.type === 'shrine') {
                before += done ? 'level ' : `level ${shrineLevel(target.buffHrid) ?? '?'} to `;
            } else {
                const room = gameData.houseRoomDetailMap?.[target.roomHrid];
                row.appendChild(this._icon(room?.skillHrid, this.skillsUrl));
                before += done ? 'level ' : `level ${dataManager.getHouseRoomLevel(target.roomHrid) || 0} to `;
            }
            after += `${paused ? ' · paused' : ''}${target.unsaved ? ' (not saved)' : ''}`;
            const text = el('span', { flex: '1 1 120px' });
            text.dataset.craftLabel = 'true';
            text.append(before, this._amountField(target), after);
            if (paused) {
                Object.assign(text.style, { color: QUIET, opacity: '0.7' });
                for (const node of row.children) node.style.opacity = node.tagName === 'LABEL' ? '1' : '0.5';
            }
            row.appendChild(text);
            const up = button('▲', () => this._change(moveTarget(target.id, -1)), {
                key: `up-${target.id}`,
                title: 'Move up',
            });
            const down = button('▼', () => this._change(moveTarget(target.id, 1)), {
                key: `down-${target.id}`,
                title: 'Move down',
            });
            up.disabled = index === 0 || Boolean(target.unsaved);
            down.disabled = index === targets.length - 1 || Boolean(target.unsaved);
            const remove = button(
                '✕',
                () => {
                    if (this._unsaved(this.owner).delete(target.id)) {
                        this._planChanged();
                        this.panel?.render();
                    } else this._change(removeTarget(target.id));
                },
                { key: `remove-${target.id}`, title: 'Remove' }
            );
            row.append(up, down, remove);
            const unknown = plan?.unknown.find((entry) => entry.index === index);
            if (unknown) {
                const text = unknown.plain ? unknown.reason : `Unknown: ${unknown.reason}`;
                row.appendChild(el('span', { flex: '1 0 100%', color: QUIET }, text));
            }
            const problem = el('span', { flex: '1 0 100%', color: '#f87171' });
            problem.dataset.craftProblem = target.id;
            if (this.rowProblem?.id === target.id) problem.textContent = this.rowProblem.text;
            row.appendChild(problem);
            if (!problem.textContent) problem.style.display = 'none';
            const shrine = plan?.targets[index]?.shrine;
            for (const color of shrine?.colors || []) row.appendChild(this._pickRow(target, color));
            if (Number.isFinite(shrine?.built)) {
                const text = `Your guild has built this shrine to level ${shrine.built}`;
                row.appendChild(el('span', { flex: '1 0 100%', color: QUIET }, text));
            }
            list.appendChild(row);
        });
        return list;
    },

    /** The box in front of a row: ticked is counted, unticked paused */
    _tick(target) {
        const touch = hasCoarsePointer() || isMobileMode();
        const holder = el('label', {
            display: 'inline-flex',
            flex: '0 0 auto',
            alignItems: 'center',
            justifyContent: 'center',
            minWidth: touch ? '32px' : '16px',
            minHeight: touch ? '32px' : '16px',
        });
        const box = el('input', touch ? { width: '18px', height: '18px' } : {});
        box.type = 'checkbox';
        box.checked = !target.pause?.on;
        box.title = box.checked ? 'Counted. Untick to pause' : 'Paused. Tick to count it again';
        box.dataset.craftKey = `on-${target.id}`;
        box.addEventListener('change', () => {
            const on = !box.checked;
            this._editTarget(target.id, (entry) => withPause(entry, on), setPaused(target.id, on));
        });
        holder.appendChild(box);
        return holder;
    },

    /** A row's number: saved on Enter or on leaving the field, Escape puts the old one back */
    _amountField(target) {
        const input = field('input', `amount-${target.id}`, { minWidth: '56px', flexShrink: '0' });
        input.type = 'number';
        input.min = '1';
        input.step = '1';
        input.defaultValue = String(target[amountKey(target)]);
        // As wide as its number, with room for the browser's step arrows: a cut 470000 reads as 4700
        const fit = () => (input.style.width = `calc(${input.value.length}ch + 32px)`);
        fit();
        input.addEventListener('input', fit);
        input.title = target.type === 'item' ? 'How many' : 'Target level';
        input.dataset.craftKey = `amount-${target.id}`;
        input.dataset.craftAmount = target.id;
        const owner = this.owner;
        // A wheel would step the number, and leaving the field would save that. Read-only, it cannot; the page scrolls
        input.addEventListener(
            'wheel',
            () => {
                input.readOnly = true;
                setTimeout(() => (input.readOnly = false));
            },
            { passive: true }
        );
        input.addEventListener('focus', () => {
            if (this.rowProblem?.id !== target.id) return;
            this.rowProblem = null;
            const line = input.closest('[data-craft-target]')?.querySelector('[data-craft-problem]');
            if (line) line.style.display = 'none';
        });
        input.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== 'Escape') return;
            if (event.key === 'Escape') input.value = input.defaultValue;
            fit();
            event.preventDefault();
            input.blur();
        });
        input.addEventListener('blur', () => {
            // The whole window losing focus leaves the field where it is, half typed
            if (!input.isConnected || document.activeElement === input) return;
            if (owner !== this.owner || owner !== dataManager.getCurrentCharacterId()) return;
            this._commitAmount(target, input);
            // A press that took the focus redraws once it ends
            if (this.stale && !this.pressing) this._touch(0);
        });
        return input;
    },

    _commitAmount(target, input) {
        const text = input.value.trim();
        // Untouched: nothing is written, so a change made elsewhere meanwhile stands
        if (text === input.defaultValue) return;
        const others = this._targets().filter((other) => other.id !== target.id);
        const problem = amountProblem(target, text, others);
        if (problem) {
            input.value = input.defaultValue;
            this.rowProblem = { id: target.id, text: problem };
            const line = input.closest('[data-craft-target]')?.querySelector('[data-craft-problem]');
            if (line) {
                line.textContent = problem;
                line.style.display = '';
            }
            return;
        }
        const value = Number(text);
        this.rowProblem = null;
        input.value = String(value);
        if (input.value === input.defaultValue) return;
        input.defaultValue = input.value;
        this._editTarget(target.id, (entry) => withAmount(entry, value), setAmount(target.id, value));
    },

    /** "Purple credits: [item]" under a shrine target, for a color it still owes */
    _pickRow(target, { creditHrid, owed, pick, item }) {
        const gameData = dataManager.getInitClientData();
        const color = creditColor(creditHrid);
        const box = el('div', {
            display: 'flex',
            flexWrap: 'wrap',
            flex: '1 0 100%',
            gap: '4px',
            alignItems: 'center',
            paddingLeft: '12px',
        });
        box.appendChild(el('span', { color: QUIET }, `${color} credits (${amount(owed)}):`));
        const select = field('select', `pay-${target.id}-${creditHrid}`, { flex: '1 1 140px' });
        select.dataset.craftKey = `pay-${target.id}-${creditHrid}`;
        if (!item) {
            const none = option('pick...', '');
            none.disabled = true;
            select.append(none);
        }
        const options = [...convertingItems(gameData, creditHrid), TOKEN_PICK]
            .map((hrid) => ({ hrid, paid: payWith(gameData, creditHrid, hrid, owed) }))
            .filter((entry) => entry.paid)
            .map(({ hrid, paid }) => {
                const name = gameData.itemDetailMap[paid.itemHrid]?.name || 'Unknown item';
                return { hrid, label: `${name} x${amount(paid.units)}` };
            })
            .sort((a, b) => a.label.localeCompare(b.label));
        for (const entry of options) select.append(option(entry.label, entry.hrid));
        select.value = item ? pick : '';
        // A native choice list may swallow the pointerup that ends a press: a press on it holds no redraw
        select.addEventListener('pointerdown', (event) => event.stopPropagation());
        select.addEventListener('change', () => {
            const pick = select.value;
            // A list that kept focus would hold the redraw back until the next press, and take that press with it
            select.blur();
            this._pick(target.id, creditHrid, pick);
        });
        select.addEventListener('blur', () => {
            // A press that took the focus redraws once it ends
            if (this.stale && !this.pressing) this._touch(0);
        });
        box.appendChild(select);
        if (!item) {
            const gone = gameData.itemDetailMap[pick]?.name || 'The picked item';
            const text = pick
                ? `${gone} no longer converts. Pick what pays for ${color}`
                : `Pick what pays for ${color}`;
            box.appendChild(el('span', { flex: '1 0 100%', color: '#fbbf24' }, text));
        }
        return box;
    },

    _buildLists(box, plan, judge) {
        const gameData = dataManager.getInitClientData();
        const nameOf = (hrid) => gameData.itemDetailMap[hrid]?.name || hrid.split('/').pop();
        const needs = (level) =>
            `needs ${gameData.skillDetailMap?.[level.skillHrid]?.name || level.skillHrid.split('/').pop()} ${level.level}`;
        const section = (title) => {
            const node = el('div', {
                display: 'flex',
                flexDirection: 'column',
                gap: '3px',
                borderTop: `1px solid ${GAME_COLORS.border}`,
                paddingTop: '5px',
            });
            node.dataset.craftSection = title;
            node.appendChild(el('div', { fontWeight: '600' }, title));
            box.appendChild(node);
            return node;
        };
        const buying = plan.buy || [];
        const toBuy = new Set(buying.filter((row) => row.short > 0).map((row) => row.itemHrid));
        /** A row's name; pressed, it shows the item's Make / Buy switch */
        const nameCell = (itemHrid, text) => {
            const open = this.opened.has(itemHrid);
            const name = el('button', {
                flex: '1 1 110px',
                padding: '0',
                border: 'none',
                background: 'none',
                color: 'inherit',
                font: 'inherit',
                textAlign: 'left',
                cursor: 'pointer',
                minHeight: hasCoarsePointer() || isMobileMode() ? '32px' : '16px',
            });
            name.textContent = `${open ? '▾' : '▸'} ${text}`;
            name.type = 'button';
            name.title = 'Make or buy';
            name.dataset.craftKey = `open-${itemHrid}`;
            name.setAttribute('aria-expanded', String(open));
            name.addEventListener('click', () => {
                if (!this.opened.delete(itemHrid)) this.opened.add(itemHrid);
                this._redrawPlan();
            });
            return name;
        };
        /** `short` (units): the row of an item that can be bought gets the switch */
        const line = (parent, itemHrid, main, detail, actionHrid, short) => {
            const switches = short !== undefined && !cannotBuy() && canSwitch(itemHrid);
            const row = el('div', { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' });
            row.dataset.craftItem = itemHrid;
            row.appendChild(this._icon(itemHrid));
            row.appendChild(switches ? nameCell(itemHrid, main[0]) : el('span', { flex: '1 1 110px' }, main[0]));
            row.appendChild(el('span', {}, main[1]));
            const under = el('span', { color: QUIET, flex: '0 1 auto' });
            under.textContent = detail.filter(Boolean).join(' · ');
            row.appendChild(under);
            // A phone keeps name, have/need and Go on one line, with the rest small under the name
            if (isMobileMode()) {
                const [icon, name, count] = row.children;
                Object.assign(row.style, { display: 'grid', gridTemplateColumns: '16px minmax(0, 1fr) auto auto' });
                Object.assign(icon.style, { gridColumn: '1', gridRow: '1 / span 2' });
                Object.assign(name.style, { gridColumn: '2', gridRow: '1' });
                Object.assign(count.style, { gridColumn: '3', gridRow: '1' });
                Object.assign(under.style, { gridColumn: '2 / span 2', gridRow: '2', fontSize: '11px' });
                // A met row has nothing more to say: it stays on the one line
                if (under.textContent === 'ok') {
                    count.textContent = `${main[1]} ok`;
                    under.remove();
                }
            }
            if (actionHrid) {
                const go = button('Go', () => {
                    if (!navigateToAction(actionHrid)) under.textContent = 'could not open this action';
                    else this._showActionWindow();
                });
                go.dataset.craftKey = `go-${actionHrid}`;
                if (isMobileMode()) Object.assign(go.style, { gridColumn: '4', gridRow: '1 / span 2' });
                row.appendChild(go);
            }
            // A missing material that drops in combat: the Combat Sim says where
            const best = short > 0 && config.getSetting('combatSim') && config.getSetting('combatSim_bestZone');
            if (best && combatSimUI()?.openBestZone && zonesDroppingItem(itemHrid, gameData).length) {
                const open = () =>
                    combatSimUI()?.openBestZone(itemHrid, {
                        need: short,
                        onFight: (message) => this._fightFromBox(message),
                    });
                const zone = button('Best zone', open, { key: `zone-${itemHrid}` });
                if (isMobileMode()) Object.assign(zone.style, { gridColumn: '2 / span 3', justifySelf: 'start' });
                row.appendChild(zone);
            }
            parent.appendChild(row);
            if (switches && this.opened.has(itemHrid)) {
                const bought = buying.some((entry) => entry.itemHrid === itemHrid);
                parent.appendChild(this._buildSwitch(itemHrid, short, bought, judge));
            }
        };
        const counts = (row) => `${amount(row.have)} / ${amount(row.need)}`;
        const onTheWay = (row) => {
            const queued = row.coming - (row.collect || 0);
            return [
                queued > 0 ? `+${amount(queued)} queued` : '',
                row.collect > 0 ? `+${amount(row.collect)} to collect` : '',
                row.endlessUse ? 'an endless action uses this' : '',
            ];
        };

        if (buying.length) {
            const list = section('BUY (have / need)');
            const loaded = marketAPI.isLoaded();
            for (const row of buying) {
                let cost = 'ok';
                if (row.short > 0) {
                    const { price, estimated } = loaded ? buyPrice(row.itemHrid) : {};
                    cost = loaded ? 'no price' : 'price not loaded yet';
                    if (price) cost = `${formatKMB(price * row.short)}${estimated ? ' (estimated)' : ''}`;
                }
                const main = [nameOf(row.itemHrid), counts(row)];
                line(list, row.itemHrid, main, [...onTheWay(row), cost], null, row.short);
            }
            if (toBuy.size) {
                const shop = button('Shop for these', () => this._shop(), {
                    key: 'shop',
                    title: 'Open the market list on what is still short. You press every purchase',
                });
                shop.style.alignSelf = 'flex-end';
                list.appendChild(shop);
            }
        }
        if (plan.gather.length) {
            const list = section('GATHER (have / need)');
            for (const row of plan.gather) {
                let state = 'ok';
                if (row.short > 0) {
                    if (row.level) state = needs(row.level);
                    else {
                        const time = row.seconds === null ? 'time unknown' : duration(row.seconds);
                        state = row.levelUnknown ? `level unknown · ${time}` : time;
                    }
                }
                const open = row.short > 0 && !row.level ? row.actionHrid : null;
                line(
                    list,
                    row.itemHrid,
                    [nameOf(row.itemHrid), counts(row)],
                    [...onTheWay(row), state],
                    open,
                    row.short
                );
            }
        }
        if (plan.steps.length) {
            const list = section('CRAFT, in order');
            plan.steps.forEach((step) => {
                const some = (verb, ready) =>
                    ready >= step.crafts ? `can ${verb}` : `can ${verb} ${amount(ready)} of ${amount(step.crafts)}`;
                const awaits = step.waitsFor?.some((hrid) => toBuy.has(hrid));
                let state = awaits ? 'waiting for items to buy' : 'waiting for materials';
                if (step.level) state = needs(step.level);
                else if (step.behind) state = 'queued behind an endless action';
                else if (step.startable > 0) state = some('start', step.startable);
                else if (step.queueable > 0) state = some('queue', step.queueable);
                let time = '';
                if (!step.level && step.crafts > 0 && step.seconds !== undefined) {
                    time = step.seconds === null ? 'time unknown' : duration(step.seconds);
                }
                line(
                    list,
                    step.itemHrid,
                    [nameOf(step.itemHrid), `x${amount(step.output)}`],
                    [
                        ...onTheWay(step),
                        state,
                        time,
                        step.levelUnknown ? 'level unknown' : '',
                        step.artisanUnknown ? 'Artisan unknown, counted without it' : '',
                    ],
                    step.level ? null : step.actionHrid,
                    step.short
                );
            });
        }
        if (plan.other.length) {
            const list = section('ALSO NEEDS');
            for (const row of plan.other) {
                const sources = [...new Set(row.sources.map((source) => SOURCE_NAMES[source.type]).filter(Boolean))];
                let from = sources.length ? `from ${sources.join(', ')}` : '';
                if (row.sourceUnknown) from = 'source unknown';
                line(
                    list,
                    row.itemHrid,
                    [nameOf(row.itemHrid), counts(row)],
                    [...onTheWay(row), row.short > 0 ? from : 'ok'],
                    null,
                    row.short
                );
            }
        }
        const nothing =
            !buying.length && !plan.gather.length && !plan.steps.length && !plan.other.length && !plan.unknown.length;
        if (nothing && !plan.targets.some((entry) => entry.shrine?.colors.some((color) => !color.item))) {
            const done = plan.targets.length && plan.targets.every((entry) => entry.done);
            const note = done
                ? 'All targets are done.'
                : 'Nothing to gather or craft: your bag and queue cover these targets.';
            box.appendChild(panelNote(note));
        }
        if (plan.behind?.length) {
            const names = [...new Set(plan.behind.map((hrid) => gameData.actionDetailMap[hrid]?.name || hrid))];
            box.appendChild(panelNote(`Behind an endless action, so not counted: ${names.join(', ')}.`));
        }
        if (plan.endless.length) {
            const names = [...new Set(plan.endless.map((hrid) => gameData.actionDetailMap[hrid]?.name || hrid))];
            box.appendChild(panelNote(`Queued without a count, so not counted: ${names.join(', ')}.`));
        }
    },

    _icon(hrid, sprite = this.spriteUrl) {
        const holder = el('span', { flex: '0 0 16px', height: '16px', display: 'inline-block' });
        if (!sprite || !hrid) return holder;
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('width', '16');
        svg.setAttribute('height', '16');
        const use = document.createElementNS(ns, 'use');
        use.setAttribute('href', `${sprite}#${hrid.split('/').pop()}`);
        svg.appendChild(use);
        holder.appendChild(svg);
        return holder;
    },
};

/**
 * What other surfaces reach the planner through (`Toolasha.Guild.craftPlannerHandoff`): the shrine planner's "Plan"
 * button, and another script planning or walking one craft.
 */
export const craftPlannerHandoff = {
    isAvailable: () => Boolean(craftPlanner.panel),
    plan: (buffHrid, targetLevel) => craftPlanner.planTarget({ type: 'shrine', buffHrid, targetLevel }),
    planItem: (itemHrid, count) => craftPlanner.planItem(itemHrid, count),
    planStock: (itemHrid, short) => craftPlanner.planStock(itemHrid, short),
    open: (line) => craftPlanner.open(line),
    targetsState: (ids) => craftPlanner.targetsState(ids),
    walkTargets: (ids, options) => craftPlanner.walkTargets(ids, options),
    walkItem: (itemHrid, count, options) => craftPlanner.walkItem(itemHrid, count, options),
    previewItem: (itemHrid, count) => craftPlanner.previewItem(itemHrid, count),
};

export default craftPlanner;
