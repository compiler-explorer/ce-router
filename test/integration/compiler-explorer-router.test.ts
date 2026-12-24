import request from 'supertest';
import {beforeEach, describe, expect, it} from 'vitest';
import {currentRequestId} from '../../src/lib/logger.js';
import {TestableCompilerExplorerRouter} from '../mocks/testable-router.js';

describe('CompilerExplorerRouter', () => {
    let router: TestableCompilerExplorerRouter;
    let app: any;

    beforeEach(async () => {
        router = new TestableCompilerExplorerRouter({
            timeoutSeconds: 5,
        });
        app = router.getApp();
        await router.start();
    });

    describe('Health Check', () => {
        it('should return healthy status when WebSocket is connected', async () => {
            const response = await request(app).get('/healthcheck');

            expect(response.status).toBe(200);
            expect(response.body).toMatchObject({
                status: 'healthy',
                websocket: 'connected',
                reconnectAttempts: 0,
            });
            expect(response.body.timestamp).toBeDefined();
            expect(response.body.maxReconnectAttempts).toBeDefined();
        });

        it('should return unhealthy status (503) when WebSocket exhausted reconnect attempts', async () => {
            // Simulate exhausted reconnect attempts
            router.getMockWebSocketManager().simulateExhaustedReconnects();

            const response = await request(app).get('/healthcheck');

            expect(response.status).toBe(503);
            expect(response.body).toMatchObject({
                status: 'unhealthy',
                websocket: 'disconnected',
                reason: 'WebSocket connection failed and max reconnect attempts exhausted',
            });
            expect(response.body.timestamp).toBeDefined();
            expect(response.body.reconnectAttempts).toBeGreaterThanOrEqual(response.body.maxReconnectAttempts);
        });
    });

    describe('Admin endpoints', () => {
        describe('POST /admin/clear-cache', () => {
            it('should successfully clear routing caches', async () => {
                const response = await request(app).post('/admin/clear-cache');

                expect(response.status).toBe(200);
                expect(response.body).toMatchObject({
                    success: true,
                    message: 'Routing caches cleared successfully',
                });
                expect(response.body.timestamp).toBeDefined();
            });

            it('should include CORS headers in response', async () => {
                const response = await request(app).post('/admin/clear-cache');

                expect(response.headers['access-control-allow-origin']).toBe('*');
                expect(response.headers['access-control-allow-methods']).toBe('POST, GET, OPTIONS');
                expect(response.headers['access-control-allow-headers']).toBe(
                    'Content-Type, Accept, Authorization, Prefer',
                );
            });

            it('should return valid JSON response', async () => {
                const response = await request(app).post('/admin/clear-cache');

                expect(response.type).toBe('application/json');
                expect(response.body).toBeDefined();
                expect(typeof response.body.success).toBe('boolean');
                expect(typeof response.body.message).toBe('string');
            });

            it('should be idempotent - multiple calls should succeed', async () => {
                // First call
                const response1 = await request(app).post('/admin/clear-cache');
                expect(response1.status).toBe(200);
                expect(response1.body.success).toBe(true);

                // Second call immediately after
                const response2 = await request(app).post('/admin/clear-cache');
                expect(response2.status).toBe(200);
                expect(response2.body.success).toBe(true);

                // Third call
                const response3 = await request(app).post('/admin/clear-cache');
                expect(response3.status).toBe(200);
                expect(response3.body.success).toBe(true);
            });
        });
    });

    describe('CORS headers', () => {
        it('should include CORS headers in responses', async () => {
            const response = await request(app).get('/healthcheck');

            expect(response.headers['access-control-allow-origin']).toBe('*');
            expect(response.headers['access-control-allow-methods']).toBe('POST, GET, OPTIONS');
            expect(response.headers['access-control-allow-headers']).toBe(
                'Content-Type, Accept, Authorization, Prefer',
            );
        });

        it.each([
            ['a result', false, 200],
            ['an error', true, 408],
        ])('should include CORS headers in %s', async (_what, shouldTimeout, status) => {
            router.setShouldTimeout(shouldTimeout);
            const response = await request(app).post('/api/compiler/g132/compile').send({source: ''}).expect(status);
            expect(response.headers).toMatchObject({
                'access-control-allow-origin': '*',
                'access-control-expose-headers': 'Location, Retry-After, Preference-Applied',
            });
        });

        it('should handle OPTIONS requests', async () => {
            const response = await request(app).options('/api/compiler/g132/compile');

            expect(response.status).toBe(200);
        });
    });

    describe('Compilation endpoints', () => {
        describe('Queue-based routing (default)', () => {
            it('should handle compile request successfully', async () => {
                // Set up a successful compilation result
                const compilationResult = {
                    asm: [{text: 'mov eax, 42'}, {text: 'ret'}],
                    code: 0,
                    stdout: [{text: 'Compilation successful'}],
                    stderr: [],
                };

                // Mock the result for any GUID (since GUIDs are randomly generated)
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => compilationResult;

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .send({
                        source: 'int main() { return 42; }',
                        options: ['-O2'],
                    })
                    .expect(200);

                expect(response.body).toMatchObject({
                    asm: [{text: 'mov eax, 42'}, {text: 'ret'}],
                    code: 0,
                    stdout: [{text: 'Compilation successful'}],
                    stderr: [],
                });

                // Restore original method
                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should compress large compile results', async () => {
                const asm = Array.from({length: 200}, (_, i) => ({text: `mov eax, ${i}`}));
                router.getMockResultWaiter().waitForResult = async () => ({asm, code: 0, stdout: [], stderr: []});

                const gzipped = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .set('Accept-Encoding', 'gzip')
                    .send({source: 'int main() {}', options: ['-O2']})
                    .expect(200);
                expect(gzipped.headers['content-encoding']).toBe('gzip');
                expect(gzipped.body.asm).toEqual(asm);

                const brotli = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .set('Accept-Encoding', 'br, gzip')
                    .send({source: 'int main() {}', options: ['-O2']})
                    .expect(200);
                expect(brotli.headers['content-encoding']).toBe('br');
            });

            it('should handle cmake request successfully', async () => {
                const compilationResult = {
                    stdout: [{text: 'CMake successful'}],
                    code: 0,
                };

                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => compilationResult;

                const response = await request(app)
                    .post('/api/compiler/g132/cmake')
                    .set('Accept', 'application/json')
                    .send({
                        source: 'cmake_minimum_required(VERSION 3.10)',
                        options: [],
                    })
                    .expect(200);

                expect(response.body).toMatchObject({
                    stdout: [{text: 'CMake successful'}],
                    code: 0,
                });

                // The original CMake-only endpoint asks for the same build system as /build/cmake does
                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{buildSystem: 'cmake'}]);

                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should handle build request successfully', async () => {
                const compilationResult = {
                    stdout: [{text: 'Cargo successful'}],
                    code: 0,
                };

                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => compilationResult;

                const response = await request(app)
                    .post('/api/compiler/r1900/build/cargo')
                    .set('Accept', 'application/json')
                    .send({
                        source: '[package]\nname = "example"',
                        options: [],
                    })
                    .expect(200);

                expect(response.body).toMatchObject({
                    stdout: [{text: 'Cargo successful'}],
                    code: 0,
                });

                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([
                    {compilerId: 'r1900', buildSystem: 'cargo'},
                ]);

                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should not name a build system for a plain compile request', async () => {
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => ({code: 0});

                await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .send({source: 'int main() { return 0; }'})
                    .expect(200);

                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{buildSystem: undefined}]);

                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should tell routing which requests are chained', async () => {
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => ({code: 0});
                const upstream = {compiler: 'cppfront', lang: 'cpp2', source: 'main: () = {}'};

                for (const compilerOptions of [{}, {upstream}]) {
                    await request(app)
                        .post('/api/compiler/vcpp/compile')
                        .set('Accept', 'application/json')
                        .send({source: '', options: {compilerOptions}})
                        .expect(200);
                }
                await request(app)
                    .post('/api/compiler/vcpp/compile')
                    .set('Content-Type', 'text/plain')
                    .send('upstream');

                expect(router.getMockRoutingService().chainedLookups).toEqual([false, true, false]);

                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should handle compilation timeout', async () => {
                router.setShouldTimeout(true);

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .send({
                        source: 'int main() { return 0; }',
                    })
                    .expect(408);

                expect(response.body).toMatchObject({
                    error: expect.stringContaining('Compilation timeout'),
                });
            });

            it('should handle subscription failure', async () => {
                router.setShouldFailSubscribe(true);

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .send({
                        source: 'int main() { return 0; }',
                    })
                    .expect(500);

                expect(response.body).toMatchObject({
                    error: expect.stringContaining('Failed to setup result subscription'),
                });
                expect(router.getMockRoutingService().getSentRequests()).toEqual([]);
            });
        });

        describe('Queueing', () => {
            it('waits for the result before the job is queued', async () => {
                const order: string[] = [];
                const waiter = router.getMockResultWaiter();
                const originalWait = waiter.waitForResult.bind(waiter);
                waiter.waitForResult = (guid, timeoutSeconds) => {
                    order.push('wait');
                    return originalWait(guid, timeoutSeconds);
                };
                const routing = router.getMockRoutingService();
                const originalSend = routing.sendToSqs.bind(routing);
                routing.sendToSqs = async (...args) => {
                    order.push('queue');
                    return originalSend(...args);
                };

                await request(app).post('/api/compiler/g132/compile').send({source: 'int main() {}'}).expect(200);

                expect(order).toEqual(['wait', 'queue']);
            });

            it('stops waiting when the job cannot be queued', async () => {
                router.setRouting('g132', {type: 'queue', target: 'https://sqs.example/fail'});

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Accept', 'application/json')
                    .send({source: 'int main() {}'})
                    .expect(500);

                expect(response.body.error).toContain('Failed to queue compilation request');
                const guid = router.getMockRoutingService().getSentRequests()[0].guid;
                expect(router.getMockResultWaiter().isSubscribed(guid)).toBe(false);
            });
        });

        describe('Environment-prefixed routes', () => {
            it.each([
                ['/beta/api/compiler/g132/compile', undefined],
                ['/beta/api/compiler/g132/cmake', 'cmake'],
                ['/beta/api/compiler/g132/build/cmake', 'cmake'],
                ['/staging/api/compiler/r1900/build/cargo', 'cargo'],
            ])('should route %s asking for %s', async (path, buildSystem) => {
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => ({code: 0});

                await request(app).post(path).send({source: 'int main() { return 0; }'}).expect(200);

                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{buildSystem}]);

                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });
        });

        describe('URL-based routing', () => {
            it('should handle URL forwarding', async () => {
                // Set up URL routing for a specific compiler
                router.setRouting('url-compiler', {
                    type: 'url',
                    target: 'http://example.com',
                });

                // Note: This test would require mocking the HTTP forwarder
                // For now, we'll just test that it attempts the URL routing path
                const response = await request(app).post('/api/compiler/url-compiler/compile').send({
                    source: 'int main() { return 0; }',
                });

                // The request will likely fail due to network issues, but we can verify
                // it's taking the URL routing path by checking it's not a queue-related error
                expect(response.status).not.toBe(200);
            });

            it('does not subscribe for a forwarded request', async () => {
                router.setRouting('url-compiler', {
                    type: 'url',
                    target: 'http://127.0.0.1:1',
                });
                router.setShouldFailSubscribe(true);

                const response = await request(app).post('/api/compiler/url-compiler/compile').send({
                    source: 'int main() { return 0; }',
                });

                expect(response.body.error ?? '').not.toContain('Failed to setup result subscription');
            });
        });

        describe('Accept handling', () => {
            it('answers plain text when the caller sends no Accept header', async () => {
                // docs/API.md documents text as the default, and the compilation endpoint
                // answers that way when served directly. Every other test here asks for JSON.
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => ({code: 0, asm: [{text: 'main:'}]});

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .send({source: 'int main() { return 0; }'})
                    .expect(200);

                expect(response.headers['content-type']).toContain('text/plain');
                expect(response.text).toContain('main:');
                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });
        });

        describe('Content-Type handling', () => {
            it('should handle JSON content', async () => {
                const compilationResult = {code: 0, asm: []};
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => compilationResult;

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Content-Type', 'application/json')
                    .set('Accept', 'application/json')
                    .send({
                        source: 'int main() { return 0; }',
                        options: ['-O2'],
                    })
                    .expect(200);

                expect(response.body).toMatchObject(compilationResult);
                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it('should handle plain text content', async () => {
                const compilationResult = {code: 0, asm: []};
                const originalWaitForResult = router.getMockResultWaiter().waitForResult;
                router.getMockResultWaiter().waitForResult = async () => compilationResult;

                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Content-Type', 'text/plain')
                    .set('Accept', 'application/json')
                    .send('int main() { return 0; }')
                    .expect(200);

                expect(response.body).toMatchObject(compilationResult);
                router.getMockResultWaiter().waitForResult = originalWaitForResult;
            });

            it.each([
                'text/plain',
                'application/x-www-form-urlencoded', // what curl --data-binary sends by default
                'application/octet-stream',
                'text/x-c',
                undefined,
            ])('queues a source sent as %s unchanged', async contentType => {
                const source = 'int f(int a) { return a + 1 & 0x7f; }';
                const compile = request(app).post('/api/compiler/g132/compile');
                if (contentType) compile.set('Content-Type', contentType);
                // supertest's send() would add a Content-Type of its own.
                compile.write(source);
                await compile.expect(200);

                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{body: source}]);
            });

            it('queues a request with no body as an empty source', async () => {
                await request(app).post('/api/compiler/g132/compile').expect(200);

                expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{body: ''}]);
            });

            it.each(['application/json', 'application/json;'])('answers malformed %s with 400', async contentType => {
                const response = await request(app)
                    .post('/api/compiler/g132/compile')
                    .set('Content-Type', contentType)
                    .send('{"source":"int x = 1;\\!"}');

                expect(response.status).toBe(400);
                expect(response.headers['access-control-allow-origin']).toBe('*');
                expect(response.body.error).toBeDefined();
            });
        });
    });

    describe('Response formatting', () => {
        it('should return JSON by default', async () => {
            const compilationResult = {
                asm: [{text: 'mov eax, 42'}, {text: 'ret'}],
                code: 0,
            };

            const originalWaitForResult = router.getMockResultWaiter().waitForResult;
            router.getMockResultWaiter().waitForResult = async () => compilationResult;

            const response = await request(app)
                .post('/api/compiler/g132/compile')
                .set('Accept', 'application/json')
                .send({source: 'int main() { return 42; }'})
                .expect(200);

            expect(response.headers['content-type']).toContain('application/json');
            expect(response.body).toMatchObject(compilationResult);

            router.getMockResultWaiter().waitForResult = originalWaitForResult;
        });

        it('should return plain text when Accept header specifies text/plain', async () => {
            const compilationResult = {
                asm: [{text: 'mov eax, 42'}, {text: 'ret'}],
                code: 0,
            };

            const originalWaitForResult = router.getMockResultWaiter().waitForResult;
            router.getMockResultWaiter().waitForResult = async () => compilationResult;

            const response = await request(app)
                .post('/api/compiler/g132/compile')
                .set('Accept', 'text/plain')
                .send({source: 'int main() { return 42; }'})
                .expect(200);

            expect(response.headers['content-type']).toContain('text/plain');
            expect(typeof response.text).toBe('string');
            expect(response.text).toContain('mov eax, 42');

            router.getMockResultWaiter().waitForResult = originalWaitForResult;
        });
    });

    describe('Request ids', () => {
        async function idWhileWaitingFor(edgeId: string | undefined): Promise<string | undefined> {
            let id: string | undefined;
            router.getMockResultWaiter().waitForResult = async () => {
                id = currentRequestId();
                return {asm: [], code: 0};
            };
            const post = request(app).post('/api/compiler/g132/compile');
            if (edgeId !== undefined) post.set('X-Amz-Cf-Id', edgeId);
            await post.send({source: ''}).expect(200);
            return id;
        }

        it('are the ones CloudFront gave', async () => {
            const edgeId = 'PRK0c-F4sPJ1-ao82_XXK7r4VjxURp8QZrGt4cuBiNuwx8YG5JZdLA==';
            expect(await idWhileWaitingFor(edgeId)).toBe(edgeId);
        });

        it.each([undefined, 'two words', 'x'.repeat(129)])('are made up without a usable one (%s)', async edgeId => {
            expect(await idWhileWaitingFor(edgeId)).toMatch(/^[0-9a-f-]{36}$/);
        });

        it('are in the errors we answer with', async () => {
            router.getMockResultWaiter().waitForResult = async () => {
                throw new Error('No response received within 60 seconds');
            };
            const response = await request(app)
                .post('/api/compiler/g132/compile')
                .set('X-Amz-Cf-Id', 'an-id')
                .send({source: ''})
                .expect(408);
            expect(response.body.requestId).toBe('an-id');
        });
    });
});
