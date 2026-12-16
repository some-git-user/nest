import {execFile} from 'child_process';
import {checkDiskUsage, meta, parseDfOutput} from './check_disk_usage';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

type DfRow = {
	device: string;
	type: string;
	blocks: number;
	used: number;
	avail: number;
	pct: number;
	mount: string;
};

const df = (rows: DfRow[]): string =>
	[
		'Filesystem                          Type     1024-blocks      Used  Available Capacity Mounted on',
		...rows.map(
			(r) =>
				`${r.device.padEnd(30)} ${r.type.padEnd(8)} ${r.blocks} ${r.used} ${r.avail} ${r.pct}% ${r.mount}`,
		),
	].join('\n');

const setDf = (stdout: string): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			cb(null, {stdout, stderr: ''});
		},
	);
};

/**
 * `stderr` is the realistic case; `message` and `bare` cover errors that carry
 * only an Error message, or neither a stderr nor a message at all.
 */
const setDfFailure = (
	stderr: string,
	mode: 'stderr' | 'message' | 'bare' = 'stderr',
): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			if (mode === 'bare') {
				cb({} as unknown as Error, {stdout: '', stderr: ''});
				return;
			}
			const err =
				mode === 'message' ? new Error(stderr) : new Error('df failed');
			cb(err, {stdout: '', stderr: mode === 'message' ? '' : stderr});
		},
	);
};

const REAL = {
	device: '/dev/mapper/vg-root',
	type: 'ext4',
	blocks: 1_000_000,
	used: 400_000,
	avail: 600_000,
	pct: 40,
	mount: '/',
};

describe('check_disk_usage', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-disk-usage');
		expect(meta.usage.shell).toContain('./check_nest.sh check-disk-usage');
	});

	test('parses a df -PTk table', () => {
		const rows = parseDfOutput(df([REAL]));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			filesystem: '/dev/mapper/vg-root',
			type: 'ext4',
			mount: '/',
			usedPercent: 40,
		});
	});

	test('keeps mountpoints containing spaces intact', () => {
		const rows = parseDfOutput(df([{...REAL, mount: '/mnt/my disk'}]));
		expect(rows[0]?.mount).toBe('/mnt/my disk');
	});

	test('returns nothing when the header is missing', () => {
		expect(parseDfOutput('total used avail\n1 2 3')).toEqual([]);
	});

	test('OK when within limits', async () => {
		setDf(df([REAL]));
		const result = await checkDiskUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toMatch(/^OK: 1 filesystem/);
	});

	test('skips synthetic filesystems by default', async () => {
		setDf(
			df([
				REAL,
				{
					device: 'tmpfs',
					type: 'tmpfs',
					blocks: 100,
					used: 100,
					avail: 0,
					pct: 100,
					mount: '/run',
				},
			]),
		);
		const result = await checkDiskUsage({});
		expect(result.code).toBe(0);
		expect(result.message).not.toContain('/run');
	});

	test('a full tmpfs is reported when explicitly named', async () => {
		setDf(
			df([
				REAL,
				{
					device: 'tmpfs',
					type: 'tmpfs',
					blocks: 100,
					used: 100,
					avail: 0,
					pct: 100,
					mount: '/run',
				},
			]),
		);
		const result = await checkDiskUsage({mounts: '/run'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('/run 100% used');
	});

	test('WARNING at exactly the warn threshold', async () => {
		setDf(df([{...REAL, used: 850_000, avail: 150_000, pct: 85}]));
		expect((await checkDiskUsage({warn: 85, crit: 95})).code).toBe(1);
	});

	test('CRITICAL at exactly the crit threshold', async () => {
		setDf(df([{...REAL, used: 950_000, avail: 50_000, pct: 95}]));
		expect((await checkDiskUsage({warn: 85, crit: 95})).code).toBe(2);
	});

	test('minFree overrides a low percent usage', async () => {
		// 50% used but only 2 GiB free on a 4 GiB volume.
		setDf(
			df([
				{
					...REAL,
					blocks: 4 * 1024 * 1024,
					used: 2 * 1024 * 1024,
					avail: 2 * 1024 * 1024,
					pct: 50,
				},
			]),
		);
		const result = await checkDiskUsage({warn: 85, crit: 95, minFree: 4});
		expect(result.code).toBe(2);
		expect(result.message).toContain('only 2.00 GiB free');
	});

	test('lists every breaching filesystem', async () => {
		setDf(
			df([
				{...REAL, used: 960_000, avail: 40_000, pct: 96},
				{
					...REAL,
					device: '/dev/sdb1',
					used: 900_000,
					avail: 100_000,
					pct: 90,
					mount: '/var',
				},
			]),
		);
		const result = await checkDiskUsage({warn: 85, crit: 95});
		expect(result.code).toBe(2);
		expect(result.message).toContain('/ 96% used');
		expect(result.message).toContain('/var 90% used');
	});

	test('UNKNOWN when the filters match nothing', async () => {
		setDf(df([REAL]));
		const result = await checkDiskUsage({mounts: '/nonexistent'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no filesystem matched');
	});

	test('UNKNOWN when df fails', async () => {
		setDfFailure('df: cannot stat');
		const result = await checkDiskUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('df failed');
	});

	test('UNKNOWN when crit is below warn', async () => {
		const result = await checkDiskUsage({warn: 90, crit: 50});
		expect(result.code).toBe(3);
		expect(result.message).toContain('crit (50) must not be below warn (90)');
	});

	test('emits one percent series plus one free series per filesystem', async () => {
		setDf(df([REAL, {...REAL, device: '/dev/sdb1', mount: '/var', pct: 10}]));
		const perf = (await checkDiskUsage({})).performanceData ?? [];
		expect(perf.map((p) => p.label)).toEqual([
			'disk_root',
			'disk_var',
			'disk_root_free',
			'disk_var_free',
		]);
		expect(perf[0]).toMatchObject({uom: '%', min: 0, max: 100});
	});

	test('UNKNOWN on a non-numeric or out-of-range threshold', async () => {
		const result = await checkDiskUsage({warn: 'lots', crit: 150});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'UNKNOWN: warn must be a number between 0 and 100; crit must be a number between 0 and 100',
		);
	});

	test('minFree above the maximum is rejected', async () => {
		const result = await checkDiskUsage({minFree: '2000000'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'minFree must be a number between 0 and 1000000',
		);
	});

	test('filesystems filter keeps only the named types', async () => {
		setDf(
			df([
				REAL,
				{
					device: '/dev/sdb1',
					type: 'xfs',
					blocks: 1000,
					used: 990,
					avail: 10,
					pct: 99,
					mount: '/data',
				},
			]),
		);
		const result = await checkDiskUsage({filesystems: 'ext4'});
		expect(result.code).toBe(0);
		expect(result.message).toContain(
			'1 filesystem(s) within limits, worst 40%',
		);
	});

	test('filesystems filter drops rows of other types', async () => {
		setDf(df([REAL]));
		const result = await checkDiskUsage({filesystems: 'zfs'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'no filesystem matched (mounts=- filesystems=zfs)',
		);
	});

	test('mounts and filesystems are applied independently', async () => {
		// /data is xfs, so naming it as a mount does not rescue it from the
		// type allow-list.
		setDf(
			df([
				REAL,
				{
					device: '/dev/sdb1',
					type: 'xfs',
					blocks: 1000,
					used: 990,
					avail: 10,
					pct: 99,
					mount: '/data',
				},
			]),
		);
		const result = await checkDiskUsage({
			mounts: '/,/data',
			filesystems: 'ext4',
		});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 filesystem(s) within limits');
	});

	test('exclude skips mountpoint prefixes but keeps the rest', async () => {
		setDf(
			df([
				REAL,
				{
					...REAL,
					device: '/dev/sdb1',
					used: 990_000,
					avail: 10_000,
					pct: 99,
					mount: '/mnt/backup',
				},
			]),
		);
		const result = await checkDiskUsage({exclude: '/mnt'});
		expect(result.code).toBe(0);
		expect(result.message).not.toContain('/mnt/backup');
	});

	test('a synthetic filesystem named by type is still monitored', async () => {
		setDf(
			df([
				REAL,
				{
					device: 'tmpfs',
					type: 'tmpfs',
					blocks: 100,
					used: 100,
					avail: 0,
					pct: 100,
					mount: '/run',
				},
			]),
		);
		const result = await checkDiskUsage({filesystems: 'tmpfs'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('/run 100% used');
	});

	test('a mountpoint with no leading slash gets a plain perfdata label', async () => {
		setDf(df([{...REAL, mount: 'volume-1 data'}]));
		const perf = (await checkDiskUsage({})).performanceData ?? [];
		expect(perf.map((p) => p.label)).toEqual([
			'disk_volume_1_data',
			'disk_volume_1_data_free',
		]);
	});

	test('a long mountpoint is truncated to 16 characters', async () => {
		setDf(df([{...REAL, mount: '/very/long/mountpoint/name/that/is/long'}]));
		const perf = (await checkDiskUsage({})).performanceData ?? [];
		expect(perf[0]?.label).toBe('disk_very_long_mountp');
	});

	test('df output with malformed rows keeps only the parseable ones', async () => {
		setDf(
			[
				'some noise before the header',
				'Filesystem     Type 1024-blocks    Used Available Capacity Mounted on',
				'/dev/sda1 ext4 1000000 400000 600000 40% /',
				'truncated row',
				'/dev/sdb1 xfs notanumber 10 10 50% /data',
			].join('\n'),
		);
		const result = await checkDiskUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 filesystem(s) within limits');
	});

	test('UNKNOWN when df prints no header at all', async () => {
		setDf('df: no file systems processed');
		const result = await checkDiskUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not parse df output');
	});

	test('df failure without stderr falls back to the error message', async () => {
		setDfFailure('df: spawn ENOENT', 'message');
		const result = await checkDiskUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('df failed - df: spawn ENOENT');
	});

	test('df failure with neither stderr nor message is still reported', async () => {
		setDfFailure('ignored', 'bare');
		const result = await checkDiskUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('df failed - unknown error');
	});

	test('minFree is ignored when it is zero', async () => {
		setDf(df([{...REAL, avail: 1_000, pct: 50}]));
		expect((await checkDiskUsage({minFree: 0})).code).toBe(0);
	});

	test('a breaching row under minFree is CRITICAL before the warn check', async () => {
		setDf(df([{...REAL, used: 900_000, avail: 100_000, pct: 90}]));
		const result = await checkDiskUsage({warn: 85, crit: 95, minFree: 1});
		expect(result.code).toBe(2);
		expect(result.message).toContain('only 0.10 GiB free');
	});
});
