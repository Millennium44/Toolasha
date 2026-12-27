/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    enabled: true,
    handlers: {},
    listeners: {},
    me: 900030,
    characterBuffs: [],
    initClientData: null,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => game.enabled } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => (game.listeners[event] = handler),
        off: (event) => delete game.listeners[event],
        getInitClientData: () => game.initClientData,
        getCurrentCharacterId: () => game.me,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap[hrid],
        get characterData() {
            return { characterBuffs: game.characterBuffs };
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (game.handlers[type] = handler),
        off: (type) => delete game.handlers[type],
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../utils/overlay-format.js', () => ({
    itemSpriteUrl: () => '/items.svg',
    itemIcon: (hrid) => {
        const node = document.createElement('i');
        node.dataset.item = hrid;
        return node;
    },
}));

import feature, { _instance, BADGES_MARK, readScrollBuffs } from './party-scroll-badges.js';

const scrollType = (id) => ({ buff: { uniqueHrid: `/buff_uniques/personal_${id}`, duration: 1800000000000 } });
const scrollItem = (id, name) => ({ name, scrollDetail: { personalBuffTypeHrid: `/personal_buff_types/${id}` } });

// Logged on the test server 2026-12-26 (three-player Golem Cave): `players` is an array, and a scroll
// states a zero start and its full length
const scrollBuff = (id) => ({
    uniqueHrid: `/buff_uniques/personal_${id}`,
    typeHrid: `/buff_types/${id}`,
    ratioBoost: id === 'damage' ? 0.08 : 0,
    ratioBoostLevelBonus: 0,
    flatBoost: id === 'wisdom' ? 0.2 : 0,
    flatBoostLevelBonus: 0,
    startTime: '0001-01-01T00:00:00Z',
    duration: 1800000000000,
});
const community = {
    '/buff_uniques/combat_community_buff': {
        uniqueHrid: '/buff_uniques/combat_community_buff',
        typeHrid: '/buff_types/combat_drop_quantity',
        startTime: '0001-01-01T00:00:00Z',
        duration: 0,
    },
};
const player = (name, id, scrolls, map = true) => ({
    name,
    character: { id, name },
    ...(map
        ? {
              combatBuffMap: {
                  ...community,
                  ...Object.fromEntries(scrolls.map((s) => [`/buff_uniques/personal_${s}`, scrollBuff(s)])),
              },
          }
        : {}),
});
const newBattle = (...players) => ({ type: 'new_battle', wave: 0, players });

function panel(names, { guild = false, mini = false } = {}) {
    const unit = mini ? 'MiniUnit_miniUnit' : 'CombatUnit_combatUnit';
    const label = mini ? 'MiniUnit_name' : 'CombatUnit_name';
    const tiles = names
        .map((name) => `<div class="${unit}__a"><div class="${label}__b">${name}</div><div class="hp"></div></div>`)
        .join('');
    const area = `<div class="BattlePanel_playersArea__c">${tiles}</div>`;
    document.body.innerHTML = guild ? `<div class="GuildPanel_guildPanel__d">${area}</div>` : area;
}

const rows = () =>
    [...document.querySelectorAll('[class*="_name"]')].map((label) => {
        const row = label.parentElement.querySelector(`[${BADGES_MARK}]`);
        if (!row) return null;
        return [...row.children].map((node) => node.firstElementChild?.dataset.item || node.textContent);
    });

const DAMAGE = '/items/seal_of_damage';
const WISDOM = '/items/seal_of_wisdom';
const [IC3, TEST_IC, IC2] = ['FixtureIC3', 'FixtureTestIC', 'FixtureIC2'];

beforeEach(() => {
    game.enabled = true;
    game.me = 900030;
    game.characterBuffs = [];
    game.initClientData = {
        itemDetailMap: {
            [DAMAGE]: scrollItem('damage', 'Scroll Of Damage'),
            [WISDOM]: scrollItem('wisdom', 'Scroll Of Wisdom'),
        },
        personalBuffTypeDetailMap: {
            '/personal_buff_types/damage': scrollType('damage'),
            '/personal_buff_types/wisdom': scrollType('wisdom'),
        },
    };
    feature.initialize();
});

afterEach(() => {
    feature.cleanup();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('party scroll badges', () => {
    it('reads only the personal buffs, and marks a member without a map as unknown', () => {
        const members = readScrollBuffs(
            newBattle(player(IC3, 1, []), player(TEST_IC, 2, ['damage', 'wisdom']), player(IC2, 3, [], false))
        );
        expect(members.get(IC3).buffs).toEqual([]);
        expect(members.get(TEST_IC).buffs).toEqual(['/buff_uniques/personal_damage', '/buff_uniques/personal_wisdom']);
        expect(members.get(IC2).buffs).toBeNull();
    });

    it('badges each member by name, tells none from unknown, and replaces on the next battle', () => {
        panel([IC3, TEST_IC, IC2, 'FixtureJoiner']);
        game.handlers.new_battle(
            newBattle(player(IC3, 1, []), player(TEST_IC, 2, ['damage']), player(IC2, 3, [], false))
        );
        expect(rows()).toEqual([null, [DAMAGE], ['?'], ['?']]);

        game.handlers.new_battle(newBattle(player(IC3, 1, ['wisdom']), player(TEST_IC, 2, ['damage', 'wisdom'])));
        expect(rows()).toEqual([[WISDOM], [DAMAGE, WISDOM], ['?'], ['?']]);
        expect(document.querySelectorAll(`[${BADGES_MARK}]`)).toHaveLength(4);
    });

    it('shows "?" in a party before any battle message, on mini units too', () => {
        panel([IC3, IC2], { mini: true });
        _instance.draw();
        expect(rows()).toEqual([['?'], ['?']]);
    });

    it('states time left for your own character only', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-26T23:50:00Z'));
        game.characterBuffs = [
            { characterID: 900030, hrid: '/personal_buff_types/damage', expiresAt: '2026-12-27T00:14:00Z' },
        ];
        panel([IC3, TEST_IC]);
        game.handlers.new_battle(newBattle(player(IC3, 1, ['damage']), player(TEST_IC, 900030, ['damage'])));
        const titles = [...document.querySelectorAll(`[${BADGES_MARK}] > span`)].map((node) => node.title);
        expect(titles).toEqual(['Scroll Of Damage', 'Scroll Of Damage, 24m left']);
    });

    it('draws nothing solo, and takes its rows out when the party shrinks to one', () => {
        panel([IC3, IC2]);
        game.handlers.new_battle(newBattle(player(IC3, 1, ['damage']), player(IC2, 3, ['damage'])));
        document.querySelectorAll('[class*="CombatUnit_combatUnit"]')[1].remove();
        _instance.draw();
        expect(rows()).toEqual([null]);
        expect(_instance.ticking).toBe(false);
    });

    it('never draws on a spectated guild trial', () => {
        panel([IC3, IC2], { guild: true });
        game.handlers.new_battle(newBattle(player(IC3, 1, ['damage']), player(IC2, 3, ['damage'])));
        expect(rows()).toEqual([null, null]);
    });

    it('clears everything on a character switch and on disable', () => {
        panel([IC3, IC2]);
        const battle = newBattle(player(IC3, 1, ['damage']), player(IC2, 3, []));
        game.handlers.new_battle(battle);
        game.listeners.character_switching();
        expect(document.querySelector(`[${BADGES_MARK}]`)).toBeNull();
        expect(_instance.members.size).toBe(0);

        game.handlers.new_battle(battle);
        feature.cleanup();
        expect(document.querySelector(`[${BADGES_MARK}]`)).toBeNull();
        expect(game.handlers.new_battle).toBeUndefined();
        expect(game.listeners.character_switching).toBeUndefined();
        expect(_instance.ticking).toBe(false);
    });

    it('does nothing with the setting off', () => {
        feature.cleanup();
        game.enabled = false;
        feature.initialize();
        expect(game.handlers.new_battle).toBeUndefined();
    });
});
