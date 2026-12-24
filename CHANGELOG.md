# Changelog

## [0.19.0](https://github.com/compiler-explorer/ce-router/compare/0.18.0...0.19.0) (2026-12-24)


### Features

* keep a chained request for another environment's compiler in this environment ([#73](https://github.com/compiler-explorer/ce-router/issues/73)) ([0079603](https://github.com/compiler-explorer/ce-router/commit/0079603bcb4ddcfa13a01b608ab278fe38eb1724))


### Bug Fixes

* use the AWS clients' region for the queue URLs ([#76](https://github.com/compiler-explorer/ce-router/issues/76)) ([27d81e7](https://github.com/compiler-explorer/ce-router/commit/27d81e75d71d77609f925c9ce51d25229121a659))

## [0.18.0](https://github.com/compiler-explorer/ce-router/compare/0.17.0...0.18.0) (2026-12-23)


### Features

* give the request id in error responses ([#68](https://github.com/compiler-explorer/ce-router/issues/68)) ([5cc2f4c](https://github.com/compiler-explorer/ce-router/commit/5cc2f4c7ca8c2b67f9215f3cc8e49d400f09105b))

## [0.17.0](https://github.com/compiler-explorer/ce-router/compare/0.16.2...0.17.0) (2026-12-22)


### Features

* mark every log line with the id of its request ([#65](https://github.com/compiler-explorer/ce-router/issues/65)) ([0d9b7c7](https://github.com/compiler-explorer/ce-router/commit/0d9b7c7f1c799369595ad9fc4f2ec5459d32bea4))

## [0.16.2](https://github.com/compiler-explorer/ce-router/compare/0.16.1...0.16.2) (2026-12-22)


### Bug Fixes

* compile any non-JSON request body as it was sent ([#62](https://github.com/compiler-explorer/ce-router/issues/62)) ([faad6ff](https://github.com/compiler-explorer/ce-router/commit/faad6fff7675a8051ebbbfe435bdb8098c4f354b))

## [0.16.1](https://github.com/compiler-explorer/ce-router/compare/0.16.0...0.16.1) (2026-12-10)


### Bug Fixes

* queue to another environment's colour, and fetch large results from the worker's cache ([#44](https://github.com/compiler-explorer/ce-router/issues/44)) ([6bd5f8b](https://github.com/compiler-explorer/ce-router/commit/6bd5f8b2c60f60060a3105b680d0647ad728e8b3))

## [0.16.0](https://github.com/compiler-explorer/ce-router/compare/0.15.1...0.16.0) (2026-12-10)


### Features

* tell the worker how long the router waits for a queued result ([#41](https://github.com/compiler-explorer/ce-router/issues/41)) ([de36263](https://github.com/compiler-explorer/ce-router/commit/de36263e1a1979f8866334b9305b17d772863a7f))

## [0.15.1](https://github.com/compiler-explorer/ce-router/compare/0.15.0...0.15.1) (2026-12-10)


### Bug Fixes

* answer a malformed request body with 400, not 502 ([#39](https://github.com/compiler-explorer/ce-router/issues/39)) ([8db344e](https://github.com/compiler-explorer/ce-router/commit/8db344ecf67b7a255d3ecab040e9c3df8f0b80bd))

## [0.15.0](https://github.com/compiler-explorer/ce-router/compare/0.14.0...0.15.0) (2026-12-10)


### Features

* say an asynchronous request is queued, and how deep its queue is ([#36](https://github.com/compiler-explorer/ce-router/issues/36)) ([f81a8c4](https://github.com/compiler-explorer/ce-router/commit/f81a8c449d6973951e1b7662668f2495c25f3cad))

## [0.14.0](https://github.com/compiler-explorer/ce-router/compare/0.13.0...0.14.0) (2026-12-09)


### Features

* keep a request's status in its job while it waits ([#34](https://github.com/compiler-explorer/ce-router/issues/34)) ([9a9c8e4](https://github.com/compiler-explorer/ce-router/commit/9a9c8e4ef9ff1ee98ec9642f24145b3e9f77f46c))


### Bug Fixes

* wait for the events relay to acknowledge a subscription before queueing ([#33](https://github.com/compiler-explorer/ce-router/issues/33)) ([553b547](https://github.com/compiler-explorer/ce-router/commit/553b547dc92d1a1f79de0d15cd2704be224930c9))

## [0.13.0](https://github.com/compiler-explorer/ce-router/compare/0.12.0...0.13.0) (2026-12-09)


### Features

* add OSS Scanner build image and threat model ([#27](https://github.com/compiler-explorer/ce-router/issues/27)) ([4f760ab](https://github.com/compiler-explorer/ce-router/commit/4f760abf7eb815a03374ff5aad66d392996ccfcf))
* wait longer for asynchronous requests ([#28](https://github.com/compiler-explorer/ce-router/issues/28)) ([ff7948b](https://github.com/compiler-explorer/ce-router/commit/ff7948bf45025ae72ebc9c8045b7da48a6e57475))

## [0.12.0](https://github.com/compiler-explorer/ce-router/compare/0.11.0...0.12.0) (2026-12-08)


### Features

* answer slow compiles asynchronously when asked with Prefer: respond-async ([#23](https://github.com/compiler-explorer/ce-router/issues/23)) ([6277a83](https://github.com/compiler-explorer/ce-router/commit/6277a834111eb94d8d435f5aade7c78a8c271ab5))
