/**
 * Labyrinth torch warning: a line in the labyrinth bar, and an optional notification, when a run is burning too many
 * torches to reach its usual depth. What is judged and how is in `labyrinth-torch-watch.js`; this follows the run.
 *
 * Everything is read from the game's messages and the character data, never from the drawn panel, so the notification
 * works with the panel shut. Nothing here presses or changes anything in the game. Only a message that says
 * `isActive: true` is a run going: after a run ends the server sends it again without that field, with the supplies
 * already filled up.
 *
 * ## Where the line goes
 *
 * Over the bar, never in it: it takes no space, so none is kept for it while there is nothing to say, and the map,
 * which is under the bar, does not move when it comes or goes. It covers no button, no summary and no room. The first
 * that fits:
 * - under the bar, where the map leaves a line free (a phone with the bar folded, a tall panel);
 * - bar folded: the empty end of its one row, from the last button in sight to the right edge, two lines at most;
 * - bar open: its last strip, which holds only the calculation's progress bar.
 * With no more than a sliver free in a folded row, or a part of the bar it is placed by not found, it goes under the bar
 * all the same, over the edge of what is there: never over a button.
 * It says as much as fits, down to the sign alone. Opened by a tap, the text hangs from the bar over the map until it is tapped again.
 *
 * ## Told once
 *
 * At most two notices a run and one a floor: one ahead of time, when the floor to stop on is still to come, and one
 * when it is time to stop, also on the floor that was told ahead. What was told is kept in `labyrinthTorchTold`
 * (device-only, one record per character) and claimed there in one transaction before the notice goes out, so neither
 * a reload nor a second tab repeats it.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import { characterKey, readScopedChecked } from '../../utils/character-key.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { isMobileMode } from '../../utils/mobile.js';
import { getLabyrinthMonsters } from '../combat-sim/combat-sim-adapter.js';
import notificationService from '../notifications/notification-service.js';
import { isFromActiveSocket } from './labyrinth-activity.js';
import labyrinthClearRate from './labyrinth-clear-rate.js';
import { labyrinthFloorLevelBand } from './labyrinth-formulas.js';
import { preserveChance } from './labyrinth-run-ledger-math.js';
import { automationFloors, entriesLeft, judgeTorches, torchWords, usualReserve } from './labyrinth-torch-watch.js';

export const LINE_SETTING = 'labyrinthTorchWarning';
export const NOTICE_SETTING = 'notifications_labyrinthTorches';
const LEDGER = 'labyrinthRunLedger';
const STORE = 'labyrinth';
const TOLD_KEY = 'labyrinthTorchTold';
const MAX_NOTICES = 2;

const BAR_CLASS = 'mwi-labyrinth-tile-controls';
export const LINE_CLASS = 'mwi-labyrinth-torch-line';
const ROOMS = '[class*="LabyrinthPanel_roomGrid"]';
const LINE_PX = 15;
const ONE_LINE = `padding:0 4px; line-height:${LINE_PX}px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;`;
/** The least of a folded row the sign alone can be read and tapped in */
const MIN_SLOT_PX = 24;
const OVER = '⚠ Torches are no longer short. Tap to close.';

const SKILLS = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
    'alchemy',
    'enhancing',
].map((id) => `/skills/${id}`);

/**
 * The highest room level the automation takes on for a kind of room, from the player's own skip levels.
 * @param {{skillHrid?: string, monsterHrid?: string}} room
 * @returns {number} Infinity when nothing is skipped, 0 when every room of the kind is or it is not known
 */
function highestTaken({ skillHrid, monsterHrid }) {
    if (!skillHrid && !monsterHrid) return Infinity;
    const level = skillHrid
        ? labyrinthClearRate.getTargetRoomLevel(skillHrid)
        : labyrinthClearRate.getCombatSkipRoomLevel(monsterHrid);
    if (level > 0) return level;
    // 0 is "no skip level set", and also one so low that no room is left or a character level not known yet. With a
    // skip level set, count no rooms: too few only makes the warning late, too many makes it false. A saved 0 is set
    // (skip from the own level up), so what counts is whether one is saved, not what it is
    const isSet = skillHrid
        ? labyrinthClearRate.hasSkillSkipSetting(skillHrid)
        : labyrinthClearRate._hasSkipSetting(labyrinthClearRate._combatSkipKey(monsterHrid));
    return isSet ? 0 : Infinity;
}

const isSkipped = (room) => Number(room.recommendedLevel) > highestTaken(room);

/**
 * Share of a floor's rooms the automation will pass over, before they are seen: every kind of room as likely as another,
 * at any level of the floor's band.
 * @param {number} floor
 * @returns {number} 0..1
 */
function skipShareOf(floor) {
    const band = labyrinthFloorLevelBand(floor);
    if (!band) return 0;
    const kinds = [
        ...SKILLS.map((skillHrid) => ({ skillHrid })),
        ...getLabyrinthMonsters().map(({ hrid }) => ({ monsterHrid: hrid })),
    ];
    const levels = band.maxLevel - band.minLevel + 1;
    const over = kinds.map((kind) => Math.min(levels, Math.max(0, band.maxLevel - highestTaken(kind))) / levels);
    return over.reduce((sum, share) => sum + share, 0) / kinds.length;
}

/** A torch's chance to be kept; null when the item is not in the game data */
function keepOf(itemHrid) {
    const items = dataManager.getInitClientData?.()?.itemDetailMap;
    return itemHrid && items?.[itemHrid] ? preserveChance(itemHrid, items) : null;
}

/** The part of the bar that folds away: what holds its summary line */
const foldOf = (bar) => bar.querySelector(`.${BAR_CLASS}-status`)?.parentElement ?? null;

/** Where a folded bar's row is free: px from the bar's left edge to just past its last button in sight */
function freeFrom(bar) {
    const left = bar.getBoundingClientRect().left;
    const ends = ['toggle', 'button']
        .map((name) => bar.querySelector(`.${BAR_CLASS}-${name}`))
        .filter((button) => button && button.style.visibility !== 'hidden')
        .map((button) => button.getBoundingClientRect().right - left);
    return Math.max(7, ...ends.map((end) => Math.ceil(end) + 6));
}

/** Whether every part of the bar the line is placed by is there; without one, what it would cover is not known */
const isKnown = (bar) => ['toggle', 'button', 'status'].every((name) => bar.querySelector(`.${BAR_CLASS}-${name}`));

/** Whether a folded bar's row has a free end to put the line in */
const hasSlot = (bar) => bar.getBoundingClientRect().width - 7 - freeFrom(bar) >= MIN_SLOT_PX;

/** Whether a line fits between the bar and whatever comes next: the rooms, or the rest of the game's header */
function isFreeUnder(bar) {
    const { left, right, bottom } = bar.getBoundingClientRect();
    const rooms = document.querySelector(ROOMS);
    if (!rooms) return false;
    return [rooms, ...(bar.parentElement?.children ?? [])].every((el) => {
        if (el === bar) return true;
        const box = el.getBoundingClientRect();
        return box.right <= left || box.left >= right || box.bottom <= bottom || box.top >= bottom + LINE_PX + 2;
    });
}

class LabyrinthTorchWarning {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        /** Watch the bar's folding, its Calc button, its size and the map's while a line is up */
        this.barWatch = null;
        this.barSize = null;
        this._forget();
    }

    /** Drop everything known of a run */
    _forget() {
        this.labyrinth = null;
        /** What is up now: `{verdict, words, run, owner}`, or null */
        this.warning = null;
        /** The run and floor that can be judged (`run|floor`), as long as which an opened line may stay; '' for none */
        this.following = '';
        /** Past runs as last read: `{owner, run, floor, runs}` */
        this.history = null;
        this.reading = null;
        /** Notices settled this session (`run|floor|phase`), so the store is asked once for each */
        this.settled = new Set();
        /** The notice claimed in the store that has reached no channel yet */
        this.owed = '';
        this.telling = false;
    }

    /** Start following the run */
    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(LINE_SETTING) && !config.getSetting(NOTICE_SETTING)) return;
        this.isInitialized = true;

        const onLabyrinth = (data, context) => {
            if (!isFromActiveSocket(context) || data?.labyrinth === undefined) return;
            this.update(data.labyrinth);
        };
        webSocketHook.on('labyrinth_updated', onLabyrinth);
        this.unregisterHandlers.push(() => webSocketHook.off('labyrinth_updated', onLabyrinth));

        const listen = (event, handler) => {
            dataManager.on(event, handler);
            this.unregisterHandlers.push(() => dataManager.off(event, handler));
        };
        listen('character_switching', () => this.disable());
        // A reconnect: what the run did meanwhile is in the new character data only
        listen('character_initialized', () => this.update(dataManager.characterData?.labyrinth));
        // The floors the automation clears, the skip levels, and the upgrade that caps the floors
        listen('setting_updated', () => this.refresh());
        listen('character_info_updated', () => this.refresh());

        for (const setting of [LINE_SETTING, NOTICE_SETTING]) {
            const off = config.onSettingChange(setting, () => this.refresh());
            if (typeof off === 'function') this.unregisterHandlers.push(off);
        }
        // The bar is built anew with every visit to the panel
        this.unregisterHandlers.push(
            domObserver.onClass('LabyrinthTorchWarning', BAR_CLASS, () => this.draw(), { debounce: true })
        );

        this.update(dataManager.characterData?.labyrinth);
    }

    disable() {
        for (const unregister of this.unregisterHandlers) unregister();
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this._forget();
        this.draw();
    }

    /** @param {Object|null|undefined} labyrinth - The run as the game last sent it */
    update(labyrinth) {
        this.labyrinth = labyrinth ?? null;
        this.refresh();
    }

    /** Judge the run again and show what comes of it */
    refresh() {
        if (!this.isInitialized) return;
        try {
            this.warning = this._judge();
            this.draw();
            this._tell();
        } catch (error) {
            console.error('[LabyrinthTorchWarning] Judging the torches failed:', error);
        }
    }

    /** @returns {{verdict: Object, words: Object, run: string, owner: *}|null} */
    _judge() {
        this.following = '';
        const lab = this.labyrinth;
        const data = dataManager.characterData;
        const run = labyrinthRunStamp(lab?.startedAt);
        if (lab?.isActive !== true || !run || !config.getSetting(LEDGER)) return null;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const floor = Math.floor(Number(lab.currentFloor) || 0);
        const { rush, full } = automationFloors(data?.characterSetting, data?.characterInfo);
        if (floor < 1 || floor <= rush || floor > full) return null;
        const keep = keepOf(lab.torchItemHrid);
        if (keep === null) return null;

        this._readHistory(owner, run, floor);
        // Another floor's reading serves until this one's is in
        const runs = this.history?.owner === owner ? this.history.runs : null;
        const reserve = runs && usualReserve(runs, { full, keep, keepOf, current: run });
        if (!reserve) return null;
        this.following = `${run}|${floor}`;
        const { entered } = reserve;
        const left = entriesLeft(lab.roomData, isSkipped, Math.max(skipShareOf(floor), 1 - (entered[floor] ?? 1)));
        const held = typeof lab.torchCount === 'number' ? lab.torchCount : NaN;
        const shown = this.warning?.run === run && this.warning.owner === owner;
        const verdict = judgeTorches({
            held,
            keep,
            floor,
            rush,
            full,
            left,
            skipShareOf,
            reserve: reserve.torches,
            entered,
            shown,
        });
        return verdict && { verdict, words: torchWords(verdict, { rush }), run, owner };
    }

    /**
     * Read the past runs once per character, run and floor; a read that failed is made again on the next message.
     * @param {*} owner
     * @param {string} run
     * @param {number} floor
     */
    async _readHistory(owner, run, floor) {
        const wanted = `${owner}|${run}|${floor}`;
        if (this.history?.key === wanted || this.reading === wanted) return;
        this.reading = wanted;
        const read = await readScopedChecked(LEDGER, STORE).catch(() => null);
        // Torn down, or on to another floor or character, while the read was out
        if (this.reading !== wanted) return;
        this.reading = null;
        if (!read?.ok || (dataManager.getCurrentCharacterId?.() ?? null) !== owner) return;
        this.history = { key: wanted, owner, runs: Array.isArray(read.value) ? read.value : [] };
        this.refresh();
    }

    /** Put the line over the bar, bring it up to date, or take it away */
    draw() {
        const words = this.warning?.words ?? null;
        const wanted = !!this.following && config.getSetting(LINE_SETTING);
        const bar = wanted ? document.querySelector(`.${BAR_CLASS}`) : null;
        let line = null;
        for (const one of document.querySelectorAll(`.${LINE_CLASS}`)) {
            // An opened one is closed by the player: gone from under a finger, the tap would land on a room
            const stays = one.dataset.for === this.following && (words || one.dataset.open === '1');
            if (bar && !line && one.parentElement === bar && stays) line = one;
            else this._removeLine(one);
        }
        if (!bar || (!line && !words)) return;
        this._drawLine(bar, line ?? this._addLine(bar), words);
    }

    /** @param {HTMLElement} bar */
    _addLine(bar) {
        const line = document.createElement('div');
        line.className = LINE_CLASS;
        line.dataset.for = this.following;
        line.setAttribute('role', 'status');
        line.addEventListener('click', (event) => {
            event.stopPropagation();
            line.dataset.open = line.dataset.open === '1' ? '' : '1';
            this.draw();
        });
        // Only to be placed against; moves nothing
        bar.style.position = 'relative';
        bar.appendChild(line);
        if (typeof MutationObserver === 'function') {
            this.barWatch?.disconnect();
            this.barWatch = new MutationObserver(() => this.draw());
            for (const el of [bar.querySelector(`.${BAR_CLASS}-button`), foldOf(bar)]) {
                if (el) this.barWatch.observe(el, { attributes: true, attributeFilter: ['style'] });
            }
        }
        if (typeof ResizeObserver === 'function') {
            this.barSize?.disconnect();
            // In the next frame: drawn at once, moving the map would report its new size back within the same frame,
            // which the browser raises as an error on the page
            const watch = new ResizeObserver(() =>
                requestAnimationFrame(() => {
                    if (this.barSize === watch) this.draw();
                })
            );
            this.barSize = watch;
            const rooms = document.querySelector(ROOMS);
            for (const el of [bar, rooms, rooms?.parentElement]) if (el) this.barSize.observe(el);
        }
        return line;
    }

    /** @param {HTMLElement} line */
    _removeLine(line) {
        this.barWatch?.disconnect();
        this.barWatch = null;
        this.barSize?.disconnect();
        this.barSize = null;
        if (line.parentElement) line.parentElement.style.position = '';
        line.remove();
    }

    /**
     * @param {HTMLElement} bar
     * @param {HTMLElement} line
     * @param {{text: string, short: string, how: string}|null} words
     */
    _drawLine(bar, line, words) {
        const open = line.dataset.open === '1';
        const folded = foldOf(bar)?.style.display === 'none';
        // The map may be about to follow a bar that has just changed: measure where it ends up
        if (!open) labyrinthClearRate._syncBoardLift?.();
        // The box keeps its size when its text shrinks under it, so no room is uncovered under a finger
        const size = open && !words ? line.getBoundingClientRect() : null;
        line.style.cssText =
            'position:absolute; z-index:20; box-sizing:border-box; font-size:11px; font-weight:700; color:#ffb74d; ' +
            'background:#2a1c05; border-radius:4px; cursor:pointer; ' +
            (open
                ? 'top:100%; left:0; right:0; padding:4px 6px; line-height:15px; white-space:pre-line; ' +
                  'overflow-wrap:anywhere; box-shadow:0 2px 8px rgba(0,0,0,0.45);' +
                  (size ? ` min-height:${Math.ceil(size.height)}px;` : '')
                : !isKnown(bar) || isFreeUnder(bar) || (folded && !hasSlot(bar))
                  ? `top:calc(100% + 1px); left:0; right:0; height:${LINE_PX}px; ${ONE_LINE}`
                  : folded
                    ? `top:0; bottom:0; right:7px; left:${freeFrom(bar)}px; padding:0 4px; max-height:28px; margin:auto 0; ` +
                      'height:fit-content; line-height:14px; overflow:hidden; display:-webkit-box; ' +
                      '-webkit-box-orient:vertical; -webkit-line-clamp:2;'
                    : `left:7px; right:7px; bottom:-3px; height:${LINE_PX}px; ${ONE_LINE}`);
        const set = (text) => {
            if (line.textContent !== text) line.textContent = text;
        };
        const whole = words ? `${words.text}\n${words.how}` : OVER;
        line.title = whole;
        if (open) {
            set(whole);
            return;
        }
        for (const text of [...(isMobileMode() ? [] : [words.text]), words.short, '⚠ Torches', '⚠']) {
            set(text);
            if (line.scrollWidth <= line.clientWidth && line.scrollHeight <= line.clientHeight) return;
        }
    }

    /** Send the notice this moment is due, if any. Never rejects. */
    async _tell() {
        if (!this.warning || this.telling || !config.getSetting(NOTICE_SETTING)) return;
        const { verdict, run, owner } = this.warning;
        const { phase, floor, stopFloor } = verdict;
        // On the floor to stop on, the word is given when it is time
        if (phase === 'later' && stopFloor === floor) return;
        const notice = `${run}|${floor}|${phase}`;
        if (this.settled.has(notice)) return;
        this.telling = true;
        const { settled } = this;
        try {
            if (this.owed !== notice) {
                const claimed = await this._claim(characterKey(TOLD_KEY), run, floor, phase);
                // Torn down or switched while the store was asked
                if (this.settled !== settled) return;
                if (claimed === null) return;
                if (!claimed) {
                    settled.add(notice);
                    return;
                }
                this.owed = notice;
            }
            const now = this.warning;
            if (now?.run !== run || now.owner !== owner || now.verdict.floor !== floor || now.verdict.phase !== phase) {
                return;
            }
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner || !config.getSetting(NOTICE_SETTING)) return;
            const result = notificationService.notify(`labyrinth-torches:${owner}:${notice}`, now.words.text, {
                title: 'Labyrinth torches running short',
                setting: NOTICE_SETTING,
            });
            // Kept as owed when it reached nobody, to be sent on the next message
            if (result?.fired) {
                this.owed = '';
                settled.add(notice);
            }
        } catch (error) {
            console.error('[LabyrinthTorchWarning] Sending the notice failed:', error);
        } finally {
            if (this.settled === settled) this.telling = false;
        }
    }

    /**
     * Take a notice for this page.
     * @param {string} key - The character's own storage key
     * @param {string} run
     * @param {number} floor
     * @param {'now'|'later'} phase
     * @returns {Promise<boolean|null>} False when it was told before or the run has had its share; null when the store
     *   could not say
     */
    async _claim(key, run, floor, phase) {
        const result = await storage.update(
            key,
            (stored) => {
                const told = stored?.run === run && Array.isArray(stored.told) ? stored.told : [];
                const notice = `${floor}|${phase}`;
                if (told.includes(notice) || told.length >= MAX_NOTICES || (phase === 'later' && told.length)) {
                    return undefined;
                }
                return { run, told: [...told, notice] };
            },
            STORE
        );
        return result ? result.written === true : null;
    }
}

const labyrinthTorchWarning = new LabyrinthTorchWarning();

export default labyrinthTorchWarning;
