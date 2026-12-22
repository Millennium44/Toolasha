/** @vitest-environment happy-dom */

import { describe, test, expect, afterEach, vi } from 'vitest';
import { clickThroughReact } from './react-click.js';

/** A button whose fiber sits under a wrapper with its own onClick, as a button in a clickable box does */
const mount = ({ own, ancestor = vi.fn() } = {}) => {
    const root = document.createElement('div');
    root.id = 'root';
    const button = document.createElement('button');
    const domClick = vi.fn();
    button.addEventListener('click', domClick);
    const top = {};
    const wrapper = { memoizedProps: { onClick: ancestor }, return: top };
    wrapper.child = { stateNode: button, memoizedProps: own ? { onClick: own } : {}, return: wrapper };
    top.child = wrapper;
    root._reactRootContainer = { current: top };
    document.body.append(root, button);
    return { button, ancestor, domClick };
};

afterEach(() => {
    document.body.innerHTML = '';
});

describe('ownHandlerOnly, for presses that spend', () => {
    const options = { reactFirst: true, ownHandlerOnly: true };

    test("calls the element's own handler once and nothing else", () => {
        const own = vi.fn();
        const { button, ancestor, domClick } = mount({ own });
        expect(clickThroughReact(button, options)).toBe('react');
        expect(own).toHaveBeenCalledTimes(1);
        expect(ancestor).not.toHaveBeenCalled();
        expect(domClick).not.toHaveBeenCalled();
    });

    test("with no handler of its own presses nothing, not the ancestor's", () => {
        const { button, ancestor, domClick } = mount();
        expect(clickThroughReact(button, options)).toBe('none');
        expect(ancestor).not.toHaveBeenCalled();
        expect(domClick).not.toHaveBeenCalled();
    });

    test('a handler that throws is not pressed a second time', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { button, domClick } = mount({
            own: () => {
                throw new Error('after sending');
            },
        });
        expect(clickThroughReact(button, options)).toBe('react');
        expect(domClick).not.toHaveBeenCalled();
        vi.restoreAllMocks();
    });
});
