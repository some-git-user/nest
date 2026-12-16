import {execFile} from 'child_process';
import {
	checkNtp,
	meta,
	parseChronycLeapStatus,
	parseChronycTracking,
	parseTimedatectl,
} from './check_ntp';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

type Reply = {
	stdout?: string;
	stderr?: string;
	/** Failure shape: 'message' = Error without stderr, 'bare' = neither. */
	fail?: 'message' | 'bare';
};

/** Commands that were actually run, in order. */
const commandsRun = (): string[] =>
	execFileMock.mock.calls.map((call: unknown[]) => call[0] as string);

/** Answer execFile calls keyed on the command name. */
const setReplies = (replies: Record<string, Reply>): void => {
	execFileMock.mockImplementation(
		(
			cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			const entry = replies[cmd];
			if (!entry) {
				cb(
					Object.assign(new Error(`${cmd} not found`), {
						stderr: `execFile: ${cmd}: command not found`,
					}),
					{stdout: '', stderr: `${cmd}: command not found`},
				);
				return;
			}
			if (entry.fail === 'bare') {
				cb({} as unknown as Error, {stdout: '', stderr: ''});
				return;
			}
			if (entry.fail === 'message') {
				cb(new Error(`${cmd}: command not found`), {stdout: '', stderr: ''});
				return;
			}
			if (entry.stderr) {
				cb(Object.assign(new Error('failed'), {stderr: entry.stderr}), {
					stdout: entry.stdout ?? '',
					stderr: entry.stderr,
				});
				return;
			}
			cb(null, {stdout: entry.stdout ?? '', stderr: ''});
		},
	);
};

const TRACKING_OK = `Reference ID    : 2F1502A9 (ntp.example.com)
Stratum         : 3
Ref time (UTC)  : Fri Oct 10 21:03:12 2025
System time     : 0.000123456 seconds slow of NTP server
Last offset     : -0.000045000 seconds
RMS offset      : 0.000200000 seconds
Frequency       : 12.345 ppm slow
Residual freq   : +0.001 ppm
Skew            : 0.100 ppm
Root delay      : 0.014500000 seconds
Root dispersion : 0.002300000 seconds
Update interval : 64.5 seconds
Leap status     : Normal
`;

/** Real chronyc output on a host with no usable source. */
const TRACKING_UNSYNCED = `Reference ID    : 00000000 ()
Stratum         : 0
Ref time (UTC)  : Thu Jan 01 00:00:00 1970
System time     : 0.000000000 seconds fast of NTP server
Last offset     : +0.000000000 seconds
RMS offset      : 0.000000000 seconds
Frequency       : 0.000 ppm slow
Residual freq   : +0.000 ppm
Skew            : 0.000 ppm
Root delay      : 1.000000000 seconds
Root dispersion : 1.000000000 seconds
Update interval : 0.0 seconds
Leap status     : Not synchronised
`;

describe('check_ntp', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-ntp');
		expect(meta.usage.shell).toContain('./check_nest.sh check-ntp');
	});

	test('parses the chrony system-time offset', () => {
		expect(parseChronycTracking(TRACKING_OK)).toBeCloseTo(0.000123456, 9);
	});

	test('parses a negative Last offset when System time is absent', () => {
		expect(parseChronycTracking('Last offset     : -1.500 seconds')).toBe(-1.5);
	});

	test('returns null when no offset line exists', () => {
		expect(parseChronycTracking('Reference ID : 0')).toBeNull();
	});

	test('parses timedatectl yes/no', () => {
		expect(parseTimedatectl('NTPSynchronized=yes')).toBe(true);
		expect(parseTimedatectl('NTP=yes\nNTPSynchronized=no')).toBe(false);
		expect(parseTimedatectl('Timezone=UTC')).toBeNull();
	});

	test('OK when chrony reports a small offset', async () => {
		setReplies({chronyc: {stdout: TRACKING_OK}});
		const result = await checkNtp({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('chronyc');
	});

	test('WARNING when the offset reaches warn', async () => {
		setReplies({chronyc: {stdout: 'System time : 2.0 seconds fast'}});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(1);
	});

	test('CRITICAL when the offset reaches crit', async () => {
		setReplies({chronyc: {stdout: 'System time : 9.0 seconds slow'}});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(2);
	});

	test('a negative offset is compared on absolute value', async () => {
		setReplies({chronyc: {stdout: 'System time : -9.0 seconds slow'}});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(2);
	});

	test('falls back to timedatectl when chrony is absent', async () => {
		setReplies({timedatectl: {stdout: 'NTPSynchronized=yes'}});
		const result = await checkNtp({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('timedatectl');
		expect(result.message).toContain('no offset reported');
	});

	test('CRITICAL when the clock is not synchronised', async () => {
		setReplies({timedatectl: {stdout: 'NTPSynchronized=no'}});
		expect((await checkNtp({})).code).toBe(2);
	});

	test('UNKNOWN when neither tool exists', async () => {
		setReplies({});
		const result = await checkNtp({});
		expect(result.code).toBe(3);
	});

	test('UNKNOWN on an invalid source', async () => {
		expect((await checkNtp({source: 'ntpdate'})).code).toBe(3);
	});

	test('source=chronyc does not silently fall back', async () => {
		setReplies({timedatectl: {stdout: 'NTPSynchronized=yes'}});
		const result = await checkNtp({source: 'chronyc'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('chronyc failed');
	});

	test('parses the chrony leap status', () => {
		expect(parseChronycLeapStatus(TRACKING_OK)).toBe(true);
		expect(parseChronycLeapStatus(TRACKING_UNSYNCED)).toBe(false);
	});

	test('accepts the American spelling of the leap status', () => {
		expect(parseChronycLeapStatus('Leap status : Not synchronized')).toBe(
			false,
		);
	});

	test('leap status is null when absent or unrecognised', () => {
		expect(parseChronycLeapStatus('Stratum : 3')).toBeNull();
		expect(parseChronycLeapStatus('Leap status : Time Error')).toBeNull();
	});

	test('synchronisation comes from the leap status, not from an offset', async () => {
		// chrony prints a System time line even when it has no usable source,
		// so a near-zero offset must not be reported as OK.
		setReplies({chronyc: {stdout: TRACKING_UNSYNCED}});
		const result = await checkNtp({warn: 1, crit: 5});
		expect(result.code).toBe(2);
		expect(result.message).toContain('CRITICAL:');
		expect(
			result.performanceData?.find((p) => p.label === 'ntp_synchronized')
				?.value,
		).toBe(0);
	});

	test('an unsynchronised clock with no offset line says so', async () => {
		setReplies({chronyc: {stdout: 'Leap status     : Not synchronised'}});
		const result = await checkNtp({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('not synchronised [chronyc]');
	});

	test('a large offset still wins over a Normal leap status', async () => {
		setReplies({
			chronyc: {
				stdout:
					'System time : 6.5 seconds fast of NTP server\nLeap status     : Normal',
			},
		});
		const result = await checkNtp({warn: 1, crit: 5});
		expect(result.code).toBe(2);
		expect(result.message).toContain('offset 6.500s');
		expect(
			result.performanceData?.find((p) => p.label === 'ntp_synchronized')
				?.value,
		).toBe(1);
	});

	test('offset exactly at warn is WARNING, just below is OK', async () => {
		setReplies({
			chronyc: {stdout: 'System time : 1.0 seconds fast\nLeap status : Normal'},
		});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(1);
		setReplies({
			chronyc: {
				stdout: 'System time : 0.999 seconds fast\nLeap status : Normal',
			},
		});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(0);
	});

	test('offset exactly at crit is CRITICAL', async () => {
		setReplies({
			chronyc: {
				stdout: 'System time : -5.0 seconds slow\nLeap status : Normal',
			},
		});
		expect((await checkNtp({warn: 1, crit: 5})).code).toBe(2);
	});

	test('a non-numeric or negative threshold falls back to the default', async () => {
		// warn=abc is rejected, so the default warn of 1 applies to 2.0s.
		setReplies({chronyc: {stdout: 'System time : 2.0 seconds fast'}});
		expect((await checkNtp({warn: 'abc', crit: -5})).code).toBe(1);
		// crit=Infinity is not finite either; default 5 applies.
		setReplies({chronyc: {stdout: 'System time : 6.0 seconds fast'}});
		expect((await checkNtp({warn: 1, crit: 'Infinity'})).code).toBe(2);
	});

	test('an offset line without a parseable number is ignored', () => {
		expect(parseChronycTracking('System time     : not available')).toBeNull();
	});

	test('an offset too large for a double is treated as unparseable', () => {
		expect(
			parseChronycTracking(`System time : ${'9'.repeat(400)}.5 seconds slow`),
		).toBeNull();
	});

	test('chrony output without a leap status leaves sync to timedatectl', async () => {
		setReplies({
			chronyc: {stdout: 'System time : 0.5 seconds slow of NTP server'},
			timedatectl: {stdout: 'NTPSynchronized=yes'},
		});
		const result = await checkNtp({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('[chronyc]');
		expect(commandsRun()).toEqual(['chronyc', 'timedatectl']);
	});

	test('source=timedatectl never runs chronyc', async () => {
		setReplies({timedatectl: {stdout: 'NTPSynchronized=yes'}});
		const result = await checkNtp({source: 'timedatectl'});
		expect(result.code).toBe(0);
		expect(commandsRun()).toEqual(['timedatectl']);
		expect(result.message).toContain('[timedatectl]');
	});

	test('source=timedatectl reports UNKNOWN when the tool fails', async () => {
		setReplies({timedatectl: {stderr: 'Failed to connect to bus'}});
		const result = await checkNtp({source: 'timedatectl'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'timedatectl failed - Failed to connect to bus',
		);
	});

	test('a failure without stderr falls back to the error message', async () => {
		setReplies({chronyc: {fail: 'message'}});
		const result = await checkNtp({source: 'chronyc'});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'chronyc failed - chronyc: command not found',
		);
	});

	test('a failure with neither stderr nor message still names the tool', async () => {
		setReplies({timedatectl: {fail: 'bare'}});
		const result = await checkNtp({source: 'timedatectl'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('timedatectl failed - timedatectl failed');
	});

	test('unparseable output from both tools is UNKNOWN', async () => {
		setReplies({
			chronyc: {stdout: '531 Cannot talk to chronyd'},
			timedatectl: {stdout: 'Timezone=UTC\nLocalTime: 12:00:00'},
		});
		const result = await checkNtp({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('neither chronyc nor timedatectl');
	});

	test('timedatectl decides synchronisation when chrony has no leap status', async () => {
		setReplies({
			chronyc: {stdout: 'System time : 0.5 seconds slow of NTP server'},
			timedatectl: {stdout: 'NTPSynchronized=no'},
		});
		const result = await checkNtp({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('offset 0.500s [chronyc]');
	});

	test('perfdata carries the absolute offset with thresholds', async () => {
		setReplies({chronyc: {stdout: TRACKING_OK}});
		const perf = (await checkNtp({warn: 1, crit: 5})).performanceData ?? [];
		expect(perf.find((p) => p.label === 'ntp_offset_seconds')).toMatchObject({
			value: 0.000123,
			uom: 's',
			warn: '1',
			crit: '5',
			min: 0,
		});
		expect(perf.find((p) => p.label === 'ntp_synchronized')).toMatchObject({
			value: 1,
		});
	});
});
