/**
 * @vitest-environment happy-dom
 *
 * The custom tabs another script on the page may read and edit, through the published export and the real panel
 * started by the real feature entry: what each operation changes in the panel and in storage, what is refused, and
 * that an undo, a sync pull, an open editor and a loadout binding are all respected.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const ME = '32030';
const CHEESE = '/items/cheese';
const PLUM = '/items/plum';
const BOOK = '/items/book';
const SWORD = '/items/sword';
const LB = '__linebreak__';

const held = vi.hoisted(() => ({ on: false, queue: [] }));

const storageMock = vi.hoisted(() => {
    const kept = new Map();
    const mock = {
        kept,
        down: false,
        reset() {
            kept.clear();
            mock.down = false;
            mock.gate = null;
        },
        get: async (key, _store, fallback = null) => kept.get(key) ?? fallback,
        gate: null,
        tryGet: async (key) => {
            if (mock.gate) await mock.gate;
            if (mock.down) return null;
            return kept.has(key)
                ? { found: true, value: structuredClone(kept.get(key)) }
                : { found: false, value: null };
        },
        set: vi.fn(async (key, value, _store, _immediate, options = {}) => {
            const land = () => {
                const stored = kept.has(key) ? structuredClone(kept.get(key)) : undefined;
                kept.set(key, structuredClone(options?.fold ? options.fold(stored, value) : value));
                return true;
            };
            if (held.on) return new Promise((resolve) => held.queue.push(() => resolve(land())));
            return land();
        }),
        delete: async () => true,
        getAllKeys: async () => [...kept.keys()],
    };
    return mock;
});

const game = vi.hoisted(() => ({ characterId: '32030', switching: false, settings: {}, inventory: [] }));
const loadouts = vi.hoisted(() => ({
    snapshots: {},
    onUpdate: () => {},
    offUpdate: () => {},
    updateEnhancementLevel: () => {},
}));

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        get characterItems() {
            return game.inventory;
        },
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => null,
        getCurrentCharacterGameMode: () => 'standard',
        getIsCharacterSwitching: () => game.switching,
        getInitClientData: () => ({}),
        getInventory: () => game.inventory,
        getItemDetails: (hrid) => (/^\/items\/(cheese|plum|book|sword|talisman_belt)$/.test(hrid) ? {} : null),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (id) => game.settings[id] ?? false,
        getSettingValue: (_id, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: { onModeChange: () => () => {} } }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { currentInventoryElem: null, onRepriced: () => () => {}, renderAllBadges: vi.fn(async () => {}) },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: loadouts }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    transmuteQueueWalk: () => null,
}));
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async (id) => id,
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: api } = await import('./custom-tabs-page-api.js');
const { default: feature, customTabsPanel } = await import('./custom-tabs-feature.js');
const { flushConfigWrites, _resetConfigRecords, removeItem } = await import('./custom-tabs-data.js');
const { announceSyncPullApplied } = await import('../../../utils/sync-merge-registry.js');

const KEY = `${ME}_inventoryTabs_config`;
const ELSEWHERE = 'the saved tabs were changed elsewhere; reload the page';
const tab = (id, more = {}) => ({
    id,
    name: id,
    color: null,
    open: true,
    items: [],
    children: [],
    updatedAt: 1000,
    ...more,
});

/** Nested tabs, one item in two tabs, one item at two levels, line breaks, a bound loadout */
function layout() {
    return {
        version: 1,
        selectedTabId: null,
        tabs: [
            tab('food', {
                items: [CHEESE, LB, PLUM],
                children: [tab('sweet', { items: [PLUM, `${SWORD}+5`] })],
            }),
            tab('gear', { items: [SWORD, `${BOOK}`], loadoutBindings: { Boss: [`${BOOK}`] } }),
            tab('empty', { color: '#112233' }),
        ],
    };
}

const inv = (itemHrid, enhancementLevel = 0, count = 1) => ({
    itemHrid,
    enhancementLevel,
    count,
    itemLocationHrid: '/item_locations/inventory',
});

const stored = () => storageMock.kept.get(KEY);
const flush = async () => {
    held.on = false;
    held.queue.splice(0).forEach((land) => land());
    await flushConfigWrites();
};

async function start(config = layout()) {
    if (config) storageMock.kept.set(KEY, structuredClone(config));
    await feature.initialize();
}

const read = () => api.read(ME);
const apply = (operations, fingerprint = read().fingerprint) => api.apply(ME, fingerprint, operations);
/** Another browser tab of this character writes the record */
const elsewhere = (change) => {
    const copy = structuredClone(stored());
    change(copy);
    storageMock.kept.set(KEY, copy);
};
const byId = (answer, id) => {
    const walk = (tabs) => tabs.flatMap((t) => [t, ...walk(t.children)]);
    return walk(answer.tabs).find((t) => t.id === id);
};

beforeEach(() => {
    storageMock.reset();
    held.on = false;
    held.queue.length = 0;
    _resetConfigRecords();
    game.characterId = ME;
    game.switching = false;
    game.settings = { inventoryTabs: true, inventoryTabs_topTabPriority: true };
    game.inventory = [inv(CHEESE, 0, 40), inv(PLUM), inv(SWORD), inv(SWORD, 5), inv(SWORD, 7), inv(BOOK, 2)];
    loadouts.snapshots = {};
});

afterEach(async () => {
    await flush();
    feature.disable();
    document.body.innerHTML = '';
});

describe('read', () => {
    test('answers the layout, the unassigned items and the duplicates, as a copy', async () => {
        await start();
        const answer = read();

        expect(answer).toMatchObject({ ok: true, ready: true, characterId: ME, topTabPriority: true });
        expect(byId(answer, 'food').entries).toEqual([
            { itemHrid: CHEESE, level: 0 },
            { lineBreak: true },
            { itemHrid: PLUM, level: 0 },
        ]);
        expect(byId(answer, 'sweet').entries[1]).toEqual({ itemHrid: SWORD, level: 5 });
        expect(byId(answer, 'gear').entries[1]).toEqual({ itemHrid: BOOK, level: 0, loadouts: ['Boss'] });
        expect(byId(answer, 'gear').bindings).toEqual([{ loadout: 'Boss', items: [{ itemHrid: BOOK, level: 0 }] }]);
        // The +7 sword is claimed by the level-less entry, the +5 by the tab that names it
        expect(answer.unassigned).toEqual([]);
        expect(answer.duplicates).toEqual([
            { itemHrid: PLUM, level: 0, tabIds: ['food', 'sweet'], shownIn: 'food' },
            { itemHrid: SWORD, level: 5, tabIds: ['sweet', 'gear'], shownIn: 'sweet' },
        ]);

        answer.tabs[0].entries.length = 0;
        expect(byId(read(), 'food').entries).toHaveLength(3);
    });

    test('an enhanced copy no tab names is unassigned when only another level is listed', async () => {
        await start({ version: 1, tabs: [tab('a', { items: [`${SWORD}+5`] })] });
        game.inventory = [inv(SWORD), inv(SWORD, 5), inv(SWORD, 7, 3), inv(CHEESE, 0, 0)];

        expect(read().unassigned).toEqual([
            { itemHrid: SWORD, level: 0, count: 1 },
            { itemHrid: SWORD, level: 7, count: 3 },
        ]);
    });

    test.each([
        [true, true],
        [true, false],
        [false, true],
        [false, false],
    ])('shownIn is where the panel draws it (first tab open %s, topmost setting %s)', async (open, priority) => {
        game.settings.inventoryTabs_topTabPriority = priority;
        await start({
            version: 1,
            tabs: [
                tab('a', { open, items: [CHEESE], children: [tab('a1', { items: [PLUM] })] }),
                tab('b', { items: [PLUM, CHEESE] }),
            ],
        });
        const ui = customTabsPanel();
        const tiles = new Map();
        const tileMap = new Map();
        for (const hrid of [CHEESE, PLUM]) {
            tiles.set(hrid, document.createElement('div'));
            tileMap.set(hrid, [tiles.get(hrid)]);
        }
        ui._assignedHrids = new Set([CHEESE, PLUM]);
        ui._allClaimedHrids = new Set();
        ui._setupTileDrag = () => {};
        ui._injectAccordionHeaders(document.createElement('div'), ui._config.tabs, 0, tileMap, 0);

        for (const { itemHrid, shownIn } of read().duplicates) {
            const drawn = tiles.get(itemHrid).dataset.toolashaTabId;
            // Claimed by a collapsed tab, or under one: nothing is drawn there
            if (drawn) expect(shownIn).toBe(drawn);
            else expect(['a', 'a1']).toContain(shownIn);
        }
    });

    test('a renamed belt held under its old name counts as held', async () => {
        await start({ version: 1, tabs: [tab('a', { items: ['/items/small_talisman_belt'] })] });
        game.inventory = [inv('/items/talisman_belt')];
        expect(read().unassigned).toEqual([]);
    });

    test('a belt held under its old name can be moved, removed and put back', async () => {
        await start({ version: 1, tabs: [tab('a', { items: ['/items/small_talisman_belt'] }), tab('b')] });
        const answer = await apply([{ op: 'removeItem', tabId: 'a', itemHrid: '/items/talisman_belt' }]);
        expect(answer.ok).toBe(true);
        await flush();
        expect((await api.apply(ME, answer.undo.fingerprint, answer.undo.operations)).ok).toBe(true);
        expect(byId(read(), 'a').entries).toEqual([{ itemHrid: '/items/small_talisman_belt', level: 0 }]);
    });

    test('no tabs is ready and empty', async () => {
        await start(null);
        expect(read()).toMatchObject({ ready: true, tabs: [], duplicates: [] });
        expect(read().unassigned).toHaveLength(6);
    });

    test('feature off, unread store, another character and a switch are not ready', async () => {
        expect(read()).toEqual({ ok: false, ready: false, why: 'not loaded' });
        storageMock.down = true;
        await start();
        expect(read()).toEqual({ ok: false, ready: false, why: 'the saved tabs could not be read' });
        expect(await api.apply(ME, 'x', [{ op: 'addTab', name: 'n' }])).toMatchObject({ ok: false, ready: false });
        storageMock.down = false;

        feature.disable();
        _resetConfigRecords();
        await start();
        expect(read().ready).toBe(true);
        expect(api.read('999')).toMatchObject({ ready: false, why: 'not loaded' });
        game.switching = true;
        expect(read()).toMatchObject({ ready: false });
        game.switching = false;
        game.settings.inventoryTabs = false;
        expect(read()).toMatchObject({ ready: false, why: 'the custom inventory tabs are off' });
    });

    test('an edit planned before a character switch is refused after it', async () => {
        await start();
        const { fingerprint } = read();
        game.characterId = '999';
        await Promise.resolve();

        expect(await api.apply(ME, fingerprint, [{ op: 'renameTab', tabId: 'food', name: 'x' }])).toMatchObject({
            ok: false,
        });
        expect(await api.apply('999', fingerprint, [{ op: 'renameTab', tabId: 'food', name: 'x' }])).toMatchObject({
            ok: false,
            why: 'not loaded',
        });
        expect(customTabsPanel()._config.tabs[0].name).toBe('food');
    });
});

describe('apply', () => {
    test('a batch changes the panel, redraws once, saves once, and names new tabs by ref', async () => {
        await start();
        const ui = customTabsPanel();
        ui._isActive = true;
        const draw = vi.spyOn(ui, '_applyLayout').mockResolvedValue();
        storageMock.set.mockClear();

        const answer = await apply([
            {
                op: 'addTab',
                ref: 'new',
                name: ' Fruit ',
                parentId: 'food',
                color: '#aabbcc',
                items: [{ itemHrid: BOOK, level: 2 }],
            },
            { op: 'moveItem', fromTabId: 'food', toTabId: 'new', itemHrid: PLUM },
            { op: 'renameTab', tabId: 'gear', name: 'Arms' },
            { op: 'setColor', tabId: 'gear', color: '#000000' },
            { op: 'moveTab', tabId: 'empty', index: 0 },
            { op: 'addItem', tabId: 'food', itemHrid: SWORD, level: 7, index: 1 },
            { op: 'removeItem', tabId: 'sweet', itemHrid: SWORD, level: 5 },
            { op: 'moveItem', fromTabId: 'food', toTabId: 'food', itemHrid: CHEESE, index: 2 },
        ]);

        expect(answer.ok).toBe(true);
        expect(draw).toHaveBeenCalledTimes(1);
        await flush();
        expect(storageMock.set).toHaveBeenCalledTimes(1);
        const now = read();
        expect(now.fingerprint).toBe(answer.fingerprint);
        expect(now.tabs.map((t) => t.id)).toEqual(['empty', 'food', 'gear']);
        expect(byId(now, answer.refs.new)).toMatchObject({ name: 'Fruit', color: '#aabbcc' });
        expect(byId(now, answer.refs.new).entries).toEqual([
            { itemHrid: BOOK, level: 2 },
            { itemHrid: PLUM, level: 0 },
        ]);
        expect(byId(now, 'food').entries).toEqual([
            { itemHrid: SWORD, level: 7 },
            { lineBreak: true },
            { itemHrid: CHEESE, level: 0 },
        ]);
        expect(stored().tabs.map((t) => t.id)).toEqual(['empty', 'food', 'gear']);
        expect(stored().tabs[1].items).toEqual([`${SWORD}+7`, LB, CHEESE]);
    });

    test('undo puts the arrangement back, and a removed empty tab returns under a new id', async () => {
        await start();
        const before = read();
        const answer = await apply([
            { op: 'moveItem', fromTabId: 'food', toTabId: 'empty', itemHrid: PLUM },
            { op: 'removeItem', tabId: 'food', itemHrid: CHEESE },
            { op: 'renameTab', tabId: 'food', name: 'Larder' },
            { op: 'moveTab', tabId: 'gear', index: 0 },
            { op: 'addTab', name: 'Temp', index: 1, items: [{ itemHrid: PLUM }, { itemHrid: CHEESE }] },
        ]);
        await flush();
        const undone = await api.apply(ME, answer.undo.fingerprint, answer.undo.operations);
        expect(undone.ok).toBe(true);
        expect(read().fingerprint).toBe(before.fingerprint);

        const removed = await apply([{ op: 'removeTab', tabId: 'empty' }]);
        await flush();
        const back = await api.apply(ME, removed.undo.fingerprint, removed.undo.operations);
        await flush();
        expect(back.refs.empty).not.toBe('empty');
        expect(read().tabs[2]).toMatchObject({ id: back.refs.empty, name: 'empty', color: '#112233' });
        expect(stored().tabs.map((t) => t.id)).toEqual(['food', 'gear', back.refs.empty]);
    });

    test('a removed parent and child come back nested', async () => {
        await start({ version: 1, tabs: [tab('p', { children: [tab('c')] })] });
        const answer = await apply([
            { op: 'removeTab', tabId: 'c' },
            { op: 'removeTab', tabId: 'p' },
        ]);
        await flush();
        const back = await api.apply(ME, answer.undo.fingerprint, answer.undo.operations);
        expect(back.ok).toBe(true);
        expect(read().tabs[0].children.map((t) => t.name)).toEqual(['c']);
    });

    test('an undo is refused once the player has edited, and survives a collapse', async () => {
        await start();
        const answer = await apply([{ op: 'renameTab', tabId: 'food', name: 'Larder' }]);
        const ui = customTabsPanel();
        ui._onToggleTabOpen('food', false);
        await flush();
        expect(read().fingerprint).not.toBe(answer.fingerprint);
        // A plan made from a read is refused by the collapse; the undo is not
        expect(await apply([], answer.fingerprint)).toMatchObject({ ok: false, why: 'the layout has changed' });
        expect((await apply([], answer.undo.fingerprint)).ok).toBe(true);
        ui._onDeleteTab('empty');
        expect(await api.apply(ME, answer.undo.fingerprint, answer.undo.operations)).toMatchObject({
            ok: false,
            why: 'the layout has changed',
        });
    });

    test('one bad operation changes nothing, and each bad one is named', async () => {
        await start();
        storageMock.set.mockClear();
        const before = read();

        const answer = await apply([
            { op: 'renameTab', tabId: 'food', name: 'Larder' },
            { op: 'renameTab', tabId: 'nope', name: 'x' },
            { op: 'addItem', tabId: 'food', itemHrid: '/items/nothing' },
            { op: 'addItem', tabId: 'food', itemHrid: CHEESE },
            { op: 'removeItem', tabId: 'food', itemHrid: BOOK },
            { op: 'removeTab', tabId: 'food' },
            { op: 'removeTab', tabId: 'gear' },
            { op: 'moveTab', tabId: 'sweet', index: 0, parentId: 'gear' },
            { op: 'setColor', tabId: 'food', color: 'red' },
            { op: 'clearAll' },
            { op: 'addTab', name: '  ' },
            { op: 'addTab', name: 'x', parentId: 'nope' },
            { op: 'addTab', name: 'x', ref: 'gear' },
            { op: 'moveItem', fromTabId: 'food', toTabId: 'sweet', itemHrid: PLUM },
        ]);

        expect(answer).toMatchObject({ ok: false, why: 'refused' });
        expect(answer.problems.map((p) => [p.index, p.why])).toEqual([
            [1, 'unknown tab'],
            [2, 'no such item'],
            [3, 'already in that tab'],
            [4, 'not in that tab'],
            [5, 'the tab is not empty'],
            [6, 'the tab is not empty'],
            [7, 'a tab cannot be moved to another parent'],
            [8, 'no such color'],
            [9, 'unknown operation'],
            [10, 'no such name'],
            [11, 'unknown tab'],
            [12, 'that ref is taken'],
            [13, 'already in that tab'],
        ]);
        expect(read()).toEqual(before);
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('nothing to do saves nothing', async () => {
        await start();
        storageMock.set.mockClear();
        const answer = await apply([{ op: 'renameTab', tabId: 'food', name: 'food' }]);
        expect(answer).toMatchObject({ ok: true, undo: { operations: [] } });
        expect((await apply([])).ok).toBe(true);
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('too many edits at once are refused', async () => {
        await start();
        const many = Array.from({ length: 201 }, () => ({ op: 'renameTab', tabId: 'food', name: 'x' }));
        expect(await apply(many)).toMatchObject({ ok: false, why: 'too many operations at once' });
    });

    test('an open editor refuses, a closed one does not', async () => {
        await start();
        const ui = customTabsPanel();
        ui._openEditor('food');
        const input = document.querySelector('.toolasha-ct-editor-name');
        input.value = 'half typ';
        const op = [{ op: 'renameTab', tabId: 'food', name: 'x' }];

        expect(await apply(op)).toMatchObject({ ok: false, why: 'a tab editor is open' });
        expect(input.value).toBe('half typ');
        document.querySelector('.toolasha-ct-close-btn').click();
        expect((await apply(op)).ok).toBe(true);
    });

    test('a drag under way refuses', async () => {
        await start();
        customTabsPanel()._dragInProgress = true;
        expect(await apply([])).toMatchObject({ ok: false, why: 'the player is dragging' });
    });
});

describe('the rest', () => {
    test('a first tab is added to a layout with none', async () => {
        await start(null);
        const answer = await apply([{ op: 'addTab', ref: 'a', name: 'First', items: [{ itemHrid: CHEESE }] }]);
        expect(answer.ok).toBe(true);
        await flush();
        expect(stored().tabs.map((t) => [t.id, t.items])).toEqual([[answer.refs.a, [CHEESE]]]);
    });

    test('an empty string is no color, and a color must be a string', async () => {
        await start({ version: 1, tabs: [tab('a', { color: '' })] });
        expect((await apply([{ op: 'setColor', tabId: 'a', color: ['#aabbcc'] }])).problems[0].why).toBe(
            'no such color'
        );
        expect((await apply([{ op: 'setColor', tabId: 'a', color: '#aabbcc' }])).ok).toBe(true);
    });

    test('a call that would push an older removal out of memory is refused', async () => {
        const now = Date.now();
        const bucket = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`/items/gone_${i}`, now - 1000]));
        await start({ ...layout(), removedItems: { food: bucket } });
        expect(read().removalRoom).toBe(1);
        const two = [
            { op: 'removeItem', tabId: 'food', itemHrid: CHEESE },
            { op: 'removeItem', tabId: 'food', itemHrid: PLUM },
        ];
        expect(await apply(two)).toMatchObject({ ok: false, why: 'too many recent removals', removalRoom: 1 });
        const one = await apply(two.slice(0, 1));
        expect(one.ok).toBe(true);
        // At the limit a move can still be taken back, but an add that could not be undone is refused
        await flush();
        expect((await api.apply(ME, one.undo.fingerprint, one.undo.operations)).ok).toBe(true);
        expect(
            await apply([
                { op: 'addItem', tabId: 'empty', itemHrid: CHEESE },
                { op: 'addItem', tabId: 'empty', itemHrid: PLUM },
            ])
        ).toMatchObject({ ok: false, why: 'too many recent removals' });
    });
});

describe('loadout bindings', () => {
    test('a bound item cannot be taken out, moved or added back in its tab, at any level', async () => {
        await start();
        const answer = await apply([
            { op: 'removeItem', tabId: 'gear', itemHrid: BOOK },
            { op: 'moveItem', fromTabId: 'gear', toTabId: 'empty', itemHrid: BOOK },
            { op: 'addItem', tabId: 'gear', itemHrid: BOOK, level: 2 },
        ]);
        expect(answer.problems.map((p) => p.why)).toEqual(Array(3).fill('bound to loadout Boss in "gear"'));
        expect(
            (await apply([{ op: 'moveItem', fromTabId: 'gear', toTabId: 'gear', itemHrid: BOOK, index: 0 }])).ok
        ).toBe(true);
        // The same item in a tab without the binding is free
        expect((await apply([{ op: 'addItem', tabId: 'empty', itemHrid: BOOK }])).ok).toBe(true);
    });

    test('what the refusal is for: a level change no longer follows a copy taken out by hand', async () => {
        await start();
        const ui = customTabsPanel();
        ui._config = removeItem(ui._config, 'gear', BOOK);
        loadouts.snapshots = { s1: { name: 'Boss', equipment: [{ itemHrid: BOOK, enhancementLevel: 2 }] } };
        ui._onLoadoutSnapshotUpdate();
        expect(byId(read(), 'gear').entries.map((e) => e.itemHrid)).toEqual([SWORD]);
        expect(byId(read(), 'gear').bindings[0].items).toEqual([{ itemHrid: BOOK, level: 2 }]);
    });

    test('nor does a better copy bring it back', async () => {
        await start({
            version: 1,
            tabs: [tab('gear', { items: [SWORD], loadoutBindings: { Boss: [`${SWORD}+5`] } })],
        });
        const ui = customTabsPanel();
        ui._config = removeItem(ui._config, 'gear', SWORD);
        loadouts.snapshots = { s1: { name: 'Boss', equipment: [{ itemHrid: SWORD, enhancementLevel: 5 }] } };
        ui._checkBindingEnhancements({ endCharacterItems: [inv(SWORD, 7)] });
        expect(byId(read(), 'gear').entries).toEqual([]);
        expect(byId(read(), 'gear').bindings[0].items).toEqual([{ itemHrid: SWORD, level: 7 }]);
    });
});

describe('sync', () => {
    /** Another device's copy: one tab more */
    const pulled = () => ({ ...layout(), tabs: [...layout().tabs, tab('theirs', { updatedAt: Date.now() })] });

    test('a pull taken in between read and edit refuses the edit', async () => {
        await start();
        const { fingerprint } = read();
        storageMock.kept.set(KEY, pulled());
        announceSyncPullApplied({ settings: [KEY] });
        expect(await apply([], fingerprint)).toMatchObject({ ok: false, why: 'a sync is being taken in' });
        await vi.waitFor(() => expect(read().tabs).toHaveLength(4));
        expect(await apply([], fingerprint)).toMatchObject({ ok: false, why: 'the layout has changed' });
    });

    /** A pull folds the other device's copy, made before the edit, into what is stored */
    const pullStale = async (copy) => {
        const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');
        const merge = mergeForKey('settings', KEY);
        storageMock.kept.set(KEY, merge.merge(stored(), structuredClone(copy)));
        announceSyncPullApplied({ settings: [KEY] });
        await vi.waitFor(async () => expect((await apply([])).ok).toBe(true));
    };
    const ids = () => read().tabs.map((t) => t.id);

    test('switching a tab to the alchemy sort changes what a read is marked with', async () => {
        const saved = layout();
        const off = await start(structuredClone(saved)).then(() => read().fingerprint);
        saved.tabs[0].alchemySort = true;
        await start(saved);
        expect(read().fingerprint).not.toBe(off);
    });

    test('a removed tab comes back with its header buttons', async () => {
        const saved = layout();
        const empty = saved.tabs.find((t) => t.id === 'empty');
        Object.assign(empty, { transmuteButton: true, alchemySort: true, sellButton: true, openLootButton: true });
        await start(saved);
        expect(read().tabs.find((t) => t.id === 'empty')).toMatchObject({
            transmuteButton: true,
            alchemySort: true,
            sellButton: true,
            openLootButton: true,
        });

        const removed = await apply([{ op: 'removeTab', tabId: 'empty' }]);
        await flush();
        const back = await api.apply(ME, read().fingerprint, removed.undo.operations);
        await flush();
        expect(stored().tabs.find((t) => t.id === back.refs.empty)).toMatchObject({
            transmuteButton: true,
            alchemySort: true,
            sellButton: true,
            openLootButton: true,
        });
    });

    test('a removed tab stays gone, and after an undo only the new one is there', async () => {
        await start();
        const old = structuredClone(stored());
        const removed = await apply([{ op: 'removeTab', tabId: 'empty' }]);
        await flush();
        await pullStale(old);
        expect(ids()).toEqual(['food', 'gear']);

        const back = await api.apply(ME, read().fingerprint, removed.undo.operations);
        await flush();
        await pullStale(old);
        expect(ids()).toEqual(['food', 'gear', back.refs.empty]);
    });

    test('a pull written but not taken in yet refuses the edit and is left alone', async () => {
        await start();
        const other = pulled();
        storageMock.kept.set(KEY, structuredClone(other));
        expect(await apply([{ op: 'removeItem', tabId: 'food', itemHrid: CHEESE }])).toMatchObject({
            ok: false,
            why: ELSEWHERE,
        });
        await flush();
        expect(stored()).toEqual(other);
    });
});

describe('what another browser tab did', () => {
    test('an undo does not take a tab the player filled elsewhere', async () => {
        await start();
        const added = await apply([{ op: 'addTab', ref: 'n', name: 'New', items: [{ itemHrid: CHEESE }] }]);
        elsewhere((copy) => copy.tabs.at(-1).items.push(PLUM));
        const undo = await api.apply(ME, added.undo.fingerprint, added.undo.operations);
        await flush();
        expect(undo).toMatchObject({ ok: false, why: ELSEWHERE });
        expect(stored().tabs.at(-1).items).toEqual([CHEESE, PLUM]);
    });

    test('an undo does not revert a rename made elsewhere', async () => {
        await start();
        const answer = await apply([{ op: 'renameTab', tabId: 'food', name: 'Larder' }]);
        elsewhere((copy) => {
            copy.tabs[0].name = 'Pantry';
        });
        const undo = await api.apply(ME, answer.undo.fingerprint, answer.undo.operations);
        await flush();
        expect(undo).toMatchObject({ ok: false, why: ELSEWHERE });
        expect(stored().tabs[0].name).toBe('Pantry');
    });

    test('a stored read that fails refuses', async () => {
        await start();
        storageMock.down = true;
        expect(await apply([{ op: 'renameTab', tabId: 'food', name: 'x' }])).toMatchObject({
            ok: false,
            why: 'the saved tabs could not be read',
        });
        expect(customTabsPanel()._config.tabs[0].name).toBe('food');
    });
});

describe('what moves during the stored read', () => {
    /** Start an edit, do something while its read is out, then let the read answer */
    async function during(meanwhile) {
        await start();
        let release;
        storageMock.gate = new Promise((resolve) => (release = resolve));
        const pending = apply([{ op: 'renameTab', tabId: 'food', name: 'x' }]);
        storageMock.gate = null;
        await meanwhile(customTabsPanel());
        release();
        return pending;
    }

    test.each([
        ['a character switch', () => (game.characterId = '999'), 'not loaded'],
        ['a reload of the same character', (ui) => ui._reloadGeneration++, 'not loaded'],
        ['an editor opening', (ui) => ui._openEditor('gear'), 'a tab editor is open'],
        ['a pull being taken in', (ui) => ui._pullsPending++, 'a sync is being taken in'],
        ['a player edit', (ui) => ui._onDeleteTab('empty'), 'the layout has changed'],
    ])('%s', async (_name, meanwhile, why) => {
        expect(await during(meanwhile)).toMatchObject({ ok: false, why });
        expect(customTabsPanel()._config.tabs[0].name).toBe('food');
    });
});

describe('after the first review', () => {
    test('a failed write is reported, and the edit stays held', async () => {
        await start();
        storageMock.set.mockResolvedValueOnce(false);
        const answer = await apply([{ op: 'renameTab', tabId: 'food', name: 'x' }]);
        expect(answer).toMatchObject({ ok: true, saved: false });
        expect(byId(read(), 'food').name).toBe('x');
    });

    test('a name with quotes reaches the editor whole and adds no attribute', async () => {
        await start();
        const name = 'a" autofocus data-x="1';
        expect(await apply([{ op: 'renameTab', tabId: 'food', name }])).toMatchObject({ ok: true, saved: true });
        customTabsPanel()._openEditor('food');
        const input = document.querySelector('.toolasha-ct-editor-name');
        expect(input.value).toBe(name);
        expect(input.hasAttribute('data-x')).toBe(false);
    });

    test('undoing an add or a removal inside a closed tab leaves it closed', async () => {
        await start({ version: 1, tabs: [tab('p', { open: false }), tab('q', { open: false, children: [tab('c')] })] });
        for (const operations of [
            [
                { op: 'addTab', name: 'one', parentId: 'p' },
                { op: 'addTab', name: 'two', parentId: 'p' },
            ],
            [{ op: 'removeTab', tabId: 'c' }],
        ]) {
            const answer = await apply(operations);
            expect((await api.apply(ME, answer.undo.fingerprint, answer.undo.operations)).ok).toBe(true);
        }
        expect(read().tabs.map((t) => t.open)).toEqual([false, false]);
    });

    test('the topmost-tab setting is part of what a plan was made against', async () => {
        await start();
        const { fingerprint } = read();
        game.settings.inventoryTabs_topTabPriority = false;
        expect(await apply([], fingerprint)).toMatchObject({ ok: false, why: 'the layout has changed' });
    });

    test('a dragged element that left the page does not hold the drag open', async () => {
        await start();
        const ui = customTabsPanel();
        const tile = document.createElement('div');
        document.body.appendChild(tile);
        ui._getHridFromTile = () => CHEESE;
        ui._setupTileDrag(tile);
        const start_ = new Event('dragstart');
        start_.dataTransfer = { setData: () => {} };
        tile.dispatchEvent(start_);
        expect(await apply([])).toMatchObject({ ok: false, why: 'the player is dragging' });
        tile.remove();
        expect((await apply([])).ok).toBe(true);
    });

    test('a pull given up after a switch does not mark the new layout unread', async () => {
        await start();
        const ui = customTabsPanel();
        storageMock.down = true;
        vi.useFakeTimers();
        const taking = ui._takeInPull(ME);
        await vi.advanceTimersByTimeAsync(400);
        await vi.advanceTimersByTimeAsync(800);
        let release;
        storageMock.gate = new Promise((resolve) => (release = resolve));
        await vi.advanceTimersByTimeAsync(1200);
        // The last read is out: a reload lands before it fails
        ui._reloadGeneration++;
        release();
        storageMock.gate = null;
        await taking;
        vi.useRealTimers();
        expect(ui._configRead).toBe(true);
    });
});

describe('a save that has not landed', () => {
    const rename = (name) => [{ op: 'renameTab', tabId: 'food', name }];

    test('after a failed write the next apply, an undo too, writes it first', async () => {
        await start();
        storageMock.set.mockResolvedValueOnce(false);
        const answer = await apply(rename('x'));
        expect(answer.saved).toBe(false);
        const undo = await api.apply(ME, answer.undo.fingerprint, answer.undo.operations);
        expect(undo).toMatchObject({ ok: true, saved: true });
        expect(stored().tabs[0].name).toBe('food');
    });

    test('while it keeps failing the refusal says the edit is not saved', async () => {
        await start();
        storageMock.set.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
        await apply(rename('x'));
        expect(await apply(rename('y'))).toMatchObject({ ok: false, why: 'the last edit is not saved yet' });
        expect((await apply(rename('y'))).ok).toBe(true);
    });

    test('a hand edit still waiting out its debounce is written and then built on', async () => {
        await start();
        held.on = true;
        customTabsPanel()._onDeleteTab('empty');
        const pending = apply(rename('x'));
        await vi.waitFor(() => expect(held.queue.length).toBeGreaterThan(0));
        await flush();
        expect(await pending).toMatchObject({ ok: true, saved: true });
        expect(stored().tabs.map((t) => t.name)).toEqual(['x', 'gear']);
    });
});

describe('a parent an add opened', () => {
    const closedParent = () => ({ version: 1, tabs: [tab('p', { open: false })] });
    const add = [{ op: 'addTab', name: 'one', parentId: 'p' }];

    test.each([
        ['closed and opened it again', (ui) => [false, true].forEach((open) => ui._onToggleTabOpen('p', open))],
        ['opened all tabs', (ui) => ui._onSetAllTabsOpen(true)],
    ])('stays open on undo once the player has %s', async (_name, player) => {
        await start(closedParent());
        const answer = await apply(add);
        player(customTabsPanel());
        expect((await api.apply(ME, answer.undo.fingerprint, answer.undo.operations)).ok).toBe(true);
        expect(read().tabs[0].open).toBe(true);
    });

    test('keeps the state the player gave it when a removal inside it is undone', async () => {
        await start({ version: 1, tabs: [tab('p', { children: [tab('c')] })] });
        const answer = await apply([{ op: 'removeTab', tabId: 'c' }]);
        customTabsPanel()._onToggleTabOpen('p', false);
        expect((await api.apply(ME, answer.undo.fingerprint, answer.undo.operations)).ok).toBe(true);
        expect(read().tabs[0].open).toBe(false);
    });
});

describe('a tab that fills by mark', () => {
    test('is answered with its rule, takes no item edit and is not removed as empty', async () => {
        storageMock.kept.set(KEY, { version: 1, selectedTabId: null, tabs: [tab('r', { rule: 'craft' })] });
        await feature.initialize();
        const read = await api.read(ME);
        expect(read.tabs[0].rule).toBe('craft');
        storageMock.kept.get(KEY).tabs[0].rule = 'flips';
        expect((await api.apply(ME, read.fingerprint, [{ op: 'renameTab', tabId: 'r', name: 'x' }])).ok).toBe(false);
        storageMock.kept.get(KEY).tabs[0].rule = 'craft';
        for (const op of [
            { op: 'addItem', tabId: 'r', itemHrid: CHEESE },
            { op: 'removeTab', tabId: 'r' },
        ]) {
            const done = await api.apply(ME, read.fingerprint, [op]);
            expect(done.ok).toBe(false);
        }
        expect(storageMock.kept.get(KEY).tabs).toHaveLength(1);
    });
});
