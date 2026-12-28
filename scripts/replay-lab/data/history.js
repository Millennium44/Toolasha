/**
 * Stored records that only days of play would make, as `{store, key, value}` rows to write before the script starts.
 * Today that is net worth history alone, in the shape features/networth/networth-history.js stores it: one array a
 * UTC month under `networthSeries_<characterId>_<YYYY-MM>`. Settings and the what's-new record are the live page's.
 */
import { assertSize, CHARACTER_ID, DAY_MS, SCENE_NOW } from './scene.js';

const HOUR_MS = 60 * 60 * 1000;

/** Daily readings up to two days ago, then hourly, oldest first */
function points(size) {
    const huge = size === 'huge';
    const days = huge ? 999 : 30;
    const times = [];
    for (let day = days; day > 2; day--) times.push(SCENE_NOW - day * DAY_MS);
    for (let hour = 48; hour > 0; hour--) times.push(SCENE_NOW - hour * HOUR_MS);
    return times.map((t, i) => {
        // `huge` falls from 2x10^13 to 10^13, a loss as big as the coins; no step is near the 100x the chart drops
        const total = huge
            ? Math.round(2e13 - (1e13 * i) / (times.length - 1))
            : 500_000_000 + i * 1_000_000 + (i % 3) * 250_000;
        const part = (share) => Math.round(total * share);
        return {
            t,
            total,
            nonExcluded: total,
            gold: part(0.1),
            inventory: part(0.3),
            equipment: part(0.2),
            listings: part(0.05),
            house: part(0.25),
            abilities: part(0.1),
        };
    });
}

/**
 * @param {string} size - One of SIZES
 * @returns {Array<{store: string, key: string, value: *}>} Values exactly as stored (objects, not JSON text)
 */
export function seeds(size) {
    assertSize(size);
    if (size === 'empty') return [];
    const months = new Map();
    for (const point of points(size)) {
        const month = new Date(point.t).toISOString().slice(0, 7);
        if (!months.has(month)) months.set(month, []);
        months.get(month).push(point);
    }
    return [...months].map(([month, value]) => ({
        store: 'networthHistory',
        key: `networthSeries_${CHARACTER_ID}_${month}`,
        value,
    }));
}
