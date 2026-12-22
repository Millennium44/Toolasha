/** @vitest-environment happy-dom */
/**
 * The Shykai page's import button and startup polls, driven through initialize()/disable().
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const stub = vi.hoisted(() => ({ exportData: null, calculator: vi.fn(() => null) }));

vi.mock('./combat-sim-export.js', () => ({
    constructExportObject: async () => stub.exportData,
    checkBridgeStamp: () => true,
    getLastBridgeIssue: () => null,
}));
vi.mock('../../core/config.js', () => ({ default: { COLOR_ACCENT: '#123456' } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { characterSkills: [] },
        getInitClientData: () => ({ levelExperienceTable: [0, 100] }),
    },
}));
vi.mock('../combat-sim-integration/skill-calculator-ui.js', () => ({
    createCalculatorUI: stub.calculator,
    extractExpRates: () => ({ attack: 1 }),
    isActivePlayerSimulated: () => true,
    showNotSimulatedNote: () => {},
}));

const { initialize, disable } = await import('./combat-sim-integration.js');

const tick = (ms) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.innerHTML = '';
    stub.calculator.mockClear();
    stub.exportData = {
        exportObj: { 1: '{}' },
        playerIDs: ['Me', 'Player 2', 'Player 3', 'Player 4', 'Player 5'],
        importedPlayerPositions: [true, false, false, false, false],
        zone: '/actions/combat/fly',
        isZoneDungeon: false,
        difficultyTier: 0,
        isParty: false,
        profileWarnings: [],
    };
});

afterEach(() => {
    disable();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

async function pressImport(extraHtml) {
    document.body.innerHTML = `<div><div><button id="buttonImportExport"></button></div></div>${extraHtml}`;
    initialize();
    await tick(200);
    const button = document.querySelector('#toolasha-import-button');
    button.click();
    await tick(100);
    return button;
}

describe('the import button', () => {
    test('reports the import when the sim has its field and button', async () => {
        const button = await pressImport('<input id="inputSetGroupCombatAll"><button id="buttonImportSet"></button>');

        expect(button.textContent).toBe('✓ Imported');
    });

    test.each([
        ['field', '<button id="buttonImportSet"></button>'],
        ['button', '<input id="inputSetGroupCombatAll">'],
    ])('reports a failure when the sim has no import %s', async (_name, html) => {
        const button = await pressImport(`${html}<a id="player1-tab">Player 1</a>`);

        expect(button.textContent).toBe('Import Failed');
        // The sim still holds its old build, so it is not relabeled as yours
        expect(document.querySelector('#player1-tab').textContent).toBe('Player 1');
        await tick(3000);
        expect(button.textContent).toContain('Import from Toollennium');
    });
});

describe('the results panel polls', () => {
    const PANEL = '<div class="col-md-5"><div id="simulationResultExperienceGain"></div></div>';
    const addResults = async () => {
        document.querySelector('#simulationResultExperienceGain').innerHTML = '<div class="row"></div>';
        await tick(200);
    };

    test('a panel appearing while enabled gets the calculator', async () => {
        initialize();
        document.body.innerHTML = PANEL;
        await tick(200);
        await addResults();

        expect(stub.calculator).toHaveBeenCalledTimes(1);
    });

    test('a panel appearing after disable is left alone', async () => {
        initialize();
        disable();
        document.body.innerHTML = PANEL;
        await tick(200);
        await addResults();

        expect(stub.calculator).not.toHaveBeenCalled();
    });

    test('initializing twice watches the panel once', async () => {
        initialize();
        initialize();
        document.body.innerHTML = PANEL;
        await tick(200);
        await addResults();

        expect(stub.calculator).toHaveBeenCalledTimes(1);
    });

    test('results arriving just before disable draw nothing', async () => {
        initialize();
        document.body.innerHTML = PANEL;
        await tick(200);
        document.querySelector('#simulationResultExperienceGain').innerHTML = '<div class="row"></div>';
        await tick(0);
        disable();
        await tick(200);

        expect(stub.calculator).not.toHaveBeenCalled();
    });

    test('two quick result updates draw the calculator once', async () => {
        initialize();
        document.body.innerHTML = PANEL;
        await tick(200);
        const exp = document.querySelector('#simulationResultExperienceGain');
        exp.innerHTML = '<div class="row"></div>';
        await tick(50);
        exp.innerHTML = '<div class="row"></div>';
        await tick(200);

        expect(stub.calculator).toHaveBeenCalledTimes(1);
    });
});
