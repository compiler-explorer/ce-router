import {Command} from 'commander';
import {CompilerExplorerRouter} from './compiler-explorer-router.js';
import {closeServerGracefully} from './lib/http-server-timeouts.js';
import {initialiseLogging, logger} from './lib/logger.js';
import {S3JobStore} from './services/async-jobs.js';
import {CompilationCache, compilerListUrlFor} from './services/compilation-cache.js';
import {PingMode} from './services/websocket-manager.js';

// Environment variables
const TIMEOUT_SECONDS = Number.parseInt(process.env.TIMEOUT_SECONDS || '60', 10);
// Room for a wait in the compilation queue, a build, a benchmark's two minutes in the profile queue and its two-minute
// run. CE's execqueue.request_deadline_ms must be at least this, so its workers keep resending results until then.
const ASYNC_TIMEOUT_SECONDS = Number.parseInt(process.env.ASYNC_TIMEOUT_SECONDS || '360', 10);
// Longer than the ALB's 60s idle timeout, so the ALB never reuses a connection the router has just closed
const ASYNC_MAX_WAIT_SECONDS = Number.parseInt(process.env.ASYNC_MAX_WAIT_SECONDS || '25', 10);
const KEEP_ALIVE_TIMEOUT_SECONDS = Number.parseInt(process.env.KEEP_ALIVE_TIMEOUT_SECONDS || '65', 10);

/**
 * Parses a command line option into a number.
 */
function parsePortNumberForOptions(value: string): number {
    // Ensure string contains only digits
    if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid port number: "${value}"`);
    }

    const parsedValue = Number.parseInt(value, 10);
    if (Number.isNaN(parsedValue) || parsedValue > 65535) {
        throw new Error(`Invalid port number: "${value}"`);
    }
    return parsedValue;
}

/**
 * Validates environment parameter.
 */
function validateEnvironment(value: string): string {
    const validEnvironments = ['prod', 'beta', 'staging'];
    if (!validEnvironments.includes(value)) {
        throw new Error(`Invalid environment: "${value}". Must be one of: ${validEnvironments.join(', ')}`);
    }
    return value;
}

/**
 * Parses and validates the WebSocket ping mode parameter.
 */
function parsePingMode(value: string): PingMode {
    const mode = value as PingMode;
    if (!Object.values(PingMode).includes(mode)) {
        throw new Error(`Invalid ping mode: "${value}". Must be one of: ${Object.values(PingMode).join(', ')}`);
    }
    return mode;
}

// Parse command line arguments
const program = new Command();
program
    .name('ce-router')
    .description('Compiler Explorer Router Service')
    .version('0.12.0') // x-release-please-version
    .option('-p, --port <port>', 'port to run the server on', '10240')
    .option('-w, --websocket <url>', 'WebSocket server URL')
    .option('--logHost, --log-host <hostname>', 'Hostname for remote logging')
    .option('--logPort, --log-port <port>', 'Port for remote logging', parsePortNumberForOptions)
    .option('--env <environment>', 'Environment (prod, beta, staging) [required]', validateEnvironment)
    .option('--sqs-max-size <bytes>', 'Maximum SQS message size in bytes (default: 262144)')
    .option('--s3-overflow-bucket <bucket>', 'S3 bucket for overflow messages')
    .option('--s3-overflow-prefix <prefix>', 'S3 key prefix for overflow messages (default: sqs-overflow/)')
    .option(
        '--ping-mode <mode>',
        'WebSocket heartbeat mode: "application" (text ping/pong via Lambda, default) or "control" (protocol ping/pong at API Gateway edge)',
        parsePingMode,
    )
    .parse();

const options = program.opts();
const PORT = process.env.PORT || options.port;

// Environment-based configuration
function getEnvironmentConfig(env: string) {
    const configs = {
        prod: {
            websocketUrl: 'wss://events.compiler-explorer.com/prod',
            environmentName: 'prod',
        },
        beta: {
            websocketUrl: 'wss://events.compiler-explorer.com/beta',
            environmentName: 'beta',
        },
        staging: {
            websocketUrl: 'wss://events.compiler-explorer.com/staging',
            environmentName: 'staging',
        },
    };
    return configs[env as keyof typeof configs];
}

const ENV = options.env || process.env.ENVIRONMENT;
if (!ENV) {
    console.error('Error: Environment must be specified via --env option or ENVIRONMENT environment variable');
    console.error('Valid environments: prod, beta, staging');
    process.exit(1);
}
const envConfig = getEnvironmentConfig(ENV);
const WEBSOCKET_URL = process.env.WEBSOCKET_URL || options.websocket || envConfig.websocketUrl;
let PING_MODE: PingMode;
try {
    PING_MODE = parsePingMode(process.env.WEBSOCKET_PING_MODE || options.pingMode || PingMode.Application);
} catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
}

// Set environment name for other services to use
process.env.ENVIRONMENT_NAME = envConfig.environmentName;

// Set S3 overflow configuration from command line options
if (options.sqsMaxSize) {
    process.env.SQS_MAX_MESSAGE_SIZE = options.sqsMaxSize;
}
if (options.s3OverflowBucket) {
    process.env.S3_OVERFLOW_BUCKET = options.s3OverflowBucket;
}
if (options.s3OverflowPrefix) {
    process.env.S3_OVERFLOW_KEY_PREFIX = options.s3OverflowPrefix;
}

async function main() {
    // Initialize logging
    const logHost = options.logHost || process.env.LOG_HOST;
    initialiseLogging({
        debug: process.env.NODE_ENV !== 'production',
        logHost: logHost,
        logPort: options.logPort || (process.env.LOG_PORT ? Number.parseInt(process.env.LOG_PORT, 10) : undefined),
        suppressConsoleLog: !!logHost,
        paperTrailIdentifier: `router.${envConfig.environmentName}`,
    });

    logger.info('Starting CE Router Service...');

    // Answer compile requests from the workers' compilation cache where it can, rather than queueing them.
    // COMPILATION_CACHE_CHECK=false turns this off.
    let compilationCache: CompilationCache | undefined;
    if (process.env.COMPILATION_CACHE_CHECK !== 'false') {
        compilationCache = new CompilationCache({
            compilerListUrl: process.env.COMPILER_LIST_URL || compilerListUrlFor(envConfig.environmentName),
        });
        // Not awaited: until the compiler list has loaded, requests are queued without a check.
        void compilationCache.start();
    } else {
        logger.info('Compilation cache check disabled by COMPILATION_CACHE_CHECK=false');
    }

    // Create the router with configuration
    const router = new CompilerExplorerRouter({
        timeoutSeconds: TIMEOUT_SECONDS,
        asyncTimeoutSeconds: ASYNC_TIMEOUT_SECONDS,
        websocketUrl: WEBSOCKET_URL,
        pingMode: PING_MODE,
        compilationCache,
        // The bucket's lifecycle expires these, as it does the SQS overflow objects.
        jobStore: new S3JobStore(
            process.env.ASYNC_JOBS_BUCKET || 'temp-storage.godbolt.org',
            `jobs/${envConfig.environmentName}/`,
        ),
        asyncMaxWaitSeconds: ASYNC_MAX_WAIT_SECONDS,
    });
    logger.info(`WebSocket heartbeat ping mode: ${PING_MODE}`);

    // Start the WebSocket connection
    try {
        await router.start();
        logger.info('CE Router Service started successfully');
    } catch (error) {
        logger.error('Failed to start WebSocket connection:', error);
        // Continue without WebSocket - can be handled gracefully
    }

    // Start the Express server
    const app = router.getApp();
    const server = app.listen(PORT, () => {
        logger.info(`Express server listening on port ${PORT}`);
    });
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_SECONDS * 1000;
    logger.info(`HTTP keep-alive timeout ${KEEP_ALIVE_TIMEOUT_SECONDS}s`);

    // Graceful shutdown handler. Under systemd the process can get SIGTERM twice (once from systemd and once
    // relayed by sudo), so a repeated SIGTERM is ignored; a second Ctrl-C exits at once. Compilations in flight
    // get as long as they would have had anyway, plus a little time to send their responses.
    let shuttingDown = false;
    const gracefulShutdown = (signal: string) => {
        if (shuttingDown) {
            if (signal === 'SIGINT') process.exit(1);
            return;
        }
        shuttingDown = true;
        const drainDeadline = Date.now() + (Math.max(TIMEOUT_SECONDS, ASYNC_TIMEOUT_SECONDS) + 10) * 1000;
        logger.info(`${signal} received, shutting down gracefully...`);
        closeServerGracefully(server, (TIMEOUT_SECONDS + 5) * 1000, async () => {
            logger.info('HTTP server closed');
            // Jobs answered with a 202 have no connection to keep us up, so the server can close long before their
            // compilations finish. Each is bounded by ASYNC_TIMEOUT_SECONDS from when it arrived, which was before the
            // shutdown began, so wait that long from then plus time to store the result, and no longer: a stalled S3
            // write mustn't hold shutdown past systemd's stop timeout.
            const drainTimeLeft = Math.max(0, drainDeadline - Date.now());
            await Promise.race([router.drainJobs(), new Promise(resolve => setTimeout(resolve, drainTimeLeft))]);
            router.stop();
            compilationCache?.stop();
            process.exit(0);
        });
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    // Add error handlers for debugging 502 issues
    process.on('uncaughtException', error => {
        logger.error('Uncaught Exception:', error);
        logger.error('Stack:', error.stack);
    });

    process.on('unhandledRejection', (reason, promise) => {
        logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
    });
}

main().catch(error => {
    logger.error('Unhandled error:', error);
    process.exit(1);
});
