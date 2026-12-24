/** @vitest-environment happy-dom
 *
 * Which room the House modal shows on a translated client. The header is drawn from
 * `t('houseRoomNames.<hrid>')` and the modal has no icon; the House panel component holds the open
 * room in `state.selectedHouseRoomHrid`.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const rooms = vi.hoisted(() => ({ '/house_rooms/dairy_barn': { name: 'Dairy Barn' } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ houseRoomDetailMap: rooms }), on: () => {}, off: () => {} },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('./house-cost-display.js', () => ({ default: { initialize: () => {}, disable: () => {} } }));
vi.mock('../../utils/house-cost-calculator.js', () => ({ initialize: async () => {} }));

const observer = (await import('./house-panel-observer.js')).default;

/** The room modal as the game draws it, with the React tree behind it */
function modal(title, selectedHouseRoomHrid) {
    document.body.innerHTML =
        '<div id="root"></div><div class="HousePanel_modalContent__a">' +
        `<div class="HousePanel_header__b">${title}</div><div class="HousePanel_costs__c"></div></div>`;
    const content = document.querySelector('[class*="HousePanel_modalContent"]');
    const panel = { stateNode: { state: { selectedHouseRoomHrid } }, return: null };
    panel.child = { stateNode: content.firstElementChild, return: panel };
    document.getElementById('root')._reactRootContainer = { current: panel };
    return content;
}

beforeEach(() => observer.cleanup());

describe('identifying the room in the modal', () => {
    test('a translated header is resolved by the panel state, and kept for the next pass', () => {
        const content = modal('奶牛棚', '/house_rooms/dairy_barn');
        expect(observer.identifyRoomFromModal(content)).toBe('/house_rooms/dairy_barn');

        delete document.getElementById('root')._reactRootContainer;
        expect(observer.identifyRoomFromModal(content)).toBe('/house_rooms/dairy_barn');
    });

    test('an English header needs no React tree', () => {
        const content = modal('Dairy Barn', null);
        delete document.getElementById('root')._reactRootContainer;
        expect(observer.identifyRoomFromModal(content)).toBe('/house_rooms/dairy_barn');
    });

    test('the buffs dialog, with no room open, is no room', () => {
        expect(observer.identifyRoomFromModal(modal('房屋增益', null))).toBeNull();
    });

    test('a header that named no room is not searched for again until its text changes', () => {
        const content = modal('House Buffs', null);
        const reads = vi.spyOn(document, 'getElementById');

        observer.identifyRoomFromModal(content);
        observer.identifyRoomFromModal(content);
        expect(reads).toHaveBeenCalledTimes(1);

        content.firstElementChild.textContent = 'House Buffs 2';
        observer.identifyRoomFromModal(content);
        expect(reads).toHaveBeenCalledTimes(2);
        reads.mockRestore();
    });
});
