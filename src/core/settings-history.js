/**
 * Settings history: a copy of a character's settings for each day they were loaded, on this device only.
 *
 * `config` hands over the settings it has just loaded, before anything in the page can change them. The first load
 * of a local calendar day keeps a copy; the seven newest days that differ are kept, and a day whose settings are
 * the same as the newest copy only moves that copy's "still held" date. The settings right before an import, Reset
 * to Defaults, a restored backup, a copy from another character, a pressed sync pull and a return to an older copy
 * are kept beside the seven: the last five that were the player's own, and five more that only hold what one of these
 * changes left.
 *
 * Only a load that read everything makes a copy (`storedIds`, see `settingsStorage.readabilityOf`): schema defaults
 * standing in for settings that could not be read, or for a character with nothing stored, never become one.
 *
 * ## Another script on the same database
 *
 * The original script stores its settings under the same key and, on its first load of a character, writes the map
 * back with only the settings it knows. The others then read as defaults here. A load whose stored map lacks many
 * ids a kept copy had stored is that event: against that copy it is never taken for "nothing changed", and it is
 * recorded in `loss` so the player is told once. The event is over once the stored map holds them again.
 *
 * ## The record
 *
 * `toolasha_local_settingsHistory_<character>` in the settings store:
 * `{v, days: [copy], before: [copy], loss?, guard?, replaced?}`, `guard` being the moments of the copies a notice
 * points at, which are not dropped until the player returned to them or closed it. `days` are in the order they were
 * taken (never sorted by date: a clock that was wrong for a day must not make every later copy the oldest). A copy
 * is `{at, day, heldAt?, heldDay?, values: {id: value}, unset: [id]}`, `unset` being the ids the stored map did
 * not hold then, whose value was the default. A `before` copy also has its `kind`, `after` (a fingerprint of the
 * settings the change left; `settle` until the next load finds them) and `left` when it holds what an earlier change
 * left, untouched: those are counted on their own, so neither kind pushes the other out. One kept again for a later
 * change has that change's `usedKind` and `usedAt`, which the player is shown; `at` stays, as it names the copy. The
 * prefix keeps the record out of sync, settings exports and imports, and backups, in every earlier release too; none of
 * them reads it.
 */

import storage from './storage.js';
import { settingsGroups } from './settings-schema.js';

const KEY_PREFIX = 'toolasha_local_settingsHistory_';
const STORE = 'settings';
const VERSION = 1;

/** Days kept, besides one or two a notice points at (`guard`) */
export const MAX_DAYS = 7;

/** Copies from before a change kept: this many of the player's own, and this many of what a change left */
export const MAX_BEFORE = 5;

/** How many more may wait for the change they were kept for to run */
const PROVISIONAL_BEFORE = 2;

/**
 * How many ids a kept copy had stored must be gone from the stored map before another script is taken to have
 * rewritten it. This script never removes a stored id that is still a setting, so any number would do; the original
 * drops over 300.
 */
export const LOSS_THRESHOLD = 20;

/** Rows that store nothing of their own, and the credentials, which no copy ever holds */
const LEFT_OUT_TYPES = new Set(['password', 'button', 'pricingSide', 'customPriceOverrides']);

/**
 * @param {number} at - Epoch ms
 * @returns {string} The local calendar day, `YYYY-MM-DD`
 */
export function localDay(at = Date.now()) {
    const date = new Date(at);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * JSON with object keys sorted, so two equal values compare equal.
 * @param {*} value - Any JSON value
 * @returns {string} Canonical text
 */
export function canonicalValue(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/**
 * A short fingerprint of a set of values.
 * @param {Object} values - Setting id → value
 * @returns {string}
 */
function fingerprint(values) {
    const text = canonicalValue(values);
    let a = 0x811c9dc5;
    let b = 5381;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193);
        b = (Math.imul(b, 33) + code) | 0;
    }
    return `${text.length}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/**
 * The one key of a copy's values that is not a setting id: the ids whose value the player typed (`entry.typed`), so
 * returning to a copy brings the mark back with the value. Absent when there are none, as in every older copy.
 */
const TYPED_KEY = '_typed';

/**
 * Every setting's value, id to value, without credentials and without rows that hold no value.
 * @param {(id: string) => (Object|undefined)} entryOf - A setting's entry in hand
 * @returns {Object} Setting id → value, its own copy
 */
export function valuesOf(entryOf) {
    const values = {};
    const typed = [];
    for (const group of Object.values(settingsGroups)) {
        for (const [id, definition] of Object.entries(group.settings || {})) {
            if (LEFT_OUT_TYPES.has(definition.type)) continue;
            const entry = entryOf(id);
            if (!entry || typeof entry !== 'object') continue;
            const value = Object.hasOwn(entry, 'value') ? entry.value : entry.isTrue;
            if (value === undefined || typeof value === 'function') continue;
            values[id] = value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
            if (entry.typed === true) typed.push(id);
        }
    }
    if (typed.length > 0) values[TYPED_KEY] = typed.sort();
    return values;
}

/** @returns {Object} Setting id → schema default, in the form a load gives it */
function defaultValues() {
    const values = {};
    for (const group of Object.values(settingsGroups)) {
        for (const [id, definition] of Object.entries(group.settings || {})) {
            const boolean = !definition.type || definition.type.startsWith('checkbox');
            values[id] = definition.default ?? (boolean ? false : '');
        }
    }
    return values;
}

/**
 * @param {*} copy - What a record holds in place of a copy
 * @returns {boolean} Whether it is one
 */
function isCopy(copy) {
    return Boolean(
        copy &&
        typeof copy === 'object' &&
        Number.isFinite(copy.at) &&
        copy.values &&
        typeof copy.values === 'object' &&
        !Array.isArray(copy.values)
    );
}

/**
 * A stored record in the shape this build works with. Anything that is not one reads as empty.
 * @param {*} raw - As stored
 * @returns {Object|null} The record, or null for one a newer build wrote, which is left alone
 */
function normalize(raw) {
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    if (Number(record.v) > VERSION) return null;
    const copies = (list) => (Array.isArray(list) ? list.filter(isCopy) : []);
    return { ...record, v: VERSION, days: copies(record.days), before: copies(record.before) };
}

/**
 * The newest days, and the older ones a notice points at.
 * @param {Object[]} days - Oldest first
 * @param {number[]} [guard] - Moments of copies that stay
 * @returns {Object[]}
 */
function trimDays(days, guard = []) {
    return days.filter((copy, index) => index >= days.length - MAX_DAYS || guard.includes(copy.at));
}

/**
 * Drop copies from before a change until few enough of each kind are left, the player's own and those that hold what an
 * earlier change left: first such a one whose values another kept copy holds too, then the oldest. The copy a dropped
 * one came from takes over what followed it, so it is still known what was untouched.
 * @param {Object} record - Whose `before` it is, oldest first
 * @param {number} most - Of each kind
 * @param {Array<number|undefined>} [stay] - Moments of copies that are not dropped
 * @returns {Object[]}
 */
function trimBefore(record, most, stay = []) {
    const kept = record.before.map((copy) => ({ ...copy }));
    const heldTwice = (copy) => {
        const text = canonicalValue(copy.values);
        return [...record.days, ...kept].some((other) => other.at !== copy.at && canonicalValue(other.values) === text);
    };
    for (const left of [true, false]) {
        for (;;) {
            const kind = kept.filter((copy) => Boolean(copy.left) === left);
            const free = kind.filter((copy) => !stay.includes(copy.at));
            if (kind.length <= most || free.length === 0) break;
            const dropped = (left && free.find(heldTwice)) || free[0];
            kept.splice(kept.indexOf(dropped), 1);
            const parent = left && kept.find((copy) => copy.after === fingerprint(dropped.values));
            if (!parent) continue;
            delete parent.after;
            if (dropped.after) parent.after = dropped.after;
            if (dropped.settle) parent.settle = true;
        }
    }
    return kept;
}

/**
 * Show a copy that was there already under the change it was kept for now.
 * @param {Object|null|undefined} copy - Changed in place
 * @param {{reused: boolean, usedKind: string, usedAt: number}} token - From `saveBefore`
 * @returns {void}
 */
function renameReused(copy, token) {
    if (copy && token.reused) Object.assign(copy, { usedKind: token.usedKind, usedAt: token.usedAt });
}

/**
 * Note in a record that the change a copy was kept for has run. See {@link SettingsHistory#commitBefore}.
 * @param {Object} record - Changed in place
 * @param {{at: number}|null} token
 * @param {Object} [options] - As `commitBefore` takes them
 * @returns {boolean} true: the record is to be written
 */
function commitCopy(record, token, { after, replaced = false, returnedTo } = {}) {
    const copy = token && record.before.find((held) => held.at === token.at);
    if (copy) {
        renameReused(copy, token);
        delete copy.after;
        delete copy.settle;
        if (after) copy.after = fingerprint(after);
        else copy.settle = true;
    }
    record.before = trimBefore(record, MAX_BEFORE, [token?.at, returnedTo]);
    if (replaced && record.days.length > 0) record.replaced = true;
    if (returnedTo !== undefined) {
        record.guard = (record.guard ?? []).filter((at) => at !== returnedTo);
        // What another script removed has been dealt with; a later removal is a new event
        if (record.loss) record.loss = { ...record.loss, open: false, shown: true };
    }
    return true;
}

/**
 * Whether a copy still describes these values. A setting the copy does not hold counts as its default (a setting
 * an update added is no change), and one that no longer exists is not compared.
 * @param {Object} copy
 * @param {Object} values - Setting id → value
 * @returns {boolean}
 */
function stillHolds(copy, values) {
    const defaults = defaultValues();
    // Marks all cleared since is a change too, and the loop below only sees what `values` holds
    if (Object.hasOwn(copy.values, TYPED_KEY) && !Object.hasOwn(values, TYPED_KEY)) return false;
    return Object.entries(values).every(([id, value]) => {
        const then = Object.hasOwn(copy.values, id) ? copy.values[id] : defaults[id];
        return canonicalValue(then) === canonicalValue(value);
    });
}

/**
 * What the stored map lost against a copy.
 * @param {Object|undefined} copy - A day's copy
 * @param {Object} values - The values just loaded
 * @param {string[]|null} storedIds - The ids the stored map held; null to skip the check
 * @returns {{gone: number, changed: number}} Settings no longer stored that the copy had stored, and how many of
 *   them now read differently
 */
function lostAgainst(copy, values, storedIds) {
    if (!copy || !storedIds) return { gone: 0, changed: 0 };
    const stored = new Set(storedIds);
    const unset = new Set(Array.isArray(copy.unset) ? copy.unset : []);
    const gone = Object.keys(copy.values).filter(
        (id) => Object.hasOwn(values, id) && !unset.has(id) && !stored.has(id)
    );
    const changed = gone.filter((id) => canonicalValue(copy.values[id]) !== canonicalValue(values[id]));
    return { gone: gone.length, changed: changed.length };
}

class SettingsHistory {
    constructor() {
        /** The day each character's copy was last asked for in this page */
        this._notedDay = new Map();
        this._lossListeners = new Set();
        /** The newest record-writing work, for a caller that needs its outcome */
        this._pending = Promise.resolve(null);
        /** On the instance, which is all another bundle gets of this module */
        this.valuesOf = valuesOf;
        this.canonicalValue = canonicalValue;
    }

    /**
     * @param {string|number} characterId
     * @returns {string} The record's key in the settings store
     */
    keyFor(characterId) {
        return `${KEY_PREFIX}${characterId}`;
    }

    /**
     * Whether today's copy was already asked for in this page.
     * @param {string|number} characterId
     * @returns {boolean}
     */
    isDayNoted(characterId) {
        return this._notedDay.get(String(characterId)) === localDay();
    }

    /**
     * Settings were just read whole for a character. Keeps today's copy when there is none yet, and notices a stored
     * map another script cut down. The values are taken now; the write is not waited for and never throws.
     * @param {string|number} characterId
     * @param {Object} settingsMap - config's map
     * @param {string[]} storedIds - The ids the stored map held
     * @returns {void}
     */
    noteLoad(characterId, settingsMap, storedIds) {
        this._note(characterId, async (keep) => keep(settingsMap, storedIds, true));
    }

    /**
     * The first change of a new day is about to be made in a page left open past midnight: keep what is stored, which
     * another tab may have changed since this one loaded.
     * @param {string|number} characterId
     * @param {Promise<{map: Object, storedIds: string[]|null}|null>} reading - The stored settings, asked for before
     *   the change; null when they could not be read, and then nothing is kept
     * @returns {void}
     */
    noteNewDay(characterId, reading) {
        this._note(characterId, async (keep) => {
            const now = await reading;
            if (now?.storedIds) return keep(now.map, now.storedIds, false);
            this._notedDay.delete(String(characterId));
            return null;
        });
    }

    /**
     * @param {string|number} characterId
     * @param {(keep: (settingsMap: Object, storedIds: string[], loaded: boolean) => Promise<Object|null>) =>
     *   Promise<Object|null>} work - Calls `keep` with the settings, `loaded` when a page load read them
     * @returns {void}
     * @private
     */
    _note(characterId, work) {
        if (!characterId || typeof storage.update !== 'function') return;
        const at = Date.now();
        const day = localDay(at);
        this._notedDay.set(String(characterId), day);
        const keep = (settingsMap, storedIds, loaded) => {
            const values = valuesOf((id) => settingsMap[id]);
            const stored = new Set(storedIds);
            const unset = Object.keys(values).filter((id) => !stored.has(id));
            return this._keepDay(characterId, { at, day, values, unset }, loaded ? storedIds : null);
        };
        const run = async () => {
            try {
                return await work(keep);
            } catch (error) {
                this._notedDay.delete(String(characterId));
                console.error('[SettingsHistory] Copying the settings failed:', error);
                return null;
            }
        };
        this._pending = run();
    }

    /**
     * Fold one day's values into the record, in one transaction, so two tabs cannot both add a copy.
     * @param {string|number} characterId
     * @param {Object} copy - The copy to keep if the day has none
     * @param {string[]|null} storedIds
     * @returns {Promise<Object|null>} The loss the player has not been told of, if any
     * @private
     */
    async _keepDay(characterId, copy, storedIds) {
        const key = this.keyFor(characterId);
        try {
            const outcome = await storage.update(
                key,
                (raw) => {
                    const record = normalize(storage.parseJSON(raw ?? null, key, null));
                    if (!record) return undefined;
                    const newest = record.days.at(-1);
                    // The newest copy that still has them: the newest of all may be the cut-down map itself
                    const full = record.days.findLast(
                        (held) => lostAgainst(held, copy.values, storedIds).gone >= LOSS_THRESHOLD
                    );
                    const reduced = full !== undefined;
                    const { changed } = lostAgainst(full, copy.values, storedIds);
                    let dirty = false;
                    if (reduced && !record.loss?.open) {
                        // Told only when something reads differently now, and never for a map this script put there
                        const shown = record.replaced === true || changed === 0;
                        record.loss = { open: true, at: copy.at, count: changed, copyAt: full.at, shown };
                        // The first one not dealt with yet may hold more than this one, so both stay
                        if (!shown) record.guard = [...new Set([...(record.guard ?? []).slice(0, 1), full.at])];
                        dirty = true;
                    } else if (!reduced && storedIds && record.loss?.open) {
                        record.loss = { ...record.loss, open: false };
                        dirty = true;
                    }
                    if (storedIds && record.replaced) {
                        delete record.replaced;
                        dirty = true;
                    }
                    for (const held of storedIds ? record.before : []) {
                        if (!held.settle) continue;
                        delete held.settle;
                        held.after = fingerprint(copy.values);
                        dirty = true;
                    }
                    if (!record.days.some((held) => held.day === copy.day || held.heldDay === copy.day)) {
                        if (newest && full !== newest && stillHolds(newest, copy.values)) {
                            record.days[record.days.length - 1] = {
                                ...newest,
                                heldAt: copy.at,
                                heldDay: copy.day,
                                values: { ...newest.values, ...copy.values },
                                unset: copy.unset,
                            };
                        } else {
                            record.days = trimDays([...record.days, copy], record.guard);
                        }
                        dirty = true;
                    }
                    return dirty ? record : undefined;
                },
                STORE
            );
            if (!outcome) {
                this._notedDay.delete(String(characterId));
                // A plain read is what lists a record the browser lost part of as damaged, so the player hears of it
                await storage.tryGet?.(key, STORE);
                return null;
            }
            const loss = this._untold(outcome.value);
            if (loss) for (const listener of this._lossListeners) this._tell(listener, characterId, loss);
            return loss;
        } catch (error) {
            this._notedDay.delete(String(characterId));
            console.error('[SettingsHistory] Keeping a copy of the settings failed:', error);
            return null;
        }
    }

    /**
     * @param {*} raw - A stored record
     * @returns {Object|null} Its loss, when the player has not been told of it
     * @private
     */
    _untold(raw) {
        const record = normalize(raw);
        const loss = record?.loss;
        return loss && !loss.shown && record.days.some((copy) => copy.at === loss.copyAt) ? loss : null;
    }

    /**
     * @param {Function} listener
     * @param {string|number} characterId
     * @param {Object} loss
     * @returns {void}
     * @private
     */
    _tell(listener, characterId, loss) {
        try {
            listener(characterId, loss);
        } catch (error) {
            console.error('[SettingsHistory] Loss listener failed:', error);
        }
    }

    /**
     * Wait for the copy asked for last.
     * @returns {Promise<Object|null>} The loss it found that the player has not been told of, or null
     */
    settled() {
        return this._pending;
    }

    /**
     * Hear of settings another script removed, those found before this call included.
     * @param {(characterId: string|number, loss: {count: number, copyAt: number, at: number}) => void} listener
     * @param {string|number} [characterId] - The character in session, whose record is looked at now
     * @returns {() => void} Unsubscribe
     */
    onLoss(listener, characterId) {
        this._lossListeners.add(listener);
        if (characterId) {
            (async () => {
                const probed = await storage.tryGet?.(this.keyFor(characterId), STORE);
                const loss = probed?.found ? this._untold(probed.value) : null;
                if (loss && this._lossListeners.has(listener)) this._tell(listener, characterId, loss);
            })().catch((error) => console.error('[SettingsHistory] Reading the history failed:', error));
        }
        return () => this._lossListeners.delete(listener);
    }

    /**
     * Take the right to tell the player of a loss. Only the caller that gets true says it.
     * @param {string|number} characterId
     * @param {{at: number}} loss
     * @returns {Promise<boolean>}
     */
    async claimLoss(characterId, loss) {
        const outcome = await storage.update(
            this.keyFor(characterId),
            (raw) => {
                const record = normalize(raw);
                if (!record?.loss || record.loss.at !== loss.at || record.loss.shown) return undefined;
                return { ...record, loss: { ...record.loss, shown: true } };
            },
            STORE
        );
        return outcome?.written === true;
    }

    /**
     * The player closed the notice of a loss: the copy it pointed at is kept no longer than any other.
     * @param {string|number} characterId
     * @param {{copyAt: number}} loss
     * @returns {Promise<void>}
     */
    async dismissLoss(characterId, loss) {
        await this._change(characterId, (record) => {
            if (!record.guard?.includes(loss.copyAt)) return false;
            record.guard = record.guard.filter((at) => at !== loss.copyAt);
            return true;
        });
    }

    /**
     * Change a record in one transaction.
     * @param {string|number} characterId
     * @param {(record: Object) => boolean} change - Changes the record in place; false writes nothing
     * @returns {Promise<boolean>} Whether the record is as asked; false when it could not be read or written, or a
     *   newer build wrote it
     * @private
     */
    async _change(characterId, change) {
        if (!characterId || typeof storage.update !== 'function') return false;
        const key = this.keyFor(characterId);
        let usable = false;
        try {
            const outcome = await storage.update(
                key,
                (raw) => {
                    const record = normalize(storage.parseJSON(raw ?? null, key, null));
                    usable = record !== null;
                    return record && change(record) ? record : undefined;
                },
                STORE
            );
            return Boolean(outcome) && usable;
        } catch (error) {
            console.error('[SettingsHistory] Changing the history failed:', error);
            return false;
        }
    }

    /**
     * Keep the settings as they are right before something replaces them.
     *
     * The copy is provisional until {@link commitBefore}: it takes no other copy's place yet, and one whose change
     * never ran is taken out again with {@link settleBefore}. Settings some kept copy already holds are not kept twice.
     * @param {string|number} characterId
     * @param {'import'|'reset'|'restore'|'backup'|'copy'|'pull'} kind
     * @param {Object} values - From {@link valuesOf}
     * @returns {Promise<{at: number, reused: boolean, usedKind?: string, usedAt?: number}|null>} The copy, for the two calls above; null when no way back
     *   is stored, and the caller must not go on without one unasked
     */
    async saveBefore(characterId, kind, values) {
        const now = fingerprint(values);
        let token = null;
        const kept = await this._change(characterId, (record) => {
            const index = record.before.findIndex((copy) => fingerprint(copy.values) === now);
            if (index >= 0) {
                const [same] = record.before.splice(index, 1);
                token = { at: same.at, reused: true, usedKind: kind, usedAt: Date.now() };
                // Needed now, so it is the last to go
                record.before.push(same);
                return index < record.before.length - 1;
            }
            // The moment names the copy, so two made in one millisecond must not share it
            const at = Math.max(Date.now(), ...record.before.map((copy) => copy.at + 1));
            const copy = { kind, at, day: localDay(at), values, unset: [] };
            if (record.before.some((held) => held.after === now)) copy.left = true;
            token = { at, reused: false };
            record.before = trimBefore(record, MAX_BEFORE + PROVISIONAL_BEFORE - 1).concat(copy);
            return true;
        });
        // One held already is there whether or not it could be moved
        return kept || token?.reused ? token : null;
    }

    /**
     * Whether a copy holds a setting's value as typed by the player.
     * @param {{values: Object}} copy
     * @param {string} id - Setting id
     * @returns {boolean|undefined} Undefined when the copy does not say, and the setting's own mark stays
     */
    typedIn(copy, id) {
        const marked = copy.values[TYPED_KEY];
        if (marked) return marked.includes(id);
        // A copy from a build with no marks holds no Pro switch either. There the former default stood for an
        // untouched field, so the current one in it was typed
        if (Object.hasOwn(copy.values, 'enhanceSim_proCustom')) return undefined;
        for (const group of Object.values(settingsGroups)) {
            const definition = group.settings[id];
            if (!definition?.formerDefaults) continue;
            return canonicalValue(copy.values[id]) === canonicalValue(definition.default) ? true : undefined;
        }
        return undefined;
    }

    /**
     * The change a before-copy was kept for has run.
     * @param {string|number} characterId
     * @param {{at: number}|null} token - From {@link saveBefore}; null when none was kept
     * @param {Object} [options]
     * @param {Object} [options.after] - The values it left; without it, those the next load finds
     * @param {boolean} [options.replaced] - The stored map was replaced whole from elsewhere (a file, a backup,
     *   another character): settings it lacks were not removed by another script. Counts for the next load only
     * @param {number} [options.returnedTo] - The moment of the copy the player went back to
     * @returns {Promise<boolean>}
     */
    commitBefore(characterId, token, options) {
        return this._change(characterId, (record) => commitCopy(record, token, options));
    }

    /**
     * The change a before-copy was kept for did not run, or is not known to have. The copy is taken out only when the
     * settings it holds were read and are still what is stored; otherwise it stays as if the change had run.
     * @param {string|number} characterId
     * @param {{at: number, reused: boolean}|null} token - From {@link saveBefore}
     * @param {Object|null} now - The values stored now (`config.storedValuesOf`); null when they could not be read
     * @param {Object} [options]
     * @param {boolean} [options.unsure] - A write of the change may still land, whatever is stored now
     * @param {boolean} [options.replaced] - As for {@link commitBefore}, when the stored values did change
     * @param {Object} [options.after] - As for {@link commitBefore}
     * @returns {Promise<void>}
     */
    async settleBefore(characterId, token, now, { unsure = false, replaced = false, after } = {}) {
        if (!token) return;
        await this._change(characterId, (record) => {
            const copy = record.before.find((held) => held.at === token.at);
            const same = copy && now && canonicalValue(copy.values) === canonicalValue(now);
            if (!same) return commitCopy(record, token, { after, replaced: replaced && Boolean(now) });
            if (unsure) {
                // No other copy makes room for one that may turn out to hold nothing new
                renameReused(copy, token);
                delete copy.after;
                copy.settle = true;
                return true;
            }
            if (token.reused) return false;
            record.before = record.before.filter((held) => held !== copy);
            return true;
        });
    }

    /**
     * A character's copies, newest first.
     * @param {string|number} characterId
     * @returns {Promise<{readable: boolean, days: Object[], before: Array<{kind: string, at: number, copy: Object}>}>}
     *   `kind` and `at` say the last change a copy was kept for; `readable` false when the record could not be read or a newer build wrote it
     */
    async read(characterId) {
        const none = { readable: false, days: [], before: [] };
        const key = this.keyFor(characterId);
        const probed = await storage.tryGet(key, STORE);
        if (!probed) return none;
        const record = normalize(probed.found ? storage.parseJSON(probed.value, key, null) : null);
        if (!record) return none;
        const before = record.before
            .map((copy) => ({ kind: copy.usedKind ?? copy.kind, at: copy.usedAt ?? copy.at, copy }))
            .reverse();
        return { readable: true, days: [...record.days].reverse(), before };
    }
}

const settingsHistory = new SettingsHistory();

// The settings dialog ships in another bundle, which sees only this object
settingsHistory.typedKey = TYPED_KEY;

export default settingsHistory;
