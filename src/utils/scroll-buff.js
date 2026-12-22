/**
 * Scroll buff length, from the game's personal buff table.
 */

import dataManager from '../core/data-manager.js';
import { localTimeOf } from '../core/server-clock.js';

/**
 * Seconds one opened scroll's buff lasts. Opening a scroll while its buff runs adds its full
 * duration, so N scrolls last N times this. Read by scroll item hrid, never by display name.
 * @param {string} itemHrid - Scroll item hrid
 * @returns {number|null} Seconds, or null when the table has no duration for it
 */
export function getScrollBuffSeconds(itemHrid) {
    const buffTypeHrid = dataManager.getItemDetails(itemHrid)?.scrollDetail?.personalBuffTypeHrid;
    if (!buffTypeHrid) return null;
    const map = dataManager.getInitClientData()?.personalBuffTypeDetailMap;
    const detail = map?.[buffTypeHrid] ?? Object.values(map || {}).find((d) => d?.buff?.typeHrid === buffTypeHrid);
    const ns = Number(detail?.buff?.duration);
    return Number.isFinite(ns) && ns > 0 ? ns / 1e9 : null;
}

/**
 * Seconds left on the buff a scroll gives, if it is running on the current character.
 * @param {string} itemHrid - Scroll item hrid
 * @param {number} [now] - Epoch ms
 * @returns {number} 0 when none is running, it has expired, or its expiry cannot be read
 */
export function getScrollBuffRemainingSeconds(itemHrid, now = Date.now()) {
    const buffTypeHrid = dataManager.getItemDetails(itemHrid)?.scrollDetail?.personalBuffTypeHrid;
    const buffs = dataManager.characterData?.characterBuffs;
    if (!buffTypeHrid || !Array.isArray(buffs)) return 0;
    const me = dataManager.getCurrentCharacterId();
    let best = 0;
    for (const buff of buffs) {
        if (buff?.hrid !== buffTypeHrid) continue;
        // Another character's buff (after a switch) is not this one's
        if (me != null && buff.characterID != null && String(buff.characterID) !== String(me)) continue;
        const left = (localTimeOf(Date.parse(buff.expiresAt)) - now) / 1000;
        if (Number.isFinite(left) && left > best) best = left;
    }
    return best;
}
