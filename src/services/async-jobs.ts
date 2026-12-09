import {randomUUID} from 'node:crypto';
import {GetObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3';
import type {Response} from 'express';
import {logger} from '../lib/logger.js';
import {ApiResponse, RequestStatus, createErrorResponse} from '../utils/index.js';
import {s3Client} from './aws-clients.js';

/** A response kept for a job. `raw` bodies (forwarded from another server) are sent as bytes, exactly as received. */
export type StoredResponse = ApiResponse & {raw?: boolean};

export type JobRecord =
    | {state: 'pending'; deadline: number; status?: RequestStatus}
    | {state: 'done'; response: StoredResponse};

/** The latest status of a request under way, and who wants to hear of the next one. */
export class RequestStatusFeed {
    latest: RequestStatus | undefined;
    private listener: (() => void) | undefined;

    update(status: RequestStatus): void {
        this.latest = status;
        this.listener?.();
    }

    follow(listener: () => void): void {
        this.listener = listener;
    }
}

/** A job's answer to a poll while it is still pending. */
function pendingBody(jobId: string, status: RequestStatus | undefined) {
    return {jobId, state: 'pending', ...(status && {status})};
}

export interface JobStore {
    put(jobId: string, record: JobRecord): Promise<void>;
    /** Null for a job that doesn't exist, or no longer does. */
    get(jobId: string): Promise<JobRecord | null>;
}

// The SDK has no timeout of its own, and a stalled write would otherwise hold a request past the ALB's.
const S3_TIMEOUT_MS = 10_000;

/** Jobs as S3 objects, so that whichever router a poll reaches can answer it. The bucket's lifecycle expires them. */
export class S3JobStore implements JobStore {
    constructor(
        private readonly bucket: string,
        private readonly prefix: string,
    ) {}

    async put(jobId: string, record: JobRecord): Promise<void> {
        await s3Client.send(
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: `${this.prefix}${jobId}.json`,
                Body: JSON.stringify(record),
                ContentType: 'application/json',
            }),
            {abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS)},
        );
    }

    async get(jobId: string): Promise<JobRecord | null> {
        try {
            const object = await s3Client.send(
                new GetObjectCommand({Bucket: this.bucket, Key: `${this.prefix}${jobId}.json`}),
                {abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS)},
            );
            return JSON.parse((await object.Body?.transformToString()) ?? '');
        } catch (error) {
            if ((error as Error).name === 'NoSuchKey') return null;
            throw error;
        }
    }
}

export function sendApiResponse(res: Response, response: StoredResponse): void {
    res.status(response.statusCode)
        .set(response.headers)
        .send(response.raw ? Buffer.from(response.body) : response.body);
}

/**
 * How long a request's `Prefer` header (RFC 7240) asks us to wait before answering asynchronously, in seconds: `wait`
 * if it was given, or Infinity if it only said `respond-async`. Undefined if it didn't ask for an asynchronous answer.
 * The same parsing as Compiler Explorer's own.
 */
export function asyncWaitSecs(prefer: string | undefined): number | undefined {
    if (!prefer) return undefined;
    let respondAsync = false;
    let wait = Number.POSITIVE_INFINITY;
    for (const preference of prefer.split(',')) {
        // Parameters after a ';' don't matter for either preference we understand.
        const [name, value] = preference
            .split(';')[0]
            .split('=')
            .map(part => part.trim().toLowerCase());
        if (name === 'respond-async') respondAsync = true;
        if (name === 'wait' && value !== undefined) {
            const secs = Number.parseInt(value.replaceAll('"', ''), 10);
            if (secs >= 0) wait = secs;
        }
    }
    return respondAsync ? wait : undefined;
}

// A job still pending this long after its deadline was lost with the router that owned it.
const LOST_JOB_GRACE_MS = 30_000;

/**
 * Answers compile and build requests asynchronously when they ask for it. A request that isn't finished within its
 * wait gets a 202 pointing at `GET /api/job/{jobId}`, and the router that took it keeps waiting for the result and then
 * stores the response it would have sent. Only jobs that outlive their wait are ever written.
 */
export class AsyncJobs {
    private readonly inFlight = new Set<Promise<void>>();

    constructor(
        private readonly store: JobStore,
        private readonly maxWaitMs: number,
    ) {}

    /**
     * `work` must not reject: every failure is already a response. `statuses` reports how the work is getting on; a
     * job keeps the latest, so that its polls can say.
     */
    async respond(
        res: Response,
        work: Promise<StoredResponse>,
        waitSecs: number | undefined,
        jobPath: (jobId: string) => string,
        deadline: number,
        statuses?: RequestStatusFeed,
    ): Promise<void> {
        if (waitSecs === undefined) {
            sendApiResponse(res, await work);
            return;
        }

        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), Math.min(waitSecs * 1000, this.maxWaitMs));
        });
        const response = await Promise.race([work, waited]);
        clearTimeout(timer);
        if (response) {
            sendApiResponse(res, response);
            return;
        }

        const jobId = randomUUID();
        let written = statuses?.latest;
        try {
            await this.store.put(jobId, {state: 'pending', deadline, ...(written && {status: written})});
        } catch (error) {
            logger.error(`Failed to store job ${jobId}:`, error);
            sendApiResponse(res, createErrorResponse(500, `Failed to store job: ${(error as Error).message}`));
            return;
        }
        logger.info(`Answering asynchronously as job ${jobId}`);
        res.status(202)
            .set({
                Location: jobPath(jobId),
                'Retry-After': '1',
                'Preference-Applied': 'respond-async',
                'Cache-Control': 'no-store',
            })
            // The latest, which may be newer than the one just stored; the write below catches the store up.
            .json(pendingBody(jobId, statuses?.latest));

        // Writes go one at a time, so that a status can never land on top of the result.
        let writes = Promise.resolve();
        let done = false;
        const writeStatus = () => {
            writes = writes.then(async () => {
                const status = statuses?.latest;
                if (done || status === written) return;
                written = status;
                try {
                    await this.store.put(jobId, {state: 'pending', deadline, status});
                } catch (error) {
                    // The job still answers its polls; they just say less about how it is going.
                    logger.warn(`Failed to store the status of job ${jobId}:`, error);
                }
            });
        };
        statuses?.follow(writeStatus);
        // A status may have arrived while the job was first being stored, so write it now.
        writeStatus();

        const finishing = work
            .then(async finished => {
                done = true;
                await writes;
                await this.store.put(jobId, {state: 'done', response: finished});
            })
            .catch(error => {
                // Its polls will report it lost once the deadline has passed.
                logger.error(`Failed to store the result of job ${jobId}:`, error);
            })
            .finally(() => this.inFlight.delete(finishing));
        this.inFlight.add(finishing);
    }

    async handleGet(jobId: string, res: Response): Promise<void> {
        res.set('Cache-Control', 'no-store');
        let record: JobRecord | null;
        try {
            record = await this.store.get(jobId);
        } catch (error) {
            logger.error(`Failed to read job ${jobId}:`, error);
            sendApiResponse(res, createErrorResponse(500, `Failed to read job: ${(error as Error).message}`));
            return;
        }
        if (!record) {
            // Unknown and expired look the same on purpose.
            sendApiResponse(res, createErrorResponse(404, 'No such job: it may have expired'));
        } else if (record.state === 'done') {
            // A forwarded response may carry the target's own caching headers, which mustn't make a poll cacheable.
            const headers = Object.fromEntries(
                Object.entries(record.response.headers).filter(([name]) => name.toLowerCase() !== 'cache-control'),
            );
            sendApiResponse(res, {...record.response, headers: {...headers, 'Cache-Control': 'no-store'}});
        } else if (Date.now() > record.deadline + LOST_JOB_GRACE_MS) {
            sendApiResponse(res, createErrorResponse(500, 'The job was lost before it finished; please try again'));
        } else {
            res.status(202).set('Retry-After', '1').json(pendingBody(jobId, record.status));
        }
    }

    /** Resolves once every job this router has handed out has stored its result. */
    async drain(): Promise<void> {
        while (this.inFlight.size > 0) await Promise.all(this.inFlight);
    }
}
