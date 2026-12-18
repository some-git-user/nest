import {execFile} from 'child_process';
import type {Stats} from 'fs';
import fs from 'fs';
import os from 'os';
import {
	checkLanRouteMetrics,
	ifaceIpv4Addresses,
	meta,
	parseCidr,
	parseExpect,
	parseRouteGetSrc,
	readRoutes,
	toProcHex,
} from './check_lan_route_metrics';

jest.mock('fs');
jest.mock('os');
jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const osMock = require('os') as jest.Mocked<typeof import('os')>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = require('child_process').execFile as unknown as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const openSyncMock = fsMock.openSync as unknown as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fstatSyncMock = fsMock.fstatSync as unknown as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const readSyncMock = fsMock.readSync as unknown as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const closeSyncMock = fsMock.closeSync as unknown as jest.Mock;

/** Descriptor the fs mocks hand back, so the plugin can assert on it. */
const FD = 7;
/** Position within the fixture the readSync mock has served so far. */
let readCursor = 0;

const PREFIX = '192.0.2.0/24';
const EXPECT = 'eth0=100,eth1=200,br0=300';

/**
 * One row of /proc/net/route. Addresses are little-endian, so the columns are
 * written the way the kernel prints them rather than the way they read.
 */
const row = (
	iface: string,
	dest: string,
	metric: number | string,
	mask: string,
): string =>
	`${iface}\t${dest}\t00000000\t0003\t0\t0\t${metric}\t${mask}\t0\t0\t0`;

const DEST = '000200C0';
const MASK = '00FFFFFF';

/** A table where every expected interface holds its pinned route. */
const pinnedTable = (): string =>
	[
		'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
		// The default route shares the table. Its destination is 00000000, so a
		// check that matched only the destination would miss it, but one that
		// matched the destination without the mask would count it.
		row('eth0', '00000000', 0, '00000000'),
		row('eth0', DEST, 100, MASK),
		row('eth1', DEST, 200, MASK),
		row('br0', DEST, 300, MASK),
		'',
	].join('\n');

/**
 * Make the mocked open succeed and restart the fixture cursor. Split out of
 * setTable because tests that override fstatSync or readSync directly still
 * need a descriptor, and the plugin only closes one it actually got.
 */
const setRouteFileOpen = (): void => {
	openSyncMock.mockImplementation(() => {
		readCursor = 0;
		return FD;
	});
};

const setTable = (content: string): void => {
	const payload = Buffer.from(content, 'utf8');
	setRouteFileOpen();
	fstatSyncMock.mockReturnValue({isFile: () => true, size: payload.length});
	readSyncMock.mockImplementation(
		(_fd: number, buffer: Buffer, offset: number, length: number) => {
			const written = Math.min(length, payload.length - readCursor);
			if (written <= 0) {
				return 0;
			}
			payload.copy(buffer, offset, readCursor, readCursor + written);
			readCursor += written;
			return written;
		},
	);
};

/**
 * A Stats object. Cast through Stats because jest's typed mock resolves
 * statSync against its bigint overload, where `mode` is a bigint.
 */
const ipStat = (overrides: Partial<Stats> = {}): Stats =>
	({
		isFile: () => true,
		isDirectory: () => false,
		mode: 0o755,
		uid: 0,
		...overrides,
	}) as Stats;

const setReadableIp = (): void => {
	fsMock.statSync.mockReturnValue(ipStat()) as never;
};

/** Answer `ip route get` with a src, make it fail, or return no src at all. */
const setRouteGet = (
	reply: {src?: string; fail?: string; bare?: boolean} | null,
): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			if (reply === null) {
				cb(null, {stdout: '', stderr: ''});
				return;
			}
			if (reply.fail) {
				cb(new Error(reply.fail), {stdout: '', stderr: reply.fail});
				return;
			}
			if (reply.bare) {
				cb({} as unknown as Error, {stdout: '', stderr: ''});
				return;
			}
			cb(null, {
				stdout: `192.0.2.0 dev eth0 src ${reply.src ?? '192.0.2.54'} uid 0\n`,
				stderr: '',
			});
		},
	);
};

/** Addresses os.networkInterfaces() reports, keyed by interface. */
const setInterfaces = (table: Record<string, string[]>): void => {
	osMock.networkInterfaces.mockReturnValue(
		Object.fromEntries(
			Object.entries(table).map(([iface, addresses]) => [
				iface,
				addresses.map((address) => ({
					address,
					family: 'IPv4',
					netmask: '255.255.255.0',
					prefixLength: '24',
					scope: 'global',
					mac: '',
					internal: false,
					cidr: `${address}/24`,
				})),
			]),
		) as unknown as ReturnType<typeof os.networkInterfaces>,
	);
};

/** Everything a healthy host answers: pinned table, working ip, real address. */
const setHealthy = (): void => {
	setTable(pinnedTable());
	setReadableIp();
	setRouteGet({src: '192.0.2.54'});
	setInterfaces({
		eth0: ['192.0.2.54'],
		eth1: ['192.0.2.51'],
		br0: ['192.0.2.52'],
	});
};

const run = (overrides: Record<string, string> = {}) =>
	checkLanRouteMetrics({prefix: PREFIX, expect: EXPECT, ...overrides});

describe('check_lan_route_metrics', () => {
	beforeEach(() => {
		// reset, not clear: clearAllMocks keeps implementations, and the read
		// helpers install stateful ones (a cursor, a throwing open) that would
		// otherwise leak into whichever test runs next.
		jest.resetAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-lan-route-metrics');
		expect(meta.usage.shell).toContain(
			'./check_nest.sh check-lan-route-metrics',
		);
	});

	test('prefix and expect are declared required, everything else optional', () => {
		const byName = new Map(meta.params.map((p) => [p.name, p]));
		expect(byName.get('prefix')?.required).toBe(true);
		expect(byName.get('expect')?.required).toBe(true);
		expect(byName.get('winnerSrc')?.required).toBeUndefined();
		expect(byName.get('probe')?.required).toBeUndefined();
		// winnerSrc and probe have no default on purpose: both are derived, and
		// a hardcoded address would go stale the day the host is reassigned.
		expect(byName.get('winnerSrc')?.default).toBeUndefined();
		expect(byName.get('probe')?.default).toBeUndefined();
		expect(byName.get('ipPath')?.default).toBe('/usr/bin/ip');
		expect(byName.get('routeFile')?.default).toBe('/proc/net/route');
	});

	describe('toProcHex', () => {
		test('renders an address little-endian, as the kernel prints it', () => {
			const toHex = (dotted: string): string =>
				toProcHex(
					dotted
						.split('.')
						.reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0),
				);
			expect(toHex('192.0.2.0')).toBe('000200C0');
			expect(toHex('192.0.2.1')).toBe('010200C0');
			expect(toHex('0.0.0.0')).toBe('00000000');
			expect(toHex('255.255.255.255')).toBe('FFFFFFFF');
		});
	});

	describe('parseCidr', () => {
		test('returns destination, mask and network address', () => {
			expect(parseCidr('192.0.2.0/24')).toEqual({
				destHex: '000200C0',
				maskHex: '00FFFFFF',
				networkAddress: '192.0.2.0',
			});
		});

		test('masks host bits out of the network address', () => {
			expect(parseCidr('192.0.2.77/24')?.networkAddress).toBe('192.0.2.0');
		});

		test('accepts surrounding whitespace', () => {
			expect(parseCidr('  192.0.2.0/24 ')).not.toBeNull();
		});

		test('rejects anything that is not a dotted CIDR', () => {
			expect(parseCidr('192.0.2.0')).toBeNull();
			expect(parseCidr('192.0.2/24')).toBeNull();
			expect(parseCidr('example.com/24')).toBeNull();
			expect(parseCidr('')).toBeNull();
		});

		test('rejects an octet above 255', () => {
			expect(parseCidr('192.0.300.0/24')).toBeNull();
		});

		test('rejects a prefix length above 32', () => {
			expect(parseCidr('192.0.2.0/33')).toBeNull();
		});

		test('a /0 mask collapses the prefix to 0.0.0.0', () => {
			expect(parseCidr('192.0.2.0/0')).toEqual({
				destHex: '00000000',
				maskHex: '00000000',
				networkAddress: '0.0.0.0',
			});
		});
	});

	describe('parseExpect', () => {
		test('parses iface=metric pairs', () => {
			expect(parseExpect('eth0=100,eth1=200')).toEqual(
				new Map([
					['eth0', 100],
					['eth1', 200],
				]),
			);
		});

		test('skips empty entries from a trailing comma', () => {
			expect(parseExpect('eth0=100,')).toEqual(new Map([['eth0', 100]]));
		});

		test('rejects an entry without a metric', () => {
			expect(parseExpect('eth0')).toBeNull();
			expect(parseExpect('=100')).toBeNull();
		});

		test('rejects a metric that is not a non-negative integer', () => {
			expect(parseExpect('eth0=fast')).toBeNull();
			expect(parseExpect('eth0=1.5')).toBeNull();
			expect(parseExpect('eth0=-1')).toBeNull();
		});

		test('rejects an empty metric instead of reading it as 0', () => {
			// Number('') is 0, and metric 0 is the unpinned state this check
			// exists to detect. Accepting `eth0=` would report OK precisely when
			// the pin had been lost.
			expect(parseExpect('eth0=')).toBeNull();
			expect(parseExpect('eth0=100,eth1=')).toBeNull();
		});

		test('rejects metric values that Number would coerce', () => {
			// Hex, exponent and whitespace spellings all survive Number(), but
			// nobody means metric 16 when they type 0x10.
			expect(parseExpect('eth0=0x10')).toBeNull();
			expect(parseExpect('eth0=1e3')).toBeNull();
			expect(parseExpect('eth0=+100')).toBeNull();
		});

		test('rejects a metric long enough to overflow a double', () => {
			// All digits, so the pattern passes, but Number() yields Infinity
			// and the comparison against a real metric would never match.
			expect(parseExpect(`eth0=${'9'.repeat(400)}`)).toBeNull();
		});

		test('rejects a duplicate interface instead of shadowing it', () => {
			expect(parseExpect('eth0=100,eth0=200')).toBeNull();
		});

		test('rejects a list that contains nothing usable', () => {
			expect(parseExpect(',,')).toBeNull();
		});
	});

	describe('readRoutes', () => {
		test('returns nothing when no row matches destination and mask', () => {
			setTable(`${row('eth0', '00010101', 100, MASK)}\n`);
			expect(readRoutes('whatever', DEST, MASK)).toEqual([]);
		});

		test('picks the pinned rows out of a real table', () => {
			setTable(pinnedTable());
			expect(readRoutes('/proc/net/route', DEST, MASK)).toEqual([
				{iface: 'eth0', metric: 100},
				{iface: 'eth1', metric: 200},
				{iface: 'br0', metric: 300},
			]);
		});

		test('ignores the header and short lines', () => {
			setTable(
				[
					'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask',
					'eth0 partial line',
					row('eth0', DEST, 100, MASK),
				].join('\n'),
			);
			expect(readRoutes('/proc/net/route', DEST, MASK)).toEqual([
				{iface: 'eth0', metric: 100},
			]);
		});

		test('ignores a row whose metric is not a number', () => {
			setTable(row('eth0', DEST, 'n/a', MASK));
			expect(readRoutes('/proc/net/route', DEST, MASK)).toEqual([]);
		});

		test('matches the mask, so a different prefix length is excluded', () => {
			setTable(row('eth0', DEST, 100, '0000FFFF'));
			expect(readRoutes('/proc/net/route', DEST, MASK)).toEqual([]);
		});

		test('accepts lower-case hex from the table', () => {
			setTable(row('eth0', DEST.toLowerCase(), 100, MASK.toLowerCase()));
			expect(readRoutes('/proc/net/route', DEST, MASK)).toEqual([
				{iface: 'eth0', metric: 100},
			]);
		});
	});

	describe('parseRouteGetSrc', () => {
		test('reads the src field', () => {
			expect(parseRouteGetSrc('192.0.2.0 dev eth0 src 192.0.2.54 uid 0')).toBe(
				'192.0.2.54',
			);
		});

		test('only looks at the first line', () => {
			expect(parseRouteGetSrc('a b src 1.1.1.1\nsrc 2.2.2.2')).toBe('1.1.1.1');
		});

		test('returns null when no src is present', () => {
			expect(parseRouteGetSrc('192.0.2.0 dev eth0')).toBeNull();
			expect(parseRouteGetSrc('')).toBeNull();
			expect(parseRouteGetSrc('src')).toBeNull();
		});
	});

	describe('ifaceIpv4Addresses', () => {
		test('returns the IPv4 addresses of an interface', () => {
			setInterfaces({eth0: ['192.0.2.54']});
			expect(ifaceIpv4Addresses('eth0')).toEqual(['192.0.2.54']);
		});

		test('filters out IPv6 addresses', () => {
			osMock.networkInterfaces.mockReturnValue({
				eth0: [
					{address: 'fe80::1', family: 'IPv6'},
					{address: '192.0.2.54', family: 'IPv4'},
				],
			} as unknown as ReturnType<typeof os.networkInterfaces>);
			expect(ifaceIpv4Addresses('eth0')).toEqual(['192.0.2.54']);
		});

		test('an unknown interface has no addresses', () => {
			setInterfaces({eth0: ['192.0.2.54']});
			expect(ifaceIpv4Addresses('nope0')).toEqual([]);
		});

		test('a failure to enumerate is not fatal', () => {
			osMock.networkInterfaces.mockImplementation(() => {
				throw new Error('netlink blew up');
			});
			expect(ifaceIpv4Addresses('eth0')).toEqual([]);
		});
	});

	describe('checkLanRouteMetrics parameter validation', () => {
		test('UNKNOWN when prefix is missing', async () => {
			const result = await checkLanRouteMetrics({expect: EXPECT});
			expect(result.code).toBe(3);
			expect(result.message).toContain('prefix is required');
		});

		test('UNKNOWN when prefix is only whitespace', async () => {
			const result = await checkLanRouteMetrics({
				prefix: '   ',
				expect: EXPECT,
			});
			expect(result.code).toBe(3);
		});

		test('UNKNOWN when prefix is not a CIDR', async () => {
			const result = await checkLanRouteMetrics({
				prefix: '192.0.2.0',
				expect: EXPECT,
			});
			expect(result.code).toBe(3);
			expect(result.message).toContain('is not an IPv4 CIDR');
		});

		test('UNKNOWN when expect is missing', async () => {
			const result = await checkLanRouteMetrics({prefix: PREFIX});
			expect(result.code).toBe(3);
			expect(result.message).toContain('expect is required');
		});

		test('UNKNOWN when expect is malformed', async () => {
			const result = await run({expect: 'eth0'});
			expect(result.code).toBe(3);
			expect(result.message).toContain('comma-separated iface=metric list');
		});

		test('UNKNOWN when ipPath is not absolute', async () => {
			const result = await run({ipPath: 'ip'});
			expect(result.code).toBe(3);
			expect(result.message).toContain('must be absolute');
		});

		test('UNKNOWN when ipPath does not exist', async () => {
			fsMock.statSync.mockImplementation(() => {
				throw new Error('ENOENT: no such file or directory');
			});
			setTable(pinnedTable());
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('cannot be used');
			expect(result.message).toContain('ENOENT');
		});

		test('UNKNOWN when ipPath is not a regular file', async () => {
			fsMock.statSync.mockReturnValue(ipStat({isFile: () => false})) as never;
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('is not a regular file');
		});

		test('UNKNOWN when ipPath is writable by group or others', async () => {
			// nest runs as root, so a binary an unprivileged account can write
			// is not a binary this check may start.
			fsMock.statSync.mockReturnValue(ipStat({mode: 0o775})) as never;
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('writable by group or others');
		});

		test('UNKNOWN when ipPath is owned by an unprivileged account', async () => {
			// Mode 0755 is not enough on its own: ownership implies write, so the
			// owner of a root-executed binary can replace its contents at any
			// moment. This is the owner-mismatch half of validateUnixFileSecurity.
			fsMock.statSync.mockReturnValue(ipStat({uid: 1000})) as never;
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('owned by uid 1000, not root');
			expect(execFileMock).not.toHaveBeenCalled();
		});

		test('an empty ipPath or routeFile falls back to the default', async () => {
			setHealthy();
			const result = await run({ipPath: '  ', routeFile: '  '});
			expect(result.code).toBe(0);
			expect(fsMock.statSync).toHaveBeenCalledWith('/usr/bin/ip');
			// The flags are asserted separately; here the point is only that the
			// fallback landed on the default path.
			expect(openSyncMock.mock.calls[0][0]).toBe('/proc/net/route');
		});

		test('the route table descriptor is closed once it has been read', async () => {
			setHealthy();
			const result = await run();
			expect(result.code).toBe(0);
			expect(closeSyncMock).toHaveBeenCalledWith(FD);
		});

		test('the route table descriptor is closed even when the read fails', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			setRouteFileOpen();
			readSyncMock.mockImplementation(() => {
				throw new Error('EIO: i/o error');
			});
			const result = await run();
			expect(result.code).toBe(3);
			expect(closeSyncMock).toHaveBeenCalledWith(FD);
		});

		test('a missing params object is handled', async () => {
			const result = await checkLanRouteMetrics(undefined as never);
			expect(result.code).toBe(3);
			expect(result.message).toContain('prefix is required');
		});
	});

	describe('checkLanRouteMetrics routing verdicts', () => {
		test('OK when every pin holds and the source is one of the winner addresses', async () => {
			setHealthy();
			const result = await run();
			expect(result.code).toBe(0);
			expect(result.message).toBe(
				'OK: eth0 src 192.0.2.54 wins 192.0.2.0/24 deterministically, 3 routes pinned',
			);
		});

		test('probes the network address when probe is not given', async () => {
			setHealthy();
			await run();
			expect(execFileMock.mock.calls[0][1]).toEqual([
				'route',
				'get',
				'192.0.2.0',
			]);
		});

		test('an explicit probe overrides the derived one', async () => {
			setHealthy();
			await run({probe: '192.0.2.250'});
			expect(execFileMock.mock.calls[0][1]).toEqual([
				'route',
				'get',
				'192.0.2.250',
			]);
		});

		test('CRITICAL when the measured source is not on the pinned interface', async () => {
			setHealthy();
			setRouteGet({src: '192.0.2.51'});
			const result = await run();
			expect(result.code).toBe(2);
			expect(result.message).toContain('leaves as 192.0.2.51');
			expect(result.message).toContain('expected one of 192.0.2.54');
		});

		test('winnerSrc overrides the derived address', async () => {
			setHealthy();
			setRouteGet({src: '192.0.2.51'});
			const result = await run({winnerSrc: '192.0.2.51'});
			expect(result.code).toBe(0);
		});

		test('the source assertion is skipped when the winner has no IPv4 address', async () => {
			// A bond or bridge whose address is not visible to os can still be
			// pinned correctly; saying "not verified" beats a false CRITICAL.
			setHealthy();
			setInterfaces({eth0: [], eth1: ['192.0.2.51'], br0: ['192.0.2.52']});
			const result = await run();
			expect(result.code).toBe(0);
			expect(result.message).toContain(
				'source not verified (eth0 exposes no IPv4 address)',
			);
		});

		test('CRITICAL when the source moved although every metric still matches', async () => {
			// Policy routing or a more specific route can send traffic out a
			// different interface than the connected routes suggest. The pins are
			// intact, so the message says so instead of inventing drift.
			setHealthy();
			setRouteGet({src: '192.0.2.52'});
			const result = await run();
			expect(result.code).toBe(2);
			expect(result.message).toContain('leaves as 192.0.2.52');
			expect(result.message).toContain('metrics look pinned');
		});

		test('CRITICAL when an expected interface has no route', async () => {
			setHealthy();
			setTable(
				[row('eth0', DEST, 100, MASK), row('br0', DEST, 300, MASK), ''].join(
					'\n',
				),
			);
			const result = await run();
			expect(result.code).toBe(2);
			expect(result.message).toContain('no route for 192.0.2.0/24 on eth1');
		});

		test('CRITICAL when two routes tie, even if the source still looks right', async () => {
			setHealthy();
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth1', DEST, 100, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(2);
			expect(result.message).toContain('two routes tie at metric 100');
		});

		test('a tie at the configured metrics is still CRITICAL, with no other drift', async () => {
			// Nothing drifted: the configuration itself pins two interfaces at
			// the same metric, which is the ambiguity the check exists to catch.
			setHealthy();
			setTable(
				[row('eth0', DEST, 100, MASK), row('eth1', DEST, 100, MASK), ''].join(
					'\n',
				),
			);
			const result = await run({expect: 'eth0=100,eth1=100'});
			expect(result.code).toBe(2);
			expect(result.message).toContain('two routes tie at metric 100');
			expect(result.message).toContain('no other drift');
		});

		test('the lowest metric wins regardless of row order', async () => {
			setHealthy();
			// The kernel does not guarantee the order of competing routes, so a
			// later row with a smaller metric must still be the one reported.
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth1', DEST, 200, MASK),
					row('eth1', DEST, 0, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain('eth1 metric 0 not 200');
			const metricEth1 = (result.performanceData ?? []).find(
				(p) => p.label === 'metric_eth1',
			);
			expect(metricEth1?.value).toBe(0);
		});

		test('drift is reported without a source when ip is unavailable', async () => {
			setHealthy();
			setRouteGet({fail: '/usr/bin/ip: command not found'});
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth0', DEST, 150, MASK),
					row('eth1', DEST, 200, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain('source still 192.0.2.54');
			expect(result.message).toContain('eth0 has 2 routes');
		});

		test('drift names no source when neither measurement nor address exists', async () => {
			setHealthy();
			setInterfaces({eth0: [], eth1: ['192.0.2.51'], br0: ['192.0.2.52']});
			setRouteGet({fail: '/usr/bin/ip: command not found'});
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth0', DEST, 150, MASK),
					row('eth1', DEST, 200, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain('source unchanged but');
			expect(result.message).not.toContain('  ');
		});

		test('WARNING when a metric drifted but the source is unchanged', async () => {
			setHealthy();
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth1', DEST, 0, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain('eth1 metric 0 not 200');
		});

		test('WARNING when the kernel re-added a duplicate route beside the pin', async () => {
			setHealthy();
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth1', DEST, 0, MASK),
					row('eth1', DEST, 200, MASK),
					row('br0', DEST, 300, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain(
				'eth1 has 2 routes (duplicate metric-0?)',
			);
		});

		test('WARNING when an unexpected interface holds a route', async () => {
			setHealthy();
			setTable(
				[
					row('eth0', DEST, 100, MASK),
					row('eth1', DEST, 200, MASK),
					row('br0', DEST, 300, MASK),
					row('docker0', DEST, 400, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain('unexpected route holder(s) docker0');
		});

		test('WARNING, not CRITICAL, when a flap moved the winner and ip is unavailable', async () => {
			// Which route the FIB picks among competitors is undocumented, so
			// without a measurement the table alone is not proof of an outage.
			setHealthy();
			setRouteGet({fail: '/usr/bin/ip: command not found'});
			setTable(
				[
					row('eth0', DEST, 300, MASK),
					row('eth1', DEST, 100, MASK),
					row('br0', DEST, 200, MASK),
					'',
				].join('\n'),
			);
			const result = await run();
			expect(result.code).toBe(1);
			expect(result.message).toContain(
				'eth1 holds the lowest metric on 192.0.2.0/24 but eth0 is pinned lowest',
			);
			expect(result.message).toContain('source not measured');
		});

		test('a failure object without a message still produces a note', async () => {
			setHealthy();
			setRouteGet({bare: true});
			const result = await run();
			expect(result.code).toBe(0);
			expect(result.message).toContain('source not measured');
		});

		test('WARNING when ip answers with output that has no src', async () => {
			setHealthy();
			setRouteGet(null);
			const result = await run();
			expect(result.code).toBe(0);
			expect(result.message).toContain('gave no src');
		});

		test('UNKNOWN when the route table cannot be read', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			openSyncMock.mockImplementation(() => {
				throw new Error('EACCES: permission denied');
			});
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('could not read /proc/net/route');
			expect(result.message).toContain('EACCES');
		});

		test('a read failure that is not an Error is still reported', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			openSyncMock.mockImplementation(() => {
				throw 'EIO';
			});
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toBe(
				'UNKNOWN: could not read /proc/net/route - EIO',
			);
		});

		test('opens routeFile with O_NONBLOCK so a FIFO cannot stall the loop', async () => {
			setHealthy();
			await run();
			// open() on a FIFO with no writer blocks until a writer appears, and
			// it blocks the entire event loop rather than just this check. The
			// isFile() rejection happens after the open, so without O_NONBLOCK a
			// routeFile pointing at a fifo would take nest down instead of
			// reporting UNKNOWN.
			const flags = openSyncMock.mock.calls[0][1] as number;
			expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
			// Read access mode, asserted by excluding the write modes rather than
			// by comparing against O_RDONLY. O_RDONLY is 0, so `flags & O_RDONLY
			// === O_RDONLY` holds for every value and proves nothing; and Node's
			// fs.constants has no O_ACCMODE to mask with. Excluding O_WRONLY and
			// O_RDWR catches an open that would take write access, which the
			// vacuous form would pass.
			expect(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)).toBe(0);
		});

		test('UNKNOWN when routeFile is not a regular file', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			// /dev/zero reports as a character device. Reading it never returns
			// and never ends, so refusing it has to happen before the read.
			setRouteFileOpen();
			fstatSyncMock.mockReturnValue({isFile: () => false, size: 0});
			const result = await run({routeFile: '/dev/zero'});
			expect(result.code).toBe(3);
			expect(result.message).toContain('/dev/zero is not a regular file');
			expect(readSyncMock).not.toHaveBeenCalled();
		});

		test('UNKNOWN when routeFile is larger than the read limit', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			setRouteFileOpen();
			fstatSyncMock.mockReturnValue({
				isFile: () => true,
				size: 64 * 1024 + 1,
			});
			const result = await run({routeFile: '/proc/kcore'});
			expect(result.code).toBe(3);
			expect(result.message).toContain('above the 65536 byte limit');
			expect(readSyncMock).not.toHaveBeenCalled();
		});

		test('a file that reports no size but keeps producing data is still capped', async () => {
			setReadableIp();
			setRouteGet({src: '192.0.2.54'});
			// procfs and sysfs report size 0 while yielding content, so the size
			// check alone is not enough: the loop bound has to catch it too.
			setRouteFileOpen();
			fstatSyncMock.mockReturnValue({isFile: () => true, size: 0});
			readSyncMock.mockImplementation(
				(_fd: number, buffer: Buffer, offset: number, length: number) => {
					buffer.fill(0x30, offset, offset + length);
					return length;
				},
			);
			const result = await run({routeFile: '/proc/self/task/1/net/route'});
			expect(result.code).toBe(3);
			expect(result.message).toContain(
				'grew past the 65536 byte limit while being read',
			);
			expect(closeSyncMock).toHaveBeenCalledWith(FD);
		});

		test('UNKNOWN when no route for the prefix exists at all', async () => {
			setHealthy();
			setTable(
				'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\n',
			);
			const result = await run();
			expect(result.code).toBe(3);
			expect(result.message).toContain('no route to 192.0.2.0/24');
			expect(result.performanceData).toEqual([
				{label: 'routes_total', value: 0, uom: 'c'},
			]);
		});

		test('a table with only the default route is UNKNOWN, not a false OK', async () => {
			setHealthy();
			setTable(`${row('eth0', '00000000', 0, '00000000')}\n`);
			const result = await run();
			expect(result.code).toBe(3);
		});
	});

	describe('check_lan_route_metrics performance data', () => {
		test('carries one metric entry per expected interface plus counters', async () => {
			setHealthy();
			const result = await run();
			expect(result.performanceData).toEqual([
				{
					label: 'metric_eth0',
					value: 100,
					uom: '',
					warn: '100',
					crit: '100',
				},
				{
					label: 'metric_eth1',
					value: 200,
					uom: '',
					warn: '200',
					crit: '200',
				},
				{
					label: 'metric_br0',
					value: 300,
					uom: '',
					warn: '300',
					crit: '300',
				},
				{label: 'routes_total', value: 3, uom: 'c'},
				{label: 'ifaces_missing', value: 0, uom: 'c'},
				{label: 'drift', value: 0, uom: 'c'},
			]);
		});

		test('an interface with no route contributes no metric entry', async () => {
			setHealthy();
			setTable(`${row('eth0', DEST, 100, MASK)}\n`);
			const result = await run();
			const labels = (result.performanceData ?? []).map((p) => p.label);
			expect(labels).toContain('metric_eth0');
			expect(labels).not.toContain('metric_eth1');
			expect(result.performanceData).toContainEqual({
				label: 'ifaces_missing',
				value: 2,
				uom: 'c',
			});
		});

		test('a parameter error carries no performance data', async () => {
			const result = await run({prefix: 'nope'});
			expect(result.performanceData).toEqual([]);
		});
	});
});
