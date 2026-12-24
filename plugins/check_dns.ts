import dns from 'dns';
import {performance} from 'perf_hooks';
import type {NagiosPerformanceData} from '../src/types/nagios';
import {NagiosReturnCodes} from '../src/types/nagios';
import type {
	HtmlTemplateString,
	PluginMeta,
	PluginReturn,
} from '../src/types/plugin';

export type DnsParams = {
	host?: string | number | boolean;
	type?: string | number | boolean;
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	timeoutMs?: string | number | boolean;
};

export type DnsResolver = (
	hostname: string,
	recordType: string,
) => Promise<unknown>;

type DnsConfig = {
	host: string;
	recordType: string;
	warn: number;
	crit: number;
	timeoutMs: number;
};

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-dns?host=<hostname>&type=<record-type>&warn=<ms>&crit=<ms>&timeoutMs=<milliseconds>',
		shell:
			'./check_nest.sh check-dns host=<hostname> [type=A] [warn=100] [crit=500] [timeoutMs=5000]',
	},
	help: `<h1>check-dns</h1>
<p>Resolves a hostname through the system DNS resolver and reports the response
time and returned records. This uses DNS directly, not <code>getaddrinfo</code>,
so it can check record types other than A and AAAA.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>host</code></td><td>text</td><td>required</td><td>Hostname to resolve</td></tr>
    <tr><td><code>type</code></td><td>text</td><td>A</td><td>DNS record type: A, AAAA, ANY, CAA, CNAME, MX, NAPTR, NS, PTR, SOA, SRV, TLSA, or TXT</td></tr>
    <tr><td><code>warn</code></td><td>number</td><td>100</td><td>WARNING when response time is at or above this many milliseconds</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>500</td><td>CRITICAL when response time is at or above this many milliseconds</td></tr>
    <tr><td><code>timeoutMs</code></td><td>number</td><td>5000</td><td>Lookup timeout in milliseconds (100–60000)</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – At least one record was returned and response time is below <code>warn</code></li>
  <li><strong>WARNING</strong> – Response time is at or above <code>warn</code></li>
  <li><strong>CRITICAL</strong> – Response time is at or above <code>crit</code></li>
  <li><strong>UNKNOWN</strong> – Resolution failed, timed out, returned no records, or parameters are invalid</li>
</ul>

<p>The message includes up to 20 returned records. Performance data contains
<code>dns_response_ms</code> and <code>dns_records</code>. A timeout does not
cancel the underlying operating-system resolver request, but the check returns
as soon as the timeout expires.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-dns?host=example.com&amp;type=A</code></pre>
<pre><code>GET /plugins/check-dns?host=example.com&amp;type=MX&amp;warn=200&amp;crit=1000</code></pre>
<pre><code>./check_nest.sh check-dns host=example.com type=TXT</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'host',
			label: 'Hostname',
			type: 'text',
			required: true,
			description: 'Hostname to resolve.',
		},
		{
			name: 'type',
			label: 'Record type',
			type: 'text',
			default: 'A',
			description:
				'A, AAAA, ANY, CAA, CNAME, MX, NAPTR, NS, PTR, SOA, SRV, TLSA, or TXT.',
		},
		{
			name: 'warn',
			label: 'Warning (ms)',
			type: 'number',
			default: '100',
			description: 'WARNING when response time reaches this value.',
		},
		{
			name: 'crit',
			label: 'Critical (ms)',
			type: 'number',
			default: '500',
			description: 'CRITICAL when response time reaches this value.',
		},
		{
			name: 'timeoutMs',
			label: 'Timeout (ms)',
			type: 'number',
			default: '5000',
			description: 'Maximum time to wait for a DNS response.',
		},
	],
};

const RECORD_TYPES = new Set([
	'A',
	'AAAA',
	'ANY',
	'CAA',
	'CNAME',
	'MX',
	'NAPTR',
	'NS',
	'PTR',
	'SOA',
	'SRV',
	'TLSA',
	'TXT',
]);
const MAX_RECORDS_IN_MESSAGE = 20;
const DEFAULT_WARN_MS = 100;
const DEFAULT_CRIT_MS = 500;
const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;

const systemResolver: DnsResolver = (hostname, recordType) =>
	dns.promises.resolve(hostname, recordType);

const scalarText = (value: unknown): string | undefined => {
	if (
		typeof value !== 'string' &&
		typeof value !== 'number' &&
		typeof value !== 'boolean'
	) {
		return undefined;
	}
	return String(value).trim();
};

const errorText = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === 'string') {
		return error;
	}
	if (typeof error === 'object' && error !== null) {
		const candidate = error as {code?: unknown; message?: unknown};
		if (typeof candidate.code === 'string') {
			return candidate.code;
		}
		if (typeof candidate.message === 'string') {
			return candidate.message;
		}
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
	min: number,
	max: number,
	errors: string[],
): number => {
	if (value === undefined || String(value).trim() === '') {
		return defaultValue;
	}
	const parsed = Number(String(value).trim());
	if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
		errors.push(`${name} must be a number between ${min} and ${max}`);
		return defaultValue;
	}
	return parsed;
};

const parseConfig = (params: DnsParams): DnsConfig | string => {
	const errors: string[] = [];
	const host = scalarText(params.host);
	if (!host) {
		errors.push('host is required');
	} else if (
		host.split('').some((character) => {
			const code = character.charCodeAt(0);
			return code <= 0x20 || code === 0x7f;
		})
	) {
		errors.push('host must not contain whitespace or control characters');
	}

	const recordType = (scalarText(params.type) ?? 'A').toUpperCase();
	if (!RECORD_TYPES.has(recordType)) {
		errors.push(`type must be one of ${[...RECORD_TYPES].join(', ')}`);
	}
	const warn = parseNumber(
		params.warn,
		DEFAULT_WARN_MS,
		'warn',
		0,
		MAX_TIMEOUT_MS,
		errors,
	);
	const crit = parseNumber(
		params.crit,
		DEFAULT_CRIT_MS,
		'crit',
		0,
		MAX_TIMEOUT_MS,
		errors,
	);
	const timeoutMs = parseNumber(
		params.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		'timeoutMs',
		MIN_TIMEOUT_MS,
		MAX_TIMEOUT_MS,
		errors,
	);
	if (crit < warn) {
		errors.push(`crit (${crit}) must not be below warn (${warn})`);
	}
	if (errors.length > 0) {
		return errors.join('; ');
	}
	return {host: host as string, recordType, warn, crit, timeoutMs};
};

/** Format the different record shapes returned by Node's DNS resolver. */
export const formatDnsRecords = (records: readonly unknown[]): string[] => {
	const formatted = records.map((record) => {
		if (typeof record === 'string') {
			return record;
		}
		if (Array.isArray(record)) {
			return record.map((part) => String(part)).join(' ');
		}
		if (typeof record === 'object' && record !== null) {
			try {
				return JSON.stringify(record) ?? Object.prototype.toString.call(record);
			} catch {
				return Object.prototype.toString.call(record);
			}
		}
		return String(record);
	});
	if (formatted.length > MAX_RECORDS_IN_MESSAGE) {
		return [...formatted.slice(0, MAX_RECORDS_IN_MESSAGE), '...'];
	}
	return formatted;
};

const resolveWithTimeout = async (
	resolver: DnsResolver,
	config: DnsConfig,
): Promise<{records?: unknown; error?: string}> => {
	let timer: NodeJS.Timeout | undefined;
	try {
		const records = await Promise.race([
			resolver(config.host, config.recordType),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(
						new Error(`DNS lookup timed out after ${config.timeoutMs} ms`),
					);
				}, config.timeoutMs);
			}),
		]);
		return {records};
	} catch (error) {
		return {error: errorText(error)};
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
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

export const checkDns = async (
	params: DnsParams,
	resolver: DnsResolver = systemResolver,
	now: () => number = () => performance.now(),
): Promise<PluginReturn> => {
	const config = parseConfig(params);
	if (typeof config === 'string') {
		return unknownResult(config);
	}

	const startedAt = now();
	const outcome = await resolveWithTimeout(resolver, config);
	const responseMs = Math.max(0, Math.round(now() - startedAt));
	if (outcome.error !== undefined) {
		return unknownResult(
			`DNS lookup failed for ${config.host} (${config.recordType}) - ${outcome.error}`,
		);
	}

	const records = Array.isArray(outcome.records)
		? outcome.records
		: outcome.records === undefined || outcome.records === null
			? []
			: [outcome.records];
	if (records.length === 0) {
		return unknownResult(
			`DNS lookup for ${config.host} (${config.recordType}) returned no records`,
		);
	}

	const code: 0 | 1 | 2 =
		responseMs >= config.crit ? 2 : responseMs >= config.warn ? 1 : 0;
	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'dns_response_ms',
			value: responseMs,
			uom: 'ms',
			warn: String(config.warn),
			crit: String(config.crit),
		},
		{label: 'dns_records', value: records.length, uom: ''},
	];
	const formatted = formatDnsRecords(records);
	return {
		message: `${statusText(code)}: ${config.host} ${config.recordType} ${records.length} record(s) in ${responseMs} ms: ${formatted.join(', ')}`,
		code,
		performanceData,
	};
};
