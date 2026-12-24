/**
 * GitHub Gist transport for cross-device sync.
 *
 * Everything that talks to api.github.com lives here, so the rest of the sync
 * feature never sees a token, a status code or a rate-limit header.
 *
 * Two things drive the shape of this file.
 *
 * The first is the transport. api.github.com is cross-origin, but GitHub
 * answers with `Access-Control-Allow-Origin: *` and exposes the headers this
 * file reads (ETag, Retry-After, X-RateLimit-*), and the game page ships no
 * Content-Security-Policy — so a page `fetch` reaches it. That is the primary
 * path for api.github.com, and it has to be: `GM_xmlhttpRequest` hands every
 * request body to the userscript manager's background page, and Tampermonkey
 * keeps it after the request completes. A sync push body is the whole backup,
 * several megabytes, and Firefox was measured holding hundreds of them. The GM
 * path remains the fallback when the page fetch throws (CORS, or a CSP the game
 * might add later), and the only path for every other host, whose CORS nobody
 * has checked.
 *
 * The second is that a gist file over 1 MB comes back from the API with its
 * `content` truncated and only a `raw_url` to show for it, and a gist over
 * ~10 MB is refused outright. A full backup of a played-in account passes 1 MB
 * easily, so the payload is split across numbered files under that ceiling and
 * a manifest file records how to put it back together.
 *
 * The token is never logged, never included in an error message, and never
 * written into the payload — see `sync-payload.js` for the redaction that keeps
 * it out of the thing being uploaded.
 */

import { gmRequest, gmRequestAvailable, recordPageRequest } from '../../utils/gm-traffic.js';
import {
    descriptionServer,
    isServerKind,
    isServerMarkerFile,
    markerServer,
    serverKind,
    serverMarkerContent,
    serverMarkerFile,
    syncGistDescription,
    wrongServerMessage,
} from './sync-server.js';
import {
    MAX_GIST_FILES,
    SPLIT_LAYOUT,
    isPartFileName,
    isSplitManifest,
    isSyncManifest,
    referencedParts,
    withoutLayoutFields,
} from './sync-layout.js';
import { SPLIT_READABLE_FROM, allDevicesAtLeast, stampDevices, withoutDevices } from './sync-devices.js';

/** Manifest file name; also how an existing sync gist is recognised */
export const MANIFEST_FILE = 'toolasha-sync.json';

/** Numbered payload chunks, `toolasha-data-000.json` and up */
export const CHUNK_PREFIX = 'toolasha-data-';

/**
 * Bytes per chunk file.
 *
 * The API truncates a file's inline `content` at 1 MB (1,000,000 — GitHub
 * counts in decimal megabytes here, not 1,048,576), so this leaves headroom for
 * the JSON string escaping that `JSON.stringify` adds on the way up.
 */
export const MAX_CHUNK_BYTES = 900_000;

/** A gist this large is refused by the API, so say so before spending the upload */
export const MAX_GIST_BYTES = 9_000_000;

/** Requests are abandoned rather than left hanging when the network is wedged */
const REQUEST_TIMEOUT_MS = 30_000;

const API_ROOT = 'https://api.github.com';

/**
 * A failure the sync UI can act on without reading a status code.
 *
 * `kind` is the whole point: the caller decides between "your token is wrong"
 * and "GitHub is rate-limiting you, try after 14:20" without re-deriving it
 * from HTTP.
 */
export class GistError extends Error {
    /**
     * @param {'auth'|'rate-limit'|'offline'|'not-found'|'too-large'|'conflict'|'http'|'parse'|'ambiguous'|
     *   'wrong-server'|'layout'} kind - What went wrong
     * @param {string} message - Human-readable, safe to show in a toast
     * @param {Object} [details] - Extra context, e.g. `{ resetAt }` for a rate limit
     */
    constructor(kind, message, details = {}) {
        super(message);
        this.name = 'GistError';
        this.kind = kind;
        Object.assign(this, details);
    }
}

/**
 * Parse the raw header block a userscript manager hands back.
 * @param {string} raw - CRLF-separated `name: value` lines
 * @returns {Record<string, string>} Lower-cased header names to values
 */
function parseHeaders(raw) {
    const headers = {};
    if (typeof raw !== 'string') return headers;
    for (const line of raw.split(/\r?\n/)) {
        const index = line.indexOf(':');
        if (index === -1) continue;
        headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    }
    return headers;
}

/**
 * Hosts reached with a page `fetch` before the userscript manager is tried.
 *
 * Only hosts whose CORS answer has been measured belong here; a host that
 * refuses the preflight would cost a failed fetch before every GM request.
 */
const PAGE_FETCH_HOSTS = new Set(['api.github.com']);

/**
 * Methods a failed page fetch may be replayed with through the manager: repeating them changes nothing.
 * Not PATCH: a whole-gist write whose answer was lost may have landed, and replaying the same stale
 * snapshot could overwrite a newer push another device made in between.
 */
const REPLAYABLE_METHODS = new Set(['GET', 'HEAD', 'DELETE']);

/**
 * Set once page fetches keep failing where the GM path reaches GitHub — CORS or a
 * CSP, not the network — so later requests stop paying for a doomed fetch first.
 * Module state: it lasts for the page. Falling back is what the leak was, so the
 * latch is earned, not tripped: see `FETCH_FAILURES_TO_LATCH`.
 */
let pageFetchUnusable = false;

/**
 * Consecutive fetch failures that GM answered below 500, needed before the latch sets. One is a
 * blip (a connection reset on wake); a CORS or CSP block repeats on every request. A 5xx is
 * not counted: an error page from an edge carries no CORS header, so the fetch throws for the
 * same reason GM gets the 5xx, and the page fetch is not to blame.
 */
const FETCH_FAILURES_TO_LATCH = 3;

/** Fetch failures in a row that GM answered; any page fetch that succeeds resets it. */
let fetchFailuresAnsweredByManager = 0;

/** Tests only: forget a previous fallback. */
export function resetTransportForTests() {
    pageFetchUnusable = false;
    fetchFailuresAnsweredByManager = 0;
    clearRawFileCache();
}

/**
 * The cross-origin request function this environment actually has.
 * @returns {Function|null} A GM request function, or null to fall back to fetch
 */
function getGMRequest() {
    return gmRequestAvailable() ? gmRequest : null;
}

/**
 * Whether this URL goes to a host that is reached with a page fetch first.
 * @param {string} url - Absolute URL
 * @returns {boolean} True when the page fetch is tried before GM
 */
function prefersPageFetch(url) {
    if (pageFetchUnusable || typeof fetch !== 'function') return false;
    try {
        return PAGE_FETCH_HOSTS.has(new URL(url).host);
    } catch {
        return false;
    }
}

/**
 * One request through the page's own `fetch`.
 *
 * A thrown fetch is either the network or the browser refusing the request
 * (CORS, CSP); the two look the same from here, so the error carries
 * `transportFailure` and `httpRequest` tells them apart by asking the GM path.
 * A timeout carries no flag: the server was reached and did not answer, and the
 * GM path would wait just as long.
 *
 * @param {Object} request - As for `httpRequest`
 * @param {boolean} githubHost - Omit credentials and bypass the HTTP cache
 * @returns {Promise<{status: number, text: string, headers: Record<string, string>}>} Response
 */
async function pageFetch({ method, url, headers, body, anonymous }, githubHost) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const timer = controller
        ? setTimeout(() => {
              timedOut = true;
              controller.abort();
          }, REQUEST_TIMEOUT_MS)
        : null;
    const sentBytes = typeof body === 'string' ? body.length : 0;
    try {
        const response = await fetch(url, {
            method,
            headers,
            body,
            // Authorization travels in its header only. github.com cookies are
            // never wanted, and a `*` CORS answer refuses credentialed requests.
            ...(anonymous || githubHost ? { credentials: 'omit' } : {}),
            // GitHub marks gist responses cacheable for 60 s. A listing served
            // from the browser cache can miss a chunk another device wrote a
            // moment ago, and the orphan cleanup depends on that listing.
            ...(githubHost ? { cache: 'no-store' } : {}),
            ...(controller ? { signal: controller.signal } : {}),
        });
        const text = await response.text();
        const collected = {};
        response.headers?.forEach?.((value, name) => {
            collected[String(name).toLowerCase()] = value;
        });
        recordPageRequest(url, sentBytes, text.length, false);
        return { status: response.status, text, headers: collected };
    } catch {
        recordPageRequest(url, sentBytes, 0, true);
        // The original error is not forwarded: a fetch failure message can
        // contain the request URL, and the URL is the one place a caller could
        // accidentally have put a token
        if (timedOut) throw new GistError('offline', 'GitHub did not answer in time. Try again.');
        throw new GistError('offline', 'Could not reach GitHub. Check your connection and try again.', {
            transportFailure: true,
        });
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * One HTTP request, whichever transport is available.
 *
 * Resolves for any status the server returned — including 401 and 403 — because
 * classifying those is `classify()`'s job and it needs the body. Rejects only
 * when nothing came back at all, which is what offline looks like from here.
 *
 * For api.github.com the page fetch goes first and the GM path is tried only
 * when the fetch throws. An HTTP error status is an answer, never a reason to
 * fall back: repeating a 409 through GM would double the request and put its
 * body in the manager's memory, which is what the page fetch is there to stop.
 * The fallback is remembered for the session only once GM succeeds where the
 * fetch failed; a dead network fails both and leaves the page fetch in place.
 *
 * @param {Object} options - Request
 * @param {string} options.method - HTTP method
 * @param {string} options.url - Absolute URL
 * @param {Record<string, string>} [options.headers] - Request headers
 * @param {string} [options.body] - Request body
 * @param {boolean} [options.anonymous] - Send and store no cookies (GM `anonymous`, fetch `credentials: 'omit'`)
 * @returns {Promise<{status: number, text: string, headers: Record<string, string>}>} Response
 */
export async function httpRequest({ method, url, headers = {}, body, anonymous = false }) {
    const request = { method, url, headers, body, anonymous };
    const send = getGMRequest();

    // No userscript manager (tests, or a bare page): fetch is all there is
    if (!send) return pageFetch(request, prefersPageFetch(url));
    if (!prefersPageFetch(url)) return managerRequest(send, request);

    // A request that must not be sent twice goes straight to the manager when the last page fetch
    // failed where the manager got through: trying the page first could only fail again, and that
    // failure could not be replayed (see below)
    const replayable = REPLAYABLE_METHODS.has(String(method).toUpperCase());
    if (!replayable && fetchFailuresAnsweredByManager > 0) {
        // The page fetch was not tried, so a good answer says nothing about it and leaves the run alone. A
        // manager that could not get through, or a 5xx, breaks the run exactly as in the replay below: the
        // next request goes back to the page fetch rather than staying on the manager on stale evidence.
        try {
            const response = await managerRequest(send, request);
            if (response.status >= 500) fetchFailuresAnsweredByManager = 0;
            return response;
        } catch (managerError) {
            fetchFailuresAnsweredByManager = 0;
            throw managerError;
        }
    }

    try {
        const response = await pageFetch(request, true);
        fetchFailuresAnsweredByManager = 0;
        return response;
    } catch (error) {
        if (!error?.transportFailure) {
            // A timeout, not a refusal: it says nothing about the page fetch, and breaks the run
            fetchFailuresAnsweredByManager = 0;
            throw error;
        }
        // A fetch can fail after GitHub acted on it (the connection drops while the answer comes back).
        // Replaying is safe for a read or a whole-gist overwrite, but a second POST creates a second
        // gist, so a failed POST surfaces as the failure it is and the next sync starts over.
        if (!replayable) throw error;
        let response;
        try {
            response = await managerRequest(send, request);
        } catch (managerError) {
            // Neither got through: the network, not the page fetch. That breaks the run too.
            fetchFailuresAnsweredByManager = 0;
            throw managerError;
        }
        // A 5xx says nothing about the page fetch (see above) and breaks the run: three in a row means
        // three in a row
        fetchFailuresAnsweredByManager = response.status < 500 ? fetchFailuresAnsweredByManager + 1 : 0;
        if (fetchFailuresAnsweredByManager >= FETCH_FAILURES_TO_LATCH) {
            pageFetchUnusable = true;
            console.warn(
                '[GistClient] Page fetch to GitHub keeps failing where the userscript manager does not; using it.'
            );
        }
        return response;
    }
}

/**
 * One request through the userscript manager.
 * @param {Function} send - The GM request function
 * @param {Object} request - As for `httpRequest`
 * @returns {Promise<{status: number, text: string, headers: Record<string, string>}>} Response
 */
function managerRequest(send, { method, url, headers, body, anonymous }) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            fn(value);
        };

        send({
            method,
            url,
            headers,
            data: body,
            ...(anonymous ? { anonymous: true } : {}),
            timeout: REQUEST_TIMEOUT_MS,
            onload: (response) =>
                finish(resolve, {
                    status: response.status,
                    text: response.responseText ?? '',
                    headers: parseHeaders(response.responseHeaders),
                }),
            onerror: () =>
                finish(
                    reject,
                    new GistError('offline', 'Could not reach GitHub. Check your connection and try again.')
                ),
            ontimeout: () => finish(reject, new GistError('offline', 'GitHub did not answer in time. Try again.')),
            onabort: () => finish(reject, new GistError('offline', 'The request to GitHub was cancelled.')),
        });
    });
}

/**
 * The structured half of a GitHub error response.
 *
 * Every error the API returns is JSON of the same shape — a `message`, usually a
 * `documentation_url` pointing at the rule that was broken, and for validation
 * failures an `errors` array of `{resource, field, code, message}`. Those three
 * fields are what classification is built on, because they are the API's own
 * contract; the prose inside `message` is not, and it has been reworded before.
 *
 * A body that is not JSON at all (an HTML error page from a proxy in front of
 * GitHub, say) yields empty fields rather than throwing, so classification falls
 * back to the status code alone.
 *
 * @param {string} text - Raw response body
 * @returns {{message: string, documentationUrl: string, errors: Array<Object>}} Structured fields
 */
function githubDetail(text) {
    const empty = { message: '', documentationUrl: '', errors: [] };
    if (typeof text !== 'string' || !text.trim()) return empty;

    let body;
    try {
        body = JSON.parse(text);
    } catch {
        return empty;
    }
    if (!body || typeof body !== 'object') return empty;

    return {
        message: typeof body.message === 'string' ? body.message : '',
        documentationUrl: typeof body.documentation_url === 'string' ? body.documentation_url : '',
        errors: Array.isArray(body.errors) ? body.errors : [],
    };
}

/** GitHub's quota window: no rate limit lifts later than this, whatever a clock says */
const MAX_RATE_LIMIT_WAIT_MS = 60 * 60 * 1000;

/**
 * When a rate limit lifts, on this device's clock.
 *
 * `retry-after` is a wait, so no clock matters to it, and GitHub asks for it to be honored first.
 * `x-ratelimit-reset` is a time on GitHub's clock: the wait is counted from the response's own `date` where it
 * is readable, so a device whose clock is off still waits the right length. Only the userscript manager's answer
 * has it: a page fetch cannot read the `date` header across origins, so there the wait is counted on the device's
 * clock, and a wrong one costs an hour at most. The reset describes the hourly quota, and
 * says nothing about a refusal that came with quota left.
 *
 * @param {Record<string, string>} headers - Response headers, lower-cased
 * @param {number|null} retryAfter - Seconds from `retry-after`, or null
 * @returns {Date|null} Null when GitHub did not say, or named a time already past
 */
function rateLimitLift(headers, retryAfter) {
    let wait = null;
    if (retryAfter !== null) {
        wait = retryAfter * 1000;
    } else if (!(Number(headers['x-ratelimit-remaining']) > 0)) {
        const resetSeconds = Number(headers['x-ratelimit-reset']);
        const answeredAt = Date.parse(headers.date);
        if (resetSeconds > 0) wait = resetSeconds * 1000 - (Number.isFinite(answeredAt) ? answeredAt : Date.now());
    }
    if (!Number.isFinite(wait) || wait === null || wait <= 0) return null;
    return new Date(Date.now() + Math.min(wait, MAX_RATE_LIMIT_WAIT_MS));
}

/**
 * Is this refusal a rate limit, and when does it lift?
 *
 * Both of GitHub's limits arrive as a 403 or a 429, and telling them apart from
 * a scope problem is the one classification that cannot be done on the status
 * code alone:
 *
 *   primary   — the hourly quota is spent: `x-ratelimit-remaining: 0`
 *   secondary — a burst was refused with quota still on the clock, and the only
 *               structural marks are a `retry-after` header and a
 *               documentation_url naming the secondary limits
 *
 * Order matters. The headers are checked first because they are the API's
 * contract, the documentation URL second because its path is stable, and the
 * prose in `message` last and only when nothing structural decided — matching
 * on English text is how a reworded message turns a rate limit into a mystery.
 *
 * @param {number} status - HTTP status
 * @param {Record<string, string>} headers - Response headers, lower-cased
 * @param {{message: string, documentationUrl: string}} detail - Structured fields
 * @returns {{resetAt: Date|null, secondary: boolean}|null} Null when this is not a rate limit
 */
function rateLimitInfo(status, headers, detail) {
    if (status !== 403 && status !== 429) return null;

    const quotaSpent = headers['x-ratelimit-remaining'] === '0';

    const retryAfter = Number(headers['retry-after']);
    const hasRetryAfter = Number.isFinite(retryAfter) && retryAfter > 0;

    // Covers both `/rest/overview/rate-limits-for-the-rest-api` and the
    // secondary-rate-limits page, and nothing else GitHub documents
    const documented = /rate-limit/i.test(detail.documentationUrl);

    // Last resort, and only when every structural signal was silent
    const prose =
        !quotaSpent &&
        !hasRetryAfter &&
        !documented &&
        /rate limit|abuse detection|too many requests/i.test(detail.message);

    // A 429 is unambiguous whatever the headers say; a 403 needs a reason
    if (status !== 429 && !quotaSpent && !hasRetryAfter && !documented && !prose) return null;

    return {
        resetAt: rateLimitLift(headers, hasRetryAfter ? retryAfter : null),
        secondary: !quotaSpent && (hasRetryAfter || /secondary/i.test(detail.documentationUrl)),
    };
}

/** Validation-failure signals that mean the payload was too big for one gist */
const SIZE_CODES = new Set(['too_large', 'too_long']);

/**
 * Does a 422's structured detail say the payload was oversized?
 * @param {{message: string, errors: Array<Object>}} detail - Structured fields
 * @returns {boolean|null} True/false when the detail decides, null when it is silent
 */
function looksOversized(detail) {
    for (const error of detail.errors) {
        if (SIZE_CODES.has(error?.code)) return true;
        if (typeof error?.message === 'string' && /too large|too long|maximum size|exceed/i.test(error.message)) {
            return true;
        }
    }
    if (detail.errors.length > 0) return false;
    if (/too large|maximum size|exceed/i.test(detail.message)) return true;
    return null;
}

/**
 * Turn a non-2xx response into the error the UI should show.
 *
 * Classification is by status code and the structured fields GitHub documents,
 * in that order; the prose in `message` is consulted only where nothing else can
 * decide (see `rateLimitInfo`). GitHub's own message is carried along in
 * `githubMessage` so a report can quote it without the classification depending
 * on it.
 *
 * @param {{status: number, text: string, headers: Record<string, string>}} response - What came back
 * @returns {GistError} Classified failure
 */
function classify(response) {
    const { status, headers = {} } = response;
    const detail = githubDetail(response.text);
    // Never the token: GitHub does not echo request headers, and nothing from
    // the request is put in here
    const context = { githubMessage: detail.message, documentationUrl: detail.documentationUrl };

    const rate = rateLimitInfo(status, headers, detail);
    if (rate) {
        const when = rate.resetAt ? ` Try again after ${rate.resetAt.toLocaleTimeString()}.` : ' Try again shortly.';
        const which = rate.secondary
            ? 'GitHub is throttling this token for making too many requests too quickly.'
            : 'GitHub is rate-limiting this token — its hourly quota is spent.';
        return new GistError('rate-limit', `${which}${when}`, { ...context, resetAt: rate.resetAt });
    }

    if (status === 401) {
        return new GistError(
            'auth',
            'GitHub rejected the token. Check it is correct, unexpired, and has the "gist" scope.',
            context
        );
    }
    if (status === 403) {
        // Quota was not the reason, so the token is allowed to exist and not to
        // do this — which for the gist API is always a missing scope
        return new GistError(
            'auth',
            'GitHub refused the request. The token is probably missing the "gist" scope.',
            context
        );
    }
    if (status === 404) {
        return new GistError('not-found', 'That gist no longer exists.', context);
    }
    if (status === 422) {
        const oversized = looksOversized(detail);
        if (oversized === false) {
            // A validation failure that is not about size — saying "too large"
            // would send the reader to shrink a payload that is not the problem
            const first = detail.errors[0] || {};
            const field = first.field ? ` (${first.resource || 'gist'}.${first.field})` : '';
            return new GistError(
                'http',
                `GitHub rejected the gist${field}: ${detail.message || 'validation failed'}.`,
                context
            );
        }
        return new GistError(
            'too-large',
            'GitHub refused the payload. It is most likely too large for one gist.',
            context
        );
    }
    if (status === 409) {
        // The gist changed between this request being built and landing —
        // another device (or another character's tab) pushed at the same
        // moment. Transient by nature; writeSyncGist retries it.
        return new GistError('conflict', 'Another device pushed at the same moment (HTTP 409).', context);
    }
    if (status >= 500) {
        return new GistError('http', `GitHub is having trouble (HTTP ${status}). Try again in a few minutes.`, context);
    }

    return new GistError('http', `GitHub returned an unexpected response (HTTP ${status}).`, context);
}

/**
 * An authenticated API call that expects JSON back.
 * @param {string} token - GitHub personal access token
 * @param {string} method - HTTP method
 * @param {string} path - Path under the API root, e.g. `/gists`
 * @param {Object} [payload] - Body, serialized as JSON
 * @returns {Promise<Object>} Parsed response body
 */
async function apiCall(token, method, path, payload) {
    const exchange = await apiExchange(token, method, path, {
        body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return exchange.data;
}

/**
 * An authenticated API call, with what the response said about itself.
 *
 * With `ifNoneMatch`, a 304 is an answer rather than a failure: the resource
 * still has that ETag, and GitHub sends no body (and, for an authenticated
 * request, does not count it against the rate limit).
 *
 * @param {string} token - GitHub personal access token
 * @param {string} method - HTTP method
 * @param {string} path - Path under the API root
 * @param {Object} [options] - Options
 * @param {string} [options.body] - Body, already serialized
 * @param {string|null} [options.ifNoneMatch] - ETag for a conditional request
 * @returns {Promise<{notModified: boolean, etag: string|null, data: Object|null}>} Outcome
 */
async function apiExchange(token, method, path, { body, ifNoneMatch = null } = {}) {
    if (!token) {
        throw new GistError('auth', 'No GitHub token is set. Add one in Settings → Cross-Device Sync.');
    }

    const response = await httpRequest({
        method,
        url: `${API_ROOT}${path}`,
        headers: {
            // Bearer is what fine-grained tokens require and classic tokens accept
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {}),
        },
        body,
    });
    const etag = response.headers?.etag || null;

    if (ifNoneMatch && response.status === 304) return { notModified: true, etag: etag || ifNoneMatch, data: null };

    if (response.status < 200 || response.status >= 300) {
        throw classify(response);
    }

    try {
        return { notModified: false, etag, data: JSON.parse(response.text || '{}') };
    } catch {
        throw new GistError('parse', 'GitHub sent a response this script could not read.');
    }
}

/**
 * A gist's file names and sizes, without contents — what a remembered listing
 * keeps, since that is all the orphan cleanup and the size guard read.
 * @param {Record<string, Object>|undefined} files - The `files` of a gist response
 * @returns {Record<string, number>|null} Size by file name, or null when there is no listing
 */
function fileSizes(files) {
    if (!files || typeof files !== 'object') return null;
    const sizes = {};
    for (const [name, file] of Object.entries(files)) sizes[name] = Number(file?.size) || 0;
    return sizes;
}

/**
 * What a push needs to know about the manifest already in the gist, read from
 * a gist response: its ordering counter, and whether it is encrypted.
 *
 * Both are null when the manifest is absent, truncated or does not parse, and
 * the counter is null for anything but a plain non-negative integer — the push
 * then writes what it built, exactly as before.
 *
 * `unordered` says the gist holds sync data — a manifest, or chunks — whose
 * place in the order of exchanges cannot be read: no counter and no readable
 * timestamp. Nothing then says whether it is older or newer than what the
 * caller last took, which a write that must not replace a newer exchange has
 * to know. A gist this sync never wrote holds no exchange, so it is not.
 *
 * @param {Object|null|undefined} files - The `files` map of a gist response
 * @returns {{syncSeq: number|null, encrypted: boolean|null, exportedAt: string|null, unordered: boolean,
 *   server: 'live'|'test'|null}} What the manifest says
 */
function listedManifest(files) {
    const file = files?.[MANIFEST_FILE];
    if (files && !file) return manifestFacts(files, null);
    if (!file || file.truncated || typeof file.content !== 'string')
        return manifestFacts(files, null, { unknown: true });
    let manifest = null;
    try {
        manifest = JSON.parse(file.content);
    } catch {
        manifest = null;
    }
    return manifestFacts(files, manifest);
}

/**
 * What a push needs to know about a gist's manifest (see {@link listedManifest}), from the manifest itself.
 * @param {Object|null|undefined} files - The `files` map of a gist response
 * @param {*} manifest - The parsed manifest, or null when it is missing, truncated or does not parse
 * @param {Object} [options] - Options
 * @param {boolean} [options.unknown=false] - The manifest file is there but its content was not read
 * @returns {{syncSeq: number|null, encrypted: boolean|null, exportedAt: string|null, unordered: boolean,
 *   server: 'live'|'test'|null, manifest: Object|null, manifestUnknown: boolean}} What the manifest says, the
 *   manifest when it is a sync manifest, and whether its content went unread
 */
function manifestFacts(files, manifest, { unknown = false } = {}) {
    const file = files?.[MANIFEST_FILE];
    const unread = {
        syncSeq: null,
        encrypted: null,
        exportedAt: null,
        unordered: Boolean(file),
        server: null,
        manifest: null,
        // The manifest is there but its content was not read (left out of the answer): nothing is known of it
        manifestUnknown: unknown,
    };
    // No manifest and no sync files is a gist this sync never wrote: nothing in it can be encrypted.
    // Sync chunks or parts without a manifest are an encrypted gist whose manifest was deleted, so the
    // encryption is unknown, as it is for a manifest that is there but unreadable; the push treats both as unsafe.
    if (files && !file) {
        const hasChunks = Object.keys(files).some((name) => chunkIndexFromName(name) !== null || isPartFileName(name));
        return { ...unread, encrypted: hasChunks ? null : false, unordered: hasChunks };
    }
    // The same shape readSyncGist insists on; anything else parsed but says nothing about encryption
    if (!isSyncManifest(manifest)) return unread;
    const seq = manifest?.syncSeq;
    const syncSeq = Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
    const exportedAt = typeof manifest?.exportedAt === 'string' ? manifest.exportedAt : null;
    return {
        syncSeq,
        encrypted: Boolean(manifest?.encrypted),
        exportedAt,
        unordered: syncSeq === null && !Number.isFinite(Date.parse(exportedAt ?? '')),
        // The game server the last push came from; null for a gist written before pushes said
        server: isServerKind(manifest?.server) ? manifest.server : null,
        manifest,
        manifestUnknown: false,
    };
}

/**
 * The server a gist is tagged for, from what a gist response carries.
 * The marker file wins because an older build's push rewrites the manifest and
 * description without a server but leaves a file it does not name alone.
 * @param {Object|null|undefined} files - The `files` map of a gist response
 * @param {*} description - The gist's description
 * @param {Object|null} [manifest] - An already parsed manifest, when the caller has one
 * @returns {'live'|'test'|null} The server, or null for an untagged gist
 */
function gistFilesServer(files, description, manifest = null) {
    let fromManifest;
    if (manifest) fromManifest = isServerKind(manifest.server) ? manifest.server : null;
    else fromManifest = listedManifest(files).server;
    return markerServer(files ? Object.keys(files) : null) ?? fromManifest ?? descriptionServer(description);
}

/**
 * Split a payload into files small enough that GitHub returns them whole.
 *
 * Sliced by UTF-16 code units rather than bytes, which over-counts for ASCII and
 * so errs towards smaller chunks — the safe direction. Slicing between a
 * surrogate pair would corrupt the character, so a split that lands on a high
 * surrogate steps back one.
 *
 * @param {string} text - The payload
 * @param {number} [maxBytes] - Ceiling per chunk
 * @returns {Array<string>} Chunks, in order; joining them returns the input
 */
export function chunkPayload(text, maxBytes = MAX_CHUNK_BYTES) {
    if (!text) return [''];

    const chunks = [];
    let start = 0;
    while (start < text.length) {
        let end = Math.min(start + maxBytes, text.length);
        const code = text.charCodeAt(end - 1);
        // High surrogate at the boundary: its partner is in the next chunk
        if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
        chunks.push(text.slice(start, end));
        start = end;
    }
    return chunks;
}

/**
 * Chunk file name for an index. Zero-padded so the files sort in order in the
 * gist's own web view, which is where someone will look when they distrust it.
 * @param {number} index - Zero-based chunk index
 * @returns {string} File name
 */
export function chunkFileName(index) {
    return `${CHUNK_PREFIX}${String(index).padStart(3, '0')}.json`;
}

/**
 * The chunk index a gist file name encodes, or null when it is not a chunk.
 * @param {string} name - Gist file name
 * @returns {number|null} Zero-based chunk index
 */
export function chunkIndexFromName(name) {
    if (typeof name !== 'string' || !name.startsWith(CHUNK_PREFIX)) return null;
    const match = /^(\d+)\.json$/.exec(name.slice(CHUNK_PREFIX.length));
    if (!match) return null;
    return Number(match[1]);
}

/** Gists per page of the list discovery reads (GitHub's ceiling) */
const DISCOVERY_PAGE_SIZE = 100;

/** Pages of the gist list discovery reads at most */
const DISCOVERY_PAGES = 5;

/**
 * Find an existing sync gist belonging to the token's owner, for this game server.
 *
 * The point is a second device: the user pastes the same token and the gist id
 * is discovered rather than typed. Up to `DISCOVERY_PAGES` pages of the list
 * are read: a sync gist is touched on every push, so it sits near the top of a
 * list ordered by update time, but an account with many gists can push an idle
 * server's one past the first page.
 *
 * One token commonly holds a gist for the live game and one for the test
 * server, and the gist list carries descriptions but no file contents, so the
 * description is what tells them apart (see `sync-server.js`):
 * - a gist tagged for this server wins, the most recently updated one;
 * - a gist tagged for the other server is never adopted;
 * - an untagged gist (written before gists named a server) is never adopted on
 *   the test server, and on live only when it is the only one: with several,
 *   nothing says which is live's, and adopting the busiest is how a live game
 *   once ended up on the test server's gist. That case throws rather than
 *   answering "none", because "none" makes the next push create a gist.
 *
 * @param {string} token - GitHub personal access token
 * @param {'live'|'test'} [server] - The server to find a gist for; the page's own by default
 * @returns {Promise<string|null>} Gist id, or null when this server has none
 * @throws {GistError} `ambiguous` when several untagged gists could be live's
 */
export async function findSyncGist(token, server = serverKind()) {
    // Every page up to the cap: an untagged gist on page 3 still makes two, and a tagged one there
    // still beats creating a third
    const gists = [];
    for (let page = 1; page <= DISCOVERY_PAGES; page += 1) {
        const listed = await apiCall(token, 'GET', `/gists?per_page=${DISCOVERY_PAGE_SIZE}&page=${page}`);
        if (!Array.isArray(listed)) break;
        gists.push(...listed);
        if (listed.length < DISCOVERY_PAGE_SIZE) break;
    }
    const updated = (gist) => {
        const at = Date.parse(gist?.updated_at ?? '');
        return Number.isFinite(at) ? at : 0;
    };
    // Newest first whatever order the list came in; a stable sort keeps the list's order for ties
    const sync = gists
        .filter((gist) => gist?.files && Object.hasOwn(gist.files, MANIFEST_FILE) && typeof gist.id === 'string')
        .sort((a, b) => updated(b) - updated(a));
    // A gist's server: its marker file, else its description (the list carries no manifest content)
    const serverOf = (gist) => markerServer(Object.keys(gist.files)) ?? descriptionServer(gist.description);
    const tagged = sync.find((gist) => serverOf(gist) === server);
    if (tagged) return tagged.id;
    if (server !== 'live') return null;
    const untagged = sync.filter((gist) => serverOf(gist) === null);
    if (untagged.length === 1) return untagged[0].id;
    if (untagged.length > 1) {
        throw new GistError(
            'ambiguous',
            `This token has ${untagged.length} Toollennium sync gists that do not say which game server they are ` +
                'for, so none was picked.'
        );
    }
    return null;
}

/**
 * What a gist is, read before this device switches to it: whether it exists
 * for this token, whether it holds sync data, and which server it is tagged for.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @returns {Promise<{id: string, isSyncGist: boolean, server: 'live'|'test'|null, public: boolean,
 *   otherFiles: number}>} What the gist is: whether it is public, and how many of its files are not sync files
 * @throws {GistError} `not-found` when the gist does not exist or the token cannot see it, and the
 *   transport's own failures
 */
export async function inspectSyncGist(token, gistId) {
    const gist = await apiCall(token, 'GET', `/gists/${encodeURIComponent(gistId)}`);
    const files = gist?.files && typeof gist.files === 'object' ? gist.files : {};
    return {
        id: typeof gist?.id === 'string' ? gist.id : gistId,
        isSyncGist: Object.hasOwn(files, MANIFEST_FILE),
        server: gistFilesServer(files, gist?.description),
        // A sync gist must be secret: anyone can read a public one
        public: gist?.public === true,
        // Files that are neither the manifest nor a chunk or part: other content a push would sit beside
        otherFiles: Object.keys(files).filter(
            (name) =>
                name !== MANIFEST_FILE &&
                chunkIndexFromName(name) === null &&
                !isPartFileName(name) &&
                !isServerMarkerFile(name)
        ).length,
    };
}

/** Head reads so far, so two in one millisecond still ask different URLs */
let headReadCount = 0;

/**
 * The gist's newest version (the head of its `history`), read without its files.
 *
 * A conditional read of the gist answers 304 only against an ETag a GET gave: the ETag a write's
 * response carries never matches a later GET, so after this device's own push the next conditional
 * read downloaded the whole gist to learn that nothing had moved. This asks the commits list for one
 * entry instead, about a kilobyte. A version is the sha of a commit, and every write makes a new one,
 * so a head equal to the version this device wrote proves nobody has written since.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @returns {Promise<string|null>} The newest version, or null when it could not be read (the caller then
 *   reads the gist in full, as it did before)
 */
export async function readGistHead(token, gistId) {
    return (await readGistHeadCommit(token, gistId))?.version ?? null;
}

/**
 * The gist's newest version and GitHub's time for it (its `committed_at`), or null when either cannot be read.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {Object} [options] - Options
 * @param {boolean} [options.withParent=false] - Ask for two commits, so the answer names the version under the head
 * @returns {Promise<{version: string, committedAt: number|null, parent?: string|null}|null>} The head, or null.
 *   With `withParent`, `parent` is the version right under it (null when the head is the gist's first)
 */
async function readGistHeadCommit(token, gistId, { withParent = false } = {}) {
    try {
        // Never from a cache: GitHub marks the answer cacheable for 60 s, a write does not invalidate it, and
        // the manager fallback has no `no-store`. A query no two reads share keeps any cache out of it
        headReadCount += 1;
        const fresh = `${Date.now()}-${headReadCount}`;
        const path = `/gists/${encodeURIComponent(gistId)}/commits?per_page=${withParent ? 2 : 1}&t=${fresh}`;
        const exchange = await apiExchange(token, 'GET', path);
        const entry = Array.isArray(exchange.data) ? exchange.data[0] : null;
        const head = entry?.version;
        if (typeof head !== 'string' || !head) return null;
        if (!withParent) return { version: head, committedAt: commitTime(entry) };
        const under = exchange.data[1]?.version;
        return {
            version: head,
            committedAt: commitTime(entry),
            parent: typeof under === 'string' && under ? under : null,
        };
    } catch (error) {
        console.warn('[GistClient] Could not read the gist head:', error?.message || error);
        return null;
    }
}

/**
 * GitHub's time for a history entry (`committed_at`), in milliseconds, or null.
 * @param {*} entry - A gist history or commits entry
 * @returns {number|null} Milliseconds
 */
function commitTime(entry) {
    const at = typeof entry?.committed_at === 'string' ? Date.parse(entry.committed_at) : NaN;
    return Number.isFinite(at) ? at : null;
}

/**
 * Read the manifest and every chunk out of a gist.
 *
 * A file the API truncated is re-fetched from its `raw_url`. That should not
 * happen with chunks under the ceiling, but a gist edited by hand in the browser
 * can produce one, and losing half a backup silently is much worse than one
 * extra request.
 *
 * With `etag`, the read is conditional: a gist that still has that ETag comes
 * back as `{notModified: true}` with nothing downloaded. Every gist response
 * carries every file's content, so this is the difference between a few hundred
 * bytes and the whole backup.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {Object} [options] - Options
 * @param {string|null} [options.etag] - ETag of a version this device already has
 * @returns {Promise<{notModified?: boolean, manifest?: Object, payload?: string, updatedAt?: string,
 *   etag: string|null, files?: Record<string, number>}>} Reassembled contents, the response's ETag, and the
 *   gist's file sizes by name
 */
export async function readSyncGist(token, gistId, { etag = null } = {}) {
    const exchange = await apiExchange(token, 'GET', `/gists/${encodeURIComponent(gistId)}`, { ifNoneMatch: etag });
    if (exchange.notModified) return { notModified: true, etag: exchange.etag };
    return parseSyncGist(token, gistId, exchange, { current: true });
}

/**
 * Read one past revision of the sync gist: what a given write left there.
 *
 * For the write check in `writeSyncGist`: a push that finds another device
 * wrote between its listing and its own write reads that device's revision
 * back to merge it in, rather than leave it overwritten.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {string} version - The revision's version (a `history` entry's `version`)
 * @returns {Promise<{manifest: Object, payload: string, history: Array<string>, version: string|null}>}
 *   That revision's manifest and reassembled contents
 */
export async function readSyncGistRevision(token, gistId, version) {
    const path = `/gists/${encodeURIComponent(gistId)}/${encodeURIComponent(version)}`;
    const exchange = await apiExchange(token, 'GET', path);
    return parseSyncGist(token, gistId, exchange);
}

/**
 * The versions a gist response's `history` lists, newest first.
 * @param {Object|null|undefined} gist - A gist response body
 * @returns {Array<string>|null} Versions, or null when the response carries no history
 */
function historyVersions(gist) {
    if (!Array.isArray(gist?.history)) return null;
    return gist.history.map((entry) => entry?.version).filter((version) => typeof version === 'string');
}

/** How many replaced revisions one write check reads back, at most */
const MAX_INTERVENING = 5;

/**
 * The versions written between a write's base and the write itself — other
 * devices' pushes this write replaced — oldest first, the newest
 * `MAX_INTERVENING` of them.
 *
 * Empty when there were none, and when it cannot be told: no base recorded
 * (a gist listed before versions were), or no history to read.
 *
 * @param {Array<string>|null} history - The gist's versions after the write, newest first
 * @param {string|null} basedOn - The version the write was based on
 * @returns {{versions: Array<string>, truncated: boolean}} Replaced versions, oldest first, and whether older
 *   ones were left out for being past the limit
 */
function interveningVersions(history, basedOn) {
    if (!basedOn || !Array.isArray(history) || history.length < 2) return { versions: [], truncated: false };
    const base = history.indexOf(basedOn);
    return replacedBetween(history, base === -1 ? history.length : base);
}

/**
 * The versions a write's history lists between the write and an index, oldest first, at most `MAX_INTERVENING`.
 * @param {Array<string>} history - The gist's versions after the write, newest first
 * @param {number} below - The index to stop before
 * @returns {{versions: Array<string>, truncated: boolean}} As {@link interveningVersions}
 */
function replacedBetween(history, below) {
    const between = history.slice(1, below);
    return { versions: between.slice(0, MAX_INTERVENING).reverse(), truncated: between.length > MAX_INTERVENING };
}

/**
 * The manifest a gist version holds, read whole (GitHub leaves a large gist's manifest out of the answer; it is
 * then fetched by its pinned raw URL), or null when it cannot be read or is not a sync manifest.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {string} version - The version
 * @returns {Promise<Object|null>} The manifest
 */
async function versionManifest(token, gistId, version) {
    const known = recalledManifest(gistId, version);
    if (known) return known;
    try {
        const path = `/gists/${encodeURIComponent(gistId)}/${encodeURIComponent(version)}`;
        const exchange = await apiExchange(token, 'GET', path);
        const file = exchange.data?.files?.[MANIFEST_FILE];
        if (!file) return null;
        const manifest = JSON.parse(await readFileContent(token, file, MANIFEST_FILE, { remember: false }));
        return isSyncManifest(manifest) ? manifest : null;
    } catch {
        return null;
    }
}

/**
 * Whether a gist version holds exactly the manifest a write sent: read whole and equal, else no.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {string|null} version - The version
 * @param {string} manifestText - The manifest as the write sent it
 * @returns {Promise<boolean>} True only when proven
 */
async function holdsManifest(token, gistId, version, manifestText) {
    if (typeof version !== 'string' || !version) return false;
    const manifest = await versionManifest(token, gistId, version);
    if (!manifest) return false;
    try {
        return JSON.stringify(manifest) === JSON.stringify(JSON.parse(manifestText));
    } catch {
        return false;
    }
}

/**
 * A write's replaced versions without the part repairs that sit right on its base.
 *
 * A split write that finds parts missing after it lands sends them again in a commit of their own, the manifest
 * untouched (see {@link repairMissingParts}). A device that listed the gist between the two commits writes based
 * on the first and finds the repair between its base and its own write. The repair's manifest is its base's,
 * byte for byte, and a split manifest names every part by the hash of its content, so the repair holds exactly
 * the payload this write was based on: nothing in it was replaced, and folding it in or putting it back only
 * writes the same data again.
 *
 * Only the run of versions right above the base is dropped, and only while each one's manifest is read whole and
 * equals the base's. Anything not read (a failed request, no manifest), or a chunk manifest, is left as replaced,
 * as before.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {Array<string>|null} history - The gist's versions after the write, newest first
 * @param {string|null} basedOn - The version the write was based on
 * @param {{versions: Array<string>, truncated: boolean}} intervening - From {@link interveningVersions}
 * @returns {Promise<{versions: Array<string>, truncated: boolean}>} The replaced versions
 */
async function withoutRepairsOfBase(token, gistId, history, basedOn, intervening) {
    if (!intervening.versions.length || !basedOn || !Array.isArray(history)) return intervening;
    const base = history.indexOf(basedOn);
    if (base < 2) return intervening;
    const baseManifest = await versionManifest(token, gistId, basedOn);
    if (!isSplitManifest(baseManifest)) return intervening;
    const baseText = JSON.stringify(baseManifest);
    let below = base;
    while (below > 1) {
        const manifest = await versionManifest(token, gistId, history[below - 1]);
        if (!manifest || JSON.stringify(manifest) !== baseText) break;
        below -= 1;
    }
    return below === base ? intervening : replacedBetween(history, below);
}

/**
 * A gist response read as a sync gist: manifest checked, chunks reassembled.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {{data: Object, etag: string|null}} exchange - The response
 * @param {Object} [options] - Options
 * @param {boolean} [options.current=false] - The gist's current revision: the raw cache then keeps only its chunks
 * @returns {Promise<Object>} What `readSyncGist` returns
 */
async function parseSyncGist(token, gistId, exchange, { current = false } = {}) {
    const gist = exchange.data;
    const files = gist?.files || {};

    const manifestFile = files[MANIFEST_FILE];
    if (!manifestFile) {
        throw new GistError('parse', 'That gist is not a Toollennium sync gist — it has no manifest file.');
    }

    // Fetched outside the parse try/catch: a transport failure here (offline,
    // auth, rate limit) must keep its own classification — swallowing it into
    // "corrupt manifest" sends the reader to repair a gist that is fine.
    const manifestText = await readFileContent(token, manifestFile, MANIFEST_FILE, { remember: current });

    let manifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch {
        throw new GistError(
            'parse',
            `The sync gist's ${MANIFEST_FILE} is not valid JSON (gist ${gistId}). Push from a good device to replace it.`
        );
    }

    // Every manifest this script has ever written carries the marker and a
    // chunk count. A file that parses but has neither is not ours — a backup
    // pasted into the gist by hand looks exactly like this, and reading it as
    // a manifest would quietly resolve to an empty payload.
    // A split manifest (layout 2) writes `chunks: 0` on purpose, so a build from before it stops right here
    if (!isSyncManifest(manifest)) {
        throw new GistError(
            'parse',
            `The ${MANIFEST_FILE} in gist ${gistId} is not one this script wrote — it looks edited or replaced by ` +
                'hand. Pushing from a good device rewrites it.'
        );
    }

    const history = historyVersions(gist);
    // Only the current revision: what a past revision's response lists as its history is not this tab's to trust
    if (current) rememberManifest(gistId, history?.[0] ?? null, manifest);

    const rawUrls = manifestFile.raw_url ? [manifestFile.raw_url] : [];
    let payload;
    let parts;
    if (isSplitManifest(manifest)) {
        parts = await readSplitParts(token, gistId, files, manifest, rawUrls, current);
        payload = null;
    } else {
        const chunkCount = Number(manifest?.chunks) || 0;
        const chunks = [];
        for (let index = 0; index < chunkCount; index += 1) {
            const name = chunkFileName(index);
            const file = files[name];
            if (!file) {
                throw new GistError('parse', `The sync gist is missing ${name}. Push again to replace it.`);
            }
            chunks.push(await readFileContent(token, file, name, { remember: current }));
            if (file.raw_url) rawUrls.push(file.raw_url);
        }
        payload = chunks.join('');
    }

    // Older revisions are never read again in the ordinary loop, so the cache holds one gist, not a pile of them
    if (current) keepOnlyRawFiles(rawUrls);

    return {
        manifest,
        // The server the gist is tagged for: its marker file's word, else its manifest's, else its description's
        server: gistFilesServer(files, gist?.description, manifest),
        // The packed payload of a chunk gist; null for a split one, whose packed parts are in `parts`
        payload,
        ...(parts ? { parts } : {}),
        updatedAt: gist?.updated_at ?? null,
        etag: exchange.etag,
        files: fileSizes(files),
        history,
        version: history?.[0] ?? null,
    };
}

/** Part downloads a split read runs at once */
const PART_READS_AT_ONCE = 6;

/**
 * The packed content of every part a split manifest lists, in its order.
 *
 * A part the manifest names may be missing from the gist: a write reuses parts its base manifest named, and
 * another device's write, decided against an older listing, can delete one before this write lands (the write
 * puts it back in a files-only write, which can itself fail: a closed tab, the network). Such a part is read
 * from the revision the manifest says it was based on (`basedOn`), where the write found it. Names are content
 * addressed and every part is checked against its hash when it is opened, so a file from there is the same part.
 * Only when that revision does not have it either is the read refused, as `offline` (try again later), never
 * `parse`, which would ask for a Push over a gist that is fine.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {Record<string, Object>} files - The gist response's files
 * @param {Object} manifest - The split manifest
 * @param {Array<string>} rawUrls - Collects the raw URLs read, for the raw cache
 * @param {boolean} current - The gist's current revision (downloads are kept in the raw cache)
 * @returns {Promise<Array<string>>} Each part's file content
 */
async function readSplitParts(token, gistId, files, manifest, rawUrls, current) {
    const entries = manifest.parts;
    const gone = () =>
        new GistError(
            'offline',
            'The sync gist changed while it was being read (one of its parts is gone). Sync tries again shortly.'
        );
    // The base revision's files, read once and only when a part is not in this one
    let baseFiles = null;
    const fromBase = async (name) => {
        const basedOn = typeof manifest.basedOn === 'string' && manifest.basedOn ? manifest.basedOn : null;
        if (!basedOn) throw gone();
        baseFiles ??= (async () => {
            const path = `/gists/${encodeURIComponent(gistId)}/${encodeURIComponent(basedOn)}`;
            const exchange = await apiExchange(token, 'GET', path);
            return exchange.data?.files || {};
        })();
        let listed;
        try {
            listed = await baseFiles;
        } catch (error) {
            // The base revision itself cannot be read for being gone: still a moving gist, not a gone one
            if (error instanceof GistError && error.kind === 'not-found') throw gone();
            throw error;
        }
        const file = listed[name];
        if (!file) throw gone();
        const content = await readFileContent(token, file, name, { remember: current });
        if (file.raw_url) rawUrls.push(file.raw_url);
        return content;
    };
    const contents = new Array(entries.length);
    let next = 0;
    const worker = async () => {
        while (next < entries.length) {
            const index = next;
            next += 1;
            const name = entries[index].f;
            const file = files[name];
            if (!file) {
                contents[index] = await fromBase(name);
                continue;
            }
            try {
                contents[index] = await readFileContent(token, file, name, { remember: current });
                if (file.raw_url) rawUrls.push(file.raw_url);
            } catch (error) {
                // Listed, but deleted before its download (a 404 from the raw host): the same as not listed
                if (!(error instanceof GistError) || !error.fileGone) throw error;
                contents[index] = await fromBase(name);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(PART_READS_AT_ONCE, entries.length) }, worker));
    return contents;
}

/**
 * Manifests this tab has read or written, by gist and version. A listing proved unchanged (a 304, or the head
 * still at a version) carries no file contents, and a split write needs the manifest it is based on to know
 * which parts are already there.
 */
const manifestMemo = new Map();

/** Versions {@link manifestMemo} keeps */
const MANIFEST_MEMO_MAX = 8;

/**
 * Remember the manifest a gist holds at a version.
 * @param {string} gistId - Gist id
 * @param {string|null} version - The version
 * @param {Object|null} manifest - Its manifest
 */
function rememberManifest(gistId, version, manifest) {
    if (!gistId || typeof version !== 'string' || !version || !isSyncManifest(manifest)) return;
    const key = `${gistId}@${version}`;
    manifestMemo.delete(key);
    manifestMemo.set(key, manifest);
    while (manifestMemo.size > MANIFEST_MEMO_MAX) manifestMemo.delete(manifestMemo.keys().next().value);
}

/**
 * The manifest remembered for a gist version, or null.
 * @param {string} gistId - Gist id
 * @param {string|null|undefined} version - The version
 * @returns {Object|null} The manifest
 */
function recalledManifest(gistId, version) {
    if (!gistId || typeof version !== 'string' || !version) return null;
    return manifestMemo.get(`${gistId}@${version}`) ?? null;
}

/**
 * Raw file bodies this tab already holds, by revision-pinned `raw_url`.
 *
 * Every full read of the gist downloads its truncated chunks again from
 * gist.githubusercontent.com, about 700 KB each. The leader's automatic push
 * reads the whole gist before it merges (sync-manager `_mergeIntoUpload`),
 * and its pulls read it again whenever the ETag they ask with does not match,
 * so one tab was measured fetching chunks two dozen times in forty minutes.
 * A pinned raw URL names one file's content for good, so a second download of
 * it can only return the bytes the first did.
 *
 * Only URLs of the pinned form are kept (`/raw/<40 hex>/<file>`); a
 * `/raw/<file>` URL follows the gist's newest revision and is never cached.
 * Filled from downloads that passed their size check, and from this device's
 * own writes when the write's response names the file by the git blob hash of
 * exactly what was sent (see {@link seedRawCacheFromWrite}). Page memory only,
 * per tab, capped at {@link RAW_CACHE_MAX_CHARS}, oldest dropped first, and cut
 * to one revision's chunks whenever the current revision is read or written.
 * A past revision's read (a restore) is served from it but never added to it.
 * Cleared by {@link clearRawFileCache}.
 */
const rawFileCache = new Map();

/** Cap on the characters {@link rawFileCache} holds: a whole full-scope gist and then some */
const RAW_CACHE_MAX_CHARS = 16_000_000;

/** Characters currently held in {@link rawFileCache} */
let rawCacheChars = 0;

/**
 * Bumped whenever the cache is cleared or cut to a revision read later. A
 * write's seeding, which nothing awaits, checks it did not move meanwhile
 * before adding anything: otherwise a seed finishing after a newer read (or
 * after sync was switched off) would put a dead revision back, or drop the
 * newer one.
 */
let rawCacheEpoch = 0;

/**
 * Forget every cached chunk. For sync switched off, a different token or gist,
 * and teardown (sync-manager), so a tab that stops syncing does not keep
 * megabytes of the gist in memory.
 */
export function clearRawFileCache() {
    rawFileCache.clear();
    rawCacheChars = 0;
    rawCacheEpoch += 1;
    manifestMemo.clear();
}

/** A revision-pinned gist raw URL: `https://gist.githubusercontent.com/<owner>/<gist>/raw/<sha>/<file>` */
const PINNED_RAW_URL = /^https:\/\/gist\.githubusercontent\.com\/[^/?#]+\/[^/?#]+\/raw\/([0-9a-f]{40})\/[^?#]+$/;

/**
 * The content hash a pinned raw URL carries, or null when the URL is not pinned.
 * @param {string} url - A file's `raw_url`
 * @returns {string|null} The 40-hex hash
 */
function pinnedRawHash(url) {
    const match = typeof url === 'string' ? PINNED_RAW_URL.exec(url) : null;
    return match ? match[1] : null;
}

/**
 * Remember a raw file body under its pinned URL.
 * @param {string} url - The file's pinned `raw_url`
 * @param {string} text - Its body
 */
function rememberRawFile(url, text) {
    if (!pinnedRawHash(url) || typeof text !== 'string' || text.length > RAW_CACHE_MAX_CHARS) return;
    if (rawFileCache.has(url)) {
        rawCacheChars -= rawFileCache.get(url).length;
        rawFileCache.delete(url);
    }
    rawFileCache.set(url, text);
    rawCacheChars += text.length;
    for (const [oldest, body] of rawFileCache) {
        if (rawCacheChars <= RAW_CACHE_MAX_CHARS) break;
        rawFileCache.delete(oldest);
        rawCacheChars -= body.length;
    }
}

/**
 * Drop every cached raw file but these: the revision just read or written.
 * @param {Array<string>} urls - Raw URLs to keep
 */
function keepOnlyRawFiles(urls) {
    rawCacheEpoch += 1;
    const keep = new Set(urls);
    for (const [url, body] of rawFileCache) {
        if (keep.has(url)) continue;
        rawFileCache.delete(url);
        rawCacheChars -= body.length;
    }
}

/**
 * The git blob hash of a text: SHA-1 over `blob <bytes>\0<content>`.
 * @param {string} text - File content
 * @returns {Promise<string|null>} Lowercase hex, or null where SubtleCrypto is missing
 */
async function gitBlobHash(text) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const body = new TextEncoder().encode(text);
    const header = new TextEncoder().encode(`blob ${body.length}\0`);
    const whole = new Uint8Array(header.length + body.length);
    whole.set(header, 0);
    whole.set(body, header.length);
    const digest = new Uint8Array(await subtle.digest('SHA-1', whole));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * After this device writes the gist, keep what it sent under the raw URLs the
 * write's response gives, so the next read of that revision (the next pull, the
 * merge before the next push) does not download this device's own chunks back.
 *
 * Kept only when the URL's hash is the git blob hash of exactly the text sent.
 * Anything else (a URL of another form, a hash of something else: a write by
 * another device landing in between, content GitHub normalized) is left for a
 * real download. Best effort: never throws, and nothing waits on it.
 * @param {Record<string, Object>|undefined} responseFiles - The `files` of the write's response
 * @param {Record<string, {content: string}>} sent - What the write sent, by file name
 * @param {Array<string>} [unchanged=[]] - Files the write's manifest names that it did not send (a split write's
 *   parts already in the gist): their pinned URLs are the same as before, and what the cache holds of them stays
 * @returns {Promise<number>} How many files were kept
 */
async function seedRawCacheFromWrite(responseFiles, sent, unchanged = []) {
    const startedAt = rawCacheEpoch;
    const matched = [];
    try {
        if (!responseFiles || typeof responseFiles !== 'object') return 0;
        for (const [name, entry] of Object.entries(sent)) {
            const url = responseFiles[name]?.raw_url;
            const pinned = pinnedRawHash(url);
            const text = entry?.content;
            if (!pinned || typeof text !== 'string') continue;
            if ((await gitBlobHash(text)) !== pinned) continue;
            matched.push([url, text]);
        }
        // A read of the gist, or a clear, happened while hashing: what it left is newer than this write's
        // view, so the seed adds and drops nothing (the next read downloads, which is all it costs)
        if (!matched.length || rawCacheEpoch !== startedAt) return 0;
        for (const [url, text] of matched) rememberRawFile(url, text);
        // The write is the gist's newest revision: what was cached of earlier ones is dead
        const kept = unchanged.map((name) => responseFiles[name]?.raw_url).filter((url) => typeof url === 'string');
        keepOnlyRawFiles([...matched.map(([url]) => url), ...kept]);
        return matched.length;
    } catch (error) {
        console.warn('[GistClient] Could not keep the written chunks for the next read:', error?.message || error);
        return 0;
    }
}

/** Tests only: what the raw cache holds, the blob hash, and the last write's seeding to wait on. */
export const rawCacheForTests = {
    size: () => rawFileCache.size,
    has: (url) => rawFileCache.has(url),
    blobHash: (text) => gitBlobHash(text),
    lastSeed: null,
};

/**
 * Download a truncated file from its `raw_url`, keeping the body out of the userscript manager.
 *
 * GitHub truncates sync chunks in practice even under {@link MAX_CHUNK_BYTES}, so every full read
 * of the gist downloads most of the backup again from gist.githubusercontent.com. Sent through
 * `GM_xmlhttpRequest`, each of those bodies landed in the manager's background process and stayed
 * there: one tab was measured moving ~690 MB that way in under a day. That host answers a plain
 * GET with `Access-Control-Allow-Origin: *` but refuses a preflight, so the page fetch goes without
 * the Authorization header — a raw URL is revision-pinned and readable without it, and the payload
 * is encrypted. Anything but a 2xx (a refusal, a block, a 404) is asked again the old way, with
 * the token, through the manager.
 * @param {string} token - GitHub personal access token, for the fallback only
 * @param {string} url - The file's `raw_url`
 * @returns {Promise<{status: number, text: string, headers: Record<string, string>}>} Response
 */
async function readRawFile(token, url) {
    if (!pageFetchUnusable && typeof fetch === 'function') {
        try {
            const response = await pageFetch({ method: 'GET', url, headers: {}, anonymous: true }, true);
            if (response.status >= 200 && response.status < 300) return response;
        } catch {
            /* refused or unreachable: the authenticated request below decides */
        }
    }
    return httpRequest({ method: 'GET', url, headers: { Authorization: `Bearer ${token}` } });
}

/**
 * A gist file's contents, following `raw_url` when the API truncated it.
 *
 * When the API lists a numeric `size`, the text read must match it in UTF-8
 * bytes. A download cut short (a phone losing signal mid-chunk) would otherwise
 * reach the decryptor as damaged ciphertext and be reported as a wrong
 * passphrase, or reach the JSON parser and be reported as a corrupt gist.
 *
 * @param {string} token - GitHub personal access token
 * @param {Object} file - A file entry from the gist API
 * @param {string} [name] - The file's name, for the error message
 * @param {Object} [options] - Options
 * @param {boolean} [options.remember=true] - Keep a download in the raw cache; false for a past revision, which
 *   the ordinary loop never reads again
 * @returns {Promise<string>} File contents
 */
async function readFileContent(token, file, name = 'a gist file', { remember = true } = {}) {
    let text;
    let downloaded = false;
    if (!file.truncated && typeof file.content === 'string') {
        text = file.content;
    } else if (!file.raw_url) {
        text = file.content ?? '';
    } else if (rawFileCache.has(file.raw_url)) {
        text = rawFileCache.get(file.raw_url);
    } else {
        const response = await readRawFile(token, file.raw_url);
        // A file's download answering 404 is a file deleted since the listing (another device's write swapped
        // the chunks or parts), not a gist that is gone: `not-found` would make this device forget its gist.
        // Only the API's 404 for the gist itself means that
        if (response.status === 404) {
            throw new GistError(
                'offline',
                `The sync gist changed while it was being read (${name} is gone). Sync tries again shortly.`,
                { fileGone: true }
            );
        }
        if (response.status < 200 || response.status >= 300) throw classify(response);
        text = response.text;
        downloaded = true;
    }
    if (typeof file.size === 'number' && Number.isFinite(file.size)) {
        const received = new TextEncoder().encode(typeof text === 'string' ? text : '').length;
        if (received !== file.size) {
            // 'offline' is the transport kind: a toast, no remedy, nothing held, retried on the next run
            throw new GistError(
                'offline',
                `The download of ${name} from GitHub was incomplete (${received} of ${file.size} bytes). Try again.`
            );
        }
    }
    // Kept only once it passed the size check, so a cut-short download is never served again
    if (downloaded && remember) rememberRawFile(file.raw_url, text);
    return text;
}

/**
 * Create or update the private sync gist.
 *
 * Chunk files left over from a larger previous payload are explicitly nulled,
 * which is how the API is told to delete a file. Without that, shrinking the
 * payload would leave stale trailing chunks in place and the next reader would
 * happily splice them onto the end.
 *
 * *Which* files are left over is read from the gist, not from what this device
 * remembers writing. The remembered count is per-device: device A that last
 * pushed two chunks has no idea device B has since grown the gist to six, so
 * pushing two again used to leave files 2-5 in place — counting towards the
 * gist ceiling, and invisible to a size guard that only knew about the two
 * being written. The count survives as a fallback for a gist that cannot be
 * listed.
 *
 * The listing is a conditional request when `known` holds a listing of this
 * gist: a 304 means the gist still has exactly that ETag, so its file set is
 * exactly the remembered one, and the orphan cleanup reads that instead of
 * downloading every file's content to learn their names.
 *
 * @param {string} token - GitHub personal access token
 * @param {string|null} gistId - Existing gist id, or null to create one
 * @param {Object} manifest - Manifest object, stored as pretty JSON
 * @param {Array<string>} chunks - Payload chunks in order
 * @param {number} [previousChunkCount=0] - How many chunks this device last wrote, as a hint
 * @param {{gistId: string, etag: string, files: Record<string, number>}|null} [known] - A remembered
 *   listing: the gist's ETag and the file sizes it had at that ETag
 * @param {Object} [options] - Options
 * @param {boolean} [options.unattended=false] - A push nobody pressed a button for (interval, character
 *   switch, session handoff). It refuses to replace an encrypted gist with a payload in the clear — a device
 *   whose passphrase was never entered would otherwise turn every other device's encryption off on its next
 *   interval, without a word — and it refuses to write a gist it could not list, since it cannot then tell
 *   what it would be writing over.
 * @param {(() => Promise<boolean>)|null} [options.confirmPlaintext=null] - For a push someone did press:
 *   asked before a payload in the clear replaces an encrypted gist. False cancels the write.
 * @param {((manifest: {syncSeq: number|null, exportedAt: string|null, unordered: boolean, version: string|null,
 *   etag: string|null}) => boolean)|null} [options.isAhead=null]
 *   Asked of a gist this write had to download the listing of (not a 304 against `known`): true means the gist
 *   holds an exchange the caller has not taken, and the write stops with a `behind` GistError instead of
 *   overwriting it — the caller merges first.
 * @param {'live'|'test'|null} [options.server=null] - The game server this push is from. A gist whose
 *   listing names the other one is refused by an unattended push (`wrong-server`) and asked about by a
 *   pressed one. Null skips the check (the writes that put a gist's own revision back).
 * @param {'live'|'test'|null} [options.markerServer=null] - For a write that puts a revision back (no `server`,
 *   so no wrong-server check): the server that revision resolves to (marker, manifest, description), whose
 *   marker is written in place of the other's. Falls back to the manifest's own `server`; none leaves markers alone.
 * @param {((gistServer: 'live'|'test') => Promise<boolean>)|null} [options.confirmServer=null] - For a pressed
 *   push: asked before writing over the other server's gist. False cancels the write.
 * @param {boolean} [options.followGist=false] - The writer never chose a layout: a gist already written in the
 *   other one (see {@link listedLayout}) stops the write with a `layout` GistError naming it, before anything
 *   is sent, and the caller packs again in that layout. A new or empty gist takes the layout passed. A chunk gist
 *   whose manifest's device record shows every writer reads split (sync-devices.js `allDevicesAtLeast`) counts
 *   as split on an automatic push (one that folds back a push it replaced), unless the split write would pass a
 *   gist ceiling the chunks do not. The record counts only when the listed version sits right on its `basedOn`.
 * @param {{id: string, build: string|null, reset?: boolean}|null} [options.device=null] - The writing device:
 *   the manifest carries the gist's device record forward with it in (see sync-devices.js `stampDevices`).
 *   Null (a revision put back) writes no record.
 * @returns {Promise<{id: string, updatedAt: string, etag: string|null, files: Record<string, number>|null,
 *   syncSeq: number|undefined, version: string|null, basedOn: string|null, intervening: Array<string>,
 *   interveningTruncated: boolean}>} The
 *   gist that was written, with the ETag and file sizes of the version the write produced, the counter its
 *   manifest actually carries (raised above the gist's own, see below), the version it produced and the one it
 *   was based on, and any versions other devices wrote in between that this write replaced (oldest first)
 */
export async function writeSyncGist(
    token,
    gistId,
    manifest,
    chunks,
    previousChunkCount = 0,
    known = null,
    {
        unattended = false,
        confirmPlaintext = null,
        isAhead = null,
        server = null,
        confirmServer = null,
        markerServer: restoredServer = null,
        followGist = false,
        device = null,
    } = {}
) {
    let listing = known && gistId && known.gistId === gistId && known.etag && known.files ? known : null;

    // A split source (see `sync-split.js`) in place of the chunks writes the split layout: which parts go up
    // depends on the gist's manifest, so it is planned inside each attempt
    const split = chunks && !Array.isArray(chunks) && chunks.layout === SPLIT_LAYOUT ? chunks : null;
    const chunkList = split ? [] : chunks;

    // Everything but the orphan list is the same on every attempt, so the body
    // is serialized again only when a retry's listing names different orphans.
    // A full-scope body is megabytes; stringifying it once per 409 was waste.
    const files = {};
    chunkList.forEach((chunk, index) => {
        // A gist file may not be empty; a single space keeps an empty payload legal
        files[chunkFileName(index)] = { content: chunk === '' ? ' ' : chunk };
    });
    const payloadBytes = chunkList.reduce((sum, chunk) => sum + chunk.length, 0);
    // Whether what goes up is sealed: a split source says; chunks carry it in their manifest
    const writesEncrypted = split ? split.encrypted : Boolean(manifest?.encrypted);
    let serialized = null;
    let plaintextConfirmed = false;
    let serverConfirmed = false;
    let attempts = 0;

    const attempt = async () => {
        attempts += 1;
        // Listed before the size guard, because what survives the write counts
        // towards the ceiling as much as what is being written. Inside the
        // attempt so a conflict retry sees the file set that just beat it.
        if (gistId) {
            // Only an automatic push takes a head check for its listing: it checks its write afterwards and
            // folds back a push it replaced (sync-manager `_recoverReplaced`); a pressed push does not
            let resetAt = null;
            const fresh = await listGistFiles(token, gistId, listing, {
                headCheck: unattended,
                onRateLimit: (at) => (resetAt = at),
            });
            // Fail closed, pressed push or not: with no listing the write cannot
            // see the counter or the encryption it would be writing over. A
            // device with a stale counter would write it below the gist's, and
            // every device holding the higher one would read the gist as older
            // and skip it — for as many pushes as the gap is wide.
            if (!fresh) {
                throw new GistError(
                    'unlisted',
                    unattended
                        ? 'The sync gist could not be listed before writing it.'
                        : "Couldn't read the gist's current state, so nothing was pushed. Try again.",
                    // A listing refused by a rate limit still says when to come back
                    { resetAt }
                );
            }
            // A conflict means another device just wrote: the first attempt's listing predates it, so
            // its counter and encryption cannot be trusted. Without a fresh one the retry stops.
            if (!fresh && attempts > 1) {
                throw new GistError(
                    'unlisted',
                    'Another device pushed at the same moment and the sync gist could not be listed again.'
                );
            }
            listing = fresh;
            // A split write leaves the parts the gist already holds in place, so it must know exactly which the
            // gist's manifest names. A listing proved unchanged carries no manifest; one this tab has not seen is
            // read again in full. Unreadable, nothing is written: guessing could delete a part a reader needs.
            // A manifest that was read and is missing or not a sync manifest names nothing, and the write
            // replaces it (a Push over a damaged gist must be able to)
            if (split && listing.files && listing.manifestUnknown && Object.keys(listing.files).some(isPartFileName)) {
                const relisted = await listGistFiles(token, gistId, null);
                if (relisted) listing = relisted;
                if (listing.manifestUnknown) {
                    throw new GistError(
                        'unlisted',
                        unattended
                            ? "The sync gist's manifest could not be read before writing it."
                            : "Couldn't read the gist's current state, so nothing was pushed. Try again."
                    );
                }
            }
        }
        // The manifest this write is based on, for the layout it follows and the device record it carries. A
        // listing proved unchanged by a 304 or a head check carries it only when this tab read or wrote that
        // version (not after a reload), and a large chunk gist's answer leaves it out: read once more, then,
        // and kept only when the gist is still at the listed version. Used for nothing else: the counter and
        // encryption guards keep reading the listing as before
        let base = listing?.manifest ?? null;
        if (
            gistId &&
            (followGist || device) &&
            !base &&
            listing?.manifestUnknown &&
            listing.version &&
            listing.files &&
            Object.hasOwn(listing.files, MANIFEST_FILE)
        ) {
            base = await readBaseManifest(token, gistId, listing.version, listing.manifestFile);
        }
        // GitHub's time for the listed version, which the device record is stamped and judged by (sync-devices.js):
        // never this device's clock. A listing proved unchanged by a 304 carries none, so the head is asked; a
        // head that moved on, or no time at all, stamps no times and switches nothing
        let serverNow = Number.isFinite(listing?.committedAt) ? listing.committedAt : null;
        // The version right under the listed one (null: the gist's first), undefined while unknown
        let parent = listing?.parent;
        if (parent === undefined && Array.isArray(listing?.history) && listing.history[0] === listing.version) {
            parent = listing.history[1] ?? null;
        }
        if ((serverNow === null || parent === undefined) && gistId && (followGist || device) && listing?.version) {
            const head = await readGistHeadCommit(token, gistId, { withParent: true });
            if (head?.version === listing.version) {
                serverNow = serverNow ?? head.committedAt;
                parent = head.parent;
            }
        }
        // The base's device record is believed and carried only when the listed version sits right on the version
        // its manifest was based on. A write that replaced another device's push without folding it back (a
        // pressed Push, or an automatic one stopped before its rewrite) carried a record that never saw that
        // push's writer, maybe an older build: its record starts again rather than open the split switch
        const recordBase =
            base && parent !== undefined && (typeof base.basedOn === 'string' ? base.basedOn : null) === parent
                ? base
                : null;

        // A device that never chose a layout writes the one the gist already has (see `listedLayout`): a split
        // write over a chunk gist would lock out every device on a build from before the split layout. A chunk
        // gist whose device record shows every writer on a build that reads split, for a whole window, is
        // switched to split (see sync-devices.js `allDevicesAtLeast`). Checked against the listing this attempt
        // is held to, and its own manifest, so a gist another device rewrote in between is seen
        let switching = false;
        if (followGist && gistId) {
            let wanted = listedLayout({ ...listing, manifest: base });
            // Only an automatic push folds back a push its write replaced (sync-manager `_recoverReplaced`), and in
            // chunks when that push was: a pressed one switching would leave an older build's push replaced by a
            // layout it cannot read. It writes the chunks, and the next automatic push switches
            if (
                wanted === 'chunks' &&
                unattended &&
                allDevicesAtLeast(recordBase, SPLIT_READABLE_FROM, { now: serverNow })
            ) {
                wanted = 'split';
                switching = Boolean(split);
            }
            if (wanted && wanted !== (split ? 'split' : 'chunks')) {
                throw new GistError('layout', `The sync gist is written in the ${wanted} layout.`, { layout: wanted });
            }
        }
        const existingFiles = listing?.files ?? null;

        let orphans = [];
        let survivingBytes = 0;
        // A split write: which parts go up, which are already there, and which files go. Planned before the
        // guards below so its size and file ceilings refuse before a pressed push is asked anything
        let splitWrite = null;
        if (split) {
            try {
                splitWrite = await planSplitWrite(split, listing?.manifest ?? null, existingFiles);
            } catch (error) {
                // A switch nobody chose never costs the push: a payload past a split ceiling (more parts than a
                // gist lists, or parts packed apart outgrowing the gist) stays in the chunks it fits in
                if (switching && error instanceof GistError && error.kind === 'too-large') {
                    throw new GistError('layout', 'The sync gist stays in the chunks layout.', {
                        layout: 'chunks',
                        ceiling: true,
                    });
                }
                throw error;
            }
            orphans = splitWrite.orphans;
        } else if (existingFiles) {
            for (const [name, size] of Object.entries(existingFiles)) {
                if (name === MANIFEST_FILE || Object.hasOwn(files, name)) continue; // being overwritten
                if (isServerMarkerFile(name)) continue; // ours, a few bytes, rewritten or removed below
                // A chunk this payload does not reach is an orphan, whoever wrote it. So is every split part:
                // this write's manifest names none, and left in place they would count towards the ceiling
                if (chunkIndexFromName(name) !== null || isPartFileName(name)) {
                    orphans.push(name);
                    continue;
                }
                // Something else lives in this gist. Not ours to delete, but its
                // bytes are just as real to the API's ceiling.
                survivingBytes += Number(size) || 0;
            }
        } else {
            for (let index = chunkList.length; index < previousChunkCount; index += 1) {
                orphans.push(chunkFileName(index));
            }
        }
        orphans.sort();

        if (!split && payloadBytes + survivingBytes > MAX_GIST_BYTES) {
            throw new GistError(
                'too-large',
                'This backup is too big for a single gist. Switch Sync scope to "Settings only".'
            );
        }

        // The gist is tagged for the other game server. An automatic push never writes it: the two
        // servers are different worlds, and this is the gist the other one syncs with. A pressed push
        // asks, once per push, and a yes re-tags the gist as this server's
        if (server && gistId && isServerKind(listing?.server) && listing.server !== server) {
            if (unattended || !confirmServer) throw wrongServerError(listing.server, server);
            if (!serverConfirmed) {
                if (!(await confirmServer(listing.server))) {
                    throw new GistError('cancelled', 'The push was cancelled.');
                }
                serverConfirmed = true;
            }
        }

        // Both servers' markers on one gist (hand-made, or two racing pushes) say nothing about whose it is.
        // A pressed push asks before taking it over, like the other server's gist; an automatic push or a
        // restore only writes its own marker and deletes neither
        const bothMarkers =
            Boolean(listing?.files) &&
            Object.hasOwn(listing.files, serverMarkerFile('live')) &&
            Object.hasOwn(listing.files, serverMarkerFile('test'));
        let bothMarkersConfirmed = false;
        if (bothMarkers && isServerKind(server) && gistId && !unattended && confirmServer) {
            if (!serverConfirmed) {
                if (!(await confirmServer(server === 'live' ? 'test' : 'live'))) {
                    throw new GistError('cancelled', 'The push was cancelled.');
                }
                serverConfirmed = true;
            }
            bothMarkersConfirmed = true;
        }

        // Unknown counts as encrypted: an unreadable manifest, or no listing for a pressed push, must
        // not let plaintext replace what may be an encrypted gist without asking
        if (gistId && listing?.encrypted !== false && !writesEncrypted) {
            if (unattended) {
                throw new GistError(
                    'passphrase',
                    'The sync gist is encrypted and this device has no sync passphrase, so pushing would replace ' +
                        'it unencrypted. Automatic pushes from this device are skipped until the passphrase is entered.'
                );
            }
            if (confirmPlaintext && !plaintextConfirmed) {
                if (!(await confirmPlaintext())) throw new GistError('cancelled', 'The push was cancelled.');
                // Asked once per push, not again on a conflict retry
                plaintextConfirmed = true;
            }
        }

        // Another device has pushed since this one last took the gist. Writing
        // now would replace that push with a copy that has never seen it
        if (isAhead && listing?.fresh && isAhead(listing)) {
            throw new GistError('behind', 'The sync gist has changes this device has not taken yet.');
        }

        // The counter is written above whatever the gist already carries.
        // This device's own counter only knows the exchanges it took part in:
        // a device that last took 5 and pushes 6 over a gist another device
        // has since taken to 7 would write a payload every device at 7 reads
        // as *older* — skipped as "not newer", marked current, and never
        // downloaded again — while its contents are now the gist's. Lamport's
        // send rule is one above everything seen, and the listing just saw it.
        const remoteSeq = listing?.syncSeq ?? null;
        const syncSeq =
            Number.isSafeInteger(manifest?.syncSeq) && remoteSeq !== null && remoteSeq >= manifest.syncSeq
                ? remoteSeq + 1
                : manifest?.syncSeq;
        // The version this write was decided against, in the manifest: the
        // check after the write compares it with what the gist's history says
        // came before this write, and a device whose own push was replaced
        // can tell from it that the replacement never saw that push.
        const basedOn = gistId && listing?.version ? listing.version : null;
        // Which builds write this gist (see sync-devices.js): the base manifest's record carried forward with this
        // device in it, or a new one when the base has none or went unread. A write that names no device (putting
        // a revision back) carries none, so the next stamping write starts the record again
        const deviceFields = device ? stampDevices(recordBase, device, serverNow, basedOn) : null;
        let writtenManifest;
        if (splitWrite) {
            writtenManifest = {
                ...withoutDevices(withoutLayoutFields(manifest)),
                syncSeq,
                ...(basedOn ? { basedOn } : {}),
                ...splitWrite.fields,
                ...deviceFields,
            };
        } else {
            writtenManifest = {
                ...withoutDevices(manifest),
                syncSeq,
                ...(basedOn ? { basedOn } : {}),
                ...deviceFields,
            };
        }
        const sentFiles = splitWrite ? splitWrite.send : files;

        // The server the written marker names: this push's, or for a restore (no server named) the restored
        // manifest's own, so the marker never contradicts the data put back. None leaves the markers alone
        let markerFor = null;
        if (isServerKind(server)) markerFor = server;
        else if (isServerKind(restoredServer)) markerFor = restoredServer;
        else if (isServerKind(writtenManifest?.server)) markerFor = writtenManifest.server;
        const otherMarker = serverMarkerFile(markerFor === 'live' ? 'test' : 'live');
        const dropsOtherMarker =
            markerFor !== null &&
            Boolean(existingFiles && Object.hasOwn(existingFiles, otherMarker)) &&
            (!bothMarkers || bothMarkersConfirmed);
        // A split write's body depends on the listing in more ways than its orphans (which parts it sends and
        // which it leaves in place), so it is built again on every attempt rather than replayed from the last
        const orphanKey = `${orphans.join('\n')}|${syncSeq}|${basedOn}|${dropsOtherMarker}|${JSON.stringify(deviceFields)}`;
        if (splitWrite || serialized?.orphanKey !== orphanKey) {
            const withOrphans = {
                // Compact: every push sends it, and nothing reads it but `JSON.parse` (the echo check below
                // compares it with this very text)
                [MANIFEST_FILE]: { content: JSON.stringify(writtenManifest) },
                ...sentFiles,
            };
            for (const name of orphans) withOrphans[name] = null;
            // The server marker: the written server's own, and the other's removed if present
            if (markerFor !== null) {
                withOrphans[serverMarkerFile(markerFor)] = { content: serverMarkerContent(markerFor) };
                if (dropsOtherMarker) withOrphans[otherMarker] = null;
            }
            const body = {
                // Named for the server the push is from, so the gist list can tell live's from test's
                description: syncGistDescription(markerFor ?? writtenManifest?.server),
                files: withOrphans,
                ...(gistId ? {} : { public: false }),
            };
            serialized = {
                orphanKey: splitWrite ? null : orphanKey,
                syncSeq,
                basedOn,
                manifestText: withOrphans[MANIFEST_FILE].content,
                text: JSON.stringify(body),
            };
        }
        // What this write sends, for the push's trace: the layout, and for a split write how many parts went up
        const sent = splitWrite
            ? {
                  layout: SPLIT_LAYOUT,
                  partsSent: Object.keys(splitWrite.send).length,
                  partsTotal: splitWrite.referenced.length,
                  bytesSent: splitWrite.sentBytes,
              }
            : { layout: 1, partsSent: chunkList.length, partsTotal: chunkList.length, bytesSent: payloadBytes };

        if (gistId) {
            let updated;
            try {
                updated = await apiExchange(token, 'PATCH', `/gists/${encodeURIComponent(gistId)}`, {
                    body: serialized.text,
                });
            } catch (error) {
                // The gist was there a moment ago (listed above). GitHub answers 404 to a token that may read a
                // gist and not write it, and `not-found` would make this device forget its gist and everything
                // it knows of the last exchange. One really deleted answers 404 to the next pull's read
                if (error instanceof GistError && error.kind === 'not-found' && listing?.files) {
                    throw new GistError(
                        'auth',
                        'GitHub let this token read the sync gist but not write it. Either the token is missing ' +
                            'the "gist" scope, or the gist belongs to another GitHub account.',
                        { githubMessage: error.githubMessage }
                    );
                }
                throw error;
            }
            // GitHub takes a PATCH unconditionally — the update endpoint has no
            // precondition and answers no 409 — so two devices that both listed
            // the gist before either wrote both succeed, and the later write
            // replaces the earlier one. The write's own history says whether
            // that happened: the entry under this write should be the version
            // this write was based on.
            const ownHistory = historyVersions(updated.data);
            let history = ownHistory;
            if (!history && serialized.basedOn) {
                const relisted = await listGistFiles(token, gistId, null);
                history = relisted?.history ?? null;
            }
            // Read back only when something sits between the base and this write, which a race alone causes
            const intervening = await withoutRepairsOfBase(
                token,
                gistId,
                history,
                serialized.basedOn,
                interveningVersions(history, serialized.basedOn)
            );
            // The response's newest version is this write's only when the response carries this write's own
            // manifest (it names this push's stamp and counter) and, for a write based on a version, sits
            // right on it. Another device's commit landing before GitHub rendered the answer fails both
            //
            // GitHub budgets file content across the whole answer: on a gist of a few megabytes even the
            // manifest comes back `truncated` and empty (measured 2026-12-02), so the echo cannot be required
            // there. A write based on a version needs no echo: its own commit is in the history after that base,
            // so the base sitting right under the newest entry leaves no room for another device's commit.
            // A write with no base still needs the echo, and answers no when GitHub left it out
            const echoedManifest = updated.data?.files?.[MANIFEST_FILE];
            const echoMatches = echoedManifest?.content === serialized.manifestText;
            const echoLeftOut =
                echoedManifest?.truncated === true ||
                typeof echoedManifest?.content !== 'string' ||
                echoedManifest.content === '';
            let ownVersion =
                typeof ownHistory?.[0] === 'string' &&
                (serialized.basedOn
                    ? ownHistory[1] === serialized.basedOn && (echoMatches || echoLeftOut)
                    : echoMatches);
            let answer = updated;
            let version = history?.[0] ?? null;
            let unproven = false;
            let manifestVersion = null;
            let repairFailed = false;
            if (splitWrite) {
                // Every part the new manifest names must be in the gist the write left. One can be missing when
                // another device's write, decided against an older listing, deleted it in between; the parts are
                // then sent again on their own (the manifest is untouched), so the gist is never left naming a
                // file it does not have
                const repair = await repairMissingParts(token, gistId, split, splitWrite, updated);
                const repaired = repair.answer;
                if (repair.failed) {
                    // Nothing about the gist after this write is trusted for the version record; the version and
                    // what it replaced still go back, so the caller can fold back or restore another device's push
                    repairFailed = true;
                    ownVersion = false;
                    unproven = true;
                }
                if (repaired !== updated) {
                    answer = repaired;
                    const repairHistory = historyVersions(repaired.data);
                    // A repair that sits right on this write's commit is the gist's head, holding this write's
                    // manifest: it is the version a restore of a push this write replaced is held to (the
                    // restore refuses unless the head is still this device's write), whether or not the write
                    // itself landed right on its base. Trusting its answer for the version record (ETag, held
                    // upload) is a separate question: only when the write's own commit was provably its own.
                    // Otherwise no ETag, so the next write lists the gist afresh
                    const onThisWrite = typeof repairHistory?.[0] === 'string' && repairHistory[1] === version;
                    ownVersion = ownVersion && onThisWrite;
                    if (onThisWrite) {
                        // The commit under the repair carried this write's manifest only if it holds it byte for
                        // byte (another device's commit can top the write's answer); then a device that listed
                        // the gist there saw this write. Not proven, it is not recorded
                        if (await holdsManifest(token, gistId, version, serialized.manifestText)) {
                            manifestVersion = version;
                        }
                        version = repairHistory[0];
                    }
                    if (!ownVersion) unproven = true;
                }
                if (ownVersion) rememberManifest(gistId, version, JSON.parse(serialized.manifestText));
            } else if (ownVersion) {
                // A chunk write's own manifest too, as a read of it would be: a later write listed against this
                // version by a 304 then knows the device record it carries forward
                rememberManifest(gistId, version, JSON.parse(serialized.manifestText));
            }
            // Not awaited: the caller records the write next, and nothing should widen that gap
            rawCacheForTests.lastSeed = seedRawCacheFromWrite(
                answer.data?.files,
                sentFiles,
                splitWrite ? splitWrite.reused : []
            );
            return {
                id: answer.data?.id ?? gistId,
                updatedAt: answer.data?.updated_at ?? null,
                etag: unproven ? null : answer.etag,
                files: fileSizes(answer.data?.files),
                syncSeq: serialized.syncSeq,
                version,
                // The version is provably this write's (see `ownVersion`). One read back by a second listing,
                // or a response showing another write, may be another device's
                versionFromWrite: ownVersion,
                // Set only when a part repair moved `version` one above a commit proven to hold this write's manifest
                ...(manifestVersion ? { manifestVersion } : {}),
                // The manifest as it now sits in the gist (counter raised, `basedOn` added), as a read parses it
                manifest: JSON.parse(serialized.manifestText),
                basedOn: serialized.basedOn,
                intervening: intervening.versions,
                interveningTruncated: intervening.truncated,
                sent,
                // Parts this write's manifest names may still be missing (see `repairMissingParts`)
                ...(repairFailed ? { repairFailed: true } : {}),
            };
        }

        const created = await apiExchange(token, 'POST', '/gists', { body: serialized.text });
        if (!created.data?.id) throw new GistError('parse', 'GitHub created a gist but did not say which one.');
        rawCacheForTests.lastSeed = seedRawCacheFromWrite(created.data.files, sentFiles);
        return {
            id: created.data.id,
            updatedAt: created.data.updated_at ?? null,
            etag: created.etag,
            files: fileSizes(created.data.files),
            syncSeq: serialized.syncSeq,
            manifest: JSON.parse(serialized.manifestText),
            sent,
        };
    };

    // A 409 is two pushes landing on the same gist at the same moment — two
    // characters' tabs both on the sync interval, mostly. The loser's state is
    // no less worth writing for having lost the race, so it retries after a
    // short jittered pause with a fresh listing; whole-gist overwrite plus
    // newest-wins pulls make replaying the same payload safe. Only conflicts
    // retry — every other failure means the same request would fail the same way.
    const CONFLICT_RETRIES = 2;
    for (let tries = 0; ; tries += 1) {
        try {
            return await attempt();
        } catch (error) {
            if (!(error instanceof GistError) || error.kind !== 'conflict' || tries >= CONFLICT_RETRIES) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 800 + Math.random() * 1200));
        }
    }
}

/**
 * The layout a gist is written in, judged from a write's listing: `split` only when its manifest was read and is
 * a usable split manifest, null for a gist that holds no sync files at all (new, or emptied by hand), and
 * `chunks` for everything else. A manifest that went unread (a large gist's answer leaves it out, a 304 this tab
 * holds no copy for) or does not parse counts as chunks: a chunk write over a split gist costs one full upload,
 * while a split write over a chunk gist locks out every device on a build older than the split layout.
 * @param {{files?: Record<string, number>|null, manifest?: Object|null}|null} listing - The write's listing
 * @returns {'split'|'chunks'|null} The layout, or null when the gist holds nothing of this sync's
 */
export function listedLayout(listing) {
    const names = listing?.files ? Object.keys(listing.files) : [];
    const holdsSync = names.some(
        (name) => name === MANIFEST_FILE || chunkIndexFromName(name) !== null || isPartFileName(name)
    );
    if (!holdsSync) return null;
    return isSplitManifest(listing?.manifest) ? 'split' : 'chunks';
}

/**
 * What a split write sends, leaves in place and deletes, against the gist as listed.
 *
 * A part goes up unless the gist's manifest already names a file of the same name with the same hash and the
 * listing shows the file is there: names are content addressed, so that file holds this part's text.
 *
 * A file is deleted only when neither the new manifest nor the manifest it is based on names it — one
 * generation late. Another device's write decided against the same listing may leave that base manifest's
 * parts in place too, and must find every one of them still there. The rule gives way only when keeping them
 * would pass the gist's size or file ceiling (a full rewrite of a large gist); a write that then finds a part
 * gone puts it back (see {@link repairMissingParts}). Chunk files are always deleted: a split manifest names none.
 * @param {Object} split - The split source
 * @param {Object|null} base - The gist's current manifest, either layout, or null for none
 * @param {Record<string, number>|null} listed - The gist's files and sizes, or null for a new gist
 * @returns {Promise<{fields: Object, keys: Object|null, parts: Array<Object>, send: Record<string, {content:
 *   string}>, reused: Array<string>, referenced: Array<string>, orphans: Array<string>, sentBytes: number}>} The write
 * @throws {GistError} `too-large` when even without the kept generation the gist would pass a ceiling
 */
async function planSplitWrite(split, base, listed) {
    const { parts, fields, keys } = await split.plan(base);
    const files = listed ?? {};
    const baseHashes = new Map(isSplitManifest(base) ? base.parts.map((part) => [part.f, part.h]) : []);
    const seen = new Set(parts.map((part) => part.f));
    const referenced = [...seen];
    const kept = new Set(referencedParts(base));

    const orphans = [];
    const retained = [];
    let retainedBytes = 0;
    let otherBytes = 0;
    let otherFiles = 0;
    let markers = 0;
    for (const [name, size] of Object.entries(files)) {
        if (name === MANIFEST_FILE || seen.has(name)) continue;
        if (isServerMarkerFile(name)) {
            markers += 1;
            continue;
        }
        if (chunkIndexFromName(name) !== null) {
            orphans.push(name);
        } else if (isPartFileName(name)) {
            if (kept.has(name)) {
                retained.push(name);
                retainedBytes += Number(size) || 0;
            } else {
                orphans.push(name);
            }
        } else {
            // Something else lives in this gist. Not ours to delete, but it counts towards both ceilings
            otherBytes += Number(size) || 0;
            otherFiles += 1;
        }
    }
    // The manifest, a marker or two, every part named, and what else is there. Checked before anything is packed
    const fileCount = 1 + Math.max(markers, 1) + referenced.length + otherFiles;
    if (fileCount > MAX_GIST_FILES) {
        throw new GistError(
            'too-large',
            `This backup would need ${fileCount} files in the gist, more than GitHub lists. Switch Sync scope to ` +
                '"Settings only".'
        );
    }

    const send = {};
    const reused = [];
    let sentBytes = 0;
    let reusedBytes = 0;
    const done = new Set();
    for (const part of parts) {
        if (done.has(part.f)) continue;
        done.add(part.f);
        if (baseHashes.get(part.f) === part.h && Object.hasOwn(files, part.f)) {
            reused.push(part.f);
            reusedBytes += Number(files[part.f]) || 0;
            continue;
        }
        const content = await split.pack(part, keys);
        send[part.f] = { content };
        sentBytes += content.length;
    }
    const bytes = sentBytes + reusedBytes + otherBytes;
    if (bytes + retainedBytes > MAX_GIST_BYTES || fileCount + retained.length > MAX_GIST_FILES) {
        orphans.push(...retained);
        retained.length = 0;
    }
    if (bytes > MAX_GIST_BYTES) {
        throw new GistError(
            'too-large',
            'This backup is too big for a single gist. Switch Sync scope to "Settings only".'
        );
    }
    orphans.sort();
    return { fields, keys, parts, send, reused, referenced, orphans, sentBytes };
}

/** Repair writes one split write makes at most */
const PART_REPAIRS = 2;

/**
 * Put back any part a split write's manifest names that the gist it left does not have, in a write of those
 * files alone (the manifest stays as written). Gone only when another device's write, decided against an older
 * listing, deleted it between this write's listing and its landing.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {Object} split - The split source
 * @param {Object} splitWrite - From {@link planSplitWrite}
 * @param {{data: Object, etag: string|null}} response - The write's response
 * @returns {Promise<{data: Object, etag: string|null}>} The last response: the write's own when nothing was missing
 * @throws {GistError} `offline` when parts are still missing after the repairs (the next push sends them)
 */
async function repairMissingParts(token, gistId, split, splitWrite, response) {
    let answer = response;
    try {
        for (let round = 0; ; round += 1) {
            const listed = answer.data?.files;
            // No listing in the answer: nothing to check against
            if (!listed || typeof listed !== 'object') return { answer, failed: false };
            const missing = splitWrite.referenced.filter((name) => !Object.hasOwn(listed, name));
            if (!missing.length) return { answer, failed: false };
            if (round >= PART_REPAIRS) {
                throw new GistError(
                    'offline',
                    'Another device changed the sync gist while this push was being written; sync tries again shortly.'
                );
            }
            console.warn(`[GistClient] ${missing.length} part(s) went missing during the write; sending them again.`);
            const files = {};
            for (const name of missing) {
                const part = splitWrite.parts.find((entry) => entry.f === name);
                files[name] = { content: splitWrite.send[name]?.content ?? (await split.pack(part, splitWrite.keys)) };
                splitWrite.send[name] = files[name];
            }
            answer = await apiExchange(token, 'PATCH', `/gists/${encodeURIComponent(gistId)}`, {
                body: JSON.stringify({ files }),
            });
        }
    } catch (error) {
        // The manifest write has landed whatever happens here: what it replaced must still reach the caller, so
        // a repair that fails is reported, not thrown. The gist names a part it lacks until the next write sends
        // it again (a write reuses only parts the listing shows), and readers take it from the base revision
        console.warn('[GistClient] Could not put back the parts missing after the write:', error?.message || error);
        return { answer, failed: true };
    }
}

/**
 * The refusal for a gist tagged for the other game server.
 * @param {'live'|'test'} gistServer - The server the gist is tagged for
 * @param {'live'|'test'} [here] - The server this page is on
 * @returns {GistError} A `wrong-server` failure
 */
function wrongServerError(gistServer, here = serverKind()) {
    return new GistError('wrong-server', wrongServerMessage(gistServer, here), { gistServer });
}

/**
 * The files a gist currently holds, or null when they cannot be read.
 *
 * A failure here must not fail the push: the listing is an improvement on the
 * remembered chunk count, not a prerequisite for writing. A transport error
 * that would fail the push anyway will fail it a moment later on the PATCH,
 * with its own classification intact.
 *
 * With a previous listing, the request is conditional and a 304 returns that
 * listing unchanged. The pair is only ever stored together — an ETag and the
 * file sizes of the response that carried it — so a match proves the file set.
 *
 * A `previous` this device recorded from its own write carries that write's ETag, which a GET never
 * answers 304 to. With `headCheck`, such a listing is revalidated by the gist's head instead (see
 * {@link readGistHead}): still the version written, it is returned unchanged exactly as a 304 returns it.
 *
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {{etag: string, files: Record<string, number>, version?: string|null, fromWrite?: boolean}|null} previous -
 *   Listing to revalidate
 * @param {Object} [options] - Options
 * @param {boolean} [options.headCheck=false] - Revalidate a listing recorded from this device's write by its head
 * @param {((resetAt: Date|null) => void)|null} [options.onRateLimit=null] - Told when a rate limit is why it is null
 * @returns {Promise<{gistId: string, etag: string|null, files: Record<string, number>, syncSeq: number|null,
 *   encrypted: boolean|null}|null>} The listing, with what the gist's manifest says (null when unread, or kept
 *   from `previous` on a 304)
 */
async function listGistFiles(token, gistId, previous, { headCheck = false, onRateLimit = null } = {}) {
    try {
        if (
            headCheck &&
            previous?.fromWrite === true &&
            typeof previous.version === 'string' &&
            previous.version &&
            previous.files
        ) {
            const head = await readGistHeadCommit(token, gistId, { withParent: true });
            if (head?.version === previous.version) {
                return {
                    ...unchangedListing(gistId, previous, previous.etag),
                    committedAt: head.committedAt,
                    parent: head.parent,
                };
            }
        }
        const ifNoneMatch = previous?.etag && previous.files ? previous.etag : null;
        const exchange = await apiExchange(token, 'GET', `/gists/${encodeURIComponent(gistId)}`, { ifNoneMatch });
        if (exchange.notModified) return unchangedListing(gistId, previous, exchange.etag);
        const files = fileSizes(exchange.data?.files);
        let listed = listedManifest(exchange.data?.files);
        const version = historyVersions(exchange.data)?.[0] ?? null;
        // A split gist's manifest names the parts a split write may leave in place, and its counter and encryption
        // are what the write's guards read. GitHub leaves it out of a large gist's answer, so it is downloaded by
        // its pinned URL (a few kilobytes, and from the raw cache when this tab has it). A chunk gist's is read the
        // same way, for the counter and the encryption: unread, a push wrote a counter the gist already had, and an
        // unencrypted gist read as encrypted. Its order stays untold (`unordered`): a write that could not read the
        // counter may have put a lower one over a higher, so a push that finds the gist moved merges rather than
        // judge it older
        const manifestFile = exchange.data?.files?.[MANIFEST_FILE];
        if (files && listed.manifestUnknown && manifestFile) {
            const read = await readListedManifest(token, exchange.data.files, manifestFile);
            const split = Object.keys(files).some(isPartFileName);
            if (read) listed = split ? read : { ...read, unordered: true };
        }
        if (listed.manifest) rememberManifest(gistId, version, listed.manifest);
        return files
            ? {
                  gistId,
                  etag: exchange.etag,
                  files,
                  fresh: true,
                  version,
                  history: historyVersions(exchange.data),
                  // GitHub's time for the listed version: the clock the device record is stamped and judged by
                  committedAt: commitTime(exchange.data?.history?.[0]),
                  // Where the manifest can be read when this answer left it out (see `readBaseManifest`)
                  manifestFile: manifestFile ?? null,
                  ...listed,
                  // The marker file's word on the server, else the manifest's, else the description's
                  server: gistFilesServer(exchange.data?.files, exchange.data?.description),
              }
            : null;
    } catch (error) {
        console.warn('[GistClient] Could not list the gist before writing it:', error?.message || error);
        if (error instanceof GistError && error.kind === 'rate-limit') onRateLimit?.(error.resetAt);
        return null;
    }
}

/**
 * The manifest a gist holds at a version, for a write whose listing does not carry it (see `writeSyncGist`).
 * Lists the gist again and reads the manifest from that answer, or by its pinned raw URL when the answer leaves
 * it out. Null when anything fails, the gist has moved past `version`, or the file is not a sync manifest.
 * @param {string} token - GitHub personal access token
 * @param {string} gistId - Gist id
 * @param {string} version - The version the write's listing showed
 * @param {Object|null} [listedFile] - The manifest's entry in that listing's own answer, when it had one
 * @returns {Promise<Object|null>} The manifest, or null
 */
async function readBaseManifest(token, gistId, version, listedFile = null) {
    try {
        let files;
        let manifestFile = listedFile;
        if (manifestFile?.raw_url) {
            // A fresh listing's own answer: its pinned raw URL names the manifest of exactly that version
            files = { [MANIFEST_FILE]: manifestFile };
        } else {
            const exchange = await apiExchange(token, 'GET', `/gists/${encodeURIComponent(gistId)}`);
            if (historyVersions(exchange.data)?.[0] !== version) return null;
            files = exchange.data?.files;
            manifestFile = files?.[MANIFEST_FILE];
        }
        if (!manifestFile) return null;
        const facts = await readListedManifest(token, files, manifestFile);
        const manifest = facts?.manifest ?? null;
        if (manifest) rememberManifest(gistId, version, manifest);
        return manifest;
    } catch (error) {
        console.warn('[GistClient] Could not read the manifest a write is based on:', error?.message || error);
        return null;
    }
}

/**
 * The facts of a manifest the listing left out, read from its raw URL.
 * @param {string} token - GitHub personal access token
 * @param {Record<string, Object>} files - The listing's files
 * @param {Object} manifestFile - The manifest's file entry
 * @returns {Promise<Object|null>} What {@link manifestFacts} says of it, or null when it could not be read
 */
async function readListedManifest(token, files, manifestFile) {
    let text;
    try {
        text = await readFileContent(token, manifestFile, MANIFEST_FILE);
    } catch (error) {
        // Not read: the listing keeps saying its manifest is unknown
        console.warn('[GistClient] Could not read the manifest of a large gist:', error?.message || error);
        return null;
    }
    // Read: one that does not parse, or is not a sync manifest, names nothing (a Push replaces it)
    let manifest = null;
    try {
        manifest = JSON.parse(text);
    } catch {
        manifest = null;
    }
    return manifestFacts(files, manifest);
}

/**
 * A remembered listing, proved still current (a 304, or the head still at its version), in the shape a
 * fresh listing has. Not `fresh`: it carries no manifest read just now, so the caller's "is the gist ahead"
 * check is not asked of it.
 * @param {string} gistId - Gist id
 * @param {{files: Record<string, number>, syncSeq?: *, encrypted?: *, version?: *, server?: *}} previous - The
 *   remembered listing
 * @param {string|null} etag - The ETag to carry
 * @returns {Object} The listing
 */
function unchangedListing(gistId, previous, etag) {
    return {
        // The manifest of that version when this tab has read or written it; a split write lists again without it
        manifest: recalledManifest(gistId, previous.version),
        manifestUnknown: !recalledManifest(gistId, previous.version),
        gistId,
        etag,
        files: previous.files,
        syncSeq: previous.syncSeq ?? null,
        encrypted: previous.encrypted ?? null,
        exportedAt: null,
        unordered: false,
        version: previous.version ?? null,
        server: markerServer(Object.keys(previous.files)) ?? (isServerKind(previous.server) ? previous.server : null),
        fresh: false,
    };
}

export default {
    MANIFEST_FILE,
    MAX_CHUNK_BYTES,
    MAX_GIST_BYTES,
    GistError,
    chunkPayload,
    chunkFileName,
    findSyncGist,
    inspectSyncGist,
    readGistHead,
    readSyncGist,
    readSyncGistRevision,
    writeSyncGist,
};
