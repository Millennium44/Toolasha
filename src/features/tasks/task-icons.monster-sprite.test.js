/**
 * @vitest-environment happy-dom
 *
 * The monster sprite is several thousand nodes. It is loaded when a monster task is first on screen.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, isFeatureEnabled: () => false },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: { '/items/milk': { name: 'Milk' } },
            actionDetailMap: {},
            combatMonsterDetailMap: { '/monsters/fly': { name: 'Fly' } },
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/asset-manifest.js', () => ({
    default: { fetchManifest: async () => ({ monsters: '/static/media/combat_monsters_sprite.a1.svg' }) },
}));
vi.mock('./task-icon-filters.js', () => ({
    default: { initialize: () => {}, cleanup: () => {}, shouldShowDungeonBadge: () => false },
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinOnlyCost: () => 0, getActionHridFromName: () => null }));

const { default: taskIcons } = await import('./task-icons.js');

const board = (...names) => {
    document.body.innerHTML = `<div class="TasksPanel_taskList__a">${names
        .map(
            (name) =>
                `<div class="RandomTask_randomTask__a"><div class="RandomTask_content__a">` +
                `<div class="RandomTask_name__a">${name}</div></div></div>`
        )
        .join('')}</div><h1 class="TasksPanel_title__a"></h1>`;
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const injected = () => document.querySelectorAll('#mwi-injected-monsters-sprite').length;

describe('the monster sprite', () => {
    let fetched;
    let ok;

    beforeEach(() => {
        ok = true;
        fetched = vi.fn(async () => ({
            ok,
            text: async () => '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="fly"></symbol></svg>',
        }));
        vi.stubGlobal('fetch', fetched);
        taskIcons.cachedSpriteUrls.monsters = null;
    });

    afterEach(() => {
        taskIcons.disable();
        vi.unstubAllGlobals();
        document.body.innerHTML = '';
    });

    const start = async () => {
        taskIcons.initialize();
        await flush();
        await flush();
    };

    test('is not fetched for a board with no monster task', async () => {
        board('Milking - Milk');
        await start();
        expect(fetched).not.toHaveBeenCalled();
        expect(injected()).toBe(0);
        expect(document.getElementById('mwi-sprite-warning')).toBeNull();
    });

    test('is fetched and injected once when a monster task shows, with the icon pointing at it', async () => {
        board('Defeat - Fly', 'Defeat - Fly');
        await start();
        taskIcons.processAllTaskCards();
        await flush();
        expect(fetched).toHaveBeenCalledTimes(1);
        expect(injected()).toBe(1);
        const uses = [...document.querySelectorAll('.mwi-task-icon-monster use')];
        expect(uses.map((use) => use.getAttribute('href'))).toEqual([
            '/static/media/combat_monsters_sprite.a1.svg#fly',
            '/static/media/combat_monsters_sprite.a1.svg#fly',
        ]);
        expect(document.getElementById('mwi-sprite-warning')).toBeNull();
    });

    test('warns only after the load has failed, and does not retry on every redraw', async () => {
        ok = false;
        board('Defeat - Fly');
        await start();
        const attempts = fetched.mock.calls.length;
        expect(attempts).toBe(3);
        expect(document.getElementById('mwi-sprite-warning')).not.toBeNull();
        taskIcons.refreshAllIcons();
        await flush();
        expect(fetched.mock.calls.length).toBe(attempts);
    });
});
