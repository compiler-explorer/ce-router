# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

- `npm run dev` - Start development server with hot reload using tsx watch
- `npm run build` - Compile TypeScript to JavaScript in dist/ directory
- `npm start` - Run the built application from dist/
- `npm test` - Run all tests using Vitest
- `npm run test:watch` - Run tests in watch mode
- `npm run test:coverage` - Run tests with coverage report
- `npm run lint` - Format and lint code using Biome (auto-fixes issues)
- `npm run lint:check` - Check linting without auto-fixing
- `npm run typecheck` - Run TypeScript type checking without compilation

## Project Architecture

### Core Services
- **Express Router Service**: Main HTTP server handling compilation and cmake requests for Compiler Explorer
- **HTTP Forwarder** (`src/services/http-forwarder.ts`): Direct HTTP forwarding to target URLs with proper header handling
- **WebSocket Manager** (`src/services/websocket-manager.ts`): WebSocket client with automatic reconnection, subscription management, and ping/pong keepalive
- **AWS Clients** (`src/services/aws-clients.ts`): Pre-configured AWS SDK v3 clients for DynamoDB, S3, SQS, and SSM

### Key Endpoints
- `POST /api/compiler/:compilerid/compile` - Handles compilation requests for specific compilers
- `POST /api/compiler/:compilerid/build/:buildSystem` - Handles project build requests (cmake, cargo, maven, make)
- `POST /api/compiler/:compilerid/cmake` - The original CMake-only spelling of the above; documented API, so it stays
- `POST /:env/api/compiler/:compilerid/compile` - Environment-prefixed compilation requests (beta, staging)
- `POST /:env/api/compiler/:compilerid/build/:buildSystem` - Environment-prefixed project build requests
- `POST /:env/api/compiler/:compilerid/cmake` - Environment-prefixed CMake requests

Build system ids are passed through to the backend unvalidated: which build systems exist is the backend's business,
and the router is not deployed in lockstep with it. A queued request names its build system in the `buildSystem` field,
and also sets the older `isCMake` boolean so that workers predating `buildSystem` keep working.
- `GET /api/job/:jobId` and `GET /:env/api/job/:jobId` - Collect the result of a request answered asynchronously

Any compile or build request may carry RFC 7240's `Prefer: respond-async, wait=N`. One that isn't finished within the wait
(capped by `ASYNC_MAX_WAIT_SECONDS`) gets a 202 pointing at its job. The router that took it keeps waiting, then writes the
response it would have sent to the job store (S3, so any router can answer a poll). The router owns async: the header
is removed before the request is queued or forwarded. On shutdown, routers finish storing their jobs before exiting.
Every queued request carries `resultWaitMs`, how long the router waits for its result from when it was queued
(`TIMEOUT_SECONDS`, or `ASYNC_TIMEOUT_SECONDS` for an asynchronous one), so the worker knows when a result can no
longer reach anyone. An asynchronous queued request sets `wantsStatus` on its message, and the worker may then send
`{guid, type: 'status', state, queueDepth?}` frames before the result (for instance while a benchmark waits for a host).
A frame with a `type` is never a result and is never acked; the job keeps the latest status and its 202 polls return it.
Once it has queued such a request the router itself reports `{state: 'queued', queueDepth}`, the depth read from SQS at
most every 2 s per queue, unless the worker has already sent a status.
- `GET /healthcheck` - Health status including WebSocket connection state

### WebSocket Integration
The service maintains a persistent WebSocket connection to `wss://events.compiler-explorer.com/<environment>` (configurable) for real-time communication. The WebSocketManager provides:
- Automatic reconnection: at once the first time, then every `reconnectInterval`, up to `maxReconnectAttempts` times
- Topic-based subscription/unsubscription
- Message serialization/deserialization
- Connection health monitoring via ping/pong (`PingMode` says which kind)

### Configuration
- Environment: CLI flag `--env` or environment variable `ENVIRONMENT` (`prod`, `beta` or `staging`; required)
- Port: Environment variable `PORT` or CLI flag `--port` (default: 10240)
- WebSocket URL: Environment variable `WEBSOCKET_URL` or CLI flag `--websocket` (default: the environment's own)
- AWS Region: Environment variable `AWS_REGION` (default: us-east-1)

### Build & Tooling
- **TypeScript**: ES2022 target with NodeNext module resolution
- **Biome**: Used for both linting and formatting (4-space indentation, 120 char line width)
- **Vitest**: Test runner with coverage support and mocking
- **ESM**: Project uses ES modules with .js extensions in imports

### Code Style
- 4-space indentation
- Single quotes for strings
- Trailing commas
- 120 character line width
- Strict TypeScript configuration with unused parameter/local detection

## Routing Architecture

The service supports two routing methods:

### Queue-based Routing (Default)
- Requests are sent to SQS queues for processing
- Results are returned via WebSocket connections
- Supports automatic failover and load balancing
- Used for most compilation requests

### URL-based Routing
- Direct HTTP forwarding to specific target URLs
- Configured via DynamoDB routing table
- Used for compilers of environments that take no queued work (see `ENVIRONMENT_ROUTING_CONFIG` in infra's `bin/lib/compiler_routing.py`)
- Handles HTTP header normalization to prevent protocol violations

### Important Notes
- HTTP responses automatically remove conflicting headers (e.g., `transfer-encoding` when setting `content-length`)
- Large responses (>1MB) are flagged with warnings due to ALB limits
- CORS headers are automatically added to all responses

The codebase is a TypeScript replacement for an AWS Lambda function, designed to handle Compiler Explorer routing requests with both WebSocket-based real-time communication and direct HTTP forwarding.

## Development Guidelines
- Always lint and check the code when you have finished code changes
- Use debug-level logging for detailed troubleshooting information
- Keep info-level logging for essential operational messages
- Prefer unit tests for pure functions over integration tests where possible