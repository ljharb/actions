import { readFileSync } from 'fs';
import path from 'path';

import test from 'tape';
import { parseDocument } from 'yaml';

import { read } from '../../../fleet/drift/calls.mjs';
import { declaredInputs } from '../../../fleet/drift/inputs.mjs';
import { loadTemplate, standard } from '../../../fleet/drift/template.mjs';
import {
	checksByTemplate,
	checksIn,
	expectedChecks,
	templateChecks,
} from '../../../fleet/protection/checks.mjs';
import { nodeWorkflow, template } from '../drift/helpers/states.mjs';

const workflowsDir = path.join(import.meta.dirname, '..', '..', '..', '.github', 'workflows');

/** @type {(file: string) => ReturnType<typeof parseDocument>} */
function workflow(file) {
	return parseDocument(readFileSync(path.join(workflowsDir, file), 'utf8'));
}

const pretest = template('node-pretest.yml');

/** @type {(text: string, inputs: string) => string} */
function withInputs(text, inputs) {
	return text.replace('pretest.yml@main\n', `pretest.yml@main\n    with:\n${inputs}`);
}

test('checksByTemplate: matches the templates, and this repo’s reusable workflows', (t) => {
	t.deepEqual(Object.keys(checksByTemplate).sort(), Object.keys(standard).concat('node.yml').sort(), 'every template, and nothing else');
	Object.entries(checksByTemplate).forEach(([name, required]) => {
		const parsed = read(loadTemplate(name));
		t.ok(parsed, `${name}: is understood`);
		required.forEach((entry) => {
			const { job } = entry;
			t.ok(parsed?.doc.hasIn(['jobs', job]), `${name}: has the job \`${job}\``);
			const call = parsed?.calls.find((c) => c.job === job);
			if (!('uses' in entry)) {
				t.notOk(call, `${name}: its job \`${job}\` calls no reusable workflow`);
				return;
			}
			t.equal(call?.file, entry.uses, `${name}: its job \`${job}\` calls \`${entry.uses}\``);
			const called = workflow(entry.uses);
			t.ok(called.hasIn(['jobs', entry.called]), `\`${entry.uses}\` has the job \`${entry.called}\``);
			t.notOk(called.hasIn(['jobs', entry.called, 'strategy']), `\`${entry.uses}\`’s job \`${entry.called}\` isn’t a matrix`);
			t.notOk(called.hasIn(['jobs', entry.called, 'continue-on-error']), `\`${entry.uses}\`’s job \`${entry.called}\` fails its workflow when it fails`);
			const condition = String(called.getIn(['jobs', entry.called, 'if']) ?? '');
			if (entry.skippedBy) {
				t.ok(declaredInputs(entry.uses).has(entry.skippedBy), `\`${entry.uses}\` declares \`${entry.skippedBy}\``);
				t.ok(condition.includes(`inputs.${entry.skippedBy}`), `\`${entry.uses}\`’s job \`${entry.called}\` is skipped by \`${entry.skippedBy}\``);
			} else {
				t.notOk(condition.includes('inputs.'), `\`${entry.uses}\`’s job \`${entry.called}\` isn’t skipped by an input`);
			}
		});
	});

	t.deepEqual(
		templateChecks(),
		[
			{
				template: 'node-pretest.yml',
				checks: [
					{ name: 'tests / pretest', skippedBy: null, skipped: false },
					{ name: 'tests / posttest', skippedBy: null, skipped: false },
					{ name: 'tests / engines', skippedBy: 'skip-engines', skipped: false },
					{ name: 'tests / prepublish', skippedBy: null, skipped: false },
					{ name: 'tests / pack', skippedBy: 'skip-pack', skipped: false },
				],
			},
			{
				template: 'node.yml',
				checks: [
					{ name: 'tests / node tests', skippedBy: null, skipped: false },
					{ name: 'node {{label}}', skippedBy: null, skipped: false },
				],
			},
			{
				template: 'rebase.yml',
				checks: [{ name: '_ / Automatic Rebase', skippedBy: null, skipped: false }],
			},
			{
				template: 'require-allow-edits.yml',
				checks: [{ name: 'Require “Allow Edits”', skippedBy: null, skipped: false }],
			},
			{
				template: 'alphas.yml',
				checks: [{ name: 'node alphas', skippedBy: null, skipped: false }],
			},
		],
		'named as the reusable workflows name their jobs (or by their ids), and as the templates name theirs',
	);
	t.end();
});

/*
 * every job of each template, and of each reusable workflow a template calls, that's deliberately not required, and why:
 * so that a new job fails the test below until it's decided whether its check is to be required
 */
/** @type {Record<string, Record<string, string>>} */
const notRequired = {
	'node-pretest.yml': { tests: 'calls `pretest.yml`, whose jobs are the checks' },
	'node.yml': { tests: 'calls `node.yml`, whose jobs are the checks' },
	'rebase.yml': { _: 'calls `rebase.yml`, whose job is the check' },
	'require-allow-edits.yml': {},
	'alphas.yml': {
		matrix: 'only sets up the others, which fail without it',
		tests: 'a matrix, whose names change with node’s releases; the `node` job says whether it passed',
	},
	'.github/workflows/pretest.yml': {
		'determine-node-version': 'only sets up the others, which fail without it',
		scripts: 'only sets up the others, which fail without it',
	},
	'.github/workflows/rebase.yml': {},
	'.github/workflows/node.yml': {
		build: 'only sets up the others, which fail without it',
		matrix: 'only sets up the others, which fail without it',
		'vlt-latest': 'a matrix, whose failures don’t fail the workflow, and which may never run',
		'bun-latest': 'a matrix, whose failures don’t fail the workflow, and which may never run',
		latest: 'a matrix, whose failures don’t fail the workflow',
		nonlatest: 'a matrix, whose names change with node’s releases; the `node` job says whether it passed',
	},
};

test('checksByTemplate: has every job of the templates, and of the reusable workflows they call, that isn’t deliberately left out', (t) => {
	Object.entries(checksByTemplate).forEach(([name, required]) => {
		const parsed = read(loadTemplate(name));
		const own = required.filter((entry) => !('uses' in entry)).map((entry) => entry.job);
		t.deepEqual(
			Object.keys(parsed?.doc.toJS().jobs ?? {}).filter((job) => !own.includes(job)).sort(),
			Object.keys(notRequired[name]).sort(),
			`${name}: every job of its own is required, or deliberately not`,
		);
		const on = parsed?.doc.toJS().on;
		t.ok(required.length > 0, `${name}: requires a check`);
		t.ok(
			Array.isArray(on) && (on.includes('pull_request') || on.includes('pull_request_target')),
			`${name}: runs on \`pull_request\` or \`pull_request_target\`, so its checks are on a PR’s head commit`,
		);
	});

	const called = new Set(Object.values(checksByTemplate).flatMap((required) => required.flatMap((entry) => ('uses' in entry ? [entry.uses] : []))));
	t.deepEqual(Array.from(called).sort(), ['node.yml', 'pretest.yml', 'rebase.yml'], 'the reusable workflows the templates call');
	called.forEach((file) => {
		const listed = Object.values(checksByTemplate).flatMap((required) => required.flatMap((entry) => ('uses' in entry && entry.uses === file ? [entry.called] : [])));
		t.deepEqual(
			Object.keys(workflow(file).toJS().jobs).filter((job) => !listed.includes(job)).sort(),
			Object.keys(notRequired[`.github/workflows/${file}`]).sort(),
			`\`${file}\`: every job is required, or deliberately not`,
		);
	});
	t.end();
});

test('checksIn', (t) => {
	t.deepEqual(checksIn('node-pretest.yml', pretest).map((c) => c.name), [
		'tests / pretest',
		'tests / posttest',
		'tests / engines',
		'tests / prepublish',
		'tests / pack',
	], 'the template’s own file has every check');
	t.deepEqual(
		checksIn('node-pretest.yml', withInputs(pretest, '      skip-engines: true\n      skip-pack: false\n')).map((c) => `${c.name}${c.skipped ? ' (skipped)' : ''}`),
		[
			'tests / pretest',
			'tests / posttest',
			'tests / engines (skipped)',
			'tests / prepublish',
			'tests / pack',
		],
		'a job an input it passes may skip is skipped; one it passes as `false` isn’t',
	);
	t.ok(
		checksIn('node-pretest.yml', withInputs(pretest, '      skip-engines: ${{ github.event_name == \'push\' }}\n')).find((c) => c.name === 'tests / engines')?.skipped, // eslint-disable-line no-template-curly-in-string
		'nor is one it passes an expression, which may skip it',
	);
	t.deepEqual(checksIn('node-pretest.yml', pretest.replace('  tests:', '  pre:')), [], 'a file whose job is named otherwise has none of its checks');
	t.deepEqual(checksIn('node-pretest.yml', pretest.replace('pretest.yml@main', 'node.yml@main')), [], 'nor one whose job calls another workflow');
	t.deepEqual(
		checksIn('node-pretest.yml', pretest.replace('  tests:\n', '  tests:\n    name: pre\n')).map((c) => c.name)[0],
		'pre / pretest',
		'a job’s own name is its check’s',
	);
	t.deepEqual(checksIn('node-pretest.yml', pretest.replace('  tests:\n', '  tests:\n    name: ${{ matrix.x }}\n')), [], 'unless it can’t be told'); // eslint-disable-line no-template-curly-in-string
	t.deepEqual(checksIn('node-pretest.yml', pretest.replace('  tests:\n', '  tests:\n    name: 42\n')), [], 'as when it’s not a string');
	t.deepEqual(checksIn('node-pretest.yml', `${pretest}\t:\n`), [], 'a file that isn’t YAML that’s understood has none');

	const node = nodeWorkflow({ label: '>= 10' });
	t.deepEqual(checksIn('node.yml', node).map((c) => c.name), ['tests / node tests', 'node >= 10'], 'a node test file’s, with its own `node` job’s name');
	t.deepEqual(checksIn('node.yml', node.replace('    name: \'node >= 10\'\n', '')).map((c) => c.name), ['tests / node tests', 'node'], 'or its id');
	t.deepEqual(checksIn('node.yml', node.replace(/\n {2}node:[\s\S]*$/, '\n')).map((c) => c.name), ['tests / node tests'], 'none of a job it doesn’t have');
	t.deepEqual(
		checksIn('node.yml', node.replace(/\n {2}node:[\s\S]*$/, '\n  node:\n    uses: ljharb/actions/.github/workflows/node.yml@main\n')).map((c) => c.name),
		['tests / node tests'],
		'nor of one that calls a reusable workflow where the template’s doesn’t',
	);
	t.deepEqual(checksIn('rebase.yml', template('rebase.yml')).map((c) => c.name), ['_ / Automatic Rebase'], '`rebase.yml`’s, as the job it calls names it');
	t.deepEqual(checksIn('require-allow-edits.yml', template('require-allow-edits.yml')).map((c) => c.name), ['Require “Allow Edits”'], '`require-allow-edits.yml`’s, by its own job’s name');

	t.end();
});

test('expectedChecks', (t) => {
	const workflows = [
		{ name: 'node-pretest.yml', text: withInputs(pretest, '      skip-engines: true\n') },
		{ name: 'node-tens.yml', text: nodeWorkflow({ label: '>= 10' }) },
		{ name: 'node-twenties.yml', text: nodeWorkflow({ label: '>= 20' }) },
		{ name: 'rebase.yml', text: template('rebase.yml') },
		{ name: 'other.yml', text: pretest },
		{ name: 'node.yml', text: null },
	];
	t.deepEqual(expectedChecks({ config: { workflows: {}, readme: true }, workflows }), [
		'tests / pretest',
		'tests / posttest',
		'tests / prepublish',
		'tests / pack',
		'tests / node tests',
		'node >= 10',
		'node >= 20',
		'_ / Automatic Rebase',
	], 'the checks of each template’s file it has, but a skipped one, each once; none of a file with no template, nor one that couldn’t be read');
	t.deepEqual(
		expectedChecks({ config: { workflows: { 'node-tens.yml': false, 'node-pretest.yml': true }, readme: true }, workflows }),
		[
			'tests / pretest',
			'tests / posttest',
			'tests / prepublish',
			'tests / pack',
			'tests / node tests',
			'node >= 20',
			'_ / Automatic Rebase',
		],
		'none of a file the config ignores',
	);
	t.deepEqual(expectedChecks({ config: { workflows: false, readme: true }, workflows }), [], 'none for a repository that opts out of the workflow drift report');
	t.deepEqual(expectedChecks({ config: { workflows: {}, readme: true }, workflows: null }), [], 'none for one whose workflows couldn’t be read');
	t.end();
});
