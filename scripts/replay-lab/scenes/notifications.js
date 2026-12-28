/** Scenes for src/features/notifications: the list of notices, seeded as the stored log */
import { CHARACTER_ID, NAMES, SCENE_NOW } from '../data/scene.js';
import { command, sizedScenes, SIZES } from './helpers-b.js';

const subject = (size) => (size === 'long' ? NAMES.longLoadout : 'Cheese');

const log = (size) => () => ({
    settings: {
        [`noticeLog_${CHARACTER_ID}`]: JSON.stringify({
            entries: Array.from({ length: size === 'huge' ? 200 : 3 }, (_, n) => ({
                at: SCENE_NOW - (200 - n) * 60_000,
                key: `fixture-${n}`,
                category: 'price',
                subject: subject(size),
                text: `${subject(size)} fixture notice ${n}`,
                urgency: n === 0 ? 'critical' : 'normal',
                channels: ['toast'],
            })),
        }),
    },
});

export default sizedScenes(
    { folder: 'notifications', name: 'notices', panels: ['notifications/notice-log-panel.js'] },
    Object.fromEntries(
        SIZES.map((size) => [
            size,
            {
                records: size === 'empty' ? undefined : log(size),
                drive: command('Notices'),
                expect: {
                    root: '#toolasha-noticeLog-panel',
                    min: 20,
                    has:
                        size === 'empty'
                            ? ['Nothing has been announced yet']
                            : [`${subject(size)} fixture notice ${size === 'huge' ? 199 : 2}`],
                },
            },
        ])
    )
);
