import type {Stats} from 'fs';
import fs from 'fs';
import {
	checkLogPattern,
	meta,
	rememberFinding,
	rememberedCount,
	resetFindings,
} from './check_log_pattern';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

const FD_CONFIG = 4;
const FD_LOG = 5;

const CONFIG_PATH = `${__dirname}/configs/logcheck.conf`;
const LOG_PATH = '/var/log/docker_update-docker-mc-server.log';

/**
 * A Stats object. Cast through Stats because jest's typed fs mock resolves
 * statSync to its bigint overload, so a plain object will not typecheck.
 */
const stats = (overrides: Partial<Stats> = {}): Stats =>
	({
		isFile: () => true,
		size: 100,
		uid: 0,
		mode: 0o600,
		...overrides,
	}) as Stats;

type Fixture = {
	/** Contents of the config file. */
	config?: string;
	/** Contents of the single log file the fixture exposes. */
	log?: string;
	/** Entries readdirSync returns for a globbed directory. */
	dirEntries?: string[];
	configStats?: Partial<Stats>;
	logStats?: Partial<Stats>;
	/** uid reported by /proc/self/status. */
	procUid?: string;
};

/**
 * Wire the fs mocks to a coherent filesystem.
 *
 * openSync is shared by /proc/self/status, the config file and the log files, so
 * it dispatches on path rather than being stubbed to one descriptor.
 */
const setFixture = ({
	config = '',
	log = '',
	dirEntries,
	configStats = {},
	logStats = {},
	procUid = '0\t0\t0\t0',
}: Fixture): void => {
	fsMock.openSync.mockImplementation(((file: string) => {
		if (file === CONFIG_PATH) {
			return FD_CONFIG;
		}
		// Any path under /var/log is the fixture log, so a glob that expands to
		// several files can be exercised without naming each one.
		if (file.startsWith('/var/log/')) {
			return FD_LOG;
		}
		throw Object.assign(
			new Error(`ENOENT: no such file or directory: ${file}`),
			{
				code: 'ENOENT',
			},
		);
	}) as typeof fs.openSync);

	// readFileSync serves both /proc/self/status (the uid oracle) and the config
	// file, so it dispatches on path.
	fsMock.readFileSync.mockImplementation(((
		file: Parameters<typeof fs.readFileSync>[0],
	) => {
		if (file === '/proc/self/status') {
			return `Name:\tnest\nUid:\t${procUid}\nGid:\t0\t0\t0\t0\n`;
		}
		if (file === CONFIG_PATH) {
			return config;
		}
		throw new Error(
			`ENOENT: no such file or directory, open '${String(file)}'`,
		);
	}) as typeof fs.readFileSync);

	// Position-aware so a read loop advances through the log instead of serving
	// the same bytes forever, which is what makes the tail-window tests mean
	// what they claim to mean.
	fsMock.readSync.mockImplementation(((
		fd: number,
		buffer: Buffer,
		offset: number,
		length: number,
		position: number | null,
	): number => {
		if (fd !== FD_LOG) {
			return 0;
		}
		const from = position ?? 0;
		const slice = log.slice(from, from + length);
		buffer.write(slice, offset);
		return Buffer.byteLength(slice);
	}) as typeof fs.readSync);

	fsMock.statSync.mockReturnValue(stats(configStats)) as never;
	fsMock.fstatSync.mockReturnValue(
		stats({size: Buffer.byteLength(log), ...logStats}),
	) as never;
	// The typed fs mock resolves readdirSync to its Dirent overload, so the
	// string list is narrowed at the argument position, not the call result.
	fsMock.readdirSync.mockReturnValue((dirEntries ?? []) as never);
	fsMock.closeSync.mockReturnValue(undefined);
};

/** Minimal profile pointing at the fixture's single log file. */
const profileConfig = (settings = ''): string =>
	`[docker-update]\nlabel = Docker stack updates\nfile = ${LOG_PATH}\nmode = regex\nignoreCase = false\ncrit = ^ERROR: build failed\nwarn = ^WARN:\nignore = ignored$\n${settings}`;

const run = (params: Parameters<typeof checkLogPattern>[0] = {}) =>
	checkLogPattern({profile: 'docker-update', ...params});

beforeEach(() => {
	jest.clearAllMocks();
	resetFindings();
	setFixture({config: profileConfig(), log: 'ERROR: build failed\n'});
});

describe('meta', () => {
	test('declares every parameter the handler reads', () => {
		const declared = meta.params.map((param) => param.name);
		for (const name of [
			'profile',
			'configPath',
			'tailBytes',
			'wholeFile',
			'maxBytes',
			'maxFiles',
			'crit',
			'warn',
			'ignore',
			'critMin',
			'warnMin',
			'showLines',
		]) {
			expect(declared).toContain(name);
		}
	});

	test('profile is the only required parameter', () => {
		const required = meta.params
			.filter((param) => param.required)
			.map((param) => param.name);
		expect(required).toEqual(['profile']);
	});

	test('no default can break the admin preset editor', () => {
		// The editor cannot save a value containing a newline or '#'.
		for (const param of meta.params) {
			if (param.default === undefined) {
				continue;
			}
			expect(param.default).not.toMatch(/[\n#]/);
		}
	});
});

describe('happy paths', () => {
	test('CRITICAL with counts, perfdata and NEW labels', () => {
		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed\nERROR: build failed\nnoise\n',
		});
		const result = run();
		expect(result.code).toBe(2);
		expect(result.message).toContain('CRITICAL: Docker stack updates:');
		expect(result.message).toContain("'ERROR: build failed' x2 [NEW]");
		expect(result.message).toContain(
			'1 new, 0 known finding(s) across 1 file(s)',
		);
		expect(result.performanceData).toEqual([
			{label: 'files', value: 1, uom: ''},
			{label: 'matches', value: 2, uom: ''},
			{label: 'crit', value: 2, uom: ''},
			{label: 'warn', value: 0, uom: ''},
			{label: 'new', value: 1, uom: ''},
			{label: 'known', value: 0, uom: ''},
		]);
	});

	test('the same finding is KNOWN on the next run and stays CRITICAL', () => {
		run();
		const second = run();
		expect(second.code).toBe(2);
		expect(second.message).toContain('0 new, 1 known finding(s)');
		expect(second.message).not.toContain('[NEW]');
	});

	test('WARNING when only warn rules match', () => {
		setFixture({config: profileConfig(), log: 'WARN: mild\nWARN: mild\n'});
		const result = run();
		expect(result.code).toBe(1);
		expect(result.message).toContain('WARNING: Docker stack updates:');
	});

	test('OK when nothing matches', () => {
		setFixture({config: profileConfig(), log: 'all quiet\n'});
		const result = run();
		expect(result.code).toBe(0);
		expect(result.message).toContain(
			'OK: Docker stack updates: no findings in 1 file(s)',
		);
	});

	test('an ignore rule outranks a crit rule', () => {
		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed\nERROR: build failed but this line is ignored\n',
		});
		const result = run();
		expect(result.message).toContain("'ERROR: build failed' x1");
		expect(result.message).not.toContain('ignored');
	});

	test('the message never contains a pipe', () => {
		// nest renders `message | perfdata`; a second pipe breaks the split.
		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed | injected\n',
		});
		const result = run();
		expect(result.message).not.toContain('|');
	});

	test('a long finding is truncated', () => {
		const long = `ERROR: build failed ${'x'.repeat(200)}`;
		setFixture({config: profileConfig(), log: `${long}\n`});
		const result = run();
		expect(result.message).toContain('\u2026');
		expect(result.message.length).toBeLessThan(400);
	});

	test('showLines limits how many findings are listed', () => {
		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed a\nERROR: build failed b\nERROR: build failed c\n',
		});
		const result = run({showLines: 1});
		expect(result.message.match(/'ERROR: build failed/g) ?? []).toHaveLength(1);
	});

	test('findings are ordered by severity then count', () => {
		setFixture({
			config: profileConfig(),
			log: 'WARN: a\nWARN: a\nWARN: a\nERROR: build failed\n',
		});
		const result = run();
		const first = result.message.indexOf("'ERROR: build failed'");
		const second = result.message.indexOf("'WARN: a'");
		expect(first).toBeGreaterThan(-1);
		expect(second).toBeGreaterThan(first);
	});
});

describe('severity thresholds', () => {
	test('critMin above the match count falls through to WARNING', () => {
		setFixture({
			config: profileConfig('critMin = 5'),
			log: 'ERROR: build failed\nWARN: a\n',
		});
		expect(run().code).toBe(1);
	});

	test('critMin = 0 disables the critical tier instead of always firing', () => {
		setFixture({
			config: profileConfig('critMin = 0'),
			log: 'ERROR: build failed\n',
		});
		expect(run().code).toBe(0);
	});

	test('warnMin = 0 disables the warning tier', () => {
		setFixture({config: profileConfig('warnMin = 0'), log: 'WARN: a\n'});
		expect(run().code).toBe(0);
	});

	test('both tiers disabled reports OK while still counting matches', () => {
		setFixture({
			config: profileConfig('critMin = 0\nwarnMin = 0'),
			log: 'ERROR: build failed\nWARN: a\n',
		});
		const result = run();
		expect(result.code).toBe(0);
		expect(result.performanceData).toContainEqual({
			label: 'crit',
			value: 1,
			uom: '',
		});
	});
});

describe('rule modes', () => {
	test('contains mode matches a literal substring', () => {
		setFixture({
			config: `[c]\nlabel = C\nfile = ${LOG_PATH}\nmode = contains\ncrit = port is already allocated`,
			log: 'Error: port is already allocated\n',
		});
		const result = checkLogPattern({profile: 'c'});
		expect(result.code).toBe(2);
	});

	test('ignoreCase = false makes a contains rule case sensitive', () => {
		setFixture({
			config: `[c]\nlabel = C\nfile = ${LOG_PATH}\nmode = contains\nignoreCase = false\ncrit = PORT IS ALREADY ALLOCATED`,
			log: 'port is already allocated\n',
		});
		expect(checkLogPattern({profile: 'c'}).code).toBe(0);
	});

	test('a regex: prefix overrides a contains profile', () => {
		setFixture({
			config: `[c]\nlabel = C\nfile = ${LOG_PATH}\nmode = contains\ncrit = regex:^WARN: some\\w+ mild`,
			log: 'WARN: something mild\n',
		});
		expect(checkLogPattern({profile: 'c'}).code).toBe(2);
	});

	test('a contains: prefix overrides a regex profile', () => {
		setFixture({
			config: profileConfig('crit = contains:a+b'),
			log: 'has a+b inside\n',
		});
		expect(run().code).toBe(2);
	});

	test('extra rules from the request add to the profile', () => {
		setFixture({
			config: profileConfig(),
			log: 'WARN: mild\nERROR: build failed\n',
		});
		const result = run({crit: '^WARN: mild'});
		expect(result.code).toBe(2);
		expect(result.performanceData).toContainEqual({
			label: 'crit',
			value: 2,
			uom: '',
		});
	});

	test('an ignore from the request can suppress a configured rule', () => {
		setFixture({
			config: profileConfig(),
			log: 'WARN: mild\nERROR: build failed\n',
		});
		const result = run({crit: '^WARN: mild', ignore: 'mild,'});
		expect(result.performanceData).toContainEqual({
			label: 'crit',
			value: 1,
			uom: '',
		});
	});

	test('an invalid regex from the request is UNKNOWN', () => {
		const result = run({crit: '([a-z'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('crit regex');
		expect(result.message).toContain('is invalid');
	});
});

describe('config file security', () => {
	test('UNKNOWN when the config is group-writable', () => {
		setFixture({configStats: {mode: 0o660}});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('group- or other-writable');
		// /proc/self/status is still read for the uid oracle; what must not
		// happen is reading the config itself.
		expect(fsMock.readFileSync).not.toHaveBeenCalledWith(
			CONFIG_PATH,
			expect.anything(),
		);
	});

	test('UNKNOWN when the config is other-writable', () => {
		setFixture({configStats: {mode: 0o606}});
		expect(run().message).toContain('group- or other-writable');
	});

	test('UNKNOWN when the config is owned by someone else', () => {
		setFixture({configStats: {uid: 1000}});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('owned by uid 1000, expected 0');
	});

	test('UNKNOWN when the config is not a regular file', () => {
		setFixture({configStats: {isFile: () => false}});
		expect(run().message).toContain('is not a regular file');
	});

	test('UNKNOWN when the config exceeds the size limit', () => {
		setFixture({configStats: {size: 100 * 1024 + 1}});
		expect(run().message).toContain('above the 102400 byte limit');
	});

	test('UNKNOWN when the config cannot be read at all', () => {
		fsMock.statSync.mockImplementation(() => {
			throw new Error('EACCES: permission denied');
		});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not read');
		expect(result.message).toContain('EACCES: permission denied');
	});

	test('a non-Error throw from the read is still reported', () => {
		fsMock.statSync.mockImplementation(() => {
			// eslint-disable-next-line no-throw-literal
			throw 'bare string failure';
		});
		expect(run().message).toContain('bare string failure');
	});
});

describe('process uid oracle', () => {
	test('UNKNOWN when /proc/self/status cannot be read', () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('proc not mounted');
		});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not determine the process uid');
	});

	test('UNKNOWN when /proc/self/status has no Uid line', () => {
		fsMock.readFileSync.mockImplementation(((file: unknown) =>
			file === '/proc/self/status'
				? 'Name:\tnest\n'
				: profileConfig()) as typeof fs.readFileSync);
		expect(run().message).toContain('could not determine the process uid');
	});

	test('UNKNOWN when the Uid line is not a number', () => {
		setFixture({procUid: 'not-a-uid\t0\t0\t0'});
		expect(run().message).toContain('could not determine the process uid');
	});

	test('the uid from /proc/self/status is the one the config is checked against', () => {
		setFixture({procUid: '1234\t1234\t1234\t1234', configStats: {uid: 0}});
		expect(run().message).toContain('owned by uid 0, expected 1234');
	});
});

describe('configPath containment', () => {
	test.each([
		['absolute outside', '/etc/shadow'],
		['traversal', 'configs/../../etc/shadow'],
		['the configs directory itself', 'configs'],
		['empty string', ''],
		['sibling with the same prefix', 'configs-evil/logcheck.conf'],
	])('UNKNOWN for %s', async (_name, configPath) => {
		const result = run({configPath});
		expect(result.code).toBe(3);
		expect(result.message).toContain('must stay inside configs/');
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('an absolute path inside configs is accepted', () => {
		const result = run({configPath: CONFIG_PATH});
		expect(result.code).toBe(2);
	});

	test('a missing config inside configs is UNKNOWN', () => {
		const result = run({configPath: 'configs/absent.conf'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not read');
	});
});

describe('config parsing', () => {
	const bad = [
		[
			'a setting before any profile',
			'crit = x',
			'setting outside of a profile',
		],
		['an empty profile name', '[]\ncrit = x', 'empty profile name'],
		[
			'a duplicate profile',
			'[a]\nfile = /tmp/x\ncrit = y\n[a]\nfile = /tmp/x\ncrit = y',
			"duplicate profile 'a'",
		],
		['a profile with no file', '[a]\ncrit = x', 'has no file setting'],
		[
			'a profile with no rules',
			'[a]\nfile = /tmp/x',
			'has no ignore, warn or crit rules',
		],
		[
			'an unknown mode',
			'[a]\nfile = /tmp/x\ncrit = y\nmode = perl',
			'mode must be regex or contains',
		],
		[
			'an unknown ignoreCase',
			'[a]\nfile = /tmp/x\ncrit = y\nignoreCase = maybe',
			'ignoreCase must be true or false',
		],
		[
			'an unknown wholeFile',
			'[a]\nfile = /tmp/x\ncrit = y\nwholeFile = maybe',
			'wholeFile must be true or false',
		],
		[
			'a non-numeric threshold',
			'[a]\nfile = /tmp/x\ncrit = y\ncritMin = lots',
			'critMin needs a non-negative integer',
		],
		[
			'an unknown setting',
			'[a]\nfile = /tmp/x\ncrit = y\nwibble = 1',
			"unknown setting 'wibble'",
		],
		['a line without =', '[a]\nfile /tmp/x', 'expected key = value'],
		['an empty file path', '[a]\nfile =\ncrit = x', 'file needs a path'],
		['an empty rule', '[a]\nfile = /tmp/x\ncrit =', 'crit needs a pattern'],
		[
			'a relative log path',
			'[a]\nfile = logs/x.log\ncrit = x',
			'is not an absolute path',
		],
		[
			'a rule prefix with no pattern',
			'[a]\nfile = /tmp/x\ncrit = regex:',
			'has an empty pattern',
		],
		[
			'an invalid regex in the config',
			'[a]\nfile = /tmp/x\ncrit = [a-z',
			'is invalid',
		],
	];
	test.each(bad)('UNKNOWN for %s', (_name, body, expected) => {
		setFixture({config: body});
		const result = checkLogPattern({profile: 'a'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(expected);
	});

	test('an empty config file is UNKNOWN', () => {
		setFixture({config: ''});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('no profiles defined');
	});

	test('comments, blank lines and CRLF are tolerated', () => {
		setFixture({
			config: `# a comment\r\n\r\n[ a ]\r\nlabel = A\r\nfile = ${LOG_PATH}\r\ncrit = ERROR\r\n`,
			log: 'ERROR here\n',
		});
		expect(checkLogPattern({profile: 'a'}).code).toBe(2);
	});

	test('label defaults to the profile name', () => {
		setFixture({
			config: `[plain]\nfile = ${LOG_PATH}\ncrit = nothing-matches`,
			log: 'quiet\n',
		});
		expect(checkLogPattern({profile: 'plain'}).message).toContain('plain:');
	});

	test('an unknown profile lists the known ones', () => {
		setFixture({config: profileConfig()});
		const result = checkLogPattern({profile: 'nope'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			"profile 'nope' is not defined; known: docker-update",
		);
	});

	test('a numeric profile parameter is stringified', () => {
		const result = checkLogPattern({profile: 42});
		expect(result.message).toContain("profile '42' is not defined");
	});

	test('a missing profile parameter is UNKNOWN', () => {
		const result = checkLogPattern({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('profile parameter is required');
	});
});

describe('file selection', () => {
	test('a glob expands to every matching file', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/docker_update-*.log\ncrit = ERROR`,
			dirEntries: [
				'docker_update-docker-mc-server.log',
				'docker_update-docker-pi-hole.log',
				'docker_update-prune.log',
				'unrelated.txt',
			],
			log: 'ERROR: build failed\n',
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.message).toContain('across 3 file(s)');
	});

	test('glob metacharacters in the pattern are escaped', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/a+b*.log\ncrit = ERROR`,
			dirEntries: ['a+b-2026.log', 'axb-2026.log'],
			log: 'ERROR: build failed\n',
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.message).toContain('across 1 file(s)');
	});

	test('UNKNOWN when a glob matches nothing', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/absent-*.log\ncrit = ERROR`,
			dirEntries: ['other.log'],
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.code).toBe(3);
		expect(result.message).toContain("no file matches '/var/log/absent-*.log'");
	});

	test('UNKNOWN when the glob directory cannot be listed', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/docker_update-*.log\ncrit = ERROR`,
		});
		fsMock.readdirSync.mockImplementation(() => {
			throw new Error('EACCES: /var/log');
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('EACCES: /var/log');
	});

	test('UNKNOWN when more files match than maxFiles', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/docker_update-*.log\ncrit = ERROR\nmaxFiles = 2`,
			dirEntries: [
				'docker_update-a.log',
				'docker_update-b.log',
				'docker_update-c.log',
			],
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('matched 3 files, above maxFiles 2');
	});

	test('UNKNOWN when a log file is not a regular file', () => {
		setFixture({config: profileConfig(), logStats: {isFile: () => false}});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain(`${LOG_PATH} is not a regular file`);
		expect(fsMock.readSync).not.toHaveBeenCalledWith(
			FD_LOG,
			expect.anything(),
			expect.anything(),
			expect.anything(),
			expect.anything(),
		);
		// The rejection returns early, so without a finally covering it this
		// path leaked one descriptor per check. A monitoring server runs the
		// check every few minutes forever, so the leak is unbounded.
		expect(fsMock.closeSync).toHaveBeenCalledWith(FD_LOG);
	});

	test('the descriptor is closed when the read limit is hit', () => {
		setFixture({config: profileConfig('maxBytes = 10'), log: 'x'.repeat(100)});
		expect(run().code).toBe(3);
		expect(fsMock.closeSync).toHaveBeenCalledWith(FD_LOG);
	});

	test('a log file is opened with O_NONBLOCK so a FIFO cannot stall the loop', () => {
		run();
		const call = (fsMock.openSync as unknown as jest.Mock).mock.calls.find(
			([file]) => file === LOG_PATH,
		);
		const flags = call[1] as number;
		expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
		// O_RDONLY is 0, so masking against it is vacuous; excluding the write
		// modes is what proves the open is read-only.
		expect(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)).toBe(0);
	});

	test('UNKNOWN when a log file cannot be opened', () => {
		setFixture({config: profileConfig()});
		fsMock.openSync.mockImplementation(((file: string) => {
			throw new Error(`EACCES: permission denied, open '${file}'`);
		}) as typeof fs.openSync);
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('permission denied');
	});

	test('the descriptor is closed when fstat fails', () => {
		setFixture({config: profileConfig()});
		fsMock.fstatSync.mockImplementation(() => {
			throw new Error('fstat failed');
		});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('fstat failed');
		expect(fsMock.closeSync).toHaveBeenCalledWith(FD_LOG);
	});

	test('the descriptor is closed when the read fails', () => {
		setFixture({config: profileConfig(), log: 'ERROR: build failed\n'});
		fsMock.readSync.mockImplementation(() => {
			throw new Error('EIO: read error');
		});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('EIO: read error');
		expect(fsMock.closeSync).toHaveBeenCalledWith(FD_LOG);
	});
});

describe('read window', () => {
	test('wholeFile reads from the start', () => {
		setFixture({
			config: profileConfig('tailBytes = 10'),
			log: 'ERROR: build failed at the very start of the file\n',
		});
		expect(run({wholeFile: true}).code).toBe(2);
	});

	test('tailing excludes content before the window', () => {
		setFixture({
			config: profileConfig('tailBytes = 10'),
			log: 'ERROR: build failed at the very start of the file\n',
		});
		expect(run().code).toBe(0);
	});

	test('a partial first line inside a tail window is dropped', () => {
		setFixture({
			config: profileConfig(
				'tailBytes = 12\nignore = ^\nignore = .\ncrit = quiet',
			),
			log: 'ERROR: build failed\nquiet line\n',
		});
		// The window starts mid-line; the fragment must not be tested against an
		// anchored rule, so the first partial line is discarded.
		const result = run();
		expect(result.code).toBe(0);
	});

	test('maxBytes refuses a read above the ceiling', () => {
		setFixture({
			config: profileConfig('wholeFile = true\nmaxBytes = 1000'),
			log: 'ERROR: build failed\n'.repeat(200),
		});
		const result = run();
		expect(result.code).toBe(3);
		expect(result.message).toContain('above maxBytes 1000');
	});

	test('a tail window above maxBytes is refused too', () => {
		setFixture({
			config: profileConfig('tailBytes = 5000\nmaxBytes = 1000'),
			log: 'ERROR: build failed\n'.repeat(500),
		});
		expect(run().message).toContain('above maxBytes 1000');
	});

	test('a file that yields more than it declared is still capped', () => {
		// procfs and sysfs report a size they do not honour on read, so the loop
		// bound is what protects the process, not the size check.
		setFixture({
			config: profileConfig('wholeFile = true'),
			log: 'ERROR: build failed\n'.repeat(100),
			logStats: {size: 20},
		});
		const result = run();
		expect(result.code).toBe(2);
		// Only the declared 20 bytes were read, so the finding appears once.
		expect(result.message).toContain("'ERROR: build failed' x1");
	});

	test('a file that yields less than it declared stops at EOF', () => {
		// procfs and sysfs routinely report a size they do not honour, so the
		// loop must end on a zero-length read rather than on the declared size.
		setFixture({
			config: profileConfig('wholeFile = true'),
			log: 'ERROR: build failed\n',
			logStats: {size: 10_000},
		});
		const result = run();
		expect(result.code).toBe(2);
		expect(result.message).toContain("'ERROR: build failed' x1");
	});

	test('an empty file yields no lines and no findings', () => {
		setFixture({config: profileConfig(), log: ''});
		const result = run();
		expect(result.code).toBe(0);
		expect(result.message).toContain('no findings in 1 file(s)');
	});

	test('tailBytes = 0 reads nothing', () => {
		setFixture({config: profileConfig(), log: 'ERROR: build failed\n'});
		expect(run({tailBytes: 0}).code).toBe(0);
	});
});

describe('numeric parameter overrides', () => {
	test.each([
		'tailBytes',
		'maxBytes',
		'maxFiles',
		'critMin',
		'warnMin',
		'showLines',
	])(
		'%s rejects a non-integer instead of using the profile default',
		(name) => {
			const result = run({[name]: 'not-a-number'});
			expect(result.code).toBe(3);
			expect(result.message).toContain(
				`${name} must be a non-negative integer`,
			);
		},
	);

	test.each([
		'tailBytes',
		'maxBytes',
		'maxFiles',
		'critMin',
		'warnMin',
		'showLines',
	])('%s rejects a boolean', (name) => {
		expect(run({[name]: true}).message).toContain(
			'must be a non-negative integer',
		);
	});

	test.each([
		'tailBytes',
		'maxBytes',
		'maxFiles',
		'critMin',
		'warnMin',
		'showLines',
	])('%s rejects a negative number', (name) => {
		expect(run({[name]: -1}).message).toContain(
			'must be a non-negative integer',
		);
	});

	test('a numeric override is applied', () => {
		setFixture({
			config: profileConfig('critMin = 1'),
			log: 'ERROR: build failed\n',
		});
		expect(run({critMin: 5}).code).toBe(0);
	});

	test('each numeric override reaches the profile it names', () => {
		// Every override is asserted on behaviour, not just on acceptance, so an
		// override wired to the wrong field cannot pass.
		const longLog = `ERROR: build failed at the very start of the file\n${'x'.repeat(200)}\n`;

		setFixture({config: profileConfig('wholeFile = true'), log: longLog});
		expect(run({maxBytes: 10}).message).toContain('above maxBytes 10');

		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/docker_update-*.log\ncrit = ERROR\nmaxFiles = 9`,
			dirEntries: ['docker_update-a.log', 'docker_update-b.log'],
			log: 'ERROR: build failed\n',
		});
		expect(checkLogPattern({profile: 'g', maxFiles: 1}).message).toContain(
			'above maxFiles 1',
		);

		setFixture({config: profileConfig('warnMin = 1'), log: 'WARN: mild\n'});
		expect(run({warnMin: 5}).code).toBe(0);

		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed a\nERROR: build failed b\n',
		});
		expect(
			run({showLines: 1}).message.match(/'ERROR: build failed/g) ?? [],
		).toHaveLength(1);

		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed\n'.repeat(30),
		});
		expect(run({tailBytes: 5}).code).toBe(0);
	});

	test('an empty numeric parameter falls back to the profile', () => {
		setFixture({config: profileConfig(), log: 'ERROR: build failed\n'});
		expect(run({tailBytes: ''}).code).toBe(2);
	});

	test('a numeric string parameter is accepted', () => {
		setFixture({config: profileConfig(), log: 'ERROR: build failed\n'});
		expect(run({tailBytes: '100000'}).code).toBe(2);
	});
});

describe('wholeFile parameter', () => {
	test('true overrides a profile that tails', () => {
		setFixture({
			config: profileConfig('tailBytes = 10'),
			log: 'ERROR: build failed at the very start of the file\n',
		});
		expect(run({wholeFile: true}).code).toBe(2);
		expect(run({wholeFile: 'true'}).code).toBe(2);
	});

	test('false overrides a profile that reads the whole file', () => {
		setFixture({
			config: profileConfig('wholeFile = true\ntailBytes = 10'),
			log: 'ERROR: build failed at the very start of the file\n',
		});
		expect(run({wholeFile: false}).code).toBe(0);
		expect(run({wholeFile: 'false'}).code).toBe(0);
	});

	test('a value that is not a boolean is treated as false', () => {
		setFixture({
			config: profileConfig('tailBytes = 10'),
			log: 'ERROR: build failed at the very start of the file\n',
		});
		expect(run({wholeFile: 'yes'}).code).toBe(0);
		expect(run({wholeFile: 7}).code).toBe(0);
	});
});

describe('regex safety', () => {
	test('a catastrophic pattern is stopped by the time budget', () => {
		// `(a+)+$` against a long run of a's without a match backtracks
		// exponentially. The budget is the only JS-level guard, and the jest run
		// completing at all proves the event loop was not taken down.
		setFixture({
			config: `[r]\nlabel = R\nfile = ${LOG_PATH}\nmode = regex\ncrit = (a+)+$`,
			log: `${'a'.repeat(60)}b\n`,
		});
		const result = checkLogPattern({profile: 'r'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			`pattern matching on ${LOG_PATH} exceeded 2000 ms`,
		);
	});

	test('the budget applies per file, not across the whole scan', () => {
		// Matching runs one file at a time, so each file gets its own budget
		// rather than the first file consuming it for all of them. Two files
		// that each finish inside the budget must both be scanned.
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/a.log\nfile = /var/log/b.log\ncrit = ERROR`,
			log: 'ERROR: build failed\n',
		});
		const result = checkLogPattern({profile: 'g'});
		expect(result.message).toContain('across 2 file(s)');
		expect(result.message).toContain("'ERROR: build failed' x2");
	});
});

describe('finding memory', () => {
	test('rememberedCount grows with distinct findings and resets', () => {
		setFixture({
			config: profileConfig(),
			log: 'ERROR: build failed one\nERROR: build failed two\n',
		});
		run();
		expect(rememberedCount()).toBe(2);
		resetFindings();
		expect(rememberedCount()).toBe(0);
	});

	test('the same text under a different profile is a separate finding', () => {
		setFixture({
			config: `${profileConfig()}\n[other]\nlabel = Other\nfile = ${LOG_PATH}\ncrit = ERROR`,
			log: 'ERROR: build failed\n',
		});
		run();
		const other = checkLogPattern({profile: 'other'});
		expect(other.message).toContain('1 new');
	});

	test('the cap evicts the oldest key', () => {
		resetFindings();
		// cap 0 exercises the eviction branch against an empty map, then a full
		// one, which is what proves the guard cannot delete the entry it is
		// about to insert.
		rememberFinding('first', 0);
		expect(rememberedCount()).toBe(1);
		rememberFinding('second', 0);
		expect(rememberedCount()).toBe(1);
	});

	test('the default cap is used when none is given', () => {
		resetFindings();
		rememberFinding('plain');
		expect(rememberedCount()).toBe(1);
	});
});

describe('limits a request may not raise', () => {
	test('maxBytes above the profile value is clamped down', () => {
		// The ceiling exists to protect the shared event loop, so a caller that
		// could raise it would defeat it. `wholeFile = true` plus a huge ceiling
		// is one query that reads an arbitrarily large file synchronously.
		setFixture({
			config: profileConfig('maxBytes = 4096\nwholeFile = true'),
			log: 'ERROR: build failed\n',
		});
		const result = run({maxBytes: 2_000_000_000});
		expect(result.code).toBe(2);
		// Clamped to the profile value rather than honoured, so a file larger
		// than 4096 bytes is still refused.
		setFixture({
			config: profileConfig('maxBytes = 4096\nwholeFile = true'),
			log: `${'x'.repeat(5000)}\nERROR: build failed\n`,
		});
		expect(run({maxBytes: 2_000_000_000}).message).toContain(
			'above maxBytes 4096',
		);
	});

	test('maxBytes below the profile value is honoured', () => {
		setFixture({
			config: profileConfig('maxBytes = 4096\nwholeFile = true'),
			log: `${'x'.repeat(5000)}\nERROR: build failed\n`,
		});
		expect(run({maxBytes: 10}).message).toContain('above maxBytes 10');
	});

	test('maxFiles above the profile value is clamped down', () => {
		setFixture({
			config: `[g]\nlabel = G\nfile = /var/log/docker_update-*.log\ncrit = ERROR\nmaxFiles = 2`,
			dirEntries: [
				'docker_update-a.log',
				'docker_update-b.log',
				'docker_update-c.log',
			],
			log: 'ERROR: build failed\n',
		});
		expect(checkLogPattern({profile: 'g', maxFiles: 99}).message).toContain(
			'above maxFiles 2',
		);
	});
});

describe('parameters nest coerces to numbers', () => {
	test('a numeric crit is accepted as a rule', () => {
		// coerceParams turns `?crit=500` into the number 500, so the rule splitter
		// has to stringify rather than call .split directly.
		setFixture({
			config: profileConfig('mode = contains'),
			log: 'queue depth 500 exceeded\n',
		});
		const result = run({crit: 500});
		expect(result.code).toBe(2);
		expect(result.message).toContain("'queue depth 500 exceeded'");
	});

	test('a numeric warn and ignore are accepted too', () => {
		setFixture({
			config: profileConfig('mode = contains'),
			log: 'value 42 seen\n',
		});
		expect(run({warn: 42}).code).toBe(1);
		expect(run({ignore: 42}).code).toBe(0);
	});
});

describe('scan size limits', () => {
	test('a file with more lines than push(...) can spread is scanned', () => {
		// V8 throws `RangeError: Maximum call stack size exceeded` when spreading
		// well over 100k arguments. A 10 MB log rotated nightly crosses that
		// count without anyone doing anything unusual, so the scan must never
		// append one file's lines with a spread.
		const big = 'ERROR: build failed\n'.repeat(130_000);
		setFixture({
			config: profileConfig('wholeFile = true\nmaxBytes = 4194304'),
			log: big,
		});
		const result = run();
		expect(result.code).toBe(2);
		expect(result.message).toContain("'ERROR: build failed' x130000");
	});
});

describe('state lifetime', () => {
	test('findings are remembered on the process object, not the module', () => {
		// nest re-executes the plugin body on every request, so anything stored
		// in a module-level binding is re-created per request and every finding
		// would look NEW forever. The state has to hang off the one object the
		// sandbox hands back unchanged each time.
		run();
		const carrier = process as unknown as Record<string, unknown>;
		const state = carrier[
			'__nest_check_log_pattern_state'
		] as FindingsStateProbe;
		expect(state).toBeInstanceOf(Object);
		expect(state.seen.size).toBe(1);
		resetFindings();
		expect(state.seen.size).toBe(0);
	});

	test('a foreign value under the state key is replaced, not trusted', () => {
		// The state is recognised by a marker field rather than `instanceof Map`,
		// so that recognition cannot depend on which realm the sandbox exposes.
		// A stale or unrelated object under the key must not be mistaken for
		// state, and must not throw.
		const carrier = process as unknown as Record<string, unknown>;
		carrier['__nest_check_log_pattern_state'] = {seen: 'not a map'};
		expect(run().message).toContain('1 new');
		expect(rememberedCount()).toBe(1);
	});
});

type FindingsStateProbe = {seen: Map<string, true>};
