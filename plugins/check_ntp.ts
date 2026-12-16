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
		http: '/plugins/check-ntp[?warn=<seconds>&crit=<seconds>&source=<auto|timedatectl|chronyc>]',
		shell: './check_nest.sh check-ntp [warn=1] [crit=5] [source=auto]',
	},
	help: `<h1>check-ntp</h1>
<p>Verifies the system clock is synchronised, and reports the offset when the
time daemon exposes one.</p>

<h2>Sources</h2>
<ul>
  <li><code>timedatectl show -p NTPSynchronized</code> – works with
      systemd-timesyncd (the Debian default) and reports a boolean only</li>
  <li><code>chronyc tracking</code> – synchronisation comes from
      <code>Leap status</code> (<code>Normal</code> versus
      <code>Not synchronised</code>), and the offset from
      <code>System time</code> / <code>Last offset</code> when chrony is
      installed, which gives a real offset in seconds</li>
  <li><code>auto</code> (default) – prefer chronyc when present, otherwise fall
      back to timedatectl</li>
</ul>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>1</td><td>WARNING at this absolute offset in seconds</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>5</td><td>CRITICAL at this absolute offset in seconds</td></tr>
    <tr><td><code>source</code></td><td>text</td><td><code>auto</code></td><td>Force a source: <code>auto</code>, <code>timedatectl</code> or <code>chronyc</code></td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Synchronised and within <code>warn</code></li>
  <li><strong>WARNING</strong> – Offset at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – Not synchronised, or offset at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – Neither tool is available</li>
</ul>

<h2>Note</h2>
<p>With timesyncd there is no offset to read, so the check degrades to a boolean
and says so in the output. If you need offset alerting on a timesyncd host,
install chrony or compare against an external time source at the metrics layer.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-ntp?warn=0.5&amp;crit=2</code></pre>
<pre><code>./check_nest.sh check-ntp source=chronyc crit=1</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (seconds)',
			type: 'number',
			default: '1',
		},
		{
			name: 'crit',
			label: 'Critical (seconds)',
			type: 'number',
			default: '5',
		},
		{
			name: 'source',
			label: 'Source',
			type: 'text',
			default: 'auto',
			description: 'auto, timedatectl or chronyc.',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 10_000;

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

/** Pull the offset in seconds out of `chronyc tracking` output. */
export const parseChronycTracking = (stdout: string): number | null => {
	for (const line of stdout.split('\n')) {
		if (!/System time|Last offset/i.test(line)) {
			continue;
		}
		const match = /([-+]?\d*\.?\d+)\s*seconds/i.exec(line);
		if (match) {
			const value = Number(match[1]);
			if (Number.isFinite(value)) {
				return value;
			}
		}
	}
	return null;
};

/**
 * Whether chrony considers the clock synchronised, from `chronyc tracking`.
 *
 * The authoritative field is `Leap status`: it reads `Normal` while synced and
 * `Not synchronised` when no usable source exists. A `System time` line is
 * printed in both cases, so the presence of an offset says nothing about sync.
 */
export const parseChronycLeapStatus = (stdout: string): boolean | null => {
	const match = /^Leap status\s*:\s*(.+)$/im.exec(stdout);
	if (!match) {
		return null;
	}
	const status = match[1].trim().toLowerCase();
	if (status === 'normal') {
		return true;
	}
	if (status === 'not synchronised' || status === 'not synchronized') {
		return false;
	}
	return null;
};

/** Read `NTPSynchronized=yes|no` from `timedatectl show`. */
export const parseTimedatectl = (stdout: string): boolean | null => {
	const match = /^NTPSynchronized=(yes|no)$/m.exec(stdout);
	if (!match) {
		return null;
	}
	return match[1] === 'yes';
};

const run = async (
	cmd: string,
	args: string[],
): Promise<{ok: boolean; stdout: string; error: string}> => {
	try {
		const result = await execFileAsync(cmd, args, {timeout: EXEC_TIMEOUT_MS});
		return {ok: true, stdout: result.stdout, error: ''};
	} catch (error) {
		const err = error as {
			stdout?: string;
			stderr?: string;
			message?: string;
		};
		return {
			ok: false,
			stdout: err.stdout ?? '',
			error: (err.stderr ?? err.message ?? `${cmd} failed`).trim(),
		};
	}
};

export const checkNtp = async (params: {
	warn?: string | number;
	crit?: string | number;
	source?: string;
}): Promise<PluginReturn> => {
	const warn = parseNumber(params?.warn, 1);
	const crit = parseNumber(params?.crit, 5);
	const source = (params?.source ?? 'auto').trim().toLowerCase();

	if (!['auto', 'timedatectl', 'chronyc'].includes(source)) {
		return {
			message: 'UNKNOWN: source must be auto, timedatectl or chronyc',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const performanceData: NagiosPerformanceData[] = [];
	let offset: number | null = null;
	let synchronized: boolean | null = null;
	const notes: string[] = [];

	const wantChrony = source === 'auto' || source === 'chronyc';
	const wantTimedate = source === 'auto' || source === 'timedatectl';

	if (wantChrony) {
		const chrony = await run('chronyc', ['tracking']);
		if (chrony.ok) {
			offset = parseChronycTracking(chrony.stdout);
			const leap = parseChronycLeapStatus(chrony.stdout);
			if (leap !== null) {
				synchronized = leap;
			}
			if (offset !== null || leap !== null) {
				notes.push('chronyc');
			}
		} else if (source === 'chronyc') {
			return {
				message: `UNKNOWN: chronyc failed - ${chrony.error}`,
				code: NagiosReturnCodes.UNKNOWN,
				performanceData: [],
			};
		}
	}

	if (synchronized === null && wantTimedate) {
		const td = await run('timedatectl', ['show', '-p', 'NTPSynchronized']);
		if (td.ok) {
			synchronized = parseTimedatectl(td.stdout);
			if (synchronized !== null && notes.length === 0) {
				notes.push('timedatectl');
			}
		} else if (source === 'timedatectl') {
			return {
				message: `UNKNOWN: timedatectl failed - ${td.error}`,
				code: NagiosReturnCodes.UNKNOWN,
				performanceData: [],
			};
		}
	}

	if (synchronized === null && offset === null) {
		return {
			message: 'UNKNOWN: neither chronyc nor timedatectl provided a result',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const absOffset = offset === null ? null : Math.abs(offset);

	let code = NagiosReturnCodes.OK;
	if (synchronized === false) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (absOffset !== null && absOffset >= crit) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (absOffset !== null && absOffset >= warn) {
		code = NagiosReturnCodes.WARNING;
	}

	if (absOffset !== null) {
		performanceData.push({
			label: 'ntp_offset_seconds',
			value: Number(absOffset.toFixed(6)),
			uom: 's',
			warn: String(warn),
			crit: String(crit),
			min: 0,
		});
	}
	performanceData.push({
		label: 'ntp_synchronized',
		value: synchronized === true ? 1 : 0,
		uom: '',
	});

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const detail =
		absOffset !== null
			? `offset ${absOffset.toFixed(3)}s`
			: synchronized === true
				? 'synchronised (no offset reported)'
				: 'not synchronised';

	// notes is always non-empty here: reaching this point requires a result from
	// one of the tools, and each tool records its note whenever it provides one.
	return {
		message: `${statusText}: ${detail} [${notes.join('+')}]`,
		code,
		performanceData,
	};
};
