import type {Server} from 'node:http';

// The ALB in front of the router closes idle connections after 60 seconds. The router has to keep an idle
// connection open for longer than that, or the ALB can send a request down a connection the router has just
// closed, and the client gets a 502. Node's own default is 5 seconds.
export const DEFAULT_KEEP_ALIVE_TIMEOUT_SECONDS = 65;

// Node can't arm a timer for longer than 2^31 - 1 milliseconds (about 24.8 days), and warns and truncates anything
// longer. A day is already far above any load balancer's idle timeout, so reject anything above that.
const MAX_KEEP_ALIVE_TIMEOUT_SECONDS = 24 * 60 * 60;

/** Reads the HTTP server's keep-alive timeout, in milliseconds, from KEEP_ALIVE_TIMEOUT_SECONDS. */
export function keepAliveTimeoutMsFromEnv(env: NodeJS.ProcessEnv): number {
    const value = env.KEEP_ALIVE_TIMEOUT_SECONDS;
    if (value === undefined || value === '') return DEFAULT_KEEP_ALIVE_TIMEOUT_SECONDS * 1000;
    const seconds = /^\d+$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
    if (!(seconds > 0 && seconds <= MAX_KEEP_ALIVE_TIMEOUT_SECONDS)) {
        throw new Error(
            `KEEP_ALIVE_TIMEOUT_SECONDS must be a whole number of seconds from 1 to ${MAX_KEEP_ALIVE_TIMEOUT_SECONDS}, not "${value}"`,
        );
    }
    return seconds * 1000;
}

/**
 * Stops the server accepting connections, and calls `onClosed` once the open ones have gone.
 *
 * `server.close()` only closes connections that are idle at that moment. A connection with a request in flight
 * stays open after its response, for the whole keep-alive timeout, and the load balancer can keep sending new
 * requests down it. So every request from now on is answered with `Connection: close`, connections are closed as
 * they become idle, and after `maxWaitMs` any that remain are closed regardless.
 */
export function closeServerGracefully(server: Server, maxWaitMs: number, onClosed: () => void): void {
    server.prependListener('request', (_req, res) => res.setHeader('Connection', 'close'));
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        clearInterval(idleSweep);
        clearTimeout(deadline);
        onClosed();
    };
    const idleSweep = setInterval(() => server.closeIdleConnections(), 500);
    const deadline = setTimeout(() => {
        server.closeAllConnections();
        finish();
    }, maxWaitMs);
    server.close(() => finish());
}
