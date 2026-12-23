import net from 'net';
import tls from 'tls';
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

export type TlsParams = {
	host?: string | number | boolean;
	port?: string | number | boolean;
	warn?: string | number | boolean;
	crit?: string | number | boolean;
	timeoutMs?: string | number | boolean;
	verify?: string | number | boolean;
};

export type TlsCertificate = {
	validTo: string;
	subject?: string;
	issuer?: string;
	authorized: boolean;
	authorizationError?: string;
};

export type TlsConnect = (options: tls.ConnectionOptions) => tls.TLSSocket;

type TlsConfig = {
	host: string;
	port: number;
	warn: number;
	crit: number;
	timeoutMs: number;
	verify: boolean;
};

export const meta: PluginMeta = {
	usage: {
		http: '/plugins/check-tls-certificate?host=<hostname-or-ip>&port=<port>&warn=<days>&crit=<days>&timeoutMs=<milliseconds>&verify=<true|false>',
		shell:
			'./check_nest.sh check-tls-certificate host=<hostname-or-ip> [port=443] [warn=30] [crit=7] [timeoutMs=10000] [verify=true]',
	},
	help: `<h1>check-tls-certificate</h1>
<p>Connects to a TLS endpoint and reports the leaf certificate's expiration.
The connection is bounded by <code>timeoutMs</code>; no HTTP request is sent.</p>

<h2>Parameters</h2>
<table>
  <thead><tr><th>Name</th><th>Type</th><th>Default</th><th>Description</th></tr></thead>
  <tbody>
    <tr><td><code>host</code></td><td>text</td><td>required</td><td>DNS hostname, IPv4 address, or IPv6 address</td></tr>
    <tr><td><code>port</code></td><td>number</td><td>443</td><td>TLS port</td></tr>
    <tr><td><code>warn</code></td><td>number</td><td>30</td><td>WARNING when this many days or fewer remain</td></tr>
    <tr><td><code>crit</code></td><td>number</td><td>7</td><td>CRITICAL when this many days or fewer remain, or the certificate is expired</td></tr>
    <tr><td><code>timeoutMs</code></td><td>number</td><td>10000</td><td>Connection timeout in milliseconds (1000–60000)</td></tr>
    <tr><td><code>verify</code></td><td>boolean</td><td>true</td><td>Also report untrusted issuers and hostname mismatches as WARNING</td></tr>
  </tbody>
</table>

<h2>Return codes</h2>
<ul>
  <li><strong>OK</strong> – Certificate is valid and has more than <code>warn</code> days remaining</li>
  <li><strong>WARNING</strong> – Expiry threshold reached, or certificate validation failed</li>
  <li><strong>CRITICAL</strong> – Certificate is expired or the critical expiry threshold is reached</li>
  <li><strong>UNKNOWN</strong> – Connection failed, no certificate was provided, the expiry date is invalid, or parameters are invalid</li>
</ul>

<h2>Certificate validation</h2>
<p>The plugin deliberately connects with certificate verification disabled so it
can inspect self-signed certificates and expired certificates. With
<code>verify=true</code> (the default), Node's authorization result is still
reported: an untrusted issuer or hostname mismatch produces WARNING unless the
certificate is already CRITICAL for expiry. Set <code>verify=false</code> for an
expiry-only check.</p>

<p>Days remaining are rounded up to the next whole day. Performance data uses
<code>tls_days_remaining</code> with lower-bound Nagios thresholds and
<code>tls_expiry_unix</code> with the certificate's Unix expiry timestamp.</p>

<h2>Examples</h2>
<pre><code>GET /plugins/check-tls-certificate?host=example.com&amp;warn=30&amp;crit=7</code></pre>
<pre><code>GET /plugins/check-tls-certificate?host=localhost&amp;port=5000&amp;verify=false</code></pre>
<pre><code>./check_nest.sh check-tls-certificate host=example.com warn=30 crit=7</code></pre>` as HtmlTemplateString,
	params: [
		{
			name: 'host',
			label: 'TLS host',
			type: 'text',
			required: true,
			description: 'DNS hostname, IPv4 address, or IPv6 address.',
		},
		{
			name: 'port',
			label: 'TLS port',
			type: 'number',
			default: '443',
			description: 'TLS port.',
		},
		{
			name: 'warn',
			label: 'Warning (days)',
			type: 'number',
			default: '30',
			description: 'WARNING when this many days or fewer remain.',
		},
		{
			name: 'crit',
			label: 'Critical (days)',
			type: 'number',
			default: '7',
			description: 'CRITICAL when this many days or fewer remain.',
		},
		{
			name: 'timeoutMs',
			label: 'Timeout (ms)',
			type: 'number',
			default: '10000',
			description: 'Connection timeout in milliseconds.',
		},
		{
			name: 'verify',
			label: 'Validate certificate',
			type: 'boolean',
			default: 'true',
			description: 'Report untrusted issuers and hostname mismatches.',
		},
	],
};

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PORT = 443;
const DEFAULT_WARN_DAYS = 30;
const DEFAULT_CRIT_DAYS = 7;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_DAYS = 3650;

const errorText = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === 'string') {
		return error;
	}
	return 'unknown error';
};

const asError = (error: unknown): Error =>
	error instanceof Error ? error : new Error(errorText(error));

const unknownResult = (message: string): PluginReturn => ({
	message: `UNKNOWN: ${message}`,
	code: NagiosReturnCodes.UNKNOWN,
	performanceData: [],
});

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

const parseHost = (value: unknown): string => {
	const raw = scalarText(value);
	if (!raw) {
		throw new Error('host is required');
	}
	const host =
		raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
	if (
		host.length === 0 ||
		/[\s/?#@]/.test(host) ||
		host.includes('[') ||
		host.includes(']')
	) {
		throw new Error('host must be a hostname or IP address, not a URL');
	}
	if (net.isIP(host) === 0 && !/^[a-zA-Z0-9._-]+$/.test(host)) {
		throw new Error('host must be a valid hostname or IP address');
	}
	return host;
};

const parseNumber = (
	value: unknown,
	defaultValue: number,
	name: string,
	min: number,
	max: number,
	integer = false,
): number => {
	const text = scalarText(value);
	if (text === undefined || text === '') {
		return defaultValue;
	}
	const parsed = Number(text);
	if (
		!Number.isFinite(parsed) ||
		parsed < min ||
		parsed > max ||
		(integer && !Number.isInteger(parsed))
	) {
		throw new Error(
			`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`,
		);
	}
	return parsed;
};

const parseBoolean = (value: unknown, defaultValue: boolean): boolean => {
	const text = scalarText(value);
	if (text === undefined || text === '') {
		return defaultValue;
	}
	if (typeof value === 'boolean') {
		return value;
	}
	const normalized = text.toLowerCase();
	if (['true', 'yes', '1'].includes(normalized)) {
		return true;
	}
	if (['false', 'no', '0'].includes(normalized)) {
		return false;
	}
	throw new Error('verify must be true or false');
};

const parseConfig = (params: TlsParams): TlsConfig => {
	const host = parseHost(params?.host);
	const port = parseNumber(params?.port, DEFAULT_PORT, 'port', 1, 65535, true);
	const warn = parseNumber(
		params?.warn,
		DEFAULT_WARN_DAYS,
		'warn',
		0,
		MAX_DAYS,
	);
	const crit = parseNumber(
		params?.crit,
		DEFAULT_CRIT_DAYS,
		'crit',
		0,
		MAX_DAYS,
	);
	if (crit > warn) {
		throw new Error(`crit (${crit}) must not be above warn (${warn})`);
	}
	const timeoutMs = parseNumber(
		params?.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		'timeoutMs',
		MIN_TIMEOUT_MS,
		MAX_TIMEOUT_MS,
		true,
	);
	return {
		host,
		port,
		warn,
		crit,
		timeoutMs,
		verify: parseBoolean(params?.verify, true),
	};
};

const certificateName = (value: unknown): string | undefined => {
	if (typeof value === 'string' && value.trim().length > 0) {
		return value;
	}
	if (typeof value === 'object' && value !== null) {
		const commonName = (value as Record<string, unknown>)['CN'];
		if (typeof commonName === 'string' && commonName.length > 0) {
			return commonName;
		}
	}
	return undefined;
};

const readCertificate = (
	config: TlsConfig,
	connect: TlsConnect,
): Promise<TlsCertificate> =>
	new Promise((resolve, reject) => {
		let settled = false;
		const socket = connect({
			host: config.host,
			port: config.port,
			servername: net.isIP(config.host) === 0 ? config.host : undefined,
			// Expiry inspection must also work for self-signed and expired certs.
			rejectUnauthorized: false,
		});

		const finish = (
			result: {error: Error} | {certificate: TlsCertificate},
		): void => {
			if (settled) {
				return;
			}
			settled = true;
			socket.destroy();
			if ('error' in result) {
				reject(result.error);
			} else {
				resolve(result.certificate);
			}
		};

		socket.setTimeout(config.timeoutMs);
		socket.once('secureConnect', () => {
			try {
				const peer = socket.getPeerCertificate();
				if (
					!peer ||
					typeof peer.valid_to !== 'string' ||
					peer.valid_to.length === 0
				) {
					finish({error: new Error('server did not provide a certificate')});
					return;
				}
				const authorizationError =
					typeof socket.authorizationError === 'string'
						? socket.authorizationError
						: undefined;
				finish({
					certificate: {
						validTo: peer.valid_to,
						subject: certificateName(peer.subject),
						issuer: certificateName(peer.issuer),
						authorized: socket.authorized !== false,
						authorizationError,
					},
				});
			} catch (error) {
				finish({error: asError(error)});
			}
		});
		socket.once('error', (error: unknown) => finish({error: asError(error)}));
		socket.once('close', () =>
			finish({
				error: new Error('TLS connection closed before certificate was read'),
			}),
		);
		socket.once('timeout', () =>
			finish({
				error: new Error(
					`TLS connection timed out after ${config.timeoutMs}ms`,
				),
			}),
		);
	});

const statusText = (code: NagiosReturnCode): string => {
	if (code === NagiosReturnCodes.CRITICAL) {
		return 'CRITICAL';
	}
	if (code === NagiosReturnCodes.WARNING) {
		return 'WARNING';
	}
	return 'OK';
};

export const calculateDaysRemaining = (expiry: Date, now: Date): number =>
	Math.ceil((expiry.getTime() - now.getTime()) / DAY_MS);

export const checkTlsCertificate = async (
	params: TlsParams,
	connect: TlsConnect = (options) => tls.connect(options),
	now: () => Date = () => new Date(),
): Promise<PluginReturn> => {
	let config: TlsConfig;
	try {
		config = parseConfig(params);
	} catch (error) {
		return unknownResult(errorText(error));
	}

	let certificate: TlsCertificate;
	try {
		certificate = await readCertificate(config, connect);
	} catch (error) {
		return unknownResult(
			`cannot read TLS certificate from ${config.host}:${config.port} - ${errorText(error)}`,
		);
	}

	const expiry = new Date(certificate.validTo);
	const current = now();
	if (Number.isNaN(expiry.getTime()) || Number.isNaN(current.getTime())) {
		return unknownResult(
			`invalid certificate expiry date: ${certificate.validTo}`,
		);
	}

	const expiryMs = expiry.getTime();
	const nowMs = current.getTime();
	const daysRemaining = calculateDaysRemaining(expiry, current);
	const expired = expiryMs <= nowMs;
	const validationFailed = config.verify && !certificate.authorized;
	let code: NagiosReturnCode = NagiosReturnCodes.OK;
	if (expired || daysRemaining <= config.crit) {
		code = NagiosReturnCodes.CRITICAL;
	} else if (daysRemaining <= config.warn || validationFailed) {
		code = NagiosReturnCodes.WARNING;
	}

	const expiryDescription = expired
		? `expired ${expiry.toISOString()}`
		: `expires ${expiry.toISOString()} (${daysRemaining} days remaining)`;
	const details = [
		certificate.subject ? `subject=${certificate.subject}` : undefined,
		certificate.issuer ? `issuer=${certificate.issuer}` : undefined,
		validationFailed
			? `validation=${certificate.authorizationError ?? 'failed'}`
			: undefined,
	]
		.filter((detail): detail is string => detail !== undefined)
		.join('; ');
	const performanceData: NagiosPerformanceData[] = [
		{
			label: 'tls_days_remaining',
			value: daysRemaining,
			uom: 'd',
			warn: `${config.warn}:`,
			crit: `${config.crit}:`,
		},
		{
			label: 'tls_expiry_unix',
			value: Math.floor(expiryMs / 1000),
			uom: 's',
		},
	];

	return {
		message: `${statusText(code)}: ${config.host}:${config.port} certificate ${expiryDescription}${details ? `; ${details}` : ''}`,
		code,
		performanceData,
	};
};
