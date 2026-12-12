import { ExportResult, ExportResultCode } from '@opentelemetry/core'
import { OTLPExporterError } from '@opentelemetry/otlp-exporter-base'
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import { SpanExporter } from '@opentelemetry/sdk-trace-base'
import { unwrap } from './wrap'
import { DEFAULT_OTLP_HEADERS } from './constants'

export type OTLPFetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface OTLPExporterConfig {
	url: string
	headers?: Record<string, string>
	fetch?: OTLPFetchFn
}

export class OTLPExporter implements SpanExporter {
	private headers: Record<string, string>
	private url: string
	private customFetch?: OTLPFetchFn
	constructor(config: OTLPExporterConfig) {
		this.url = config.url
		this.headers = Object.assign({}, DEFAULT_OTLP_HEADERS, config.headers)
		this.customFetch = config.fetch
	}

	export(items: any[], resultCallback: (result: ExportResult) => void): void {
		this._export(items)
			.then(() => {
				resultCallback({ code: ExportResultCode.SUCCESS })
			})
			.catch((error) => {
				resultCallback({ code: ExportResultCode.FAILED, error })
			})
	}

	private _export(items: any[]): Promise<unknown> {
		return new Promise<void>((resolve, reject) => {
			try {
				this.send(items, resolve, reject)
			} catch (e) {
				reject(e)
			}
		})
	}

	send(items: any[], onSuccess: () => void, onError: (error: OTLPExporterError) => void): void {
		const decoder = new TextDecoder()
		const exportMessage = JsonTraceSerializer.serializeRequest(items)

		const body = decoder.decode(exportMessage)
		const params: RequestInit = {
			method: 'POST',
			headers: this.headers,
			body,
		}

		const fetchFn = unwrap(this.customFetch ?? fetch)

		fetchFn(this.url, params)
			.then(async (response) => {
				if (response.ok) {
					onSuccess()
				} else {
					onError(new OTLPExporterError(`Exporter received a statusCode: ${response.status}`))
				}
				response.body?.cancel()
			})
			.catch((error) => {
				onError(
					new OTLPExporterError(
						`Exception during export: ${String(error)}`,
						(error as { code?: number } | null)?.code,
						(error as { stack?: string } | null)?.stack,
					),
				)
			})
	}

	async shutdown(): Promise<void> {}
}
