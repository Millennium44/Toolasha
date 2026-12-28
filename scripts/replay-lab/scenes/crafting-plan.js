/**
 * Scenes for src/features/crafting-plan panels: the walk's strip and the chooser of merged task walks. The game's
 * board and production panels are not on the stand-in page, so both are given their steps and groups directly.
 */
import { NAMES } from '../data/scene.js';
import { sizedScenes } from './helpers-b.js';

const itemName = (size) => (size === 'long' ? 'Grandmaster Cheesesmithing Charm' : 'Cheese');
const count = (size) => (size === 'huge' ? 1e13 : 12);

/** Runs in the page */
function startWalk(steps) {
    if (!window.Toolasha.Actions.craftingPlanWalk.start(steps)) throw new Error('the walk did not start');
}

const STRIP = '#mwi-crafting-walk-strip';
const walk = sizedScenes(
    { folder: 'crafting-plan', name: 'walk', panels: ['crafting-plan/crafting-plan-walk.js'] },
    Object.fromEntries(
        ['normal', 'huge', 'long'].map((size) => [
            size,
            {
                drive: (handle) =>
                    handle.run(startWalk, [
                        {
                            kind: 'buy',
                            key: 'buy:/items/cheese',
                            itemHrid: '/items/cheese',
                            itemName: itemName(size),
                            count: count(size),
                        },
                    ]),
                expect: {
                    root: STRIP,
                    min: 20,
                    has: ['Step 1 of 1', itemName(size)],
                    ...(size === 'huge' ? { match: ['10(,000){4}|10T'] } : {}),
                },
            },
        ])
    )
);

/** Runs in the page: the chooser with one offered merge, or none */
const openChooser = (groups) => window.Toolasha.Actions.taskCraftingTrain._openChooser({ groups });

const CHOOSER = '#mwi-task-train-panel';
const group = (size) => ({
    tasks: [{ target: { label: itemName(size) } }, { target: { label: NAMES.longLoadout } }],
    steps: [{}, {}, {}],
    saved: size === 'huge' ? 1e13 : 2,
});
const chooser = sizedScenes(
    { folder: 'crafting-plan', name: 'task-train', panels: ['crafting-plan/task-crafting-train.js'] },
    Object.fromEntries(
        ['empty', 'normal', 'huge', 'long'].map((size) => [
            size,
            {
                drive: (handle) => handle.run(openChooser, size === 'empty' ? [] : [group(size)]),
                expect: {
                    root: CHOOSER,
                    min: 30,
                    has: size === 'empty' ? ['No two tasks'] : [itemName(size), 'Start merged walk'],
                    ...(size === 'huge' ? { match: ['10(,000){4}|10T'] } : {}),
                },
            },
        ])
    )
);

export default [...walk, ...chooser];
