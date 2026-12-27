import { fileURLToPath } from 'url';

import test from 'tape';

import { runAction } from './index/run.mjs';

/** @import { RunResult } from './index/run.mjs' */
/** @import { Test } from 'tape' */

/* eslint camelcase: 0 */

const script = fileURLToPath(new URL('../../../node/matrix/index.mjs', import.meta.url));
const nockSetup = new URL('index/nock-setup.mjs', import.meta.url).href;

const allFetched = 'NOCK_PENDING=[]';
const noneFetched = 'NOCK_PENDING=["GET https://raw.githubusercontent.com:443/ljharb/actions/nodejs/index.json","GET https://raw.githubusercontent.com:443/ljharb/actions/iojs/index.json"]';

const eventPayload = { action: 'opened', number: 42 };

/** @type {(inputs: Record<string, string>, mode?: string, nvmOnly?: string) => RunResult} */
function run(inputs, mode = 'ok', nvmOnly = '') {
	return runAction(script, {
		inputs,
		imports: [nockSetup],
		env: { NODE_MATRIX_NOCK: mode, NVM_ONLY: nvmOnly },
		eventPayload,
	});
}

/** @type {(t: Test, result: RunResult, message: string) => void} */
function assertFailure(t, result, message) {
	t.equal(result.status, 1, 'exits with failure');
	t.ok(result.stdout.includes(`::error::${message}`), `reports error: ${message}`);
	t.deepEqual(result.outputs, {}, 'sets no outputs');
	t.ok(result.stderr.includes(noneFetched), 'makes no network requests');
}

/** @type {(t: Test, result: RunResult) => { requireds: unknown, optionals: unknown }} */
function parsedOutputs(t, result) {
	t.equal(result.status, 0, 'exits successfully');
	t.deepEqual(Object.keys(result.outputs).sort(), ['optionals', 'requireds'], 'sets exactly `requireds` and `optionals`');
	t.ok(result.stdout.includes(`requireds: ${result.outputs.requireds}`), 'logs `requireds`');
	t.ok(result.stdout.includes(`optionals: ${result.outputs.optionals}`), 'logs `optionals`');
	t.ok(result.stdout.includes(`The event payload: ${JSON.stringify(eventPayload, null, '\t')}`), 'logs the event payload');
	return {
		requireds: JSON.parse(result.outputs.requireds),
		optionals: JSON.parse(result.outputs.optionals),
	};
}

test('node/matrix: input validation', (t) => {
	t.test('`envs` and `versionsAsRoot` together', (st) => {
		assertFailure(st, run({ envs: '{"A":"1"}', versionsAsRoot: 'true', preset: '>= 20' }), '`envs` and `versionsAsRoot` are mutually exclusive');
		st.end();
	});

	t.test('invalid `envs` JSON', (st) => {
		const result = run({ envs: '{nope', preset: '>= 20' });
		st.equal(result.status, 1, 'exits with failure');
		st.match(result.stdout, /::error::.*JSON/, 'reports the JSON parse error');
		st.deepEqual(result.outputs, {}, 'sets no outputs');
		st.end();
	});

	t.test('`preset` with `requireds`', (st) => {
		assertFailure(st, run({ preset: '>= 20', requireds: '>= 20' }), 'if `preset` is provided, `requireds` and `optionals` must not be');
		st.end();
	});

	t.test('`preset` with `optionals`', (st) => {
		assertFailure(st, run({ preset: '>= 20', optionals: '>= 20' }), 'if `preset` is provided, `requireds` and `optionals` must not be');
		st.end();
	});

	t.test('`notable` without `preset`', (st) => {
		assertFailure(st, run({ requireds: '>= 20', optionals: '< 20', notable: '^22' }), '`notable` may only be provided if `preset` is provided');
		st.end();
	});

	t.test('invalid `type`', (st) => {
		assertFailure(st, run({ preset: '>= 20', type: 'patches' }), '`type` must be "majors" or "minors"');
		st.end();
	});

	t.test('invalid `preset`', (st) => {
		assertFailure(st, run({ preset: 'not a range' }), '`preset`, if provided, must be a valid semver range, or one of: `0.x, iojs` (got `not a range`');
		st.end();
	});

	t.test('invalid `requireds`', (st) => {
		assertFailure(st, run({ requireds: 'not a range', optionals: '< 20' }), '`requireds` and `optionals` must both be valid semver ranges');
		st.end();
	});

	t.test('invalid `optionals`', (st) => {
		assertFailure(st, run({ requireds: '>= 20', optionals: 'not a range' }), '`requireds` and `optionals` must both be valid semver ranges');
		st.end();
	});

	t.test('`0.x` preset with a `type`', (st) => {
		assertFailure(st, run({ preset: '0.x', type: 'majors' }), 'the `0.x` preset is incompatible with `type`');
		st.end();
	});

	t.end();
});

test('node/matrix: `empty`', (t) => {
	t.test('default key', (st) => {
		const result = run({ empty: 'true', preset: 'not validated when empty' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': [] },
			optionals: { 'node-version': [] },
		}, 'outputs empty lists under `node-version`');
		st.ok(result.stderr.includes(noneFetched), 'makes no network requests');
		st.end();
	});

	t.test('with `envs` and a custom key', (st) => {
		const result = run({ empty: 'true', envs: '{"FOO":"bar"}', version_key: 'node' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { envs: { FOO: 'bar' }, node: [] },
			optionals: { envs: { FOO: 'bar' }, node: [] },
		}, 'outputs `envs` alongside the empty lists under the custom key');
		st.end();
	});

	t.test('with `versionsAsRoot`', (st) => {
		const result = run({ empty: 'true', versionsAsRoot: 'true' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: [],
			optionals: [],
		}, 'outputs bare empty arrays');
		st.end();
	});

	t.test('`empty` other than `true` is ignored', (st) => {
		const result = run({ empty: 'yes', preset: '0.x' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': ['0.12', '0.10', '0.8'] },
			optionals: { 'node-version': ['0.11', '0.9'] },
		}, 'computes the preset');
		st.end();
	});

	t.end();
});

test('node/matrix: presets', (t) => {
	t.test('`0.x`', (st) => {
		const result = run({ preset: '0.x' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': ['0.12', '0.10', '0.8'] },
			optionals: { 'node-version': ['0.11', '0.9'] },
		}, 'outputs the hardcoded 0.x versions');
		st.ok(result.stderr.includes(allFetched), 'still fetches both version indexes, to compute `notable`');
		st.end();
	});

	t.test('`iojs`', (st) => {
		const result = run({ preset: 'iojs' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': ['3.3', '2.5', '1.8'] },
			optionals: { 'node-version': ['1.0'] },
		}, 'outputs io.js versions');
		st.ok(result.stderr.includes(allFetched), 'fetches both version indexes');
		st.end();
	});

	t.test('semver range, `majors`', (st) => {
		const result = run({ preset: '>= 0.8', type: 'majors' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': ['24', '22', '20', '3', '2', '1', '0.12', '0.10', '0.8'] },
			optionals: { 'node-version': ['0.11', '0.9'] },
		}, 'outputs majors');
		st.ok(result.stderr.includes(allFetched), 'fetches both version indexes');
		st.end();
	});

	t.test('semver range, `minors`, `notable`, `fullSemver`, versionsAsRoot', (st) => {
		const result = run({
			preset: '>= 20',
			type: 'minors',
			notable: '^22',
			fullSemver: 'true',
			versionsAsRoot: 'true',
		});
		/*
		 * This asserts current, apparently buggy, behavior: `addNotable` in versions.mjs always calls `getReqOpts` with `fullSemver` false,
		 * so the notable version stays major.minor (`22.4`) next to its full-semver form (`22.4.0`), producing a mixed-precision duplicate.
		 */
		st.deepEqual(parsedOutputs(st, result), {
			requireds: ['24.1.0', '22.4', '22.4.0', '20.1.0'],
			optionals: ['24.0.0', '20.0.0'],
		}, 'outputs full semver minors at the root, plus notable versions (currently not full semver, so `22.4` duplicates `22.4.0`)');
		st.end();
	});

	t.end();
});

test('node/matrix: `requireds` and `optionals`', (t) => {
	t.test('minors (default type)', (st) => {
		const result = run({ requireds: '>= 20', optionals: '< 20' });
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': ['24.1', '24.0', '22.4', '20.1', '20.0', '3.3', '2.5', '1.8', '1.0', '0.12', '0.11', '0.10', '0.9', '0.8'] },
			optionals: { 'node-version': [] },
		}, 'outputs every matching minor as required');
		st.ok(result.stderr.includes(allFetched), 'fetches both version indexes');
		st.end();
	});

	t.test('majors, with `envs`', (st) => {
		const result = run({
			requireds: '>= 22',
			optionals: '^20',
			type: 'majors',
			envs: '{"X":"y"}',
		});
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { envs: { X: 'y' }, 'node-version': ['24', '22'] },
			optionals: { envs: { X: 'y' }, 'node-version': ['20'] },
		}, 'outputs majors with `envs`');
		st.end();
	});

	t.test('no inputs at all', (st) => {
		const result = run({});
		st.deepEqual(parsedOutputs(st, result), {
			requireds: { 'node-version': [] },
			optionals: { 'node-version': [] },
		}, 'empty ranges are valid, and match nothing');
		st.ok(result.stderr.includes(allFetched), 'fetches both version indexes');
		st.end();
	});

	t.test('version index fetch failure', (st) => {
		const result = run({ requireds: '>= 20', optionals: '< 20' }, 'fail');
		st.equal(result.status, 1, 'exits with failure');
		st.ok(result.stderr.includes('Error fetching and parsing JSON from `https://raw.githubusercontent.com/ljharb/actions/nodejs/index.json`'), 'logs which URL failed');
		st.ok(result.stdout.includes('::error::'), 'reports a failure');
		st.deepEqual(result.outputs, {}, 'sets no outputs');
		st.ok(result.stderr.includes(allFetched), 'each index is requested once, plus once per retry');
		st.end();
	});

	t.test('a transient version index fetch failure is retried', (st) => {
		const inputs = { requireds: '>= 20', optionals: '< 20' };
		const result = run(inputs, 'flaky');
		st.deepEqual(parsedOutputs(st, result), parsedOutputs(st, run(inputs)), 'outputs what it does without a failure');
		st.ok(result.stderr.includes('Error fetching and parsing JSON from `https://raw.githubusercontent.com/ljharb/actions/nodejs/index.json`'), 'logs which URL failed');
		st.match(result.stderr, /retrying in 1000ms after: Parse error: SyntaxError: /, 'logs the retry of an unparseable response');
		st.match(result.stderr, /retrying in 1000ms after: Error: socket hang up/, 'logs the retry of a request error');
		st.ok(result.stderr.includes(allFetched), 'each index is requested again');
		st.end();
	});

	t.end();
});

test('node/matrix: `NVM_ONLY`', (t) => {
	t.test('invalid values', (st) => {
		[
			'beta',
			',alpha',
			'alpha,',
			'alpha,,lts',
			'alpha, lts',
			'ALPHA',
		].forEach((value) => {
			assertFailure(st, run({ preset: '>= 20' }, 'alpha', value), `Invalid \`$NVM_ONLY\` value "${value}": it must be a comma-separated list of any of: alpha, lts, non-lts, iojs`);
		});
		st.end();
	});

	t.test('unset or empty: every category but `alpha`', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '>= 20', type: 'minors', versionsAsRoot: 'true' }, 'alpha')), {
			requireds: ['26.1', '24.1', '22.4'],
			optionals: ['26.0', '24.0'],
		}, 'no Alphas, even though the range includes them with `includePrerelease`');
		st.end();
	});

	t.test('`alpha`, minors', (st) => {
		const result = run({ preset: '*', type: 'minors', versionsAsRoot: 'true' }, 'alpha', 'alpha');
		st.deepEqual(parsedOutputs(st, result), {
			requireds: ['27.0.0-alpha.1.0'],
			optionals: ['27.0.0-alpha.0.10', '27.0.0-alpha.0.3', '27.0.0-alpha.0.1', '27.0.0-alpha.0.0'],
		}, 'one entry per Alpha minor, sorted numerically: the latest required, the rest optional');
		st.ok(result.stderr.includes(allFetched), 'fetches both version indexes');
		st.end();
	});

	t.test('`alpha`, minors, `requireds` only', (st) => {
		st.deepEqual(parsedOutputs(st, run({ requireds: '>= 27.0.0-alpha.0.1.0', type: 'minors', versionsAsRoot: 'true' }, 'alpha', 'alpha')), {
			requireds: ['27.0.0-alpha.1.0', '27.0.0-alpha.0.10', '27.0.0-alpha.0.3', '27.0.0-alpha.0.1'],
			optionals: [],
		}, 'every Alpha minor in range is required');
		st.end();
	});

	t.test('`alpha`, minors, `fullSemver`', (st) => {
		st.deepEqual(parsedOutputs(st, run({
			preset: '>= 20',
			type: 'minors',
			fullSemver: 'true',
			versionsAsRoot: 'true',
		}, 'alpha', 'alpha')), {
			requireds: ['27.0.0-alpha.1.0.0'],
			optionals: ['27.0.0-alpha.0.10.0', '27.0.0-alpha.0.3.0', '27.0.0-alpha.0.1.0', '27.0.0-alpha.0.0.0'],
		}, 'each Alpha minor as a full Alpha version');
		st.end();
	});

	t.test('`alpha`, minors, `notable`', (st) => {
		st.deepEqual(parsedOutputs(st, run({
			preset: '*',
			type: 'minors',
			notable: '27.0.0-alpha.0.3.0',
			versionsAsRoot: 'true',
		}, 'alpha', 'alpha')), {
			requireds: ['27.0.0-alpha.1.0', '27.0.0-alpha.0.3'],
			optionals: ['27.0.0-alpha.0.10', '27.0.0-alpha.0.1', '27.0.0-alpha.0.0'],
		}, 'a notable Alpha minor is required');
		st.end();
	});

	t.test('`alpha`, majors', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '*', type: 'majors', versionsAsRoot: 'true' }, 'alpha', 'alpha')), {
			requireds: ['27'],
			optionals: [],
		}, 'the node major of the Alphas');
		st.end();
	});

	t.test('`alpha`, majors, `fullSemver`', (st) => {
		st.deepEqual(parsedOutputs(st, run({
			preset: '*',
			type: 'majors',
			fullSemver: 'true',
			versionsAsRoot: 'true',
		}, 'alpha', 'alpha')), {
			requireds: ['27.0.0-alpha.0.0.0'],
			optionals: [],
		}, 'a major with only Alphas, as its earliest Alpha minor, since it has no `27.0.0`');
		st.deepEqual(parsedOutputs(st, run({
			preset: '>= 26',
			type: 'majors',
			fullSemver: 'true',
			versionsAsRoot: 'true',
		}, 'alpha', 'non-lts')), {
			requireds: ['26.0.0'],
			optionals: [],
		}, 'a major with releases, as before');
		st.end();
	});

	t.test('repeated categories', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '*', type: 'majors', versionsAsRoot: 'true' }, 'alpha', 'alpha,alpha')), {
			requireds: ['27'],
			optionals: [],
		}, 'like `nvm`, a repeated category is the same as one');
		st.end();
	});

	t.test('`alpha`, a range that excludes the Alphas’ release', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '< 27', type: 'minors', versionsAsRoot: 'true' }, 'alpha', 'alpha')), {
			requireds: [],
			optionals: [],
		}, 'an Alpha of 27 does not satisfy `< 27`');
		st.end();
	});

	t.test('`alpha,non-lts`', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '>= 26', type: 'minors', versionsAsRoot: 'true' }, 'alpha', 'alpha,non-lts')), {
			requireds: ['27.0.0-alpha.1.0', '26.1'],
			optionals: ['27.0.0-alpha.0.10', '27.0.0-alpha.0.3', '27.0.0-alpha.0.1', '27.0.0-alpha.0.0', '26.0'],
		}, 'Alphas and non-LTS versions');
		st.end();
	});

	t.test('`lts`', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '*', type: 'minors', versionsAsRoot: 'true' }, 'alpha', 'lts')), {
			requireds: ['24.1', '22.4'],
			optionals: [],
		}, 'only LTS versions');
		st.end();
	});

	t.test('`iojs`', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '*', type: 'majors', versionsAsRoot: 'true' }, 'alpha', 'iojs')), {
			requireds: ['3', '2', '1'],
			optionals: [],
		}, 'only io.js versions');
		st.end();
	});

	t.test('`0.x` preset', (st) => {
		st.deepEqual(parsedOutputs(st, run({ preset: '0.x', versionsAsRoot: 'true' }, 'alpha', 'non-lts')), {
			requireds: ['0.12', '0.10', '0.8'],
			optionals: ['0.11', '0.9'],
		}, 'with `non-lts`, the 0.x versions');
		st.deepEqual(parsedOutputs(st, run({ preset: '0.x', versionsAsRoot: 'true' }, 'alpha', 'alpha,lts,iojs')), {
			requireds: [],
			optionals: [],
		}, 'without `non-lts`, nothing');
		st.end();
	});

	t.end();
});
