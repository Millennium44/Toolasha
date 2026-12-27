/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const registrations = vi.hoisted(() => []);
const observerReady = vi.hoisted(() => ({ handlers: [], domReady: true }));

vi.mock('../../core/config.js', () => ({
    default: { isFeatureEnabled: () => true, getSetting: () => true },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese' },
                '/items/log': { name: 'Log' },
            },
        }),
        getItemDetails: () => null,
    },
}));
const navigateToItem = vi.hoisted(() => vi.fn());
vi.mock('../../utils/item-navigation.js', () => ({ navigateToItem, navigateToEnhanceItem: () => false }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, classNames, callback) => {
            registrations.push({ name, classNames, callback });
            return () => {};
        },
        // Mirrors the real DOMObserver.onReady: immediate when already attached (the default),
        // deferred until the readiness-gap test fires it by hand otherwise.
        onReady: (name, callback) => {
            const handler = { name, callback };
            observerReady.handlers.push(handler);
            if (observerReady.domReady) callback();
            return () => {
                observerReady.handlers = observerReady.handlers.filter((h) => h !== handler);
            };
        },
    },
}));

const watchers = vi.hoisted(() => []);

vi.mock('../../utils/dom-observer-helpers.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        createMutationWatcher: (element, callback, options) => {
            const real = actual.createMutationWatcher(element, callback, options);
            const entry = { element, disconnected: false };
            watchers.push(entry);
            return () => {
                entry.disconnected = true;
                real();
            };
        },
    };
});

const { default: shell, collectionNavigation } = await import('./collection-navigation.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');

describe('collection panel observer watches the class the game actually uses', () => {
    beforeEach(() => {
        registrations.length = 0;
        observerReady.handlers = [];
        observerReady.domReady = true;
        watchers.length = 0;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        shell.disable();
        tooltipObserver.disable();
    });

    test('the panel watcher names Collection_collectionContainer (live DOM, 2026-08-17)', () => {
        shell.initialize();
        const watched = registrations.flatMap((r) => (Array.isArray(r.classNames) ? r.classNames : [r.classNames]));
        // The game's collection panel root; Collection_collections is the old
        // spelling this feature silently watched while the panel never matched
        expect(watched).toContain('Collection_collectionContainer');
    });

    test('a panel already in the DOM is found under the current class', () => {
        const panel = document.createElement('div');
        panel.className = 'Collection_collectionContainer__3ZlUO';
        document.body.appendChild(panel);

        shell.initialize();

        // attachPanelObserver stores an unregister function when it attached
        expect(collectionNavigation.panelObserver).not.toBeNull();
    });

    test('a panel mounted before the shared observer is ready is attached to at readiness', () => {
        observerReady.domReady = false;
        const panel = document.createElement('div');
        panel.className = 'Collection_collectionContainer__3ZlUO';
        document.body.appendChild(panel);

        shell.initialize();
        expect(collectionNavigation.panelObserver).toBeNull();

        observerReady.handlers.forEach((h) => h.callback());
        expect(collectionNavigation.panelObserver).not.toBeNull();
    });

    test('a panel remount re-attaches to the new node instead of the guard skipping it', () => {
        shell.initialize();
        const panelHandler = registrations.find(
            (r) =>
                r.name === 'CollectionNavigation' &&
                Array.isArray(r.classNames) &&
                r.classNames.includes('Collection_collectionContainer')
        ).callback;

        const firstPanel = document.createElement('div');
        firstPanel.className = 'Collection_collectionContainer__1';
        document.body.appendChild(firstPanel);
        panelHandler(firstPanel);

        expect(watchers).toHaveLength(1);
        expect(watchers[0].element).toBe(firstPanel);
        expect(collectionNavigation.observedPanel).toBe(firstPanel);

        // React remounts the panel — a new node arrives under the same class,
        // as onClass fires for every match, not just the first
        const secondPanel = document.createElement('div');
        secondPanel.className = 'Collection_collectionContainer__2';
        document.body.appendChild(secondPanel);
        panelHandler(secondPanel);

        // The stale observer on the detached node is torn down, and a fresh
        // one is watching the node actually in the DOM now
        expect(watchers[0].disconnected).toBe(true);
        expect(watchers).toHaveLength(2);
        expect(watchers[1].element).toBe(secondPanel);
        expect(collectionNavigation.observedPanel).toBe(secondPanel);
    });

    test('the same node arriving again does not churn the observer', () => {
        shell.initialize();
        const panelHandler = registrations.find(
            (r) =>
                r.name === 'CollectionNavigation' &&
                Array.isArray(r.classNames) &&
                r.classNames.includes('Collection_collectionContainer')
        ).callback;

        const panel = document.createElement('div');
        panel.className = 'Collection_collectionContainer__1';
        document.body.appendChild(panel);
        panelHandler(panel);
        panelHandler(panel);

        expect(watchers).toHaveLength(1);
        expect(watchers[0].disconnected).toBe(false);
    });
});

describe('collected-item popovers arrive through the shared tooltip observer', () => {
    beforeEach(() => {
        registrations.length = 0;
        document.body.innerHTML = '';
        navigateToItem.mockClear();
    });

    afterEach(() => {
        shell.disable();
        tooltipObserver.disable();
    });

    test('no class handler of its own for MuiTooltip-popper; a subscription instead', () => {
        shell.initialize();
        const own = registrations.filter((r) => r.name === 'CollectionNavigation');
        const watched = own.flatMap((r) => (Array.isArray(r.classNames) ? r.classNames : [r.classNames]));
        expect(watched).not.toContain('MuiTooltip-popper');
        expect(tooltipObserver.subscribers.has('CollectionNavigation')).toBe(true);
    });

    test('a popover with an action menu gets the navigation buttons, once', () => {
        shell.initialize();
        const observerHandler = registrations.find((r) => r.name === 'TooltipObserver').callback;

        const popper = document.createElement('div');
        popper.className = 'MuiTooltip-popper';
        popper.innerHTML = '<div class="Collection_name__1">Cheese</div><div class="Collection_actionMenu__2"></div>';
        document.body.appendChild(popper);

        observerHandler(popper);
        observerHandler(popper);

        expect(popper.dataset.mwiCollectionEnhanced).toBe('Cheese');
        // Handled exactly once: two buttons (View Action, Item Dictionary), not four
        expect(popper.querySelectorAll('button')).toHaveLength(2);
    });

    // tooltip-observer.js redelivers a popper as freshly "opened" once it has genuinely left
    // and returned to the document (see tooltip-observer.test.js's "closed" cases) — which is
    // what happens when the game closes one item's collected-item popover and reopens the same
    // element for a different item's. This module's guard, `dataset.mwiCollectionEnhanced`, has
    // no item identity in it, so the early return on a reused element leaves the FIRST item's
    // "View Action"/"Item Dictionary" buttons — with that item's hrid baked into their click
    // handlers — sitting in the SECOND item's popover. Clicking them silently navigates to the
    // wrong item.
    test('a reused popover element does not keep the previous item wired into its buttons', async () => {
        shell.initialize();
        const observerHandler = registrations.find((r) => r.name === 'TooltipObserver').callback;

        const popper = document.createElement('div');
        popper.className = 'MuiTooltip-popper';
        popper.innerHTML = '<div class="Collection_name__1">Cheese</div><div class="Collection_actionMenu__2"></div>';
        document.body.appendChild(popper);

        observerHandler(popper);
        popper.querySelector('button').click();
        expect(navigateToItem).toHaveBeenLastCalledWith('/items/cheese');

        // The popover closes and tooltip-observer settles the removal (flushing its
        // MutationObserver microtask) before the game reuses the same element for a
        // different item's popover.
        popper.remove();
        await Promise.resolve();
        await Promise.resolve();

        popper.querySelector('.Collection_name__1').textContent = 'Log';
        document.body.appendChild(popper);
        observerHandler(popper);

        popper.querySelector('button').click();
        expect(navigateToItem).toHaveBeenLastCalledWith('/items/log');
    });

    test('disable unsubscribes', () => {
        shell.initialize();
        shell.disable();
        expect(tooltipObserver.subscribers.has('CollectionNavigation')).toBe(false);
    });
});

describe('a gray tile listener does not outlive the feature', () => {
    beforeEach(() => {
        registrations.length = 0;
        observerReady.handlers = [];
        observerReady.domReady = true;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        shell.disable();
        tooltipObserver.disable();
        document.querySelectorAll('.mwi-collection-popover').forEach((el) => el.remove());
    });

    function grayTile() {
        const panel = document.createElement('div');
        panel.className = 'Collection_collectionContainer__1';
        panel.innerHTML =
            '<div class="Collection_collection__2 Collection_tierGray__3"><svg><use href="/sprite#cheese"></use></svg></div>';
        document.body.appendChild(panel);
        return panel.firstElementChild;
    }

    test('a gray tile opens the uncollected popover', () => {
        const tile = grayTile();
        shell.initialize();
        tile.click();
        expect(document.querySelector('.mwi-collection-popover')).not.toBeNull();
    });

    test('after the feature is switched off the tile does nothing', () => {
        const tile = grayTile();
        shell.initialize();
        shell.disable();
        const reachedGame = vi.fn();
        document.body.addEventListener('click', reachedGame);
        tile.click();
        document.body.removeEventListener('click', reachedGame);
        expect(document.querySelector('.mwi-collection-popover')).toBeNull();
        expect(reachedGame).toHaveBeenCalledTimes(1);
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('the uncollected popover follows its tile', () => {
    beforeEach(() => {
        registrations.length = 0;
        observerReady.handlers = [];
        observerReady.domReady = true;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        shell.disable();
        tooltipObserver.disable();
        document.body.innerHTML = '';
    });

    test('is placed in viewport pixels and moves with a scroll', () => {
        document.body.innerHTML =
            '<div class="Collection_collectionContainer__1"><div class="Collection_collection__2 ' +
            'Collection_tierGray__3"><svg><use href="/sprite#cheese"></use></svg></div></div>';
        const tile = placeFollowAnchor(document.body.firstElementChild.firstElementChild);
        shell.initialize();
        const own = Object.getOwnPropertyDescriptor(window, 'scrollY');
        Object.defineProperty(window, 'scrollY', { configurable: true, get: () => 500 });
        tile.click();
        if (own) Object.defineProperty(window, 'scrollY', own);
        else delete window.scrollY;
        const popover = document.querySelector('.mwi-collection-popover');
        expect(popover.style.top).toBe('124px');
        scrollFollowPage(tile);
        expect(popover.style.top).toBe('84px');
    });
});
