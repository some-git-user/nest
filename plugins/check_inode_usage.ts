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
		http: '/plugins/check-inode-usage[?warn=<percent>&crit=<percent>&mounts=<csv>&filesystems=<csv>&exclude=<csv>]',
		shell:
			'./check_nest.sh check-inode-usage [warn=<percent>] [crit=<percent>] [mounts=/,/var] [filesystems=ext4,xfs] [exclude=<csv>]',
	},
	help: `<h1>check-inode-usage</h1>
<p>Reports filesystem inode utilization using GNU <code>df --output</code>.
This complements <code>check-disk-usage</code>, which monitors disk blocks.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>85</td><td>Warning threshold, percent of inodes used</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>95</td><td>Critical threshold, percent of inodes used</td></tr>
    <tr><td><code>mounts</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated allow-list of mountpoints. Empty means real filesystems</td></tr>
    <tr><td><code>filesystems</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated allow-list of filesystem types</td></tr>
    <tr><td><code>exclude</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated mountpoint prefixes to skip</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – All inspected filesystems are below both thresholds</li>
  <li><strong>WARNING</strong> – At least one filesystem is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – At least one filesystem is at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – <code>df</code> failed, output is malformed, or filters match nothing</li>
</ul>

<h2>Notes</h2>
<p>Inode counts are reported as raw numbers, not human-readable suffixes. Filesystems
with zero total inodes or an unavailable percentage are skipped. Synthetic filesystems
are excluded by default unless explicitly selected by mountpoint or filesystem type.</p>

<p>Inode limits and exhaustion behavior are filesystem-specific. This check reports
the values supplied by the host's <code>df</code>; it does not attempt to resize or
reformat filesystems.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-inode-usage?warn=80&amp;crit=90&amp;mounts=/,/home</code></pre>
<pre><code>GET /plugins/check-inode-usage?filesystems=ext4,xfs</code></pre>
<pre><code>./check_nest.sh check-inode-usage warn=80 crit=90 mounts=/,/home</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (%)',
			type: 'number',
			default: '85',
			description: 'Percent of inodes used that triggers WARNING.',
		},
		{
			name: 'crit',
			label: 'Critical (%)',
			type: 'number',
			default: '95',
			description: 'Percent of inodes used that triggers CRITICAL.',
		},
		{
			name: 'mounts',
			label: 'Mountpoints (csv)',
			type: 'text',
			description:
				'Only inspect these mountpoints. Empty means real filesystems.',
		},
		{
			name: 'filesystems',
			label: 'Filesystem types (csv)',
			type: 'text',
			description: 'Only inspect these filesystem types, e.g. ext4,xfs.',
		},
		{
			name: 'exclude',
			label: 'Exclude prefixes (csv)',
			type: 'text',
			description: 'Skip mountpoints starting with any of these prefixes.',
		},
	],
};

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER_BYTES = 1024 * 1024;
const DF_ARGS = [
	'--output=source,fstype,itotal,iused,iavail,ipcent,target',
] as const;

const SYNTHETIC_FILESYSTEMS = new Set([
	'tmpfs',
	'devtmpfs',
	'squashfs',
	'overlay',
	'proc',
	'sysfs',
	'devpts',
	'tmp',
	'cgroup',
	'cgroup2',
	'pstore',
	'bpf',
	'tracefs',
	'efivarfs',
	'mqueue',
	'hugetlbfs',
	'fuse.gvfsd-fuse',
	'fuse.portal',
	'rpc_pipefs',
	'nsfs',
	'autofs',
	'binfmt_misc',
	'configfs',
	'fusectl',
	'dbgfs',
	'securityfs',
]);

export type InodeUsage = {
	filesystem: string;
	type: string;
	mount: string;
	total: number;
	used: number;
	available: number;
	usedPercent: number;
};

type InodeConfig = {
	warn: number;
	crit: number;
	mounts: string[];
	filesystems: string[];
	exclude: string[];
};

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

const parseCsv = (value: string | number | boolean | undefined): string[] => {
	if (value === undefined) {
		return [];
	}
	return String(value)
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
};

const parseConfig = (params: {
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	mounts?: string | number | boolean;
	filesystems?: string | number | boolean;
	exclude?: string | number | boolean;
}): InodeConfig | string => {
	const errors: string[] = [];
	const config: InodeConfig = {
		warn: parseNumber(params.warn, 85, 'warn', errors),
		crit: parseNumber(params.crit, 95, 'crit', errors),
		mounts: parseCsv(params.mounts),
		filesystems: parseCsv(params.filesystems),
		exclude: parseCsv(params.exclude),
	};
	if (errors.length > 0) {
		return errors.join('; ');
	}
	if (config.crit < config.warn) {
		return `crit (${config.crit}) must not be below warn (${config.warn})`;
	}
	return config;
};

/** Parse GNU df --output inode fields, preserving mountpoints with spaces. */
export const parseInodeDfOutput = (stdout: string): InodeUsage[] => {
	const lines = stdout
		.split('\n')
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0);
	const headerIndex = lines.findIndex((line) =>
		/^Filesystem\s+Type\s+Inodes\s+IUsed\s+IFree\s+IUse%\s+Mounted on$/i.test(
			line.trim(),
		),
	);
	if (headerIndex < 0) {
		return [];
	}

	const rows: InodeUsage[] = [];
	for (const line of lines.slice(headerIndex + 1)) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 7) {
			continue;
		}
		const filesystem = fields[0];
		const type = fields[1];
		const total = Number(fields[2]);
		const used = Number(fields[3]);
		const available = Number(fields[4]);
		const percentText = fields[5];
		const mount = fields.slice(6).join(' ');
		const usedPercent = Number(percentText.replace(/%$/, ''));
		if (
			!Number.isSafeInteger(total) ||
			total <= 0 ||
			!Number.isSafeInteger(used) ||
			used < 0 ||
			!Number.isSafeInteger(available) ||
			available < 0 ||
			!Number.isFinite(usedPercent) ||
			usedPercent < 0 ||
			usedPercent > 100
		) {
			continue;
		}
		rows.push({
			filesystem,
			type,
			mount,
			total,
			used,
			available,
			usedPercent,
		});
	}
	return rows;
};

const applyFilters = (
	rows: readonly InodeUsage[],
	config: InodeConfig,
): InodeUsage[] => {
	const namedMounts = config.mounts.length > 0;
	const namedTypes = config.filesystems.length > 0;
	return rows.filter((row) => {
		if (namedMounts && !config.mounts.includes(row.mount)) {
			return false;
		}
		if (namedTypes && !config.filesystems.includes(row.type)) {
			return false;
		}
		if (!namedMounts && !namedTypes && SYNTHETIC_FILESYSTEMS.has(row.type)) {
			return false;
		}
		return !config.exclude.some((prefix) => row.mount.startsWith(prefix));
	});
};

const unknownResult = (message: string): PluginReturn => ({
	message: `UNKNOWN: ${message}`,
	code: NagiosReturnCodes.UNKNOWN,
	performanceData: [],
});

const statusFor = (percent: number, warn: number, crit: number): 0 | 1 | 2 => {
	if (percent >= crit) {
		return 2;
	}
	if (percent >= warn) {
		return 1;
	}
	return 0;
};

const statusText = (code: 0 | 1 | 2): string => {
	if (code === 2) {
		return 'CRITICAL';
	}
	if (code === 1) {
		return 'WARNING';
	}
	return 'OK';
};

const labelFor = (mount: string): string => {
	const cleaned = mount.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '_');
	const base = cleaned.length === 0 ? 'root' : cleaned.slice(0, 16);
	return `inode_${base}`;
};

export const checkInodeUsage = async (params: {
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	mounts?: string | number | boolean;
	filesystems?: string | number | boolean;
	exclude?: string | number | boolean;
}): Promise<PluginReturn> => {
	const config = parseConfig(params);
	if (typeof config === 'string') {
		return unknownResult(config);
	}

	let stdout: string;
	try {
		const result = await execFileAsync('df', [...DF_ARGS], {
			timeout: EXEC_TIMEOUT_MS,
			maxBuffer: EXEC_MAX_BUFFER_BYTES,
		});
		stdout = result.stdout;
	} catch (error) {
		const err = error as {stderr?: string; message?: string};
		return unknownResult(
			`df failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
		);
	}

	const all = parseInodeDfOutput(stdout);
	if (all.length === 0) {
		return unknownResult('could not parse df inode output');
	}
	const rows = applyFilters(all, config);
	if (rows.length === 0) {
		return unknownResult(
			`no filesystem matched (mounts=${config.mounts.join(',') || '-'} filesystems=${config.filesystems.join(',') || '-'})`,
		);
	}

	let code: 0 | 1 | 2 = 0;
	const breached: string[] = [];
	const performanceData: NagiosPerformanceData[] = [];
	for (const row of rows) {
		const rowCode = statusFor(row.usedPercent, config.warn, config.crit);
		code = Math.max(code, rowCode) as 0 | 1 | 2;
		if (rowCode > 0) {
			breached.push(`${row.mount} ${row.usedPercent}% used`);
		}
		performanceData.push(
			{
				label: labelFor(row.mount),
				value: row.usedPercent,
				uom: '%',
				warn: String(config.warn),
				crit: String(config.crit),
				min: 0,
				max: 100,
			},
			{label: `${labelFor(row.mount)}_total`, value: row.total, uom: ''},
			{label: `${labelFor(row.mount)}_used`, value: row.used, uom: ''},
			{
				label: `${labelFor(row.mount)}_free`,
				value: row.available,
				uom: '',
			},
		);
	}

	const summary =
		breached.length > 0
			? breached.join(', ')
			: `${rows.length} filesystem(s) within limits, worst ${Math.max(...rows.map((row) => row.usedPercent))}%`;

	return {
		message: `${statusText(code)}: ${summary}`,
		code,
		performanceData,
	};
};
