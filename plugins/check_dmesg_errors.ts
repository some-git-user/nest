import vm from 'vm';
import type {NagiosReturnCode} from '../src/types/nagios';
import type {HtmlTemplateString, PluginMeta} from '../src/types/plugin';
import {PluginReturn} from '../src/types/plugin';

/**
 * Dmesg Error Checker Plugin
 *
 * Searches the kernel ring buffer (dmesg) for error conditions.
 *
 * Based on Linux kernel syslog(2) log levels:
 * - KERN_EMERG (0): System is unusable
 * - KERN_ALERT (1): Action must be taken immediately
 * - KERN_CRIT (2): Critical conditions
 * - KERN_ERR (3): Error conditions
 * - KERN_WARNING (4): Warning conditions
 *
 * Reference: https://man7.org/linux/man-pages/man2/syslog.2.html
 */
export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-dmesg-errors?level=<0-4>&pattern=<regex>&timeRange=<seconds>',
		shell:
			'./check_nest.sh check-dmesg-errors level=<0-4> pattern=<regex> timeRange=<seconds>',
	},
	help: `<h1>Dmesg Error Checker</h1>
<p>This plugin searches the Linux kernel ring buffer (dmesg) for error conditions and reports them in Nagios-compatible format.</p>

<h2>Kernel Log Levels</h2>
<p>Based on the official Linux kernel <a href="https://man7.org/linux/man-pages/man2/syslog.2.html" target="_blank" rel="noopener">syslog(2)</a> documentation:</p>
<table>
<tr><th>Level</th><th>Constant</th><th>Meaning</th></tr>
<tr><td>0</td><td>KERN_EMERG</td><td>System is unusable</td></tr>
<tr><td>1</td><td>KERN_ALERT</td><td>Action must be taken immediately</td></tr>
<tr><td>2</td><td>KERN_CRIT</td><td>Critical conditions</td></tr>
<tr><td>3</td><td>KERN_ERR</td><td>Error conditions</td></tr>
<tr><td>4</td><td>KERN_WARNING</td><td>Warning conditions</td></tr>
</table>

<h2>Parameters</h2>
<table>
<tr><th>Parameter</th><th>Type</th><th>Default</th><th>Description</th></tr>
<tr><td><code>level</code></td><td>number</td><td><code>3</code></td><td>Minimum syslog severity to check: <code>0</code>=emerg, <code>1</code>=alert, <code>2</code>=crit, <code>3</code>=err, <code>4</code>=warn</td></tr>
<tr><td><code>pattern</code></td><td>string (regex)</td><td>-</td><td>Regular expression pattern to filter messages (case-insensitive)</td></tr>
<tr><td><code>timeRange</code></td><td>number</td><td><code>3600</code></td><td>Time range in seconds to check (default: 1 hour)</td></tr>
<tr><td><code>ignorePatterns</code></td><td>string (regex)</td><td>-</td><td>Regular expression pattern to exclude messages from results</td></tr>
</table>

<h2>How severity is decided</h2>
<p>Each message is classified by the log level the kernel itself attached to it
(<code>dmesg --decode</code>), not by words in the text. A message logged at
<code>err</code> is an error even when it reads like a warning, and one logged
at <code>warn</code> stays informational even when it contains the word
"error". The alert lists the matching messages so it can be triaged without
shell access to the host.</p>

<h2>Return Codes</h2>
<table>
<tr><th>Code</th><th>Status</th><th>Description</th></tr>
<tr><td>0</td><td>OK</td><td>No errors found</td></tr>
<tr><td>1</td><td>WARNING</td><td>Error-level messages found</td></tr>
<tr><td>2</td><td>CRITICAL</td><td>Emergency, alert, or critical messages found</td></tr>
<tr><td>3</td><td>UNKNOWN</td><td>Plugin execution error</td></tr>
</table>

<h2>Keyword fallback</h2>
<p>Records that arrive without a <code>--decode</code> prefix are scored by
matching words such as <code>I/O error</code>,
<code>OOM killer</code>, <code>kernel panic</code>, <code>Oops</code>,
<code>segfault</code>, <code>fatal</code> or <code>corruption</code>. This is a
degraded mode: prose is a poor proxy for a log level, so prefer a util-linux
that supports <code>--decode</code>.</p>

<h2>Examples</h2>
<h3>Check for recent errors (last hour)</h3>
<pre>./check_nest.sh check-dmesg-errors level=3 timeRange=3600</pre>

<h3>Check for I/O errors specifically</h3>
<pre>./check_nest.sh check-dmesg-errors level=3 pattern="I/O error|disk|storage" timeRange=86400</pre>

<h3>Check all severity levels</h3>
<pre>./check_nest.sh check-dmesg-errors level=4 timeRange=3600</pre>

<h3>Exclude known false positives</h3>
<pre>./check_nest.sh check-dmesg-errors level=3 pattern="error" ignorePatterns="test|known_issue" timeRange=3600</pre>

<h2>Permissions</h2>
<p>The plugin requires read access to the kernel ring buffer. If you encounter "permission denied" errors:</p>
<ol>
<li>Run as root: <code>sudo ./check_nest.sh check-dmesg-errors</code></li>
<li>Or adjust kernel settings: <code>sudo sysctl -w kernel.dmesg_restrict=0</code></li>
</ol>

<h2>References</h2>
<ul>
<li><a href="https://man7.org/linux/man-pages/man1/dmesg.1.html" target="_blank" rel="noopener">dmesg(1) - Linux manual page</a></li>
<li><a href="https://man7.org/linux/man-pages/man2/syslog.2.html" target="_blank" rel="noopener">syslog(2) - Linux manual page</a></li>
<li><a href="https://www.kernel.org/doc/html/latest/core-api/printk-formats.html" target="_blank" rel="noopener">Kernel printk formats</a></li>
</ul>` as HtmlTemplateString,
	params: [
		{
			name: 'level',
			label: 'Log level',
			type: 'number',
			default: '3',
			description:
				'Minimum syslog severity to check: 0=emerg, 1=alert, 2=crit, 3=err, 4=warn.',
		},
		{
			name: 'pattern',
			label: 'Pattern (regex)',
			type: 'text',
			description:
				'Regular expression to filter messages (case-insensitive). Use "." to match a space.',
		},
		{
			name: 'timeRange',
			label: 'Time range (seconds)',
			type: 'number',
			default: '3600',
			description: 'Time range in seconds to check.',
		},
		{
			name: 'ignorePatterns',
			label: 'Ignore patterns (regex)',
			type: 'text',
			description: 'Regular expression to exclude messages from the results.',
		},
	],
};

interface ExecSyncOptions {
	encoding?: BufferEncoding;
	timeout?: number;
	maxBuffer?: number;
	killing?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	uid?: number;
	gid?: number;
}

/**
 * Shape of the `child_process.execFileSync` seam used for testing.
 * The command is always executed without a shell, so no argument can be
 * interpreted as shell syntax.
 */
export type ExecFileFn = (
	file: string,
	args: string[],
	options?: ExecSyncOptions,
) => string;

/**
 * The all-zero severity counters, returned when the check cannot produce a
 * meaningful result (invalid pattern, no access, aborted regex).
 */
const zeroCountPerformanceData = () => [
	{label: 'total_messages', value: 0, uom: 'count'},
	{label: 'emerg_count', value: 0, uom: 'count'},
	{label: 'alert_count', value: 0, uom: 'count'},
	{label: 'crit_count', value: 0, uom: 'count'},
	{label: 'err_count', value: 0, uom: 'count'},
	{label: 'warn_count', value: 0, uom: 'count'},
];

/**
 * Wall-clock budget (ms) for applying an operator-supplied regex to the output.
 *
 * `new RegExp()` only proves a pattern compiles; it does not bound the work a
 * match does. A pattern with catastrophic backtracking (e.g. `(a+)+b`) spins
 * the single-threaded event loop indefinitely, hanging every other request the
 * server handles. `vm.runInContext`'s `timeout` is the only reliable JS-level
 * guard: a watchdog terminates the script from outside the running code, so a
 * pathological pattern fails this check instead of freezing the process.
 */
const REGEX_TIMEOUT_MS = 2000;

/**
 * Wall-clock budget (ms) for the `dmesg` invocation itself.
 *
 * Reading the ring buffer is normally instantaneous, but the plugin runs inside
 * a long-lived server: a wedged call would hold the monitoring check open
 * indefinitely and eventually exhaust the monitoring plugin timeout without
 * ever producing a result. A killed call surfaces through the same error path
 * as any other failure, so the check reports instead of hanging.
 */
const DMESG_TIMEOUT_MS = 10_000;

/**
 * Prefix that `dmesg --decode` puts in front of every record, e.g.
 * `kern  :err   : 2026-12-20T20:50:17,654627+01:00 message text`.
 *
 * The level is padded to six columns, so the shorter names are followed by
 * spaces (`:err   :`) while `notice` is not (`:notice:`). The trailing `\s*`
 * is required: demanding a space would silently miss every notice record, and
 * an unmatched line is folded into the record above it.
 *
 * The facility is padded to six columns too, which cuts the other way: a name
 * shorter than six leaves spaces before its colon (`kern  :`), while a longer
 * one consumes them (`daemon:`, `authpriv:`). Requiring whitespace there would
 * drop every long-facility record into the record above it, so a `daemon:err`
 * hardware failure sitting under a `kern:info` line would report OK. `\s*:`
 * matches both spacings.
 *
 * The facility name is not captured: only the level is needed, and the
 * facility (`kern`, `user`, ...) carries no severity information.
 */
const DECODED_PREFIX_RE = /^\s*\w+\s*:(\w+)\s*:\s/;

/** Syslog severity names as rendered by `dmesg --decode`. */
const SEVERITY_NAMES = [
	'emerg',
	'alert',
	'crit',
	'err',
	'warn',
	'notice',
	'info',
	'debug',
] as const;

type SeverityName = (typeof SEVERITY_NAMES)[number];

/**
 * A kernel record after grouping: the level the kernel itself assigned (or
 * `null` when the line carried no `--decode` prefix), plus the full text with
 * continuation lines folded in.
 */
type DmesgRecord = {
	level: SeverityName | null;
	text: string;
};

/**
 * Group raw `dmesg --decode` output into records.
 *
 * `--decode` writes one prefix per *record*, but a record may span several
 * physical lines: the kernel allows multi-line messages, and dmesg indents the
 * remainder instead of repeating the prefix. Splitting on newlines alone would
 * turn one kernel message into several, each counted separately and each
 * missing its severity. A line without a prefix therefore belongs to the
 * record above it.
 */
function groupDecodedRecords(lines: string[]): DmesgRecord[] {
	// Only fold when the output really is in decode format. Without the prefix
	// on the first record there is nothing to anchor a continuation to, and
	// plain `dmesg` output is one record per line.
	if (lines.length === 0 || !DECODED_PREFIX_RE.test(lines[0])) {
		return lines.map((line) => ({level: null, text: line.trim()}));
	}

	const records: DmesgRecord[] = [];

	for (const line of lines) {
		const match = DECODED_PREFIX_RE.exec(line);
		if (match) {
			const rawLevel = match[1].toLowerCase();
			const level = (SEVERITY_NAMES as readonly string[]).includes(rawLevel)
				? (rawLevel as SeverityName)
				: null;
			records.push({level, text: line.slice(match[0].length)});
		} else {
			records[records.length - 1].text += ` ${line.trim()}`;
		}
	}

	return records;
}

/**
 * Budgets for the offending lines appended to the plugin output.
 *
 * Nagios truncates the first line of plugin output, and the `check_nest.sh`
 * transport carries the whole result on a single line, so the details have to
 * be bounded rather than emitted in full.
 */
const MAX_ISSUE_LINES = 5;
const MAX_ISSUE_CHARS = 200;

/**
 * Render the offending records for the summary line.
 *
 * Deliberately unconditional for any non-OK result: a check that reports a
 * count without the matching text cannot be triaged from the alert alone, and
 * a keyword allowlist of "interesting enough to show" patterns silently
 * produces exactly that. Every line that caused the state is shown, truncated,
 * with a remainder count when they do not all fit.
 */
function summarizeRecords(records: DmesgRecord[]): string {
	const shown = records.slice(0, MAX_ISSUE_LINES);
	const parts = shown.map((record) => {
		// Whitespace is collapsed and `|` is neutralised: the whole result is
		// carried on one line by the transport, and Nagios reads everything
		// after a pipe as performance data. A kernel message containing a pipe
		// would otherwise truncate the alert and corrupt the metrics.
		const text = record.text.replace(/\s+/g, ' ').replace(/\|/g, '!').trim();
		return text.length > MAX_ISSUE_CHARS
			? `${text.slice(0, MAX_ISSUE_CHARS - 1)}\u2026`
			: text;
	});

	const remaining = records.length - shown.length;
	if (remaining > 0) {
		parts.push(`(+${remaining} more)`);
	}

	return parts.join('; ');
}

/**
 * Apply a case-insensitive regex to `lines`, keeping the lines where
 * `re.test(line)` equals `keepMatching`, under {@link REGEX_TIMEOUT_MS}.
 *
 * Returns the kept lines, or `null` when the match exceeded the budget. The
 * pattern is assumed to compile (callers validate it first); a compile error
 * here is reported the same way as a timeout so the caller still degrades
 * cleanly rather than throwing.
 */
const filterLinesByRegex = (
	lines: string[],
	pattern: string,
	keepMatching: boolean,
): string[] | null => {
	try {
		const context = vm.createContext({pattern, lines, keepMatching});
		// The script always returns an array. If that contract were ever
		// broken, `.map` throws on a non-array value and the catch below
		// reports `null` exactly as it does for a timeout, so a separate
		// Array.isArray guard would be unreachable by construction.
		const kept = vm.runInContext(
			`(function () {
				const re = new RegExp(pattern, 'i');
				const out = [];
				for (const line of lines) {
					if (re.test(line) === keepMatching) {
						out.push(line);
					}
				}
				return out;
			})()`,
			context,
			{timeout: REGEX_TIMEOUT_MS},
		) as unknown[];
		return kept.map((line) => String(line));
	} catch {
		return null;
	}
};

export const checkDmesgErrors = async (params: {
	level?: number;
	pattern?: string;
	timeRange?: number;
	ignorePatterns?: string;
	execSync?: ExecFileFn;
}): Promise<PluginReturn> => {
	const {
		level = 3,
		pattern,
		timeRange = 3600,
		ignorePatterns,
		execSync: injectedExecSync,
	} = params;

	// Validate regex patterns before any dmesg execution
	if (pattern) {
		try {
			new RegExp(pattern, 'i');
		} catch {
			return {
				message: `ERROR: Invalid regex pattern: ${pattern}`,
				code: 3,
				performanceData: [
					{
						label: 'total_messages',
						value: 0,
						uom: 'count',
					},
					{
						label: 'emerg_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'alert_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'crit_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'err_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'warn_count',
						value: 0,
						uom: 'count',
					},
				],
			};
		}
	}

	if (ignorePatterns) {
		try {
			new RegExp(ignorePatterns, 'i');
		} catch {
			return {
				message: `ERROR: Invalid ignore pattern: ${ignorePatterns}`,
				code: 3,
				performanceData: [
					{
						label: 'total_messages',
						value: 0,
						uom: 'count',
					},
					{
						label: 'emerg_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'alert_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'crit_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'err_count',
						value: 0,
						uom: 'count',
					},
					{
						label: 'warn_count',
						value: 0,
						uom: 'count',
					},
				],
			};
		}
	}

	// The level is a syslog(2) severity number: 0=emerg, 1=alert, 2=crit,
	// 3=err, 4=warn. Anything outside that range is rejected.
	const selectedLevel = Number(level);
	if (
		!Number.isInteger(selectedLevel) ||
		selectedLevel < 0 ||
		selectedLevel > 4
	) {
		return {
			message:
				'ERROR: Invalid level. Must be 0 (emerg), 1 (alert), 2 (crit), 3 (err) or 4 (warn).',
			code: 3,
			performanceData: [
				{label: 'total_messages', value: 0, uom: 'count'},
				{label: 'emerg_count', value: 0, uom: 'count'},
				{label: 'alert_count', value: 0, uom: 'count'},
				{label: 'crit_count', value: 0, uom: 'count'},
				{label: 'err_count', value: 0, uom: 'count'},
				{label: 'warn_count', value: 0, uom: 'count'},
			],
		};
	}

	// Build dmesg command based on level filtering
	// Using --level with + to include all higher severity levels
	// Reference: https://man7.org/linux/man-pages/man1/dmesg.1.html
	const levelFlag = getLevelFlag(selectedLevel);

	// Every option is a separate argv entry: nothing is ever interpolated into a
	// shell command string, so user input cannot inject shell commands.
	// `--decode` renders the severity the kernel attached to each record
	// (`kern  :err   : ...`). Without it the plugin has to guess severity from
	// words in the message, which both misclassifies real errors and cannot be
	// trusted to explain itself.
	const dmesgArgs = [
		`--level=${levelFlag}+`,
		'--time-format=iso',
		'--nopager',
		'--decode',
	];

	// Add time filtering if specified
	if (timeRange > 0) {
		dmesgArgs.push('--since', `${timeRange} seconds ago`);
	}

	// Execute dmesg command
	let dmesgOutput: string = '';
	let dmesgExitCode: number = 1;

	try {
		// Use injected execFileSync for testing, otherwise use dynamic import
		const exec =
			injectedExecSync || (await import('child_process')).execFileSync;
		dmesgOutput = exec('dmesg', dmesgArgs, {
			encoding: 'utf8',
			maxBuffer: 10 * 1024 * 1024, // 10MB buffer
			timeout: DMESG_TIMEOUT_MS,
		}) as string;
		dmesgExitCode = 0;
	} catch (error) {
		const execError = error as {stdout?: string; status?: number};
		dmesgOutput = execError.stdout || '';
		dmesgExitCode = execError.status || 1;
	}

	// Check for permission issues
	if (dmesgExitCode !== 0 || dmesgOutput.includes('dmesg: permission denied')) {
		return {
			message: `UNKNOWN: Cannot read kernel ring buffer. Run as root or check dmesg_restrict: ${dmesgOutput.trim()}`,
			code: 3,
			performanceData: [
				{
					label: 'total_messages',
					value: 0,
					uom: 'count',
				},
				{
					label: 'emerg_count',
					value: 0,
					uom: 'count',
				},
				{
					label: 'alert_count',
					value: 0,
					uom: 'count',
				},
				{
					label: 'crit_count',
					value: 0,
					uom: 'count',
				},
				{
					label: 'err_count',
					value: 0,
					uom: 'count',
				},
				{
					label: 'warn_count',
					value: 0,
					uom: 'count',
				},
			],
		};
	}

	// Group into kernel records first, then filter on the message text only.
	// Operators anchor patterns against the message (`^2026-12-20`, `I/O error`),
	// never against the `kern  :err   :` decoration, and a multi-line record
	// must be matched as a whole so a continuation cannot be filtered away.
	let records = groupDecodedRecords(
		dmesgOutput.split('\n').filter((line) => line.trim()),
	);

	const texts = records.map((record) => record.text);

	if (pattern) {
		const kept = filterLinesByRegex(texts, pattern, true);
		if (kept === null) {
			return {
				message: `ERROR: Regex pattern "${pattern}" exceeded ${REGEX_TIMEOUT_MS} ms and was aborted. Simplify the pattern.`,
				code: 3,
				performanceData: zeroCountPerformanceData(),
			};
		}
		const keep = new Set(kept);
		records = records.filter((record) => keep.has(record.text));
	}

	// Filter out ignored patterns if provided (same timeout guard).
	if (ignorePatterns) {
		const dropped = filterLinesByRegex(texts, ignorePatterns, true);
		if (dropped === null) {
			return {
				message: `ERROR: Ignore pattern "${ignorePatterns}" exceeded ${REGEX_TIMEOUT_MS} ms and was aborted. Simplify the pattern.`,
				code: 3,
				performanceData: zeroCountPerformanceData(),
			};
		}
		const remove = new Set(dropped);
		records = records.filter((record) => !remove.has(record.text));
	}

	// Analyze messages for severity
	const severityCounts = analyzeSeverity(records);

	// Determine return code based on findings
	let returnCode: NagiosReturnCode = 0;
	let message: string;

	if (severityCounts.emerg > 0) {
		returnCode = 2; // CRITICAL
		message = `CRITICAL: ${severityCounts.emerg} emergency message(s) found in kernel ring buffer`;
	} else if (severityCounts.alert > 0) {
		returnCode = 2; // CRITICAL
		message = `CRITICAL: ${severityCounts.alert} alert message(s) found in kernel ring buffer`;
	} else if (severityCounts.crit > 0) {
		returnCode = 2; // CRITICAL
		message = `CRITICAL: ${severityCounts.crit} critical message(s) found in kernel ring buffer`;
	} else if (severityCounts.err > 0) {
		returnCode = 1; // WARNING
		message = `WARNING: ${severityCounts.err} error message(s) found in kernel ring buffer`;
	} else if (severityCounts.warn > 0) {
		returnCode = 0; // OK (warnings are informational)
		message = `OK: ${severityCounts.warn} warning message(s) found (no errors)`;
	} else {
		returnCode = 0; // OK
		message = `OK: No kernel errors found in the last ${timeRange} seconds`;
	}

	// Spell out what was found. A count alone is not actionable: whoever
	// receives the alert cannot tell a disk failure from a harmless probe
	// mismatch, and the ring buffer is not readable by an unprivileged account.
	if (returnCode > 0) {
		const offending = records.filter((record) => {
			const severity = classify(record);
			return (
				severity === 'emerg' ||
				severity === 'alert' ||
				severity === 'crit' ||
				severity === 'err'
			);
		});
		message += ` :: ${summarizeRecords(offending)}`;
	}

	// Build performance data
	const performanceData = [
		{
			label: 'total_messages',
			value: records.length,
			uom: 'count',
		},
		{
			label: 'emerg_count',
			value: severityCounts.emerg,
			uom: 'count',
		},
		{
			label: 'alert_count',
			value: severityCounts.alert,
			uom: 'count',
		},
		{
			label: 'crit_count',
			value: severityCounts.crit,
			uom: 'count',
		},
		{
			label: 'err_count',
			value: severityCounts.err,
			uom: 'count',
		},
		{
			label: 'warn_count',
			value: severityCounts.warn,
			uom: 'count',
		},
	];

	return {
		message,
		code: returnCode,
		performanceData,
	};
};

/**
 * Get the dmesg level flag based on numeric severity
 * Reference: https://man7.org/linux/man-pages/man1/dmesg.1.html
 */
export function getLevelFlag(level: number): string {
	const flags = [
		'emerg',
		'alert',
		'crit',
		'err',
		'warn',
		'notice',
		'info',
		'debug',
	];
	return flags[level] || 'err';
}

/**
 * Keyword fallback used when a record carries no `--decode` level.
 *
 * This is a last resort, not a co-equal signal: matching prose means a message
 * that merely contains the word "error" is counted as an error, and one that
 * describes a real failure without those words is not. `probe with driver ...
 * failed with error -61` was classified as a single error while three genuine
 * err-level records next to it were silently dropped, because only one of the
 * four happened to hit a keyword.
 */
const KEYWORD_SEVERITIES: Array<[SeverityName, RegExp[]]> = [
	[
		'emerg',
		[/\bemerg\b/i, /\bpanic\b/i, /\bkernel panic\b/i, /\bunrecoverable\b/i],
	],
	['alert', [/\balert\b/i, /\baction required\b/i, /\bimmediate action\b/i]],
	['crit', [/\bcrit\b/i, /\bcritical\b/i, /\bfatal\b/i, /\bcorruption\b/i]],
	[
		'err',
		[
			/\berr\b/i,
			/\berror\b/i,
			/\bfailed\b/i,
			/\bfailure\b/i,
			/\bI\/O error\b/i,
			/\bOOM killer\b/i,
			/\bOut of memory\b/i,
			/\bOops\b/i,
			/\bsegfault\b/i,
		],
	],
	['warn', [/\bwarn\b/i, /\bwarning\b/i, /\bdeprecated\b/i, /\bobsolete\b/i]],
];

/**
 * Severity of one record: the kernel's own level when known, otherwise the
 * keyword fallback. `notice`/`info`/`debug` are reported as `null` because the
 * plugin does not count them.
 */
function classify(record: DmesgRecord): SeverityName | null {
	if (record.level) {
		return record.level === 'notice' ||
			record.level === 'info' ||
			record.level === 'debug'
			? null
			: record.level;
	}

	for (const [severity, patterns] of KEYWORD_SEVERITIES) {
		if (patterns.some((p) => p.test(record.text))) {
			return severity;
		}
	}

	return null;
}

/**
 * Analyze records for severity levels.
 *
 * The kernel's level is authoritative (syslog(2)); keywords are only consulted
 * for output that arrived without a `--decode` prefix.
 */
function analyzeSeverity(records: DmesgRecord[]): {
	emerg: number;
	alert: number;
	crit: number;
	err: number;
	warn: number;
} {
	const counts = {
		emerg: 0,
		alert: 0,
		crit: 0,
		err: 0,
		warn: 0,
	};

	for (const record of records) {
		const severity = classify(record);
		if (
			severity === 'emerg' ||
			severity === 'alert' ||
			severity === 'crit' ||
			severity === 'err' ||
			severity === 'warn'
		) {
			counts[severity]++;
		}
	}

	return counts;
}
