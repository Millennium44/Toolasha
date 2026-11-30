/** @vitest-environment happy-dom */
/**
 * `touchesSelector` and the `filter` option of `register`: a handler with a filter runs only for the
 * observer batches its filter accepts.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import domObserver from './dom-observer.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const SEL = '.Watched_x';

const make = (className, parent = document.body) => {
    const el = document.createElement('div');
    el.className = className;
    parent.appendChild(el);
    return el;
};

describe('touchesSelector', () => {
    const batch = (record) => [{ addedNodes: [], removedNodes: [], target: document.body, ...record }];

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    test('an added node that matches, contains a match, or sits inside one', () => {
        const direct = make('Watched_x');
        const wrapper = document.createElement('div');
        wrapper.innerHTML = '<p><span class="Watched_x"></span></p>';
        const inside = make('plain', direct);

        expect(domObserver.touchesSelector(batch({ addedNodes: [direct] }), SEL)).toBe(true);
        expect(domObserver.touchesSelector(batch({ addedNodes: [wrapper] }), SEL)).toBe(true);
        expect(domObserver.touchesSelector(batch({ addedNodes: [inside] }), SEL)).toBe(true);
    });

    test('a removed node that matched, contained a match, or left a matching parent', () => {
        const gone = document.createElement('div');
        gone.className = 'Watched_x';
        const goneWrapper = document.createElement('div');
        goneWrapper.innerHTML = '<span class="Watched_x"></span>';
        const parent = make('Watched_x');
        const orphan = document.createElement('div');

        expect(domObserver.touchesSelector(batch({ removedNodes: [gone] }), SEL)).toBe(true);
        expect(domObserver.touchesSelector(batch({ removedNodes: [goneWrapper] }), SEL)).toBe(true);
        expect(domObserver.touchesSelector(batch({ removedNodes: [orphan], target: parent }), SEL)).toBe(true);
    });

    test('unrelated nodes, text nodes and an empty batch do not touch it', () => {
        const other = make('Other_y');
        const text = document.createTextNode('hi');

        expect(domObserver.touchesSelector(batch({ addedNodes: [other, text] }), SEL)).toBe(false);
        expect(domObserver.touchesSelector(batch({ removedNodes: [other], target: document.body }), SEL)).toBe(false);
        expect(domObserver.touchesSelector([], SEL)).toBe(false);
    });

    test('a change inside a match counts, whether or not it added or removed a node', () => {
        const parent = make('Watched_x');
        const child = make('plain', parent);

        // An attribute change: no nodes at all, only a target that sits under the match
        expect(domObserver.touchesSelector(batch({ target: child }), SEL)).toBe(true);
        expect(domObserver.touchesSelector(batch({ target: document.body }), SEL)).toBe(false);
    });

    test('any one record in a mixed batch is enough', () => {
        const other = make('Other_y');
        const hit = make('Watched_x');
        const records = [
            { addedNodes: [other], removedNodes: [], target: document.body },
            { addedNodes: [hit], removedNodes: [], target: document.body },
        ];

        expect(domObserver.touchesSelector(records, SEL)).toBe(true);
    });
});

describe('register filter', () => {
    let unregister = [];

    beforeEach(() => {
        document.body.innerHTML = '';
        domObserver.start();
    });

    afterEach(() => {
        unregister.forEach((fn) => fn());
        unregister = [];
        domObserver.stop();
        domObserver.handlers = [];
    });

    const watch = (name, options) => {
        const callback = vi.fn();
        unregister.push(domObserver.register(name, callback, options));
        return callback;
    };

    test('a filtered handler skips a batch the filter refuses and runs for one it accepts', async () => {
        const filtered = watch('Filtered', { filter: (mutations) => domObserver.touchesSelector(mutations, SEL) });
        const unfiltered = watch('Unfiltered', {});

        make('Other_y');
        await flush();
        expect(filtered).not.toHaveBeenCalled();
        expect(unfiltered).toHaveBeenCalledTimes(1);

        make('Watched_x');
        await flush();
        expect(filtered).toHaveBeenCalledTimes(1);
        expect(unfiltered).toHaveBeenCalledTimes(2);
    });

    test('accepting on a nested match: an unrelated wrapper holding the watched node', async () => {
        const filtered = watch('Filtered', { filter: (mutations) => domObserver.touchesSelector(mutations, SEL) });

        const wrapper = document.createElement('div');
        wrapper.className = 'Other_y';
        wrapper.innerHTML = '<p><span class="Watched_x"></span></p>';
        document.body.appendChild(wrapper);
        await flush();

        expect(filtered).toHaveBeenCalledTimes(1);
    });

    test('a removal accepted by the filter wakes the handler for the batch added nodes', async () => {
        const watched = make('Watched_x');
        await flush();
        const filtered = watch('Filtered', { filter: (mutations) => domObserver.touchesSelector(mutations, SEL) });

        watched.remove();
        make('Other_y');
        await flush();

        expect(filtered).toHaveBeenCalledTimes(1);
    });

    test('the filter is asked once per batch, not once per node', async () => {
        const filter = vi.fn(() => true);
        const filtered = watch('Filtered', { filter });

        make('a');
        make('b');
        make('c');
        await flush();

        expect(filter).toHaveBeenCalledTimes(1);
        expect(filtered).toHaveBeenCalledTimes(3);
    });

    test('a filter that throws leaves its handler running', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const filtered = watch('Filtered', {
            filter: () => {
                throw new Error('boom');
            },
        });

        make('a');
        await flush();

        expect(filtered).toHaveBeenCalledTimes(1);
        error.mockRestore();
    });

    test('a refused batch does not leak into the next one, and unregistering clears the filter count', async () => {
        const filtered = watch('Filtered', { filter: (mutations) => domObserver.touchesSelector(mutations, SEL) });

        make('Other_y');
        await flush();
        expect(domObserver._rejected).toBe(null);
        expect(domObserver._filterCount).toBe(1);

        unregister.pop()();
        expect(domObserver._filterCount).toBe(0);

        make('Watched_x');
        await flush();
        expect(filtered).not.toHaveBeenCalled();
    });

    test('a filtered debounced handler is not scheduled for a refused batch', async () => {
        vi.useFakeTimers();
        try {
            const filtered = watch('Debounced', {
                debounce: true,
                debounceDelay: 5,
                filter: (mutations) => domObserver.touchesSelector(mutations, SEL),
            });
            make('Other_y');
            await vi.advanceTimersByTimeAsync(50);
            expect(filtered).not.toHaveBeenCalled();
            expect(domObserver.debounceTimers.size).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
