import fs from 'fs';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-backup-age[?path=<path>&warn=<hours>&crit=<hours>]',
		shell:
			'./check_nest.sh check-backup-age path=/var/backups/dump.sql.gz [warn=26] [crit=50]',
	},
	help: `<h1>check-backup-age</h1>
<p>Alerts when a backup artefact has not been refreshed. Measures the file's
modification time against wall-clock now, which is the simplest reliable signal
that a scheduled job actually produced output.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>path</code></td><td>text</td><td>&nbsp;(required)</td><td>File to stat. If it is a directory, the newest regular file inside it is used</td></tr>
    <tr><td><code>warn</code></td><td>number</td><td>26</td><td>WARNING when the file is older than this many hours</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>50</td><td>CRITICAL when the file is older than this many hours</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Newer than <code>warn</code></li>
  <li><strong>WARNING</strong> – Older than <code>warn</code></li>
  <li><strong>UNKNOWN</strong> – <code>path</code> is empty, or a directory with
      no regular files inside</li>
  <li><strong>CRITICAL</strong> – Older than <code>crit</code>, or
      <code>path</code> is missing/unreadable (a vanished backup is a failed
      backup)</li>
</ul>

<h2>Notes</h2>
<p>Defaults are 26/50 hours rather than 24/48 so that a daily job which starts a
few minutes late does not flap. A file whose mtime is in the future returns
UNKNOWN instead of OK — that almost always means clock skew or a corrupt
timestamp, not a fresh backup.</p>

<p>When <code>path</code> is a directory the newest regular file is chosen, which
suits backup directories that accumulate dated dumps. Symlinks are followed.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-backup-age?path=/mnt/rdisk/backups/nextcloud.sql.gz&amp;warn=26&amp;crit=50</code></pre>
<pre><code>./check_nest.sh check-backup-age path=/var/backups warn=50 crit=170</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'path',
			label: 'Path',
			type: 'text',
			required: true,
			description:
				'File to stat. A directory resolves to the newest regular file inside it.',
		},
		{
			name: 'warn',
			label: 'Warning (hours)',
			type: 'number',
			default: '26',
			description: 'WARNING when older than this many hours.',
		},
		{
			name: 'crit',
			label: 'Critical (hours)',
			type: 'number',
			default: '50',
			description: 'CRITICAL when older than this many hours.',
		},
	],
};

const HOUR_SECONDS = 3600;

const parseNumber = (
	value: string | number | boolean | undefined,
	def: number,
	name: string,
	errors: string[],
): number => {
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isFinite(parsed) || parsed <= 0) {
		errors.push(`${name} must be a positive number of hours`);
		return def;
	}
	return parsed;
};

/** Newest regular file in a directory, or null when there is none. */
const newestFileIn = (dir: string): string | null => {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return null;
	}
	let newest: string | null = null;
	let newestMtime = -Infinity;
	for (const entry of entries) {
		const full = `${dir}/${entry}`;
		try {
			const stat = fs.statSync(full);
			if (!stat.isFile()) {
				continue;
			}
			const mtime = stat.mtimeMs;
			if (mtime > newestMtime) {
				newestMtime = mtime;
				newest = full;
			}
		} catch {
			// Unreadable entries are skipped rather than failing the whole check.
		}
	}
	return newest;
};

const formatAge = (seconds: number): string => {
	const abs = Math.abs(seconds);
	if (abs < HOUR_SECONDS) {
		return `${Math.round(abs / 60)} min`;
	}
	if (abs < HOUR_SECONDS * 48) {
		return `${(abs / HOUR_SECONDS).toFixed(1)} h`;
	}
	return `${(abs / (HOUR_SECONDS * 24)).toFixed(1)} d`;
};

export const checkBackupAge = (params: {
	path?: string;
	warn?: string | number;
	crit?: string | number;
}): PluginReturn => {
	const errors: string[] = [];
	const warn = parseNumber(params?.warn, 26, 'warn', errors);
	const crit = parseNumber(params?.crit, 50, 'crit', errors);

	if (errors.length > 0) {
		return {
			message: `UNKNOWN: ${errors.join('; ')}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const requested = (params?.path ?? '').trim();
	if (requested.length === 0) {
		return {
			message: 'UNKNOWN: path parameter is required',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	let target = requested;
	let stat: fs.Stats;
	try {
		stat = fs.statSync(requested);
		if (stat.isDirectory()) {
			const newest = newestFileIn(requested);
			if (!newest) {
				return {
					message: `UNKNOWN: no regular files inside ${requested}`,
					code: NagiosReturnCodes.UNKNOWN,
					performanceData: [],
				};
			}
			target = newest;
			stat = fs.statSync(newest);
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		return {
			message: `CRITICAL: ${requested} not readable - ${errorMessage}`,
			code: NagiosReturnCodes.CRITICAL,
			performanceData: [],
		};
	}

	const ageSeconds = (Date.now() - stat.mtimeMs) / 1000;

	if (ageSeconds < 0) {
		return {
			message: `UNKNOWN: ${target} mtime is ${formatAge(ageSeconds)} in the future (clock skew?)`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [
				{
					label: 'backup_age_seconds',
					value: 'U',
					uom: 's',
					warn: String(Math.round(warn * HOUR_SECONDS)),
					crit: String(Math.round(crit * HOUR_SECONDS)),
				},
			],
		};
	}

	let code = NagiosReturnCodes.OK;
	if (ageSeconds >= crit * HOUR_SECONDS) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (ageSeconds >= warn * HOUR_SECONDS) {
		code = NagiosReturnCodes.WARNING;
	}

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	return {
		message: `${statusText}: ${target} is ${formatAge(ageSeconds)} old (${Math.round(stat.size / 1024)} KiB)`,
		code,
		performanceData: [
			{
				label: 'backup_age_seconds',
				value: Math.round(ageSeconds),
				uom: 's',
				warn: String(Math.round(warn * HOUR_SECONDS)),
				crit: String(Math.round(crit * HOUR_SECONDS)),
				min: 0,
			},
			{label: 'backup_size_bytes', value: stat.size, uom: 'B'},
		],
	};
};
