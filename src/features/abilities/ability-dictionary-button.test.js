/** @vitest-environment happy-dom
 *
 * Right-clicking an ability icon opens its book in the Item Dictionary. The
 * icon is known by its sprite — the game draws every ability off
 * `abilities_sprite` with the slug as the fragment — so the test is about
 * reading that, and about leaving every other right-click alone.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ opened: [], items: {} }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => state.items[hrid] || null,
        getInitClientData: () => ({ abilityDetailMap: {} }),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { register: () => () => {} } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToEnhanceItem: () => false,
    openItemDictionary: (hrid) => {
        state.opened.push(hrid);
        return true;
    },
}));

const feature = (await import('./ability-dictionary-button.js')).default;

/** An ability icon as the game draws it */
function icon(slug, sprite = 'abilities_sprite') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `/static/media/${sprite}.abc123.svg#${slug}`);
    svg.appendChild(use);
    document.body.appendChild(svg);
    return svg;
}

beforeEach(() => {
    document.body.innerHTML = '';
    state.opened = [];
    state.items = { '/items/insanity': { abilityBookDetail: {} } };
    feature.initialize();
});

afterEach(() => {
    feature.cleanup?.();
});

describe('right-click on an ability icon', () => {
    test('opens the ability’s book in the dictionary and eats the menu', () => {
        const svg = icon('insanity');
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        svg.querySelector('use').dispatchEvent(event);

        expect(state.opened).toEqual(['/items/insanity']);
        expect(event.defaultPrevented).toBe(true);
    });

    test('a click on the level label laid over the icon still finds the ability', () => {
        // As the game lays it out: container > [svg, level label]; the label is on top
        const container = document.createElement('div');
        container.className = 'Ability_iconContainer__x';
        const svg = icon('insanity');
        container.appendChild(svg);
        const label = document.createElement('div');
        label.className = 'Ability_level__x';
        label.textContent = 'Lv.100';
        container.appendChild(label);
        document.body.appendChild(container);

        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        label.dispatchEvent(event);
        expect(state.opened).toEqual(['/items/insanity']);
    });

    describe('the only ability icon around', () => {
        /** A chat pane with one linked ability in it, the icon at 100,100 to 132,132 */
        function chatWithOneAbility() {
            const history = document.createElement('div');
            history.className = 'ChatHistory_chatHistory__x';
            const linked = document.createElement('div');
            const svg = icon('insanity');
            svg.getBoundingClientRect = () => ({ left: 100, right: 132, top: 100, bottom: 132, width: 32, height: 32 });
            linked.appendChild(svg);
            const line = document.createElement('div');
            line.textContent = 'some other message';
            history.append(linked, line);
            document.body.appendChild(history);
            return { history, linked, line, svg };
        }
        function rightClick(el, clientX, clientY) {
            const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY });
            el.dispatchEvent(event);
            return event;
        }

        test('is not opened by a right-click elsewhere in the chat', () => {
            const { history, linked, line } = chatWithOneAbility();
            for (const [el, x, y] of [
                [line, 110, 300],
                [history, 400, 110],
                [linked, 180, 116],
            ]) {
                expect(rightClick(el, x, y).defaultPrevented).toBe(false);
            }
            expect(state.opened).toEqual([]);
        });

        test('is not opened while it is hidden', () => {
            const { line, svg } = chatWithOneAbility();
            svg.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
            rightClick(line, 0, 0);
            expect(state.opened).toEqual([]);
        });

        test('is opened by a right-click on an overlay lying on the icon', () => {
            const { linked } = chatWithOneAbility();
            expect(rightClick(linked, 136, 116).defaultPrevented).toBe(true);
            expect(state.opened).toEqual(['/items/insanity']);
        });
    });

    test('a row holding several abilities is not guessed at', () => {
        const row = document.createElement('div');
        row.appendChild(icon('insanity'));
        row.appendChild(icon('precision'));
        document.body.appendChild(row);
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        row.dispatchEvent(event);
        expect(state.opened).toEqual([]);
        expect(event.defaultPrevented).toBe(false);
    });

    test('an item icon, or an ability with no book, is left to the game', () => {
        const item = icon('cheese', 'items_sprite');
        const e1 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        item.dispatchEvent(e1);
        expect(e1.defaultPrevented).toBe(false);

        const unknown = icon('no_such_ability');
        const e2 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        unknown.dispatchEvent(e2);
        expect(e2.defaultPrevented).toBe(false);
        expect(state.opened).toEqual([]);
    });
});

describe('the action menu on a translated client', () => {
    test('the ability is read from the React props above the menu', () => {
        state.items = { '/items/insanity': { abilityBookDetail: {} } };
        document.body.innerHTML =
            '<div id="root"></div><div id="popup"><div class="Ability_actionMenu__a"><div class="Ability_itemInfo__b">' +
            '<div class="Ability_count__c">Lv.5</div><div class="Ability_name__d">疯狂</div></div>' +
            '<button>链接到聊天</button></div></div>';
        const menu = document.querySelector('[class*="Ability_actionMenu"]');
        const ability = { memoizedProps: { abilityHrid: '/abilities/insanity' }, return: null };
        ability.child = { stateNode: menu, memoizedProps: {}, return: ability };
        document.getElementById('root')._reactRootContainer = { current: ability };

        feature.cleanup();
        feature.initialize();
        document.querySelector('.mwi-ability-dictionary-btn').click();

        expect(state.opened).toEqual(['/items/insanity']);
    });
});
