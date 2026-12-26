/**
 * Scroll badges on the party's combat tiles: which Labyrinth scrolls each member has running.
 *
 * `new_battle` states a `combatBuffMap` for every party member, teammates included, and a running scroll is
 * an entry keyed `/buff_uniques/personal_*` (measured on the test server 2026-12-26, three members). What it
 * does not state is time: every such entry carries `startTime: 0001-01-01T00:00:00Z` and the scroll type's
 * full 30 minutes, so there is no countdown for anyone but the local character, whose `characterBuffs` carry
 * `expiresAt`. `battle_updated` carries no buff map, so a scroll opened or ending mid-wave shows at the next
 * `new_battle`, and this is a snapshot that each `new_battle` replaces.
 *
 * A member the last `new_battle` did not describe (none seen yet, a joiner, or an entry without a map) gets a
 * "?" rather than looking scroll-less. A member who has none gets nothing. A fight with one player tile draws
 * nothing, which covers solo play and the labyrinth; a spectated guild trial is never drawn on.
 *
 * The idea of showing teammates' scrolls is KikiMeter's (MIT, third-party/kikimeter/); no code was taken.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { itemIcon, itemSpriteUrl } from '../../utils/overlay-format.js';
import { getScrollBuffRemainingSeconds } from '../../utils/scroll-buff.js';
import { GAME } from '../../utils/selectors.js';
import { isTrialArea, needsSeating } from './combat-unit-buff-bars.js';

const SETTING = 'combatPartyScrollBadges';
const PLAYERS_AREA = '[class*="BattlePanel_playersArea"]';
const PERSONAL_PREFIX = '/buff_uniques/personal_';
const ICON_PX = 12;
export const REFRESH_MS = 1000;

/** Marks a badge row as ours; the `data-toolasha` prefix is what `needsSeating` yields to */
export const BADGES_MARK = 'data-toolasha-scroll-badges';

/**
 * Who has what, from a `new_battle`.
 * @param {Object} payload - A `new_battle` message
 * @returns {Map<string, {characterId: number|null, buffs: string[]|null}>} Name to the personal buffs
 *   they have running; `buffs` is null when the message carried no map for them
 */
export function readScrollBuffs(payload) {
    const members = new Map();
    for (const player of Object.values(payload?.players || {})) {
        const name = player?.name || player?.character?.name;
        if (!name) continue;
        const map = player.combatBuffMap;
        members.set(name, {
            characterId: player.character?.id ?? null,
            buffs: map ? Object.keys(map).filter((key) => key.startsWith(PERSONAL_PREFIX)) : null,
        });
    }
    return members;
}

/**
 * The scroll item behind each personal buff, from the game's own tables.
 * @returns {Map<string, {itemHrid: string, name: string}>|null} Null while the game data is not loaded
 */
function scrollsByBuff() {
    const data = dataManager.getInitClientData?.();
    const types = data?.personalBuffTypeDetailMap;
    if (!types || !data.itemDetailMap) return null;
    const scrolls = new Map();
    for (const [itemHrid, item] of Object.entries(data.itemDetailMap)) {
        const uniqueHrid = types[item?.scrollDetail?.personalBuffTypeHrid]?.buff?.uniqueHrid;
        if (uniqueHrid) scrolls.set(uniqueHrid, { itemHrid, name: item.name });
    }
    return scrolls;
}

class PartyScrollBadges {
    constructor() {
        this.isInitialized = false;
        this.timers = createTimerRegistry();
        this.ticking = false;
        this.members = new Map();
        this.scrolls = null;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(SETTING)) return;
        this.isInitialized = true;

        this.onNewBattle = (payload) => this._guard(() => this._newBattle(payload));
        this.onCharacterSwitching = () => this._guard(() => this._standDown());
        webSocketHook.on('new_battle', this.onNewBattle);
        dataManager.on?.('character_switching', this.onCharacterSwitching);

        this.unregisterClass = domObserver.onClass(
            'PartyScrollBadges',
            ['BattlePanel_playersArea', 'CombatUnit_combatUnit', 'MiniUnit_miniUnit'],
            () => this._guard(() => this.draw())
        );
        this.unregisterReady = domObserver.onReady('PartyScrollBadgesCatchUp', () => this._guard(() => this.draw()));
    }

    disable() {
        if (this.onNewBattle) webSocketHook.off('new_battle', this.onNewBattle);
        if (this.onCharacterSwitching) dataManager.off?.('character_switching', this.onCharacterSwitching);
        this.onNewBattle = null;
        this.onCharacterSwitching = null;
        this.unregisterClass?.();
        this.unregisterClass = null;
        this.unregisterReady?.();
        this.unregisterReady = null;
        this._standDown();
        this.scrolls = null;
        this.isInitialized = false;
    }

    _guard(work) {
        try {
            work();
        } catch (error) {
            console.error('[PartyScrollBadges] Failed:', error);
        }
    }

    _standDown() {
        this.members = new Map();
        this._stopTicking();
        for (const row of document.querySelectorAll(`[${BADGES_MARK}]`)) row.remove();
    }

    _newBattle(payload) {
        this.members = readScrollBuffs(payload);
        this.draw();
    }

    _stopTicking() {
        if (!this.ticking) return;
        this.ticking = false;
        this.timers.clearAll();
    }

    /**
     * Ticks only while a party's tiles are on screen: React swaps a tile's name in place when the party
     * changes, and your own time left moves.
     */
    _startTicking() {
        if (this.ticking) return;
        this.ticking = true;
        this.timers.registerInterval(
            setInterval(() => {
                if (document.hidden) return;
                this._guard(() => this.draw());
            }, REFRESH_MS),
            'partyScrollBadges.tick'
        );
    }

    draw() {
        let own = null;
        for (const area of document.querySelectorAll(PLAYERS_AREA)) {
            if (isTrialArea(area)) {
                for (const row of area.querySelectorAll(`[${BADGES_MARK}]`)) row.remove();
            } else if (!own) own = area;
        }
        const tiles = own ? [...own.querySelectorAll(`${GAME.COMBAT_UNIT}, ${GAME.MINI_UNIT}`)] : [];
        const party = tiles.length > 1;
        for (const tile of tiles) this._drawTile(tile, party);
        if (party) this._startTicking();
        else this._stopTicking();
    }

    /**
     * The icons (or "?") one tile should carry, as data.
     * @param {string} name - The tile's name
     * @returns {Array<{id: string, itemHrid: string|null, title: string}>}
     */
    _badges(name) {
        const member = this.members.get(name);
        this.scrolls = this.scrolls || scrollsByBuff();
        if (!member?.buffs || !this.scrolls) {
            const title = `Scrolls of ${name} not known yet: the game sends them when a wave starts`;
            return [{ id: 'unknown', itemHrid: null, title }];
        }
        const own = String(member.characterId) === String(dataManager.getCurrentCharacterId?.());
        const badges = [];
        for (const key of member.buffs) {
            const scroll = this.scrolls.get(key);
            if (!scroll) continue;
            const left = own ? getScrollBuffRemainingSeconds(scroll.itemHrid) : 0;
            const time = left > 0 ? `, ${Math.ceil(left / 60)}m left` : '';
            badges.push({ id: scroll.itemHrid, itemHrid: scroll.itemHrid, title: `${scroll.name}${time}` });
        }
        return badges;
    }

    _drawTile(tile, party) {
        const name = (
            tile.querySelector(GAME.COMBAT_UNIT_NAME) || tile.querySelector(GAME.MINI_UNIT_NAME)
        )?.textContent?.trim();
        let row = tile.querySelector(`:scope > [${BADGES_MARK}]`);
        const badges = party && name ? this._badges(name) : [];
        if (badges.length === 0) {
            row?.remove();
            return;
        }

        if (!row) {
            row = document.createElement('div');
            row.setAttribute(BADGES_MARK, '1');
            // In the tile's flow like the buff bars, and able to wrap so it never widens the card
            Object.assign(row.style, {
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'center',
                gap: '2px',
                width: '100%',
                minWidth: '0',
                lineHeight: '1',
                padding: '1px 0',
            });
        }
        if (needsSeating(tile, row)) tile.appendChild(row);

        const sheet = itemSpriteUrl() ? '1' : '0';
        const signature = sheet + badges.map((badge) => badge.id).join(' ');
        if (row.dataset.badges !== signature) {
            row.dataset.badges = signature;
            row.replaceChildren(...badges.map((badge) => this._badge(badge)));
        }
        badges.forEach((badge, index) => {
            const node = row.children[index];
            if (node.title !== badge.title) node.title = badge.title;
        });
    }

    _badge(badge) {
        const node = document.createElement('span');
        Object.assign(node.style, { display: 'inline-flex', minWidth: `${ICON_PX}px`, justifyContent: 'center' });
        if (badge.itemHrid) node.appendChild(itemIcon(badge.itemHrid, ICON_PX));
        else {
            node.textContent = '?';
            Object.assign(node.style, { fontSize: '10px', fontWeight: 'bold', opacity: '0.6' });
        }
        return node;
    }
}

const partyScrollBadges = new PartyScrollBadges();

/** The singleton, exposed for tests. */
export { partyScrollBadges as _instance };

export default {
    name: 'Party Scroll Badges',
    initialize: () => partyScrollBadges.initialize(),
    cleanup: () => partyScrollBadges.disable(),
};
