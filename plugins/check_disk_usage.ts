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
		http: '/plugins/check-disk-usage[?warn=<percent>&crit=<percent>&minFree=<GiB>&mounts=<csv>&filesystems=<csv>&exclude=<csv>]',
		shell:
			'./check_nest.sh check-disk-usage [warn=<percent>] [crit=<percent>] [minFree=<GiB>] [mounts=/,/var] [filesystems=ext4,xfs] [exclude=<csv>]',
	},
	help: `<h1>check-disk-usage</h1>
<p>Reports filesystem capacity from <code>df -PTk</code>. Every filesystem that
breaches a threshold is listed in the one-line summary, so a single plugin call
replaces one Nagios service per mountpoint.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>warn</code></td><td>number</td><td>85</td><td>Warning threshold, percent used</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>95</td><td>Critical threshold, percent used</td></tr>
    <tr><td><code>minFree</code></td><td>number</td><td>0</td><td>Also alert when free space falls below this many GiB (0 disables)</td></tr>
    <tr><td><code>mounts</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated allow-list of mountpoints. Empty means "all real filesystems"</td></tr>
    <tr><td><code>filesystems</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated allow-list of filesystem types, e.g. <code>ext4,xfs</code></td></tr>
    <tr><td><code>exclude</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated mountpoint prefixes to skip</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – All inspected filesystems are below both thresholds</li>
  <li><strong>WARNING</strong> – At least one filesystem is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – At least one filesystem is at or above <code>crit</code>, or below <code>minFree</code> GiB</li>
  <li><strong>UNKNOWN</strong> – <code>df</code> failed, or the filters matched nothing</li>
</ul>

<h2>Notes</h2>
<p><code>df -PT</code> is POSIX-portable and never wraps long device names, which
is what makes the output parseable. Synthetic filesystems (tmpfs, devtmpfs,
overlay, squashfs, efivarfs and friends) are excluded unless you name them
explicitly via <code>filesystems</code> or <code>mounts</code>, because a full
<code>/run</code> is a different failure mode than a full data volume.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-disk-usage?warn=80&amp;crit=92&amp;minFree=10&amp;mounts=/,/var</code></pre>
<pre><code>./check_nest.sh check-disk-usage warn=80 crit=92 mounts=/,/var,/home</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'warn',
			label: 'Warning (%)',
			type: 'number',
			default: '85',
			description: 'Percent used that triggers WARNING.',
		},
		{
			name: 'crit',
			label: 'Critical (%)',
			type: 'number',
			default: '95',
			description: 'Percent used that triggers CRITICAL.',
		},
		{
			name: 'minFree',
			label: 'Minimum free (GiB)',
			type: 'number',
			default: '0',
			description:
				'Treat a filesystem as CRITICAL when it has less than this much free. 0 disables.',
		},
		{
			name: 'mounts',
			label: 'Mountpoints (csv)',
			type: 'text',
			description:
				'Only inspect these mountpoints. Empty means all real filesystems.',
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

const KIB = 1024;
const GIB = 1024 * 1024 * 1024;

/** Filesystem types that are not capacity-bearing storage. */
const SYNTHETIC_FILESYSTEMS = [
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
];

type FsUsage = {
	filesystem: string;
	type: string;
	mount: string;
	blocksKb: number;
	usedKb: number;
	availKb: number;
	usedPercent: number;
};

type Thresholds = {
	warn: number;
	crit: number;
	minFreeGiB: number;
	mounts: string[];
	filesystems: string[];
	exclude: string[];
};

const parseNumber = (
	value: string | number | boolean | undefined,
	def: number,
	name: string,
	errors: string[],
	min: number,
	max: number,
): number => {
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
		errors.push(`${name} must be a number between ${min} and ${max}`);
		return def;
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

/**
 * Parse `df -PTk` output (POSIX + type column). The header is located by name
 * rather than assumed to be line 1, and the mountpoint is whatever remains
 * after the six fixed columns -- mountpoints may contain spaces.
 */
export const parseDfOutput = (stdout: string): FsUsage[] => {
	const lines = stdout
		.split('\n')
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0);

	const headerIndex = lines.findIndex((line) =>
		/^Filesystem\s/i.test(line.trim()),
	);
	if (headerIndex < 0) {
		return [];
	}

	const rows: FsUsage[] = [];
	for (const line of lines.slice(headerIndex + 1)) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 7) {
			continue;
		}
		const filesystem = fields[0];
		const type = fields[1];
		const blocksKb = Number(fields[2]);
		const usedKb = Number(fields[3]);
		const availKb = Number(fields[4]);
		const percentRaw = fields[5];
		const mount = fields.slice(6).join(' ');

		const usedPercent = Number(percentRaw.replace(/%$/, ''));
		if (
			!Number.isFinite(blocksKb) ||
			!Number.isFinite(usedKb) ||
			!Number.isFinite(availKb) ||
			!Number.isFinite(usedPercent)
		) {
			continue;
		}

		rows.push({
			filesystem,
			type,
			mount,
			blocksKb,
			usedKb,
			availKb,
			usedPercent,
		});
	}
	return rows;
};

/**
 * Apply the `mounts`, `filesystems` and `exclude` filters independently, so
 * combining them never silently drops one of the others.
 *
 * Naming a mount or a type explicitly also opts that row out of the synthetic
 * filesystem skip, which is how a full `/run` can be monitored on purpose.
 */
const applyFilters = (rows: FsUsage[], cfg: Thresholds): FsUsage[] => {
	const namedMounts = cfg.mounts.length > 0;
	const namedTypes = cfg.filesystems.length > 0;
	return rows.filter((row) => {
		if (namedMounts && !cfg.mounts.includes(row.mount)) {
			return false;
		}
		if (namedTypes && !cfg.filesystems.includes(row.type)) {
			return false;
		}
		if (
			!namedMounts &&
			!namedTypes &&
			SYNTHETIC_FILESYSTEMS.includes(row.type)
		) {
			return false;
		}
		return !cfg.exclude.some((prefix) => row.mount.startsWith(prefix));
	});
};

const formatGiB = (kib: number): string => ((kib * KIB) / GIB).toFixed(2);

export const checkDiskUsage = async (params: {
	warn?: string | number;
	crit?: string | number;
	minFree?: string | number;
	mounts?: string;
	filesystems?: string;
	exclude?: string;
}): Promise<PluginReturn> => {
	const errors: string[] = [];
	const cfg: Thresholds = {
		warn: parseNumber(params?.warn, 85, 'warn', errors, 0, 100),
		crit: parseNumber(params?.crit, 95, 'crit', errors, 0, 100),
		minFreeGiB: parseNumber(
			params?.minFree,
			0,
			'minFree',
			errors,
			0,
			1_000_000,
		),
		mounts: parseCsv(params?.mounts),
		filesystems: parseCsv(params?.filesystems),
		exclude: parseCsv(params?.exclude),
	};

	if (errors.length > 0) {
		return {
			message: `UNKNOWN: ${errors.join('; ')}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	if (cfg.crit < cfg.warn) {
		return {
			message: `UNKNOWN: crit (${cfg.crit}) must not be below warn (${cfg.warn})`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	let stdout: string;
	try {
		const result = await execFileAsync('df', ['-PTk'], {
			timeout: EXEC_TIMEOUT_MS,
			maxBuffer: EXEC_MAX_BUFFER_BYTES,
		});
		stdout = result.stdout;
	} catch (error) {
		const err = error as {stderr?: string; message?: string};
		return {
			message: `UNKNOWN: df failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const all = parseDfOutput(stdout);
	if (all.length === 0) {
		return {
			message: 'UNKNOWN: could not parse df output',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const rows = applyFilters(all, cfg);
	if (rows.length === 0) {
		return {
			message: `UNKNOWN: no filesystem matched (mounts=${cfg.mounts.join(',') || '-'} filesystems=${cfg.filesystems.join(',') || '-'})`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const breached: {row: FsUsage; code: 1 | 2; reason: string}[] = [];
	for (const row of rows) {
		const availBytes = row.availKb * KIB;
		if (row.usedPercent >= cfg.crit) {
			breached.push({row, code: 2, reason: `${row.usedPercent}% used`});
		} else if (cfg.minFreeGiB > 0 && availBytes < cfg.minFreeGiB * GIB) {
			breached.push({
				row,
				code: 2,
				reason: `only ${formatGiB(row.availKb)} GiB free`,
			});
		} else if (row.usedPercent >= cfg.warn) {
			breached.push({row, code: 1, reason: `${row.usedPercent}% used`});
		}
	}

	const worst = breached.some((item) => item.code === 2)
		? NagiosReturnCodes.CRITICAL
		: breached.length > 0
			? NagiosReturnCodes.WARNING
			: NagiosReturnCodes.OK;

	// Perfdata label must be unique in the first 19 chars, so sanitise the
	// mountpoint and keep it short.
	const labelFor = (mount: string): string => {
		const cleaned = mount.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '_');
		const base = cleaned.length === 0 ? 'root' : cleaned.slice(0, 16);
		return `disk_${base}`;
	};

	const performanceData: NagiosPerformanceData[] = rows.map((row) => ({
		label: labelFor(row.mount),
		value: row.usedPercent,
		uom: '%',
		warn: String(cfg.warn),
		crit: String(cfg.crit),
		min: 0,
		max: 100,
	}));

	for (const row of rows) {
		performanceData.push({
			label: `${labelFor(row.mount)}_free`,
			value: row.availKb * KIB,
			uom: 'B',
		});
	}

	const statusText =
		worst === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: worst === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const summary =
		breached.length > 0
			? breached.map((item) => `${item.row.mount} ${item.reason}`).join(', ')
			: `${rows.length} filesystem(s) within limits, worst ${Math.max(
					...rows.map((row) => row.usedPercent),
				)}%`;

	return {
		message: `${statusText}: ${summary}`,
		code: worst,
		performanceData,
	};
};

export type {FsUsage, Thresholds};
