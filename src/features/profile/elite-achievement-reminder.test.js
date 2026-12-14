/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { fakeWebSocketHook, settingValues, mockGetInitClientData } = vi.hoisted(() => {
    const listeners = new Map();
    return {
        settingValues: { eliteAchievementReminder: true, eliteAchievementReminderMessage: null },
        mockGetInitClientData: vi.fn(),
        fakeWebSocketHook: {
            on: (event, handler) => {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(handler);
            },
            off: (event, handler) => {
                listeners.get(event)?.delete(handler);
            },
            emit: (event, data) => {
                for (const handler of Array.from(listeners.get(event) || [])) handler(data);
            },
            listenerCount: (event) => listeners.get(event)?.size || 0,
        },
    };
});

vi.mock('../../core/websocket.js', () => ({ default: fakeWebSocketHook }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn((key) => settingValues[key] ?? true),
        getSettingValue: vi.fn((key, def) => settingValues[key] ?? def),
        onSettingChange: vi.fn(),
    },
}));

vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: mockGetInitClientData } }));

let capturedMutationCallback = null;
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: vi.fn((_element, callback) => {
        capturedMutationCallback = callback;
        return vi.fn();
    }),
}));

import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import eliteAchievementReminder, { isEliteTierIncomplete } from './elite-achievement-reminder.js';

const achievementDetailMap = {
    '/achievements/elite_a': { tierHrid: '/achievement_tiers/elite' },
    '/achievements/elite_b': { tierHrid: '/achievement_tiers/elite' },
    '/achievements/novice_a': { tierHrid: '/achievement_tiers/novice' },
};

describe('isEliteTierIncomplete', () => {
    test('returns true when at least one Elite achievement is not completed', () => {
        const characterAchievements = [
            { achievementHrid: '/achievements/elite_a', isCompleted: true },
            { achievementHrid: '/achievements/elite_b', isCompleted: false },
            { achievementHrid: '/achievements/novice_a', isCompleted: true },
        ];
        expect(isEliteTierIncomplete(characterAchievements, achievementDetailMap)).toBe(true);
    });

    test('returns false when all Elite achievements are completed', () => {
        const characterAchievements = [
            { achievementHrid: '/achievements/elite_a', isCompleted: true },
            { achievementHrid: '/achievements/elite_b', isCompleted: true },
        ];
        expect(isEliteTierIncomplete(characterAchievements, achievementDetailMap)).toBe(false);
    });

    test('returns false when data is missing rather than throwing', () => {
        expect(isEliteTierIncomplete(null, achievementDetailMap)).toBe(false);
        expect(isEliteTierIncomplete([], null)).toBe(false);
    });
});

// Hashed suffixes on purpose: the game ships CSS-module class names with a
// rebuild-specific hash, and the feature has to find these by prefix.
// The LIVE structure: the profile modal is SharableProfile's own container —
// no generic Modal_ classes anywhere, and "modalContent" spelt with a
// lowercase m, which a case-sensitive [class*="Modal"] never matches. This is
// the markup that shipped while the icon silently failed to draw.
function buildProfileModal() {
    document.body.innerHTML = `
        <div class="SharableProfile_modalContainer__1x9Qp">
            <div class="SharableProfile_modalContent__2k8Wd">
                <div class="SharableProfile_sharableProfile__1Kd0z">
                    <div class="SharableProfile_header__2FyXq">
                        <div class="CharacterName_characterName__1amXp">
                            <div class="CharacterName_name__1amXo"><span>siuuuuuuuuu</span></div>
                        </div>
                    </div>
                    <div class="TabsComponent_tabPanelsContainer__30_HJ">
                        <div class="SharableProfile_overviewTab__W4dCV"></div>
                    </div>
                </div>
            </div>
        </div>
        <div class="Chat_chatInputContainer__2euR8"><input value="" /></div>
    `;
}

function buildProfileData(characterAchievements) {
    return {
        profile: {
            sharableCharacter: { name: 'siuuuuuuuuu' },
            characterAchievements,
        },
    };
}

describe('elite-achievement-reminder — icon injection', () => {
    beforeEach(() => {
        settingValues.eliteAchievementReminder = true;
        settingValues.eliteAchievementReminderMessage = null;
        mockGetInitClientData.mockReturnValue({ achievementDetailMap });
    });

    afterEach(() => {
        eliteAchievementReminder.disable();
        document.body.innerHTML = '';
        capturedMutationCallback = null;
        vi.useRealTimers();
    });

    test('injects the icon next to the name when Elite achievements are incomplete', async () => {
        buildProfileModal();
        const profileData = buildProfileData([
            { achievementHrid: '/achievements/elite_a', isCompleted: false },
            { achievementHrid: '/achievements/elite_b', isCompleted: true },
        ]);

        await eliteAchievementReminder.handleProfileShared(profileData);

        const icon = document.querySelector('#mwi-elite-achievement-reminder-icon');
        expect(icon).not.toBeNull();
        expect(icon.closest('[class*="CharacterName_characterName"]')).not.toBeNull();
    });

    test('does not inject the icon when Elite achievements are already complete', async () => {
        buildProfileModal();
        const profileData = buildProfileData([
            { achievementHrid: '/achievements/elite_a', isCompleted: true },
            { achievementHrid: '/achievements/elite_b', isCompleted: true },
        ]);

        await eliteAchievementReminder.handleProfileShared(profileData);

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).toBeNull();
    });

    test('does nothing when the feature setting is disabled', async () => {
        settingValues.eliteAchievementReminder = false;
        buildProfileModal();
        const profileData = buildProfileData([{ achievementHrid: '/achievements/elite_a', isCompleted: false }]);

        await eliteAchievementReminder.handleProfileShared(profileData);

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).toBeNull();
    });

    test('clicking the icon fills the chat input with the configured whisper and does not submit', async () => {
        settingValues.eliteAchievementReminderMessage = 'Be Elite. Do your Elite achievements.';
        buildProfileModal();
        const profileData = buildProfileData([{ achievementHrid: '/achievements/elite_a', isCompleted: false }]);
        await eliteAchievementReminder.handleProfileShared(profileData);

        const icon = document.querySelector('#mwi-elite-achievement-reminder-icon');
        icon.dispatchEvent(new Event('click', { bubbles: true }));

        const chatInput = document.querySelector('[class*="Chat_chatInputContainer"] input');
        expect(chatInput.value).toBe('/w siuuuuuuuuu Be Elite. Do your Elite achievements.');
    });

    test('removes the icon and unregisters the mutation watcher once the profile modal closes', async () => {
        buildProfileModal();
        const profileData = buildProfileData([{ achievementHrid: '/achievements/elite_a', isCompleted: false }]);
        await eliteAchievementReminder.handleProfileShared(profileData);

        expect(eliteAchievementReminder.currentIcon).not.toBeNull();
        const unregister = createMutationWatcher.mock.results.at(-1).value;

        document.querySelector('[class*="SharableProfile_modalContent"]').remove();
        capturedMutationCallback();

        expect(eliteAchievementReminder.currentIcon).toBeNull();
        expect(unregister).toHaveBeenCalledTimes(1);
    });

    test('clears a stale icon when the next shared profile in the same modal is already complete', async () => {
        buildProfileModal();
        const incompleteProfile = buildProfileData([{ achievementHrid: '/achievements/elite_a', isCompleted: false }]);
        await eliteAchievementReminder.handleProfileShared(incompleteProfile);
        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).not.toBeNull();

        // The game re-shares a different player's profile into the *same* modal
        // (no removal in between, so the cleanup observer never fires).
        const completeProfile = buildProfileData([
            { achievementHrid: '/achievements/elite_a', isCompleted: true },
            { achievementHrid: '/achievements/elite_b', isCompleted: true },
        ]);
        await eliteAchievementReminder.handleProfileShared(completeProfile);

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).toBeNull();
        expect(eliteAchievementReminder.currentIcon).toBeNull();
    });

    test('initialize -> disable -> initialize registers exactly one profile_shared listener', () => {
        eliteAchievementReminder.initialize();
        eliteAchievementReminder.disable();
        eliteAchievementReminder.initialize();

        expect(fakeWebSocketHook.listenerCount('profile_shared')).toBe(1);
    });

    test('a pending incomplete profile cannot add an icon to a newer complete profile', async () => {
        vi.useFakeTimers();
        const pending = eliteAchievementReminder.handleProfileShared(buildProfileData([]));

        await eliteAchievementReminder.handleProfileShared(
            buildProfileData([
                { achievementHrid: '/achievements/elite_a', isCompleted: true },
                { achievementHrid: '/achievements/elite_b', isCompleted: true },
            ])
        );
        buildProfileModal();
        await vi.advanceTimersByTimeAsync(100);
        await pending;

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).toBeNull();
    });

    test('disable and re-enable invalidate a pending profile before its modal arrives', async () => {
        vi.useFakeTimers();
        eliteAchievementReminder.initialize();
        const pending = eliteAchievementReminder.handleProfileShared(buildProfileData([]));

        eliteAchievementReminder.disable();
        eliteAchievementReminder.initialize();
        buildProfileModal();
        await vi.advanceTimersByTimeAsync(100);
        await pending;

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).toBeNull();
    });

    test('a newer profile keeps its own whisper recipient when an older wait resolves later', async () => {
        let resolveOld;
        const oldPanel = new Promise((resolve) => {
            resolveOld = resolve;
        });
        const wait = vi.spyOn(eliteAchievementReminder, 'waitForProfilePanel').mockReturnValueOnce(oldPanel);
        try {
            const older = buildProfileData([]);
            older.profile.sharableCharacter.name = 'OlderPlayer';
            const pending = eliteAchievementReminder.handleProfileShared(older);

            buildProfileModal();
            await eliteAchievementReminder.handleProfileShared(buildProfileData([]));
            resolveOld(document.querySelector('[class*="SharableProfile_overviewTab"]'));
            await pending;
            document.querySelector('#mwi-elite-achievement-reminder-icon').click();

            expect(document.querySelector('[class*="Chat_chatInputContainer"] input').value).toBe(
                '/w siuuuuuuuuu Be Elite. Do your Elite achievements.'
            );
        } finally {
            wait.mockRestore();
        }
    });

    test('replacing and disabling the reminder disconnect its body watcher', async () => {
        buildProfileModal();
        await eliteAchievementReminder.handleProfileShared(buildProfileData([]));
        const firstUnregister = createMutationWatcher.mock.results.at(-1).value;
        const oldCallback = capturedMutationCallback;

        await eliteAchievementReminder.handleProfileShared(buildProfileData([]));
        const secondUnregister = createMutationWatcher.mock.results.at(-1).value;
        expect(firstUnregister).toHaveBeenCalledTimes(1);
        oldCallback();
        expect(eliteAchievementReminder.currentIcon).not.toBeNull();

        eliteAchievementReminder.disable();
        expect(secondUnregister).toHaveBeenCalledTimes(1);
        expect(eliteAchievementReminder.currentIcon).toBeNull();
    });
});

describe('elite-achievement-reminder — background profile fetches', () => {
    const incomplete = [{ achievementHrid: '/achievements/elite_a', isCompleted: false }];

    beforeEach(() => {
        settingValues.eliteAchievementReminder = true;
        settingValues.eliteAchievementReminderMessage = null;
        mockGetInitClientData.mockReturnValue({ achievementDetailMap });
    });

    afterEach(() => {
        eliteAchievementReminder.disable();
        document.body.innerHTML = '';
        capturedMutationCallback = null;
        vi.useRealTimers();
    });

    test('another player fetched in the background neither clears nor takes over the open profile icon', async () => {
        vi.useFakeTimers();
        buildProfileModal();
        await eliteAchievementReminder.handleProfileShared(buildProfileData(incomplete));
        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).not.toBeNull();

        const background = buildProfileData(incomplete);
        background.profile.sharableCharacter.name = 'Guildmate';
        const pending = eliteAchievementReminder.handleProfileShared(background);
        await vi.advanceTimersByTimeAsync(2500);
        await pending;

        expect(document.querySelectorAll('#mwi-elite-achievement-reminder-icon')).toHaveLength(1);
        document.querySelector('#mwi-elite-achievement-reminder-icon').click();
        expect(document.querySelector('[class*="Chat_chatInputContainer"] input').value).toBe(
            '/w siuuuuuuuuu Be Elite. Do your Elite achievements.'
        );
    });

    test('a complete background profile does not clear the open profile icon', async () => {
        vi.useFakeTimers();
        buildProfileModal();
        await eliteAchievementReminder.handleProfileShared(buildProfileData(incomplete));

        const background = buildProfileData([
            { achievementHrid: '/achievements/elite_a', isCompleted: true },
            { achievementHrid: '/achievements/elite_b', isCompleted: true },
        ]);
        background.profile.sharableCharacter.name = 'Guildmate';
        const pending = eliteAchievementReminder.handleProfileShared(background);
        await vi.advanceTimersByTimeAsync(2500);
        await pending;

        expect(document.querySelector('#mwi-elite-achievement-reminder-icon')).not.toBeNull();
    });

    test('a switch to another player in the open modal moves the icon to the new name', async () => {
        vi.useFakeTimers();
        buildProfileModal();
        await eliteAchievementReminder.handleProfileShared(buildProfileData(incomplete));

        const next = buildProfileData(incomplete);
        next.profile.sharableCharacter.name = 'Guildmate';
        const pending = eliteAchievementReminder.handleProfileShared(next);
        // The modal catches up with the payload a moment later
        await vi.advanceTimersByTimeAsync(300);
        document.querySelector('[class*="CharacterName_name"] span').textContent = 'Guildmate';
        await vi.advanceTimersByTimeAsync(200);
        await pending;

        document.querySelector('#mwi-elite-achievement-reminder-icon').click();
        expect(document.querySelector('[class*="Chat_chatInputContainer"] input').value).toBe(
            '/w Guildmate Be Elite. Do your Elite achievements.'
        );
    });
    test('a background profile that cancels a pending switch removes the previous player icon', async () => {
        vi.useFakeTimers();
        buildProfileModal();
        await eliteAchievementReminder.handleProfileShared(buildProfileData(incomplete));

        const bob = buildProfileData(incomplete);
        bob.profile.sharableCharacter.name = 'Bob';
        const pendingBob = eliteAchievementReminder.handleProfileShared(bob);
        // The modal shows Bob, then a background payload for Carol cancels Bob's wait before it polls
        document.querySelector('[class*="CharacterName_name"] span').textContent = 'Bob';
        const carol = buildProfileData(incomplete);
        carol.profile.sharableCharacter.name = 'Carol';
        const pendingCarol = eliteAchievementReminder.handleProfileShared(carol);
        await vi.advanceTimersByTimeAsync(2500);
        await pendingBob;
        await pendingCarol;

        // The first player's icon (and its whisper) must not stay on Bob's profile
        const icon = document.querySelector('#mwi-elite-achievement-reminder-icon');
        if (icon) {
            icon.click();
            expect(document.querySelector('[class*="Chat_chatInputContainer"] input').value).not.toContain(
                'siuuuuuuuuu'
            );
        }
    });
});
