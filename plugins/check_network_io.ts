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

export type NetworkStats = {
	name: string;
	rxBytes: number;
	rxErrors: number;
	rxDrops: number;
	txBytes: number;
	txErrors: number;
	txDrops: number;
};

export type NetworkMetrics = {
	name: string;
	rxBytesPerSecond: number;
	txBytesPerSecond: number;
	rxErrorsPerSecond: number;
	txErrorsPerSecond: number;
	rxDropsPerSecond: number;
	txDropsPerSecond: number;
};

type NetworkIoParams = {
	interfaces?: string | number | boolean;
	interval?: string | number | boolean;
	warnErrors?: string | number | boolean;
	critErrors?: string | number | boolean;
	warnDrops?: string | number | boolean;
	critDrops?: string | number | boolean;
};

type NetworkConfig = {
	interfaces: string[];
	interval: number;
	warnErrors: number;
	critErrors: number;
	warnDrops: number;
	critDrops: number;
};

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-network-io[?interfaces=<csv>&interval=<ms>&warnErrors=<events/s>&critErrors=<events/s>&warnDrops=<events/s>&critDrops=<events/s>]',
		shell:
			'./check_nest.sh check-network-io [interfaces=<csv>] [interval=<ms>] [warnErrors=<events/s>] [critErrors=<events/s>] [warnDrops=<events/s>] [critDrops=<events/s>]',
	},
	help: `<h1>check-network-io</h1>
<p>Measures Linux network-interface throughput, errors, and dropped packets
from two <code>/proc/net/dev</code> samples. Link state remains the responsibility
of <code>check-network</code>.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>interfaces</code></td><td>text</td><td>all non-loopback interfaces</td><td>Comma-separated interface names, e.g. <code>eth0,wlan0</code></td></tr>
    <tr><td><code>interval</code></td><td>number</td><td>1000</td><td>Time between samples in milliseconds (100–10000)</td></tr>
    <tr><td><code>warnErrors</code></td><td>number</td><td>1</td><td>WARNING combined receive/transmit errors per second</td></tr>
    <tr><td><code>critErrors</code></td><td>number</td><td>10</td><td>CRITICAL combined errors per second</td></tr>
    <tr><td><code>warnDrops</code></td><td>number</td><td>10</td><td>WARNING combined receive/transmit drops per second</td></tr>
    <tr><td><code>critDrops</code></td><td>number</td><td>100</td><td>CRITICAL combined drops per second</td></tr>
  </tbody>
</table>

<h2>Metrics</h2>
<ul>
  <li>Receive and transmit throughput in bytes per second</li>
  <li>Receive and transmit errors per second</li>
  <li>Receive and transmit dropped packets per second</li>
</ul>

<p>Rates are calculated from counter deltas. A counter reset, a new interface,
or an interface missing from either sample is skipped. If no valid deltas remain,
the check returns UNKNOWN rather than reporting a false healthy result.</p>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – All selected interfaces are below both thresholds</li>
  <li><strong>WARNING</strong> – Error or drop rate reaches its warning threshold</li>
  <li><strong>CRITICAL</strong> – Error or drop rate reaches its critical threshold</li>
  <li><strong>UNKNOWN</strong> – procfs/sysfs cannot be read, counters are invalid, no interfaces match, or parameters are invalid</li>
</ul>

<h2>Examples</h2>
<pre><code>GET /plugins/check-network-io?interfaces=eth0,wlan0&amp;interval=1000</code></pre>
<pre><code>GET /plugins/check-network-io?warnErrors=0.5&amp;critErrors=5&amp;warnDrops=5&amp;critDrops=50</code></pre>
<pre><code>./check_nest.sh check-network-io interfaces=eth0 interval=1000</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'interfaces',
			label: 'Interfaces (csv)',
			type: 'text',
			description:
				'Interface names to monitor. Empty means all non-loopback interfaces.',
		},
		{
			name: 'interval',
			label: 'Sample interval (ms)',
			type: 'number',
			default: '1000',
			description: 'Milliseconds between the two procfs samples.',
		},
		{
			name: 'warnErrors',
			label: 'Warning errors/s',
			type: 'number',
			default: '1',
			description: 'Combined error rate that triggers WARNING.',
		},
		{
			name: 'critErrors',
			label: 'Critical errors/s',
			type: 'number',
			default: '10',
			description: 'Combined error rate that triggers CRITICAL.',
		},
		{
			name: 'warnDrops',
			label: 'Warning drops/s',
			type: 'number',
			default: '10',
			description: 'Combined drop rate that triggers WARNING.',
		},
		{
			name: 'critDrops',
			label: 'Critical drops/s',
			type: 'number',
			default: '100',
			description: 'Combined drop rate that triggers CRITICAL.',
		},
	],
};

const NET_DEV_PATH = '/proc/net/dev';
const SYS_NET_PATH = '/sys/class/net';
const DEFAULT_INTERVAL = 1000;
const MIN_INTERVAL = 100;
const MAX_INTERVAL = 10_000;
const DEFAULT_WARN_ERRORS = 1;
const DEFAULT_CRIT_ERRORS = 10;
const DEFAULT_WARN_DROPS = 10;
const DEFAULT_CRIT_DROPS = 100;
const MAX_RATE = 1_000_000_000;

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

const isSafeInterfaceName = (name: string): boolean =>
	/^[A-Za-z0-9._-]+$/.test(name) && !name.includes('..');

const parseConfig = (params: NetworkIoParams): NetworkConfig | string => {
	const errors: string[] = [];
	const interfaces = parseCsv(params.interfaces);
	const unsafe = interfaces.filter((name) => !isSafeInterfaceName(name));
	if (unsafe.length > 0) {
		return `invalid interface name(s): ${unsafe.join(', ')}`;
	}
	const config: NetworkConfig = {
		interfaces,
		interval: parseNumber(
			params.interval,
			DEFAULT_INTERVAL,
			'interval',
			errors,
			MIN_INTERVAL,
			MAX_INTERVAL,
			true,
		),
		warnErrors: parseNumber(
			params.warnErrors,
			DEFAULT_WARN_ERRORS,
			'warnErrors',
			errors,
			0,
			MAX_RATE,
		),
		critErrors: parseNumber(
			params.critErrors,
			DEFAULT_CRIT_ERRORS,
			'critErrors',
			errors,
			0,
			MAX_RATE,
		),
		warnDrops: parseNumber(
			params.warnDrops,
			DEFAULT_WARN_DROPS,
			'warnDrops',
			errors,
			0,
			MAX_RATE,
		),
		critDrops: parseNumber(
			params.critDrops,
			DEFAULT_CRIT_DROPS,
			'critDrops',
			errors,
			0,
			MAX_RATE,
		),
	};
	if (errors.length > 0) {
		return errors.join('; ');
	}
	if (config.critErrors < config.warnErrors) {
		return `critErrors (${config.critErrors}) must not be below warnErrors (${config.warnErrors})`;
	}
	if (config.critDrops < config.warnDrops) {
		return `critDrops (${config.critDrops}) must not be below warnDrops (${config.warnDrops})`;
	}
	return config;
};

/** Parse receive/transmit byte, error, and drop counters from /proc/net/dev. */
export const parseNetDev = (raw: string): NetworkStats[] => {
	const rows: NetworkStats[] = [];
	for (const line of raw.split('\n')) {
		const separator = line.indexOf(':');
		if (separator < 0) {
			continue;
		}
		const name = line.slice(0, separator).trim();
		const fields = line
			.slice(separator + 1)
			.trim()
			.split(/\s+/);
		if (name.length === 0 || fields.length < 16) {
			continue;
		}
		const values = fields.slice(0, 16).map((field) => Number(field));
		if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) {
			continue;
		}
		rows.push({
			name,
			rxBytes: values[0],
			rxErrors: values[2],
			rxDrops: values[3],
			txBytes: values[8],
			txErrors: values[10],
			txDrops: values[11],
		});
	}
	return rows;
};

const readSnapshot = (): NetworkStats[] => {
	const rows = parseNetDev(fs.readFileSync(NET_DEV_PATH, 'utf8'));
	if (rows.length === 0) {
		throw new Error(`could not parse ${NET_DEV_PATH}`);
	}
	return rows;
};

const delay = (milliseconds: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});

/** Calculate per-interface rates from matching counter snapshots. */
export const calculateNetworkMetrics = (
	before: readonly NetworkStats[],
	after: readonly NetworkStats[],
	elapsedMs: number,
): NetworkMetrics[] => {
	if (elapsedMs <= 0) {
		return [];
	}
	const beforeByName = new Map(before.map((row) => [row.name, row]));
	const metrics: NetworkMetrics[] = [];
	for (const current of after) {
		const previous = beforeByName.get(current.name);
		if (!previous) {
			continue;
		}
		const rxBytes = current.rxBytes - previous.rxBytes;
		const rxErrors = current.rxErrors - previous.rxErrors;
		const rxDrops = current.rxDrops - previous.rxDrops;
		const txBytes = current.txBytes - previous.txBytes;
		const txErrors = current.txErrors - previous.txErrors;
		const txDrops = current.txDrops - previous.txDrops;
		if (
			rxBytes < 0 ||
			rxErrors < 0 ||
			rxDrops < 0 ||
			txBytes < 0 ||
			txErrors < 0 ||
			txDrops < 0
		) {
			continue;
		}
		metrics.push({
			name: current.name,
			rxBytesPerSecond: (rxBytes * 1000) / elapsedMs,
			txBytesPerSecond: (txBytes * 1000) / elapsedMs,
			rxErrorsPerSecond: (rxErrors * 1000) / elapsedMs,
			txErrorsPerSecond: (txErrors * 1000) / elapsedMs,
			rxDropsPerSecond: (rxDrops * 1000) / elapsedMs,
			txDropsPerSecond: (txDrops * 1000) / elapsedMs,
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

const performanceLabel = (metric: NetworkMetrics, suffix: string): string =>
	`net_${safeName(metric.name)}_${suffix}`;

export const checkNetworkIo = async (
	params: NetworkIoParams,
): Promise<PluginReturn> => {
	const config = parseConfig(params);
	if (typeof config === 'string') {
		return unknownResult(config);
	}

	let initial: NetworkStats[];
	let systemInterfaces: Set<string>;
	try {
		systemInterfaces =
			config.interfaces.length === 0
				? new Set(fs.readdirSync(SYS_NET_PATH).filter((name) => name !== 'lo'))
				: new Set<string>();
		initial = readSnapshot();
	} catch (error) {
		return unknownResult(
			`cannot read network statistics - ${errorText(error)}`,
		);
	}

	const startedAt = Date.now();
	await delay(config.interval);
	const elapsedMs = Date.now() - startedAt;

	let final: NetworkStats[];
	try {
		final = readSnapshot();
	} catch (error) {
		return unknownResult(
			`cannot read network statistics - ${errorText(error)}`,
		);
	}

	const requested = new Set(config.interfaces);
	const selected = final.filter((row) =>
		config.interfaces.length > 0
			? requested.has(row.name)
			: systemInterfaces.has(row.name),
	);
	if (selected.length === 0) {
		return unknownResult('no network interfaces matched');
	}
	const selectedNames = new Set(selected.map((row) => row.name));
	const metrics = calculateNetworkMetrics(initial, final, elapsedMs).filter(
		(metric) => selectedNames.has(metric.name),
	);
	if (metrics.length === 0) {
		return unknownResult('no valid network counter deltas');
	}

	let code: NagiosReturnCode = NagiosReturnCodes.OK;
	for (const metric of metrics) {
		const errors = metric.rxErrorsPerSecond + metric.txErrorsPerSecond;
		const drops = metric.rxDropsPerSecond + metric.txDropsPerSecond;
		code = Math.max(
			code,
			statusFor(errors, config.warnErrors, config.critErrors),
			statusFor(drops, config.warnDrops, config.critDrops),
		) as NagiosReturnCode;
	}

	const performanceData: NagiosPerformanceData[] = [];
	for (const metric of metrics) {
		performanceData.push(
			{
				label: performanceLabel(metric, 'rx_bytes'),
				value: round(metric.rxBytesPerSecond),
				uom: 'B/s',
			},
			{
				label: performanceLabel(metric, 'tx_bytes'),
				value: round(metric.txBytesPerSecond),
				uom: 'B/s',
			},
			{
				label: performanceLabel(metric, 'rx_errors'),
				value: round(metric.rxErrorsPerSecond),
				uom: '',
			},
			{
				label: performanceLabel(metric, 'tx_errors'),
				value: round(metric.txErrorsPerSecond),
				uom: '',
			},
			{
				label: performanceLabel(metric, 'rx_drops'),
				value: round(metric.rxDropsPerSecond),
				uom: '',
			},
			{
				label: performanceLabel(metric, 'tx_drops'),
				value: round(metric.txDropsPerSecond),
				uom: '',
			},
		);
	}

	const details = metrics
		.map((metric) => {
			const errors = metric.rxErrorsPerSecond + metric.txErrorsPerSecond;
			const drops = metric.rxDropsPerSecond + metric.txDropsPerSecond;
			return `${metric.name}: rx=${round(metric.rxBytesPerSecond)} B/s, tx=${round(metric.txBytesPerSecond)} B/s, errors=${round(errors)}/s, drops=${round(drops)}/s`;
		})
		.join('; ');

	return {
		message: `${statusText(code)}: ${metrics.length} interface(s); ${details}`,
		code,
		performanceData,
	};
};
