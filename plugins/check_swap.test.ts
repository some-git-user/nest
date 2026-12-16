import {checkSwap, meta, parseSwapMeminfo} from './check_swap';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

const meminfo = (totalKb: number, freeKb: number): string =>
	[
		'MemTotal:       129876544 kB',
		`SwapTotal:       ${totalKb} kB`,
		`SwapFree:        ${freeKb} kB`,
		'Buffers:          123456 kB',
	].join('\n');

const setMeminfo = (content: string): void => {
	fsMock.readFileSync.mockReturnValue(content) as never;
};

describe('check_swap', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-swap');
		expect(meta.usage.shell).toContain('./check_nest.sh check-swap');
	});

	test('parses the two swap fields and ignores everything else', () => {
		expect(parseSwapMeminfo(meminfo(1000, 250))).toEqual({
			totalKb: 1000,
			freeKb: 250,
		});
	});

	test('returns null when the swap fields are absent', () => {
		expect(parseSwapMeminfo('MemTotal: 1 kB\n')).toBeNull();
	});

	test('OK below the warning threshold', () => {
		setMeminfo(meminfo(1000, 900));
		const result = checkSwap({});
		expect(result.code).toBe(0);
		expect(result.message).toMatch(/^OK: swap 10\.0% used/);
	});

	test('WARNING at exactly the warn threshold', () => {
		setMeminfo(meminfo(1000, 800));
		expect(checkSwap({warn: 20}).code).toBe(1);
	});

	test('CRITICAL at exactly the crit threshold', () => {
		setMeminfo(meminfo(1000, 600));
		expect(checkSwap({warn: 20, crit: 40}).code).toBe(2);
	});

	test('no swap configured is OK, not a failure', () => {
		setMeminfo(meminfo(0, 0));
		const result = checkSwap({warn: 20, crit: 40});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: no swap configured');
	});

	test('SwapFree larger than SwapTotal cannot produce negative usage', () => {
		setMeminfo(meminfo(1000, 1500));
		const result = checkSwap({});
		expect(result.code).toBe(0);
		const used = result.performanceData?.find(
			(p) => p.label === 'swap_used_percent',
		);
		expect(used?.value).toBe(0);
	});

	test('UNKNOWN when meminfo is unreadable', () => {
		fsMock.readFileSync.mockImplementation(() => {
			throw new Error('permission denied');
		});
		const result = checkSwap({});
		expect(result.code).toBe(3);
		expect(result.message).toContain('permission denied');
	});

	test('reports the raw value when the read failure is not an Error', () => {
		const failure: unknown = 'EIO';
		fsMock.readFileSync.mockImplementation(() => {
			throw failure;
		});
		const result = checkSwap({});
		expect(result.code).toBe(3);
		expect(result.message).toBe('UNKNOWN: cannot read /proc/meminfo - EIO');
	});

	test('UNKNOWN when meminfo has no swap fields', () => {
		// A kernel without CONFIG_SWAP exposes MemTotal but no Swap* fields.
		setMeminfo('MemTotal:       129876544 kB\nMemFree:         102400000 kB\n');
		const result = checkSwap({});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: SwapTotal/SwapFree not found in /proc/meminfo',
		);
	});

	test('UNKNOWN when only one of the two swap fields is present', () => {
		setMeminfo('SwapTotal:       2097148 kB\n');
		expect(checkSwap({}).code).toBe(3);
	});

	test('UNKNOWN when a swap field is not a plain kB value', () => {
		// Fields must look exactly like "SwapFree:  1048572 kB"; anything else
		// (a different unit, trailing text) is treated as missing.
		setMeminfo('SwapTotal:       2097148 kB\nSwapFree:        1048572 MB\n');
		expect(checkSwap({}).code).toBe(3);
	});

	test('UNKNOWN on a threshold outside 0-100', () => {
		const result = checkSwap({warn: '150'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('warn must be a number between 0 and 100');
	});

	test('emits percent and byte perfdata with thresholds attached', () => {
		setMeminfo(meminfo(1024, 512));
		const perf = checkSwap({warn: 25, crit: 50}).performanceData ?? [];
		const percent = perf.find((p) => p.label === 'swap_used_percent');
		expect(percent?.value).toBe(50);
		expect(percent?.warn).toBe('25');
		expect(percent?.crit).toBe('50');
		expect(perf.find((p) => p.label === 'swap_used_bytes')?.value).toBe(
			512 * 1024,
		);
	});
});
