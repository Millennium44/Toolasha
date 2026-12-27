/**
 * @vitest-environment happy-dom
 *
 * What an Open loot or Read books walk says is a line of the tab's header, through the real layout pass: the
 * header is redrawn mid-walk whenever a stack goes, and the words must stay in it, above the tab's tiles.
 */

import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';
import { buildCharacterPanel, buildNewInventory, tile } from './custom-tabs-inventory.fixture.js';

const sort = vi.hoisted(() => ({ onModeChange: () => () => {}, currentMode: 'none' }));
const bridge = vi.hoisted(() => ({ walk: null }));
const ITEMS = vi.hoisted(() => ['coin', 'cheese', 'milk', 'sword', 'shield', 'log', 'plank']);

vi.mock('../../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({
            itemDetailMap: Object.fromEntries(
                ITEMS.map((id, i) => [`/items/${id}`, { sortIndex: 50 - i, categoryHrid: `/c/${i % 3}` }])
            ),
            itemCategoryDetailMap: { '/c/0': { sortIndex: 3 }, '/c/1': { sortIndex: 1 }, '/c/2': { sortIndex: 2 } },
        }),
        getInventory: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../inventory-sort.js', () => ({ default: sort }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { isRendering: false, isCalculating: false, renderAllBadges: async () => {}, onRepriced: () => () => {} },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: { snapshots: {}, onUpdate: vi.fn(), offUpdate: vi.fn(), updateEnhancementLevel: vi.fn() },
}));
vi.mock('../../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));
vi.mock('../../alchemy/transmute-queue-walk.js', () => ({ default: { active: false }, ACCEPT_TIMEOUT_MS: 5000 }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    readBooksWalk: () => null,
    openLootWalk: () => bridge.walk,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { TabWalk, PANEL_ID } = await import('../tab-walk.js');

const kind = {
    id: 'loot',
    name: 'Open loot',
    verb: 'Open',
    gameButton: 'Open',
    buttonClass: 'toolasha-ct-loot-btn',
    running: 'running',
    empty: 'Opened 0',
    refusal: () => '',
    nothing: () => 'nothing',
    classify: (entries) => ({ items: entries.map((hrid) => ({ hrid, name: hrid, count: 1 })), skipped: [] }),
    now: () => ({ count: 1, held: 1 }),
    findButton: () => null,
    blocked: () => null,
    beforePresent() {},
    started() {},
    begin() {},
    sending() {},
    listen: () => [],
    itemsChanged() {},
    describe: () => ({ title: [], warnTitle: [], notes: [], worse: null }),
    summary: () => 'Opened 241 · 39.4M',
    summaryHover: () => ['Value is after tax.'],
};

describe('the line a walk writes on the tab header', () => {
    let ui;
    let inv;
    let walk;
    const header = (id = 'a') => inv.querySelector(`.toolasha-ct-section-header[data-tab-id="${id}"]`);
    const line = () => document.querySelector('.toolasha-tab-walk-line');

    beforeEach(async () => {
        vi.useFakeTimers();
        document.body.replaceChildren();
        ({ inv } = buildNewInventory(buildCharacterPanel().inventoryPanel, 'inventory_all'));
        const grid = inv.querySelector('[class*="Inventory_itemGrid"]');
        for (const old of inv.querySelectorAll('[class*="Item_itemContainer"]')) old.remove();
        for (const id of ['cheese', 'milk', 'sword']) grid.appendChild(tile(id));
        bridge.walk = walk = new TabWalk(kind);
        ui = new CustomTabsUI();
        ui._config = {
            version: 1,
            tabs: [
                { id: 'a', name: 'A', open: true, items: ['/items/cheese', '/items/milk'], children: [] },
                { id: 'b', name: 'B', open: true, items: ['/items/sword'], children: [] },
            ],
        };
        ui._configCharId = 'char';
        ui._isActive = true;
        await ui._applyLayout();
        walk.start({ tabId: 'a', anchor: header(), entries: ['/items/cheese'] });
    });

    afterEach(() => {
        walk.reset();
        ui.cleanup();
        vi.useRealTimers();
    });

    /** A stack went: the tile leaves the page and the layout pass builds the headers again */
    async function redraw() {
        const old = header();
        inv.querySelector('[class*="Item_itemContainer"]').remove();
        await ui._applyLayout();
        expect(header()).not.toBe(old);
    }

    test('has its place from the start, keeps it through a redraw, and is never drawn over the page', async () => {
        expect(line().parentElement).toBe(header());
        expect(line().textContent).toBe('');
        await redraw();
        expect(line().parentElement).toBe(header());

        walk._say(['No answer', 'no answer, press again']);
        expect(line().parentElement).toBe(header());
        expect(line().textContent).toBe('no answer, press again');
        expect(document.getElementById(PANEL_ID).textContent).not.toContain('no answer');
        // One line whatever it says, and the page does not scroll to make up for it
        const rules = document.getElementById('mwi-tab-walk-room').textContent;
        expect(rules).toContain('height: 16px; white-space: nowrap');
        expect(rules).toContain('.toolasha-ct-active { overflow-anchor: none; }');
        await redraw();
        expect(line().textContent).toBe('no answer, press again');
        expect(document.querySelectorAll('.toolasha-tab-walk-line')).toHaveLength(1);
    });

    test('the summary stays in the header through a redraw; a press on it takes it away and leaves the tab open', async () => {
        walk.stop();
        await redraw();
        expect(document.getElementById(PANEL_ID)).toBeNull();
        expect(line().parentElement).toBe(header());
        expect(line().textContent).toBe('Opened 241 · 39.4M');
        expect(line().title).toBe('Value is after tax.');
        const toggled = vi.spyOn(ui, '_onToggleTabOpen').mockImplementation(() => {});
        line().click();
        expect(toggled).not.toHaveBeenCalled();
        expect(line()).toBeNull();
        expect(document.getElementById('mwi-tab-walk-room')).toBeNull();
        await redraw();
        expect(line()).toBeNull();
    });

    test('an unpressed summary goes by itself', async () => {
        walk.stop();
        await vi.advanceTimersByTimeAsync(16000);
        expect(line()).toBeNull();
    });
});
