import {EventEmitter} from 'node:events';
import {GetObjectCommand} from '@aws-sdk/client-s3';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {currentRequestId, withRequestId} from '../../src/lib/logger.js';
import {ResultWaiter} from '../../src/services/result-waiter.js';
import {mockS3} from '../mocks/aws.js';

// Mock WebSocketManager
class MockWebSocketManager extends EventEmitter {
    async subscribe(_topic: string): Promise<void> {}

    async unsubscribe(_topic: string): Promise<void> {}

    async sendAck(_guid: string): Promise<void> {}

    markSubscriptionReceived(_guid: string): void {}

    simulateMessage(message: any): void {
        this.emit('message', message);
    }
}

describe('ResultWaiter', () => {
    let mockWsManager: MockWebSocketManager;
    let resultWaiter: ResultWaiter;

    beforeEach(() => {
        mockWsManager = new MockWebSocketManager();
        resultWaiter = new ResultWaiter(mockWsManager as any);
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('should handle a result as part of the request waiting for it', async () => {
        let id: string | undefined;
        vi.spyOn(mockWsManager, 'sendAck').mockImplementation(async () => {
            id = currentRequestId();
        });
        const waiting = withRequestId('a-request', () => resultWaiter.waitForResult('g', 5));
        mockWsManager.simulateMessage({guid: 'g', code: 0});

        await waiting;
        expect(id).toBe('a-request');
    });

    it('should quote the request id when a result cannot be fetched', async () => {
        mockS3.on(GetObjectCommand).rejects(new Error('gone'));
        const waiting = withRequestId('a-request', () => resultWaiter.waitForResult('g', 5));
        mockWsManager.simulateMessage({guid: 'g', s3Key: 'k'});

        expect((await waiting).stderr?.[0].text).toContain('(request id a-request)');
    });

    describe('subscription format protection', () => {
        it('should subscribe with plain GUID without prefix', async () => {
            const subscribeSpy = vi.spyOn(mockWsManager, 'subscribe');
            const testGuid = 'test-guid-12345-abcdef';

            await resultWaiter.subscribe(testGuid);

            // Ensure subscription is called with the plain GUID, not "guid:GUID"
            expect(subscribeSpy).toHaveBeenCalledWith(testGuid);
            expect(subscribeSpy).not.toHaveBeenCalledWith(`guid:${testGuid}`);
        });

        it('should never add prefixes to GUIDs', async () => {
            const subscribeSpy = vi.spyOn(mockWsManager, 'subscribe');
            const testGuid = 'another-test-guid-67890';

            await resultWaiter.subscribe(testGuid);

            const calledWith = subscribeSpy.mock.calls[0][0];

            // Ensure no prefixes are added
            expect(calledWith).toBe(testGuid);
            expect(calledWith).not.toContain('guid:');
            expect(calledWith).not.toContain('topic:');
            expect(calledWith).not.toContain('channel:');
        });

        it('should maintain exact GUID format for multiple subscriptions', async () => {
            const subscribeSpy = vi.spyOn(mockWsManager, 'subscribe');
            const guids = ['guid-1-abc123', 'guid-2-def456', 'guid-3-ghi789'];

            for (const guid of guids) {
                await resultWaiter.subscribe(guid);
            }

            // Verify each GUID was passed through unchanged
            expect(subscribeSpy).toHaveBeenCalledTimes(3);
            guids.forEach((guid, index) => {
                expect(subscribeSpy.mock.calls[index][0]).toBe(guid);
            });
        });
    });

    describe('message handling', () => {
        it('should handle compilation result messages', () => {
            const testGuid = 'test-result-guid';
            const testResult = {
                guid: testGuid,
                status: 'success',
                output: 'Compilation successful',
            };

            // This should not throw and should handle the message properly
            mockWsManager.simulateMessage(testResult);

            // Test passes if no errors are thrown
            expect(true).toBe(true);
        });
    });

    describe('large results', () => {
        it.each([
            ['where the worker says its cache is', 'wincache/', 'wincache/temp/abc'],
            ['under cache/ for a worker that does not say', undefined, 'cache/temp/abc'],
        ])('fetches a large result from %s', async (_name, s3Prefix, expectedKey) => {
            mockS3.reset();
            mockS3.on(GetObjectCommand).resolves({Body: {transformToString: async () => '{"code":0}'}} as any);
            await resultWaiter.subscribe('big');
            const result = resultWaiter.waitForResult('big', 5);

            mockWsManager.simulateMessage({guid: 'big', s3Key: 'temp/abc', s3Prefix});

            expect(await result).toMatchObject({code: 0});
            expect(mockS3.commandCalls(GetObjectCommand)[0].args[0].input.Key).toEqual(expectedKey);
        });
    });

    it('unsubscribes a request that times out, even if the socket is down', async () => {
        vi.useFakeTimers();
        try {
            const unsubscribeSpy = vi.spyOn(mockWsManager, 'unsubscribe').mockRejectedValue(new Error('not connected'));
            const assertion = expect(resultWaiter.waitForResult('late-guid', 60)).rejects.toThrow(
                'No response received',
            );

            await vi.advanceTimersByTimeAsync(60_000);

            await assertion;
            expect(unsubscribeSpy).toHaveBeenCalledWith('late-guid');
        } finally {
            vi.useRealTimers();
        }
    });

    describe('cancel', () => {
        it('rejects the wait, clears its timer and unsubscribes', async () => {
            vi.useFakeTimers();
            try {
                const unsubscribeSpy = vi.spyOn(mockWsManager, 'unsubscribe');
                const waiting = resultWaiter.waitForResult('cancelled-guid', 60);
                const assertion = expect(waiting).rejects.toThrow('Stopped waiting');

                resultWaiter.cancel('cancelled-guid');

                await assertion;
                expect(vi.getTimerCount()).toBe(0);
                expect(unsubscribeSpy).toHaveBeenCalledWith('cancelled-guid');
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('acknowledging retransmissions', () => {
        const guid = 'retransmitted-guid';
        const result = {guid, code: 0, stdout: [], stderr: []};

        async function serveOnce() {
            const waiting = resultWaiter.waitForResult(guid, 60);
            mockWsManager.simulateMessage(result);
            await waiting;
        }

        it('acknowledges a result that arrives again after being served', async () => {
            await serveOnce();

            const ackSpy = vi.spyOn(mockWsManager, 'sendAck');
            mockWsManager.simulateMessage(result);
            await vi.waitFor(() => expect(ackSpy).toHaveBeenCalledWith(guid));
        });

        it('does not acknowledge a guid it never served', async () => {
            const ackSpy = vi.spyOn(mockWsManager, 'sendAck');

            mockWsManager.simulateMessage({guid: 'never-seen', code: 0});
            await new Promise(resolve => setImmediate(resolve));

            expect(ackSpy).not.toHaveBeenCalled();
        });

        it('stops acknowledging once the guid has been forgotten', async () => {
            vi.useFakeTimers({shouldAdvanceTime: true});
            try {
                await serveOnce();

                const ackSpy = vi.spyOn(mockWsManager, 'sendAck');
                vi.setSystemTime(Date.now() + 120_001);
                // Remembering another guid is what prunes the expired ones.
                const other = resultWaiter.waitForResult('other-guid', 60);
                mockWsManager.simulateMessage({guid: 'other-guid', code: 0});
                await other;
                ackSpy.mockClear();

                mockWsManager.simulateMessage(result);
                await new Promise(resolve => setImmediate(resolve));

                expect(ackSpy).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });
    });
    describe('status frames', () => {
        it('are passed on while waiting, and neither end the wait nor get acknowledged', async () => {
            const ackSpy = vi.spyOn(mockWsManager, 'sendAck');
            const statuses: any[] = [];
            const waiting = resultWaiter.waitForResult('g', 5, status => statuses.push(status));

            mockWsManager.simulateMessage({guid: 'g', type: 'status', state: 'waiting-for-host', queueDepth: 4});
            mockWsManager.simulateMessage({guid: 'g', type: 'something-new'});
            mockWsManager.simulateMessage({guid: 'g', code: 0});

            await expect(waiting).resolves.toEqual({guid: 'g', code: 0});
            expect(statuses).toEqual([{state: 'waiting-for-host', queueDepth: 4}]);
            expect(ackSpy).toHaveBeenCalledTimes(1);
        });

        it('are not taken for the result by a request that did not ask for them', async () => {
            const waiting = resultWaiter.waitForResult('g', 5);
            let settled = false;
            waiting.then(() => {
                settled = true;
            });

            mockWsManager.simulateMessage({guid: 'g', type: 'status', state: 'running'});
            await new Promise(resolve => setImmediate(resolve));
            expect(settled).toBe(false);

            mockWsManager.simulateMessage({guid: 'g', code: 0});
            await expect(waiting).resolves.toEqual({guid: 'g', code: 0});
        });
    });
});
