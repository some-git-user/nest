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
		http: '/plugins/check-apt-updates[?warn=<n>&crit=<n>&securityOnly=<true|false>]',
		shell:
			'./check_nest.sh check-apt-updates [warn=5] [crit=20] [securityOnly=<true|false>]',
	},
	help: `<h1>check-apt-updates</h1>
<p>Counts pending APT package updates from <code>apt list --upgradable</code>,
optionally restricted to security updates.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>5</td><td>WARNING at this many pending updates</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>20</td><td>CRITICAL at this many pending updates</td></tr>
    <tr><td><code>securityOnly</code></td><td>boolean</td><td>false</td><td>Count only updates from a <code>*-security</code> suite</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Below <code>warn</code></li>
  <li><strong>WARNING</strong> – At or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – At or above <code>crit</code>, or any security update when <code>securityOnly=true</code></li>
  <li><strong>UNKNOWN</strong> – <code>apt list</code> failed (usually a stale lock or a broken source)</li>
</ul>

<h2>How it works</h2>
<p>The first line of output is the literal <code>Listing...</code> and is
discarded. Each remaining line looks like
<code>curl/stable-security 8.5.0-1+deb13u1 amd64 [upgradable from: 8.5.0-1]</code>;
the suite is the second part of the first field, split on <code>/</code>. A
suite containing <code>security</code> counts as a security update.</p>

<p><code>APT_CONFIG</code> is not modified and no lock is taken:
<code>apt list</code> reads the cache written by the last
<code>apt update</code>, so this check is safe to run every few minutes and does
not fight unattended-upgrades. It therefore reports what was known at the last
<code>apt update</code>, not live repository state.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-apt-updates?warn=1&amp;crit=10&amp;securityOnly=true</code></pre>
<pre><code>./check_nest.sh check-apt-updates warn=0 crit=1 securityOnly=true</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (count)',
			type: 'number',
			default: '5',
		},
		{
			name: 'crit',
			label: 'Critical (count)',
			type: 'number',
			default: '20',
		},
		{
			name: 'securityOnly',
			label: 'Security updates only',
			type: 'boolean',
			default: 'false',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

type ParsedUpdate = {
	name: string;
	suite: string;
	isSecurity: boolean;
};

/** Parse `apt list --upgradable` output into package records. */
export const parseUpgradable = (stdout: string): ParsedUpdate[] => {
	const updates: ParsedUpdate[] = [];
	for (const line of stdout.split('\n')) {
		const trimmed = line.trim();
		if (
			trimmed.length === 0 ||
			trimmed === 'Listing...' ||
			trimmed.startsWith('W:') ||
			trimmed.startsWith('E:')
		) {
			continue;
		}
		if (!trimmed.includes('[upgradable from:')) {
			continue;
		}
		const firstField = trimmed.split(/\s+/)[0];
		const slash = firstField.indexOf('/');
		const name = slash >= 0 ? firstField.slice(0, slash) : firstField;
		const rest = slash >= 0 ? firstField.slice(slash + 1) : '';
		// Suites can look like `stable-security` or `deb.debian.org/debian-security`.
		const suite = rest.split(/\s/)[0];
		updates.push({
			name,
			suite,
			isSecurity: /security/i.test(suite) || /security/i.test(rest),
		});
	}
	return updates;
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

export const checkAptUpdates = async (params: {
	warn?: string | number;
	crit?: string | number;
	securityOnly?: boolean | string;
}): Promise<PluginReturn> => {
	const warn = parseNumber(params?.warn, 5);
	const crit = parseNumber(params?.crit, 20);
	const securityOnly = parseBool(params?.securityOnly);

	let stdout: string;
	try {
		const result = await execFileAsync(
			'apt',
			['list', '--upgradable', '--quiet=2'],
			{timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES},
		);
		stdout = result.stdout;
	} catch (error) {
		const err = error as {stdout?: string; stderr?: string; message?: string};
		// apt list can exit non-zero while still printing usable output (for
		// example with a warning about a broken source). Try to salvage it.
		const partial = err.stdout ?? '';
		if (parseUpgradable(partial).length === 0) {
			return {
				message: `UNKNOWN: apt list failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
				code: NagiosReturnCodes.UNKNOWN,
				performanceData: [],
			};
		}
		stdout = partial;
	}

	const all = parseUpgradable(stdout);
	const security = all.filter((update) => update.isSecurity);
	const counted = securityOnly ? security : all;

	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'apt_updates',
			value: counted.length,
			uom: '',
			warn: String(warn),
			crit: String(crit),
			min: 0,
		},
		{label: 'apt_updates_security', value: security.length, uom: '', min: 0},
		{label: 'apt_updates_total', value: all.length, uom: '', min: 0},
	];

	let code = NagiosReturnCodes.OK;
	if (counted.length >= crit) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (securityOnly && security.length > 0) {
		// A pending security patch is worth shouting about even when the count
		// is below the generic thresholds.
		code = NagiosReturnCodes.CRITICAL;
	} else if (counted.length >= warn) {
		code = NagiosReturnCodes.WARNING;
	}

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const sample = counted
		.slice(0, 5)
		.map((update) => update.name)
		.join(', ');
	const suffix = counted.length > 5 ? `, +${counted.length - 5} more` : '';

	return {
		message: `${statusText}: ${counted.length} pending update(s)${security.length > 0 ? ` (${security.length} security)` : ''}${sample.length > 0 ? `: ${sample}${suffix}` : ''}`,
		code,
		performanceData,
	};
};
