import type {Stats} from 'fs';
import {checkBackupAge, meta} from './check_backup_age';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

const HOUR = 3600 * 1000;

const stat = (overrides: Partial<Stats>): Stats =>
	({
		isFile: () => true,
		isDirectory: () => false,
		mtimeMs: Date.now(),
		size: 4096,
		...overrides,
	}) as Stats;

const setFile = (ageMs: number, size = 4096): void => {
	fsMock.statSync.mockReturnValue(
		stat({mtimeMs: Date.now() - ageMs, size}),
	) as never;
};

describe('check_backup_age', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-backup-age');
		expect(meta.usage.shell).toContain('./check_nest.sh check-backup-age');
	});

	test('OK for a fresh backup', () => {
		setFile(1 * HOUR);
		const result = checkBackupAge({path: '/var/backups/dump.gz'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('1.0 h old');
	});

	test('WARNING past the warn threshold', () => {
		setFile(30 * HOUR);
		expect(checkBackupAge({path: '/x', warn: 26, crit: 50}).code).toBe(1);
	});

	test('CRITICAL past the crit threshold', () => {
		setFile(60 * HOUR);
		expect(checkBackupAge({path: '/x', warn: 26, crit: 50}).code).toBe(2);
	});

	test('ages beyond two days are reported in days', () => {
		setFile(72 * HOUR);
		expect(checkBackupAge({path: '/x'}).message).toContain('3.0 d old');
	});

	test('a missing path is CRITICAL, not UNKNOWN', () => {
		fsMock.statSync.mockImplementation(() => {
			throw new Error('ENOENT: no such file or directory');
		});
		const result = checkBackupAge({path: '/var/backups/gone.gz'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('not readable');
	});

	test('UNKNOWN when path is not given', () => {
		expect(checkBackupAge({}).code).toBe(3);
	});

	test('a future mtime is UNKNOWN rather than a false OK', () => {
		setFile(-5 * HOUR);
		const result = checkBackupAge({path: '/x'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('in the future');
		expect(
			result.performanceData?.find((p) => p.label === 'backup_age_seconds')
				?.value,
		).toBe('U');
	});

	test('a directory resolves to its newest regular file', () => {
		fsMock.statSync.mockImplementation((path) => {
			const p = String(path);
			if (p === '/backups') {
				return stat({isDirectory: () => true}) as never;
			}
			if (p === '/backups/old.gz') {
				return stat({mtimeMs: Date.now() - 100 * HOUR}) as never;
			}
			return stat({mtimeMs: Date.now() - 2 * HOUR}) as never;
		});
		fsMock.readdirSync.mockReturnValue(['old.gz', 'new.gz'] as never);
		const result = checkBackupAge({path: '/backups'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('/backups/new.gz');
	});

	test('an empty directory is UNKNOWN', () => {
		fsMock.statSync.mockReturnValue(stat({isDirectory: () => true}) as never);
		fsMock.readdirSync.mockReturnValue([] as never);
		expect(checkBackupAge({path: '/backups'}).code).toBe(3);
	});

	test('thresholds are converted to seconds for perfdata', () => {
		setFile(1 * HOUR);
		const perf =
			checkBackupAge({path: '/x', warn: 26, crit: 50}).performanceData ?? [];
		const age = perf.find((p) => p.label === 'backup_age_seconds');
		expect(age?.uom).toBe('s');
		expect(age?.warn).toBe(String(26 * 3600));
		expect(age?.crit).toBe(String(50 * 3600));
	});

	test('UNKNOWN on a non-numeric or non-positive threshold', () => {
		setFile(1 * HOUR);
		const result = checkBackupAge({path: '/x', warn: 'yesterday', crit: 0});
		expect(result.code).toBe(3);
		expect(result.message).toContain(
			'UNKNOWN: warn must be a positive number of hours; crit must be a positive number of hours',
		);
	});

	test('a blank threshold falls back to the default instead of erroring', () => {
		setFile(30 * HOUR);
		const result = checkBackupAge({path: '/x', warn: '  ', crit: 50});
		expect(result.code).toBe(1);
	});

	test('ages under an hour are reported in minutes', () => {
		setFile(5 * 60 * 1000);
		const result = checkBackupAge({path: '/x'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('5 min old');
	});

	test('a whitespace-only path is treated as missing', () => {
		expect(checkBackupAge({path: '   '}).code).toBe(3);
	});

	test('an unreadable path reports the thrown value when it is not an Error', () => {
		fsMock.statSync.mockImplementation(() => {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw 'EACCES: permission denied';
		});
		const result = checkBackupAge({path: '/var/backups/dump.gz'});
		expect(result.code).toBe(2);
		expect(result.message).toContain(
			'not readable - EACCES: permission denied',
		);
	});

	test('a directory whose listing fails is UNKNOWN', () => {
		fsMock.statSync.mockReturnValue(stat({isDirectory: () => true}) as never);
		fsMock.readdirSync.mockImplementation(() => {
			throw new Error('EACCES: permission denied, opendir');
		});
		const result = checkBackupAge({path: '/backups'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('no regular files inside /backups');
	});

	test('directories and unreadable entries inside a directory are skipped', () => {
		const now = Date.now();
		fsMock.statSync.mockImplementation((path) => {
			const p = String(path);
			if (p === '/backups') {
				return stat({isDirectory: () => true}) as never;
			}
			if (p === '/backups/sub') {
				return stat({isDirectory: () => true, isFile: () => false}) as never;
			}
			if (p === '/backups/gone.gz') {
				throw new Error('ENOENT: entry vanished');
			}
			return stat({mtimeMs: now - 10 * HOUR}) as never;
		});
		fsMock.readdirSync.mockReturnValue([
			'sub',
			'gone.gz',
			'first.gz',
			'second.gz',
		] as never);
		const result = checkBackupAge({path: '/backups'});
		expect(result.code).toBe(0);
		expect(result.message).toContain('/backups/first.gz');
	});

	test('a directory holding only subdirectories is UNKNOWN', () => {
		fsMock.statSync.mockImplementation((path) =>
			String(path) === '/backups'
				? (stat({isDirectory: () => true}) as never)
				: (stat({isDirectory: () => true, isFile: () => false}) as never),
		);
		fsMock.readdirSync.mockReturnValue(['daily', 'weekly'] as never);
		expect(checkBackupAge({path: '/backups'}).code).toBe(3);
	});

	test('age exactly at warn is WARNING and exactly at crit is CRITICAL', () => {
		setFile(26 * HOUR);
		expect(checkBackupAge({path: '/x', warn: 26, crit: 50}).code).toBe(1);
		setFile(50 * HOUR);
		expect(checkBackupAge({path: '/x', warn: 26, crit: 50}).code).toBe(2);
	});

	test('a future mtime reports its magnitude and keeps the thresholds', () => {
		setFile(-30 * 60 * 1000);
		const result = checkBackupAge({path: '/x', warn: 26, crit: 50});
		expect(result.code).toBe(3);
		expect(result.message).toContain('30 min in the future');
		const perf = result.performanceData ?? [];
		expect(perf).toHaveLength(1);
		expect(perf[0]).toMatchObject({
			label: 'backup_age_seconds',
			value: 'U',
			uom: 's',
			warn: String(26 * 3600),
			crit: String(50 * 3600),
		});
	});

	test('the size of the resolved file is reported in perfdata', () => {
		setFile(1 * HOUR, 1_000_000);
		const perf = checkBackupAge({path: '/x'}).performanceData ?? [];
		expect(perf.find((p) => p.label === 'backup_size_bytes')?.value).toBe(
			1_000_000,
		);
		expect(checkBackupAge({path: '/x'}).message).toContain('977 KiB');
	});
});
