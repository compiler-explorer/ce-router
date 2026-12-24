import {CompileRequest} from '../../src/utils/index.js';

/** A compile request with a JSON body, plus whatever matters to the test. */
export function compileRequest(overrides: Partial<CompileRequest> = {}): CompileRequest {
    return {
        guid: 'test-guid-123',
        compilerId: 'gcc-12',
        body: '{"source": "int main(){}"}',
        buildSystem: undefined,
        headers: {'content-type': 'application/json'},
        queryStringParameters: {},
        wantsStatus: false,
        timeoutSeconds: 60,
        ...overrides,
    };
}
