import fs from 'fs';
import path from 'path';
import nodeProcess from 'process';
import vm from 'vm';
// NagiosReturnCodes must be used as direct member accesses: nest rewrites them
// into numeric literals when it transpiles the plugin. Aliasing the enum leaves
// an import of a module path that does not exist on disk and the plugin throws
// on load.
import type {NagiosPerformanceData} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

/**
 * Universal log / text file pattern checker.
 *
 * Reads one or more log files, applies operator-defined pattern rules, and
 * turns the result into a Nagios status. Everything that decides *what may be
 * read* lives in a config file (`plugins/configs/logcheck.conf`), never in the
 * request: nest runs as root on the host, so a path taken from a query
 * parameter would be a way to read /etc/shadow. A request can only select a
 * profile by name and adjust how the already-configured files are scanned.
 *
 * Findings are remembered in process memory so a check can tell a first-time
 * sighting from a repeat. The memory is deliberately not persisted: a nest
 * restart re-baselines, which is the honest behaviour for a monitoring hint and
 * avoids inventing a writable state location that no other plugin has.
 */
export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-log-pattern?profile=<name>[&tailBytes=<n>][&wholeFile=true][&crit=<csv>][&warn=<csv>][&ignore=<csv>]',
		shell:
			'./check_nest.sh check-log-pattern profile=docker-update [tailBytes=65536] [showLines=5]',
	},
	help: `<h1>check-log-pattern</h1>
<p>Generic log reader: searches log or text files for patterns and turns the
result into a Nagios status. One plugin replaces a bespoke script per log
format.</p>

<h2>Where the configuration lives</h2>
<p>Log paths and pattern rules come from a config file, not from the request.
The default is <code>configs/logcheck.conf</code> next to the plugin
(<code>plugins/configs/logcheck.conf</code>), overridable with
<code>configPath</code>, which must resolve inside that <code>configs</code>
directory.</p>

<p>The file is validated the same way nest validates its own config: it must be
a regular file, at most 100 KiB, owned by the uid nest runs as, and not group-
or other-writable. Anything else is reported as UNKNOWN rather than read.</p>

<h2>Config format</h2>
<pre><code># comment
[docker-update]
label = Docker stack updates
file = /var/log/docker_update-*.log
mode = regex
ignoreCase = true
ignore = ^=== Docker Update|^\\[[1-5]/5\\]
crit = ^ERROR: build failed
crit = ^ERROR: up failed
crit = regex:^failed to solve
warn = ^WARN:
warn = contains:port is already allocated
critMin = 1
warnMin = 1
tailBytes = 262144
showLines = 3</code></pre>

<ul>
  <li><code>[name]</code> starts a profile; the name is what <code>profile=</code> selects.</li>
  <li><code>file</code> may be repeated. Absolute paths only. A <code>*</code> in the file name is expanded, so rotated logs can be included.</li>
  <li><code>crit</code>, <code>warn</code> and <code>ignore</code> may be repeated, one rule per line. Repeating avoids the comma problem: a regex containing a comma needs no escaping here.</li>
  <li>A rule may carry a <code>regex:</code> or <code>contains:</code> prefix to override <code>mode</code> for that one rule.</li>
</ul>

<h2>Rule evaluation</h2>
<p>Per line, first match wins, in this order: an <code>ignore</code> rule drops
the line, then <code>crit</code> rules, then <code>warn</code> rules. A line
that matches nothing is not a finding.</p>

<p><code>critMin</code> / <code>warnMin</code> are the smallest number of
matches that raises that severity, so a rule can be informational below its
threshold. Setting one to <code>0</code> disables that tier entirely rather
than making it always fire.</p>

<h2>Findings and NEW vs KNOWN</h2>
<p>The status is the worst severity over every finding currently inside the
scanned window, so a persistent error stays red instead of flapping
CRITICAL&nbsp;&rarr;&nbsp;OK&nbsp;&rarr;&nbsp;CRITICAL. Memory only labels
findings: a key seen for the first time is reported as <code>NEW</code> and
counted in the <code>new</code> perfdata value.</p>

<p>The memory lives for the lifetime of the nest process, not of one request,
so the second check of the same error reports it as known. It is deliberately
not written to disk: a nest restart clears it and the next check re-baselines,
which is the honest behaviour for a monitoring hint and avoids inventing a
writable state location that no other plugin has.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>profile</code></td><td>text</td><td>&nbsp;(required)</td><td>Profile name from the config file</td></tr>
    <tr><td><code>configPath</code></td><td>text</td><td><code>configs/logcheck.conf</code></td><td>Config file, relative to the plugin directory or absolute inside it</td></tr>
    <tr><td><code>tailBytes</code></td><td>number</td><td><code>262144</code></td><td>How many trailing bytes of each file to scan</td></tr>
    <tr><td><code>wholeFile</code></td><td>boolean</td><td><code>false</code></td><td>Scan from the start of the file instead of the tail</td></tr>
    <tr><td><code>maxBytes</code></td><td>number</td><td><code>8388608</code></td><td>Ceiling on bytes read per file. A request may lower it, never raise it above the profile value</td></tr>
    <tr><td><code>maxFiles</code></td><td>number</td><td><code>10</code></td><td>Most files a profile may expand to. A request may lower it, never raise it</td></tr>
    <tr><td><code>crit</code></td><td>text</td><td>&nbsp;(none)</td><td>Extra critical rules, comma-separated. Adds to the profile</td></tr>
    <tr><td><code>warn</code></td><td>text</td><td>&nbsp;(none)</td><td>Extra warning rules, comma-separated</td></tr>
    <tr><td><code>ignore</code></td><td>text</td><td>&nbsp;(none)</td><td>Extra ignore rules, comma-separated</td></tr>
    <tr><td><code>critMin</code></td><td>number</td><td>profile value</td><td>Minimum critical matches that raise CRITICAL</td></tr>
    <tr><td><code>warnMin</code></td><td>number</td><td>profile value</td><td>Minimum warning matches that raise WARNING</td></tr>
    <tr><td><code>showLines</code></td><td>number</td><td><code>3</code></td><td>How many findings the message lists</td></tr>
  </tbody>
</table>

<p>Extra rules passed in the request are comma-separated, so a rule containing a
comma belongs in the config file instead.</p>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – no finding reached a configured threshold</li>
  <li><strong>WARNING</strong> – warning-tier matches at or above <code>warnMin</code></li>
  <li><strong>CRITICAL</strong> – critical-tier matches at or above <code>critMin</code></li>
  <li><strong>UNKNOWN</strong> – config missing or insecure, profile unknown, a rule does not compile, a file cannot be read, or a regex exceeded its time budget</li>
</ul>

<h2>Guards</h2>
<p>Files are opened with <code>O_NONBLOCK</code> and rejected unless they are
regular files, so a FIFO or <code>/dev/zero</code> cannot stall the event loop
that every other check shares. Reads are bounded in a loop, because procfs and
sysfs routinely report a size they do not honour. Operator regexes are applied
inside a <code>vm</code> script with a wall-clock budget, which is the only
JS-level protection against catastrophic backtracking.</p>

<h2>Example</h2>
<pre><code>NEST_HOST=192.168.111.50 NEST_API_KEY=secret ./check_nest.sh check-log-pattern profile=docker-update</code></pre>
<pre><code>CRITICAL: docker-update: 1 new, 2 known finding(s) across 3 file(s) - 'ERROR: build failed' x4 [NEW] | files=3 matches=7 crit=7 warn=0 new=1 known=2</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'profile',
			label: 'Profile',
			type: 'text',
			required: true,
			description: 'Profile name from configs/logcheck.conf.',
		},
		{
			name: 'configPath',
			label: 'Config path',
			type: 'text',
			default: 'configs/logcheck.conf',
			description: 'Config file, relative to the plugin directory.',
		},
		{
			name: 'tailBytes',
			label: 'Tail bytes',
			type: 'number',
			description: 'Trailing bytes of each file to scan. Default 262144.',
		},
		{
			name: 'wholeFile',
			label: 'Whole file',
			type: 'boolean',
			description: 'Scan from the start of the file instead of the tail.',
		},
		{
			name: 'maxBytes',
			label: 'Max bytes',
			type: 'number',
			description:
				'Ceiling on bytes read per file. May be lowered per request, never raised above the profile value.',
		},
		{
			name: 'maxFiles',
			label: 'Max files',
			type: 'number',
			description:
				'Most files a profile may expand to. May be lowered per request, never raised.',
		},
		{
			name: 'crit',
			label: 'Extra critical rules',
			type: 'text',
			description: 'Comma-separated rules added to the profile.',
		},
		{
			name: 'warn',
			label: 'Extra warning rules',
			type: 'text',
			description: 'Comma-separated rules added to the profile.',
		},
		{
			name: 'ignore',
			label: 'Extra ignore rules',
			type: 'text',
			description: 'Comma-separated rules added to the profile.',
		},
		{
			name: 'critMin',
			label: 'Critical minimum',
			type: 'number',
			description: 'Minimum critical matches that raise CRITICAL.',
		},
		{
			name: 'warnMin',
			label: 'Warning minimum',
			type: 'number',
			description: 'Minimum warning matches that raise WARNING.',
		},
		{
			name: 'showLines',
			label: 'Findings shown',
			type: 'number',
			description: 'How many findings the message lists. Default 3.',
		},
	],
};

/** Ceiling on the config file, matching what nest allows for its own config. */
const MAX_CONFIG_BYTES = 100 * 1024;
const DEFAULT_TAIL_BYTES = 256 * 1024;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FILES = 10;
const DEFAULT_SHOW_LINES = 3;
const READ_CHUNK_BYTES = 64 * 1024;
/**
 * Bound on remembered findings. A rolling log that produces a distinct finding
 * per line would otherwise grow the map without limit for the lifetime of the
 * process, so the oldest entries are dropped once the cap is reached.
 */
const MAX_REMEMBERED_FINDINGS = 500;
/**
 * Wall-clock budget for applying operator-supplied regexes to the file.
 *
 * `new RegExp()` proves a pattern compiles but bounds nothing about the work a
 * match does. A pattern with catastrophic backtracking spins the single
 * threaded event loop, which hangs every other check on the server, so the
 * match runs inside a vm script whose timeout is enforced from outside.
 */
const REGEX_TIMEOUT_MS = 2000;

const CONFIG_DIR_NAME = 'configs';
const DEFAULT_CONFIG_PATH = 'configs/logcheck.conf';

type Tier = 'ignore' | 'warn' | 'crit';
type RuleMode = 'regex' | 'contains';

type Rule = {
	/** Stable identifier used in the finding key; index within its tier. */
	id: string;
	tier: Tier;
	mode: RuleMode;
	pattern: string;
};

type ProfileConfig = {
	name: string;
	label: string;
	files: string[];
	mode: RuleMode;
	ignoreCase: boolean;
	rules: Record<Tier, string[]>;
	critMin: number;
	warnMin: number;
	tailBytes: number;
	wholeFile: boolean;
	maxBytes: number;
	maxFiles: number;
	showLines: number;
};

type Finding = {
	tier: Tier;
	ruleId: string;
	/** The matched line, trimmed of surrounding whitespace. */
	text: string;
	count: number;
	isNew: boolean;
};

const errText = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
};

/**
 * Read a numeric parameter that may arrive as a string or a number.
 *
 * nest coerces query values, so `5` arrives as a number and anything else as a
 * string. The caller has already excluded an absent or blank value, so anything
 * left that is not a non-negative integer is a genuine mistake and is rejected
 * rather than silently falling back: a typo in a threshold that quietly reverted
 * to the profile default would change what the check alerts on.
 */
const parseCount = (value: string | number | boolean): number | null => {
	if (typeof value === 'boolean') {
		return null;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isInteger(parsed) || parsed < 0) {
		return null;
	}
	return parsed;
};

const parseBoolean = (
	value: string | number | boolean | undefined,
): boolean => {
	if (typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'string') {
		const text = value.trim().toLowerCase();
		if (text === 'true') {
			return true;
		}
		if (text === 'false') {
			return false;
		}
	}
	return false;
};

/**
 * Effective uid of the running process.
 *
 * `process` is not available inside the plugin sandbox, so the uid cannot come
 * from `process.getuid()`. `/proc/self/status` is world-readable and is the
 * same value, which is what the config ownership check needs. Returns null when
 * it cannot be determined; the caller then reports UNKNOWN instead of skipping
 * the ownership check, because an unchecked owner is the failure this guards.
 */
const readProcessUid = (): number | null => {
	try {
		// readFileSync, not an open/read loop: this path is fixed, not
		// caller-supplied, so none of the guards a caller-supplied path needs
		// apply, and procfs reports size 0 while yielding content, which
		// readFileSync handles by reading to EOF.
		const text = fs.readFileSync('/proc/self/status', 'utf8');
		const match = /^Uid:[ \t]+(\d+)/m.exec(text);
		return match === null ? null : Number(match[1]);
	} catch {
		return null;
	}
};

/**
 * Same contract as nest's own `validateUnixFileSecurity`, inlined because a
 * plugin may not import from `src/lib`. A config that names which files nest
 * reads as root is only trustworthy if nobody but nest can edit it.
 */
const validateConfigSecurity = (
	fileStat: fs.Stats,
	expectedUid: number,
): string | null => {
	if (fileStat.uid !== expectedUid) {
		return `owned by uid ${fileStat.uid}, expected ${expectedUid}`;
	}
	if ((fileStat.mode & 0o020) !== 0 || (fileStat.mode & 0o002) !== 0) {
		return 'is group- or other-writable';
	}
	return null;
};

/**
 * Resolve the config path and prove it stays inside the plugin's configs dir.
 *
 * The path is caller-supplied, so without this bound `configPath=/etc/shadow`
 * would be read and its first lines parsed as config. `..` is rejected before
 * resolution so the check cannot be satisfied by a path that only looks
 * contained after normalisation.
 */
const resolveConfigPath = (requested: string): string | null => {
	if (requested.includes('..')) {
		return null;
	}
	const configDir = path.resolve(__dirname, CONFIG_DIR_NAME);
	const absolute = path.isAbsolute(requested)
		? path.resolve(requested)
		: path.resolve(__dirname, requested);
	if (absolute === configDir || !absolute.startsWith(configDir + path.sep)) {
		return null;
	}
	return absolute;
};

/**
 * Read a byte window from one file, without leaking the descriptor.
 *
 * The descriptor is opened, used and closed inside this function. Handing it
 * back to the caller instead would put the close in a `finally` two levels up,
 * where the `!isFile()` rejection path can return before it - leaking one
 * descriptor per check against a FIFO or device, which a monitoring server runs
 * every few minutes forever.
 *
 * The read loop is bounded by `limit` rather than by the reported size, because
 * procfs and sysfs routinely report a size they do not honour on read. A read
 * of 0 is the only EOF signal, which is safe here precisely because FIFOs and
 * character devices were rejected by `isFile()` before this ran.
 *
 * `O_NONBLOCK` is not optional: `open()` on a FIFO with no writer blocks until
 * a writer appears, and it blocks the whole event loop rather than only this
 * check. With the flag the open returns at once and the `isFile()` test is what
 * rejects it. The size is checked on the already-open descriptor so the check
 * cannot race with a swap of the file.
 */
const readFileWindow = (
	file: string,
	wholeFile: boolean,
	tailBytes: number,
	maxBytes: number,
): {lines: string[]} | {error: string} => {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			return {error: `${file} is not a regular file`};
		}

		const wanted = wholeFile ? stat.size : Math.min(stat.size, tailBytes);
		if (wanted > maxBytes) {
			return {
				error: `${file} would read ${wanted} bytes, above maxBytes ${maxBytes}`,
			};
		}

		const chunks: Buffer[] = [];
		let total = 0;
		const scratch = Buffer.alloc(READ_CHUNK_BYTES);
		// Tailing starts mid-line, so the offset is explicit.
		const offset = stat.size - wanted;
		for (;;) {
			const room = Math.min(scratch.length, wanted - total);
			if (room <= 0) {
				break;
			}
			const read = fs.readSync(fd, scratch, 0, room, offset + total);
			// A read of 0 is the only EOF signal. That is safe precisely because
			// FIFOs and character devices were rejected by isFile() above; on
			// those, a short read would be mistaken for the end of the file.
			if (read === 0) {
				break;
			}
			total += read;
			chunks.push(Buffer.from(scratch.subarray(0, read)));
		}

		const lines = Buffer.concat(chunks).toString('utf8').split('\n');
		// Drop the first partial line when tailing, so a rule anchored with ^ is
		// not tested against half a line.
		if (offset > 0 && lines.length > 0) {
			lines.shift();
		}
		return {lines};
	} catch (error) {
		return {error: `${file}: ${errText(error)}`};
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
};

/**
 * Expand one configured file entry into concrete paths.
 *
 * A `*` is treated as "any run of characters" within the file name only, so a
 * pattern can pick up rotated logs without being able to walk the directory
 * tree. Everything else must be an exact absolute path.
 */
const expandFilePattern = (pattern: string): string[] | {error: string} => {
	if (!path.isAbsolute(pattern)) {
		return {error: `${pattern} is not an absolute path`};
	}
	if (!pattern.includes('*')) {
		return [pattern];
	}
	const dir = path.dirname(pattern);
	const base = path.basename(pattern);
	const expression = new RegExp(
		`^${base
			.split('*')
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('[^/]*')}$`,
	);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch (error) {
		return {error: `${dir}: ${errText(error)}`};
	}
	return entries
		.filter((entry) => expression.test(entry))
		.sort()
		.map((entry) => path.join(dir, entry));
};

/** Parse the config text into profiles. Malformed input yields a clear error. */
const parseConfig = (
	text: string,
): {profiles: Map<string, ProfileConfig>} | {error: string} => {
	const profiles = new Map<string, ProfileConfig>();
	const blank = (): ProfileConfig => ({
		name: '',
		label: '',
		files: [],
		mode: 'regex',
		ignoreCase: true,
		rules: {ignore: [], warn: [], crit: []},
		critMin: 1,
		warnMin: 1,
		tailBytes: DEFAULT_TAIL_BYTES,
		wholeFile: false,
		maxBytes: DEFAULT_MAX_BYTES,
		maxFiles: DEFAULT_MAX_FILES,
		showLines: DEFAULT_SHOW_LINES,
	});

	let current: ProfileConfig | null = null;
	const lines = text.split(/\r?\n/);

	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index];
		const line = raw.trim();
		if (line === '' || line.startsWith('#')) {
			continue;
		}

		if (line.startsWith('[') && line.endsWith(']')) {
			const name = line.slice(1, -1).trim();
			if (name === '') {
				return {error: `line ${index + 1}: empty profile name`};
			}
			if (profiles.has(name)) {
				return {error: `line ${index + 1}: duplicate profile '${name}'`};
			}
			current = blank();
			current.name = name;
			current.label = name;
			profiles.set(name, current);
			continue;
		}

		if (current === null) {
			return {error: `line ${index + 1}: setting outside of a profile`};
		}

		const separator = line.indexOf('=');
		if (separator < 0) {
			return {error: `line ${index + 1}: expected key = value`};
		}
		const key = line.slice(0, separator).trim();
		const value = line.slice(separator + 1).trim();

		if (key === 'file') {
			if (value === '') {
				return {error: `line ${index + 1}: file needs a path`};
			}
			current.files.push(value);
			continue;
		}

		if (key === 'ignore' || key === 'warn' || key === 'crit') {
			if (value === '') {
				return {error: `line ${index + 1}: ${key} needs a pattern`};
			}
			current.rules[key].push(value);
			continue;
		}

		switch (key) {
			case 'label':
				current.label = value;
				break;
			case 'mode':
				if (value !== 'regex' && value !== 'contains') {
					return {
						error: `line ${index + 1}: mode must be regex or contains`,
					};
				}
				current.mode = value;
				break;
			case 'ignoreCase':
				if (value !== 'true' && value !== 'false') {
					return {
						error: `line ${index + 1}: ignoreCase must be true or false`,
					};
				}
				current.ignoreCase = value === 'true';
				break;
			case 'wholeFile':
				if (value !== 'true' && value !== 'false') {
					return {
						error: `line ${index + 1}: wholeFile must be true or false`,
					};
				}
				current.wholeFile = value === 'true';
				break;
			case 'critMin':
			case 'warnMin':
			case 'tailBytes':
			case 'maxBytes':
			case 'maxFiles':
			case 'showLines': {
				const parsed = parseCount(value);
				if (parsed === null) {
					return {
						error: `line ${index + 1}: ${key} needs a non-negative integer`,
					};
				}
				current[key] = parsed;
				break;
			}
			default:
				return {error: `line ${index + 1}: unknown setting '${key}'`};
		}
	}

	if (profiles.size === 0) {
		return {error: 'no profiles defined'};
	}
	for (const profile of profiles.values()) {
		if (profile.files.length === 0) {
			return {error: `profile '${profile.name}' has no file setting`};
		}
		if (
			profile.rules.ignore.length === 0 &&
			profile.rules.warn.length === 0 &&
			profile.rules.crit.length === 0
		) {
			return {
				error: `profile '${profile.name}' has no ignore, warn or crit rules`,
			};
		}
	}

	return {profiles};
};

/**
 * Split a raw rule into its mode and pattern.
 *
 * `regex:` and `contains:` prefixes let one profile mix literal text with real
 * patterns; without a prefix the profile's `mode` applies.
 */
const parseRule = (raw: string, fallbackMode: RuleMode): Rule => {
	const text = raw.trim();
	if (text.startsWith('regex:')) {
		return {id: '', tier: 'crit', mode: 'regex', pattern: text.slice(6).trim()};
	}
	if (text.startsWith('contains:')) {
		return {
			id: '',
			tier: 'crit',
			mode: 'contains',
			pattern: text.slice(9).trim(),
		};
	}
	return {id: '', tier: 'crit', mode: fallbackMode, pattern: text};
};

/** Build the rule list for one tier, rejecting patterns that do not compile. */
const buildRules = (
	patterns: string[],
	tier: Tier,
	mode: RuleMode,
): {rules: Rule[]} | {error: string} => {
	const rules: Rule[] = [];
	for (const raw of patterns) {
		const parsed = parseRule(raw, mode);
		if (parsed.pattern === '') {
			return {error: `${tier} rule '${raw}' has an empty pattern`};
		}
		if (parsed.mode === 'regex') {
			try {
				new RegExp(parsed.pattern);
			} catch (error) {
				return {
					error: `${tier} regex '${parsed.pattern}' is invalid: ${errText(error)}`,
				};
			}
		}
		rules.push({...parsed, tier, id: `${tier}${rules.length}`});
	}
	return {rules};
};

/**
 * Apply the rules to every line, inside a wall-clock budget.
 *
 * Returns one entry per matching line as `[tier, ruleId, line]`, or null when
 * the budget was exceeded. A timeout is reported as UNKNOWN rather than
 * treated as "no matches", because a silent OK from a pattern that never
 * finished is the worst possible outcome for a monitoring check.
 */
const applyRules = (
	lines: string[],
	rules: Rule[],
	ignoreCase: boolean,
): [string, string, string][] | null => {
	try {
		// The vm script always returns an array of [tier, ruleId, line] triples.
		// If that contract were ever broken, `.map` throws on a non-array value
		// and the catch below reports `null` exactly as it does for a timeout, so
		// a separate Array.isArray guard would be unreachable by construction.
		const raw = vm.runInNewContext(
			`(function () {
				const flags = ignoreCase ? 'i' : '';
				const compiled = rules.map(function (rule) {
					return {
						id: rule.id,
						tier: rule.tier,
						re: rule.mode === 'regex' ? new RegExp(rule.pattern, flags) : null,
						literal: rule.mode === 'contains'
							? (ignoreCase ? rule.pattern.toLowerCase() : rule.pattern)
							: null
					};
				});
				const matches = function (rule, line, haystack) {
					return rule.re !== null
						? rule.re.test(line)
						: haystack.indexOf(rule.literal) !== -1;
				};
				const hits = [];
				for (const line of lines) {
					const haystack = ignoreCase ? line.toLowerCase() : line;
					// First match wins, and an ignore rule outranks every other
					// tier, so a noisy line can be excluded without weakening the
					// rules that matter.
					if (compiled.some(function (rule) {
						return rule.tier === 'ignore' && matches(rule, line, haystack);
					})) {
						continue;
					}
					for (const rule of compiled) {
						if (rule.tier === 'ignore') { continue; }
						if (matches(rule, line, haystack)) {
							hits.push([rule.tier, rule.id, line]);
							break;
						}
					}
				}
				return hits;
			})()`,
			{lines, rules, ignoreCase},
			{timeout: REGEX_TIMEOUT_MS},
		) as unknown;
		return (raw as unknown[][]).map(
			(entry) =>
				[String(entry[0]), String(entry[1]), String(entry[2])] as [
					string,
					string,
					string,
				],
		);
	} catch {
		return null;
	}
};

/**
 * Findings seen so far, keyed by profile, tier, rule and matched text.
 *
 * The map cannot live in a module-level `const`. nest re-executes the whole
 * transpiled plugin body on every request (`executePluginFromMemory` builds a
 * fresh `module.exports` and a fresh vm context each time), so a module-level
 * map is re-created per request and every finding would look NEW forever.
 *
 * `require('process')` is the one object nest hands a plugin whose lifetime is
 * the process rather than the request: the sandbox does not expose `process` as
 * a global, but `require` is real and Node caches the module, so the same
 * object is returned into every new context. The state is hung off it and
 * survives across requests while still clearing on a nest restart, which is the
 * documented behaviour.
 *
 * The map is stored under a symbol-like key namespaced to this plugin so it
 * cannot collide with another plugin doing the same thing.
 */
const STATE_KEY = '__nest_check_log_pattern_state';
const STATE_MARKER = 'nest-check-log-pattern-findings' as const;

type FindingsState = {
	/** Realm-independent tag; see `isFindingsState`. */
	kind: typeof STATE_MARKER;
	seen: Map<string, true>;
};

type StateCarrier = {
	[key: string]: unknown;
};

/**
 * Decide whether whatever sits under our key is our own state.
 *
 * A marker field rather than `instanceof Map`. nest currently builds the plugin
 * sandbox from `{...globalThis}`, so the intrinsics a plugin sees are the host's
 * own and `instanceof` does hold across requests - but that is an accident of
 * how the sandbox is assembled. Were it ever built from a fresh realm, the map
 * from a previous request would stop matching, the state would be silently
 * re-created on every request, and every finding would report NEW forever with
 * nothing to indicate the feature had stopped working. A string tag cannot break
 * that way.
 */
const isFindingsState = (value: unknown): value is FindingsState =>
	value !== null &&
	typeof value === 'object' &&
	(value as FindingsState).kind === STATE_MARKER;

const loadState = (): FindingsState => {
	const carrier = nodeProcess as unknown as StateCarrier;
	const existing = carrier[STATE_KEY];
	if (isFindingsState(existing)) {
		return existing;
	}
	const fresh: FindingsState = {
		kind: STATE_MARKER,
		seen: new Map<string, true>(),
	};
	carrier[STATE_KEY] = fresh;
	return fresh;
};

/**
 * Record one finding key, keeping the map bounded.
 *
 * `cap` is a parameter rather than a fixed constant so both sides of the
 * eviction test are reachable: a cap of 0 exercises the drop path against an
 * empty map and then a full one, which is what proves the guard cannot delete
 * the entry it is about to insert.
 */
export const rememberFinding = (
	key: string,
	cap: number = MAX_REMEMBERED_FINDINGS,
): void => {
	const state = loadState();
	if (state.seen.size >= cap) {
		const oldest = state.seen.keys().next();
		if (!oldest.done) {
			state.seen.delete(oldest.value);
		}
	}
	state.seen.set(key, true);
};

/**
 * Identity of a finding: the same text from the same rule of the same profile
 * is the same finding, however many times it occurs in one scan.
 *
 * NUL separates the parts because every part can contain anything else - a log
 * line is arbitrary text - and a printable separator would let one field be
 * forged out of the others.
 */
const findingKey = (
	profile: string,
	tier: Tier,
	ruleId: string,
	text: string,
): string => `${profile}\u0000${tier}\u0000${ruleId}\u0000${text}`;

/**
 * Fold one file's hits into the run's findings, labelling the new ones.
 *
 * `merged` and `state` are passed in rather than created here so several files
 * of one scan share a single set of findings: the same error text in two
 * rotated logs is one finding with a higher count, not two findings, and it is
 * NEW once rather than once per file.
 */
const mergeFindings = (
	merged: Map<string, Finding>,
	state: FindingsState,
	profile: string,
	hits: [string, string, string][],
): void => {
	for (const [tier, ruleId, line] of hits) {
		const text = line.trim();
		const key = findingKey(profile, tier as Tier, ruleId, text);
		const existing = merged.get(key);
		if (existing !== undefined) {
			existing.count += 1;
			continue;
		}
		const isNew = !state.seen.has(key);
		merged.set(key, {tier: tier as Tier, ruleId, text, count: 1, isNew});
		if (isNew) {
			rememberFinding(key);
		}
	}
};

/** Drop every remembered finding, so the next run re-baselines. */
export const resetFindings = (): void => {
	loadState().seen.clear();
};

/** Number of findings currently remembered; exposed for diagnostics. */
export const rememberedCount = (): number => loadState().seen.size;

const unknown = (message: string): PluginReturn => ({
	message: `UNKNOWN: ${message}`,
	code: NagiosReturnCodes.UNKNOWN,
	performanceData: [],
});

/**
 * Make a log line safe to embed in the check output.
 *
 * The transport renders `message | code=N perfdata`, so a pipe inside a matched
 * line would split the output in the wrong place and garble both the message
 * and the perfdata. Control characters are folded for the same reason: a log
 * containing a tab or newline would break the transport's `@tsv` parse.
 */
const sanitize = (text: string): string =>
	// eslint-disable-next-line no-control-regex
	text.replace(/[\u0000-\u001f\u007f|]/g, ' ');

const truncate = (text: string, max: number): string =>
	text.length <= max ? text : `${text.slice(0, max - 1)}\u2026`;

/**
 * Resolve a profile's file entries into concrete paths.
 *
 * A pattern that matches nothing is an error rather than a skip: a log that
 * disappeared is exactly the kind of thing a monitor should notice, and
 * quietly scanning "whatever is left" would report OK on a host whose logs are
 * gone.
 */
const resolveTargets = (profile: ProfileConfig): string[] | {error: string} => {
	const targets: string[] = [];
	for (const pattern of profile.files) {
		const expanded = expandFilePattern(pattern);
		if (!Array.isArray(expanded)) {
			return {error: expanded.error};
		}
		if (expanded.length === 0) {
			return {error: `no file matches '${pattern}'`};
		}
		for (const file of expanded) {
			targets.push(file);
		}
	}
	// Every pattern contributes at least one path or returns above, so the list
	// cannot be empty here and needs no re-check.
	if (targets.length > profile.maxFiles) {
		return {
			error: `profile matched ${targets.length} files, above maxFiles ${profile.maxFiles}`,
		};
	}
	return targets;
};

/**
 * Scan every file of a profile and merge the findings.
 *
 * Files are matched one at a time and folded straight into the shared findings
 * map. Accumulating all lines first and matching afterwards would hold every
 * line of every file in one array, and appending to it with `push(...lines)`
 * throws `RangeError: Maximum call stack size exceeded` somewhere above 125k
 * elements - a 10 MB log rotated nightly reaches that size without anyone
 * doing anything unusual. Matching per file also keeps each file inside its
 * own regex time budget instead of spending the whole budget on the first one.
 */
const scanProfile = (
	profile: ProfileConfig,
	profileName: string,
	rules: Rule[],
): {files: string[]; findings: Finding[]} | {error: string} => {
	const targets = resolveTargets(profile);
	if (!Array.isArray(targets)) {
		return targets;
	}

	const state = loadState();
	const merged = new Map<string, Finding>();
	for (const file of targets) {
		const read = readFileWindow(
			file,
			profile.wholeFile,
			profile.tailBytes,
			profile.maxBytes,
		);
		if (!('lines' in read)) {
			return {error: read.error};
		}
		const hits = applyRules(read.lines, rules, profile.ignoreCase);
		if (hits === null) {
			return {
				error: `pattern matching on ${file} exceeded ${REGEX_TIMEOUT_MS} ms; a rule is too expensive`,
			};
		}
		mergeFindings(merged, state, profileName, hits);
	}

	return {files: targets, findings: [...merged.values()]};
};

export const checkLogPattern = (params: {
	profile?: string | number;
	configPath?: string;
	tailBytes?: string | number | boolean;
	wholeFile?: string | number | boolean;
	maxBytes?: string | number | boolean;
	maxFiles?: string | number | boolean;
	crit?: string | number;
	warn?: string | number;
	ignore?: string | number;
	critMin?: string | number | boolean;
	warnMin?: string | number | boolean;
	showLines?: string | number | boolean;
}): PluginReturn => {
	const profileName = String(params?.profile ?? '').trim();
	if (profileName === '') {
		return unknown('profile parameter is required');
	}

	const requestedConfig = String(params?.configPath ?? DEFAULT_CONFIG_PATH);
	const configPath = resolveConfigPath(requestedConfig);
	if (configPath === null) {
		return unknown(
			`configPath must stay inside ${CONFIG_DIR_NAME}/ of the plugin directory`,
		);
	}

	const uid = readProcessUid();
	if (uid === null) {
		return unknown('could not determine the process uid to verify the config');
	}

	let rawConfig: string;
	try {
		const stat = fs.statSync(configPath);
		if (!stat.isFile()) {
			return unknown(`${configPath} is not a regular file`);
		}
		if (stat.size > MAX_CONFIG_BYTES) {
			return unknown(
				`${configPath} is ${stat.size} bytes, above the ${MAX_CONFIG_BYTES} byte limit`,
			);
		}
		const insecure = validateConfigSecurity(stat, uid);
		if (insecure !== null) {
			return unknown(`${configPath} ${insecure}`);
		}
		rawConfig = fs.readFileSync(configPath, 'utf8');
	} catch (error) {
		return unknown(`could not read ${configPath} - ${errText(error)}`);
	}

	const parsed = parseConfig(rawConfig);
	if (!('profiles' in parsed)) {
		return unknown(parsed.error);
	}
	const configured = parsed.profiles.get(profileName);
	if (configured === undefined) {
		const known = [...parsed.profiles.keys()].join(', ');
		return unknown(`profile '${profileName}' is not defined; known: ${known}`);
	}

	const profile: ProfileConfig = {...configured};

	// Numeric overrides are applied as a group. A value that was supplied but
	// does not parse is an error rather than a silent fallback to the profile
	// default, because a typo in a threshold that quietly reverted would change
	// what the check alerts on.
	//
	// The two entries that decide how much is read are clamped to the profile
	// value. nest runs as root on a shared server and this handler is
	// synchronous, so a request that could raise `maxBytes` or `maxFiles` could
	// also raise the limit that protects every other check: `wholeFile=true`
	// with a generous ceiling is a single query that reads a multi-gigabyte log
	// and stalls the event loop. The config file is the trust boundary
	// (root-owned, permission-checked), so a request may tighten these but never
	// loosen them. `tailBytes` needs no clamp of its own because the read it
	// asks for is already bounded by `maxBytes`.
	const numericOverrides: [
		string,
		string | number | boolean | undefined,
		() => number | null,
		(value: number) => void,
	][] = [
		[
			'tailBytes',
			params?.tailBytes,
			() => null,
			(v) => (profile.tailBytes = v),
		],
		[
			'maxBytes',
			params?.maxBytes,
			() => profile.maxBytes,
			(v) => (profile.maxBytes = v),
		],
		[
			'maxFiles',
			params?.maxFiles,
			() => profile.maxFiles,
			(v) => (profile.maxFiles = v),
		],
		['critMin', params?.critMin, () => null, (v) => (profile.critMin = v)],
		['warnMin', params?.warnMin, () => null, (v) => (profile.warnMin = v)],
		[
			'showLines',
			params?.showLines,
			() => null,
			(v) => (profile.showLines = v),
		],
	];
	for (const [name, raw, ceiling, apply] of numericOverrides) {
		// An empty value means "not set", not "invalid". Nagios passes trailing
		// $ARGx$ as empty strings, and the transport skips arguments with no `=`,
		// so an unset override arrives as '' rather than being absent.
		if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
			continue;
		}
		const parsedValue = parseCount(raw);
		if (parsedValue === null) {
			return unknown(`${name} must be a non-negative integer`);
		}
		const limit = ceiling();
		apply(limit === null ? parsedValue : Math.min(parsedValue, limit));
	}
	if (params?.wholeFile !== undefined) {
		profile.wholeFile = parseBoolean(params.wholeFile);
	}

	// Rules passed in the request add to the profile rather than replace it, so
	// an ad-hoc investigation cannot silently drop the configured ignore list
	// and produce a wall of noise.
	//
	// `String()` is required, not defensive: nest coerces query parameters, so
	// `?crit=500` arrives as the number 500 and `.split` on it throws a
	// TypeError out of the handler instead of producing a check result.
	const splitCsv = (value: string | number | undefined): string[] =>
		value === undefined
			? []
			: String(value)
					.split(',')
					.map((item) => item.trim())
					.filter((item) => item !== '');

	const rules: Rule[] = [];
	// Order matters: within the non-ignore tiers the first matching rule wins, so
	// crit is built before warn. A line matching both a crit and a warn rule must
	// raise CRITICAL, not fall through to the milder tier.
	for (const tier of ['ignore', 'crit', 'warn'] as Tier[]) {
		const built = buildRules(
			[...profile.rules[tier], ...splitCsv(params?.[tier])],
			tier,
			profile.mode,
		);
		if (!('rules' in built)) {
			return unknown(built.error);
		}
		for (const rule of built.rules) {
			rules.push(rule);
		}
	}

	const scanned = scanProfile(profile, profileName, rules);
	if (!('findings' in scanned)) {
		return unknown(scanned.error);
	}
	const {files, findings} = scanned;

	const critMatches = findings
		.filter((finding) => finding.tier === 'crit')
		.reduce((sum, finding) => sum + finding.count, 0);
	const warnMatches = findings
		.filter((finding) => finding.tier === 'warn')
		.reduce((sum, finding) => sum + finding.count, 0);
	const newFindings = findings.filter((finding) => finding.isNew);

	let code = NagiosReturnCodes.OK;
	if (critMatches >= profile.critMin && profile.critMin > 0) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (warnMatches >= profile.warnMin && profile.warnMin > 0) {
		code = NagiosReturnCodes.WARNING;
	}

	// The message must not contain a pipe: nest renders the result as
	// `message | perfdata`, and a second pipe would break the transport's split.
	const summary =
		findings.length === 0
			? `no findings in ${files.length} file(s)`
			: `${newFindings.length} new, ${findings.length - newFindings.length} known finding(s) across ${files.length} file(s)`;

	// Highest severity first, so the lines shown are the ones that decided the
	// status. When everything is below threshold this still surfaces what was
	// seen, which is what an operator reads on an OK they did not expect.
	const severityRank = {crit: 0, warn: 1, ignore: 2} as const;
	const shown = [...findings]
		.sort(
			(a, b) =>
				severityRank[a.tier] - severityRank[b.tier] || b.count - a.count,
		)
		.slice(0, profile.showLines);

	const details = shown
		.map(
			(finding) =>
				`'${truncate(sanitize(finding.text), 120)}' x${finding.count}${finding.isNew ? ' [NEW]' : ''}`,
		)
		.join('; ');

	const performanceData: NagiosPerformanceData[] = [
		{label: 'files', value: files.length, uom: ''},
		{label: 'matches', value: critMatches + warnMatches, uom: ''},
		{label: 'crit', value: critMatches, uom: ''},
		{label: 'warn', value: warnMatches, uom: ''},
		{label: 'new', value: newFindings.length, uom: ''},
		{label: 'known', value: findings.length - newFindings.length, uom: ''},
	];

	const statusName =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';
	const body =
		details === ''
			? `${profile.label}: ${summary}`
			: `${profile.label}: ${summary} - ${details}`;

	return {
		message: `${statusName}: ${body}`,
		code,
		performanceData,
	};
};
