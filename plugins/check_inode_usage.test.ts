import {execFile} from 'child_process';
import {checkInodeUsage, meta, parseInodeDfOutput} from './check_inode_usage';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

type DfRow = {
	device?: string;
	type?: string;
	total?: number;
	used?: number;
	available?: number;
	percent?: number | string;
	mount?: string;
};

const df = (rows: DfRow[]): string =>
	[
		'Filesystem             Type       Inodes   IUsed    IFree IUse% Mounted on',
		...rows.map((row) =>
			[
				row.device ?? '/dev/sda1',
				row.type ?? 'ext4',
				row.total ?? 1000,
				row.used ?? 400,
				row.available ?? 600,
				`${row.percent ?? 40}%`,
				row.mount ?? '/',
			].join(' '),
		),
	].join('\n');

const setDf = (stdout: string): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => cb(null, {stdout, stderr: ''}),
	);
};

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

describe('check_inode_usage', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-inode-usage');
		expect(meta.usage.shell).toContain('./check_nest.sh check-inode-usage');
	});

	test('parses raw inode output and mountpoints with spaces', () => {
		const rows = parseInodeDfOutput(
			df([
				{
					mount: '/mnt/my disk',
					total: 1000,
					used: 250,
					available: 750,
					percent: 25,
				},
			]),
		);
		expect(rows).toEqual([
			{
				filesystem: '/dev/sda1',
				type: 'ext4',
				mount: '/mnt/my disk',
				total: 1000,
				used: 250,
				available: 750,
				usedPercent: 25,
			},
		]);
	});

	test('skips malformed rows and unavailable inode statistics', () => {
		const output = [
			'Filesystem Type Inodes IUsed IFree IUse% Mounted on',
			'/dev/sda1 ext4 1000 400 600 40% /',
			'truncated row',
			'efivarfs efivarfs 0 0 0 - /sys/firmware/efi/efivars',
			'/dev/sdb1 xfs invalid 10 10 50% /data',
			'/dev/sdc1 xfs 1000 400 600 101% /bad',
		].join('\n');
		expect(parseInodeDfOutput(output)).toHaveLength(1);
		expect(parseInodeDfOutput('not df output')).toEqual([]);
	});

	test('OK when within limits and emits inode performance data', async () => {
		setDf(df([{}]));
		const result = await checkInodeUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1 filesystem(s) within limits, worst 40%');
		expect(result.performanceData?.map((entry) => entry.label)).toEqual([
			'inode_root',
			'inode_root_total',
			'inode_root_used',
			'inode_root_free',
		]);
		expect(result.performanceData?.[0]).toMatchObject({
			value: 40,
			uom: '%',
			warn: '85',
			crit: '95',
		});
	});

	test('WARNING and CRITICAL use inclusive thresholds', async () => {
		setDf(df([{used: 850, available: 150, percent: 85}]));
		expect((await checkInodeUsage({warn: 85, crit: 95})).code).toBe(1);
		setDf(df([{used: 950, available: 50, percent: 95}]));
		expect((await checkInodeUsage({warn: 85, crit: 95})).code).toBe(2);
	});

	test('lists every breaching filesystem', async () => {
		setDf(
			df([
				{used: 960, available: 40, percent: 96, mount: '/'},
				{
					device: '/dev/sdb1',
					used: 900,
					available: 100,
					percent: 90,
					mount: '/var',
				},
			]),
		);
		const result = await checkInodeUsage({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('/ 96% used');
		expect(result.message).toContain('/var 90% used');
	});

	test('skips synthetic filesystems by default', async () => {
		setDf(
			df([{}, {device: 'tmpfs', type: 'tmpfs', mount: '/run', percent: 100}]),
		);
		const result = await checkInodeUsage({});
		expect(result.message).not.toContain('/run');
	});

	test('explicit mount or type includes synthetic filesystems', async () => {
		setDf(df([{device: 'tmpfs', type: 'tmpfs', mount: '/run', percent: 100}]));
		expect((await checkInodeUsage({mounts: '/run'})).code).toBe(2);
		expect((await checkInodeUsage({filesystems: 'tmpfs'})).code).toBe(2);
	});

	test('applies mount, type, and exclude filters independently', async () => {
		setDf(
			df([
				{},
				{device: '/dev/sdb1', type: 'xfs', mount: '/data', percent: 99},
				{device: '/dev/sdc1', mount: '/mnt/backup', percent: 99},
			]),
		);
		const result = await checkInodeUsage({
			mounts: '/,/data',
			filesystems: 'ext4,xfs',
			exclude: '/mnt',
		});
		expect(result.message).toContain('/data 99% used');
		expect(result.message).not.toContain('/mnt/backup');
		expect(result.performanceData).toHaveLength(8);
	});

	test('UNKNOWN when filters match nothing', async () => {
		setDf(df([{}]));
		const result = await checkInodeUsage({mounts: '/nonexistent'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no filesystem matched');
		const typeResult = await checkInodeUsage({filesystems: 'zfs'});
		expect(typeResult.message).toContain('filesystems=zfs');
	});

	test('rejects invalid thresholds and reversed ranges', async () => {
		const invalid = await checkInodeUsage({warn: 'high', crit: 101});
		expect(invalid.code).toBe(3);
		expect(invalid.message).toContain(
			'warn must be a number between 0 and 100',
		);
		expect(invalid.message).toContain(
			'crit must be a number between 0 and 100',
		);
		expect((await checkInodeUsage({warn: 90, crit: 80})).message).toContain(
			'crit (80) must not be below warn (90)',
		);
		expect(execFileMock).not.toHaveBeenCalled();
	});

	test('uses defaults for empty parameters', async () => {
		setDf(df([{}]));
		const result = await checkInodeUsage({
			warn: '',
			crit: '',
			mounts: '',
			filesystems: '',
			exclude: '',
		});
		expect(result.code).toBe(0);
		expect(result.performanceData?.[0]).toMatchObject({warn: '85', crit: '95'});
	});

	test('UNKNOWN when df output cannot be parsed', async () => {
		setDf('df: no file systems processed');
		const result = await checkInodeUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not parse df inode output');
	});

	test('UNKNOWN when df fails', async () => {
		setDfFailure('df: cannot stat');
		const result = await checkInodeUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('df failed - df failed');
	});

	test('falls back to error message when df has no stderr', async () => {
		setDfFailure('spawn df ENOENT', 'message');
		const result = await checkInodeUsage({});
		expect(result.message).toContain('df failed - spawn df ENOENT');
	});

	test('reports a failure without error details', async () => {
		setDfFailure('ignored', 'bare');
		const result = await checkInodeUsage({});
		expect(result.message).toContain('df failed - unknown error');
	});

	test('uses root and sanitized labels for unusual mountpoints', async () => {
		setDf(df([{mount: '/very/long/mountpoint/name/that/is/long'}]));
		const result = await checkInodeUsage({});
		expect(result.performanceData?.[0]?.label).toBe('inode_very_long_mountp');
		setDf(df([{mount: 'volume-1 data'}]));
		const result2 = await checkInodeUsage({});
		expect(result2.performanceData?.[0]?.label).toBe('inode_volume_1_data');
		setDf(df([{mount: '/'}]));
		const rootResult = await checkInodeUsage({});
		expect(rootResult.performanceData?.[0]?.label).toBe('inode_root');
	});
});
