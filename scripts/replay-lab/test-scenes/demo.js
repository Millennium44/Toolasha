/**
 * Three small scenes for trying the runner itself: `node scripts/replay-lab/run.mjs --scenes
 * scripts/replay-lab/test-scenes`. The real scenes are in `../scenes`.
 */
import { seeds } from '../data/history.js';
import { buildLogin } from '../data/login.js';
import { buildPrices } from '../data/prices.js';
import { SCENE_NOW } from '../data/scene.js';

const inputs = (size) => (gameData) => {
    const records = {};
    for (const { store, key, value } of seeds(size)) (records[store] ??= {})[key] = value;
    return {
        now: SCENE_NOW,
        gameData,
        login: buildLogin(size, { gameData }),
        prices: buildPrices(size, { gameData }),
        // A table that opens itself over the panel under test
        settings: { market_overbidPanel: false },
        records,
    };
};

/** Runs in the page: the palette command of that name, and the time its panel takes to fill */
async function runCommand(name) {
    const command = window.Toolasha.Utils.commandRegistry.registeredCommands().find((c) => c.name === name);
    if (!command) throw new Error(`no command ${name}`);
    await command.run();
    await new Promise((done) => window.replayLab.native.setTimeout.call(window, done, 700));
}

const demo = (name, command, root, panel) => ({
    id: `demo/${name}`,
    folder: 'demo',
    panels: [panel],
    inputs: inputs('normal'),
    expect: { root },
    steps: [],
    open: async (handle) => {
        await handle.settle();
        await handle.run(runCommand, command);
    },
});

export default [
    demo('craft-enhance', 'Craft & Enhance', '#toolasha-craft-enhance-panel', 'actions/craft-enhance-board.js'),
    demo('item-finder', 'Item Finder', '#toolasha-item-finder-panel', 'market/item-finder.js'),
    demo('networth', 'Net worth history', '#mwi-nw-chart-modal', 'networth/networth-history-chart.js'),
];
