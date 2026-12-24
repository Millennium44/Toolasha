/**
 * "Changed only" is worth nothing if it lies in either direction: a setting
 * shown as changed when it is at its default sends someone hunting for a
 * decision they never made, and one hidden when it is changed hides the
 * decision that is actually causing whatever they came to fix.
 *
 * The awkward case is types. A number typed into an input comes back as a
 * string, so `'24'` against a default of `24` must not read as a change.
 */

import { describe, test, expect, vi } from 'vitest';

const overridesMock = vi.hoisted(() => ({ overrides: {} }));
vi.mock('./custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPriceOverrides: () => overridesMock.overrides,
}));

const { isSettingChanged, isSettingRowChanged, changedSettingIds, refreshRequiredIds } =
    await import('./settings-inspection.js');
const { settingsGroups, getSettingDefinition } = await import('../../core/settings-schema.js');

describe('whether one setting differs from its default', () => {
    test('a checkbox at its default is unchanged', () => {
        expect(isSettingChanged({ type: 'checkbox', default: true }, { isTrue: true })).toBe(false);
        expect(isSettingChanged({ type: 'checkbox', default: false }, { isTrue: false })).toBe(false);
    });

    test('a flipped checkbox is changed, in both directions', () => {
        expect(isSettingChanged({ type: 'checkbox', default: true }, { isTrue: false })).toBe(true);
        expect(isSettingChanged({ type: 'checkbox', default: false }, { isTrue: true })).toBe(true);
    });

    test('checkboxWithButton counts as a checkbox', () => {
        expect(isSettingChanged({ type: 'checkboxWithButton', default: false }, { isTrue: true })).toBe(true);
    });

    test('a setting nobody has touched is at its default by definition', () => {
        expect(isSettingChanged({ type: 'checkbox', default: true }, undefined)).toBe(false);
        expect(isSettingChanged({ type: 'select', default: 'hybrid' }, null)).toBe(false);
    });

    test('a number stored as text still matches its numeric default', () => {
        // What an <input type="number"> hands back after a save round-trip
        expect(isSettingChanged({ type: 'number', default: 24 }, { value: '24' })).toBe(false);
        expect(isSettingChanged({ type: 'number', default: 24 }, { value: 12 })).toBe(true);
    });

    test('a dropdown is compared by value', () => {
        expect(isSettingChanged({ type: 'select', default: 'hybrid' }, { value: 'hybrid' })).toBe(false);
        expect(isSettingChanged({ type: 'select', default: 'hybrid' }, { value: 'optimistic' })).toBe(true);
    });

    test('a color is compared by string', () => {
        expect(isSettingChanged({ type: 'color', default: '#047857' }, { value: '#047857' })).toBe(false);
        expect(isSettingChanged({ type: 'color', default: '#047857' }, { value: '#ff0000' })).toBe(true);
    });

    test('object-valued settings compare by structure, not identity', () => {
        const definition = { type: 'enhanceGear', default: { enabled: true, level: 10 } };
        expect(isSettingChanged(definition, { value: { enabled: true, level: 10 } })).toBe(false);
        expect(isSettingChanged(definition, { value: { enabled: true, level: 11 } })).toBe(true);
    });

    test('an empty text setting with no default is unchanged', () => {
        expect(isSettingChanged({ type: 'text', default: '' }, { value: '' })).toBe(false);
        expect(isSettingChanged({ type: 'text' }, { value: '' })).toBe(false);
        expect(isSettingChanged({ type: 'text', default: '' }, { value: 'x' })).toBe(true);
    });

    test('a setting the schema does not have cannot have changed', () => {
        expect(isSettingChanged(null, { isTrue: true })).toBe(false);
    });
});

describe('the changed list across a whole settings map', () => {
    const defaults = () => {
        const map = {};
        for (const group of Object.values(settingsGroups)) {
            for (const [id, definition] of Object.entries(group.settings)) {
                const type = definition.type || 'checkbox';
                map[id] =
                    type === 'checkbox' || type === 'checkboxWithButton'
                        ? { isTrue: definition.default ?? false }
                        : { value: definition.default ?? '' };
            }
        }
        return map;
    };

    test('a freshly defaulted map has nothing changed', () => {
        expect(changedSettingIds(defaults())).toEqual([]);
    });

    test('an empty map has nothing changed either', () => {
        expect(changedSettingIds({})).toEqual([]);
    });

    test('it names exactly the settings that were touched', () => {
        const map = defaults();
        map.actionBar_enabled.isTrue = !getSettingDefinition('actionBar_enabled').default;
        map.profitCalc_pricingMode.value = 'optimistic';
        // optimistic moves the buy side off hybrid's default (ask -> bid); the sell
        // side stays 'ask' either way, so the derived pricingSide row for it does not
        expect(changedSettingIds(map).sort()).toEqual([
            'actionBar_enabled',
            'profitCalc_pricingMode',
            'profitCalc_pricingSideBuy',
        ]);
    });

    test('it returns ids in schema order, so the panel filters in place', () => {
        const map = defaults();
        map.actionBar_enabled.isTrue = false;
        map.taskSorter.isTrue = false;
        const changed = changedSettingIds(map);
        const all = Object.values(settingsGroups).flatMap((group) => Object.keys(group.settings));
        expect(changed).toEqual(all.filter((id) => changed.includes(id)));
    });
});

describe('the settings that honestly need a reload', () => {
    // The 18 settings that used to be tagged `requiresRefresh` all gained a
    // `liveStop` registry entry (feature-registry.js) whose teardown the
    // registry now runs itself on a setting change, so none of them need the
    // tag any more — see settings-schema.test.js for the roster. The schema
    // was down to zero until three settings read once at startup were tagged again (the update check, its interval, and the live-price switch); the mechanism itself is still worth testing
    // against a synthetic map so a future genuinely-refresh-only setting has
    // somewhere to prove itself. The feature-registry-gates test also tags the settings of modules whose disable()
    // does not remove everything they drew (listed there by key), so those say "refresh to apply" rather than
    // silently staying on.
    test('only the settings that are read once at startup, or whose module cannot stop live, are tagged', () => {
        expect(refreshRequiredIds().sort()).toEqual([
            'actionPanel_showLevelProgress',
            'actionPanel_showSpeedTime',
            'actionPanel_totalTime_quickInputs',
            'alchemyItemDimming',
            'alchemyItemPins',
            'alchemyItemSort',
            'alchemy_actionProtection',
            'chatCommands',
            'chatHistoryExtender',
            'combatDpsPanel',
            'combatDropLuck',
            'combatSim',
            'combatStats',
            'combatSummary',
            'dungeonTracker',
            'dungeonTrackerChatAnnotations',
            'guildRoster',
            'guildTrialLedger',
            'insights_calibration',
            'inventoryTabs',
            'labSim',
            'labyrinthRoomLogs',
            'labyrinthRunLedger',
            'labyrinthShopPrices',
            'leaderboardXPDisplay',
            'loadoutSnapshot',
            'lootLogPivot',
            'manaTracker',
            'marketSort',
            'networth',
            'networth_historyChart',
            'pricing_useLivePrices',
            'showConsumTips',
            'taskAutoReroll',
            'taskIcons',
            'taskRerollProtection',
            'tasks_mergedCraftingWalk',
            'tasks_rerollWalk',
            'treasureTracker',
            'updateCheck',
            'updateCheckHours',
            'watchlist',
            'xpTracker',
            'xpTracker_timeTillLevel',
        ]);
    });

    test('the mechanism itself: flags exactly the tagged ids, in schema order', () => {
        const groups = {
            a: { settings: { one: { requiresRefresh: true }, two: {} } },
            b: { settings: { three: {}, four: { requiresRefresh: true } } },
        };
        expect(refreshRequiredIds(groups)).toEqual(['one', 'four']);
    });

    test('if the notice ever has something to point at again, every flagged id is a real switch', () => {
        for (const id of refreshRequiredIds()) {
            const definition = getSettingDefinition(id);
            expect(definition, id).not.toBe(null);
            expect(['checkbox', 'number'], id).toContain(definition.type || 'checkbox');
        }
    });

    test('it would stay a short list — the point is that most settings are live', () => {
        const total = Object.values(settingsGroups).reduce((sum, group) => sum + Object.keys(group.settings).length, 0);
        expect(refreshRequiredIds().length).toBeLessThan(total / 10);
    });
});

describe('object values compare by structure, not construction detail', () => {
    test('key order does not make a value read as changed', () => {
        const definition = { type: 'enhanceGear', default: { enabled: true, level: 12 } };
        expect(isSettingChanged(definition, { value: { level: 12, enabled: true } })).toBe(false);
    });

    test('a genuinely different member still reads as changed', () => {
        const definition = { type: 'enhanceGear', default: { enabled: true, level: 12 } };
        expect(isSettingChanged(definition, { value: { level: 13, enabled: true } })).toBe(true);
    });

    test('nested objects and arrays are ordered too', () => {
        const definition = { type: 'text', default: { a: [{ x: 1, y: 2 }], b: 'z' } };
        expect(isSettingChanged(definition, { value: { b: 'z', a: [{ y: 2, x: 1 }] } })).toBe(false);
    });
});

describe('rows whose value is not settingsMap[id] — "Changed only" must still see them', () => {
    const buyDef = getSettingDefinition('profitCalc_pricingSideBuy');
    const sellDef = getSettingDefinition('profitCalc_pricingSideSell');
    const overridesDef = getSettingDefinition('profitCalc_customPriceOverrides');

    test('the plain per-entry check is blind to a pricing row — nothing is ever stored under its own id', () => {
        const map = { profitCalc_pricingMode: { value: 'optimistic' } };
        expect(isSettingChanged(buyDef, map[buyDef.id])).toBe(false);
    });

    test('a pricing side at the default mode and tick stays hidden', () => {
        expect(isSettingRowChanged(buyDef, {})).toBe(false);
        expect(isSettingRowChanged(sellDef, {})).toBe(false);
        expect(isSettingRowChanged(buyDef, { profitCalc_pricingMode: { value: 'hybrid' } })).toBe(false);
    });

    test('a pricing side moved by the mode is shown as changed, and one still at its default is not', () => {
        // optimistic prices buy at the bid (patient) instead of hybrid's ask (instant);
        // the sell side is 'ask' under both modes, so it is untouched
        const map = { profitCalc_pricingMode: { value: 'optimistic' } };
        expect(isSettingRowChanged(buyDef, map)).toBe(true);
        expect(isSettingRowChanged(sellDef, map)).toBe(false);
        expect(changedSettingIds(map)).toEqual(expect.arrayContaining(['profitCalc_pricingSideBuy']));
        expect(changedSettingIds(map)).not.toContain('profitCalc_pricingSideSell');
    });

    test('a pricing side moved only by its patient tick is shown, and a tick on the instant side is not', () => {
        // hybrid already prices sell patiently, so the tick alone is a real change
        expect(isSettingRowChanged(sellDef, { profitCalc_patientTickSell: { isTrue: true } })).toBe(true);
        // hybrid prices buy instantly, so the buy tick has nothing to move
        expect(isSettingRowChanged(buyDef, { profitCalc_patientTickBuy: { isTrue: true } })).toBe(false);
    });

    test('the plain per-entry check is blind to custom price overrides too — they never reach settingsMap', () => {
        overridesMock.overrides = { '/items/milk:0': { buy: 10 } };
        expect(isSettingChanged(overridesDef, undefined)).toBe(false);
        overridesMock.overrides = {};
    });

    test('custom price overrides show as changed once one exists, and hide again once cleared', () => {
        overridesMock.overrides = {};
        expect(isSettingRowChanged(overridesDef, {})).toBe(false);
        overridesMock.overrides = { '/items/milk:0': { buy: 10 } };
        expect(isSettingRowChanged(overridesDef, {})).toBe(true);
        overridesMock.overrides = {};
    });
});

describe('a color put back to its default', () => {
    test('is not changed when the color input hands it back in lowercase', () => {
        // The browser's color input always reports lowercase; this default ships as #FFFFFF
        expect(changedSettingIds({ color_remaining_xp: { value: '#ffffff' } })).toEqual([]);
        expect(changedSettingIds({ color_remaining_xp: { value: '#fffffe' } })).toEqual(['color_remaining_xp']);
    });
});
