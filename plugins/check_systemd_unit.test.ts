import {execFile} from 'child_process';
import {checkSystemdUnit, meta, parseSystemctlShow} from './check_systemd_unit';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

const block = (fields: Record<string, string>): string =>
	Object.entries(fields)
		.map(([k, v]) => `${k}=${v}`)
		.join('\n');

const showOutput = (units: Record<string, string>[]): string =>
	units.map((u) => block(u)).join('\n\n') + '\n';

const setStdout = (stdout: string): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => cb(null, {stdout, stderr: ''}),
	);
};

const setFailure = (stderr: string): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) =>
			cb(Object.assign(new Error('systemctl failed'), {stderr}), {
				stdout: '',
				stderr,
			}),
	);
};

/** Failure where systemctl reports nothing on stderr, so only `error.message` is usable. */
const setFailureNoStderr = (message: string): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => cb(new Error(message), {stdout: '', stderr: ''}),
	);
};

/** Failure where the child reports a bare exit-status object instead of an Error. */
const setFailureWithoutErrorObject = (): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => cb({code: 1} as unknown as Error, {stdout: '', stderr: ''}),
	);
};

describe('check_systemd_unit', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-systemd-unit');
		expect(meta.usage.shell).toContain('./check_nest.sh check-systemd-unit');
	});

	test('parses blank-line separated blocks', () => {
		const parsed = parseSystemctlShow(
			showOutput([
				{
					Id: 'ssh.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
				{Id: 'docker.service', LoadState: 'loaded', ActiveState: 'inactive'},
			]),
		);
		expect(parsed).toHaveLength(2);
		expect(parsed[1]).toMatchObject({
			id: 'docker.service',
			activeState: 'inactive',
		});
	});

	test('ignores lines without a key and defaults absent fields to empty', () => {
		// Real systemctl output can carry a stray status line, and a not-found
		// unit reports only some of the requested properties.
		const parsed = parseSystemctlShow(
			['# systemd 252', 'ActiveState=inactive'].join('\n') +
				'\n\n' +
				'=weird\nSubState=dead',
		);
		expect(parsed).toEqual([
			{
				id: '',
				loadState: '',
				activeState: 'inactive',
				subState: '',
				unitFileState: '',
			},
			{
				id: '',
				loadState: '',
				activeState: '',
				subState: 'dead',
				unitFileState: '',
			},
		]);
	});

	test('returns no records for empty output', () => {
		expect(parseSystemctlShow('')).toEqual([]);
		expect(parseSystemctlShow('\n\n   \n')).toEqual([]);
	});

	test('OK when every unit is active', async () => {
		setStdout(
			showOutput([
				{Id: 'ssh.service', LoadState: 'loaded', ActiveState: 'active'},
				{Id: 'docker.service', LoadState: 'loaded', ActiveState: 'active'},
			]),
		);
		const result = await checkSystemdUnit({
			units: 'ssh.service,docker.service',
		});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 2 unit(s) active');
	});

	test('CRITICAL when one unit is inactive', async () => {
		setStdout(
			showOutput([
				{
					Id: 'ssh.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
				{
					Id: 'nginx.service',
					LoadState: 'loaded',
					ActiveState: 'failed',
					SubState: 'failed',
				},
			]),
		);
		const result = await checkSystemdUnit({units: 'ssh.service,nginx.service'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('nginx.service: failed/failed');
	});

	test('a missing unit is reported as not-found, not as stopped', async () => {
		setStdout(
			showOutput([
				{Id: 'ssh.service', LoadState: 'loaded', ActiveState: 'active'},
				{Id: '', LoadState: 'not-found'},
			]),
		);
		const result = await checkSystemdUnit({units: 'ssh.service,ghost.service'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('ghost.service: not-found');
	});

	test('expect=inactive inverts the check', async () => {
		setStdout(
			showOutput([
				{Id: 'legacy.service', LoadState: 'loaded', ActiveState: 'inactive'},
			]),
		);
		expect(
			(await checkSystemdUnit({units: 'legacy.service', expect: 'inactive'}))
				.code,
		).toBe(0);
	});

	test('UNKNOWN when units is missing', async () => {
		const result = await checkSystemdUnit({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('units parameter is required');
	});

	test('UNKNOWN on an invalid expect value', async () => {
		const result = await checkSystemdUnit({
			units: 'a.service',
			expect: 'running',
		});
		expect(result.code).toBe(3);
		expect(result.message).toContain('expect must be one of');
	});

	test('UNKNOWN when systemctl fails', async () => {
		setFailure('System has not been booted with systemd');
		const result = await checkSystemdUnit({units: 'a.service'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('System has not been booted with systemd');
	});

	test('falls back to the error message when systemctl writes nothing to stderr', async () => {
		setFailureNoStderr('spawn systemctl ENOENT');
		const result = await checkSystemdUnit({units: 'a.service'});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: systemctl failed - spawn systemctl ENOENT',
		);
	});

	test('falls back to a generic reason when the failure carries no details', async () => {
		setFailureWithoutErrorObject();
		const result = await checkSystemdUnit({units: 'a.service'});
		expect(result.code).toBe(3);
		expect(result.message).toBe('UNKNOWN: systemctl failed - unknown error');
	});

	test('UNKNOWN when systemctl exits 0 but prints nothing', async () => {
		setStdout('');
		const result = await checkSystemdUnit({units: 'a.service'});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: could not parse systemctl show output',
		);
	});

	test('matches an alias block by position when the Id differs', async () => {
		// `systemctl show sshd.service` resolves the alias and reports the real
		// unit in Id, so the record is not keyed under the requested name.
		setStdout(
			showOutput([
				{
					Id: 'ssh.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
			]),
		);
		const result = await checkSystemdUnit({units: 'sshd.service'});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1 unit(s) active');
		expect(result.performanceData).toEqual([
			{label: 'unit_sshd_service', value: 1, uom: ''},
		]);
	});

	test('keys surplus unnamed blocks positionally', async () => {
		// systemctl emits extra blocks (aliases / Following= units) beyond the
		// requested list; an unnamed extra block must not crash the mapping.
		setStdout(
			showOutput([
				{
					Id: 'ssh.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
				{LoadState: 'loaded', ActiveState: 'active'},
			]),
		);
		const result = await checkSystemdUnit({units: 'ssh.service'});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1 unit(s) active');
	});

	test('sanitises unit names for perfdata labels', async () => {
		setStdout(
			showOutput([
				{
					Id: 'getty@tty1.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
				{
					Id: 'very-long-unit-name-that-exceeds-forty-chars.service',
					LoadState: 'loaded',
					ActiveState: 'active',
					SubState: 'running',
				},
			]),
		);
		const perf =
			(
				await checkSystemdUnit({
					units:
						'getty@tty1.service,very-long-unit-name-that-exceeds-forty-chars.service',
				})
			).performanceData ?? [];
		expect(perf.map((p) => p.label)).toEqual([
			'unit_getty_tty1_service',
			'unit_very_long_unit_name_that_exceeds_forty_c',
		]);
	});

	test('emits one flag per requested unit', async () => {
		setStdout(
			showOutput([
				{Id: 'ssh.service', LoadState: 'loaded', ActiveState: 'active'},
				{Id: 'docker.service', LoadState: 'loaded', ActiveState: 'active'},
			]),
		);
		const perf =
			(await checkSystemdUnit({units: 'ssh.service,docker.service'}))
				.performanceData ?? [];
		expect(perf).toEqual([
			{label: 'unit_ssh_service', value: 1, uom: ''},
			{label: 'unit_docker_service', value: 1, uom: ''},
		]);
	});
});
