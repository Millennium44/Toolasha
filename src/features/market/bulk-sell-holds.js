/**
 * Bulk Sell holds
 *
 * A claim on inventory that keeps items out of the bulk sell queue.
 *
 * Deliberately ignorant of why anything is held. Stock waiting to be relisted,
 * a crafting reserve, something promised to a guildmate — the assistant only
 * needs the keys, so no reason has to be modelled here, and a caller with a
 * reason of its own need not live in this repository to use it.
 *
 * Kept apart from the assistant itself because that module reaches for the DOM
 * as it loads, which puts it out of reach of a test.
 */

/**
 * The key an inventory stack is held by: bare hrid for an unenhanced item,
 * `hrid+level` once it carries an enhancement. The same convention the custom
 * inventory tabs use, so a hold list and a tab list can be written alike.
 * @param {string} itemHrid - Item
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {string}
 */
export function holdKey(itemHrid, enhancementLevel = 0) {
    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    return level > 0 ? `${itemHrid}+${level}` : String(itemHrid);
}

/**
 * How many copies one provider entry holds: the whole item unless it names a usable number.
 * @param {string|{key: string, units: number}} entry - What the provider gave
 * @returns {{key: string, units: number}|null} `units` is Infinity for the whole item; null when nothing is held
 */
function readHold(entry) {
    if (typeof entry === 'string') return entry ? { key: entry, units: Infinity } : null;
    const { key, units } = entry || {};
    if (typeof key !== 'string' || !key) return null;
    if (!Number.isFinite(units) || units < 0) return { key, units: Infinity };
    return units > 0 ? { key, units: Math.ceil(units) } : null;
}

/**
 * Gather what the registered providers want held back.
 *
 * An entry is a key (the whole item) or `{ key, units }` (that many copies). A number that is missing, negative
 * or not finite means the whole item, and 0 holds nothing. Numbers for one key add up, and any claim on the
 * whole item wins over them.
 *
 * A provider that throws is skipped rather than allowed to take the sell queue
 * with it. Failing to hold something back is bad; being unable to sell at all
 * because someone else's hold list is broken is worse — so the error is
 * reported and those items are offered for sale as they were before the
 * provider existed.
 *
 * @param {Map<string, Function>} providers - name -> () => iterable of keys or `{ key, units }`
 * @param {Function} [onError] - Called with (name, error)
 * @returns {{whole: Set<string>, units: Map<string, number>}} Keys held whole, and copies held of other keys
 */
export function collectHolds(providers, onError) {
    const whole = new Set();
    const units = new Map();
    for (const [name, provide] of providers) {
        try {
            for (const entry of provide() || []) {
                const hold = readHold(entry);
                if (!hold) continue;
                if (hold.units === Infinity) whole.add(hold.key);
                else units.set(hold.key, (units.get(hold.key) || 0) + hold.units);
            }
        } catch (error) {
            onError?.(name, error);
        }
    }
    for (const key of whole) units.delete(key);
    return { whole, units };
}

/**
 * Every key something is held of, whole or in part.
 * @param {Map<string, Function>} providers - As for `collectHolds`
 * @param {Function} [onError] - Called with (name, error)
 * @returns {Set<string>}
 */
export function collectHeldKeys(providers, onError) {
    const { whole, units } = collectHolds(providers, onError);
    return new Set([...whole, ...units.keys()]);
}

/**
 * One saved loadout's gear, both ways a copy of it is told: at the levels it was saved with, and at the levels it
 * would actually wear ("highest owned" wears the best copy there is now).
 * @param {Object} store - The loadout snapshot store
 * @param {Object} snapshot - One of its snapshots
 * @returns {{saved: Array<Object>, resolved: Array<Object>}} Pieces with `itemHrid` and `enhancementLevel`
 */
export function loadoutGear(store, snapshot) {
    const filled = (pieces) => (pieces || []).filter((piece) => piece?.itemHrid);
    return {
        saved: filled(snapshot?.equipment),
        resolved: filled(store.resolveEquipment ? store.resolveEquipment(snapshot) : snapshot?.equipment),
    };
}
