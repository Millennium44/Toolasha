import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { freshness, staleness } from './freshness.mjs';

const at = (kind, name, date) => ({ kind, name, date: new Date(date) });
const client = at('client', 'main.aa11.chunk.js', '2026-12-20T10:00:00Z');
const sheet = at('stylesheet', 'main.bb22.chunk.css', '2026-12-20T10:00:00Z');
const data = (date, version = '2026-11-01T00:00:00Z') => ({ name: 'made-up.json', date: new Date(date), version });
const seen = (more = {}) => ({
    drawn: [client, sheet],
    cached: [client, sheet],
    data: data('2026-12-20T01:00:00Z'),
    ...more,
});

describe('staleness', () => {
    test('nothing newer anywhere, and data of the same day, says nothing', () => {
        expect(staleness(seen())).toEqual([]);
    });

    test('a newer client or stylesheet in the cache is named by hash and date, each', () => {
        const newer = [
            at('client', 'main.cc33.chunk.js', '2026-12-27T10:00:00Z'),
            at('stylesheet', 'main.dd44.chunk.css', '2026-12-26T10:00:00Z'),
        ];
        const lines = staleness(seen({ cached: [client, sheet, ...newer] }));
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain(
            'main.aa11.chunk.js (fetched 2026-12-20), but main.cc33.chunk.js (fetched 2026-12-27)'
        );
        expect(lines[1]).toContain('main.dd44.chunk.css');
    });

    test('an older file left in the cache is no warning', () => {
        const older = at('client', 'main.ee55.chunk.js', '2026-11-01T10:00:00Z');
        expect(staleness(seen({ cached: [older, client, sheet] }))).toEqual([]);
    });

    test('game data saved before the client was fetched says both dates and the version', () => {
        const [line] = staleness(seen({ data: data('2026-12-15T12:00:00Z') }));
        expect(line).toContain('OLD GAME DATA');
        expect(line).toContain('saved 2026-12-15');
        expect(line).toContain('game version 2026-11-01');
        expect(line).toContain('2026-12-20');
    });

    test('data saved again clears the warning, however old the game version it holds', () => {
        expect(staleness(seen({ data: data('2026-12-20T23:00:00Z', '2025-01-01T00:00:00Z') }))).toEqual([]);
        expect(staleness(seen({ data: data('2026-12-25T00:00:00Z', undefined) }))).toEqual([]);
    });
});

describe('freshness, from the cache folder', () => {
    let dir;
    const write = (name, date, text = '') => {
        writeFileSync(join(dir, name), text);
        utimesSync(join(dir, name), new Date(date), new Date(date));
    };
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'replay-fresh-'));
        write(
            'index.html',
            '2026-12-20T10:00:00Z',
            '<link href="/static/css/main.bb22.chunk.css"><script src="/static/js/main.aa11.chunk.js">'
        );
        write('main.bb22.chunk.css', '2026-12-20T10:00:00Z');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test('reads what is named and what is newer beside it', () => {
        write('main.aa11.chunk.js', '2026-12-20T10:00:00Z');
        expect(freshness(dir, data('2026-12-21T00:00:00Z'))).toEqual([]);
        write('main.cc33.chunk.js', '2026-12-27T10:00:00Z');
        expect(freshness(dir, data('2026-12-21T00:00:00Z'))).toEqual([expect.stringContaining('main.cc33.chunk.js')]);
    });

    test('a named file that is not there is not checked, and is said', () => {
        expect(freshness(dir, data('2026-12-21T00:00:00Z'))).toEqual([expect.stringContaining('NOT CHECKED')]);
    });
});
