#!/usr/bin/env node

/**
 * Build a Node Single Executable Application (SEA) for a target CPU architecture.
 *
 * `--build-sea` injects the blob into the *running* Node binary unless the config
 * supplies an `executable` path, so cross-building only needs the official Node
 * binary for the target arch. The blob is only valid for the exact Node version
 * that produced it, hence the version guard below.
 *
 * Cross-platform builds must set useCodeCache/useSnapshot to false: code cache and
 * snapshots can only be loaded on the platform that compiled them, otherwise the
 * result crashes at startup.
 *
 * Usage: node scripts/build-sea.mjs [--arch=<arch>] [--out=<path>]
 *
 * <arch> accepts Node names (x64, arm64, armv7l) or dpkg names (amd64, arm64,
 * armhf); it defaults to the host architecture. --out defaults to
 * standalone/nest for amd64 and standalone/nest-<debArch> otherwise.
 */
import {execFileSync} from 'child_process';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'fs';
import {dirname, join, resolve} from 'path';
import {fileURLToPath} from 'url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(scriptDir, '..');

// Node release architecture name -> dpkg architecture name.
const DEB_ARCH_BY_NODE_ARCH = {
	x64: 'amd64',
	arm64: 'arm64',
	armv7l: 'armhf',
};

// Accept both Node and dpkg architecture names so a single ARCH= value can
// drive the whole pipeline (this script uses Node names, make_deb.sh uses dpkg).
const NODE_ARCH_ALIASES = {
	x64: 'x64',
	amd64: 'x64',
	arm64: 'arm64',
	armv7l: 'armv7l',
	armhf: 'armv7l',
};

function parseArgs(argv) {
	const flags = {arch: undefined, out: undefined};
	for (const arg of argv) {
		// Split on the first "=" only: paths may contain "=" themselves.
		const eq = arg.indexOf('=');
		const key = eq === -1 ? arg : arg.slice(0, eq);
		const value = eq === -1 ? undefined : arg.slice(eq + 1);
		if (key === '--arch' || key === '--out') {
			if (!value) {
				console.error(`${key} requires a value.`);
				process.exit(1);
			}
			if (key === '--arch') flags.arch = value;
			// Resolve now: node resolves a relative `output` against its own cwd
			// (rootDir), but this script's mkdirSync/rmSync use process.cwd().
			// Keeping `out` absolute makes both agree.
			else flags.out = resolve(rootDir, value);
		} else {
			console.error(`Unknown argument: ${arg}`);
			process.exit(1);
		}
	}

	const arch = flags.arch
		? NODE_ARCH_ALIASES[flags.arch]
		: (NODE_ARCH_ALIASES[process.arch] ?? process.arch);
	if (!arch || !DEB_ARCH_BY_NODE_ARCH[arch]) {
		// Report the requested arch, or the host arch when none was requested.
		console.error(
			`Unsupported target arch "${flags.arch ?? process.arch}". Known: ${Object.keys(NODE_ARCH_ALIASES).join(', ')}`,
		);
		process.exit(1);
	}

	// Default output mirrors make_deb.sh's BIN_SOURCE convention: the host-arch
	// binary is standalone/nest, cross-built ones are standalone/nest-<debArch>.
	const out =
		flags.out ??
		join(
			rootDir,
			'standalone',
			DEB_ARCH_BY_NODE_ARCH[arch] === 'amd64'
				? 'nest'
				: `nest-${DEB_ARCH_BY_NODE_ARCH[arch]}`,
		);
	return {arch, out};
}

function nodeVersion() {
	// .nvmrc holds a leading "v" (and possibly a trailing newline); strip the "v"
	// so it can be used in dist URLs. The version must match the target binary
	// exactly or the injected blob is rejected at runtime.
	return readFileSync(join(rootDir, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
}

function run(cmd, cmdArgs, opts = {}) {
	execFileSync(cmd, cmdArgs, {stdio: 'inherit', cwd: rootDir, ...opts});
}

/**
 * Download (and cache) the official Node binary for the target architecture.
 *
 * Cache integrity rests on two things: the tarball is checksum-verified before
 * extraction, and the binary is placed with rename() so an interrupted copy can
 * never leave a truncated file that a later run would trust.
 */
function fetchTargetNode(version, arch, cacheDir) {
	mkdirSync(cacheDir, {recursive: true});
	const binaryPath = join(cacheDir, `node-v${version}-${arch}`);
	if (existsSync(binaryPath)) {
		console.log(`Using cached Node ${version} for ${arch}`);
		return binaryPath;
	}

	const tarball = `node-v${version}-linux-${arch}.tar.xz`;
	const tarballPath = join(cacheDir, tarball);
	const url = `https://nodejs.org/dist/v${version}/${tarball}`;
	const extractDir = join(cacheDir, `extract-${version}-${arch}`);
	rmSync(extractDir, {recursive: true, force: true});
	mkdirSync(extractDir, {recursive: true});

	console.log(`Downloading ${url}`);
	try {
		run('curl', ['-fsSL', '--retry', '3', '-o', tarballPath, url]);
	} catch {
		rmSync(tarballPath, {force: true});
		console.error(
			`\nNo official Node ${version} build for arch "${arch}".\n` +
				'Node downgraded armv7 to Experimental in v24, so linux-armv7l exists only up to\n' +
				'Node 23 (last supported line: 22.x, EOL 2027-04-30). For a 32-bit ARM target,\n' +
				'pin .nvmrc to a v22 release or move the host to a 64-bit OS.',
		);
		process.exit(1);
	}

	// Verify against the SHASUMS256.txt published by the same host. This binary
	// becomes the base of a shipped .deb, so a truncated or tampered download
	// must never reach --build-sea.
	const sumsPath = join(cacheDir, 'SHASUMS256.txt');
	try {
		run('curl', [
			'-fsSL',
			'--retry',
			'3',
			'-o',
			sumsPath,
			`https://nodejs.org/dist/v${version}/SHASUMS256.txt`,
		]);
		const expected = readFileSync(sumsPath, 'utf8')
			.split('\n')
			.find((line) => line.includes(tarball))
			?.trim()
			.split(/\s+/)[0];
		if (!expected) {
			console.error(`SHASUMS256.txt does not list ${tarball}`);
			process.exit(1);
		}
		const actual = execFileSync('sha256sum', [tarballPath], {encoding: 'utf8'})
			.trim()
			.split(/\s+/)[0];
		if (actual !== expected) {
			console.error(
				`Checksum mismatch for ${tarball}:\n  expected ${expected}\n  actual   ${actual}`,
			);
			rmSync(tarballPath, {force: true});
			process.exit(1);
		}
		console.log('Checksum verified.');
	} finally {
		rmSync(sumsPath, {force: true});
	}

	run('tar', ['-xJf', tarballPath, '-C', extractDir, '--strip-components=1']);

	const extracted = join(extractDir, 'bin', 'node');
	if (!existsSync(extracted)) {
		console.error(`Extracted archive did not contain bin/node for ${arch}`);
		process.exit(1);
	}
	// Copy to a temp name and rename: an interrupted ~110 MB copy would
	// otherwise leave a truncated binary that a later run would accept.
	const tmpPath = `${binaryPath}.tmp`;
	copyFileSync(extracted, tmpPath);
	chmodSync(tmpPath, 0o755);
	renameSync(tmpPath, binaryPath);
	rmSync(tarballPath, {force: true});
	rmSync(extractDir, {recursive: true, force: true});
	return binaryPath;
}

function main() {
	const {arch, out} = parseArgs(process.argv.slice(2));
	const version = nodeVersion();
	const isCrossBuild = arch !== process.arch;

	// A blob is only accepted by the identical Node version that produced it,
	// so the generating runtime must match the downloaded target binary.
	if (`v${version}` !== process.version) {
		console.error(
			`This script must run on Node ${version} (see .nvmrc), but is running on ${process.version}.\n` +
				`Use the nvm wrapper: ./nvm-wrapper.sh node scripts/build-sea.mjs --arch=${arch}`,
		);
		process.exit(1);
	}

	const bundle = join(rootDir, 'standalone', 'server-bundled.js');
	if (!existsSync(bundle)) {
		console.error(
			'standalone/server-bundled.js missing. Run "npm run build && node esbuild-bundle.mjs" first.',
		);
		process.exit(1);
	}

	const buildDir = join(rootDir, 'standalone', '.sea-build');
	rmSync(buildDir, {recursive: true, force: true});
	mkdirSync(buildDir, {recursive: true});

	// Build to a sibling temp path and rename into place. Writing straight to
	// `out` would mean a failed build leaves nothing behind, and deleting `out`
	// first would destroy a previously-good binary that make_deb.sh needs.
	const tmpOut = `${out}.tmp-${process.pid}`;
	const config = {
		// Absolute paths: node resolves relative ones against its own cwd.
		main: bundle,
		output: tmpOut,
		disableExperimentalSEAWarning: true,
		// Cross-platform output cannot carry a host code cache or snapshot.
		useCodeCache: !isCrossBuild,
		useSnapshot: false,
		assets: {},
	};
	if (isCrossBuild) {
		// Without this, --build-sea injects into the running host-arch binary.
		config.executable = fetchTargetNode(
			version,
			arch,
			join(rootDir, '.cache', 'node-binaries'),
		);
	}

	const configPath = join(buildDir, 'sea-config.generated.json');
	writeFileSync(configPath, JSON.stringify(config, null, '\t'));

	console.log(
		`Building SEA for arch=${arch} (deb: ${DEB_ARCH_BY_NODE_ARCH[arch]}), node=${version}`,
	);
	mkdirSync(dirname(out), {recursive: true});
	rmSync(tmpOut, {force: true});
	try {
		run(process.execPath, ['--build-sea', configPath]);
		renameSync(tmpOut, out);
	} catch (error) {
		// Keep the previous artifact intact; remove only the partial output.
		rmSync(tmpOut, {force: true});
		throw error;
	} finally {
		rmSync(buildDir, {recursive: true, force: true});
	}
	console.log(`✓ SEA executable written to ${out}`);
}

main();
