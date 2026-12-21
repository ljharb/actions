import {
	mkdtempSync,
	readdirSync,
	rmSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import test from 'tape';

import { checkRepo, checkSafely } from '../../../fleet/drift/check.mjs';
import {
	isAlongside,
	named,
	normalize,
	placeholders,
	templateFor,
} from '../../../fleet/drift/template.mjs';
import { evalModule, moduleURL } from './helpers/child.mjs';
import {
	alphasWorkflow,
	nodeWorkflow,
	repoState,
	standardWorkflows,
	template,
} from './helpers/states.mjs';
import { versionFixture } from './helpers/versions.mjs';

/** @import { Result } from '../../../fleet/drift/check.mjs' */
/** @import { RepoState } from '../../../fleet/lib/app.mjs' */
/** @import { Config } from '../../../fleet/lib/config.mjs' */

/** @type {(names: string[]) => () => void} */
function overrideEnv(names) {
	/** @type {Map<string, string | undefined>} */
	const originals = new Map(names.map((name) => [name, process.env[name]]));
	return () => {
		originals.forEach((value, name) => {
			if (typeof value === 'string') {
				process.env[name] = value;
			} else {
				delete process.env[name];
			}
		});
	};
}

// every drifted file makes a temp dir for its diff; keep them all under one dir that is removed when this file's tests finish
const fileTemp = mkdtempSync(path.join(tmpdir(), 'fleet-check-test-'));
/** @type {null | (() => void)} */
let restoreFileTemp = null;

test('setup: RUNNER_TEMP for this file', (t) => {
	restoreFileTemp = overrideEnv(['RUNNER_TEMP']);
	process.env.RUNNER_TEMP = fileTemp;
	t.end();
});

/** @type {(workflows: Record<string, boolean> | false) => Config} */
function config(workflows) {
	return { workflows, readme: true, keep: {} };
}

/** @type {(extra: { name: string, text: string | null }[], without?: string[]) => RepoState['workflows']} */
function withWorkflows(extra, without = []) {
	return [...standardWorkflows().filter((f) => !without.includes(f.name)), ...extra];
}

/** @type {(result: Result | null) => Result} */
function present(result) {
	if (!result) {
		throw new Error('expected a result');
	}
	return result;
}

/** @type {(result: Result | null) => Omit<Result, 'drifted'> & { drifted: string[] }} */
function summarize(result) {
	const r = present(result);
	return { ...r, drifted: r.drifted.map((d) => d.name) };
}

test('normalize', (t) => {
	t.equal(normalize('a\r\nb\rc\n'), 'a\nb\nc\n', 'normalizes line endings');
	t.equal(normalize('a  \nb\t\n'), 'a\nb\n', 'strips trailing whitespace');
	t.equal(normalize('a\n\n\n'), 'a\n', 'collapses trailing newlines to one');
	t.equal(normalize('a'), 'a\n', 'adds a final newline');
	t.equal(normalize(''), '\n', 'empty');
	t.equal(normalize('  a\n\n  b'), '  a\n\n  b\n', 'keeps leading indentation and inner blank lines');

	t.end();
});

test('placeholders', (t) => {
	t.deepEqual(placeholders(template('node.yml')), ['label', 'range', 'type', 'command'], 'each once, in order of first appearance');
	t.deepEqual(placeholders(template('rebase.yml')), [], 'a GitHub Actions expression is not a placeholder');

	t.end();
});

test('named', (t) => {
	const node = template('node.yml');
	t.equal(named(node, 'name: Tests\n'), node.replace('name: \'Tests: node.js {{label}}\'', 'name: Tests'), 'a name that isn’t the template’s is the file’s own');
	t.equal(named(node, 'name: \'Tests: node.js >= 4\'\n'), node, 'one that is, with any label, is the template’s');
	t.equal(named(node, 'on: push\n'), node, 'a file with no name gets the template’s');
	t.equal(named(template('rebase.yml'), 'name: Auto Rebase\n'), template('rebase.yml'), 'a name the template has as it is is the template’s');
	t.equal(named('on: push\n', 'name: Tests\n'), 'on: push\n', 'a template with no name gets none');

	t.end();
});

test('templateFor', (t) => {
	['rebase.yml', 'node-pretest.yml', 'require-allow-edits.yml', 'alphas.yml'].forEach((name) => {
		t.equal(templateFor(name), name, `${name} has its own template`);
	});
	['node.yml', 'node-aught.yml', 'node-tens.yml', 'node-twenties.yml', 'node-100s.yml'].forEach((name) => {
		t.equal(templateFor(name), 'node.yml', `${name}, a node test shard, has the node template`);
	});
	['custom.yml', 'node-tests.yml', 'node.yaml', 'toString', '__proto__', 'hasOwnProperty'].forEach((name) => {
		t.equal(templateFor(name), null, `${name} has no template`);
	});

	t.end();
});

test('isAlongside', (t) => {
	t.equal(isAlongside('alphas.yml'), true, '`alphas.yml` is only added alongside other changes');
	['rebase.yml', 'node-pretest.yml', 'require-allow-edits.yml', 'node.yml', 'node-tens.yml', 'custom.yml', 'toString', '__proto__'].forEach((name) => {
		t.equal(isAlongside(name), false, `${name} isn’t`);
	});

	t.end();
});

test('checkRepo: an unreadable repository', async (t) => {
	t.deepEqual(await checkRepo(repoState({ stateError: 'could not read', workflows: null })), {
		repository: 'ljharb/repo',
		missing: [],
		unexpected: [],
		drifted: [],
		unreadable: [],
		error: 'could not read',
	}, 'reports only the state error, not every file as missing');

	t.end();
});

test('checkRepo: skipped repositories', async (t) => {
	t.equal(await checkRepo(repoState({ archived: true, workflows: null })), null, 'archived repos are skipped');
	t.equal(await checkRepo(repoState({ config: config(false), workflows: null })), null, 'opted-out repos are skipped');

	t.end();
});

test('checkRepo: a clean repository', async (t) => {
	t.equal(await checkRepo(repoState()), null, 'exactly the templates: no discrepancies');

	const messy = standardWorkflows().map(({ name, text }) => ({ name, text: `${text.replace(/\n/g, '  \r\n')}\n\n\n` }));
	t.equal(await checkRepo(repoState({ workflows: messy })), null, 'line endings and trailing whitespace are not drift');

	t.equal(
		await checkRepo(repoState({ workflows: withWorkflows([{ name: 'other.yml', text: 'anything' }, { name: 'weird.yml', text: null }]) })),
		null,
		'other workflow files are not reported',
	);

	t.end();
});

test('checkRepo: missing standard workflows', async (t) => {
	t.deepEqual(summarize(await checkRepo(repoState({ workflows: null }))), {
		repository: 'ljharb/repo',
		missing: ['node-pretest.yml', 'rebase.yml', 'require-allow-edits.yml'],
		unexpected: [],
		drifted: [],
		unreadable: [],
		error: null,
	}, 'no workflows directory: all the standard ones are missing, sorted');

	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([], ['rebase.yml']) }))).missing,
		['rebase.yml'],
		'one missing',
	);

	t.end();
});

test('checkRepo: drift', async (t) => {
	const rebase = template('rebase.yml').replace('ubuntu', 'windows').replace('Automatic Rebase', 'Auto Rebase');
	const result = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'rebase.yml', text: rebase }], ['rebase.yml']) }));
	const { drifted } = summarize(result);
	t.deepEqual(drifted, ['rebase.yml'], 'the changed file drifted');

	const [{ diff }] = present(result).drifted;
	t.match(diff, /^--- rebase\.yml \(actual\)\n\+\+\+ rebase\.yml \(expected\)\n/, 'a unified diff, labelled actual vs expected');
	t.match(diff, /^-name: Auto Rebase$/m, 'shows the actual line');
	t.match(diff, /^\+name: Automatic Rebase$/m, 'shows the expected line');

	t.end();
});

test('checkRepo: template placeholders', async (t) => {
	t.equal(
		await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: nodeWorkflow({ label: '>= 0.8', range: '>= 0.8', command: 'npm run tests-only -- --x' }) }]) })),
		null,
		'any one-line values match the placeholders',
	);

	t.equal(
		await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: nodeWorkflow().replace('name: \'Tests: node.js >= 4\'', 'name: \'Tests: node.js\'') }]) })),
		null,
		'a workflow name that isn’t the template’s, with any label, is the repository’s own',
	);

	const relabeled = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: nodeWorkflow().replace('name: \'Tests: node.js >= 4\'', 'name: \'Tests: node.js >= 6\'') }]) }));
	t.deepEqual(summarize(relabeled).drifted, ['node.yml'], 'one that is the template’s must have the same label as the rest of the file');

	const mismatched = nodeWorkflow({ label: 'one' }).replace('name: \'node one\'', 'name: \'node two\'');
	const result = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: mismatched }]) }));
	t.deepEqual(summarize(result).drifted, ['node.yml'], 'a repeated placeholder must have the same value each time');
	const [{ diff }] = present(result).drifted;
	t.match(diff, /^-\s+name: 'node two'$/m, 'the actual line');
	t.match(diff, /^\+\s+name: 'node one'$/m, 'the expected line uses the value recovered from the first occurrence');
	t.doesNotMatch(diff, /range: /, 'lines that match are not in the diff');

	const multiline = nodeWorkflow().replace('range: \'>= 4\'', 'range: >\n        >= 4');
	const unguessable = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: multiline }]) }));
	t.deepEqual(summarize(unguessable).drifted, ['node.yml'], 'a placeholder never matches across lines');
	t.match(present(unguessable).drifted[0].diff, /^\+\s+range: '\{\{range\}\}'$/m, 'a value that can’t be recovered stays a placeholder in the expected text');

	t.end();
});

test('checkRepo: drifted files share one cached template', async (t) => {
	const results = await Promise.all(['a', 'b'].map((label) => checkRepo(repoState({
		repository: `ljharb/${label}`,
		workflows: withWorkflows([{ name: 'rebase.yml', text: `# ${label}\n${template('rebase.yml')}` }], ['rebase.yml']),
	}))));
	t.deepEqual(results.map((r) => summarize(r).drifted), [['rebase.yml'], ['rebase.yml']], 'both drift');
	t.match(present(results[1]).drifted[0].diff, /^-# b$/m, 'and each has its own diff');

	t.end();
});

test('checkRepo: diffs are written under RUNNER_TEMP when set', async (t) => {
	const runnerTemp = mkdtempSync(path.join(fileTemp, 'runner-temp-'));
	const restore = overrideEnv(['RUNNER_TEMP']);
	process.env.RUNNER_TEMP = runnerTemp;
	t.teardown(() => {
		restore();
		rmSync(runnerTemp, { recursive: true, force: true });
	});

	const result = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'rebase.yml', text: 'nope' }], ['rebase.yml']) }));
	t.deepEqual(summarize(result).drifted, ['rebase.yml'], 'drifted');
	const dirs = readdirSync(runnerTemp);
	t.equal(dirs.length, 1, 'one temp dir was made');
	t.match(dirs[0], /^drift-/, 'named for drift');
	t.deepEqual(readdirSync(path.join(runnerTemp, dirs[0])).sort(), ['actual', 'expected'], 'holding the two sides of the diff');

	t.end();
});

test('checkRepo: diffs are written under the OS temp dir when RUNNER_TEMP is unset', async (t) => {
	const osTemp = mkdtempSync(path.join(fileTemp, 'os-temp-'));
	// `os.tmpdir()` reads these on every call
	const restore = overrideEnv([
		'RUNNER_TEMP',
		'TMPDIR',
		'TEMP',
		'TMP',
	]);
	delete process.env.RUNNER_TEMP;
	process.env.TMPDIR = osTemp;
	process.env.TEMP = osTemp;
	process.env.TMP = osTemp;
	t.teardown(() => {
		restore();
		rmSync(osTemp, { recursive: true, force: true });
	});
	t.equal(tmpdir(), osTemp, 'precondition: the OS temp dir is redirected');

	const result = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'rebase.yml', text: 'nope' }], ['rebase.yml']) }));
	t.deepEqual(summarize(result).drifted, ['rebase.yml'], 'drifted');
	t.match(present(result).drifted[0].diff, /^-nope$/m, 'with a diff');
	const dirs = readdirSync(osTemp);
	t.equal(dirs.length, 1, 'one temp dir was made');
	t.match(dirs[0], /^drift-/, 'named for drift');

	t.end();
});

test('checkRepo: unreadable files', async (t) => {
	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'rebase.yml', text: null }], ['rebase.yml']) }))),
		{
			repository: 'ljharb/repo',
			missing: [],
			unexpected: [],
			drifted: [],
			unreadable: ['rebase.yml'],
			error: null,
		},
		'a file whose contents could not be read is reported as unreadable',
	);

	t.end();
});

test('checkRepo: per-repository overrides', async (t) => {
	const result = await checkRepo(repoState({
		config: config({
			'rebase.yml': false, // present and drifted, but ignored
			'require-allow-edits.yml': false, // absent, and ignored
			'node-pretest.yml': true, // present and drifted, so still checked
			'custom.yml': true, // absent: missing
			'present.yml': true, // present: no template, so only its presence is checked
			'node-twenties.yml': true, // absent: missing, even with no `engines.node`
			'node.yml': false, // present and drifted, but ignored
		}),
		workflows: [
			{ name: 'rebase.yml', text: 'drifted' },
			{ name: 'node-pretest.yml', text: 'drifted' },
			{ name: 'present.yml', text: 'anything' },
			{ name: 'node.yml', text: 'drifted' },
			{ name: 'alphas.yml', text: alphasWorkflow() },
		],
	}));
	t.deepEqual(summarize(result), {
		repository: 'ljharb/repo',
		missing: ['custom.yml', 'node-twenties.yml'],
		unexpected: [],
		drifted: ['node-pretest.yml'],
		unreadable: [],
		error: null,
	}, 'overrides decide what’s expected and what’s ignored');

	t.equal(
		await checkRepo(repoState({ config: config({ 'rebase.yml': false }), workflows: withWorkflows([], ['rebase.yml']) })),
		null,
		'an ignored, absent standard file is not missing',
	);

	t.end();
});

test('checkRepo: `alphas.yml` is only missing alongside other discrepancies, where there are node tests', async (t) => {
	const node = { name: 'node.yml', text: nodeWorkflow() };
	const drifted = { name: 'rebase.yml', text: template('rebase.yml').replace('Automatic Rebase', 'Auto Rebase') };

	t.equal(
		await checkRepo(repoState({ workflows: withWorkflows([node], ['alphas.yml']) })),
		null,
		'with node tests and nothing else to fix, its absence isn’t a discrepancy',
	);

	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([node, drifted], ['alphas.yml', 'rebase.yml']) }))),
		{
			repository: 'ljharb/repo',
			missing: ['alphas.yml'],
			unexpected: [],
			drifted: ['rebase.yml'],
			unreadable: [],
			error: null,
		},
		'with node tests and a drifted file, it’s missing too',
	);
	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([node], ['alphas.yml', 'rebase.yml']) }))).missing,
		['alphas.yml', 'rebase.yml'],
		'with node tests and another missing file, it’s missing too',
	);
	t.deepEqual(
		summarize(await checkRepo(repoState({ config: config({ 'node.yml': false }), workflows: withWorkflows([node], ['alphas.yml', 'rebase.yml']) }))).missing,
		['alphas.yml', 'rebase.yml'],
		'a node test file the config ignores is still node tests',
	);

	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: 'name: node\n' }], ['alphas.yml']) }))).missing,
		[],
		'but not alongside only a drifted file that fixing would skip, since fixing it wouldn’t add it either',
	);

	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([], ['alphas.yml', 'rebase.yml']) }))).missing,
		['rebase.yml'],
		'with no node tests, it’s never missing',
	);
	t.equal(
		await checkRepo(repoState({ workflows: withWorkflows([{ name: 'alphas.yml', text: alphasWorkflow({ command: 'npm run tests-only -- --x' }) }], ['alphas.yml']) })),
		null,
		'with no node tests, it’s still compared when present, its `{{command}}` matching any one-line value',
	);
	t.deepEqual(
		summarize(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'alphas.yml', text: alphasWorkflow().replace('node alphas', 'alphas') }], ['alphas.yml']) }))).drifted,
		['alphas.yml'],
		'and drifts on its own when it differs, since fixing it changes a file the repository already has',
	);

	t.deepEqual(
		summarize(await checkRepo(repoState({ config: config({ 'alphas.yml': true }), workflows: withWorkflows([], ['alphas.yml']) }))).missing,
		['alphas.yml'],
		'a config that requires it makes it missing on its own, even with no node tests',
	);
	t.deepEqual(
		summarize(await checkRepo(repoState({ config: config({ 'alphas.yml': true }), workflows: withWorkflows([node], ['alphas.yml']) }))).missing,
		['alphas.yml'],
		'and with node tests',
	);
	t.equal(
		summarize(await checkRepo(repoState({ config: config({ 'alphas.yml': false }), workflows: withWorkflows([node, drifted], ['alphas.yml', 'rebase.yml']) }))).missing.includes('alphas.yml'),
		false,
		'a config that ignores it keeps it from being missing',
	);

	t.end();
});

test('checkSafely', async (t) => {
	t.equal(await checkSafely(repoState()), null, 'a clean repository');

	/** @type {(thrown: unknown) => RepoState['workflows']} */
	const throwing = (thrown) => /** @type {RepoState['workflows']} */ (/** @type {unknown} */ ({ // eslint-disable-line no-extra-parens
		map() {
			throw thrown;
		},
	}));
	const empty = {
		repository: 'ljharb/repo', missing: [], unexpected: [], drifted: [], unreadable: [],
	};
	t.deepEqual(await checkSafely(repoState({ workflows: throwing(new Error('`engines.node` is `0.x`')) })), {
		...empty, error: 'could not be checked: `engines.node` is `0.x`',
	}, 'a public repository’s error is that repository’s, with its message');
	t.deepEqual(await checkSafely(repoState({ workflows: throwing('a string') })), { ...empty, error: 'could not be checked: a string' }, 'a non-Error is stringified');
	t.deepEqual(await checkSafely(repoState({ private: true, workflows: throwing(new Error('`engines.node` is `0.x`')) })), {
		...empty, error: 'could not be checked',
	}, 'a private repository’s error has no message');
	t.end();
});

test('checkRepo: node workflows without `engines.node` are only compared when present', async (t) => {
	const result = await checkRepo(repoState({
		packageJson: '{ "name": "x" }',
		workflows: withWorkflows([
			{ name: 'node.yml', text: nodeWorkflow() },
			{ name: 'node-tens.yml', text: 'drifted' },
			{ name: 'node-aught.yml', text: null },
		]),
	}));
	t.deepEqual(summarize(result), {
		repository: 'ljharb/repo',
		missing: [],
		unexpected: [],
		drifted: ['node-tens.yml'],
		unreadable: ['node-aught.yml'],
		error: null,
	}, 'present shards are compared against the node template; none are missing or unexpected');

	t.end();
});

test('checkRepo: config and package.json errors', async (t) => {
	t.deepEqual(
		summarize(await checkRepo(repoState({ configError: 'bad config' }))),
		{
			repository: 'ljharb/repo',
			missing: [],
			unexpected: [],
			drifted: [],
			unreadable: [],
			error: 'bad config',
		},
		'a config error alone is reported',
	);

	const invalid = summarize(await checkRepo(repoState({ packageJson: '{ nope' })));
	t.match(String(invalid.error), /^`package\.json` is not valid JSON: /, 'invalid package.json');

	t.equal(
		summarize(await checkRepo(repoState({ packageJson: '{ "engines": { "node": "not a range!" } }' }))).error,
		'`engines.node` in `package.json` is not a valid semver range: not a range!',
		'invalid `engines.node`',
	);

	t.equal(
		summarize(await checkRepo(repoState({ configError: 'bad config', packageJson: '{ "engines": { "node": "nope" } }', workflows: null }))).error,
		'bad config; `engines.node` in `package.json` is not a valid semver range: nope',
		'both errors, joined',
	);

	await ['null', '[]', '{ "engines": null }', '{ "engines": { "node": 4 } }', '{ "engines": { "npm": ">= 4" } }'].reduce(
		async (previous, packageJson) => {
			await previous;
			t.equal(await checkRepo(repoState({ packageJson })), null, `${packageJson}: no \`engines.node\` string, so no error and no node expectations`);
		},
		Promise.resolve(),
	);

	t.end();
});

test('checkRepo: a non-Error thrown while parsing package.json', async (t) => {
	const { parse } = JSON;
	JSON.parse = () => {
		throw 'not an error'; // eslint-disable-line no-throw-literal
	};
	/** @type {Promise<Result | null>} */
	let promise;
	try {
		// `package.json` is parsed synchronously, before checkRepo's first `await`
		promise = checkRepo(repoState({ packageJson: '{}' }));
	} finally {
		JSON.parse = parse;
	}
	t.equal(summarize(await promise).error, '`package.json` is not valid JSON: not an error', 'stringifies the thrown value');

	t.end();
});

// `allVersions` is cached for the life of a process, so the version index is mocked in a child process of its own
test('checkRepo: node workflows per `engines.node`', (t) => {
	/** @type {(engines: string | null, workflows: { name: string, text: string | null }[], workflowsConfig?: Record<string, boolean>) => RepoState} */
	const state = (engines, workflows, workflowsConfig = {}) => repoState({
		packageJson: JSON.stringify(engines ? { engines: { node: engines } } : {}),
		workflows: withWorkflows(workflows),
		config: config(workflowsConfig),
	});
	const majors = nodeWorkflow({ type: 'majors' });
	const quotedMajors = nodeWorkflow({ type: '"majors"' });
	const cases = [
		['one file fits, and is present', state('^20', [{ name: 'node.yml', text: nodeWorkflow() }])],
		['one file fits, but is missing; another is present', state('^20', [{ name: 'node-tens.yml', text: nodeWorkflow() }])],
		['split by decade (minors)', state('>= 4 < 30', [{ name: 'node.yml', text: nodeWorkflow() }, { name: 'node-tens.yml', text: nodeWorkflow() }])],
		['all shards use `majors`, so one file fits', state('>= 4 < 30', [{ name: 'node-aught.yml', text: majors }, { name: 'node-tens.yml', text: quotedMajors }])],
		['mixed types count as `minors`', state('>= 4 < 30', [{ name: 'node-aught.yml', text: majors }, { name: 'node-tens.yml', text: nodeWorkflow() }])],
		['a shard with no `type` counts as `minors`', state('>= 4 < 30', [{ name: 'node.yml', text: 'name: node\n' }])],
		['an unreadable shard doesn’t decide the type', state('>= 4 < 30', [{ name: 'node-aught.yml', text: majors }, { name: 'node-tens.yml', text: null }])],
		['an override can ignore an expected shard', state('>= 4 < 30', [], { 'node-tens.yml': false, 'node-twenties.yml': true })],
		['no released versions satisfy the range', state('>= 1000', [{ name: 'node.yml', text: nodeWorkflow() }])],
	];

	const { status, stderr, output } = evalModule(`
		import { writeFileSync } from 'fs';
		import { checkRepo } from ${JSON.stringify(moduleURL('fleet/drift/check.mjs'))};

		const states = ${JSON.stringify(cases.map(([, s]) => s))};
		const results = [];
		await states.reduce(
			async (previous, s) => {
				await previous;
				results.push(await checkRepo(s));
			},
			Promise.resolve(),
		);
		writeFileSync(process.env.FLEET_TEST_OUT, JSON.stringify(results));
	`, { versions: versionFixture() });
	t.equal(status, 0, 'the child succeeds');
	t.equal(stderr, '', 'with nothing on stderr');

	const results = /** @type {(Result | null)[]} */ (output); // eslint-disable-line no-extra-parens
	const expected = [
		null,
		{ missing: ['node.yml'], unexpected: ['node-tens.yml'], drifted: [], unreadable: [] },
		{ missing: ['node-aught.yml', 'node-twenties.yml'], unexpected: ['node.yml'], drifted: [], unreadable: [] },
		{ missing: ['node.yml'], unexpected: ['node-aught.yml', 'node-tens.yml'], drifted: [], unreadable: [] },
		{ missing: ['node-twenties.yml'], unexpected: [], drifted: [], unreadable: [] },
		{ missing: ['node-aught.yml', 'node-tens.yml', 'node-twenties.yml'], unexpected: ['node.yml'], drifted: [], unreadable: [] },
		{ missing: ['node.yml'], unexpected: ['node-aught.yml', 'node-tens.yml'], drifted: [], unreadable: [] },
		{ missing: ['node-aught.yml', 'node-twenties.yml'], unexpected: [], drifted: [], unreadable: [] },
		{ missing: [], unexpected: ['node.yml'], drifted: [], unreadable: [] },
	];
	cases.forEach(([label], i) => {
		const result = results[i];
		t.deepEqual(
			result && {
				missing: result.missing, unexpected: result.unexpected, drifted: result.drifted.map((d) => d.name), unreadable: result.unreadable,
			},
			expected[i],
			String(label),
		);
		t.equal(result?.error ?? null, null, `${label}: no error`);
	});

	t.end();
});

test('checkRepo: `alphas.yml`, with node tests per `engines.node`', (t) => {
	const states = [
		repoState({ packageJson: JSON.stringify({ engines: { node: '^20' } }), workflows: withWorkflows([], ['alphas.yml']) }),
		repoState({ packageJson: JSON.stringify({ engines: { node: '>= 1000' } }), workflows: withWorkflows([], ['alphas.yml', 'rebase.yml']) }),
		repoState({ packageJson: JSON.stringify({ engines: { node: '^20' } }), workflows: withWorkflows([{ name: 'node.yml', text: nodeWorkflow() }, { name: 'node-tens.yml', text: nodeWorkflow() }], ['alphas.yml']) }),
	];
	const { status, stderr, output } = evalModule(`
		import { writeFileSync } from 'fs';
		import { checkRepo } from ${JSON.stringify(moduleURL('fleet/drift/check.mjs'))};
		import { planFixes } from ${JSON.stringify(moduleURL('fleet/drift/fix.mjs'))};

		const results = [];
		for (const s of ${JSON.stringify(states)}) {
			const result = await checkRepo(s);
			const { writes, deletes } = await planFixes(s, result);
			results.push({ result, writes: writes.map((w) => w.path), deletes: deletes.map((d) => d.path) });
		}
		writeFileSync(process.env.FLEET_TEST_OUT, JSON.stringify(results));
	`, { versions: versionFixture() });
	t.equal(status, 0, 'the child succeeds');
	t.equal(stderr, '', 'with nothing on stderr');

	const [expected, none, unexpected] = /** @type {{ result: Result | null, writes: string[], deletes: string[] }[]} */ (output);
	t.deepEqual(expected.result?.missing, ['alphas.yml', 'node.yml'], 'a missing node test file that `engines.node` needs brings it along');
	t.deepEqual(expected.writes, ['.github/workflows/alphas.yml', '.github/workflows/node.yml'], 'and fixing it writes both');
	t.deepEqual(none.result?.missing, ['rebase.yml'], 'but not when `engines.node` needs none');
	t.deepEqual(
		[unexpected.result?.missing, unexpected.result?.unexpected],
		[['alphas.yml'], ['node-tens.yml']],
		'an unexpected node test file brings it along too',
	);
	t.deepEqual([unexpected.writes, unexpected.deletes], [['.github/workflows/alphas.yml'], ['.github/workflows/node-tens.yml']], 'and fixing it deletes the one and writes the other');

	t.end();
});

test('checkRepo: inputs a reusable workflow declares are a repository’s own, not drift', async (t) => {
	const pretest = `${template('node-pretest.yml')}    with:\n      skip-engines: true # bin/tape requires node 8+, but the rest of tape supports 0.4+\n`;
	t.equal(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node-pretest.yml', text: pretest }], ['node-pretest.yml']) })), null, 'a declared input, with a trailing comment, isn’t drift');
	const commented = `${template('node-pretest.yml')}    with:\n    # bin/tape requires node 8+, but the rest of tape supports 0.4+\n      skip-engines: true\n`;
	t.equal(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node-pretest.yml', text: commented }], ['node-pretest.yml']) })), null, 'nor is one with its comment on a line of its own');
	const node = nodeWorkflow().replace('      command: npm run tests-only\n', '      command: npm run tests-only\n      skip-ls-check: true\n');
	t.equal(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: node }]) })), null, 'nor is one alongside the template’s own');

	const unknown = `${pretest}      bogus: 1\n`;
	const drifted = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node-pretest.yml', text: unknown }], ['node-pretest.yml']) }));
	t.deepEqual(summarize(drifted).drifted, ['node-pretest.yml'], 'an input it doesn’t declare is');
	const [{ diff }] = present(drifted).drifted;
	t.match(diff, /^- {6}skip-engines: true/m, 'whose diff shows that fixing it would drop the declared one too');
	t.match(diff, /^- {6}bogus: 1$/m, 'as well as the unknown one');

	const evils = ['      "bogus": 1\n', '      \'bogus\': 1\n', '      <<: *bogus\n', '      ? bogus\n      : 1\n'];
	const evilResults = await Promise.all(evils.map((evil) => checkRepo(repoState({ workflows: withWorkflows([{ name: 'node-pretest.yml', text: `${pretest}${evil}` }], ['node-pretest.yml']) }))));
	evils.forEach((evil, i) => {
		t.deepEqual(summarize(evilResults[i]).drifted, ['node-pretest.yml'], `so is ${JSON.stringify(evil.trim())}, after a declared input`);
	});

	const keepEngines = { workflows: {}, readme: true, keep: { 'node-pretest.yml': ['skip-engines'] } };
	const kept = await checkRepo(repoState({
		workflows: withWorkflows([{ name: 'node-pretest.yml', text: unknown }], ['node-pretest.yml']),
		config: keepEngines,
	}));
	const [{ diff: keptDiff }] = present(kept).drifted;
	t.doesNotMatch(keptDiff, /^-.*skip-engines/m, 'unless it’s kept, which fixing it keeps');
	t.match(keptDiff, /^- {6}bogus: 1$/m, 'so the diff only drops the unknown one');

	const keptCommented = await checkRepo(repoState({
		workflows: withWorkflows([{ name: 'node-pretest.yml', text: `${commented}      bogus: 1\n` }], ['node-pretest.yml']),
		config: keepEngines,
	}));
	const [{ diff: commentedDiff }] = present(keptCommented).drifted;
	t.doesNotMatch(commentedDiff, /^-.*(?:skip-engines|bin\/tape)/m, 'a kept input keeps its comment on a line of its own too');
	t.match(commentedDiff, /^- {6}bogus: 1$/m, 'and only the unknown one is dropped');

	const renamed = await checkRepo(repoState({
		workflows: withWorkflows([{ name: 'node-pretest.yml', text: pretest.replace('  tests:', '  pretest:') }], ['node-pretest.yml']),
		config: keepEngines,
	}));
	const [{ diff: renamedDiff }] = present(renamed).drifted;
	t.match(renamedDiff, /^- {2}pretest:$/m, 'a job with another id than the template’s is drift');
	t.doesNotMatch(renamedDiff, /^-.*skip-engines/m, 'but a kept input it passes is kept, in the template’s job');
	t.equal(present(renamed).error, null, 'with no error');

	const twice = 'jobs:\n  a:\n    uses: ljharb/actions/.github/workflows/pretest.yml@main\n    with:\n      skip-engines: true\n  b:\n    uses: ljharb/actions/.github/workflows/pretest.yml@main\n    with:\n      skip-engines: true\n';
	const ambiguous = await checkRepo(repoState({
		workflows: withWorkflows([{ name: 'node-pretest.yml', text: twice }], ['node-pretest.yml']),
		config: keepEngines,
	}));
	t.deepEqual(summarize(ambiguous).drifted, ['node-pretest.yml'], 'two renamed calls where the template has one are drift');
	t.equal(present(ambiguous).error, 'node-pretest.yml: the kept inputs can’t all be kept: job “a” passes skip-engines to pretest.yml, but no job with that id calls it now, and which other call of it should get them is ambiguous; job “b” passes skip-engines to pretest.yml, but no job with that id calls it now, and which other call of it should get them is ambiguous', 'and when they pass a kept input, which of them it’s kept from is ambiguous, which is an error');
	t.end();
});

test('checkRepo: a node test file that passes `build-output-dir` isn’t capped at `read`', async (t) => {
	const capped = nodeWorkflow();
	const free = capped.replace('    cache-mode: read\n', '');
	const building = free.replace('      command: npm run tests-only\n', '      command: npm run tests-only\n      build-output-dir: dist\n');
	t.equal(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: building }]) })), null, 'one that passes it, without a `cache-mode` on that job, isn’t drift');
	t.deepEqual(summarize(await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: free }]) }))).drifted, ['node.yml'], 'one that doesn’t, without one, is');

	const cappedBuilding = capped.replace('      command: npm run tests-only\n', '      command: npm run tests-only\n      build-output-dir: dist\n');
	const drifted = await checkRepo(repoState({ workflows: withWorkflows([{ name: 'node.yml', text: cappedBuilding }]) }));
	t.deepEqual(summarize(drifted).drifted, ['node.yml'], 'as is one that passes it, capped at `read`, which can’t save it');
	const [{ diff }] = present(drifted).drifted;
	t.match(diff, /^- {6}build-output-dir: dist$/m, 'whose diff shows that fixing it would drop it, unless it’s kept');
	t.doesNotMatch(diff, /^[-+] {4}cache-mode/m, 'and keep the cap');

	const kept = await checkRepo(repoState({
		workflows: withWorkflows([{ name: 'node.yml', text: cappedBuilding }]),
		config: { workflows: {}, readme: true, keep: { 'node.yml': ['build-output-dir'] } },
	}));
	const [{ diff: keptDiff }] = present(kept).drifted;
	t.match(keptDiff, /^- {4}cache-mode: read$/m, 'when it’s kept, fixing it lifts the cap instead');
	t.doesNotMatch(keptDiff, /build-output-dir/, 'and keeps it');
	t.end();
});

// `allVersions` is cached for the life of a process, so the version index is mocked in a child process of its own
test('checkRepo: a drifted file’s diff fills what it can’t recover as fixing it would', (t) => {
	// nvm-sh/nvmrc's, which has no aggregating job, and so no `{{label}}` to recover
	const nvmrc = [
		'name: \'Tests: node.js\'',
		'',
		'on: [pull_request, push]',
		'',
		'permissions:',
		'  contents: read',
		'',
		'jobs:',
		'  tests:',
		'    uses: ljharb/actions/.github/workflows/node.yml@main',
		'    with:',
		'      range: \'^20 || >= 22\'',
		'      type: minors',
		'      command: npm run tests-only',
		'',
	].join('\n');
	const states = [
		repoState({
			packageJson: JSON.stringify({ engines: { node: '^20 || >= 22' } }),
			workflows: withWorkflows([{ name: 'node.yml', text: nvmrc }]),
		}),
		repoState({
			packageJson: JSON.stringify({ engines: { node: '^20' } }),
			workflows: withWorkflows([{ name: 'node.yml', text: nodeWorkflow({ range: '^20', label: '^20' }) }, { name: 'node-tens.yml', text: nodeWorkflow().replace('range: \'>= 4\'', 'range: >\n        >= 4') }]),
			config: config({ 'node-tens.yml': true }),
		}),
	];

	const source = `
		import { writeFileSync } from 'fs';
		import { checkRepo } from ${JSON.stringify(moduleURL('fleet/drift/check.mjs'))};

		const states = ${JSON.stringify(states)};
		const results = [];
		await states.reduce(
			async (previous, s) => {
				await previous;
				results.push(await checkRepo(s));
			},
			Promise.resolve(),
		);
		writeFileSync(process.env.FLEET_TEST_OUT, JSON.stringify(results));
	`;
	const versions = {
		nodejs: [
			'v26.0.0',
			'v25.0.0',
			'v24.0.0',
			'v23.0.0',
			'v22.0.0',
			'v21.0.0',
			'v20.0.0',
		],
		iojs: [],
	};
	const { status, stderr, output } = evalModule(source, { versions });
	t.equal(status, 0, 'the child succeeds');
	t.equal(stderr, '', 'with nothing on stderr');

	const [labelless, unfixable] = /** @type {(Result | null)[]} */ (output); // eslint-disable-line no-extra-parens
	t.deepEqual(summarize(labelless).drifted, ['node.yml'], 'a node test file with no aggregating job drifts');
	t.equal(present(labelless).error, null, 'with no error');
	const [{ diff }] = present(labelless).drifted;
	t.doesNotMatch(diff, /^[-+]name: /m, 'its name, which isn’t the template’s, is its own, so it’s unchanged');
	t.match(diff, /^\+ {4}name: 'node \^20 \|\| >= 22'$/m, 'the added job gets the label `engines.node` implies, as fixing it would write');
	t.doesNotMatch(diff, /\{\{\w+\}\}/, 'and no placeholder is left in it');
	t.doesNotMatch(diff, /^[-+] {6}range: /m, 'the range is unchanged');

	t.deepEqual(summarize(unfixable).drifted, ['node-tens.yml'], 'a node test file `engines.node` doesn’t need, that’s checked anyway, drifts');
	t.equal(present(unfixable).error, null, 'with no error');
	t.match(present(unfixable).drifted[0].diff, /^\+ {6}range: '\{\{range\}\}'$/m, 'and since fixing it would skip it, a value that can’t be recovered stays a placeholder');

	t.end();
});

test('cleanup: RUNNER_TEMP for this file', (t) => {
	if (restoreFileTemp) {
		restoreFileTemp();
	}
	rmSync(fileTemp, { recursive: true, force: true });
	t.end();
});
