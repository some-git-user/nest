import {execFile} from 'child_process';
import fs from 'fs';
import {promisify} from 'util';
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
		http: '/plugins/check-fs-health[?checkReadOnly=<true|false>&checkZombies=<true|false>&checkFailedUnits=<true|false>&zombieWarn=<n>&zombieCrit=<n>]',
		shell:
			'./check_nest.sh check-fs-health [checkReadOnly=<true|false>] [checkZombies=<true|false>] [checkFailedUnits=<true|false>] [zombieWarn=1] [zombieCrit=5]',
	},
	help: `<h1>check-fs-health</h1>
<p>Three cheap integrity signals in one call, replacing three separate Nagios
services: read-only root/data mounts, zombie processes, and failed systemd
units.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>checkReadOnly</code></td><td>boolean</td><td>true</td><td>Flag real block-device mounts mounted read-only</td></tr>
    <tr><td><code>checkZombies</code></td><td>boolean</td><td>true</td><td>Count processes in state Z</td></tr>
    <tr><td><code>checkFailedUnits</code></td><td>boolean</td><td>true</td><td>Count systemd units in the failed state</td></tr>
    <tr><td><code>zombieWarn</code></td><td>number</td><td>1</td><td>Zombie count that triggers WARNING</td></tr>
    <tr><td><code>zombieCrit</code></td><td>number</td><td>5</td><td>Zombie count that triggers CRITICAL</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Nothing found</li>
  <li><strong>WARNING</strong> – Zombies at or above <code>zombieWarn</code></li>
  <li><strong>CRITICAL</strong> – A read-only data mount, failed units, or zombies at or above <code>zombieCrit</code></li>
  <li><strong>UNKNOWN</strong> – A requested sub-check could not run at all
      (<code>ps</code> or <code>systemctl</code> missing, <code>/proc/mounts</code>
      unreadable). A host without systemd is an environment mismatch, not a
      filesystem fault, so it must not page as CRITICAL; disable
      <code>checkFailedUnits</code> on such hosts.</li>
</ul>

<h2>Why read-only detection is not just "grep ro /proc/mounts"</h2>
<p>Two traps make the naive version useless, and both are handled here:</p>
<ul>
  <li>Every healthy ext4 mount carries the <em>option</em>
      <code>errors=remount-ro</code>, which describes what to do on error, not
      the current state. Only the first mount option (<code>rw</code> versus
      <code>ro</code>) is the actual state.</li>
  <li>Systemd mounts genuine read-only tmpfs filesystems, for example
      <code>/run/credentials/systemd-cryptsetup@*.service</code>. Those are
      correct, not faults. Only mounts whose device starts with
      <code>/dev/</code> are inspected.</li>
</ul>

<h2>Example</h2>
<pre><code>GET /plugins/check-fs-health?zombieWarn=2&amp;zombieCrit=10</code></pre>
<pre><code>./check_nest.sh check-fs-health checkFailedUnits=false</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'checkReadOnly',
			label: 'Check read-only mounts',
			type: 'boolean',
			default: 'true',
		},
		{
			name: 'checkZombies',
			label: 'Check zombies',
			type: 'boolean',
			default: 'true',
		},
		{
			name: 'checkFailedUnits',
			label: 'Check failed units',
			type: 'boolean',
			default: 'true',
		},
		{
			name: 'zombieWarn',
			label: 'Zombie warning count',
			type: 'number',
			default: '1',
		},
		{
			name: 'zombieCrit',
			label: 'Zombie critical count',
			type: 'number',
			default: '5',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER_BYTES = 1024 * 1024;

const parseBool = (
	value: boolean | string | undefined,
	def: boolean,
): boolean => {
	if (typeof value === 'boolean') {
		return value;
	}
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const normalized = String(value).trim().toLowerCase();
	if (['1', 'true', 'yes'].includes(normalized)) {
		return true;
	}
	if (['0', 'false', 'no'].includes(normalized)) {
		return false;
	}
	return def;
};

const parseCount = (
	value: string | number | boolean | undefined,
	def: number,
): number => {
	if (value === undefined || String(value).trim() === '') {
		return def;
	}
	const parsed = Number(String(value).trim());
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : def;
};

/**
 * Real block-device mounts that are currently read-only.
 *
 * Only the first mount option reflects the live state; `errors=remount-ro` is a
 * policy option present on healthy ext4 mounts and must not match.
 */
export const findReadOnlyMounts = (mountsRaw: string): string[] => {
	const readOnly: string[] = [];
	for (const line of mountsRaw.split('\n')) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 4) {
			continue;
		}
		const [device, mountPoint, , options] = fields;
		if (!device.startsWith('/dev/')) {
			continue;
		}
		const firstOption = options.split(',')[0];
		if (firstOption === 'ro') {
			readOnly.push(`${mountPoint} (${device})`);
		}
	}
	return readOnly;
};

/** Count zombie processes from `ps -eo stat=` output. */
export const countZombies = (psRaw: string): number =>
	psRaw
		.split('\n')
		.map((line) => line.trim())
		.filter((stat) => /^Z/.test(stat)).length;

/**
 * Unit names from `systemctl list-units --failed --no-legend --plain`.
 *
 * `--plain` suppresses the leading `●` on a pipe, but it appears in other
 * environments, so any leading non-name punctuation is stripped.
 */
export const parseFailedUnits = (stdout: string): string[] =>
	stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((line) => line.replace(/^[^A-Za-z0-9_./-]+/, '').split(/\s+/)[0])
		.filter((unit) => unit.length > 0 && unit.includes('.'));

export const checkFsHealth = async (params: {
	checkReadOnly?: boolean | string;
	checkZombies?: boolean | string;
	checkFailedUnits?: boolean | string;
	zombieWarn?: string | number;
	zombieCrit?: string | number;
}): Promise<PluginReturn> => {
	const wantReadOnly = parseBool(params?.checkReadOnly, true);
	const wantZombies = parseBool(params?.checkZombies, true);
	const wantFailed = parseBool(params?.checkFailedUnits, true);
	const zombieWarn = parseCount(params?.zombieWarn, 1);
	const zombieCrit = parseCount(params?.zombieCrit, 5);

	type Finding = {text: string; severity: 1 | 2};
	const findings: Finding[] = [];
	// A sub-check that could not run at all (missing binary, unreadable procfs)
	// is an environmental problem, not a filesystem fault, so it must yield
	// UNKNOWN rather than CRITICAL. Otherwise a container without systemd pages
	// on-call forever.
	const toolFailures: string[] = [];
	const performanceData: NagiosPerformanceData[] = [];

	if (wantReadOnly) {
		let mountsRaw = '';
		try {
			mountsRaw = fs.readFileSync('/proc/mounts', 'utf-8');
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			toolFailures.push(`cannot read /proc/mounts (${errorMessage})`);
		}
		const readOnly = mountsRaw ? findReadOnlyMounts(mountsRaw) : [];
		performanceData.push({
			label: 'readonly_mounts',
			value: readOnly.length,
			uom: '',
		});
		if (readOnly.length > 0) {
			findings.push({
				text: `read-only: ${readOnly.join(', ')}`,
				severity: 2,
			});
		}
	}

	if (wantZombies) {
		let zombies = 0;
		let measured = false;
		try {
			const result = await execFileAsync('ps', ['-eo', 'stat='], {
				timeout: EXEC_TIMEOUT_MS,
				maxBuffer: EXEC_MAX_BUFFER_BYTES,
			});
			zombies = countZombies(result.stdout);
			measured = true;
		} catch (error) {
			const err = error as {stderr?: string; message?: string};
			toolFailures.push(
				`cannot count zombies (${(err.stderr ?? err.message ?? 'ps failed').trim()})`,
			);
		}
		if (measured) {
			performanceData.push({label: 'zombies', value: zombies, uom: ''});
			if (zombies >= zombieCrit) {
				findings.push({text: `${zombies} zombie processes`, severity: 2});
			} else if (zombies >= zombieWarn) {
				findings.push({text: `${zombies} zombie process(es)`, severity: 1});
			}
		}
	}

	let failedUnits: string[] = [];
	if (wantFailed) {
		let unitsMeasured = false;
		try {
			const result = await execFileAsync(
				'systemctl',
				['list-units', '--failed', '--no-legend', '--plain', '--full'],
				{timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES},
			);
			failedUnits = parseFailedUnits(result.stdout);
			unitsMeasured = true;
		} catch (error) {
			const err = error as {stderr?: string; message?: string};
			toolFailures.push(
				`cannot list failed units (${(err.stderr ?? err.message ?? 'systemctl failed').trim()})`,
			);
		}
		if (unitsMeasured) {
			performanceData.push({
				label: 'failed_units',
				value: failedUnits.length,
				uom: '',
			});
			if (failedUnits.length > 0) {
				const listed = failedUnits.slice(0, 5).join(',');
				findings.push({
					text: `failed units: ${listed}${failedUnits.length > 5 ? ` (+${failedUnits.length - 5})` : ''}`,
					severity: 2,
				});
			}
		}
	}

	const code: NagiosReturnCode =
		toolFailures.length > 0
			? NagiosReturnCodes.UNKNOWN
			: findings.some((f) => f.severity === 2)
				? NagiosReturnCodes.CRITICAL
				: findings.length > 0
					? NagiosReturnCodes.WARNING
					: NagiosReturnCodes.OK;

	const statusText =
		code === NagiosReturnCodes.UNKNOWN
			? 'UNKNOWN'
			: code === NagiosReturnCodes.CRITICAL
				? 'CRITICAL'
				: code === NagiosReturnCodes.WARNING
					? 'WARNING'
					: 'OK';

	const detail =
		toolFailures.length > 0
			? toolFailures.join('; ')
			: findings.length > 0
				? findings.map((f) => f.text).join('; ')
				: 'no read-only mounts, no zombies, no failed units';

	return {
		message: `${statusText}: ${detail}`,
		code,
		performanceData,
	};
};
