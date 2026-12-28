/** Scenes for src/features/queue-monitor: the queues of the account's other characters, seeded as stored snapshots */
import { CHARACTER_ID, NAMES, SCENE_NOW } from '../data/scene.js';
import { sizedScenes, SIZES } from './helpers-b.js';

const other = (size) => (size === 'long' ? NAMES.longCharacter : NAMES.members[1]);

const snapshots = (size) => () => {
    const id = CHARACTER_ID + 50;
    const count = size === 'huge' ? 1e13 : 1200;
    const action = {
        actionHrid: '/actions/milking/cow',
        actionName: 'Cow',
        maxCount: count,
        currentCount: 0,
        hasMaxCount: true,
        estimatedSeconds: count * 6,
        isInfinite: false,
    };
    return {
        queueSnapshots: {
            [`queueSnapshot_${id}`]: {
                characterId: id,
                characterName: other(size),
                timestamp: SCENE_NOW - 60_000,
                actions: [action],
                totalQueueSeconds: count * 6,
                hasInfiniteAction: false,
                hasUnknownAction: false,
            },
        },
    };
};

const scenes = sizedScenes(
    {
        folder: 'queue-monitor',
        name: 'queues',
        panels: ['queue-monitor/queue-monitor-ui.js'],
        settings: { queueMonitor: true },
    },
    Object.fromEntries(
        SIZES.map((size) => [
            size,
            {
                records: size === 'empty' ? undefined : snapshots(size),
                // The panel puts itself up with the feature; its command would put it away
                drive: async () => {},
                expect: {
                    root: '#toolasha-queue-monitor',
                    min: 20,
                    has: size === 'empty' ? ['No other character data yet'] : [other(size)],
                    // The time its queue runs: 1,200 actions of six seconds, or ten trillion of them
                    ...(size === 'empty' ? {} : { match: [size === 'huge' ? '\\d{5,} years' : '1h 59m'] }),
                },
            },
        ])
    )
);

// Nothing brings it back once closed: it puts itself up at the start
for (const scene of scenes) scene.standing = true;

export default scenes;
