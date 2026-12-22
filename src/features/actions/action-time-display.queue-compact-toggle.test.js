/**
 * Switching "Queued actions: Compact rows" while the queue window is open, driven through the real
 * `config.setSettingValue` that the settings page calls, so the wiring from the switch to the open
 * window is what is tested. Everything but config and the schema is mocked.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null }));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, className, callback) => {
            if (className === 'QueuedActions_queuedActionsEditMenu') observerState.handler = callback;
            return () => {};
        },
        register: () => () => {},
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [],
        getActionDetails: () => null,
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [],
        getEquipment: () => [],
        getCurrentCharacterId: () => 'char-1',
        on: () => () => {},
        off: () => {},
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));

const { default: config } = await import('../../core/config.js');
const { settingsGroups } = await import('../../core/settings-schema.js');
const { default: actionTimeDisplay } = await import('./action-time-display.js');

const MARKER_CLASS = 'toolasha-queue-edit-menu-enhanced';
const COMPACT_CLASS = 'toolasha-queue-edit-menu-compact';

/** Open the game's queue window, the way its mount reaches the module. */
function openQueueWindow() {
    const menu = document.createElement('div');
    menu.className = 'QueuedActions_queuedActionsEditMenu__a';
    menu.innerHTML =
        '<div class="QueuedActions_action__b"><div class="QueuedActions_actionText__c">' +
        '<div class="QueuedActions_text__d">#2Cow</div><div>Gather 25 times</div></div></div>';
    document.body.appendChild(menu);
    observerState.handler(menu);
    return menu;
}

describe('the Compact rows setting on an open queue window', () => {
    beforeEach(() => {
        vi.spyOn(config, 'saveSettings').mockImplementation(() => {});
        config.settingsMap = {};
        for (const setting of Object.values(settingsGroups.actionQueue.settings)) {
            const checkbox = setting.type === 'checkbox';
            config.settingsMap[setting.id] = checkbox
                ? { id: setting.id, type: setting.type, isTrue: setting.default }
                : { id: setting.id, type: setting.type, value: setting.default };
        }
        config.settingsMap.actionBar_enabled = { id: 'actionBar_enabled', type: 'checkbox', isTrue: false };
        actionTimeDisplay.initialize();
    });

    afterEach(() => {
        actionTimeDisplay.disable();
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    test('switches both ways at once and keeps the rest of the window as it was', () => {
        const menu = openQueueWindow();
        expect(menu.classList.contains(COMPACT_CLASS)).toBe(true);

        config.setSettingValue('actionQueue_compactRows', false);
        expect(menu.classList.contains(COMPACT_CLASS)).toBe(false);
        expect(menu.classList.contains(MARKER_CLASS)).toBe(true);

        config.setSettingValue('actionQueue_compactRows', true);
        expect(menu.classList.contains(COMPACT_CLASS)).toBe(true);
    });
});
