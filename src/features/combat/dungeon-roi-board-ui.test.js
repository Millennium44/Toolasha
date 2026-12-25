/** @vitest-environment happy-dom
 *
 * The ROI board as drawn: rows from the live modules (mocked), sim marks where
 * the sim spoke, sortable headers and the tier/party filters.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const DEN = '/actions/combat/chimerical_den';
const COVE = '/actions/combat/pirate_cove';

const state = vi.hoisted(() => ({
    runs: [],
    sessions: [],
    snapshot: null,
    latestCombat: null,
    battleData: null,
    settings: {},
    characterGameMode: 'standard',
    missingRewardTable: null,
    /** estimated-content counts per chest, and the firm (real-priced) value the calculator returns */
    chestCounts: {},
    cachedOverride: {},
    ownPrice: {},
    firmValue: 0,
    tokenEstimated: false,
    keysEstimated: false,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
        getSetting: () => false,
    },
}));

vi.mock('../../core/data-manager.js', () => {
    const actionDetailMap = {
        [DEN]: {
            type: '/action_types/combat',
            name: 'Chimerical Den',
            maxDifficulty: 1,
            sortIndex: 1,
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: {
                    maxWaves: 50,
                    keyItemHrid: '/items/chimerical_entry_key',
                    rewardDropTable: [
                        { itemHrid: '/items/chimerical_chest', dropRate: 1, minCount: 1, maxCount: 1 },
                        {
                            itemHrid: '/items/chimerical_refinement_chest',
                            dropRate: 0.02,
                            dropRatePerDifficultyTier: 0.01,
                            minCount: 1,
                            maxCount: 1,
                        },
                        { itemHrid: '/items/chimerical_token', dropRate: 1, minCount: 40, maxCount: 40 },
                    ],
                },
            },
        },
        [COVE]: {
            type: '/action_types/combat',
            name: 'Pirate Cove',
            maxDifficulty: 0,
            sortIndex: 2,
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: {
                    maxWaves: 65,
                    keyItemHrid: '/items/pirate_entry_key',
                    rewardDropTable: [
                        { itemHrid: '/items/pirate_chest', dropRate: 1, minCount: 1, maxCount: 1 },
                        { itemHrid: '/items/pirate_token', dropRate: 1, minCount: 50, maxCount: 50 },
                    ],
                },
            },
        },
        '/actions/combat/fly': { type: '/action_types/combat', name: 'Fly', combatZoneInfo: { isDungeon: false } },
    };
    const items = {
        '/items/chimerical_chest': { name: 'Chimerical Chest', isOpenable: true },
        '/items/chimerical_refinement_chest': { name: 'Chimerical Refinement Chest', isOpenable: true },
        '/items/pirate_chest': { name: 'Pirate Chest', isOpenable: true },
        '/items/chimerical_entry_key': { name: 'Chimerical Entry Key' },
        '/items/chimerical_chest_key': { name: 'Chimerical Chest Key' },
        '/items/pirate_entry_key': { name: 'Pirate Entry Key' },
        '/items/pirate_chest_key': { name: 'Pirate Chest Key' },
        '/items/donut': { name: 'Donut', sellPrice: 40 },
    };
    return {
        default: {
            getInitClientData: () => ({ actionDetailMap }),
            getActionDetails: (hrid) => actionDetailMap[hrid] || null,
            getItemDetails: (hrid) => items[hrid] || null,
            getCurrentCharacterId: () => 'me',
            getCurrentCharacterName: () => 'Me',
            getCurrentCharacterGameMode: () => state.characterGameMode,
            get battleData() {
                return state.battleData;
            },
        },
    };
});

vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => (state.unpricedItems?.includes(hrid) ? null : { ask: 200, bid: 180 }) },
}));

vi.mock('../settings/custom-price-overrides.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCustomPrice: (hrid, _level, side) => (side === 'buy' ? (state.customBuy?.[hrid] ?? null) : null),
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        getCachedValue: (hrid) =>
            hrid in state.cachedOverride
                ? state.cachedOverride[hrid]
                : hrid.includes('refinement')
                  ? 50_000
                  : hrid.endsWith('_chest')
                    ? 20_000
                    : null,
        calculateSingleContainer: () => null,
        getContainerCounts: (hrid) => state.chestCounts[hrid] || { missingCount: 0, estimatedCount: 0 },
        calculateFirmContainerValue: () => state.firmValue,
        resolveSellSideValue: (hrid) => state.ownPrice?.[hrid] ?? null,
    },
}));

vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    // The sim's own expected-drop routine, as the real one reads a one-completion result
    calculateExpectedDrops: (simResult, gameData, playerHrid) => {
        if (state.missingRewardTable === simResult.zoneName) return null;
        const table = gameData.actionDetailMap[simResult.zoneName].combatZoneInfo.dungeonInfo.rewardDropTable;
        const chests = (5 / simResult.numberOfPlayers) * (1 + (simResult.combatDropQuantity[playerHrid] || 0));
        const out = new Map();
        for (const drop of table) {
            const rate = drop.dropRate + (drop.dropRatePerDifficultyTier || 0) * simResult.difficultyTier;
            const avg = (drop.minCount + drop.maxCount) / 2;
            out.set(drop.itemHrid, rate >= 1 ? chests * avg : rate * avg);
        }
        return out;
    },
    taxedDropValue: (hrid, value) => value * 0.95,
}));

vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => state.latestCombat },
}));

vi.mock('../combat-stats/combat-session-history.js', () => ({
    loadSessions: async () => state.sessions,
}));

vi.mock('./dungeon-tracker-storage.js', () => ({
    default: {
        getAllRuns: async () => state.runs,
        getDungeonInfo: () => null,
    },
    filterRunsForCharacter: (runs) => runs,
    currentCharacter: () => ({ id: 'me', name: 'Me' }),
}));

vi.mock('../../utils/all-zones-snapshot.js', () => ({
    loadAllZonesSnapshot: async () => state.snapshot,
}));

vi.mock('../../utils/key-cost.js', () => ({
    describeKeyCosts: (hrids) =>
        new Map(
            hrids.map((hrid) => [
                hrid,
                {
                    itemHrid: hrid,
                    unitCost: hrid.endsWith('_entry_key') ? 3_000 : 1_000,
                    estimated: state.keysEstimated,
                },
            ])
        ),
}));

vi.mock('../../utils/token-valuation.js', () => ({
    SEAL_HRIDS: new Set(),
    calculateLabyrinthItemValue: () => null,
    DUNGEON_TOKEN_HRIDS: new Set([
        '/items/chimerical_token',
        '/items/sinister_token',
        '/items/enchanted_token',
        '/items/pirate_token',
    ]),
    calculateDungeonTokenValue: () => 100,
    calculateDungeonTokenValueDetail: () => ({
        value: 100,
        itemHrid: null,
        via: 'shop',
        estimated: state.tokenEstimated,
    }),
    calculateLabyrinthTokenValueDetail: () => null,
}));

const { default: DungeonRoiBoardUI, listDungeons, rewardsPerCompletion } = await import('./dungeon-roi-board-ui.js');
const dataManager = (await import('../../core/data-manager.js')).default;
const { formatKMB } = await import('../../utils/formatters.js');

function run(dungeonName, tier, durationMs, team = ['Me']) {
    return { dungeonName, tier, duration: durationMs, team, teamKey: team.join(',') };
}

/** A one-hour session that burned `consumed` donuts, for the measured-consumable-price tests. */
function sessionWithConsumable(consumed) {
    return {
        actionHrid: DEN,
        durationSeconds: 3600,
        players: [{ isCurrentPlayer: true, consumables: [{ itemHrid: '/items/donut', consumed }], experience: {} }],
    };
}

/** A tracker panel with only the section the board draws into. */
function panel() {
    const container = document.createElement('div');
    container.innerHTML = '<div id="mwi-dt-roi-container"></div>';
    document.body.appendChild(container);
    return container;
}

function rowTexts(container) {
    return [...container.querySelectorAll('.mwi-dt-roi-row')].map((tr) => tr.firstChild.textContent);
}

beforeEach(() => {
    state.runs = [];
    state.sessions = [];
    state.snapshot = null;
    state.latestCombat = null;
    state.battleData = null;
    state.settings = {};
    state.characterGameMode = 'standard';
    state.unpricedItems = [];
    state.missingRewardTable = null;
    state.chestCounts = {};
    state.cachedOverride = {};
    state.ownPrice = {};
    state.firmValue = 0;
    state.tokenEstimated = false;
    state.keysEstimated = false;
});

afterEach(() => {
    document.body.innerHTML = '';
});

describe('gathering', () => {
    test('lists only dungeons, in data order, with waves and tiers', () => {
        expect(listDungeons()).toEqual([
            { hrid: DEN, name: 'Chimerical Den', maxWaves: 50, maxDifficulty: 1, sortIndex: 1 },
            { hrid: COVE, name: 'Pirate Cove', maxWaves: 65, maxDifficulty: 0, sortIndex: 2 },
        ]);
    });

    test('rewards per completion go through the sim adapter with a one-completion result', () => {
        const rewards = rewardsPerCompletion(DEN, 1, 5, 0.2);
        expect(rewards.get('/items/chimerical_chest')).toBeCloseTo(1.2);
        expect(rewards.get('/items/chimerical_refinement_chest')).toBeCloseTo(0.03);
        expect(rewards.get('/items/chimerical_token')).toBeCloseTo(48);
    });

    test('an unloaded dungeon reward table is unknown rather than an empty payout', () => {
        const dungeonInfo = dataManager.getInitClientData().actionDetailMap[DEN].combatZoneInfo.dungeonInfo;
        const table = dungeonInfo.rewardDropTable;
        delete dungeonInfo.rewardDropTable;
        try {
            expect(rewardsPerCompletion(DEN, 0, 1, 0)).toBeNull();
        } finally {
            dungeonInfo.rewardDropTable = table;
        }
    });
});

describe('drawing', () => {
    test('an unavailable reward table shows unknown revenue, keys, and net', async () => {
        state.missingRewardTable = DEN;
        state.snapshot = {
            zones: [
                {
                    zoneHrid: DEN,
                    difficultyTier: 0,
                    dungeon: { completions: 10, simHours: 1, partySize: 1, consumableCostPerHour: 3600 },
                },
            ],
        };
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const den = [...container.querySelectorAll('.mwi-dt-roi-row')].find(
            (tr) => tr.firstChild.textContent === 'Chimerical Den T0'
        );
        expect(den.children[4].textContent).toBe('—');
        expect(den.children[5].textContent).toBe('—');
        expect(den.children[6].textContent).toBe('—');
        expect(den.children[8].textContent).toBe('—');
        expect(den.children[8].title).toContain('reward table is unavailable');
    });

    test('one row per dungeon and tier, sorted by gold/hr, measured where there are runs', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000), run('Chimerical Den', 0, 660_000)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        expect(container.textContent).not.toContain('could not be drawn');
        const table = container.querySelector('#mwi-dt-roi-table');
        expect(table).not.toBeNull();
        expect(rowTexts(container)).toEqual(['Chimerical Den T0', 'Chimerical Den T1', 'Pirate Cove T0']);

        const den0 = container.querySelector('.mwi-dt-roi-row');
        const cells = [...den0.children].map((td) => td.textContent);
        expect(cells[1]).toBe('2'); // runs
        expect(cells[2]).toBe('10:30'); // median of 10:00 and 11:00
        expect(cells[11]).toBe('low');
        // Measured rows carry no sim mark
        expect(den0.textContent).not.toContain('sim');
    });

    test('a tier with no runs takes the sim and says so on every simulated cell', async () => {
        state.snapshot = {
            zones: [
                {
                    zoneHrid: DEN,
                    difficultyTier: 1,
                    xpPerHour: 80_000,
                    dungeon: {
                        completions: 6,
                        simHours: 2,
                        partySize: 1,
                        consumableCostPerHour: 6_000,
                        deathsPerHour: 0,
                    },
                },
            ],
        };
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        const den1 = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('T1')
        );
        const cells = [...den1.children].map((td) => td.textContent);
        expect(cells[2]).toBe('20:00 sim');
        expect(cells[7]).toBe('2.0K sim'); // 6,000/hr at three runs an hour
        expect(cells[10]).toBe('80.0K sim');
        expect(cells[11]).toBe('sim');
        expect(container.textContent).toContain('Rows marked "sim"');

        // A tier with neither runs nor sim has no food bill, so both net cells
        // read "—" and say why rather than reporting the revenue as profit
        expect(rowTexts(container).at(-1)).toBe('Pirate Cove T0');
        const cove = container.querySelectorAll('.mwi-dt-roi-row')[2];
        expect(cove.children[9].textContent).toBe('—');
        expect(cove.children[8].textContent).toBe('—');
        expect(cove.children[8].title).toContain('No net');
        expect(cove.children[8].title).toContain('consumable');
        expect(cove.children[11].title).toContain('No net');
    });

    test('a header click re-sorts, and a second click flips it', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000), run('Pirate Cove', 0, 300_000)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const header = (key) => container.querySelector(`th[data-column="${key}"]`);
        header('dungeon').click();
        expect(rowTexts(container)).toEqual(['Chimerical Den T0', 'Chimerical Den T1', 'Pirate Cove T0']);
        expect(header('dungeon').textContent).toContain('▲');

        header('dungeon').click();
        expect(rowTexts(container)[0]).toBe('Pirate Cove T0');
        expect(header('dungeon').textContent).toContain('▼');
    });

    test('the tier and party filters narrow the board and redraw it', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000, ['Me', 'Pal', 'Kid'])];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const tier = container.querySelector('#mwi-dt-roi-filter-tier');
        tier.value = '1';
        tier.dispatchEvent(new Event('change'));
        await board._rendering;
        expect(rowTexts(container)).toEqual(['Chimerical Den T1']);

        tier.value = 'all';
        // The select was rebuilt by the redraw, so reach for it again
        container.querySelector('#mwi-dt-roi-filter-tier').value = 'all';
        container.querySelector('#mwi-dt-roi-filter-tier').dispatchEvent(new Event('change'));
        await board._rendering;

        const party = container.querySelector('#mwi-dt-roi-filter-party');
        party.value = '3';
        party.dispatchEvent(new Event('change'));
        await board._rendering;
        const den0 = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('Den T0')
        );
        expect(den0.children[1].textContent).toBe('1');
        expect(den0.firstChild.title).toContain('Party of 3 (from the filter)');
    });

    test('typed minutes and runs per day add a what-if net/day column, and clearing them removes it', async () => {
        // A 10 minute clear and a measured food bill of 10 donuts (200 each) an hour
        state.runs = [run('Chimerical Den', 0, 600_000)];
        state.sessions = [sessionWithConsumable(10)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);
        expect(container.querySelector('th[data-column="whatIf"]')).toBeNull();

        const type = (id, value) => {
            const input = container.querySelector(id);
            input.value = value;
            input.dispatchEvent(new Event('change'));
        };
        const den0 = () =>
            [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
                tr.firstChild.textContent.includes('Den T0')
            );
        const row = board.rows.find((r) => r.key.endsWith('chimerical_den::T0'));

        type('#mwi-dt-roi-whatif-minutes', '20');
        expect(container.querySelector('th[data-column="whatIf"]')).not.toBeNull();
        const cells = den0().children;
        // Food doubles over a 20 minute run: 2000 an hour, a third of an hour
        const netAt20 = row.revenuePerRun - row.keyCostPerRun - 2000 / 3;
        expect(cells[cells.length - 1].title).toBe(`${formatKMB(netAt20)} per run × 72.0 runs at 20.0 min/run`);
        expect(cells[cells.length - 1].textContent).toBe(formatKMB(netAt20 * 72));
        expect(board.whatIfMinutes).toBe('20');

        type('#mwi-dt-roi-whatif-runs', '10');
        expect(den0().lastChild.title).toContain('10.0 runs at 20.0 min/run');
        // The pace boxes survive the redraw with what was typed
        expect(container.querySelector('#mwi-dt-roi-whatif-minutes').value).toBe('20');

        type('#mwi-dt-roi-whatif-minutes', '');
        type('#mwi-dt-roi-whatif-runs', '');
        expect(container.querySelector('th[data-column="whatIf"]')).toBeNull();
    });

    test('typed runs per day beyond what fits in a day are capped, with a note on the row', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000)];
        state.sessions = [sessionWithConsumable(10)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);
        const type = (id, value) => {
            const input = container.querySelector(id);
            input.value = value;
            input.dispatchEvent(new Event('change'));
        };
        const den0 = () =>
            [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
                tr.firstChild.textContent.includes('Den T0')
            );
        type('#mwi-dt-roi-whatif-minutes', '20');
        type('#mwi-dt-roi-whatif-runs', '100');
        expect(den0().lastChild.title).toContain('Capped: 100 runs a day do not fit in 24 h at 20.0 min/run');
        expect(den0().lastChild.textContent).toContain('(max 72.0)');
        // 7 minute runs: 1440 / 7 = 205.7, shown as the blank box shows it
        type('#mwi-dt-roi-whatif-minutes', '7');
        type('#mwi-dt-roi-whatif-runs', '206');
        expect(den0().lastChild.textContent).toContain('(max 205.7)');
        type('#mwi-dt-roi-whatif-minutes', '20');
        type('#mwi-dt-roi-whatif-runs', '72');
        expect(den0().lastChild.title).not.toContain('Capped');
        expect(den0().lastChild.textContent).not.toContain('max');
    });

    test('a what-if row that cannot be priced says why instead of showing a number', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000)];
        // No sessions and no snapshot: the food bill is unknown
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const input = container.querySelector('#mwi-dt-roi-whatif-minutes');
        input.value = '15';
        input.dispatchEvent(new Event('change'));
        const den0 = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('Den T0')
        );
        expect(den0.lastChild.textContent).toBe('—');
        expect(den0.lastChild.title).toContain('No net');
    });

    test('the Clear hover says which runs it covers', async () => {
        const party = ['Me', 'A'];
        state.runs = [
            run('Chimerical Den', 0, 600_000, party),
            run('Chimerical Den', 0, 600_000, party),
            run('Chimerical Den', 0, 1_800_000),
            run('Chimerical Den', null, 600_000, party),
        ];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);
        const rowFor = (label) =>
            [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) => tr.firstChild.textContent.includes(label));
        expect(rowFor('Den T0').children[2].title).toBe(
            'Median of 2 recorded runs with a party of 2, of 3 on this row'
        );
        expect(rowFor('Den T0').children[2].textContent).toBe('10:00');
        expect(rowFor('Den T?').children[2].title).toBe('Median of 1 recorded run with a party of 2');
    });

    test('runs that recorded no clear time are not called no runs', async () => {
        state.runs = [run('Chimerical Den', 0, 0)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);
        const row = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('Den T0')
        );
        expect(row.children[1].textContent).toBe('1');
        expect(row.children[2].title).toBe(
            'These runs recorded no clear time, and there is no simulation for this tier'
        );
        expect(row.children[2].title).not.toContain('No runs');
    });

    test('measured consumables are priced off the market ask for a normal character', async () => {
        state.runs = [run('Chimerical Den', 0, 600_000)]; // clear 10:00 → 6 runs/hr
        state.sessions = [sessionWithConsumable(6)]; // 6 donuts/hr @ ask 200 = 1200/hr
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        const den0 = container.querySelector('.mwi-dt-roi-row');
        const cells = [...den0.children].map((td) => td.textContent);
        expect(cells[7]).toBe('200'); // 1200/hr ÷ 6 runs/hr, no "sim" mark
    });

    test.each([
        [50, '50'],
        [0, '0'],
    ])('a custom buy price of %i prices the measured consumables, over the market ask', async (price, shown) => {
        state.customBuy = { '/items/donut': price };
        try {
            state.runs = [run('Chimerical Den', 0, 600_000)];
            state.sessions = [sessionWithConsumable(6)];
            const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
            const container = panel();

            await board.render(container);

            expect(container.querySelector('.mwi-dt-roi-row').children[7].textContent).toBe(shown);
        } finally {
            state.customBuy = null;
        }
    });

    test('an unpriced measured consumable is named as the reason, not "nothing measured"', async () => {
        state.unpricedItems = ['/items/donut'];
        state.runs = [run('Chimerical Den', 0, 600_000)];
        state.sessions = [sessionWithConsumable(6)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        const den0 = container.querySelector('.mwi-dt-roi-row');
        expect(den0.children[7].textContent).toBe('—');
        expect(den0.children[7].title).toContain('no market price');
        expect(den0.children[7].title).not.toContain('No measured or simulated consumption');
        expect(den0.children[8].title).toContain('no market price');
    });

    test('a sim food bill standing in for an unpriced measured one says why', async () => {
        state.unpricedItems = ['/items/donut'];
        state.runs = [run('Chimerical Den', 0, 600_000)];
        state.sessions = [sessionWithConsumable(6)];
        state.snapshot = {
            zones: [
                {
                    zoneHrid: DEN,
                    difficultyTier: 0,
                    dungeon: { completions: 6, simHours: 1, partySize: 1, consumableCostPerHour: 6_000 },
                },
            ],
        };
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        const den0 = container.querySelector('.mwi-dt-roi-row');
        expect(den0.children[7].textContent).toBe('1.0K sim');
        expect(den0.children[7].title).toContain('Simulated');
        expect(den0.children[7].title).toContain('no market price');
    });

    test('a simulated run with an unpriced drink has no net, and says so', async () => {
        const simOnly = {
            zones: [
                {
                    zoneHrid: DEN,
                    difficultyTier: 0,
                    unpricedDrops: [],
                    unpricedCosts: ['/items/ultra_wisdom_coffee'],
                    dungeon: { completions: 6, simHours: 1, partySize: 1, consumableCostPerHour: 6_000 },
                },
            ],
        };
        state.snapshot = simOnly;
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const row = () => container.querySelector('.mwi-dt-roi-row').children;
        expect(row()[7].textContent).toBe('—');
        expect(row()[7].title).toBe('Unknown: something the simulated run consumed has no market price');
        expect(row()[8].textContent).toBe('—');
        expect(row()[8].title).toContain('something the simulated run consumed has no market price');
        expect(row()[9].textContent).toBe('—');

        // Measured food that is priced is used whatever the sim run left out
        state.sessions = [sessionWithConsumable(6)];
        document.body.innerHTML = '';
        const second = panel();
        await new DungeonRoiBoardUI({ filterCharacter: 'mine' }).render(second);
        expect(second.querySelector('.mwi-dt-roi-row').children[7].textContent).not.toBe('—');
    });

    test('an Iron Cow character under vendor prices measured consumables off the vendor value, no tick', async () => {
        state.characterGameMode = 'ironcow';
        state.settings.profitCalc_ironCowValuation = 'vendor';
        state.runs = [run('Chimerical Den', 0, 600_000)]; // clear 10:00 → 6 runs/hr
        state.sessions = [sessionWithConsumable(6)]; // 6 donuts/hr @ vendor 40 = 240/hr
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();

        await board.render(container);

        const den0 = container.querySelector('.mwi-dt-roi-row');
        const cells = [...den0.children].map((td) => td.textContent);
        expect(cells[7]).toBe('40'); // 240/hr ÷ 6 runs/hr — the vendor price, not the market ask
    });

    test('the drop quantity bonus is read off the latest combat snapshot', async () => {
        state.latestCombat = { players: [{ isCurrentPlayer: true, combatStats: { combatDropQuantity: 0.2 } }] };
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const cove = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('Pirate')
        );
        expect(cove.children[6].title).toContain('6.00 chests');
    });

    test('the drop quantity bonus comes from the live battle when Combat Stats has no snapshot', async () => {
        state.latestCombat = null;
        state.battleData = {
            players: [{ character: { id: 'me' }, combatDetails: { combatStats: { combatDropQuantity: 0.2 } } }],
        };
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);

        const cove = [...container.querySelectorAll('.mwi-dt-roi-row')].find((tr) =>
            tr.firstChild.textContent.includes('Pirate')
        );
        expect(cove.children[6].title).toContain('6.00 chests');
    });
});

describe('a chest or token priced from a guess is marked, never shown as a whole figure', () => {
    const cellsOf = async (runs) => {
        state.runs = runs;
        // Food measured, so the row has a net per run and per hour to mark
        state.sessions = [sessionWithConsumable(6)];
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const container = panel();
        await board.render(container);
        const den0 = container.querySelector('.mwi-dt-roi-row');
        return { container, den0, cells: [...den0.children].map((td) => td.textContent) };
    };

    test('a chest with estimated contents is valued on its real-priced contents, flagged, with a tooltip', async () => {
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 0, estimatedCount: 2 };
        state.firmValue = 5_000;
        const { den0, cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        // Chest column: 5 chests at the firm 5K plus the refinement chest's 1K, not the full 20K each
        expect(cells[6]).toBe('≥ 26.0K');
        expect(den0.children[6].title).toContain('A minimum');
        // Net per run and gold per hour are built from it, so they carry the mark
        expect(cells[8]).toMatch(/^≥ /);
        expect(cells[9]).toMatch(/^≥ /);
        // The token column is untouched by a chest minimum
        expect(cells[5]).not.toMatch(/^[≥~]/);
    });

    test('a chest whose contents are all estimated is a flagged 0, not a plain 0 or its market price', async () => {
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 0, estimatedCount: 3 };
        state.firmValue = 0;
        const { cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        // 5 chests worth a flagged 0, plus the refinement chest's own 1K
        expect(cells[6]).toBe('≥ 1.0K');
    });

    test('a chest with only unpriced contents is flagged but keeps its figure', async () => {
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 1, estimatedCount: 0 };
        const { cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        expect(cells[6]).toBe('≥ 101.0K');
    });

    test('a chest with nothing priced in it and no price of its own is a flagged 0, not a plain 0', async () => {
        state.cachedOverride['/items/chimerical_chest'] = 0;
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 4, estimatedCount: 0 };
        const { den0, cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        // 5 chests at a flagged 0, plus the refinement chest's own 1K
        expect(cells[6]).toBe('≥ 1.0K');
        expect(den0.children[6].title).toContain('A minimum');
    });

    test('a chest with nothing priced in it but a market price of its own keeps that price, unflagged', async () => {
        state.cachedOverride['/items/chimerical_chest'] = 0;
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 4, estimatedCount: 0 };
        state.ownPrice['/items/chimerical_chest'] = { value: 7_000, needsTax: false };
        const { cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        // 5 chests at their own 7K plus the refinement chest's 1K
        expect(cells[6]).toBe('36.0K');
    });

    test('a chest whose own market price is only a guess is a flagged 0 too', async () => {
        state.cachedOverride['/items/chimerical_chest'] = 0;
        state.chestCounts['/items/chimerical_chest'] = { missingCount: 4, estimatedCount: 0 };
        state.ownPrice['/items/chimerical_chest'] = { value: 7_000, needsTax: false, estimated: true };
        const { cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        expect(cells[6]).toBe('≥ 1.0K');
    });

    test('a guessed price on any other reward is left out of the net, which is then a minimum', async () => {
        const table = dataManager.getInitClientData().actionDetailMap[DEN].combatZoneInfo.dungeonInfo.rewardDropTable;
        const rune = { itemHrid: '/items/purity_rune', dropRate: 0.5, minCount: 1, maxCount: 1 };
        table.push(rune);
        try {
            state.ownPrice[rune.itemHrid] = { value: 1000, needsTax: false };
            const real = await cellsOf([run('Chimerical Den', 0, 600_000)]);
            expect(real.cells[8]).not.toMatch(/^≥/);
            expect(real.den0.children[6].title).toContain('other rewards');
            document.body.innerHTML = '';

            state.ownPrice[rune.itemHrid] = { value: 600_000_000, needsTax: false, estimated: true };
            const guessed = await cellsOf([run('Chimerical Den', 0, 600_000)]);
            expect(guessed.cells[8]).toMatch(/^≥ /);
            expect(guessed.cells[8]).not.toContain('M');
            expect(guessed.den0.children[6].title).not.toContain('other rewards');
        } finally {
            table.pop();
        }
    });

    test('a guessed dungeon token is marked and still counted', async () => {
        state.tokenEstimated = true;
        const { den0, cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        expect(cells[5]).toBe('~20.0K');
        expect(den0.children[5].title).toContain('value map');
        // Net per run / gold per hr include it, and say so
        expect(cells[8]).toMatch(/^~/);
        expect(cells[9]).toMatch(/^~/);
    });

    test('a dungeon key costed from estimated materials marks its cost, the net and the gold per hour', async () => {
        state.keysEstimated = true;
        const { den0, cells } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        expect(cells[4]).toMatch(/^~/);
        expect(den0.children[4].title).toContain('value map');
        expect(den0.children[4].title).toContain('(estimated)');
        expect(cells[8]).toMatch(/^~/);
        expect(cells[9]).toMatch(/^~/);
        // The token and chest columns do not rest on the keys
        for (const index of [5, 6]) expect(cells[index]).not.toMatch(/^[≥~]/);
    });

    test('a firm chest and a listed token carry no mark, and sorting still works with marked rows', async () => {
        const { cells, container } = await cellsOf([run('Chimerical Den', 0, 600_000)]);
        for (const index of [4, 5, 6, 8, 9]) expect(cells[index]).not.toMatch(/^[≥~]/);

        state.chestCounts['/items/pirate_chest'] = { missingCount: 0, estimatedCount: 1 };
        state.firmValue = 1_000;
        const board = new DungeonRoiBoardUI({ filterCharacter: 'mine' });
        const second = panel();
        await board.render(second);
        board.sortBy('netPerHour');
        board.sortBy('netPerHour');
        expect(second.querySelectorAll('.mwi-dt-roi-row').length).toBe(3);
        expect(container.textContent).not.toContain('could not be drawn');
    });
});
