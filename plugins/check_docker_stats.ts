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
		http: '/plugins/check-docker-stats[?containers=<csv>&cpuWarn=<percent>&cpuCrit=<percent>&memWarn=<percent>&memCrit=<percent>&expectRunning=<csv>]',
		shell:
			'./check_nest.sh check-docker-stats [containers=pihole,nginx] [cpuWarn=80] [cpuCrit=95] [memWarn=80] [memCrit=95] [expectRunning=pihole]',
	},
	help: `<h1>check-docker-stats</h1>
<p>Reports container liveness plus CPU and memory utilisation for every running
container in one call. Replaces the three separate agent checks Docker produced
("is running", "CPU percentage", "Memory used") per container.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>containers</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated container names to inspect. Empty means all running containers</td></tr>
    <tr><td><code>expectRunning</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated names that must be running; a missing one is CRITICAL</td></tr>
    <tr><td><code>cpuWarn</code></td><td>number</td><td>80</td><td>WARNING at this CPU percent</td></tr>
    <tr><td><code>cpuCrit</code></td><td>number</td><td>95</td><td>CRITICAL at this CPU percent</td></tr>
    <tr><td><code>memWarn</code></td><td>number</td><td>80</td><td>WARNING at this percent of the container's memory limit</td></tr>
    <tr><td><code>memCrit</code></td><td>number</td><td>95</td><td>CRITICAL at this percent of the container's memory limit</td></tr>
    <tr><td><code>exclude</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated name substrings to skip</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Everything running and within limits</li>
  <li><strong>WARNING</strong> – A container is at or above a warn threshold</li>
  <li><strong>CRITICAL</strong> – An expected container is missing, or a container is at or above a critical threshold</li>
  <li><strong>UNKNOWN</strong> – The Docker daemon is unreachable</li>
</ul>

<h2>How it works</h2>
<p>Two commands: <code>docker ps -a</code> for state (so a stopped container is
visible rather than silently absent) and <code>docker stats --no-stream</code>
for utilisation. Stats are only reported for running containers, which is all
Docker provides.</p>

<p>CPU percent is relative to one core, so a container pinned across 4 cores can
legitimately report 400%. Set <code>cpuWarn</code>/<code>cpuCrit</code> above 100
if that is normal for your workload, or exclude those containers.</p>

<p>Memory percent is used bytes against the container's own limit. For a
container with no limit, Docker reports percent of host memory.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-docker-stats?expectRunning=pihole,nest&amp;cpuWarn=150</code></pre>
<pre><code>./check_nest.sh check-docker-stats containers=pihole memWarn=70 memCrit=90</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'containers',
			label: 'Containers (csv)',
			type: 'text',
			description: 'Names to inspect. Empty means all running containers.',
		},
		{
			name: 'expectRunning',
			label: 'Must be running (csv)',
			type: 'text',
			description: 'CRITICAL when one of these names is not running.',
		},
		{
			name: 'cpuWarn',
			label: 'CPU warning (%)',
			type: 'number',
			default: '80',
		},
		{
			name: 'cpuCrit',
			label: 'CPU critical (%)',
			type: 'number',
			default: '95',
		},
		{
			name: 'memWarn',
			label: 'Memory warning (%)',
			type: 'number',
			default: '80',
		},
		{
			name: 'memCrit',
			label: 'Memory critical (%)',
			type: 'number',
			default: '95',
		},
		{
			name: 'exclude',
			label: 'Exclude (csv)',
			type: 'text',
			description: 'Skip containers whose name contains any of these.',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

type ContainerStat = {
	name: string;
	cpuPercent: number;
	memPercent: number;
	memUsedBytes: number;
	memLimitBytes: number;
};

type ContainerRow = {
	name: string;
	state: string;
	status: string;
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

const parseCsv = (value: string | undefined): string[] =>
	(value ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

/** Parse `docker ps --format "{{.Names}}|{{.State}}|{{.Status}}"`. */
export const parsePsLines = (stdout: string): ContainerRow[] =>
	stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.includes('|'))
		.map((line) => {
			const [name, state, status = ''] = line.split('|');
			return {name: name.trim(), state: state.trim(), status: status.trim()};
		});

/** Parse `docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemPerc}}|{{.MemUsage}}"`. */
export const parseStatsLines = (stdout: string): ContainerStat[] => {
	const stats: ContainerStat[] = [];
	for (const line of stdout.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.includes('|')) {
			continue;
		}
		const [name, cpuRaw, memPctRaw, memUsageRaw = ''] = trimmed.split('|');
		const cpuPercent = Number(cpuRaw.replace(/%/g, '').trim());
		const memPercent = Number(memPctRaw.replace(/%/g, '').trim());
		// MemUsage looks like "123MiB / 1GiB"; "--" appears for stopped containers.
		// split() always yields at least one element, so index 0 is never undefined.
		const [usedRaw, limitRaw = ''] = memUsageRaw.split('/');
		const memUsedBytes = parseDockerSize(usedRaw);
		const memLimitBytes = parseDockerSize(limitRaw);

		if (!Number.isFinite(cpuPercent) || !Number.isFinite(memPercent)) {
			continue;
		}
		stats.push({
			name: name.trim(),
			cpuPercent,
			memPercent,
			memUsedBytes,
			memLimitBytes,
		});
	}
	return stats;
};

const SIZE_UNITS: Record<string, number> = {
	b: 1,
	kb: 1024,
	mb: 1024 ** 2,
	gb: 1024 ** 3,
	tb: 1024 ** 4,
	kib: 1024,
	mib: 1024 ** 2,
	gib: 1024 ** 3,
	tib: 1024 ** 4,
};

/** Convert Docker's human sizes ("1.5GiB", "512 MiB", "0B") to bytes. */
export const parseDockerSize = (raw: string): number => {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed === '--') {
		return 0;
	}
	const match = /^([\d.]+)\s*([A-Za-z]+)$/.exec(trimmed);
	if (!match) {
		return 0;
	}
	const value = Number(match[1]);
	const unit = SIZE_UNITS[match[2].toLowerCase()];
	if (!Number.isFinite(value) || unit === undefined) {
		return 0;
	}
	return Math.round(value * unit);
};

const labelFor = (name: string, suffix: string): string =>
	`docker_${name.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 30)}_${suffix}`;

export const checkDockerStats = async (params: {
	containers?: string;
	expectRunning?: string;
	cpuWarn?: string | number;
	cpuCrit?: string | number;
	memWarn?: string | number;
	memCrit?: string | number;
	exclude?: string;
}): Promise<PluginReturn> => {
	const cpuWarn = parseNumber(params?.cpuWarn, 80);
	const cpuCrit = parseNumber(params?.cpuCrit, 95);
	const memWarn = parseNumber(params?.memWarn, 80);
	const memCrit = parseNumber(params?.memCrit, 95);
	const requested = parseCsv(params?.containers);
	const expectRunning = parseCsv(params?.expectRunning);
	const excludes = parseCsv(params?.exclude);

	let psOut: string;
	try {
		const result = await execFileAsync(
			'docker',
			['ps', '-a', '--format', '{{.Names}}|{{.State}}|{{.Status}}'],
			{timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES},
		);
		psOut = result.stdout;
	} catch (error) {
		const err = error as {stderr?: string; message?: string};
		return {
			message: `UNKNOWN: docker ps failed - ${(err.stderr ?? err.message ?? 'is the daemon reachable?').trim()}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const rows = parsePsLines(psOut);
	const running = rows.filter((row) => row.state === 'running');

	const missing = expectRunning.filter(
		(name) => !running.some((row) => row.name === name),
	);

	let stats: ContainerStat[] = [];
	if (running.length > 0) {
		try {
			const result = await execFileAsync(
				'docker',
				[
					'stats',
					'--no-stream',
					'--format',
					'{{.Name}}|{{.CPUPerc}}|{{.MemPerc}}|{{.MemUsage}}',
				],
				{timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES},
			);
			stats = parseStatsLines(result.stdout);
		} catch (error) {
			const err = error as {stderr?: string; message?: string};
			return {
				message: `UNKNOWN: docker stats failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
				code: NagiosReturnCodes.UNKNOWN,
				performanceData: [],
			};
		}
	}

	const inScope = (name: string): boolean => {
		if (excludes.some((needle) => name.includes(needle))) {
			return false;
		}
		return requested.length === 0 || requested.includes(name);
	};

	const considered = running.filter((row) => inScope(row.name));
	const statsByName = new Map(stats.map((stat) => [stat.name, stat]));

	const problems: {text: string; severity: 1 | 2}[] = [];
	const performanceData: NagiosPerformanceData[] = [];

	for (const row of considered) {
		performanceData.push({
			label: labelFor(row.name, 'running'),
			value: 1,
			uom: '',
		});

		const stat = statsByName.get(row.name);
		if (!stat) {
			continue;
		}

		performanceData.push({
			label: labelFor(row.name, 'cpu'),
			value: Number(stat.cpuPercent.toFixed(2)),
			uom: '%',
			warn: String(cpuWarn),
			crit: String(cpuCrit),
			min: 0,
		});
		performanceData.push({
			label: labelFor(row.name, 'mem'),
			value: Number(stat.memPercent.toFixed(2)),
			uom: '%',
			warn: String(memWarn),
			crit: String(memCrit),
			min: 0,
			max: 100,
		});
		performanceData.push({
			label: labelFor(row.name, 'mem_used'),
			value: stat.memUsedBytes,
			uom: 'B',
		});

		if (stat.cpuPercent >= cpuCrit) {
			problems.push({
				text: `${row.name} cpu ${stat.cpuPercent.toFixed(1)}%`,
				severity: 2,
			});
		} else if (stat.cpuPercent >= cpuWarn) {
			problems.push({
				text: `${row.name} cpu ${stat.cpuPercent.toFixed(1)}%`,
				severity: 1,
			});
		}

		if (stat.memPercent >= memCrit) {
			problems.push({
				text: `${row.name} mem ${stat.memPercent.toFixed(1)}%`,
				severity: 2,
			});
		} else if (stat.memPercent >= memWarn) {
			problems.push({
				text: `${row.name} mem ${stat.memPercent.toFixed(1)}%`,
				severity: 1,
			});
		}
	}

	for (const name of missing) {
		problems.push({text: `${name} not running`, severity: 2});
		performanceData.push({
			label: labelFor(name, 'running'),
			value: 0,
			uom: '',
		});
	}

	const code = problems.some((p) => p.severity === 2)
		? NagiosReturnCodes.CRITICAL
		: problems.length > 0
			? NagiosReturnCodes.WARNING
			: NagiosReturnCodes.OK;

	const statusText =
		code === NagiosReturnCodes.CRITICAL
			? 'CRITICAL'
			: code === NagiosReturnCodes.WARNING
				? 'WARNING'
				: 'OK';

	const summary =
		problems.length > 0
			? problems.map((p) => p.text).join(', ')
			: `${considered.length} container(s) running within limits`;

	return {
		message: `${statusText}: ${summary}`,
		code,
		performanceData,
	};
};

export type {ContainerStat, ContainerRow};
