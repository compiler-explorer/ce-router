import compression from 'compression';
import express from 'express';
import type {Application, Request, Response} from 'express';
import {logger} from './lib/logger.js';
import {metricsRegistry} from './lib/metrics.js';
import type {CompilationCache} from './services/compilation-cache.js';
import {forwardToEnvironmentUrl} from './services/http-forwarder.js';
import {ResultWaiter} from './services/result-waiter.js';
import {RoutingInfo, clearRoutingCaches, lookupCompilerRouting, sendToSqs} from './services/routing.js';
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
    websocketUrl?: string;
    pingMode?: PingMode;
    websocketOptions?: Partial<WebSocketManagerOptions>;
    /** Checked before a compile request is queued; a hit is answered without queueing. */
    compilationCache?: Pick<CompilationCache, 'lookup'>;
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
    private compilationCache: Pick<CompilationCache, 'lookup'> | undefined;

    constructor(config: CompilerExplorerRouterConfig = {}, wsManager?: WebSocketManager, resultWaiter?: ResultWaiter) {
        this.timeoutSeconds = config.timeoutSeconds || 60;
        this.compilationCache = config.compilationCache;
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

        // Middleware - handle multiple content types
        this.app.use(express.json({limit: '16mb'}));
        this.app.use(express.text({limit: '16mb', type: 'text/plain'}));
        this.app.use(express.urlencoded({extended: true, limit: '16mb'}));
        this.app.use(express.raw({limit: '16mb', type: 'application/octet-stream'}));

        // CORS middleware
        this.app.use((req, res, next) => {
            res.header('Access-Control-Allow-Origin', '*');
            res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
            res.header('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization');

            if (req.method === 'OPTIONS') {
                res.sendStatus(200);
                return;
            }
            next();
        });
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
        this.app.post('/:env/api/compiler/:compilerid/compile', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res);
        });

        this.app.post('/:env/api/compiler/:compilerid/build/:buildSystem', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res, req.params.buildSystem);
        });

        this.app.post('/:env/api/compiler/:compilerid/cmake', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res, CMAKE_BUILD_SYSTEM);
        });

        // Production routes (no environment prefix)
        this.app.post('/api/compiler/:compilerid/compile', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res);
        });

        this.app.post('/api/compiler/:compilerid/build/:buildSystem', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res, req.params.buildSystem);
        });

        // The original, CMake-only spelling of the above. Documented API, so it stays.
        this.app.post('/api/compiler/:compilerid/cmake', (req: CompilerRequest, res: Response) => {
            this.handleCompilationRequest(req, res, CMAKE_BUILD_SYSTEM);
        });

        // Add error handler for Express
        this.app.use((err: any, req: Request, res: Response, _next: any) => {
            logger.error('Express error handler caught error:', err);
            logger.error('Error stack:', err.stack);
            logger.error('Request URL:', req.url);
            logger.error('Request method:', req.method);

            if (!res.headersSent) {
                logger.error('Sending 502 response due to Express error');
                res.status(502).json({error: 'Internal server error'});
            } else {
                logger.error('Headers already sent, cannot send error response');
            }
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

    /**
     * Handles a compilation request. `buildSystem` is the build system the project is to be built with, or undefined
     * for a plain single-file compilation. The id is passed through unvalidated: which build systems exist is the
     * backend's business, and the router is not deployed in lockstep with it.
     */
    private async handleCompilationRequest(req: CompilerRequest, res: Response, buildSystem?: string): Promise<void> {
        try {
            // Generate unique GUID for this request immediately
            const guid = generateGuid();
            const {compilerid} = req.params;
            const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
            const headers = req.headers;
            const queryStringParameters = req.query as Record<string, string>;

            logger.info(`Received ${buildSystem ?? 'compile'} request for compiler: ${compilerid}`);
            logger.debug('Content-Type:', headers['content-type']);
            logger.info(`Request GUID: ${guid}`);

            // Looked up while the subscription and routing are being set up, so that a miss costs next to nothing.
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

            // Start WebSocket subscription as early as possible
            try {
                await this.resultWaiter.subscribe(guid);
                // Add small delay to ensure subscription is processed
                await new Promise(resolve => setTimeout(resolve, 50));
            } catch (error) {
                logger.error('Failed to subscribe to WebSocket:', error);
                const errorResponse = createErrorResponse(
                    500,
                    `Failed to setup result subscription: ${(error as Error).message}`,
                );
                res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
                return;
            }

            // Determine routing strategy for this compiler
            const routingInfo = await this.getRoutingInfo(compilerid);

            if (routingInfo.type === 'url') {
                await this.handleUrlRouting(res, guid, compilerid, body, buildSystem, headers, routingInfo);
            } else {
                await this.handleQueueRouting(
                    res,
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
                );
            }
        } catch (error) {
            logger.error('Unexpected error in compilation handler:', error);
            const errorResponse = createErrorResponse(500, `Internal server error: ${(error as Error).message}`);
            res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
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
    ): Promise<void> {
        return sendToSqs(guid, compilerid, body, buildSystem, headers, queryStringParameters, queueUrl);
    }

    private async handleUrlRouting(
        res: Response,
        guid: string,
        compilerid: string,
        body: string,
        buildSystem: string | undefined,
        headers: any,
        routingInfo: RoutingInfo,
    ): Promise<void> {
        // Direct URL forwarding - unsubscribe from WebSocket
        await this.resultWaiter.unsubscribe(guid);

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

            // Check if response was already sent
            if (res.headersSent) {
                logger.error(`Headers already sent for ${compilerid}, cannot send response`);
                return;
            }

            // Set content-length header explicitly to help proxies
            const bodyBuffer = Buffer.from(response.body);
            responseHeaders['content-length'] = bodyBuffer.length.toString();

            // Check if response is too large for some proxies (ALB limit is 1MB)
            if (bodyBuffer.length > 1000000) {
                logger.warn(`Response body size ${bodyBuffer.length} bytes exceeds 1MB - may cause ALB issues`);
            }

            // Send the response
            try {
                res.status(response.statusCode).set(responseHeaders).send(bodyBuffer);
                logger.info(`Successfully forwarded response for ${compilerid} with status ${response.statusCode}`);
            } catch (sendError) {
                logger.error(`Error sending response to client: ${(sendError as Error).message}`);
                throw sendError; // Re-throw to be caught by outer catch
            }
        } catch (error) {
            logger.error('URL forwarding error:', error);

            // Check if response was already sent
            if (res.headersSent) {
                logger.error('Headers already sent, cannot send error response');
                return;
            }

            const errorResponse = createErrorResponse(502, `Failed to forward request: ${(error as Error).message}`);
            res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
        }
    }

    private async handleQueueRouting(
        res: Response,
        guid: string,
        compilerid: string,
        body: string,
        buildSystem: string | undefined,
        headers: any,
        queryStringParameters: Record<string, string>,
        routingInfo: RoutingInfo,
        cachedResult: Promise<CompilationResult | null>,
        wantsJson: boolean,
    ): Promise<void> {
        // Queue-based routing
        const queueUrl = routingInfo.target;
        let resultPromise: Promise<any> | null = null;
        const filterAnsi = queryStringParameters.filterAnsi === 'true';

        const cached = await cachedResult;
        if (cached) {
            await this.resultWaiter.unsubscribe(guid);
            const cachedResponse = createSuccessResponse(cached, filterAnsi, wantsJson);
            res.status(cachedResponse.statusCode).set(cachedResponse.headers).send(cachedResponse.body);
            return;
        }

        try {
            // Send request to SQS queue
            await this.sendToQueue(
                guid,
                compilerid,
                body,
                buildSystem,
                headers as Record<string, string | string[]>,
                queryStringParameters,
                queueUrl,
            );

            // Start waiting for result
            resultPromise = this.resultWaiter.waitForResult(guid, this.timeoutSeconds);

            // Wait for compilation result
            const result = await resultPromise;

            const successResponse = createSuccessResponse(result, filterAnsi, wantsJson);
            res.status(successResponse.statusCode).set(successResponse.headers).send(successResponse.body);
        } catch (error) {
            // Handle both SQS errors and compilation result errors
            if (!resultPromise) {
                logger.error('SQS error:', error);
                const errorResponse = createErrorResponse(
                    500,
                    `Failed to queue compilation request: ${(error as Error).message}`,
                );
                res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
            } else if ((error as Error).message.includes('No response received')) {
                logger.error('Timeout waiting for compilation result:', error);
                const errorResponse = createErrorResponse(408, `Compilation timeout: ${(error as Error).message}`);
                res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
            } else {
                logger.error('Unexpected error during compilation:', error);
                const errorResponse = createErrorResponse(
                    500,
                    `Failed to complete compilation: ${(error as Error).message}`,
                );
                res.status(errorResponse.statusCode).set(errorResponse.headers).send(errorResponse.body);
            }
        }
    }

    public async start(): Promise<WebSocketManager> {
        await this.wsManager.connect();
        logger.info('WebSocket connection established');
        return this.wsManager;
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
