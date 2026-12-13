/**
 * Nested custom tabs merge tab by tab across devices. A tab one side created inside another tab survives a fold with
 * a copy whose root was edited later; a tab deleted on purpose stays deleted unless the other side edited it after;
 * each tab's own fields follow that tab's newer copy. Worst failure: a tab or its items lost.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    const mock = {
        stores,
        storeFor,
        /** While set, writes wait here (as storage's debounce holds them) until `release()` */
        hold: false,
        held: [],
        reset() {
            stores.clear();
            mock.hold = false;
            mock.held = [];
        },
        land({ key, value, store, fold }) {
            const map = storeFor(store);
            const stored = map.has(key) ? structuredClone(map.get(key)) : undefined;
            map.set(key, structuredClone(fold ? fold(stored, value) : value));
        },
        /** Land the oldest held write only; later ones keep waiting */
        releaseOne() {
            const write = mock.held.shift();
            if (!write) return false;
            mock.land(write);
            write.resolve(true);
            return true;
        },
        release() {
            mock.hold = false;
            const waiting = mock.held;
            mock.held = [];
            for (const write of waiting) {
                mock.land(write);
                write.resolve(true);
            }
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
        // The fold rides with the value and runs against what is stored when the write lands, as the real one does
        set: vi.fn(async (key, value, store = 'settings', _immediate = false, options = {}) => {
            // The value is kept by reference until it lands, as storage's queue keeps it
            const write = { key, value, store, fold: options?.fold ?? null };
            if (mock.hold) return new Promise((resolve) => mock.held.push({ ...write, resolve }));
            mock.land(write);
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
    };
    return mock;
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
    loadConfig,
    saveConfig,
    adoptConfigBaseline,
    flushConfigWrites,
    addTab,
    removeTab,
    renameTab,
    setTabColor,
    moveTab,
    addItem,
    LINEBREAK_HRID,
    _resetConfigRecords,
} = await import('./custom-tabs-data.js');
const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');

const KEY = 'char1_inventoryTabs_config';
const T0 = 1_700_000_000_000;

/** A tab as stored; `stamp: null` is a pre-3.22.0 tab with no `updatedAt` */
function tab(id, { stamp = T0, items = [], children = [], name = id.toUpperCase() } = {}) {
    const out = { id, name, color: null, open: false, items, children };
    if (stamp !== null) out.updatedAt = stamp;
    return out;
}
const layout = (tabs, extra = {}) => ({ version: 1, selectedTabId: null, tabs, ...extra });

/** Every tab in the tree, by id */
function flat(config) {
    const out = new Map();
    const walk = (tabs) => {
        for (const t of tabs || []) {
            expect(out.has(t.id)).toBe(false); // a tab never shows up twice
            out.set(t.id, t);
            walk(t.children);
        }
    };
    walk(config?.tabs);
    return out;
}
const kidIds = (config, id) =>
    flat(config)
        .get(id)
        ?.children.map((t) => t.id);

const write = (config) => storageMock.storeFor('settings').set(KEY, structuredClone(config));
const stored = () => storageMock.storeFor('settings').get(KEY);

let merge;
beforeEach(() => {
    storageMock.reset();
    _resetConfigRecords();
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 1_000_000);
    // The registry hands (local, incoming); local is the side that wins ties on a pull
    merge = mergeForKey('settings', KEY).mergeForPull;
});
afterEach(() => {
    vi.useRealTimers();
});

/** Both argument orders */
const both = (a, b) => [merge(a, b), merge(b, a)];

describe('a nested tab created on one device', () => {
    test('survives the other device editing the root later, three levels deep', () => {
        // A adds D inside C inside B inside R at +200 (every ancestor stamped then); B renames R at +300
        const deviceA = layout([
            tab('R', {
                stamp: T0 + 200,
                children: [
                    tab('B', {
                        stamp: T0 + 200,
                        children: [
                            tab('C', {
                                stamp: T0 + 200,
                                children: [tab('D', { stamp: T0 + 200, items: ['/items/new'] })],
                            }),
                        ],
                    }),
                ],
            }),
        ]);
        const deviceB = layout([
            tab('R', { stamp: T0 + 300, name: 'Renamed', children: [tab('B', { children: [tab('C')] })] }),
        ]);
        for (const merged of both(deviceA, deviceB)) {
            const all = flat(merged);
            expect(all.get('R').name).toBe('Renamed');
            expect(kidIds(merged, 'C')).toEqual(['D']);
            expect(all.get('D').items).toEqual(['/items/new']);
        }
    });

    test('created through the real helper survives a later root rename on the other device', () => {
        const base = layout([tab('R', { children: [tab('B', { children: [tab('C')] })] })]);
        vi.setSystemTime(T0 + 200);
        const { config: deviceA, tabId } = addTab(base, 'C', 'Fresh');
        vi.setSystemTime(T0 + 300);
        const deviceB = renameTab(base, 'R', 'Later');
        for (const merged of both(deviceA, deviceB)) {
            expect(flat(merged).get('R').name).toBe('Later');
            expect(kidIds(merged, 'C')).toEqual([tabId]);
        }
    });

    test('both devices adding different children keeps both, the newer side first', () => {
        const base = [tab('x'), tab('y')];
        const older = layout([
            tab('R', { stamp: T0 + 100, children: [...base, tab('fromOlder', { stamp: T0 + 100 })] }),
        ]);
        const newer = layout([
            tab('R', { stamp: T0 + 200, children: [tab('fromNewer', { stamp: T0 + 200 }), ...base] }),
        ]);
        for (const merged of both(older, newer)) {
            expect(kidIds(merged, 'R')).toEqual(['fromNewer', 'x', 'y', 'fromOlder']);
        }
    });

    test('two children with the same name are two tabs', () => {
        const one = layout([
            tab('R', { stamp: T0 + 100, children: [tab('k1', { name: 'Ores', items: ['/items/a'] })] }),
        ]);
        const two = layout([
            tab('R', { stamp: T0 + 200, children: [tab('k2', { name: 'Ores', items: ['/items/b'] })] }),
        ]);
        for (const merged of both(one, two)) {
            expect(kidIds(merged, 'R')).toEqual(['k2', 'k1']);
            expect(flat(merged).get('k1').items).toEqual(['/items/a']);
            expect(flat(merged).get('k2').items).toEqual(['/items/b']);
        }
    });

    test('a rename of a nested tab on the older side outlives a sibling edit on the newer side', () => {
        const older = layout([
            tab('R', { stamp: T0 + 200, children: [tab('a', { stamp: T0 + 200, name: 'Renamed' }), tab('b')] }),
        ]);
        const newer = layout([
            tab('R', { stamp: T0 + 300, children: [tab('a'), tab('b', { stamp: T0 + 300, name: 'Bee' })] }),
        ]);
        for (const merged of both(older, newer)) {
            const all = flat(merged);
            expect(all.get('a').name).toBe('Renamed');
            expect(all.get('b').name).toBe('Bee');
            expect(kidIds(merged, 'R')).toEqual(['a', 'b']);
        }
    });

    test('the fold is stable: folding it again with either side changes nothing', () => {
        const older = layout([tab('R', { stamp: T0 + 100, children: [tab('x'), tab('o', { stamp: T0 + 100 })] })]);
        const newer = layout([tab('R', { stamp: T0 + 200, children: [tab('n', { stamp: T0 + 200 }), tab('x')] })]);
        const sameAs = mergeForKey('settings', KEY).sameAs;
        for (const merged of both(older, newer)) {
            for (const side of [older, newer]) {
                expect(sameAs(merged, merge(merged, side))).toBe(true);
                expect(sameAs(merged, merge(side, merged))).toBe(true);
            }
        }
    });
});

describe('a nested tab deleted on one device', () => {
    const base = () =>
        layout([
            tab('R', {
                children: [tab('keep'), tab('gone', { items: ['/items/g'], children: [tab('gone-kid')] })],
            }),
        ]);

    test('stays deleted against a copy that never touched it', () => {
        vi.setSystemTime(T0 + 200);
        const deleted = removeTab(base(), 'gone');
        for (const merged of both(deleted, base())) {
            expect(kidIds(merged, 'R')).toEqual(['keep']);
            expect(flat(merged).has('gone-kid')).toBe(false);
        }
    });

    test('stays deleted against a copy whose root was edited later for another reason', () => {
        vi.setSystemTime(T0 + 200);
        const deleted = removeTab(base(), 'gone');
        vi.setSystemTime(T0 + 300);
        const renamed = renameTab(base(), 'keep', 'Kept');
        for (const merged of both(deleted, renamed)) {
            expect(kidIds(merged, 'R')).toEqual(['keep']);
            expect(flat(merged).get('keep').name).toBe('Kept');
        }
    });

    test('comes back whole, items and children, when the other device edited it after the deletion', () => {
        vi.setSystemTime(T0 + 200);
        const deleted = removeTab(base(), 'gone');
        vi.setSystemTime(T0 + 300);
        const edited = renameTab(base(), 'gone', 'Still here');
        // The deleting device then edits the root again, so its copy of R is the newer one
        vi.setSystemTime(T0 + 400);
        const deletedLater = renameTab(deleted, 'R', 'Root');
        for (const merged of both(deletedLater, edited)) {
            const all = flat(merged);
            expect(all.get('R').name).toBe('Root');
            expect(all.get('gone').name).toBe('Still here');
            expect(all.get('gone').items).toEqual(['/items/g']);
            expect(kidIds(merged, 'gone')).toEqual(['gone-kid']);
        }
    });

    test('stays deleted when the other device edited it before the deletion', () => {
        vi.setSystemTime(T0 + 200);
        const edited = renameTab(base(), 'gone', 'Edited first');
        vi.setSystemTime(T0 + 300);
        const deleted = removeTab(edited, 'gone');
        for (const merged of both(deleted, edited)) expect(kidIds(merged, 'R')).toEqual(['keep']);
    });
});

describe('a record from an older version', () => {
    test('unstamped nested tabs on both sides are unioned, none dropped', () => {
        const legacy = layout([
            tab('R', { stamp: null, children: [tab('a', { stamp: null }), tab('old', { stamp: null })] }),
        ]);
        const other = layout([
            tab('R', { stamp: null, children: [tab('a', { stamp: null }), tab('peer', { stamp: null })] }),
        ]);
        for (const merged of both(legacy, other)) {
            expect([...kidIds(merged, 'R')].sort()).toEqual(['a', 'old', 'peer']);
        }
    });

    test('a stamped copy with a new child keeps the unstamped copy own child too', () => {
        const legacy = layout([
            tab('R', {
                stamp: null,
                children: [tab('legacy-kid', { stamp: null, items: ['/items/l', LINEBREAK_HRID] })],
            }),
        ]);
        const stamped = layout([tab('R', { stamp: T0 + 100, children: [tab('new-kid', { stamp: T0 + 100 })] })], {
            removed: { unrelated: T0 + 50 },
        });
        for (const merged of both(legacy, stamped)) {
            expect(kidIds(merged, 'R')).toEqual(['new-kid', 'legacy-kid']);
            expect(flat(merged).get('legacy-kid').items).toEqual(['/items/l', LINEBREAK_HRID]);
        }
    });
});

describe("a parent tab's own fields against a later child edit on the other device", () => {
    // Worst failure: an edit lost. A parent's rename or child order must survive a later edit of one of its
    // children on the other device, and the child edit must survive too
    const base = () =>
        layout([tab('R', { name: 'Root', children: [tab('a', { items: ['/items/a'] }), tab('b'), tab('c')] })]);

    test('a rename outlives a later item added to a child, and the item stays', () => {
        vi.setSystemTime(T0 + 200);
        const renamed = renameTab(base(), 'R', 'Renamed');
        vi.setSystemTime(T0 + 300);
        const childEdited = addItem(base(), 'a', '/items/new');
        for (const merged of both(renamed, childEdited)) {
            const all = flat(merged);
            expect(all.get('R').name).toBe('Renamed');
            expect(all.get('a').items).toEqual(['/items/a', '/items/new']);
        }
    });

    test('a rename and a color outlive a later child rename and a later child added, all kept', () => {
        vi.setSystemTime(T0 + 200);
        const own = setTabColor(renameTab(base(), 'R', 'Renamed'), 'R', '#ff0000');
        vi.setSystemTime(T0 + 300);
        const kid = renameTab(base(), 'b', 'Bee');
        vi.setSystemTime(T0 + 400);
        const { config: kids, tabId } = addTab(kid, 'R', 'Fresh');
        for (const merged of both(own, kids)) {
            const all = flat(merged);
            expect(all.get('R').name).toBe('Renamed');
            expect(all.get('R').color).toBe('#ff0000');
            expect(all.get('b').name).toBe('Bee');
            expect(kidIds(merged, 'R')).toEqual(['a', 'b', 'c', tabId]);
        }
    });

    test('a reorder of the children outlives a later child edit on the other device', () => {
        vi.setSystemTime(T0 + 200);
        const reordered = moveTab(base(), 'c', 0);
        vi.setSystemTime(T0 + 300);
        const childEdited = renameTab(base(), 'a', 'Ay');
        for (const merged of both(reordered, childEdited)) {
            expect(kidIds(merged, 'R')).toEqual(['c', 'a', 'b']);
            expect(flat(merged).get('a').name).toBe('Ay');
        }
    });

    test('a later rename still beats an earlier one', () => {
        vi.setSystemTime(T0 + 200);
        const first = renameTab(base(), 'R', 'First');
        vi.setSystemTime(T0 + 300);
        const second = addItem(renameTab(base(), 'R', 'Second'), 'a', '/items/z');
        for (const merged of both(first, second)) expect(flat(merged).get('R').name).toBe('Second');
    });

    test('the fold is stable, and a child edit made on top of it keeps the rename', () => {
        vi.setSystemTime(T0 + 200);
        const renamed = renameTab(base(), 'R', 'Renamed');
        vi.setSystemTime(T0 + 300);
        const childEdited = addItem(base(), 'b', '/items/b');
        const sameAs = mergeForKey('settings', KEY).sameAs;
        for (const merged of both(renamed, childEdited)) {
            for (const side of [renamed, childEdited]) {
                expect(sameAs(merged, merge(merged, side))).toBe(true);
                expect(sameAs(merged, merge(side, merged))).toBe(true);
            }
            vi.setSystemTime(T0 + 500);
            const later = addItem(merged, 'c', '/items/c');
            expect(flat(merge(later, renamed)).get('R').name).toBe('Renamed');
            expect(flat(merge(renamed, later)).get('R').name).toBe('Renamed');
        }
    });

    test('a rename made by an older build, which does not move the own stamp, is not lost', () => {
        vi.setSystemTime(T0 + 100);
        const synced = renameTab(base(), 'R', 'Ours');
        // An older build renames R later: it moves `updatedAt` and carries the own-stamp fields it does not know
        const oldBuild = structuredClone(synced);
        oldBuild.tabs[0].name = 'Old build';
        oldBuild.tabs[0].updatedAt = T0 + 300;
        vi.setSystemTime(T0 + 200);
        const childEdited = addItem(synced, 'a', '/items/new');
        for (const merged of both(oldBuild, childEdited)) {
            expect(flat(merged).get('R').name).toBe('Old build');
            expect(flat(merged).get('a').items).toContain('/items/new');
        }
    });

    test('records without the own stamp merge as before: the newer copy wins the name', () => {
        const older = layout([tab('R', { stamp: T0 + 200, name: 'Renamed', children: [tab('a')] })]);
        const newer = layout([tab('R', { stamp: T0 + 300, children: [tab('a', { stamp: T0 + 300, name: 'Ay' })] })]);
        for (const merged of both(older, newer)) {
            expect(flat(merged).get('R').name).toBe('R');
            expect(flat(merged).get('R')).not.toHaveProperty('ownUpdatedAt');
        }
    });
});

describe('the save-time fold', () => {
    test('a nested tab a pull brought in is kept when the panel saves a later edit of its root', async () => {
        write(layout([tab('R', { children: [tab('a')] })]));
        const held = await loadConfig('char1');
        adoptConfigBaseline('char1', held);
        // The pull lands: another device added `pulled` inside R at +100
        write(layout([tab('R', { stamp: T0 + 100, children: [tab('a'), tab('pulled', { stamp: T0 + 100 })] })]));
        vi.setSystemTime(T0 + 200);
        await saveConfig('char1', renameTab(held, 'R', 'Mine'));
        await flushConfigWrites();
        expect(flat(stored()).get('R').name).toBe('Mine');
        expect(kidIds(stored(), 'R')).toEqual(['a', 'pulled']);
    });

    test('a nested tab deleted in the panel stays deleted though the pull still carries it', async () => {
        write(layout([tab('R', { children: [tab('a'), tab('d', { stamp: null })] })]));
        const held = await loadConfig('char1');
        adoptConfigBaseline('char1', held);
        write(
            layout([
                tab('R', {
                    stamp: T0 + 100,
                    children: [tab('a'), tab('d', { stamp: null }), tab('p', { stamp: T0 + 100 })],
                }),
            ])
        );
        vi.setSystemTime(T0 + 200);
        await saveConfig('char1', removeTab(held, 'd'));
        await flushConfigWrites();
        expect(kidIds(stored(), 'R')).toEqual(['a', 'p']);
    });
});

describe('a tab bound to a loadout by id', () => {
    const bound = (stamp, ids, items) => ({
        ...tab('R', { stamp, items }),
        loadoutBindings: { Main: items },
        ...(ids ? { loadoutBindingIds: ids } : {}),
    });

    test('keeps its id through a merge with a copy that has none, either way round', () => {
        const withId = layout([bound(T0 + 200, { Main: '12' }, ['/items/a'])]);
        const without = layout([bound(T0 + 100, null, ['/items/a'])]);
        for (const merged of both(withId, without)) {
            expect(flat(merged).get('R').loadoutBindingIds).toEqual({ Main: '12' });
            expect(flat(merged).get('R').loadoutBindings).toEqual({ Main: ['/items/a'] });
        }
    });

    test('a newer copy without the id (an older build edited it) leaves the binding itself whole', () => {
        const withId = layout([bound(T0 + 100, { Main: '12' }, ['/items/a'])]);
        const without = layout([bound(T0 + 200, null, ['/items/a', '/items/b'])]);
        for (const merged of both(withId, without)) {
            expect(flat(merged).get('R').loadoutBindings.Main).toEqual(['/items/a', '/items/b']);
        }
    });
});
