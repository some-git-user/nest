/**
 * Tests for Server Preload Module
 *
 * Note: This is a preload entry point that has significant side effects.
 * The tests here verify the module structure and logging behavior.
 */

// Add moduleNameMapper for ssh2-preload
jest.mock('ssh2', () => ({}), {virtual: true});

describe('server-preload', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	describe('module structure', () => {
		test('calls setupSsh2Interception', () => {
			const mockSetupSsh2Interception = jest.fn();

			jest.doMock('ssh2', () => ({}), {virtual: true});
			jest.doMock(
				'./preload/ssh2-preload.js',
				() => ({
					setupSsh2Interception: mockSetupSsh2Interception,
				}),
				{virtual: true},
			);
			jest.doMock(
				'./cli/dispatch.js',
				() => ({
					runCli: jest.fn(() => false),
				}),
				{virtual: true},
			);
			jest.doMock('./server', () => ({}), {virtual: true});

			jest.isolateModules(() => {
				// eslint-disable-next-line @typescript-eslint/no-require-imports
				require('./server-preload');
			});

			expect(mockSetupSsh2Interception).toHaveBeenCalledTimes(1);
		});

		// Loading the config module validates the config file and throws when its
		// ownership is wrong. That throw happens while dispatch is being required,
		// so without this boundary the operator gets a stack trace into the bundle
		// instead of the reason and the sudo remedy.
		test('reports a config load failure readably and exits 1', () => {
			const consoleErrors: string[] = [];
			// Built from the real class so the sudo advice is exercised through the
			// same shape config/env throws.
			const {InsecureFileError} = require('./lib/file-security') as {
				InsecureFileError: new (
					message: string,
					reason: 'owner-mismatch' | 'group-or-other-writable',
				) => Error;
			};
			const mockError = new InsecureFileError(
				'Insecure config file ownership for /etc/nest/nest.conf: owner uid 0 does not match process uid 1000',
				'owner-mismatch',
			);
			const exitError = new Error('process.exit');
			const mockExit = jest.spyOn(process, 'exit').mockImplementation((() => {
				throw exitError;
			}) as never);
			const errorSpy = jest
				.spyOn(console, 'error')
				.mockImplementation((line: string) => {
					consoleErrors.push(line);
				});

			jest.doMock('ssh2', () => ({}), {virtual: true});
			jest.doMock(
				'./preload/ssh2-preload.js',
				() => ({setupSsh2Interception: jest.fn()}),
				{virtual: true},
			);
			jest.doMock(
				'./cli/dispatch.js',
				() => {
					throw mockError;
				},
				{virtual: true},
			);

			expect(() => {
				jest.isolateModules(() => {
					// eslint-disable-next-line @typescript-eslint/no-require-imports
					require('./server-preload');
				});
			}).toThrow(exitError);

			const text = consoleErrors.join('\n');
			expect(text).toContain('Insecure config file ownership');
			expect(text).toContain('run this command with sudo');
			expect(process.exitCode).toBe(1);
			expect(mockExit).toHaveBeenCalledWith(1);

			errorSpy.mockRestore();
			mockExit.mockRestore();
			process.exitCode = undefined;
		});

		// A rejected config path fails identically for root, so sudo advice would
		// point the operator at something that was never the cause.
		test('does not suggest sudo for a failure sudo cannot fix', () => {
			const consoleErrors: string[] = [];
			const exitError = new Error('process.exit');
			const mockExit = jest.spyOn(process, 'exit').mockImplementation((() => {
				throw exitError;
			}) as never);
			const errorSpy = jest
				.spyOn(console, 'error')
				.mockImplementation((line: string) => {
					consoleErrors.push(line);
				});

			jest.doMock('ssh2', () => ({}), {virtual: true});
			jest.doMock(
				'./preload/ssh2-preload.js',
				() => ({setupSsh2Interception: jest.fn()}),
				{virtual: true},
			);
			jest.doMock(
				'./cli/dispatch.js',
				() => {
					throw new Error(
						'Config file path not in allowed directory: /tmp/x.conf',
					);
				},
				{virtual: true},
			);

			expect(() => {
				jest.isolateModules(() => {
					// eslint-disable-next-line @typescript-eslint/no-require-imports
					require('./server-preload');
				});
			}).toThrow(exitError);

			const text = consoleErrors.join('\n');
			expect(text).toContain('Config file path not in allowed directory');
			expect(text).not.toContain('sudo');
			expect(process.exitCode).toBe(1);

			errorSpy.mockRestore();
			mockExit.mockRestore();
			process.exitCode = undefined;
		});

		test('reports a non-Error config failure without crashing', () => {
			const consoleErrors: string[] = [];
			const exitError = new Error('process.exit');
			const mockExit = jest.spyOn(process, 'exit').mockImplementation((() => {
				throw exitError;
			}) as never);
			const errorSpy = jest
				.spyOn(console, 'error')
				.mockImplementation((line: string) => {
					consoleErrors.push(line);
				});

			jest.doMock('ssh2', () => ({}), {virtual: true});
			jest.doMock(
				'./preload/ssh2-preload.js',
				() => ({setupSsh2Interception: jest.fn()}),
				{virtual: true},
			);
			jest.doMock(
				'./cli/dispatch.js',
				() => {
					// eslint-disable-next-line @typescript-eslint/no-throw-literal
					throw 'bare string failure';
				},
				{virtual: true},
			);

			expect(() => {
				jest.isolateModules(() => {
					// eslint-disable-next-line @typescript-eslint/no-require-imports
					require('./server-preload');
				});
			}).toThrow(exitError);

			expect(consoleErrors.join('\n')).toContain('bare string failure');

			errorSpy.mockRestore();
			mockExit.mockRestore();
			process.exitCode = undefined;
		});

		test('exits without starting the server when runCli handles a command', () => {
			const mockSetupSsh2Interception = jest.fn();
			const serverRequireMarker = jest.fn();
			process.exitCode = undefined;
			// process.exit never returns in production; throwing here models that so
			// the require('./server') line below it is never reached.
			const exitError = new Error('process.exit');
			const mockExit = jest.spyOn(process, 'exit').mockImplementation((() => {
				throw exitError;
			}) as never);

			jest.doMock('ssh2', () => ({}), {virtual: true});
			jest.doMock(
				'./preload/ssh2-preload.js',
				() => ({
					setupSsh2Interception: mockSetupSsh2Interception,
				}),
				{virtual: true},
			);
			jest.doMock(
				'./cli/dispatch.js',
				() => ({
					runCli: jest.fn(() => true),
				}),
				{virtual: true},
			);
			jest.doMock('./server', () => {
				serverRequireMarker();
				return {};
			});

			expect(() => {
				jest.isolateModules(() => {
					// eslint-disable-next-line @typescript-eslint/no-require-imports
					require('./server-preload');
				});
			}).toThrow(exitError);

			expect(mockExit).toHaveBeenCalledWith(0);
			expect(serverRequireMarker).not.toHaveBeenCalled();
			mockExit.mockRestore();
		});
	});
});
