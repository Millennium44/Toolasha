/**
 * The monster -> zone index cache is built once, at initialize. A game patch swaps a whole new copy of the client data
 * into the data manager mid-session; a task naming a monster added by the patch must still find its zone.
 */
import { describe, it, expect, vi } from 'vitest';

const game = vi.hoisted(() => ({ initClientData: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        SCRIPT_COLOR_MAIN: '#8bc34a',
        getSetting: () => true,
        onSettingChange: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => game.initClientData } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: { register: () => () => {}, onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));

import zoneIndices from './zone-indices.js';

/** A combat zone as `actionDetailMap` carries it */
const zone = (name, category, bosses = []) => ({
    hrid: `/actions/combat/${name}`,
    type: '/action_types/combat',
    name: name.replace(/_/g, ' '),
    category,
    combatZoneInfo: {
        fightInfo: { bossSpawns: bosses.map((m) => ({ combatMonsterHrid: `/monsters/${m}` })) },
    },
});

const clientData = (withDragon) => ({
    versionTimestamp: withDragon ? '2026-12-04T05:50:49Z' : '2026-11-20T14:50:44Z',
    actionCategoryDetailMap: {
        '/action_categories/combat/smelly_planet': { sortIndex: 1 },
        '/action_categories/combat/dragon_realm': { sortIndex: 12 },
    },
    actionDetailMap: {
        '/actions/combat/fly': zone('fly', '/action_categories/combat/smelly_planet', ['jerry']),
        ...(withDragon
            ? {
                  '/actions/combat/dragon_lair': zone('dragon_lair', '/action_categories/combat/dragon_realm', [
                      'elder_dragon',
                  ]),
              }
            : {}),
    },
});

describe('zone index cache across a game data swap', () => {
    it('rebuilds from the new client data when the data manager holds a different copy', () => {
        game.initClientData = clientData(false);
        zoneIndices.buildMonsterZoneCache();
        expect(zoneIndices.getZoneIndexForMonster('Jerry')).toBe(1);
        expect(zoneIndices.getZoneIndexForMonster('Elder Dragon')).toBeNull();

        game.initClientData = clientData(true);

        expect(zoneIndices.getZoneIndexForMonster('Elder Dragon')).toBe(12);
        expect(zoneIndices.getZoneIndexForMonster('Jerry')).toBe(1);
    });
});
