/**
 * Scenes for src/features/profile panels. The combat score opens beside the game's profile window: the window is a
 * stand-in, and the `profile_shared` message is built from the login with the fields the score reads (from the code,
 * not from a recorded message).
 */
import { CHARACTER_ID, NAMES } from '../data/scene.js';
import { buildLogin } from '../data/login.js';
import { command, sizedScenes, SIZES } from './helpers-b.js';
import { playerName } from './combat-feed.js';

const SCORE = '#toolasha-buildScore-panel';
const score = sizedScenes(
    { folder: 'profile', name: 'build-score', panels: ['profile/build-score-panel.js'] },
    Object.fromEntries(
        // The panel names items, never the character, so long names cannot reach it
        SIZES.filter((size) => size !== 'long').map((size) => [
            size,
            {
                drive: command('Build Score'),
                expect: {
                    root: SCORE,
                    min: 100,
                    wait: 20000,
                    // A build that holds nothing to price is shown its scores of zero
                    has: size === 'empty' ? ['Combat Score 0.0', 'Skiller Score 0.0'] : ['Combat Score', 'Equipment'],
                    ...(size === 'huge' ? { match: ['\\d{7,}'] } : {}),
                },
            },
        ])
    )
);

const modal = (name) => `<div class="Modal_modalContent__x"><div class="SharableProfile_overviewTab__x">
<div class="SharableProfile_header__x"><div class="CharacterName_name__x" data-name="${name}">${name}</div></div>
</div></div>`;

const profileOf = (size) => {
    const login = buildLogin(size);
    const name = playerName(size);
    return {
        type: 'profile_shared',
        profile: {
            sharableCharacter: { ...login.character, id: CHARACTER_ID, name },
            characterSkills: login.characterSkills,
            wearableItemMap: Object.fromEntries(
                login.characterItems
                    .filter((item) => !item.itemLocationHrid.endsWith('/inventory'))
                    .map((item) => [item.itemLocationHrid, item])
            ),
            equippedAbilities: login.characterAbilities.filter((ability) => ability.slotNumber > 0),
            characterHouseRoomMap: login.characterHouseRoomMap,
        },
    };
};

const COMBAT_SCORE = '#mwi-combat-score-panel';
const combat = ['normal', 'long'].flatMap((size) =>
    sizedScenes(
        {
            folder: 'profile',
            name: 'combat-score',
            panels: ['profile/combat-score.js'],
            // Checked at the start, before any profile is open
            undrawn: ['combatScore'],
            body: modal(size === 'long' ? NAMES.longCharacter : NAMES.character),
        },
        {
            [size]: {
                drive: (handle) => handle.send(profileOf(size)),
                expect: { root: COMBAT_SCORE, min: 60, wait: 20000, has: [playerName(size), 'Score'] },
            },
        }
    )
);

export default [...score, ...combat];
