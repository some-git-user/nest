import {execFileSync} from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import type {AddressInfo} from 'net';
import os from 'os';
import path from 'path';
import {coerceParams} from '../src/controllers/dynamic-routes/helpers';
import {NagiosReturnCodes} from '../src/types/nagios';
import {
	type PiholeListEntry,
	type PiholeRequest,
	type PiholeRequestOptions,
	type PiholeResponse,
	type PiholeUpstreamEntry,
	buildRequestTarget,
	checkPihole,
	evaluateLists,
	evaluateUpstreams,
	evaluateVersions,
	meta,
	normaliseBaseUrl,
	piholeRequest,
} from './check_pihole';

const ok = (json: unknown): PiholeResponse => ({status: 200, json});

const listEntry = (
	overrides: Partial<PiholeListEntry> = {},
): PiholeListEntry => ({
	id: 1,
	address: 'https://example.org/list.txt',
	enabled: true,
	number: 1000,
	status: 1,
	...overrides,
});

const upstream = (
	overrides: Partial<PiholeUpstreamEntry> = {},
): PiholeUpstreamEntry => ({
	ip: '1.1.1.1',
	name: '',
	port: 53,
	count: 500,
	statistics: {response: 0.02, variance: 0.001},
	...overrides,
});

/** FTL's synthetic `blocklist`/`cache` entries, which carry no timing data. */
const pseudoUpstream = (name: string): PiholeUpstreamEntry => ({
	ip: '',
	name,
	port: -1,
	count: 100,
	statistics: {response: 0, variance: 0},
});

const versionPayload = (
	component: string,
	local: string,
	remote: string,
): Record<string, unknown> => ({
	[component]: {local: {version: local}, remote: {version: remote}},
});

type Routes = Record<string, PiholeResponse | Error>;

/**
 * Transport double that routes by pathname.
 *
 * An unlisted path throws, so a test asserting that an endpoint is *not* called
 * (the message bodies, for example) fails loudly instead of passing silently.
 */
const makeRequest = (routes: Routes): jest.MockedFunction<PiholeRequest> =>
	jest.fn(
		async (
			url: string,
			_options: PiholeRequestOptions,
		): Promise<PiholeResponse> => {
			const path = new URL(url).pathname;
			const route = routes[path];
			if (route === undefined) {
				throw new Error(`unexpected request: ${url}`);
			}
			if (route instanceof Error) {
				throw route;
			}
			return route;
		},
	);

const healthyRoutes = (overrides: Routes = {}): Routes => ({
	'/api/auth': ok({session: {valid: true, sid: 'sid-1', csrf: 'csrf-1'}}),
	'/api/dns/blocking': ok({blocking: 'enabled'}),
	'/api/lists': ok({lists: [listEntry(), listEntry({id: 2, status: 2})]}),
	'/api/info/ftl': ok({
		ftl: {
			uptime: 3_600_000,
			database: {gravity: 386_212},
			clients: {active: 8, total: 12},
		},
	}),
	'/api/stats/upstreams': ok({
		upstreams: [upstream(), pseudoUpstream('blocklist')],
	}),
	'/api/stats/summary': ok({
		queries: {total: 1000, blocked: 300, percent_blocked: 30},
	}),
	'/api/info/version': ok({
		version: {
			...versionPayload('core', 'v6.7', 'v6.7'),
			...versionPayload('web', 'v6.6.2', 'v6.6.2'),
			...versionPayload('ftl', 'v6.9.1', 'v6.9.1'),
		},
	}),
	'/api/info/messages/count': ok({count: 0}),
	...overrides,
});

const baseParams = {baseUrl: 'http://pihole.example', apiKey: 'app-password'};

const check = async (routes: Routes, params = {}) =>
	await checkPihole({...baseParams, ...params}, makeRequest(routes));

type Call = {path: string; method: string; sid?: string};

/**
 * Transport double that also records how each path was called. Needed to assert
 * on the logout, which shares the `/api/auth` path with the login and is only
 * distinguishable by its method.
 */
const makeRecordingRequest = (routes: Routes) => {
	const calls: Call[] = [];
	const request = jest.fn(
		async (
			url: string,
			options: PiholeRequestOptions,
		): Promise<PiholeResponse> => {
			const path = new URL(url).pathname;
			const method = options.method ?? 'GET';
			calls.push({
				path,
				method,
				sid: options.headers?.['X-FTL-SID'],
			});
			// A `METHOD /path` key wins over a bare path, so the logout can be
			// made to fail while the login on the same path still succeeds.
			const route = routes[`${method} ${path}`] ?? routes[path];
			if (route === undefined) {
				throw new Error(`unexpected request: ${url}`);
			}
			if (route instanceof Error) {
				throw route;
			}
			return route;
		},
	);
	return {request, calls};
};

const checkRecording = async (routes: Routes, params = {}) => {
	const {request, calls} = makeRecordingRequest(routes);
	const result = await checkPihole({...baseParams, ...params}, request);
	return {result, calls};
};

const logoutCalls = (calls: Call[]) =>
	calls.filter((call) => call.path === '/api/auth' && call.method === 'DELETE');

describe('check_pihole meta', () => {
	test('exposes usage for both http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-pihole');
		expect(meta.usage.shell).toContain('./check_nest.sh check-pihole');
	});

	test('declares the params the loader needs', () => {
		const names = meta.params.map((param) => param.name);
		expect(names).toEqual(
			expect.arrayContaining([
				'baseUrl',
				'apiKey',
				'warningUpstreamMs',
				'criticalUpstreamMs',
				'warningUptimeSeconds',
			]),
		);
		expect(meta.params.find((param) => param.name === 'apiKey')?.type).toBe(
			'password',
		);
	});

	test('documents itself in html', () => {
		expect(meta.help).toContain('<h1>check-pihole</h1>');
	});
});

describe('normaliseBaseUrl', () => {
	test('accepts http and https origins', () => {
		expect(normaliseBaseUrl('http://192.168.111.70')).toBe(
			'http://192.168.111.70',
		);
		expect(normaliseBaseUrl('https://pihole.example/')).toBe(
			'https://pihole.example',
		);
	});

	test('keeps a reverse-proxy prefix and a port', () => {
		expect(normaliseBaseUrl('http://127.0.0.1:81')).toBe('http://127.0.0.1:81');
		expect(normaliseBaseUrl('https://gw.example/pihole/')).toBe(
			'https://gw.example/pihole',
		);
	});

	test('rejects non-URL and non-HTTP input', () => {
		expect(normaliseBaseUrl('not a url')).toBeUndefined();
		expect(normaliseBaseUrl('ftp://pihole.example')).toBeUndefined();
	});
});

describe('checkPihole argument validation', () => {
	test('returns UNKNOWN without baseUrl', async () => {
		const result = await checkPihole({apiKey: 'x'}, makeRequest({}));
		expect(result.code).toBe(NagiosReturnCodes.UNKNOWN);
		expect(result.message).toContain('Usage:');
	});

	test('returns UNKNOWN without apiKey', async () => {
		const result = await checkPihole({baseUrl: 'http://x'}, makeRequest({}));
		expect(result.code).toBe(NagiosReturnCodes.UNKNOWN);
	});

	test('returns UNKNOWN for an unparseable baseUrl', async () => {
		const result = await checkPihole(
			{baseUrl: 'gibberish', apiKey: 'x'},
			makeRequest({}),
		);
		expect(result.code).toBe(NagiosReturnCodes.UNKNOWN);
	});

	test('returns UNKNOWN when thresholds are inverted', async () => {
		const result = await check(
			{},
			{warningUpstreamMs: 500, criticalUpstreamMs: 100},
		);
		expect(result.code).toBe(NagiosReturnCodes.UNKNOWN);
		expect(result.message).toContain('criticalUpstreamMs');
	});
});

describe('checkPihole availability', () => {
	test('is CRITICAL when the API is unreachable', async () => {
		const result = await check({
			'/api/auth': new Error('connect ECONNREFUSED 127.0.0.1:80'),
		});
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('unreachable');
		expect(result.message).toContain('ECONNREFUSED');
	});

	test('is CRITICAL on an HTTP error from /auth', async () => {
		const result = await check({'/api/auth': {status: 500, json: undefined}});
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('HTTP 500');
	});

	test('is CRITICAL when the password is rejected', async () => {
		const result = await check({
			'/api/auth': ok({session: {valid: false, sid: null}}),
		});
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('authentication failed');
	});

	test('reports a 401 as a credential problem, not as unreachable', async () => {
		// FTL answers a wrong password with 401. Reporting that as a connection
		// failure would send the operator to check the network.
		const result = await check({'/api/auth': {status: 401, json: undefined}});
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('authentication failed');
		expect(result.message).not.toContain('unreachable');
	});

	test('is CRITICAL when a required endpoint fails', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': {status: 500, json: undefined},
				'/api/lists': {status: 401, json: undefined},
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('/api/info/ftl returned HTTP 500');
		expect(result.message).toContain('/api/lists returned HTTP 401');
	});
});

describe('checkPihole healthy instance', () => {
	test('reports OK with all metrics', async () => {
		const result = await check(healthyRoutes());
		expect(result.code).toBe(NagiosReturnCodes.OK);
		expect(result.message).toContain('OK: Pi-hole healthy');
		expect(result.message).toContain('blocking enabled');
		expect(result.message).toContain('gravity 386212');
	});

	test('emits performance data with thresholds', async () => {
		const result = await check(healthyRoutes());
		const byLabel = Object.fromEntries(
			(result.performanceData ?? []).map((entry) => [entry.label, entry]),
		);
		expect(byLabel.pihole_queries).toMatchObject({value: 1000, uom: 'c'});
		expect(byLabel.pihole_blocked).toMatchObject({value: 300, uom: 'c'});
		expect(byLabel.pihole_blocked_pct).toMatchObject({value: 30, uom: '%'});
		expect(byLabel.pihole_gravity).toMatchObject({value: 386_212});
		expect(byLabel.pihole_upstream_ms).toMatchObject({
			value: 20,
			uom: 'ms',
			warn: '150',
			crit: '500',
		});
		// `300:` is the Nagios range for "alert below 300". A bare `300` would
		// mean the opposite and fire on a healthy long-running FTL.
		expect(byLabel.pihole_uptime_s).toMatchObject({
			value: 3600,
			uom: 's',
			warn: '300:',
		});
		expect(byLabel.pihole_clients).toMatchObject({value: 8});
	});

	test('reports upstream as U when no real upstream exists', async () => {
		const result = await check(
			healthyRoutes({
				'/api/stats/upstreams': ok({
					upstreams: [pseudoUpstream('blocklist'), pseudoUpstream('cache')],
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
		const entry = (result.performanceData ?? []).find(
			(item) => item.label === 'pihole_upstream_ms',
		);
		expect(entry?.value).toBe('U');
	});

	test('authenticates subsequent requests with the session id header', async () => {
		const request = makeRequest(healthyRoutes());
		await checkPihole(baseParams, request);
		const authed = request.mock.calls.filter(
			([url]) => !new URL(url as string).pathname.endsWith('/api/auth'),
		);
		expect(authed.length).toBeGreaterThan(0);
		for (const [, options] of authed) {
			expect(options.headers).toMatchObject({'X-FTL-SID': 'sid-1'});
		}
	});

	test('does not fetch message bodies when there are none', async () => {
		const request = makeRequest(healthyRoutes());
		await checkPihole(baseParams, request);
		const paths = request.mock.calls.map(([url]) => new URL(url).pathname);
		expect(paths).not.toContain('/api/info/messages');
	});
});

describe('checkPihole blocking status', () => {
	test.each([
		['disabled', NagiosReturnCodes.CRITICAL],
		['failed', NagiosReturnCodes.CRITICAL],
		['unknown', NagiosReturnCodes.CRITICAL],
	])('is CRITICAL when blocking is %s', async (blocking, code) => {
		const result = await check(
			healthyRoutes({'/api/dns/blocking': ok({blocking})}),
		);
		expect(result.code).toBe(code);
		expect(result.message).toContain(`DNS blocking ${blocking}`);
	});
});

describe('evaluateLists', () => {
	test('treats downloaded and unchanged as healthy', () => {
		expect(
			evaluateLists([listEntry({status: 1}), listEntry({id: 2, status: 2})]),
		).toMatchObject({code: NagiosReturnCodes.OK, failedCount: 0});
	});

	test('ignores disabled lists', () => {
		expect(
			evaluateLists([listEntry({enabled: false, status: 4})]),
		).toMatchObject({code: NagiosReturnCodes.OK, failedCount: 0});
	});

	test('warns on a stale copy', () => {
		expect(evaluateLists([listEntry({status: 3})])).toMatchObject({
			code: NagiosReturnCodes.WARNING,
			failedCount: 1,
		});
	});

	test('is CRITICAL when a list has no local copy', () => {
		expect(evaluateLists([listEntry({status: 4})])).toMatchObject({
			code: NagiosReturnCodes.CRITICAL,
		});
	});

	test('is UNKNOWN for a status it does not recognise', () => {
		expect(evaluateLists([listEntry({status: 0})])).toMatchObject({
			code: NagiosReturnCodes.UNKNOWN,
		});
	});

	test('critical beats warning across lists', () => {
		const result = evaluateLists([
			listEntry({id: 1, status: 4}),
			listEntry({id: 2, status: 3}),
		]);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.failedCount).toBe(2);
		expect(result.details.join(' ')).toContain('list 1');
		expect(result.details.join(' ')).toContain('unavailable, no local copy');
	});
});

describe('checkPihole gravity', () => {
	test('is CRITICAL when the gravity database is empty', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': ok({ftl: {uptime: 3_600_000, database: {gravity: 0}}}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('gravity database is empty');
	});

	test('names a local-only resolver in the OK message', async () => {
		const result = await check(
			healthyRoutes({
				'/api/stats/upstreams': ok({upstreams: [pseudoUpstream('cache')]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
		expect(result.message).toContain('no upstream servers in use');
	});

	test('reports gravity as U when the field is absent', async () => {
		// A missing field is unknown, not a real drop to zero: graphing it as 0
		// would look like the most severe failure possible.
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': ok({ftl: {uptime: 3_600_000, database: {}}}),
			}),
		);
		const entry = (result.performanceData ?? []).find(
			(item) => item.label === 'pihole_gravity',
		);
		expect(entry?.value).toBe('U');
		expect(result.message).toContain('gravity unknown');
	});
});

describe('evaluateUpstreams', () => {
	test('converts FTL seconds to milliseconds', () => {
		const result = evaluateUpstreams(
			[upstream({statistics: {response: 0.2}})],
			150,
			500,
		);
		expect(result.worstMs).toBeCloseTo(200);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
	});

	test('ignores pseudo-upstreams', () => {
		const result = evaluateUpstreams(
			[upstream({statistics: {response: 0.01}}), pseudoUpstream('cache')],
			150,
			500,
		);
		expect(result.worstMs).toBeCloseTo(10);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('grades against the slowest upstream', () => {
		const result = evaluateUpstreams(
			[
				upstream({ip: '1.1.1.1', statistics: {response: 0.01}}),
				upstream({ip: '8.8.8.8', name: 'google', statistics: {response: 0.6}}),
			],
			150,
			500,
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.worstName).toBe('google');
	});

	test('keeps the first upstream when a later one is faster', () => {
		const result = evaluateUpstreams(
			[
				upstream({ip: '1.1.1.1', name: 'fast', statistics: {response: 0.4}}),
				upstream({ip: '8.8.8.8', name: 'slower', statistics: {response: 0.05}}),
			],
			150,
			500,
		);
		expect(result.worstName).toBe('fast');
		expect(result.worstMs).toBeCloseTo(400);
	});

	test('falls back to the ip when no name is set', () => {
		const result = evaluateUpstreams(
			[upstream({ip: '9.9.9.9', name: '', statistics: {response: 0.9}})],
			150,
			500,
		);
		expect(result.worstName).toBe('9.9.9.9');
	});

	test('is OK at exactly the thresholds', () => {
		const result = evaluateUpstreams(
			[upstream({statistics: {response: 0.15}})],
			150,
			500,
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('tolerates a missing statistics block', () => {
		const entry = {...upstream(), statistics: undefined};
		expect(evaluateUpstreams([entry], 150, 500).code).toBe(
			NagiosReturnCodes.OK,
		);
	});
});

describe('checkPihole upstream thresholds', () => {
	test('warns when the slowest upstream is above the warning threshold', async () => {
		const result = await check(
			healthyRoutes({
				'/api/stats/upstreams': ok({
					upstreams: [upstream({statistics: {response: 0.2}})],
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('slowest upstream 1.1.1.1 200ms');
	});

	test('is critical when the slowest upstream is above the critical threshold', async () => {
		const result = await check(
			healthyRoutes({
				'/api/stats/upstreams': ok({
					upstreams: [upstream({statistics: {response: 1.2}})],
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('slowest upstream 1.1.1.1 1200ms');
	});

	test('treats a missing upstream array as no upstreams', async () => {
		const result = await check(healthyRoutes({'/api/stats/upstreams': ok({})}));
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('treats a missing lists array as no lists', async () => {
		const result = await check(healthyRoutes({'/api/lists': ok({})}));
		expect(result.code).toBe(NagiosReturnCodes.OK);
		expect(result.message).toContain('0 list(s)');
	});
});

describe('checkPihole malformed payloads', () => {
	test('is CRITICAL when a proxy answers 200 with HTML', async () => {
		// piholeRequest turns an unparseable body into `json: undefined` while
		// keeping the 2xx status, so this must not throw out of the plugin.
		const result = await check(
			healthyRoutes({'/api/auth': {status: 200, json: undefined}}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('no JSON object');
	});

	test('is CRITICAL when a 2xx body is null', async () => {
		const result = await check(
			healthyRoutes({'/api/auth': {status: 200, json: null}}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('no JSON object');
	});

	test('survives lists and upstreams that are not arrays', async () => {
		const result = await check(
			healthyRoutes({
				'/api/lists': ok({lists: 'not-an-array'}),
				'/api/stats/upstreams': ok({upstreams: 'not-an-array'}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('survives array entries that are not objects', async () => {
		const result = await check(
			healthyRoutes({
				'/api/lists': ok({lists: [null, 'x', listEntry({status: 4})]}),
				'/api/stats/upstreams': ok({upstreams: [null, 3, upstream()]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('list 1 unavailable');
	});

	test('survives a messages array of non-objects', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 1}),
				'/api/info/messages': ok({messages: 'oops'}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('1 message(s), text unavailable');
	});

	test('sends an all-digit password verbatim', async () => {
		// The loader's coerceParams turns a numeric-looking string into a Number,
		// so a PIN-style password arrives as a number and would be serialised as
		// a JSON number rather than the string FTL expects.
		const coerced = coerceParams({apiKey: '80431'}).apiKey;
		expect(typeof coerced).toBe('number');

		const request = makeRequest(healthyRoutes());
		await checkPihole(
			{baseUrl: 'http://x', apiKey: coerced as unknown as string},
			request,
		);
		const authCall = request.mock.calls.find(([url]) =>
			(url as string).endsWith('/api/auth'),
		);
		expect(authCall?.[1].body).toBe('{"password":"80431"}');
	});

	test('never passes a zero timeout to the transport', async () => {
		// Node reads a socket timeout of 0 as "no timeout".
		const request = makeRequest(healthyRoutes());
		await checkPihole({...baseParams, timeoutMs: 0}, request);
		for (const [, options] of request.mock.calls) {
			expect(options.timeoutMs).toBeGreaterThanOrEqual(1000);
		}
	});

	test('reports blocking as unknown when the field is absent', async () => {
		const result = await check(healthyRoutes({'/api/dns/blocking': ok({})}));
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('DNS blocking unknown');
	});

	test('does not crash when ftl and queries blocks are absent', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': ok({}),
				'/api/stats/summary': ok({}),
			}),
		);
		// No uptime means 0 s, which is below the threshold by design.
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		const byLabel = Object.fromEntries(
			(result.performanceData ?? []).map((entry) => [entry.label, entry]),
		);
		expect(byLabel.pihole_queries?.value).toBe(0);
		expect(byLabel.pihole_clients?.value).toBe(0);
	});

	test('labels an unrecognised list status with its number', async () => {
		const result = await check(
			healthyRoutes({
				'/api/lists': ok({lists: [listEntry({id: 7, status: 99})]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.UNKNOWN);
		expect(result.message).toContain('list 7 status 99');
	});

	test('reports a message without type or text', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 1}),
				'/api/info/messages': ok({messages: [{}]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('MESSAGE:');
	});

	test('reports a message list that is absent despite a positive count', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 1}),
				'/api/info/messages': ok({}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('1 message(s), text unavailable');
	});

	test('uses the real transport when none is injected', async () => {
		// Nothing listens on port 1, so this proves the default argument wires up
		// piholeRequest and that a socket error becomes CRITICAL rather than a
		// rejection escaping the plugin.
		const result = await checkPihole({
			baseUrl: 'http://127.0.0.1:1',
			apiKey: 'secret',
			timeoutMs: 500,
		});
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('unreachable');
	});

	test('reports a non-Error thrown by the transport', async () => {
		const request = jest
			.fn()
			.mockRejectedValue(
				'socket hang up',
			) as unknown as jest.MockedFunction<PiholeRequest>;
		const result = await checkPihole(baseParams, request);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('socket hang up');
	});
});

describe('checkPihole uptime', () => {
	test('warns below the threshold', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': ok({
					ftl: {uptime: 120_000, database: {gravity: 1000}},
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('FTL uptime 120s below 300s');
	});

	test('treats the uptime field as milliseconds, not seconds', async () => {
		// 300 s expressed in ms must be OK at a 300 s threshold. Reading the
		// field as seconds would make this 0.3 s and raise a WARNING.
		const result = await check(
			healthyRoutes({
				'/api/info/ftl': ok({
					ftl: {uptime: 300_000, database: {gravity: 1000}},
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('honours a custom threshold', async () => {
		const result = await check(healthyRoutes(), {warningUptimeSeconds: 7200});
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
	});
});

describe('evaluateVersions', () => {
	test('is OK when local matches remote', () => {
		expect(
			evaluateVersions({version: versionPayload('core', 'v6.7', 'v6.7')}),
		).toMatchObject({code: NagiosReturnCodes.OK, outdated: []});
	});

	test('warns on drift', () => {
		const result = evaluateVersions({
			version: versionPayload('ftl', 'v6.9.1', 'v6.10'),
		});
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.outdated).toEqual(['ftl v6.9.1 (latest v6.10)']);
	});

	test('detects docker image drift', () => {
		const result = evaluateVersions({
			version: versionPayload('docker', '2026.06.0', '2026.12.0'),
		});
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.outdated).toEqual(['docker 2026.06.0 (latest 2026.12.0)']);
	});

	test('ignores components without a remote version', () => {
		expect(
			evaluateVersions({
				version: {core: {local: {version: 'custom'}, remote: null}},
			}),
		).toMatchObject({code: NagiosReturnCodes.OK});
	});

	test('ignores a malformed payload', () => {
		expect(evaluateVersions(undefined)).toMatchObject({
			code: NagiosReturnCodes.OK,
			outdated: [],
		});
		expect(evaluateVersions({version: 'nope'})).toMatchObject({
			code: NagiosReturnCodes.OK,
		});
	});
});

describe('checkPihole version drift', () => {
	test('warns when an update is available', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/version': ok({
					version: versionPayload('core', 'v6.7', 'v6.8'),
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain(
			'update available: core v6.7 (latest v6.8)',
		);
	});

	test('can be silenced', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/version': ok({
					version: versionPayload('core', 'v6.7', 'v6.8'),
				}),
			}),
			{skipVersionCheck: true},
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});

	test('does not fail the check when the version endpoint errors', async () => {
		const result = await check(
			healthyRoutes({'/api/info/version': {status: 500, json: undefined}}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
	});
});

describe('checkPihole messages', () => {
	test('warns with the message text', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 2}),
				'/api/info/messages': ok({
					messages: [
						{id: 1, type: 'LIST', plain: 'list X was inaccessible'},
						{id: 2, type: 'DISK', plain: 'file system is getting full'},
					],
				}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('LIST: list X was inaccessible');
		expect(result.message).toContain('DISK: file system is getting full');
	});

	test('still warns when the message bodies cannot be fetched', async () => {
		const result = await check(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 3}),
				'/api/info/messages': {status: 500, json: undefined},
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.WARNING);
		expect(result.message).toContain('3 message(s), text unavailable');
	});
});

describe('checkPihole severity aggregation', () => {
	test('critical outranks warning', async () => {
		const result = await check(
			healthyRoutes({
				'/api/dns/blocking': ok({blocking: 'disabled'}),
				'/api/lists': ok({lists: [listEntry({status: 3})]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(result.message).toContain('DNS blocking disabled');
		expect(result.message).toContain('list 1 unavailable, using stale copy');
	});

	test('unknown does not outrank critical', async () => {
		// Nagios codes are not monotonic: UNKNOWN is 3 and CRITICAL is 2, so a
		// naive maximum would report UNKNOWN. The two codes must come from
		// *different* checks; evaluateLists collapses its own statuses before
		// aggregation, so a single list cannot exercise the ranking.
		const result = await check(
			healthyRoutes({
				'/api/dns/blocking': ok({blocking: 'disabled'}),
				'/api/lists': ok({lists: [listEntry({id: 1, status: 0})]}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
	});

	test('critical still wins when it arrives after unknown', async () => {
		// Same ranking, opposite arrival order, to pin down the reduce.
		const result = await check(
			healthyRoutes({
				'/api/lists': ok({lists: [listEntry({id: 1, status: 0})]}),
				'/api/info/ftl': ok({ftl: {uptime: 3_600_000, database: {gravity: 0}}}),
			}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
	});

	test('reports the label matching the code', async () => {
		const warning = await check(
			healthyRoutes({'/api/lists': ok({lists: [listEntry({status: 3})]})}),
		);
		expect(warning.message).toMatch(/^WARNING: Pi-hole problem/);
		const unknown = await check(
			healthyRoutes({'/api/lists': ok({lists: [listEntry({status: 0})]})}),
		);
		expect(unknown.message).toMatch(/^UNKNOWN: Pi-hole problem/);
	});
});

describe('buildRequestTarget', () => {
	test('defaults to port 80 for http and 443 for https', () => {
		expect(buildRequestTarget('http://192.168.111.70/api/auth')).toEqual({
			hostname: '192.168.111.70',
			port: 80,
			path: '/api/auth',
			isHttps: false,
		});
		expect(buildRequestTarget('https://pihole.example/api/auth')).toEqual({
			hostname: 'pihole.example',
			port: 443,
			path: '/api/auth',
			isHttps: true,
		});
	});

	test('honours an explicit port and any query string', () => {
		expect(buildRequestTarget('http://127.0.0.1:81/api/lists?foo=1')).toEqual({
			hostname: '127.0.0.1',
			port: 81,
			path: '/api/lists?foo=1',
			isHttps: false,
		});
		expect(buildRequestTarget('https://gw.example:8443/api/auth').port).toBe(
			8443,
		);
	});
});

describe('piholeRequest', () => {
	let server: http.Server;
	let baseUrl = '';
	type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
	const handlers = new Map<string, Handler>();

	beforeAll(async () => {
		server = http.createServer((req, res) => {
			const path = req.url ?? '';
			const handler = handlers.get(path.split('?')[0]);
			if (!handler) {
				res.writeHead(404, {'Content-Type': 'application/json'});
				res.end('{"error":"not found"}');
				return;
			}
			handler(req, res);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		const address = server.address() as AddressInfo;
		baseUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	beforeEach(() => {
		handlers.clear();
	});

	test('parses a JSON body', async () => {
		handlers.set('/api/ping', (_req, res) => {
			res.writeHead(200, {'Content-Type': 'application/json'});
			res.end('{"pong":true}');
		});
		const response = await piholeRequest(`${baseUrl}/api/ping`, {
			timeoutMs: 2000,
		});
		expect(response).toEqual({status: 200, json: {pong: true}});
	});

	test('returns the status without json for a non-JSON body', async () => {
		handlers.set('/api/html', (_req, res) => {
			res.writeHead(502, {'Content-Type': 'text/html'});
			res.end('<html>bad gateway</html>');
		});
		const response = await piholeRequest(`${baseUrl}/api/html`, {
			timeoutMs: 2000,
		});
		expect(response).toEqual({status: 502, json: undefined});
	});

	test('returns the status with no body for an empty response', async () => {
		handlers.set('/api/empty', (_req, res) => {
			res.writeHead(204);
			res.end();
		});
		const response = await piholeRequest(`${baseUrl}/api/empty`, {
			timeoutMs: 2000,
		});
		expect(response).toEqual({status: 204, json: undefined});
	});

	test('keeps an explicit Content-Type header', async () => {
		let contentType: string | undefined;
		handlers.set('/api/typed', (req, res) => {
			contentType = req.headers['content-type'];
			res.writeHead(200, {'Content-Type': 'application/json'});
			res.end('{}');
		});
		await piholeRequest(`${baseUrl}/api/typed`, {
			method: 'POST',
			body: '{}',
			headers: {'Content-Type': 'application/json;charset=utf-8'},
			timeoutMs: 2000,
		});
		expect(contentType).toBe('application/json;charset=utf-8');
	});

	test('sends method, body and headers', async () => {
		let seen: {method?: string; body?: string; contentType?: string} = {};
		handlers.set('/api/auth', (req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => {
				seen = {
					method: req.method,
					body: Buffer.concat(chunks).toString('utf8'),
					contentType: req.headers['content-type'],
				};
				res.writeHead(200, {'Content-Type': 'application/json'});
				res.end('{"session":{"valid":true}}');
			});
		});
		await piholeRequest(`${baseUrl}/api/auth`, {
			method: 'POST',
			body: '{"password":"secret"}',
			headers: {},
			timeoutMs: 2000,
		});
		expect(seen).toEqual({
			method: 'POST',
			body: '{"password":"secret"}',
			contentType: 'application/json',
		});
	});

	test('rejects when the server never answers', async () => {
		handlers.set('/api/hang', (_req, _res) => {
			// deliberately never calls res.end()
		});
		await expect(
			piholeRequest(`${baseUrl}/api/hang`, {timeoutMs: 60}),
		).rejects.toThrow(/timed out/);
	});

	test('rejects when the server trickles the body forever', async () => {
		// `timeout` on http.request is a socket *idle* timeout, and every chunk
		// re-arms it. Without a separate deadline this request never settles,
		// which for a monitoring check is worse than failing.
		handlers.set('/api/trickle', (_req, res) => {
			res.writeHead(200, {'Content-Type': 'application/json'});
			const timer = setInterval(() => res.write(' '), 20);
			res.on('close', () => clearInterval(timer));
		});
		const start = Date.now();
		await expect(
			piholeRequest(`${baseUrl}/api/trickle`, {timeoutMs: 150}),
		).rejects.toThrow(/timed out/);
		expect(Date.now() - start).toBeLessThan(1500);
	});

	test('rejects when nothing is listening', async () => {
		await expect(
			piholeRequest('http://127.0.0.1:1/api/auth', {timeoutMs: 500}),
		).rejects.toThrow();
	});
});

describe('piholeRequest over https', () => {
	let server: https.Server | undefined;
	let baseUrl = '';
	let temporaryDirectory: string | undefined;

	// Generate the certificate locally: certs/ is gitignored and is not present
	// on CI runners. The test must not depend on developer machine files.
	beforeAll(async () => {
		temporaryDirectory = fs.mkdtempSync(
			path.join(os.tmpdir(), 'nest-pihole-tls-'),
		);
		const keyPath = path.join(temporaryDirectory, 'key.pem');
		const certPath = path.join(temporaryDirectory, 'cert.pem');
		execFileSync(
			'openssl',
			[
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-days',
				'1',
				'-subj',
				'/CN=localhost',
				'-keyout',
				keyPath,
				'-out',
				certPath,
			],
			{stdio: 'ignore'},
		);
		server = https.createServer(
			{
				key: fs.readFileSync(keyPath),
				cert: fs.readFileSync(certPath),
			},
			(_req, res) => {
				res.writeHead(200, {'Content-Type': 'application/json'});
				res.end('{"blocking":"enabled"}');
			},
		);
		await new Promise<void>((resolve) =>
			server?.listen(0, '127.0.0.1', resolve),
		);
		const address = server.address() as AddressInfo;
		baseUrl = `https://127.0.0.1:${address.port}`;
	});

	afterAll(async () => {
		if (server) {
			await new Promise<void>((resolve) => server?.close(() => resolve()));
		}
		if (temporaryDirectory) {
			fs.rmSync(temporaryDirectory, {recursive: true, force: true});
		}
	});

	test('accepts a self-signed certificate', async () => {
		const response = await piholeRequest(`${baseUrl}/api/dns/blocking`, {
			timeoutMs: 5000,
		});
		expect(response).toEqual({status: 200, json: {blocking: 'enabled'}});
	});
});

describe('check_pihole session release', () => {
	// FTL caps concurrent API sessions (webserver.api.max_sessions, default 16)
	// and keeps one for 30 minutes. A check that never logs out therefore leaks
	// a seat every run and eventually fails with `api_seats_exceeded`.
	test('logs out after a successful check', async () => {
		const {result, calls} = await checkRecording(healthyRoutes());
		expect(result.code).toBe(NagiosReturnCodes.OK);
		const logout = logoutCalls(calls);
		expect(logout).toHaveLength(1);
		expect(logout[0].sid).toBe('sid-1');
	});

	test('logs out after a failing check', async () => {
		const {result, calls} = await checkRecording(
			healthyRoutes({'/api/dns/blocking': ok({blocking: 'disabled'})}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(logoutCalls(calls)).toHaveLength(1);
	});

	test('logs out when a verdict endpoint errors', async () => {
		const {result, calls} = await checkRecording(
			healthyRoutes({'/api/lists': new Error('boom')}),
		);
		expect(result.code).toBe(NagiosReturnCodes.CRITICAL);
		expect(logoutCalls(calls)).toHaveLength(1);
	});

	test('does not log out when authentication was never granted', async () => {
		// No session means no seat was taken, so there is nothing to release.
		const {calls} = await checkRecording(
			healthyRoutes({'/api/auth': ok({session: {valid: false, sid: null}})}),
		);
		expect(logoutCalls(calls)).toHaveLength(0);
	});

	test('a failed logout does not change the check result', async () => {
		const {result, calls} = await checkRecording(
			healthyRoutes({'DELETE /api/auth': new Error('logout refused')}),
		);
		expect(result.code).toBe(NagiosReturnCodes.OK);
		expect(result.message).toContain('Pi-hole healthy');
		expect(logoutCalls(calls)).toHaveLength(1);
	});

	test('logs out exactly once even when the message bodies are fetched', async () => {
		const {calls} = await checkRecording(
			healthyRoutes({
				'/api/info/messages/count': ok({count: 1}),
				'/api/info/messages': ok({
					messages: [{type: 'DHCP_NO_RANGES', plain: 'no ranges'}],
				}),
			}),
		);
		expect(logoutCalls(calls)).toHaveLength(1);
	});
});
