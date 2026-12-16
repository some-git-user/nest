import {execFile} from 'child_process';
import {
	checkDockerStats,
	meta,
	parseDockerSize,
	parsePsLines,
	parseStatsLines,
} from './check_docker_stats';

jest.mock('child_process', () => ({execFile: jest.fn()}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const execFileMock = execFile as unknown as jest.Mock;

/**
 * Failures are given either as a bare stderr string or as the pieces of an
 * error object, so the fallbacks in the plugin's error formatting can be
 * exercised individually.
 */
type ExecFailure = string | {stderr?: string; message?: string};

type Scenario = {
	ps?: string;
	stats?: string;
	psError?: ExecFailure;
	statsError?: ExecFailure;
};

const toExecError = (error: ExecFailure): unknown => {
	if (typeof error === 'string') {
		return Object.assign(new Error('docker failed'), {stderr: error});
	}
	if (error.stderr === undefined && error.message === undefined) {
		// A rejection that is not an Error at all: neither stderr nor message.
		return {code: 'EPIPE'};
	}
	return Object.assign(new Error(error.message ?? 'docker failed'), {
		stderr: error.stderr,
	});
};

const setScenario = (scenario: Scenario): void => {
	execFileMock.mockImplementation(
		(
			_cmd: string,
			args: string[],
			_opts: unknown,
			cb: (err: Error | null, res: {stdout: string; stderr: string}) => void,
		) => {
			const isStats = args[0] === 'stats';
			const error = isStats ? scenario.statsError : scenario.psError;
			if (error) {
				cb(toExecError(error) as Error, {stdout: '', stderr: ''});
				return;
			}
			cb(null, {
				stdout: (isStats ? scenario.stats : scenario.ps) ?? '',
				stderr: '',
			});
		},
	);
};

const PS_RUNNING = ['pihole|running|Up 3 days', 'nest|running|Up 2 hours'].join(
	'\n',
);
const STATS = [
	'pihole|1.25%|3.10%|120MiB / 3.8GiB',
	'nest|0.50%|4.80%|190MiB / 3.8GiB',
].join('\n');

describe('check_docker_stats', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-docker-stats');
		expect(meta.usage.shell).toContain('./check_nest.sh check-docker-stats');
	});

	test('parses docker ps lines', () => {
		expect(parsePsLines(PS_RUNNING)).toEqual([
			{name: 'pihole', state: 'running', status: 'Up 3 days'},
			{name: 'nest', state: 'running', status: 'Up 2 hours'},
		]);
	});

	test('parses docker stats lines including sizes', () => {
		const stats = parseStatsLines(STATS);
		expect(stats[0]).toMatchObject({
			name: 'pihole',
			cpuPercent: 1.25,
			memPercent: 3.1,
			memUsedBytes: 120 * 1024 * 1024,
		});
	});

	test('converts docker size suffixes', () => {
		expect(parseDockerSize('512MiB')).toBe(512 * 1024 * 1024);
		expect(parseDockerSize('1.5 GiB')).toBe(Math.round(1.5 * 1024 ** 3));
		expect(parseDockerSize('0B')).toBe(0);
		expect(parseDockerSize('--')).toBe(0);
		expect(parseDockerSize('nonsense')).toBe(0);
	});

	test('OK when containers are healthy', async () => {
		setScenario({ps: PS_RUNNING, stats: STATS});
		const result = await checkDockerStats({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('2 container(s) running within limits');
	});

	test('CRITICAL when an expected container is not running', async () => {
		setScenario({ps: PS_RUNNING, stats: STATS});
		const result = await checkDockerStats({expectRunning: 'pihole,grafana'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('grafana not running');
	});

	test('a stopped container is not counted as running', async () => {
		setScenario({
			ps: ['pihole|running|Up 3 days', 'mc|exited|Exited (1) 2 hours ago'].join(
				'\n',
			),
			stats: 'pihole|1%|1%|10MiB / 1GiB',
		});
		const result = await checkDockerStats({expectRunning: 'mc'});
		expect(result.code).toBe(2);
	});

	test('WARNING on high CPU', async () => {
		setScenario({
			ps: PS_RUNNING,
			stats: ['pihole|85.00%|3%|120MiB / 3.8GiB', STATS.split('\n')[1]].join(
				'\n',
			),
		});
		expect((await checkDockerStats({cpuWarn: 80, cpuCrit: 95})).code).toBe(1);
	});

	test('CRITICAL on critical memory', async () => {
		setScenario({
			ps: PS_RUNNING,
			stats: ['pihole|1%|97.50%|3.7GiB / 3.8GiB', STATS.split('\n')[1]].join(
				'\n',
			),
		});
		expect((await checkDockerStats({memWarn: 80, memCrit: 95})).code).toBe(2);
	});

	test('multi-core CPU above 100% is allowed when thresholds permit', async () => {
		setScenario({
			ps: PS_RUNNING,
			stats: ['pihole|320.00%|3%|120MiB / 3.8GiB', STATS.split('\n')[1]].join(
				'\n',
			),
		});
		expect((await checkDockerStats({cpuWarn: 400, cpuCrit: 600})).code).toBe(0);
	});

	test('containers filter narrows the scope', async () => {
		setScenario({ps: PS_RUNNING, stats: STATS});
		const result = await checkDockerStats({containers: 'pihole'});
		expect(result.message).toContain('1 container(s)');
		expect(
			result.performanceData?.some((p) => p.label.startsWith('docker_nest')),
		).toBe(false);
	});

	test('exclude skips containers by substring', async () => {
		setScenario({ps: PS_RUNNING, stats: STATS});
		const result = await checkDockerStats({exclude: 'nest'});
		expect(result.message).toContain('1 container(s)');
	});

	test('UNKNOWN when the daemon is unreachable', async () => {
		setScenario({psError: 'Cannot connect to the Docker daemon'});
		const result = await checkDockerStats({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('Cannot connect to the Docker daemon');
	});

	test('UNKNOWN when stats fails but ps succeeded', async () => {
		setScenario({ps: PS_RUNNING, statsError: 'permission denied'});
		expect((await checkDockerStats({})).code).toBe(3);
	});

	test('no running containers needs no stats call', async () => {
		setScenario({ps: 'mc|exited|Exited (0)'});
		const result = await checkDockerStats({});
		expect(result.code).toBe(0);
		expect(result.message).toContain('0 container(s) running within limits');
	});

	test('emits running, cpu, mem and mem_used per container', async () => {
		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|1.25%|3.10%|120MiB / 3.8GiB',
		});
		const labels = (await checkDockerStats({})).performanceData?.map(
			(p) => p.label,
		);
		expect(labels).toEqual([
			'docker_pihole_running',
			'docker_pihole_cpu',
			'docker_pihole_mem',
			'docker_pihole_mem_used',
		]);
	});

	test('a running container missing from the stats output still reports running', async () => {
		setScenario({ps: PS_RUNNING, stats: 'pihole|1%|1%|10MiB / 1GiB'});
		const result = await checkDockerStats({});
		expect(result.code).toBe(0);
		const labels = result.performanceData?.map((p) => p.label) ?? [];
		expect(labels).toContain('docker_nest_running');
		expect(labels).not.toContain('docker_nest_cpu');
	});

	test('CRITICAL when CPU reaches cpuCrit', async () => {
		setScenario({
			ps: PS_RUNNING,
			stats: ['pihole|96.00%|3%|120MiB / 3.8GiB', STATS.split('\n')[1]].join(
				'\n',
			),
		});
		const result = await checkDockerStats({cpuWarn: 80, cpuCrit: 95});
		expect(result.code).toBe(2);
		expect(result.message).toBe('CRITICAL: pihole cpu 96.0%');
	});

	test('WARNING when memory reaches memWarn but not memCrit', async () => {
		setScenario({
			ps: PS_RUNNING,
			stats: ['pihole|1%|82.40%|3.1GiB / 3.8GiB', STATS.split('\n')[1]].join(
				'\n',
			),
		});
		const result = await checkDockerStats({memWarn: 80, memCrit: 95});
		expect(result.code).toBe(1);
		expect(result.message).toBe('WARNING: pihole mem 82.4%');
	});

	test('thresholds are inclusive at exactly warn and crit', async () => {
		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|80.00%|10.00%|100MiB / 1GiB',
		});
		const atWarn = await checkDockerStats({cpuWarn: 80, cpuCrit: 95});
		expect(atWarn.code).toBe(1);
		expect(atWarn.message).toBe('WARNING: pihole cpu 80.0%');

		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|95.00%|10.00%|100MiB / 1GiB',
		});
		const atCrit = await checkDockerStats({cpuWarn: 80, cpuCrit: 95});
		expect(atCrit.code).toBe(2);
		expect(atCrit.message).toBe('CRITICAL: pihole cpu 95.0%');

		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|10.00%|80.00%|800MiB / 1GiB',
		});
		const memAtWarn = await checkDockerStats({memWarn: 80, memCrit: 95});
		expect(memAtWarn.code).toBe(1);
		expect(memAtWarn.message).toBe('WARNING: pihole mem 80.0%');

		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|10.00%|95.00%|950MiB / 1GiB',
		});
		const memAtCrit = await checkDockerStats({memWarn: 80, memCrit: 95});
		expect(memAtCrit.code).toBe(2);
		expect(memAtCrit.message).toBe('CRITICAL: pihole mem 95.0%');
	});

	test('blank or invalid thresholds fall back to the documented defaults', async () => {
		setScenario({
			ps: 'pihole|running|Up',
			stats: 'pihole|85.00%|90.00%|900MiB / 1GiB',
		});
		// 85 >= default cpuWarn 80 and 90 >= default memWarn 80, so WARNING.
		const blank = await checkDockerStats({
			cpuWarn: '  ',
			cpuCrit: '',
			memWarn: 'not-a-number',
			memCrit: -5,
		});
		expect(blank.code).toBe(1);
		expect(
			blank.performanceData?.find((p) => p.label === 'docker_pihole_cpu'),
		).toEqual(expect.objectContaining({warn: '80', crit: '95'}));
		expect(
			blank.performanceData?.find((p) => p.label === 'docker_pihole_mem'),
		).toEqual(expect.objectContaining({warn: '80', crit: '95'}));
	});

	test('a ps line without a status field still parses', () => {
		expect(parsePsLines('pihole|running')).toEqual([
			{name: 'pihole', state: 'running', status: ''},
		]);
	});

	test('stats parsing skips blank lines and rows with unparseable percentages', () => {
		const stats = parseStatsLines(
			[
				'',
				'   ',
				'WARNING: some daemon noise',
				'pihole|n/a%|3.00%|120MiB / 3.8GiB',
				'nest|1.00%|--|190MiB / 3.8GiB',
				'good|2.00%|4.00%|200MiB / 3.8GiB',
			].join('\n'),
		);
		expect(stats.map((stat) => stat.name)).toEqual(['good']);
	});

	test('stats rows tolerate a missing MemUsage field entirely', () => {
		const stats = parseStatsLines('pihole|1.00%|2.00%');
		expect(stats).toEqual([
			{
				name: 'pihole',
				cpuPercent: 1,
				memPercent: 2,
				memUsedBytes: 0,
				memLimitBytes: 0,
			},
		]);
	});

	test('MemUsage without a limit half yields a zero limit', () => {
		const stats = parseStatsLines('pihole|1.00%|2.00%|120MiB');
		expect(stats[0]).toMatchObject({
			memUsedBytes: 120 * 1024 * 1024,
			memLimitBytes: 0,
		});
	});

	test('stopped containers report "--" for memory usage and are skipped', () => {
		expect(parseStatsLines('mc|--|--|-- / --')).toEqual([]);
	});

	test('sizes with an unknown unit or a malformed number are zero', () => {
		expect(parseDockerSize('512 XB')).toBe(0);
		expect(parseDockerSize('1.2.3GiB')).toBe(0);
		expect(parseDockerSize('')).toBe(0);
	});

	test('docker ps failure without stderr falls back to the error message', async () => {
		setScenario({psError: {message: 'spawn docker ENOENT'}});
		const result = await checkDockerStats({});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: docker ps failed - spawn docker ENOENT',
		);
	});

	test('docker ps failure with neither stderr nor message keeps the hint', async () => {
		setScenario({psError: {}});
		const result = await checkDockerStats({});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: docker ps failed - is the daemon reachable?',
		);
	});

	test('docker stats failure without stderr falls back to the error message', async () => {
		setScenario({ps: PS_RUNNING, statsError: {message: 'socket hang up'}});
		const result = await checkDockerStats({});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: docker stats failed - socket hang up',
		);
	});

	test('docker stats failure with neither stderr nor message keeps the hint', async () => {
		setScenario({ps: PS_RUNNING, statsError: {}});
		const result = await checkDockerStats({});
		expect(result.code).toBe(3);
		expect(result.message).toBe('UNKNOWN: docker stats failed - unknown error');
	});

	test('container names are sanitised and truncated in perfdata labels', async () => {
		setScenario({
			ps: 'my-app_v2|running|Up',
			stats: 'my-app_v2|1%|2%|10MiB / 1GiB',
		});
		const labels = (await checkDockerStats({})).performanceData?.map(
			(p) => p.label,
		);
		expect(labels).toContain('docker_my_app_v2_running');
	});
});
