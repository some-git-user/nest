import {EventEmitter} from 'events';
import http from 'http';
import type {IncomingMessage} from 'http';
import https from 'https';
import {
	checkHttpService,
	httpServiceTransport,
	meta,
} from './check_http_service';
import type {
	HttpServiceParams,
	HttpTransport,
	HttpTransportResponse,
} from './check_http_service';

jest.mock('http');
jest.mock('https');

const response = (
	overrides: Partial<HttpTransportResponse> = {},
): HttpTransportResponse => ({
	status: 200,
	statusMessage: 'OK',
	body: 'healthy',
	bodyBytes: 7,
	...overrides,
});

const transportReturning = (
	result: unknown,
): jest.MockedFunction<HttpTransport> =>
	jest.fn(
		async (_target: URL, _options: {timeoutMs: number; verifyTls: boolean}) => {
			if (
				typeof result !== 'object' ||
				result === null ||
				!('status' in result)
			) {
				throw result;
			}
			return result as HttpTransportResponse;
		},
	);

const checkWithTime = async (
	params: HttpServiceParams,
	transport: HttpTransport,
	times: number[],
) => {
	const now = jest.fn(() => times.shift() ?? 0);
	return checkHttpService(params, transport, now);
};

type FakeRequest = EventEmitter & {
	destroy: jest.Mock;
	end: jest.Mock;
};

type FakeResponse = EventEmitter & {
	statusCode?: number;
	statusMessage?: string;
};

const makeRequest = (): FakeRequest => {
	const request = new EventEmitter() as FakeRequest;
	request.destroy = jest.fn((error?: Error) => {
		if (error) {
			request.emit('error', error);
		}
	});
	request.end = jest.fn();
	return request;
};

const makeResponse = (statusCode = 200, statusMessage = 'OK'): FakeResponse => {
	const response = new EventEmitter() as FakeResponse;
	response.statusCode = statusCode;
	response.statusMessage = statusMessage;
	return response;
};

const mockTransport = (
	request: FakeRequest,
	response?: FakeResponse,
	protocol: 'http' | 'https' = 'http',
): void => {
	const mockedRequest = jest.mocked(
		protocol === 'https' ? https.request : http.request,
	);
	mockedRequest.mockImplementation(((_options: unknown, callback?: unknown) => {
		if (response && typeof callback === 'function') {
			setImmediate(() => callback(response));
		}
		return request as unknown as ReturnType<typeof http.request>;
	}) as typeof http.request);
};

describe('check_http_service', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes HTTP and shell usage and required URL metadata', () => {
		expect(meta.usage.http).toContain('/plugins/check-http-service');
		expect(meta.usage.shell).toContain(
			'./check_nest.sh check-http-service url=',
		);
		expect(meta.params.find((param) => param.name === 'url')?.required).toBe(
			true,
		);
	});

	test('returns OK with status, body size, and response-time performance data', async () => {
		const transport = transportReturning(response());
		const result = await checkWithTime(
			{url: 'http://example.com/health?full=true#ignored'},
			transport,
			[10, 35],
		);
		expect(result).toEqual({
			message:
				'OK: http://example.com/health?full=true returned HTTP 200 OK in 25 ms; status and response time are within limits',
			code: 0,
			performanceData: [
				{
					label: 'http_response_ms',
					value: 25,
					uom: 'ms',
					warn: '1000',
					crit: '5000',
				},
				{label: 'http_status', value: 200, uom: ''},
				{label: 'http_body_bytes', value: 7, uom: 'B'},
			],
		});
		expect(transport).toHaveBeenCalledWith(
			new URL('http://example.com/health?full=true'),
			{timeoutMs: 10000, verifyTls: true},
		);
	});

	test('supports custom status, thresholds, timeout, and TLS verification', async () => {
		const transport = transportReturning(
			response({
				status: 204,
				statusMessage: 'No Content',
				body: '',
				bodyBytes: 0,
			}),
		);
		const result = await checkWithTime(
			{
				url: 'https://example.com/health',
				expectedStatus: '204',
				warn: '100',
				crit: '500',
				timeoutMs: '2000',
				verifyTls: 'false',
			},
			transport,
			[0, 100],
		);
		expect(result.code).toBe(1);
		expect(transport).toHaveBeenCalledWith(
			new URL('https://example.com/health'),
			{timeoutMs: 2000, verifyTls: false},
		);
		expect(result.performanceData?.[0]).toMatchObject({
			value: 100,
			warn: '100',
			crit: '500',
		});
	});

	test('accepts boolean TLS values and empty optional parameters', async () => {
		for (const [verifyTls, expected] of [
			[true, true],
			['yes', true],
			['1', true],
			['no', false],
			['0', false],
		] as const) {
			const transport = transportReturning(response());
			const result = await checkHttpService(
				{
					url: 'https://example.com',
					expectedStatus: '',
					warn: '',
					crit: '',
					timeoutMs: '',
					verifyTls,
					bodyContains: '',
				},
				transport,
			);
			expect(result.code).toBe(0);
			expect(transport).toHaveBeenCalledWith(expect.any(URL), {
				timeoutMs: 10000,
				verifyTls: expected,
			});
		}
	});

	test('uses inclusive warning and critical thresholds', async () => {
		const transport = transportReturning(response());
		expect(
			(
				await checkWithTime(
					{url: 'http://example.com', warn: 100, crit: 500},
					transport,
					[0, 100],
				)
			).code,
		).toBe(1);
		expect(
			(
				await checkWithTime(
					{url: 'http://example.com', warn: 100, crit: 500},
					transport,
					[0, 500],
				)
			).code,
		).toBe(2);
	});

	test('returns CRITICAL for an unexpected status', async () => {
		const result = await checkHttpService(
			{url: 'http://example.com', expectedStatus: 204},
			transportReturning(response({status: 503, statusMessage: 'Unavailable'})),
		);
		expect(result.code).toBe(2);
		expect(result.message).toContain('expected HTTP 204, received 503');
		expect(result.performanceData?.[1]?.value).toBe(503);
	});

	test('returns CRITICAL when required body text is missing', async () => {
		const result = await checkHttpService(
			{url: 'http://example.com', bodyContains: 'ready'},
			transportReturning(response({body: 'unavailable', bodyBytes: 11})),
		);
		expect(result.code).toBe(2);
		expect(result.message).toContain('body does not contain "ready"');
	});

	test('returns CRITICAL when the request fails', async () => {
		for (const [error, expected] of [
			[new Error('connection refused'), 'connection refused'],
			['connection refused', 'connection refused'],
			[{code: 'ECONNREFUSED'}, 'ECONNREFUSED'],
			[{message: 'connection refused'}, 'connection refused'],
			[{code: 1}, 'unknown error'],
			[null, 'unknown error'],
		] as const) {
			const result = await checkHttpService(
				{url: 'http://example.com'},
				transportReturning(error),
			);
			expect(result.code).toBe(2);
			expect(result.message).toContain(expected);
			expect(result.performanceData).toEqual([]);
		}
	});

	test('clamps a negative measured duration to zero', async () => {
		const result = await checkWithTime(
			{url: 'http://example.com'},
			transportReturning(response()),
			[100, 50],
		);
		expect(result.performanceData?.[0]?.value).toBe(0);
	});

	test('rejects missing, malformed, unsupported, and credential URLs', async () => {
		const transport = transportReturning(response());
		for (const url of [
			undefined,
			'',
			'not a url',
			'ftp://example.com/file',
			'http://user:password@example.com',
		]) {
			const result = await checkHttpService({url}, transport);
			expect(result.code).toBe(3);
		}
		expect(transport).not.toHaveBeenCalled();
	});

	test('rejects invalid status, thresholds, timeout, and TLS values', async () => {
		const cases: HttpServiceParams[] = [
			{url: 'http://example.com', expectedStatus: 99},
			{url: 'http://example.com', expectedStatus: 200.5},
			{url: 'http://example.com', warn: 'slow'},
			{url: 'http://example.com', crit: 60001},
			{url: 'http://example.com', warn: 500, crit: 100},
			{url: 'http://example.com', timeoutMs: 99},
			{url: 'http://example.com', timeoutMs: 100.5},
			{url: 'http://example.com', verifyTls: 'perhaps'},
		];
		for (const params of cases) {
			expect((await checkHttpService(params)).code).toBe(3);
		}
	});
});

describe('httpServiceTransport', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('performs an HTTP GET and combines response chunks', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming);
		const promise = httpServiceTransport(
			new URL('http://example.com/health?full=true'),
			{timeoutMs: 5000, verifyTls: true},
		);
		setImmediate(() => {
			incoming.emit('data', Buffer.from('heal'));
			incoming.emit('data', 'thy');
			incoming.emit('end');
		});
		await expect(promise).resolves.toEqual({
			status: 200,
			statusMessage: 'OK',
			body: 'healthy',
			bodyBytes: 7,
		});
		expect(http.request).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: 'http:',
				hostname: 'example.com',
				path: '/health?full=true',
				method: 'GET',
			}),
			expect.any(Function),
		);
	});

	test('uses HTTPS with certificate verification enabled by default', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming, 'https');
		const promise = httpServiceTransport(
			new URL('https://example.com:8443/health'),
			{timeoutMs: 5000, verifyTls: true},
		);
		setImmediate(() => incoming.emit('end'));
		await promise;
		expect(https.request).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: 'https:',
				hostname: 'example.com',
				port: '8443',
				rejectUnauthorized: true,
			}),
			expect.any(Function),
		);
	});

	test('passes disabled TLS verification to the HTTPS client', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming, 'https');
		const promise = httpServiceTransport(new URL('https://example.com'), {
			timeoutMs: 5000,
			verifyTls: false,
		});
		setImmediate(() => incoming.emit('end'));
		await promise;
		expect(https.request).toHaveBeenCalledWith(
			expect.objectContaining({rejectUnauthorized: false}),
			expect.any(Function),
		);
	});

	test('uses default status fields and preserves raw body byte counts', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		incoming.statusCode = undefined;
		incoming.statusMessage = undefined;
		mockTransport(request, incoming);
		const promise = httpServiceTransport(new URL('http://example.com'), {
			timeoutMs: 5000,
			verifyTls: true,
		});
		setImmediate(() => {
			incoming.emit('data', Buffer.from([0xc3, 0xa9]));
			incoming.emit('end');
		});
		await expect(promise).resolves.toMatchObject({
			status: 0,
			statusMessage: '',
			body: 'é',
			bodyBytes: 2,
		});
	});

	test('rejects when the response stream errors', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming);
		const promise = httpServiceTransport(new URL('http://example.com'), {
			timeoutMs: 5000,
			verifyTls: true,
		});
		setImmediate(() => incoming.emit('error', new Error('ECONNRESET')));
		await expect(promise).rejects.toThrow('ECONNRESET');
	});

	test('rejects when the response stream aborts', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming);
		const promise = httpServiceTransport(new URL('http://example.com'), {
			timeoutMs: 5000,
			verifyTls: true,
		});
		setImmediate(() => incoming.emit('aborted'));
		await expect(promise).rejects.toThrow('response aborted');
	});

	test('rejects non-Error response stream failures', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming);
		const promise = httpServiceTransport(new URL('http://example.com'), {
			timeoutMs: 5000,
			verifyTls: true,
		});
		setImmediate(() => incoming.emit('error', 'stream failed'));
		await expect(promise).rejects.toThrow('stream failed');
	});

	test('rejects on request errors and non-Error request failures', async () => {
		for (const error of [new Error('ECONNREFUSED'), 'request failed']) {
			const request = makeRequest();
			mockTransport(request);
			const promise = httpServiceTransport(new URL('http://example.com'), {
				timeoutMs: 5000,
				verifyTls: true,
			});
			setImmediate(() => request.emit('error', error));
			await expect(promise).rejects.toThrow(
				error instanceof Error ? 'ECONNREFUSED' : 'request failed',
			);
		}
	});

	test('times out and destroys the request', async () => {
		jest.useFakeTimers();
		try {
			const request = makeRequest();
			mockTransport(request);
			const promise = httpServiceTransport(new URL('http://example.com'), {
				timeoutMs: 1234,
				verifyTls: true,
			});
			const assertion = expect(promise).rejects.toThrow(
				'timed out after 1234 ms',
			);
			await jest.advanceTimersByTimeAsync(1234);
			await assertion;
			expect(request.destroy).toHaveBeenCalledWith(expect.any(Error));
		} finally {
			jest.useRealTimers();
		}
	});

	test('rejects responses larger than 1 MiB and ignores later events', async () => {
		const request = makeRequest();
		const incoming = makeResponse();
		mockTransport(request, incoming);
		const promise = httpServiceTransport(new URL('http://example.com'), {
			timeoutMs: 5000,
			verifyTls: true,
		});
		setImmediate(() => {
			incoming.emit('data', Buffer.alloc(1024 * 1024 + 1));
			incoming.emit('end');
			incoming.emit('error', new Error('late error'));
		});
		await expect(promise).rejects.toThrow(
			'response body exceeds 1048576 bytes',
		);
		expect(request.destroy).toHaveBeenCalled();
	});
});
