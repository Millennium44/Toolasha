/** Scenes for src/features/tasks panels: the statistics window and the two lists a task-board button opens */
import { command, defineScene, sizedScenes, SIZES } from './helpers-b.js';

const STATS = '[data-toolasha-surface="modal"] > *';
const statistics = sizedScenes(
    { folder: 'tasks', name: 'statistics', panels: ['tasks/task-statistics.js'] },
    Object.fromEntries(
        // The window names actions, never the character, so long names cannot reach it
        SIZES.filter((size) => size !== 'long').map((size) => [
            size,
            {
                drive: command('Task Tokens statistics'),
                expect: {
                    root: STATS,
                    min: 100,
                    has: ['Task Statistics', `Slots Used ${size === 'empty' ? 0 : size === 'huge' ? 8 : 3} /`],
                    ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[TQ]\\b'] } : {}),
                },
            },
        ])
    )
);

/** Runs in the page: presses the button a task feature puts beside the board's slot count */
async function pressBoardButton(button) {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    for (let tries = 0; tries < 50; tries++) {
        const found = document.querySelector(button);
        if (found) return found.click();
        await sleep(100);
    }
    throw new Error(`no ${button} on the stand-in board`);
}

/** The line of the game's task board the two buttons are put beside */
const BOARD = '<div><div class="TasksPanel_taskSlotCount__x">Task Slots: 3 / 8</div></div>';

const popups = [
    ['auto-reroll', 'task-auto-reroll.js', '.mwi-task-autoreroll-btn', '#mwi-task-autoreroll-popup', 'Reroll'],
    [
        'reroll-protection',
        'task-reroll-protection.js',
        '.mwi-task-protection-btn',
        '#mwi-task-protection-popup',
        'Protect',
    ],
].map(([name, file, button, root, word]) =>
    defineScene({
        folder: 'tasks',
        name,
        size: 'normal',
        panels: [`tasks/${file}`],
        body: BOARD,
        drive: (handle) => handle.run(pressBoardButton, button),
        expect: { root, min: 100, has: [word, 'Cheese'] },
    })
);

export default [...statistics, ...popups];
