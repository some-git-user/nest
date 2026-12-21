import http from 'http';
import https from 'https';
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

/**
 * Monitors a Pi-hole v6 (FTL) instance through its own HTTP API.
 *
 * The API is the same whether FTL runs natively (Raspberry Pi OS package) or in
 * the official Docker image, so one implementation covers both. Verified against
 * FTL v6.9.1 on a native install and on pihole/pihole:2026.12.0.
 */

const DEFAULT_TIMEOUT_MS = 10_000;

/** Floor for `timeoutMs`; Node reads 0 as "no timeout". */
const MIN_TIMEOUT_MS = 1000;

/**
 * Pi-hole's own per-list gravity result, as documented by the admin UI
 * (groups-lists.lp). `2` is a successful HTTP 304, not a failure.
 */
const LIST_STATUS_LABELS: Record<number, string> = {
	0: 'unknown',
	1: 'downloaded',
	2: 'unchanged upstream',
	3: 'unavailable, using stale copy',
	4: 'unavailable, no local copy',
};

export type PiholeListEntry = {
	id: number;
	address: string;
	enabled: boolean;
	number: number;
	status: number;
};

export type PiholeUpstreamEntry = {
	ip: string;
	name: string;
	port: number;
	count: number;
	statistics?: {response?: number; variance?: number};
};

type PiholeVersionComponent = {
	local?: {version?: string | null};
	remote?: {version?: string | null};
};

export type PiholeParams = {
	baseUrl?: string;
	apiKey?: string;
	warningUpstreamMs?: number;
	criticalUpstreamMs?: number;
	warningUptimeSeconds?: number;
	timeoutMs?: number;
	skipVersionCheck?: boolean;
};

export type PiholeRequestOptions = {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	timeoutMs: number;
};

export type PiholeResponse = {
	status: number;
	json: unknown;
};

/**
 * Transport seam. Injected in tests so the plugin can be exercised without a
 * network, and so a future local (socket/CLI) transport can be swapped in.
 */
export type PiholeRequest = (
	url: string,
	options: PiholeRequestOptions,
) => Promise<PiholeResponse>;

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-pihole?baseUrl=<url>&apiKey=<app-password>&warningUpstreamMs=<number>&criticalUpstreamMs=<number>&warningUptimeSeconds=<number>',
		shell:
			'./check_nest.sh check-pihole baseUrl=<url> apiKey=<app-password> [warningUpstreamMs=<number>] [criticalUpstreamMs=<number>] [warningUptimeSeconds=<number>]',
	},
	params: [
		{
			name: 'baseUrl',
			label: 'Pi-hole base URL',
			required: true,
			type: 'url',
			description:
				'Base URL of the Pi-hole web interface, e.g. http://192.168.111.70 or http://127.0.0.1:81.',
		},
		{
			name: 'apiKey',
			label: 'Application password',
			required: true,
			type: 'password',
			description:
				'Pi-hole application password (Settings -> API / webserver.api.app_pwhash). Not the login password: it is separately revocable and read-only while app_sudo is false.',
		},
		{
			name: 'warningUpstreamMs',
			label: 'Warning upstream response (ms)',
			type: 'number',
			default: '150',
			description:
				'WARNING when the slowest configured upstream exceeds this average response time.',
		},
		{
			name: 'criticalUpstreamMs',
			label: 'Critical upstream response (ms)',
			type: 'number',
			default: '500',
			description:
				'CRITICAL when the slowest configured upstream exceeds this average response time.',
		},
		{
			name: 'warningUptimeSeconds',
			label: 'Warning FTL uptime (seconds)',
			type: 'number',
			default: '300',
			description:
				'WARNING when FTL has been running for less than this long, which catches a crash loop that is otherwise invisible.',
		},
		{
			name: 'timeoutMs',
			label: 'Request timeout (ms)',
			type: 'number',
			default: '10000',
			description: 'Per-request timeout for every API call.',
		},
		{
			name: 'skipVersionCheck',
			label: 'Skip version drift check',
			type: 'boolean',
			default: 'false',
			description:
				'Set true to stop an available Pi-hole update from raising a WARNING.',
		},
	],
	help: `<h1>check-pihole</h1>
<p>Monitors a <strong>Pi-hole v6 (FTL)</strong> instance through its own HTTP
API. Works identically for a native install and for the official Docker image,
because both expose the same FTL API.</p>

<h2>Checks</h2>
<ol>
<li><strong>API reachable and authenticated</strong> &mdash; CRITICAL when the
web interface is down or the application password is rejected. A dead web server
is reported rather than silently skipping the box.</li>
<li><strong>DNS blocking enabled</strong> &mdash; CRITICAL when blocking is off.
A silently disabled blocker is the worst failure mode and nothing else catches
it.</li>
<li><strong>Last gravity run, per list</strong> &mdash; uses Pi-hole's own list
status: 1 downloaded and 2 unchanged upstream are OK, 3 (unavailable, stale copy
in use) is WARNING, 4 (unavailable, no local copy) is CRITICAL.</li>
<li><strong>Gravity not empty</strong> &mdash; CRITICAL when the total domain
count is zero.</li>
<li><strong>Upstream response time</strong> &mdash; WARNING/CRITICAL against the
slowest configured upstream. Pseudo-upstreams (<code>blocklist</code>,
<code>cache</code>) are ignored.</li>
<li><strong>FTL uptime</strong> &mdash; WARNING below the threshold, so a crash
loop is caught on the next check.</li>
<li><strong>Version drift</strong> &mdash; WARNING when Pi-hole reports a newer
core, web, FTL or Docker version. Disable with
<code>skipVersionCheck=true</code>.</li>
<li><strong>FTL messages</strong> &mdash; WARNING with the message text. This is
a catch-all for problems Pi-hole detects itself (disk, shared memory,
certificates); list failures are already covered by check 3.</li>
</ol>

<h2>Notes</h2>
<p>FTL reports upstream response time in <em>seconds</em>; this plugin converts
to milliseconds before comparing with the thresholds.</p>
<p>FTL's <code>uptime</code> field is in <em>milliseconds</em>, not seconds. It
is divided by 1000 here, and exposed as <code>pihole_uptime_s</code>.</p>
<p>Only read-only endpoints are used, so an application password created with
<code>app_sudo = false</code> is sufficient and cannot change configuration.</p>
<p>Query statistics come from FTL memory, not the database, so the check works
unchanged when <code>dns.queryLogging</code> is disabled.</p>` as HtmlTemplateString,
};

const usageMessage = (): string =>
	`Usage: ${meta.usage.shell} (apiKey is the Pi-hole application password)`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Narrows a value that should be an array of objects.
 *
 * FTL's payload shape is trusted only as far as the HTTP status. A proxy that
 * answers 200 with an HTML page, or a field that is a string instead of an
 * array, must produce a clean check result rather than an exception escaping
 * the plugin.
 */
const toRecordArray = (value: unknown): Record<string, unknown>[] =>
	Array.isArray(value) ? value.filter(isRecord) : [];

const asNumber = (value: unknown, fallback: number): number =>
	typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const readNumberParam = (
	value: number | undefined,
	fallback: number,
): number =>
	value != null && Number.isFinite(Number(value)) ? Number(value) : fallback;

/**
 * Normalises a user-supplied base URL to an origin without a trailing slash.
 *
 * Pi-hole serves its API under /api, so any path the operator included (for a
 * reverse proxy prefix, for example) is preserved while a trailing slash is not
 * doubled up.
 */
export const normaliseBaseUrl = (raw: string): string | undefined => {
	try {
		const url = new URL(raw);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return undefined;
		}
		return url.toString().replace(/\/+$/, '');
	} catch {
		return undefined;
	}
};

export type ListEvaluation = {
	code: NagiosReturnCode;
	details: string[];
	failedCount: number;
};

export const evaluateLists = (lists: unknown): ListEvaluation => {
	const enabled = toRecordArray(lists)
		.filter((list) => list.enabled === true)
		.map((list) => list as unknown as PiholeListEntry);
	if (enabled.length === 0) {
		return {code: NagiosReturnCodes.OK, details: [], failedCount: 0};
	}

	const offenders = enabled.filter(
		(list) => list.status !== 1 && list.status !== 2,
	);
	let code: NagiosReturnCode = NagiosReturnCodes.OK;
	for (const list of offenders) {
		if (list.status === 4) {
			code = NagiosReturnCodes.CRITICAL;
		} else if (list.status === 3 && code !== NagiosReturnCodes.CRITICAL) {
			code = NagiosReturnCodes.WARNING;
		} else if (code === NagiosReturnCodes.OK) {
			code = NagiosReturnCodes.UNKNOWN;
		}
	}

	return {
		code,
		failedCount: offenders.length,
		details: offenders.map(
			(list) =>
				`list ${list.id} ${LIST_STATUS_LABELS[list.status] ?? `status ${list.status}`} (${list.address})`,
		),
	};
};

export type UpstreamEvaluation = {
	code: NagiosReturnCode;
	worstMs: number | undefined;
	worstName: string;
	details: string[];
};

/**
 * Grades upstream health from FTL's counters.
 *
 * FTL lists `blocklist` and `cache` as pseudo-upstreams with port -1; they carry
 * no timing information and must not be graded. When no real upstream appears at
 * all, nothing is reported: that is a local-only configuration, not a fault, and
 * FTL gives no explicit dead/alive flag to grade instead.
 */
export const evaluateUpstreams = (
	entries: unknown,
	warningMs: number,
	criticalMs: number,
): UpstreamEvaluation => {
	const real = toRecordArray(entries)
		.map((entry) => entry as unknown as PiholeUpstreamEntry)
		.filter((entry) => typeof entry.port === 'number' && entry.port > 0);
	if (real.length === 0) {
		return {
			code: NagiosReturnCodes.OK,
			worstMs: undefined,
			worstName: '',
			details: ['no upstream servers in use'],
		};
	}

	let worstMs = -1;
	let worstName = '';
	for (const entry of real) {
		// FTL reports average response time in seconds.
		const ms = asNumber(entry.statistics?.response, 0) * 1000;
		if (ms > worstMs) {
			worstMs = ms;
			worstName = entry.name || entry.ip;
		}
	}

	let code: NagiosReturnCode = NagiosReturnCodes.OK;
	if (worstMs > criticalMs) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (worstMs > warningMs) {
		code = NagiosReturnCodes.WARNING;
	}

	return {
		code,
		worstMs,
		worstName,
		details:
			code === NagiosReturnCodes.OK
				? []
				: [`slowest upstream ${worstName} ${worstMs.toFixed(0)}ms`],
	};
};

export type VersionEvaluation = {
	code: NagiosReturnCode;
	outdated: string[];
};

export const evaluateVersions = (payload: unknown): VersionEvaluation => {
	const version = isRecord(payload) ? payload.version : undefined;
	if (!isRecord(version)) {
		return {code: NagiosReturnCodes.OK, outdated: []};
	}

	const outdated: string[] = [];
	for (const component of ['core', 'web', 'ftl', 'docker']) {
		const entry = version[component] as PiholeVersionComponent | undefined;
		const local = entry?.local?.version ?? undefined;
		const remote = entry?.remote?.version ?? undefined;
		// No remote version means Pi-hole could not check upstream; that is not
		// evidence of drift, so it must not raise an alert.
		if (!local || !remote) {
			continue;
		}
		if (local !== remote) {
			outdated.push(`${component} ${local} (latest ${remote})`);
		}
	}

	return {
		code:
			outdated.length > 0 ? NagiosReturnCodes.WARNING : NagiosReturnCodes.OK,
		outdated,
	};
};

/**
 * Default transport on Node core modules.
 *
 * `https.request` with `rejectUnauthorized: false` is used rather than global
 * `fetch`: undici ignores a Node `https.Agent` for that purpose, so a strict
 * verification failure on Pi-hole's self-signed certificate would be
 * unavoidable. Pi-hole is very often reached over plain HTTP on the LAN, so both
 * transports are needed and `http` is the common case.
 */
export type PiholeRequestTarget = {
	hostname: string;
	port: number;
	path: string;
	isHttps: boolean;
};

/**
 * Resolves a URL into the parts `http.request` needs.
 *
 * Exported separately because the default-port rules are the kind of thing that
 * silently breaks a deployment (a Pi-hole behind a proxy on 443 versus 8443) and
 * a unit test cannot bind port 443 to prove them through a real socket.
 */
export const buildRequestTarget = (url: string): PiholeRequestTarget => {
	const target = new URL(url);
	const isHttps = target.protocol === 'https:';
	return {
		// `URL.hostname` keeps the brackets of an IPv6 literal, but the options
		// form of `http.request` passes them straight to getaddrinfo, which then
		// fails with ENOTFOUND. Only the URL-string form strips them.
		hostname: target.hostname.replace(/^\[(.*)\]$/, '$1'),
		port: Number(target.port) || (isHttps ? 443 : 80),
		path: `${target.pathname}${target.search}`,
		isHttps,
	};
};

export const piholeRequest: PiholeRequest = (url, options) =>
	new Promise((resolve, reject) => {
		const target = buildRequestTarget(url);
		const transport = target.isHttps
			? https
			: (http as unknown as typeof https);
		const headers: Record<string, string> = {...options.headers};
		if (options.body !== undefined) {
			headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
			headers['Content-Length'] = String(Buffer.byteLength(options.body));
		}

		const request = transport.request(
			{
				hostname: target.hostname,
				port: target.port,
				path: target.path,
				method: options.method ?? 'GET',
				headers,
				rejectUnauthorized: false,
			},
			(response) => {
				const chunks: Buffer[] = [];
				response.on('data', (chunk: Buffer) => chunks.push(chunk));
				response.on('end', () => {
					clearTimeout(deadline);
					const body = Buffer.concat(chunks).toString('utf8');
					let json: unknown = undefined;
					if (body.length > 0) {
						try {
							json = JSON.parse(body);
						} catch {
							json = undefined;
						}
					}
					/* istanbul ignore next -- the response callback only fires once
					 * headers have been parsed, so statusCode is always set; the
					 * fallback exists solely because the type allows undefined. */
					resolve({status: response.statusCode ?? 0, json});
				});
				response.on('error', (error) => {
					clearTimeout(deadline);
					reject(error);
				});
			},
		);

		// A hard deadline rather than the `timeout` request option, which is only
		// a socket *idle* timeout: every received chunk re-arms it, so a server
		// that trickles bytes keeps the request alive forever. A monitoring check
		// must never outrun its own deadline, so this timer bounds the whole
		// exchange including the body. It is armed synchronously and cleared on
		// every settling path, so it cannot keep the process alive.
		const deadline = setTimeout(() => {
			request.destroy(
				new Error(`request to ${url} timed out after ${options.timeoutMs}ms`),
			);
		}, options.timeoutMs);

		request.on('error', (error) => {
			clearTimeout(deadline);
			reject(error);
		});
		if (options.body !== undefined) {
			request.write(options.body);
		}
		request.end();
	});

type FetchOutcome<T> = {ok: true; data: T} | {ok: false; error: string};

const worstOf = (codes: NagiosReturnCode[]): NagiosReturnCode => {
	// Nagios severity is not monotonic in the numeric codes (UNKNOWN 3 is not
	// worse than CRITICAL 2), so rank explicitly.
	const rank: Record<NagiosReturnCode, number> = {0: 0, 1: 1, 3: 2, 2: 3};
	return codes.reduce<NagiosReturnCode>(
		(worst, code) => (rank[code] > rank[worst] ? code : worst),
		NagiosReturnCodes.OK,
	);
};

export const checkPihole = async (
	params: PiholeParams,
	request: PiholeRequest = piholeRequest,
): Promise<PluginReturn> => {
	const baseUrl = params.baseUrl ? normaliseBaseUrl(params.baseUrl) : undefined;
	if (!baseUrl || !params.apiKey) {
		return {message: usageMessage(), code: NagiosReturnCodes.UNKNOWN};
	}

	const warningUpstreamMs = readNumberParam(params.warningUpstreamMs, 150);
	const criticalUpstreamMs = readNumberParam(params.criticalUpstreamMs, 500);
	const warningUptimeSeconds = readNumberParam(
		params.warningUptimeSeconds,
		300,
	);
	// Node treats a socket timeout of 0 as "no timeout", so a mistyped
	// `timeoutMs=0` would silently remove the only safety net.
	const timeoutMs = Math.max(
		MIN_TIMEOUT_MS,
		readNumberParam(params.timeoutMs, DEFAULT_TIMEOUT_MS),
	);
	const skipVersionCheck = params.skipVersionCheck ?? false;

	if (criticalUpstreamMs < warningUpstreamMs) {
		return {
			message:
				'criticalUpstreamMs must be greater than or equal to warningUpstreamMs.',
			code: NagiosReturnCodes.UNKNOWN,
		};
	}

	const call = async <T>(
		path: string,
		options: {method?: string; body?: string; sid?: string},
	): Promise<FetchOutcome<T>> => {
		const headers: Record<string, string> = {};
		if (options.sid) {
			headers['X-FTL-SID'] = options.sid;
		}
		// Errors quote the full path so it can be pasted into curl unchanged.
		const url = `${baseUrl}/api${path}`;
		try {
			const response = await request(url, {
				method: options.method ?? 'GET',
				headers,
				body: options.body,
				timeoutMs,
			});
			if (response.status < 200 || response.status >= 300) {
				return {
					ok: false,
					error: `${url} returned HTTP ${response.status}`,
				};
			}
			// A 200 whose body is not an object means something other than FTL
			// answered (a proxy error page, a captive portal). Report it rather
			// than letting a later property access throw.
			if (!isRecord(response.json)) {
				return {
					ok: false,
					error: `${url} returned no JSON object (HTTP ${response.status})`,
				};
			}
			return {ok: true, data: response.json as T};
		} catch (error) {
			return {
				ok: false,
				error: `${url} failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	};

	// Pi-hole accepts the application password at the same endpoint as the login
	// password. GET requests then need only the session id header; the CSRF token
	// is required for state-changing calls, which this plugin never makes.
	const auth = await call<{session?: {valid?: boolean; sid?: string | null}}>(
		'/auth',
		{
			method: 'POST',
			// coerceParams turns an all-digit password into a Number, which would
			// be sent as a JSON number instead of the string FTL expects. Note
			// that a password longer than 15 digits cannot be recovered here: the
			// loader has already lost the precision. Pi-hole generates mixed-case
			// alphanumeric passwords, so this only bites a hand-written numeric
			// one.
			body: JSON.stringify({password: String(params.apiKey)}),
		},
	);
	// FTL answers a wrong password with 401 rather than with an invalid session,
	// so that status has to be reported as a credential problem: "unreachable"
	// would send the operator to check the network instead of the password.
	if (!auth.ok) {
		const rejected = /\breturned HTTP 40[13]$/.test(auth.error);
		return {
			message: rejected
				? `CRITICAL: Pi-hole API authentication failed for ${baseUrl} :: application password rejected`
				: `CRITICAL: Pi-hole API unreachable at ${baseUrl} :: ${auth.error}`,
			code: NagiosReturnCodes.CRITICAL,
		};
	}
	const sid = auth.data.session?.sid;
	if (!auth.data.session?.valid || !sid) {
		return {
			message: `CRITICAL: Pi-hole API authentication failed for ${baseUrl} :: application password rejected`,
			code: NagiosReturnCodes.CRITICAL,
		};
	}

	// FTL caps concurrent API sessions (webserver.api.max_sessions, default 16)
	// and a session lives for 30 minutes. Without an explicit logout every check
	// leaves a seat occupied, so a handful of monitored Pi-holes checked every few
	// minutes eventually exhausts the pool and FTL starts answering
	// `api_seats_exceeded`. Release the session on every exit path, including the
	// early returns and any unexpected throw.
	try {
		const [blocking, lists, ftl, upstreams, summary, version, messageCount] =
			await Promise.all([
				call<{blocking?: string}>('/dns/blocking', {sid}),
				call<{lists?: PiholeListEntry[]}>('/lists', {sid}),
				call<{ftl?: Record<string, unknown>}>('/info/ftl', {sid}),
				call<{upstreams?: PiholeUpstreamEntry[]}>('/stats/upstreams', {sid}),
				call<{queries?: Record<string, unknown>}>('/stats/summary', {sid}),
				call<unknown>('/info/version', {sid}),
				call<{count?: number}>('/info/messages/count', {sid}),
			]);

		// Endpoints that carry a check's verdict. A failure here means the check
		// itself could not be made, which is CRITICAL rather than a silent pass.
		// The explicit `||` guard is what narrows each outcome to its success branch
		// below; every failure is still reported together.
		const failures: string[] = [];
		for (const outcome of [blocking, lists, ftl, upstreams, summary]) {
			if (!outcome.ok) {
				failures.push(outcome.error);
			}
		}
		if (!blocking.ok || !lists.ok || !ftl.ok || !upstreams.ok || !summary.ok) {
			return {
				message: `CRITICAL: Pi-hole API incomplete at ${baseUrl} :: ${failures.join('; ')}`,
				code: NagiosReturnCodes.CRITICAL,
			};
		}

		const problems: string[] = [];
		const codes: NagiosReturnCode[] = [];

		if (blocking.data.blocking !== 'enabled') {
			codes.push(NagiosReturnCodes.CRITICAL);
			problems.push(`DNS blocking ${blocking.data.blocking ?? 'unknown'}`);
		}

		const listResult = evaluateLists(lists.data.lists ?? []);
		if (listResult.code !== NagiosReturnCodes.OK) {
			codes.push(listResult.code);
			problems.push(listResult.details.join('; '));
		}

		const ftlBlock = isRecord(ftl.data.ftl) ? ftl.data.ftl : {};
		const ftlDatabase = isRecord(ftlBlock.database) ? ftlBlock.database : {};
		// `undefined` (field absent) must stay distinct from 0: a missing field is
		// unknown, while 0 is a real empty database and is CRITICAL.
		const gravityCount =
			typeof ftlDatabase.gravity === 'number' ? ftlDatabase.gravity : undefined;
		if (gravityCount === 0) {
			codes.push(NagiosReturnCodes.CRITICAL);
			problems.push('gravity database is empty');
		}

		// FTL reports uptime in milliseconds.
		const uptimeSeconds = asNumber(ftlBlock.uptime, 0) / 1000;
		if (uptimeSeconds < warningUptimeSeconds) {
			codes.push(NagiosReturnCodes.WARNING);
			problems.push(
				`FTL uptime ${uptimeSeconds.toFixed(0)}s below ${warningUptimeSeconds}s`,
			);
		}

		const upstreamResult = evaluateUpstreams(
			upstreams.data.upstreams ?? [],
			warningUpstreamMs,
			criticalUpstreamMs,
		);
		if (upstreamResult.code !== NagiosReturnCodes.OK) {
			codes.push(upstreamResult.code);
			problems.push(upstreamResult.details.join('; '));
		}

		if (!skipVersionCheck) {
			const versionResult = evaluateVersions(version.ok ? version.data : {});
			if (versionResult.code !== NagiosReturnCodes.OK) {
				codes.push(versionResult.code);
				problems.push(`update available: ${versionResult.outdated.join(', ')}`);
			}
		}

		// Only fetch the message bodies when there is something to report.
		if (messageCount.ok && asNumber(messageCount.data.count, 0) > 0) {
			const count = asNumber(messageCount.data.count, 0);
			const messages = await call<{
				messages?: {type?: string; plain?: string}[];
			}>('/info/messages', {sid});
			const texts = messages.ok
				? toRecordArray(messages.data.messages)
						.map((message) =>
							`${typeof message.type === 'string' ? message.type : 'MESSAGE'}: ${
								typeof message.plain === 'string' ? message.plain : ''
							}`.trim(),
						)
						.filter((text) => text.length > 0)
				: [];
			// The count alone is enough to raise the alert, so a body that is empty
			// or unreadable must not produce a message with nothing in it.
			codes.push(NagiosReturnCodes.WARNING);
			problems.push(
				texts.length > 0
					? texts.join('; ')
					: `${count} message(s), text unavailable`,
			);
		}

		const queries = isRecord(summary.data.queries) ? summary.data.queries : {};
		const totalQueries = asNumber(queries.total, 0);
		const blockedQueries = asNumber(queries.blocked, 0);
		const percentBlocked = asNumber(queries.percent_blocked, 0);
		const clients = isRecord(ftlBlock.clients) ? ftlBlock.clients : {};

		const performanceData: NagiosPerformanceData[] = [
			{label: 'pihole_queries', value: totalQueries, uom: 'c'},
			{label: 'pihole_blocked', value: blockedQueries, uom: 'c'},
			{
				label: 'pihole_blocked_pct',
				value: Number(percentBlocked.toFixed(2)),
				uom: '%',
			},
			{
				label: 'pihole_gravity',
				value: gravityCount ?? 'U',
				uom: '',
			},
			{
				label: 'pihole_upstream_ms',
				value:
					upstreamResult.worstMs === undefined
						? 'U'
						: Number(upstreamResult.worstMs.toFixed(0)),
				uom: 'ms',
				warn: String(warningUpstreamMs),
				crit: String(criticalUpstreamMs),
			},
			{
				label: 'pihole_uptime_s',
				value: Number(uptimeSeconds.toFixed(0)),
				uom: 's',
				// `N:` alerts below N. A bare `N` would alert above N, which is the
				// opposite of this check and would fire on a healthy long-running FTL.
				warn: `${warningUptimeSeconds}:`,
			},
			{label: 'pihole_clients', value: asNumber(clients.active, 0), uom: ''},
		];

		const status = worstOf(codes);
		const listCount = Array.isArray(lists.data.lists)
			? lists.data.lists.length
			: 0;
		const scope = `${listCount} list(s), gravity ${gravityCount ?? 'unknown'}`;
		if (status === NagiosReturnCodes.OK) {
			// A resolver-only box has no upstreams to grade; say so rather than
			// leaving the reader to wonder why no upstream figure was reported.
			const note =
				upstreamResult.worstMs === undefined
					? ', no upstream servers in use'
					: '';
			return {
				message: `OK: Pi-hole healthy at ${baseUrl} :: blocking enabled, ${scope}${note}`,
				code: status,
				performanceData,
			};
		}

		const label =
			status === NagiosReturnCodes.CRITICAL
				? 'CRITICAL'
				: status === NagiosReturnCodes.WARNING
					? 'WARNING'
					: 'UNKNOWN';
		return {
			message: `${label}: Pi-hole problem at ${baseUrl} :: ${problems.join(' | ')} (${scope})`,
			code: status,
			performanceData,
		};
	} finally {
		// `call` never rejects (it folds transport errors into its result), so a
		// failed logout cannot mask the check result. 404 simply means FTL has
		// already dropped the session.
		await call('/auth', {method: 'DELETE', sid});
	}
};
