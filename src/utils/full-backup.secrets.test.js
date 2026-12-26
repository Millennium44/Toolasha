/**
 * A full backup holds the settings maps whole, credentials included: what the player is told of it, over the real
 * storage and settings modules.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import storage from '../core/storage.js';
import settingsStorage from '../core/settings-storage.js';
import { createFakeDb } from '../__fixtures__/fake-idb.js';
import { exportEverythingJSON } from './full-backup.js';

const token = { id: 'sync_token', type: 'password', value: 'ghp_mine' };
const passphrase = { id: 'sync_passphrase', type: 'password', value: 'words' };
let fake;
const open = (rows) => {
    fake = createFakeDb(rows);
    storage.db = fake.db;
};

beforeEach(() => {
    for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
    storage.db = null;
    vi.restoreAllMocks();
});

describe('the notice for a saved backup', () => {
    test('names the credentials the file holds, never their values', async () => {
        open({ script_settingsMap_shared: { sync_token: token, sync_passphrase: passphrase } });
        expect(await exportEverythingJSON()).toContain('ghp_mine');
        const notice = await settingsStorage.backupSecretsNotice();
        expect(notice).toContain('holds your GitHub token and sync passphrase, in plain text');
        expect(notice).not.toMatch(/ghp_mine|words/);
    });

    test("finds one left in another character's map, stored as text", async () => {
        open({ script_settingsMap_shared: {}, script_settingsMap_bob: JSON.stringify({ sync_token: token }) });
        const notice = await settingsStorage.backupSecretsNotice();
        expect(notice).toContain('holds your GitHub token, in plain text');
        expect(notice).not.toContain('passphrase');
    });

    test('says nothing when there is none', async () => {
        open({ script_settingsMap_shared: { sync_token: { ...token, value: '' } }, other: { sync_token: token } });
        expect(await settingsStorage.backupSecretsNotice()).toBe('');
    });

    test('says it may when the settings cannot be read', async () => {
        open({});
        fake.holds.refuseReads = true;
        expect(await settingsStorage.backupSecretsNotice()).toContain('may hold');
    });
});
