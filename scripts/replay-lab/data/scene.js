/**
 * What every replay lab data builder shares: the sizes, the scene's clock, the one made-up character and the made-up
 * names. Plain ES module with no Node or src imports, so the live page can load it in a browser too.
 */

/** `normal` is a level 100 character; `huge` runs numbers to 10^13; `long` uses the longest names the game allows */
export const SIZES = ['empty', 'normal', 'huge', 'long'];

/** The scene's time. Nothing here reads the real clock; the page's clock should be set to this */
export const SCENE_NOW = Date.UTC(2026, 11, 27, 12, 0, 0);

export const DAY_MS = 24 * 60 * 60 * 1000;

export const CHARACTER_ID = 900001;
export const GUILD_ID = 900700;
export const PARTY_ID = 900800;

/** The game's own input limits, read off the client: character 16, guild 20, loadout 20 */
export const NAME_LIMITS = { character: 16, guild: 20, loadout: 20 };

export const NAMES = {
    character: 'FixtureChar',
    longCharacter: 'WMWMWMWMWMWMWMWM',
    guild: 'FixtureGuild',
    longGuild: 'MWMWMWMWMWMWMWMWMWMW',
    members: ['FixtureMemberOne', 'FixtureTwo', 'WWWWWWWWWWWWWWWW'],
    loadout: 'Fixture Fighting',
    /** Two loadouts carry this one */
    twinLoadout: 'Fixture Twin',
    longLoadout: 'FixtureLoadoutNoGaps',
};

/** Every string a builder may put under a `name` field */
export const MADE_UP_NAMES = new Set(Object.values(NAMES).flat());

/**
 * @param {string} size
 * @returns {string} The size
 */
export function assertSize(size) {
    if (!SIZES.includes(size)) throw new Error(`replay lab: unknown size ${size}`);
    return size;
}

/**
 * @param {number} ms
 * @returns {string} The time as the game writes it
 */
export const iso = (ms) => new Date(ms).toISOString();
