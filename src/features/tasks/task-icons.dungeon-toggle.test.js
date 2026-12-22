/**
 * @vitest-environment happy-dom
 *
 * Turning "Show dungeon icons" off or on reaches the cards already on the board and the filter bar.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ values: {}, listeners: new Map() }));
const store = vi.hoisted(() => ({ filters: { battle: true, dungeons: { chimerical_den: true } } }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings.values[key] ?? false,
        isFeatureEnabled: (key) => settings.values[key] ?? false,
        onSettingChange: (key, fn) => settings.listeners.set(key, fn),
        offSettingChange: (key) => settings.listeners.delete(key),
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (key) => key,
    readScoped: async () => store.filters,
    writeScoped: async () => true,
}));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => ({}), set: async () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: { '/items/milk': { name: 'Milk' } },
            actionDetailMap: {
                '/actions/combat/chimerical_den': {
                    combatZoneInfo: {
                        isDungeon: true,
                        dungeonInfo: { fixedSpawnsMap: { 1: [{ combatMonsterHrid: '/monsters/frog' }] } },
                    },
                },
            },
            combatMonsterDetailMap: { '/monsters/frog': { name: 'Frog' } },
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/asset-manifest.js', () => ({
    default: {
        fetchManifest: async () => ({
            actions: '/actions_sprite.svg',
            monsters: '/monsters_sprite.svg',
            misc: '/misc_sprite.svg',
        }),
    },
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

const { default: taskIcons } = await import('./task-icons.js');

vi.stubGlobal('fetch', async () => ({ ok: false }));

const dungeonBadges = () => document.querySelectorAll('.mwi-task-icon-dungeon').length;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function toggle(value) {
    settings.values.taskIconsDungeons = value;
    settings.listeners.get('taskIconsDungeons')?.(value);
}

beforeEach(async () => {
    settings.values = { taskIconsDungeons: true };
    settings.listeners.clear();
    document.body.innerHTML = `
        <div class="TasksPanel_taskList__x">
            <div class="RandomTask_randomTask__x">
                <div class="RandomTask_name__x">Defeat - Frog</div>
            </div>
        </div>`;
    taskIcons.initialize();
    await flush();
});

afterEach(() => {
    taskIcons.disable();
});

describe('the dungeon icon setting', () => {
    test('takes the badges off the cards already drawn, and puts them back', async () => {
        expect(dungeonBadges()).toBe(1);

        toggle(false);
        await flush();
        expect(dungeonBadges()).toBe(0);

        toggle(true);
        await flush();
        expect(dungeonBadges()).toBe(1);
    });

    test('stops being listened to once task icons are off', () => {
        taskIcons.disable();

        expect(settings.listeners.has('taskIconsDungeons')).toBe(false);
    });
});
