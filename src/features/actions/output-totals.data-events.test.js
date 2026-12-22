/**
 * @vitest-environment happy-dom
 *
 * Teas, gear and house buffs change the per-action figures while the action panel stays open with the same
 * amount typed, so the totals redraw on those events.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

const world = vi.hoisted(() => ({ handlers: {} }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => null,
        on: (event, handler) => (world.handlers[event] ??= []).push(handler),
        off: (event, handler) => {
            world.handlers[event] = (world.handlers[event] || []).filter((h) => h !== handler);
        },
    },
}));

const { default: outputTotals } = await import('./output-totals.js');

const emit = (event) => (world.handlers[event] || []).forEach((handler) => handler({}));

function openPanel() {
    document.body.innerHTML = `
        <div class="SkillActionDetail_skillActionDetail__x">
            <div class="SkillActionDetail_maxActionCountInput__y"><input value="10"></div>
            <div class="SkillActionDetail_dropTable__z"><div class="SkillActionDetail_outputItems__w">
                <div><span>1.5</span> <span>~100%</span></div></div></div>
        </div>`;
    return document.body.firstElementChild;
}

afterEach(() => {
    outputTotals.disable();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('output totals on an open panel follow data events', () => {
    test.each(['items_updated', 'consumables_updated', 'buffs_updated'])('after %s', (event) => {
        vi.useFakeTimers();
        const panel = openPanel();
        outputTotals.initialize();
        const total = () => panel.querySelector('.mwi-output-total').innerText;
        expect(total()).toBe('15.0');

        // The game redraws its per-action figure, then the message reaches the listeners
        panel.querySelector('[class*="outputItems"] span').innerText = '2';
        emit(event);
        vi.advanceTimersByTime(300);
        expect(total()).toBe('20.0');

        outputTotals.disable();
        expect(world.handlers[event]).toHaveLength(0);
    });

    test('the panel keeps its height while the totals are out of it, so the dialog does not scroll', () => {
        vi.useFakeTimers();
        const panel = openPanel();
        Object.defineProperty(panel, 'offsetHeight', { value: 480 });
        outputTotals.initialize();
        const held = [];
        const process = outputTotals.processDropContainer;
        outputTotals.processDropContainer = function (...args) {
            held.push([panel.querySelector('.mwi-output-total'), panel.style.minHeight]);
            return process.apply(this, args);
        };
        try {
            emit('items_updated');
            vi.advanceTimersByTime(300);
        } finally {
            outputTotals.processDropContainer = process;
        }
        expect(held).toEqual([[null, '480px']]);
        expect(panel.style.minHeight).toBe('');
        expect(panel.querySelector('.mwi-output-total').innerText).toBe('15.0');
    });
});
