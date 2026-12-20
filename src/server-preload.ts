// Preload entry point: sets up ssh2 interception before server loads
import {getErrorMessage} from './lib/error-message';
import {isInsecureFileError} from './lib/file-security';
import {setupSsh2Interception} from './preload/ssh2-preload.js';

setupSsh2Interception();

// dispatch pulls in the config module, which validates the config file's
// ownership and mode and throws when they are wrong. That check must stay ahead
// of reading the file — an unverified file's contents must never reach
// process.env — so it cannot simply be deferred until after the CLI runs. It is
// loaded here, inside the try, instead: the operator who runs `nest plugins hash`
// without sudo (the likeliest way to hit this, since the packaged config and
// plugins are root-owned) currently gets a stack trace pointing into the bundle,
// and the "Are you running as root?" hint that dispatch already writes for a
// failure inside runPluginsHash is unreachable for this one. Report the reason
// and the remedy, keeping the exit code the uncaught throw produced.
type DispatchModule = {runCli: (argv: string[]) => boolean};

let cliHandled = false;
try {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const dispatch = require('./cli/dispatch.js') as DispatchModule;
	cliHandled = dispatch.runCli(process.argv);
} catch (err) {
	console.error(`nest: ${getErrorMessage(err)}`);
	// Only an ownership or mode rejection is a "you are not root" problem. A
	// rejected config path or an unreadable user-owned file fails the same way
	// for root, so appending sudo advice to every failure here would send the
	// operator off to fix something that was never the cause.
	if (isInsecureFileError(err)) {
		console.error(
			'nest: the packaged config and plugins are root-owned; run this command with sudo.',
		);
	}
	process.exitCode = 1;
	process.exit(1);
}

// A CLI subcommand (e.g. `nest plugins hash`) runs instead of starting the
// server. runCli returns true when it handled a command, so we stop here.
if (cliHandled) {
	process.exit(process.exitCode ?? 0);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./server');
