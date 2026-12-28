/** Scenes for src/features/abilities: the ability book panel */
import { command, sizedScenes } from './helpers-b.js';

const PANEL = '#toolasha-ability-book-panel';
export default sizedScenes(
    { folder: 'abilities', name: 'ability-books', panels: ['abilities/ability-book-panel.js'] },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: command('Ability Book'),
                expect: {
                    root: PANEL,
                    min: 20,
                    has: size === 'empty' ? ['No abilities learned yet'] : ['Ability Books'],
                    // Held books are counted below the level cap; a character at the cap has only dashes
                    ...(size === 'normal' ? { match: ['books held'] } : {}),
                    ...(size === 'huge' ? { match: ['200 — —/hr'] } : {}),
                },
            },
        ])
    )
);
