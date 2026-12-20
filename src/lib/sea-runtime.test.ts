describe('isSeaRuntime', () => {
	const runProbe = (): boolean => {
		let fn: (() => boolean) | undefined;
		jest.isolateModules(() => {
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			fn = require('./sea-runtime').isSeaRuntime;
		});
		if (!fn) {
			throw new Error('isSeaRuntime did not load');
		}
		return fn();
	};

	afterEach(() => {
		jest.dontMock('node:sea');
		jest.resetModules();
	});

	test('reports false outside a binary', () => {
		jest.doMock('node:sea', () => ({isSea: () => false}), {virtual: true});
		expect(runProbe()).toBe(false);
	});

	test('reports true inside a binary', () => {
		jest.doMock('node:sea', () => ({isSea: () => true}), {virtual: true});
		expect(runProbe()).toBe(true);
	});

	// Older or non-Node runtimes may expose the module without the API, and the
	// probe must degrade to "not a binary" rather than crash the CLI.
	test('reports false when the module has no isSea function', () => {
		jest.doMock('node:sea', () => ({}), {virtual: true});
		expect(runProbe()).toBe(false);
	});

	test('reports false when the module cannot be loaded', () => {
		jest.doMock(
			'node:sea',
			() => {
				throw new Error('module unavailable');
			},
			{virtual: true},
		);
		expect(runProbe()).toBe(false);
	});
});
