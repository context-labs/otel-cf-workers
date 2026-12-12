import { describe, it, expect, vi, afterEach } from 'vitest'
import { ExportResult, ExportResultCode } from '@opentelemetry/core'
import { OTLPExporterError } from '@opentelemetry/otlp-exporter-base'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BasicTracerProvider, ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { parseConfig } from '../../src/config'
import { DEFAULT_OTLP_HEADERS, SEVERITY_NUMBERS } from '../../src/constants'
import { OTLPExporter } from '../../src/exporter'
import { OTLPTransport } from '../../src/logs/transport'
import type { ReadableLogRecord } from '../../src/logs/types'
import { wrap } from '../../src/wrap'

function makeSpan(): ReadableSpan {
	const collected: ReadableSpan[] = []
	const provider = new BasicTracerProvider({
		resource: resourceFromAttributes({ 'service.name': 'test-service' }),
		spanProcessors: [
			{
				onStart: () => {},
				onEnd: (span) => {
					collected.push(span)
				},
				forceFlush: async () => {},
				shutdown: async () => {},
			},
		],
	})
	const span = provider.getTracer('test-tracer').startSpan('test-span')
	span.end()
	return collected[0]!
}

function makeLogRecord(): ReadableLogRecord {
	return {
		timeUnixNano: [1700000000, 0],
		observedTimeUnixNano: [1700000000, 500],
		severityNumber: SEVERITY_NUMBERS.INFO,
		severityText: 'INFO',
		body: 'hello world',
		attributes: { 'test.key': 'value' },
		traceId: '0123456789abcdef0123456789abcdef',
		spanId: '0123456789abcdef',
		traceFlags: 1,
		resource: resourceFromAttributes({ 'service.name': 'test-service' }),
		instrumentationScope: { name: 'test-logger', version: '1.0.0' },
		droppedAttributesCount: 0,
	}
}

function exportSpans(exporter: OTLPExporter, spans: ReadableSpan[]): Promise<ExportResult> {
	return new Promise((resolve) => {
		exporter.export(spans, resolve)
	})
}

function exportLogs(transport: OTLPTransport, logs: ReadableLogRecord[]): Promise<ExportResult> {
	return new Promise((resolve) => {
		transport.export(logs, resolve)
	})
}

describe('custom fetch injection', () => {
	const originalFetch = globalThis.fetch

	afterEach(() => {
		globalThis.fetch = originalFetch
		vi.restoreAllMocks()
	})

	describe('OTLPExporter', () => {
		it('uses unwrap(globalThis.fetch) by default when fetch is omitted', async () => {
			const rawFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const wrappedSpy = vi.fn()
			const wrappedGlobalFetch = wrap(rawFetch, {
				apply(target, thisArg, argArray) {
					wrappedSpy()
					return Reflect.apply(target, thisArg, argArray)
				},
			})
			globalThis.fetch = wrappedGlobalFetch as unknown as typeof fetch

			const exporter = new OTLPExporter({
				url: 'https://otlp.example.com/v1/traces',
				headers: { Authorization: 'Bearer secret-token' },
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(wrappedSpy).not.toHaveBeenCalled()
			expect(rawFetch).toHaveBeenCalledTimes(1)
			const [url, init] = rawFetch.mock.calls[0] as unknown as [string, RequestInit]
			expect(url).toBe('https://otlp.example.com/v1/traces')
			expect(init.method).toBe('POST')
			expect(init.headers).toEqual({
				...DEFAULT_OTLP_HEADERS,
				Authorization: 'Bearer secret-token',
			})
			const parsed = JSON.parse(String(init.body))
			expect(parsed.resourceSpans).toHaveLength(1)
		})

		it('uses custom fetch instead of global fetch and passes url, headers, and body', async () => {
			const globalSpy = vi.fn(async () => new Response(null, { status: 200 }))
			globalThis.fetch = globalSpy as unknown as typeof fetch

			const customFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const exporter = new OTLPExporter({
				url: 'https://otlp.internal/v1/traces',
				headers: { Authorization: 'Bearer custom-token', 'x-custom': '1' },
				fetch: customFetch,
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(globalSpy).not.toHaveBeenCalled()
			expect(customFetch).toHaveBeenCalledTimes(1)
			const [url, init] = customFetch.mock.calls[0] as unknown as [string, RequestInit]
			expect(url).toBe('https://otlp.internal/v1/traces')
			expect(init.method).toBe('POST')
			expect(init.headers).toEqual({
				...DEFAULT_OTLP_HEADERS,
				Authorization: 'Bearer custom-token',
				'x-custom': '1',
			})
			const parsed = JSON.parse(String(init.body))
			expect(parsed.resourceSpans[0].scopeSpans[0].spans[0].name).toBe('test-span')
		})

		it('unwraps a wrapped custom fetch before invoking it', async () => {
			const rawCustomFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const proxySpy = vi.fn()
			const wrappedCustomFetch = wrap(rawCustomFetch, {
				apply(target, thisArg, argArray) {
					proxySpy()
					return Reflect.apply(target, thisArg, argArray)
				},
			})

			const exporter = new OTLPExporter({
				url: 'https://otlp.internal/v1/traces',
				fetch: wrappedCustomFetch,
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(proxySpy).not.toHaveBeenCalled()
			expect(rawCustomFetch).toHaveBeenCalledTimes(1)
		})

		it('returns FAILED and cancels body on non-ok response from custom fetch', async () => {
			const cancel = vi.fn(async () => {})
			const customFetch = vi.fn(
				async () =>
					({
						ok: false,
						status: 503,
						body: { cancel },
					}) as unknown as Response,
			)

			const exporter = new OTLPExporter({
				url: 'https://otlp.internal/v1/traces',
				fetch: customFetch,
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error).toBeInstanceOf(OTLPExporterError)
			expect(result.error?.message).toContain('503')
			expect(cancel).toHaveBeenCalledTimes(1)
		})

		it('returns FAILED on abort or rejection from custom fetch', async () => {
			const abortError = new DOMException('The operation was aborted', 'AbortError')
			const customFetch = vi.fn(async () => {
				throw abortError
			})

			const exporter = new OTLPExporter({
				url: 'https://otlp.internal/v1/traces',
				fetch: customFetch,
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error).toBeInstanceOf(OTLPExporterError)
			expect(result.error?.message).toContain('AbortError')
		})

		it('returns FAILED when custom fetch throws synchronously', async () => {
			const customFetch = vi.fn(() => {
				throw new TypeError('binding unavailable')
			}) as unknown as typeof fetch

			const exporter = new OTLPExporter({
				url: 'https://otlp.internal/v1/traces',
				fetch: customFetch,
			})

			const result = await exportSpans(exporter, [makeSpan()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error?.message).toContain('binding unavailable')
		})

		it('forwards custom fetch through parseConfig exporter shorthand', async () => {
			const globalSpy = vi.fn(async () => new Response(null, { status: 200 }))
			globalThis.fetch = globalSpy as unknown as typeof fetch

			const customFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const resolved = parseConfig({
				service: { name: 'test-service' },
				trace: {
					exporter: {
						url: 'https://otlp.internal/v1/traces',
						headers: { Authorization: 'Bearer shorthand' },
						fetch: customFetch,
					},
				},
			})

			const processor = resolved.trace!.spanProcessors[0]!
			const provider = new BasicTracerProvider({
				resource: resourceFromAttributes({ 'service.name': 'test-service' }),
				spanProcessors: [processor],
			})
			const span = provider.getTracer('test-tracer').startSpan('shorthand-span')
			span.end()
			await processor.forceFlush()

			expect(globalSpy).not.toHaveBeenCalled()
			expect(customFetch).toHaveBeenCalledTimes(1)
			const [url] = customFetch.mock.calls[0] as unknown as [string, RequestInit]
			expect(url).toBe('https://otlp.internal/v1/traces')
		})
	})

	describe('OTLPTransport', () => {
		it('uses unwrap(globalThis.fetch) by default when fetch is omitted', async () => {
			const rawFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const wrappedSpy = vi.fn()
			const wrappedGlobalFetch = wrap(rawFetch, {
				apply(target, thisArg, argArray) {
					wrappedSpy()
					return Reflect.apply(target, thisArg, argArray)
				},
			})
			globalThis.fetch = wrappedGlobalFetch as unknown as typeof fetch

			const transport = new OTLPTransport({
				url: 'https://otlp.example.com/v1/logs',
				headers: { Authorization: 'Bearer log-token' },
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(wrappedSpy).not.toHaveBeenCalled()
			expect(rawFetch).toHaveBeenCalledTimes(1)
			const [url, init] = rawFetch.mock.calls[0] as unknown as [string, RequestInit]
			expect(url).toBe('https://otlp.example.com/v1/logs')
			expect(init.method).toBe('POST')
			expect(init.headers).toEqual({
				...DEFAULT_OTLP_HEADERS,
				Authorization: 'Bearer log-token',
			})
			const parsed = JSON.parse(String(init.body))
			expect(parsed.resourceLogs).toHaveLength(1)
		})

		it('uses custom fetch instead of global fetch and passes url, headers, and body', async () => {
			const globalSpy = vi.fn(async () => new Response(null, { status: 200 }))
			globalThis.fetch = globalSpy as unknown as typeof fetch

			const customFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const transport = new OTLPTransport({
				url: 'https://otlp.internal/v1/logs',
				headers: { Authorization: 'Bearer custom-log-token', 'x-custom': '2' },
				fetch: customFetch,
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(globalSpy).not.toHaveBeenCalled()
			expect(customFetch).toHaveBeenCalledTimes(1)
			const [url, init] = customFetch.mock.calls[0] as unknown as [string, RequestInit]
			expect(url).toBe('https://otlp.internal/v1/logs')
			expect(init.method).toBe('POST')
			expect(init.headers).toEqual({
				...DEFAULT_OTLP_HEADERS,
				Authorization: 'Bearer custom-log-token',
				'x-custom': '2',
			})
			const parsed = JSON.parse(String(init.body))
			expect(parsed.resourceLogs[0].scopeLogs[0].logRecords[0].body).toEqual({
				stringValue: 'hello world',
			})
		})

		it('unwraps a wrapped custom fetch before invoking it', async () => {
			const rawCustomFetch = vi.fn(async () => new Response(null, { status: 200 }))
			const proxySpy = vi.fn()
			const wrappedCustomFetch = wrap(rawCustomFetch, {
				apply(target, thisArg, argArray) {
					proxySpy()
					return Reflect.apply(target, thisArg, argArray)
				},
			})

			const transport = new OTLPTransport({
				url: 'https://otlp.internal/v1/logs',
				fetch: wrappedCustomFetch,
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.SUCCESS)
			expect(proxySpy).not.toHaveBeenCalled()
			expect(rawCustomFetch).toHaveBeenCalledTimes(1)
		})

		it('returns FAILED and cancels body on non-ok response from custom fetch', async () => {
			const cancel = vi.fn(async () => {})
			const customFetch = vi.fn(
				async () =>
					({
						ok: false,
						status: 502,
						body: { cancel },
					}) as unknown as Response,
			)

			const transport = new OTLPTransport({
				url: 'https://otlp.internal/v1/logs',
				fetch: customFetch,
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error).toBeInstanceOf(OTLPExporterError)
			expect(result.error?.message).toContain('502')
			expect(cancel).toHaveBeenCalledTimes(1)
		})

		it('returns FAILED on abort or rejection from custom fetch', async () => {
			const abortError = new DOMException('The operation was aborted', 'AbortError')
			const customFetch = vi.fn(async () => {
				throw abortError
			})

			const transport = new OTLPTransport({
				url: 'https://otlp.internal/v1/logs',
				fetch: customFetch,
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error).toBe(abortError)
		})

		it('returns FAILED when custom fetch throws synchronously', async () => {
			const customFetch = vi.fn(() => {
				throw new TypeError('tunnel closed')
			}) as unknown as typeof fetch

			const transport = new OTLPTransport({
				url: 'https://otlp.internal/v1/logs',
				fetch: customFetch,
			})

			const result = await exportLogs(transport, [makeLogRecord()])

			expect(result.code).toBe(ExportResultCode.FAILED)
			expect(result.error?.message).toContain('tunnel closed')
		})
	})
})
