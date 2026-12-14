/** @vitest-environment happy-dom */
import { describe, expect, test } from 'vitest';
import { tileItemHrid } from './item-selector-dom.js';

const tile = (attr, value) => {
    const div = document.createElement('div');
    div.innerHTML = `<svg><use ${attr}="${value}"></use></svg>`;
    return div;
};

describe('tileItemHrid', () => {
    test('reads the item from href', () => {
        expect(tileItemHrid(tile('href', '/static/items_sprite.svg#cheese'))).toBe('/items/cheese');
    });

    test('reads the item from an icon that carries only xlink:href', () => {
        expect(tileItemHrid(tile('xlink:href', '/static/items_sprite.svg#cheese'))).toBe('/items/cheese');
    });

    test('a tile with no icon, or no fragment, is not an item', () => {
        expect(tileItemHrid(document.createElement('div'))).toBe('');
        expect(tileItemHrid(tile('href', '/static/items_sprite.svg'))).toBe('');
    });
});
