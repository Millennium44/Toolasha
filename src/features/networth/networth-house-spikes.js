/**
 * Readings in which the house alone was valued far too high.
 *
 * A house room is never sold and never loses a level, so a house value that jumps and is back within hours was a
 * price fault and not play. (On 2026-12-30 one 900 billion offer for Blueberry Cake took a house of 1.12 billion to
 * 2.4 and then 12.5 billion for two hours, and made that the All-Time High.) Such a reading is read with the house at
 * what it was just before, and its totals lower by the same difference.
 *
 * Worked out whenever the history is read, never written: the stored points stay as they were recorded, so nothing can
 * be lost, a copy pulled from another device needs no repair, and a build without this reads the same record.
 */

/** A house this many times what it was before and after is a fault... */
const HOUSE_SPIKE_FACTOR = 1.5;
/** ...when it comes back to within this many times what it was... */
const HOUSE_BACK_FACTOR = 1.2;
/** ...within this long */
const HOUSE_SPIKE_MAX_MS = 12 * 60 * 60 * 1000;
/** Readings looked at on each side, so a real one between two faulty low ones is not taken for the fault */
const NEIGHBORS = 5;

/** The middle house value (the higher of two middles) of the readings around a run, the run itself left out */
function typicalHouse(history, from, to) {
    const around = [...history.slice(Math.max(0, from - NEIGHBORS), from), ...history.slice(to, to + NEIGHBORS)];
    const values = around
        .map((point) => point?.house)
        .filter((house) => house > 0)
        .sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
}

/**
 * The history with the house of such readings put back.
 *
 * Left alone, whatever its house: a reading a setting change explains (a marker on it or on the one after), the newest
 * one (nothing shows yet that it comes back), a rise that stays or comes back slower, and one whose total did not rise
 * with it, which is a room taken out of or put back into the exclusions.
 * @param {Array<Object>} history - Readings, oldest first; not changed
 * @returns {Array<Object>} The same array when nothing is corrected
 */
export function withoutHouseSpikes(history) {
    let out = history;
    let i = 1;
    while (i < history.length - 1) {
        const before = out[i - 1];
        const floor = before?.house * HOUSE_SPIKE_FACTOR;
        let end = i;
        let lowest = Infinity;
        while (
            before?.house > 0 &&
            history[end]?.house >= floor &&
            !history[end].marker &&
            history[end].t - history[i].t <= HOUSE_SPIKE_MAX_MS
        ) {
            lowest = Math.min(lowest, history[end].house);
            end += 1;
        }
        const after = history[end];
        const spike =
            end > i &&
            after?.house > 0 &&
            !after.marker &&
            after.t - history[i].t <= HOUSE_SPIKE_MAX_MS &&
            Math.max(after.house, before.house) <= Math.min(after.house, before.house) * HOUSE_BACK_FACTOR &&
            lowest >= Math.max(after.house, typicalHouse(history, i, end)) * HOUSE_SPIKE_FACTOR &&
            history.slice(i, end).every((point) => {
                const half = (point.house - before.house) / 2;
                return point.total - before.total >= half && point.total - after.total >= half;
            });
        if (!spike) {
            i += 1;
            continue;
        }
        if (out === history) out = [...history];
        for (; i < end; i += 1) {
            const over = history[i].house - before.house;
            out[i] = { ...history[i], house: before.house, total: history[i].total - over };
            if (Number.isFinite(history[i].nonExcluded)) out[i].nonExcluded = history[i].nonExcluded - over;
        }
    }
    return out;
}
