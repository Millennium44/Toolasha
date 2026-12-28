/** Scenes for src/features/collection: the optimizer block it puts in the game's Collections tab (a stand-in) */
import { iso, SCENE_NOW } from '../data/scene.js';
import { buildCollectionRow, buildCollectionsUpdated } from '../../../src/__fixtures__/wire/collections-updated.js';
import { insert, sizedScenes } from './helpers-b.js';

const COLLECTIONS = `<div class="AchievementsPanel_collections__x" style="width: 700px">
<div class="AchievementsPanel_controls__x">Collections</div><div class="AchievementsPanel_categories__x"></div></div>`;

const ITEMS = ['cheese', 'milk', 'log', 'apple', 'cheese_sword', 'egg'];
const counts = { empty: 0, normal: 1200, huge: 1e13 };
/** The points those counts of the six items add up to */
const points = { empty: 0, normal: 60, huge: 630 };

export default sizedScenes(
    {
        folder: 'collection',
        name: 'optimizer',
        panels: ['collection/collection-optimizer.js'],
        settings: { collectionOptimizer: true },
    },
    Object.fromEntries(
        ['empty', 'normal', 'huge'].map((size) => [
            size,
            {
                drive: async (handle) => {
                    await handle.run(insert, COLLECTIONS);
                    const rows = ITEMS.map((name) =>
                        buildCollectionRow({ itemHrid: `/items/${name}`, count: counts[size] })
                    );
                    await handle.send(buildCollectionsUpdated(rows, { t: iso(SCENE_NOW) }));
                },
                expect: {
                    root: '[class*="AchievementsPanel_collections"]',
                    min: 80,
                    wait: 20000,
                    // Every state draws 'No priced route', so only the header's total tells them apart
                    match: [`(?<!\\d)${points[size]} points`],
                },
            },
        ])
    )
);
