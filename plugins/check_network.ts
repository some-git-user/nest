import fs from 'fs';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-network[?interfaces=<csv>&expect=<csv>&requireLinkUp=<true|false>]',
		shell:
			'./check_nest.sh check-network [interfaces=eno1,br0] [expect=eno1=up,br0=up] [requireLinkUp=<true|false>]',
	},
	help: `<h1>check-network</h1>
<p>Reports link state and byte counters for network interfaces, read directly
from <code>/sys/class/net/&lt;iface&gt;/</code>. No external command is needed,
so the plugin works on minimal hosts.</p>

<h2>What it measures</h2>
<ul>
  <li><code>operstate</code> and <code>carrier</code> – the kernel's link
      verdict. Loopback and several virtual devices always report
      <code>operstate=unknown</code>, so <code>carrier</code> decides those
      cases; an interface is up when either says so</li>
  <li><code>statistics/rx_bytes</code> and <code>statistics/tx_bytes</code> –
      monotonic counters, emitted as Nagios <code>c</code> perfdata so a
      downstream system can derive rates</li>
  <li><code>speed</code> – negotiated link speed in Mb/s, when the driver exposes it</li>
</ul>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>interfaces</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated interfaces to report. Empty means every non-loopback interface</td></tr>
    <tr><td><code>expect</code></td><td>text</td><td>&nbsp;</td><td>Comma-separated <code>iface=state</code> pairs that must hold, e.g. <code>eno1=up,br0=up</code></td></tr>
    <tr><td><code>requireLinkUp</code></td><td>boolean</td><td>true</td><td>When true, any reported interface that is not <code>up</code> raises CRITICAL</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – All inspected interfaces are up and expectations hold</li>
  <li><strong>CRITICAL</strong> – An interface is down, or an <code>expect</code> pair does not match</li>
  <li><strong>UNKNOWN</strong> – No interface matched, or sysfs is unreadable</li>
</ul>

<h2>Note on throughput</h2>
<p>Rates are deliberately <em>not</em> computed here. A single sample of a
monotonic counter says nothing about bandwidth; the plugin emits the raw counter
with <code>uom=c</code> so Graphite/Prometheus can rate() it. Alerting on
"interface is fast/slow" belongs in the metrics layer, not a point-in-time
check.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-network?expect=eno1=up,br0=up</code></pre>
<pre><code>./check_nest.sh check-network interfaces=eno1,end0 requireLinkUp=true</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'interfaces',
			label: 'Interfaces (csv)',
			type: 'text',
			description:
				'Interfaces to inspect. Empty means every non-loopback interface.',
		},
		{
			name: 'expect',
			label: 'Expected states (csv)',
			type: 'text',
			description: 'Comma-separated iface=state pairs that must hold.',
		},
		{
			name: 'requireLinkUp',
			label: 'Require link up',
			type: 'boolean',
			default: 'true',
			description: 'Raise CRITICAL when a reported interface is not up.',
		},
	],
};

const NET_BASE = '/sys/class/net';

type IfaceState = {
	name: string;
	operstate: string;
	carrier: boolean;
	rxBytes: number | null;
	txBytes: number | null;
	speedMbps: number | null;
	exists: boolean;
};

const readTrimmed = (path: string): string | null => {
	try {
		return fs.readFileSync(path, 'utf-8').trim();
	} catch {
		return null;
	}
};

const readCounter = (path: string): number | null => {
	const raw = readTrimmed(path);
	if (raw === null) {
		return null;
	}
	const value = Number(raw);
	return Number.isFinite(value) ? value : null;
};

/**
 * A link counts as up when the kernel says `operstate=up`, or when it reports
 * carrier. Loopback never sets operstate, so carrier is required there.
 */
const isUp = (state: IfaceState): boolean =>
	state.operstate === 'up' || state.carrier;

/**
 * Interface names come from configuration and are interpolated into sysfs
 * paths, and the daemon runs as root. Reject anything that could escape
 * `/sys/class/net` (`..`, absolute paths, embedded slashes) before touching
 * the filesystem.
 */
export const isSafeInterfaceName = (name: string): boolean =>
	/^[A-Za-z0-9._-]+$/.test(name) && !name.includes('..');

/** Human-readable link verdict, preferring operstate when it is meaningful. */
const describe = (state: IfaceState): string =>
	state.operstate === 'unknown'
		? state.carrier
			? 'up'
			: 'no-carrier'
		: state.operstate;

export const listInterfaces = (): string[] => {
	try {
		return fs
			.readdirSync(NET_BASE)
			.filter((name) => name !== 'lo')
			.sort();
	} catch {
		return [];
	}
};

export const readInterface = (name: string): IfaceState => {
	const base = `${NET_BASE}/${name}`;
	const operstate = readTrimmed(`${base}/operstate`);
	const exists = operstate !== null || fs.existsSync(base);
	const speedRaw = readTrimmed(`${base}/speed`);
	const speed = speedRaw === null ? null : Number(speedRaw);
	const carrierRaw = readTrimmed(`${base}/carrier`);
	return {
		name,
		operstate: operstate ?? 'unknown',
		// Loopback and some bonded/veth devices always report
		// `operstate=unknown`, so carrier is the authoritative link signal
		// when present. Reading it fails with EINVAL on a down interface,
		// which readTrimmed turns into null -> treated as no carrier.
		carrier: carrierRaw === '1',
		rxBytes: readCounter(`${base}/statistics/rx_bytes`),
		txBytes: readCounter(`${base}/statistics/tx_bytes`),
		speedMbps:
			speed !== null && Number.isFinite(speed) && speed > 0 ? speed : null,
		exists,
	};
};

const parseExpect = (
	value: string | undefined,
): {iface: string; state: string}[] => {
	if (!value) {
		return [];
	}
	return value
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.includes('='))
		.map((item) => {
			const idx = item.indexOf('=');
			return {
				iface: item.slice(0, idx).trim(),
				state: item.slice(idx + 1).trim(),
			};
		});
};

export const checkNetwork = (params: {
	interfaces?: string;
	expect?: string;
	requireLinkUp?: boolean | string;
}): PluginReturn => {
	const requireLinkUp =
		params?.requireLinkUp === undefined ||
		params.requireLinkUp === true ||
		params.requireLinkUp === 'true';

	const requested = (params?.interfaces ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

	const expectations = parseExpect(params?.expect);

	const unsafe = [...requested, ...expectations.map((e) => e.iface)].filter(
		(name) => !isSafeInterfaceName(name),
	);
	if (unsafe.length > 0) {
		return {
			message: `UNKNOWN: invalid interface name(s): ${unsafe.join(', ')}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const names =
		requested.length > 0
			? [...new Set([...requested, ...expectations.map((e) => e.iface)])]
			: listInterfaces();

	if (names.length === 0) {
		return {
			message: `UNKNOWN: no interfaces found under ${NET_BASE}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const states = names.map(readInterface);
	const missing = states.filter((state) => !state.exists);
	if (missing.length === states.length) {
		return {
			message: `UNKNOWN: none of the requested interfaces exist (${names.join(', ')})`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const problems: string[] = [];

	for (const state of missing) {
		problems.push(`${state.name}: missing`);
	}

	for (const state of states) {
		if (!state.exists) {
			continue;
		}
		const expected = expectations.find((e) => e.iface === state.name);
		if (expected) {
			if (expected.state === 'up' || expected.state === 'down') {
				if ((expected.state === 'up') !== isUp(state)) {
					problems.push(
						`${state.name}: ${describe(state)} (expected ${expected.state})`,
					);
				}
			} else if (state.operstate !== expected.state) {
				problems.push(
					`${state.name}: ${state.operstate} (expected ${expected.state})`,
				);
			}
		} else if (requireLinkUp && !isUp(state)) {
			problems.push(`${state.name}: ${describe(state)}`);
		}
	}

	const code =
		problems.length > 0 ? NagiosReturnCodes.CRITICAL : NagiosReturnCodes.OK;

	const upCount = states.filter(isUp).length;
	const summary =
		problems.length > 0
			? problems.join(', ')
			: `${upCount}/${states.length} interface(s) up`;

	const performanceData = states
		.filter((state) => state.exists)
		.flatMap((state) => {
			const safe = state.name.replace(/[^a-zA-Z0-9]+/g, '_');
			const entries = [
				{
					label: `link_${safe}`,
					value: isUp(state) ? 1 : 0,
					uom: '',
				},
			];
			if (state.rxBytes !== null) {
				entries.push({
					label: `rx_${safe}`,
					value: state.rxBytes,
					uom: 'c',
				});
			}
			if (state.txBytes !== null) {
				entries.push({
					label: `tx_${safe}`,
					value: state.txBytes,
					uom: 'c',
				});
			}
			if (state.speedMbps !== null) {
				entries.push({
					label: `speed_${safe}`,
					value: state.speedMbps,
					// Mb/s has no Nagios UOM; bare number per the guidelines.
					uom: '',
				});
			}
			return entries;
		});

	return {
		message: `${code === NagiosReturnCodes.CRITICAL ? 'CRITICAL' : 'OK'}: ${summary}`,
		code,
		performanceData,
	};
};

export type {IfaceState};
