import fs from 'fs';
import type {
	NagiosPerformanceData,
	NagiosReturnCode,
} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-ram-usage[?warn=<percent>&crit=<percent>]',
		shell: './check_nest.sh check-ram-usage [warn=<percent>] [crit=<percent>]',
	},
	help: `<h1>check-ram-usage</h1>
<p>Reports Linux RAM utilization from <code>/proc/meminfo</code> and the five
processes consuming the most RAM.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>80</td><td>Warning threshold, percent of RAM used</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>90</td><td>Critical threshold, percent of RAM used</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – RAM usage is below <code>warn</code></li>
  <li><strong>WARNING</strong> – RAM usage is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – RAM usage is at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – procfs cannot be read, memory information is malformed, or parameters are invalid</li>
</ul>

<h2>Top consumers</h2>
<p>The message contains <code>top5=</code> with up to five entries in the form
<code>rank:pid:process:percent%</code>. Percentages use <code>MemTotal</code> as
their denominator. Processes are ranked by RSS bytes, with PID as a tie breaker;
processes with no RSS are omitted.</p>

<p>The corresponding <code>ram_top_1</code> through <code>ram_top_5</code>
performance entries contain percentages. Each also has a <code>_pid</code> and
<code>_bytes</code> entry. RSS can include shared pages, so process percentages
are not necessarily additive.</p>

<h2>Notes</h2>
<p>RAM used is <code>MemTotal - MemAvailable</code>, with <code>MemFree</code> as
a fallback on kernels without <code>MemAvailable</code>. Swap is monitored
separately by <code>check-swap</code>. No external commands or root privileges
are required.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-ram-usage?warn=80&amp;crit=90</code></pre>
<pre><code>./check_nest.sh check-ram-usage warn=80 crit=90</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (%)',
			type: 'number',
			default: '80',
			description: 'Percent of RAM used that triggers WARNING.',
		},
		{
			name: 'crit',
			label: 'Critical (%)',
			type: 'number',
			default: '90',
			description: 'Percent of RAM used that triggers CRITICAL.',
		},
	],
};

export type RamInfo = {
	totalKb: number;
	availableKb: number;
};

export type ProcessRam = {
	pid: number;
	name: string;
	rssKb: number;
};

export type RamConsumer = {
	pid: number;
	name: string;
	bytes: number;
	percent: number;
};

type RamParams = {
	warn?: string | number | boolean;
	crit?: string | number | boolean;
};

const PROC_ROOT = '/proc';
const MEMINFO_PATH = '/proc/meminfo';
const KB = 1024;
const GIB = 1024 * 1024 * 1024;
const DEFAULT_WARN = 80;
const DEFAULT_CRIT = 90;

/** Read RAM counters, using MemFree when MemAvailable is absent. */
export const parseMeminfo = (raw: string): RamInfo | null => {
	const fields: Record<string, number> = {};
	for (const line of raw.split('\n')) {
		const match = /^(MemTotal|MemFree|MemAvailable):\s+(\d+)\s+kB\s*$/.exec(
			line,
		);
		if (match) {
			const value = Number(match[2]);
			if (Number.isSafeInteger(value)) {
				fields[match[1]] = value;
			}
		}
	}

	const totalKb = fields['MemTotal'];
	const freeKb = fields['MemFree'];
	if (
		typeof totalKb !== 'number' ||
		totalKb <= 0 ||
		typeof freeKb !== 'number'
	) {
		return null;
	}

	return {
		totalKb,
		availableKb:
			typeof fields['MemAvailable'] === 'number'
				? fields['MemAvailable']
				: freeKb,
	};
};

/** Read a process name, PID and RSS from /proc/<pid>/status. */
export const parseProcessStatus = (
	raw: string,
	expectedPid?: number,
): ProcessRam | null => {
	const nameMatch = /^Name:[ \t]*(.*)$/m.exec(raw);
	const pidMatch = /^Pid:[ \t]*(\d+)[ \t]*$/m.exec(raw);
	const rssMatch = /^VmRSS:[ \t]*(\d+)[ \t]+kB[ \t]*$/m.exec(raw);
	if (!nameMatch || !pidMatch) {
		return null;
	}
	const pid = Number(pidMatch[1]);
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		(expectedPid !== undefined && pid !== expectedPid)
	) {
		return null;
	}
	const rssKb = rssMatch ? Number(rssMatch[1]) : 0;
	if (!Number.isSafeInteger(rssKb)) {
		return null;
	}

	return {pid, name: nameMatch[1], rssKb};
};

const readProcesses = (): ProcessRam[] => {
	const processes: ProcessRam[] = [];
	for (const entry of fs.readdirSync(PROC_ROOT)) {
		if (!/^\d+$/.test(entry)) {
			continue;
		}
		const pid = Number(entry);
		if (!Number.isSafeInteger(pid)) {
			continue;
		}

		try {
			const process = parseProcessStatus(
				fs.readFileSync(`${PROC_ROOT}/${entry}/status`, 'utf8'),
				pid,
			);
			if (process && process.rssKb > 0) {
				processes.push(process);
			}
		} catch {
			// Processes can exit between readdir and readFileSync.
		}
	}
	return processes;
};

export const getTopRamConsumers = (
	processes: readonly ProcessRam[],
	totalKb: number,
): RamConsumer[] => {
	if (totalKb <= 0) {
		return [];
	}

	return processes
		.map((process) => ({
			pid: process.pid,
			name: process.name,
			bytes: process.rssKb * KB,
			percent: (process.rssKb / totalKb) * 100,
		}))
		.sort((a, b) => b.bytes - a.bytes || a.pid - b.pid)
		.slice(0, 5);
};

const errorText = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === 'string') {
		return error;
	}
	return 'unknown error';
};

const unknownResult = (message: string): PluginReturn => ({
	message: `UNKNOWN: ${message}`,
	code: NagiosReturnCodes.UNKNOWN,
	performanceData: [],
});

const parseNumber = (
	value: string | number | boolean | undefined,
	defaultValue: number,
	name: string,
	errors: string[],
): number => {
	if (value === undefined || String(value).trim() === '') {
		return defaultValue;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
		errors.push(`${name} must be a number between 0 and 100`);
		return defaultValue;
	}
	return parsed;
};

const round = (value: number): number => Number(value.toFixed(2));

const formatGiB = (kb: number): string => ((kb * KB) / GIB).toFixed(2);

const formatProcessName = (name: string): string => {
	const withoutControls = Array.from(name, (character) => {
		const code = character.charCodeAt(0);
		return code <= 31 || code === 127 ? ' ' : character;
	}).join('');
	const cleaned = withoutControls
		.replace(/\s+/g, ' ')
		.replace(/[,:]/g, '_')
		.trim();
	return cleaned.length > 0 ? cleaned.slice(0, 80) : 'unknown';
};

const formatTop = (top: readonly RamConsumer[]): string => {
	if (top.length === 0) {
		return 'none';
	}
	return top
		.map(
			(process, index) =>
				`${index + 1}:${process.pid}:${formatProcessName(process.name)}:${process.percent.toFixed(2)}%`,
		)
		.join(',');
};

const statusFor = (
	percent: number,
	warn: number,
	crit: number,
): NagiosReturnCode => {
	if (percent >= crit) {
		return NagiosReturnCodes.CRITICAL;
	}
	if (percent >= warn) {
		return NagiosReturnCodes.WARNING;
	}
	return NagiosReturnCodes.OK;
};

const statusText = (code: NagiosReturnCode): string => {
	if (code === NagiosReturnCodes.CRITICAL) {
		return 'CRITICAL';
	}
	if (code === NagiosReturnCodes.WARNING) {
		return 'WARNING';
	}
	return 'OK';
};

export const checkRamUsage = (params: RamParams): PluginReturn => {
	const errors: string[] = [];
	const warn = parseNumber(params?.warn, DEFAULT_WARN, 'warn', errors);
	const crit = parseNumber(params?.crit, DEFAULT_CRIT, 'crit', errors);

	if (errors.length > 0) {
		return unknownResult(errors.join('; '));
	}
	if (crit < warn) {
		return unknownResult(`crit (${crit}) must not be below warn (${warn})`);
	}

	let raw: string;
	let processes: ProcessRam[];
	try {
		raw = fs.readFileSync(MEMINFO_PATH, 'utf8');
		processes = readProcesses();
	} catch (error) {
		return unknownResult(`cannot read /proc - ${errorText(error)}`);
	}

	const memory = parseMeminfo(raw);
	if (!memory) {
		return unknownResult(`could not parse ${MEMINFO_PATH}`);
	}

	const usedKb = Math.max(memory.totalKb - memory.availableKb, 0);
	const ramPercent = (usedKb / memory.totalKb) * 100;
	const code = statusFor(ramPercent, warn, crit);
	const top = getTopRamConsumers(processes, memory.totalKb);

	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'ram_used_percent',
			value: round(ramPercent),
			uom: '%',
			warn: String(warn),
			crit: String(crit),
			min: 0,
			max: 100,
		},
		{label: 'ram_used_bytes', value: usedKb * KB, uom: 'B'},
		{label: 'ram_total_bytes', value: memory.totalKb * KB, uom: 'B'},
		{
			label: 'ram_available_bytes',
			value: Math.min(memory.availableKb, memory.totalKb) * KB,
			uom: 'B',
		},
	];

	top.forEach((process, index) => {
		performanceData.push(
			{
				label: `ram_top_${index + 1}`,
				value: round(process.percent),
				uom: '%',
				min: 0,
				max: 100,
			},
			{
				label: `ram_top_${index + 1}_pid`,
				value: process.pid,
				uom: '',
			},
			{
				label: `ram_top_${index + 1}_bytes`,
				value: process.bytes,
				uom: 'B',
			},
		);
	});

	return {
		message: `${statusText(code)}: RAM ${ramPercent.toFixed(2)}% used (${formatGiB(usedKb)} GiB of ${formatGiB(memory.totalKb)} GiB); top5=${formatTop(top)}`,
		code,
		performanceData,
	};
};
