/** Scenes for src/features/combat-stats: the statistics popup, from the button it puts beside the combat panel's tabs */
import { feed, insert, sizedScenes, SIZES } from './helpers-b.js';
import { fight, playerName } from './combat-feed.js';

/** The nesting the button's selector walks */
const COMBAT_PANEL = `<div class="GamePage_contentPanel__Zx4FH"><div class="GamePage_mainPanel__2njyb"><div><div>
<div class="CombatPanel_combatPanel__x"><div><div><div class="TabsComponent_tabsContainer__x"><div><div><div>
<button>My Party</button></div></div></div></div></div></div></div></div></div></div></div>`;

/** Runs in the page */
async function openStatistics() {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    for (let tries = 0; tries < 50; tries++) {
        const button = document.querySelector('.toolasha-combat-stats-btn');
        if (button) return button.click();
        await sleep(100);
    }
    throw new Error('no Statistics button beside the combat tabs');
}

export default sizedScenes(
    { folder: 'combat-stats', name: 'statistics', panels: ['combat-stats/combat-stats-ui.js'] },
    Object.fromEntries(
        SIZES.filter((size) => size !== 'empty').map((size) => [
            size,
            {
                drive: async (handle) => {
                    const messages = fight(size);
                    if (size === 'huge') {
                        const [player] = messages[0].players;
                        for (const loot of Object.values(player.totalLootMap)) loot.count = 1e13;
                    }
                    await feed(handle, messages, 500);
                    await handle.run(insert, COMBAT_PANEL);
                    await handle.run(openStatistics);
                },
                expect: {
                    root: '.toolasha-combat-stats-popup',
                    min: 100,
                    wait: 20000,
                    has: ['Combat Statistics', playerName(size)],
                    ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[TQ]\\b'] } : {}),
                },
            },
        ])
    )
);
