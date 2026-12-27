/**
 * @vitest-environment happy-dom
 *
 * The game's Icon component draws `<use href={src} xlinkHref={src}>` for every icon (its only use of
 * `xlinkHref`, read in the client bundle), and React rewrites both when a tile is given another item. A
 * browser never hands a namespaced attribute (`xlink:href`) to an observer with an `attributeFilter`, so
 * it is the plain `href` record that the level badge follows. happy-dom reports both, so the observer
 * here drops what a browser drops.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const LEVELS = { '/items/sword_basic': 5, '/items/sword_advanced': 40 };
const XLINK = 'http://www.w3.org/1999/xlink';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => key === 'itemIconLevel', onSettingChange: () => {}, SCRIPT_COLOR_MAIN: '#22c55e' },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ({ equipmentDetail: { levelRequirements: [{ level: LEVELS[hrid] }] } }),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));

/** A MutationObserver that drops namespaced attribute records when a filter is set, as browsers do */
function browserObserver(Base) {
    return class {
        constructor(callback) {
            this.filtered = false;
            this.inner = new Base((records) => {
                const heard = this.filtered
                    ? records.filter((r) => !r.attributeNamespace && !r.attributeName?.includes(':'))
                    : records;
                if (heard.length) callback(heard, this);
            });
        }
        observe(target, options) {
            this.filtered = Boolean(options.attributeFilter);
            this.inner.observe(target, options);
        }
        disconnect() {
            this.inner.disconnect();
        }
    };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const badges = () => [...document.querySelectorAll('.script_itemLevel')].map((el) => el.textContent);

describe('level badge on an icon as the game draws it', () => {
    let feature;
    let use;

    beforeEach(async () => {
        vi.resetModules();
        vi.stubGlobal('MutationObserver', browserObserver(window.MutationObserver));
        document.body.innerHTML =
            '<div class="Item_itemContainer__x7kH1"><div class="Item_item__2De2O Item_clickable__3viV6">' +
            '<svg><use></use></svg></div></div>';
        use = document.querySelector('use');
        use.setAttribute('href', '#sword_basic');
        use.setAttributeNS(XLINK, 'xlink:href', '#sword_basic');
        ({ default: feature } = await import('./equipment-level-display.js'));
        feature.initialize();
    });

    afterEach(() => {
        feature.disable();
        vi.unstubAllGlobals();
        document.body.innerHTML = '';
    });

    test('follows a tile the game reuses for another item', async () => {
        expect(badges()).toEqual(['5']);
        use.setAttribute('href', '#sword_advanced');
        use.setAttributeNS(XLINK, 'xlink:href', '#sword_advanced');
        await wait(250);
        expect(badges()).toEqual(['40']);
    });

    test("drops the previous item's level at once, and a swap back within the wait still draws", async () => {
        const swap = (id) => {
            use.setAttribute('href', id);
            use.setAttributeNS(XLINK, 'xlink:href', id);
        };
        swap('#sword_advanced');
        await wait(20);
        expect(badges()).toEqual([]);
        swap('#sword_basic');
        await wait(250);
        expect(badges()).toEqual(['5']);
    });

    test('control: the namespaced attribute alone is never heard', async () => {
        use.removeAttribute('href');
        await wait(250);
        use.setAttributeNS(XLINK, 'xlink:href', '#sword_advanced');
        await wait(250);
        expect(badges()).toEqual(['5']);
    });
});
