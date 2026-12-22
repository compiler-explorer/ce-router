import compression from 'compression';
import express from 'express';
import type {Application, NextFunction, Request, Response} from 'express';
import {logger} from './lib/logger.js';
import {metricsRegistry} from './lib/metrics.js';
import {
    AsyncJobs,
    JobStore,
    RequestStatusFeed,
    StoredResponse,
    asyncWaitSecs,
    sendApiResponse,
} from './services/async-jobs.js';
import {isJsonContentType} from './services/compilation-cache-key.js';
import type {CompilationCache} from './services/compilation-cache.js';
import {forwardToEnvironmentUrl} from './services/http-forwarder.js';
import {ResultWaiter} from './services/result-waiter.js';
import {RoutingInfo, clearRoutingCaches, getQueueDepth, lookupCompilerRouting, sendToSqs} from './services/routing.js';
import {PingMode, WebSocketManager, WebSocketManagerOptions} from './services/websocket-manager.js';
import {
    CMAKE_BUILD_SYSTEM,
    CompilationResult,
    createErrorResponse,
    createSuccessResponse,
    generateGuid,
} from './utils/index.js';

export interface CompilerExplorerRouterConfig {
    timeoutSeconds?: number;
    /** How long a request answered asynchronously may wait for its result: nobody's connection is held open meanwhile. */
    asyncTimeoutSeconds?: number;
    websocketUrl?: string;
    pingMode?: PingMode;
    websocketOptions?: Partial<WebSocketManagerOptions>;
    /** Checked before a compile request is queued; a hit is answered without queueing. */
    compilationCache?: Pick<CompilationCache, 'lookup'>;
    /** Where jobs are kept for requests answered asynchronously. Without one, `Prefer: respond-async` is ignored. */
    jobStore?: JobStore;
    /** The longest a request may ask us to wait before answering asynchronously. */
    asyncMaxWaitSeconds?: number;
}

export interface CompilerRequest extends Request {
    params: {
        compilerid: string;
        env?: string;
        buildSystem?: string;
    };
}

export class CompilerExplorerRouter {
    private app: Application;
    private wsManager: WebSocketManager;
    private resultWaiter: ResultWaiter;
    private timeoutSeconds: number;
    private asyncTimeoutSeconds: number;
    private compilationCache: Pick<CompilationCache, 'lookup'> | undefined;
    private asyncJobs: AsyncJobs | undefined;

    constructor(config: CompilerExplorerRouterConfig = {}, wsManager?: WebSocketManager, resultWaiter?: ResultWaiter) {
        this.timeoutSeconds = config.timeoutSeconds || 60;
        this.asyncTimeoutSeconds = config.asyncTimeoutSeconds || this.timeoutSeconds;
        this.compilationCache = config.compilationCache;
        if (config.jobStore) {
            this.asyncJobs = new AsyncJobs(config.jobStore, (config.asyncMaxWaitSeconds ?? 25) * 1000);
        }
        this.app = express();

        // Allow dependency injection for testing
        if (wsManager && resultWaiter) {
            this.wsManager = wsManager;
            this.resultWaiter = resultWaiter;
        } else {
            this.wsManager = new WebSocketManager({
                url: config.websocketUrl || 'wss://events.compiler-explorer.com/beta',
                reconnectInterval: 5000,
                maxReconnectAttempts: 10,
                pingInterval: 30000,
                pongTimeout: 10000,
                pingMode: config.pingMode || PingMode.Application,
                ...config.websocketOptions,
            });
            this.resultWaiter = new ResultWaiter(this.wsManager);
        }

        this.setupMiddleware();
        this.setupRoutes();
        this.setupWebSocketHandlers();
    }

    private setupMiddleware(): void {
        // Compile results are mostly assembly text and compress well, so compress them here rather than
        // relying on a proxy in front of the router to do it.
        this.app.use(compression());

        // CORS middleware
        this.app.use((req, res, next) => {
            res.header('Access-Control-Allow-Origin', '*');
            res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
            res.header('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Prefer');
            res.header('Access-Control-Expose-Headers', 'Location, Retry-After, Preference-Applied');

            if (req.method === 'OPTIONS') {
                res.sendStatus(200);
                return;
            }
            next();
        });

        // Parse the body after adding the CORS headers, so that a browser can read the 400 for a malformed body.
        // Any body that isn't JSON is source code, whatever its type says. For example, curl --data-binary labels
        // everything it sends as a form. Compiler Explorer's own compile endpoint treats bodies the same way.
        this.app.use(express.json({limit: '16mb', type: req => isJsonContentType(req.headers['content-type'])}));
        this.app.use(express.text({limit: '16mb', type: () => true}));
    }

    private setupWebSocketHandlers(): void {
        this.wsManager.on('connected', () => {
            logger.info('Connected to WebSocket server');
        });

        this.wsManager.on('disconnected', ({code, reason}) => {
            logger.info(`Disconnected from WebSocket server: ${code} - ${reason}`);
        });

        this.wsManager.on('heartbeat-timeout', () => {
            logger.warn('WebSocket heartbeat timed out; connection considered dead and will be reconnected');
        });

        this.wsManager.on('error', error => {
            logger.error('WebSocket error:', error);
        });

        this.wsManager.on('message', message => {
            logger.debug('Received message:', message);
        });
    }

    private setupRoutes(): void {
        // Health check endpoint
        this.app.get('/healthcheck', (req, res) => this.handleHealthCheck(req, res));

        this.app.get('/metrics', async (_req, res) => {
            res.set('Content-Type', metricsRegistry.contentType).send(await metricsRegistry.metrics());
        });

        // Admin endpoint to clear routing caches
        // This is called by the blue-green deployment script to ensure the router immediately
        // picks up the new active color when traffic is switched (eliminates the 30s cache TTL delay)
        this.app.post('/admin/clear-cache', (req, res) => this.handleClearCache(req, res));

        // Environment-prefixed routes (for beta, staging)
        this.app.post('/:env/api/compiler/:compilerid/compile', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res),
        );

        this.app.post('/:env/api/compiler/:compilerid/build/:buildSystem', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res, req.params.buildSystem),
        );

        this.app.post('/:env/api/compiler/:compilerid/cmake', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res, CMAKE_BUILD_SYSTEM),
        );

        // Production routes (no environment prefix)
        this.app.post('/api/compiler/:compilerid/compile', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res),
        );

        this.app.post('/api/compiler/:compilerid/build/:buildSystem', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res, req.params.buildSystem),
        );

        // The original, CMake-only spelling of the above. Documented API, so it stays.
        this.app.post('/api/compiler/:compilerid/cmake', (req: CompilerRequest, res: Response) =>
            this.handleCompilationRequest(req, res, CMAKE_BUILD_SYSTEM),
        );

        this.app.get('/:env/api/job/:jobId', (req, res) => this.handleJobRequest(req, res));
        this.app.get('/api/job/:jobId', (req, res) => this.handleJobRequest(req, res));

        // Body parser errors carry a 4xx status, such as 400 for malformed JSON or 413 for an oversized body.
        // Those are the caller's mistake, so answer with that status. Don't log the error object, because
        // body-parser attaches the request body to it.
        this.app.use((err: any, req: Request, res: Response, next: NextFunction) => {
            // Express's own handler closes the connection when part of the response has already gone out.
            if (res.headersSent) return next(err);

            const status = err.status ?? err.statusCode;
            if (Number.isInteger(status) && status >= 400 && status < 500) {
                logger.warn(`Rejected ${req.method} ${req.path} with ${status}: ${err.type ?? err.message}`);
                res.status(status).json({error: err.expose ? err.message : 'Bad request'});
                return;
            }

            logger.error(`Error handling ${req.method} ${req.path}: ${err.stack ?? err}`);
            res.status(502).json({error: 'Internal server error'});
        });
    }

    private handleHealthCheck(_req: Request, res: Response): void {
        const isConnected = this.wsManager.isConnected();
        const hasExhaustedRetries = this.wsManager.hasExhaustedReconnectAttempts();
        const reconnectAttempts = this.wsManager.getReconnectAttempts();
        const maxReconnectAttempts = this.wsManager.getMaxReconnectAttempts();

        // Fail healthcheck if WebSocket is disconnected and max reconnect attempts reached
        if (hasExhaustedRetries) {
            logger.warn(
                `Healthcheck failing: WebSocket disconnected and max reconnect attempts (${maxReconnectAttempts}) exhausted`,
            );
            res.status(503).json({
                status: 'unhealthy',
                timestamp: new Date().toISOString(),
                websocket: 'disconnected',
                reconnectAttempts,
                maxReconnectAttempts,
                reason: 'WebSocket connection failed and max reconnect attempts exhausted',
            });
            return;
        }

        const lastActivityTime = this.wsManager.getLastActivityTime();
        res.json({
            status: 'healthy',
            timestamp: new Date().toISOString(),
            websocket: isConnected ? 'connected' : 'disconnected',
            reconnectAttempts: isConnected ? 0 : reconnectAttempts,
            maxReconnectAttempts,
            lastActivityTime: lastActivityTime || null,
            secondsSinceLastActivity: lastActivityTime ? Math.round((Date.now() - lastActivityTime) / 1000) : null,
        });
    }

    private handleClearCache(_req: Request, res: Response): void {
        try {
            clearRoutingCaches();
            logger.info('Routing caches cleared via /admin/clear-cache endpoint (called by deployment script)');
            res.json({
                success: true,
                message: 'Routing caches cleared successfully',
                timestamp: new Date().toISOString(),
            });
        } catch (error) {
            logger.error('Failed to clear routing caches via admin endpoint:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to clear routing caches',
                message: (error as Error).message,
                timestamp: new Date().toISOString(),
            });
        }
    }

    private async handleCompilationRequest(req: CompilerRequest, res: Response, buildSystem?: string): Promise<void> {
        const waitSecs = this.asyncJobs ? asyncWaitSecs(req.get('Prefer')) : undefined;
        const timeoutSeconds = waitSecs === undefined ? this.timeoutSeconds : this.asyncTimeoutSeconds;
        const deadline = Date.now() + timeoutSeconds * 1000;
        // Asynchronous answers are the router's business: what it passes the request on to answers synchronously.
        delete req.headers.prefer;
        // Only an asynchronous request can be told how it is going, through its job's polls.
        const statuses = waitSecs === undefined ? undefined : new RequestStatusFeed();
        const work = this.compile(req, timeoutSeconds, buildSystem, statuses);
        if (!this.asyncJobs) {
            sendApiResponse(res, await work);
            return;
        }
        const envPrefix = req.params.env ? `/${req.params.env}` : '';
        await this.asyncJobs.respond(res, work, waitSecs, jobId => `${envPrefix}/api/job/${jobId}`, deadline, statuses);
    }

    private async handleJobRequest(req: Request, res: Response): Promise<void> {
        if (!this.asyncJobs) {
            res.status(404).json({error: 'No such job'});
            return;
        }
        await this.asyncJobs.handleGet(String(req.params.jobId), res);
    }

    /**
     * Works out the response to a compilation request. `buildSystem` is the build system the project is to be built
     * with, or undefined for a plain single-file compilation. The id is passed through unvalidated: which build systems
     * exist is the backend's business, and the router is not deployed in lockstep with it. Never rejects.
     */
    private async compile(
        req: CompilerRequest,
        timeoutSeconds: number,
        buildSystem?: string,
        statuses?: RequestStatusFeed,
    ): Promise<StoredResponse> {
        try {
            // Generate unique GUID for this request immediately
            const guid = generateGuid();
            const {compilerid} = req.params;
            // Express leaves req.body undefined when the request has no body.
            const sentBody = req.body ?? '';
            const body = typeof sentBody === 'string' ? sentBody : JSON.stringify(sentBody);
            const headers = req.headers;
            const queryStringParameters = req.query as Record<string, string>;

            logger.info(`Received ${buildSystem ?? 'compile'} request for compiler: ${compilerid}`);
            logger.debug('Content-Type:', headers['content-type']);
            logger.info(`Request GUID: ${guid}`);

            // Looked up while routing is being worked out, so that a miss costs next to nothing.
            // Never rejects.
            const cachedResult: Promise<CompilationResult | null> = this.compilationCache
                ? this.compilationCache.lookup(
                      compilerid,
                      body,
                      buildSystem,
                      headers as Record<string, string | string[]>,
                      queryStringParameters,
                  )
                : Promise.resolve(null);

            // Determine routing strategy for this compiler
            const routingInfo = await this.getRoutingInfo(compilerid);

            if (routingInfo.type === 'url') {
                return await this.handleUrlRouting(compilerid, body, buildSystem, headers, routingInfo);
            }
            return await this.handleQueueRouting(
                guid,
                compilerid,
                body,
                buildSystem,
                headers,
                queryStringParameters,
                routingInfo,
                cachedResult,
                // Negotiated by Express rather than by matching the header ourselves, so
                // this agrees with the compilation endpoint served directly.
                req.accepts(['text', 'json']) === 'json',
                timeoutSeconds,
                statuses,
            );
        } catch (error) {
            logger.error('Unexpected error in compilation handler:', error);
            return createErrorResponse(500, `Internal server error: ${(error as Error).message}`);
        }
    }

    protected async getRoutingInfo(compilerid: string): Promise<RoutingInfo> {
        return lookupCompilerRouting(compilerid);
    }

    protected async sendToQueue(
        guid: string,
        compilerid: string,
        body: string,
        buildSystem: string | undefined,
        headers: Record<string, string | string[]>,
        queryStringParameters: Record<string, string>,
        queueUrl: string,
        wantsStatus = false,
        resultWaitMs?: number,
    ): Promise<void> {
        return sendToSqs(
            guid,
            compilerid,
            body,
            buildSystem,
            headers,
            queryStringParameters,
            queueUrl,
            wantsStatus,
            resultWaitMs,
        );
    }

    private async handleUrlRouting(
        compilerid: string,
        body: string,
        buildSystem: string | undefined,
        headers: any,
        routingInfo: RoutingInfo,
    ): Promise<StoredResponse> {
        try {
            logger.debug(`Starting URL forwarding for ${compilerid} to ${routingInfo.target}`);
            const response = await forwardToEnvironmentUrl(
                compilerid,
                routingInfo.target,
                body,
                buildSystem,
                headers as Record<string, string | string[]>,
            );

            logger.debug(
                `Got response from forwardToEnvironmentUrl: status=${response.statusCode}, body length=${response.body.length}`,
            );

            // Ensure CORS headers are present
            const responseHeaders: Record<string, string> = {
                ...response.headers,
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization',
            };

            // Set content-length header explicitly to help proxies
            const bodyLength = Buffer.byteLength(response.body);
            responseHeaders['content-length'] = bodyLength.toString();

            // Check if response is too large for some proxies (ALB limit is 1MB)
            if (bodyLength > 1000000) {
                logger.warn(`Response body size ${bodyLength} bytes exceeds 1MB - may cause ALB issues`);
            }

            logger.info(`Forwarded response for ${compilerid} with status ${response.statusCode}`);
            return {statusCode: response.statusCode, headers: responseHeaders, body: response.body, raw: true};
        } catch (error) {
            logger.error('URL forwarding error:', error);
            return createErrorResponse(502, `Failed to forward request: ${(error as Error).message}`);
        }
    }

    private async handleQueueRouting(
        guid: string,
        compilerid: string,
        body: string,
        buildSystem: string | undefined,
        headers: any,
        queryStringParameters: Record<string, string>,
        routingInfo: RoutingInfo,
        cachedResult: Promise<CompilationResult | null>,
        wantsJson: boolean,
        timeoutSeconds: number,
        statuses: RequestStatusFeed | undefined,
    ): Promise<StoredResponse> {
        // Queue-based routing
        const queueUrl = routingInfo.target;
        const filterAnsi = queryStringParameters.filterAnsi === 'true';

        const cached = await cachedResult;
        if (cached) {
            return createSuccessResponse(cached, filterAnsi, wantsJson);
        }

        // Asked for alongside the subscription so that it is ready by the time the request is queued.
        const depth = statuses && this.queueDepth(queueUrl);
        depth?.catch(() => {});

        // Only a queued job needs the subscription. It resolves once the events relay has stored it, so it must
        // finish before the job is queued, or a fast worker's result could reach the relay first.
        try {
            await this.resultWaiter.subscribe(guid);
        } catch (error) {
            logger.error('Failed to subscribe to WebSocket:', error);
            return createErrorResponse(500, `Failed to setup result subscription: ${(error as Error).message}`);
        }

        // Waiting starts before the job is queued, so a result that arrives while the queue call is still returning
        // has somewhere to go.
        const pendingResult = this.resultWaiter.waitForResult(
            guid,
            timeoutSeconds,
            statuses && (status => statuses.update(status)),
        );
        // It can time out while the queue call is still in flight, before anything awaits it.
        pendingResult.catch(() => {});
        try {
            await this.sendToQueue(
                guid,
                compilerid,
                body,
                buildSystem,
                headers as Record<string, string | string[]>,
                queryStringParameters,
                queueUrl,
                statuses !== undefined,
                // The worker counts this from the message's SentTimestamp, a little after the wait above started, so
                // it may keep a result a moment longer than anyone listens. Never shorter, which would drop a result
                // someone is still waiting for.
                timeoutSeconds * 1000,
            );
        } catch (error) {
            this.resultWaiter.cancel(guid);
            logger.error('SQS error:', error);
            return createErrorResponse(500, `Failed to queue compilation request: ${(error as Error).message}`);
        }
        if (statuses && depth) this.reportQueued(statuses, depth);

        try {
            const result = await pendingResult;

            return createSuccessResponse(result, filterAnsi, wantsJson);
        } catch (error) {
            if ((error as Error).message.includes('No response received')) {
                logger.error('Timeout waiting for compilation result:', error);
                return createErrorResponse(408, `Compilation timeout: ${(error as Error).message}`);
            }
            logger.error('Unexpected error during compilation:', error);
            return createErrorResponse(500, `Failed to complete compilation: ${(error as Error).message}`);
        }
    }

    /** How many requests are waiting in a compilation queue. */
    protected queueDepth(queueUrl: string): Promise<number> {
        return getQueueDepth(queueUrl);
    }

    /** Says the request is queued, unless the worker has already said it took it. */
    private reportQueued(statuses: RequestStatusFeed, depth: Promise<number>): void {
        depth.then(
            queueDepth => {
                if (!statuses.latest) statuses.update({state: 'queued', queueDepth});
            },
            () => {
                if (!statuses.latest) statuses.update({state: 'queued'});
            },
        );
    }

    public async start(): Promise<WebSocketManager> {
        await this.wsManager.connect();
        logger.info('WebSocket connection established');
        return this.wsManager;
    }

    /** Resolves once every request this router answered asynchronously has stored its result. */
    public async drainJobs(): Promise<void> {
        await this.asyncJobs?.drain();
    }

    public stop(): void {
        this.wsManager.close();
    }

    public getApp(): Application {
        return this.app;
    }

    public getWebSocketManager(): WebSocketManager {
        return this.wsManager;
    }

    public getResultWaiter(): ResultWaiter {
        return this.resultWaiter;
    }
}
