/** @vitest-environment happy-dom */

/**
 * The trailing save of held point samples goes through the feature's timer registry. One that
 * kept the id of every fired timer until teardown held one per minute for as long as the tab
 * stayed open (the leak canary's timers:timeouts).
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import { getTimerRegistryCensus } from '../../utils/timer-registry.js';

const { guildTrials, sampleSaveSignature } = await import('./guild-trials.js');

describe('the held point-samples save', () => {
    afterEach(() => {
        guildTrials._clearPointsHold();
        guildTrials.record = null;
        guildTrials.savedSignature = null;
        guildTrials.lastSampleSaveAt = 0;
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    test('a fired trailing save leaves the timer registry', () => {
        vi.useFakeTimers();
        const persisted = vi.spyOn(guildTrials, '_persistRecord').mockImplementation(() => {});
        guildTrials.record = { tiles: {} };
        guildTrials.savedSignature = sampleSaveSignature(guildTrials.record);
        const before = getTimerRegistryCensus().timeouts;

        // Three minutes of point-only passes: each is held, then saved by the trailing timer
        for (let minute = 0; minute < 3; minute += 1) {
            guildTrials.lastSampleSaveAt = Date.now();
            guildTrials._saveSampled(Date.now() + 1000);
            expect(getTimerRegistryCensus().timeouts).toBe(before + 1);
            vi.advanceTimersByTime(60_000);
            expect(getTimerRegistryCensus().timeouts).toBe(before);
        }
        expect(persisted).toHaveBeenCalledTimes(3);
    });

    test('a held save cleared before it fires leaves nothing behind', () => {
        vi.useFakeTimers();
        const persisted = vi.spyOn(guildTrials, '_persistRecord').mockImplementation(() => {});
        guildTrials.record = { tiles: {} };
        guildTrials.savedSignature = sampleSaveSignature(guildTrials.record);
        const before = getTimerRegistryCensus().timeouts;

        guildTrials.lastSampleSaveAt = Date.now();
        guildTrials._saveSampled(Date.now() + 1000);
        guildTrials._clearPointsHold();
        vi.advanceTimersByTime(60_000);
        expect(getTimerRegistryCensus().timeouts).toBe(before);
        expect(persisted).not.toHaveBeenCalled();
    });
});
