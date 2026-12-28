/** Scenes for src/features/planner: the goal planner, empty and with a gold goal added through its own form */
import { command, press, sizedScenes } from './helpers-b.js';

const PANEL = '#toolasha-goal-planner-panel';

/** Runs in the page: types the amount into the gold form and adds it */
async function addGold(panel, amount) {
    const input = document.querySelector(`${panel} input[placeholder="500M"]`);
    input.value = amount;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const add = [...document.querySelectorAll(`${panel} button`)].find((b) => /^Add/.test(b.textContent.trim()));
    add?.click();
}

const amounts = { normal: '2B', huge: '900T' };
export default sizedScenes(
    { folder: 'planner', name: 'goals', panels: ['planner/goal-planner-ui.js'] },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: async (handle) => {
                    await command('Goal Planner')(handle);
                    if (size === 'empty') return;
                    await press(PANEL, 'Gold target')(handle);
                    await handle.run(addGold, PANEL, amounts[size]);
                },
                expect: {
                    root: PANEL,
                    min: 100,
                    wait: 20000,
                    // The goal's own line, which only an added goal draws: the amount alone would also be found
                    // still typed in the form. The huge one is what is left after the gold already held
                    has: [size === 'empty' ? 'No goals yet' : `Earn ${size === 'huge' ? '890.0T' : '2.0B'} coins`],
                },
            },
        ])
    )
);
