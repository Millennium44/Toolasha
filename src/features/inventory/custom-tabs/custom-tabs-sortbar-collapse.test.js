/**
 * @vitest-environment happy-dom
 *
 * The sort bar's Collapse all folds native category headings, which custom tabs hide, so it is
 * hidden while they are active and comes back when they are not.
 */

import { describe, test, expect, beforeEach } from 'vitest';
import { PANEL_CSS } from './custom-tabs-ui.js';

describe('sort bar collapse all under custom tabs', () => {
    let inv;
    let btn;

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = `
            <div class="mwi-inventory-sort-controls"><button class="mwi-inventory-collapse-all">Collapse all</button></div>
            <div class="Inventory_items__x"></div>`;
        const style = document.createElement('style');
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);
        inv = document.querySelector('.Inventory_items__x');
        btn = document.querySelector('.mwi-inventory-collapse-all');
    });

    test('shown with no custom tab active', () => {
        expect(getComputedStyle(btn).display).not.toBe('none');
    });

    test('hidden while custom tabs are active', () => {
        inv.classList.add('toolasha-ct-active');
        expect(getComputedStyle(btn).display).toBe('none');
    });
});
