/** Scenes for src/features/account: the account overview window */
import { command, sizedScenes, SIZES } from './helpers-b.js';
import { playerName } from './combat-feed.js';

const PANEL = '#toolasha-accountView-panel';
export default sizedScenes(
    { folder: 'account', name: 'overview', panels: ['account/account-panel.js'] },
    Object.fromEntries(
        SIZES.map((size) => [
            size,
            {
                drive: command('Account'),
                expect: {
                    root: PANEL,
                    min: 60,
                    wait: 20000,
                    has: [
                        size === 'empty' ? 'Not enough history for a trend yet' : 'Last 7d',
                        'Networth by game mode',
                        playerName(size),
                    ],
                    ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[BTQ]\\b'] } : {}),
                },
            },
        ])
    )
);
