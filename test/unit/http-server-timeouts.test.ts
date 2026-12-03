import {createServer} from 'node:http';
import {describe, expect, it} from 'vitest';
import {applyHttpServerTimeouts, httpServerTimeoutsFromEnv} from '../../src/lib/http-server-timeouts.js';

describe('httpServerTimeoutsFromEnv', () => {
    it('outlasts the ALB idle timeout by default', () => {
        expect(httpServerTimeoutsFromEnv({})).toEqual({keepAliveTimeoutMs: 65000, headersTimeoutMs: 66000});
    });

    it('treats empty values as unset', () => {
        expect(httpServerTimeoutsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: '', HEADERS_TIMEOUT_SECONDS: ''})).toEqual({
            keepAliveTimeoutMs: 65000,
            headersTimeoutMs: 66000,
        });
    });

    it('derives the headers timeout from a configured keep-alive timeout', () => {
        expect(httpServerTimeoutsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: '125'})).toEqual({
            keepAliveTimeoutMs: 125000,
            headersTimeoutMs: 126000,
        });
    });

    it('accepts both values set explicitly', () => {
        expect(httpServerTimeoutsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: '90', HEADERS_TIMEOUT_SECONDS: '100'})).toEqual({
            keepAliveTimeoutMs: 90000,
            headersTimeoutMs: 100000,
        });
    });

    it.each(['abc', '-5', '1.5', '0', '10s'])('rejects a keep-alive timeout of "%s"', value => {
        expect(() => httpServerTimeoutsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: value})).toThrow(
            /KEEP_ALIVE_TIMEOUT_SECONDS must be a whole number/,
        );
    });

    it('rejects a headers timeout that is not longer than the keep-alive timeout', () => {
        expect(() =>
            httpServerTimeoutsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: '65', HEADERS_TIMEOUT_SECONDS: '65'}),
        ).toThrow(/HEADERS_TIMEOUT_SECONDS \(65\) must be greater than KEEP_ALIVE_TIMEOUT_SECONDS \(65\)/);
    });
});

describe('applyHttpServerTimeouts', () => {
    it('sets both timeouts on the server', () => {
        const server = createServer();
        applyHttpServerTimeouts(server, {keepAliveTimeoutMs: 65000, headersTimeoutMs: 66000});
        expect(server.keepAliveTimeout).toBe(65000);
        expect(server.headersTimeout).toBe(66000);
    });
});
