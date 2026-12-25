/**
 * @vitest-environment happy-dom
 *
 * The binding-enhancement sync scans `dataManager.characterItems` for the
 * highest copy of a bound item. Equipped copies sit in that array without a
 * reliable `count` field, and the scan used to require `count > 0` — so the
 * actually-worn +20 was invisible, and a lower duplicate in the bag decided
 * what level the bindings (and, through updateEnhancementLevel, the stored
 * snapshot) were synced to. Same family as the highestOwnedEnhancements fix in
 * loadout-snapshot.js: only an explicit zero (a consumed stack) is a non-owner.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        storeFor,
        reset() {
            stores.clear();
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        tryGet: vi.fn(async (key, store = 'settings') => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store = 'settings') => {
            storeFor(store).set(key, structuredClone(value));
            return true;
        }),
        delete: vi.fn(async () => true),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
    };
});

const dm = vi.hoisted(() => {
    const listeners = new Map();
    return {
        charId: 'char1',
        characterItems: [],
        getCurrentCharacterId: () => dm.charId,
        getCurrentCharacterName: () => null,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({}),
        getItemDetails: () => null,
        on: (event, fn) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        off: (event, fn) => listeners.get(event)?.delete(fn),
        listeners,
    };
});

const loadoutSnapshotMock = vi.hoisted(() => ({
    snapshots: {},
    onUpdate: vi.fn(),
    offUpdate: vi.fn(),
    updateEnhancementLevel: vi.fn(),
}));

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({ default: dm }));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: { onModeChange: () => () => {} } }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { currentInventoryElem: null, onRepriced: () => () => {}, renderAllBadges: vi.fn(async () => {}) },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: loadoutSnapshotMock }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async (id) => id,
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { addItem, removeItem, flushConfigWrites, addLoadoutBinding, bindingSignature } =
    await import('./custom-tabs-data.js');

const SWORD = '/items/sword';

/** A stored config with one tab whose binding holds the sword at +5 */
function boundConfig() {
    return {
        version: 1,
        selectedTabId: null,
        tabs: [
            {
                id: 'gear',
                name: 'Gear',
                children: [],
                items: [`${SWORD}+5`],
                loadoutBindings: { Boss: [`${SWORD}+5`] },
                updatedAt: Date.now(),
            },
        ],
    };
}

let ui;

beforeEach(async () => {
    storageMock.reset();
    dm.listeners.clear();
    dm.charId = 'char1';
    dm.characterItems = [];
    loadoutSnapshotMock.updateEnhancementLevel.mockClear();
    loadoutSnapshotMock.snapshots = {
        s1: {
            name: 'Boss',
            useExactEnhancement: false,
            equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }],
        },
    };
    storageMock.storeFor('settings').set('char1_inventoryTabs_config', boundConfig());
    ui = new CustomTabsUI();
    await ui.initialize();
});

afterEach(() => {
    ui?.cleanup();
    ui = null;
    loadoutSnapshotMock.snapshots = {};
});

describe('binding enhancement sync vs equipped copies', () => {
    test('an equipped copy with no count field still decides the highest owned', () => {
        // The worn +20 has no count; a +5 duplicate sits in the bag. The sync
        // must follow the worn copy, not the duplicate.
        dm.characterItems = [
            { itemHrid: SWORD, enhancementLevel: 20, itemLocationHrid: '/item_locations/main_hand' },
            { itemHrid: SWORD, enhancementLevel: 5, count: 1 },
        ];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        expect(loadoutSnapshotMock.updateEnhancementLevel).toHaveBeenCalledWith(SWORD, 20);
        expect(ui._config.tabs[0].loadoutBindings.Boss).toContain(`${SWORD}+20`);
    });

    test('the swap in the tab dates its item list alone, not the tab', () => {
        dm.characterItems = [{ itemHrid: SWORD, enhancementLevel: 20, count: 1 }];
        const before = ui._config.tabs[0].updatedAt;

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        const tab = ui._config.tabs[0];
        expect(tab.items).toEqual([`${SWORD}+20`]);
        // The removal is dated by the items stamp, so a fold reads it as made by this copy; the name and color
        // stay with whichever copy was last edited by hand
        expect(tab.itemsUpdatedAt).toBe(ui._config.removedItems.gear[`${SWORD}+5`]);
        expect(tab.updatedAt).toBe(before);
    });

    test('an explicit zero count is still a consumed stack, not an owner', () => {
        dm.characterItems = [
            { itemHrid: SWORD, enhancementLevel: 20, count: 0 },
            { itemHrid: SWORD, enhancementLevel: 7, count: 1 },
        ];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 7 }] });

        expect(loadoutSnapshotMock.updateEnhancementLevel).toHaveBeenCalledWith(SWORD, 7);
        expect(loadoutSnapshotMock.updateEnhancementLevel).not.toHaveBeenCalledWith(SWORD, 20);
    });
});

describe('binding enhancement sync resolves the loadout by its recorded id', () => {
    async function reload(config) {
        ui.cleanup();
        storageMock.reset();
        storageMock.storeFor('settings').set('char1_inventoryTabs_config', config);
        ui = new CustomTabsUI();
        await ui.initialize();
    }

    test('a renamed exact loadout keeps its pinned copy when a highest-owned one takes its old name', async () => {
        const config = boundConfig();
        config.tabs[0].loadoutBindingIds = { Boss: { id: 's1', sig: bindingSignature([`${SWORD}+5`]) } };
        await reload(config);
        // s1 (what the tab was bound from) is exact and now named Old Boss; s2 took the name Boss
        loadoutSnapshotMock.snapshots = {
            s1: { name: 'Old Boss', useExactEnhancement: true, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
            s2: { name: 'Boss', useExactEnhancement: false, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
        };
        dm.characterItems = [{ itemHrid: SWORD, enhancementLevel: 20, count: 1 }];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        expect(ui._config.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+5`]);
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+5`]);
    });

    test('two tabs bound to one name swap only the tab whose loadout is highest-owned', async () => {
        const config = boundConfig();
        config.tabs[0].loadoutBindingIds = { Boss: { id: 's1', sig: bindingSignature([`${SWORD}+5`]) } };
        config.tabs.push({
            ...structuredClone(config.tabs[0]),
            id: 'gear2',
            name: 'Gear 2',
            loadoutBindingIds: { Boss: { id: 's2', sig: bindingSignature([`${SWORD}+5`]) } },
        });
        await reload(config);
        loadoutSnapshotMock.snapshots = {
            s1: { name: 'Old Boss', useExactEnhancement: true, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
            s2: { name: 'Boss', useExactEnhancement: false, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
        };
        dm.characterItems = [{ itemHrid: SWORD, enhancementLevel: 20, count: 1 }];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        expect(ui._config.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+5`]);
        expect(ui._config.tabs[1].loadoutBindings.Boss).toEqual([`${SWORD}+20`]);
    });
    test('with no usable id, the same-named loadout holding the item decides, not the first of the name', async () => {
        await reload(boundConfig());
        // The first "Boss" is an exact loadout of other gear; the second holds the sword and is highest-owned
        loadoutSnapshotMock.snapshots = {
            s1: {
                name: 'Boss',
                useExactEnhancement: true,
                equipment: [{ itemHrid: '/items/cheese', enhancementLevel: 0 }],
            },
            s2: { name: 'Boss', useExactEnhancement: false, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
        };
        dm.characterItems = [{ itemHrid: SWORD, enhancementLevel: 20, count: 1 }];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        expect(ui._config.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+20`]);
    });

    test('with no usable id, two same-named loadouts holding the item in different modes leave the tab alone', async () => {
        await reload(boundConfig());
        loadoutSnapshotMock.snapshots = {
            s1: { name: 'Boss', useExactEnhancement: false, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
            s2: { name: 'Boss', useExactEnhancement: true, equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] },
        };
        dm.characterItems = [{ itemHrid: SWORD, enhancementLevel: 20, count: 1 }];

        ui._checkBindingEnhancements({ endCharacterItems: [{ itemHrid: SWORD, enhancementLevel: 20 }] });

        expect(ui._config.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+5`]);
    });
});

describe('removing a loadout-bound item by hand', () => {
    const SHIELD = '/items/shield';

    beforeEach(async () => {
        ui.cleanup();
        storageMock.reset();
        const config = boundConfig();
        config.tabs[0].items = [`${SWORD}+5`, SHIELD];
        config.tabs[0].loadoutBindings = { Boss: [`${SWORD}+5`, SHIELD] };
        storageMock.storeFor('settings').set('char1_inventoryTabs_config', config);
        loadoutSnapshotMock.snapshots.s1.equipment.push({ itemHrid: SHIELD, enhancementLevel: 0 });
        ui = new CustomTabsUI();
        await ui.initialize();
    });

    test('stays removed when the loadout snapshot next syncs', () => {
        // The binding is the loadout as last seen, not the player's selection: dropping the item
        // from it made the next sync read the shield as newly added to the loadout
        const list = document.createElement('div');
        document.body.appendChild(list);
        ui._renderAssignedItems(list, 'gear');
        const shieldRow = [...list.querySelectorAll('.toolasha-ct-assigned-item')][1];
        shieldRow.querySelector('button[title="Remove"]').click();
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+5`]);

        ui._onLoadoutSnapshotUpdate();

        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+5`]);
        list.remove();
    });

    /** Remove the shield by hand, then have the loadout drop it too */
    function removeByHandThenFromLoadout() {
        ui._config = removeItem(ui._config, 'gear', SHIELD);
        loadoutSnapshotMock.snapshots.s1.equipment = [{ itemHrid: SWORD, enhancementLevel: 5 }];
        ui._onLoadoutSnapshotUpdate();
    }

    test('the loadout dropping a hand-removed item is remembered, so adding it back counts as new', async () => {
        removeByHandThenFromLoadout();
        expect(ui._config.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+5`]);
        await flushConfigWrites();
        const stored = storageMock.storeFor('settings').get('char1_inventoryTabs_config');
        expect(stored.tabs[0].loadoutBindings.Boss).toEqual([`${SWORD}+5`]);

        loadoutSnapshotMock.snapshots.s1.equipment.push({ itemHrid: SHIELD, enhancementLevel: 0 });
        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+5`, SHIELD]);
    });

    test('an item added back by hand after the loadout dropped it stays', () => {
        removeByHandThenFromLoadout();
        ui._config = addItem(ui._config, 'gear', SHIELD);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+5`, SHIELD]);
    });
});

describe('two loadouts with one name', () => {
    const BRUSH = '/items/brush';
    const SHEARS = '/items/shears';
    const HAT = '/items/hat';
    const worn = (...hrids) => hrids.map((itemHrid) => ({ itemHrid, enhancementLevel: 0 }));

    /** The tab as it stands after pressing the second loadout's button */
    async function bindTo(items) {
        ui.cleanup();
        storageMock.reset();
        const config = boundConfig();
        config.tabs[0].items = [...items];
        config.tabs[0].loadoutBindings = { Main: [...items] };
        storageMock.storeFor('settings').set('char1_inventoryTabs_config', config);
        ui = new CustomTabsUI();
        await ui.initialize();
    }

    test('a tab bound to the second keeps its items, and follows its changes', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SHEARS, HAT) },
        };
        await bindTo([SHEARS, HAT]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([SHEARS, HAT]);

        loadoutSnapshotMock.snapshots[12].equipment = worn(SHEARS, HAT, SWORD);
        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([SHEARS, HAT, SWORD]);
    });

    test('a tab both were added to keeps the items of both', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SHEARS, HAT, SWORD) },
        };
        await bindTo([BRUSH, HAT, SHEARS, SWORD]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT, SHEARS, SWORD]);
    });

    const at = (itemHrid, enhancementLevel) => ({ itemHrid, enhancementLevel });

    test('two copies of one item, added from both, both stay and follow their level', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: [at(SWORD, 5), ...worn(HAT)] },
            12: { name: 'Main', equipment: [at(SWORD, 7), ...worn(BRUSH)] },
        };
        // Added from 12 first, so the binding is not in loadout order
        const added = [`${SWORD}+7`, BRUSH, `${SWORD}+5`, HAT];
        await bindTo(added);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual(added);

        loadoutSnapshotMock.snapshots[11].equipment[0] = at(SWORD, 6);
        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+7`, BRUSH, `${SWORD}+6`, HAT]);
    });

    test('loadouts holding the same items in another order do not stop the tab following', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(BRUSH, SHEARS, HAT) },
        };
        await bindTo([BRUSH, HAT, SWORD, SHEARS]);

        // Both 12 and the two together hold the same three; the sword left the loadout
        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT, SHEARS]);
    });

    test('the same items at other levels: the tab follows its own copy up', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: [at(SWORD, 10), at(HAT, 3)] },
            12: { name: 'Main', equipment: [at(SWORD, 6), at(HAT, 3)] },
        };
        await bindTo([`${SWORD}+5`, `${HAT}+3`]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([`${SWORD}+6`, `${HAT}+3`]);
    });

    test('a loadout changed past recognition does not hand its tab to the other one', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, '/items/e', '/items/f', '/items/g', '/items/h') },
            12: { name: 'Main', equipment: worn(HAT, SWORD) },
        };
        await bindTo([BRUSH, HAT]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT]);
    });

    test('an item another loadout of the name still holds is not dropped on the guess', async () => {
        // The tab was filled from the first, which has since lost the hat and the sword to the second
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, '/items/e') },
            12: { name: 'Main', equipment: worn(HAT, SWORD, SHEARS) },
        };
        await bindTo([HAT, SWORD, BRUSH]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toContain(BRUSH);
    });

    test('when there is no telling which, nothing is taken out of the tab', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SWORD, HAT) },
        };
        await bindTo([SHEARS, HAT]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([SHEARS, HAT]);
        expect(ui._config.tabs[0].loadoutBindings.Main).toEqual([SHEARS, HAT]);
    });
});

describe('a binding that records its loadout id', () => {
    const BRUSH = '/items/brush';
    const SHEARS = '/items/shears';
    const HAT = '/items/hat';
    const worn = (...hrids) => hrids.map((itemHrid) => ({ itemHrid, enhancementLevel: 0 }));

    async function bindTo(items, ids) {
        ui.cleanup();
        storageMock.reset();
        const config = boundConfig();
        config.tabs[0].items = [...items];
        config.tabs[0].loadoutBindings = { Main: [...items] };
        if (ids) {
            // `{ Main: '12' }` is proven for the items as bound; `{ Main: { id, sig } }` is taken as written
            config.tabs[0].loadoutBindingIds = Object.fromEntries(
                Object.entries(ids).map(([name, id]) => [
                    name,
                    typeof id === 'object' ? id : { id, sig: bindingSignature(items) },
                ])
            );
        }
        storageMock.storeFor('settings').set('char1_inventoryTabs_config', config);
        ui = new CustomTabsUI();
        await ui.initialize();
    }

    test('follows its own loadout where the name guess finds no telling which', async () => {
        // Equally like the bound items (one shared item each), so the name alone would leave the tab as it is
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SHEARS, HAT, SWORD) },
        };
        await bindTo([BRUSH, HAT], { Main: '12' });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items.sort()).toEqual([HAT, SHEARS, SWORD].sort());
        expect(ui._config.tabs[0].loadoutBindingIds.Main.id).toBe('12');
    });

    test('a record with no id still goes by name', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SWORD, HAT) },
        };
        await bindTo([SHEARS, HAT]);

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([SHEARS, HAT]);
    });

    test('an id that is no longer among the loadouts falls back to the name', async () => {
        loadoutSnapshotMock.snapshots = { 11: { name: 'Main', equipment: worn(BRUSH, HAT, SWORD) } };
        await bindTo([BRUSH, HAT], { Main: '99' });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT, SWORD]);
    });

    test('a renamed loadout keeps its binding and its items', async () => {
        loadoutSnapshotMock.snapshots = { 11: { name: 'Renamed', equipment: worn(BRUSH, HAT, SWORD) } };
        await bindTo([BRUSH, HAT], { Main: '11' });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].loadoutBindings.Main).toEqual([BRUSH, HAT, SWORD]);
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT, SWORD]);
    });

    test('a deleted loadout still drops its binding, items and id', async () => {
        loadoutSnapshotMock.snapshots = { 12: { name: 'Other', equipment: worn(SWORD) } };
        await bindTo([BRUSH, HAT], { Main: '11' });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].loadoutBindings).toEqual({});
        expect(ui._config.tabs[0].loadoutBindingIds).toBeUndefined();
    });

    test('a loadout renamed away, with a new one saved under the old name, keeps its own items', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main old', equipment: worn(BRUSH, HAT) },
            12: { name: 'Main', equipment: worn(SHEARS, SWORD) },
        };
        await bindTo([BRUSH, HAT], { Main: '11' });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT]);
        expect(ui._config.tabs[0].loadoutBindings.Main).toEqual([BRUSH, HAT]);
    });

    test('an id left by an older build that rewrote the binding is not trusted', async () => {
        // The id was written for [SWORD]; an older build re-bound "Main" to another loadout's items
        loadoutSnapshotMock.snapshots = {
            11: { name: 'D', equipment: worn(SWORD) },
            13: { name: 'E', equipment: worn(BRUSH, HAT) },
        };
        await bindTo([BRUSH, HAT], { Main: { id: '11', sig: bindingSignature([SWORD]) } });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).not.toContain(SWORD);
    });

    test('a stale id is dropped, not re-signed, when the name path changes the binding', async () => {
        // The id points at a renamed loadout and fails its sig; "Main" is now held by loadout 12
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Renamed', equipment: worn(SWORD) },
            12: { name: 'Main', equipment: worn(BRUSH, HAT, SHEARS) },
        };
        await bindTo([BRUSH, HAT], { Main: { id: '11', sig: bindingSignature([SWORD]) } });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items.sort()).toEqual([BRUSH, HAT, SHEARS].sort());
        expect(ui._config.tabs[0].loadoutBindingIds).toBeUndefined();
        // A second update must not find the stale id trusted again and pull the tab onto loadout 11
        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).not.toContain(SWORD);
        expect(ui._config.tabs[0].loadoutBindings.Main.sort()).toEqual([BRUSH, HAT, SHEARS].sort());
    });

    test('a plain id from an unproven form is read by name', async () => {
        loadoutSnapshotMock.snapshots = {
            11: { name: 'Main', equipment: worn(BRUSH, HAT, SWORD) },
            12: { name: 'Main', equipment: worn(SHEARS, HAT) },
        };
        await bindTo([BRUSH, HAT], { Main: { id: '12' } });

        ui._onLoadoutSnapshotUpdate();
        expect(ui._config.tabs[0].items).toEqual([BRUSH, HAT, SWORD]);
    });

    test('adding a second same-named loadout to the tab drops the id rather than keep one of two', () => {
        let c = { version: 1, tabs: [{ id: 't', name: 'T', items: [], children: [] }] };
        c = addLoadoutBinding(c, 't', 'Main', [BRUSH], '11');
        expect(c.tabs[0].loadoutBindingIds.Main.id).toBe('11');
        c = addLoadoutBinding(c, 't', 'Main', [HAT], '11');
        expect(c.tabs[0].loadoutBindingIds.Main.id).toBe('11');
        c = addLoadoutBinding(c, 't', 'Main', [SHEARS], '12');
        expect(c.tabs[0].loadoutBindingIds).toBeUndefined();
        expect(c.tabs[0].loadoutBindings.Main).toEqual([BRUSH, HAT, SHEARS]);
    });

    test('an id onto a binding that had none is not recorded (its items may be from another loadout)', () => {
        let c = {
            version: 1,
            tabs: [{ id: 't', name: 'T', items: [], children: [], loadoutBindings: { Main: [BRUSH] } }],
        };
        c = addLoadoutBinding(c, 't', 'Main', [HAT], '12');
        expect(c.tabs[0].loadoutBindingIds).toBeUndefined();
    });

    test('a loadout named like a word every object inherits can be bound', () => {
        const c = { version: 1, tabs: [{ id: 't', name: 'T', items: [], children: [] }] };
        const next = addLoadoutBinding(c, 't', 'constructor', [BRUSH], '11');
        expect(next.tabs[0].loadoutBindings.constructor).toEqual([BRUSH]);
    });
});
