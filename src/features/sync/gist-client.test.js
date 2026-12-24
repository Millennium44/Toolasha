import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

import {
    GistError,
    MANIFEST_FILE,
    chunkPayload,
    chunkFileName,
    chunkIndexFromName,
    clearRawFileCache,
    findSyncGist,
    httpRequest,
    inspectSyncGist,
    listedLayout,
    rawCacheForTests,
    readSyncGist,
    readSyncGistRevision,
    resetTransportForTests,
    writeSyncGist,
} from './gist-client.js';
import { serverMarkerFile } from './sync-server.js';
import { getGmTrafficSnapshot, resetGmTraffic } from '../../utils/gm-traffic.js';

/**
 * Requests either fake transport saw, newest last, in the GM details shape
 * (`data` is the body) with `transport` saying which one carried it.
 */
let calls;
/**
 * Queued responses, consumed in order by whichever transport asks next.
 * `networkError` fails either transport; `fetchThrows` fails only a page fetch,
 * the way a CORS or CSP refusal does.
 */
let responses;

const bodyText = (next) => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {}));

beforeEach(() => {
    calls = [];
    responses = [];
    resetTransportForTests?.();
    globalThis.GM_xmlhttpRequest = (options) => {
        calls.push({ ...options, transport: 'gm' });
        const queued = responses.shift();
        const next = typeof queued === 'function' ? queued(options) : queued;
        if (!next) throw new Error(`Unexpected request to ${options.url}`);
        if (next.networkError) {
            options.onerror();
            return;
        }
        options.onload({
            status: next.status ?? 200,
            responseText: bodyText(next),
            responseHeaders: Object.entries(next.headers || {})
                .map(([name, value]) => `${name}: ${value}`)
                .join('\r\n'),
        });
    };
    vi.stubGlobal('fetch', async (url, init = {}) => {
        calls.push({ ...init, url, data: init.body, transport: 'fetch' });
        const queued = responses.shift();
        const next = typeof queued === 'function' ? queued({ ...init, url }) : queued;
        if (!next) throw new Error(`Unexpected request to ${url}`);
        if (next.hang) {
            return new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            });
        }
        if (next.networkError || next.fetchThrows) throw new TypeError('NetworkError when attempting to fetch');
        const status = next.status ?? 200;
        return {
            status,
            text: async () => (status === 304 ? '' : bodyText(next)),
            headers: new Headers(next.headers || {}),
        };
    });
});

afterEach(() => {
    delete globalThis.GM_xmlhttpRequest;
    vi.unstubAllGlobals();
});

describe('transport', () => {
    test('api.github.com goes through the page fetch, never the userscript manager', async () => {
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');
        expect(calls).toHaveLength(1);
        expect(calls[0].transport).toBe('fetch');
        expect(calls[0].credentials).toBe('omit');
        expect(calls[0].cache).toBe('no-store');
        expect(calls[0].headers.Authorization).toBe('Bearer tok');
    });

    test('an HTTP error is an answer: a 401 and a 409 never reach the userscript manager', async () => {
        responses.push({ status: 401, body: { message: 'Bad credentials' } });
        await expect(findSyncGist('tok')).rejects.toMatchObject({ kind: 'auth' });

        vi.useFakeTimers();
        try {
            for (let attempt = 0; attempt < 3; attempt += 1) {
                responses.push({ status: 200, body: { files: {} } });
                responses.push({ status: 409, body: { message: 'Conflict' } });
            }
            const pending = writeSyncGist('tok', 'abc', { chunks: 1 }, ['data']).catch((caught) => caught);
            await vi.advanceTimersByTimeAsync(10_000);
            expect((await pending).kind).toBe('conflict');
        } finally {
            vi.useRealTimers();
        }

        expect(calls.length).toBeGreaterThan(1);
        expect(calls.every((call) => call.transport === 'fetch')).toBe(true);
    });

    test('a thrown page fetch falls back to the manager, and only a repeated failure keeps it there', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // One failure is a blip: the next request tries the page fetch again
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm']);

        // Three in a row that the manager answers is a block (CORS, a CSP): the session stays on it
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');
        expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm', 'fetch', 'gm', 'fetch', 'gm', 'gm']);
        warn.mockRestore();
    });

    test('a page fetch that succeeds in between starts the failure count again', async () => {
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');

        expect(calls.at(-1).transport).toBe('fetch');
    });

    test('a dead network on both transports breaks the run of failures', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ networkError: true }, { networkError: true });
        await findSyncGist('tok').catch(() => {});
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');

        expect(calls.at(-1).transport).toBe('fetch');
        warn.mockRestore();
    });

    test('creating a gist goes straight to the manager once a page fetch failed where it got through', async () => {
        // The listing before a first push: the page fetch is blocked, the manager answers
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 201, body: { id: 'g1', files: {} } });
        await httpRequest({ method: 'POST', url: 'https://api.github.com/gists', body: '{}' });

        expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm', 'gm']);
    });

    describe('a request sent straight to the manager', () => {
        /** One page fetch failure the manager answered: the next POST or PATCH skips the page fetch */
        const failOnce = async () => {
            responses.push({ fetchThrows: true }, { status: 200, body: [] });
            await findSyncGist('tok');
        };
        const send = (method) =>
            httpRequest({
                method,
                url: `https://api.github.com/gists${method === 'PATCH' ? '/g1' : ''}`,
                body: '{}',
            });

        test.each(['POST', 'PATCH'])('a %s the manager could not send breaks the run', async (method) => {
            await failOnce();
            responses.push({ networkError: true });
            await expect(send(method)).rejects.toMatchObject({ kind: 'offline' });

            // The next write tries the page fetch again rather than staying on the manager
            responses.push({ status: 200, body: {} });
            await send(method);
            expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm', 'gm', 'fetch']);
        });

        test.each(['POST', 'PATCH'])('a %s answered with a 5xx breaks the run', async (method) => {
            await failOnce();
            responses.push({ status: 502, body: { message: 'Bad gateway' } });
            expect((await send(method)).status).toBe(502);

            responses.push({ status: 200, body: {} });
            await send(method);
            expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm', 'gm', 'fetch']);
        });

        test('it never latches the manager by itself: a broken run needs three fresh failures', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            await failOnce();
            await failOnce();
            responses.push({ status: 503, body: {} });
            await send('POST');
            // Two failures before the 503 would have been enough for this one to latch, had the run survived
            await failOnce();
            responses.push({ status: 200, body: [] });
            await findSyncGist('tok');
            expect(calls.at(-1).transport).toBe('fetch');
            expect(warn).not.toHaveBeenCalled();
            warn.mockRestore();
        });

        test('a good answer says nothing about the page fetch: the run stands and is not added to', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            await failOnce();
            for (let i = 0; i < 3; i += 1) {
                responses.push({ status: 201, body: { id: 'g1', files: {} } });
                await send('POST');
            }
            // Still one failure: the next write still skips the page fetch, and nothing has latched
            responses.push({ status: 201, body: { id: 'g2', files: {} } });
            await send('POST');
            expect(calls.at(-1).transport).toBe('gm');
            expect(warn).not.toHaveBeenCalled();
            warn.mockRestore();
        });
    });

    test('a page fetch that fails on a whole-gist PATCH is not replayed over a possibly newer gist', async () => {
        responses.push({ fetchThrows: true });
        await expect(
            httpRequest({ method: 'PATCH', url: 'https://api.github.com/gists/g1', body: '{}' })
        ).rejects.toMatchObject({ kind: 'offline' });

        expect(calls.map((call) => call.transport)).toEqual(['fetch']);
    });

    test('a page fetch timeout breaks the run of failures', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            responses.push({ fetchThrows: true }, { status: 200, body: [] });
            await findSyncGist('tok');
            responses.push({ fetchThrows: true }, { status: 200, body: [] });
            await findSyncGist('tok');
            responses.push({ hang: true });
            const pending = findSyncGist('tok').catch(() => {});
            await vi.advanceTimersByTimeAsync(30_000);
            await pending;
            responses.push({ fetchThrows: true }, { status: 200, body: [] });
            await findSyncGist('tok');
            responses.push({ status: 200, body: [] });
            await findSyncGist('tok');

            expect(calls.at(-1).transport).toBe('fetch');
        } finally {
            warn.mockRestore();
            vi.useRealTimers();
        }
    });

    test('a page fetch that fails on a POST is not replayed, so a gist is never created twice', async () => {
        responses.push({ fetchThrows: true });
        await expect(
            httpRequest({ method: 'POST', url: 'https://api.github.com/gists', body: '{}' })
        ).rejects.toMatchObject({ kind: 'offline' });

        expect(calls.map((call) => call.transport)).toEqual(['fetch']);
    });

    test('a 5xx answer in the middle breaks the run of failures', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ fetchThrows: true }, { status: 503, body: 'unavailable' });
        await findSyncGist('tok').catch(() => {});
        responses.push({ fetchThrows: true }, { status: 200, body: [] });
        await findSyncGist('tok');
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');

        // Not three in a row, so the page fetch is still tried
        expect(calls.at(-1).transport).toBe('fetch');
        warn.mockRestore();
    });

    test('an edge error page with no CORS header never moves the session onto the manager', async () => {
        // The 502 page throws the fetch (no Access-Control-Allow-Origin); the manager gets the same 502
        for (let i = 0; i < 4; i++) {
            responses.push({ fetchThrows: true }, { status: 502, body: 'bad gateway' });
            await findSyncGist('tok').catch(() => {});
        }
        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');

        expect(calls.at(-1).transport).toBe('fetch');
    });

    test('a dead network fails both transports without giving up on the page fetch', async () => {
        responses.push({ networkError: true }, { networkError: true });
        await expect(findSyncGist('tok')).rejects.toMatchObject({ kind: 'offline' });

        responses.push({ status: 200, body: [] });
        await findSyncGist('tok');
        expect(calls.map((call) => call.transport)).toEqual(['fetch', 'gm', 'fetch']);
    });

    test('a page fetch that never answers is aborted at the timeout, with no second attempt', async () => {
        vi.useFakeTimers();
        try {
            responses.push({ hang: true });
            const pending = findSyncGist('tok').catch((caught) => caught);
            await vi.advanceTimersByTimeAsync(30_000);
            const error = await pending;
            expect(error.kind).toBe('offline');
            expect(error.message).toContain('in time');
            expect(calls[0].signal.aborted).toBe(true);
            expect(calls.map((call) => call.transport)).toEqual(['fetch']);
        } finally {
            vi.useRealTimers();
        }
    });

    test('other hosts still go through the userscript manager', async () => {
        responses.push({ status: 200, body: 'ok' });
        await httpRequest({ method: 'GET', url: 'https://example.test/a' });
        expect(calls[0].transport).toBe('gm');
    });
});

describe('httpRequest anonymous', () => {
    test('forwards anonymous to GM_xmlhttpRequest only when asked', async () => {
        responses.push({ body: {} }, { body: {} });
        await httpRequest({ method: 'GET', url: 'https://example.test/a', anonymous: true });
        await httpRequest({ method: 'GET', url: 'https://example.test/b' });
        expect(calls[0].anonymous).toBe(true);
        expect('anonymous' in calls[1]).toBe(false);
    });

    test('fetch fallback omits credentials', async () => {
        delete globalThis.GM_xmlhttpRequest;
        const fetchMock = vi.fn(async () => ({ status: 200, text: async () => '', headers: new Headers() }));
        vi.stubGlobal('fetch', fetchMock);
        try {
            await httpRequest({ method: 'GET', url: 'https://example.test/a', anonymous: true });
            expect(fetchMock.mock.calls[0][1].credentials).toBe('omit');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('chunkPayload', () => {
    test('splits at the ceiling and rejoins to the original', () => {
        const text = 'x'.repeat(2500);
        const chunks = chunkPayload(text, 1000);
        expect(chunks).toHaveLength(3);
        expect(chunks.join('')).toBe(text);
    });

    test('never splits a surrogate pair', () => {
        // Each emoji is two code units, so a ceiling of 3 would land mid-pair
        const text = '😀😀😀';
        const chunks = chunkPayload(text, 3);
        expect(chunks.join('')).toBe(text);
        for (const chunk of chunks) expect([...chunk].every((char) => char === '😀')).toBe(true);
    });

    test('an empty payload is still one chunk, because a gist file cannot be absent', () => {
        expect(chunkPayload('')).toEqual(['']);
    });

    test('names sort in gist order', () => {
        expect([chunkFileName(10), chunkFileName(2)].sort()).toEqual([chunkFileName(2), chunkFileName(10)]);
    });
});

/**
 * Classification, from responses shaped like the ones GitHub actually sends.
 *
 * Each fixture below is a real response shape: the status, the headers the API
 * documents, and the JSON body with its `message` and `documentation_url`. The
 * point of testing them whole rather than calling a classifier with a bare
 * status is that the hard cases are precisely the ones where the status is not
 * enough — a secondary rate limit and a missing scope are both a 403, and only
 * the headers and the documentation URL tell them apart.
 */
describe('error classification', () => {
    test('401 is an auth problem, and the message mentions the gist scope', async () => {
        responses.push({
            status: 401,
            headers: { 'X-RateLimit-Remaining': '59' },
            body: {
                message: 'Bad credentials',
                documentation_url: 'https://docs.github.com/rest',
                status: '401',
            },
        });
        const error = await findSyncGist('tok').catch((caught) => caught);
        expect(error.kind).toBe('auth');
        expect(error.message).toContain('gist');
        expect(error.githubMessage).toBe('Bad credentials');
    });

    test('403 with no quota left is the primary rate limit, with a reset time', async () => {
        const reset = Math.floor(Date.now() / 1000) + 600;
        responses.push({
            status: 403,
            headers: {
                'X-RateLimit-Limit': '5000',
                'X-RateLimit-Remaining': '0',
                'X-RateLimit-Reset': String(reset),
                'X-RateLimit-Resource': 'core',
            },
            body: {
                message:
                    'API rate limit exceeded for user ID 1234. If you reach out to GitHub Support for help, please include the request ID.',
                documentation_url:
                    'https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-primary-rate-limits',
            },
        });
        const error = await findSyncGist('tok').catch((caught) => caught);
        expect(error.kind).toBe('rate-limit');
        expect(error.resetAt).toBeInstanceOf(Date);
        expect(error.message).toContain('hourly quota');
    });

    test('403 with quota to spare and a Retry-After is the secondary limit, not a scope problem', async () => {
        responses.push({
            status: 403,
            headers: { 'X-RateLimit-Remaining': '4987', 'Retry-After': '60' },
            body: {
                message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
                documentation_url:
                    'https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits',
            },
        });
        const error = await findSyncGist('tok').catch((caught) => caught);
        expect(error.kind).toBe('rate-limit');
        // No X-RateLimit-Reset on a secondary limit — Retry-After is the clock
        expect(error.resetAt).toBeInstanceOf(Date);
        expect(error.message).toContain('too quickly');
    });

    describe('when a rate limit lifts, on this device\u2019s clock', () => {
        const MINUTE = 60 * 1000;
        const seconds = (at) => String(Math.floor(at / 1000));
        /** Minutes until the refusal says to come back, or null */
        const waitOf = async (headers) => {
            responses.push({ status: 403, headers, body: { message: 'API rate limit exceeded' } });
            const { resetAt } = await findSyncGist('tok').catch((caught) => caught);
            return resetAt ? Math.round((resetAt.getTime() - Date.now()) / MINUTE) : null;
        };
        const spent = (resetAt, more = {}) => ({
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': seconds(resetAt),
            ...more,
        });

        test('a device whose clock is off waits by GitHub\u2019s own time', async () => {
            for (const off of [-3 * 60 * MINUTE, 3 * 60 * MINUTE]) {
                const github = Date.now() + off;
                expect(await waitOf(spent(github + 10 * MINUTE, { Date: new Date(github).toUTCString() }))).toBe(10);
            }
        });

        test('with no time from GitHub, a clock running behind waits an hour at most', async () => {
            expect(await waitOf(spent(Date.now() + 10 * MINUTE))).toBe(10);
            expect(await waitOf(spent(Date.now() + 5 * 60 * MINUTE))).toBe(60);
        });

        test('a missing or past time names none', async () => {
            expect(await waitOf({ 'X-RateLimit-Remaining': '0' })).toBeNull();
            expect(await waitOf(spent(Date.now() - 10 * MINUTE))).toBeNull();
        });

        test('a throttle with quota left waits its Retry-After, not for the hourly quota to renew', async () => {
            const headers = {
                'X-RateLimit-Remaining': '4987',
                'X-RateLimit-Reset': seconds(Date.now() + 50 * MINUTE),
            };
            expect(await waitOf({ ...headers, 'Retry-After': '120' })).toBe(2);
            expect(await waitOf(headers)).toBeNull();
        });

        test('a push whose listing was refused still says when to come back', async () => {
            responses.push({ status: 403, headers: spent(Date.now() + 10 * MINUTE), body: {} });
            const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['x'], 0, null, { unattended: true }).catch(
                (caught) => caught
            );
            expect(error.kind).toBe('unlisted');
            expect(error.resetAt).toBeInstanceOf(Date);
        });
    });

    test('403 with quota remaining and no rate-limit signal is a scope problem', async () => {
        responses.push({
            status: 403,
            headers: { 'X-RateLimit-Remaining': '4000' },
            body: {
                message: 'Resource not accessible by personal access token',
                documentation_url: 'https://docs.github.com/rest/gists/gists#list-gists-for-the-authenticated-user',
            },
        });
        const error = await findSyncGist('tok').catch((caught) => caught);
        expect(error.kind).toBe('auth');
        expect(error.message).toContain('scope');
    });

    test('a 429 is a rate limit even with no headers to prove it', async () => {
        responses.push({ status: 429, body: {} });
        await expect(findSyncGist('tok')).rejects.toMatchObject({ kind: 'rate-limit' });
    });

    test('the prose is only consulted when no header or documentation URL decides', async () => {
        // No remaining count, no Retry-After, no documentation_url — all that is
        // left is what GitHub wrote, which is the last resort and still enough
        responses.push({ status: 403, body: { message: 'You have triggered an abuse detection mechanism.' } });
        await expect(findSyncGist('tok')).rejects.toMatchObject({ kind: 'rate-limit' });
    });

    test('404 says the gist is gone', async () => {
        responses.push({
            status: 404,
            body: { message: 'Not Found', documentation_url: 'https://docs.github.com/rest/gists/gists#get-a-gist' },
        });
        await expect(readSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'not-found' });
    });

    test('a 422 whose validation errors are about size reads as too large', async () => {
        responses.push({
            status: 422,
            body: {
                message: 'Validation Failed',
                errors: [{ resource: 'Gist', code: 'custom', field: 'files', message: 'is too large' }],
                documentation_url: 'https://docs.github.com/rest/gists/gists#update-a-gist',
            },
        });
        await expect(writeSyncGist('tok', null, { chunks: 1 }, ['data'])).rejects.toMatchObject({
            kind: 'too-large',
        });
    });

    test('a 422 about something other than size does not send the reader off to shrink a payload', async () => {
        responses.push({
            status: 422,
            body: {
                message: 'Validation Failed',
                errors: [{ resource: 'Gist', code: 'missing_field', field: 'files' }],
            },
        });
        const error = await writeSyncGist('tok', null, { chunks: 1 }, ['data']).catch((caught) => caught);
        expect(error.kind).toBe('http');
        expect(error.message).toContain('Gist.files');
    });

    test('a bare 422 with nothing structured still reads as too large, which is what it always is', async () => {
        responses.push({ status: 422, body: {} });
        await expect(writeSyncGist('tok', null, { chunks: 1 }, ['data'])).rejects.toMatchObject({
            kind: 'too-large',
        });
    });

    test('a 5xx says GitHub is at fault and to come back later', async () => {
        responses.push({ status: 502, body: '<html>Bad gateway</html>' });
        const error = await findSyncGist('tok').catch((caught) => caught);
        expect(error.kind).toBe('http');
        expect(error.message).toContain('502');
        // An HTML body is not JSON; classification must survive that
        expect(error.githubMessage).toBe('');
    });

    test('a dead network is offline, not an HTTP failure', async () => {
        // Once for the page fetch, once for the manager it falls back to
        responses.push({ networkError: true }, { networkError: true });
        await expect(findSyncGist('tok')).rejects.toMatchObject({ kind: 'offline' });
    });

    test('a missing token fails before any request is made', async () => {
        await expect(findSyncGist('')).rejects.toMatchObject({ kind: 'auth' });
        expect(calls).toHaveLength(0);
    });
});

describe('token handling', () => {
    test('the token travels in a header and never in the URL', async () => {
        responses.push({ status: 200, body: [] });
        await findSyncGist('ghp_secret');
        expect(calls[0].url).not.toContain('ghp_secret');
        expect(calls[0].headers.Authorization).toBe('Bearer ghp_secret');
    });

    test('an error message never carries the token', async () => {
        responses.push({ status: 500, body: {} });
        const error = await findSyncGist('ghp_secret').catch((caught) => caught);
        expect(error).toBeInstanceOf(GistError);
        expect(JSON.stringify({ message: error.message })).not.toContain('ghp_secret');
    });
});

describe('findSyncGist', () => {
    test('recognises a sync gist by its manifest file', async () => {
        responses.push({
            status: 200,
            body: [
                { id: 'other', files: { 'notes.md': {} } },
                { id: 'ours', files: { [MANIFEST_FILE]: {} } },
            ],
        });
        expect(await findSyncGist('tok')).toBe('ours');
    });

    test('returns null when the account has none', async () => {
        responses.push({ status: 200, body: [{ id: 'other', files: { 'notes.md': {} } }] });
        expect(await findSyncGist('tok')).toBeNull();
    });
});

describe('findSyncGist picks this game server’s gist', () => {
    const LEGACY = 'Toolasha cross-device sync (do not edit by hand)';
    const LIVE = 'Toolasha cross-device sync — live (do not edit by hand)';
    const TEST = 'Toolasha cross-device sync — test server (do not edit by hand)';
    const gist = (id, description, updatedAt) => ({
        id,
        description,
        updated_at: updatedAt,
        files: { [MANIFEST_FILE]: {}, [chunkFileName(0)]: {} },
    });
    // The wrong answer is always the most recently updated one, and the list is not in update order
    const everyKind = () => [
        gist('untagged-new', LEGACY, '2026-10-25T12:00:00Z'),
        gist('test-new', TEST, '2026-10-27T12:00:00Z'),
        gist('live-old', LIVE, '2026-09-01T12:00:00Z'),
        gist('untagged-old', LEGACY, '2026-08-01T12:00:00Z'),
        gist('live-newer', LIVE, '2026-10-01T12:00:00Z'),
        gist('test-old', TEST, '2026-07-01T12:00:00Z'),
        { id: 'notes', description: TEST, updated_at: '2026-10-28T12:00:00Z', files: { 'notes.md': {} } },
    ];

    test('a gist tagged for this server wins, the most recently updated one', async () => {
        responses.push({ status: 200, body: everyKind() });
        expect(await findSyncGist('tok', 'live')).toBe('live-newer');
        responses.push({ status: 200, body: everyKind() });
        expect(await findSyncGist('tok', 'test')).toBe('test-new');
    });

    test('the other server’s gists are never adopted', async () => {
        responses.push({ status: 200, body: [gist('test-only', TEST, '2026-10-27T12:00:00Z')] });
        expect(await findSyncGist('tok', 'live')).toBeNull();
        responses.push({ status: 200, body: [gist('live-only', LIVE, '2026-10-27T12:00:00Z')] });
        expect(await findSyncGist('tok', 'test')).toBeNull();
    });

    test('the test server never adopts an untagged gist', async () => {
        responses.push({ status: 200, body: [gist('untagged', LEGACY, '2026-10-27T12:00:00Z')] });
        expect(await findSyncGist('tok', 'test')).toBeNull();
    });

    test('live adopts an untagged gist only when it is the only one', async () => {
        responses.push({
            status: 200,
            body: [gist('test-new', TEST, '2026-10-27T12:00:00Z'), gist('untagged', LEGACY, '2026-01-01T00:00:00Z')],
        });
        expect(await findSyncGist('tok', 'live')).toBe('untagged');
    });

    test('several untagged gists on live adopt nothing and say so, rather than answer "none"', async () => {
        const list = everyKind().filter((entry) => !entry.description.includes('live'));
        responses.push({ status: 200, body: list });
        const error = await findSyncGist('tok', 'live').catch((caught) => caught);
        expect(error).toBeInstanceOf(GistError);
        expect(error.kind).toBe('ambiguous');
    });

    test('a hand-edited description counts as untagged', async () => {
        responses.push({ status: 200, body: [gist('edited', 'my sync', '2026-10-27T12:00:00Z')] });
        expect(await findSyncGist('tok', 'live')).toBe('edited');
    });

    test('reads past the first 100 gists, a page at a time, up to five pages', async () => {
        const filler = (page) =>
            Array.from({ length: 100 }, (_, index) => ({ id: `n${page}-${index}`, files: { 'notes.md': {} } }));
        responses.push({ status: 200, body: filler(1) });
        responses.push({ status: 200, body: [gist('live-on-page-2', LIVE, '2026-10-27T12:00:00Z')] });
        expect(await findSyncGist('tok', 'live')).toBe('live-on-page-2');
        expect(calls.map((call) => new URL(call.url).searchParams.get('page'))).toEqual(['1', '2']);

        // An untagged gist on page 1 and another on page 3 is still two
        calls.length = 0;
        responses.push({ status: 200, body: [...filler(1).slice(1), gist('a', LEGACY, '2026-10-01T00:00:00Z')] });
        responses.push({ status: 200, body: filler(2) });
        responses.push({ status: 200, body: [gist('b', LEGACY, '2026-09-01T00:00:00Z')] });
        await expect(findSyncGist('tok', 'live')).rejects.toMatchObject({ kind: 'ambiguous' });

        calls.length = 0;
        for (let page = 1; page <= 5; page += 1) responses.push({ status: 200, body: filler(page) });
        expect(await findSyncGist('tok', 'live')).toBeNull();
        expect(calls).toHaveLength(5);
    });
});

describe('inspectSyncGist', () => {
    test('says whether a gist is a sync gist and which server it is tagged for', async () => {
        responses.push({
            status: 200,
            body: {
                id: 'abc',
                description: 'Toolasha cross-device sync (do not edit by hand)',
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1, server: 'test' }) },
                },
            },
        });
        expect(await inspectSyncGist('tok', 'abc')).toEqual({
            id: 'abc',
            isSyncGist: true,
            server: 'test',
            public: false,
            otherFiles: 0,
        });

        responses.push({
            status: 200,
            body: {
                id: 'def',
                public: true,
                description: 'Toolasha cross-device sync — live (do not edit by hand)',
                files: { 'notes.md': {}, [chunkFileName(0)]: {} },
            },
        });
        expect(await inspectSyncGist('tok', 'def')).toEqual({
            id: 'def',
            isSyncGist: false,
            server: 'live',
            public: true,
            otherFiles: 1,
        });
    });

    test('a gist that is not there is not-found', async () => {
        responses.push({ status: 404, body: { message: 'Not Found' } });
        await expect(inspectSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'not-found' });
    });
});

describe('readSyncGist', () => {
    test('reassembles chunks in manifest order', async () => {
        responses.push({
            status: 200,
            body: {
                updated_at: '2026-01-01T00:00:00Z',
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 2, exportedAt: 'T' }) },
                    [chunkFileName(0)]: { content: '{"a":' },
                    [chunkFileName(1)]: { content: '1}' },
                },
            },
        });
        const { payload, manifest } = await readSyncGist('tok', 'abc');
        expect(payload).toBe('{"a":1}');
        expect(manifest.exportedAt).toBe('T');
    });

    test('a manifest field this build does not know is passed through, not rejected', async () => {
        // The compatibility guarantee the ordering counter rests on: the gate
        // below is `toolashaSync` and `chunks`, and everything else in the
        // manifest is handed to the caller as it came. A build that predates a
        // field reads the gist exactly as it always did — which is why the
        // counter lives here rather than in the payload
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: {
                        content: JSON.stringify({ toolashaSync: 1, chunks: 1, exportedAt: 'T', somethingNew: 9 }),
                    },
                    [chunkFileName(0)]: { content: '{"a":1}' },
                },
            },
        });

        const { payload, manifest } = await readSyncGist('tok', 'abc');
        expect(payload).toBe('{"a":1}');
        expect(manifest.exportedAt).toBe('T');
        expect(manifest.somethingNew).toBe(9);
    });

    test('follows raw_url for a file the API truncated', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: { truncated: true, raw_url: 'https://gist.example/raw', content: 'partial' },
                },
            },
        });
        responses.push({ status: 200, body: 'the-whole-thing' });

        const { payload } = await readSyncGist('tok', 'abc');
        expect(payload).toBe('the-whole-thing');
        expect(calls[1].url).toBe('https://gist.example/raw');
    });

    test('a gist without a manifest is not ours', async () => {
        responses.push({ status: 200, body: { files: { 'notes.md': { content: 'hi' } } } });
        await expect(readSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'parse' });
    });

    test('a manifest file replaced by a hand-pasted backup is named for what it is', async () => {
        // Valid JSON, but no toolashaSync marker and no chunk count — exactly
        // what pasting a backup file over the manifest produces
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ formatVersion: 1, stores: { settings: {} } }) },
                },
            },
        });
        const error = await readSyncGist('tok', 'abc').catch((caught) => caught);
        expect(error.kind).toBe('parse');
        expect(error.message).toContain('hand');
    });

    test('a manifest that is not JSON says which gist to look at', async () => {
        responses.push({
            status: 200,
            body: { files: { [MANIFEST_FILE]: { content: 'this is not json' } } },
        });
        const error = await readSyncGist('tok', 'gist-xyz').catch((caught) => caught);
        expect(error.kind).toBe('parse');
        expect(error.message).toContain('gist-xyz');
    });

    test('a transport failure while reading the manifest keeps its own kind', async () => {
        // Truncated manifest forces a raw_url refetch; that refetch failing
        // with 401 must surface as auth, not as a corrupt manifest
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { truncated: true, raw_url: 'https://gist.example/raw', content: 'part' },
                },
            },
        });
        // The anonymous page fetch is refused, then the authenticated retry is too
        responses.push({ status: 401, body: {} }, { status: 401, body: {} });
        await expect(readSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'auth' });
    });

    test('a truncated file downloads through the page fetch without the token, not the manager', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 2 }) },
                    [chunkFileName(0)]: {
                        truncated: true,
                        raw_url: 'https://gist.githubusercontent.com/u/abc/raw/rev/c0',
                        content: '',
                    },
                    [chunkFileName(1)]: {
                        truncated: true,
                        raw_url: 'https://gist.githubusercontent.com/u/abc/raw/rev/c1',
                        content: '',
                    },
                },
            },
        });
        responses.push({ status: 200, body: '{"a":' }, { status: 200, body: '1}' });

        const { payload } = await readSyncGist('tok', 'abc');
        expect(payload).toBe('{"a":1}');
        const raw = calls.filter((call) => call.url.includes('gist.githubusercontent.com'));
        expect(raw).toHaveLength(2);
        for (const call of raw) {
            expect(call.transport).toBe('fetch');
            expect(call.credentials).toBe('omit');
            expect(JSON.stringify(call.headers ?? {})).not.toContain('tok');
        }
        expect(calls.some((call) => call.transport === 'gm')).toBe(false);
    });

    test('a raw download the page fetch cannot make is retried with the token through the manager', async () => {
        const raw = 'https://gist.githubusercontent.com/u/abc/raw/rev/c0';
        const truncatedGist = {
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: { truncated: true, raw_url: raw, content: '' },
                },
            },
        };

        // Blocked outright (CORS or CSP)
        responses.push(truncatedGist, { fetchThrows: true }, { status: 200, body: 'blocked-then-gm' });
        expect((await readSyncGist('tok', 'abc')).payload).toBe('blocked-then-gm');
        let rawCalls = calls.filter((call) => call.url === raw);
        expect(rawCalls.map((call) => call.transport)).toEqual(['fetch', 'gm']);
        expect(rawCalls[1].headers.Authorization).toBe('Bearer tok');

        // Answered, but refused without the token
        calls.length = 0;
        responses.push(truncatedGist, { status: 404, body: {} }, { status: 200, body: 'refused-then-gm' });
        expect((await readSyncGist('tok', 'abc')).payload).toBe('refused-then-gm');
        rawCalls = calls.filter((call) => call.url === raw);
        expect(rawCalls.map((call) => call.transport)).toEqual(['fetch', 'gm']);
    });

    test('a chunk cut short on download is an incomplete download, not a wrong passphrase', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: { truncated: true, raw_url: 'https://gist.example/raw', size: 20, content: '' },
                },
            },
        });
        responses.push({ status: 200, body: 'only-part' });

        const error = await readSyncGist('tok', 'abc').catch((caught) => caught);
        expect(error.kind).not.toBe('passphrase');
        expect(error.kind).toBe('offline');
        expect(error.message).toContain(chunkFileName(0));
        expect(error.message).toContain('incomplete');
        expect(error.message).not.toMatch(/passphrase|push/i);
    });

    test('a chunk whose downloaded size matches the listed size still reads', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: {
                        truncated: true,
                        raw_url: 'https://gist.example/raw',
                        size: 15,
                        content: 'x',
                    },
                },
            },
        });
        responses.push({ status: 200, body: 'the-whole-thing' });
        expect((await readSyncGist('tok', 'abc')).payload).toBe('the-whole-thing');
    });

    test('size is compared in UTF-8 bytes, so a non-ASCII plaintext chunk passes', async () => {
        const text = '{"name":"héllo ✓"}';
        const bytes = new TextEncoder().encode(text).length;
        expect(bytes).toBeGreaterThan(text.length);
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: { size: bytes, content: text },
                },
            },
        });
        expect((await readSyncGist('tok', 'abc')).payload).toBe(text);
    });

    test('a revision read checks chunk sizes too', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    [chunkFileName(0)]: { size: 99, content: 'short' },
                },
            },
        });
        await expect(readSyncGistRevision('tok', 'abc', 'v1')).rejects.toMatchObject({ kind: 'offline' });
    });

    test('a missing chunk fails loudly rather than returning half a backup', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 2 }) },
                    [chunkFileName(0)]: { content: 'half' },
                },
            },
        });
        await expect(readSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'parse' });
    });
});

describe('writeSyncGist', () => {
    test('creates a private gist when there is no id', async () => {
        responses.push({ status: 201, body: { id: 'new-id', updated_at: 'T' } });
        const result = await writeSyncGist('tok', null, { chunks: 1 }, ['data']);
        expect(result.id).toBe('new-id');
        expect(calls[0].method).toBe('POST');
        expect(JSON.parse(calls[0].data).public).toBe(false);
    });

    test('names the server it pushes from in the description, so an untagged gist gets tagged', async () => {
        responses.push({ status: 201, body: { id: 'new-id' } });
        await writeSyncGist('tok', null, { chunks: 1, server: 'test' }, ['data'], 0, null, { server: 'test' });
        expect(JSON.parse(calls[0].data).description).toBe(
            'Toolasha cross-device sync — test server (do not edit by hand)'
        );

        responses.push({
            status: 200,
            body: {
                description: 'Toolasha cross-device sync (do not edit by hand)',
                files: { [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1, server: 'live' }, ['data'], 0, null, {
            server: 'live',
            unattended: true,
        });
        const body = JSON.parse(calls[2].data);
        expect(body.description).toBe('Toolasha cross-device sync — live (do not edit by hand)');
        expect(JSON.parse(body.files[MANIFEST_FILE].content).server).toBe('live');
    });

    describe('a gist tagged for the other game server', () => {
        const otherServers = (byDescription) => ({
            status: 200,
            body: {
                description: byDescription
                    ? 'Toolasha cross-device sync — test server (do not edit by hand)'
                    : 'Toolasha cross-device sync (do not edit by hand)',
                files: {
                    [MANIFEST_FILE]: {
                        content: JSON.stringify({
                            toolashaSync: 1,
                            chunks: 1,
                            ...(byDescription ? {} : { server: 'test' }),
                        }),
                    },
                },
            },
        });

        test.each([
            ['its manifest', false],
            ['its description', true],
        ])('is refused by an automatic push, read from %s', async (_label, byDescription) => {
            responses.push(otherServers(byDescription));
            const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
                server: 'live',
                unattended: true,
            }).catch((caught) => caught);
            expect(error).toBeInstanceOf(GistError);
            expect(error.kind).toBe('wrong-server');
            expect(calls.map((call) => call.method)).toEqual(['GET']);
        });

        test('is asked about by a pressed push, once, and a no writes nothing', async () => {
            const confirmServer = vi.fn(async () => false);
            responses.push(otherServers(false));
            const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
                server: 'live',
                confirmServer,
            }).catch((caught) => caught);
            expect(error.kind).toBe('cancelled');
            expect(confirmServer).toHaveBeenCalledWith('test');
            expect(calls.map((call) => call.method)).toEqual(['GET']);

            confirmServer.mockImplementation(async () => true);
            responses.push(otherServers(false));
            responses.push({ status: 200, body: { id: 'abc' } });
            await writeSyncGist('tok', 'abc', { chunks: 1, server: 'live' }, ['data'], 0, null, {
                server: 'live',
                confirmServer,
            });
            expect(confirmServer).toHaveBeenCalledTimes(2);
            expect(JSON.parse(calls.at(-1).data).description).toContain('— live');
        });

        test('is written by the writes that do not name a server (putting a revision back)', async () => {
            responses.push(otherServers(false));
            responses.push({ status: 200, body: { id: 'abc' } });
            await writeSyncGist('tok', 'abc', { chunks: 1, server: 'test' }, ['data'], 0, null, { unattended: true });
            expect(JSON.parse(calls.at(-1).data).description).toContain('— test server');
        });
    });

    test('patches an existing gist rather than making a second one', async () => {
        responses.push({ status: 200, body: { files: {} } });
        responses.push({ status: 200, body: { id: 'abc', updated_at: 'T' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data']);
        expect(calls[1].method).toBe('PATCH');
        expect(calls[1].url).toContain('/gists/abc');
    });

    test('deletes every orphaned chunk the gist actually holds, not the number this device wrote', async () => {
        // The gist grew to six chunks because another device pushed more than
        // this one ever has; the local hint says three
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { size: 100 },
                    ...Object.fromEntries([0, 1, 2, 3, 4, 5].map((index) => [chunkFileName(index), { size: 10 }])),
                },
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });

        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 3);

        const { files } = JSON.parse(calls[1].data);
        expect(files[chunkFileName(0)]).toEqual({ content: 'data' });
        for (const index of [1, 2, 3, 4, 5]) expect(files[chunkFileName(index)]).toBeNull();
    });

    test('a push that loses the race retries with a fresh listing and wins the next one', async () => {
        vi.useFakeTimers();
        try {
            responses.push({ status: 200, body: { files: {} } });
            responses.push({ status: 409, body: { message: 'Conflict' } });
            responses.push({ status: 200, body: { files: {} } });
            responses.push({ status: 200, body: { id: 'abc', updated_at: 'T2' } });

            const pending = writeSyncGist('tok', 'abc', { chunks: 1 }, ['data']);
            await vi.advanceTimersByTimeAsync(3000);
            const result = await pending;

            expect(result.id).toBe('abc');
            // Four calls: list, losing PATCH, fresh list, winning PATCH
            expect(calls).toHaveLength(4);
            expect(calls[2].method).toBe('GET');
            expect(calls[3].method).toBe('PATCH');
        } finally {
            vi.useRealTimers();
        }
    });

    test('a conflict that never clears is surfaced as one, after its retries', async () => {
        vi.useFakeTimers();
        try {
            for (let attempt = 0; attempt < 3; attempt += 1) {
                responses.push({ status: 200, body: { files: {} } });
                responses.push({ status: 409, body: { message: 'Conflict' } });
            }

            const pending = writeSyncGist('tok', 'abc', { chunks: 1 }, ['data']).catch((caught) => caught);
            await vi.advanceTimersByTimeAsync(10_000);
            const error = await pending;

            expect(error).toBeInstanceOf(GistError);
            expect(error.kind).toBe('conflict');
            expect(calls).toHaveLength(6);
        } finally {
            vi.useRealTimers();
        }
    });

    test('writes its counter above one another device has since pushed to the gist', async () => {
        // This device last took counter 5 and builds 6; another device has
        // meanwhile pushed twice and the gist's manifest says 7. Written as 6,
        // every device at 7 would read this push as older and skip it for good
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1, syncSeq: 7 }) },
                    [chunkFileName(0)]: { size: 10 },
                },
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 6 }, ['data']);

        const { files } = JSON.parse(calls[1].data);
        expect(JSON.parse(files[MANIFEST_FILE].content).syncSeq).toBe(8);
        expect(result.syncSeq).toBe(8);
    });

    test('keeps its own counter when the gist is not ahead of it', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1, syncSeq: 4 }) },
                },
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 6 }, ['data']);

        const { files } = JSON.parse(calls[1].data);
        expect(JSON.parse(files[MANIFEST_FILE].content).syncSeq).toBe(6);
        expect(result.syncSeq).toBe(6);
        // The manifest is rewritten in place, never counted as a file left behind
        expect(files[MANIFEST_FILE]).not.toBeNull();
    });

    test('a manifest without a counter is not given one', async () => {
        responses.push({
            status: 200,
            body: { files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ syncSeq: 9 }) } } },
        });
        responses.push({ status: 200, body: { id: 'abc' } });

        await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1 }, ['data']);

        expect(JSON.parse(JSON.parse(calls[1].data).files[MANIFEST_FILE].content).syncSeq).toBeUndefined();
    });

    test('an unattended push never replaces an encrypted gist with one in the clear', async () => {
        // The device whose passphrase was never entered: its pulls fail on the
        // ciphertext, and its interval push used to quietly decrypt the gist
        // for good by overwriting it with plaintext
        const encryptedGist = {
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: {
                        size: 90,
                        content: JSON.stringify({ toolashaSync: 1, chunks: 1, syncSeq: 3, encrypted: { v: 1 } }),
                    },
                },
            },
        };
        responses.push(encryptedGist);

        const error = await writeSyncGist(
            'tok',
            'abc',
            { toolashaSync: 1, chunks: 1, syncSeq: 4 },
            ['plain'],
            0,
            null,
            {
                unattended: true,
            }
        ).catch((caught) => caught);

        expect(error).toBeInstanceOf(GistError);
        expect(error.kind).toBe('passphrase');
        // Listed, then refused — nothing written
        expect(calls).toHaveLength(1);
    });

    test('an encrypted push, or one the player asked for, still goes up', async () => {
        const encryptedGist = () => ({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: {
                        size: 90,
                        content: JSON.stringify({ toolashaSync: 1, chunks: 1, encrypted: {} }),
                    },
                },
            },
        });
        responses.push(encryptedGist(), { status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1, encrypted: { v: 1 } }, ['sealed'], 0, null, {
            unattended: true,
        });
        responses.push(encryptedGist(), { status: 200, body: { id: 'abc' } });
        let asked = 0;
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            confirmPlaintext: async () => {
                asked += 1;
                return true;
            },
        });

        expect(calls.map((call) => call.method)).toEqual(['GET', 'PATCH', 'GET', 'PATCH']);
        expect(asked).toBe(1);
    });

    test('an unreadable manifest counts as possibly encrypted; a gist with no manifest does not', async () => {
        const garbled = () => ({
            status: 200,
            body: { files: { [MANIFEST_FILE]: { size: 90, content: '{not json' } } },
        });
        responses.push(garbled());
        const refused = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            unattended: true,
        }).catch((caught) => caught);
        expect(refused.kind).toBe('passphrase');

        responses.push(garbled());
        const declined = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            confirmPlaintext: async () => false,
        }).catch((caught) => caught);
        expect(declined.kind).toBe('cancelled');

        // A gist this sync never wrote has nothing encrypted in it
        responses.push({ status: 200, body: { files: { 'notes.txt': { size: 3, content: 'hi' } } } });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, { unattended: true });
        expect(calls.at(-1).method).toBe('PATCH');
    });

    test('chunk files whose manifest was deleted leave encryption unknown, so an unattended push refuses', async () => {
        responses.push({
            status: 200,
            body: { files: { 'toolasha-data-000.json': { size: 90, content: 'ciphertext' } } },
        });
        const refused = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            unattended: true,
        }).catch((caught) => caught);
        expect(refused.kind).toBe('passphrase');
        expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
    });

    test('an empty gist with no manifest is still writable unattended', async () => {
        responses.push({ status: 200, body: { files: {} } });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, { unattended: true });
        expect(calls.at(-1).method).toBe('PATCH');
    });

    test('a pressed push over an encrypted gist that is not confirmed writes nothing', async () => {
        responses.push({
            status: 200,
            body: { files: { [MANIFEST_FILE]: { size: 90, content: JSON.stringify({ chunks: 1, encrypted: {} }) } } },
        });

        const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            confirmPlaintext: async () => false,
        }).catch((caught) => caught);

        expect(error.kind).toBe('cancelled');
        expect(calls).toHaveLength(1);
    });

    test('a 304 against a remembered version reads its counter and encryption from that version', async () => {
        // The cached path: nothing about the gist comes down, so what the
        // remembered record says is all the write has to go on
        responses.push({ status: 304, headers: { etag: 'W/"e1"' } });
        const known = { gistId: 'abc', etag: 'W/"e1"', files: {}, current: true, syncSeq: 7, encrypted: true };

        const refused = await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 1 }, ['plain'], 0, known, {
            unattended: true,
        }).catch((caught) => caught);
        expect(refused.kind).toBe('passphrase');

        responses.push({ status: 304, headers: { etag: 'W/"e1"' } });
        responses.push({ status: 200, body: { id: 'abc' } });
        const result = await writeSyncGist(
            'tok',
            'abc',
            { chunks: 1, syncSeq: 1, encrypted: { v: 1 } },
            ['x'],
            0,
            known
        );
        expect(result.syncSeq).toBe(8);
    });

    test('an unattended push does not write a gist it could not list', async () => {
        responses.push({ status: 502, body: {} });

        const error = await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 1 }, ['data'], 0, null, {
            unattended: true,
        }).catch((caught) => caught);

        expect(error.kind).toBe('unlisted');
        expect(calls).toHaveLength(1);
    });

    test('a failed re-list on a conflict retry stops instead of writing on the stale listing', async () => {
        vi.useFakeTimers();
        try {
            responses.push({
                status: 200,
                body: {
                    files: {
                        [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ chunks: 1, syncSeq: 7 }) },
                        [chunkFileName(1)]: { size: 10 },
                    },
                },
            });
            responses.push({ status: 409, body: { message: 'Conflict' } });
            responses.push({ status: 502, body: {} });

            const pending = writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 3 }, ['data']).catch((caught) => caught);
            await vi.advanceTimersByTimeAsync(3000);
            const error = await pending;

            // The device that won the conflict may have raised the counter or encrypted the gist
            expect(error.kind).toBe('unlisted');
            expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a manifest that parses but is not a sync manifest leaves encryption unknown', async () => {
        for (const content of ['[]', '{}', '{"encrypted":false}', '{"chunks":1}']) {
            responses.push({ status: 200, body: { files: { [MANIFEST_FILE]: { size: 9, content } } } });
            const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
                unattended: true,
            }).catch((caught) => caught);
            expect(error.kind).toBe('passphrase');
        }
    });

    test('a gist ahead of the caller stops the write instead of overwriting it', async () => {
        responses.push({
            status: 200,
            body: {
                files: {
                    [MANIFEST_FILE]: {
                        size: 90,
                        content: JSON.stringify({
                            toolashaSync: 1,
                            chunks: 1,
                            syncSeq: 7,
                            exportedAt: '2026-05-01T00:00:00.000Z',
                        }),
                    },
                },
            },
        });
        const seen = [];

        const error = await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 4 }, ['data'], 0, null, {
            isAhead: (listed) => {
                seen.push(listed);
                return listed.syncSeq > 3;
            },
        }).catch((caught) => caught);

        expect(error.kind).toBe('behind');
        expect(seen[0]).toMatchObject({ syncSeq: 7, exportedAt: '2026-05-01T00:00:00.000Z' });
        expect(calls).toHaveLength(1);
    });

    test('a listing says when the sync data it holds gives no order', async () => {
        const manifestOf = (content) => ({ [MANIFEST_FILE]: { size: 9, content } });
        const cases = [
            // Sync data with no counter and no readable timestamp
            [manifestOf(JSON.stringify({ toolashaSync: 1, chunks: 1 })), true],
            [manifestOf(JSON.stringify({ toolashaSync: 1, chunks: 1, exportedAt: 'soon', syncSeq: -1 })), true],
            [manifestOf('{not json'), true],
            [manifestOf('{}'), true],
            [{ 'toolasha-data-000.json': { size: 4, content: 'data' } }, true],
            // An order: a counter, or a timestamp from an older build
            [manifestOf(JSON.stringify({ toolashaSync: 1, chunks: 1, syncSeq: 0 })), false],
            [manifestOf(JSON.stringify({ toolashaSync: 1, chunks: 1, exportedAt: '2026-05-01T00:00:00.000Z' })), false],
            // A gist this sync never wrote
            [{ 'notes.txt': { size: 4, content: 'mine' } }, false],
            [{}, false],
        ];
        for (const [files, expected] of cases) {
            responses.push({ status: 200, body: { files } });
            responses.push({ status: 200, body: { id: 'abc' } });
            const seen = [];
            await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 4, encrypted: { v: 1 } }, ['data'], 0, null, {
                isAhead: (listed) => {
                    seen.push(listed);
                    return false;
                },
            });
            expect(seen[0]?.unordered).toBe(expected);
        }
    });

    test('a 304 against a version the caller already reflects is never ahead', async () => {
        responses.push({ status: 304, headers: { etag: 'W/"e1"' } });
        responses.push({ status: 200, body: { id: 'abc' } });
        const known = { gistId: 'abc', etag: 'W/"e1"', files: {}, current: true, syncSeq: 3, encrypted: false };
        let asked = 0;

        await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 4 }, ['data'], 0, known, {
            isAhead: () => {
                asked += 1;
                return true;
            },
        });

        expect(asked).toBe(0);
        expect(calls[1].method).toBe('PATCH');
    });

    test('a write that replaced another device write says which versions it replaced', async () => {
        // Listed at v1; another device wrote v2 before this write landed as v3
        responses.push({
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history: [{ version: 'v1' }],
            },
        });
        responses.push({
            status: 200,
            body: { id: 'abc', history: [{ version: 'v3' }, { version: 'v2' }, { version: 'v1' }] },
        });

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 2 }, ['data']);

        expect(result).toMatchObject({ version: 'v3', basedOn: 'v1', intervening: ['v2'] });
        expect(JSON.parse(JSON.parse(calls[1].data).files[MANIFEST_FILE].content).basedOn).toBe('v1');
        expect(calls).toHaveLength(2);
    });

    test('a write that replaced more than five pushes reports the newest five and that it left some out', async () => {
        responses.push({
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history: [{ version: 'v1' }],
            },
        });
        responses.push({
            status: 200,
            body: {
                id: 'abc',
                history: ['v8', 'v7', 'v6', 'v5', 'v4', 'v3', 'v2', 'v1'].map((version) => ({ version })),
            },
        });

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 2 }, ['data']);

        expect(result.intervening).toEqual(['v3', 'v4', 'v5', 'v6', 'v7']);
        expect(result.interveningTruncated).toBe(true);
    });

    test('a write nobody raced replaced nothing, and asks nothing more', async () => {
        responses.push({
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history: [{ version: 'v1' }],
            },
        });
        responses.push({ status: 200, body: { id: 'abc', history: [{ version: 'v2' }, { version: 'v1' }] } });

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 2 }, ['data']);

        expect(result.intervening).toEqual([]);
        expect(result.interveningTruncated).toBe(false);
        expect(calls).toHaveLength(2);
    });

    test('with no history in the write answer, the check reads a fresh listing instead', async () => {
        const listed = (history) => ({
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history,
            },
        });
        responses.push(listed([{ version: 'v1' }]));
        responses.push({ status: 200, body: { id: 'abc' } });
        responses.push(listed([{ version: 'v3' }, { version: 'v2' }, { version: 'v1' }]));

        const result = await writeSyncGist('tok', 'abc', { toolashaSync: 1, chunks: 1, syncSeq: 2 }, ['data']);

        expect(result.intervening).toEqual(['v2']);
        expect(calls[2].method).toBe('GET');
    });

    test('a pressed push that cannot list the gist writes nothing', async () => {
        // A stale device would write its lower counter over a gist further along,
        // and every device holding the higher one would skip the gist as older
        responses.push({ status: 500, body: {} });

        const error = await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 2 }, ['data'], 3).catch(
            (caught) => caught
        );

        expect(error).toBeInstanceOf(GistError);
        expect(error.kind).toBe('unlisted');
        expect(error.message).toMatch(/try again/i);
        expect(calls).toHaveLength(1);
    });

    test('a confirmed push in the clear that cannot list the gist writes nothing either', async () => {
        responses.push({ status: 502, body: {} });
        let asked = 0;

        const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['plain'], 0, null, {
            confirmPlaintext: async () => {
                asked += 1;
                return true;
            },
        }).catch((caught) => caught);

        expect(error.kind).toBe('unlisted');
        expect(asked).toBe(0);
        expect(calls).toHaveLength(1);
    });

    test('counts files it is leaving in place towards the gist ceiling', async () => {
        // A file that is not ours and not a chunk survives the write, and is
        // just as real to the API's limit as the bytes being uploaded
        responses.push({ status: 200, body: { files: { 'notes.md': { size: 8_900_000 } } } });

        await expect(writeSyncGist('tok', 'abc', {}, ['x'.repeat(200_000)])).rejects.toMatchObject({
            kind: 'too-large',
        });
        // Listed, then refused — no upload spent
        expect(calls).toHaveLength(1);
    });

    test('refuses a payload too large for one gist before spending the upload', async () => {
        const huge = ['x'.repeat(9_000_001)];
        await expect(writeSyncGist('tok', null, {}, huge)).rejects.toMatchObject({ kind: 'too-large' });
        expect(calls).toHaveLength(0);
    });
});

describe('chunkIndexFromName', () => {
    test('reads the index back out of a chunk file name', () => {
        expect(chunkIndexFromName(chunkFileName(0))).toBe(0);
        expect(chunkIndexFromName(chunkFileName(42))).toBe(42);
    });

    test('is null for anything that is not a chunk file', () => {
        expect(chunkIndexFromName(MANIFEST_FILE)).toBeNull();
        expect(chunkIndexFromName('toolasha-data-notes.json')).toBeNull();
        expect(chunkIndexFromName('notes.md')).toBeNull();
        expect(chunkIndexFromName(undefined)).toBeNull();
    });
});

/**
 * What a push and a silent pull cost, in requests and bytes, at the size that
 * leaked: a full-scope backup of five ~900 KB chunks.
 */
describe('conditional reads and the cost of a sync', () => {
    const CHUNK = 900_000;
    const ETAG = 'W/"v1"';
    const manifestText = JSON.stringify({ toolashaSync: 1, chunks: 5, exportedAt: 'T' });
    const chunkTexts = [0, 1, 2, 3, 4].map((index) => String(index).repeat(CHUNK));
    const gistFiles = {
        [MANIFEST_FILE]: { size: manifestText.length, content: manifestText },
        ...Object.fromEntries(
            chunkTexts.map((text, index) => [chunkFileName(index), { size: text.length, content: text }])
        ),
    };
    const sizes = Object.fromEntries(Object.entries(gistFiles).map(([name, file]) => [name, file.size]));

    /** The gist as GitHub serves it: 304 to a matching If-None-Match, the whole gist otherwise */
    const gistAt =
        (etag, files = gistFiles) =>
        (request) =>
            request.headers?.['If-None-Match'] === etag
                ? { status: 304, body: '', headers: { ETag: etag } }
                : { status: 200, headers: { ETag: etag }, body: { id: 'abc', files } };

    /** Page-fetch traffic for one operation */
    async function measure(operation) {
        resetGmTraffic();
        const before = calls.length;
        const result = await operation();
        const { totals } = getGmTrafficSnapshot();
        return {
            result,
            requests: calls.length - before,
            sent: totals.pageRequestBytes,
            received: totals.pageResponseBytes,
        };
    }

    test('a silent pull of a version this device has downloads nothing', async () => {
        responses.push(gistAt(ETAG));
        const full = await measure(() => readSyncGist('tok', 'abc'));
        expect(full.result.etag).toBe(ETAG);
        expect(full.result.files).toEqual(sizes);

        responses.push(gistAt(ETAG));
        const conditional = await measure(() => readSyncGist('tok', 'abc', { etag: ETAG }));

        expect(calls.at(-1).headers['If-None-Match']).toBe(ETAG);
        expect(conditional.result).toEqual({ notModified: true, etag: ETAG });
        expect(full).toMatchObject({ requests: 1 });
        expect(full.received).toBeGreaterThan(5 * CHUNK);
        expect(conditional).toMatchObject({ requests: 1, received: 0 });
    });

    test('a changed gist is downloaded whole, ETag or not', async () => {
        responses.push(gistAt('W/"v2"'));
        const { payload, etag } = await readSyncGist('tok', 'abc', { etag: ETAG });
        expect(payload).toBe(chunkTexts.join(''));
        expect(etag).toBe('W/"v2"');
    });

    test('a push with a remembered listing revalidates it instead of downloading the gist', async () => {
        const written = { id: 'abc', updated_at: 'T2', files: { [MANIFEST_FILE]: { size: 10 } } };
        const pushOnce = (known) => {
            responses.push(gistAt(ETAG));
            responses.push({ status: 200, headers: { ETag: 'W/"v2"' }, body: written });
            return measure(() => writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 5, known));
        };

        const before = await pushOnce(null);
        const after = await pushOnce({ gistId: 'abc', etag: ETAG, files: sizes });

        expect(before.requests).toBe(2);
        expect(after.requests).toBe(2);
        expect(before.received).toBeGreaterThan(5 * CHUNK);
        expect(after.received).toBeLessThan(1000);
        // The write reports the version it produced, for the next push to revalidate
        expect(after.result).toMatchObject({ id: 'abc', etag: 'W/"v2"', files: { [MANIFEST_FILE]: 10 } });
    });

    test('a 304 listing still deletes every orphaned chunk the gist holds', async () => {
        responses.push(gistAt(ETAG));
        responses.push({ status: 200, body: { id: 'abc' } });

        // The local hint says one chunk; the remembered listing says five
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 1, { gistId: 'abc', etag: ETAG, files: sizes });

        expect(calls[0].headers['If-None-Match']).toBe(ETAG);
        const { files } = JSON.parse(calls[1].data);
        expect(files[chunkFileName(0)]).toEqual({ content: 'new' });
        for (const index of [1, 2, 3, 4]) expect(files[chunkFileName(index)]).toBeNull();
    });

    test('a listing remembered for another gist is not used for this one', async () => {
        responses.push(gistAt(ETAG));
        responses.push({ status: 200, body: { id: 'abc' } });

        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, { gistId: 'zzz', etag: ETAG, files: {} });

        expect(calls[0].headers['If-None-Match']).toBeUndefined();
        const { files } = JSON.parse(calls[1].data);
        for (const index of [1, 2, 3, 4]) expect(files[chunkFileName(index)]).toBeNull();
    });

    test('a conflict retry with an unchanged listing reuses the serialized body', async () => {
        vi.useFakeTimers();
        const stringify = vi.spyOn(JSON, 'stringify');
        try {
            responses.push(gistAt(ETAG));
            responses.push({ status: 409, body: { message: 'Conflict' } });
            responses.push(gistAt(ETAG));
            responses.push({ status: 200, body: { id: 'abc' } });

            const pending = writeSyncGist('tok', 'abc', { chunks: 1 }, chunkTexts, 5, {
                gistId: 'abc',
                etag: ETAG,
                files: sizes,
            });
            await vi.advanceTimersByTimeAsync(3000);
            await pending;

            const bodies = stringify.mock.calls.filter(([value]) => value?.files && value?.description);
            expect(bodies).toHaveLength(1);
            expect(calls[1].data).toBe(calls[3].data);
        } finally {
            stringify.mockRestore();
            vi.useRealTimers();
        }
    });

    test('a conflict retry whose listing changed rebuilds the body with the new orphans', async () => {
        vi.useFakeTimers();
        try {
            responses.push(gistAt(ETAG, { [MANIFEST_FILE]: { size: 1 } }));
            responses.push({ status: 409, body: { message: 'Conflict' } });
            responses.push(gistAt('W/"v3"'));
            responses.push({ status: 200, body: { id: 'abc' } });

            const pending = writeSyncGist('tok', 'abc', { chunks: 1 }, ['new']);
            await vi.advanceTimersByTimeAsync(3000);
            await pending;

            expect(JSON.parse(calls[1].data).files[chunkFileName(4)]).toBeUndefined();
            expect(JSON.parse(calls[3].data).files[chunkFileName(4)]).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    describe("a listing of this device's own write", () => {
        // The write answered with an ETag no GET matches; the gist's head is the version the write produced
        const WRITE_ETAG = 'W/"patched"';
        const own = {
            gistId: 'abc',
            etag: WRITE_ETAG,
            files: sizes,
            current: true,
            syncSeq: 4,
            encrypted: false,
            version: 'vMine',
            fromWrite: true,
        };
        const written = {
            id: 'abc',
            updated_at: 'T2',
            files: { [MANIFEST_FILE]: { size: 10 } },
            history: [{ version: 'vNext' }, { version: 'vMine' }],
        };

        /** GitHub: the head list, the gist (304 only to a GET's own ETag), and the PATCH */
        const github = (head) => (request) => {
            if (request.url.includes('/commits')) return { status: 200, body: [{ version: head }] };
            if (request.method === 'PATCH') return { status: 200, headers: { ETag: 'W/"next"' }, body: written };
            return gistAt(ETAG)(request);
        };
        const fullReads = () => calls.filter((call) => call.method === 'GET' && call.url.endsWith('/gists/abc'));

        test('an automatic push whose head is still that write reads the head, not the gist', async () => {
            responses.push(github('vMine'), github('vMine'), github('vMine'));
            let asked = 0;
            const push = await measure(() =>
                writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 5 }, ['new'], 1, own, {
                    unattended: true,
                    isAhead: () => {
                        asked += 1;
                        return true;
                    },
                })
            );

            expect(fullReads()).toHaveLength(0);
            expect(calls[0].url).toContain('/gists/abc/commits?per_page=2');
            expect(push.requests).toBe(2);
            expect(push.received).toBeLessThan(1000);
            // As a 304 listing: not asked whether it is ahead, orphans from the write's own file list,
            // and the write based on that version
            expect(asked).toBe(0);
            const body = JSON.parse(calls[1].data);
            for (const index of [1, 2, 3, 4]) expect(body.files[chunkFileName(index)]).toBeNull();
            expect(JSON.parse(body.files[MANIFEST_FILE].content).basedOn).toBe('vMine');
        });

        test("another device's write since is listed in full and asked whether it is ahead", async () => {
            responses.push(github('vOther'), github('vOther'), github('vOther'));
            let asked = 0;
            const error = await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 5 }, ['new'], 1, own, {
                unattended: true,
                isAhead: () => {
                    asked += 1;
                    return true;
                },
            }).catch((caught) => caught);

            expect(error).toMatchObject({ kind: 'behind' });
            expect(asked).toBe(1);
            expect(fullReads()).toHaveLength(1);
        });

        test('a head that cannot be read lists in full', async () => {
            responses.push({ status: 500, body: {} }, github('vMine'), github('vMine'));
            await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 5 }, ['new'], 1, own, { unattended: true });
            expect(fullReads()).toHaveLength(1);
        });

        test('a pressed push lists in full: it has no check after its write', async () => {
            responses.push(github('vMine'), github('vMine'));
            await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 5 }, ['new'], 1, own);
            expect(calls.some((call) => call.url.includes('/commits'))).toBe(false);
            expect(fullReads()).toHaveLength(1);
        });

        test('a listing from a read is revalidated by its ETag as before, never by the head', async () => {
            responses.push(github('vMine'), github('vMine'));
            const read = { ...own, etag: ETAG, fromWrite: undefined };
            await writeSyncGist('tok', 'abc', { chunks: 1, syncSeq: 5 }, ['new'], 1, read, { unattended: true });
            expect(calls.some((call) => call.url.includes('/commits'))).toBe(false);
            expect(calls[0].headers['If-None-Match']).toBe(ETAG);
        });
    });

    /** GitHub's PATCH answer: the given history, and the manifest the write sent (or another one) */
    const echoWrite =
        (history, manifestOf = (sent) => sent) =>
        (request) => {
            const sent = JSON.parse(request.body ?? request.data).files[MANIFEST_FILE].content;
            return {
                status: 200,
                body: { id: 'abc', history, files: { [MANIFEST_FILE]: { content: manifestOf(sent) } } },
            };
        };

    test('a head read is never served from a cache, on either transport', async () => {
        const { readGistHead } = await import('./gist-client.js');
        responses.push({ status: 200, body: [{ version: 'v9' }] }, { status: 200, body: [{ version: 'v9' }] });
        await readGistHead('tok', 'abc');
        await readGistHead('tok', 'abc');
        expect(calls[0].url).toMatch(/[?&]t=/);
        expect(calls[1].url).not.toBe(calls[0].url);

        // The manager fallback (a page fetch refused) asks a URL no earlier read used too
        responses.push({ fetchThrows: true }, { status: 200, body: [{ version: 'v10' }] });
        expect(await readGistHead('tok', 'abc')).toBe('v10');
        const managed = calls.filter((call) => call.transport === 'gm');
        expect(managed).toHaveLength(1);
        expect(managed[0].url).toMatch(/[?&]t=/);
        expect(new Set(calls.filter((call) => call.transport === 'fetch').map((call) => call.url)).size).toBe(3);
    });

    test("a write answered with another device's newer commit is not taken for its own", async () => {
        // Another device's commit landed before GitHub rendered this write's answer: its manifest heads it
        responses.push(
            gistAt(ETAG),
            echoWrite([{ version: 'vTheirs' }, { version: 'vMine' }], () => '{"toolashaSync":1,"chunks":1}')
        );
        const raced = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(raced).toMatchObject({ version: 'vTheirs', versionFromWrite: false });

        // Based on v1, but the answer does not put this write right on it
        const listedAtV1 = {
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history: [{ version: 'v1' }],
            },
        };
        responses.push(listedAtV1, echoWrite([{ version: 'v3' }, { version: 'v2' }, { version: 'v1' }]));
        const between = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(between).toMatchObject({ version: 'v3', versionFromWrite: false, intervening: ['v2'] });

        // Its own manifest, right on its base: its own
        responses.push(listedAtV1, echoWrite([{ version: 'v2' }, { version: 'v1' }]));
        const own = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(own).toMatchObject({ version: 'v2', versionFromWrite: true });
    });

    test('the manifest goes up compact, its echo still proves the write its own, and it reads back the same (#909)', async () => {
        const manifest = { toolashaSync: 1, chunks: 1, syncSeq: 4, scope: 'everything', hash: 'h' };
        responses.push(gistAt(ETAG), echoWrite([{ version: 'v2' }, { version: 'v1' }]));
        const written = await writeSyncGist('tok', 'abc', manifest, ['new'], 0, null);
        const patch = calls.find((call) => call.method === 'PATCH');
        const sent = JSON.parse(patch.body ?? patch.data).files[MANIFEST_FILE].content;
        expect(sent).not.toMatch(/\n| {2}/);
        expect(sent).toBe(JSON.stringify(JSON.parse(sent)));
        // No base to stand on, so only the echo of exactly this text makes the version its own
        expect(written).toMatchObject({ version: 'v2', versionFromWrite: true });
        // What every build reads it with
        expect(JSON.parse(sent)).toMatchObject(manifest);
        expect(written.manifest).toEqual(JSON.parse(sent));
    });

    test('a write whose answer leaves the manifest out (a large gist) is still its own when right on its base', async () => {
        // GitHub's real answer on a ~5 MB gist (2026-12-02): the manifest truncated, its content empty
        const leftOut = (history) => ({
            status: 200,
            body: {
                id: 'abc',
                history,
                files: { [MANIFEST_FILE]: { size: 461, truncated: true, content: '' } },
            },
        });
        const listedAtV1 = {
            status: 200,
            body: {
                files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                history: [{ version: 'v1' }],
            },
        };
        responses.push(listedAtV1, leftOut([{ version: 'v2' }, { version: 'v1' }]));
        const own = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(own).toMatchObject({ version: 'v2', versionFromWrite: true });

        // Another device's commit between the base and this answer's head: still not its own
        responses.push(listedAtV1, leftOut([{ version: 'v3' }, { version: 'v2' }, { version: 'v1' }]));
        const between = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(between).toMatchObject({ version: 'v3', versionFromWrite: false });

        // No base to stand on: the echo is required, and a left-out one answers no
        responses.push(gistAt(ETAG), leftOut([{ version: 'v2' }, { version: 'v1' }]));
        const unbased = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(unbased).toMatchObject({ version: 'v2', versionFromWrite: false });
    });

    test('readGistHead asks for one commit and returns its version, or null', async () => {
        const { readGistHead } = await import('./gist-client.js');
        responses.push({ status: 200, body: [{ version: 'v9', committed_at: 'T' }] });
        expect(await readGistHead('tok', 'abc')).toBe('v9');
        expect(calls[0]).toMatchObject({ method: 'GET' });
        expect(calls[0].url).toMatch(/\/gists\/abc\/commits\?per_page=1&t=/);

        responses.push({ status: 200, body: [] }, { status: 404, body: {} }, { networkError: true });
        expect(await readGistHead('tok', 'abc')).toBeNull();
        expect(await readGistHead('tok', 'abc')).toBeNull();
        expect(await readGistHead('tok', 'abc')).toBeNull();
    });

    test('a write hands back its manifest exactly as the gist now holds it', async () => {
        // Listed at v1 with a counter above this push's: the write raises it and records what it was based on
        responses.push(
            {
                status: 200,
                body: {
                    files: {
                        [MANIFEST_FILE]: {
                            size: 60,
                            content: JSON.stringify({ toolashaSync: 1, chunks: 1, syncSeq: 7 }),
                        },
                    },
                    history: [{ version: 'v1' }],
                },
            },
            { status: 200, body: { id: 'abc', history: [{ version: 'v2' }, { version: 'v1' }] } }
        );
        const manifest = { toolashaSync: 1, chunks: 1, syncSeq: 5, exportedAt: 'T', hash: 'h', skipped: undefined };
        const result = await writeSyncGist('tok', 'abc', manifest, ['new'], 0, null, { unattended: false });

        const sent = JSON.parse(JSON.parse(calls[1].data).files[MANIFEST_FILE].content);
        expect(sent).toMatchObject({ syncSeq: 8, basedOn: 'v1' });
        expect(result.manifest).toEqual(sent);
        // The caller's own object is left as it was
        expect(manifest.syncSeq).toBe(5);
    });

    test('a write says whether its version came from its own response or a second listing', async () => {
        // The PATCH answer names the write's version, and carries the manifest it wrote
        responses.push(gistAt(ETAG), echoWrite([{ version: 'v2' }, { version: 'v1' }]));
        const direct = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(direct).toMatchObject({ version: 'v2', versionFromWrite: true });

        // No history in the answer: the version is read back, and may be a later write's
        responses.push(
            {
                status: 200,
                body: {
                    files: { [MANIFEST_FILE]: { size: 60, content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) } },
                    history: [{ version: 'v1' }],
                },
            },
            { status: 200, body: { id: 'abc' } },
            { status: 200, body: { files: {}, history: [{ version: 'v5' }, { version: 'v2' }, { version: 'v1' }] } }
        );
        const relisted = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['new'], 0, null);
        expect(relisted).toMatchObject({ version: 'v5', versionFromWrite: false });
    });
});

describe('raw chunks already downloaded are not downloaded again', () => {
    const OWNER_GIST = 'https://gist.githubusercontent.com/u/abc/raw';
    const pinned = (hash, name) => `${OWNER_GIST}/${hash}/${name}`;
    const shaOf = (seed) => seed.repeat(40).slice(0, 40);
    const manifestText = JSON.stringify({ toolashaSync: 1, chunks: 2 });

    /** A gist response whose two chunks are truncated, served from the given raw URLs */
    const truncated = (urls, texts, etag = 'W/"v1"') => ({
        status: 200,
        headers: { ETag: etag },
        body: {
            id: 'abc',
            files: {
                [MANIFEST_FILE]: { size: manifestText.length, content: manifestText },
                [chunkFileName(0)]: { truncated: true, raw_url: urls[0], size: texts[0].length, content: '' },
                [chunkFileName(1)]: { truncated: true, raw_url: urls[1], size: texts[1].length, content: '' },
            },
        },
    });
    const rawCalls = () => calls.filter((call) => call.url.includes('gist.githubusercontent.com'));

    test('a second read of the same revision makes no raw download, and returns the same payload', async () => {
        const urls = [pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('b'), chunkFileName(1))];
        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"a":' }, { status: 200, body: '1}' });
        const first = await readSyncGist('tok', 'abc');
        expect(rawCalls()).toHaveLength(2);

        // The ETag this device asks with does not match (GitHub answers 200), but the revision is the same
        responses.push(truncated(urls, ['{"a":', '1}']));
        const second = await readSyncGist('tok', 'abc', { etag: 'W/"other"' });
        expect(rawCalls()).toHaveLength(2);
        expect(second.payload).toBe(first.payload);
        expect(second).toEqual(first);
    });

    test('a changed revision downloads its chunks as before', async () => {
        responses.push(
            truncated([pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('b'), chunkFileName(1))], ['{"a":', '1}']),
            { status: 200, body: '{"a":' },
            { status: 200, body: '1}' }
        );
        await readSyncGist('tok', 'abc');

        // Chunk 0 is unchanged in the new revision (same content hash); chunk 1 moved
        responses.push(
            truncated([pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('c'), chunkFileName(1))], ['{"a":', '2}']),
            { status: 200, body: '2}' }
        );
        const { payload } = await readSyncGist('tok', 'abc');
        expect(payload).toBe('{"a":2}');
        // Only the revision just read is held: the replaced chunk 1 is dropped
        expect(rawCacheForTests.size()).toBe(2);
        expect(rawCacheForTests.has(pinned(shaOf('b'), chunkFileName(1)))).toBe(false);
        expect(rawCalls().map((call) => call.url)).toEqual([
            pinned(shaOf('a'), chunkFileName(0)),
            pinned(shaOf('b'), chunkFileName(1)),
            pinned(shaOf('c'), chunkFileName(1)),
        ]);
    });

    test('a raw URL that follows the newest revision is never served from memory', async () => {
        const urls = [`${OWNER_GIST}/${chunkFileName(0)}`, `${OWNER_GIST}/${chunkFileName(1)}`];
        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"a":' }, { status: 200, body: '1}' });
        await readSyncGist('tok', 'abc');
        responses.push(truncated(urls, ['{"b":', '2}']), { status: 200, body: '{"b":' }, { status: 200, body: '2}' });
        expect((await readSyncGist('tok', 'abc')).payload).toBe('{"b":2}');
        expect(rawCalls()).toHaveLength(4);
    });

    test('a download cut short is not kept, so the next read downloads it again', async () => {
        const urls = [pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('b'), chunkFileName(1))];
        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"' });
        await expect(readSyncGist('tok', 'abc')).rejects.toMatchObject({ kind: 'offline' });

        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"a":' }, { status: 200, body: '1}' });
        expect((await readSyncGist('tok', 'abc')).payload).toBe('{"a":1}');
        expect(rawCalls()).toHaveLength(3);
    });

    test("this device's own write is read back without downloading it", async () => {
        const chunks = ['{"mine":', 'true}'];
        const hashes = await Promise.all(chunks.map((text) => rawCacheForTests.blobHash(text)));
        // The git blob hash of the text: SHA-1 of "blob <len>\0<text>"
        expect(await rawCacheForTests.blobHash('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
        const urls = hashes.map((hash, index) => pinned(hash, chunkFileName(index)));
        // The write's listing revalidates the remembered one (304), then the PATCH
        responses.push({ status: 304, headers: { ETag: 'W/"v0"' } });
        responses.push({
            status: 200,
            headers: { ETag: 'W/"patched"' },
            body: {
                id: 'abc',
                files: {
                    [MANIFEST_FILE]: { size: 10, content: '' },
                    [chunkFileName(0)]: { truncated: true, raw_url: urls[0], size: chunks[0].length },
                    [chunkFileName(1)]: { truncated: true, raw_url: urls[1], size: chunks[1].length },
                },
            },
        });
        await writeSyncGist('tok', 'abc', { chunks: 2 }, chunks, 2, { gistId: 'abc', etag: 'W/"v0"', files: {} });
        await rawCacheForTests.lastSeed;
        expect(rawCacheForTests.has(urls[0])).toBe(true);
        expect(rawCacheForTests.has(urls[1])).toBe(true);

        // The next pull: the ETag the write returned does not match what a GET answers with
        responses.push(truncated(urls, chunks, 'W/"get"'));
        const { payload } = await readSyncGist('tok', 'abc', { etag: 'W/"patched"' });
        expect(payload).toBe('{"mine":true}');
        expect(rawCalls()).toHaveLength(0);
    });

    test('clearing the cache makes the next read download again', async () => {
        const urls = [pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('b'), chunkFileName(1))];
        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"a":' }, { status: 200, body: '1}' });
        await readSyncGist('tok', 'abc');
        clearRawFileCache();
        expect(rawCacheForTests.size()).toBe(0);
        responses.push(truncated(urls, ['{"a":', '1}']), { status: 200, body: '{"a":' }, { status: 200, body: '1}' });
        await readSyncGist('tok', 'abc');
        expect(rawCalls()).toHaveLength(4);
    });

    test('a past revision read for a restore is not kept', async () => {
        const current = [pinned(shaOf('a'), chunkFileName(0)), pinned(shaOf('b'), chunkFileName(1))];
        responses.push(
            truncated(current, ['{"a":', '1}']),
            { status: 200, body: '{"a":' },
            { status: 200, body: '1}' }
        );
        await readSyncGist('tok', 'abc');

        const past = [pinned(shaOf('c'), chunkFileName(0)), pinned(shaOf('d'), chunkFileName(1))];
        responses.push(truncated(past, ['{"o":', '0}']), { status: 200, body: '{"o":' }, { status: 200, body: '0}' });
        expect((await readSyncGistRevision('tok', 'abc', 'v-old')).payload).toBe('{"o":0}');
        expect(rawCacheForTests.size()).toBe(2);
        expect(rawCacheForTests.has(past[0])).toBe(false);
        // The current revision's chunks are still there
        expect(rawCacheForTests.has(current[0])).toBe(true);
    });

    test('a write whose seeding finishes after a newer read leaves that read’s chunks alone', async () => {
        const chunks = ['{"mine":', 'true}'];
        const hashes = await Promise.all(chunks.map((text) => rawCacheForTests.blobHash(text)));
        const written = hashes.map((hash, index) => pinned(hash, chunkFileName(index)));

        // Hold the seeding's hashing until the newer read is done
        const subtle = globalThis.crypto.subtle;
        const realDigest = subtle.digest.bind(subtle);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const digest = vi.spyOn(subtle, 'digest').mockImplementation(async (...args) => {
            await gate;
            return realDigest(...args);
        });
        try {
            responses.push({ status: 304, headers: { ETag: 'W/"v0"' } });
            responses.push({
                status: 200,
                body: {
                    id: 'abc',
                    files: {
                        [chunkFileName(0)]: { truncated: true, raw_url: written[0], size: chunks[0].length },
                        [chunkFileName(1)]: { truncated: true, raw_url: written[1], size: chunks[1].length },
                    },
                },
            });
            await writeSyncGist('tok', 'abc', { chunks: 2 }, chunks, 2, { gistId: 'abc', etag: 'W/"v0"', files: {} });
            const seed = rawCacheForTests.lastSeed;

            // Another device's newer revision, read while the seed is still hashing
            const newer = [pinned(shaOf('e'), chunkFileName(0)), pinned(shaOf('f'), chunkFileName(1))];
            responses.push(
                truncated(newer, ['{"them":', 'true}']),
                { status: 200, body: '{"them":' },
                { status: 200, body: 'true}' }
            );
            await readSyncGist('tok', 'abc');

            release();
            expect(await seed).toBe(0);
            expect(rawCacheForTests.has(newer[0])).toBe(true);
            expect(rawCacheForTests.has(newer[1])).toBe(true);
            expect(rawCacheForTests.has(written[0])).toBe(false);
        } finally {
            digest.mockRestore();
        }
    });

    test('a write whose response names other content is not taken as this device’s', async () => {
        const chunks = ['{"mine":', 'true}'];
        // Another device's write landed in between: the response's URLs hash something else
        responses.push({ status: 304, headers: { ETag: 'W/"v0"' } });
        const urls = [pinned(shaOf('d'), chunkFileName(0)), pinned(shaOf('e'), chunkFileName(1))];
        responses.push({
            status: 200,
            body: {
                id: 'abc',
                files: {
                    [chunkFileName(0)]: { truncated: true, raw_url: urls[0], size: chunks[0].length },
                    [chunkFileName(1)]: { truncated: true, raw_url: urls[1], size: chunks[1].length },
                },
            },
        });
        await writeSyncGist('tok', 'abc', { chunks: 2 }, chunks, 2, { gistId: 'abc', etag: 'W/"v0"', files: {} });
        await rawCacheForTests.lastSeed;
        expect(rawCacheForTests.size()).toBe(0);

        responses.push(
            truncated(urls, ['{"them":', 'true}']),
            { status: 200, body: '{"them":' },
            { status: 200, body: 'true}' }
        );
        expect((await readSyncGist('tok', 'abc')).payload).toBe('{"them":true}');
        expect(rawCalls()).toHaveLength(2);
    });
});

describe('the server marker file', () => {
    const LEGACY = 'Toolasha cross-device sync (do not edit by hand)';
    // The shape GET /gists returns: files keyed by name with filename/size/raw_url, no content
    const listed = (name, size = 10) => [
        name,
        { filename: name, type: 'text/plain', size, raw_url: `https://gist.githubusercontent.com/u/x/raw/${name}` },
    ];
    // A single gist's answer carries its small files' content
    const carried = [MANIFEST_FILE, { filename: MANIFEST_FILE, type: 'text/plain', size: 2, content: '{}' }];
    const listedGist = (id, updatedAt, marker, description = LEGACY) => ({
        id,
        description,
        updated_at: updatedAt,
        files: Object.fromEntries([
            listed(MANIFEST_FILE),
            listed(chunkFileName(0)),
            ...(marker ? [listed(serverMarkerFile(marker), 80)] : []),
        ]),
    });
    const both = () => [
        listedGist('test-new', '2026-10-27T12:00:00Z', 'test'),
        listedGist('live-old', '2026-09-01T12:00:00Z', 'live'),
    ];

    test('discovery adopts the gist whose marker is this server, whatever the description says', async () => {
        responses.push({ status: 200, body: both() });
        expect(await findSyncGist('tok', 'live')).toBe('live-old');
        responses.push({ status: 200, body: both() });
        expect(await findSyncGist('tok', 'test')).toBe('test-new');
    });

    test('a gist with the other server marker is never adopted, even with an untagged description', async () => {
        responses.push({ status: 200, body: [listedGist('t', '2026-10-27T12:00:00Z', 'test', LEGACY)] });
        expect(await findSyncGist('tok', 'live')).toBeNull();
    });

    test('old untagged gists behave as before: sole one adopted on live, never on test', async () => {
        responses.push({ status: 200, body: [listedGist('u', '2026-10-27T12:00:00Z', null)] });
        expect(await findSyncGist('tok', 'live')).toBe('u');
        responses.push({ status: 200, body: [listedGist('u', '2026-10-27T12:00:00Z', null)] });
        expect(await findSyncGist('tok', 'test')).toBeNull();
    });

    test('inspection reads the marker and does not count it as another file', async () => {
        responses.push({
            status: 200,
            body: {
                id: 'g',
                description: LEGACY,
                files: Object.fromEntries([
                    listed(MANIFEST_FILE),
                    listed(chunkFileName(0)),
                    listed(serverMarkerFile('test')),
                ]),
            },
        });
        expect(await inspectSyncGist('tok', 'g')).toMatchObject({ server: 'test', isSyncGist: true, otherFiles: 0 });
    });

    test('a create writes this server marker', async () => {
        responses.push({ status: 201, body: { id: 'new-id' } });
        await writeSyncGist('tok', null, { chunks: 1, server: 'test' }, ['data'], 0, null, { server: 'test' });
        const body = JSON.parse(calls[0].data);
        expect(body.files[serverMarkerFile('test')].content).toMatch(/test server/);
        expect(body.files[serverMarkerFile('live')]).toBeUndefined();
    });

    test('a push writes its own marker and removes the other after a confirmed override', async () => {
        responses.push({
            status: 200,
            body: {
                description: LEGACY,
                files: Object.fromEntries([carried, listed(serverMarkerFile('test'))]),
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
            server: 'live',
            confirmServer: async () => true,
        });
        const { files } = JSON.parse(calls.at(-1).data);
        expect(files[serverMarkerFile('live')].content).toMatch(/live game/);
        expect(files[serverMarkerFile('test')]).toBeNull();
    });

    test('a push does not try to delete a marker that is not there', async () => {
        responses.push({ status: 200, body: { files: Object.fromEntries([carried]) } });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, { server: 'live' });
        const { files } = JSON.parse(calls.at(-1).data);
        expect(Object.hasOwn(files, serverMarkerFile('test'))).toBe(false);
    });

    test('survives an old build rewriting description and manifest without a server: still refused', async () => {
        responses.push({
            status: 200,
            body: {
                description: LEGACY,
                files: {
                    [MANIFEST_FILE]: {
                        ...listed(MANIFEST_FILE)[1],
                        content: JSON.stringify({ toolashaSync: 1, chunks: 1 }),
                    },
                    ...Object.fromEntries([listed(serverMarkerFile('test'))]),
                },
            },
        });
        const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
            server: 'live',
            unattended: true,
        }).catch((caught) => caught);
        expect(error).toBeInstanceOf(GistError);
        expect(error.kind).toBe('wrong-server');
        expect(calls.map((call) => call.method)).toEqual(['GET']);
    });

    test('a 304 listing still knows the server from the remembered file names', async () => {
        const known = {
            gistId: 'abc',
            etag: 'W/"1"',
            files: { [MANIFEST_FILE]: 10, [serverMarkerFile('test')]: 80 },
            syncSeq: 1,
            encrypted: false,
            server: null,
        };
        responses.push({ status: 304 });
        const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, known, {
            server: 'live',
            unattended: true,
        }).catch((caught) => caught);
        expect(error?.kind).toBe('wrong-server');
    });

    test('a restore of a manifest with no server leaves the markers alone', async () => {
        responses.push({
            status: 200,
            body: {
                description: LEGACY,
                files: {
                    [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                    ...Object.fromEntries([listed(serverMarkerFile('test'))]),
                },
            },
        });
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, { unattended: true });
        const { files } = JSON.parse(calls.at(-1).data);
        expect(Object.keys(files).some((name) => name.startsWith('toolasha-server-'))).toBe(false);
    });

    const plainListing = (markers) => ({
        status: 200,
        body: {
            description: LEGACY,
            files: {
                [MANIFEST_FILE]: { content: JSON.stringify({ toolashaSync: 1, chunks: 1 }) },
                ...Object.fromEntries(markers.map((marker) => listed(serverMarkerFile(marker)))),
            },
        },
    });

    test('a restore re-asserts the marker of the manifest it puts back and drops the other', async () => {
        // A confirmed override flipped the marker to live; the restore puts the test server's data back
        responses.push(plainListing(['live']));
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1, server: 'test' }, ['data'], 0, null, { unattended: true });
        const { files } = JSON.parse(calls.at(-1).data);
        expect(files[serverMarkerFile('test')].content).toMatch(/test server/);
        expect(files[serverMarkerFile('live')]).toBeNull();
    });

    test('a restore of an old build revision (test marker, manifest without server) re-asserts test over a live override', async () => {
        // A confirmed live override wrote the live marker and dropped the test one; the restore puts back the
        // revision that resolves to test through its marker alone
        responses.push(plainListing(['live']));
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
            unattended: true,
            markerServer: 'test',
        });
        const body = JSON.parse(calls.at(-1).data);
        expect(body.files[serverMarkerFile('test')].content).toMatch(/test server/);
        expect(body.files[serverMarkerFile('live')]).toBeNull();
        expect(body.description).toContain('test server');
    });

    test('both markers present: a pressed push asks, and a no writes nothing', async () => {
        const confirmServer = vi.fn(async () => false);
        responses.push(plainListing(['live', 'test']));
        const error = await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, {
            server: 'live',
            confirmServer,
        }).catch((caught) => caught);
        expect(error.kind).toBe('cancelled');
        expect(confirmServer).toHaveBeenCalledWith('test');
        expect(calls.map((call) => call.method)).toEqual(['GET']);

        confirmServer.mockImplementation(async () => true);
        responses.push(plainListing(['live', 'test']));
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, { server: 'live', confirmServer });
        const { files } = JSON.parse(calls.at(-1).data);
        expect(files[serverMarkerFile('test')]).toBeNull();
    });

    test('both markers present: an automatic push or restore deletes neither', async () => {
        responses.push(plainListing(['live', 'test']));
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1 }, ['data'], 0, null, { server: 'live', unattended: true });
        let { files } = JSON.parse(calls.at(-1).data);
        expect(files[serverMarkerFile('live')].content).toMatch(/live game/);
        expect(Object.hasOwn(files, serverMarkerFile('test'))).toBe(false);

        responses.push(plainListing(['live', 'test']));
        responses.push({ status: 200, body: { id: 'abc' } });
        await writeSyncGist('tok', 'abc', { chunks: 1, server: 'test' }, ['data'], 0, null, { unattended: true });
        ({ files } = JSON.parse(calls.at(-1).data));
        expect(Object.hasOwn(files, serverMarkerFile('live'))).toBe(false);
    });

    test('the marker is not an orphan chunk and does not count against the size ceiling', async () => {
        responses.push({
            status: 200,
            body: { files: Object.fromEntries([carried, listed(serverMarkerFile('live'), 8_999_000)]) },
        });
        responses.push({ status: 200, body: { id: 'abc' } });
        await expect(
            writeSyncGist('tok', 'abc', { chunks: 1 }, ['x'.repeat(1000)], 0, null, { server: 'live' })
        ).resolves.toMatchObject({ id: 'abc' });
    });
});

describe('listedLayout: the layout a write finds the gist in', () => {
    const split = {
        toolashaSync: 1,
        chunks: 0,
        layout: 2,
        parts: [{ f: 'toolasha-vol-head-0123456789abcdef0123.json', h: 'a'.repeat(64), n: 3 }],
    };

    test('a gist holding nothing of this sync has none, whatever else lives in it', () => {
        expect(listedLayout(null)).toBeNull();
        expect(listedLayout({ files: {} })).toBeNull();
        expect(listedLayout({ files: { 'notes.md': 40 }, manifest: null })).toBeNull();
    });

    test('split only when its manifest was read and is a split manifest', () => {
        const files = { [MANIFEST_FILE]: 300, [split.parts[0].f]: 90 };
        expect(listedLayout({ files, manifest: split })).toBe('split');
        // Part files but the manifest unread (left out of a large answer): counted as chunks, the safe side
        expect(listedLayout({ files, manifest: null, manifestUnknown: true })).toBe('chunks');
    });

    test('a chunk manifest, an unread one, a damaged one, or chunks with no manifest are chunks', () => {
        const chunkFiles = { [MANIFEST_FILE]: 200, [chunkFileName(0)]: 9000, [chunkFileName(1)]: 9000 };
        expect(listedLayout({ files: chunkFiles, manifest: { toolashaSync: 1, chunks: 2 } })).toBe('chunks');
        expect(listedLayout({ files: chunkFiles, manifest: null, manifestUnknown: true })).toBe('chunks');
        expect(listedLayout({ files: { [MANIFEST_FILE]: 20 }, manifest: null })).toBe('chunks');
        expect(listedLayout({ files: { [chunkFileName(0)]: 9000 }, manifest: null })).toBe('chunks');
        // An older build's chunk manifest over a split gist's leftover parts
        const leftover = { ...chunkFiles, [split.parts[0].f]: 90 };
        expect(listedLayout({ files: leftover, manifest: { toolashaSync: 1, chunks: 2 } })).toBe('chunks');
    });
});
