import {execFile} from 'child_process';
import fs from 'fs';
import os from 'os';
import {promisify} from 'util';
// NagiosReturnCodes is resolved when nest loads the file, not at runtime. nest
// transpiles plugins with typescript.transpileModule, then rewrites each direct
// member access on the imported enum into its numeric literal and deletes the
// import line that carried it. Aliasing the enum, destructuring it, or passing
// it around defeats that rewrite and leaves an import of a module path that
// does not exist on disk, so the plugin throws on load and its route never
// appears. Use the members directly, exactly as the shipped plugins do.
import type {NagiosPerformanceData} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 5000;
const MAX_BUFFER_BYTES = 64 * 1024;
/**
 * Ceiling on what `routeFile` may yield. A real /proc/net/route is a few
 * hundred bytes per route, so this is orders of magnitude above any plausible
 * table while staying far below anything that can threaten the process.
 */
const MAX_ROUTE_FILE_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 8 * 1024;
const DEFAULT_IP_PATH = '/usr/bin/ip';
const DEFAULT_ROUTE_FILE = '/proc/net/route';
/**
 * Owner required for `ipPath`. The system iproute2 binary is root-owned on any
 * Debian install, so this never rejects a legitimate path; it only rejects one
 * an unprivileged account could rewrite. `process` is not a global inside the
 * plugin sandbox (it is a non-enumerable accessor, which buildPluginSandbox
 * deliberately skips), so the process uid is not available to compare against
 * here even if comparing against it were the looser, better rule.
 */
const ROOT_UID = 0;

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-lan-route-metrics?prefix=<cidr>&expect=<iface>=<metric>,...[&winnerSrc=<ip>][&probe=<ip>][&ipPath=<path>][&routeFile=<path>]',
		shell:
			'./check_nest.sh check-lan-route-metrics prefix=192.0.2.0/24 expect=eth0=100,eth1=200',
	},
	help: `<h1>check-lan-route-metrics</h1>
<p>Watches the <em>pinned metric</em> of several connected routes that share one
IPv4 prefix, and asserts that outbound traffic still uses the source address
that pinning was configured to produce.</p>

<h2>Why this exists</h2>
<p>A host with more than one address on the same prefix installs one connected
route per interface, and every connected route for a prefix competes in the FIB.
The kernel picks the lowest metric. Left alone, all of them arrive at metric
<code>0</code>, so which source address outbound traffic uses depends on the
order the interfaces happened to come up. That order is rarely stable: on
ifupdown hosts, <code>allow-hotplug</code> interfaces are brought up by udev
while <code>auto</code> ones are brought up during boot, so the winner can change
between reboots without anyone editing anything.</p>
<p>The usual fix is a <code>post-up</code> line per interface that deletes the
kernel's metric-0 route and re-adds it with an explicit metric, giving a
deterministic order. That survives a reboot. It does <strong>not</strong>
survive a <em>carrier flap</em>: when a link goes down and back up, the kernel
reinstalls its own metric-0 route, which outranks every pinned metric, and the
source address moves again. Nothing in a default install notices. This check
watches exactly that.</p>

<h2>How it reads the FIB</h2>
<p>From <code>/proc/net/route</code>, which is world-readable and needs no
privilege. The routes are deliberately <em>not</em> read by shelling out: the
check would then depend on <code>ip</code> being on the PATH of the nest
service, and a missing binary would look like a network fault. Rows are matched
on both destination <em>and</em> netmask, because the default route shares the
table and would otherwise be counted as a route for the prefix.</p>
<p>The one command it does run is <code>ip route get</code>, to measure the
source address a real connection would use. That is a pure FIB lookup: it needs
no ARP and no live peer, so <code>probe</code> may be any address on the prefix,
including the network address itself (the default).</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>prefix</code></td><td>text</td><td><em>required</em></td><td>IPv4 prefix whose connected routes are inspected, e.g. <code>192.0.2.0/24</code></td></tr>
    <tr><td><code>expect</code></td><td>text</td><td><em>required</em></td><td>Comma-separated <code>iface=metric</code> pairs, the metric written as plain decimal digits. Each interface must hold exactly one route for the prefix, at that metric</td></tr>
    <tr><td><code>winnerSrc</code></td><td>text</td><td>derived</td><td>Source address traffic must use. By default it is derived from the addresses actually configured on the interface pinned lowest, so no address needs to be repeated here</td></tr>
    <tr><td><code>probe</code></td><td>text</td><td>network address of <code>prefix</code></td><td>Address passed to <code>ip route get</code> to measure the source</td></tr>
    <tr><td><code>ipPath</code></td><td>text</td><td>/usr/bin/ip</td><td>Absolute path to iproute2, which must be a root-owned regular file that group and others cannot write. Absolute because the service's PATH is not guaranteed to include <code>sbin</code></td></tr>
    <tr><td><code>routeFile</code></td><td>text</td><td>/proc/net/route</td><td>Route table to read, which must be a regular file no larger than 64 KiB. Overridable so the check can be driven from a fixture</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – every expected interface holds exactly one route at
      its pinned metric, and traffic leaves as an address of the interface pinned
      lowest</li>
  <li><strong>WARNING</strong> – the source is still correct but a pin is wrong:
      a metric drifted, the kernel re-added a duplicate route beside the pinned
      one, or an interface nobody configured holds a route for the prefix. Not
      yet a fault a client can feel, and the next flap could make it one</li>
  <li><strong>CRITICAL</strong> – traffic measurably no longer leaves from the
      pinned interface, an expected interface has no route at all, or two routes
      tie at the same metric so the outcome is undefined again</li>
  <li><strong>UNKNOWN</strong> – <code>prefix</code> or <code>expect</code> is
      missing or malformed, the route table could not be read, or no route for
      the prefix exists at all</li>
</ul>

<h2>Why a wrong winner is only WARNING when <code>ip</code> is unavailable</h2>
<p>Which of several competing routes the FIB selects is not documented
behaviour, so the routing table alone does not prove an outage. When
<code>ip route get</code> answers, the source is <em>measured</em> and a change
is CRITICAL. When it does not, the message says so and the severity is capped at
WARNING: a false CRITICAL on a monitoring host trains you to ignore it. A
missing route needs no such caveat, and neither does a tie &ndash; a tie
<em>is</em> the unpinned state, so it is a definite configuration defect.</p>

<h2>Why the expected source is derived, not configured</h2>
<p>Asserting "traffic leaves as <code>192.0.2.5</code>" duplicates a fact the
host already knows and goes stale the day the address is reassigned. Instead the
check reads the IPv4 addresses configured on the interface that
<code>expect</code> pins lowest and requires the measured source to be one of
them. That keeps the assertion tied to the pinning intent. Set
<code>winnerSrc</code> only when you specifically want to pin the address too.
If the interface exposes no IPv4 address and no override was given, the source
assertion is skipped and the message says so rather than guessing.</p>

<h2>Note on the exec and read surface</h2>
<p>nest runs as root, so <code>ipPath</code> is the input here that can lead to
a process being started. It is therefore validated before use with the same rule
nest applies to its own plugin files: an absolute path to a regular file that is
owned by root and that neither group nor others can write. The ownership half
matters as much as the mode half, because write permission is implied by
ownership &ndash; a <code>0755</code> binary belonging to an unprivileged account
can be rewritten by that account at any moment, and nest would then start the
replacement as root. A bare name is refused rather than resolved against the
service's PATH.</p>
<p><code>routeFile</code> is read rather than executed, but it is still a path
supplied by whoever calls the check, and reading it happens inside the shared
event loop. It is therefore required to be a regular file, and the read is
bounded: without both guards, pointing it at something like
<code>/dev/zero</code> would consume memory until the process died, taking every
other check down with it rather than only this one.</p>

<h2>Example</h2>
<p>A host with <code>eth0</code>/<code>eth1</code>/<code>br0</code> on
<code>192.0.2.0/24</code>, pinned so that <code>eth0</code> always wins:</p>
<pre><code>./check_nest.sh check-lan-route-metrics \
  prefix=192.0.2.0/24 \
  expect=eth0=100,eth1=200,br0=300</code></pre>
<p>Repair is whatever installed the pin in the first place. On an ifupdown host
that is re-running the helper the <code>post-up</code> lines call, which is safe
to re-run because both the add and the delete are guarded.</p>` as HtmlTemplateString,
	params: [
		{
			name: 'prefix',
			label: 'Prefix',
			required: true,
			type: 'text',
			description: 'IPv4 prefix whose connected routes are inspected.',
		},
		{
			name: 'expect',
			label: 'Expected metrics (csv)',
			required: true,
			type: 'text',
			description: 'Comma-separated iface=metric pairs.',
		},
		{
			name: 'winnerSrc',
			label: 'Expected source address',
			type: 'text',
			description:
				'Override. By default the source is derived from the interface pinned lowest.',
		},
		{
			name: 'probe',
			label: 'Probe address',
			type: 'text',
			description:
				'Address passed to "ip route get". Defaults to the network address of the prefix.',
		},
		{
			name: 'ipPath',
			label: 'Path to ip',
			type: 'text',
			default: DEFAULT_IP_PATH,
			description: 'Absolute path to iproute2.',
		},
		{
			name: 'routeFile',
			label: 'Route table file',
			type: 'text',
			default: DEFAULT_ROUTE_FILE,
			description: 'Route table to read. Override only for testing.',
		},
	],
};

type RouteRow = {
	iface: string;
	metric: number;
};

type ParsedPrefix = {
	destHex: string;
	maskHex: string;
	networkAddress: string;
};

const errText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * Render an IPv4 address the way /proc/net/route prints it: as its raw
 * little-endian u32, so 192.0.2.0 appears as 000200C0 and not C0020000.
 * Verified against a live table, where the default route's gateway 192.0.2.1
 * prints as 010200C0.
 */
export const toProcHex = (value: number): string => {
	const swapped =
		((value & 0xff) << 24) |
		(((value >>> 8) & 0xff) << 16) |
		(((value >>> 16) & 0xff) << 8) |
		(value >>> 24);
	return (swapped >>> 0).toString(16).toUpperCase().padStart(8, '0');
};

export const parseCidr = (cidr: string): ParsedPrefix | null => {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
		cidr.trim(),
	);
	if (!match) {
		return null;
	}
	const octets = [match[1], match[2], match[3], match[4]].map(Number);
	const length = Number(match[5]);
	if (octets.some((octet) => octet > 255) || length > 32) {
		return null;
	}
	const address =
		((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>>
		0;
	const mask = length === 0 ? 0 : (0xffffffff << (32 - length)) >>> 0;
	const network = (address & mask) >>> 0;
	return {
		destHex: toProcHex(network),
		maskHex: toProcHex(mask),
		networkAddress: [
			(network >>> 24) & 0xff,
			(network >>> 16) & 0xff,
			(network >>> 8) & 0xff,
			network & 0xff,
		].join('.'),
	};
};

/**
 * Parse an `iface=metric` list. A duplicate interface is rejected rather than
 * allowed to shadow the first entry, which would hide a real gap.
 *
 * The metric is matched as plain decimal digits rather than coerced with
 * `Number()`, because `Number()` accepts several spellings that must not pass
 * here. `Number('')` is `0`, so `eth0=` would otherwise read as "expect metric
 * 0" - and metric 0 is exactly the unpinned state this check exists to catch, so
 * the typo would monitor for the broken configuration and report OK when the pin
 * had actually been lost. `Number('0x10')` and `Number('1e3')` likewise yield
 * 16 and 1000 from text nobody typed as a metric.
 */
export const parseExpect = (spec: string): Map<string, number> | null => {
	const out = new Map<string, number>();
	for (const part of spec.split(',')) {
		const trimmed = part.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq <= 0) {
			return null;
		}
		const iface = trimmed.slice(0, eq).trim();
		const metricText = trimmed.slice(eq + 1).trim();
		// The pattern is the validator: it already excludes a missing metric,
		// a sign, a fraction and an exponent. The finiteness check is still
		// needed, because a run of digits long enough to overflow a double
		// coerces to Infinity rather than being rejected by the pattern.
		if (!/^\d+$/.test(metricText)) {
			return null;
		}
		const metric = Number(metricText);
		if (!Number.isFinite(metric)) {
			return null;
		}
		if (out.has(iface)) {
			return null;
		}
		out.set(iface, metric);
	}
	return out.size > 0 ? out : null;
};

/**
 * Read a route table without letting the path be a way to stall the process.
 *
 * `routeFile` is caller-supplied and nest runs as root, so an unguarded
 * `readFileSync` is not acceptable: pointed at `/dev/zero` or `/dev/kcore` it
 * never returns while memory grows until the process is killed, which takes down
 * every other check sharing the event loop rather than only this one. The size
 * is therefore checked on the already-open descriptor before anything is read,
 * and the read is bounded in a loop so a file that reports one size and yields
 * another (which procfs and sysfs routinely do) still cannot exceed the cap.
 *
 * The file is opened and closed here rather than handed to `readFileSync` by
 * name, because the descriptor is what makes the size check race-free.
 */
const readRouteTable = (file: string): string => {
	let fd: number | undefined;
	try {
		// O_NONBLOCK is not optional here. open() on a FIFO with no writer
		// blocks until one appears, and it blocks the whole event loop, not just
		// this check - so a routeFile pointing at a fifo would take nest down
		// rather than report UNKNOWN. With O_NONBLOCK the open returns at once
		// and the isFile() test below is what rejects it. Regular files and
		// procfs are unaffected by the flag.
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		const stat = fs.fstatSync(fd);
		// procfs reports size 0 for a file that has content, so a zero size is
		// not evidence of an empty file; only a declared size above the cap is
		// evidence of a file that must not be slurped.
		if (!stat.isFile()) {
			throw new Error(`${file} is not a regular file`);
		}
		if (stat.size > MAX_ROUTE_FILE_BYTES) {
			throw new Error(
				`${file} is ${stat.size} bytes, above the ${MAX_ROUTE_FILE_BYTES} byte limit`,
			);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const scratch = Buffer.alloc(READ_CHUNK_BYTES);
		for (;;) {
			const read = fs.readSync(fd, scratch, 0, scratch.length, null);
			if (read === 0) {
				break;
			}
			total += read;
			if (total > MAX_ROUTE_FILE_BYTES) {
				throw new Error(
					`${file} grew past the ${MAX_ROUTE_FILE_BYTES} byte limit while being read`,
				);
			}
			chunks.push(Buffer.from(scratch.subarray(0, read)));
		}
		return Buffer.concat(chunks).toString('utf8');
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
};

/**
 * Rows of the routing table that belong to one prefix.
 *
 * Columns: Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
 * Matching the mask as well as the destination is what keeps the default route
 * (mask 00000000) out of the result.
 */
export const readRoutes = (
	file: string,
	destHex: string,
	maskHex: string,
): RouteRow[] => {
	const raw = readRouteTable(file);
	const rows: RouteRow[] = [];
	for (const line of raw.split('\n')) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 8 || fields[0] === 'Iface') {
			continue;
		}
		if (
			fields[1].toUpperCase() !== destHex ||
			fields[7].toUpperCase() !== maskHex
		) {
			continue;
		}
		const metric = Number(fields[6]);
		if (!Number.isInteger(metric)) {
			continue;
		}
		rows.push({iface: fields[0], metric});
	}
	return rows;
};

/**
 * Source address from an `ip route get` reply, e.g.
 * `192.0.2.60 dev eth0 src 192.0.2.54 uid 1000`.
 */
export const parseRouteGetSrc = (output: string): string | null => {
	const fields = output.split('\n')[0].trim().split(/\s+/);
	for (let i = 0; i < fields.length - 1; i += 1) {
		if (fields[i] === 'src') {
			return fields[i + 1];
		}
	}
	return null;
};

/**
 * IPv4 addresses configured on an interface, for deriving the expected source.
 *
 * Reading the interface table is preferred over configuring an address because
 * it cannot go stale when the address changes. A failure to enumerate is not
 * fatal: the metric verdict stands on its own and the message reports that the
 * source could not be checked.
 */
export const ifaceIpv4Addresses = (iface: string): string[] => {
	try {
		const infos = os.networkInterfaces()[iface];
		if (!infos) {
			return [];
		}
		return infos
			.filter((info) => info.family === 'IPv4')
			.map((info) => info.address);
	} catch {
		return [];
	}
};

export const checkLanRouteMetrics = async (params: {
	prefix?: string;
	expect?: string;
	winnerSrc?: string;
	probe?: string;
	ipPath?: string;
	routeFile?: string;
}): Promise<PluginReturn> => {
	const prefix = (params?.prefix ?? '').trim();
	const expectSpec = (params?.expect ?? '').trim();
	const winnerSrcOverride = (params?.winnerSrc ?? '').trim();
	const probeParam = (params?.probe ?? '').trim();
	const ipPath = (params?.ipPath ?? DEFAULT_IP_PATH).trim() || DEFAULT_IP_PATH;
	const routeFile =
		(params?.routeFile ?? DEFAULT_ROUTE_FILE).trim() || DEFAULT_ROUTE_FILE;

	const unknown = (why: string): PluginReturn => ({
		message: `UNKNOWN: ${why}`,
		code: NagiosReturnCodes.UNKNOWN,
		performanceData: [],
	});

	if (prefix.length === 0) {
		return unknown('prefix is required, e.g. prefix=192.0.2.0/24');
	}
	const cidr = parseCidr(prefix);
	if (!cidr) {
		return unknown(`prefix "${prefix}" is not an IPv4 CIDR`);
	}
	if (expectSpec.length === 0) {
		return unknown('expect is required, e.g. expect=eth0=100,eth1=200');
	}
	const expected = parseExpect(expectSpec);
	if (!expected) {
		return unknown(
			`expect "${expectSpec}" is not a comma-separated iface=metric list`,
		);
	}

	// ipPath is the one parameter that leads to an exec rather than a read, and
	// nest runs as root, so it gets a check rather than blind trust. The rule is
	// the one nest applies to its own plugin files in validateUnixFileSecurity:
	// owned by the account that runs the service, and not writable by group or
	// others. Both halves are needed. Rejecting a group- or other-writable binary
	// stops someone else planting code in it, and rejecting a binary owned by an
	// unprivileged account stops that account rewriting it afterwards - owner
	// write is implied by ownership, so the mode bits alone do not cover it.
	// Without the owner half, a 0755 file owned by a low-uid account passes and
	// its owner can swap the contents at any moment, which nest would then start
	// as root. Absolute-path-only is the other half of the design: a bare name
	// would resolve against the service's PATH, which is not guaranteed to
	// contain sbin and is not something a check should depend on.
	if (!ipPath.startsWith('/')) {
		return unknown(`ipPath "${ipPath}" must be absolute`);
	}
	try {
		const stat = fs.statSync(ipPath);
		if (!stat.isFile()) {
			return unknown(`ipPath "${ipPath}" is not a regular file`);
		}
		if (stat.uid !== ROOT_UID) {
			return unknown(
				`ipPath "${ipPath}" is owned by uid ${stat.uid}, not root`,
			);
		}
		if ((stat.mode & 0o022) !== 0) {
			return unknown(`ipPath "${ipPath}" is writable by group or others`);
		}
	} catch (error) {
		return unknown(`ipPath "${ipPath}" cannot be used - ${errText(error)}`);
	}

	const probe = probeParam.length > 0 ? probeParam : cidr.networkAddress;

	let rows: RouteRow[];
	try {
		rows = readRoutes(routeFile, cidr.destHex, cidr.maskHex);
	} catch (error) {
		return unknown(`could not read ${routeFile} - ${errText(error)}`);
	}

	if (rows.length === 0) {
		return {
			message: `UNKNOWN: no route to ${prefix} in ${routeFile}; every interface for that prefix is down or the prefix is wrong`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [{label: 'routes_total', value: 0, uom: 'c'}],
		};
	}

	// Lowest metric per interface is the one the FIB would use for that
	// interface, which is what a pin is about. The count catches the classic
	// flap symptom: the kernel re-added its metric-0 route and the pinned route
	// is still sitting beside it.
	const byIface = new Map<string, {lowest: number; count: number}>();
	for (const row of rows) {
		const entry = byIface.get(row.iface);
		if (entry === undefined) {
			byIface.set(row.iface, {lowest: row.metric, count: 1});
			continue;
		}
		entry.count += 1;
		if (row.metric < entry.lowest) {
			entry.lowest = row.metric;
		}
	}

	const problems: string[] = [];
	let drift = 0;
	const missing: string[] = [];
	for (const [iface, wantMetric] of expected) {
		const entry = byIface.get(iface);
		if (entry === undefined) {
			missing.push(iface);
			continue;
		}
		if (entry.lowest !== wantMetric) {
			drift += 1;
			problems.push(`${iface} metric ${entry.lowest} not ${wantMetric}`);
		}
		if (entry.count > 1) {
			drift += 1;
			problems.push(`${iface} has ${entry.count} routes (duplicate metric-0?)`);
		}
	}

	const extra = [...byIface.keys()].filter((iface) => !expected.has(iface));
	if (extra.length > 0) {
		drift += 1;
		problems.push(`unexpected route holder(s) ${extra.join('+')}`);
	}

	// rows.length > 0 is established above, so both ranked lists are non-empty.
	const ranked = [...byIface.entries()].sort(
		(a, b) => a[1].lowest - b[1].lowest,
	);
	const winnerIface = ranked[0][0];
	const winnerMetric = ranked[0][1].lowest;
	// A tie is the unpinned state itself: which route the FIB uses is undefined,
	// so the determinism the pinning exists to provide is gone whether or not
	// the source happens to be right today.
	const tie = ranked.length > 1 && ranked[1][1].lowest === winnerMetric;

	const expectedWinner = [...expected.entries()].sort(
		(a, b) => a[1] - b[1],
	)[0][0];

	const allowedSources =
		winnerSrcOverride.length > 0
			? [winnerSrcOverride]
			: ifaceIpv4Addresses(expectedWinner);

	let measuredSrc: string | null = null;
	let measureNote = '';
	try {
		const result = await execFileAsync(ipPath, ['route', 'get', probe], {
			timeout: EXEC_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER_BYTES,
		});
		measuredSrc = parseRouteGetSrc(result.stdout);
		if (measuredSrc === null) {
			measureNote = `"${ipPath} route get ${probe}" gave no src`;
		}
	} catch (error) {
		measureNote = `source not measured (${errText(error).split('\n')[0]})`;
	}
	if (measuredSrc !== null && allowedSources.length === 0) {
		measureNote = `source not verified (${expectedWinner} exposes no IPv4 address)`;
	}

	const performanceData: NagiosPerformanceData[] = [];
	for (const [iface, wantMetric] of expected) {
		const entry = byIface.get(iface);
		if (entry === undefined) {
			continue;
		}
		performanceData.push({
			label: `metric_${iface}`,
			value: entry.lowest,
			uom: '',
			warn: String(wantMetric),
			crit: String(wantMetric),
		});
	}
	performanceData.push({label: 'routes_total', value: rows.length, uom: 'c'});
	performanceData.push({
		label: 'ifaces_missing',
		value: missing.length,
		uom: 'c',
	});
	performanceData.push({label: 'drift', value: drift, uom: 'c'});

	const winnerLabel = `${winnerIface}${measuredSrc ? ` src ${measuredSrc}` : ''}`;
	const sourceLabel = measuredSrc ?? allowedSources.join('/');
	// When neither a measurement nor a configured address exists there is no
	// source to name, so the drift message drops the clause instead of leaving
	// a hole where the address would have been.
	const sourcePhrase = sourceLabel
		? `source still ${sourceLabel}`
		: 'source unchanged';
	const suffix = measureNote ? `; ${measureNote}` : '';

	// CRITICAL: something a caller can feel. Either the source actually moved,
	// or an interface expected to be reachable has no route at all.
	if (
		measuredSrc !== null &&
		allowedSources.length > 0 &&
		!allowedSources.includes(measuredSrc)
	) {
		return {
			message: `CRITICAL: traffic to ${probe} leaves as ${measuredSrc}, expected one of ${allowedSources.join('/')} via ${expectedWinner}; ${problems.join('; ') || 'metrics look pinned'}`,
			code: NagiosReturnCodes.CRITICAL,
			performanceData,
		};
	}
	if (missing.length > 0) {
		return {
			message: `CRITICAL: no route for ${prefix} on ${missing.join(', ')}; winner ${winnerLabel}`,
			code: NagiosReturnCodes.CRITICAL,
			performanceData,
		};
	}
	if (tie) {
		return {
			message: `CRITICAL: two routes tie at metric ${winnerMetric} on ${prefix}, source is boot-order dependent again; ${problems.join('; ') || 'no other drift'}`,
			code: NagiosReturnCodes.CRITICAL,
			performanceData,
		};
	}
	// A wrong derived winner is only proof of an outage if the source confirms
	// it, and the first rule above already covers that. Reaching here means the
	// source was not measured, so report it as drift. Reaching this branch at
	// all implies something in `problems`: a different interface can only hold
	// the lowest metric because a pin drifted or an unexpected interface has a
	// route.
	if (winnerIface !== expectedWinner) {
		return {
			message: `WARNING: ${winnerIface} holds the lowest metric on ${prefix} but ${expectedWinner} is pinned lowest; ${problems.join('; ')}${suffix}`,
			code: NagiosReturnCodes.WARNING,
			performanceData,
		};
	}
	if (drift > 0) {
		return {
			message: `WARNING: ${prefix} ${sourcePhrase} but ${problems.join('; ')}${suffix}`,
			code: NagiosReturnCodes.WARNING,
			performanceData,
		};
	}

	return {
		message: `OK: ${winnerLabel} wins ${prefix} deterministically, ${expected.size} routes pinned${suffix}`,
		code: NagiosReturnCodes.OK,
		performanceData,
	};
};
