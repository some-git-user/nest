import http from 'http';
import https from 'https';
import {performance} from 'perf_hooks';
import type {NagiosPerformanceData} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export type HttpServiceParams = {
	url?: string | number | boolean;
	expectedStatus?: string | number | boolean;
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	timeoutMs?: string | number | boolean;
	verifyTls?: string | number | boolean;
	bodyContains?: string | number | boolean;
};

export type HttpTransportResponse = {
	status: number;
	statusMessage: string;
	body: string;
	bodyBytes: number;
};

export type HttpTransport = (
	target: URL,
	options: {timeoutMs: number; verifyTls: boolean},
) => Promise<HttpTransportResponse>;

type HttpServiceConfig = {
	target: URL;
	expectedStatus: number;
	warn: number;
	crit: number;
	timeoutMs: number;
	verifyTls: boolean;
	bodyContains?: string;
};

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-http-service?url=<http-or-https-url>&expectedStatus=<status>&warn=<ms>&crit=<ms>&timeoutMs=<milliseconds>&verifyTls=<true|false>&bodyContains=<text>',
		shell:
			'./check_nest.sh check-http-service url=<http-or-https-url> [expectedStatus=200] [warn=1000] [crit=5000] [timeoutMs=10000] [verifyTls=true] [bodyContains=<text>]',
	},
	help: `<h1>check-http-service</h1>
<p>Checks an HTTP or HTTPS service at the application layer. It performs a GET
request, validates the HTTP status and optional response-body text, and measures
the time until the complete response body has been received.</p>

<p>This plugin deliberately does not inspect certificate expiry, issuer, or
hostname details. Use <code>check-tls-certificate</code> for certificate
monitoring. HTTPS certificate verification is enabled by default; a TLS failure
makes the service check CRITICAL without a separate certificate diagnosis.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>url</code></td><td>text</td><td>required</td><td>HTTP or HTTPS URL to request</td></tr>
    <tr><td><code>expectedStatus</code></td><td>number</td><td>200</td><td>Expected HTTP status code (100–599)</td></tr>
    <tr><td><code>warn</code></td><td>number</td><td>1000</td><td>WARNING when total response time reaches this many milliseconds</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>5000</td><td>CRITICAL when total response time reaches this many milliseconds</td></tr>
    <tr><td><code>timeoutMs</code></td><td>number</td><td>10000</td><td>Total request timeout in milliseconds (100–60000)</td></tr>
    <tr><td><code>verifyTls</code></td><td>boolean</td><td>true</td><td>Verify HTTPS certificates; set false only for a deliberate diagnostic exception</td></tr>
    <tr><td><code>bodyContains</code></td><td>text</td><td>&nbsp;</td><td>Optional literal text that must occur in the response body</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Expected status and body text received below <code>warn</code></li>
  <li><strong>WARNING</strong> – Response time is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – Unexpected status, missing body text, request/TLS failure, timeout, or response body larger than 1 MiB</li>
  <li><strong>UNKNOWN</strong> – URL or other parameters are invalid</li>
</ul>

<p>Redirects are not followed. URL credentials are not supported. Performance
data contains <code>http_response_ms</code>, <code>http_status</code>, and
<code>http_body_bytes</code> when a response was received.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-http-service?url=http://localhost:8080/health</code></pre>
<pre><code>GET /plugins/check-http-service?url=https://example.com&amp;bodyContains=Example&amp;warn=500&amp;crit=2000</code></pre>
<pre><code>./check_nest.sh check-http-service url=http://localhost:8080/health bodyContains=ok</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'url',
			label: 'Service URL',
			type: 'url',
			required: true,
			description: 'HTTP or HTTPS URL to request.',
		},
		{
			name: 'expectedStatus',
			label: 'Expected HTTP status',
			type: 'number',
			default: '200',
			description: 'Expected HTTP status code.',
		},
		{
			name: 'warn',
			label: 'Warning (ms)',
			type: 'number',
			default: '1000',
			description: 'WARNING when total response time reaches this value.',
		},
		{
			name: 'crit',
			label: 'Critical (ms)',
			type: 'number',
			default: '5000',
			description: 'CRITICAL when total response time reaches this value.',
		},
		{
			name: 'timeoutMs',
			label: 'Timeout (ms)',
			type: 'number',
			default: '10000',
			description: 'Total request timeout in milliseconds.',
		},
		{
			name: 'verifyTls',
			label: 'Verify TLS certificate',
			type: 'boolean',
			default: 'true',
			description:
				'Verify HTTPS certificates; certificate details are checked separately.',
		},
		{
			name: 'bodyContains',
			label: 'Required body text',
			type: 'text',
			description:
				'Optional literal text that must occur in the response body.',
		},
	],
};

const DEFAULT_EXPECTED_STATUS = 200;
const DEFAULT_WARN_MS = 1000;
const DEFAULT_CRIT_MS = 5000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BODY_BYTES = 1024 * 1024;

const scalarText = (value: unknown): string | undefined => {
	if (
		typeof value !== 'string' &&
		typeof value !== 'number' &&
		typeof value !== 'boolean'
	) {
		return undefined;
	}
	return String(value).trim();
};

const errorText = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === 'string') {
		return error;
	}
	if (typeof error === 'object' && error !== null) {
		const candidate = error as {code?: unknown; message?: unknown};
		if (typeof candidate.code === 'string') {
			return candidate.code;
		}
		if (typeof candidate.message === 'string') {
			return candidate.message;
		}
	}
	return 'unknown error';
};

const unknownResult = (message: string): PluginReturn => ({
	message: `UNKNOWN: ${message}`,
	code: NagiosReturnCodes.UNKNOWN,
	performanceData: [],
});

const criticalResult = (message: string): PluginReturn => ({
	message: `CRITICAL: ${message}`,
	code: NagiosReturnCodes.CRITICAL,
	performanceData: [],
});

const parseNumber = (
	value: string | number | boolean | undefined,
	defaultValue: number,
	name: string,
	min: number,
	max: number,
	integer = false,
): number => {
	const text = scalarText(value);
	if (text === undefined || text === '') {
		return defaultValue;
	}
	const parsed = Number(text);
	if (
		!Number.isFinite(parsed) ||
		parsed < min ||
		parsed > max ||
		(integer && !Number.isInteger(parsed))
	) {
		throw new Error(
			`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`,
		);
	}
	return parsed;
};

const parseBoolean = (
	value: string | number | boolean | undefined,
	defaultValue: boolean,
): boolean => {
	const text = scalarText(value);
	if (text === undefined || text === '') {
		return defaultValue;
	}
	if (typeof value === 'boolean') {
		return value;
	}
	const normalized = text.toLowerCase();
	if (['true', 'yes', '1'].includes(normalized)) {
		return true;
	}
	if (['false', 'no', '0'].includes(normalized)) {
		return false;
	}
	throw new Error('verifyTls must be true or false');
};

const parseConfig = (params: HttpServiceParams): HttpServiceConfig => {
	const rawUrl = scalarText(params.url);
	if (!rawUrl) {
		throw new Error('url is required');
	}
	let target: URL;
	try {
		target = new URL(rawUrl);
	} catch (error) {
		throw new Error(`url is invalid - ${errorText(error)}`);
	}
	if (target.protocol !== 'http:' && target.protocol !== 'https:') {
		throw new Error('url must use http:// or https://');
	}
	if (target.username || target.password) {
		throw new Error('url credentials are not supported');
	}
	target.hash = '';

	const expectedStatus = parseNumber(
		params.expectedStatus,
		DEFAULT_EXPECTED_STATUS,
		'expectedStatus',
		100,
		599,
		true,
	);
	const warn = parseNumber(
		params.warn,
		DEFAULT_WARN_MS,
		'warn',
		0,
		MAX_TIMEOUT_MS,
	);
	const crit = parseNumber(
		params.crit,
		DEFAULT_CRIT_MS,
		'crit',
		0,
		MAX_TIMEOUT_MS,
	);
	if (crit < warn) {
		throw new Error(`crit (${crit}) must not be below warn (${warn})`);
	}
	const timeoutMs = parseNumber(
		params.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		'timeoutMs',
		MIN_TIMEOUT_MS,
		MAX_TIMEOUT_MS,
		true,
	);
	const verifyTls = parseBoolean(params.verifyTls, true);
	const bodyContains = scalarText(params.bodyContains);
	return {
		target,
		expectedStatus,
		warn,
		crit,
		timeoutMs,
		verifyTls,
		bodyContains: bodyContains || undefined,
	};
};

/** Default transport using Node's core HTTP and HTTPS clients. */
export const httpServiceTransport: HttpTransport = (target, options) =>
	new Promise((resolve, reject) => {
		const transport = target.protocol === 'https:' ? https : http;
		let settled = false;
		const timer = setTimeout(() => {
			const error = new Error(
				`request timed out after ${options.timeoutMs} ms`,
			);
			request.destroy(error);
			finish({error});
		}, options.timeoutMs);

		const finish = (
			completion: {error: Error} | {response: HttpTransportResponse},
		): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if ('error' in completion) {
				reject(completion.error);
			} else {
				resolve(completion.response);
			}
		};

		const request = transport.request(
			{
				protocol: target.protocol,
				hostname: target.hostname,
				port: target.port || undefined,
				path: `${target.pathname}${target.search}`,
				method: 'GET',
				headers: {
					Accept: '*/*',
					'User-Agent': 'nest-check-http-service/1.0',
					Connection: 'close',
				},
				...(target.protocol === 'https:'
					? {rejectUnauthorized: options.verifyTls}
					: {}),
			},
			(response) => {
				const chunks: Buffer[] = [];
				let bodyBytes = 0;
				response.on('data', (chunk: Buffer | string) => {
					const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					bodyBytes += buffer.length;
					if (bodyBytes > MAX_RESPONSE_BODY_BYTES) {
						finish({
							error: new Error(
								`response body exceeds ${MAX_RESPONSE_BODY_BYTES} bytes`,
							),
						});
						request.destroy();
						return;
					}
					chunks.push(buffer);
				});
				response.on('end', () => {
					finish({
						response: {
							status: response.statusCode ?? 0,
							statusMessage: response.statusMessage ?? '',
							body: Buffer.concat(chunks).toString('utf8'),
							bodyBytes,
						},
					});
				});
				response.on('error', (error: unknown) =>
					finish({
						error: error instanceof Error ? error : new Error(errorText(error)),
					}),
				);
				response.on('aborted', () =>
					finish({
						error: new Error('response aborted before completion'),
					}),
				);
			},
		);

		request.on('error', (error: unknown) =>
			finish({
				error: error instanceof Error ? error : new Error(errorText(error)),
			}),
		);
		request.end();
	});

const statusText = (code: 0 | 1 | 2): string => {
	if (code === 2) {
		return 'CRITICAL';
	}
	if (code === 1) {
		return 'WARNING';
	}
	return 'OK';
};

export const checkHttpService = async (
	params: HttpServiceParams,
	transport: HttpTransport = httpServiceTransport,
	now: () => number = () => performance.now(),
): Promise<PluginReturn> => {
	let config: HttpServiceConfig;
	try {
		config = parseConfig(params);
	} catch (error) {
		return unknownResult(errorText(error));
	}

	const startedAt = now();
	let response: HttpTransportResponse;
	try {
		response = await transport(config.target, {
			timeoutMs: config.timeoutMs,
			verifyTls: config.verifyTls,
		});
	} catch (error) {
		return criticalResult(
			`request to ${config.target.toString()} failed - ${errorText(error)}`,
		);
	}
	const responseMs = Math.max(0, Math.round(now() - startedAt));
	const statusLine = `${response.status} ${response.statusMessage}`.trim();
	const bodyBytes = response.bodyBytes;
	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'http_response_ms',
			value: responseMs,
			uom: 'ms',
			warn: String(config.warn),
			crit: String(config.crit),
		},
		{label: 'http_status', value: response.status, uom: ''},
		{label: 'http_body_bytes', value: bodyBytes, uom: 'B'},
	];
	const result = (code: 0 | 1 | 2, detail: string): PluginReturn => ({
		message: `${statusText(code)}: ${config.target.toString()} returned HTTP ${statusLine} in ${responseMs} ms; ${detail}`,
		code,
		performanceData,
	});

	if (response.status !== config.expectedStatus) {
		return result(
			2,
			`expected HTTP ${config.expectedStatus}, received ${response.status}`,
		);
	}
	if (
		config.bodyContains !== undefined &&
		!response.body.includes(config.bodyContains)
	) {
		return result(
			2,
			`body does not contain ${JSON.stringify(config.bodyContains)}`,
		);
	}
	if (responseMs >= config.crit) {
		return result(2, 'response time reached the critical threshold');
	}
	if (responseMs >= config.warn) {
		return result(1, 'response time reached the warning threshold');
	}
	return result(0, 'status and response time are within limits');
};
