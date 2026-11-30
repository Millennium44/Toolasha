/** @vitest-environment happy-dom */
/**
 * What the shared DOM observer reports to the performance monitor: one cheap aggregate row while measuring,
 * per-handler rows only on request.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import domObserver from './dom-observer.js';
import performanceMonitor from '../utils/performance-monitor.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const domRows = () => [...performanceMonitor.getAllStats().keys()].filter((name) => name.startsWith('dom:')).sort();

const insert = async () => {
    const el = document.createElement('div');
    el.className = 'Timed_x';
    document.body.appendChild(el);
    await flush();
};

describe('DOM observer timing rows', () => {
    let unregister;

    beforeEach(() => {
        document.body.innerHTML = '';
        performanceMonitor.reset();
        performanceMonitor.enabled = false;
        performanceMonitor.domHandlerTiming = false;
        unregister = domObserver.onClass('TimedFeature', 'Timed_', () => {});
        domObserver.start();
    });

    afterEach(() => {
        unregister();
        domObserver.stop();
        performanceMonitor.enabled = false;
        performanceMonitor.domHandlerTiming = false;
        performanceMonitor.reset();
    });

    test('enabled alone gives the aggregate row and no per-handler row', async () => {
        performanceMonitor.enabled = true;
        await insert();

        expect(domRows()).toEqual(['dom:(all handlers)']);
    });

    test('per-handler timing is a separate opt-in that replaces the aggregate', async () => {
        performanceMonitor.enabled = true;
        performanceMonitor.domHandlerTiming = true;
        await insert();

        expect(domRows()).toEqual(['dom:TimedFeature']);
    });

    test('the opt-in alone does nothing while the monitor is off', async () => {
        performanceMonitor.domHandlerTiming = true;
        const now = vi.spyOn(performance, 'now');
        await insert();

        expect(now).not.toHaveBeenCalled();
        expect(domRows()).toEqual([]);
        now.mockRestore();
    });

    test('a debounced handler is one shared row unless per-handler timing is on', async () => {
        unregister();
        unregister = domObserver.onClass('SlowFeature', 'Timed_', () => {}, { debounce: true, debounceDelay: 1 });
        performanceMonitor.enabled = true;
        await insert();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(domRows()).toContain('dom:(debounced handlers)');
        expect(domRows()).not.toContain('dom:SlowFeature');

        performanceMonitor.reset();
        performanceMonitor.domHandlerTiming = true;
        await insert();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(domRows()).toContain('dom:SlowFeature');
        expect(domRows()).not.toContain('dom:(debounced handlers)');
    });

    test('a handler that throws still gets its time recorded', async () => {
        unregister();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        unregister = domObserver.register('Thrower', () => {
            throw new Error('boom');
        });
        performanceMonitor.enabled = true;
        await insert();

        expect(domRows()).toEqual(['dom:(all handlers)']);
        error.mockRestore();
    });
});
