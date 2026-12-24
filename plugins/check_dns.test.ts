import dns from 'dns';
import {checkDns, formatDnsRecords, meta} from './check_dns';
import type {DnsResolver} from './check_dns';

const resolverReturning = (records: unknown): DnsResolver =>
	jest.fn().mockResolvedValue(records);

const checkWithTime = async (
	params: Parameters<typeof checkDns>[0],
	resolver: DnsResolver,
	times: number[],
) => {
	const now = jest.fn(() => times.shift() ?? 0);
	return checkDns(params, resolver, now);
};

describe('check_dns', () => {
	test('uses the system DNS resolver by default', async () => {
		const resolve = jest
			.spyOn(dns.promises, 'resolve')
			.mockResolvedValue(['192.0.2.1']);
		try {
			const result = await checkDns({host: 'example.com'});
			expect(result.code).toBe(0);
			expect(resolve).toHaveBeenCalledWith('example.com', 'A');
		} finally {
			resolve.mockRestore();
		}
	});

	test('exposes HTTP and shell usage and required host metadata', () => {
		expect(meta.usage.http).toContain('/plugins/check-dns');
		expect(meta.usage.shell).toContain('./check_nest.sh check-dns host=');
		expect(meta.params.find((param) => param.name === 'host')?.required).toBe(
			true,
		);
	});

	test('returns OK with records, response time, and performance data', async () => {
		const resolver = resolverReturning(['192.0.2.1', '192.0.2.2']);
		const result = await checkWithTime(
			{host: 'example.com'},
			resolver,
			[10, 35],
		);
		expect(result).toEqual({
			message: 'OK: example.com A 2 record(s) in 25 ms: 192.0.2.1, 192.0.2.2',
			code: 0,
			performanceData: [
				{
					label: 'dns_response_ms',
					value: 25,
					uom: 'ms',
					warn: '100',
					crit: '500',
				},
				{label: 'dns_records', value: 2, uom: ''},
			],
		});
		expect(resolver).toHaveBeenCalledWith('example.com', 'A');
	});

	test('supports record types, custom thresholds, and empty parameters', async () => {
		const resolver = resolverReturning(['mail.example.com']);
		const result = await checkWithTime(
			{
				host: ' example.com ',
				type: 'mx',
				warn: '',
				crit: '',
				timeoutMs: '',
			},
			resolver,
			[0, 100],
		);
		expect(result.code).toBe(1);
		expect(resolver).toHaveBeenCalledWith('example.com', 'MX');
		expect(result.performanceData?.[0]).toMatchObject({
			value: 100,
			warn: '100',
			crit: '500',
		});
	});

	test('uses inclusive warning and critical thresholds', async () => {
		const resolver = resolverReturning(['192.0.2.1']);
		expect(
			(
				await checkWithTime(
					{host: 'example.com', warn: 100, crit: 500},
					resolver,
					[0, 100],
				)
			).code,
		).toBe(1);
		expect(
			(
				await checkWithTime(
					{host: 'example.com', warn: 100, crit: 500},
					resolver,
					[0, 500],
				)
			).code,
		).toBe(2);
	});

	test('formats structured records and TXT string arrays', () => {
		expect(
			formatDnsRecords([
				{priority: 10, exchange: 'mail.example.com'},
				['v=spf1', '-all'],
				42,
			]),
		).toEqual([
			'{"priority":10,"exchange":"mail.example.com"}',
			'v=spf1 -all',
			'42',
		]);
	});

	test('limits message records and handles circular or nullish values', () => {
		const circular: {self?: unknown} = {};
		circular.self = circular;
		const records = Array.from({length: 21}, (_, index) => String(index));
		expect(formatDnsRecords(records)).toHaveLength(21);
		expect(formatDnsRecords(records).at(-1)).toBe('...');
		expect(formatDnsRecords([circular, null, undefined])).toEqual([
			'[object Object]',
			'null',
			'undefined',
		]);
		expect(formatDnsRecords([{toJSON: () => undefined}])).toEqual([
			'[object Object]',
		]);
	});

	test('returns UNKNOWN for resolution errors and non-Error values', async () => {
		const error = Object.assign(new Error('query failed'), {code: 'ENOTFOUND'});
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue(error),
				)
			).message,
		).toContain('query failed');
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue({code: 'ESERVFAIL'}),
				)
			).message,
		).toContain('ESERVFAIL');
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue({message: 'resolver failed'}),
				)
			).message,
		).toContain('resolver failed');
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue('failed'),
				)
			).message,
		).toContain('failed');
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue(null),
				)
			).message,
		).toContain('unknown error');
		expect(
			(
				await checkDns(
					{host: 'missing.example'},
					jest.fn().mockRejectedValue({code: 1}),
				)
			).message,
		).toContain('unknown error');
	});

	test('handles a resolver that throws before returning a promise', async () => {
		const result = await checkDns({host: 'example.com'}, () => {
			throw new Error('synchronous failure');
		});
		expect(result.code).toBe(3);
		expect(result.message).toContain('synchronous failure');
	});

	test('returns UNKNOWN when the lookup times out', async () => {
		jest.useFakeTimers();
		try {
			const pending = new Promise(() => undefined);
			const resultPromise = checkDns(
				{host: 'slow.example', timeoutMs: 100},
				() => pending,
			);
			await jest.advanceTimersByTimeAsync(100);
			const result = await resultPromise;
			expect(result.code).toBe(3);
			expect(result.message).toContain('timed out after 100 ms');
		} finally {
			jest.useRealTimers();
		}
	});

	test('returns UNKNOWN for empty arrays and nullish results', async () => {
		for (const records of [[], undefined, null]) {
			const result = await checkDns(
				{host: 'empty.example'},
				resolverReturning(records),
			);
			expect(result.code).toBe(3);
			expect(result.message).toContain('returned no records');
		}
	});

	test('wraps a single structured SOA result as one record', async () => {
		const soa = {nsname: 'ns.example.com', serial: 1};
		const result = await checkDns(
			{host: 'example.com', type: 'SOA'},
			resolverReturning(soa),
		);
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 record(s)');
		expect(result.performanceData?.[1]?.value).toBe(1);
	});

	test('rejects missing hosts and whitespace or control characters', async () => {
		const resolver = resolverReturning(['192.0.2.1']);
		for (const host of [undefined, '', 'bad host', 'bad\nhost']) {
			const result = await checkDns({host}, resolver);
			expect(result.code).toBe(3);
		}
		expect(resolver).not.toHaveBeenCalled();
	});

	test('rejects unsupported record types', async () => {
		const result = await checkDns(
			{host: 'example.com', type: 'INVALID'},
			resolverReturning([]),
		);
		expect(result.code).toBe(3);
		expect(result.message).toContain('type must be one of');
	});

	test('rejects invalid numbers and reversed thresholds', async () => {
		const result = await checkDns({
			host: 'example.com',
			warn: 'slow',
			crit: 50,
			timeoutMs: 99,
		});
		expect(result.code).toBe(3);
		expect(result.message).toContain('warn must be a number');
		expect(result.message).toContain('crit (50) must not be below warn');
		expect(result.message).toContain('timeoutMs must be a number');
		expect(
			(
				await checkDns({
					host: 'example.com',
					warn: 100,
					crit: 500001,
					timeoutMs: 60001,
				})
			).message,
		).toContain('between 0 and 60000');
	});

	test('clamps a negative measured duration to zero', async () => {
		const result = await checkWithTime(
			{host: 'example.com'},
			resolverReturning(['192.0.2.1']),
			[100, 50],
		);
		expect(result.performanceData?.[0]?.value).toBe(0);
	});
});
