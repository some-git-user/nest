import {execFile} from 'child_process';
import {promisify} from 'util';
import type {NagiosPerformanceData} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-processes[?pattern=<text>&match=<full|name>&min=<n>&max=<n>&warn=<n>&crit=<n>]',
		shell:
			'./check_nest.sh check-processes pattern="/usr/sbin/sshd -D" [match=full] [min=1] [max=0]',
	},
	help: `<h1>check-processes</h1>
<p>Counts running processes matching a pattern and optionally asserts a minimum
count, which is how you check "this daemon is alive" for something systemd does
not manage.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>pattern</code></td><td>text</td><td>&nbsp;(required)</td><td>Substring or regex to match against the command line</td></tr>
    <tr><td><code>match</code></td><td>text</td><td><code>full</code></td><td><code>full</code> matches the whole command line, <code>name</code> matches only the executable name</td></tr>
    <tr><td><code>regex</code></td><td>boolean</td><td>false</td><td>Treat <code>pattern</code> as a regular expression instead of a substring</td></tr>
    <tr><td><code>min</code></td><td>number</td><td>1</td><td>CRITICAL when fewer than this many processes match (0 disables)</td></tr>
    <tr><td><code>max</code></td><td>number</td><td>0</td><td>WARNING when more than this many match (0 disables)</td></tr>
    <tr><td><code>exclude</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated substrings; matching command lines are ignored</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Count is within limits</li>
  <li><strong>WARNING</strong> – Count above <code>max</code></li>
  <li><strong>CRITICAL</strong> – Count below <code>min</code></li>
  <li><strong>UNKNOWN</strong> – <code>pattern</code> missing or <code>ps</code> failed</li>
</ul>

<h2>Why not pgrep?</h2>
<p><code>pgrep -f</code> matches its own invocation when the pattern appears in
the caller's command line, and it cannot distinguish the executable name from the
full command line. Reading <code>ps -eo pid=,comm=,args=</code> and filtering in
process avoids both problems, and lets the plugin exclude its own helper
processes explicitly.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-processes?pattern=/usr/sbin/sshd&amp;match=name&amp;min=1</code></pre>
<pre><code>./check_nest.sh check-processes pattern="dockerd" match=name min=1 max=1</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'pattern',
			label: 'Pattern',
			type: 'text',
			required: true,
			description: 'Substring or regex matched against the command line.',
		},
		{
			name: 'match',
			label: 'Match target',
			type: 'text',
			default: 'full',
			description: 'full (whole command line) or name (executable only).',
		},
		{
			name: 'regex',
			label: 'Pattern is a regex',
			type: 'boolean',
			default: 'false',
		},
		{
			name: 'min',
			label: 'Minimum count',
			type: 'number',
			default: '1',
			description: 'CRITICAL below this. 0 disables the lower bound.',
		},
		{
			name: 'max',
			label: 'Maximum count',
			type: 'number',
			default: '0',
			description: 'WARNING above this. 0 disables the upper bound.',
		},
		{
			name: 'exclude',
			label: 'Exclude (csv)',
			type: 'text',
			description: 'Ignore command lines containing any of these substrings.',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

type Proc = {pid: number; comm: string; args: string};

/**
 * Parse `ps -eo pid=,comm=,args=`. `comm` is truncated by the kernel to 15
 * characters, so `args` carries the authoritative command line.
 */
export const parsePsOutput = (stdout: string): Proc[] => {
	const procs: Proc[] = [];
	for (const line of stdout.split('\n')) {
		const trimmed = line.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const pidEnd = trimmed.indexOf(' ');
		if (pidEnd <= 0) {
			continue;
		}
		const pid = Number(trimmed.slice(0, pidEnd));
		if (!Number.isFinite(pid)) {
			continue;
		}
		const remainder = trimmed.slice(pidEnd + 1);
		const commEnd = remainder.indexOf(' ');
		const comm = commEnd < 0 ? remainder : remainder.slice(0, commEnd);
		const args = commEnd < 0 ? '' : remainder.slice(commEnd + 1);
		procs.push({pid, comm, args});
	}
	return procs;
};

const parseNumber = (
	value: string | number | boolean | undefined,
	def: number,
): number => {
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const parsed = Number(String(value).trim());
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : def;
};

const parseBool = (value: boolean | string | undefined): boolean => {
	if (typeof value === 'boolean') {
		return value;
	}
	if (value === undefined) {
		return false;
	}
	return ['1', 'true', 'yes'].includes(String(value).trim().toLowerCase());
};

export const checkProcesses = async (params: {
	pattern?: string;
	match?: string;
	regex?: boolean | string;
	min?: string | number;
	max?: string | number;
	exclude?: string;
}): Promise<PluginReturn> => {
	const pattern = (params?.pattern ?? '').trim();
	if (pattern.length === 0) {
		return {
			message: 'UNKNOWN: pattern parameter is required',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const matchTarget = (params?.match ?? 'full').trim().toLowerCase();
	if (!['full', 'name'].includes(matchTarget)) {
		return {
			message: 'UNKNOWN: match must be full or name',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const useRegex = parseBool(params?.regex);
	const min = parseNumber(params?.min, 1);
	const max = parseNumber(params?.max, 0);
	const excludes = (params?.exclude ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

	let matcher: (proc: Proc) => boolean;
	if (useRegex) {
		let re: RegExp;
		try {
			re = new RegExp(pattern);
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			return {
				message: `UNKNOWN: invalid regex - ${errorMessage}`,
				code: NagiosReturnCodes.UNKNOWN,
				performanceData: [],
			};
		}
		matcher = (proc) => re.test(matchTarget === 'name' ? proc.comm : proc.args);
	} else {
		matcher = (proc) =>
			(matchTarget === 'name' ? proc.comm : proc.args).includes(pattern);
	}

	let stdout: string;
	try {
		const result = await execFileAsync('ps', ['-eo', 'pid=,comm=,args='], {
			timeout: EXEC_TIMEOUT_MS,
			maxBuffer: EXEC_MAX_BUFFER_BYTES,
		});
		stdout = result.stdout;
	} catch (error) {
		const err = error as {stderr?: string; message?: string};
		return {
			message: `UNKNOWN: ps failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	// No self-exclusion is needed: `ps` is a child whose own command line is
	// just "ps -eo ...", so it cannot match a real pattern. The nest process
	// itself is deliberately included -- checking `pattern=nest` should see it.
	const matched = parsePsOutput(stdout).filter(
		(proc) =>
			!excludes.some((needle) => proc.args.includes(needle)) && matcher(proc),
	);

	const count = matched.length;

	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'process_count',
			value: count,
			uom: '',
			// Nagios ranges describe the alerting interval: `N:` alerts below N
			// (the min-count rule) and `~:N` alerts above N (the max-count rule).
			warn: max > 0 ? `~:${max}` : null,
			crit: min > 0 ? `${min}:` : null,
			min: 0,
		},
	];

	let code = NagiosReturnCodes.OK;
	if (min > 0 && count < min) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (max > 0 && count > max) {
		code = NagiosReturnCodes.WARNING;
	}

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const bounds = [min > 0 ? `min=${min}` : '', max > 0 ? `max=${max}` : '']
		.filter(Boolean)
		.join(' ');

	return {
		message: `${statusText}: ${count} process(es) matching "${pattern}"${bounds.length > 0 ? ` (${bounds})` : ''}`,
		code,
		performanceData,
	};
};

export type {Proc};
