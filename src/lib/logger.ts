// Copyright (c) 2016, Compiler Explorer Authors
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright notice,
//       this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.

import {AsyncLocalStorage} from 'node:async_hooks';
import os from 'node:os';

import {LEVEL, MESSAGE} from 'triple-beam';
import winston from 'winston';

// @ts-ignore
import {Papertrail} from 'winston-papertrail';
import TransportStream, {TransportStreamOptions} from 'winston-transport';
/**
 * Options required for configuring logging
 */
export interface LoggingOptions {
    debug: boolean;
    logHost?: string;
    logPort?: number;
    hostnameForLogging?: string;
    suppressConsoleLog: boolean;
    paperTrailIdentifier: string;
}

const requestIds = new AsyncLocalStorage<string | undefined>();

/** Runs `fn`, and everything it goes on to start, with every line it logs marked with this request id. */
export function withRequestId<T>(requestId: string, fn: () => T): T {
    return requestIds.run(requestId, fn);
}

/** Runs `fn` apart from any request, to start something that will outlive the request that happened to need it. */
export function withoutRequestId<T>(fn: () => T): T {
    return requestIds.run(undefined, fn);
}

export function currentRequestId(): string | undefined {
    return requestIds.getStore();
}

// A symbol, so that it can't clash with a field of something being logged.
const REQUEST_ID = Symbol('requestId');

/**
 * Puts the request id in front of the message, which is kept to one line so that all of it carries the id.
 * Returns a copy, because `info` can be an Error that the caller goes on to use.
 */
const requestIdPrefix = winston.format((info: any) => {
    const requestId = info[REQUEST_ID];
    if (!requestId) return info;
    delete info[REQUEST_ID];
    return {...info, message: `[${requestId}] ${String(info.message).replaceAll(/\r?\n/g, '\\n')}`};
});

const consoleTransportInstance = new winston.transports.Console();
export const logger = winston.createLogger({
    format: winston.format.combine(
        process.stdout.isTTY ? winston.format.colorize() : winston.format.uncolorize(),
        winston.format.splat(),
        requestIdPrefix(),
        winston.format.simple(),
    ),
    transports: [consoleTransportInstance],
});

// Read by winston on every log call. The format above can run later than the call, when the request is no longer known.
Object.defineProperty(logger, 'defaultMeta', {
    get: () => {
        const requestId = currentRequestId();
        return requestId ? {[REQUEST_ID]: requestId} : undefined;
    },
});

type MyPapertrailTransportOptions = TransportStreamOptions & {
    host: string;
    port: number;
    identifier: string;
    hostnameForLogging?: string;
    format?: winston.Logform.Format;
};

// Our own transport which uses Papertrail under the hood but better adapts it to work in winston 3.0
class MyPapertrailTransport extends TransportStream {
    private readonly hostname: string;
    private readonly program: string;
    public readonly transport: Papertrail;

    constructor(opts: MyPapertrailTransportOptions) {
        super(opts);

        this.program = opts.identifier;

        if (opts.hostnameForLogging) {
            this.hostname = opts.hostnameForLogging;
        } else {
            this.hostname = os.hostname();
        }

        this.transport = new Papertrail({
            host: opts.host,
            port: opts.port,
            logFormat: (_level: any, message: any) => message,
            hostname: this.hostname,
            format: opts.format,
        });
    }

    override log(info: any, callback: () => void) {
        setImmediate(() => {
            this.emit('logged', info);
        });

        // We can't use callback here as winston-papertrail is a bit lax in calling it back
        this.transport.sendMessage(this.hostname, this.program, info[LEVEL], info[MESSAGE], (x: any) => x);
        callback();
    }
}

function logToPapertrail(host: string, port: number, identifier: string, hostnameForLogging?: string) {
    const settings: MyPapertrailTransportOptions = {
        host: host,
        port: port,
        identifier: identifier,
        hostnameForLogging,
        // The logger has already applied splat(). A second one would put back the message as it was before the request id.
        format: winston.format.combine(winston.format.colorize(), winston.format.simple()),
    };

    const transport = new MyPapertrailTransport(settings);
    transport.transport.on('error', (err: any) => {
        logger.error(err);
    });

    transport.transport.on('connect', (message: any) => {
        logger.info(message);
    });
    logger.add(transport);
    logger.info('Configured papertrail');
}

class Blackhole extends TransportStream {
    override log(_info: any, callback: () => void) {
        callback();
    }
}

export function initialiseLogging(options: LoggingOptions) {
    if (options.debug) {
        logger.level = 'debug';
    }

    if (options.logHost && options.logPort) {
        logToPapertrail(options.logHost, options.logPort, options.paperTrailIdentifier, options.hostnameForLogging);
    }

    if (options.suppressConsoleLog) {
        logger.info('Disabling further console logging');
        suppressConsoleLog();
    }
}

export function suppressConsoleLog() {
    logger.remove(consoleTransportInstance);
    logger.add(new Blackhole());
}
