/**
 * The party list shown before anything is exported: in a profile's score panel and in the game's View
 * Loadout window, one line per member saying what the Metz import holds of them. Its rows are the
 * "Export Full Party" preview's (`describePartyProfiles` and {@link partyMemberLabel}).
 *
 * Drawn only for a character in a party. It redraws when the roster or a party slot changes and when a
 * View Loadout is captured; a viewed profile redraws the score panel itself.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import { describePartyProfiles } from '../combat/combat-sim-export-metz.js';
import { getProfileList } from '../combat/combat-sim-export.js';
import { formatProfileAge, profileAgeMs } from '../../utils/shared-profile-status.js';
import { findLoadoutModals, onLoadoutCaptured } from '../../utils/view-loadout.js';

export const PARTY_EXPORT_LIST_CLASS = 'toolasha-party-export-list';

const MODAL_CLASSES = [
    'SharableProfile_modalContainer',
    'SharableProfile_modalContent',
    'Modal_modalContainer',
    'Modal_modalContent',
];

/**
 * How a member's export stands, as the "Export Full Party" preview words it.
 * @param {Object} member - A `describePartyProfiles` row
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function partyMemberLabel(member, now = Date.now()) {
    if (!member.status.found) return 'missing, left out';
    if (member.gearSource === 'loadout') {
        return `View Loadout, ${formatProfileAge(profileAgeMs(member.loadoutCapturedAt, now))}`;
    }
    const age = formatProfileAge(member.status.ageMs);
    return member.status.gearless ? `no gear, ${age}` : age;
}

/**
 * The loadout a member's party slot names.
 * @param {string|number} characterId
 * @returns {number|string|null} 0 for none selected; null when the slot map does not say (the game
 *   empties it for a whole dungeon)
 */
function slotLoadoutId(characterId) {
    const slots = Object.values(dataManager.characterData?.partyInfo?.partySlotMap || {});
    const slot = slots.find((entry) => String(entry?.characterID) === String(characterId));
    return slot?.characterLoadoutID ?? null;
}

/**
 * What the group loadout adds to a member's line.
 * @param {Object} member - A `describePartyProfiles` row
 * @param {number|string|null} selectedId - {@link slotLoadoutId}
 * @returns {string|null} null when there is nothing to do, or nothing is known
 */
export function partyLoadoutNote(member, selectedId) {
    if (selectedId === null) return null;
    if (!selectedId) return 'no loadout selected';
    if (member.loadoutCapturedAt === null) return 'not viewed yet';
    const viewed = member.loadoutSlotId;
    return viewed && String(viewed) !== String(selectedId) ? 'changed since you viewed it' : null;
}

class PartyExportList {
    /**
     * @param {Object} options
     * @param {() => Promise<boolean>} options.isShown - False when the chosen export reads no party loadouts
     */
    constructor({ isShown }) {
        this.isShown = isShown;
        this.targets = new Map(); // element -> the profile on screen there, or null
        this.cleanups = [];
        this.timer = null;
        this.generation = 0;
    }

    /** Listen for what changes the list. Idempotent. */
    start() {
        if (this.cleanups.length) return;
        const refresh = () => this.refresh();
        const clear = () => this.clear();
        dataManager.on?.('party_roster_updated', refresh);
        dataManager.on?.('character_switching', clear);
        // A slot's loadout changes without the roster changing
        webSocketHook.on('party_updated', refresh);
        this.cleanups = [
            () => dataManager.off?.('party_roster_updated', refresh),
            () => dataManager.off?.('character_switching', clear),
            () => webSocketHook.off('party_updated', refresh),
            onLoadoutCaptured(refresh),
            domObserver.onClass('PartyExportList', MODAL_CLASSES, () => this.mountInLoadoutModals(), {
                debounce: true,
                debounceDelay: 100,
            }),
        ];
        this.mountInLoadoutModals();
    }

    /** Stop listening and remove every list. */
    stop() {
        for (const cleanup of this.cleanups) cleanup?.();
        this.cleanups = [];
        this.clear();
    }

    /** Remove every list and drop whatever is still being drawn. */
    clear() {
        this.generation++;
        clearTimeout(this.timer);
        this.timer = null;
        for (const element of this.targets.keys()) element.remove();
        this.targets.clear();
    }

    mountInLoadoutModals() {
        if (typeof document === 'undefined') return;
        for (const modal of findLoadoutModals()) {
            if (modal.container.querySelector(`.${PARTY_EXPORT_LIST_CLASS}`)) continue;
            const element = document.createElement('div');
            element.style.cssText = 'margin: 8px auto 0; max-width: 300px; padding: 0 8px; box-sizing: border-box;';
            const loadout = modal.container.querySelector('[class*="SharableProfile_loadoutContainer"]');
            if (loadout) loadout.insertAdjacentElement('afterend', element);
            else (modal.title.closest('[class*="modalContent"]') || modal.container).appendChild(element);
            this.mount(element);
        }
    }

    /**
     * Keep a list drawn in an element.
     * @param {HTMLElement} element - Filled, and hidden whenever there is nothing to list
     * @param {Object|null} [viewed] - The profile on screen, as a `profile_list` entry. It is still being
     *   written to the cache as it is shown, so it stands in for whatever the list holds of them
     */
    mount(element, viewed = null) {
        element.classList.add(PARTY_EXPORT_LIST_CLASS);
        element.style.display = 'none';
        // A closed window's list would otherwise be held until the next change
        for (const other of this.targets.keys()) {
            if (!other.isConnected) this.targets.delete(other);
        }
        this.targets.set(element, viewed);
        this.draw(element);
    }

    /** Redraw every list, once the handlers of the event that asked for it have all run. */
    refresh() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            for (const element of this.targets.keys()) {
                if (element.isConnected) this.draw(element);
                else this.targets.delete(element);
            }
        }, 0);
    }

    async draw(element) {
        const generation = this.generation;
        const sequence = (element._drawSequence = (element._drawSequence || 0) + 1);
        const characterId = dataManager.getCurrentCharacterId?.();
        try {
            const shown = await this.isShown();
            let profiles = shown ? await getProfileList() : [];
            if (generation !== this.generation || sequence !== element._drawSequence) return;
            if (!element.isConnected || dataManager.getCurrentCharacterId?.() !== characterId) return;

            const viewed = this.targets.get(element);
            if (viewed) {
                const others = profiles.filter((p) => String(p.characterID) !== String(viewed.characterID));
                profiles = [viewed, ...others];
            }
            const now = Date.now();
            const characterData = dataManager.characterData;
            const members = shown ? describePartyProfiles(characterData, profiles, now, { sharedLoadouts: true }) : [];
            element.replaceChildren();
            element.style.display = members.length ? 'block' : 'none';
            if (!members.length) return;

            const title = document.createElement('div');
            title.textContent = 'Party in the Metz import';
            title.style.cssText = `font-size: 0.7rem; font-weight: bold; color: ${config.COLOR_ACCENT};`;
            element.appendChild(title);
            element.appendChild(this.line(characterData?.character?.name || 'You', 'you, as worn now', false));
            for (const member of members) {
                const note = member.status.found ? partyLoadoutNote(member, slotLoadoutId(member.characterId)) : null;
                const label = partyMemberLabel(member, now);
                const attention =
                    (member.warning && member.warning.level !== 'loadout') ||
                    (note !== null && note !== 'no loadout selected');
                // The loadout state first: it is what to act on
                element.appendChild(this.line(member.name, note ? `${note} · ${label}` : label, attention));
            }
        } catch (error) {
            console.error('[PartyExportList] Drawing the party list failed:', error);
        }
    }

    /**
     * One member. A status that does not fit beside the name goes under it whole: the game's own
     * View Loadout panel is about 228 px wide, and a cut line has no hover on touch.
     * @param {string} name
     * @param {string} status
     * @param {boolean} attention
     * @returns {HTMLDivElement}
     */
    line(name, status, attention) {
        const row = document.createElement('div');
        row.title = `${name}: ${status}`;
        row.style.cssText =
            'display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: 6px; font-size: 0.7rem; ' +
            `line-height: 1.5; min-width: 0; color: ${attention ? config.COLOR_WARNING : '#ddd'};`;
        const who = document.createElement('span');
        who.textContent = name;
        who.style.cssText = 'max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
        const what = document.createElement('span');
        what.textContent = status;
        what.style.cssText = 'max-width: 100%; margin-left: auto; text-align: right; overflow-wrap: anywhere;';
        row.append(who, what);
        return row;
    }
}

export default PartyExportList;
