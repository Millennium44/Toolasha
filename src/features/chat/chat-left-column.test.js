/**
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    observers: {},
    geometry: {},
    saves: [],
    clears: [],
    holdGeometry: null,
    side: 'left',
    listeners: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => game.setting,
        getSettingValue: () => game.side,
        onSettingChange: (key, callback) => (game.listeners[key] = callback),
        offSettingChange: (key, callback) => {
            if (game.listeners[key] === callback) delete game.listeners[key];
        },
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, classNames, callback) => {
            const names = [classNames].flat();
            for (const name of names) game.observers[name] = callback;
            return () => names.forEach((name) => delete game.observers[name]);
        },
        onReady: (id, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    allGeometry: async () => {
        await game.holdGeometry;
        return game.geometry;
    },
    saveGeometry: (key, value) => game.saves.push([key, value]),
    clearSize: (key) => game.clears.push(key),
}));

const chatLeftColumn = (await import('./chat-left-column.js')).default;
const { columnFits, columnWidth } = await import('./chat-left-column.js');

const STYLE_ID = 'toolasha-chat-left-column';
const WIDTH_VAR = '--toolasha-chat-left-width';

/** The game page as GamePage draws it, class suffixes and all */
function gamePage({ collapsed = false, renamed = null } = {}) {
    const html = `
        <div class="GamePage_gamePage__ixiPl">
          <div class="GamePage_headerPanel__1T_cA"></div>
          <div class="GamePage_gamePanel__3uNKN">
            <div class="GamePage_navPanel__3wbAU"></div>
            <div class="GamePage_contentPanel__Zx4FH">
              <div class="GamePage_middlePanel__uDts7 ${collapsed ? 'GamePage_chatCollapsed__3pV19' : ''}"
                   style="width: calc(73.841% - 5px)">
                <div class="GamePage_mainPanel__2njyb" style="height: calc(72.4% - 5px)"></div>
                <div class="gutter gutter-vertical"></div>
                <div class="GamePage_chatPanel__mVaVt" style="height: calc(27.6% - 5px)">
                  <div class="Chat_chat__3DQkj">
                    <div class="Chat_chatChannel__gQ-21">
                      <div class="ChatHistory_chatHistory__1EiG3"></div>
                    </div>
                  </div>
                </div>
              </div>
              <div class="gutter gutter-horizontal"></div>
              <div class="GamePage_characterManagementPanel__3OYQL"></div>
            </div>
          </div>
        </div>`;
    document.body.innerHTML = renamed ? html.replaceAll(renamed, 'GamePage_other') : html;
}

const chatPanel = () => document.querySelector('[class*="GamePage_chatPanel"]');
const handle = () => document.querySelector('.toolasha-chat-left-handle');
const rootHasClass = () => document.documentElement.classList.contains('toolasha-chat-left');
const widthVar = () => document.documentElement.style.getPropertyValue(WIDTH_VAR);
const windowWidth = (px) => Object.defineProperty(window, 'innerWidth', { value: px, configurable: true });
const resize = (px) => {
    windowWidth(px);
    window.dispatchEvent(new Event('resize'));
};
const pointer = (target, type, x, extra = {}) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 7, clientX: x, ...extra }));
const key = (name, extra = {}) =>
    handle().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));

/** A message list 400px tall holding 1000px of lines */
function sizeChannel(scrollTop) {
    const channel = document.querySelector('[class*="ChatHistory_chatHistory"]');
    Object.defineProperty(channel, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(channel, 'clientHeight', { value: 400, configurable: true });
    channel.scrollTop = scrollTop;
    return channel;
}

beforeEach(() => {
    game.setting = true;
    game.geometry = {};
    game.saves = [];
    game.clears = [];
    game.holdGeometry = null;
    game.side = 'left';
    windowWidth(2048);
    gamePage();
});

afterEach(() => {
    chatLeftColumn.disable();
    document.body.innerHTML = '';
});

describe('sizes', () => {
    test('the column needs room for every column of the game', () => {
        expect(columnFits(1296, 16)).toBe(true);
        expect(columnFits(1295, 16)).toBe(false);
        expect(columnFits(1037, 12.8)).toBe(true);
        // The game's narrow layout, whatever the font size
        expect(columnFits(1024, 12)).toBe(false);
        expect(columnFits(390, 11.2)).toBe(false);
    });

    test('the chosen width is held within the window without being changed', () => {
        expect(columnWidth(null, 2048, 16)).toEqual({ width: 352, min: 224, max: 976 });
        expect(columnWidth(900, 1400, 16).width).toBe(328);
        expect(columnWidth(50, 2048, 16).width).toBe(224);
    });
});

/** MutationObserver callbacks are delivered before the next task */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const middlePanel = () => document.querySelector('[class*="GamePage_middlePanel"]');
const collapse = (on) => middlePanel().classList.toggle('GamePage_chatCollapsed__3pV19', on);

/** The game draws a new middle panel, collapsed or not, and the shared observer reports it */
const redrawMiddle = () => {
    const fresh = middlePanel().cloneNode(true);
    fresh.querySelector('.toolasha-chat-left-handle')?.remove();
    middlePanel().replaceWith(fresh);
    game.observers.GamePage_middlePanel(fresh);
    game.observers.GamePage_chatPanel(chatPanel());
};

const redrawCollapsed = () => {
    collapse(true);
    redrawMiddle();
};

describe('when the layout applies', () => {
    test.each([
        ['collapse', [() => collapse(true)], false],
        ['collapse and expand', [() => collapse(true), () => collapse(false)], true],
        ['a replaced panel, then collapsed', [redrawMiddle, () => collapse(true)], false],
        ['a collapsed replacement', [redrawCollapsed], false],
        [
            'collapsed, disabled, then expanded',
            [() => collapse(true), () => chatLeftColumn.disable(), () => collapse(false)],
            false,
        ],
    ])('%s', async (name, steps, on) => {
        await chatLeftColumn.initialize();
        expect(rootHasClass()).toBe(true);
        for (const step of steps) {
            step();
            await settle();
        }
        expect(rootHasClass()).toBe(on);
    });

    test.each(['GamePage_navPanel', 'GamePage_middlePanel', 'GamePage_mainPanel', 'GamePage_chatPanel'])(
        'a game that renames %s keeps its own layout',
        async (name) => {
            gamePage({ renamed: name });
            await chatLeftColumn.initialize();
            expect(rootHasClass()).toBe(false);
        }
    );

    test('no side of the stylesheet uses :has()', async () => {
        await chatLeftColumn.initialize();
        const css = document.getElementById(STYLE_ID).textContent;
        for (const side of ['left', 'between', 'right']) expect(css).toContain(`toolasha-chat-side-${side}`);
        expect(css).not.toContain(':has(');
    });
});

describe('turning it on and off', () => {
    test('off by setting: nothing is added', async () => {
        game.setting = false;
        await chatLeftColumn.initialize();
        expect(document.getElementById(STYLE_ID)).toBeNull();
        expect(rootHasClass()).toBe(false);
        expect(handle()).toBeNull();
    });

    test('adds the style, class and handle, and leaves the game nodes and inline sizes alone', async () => {
        const before = document.body.innerHTML;
        await chatLeftColumn.initialize();

        expect(document.getElementById(STYLE_ID)).not.toBeNull();
        expect(rootHasClass()).toBe(true);
        expect(handle().parentElement).toBe(chatPanel());
        expect(handle().getAttribute('role')).toBe('separator');
        expect(handle().getAttribute('aria-label')).toBe('Chat column width');
        expect(handle().getAttribute('aria-valuenow')).toBe('352');

        chatLeftColumn.disable();
        expect(document.getElementById(STYLE_ID)).toBeNull();
        expect(rootHasClass()).toBe(false);
        expect(handle()).toBeNull();
        expect(widthVar()).toBe('');
        expect(document.body.innerHTML).toBe(before);
    });

    test('a redrawn chat panel gets the handle again', async () => {
        await chatLeftColumn.initialize();
        gamePage();
        game.observers.GamePage_chatPanel(chatPanel());
        expect(handle().parentElement).toBe(chatPanel());
        expect(document.querySelectorAll('.toolasha-chat-left-handle')).toHaveLength(1);
    });

    test('switched off while the saved width is still being read, nothing is added', async () => {
        let release;
        game.holdGeometry = new Promise((resolve) => (release = resolve));
        const starting = chatLeftColumn.initialize();
        chatLeftColumn.disable();
        release();
        await starting;
        expect(document.getElementById(STYLE_ID)).toBeNull();
        expect(rootHasClass()).toBe(false);
    });

    test('puts the saved width back, and keeps it while the window is small', async () => {
        game.geometry = { chatLeftColumn: { width: 700 } };
        await chatLeftColumn.initialize();
        expect(widthVar()).toBe('700px');

        resize(1400);
        expect(widthVar()).toBe('700px');
        expect(handle().getAttribute('aria-valuenow')).toBe('328');
        expect(game.saves).toEqual([]);
    });

    test('a window too small for every column gets the game layout, and the column back after', async () => {
        await chatLeftColumn.initialize();
        resize(900);
        expect(rootHasClass()).toBe(false);
        resize(2048);
        expect(rootHasClass()).toBe(true);
    });
});

describe('the handle', () => {
    test('a drag sets the width and saves it once, on release', async () => {
        await chatLeftColumn.initialize();
        chatPanel().getBoundingClientRect = () => ({ width: 352 });
        pointer(handle(), 'pointerdown', 352);
        pointer(document, 'pointermove', 452);
        expect(widthVar()).toBe('452px');
        expect(game.saves).toEqual([]);
        pointer(document, 'pointerup', 452);
        expect(game.saves).toEqual([['chatLeftColumn', { width: 452 }]]);

        pointer(document, 'pointermove', 600);
        expect(widthVar()).toBe('452px');
    });

    test('a drag stops at the window and at the minimum', async () => {
        await chatLeftColumn.initialize();
        pointer(handle(), 'pointerdown', 352);
        pointer(document, 'pointermove', 5000);
        expect(widthVar()).toBe('976px');
        pointer(document, 'pointermove', -5000);
        expect(widthVar()).toBe('224px');
        pointer(document, 'pointercancel', 0);
    });

    test('a tap saves nothing', async () => {
        await chatLeftColumn.initialize();
        pointer(handle(), 'pointerdown', 352);
        pointer(document, 'pointerup', 352);
        expect(game.saves).toEqual([]);
        expect(widthVar()).toBe('');
    });

    test('arrow keys, Home and End resize and save', async () => {
        await chatLeftColumn.initialize();
        key('ArrowRight');
        expect(widthVar()).toBe('368px');
        key('ArrowLeft', { shiftKey: true });
        expect(widthVar()).toBe('304px');
        key('End');
        expect(widthVar()).toBe('976px');
        key('Home');
        expect(widthVar()).toBe('224px');
        expect(game.saves.at(-1)).toEqual(['chatLeftColumn', { width: 224 }]);
        key('a');
        expect(game.saves).toHaveLength(4);
    });

    test('double-click goes back to the default width and forgets the saved one', async () => {
        game.geometry = { chatLeftColumn: { width: 700 } };
        await chatLeftColumn.initialize();
        handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        expect(widthVar()).toBe('');
        expect(handle().getAttribute('aria-valuenow')).toBe('352');
        expect(game.clears).toEqual(['chatLeftColumn']);
    });

    test('switched off mid-drag, the listeners go with it', async () => {
        await chatLeftColumn.initialize();
        pointer(handle(), 'pointerdown', 352);
        chatLeftColumn.disable();
        pointer(document, 'pointermove', 500);
        expect(widthVar()).toBe('');
        expect(game.saves).toEqual([]);
    });
});

describe('the newest message', () => {
    test('stays in view when switched on, resized and switched off', async () => {
        const channel = sizeChannel(600);
        const seen = [];
        let top = 600;
        Object.defineProperty(channel, 'scrollTop', {
            get: () => top,
            set: (value) => {
                seen.push(value);
                top = value;
            },
            configurable: true,
        });

        await chatLeftColumn.initialize();
        expect(seen).toEqual([1000]);
        top = 600;
        key('ArrowRight');
        expect(seen).toEqual([1000, 1000]);
        top = 600;
        chatLeftColumn.disable();
        expect(seen).toEqual([1000, 1000, 1000]);
    });

    test('a reader scrolled up is left where they are', async () => {
        const channel = sizeChannel(100);
        await chatLeftColumn.initialize();
        channel.dispatchEvent(new Event('scroll'));
        key('ArrowRight');
        resize(1600);
        expect(channel.scrollTop).toBe(100);
    });

    test('a window resize keeps a channel at the bottom there', async () => {
        const channel = sizeChannel(600);
        await chatLeftColumn.initialize();
        channel.scrollTop = 600;
        channel.dispatchEvent(new Event('scroll'));
        channel.scrollTop = 300;
        resize(1600);
        expect(channel.scrollTop).toBe(1000);
    });
});

/** The player picks a side in the settings, which tells whoever is listening */
const pickSide = (side) => {
    game.side = side;
    game.listeners.chat_columnSide?.(side);
};
const sideClasses = () =>
    Array.from(document.documentElement.classList).filter((name) => name.startsWith('toolasha-chat-side-'));

describe('the side', () => {
    test.each([
        ['left', 1],
        ['between', -1],
        ['right', -1],
    ])('%s: the column widens away from its inner edge', async (side, direction) => {
        game.side = side;
        await chatLeftColumn.initialize();
        expect(rootHasClass()).toBe(true);
        expect(sideClasses()).toEqual([`toolasha-chat-side-${side}`]);

        pointer(handle(), 'pointerdown', 500);
        pointer(document, 'pointermove', 600);
        pointer(document, 'pointerup', 600);
        expect(widthVar()).toBe(`${352 + 100 * direction}px`);

        key('ArrowRight');
        expect(widthVar()).toBe(`${352 + 116 * direction}px`);
    });

    test('a side picked while on applies at once, and switching off leaves no mark or listener', async () => {
        await chatLeftColumn.initialize();
        pickSide('right');
        expect(sideClasses()).toEqual(['toolasha-chat-side-right']);
        key('ArrowLeft');
        expect(widthVar()).toBe('368px');
        pickSide('nonsense');
        expect(sideClasses()).toEqual(['toolasha-chat-side-left']);

        chatLeftColumn.disable();
        expect(sideClasses()).toEqual([]);
        expect(game.listeners.chat_columnSide).toBeUndefined();
    });
});
