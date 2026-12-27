/**
 * Which differences between two copies of the game's tables are changes, on real rows of the live server's game data
 * before and after one update.
 */

import { serialize } from 'node:v8';
import { describe, test, expect } from 'vitest';
import { AFTER_PATCH, BEFORE_PATCH } from '../../__fixtures__/wire/patch-tables.js';
import {
    changedEntries,
    cutTables,
    diffValue,
    joinPatches,
    keptFields,
    mayReplace,
    netChanges,
    packTables,
    sameNumber,
    unpackTables,
} from './patch-tables.js';

const copy = (data) => ({ tables: cutTables(data), fields: keptFields() });
/** The newer build with an edit made to it */
const edited = (edit, base = AFTER_PATCH) => {
    const data = structuredClone(base);
    edit(data);
    return data;
};
const diff = (a, b) => changedEntries(copy(a), copy(b));
const net = (a, b, ...later) => {
    const patches = [];
    let from = a;
    for (const to of [b, ...later]) {
        const patch = diff(from, to);
        if (patch) patches.push(patch);
        from = to;
    }
    return netChanges(joinPatches(patches), copy(from));
};

describe('what an update changed', () => {
    test('names exactly the rows that differ in the real update', () => {
        const { changed, added, gone, bonusSteps } = net(BEFORE_PATCH, AFTER_PATCH);

        expect([...changed.items.keys()].sort()).toEqual([
            '/items/alchemists_top',
            '/items/anchorbound_plate_body',
            '/items/arcane_bow',
            '/items/arcane_log',
            '/items/processing_tea',
            '/items/red_panda_fluff',
        ]);
        expect([...changed.abilities.keys()].sort()).toEqual(['/abilities/provoke', '/abilities/shield_bash']);
        expect([...changed.monsters.keys()]).toEqual(['/monsters/mimic']);
        expect(changed.actions.size + changed.rooms.size).toBe(0);
        expect(added.items).toEqual([]);
        expect(gone.items).toEqual([]);
        expect(bonusSteps).toEqual(AFTER_PATCH.enhancementLevelTotalBonusMultiplierTable);
        expect(changed.items.get('/items/arcane_bow').changes).toEqual([
            { path: ['equipmentDetail', 'combatStats', 'attackInterval'], before: 3.2e9, after: 3e9 },
        ]);
    });

    test('a table the older build did not have is not a change of everything in it', () => {
        expect(BEFORE_PATCH.talismanModifierDetailMap).toBeUndefined();
        expect(diff(BEFORE_PATCH, AFTER_PATCH).was.talismanLines).toBeUndefined();
    });
});

describe('what is not a change', () => {
    const reversed = (value) => {
        if (Array.isArray(value)) return value.map(reversed);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(
            Object.entries(value)
                .reverse()
                .map(([key, inner]) => [key, reversed(inner)])
        );
    };

    test.each([
        ['the same data under another build', (d) => (d.gameVersion = 'v9')],
        ['key order', (d) => Object.assign(d, reversed(d))],
        ['another language', (d) => Object.values(d.itemDetailMap).forEach((item) => (item.name = `名 ${item.hrid}`))],
        ['places in a list', (d) => Object.values(d.actionDetailMap).forEach((row) => (row.sortIndex += 7))],
        [
            'float noise',
            (d) =>
                (d.itemDetailMap['/items/alchemists_top'].equipmentDetail.noncombatStats.alchemyEfficiency *=
                    1 + 1e-14),
        ],
        [
            'a new field that says nothing',
            (d) =>
                Object.values(d.itemDetailMap).forEach((item) => {
                    if (!item.equipmentDetail) return;
                    Object.assign(item.equipmentDetail.combatStats, { newStat: 0 });
                    Object.assign(item.equipmentDetail, { newList: null, newFlag: false, newRow: {} });
                }),
        ],
        [
            'the order of a cost list',
            (d) => d.houseRoomDetailMap['/house_rooms/brewery'].upgradeCostsMap['2'].reverse(),
        ],
        ['a field that is not kept', (d) => (d.itemDetailMap['/items/milk'].tradableNow = 9)],
        ['a fight that starts faster', (d) => (d.actionDetailMap['/actions/combat/fly'].baseTimeCost = 1)],
    ])('%s', (_what, edit) => {
        expect(diff(AFTER_PATCH, edited(edit))).toBeNull();
    });

    test('a stat that is there at 0 is the same as one left out, and one that gains a value is a change', () => {
        const at = (value) =>
            edited((d) => (d.itemDetailMap['/items/arcane_bow'].equipmentDetail.combatStats.lifeSteal = value));
        expect(diff(AFTER_PATCH, at(0))).toBeNull();
        expect(net(AFTER_PATCH, at(0.02)).changed.items.get('/items/arcane_bow').changes).toHaveLength(1);
    });

    test('whole numbers are exact, fractions are not', () => {
        expect(sameNumber(0.1 + 0.2, 0.3)).toBe(true);
        expect(sameNumber(3_000_000_000, 3_000_000_001)).toBe(false);
        expect(sameNumber(0.1, 0.1001)).toBe(false);
    });

    test('the order of a list of plain hrids', () => {
        const styles = (...names) =>
            edited((d) => {
                const { combatStats } = d.itemDetailMap['/items/arcane_bow'].equipmentDetail;
                combatStats.combatStyleHrids = names.map((name) => `/combat_styles/${name}`);
            });
        expect(diff(styles('ranged', 'magic'), styles('magic', 'ranged'))).toBeNull();
        expect(diff(styles('ranged', 'magic'), styles('magic', 'stab'))).not.toBeNull();
    });

    test('a field a later Toolasha no longer keeps is not gone from the game', () => {
        const newer = copy(AFTER_PATCH);
        newer.fields = { ...newer.fields, items: ['equipmentDetail'] };
        for (const entry of Object.values(newer.tables.items)) delete entry.sellPrice;
        expect(changedEntries(copy(AFTER_PATCH), newer)).toBeNull();
    });

    test('fields one of the copies was not cut to are left out', () => {
        const older = copy(BEFORE_PATCH);
        older.fields = { ...older.fields, items: ['sellPrice'] };
        delete older.fields.monsters;
        for (const entry of Object.values(older.tables.items)) delete entry.equipmentDetail;

        const { was, fields } = changedEntries(older, copy(AFTER_PATCH));
        expect(was.items).toBeUndefined();
        expect(was.monsters).toBeUndefined();
        expect(fields.items).toEqual(['sellPrice']);
    });
});

describe('lists', () => {
    const milk = (count) => ({ itemHrid: '/items/milk', count });

    test('rows pair by what they are, and repeated rows one to one', () => {
        const rows = [milk(2), milk(2), { itemHrid: '/items/cheese', count: 1 }];
        expect(diffValue(rows, [rows[2], milk(2), milk(2)])).toEqual([]);
        expect(diffValue(rows, [rows[2], milk(2), milk(3)])).toEqual([
            { path: ['/items/milk', 'count'], before: 2, after: 3 },
        ]);
        expect(diffValue(rows, [milk(2), rows[2]])).toEqual([
            { path: ['/items/milk'], before: milk(2), after: undefined },
        ]);
    });

    test('the order a monster casts in is a change', () => {
        const cast = (...abilities) =>
            edited(
                (d) =>
                    (d.combatMonsterDetailMap['/monsters/fly'].abilities = abilities.map((abilityHrid) => ({
                        abilityHrid,
                    })))
            );
        const [a, b] = ['/abilities/provoke', '/abilities/shield_bash'];
        expect(diff(cast(a, b), cast(b, a)).was.monsters).toHaveProperty(['/monsters/fly']);
    });
});

describe('gone, renamed and undone', () => {
    const renamed = edited((d) => {
        const { '/items/arcane_bow': bow, ...rest } = d.itemDetailMap;
        d.itemDetailMap = { ...rest, '/items/mystic_bow': { ...bow, hrid: '/items/mystic_bow', name: 'Arcane Bow' } };
    });

    test('an item under another hrid with its old name is that item, not one gone and one new', () => {
        const result = net(AFTER_PATCH, renamed);
        expect([...result.renamed]).toEqual([['/items/arcane_bow', '/items/mystic_bow']]);
        expect([result.gone.items, result.added.items, result.changed.items.size]).toEqual([[], [], 0]);
    });

    test('an item that went keeps its name', () => {
        const result = net(
            AFTER_PATCH,
            edited((d) => delete d.itemDetailMap['/items/alchemists_top'])
        );
        expect(result.gone.items).toEqual(['/items/alchemists_top']);
        expect(result.name('/items/alchemists_top')).toBe("Alchemist's Top");
    });

    test('updates add up from the first one, and a change taken back is none', () => {
        const nerf = edited(
            (d) => (d.itemDetailMap['/items/arcane_bow'].equipmentDetail.combatStats.attackInterval = 4e9)
        );
        const changes = net(BEFORE_PATCH, AFTER_PATCH, nerf).changed.items.get('/items/arcane_bow').changes;
        expect(changes).toEqual([expect.objectContaining({ before: 3.2e9, after: 4e9 })]);
        expect(net(AFTER_PATCH, nerf, AFTER_PATCH).changed.items.size).toBe(0);
    });
});

describe('half-loaded data', () => {
    test('a missing or empty table gives no copy at all', () => {
        expect(cutTables(null)).toBeNull();
        expect(cutTables(edited((d) => delete d.abilityDetailMap))).toBeNull();
        expect(cutTables(edited((d) => (d.combatMonsterDetailMap = {})))).toBeNull();
        expect(cutTables(edited((d) => delete d.enhancementLevelTotalBonusMultiplierTable))).toBeNull();
        expect(cutTables(edited((d) => delete d.talismanModifierDetailMap))).not.toBeNull();
    });

    test('a copy that lost most of a table does not take the place of a whole one', () => {
        const whole = cutTables(AFTER_PATCH);
        const partial = cutTables(edited((d) => (d.itemDetailMap = { '/items/milk': d.itemDetailMap['/items/milk'] })));
        const noTalismans = cutTables(edited((d) => delete d.talismanModifierDetailMap));
        expect(mayReplace(partial, whole)).toBe(false);
        expect(mayReplace(noTalismans, whole)).toBe(false);
        expect(mayReplace(whole, partial)).toBe(true);
        expect(mayReplace(null, null)).toBe(false);
    });
});

describe('fields and text of a copy', () => {
    test('a change kept with a field the copy no longer has is not one to nothing', () => {
        const patch = diff(
            AFTER_PATCH,
            edited((d) => (d.itemDetailMap['/items/arcane_bow'].sellPrice += 5))
        );
        const now = copy(AFTER_PATCH);
        now.fields = { ...now.fields, items: ['equipmentDetail'] };
        for (const entry of Object.values(now.tables.items)) delete entry.sellPrice;
        expect(patch.was.items).toHaveProperty(['/items/arcane_bow']);
        expect(netChanges(joinPatches([patch]), now).changed.items.size).toBe(0);
    });

    test('a copy comes back from its stored text as it was, whatever signs the game uses', () => {
        const tables = cutTables(AFTER_PATCH);
        tables.names['/items/arcane_bow'] = 'Arcane Bow ★ 弓';
        const text = packTables(tables);
        expect(unpackTables(text)).toEqual(tables);
        expect(text.length).toBeLessThan(JSON.stringify(tables).length * 0.8);
        // As the browser writes it: one such letter would double it
        expect(serialize(text).length).toBeLessThan(text.length + 20);

        tables.names['/items/arcane_bow'] = 'a < b ~ c';
        expect(unpackTables(packTables(tables))).toEqual(tables);
    });

    test('two buffs of one source are two buffs', () => {
        const buff = (type, flatBoost) => ({
            uniqueHrid: '/buff_uniques/toughness',
            typeHrid: `/buff_types/${type}`,
            flatBoost,
        });
        const before = [buff('armor', 5), buff('water_resistance', 5)];
        expect(diffValue(before, [buff('water_resistance', 5), buff('armor', 6)])).toEqual([
            { path: ['/buff_uniques/toughness|/buff_types/armor', 'flatBoost'], before: 5, after: 6 },
        ]);
    });
});
