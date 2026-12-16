import {execFile} from 'child_process';
import {checkProcesses, meta, parsePsOutput} from './check_processes';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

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
			cb(Object.assign(new Error('ps failed'), {stderr}), {stdout: '', stderr}),
	);
};

/** Failure where ps reports nothing on stderr, so only `error.message` is usable. */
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
		) => cb({code: 127} as unknown as Error, {stdout: '', stderr: ''}),
	);
};

const PS = [
	'    1 systemd',
	'  823 sshd /usr/sbin/sshd -D -oCiphers=a',
	'  900 dockerd /usr/bin/dockerd -H fd:// --containerd=/run/containerd.sock',
	' 1234 node /usr/bin/nest --configPath /etc/nest/nest.conf',
].join('\n');

describe('check_processes', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-processes');
		expect(meta.usage.shell).toContain('./check_nest.sh check-processes');
	});

	test('parses pid, comm and args', () => {
		const procs = parsePsOutput(PS);
		expect(procs).toHaveLength(4);
		expect(procs[1]).toEqual({
			pid: 823,
			comm: 'sshd',
			args: '/usr/sbin/sshd -D -oCiphers=a',
		});
	});

	test('handles a process with no args', () => {
		expect(parsePsOutput('    1 systemd')[0]).toEqual({
			pid: 1,
			comm: 'systemd',
			args: '',
		});
	});

	test('skips blank lines, header lines and rows without a numeric pid', () => {
		// A trailing newline is normal for `ps`; the header appears when the
		// field list is used without the `=` suppression, and must not be
		// counted as a process.
		const raw = [
			'PID COMMAND     COMMAND',
			'   823 sshd /usr/sbin/sshd -D',
			'',
			'   ',
			'garbage-without-a-space',
			'  900 dockerd /usr/bin/dockerd -H fd://',
			'',
		].join('\n');
		expect(parsePsOutput(raw)).toEqual([
			{pid: 823, comm: 'sshd', args: '/usr/sbin/sshd -D'},
			{pid: 900, comm: 'dockerd', args: '/usr/bin/dockerd -H fd://'},
		]);
	});

	test('OK when the daemon is running', async () => {
		setStdout(PS);
		const result = await checkProcesses({pattern: '/usr/sbin/sshd'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 process(es) matching');
	});

	test('CRITICAL when nothing matches the required minimum', async () => {
		setStdout(PS);
		const result = await checkProcesses({pattern: 'nginx'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('0 process(es) matching "nginx"');
	});

	test('min=0 allows absence', async () => {
		setStdout(PS);
		expect((await checkProcesses({pattern: 'nginx', min: 0})).code).toBe(0);
	});

	test('WARNING above max', async () => {
		setStdout(`${PS}\n 2000 sshd /usr/sbin/sshd -D`);
		expect((await checkProcesses({pattern: 'sshd', max: 1})).code).toBe(1);
	});

	test('match=name only looks at the executable', async () => {
		setStdout(PS);
		// "nest" appears in the args of the nest process but not as a comm.
		expect((await checkProcesses({pattern: 'nest', match: 'name'})).code).toBe(
			2,
		);
		expect((await checkProcesses({pattern: 'node', match: 'name'})).code).toBe(
			0,
		);
	});

	test('regex patterns are supported', async () => {
		setStdout(PS);
		const result = await checkProcesses({
			pattern: 'dockerd|containerd',
			regex: true,
		});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 process(es)');
	});

	test('regex is accepted as a query-string boolean', async () => {
		setStdout(PS);
		// HTTP clients deliver "true"/"yes" strings rather than booleans.
		expect(
			(await checkProcesses({pattern: '^sshd$', regex: 'yes', match: 'name'}))
				.code,
		).toBe(0);
		expect(
			(await checkProcesses({pattern: 'dockerd|containerd', regex: ' TRUE '}))
				.code,
		).toBe(0);
		// Anything else is false, so the pattern stays a plain substring.
		expect(
			(await checkProcesses({pattern: 'dockerd|containerd', regex: 'off'}))
				.code,
		).toBe(2);
	});

	test('regex combined with match=name only matches the executable', async () => {
		setStdout(PS);
		const result = await checkProcesses({
			pattern: '^sshd$',
			regex: true,
			match: 'name',
		});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1 process(es) matching "^sshd$"');
		// The same anchored regex cannot match the full command line, which
		// carries arguments after the binary.
		expect(
			(await checkProcesses({pattern: '^sshd$', regex: true, match: 'full'}))
				.code,
		).toBe(2);
	});

	test('invalid min and max fall back to their defaults', async () => {
		setStdout(PS);
		// min=-1 is rejected (bounds are non-negative) so the default min=1
		// still makes the absence of nginx CRITICAL; max=abc falls back to 0,
		// which disables the upper bound.
		const result = await checkProcesses({
			pattern: 'nginx',
			min: '-1',
			max: 'abc',
		});
		expect(result.code).toBe(2);
		expect(result.message).toContain('(min=1)');
		const perf = result.performanceData ?? [];
		expect(perf[0]?.crit).toBe('1:');
		expect(perf[0]?.warn).toBeNull();
	});

	test('empty min and max use the defaults', async () => {
		setStdout(PS);
		const result = await checkProcesses({pattern: 'sshd', min: '', max: ''});
		expect(result.code).toBe(0);
		expect(result.message).toContain('(min=1)');
	});

	test('UNKNOWN on an invalid regex', async () => {
		setStdout(PS);
		const result = await checkProcesses({pattern: '[unclosed', regex: true});
		expect(result.code).toBe(3);
		expect(result.message).toContain('invalid regex');
	});

	test('exclude removes matching command lines', async () => {
		setStdout(`${PS}\n 3000 grep grep sshd`);
		const result = await checkProcesses({
			pattern: 'sshd',
			exclude: 'grep',
		});
		expect(result.message).toContain('1 process(es)');
	});

	test('UNKNOWN when pattern is missing', async () => {
		expect((await checkProcesses({})).code).toBe(3);
	});

	test('UNKNOWN when match target is invalid', async () => {
		expect((await checkProcesses({pattern: 'x', match: 'both'})).code).toBe(3);
	});

	test('perfdata uses Nagios range syntax for the min and max bounds', async () => {
		setStdout(PS);
		const perf =
			(await checkProcesses({pattern: 'sshd', min: 1, max: 3}))
				.performanceData ?? [];
		// `1:` alerts below 1, `~:3` alerts above 3.
		expect(perf[0]?.warn).toBe('~:3');
		expect(perf[0]?.crit).toBe('1:');
	});

	test('UNKNOWN when ps fails', async () => {
		setFailure('ps: error');
		expect((await checkProcesses({pattern: 'x'})).code).toBe(3);
	});

	test('falls back to the error message when ps writes nothing to stderr', async () => {
		setFailureNoStderr('spawn ps ENOENT');
		const result = await checkProcesses({pattern: 'x'});
		expect(result.code).toBe(3);
		expect(result.message).toBe('UNKNOWN: ps failed - spawn ps ENOENT');
	});

	test('falls back to a generic reason when the failure carries no details', async () => {
		setFailureWithoutErrorObject();
		const result = await checkProcesses({pattern: 'x'});
		expect(result.code).toBe(3);
		expect(result.message).toBe('UNKNOWN: ps failed - unknown error');
	});

	test('reports a regex failure that does not throw an Error object', async () => {
		setStdout(PS);
		// A value arriving from an untyped query string can throw while being
		// coerced to a string, in which case there is no Error to read.
		const failure: unknown = 'regex-conversion-failed';
		const hostile = {
			trim: () => ({
				toString() {
					throw failure;
				},
			}),
		};
		const result = await checkProcesses({
			pattern: hostile as unknown as string,
			regex: true,
		});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: invalid regex - regex-conversion-failed',
		);
	});
});
