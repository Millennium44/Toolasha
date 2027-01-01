/**
 * Best zone box
 *
 * "Where to get <item>": the three zones that yield an item fastest, from the same sweep the Seek tab runs, each with
 * a Fight button that opens the game's combat window on that zone and tier. The fight count is filled in; the
 * loadout pick and Add Queue / Start are always the player's own.
 *
 * Opened from the game's item menu (below) and from the Craft Planner, both through `combatSimUI.openBestZone`.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { openCombatZoneAtTier } from '../../utils/combat-zone-open.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { makeDraggable } from '../../utils/floating-panel.js';
import { formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { getIconHref, getItemHridFromIconHref, getItemHridFromName } from '../../utils/game-lookups.js';
import { hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import { showToast } from '../../utils/toast.js';
import { bringPanelToFront, registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { registerEscapeClose } from '../../utils/panel-escape.js';

export const BEST_ZONE_SETTING = 'combatSim_bestZone';
export const BEST_ZONE_BUTTON_CLASS = 'mwi-best-zone-button';
const BOX_ID = 'toolasha-best-zone';
const SHOWN = 3;
const QUIET = '#9aa';
const WARN = '#fbbf24';

/** Whether the simulator and this button's own setting are both on */
export const bestZoneEnabled = () => Boolean(config.getSetting('combatSim') && config.getSetting(BEST_ZONE_SETTING));

/**
 * Items gained per hour, readable at any size
 * @param {number} rate
 * @returns {string}
 */
function perHour(rate) {
    if (rate >= 100) return `${formatWithSeparator(Math.round(rate))}/h`;
    if (rate >= 1) return `${Number(rate.toFixed(1))}/h`;
    return `${Number(rate.toPrecision(2))}/h`;
}

/**
 * Fights (dungeon: clears) expected to give the need, rounded up
 * @param {{itemsPerHour: number, runsPerHour: number}} row
 * @param {number|null} need
 * @returns {number|null} Null without a need or a run count
 */
export function fightsFor(row, need) {
    if (!need || !(row.runsPerHour > 0) || !(row.itemsPerHour > 0)) return null;
    // The tolerance keeps a whole quotient's rounding residue from adding a fight
    return Math.max(1, Math.ceil((need * row.runsPerHour) / row.itemsPerHour - 1e-9));
}

/**
 * What to do with the game window's own Loadout picker so the fight is the one simulated: a queued fight puts on the
 * default combat loadout unless another is picked there.
 * @param {{gear: {id: string, name: string}, defaultLoadout: {id: string, name: string}|null}} result
 * @returns {string} Empty when the game does it by itself
 */
export function loadoutHint({ gear, defaultLoadout }) {
    if (gear.id) {
        return gear.id === defaultLoadout?.id ? '' : `Pick loadout "${gear.name}" in the game's window.`;
    }
    if (!defaultLoadout) return '';
    return `Pick "No Loadout" in the game's window, or it puts on "${defaultLoadout.name}".`;
}

function el(tag, style = {}, text = '') {
    const node = document.createElement(tag);
    Object.assign(node.style, style);
    if (text) node.textContent = text;
    return node;
}

const touch = () => hasCoarsePointer() || isMobileMode();

function button(label, onClick) {
    const node = el('button', { flex: '0 0 auto' }, label);
    node.type = 'button';
    styleGameButton(node, 'quiet', true);
    if (touch()) Object.assign(node.style, { minWidth: '40px', minHeight: '40px' });
    node.addEventListener('click', onClick);
    return node;
}

/** The one box. A new item replaces what it shows, and cancels the run it was waiting for. */
export class BestZoneBox {
    /** @param {Object} host - The Combat Sim panel (`runBestZone`, `cancelBestZone`, `showSeekRows`) */
    constructor(host) {
        this.host = host;
        this.box = null;
        this.body = null;
        this.heading = null;
        this.state = null;
        this.detachDrag = null;
        this.escape = null;
        this.onSwitch = () => this.close();
    }

    /**
     * Show the box for an item and run for it
     * @param {string} itemHrid
     * @param {number|null} [need] - How many are wanted, when the caller knows
     * @param {(message: string) => boolean} [onFight] - The opener's way out of the game window's road once Fight has
     *   opened it; true when it shows `message` itself
     */
    open(itemHrid, need = null, onFight = null) {
        const wanted = Number(need) > 0 ? Math.ceil(Number(need)) : null;
        this._create();
        bringPanelToFront(this.box);
        this.escape?.raise();
        // A second click while this item is running is the same ask
        if (this.state?.running && this.state.itemHrid === itemHrid) {
            this.state.need = wanted;
            this.state.onFight = onFight;
            this._render();
            return;
        }
        const name = dataManager.getItemDetails(itemHrid)?.name || itemHrid.split('/').pop();
        this._start({ itemHrid, name, need: wanted, onFight });
    }

    /**
     * Replace whatever is running or shown with a run for this ask
     * @param {{itemHrid: string, name: string, need: number|null, onFight: Function|null, gear?: string}} ask - gear: a picked loadout id,
     *   '' for what is worn; absent for the setting's order
     * @private
     */
    _start(ask) {
        this.host.cancelBestZone();
        const state = { ...ask, running: true, percent: 0, result: null, note: '' };
        this.state = state;
        this._render();
        this._run(state);
    }

    async _run(state) {
        let result;
        try {
            result = await this.host.runBestZone(
                state.itemHrid,
                (percent) => {
                    if (this.state !== state) return;
                    state.percent = percent;
                    this._render();
                },
                { gear: state.gear }
            );
        } catch (error) {
            console.error('[BestZone] Run failed:', error);
            result = { status: 'error', message: error.message || 'Unknown error' };
        }
        if (this.state !== state) return;
        state.running = false;
        state.result = result;
        this._render();
    }

    /** Take the box down, cancelling a run it is still waiting for */
    close() {
        if (!this.box) return;
        this.state = null;
        this.host.cancelBestZone();
        dataManager.off('character_switching', this.onSwitch);
        this.detachDrag?.();
        this.detachDrag = null;
        this.escape?.release();
        this.escape = null;
        unregisterFloatingPanel(this.box);
        this.box.remove();
        this.box = null;
        this.body = null;
        this.heading = null;
    }

    _create() {
        if (this.box?.isConnected) return;
        if (this.box) this.close();

        const width = Math.min(340, window.innerWidth - 16);
        const box = el('div', {
            position: 'fixed',
            top: `${Math.round(window.innerHeight * 0.15)}px`,
            left: `${Math.round((window.innerWidth - width) / 2)}px`,
            width: `${width}px`,
            maxHeight: '75vh',
            display: 'flex',
            flexDirection: 'column',
            zIndex: String(config.Z_FLOATING_PANEL),
            ...GAME_FRAME,
            color: GAME_COLORS.text,
            fontSize: '12px',
        });
        box.id = BOX_ID;
        const header = el('div', {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            cursor: 'move',
            padding: '7px 8px 7px 11px',
            borderBottom: `1px solid ${GAME_COLORS.border}`,
            userSelect: 'none',
        });
        this.heading = el('span', { fontWeight: '600', flex: '1' });
        const close = button('✕', () => this.close());
        close.dataset.bestZone = 'close';
        close.title = 'Close';
        header.append(this.heading, close);
        this.body = el('div', {
            overflowY: 'auto',
            padding: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            fontVariantNumeric: 'tabular-nums',
        });
        box.append(header, this.body);
        document.body.appendChild(box);
        this.box = box;
        this.detachDrag = makeDraggable(box, header);
        registerFloatingPanel(box);
        this.escape = registerEscapeClose(() => this.close());
        dataManager.on('character_switching', this.onSwitch);
    }

    _render() {
        const state = this.state;
        if (!state || !this.body) return;
        this.heading.textContent = `Where to get ${state.name}`;
        this.body.replaceChildren();
        const line = (text, color = QUIET) => this.body.appendChild(el('div', { color }, text));
        const result = state.result;

        const who = result?.partySize > 1 ? `your party of ${result.partySize}` : '';
        const asked = [state.need ? `need ${formatWithSeparator(state.need)}` : '', who].filter(Boolean).join(' · ');
        if (asked) line(asked);

        if (state.running) {
            line(`Simulating... ${state.percent}%`, GAME_COLORS.text);
            const bar = el('progress', { width: '100%' });
            bar.max = 100;
            bar.value = state.percent;
            this.body.appendChild(bar);
            return;
        }
        if (result.status !== 'done') {
            line(result.status === 'cancelled' ? 'The run was cancelled.' : result.message, WARN);
            return;
        }

        this._gear(state, result, line);
        const rows = result.rows.slice(0, SHOWN);
        if (!rows.length) line(this._emptyText(result), WARN);
        for (const row of rows) this.body.appendChild(this._row(row, state));

        const hint = rows.length ? loadoutHint(result) : '';
        if (hint) line(hint, WARN);
        if (result.missing?.length) line(`Not included, no profile: ${result.missing.join(', ')}.`, WARN);
        if (result.soloed) line('Solo zones were simulated without your party.');
        if (result.leftOut) line(`${result.leftOut} zone/tiers left out: your party is over their limit.`);
        if (result.failed && rows.length) line(`${result.failed} zone/tiers failed to simulate.`, WARN);
        line(`${formatWithSeparator(result.hours)} h simulated per zone and tier.`);
        if (state.note) line(state.note, WARN);

        const more = button('More in Seek', () => {
            const why = this.host.showSeekRows(state.itemHrid, result.rows, state.name, result.gear.name);
            if (why) this._note(state, why);
            else this.close();
        });
        more.dataset.bestZone = 'more';
        more.style.alignSelf = 'flex-end';
        this.body.appendChild(more);
    }

    /** Which gear the rows are for, and the picker that runs them again in another */
    _gear(state, result, line) {
        const { gear, loadouts } = result;
        const worn = result.skilling ? 'what you wear now (skilling gear: you are skilling)' : 'what you wear now';
        if (result.snapshotsOff) line('Loadout snapshots are off, so this uses what you wear now', WARN);
        else line(`gear: ${gear.id ? gear.name : worn}`, result.skilling && !gear.id ? WARN : QUIET);
        if (!loadouts.length) return;
        const select = el('select', {
            background: 'rgba(0, 0, 0, 0.25)',
            color: GAME_COLORS.text,
            border: `1px solid ${GAME_COLORS.border}`,
            borderRadius: '4px',
            minHeight: touch() ? '40px' : '24px',
        });
        select.dataset.bestZone = 'gear';
        select.setAttribute('aria-label', 'Gear to simulate');
        for (const loadout of [{ id: '', name: 'What you wear now' }, ...loadouts]) {
            const option = el('option', {}, loadout.name);
            option.value = loadout.id;
            select.appendChild(option);
        }
        select.value = gear.id;
        select.addEventListener('change', () => {
            const { itemHrid, name, need, onFight } = state;
            this._start({ itemHrid, name, need, onFight, gear: select.value });
        });
        this.body.appendChild(select);
    }

    _emptyText(result) {
        if (!result.zoneCount) return 'No zone drops this in combat.';
        if (result.leftOut === result.zoneCount) return 'Your party is over the limit of every zone that drops this.';
        if (result.failed && result.failed >= result.zoneCount - result.leftOut) {
            return `The simulation failed: ${result.failedReason || 'unknown error'}`;
        }
        const dying = result.deathsPerHour > 0 ? ' You die in these zones.' : '';
        return `Nothing dropped in ${formatWithSeparator(result.hours)} simulated hours.${dying}`;
    }

    _row(row, state) {
        const box = el('div', { borderTop: `1px solid ${GAME_COLORS.border}`, paddingTop: '5px' });
        box.dataset.bestZoneRow = `${row.zone.zoneHrid}:${row.zone.difficultyTier}`;
        const top = el('div', { display: 'flex', alignItems: 'center', gap: '8px' });
        top.appendChild(
            el('span', { flex: '1 1 auto', fontWeight: '600' }, `${row.zone.name} T${row.zone.difficultyTier}`)
        );
        top.appendChild(el('span', { whiteSpace: 'nowrap' }, perHour(row.itemsPerHour)));
        if (state.need) {
            const seconds = (state.need / row.itemsPerHour) * 3600;
            top.appendChild(el('span', { whiteSpace: 'nowrap' }, timeReadable(seconds, { maxUnits: 2 })));
        }
        const fight = button('Fight', () => this._fight(row, state, fight));
        fight.dataset.bestZone = 'fight';
        top.appendChild(fight);
        box.appendChild(top);
        const notes = [
            row.isDungeon ? 'Dungeon, needs keys' : '',
            row.deathsPerHour > 0 ? `you die ${Number(row.deathsPerHour.toPrecision(2))}/h` : '',
        ].filter(Boolean);
        if (notes.length) box.appendChild(el('div', { color: WARN, fontSize: '11px' }, notes.join(' · ')));
        return box;
    }

    /** Open the game's combat window on the row's zone and tier. Nothing is queued or started. */
    async _fight(row, state, fight) {
        fight.disabled = true;
        const count = fightsFor(row, state.need);
        const { zoneHrid, difficultyTier, name } = row.zone;
        let opened;
        try {
            opened = await openCombatZoneAtTier(zoneHrid, difficultyTier, count ? { count } : {});
        } catch (error) {
            console.error('[BestZone] Opening the zone failed:', error);
        }
        if (this.state !== state) return;
        let note = '';
        if (!opened?.opened) note = `Could not open ${name}. Open it from the Combat page.`;
        else if (!opened.tierConfirmed) {
            note = `Set the difficulty to T${difficultyTier} yourself${count ? ` and the count to ${count}` : ''}.`;
        } else if (count && !opened.filled) note = `Type ${count} into the count yourself.`;
        // Nothing opened: the box stays, with why
        if (!opened?.opened) {
            this._note(state, note);
            return;
        }
        const message = [note, loadoutHint(state.result)].filter(Boolean).join(' ');
        // The box would sit over the game's window (all of it on a phone), so it goes and says the rest elsewhere
        const said = Boolean(state.onFight?.(message));
        this.close();
        if (message && !said) showToast(message, { kind: 'warn', duration: 8000 });
    }

    _note(state, note) {
        state.note = note;
        this._render();
    }
}

/** @returns {string|null} The item an open item menu is about: its icon, else its name */
function menuItemHrid(menu) {
    const name = menu.querySelector('[class*="Item_name"]')?.textContent.trim();
    return (
        getItemHridFromIconHref(getIconHref(menu, 'items_sprite')) || (name ? getItemHridFromName(name) : null) || null
    );
}

/**
 * Add "Best zone" to the game's item menu, for an item that drops in combat
 * @param {HTMLElement} menu - An `Item_actionMenu`
 * @param {Object} host - The Combat Sim panel
 */
export function injectBestZoneButton(menu, host) {
    if (!bestZoneEnabled() || menu.querySelector(`.${BEST_ZONE_BUTTON_CLASS}`)) return;
    const itemHrid = menuItemHrid(menu);
    if (!itemHrid || !zonesDroppingItem(itemHrid, dataManager.getInitClientData()).length) return;

    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = 'Best zone';
    // The menu's rows are its full-width buttons; the amount presets before them are full-width too, and small
    const buttons = [...menu.querySelectorAll('button')].filter((other) => !other.className.includes('mwi-'));
    const row =
        buttons.find((o) => o.className.includes('Button_fullWidth') && !o.className.includes('Button_small')) ||
        buttons[0];
    node.className = row?.className || '';
    node.classList.add(BEST_ZONE_BUTTON_CLASS);
    node.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        host.openBestZone(menuItemHrid(menu) || itemHrid);
    });
    menu.appendChild(node);
}
