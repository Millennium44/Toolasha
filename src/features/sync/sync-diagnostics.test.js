import { describe, test, expect } from 'vitest';
import { summarizeSync, SYNC_TRACE_SHOWN } from './sync-diagnostics.js';

const at = (n) => `2026-11-30T09:${String(n).padStart(2, '0')}:00.000Z`;
const readKeyOf = (store) => async (key) =>
    key in store ? { found: true, value: store[key] } : { found: false, value: null };

describe('the sync summary for the performance export', () => {
    test('reports every push failing as store-unreadable, with no good push this session', async () => {
        const trace = Array.from({ length: 5 }, (_, i) => ({
            at: at(i),
            event: 'push',
            silent: true,
            isLeader: true,
            ok: false,
            reason: 'store-unreadable',
        }));
        const summary = await summarizeSync({ trace, isLeader: true, enabled: true, readKey: readKeyOf({}) });

        expect(summary.lastOkPush).toBeNull();
        expect(summary.trace.every((event) => event.reason === 'store-unreadable' && event.ok === false)).toBe(true);
        expect(summary.isLeader).toBe(true);
    });

    test('finds the last real push and pull, ignoring skipped ones that are ok', async () => {
        const trace = [
            { at: at(1), event: 'push', ok: true, reason: null },
            { at: at(2), event: 'push', ok: true, reason: 'unchanged' },
            { at: at(3), event: 'pull', ok: true, reason: null },
            { at: at(4), event: 'pull', ok: true, reason: 'not-modified' },
            { at: at(5), event: 'push', ok: false, reason: 'store-unreadable' },
        ];
        const summary = await summarizeSync({ trace, isLeader: false, enabled: true, readKey: readKeyOf({}) });

        expect(summary.lastOkPush).toBe(at(1));
        expect(summary.lastOkPull).toBe(at(3));
    });

    test('markers are true, false or null for unreadable, and never carry their contents', async () => {
        const store = { toolasha_sync_mergeHeld: [{ store: 'settings', key: 'secret-key-name' }] };
        const readKey = async (key) => (key === 'toolasha_sync_unapplied' ? null : readKeyOf(store)(key));
        const summary = await summarizeSync({ trace: [], isLeader: false, enabled: true, readKey });

        expect(summary.mergeHeld).toBe(true);
        expect(summary.unapplied).toBeNull();
        expect(JSON.stringify(summary)).not.toContain('secret-key-name');
    });

    test('a read that throws is unreadable, not a failure of the export', async () => {
        const readKey = async () => {
            throw new Error('boom');
        };
        const summary = await summarizeSync({ trace: [], isLeader: false, enabled: false, readKey });

        expect(summary.mergeHeld).toBeNull();
        expect(summary.enabled).toBe(false);
    });

    test('keeps the newest events and only the whitelisted fields', async () => {
        const trace = Array.from({ length: 40 }, (_, i) => ({
            at: at(i),
            event: 'push',
            ok: true,
            reason: null,
            gistId: 'abcdef0123456789abcdef0123456789',
            versions: 3,
        }));
        const summary = await summarizeSync({ trace, isLeader: true, enabled: true, readKey: readKeyOf({}) });

        expect(summary.trace).toHaveLength(SYNC_TRACE_SHOWN);
        expect(summary.trace.at(-1).at).toBe(at(39));
        expect(JSON.stringify(summary)).not.toContain('abcdef0123456789');
        expect(Object.keys(summary.trace[0]).sort()).toEqual(['at', 'event', 'isLeader', 'ok', 'reason']);
    });
});
