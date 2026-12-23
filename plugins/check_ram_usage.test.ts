import {
	checkRamUsage,
	getTopRamConsumers,
	meta,
	parseMeminfo,
	parseProcessStatus,
} from './check_ram_usage';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

const meminfo = ({
	total = 1000,
	free = 100,
	available,
}: {
	total?: number;
	free?: number;
	available?: number;
} = {}): string =>
	[
		`MemTotal: ${total} kB`,
		`MemFree: ${free} kB`,
		...(available === undefined ? [] : [`MemAvailable: ${available} kB`]),
	].join('\n');

const processStatus = (pid: number, name: string, rssKb: number): string =>
	[`Name:\t${name}`, `Pid:\t${pid}`, `VmRSS:\t${rssKb} kB`].join('\n');

type ProcessSample = {
	pid: number;
	name: string;
	rssKb: number;
};

const installProc = (memory: string, processes: ProcessSample[]): void => {
	fsMock.readFileSync.mockImplementation(((path: unknown) => {
		if (path === '/proc/meminfo') {
			return memory;
		}
		const match = /^\/proc\/(\d+)\/status$/.exec(String(path));
		const process = processes.find((item) => item.pid === Number(match?.[1]));
		if (process) {
			return processStatus(process.pid, process.name, process.rssKb);
		}
		throw new Error(`ENOENT: ${String(path)}`);
	}) as never);
	fsMock.readdirSync.mockReturnValue(
		processes.map((process) => String(process.pid)) as never,
	);
};

describe('check_ram_usage', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-ram-usage');
		expect(meta.usage.shell).toContain('./check_nest.sh check-ram-usage');
		expect(meta.params.map((param) => param.name)).toEqual(['warn', 'crit']);
	});

	test('parses RAM counters', () => {
		expect(parseMeminfo(meminfo({available: 250}))).toEqual({
			totalKb: 1000,
			availableKb: 250,
		});
	});

	test('falls back to MemFree when MemAvailable is absent', () => {
		expect(parseMeminfo(meminfo({free: 125}))).toMatchObject({
			availableKb: 125,
		});
	});

	test('rejects missing or malformed memory counters', () => {
		expect(parseMeminfo('MemTotal: 1000 kB')).toBeNull();
		expect(parseMeminfo(meminfo({total: 0}))).toBeNull();
		expect(
			parseMeminfo(meminfo().replace('MemFree: 100 kB', 'MemFree: x kB')),
		).toBeNull();
		expect(
			parseMeminfo('MemTotal: 999999999999999999999 kB\nMemFree: 100 kB'),
		).toBeNull();
	});

	test('parses process RSS', () => {
		expect(parseProcessStatus(processStatus(42, 'worker', 100), 42)).toEqual({
			pid: 42,
			name: 'worker',
			rssKb: 100,
		});
		expect(parseProcessStatus('Name: kernel\nPid: 2', 2)).toEqual({
			pid: 2,
			name: 'kernel',
			rssKb: 0,
		});
	});

	test('rejects malformed or mismatched process rows', () => {
		expect(parseProcessStatus('Name: worker')).toBeNull();
		expect(parseProcessStatus(processStatus(42, 'worker', 100), 43)).toBeNull();
		expect(
			parseProcessStatus(
				'Name: worker\nPid: 42\nVmRSS: 999999999999999999999 kB',
			),
		).toBeNull();
	});

	test('ranks five consumers by bytes and uses PID as a tie breaker', () => {
		const processes = [1, 2, 3, 4, 5, 6].map((pid) => ({
			pid,
			name: `p${pid}`,
			rssKb: pid === 6 ? 10 : 20,
		}));
		expect(getTopRamConsumers(processes, 1000)).toEqual([
			{pid: 1, name: 'p1', bytes: 20 * 1024, percent: 2},
			{pid: 2, name: 'p2', bytes: 20 * 1024, percent: 2},
			{pid: 3, name: 'p3', bytes: 20 * 1024, percent: 2},
			{pid: 4, name: 'p4', bytes: 20 * 1024, percent: 2},
			{pid: 5, name: 'p5', bytes: 20 * 1024, percent: 2},
		]);
	});

	test('handles an invalid total', () => {
		expect(getTopRamConsumers([{pid: 1, name: 'ram', rssKb: 10}], 0)).toEqual(
			[],
		);
	});

	test('returns RAM usage with top five consumers', () => {
		installProc(meminfo({available: 750}), [
			{pid: 1, name: 'alpha', rssKb: 100},
			{pid: 2, name: 'beta', rssKb: 80},
			{pid: 3, name: 'gamma', rssKb: 60},
			{pid: 4, name: 'delta', rssKb: 40},
			{pid: 5, name: 'epsilon', rssKb: 20},
			{pid: 6, name: 'zeta', rssKb: 10},
		]);
		const result = checkRamUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toBe(
			'OK: RAM 25.00% used (0.00 GiB of 0.00 GiB); top5=1:1:alpha:10.00%,2:2:beta:8.00%,3:3:gamma:6.00%,4:4:delta:4.00%,5:5:epsilon:2.00%',
		);
		expect(result.performanceData?.[0]).toMatchObject({
			label: 'ram_used_percent',
			value: 25,
			warn: '80',
			crit: '90',
		});
		expect(result.performanceData).toContainEqual({
			label: 'ram_top_1_bytes',
			value: 100 * 1024,
			uom: 'B',
		});
		expect(result.performanceData).toContainEqual({
			label: 'ram_top_1_pid',
			value: 1,
			uom: '',
		});
		expect(
			result.performanceData?.some((entry) => entry.label.includes('swap')),
		).toBe(false);
	});

	test('WARNING and CRITICAL use inclusive thresholds', () => {
		installProc(meminfo({available: 200}), []);
		expect(checkRamUsage({warn: 80, crit: 90}).code).toBe(1);
		installProc(meminfo({available: 100}), []);
		expect(checkRamUsage({warn: 80, crit: 90}).code).toBe(2);
	});

	test('invalid memory values cannot produce negative usage', () => {
		installProc(meminfo({available: 1200}), []);
		const result = checkRamUsage({});
		expect(result.performanceData?.[0]).toMatchObject({value: 0});
		expect(result.performanceData?.[3]).toMatchObject({value: 1000 * 1024});
	});

	test('rejects invalid thresholds and reversed ranges', () => {
		const invalid = checkRamUsage({warn: 'high', crit: 101});
		expect(invalid.code).toBe(3);
		expect(invalid.message).toContain(
			'warn must be a number between 0 and 100',
		);
		expect(invalid.message).toContain(
			'crit must be a number between 0 and 100',
		);
		expect(checkRamUsage({warn: 90, crit: 80}).message).toContain(
			'crit (80) must not be below warn (90)',
		);
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('UNKNOWN when procfs cannot be read', () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('permission denied');
		});
		expect(checkRamUsage({})).toMatchObject({
			code: 3,
			message: 'UNKNOWN: cannot read /proc - permission denied',
		});
	});

	test('UNKNOWN when meminfo is malformed', () => {
		fsMock.readFileSync.mockReturnValue('not meminfo');
		fsMock.readdirSync.mockReturnValue([]);
		expect(checkRamUsage({})).toMatchObject({
			code: 3,
			message: 'UNKNOWN: could not parse /proc/meminfo',
		});
	});

	test('skips processes that disappear between directory listing and read', () => {
		installProc(meminfo({available: 900}), [
			{pid: 1, name: 'gone', rssKb: 100},
		]);
		fsMock.readFileSync.mockImplementation(((path: unknown) => {
			if (path === '/proc/meminfo') {
				return meminfo({available: 900});
			}
			throw new Error('process exited');
		}) as never);
		const result = checkRamUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('top5=none');
	});

	test('sanitizes process names in the message', () => {
		installProc(meminfo({available: 900}), [
			{pid: 1, name: 'bad name,one', rssKb: 100},
			{pid: 2, name: 'control\u007fname', rssKb: 50},
		]);
		const result = checkRamUsage({});
		expect(result.message).toContain('1:1:bad name_one:10.00%');
		expect(result.message).toContain('2:2:control name:5.00%');
		expect(result.message.split('\n')).toHaveLength(1);
	});

	test('uses a fallback for an empty process name', () => {
		installProc(meminfo({available: 900}), [{pid: 1, name: '', rssKb: 100}]);
		expect(checkRamUsage({}).message).toContain('1:1:unknown:10.00%');
	});

	test('skips non-numeric procfs entries and zero-RSS processes', () => {
		fsMock.readFileSync.mockImplementation(((path: unknown) => {
			if (path === '/proc/meminfo') {
				return meminfo({available: 900});
			}
			if (String(path).includes('/42/')) {
				return processStatus(42, 'idle', 0);
			}
			return 'Name: mismatch\nPid: 999\nVmRSS: 100 kB';
		}) as never);
		fsMock.readdirSync.mockReturnValue([
			'self',
			'42',
			'43',
			'999999999999999999999',
		] as never);
		const result = checkRamUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('top5=none');
	});

	test('reports non-Error procfs failures', () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw 'procfs unavailable';
		});
		expect(checkRamUsage({}).message).toContain('procfs unavailable');
		fsMock.readFileSync.mockImplementation(() => {
			throw {reason: 'unavailable'};
		});
		expect(checkRamUsage({}).message).toContain('unknown error');
	});
});
