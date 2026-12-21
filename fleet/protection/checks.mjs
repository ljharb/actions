import { readFileSync } from 'fs';
import path from 'path';

import { parseDocument } from 'yaml';

import { read } from '../drift/calls.mjs';
import { workflowsDir } from '../drift/inputs.mjs';
import { loadTemplate, templateFor } from '../drift/template.mjs';

/** @import { Document } from 'yaml' */
/** @import { RepoState } from '../lib/app.mjs' */
/**
 * A job of a template's whose check a PR has to pass, by its id (`job`): one of the template's own, or, with `uses`, one that calls that reusable workflow of this repo's, whose job `called` the check is of, and which the call may skip by passing `skippedBy`.
 * @typedef {{ job: string } | { job: string, uses: string, called: string, skippedBy?: string }} Required
 */
/** @typedef {{ name: string, skippedBy: string | null, skipped: boolean }} Named */

/**
 * Each template's jobs whose checks a PR has to pass (see `Required`): written out, rather than read from the workflows, since only these are meant to be required, which a test keeps in step with the templates and this repo's reusable workflows.
 * Not a job a matrix makes (whose names change with node's releases), nor one whose failure doesn't fail its workflow, nor one that may never run (eg, `node.yml`'s `vlt-latest` and `bun-latest`): `node.yml`'s `node` job is the one that says whether all of them passed.
 * A job its `if:` skips (eg, `pretest.yml`'s `pretest`, for a package with no `pretest` script) still reports its check, as skipped, which passes, so it can be required.
 * A job that runs on `pull_request_target` (eg, `rebase.yml`'s and `require-allow-edits.yml`'s) reports its check on a PR's head commit, as one on `pull_request` does, so it can be required too.
 * @type {Record<string, readonly Required[]>}
 */
export const checksByTemplate = {
	'node-pretest.yml': [
		{
			job: 'tests', uses: 'pretest.yml', called: 'pretest',
		},
		{
			job: 'tests', uses: 'pretest.yml', called: 'posttest',
		},
		{
			job: 'tests',
			uses: 'pretest.yml',
			called: 'engines',
			skippedBy: 'skip-engines',
		},
		{
			job: 'tests', uses: 'pretest.yml', called: 'prepublish',
		},
		{
			job: 'tests',
			uses: 'pretest.yml',
			called: 'pack',
			skippedBy: 'skip-pack',
		},
	],
	'node.yml': [
		{
			job: 'tests', uses: 'node.yml', called: 'node',
		},
		{ job: 'node' },
	],
	'rebase.yml': [
		{
			job: '_', uses: 'rebase.yml', called: '_',
		},
	],
	'require-allow-edits.yml': [{ job: '_' }],
	// it runs even when there are no alphas, and then passes
	'alphas.yml': [{ job: 'node' }],
};

/**
 * The name of the check of the job `id`, whose `name` is as given: its id, when it has none; `null` when it can't be told (eg, an expression).
 * @type {(id: string, name: unknown) => string | null}
 */
function checkName(id, name) {
	if (name === undefined || name === null) {
		return id;
	}
	return typeof name === 'string' && !name.includes('${{') ? name : null;
}

/** @type {Map<string, Document.Parsed>} */
const reusable = new Map();

/** @type {(file: string) => Document.Parsed} */
function reusableWorkflow(file) {
	const doc = reusable.get(file) ?? parseDocument(readFileSync(path.join(workflowsDir, file), 'utf8'));
	reusable.set(file, doc);
	return doc;
}

/**
 * The checks of `template`'s jobs (see `checksByTemplate`) that `text`, a workflow file of that template's, has, each by its name, and, for one the call may skip, the input that does, and whether the call passes it (as anything but `false`): none at all when `text` isn't YAML that's understood (see `read`); and none of a job it doesn't have, or that doesn't call what the template's calls, nor one whose name can't be told.
 * @type {(template: string, text: string) => Named[]}
 */
export function checksIn(template, text) {
	const parsed = read(text);
	if (!parsed) {
		return [];
	}
	return checksByTemplate[template].flatMap((required) => {
		const { job } = required;
		const call = parsed.calls.find((c) => c.job === job);
		const own = checkName(job, parsed.doc.getIn([
			'jobs', job, 'name',
		]));
		if (!('uses' in required)) {
			return !call && parsed.doc.hasIn(['jobs', job]) && own !== null ? [
				{
					name: own, skippedBy: null, skipped: false,
				},
			] : [];
		}
		const {
			uses, called, skippedBy = null,
		} = required;
		const name = checkName(called, reusableWorkflow(uses).getIn([
			'jobs', called, 'name',
		]));
		if (call?.file !== uses || own === null || name === null) {
			return [];
		}
		const passed = skippedBy === null ? void undefined : parsed.doc.getIn([
			'jobs', job, 'with', skippedBy,
		]);
		return [
			{
				name: `${own} / ${name}`,
				skippedBy,
				skipped: passed !== undefined && passed !== false,
			},
		];
	});
}

/**
 * The checks the templates have a PR pass, by template (see `checksIn`), as the templates themselves name them, placeholders and all.
 * @type {() => { template: string, checks: Named[] }[]}
 */
export function templateChecks() {
	return Object.keys(checksByTemplate).map((template) => ({ template, checks: checksIn(template, loadTemplate(template)) })).filter(({ checks }) => checks.length > 0);
}

/**
 * The names of the checks `state`'s default branch should require: those of the templates' jobs (see `checksByTemplate`) in the workflow files it has, that the workflow drift report checks, and that it doesn't skip (see `checksIn`).
 * Only files it has: requiring a check that nothing runs would block every PR, and a missing file is the workflow drift report's to report.
 * @type {(state: Pick<RepoState, 'config' | 'workflows'>) => string[]}
 */
export function expectedChecks({ config, workflows }) {
	const files = config.workflows;
	if (files === false || workflows === null) {
		return [];
	}
	return Array.from(new Set(workflows.flatMap(({ name, text }) => {
		const template = templateFor(name);
		if (template === null || text === null || files[name] === false) {
			return [];
		}
		return checksIn(template, text).filter((check) => !check.skipped).map((check) => check.name);
	})));
}
