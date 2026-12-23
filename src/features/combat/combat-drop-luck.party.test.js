/** @vitest-environment happy-dom */
/**
 * Party luck through the real `new_battle` handler, the real drop model and the
 * real distribution. `combat-drop-luck.test.js` mocks all three, so nothing in it
 * can say whether the right player's figures reach the model.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ rows: {}, actionDetail: null, monsters: {}, looted: [] }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, COLOR_TEXT_PRIMARY: '#fff', getSettingValue: () => 'full' },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [{ id: 1, ordinal: 0, actionHrid: '/actions/combat/zone', difficultyTier: 0 }],
        getCurrentCharacterId: () => 'me',
        getActionDetails: () => game.actionDetail,
        getInitClientData: () => ({ combatMonsterDetailMap: game.monsters }),
    },
}));
vi.mock('../../utils/market-data.js', () => ({ onProfitPriceInputsChange: () => {}, getItemPrice: () => 100 }));
vi.mock('./dungeon-tracker.js', () => ({ default: { onUpdate: () => {}, offUpdate: () => {} } }));
vi.mock('./dungeon-tracker-storage.js', () => ({ default: { getRunsForCharacter: async () => [] } }));
vi.mock('../../utils/yield-to-browser.js', () => ({ yieldToBrowser: async () => {} }));
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (row) => {
        game.rows[row.key] = row;
    },
    rowOption: () => false,
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => ({ players: game.looted }) },
}));

const { default: combatDropLuck } = await import('./combat-drop-luck.js');

/** Seven equal skills, which is a Combat Level of that same figure */
const details = (level) => ({
    combatLevel: level,
    staminaLevel: level,
    intelligenceLevel: level,
    attackLevel: level,
    defenseLevel: level,
    meleeLevel: level,
    rangedLevel: level,
    magicLevel: level,
    combatStats: {},
});

/**
 * One `new_battle`, and the collector's reading of the same message.
 * @param {Array<[string, string, number, number]>} party - Character id, name, combat level, items looted
 * @returns {Promise<Object>} The analysis of it
 */
async function analyse(party) {
    const lootOf = (count) => ({ '/item_locations/x::/items/a::0': { itemHrid: '/items/a', count } });
    game.looted = party.map(([id, name, , count]) => ({
        name,
        isCurrentPlayer: id === 'me',
        loot: lootOf(count),
        combatStats: {},
    }));
    combatDropLuck.isInitialized = true;
    combatDropLuck.liveAt = Date.now();
    combatDropLuck._rememberContext({
        battleId: 1001,
        players: party.map(([id, name, level, count]) => ({
            character: { id, name },
            combatDetails: details(level),
            totalLootMap: lootOf(count),
        })),
    });
    const mine = party.find(([id]) => id === 'me');
    return combatDropLuck._analyse(lootOf(mine[3]));
}

beforeEach(() => {
    // 1,000 kills owe 500 items: 250 each in a party of two
    game.monsters = {
        '/monsters/grunt': { dropTable: [{ itemHrid: '/items/a', dropRate: 0.5, minCount: 1, maxCount: 1 }] },
    };
    game.actionDetail = {
        combatZoneInfo: {
            isDungeon: false,
            fightInfo: {
                randomSpawnInfo: {
                    spawns: [{ combatMonsterHrid: '/monsters/grunt', rate: 1, strength: 1 }],
                    maxSpawnCount: 1,
                    maxTotalStrength: 1,
                },
            },
        },
    };
});

describe('the party TOTAL', () => {
    test('is the party’s haul in the party’s distribution, not this character’s own luck', async () => {
        // The viewer badly short, their friend as far over: an ordinary run for the party
        const result = await analyse([
            ['me', 'Mine', 100, 215],
            ['p2', 'High', 100, 285],
        ]);

        expect(result.percentile).toBeLessThan(0.05);
        expect(result.party.income).toBe(500 * 100);
        expect(result.party.expected).toBeCloseTo(500 * 100, 0);
        expect(result.party.percentile).toBeGreaterThan(0.4);
        expect(result.party.percentile).toBeLessThan(0.6);

        const container = document.createElement('div');
        game.rows.luck.render(container);
        const own = `${(result.percentile * 100).toFixed(1)}%`;
        expect(container.textContent.split(own)).toHaveLength(2);
        expect(container.textContent).toContain(`TOTAL${(result.party.percentile * 100).toFixed(1)}%`);
    });
});
