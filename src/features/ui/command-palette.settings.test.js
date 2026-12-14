/**
 * The palette's Setting entries are the schema's, and the settings panel skips a `hidden` setting. An entry for
 * one opened the panel, typed its label into the search box (hiding every row) and revealed nothing.
 */
import { describe, test, expect } from 'vitest';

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
