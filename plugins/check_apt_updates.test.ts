import {execFile} from 'child_process';
import {checkAptUpdates, meta, parseUpgradable} from './check_apt_updates';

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

const setFailure = (stderr: string, stdout = ''): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) =>
			cb(Object.assign(new Error('apt failed'), {stderr, stdout}), {
				stdout,
				stderr,
			}),
	);
};

const LIST = [
	'Listing...',
	'curl/stable 8.5.0-1+deb13u2 amd64 [upgradable from: 8.5.0-1]',
	'openssl/stable-security 3.5.1-1+deb13u1 amd64 [upgradable from: 3.5.0-1]',
].join('\n');

describe('check_apt_updates', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-apt-updates');
		expect(meta.usage.shell).toContain('./check_nest.sh check-apt-updates');
	});

	test('parses package name and suite, dropping the Listing header', () => {
		expect(parseUpgradable(LIST)).toEqual([
			{name: 'curl', suite: 'stable', isSecurity: false},
			{name: 'openssl', suite: 'stable-security', isSecurity: true},
		]);
	});

	test('ignores warnings and lines that are not upgradable', () => {
		expect(
			parseUpgradable(
				'W: Failed to fetch\nListing...\nfoo/stable 1.0 amd64 [upgradable from: 0.9]\nbar/stable 2.0 amd64 (installed: 2.0)',
			),
		).toEqual([{name: 'foo', suite: 'stable', isSecurity: false}]);
	});

	test('OK below the warn threshold', async () => {
		setStdout(LIST);
		const result = await checkAptUpdates({warn: 5, crit: 20});
		expect(result.code).toBe(0);
		expect(result.message).toContain('2 pending update(s) (1 security)');
	});

	test('WARNING at the warn threshold', async () => {
		setStdout(LIST);
		expect((await checkAptUpdates({warn: 2, crit: 20})).code).toBe(1);
	});

	test('CRITICAL at the crit threshold', async () => {
		setStdout(LIST);
		expect((await checkAptUpdates({warn: 1, crit: 2})).code).toBe(2);
	});

	test('securityOnly counts only security suites', async () => {
		setStdout(LIST);
		const result = await checkAptUpdates({securityOnly: true});
		expect(result.code).toBe(2);
		expect(result.message).toContain('1 pending update(s)');
		expect(result.message).toContain('openssl');
	});

	test('securityOnly with nothing pending is OK', async () => {
		setStdout('Listing...\n');
		expect((await checkAptUpdates({securityOnly: true})).code).toBe(0);
	});

	test('no updates is OK', async () => {
		setStdout('Listing...\n');
		const result = await checkAptUpdates({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('0 pending update(s)');
	});

	test('UNKNOWN when apt fails and yields nothing usable', async () => {
		setFailure('E: Could not get lock /var/lib/dpkg/lock-frontend');
		const result = await checkAptUpdates({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('Could not get lock');
	});

	test('salvages output when apt exits non-zero but printed a list', async () => {
		setFailure('W: some broken source', LIST);
		const result = await checkAptUpdates({warn: 5});
		expect(result.code).toBe(0);
		expect(result.message).toContain('2 pending update(s)');
	});

	test('reports total, counted and security counts separately', async () => {
		setStdout(LIST);
		const perf = (await checkAptUpdates({securityOnly: true}))
			.performanceData as Array<{label: string; value: number}>;
		expect(perf.find((p) => p.label === 'apt_updates')?.value).toBe(1);
		expect(perf.find((p) => p.label === 'apt_updates_security')?.value).toBe(1);
		expect(perf.find((p) => p.label === 'apt_updates_total')?.value).toBe(2);
	});

	test('a suite from a URI still counts as security', () => {
		expect(
			parseUpgradable(
				'Listing...\nlibssl3/deb.debian.org/debian-security 3.5.1-1 amd64 [upgradable from: 3.5.0-1]',
			),
		).toEqual([
			{
				name: 'libssl3',
				suite: 'deb.debian.org/debian-security',
				isSecurity: true,
			},
		]);
	});

	test('a line without a suite separator keeps the whole first field', () => {
		expect(
			parseUpgradable(
				'Listing...\ncurl 8.5.0-1+deb13u2 amd64 [upgradable from: 8.5.0-1]',
			),
		).toEqual([{name: 'curl', suite: '', isSecurity: false}]);
	});

	test('securityOnly accepts the textual spellings', async () => {
		setStdout(LIST);
		for (const value of ['1', 'true', 'yes', ' YES ']) {
			expect((await checkAptUpdates({securityOnly: value})).code).toBe(2);
		}
		for (const value of ['0', 'false', 'no', '']) {
			expect((await checkAptUpdates({securityOnly: value})).code).toBe(0);
		}
	});

	test('a non-numeric threshold falls back to the default', async () => {
		setStdout(LIST);
		// warn=many is rejected, so the default warn of 5 applies: 2 < 5 -> OK.
		const result = await checkAptUpdates({warn: 'many', crit: -1});
		expect(result.code).toBe(0);
		expect(result.message).toContain('2 pending update(s)');
	});

	test('lists at most five packages and summarises the rest', async () => {
		setStdout(
			[
				'Listing...',
				...['curl', 'openssl', 'bash', 'sudo', 'vim', 'git', 'wget'].map(
					(name, i) => `${name}/stable 1.${i}-1 amd64 [upgradable from: 1.0-1]`,
				),
			].join('\n'),
		);
		const result = await checkAptUpdates({warn: 10, crit: 20});
		expect(result.code).toBe(0);
		expect(result.message).toContain(
			'7 pending update(s): curl, openssl, bash, sudo, vim, +2 more',
		);
	});

	test('failure with only an Error message still names the cause', async () => {
		execFileMock.mockImplementation(
			(
				_cmd: string,
				_args: string[],
				_opts: unknown,
				cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
			) => cb(new Error('apt: spawn ENOENT'), {stdout: '', stderr: ''}),
		);
		const result = await checkAptUpdates({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('apt list failed - apt: spawn ENOENT');
	});

	test('failure with neither stderr nor message is still reported', async () => {
		execFileMock.mockImplementation(
			(
				_cmd: string,
				_args: string[],
				_opts: unknown,
				cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
			) => cb({} as unknown as Error, {stdout: '', stderr: ''}),
		);
		const result = await checkAptUpdates({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('apt list failed - unknown error');
	});

	test('unparseable output on a non-zero exit is not salvaged', async () => {
		setFailure(
			'E: The list of sources could not be read.',
			'Listing...\nW: some warning\nE: another problem',
		);
		const result = await checkAptUpdates({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not be read');
	});

	test('securityOnly with security updates below warn is still CRITICAL', async () => {
		setStdout(LIST);
		const result = await checkAptUpdates({
			warn: 100,
			crit: 100,
			securityOnly: true,
		});
		expect(result.code).toBe(2);
		expect(result.message).toContain('1 pending update(s) (1 security)');
	});
});
