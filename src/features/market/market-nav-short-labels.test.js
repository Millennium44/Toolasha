/** @vitest-environment happy-dom */

/**
 * Market Nav Short Labels: which game buttons are marked, that their text is never changed, that a
 * button React reuses with new text is unmarked, and that turning it off leaves nothing behind.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ settingOn: true }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => mocks.settingOn } }));

const { default: shortLabels, SHORT_LABEL_ATTR, SHORT_LABELS_STYLE_ID } = await import('./market-nav-short-labels.js');

/** Let the MutationObservers deliver */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Draw the marketplace nav row.
 * @param {string[]} labels - The game buttons' labels, in order
 */
function drawRow(labels) {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketNavButtonContainer__d">
            ${labels.map((l, i) => `<button id="native-${i}">${l}</button>`).join('')}
            <button id="mwi-refined-toggle">⇄ Refined</button>
        </div>
    `;
}

const short = (id) => document.getElementById(id).getAttribute(SHORT_LABEL_ATTR);

beforeEach(() => {
    mocks.settingOn = true;
});

afterEach(() => {
    shortLabels.cleanup();
    document.body.innerHTML = '';
});

describe('market nav short labels', () => {
    test('marks both English View All buttons and nothing else, leaving their text alone', () => {
        drawRow(['View All Items', 'View All Enhancement Levels', 'Refresh', '☆']);
        shortLabels.initialize();

        expect(short('native-0')).toBe('All Items');
        expect(short('native-1')).toBe('All Levels');
        expect(short('native-2')).toBeNull();
        expect(short('native-3')).toBeNull();
        expect(document.getElementById('mwi-refined-toggle').hasAttribute(SHORT_LABEL_ATTR)).toBe(false);
        // Text-based lookups by other scripts keep working
        expect(document.getElementById('native-0').textContent).toBe('View All Items');
        expect(document.getElementById('native-1').title).toBe('View All Enhancement Levels');
        expect(document.getElementById(SHORT_LABELS_STYLE_ID)).not.toBeNull();
    });

    test('a client in another language is left as it is', () => {
        drawRow(['查看所有物品', '查看所有强化等级', '刷新']);
        shortLabels.initialize();

        expect(document.querySelectorAll(`[${SHORT_LABEL_ATTR}]`)).toHaveLength(0);
    });

    test('a button React reuses with new text in place is unmarked', async () => {
        drawRow(['View All Items', 'View All Enhancement Levels', 'Refresh']);
        shortLabels.initialize();
        expect(short('native-1')).toBe('All Levels');

        // The all-levels view: the second button now reads Refresh, rewritten as a text node
        document.getElementById('native-1').firstChild.nodeValue = 'Refresh';
        await flush();

        expect(short('native-1')).toBeNull();
        expect(document.getElementById('native-1').hasAttribute('title')).toBe(false);
        expect(short('native-0')).toBe('All Items');
    });

    test('a reused button is unmarked in every row, with the popout over the full marketplace', async () => {
        document.body.innerHTML = `
            <div class="MarketplacePanel_marketNavButtonContainer__full">
                <button id="full-items">View All Items</button><button id="full-levels">View All Enhancement Levels</button>
            </div>
            <div class="MarketplacePanel_marketNavButtonContainer__popout">
                <button id="pop-items">View All Items</button><button id="pop-levels">View All Enhancement Levels</button>
            </div>
        `;
        shortLabels.initialize();
        expect(short('pop-levels')).toBe('All Levels');

        document.getElementById('pop-levels').firstChild.nodeValue = 'Refresh';
        await flush();

        expect(short('pop-levels')).toBeNull();
        expect(short('full-levels')).toBe('All Levels');
    });

    test('a row drawn after start-up is marked', async () => {
        document.body.innerHTML = '<div id="page"></div>';
        shortLabels.initialize();

        document.getElementById('page').innerHTML =
            '<div class="MarketplacePanel_marketNavButtonContainer__x"><button id="late">View All Items</button></div>';
        await flush();

        expect(short('late')).toBe('All Items');
    });

    test('a title the game set is kept, and kept after turning it off', () => {
        drawRow(['View All Items']);
        document.getElementById('native-0').title = 'Game hover';
        shortLabels.initialize();
        expect(document.getElementById('native-0').title).toBe('Game hover');

        shortLabels.cleanup();
        expect(document.getElementById('native-0').title).toBe('Game hover');
    });

    test('turning it off removes the stylesheet and every mark', () => {
        drawRow(['View All Items', 'View All Enhancement Levels', 'Refresh']);
        shortLabels.initialize();

        shortLabels.cleanup();

        expect(document.getElementById(SHORT_LABELS_STYLE_ID)).toBeNull();
        for (const id of ['native-0', 'native-1']) {
            const el = document.getElementById(id);
            expect(el.hasAttribute(SHORT_LABEL_ATTR)).toBe(false);
            expect(el.hasAttribute('title')).toBe(false);
            expect(el.style.getPropertyValue('--mwi-short-fs')).toBe('');
        }
    });

    test('does nothing with the setting off', () => {
        mocks.settingOn = false;
        drawRow(['View All Items']);
        shortLabels.initialize();

        expect(short('native-0')).toBeNull();
        expect(document.getElementById(SHORT_LABELS_STYLE_ID)).toBeNull();
    });
});
