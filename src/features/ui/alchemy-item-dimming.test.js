/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const menu = vi.hoisted(() => ({ el: null }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 10 }],
        getItemDetails: (hrid) => (hrid === '/items/high_item' ? { itemLevel: 50 } : null),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        // Already attached, as the real one is once the page is up
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../alchemy/alchemy-item-selector.js', () => ({ findAlchemizeMenu: () => menu.el }));

import alchemyItemDimming from './alchemy-item-dimming.js';

const tileHtml = (attr) =>
    `<div class="Item_itemContainer__x"><div class="Item_item__y Item_clickable__z">` +
    `<svg><use ${attr}="/static/items_sprite.svg#high_item"></use></svg></div></div>`;

describe('alchemy item dimming', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        menu.el = document.createElement('div');
        document.body.appendChild(menu.el);
    });
    afterEach(() => {
        alchemyItemDimming.disable();
        document.body.innerHTML = '';
    });

    test.each(['href', 'xlink:href'])('dims an item above the Alchemy level, icon carried on %s', (attr) => {
        menu.el.innerHTML = tileHtml(attr);
        alchemyItemDimming.processAlchemyItems();
        expect(menu.el.querySelector('.mwi-alchemy-dimmed')).not.toBeNull();
    });

    test('a tile the filter box draws again in the open menu is dimmed, until the feature is off', async () => {
        const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
        menu.el.innerHTML = `<input><div class="ItemSelector_itemList__q">${tileHtml('href')}</div>`;
        alchemyItemDimming.initialize();
        const list = menu.el.querySelector('[class*="ItemSelector_itemList"]');
        expect(list.querySelectorAll('.mwi-alchemy-dimmed')).toHaveLength(1);

        list.innerHTML = '';
        await settled();
        list.innerHTML = tileHtml('href') + tileHtml('href');
        await settled();
        expect(list.querySelectorAll('.mwi-alchemy-dimmed')).toHaveLength(2);

        alchemyItemDimming.disable();
        list.innerHTML = tileHtml('href');
        await settled();
        expect(list.querySelector('.mwi-alchemy-dimmed')).toBeNull();
    });
});
