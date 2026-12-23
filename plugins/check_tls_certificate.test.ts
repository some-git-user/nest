import {EventEmitter} from 'events';
import tls from 'tls';
import type {ConnectionOptions, TLSSocket} from 'tls';
import {
	calculateDaysRemaining,
	checkTlsCertificate,
	meta,
} from './check_tls_certificate';

type MockSocket = EventEmitter & {
	setTimeout: jest.Mock;
	destroy: jest.Mock;
	getPeerCertificate: jest.Mock;
	authorized: boolean;
	authorizationError?: string | Error;
	subject?: unknown;
	issuer?: unknown;
};

const createSocket = ({
	validTo = 'Jan 01 00:00:00 2028 GMT',
	authorized = true,
	authorizationError,
}: {
	validTo?: string;
	authorized?: boolean;
	authorizationError?: string | Error;
} = {}): MockSocket => {
	const socket = new EventEmitter() as MockSocket;
	socket.setTimeout = jest.fn();
	socket.destroy = jest.fn();
	socket.getPeerCertificate = jest.fn(() => ({
		valid_to: validTo,
		subject:
			socket.subject === undefined ? {CN: 'example.com'} : socket.subject,
		issuer: socket.issuer === undefined ? {CN: 'Test CA'} : socket.issuer,
	}));
	socket.authorized = authorized;
	socket.authorizationError = authorizationError;
	return socket;
};

const connectWith = (
	socket: MockSocket,
	action: 'secure' | 'error' | 'timeout' | 'none' = 'secure',
): jest.Mock =>
	jest.fn(() => {
		queueMicrotask(() => {
			if (action === 'secure') {
				socket.emit('secureConnect');
			} else if (action === 'error') {
				socket.emit('error', new Error('connection refused'));
			} else if (action === 'timeout') {
				socket.emit('timeout');
			}
		});
		return socket;
	}) as unknown as jest.Mock;

const NOW = new Date('2026-12-23T00:00:00.000Z');
const now = (): Date => NOW;

describe('check_tls_certificate', () => {
	test('uses the default TLS connection and current clock', async () => {
		const socket = createSocket();
		const connectSpy = jest.spyOn(tls, 'connect').mockImplementation(((
			_options: ConnectionOptions,
		) => {
			queueMicrotask(() => socket.emit('secureConnect'));
			return socket as unknown as TLSSocket;
		}) as typeof tls.connect);
		try {
			const result = await checkTlsCertificate({host: 'example.com'});
			expect(result.code).toBe(0);
			expect(connectSpy).toHaveBeenCalled();
		} finally {
			connectSpy.mockRestore();
		}
	});

	test('exposes usage and required host metadata', () => {
		expect(meta.usage.http).toContain('/plugins/check-tls-certificate');
		expect(meta.usage.shell).toContain(
			'./check_nest.sh check-tls-certificate host=',
		);
		expect(meta.params.find((param) => param.name === 'host')?.required).toBe(
			true,
		);
	});

	test('calculates whole days remaining with ceiling rounding', () => {
		expect(
			calculateDaysRemaining(
				new Date('2027-01-01T00:00:00.000Z'),
				new Date('2026-12-23T12:00:00.000Z'),
			),
		).toBe(9);
	});

	test('returns OK with expiry and validation performance data', async () => {
		const socket = createSocket();
		const connect = connectWith(socket);
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connect,
			now,
		);
		expect(result.code).toBe(0);
		expect(result.message).toContain(
			'example.com:443 certificate expires 2028-01-01T00:00:00.000Z (374 days remaining)',
		);
		expect(result.message).toContain('subject=example.com');
		expect(result.message).toContain('issuer=Test CA');
		expect(result.performanceData).toEqual([
			{
				label: 'tls_days_remaining',
				value: 374,
				uom: 'd',
				warn: '30:',
				crit: '7:',
			},
			{
				label: 'tls_expiry_unix',
				value: 1830297600,
				uom: 's',
			},
		]);
		expect(connect).toHaveBeenCalledWith(
			expect.objectContaining({
				host: 'example.com',
				port: 443,
				servername: 'example.com',
				rejectUnauthorized: false,
			}),
		);
		expect(socket.setTimeout).toHaveBeenCalledWith(10000);
		expect(socket.destroy).toHaveBeenCalled();
	});

	test('WARNING at the warning threshold', async () => {
		const socket = createSocket({validTo: 'Dec 23 00:00:00 2027 GMT'});
		const result = await checkTlsCertificate(
			{host: 'example.com', warn: 365, crit: 7},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(1);
		expect(result.message).toContain('365 days remaining');
	});

	test('CRITICAL at the critical threshold', async () => {
		const socket = createSocket({validTo: 'Dec 30 00:00:00 2026 GMT'});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(2);
		expect(result.message).toContain('7 days remaining');
	});

	test('CRITICAL for an expired certificate', async () => {
		const socket = createSocket({validTo: 'Dec 22 00:00:00 2026 GMT'});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(2);
		expect(result.message).toContain('expired 2026-12-22T00:00:00.000Z');
		expect(result.performanceData?.[0]?.value).toBe(-1);
	});

	test('WARNING for an untrusted certificate when verification is enabled', async () => {
		const socket = createSocket({
			authorized: false,
			authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
		});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(1);
		expect(result.message).toContain('validation=DEPTH_ZERO_SELF_SIGNED_CERT');
	});

	test('expiry-only mode ignores certificate validation', async () => {
		const socket = createSocket({
			authorized: false,
			authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
		});
		const result = await checkTlsCertificate(
			{host: 'example.com', verify: false},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(0);
		expect(result.message).not.toContain('validation=');
	});

	test('CRITICAL expiry takes precedence over validation WARNING', async () => {
		const socket = createSocket({
			validTo: 'Dec 22 00:00:00 2026 GMT',
			authorized: false,
			authorizationError: 'CERT_HAS_EXPIRED',
		});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(2);
	});

	test('supports custom port, timeout, and bracketed IPv6 host', async () => {
		const socket = createSocket();
		const connect = connectWith(socket);
		await checkTlsCertificate(
			{host: '[::1]', port: '5000', timeoutMs: '2000'},
			connect,
			now,
		);
		expect(connect).toHaveBeenCalledWith(
			expect.objectContaining({
				host: '::1',
				port: 5000,
				servername: undefined,
			}),
		);
		expect(socket.setTimeout).toHaveBeenCalledWith(2000);
	});

	test('accepts query-string boolean values', async () => {
		const socket = createSocket({
			authorized: false,
			authorizationError: 'self signed',
		});
		const result = await checkTlsCertificate(
			{host: 'example.com', verify: 'no'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(0);
		const affirmative = createSocket();
		await checkTlsCertificate(
			{host: 'example.com', verify: 'yes'},
			connectWith(affirmative),
			now,
		);
	});

	test('UNKNOWN when host is missing or is a URL', async () => {
		expect((await checkTlsCertificate({}, jest.fn(), now)).code).toBe(3);
		const result = await checkTlsCertificate(
			{host: 'https://example.com'},
			jest.fn(),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('not a URL');
		expect(
			(await checkTlsCertificate({host: 'bad!host'}, jest.fn(), now)).message,
		).toContain('valid hostname');
		expect(
			(await checkTlsCertificate({host: '[]'}, jest.fn(), now)).message,
		).toContain('not a URL');
	});

	test('UNKNOWN for invalid thresholds, port, timeout, and verify', async () => {
		const cases = [
			{host: 'example.com', warn: 'many'},
			{host: 'example.com', crit: 31, warn: 30},
			{host: 'example.com', port: 0},
			{host: 'example.com', timeoutMs: 10},
			{host: 'example.com', verify: 'perhaps'},
		];
		for (const params of cases) {
			expect((await checkTlsCertificate(params, jest.fn(), now)).code).toBe(3);
		}
	});

	test('UNKNOWN when the connection fails', async () => {
		const socket = createSocket();
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket, 'error'),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('connection refused');
	});

	test('reports non-Error connection failures', async () => {
		for (const failure of ['connection failed', {reason: 'failed'}]) {
			const socket = createSocket();
			const connect = jest.fn(() => {
				queueMicrotask(() => socket.emit('error', failure));
				return socket;
			}) as unknown as (options: tls.ConnectionOptions) => tls.TLSSocket;
			const result = await checkTlsCertificate(
				{host: 'example.com'},
				connect,
				now,
			);
			expect(result.code).toBe(3);
		}
	});

	test('UNKNOWN when the connection times out', async () => {
		const socket = createSocket();
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket, 'timeout'),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('timed out after 10000ms');
	});

	test('UNKNOWN when no certificate is provided', async () => {
		const socket = createSocket();
		socket.getPeerCertificate.mockReturnValue({});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('did not provide a certificate');
	});

	test('UNKNOWN when the socket closes before certificate inspection', async () => {
		const socket = createSocket();
		const connect = jest.fn(() => {
			queueMicrotask(() => socket.emit('close'));
			return socket;
		}) as unknown as (options: tls.ConnectionOptions) => tls.TLSSocket;
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connect,
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('closed before certificate');
	});

	test('UNKNOWN when certificate inspection throws', async () => {
		const socket = createSocket();
		socket.getPeerCertificate.mockImplementation(() => {
			throw new Error('certificate unavailable');
		});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('certificate unavailable');
	});

	test('UNKNOWN when the certificate expiry is invalid', async () => {
		const socket = createSocket({validTo: 'not a date'});
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('invalid certificate expiry date');
	});

	test('UNKNOWN when the current clock is invalid', async () => {
		const socket = createSocket();
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			() => new Date('invalid'),
		);
		expect(result.code).toBe(3);
	});

	test('omits missing certificate metadata and uses a validation fallback', async () => {
		const socket = createSocket({
			authorized: false,
			authorizationError: new Error('validation failed'),
		});
		socket.subject = 'example.com';
		socket.issuer = '';
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(socket),
			now,
		);
		expect(result.code).toBe(1);
		expect(result.message).toContain('subject=example.com');
		expect(result.message).not.toContain('issuer=');
		expect(result.message).toContain('validation=failed');

		const objectSocket = createSocket();
		objectSocket.subject = {CN: 'object.example'};
		objectSocket.issuer = {CN: ''};
		const objectResult = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(objectSocket),
			now,
		);
		expect(objectResult.message).toContain('subject=object.example');
		expect(objectResult.message).not.toContain('issuer=');

		const emptySocket = createSocket();
		emptySocket.subject = '';
		emptySocket.issuer = '';
		const emptyResult = await checkTlsCertificate(
			{host: 'example.com'},
			connectWith(emptySocket),
			now,
		);
		expect(emptyResult.message).not.toContain('subject=');
		expect(emptyResult.message).not.toContain('issuer=');
		expect(emptyResult.message).not.toContain('; ');
	});

	test('ignores duplicate socket events after completion', async () => {
		const socket = createSocket();
		const connect = jest.fn(() => {
			queueMicrotask(() => {
				socket.emit('secureConnect');
				socket.emit('error', new Error('late error'));
			});
			return socket;
		}) as unknown as (options: tls.ConnectionOptions) => tls.TLSSocket;
		const result = await checkTlsCertificate(
			{host: 'example.com'},
			connect,
			now,
		);
		expect(result.code).toBe(0);
	});
});
