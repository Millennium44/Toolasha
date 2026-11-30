/** @vitest-environment happy-dom */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/dom-observer.js', () => ({ default: {} }));

import { createMutationWatcher } from './dom-observer-helpers.js';
import performanceMonitor from './performance-monitor.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Stands in for a feature registering a watcher: its name must be the row's name, not the helper's */
function featureStartsWatching(target, callback) {
    return createMutationWatcher(target, callback);
}

describe('createMutationWatcher timing', () => {
    let target;
    let unwatch;

    beforeEach(() => {
        performanceMonitor.reset();
        performanceMonitor.enabled = false;
        target = document.createElement('div');
        document.body.appendChild(target);
    });

    afterEach(() => {
        unwatch?.();
        unwatch = null;
        performanceMonitor.enabled = false;
        performanceMonitor.reset();
        target.remove();
    });

    const rows = () => [...performanceMonitor.getAllStats().keys()].filter((name) => name.startsWith('mo:'));

    it('records an mo: row named after the registering function, not the helper', async () => {
        const callback = vi.fn();
        unwatch = featureStartsWatching(target, callback);
        performanceMonitor.enabled = true;

        target.appendChild(document.createElement('span'));
        await flush();

        expect(callback).toHaveBeenCalledTimes(1);
        const [row] = rows();
        expect(rows()).toHaveLength(1);
        expect(row).toMatch(/^mo:featureStartsWatching@\d+$/);
        expect(row).not.toContain('createMutationWatcher');
    });

    it('uses an explicit name when one is given', async () => {
        unwatch = createMutationWatcher(target, () => {}, null, 'MyFeature');
        performanceMonitor.enabled = true;

        target.appendChild(document.createElement('span'));
        await flush();

        expect(rows()).toEqual(['mo:MyFeature']);
    });

    it('records nothing and reads no clock while the monitor is off', async () => {
        const record = vi.spyOn(performanceMonitor, 'record');
        const now = vi.spyOn(performance, 'now');
        const callback = vi.fn();
        unwatch = featureStartsWatching(target, callback);

        target.appendChild(document.createElement('span'));
        await flush();

        expect(callback).toHaveBeenCalledTimes(1);
        expect(record).not.toHaveBeenCalled();
        expect(now).not.toHaveBeenCalled();
        expect(rows()).toEqual([]);
        record.mockRestore();
        now.mockRestore();
    });

    it('does not capture a call site per mutation', async () => {
        const site = vi.spyOn(performanceMonitor, 'registrationSite');
        unwatch = featureStartsWatching(target, () => {});
        performanceMonitor.enabled = true;

        for (let i = 0; i < 3; i++) {
            target.appendChild(document.createElement('span'));
            await flush();
        }

        expect(site).toHaveBeenCalledTimes(1);
        site.mockRestore();
    });

    it('stops recording once unwatched', async () => {
        unwatch = featureStartsWatching(target, () => {});
        performanceMonitor.enabled = true;
        unwatch();
        unwatch = null;

        target.appendChild(document.createElement('span'));
        await flush();

        expect(rows()).toEqual([]);
    });
});
