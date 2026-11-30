/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { mutationsTouchSelector } from './mutation-filter.js';

const SEL = '[role="tablist"]';

/**
 * Run a change and return the batch the observer delivers for it.
 * @param {Function} change - DOM change to make
 * @returns {Promise<MutationRecord[]>} The batch
 */
async function batchFor(change) {
    const records = [];
    const observer = new MutationObserver((list) => records.push(...list));
    observer.observe(document.body, { childList: true, subtree: true });
    change();
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    return records;
}

describe('mutationsTouchSelector', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="host"><div role="tablist" id="tl"><span id="tab">a</span></div></div>';
    });

    test('ignores an unrelated addition', async () => {
        const batch = await batchFor(() => document.getElementById('host').appendChild(document.createElement('p')));
        expect(mutationsTouchSelector(batch, SEL)).toBe(false);
    });

    test('sees an added node that is the anchor', async () => {
        const batch = await batchFor(() => {
            const el = document.createElement('div');
            el.setAttribute('role', 'tablist');
            document.body.appendChild(el);
        });
        expect(mutationsTouchSelector(batch, SEL)).toBe(true);
    });

    test('sees an added node that contains the anchor', async () => {
        const batch = await batchFor(() => {
            const wrap = document.createElement('div');
            wrap.innerHTML = '<div role="tablist"></div>';
            document.body.appendChild(wrap);
        });
        expect(mutationsTouchSelector(batch, SEL)).toBe(true);
    });

    test('sees a change made inside the anchor', async () => {
        const batch = await batchFor(() => document.getElementById('tl').appendChild(document.createElement('b')));
        expect(mutationsTouchSelector(batch, SEL)).toBe(true);
    });

    test('sees the anchor being removed', async () => {
        const batch = await batchFor(() => document.getElementById('tl').remove());
        expect(mutationsTouchSelector(batch, SEL)).toBe(true);
    });

    test('ignores text nodes and an empty batch', async () => {
        const batch = await batchFor(() => document.getElementById('host').append('text'));
        expect(mutationsTouchSelector(batch, SEL)).toBe(false);
        expect(mutationsTouchSelector([], SEL)).toBe(false);
    });

    test('never searches the document', async () => {
        const batch = await batchFor(() => document.getElementById('host').appendChild(document.createElement('p')));
        const search = vi.spyOn(document, 'querySelector');
        mutationsTouchSelector(batch, SEL);
        expect(search).not.toHaveBeenCalled();
    });
});
