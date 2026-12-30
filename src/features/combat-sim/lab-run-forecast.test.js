/** @vitest-environment happy-dom */

/**
 * The Run tab against a made-up character: the real forecast engine, walkers and floor model, with the game, the
 * fight simulator, the skilling math and storage faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    characterId: 'char-a',
    characterData: null,
    clientData: null,
    inventory: [],
    prices: {},
    settings: {},
    sims: [],
    skillTeas: [],
    incomplete: false,
    simImpl: null,
    fight: false,
    loadouts: {},
    snapshots: {},
    missingDto: new Set(),
    observed: null,
    ledger: { ok: true, value: [] },
    tally: null,
    rules: { era: 'constellation', stale: false, server: 'test' },
    writes: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'labyrinthRunLedger' && game.settings.labyrinthRunLedger !== false,
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        setSetting: (...args) => game.writes.push(args),
        setSettingValue: (...args) => game.writes.push(args),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        getCurrentCharacterId: () => game.characterId,
        getInitClientData: () => game.clientData,
        getInventory: () => game.inventory,
        getSlottedTalismans: () => [],
        getCharacterTalismans: () => [],
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        getPrice: (hrid) => (hrid in game.prices ? { ask: game.prices[hrid] } : null),
    },
}));
const clearRate = vi.hoisted(() => ({
    getCombatCrateBuffs: () => [],
    getTeaCrateBuffs: () => [],
    getCrateBuffs: () => [],
    getPlayerEffectiveCombatLevel() {
        return 110 + this.getCombatCrateBuffs().reduce((sum, b) => sum + b.flatBoost, 0);
    },
    getCombatSkipRoomLevel() {
        return this.getPlayerEffectiveCombatLevel() + 20;
    },
    getTargetRoomLevel() {
        return 120 + this.getTeaCrateBuffs().reduce((sum, b) => sum + b.flatBoost, 0);
    },
    getLabyrinthLoadoutId: (hrid) => game.loadouts[hrid] ?? 0,
    buildLabyrinthPlayerDTO: (id) => (game.missingDto.has(id) ? null : { hrid: 'player1', loadout: id }),
    getLabyrinthCombatBuffs: () => [],
    inLabyrinthFight: () => game.fight,
    _simInputsComplete: () => !game.incomplete,
    loadOutcomes: async () => {},
    observedOutcome: (hrid, level) => game.observed?.(hrid, level) ?? null,
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: clearRate }));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        snapshotsReady: true,
        get snapshots() {
            return game.snapshots;
        },
        resolveEquipment: () => [],
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    readScopedChecked: async (base) => (base === 'labyrinthRunLedger' ? game.ledger : { ok: true, value: game.tally }),
}));
vi.mock('../combat/labyrinth-rules.js', async (importOriginal) => ({
    ...(await importOriginal()),
    labyrinthRulesNow: () => game.rules,
    countedBeforePatch: (at) => at < 1000,
}));
vi.mock('./combat-sim-adapter.js', () => ({
    buildGameDataPayload: () => (game.clientData ? { ...game.clientData } : null),
    buildPlayerDTO: () => ({ equipment: {}, hrid: 'player1' }),
    getCommunityBuffs: () => ({}),
    getLabyrinthMonsters: () => [
        { hrid: '/monsters/test_bear', name: 'Test Bear' },
        { hrid: '/monsters/test_owl', name: 'Test Owl' },
    ],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runLabyrinthSimulation: async (params) => {
        game.sims.push(params);
        return game.simImpl(params);
    },
}));
vi.mock('./upgrade-advisor.js', () => ({
    computeSkillingClearRatesFromEditor: (roomLevel, dto, teas) => {
        game.skillTeas.push(teas.join());
        return [
            'milking',
            'foraging',
            'woodcutting',
            'cheesesmithing',
            'crafting',
            'tailoring',
            'cooking',
            'brewing',
            'alchemy',
            'enhancing',
        ].map((id) => {
            const clearChance = Math.max(0, Math.min(1, (200 - roomLevel) / 80));
            return {
                skillHrid: `/skills/${id}`,
                clearChance,
                expectedSeconds: clearChance > 0 ? 40 / clearChance : Infinity,
            };
        });
    },
}));

const { LabRunForecast, againstRuns, calibration, compareRefusal, compareVariants, fightMismatches } =
    await import('./lab-run-forecast.js');
const { crateCost, fightProbe, readForecastInputs, skipLevelsUnder, skillProbe } = await import('./lab-run-inputs.js');

const CRATES = ['basic', 'advanced', 'expert'];
const crateMap = () =>
    Object.fromEntries(
        CRATES.flatMap((tier, i) => [
            [`/items/${tier}_tea_crate`, [{ typeHrid: '/buff_types/milking_level', flatBoost: (i + 1) * 5 }]],
            [`/items/${tier}_coffee_crate`, [{ typeHrid: '/buff_types/melee_level', flatBoost: (i + 1) * 5 }]],
            [`/items/${tier}_food_crate`, []],
        ])
    );

const crateStock = (tier) =>
    ['tea', 'coffee', 'food'].map((kind) => ({
        itemHrid: `/items/${tier}_${kind}_crate`,
        count: 3,
        itemLocationHrid: '/item_locations/inventory',
    }));

const supply = (kind, tier, count) => ({
    itemHrid: `/items/${tier}_${kind}`,
    count,
    itemLocationHrid: '/item_locations/inventory',
});

/** The chance of one attempt at a room, by level */
const chanceAt = (level) => Math.max(0, Math.min(1, (170 - level) / 60));
const fight = (params) => ({
    labyAttemptCount: 100,
    encounters: Math.round(100 * chanceAt(params.roomLevel)),
    simulatedTime: 100 * 30e9,
});

function reset() {
    game.characterId = 'char-a';
    game.clientData = {
        versionTimestamp: 'v1',
        labyrinthCrateDetailMap: crateMap(),
        itemDetailMap: {
            '/items/expert_torch': { description: '20% chance to preserve' },
            '/items/expert_shroud': {},
            '/items/expert_beacon': {},
        },
    };
    game.characterData = {
        characterSetting: {
            labyrinthTorchHrid: '/items/expert_torch',
            labyrinthShroudHrid: '/items/expert_shroud',
            labyrinthBeaconHrid: '/items/expert_beacon',
            labyrinthTeaCrateHrid: '/items/expert_tea_crate',
            labyrinthCoffeeCrateHrid: '/items/expert_coffee_crate',
            labyrinthFoodCrateHrid: '/items/expert_food_crate',
            labyrinthRushForExitFloor: 2,
            labyrinthShroudAutoUse: 'never',
            labyrinthFullAutoFloor: 0,
            labyrinthMaxAttemptsPerRoom: 0,
            labyrinthSkipTestBear: 100,
            labyrinthSkipTestOwl: 100,
            ...Object.fromEntries(
                [
                    'Milking',
                    'Foraging',
                    'Woodcutting',
                    'Cheesesmithing',
                    'Crafting',
                    'Tailoring',
                    'Cooking',
                    'Brewing',
                    'Alchemy',
                    'Enhancing',
                ].map((s) => [`labyrinthSkip${s}`, 100])
            ),
        },
        characterInfo: {
            labyrinthTorchCap: 200,
            labyrinthShroudCap: 6,
            labyrinthBeaconCap: 8,
            labyrinthPathCap: 10,
        },
    };
    game.inventory = [
        supply('torch', 'expert', 120),
        supply('shroud', 'expert', 4),
        supply('beacon', 'expert', 8),
        ...CRATES.flatMap(crateStock),
    ];
    game.prices = {
        '/items/expert_torch': 100,
        '/items/expert_shroud': 1000,
        '/items/expert_beacon': 500,
        ...Object.fromEntries(
            CRATES.flatMap((tier) => ['tea', 'coffee', 'food'].map((c) => [`/items/${tier}_${c}_crate`, 2000]))
        ),
    };
    game.settings = { labyrinthPathClearThreshold: 40 };
    game.sims = [];
    game.simImpl = fight;
    game.fight = false;
    game.loadouts = {};
    game.snapshots = {};
    game.skillTeas = [];
    game.incomplete = false;
    game.missingDto = new Set();
    game.observed = null;
    game.ledger = { ok: true, value: [] };
    game.tally = null;
    game.rules = { era: 'constellation', stale: false, server: 'test' };
    game.writes = [];
}

const run = (floor, extra = {}) => ({
    key: String(extra.startedMs ?? 5000 + floor),
    floor,
    startTrusted: true,
    endedAt: 6000,
    ...extra,
});

let tab;
let host;
const open = (options = {}) => {
    host = document.createElement('div');
    document.body.append(host);
    tab = new LabRunForecast(host, { runs: 4, ...options });
    tab.show();
    return tab;
};
const text = (id = 'results') =>
    host.querySelector(`#mwi-labsim-forecast-${id === 'results' ? 'results' : 'compare-results'}`).textContent;

beforeEach(reset);
afterEach(() => {
    tab?.destroy();
    tab = null;
    document.body.innerHTML = '';
});

describe('the forecast block', () => {
    it('draws ranges, the setup, what ends runs and that it is not checked against runs', async () => {
        open({ runs: 30 });
        await tab.run(false);
        const out = text();
        expect(out).toContain('Setup: your loadouts, expert crates, 120 torches, 4 shrouds, 8 beacons');
        expect(out).toMatch(/Floors \d+/);
        expect(out).toContain('30 simulated runs');
        expect(out).toContain('too few for a steady range');
        expect(out).toContain('Not checked against your runs (no measured runs yet; 3 are needed).');
        expect(out).toContain('Torches ');
        expect(out).toContain('of 120');
        expect(out).toContain('Ends: ');
        expect(out).toContain('200 runs are steady to within a floor');
        expect(out).toContain('ran long');
        expect(out).toContain('No loadout is set for Test Bear, Test Owl');
        expect(out).not.toContain('could not be');
        expect(tab.isBusy()).toBe(false);
    }, 60000);

    it('prefills the rush floor and Path % from the game and Toolasha, and writes neither', async () => {
        open();
        expect(host.querySelector('#mwi-labsim-forecast-rush').value).toBe('2');
        expect(host.querySelector('#mwi-labsim-forecast-rush2').value).toBe('4');
        expect(host.querySelector('#mwi-labsim-forecast-pct').value).toBe('40');
        await tab.run(false);
        expect(game.writes).toEqual([]);
    }, 60000);

    it('keeps a figure the player typed when the tab is shown again', () => {
        open();
        const rush = host.querySelector('#mwi-labsim-forecast-rush');
        rush.value = '7';
        rush.dispatchEvent(new window.Event('input'));
        tab.show();
        expect(rush.value).toBe('7');
    });

    it('says the cost is unknown, not 0, without a price', async () => {
        delete game.prices['/items/expert_torch'];
        open();
        await tab.run(false);
        expect(text()).toContain('cost unknown (no price for torch)');
    }, 60000);

    it('names the game settings it does not model and those it could not read', async () => {
        game.characterData.characterSetting.labyrinthMaxAttemptsPerRoom = 3;
        game.characterData.characterSetting.labyrinthShroudAutoUse = 'always';
        delete game.characterData.characterSetting.labyrinthFullAutoFloor;
        open();
        await tab.run(true);
        expect(text()).toContain('Max Attempts per Room is 3');
        expect(text()).toContain('may use shrouds by itself');
        expect(text()).toContain('full automation floor was not read');
        expect(text('compare')).toContain('Changes are not compared.');
        expect(text('compare')).not.toContain('Basic crates');
        // and in the block when something else closes Compare first
        game.rules = { era: null };
        await tab.run(false);
        expect(text()).toContain('cannot be told');
        expect(text()).toContain('Max Attempts per Room is 3');
    }, 60000);

    it('names a room with no readable loadout and stops the forecast at it, never treating it as 0%', async () => {
        game.loadouts = { '/monsters/test_owl': 9 };
        game.missingDto = new Set([9]);
        open();
        await tab.run(false);
        expect(text()).toContain('No loadout could be read for: Test Owl.');
        expect(text()).toContain('had no known chance');
        expect(game.sims.every((sim) => sim.monsterHrid === '/monsters/test_bear')).toBe(true);
    }, 60000);
});

describe('refusals before a forecast', () => {
    const refused = async (match) => {
        open();
        await tab.run(false);
        expect(text()).toContain(match);
        expect(game.sims).toEqual([]);
        expect(tab.isBusy()).toBe(false);
    };

    it('no settings read', async () => {
        delete game.characterData.characterSetting;
        await refused('settings were not read');
    });
    it('no game data', async () => {
        game.clientData = null;
        await refused('not loaded');
    });
    it('no torches', async () => {
        game.inventory = [supply('shroud', 'expert', 4)];
        await refused('no torches');
    });
    it('an inventory that cannot be read', async () => {
        game.inventory = null;
        await refused('inventory could not be read');
    });
    it('a supply pick that cannot be read', async () => {
        game.characterData.characterSetting.labyrinthShroudHrid = '/items/something_else';
        await refused('Which shroud you take in is not known');
    });
    it('a cap not read', async () => {
        delete game.characterData.characterInfo.labyrinthShroudCap;
        await refused('shroud carry cap was not read');
    });
    it('every loadout still loading', async () => {
        game.loadouts = { '/monsters/test_bear': 1, '/monsters/test_owl': 1 };
        game.missingDto = new Set([1]);
        await refused('loadouts are still loading');
    });
    it('a rush floor the game did not give', async () => {
        delete game.characterData.characterSetting.labyrinthRushForExitFloor;
        await refused('rush floor was not read');
    });
    it('a Path % out of range', async () => {
        open();
        host.querySelector('#mwi-labsim-forecast-pct').value = '0';
        await tab.run(false);
        expect(text()).toContain('from 1 to 100');
    });
    it('a labyrinth fight going on', async () => {
        game.fight = true;
        await refused('A labyrinth fight is running');
    });
    it('another Lab Sim run going', async () => {
        open({ busyElsewhere: () => true });
        await tab.run(false);
        expect(text()).toContain('Another Lab Sim run');
        expect(game.sims).toEqual([]);
    });
});

describe('stopping', () => {
    it('stops when a labyrinth fight starts, without keeping a half-built table', async () => {
        game.simImpl = (params) => {
            game.fight = true;
            return fight(params);
        };
        open();
        await tab.run(false);
        expect(text()).toContain('Stopped: a labyrinth fight started.');
        expect(game.sims.length).toBe(1);
        game.fight = false;
        game.simImpl = fight;
        game.sims = [];
        await tab.run(false);
        expect(game.sims.length).toBeGreaterThan(5);
        expect(text()).toMatch(/Floors \d+/);
    }, 60000);

    it('stops on the Stop button', async () => {
        game.simImpl = (params) => {
            host.querySelector('#mwi-labsim-forecast-stop').click();
            return fight(params);
        };
        open();
        await tab.run(false);
        expect(text()).toContain('Stopped before the forecast was ready.');
        expect(game.sims.length).toBe(1);
    });

    it('takes a cancel from another Stop as a stop, not as rooms that fail', async () => {
        game.simImpl = () => {
            throw new Error('Cancelled');
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        open();
        await tab.run(false);
        expect(text()).toContain('cancelled elsewhere');
        expect(game.sims.length).toBe(1);
    });

    it('drops everything when the character switches mid-forecast', async () => {
        game.simImpl = (params) => {
            game.characterId = 'char-b';
            return fight(params);
        };
        open();
        await tab.run(false);
        expect(text()).toBe('');
        expect(text('compare')).toBe('');
        expect(tab.isBusy()).toBe(false);
        expect(host.querySelector('#mwi-labsim-forecast-go').disabled).toBe(false);
    });

    it('clears another character’s result when shown again', async () => {
        open();
        await tab.run(false);
        game.characterId = 'char-b';
        tab.show();
        expect(text()).toBe('');
    }, 60000);

    it('draws nothing after the panel is destroyed mid-forecast', async () => {
        const panel = open();
        game.simImpl = (params) => {
            panel.destroy();
            return fight(params);
        };
        await panel.run(false);
        expect(game.sims.length).toBe(1);
    });

    it('keeps its result while the panel is hidden and reuses the chances it simulated', async () => {
        open();
        await tab.run(false);
        host.style.display = 'none';
        host.style.display = 'flex';
        tab.show();
        expect(text()).toMatch(/Floors \d+/);
        game.sims = [];
        await tab.run(false);
        expect(game.sims).toEqual([]);
    }, 60000);
});

describe('calibration against measured runs', () => {
    it('counts only measured runs since the rules, on the floor the summary says it ended', () => {
        const ledger = {
            status: 'ok',
            runs: [
                run(12, { endedOn: { floor: 9 } }),
                run(13, { startTrusted: false }),
                run(14, { endedByInference: true }),
                run(8),
                run(7, { startedMs: 10 }),
            ],
        };
        expect(calibration(ledger, { server: 'test' })).toMatchObject({ floors: [9, 8], checked: false });
    });

    it('shows the floors once there are three, and keeps Compare when they are in range', async () => {
        open();
        await tab.run(false);
        const depth = Number(/Floors (\d+)/.exec(text())[1]);
        game.ledger = {
            ok: true,
            value: [run(depth), run(depth, { startedMs: 5100 }), run(depth, { startedMs: 5200 })],
        };
        await tab.run(true);
        expect(text()).toContain('measured runs ended on floors');
        expect(text('compare')).not.toContain('Not checked');
        expect(text('compare')).not.toContain('withdrawn');
    }, 120000);

    it('withdraws Compare when two of the last three runs fall outside the range', async () => {
        game.ledger = { ok: true, value: [run(14), run(14, { startedMs: 5100 }), run(1, { startedMs: 5200 })] };
        open();
        await tab.run(true);
        expect(text('compare')).toContain('Compare is withdrawn');
    }, 60000);

    it('says a failed read and an off ledger apart from no runs', async () => {
        game.ledger = { ok: false, value: null };
        open();
        await tab.run(false);
        expect(text()).toContain('your recorded runs could not be read');
        game.settings.labyrinthRunLedger = false;
        await tab.run(false);
        expect(text()).toContain('the labyrinth run ledger is off');
    }, 60000);

    it('does not compare under other or unknown rules, or when the rooms seen disagree with the model', () => {
        const check = { checked: false, floors: [] };
        const depth = { low: 1, high: 2 };
        expect(compareRefusal({ rules: { era: null } }, check, depth)).toContain('cannot be told');
        expect(compareRefusal({ rules: { era: 'constellation', stale: true } }, check, depth)).toContain(
            'cannot be told'
        );
        expect(compareRefusal({ rules: { era: 'before' } }, check, depth)).toContain('differ from');
        const tally = { floors: { 2: { cols: [8] } } };
        expect(compareRefusal({ rules: { era: 'constellation' }, tally }, check, depth)).toContain('do not match');
        expect(compareRefusal({ rules: { era: 'constellation' }, tally: null }, check, depth)).toBeNull();
    });
});

describe('fights that disagree with the table', () => {
    it('are named once a monster has 30 tries in rooms of 20 to 80 percent', async () => {
        // The owl did as the sim said at the time, whatever it says now; its other 90 tries had no odds
        game.observed = (hrid) => ({
            attempts: 100,
            clears: 0,
            then: { judged: 10, clears: hrid === '/monsters/test_bear' ? 0 : 5, expected: 5, variance: 2.5 },
        });
        open();
        await tab.run(false);
        expect(text()).toContain('Test Bear: your recorded fights cleared 0%');
        expect(text()).not.toContain('Test Owl: your recorded');
    }, 60000);

    it('count only when this version predicted them, or when nothing tells', async () => {
        vi.stubGlobal('GM_info', { script: { version: '9.9.9' } });
        const by = { '/monsters/test_bear': '9.9.9+patch+tal', '/monsters/test_owl': '9.9.8+patch+tal' };
        const then = { judged: 10, clears: 0, expected: 5, variance: 2.5 };
        const monsters = [...Object.keys(by), '/monsters/unnamed'];
        game.observed = (hrid) => ({ attempts: 10, clears: 0, then, predictedBy: by[hrid] });
        const missed = await fightMismatches({ monsters, nameOf: (hrid) => hrid });
        vi.unstubAllGlobals();
        expect(missed.map((miss) => miss.hrid)).toEqual(['/monsters/test_bear', '/monsters/unnamed']);
    });

    it('are not judged on fewer', async () => {
        game.observed = (_hrid, level) => ({
            attempts: 100,
            clears: 0,
            then: { judged: level % 20 === 0 ? 1 : 0, clears: 0, expected: level % 20 === 0 ? 0.5 : 0, variance: 0 },
        });
        open();
        await tab.run(false);
        expect(text()).not.toContain('your recorded fights');
    }, 60000);
});

describe('Compare', () => {
    it('plays one change per row against the same floors', async () => {
        open();
        await tab.run(true);
        const out = text('compare');
        for (const label of [
            'No crates',
            'Basic crates',
            'Advanced crates',
            'Rush to floor 4',
            '200 torches',
            '2 shrouds',
        ]) {
            expect(out).toContain(label);
        }
        expect(out).not.toContain('Expert crates');
        expect(out).toContain('Not checked against your runs.');
    }, 120000);

    it('says so when a change has no clear difference or too little to judge', async () => {
        const inputs = { gameData: { labyrinthCrateDetailMap: {} }, crates: {}, supplies: {}, caps: {} };
        expect(compareVariants(inputs, { compareRush: true, compareRushFloor: 3, rushFloor: 3 })).toEqual([]);
        open({ runs: 10 });
        await tab.run(true);
        expect(text('compare')).toContain('too little to judge');
    }, 60000);

    it('offers no supply row that would change nothing and no crate the game lacks', () => {
        const inputs = {
            gameData: { labyrinthCrateDetailMap: {} },
            crates: { tea: '', coffee: '', food: '' },
            supplies: { torch: 100, shroud: 1, beacon: 0 },
            caps: { torch: 100, shroud: 1, beacon: 0 },
        };
        const chosen = { compareCrates: true, compareSupplies: true, compareRush: false };
        expect(compareVariants(inputs, chosen)).toEqual([]);
    });
});

describe('what the probes and crates give', () => {
    it('raises the skip levels with the crates of a row, without touching the ones in force', () => {
        const gameData = { labyrinthCrateDetailMap: crateMap() };
        const setting = { labyrinthSkipTestBear: 100 };
        const none = skipLevelsUnder({ tea: '', coffee: '', food: '' }, ['/monsters/test_bear'], setting, gameData);
        const basic = skipLevelsUnder(
            { tea: '', coffee: '/items/basic_coffee_crate', food: '' },
            ['/monsters/test_bear'],
            setting,
            gameData
        );
        expect(basic['/monsters/test_bear'] - none['/monsters/test_bear']).toBe(5);
        expect(clearRate.getCombatCrateBuffs()).toEqual([]);
        // A subject without a skip setting is left out, never filled in
        expect('/monsters/test_owl' in none).toBe(false);
    });

    it('leaves a crate cost unknown when one crate has no price', () => {
        delete game.prices['/items/basic_food_crate'];
        const crates = {
            tea: '/items/basic_tea_crate',
            coffee: '/items/basic_coffee_crate',
            food: '/items/basic_food_crate',
        };
        expect(crateCost(crates)).toBeNull();
        expect(crateCost({ tea: '', coffee: '', food: '' })).toBe(0);
    });

    it('gives the time of one attempt, a finite one at 0%, and fails a room with no setup', async () => {
        const inputs = { fightDtos: {}, skillDto: {}, gameData: {} };
        const probe = fightProbe(inputs, { tea: '', coffee: '', food: '' }, { onCancelled: () => {} });
        expect(await probe('/monsters/test_bear', 100)).toEqual({ failed: true });
        const skill = skillProbe(inputs, { tea: '' });
        expect(await skill('/skills/milking', 100)).toEqual({ chance: 1, seconds: 40 });
        expect(await skill('/skills/milking', 250)).toEqual({ chance: 0, seconds: 120 });
    });
});

describe('which crates are played', () => {
    const fightCratesSeen = () => [...new Set(game.sims.map((sim) => sim.crates.join()))].sort();

    it('gives each row its own crates, in the fights and in the skill rooms', async () => {
        open({ runs: 1 });
        await tab.run(true);
        const fights = CRATES.map((tier) => `/items/${tier}_coffee_crate,/items/${tier}_food_crate`);
        expect(fightCratesSeen()).toEqual(['', ...fights].sort());
        const teas = [...new Set(game.skillTeas)].sort();
        expect(teas).toEqual(['', ...CRATES.map((tier) => `/items/${tier}_tea_crate`)].sort());
    }, 60000);

    it('simulates a room on one seed whatever the crates', async () => {
        open({ runs: 1 });
        await tab.run(true);
        const rooms = new Map();
        for (const sim of game.sims) {
            const room = `${sim.monsterHrid}@${sim.roomLevel}`;
            rooms.set(room, [...(rooms.get(room) ?? []), sim.seed]);
        }
        const shared = [...rooms.values()].filter((seeds) => seeds.length > 1);
        expect(shared.length).toBeGreaterThan(0);
        for (const seeds of shared) expect(new Set(seeds).size).toBe(1);
        expect(Number.isInteger(shared[0][0])).toBe(true);
    }, 60000);

    it('counts a picked crate that is not in the bag as not taken, and says so', async () => {
        game.inventory = game.inventory.filter((item) => !item.itemHrid.includes('crate'));
        open({ runs: 1 });
        await tab.run(true);
        expect(text()).toContain('no crates');
        expect(text()).toContain('Not in your inventory, so counted as not taken in:');
        expect(game.sims[0].crates).toEqual([]);
        expect(game.skillTeas[0]).toBe('');
        expect(text('compare')).toContain('Expert crates (not owned)');
        expect(text('compare').split('crates you do not have')).toHaveLength(2);
    }, 60000);

    it('takes every tier from one reading, whatever changes while it runs', async () => {
        const read = await readForecastInputs();
        game.prices = {};
        game.characterData.characterSetting.labyrinthSkipTestBear = undefined;
        const tier = read.inputs.crateTiers.find((entry) => entry.tier === 'basic');
        expect(tier.cost).toBe(6000);
        expect(tier.skipLevels['/monsters/test_bear']).toBeGreaterThan(0);
    });

    it('leaves the supply rows out for a supply that is not picked', async () => {
        game.characterData.characterSetting.labyrinthShroudHrid = '';
        open({ runs: 1 });
        await tab.run(true);
        expect(text('compare')).toContain('No shroud is picked');
        expect(text('compare')).not.toContain('6 shrouds');
        expect(text('compare')).toContain('4 beacons');
    }, 60000);
});

describe('loadouts', () => {
    it('says when a loadout that is set no longer exists, and names skill rooms with none', async () => {
        game.loadouts = { '/monsters/test_bear': 5 };
        game.characterData.characterSetting.labyrinthLoadoutMilking = 7;
        open({ runs: 4 });
        await tab.run(false);
        expect(text()).toContain('The loadout set for Test Bear, Milking has nothing saved');
        expect(text()).toContain('No loadout is set for Test Owl, Foraging');
    }, 60000);

    it('takes a 0% off incomplete inputs as not known', async () => {
        game.incomplete = true;
        const inputs = { fightDtos: { m: {} }, fightComplete: { m: false }, gameData: {} };
        game.simImpl = () => ({ labyAttemptCount: 100, encounters: 0, simulatedTime: 1e11 });
        const probe = fightProbe(inputs, {}, { onCancelled: () => {} });
        expect(await probe('m', 100)).toEqual({ failed: true });
        const complete = fightProbe({ ...inputs, fightComplete: { m: true } }, {}, { onCancelled: () => {} });
        expect((await complete('m', 100)).chance).toBe(0);
    });

    it('does not keep a table with a room that could not be simulated', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        game.simImpl = (params) => {
            if (params.monsterHrid === '/monsters/test_owl') throw new Error('boom');
            return fight(params);
        };
        open({ runs: 4 });
        await tab.run(false);
        game.simImpl = fight;
        game.sims = [];
        await tab.run(false);
        expect(game.sims.some((sim) => sim.monsterHrid === '/monsters/test_owl')).toBe(true);
    }, 60000);

    it('takes the game’s three when the character has no Max Path', async () => {
        delete game.characterData.characterInfo.labyrinthPathCap;
        expect((await readForecastInputs()).inputs.next.pathCap).toBe(3);
    });

    it('walks with the choices the Path button has', async () => {
        expect((await readForecastInputs()).inputs.next).toMatchObject({ pathTieBreak: 'time', pathChests: 'all' });
        game.settings = { ...game.settings, labyrinthPathTieBreak: 'reveals', labyrinthPathChests: 'near' };
        expect((await readForecastInputs()).inputs.next).toMatchObject({ pathTieBreak: 'reveals', pathChests: 'near' });
        game.settings = { ...game.settings, labyrinthPathOrder: 'chests' };
        expect((await readForecastInputs()).inputs.next.pathOrder).toBe('chests');
        game.settings = { ...game.settings, labyrinthPathOrder: 'x' };
        expect((await readForecastInputs()).inputs.next.pathOrder).toBe('exit');
        // A value that is no choice reads as the default
        game.settings = { ...game.settings, labyrinthPathTieBreak: 'x', labyrinthPathChests: 'x' };
        expect((await readForecastInputs()).inputs.next).toMatchObject({ pathTieBreak: 'time', pathChests: 'all' });
    });
});

describe('the fields of a forecast', () => {
    const hours = (value) => {
        const field = host.querySelector('#mwi-labsim-forecast-hours');
        field.value = value;
        field.dispatchEvent(new window.Event('input'));
    };

    it('keeps a fraction of an hour', async () => {
        open({ runs: 4 });
        hours('0.2');
        await tab.run(false);
        expect(text()).toContain('stop after 0.2 h');
        expect(text()).toContain('about 0.2 h');
    }, 60000);

    it.each(['0', '-1'])(
        'says that %s hours is no limit',
        async (value) => {
            open({ runs: 4 });
            hours(value);
            await tab.run(false);
            expect(text()).toContain(`no hours limit (${value} is not a number of hours above 0)`);
        },
        60000
    );

    it('says when the settings have changed since the forecast', async () => {
        open({ runs: 4 });
        const stale = () => host.querySelector('#mwi-labsim-forecast-stale').style.display;
        await tab.run(false);
        expect(stale()).toBe('none');
        hours('1.5');
        expect(stale()).toBe('');
        hours('');
        expect(stale()).toBe('none');
        game.characterData.characterSetting.labyrinthRushForExitFloor = 5;
        tab.show();
        expect(stale()).toBe('');
    }, 60000);
});

describe('runs that ended short of the forecast', () => {
    const depth = { low: 4, high: 5 };
    const check = (runs) => ({ checked: true, floors: runs.map((r) => r.floor), runs });
    const short = { floor: 1, ranOut: false };
    const out = { floor: 1, ranOut: true };

    it('disagree only when they ran out, or went deeper', () => {
        expect(againstRuns(check([short, short, short]), depth)).toEqual({ disagrees: false, cannotTell: 3 });
        expect(againstRuns(check([out, out, short]), depth).disagrees).toBe(true);
        const deep = { floor: 9, ranOut: false };
        expect(againstRuns(check([deep, deep, short]), depth).disagrees).toBe(true);
    });

    it('are read off what the record held at the end', () => {
        const ledger = {
            status: 'ok',
            runs: [
                run(1, { endedOn: { floor: 1, torch: 40, shroud: 4 }, start: { shroud: 4 } }),
                run(2, { startedMs: 5100, endedOn: { floor: 2, torch: 40, shroud: 0 }, start: { shroud: 4 } }),
                run(3, { startedMs: 5200, endedOn: { floor: 3, torch: 0, shroud: 2 } }),
                run(4, { startedMs: 5300, endedOn: { floor: 4, torch: 9, shroud: 0 }, start: { shroud: 0 } }),
            ],
        };
        expect(calibration(ledger, { server: 'test' }).runs.map((r) => r.ranOut)).toEqual([false, true, true, false]);
    });

    it('leave Compare open, marked as not checked', async () => {
        const left = { endedOn: { floor: 1, torch: 80, shroud: 4 }, start: { shroud: 4 } };
        game.ledger = {
            ok: true,
            value: [run(1, left), run(1, { ...left, startedMs: 5100 }), run(1, { ...left, startedMs: 5200 })],
        };
        open({ runs: 4 });
        await tab.run(true);
        expect(text()).toContain('cannot tell whether you left them by hand');
        expect(text('compare')).toContain('Not checked against your runs.');
        expect(text('compare')).toContain('Basic crates');
    }, 60000);
});
