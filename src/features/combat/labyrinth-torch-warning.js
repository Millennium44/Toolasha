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
 * A row of the bar is kept for it, empty until there is something to say, on every floor that can be judged. The map is
 * under the bar, so a row that came and went with the warning would move the rooms under the player's finger. The row
 * itself comes and goes only when the floor or the player's settings change. Opened, the text lies over what is below.
 *
 * The past runs come from the run ledger's stored record, read once per character, run and floor. A run being walked is
 * judged on its live counts alone, so one joined midway is judged like any other.
 *
 * ## Told once
 *
 * At most two notices a run and one a floor: one ahead of time, when the floor to stop on is still to come, and one when
 * it is time to stop, also on the floor that was told ahead. What was told is kept in `labyrinthTorchTold` (device-only, one record per character) and
 * claimed there in one transaction before the notice goes out, so neither a reload nor a second tab repeats it.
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
export const ROW_CLASS = 'mwi-labyrinth-torch-row';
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
    // skip level set, count no rooms: too few only makes the warning late, too many makes it false
    const threshold = skillHrid
        ? labyrinthClearRate.getSkipThreshold(skillHrid)
        : labyrinthClearRate.getCombatSkipThreshold(monsterHrid);
    return threshold ? 0 : Infinity;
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

class LabyrinthTorchWarning {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        this._forget();
    }

    /** Drop everything known of a run */
    _forget() {
        this.labyrinth = null;
        /** What is up now: `{verdict, words, run, owner}`, or null */
        this.warning = null;
        /** The run and floor that can be judged (`run|floor`), which the bar keeps a row for; '' for none */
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
        // The bar is built anew with every visit to the panel. Not debounced: the row has to be in before the bar is
        // first painted, or the map would move a moment later
        this.unregisterHandlers.push(domObserver.onClass('LabyrinthTorchWarning', BAR_CLASS, () => this.draw()));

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
        if (floor < 1 || floor > full) return null;
        // Also on the floors only crossed, so the first whole floor opens with its row and does not wait for the store
        this._readHistory(owner, run, floor);
        if (floor <= rush) return null;
        const keep = keepOf(lab.torchItemHrid);
        if (keep === null) return null;

        // Another floor's reading serves until this one's is in
        const runs = this.history?.owner === owner ? this.history.runs : null;
        const reserve = runs && usualReserve(runs, { full, keep, keepOf, current: run });
        if (!reserve) return null;
        this.following = `${run}|${floor}`;
        const { entered } = reserve;
        const left = entriesLeft(lab.roomData, isSkipped, Math.max(skipShareOf(floor), 1 - (entered[floor] ?? 1)));
        // "When Stuck" is all the game says of its own shroud use, so any setting but off counts every shroud held
        const auto = data?.characterSetting?.labyrinthShroudAutoUse;
        const shrouds = auto && auto !== 'never' ? Math.max(0, Number(lab.shroudCount) || 0) : 0;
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
            shrouds,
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

    /** Keep the bar's row for the warning, and in it the line: put there, brought up to date, or taken away */
    draw() {
        const wanted = !!this.following && config.getSetting(LINE_SETTING);
        const bar = wanted ? document.querySelector(`.${BAR_CLASS}`) : null;
        let row = null;
        for (const one of document.querySelectorAll(`.${ROW_CLASS}`)) {
            if (bar && !row && one.parentElement === bar && one.dataset.for === this.following) row = one;
            else one.remove();
        }
        if (!bar) return;
        if (!row) {
            row = document.createElement('div');
            row.className = ROW_CLASS;
            row.dataset.for = this.following;
            // One line high whatever it holds, no wider than the bar (width 0), outside the part of the bar that folds away
            row.style.cssText =
                'position:relative; flex:1 1 100%; width:0; min-width:100%; height:15px; box-sizing:border-box;';
            bar.appendChild(row);
        }
        this._drawLine(row, this.warning?.words ?? null);
    }

    /**
     * @param {HTMLElement} row - The bar's row
     * @param {{text: string, short: string, how: string}|null} words
     */
    _drawLine(row, words) {
        let line = row.firstElementChild;
        const open = line?.dataset.open === '1';
        // An opened one is closed by the player: gone from under a finger, the tap would land on a room
        if (!words && !open) {
            line?.remove();
            return;
        }
        if (!line) {
            line = document.createElement('div');
            line.className = LINE_CLASS;
            line.setAttribute('role', 'status');
            line.addEventListener('click', (event) => {
                event.stopPropagation();
                line.dataset.open = line.dataset.open === '1' ? '' : '1';
                this.draw();
            });
            row.appendChild(line);
        }
        // The box keeps its size when its text shrinks under it, for the same reason
        const size = open && !words ? line.getBoundingClientRect() : null;
        // Out of the flow in every state, so no text of it takes room; it may run on past a folded bar, up to the panel's edge
        const panel = row.closest('[class*="LabyrinthPanel_labyrinthPanel"]')?.getBoundingClientRect();
        const room = panel ? Math.floor(panel.right - row.getBoundingClientRect().left) : 0;
        line.style.cssText =
            'position:absolute; top:0; left:0; z-index:20; box-sizing:border-box; font-size:11px; line-height:15px; ' +
            `font-weight:700; color:#ffb74d; cursor:pointer; max-width:${room > 0 ? `${room}px` : '100%'}; ` +
            (open
                ? 'width:max-content; white-space:pre-line; overflow-wrap:anywhere; padding:4px 6px; border-radius:6px; ' +
                  'background:rgba(14,20,32,0.97); box-shadow:0 2px 8px rgba(0,0,0,0.45);' +
                  (size ? ` min-width:${Math.ceil(size.width)}px; min-height:${Math.ceil(size.height)}px;` : '')
                : 'white-space:nowrap; overflow:hidden; text-overflow:ellipsis;');
        const set = (text) => {
            if (line.textContent !== text) line.textContent = text;
        };
        const whole = words ? `${words.text}\n${words.how}` : OVER;
        line.title = whole;
        if (open) set(whole);
        else if (isMobileMode()) set(words.short);
        else {
            set(words.text);
            if (line.scrollWidth > line.clientWidth) set(words.short);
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
