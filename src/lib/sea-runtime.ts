/**
 * True when running inside the packaged single executable application.
 *
 * This is the authoritative signal, and it exists precisely so that nothing has
 * to infer the runtime from `process.argv`. `argv[1]` is the raw string the
 * caller passed to execve, while `process.execPath` is resolved: a relative
 * path, a symlink, a bare PATH name or an `exec -a` override all differ from it.
 * Comparing the two therefore reports "from source" for a packaged binary
 * launched any way except by its exact realpath.
 *
 * `node:sea` is present in every supported Node version and `isSea()` returns
 * false outside a binary, so this is safe to call from a source checkout. The
 * guard on the shape mirrors src/preload/ssh2-preload.ts, which reaches the same
 * module before the ES module graph exists.
 */
export const isSeaRuntime = (): boolean => {
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const sea = require('node:sea') as {isSea?: unknown};
		return typeof sea.isSea === 'function'
			? (sea.isSea as () => boolean)()
			: false;
	} catch {
		return false;
	}
};
