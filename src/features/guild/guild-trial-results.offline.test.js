/**
 * A trial known only from the guild's finished payload, as after finishing while the client was away: the history
 * cell and its hover say what is stated and leave the rest unknown. The store and results only; the login handler
 * and the archive step are not driven here.
 */

import { describe, expect, test } from 'vitest';

import { parseCurrentTrialsData } from './guild-trials-math.js';
import { recordServerTiers } from './guild-trials-store.js';
import { resultsFromCycle, trialHistoryCell, trialHistoryDetail, trialResultsHistory } from './guild-trial-results.js';
import { NOV2_CURRENT_TRIALS_DATA } from './guild-trial-points.fixture.js';

const WEEK = Date.parse('2026-11-02T00:00:00Z');

/** An archived cycle holding only what a login after the end states, with `points` kept or dropped */
function cycleFromLogin(keepPoints) {
    const read = parseCurrentTrialsData(NOV2_CURRENT_TRIALS_DATA);
    const at = WEEK + 20 * 3_600_000;
    let record = { weekStart: WEEK, tiles: {} };
    for (const [hrid, party] of Object.entries(read.skilling.trials)) {
        const name = hrid.split('/').pop();
        record = recordServerTiers(record, `skilling::${name}`, {
            bankedTier: party.highestTier,
            done: party.done,
            at,
            points: keepPoints ? party.points : null,
            create: { name, kind: 'skilling' },
        });
    }
    return { weekStart: WEEK, archivedAt: at, cycleFrom: at, tiles: record.tiles };
}

describe('a trial known only from the payload', () => {
    const read = parseCurrentTrialsData(NOV2_CURRENT_TRIALS_DATA);
    const [hrid, party] = Object.entries(read.skilling.trials)[0];

    test.each([true, false])('shows its tier, and points only where stated (points: %s)', (keepPoints) => {
        const results = resultsFromCycle(cycleFromLogin(keepPoints));
        const { rows } = trialResultsHistory(results, { now: WEEK + 14 * 86_400_000 });
        const row = rows.find((entry) => entry.name.toLowerCase() === hrid.split('/').pop());

        expect(party.done).toBe(true);
        expect(trialHistoryCell(row.weeks[0])).toBe(`T${party.highestTier}`);
        const detail = trialHistoryDetail(row);
        expect(detail).toContain(keepPoints ? `${party.points.toLocaleString('en-US')} pts` : '— pts');
        expect(detail).not.toMatch(/\b0 pts|\b0%/);
    });
});
