/**
 * How one tab's overlay edits go into the layout another tab (or a sync pull) may have saved since.
 *
 * The overlay reads its record once and keeps it, so writing the whole copy back would undo whatever was saved in
 * the meantime. Instead a save works out what this tab changed since it last saved (`overlayChanges`) and puts only
 * that into what is stored when the write runs (`applyOverlayChanges`). Per field:
 *
 * - `visible`, `span`, `zoom`, `layoutActivity`: row by row (layout by layout). The later save of one row wins.
 * - `order`: the rows this tab moved are moved in the stored order; every other row stays where the store has it.
 * - `columns` with `columnsPinned`: together, since a count means something else without its pin.
 * - anything else, fields this build does not know included: as a whole, the later save of that field wins.
 *
 * A field or row this tab never held is not a deletion: only one it held at its last save and holds no more is.
 *
 * Pure. The stored shape is untouched, so an older build reads the result as it reads its own.
 */

/** The fields that are one entry per row (or per layout name) */
const MAP_FIELDS = ['visible', 'span', 'zoom', 'layoutActivity'];
/** The grid's count and whether it is held; written together when either changes */
const GRID_FIELDS = ['columns', 'columnsPinned'];

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asMap = (value) => (isMap(value) ? value : {});
const asOrder = (value) => [
    ...new Set((Array.isArray(value) ? value : []).filter((key) => typeof key === 'string' && key)),
];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One edit. `key` names the row in a map field; `drop` removes the field or row instead of setting it; `ifStill`
 * holds the stored value the edit is only meant to replace; `from`/`to` are an order before and after.
 * @typedef {{field: string, key?: string, value?: *, drop?: boolean, ifStill?: {value: *}, from?: string[],
 *   to?: string[]}} OverlayChange
 */

/**
 * What this tab changed between two copies of its own settings.
 *
 * @param {Object} before - What it held at its last save or read
 * @param {Object} after - What it holds now
 * @param {Object} [options]
 * @param {Iterable<string>} [options.replaced] - Fields set outright (Reset, a layout applied): written whole even
 *   where this tab sees no difference, so nothing another tab put in them is mixed into the arrangement
 * @param {Object|null} [options.fittedSpan] - Widths the panel fitted to its own column count rather than the
 *   player choosing them; such a width only replaces the one it was fitted from
 * @returns {Array<[string, OverlayChange]>} Edits by id, to note in order. An order move has the id `order+`,
 *   which the caller makes unique, since moves add up instead of replacing one another
 */
export function overlayChanges(before, after, { replaced = [], fittedSpan = null } = {}) {
    const outright = new Set(replaced);
    const changes = [];
    const set = (field) =>
        changes.push([
            field,
            has(after, field) ? { field, value: structuredClone(after[field]) } : { field, drop: true },
        ]);

    for (const field of new Set([...Object.keys(before), ...Object.keys(after), ...outright])) {
        if (outright.has(field)) {
            set(field);
        } else if (MAP_FIELDS.includes(field)) {
            const old = asMap(before[field]);
            const now = asMap(after[field]);
            for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
                if (has(old, key) === has(now, key) && same(old[key], now[key])) continue;
                const change = has(now, key)
                    ? { field, key, value: structuredClone(now[key]) }
                    : { field, key, drop: true };
                if (field === 'span' && fittedSpan && fittedSpan[key] === now[key])
                    change.ifStill = { value: old[key] };
                changes.push([`${field}:${key}`, change]);
            }
        } else if (field === 'order') {
            const from = asOrder(before.order);
            const to = asOrder(after.order);
            if (!same(from, to)) changes.push(['order+', { field, from, to }]);
        } else if (GRID_FIELDS.includes(field)) {
            if (GRID_FIELDS.some((name) => !same(before[name], after[name]))) set(field);
        } else if (has(before, field) !== has(after, field) || !same(before[field], after[field])) {
            set(field);
        }
    }
    return changes;
}

/**
 * Put edits into a stored record.
 * @param {Object} stored - The record as it stands; not changed
 * @param {Iterable<OverlayChange>} changes - Oldest first
 * @returns {Object} The record to write
 */
export function applyOverlayChanges(stored, changes) {
    const next = { ...stored };
    for (const change of changes) {
        const { field, key } = change;
        if (change.to) {
            next.order = moveInOrder(next.order, change.from, change.to);
        } else if (key === undefined) {
            if (change.drop) delete next[field];
            else next[field] = structuredClone(change.value);
        } else {
            const map = { ...asMap(next[field]) };
            if (change.ifStill && !same(map[key], change.ifStill.value)) continue;
            if (change.drop) delete map[key];
            else map[key] = structuredClone(change.value);
            next[field] = map;
        }
    }
    return next;
}

/**
 * Make this tab's moves in the stored order.
 *
 * The rows it moved are those outside the longest run both its orders agree on. Each goes right after the row it
 * now follows in this tab's order; the rest, and rows only the store knows, stay where they are. No row is listed
 * twice, and none is lost unless this tab itself took it out.
 *
 * @param {*} stored - The stored order
 * @param {string[]} from - This tab's order before
 * @param {string[]} to - This tab's order after
 * @returns {string[]}
 */
function moveInOrder(stored, from, to) {
    const held = asOrder(stored);
    const known = new Set(held);
    // A row absent from a stored order is drawn after all the listed ones. This tab listed such rows when it read
    // the layout, so they are listed here too: a move past one would otherwise land somewhere else
    const listed = [...held, ...from.filter((key) => !known.has(key))];

    const kept = unmoved(from, to);
    const wanted = new Set(to);
    const old = new Set(from);
    const next = listed.filter((key) => (wanted.has(key) ? kept.has(key) || !old.has(key) : !old.has(key)));
    to.forEach((key, index) => {
        if (kept.has(key)) return;
        const at = next.indexOf(key);
        if (at >= 0) next.splice(at, 1);
        next.splice(index ? next.indexOf(to[index - 1]) + 1 : 0, 0, key);
    });
    return next;
}

/**
 * The most rows that can be said not to have moved: the longest run in the same relative order in both.
 * @param {string[]} from - Order before
 * @param {string[]} to - Order after
 * @returns {Set<string>}
 */
function unmoved(from, to) {
    const place = new Map(from.map((key, index) => [key, index]));
    const shared = to.filter((key) => place.has(key));
    const runs = [];
    let best = -1;
    shared.forEach((key, index) => {
        runs[index] = { length: 1, previous: -1 };
        for (let earlier = 0; earlier < index; earlier++) {
            if (place.get(shared[earlier]) > place.get(key) || runs[earlier].length < runs[index].length) continue;
            runs[index] = { length: runs[earlier].length + 1, previous: earlier };
        }
        if (best < 0 || runs[index].length > runs[best].length) best = index;
    });
    const kept = new Set();
    for (let index = best; index >= 0; index = runs[index].previous) kept.add(shared[index]);
    return kept;
}
