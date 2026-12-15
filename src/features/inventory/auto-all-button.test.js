/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
    callback: null,
    settings: {
        autoAllButton: true,
        autoAllButton_excludeSeals: false,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => state.settings[key] },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/chest': { name: 'Chest', isOpenable: true },
                '/items/seal_of_damage': {
                    name: 'Scroll Of Damage',
                    isOpenable: true,
                    categoryHrid: '/item_categories/scroll',
                },
            },
        }),
    },
}));

vi.mock('../../core/tooltip-observer.js', () => ({
    default: {
        subscribe: vi.fn((_name, callback) => {
            state.callback = callback;
        }),
        unsubscribe: vi.fn(() => {
            state.callback = null;
        }),
    },
}));

const { default: autoAllButton } = await import('./auto-all-button.js');
const { setScrollRunActive } = await import('./scroll-planner/scroll-planner-state.js');

function openableContainer(itemName = 'Chest') {
    const container = document.createElement('div');
    const name = document.createElement('span');
    name.className = 'Item_name';
    name.textContent = itemName;
    const all = document.createElement('button');
    all.textContent = 'All';
    container.append(name, all);
    document.body.appendChild(container);
    return { container, all };
}

beforeEach(() => {
    vi.useFakeTimers();
    state.settings.autoAllButton = true;
    autoAllButton.initialize();
});

afterEach(() => {
    autoAllButton.cleanup();
    setScrollRunActive(false);
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('delayed All-button click', () => {
    test('clicks All after the container has rendered', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);

        expect(click).toHaveBeenCalledOnce();
    });

    test('does not click after the feature is disabled', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        autoAllButton.cleanup();
        vi.advanceTimersByTime(50);

        expect(click).not.toHaveBeenCalled();
    });

    test('does not click a menu that closes before the render delay expires', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        state.callback(container, 'closed');
        vi.advanceTimersByTime(50);

        expect(click).not.toHaveBeenCalled();
    });

    test('does not click a detached menu before its closed event is delivered', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        container.remove();
        vi.advanceTimersByTime(50);

        expect(click).not.toHaveBeenCalled();
    });

    test('clicks once per opening when the game reuses a menu node', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);
        expect(click).toHaveBeenCalledOnce();

        state.callback(container, 'closed');
        state.callback(container, 'opened');
        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);

        expect(click).toHaveBeenCalledTimes(2);
    });

    test('a reopened menu gets its own full render delay', () => {
        const { container, all } = openableContainer();
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        vi.advanceTimersByTime(25);
        state.callback(container, 'closed');
        state.callback(container, 'opened');
        vi.advanceTimersByTime(25);
        expect(click).not.toHaveBeenCalled();

        vi.advanceTimersByTime(25);
        expect(click).toHaveBeenCalledOnce();
    });

    test('closing one menu leaves another menu pending', () => {
        const first = openableContainer();
        const second = openableContainer();
        const firstClick = vi.spyOn(first.all, 'click');
        const secondClick = vi.spyOn(second.all, 'click');

        state.callback(first.container, 'opened');
        state.callback(second.container, 'opened');
        state.callback(first.container, 'closed');
        vi.advanceTimersByTime(50);

        expect(firstClick).not.toHaveBeenCalled();
        expect(secondClick).toHaveBeenCalledOnce();
    });
});

describe('a guided Scroll Planner run', () => {
    test('stands Auto All down on scroll menus, so the planned quantity is not overwritten', () => {
        setScrollRunActive(true);
        const { container, all } = openableContainer('Scroll Of Damage');
        const click = vi.spyOn(all, 'click');

        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);

        expect(click).not.toHaveBeenCalled();
    });

    test('still clicks All on other openables during the run, and on scrolls once it ends', () => {
        setScrollRunActive(true);
        const chest = openableContainer();
        const chestClick = vi.spyOn(chest.all, 'click');
        state.callback(chest.container, 'opened');
        vi.advanceTimersByTime(50);
        expect(chestClick).toHaveBeenCalledOnce();

        setScrollRunActive(false);
        const scroll = openableContainer('Scroll Of Damage');
        const scrollClick = vi.spyOn(scroll.all, 'click');
        state.callback(scroll.container, 'opened');
        vi.advanceTimersByTime(50);
        expect(scrollClick).toHaveBeenCalledOnce();
    });
});

describe('a menu drawn late (a busy tab)', () => {
    /** A menu whose name is there but whose All button is drawn later */
    function lateContainer() {
        const container = document.createElement('div');
        const name = document.createElement('span');
        name.className = 'Item_name';
        name.textContent = 'Chest';
        container.append(name);
        document.body.appendChild(container);
        const all = document.createElement('button');
        all.textContent = 'All';
        const click = vi.spyOn(all, 'click');
        return { container, all, click };
    }

    test('tries again at 150 ms when the All button was not there at 50 ms', () => {
        const { container, all, click } = lateContainer();
        // No content observer here, so only the scheduled retry can find the button
        vi.stubGlobal('MutationObserver', undefined);
        try {
            state.callback(container, 'opened');
            vi.advanceTimersByTime(50);
            expect(click).not.toHaveBeenCalled();

            container.append(all);
            vi.advanceTimersByTime(100);
            expect(click).toHaveBeenCalledOnce();

            vi.advanceTimersByTime(1000);
            expect(click).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('fills as soon as the All button is drawn, once, without waiting for the next try', async () => {
        const { container, all, click } = lateContainer();
        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);

        container.append(all);
        // Mutation records are delivered as a microtask
        await Promise.resolve();
        expect(click).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(1000);
        expect(click).toHaveBeenCalledOnce();
    });

    test('several early redraws do not use up the tries before the button arrives', async () => {
        const { container, all, click } = lateContainer();
        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);
        for (let i = 0; i < 5; i += 1) {
            container.append(document.createElement('i'));
            await Promise.resolve();
        }
        vi.advanceTimersByTime(300);
        container.append(all);
        vi.advanceTimersByTime(80);
        await Promise.resolve();
        expect(click).toHaveBeenCalledOnce();
    });

    test('gives up after the 400 ms try and does not fill later', () => {
        const { container, all, click } = lateContainer();
        vi.stubGlobal('MutationObserver', undefined);
        try {
            state.callback(container, 'opened');
            vi.advanceTimersByTime(400);
            container.append(all);
            vi.advanceTimersByTime(5000);
            // A second opened event for the same still-open menu is the same opening
            state.callback(container, 'opened');
            vi.advanceTimersByTime(5000);
            expect(click).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('stops retrying when the menu closes', () => {
        const { container, all, click } = lateContainer();
        state.callback(container, 'opened');
        vi.advanceTimersByTime(50);
        state.callback(container, 'closed');
        container.append(all);
        vi.advanceTimersByTime(1000);
        expect(click).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});
