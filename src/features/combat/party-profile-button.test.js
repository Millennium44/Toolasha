/** @vitest-environment happy-dom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const hoisted = vi.hoisted(() => ({ callback: null, openPlayerProfile: vi.fn(() => true) }));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (key, classes, cb) => {
            hoisted.callback = cb;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => 'Me' } }));
vi.mock('../../core/config.js', () => ({ default: { COLOR_ACCENT: '#fff' } }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: hoisted.openPlayerProfile,
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

import feature from './party-profile-button.js';

function renderPopup(name) {
    document.body.innerHTML = `<div class="popup"><div>${name} - Lv.100</div>
        <div role="tablist"><button>Battle Info</button><button>Stats</button></div></div>`;
}

describe('party profile button', () => {
    beforeEach(() => {
        hoisted.openPlayerProfile.mockClear();
        feature.initialize();
    });
    afterEach(() => feature.cleanup());

    it('opens the profile of the player the row currently shows after the row is reused', () => {
        renderPopup('Alice');
        hoisted.callback();
        document.getElementById('toolasha-party-profile-button').click();
        expect(hoisted.openPlayerProfile).toHaveBeenLastCalledWith('Alice', expect.anything());

        // The game keeps the row and swaps the header to another player.
        document.querySelector('.popup > div').textContent = 'Bob - Lv.90';
        hoisted.callback();
        const buttons = document.querySelectorAll('#toolasha-party-profile-button');
        expect(buttons.length).toBe(1);
        buttons[0].click();
        expect(hoisted.openPlayerProfile).toHaveBeenLastCalledWith('Bob', expect.anything());
    });

    it('does not duplicate the button for the same player', () => {
        renderPopup('Alice');
        hoisted.callback();
        const first = document.getElementById('toolasha-party-profile-button');
        hoisted.callback();
        expect(document.getElementById('toolasha-party-profile-button')).toBe(first);
    });

    it('removes the stale button when the row now shows the local player', () => {
        renderPopup('Alice');
        hoisted.callback();
        document.querySelector('.popup > div').textContent = 'Me - Lv.100';
        hoisted.callback();
        expect(document.getElementById('toolasha-party-profile-button')).toBeNull();
    });
});
