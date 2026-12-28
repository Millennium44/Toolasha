/**
 * Scenes for src/features/chat panels, on a stand-in chat tab row: the popup of @mentions a tab badge opens, and the
 * popped-out chat window its button opens.
 */
import { NAMES, CHARACTER_ID, iso, SCENE_NOW } from '../data/scene.js';
import { playerName } from './combat-feed.js';
import { defineScene, sizedScenes } from './helpers-b.js';

const TABS = `<div class="Chat_chat__x"><div class="Chat_tabsComponentContainer__3ZoKe">
<button role="tab" class="MuiButtonBase-root MuiTab-root">General</button>
</div></div>`;

const LONG_LINE = 'a very long mention with one unbroken word '.concat('wm'.repeat(60));

/** A `chat_message_received` naming the player */
const mention = (size, n) => ({
    type: 'chat_message_received',
    message: {
        id: 800_000 + n,
        chan: '/chat_channel_types/general',
        cId: CHARACTER_ID + 1,
        sName: NAMES.members[1],
        m: `@${playerName(size)} ${size === 'long' ? LONG_LINE : `fixture line ${n}`}`,
        t: iso(SCENE_NOW + n * 1000),
    },
});

/** Runs in the page: presses the mention badge on the tab, once it is there */
async function pressBadge() {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    for (let tries = 0; tries < 50; tries++) {
        const tab = document.querySelector('[class*="Chat_tabsComponentContainer"] button[role="tab"]');
        const badge = tab?.querySelector('.mwi-mention-badge');
        if (badge?.checkVisibility()) return badge.click();
        await sleep(100);
    }
    throw new Error('no mention badge on the chat tab');
}

const POPUP = '#mwi-mention-popup';
const mentions = sizedScenes(
    { folder: 'chat', name: 'mention-popup', panels: ['chat/mention-popup.js'], body: TABS },
    Object.fromEntries(
        ['normal', 'huge', 'long'].map((size) => [
            size,
            {
                drive: async (handle) => {
                    const count = size === 'huge' ? 150 : 3;
                    for (let n = 1; n <= count; n++) await handle.send(mention(size, n));
                    await handle.run(pressBadge);
                },
                expect: {
                    root: POPUP,
                    min: 40,
                    has: [NAMES.members[1], size === 'long' ? 'wmwmwmwm' : 'fixture line 1'],
                    ...(size === 'huge' ? { match: ['fixture line 1\\d\\d'] } : {}),
                },
            },
        ])
    )
);

/** Runs in the page: presses the pop-out button, keeping hold of the window the script opens */
async function popOut() {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    const open = window.open;
    window.open = (...given) => (window.replayLabPopup = open.apply(window, given));
    for (let tries = 0; tries < 50; tries++) {
        const button = document.querySelector('[data-mwi-popout-chat]');
        if (button) {
            button.click();
            break;
        }
        await sleep(100);
    }
    await sleep(500);
    if (!window.replayLabPopup) throw new Error('the browser opened no window for the chat');
}

const window_ = defineScene({
    folder: 'chat',
    name: 'pop-out',
    size: 'normal',
    panels: ['chat/pop-out-chat.js'],
    body: TABS,
    drive: (handle) => handle.run(popOut),
    expect: { popup: true, root: 'body', min: 5, has: ['+ Pane'] },
});

export default [...mentions, window_];
