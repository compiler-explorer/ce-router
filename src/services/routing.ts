import {AttributeValue, GetItemCommand} from '@aws-sdk/client-dynamodb';
import {PutObjectCommand} from '@aws-sdk/client-s3';
import {GetQueueAttributesCommand, SendMessageCommand} from '@aws-sdk/client-sqs';
import {GetParameterCommand} from '@aws-sdk/client-ssm';
import {currentRequestId, logger} from '../lib/logger.js';
import {CMAKE_BUILD_SYSTEM, parseRequestBody} from '../utils/index.js';
import {dynamoDBClient, region, s3Client, sqsClient, ssmClient} from './aws-clients.js';

// The active colour of each environment, as last read from SSM. A queue may belong to a different environment from
// the router's own (for example winprod), and that environment changes colour when it is deployed.
const ACTIVE_COLOR_TTL_MS = 30_000;
const activeColorCache = new Map<string, {color: string; timestamp: number}>();

// In-memory cache of routing decisions. Deliberately holds only what the routing table
// says -- never a value derived from the active colour, which changes on every deploy.
// The colour is applied in resolveRouting() on each request, from activeColorCache, so a
// missed /admin/clear-cache costs at most that cache's TTL instead of lasting forever.
const routingCache = new Map<string, RoutingDecision>();

type RoutingDecision =
    | {type: 'url'; targetUrl: string}
    // The active colour of `queueEnvironment`, which owns the queue, completes the queue's name.
    | {type: 'queue'; queueName: string; queueEnvironment: string};

export interface RoutingInfo {
    type: 'url' | 'queue';
    target: string;
}

const QUEUE_URL_PREFIX = `https://sqs.${region}.amazonaws.com/052730242331/`;

function getEnvironmentName(): string {
    return process.env.ENVIRONMENT_NAME || 'unknown';
}

function getOverflowConfig() {
    return {
        maxMessageSize: Number.parseInt(process.env.SQS_MAX_MESSAGE_SIZE || '262144', 10), // 256 KiB default
        bucket: process.env.S3_OVERFLOW_BUCKET || 'temp-storage.godbolt.org',
        keyPrefix: process.env.S3_OVERFLOW_KEY_PREFIX || 'sqs-overflow/',
    };
}

async function getActiveColor(environmentName: string): Promise<string> {
    const now = Date.now();

    const cached = activeColorCache.get(environmentName);
    if (cached && now - cached.timestamp < ACTIVE_COLOR_TTL_MS) {
        logger.debug(`Active color cache hit for ${environmentName}: ${cached.color}`);
        return cached.color;
    }

    const paramName = `/compiler-explorer/${environmentName}/active-color`;

    try {
        logger.info(`Fetching active color from SSM: ${paramName}`);
        const response = await ssmClient.send(
            new GetParameterCommand({
                Name: paramName,
            }),
        );

        const color = (response as any).Parameter?.Value || 'blue';

        activeColorCache.set(environmentName, {color, timestamp: now});

        logger.info(`Active color of ${environmentName} from SSM: ${color}`);
        return color;
    } catch (error) {
        // Every request resolves its colour through here, so an SSM problem must not
        // repoint the whole environment at blue. Keep serving the last known colour, and
        // hold it for another TTL rather than re-asking SSM on every compile.
        if (cached) {
            logger.warn('Failed to get active color from SSM, keeping last known value:', error);
            activeColorCache.set(environmentName, {color: cached.color, timestamp: now});
            return cached.color;
        }
        logger.warn('Failed to get active color from SSM and none is cached, defaulting to blue:', error);
        return 'blue';
    }
}

async function resolveRouting(decision: RoutingDecision): Promise<RoutingInfo> {
    if (decision.type === 'url') return {type: 'url', target: decision.targetUrl};

    const color = await getActiveColor(decision.queueEnvironment);
    return {type: 'queue', target: `${QUEUE_URL_PREFIX}${decision.queueName}-${color}.fifo`};
}

/** What a row of the routing table says. A compiler with no row goes to the queue of this router's environment. */
function decisionFromItem(item?: Record<string, AttributeValue>): RoutingDecision {
    if (item?.routingType?.S === 'url' && item.targetUrl?.S) return {type: 'url', targetUrl: item.targetUrl.S};

    const environmentName = getEnvironmentName();
    return {
        type: 'queue',
        queueName: item?.queueName?.S || `${environmentName}-compilation-queue`,
        queueEnvironment: item?.queueEnvironment?.S || environmentName,
    };
}

async function readRoutingTable(compilerId: string, key: string): Promise<RoutingDecision> {
    try {
        const {Item: item} = await dynamoDBClient.send(
            new GetItemCommand({
                TableName: process.env.COMPILER_ROUTING_TABLE || 'CompilerRouting',
                Key: {compilerId: {S: key}},
            }),
        );
        const decision = decisionFromItem(item);
        logger.info(`Compiler ${compilerId} ${item ? 'is' : "isn't"} in the routing table: using`, decision);
        routingCache.set(key, decision);
        return decision;
    } catch (error) {
        // Not cached, so the next request looks again.
        logger.warn(`Failed to lookup routing for compiler ${compilerId}:`, error);
        return decisionFromItem();
    }
}

export async function lookupCompilerRouting(compilerId: string): Promise<RoutingInfo> {
    // The table holds every environment's compilers.
    const key = `${getEnvironmentName()}#${compilerId}`;
    return resolveRouting(routingCache.get(key) ?? (await readRoutingTable(compilerId, key)));
}

/**
 * Clears all routing and color caches.
 * Called via /admin/clear-cache at the end of a blue-green deployment, so the router
 * picks up the new active color and any routing-table changes immediately rather than
 * waiting for the active color cache's 30-second TTL. Only the routing-table half needs
 * this: routing decisions are cached without an expiry, since nothing else invalidates
 * them, while the color they are resolved with expires on its own.
 */
export function clearRoutingCaches(): void {
    activeColorCache.clear();

    // Clear routing cache
    routingCache.clear();
    queueDepths.clear();

    logger.info('Routing caches cleared: active color cache and compiler routing cache');
}

/**
 * The message a worker is sent for a request: the request body's own fields, with the router's around and after them.
 * The compilation cache check builds its key from this too, because it is what the worker builds its key from.
 */
export function buildQueueMessage(
    guid: string,
    compilerId: string,
    body: string,
    buildSystem: string | undefined,
    headers: Record<string, string | string[]>,
    queryStringParameters: Record<string, string>,
    wantsStatus = false,
    resultWaitMs?: number,
): Record<string, any> {
    // Parse body based on content type
    const contentType = (headers['content-type'] || headers['Content-Type'] || '') as string;
    const requestData = parseRequestBody(body, contentType);

    if (typeof requestData !== 'object') {
        logger.warn(`Request data is not an object: ${JSON.stringify(requestData).substring(0, 100)}...`);
    }

    // Start with Lambda-specific fields and merge with request data
    const messageBody: any = {
        guid,
        compilerId,
        headers,
        queryStringParameters,
        ...requestData, // Merge all fields from the original request first
    };

    // Set after the merge: the route the request came in on decides what to build, not the body. `isCMake` is the
    // original spelling of `buildSystem` and is still sent so that workers predating the generic field keep working.
    if (buildSystem) {
        messageBody.buildSystem = buildSystem;
        messageBody.isCMake = buildSystem === CMAKE_BUILD_SYSTEM;
    } else {
        messageBody.isCMake = false;
        delete messageBody.buildSystem;
    }

    // Add defaults for fields that are required by the consumer but might be missing
    messageBody.source = messageBody.source || '';
    messageBody.options = messageBody.options || [];
    messageBody.filters = messageBody.filters || {};
    messageBody.backendOptions = messageBody.backendOptions || {};
    messageBody.tools = messageBody.tools || [];
    messageBody.libraries = messageBody.libraries || [];
    messageBody.files = messageBody.files || [];
    messageBody.executeParameters = messageBody.executeParameters || {};

    // Asks the worker for status frames while the request is under way. Set after the merge, like buildSystem: only a
    // router that can tell them from the result may ask for them, never the request body.
    if (wantsStatus) messageBody.wantsStatus = true;
    else delete messageBody.wantsStatus;

    // How long the router waits for the result, from when it queues the request, so that the worker knows when its
    // result can no longer reach anyone. Set after the merge for the same reason.
    if (resultWaitMs === undefined) delete messageBody.resultWaitMs;
    else messageBody.resultWaitMs = resultWaitMs;

    // The id the worker marks its log lines with, so that they can be found along with ours.
    const requestId = currentRequestId();
    if (requestId === undefined) delete messageBody.requestId;
    else messageBody.requestId = requestId;

    return messageBody;
}

export async function sendToSqs(
    guid: string,
    compilerId: string,
    body: string,
    buildSystem: string | undefined,
    headers: Record<string, string | string[]>,
    queryStringParameters: Record<string, string>,
    queueUrl: string,
    wantsStatus = false,
    resultWaitMs?: number,
): Promise<void> {
    if (!queueUrl) {
        throw new Error('No queue URL available');
    }

    const messageBody = buildQueueMessage(
        guid,
        compilerId,
        body,
        buildSystem,
        headers,
        queryStringParameters,
        wantsStatus,
        resultWaitMs,
    );

    try {
        const messageJson = JSON.stringify(messageBody);
        const messageSize = Buffer.byteLength(messageJson, 'utf8');

        let finalMessageBody: string;

        const overflowConfig = getOverflowConfig();

        // Check if message exceeds the configured size limit
        if (messageSize > overflowConfig.maxMessageSize) {
            logger.info(
                `Message size (${messageSize} bytes) exceeds limit (${overflowConfig.maxMessageSize} bytes), storing in S3`,
            );

            // Generate S3 key
            const environmentName = getEnvironmentName();
            const date = new Date().toISOString().split('T')[0]; // YYYY-MM-DD format
            const s3Key = `${overflowConfig.keyPrefix}${environmentName}/${date}/${guid}.json`;

            // Upload to S3
            await s3Client.send(
                new PutObjectCommand({
                    Bucket: overflowConfig.bucket,
                    Key: s3Key,
                    Body: messageJson,
                    ContentType: 'application/json',
                    Metadata: {
                        guid: guid,
                        compilerId: compilerId,
                        environment: environmentName,
                        originalSize: messageSize.toString(),
                    },
                }),
            );

            logger.info(`Message stored in S3: s3://${overflowConfig.bucket}/${s3Key}`);

            // Create a reference message for SQS
            finalMessageBody = JSON.stringify({
                type: 's3-overflow',
                guid,
                requestId: currentRequestId(),
                compilerId,
                s3Bucket: overflowConfig.bucket,
                s3Key,
                originalSize: messageSize,
                timestamp: new Date().toISOString(),
            });
        } else {
            finalMessageBody = messageJson;
        }

        logger.debug(`SQS send start for GUID: ${guid} to queue`);
        await sqsClient.send(
            new SendMessageCommand({
                QueueUrl: queueUrl,
                MessageBody: finalMessageBody,
                // A group of its own: FIFO hands out nothing more from a group while one of its messages is in
                // flight, so a shared group serialises every worker and lets one dead receive stall the whole queue
                // until its visibility timeout. Requests are independent, so nothing needs ordering between them.
                MessageGroupId: guid,
                MessageDeduplicationId: guid,
            }),
        );
        logger.debug(`SQS send end for GUID: ${guid}`);
    } catch (error) {
        logger.error(`Failed to send message to SQS (${queueUrl}):`, error);
        throw new Error(`Failed to send message to SQS (${queueUrl}): ${(error as Error).message}`);
    }
}

/** How long a queue's depth is reused for, so that busy routers don't ask SQS for it on every request. */
const QUEUE_DEPTH_MAX_AGE_MS = 2000;
const queueDepths = new Map<string, {at: number; depth: Promise<number>}>();

/**
 * How many requests are waiting in a queue, as SQS last counted it; at most QUEUE_DEPTH_MAX_AGE_MS old. A failed count
 * is kept as long, so that SQS trouble costs one call and one warning per queue every QUEUE_DEPTH_MAX_AGE_MS.
 */
export function getQueueDepth(queueUrl: string): Promise<number> {
    const now = Date.now();
    const cached = queueDepths.get(queueUrl);
    if (cached && now - cached.at < QUEUE_DEPTH_MAX_AGE_MS) return cached.depth;
    const depth = sqsClient
        .send(new GetQueueAttributesCommand({QueueUrl: queueUrl, AttributeNames: ['ApproximateNumberOfMessages']}), {
            abortSignal: AbortSignal.timeout(QUEUE_DEPTH_MAX_AGE_MS),
        })
        .then(response => Number(response.Attributes?.ApproximateNumberOfMessages ?? 0));
    depth.catch(error => logger.warn(`Failed to count the requests in ${queueUrl}:`, error));
    queueDepths.set(queueUrl, {at: now, depth});
    return depth;
}
