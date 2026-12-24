import fs from 'fs';
import {
	calculateNetworkMetrics,
	checkNetworkIo,
	meta,
	parseNetDev,
} from './check_network_io';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

type Row = {
	name?: string;
	rxBytes?: number;
	rxErrors?: number;
	rxDrops?: number;
	txBytes?: number;
	txErrors?: number;
	txDrops?: number;
};

const row = ({
	name = 'eth0',
	rxBytes = 1000,
	rxErrors = 1,
	rxDrops = 2,
	txBytes = 2000,
	txErrors = 3,
	txDrops = 4,
}: Row = {}): string =>
	`${name}: ${rxBytes} 10 ${rxErrors} ${rxDrops} 0 0 0 0 ${txBytes} 20 ${txErrors} ${txDrops} 0 0 0 0 0`;

const installSnapshots = (
	initial: string,
	final: string,
	systemInterfaces: string[] = ['eth0'],
): void => {
	let reads = 0;
	fsMock.readFileSync.mockImplementation(((path: unknown) => {
		if (path === '/proc/net/dev') {
			reads += 1;
			return reads === 1 ? initial : final;
		}
		throw new Error(`unexpected path: ${String(path)}`);
	}) as never);
	fsMock.readdirSync.mockReturnValue(systemInterfaces as never);
};

const checkNetworkIoWithTimers = async (
	params: Parameters<typeof checkNetworkIo>[0],
) => {
	const result = checkNetworkIo(params);
	await jest.runAllTimersAsync();
	return result;
};

describe('check_network_io', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		jest.useFakeTimers();
		jest.setSystemTime(0);
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-network-io');
		expect(meta.usage.shell).toContain('./check_nest.sh check-network-io');
	});

	test('parses network counters', () => {
		expect(parseNetDev(row())).toEqual([
			{
				name: 'eth0',
				rxBytes: 1000,
				rxErrors: 1,
				rxDrops: 2,
				txBytes: 2000,
				txErrors: 3,
				txDrops: 4,
			},
		]);
	});

	test('skips malformed network rows', () => {
		expect(parseNetDev('not network statistics')).toEqual([]);
		expect(parseNetDev('eth0: 1 2 3')).toEqual([]);
		expect(parseNetDev(row({rxBytes: -1}))).toEqual([]);
		expect(parseNetDev(row({rxBytes: 999999999999999999999}))).toEqual([]);
	});

	test('calculates throughput and event rates', () => {
		const before = parseNetDev(row());
		const after = parseNetDev(
			row({
				rxBytes: 2000,
				rxErrors: 2,
				rxDrops: 4,
				txBytes: 4000,
				txErrors: 5,
				txDrops: 8,
			}),
		);
		expect(calculateNetworkMetrics(before, after, 1000)).toEqual([
			{
				name: 'eth0',
				rxBytesPerSecond: 1000,
				txBytesPerSecond: 2000,
				rxErrorsPerSecond: 1,
				txErrorsPerSecond: 2,
				rxDropsPerSecond: 2,
				txDropsPerSecond: 4,
			},
		]);
	});

	test('handles idle interfaces and invalid deltas', () => {
		const before = parseNetDev(row());
		expect(calculateNetworkMetrics(before, before, 1000)[0]).toMatchObject({
			rxBytesPerSecond: 0,
			txErrorsPerSecond: 0,
		});
		expect(calculateNetworkMetrics(before, before, 0)).toEqual([]);
		expect(
			calculateNetworkMetrics(before, parseNetDev(row({rxBytes: 999})), 1000),
		).toEqual([]);
		expect(calculateNetworkMetrics([], before, 1000)).toEqual([]);
	});

	test('returns metrics for selected interfaces', async () => {
		installSnapshots(
			row(),
			row({rxBytes: 2000, txBytes: 4000, rxErrors: 1, txErrors: 3}),
		);
		const result = await checkNetworkIoWithTimers({interfaces: 'eth0'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 interface(s)');
		expect(result.message).toContain('eth0:');
		expect(result.performanceData?.map((entry) => entry.label)).toEqual([
			'net_eth0_rx_bytes',
			'net_eth0_tx_bytes',
			'net_eth0_rx_errors',
			'net_eth0_tx_errors',
			'net_eth0_rx_drops',
			'net_eth0_tx_drops',
		]);
	});

	test('uses system interfaces and skips loopback', async () => {
		installSnapshots(
			[row(), row({name: 'lo'})].join('\n'),
			[row({rxBytes: 2000}), row({name: 'lo', rxBytes: 2000})].join('\n'),
			['eth0', 'lo'],
		);
		const result = await checkNetworkIoWithTimers({});
		expect(result.message).toContain('1 interface(s)');
		expect(result.message).not.toContain('lo:');
	});

	test('WARNING and CRITICAL use inclusive error thresholds', async () => {
		installSnapshots(row(), row({rxErrors: 2, txErrors: 4}));
		expect(
			(await checkNetworkIoWithTimers({warnErrors: 2, critErrors: 3})).code,
		).toBe(1);
		installSnapshots(row(), row({rxErrors: 3, txErrors: 5}));
		expect(
			(await checkNetworkIoWithTimers({warnErrors: 2, critErrors: 3})).code,
		).toBe(2);
	});

	test('drop thresholds also affect status', async () => {
		installSnapshots(row(), row({rxDrops: 12, txDrops: 14}));
		expect((await checkNetworkIoWithTimers({warnDrops: 20})).code).toBe(1);
		installSnapshots(row(), row({rxDrops: 52, txDrops: 54}));
		expect((await checkNetworkIoWithTimers({critDrops: 100})).code).toBe(2);
	});

	test('rejects invalid parameters and reversed thresholds', async () => {
		const invalid = await checkNetworkIoWithTimers({
			interval: 100.5,
			warnErrors: Number.POSITIVE_INFINITY,
			critDrops: 1000000001,
		});
		expect(invalid.code).toBe(3);
		expect(invalid.message).toContain('interval must be an integer');
		expect(invalid.message).toContain('warnErrors must be a finite number');
		expect(invalid.message).toContain('critDrops must be between');
		expect(
			(await checkNetworkIoWithTimers({warnErrors: 10, critErrors: 5})).code,
		).toBe(3);
		expect(
			(await checkNetworkIoWithTimers({warnDrops: 100, critDrops: 50})).code,
		).toBe(3);
		expect(
			(await checkNetworkIoWithTimers({interfaces: '../escape'})).message,
		).toContain('invalid interface name');
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('uses defaults for empty parameters', async () => {
		installSnapshots(row(), row());
		const result = await checkNetworkIoWithTimers({
			interfaces: '',
			interval: '',
			warnErrors: '',
			critErrors: '',
			warnDrops: '',
			critDrops: '',
		});
		expect(result.code).toBe(0);
		expect(result.performanceData?.[2]).toMatchObject({value: 0});
	});

	test('UNKNOWN when no interfaces match', async () => {
		installSnapshots(row(), row(), []);
		const result = await checkNetworkIoWithTimers({});
		expect(result).toMatchObject({
			code: 3,
			message: 'UNKNOWN: no network interfaces matched',
		});
	});

	test('UNKNOWN when selected interface is absent', async () => {
		installSnapshots(row(), row());
		const result = await checkNetworkIoWithTimers({interfaces: 'wlan0'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no network interfaces matched');
	});

	test('UNKNOWN when procfs cannot be parsed', async () => {
		fsMock.readFileSync.mockReturnValue('not network statistics');
		const result = await checkNetworkIoWithTimers({interfaces: 'eth0'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not parse /proc/net/dev');
	});

	test('UNKNOWN when the initial read fails', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('permission denied');
		});
		const result = await checkNetworkIoWithTimers({interfaces: 'eth0'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('permission denied');
	});

	test('reports non-Error read failures', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw 'network statistics unavailable';
		});
		expect(
			(await checkNetworkIoWithTimers({interfaces: 'eth0'})).message,
		).toContain('network statistics unavailable');
		fsMock.readFileSync.mockImplementation(() => {
			throw {reason: 'unavailable'};
		});
		expect(
			(await checkNetworkIoWithTimers({interfaces: 'eth0'})).message,
		).toContain('unknown error');
	});

	test('UNKNOWN when the final read fails', async () => {
		fsMock.readFileSync.mockReturnValueOnce(row());
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('network statistics disappeared');
		});
		const result = await checkNetworkIoWithTimers({interfaces: 'eth0'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('network statistics disappeared');
	});

	test('UNKNOWN when no valid counter deltas remain', async () => {
		installSnapshots(row(), row({rxBytes: 999}));
		const result = await checkNetworkIoWithTimers({interfaces: 'eth0'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no valid network counter deltas');
	});
});
