/** Scenes for src/features/ironcow: the Iron Bell farming plan */
import { command, sizedScenes } from './helpers-b.js';

const PANEL = '#toolasha-ironcow-farm-panel';
export default sizedScenes(
    {
        folder: 'ironcow',
        name: 'farm-plan',
        panels: ['ironcow/ironcow-panel.js'],
        settings: { ironCow_enabled: true },
    },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: command('Iron Bell Farming'),
                expect: {
                    root: PANEL,
                    min: 200,
                    wait: 20000,
                    has: ['The plan'],
                    // The plan's own check marks: a new character has passed none of them
                    ...(size === 'empty' ? { match: ['☐ 1\\. Milking'] } : {}),
                    ...(size === 'normal' ? { match: ['☑ 1\\. Milking'] } : {}),
                    ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[TQ]\\b'] } : {}),
                },
            },
        ])
    )
);
