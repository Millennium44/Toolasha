/**
 * Rule tabs: what a rule claims against the other tabs, the `setRules` contract, and the stored field.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({ characterId: 'c1', switching: false, listeners: {} }));

vi.mock('../../../core/storage.js', () => ({ default: {} }));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getIsCharacterSwitching: () => world.switching,
        on: (event, listener) => (world.listeners[event] ||= []).push(listener),
        getInventory: () => world.inv || [],
        getItemDetails: (hrid) => (/ring/.test(hrid) ? { equipmentDetail: {} } : {}),
    },
}));
vi.mock('../../../utils/adoption-consent.js', () => ({}));
vi.mock('../../../core/config.js', () => ({ default: { getSetting: (key) => Boolean(world.settings?.[key]) } }));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: {
        get snapshotsReady() {
            return world.unread !== true;
        },
        getAllSnapshots: () => world.loadouts || [],
    },
}));

const rules = await import('./custom-tabs-rules.js');
const data = await import('./custom-tabs-data.js');
const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');

const X = '/items/x';
const Y = '/items/y';
const OLD_BELT = '/items/small_talisman_belt';

/** A hand tab */
const hand = (id, items, extra = {}) => ({ id, name: id, items, open: true, children: [], ...extra });
/** A tab filled by the rule `id` names; its stored item must never show */
const ruled = (id, rule, extra = {}) => hand(id, ['/items/stored'], { rule, ...extra });
const supplied = (marks) => new Map(Object.entries(marks).map(([id, items]) => [id, { items }]));

/** What each tab of the resolved view shows, by id */
function shown(tabs, marks, topTabPriority = true) {
    const config = { tabs };
    const before = structuredClone(config);
    const view = rules.resolveRuleTabs(config, marks, topTabPriority);
    expect(config).toEqual(before);
    const out = {};
    const walk = (nodes) => {
        for (const node of nodes) {
            out[node.id] = data.shownTabEntries(view, node, { topTabPriority });
            walk(node.children);
        }
    };
    walk(view.tabs);
    return out;
}

describe('what a rule tab claims', () => {
    test.each([
        ['a rule above takes the item', [ruled('r', 'a'), hand('h', [X, Y])], { a: [X] }, { r: [X], h: [Y] }],
        ['a rule below leaves it', [hand('h', [X]), ruled('r', 'a')], { a: [X, Y] }, { h: [X], r: [Y] }],
        ['a bare hand tab above holds +N too', [hand('h', [X]), ruled('r', 'a')], { a: [`${X}+5`] }, { h: [X], r: [] }],
        [
            'unless a hand tab below names that level',
            [hand('h', [X]), ruled('r', 'a'), hand('low', [`${X}+5`])],
            { a: [`${X}+5`] },
            { h: [X], r: [`${X}+5`], low: [] },
        ],
        [
            'two levels of one item part',
            [ruled('r', 'a'), ruled('s', 'b')],
            { a: [X], b: [`${X}+5`] },
            { r: [X], s: [`${X}+5`] },
        ],
        [
            'a bare rule key is level 0 only',
            [ruled('r', 'a'), hand('h', [`${X}+5`])],
            { a: [X] },
            { r: [X], h: [`${X}+5`] },
        ],
        [
            'a subtab of a hand tab',
            [hand('p', [X], { children: [ruled('r', 'a')] })],
            { a: [X, Y] },
            { p: [X], r: [Y] },
        ],
        [
            'a collapsed rule tab keeps its own',
            [ruled('r', 'a', { open: false }), hand('h', [X])],
            { a: [X] },
            { r: [X], h: [] },
        ],
        ['no rules: nothing moves', [ruled('r', 'a'), hand('h', [X])], null, { r: [], h: [X] }],
        ['an unknown rule waits', [ruled('r', 'gone'), hand('h', [X])], { a: [X] }, { r: [], h: [X] }],
        ['an empty rule', [ruled('r', 'a'), hand('h', [X])], { a: [] }, { r: [], h: [X] }],
        ['two rule tabs with one item', [ruled('r', 'a'), ruled('s', 'a')], { a: [X] }, { r: [X], s: [] }],
        [
            'a belt held above under its old name, at a level',
            [hand('h', [OLD_BELT]), ruled('r', 'a')],
            { a: ['/items/talisman_belt+2'] },
            { h: [OLD_BELT], r: [] },
        ],
    ])('%s', (_name, tabs, marks, expected) => {
        expect(shown(tabs, marks && supplied(marks))).toEqual(expected);
    });

    test('a rule tab whose rule is missing sells nothing, its subtabs included', () => {
        const config = { tabs: [ruled('r', 'a', { children: [hand('sub', [Y])] })] };
        const sets = (live) => [...rules.tabSellSets(config, 'r', { live, topTabPriority: true }).tabItems];
        expect(sets(null)).toEqual([]);
        expect(sets(supplied({ a: [X] })).sort()).toEqual([X, Y]);
    });
});

describe('setRules', () => {
    const rule = (extra = {}) => ({ id: 'flip', label: 'Flips', glyph: '★', items: [X], ...extra });

    beforeEach(() => {
        world.characterId = 'c1';
        world.switching = false;
        rules.setRules('c1', null);
    });

    test('takes a whole set, tells listeners only of a change, and withdraws on null', () => {
        const heard = vi.fn();
        const off = rules.onRulesChange(heard);
        const version = rules.rulesVersionNow();
        expect(rules.setRules('c1', [rule()])).toEqual({ ok: true });
        rules.setRules('c1', [rule()]);
        // The same rules once the invalid one is dropped
        rules.setRules('c1', [rule(), { id: 'BAD' }]);
        expect(heard).toHaveBeenCalledTimes(1);
        expect(rules.rulesVersionNow()).toBe(version + 1);
        expect(rules.liveRules().get('flip').items).toEqual([X]);
        rules.setRules('c1', []);
        expect(rules.liveRules()).toBeNull();
        expect(heard).toHaveBeenCalledTimes(2);
        off();
    });

    test.each([
        ['an id with capitals', rule({ id: 'Flip' })],
        ['a long label', rule({ label: 'x'.repeat(41) })],
        ['a long glyph', rule({ glyph: 'abcde' })],
        ['items that are not a list', rule({ items: X })],
        ['nothing', null],
    ])('drops %s without throwing', (_name, bad) => {
        expect(rules.setRules('c1', [bad])).toEqual({ ok: true });
        expect(rules.liveRules()).toBeNull();
    });

    test('keeps only well formed item keys', () => {
        rules.setRules('c1', [rule({ items: [X, `${X}+5`, `${X}+0`, 'x', 7, X] })]);
        expect(rules.liveRules().get('flip').items).toEqual([X, `${X}+5`]);
    });

    test('refuses another character, a switch in flight and what is not a list; takes a numeric id', () => {
        expect(rules.setRules('c2', [rule()]).ok).toBe(false);
        world.switching = true;
        expect(rules.setRules('c1', [rule()]).ok).toBe(false);
        world.switching = false;
        expect(rules.setRules('c1', 'flip').ok).toBe(false);
        const circular = rule();
        circular.self = circular;
        expect(rules.setRules('c1', [circular]).ok).toBe(false);
        world.characterId = 41;
        expect(rules.setRules('41', [rule()])).toEqual({ ok: true });
    });

    test('a character switch clears them, and they never show for another character', () => {
        rules.setRules('c1', [rule()]);
        world.characterId = 'c2';
        expect(rules.liveRules()).toBeNull();
        for (const listener of world.listeners.character_switching) listener({});
        world.characterId = 'c1';
        expect(rules.liveRules()).toBeNull();
    });
});

describe('the stored field', () => {
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    const fold = () => mergeForKey('settings', 'c1_inventoryTabs_config').mergeForPull;

    test('set, cleared, refused for a tab with loadouts, and kept by an import only when valid', () => {
        const base = data.addTab({ version: 1, tabs: [] }, null, 'Marks');
        const set = data.setTabRule(base.config, base.tabId, 'flip');
        expect(set.tabs[0].rule).toBe('flip');
        expect(Object.hasOwn(data.setTabRule(set, base.tabId, null).tabs[0], 'rule')).toBe(false);
        const bound = structuredClone(base.config);
        bound.tabs[0].loadoutBindings = { Milking: [X] };
        expect(data.setTabRule(bound, base.tabId, 'flip')).toEqual(bound);
        expect(data.sanitizeImportedConfig(set).tabs[0].rule).toBe('flip');
        const both = data.setTabFill(set, base.tabId, ['flip', 'alchemy'], true);
        const imported = data.sanitizeImportedConfig(both, 7).tabs[0];
        expect([data.marksOf(imported), data.picksShown(imported)]).toEqual([['flip', 'alchemy'], true]);
        for (const value of ['Bad Id', 7, '']) {
            const odd = { tabs: [{ ...set.tabs[0], rule: value }] };
            expect(Object.hasOwn(data.sanitizeImportedConfig(odd).tabs[0], 'rule')).toBe(false);
        }
    });

    test('a later item edit on a copy without the rule keeps both, in either order', async () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'Marks').config;
        const id = base.tabs[0].id;
        await later();
        const withRule = data.setTabRule(base, id, 'flip');
        await later();
        const itemAdded = data.addItem(base, id, X);
        for (const merged of [fold()(withRule, itemAdded), fold()(itemAdded, withRule)]) {
            expect(data.findTab(merged, id).tab.rule).toBe('flip');
            expect(data.findTab(merged, id).tab.items).toEqual([X]);
        }
    });

    test('switching back to picked items survives an older copy that still has the rule', async () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'Marks');
        const withRule = data.setTabRule(data.addItem(base.config, base.tabId, X), base.tabId, 'flip');
        await later();
        const back = data.setTabRule(withRule, base.tabId, null);
        for (const merged of [fold()(withRule, back), fold()(back, withRule)]) {
            expect(Object.hasOwn(data.findTab(merged, base.tabId).tab, 'rule')).toBe(false);
            expect(data.findTab(merged, base.tabId).tab.items).toEqual([X]);
        }
    });
});

describe('the rule beside a build that does not know it', () => {
    const fold = () => mergeForKey('settings', 'c1_inventoryTabs_config').merge;
    const later = () => new Promise((resolve) => setTimeout(resolve, 3));
    /** What the older build leaves on a tie: its own copy, under the newer copy's dates, without the rule */
    const olderTie = (copy) => {
        const out = structuredClone(copy);
        delete out.tabs[0].rule;
        delete out.tabs[0].ruleAt;
        return out;
    };

    test('a tie is broken 1 ms past it, the same either way round, so that build takes the copy whole', () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'T');
        const set = data.setTabRule(base.config, base.tabId, 'flip');
        const other = olderTie(set);
        const merged = fold()(set, other);
        expect(fold()(other, set)).toEqual(merged);
        expect(merged.tabs[0]).toMatchObject({ rule: 'flip', updatedAt: set.tabs[0].updatedAt + 1 });
        // Settled: nothing more moves
        expect(fold()(merged, set)).toEqual(merged);
        expect(fold()(set, merged)).toEqual(merged);
    });

    test('a clear is not undone by a later edit of a copy still holding the rule, in any order', async () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'T');
        const set = data.setTabRule(base.config, base.tabId, 'flip');
        await later();
        const cleared = data.setTabRule(set, base.tabId, null);
        await later();
        const edited = data.addItem(set, base.tabId, X);
        for (const merged of [
            fold()(fold()(set, cleared), edited),
            fold()(fold()(edited, set), cleared),
            fold()(cleared, fold()(edited, set)),
        ]) {
            expect(merged.tabs[0].rule).toBeUndefined();
            expect(merged.tabs[0].items).toEqual([X]);
        }
    });
});

describe('the 1 ms and what else the merge dates', () => {
    const fold = () => mergeForKey('settings', 'c1_inventoryTabs_config').merge;
    const at = (updatedAt, extra = {}) => ({
        version: 1,
        selectedTabId: null,
        tabs: [{ id: 't', name: 'T', items: [X, Y], children: [], open: true, updatedAt, ...extra }],
    });
    const dates = (base) => ({ ownUpdatedAt: 1500, ownStampBase: base, itemOrderAt: 1600, itemOrderBase: base });
    const set = at(2000, { rule: 'flip', ruleAt: 2000, ...dates(2000) });
    const older = at(3000, dates(3000));

    test.each([
        ['a removed tab', () => ({ ...at(2000), tabs: [], removed: { t: 3002 } }), (m) => m.tabs, []],
        [
            'a removed item',
            () => ({ ...at(3002, { items: [X] }), removedItems: { t: { [Y]: 3002 } } }),
            (m) => m.tabs[0].items,
            [X],
        ],
    ])('%s dated after both copies still wins', (_name, other, read, expected) => {
        const bumped = fold()(set, older);
        expect(bumped.tabs[0]).toMatchObject({ updatedAt: 3001, ownUpdatedAt: 1500, itemOrderAt: 1600 });
        expect(read(fold()(bumped, other()))).toEqual(expected);
        expect(read(fold()(other(), bumped))).toEqual(expected);
    });

    test('three copies agree on the rule and the items in every order, and folding one in again settles', () => {
        const copies = [set, at(3000), at(4000, { name: 'Later' })];
        const orders = [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ];
        for (const [a, b, c] of orders) {
            const merged = fold()(fold()(copies[a], copies[b]), copies[c]);
            expect(merged.tabs[0]).toMatchObject({ rule: 'flip', ruleAt: 2000, name: 'Later', items: [X, Y] });
            // The date is past every copy lacking the rule; which order met them moves it by a millisecond at most
            expect([4001, 4002]).toContain(merged.tabs[0].updatedAt);
            for (const copy of copies) expect(fold()(merged, copy)).toEqual(merged);
        }
    });
});

test('a change to the rule is dated past a rule date ahead of this device', () => {
    const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'T');
    base.config.tabs[0].ruleAt = 9e15;
    const set = data.setTabRule(base.config, base.tabId, 'flip');
    expect(set.tabs[0].ruleAt).toBe(9e15 + 1);
});

describe('a tab filled by several marks, and by picks beside them', () => {
    const P = '/items/picked';
    const Z = '/items/z';
    const marks = { a: [X, P], b: [Y, X] };
    const tab = (extra) => hand('t', [P], { ruleAt: 5, ...extra });
    const more = (also, picks, at = 5) => ({ ruleMore: { at, also, picks } });

    test.each([
        ['one mark, as stored before', { rule: 'a' }, [X, P], [Z, X, P]],
        ['two marks, each item once', { rule: 'a', ...more(['b'], false) }, [X, P, Y], [Z, X, P, Y]],
        ['marks and picks', { rule: 'b', ...more(['a'], true) }, [P, X, Y], [Z, P, X, Y]],
        ['no mark', {}, [P], [Z, P]],
        ['a mark from a newer build beside picks', { rule: 'new', ...more([], true) }, [P], [Z, P]],
        ['a rule an older build changed since', { rule: 'a', ...more(['b'], true, 4) }, [X, P], [Z, X, P]],
    ])('%s', (_name, fields, held, sells) => {
        const config = { tabs: [hand('top', [Z]), tab(fields)] };
        const before = structuredClone(config);
        const view = rules.resolveRuleTabs(config, supplied(marks), true);
        expect(view.tabs[1].items).toEqual(held);
        expect(config).toEqual(before);
        const { tabItems, aboveItems } = rules.tabSellSets(config, 't', {
            live: supplied(marks),
            topTabPriority: true,
        });
        expect([...aboveItems, ...tabItems]).toEqual(sells);
        // Saving another edit keeps every field
        const saved = data.renameTab(config, 't', 'renamed').tabs[1];
        expect(saved).toMatchObject({ ...fields, items: [P] });
    });

    test('a bound tab that got marks through a sync gives them up one at a time, and takes no new one', () => {
        const config = { tabs: [tab({ rule: 'a', ...more(['b'], false), loadoutBindings: { Boss: [P] } })] };
        const fill = (marksIds, picks) => {
            const out = data.setTabFill(config, 't', marksIds, picks).tabs[0];
            return [data.marksOf(out), data.picksShown(out)];
        };
        expect(fill(['a'], false)).toEqual([['a'], false]);
        expect(fill(['a', 'b'], true)).toEqual([['a', 'b'], true]);
        expect(fill(['a', 'b', 'c'], false)).toEqual([['a', 'b'], false]);
    });

    test('two devices ticking different marks: the later ticks stand whole, and an older copy cannot strip them', () => {
        const merge = mergeForKey('settings', 'c1_inventoryTabs_config').merge;
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        const base = data.addTab({ version: 1, tabs: [] }, null, 'Marks');
        const id = base.tabId;
        const picked = data.addItem(base.config, id, P);
        vi.setSystemTime(2_000_000);
        const first = data.setTabFill(picked, id, ['a', 'b'], false);
        vi.setSystemTime(3_000_000);
        const second = data.setTabFill(picked, id, ['a', 'c'], true);
        // An older build takes the rule and its date onto its own record, and leaves the rest
        const stripped = structuredClone(second);
        delete stripped.tabs[0].ruleMore;
        stripped.tabs[0].updatedAt += 1;
        for (const [mine, theirs] of [
            [first, second],
            [second, first],
            [second, stripped],
            [stripped, second],
        ]) {
            const out = merge(mine, theirs).tabs[0];
            expect([data.marksOf(out), data.picksShown(out), out.items]).toEqual([['a', 'c'], true, [P]]);
        }
        vi.useRealTimers();
    });
});

describe('a counted mark divides a pile', () => {
    const bag = (count, key = X) => {
        const [itemHrid, level = 0] = key.split('+');
        world.inv = [
            { itemHrid, enhancementLevel: Number(level), count, itemLocationHrid: '/item_locations/inventory' },
        ];
    };
    const counted = (marks) =>
        new Map(Object.entries(marks).map(([id, n]) => [id, { items: [X], counts: { [X]: n } }]));
    const flips = ruled('f', 'a');
    const load = hand('lo', [X]);
    const closed = hand('lo', [X], { open: false });

    afterEach(() => (world.inv = []));

    test.each([
        ['no copies', [flips, load], { a: 0 }, {}, null],
        ['fewer than the pile', [flips, load], { a: 5 }, { f: 5, lo: 1 }, 'lo'],
        ['all of the pile', [flips, load], { a: 6 }, { f: 6 }, 'f'],
        ['more than the pile', [flips, load], { a: 9 }, { f: 6 }, 'f'],
        ['no other tab', [flips], { a: 5 }, { f: 5 }, ''],
        ['no other tab and no copies', [flips], { a: 0 }, {}, null],
        ['the other tab closed', [flips, closed], { a: 5 }, { f: 5, lo: 1 }, 'lo'],
        ['two marks and a pick', [flips, ruled('s', 'b'), load], { a: 2, b: 3 }, { f: 2, s: 3, lo: 1 }, 'lo'],
        ['three sharers, some left over', [flips, ruled('s', 'b')], { a: 2, b: 3 }, { f: 2, s: 3 }, ''],
        ['marks take everything', [flips, ruled('s', 'b')], { a: 4, b: 4 }, { f: 4, s: 2 }, 's'],
        ['a pick above the mark', [load, flips], { a: 5 }, {}, null],
    ])('%s', (_name, tabs, marks, units, real) => {
        for (const priority of [true, false]) {
            bag(6);
            const view = rules.resolveRuleTabs({ tabs }, counted(marks), priority);
            const share = rules.shareOut(view, rules.bagCounts(), priority).get(X);
            expect(Object.fromEntries(share?.units ?? [])).toEqual(units);
            expect(share?.real ?? null).toBe(real);
        }
    });

    test('a level is its own pile', () => {
        bag(3, `${X}+5`);
        const key = `${X}+5`;
        const marks = new Map([['a', { items: [key], counts: { [key]: 2 } }]]);
        const view = rules.resolveRuleTabs({ tabs: [flips, hand('h', [X])] }, marks, true);
        expect(Object.fromEntries(rules.shareOut(view, rules.bagCounts(), true).get(key).units)).toEqual({
            f: 2,
            h: 1,
        });
    });

    test('each tab may sell only its part, and a walk leaves the stack out', () => {
        bag(6);
        const config = { tabs: [flips, load] };
        const options = { live: counted({ a: 5 }), topTabPriority: true };
        for (const [tab, kept] of [
            ['f', 1],
            ['lo', 5],
        ]) {
            const sets = rules.tabSellSets(config, tab, options);
            expect([sets.tabItems.has(X), sets.aboveItems.has(X), sets.keep.get(X)]).toEqual([true, false, kept]);
            expect(rules.actableEntries(config, tab, options)).toEqual([]);
            expect(rules.splitEntries(config, tab, options)).toEqual([X]);
        }
        // Nothing of the pile is the tab's: it sells none
        expect(rules.tabSellSets(config, 'lo', { live: counted({ a: 6 }), topTabPriority: true }).tabItems.has(X)).toBe(
            false
        );
        expect(rules.actableEntries(config, 'f', { live: counted({ a: 6 }), topTabPriority: true })).toEqual([X]);
    });

    test('counts are validated, never stored, and a change of counts alone is a change', () => {
        const rule = (counts) => [{ id: 'flips', label: 'Flips', glyph: '', items: [X], ...(counts && { counts }) }];
        const heard = vi.fn();
        const stop = rules.onRulesChange(heard);
        rules.setRules('c1', rule({ [X]: 5, [Y]: 2, constructor: 1 }));
        expect(rules.liveRules().get('flips').counts).toEqual({ [X]: 5 });
        rules.setRules('c1', rule({ [X]: 4 }));
        expect(heard).toHaveBeenCalledTimes(2);
        for (const bad of [{ [X]: -1 }, { [X]: 1.5 }, { [X]: '2' }, [1], 'x']) {
            expect(rules.setRules('c1', rule(bad))).toEqual({ ok: true });
            expect(rules.liveRules().get('flips')).not.toHaveProperty('counts');
        }
        rules.setRules('c1', null);
        stop();
    });
});

describe('the built-in loadout mark', () => {
    const RING = '/items/ring';
    const stack = (count, itemLocationHrid = '/item_locations/inventory') => ({
        itemHrid: RING,
        enhancementLevel: 0,
        count,
        itemLocationHrid,
    });
    const worn = stack(1, '/item_locations/ring');
    const loadout = (...equipment) => ({
        equipment,
        food: [{ itemHrid: '/items/food' }],
        drinks: [{ itemHrid: '/items/tea' }],
    });
    const ring = { itemHrid: RING, enhancementLevel: 0 };
    const config = { tabs: [ruled('gear', 'loadouts'), hand('rest', [RING])] };
    const divided = () => {
        const view = rules.resolveRuleTabs(config, rules.liveRules(), true);
        return Object.fromEntries(rules.shareOut(view, rules.bagCounts(), true).get(RING)?.units ?? []);
    };

    beforeEach(() => {
        world.settings = { loadoutSnapshot: true };
        world.unread = false;
        world.loadouts = [loadout(ring), loadout(ring)];
        world.inv = [stack(6)];
    });
    afterEach(() => {
        world.settings = {};
        world.loadouts = [];
        world.inv = [];
    });

    test.each([
        ['two loadouts of one piece need one copy', [], { gear: 1, rest: 5 }],
        ['a worn copy is the one they need', [worn], {}],
    ])('%s, with no companion script', (_name, equipped, units) => {
        world.inv.push(...equipped);
        expect(rules.liveRules().get('loadouts').items).toEqual([RING]);
        expect(divided()).toEqual(units);
    });

    test('only gear, following a loadout edit, and no supplied rule can drop or replace it', () => {
        const before = rules.rulesVersionNow();
        rules.setRules('c1', [{ id: 'loadouts', label: 'Mine', glyph: '', items: [X] }]);
        rules.setRules('c1', null);
        expect(rules.liveRules().get('loadouts').items).toEqual([RING]);
        expect(rules.rulesVersionNow()).toBe(before);
        world.loadouts = [loadout({ itemHrid: RING, enhancementLevel: 5 })];
        expect(rules.liveRules().get('loadouts').items).toEqual([`${RING}+5`]);
        expect(rules.rulesVersionNow()).toBeGreaterThan(before);
    });

    test.each([
        ['the loadouts are unread', () => (world.unread = true)],
        ['Loadout Snapshot is off', () => (world.settings = {})],
    ])('while %s the tab waits rather than reading empty', (_name, make) => {
        make();
        expect(rules.liveRules()).toBeNull();
        expect(rules.resolveRuleTabs(config, rules.liveRules(), true).tabs[0]).toMatchObject({
            waiting: true,
            missing: true,
        });
    });

    test('while the loadouts cannot be told, no tab walks gear, and the rest goes on', () => {
        world.settings = {};
        const both = { tabs: [ruled('gear', 'loadouts'), hand('rest', [RING, X])] };
        const options = { live: rules.liveRules(), topTabPriority: true };
        expect(rules.actableEntries(both, 'rest', options)).toEqual([X]);
        expect(rules.splitEntries(both, 'rest', options)).toEqual([RING]);
        const without = { tabs: [hand('rest', [RING, X])] };
        expect(rules.actableEntries(without, 'rest', options)).toEqual([RING, X]);
    });

    test('a piece that is also picked in the same tab is never walked, and the other picks are', () => {
        const mixed = {
            tabs: [
                hand('gear', [RING, X], { rule: 'loadouts', ruleAt: 5, ruleMore: { at: 5, also: [], picks: true } }),
            ],
        };
        const options = { live: rules.liveRules(), topTabPriority: true };
        world.inv = [stack(1)];
        expect(rules.actableEntries(mixed, 'gear', options)).toEqual([X]);
        expect(rules.splitEntries(mixed, 'gear', options)).toEqual([RING]);
    });

    test.each([
        ['a hand tab', () => hand('above', [RING, X])],
        ['a counted mark', () => ruled('above', 'flip')],
    ])('a loadout piece that %s above takes first is not walked there', (_name, above) => {
        world.inv = [stack(1)];
        rules.setRules('c1', [{ id: 'flip', label: 'F', glyph: '', items: [RING, X], counts: { [RING]: 1 } }]);
        const tabs = [above(), ruled('gear', 'loadouts')];
        const options = { live: rules.liveRules(), topTabPriority: true };
        expect(rules.actableEntries({ tabs }, 'above', options)).toEqual([X]);
        expect(rules.splitEntries({ tabs }, 'above', options)).toEqual([RING]);
        // With no tab for the loadouts, as before
        expect(rules.actableEntries({ tabs: [tabs[0]] }, 'above', options)).toEqual([RING, X]);
        rules.setRules('c1', null);
    });

    test('its copies are never sold or walked', () => {
        const options = { live: rules.liveRules(), topTabPriority: true };
        expect(rules.tabSellSets(config, 'gear', options).tabItems.has(RING)).toBe(false);
        expect(rules.actableEntries(config, 'gear', options)).toEqual([]);
        world.inv = [stack(1)];
        expect(rules.actableEntries(config, 'gear', options)).toEqual([]);
        expect(rules.splitEntries(config, 'gear', options)).toEqual([RING]);
    });
});
