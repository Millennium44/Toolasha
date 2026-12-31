/** @vitest-environment happy-dom */

/**
 * "Best zone": the item menu's button, the box, and the Seek run behind it. The sweep and the party loading are
 * mocked; the panel's run, the box and the buttons are real. Worst failure: a fight count that leaves the player
 * short, or a run that cancels or outlives someone else's.
 */

import { describe, test, expect, it, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    gameData: null,
    sims: [],
    sweeps: 0,
    hold: null,
    cancels: 0,
    net: 0,
    opens: true,
    opened: [],
}));

vi.mock('./combat-sim-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    buildGameDataPayload: () => mocks.gameData,
    buildAllPlayerDTOs: async () => ({ players: [{ hrid: 'player1' }], selfHrid: 'player1', missingMembers: [] }),
    getCommunityBuffs: () => [],
    getZonesThatDropItem: () => [{ zoneHrid: '/actions/combat/a', difficultyTier: 2, name: 'Alpha' }],
    calculateExpectedDrops: (sim) => new Map([['/items/fang', sim.items]]),
    calculateSimRevenue: () => ({ netPerHour: mocks.net, costPerHour: mocks.net }),
}));
vi.mock('./all-zones-runner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    runAllZonesSimulation: async () => {
        mocks.sweeps++;
        if (mocks.hold) await mocks.hold;
        return mocks.sims;
    },
    cancelAllZonesSimulation: () => {
        mocks.cancels++;
    },
}));
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: async (...args) => {
        mocks.opened.push(args);
        return { opened: mocks.opens, tierConfirmed: true, filled: true };
    },
}));

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import combatSimUI from './combat-sim-ui.js';
import { injectBestZoneButton } from './best-zone-box.js';

const HOUR_NS = 3600 * 1e9;
const sim = (over = {}) => ({ simulatedTime: 10 * HOUR_NS, encounters: 500, items: 400, deaths: {}, ...over });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const box = () => document.getElementById('toolasha-best-zone');
const press = (name) => box().querySelector(`[data-best-zone="${name}"]`).click();

function menuFor(item) {
    const menu = document.createElement('div');
    menu.innerHTML = `<svg><use href="/static/items_sprite.svg#${item}"></use></svg><button>Sell</button>`;
    document.body.appendChild(menu);
    injectBestZoneButton(menu, combatSimUI);
    return menu.querySelector('.mwi-best-zone-button');
}

beforeEach(() => {
    Object.assign(mocks, { sims: [sim()], sweeps: 0, hold: null, cancels: 0, opened: [], net: 0, opens: true });
    mocks.gameData = { actionDetailMap: {}, combatMonsterDetailMap: {}, itemDetailMap: {} };
    vi.spyOn(config, 'getSetting').mockReturnValue(true);
    vi.spyOn(loadoutSnapshot, 'whenReady').mockResolvedValue(true);
    vi.spyOn(config, 'getSettingValue').mockImplementation((key, fallback) => fallback);
    vi.spyOn(dataManager, 'getCurrentCharacterId').mockReturnValue('1');
    vi.spyOn(dataManager, 'getCurrentActions').mockReturnValue([]);
    vi.spyOn(dataManager, 'getItemDetails').mockReturnValue({ name: 'Fang' });
    vi.spyOn(dataManager, 'getInitClientData').mockReturnValue({
        actionDetailMap: {
            '/actions/combat/a': {
                type: '/action_types/combat',
                maxDifficulty: 2,
                combatZoneInfo: { fightInfo: { bossSpawns: [{ combatMonsterHrid: 'm' }] } },
            },
        },
        combatMonsterDetailMap: { m: { dropTable: [{ itemHrid: '/items/fang', dropRate: 0.1 }] } },
        itemDetailMap: { '/items/fang': { name: 'Fang' }, '/items/log': { name: 'Log' } },
    });
});

afterEach(() => {
    combatSimUI.closeBestZone();
    combatSimUI.isRunning = false;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('the item menu', () => {
    test("takes the look of the menu's full-width rows, not of a small button above them", () => {
        const menu = document.createElement('div');
        menu.innerHTML =
            '<svg><use href="/static/items_sprite.svg#fang"></use></svg>' +
            '<button class="Button_small__a">1</button><button class="Button_fullWidth__b">Sell</button>';
        document.body.appendChild(menu);
        injectBestZoneButton(menu, combatSimUI);

        expect(menu.querySelector('.mwi-best-zone-button').className).toContain('Button_fullWidth__b');
    });

    test('offers Best zone for a combat drop only', () => {
        expect(menuFor('fang')?.textContent).toBe('Best zone');
        expect(menuFor('log')).toBeNull();
    });
});

describe('Fight', () => {
    it.each([
        { shape: 'a need', need: 200, result: sim(), options: { count: 250 } },
        { shape: 'no need given', need: null, result: sim(), options: {} },
        { shape: 'need 0', need: 0, result: sim(), options: {} },
        { shape: 'under one drop a fight, rounded up', need: 3, result: sim({ items: 70 }), options: { count: 22 } },
        { shape: 'several drops a fight', need: 1, result: sim({ items: 2000 }), options: { count: 1 } },
        {
            shape: 'a dungeon counts clears',
            need: 10,
            result: sim({ isDungeon: true, dungeonsCompleted: 20, encounters: 900, items: 40 }),
            options: { count: 5 },
        },
    ])('opens the zone with the count for $shape', async ({ need, result, options }) => {
        mocks.sims = [result];
        combatSimUI.openBestZone('/items/fang', { need });
        await flush();
        press('fight');
        await flush();

        expect(mocks.opened).toEqual([['/actions/combat/a', 2, options]]);
    });
});

describe('after Fight', () => {
    test('the box goes and the loadout to pick is said in a toast', async () => {
        vi.spyOn(loadoutSnapshot, 'getAllSnapshots').mockReturnValue([
            { id: 7, name: 'Tank', actionTypeHrid: '/action_types/combat' },
        ]);
        mocks.sims = [sim()];
        combatSimUI.openBestZone('/items/fang');
        await flush();
        const gear = box().querySelector('[data-best-zone="gear"]');
        gear.value = '7';
        gear.dispatchEvent(new Event('change'));
        await flush();
        press('fight');
        await flush();

        expect(box()).toBeNull();
        expect(document.querySelector('.toolasha-toast').textContent).toContain('Pick loadout "Tank"');
    });

    test('a zone that did not open keeps the box, with why', async () => {
        mocks.opens = false;
        combatSimUI.openBestZone('/items/fang');
        await flush();
        press('fight');
        await flush();

        expect(box().textContent).toContain('Could not open Alpha');
    });

    test('a finished run keeps the reopened panel from changing the build', () => {
        combatSimUI.buildPanel();
        const refresh = vi.spyOn(combatSimUI._editor, 'refreshFromGame').mockImplementation(() => false);
        vi.spyOn(combatSimUI._editor, 'isInitialized').mockReturnValue(true);
        combatSimUI.show();
        const { canFollow } = refresh.mock.calls.at(-1)[0];
        expect(canFollow()).toBe(true);
        combatSimUI._seekResults = [];
        expect(canFollow()).toBe(false);
        combatSimUI.destroy();
    });

    test('a named loadout with snapshots off is said in the gear line', async () => {
        config.getSetting.mockImplementation((key) => key !== 'loadoutSnapshot');
        config.getSettingValue.mockImplementation((key, fallback) =>
            key === 'combatSim_defaultLoadout' ? 'Tank' : fallback
        );
        combatSimUI.openBestZone('/items/fang');
        await flush();

        expect(box().textContent).toContain('Loadout snapshots are off, so this uses what you wear now');
    });
});

describe('the run', () => {
    test('is kept for the same build, and started from the menu button', async () => {
        menuFor('fang').click();
        await flush();
        expect(box().textContent).toContain('Alpha T2');
        press('close');
        menuFor('fang').click();
        await flush();

        expect(mocks.sweeps).toBe(1);
        expect(combatSimUI.isRunning).toBe(false);
    });

    test('More in Seek puts the rows in the Seek tab without another sweep', async () => {
        vi.spyOn(combatSimUI, '_populateSeekItems').mockImplementation(() => {
            combatSimUI._seekItems = [{ itemHrid: '/items/fang', name: 'Fang' }];
        });
        combatSimUI.buildPanel();
        combatSimUI.openBestZone('/items/fang');
        await flush();
        // Prices move while the box is up
        mocks.net = 80;
        press('more');

        expect(combatSimUI._seekResults[0]).toMatchObject({ profitPerHour: 80, costPerHour: 80, costPerDrop: 2 });
        expect(box()).toBeNull();
        expect(mocks.sweeps).toBe(1);
        expect(document.body.textContent).toContain('Best zone run for Fang');
    });

    test('More in Seek while another run is going keeps the box and says why', async () => {
        combatSimUI.openBestZone('/items/fang');
        await flush();
        combatSimUI.isRunning = true;
        press('more');

        expect(box().textContent).toContain('A simulation is running');
        expect(box().textContent).toContain('Alpha T2');
    });

    test('runs to the end and gives the pool back', async () => {
        const result = await combatSimUI.runBestZone('/items/fang', () => {});

        expect(result.status).toBe('done');
        expect(result.rows.map((row) => row.itemsPerHour)).toEqual([40]);
        expect(combatSimUI.isRunning).toBe(false);
    });

    test('holds the run lock until cancelled mid-run', async () => {
        let release;
        mocks.hold = new Promise((resolve) => (release = resolve));
        const running = combatSimUI.runBestZone('/items/fang', () => {});
        await flush();
        expect(combatSimUI._simStartBlock()?.reason).toContain('A Best zone run is going');

        combatSimUI.cancelBestZone();
        release();

        expect((await running).status).toBe('cancelled');
        expect(mocks.cancels).toBe(1);
        expect(combatSimUI.isRunning).toBe(false);
    });

    test('closing the box cancels it', async () => {
        mocks.hold = new Promise(() => {});
        combatSimUI.openBestZone('/items/fang');
        await flush();
        press('close');

        expect(mocks.cancels).toBe(1);
        expect(combatSimUI.isRunning).toBe(false);
    });

    test('leaves a run already going alone', async () => {
        combatSimUI.isRunning = true;
        combatSimUI.openBestZone('/items/fang');
        await flush();
        expect(box().textContent).toContain('Another simulation is running');
        press('close');

        expect(mocks.sweeps).toBe(0);
        expect(mocks.cancels).toBe(0);
        expect(combatSimUI.isRunning).toBe(true);
    });
});
