/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ setting: true, onClass: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (id) => id === 'talismanRollButtonNames' && game.setting },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _class, callback) => {
            game.onClass = callback;
            return () => {
                game.onClass = null;
            };
        },
    },
}));

const { default: feature, rollButtonName } = await import('./talisman-roll-buttons.js');

const observed = () => new Promise((resolve) => setTimeout(resolve, 0));
const names = () => [...document.querySelectorAll('button')].map((button) => button.textContent);

function openWindow(html = '<button>Reroll</button>') {
    document.body.innerHTML = `<div class="TalismanModal_talismanModal__1ocVR">${html}<div id="roll"></div></div>`;
    game.onClass?.(document.body.firstElementChild);
}
/** The game draws the pair in a nested section once a roll waits for an answer */
const roll = (keep = 'Keep Current', use = 'Use New Roll') => {
    document.getElementById('roll').innerHTML =
        `<div role="dialog"><button>${use}</button><button>${keep}<span></span></button></div>`;
};

beforeEach(() => {
    game.setting = true;
    feature.initialize();
});
afterEach(() => {
    feature.disable();
    document.body.innerHTML = '';
});

describe('the reroll buttons', () => {
    test('are renamed when a roll arrives, on every roll, with the game’s name in the hover', async () => {
        openWindow();
        for (let i = 0; i < 2; i++) {
            roll();
            await observed();
            expect(names()).toEqual(['Reroll', 'Take New Roll', 'Discard New Roll']);
        }
        const [, take, discard] = document.querySelectorAll('button');
        expect(take.title).toContain('Use New Roll');
        expect(discard.title).toMatch(/throws the new roll away.*Keep Current/);
        // Left alone from here on: a write of ours is not a reason for another
        expect(feature.renamed.size).toBe(2);
    });

    test('keep the button, its text node and what a press does', async () => {
        openWindow();
        roll();
        const button = document.querySelectorAll('button')[2];
        const text = button.firstChild;
        const pressed = vi.fn();
        button.addEventListener('click', pressed);
        await observed();
        expect(document.querySelectorAll('button')[2]).toBe(button);
        expect(button.firstChild).toBe(text);
        expect(button.children).toHaveLength(1);
        button.click();
        expect(pressed).toHaveBeenCalledTimes(1);
    });

    test('text the game writes over a renamed one is renamed in turn, or left when it is another button', async () => {
        openWindow();
        roll();
        await observed();
        const text = document.querySelectorAll('button')[2].firstChild;
        text.nodeValue = 'Keep Current';
        await observed();
        expect(text.nodeValue).toBe('Discard New Roll');
        text.nodeValue = 'Close';
        await observed();
        expect(text.nodeValue).toBe('Close');
        expect(text.parentElement.title).toBe('');
    });

    test('another language keeps its own words', async () => {
        openWindow();
        roll('保留当前', '使用新结果');
        await observed();
        expect(names()).toEqual(['Reroll', '使用新结果', '保留当前']);
    });

    test('the same words outside the talisman window are not touched', async () => {
        openWindow();
        document.body.insertAdjacentHTML('beforeend', '<button>Keep Current</button>');
        roll();
        await observed();
        expect(names().at(-1)).toBe('Keep Current');
    });
});

describe('turning it off and on', () => {
    test('puts the game’s words back in an open window, and names it again when turned on', async () => {
        openWindow();
        roll();
        await observed();
        feature.disable();
        expect(names()).toEqual(['Reroll', 'Use New Roll', 'Keep Current']);
        expect(document.querySelector('[title]')).toBeNull();
        roll();
        await observed();
        expect(names()).toEqual(['Reroll', 'Use New Roll', 'Keep Current']);
        feature.initialize();
        expect(names()).toEqual(['Reroll', 'Take New Roll', 'Discard New Roll']);
    });

    test('off from the start, nothing is watched and advice uses the game’s names', () => {
        expect(rollButtonName('Keep Current')).toBe('Discard New Roll');
        feature.disable();
        game.setting = false;
        feature.initialize();
        expect(game.onClass).toBeNull();
        expect(rollButtonName('Keep Current')).toBe('Keep Current');
        expect(rollButtonName('Use New Roll')).toBe('Use New Roll');
    });
});
