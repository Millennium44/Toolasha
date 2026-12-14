/**
 * The palette's Setting entries are the schema's, and the settings panel skips a `hidden` setting. An entry for
 * one opened the panel, typed its label into the search box (hiding every row) and revealed nothing.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

import dataManager from '../../core/data-manager.js';
import { settingsGroups } from '../../core/settings-schema.js';
import { MODE_PRESETS } from '../settings/setting-presets.js';
import { CHIP_SETTING_IDS, settingEntries } from './command-palette.js';

describe('the palette lists only settings the panel draws', () => {
    const listed = new Set(settingEntries().map((entry) => entry.id));

    test('no hidden setting without a control of its own is offered', () => {
        const hidden = [];
        for (const group of Object.values(settingsGroups)) {
            for (const [id, definition] of Object.entries(group.settings)) {
                if (definition.hidden && !CHIP_SETTING_IDS.has(id)) hidden.push(id);
            }
        }
        // Real hidden ids with no row: the PFormance header toggle, the Buy/Sell dropdown's halves
        expect(hidden).toEqual(
            expect.arrayContaining(['pformanceAttribution', 'profitCalc_patientTickBuy', 'profitCalc_pricingMode'])
        );
        for (const id of hidden) expect(listed.has(id), id).toBe(false);
    });

    test('a mode, drawn as a chip, is still offered', () => {
        expect(listed.has('ironCow_enabled')).toBe(true);
    });

    test('the chip list is the modes the settings panel draws as chips', () => {
        expect([...CHIP_SETTING_IDS].sort()).toEqual(MODE_PRESETS.map((mode) => mode.settingId).sort());
    });

    test('ordinary rows are still offered', () => {
        expect(listed.has('draggableModals')).toBe(true);
    });
});

describe('an Iron Cow only setting is offered only where the panel draws its row', () => {
    const ironCowOnly = [];
    for (const group of Object.values(settingsGroups)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            if (definition.ironCowOnly && !definition.hidden) ironCowOnly.push(id);
        }
    }
    const listedFor = (gameMode) => {
        vi.spyOn(dataManager, 'getCurrentCharacterGameMode').mockReturnValue(gameMode);
        return new Set(settingEntries().map((entry) => entry.id));
    };

    afterEach(() => vi.restoreAllMocks());

    test('the schema has one (the Iron Cow valuation)', () => {
        expect(ironCowOnly).toContain('profitCalc_ironCowValuation');
    });

    test('a Standard character is not offered it', () => {
        const listed = listedFor('standard');
        for (const id of ironCowOnly) expect(listed.has(id), id).toBe(false);
        expect(listed.has('draggableModals')).toBe(true);
    });

    test('nor is a tab with no character yet', () => {
        const listed = listedFor(null);
        for (const id of ironCowOnly) expect(listed.has(id), id).toBe(false);
    });

    test('an Iron Cow character is', () => {
        const listed = listedFor('ironcow');
        for (const id of ironCowOnly) expect(listed.has(id), id).toBe(true);
    });
});
