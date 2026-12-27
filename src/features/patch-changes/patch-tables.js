/**
 * The game's static tables, cut to what the patch panel compares, and what differs between two cuts.
 *
 * Everything here is matched by hrid. A difference must be a difference in the game: key order, the order of a list
 * the game does not act on, float noise, a renamed text, and a field that only appeared as 0 or empty are none.
 *
 * Pure: no storage, no data manager.
 */

/**
 * Which way of cutting a copy was made by: raise it when {@link NOT_KEPT}, {@link DERIVED} or {@link trimmed} change
 * what is kept of a field. Copies cut in different ways are never compared. A field added to or dropped from
 * {@link TABLES} needs no new number: its list is stored beside the copy.
 */
export const CUT = 1;

/** Never kept: texts, places in lists, and the parts of a fight that only say how it stands at its start */
const NOT_KEPT = new Set([
    'hrid',
    'name',
    'description',
    'sortIndex',
    'startTime',
    'type',
    'defaultCombatTriggers',
    'currentHitpoints',
    'currentManapoints',
]);

/** A monster's ratings and hits, which the game works out from its levels and stats, and those are kept */
const DERIVED = /(Rating|MaxDamage)$|^total[A-Z]/;

/**
 * What is kept of each table: its name in the game data, and the fields of an entry. The list is stored beside the
 * copy, so a copy cut by a version with other fields is compared on the fields both have.
 */
const TABLES = {
    items: {
        from: 'itemDetailMap',
        fields: ['sellPrice', 'itemLevel', 'enhancementCosts', 'equipmentDetail', 'consumableDetail', 'alchemyDetail'],
    },
    abilities: {
        from: 'abilityDetailMap',
        fields: ['manaCost', 'cooldownDuration', 'castDuration', 'abilityEffects'],
    },
    actions: {
        from: 'actionDetailMap',
        fields: [
            'levelRequirement',
            'baseTimeCost',
            'inputItems',
            'outputItems',
            'upgradeItemHrid',
            'retainAllEnhancement',
            'dropTable',
            'essenceDropTable',
            'rareDropTable',
        ],
    },
    monsters: { from: 'combatMonsterDetailMap', fields: ['combatDetails', 'abilities'] },
    rooms: { from: 'houseRoomDetailMap', fields: ['upgradeCostsMap'] },
    talismanLines: { from: 'talismanModifierDetailMap', fields: ['gradeValues', 'isPercent'] },
};

/** Tables a whole copy always has; talismans are newer than some servers */
const REQUIRED = ['items', 'abilities', 'actions', 'monsters', 'rooms'];

/** Enhancement level to how many times the per-level bonus counts */
const BONUS_TABLE = 'enhancementLevelTotalBonusMultiplierTable';

/** Lists whose order the game acts on: a monster casts its abilities in this order */
const ORDERED = new Set(['abilities']);

/** The fields that say which row of a list is which, the first one present wins */
const IDENTITY = ['itemHrid', 'abilityHrid', 'skillHrid', 'effectType'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isEmpty = (value) =>
    value === undefined ||
    value === null ||
    value === 0 ||
    value === false ||
    value === '' ||
    (typeof value === 'object' && Object.keys(value).length === 0);

/**
 * A value without what is never kept and without fields that say nothing (0, empty). Array places are kept: a table by
 * level counts them.
 * @param {*} value
 * @returns {*}
 */
function trimmed(value) {
    if (Array.isArray(value)) return value.map(trimmed);
    if (!isObject(value)) return value;
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
        if (NOT_KEPT.has(key) || DERIVED.test(key)) continue;
        const kept = trimmed(inner);
        if (!isEmpty(kept)) out[key] = kept;
    }
    return out;
}

/** The name most things have: their hrid in words. Only the others are kept */
const plainName = (hrid) =>
    String(hrid)
        .split('/')
        .pop()
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');

/** @returns {Object<string, string[]>} Table to the fields this version keeps */
export const keptFields = () =>
    Object.fromEntries(Object.entries(TABLES).map(([table, { fields }]) => [table, [...fields]]));

/**
 * The compact copy of the game's tables.
 * @param {Object} clientData - As `dataManager.getInitClientData()`
 * @returns {Object<string, Object>|null} Table to hrid to entry, `names` and `bonusSteps`; null for half-loaded data
 */
export function cutTables(clientData) {
    if (!isObject(clientData)) return null;
    const out = { names: {}, bonusSteps: [] };
    for (const [table, { from, fields }] of Object.entries(TABLES)) {
        const source = clientData[from];
        const entries = isObject(source) ? Object.entries(source) : [];
        if (!entries.length) {
            if (REQUIRED.includes(table)) return null;
            continue;
        }
        out[table] = {};
        for (const [hrid, entry] of entries) {
            // A fight's own time and drops are left out: the test server starts fights faster, and no line reads them
            const kept = hrid.startsWith('/actions/combat/') ? [] : fields;
            out[table][hrid] = trimmed(Object.fromEntries(kept.map((field) => [field, entry?.[field]])));
            if (entry?.name && entry.name !== plainName(hrid)) out.names[hrid] = String(entry.name);
        }
    }
    const steps = clientData[BONUS_TABLE];
    if (!Array.isArray(steps) || !steps.length) return null;
    out.bonusSteps = [...steps];
    return out;
}

/**
 * Whether a new cut may take the place of the kept one. No patch takes out half of a table, but half-loaded data does.
 * @param {Object|null} next
 * @param {Object|null} kept
 * @returns {boolean}
 */
export function mayReplace(next, kept) {
    if (!next) return false;
    if (!kept) return true;
    return Object.keys(TABLES).every((table) => {
        const had = Object.keys(kept[table] || {}).length;
        return Object.keys(next[table] || {}).length * 2 >= had;
    });
}

/** What the text of a copy is mostly made of, and what stands for it in the stored text */
const SHORT = [
    ['{"itemHrid":"/items/', '<'],
    [',"minCount":1,"maxCount":1}', '>'],
    ['","dropRate":', '^'],
    ['","count":', '`'],
    ['"/items/', '~'],
    ['"levelRequirement":{"skillHrid":"/skills/', '|'],
];

/**
 * A copy as the text it is stored as, about two thirds of its JSON.
 * @param {Object} tables - From {@link cutTables}, or the entries an update changed
 * @returns {string}
 */
export function packTables(tables) {
    const json = JSON.stringify(tables);
    // A sign the game itself uses cannot stand for anything else
    if (SHORT.some(([, sign]) => json.includes(sign))) return json;
    const plain = json.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const packed = `!${SHORT.reduce((text, [long, sign]) => text.replaceAll(long, sign), plain)}`;
    // One letter outside Latin-1 (the star of refined gear) makes a browser keep and store the whole text at two
    // bytes a letter, and what is cut from such a text stays so. Written anew from its bytes it takes one
    return new TextDecoder().decode(new TextEncoder().encode(packed));
}

/**
 * @param {string} text - From {@link packTables}
 * @returns {Object} Throws when it is damaged
 */
export function unpackTables(text) {
    if (!text.startsWith('!')) return JSON.parse(text);
    return JSON.parse(SHORT.reduceRight((rest, [long, sign]) => rest.replaceAll(sign, long), text.slice(1)));
}

/** Whole numbers must match exactly; fractions may differ by float noise */
export function sameNumber(a, b) {
    if (a === b) return true;
    if (Number.isInteger(a) && Number.isInteger(b)) return false;
    return Math.abs(a - b) <= Math.max(1e-12, 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
}

/** One text per meaning: keys sorted, lists without an order sorted, float noise rounded off */
function canon(value, key = '') {
    if (typeof value === 'number')
        return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(9)));
    if (Array.isArray(value)) {
        const parts = value.map((part) => canon(part, key));
        if (!ORDERED.has(key) && !value.every((part) => typeof part === 'number')) parts.sort();
        return `[${parts.join(',')}]`;
    }
    if (isObject(value)) {
        const keys = Object.keys(value).sort();
        return `{${keys.map((k) => `${k}:${canon(value[k], k)}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

function identityOf(row) {
    if (!isObject(row)) return null;
    // One source can give several buffs, and what a buff's numbers mean goes by its type
    if (row.typeHrid) return `${row.uniqueHrid ?? ''}|${row.typeHrid}`;
    return IDENTITY.map((key) => row[key]).find((v) => v) ?? null;
}

/**
 * The field changes from one value to another.
 * @param {*} a - Before; undefined when it was not there
 * @param {*} b - After
 * @param {Array<Object>} [out]
 * @param {string[]} [path] - Field names, and the hrid of a list's row
 * @returns {Array<{path: string[], before: *, after: *}>} Empty when they mean the same
 */
export function diffValue(a, b, out = [], path = []) {
    const key = path.at(-1) ?? '';
    // The copies leave an empty part out: against one that is not empty, it is empty
    if (a === undefined && b && typeof b === 'object') a = Array.isArray(b) ? [] : {};
    if (b === undefined && a && typeof a === 'object') b = Array.isArray(a) ? [] : {};
    if (typeof a === 'number' && typeof b === 'number') {
        if (!sameNumber(a, b)) out.push({ path, before: a, after: b });
        return out;
    }
    if (canon(a, key) === canon(b, key)) return out;
    if (isObject(a) && isObject(b)) {
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffValue(a[k], b[k], out, [...path, k]);
        return out;
    }
    const lists = Array.isArray(a) && Array.isArray(b);
    if (lists && [...a, ...b].every((part) => typeof part === 'number')) {
        for (let i = 0; i < Math.max(a.length, b.length); i++) diffValue(a[i], b[i], out, [...path, String(i)]);
        return out;
    }
    if (lists && !ORDERED.has(key) && [...a, ...b].every(isObject)) return diffRows(a, b, out, path);
    out.push({ path, before: a, after: b });
    return out;
}

/** Rows of two lists, paired by what they are about; rows exactly alike pair first, however ordered or repeated */
function diffRows(a, b, out, path) {
    const left = [...b];
    const unpaired = a.filter((row) => {
        const at = left.findIndex((other) => canon(other) === canon(row));
        if (at >= 0) left.splice(at, 1);
        return at < 0;
    });
    for (const row of unpaired) {
        const id = identityOf(row);
        const at = left.findIndex((other) => identityOf(other) === id);
        const next = [...path, String(id ?? '')];
        if (at < 0) out.push({ path: next, before: row, after: undefined });
        else diffValue(row, left.splice(at, 1)[0], out, next);
    }
    for (const row of left) out.push({ path: [...path, String(identityOf(row) ?? '')], before: undefined, after: row });
    return out;
}

const onlyFields = (entry, fields) =>
    entry && Object.fromEntries(fields.filter((f) => entry[f] !== undefined).map((f) => [f, entry[f]]));

/** @returns {Object} The fields both copies were cut to, by table; a table only one of them has is not compared */
export function sharedFields(a, b) {
    const out = {};
    for (const table of Object.keys(TABLES)) {
        const shared = (a?.[table] || []).filter((field) => (b?.[table] || []).includes(field));
        if (shared.length) out[table] = shared;
    }
    return out;
}

/**
 * The entries of `before` that `after` does not have the same, as they were. What is new is null.
 * @param {{tables: Object, fields: Object}} before
 * @param {{tables: Object, fields: Object}} after
 * @returns {{was: Object, fields: Object}|null} Null when nothing differs
 */
export function changedEntries(before, after) {
    const fields = sharedFields(before.fields, after.fields);
    const was = {};
    for (const [table, shared] of Object.entries(fields)) {
        // A table that was not there before is a new part of the game, or a new thing to keep: not a change
        if (!before.tables[table] || !after.tables[table]) continue;
        const [old, next] = [before.tables[table], after.tables[table]];
        for (const hrid of new Set([...Object.keys(old), ...Object.keys(next)])) {
            const same = old[hrid] && next[hrid];
            if (same && !diffValue(onlyFields(old[hrid], shared), onlyFields(next[hrid], shared)).length) continue;
            was[table] = was[table] || {};
            was[table][hrid] = old[hrid] ? onlyFields(old[hrid], shared) : null;
            if (old[hrid] && !next[hrid] && before.tables.names[hrid]) {
                was.names = { ...was.names, [hrid]: before.tables.names[hrid] };
            }
        }
    }
    if (diffValue(before.tables.bonusSteps, after.tables.bonusSteps).length) was.bonusSteps = before.tables.bonusSteps;
    return Object.keys(was).length ? { was, fields } : null;
}

/**
 * Several patches in a row as one: what an entry was before the first of them that touched it.
 * @param {Array<{was: Object, fields: Object}>} patches - Oldest first
 * @returns {{was: Object, fields: Object}}
 */
export function joinPatches(patches) {
    const was = { names: {} };
    let fields = null;
    for (const patch of patches) {
        fields = fields ? sharedFields(fields, patch.fields) : patch.fields;
        for (const [table, entries] of Object.entries(patch.was)) {
            if (table === 'bonusSteps') was.bonusSteps = was.bonusSteps ?? entries;
            else was[table] = { ...entries, ...was[table] };
        }
    }
    return { was, fields: fields || {} };
}

/**
 * What the joined patches come to against the tables as they are now. An entry changed and changed back is not in it.
 * @param {{was: Object, fields: Object}} joined - From {@link joinPatches}
 * @param {{tables: Object, fields: Object}} copy - The kept copy; what it was not cut to is not compared
 * @returns {{changed: Object<string, Map<string, {before: Object, after: Object, changes: Array}>>,
 *   added: Object<string, string[]>, gone: Object<string, string[]>, renamed: Map<string, string>,
 *   bonusSteps: number[], name: (hrid: string) => string}} `bonusSteps` as they were before
 */
export function netChanges({ was, fields: compared }, { tables: now, fields: kept }) {
    const fields = sharedFields(compared, kept);
    const out = { changed: {}, added: {}, gone: {}, renamed: new Map(), bonusSteps: was.bonusSteps ?? now.bonusSteps };
    for (const table of Object.keys(TABLES)) {
        const shared = fields[table] || [];
        const entries = Object.entries(shared.length ? was[table] || {} : {});
        const added = entries.filter(([hrid, old]) => !old && now[table]?.[hrid]).map(([hrid]) => hrid);
        const gone = entries.filter(([hrid, old]) => old && !now[table]?.[hrid]).map(([hrid]) => hrid);
        out.changed[table] = new Map();
        const compare = (hrid, old) => {
            const after = onlyFields(now[table][hrid], shared);
            const before = onlyFields(old, shared);
            const changes = diffValue(before, after);
            if (changes.length) out.changed[table].set(hrid, { before, after, changes });
        };
        // The same name under another hrid is the same thing renamed in the data, not one gone and one new
        const only = (list, text, names) => {
            const hits = list.filter((hrid) => (names?.[hrid] || plainName(hrid)) === text);
            return hits.length === 1 ? hits[0] : null;
        };
        for (const hrid of gone) {
            const text = was.names?.[hrid] || plainName(hrid);
            const next = only(gone, text, was.names) && only(added, text, now.names);
            if (!next) continue;
            out.renamed.set(hrid, next);
            compare(next, was[table][hrid]);
        }
        const moved = new Set([...out.renamed.keys(), ...out.renamed.values()]);
        out.added[table] = added.filter((hrid) => !moved.has(hrid));
        out.gone[table] = gone.filter((hrid) => !moved.has(hrid));
        for (const [hrid, old] of entries) if (old && now[table]?.[hrid]) compare(hrid, old);
    }
    out.name = (hrid) => now.names[hrid] || was.names?.[hrid] || plainName(hrid);
    return out;
}
