# Threat model: ce-router

## What it does and where untrusted input enters

ce-router is the HTTP front door for Compiler Explorer's compile and build requests on godbolt.org. The public load
balancer sends it only these paths (optionally prefixed with `/beta` or `/staging`):

- `POST /api/compiler/:compilerid/compile`, `.../build/:buildSystem` and `.../cmake`
- `GET /api/job/:jobId` (results of requests answered asynchronously, `Prefer: respond-async`)

Each request comes from an anonymous user, so its path parameters, query string, headers and body (JSON, plain text,
form or raw, up to 16 MB) are untrusted. The query string is passed on to the workers with the request. The router looks the compiler up in a DynamoDB routing table, then either puts the
request on an SQS queue (large ones overflow to S3) and waits for the result over a WebSocket, or forwards it over
HTTP to a fixed backend URL from the routing table. It also answers some requests from the workers' compilation
cache in S3, and stores async job results in S3.

`/healthcheck`, `/metrics` and `POST /admin/clear-cache` are not routed by the public load balancer: they are only
reachable from inside the VPC, and are trusted.

## Trusted

The routing table, the SQS queues, S3, the WebSocket events service and the backend instances are all run by
Compiler Explorer. Results arriving from them are trusted unless an issue chains from a user's request (for example
a user's request that causes another user to receive the wrong result).

## What matters most

- Robustness: a request that crashes the process, wedges it, leaks memory, WebSocket subscriptions or pending
  waiters, or leaves a promise that never settles. The router is a single point of failure for all compilations, so
  these rank above everything else. Shutdown should also finish in-flight async jobs.
- Isolation between users: one user's request receiving, overwriting or poisoning another user's result. That
  includes the compilation cache key (`src/services/compilation-cache-key.ts`), the async job store
  (`src/services/async-jobs.ts`, keyed by job id from the URL), and the matching of WebSocket results to waiting
  requests (`src/services/result-waiter.ts`).
- Anything in a request that steers the router somewhere it should not go: path traversal in job ids or S3 keys,
  header injection or request smuggling through the HTTP forwarder (`src/services/http-forwarder.ts`), or a
  compiler id that selects an unintended queue or URL.
- Header handling on responses (the forwarder rewrites headers; mistakes here have broken responses before).

## Out of scope or lower priority

- `original-lambda/` is the retired AWS Lambda this service replaced. It is no longer deployed.
- Load that is bounded by the existing body limit, timeouts and SQS limits.
- Anything needing write access to the routing table, queues, buckets or the VPC.

## How to exercise it

- `npm test` runs the unit and integration tests in `test/`, which mock AWS and the WebSocket; they show how to
  stand up a `CompilerExplorerRouter` with fakes.
- `npm run build` then `node dist/index.js --env prod` starts the server (port 10240 by default), but it needs AWS
  and the WebSocket service to do real work, so the test harness is the practical way in offline.

## Severity

- Critical: a user able to read or control another user's compilation results, or to run code on the router.
- High: a single unauthenticated request that crashes or wedges the router, or reaches an internal endpoint or
  host it should not.
- Medium: resource exhaustion that needs sustained traffic; header or response corruption affecting only the
  requester.
- Low: information leaks of non-sensitive internals (queue names, versions, stack traces).
