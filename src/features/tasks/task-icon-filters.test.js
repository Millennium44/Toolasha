/** @vitest-environment happy-dom
 *
 * Six shared keys folded into one per-character record.
 *
 * The filters used to be a key for the battle toggle plus one for every dungeon,
 * all of them shared by the whole account — so turning the Chimerical badge off
 * on the market character turned it off on the iron cow too, and every new
 * dungeon the game adds cost another IndexedDB key. What is worth testing is the
 * fold: nobody should lose their filters to it, and only one character should
 * inherit the account's old ones.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ settings: {}, networthHistory: {} }));

const mockDataManager = vi.hoisted(() => ({
    characterId: 'market123',
    gameMode: 'standard',
    getCurrentCharacterId: () => mockDataManager.characterId,
    getCurrentCharacterGameMode: () => mockDataManager.gameMode,
    on: () => {},
    off: () => {},
}));

// Adoption is consent-gated now; these suites test the data plumbing,
// so the decision is treated as already made for the main character.
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'market123',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, offSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({ default: mockDataManager }));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, name = 'settings', fallback = null) => store[name]?.[key] ?? fallback,
        set: async (key, value, name = 'settings') => {
            store[name][key] = value;
            return true;
        },
        updateMany: async (name, keys, mutate) => {
            const values = {};
            for (const key of keys) values[key] = store[name]?.[key];
            const entries = mutate({ ...values });
            const written = Object.keys(entries || {});
            for (const key of written) {
                store[name][key] = entries[key];
                values[key] = entries[key];
            }
            return { values, written };
        },
        delete: async (key, name = 'settings') => {
            delete store[name][key];
            return true;
        },
        getAllKeys: async (name = 'settings') => Object.keys(store[name] || {}),
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { fetchManifest: async () => ({}) } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

const { default: taskIconFilters } = await import('./task-icon-filters.js');
const { _resetAdoptionCache } = await import('../../utils/character-key.js');

const DUNGEON_KEY = 'taskIconsFilterDungeon:chimerical_den';

/** Forget what the singleton loaded for the last test. */
function reload() {
    taskIconFilters.stateLoadPromise = null;
    taskIconFilters.stateLoadKey = null;
    taskIconFilters.isStateLoaded = false;
    taskIconFilters.state = { battle: true, dungeons: {} };
}

beforeEach(() => {
    store.settings = {};
    store.networthHistory = {};
    mockDataManager.characterId = 'market123';
    mockDataManager.gameMode = 'standard';
    localStorage.clear();
    _resetAdoptionCache();
    reload();
});

describe('folding the old keys into one', () => {
    const legacyKeys = () => {
        store.settings.taskIconsFiltersMigratedV1 = true;
        store.settings.taskIconsFilterBattle = false;
        store.settings[DUNGEON_KEY] = true;
    };

    test('the main character inherits what the account had', async () => {
        legacyKeys();

        await taskIconFilters.loadState();

        expect(taskIconFilters.getBattleFilterEnabled()).toBe(false);
        expect(taskIconFilters.getDungeonFilterEnabled('/actions/combat/chimerical_den')).toBe(true);
        expect(store.settings.taskIconFilters_market123).toEqual({
            battle: false,
            dungeons: {
                chimerical_den: true,
                sinister_circus: false,
                enchanted_fortress: false,
                pirate_cove: false,
                constellation_temple: false,
            },
        });
    });

    test('and the one-key-per-dungeon spread is gone', async () => {
        legacyKeys();

        await taskIconFilters.loadState();

        expect(store.settings.taskIconsFilterBattle).toBeUndefined();
        expect(store.settings[DUNGEON_KEY]).toBeUndefined();
        expect(store.settings.taskIconFilters).toBeUndefined();
    });

    test('the iron cow starts on the defaults instead', async () => {
        legacyKeys();
        mockDataManager.characterId = 'iron456';
        mockDataManager.gameMode = 'ironcow';

        await taskIconFilters.loadState();

        expect(taskIconFilters.getBattleFilterEnabled()).toBe(true);
        expect(taskIconFilters.getDungeonFilterEnabled('/actions/combat/chimerical_den')).toBe(false);
        expect(store.settings.taskIconFilters_iron456).toBeUndefined();
    });

    test('and leaves the old filters for the main character to claim', async () => {
        legacyKeys();
        mockDataManager.characterId = 'iron456';
        mockDataManager.gameMode = 'ironcow';
        await taskIconFilters.loadState();

        mockDataManager.characterId = 'market123';
        mockDataManager.gameMode = 'standard';
        reload();
        await taskIconFilters.loadState();

        expect(taskIconFilters.getDungeonFilterEnabled('/actions/combat/chimerical_den')).toBe(true);
    });

    test('the older localStorage filters fold in the same way', async () => {
        // The pre-IndexedDB path is still the one a long-dormant install takes
        localStorage.setItem('mwi-taskIconsFilterBattle', 'false');
        localStorage.setItem('mwi-taskIconsFilter-pirate_cove', 'true');

        await taskIconFilters.loadState();

        expect(taskIconFilters.getBattleFilterEnabled()).toBe(false);
        expect(taskIconFilters.getDungeonFilterEnabled('/actions/combat/pirate_cove')).toBe(true);
        expect(store.settings.taskIconsFiltersMigratedV1).toBe(true);
        expect(localStorage.getItem('mwi-taskIconsFilterBattle')).toBeNull();
    });

    test('nothing stored anywhere is not a migration', async () => {
        await taskIconFilters.loadState();

        expect(taskIconFilters.getBattleFilterEnabled()).toBe(true);
        expect(store.settings.taskIconFilters).toBeUndefined();
        expect(store.settings.taskIconFilters_market123).toBeUndefined();
    });
});

describe('after the fold', () => {
    test('a toggle is written under this character alone', async () => {
        await taskIconFilters.loadState();

        taskIconFilters.handleFilterClick('battle');
        await Promise.resolve();

        expect(store.settings.taskIconFilters_market123).toEqual({ battle: false, dungeons: {} });
        expect(store.settings.taskIconFilters).toBeUndefined();
    });

    test('switching character reloads rather than reusing the last one', async () => {
        // Nothing calls cleanup() on a switch — the filter bar is redrawn on
        // demand — so the memo has to notice the character changed by itself
        store.settings.taskIconFilters_market123 = { battle: false, dungeons: {} };
        store.settings.taskIconFilters_iron456 = { battle: true, dungeons: { pirate_cove: true } };
        await taskIconFilters.loadState();
        expect(taskIconFilters.getBattleFilterEnabled()).toBe(false);

        mockDataManager.characterId = 'iron456';
        mockDataManager.gameMode = 'ironcow';
        await taskIconFilters.loadState();

        expect(taskIconFilters.getBattleFilterEnabled()).toBe(true);
        expect(taskIconFilters.getDungeonFilterEnabled('/actions/combat/pirate_cove')).toBe(true);
    });
});

describe('filter counts', () => {
    function card(...dungeons) {
        const el = document.createElement('div');
        el.innerHTML = '<div class="mwi-task-icon mwi-task-icon-monster"></div>';
        for (const id of dungeons) {
            const badge = document.createElement('div');
            badge.className = 'mwi-task-icon mwi-task-icon-dungeon';
            badge.innerHTML = `<svg><use href="/actions_sprite.svg#${id}"></use></svg>`;
            el.appendChild(badge);
        }
        return el;
    }

    test('a monster found in two dungeons counts for both, not only the first badge', () => {
        const panel = document.createElement('div');
        panel.appendChild(card('chimerical_den', 'sinister_circus'));
        panel.appendChild(card('sinister_circus'));
        panel.appendChild(card());
        // Task cards are found by the game's own class, which the shared selector names
        panel.querySelectorAll(':scope > div').forEach((el) => el.setAttribute('class', 'RandomTask_randomTask__x'));

        taskIconFilters.filterIcons.clear();
        for (const id of ['battle', 'chimerical_den', 'sinister_circus']) {
            const icon = document.createElement('div');
            icon.innerHTML = '<span data-count-badge="true"></span>';
            taskIconFilters.filterIcons.set(id, icon);
        }

        taskIconFilters.updateCounts(panel);

        expect(taskIconFilters.currentCounts.get('battle')).toBe(3);
        expect(taskIconFilters.currentCounts.get('chimerical_den')).toBe(1);
        expect(taskIconFilters.currentCounts.get('sinister_circus')).toBe(2);
        taskIconFilters.filterIcons.clear();
    });

    test('the Constellation Temple has a filter icon and a count', () => {
        expect(taskIconFilters.dungeonConfig['/actions/combat/constellation_temple'].spriteId).toBe(
            'constellation_temple'
        );
        const panel = document.createElement('div');
        const el = document.createElement('div');
        el.setAttribute('class', 'RandomTask_randomTask__x');
        el.innerHTML =
            '<div class="mwi-task-icon mwi-task-icon-monster"></div>' +
            '<div class="mwi-task-icon mwi-task-icon-dungeon"><svg><use href="/actions_sprite.svg#constellation_temple"></use></svg></div>';
        panel.appendChild(el);
        taskIconFilters.filterIcons.clear();
        for (const id of ['battle', 'constellation_temple']) {
            const icon = document.createElement('div');
            icon.innerHTML = '<span data-count-badge="true"></span>';
            taskIconFilters.filterIcons.set(id, icon);
        }
        taskIconFilters.updateCounts(panel);
        expect(taskIconFilters.currentCounts.get('constellation_temple')).toBe(1);
        taskIconFilters.filterIcons.clear();
    });
});
