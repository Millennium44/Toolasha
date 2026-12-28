/** Scenes for src/features/house: the list of rooms and what the next level of each costs */
import { command, sizedScenes } from './helpers-b.js';

const PANEL = '#toolasha-houses-panel';
export default sizedScenes(
    { folder: 'house', name: 'houses', panels: ['house/house-affordability.js'] },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: command('Houses'),
                expect: {
                    root: PANEL,
                    min: 100,
                    has: ['Houses', 'Gym'],
                    ...(size === 'empty' ? { match: ['Dojo Lv 0 → 1'] } : {}),
                    ...(size === 'normal' ? { match: ['Dojo Lv 4 → 5'] } : {}),
                    ...(size === 'huge' ? { match: ['10\\.00T'] } : {}),
                },
            },
        ])
    )
);
