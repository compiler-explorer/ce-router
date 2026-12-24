import {GetObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3';
import request from 'supertest';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {JobRecord, JobStore, S3JobStore, asyncWaitSecs} from '../../src/services/async-jobs.js';
import {CompilationResult} from '../../src/utils/index.js';
import {mockS3, resetAllMocks} from '../mocks/aws.js';
import {TestableCompilerExplorerRouter} from '../mocks/testable-router.js';

class MemoryJobStore implements JobStore {
    readonly records = new Map<string, JobRecord>();
    async put(jobId: string, record: JobRecord) {
        this.records.set(jobId, structuredClone(record));
    }
    async get(jobId: string) {
        return this.records.get(jobId) ?? null;
    }
}

const result: CompilationResult = {asm: [{text: 'ret'}], code: 0, stdout: [], stderr: []};

describe('Prefer header parsing', () => {
    it('finds respond-async and its wait', () => {
        expect(asyncWaitSecs(undefined)).toBeUndefined();
        expect(asyncWaitSecs('wait=5')).toBeUndefined();
        expect(asyncWaitSecs('respond-async')).toEqual(Number.POSITIVE_INFINITY);
        expect(asyncWaitSecs('Respond-Async, wait=20')).toEqual(20);
        expect(asyncWaitSecs('wait="3", handling=lenient, respond-async; foo=bar')).toEqual(3);
    });
});

describe('Asynchronous requests', () => {
    let store: MemoryJobStore;
    let router: TestableCompilerExplorerRouter;
    let finish: ((r: CompilationResult) => void) | undefined;

    beforeEach(async () => {
        store = new MemoryJobStore();
        finish = undefined;
        router = new TestableCompilerExplorerRouter({timeoutSeconds: 5, jobStore: store, asyncMaxWaitSeconds: 0});
        await router.start();
        router.getMockResultWaiter().waitForResult = () =>
            new Promise(resolve => {
                finish = resolve;
            });
    });

    it('answers synchronously, writing nothing, when the work beats the wait', async () => {
        router = new TestableCompilerExplorerRouter({timeoutSeconds: 5, jobStore: store, asyncMaxWaitSeconds: 5});
        router.getMockResultWaiter().waitForResult = async () => ({...result});
        await router.start();
        await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async, wait=5')
            .set('Accept', 'application/json')
            .send({source: 'x'})
            .expect(200);
        expect(store.records.size).toBe(0);
    });

    it('hands out a job, then the response the request would have had', async () => {
        const accepted = await request(router.getApp())
            .post('/beta/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        expect(accepted.headers['cache-control']).toBe('no-store');
        expect(accepted.headers['preference-applied']).toBe('respond-async');
        const location = accepted.headers.location;
        expect(location).toBe(`/beta/api/job/${accepted.body.jobId}`);

        await vi.waitFor(() =>
            request(router.getApp())
                .get(location)
                .expect(202, {jobId: accepted.body.jobId, state: 'pending', status: {state: 'queued', queueDepth: 0}}),
        );
        await vi.waitFor(() => expect(finish).toBeDefined());
        finish?.({...result});
        await router.drainJobs();
        const done = await request(router.getApp()).get(location).expect(200);
        expect(done.headers['content-type']).toMatch(/text\/plain/);
        expect(done.text).toContain('ret');
        expect(done.headers['cache-control']).toBe('no-store');
    });

    it('never lets a stored response make a poll cacheable', async () => {
        store.records.set('forwarded', {
            state: 'done',
            response: {statusCode: 200, headers: {'cache-control': 'public, max-age=60'}, body: 'ok', raw: true},
        });
        const res = await request(router.getApp()).get('/api/job/forwarded').expect(200);
        expect(res.headers['cache-control']).toBe('no-store');
    });

    it('reports a job lost once it is well past its deadline', async () => {
        store.records.set('lost', {state: 'pending', deadline: Date.now() - 60_000});
        await request(router.getApp()).get('/api/job/lost').expect(500);
        await request(router.getApp()).get('/api/job/unknown').expect(404);
    });

    it('gives asynchronous requests the longer wait for their result, and tells the worker', async () => {
        router = new TestableCompilerExplorerRouter({
            timeoutSeconds: 5,
            asyncTimeoutSeconds: 300,
            jobStore: store,
            asyncMaxWaitSeconds: 5,
        });
        await router.start();
        const waits: number[] = [];
        router.getMockResultWaiter().waitForResult = async (_guid: string, timeoutSeconds: number) => {
            waits.push(timeoutSeconds);
            return {...result};
        };
        await request(router.getApp()).post('/api/compiler/g132/compile').send({source: 'x'}).expect(200);
        await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async, wait=5')
            .send({source: 'x'})
            .expect(200);
        expect(waits).toEqual([5, 300]);
        expect(router.getMockRoutingService().getSentRequests()).toMatchObject([
            {timeoutSeconds: 5},
            {timeoutSeconds: 300},
        ]);
    });

    it('asks for statuses only for asynchronous requests, and its polls say the latest', async () => {
        let report: ((status: any) => void) | undefined;
        router.getMockResultWaiter().waitForResult = (_guid: string, _timeout: number, onStatus?: any) => {
            report = onStatus;
            return new Promise(resolve => {
                finish = resolve;
            });
        };
        const accepted = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        const location = accepted.headers.location;
        await vi.waitFor(() => expect(report).toBeDefined());
        expect(router.getMockRoutingService().getSentRequests()).toMatchObject([{wantsStatus: true}]);

        report?.({state: 'waiting-for-host', queueDepth: 3});
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(location).expect(202);
            expect(poll.body.status).toEqual({state: 'waiting-for-host', queueDepth: 3});
        });
        report?.({state: 'running'});
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(location).expect(202);
            expect(poll.body.status).toEqual({state: 'running'});
        });

        finish?.({...result});
        // Too late: the job is done, and this must not undo that.
        report?.({state: 'running', queueDepth: 1});
        await router.drainJobs();
        await request(router.getApp()).get(location).expect(200);

        router.getMockResultWaiter().waitForResult = async () => ({...result});
        await request(router.getApp()).post('/api/compiler/g132/compile').send({source: 'x'}).expect(200);
        expect(router.getMockRoutingService().getSentRequests()).toMatchObject([
            {wantsStatus: true},
            {wantsStatus: false},
        ]);
    });

    it('says a queued request is queued, how deep the queue is, and then what the worker says', async () => {
        let report: ((status: any) => void) | undefined;
        router.getMockResultWaiter().waitForResult = (_guid: string, _timeout: number, onStatus?: any) => {
            report = onStatus;
            return new Promise(resolve => {
                finish = resolve;
            });
        };
        router.queueDepthResult = Promise.resolve(4);
        const accepted = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        const location = accepted.headers.location;
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(location).expect(202);
            expect(poll.body.status).toEqual({state: 'queued', queueDepth: 4});
        });
        report?.({state: 'compiling'});
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(location).expect(202);
            expect(poll.body.status).toEqual({state: 'compiling'});
        });
        finish?.({...result});
        await router.drainJobs();
    });

    it('still says a request is queued when the queue cannot be counted, but never after the worker has spoken', async () => {
        router.queueDepthResult = Promise.reject(new Error('SQS is having a bad day'));
        router.queueDepthResult.catch(() => {});
        const accepted = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(accepted.headers.location).expect(202);
            expect(poll.body.status).toEqual({state: 'queued'});
        });
        finish?.({...result});
        await router.drainJobs();

        let resolveDepth: ((depth: number) => void) | undefined;
        router.queueDepthResult = new Promise(resolve => {
            resolveDepth = resolve;
        });
        let report: ((status: any) => void) | undefined;
        router.getMockResultWaiter().waitForResult = (_guid: string, _timeout: number, onStatus?: any) => {
            report = onStatus;
            return new Promise(resolve => {
                finish = resolve;
            });
        };
        const second = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        await vi.waitFor(() => expect(report).toBeDefined());
        report?.({state: 'compiling'});
        resolveDepth?.(7);
        await vi.waitFor(async () => {
            const poll = await request(router.getApp()).get(second.headers.location).expect(202);
            expect(poll.body.status).toEqual({state: 'compiling'});
        });
        await new Promise(resolve => setTimeout(resolve, 20));
        const poll = await request(router.getApp()).get(second.headers.location).expect(202);
        expect(poll.body.status).toEqual({state: 'compiling'});
        finish?.({...result});
        await router.drainJobs();
    });

    it('puts a status that came before the job was handed out in its first answer', async () => {
        router = new TestableCompilerExplorerRouter({timeoutSeconds: 5, jobStore: store, asyncMaxWaitSeconds: 1});
        await router.start();
        router.getMockResultWaiter().waitForResult = (_guid: string, _timeout: number, onStatus?: any) => {
            onStatus({state: 'waiting-for-host', queueDepth: 2});
            return new Promise(resolve => {
                finish = resolve;
            });
        };
        const accepted = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async, wait=1')
            .send({source: 'x'})
            .expect(202);
        expect(accepted.body.status).toEqual({state: 'waiting-for-host', queueDepth: 2});
        await request(router.getApp())
            .get(accepted.headers.location)
            .expect(202, {
                jobId: accepted.body.jobId,
                state: 'pending',
                status: {state: 'waiting-for-host', queueDepth: 2},
            });
        finish?.({...result});
        await router.drainJobs();
    });

    it('still stores the result when storing a status fails', async () => {
        let report: ((status: any) => void) | undefined;
        router.getMockResultWaiter().waitForResult = (_guid: string, _timeout: number, onStatus?: any) => {
            report = onStatus;
            return new Promise(resolve => {
                finish = resolve;
            });
        };
        const accepted = await request(router.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async')
            .send({source: 'x'})
            .expect(202);
        await vi.waitFor(() => expect(report).toBeDefined());
        const put = store.put.bind(store);
        store.put = async (jobId, record) => {
            if (record.state === 'pending') throw new Error('S3 is having a bad day');
            return put(jobId, record);
        };
        report?.({state: 'running'});
        finish?.({...result});
        await router.drainJobs();
        await request(router.getApp()).get(accepted.headers.location).expect(200);
    });

    it('ignores the header without a job store', async () => {
        const plain = new TestableCompilerExplorerRouter({timeoutSeconds: 5});
        await plain.start();
        plain.getMockResultWaiter().waitForResult = async () => ({...result});
        await request(plain.getApp())
            .post('/api/compiler/g132/compile')
            .set('Prefer', 'respond-async, wait=0')
            .send({source: 'x'})
            .expect(200);
        await request(plain.getApp()).get('/api/job/anything').expect(404);
    });
});

describe('S3 job store', () => {
    afterEach(() => resetAllMocks());

    it('keeps jobs under its prefix, and treats a missing object as no job', async () => {
        const store = new S3JobStore('bucket', 'jobs/prod/');
        mockS3.on(PutObjectCommand).resolves({});
        await store.put('abc', {state: 'pending', deadline: 1});
        expect(mockS3.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({
            Bucket: 'bucket',
            Key: 'jobs/prod/abc.json',
            Body: '{"state":"pending","deadline":1}',
        });

        mockS3.on(GetObjectCommand).rejects(Object.assign(new Error('gone'), {name: 'NoSuchKey'}));
        expect(await store.get('abc')).toBeNull();
    });
});
