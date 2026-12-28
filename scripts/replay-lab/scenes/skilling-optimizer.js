/** Scenes for src/features/skilling-optimizer: the tab it adds to the character panel's tabs (a stand-in) */
import { sizedScenes } from './helpers-b.js';

const CHARACTER = `<div class="GamePage_characterManagementPanel__x" style="width: 700px">
<div class="TabsComponent_tabsContainer__x"><div role="tablist"><button role="tab">Inventory</button>
<button role="tab">Loadouts<span class="TabsComponent_badge__x"></span></button></div></div>
<div class="TabPanel_tabPanel__x"></div></div>`;

/** Runs in the page: presses the tab the script adds, once it is there */
async function openOptimizer() {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    for (let tries = 0; tries < 50; tries++) {
        const tab = document.querySelector('.toolasha-skilling-opt-tab');
        if (tab) return tab.click();
        await sleep(100);
    }
    throw new Error('no Optimizer tab among the stand-in tabs');
}

export default sizedScenes(
    {
        folder: 'skilling-optimizer',
        name: 'optimizer',
        panels: ['skilling-optimizer/skilling-optimizer-ui.js'],
        body: CHARACTER,
    },
    Object.fromEntries(
        // The stand-in shows the worn gear and loadouts, which the largest character does not change
        ['empty', 'normal'].map((size) => [
            size,
            {
                drive: (handle) => handle.run(openOptimizer),
                expect: {
                    root: '[class*="GamePage_characterManagementPanel"]',
                    min: 80,
                    has: size === 'empty' ? ['Milking', 'All (1)'] : ['Fixture Fighting', 'All (7)'],
                },
            },
        ])
    )
);
