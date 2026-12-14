/** @vitest-environment happy-dom */

/**
 * What a redraw of an unchanged trial block writes to the page.
 *
 * The panel is redrawn on the five-second sampler, on every guild panel DOM burst and on every guild message.
 * A pass whose block and style are the same as the last one's must not write either again: each write
 * invalidates the block's style, and the next layout read on the page pays for it.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const { guildTrials, restoreFightGrids } = await import('./guild-trials.js');

/**
 * Count writes to a block's inline style through `cssText`.
 * @param {HTMLElement} block - The block
 * @returns {{count: () => number, restore: () => void}}
 */
function watchStyleWrites(block) {
    let writes = 0;
    const style = block.style;
    const proto = Object.getPrototypeOf(style);
    const descriptor =
        Object.getOwnPropertyDescriptor(proto, 'cssText') ||
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(proto), 'cssText');
    Object.defineProperty(style, 'cssText', {
        configurable: true,
        get() {
            return descriptor.get.call(this);
        },
        set(value) {
            writes += 1;
            descriptor.set.call(this, value);
        },
    });
    return { count: () => writes, restore: () => delete style.cssText };
}

describe('_placeBlock on a pass that changed nothing', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        guildTrials.blockHtml.clear();
    });

    const STYLE =
        'position:static; display:block; box-sizing:border-box; clear:both; margin:6px 0 8px; padding:6px 10px;';

    function layout() {
        document.body.innerHTML = '<div class="GuildPanel_trialsContent__a"><div id="col"></div></div>';
        const root = document.querySelector('.GuildPanel_trialsContent__a');
        const col = document.getElementById('col');
        return { root, place: (block) => col.appendChild(block) };
    }

    test('the same style is not written again, and a changed one is', () => {
        const { root, place } = layout();
        const block = guildTrials._placeBlock(root, 'tile:style-test', { html: '<div>a</div>', style: STYLE, place });
        const read = block.style.cssText;
        const writes = watchStyleWrites(block);
        try {
            guildTrials._placeBlock(root, 'tile:style-test', { html: '<div>a</div>', style: STYLE, place });
            guildTrials._placeBlock(root, 'tile:style-test', { html: '<div>a</div>', style: STYLE, place });
            expect(writes.count()).toBe(0);
            expect(block.style.cssText).toBe(read);

            const wider = `${STYLE} max-width:520px;`;
            guildTrials._placeBlock(root, 'tile:style-test', { html: '<div>a</div>', style: wider, place });
            expect(writes.count()).toBe(1);
            expect(block.style.maxWidth).toBe('520px');
        } finally {
            writes.restore();
        }
    });

    test('a style changed on the block since the last write is put back, as every pass did before', () => {
        const { root, place } = layout();
        const block = guildTrials._placeBlock(root, 'tile:reset-test', { html: '<div>a</div>', style: STYLE, place });
        const read = block.style.cssText;
        // A placement's width, or anything else that wrote to the block between passes
        block.style.width = '100%';
        guildTrials._placeBlock(root, 'tile:reset-test', { html: '<div>a</div>', style: STYLE, place });
        expect(block.style.width).toBe('');
        expect(block.style.cssText).toBe(read);
    });
});

describe('putting the game’s fight panel back, every pass', () => {
    test('needs no search of the page for its own marks', () => {
        // `_reapBlocks` runs this over the whole document on every render pass, and a bare attribute search is a
        // walk of every node; the marks are this file's own, so it knows where they are
        document.body.innerHTML = '<div class="GuildPanel_trialsContent__a"><div>card</div></div>';
        const searches = vi.spyOn(document, 'querySelectorAll');
        try {
            restoreFightGrids(document);
            expect(searches.mock.calls.filter(([selector]) => selector.includes('data-mwi-'))).toEqual([]);
        } finally {
            searches.mockRestore();
        }
    });
});
