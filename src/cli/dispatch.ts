import path from 'path';
import {CONFIG_FILE_PATH, env} from '../config/env';
import {getErrorMessage} from '../lib/error-message';
import {runPluginsHash} from './plugins-hash';

/**
 * Minimal argv-based command dispatcher for the `nest` binary.
 *
 * Returns `true` when a CLI command was handled (the caller must then NOT start
 * the HTTP server), or `false` for a normal server start. Kept dependency-free
 * so it runs before the server module loads.
 */
const printUsage = (log: (line: string) => void): void => {
	log('nest — Nagios Rest Server');
	log('');
	log('Usage:');
	log('  nest                       Start the HTTP server.');
	log(
		'  nest plugins hash          Recompute plugin manifest hashes and the config hash.',
	);
	log('');
	log('Run "nest plugins hash" after editing a plugin (updates its sidecar');
	log(
		'manifest) or the local config presets (updates LOCAL_CONFIG_HASH in the',
	);
	log(
		'config file). In a packaged install these are root-owned, so run it with sudo.',
	);
};

const KNOWN_COMMANDS = new Set(['plugins', 'help', '--help', '-h']);

// A script path passed to node/tsx, in any JS or TS flavour. Commands (`plugins`,
// `help`, `--help`, `-h`) never match, so stripping these is unambiguous.
const SCRIPT_PATH = /\.[cm]?[jt]sx?$/;

// argv[1] is not a user argument when it is the interpreter/executable or the
// script it was told to run. The packaged SEA binary reports argv[1] as the exec
// path rather than a script, so matching the exec path is required, not optional.
// Without it `nest plugins hash` reads `/usr/bin/nest` as the command and reports
// "Unknown command", which is how the packaged CLI shipped broken.
const isLauncherArg = (arg: string, execPath: string): boolean =>
	arg === execPath || SCRIPT_PATH.test(arg);

/**
 * True when running as the packaged single-file binary rather than from source.
 *
 * The SEA binary reports argv[1] as the executable itself; a source checkout is
 * launched as `node <script>` or `tsx <script>`, so argv[1] is a script path.
 * That distinction is what makes strict flag validation safe: only the binary is
 * guaranteed to receive nothing but nest's own arguments.
 */
const isPackagedInvocation = (argv: string[], execPath: string): boolean =>
	argv.length > 1 && argv[1] === execPath;

/**
 * Drop the leading executable and script from `process.argv`.
 *
 * Development launches as `argv = [node, script, ...args]`, so argv[1] is a
 * script path. The packaged SEA binary reports argv[1] as the executable itself,
 * which is why matching `execPath` is required in addition to the script
 * extension. Only argv[1] is removed: argv[0] is dropped by the caller, and a
 * second script-looking element would be a real argument.
 */
const commandTokens = (argv: string[], execPath: string): string[] => {
	const tokens = argv.slice(1);
	if (tokens.length > 0 && isLauncherArg(tokens[0], execPath)) {
		return tokens.slice(1);
	}

	return tokens;
};

export const runCli = (
	argv: string[],
	log: (line: string) => void = (line) => console.log(line),
	execPath: string = process.execPath,
): boolean => {
	const tokens = commandTokens(argv, execPath);

	// Server flags such as `--configPath /etc/nest/nest.conf` are consumed by the
	// config loader, not by the CLI. Skip them so `nest --configPath X plugins
	// hash` still runs the command. A flag that takes a separate value is
	// identified by the known set; everything else is treated as a bare flag.
	const FLAGS_WITH_VALUE = new Set(['--configPath']);

	// Only the packaged binary has a closed set of accepted flags. A source
	// checkout reaches this module through node or tsx, and a V8 or inspector
	// flag written after the script path survives into argv (`npm run dev`
	// passes `--inspect` exactly that way), so there an unrecognised dash cannot
	// be assumed to be a nest option at all. The SEA binary reports argv[1] as
	// the executable and receives nothing but nest's own arguments, so there an
	// unrecognised flag is a typo, and booting a server instead of saying so is
	// the failure this guards against.
	const packaged = isPackagedInvocation(argv, execPath);

	const unknownFlags: string[] = [];
	const args: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token.startsWith('-') || KNOWN_COMMANDS.has(token)) {
			args.push(token);
			continue;
		}

		if (FLAGS_WITH_VALUE.has(token)) {
			i += 1;
			continue;
		}

		if (packaged) {
			unknownFlags.push(token);
		}
	}

	if (unknownFlags.length > 0) {
		log(`Unknown option: ${unknownFlags.join(', ')}`);
		printUsage(log);
		process.exitCode = 1;
		return true;
	}

	if (args.length === 0) {
		return false;
	}

	const [command, subcommand] = args;

	if (command === 'plugins') {
		if (subcommand === 'hash') {
			const pluginsDir = path.resolve(process.cwd(), env.PLUGINS_DIR);
			log(`Recomputing plugin hashes in ${pluginsDir}`);
			try {
				const result = runPluginsHash(pluginsDir, CONFIG_FILE_PATH);
				for (const warning of result.warnings) {
					log(`! ${warning}`);
				}

				for (const update of result.manifests) {
					if (update.status === 'updated') {
						log(`~ ${update.name} (manifest updated)`);
					} else if (update.status === 'unhashed') {
						log(`- ${update.name} (no hash declared, left as-is)`);
					}
				}

				if (result.configHash) {
					if (result.configHash.status === 'updated') {
						log('~ LOCAL_CONFIG_HASH (config updated)');
					} else if (result.configHash.status === 'added') {
						log('+ LOCAL_CONFIG_HASH (config added)');
					}
				}

				if (result.changes === 0) {
					log('All hashes already up to date.');
				} else {
					log(`${result.changes} plugin(s) updated. Restart nest to apply.`);
				}
			} catch (err) {
				log(
					`Failed to update plugin hashes: ${getErrorMessage(err)}. Are you running as root?`,
				);
				process.exitCode = 1;
			}

			return true;
		}

		log(`Unknown "nest plugins" subcommand: ${subcommand ?? ''}`);
		printUsage(log);
		process.exitCode = 1;
		return true;
	}

	if (command === 'help' || command === '--help' || command === '-h') {
		printUsage(log);
		return true;
	}

	log(`Unknown command: ${command}`);
	printUsage(log);
	process.exitCode = 1;
	return true;
};
