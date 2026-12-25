/**
 * @vitest-environment happy-dom
 *
 * The dungeon filter bar is placed by the Task sorter, so switching the sorter off takes it down
 * with the Sort button. The sorter and the filters here are the real ones.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const gate = vi.hoisted(() => ({ panel: null, manifest: Promise.resolve({}) }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'taskIconsDungeons',
        getSettingValue: (_key, fallback) => fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _className, callback) => {
            gate.panel = callback;
            return () => (gate.panel = null);
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => '1', getCurrentCharacterGameMode: () => 'standard', on: () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        updateMany: async () => ({ values: {}, written: [] }),
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => null,
    requestAdoptionConsent: async () => null,
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { fetchManifest: () => gate.manifest } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('./task-icons.js', () => ({ default: {} }));
vi.mock('./task-reroll-protection.js', () => ({ default: { isProtected: () => false } }));

const { default: taskSorter } = await import('./task-sorter.js');

const bars = () => document.querySelectorAll('[data-mwi-task-filters]').length;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Open the task panel, as the game mounting its header reaches the sorter. */
function openPanel() {
    document.body.innerHTML =
        '<div class="TasksPanel_tasksPanel__a"><div class="TasksPanel_taskBoardInfo__b">' +
        '<div class="TasksPanel_taskSlotCount__c"></div></div><div class="TasksPanel_taskList__d"></div></div>';
    gate.panel(document.querySelector('[class*="TasksPanel_taskSlotCount"]'));
}

beforeEach(() => {
    gate.manifest = Promise.resolve({});
    taskSorter.initialize();
});

afterEach(() => {
    taskSorter.disable();
    document.body.replaceChildren();
});

describe('the dungeon filter bar follows the Task sorter', () => {
    test('switched off with the panel open: the bar goes with the Sort button', async () => {
        openPanel();
        await settle();
        expect(bars()).toBe(1);

        taskSorter.disable();

        expect(document.querySelector('[data-mwi-task-sort]')).toBeNull();
        expect(bars()).toBe(0);
    });

    test('switched off while the bar is still loading: it is not drawn afterwards', async () => {
        let loaded;
        gate.manifest = new Promise((resolve) => (loaded = resolve));
        openPanel();

        taskSorter.disable();
        loaded({});
        await settle();

        expect(bars()).toBe(0);
    });

    test('off and on again while it loads: one bar, not two', async () => {
        let loaded;
        gate.manifest = new Promise((resolve) => (loaded = resolve));
        openPanel();
        taskSorter.disable();
        taskSorter.initialize();
        const header = document.querySelector('[class*="TasksPanel_taskSlotCount"]');
        gate.panel(header);
        loaded({});
        await settle();

        expect(bars()).toBe(1);
    });
});
