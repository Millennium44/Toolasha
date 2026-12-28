import { describe, expect, test } from 'vitest';
import { Window } from 'happy-dom';
import {
    annotateReads,
    bridgeIdentityFailures,
    bridgeReads,
    duplicateSingletonFailures,
    isModuleNotRecord,
    ledgerHelperFailures,
    libraryLoadOrder,
    loadBundles,
    ownershipFailures,
    simCrossingFailures,
    wiringFailures,
} from './check-bundle-smoke.mjs';

/** A bundle that publishes a namespace the way src/libraries/*.js do */
const publish = (namespace, body) =>
    `(() => { const root = window.Toolasha || {}; window.Toolasha = root; root.${namespace} = ${body}; })();`;

describe('bridge accessor parsing', () => {
    test('reads library and key from each accessor', () => {
        const source = `
export function expectedValueCalculator() {
    return toolashaRoot()?.Market?.expectedValueCalculator || null;
}
export function dataManager() {
    return toolashaRoot()?.Core?.dataManager || null;
}
export function guildTrialScoreboard() {
    return toolashaRoot()?.guildTrialScoreboard || null;
}`;
        expect(bridgeReads(source)).toEqual([
            { accessor: 'expectedValueCalculator', library: 'Market', key: 'expectedValueCalculator' },
            { accessor: 'dataManager', library: 'Core', key: 'dataManager' },
        ]);
    });

    test('marks an accessor nobody calls, and a key assigned after load', () => {
        const reads = [{ accessor: 'labSimUI', library: 'Sim', key: 'labSimUI' }];
        const unused = annotateReads(reads, [
            { path: '/src/utils/bundle-bridge.js', text: 'export function labSimUI() {}' },
        ]);
        expect(unused[0].used).toBe(false);
        const later = annotateReads(reads, [
            { path: '/src/a.js', text: 'labSimUI()' },
            { path: '/src/b.js', text: 'window.Toolasha.Sim.labSimUI = x;' },
        ]);
        expect(later[0]).toMatchObject({ used: true, publishedLater: true });
    });
});

describe('library order and module-vs-record', () => {
    test('follows the @require lines', () => {
        expect(
            libraryLoadOrder('// @require https://x/toolasha-core.js\n// @require https://x/toolasha-utils.js')
        ).toEqual(['core', 'utils']);
    });

    test('a feature registry record is not the module', () => {
        expect(isModuleNotRecord({ name: 'EV', initialize() {}, cleanup() {} })).toBe(false);
        expect(isModuleNotRecord({ name: 'EV', initialize() {}, calculateSingleContainer() {} })).toBe(true);
        class Calc {
            calculate() {}
        }
        expect(isModuleNotRecord(new Calc())).toBe(true);
        expect(isModuleNotRecord(null)).toBe(false);
    });
});

describe('loading real bundle text into one window', () => {
    const bundles = {
        core: publish('Core', '{ dataManager: { getItemDetails() {} } }'),
        utils: publish(
            'Utils',
            '{ bundleBridge: { expectedValueCalculator: () => window.Toolasha?.Market?.expectedValueCalculator || null } }'
        ),
        market: publish('Market', '{ expectedValueCalculator: { calculateSingleContainer() { return 1; } } }'),
    };
    const order = ['core', 'utils', 'market'];

    test('a healthy set loads in order and passes every check', () => {
        const { window, errors } = loadBundles(order, (name) => bundles[name], { Window });
        expect(errors).toEqual([]);
        const reads = [{ accessor: 'expectedValueCalculator', library: 'Market', key: 'expectedValueCalculator' }];
        expect(wiringFailures({ order, root: window.Toolasha, reads })).toEqual([]);
        expect(bridgeIdentityFailures(window.Toolasha, reads)).toEqual([]);
    });

    test('a bundle that throws while loading is reported and stops the run', () => {
        const broken = { ...bundles, utils: 'Toolasha.Core.nothing.here.throws();' };
        const { errors } = loadBundles(order, (name) => broken[name], { Window });
        expect(errors).toHaveLength(1);
        expect(errors[0].library).toBe('utils');
    });

    test('the #671 shape — a utils copy that is not the market instance — fails the identity check', () => {
        const stale = {
            ...bundles,
            utils: publish(
                'Utils',
                '{ bundleBridge: { expectedValueCalculator: () => ({ calculateSingleContainer() { return null; } }) } }'
            ),
        };
        const { window } = loadBundles(order, (name) => stale[name], { Window });
        const reads = [{ accessor: 'expectedValueCalculator', library: 'Market', key: 'expectedValueCalculator' }];
        expect(bridgeIdentityFailures(window.Toolasha, reads).join('\n')).toContain('would not see the market bundle');
    });

    test('a registry record in place of the module fails the wiring check', () => {
        const record = {
            ...bundles,
            market: publish('Market', '{ expectedValueCalculator: { name: "EV", initialize() {}, cleanup() {} } }'),
        };
        const { window } = loadBundles(order, (name) => record[name], { Window });
        const reads = [{ accessor: 'expectedValueCalculator', library: 'Market', key: 'expectedValueCalculator' }];
        expect(wiringFailures({ order, root: window.Toolasha, reads }).join('\n')).toContain('feature registry record');
    });
});

describe('duplicateSingletonFailures', () => {
    const singletons = [
        {
            modulePath: 'src/features/market/profit-calculator.js',
            className: 'ProfitCalculator',
            owners: new Set(['market']),
        },
    ];
    const order = ['utils', 'market'];

    test('flags a non-owner bundle that declares the class', () => {
        const readBundle = (name) => (name === 'utils' ? 'class ProfitCalculator{}' : 'class ProfitCalculator{}');
        const failures = duplicateSingletonFailures({ singletons, order, readBundle, allowlist: new Map() });
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain('toolasha-utils.js');
    });

    test('passes when only the owner declares it, or the copy is documented', () => {
        const ownerOnly = (name) => (name === 'market' ? 'class ProfitCalculator{}' : '');
        expect(duplicateSingletonFailures({ singletons, order, readBundle: ownerOnly, allowlist: new Map() })).toEqual(
            []
        );
        const both = () => 'class ProfitCalculator{}';
        const allowlist = new Map([['src/features/market/profit-calculator.js', new Map([['utils', 'why']])]]);
        expect(duplicateSingletonFailures({ singletons, order, readBundle: both, allowlist })).toEqual([]);
    });
});

describe('ownershipFailures', () => {
    const ownership = new Map([
        ['src/a.js', { global: 'Toolasha.Combat.loadoutSnapshot' }],
        ['src/b.js', { global: 'Toolasha.Combat.buildScoreRow', named: ['ensureOwnScore'] }],
    ]);

    test('passes when every routed global is published', () => {
        const root = { Combat: { loadoutSnapshot: {}, buildScoreRow: { ensureOwnScore() {} } } };
        expect(ownershipFailures(root, ownership)).toEqual([]);
    });

    test('names a global nobody published, and a named export that is not a function', () => {
        const root = { Combat: { buildScoreRow: { ensureOwnScore: 1 } } };
        expect(ownershipFailures(root, ownership)).toEqual([
            'Toolasha.Combat.loadoutSnapshot is not published, but src/a.js is routed to it',
            'Toolasha.Combat.buildScoreRow.ensureOwnScore is not a function',
        ]);
    });
});

describe('ledgerHelperFailures', () => {
    const root = { Combat: { labyrinthRunLedger: { state: {} } } };

    test('passes when the instance lacks the helpers and the ui bundle carries its own', () => {
        expect(ledgerHelperFailures(root, 'const bars=["▁"]')).toEqual([]);
    });

    test('finds the spark glyph written as an escape, as the ASCII build writes it', () => {
        expect(ledgerHelperFailures(root, String.raw`const bars=["\u2581"]`)).toEqual([]);
        expect(ledgerHelperFailures(root, String.raw`const bars=["\u2582"]`)).toHaveLength(1);
    });

    test('fails when the ui bundle has dropped the math, or the instance gained the helpers', () => {
        expect(ledgerHelperFailures(root, 'nothing here')).toHaveLength(1);
        const withHelper = { Combat: { labyrinthRunLedger: { sparkText() {} } } };
        expect(ledgerHelperFailures(withHelper, '▁')).toHaveLength(1);
        expect(ledgerHelperFailures({}, '▁')).toEqual(['Toolasha.Combat.labyrinthRunLedger is not published']);
    });
});

describe('the simui library shares the Sim namespace', () => {
    test('a second library filling Toolasha.Sim passes the wiring check; one that publishes nothing does not', () => {
        const order = ['sim', 'simui'];
        const root = { Sim: { combatSimRunner: {} } };
        expect(wiringFailures({ order, root, reads: [] })).toEqual([]);
        expect(wiringFailures({ order, root: { Sim: {} }, reads: [] }).join('\n')).toContain('Toolasha.Sim');
    });

    test('with the test rules library loaded, the debug hooks must be attached at load', () => {
        const order = ['sim', 'simui', 'testrules'];
        const published = { Sim: { combatSimRunner: {} }, Testrules: { patchJson: '{}' } };
        expect(wiringFailures({ order, root: published, reads: [] })).toEqual([
            'Toolasha.debug.testRulesBase is not attached after the bundles load',
            'Toolasha.debug.testRulesHashes is not attached after the bundles load',
        ]);
        const hooked = { ...published, debug: { testRulesBase() {}, testRulesHashes() {} } };
        expect(wiringFailures({ order, root: hooked, reads: [] })).toEqual([]);
    });

    test('a shared module the sim library forgot to publish is reported by its global', () => {
        const crossing = new Map([
            ['src/utils/patch-gate.js', 'Toolasha.Sim.patchGate'],
            ['src/features/combat-sim/ability-order.js', 'Toolasha.Sim.abilityOrder'],
        ]);
        const root = { Sim: { patchGate: { hasPatchGameData() {} } } };
        expect(simCrossingFailures(root, crossing)).toEqual([
            'Toolasha.Sim.abilityOrder is not published, but the simui library reads ' +
                'src/features/combat-sim/ability-order.js through it',
        ]);
        expect(simCrossingFailures({ Sim: { ...root.Sim, abilityOrder: {} } }, crossing)).toEqual([]);
    });
});
