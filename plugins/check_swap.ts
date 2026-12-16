import fs from 'fs';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-swap[?warn=<percent>&crit=<percent>]',
		shell: './check_nest.sh check-swap [warn=<percent>] [crit=<percent>]',
	},
	help: `<h1>check-swap</h1>
<p>Reports swap utilisation from <code>/proc/meminfo</code>
(<code>SwapTotal</code> / <code>SwapFree</code>).</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>20</td><td>Warning threshold, percent of swap in use</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>40</td><td>Critical threshold, percent of swap in use</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Below warning threshold, or no swap configured</li>
  <li><strong>WARNING</strong> – Usage at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – Usage at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – <code>/proc/meminfo</code> unreadable or malformed</li>
</ul>

<p>A system with <code>SwapTotal: 0</code> returns OK and says so explicitly, so
that "swap disabled" is never mistaken for "swap exhausted".</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-swap?warn=10&amp;crit=25</code></pre>
<pre><code>./check_nest.sh check-swap warn=10 crit=25</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (%)',
			type: 'number',
			default: '20',
			description: 'Percent of swap in use that triggers WARNING.',
		},
		{
			name: 'crit',
			label: 'Critical (%)',
			type: 'number',
			default: '40',
			description: 'Percent of swap in use that triggers CRITICAL.',
		},
	],
};

const MEMINFO_PATH = '/proc/meminfo';
const KB = 1024;
const GB = 1024 * 1024;

const parseThreshold = (
	value: string | number | boolean | undefined,
	def: number,
	name: string,
	errors: string[],
): number => {
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
		errors.push(`${name} must be a number between 0 and 100`);
		return def;
	}
	return parsed;
};

/** Extract the kB values for the two swap fields we need. */
export const parseSwapMeminfo = (
	raw: string,
): {totalKb: number; freeKb: number} | null => {
	const fields: Record<string, number> = {};
	for (const line of raw.split('\n')) {
		const match = /^(SwapTotal|SwapFree):\s+(\d+)\s*kB\s*$/.exec(line);
		if (match) {
			fields[match[1]] = Number(match[2]);
		}
	}
	if (
		typeof fields['SwapTotal'] !== 'number' ||
		typeof fields['SwapFree'] !== 'number'
	) {
		return null;
	}
	return {totalKb: fields['SwapTotal'], freeKb: fields['SwapFree']};
};

export const checkSwap = (params: {
	warn?: string | number;
	crit?: string | number;
}): PluginReturn => {
	const errors: string[] = [];
	const warn = parseThreshold(params?.warn, 20, 'warn', errors);
	const crit = parseThreshold(params?.crit, 40, 'crit', errors);

	if (errors.length > 0) {
		return {
			message: `UNKNOWN: ${errors.join('; ')}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	let raw: string;
	try {
		raw = fs.readFileSync(MEMINFO_PATH, 'utf-8');
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return {
			message: `UNKNOWN: cannot read ${MEMINFO_PATH} - ${errorMessage}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const parsed = parseSwapMeminfo(raw);
	if (!parsed) {
		return {
			message: `UNKNOWN: SwapTotal/SwapFree not found in ${MEMINFO_PATH}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const {totalKb, freeKb} = parsed;
	const usedKb = Math.max(totalKb - freeKb, 0);

	if (totalKb === 0) {
		return {
			message: 'OK: no swap configured',
			code: NagiosReturnCodes.OK,
			performanceData: [
				{
					label: 'swap_used_percent',
					value: 0,
					uom: '%',
					warn: String(warn),
					crit: String(crit),
					min: 0,
					max: 100,
				},
				{label: 'swap_total_bytes', value: 0, uom: 'B'},
				{label: 'swap_used_bytes', value: 0, uom: 'B'},
				{label: 'swap_free_bytes', value: 0, uom: 'B'},
			],
		};
	}

	const usedPercent = (usedKb / totalKb) * 100;

	let code = NagiosReturnCodes.OK;
	if (usedPercent >= crit) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (usedPercent >= warn) {
		code = NagiosReturnCodes.WARNING;
	}

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	return {
		message: `${statusText}: swap ${usedPercent.toFixed(1)}% used (${(usedKb / GB).toFixed(2)} GiB of ${(totalKb / GB).toFixed(2)} GiB)`,
		code,
		performanceData: [
			{
				label: 'swap_used_percent',
				value: Number(usedPercent.toFixed(2)),
				uom: '%',
				warn: String(warn),
				crit: String(crit),
				min: 0,
				max: 100,
			},
			{label: 'swap_total_bytes', value: totalKb * KB, uom: 'B'},
			{label: 'swap_used_bytes', value: usedKb * KB, uom: 'B'},
			{label: 'swap_free_bytes', value: freeKb * KB, uom: 'B'},
		],
	};
};
