import type {Server} from 'node:http';

export interface HttpServerTimeouts {
    keepAliveTimeoutMs: number;
    headersTimeoutMs: number;
}

// The ALB in front of the router closes idle connections after 60 seconds. The router has to keep an idle
// connection open for longer than that, or the ALB can send a request down a connection the router has just
// closed, and the client gets a 502. Node's own default is 5 seconds.
export const DEFAULT_KEEP_ALIVE_TIMEOUT_SECONDS = 65;

function parseSeconds(name: string, value: string | undefined, fallback: number): number {
    if (value === undefined || value === '') return fallback;
    if (!/^\d+$/.test(value) || Number.parseInt(value, 10) === 0) {
        throw new Error(`${name} must be a whole number of seconds greater than zero, not "${value}"`);
    }
    return Number.parseInt(value, 10);
}

/**
 * Reads the HTTP server's keep-alive and headers timeouts from KEEP_ALIVE_TIMEOUT_SECONDS and
 * HEADERS_TIMEOUT_SECONDS. The headers timeout defaults to one second more than the keep-alive timeout,
 * because Node can drop a reused connection if the headers timeout is the shorter of the two.
 */
export function httpServerTimeoutsFromEnv(env: NodeJS.ProcessEnv): HttpServerTimeouts {
    const keepAliveSeconds = parseSeconds(
        'KEEP_ALIVE_TIMEOUT_SECONDS',
        env.KEEP_ALIVE_TIMEOUT_SECONDS,
        DEFAULT_KEEP_ALIVE_TIMEOUT_SECONDS,
    );
    const headersSeconds = parseSeconds('HEADERS_TIMEOUT_SECONDS', env.HEADERS_TIMEOUT_SECONDS, keepAliveSeconds + 1);
    if (headersSeconds <= keepAliveSeconds) {
        throw new Error(
            `HEADERS_TIMEOUT_SECONDS (${headersSeconds}) must be greater than KEEP_ALIVE_TIMEOUT_SECONDS (${keepAliveSeconds})`,
        );
    }
    return {keepAliveTimeoutMs: keepAliveSeconds * 1000, headersTimeoutMs: headersSeconds * 1000};
}

export function applyHttpServerTimeouts(server: Server, timeouts: HttpServerTimeouts): void {
    server.keepAliveTimeout = timeouts.keepAliveTimeoutMs;
    server.headersTimeout = timeouts.headersTimeoutMs;
}
