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
		http: '/plugins/check-cpu-usage[?warn=<percent>&crit=<percent>&interval=<ms>]',
		shell:
			'./check_nest.sh check-cpu-usage [warn=<percent>] [crit=<percent>] [interval=<ms>]',
	},
	help: `<h1>check-cpu-usage</h1>
<p>Measures Linux CPU utilization from two <code>/proc/stat</code> samples and
reports the five processes with the largest CPU-time increases.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>80</td><td>Warning threshold, percent of total CPU capacity used</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>90</td><td>Critical threshold, percent of total CPU capacity used</td></tr>
    <tr><td><code>interval</code></td><td>number</td><td>1000</td><td>Time between samples in milliseconds (100–10000)</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – CPU usage is below <code>warn</code></li>
  <li><strong>WARNING</strong> – CPU usage is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – CPU usage is at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – procfs cannot be read, counters are invalid, or parameters are invalid</li>
</ul>

<h2>Top consumers</h2>
<p>The message contains <code>top5=</code> followed by up to five entries in the
form <code>rank:pid:process:percent%</code>. Process percentages are shares of
total CPU capacity across all CPUs, so one fully busy core is 100/N% on an N-core
machine. The same percentages and PIDs are emitted as <code>cpu_top_1</code> through
<code>cpu_top_5</code> and <code>cpu_top_1_pid</code> through
<code>cpu_top_5_pid</code> performance data. Processes that exit, are unreadable,
or have a reused PID between samples are skipped.</p>

<h2>Notes</h2>
<p>CPU usage is calculated from counter deltas, not from a single instantaneous
reading. Idle and iowait time are treated as not busy; guest time is not counted
again because it is already included in user and nice time. No external commands
or root privileges are required.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-cpu-usage?warn=75&amp;crit=90&amp;interval=1000</code></pre>
<pre><code>./check_nest.sh check-cpu-usage warn=75 crit=90 interval=1000</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (%)',
			type: 'number',
			default: '80',
			description: 'Percent of total CPU capacity that triggers WARNING.',
		},
		{
			name: 'crit',
			label: 'Critical (%)',
			type: 'number',
			default: '90',
			description: 'Percent of total CPU capacity that triggers CRITICAL.',
		},
		{
			name: 'interval',
			label: 'Sample interval (ms)',
			type: 'number',
			default: '1000',
			description: 'Milliseconds between the two procfs samples.',
		},
	],
};

export type CpuTimes = {
	total: number;
	idle: number;
};

export type ProcessTimes = {
	pid: number;
	name: string;
	ticks: number;
	startTime: number;
};

export type ProcessUsage = {
	pid: number;
	name: string;
	percent: number;
};

type CpuUsage = {
	totalDelta: number;
	percent: number;
};

type Snapshot = {
	cpu: CpuTimes;
	processes: Map<number, ProcessTimes>;
};

type CpuParams = {
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	interval?: string | number | boolean;
};

const PROC_ROOT = '/proc';
const CPU_STAT_PATH = '/proc/stat';
const DEFAULT_WARN = 80;
const DEFAULT_CRIT = 90;
const DEFAULT_INTERVAL = 1000;
const MIN_INTERVAL = 100;
const MAX_INTERVAL = 10_000;

/** Parse the aggregate cpu line, excluding guest fields already in user/nice. */
export const parseCpuStat = (raw: string): CpuTimes | null => {
	const line = raw.split('\n').find((candidate) => /^cpu\s+/.test(candidate));
	if (!line) {
		return null;
	}

	const fields = line
		.trim()
		.split(/\s+/)
		.slice(1)
		.map((field) => Number(field));
	const times = fields.slice(0, 8);
	if (
		times.length < 4 ||
		times.some((value) => !Number.isFinite(value) || value < 0)
	) {
		return null;
	}
	while (times.length < 8) {
		times.push(0);
	}

	return {
		total: times.reduce((sum, value) => sum + value, 0),
		idle: times[3] + times[4],
	};
};

/** Parse pid, comm, utime, stime and starttime from a /proc/<pid>/stat row. */
export const parseProcessStat = (raw: string): ProcessTimes | null => {
	const open = raw.indexOf('(');
	const close = raw.lastIndexOf(')');
	if (open <= 0 || close < open) {
		return null;
	}

	const pid = Number(raw.slice(0, open).trim());
	const fields = raw
		.slice(close + 1)
		.trim()
		.split(/\s+/);
	if (!Number.isSafeInteger(pid) || pid <= 0 || fields.length < 20) {
		return null;
	}

	// After comm, field 3 (state) is index 0; utime/stime/starttime are 14/15/22.
	const userTicks = Number(fields[11]);
	const systemTicks = Number(fields[12]);
	const startTime = Number(fields[19]);
	if (
		![userTicks, systemTicks, startTime].every(
			(value) => Number.isFinite(value) && value >= 0,
		)
	) {
		return null;
	}

	return {
		pid,
		name: raw.slice(open + 1, close),
		ticks: userTicks + systemTicks,
		startTime,
	};
};

const readProcessSnapshot = (): Map<number, ProcessTimes> => {
	const snapshot = new Map<number, ProcessTimes>();
	for (const entry of fs.readdirSync(PROC_ROOT)) {
		if (!/^\d+$/.test(entry)) {
			continue;
		}
		const pid = Number(entry);
		if (!Number.isSafeInteger(pid)) {
			continue;
		}

		try {
			const process = parseProcessStat(
				fs.readFileSync(`${PROC_ROOT}/${entry}/stat`, 'utf8'),
			);
			if (process?.pid === pid) {
				snapshot.set(pid, process);
			}
		} catch {
			// A process can exit between readdir and readFileSync.
		}
	}
	return snapshot;
};

const readSnapshot = (): Snapshot => {
	const cpu = parseCpuStat(fs.readFileSync(CPU_STAT_PATH, 'utf8'));
	if (!cpu) {
		throw new Error(`could not parse ${CPU_STAT_PATH}`);
	}
	return {cpu, processes: readProcessSnapshot()};
};

const delay = (milliseconds: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});

export const calculateCpuUsage = (
	before: CpuTimes,
	after: CpuTimes,
): CpuUsage | null => {
	const totalDelta = after.total - before.total;
	const idleDelta = after.idle - before.idle;
	if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) {
		return null;
	}
	return {
		totalDelta,
		percent: ((totalDelta - idleDelta) / totalDelta) * 100,
	};
};

export const getTopProcesses = (
	before: ReadonlyMap<number, ProcessTimes>,
	after: ReadonlyMap<number, ProcessTimes>,
	totalDelta: number,
): ProcessUsage[] => {
	if (totalDelta <= 0) {
		return [];
	}

	const consumers: ProcessUsage[] = [];
	for (const [pid, afterProcess] of after) {
		const beforeProcess = before.get(pid);
		if (
			!beforeProcess ||
			beforeProcess.startTime !== afterProcess.startTime ||
			afterProcess.ticks <= beforeProcess.ticks
		) {
			continue;
		}
		consumers.push({
			pid,
			name: afterProcess.name,
			percent: ((afterProcess.ticks - beforeProcess.ticks) / totalDelta) * 100,
		});
	}

	consumers.sort((a, b) => b.percent - a.percent || a.pid - b.pid);
	return consumers.slice(0, 5);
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
	min: number,
	max: number,
	integer = false,
): number => {
	if (value === undefined || String(value).trim() === '') {
		return defaultValue;
	}
	const parsed = Number(String(value).trim());
	if (
		!Number.isFinite(parsed) ||
		parsed < min ||
		parsed > max ||
		(integer && !Number.isInteger(parsed))
	) {
		errors.push(
			`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`,
		);
		return defaultValue;
	}
	return parsed;
};

const round = (value: number): number => Number(value.toFixed(2));

const formatProcessName = (name: string): string => {
	const withoutControls = Array.from(name, (character) => {
		const code = character.charCodeAt(0);
		return code <= 31 || code === 127 ? ' ' : character;
	}).join('');
	const cleaned = withoutControls.replace(/\s+/g, ' ').trim();
	return cleaned.length > 0 ? cleaned.slice(0, 80) : 'unknown';
};

const formatTop = (top: ProcessUsage[]): string => {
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

export const checkCpuUsage = async (
	params: CpuParams,
): Promise<PluginReturn> => {
	const errors: string[] = [];
	const warn = parseNumber(params.warn, DEFAULT_WARN, 'warn', errors, 0, 100);
	const crit = parseNumber(params.crit, DEFAULT_CRIT, 'crit', errors, 0, 100);
	const interval = parseNumber(
		params.interval,
		DEFAULT_INTERVAL,
		'interval',
		errors,
		MIN_INTERVAL,
		MAX_INTERVAL,
		true,
	);

	if (errors.length > 0) {
		return unknownResult(errors.join('; '));
	}
	if (crit < warn) {
		return unknownResult(`crit (${crit}) must not be below warn (${warn})`);
	}

	let initial: Snapshot;
	try {
		initial = readSnapshot();
	} catch (error) {
		return unknownResult(`cannot read /proc - ${errorText(error)}`);
	}

	await delay(interval);

	let final: Snapshot;
	try {
		final = readSnapshot();
	} catch (error) {
		return unknownResult(`cannot read /proc - ${errorText(error)}`);
	}

	const cpu = calculateCpuUsage(initial.cpu, final.cpu);
	if (!cpu) {
		return unknownResult('invalid CPU counter delta');
	}

	const top = getTopProcesses(
		initial.processes,
		final.processes,
		cpu.totalDelta,
	);
	const code: NagiosReturnCode =
		cpu.percent >= crit
			? NagiosReturnCodes.CRITICAL
			: cpu.percent >= warn
				? NagiosReturnCodes.WARNING
				: NagiosReturnCodes.OK;
	const status =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'cpu_usage',
			value: round(cpu.percent),
			uom: '%',
			warn: String(warn),
			crit: String(crit),
			min: 0,
			max: 100,
		},
	];
	top.forEach((process, index) => {
		performanceData.push({
			label: `cpu_top_${index + 1}`,
			value: round(process.percent),
			uom: '%',
			min: 0,
			max: 100,
		});
		performanceData.push({
			label: `cpu_top_${index + 1}_pid`,
			value: process.pid,
			uom: '',
		});
	});

	return {
		message: `${status}: CPU ${cpu.percent.toFixed(2)}% used; top5=${formatTop(top)}`,
		code,
		performanceData,
	};
};
