import {
	calculateCpuUsage,
	checkCpuUsage as checkCpuUsagePlugin,
	getTopProcesses,
	meta,
	parseCpuStat,
	parseProcessStat,
} from './check_cpu_usage';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

const cpuStat = (user: number, nice: number, system: number, idle: number) =>
	`cpu  ${user} ${nice} ${system} ${idle} 0 0 0 0 0 0\ncpu0 1 2 3 4 0 0 0 0 0 0\n`;

const processStat = (
	pid: number,
	name: string,
	user: number,
	system: number,
	startTime = 100,
): string => {
	const fields = Array.from({length: 22}, () => '0');
	fields[0] = 'S';
	fields[11] = String(user);
	fields[12] = String(system);
	fields[19] = String(startTime);
	return `${pid} (${name}) ${fields.join(' ')}`;
};

type ProcessSample = {
	pid: number;
	name: string;
	user: number;
	system: number;
	startTime?: number;
};

const installProc = (
	initialCpu: string,
	finalCpu: string,
	initialProcesses: ProcessSample[],
	finalProcesses: ProcessSample[],
): void => {
	let cpuReads = 0;
	const processReads = new Map<string, string[]>();
	for (const [phase, processes] of [
		['initial', initialProcesses],
		['final', finalProcesses],
	] as const) {
		for (const process of processes) {
			const key = `/proc/${process.pid}/stat`;
			const rows = processReads.get(key) ?? [];
			rows.push(
				processStat(
					process.pid,
					process.name,
					process.user,
					process.system,
					process.startTime,
				),
			);
			processReads.set(key, rows);
		}
	}

	fsMock.readFileSync.mockImplementation(((path: unknown) => {
		if (path === '/proc/stat') {
			cpuReads += 1;
			return cpuReads === 1 ? initialCpu : finalCpu;
		}
		const rows = processReads.get(String(path));
		const row = rows?.[cpuReads - 1];
		if (row !== undefined) {
			return row;
		}
		throw new Error(`ENOENT: ${String(path)}`);
	}) as never);
	fsMock.readdirSync.mockImplementation(((path: unknown) => {
		if (path !== '/proc') {
			throw new Error(`unexpected directory: ${String(path)}`);
		}
		const pids = new Set<number>();
		for (const key of processReads.keys()) {
			pids.add(Number(key.split('/')[2]));
		}
		return [...pids].map(String);
	}) as never);
};

const checkCpuUsage = async (
	params: Parameters<typeof checkCpuUsagePlugin>[0],
) => {
	const result = checkCpuUsagePlugin(params);
	await jest.runAllTimersAsync();
	return result;
};

describe('check_cpu_usage', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		jest.useFakeTimers();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-cpu-usage');
		expect(meta.usage.shell).toContain('./check_nest.sh check-cpu-usage');
	});

	test('parses aggregate CPU counters and ignores per-core rows', () => {
		expect(parseCpuStat(cpuStat(10, 20, 30, 40))).toEqual({
			total: 100,
			idle: 40,
		});
	});

	test('accepts the four counters present on older kernels', () => {
		expect(parseCpuStat('cpu 1 2 3 4\n')).toEqual({total: 10, idle: 4});
	});

	test('returns null for missing or malformed CPU counters', () => {
		expect(parseCpuStat('cpu0 1 2 3 4')).toBeNull();
		expect(parseCpuStat('cpu 1 2 nope 4')).toBeNull();
		expect(parseCpuStat('cpu 1 2 3')).toBeNull();
	});

	test('parses process names containing spaces and closing parentheses', () => {
		expect(
			parseProcessStat(processStat(42, 'worker ) (blue)', 10, 5)),
		).toMatchObject({pid: 42, name: 'worker ) (blue)', ticks: 15});
	});

	test('rejects malformed process rows', () => {
		expect(parseProcessStat('not a process')).toBeNull();
		expect(parseProcessStat('42 (worker) S 1 2')).toBeNull();
		const fields = Array.from({length: 22}, () => '0');
		fields[0] = 'S';
		fields[11] = 'invalid';
		expect(parseProcessStat(`42 (worker) ${fields.join(' ')}`)).toBeNull();
	});

	test('calculates utilization from counter deltas', () => {
		expect(
			calculateCpuUsage({total: 100, idle: 80}, {total: 200, idle: 140}),
		).toEqual({totalDelta: 100, percent: 40});
	});

	test('rejects invalid counter deltas', () => {
		expect(
			calculateCpuUsage({total: 100, idle: 80}, {total: 100, idle: 80}),
		).toBeNull();
		expect(
			calculateCpuUsage({total: 100, idle: 80}, {total: 200, idle: 70}),
		).toBeNull();
		expect(
			calculateCpuUsage({total: 100, idle: 80}, {total: 200, idle: 190}),
		).toBeNull();
	});

	test('ranks the five largest consumers and uses PID as a tie breaker', () => {
		const before = new Map(
			[1, 2, 3, 4, 5, 6].map((pid) => [
				pid,
				{pid, name: `p${pid}`, ticks: 0, startTime: 100},
			]),
		);
		const after = new Map(
			[1, 2, 3, 4, 5, 6].map((pid) => [
				pid,
				{pid, name: `p${pid}`, ticks: pid === 6 ? 10 : 20, startTime: 100},
			]),
		);
		expect(getTopProcesses(before, after, 100)).toEqual([
			{pid: 1, name: 'p1', percent: 20},
			{pid: 2, name: 'p2', percent: 20},
			{pid: 3, name: 'p3', percent: 20},
			{pid: 4, name: 'p4', percent: 20},
			{pid: 5, name: 'p5', percent: 20},
		]);
	});

	test('returns no consumers when the counter delta is not positive', () => {
		expect(getTopProcesses(new Map(), new Map(), 0)).toEqual([]);
	});

	test('skips new, reused, counter-reset, and idle processes', () => {
		const before = new Map([
			[1, {pid: 1, name: 'old', ticks: 10, startTime: 100}],
			[2, {pid: 2, name: 'reset', ticks: 20, startTime: 100}],
			[4, {pid: 4, name: 'idle', ticks: 10, startTime: 100}],
		]);
		const after = new Map([
			[1, {pid: 1, name: 'new', ticks: 30, startTime: 200}],
			[2, {pid: 2, name: 'reset', ticks: 10, startTime: 100}],
			[3, {pid: 3, name: 'new', ticks: 50, startTime: 100}],
			[4, {pid: 4, name: 'idle', ticks: 10, startTime: 100}],
		]);
		expect(getTopProcesses(before, after, 100)).toEqual([]);
	});

	test('returns OK with overall usage and top five consumers', async () => {
		installProc(
			cpuStat(0, 0, 0, 100),
			cpuStat(20, 0, 0, 180),
			[
				{pid: 1, name: 'alpha', user: 0, system: 0},
				{pid: 2, name: 'beta', user: 0, system: 0},
				{pid: 3, name: 'gamma', user: 0, system: 0},
				{pid: 4, name: 'delta', user: 0, system: 0},
				{pid: 5, name: 'epsilon', user: 0, system: 0},
				{pid: 6, name: 'zeta', user: 0, system: 0},
			],
			[
				{pid: 1, name: 'alpha', user: 5, system: 0},
				{pid: 2, name: 'beta', user: 4, system: 0},
				{pid: 3, name: 'gamma', user: 3, system: 0},
				{pid: 4, name: 'delta', user: 2, system: 0},
				{pid: 5, name: 'epsilon', user: 1, system: 0},
				{pid: 6, name: 'zeta', user: 0, system: 0},
			],
		);
		const result = await checkCpuUsage({interval: 100});
		expect(result.code).toBe(0);
		expect(result.message).toBe(
			'OK: CPU 20.00% used; top5=1:1:alpha:5.00%,2:2:beta:4.00%,3:3:gamma:3.00%,4:4:delta:2.00%,5:5:epsilon:1.00%',
		);
		expect(result.performanceData?.[0]).toMatchObject({
			label: 'cpu_usage',
			value: 20,
			uom: '%',
			warn: '80',
			crit: '90',
		});
		expect(result.performanceData?.slice(1, 5)).toEqual([
			{label: 'cpu_top_1', value: 5, uom: '%', min: 0, max: 100},
			{label: 'cpu_top_1_pid', value: 1, uom: ''},
			{label: 'cpu_top_2', value: 4, uom: '%', min: 0, max: 100},
			{label: 'cpu_top_2_pid', value: 2, uom: ''},
		]);
	});

	test('WARNING and CRITICAL use inclusive thresholds', async () => {
		installProc(cpuStat(0, 0, 0, 100), cpuStat(40, 0, 0, 160), [], []);
		expect((await checkCpuUsage({warn: 40, crit: 50})).code).toBe(1);
		installProc(cpuStat(0, 0, 0, 100), cpuStat(90, 0, 0, 110), [], []);
		expect((await checkCpuUsage({warn: 40, crit: 45})).code).toBe(2);
	});

	test('reports no consumers when no process deltas are available', async () => {
		installProc(cpuStat(0, 0, 0, 100), cpuStat(10, 0, 0, 190), [], []);
		const result = await checkCpuUsage({});
		expect(result.message).toContain('top5=none');
		expect(result.performanceData).toHaveLength(1);
	});

	test('skips processes that disappear between samples', async () => {
		installProc(
			cpuStat(0, 0, 0, 100),
			cpuStat(10, 0, 0, 190),
			[{pid: 1, name: 'gone', user: 0, system: 0}],
			[],
		);
		const result = await checkCpuUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('top5=none');
	});

	test('sanitizes process names in the message', async () => {
		installProc(
			cpuStat(0, 0, 0, 100),
			cpuStat(10, 0, 0, 190),
			[{pid: 1, name: 'bad\nname', user: 0, system: 0}],
			[{pid: 1, name: 'bad\nname', user: 5, system: 0}],
		);
		const result = await checkCpuUsage({});
		expect(result.message).toContain('1:1:bad name:5.00%');
		expect(result.message.split('\n')).toHaveLength(1);
	});

	test('uses a fallback for an empty process name', async () => {
		installProc(
			cpuStat(0, 0, 0, 100),
			cpuStat(10, 0, 0, 190),
			[{pid: 1, name: '', user: 0, system: 0}],
			[{pid: 1, name: '', user: 5, system: 0}],
		);
		const result = await checkCpuUsage({});
		expect(result.message).toContain('1:1:unknown:5.00%');
	});

	test('skips non-numeric and mismatched procfs entries', async () => {
		let cpuReads = 0;
		fsMock.readFileSync.mockImplementation(((path: unknown) => {
			if (path === '/proc/stat') {
				cpuReads += 1;
				return cpuReads === 1 ? cpuStat(0, 0, 0, 100) : cpuStat(10, 0, 0, 190);
			}
			return processStat(999, 'mismatch', 1, 0);
		}) as never);
		fsMock.readdirSync.mockReturnValue([
			'self',
			'42',
			'999999999999999999999',
		] as never);
		const result = await checkCpuUsage({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('top5=none');
	});

	test('rejects invalid thresholds and intervals', async () => {
		const result = await checkCpuUsage({
			warn: 'high',
			crit: 101,
			interval: 1.5,
		});
		expect(result.code).toBe(3);
		expect(result.message).toContain('warn must be a number between 0 and 100');
		expect(result.message).toContain('crit must be a number between 0 and 100');
		expect(result.message).toContain(
			'interval must be an integer between 100 and 10000',
		);
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('rejects critical below warning', async () => {
		const result = await checkCpuUsage({warn: 90, crit: 80});
		expect(result).toMatchObject({
			code: 3,
			message: 'UNKNOWN: crit (80) must not be below warn (90)',
		});
	});

	test('uses defaults for empty parameters', async () => {
		installProc(cpuStat(0, 0, 0, 100), cpuStat(10, 0, 0, 190), [], []);
		const result = await checkCpuUsage({warn: '', crit: '', interval: ''});
		expect(result.performanceData?.[0]).toMatchObject({warn: '80', crit: '90'});
		expect(jest.getTimerCount()).toBe(0);
	});

	test('UNKNOWN when the initial procfs read fails', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('permission denied');
		});
		const result = await checkCpuUsage({});
		expect(result).toMatchObject({
			code: 3,
			message: 'UNKNOWN: cannot read /proc - permission denied',
		});
	});

	test('reports non-Error procfs failures', async () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw 'procfs unavailable';
		});
		expect((await checkCpuUsage({})).message).toContain('procfs unavailable');
		fsMock.readFileSync.mockImplementation(() => {
			throw {reason: 'unavailable'};
		});
		expect((await checkCpuUsage({})).message).toContain('unknown error');
	});

	test('UNKNOWN when the final procfs read fails', async () => {
		fsMock.readFileSync.mockReturnValueOnce(cpuStat(0, 0, 0, 100));
		fsMock.readdirSync.mockReturnValue([]);
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('procfs disappeared');
		});
		const result = await checkCpuUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('procfs disappeared');
	});

	test('UNKNOWN when CPU counters do not advance', async () => {
		installProc(cpuStat(0, 0, 0, 100), cpuStat(0, 0, 0, 100), [], []);
		const result = await checkCpuUsage({});
		expect(result).toMatchObject({
			code: 3,
			message: 'UNKNOWN: invalid CPU counter delta',
		});
	});

	test('UNKNOWN when the aggregate CPU row is malformed', async () => {
		fsMock.readFileSync.mockReturnValue('not cpu statistics');
		const result = await checkCpuUsage({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('could not parse /proc/stat');
	});
});
