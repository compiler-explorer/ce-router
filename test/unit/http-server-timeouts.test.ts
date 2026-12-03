import {Agent, type Server, createServer, request} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach, describe, expect, it} from 'vitest';
import {closeServerGracefully, keepAliveTimeoutMsFromEnv} from '../../src/lib/http-server-timeouts.js';

describe('keepAliveTimeoutMsFromEnv', () => {
    it('outlasts the ALB idle timeout by default', () => {
        expect(keepAliveTimeoutMsFromEnv({})).toBe(65000);
        expect(keepAliveTimeoutMsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: ''})).toBe(65000);
    });

    it('uses a configured value', () => {
        expect(keepAliveTimeoutMsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: '125'})).toBe(125000);
    });

    it.each(['abc', '-5', '1.5', '0', '10s', '86401', '99999999999'])('rejects "%s"', value => {
        expect(() => keepAliveTimeoutMsFromEnv({KEEP_ALIVE_TIMEOUT_SECONDS: value})).toThrow(
            /KEEP_ALIVE_TIMEOUT_SECONDS must be a whole number of seconds from 1 to 86400/,
        );
    });
});

describe('closeServerGracefully', () => {
    let server: Server | undefined;

    afterEach(() => {
        server?.closeAllConnections();
        server?.close();
    });

    async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
        server = createServer(handler);
        server.keepAliveTimeout = 60000;
        await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
        return (server.address() as AddressInfo).port;
    }

    it('does not wait out the keep-alive timeout of a connection whose request was in flight', async () => {
        let respond: () => void = () => {};
        const port = await listen((_req, res) => {
            respond = () => res.end('done');
        });
        const agent = new Agent({keepAlive: true});
        const response = new Promise<void>(resolve => {
            request({port, host: '127.0.0.1', agent}, res => {
                res.resume();
                res.on('end', resolve);
            }).end();
        });
        await new Promise(resolve => setTimeout(resolve, 100));

        const started = Date.now();
        const closed = new Promise<number>(resolve =>
            closeServerGracefully(server as Server, 10000, () => resolve(Date.now() - started)),
        );
        respond();
        await response;

        expect(await closed).toBeLessThan(2000);
        agent.destroy();
    });

    it('gives up after the maximum wait', async () => {
        const port = await listen(() => {});
        request({port, host: '127.0.0.1'})
            .on('error', () => {})
            .end();
        await new Promise(resolve => setTimeout(resolve, 100));

        const started = Date.now();
        const elapsed = await new Promise<number>(resolve =>
            closeServerGracefully(server as Server, 300, () => resolve(Date.now() - started)),
        );

        expect(elapsed).toBeGreaterThanOrEqual(250);
        expect(elapsed).toBeLessThan(2000);
    });
});
