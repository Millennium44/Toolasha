/**
 * Moving several items out of a tab survives the next sync fold.
 *
 * `moveItem` tombstones the item on the source tab and stamps the source tab at the same instant. The per-tab
 * mass-delete cap in `foldItemList` refused any fold dropping more than two items and more than half a tab, so the
 * next merge with an older copy (the gist on one device) put every moved item back in the source tab, while it also
 * stayed in the target: three items moved out of a six-item tab came back as six, in two tabs at once.
 *
 * A removal is now PROVEN when a copy in the fold that lacks the item carries a stamp at or after its tombstone, and
 * proven removals are outside the cap. The cap still refuses the case it exists for (tombstones no lacking copy backs,
 * as from a mangled record or a peer asserting deletions): those tests are here too. The worst failure is a tab
 * emptied on such a record's say-so; a narrow edge where a bulk move still reverts is the mild one.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    const land = ({ key, value, store, fold }) => {
        const map = storeFor(store);
        const stored = map.has(key) ? structuredClone(map.get(key)) : undefined;
        map.set(key, structuredClone(fold ? fold(stored, value) : value));
    };
    return {
        stores,
        storeFor,
        reset: () => stores.clear(),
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
        set: vi.fn(async (key, value, store = 'settings', _immediate = false, options = {}) => {
            land({ key, value, store, fold: options?.fold ?? null });
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
    };
});

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    addTab,
    addItem,
    addLineBreak,
    moveItem,
    removeItem,
    removeTab,
    renameTab,
    setTabColor,
    addLoadoutBinding,
    syncLoadoutBinding,
    cleanOrphanedBindings,
    saveConfig,
    loadConfig,
    adoptConfigBaseline,
    flushConfigWrites,
    _resetConfigRecords,
    LINEBREAK_HRID,
} = await import('./custom-tabs-data.js');
const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');

const KEY = 'char1_inventoryTabs_config';
const { merge, sameAs } = mergeForKey('settings', KEY);
const T0 = Date.UTC(2026, 10, 1);
let clock = T0;
/** Move the clock on, so every edit lands at its own millisecond */
const tick = (ms = 1000) => {
    clock += ms;
    vi.setSystemTime(clock);
};

const hrids = (n, prefix = 'box') => Array.from({ length: n }, (_, i) => `/items/${prefix}_${i}`);
const blank = () => ({ version: 1, selectedTabId: null, tabs: [] });

/** Walk to a tab by id, nested ones included */
function find(config, id) {
    const walk = (tabs) => {
        for (const tab of tabs || []) {
            if (tab.id === id) return tab;
            const hit = walk(tab.children);
            if (hit) return hit;
        }
        return null;
    };
    return walk(config.tabs);
}
const itemsOf = (config, id) => find(config, id).items;

/** A source tab holding `items` and an empty target, both built through the CRUD helpers */
function layout(items) {
    let config = blank();
    const source = addTab(config, null, 'Source');
    config = source.config;
    const target = addTab(config, null, 'Target');
    config = target.config;
    for (const hrid of items) {
        tick(10);
        config = addItem(config, source.tabId, hrid);
    }
    return { config, source: source.tabId, target: target.tabId };
}

/** Move each item in turn, a second apart, as a player dragging them one by one */
function moveAll(config, from, to, items) {
    let out = config;
    for (const hrid of items) {
        tick();
        out = moveItem(out, from, to, hrid);
    }
    return out;
}

let warn;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clock = T0;
    vi.setSystemTime(clock);
    storageMock.reset();
    _resetConfigRecords();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
});

describe('a bulk move out of a tab, folded with the copy from before it', () => {
    // [items in the source tab, items moved out, items left]
    const cases = [
        [4, 2, 2],
        [4, 3, 1],
        [6, 4, 2],
        [3, 3, 0],
        [10, 3, 7],
    ];

    const runs = cases.flatMap(([size, moved, left]) =>
        ['local first', 'older first'].map((order) => ({ size, moved, left, order }))
    );

    test.each(runs)('$moved of $size moved leaves $left in the source ($order)', ({ size, moved, order }) => {
        const items = hrids(size);
        const { config: older, source, target } = layout(items);
        const local = moveAll(older, source, target, items.slice(0, moved));

        const merged = order === 'local first' ? merge(local, older) : merge(older, local);

        expect(itemsOf(merged, source)).toEqual(items.slice(moved));
        expect(itemsOf(merged, target)).toEqual(items.slice(0, moved));
        // One tab each, never both
        for (const hrid of items) {
            const holders = [source, target].filter((id) => itemsOf(merged, id).includes(hrid));
            expect(holders).toHaveLength(1);
        }
        // The deletions stay on record, for the next copy that still has the items
        expect(Object.keys(merged.removedItems[source]).sort()).toEqual(items.slice(0, moved).sort());
        expect(warn).not.toHaveBeenCalled();
    });

    test('removing most of a tab by hand is not refused either', () => {
        const items = hrids(6);
        const { config: older, source } = layout(items);
        let local = older;
        for (const hrid of items.slice(0, 5)) {
            tick();
            local = removeItem(local, source, hrid);
        }
        expect(itemsOf(merge(local, older), source)).toEqual(items.slice(5));
        expect(itemsOf(merge(older, local), source)).toEqual(items.slice(5));
    });

    test('a nested source tab', () => {
        const items = hrids(6);
        let config = blank();
        const parent = addTab(config, null, 'Chests');
        config = parent.config;
        const child = addTab(config, parent.tabId, 'Purdora');
        config = child.config;
        const target = addTab(config, null, 'Elsewhere');
        config = target.config;
        for (const hrid of items) {
            tick(10);
            config = addItem(config, child.tabId, hrid);
        }
        const local = moveAll(config, child.tabId, target.tabId, items.slice(0, 4));

        for (const merged of [merge(local, config), merge(config, local)]) {
            expect(itemsOf(merged, child.tabId)).toEqual(items.slice(4));
            expect(itemsOf(merged, target.tabId)).toEqual(items.slice(0, 4));
        }
    });

    test('a nested source tab whose root the other copy edited later (the holder wins the root)', () => {
        const items = hrids(6);
        let config = blank();
        const parent = addTab(config, null, 'Chests');
        config = parent.config;
        const child = addTab(config, parent.tabId, 'Purdora');
        config = child.config;
        const sibling = addTab(config, parent.tabId, 'Other');
        config = sibling.config;
        const target = addTab(config, null, 'Elsewhere');
        config = target.config;
        for (const hrid of items) {
            tick(10);
            config = addItem(config, child.tabId, hrid);
        }
        const local = moveAll(config, child.tabId, target.tabId, items.slice(0, 4));
        // The other device renames a sibling after the move: its root copy is newer and wins the root,
        // while its copy of the source tab still holds every item
        tick();
        const peer = renameTab(config, sibling.tabId, 'Renamed');

        for (const merged of [merge(local, peer), merge(peer, local)]) {
            expect(find(merged, sibling.tabId).name).toBe('Renamed');
            expect(itemsOf(merged, child.tabId)).toEqual(items.slice(4));
            expect(itemsOf(merged, target.tabId)).toEqual(items.slice(0, 4));
        }
    });

    test('three or more items with line breaks between them', () => {
        const items = hrids(4);
        const built = layout(items.slice(0, 2));
        const { source, target } = built;
        let config = built.config;
        config = addLineBreak(config, source);
        config = addItem(config, source, items[2]);
        config = addLineBreak(config, source);
        tick();
        config = addItem(config, source, items[3]);
        const local = moveAll(config, source, target, items.slice(0, 3));

        for (const merged of [merge(local, config), merge(config, local)]) {
            expect(itemsOf(merged, source).filter((h) => h !== LINEBREAK_HRID)).toEqual([items[3]]);
            expect(itemsOf(merged, target)).toEqual(items.slice(0, 3));
        }
        // The newer copy's line-break layout is the one kept
        expect(itemsOf(merge(local, config), source)).toEqual(itemsOf(local, source));
    });

    test('items moved out and later moved back stay in the source, not the target', () => {
        const items = hrids(4);
        const { config: older, source, target } = layout(items);
        const out = moveAll(older, source, target, items.slice(0, 3));
        const back = moveAll(out, target, source, items.slice(0, 3));
        expect(back.removedItems[source]).toBeUndefined();

        for (const peer of [older, out]) {
            for (const merged of [merge(back, peer), merge(peer, back)]) {
                expect([...itemsOf(merged, source)].sort()).toEqual([...items].sort());
                expect(itemsOf(merged, target)).toEqual([]);
            }
        }
    });

    test('duplicate entries of one item, and the same item kept in a third tab', () => {
        const items = hrids(5);
        const { config: built, source, target } = layout(items);
        const keep = addTab(built, null, 'Keep');
        let config = addItem(keep.config, keep.tabId, items[0]);
        // A hand-edited or upstream-written list can repeat an hrid
        config = structuredClone(config);
        find(config, source).items = [items[0], ...items, items[1]];
        const local = moveAll(config, source, target, items.slice(0, 3));

        for (const merged of [merge(local, config), merge(config, local)]) {
            expect(itemsOf(merged, source)).toEqual(items.slice(3));
            expect(itemsOf(merged, target)).toEqual(items.slice(0, 3));
            // Tombstones are per tab: the copy in another tab is untouched
            expect(itemsOf(merged, keep.tabId)).toEqual([items[0]]);
        }
    });
});

describe('the cap still refuses deletions no copy proves', () => {
    test('an incoming record whose tombstones are newer than its own copy of the tab', () => {
        const items = hrids(6);
        const { config: local, source } = layout(items);
        tick(60_000);
        const at = clock;
        // A mangled record: the tab emptied, but stamped before the deletions it carries
        const incoming = structuredClone(local);
        find(incoming, source).items = [];
        incoming.removedItems = { [source]: Object.fromEntries(items.map((h) => [h, at])) };

        for (const merged of [merge(local, incoming), merge(incoming, local)]) {
            expect([...itemsOf(merged, source)].sort()).toEqual([...items].sort());
            expect(Object.keys(merged.removedItems[source])).toHaveLength(6);
        }
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('6 of 6 items'));
    });

    test('a bare tombstone map naming items both copies still hold', () => {
        const items = hrids(6);
        const { config: local, source } = layout(items);
        tick(60_000);
        const incoming = structuredClone(local);
        incoming.removedItems = { [source]: Object.fromEntries(items.slice(0, 5).map((h) => [h, clock])) };

        for (const merged of [merge(local, incoming), merge(incoming, local)]) {
            expect(itemsOf(merged, source)).toEqual(items);
        }
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('5 of 6 items'));
    });

    test('a proven move beside an unproven mass deletion: the move applies, the rest is refused', () => {
        const items = hrids(10);
        const { config: older, source, target } = layout(items);
        const local = moveAll(older, source, target, items.slice(0, 2));
        // Tombstones for six more, from no copy that lacks them
        tick(60_000);
        const incoming = structuredClone(older);
        incoming.removedItems = { [source]: Object.fromEntries(items.slice(2, 8).map((h) => [h, clock])) };

        for (const merged of [merge(local, incoming), merge(incoming, local)]) {
            expect([...itemsOf(merged, source)].sort()).toEqual(items.slice(2).sort());
            expect(itemsOf(merged, target)).toEqual(items.slice(0, 2));
        }
        // Six of the eight left once the proven two are gone
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('6 of 8 items'));
    });

    test('an unstamped copy that lacks the items proves nothing', () => {
        const items = hrids(6);
        const { config: local, source } = layout(items);
        tick(60_000);
        const incoming = structuredClone(local);
        const copy = find(incoming, source);
        copy.items = [];
        delete copy.updatedAt;
        delete copy.itemsUpdatedAt;
        incoming.removedItems = { [source]: Object.fromEntries(items.map((h) => [h, clock])) };

        for (const merged of [merge(local, incoming), merge(incoming, local)]) {
            expect([...itemsOf(merged, source)].sort()).toEqual([...items].sort());
        }
    });

    test('an unstamped (legacy) copy that still holds the items is never deleted from', () => {
        const items = hrids(6);
        const { config: built, source, target } = layout(items);
        const legacy = structuredClone(built);
        for (const tab of legacy.tabs) {
            delete tab.updatedAt;
            delete tab.itemsUpdatedAt;
        }
        const local = moveAll(built, source, target, items.slice(0, 4));

        // The existing rule for an unstamped holder: the ordering is unknowable, so the item is kept
        for (const merged of [merge(local, legacy), merge(legacy, local)]) {
            expect([...itemsOf(merged, source)].sort()).toEqual([...items].sort());
        }
    });
});

describe('tab removals', () => {
    test('removing most tabs by hand survives the fold with the older copy (the removal record)', () => {
        let config = blank();
        const idsMade = [];
        for (let i = 0; i < 5; i += 1) {
            tick(10);
            const made = addTab(config, null, `T${i}`);
            config = made.config;
            idsMade.push(made.tabId);
        }
        let local = config;
        for (const id of idsMade.slice(0, 4)) {
            tick();
            local = removeTab(local, id);
        }
        for (const merged of [merge(local, config), merge(config, local)]) {
            expect(merged.tabs.map((t) => t.id)).toEqual([idsMade[4]]);
        }
    });
});

describe('the save read-back fold', () => {
    test('a save made before any load folds the stored older copy without undoing the move', async () => {
        const items = hrids(6);
        const { config: older, source, target } = layout(items);
        storageMock.storeFor('settings').set(KEY, structuredClone(older));
        const local = moveAll(older, source, target, items.slice(0, 4));

        await saveConfig('char1', local);
        await flushConfigWrites();

        const stored = storageMock.storeFor('settings').get(KEY);
        expect(itemsOf(stored, source)).toEqual(items.slice(4));
        expect(itemsOf(stored, target)).toEqual(items.slice(0, 4));
    });
});

describe('item changes the loadout paths make', () => {
    const four = hrids(4, 'gear');

    /** One tab holding four items, all bound to loadout L */
    function bound() {
        const { config: built, source } = layout(four);
        return { config: addLoadoutBinding(built, source, 'L', four), tab: source };
    }
    const sync = (config, tab, items) => syncLoadoutBinding(config, tab, 'L', items).config;

    test('a loadout re-adding items beats a peer whose later rename never saw it', () => {
        const { config, tab } = bound();
        tick();
        let a = sync(config, tab, four.slice(0, 1));
        let b = sync(config, tab, four.slice(0, 1));
        tick();
        b = renameTab(b, tab, 'Renamed');
        tick();
        a = sync(a, tab, four);

        for (const merged of [merge(a, b), merge(b, a)]) {
            expect(itemsOf(merged, tab)).toEqual(four);
            // The rename is the later hand edit, and still wins the tab's own fields
            expect(find(merged, tab).name).toBe('Renamed');
        }
    });

    test('a loadout sync after a rename elsewhere does not win the name or color', () => {
        const { config, tab } = bound();
        tick();
        const b = setTabColor(renameTab(config, tab, 'Renamed'), tab, '#ff0000');
        tick();
        // The loadout swapped its first item for a +5
        const a = sync(config, tab, [`${four[0]}+5`, ...four.slice(1)]);
        expect(find(a, tab).updatedAt).toBe(find(config, tab).updatedAt);

        for (const merged of [merge(a, b), merge(b, a)]) {
            const out = find(merged, tab);
            expect(out.name).toBe('Renamed');
            expect(out.color).toBe('#ff0000');
            // The winner's order, the swapped-in item appended; the old level is gone
            expect(out.items).toEqual([...four.slice(1), `${four[0]}+5`]);
        }
    });

    test('a loadout dropping most of a tab applies past the cap (its items stamp proves it)', () => {
        const { config, tab } = bound();
        tick();
        const a = sync(config, tab, four.slice(0, 1));
        for (const merged of [merge(a, config), merge(config, a)]) {
            expect(itemsOf(merged, tab)).toEqual(four.slice(0, 1));
        }
    });

    test('an orphaned binding cleanup dates the item list it shortens', () => {
        const { config, tab } = bound();
        tick();
        const { config: a } = cleanOrphanedBindings(config, tab, new Set());
        expect(itemsOf(a, tab)).toEqual([]);
        expect(find(a, tab).itemsUpdatedAt).toBe(clock);
        expect(find(a, tab).updatedAt).toBe(find(config, tab).updatedAt);
        for (const merged of [merge(a, config), merge(config, a)]) expect(itemsOf(merged, tab)).toEqual([]);
    });
});

describe('the items stamp across builds', () => {
    /** As an older build writes it: no `itemsUpdatedAt` anywhere */
    const oldShape = (config) => {
        const out = structuredClone(config);
        const walk = (tabs) => {
            for (const tab of tabs) {
                delete tab.itemsUpdatedAt;
                walk(tab.children || []);
            }
        };
        walk(out.tabs);
        return out;
    };

    test('records without it fall back to updatedAt: a bulk move between two of them still applies', () => {
        const items = hrids(6);
        const { config: built, source, target } = layout(items);
        const older = oldShape(built);
        const local = oldShape(moveAll(built, source, target, items.slice(0, 4)));

        for (const merged of [merge(local, older), merge(older, local)]) {
            expect(itemsOf(merged, source)).toEqual(items.slice(4));
            // Neither side had the field, so the merge adds none
            expect(find(merged, source).itemsUpdatedAt).toBeUndefined();
        }
    });

    test('the merged tab carries the later items stamp of the two copies', () => {
        const { config: built, source } = layout(hrids(4));
        const older = oldShape(built);
        tick();
        const local = addItem(built, source, '/items/new');
        const at = find(local, source).itemsUpdatedAt;
        expect(at).toBe(clock);

        for (const merged of [merge(local, older), merge(older, local)]) {
            expect(find(merged, source).itemsUpdatedAt).toBe(at);
        }
        // Even where the copy without it wins the tab's own fields
        tick();
        const renamed = renameTab(older, source, 'Renamed');
        for (const merged of [merge(local, renamed), merge(renamed, local)]) {
            expect(find(merged, source).name).toBe('Renamed');
            expect(find(merged, source).itemsUpdatedAt).toBe(at);
        }
    });
});

describe('the items stamp in the save fold and the pull comparison', () => {
    test('a hand removal here does not prune an item a loadout re-added later in the stored copy', async () => {
        const three = hrids(3, 'kit');
        const built = layout(three);
        const tab = built.source;
        const base = addLoadoutBinding(built.config, tab, 'L', three);
        storageMock.storeFor('settings').set(KEY, structuredClone(base));
        const loaded = await loadConfig('char1');
        adoptConfigBaseline('char1', loaded);

        tick();
        const held = removeItem(loaded, tab, three[0]);
        // Another device: its loadout dropped the item and then put it back, after the removal here
        tick();
        let other = syncLoadoutBinding(base, tab, 'L', three.slice(1)).config;
        tick();
        other = syncLoadoutBinding(other, tab, 'L', three).config;
        storageMock.storeFor('settings').set(KEY, structuredClone(other));

        await saveConfig('char1', held);
        await flushConfigWrites();

        const stored = storageMock.storeFor('settings').get(KEY);
        expect([...itemsOf(stored, tab)].sort()).toEqual([...three].sort());
    });

    test('a fold that changes only the items stamp is news to the pull', () => {
        const { config: local, source } = layout(hrids(2));
        const folded = structuredClone(local);
        find(folded, source).itemsUpdatedAt = clock + 5000;
        expect(sameAs(local, folded)).toBe(false);
        expect(sameAs(local, structuredClone(local))).toBe(true);
    });
});
