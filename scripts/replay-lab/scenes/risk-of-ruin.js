/** Scenes for src/features/risk-of-ruin: the calculator before and after a dungeon chest run */
import { command, press, sizedScenes } from './helpers-b.js';

const PANEL = '#mwi-risk-of-ruin-panel';

/** Runs in the page: fills the two number fields the chest mode asks for */
function fill(panel, values) {
    const inputs = [...document.querySelectorAll(`${panel} input`)].filter((i) => i.offsetParent !== null);
    values.forEach((value, n) => {
        inputs[n].value = value;
        inputs[n].dispatchEvent(new Event('input', { bubbles: true }));
        inputs[n].dispatchEvent(new Event('change', { bubbles: true }));
    });
}

const numbers = { normal: ['100', '10000000'], huge: ['100000', '900000000000000'] };
export default sizedScenes(
    {
        folder: 'risk-of-ruin',
        name: 'calculator',
        panels: ['risk-of-ruin/risk-of-ruin-ui.js'],
        settings: { riskOfRuin: true },
    },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: async (handle) => {
                    await command('Risk of Ruin')(handle);
                    if (size === 'empty') return;
                    await handle.run(fill, PANEL, numbers[size]);
                    await press(PANEL, 'Calculate')(handle);
                },
                expect: {
                    root: PANEL,
                    min: 100,
                    wait: 25000,
                    has: size === 'empty' ? ['click Calculate'] : ['Ruin probability', 'Optimal share of cash'],
                    ...(size === 'normal' ? { match: ['10000000'] } : {}),
                    ...(size === 'huge' ? { match: ['900(,000){4}'] } : {}),
                },
            },
        ])
    )
);
