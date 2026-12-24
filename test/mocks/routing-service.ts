import {RoutingInfo} from '../../src/services/routing.js';
import {CompileRequest} from '../../src/utils/index.js';

export class MockRoutingService {
    private routingTable = new Map<string, RoutingInfo>();
    private sentRequests: CompileRequest[] = [];
    /** Whether each lookup was for a chained request, in order. */
    readonly chainedLookups: boolean[] = [];

    setRouting(compilerid: string, routingInfo: RoutingInfo): void {
        this.routingTable.set(compilerid, routingInfo);
    }

    async lookupCompilerRouting(compilerid: string, chained = false): Promise<RoutingInfo> {
        this.chainedLookups.push(chained);
        const routing = this.routingTable.get(compilerid);
        if (routing) {
            return routing;
        }

        // Default routing behavior
        return {
            type: 'queue',
            target: 'https://sqs.us-east-1.amazonaws.com/123456789/test-queue.fifo',
        };
    }

    async sendToSqs(request: CompileRequest, queueUrl: string): Promise<void> {
        this.sentRequests.push(request);

        // Simulate successful send
        if (queueUrl.includes('fail')) {
            throw new Error('Mock SQS send failed');
        }
    }

    getSentRequests(): CompileRequest[] {
        return this.sentRequests;
    }

    reset(): void {
        this.routingTable.clear();
        this.sentRequests = [];
        this.chainedLookups.length = 0;
    }
}
