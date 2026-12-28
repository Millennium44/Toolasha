/**
 * Scenes for src/features/patch-changes. Only the refusal off a game server: the lab's page is not one, so there are
 * never two patches to compare.
 */
import { command, defineScene } from './helpers-b.js';

export default [
    defineScene({
        folder: 'patch-changes',
        name: 'patch-changes',
        size: 'empty',
        panels: ['patch-changes/patch-changes.js'],
        drive: command('What the patch changed'),
        expect: { root: '#toolasha-patch-changes-panel', min: 40, has: ['not a game server'] },
    }),
];
