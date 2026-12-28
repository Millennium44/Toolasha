/** @vitest-environment happy-dom */

import { describe, test, expect, vi } from 'vitest';
import { RunQueueView } from './run-queue-view.js';

function view(entries, over = {}) {
    const root = document.createElement('div');
    const addButton = document.createElement('button');
    const handlers = { onRun: vi.fn(), onStop: vi.fn(), onClear: vi.fn(), onRemove: vi.fn(), onOpen: vi.fn() };
    const queue = { entries, active: false, blocked: '', ...over };
    new RunQueueView({
        root,
        addButton,
        queue,
        isKept: (id) => id === 7,
        pushedOut: () => 0,
        addRefusal: () => '',
        ...handlers,
    });
    return { root, handlers };
}

const entry = (number, status, over = {}) => ({ number, status, text: '<b>Zone</b>', percent: 0, ...over });

describe('RunQueueView', () => {
    test('is hidden while the queue is empty', () => {
        expect(view([]).root.style.display).toBe('none');
    });

    test('offers Open for a kept result and remove for every entry not running', () => {
        const { root, handlers } = view([
            entry(1, 'done', { historyId: 7 }),
            entry(2, 'done', { historyId: 3 }),
            entry(3, 'failed', { error: 'boom' }),
            entry(4, 'running'),
            entry(5, 'waiting'),
        ]);
        const numbers = (action) =>
            [...root.querySelectorAll(`[data-queue-action="${action}"]`)].map((node) => node.dataset.queueNumber);
        expect(numbers('open')).toEqual(['1']);
        expect(numbers('remove')).toEqual(['1', '2', '3', '5']);
        root.querySelector('[data-queue-action="remove"][data-queue-number="5"]').click();
        expect(handlers.onRemove).toHaveBeenCalledWith(5);
        // Names are text, never markup
        expect(root.querySelector('b')).toBeNull();
    });
});
