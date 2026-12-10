/** @vitest-environment happy-dom */
import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: { setJSON: vi.fn(async () => {}), getJSON: vi.fn(async () => null), get: vi.fn(async () => null) },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: vi.fn(() => 'char-1'), on: vi.fn() },
}));
vi.mock('../../core/settings-storage.js', () => ({
    default: { setSetting: vi.fn(async () => true) },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(() => false),
        setSetting: vi.fn(),
        setSettingValue: vi.fn(),
        applyColorSettings: vi.fn(),
        onSettingChange: vi.fn(),
        offSettingChange: vi.fn(),
        settingsMap: {},
    },
}));

import settingsUI from './settings-ui.js';
import { settingsGroups } from '../../core/settings-schema.js';

describe('the "applies after refresh" note on a setting row', () => {
    test('a requiresRefresh setting shows the note', () => {
        settingsUI.currentSettings = {};
        const row = settingsUI.createSettingElement('someSetting', {
            type: 'checkbox',
            label: 'Some setting',
            default: true,
            requiresRefresh: true,
        });
        const tag = row.querySelector('.toolasha-refresh-tag');
        expect(tag).not.toBeNull();
        expect(tag.textContent).toBe('applies after refresh');
    });

    test('a setting without requiresRefresh shows none', () => {
        settingsUI.currentSettings = {};
        const row = settingsUI.createSettingElement('someSetting', {
            type: 'checkbox',
            label: 'Some setting',
            default: true,
        });
        expect(row.querySelector('.toolasha-refresh-tag')).toBeNull();
    });

    test('every requiresRefresh setting in the real schema renders the note, and no other does', () => {
        settingsUI.currentSettings = {};
        let seen = 0;
        for (const group of Object.values(settingsGroups)) {
            for (const [id, def] of Object.entries(group.settings || {})) {
                if (def.type === 'pricingSide') continue;
                const row = settingsUI.createSettingElement(id, def);
                const has = row.querySelector('.toolasha-refresh-tag') !== null;
                expect(has).toBe(Boolean(def.requiresRefresh));
                if (has) seen++;
            }
        }
        expect(seen).toBeGreaterThan(0);
    });
});
