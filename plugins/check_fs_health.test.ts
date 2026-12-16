import {
	checkFsHealth,
	countZombies,
	findReadOnlyMounts,
	meta,
	parseFailedUnits,
} from './check_fs_health';

jest.mock('child_process', () => ({execFile: jest.fn()}));
jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = require('child_process').execFile as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

type ExecResult = {
	stdout?: string;
	/** The tool ran and complained on stderr (the usual failure). */
	stderr?: string;
	/** The tool could not be spawned: the error carries a message but no stderr. */
	message?: string;
	/** The rejection is not an Error and carries neither stderr nor a message. */
	opaque?: boolean;
};

/**
 * Build the rejection a promisified `execFile` would see for a failing tool.
 * The three shapes matter because the plugin formats the failure with
 * `err.stderr ?? err.message ?? <fallback>`.
 */
const toExecError = (entry: ExecResult): unknown => {
	if (entry.opaque) {
		return {code: 'ENOENT'};
	}
	return Object.assign(new Error(entry.message ?? 'command failed'), {
		stderr: entry.stderr,
	});
};

const setExec = (results: Record<string, ExecResult>): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			const key = args[0] ?? '';
			const entry = results[key];
			if (entry?.stderr || entry?.message || entry?.opaque) {
				cb(toExecError(entry) as Error, {stdout: '', stderr: ''});
				return;
			}
			cb(null, {stdout: entry?.stdout ?? '', stderr: ''});
		},
	);
};

const HEALTHY_MOUNTS = [
	'/dev/mapper/vg-root / ext4 rw,relatime,errors=remount-ro 0 0',
	'/dev/sdg2 /boot ext4 rw,relatime 0 0',
	'tmpfs /run tmpfs rw,nosuid,nodev 0 0',
	'tmpfs /run/credentials/systemd-cryptsetup@root.service tmpfs ro,nosuid,nodev 0 0',
].join('\n');

describe('check_fs_health', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-fs-health');
		expect(meta.usage.shell).toContain('./check_nest.sh check-fs-health');
	});

	test('errors=remount-ro on a healthy rw mount is not a finding', () => {
		expect(findReadOnlyMounts(HEALTHY_MOUNTS)).toEqual([]);
	});

	test('a genuinely read-only block device is found', () => {
		const mounts = '/dev/sda1 /data ext4 ro,relatime 0 0';
		expect(findReadOnlyMounts(mounts)).toEqual(['/data (/dev/sda1)']);
	});

	test('a read-only tmpfs is ignored, since systemd mounts those legitimately', () => {
		expect(
			findReadOnlyMounts('tmpfs /run/credentials/x tmpfs ro,nosuid 0 0'),
		).toEqual([]);
	});

	test('counts zombies from ps stat output', () => {
		expect(countZombies('S\nR\nZ\nZs\n I')).toBe(2);
	});

	test('parses failed unit names', () => {
		expect(
			parseFailedUnits(
				'● foo.service loaded failed failed Exited\n● bar.timer loaded failed failed',
			),
		).toEqual(['foo.service', 'bar.timer']);
	});

	test('OK when nothing is wrong', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stdout: 'S\nR\nS\n'},
			'list-units': {stdout: ''},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('no read-only mounts');
	});

	test('CRITICAL on a read-only data mount', async () => {
		fsMock.readFileSync.mockReturnValue(
			'/dev/mapper/vg-data /data ext4 ro,relatime 0 0',
		) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('/data (/dev/mapper/vg-data)');
	});

	test('WARNING for a few zombies, CRITICAL past zombieCrit', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {stdout: 'Z\nZ\n'}, 'list-units': {stdout: ''}});
		expect((await checkFsHealth({zombieWarn: 1, zombieCrit: 5})).code).toBe(1);
		expect((await checkFsHealth({zombieWarn: 1, zombieCrit: 2})).code).toBe(2);
	});

	test('CRITICAL on failed units', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stdout: 'S\n'},
			'list-units': {stdout: '● broken.service loaded failed failed\n'},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('broken.service');
	});

	test('checks can be switched off individually', async () => {
		fsMock.readFileSync.mockReturnValue(
			'/dev/sda1 /data ext4 ro,relatime 0 0',
		) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({checkReadOnly: false});
		expect(result.code).toBe(0);
		expect(
			result.performanceData?.some((p) => p.label === 'readonly_mounts'),
		).toBe(false);
	});

	test('unreadable /proc/mounts is UNKNOWN, not a silent pass or a false CRIT', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('nope');
		});
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('cannot read /proc/mounts');
	});

	test('a non-Error rejection from /proc/mounts is still reported', async () => {
		// The plugin stringifies a rejection that is not an Error instance.
		const notAnError = 'procfs unmounted' as unknown as Error;
		fsMock.readFileSync.mockImplementation(() => {
			throw notAnError;
		});
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: cannot read /proc/mounts (procfs unmounted)',
		);
	});

	test('missing ps is UNKNOWN with no zombie perfdata, not CRITICAL', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stderr: 'ps: command not found\n'},
			'list-units': {stdout: ''},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'cannot count zombies (ps: command not found)',
		);
		expect(result.performanceData?.some((p) => p.label === 'zombies')).toBe(
			false,
		);
	});

	test('ps failure without stderr falls back to the error message', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {message: 'spawn ps ENOENT'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('cannot count zombies (spawn ps ENOENT)');
	});

	test('ps failure with neither stderr nor message uses the generic hint', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {opaque: true}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('cannot count zombies (ps failed)');
	});

	test('missing systemctl is UNKNOWN even when real findings exist', async () => {
		fsMock.readFileSync.mockReturnValue(
			'/dev/sda1 /data ext4 ro,relatime 0 0',
		) as never;
		setExec({
			'-eo': {stdout: 'S\n'},
			'list-units': {stderr: 'System has not been booted with systemd\n'},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('cannot list failed units');
		expect(
			result.performanceData?.some((p) => p.label === 'failed_units'),
		).toBe(false);
	});

	test('systemctl failure without stderr falls back to the error message', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stdout: 'S\n'},
			'list-units': {message: 'spawn systemctl ENOENT'},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'cannot list failed units (spawn systemctl ENOENT)',
		);
	});

	test('systemctl failure with neither stderr nor message uses the generic hint', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {opaque: true}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'cannot list failed units (systemctl failed)',
		);
	});

	test('more than five failed units are truncated with a remainder count', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		const units = Array.from(
			{length: 7},
			(_unused, i) => `unit${i}.service loaded failed failed Description`,
		).join('\n');
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: units}});
		const result = await checkFsHealth({});
		expect(result.code).toBe(2);
		expect(result.message).toContain(
			'failed units: unit0.service,unit1.service,unit2.service,unit3.service,unit4.service (+2)',
		);
		expect(
			result.performanceData?.find((p) => p.label === 'failed_units'),
		).toEqual(expect.objectContaining({value: 7}));
	});

	test('failed units without the leading bullet parse too', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stdout: 'S\n'},
			'list-units': {
				stdout: 'nginx.service loaded failed failed Application\n\n',
			},
		});
		const result = await checkFsHealth({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('failed units: nginx.service');
	});

	test('boolean parameters accept the textual forms the API sends', async () => {
		fsMock.readFileSync.mockReturnValue(
			'/dev/sda1 /data ext4 ro,relatime 0 0',
		) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});

		const yes = await checkFsHealth({
			checkReadOnly: 'yes',
			checkZombies: '1',
			checkFailedUnits: 'TRUE',
		});
		expect(yes.code).toBe(2);
		expect(yes.message).toContain('/data (/dev/sda1)');

		const no = await checkFsHealth({
			checkReadOnly: 'no',
			checkZombies: '0',
			checkFailedUnits: 'FALSE',
		});
		expect(no.code).toBe(0);
		expect(no.performanceData).toEqual([]);
	});

	test('blank or unrecognised booleans fall back to the default (enabled)', async () => {
		fsMock.readFileSync.mockReturnValue(
			'/dev/sda1 /data ext4 ro,relatime 0 0',
		) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stdout: ''}});
		const blank = await checkFsHealth({checkReadOnly: '   '});
		expect(blank.code).toBe(2);
		const junk = await checkFsHealth({checkReadOnly: 'maybe'});
		expect(junk.code).toBe(2);
	});

	test('zombie sub-check can be switched off', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({
			'-eo': {stderr: 'ps: command not found'},
			'list-units': {stdout: ''},
		});
		const result = await checkFsHealth({checkZombies: false});
		expect(result.code).toBe(0);
		expect(result.performanceData?.some((p) => p.label === 'zombies')).toBe(
			false,
		);
	});

	test('failed-units sub-check can be switched off', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {stdout: 'S\n'}, 'list-units': {stderr: 'no systemd'}});
		const result = await checkFsHealth({checkFailedUnits: false});
		expect(result.code).toBe(0);
		expect(
			result.performanceData?.some((p) => p.label === 'failed_units'),
		).toBe(false);
	});

	test('malformed zombie thresholds fall back to the defaults', async () => {
		fsMock.readFileSync.mockReturnValue(HEALTHY_MOUNTS) as never;
		setExec({'-eo': {stdout: 'Z\nS\n'}, 'list-units': {stdout: ''}});
		const result = await checkFsHealth({zombieWarn: 'many', zombieCrit: -1});
		expect(result.code).toBe(1);
		expect(result.message).toBe('WARNING: 1 zombie process(es)');
	});

	test('mounts lines with too few fields are ignored', () => {
		const mounts = [
			'# comment',
			'proc',
			'/dev/sda1 /data',
			'/dev/sda1 /data ext4',
			'/dev/sdb1 /backup ext4 ro,relatime 0 0',
		].join('\n');
		expect(findReadOnlyMounts(mounts)).toEqual(['/backup (/dev/sdb1)']);
	});
});
