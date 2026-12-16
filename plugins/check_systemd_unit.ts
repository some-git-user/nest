import {execFile} from 'child_process';
import {promisify} from 'util';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-systemd-unit[?units=<csv>&expect=<state>]',
		shell:
			'./check_nest.sh check-systemd-unit units=ssh.service,docker.service [expect=active]',
	},
	help: `<h1>check-systemd-unit</h1>
<p>Verifies the state of one or more systemd units in a single call, replacing
one Nagios service per unit.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>units</code></td><td>text</td><td>&nbsp;(required)</td><td>Comma-separated unit names, e.g. <code>ssh.service,nginx.service,home.mount</code></td></tr>
    <tr><td><code>expect</code></td><td>text</td><td><code>active</code></td><td>Required <code>ActiveState</code>. One of <code>active</code>, <code>inactive</code>, <code>failed</code></td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Every unit has the expected <code>ActiveState</code></li>
  <li><strong>CRITICAL</strong> – A unit is in another state, or is not found</li>
  <li><strong>UNKNOWN</strong> – <code>units</code> missing, or systemctl is unusable</li>
</ul>

<h2>How it works</h2>
<p>One <code>systemctl show</code> invocation asks for
<code>Id,LoadState,ActiveState,SubState,UnitFileState</code> of all units at
once, which is far cheaper than one call per unit. A unit that does not exist
reports <code>LoadState=not-found</code> and is reported separately from a unit
that exists but is stopped, because those need different fixes.</p>

<p>Perfdata is emitted per unit (<code>unit_&lt;name&gt;</code> = 1 when the
state matches, 0 otherwise) so a graph shows which unit dropped out.</p>

<h2>Example</h2>
<pre><code>GET /plugins/check-systemd-unit?units=ssh.service,docker.service</code></pre>
<pre><code>./check_nest.sh check-systemd-unit units=pihole-FTL.service expect=active</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'units',
			label: 'Units (csv)',
			type: 'text',
			required: true,
			description:
				'Comma-separated unit names, e.g. ssh.service,nginx.service,home.mount.',
		},
		{
			name: 'expect',
			label: 'Expected state',
			type: 'text',
			default: 'active',
			description: 'Required ActiveState: active, inactive or failed.',
		},
	],
};

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER_BYTES = 1024 * 1024;

const VALID_EXPECT = ['active', 'inactive', 'failed'] as const;
type ExpectedState = (typeof VALID_EXPECT)[number];

type UnitState = {
	id: string;
	loadState: string;
	activeState: string;
	subState: string;
	unitFileState: string;
};

/** Parse `systemctl show` key=value output into one record per blank-line block. */
export const parseSystemctlShow = (stdout: string): UnitState[] => {
	const blocks = stdout
		.split(/\n\s*\n/)
		.map((block) => block.trim())
		.filter((block) => block.length > 0);

	return blocks.map((block) => {
		const fields: Record<string, string> = {};
		for (const line of block.split('\n')) {
			const idx = line.indexOf('=');
			if (idx > 0) {
				fields[line.slice(0, idx)] = line.slice(idx + 1);
			}
		}
		return {
			id: fields['Id'] ?? '',
			loadState: fields['LoadState'] ?? '',
			activeState: fields['ActiveState'] ?? '',
			subState: fields['SubState'] ?? '',
			unitFileState: fields['UnitFileState'] ?? '',
		};
	});
};

const labelFor = (unit: string): string =>
	`unit_${unit.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 40)}`;

export const checkSystemdUnit = async (params: {
	units?: string;
	expect?: string;
}): Promise<PluginReturn> => {
	const requested = (params?.units ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

	if (requested.length === 0) {
		return {
			message: 'UNKNOWN: units parameter is required (csv of unit names)',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const expectRaw = (params?.expect ?? 'active').trim();
	if (!VALID_EXPECT.includes(expectRaw as ExpectedState)) {
		return {
			message: `UNKNOWN: expect must be one of ${VALID_EXPECT.join(', ')}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}
	const expect = expectRaw as ExpectedState;

	let stdout: string;
	try {
		const result = await execFileAsync(
			'systemctl',
			[
				'show',
				...requested,
				'-p',
				'Id',
				'-p',
				'LoadState',
				'-p',
				'ActiveState',
				'-p',
				'SubState',
				'-p',
				'UnitFileState',
			],
			{timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES},
		);
		stdout = result.stdout;
	} catch (error) {
		const err = error as {stderr?: string; message?: string};
		return {
			message: `UNKNOWN: systemctl failed - ${(err.stderr ?? err.message ?? 'unknown error').trim()}`,
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	const states = parseSystemctlShow(stdout);
	if (states.length === 0) {
		return {
			message: 'UNKNOWN: could not parse systemctl show output',
			code: NagiosReturnCodes.UNKNOWN,
			performanceData: [],
		};
	}

	// systemctl show emits one block per requested unit, in order. Map by Id but
	// fall back to positional order when Id is empty for not-found units.
	const byId = new Map<string, UnitState>();
	states.forEach((state, index) => {
		const key = state.id || requested[index] || `unit${index}`;
		byId.set(key, state);
	});

	const problems: string[] = [];
	const performanceData = requested.map((unit, index) => {
		const state = byId.get(unit) ?? states[index];
		const notFound = !state || state.loadState === 'not-found';
		const matches = !notFound && state.activeState === expect;

		if (notFound) {
			problems.push(`${unit}: not-found`);
		} else if (!matches) {
			problems.push(
				`${unit}: ${state.activeState}/${state.subState} (expected ${expect})`,
			);
		}

		return {
			label: labelFor(unit),
			value: matches ? 1 : 0,
			uom: '',
		};
	});

	const code =
		problems.length > 0 ? NagiosReturnCodes.CRITICAL : NagiosReturnCodes.OK;

	const summary =
		problems.length > 0
			? problems.join(', ')
			: `${requested.length} unit(s) ${expect}`;

	return {
		message: `${code === NagiosReturnCodes.CRITICAL ? 'CRITICAL' : 'OK'}: ${summary}`,
		code,
		performanceData,
	};
};

export type {UnitState};
