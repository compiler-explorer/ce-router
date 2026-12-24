import {v4 as uuidv4} from 'uuid';
import {currentRequestId, logger} from '../lib/logger.js';
import {isJsonContentType} from '../services/compilation-cache-key.js';

const TEXT_BANNER = 'Compilation provided by Compiler Explorer at https://godbolt.org/';

export function generateGuid(): string {
    return uuidv4();
}

/** The id CloudFront gave a request, which its access logs and the caller's response headers also have. */
export function edgeRequestId(header: string | undefined): string | undefined {
    return header && /^[\w=.:-]{1,128}$/.test(header) ? header : undefined;
}

/** The one build system that predates /build/{build_system} and has an endpoint of its own. */
export const CMAKE_BUILD_SYSTEM = 'cmake';

export function parseRequestBody(body: string, contentType?: string): Record<string, any> {
    if (!body) return {};

    if (isJsonContentType(contentType)) {
        try {
            return JSON.parse(body);
        } catch (error) {
            logger.warn('Failed to parse JSON body, treating as plain text');
            return {source: body};
        }
    } else {
        // Plain text body - treat as source code
        return {source: body};
    }
}

function textify(array: Array<{text: string}> | undefined, filterAnsi: boolean): string {
    const text = (array || []).map(line => line.text).join('\n');
    if (filterAnsi) {
        // Remove ANSI escape sequences
        return text.replaceAll(/(\x9B|\x1B\[)[\d:;<=>?]*[ -/]*[@-~]/g, '');
    }
    return text;
}

function isEmpty(value: any): boolean {
    return (
        value === null ||
        value === undefined ||
        (typeof value === 'string' && value.trim() === '') ||
        (Array.isArray(value) && value.length === 0) ||
        (typeof value === 'object' && Object.keys(value).length === 0)
    );
}

/**
 * How far a request has got, as a worker reports it while the request is under way. Matches Compiler Explorer's
 * RequestStatus; passed on as it comes, so that states a newer worker adds need no change here.
 */
export interface RequestStatus {
    state: string;
    queueDepth?: number;
}

/** A request to compile, or to build a project, as the router passes it on. */
export interface CompileRequest {
    guid: string;
    compilerId: string;
    body: string;
    /**
     * The build system to build a project with, or undefined for a plain single-file compilation. Passed on
     * unvalidated: which build systems exist is the backend's business, and the router is not deployed in lockstep
     * with it.
     */
    buildSystem: string | undefined;
    headers: Record<string, string | string[]>;
    queryStringParameters: Record<string, string>;
    /** Asks the worker for status frames while the request is under way. */
    wantsStatus: boolean;
    /** How long the router waits for the result of a queued request. */
    timeoutSeconds: number;
}

export interface CompilationResult {
    guid?: string;
    s3Key?: string;
    s3Prefix?: string;
    asm?: Array<{text: string}>;
    code?: number;
    stdout?: Array<{text: string}>;
    stderr?: Array<{text: string}>;
    execResult?: {
        code: number;
        stdout?: Array<{text: string}>;
        stderr?: Array<{text: string}>;
    };
    [key: string]: any;
}

export interface ApiResponse {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
}

/** Every response gets these from the router's middleware, so that browsers on other sites can call the API. */
export const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Prefer',
    'Access-Control-Expose-Headers': 'Location, Retry-After, Preference-Applied',
};

function createResponse(statusCode: number, contentType: string, body: string): ApiResponse {
    return {statusCode, headers: {'Content-Type': contentType}, body};
}

/** Carries the request id, for someone reporting the error to quote. */
export function createErrorResponse(statusCode: number, message: string): ApiResponse {
    return createResponse(
        statusCode,
        'application/json',
        JSON.stringify({error: message, requestId: currentRequestId()}),
    );
}

export function createSuccessResponse(result: CompilationResult, filterAnsi: boolean, wantsJson: boolean): ApiResponse {
    // Clean up internal fields
    delete result.guid;
    delete result.s3Key;
    delete result.s3Prefix;

    // The worker rejected the request before compiling it, and sent the body CE's handleApiError
    // answers with when it compiles directly: answer with that, as JSON whatever the caller asked for.
    if (result.error === true) {
        return createResponse(
            400,
            'application/json; charset=utf-8',
            JSON.stringify({error: true, message: result.message}),
        );
    }

    // Plain text unless the caller asked for JSON: the documented default, and what the
    // compilation endpoint answers when it is served directly rather than through here.
    return wantsJson
        ? createResponse(200, 'application/json; charset=utf-8', JSON.stringify(result))
        : createResponse(200, 'text/plain; charset=utf-8', resultAsText(result, filterAnsi));
}

function resultAsText(result: CompilationResult, filterAnsi: boolean): string {
    let body = `# ${TEXT_BANNER}\n`;
    try {
        body += textify(result.asm, filterAnsi);
        if (result.code !== 0) body += '\n# Compiler exited with result code ' + result.code;
        if (!isEmpty(result.stdout)) body += '\nStandard out:\n' + textify(result.stdout, filterAnsi);
        if (!isEmpty(result.stderr)) body += '\nStandard error:\n' + textify(result.stderr, filterAnsi);

        if (result.execResult) {
            body += '\n\n# Execution result with exit code ' + result.execResult.code + '\n';
            if (!isEmpty(result.execResult.stdout)) {
                body += '# Standard out:\n' + textify(result.execResult.stdout, filterAnsi);
            }
            if (!isEmpty(result.execResult.stderr)) {
                body += '\n# Standard error:\n' + textify(result.execResult.stderr, filterAnsi);
            }
        }
    } catch (ex) {
        body += `Error handling request: ${ex}`;
    }
    return body + '\n';
}
