/**
 * @vitest-environment happy-dom
 *
 * The pinned list once combat zones are in it.
 *
 * A pinned action's numbers are computed live; a combat zone's come from a
 * simulation that finished at some point, in gear that may since have changed.
 * These tests are about the row shape that lets the two sit in one sorted table
 * without the older one quietly passing for the fresher one.
 *
 * happy-dom (rather than the repo's default `node`) only because one describe
 * block below — "a combat row's click" — renders the actual table and clicks a
 * real row: that click handler is inline inside `renderOverviewTab` and is not
 * exported on its own, so exercising it means building the DOM.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

// The snapshot readers live on the combat sim panel, which brings a floating
// panel and two inventory panels with it — none of which this file is about
vi.mock('../combat-sim/combat-sim-ui.js', () => ({
    default: {
        loadAllZonesSnapshot: async () => null,
        currentGearFingerprint: async () => null,
    },
}));

// The row click handler's own navigation calls — spied on rather than left real,
// since this file is about which one a combat row reaches, not what either does.
const mockCombatZoneOpen = vi.hoisted(() => ({
    openCombatZoneAtTier: vi.fn(),
}));
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: mockCombatZoneOpen.openCombatZoneAtTier,
}));

// The manifest fetch is a real network call in production; loadActions' progressive-
// render tests only care that it doesn't block the first paint, not what it fetches.
const spriteGate = vi.hoisted(() => ({ waiters: [] }));
vi.mock('../../utils/asset-manifest.js', () => ({
    default: {
        // Resolves at once unless a test has queued a gate for a cold-asset load
        getSpriteUrl: () =>
            spriteGate.waiters.length ? new Promise((resolve) => spriteGate.waiters.shift()(resolve)) : null,
    },
}));

// Mutated per test — see `src/features/ui/combat-level-panel.test.js`'s pattern:
// mock the game, not the panel, so each test decides what's pinned and what's cached.
const mockDataManager = vi.hoisted(() => ({
    actionDetails: {},
    itemDetails: {},
    gatheringProfit: null,
    /** event -> handlers the page registered on the data manager */
    listeners: {},
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getActionDetails: (actionHrid) => mockDataManager.actionDetails[actionHrid] ?? null,
        getItemDetails: (itemHrid) => mockDataManager.itemDetails[itemHrid] ?? null,
        on: (event, handler) => {
            (mockDataManager.listeners[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            mockDataManager.listeners[event] = (mockDataManager.listeners[event] || []).filter(
                (candidate) => candidate !== handler
            );
        },
    },
}));
vi.mock('../../utils/experience-calculator.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        calculateExpPerHour: (...args) => mockDataManager.experience ?? original.calculateExpPerHour(...args),
    };
});
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => mockDataManager.gatheringProfit }));
vi.mock('./production-profit.js', () => ({
    calculateProductionProfit: async () => mockDataManager.productionProfit ?? null,
}));

const mockActionPanelSort = vi.hoisted(() => ({
    pinned: [],
    cachedStats: {},
}));
vi.mock('./action-panel-sort.js', () => ({
    default: {
        getPinnedActions: () => mockActionPanelSort.pinned,
        getCachedStats: (key) => mockActionPanelSort.cachedStats[key] ?? null,
        get cachedStats() {
            return mockActionPanelSort.cachedStats;
        },
        onPinChange: () => {},
        offPinChange: () => {},
    },
}));

const mockMaterials = vi.hoisted(() => ({ lines: [] }));
vi.mock('../../utils/material-calculator.js', () => ({ calculateMaterialRequirements: () => mockMaterials.lines }));

// The action tile's own "Can produce" count; its arithmetic is max-produceable.test.js's job
const mockMaxProduceable = vi.hoisted(() => ({ count: 0 }));
vi.mock('./max-produceable.js', () => ({ default: { calculateMaxProduceable: () => mockMaxProduceable.count } }));

// _computeAlchemyStats dispatches to the calculator by alchemy type; stubbed rather than
// left real so the routing tests below assert which method was called, not what it returns.
const mockAlchemyCalculator = vi.hoisted(() => ({
    coinify: vi.fn(),
    decompose: vi.fn(),
    transmute: vi.fn(),
    unrefine: vi.fn(),
}));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: (...args) => mockAlchemyCalculator.coinify(...args),
        calculateDecomposeProfit: (...args) => mockAlchemyCalculator.decompose(...args),
        calculateTransmuteProfit: (...args) => mockAlchemyCalculator.transmute(...args),
        calculateUnrefineProfit: (...args) => mockAlchemyCalculator.unrefine(...args),
    },
}));
// The XP formula itself is alchemy-rankings.test.js's job; here it only needs to be callable.
const mockCalcXpPerAction = vi.hoisted(() => vi.fn(() => 100));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ calcXpPerAction: (...args) => mockCalcXpPerAction(...args) }));

const { default: page, combatZoneRows, formatAge } = await import('./pinned-actions-page.js');

const SNAPSHOT = {
    version: 1,
    savedAt: 1700000000000,
    hours: 10,
    fingerprint: 'gear-a',
    zones: [
        {
            zoneHrid: '/actions/combat/fly',
            zoneName: 'Fly',
            difficultyTier: 0,
            profitPerHour: 5000,
            xpPerHour: 12000,
        },
        {
            zoneHrid: '/actions/combat/jungle',
            zoneName: 'Jungle',
            difficultyTier: 2,
            profitPerHour: null,
            xpPerHour: 30000,
        },
    ],
};

describe('combatZoneRows', () => {
    test('a zone reads like a pinned action, with its tier in the name and key', () => {
        const [fly, jungle] = combatZoneRows(SNAPSHOT, 'gear-a');

        expect(fly).toMatchObject({
            actionHrid: '/actions/combat/fly|T0',
            baseActionHrid: '/actions/combat/fly',
            name: 'Fly T0',
            skill: 'Combat',
            profitPerHour: 5000,
            expPerHour: 12000,
            source: 'combat-sim',
            simulatedAt: 1700000000000,
        });
        expect(jungle.actionHrid).toBe('/actions/combat/jungle|T2');
        expect(jungle.name).toBe('Jungle T2');
    });

    test('an unpriced zone carries null rather than a zero it did not measure', () => {
        expect(combatZoneRows(SNAPSHOT, 'gear-a')[1].profitPerHour).toBeNull();
    });

    test('gear matching the run is not flagged', () => {
        expect(combatZoneRows(SNAPSHOT, 'gear-a').every((row) => row.gearChanged === false)).toBe(true);
    });

    test('gear that has moved since flags every row from that run', () => {
        expect(combatZoneRows(SNAPSHOT, 'gear-b').every((row) => row.gearChanged === true)).toBe(true);
    });

    test('an unknown fingerprint on either side is not evidence of a change', () => {
        expect(combatZoneRows(SNAPSHOT, null)[0].gearChanged).toBe(false);
        expect(combatZoneRows({ ...SNAPSHOT, fingerprint: null }, 'gear-b')[0].gearChanged).toBe(false);
    });

    test('nothing stored is no rows rather than a throw', () => {
        expect(combatZoneRows(null, 'gear-a')).toEqual([]);
        expect(combatZoneRows({}, 'gear-a')).toEqual([]);
    });

    test('the tier lives on the row, not just in its name or key', () => {
        const [fly, jungle] = combatZoneRows(SNAPSHOT, 'gear-a');
        expect(fly.difficultyTier).toBe(0);
        expect(jungle.difficultyTier).toBe(2);
    });
});

describe('a combat row click', () => {
    // `getGameObject()` (module-private) walks `#root`'s React fiber tree —
    // this is the same shape `navigateToAction`/`item-navigation.js` measured live.
    function mountReactRoot(handleGoToAction) {
        document.getElementById('root')?.remove();
        const root = document.createElement('div');
        root.id = 'root';
        root._reactRootContainer = { current: { stateNode: { handleGoToAction }, child: null, sibling: null } };
        document.body.appendChild(root);
        return root;
    }

    beforeEach(() => {
        mockCombatZoneOpen.openCombatZoneAtTier.mockReset();
        page.selectedSkills = [];
        page.sortColumn = 'name';
        page.sortDirection = 'asc';
        page.activeTab = 'overview';
        page.itemsSpriteUrl = null;
        page.isActive = true;
        page.hiddenElements = [];
        page.pageContainer = document.createElement('div');
        document.body.appendChild(page.pageContainer);
    });

    afterEach(() => {
        document.getElementById('root')?.remove();
        page.pageContainer?.remove();
        page.pageContainer = null;
        page.contentArea = null;
        page.isActive = false;
        page.allActions = [];
        vi.restoreAllMocks();
    });

    test('a combat-sim row opens its own tier through openCombatZoneAtTier, not handleGoToAction', async () => {
        mockCombatZoneOpen.openCombatZoneAtTier.mockResolvedValue({ opened: true, tierConfirmed: true, filled: false });
        const goTo = vi.fn();
        mountReactRoot(goTo);

        page.allActions = combatZoneRows(SNAPSHOT, 'gear-a');
        page.renderTable();

        const jungleRow = page.contentArea.querySelector('[data-action-hrid="/actions/combat/jungle|T2"]');
        expect(jungleRow).toBeTruthy();
        jungleRow.dispatchEvent(new Event('click', { bubbles: true }));

        // Row's own tier (2), read off the row — never re-derived from the name or key
        expect(mockCombatZoneOpen.openCombatZoneAtTier).toHaveBeenCalledWith('/actions/combat/jungle', 2);
        expect(goTo).not.toHaveBeenCalled();

        // Not hidden yet — the open is still in flight
        expect(page.isActive).toBe(true);

        await Promise.resolve();
        await Promise.resolve();

        // Hidden only once the zone actually opened
        expect(page.isActive).toBe(false);
    });

    test('a combat-sim row that fails to open leaves the pinned page up rather than stranding the player', async () => {
        mockCombatZoneOpen.openCombatZoneAtTier.mockResolvedValue({
            opened: false,
            tierConfirmed: false,
            filled: false,
        });
        mountReactRoot(vi.fn());

        page.allActions = combatZoneRows(SNAPSHOT, 'gear-a');
        page.renderTable();

        const flyRow = page.contentArea.querySelector('[data-action-hrid="/actions/combat/fly|T0"]');
        flyRow.dispatchEvent(new Event('click', { bubbles: true }));

        await Promise.resolve();
        await Promise.resolve();

        expect(page.isActive).toBe(true);
    });

    test('a non-combat row is untouched: still handleGoToAction, still hidden synchronously', () => {
        const handleGoToAction = vi.fn();
        mountReactRoot(handleGoToAction);

        page.allActions = [
            {
                actionHrid: '/actions/milking/cow',
                baseActionHrid: '/actions/milking/cow',
                name: 'Milk Cow',
                skill: 'Milking',
                type: '/action_types/milking',
                level: 1,
                profitPerHour: 6000,
                expPerHour: 100,
            },
        ];
        page.renderTable();

        const row = page.contentArea.querySelector('[data-action-hrid="/actions/milking/cow"]');
        expect(row).toBeTruthy();
        row.dispatchEvent(new Event('click', { bubbles: true }));

        expect(handleGoToAction).toHaveBeenCalledWith('/actions/milking/cow');
        expect(mockCombatZoneOpen.openCombatZoneAtTier).not.toHaveBeenCalled();
        // Hidden immediately — no async step in this path
        expect(page.isActive).toBe(false);
    });
});

describe('the merged table', () => {
    test('sorts simulated zones against live actions on the same column', () => {
        const milking = {
            actionHrid: '/actions/milking/cow',
            name: 'Milk Cow',
            skill: 'Milking',
            type: '/action_types/milking',
            level: 1,
            profitPerHour: 6000,
            expPerHour: 100,
        };

        page.allActions = [milking, ...combatZoneRows(SNAPSHOT, 'gear-a')];
        page.selectedSkills = [];
        page.sortColumn = 'profitPerHour';
        page.sortDirection = 'desc';

        const sorted = page.getFilteredSorted();

        expect(sorted.map((row) => row.name)).toEqual(['Milk Cow', 'Fly T0', 'Jungle T2']);
        // The unpriced zone sorts last either way rather than reading as free
        page.sortDirection = 'asc';
        expect(page.getFilteredSorted().at(-1).name).toBe('Jungle T2');

        page.allActions = [];
    });

    test('the skill filter can single out the simulated rows', () => {
        page.allActions = [
            { actionHrid: '/actions/milking/cow', name: 'Milk Cow', skill: 'Milking', profitPerHour: 1, expPerHour: 1 },
            ...combatZoneRows(SNAPSHOT, 'gear-a'),
        ];
        page.selectedSkills = ['Combat'];
        page.sortColumn = 'name';
        page.sortDirection = 'asc';

        expect(page.getFilteredSorted().map((row) => row.name)).toEqual(['Fly T0', 'Jungle T2']);

        page.selectedSkills = [];
        page.allActions = [];
    });

    test('a row still being measured sorts last rather than as a zero', () => {
        // A pending row carries `profitPerHour: null`, same as a resolved-but-unpriced
        // one — it must not land between the loss and the profit the way an actual
        // zero would.
        page.allActions = [
            { actionHrid: 'a', name: 'Loss', skill: 'Milking', profitPerHour: -500, expPerHour: 10 },
            {
                actionHrid: 'b',
                name: 'Measuring',
                skill: 'Milking',
                profitPerHour: null,
                expPerHour: null,
                pending: true,
            },
            { actionHrid: 'c', name: 'Profit', skill: 'Milking', profitPerHour: 500, expPerHour: 10 },
        ];
        page.selectedSkills = [];
        page.sortColumn = 'profitPerHour';

        page.sortDirection = 'desc';
        expect(page.getFilteredSorted().map((row) => row.name)).toEqual(['Profit', 'Loss', 'Measuring']);

        page.sortDirection = 'asc';
        expect(page.getFilteredSorted().map((row) => row.name)).toEqual(['Loss', 'Profit', 'Measuring']);

        page.allActions = [];
    });
});

describe('gathering prices', () => {
    test('an incompletely priced gathering action is withheld from the pinned ranking', async () => {
        const actionHrid = '/actions/foraging/apple';
        const details = { type: '/action_types/foraging' };
        mockDataManager.gatheringProfit = { profitPerHour: 800, hasMissingPrices: true, baseOutputs: [] };

        const stats = await page.computeStats(actionHrid, details);

        expect(stats.profitPerHour).toBeNull();
        expect(stats.hasMissingPrices).toBe(true);
    });
});

describe('XP/hr of an action whose profit crafts the upgrade item', () => {
    const actionHrid = '/actions/crafting/bow';
    const details = {
        type: '/action_types/crafting',
        experienceGain: { skillHrid: '/skills/crafting', value: 10 },
    };
    const crafted = {
        profitPerHour: 5000,
        upgradeChainCrafted: true,
        upgradeChainActions: [{ actionHrid, crafts: 2 }],
        actionsPerHour: 40,
        efficiencyMultiplier: 1,
    };

    afterEach(() => {
        mockDataManager.productionProfit = null;
        mockDataManager.experience = null;
        mockDataManager.actionDetails = {};
    });

    test('counts those crafts and carries the hover text; a bought one is the action alone', async () => {
        mockDataManager.actionDetails = { [actionHrid]: details };
        mockDataManager.productionProfit = crafted;
        mockDataManager.experience = {
            expPerHour: 900,
            modifiedXP: 10,
            xpMultiplier: 1,
            totalEfficiency: 0,
            skillHrid: '/skills/crafting',
        };
        // 40 finished an hour, each 10 XP plus two crafts of 10
        const stats = await page.computeStats(actionHrid, details);
        expect(stats.expPerHour).toBe(1200);
        expect(stats.expNote).toContain('XP of crafting the upgrade item');

        mockDataManager.productionProfit = { ...crafted, upgradeChainCrafted: false };
        const bought = await page.computeStats(actionHrid, details);
        expect(bought.expPerHour).toBe(900);
        expect(bought.expNote).toBe('');
    });
});

describe('an estimated sale price', () => {
    test('is marked on the pinned row as it is on the action tile', async () => {
        const actionHrid = '/actions/crafting/unlisted';
        mockDataManager.actionDetails = {
            [actionHrid]: { name: 'Unlisted', type: '/action_types/crafting', levelRequirement: { level: 1 } },
        };
        mockActionPanelSort.pinned = [actionHrid];
        mockActionPanelSort.cachedStats = {};
        mockDataManager.productionProfit = { profitPerHour: 5000, outputPriceEstimated: true };
        page.itemsSpriteUrl = null;
        page.sortColumn = 'name';
        page.isActive = true;
        page.contentArea = document.createElement('div');
        try {
            await page.loadActions();
            expect(page.contentArea.textContent).toContain('⚠');
        } finally {
            mockDataManager.productionProfit = null;
            page.isActive = false;
            page.contentArea = null;
            page.allActions = [];
        }
    });
});

describe('alchemy prices', () => {
    test('a pinned alchemy row whose outputs are partly unpriced is withheld from the ranking', async () => {
        mockAlchemyCalculator.decompose.mockReturnValue({
            profitPerHour: 9000,
            actionsPerHour: 100,
            successRate: 0.5,
            unpricedOutputs: ['/items/mystery'],
        });
        mockDataManager.itemDetails = { '/items/cheese_sword': { itemLevel: 10 } };

        const stats = await page.computeStats(
            '/actions/alchemy/decompose',
            { type: '/action_types/alchemy' },
            '/items/cheese_sword'
        );

        expect(stats.profitPerHour).toBeNull();
        expect(stats.hasMissingPrices).toBe(true);
    });
});

describe('loadActions', () => {
    const ACTION_HRID = '/actions/tailoring/artificer_cape_refined';
    const ITEM_HRID = '/items/artificer_cape';

    beforeEach(() => {
        mockDataManager.actionDetails = {
            [ACTION_HRID]: {
                name: 'Artificer Cape',
                type: '/action_types/tailoring',
                levelRequirement: { level: 45 },
                outputItems: [{ itemHrid: ITEM_HRID }],
            },
        };
        mockDataManager.itemDetails = {};
        mockActionPanelSort.pinned = [ACTION_HRID];
        mockActionPanelSort.cachedStats = {};
        page.allActions = [];
        page.itemsSpriteUrl = null;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        page.allActions = [];
        page.itemsSpriteUrl = null;
    });

    test('a cold row paints as pending before computeStats resolves, then fills in without a second call', async () => {
        let resolveStats;
        const computeStatsSpy = vi
            .spyOn(page, 'computeStats')
            .mockImplementation(() => new Promise((resolve) => (resolveStats = resolve)));

        const loadPromise = page.loadActions();

        // The synchronous prefix of loadActions (building rows from what's already
        // known) has already run by the time loadActions returns its promise —
        // nothing here has been awaited yet.
        expect(page.allActions).toHaveLength(1);
        expect(page.allActions[0]).toMatchObject({
            actionHrid: ACTION_HRID,
            name: 'Artificer Cape',
            pending: true,
            profitPerHour: null,
            expPerHour: null,
        });
        expect(computeStatsSpy).toHaveBeenCalledTimes(1);

        resolveStats({ profitPerHour: 42_000, expPerHour: 1_200, liquidityLimit: null });
        await loadPromise;

        expect(page.allActions[0]).toMatchObject({
            pending: false,
            profitPerHour: 42_000,
            expPerHour: 1_200,
        });
    });

    test('a warm row (already cached) never calls computeStats and never shows as pending', async () => {
        mockActionPanelSort.cachedStats[ACTION_HRID] = {
            profitPerHour: 9_000,
            expPerHour: 300,
            liquidityLimit: null,
            liquidityChecked: true,
            checkedAt: Date.now(),
        };
        const computeStatsSpy = vi.spyOn(page, 'computeStats');

        await page.loadActions();

        expect(computeStatsSpy).not.toHaveBeenCalled();
        expect(page.allActions[0]).toMatchObject({
            pending: false,
            profitPerHour: 9_000,
            expPerHour: 300,
        });
    });

    test('a figure this page worked out long ago paints at once, then is worked out again', async () => {
        // Nothing but this page ever refreshes an alchemy pin, so it showed the first figure all session
        mockActionPanelSort.cachedStats[ACTION_HRID] = {
            profitPerHour: 9_000,
            expPerHour: 300,
            liquidityLimit: null,
            liquidityChecked: true,
            checkedAt: Date.now() - 60 * 60_000,
        };
        vi.spyOn(page, 'computeStats').mockResolvedValue({ profitPerHour: 4_000, expPerHour: 350 });

        const loading = page.loadActions();
        expect(page.allActions[0]).toMatchObject({ pending: false, profitPerHour: 9_000 });
        await loading;
        expect(page.allActions[0]).toMatchObject({ pending: false, profitPerHour: 4_000, expPerHour: 350 });
    });

    test('a figure that lands after a character switch is not filed as the new character’s', async () => {
        const hrid = '/actions/foraging/apple';
        const before = mockActionPanelSort.cachedStats;
        mockDataManager.gatheringProfit = { profitPerHour: 800, baseOutputs: [] };
        const pending = page.computeStats(hrid, { type: '/action_types/foraging' });
        // What the sort manager does on a switch, and on a pricing change
        mockActionPanelSort.cachedStats = {};
        await pending;
        expect(mockActionPanelSort.cachedStats).toEqual({});

        mockActionPanelSort.cachedStats = before;
        await page.computeStats(hrid, { type: '/action_types/foraging' });
        expect(before[hrid]).toMatchObject({ profitPerHour: 800, liquidityChecked: true });
    });

    test('a figure cached by the action tiles paints at once, then is replaced by the liquidity-capped one', async () => {
        // The tiles cache an uncapped profit/hr; ranking pins by it let a row the player had
        // browsed past outrank the same row computed here, which is capped by market volume
        mockActionPanelSort.cachedStats[ACTION_HRID] = { profitPerHour: 900_000, expPerHour: 300 };
        let resolveStats;
        const computeStatsSpy = vi
            .spyOn(page, 'computeStats')
            .mockImplementation(() => new Promise((resolve) => (resolveStats = resolve)));

        const loadPromise = page.loadActions();

        expect(page.allActions[0]).toMatchObject({ pending: false, profitPerHour: 900_000 });
        expect(computeStatsSpy).toHaveBeenCalledTimes(1);

        const limit = { kind: 'volume' };
        resolveStats({ profitPerHour: 120_000, expPerHour: 300, liquidityLimit: limit, liquidityChecked: true });
        await loadPromise;

        expect(page.allActions[0]).toMatchObject({ pending: false, profitPerHour: 120_000, liquidityLimit: limit });
    });

    test('a row whose stats call rejects settles as unpriced rather than staying pending forever', async () => {
        // computeStats already catches everything itself and resolves null on
        // failure — this pins the second net around it: even a rejection reaching
        // loadActions some other way must not leave the row stuck "measuring…" or
        // take the rest of the page's rows down with it via Promise.all.
        vi.spyOn(page, 'computeStats').mockRejectedValue(new Error('network'));
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(page.loadActions()).resolves.toBeUndefined();

        expect(page.allActions[0]).toMatchObject({ pending: false, profitPerHour: null, expPerHour: null });
    });

    test('overlapping loads add the combat rows once: a stale load resolving late adds nothing', async () => {
        vi.spyOn(page, 'computeStats').mockResolvedValue({ profitPerHour: 1, expPerHour: 2 });
        const resolvers = [];
        vi.spyOn(page, 'loadSimulatedCombatZones').mockImplementation(
            () => new Promise((resolve) => resolvers.push(resolve))
        );
        const zoneRow = (tag) => ({ actionHrid: `/actions/combat/${tag}|T0`, name: tag, skill: 'Combat' });

        const first = page.loadActions();
        const second = page.loadActions();
        // The newer load's zones land first, then the older one's, with different rows
        resolvers[1]([zoneRow('new')]);
        await second;
        resolvers[0]([zoneRow('old'), zoneRow('old2')]);
        await first;

        const names = page.allActions.map((a) => a.name);
        expect(names).toEqual(['Artificer Cape', 'new']);
    });
});

describe('a sync pull that rewrites the all-zones snapshot', () => {
    let announce;
    let characterKey;
    let loadSpy;

    beforeEach(async () => {
        ({ announceSyncPullApplied: announce } = await import('../../utils/sync-merge-registry.js'));
        ({ characterKey } = await import('../../utils/character-key.js'));
        document.body.innerHTML = '<div class="MainPanel_mainPanel__x"><div>game</div></div>';
        loadSpy = vi.spyOn(page, 'loadActions').mockResolvedValue(undefined);
        page.showPage();
        loadSpy.mockClear();
    });

    afterEach(() => {
        page.hidePage();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    test("rebuilds the open list when it wrote this character's snapshot", async () => {
        announce({ combatExport: [characterKey('allZonesSnapshot')] });
        await Promise.resolve();
        expect(loadSpy).toHaveBeenCalledTimes(1);
    });

    test('ignores a pull that wrote something else', async () => {
        announce({ combatExport: [characterKey('zoneSimRates')] });
        await Promise.resolve();
        expect(loadSpy).not.toHaveBeenCalled();
    });

    test('stops listening once the page is hidden', async () => {
        page.hidePage();
        announce({ combatExport: [characterKey('allZonesSnapshot')] });
        await Promise.resolve();
        expect(loadSpy).not.toHaveBeenCalled();
    });
});

describe('the combat sim storing a new all-zones run', () => {
    let loadSpy;
    const announceSaved = () =>
        (mockDataManager.listeners.all_zones_snapshot_saved || []).slice().forEach((cb) => cb());

    beforeEach(() => {
        mockDataManager.listeners = {};
        document.body.innerHTML = '<div class="MainPanel_mainPanel__x"><div>game</div></div>';
        loadSpy = vi.spyOn(page, 'loadActions').mockResolvedValue(undefined);
        page.showPage();
        loadSpy.mockClear();
    });

    afterEach(() => {
        page.hidePage();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
        mockDataManager.listeners = {};
    });

    test('rebuilds the open list, so the simulated zone rows are the new run', () => {
        announceSaved();
        expect(loadSpy).toHaveBeenCalledTimes(1);
    });

    test('a page shown twice listens once', () => {
        page.hidePage();
        page.showPage();
        expect(mockDataManager.listeners.all_zones_snapshot_saved).toHaveLength(1);
    });

    test('stops listening once the page is hidden', () => {
        page.hidePage();
        expect(mockDataManager.listeners.all_zones_snapshot_saved || []).toHaveLength(0);
        announceSaved();
        expect(loadSpy).not.toHaveBeenCalled();
    });
});

describe('formatAge', () => {
    const NOW = 1700000000000;

    test('says how stale a run is in terms worth acting on', () => {
        expect(formatAge(NOW - 5 * 60_000, NOW)).toBe('5m ago');
        expect(formatAge(NOW - 3 * 3600_000, NOW)).toBe('3h ago');
        expect(formatAge(NOW - 5 * 24 * 3600_000, NOW)).toBe('5d ago');
    });

    test('no timestamp says nothing rather than 1970', () => {
        expect(formatAge(null, NOW)).toBe('');
    });
});

describe('_computeAlchemyStats', () => {
    const ITEM_HRID = '/items/refined_plate';

    beforeEach(() => {
        mockAlchemyCalculator.coinify.mockReset();
        mockAlchemyCalculator.decompose.mockReset();
        mockAlchemyCalculator.transmute.mockReset();
        mockAlchemyCalculator.unrefine.mockReset();
        mockDataManager.itemDetails[ITEM_HRID] = { itemLevel: 50 };
    });

    test('a pinned Unrefine action is priced through calculateUnrefineProfit, not Coinify', () => {
        mockAlchemyCalculator.unrefine.mockReturnValue({
            profitPerHour: 1234,
            actionsPerHour: 100,
            successRate: 1,
        });

        const stats = page._computeAlchemyStats('unrefine', ITEM_HRID);

        expect(mockAlchemyCalculator.unrefine).toHaveBeenCalledWith(ITEM_HRID, 0);
        expect(mockAlchemyCalculator.coinify).not.toHaveBeenCalled();
        expect(stats).toMatchObject({ profitPerHour: 1234, expPerHour: 100 * 100 });
    });

    test('a pinned Coinify action still routes to calculateCoinifyProfit', () => {
        mockAlchemyCalculator.coinify.mockReturnValue({
            profitPerHour: 500,
            actionsPerHour: 10,
            successRate: 0.7,
        });

        page._computeAlchemyStats('coinify', ITEM_HRID);

        expect(mockAlchemyCalculator.coinify).toHaveBeenCalledWith(ITEM_HRID, 0);
        expect(mockAlchemyCalculator.unrefine).not.toHaveBeenCalled();
    });

    test('a level-less item earns XP at level 0, as Best Items and the action panel read it', () => {
        mockDataManager.itemDetails[ITEM_HRID] = {};
        mockAlchemyCalculator.decompose.mockReturnValue({ profitPerHour: 1, actionsPerHour: 1, successRate: 0.5 });
        mockCalcXpPerAction.mockClear();

        page._computeAlchemyStats('decompose', ITEM_HRID);

        expect(mockCalcXpPerAction).toHaveBeenCalledWith('decompose', 0, 0.5);
    });

    test('an unpriceable Unrefine item answers null rather than throwing', () => {
        mockAlchemyCalculator.unrefine.mockReturnValue(null);
        expect(page._computeAlchemyStats('unrefine', ITEM_HRID)).toBeNull();
    });
});

describe('Pinned follows the native sidebar collapse state', () => {
    function nav(collapsed = false) {
        const root = document.createElement('div');
        root.className = `NavigationBar_navigationBarContainer__fixture ${collapsed ? 'NavigationBar_collapsed__fixture' : ''}`;
        root.innerHTML = '<div class="NavigationBar_navigationLinks__fixture"></div>';
        document.body.append(root);
        page.injectNavButton();
        return root;
    }

    afterEach(() => {
        page.disable();
        document.body.replaceChildren();
        vi.restoreAllMocks();
        window.happyDOM.setViewport({ width: 1024, height: 768 });
    });

    test('a phone in landscape keeps the label: the collapsed class alone does not hide it above 48rem', () => {
        window.happyDOM.setViewport({ width: 924, height: 412 });
        nav(true);
        expect(getComputedStyle(page.navButton.lastElementChild).display).not.toBe('none');
    });

    test('keeps the expanded label and scopes hiding to the native collapse class, not viewport width', () => {
        nav();
        const button = page.navButton;
        const label = button.lastElementChild;
        expect(getComputedStyle(label).display).not.toBe('none');
        // happy-dom caches descendant selector matches across ancestor class
        // changes. Inspect the actual state selector here; the next test checks
        // computed display for an initially collapsed nav, without a fake resize.
        const media = Array.from(document.querySelector('#toolasha-pinned-nav-layout').sheet.cssRules).find(
            (rule) => rule.media
        );
        // Inside the game's own collapse query: above 48rem the collapsed class keeps its labels
        expect(media.media.mediaText).toContain('48rem');
        const rule = Array.from(media.cssRules).find((inner) => inner.selectorText?.includes('mwi-pinned-nav-label'));
        expect(rule.selectorText).toBe('[class*="NavigationBar_collapsed"] .mwi-pinned-nav > .mwi-pinned-nav-label');
        expect(rule.style.display).toBe('none');
        expect(button.getAttribute('aria-label')).toBe('Pinned actions');
        expect(button.title).toBe('Pinned actions');
    });

    test('starts collapsed, does not duplicate, and reinjects after the sidebar is replaced', () => {
        window.happyDOM.setViewport({ width: 400, height: 800 });
        const first = nav(true);
        page.injectNavButton();
        expect(first.querySelectorAll('.mwi-pinned-nav')).toHaveLength(1);
        first.remove();
        const second = nav(true);
        expect(second.querySelectorAll('.mwi-pinned-nav')).toHaveLength(1);
        expect(getComputedStyle(page.navButton.lastElementChild).display).toBe('none');
        expect(getComputedStyle(page.navButton.firstElementChild).display).not.toBe('none');
        expect(document.querySelectorAll('#toolasha-pinned-nav-layout')).toHaveLength(1);
    });

    test('keeps the click action and removes only its own nodes and styles on disable', () => {
        window.happyDOM.setViewport({ width: 400, height: 800 });
        const root = nav(true);
        const show = vi.spyOn(page, 'showPage').mockImplementation(() => {});
        page.navButton.click();
        expect(show).toHaveBeenCalledOnce();
        page.disable();
        expect(root.isConnected).toBe(true);
        expect(root.querySelector('.mwi-pinned-nav')).toBeNull();
        expect(document.querySelector('#toolasha-pinned-nav-layout')).toBeNull();
        page.injectNavButton();
        expect(getComputedStyle(page.navButton.lastElementChild).display).toBe('none');
    });
});

describe('a pending Materials draw', () => {
    test('does not append into a tab that replaced it, nor duplicate Materials', async () => {
        const gates = [];
        spriteGate.waiters.push((resolve) => gates.push(resolve));
        spriteGate.waiters.push((resolve) => gates.push(resolve));
        page.itemsSpriteUrl = null;
        page.allActions = [];
        page.contentArea = document.createElement('div');

        // Materials starts cold, then the player switches to Overview
        page.activeTab = 'materials';
        page.renderContent();
        page.activeTab = 'overview';
        page.renderContent();
        expect(page.contentArea.textContent).toContain('No pinned actions');
        gates[0]('sprite');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(page.contentArea.textContent).not.toContain('No production actions pinned');

        // Materials -> Overview -> Materials with the first draw still pending
        page.itemsSpriteUrl = null;
        page.activeTab = 'materials';
        page.renderContent();
        page.activeTab = 'overview';
        page.renderContent();
        page.activeTab = 'materials';
        spriteGate.waiters.push((resolve) => gates.push(resolve));
        page.renderContent();
        gates[1]('sprite');
        gates[2]('sprite');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(page.contentArea.textContent.match(/No production actions pinned/g)).toHaveLength(1);

        page.contentArea = null;
        page.activeTab = 'overview';
    });
});

describe('the Materials tab', () => {
    test('counts crafts as the action tile does, not by one craft rounded up', async () => {
        // 1 lumber per craft with Artisan 10%: 90 held make 100 crafts, though one craft alone needs a whole lumber
        mockMaterials.lines = [{ itemHrid: '/items/lumber', itemName: 'Lumber', have: 90, required: 1 }];
        mockMaxProduceable.count = 100;
        page.itemsSpriteUrl = 'sprite';
        page.contentArea = document.createElement('div');
        page.allActions = [
            { actionHrid: '/actions/crafting/bow', name: 'Bow', skill: 'Crafting', type: '/action_types/crafting' },
        ];
        page.activeTab = 'materials';
        page.renderContent();
        expect(page.contentArea.textContent).toContain('Can produce: 100');

        page.contentArea = null;
        page.itemsSpriteUrl = null;
        page.allActions = [];
        page.activeTab = 'overview';
    });
});

describe('combatZoneRows — a run with failed zones', () => {
    test('marks every row as from a partial run', () => {
        const rows = combatZoneRows(
            { ...SNAPSHOT, failedZones: [{ zoneHrid: '/actions/combat/aaa', difficultyTier: 3 }] },
            null
        );

        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.failedCount === 1)).toBe(true);
        expect(page.provenanceHtml(rows[0])).toContain('partial run');
    });
});

describe('a simulated zone row that could not price everything', () => {
    test('carries the gaps to the row, and marks it', () => {
        const [fly] = combatZoneRows(
            { ...SNAPSHOT, zones: [{ ...SNAPSHOT.zones[0], unpricedDrops: ['/items/a'], unpricedCosts: [] }] },
            'gear-a'
        );
        expect(page.provenanceHtml(fly)).toContain('unpriced items');
    });

    test('a run whose food was only estimated is marked as an estimate, not as unpriced', () => {
        const zone = { ...SNAPSHOT.zones[0], unpricedDrops: [], unpricedCosts: [], estimatedCosts: ['/items/a'] };
        const [fly] = combatZoneRows({ ...SNAPSHOT, zones: [zone] }, 'gear-a');
        expect(page.provenanceHtml(fly)).toContain('estimated cost');
        expect(page.provenanceHtml(fly)).not.toContain('unpriced items');
    });

    test('a row from an older run is not marked, only said to be unknown', () => {
        const [fly] = combatZoneRows(SNAPSHOT, 'gear-a');
        expect(page.provenanceHtml(fly)).not.toContain('unpriced items');
        expect(page.provenanceHtml(fly)).toContain('not known');
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('the skill filter popup follows its button', () => {
    afterEach(() => {
        page.closeFilterPopup();
        page.pageContainer?.remove();
        page.pageContainer = null;
        page.contentArea = null;
        page.allActions = [];
    });

    test('moves with a scroll', () => {
        page.selectedSkills = [];
        page.activeTab = 'overview';
        page.pageContainer = document.createElement('div');
        document.body.appendChild(page.pageContainer);
        page.allActions = combatZoneRows(SNAPSHOT, 'gear-a');
        page.renderTable();
        const button = placeFollowAnchor(
            [...page.contentArea.querySelectorAll('button')].find((el) => el.textContent === '\u22EE')
        );
        button.click();
        const popup = page.activeFilterPopup;
        expect(popup.style.top).toBe('125px');
        scrollFollowPage(button);
        expect(popup.style.top).toBe('85px');
    });
});
