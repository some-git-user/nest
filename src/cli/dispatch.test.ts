import {runCli} from './dispatch';

jest.mock('../config/env', () => ({
	env: {PLUGINS_DIR: 'plugins'},
	CONFIG_FILE_PATH: '/etc/nest/nest.conf',
}));

jest.mock('./plugins-hash', () => ({
	runPluginsHash: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const {runPluginsHash} = require('./plugins-hash') as {
	runPluginsHash: jest.Mock;
};

describe('cli runCli', () => {
	let lines: string[];
	let log: (line: string) => void;

	beforeEach(() => {
		lines = [];
		log = (line) => lines.push(line);
		process.exitCode = 0;
		runPluginsHash.mockReset();
	});

	test('returns false for a bare server start (dev argv)', () => {
		expect(runCli(['/usr/bin/node', 'dist/server-preload.js'], log)).toBe(
			false,
		);
		expect(lines).toEqual([]);
	});

	test('returns false for a bare server start run via tsx (.ts script path)', () => {
		// `npm run dev` launches `tsx src/server-preload.ts --inspect`, so argv[1]
		// is a .ts path. It must be stripped, not treated as an unknown command.
		expect(
			runCli(
				[
					'/usr/bin/node',
					'/home/user/development/nest/src/server-preload.ts',
					'--inspect',
				],
				log,
			),
		).toBe(false);
		expect(lines).toEqual([]);
	});

	test('returns false for a bare server start (SEA argv)', () => {
		expect(runCli(['/usr/bin/nest'], log)).toBe(false);
	});

	// The packaged binary reports argv[1] as the program name the caller used, so
	// the real argv is [execPath, invokedAs, ...args]. Modelling argv as
	// [execPath, ...args] let the CLI ship broken: every command resolved to
	// "Unknown command: /usr/bin/nest". These tests pin the real shape.
	test('runs plugins hash with the real SEA argv shape', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			warnings: [],
			changes: 0,
		});

		const handled = runCli(
			['/usr/bin/nest', '/usr/bin/nest', 'plugins', 'hash'],
			log,
			true,
		);

		expect(handled).toBe(true);
		expect(lines.join('\n')).toContain('All hashes already up to date.');
		expect(lines.join('\n')).not.toContain('Unknown command');
	});

	test('runs help with the real SEA argv shape', () => {
		expect(runCli(['/usr/bin/nest', '/usr/bin/nest', 'help'], log, true)).toBe(
			true,
		);
		expect(lines.join('\n')).toContain('Usage:');
	});

	test('starts the server for a bare SEA start with a duplicated exec path', () => {
		expect(runCli(['/usr/bin/nest', '/usr/bin/nest'], log, true)).toBe(false);
		expect(lines).toEqual([]);
	});

	// argv[1] is the program name as the caller spelled it, not the resolved
	// executable: `./nest`, a symlink or a PATH lookup all differ from
	// process.execPath. Matching it against a known path made every such launch
	// report "Unknown command: <that spelling>".
	test('runs a command when the binary was invoked by a relative path', () => {
		expect(runCli(['./nest', './nest', 'help'], log, true)).toBe(true);
		expect(lines.join('\n')).toContain('Usage:');
	});

	test('runs a command when the binary was invoked through a symlink', () => {
		expect(runCli(['/opt/bin/nest', '/opt/bin/nest', 'help'], log, true)).toBe(
			true,
		);
		expect(lines.join('\n')).toContain('Usage:');
	});

	test('runs a command when argv[0] is a bare PATH name', () => {
		expect(runCli(['nest', 'nest', 'help'], log, true)).toBe(true);
		expect(lines.join('\n')).toContain('Usage:');
	});

	test('runs a command after the --configPath server flag', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			warnings: [],
			changes: 0,
		});

		const handled = runCli(
			[
				'/usr/bin/node',
				'dist/server-preload.js',
				'--configPath',
				'/etc/nest/nest.conf',
				'plugins',
				'hash',
			],
			log,
			false,
		);

		expect(handled).toBe(true);
		expect(lines.join('\n')).not.toContain('Unknown command');
	});

	test('runs a command after --configPath with the duplicated SEA exec path', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			warnings: [],
			changes: 0,
		});

		const handled = runCli(
			[
				'/usr/bin/nest',
				'/usr/bin/nest',
				'--configPath',
				'/etc/nest/nest.conf',
				'plugins',
				'hash',
			],
			log,
			true,
		);

		expect(handled).toBe(true);
		expect(lines.join('\n')).not.toContain('Unknown command');
	});

	test('still starts the server when only --configPath is present', () => {
		expect(
			runCli(
				[
					'/usr/bin/nest',
					'/usr/bin/nest',
					'--configPath',
					'/etc/nest/nest.conf',
				],
				log,
				true,
			),
		).toBe(false);
		expect(lines).toEqual([]);
	});

	test('returns false when only server flags are present', () => {
		expect(
			runCli(['/usr/bin/nest', '--configPath', '/etc/nest/nest.conf'], log),
		).toBe(false);
	});

	test('runs plugins hash and reports updates', () => {
		runPluginsHash.mockReturnValue({
			manifests: [
				{name: 'acme', status: 'updated', hash: 'h'},
				{name: 'manual', status: 'unhashed', hash: 'h'},
				{name: 'ok', status: 'unchanged', hash: 'h'},
			],
			configHash: {content: '', status: 'updated', hash: 'h'},
			warnings: ['some warning'],
			changes: 3,
		});

		const handled = runCli(['/usr/bin/nest', 'plugins', 'hash'], log);

		expect(handled).toBe(true);
		expect(runPluginsHash).toHaveBeenCalledWith(
			expect.stringContaining('plugins'),
			'/etc/nest/nest.conf',
		);
		expect(lines.join('\n')).toContain('! some warning');
		expect(lines.join('\n')).toContain('acme (manifest updated)');
		expect(lines.join('\n')).toContain('manual (no hash declared');
		expect(lines.join('\n')).toContain('LOCAL_CONFIG_HASH (config updated)');
		expect(lines.join('\n')).toContain('3 plugin(s) updated');
	});

	test('reports config hash added', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			configHash: {content: '', status: 'added', hash: 'h'},
			warnings: [],
			changes: 1,
		});

		runCli(['/usr/bin/nest', 'plugins', 'hash'], log);

		expect(lines.join('\n')).toContain('LOCAL_CONFIG_HASH (config added)');
	});

	test('does not report a config change when the hash is unchanged', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			configHash: {content: '', status: 'unchanged', hash: 'h'},
			warnings: [],
			changes: 0,
		});

		runCli(['/usr/bin/nest', 'plugins', 'hash'], log);

		const out = lines.join('\n');
		expect(out).not.toContain('LOCAL_CONFIG_HASH');
		expect(out).toContain('All hashes already up to date.');
	});

	test('reports all up to date when nothing changed', () => {
		runPluginsHash.mockReturnValue({
			manifests: [],
			warnings: [],
			changes: 0,
		});

		runCli(['/usr/bin/nest', 'plugins', 'hash'], log);

		expect(lines.join('\n')).toContain('All hashes already up to date.');
	});

	test('reports failure and sets exit code', () => {
		runPluginsHash.mockImplementation(() => {
			throw new Error('EACCES');
		});

		runCli(['/usr/bin/nest', 'plugins', 'hash'], log);

		expect(lines.join('\n')).toContain('Failed to update plugin hashes');
		expect(process.exitCode).toBe(1);
	});

	test('unknown plugins subcommand prints usage', () => {
		runCli(['/usr/bin/nest', 'plugins', 'bogus'], log);

		expect(lines.join('\n')).toContain('Unknown "nest plugins" subcommand');
		expect(process.exitCode).toBe(1);
	});

	test('plugins with no subcommand prints usage', () => {
		runCli(['/usr/bin/nest', 'plugins'], log);

		expect(lines.join('\n')).toContain('Unknown "nest plugins" subcommand');
	});

	test('help prints usage and is handled', () => {
		expect(runCli(['/usr/bin/nest', 'help'], log)).toBe(true);
		expect(lines.join('\n')).toContain('Usage:');
	});

	test('unknown command prints usage and sets exit code', () => {
		expect(runCli(['/usr/bin/nest', 'frobnicate'], log)).toBe(true);
		expect(lines.join('\n')).toContain('Unknown command: frobnicate');
		expect(process.exitCode).toBe(1);
	});

	// The packaged binary reports argv[1] as the executable, so every token after
	// it is a nest argument and none can be a node/tsx option. That is what makes
	// rejecting an unknown flag safe there, and what it must not do from source.
	test('rejects an unknown flag in the packaged binary instead of booting', () => {
		expect(
			runCli(['/usr/bin/nest', '/usr/bin/nest', '--version'], log, true),
		).toBe(true);
		expect(lines.join('\n')).toContain('Unknown option: --version');
		expect(lines.join('\n')).toContain('Usage:');
		expect(process.exitCode).toBe(1);
	});

	test('rejects an unknown flag alongside a valid command', () => {
		expect(
			runCli(
				['/usr/bin/nest', '/usr/bin/nest', '--frobnicate', 'plugins', 'hash'],
				log,
				true,
			),
		).toBe(true);
		expect(lines.join('\n')).toContain('Unknown option: --frobnicate');
		expect(runPluginsHash).not.toHaveBeenCalled();
	});

	test('lists every unknown flag in one message', () => {
		runCli(
			['/usr/bin/nest', '/usr/bin/nest', '--foo', '--bar', 'help'],
			log,
			true,
		);
		expect(lines.join('\n')).toContain('Unknown option: --foo, --bar');
	});

	test('accepts --configPath in the packaged binary (systemd ExecStart)', () => {
		// build_deb/nest.service runs exactly this. Rejecting it would stop the
		// service booting, so it must stay a known server flag.
		expect(
			runCli(
				[
					'/usr/bin/nest',
					'/usr/bin/nest',
					'--configPath',
					'/etc/nest/nest.conf',
				],
				log,
				true,
			),
		).toBe(false);
		expect(lines).toEqual([]);
	});

	test('does not reject node options when launched from source', () => {
		// `npm run dev` is `tsx src/server-preload.ts --inspect`: a V8 flag placed
		// after the script survives into argv, so a dash cannot be assumed to be a
		// nest option when a script path launched us.
		expect(
			runCli(
				[
					'/usr/bin/node',
					'/home/user/development/nest/src/server-preload.ts',
					'--inspect',
					'--max-old-space-size=512',
				],
				log,
				false,
			),
		).toBe(false);
		expect(lines).toEqual([]);
	});

	// The default must be the runtime probe, not a guess from argv: under jest
	// there is no binary, so an omitted argument behaves like a source launch.
	test('defaults to source mode outside a binary', () => {
		expect(
			runCli(['/usr/bin/node', 'dist/server-preload.js', '--inspect'], log),
		).toBe(false);
		expect(lines).toEqual([]);
	});

	test('uses console.log when no log function is provided', () => {
		const consoleSpy = jest
			.spyOn(console, 'log')
			.mockImplementation(() => undefined);

		expect(runCli(['/usr/bin/nest', 'help'])).toBe(true);

		expect(consoleSpy).toHaveBeenCalled();
		consoleSpy.mockRestore();
	});
});
