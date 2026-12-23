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

export type DiskStats = {
	major: number;
	minor: number;
	name: string;
	reads: number;
	readSectors: number;
	readTimeMs: number;
	writes: number;
	writeSectors: number;
	writeTimeMs: number;
	inProgress: number;
	ioTimeMs: number;
	weightedIoTimeMs: number;
};

export type DiskMetrics = {
	major: number;
	minor: number;
	name: string;
	readBytesPerSecond: number;
	writeBytesPerSecond: number;
	latencyMs: number;
	utilizationPercent: number;
	queueDepth: number;
};

type DiskIoParams = {
	devices?: string | number | boolean;
	interval?: string | number | boolean;
	warnLatency?: string | number | boolean;
	critLatency?: string | number | boolean;
	warnUtil?: string | number | boolean;
	critUtil?: string | number | boolean;
};

type DiskConfig = {
	devices: string[];
	interval: number;
	warnLatency: number;
	critLatency: number;
	warnUtil: number;
	critUtil: number;
};

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-disk-io[?devices=<csv>&interval=<ms>&warnLatency=<ms>&critLatency=<ms>&warnUtil=<percent>&critUtil=<percent>]',
		shell:
			'./check_nest.sh check-disk-io [devices=<csv>] [interval=<ms>] [warnLatency=<ms>] [critLatency=<ms>] [warnUtil=<percent>] [critUtil=<percent>]',
	},
	help: `<h1>check-disk-io</h1>
<p>Measures Linux block-device I/O from two <code>/proc/diskstats</code>
samples. By default it monitors whole disks from <code>/sys/block</code> and
skips loop, ram, and zram devices. Use <code>devices</code> to select specific
whole disks or partitions explicitly.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>devices</code></td><td>text</td><td>all whole disks</td><td>Comma-separated device names, e.g. <code>sda,nvme0n1</code></td></tr>
    <tr><td><code>interval</code></td><td>number</td><td>1000</td><td>Time between samples in milliseconds (100–10000)</td></tr>
    <tr><td><code>warnLatency</code></td><td>number</td><td>20</td><td>WARNING average I/O latency in milliseconds</td></tr>
    <tr><td><code>critLatency</code></td><td>number</td><td>50</td><td>CRITICAL average I/O latency in milliseconds</td></tr>
    <tr><td><code>warnUtil</code></td><td>number</td><td>80</td><td>WARNING device utilization percent</td></tr>
    <tr><td><code>critUtil</code></td><td>number</td><td>95</td><td>CRITICAL device utilization percent</td></tr>
  </tbody>
</table>

<h2>Metrics</h2>
<ul>
  <li>Read and write throughput in bytes per second</li>
  <li>Average read/write latency in milliseconds</li>
  <li>Device utilization percent</li>
  <li>Average queue depth</li>
</ul>

<p>Throughput uses 512-byte sectors from diskstats. Latency is the combined
read/write time divided by completed operations; it is zero when no operations
completed. Queue depth is weighted I/O time divided by elapsed time. Utilization
is device busy time divided by elapsed time and can exceed 100% on some devices.</p>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – All selected devices are below both thresholds</li>
  <li><strong>WARNING</strong> – Latency or utilization reaches its warning threshold</li>
  <li><strong>CRITICAL</strong> – Latency or utilization reaches its critical threshold</li>
  <li><strong>UNKNOWN</strong> – procfs/sysfs cannot be read, counters are invalid, no devices match, or parameters are invalid</li>
</ul>

<h2>Examples</h2>
<pre><code>GET /plugins/check-disk-io?devices=sda,nvme0n1&amp;interval=1000</code></pre>
<pre><code>GET /plugins/check-disk-io?warnLatency=10&amp;critLatency=30&amp;warnUtil=70&amp;critUtil=90</code></pre>
<pre><code>./check_nest.sh check-disk-io devices=sda interval=1000</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'devices',
			label: 'Devices (csv)',
			type: 'text',
			description: 'Device names to monitor. Empty means all whole disks.',
		},
		{
			name: 'interval',
			label: 'Sample interval (ms)',
			type: 'number',
			default: '1000',
			description: 'Milliseconds between the two diskstats samples.',
		},
		{
			name: 'warnLatency',
			label: 'Warning latency (ms)',
			type: 'number',
			default: '20',
			description: 'Average I/O latency that triggers WARNING.',
		},
		{
			name: 'critLatency',
			label: 'Critical latency (ms)',
			type: 'number',
			default: '50',
			description: 'Average I/O latency that triggers CRITICAL.',
		},
		{
			name: 'warnUtil',
			label: 'Warning utilization (%)',
			type: 'number',
			default: '80',
			description: 'Device utilization that triggers WARNING.',
		},
		{
			name: 'critUtil',
			label: 'Critical utilization (%)',
			type: 'number',
			default: '95',
			description: 'Device utilization that triggers CRITICAL.',
		},
	],
};

const DISKSTATS_PATH = '/proc/diskstats';
const SYS_BLOCK_PATH = '/sys/block';
const DEFAULT_INTERVAL = 1000;
const MIN_INTERVAL = 100;
const MAX_INTERVAL = 10_000;
const DEFAULT_WARN_LATENCY = 20;
const DEFAULT_CRIT_LATENCY = 50;
const DEFAULT_WARN_UTIL = 80;
const DEFAULT_CRIT_UTIL = 95;
const MAX_LATENCY = 100_000;
const SECTOR_BYTES = 512;
const VIRTUAL_DEVICES = new Set(['loop', 'ram', 'zram']);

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
	if (!Number.isFinite(parsed)) {
		errors.push(`${name} must be a finite number`);
		return defaultValue;
	}
	if (parsed < min || parsed > max) {
		errors.push(`${name} must be between ${min} and ${max}`);
		return defaultValue;
	}
	if (integer && !Number.isInteger(parsed)) {
		errors.push(`${name} must be an integer`);
		return defaultValue;
	}
	return parsed;
};

const parseCsv = (value: string | number | boolean | undefined): string[] => {
	if (value === undefined) {
		return [];
	}
	return String(value)
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
};

const parseConfig = (params: DiskIoParams): DiskConfig | string => {
	const errors: string[] = [];
	const config: DiskConfig = {
		devices: parseCsv(params.devices),
		interval: parseNumber(
			params.interval,
			DEFAULT_INTERVAL,
			'interval',
			errors,
			MIN_INTERVAL,
			MAX_INTERVAL,
			true,
		),
		warnLatency: parseNumber(
			params.warnLatency,
			DEFAULT_WARN_LATENCY,
			'warnLatency',
			errors,
			0,
			MAX_LATENCY,
		),
		critLatency: parseNumber(
			params.critLatency,
			DEFAULT_CRIT_LATENCY,
			'critLatency',
			errors,
			0,
			MAX_LATENCY,
		),
		warnUtil: parseNumber(
			params.warnUtil,
			DEFAULT_WARN_UTIL,
			'warnUtil',
			errors,
			0,
			100,
		),
		critUtil: parseNumber(
			params.critUtil,
			DEFAULT_CRIT_UTIL,
			'critUtil',
			errors,
			0,
			100,
		),
	};
	if (errors.length > 0) {
		return errors.join('; ');
	}
	if (config.critLatency < config.warnLatency) {
		return `critLatency (${config.critLatency}) must not be below warnLatency (${config.warnLatency})`;
	}
	if (config.critUtil < config.warnUtil) {
		return `critUtil (${config.critUtil}) must not be below warnUtil (${config.warnUtil})`;
	}
	return config;
};

/** Parse the whole-disk fields needed from /proc/diskstats. */
export const parseDiskstats = (raw: string): DiskStats[] => {
	const rows: DiskStats[] = [];
	for (const line of raw.split('\n')) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 14) {
			continue;
		}
		const major = Number(fields[0]);
		const minor = Number(fields[1]);
		const values = fields.slice(3, 14).map((field) => Number(field));
		if (
			!Number.isSafeInteger(major) ||
			major < 0 ||
			!Number.isSafeInteger(minor) ||
			minor < 0 ||
			!values.every((value) => Number.isSafeInteger(value) && value >= 0)
		) {
			continue;
		}
		rows.push({
			major,
			minor,
			name: fields[2],
			reads: values[0],
			readSectors: values[2],
			readTimeMs: values[3],
			writes: values[4],
			writeSectors: values[6],
			writeTimeMs: values[7],
			inProgress: values[8],
			ioTimeMs: values[9],
			weightedIoTimeMs: values[10],
		});
	}
	return rows;
};

const deviceKey = (row: DiskStats): string => `${row.major}:${row.minor}`;

const selectDevices = (
	rows: readonly DiskStats[],
	requested: readonly string[],
	systemDevices: ReadonlySet<string>,
): DiskStats[] =>
	rows.filter((row) => {
		if (requested.length > 0) {
			return requested.includes(row.name);
		}
		return (
			systemDevices.has(row.name) &&
			![...VIRTUAL_DEVICES].some((prefix) => row.name.startsWith(prefix))
		);
	});

const readSnapshot = (): DiskStats[] => {
	const rows = parseDiskstats(fs.readFileSync(DISKSTATS_PATH, 'utf8'));
	if (rows.length === 0) {
		throw new Error(`could not parse ${DISKSTATS_PATH}`);
	}
	return rows;
};

const delay = (milliseconds: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});

/** Calculate rates and averages from matching counter snapshots. */
export const calculateDiskMetrics = (
	before: readonly DiskStats[],
	after: readonly DiskStats[],
	elapsedMs: number,
): DiskMetrics[] => {
	if (elapsedMs <= 0) {
		return [];
	}
	const beforeByKey = new Map(before.map((row) => [deviceKey(row), row]));
	const metrics: DiskMetrics[] = [];
	for (const current of after) {
		const previous = beforeByKey.get(deviceKey(current));
		if (!previous) {
			continue;
		}
		const reads = current.reads - previous.reads;
		const readSectors = current.readSectors - previous.readSectors;
		const readTimeMs = current.readTimeMs - previous.readTimeMs;
		const writes = current.writes - previous.writes;
		const writeSectors = current.writeSectors - previous.writeSectors;
		const writeTimeMs = current.writeTimeMs - previous.writeTimeMs;
		const ioTimeMs = current.ioTimeMs - previous.ioTimeMs;
		const weightedIoTimeMs =
			current.weightedIoTimeMs - previous.weightedIoTimeMs;
		if (
			reads < 0 ||
			readSectors < 0 ||
			readTimeMs < 0 ||
			writes < 0 ||
			writeSectors < 0 ||
			writeTimeMs < 0 ||
			ioTimeMs < 0 ||
			weightedIoTimeMs < 0
		) {
			continue;
		}
		const operations = reads + writes;
		metrics.push({
			major: current.major,
			minor: current.minor,
			name: current.name,
			readBytesPerSecond: (readSectors * SECTOR_BYTES * 1000) / elapsedMs,
			writeBytesPerSecond: (writeSectors * SECTOR_BYTES * 1000) / elapsedMs,
			latencyMs: operations === 0 ? 0 : (readTimeMs + writeTimeMs) / operations,
			utilizationPercent: (ioTimeMs / elapsedMs) * 100,
			queueDepth: weightedIoTimeMs / elapsedMs,
		});
	}
	return metrics;
};

const statusFor = (
	value: number,
	warn: number,
	crit: number,
): NagiosReturnCode => {
	if (value >= crit) {
		return NagiosReturnCodes.CRITICAL;
	}
	if (value >= warn) {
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

const round = (value: number): number => Number(value.toFixed(2));

const safeName = (name: string): string => name.replace(/[^a-zA-Z0-9_]/g, '_');

const performanceLabel = (metric: DiskMetrics, suffix: string): string =>
	`disk_${metric.major}_${metric.minor}_${safeName(metric.name)}_${suffix}`;

export const checkDiskIo = async (
	params: DiskIoParams,
): Promise<PluginReturn> => {
	const config = parseConfig(params);
	if (typeof config === 'string') {
		return unknownResult(config);
	}

	let initial: DiskStats[];
	let systemDevices: Set<string>;
	try {
		systemDevices =
			config.devices.length === 0
				? new Set(fs.readdirSync(SYS_BLOCK_PATH))
				: new Set<string>();
		initial = readSnapshot();
	} catch (error) {
		return unknownResult(`cannot read disk statistics - ${errorText(error)}`);
	}

	const startedAt = Date.now();
	await delay(config.interval);
	const elapsedMs = Date.now() - startedAt;

	let final: DiskStats[];
	try {
		final = readSnapshot();
	} catch (error) {
		return unknownResult(`cannot read disk statistics - ${errorText(error)}`);
	}

	const selected = selectDevices(final, config.devices, systemDevices);
	if (selected.length === 0) {
		return unknownResult('no disk devices matched');
	}
	const selectedKeys = new Set(selected.map(deviceKey));
	const metrics = calculateDiskMetrics(initial, final, elapsedMs).filter(
		(metric) => selectedKeys.has(`${metric.major}:${metric.minor}`),
	);
	if (metrics.length === 0) {
		return unknownResult('no valid disk counter deltas');
	}

	let code: NagiosReturnCode = NagiosReturnCodes.OK;
	for (const metric of metrics) {
		code = Math.max(
			code,
			statusFor(metric.latencyMs, config.warnLatency, config.critLatency),
			statusFor(metric.utilizationPercent, config.warnUtil, config.critUtil),
		) as NagiosReturnCode;
	}

	const performanceData: NagiosPerformanceData[] = [];
	for (const metric of metrics) {
		performanceData.push(
			{
				label: performanceLabel(metric, 'read_bytes'),
				value: round(metric.readBytesPerSecond),
				uom: 'B/s',
			},
			{
				label: performanceLabel(metric, 'write_bytes'),
				value: round(metric.writeBytesPerSecond),
				uom: 'B/s',
			},
			{
				label: performanceLabel(metric, 'latency'),
				value: round(metric.latencyMs),
				uom: 'ms',
				warn: String(config.warnLatency),
				crit: String(config.critLatency),
				min: 0,
			},
			{
				label: performanceLabel(metric, 'util'),
				value: round(metric.utilizationPercent),
				uom: '%',
				warn: String(config.warnUtil),
				crit: String(config.critUtil),
				min: 0,
			},
			{
				label: performanceLabel(metric, 'queue'),
				value: round(metric.queueDepth),
				uom: '',
				min: 0,
			},
		);
	}

	const details = metrics
		.map(
			(metric) =>
				`${metric.name}: read=${round(metric.readBytesPerSecond)} B/s, write=${round(metric.writeBytesPerSecond)} B/s, latency=${round(metric.latencyMs)} ms, util=${round(metric.utilizationPercent)}%, queue=${round(metric.queueDepth)}`,
		)
		.join('; ');

	return {
		message: `${statusText(code)}: ${metrics.length} disk(s); ${details}`,
		code,
		performanceData,
	};
};
