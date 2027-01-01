/**
 * V on an item tooltip: cycle the displayed volume cap through both sides, selling only, and off.
 *
 * The state is the two settings (`profitCalc_liquidityCap` and `profitCalc_liquidityCapBuying`), so every surface
 * that reads the cap follows it. A chip on the tooltip says which of the three is in force and is clickable, as the
 * P and K chips are.
 */

import config from '../core/config.js';
import { isIronCowCharacter } from './ironcow-valuation.js';

const CAP_SETTING = 'profitCalc_liquidityCap';
const BUYING_SETTING = 'profitCalc_liquidityCapBuying';
const CHIP_CLASS = 'mwi-volume-cap-chip';
const LABELS = { on: 'on', selling: 'selling only', off: 'off' };

/** The tooltip sections whose hourly figures the cap can hold */
const PROFIT_SECTIONS = [
    '.market-profit-injected',
    '.market-multi-action-injected',
    '.mwi-alchemy-instead',
    '.mwi-alchemy-instead-selling',
    '.mwi-craft-instead-selling',
].join(',');

let handlers = null;

/** @returns {'on'|'selling'|'off'} The state the two settings are in */
export function volumeCapMode() {
    if (config.getSetting(CAP_SETTING, true) === false) return 'off';
    return config.getSetting(BUYING_SETTING, true) === false ? 'selling' : 'on';
}

/**
 * Move to the next state. No write leaves a state that is neither the old one nor the new one: coming back on, the
 * buying side is set while the cap is still off.
 */
export function cycleVolumeCap() {
    const mode = volumeCapMode();
    if (mode === 'on') config.setSetting(BUYING_SETTING, false);
    else if (mode === 'selling') config.setSetting(CAP_SETTING, false);
    else {
        if (config.getSetting(BUYING_SETTING, true) === false) config.setSetting(BUYING_SETTING, true);
        config.setSetting(CAP_SETTING, true);
    }
}

const chipText = () => `Volume cap: ${LABELS[volumeCapMode()]} (V)`;

/**
 * Put the chip at the foot of an item tooltip that has a figure the cap could hold, or take it off one that has not.
 * @param {Element} tooltipElement
 */
export function addVolumeCapChip(tooltipElement) {
    const block = tooltipElement.querySelector(
        '[class*="ItemTooltipText_itemTooltipText"], [class*="Collection_tooltipContent"]'
    );
    if (!block) return;
    block.querySelector(`.${CHIP_CLASS}`)?.remove();
    if (isIronCowCharacter()) return;
    const lines = [...block.querySelectorAll(PROFIT_SECTIONS)].map((section) => section.textContent).join(' ');
    if (!lines.includes('/hr')) return;
    // With the price history off only the last hour's trades can cap a figure; a cap turned down keeps its way back
    const applies =
        config.getSetting('market_pooledHistory') === true ||
        volumeCapMode() !== 'on' ||
        /capped|sold last hour/.test(lines);
    if (!applies) return;

    const chip = document.createElement('div');
    chip.className = CHIP_CLASS;
    chip.textContent = chipText();
    chip.style.cssText = 'margin-top: 4px; font-size: 0.85em; opacity: 0.7; cursor: pointer;';
    chip.toolashaTooltip = tooltipElement;
    block.appendChild(chip);
}

/**
 * Make the chip live: a click on it, or V while one is on screen.
 * @param {(tooltipElement: Element) => Promise<void>} redraw - Draw a tooltip's sections again
 */
export function installVolumeCapKey(redraw) {
    if (typeof document === 'undefined' || handlers) return;

    const redrawHeld = async (tooltipElement) => {
        const block = tooltipElement.querySelector(
            '[class*="ItemTooltipText_itemTooltipText"], [class*="Collection_tooltipContent"]'
        );
        // Held at its height, so the popper does not jump while the sections are out
        if (block) block.style.minHeight = `${block.offsetHeight}px`;
        try {
            await redraw(tooltipElement);
        } catch (error) {
            console.error('[VolumeCapKey] Redrawing the tooltip failed:', error);
        } finally {
            if (block) block.style.minHeight = '';
        }
    };

    const flip = () => {
        cycleVolumeCap();
        for (const chip of document.querySelectorAll(`.${CHIP_CLASS}`)) {
            chip.textContent = chipText();
            redrawHeld(chip.toolashaTooltip);
        }
    };

    const onClick = (event) => {
        if (!event.target?.closest?.(`.${CHIP_CLASS}`)) return;
        event.preventDefault();
        event.stopPropagation();
        flip();
    };

    const onKeyDown = (event) => {
        if (event.key?.toLowerCase() !== 'v' || event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.repeat) return;
        // Never steal a keystroke from chat, a price box or any other field being typed into
        const target = event.target;
        const tag = target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
        if (!document.querySelector(`.${CHIP_CLASS}`)) return;
        event.preventDefault();
        flip();
    };

    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    handlers = { onClick, onKeyDown };
}

/** Remove the listeners and any chip on screen. */
export function uninstallVolumeCapKey() {
    if (typeof document === 'undefined' || !handlers) return;
    document.removeEventListener('click', handlers.onClick, true);
    document.removeEventListener('keydown', handlers.onKeyDown, true);
    for (const chip of document.querySelectorAll(`.${CHIP_CLASS}`)) chip.remove();
    handlers = null;
}
