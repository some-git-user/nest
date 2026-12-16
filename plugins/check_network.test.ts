import {checkNetwork, isSafeInterfaceName, meta} from './check_network';

jest.mock('fs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsMock = require('fs') as jest.Mocked<typeof import('fs')>;

type Sysfs = Record<string, string>;

const base = (ifaces: string[]): Sysfs => {
	const files: Sysfs = {};
	for (const name of ifaces) {
		files[`/sys/class/net/${name}/operstate`] = 'up';
		files[`/sys/class/net/${name}/statistics/rx_bytes`] = '1000';
		files[`/sys/class/net/${name}/statistics/tx_bytes`] = '2000';
	}
	return files;
};

const install = (
	files: Sysfs,
	dirEntries: string[],
	extraPaths: string[] = [],
): void => {
	fsMock.existsSync.mockImplementation((path) =>
		typeof path === 'string'
			? path in files || path === '/sys/class/net' || extraPaths.includes(path)
			: false,
	);
	fsMock.readFileSync.mockImplementation((path) => {
		const key = String(path);
		if (key in files) {
			return files[key];
		}
		throw new Error(`ENOENT: ${key}`);
	});
	fsMock.readdirSync.mockReturnValue(dirEntries as never);
};

describe('check_network', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	test('exposes usage for http and shell clients', () => {
		expect(meta.usage.http).toContain('/plugins/check-network');
		expect(meta.usage.shell).toContain('./check_nest.sh check-network');
	});

	test('OK when every interface is up', () => {
		install(base(['eno1', 'br0']), ['eno1', 'br0']);
		const result = checkNetwork({});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 2/2 interface(s) up');
	});

	test('CRITICAL when an interface is down', () => {
		const files = base(['eno1', 'eno2']);
		files['/sys/class/net/eno2/operstate'] = 'down';
		install(files, ['eno1', 'eno2']);
		const result = checkNetwork({});
		expect(result.code).toBe(2);
		expect(result.message).toContain('eno2: down');
	});

	test('lowerlayerdown is not treated as up', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/operstate'] = 'lowerlayerdown';
		install(files, ['eno1']);
		expect(checkNetwork({}).code).toBe(2);
	});

	test('requireLinkUp=false reports without alerting', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/operstate'] = 'down';
		install(files, ['eno1']);
		expect(checkNetwork({requireLinkUp: false}).code).toBe(0);
	});

	test('expect pairs override the default up requirement', () => {
		const files = base(['eno1', 'eno2']);
		files['/sys/class/net/eno2/operstate'] = 'down';
		install(files, ['eno1', 'eno2']);
		const result = checkNetwork({expect: 'eno1=up,eno2=down'});
		expect(result.code).toBe(0);
	});

	test('expect mismatch is CRITICAL even when the link is up', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({expect: 'eno1=down'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('eno1: up (expected down)');
	});

	test('a requested interface that does not exist is CRITICAL', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({interfaces: 'eno1,ghost0'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('ghost0: missing');
	});

	test('loopback reports operstate=unknown but has carrier, so it is up', () => {
		install(
			{
				'/sys/class/net/lo/operstate': 'unknown',
				'/sys/class/net/lo/carrier': '1',
			},
			['lo'],
		);
		const result = checkNetwork({interfaces: 'lo'});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1/1 interface(s) up');
	});

	test('an interface with neither operstate=up nor carrier is down', () => {
		install(
			{
				'/sys/class/net/veth0/operstate': 'unknown',
				'/sys/class/net/veth0/carrier': '0',
			},
			['veth0'],
		);
		const result = checkNetwork({interfaces: 'veth0'});
		expect(result.code).toBe(2);
		expect(result.message).toContain('veth0: no-carrier');
	});

	test('UNKNOWN when no interface exists at all', () => {
		install({}, []);
		fsMock.readdirSync.mockImplementation(() => {
			throw new Error('ENOENT');
		});
		const result = checkNetwork({});
		expect(result.code).toBe(3);
	});

	test('emits link flag plus monotonic counters', () => {
		install(base(['eno1']), ['eno1']);
		const perf = checkNetwork({interfaces: 'eno1'}).performanceData ?? [];
		expect(perf).toEqual(
			expect.arrayContaining([
				expect.objectContaining({label: 'link_eno1', value: 1, uom: ''}),
				expect.objectContaining({label: 'rx_eno1', value: 1000, uom: 'c'}),
				expect.objectContaining({label: 'tx_eno1', value: 2000, uom: 'c'}),
			]),
		);
	});

	test('missing counters are omitted rather than emitted as zero', () => {
		const files: Sysfs = {'/sys/class/net/eno1/operstate': 'up'};
		install(files, ['eno1']);
		const labels =
			checkNetwork({interfaces: 'eno1'}).performanceData?.map((p) => p.label) ??
			[];
		expect(labels).toEqual(['link_eno1']);
	});

	test('a counter file that is not a number is omitted, not emitted as NaN', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/statistics/rx_bytes'] = '-';
		files['/sys/class/net/eno1/statistics/tx_bytes'] = 'n/a';
		install(files, ['eno1']);
		const labels =
			checkNetwork({interfaces: 'eno1'}).performanceData?.map((p) => p.label) ??
			[];
		expect(labels).toEqual(['link_eno1']);
	});

	test('negotiated speed is emitted as a bare number', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/speed'] = '1000\n';
		install(files, ['eno1']);
		const result = checkNetwork({interfaces: 'eno1'});
		expect(result.code).toBe(0);
		expect(result.performanceData).toContainEqual(
			expect.objectContaining({label: 'speed_eno1', value: 1000, uom: ''}),
		);
	});

	test('speed -1 (driver has no link) is omitted', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/speed'] = '-1';
		install(files, ['eno1']);
		const labels =
			checkNetwork({interfaces: 'eno1'}).performanceData?.map((p) => p.label) ??
			[];
		expect(labels).not.toContain('speed_eno1');
	});

	test('a non-numeric speed is omitted', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/speed'] = 'unknown';
		install(files, ['eno1']);
		const labels =
			checkNetwork({interfaces: 'eno1'}).performanceData?.map((p) => p.label) ??
			[];
		expect(labels).not.toContain('speed_eno1');
	});

	test('interface names are validated before any filesystem access', () => {
		expect(isSafeInterfaceName('eno1')).toBe(true);
		expect(isSafeInterfaceName('net.0')).toBe(true);
		expect(isSafeInterfaceName('eth..0')).toBe(false);
		expect(isSafeInterfaceName('../escape')).toBe(false);
		expect(isSafeInterfaceName('/etc/passwd')).toBe(false);
		expect(isSafeInterfaceName('')).toBe(false);
	});

	test('path traversal in interfaces is UNKNOWN and reads nothing', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({interfaces: '../../etc/passwd'});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: invalid interface name(s): ../../etc/passwd',
		);
		expect(fsMock.readFileSync).not.toHaveBeenCalled();
	});

	test('path traversal in expect is UNKNOWN too', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({expect: 'eno1=up,..=up'});
		expect(result.code).toBe(3);
		expect(result.message).toContain('invalid interface name(s): ..');
	});

	test('expect-only interfaces are inspected as well', () => {
		const files = base(['eno1', 'br0']);
		files['/sys/class/net/br0/operstate'] = 'down';
		install(files, ['eno1', 'br0']);
		const result = checkNetwork({
			interfaces: 'eno1',
			expect: 'eno1=up,br0=down',
		});
		expect(result.code).toBe(0);
		const labels = result.performanceData?.map((p) => p.label) ?? [];
		expect(labels).toEqual(expect.arrayContaining(['link_eno1', 'link_br0']));
	});

	test('UNKNOWN when none of the requested interfaces exist', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({interfaces: 'ghost0,ghost1'});
		expect(result.code).toBe(3);
		expect(result.message).toBe(
			'UNKNOWN: none of the requested interfaces exist (ghost0, ghost1)',
		);
	});

	test('a partially missing set still reports the live interfaces', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/operstate'] = 'down';
		install(files, ['eno1']);
		const result = checkNetwork({interfaces: 'eno1,ghost0'});
		expect(result.code).toBe(2);
		expect(result.message).toBe('CRITICAL: ghost0: missing, eno1: down');
	});

	test('an interface without operstate but present in sysfs is still read', () => {
		install(
			{
				'/sys/class/net/veth9/carrier': '1',
				'/sys/class/net/veth9/statistics/rx_bytes': '42',
			},
			['veth9'],
			['/sys/class/net/veth9'],
		);
		const result = checkNetwork({interfaces: 'veth9'});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1/1 interface(s) up');
	});

	test('a literal expect state matches operstate exactly', () => {
		const files = base(['bond0']);
		files['/sys/class/net/bond0/operstate'] = 'dormant';
		install(files, ['bond0']);
		const dormant = checkNetwork({
			interfaces: 'bond0',
			expect: 'bond0=dormant',
			requireLinkUp: false,
		});
		expect(dormant.code).toBe(0);

		files['/sys/class/net/bond0/operstate'] = 'up';
		const wrong = checkNetwork({
			interfaces: 'bond0',
			expect: 'bond0=dormant',
			requireLinkUp: false,
		});
		expect(wrong.code).toBe(2);
		expect(wrong.message).toBe('CRITICAL: bond0: up (expected dormant)');
	});

	test('expect=down on a carrier-only interface reports up in the verdict', () => {
		install(
			{
				'/sys/class/net/lo/operstate': 'unknown',
				'/sys/class/net/lo/carrier': '1',
			},
			['lo'],
		);
		const result = checkNetwork({interfaces: 'lo', expect: 'lo=down'});
		expect(result.code).toBe(2);
		expect(result.message).toBe('CRITICAL: lo: up (expected down)');
	});

	test('expect=up is satisfied by carrier alone', () => {
		install(
			{
				'/sys/class/net/lo/operstate': 'unknown',
				'/sys/class/net/lo/carrier': '1',
			},
			['lo'],
		);
		expect(checkNetwork({interfaces: 'lo', expect: 'lo=up'}).code).toBe(0);
	});

	test('requireLinkUp accepts the string form the API sends', () => {
		const files = base(['eno1']);
		files['/sys/class/net/eno1/operstate'] = 'down';
		install(files, ['eno1']);
		expect(checkNetwork({requireLinkUp: 'true'}).code).toBe(2);
	});

	test('expect entries without an equals sign are ignored', () => {
		install(base(['eno1']), ['eno1']);
		const result = checkNetwork({expect: 'eno1'});
		expect(result.code).toBe(0);
		expect(result.message).toBe('OK: 1/1 interface(s) up');
	});
});
