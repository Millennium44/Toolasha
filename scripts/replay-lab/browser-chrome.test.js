/** Chrome's network log, in the shape Chrome writes it: the constants, then one event a line */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { readNetLog } from './browser-chrome.mjs';

const dir = mkdtempSync(join(tmpdir(), 'net-log-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HEAD = '{"constants":{"logEventTypes":{"TCP_CONNECT_ATTEMPT":1,"UDP_CONNECT":2,"UDP_BYTES_SENT":3,"OTHER":4}},';
const event = (type, id, address) => JSON.stringify({ params: address ? { address } : {}, source: { id }, type });

function log(name, events, tail = '') {
    const path = join(dir, name);
    writeFileSync(path, `${HEAD}\n"events": [\n${events.join(',\n')}]${tail}`);
    return path;
}

describe('the network log', () => {
    const events = [
        event(1, 1, '127.0.0.1:5000'),
        event(2, 2, '[2001:db8::1]:80'),
        event(2, 3, '192.0.2.7:53'),
        event(3, 3),
        event(4, 4),
        event(1, 5, '192.0.2.9:443'),
    ];
    const reached = [
        'TCP_CONNECT_ATTEMPT 127.0.0.1:5000',
        'UDP_CONNECT 192.0.2.7:53',
        'UDP_BYTES_SENT',
        'TCP_CONNECT_ATTEMPT 192.0.2.9:443',
    ];

    test('names every connection tried, and a UDP address only once something was sent to it', async () => {
        await expect(readNetLog(log('plain.json', events, '}'))).resolves.toEqual(reached);
    });

    test('reads the last event when more of the log follows the list', async () => {
        await expect(readNetLog(log('polled.json', events, ',\n"polledData": {"a":[1]}}\n'))).resolves.toEqual(reached);
    });

    test('a log cut short is no proof of anything', async () => {
        const path = join(dir, 'cut.json');
        writeFileSync(path, `${HEAD}\n"events": [\n${events[0]},\n${events[1].slice(0, 20)}`);
        await expect(readNetLog(path)).rejects.toThrow();
        writeFileSync(path, `${HEAD}\n"events": [\n${events[0]},\n`);
        await expect(readNetLog(path)).rejects.toThrow('cut short');
    });
});
