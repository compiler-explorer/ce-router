# Build image for Anthropic's OSS Scanner (https://github.com/anthropics/oss-scanner).
# The scanner builds this with the repository as the build context and then runs it with no network,
# so everything needed to build and test the router is fetched here.
FROM node:22-bookworm

COPY . /src
WORKDIR /src

RUN npm ci && npm run build

# The unit and integration tests mock AWS, so they run offline. A failure is reported but does not fail the image.
RUN npm test || echo "WARNING: npm test reported failures"

# The router needs AWS (SQS, DynamoDB, S3) and a WebSocket server to do real work; the tests in test/ show
# how each is mocked. `node dist/index.js --help` lists its options.
