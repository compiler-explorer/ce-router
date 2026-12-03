import type {Server} from 'node:http';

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
