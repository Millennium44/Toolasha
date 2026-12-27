/**
 * Guild trial alerts.
 *
 * Driven the way the community-buff alerts are driven: a faked settings reader,
 * a faked notification service, and the status pushed in by hand — because in
 * production it is pushed in by the trials feature rather than watched for here.
 *
 * What is worth asserting is the transitions. A scheduled cycle re-reads its own
 * countdown every few seconds while the panel is open, so "announce once" is the
 * whole difficulty, and a cycle that finishes has already had its cards zeroed
 * by the time it says so — which is why the payout is kept as it goes past.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { resetServerClock, learnServerClock } from '../../core/server-clock.js';

const game = vi.hoisted(() => ({
    settings: {},
    values: {},
    sent: [],
    wsHandlers: {},
    tracker: null,
    meta: {},
    // The guild DTO's shape: an ISO string, compared as such
    week: '2026-09-29T00:00:00Z',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => (key in game.values ? game.values[key] : fallback),
        onSettingChange: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 7 } }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    guildXpTracker: () => game.tracker,
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.wsHandlers[type] = handler;
        },
        off: (type) => delete game.wsHandlers[type],
    },
}));
// Reassigned per-test (see "a delivery that reaches no channel...") so a test
// can simulate `notify()` failing to deliver without a second mock module.
let notifyImpl = (eventKey, message, options) => {
    game.sent.push({ eventKey, message, options });
    return { fired: true, channels: ['toast'] };
};

vi.mock('./notification-service.js', () => ({
    default: {
        notify: (...args) => notifyImpl(...args),
    },
}));

const {
    DEFAULT_LEAD_MINUTES,
    guildTrialAlerts,
    leadMinutes,
    MAX_LEAD_MINUTES,
    MIN_LEAD_MINUTES,
    AUDIENCE_SETTING,
    RESULTS_SETTING,
    resultsMessage,
    startAlertWanted,
    START_SETTING,
} = await import('./guild-trial-alerts.js');

const now = Date.parse('2026-08-05T15:00:00Z');

beforeEach(() => {
    game.settings = { [START_SETTING]: true, [RESULTS_SETTING]: true };
    game.values = {};
    game.sent = [];
    game.wsHandlers = {};
    game.tracker = {
        getMemberMeta: (id) => game.meta[id] || null,
        getCurrentWeekStartAt: () => game.week,
    };
    game.meta = {};
    notifyImpl = (eventKey, message, options) => {
        game.sent.push({ eventKey, message, options });
        return { fired: true, channels: ['toast'] };
    };
    guildTrialAlerts.initialized = false;
    guildTrialAlerts.reset();
    guildTrialAlerts.initialize();
});

describe('leadMinutes', () => {
    test('the setting, clamped to what the control offers', () => {
        expect(leadMinutes(() => 25)).toBe(25);
        expect(leadMinutes(() => 0)).toBe(MIN_LEAD_MINUTES);
        expect(leadMinutes(() => 9999)).toBe(MAX_LEAD_MINUTES);
        expect(leadMinutes(() => 'soon')).toBe(DEFAULT_LEAD_MINUTES);
    });
});

describe('a trial about to start', () => {
    test('nothing is said while it is further off than the lead time', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 2 * 3600_000, at: now });
        expect(game.sent).toEqual([]);
    });

    test('it is announced once inside the lead time, not on every redraw', () => {
        for (let tick = 0; tick < 5; tick += 1) {
            guildTrialAlerts.noteTrialStatus({
                phase: 'scheduled',
                startsInMs: 5 * 60_000 - tick * 1000,
                trials: ['Milking'],
                at: now + tick * 1000,
            });
        }

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('Guild trial starts in');
        expect(game.sent[0].message).toContain('Milking');
        // Five minutes, read as five minutes. `timeReadable` takes seconds, and
        // the countdown is milliseconds — handed over unconverted it announced
        // a ten-minute warning as "6 days 22 hours"
        expect(game.sent[0].message).toContain('5m');
        expect(game.sent[0].message).not.toMatch(/day/i);
    });

    test('a start seen once fires at the lead moment even after the panel shuts', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(now);
            // Seen half an hour out, well beyond the ten-minute lead: nothing yet,
            // and no further readings — the panel is closed from here on
            guildTrialAlerts.noteTrialStatus({
                phase: 'scheduled',
                startsInMs: 30 * 60_000,
                trials: ['Cheesesmithing'],
            });
            expect(game.sent).toEqual([]);

            // Time crosses into the lead window with no reading to prompt it
            vi.advanceTimersByTime(20 * 60_000);

            expect(game.sent).toHaveLength(1);
            expect(game.sent[0].message).toContain('Guild trial starts in');
            expect(game.sent[0].message).toContain('Cheesesmithing');
            expect(game.sent[0].message).toContain('10m');
        } finally {
            vi.useRealTimers();
        }
    });

    test('the scheduled timer stays quiet once the trial has already started', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(now);
            guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 30 * 60_000 });
            // The game announces the start over chat before the lead timer fires
            guildTrialAlerts.noteChatLine('The guild trials have begun!');
            game.sent = [];

            vi.advanceTimersByTime(30 * 60_000);
            expect(game.sent).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('the moment it actually starts is its own announcement', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 3 * 3600_000, at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'live', trials: ['Alchemy'], at: now + 1000 });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('has started');
        expect(game.sent[0].message).toContain('Alchemy');
    });

    test('a redraw of a running trial is not a start', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 5000 });
        expect(game.sent).toEqual([]);
    });

    test('a delivery that reaches no channel is retried on the next reading', () => {
        // Delivery failed once — no browser permission, tab not visible, no
        // toast surface — and notify() said so. The flag guarding "announce
        // once" must not be set from that failed attempt, or the cycle goes
        // silent for good even though the player was never actually told.
        notifyImpl = () => ({ fired: false, channels: [], reason: 'no channel available' });

        guildTrialAlerts.noteTrialStatus({
            phase: 'scheduled',
            startsInMs: 5 * 60_000,
            trials: ['Milking'],
            at: now,
        });
        expect(game.sent).toEqual([]);

        notifyImpl = (eventKey, message, options) => {
            game.sent.push({ eventKey, message, options });
            return { fired: true, channels: ['toast'] };
        };

        guildTrialAlerts.noteTrialStatus({
            phase: 'scheduled',
            startsInMs: 5 * 60_000 - 1000,
            trials: ['Milking'],
            at: now + 1000,
        });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('Guild trial starts in');
    });

    test('switched off, nothing is announced', () => {
        game.settings = { [START_SETTING]: false };
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 60_000, at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 1000 });
        expect(game.sent).toEqual([]);
    });
});

describe('the guild chat line', () => {
    // The signal the user asked for: it arrives whatever page they are on,
    // where the panel's own status is only read while somebody is looking at it
    test('the game saying so is the start', () => {
        game.wsHandlers.chat_message_received({ message: { m: 'The guild trials have begun!' } });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('has started');
    });

    test('the panel agreeing a moment later does not announce it twice', () => {
        guildTrialAlerts.noteChatLine('The guild trials have begun!');
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 1000 });

        expect(game.sent).toHaveLength(1);
    });

    test('ordinary chat is not a trial starting', () => {
        for (const line of ['begun the raid', 'anyone want to do trials later?', '']) {
            guildTrialAlerts.noteChatLine(line);
        }
        expect(game.sent).toEqual([]);
    });

    test('a player typing the words is not the game saying so', () => {
        const text = 'The guild trials have begun!';
        game.wsHandlers.chat_message_received({
            message: { m: text, sName: 'Joker', chan: '/chat_channel_types/general' },
        });
        game.wsHandlers.chat_message_received({ message: { m: text, sName: 'Joker', isSystemMessage: false } });
        expect(game.sent).toEqual([]);

        game.wsHandlers.chat_message_received({ message: { m: text, isSystemMessage: true } });
        expect(game.sent).toHaveLength(1);
    });

    test('history the client replays on load is not a start', () => {
        const hourAgo = new Date(Date.now() - 3600_000).toISOString();
        game.wsHandlers.chat_message_received({ message: { m: 'The guild trials have begun!', t: hourAgo } });
        expect(game.sent).toEqual([]);
    });

    test('the same line replayed after a reconnect is not announced again', () => {
        const line = { m: 'The guild trials have begun!', isSystemMessage: true, t: new Date().toISOString() };
        game.wsHandlers.chat_message_received({ message: line });
        game.wsHandlers.chat_message_received({ message: { ...line } });
        expect(game.sent).toHaveLength(1);

        // A later cycle's line is a new start
        game.wsHandlers.chat_message_received({
            message: { ...line, t: new Date(Date.now() + 7 * 86400_000).toISOString() },
        });
        expect(game.sent).toHaveLength(2);
    });

    test('a start line replayed after a character switch is history, not a second start', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(now);
            guildTrialAlerts.initialized = false;
            guildTrialAlerts.initialize();

            // The cycle begins an hour into the session and is announced live
            vi.setSystemTime(now + 3600_000);
            const line = { m: 'The guild trials have begun!', isSystemMessage: true, t: new Date().toISOString() };
            game.wsHandlers.chat_message_received({ message: line });
            expect(game.sent).toHaveLength(1);

            // An hour later the player switches character; the new connection replays the guild's chat
            vi.setSystemTime(now + 2 * 3600_000);
            guildTrialAlerts.reset();
            game.wsHandlers.chat_message_received({ message: { ...line } });
            expect(game.sent).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a line that reached no channel is delivered when it is replayed', () => {
        const line = { m: 'The guild trials have begun!', isSystemMessage: true, t: new Date().toISOString() };
        notifyImpl = () => ({ fired: false, channels: [], reason: 'no channel available' });
        game.wsHandlers.chat_message_received({ message: line });

        notifyImpl = (eventKey, message, options) => {
            game.sent.push({ eventKey, message, options });
            return { fired: true, channels: ['toast'] };
        };
        game.wsHandlers.chat_message_received({ message: { ...line } });
        expect(game.sent).toHaveLength(1);
    });

    test('switched off, the line passes quietly', () => {
        game.settings = { [START_SETTING]: false };
        guildTrialAlerts.noteChatLine('The guild trials have begun!');
        expect(game.sent).toEqual([]);
    });
});

describe('the results', () => {
    test('carry what the panel worked out, points and both token figures', () => {
        expect(resultsMessage({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 })).toBe(
            'Guild trial finished — 2,880 Guild Points, 1,320 tokens for every eligible member, 1,980 if you took part.'
        );
    });

    test('a payout nobody measured still says the trial finished', () => {
        expect(resultsMessage(null)).toBe('The guild trial has finished.');
    });

    test('announced on the transition to completed, from the payout kept while it ran', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 });

        // The cards are zeroed by the time the header says Completed, so a
        // payout read at that moment would be nothing
        guildTrialAlerts.notePayout({ guildPoints: 0, eligibleTokens: 0, participantTokens: 0 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 60_000 });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('2,880 Guild Points');
        expect(game.sent[0].options.title).toBe('Guild trial finished');
    });

    test('a finished cycle payout is not reported again as the next cycle one', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 60_000 });

        // Next week, no live reading of the payout is ever taken
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', at: now + 7 * 86_400_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 7 * 86_400_000 + 3_600_000 });

        expect(game.sent).toHaveLength(2);
        expect(game.sent[1].message).toBe('The guild trial has finished.');
    });

    test('a phase that flickers after the results were told does not tell them again', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 60_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 65_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 70_000 });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toContain('2,880');
    });

    test('a later cycle seen only while live still gets its results alert', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 60_000 });

        // The next day's cycle, with its scheduled phase never on screen
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 86_400_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 86_400_000 + 3_600_000 });

        expect(game.sent).toHaveLength(2);
    });

    test('a payout read in a cycle whose end went unseen is not the next cycle result', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 }, now);

        // The panel was shut through that cycle's end; the next one is seen from scheduled
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', at: now + 86_400_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 86_400_000 + 600_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 86_400_000 + 3_600_000 });

        // The started alert, then the results with no payout to report
        const results = game.sent.filter((sent) => sent.options.title === 'Guild trial finished');
        expect(results).toHaveLength(1);
        expect(results[0].message).toBe('The guild trial has finished.');
    });

    test('the previous cycle payout drawn while the next one is scheduled is not kept', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 }, now);
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 60_000 });

        // The panel's render order: the lifecycle first, then the payout block,
        // which still draws the finished cycle's record
        const next = now + 86_400_000;
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', at: next });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 }, next);
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: next + 3_600_000 });

        const results = game.sent.filter((sent) => sent.options.title === 'Guild trial finished');
        expect(results).toHaveLength(2);
        expect(results[1].message).toBe('The guild trial has finished.');
    });

    test('a payout older than a cycle is dropped even when the scheduled phase was never seen', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.notePayout({ guildPoints: 2880, eligibleTokens: 1320, participantTokens: 1980 }, now);

        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now + 86_400_000 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 86_400_000 + 3_600_000 });

        expect(game.sent).toHaveLength(1);
        expect(game.sent[0].message).toBe('The guild trial has finished.');
    });

    test('a panel that was already showing completed announces nothing', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now });
        expect(game.sent).toEqual([]);
    });

    test('switched off, the transition passes quietly', () => {
        game.settings = { [RESULTS_SETTING]: false };
        guildTrialAlerts.noteTrialStatus({ phase: 'live', at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed', at: now + 1000 });
        expect(game.sent).toEqual([]);
    });
});

describe('resetting', () => {
    test('a character switch forgets the cycle, so the next one announces cleanly', () => {
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 60_000, at: now });
        expect(game.sent).toHaveLength(1);

        guildTrialAlerts.reset();
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 60_000, at: now + 600_000 });

        expect(game.sent).toHaveLength(2);
    });

    test('nonsense in is nothing out', () => {
        expect(guildTrialAlerts.noteTrialStatus()).toBeNull();
        expect(guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: null })).toBeNull();
        expect(game.sent).toEqual([]);
    });
});

/**
 * The teardown half, which had no caller at all until Guild Trials grew one.
 *
 * The chat listener is what makes the "a trial has begun" alert work with the
 * guild page shut, so nothing on the character-switch path removes it —
 * `reset()` drops the pending start timer and deliberately leaves the listener
 * up. That makes `cleanup()` the only thing that can stop it, and for a while
 * nothing called it: turning Guild Trials off left the alert firing.
 */
describe('stopping the alerts', () => {
    test('cleanup takes the chat listener off', () => {
        expect(game.wsHandlers.chat_message_received).toBeTypeOf('function');

        guildTrialAlerts.cleanup();

        expect(game.wsHandlers.chat_message_received).toBeUndefined();
        expect(guildTrialAlerts.initialized).toBe(false);
    });

    test('cleaning up twice, or before anything started, is not an error', () => {
        expect(() => guildTrialAlerts.cleanup()).not.toThrow();
        expect(() => guildTrialAlerts.cleanup()).not.toThrow();
    });

    test('and it can be started again afterwards', () => {
        guildTrialAlerts.cleanup();
        guildTrialAlerts.initialize();

        expect(game.wsHandlers.chat_message_received).toBeTypeOf('function');
    });
});

describe('who the start alerts are for', () => {
    const soon = { phase: 'scheduled', startsInMs: 5 * 60_000, at: now };

    test('guild-wide mode alerts whatever the sign-up says', () => {
        game.meta = { 7: { signupWeekStartAt: '2026-09-29T00:00:00Z' } };
        guildTrialAlerts.noteTrialStatus(soon);
        expect(game.sent).toHaveLength(1);
    });

    test('signed-up mode alerts a character signed up this week, for either kind', () => {
        game.values[AUDIENCE_SETTING] = 'signedUp';
        game.meta = {
            7: { signupWeekStartAt: '2026-09-29T00:00:00Z', signedUpCombatTrialHrid: '/guild_combat/swarm' },
        };
        guildTrialAlerts.noteTrialStatus(soon);
        guildTrialAlerts.noteChatLine('The guild trials have begun!');
        expect(game.sent).toHaveLength(2);
    });

    test('signed-up mode stays quiet with no sign-up or a stale one, start and started alike', () => {
        game.values[AUDIENCE_SETTING] = 'signedUp';
        // What the tracker holds for a member with no sign-up at all
        game.meta = { 7: { signupWeekStartAt: null, signedUpSkillingTrialHrid: '', signedUpCombatTrialHrid: '' } };
        guildTrialAlerts.noteTrialStatus(soon);
        guildTrialAlerts.noteChatLine('The guild trials have begun!');
        game.meta = {
            7: { signupWeekStartAt: '2026-09-22T00:00:00Z', signedUpSkillingTrialHrid: '/guild_skilling/cooking' },
        };
        guildTrialAlerts.noteTrialStatus(soon);
        expect(game.sent).toEqual([]);
    });

    test('signed-up mode still alerts when membership is unknown', () => {
        game.values[AUDIENCE_SETTING] = 'signedUp';
        expect(startAlertWanted()).toBe(true);
        game.tracker = null;
        expect(startAlertWanted()).toBe(true);
    });

    test('the results alert ignores the audience setting', () => {
        game.values[AUDIENCE_SETTING] = 'signedUp';
        guildTrialAlerts.noteTrialStatus({ phase: 'live' });
        guildTrialAlerts.notePayout({ guildPoints: 500 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed' });
        expect(game.sent.some((entry) => entry.options.title === 'Guild trial finished')).toBe(true);
    });
});

describe('with the Guild Trials feature these alerts depend on switched off', () => {
    test('nothing is said at once, for a start or a result', () => {
        game.settings.guildTrialsInfo = false;
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 5 * 60_000, at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'live' });
        guildTrialAlerts.notePayout({ guildPoints: 500 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed' });
        expect(game.sent).toEqual([]);
    });

    test('switched on by name, both are said', () => {
        game.settings.guildTrialsInfo = true;
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 5 * 60_000, at: now });
        guildTrialAlerts.noteTrialStatus({ phase: 'live' });
        guildTrialAlerts.notePayout({ guildPoints: 500 });
        guildTrialAlerts.noteTrialStatus({ phase: 'completed' });
        expect(game.sent.length).toBeGreaterThanOrEqual(2);
    });
});

describe.each([
    ['a right clock', 0],
    ['a clock 3 hours fast', 3 * 3_600_000],
    ['a clock 3 hours slow', -3 * 3_600_000],
])('server stamps on %s', (_name, skew) => {
    const SERVER = Date.parse('2026-12-20T12:00:00.000Z');
    const at = (ms) => new Date(SERVER + ms).toISOString();
    /** The device reads `skew` off the server, and has heard the server's time once */
    const learn = () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        learnServerClock(SERVER);
    };

    beforeEach(() => {
        learn();
        guildTrialAlerts.initialized = false;
        guildTrialAlerts.reset();
        guildTrialAlerts.initialize();
        game.sent = [];
    });
    afterEach(() => {
        resetServerClock();
        vi.useRealTimers();
    });

    const line = (ms) => ({ message: { m: 'The guild trials have begun!', isSystemMessage: true, t: at(ms) } });

    test('the start line sent now is announced', () => {
        game.wsHandlers.chat_message_received(line(0));

        expect(game.sent).toHaveLength(1);
    });

    test('a replayed start line from an hour ago is not', () => {
        game.wsHandlers.chat_message_received(line(-3_600_000));

        expect(game.sent).toHaveLength(0);
    });
});

describe('the sign-up alert rides on this one', () => {
    test('it starts and stops with it, and hears the panel’s countdown and kind', async () => {
        const { default: signup } = await import('./guild-trial-signup-alert.js');
        const note = vi.spyOn(signup, 'notePanel');
        expect(signup.started).toBe(true);
        guildTrialAlerts.noteTrialStatus({ phase: 'scheduled', startsInMs: 3600_000, kind: 'combat', at: now });
        expect(note).toHaveBeenCalledWith({ startsInMs: 3600_000, kind: 'combat', at: now });
        guildTrialAlerts.cleanup();
        expect(signup.started).toBe(false);
        note.mockRestore();
    });
});
