import fs from 'fs';
import {
	calculateDiskMetrics,
	checkDiskIo,
	meta,
	parseDiskstats,
} from './check_disk_io';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

type Row = {
	major?: number;
	minor?: number;
	name?: string;
	reads?: number;
	readSectors?: number;
	readTimeMs?: number;
	writes?: number;
	writeSectors?: number;
	writeTimeMs?: number;
	inProgress?: number;
	ioTimeMs?: number;
	weightedIoTimeMs?: number;
};

const row = ({
	major = 8,
	minor = 0,
	name = 'sda',
	reads = 100,
	readSectors = 200,
	readTimeMs = 20,
	writes = 50,
	writeSectors = 100,
	writeTimeMs = 10,
	inProgress = 0,
	ioTimeMs = 30,
	weightedIoTimeMs = 40,
}: Row = {}): string =>
	[
		major,
		minor,
		name,
		reads,
		0,
		readSectors,
		readTimeMs,
		writes,
		0,
		writeSectors,
		writeTimeMs,
		inProgress,
		ioTimeMs,
		weightedIoTimeMs,
		0,
		0,
		0,
		0,
		0,
		0,
	].join(' ');

const installSnapshots = (
	initial: string,
	final: string,
	systemDevices: string[] = ['sda'],
): void => {
	let reads = 0;
	fsMock.readFileSync.mockImplementation(((path: unknown) => {
		if (path === '/proc/diskstats') {
			reads += 1;
			return reads === 1 ? initial : final;
		}
		throw new Error(`unexpected path: ${String(path)}`);
	}) as never);
	fsMock.readdirSync.mockReturnValue(systemDevices as never);
};

const checkDiskIoWithTimers = async (
	params: Parameters<typeof checkDiskIo>[0],
) => {
	const result = checkDiskIo(params);
	await jest.runAllTimersAsync();
	return result;
};

describe('check_disk_io', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		jest.useFakeTimers();
		jest.setSystemTime(0);
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-disk-io');
		expect(meta.usage.shell).toContain('./check_nest.sh check-disk-io');
	});

	test('parses diskstats counters', () => {
		expect(parseDiskstats(row())).toEqual([
			{
				major: 8,
				minor: 0,
				name: 'sda',
				reads: 100,
				readSectors: 200,
				readTimeMs: 20,
				writes: 50,
				writeSectors: 100,
				writeTimeMs: 10,
				inProgress: 0,
				ioTimeMs: 30,
				weightedIoTimeMs: 40,
			},
		]);
	});

	test('skips malformed diskstats rows', () => {
		expect(parseDiskstats('not diskstats')).toEqual([]);
		expect(parseDiskstats('8 0 sda 1 2 3')).toEqual([]);
		expect(parseDiskstats(row({reads: -1}))).toEqual([]);
		expect(parseDiskstats(row({major: 999999999999999999999}))).toEqual([]);
	});

	test('calculates throughput latency utilization and queue depth', () => {
		const before = parseDiskstats(row());
		const after = parseDiskstats(
			row({
				reads: 110,
				readSectors: 220,
				readTimeMs: 30,
				writes: 60,
				writeSectors: 120,
				writeTimeMs: 20,
				ioTimeMs: 80,
				weightedIoTimeMs: 100,
			}),
		);
		expect(calculateDiskMetrics(before, after, 1000)).toEqual([
			{
				major: 8,
				minor: 0,
				name: 'sda',
				readBytesPerSecond: 10240,
				writeBytesPerSecond: 10240,
				latencyMs: 1,
				utilizationPercent: 5,
				queueDepth: 0.06,
			},
		]);
	});

	test('handles idle devices and invalid deltas', () => {
		const before = parseDiskstats(row());
		expect(calculateDiskMetrics(before, before, 1000)[0]).toMatchObject({
			latencyMs: 0,
			utilizationPercent: 0,
			queueDepth: 0,
		});
		expect(calculateDiskMetrics(before, before, 0)).toEqual([]);
		expect(
			calculateDiskMetrics(before, parseDiskstats(row({reads: 99})), 1000),
		).toEqual([]);
		expect(calculateDiskMetrics([], before, 1000)).toEqual([]);
	});

	test('returns metrics for selected whole disks', async () => {
		installSnapshots(row(), row({ioTimeMs: 80, weightedIoTimeMs: 100}));
		const result = await checkDiskIoWithTimers({devices: 'sda'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 disk(s)');
		expect(result.message).toContain('sda:');
		expect(result.performanceData?.map((entry) => entry.label)).toEqual([
			'disk_8_0_sda_read_bytes',
			'disk_8_0_sda_write_bytes',
			'disk_8_0_sda_latency',
			'disk_8_0_sda_util',
			'disk_8_0_sda_queue',
		]);
	});

	test('uses system block devices and skips virtual devices', async () => {
		installSnapshots(
			[row(), row({name: 'loop0', major: 7})].join('\n'),
			[row({ioTimeMs: 80}), row({name: 'loop0', major: 7})].join('\n'),
			['sda', 'loop0'],
		);
		const result = await checkDiskIoWithTimers({});
		expect(result.message).toContain('1 disk(s)');
		expect(result.message).not.toContain('loop0:');
	});

	test('WARNING and CRITICAL use inclusive thresholds', async () => {
		installSnapshots(
			row(),
			row({reads: 110, writes: 60, readTimeMs: 40, writeTimeMs: 30}),
		);
		expect(
			(await checkDiskIoWithTimers({warnLatency: 2, critLatency: 3})).code,
		).toBe(1);
		installSnapshots(
			row(),
			row({reads: 110, writes: 60, readTimeMs: 50, writeTimeMs: 40}),
		);
		expect(
			(await checkDiskIoWithTimers({warnLatency: 2, critLatency: 3})).code,
		).toBe(2);
	});

	test('utilization thresholds also affect status', async () => {
		installSnapshots(row(), row({ioTimeMs: 900}));
		expect((await checkDiskIoWithTimers({warnUtil: 80})).code).toBe(1);
		installSnapshots(row(), row({ioTimeMs: 960}));
		expect((await checkDiskIoWithTimers({critUtil: 90})).code).toBe(2);
	});

	test('rejects invalid parameters and reversed thresholds', async () => {
		const invalid = await checkDiskIoWithTimers({
			interval: 1.5,
			warnLatency: 100001,
			critUtil: 101,
		});
		expect(invalid.code).toBe(3);
		expect(invalid.message).toContain('interval must be between 100 and 10000');
		expect((await checkDiskIoWithTimers({interval: 100.5})).message).toContain(
			'interval must be an integer',
		);
		expect(invalid.message).toContain(
			'warnLatency must be between 0 and 100000',
		);
		expect(invalid.message).toContain('critUtil must be between 0 and 100');
		expect(
			(await checkDiskIoWithTimers({warnLatency: Number.POSITIVE_INFINITY}))
				.message,
		).toContain('warnLatency must be a finite number');
		expect(
			(await checkDiskIoWithTimers({warnLatency: 50, critLatency: 20})).code,
		).toBe(3);
		expect(
			(await checkDiskIoWithTimers({warnUtil: 90, critUtil: 80})).code,
		).toBe(3);
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('uses defaults for empty parameters', async () => {
		installSnapshots(row(), row());
		const result = await checkDiskIoWithTimers({
			devices: '',
			interval: '',
			warnLatency: '',
			critLatency: '',
			warnUtil: '',
			critUtil: '',
		});
		expect(result.code).toBe(0);
		expect(result.performanceData?.[2]).toMatchObject({warn: '20', crit: '50'});
		expect(result.performanceData?.[3]).toMatchObject({warn: '80', crit: '95'});
	});

	test('UNKNOWN when no devices match', async () => {
		installSnapshots(row(), row(), []);
		const result = await checkDiskIoWithTimers({});
		expect(result).toMatchObject({
			code: 3,
			message: 'UNKNOWN: no disk devices matched',
		});
	});

	test('UNKNOWN when selected device is absent', async () => {
		installSnapshots(row(), row());
		const result = await checkDiskIoWithTimers({devices: 'nvme0n1'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no disk devices matched');
	});

	test('UNKNOWN when diskstats cannot be parsed', async () => {
		fsMock.readFileSync.mockReturnValue('not diskstats');
		const result = await checkDiskIoWithTimers({devices: 'sda'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not parse /proc/diskstats');
	});

	test('UNKNOWN when the initial read fails', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('permission denied');
		});
		const result = await checkDiskIoWithTimers({devices: 'sda'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('permission denied');
	});

	test('reports non-Error read failures', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw 'diskstats unavailable';
		});
		expect((await checkDiskIoWithTimers({devices: 'sda'})).message).toContain(
			'diskstats unavailable',
		);
		fsMock.readFileSync.mockImplementation(() => {
			throw {reason: 'unavailable'};
		});
		expect((await checkDiskIoWithTimers({devices: 'sda'})).message).toContain(
			'unknown error',
		);
	});

	test('UNKNOWN when the final read fails', async () => {
		fsMock.readFileSync.mockReturnValueOnce(row());
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('diskstats disappeared');
		});
		const result = await checkDiskIoWithTimers({devices: 'sda'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('diskstats disappeared');
	});

	test('UNKNOWN when no valid counter deltas remain', async () => {
		installSnapshots(row(), row({reads: 99}));
		const result = await checkDiskIoWithTimers({devices: 'sda'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no valid disk counter deltas');
	});
});
