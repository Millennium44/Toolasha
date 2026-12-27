/**
 * Settings offered only beside TrialMaxxing: hidden without it, asked each time, and left to the player by presets.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { getSettingDefinition } from '../../core/settings-schema.js';
import { LEFT_OUT, presetTargetIds, SETTING_PRESETS } from './setting-presets.js';
import { NOTIFICATION_SETTING_KEYS } from '../notifications/notification-service.js';

const SWITCHES = ['notifications_trialSignup', 'notifications_trialGearGuard'];
const ALL = [...SWITCHES, 'notifications_trialSignupHours'];

afterEach(() => delete globalThis.__TRIAL_MAXING__);

describe('settings that need TrialMaxxing', () => {
    test('are hidden without it and shown once it has started, without a rebuild', () => {
        for (const id of ALL) expect(getSettingDefinition(id).hidden, id).toBe(true);
        for (const id of SWITCHES) expect(presetTargetIds()).not.toContain(id);
        globalThis.__TRIAL_MAXING__ = {};
        for (const id of ALL) expect(getSettingDefinition(id).hidden, id).toBe(false);
        for (const id of SWITCHES) expect(presetTargetIds()).toContain(id);
    });

    test('ship on, are left out of every preset and ask for notification permission', () => {
        for (const id of SWITCHES) {
            expect(getSettingDefinition(id).default, id).toBe(true);
            expect(LEFT_OUT[id], id).toBeTruthy();
            for (const preset of SETTING_PRESETS) expect(preset.settings || []).not.toContain(id);
            expect(NOTIFICATION_SETTING_KEYS).toContain(id);
        }
    });
});
