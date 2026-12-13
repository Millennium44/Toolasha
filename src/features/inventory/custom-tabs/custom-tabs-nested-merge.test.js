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
