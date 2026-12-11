import { readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import test from 'tape';

import { replyMarker, unmarked } from '../../../fleet/commands/replies.mjs';
import { legend, parseCommand } from '../../../fleet/commands/syntax.mjs';
import { marker } from '../../../fleet/drift/marker.mjs';
import { marker as saidMarker } from '../../../fleet/lib/said.mjs';
import { runChild } from '../drift/helpers/child.mjs';
import { nodeWorkflow, standardWorkflows, template } from '../drift/helpers/states.mjs';
import { versionFixture } from '../drift/helpers/versions.mjs';
import {
	bot,
	gitIsolation,
	mallory,
	tempDir,
} from '../lib/helpers/git.mjs';
import { installedRepo, privateKey } from '../lib/helpers/github.mjs';
import { makeRemotes } from './helpers/remotes.mjs';

/** @import { Scenario as GitHubScenario, RepoSpec, Recorded } from '../lib/helpers/github.mjs' */
/** @import { Scenario, CommandsScenario } from './helpers/preload.mjs' */
/** @import { ChildResult } from '../drift/helpers/child.mjs' */
/** @import { Test } from 'tape' */
/** @import { Run } from '../../../fleet/commands/replies.mjs' */
/** @typedef {{ name: string, text: string | null }[]} Workflows */

const script = path.join('fleet', 'commands', 'index.mjs');
const preload = pathToFileURL(path.join(import.meta.dirname, 'helpers', 'preload.mjs')).href;
const commentURL = 'https://github.com/ljharb/actions/issues/9#issuecomment-77';
const title = '[actions] update workflow files to match the shared templates';
const message = '[actions] update workflow files to match ljharb/actions’ templates';
const notReport = /^not a comment on a fleet report; nothing to do$/m;

const report = {
	number: 9,
	body: `${marker}\nthe report`,
	user: { login: 'github-actions[bot]' },
};

/** @type {(body: string, login?: string) => Record<string, unknown>} */
function comment(body, login = 'maintainer') {
	return {
		id: 77,
		body,
		user: { login },
		html_url: commentURL, // eslint-disable-line camelcase
	};
}

/**
 * @type {(options?: {
 *   workflows?: Workflows | null,
 *   config?: string,
 *   isPrivate?: boolean,
 *   defaultBranch?: string | null,
 *   packageJson?: string,
 *   packageJsonMode?: number,
 * }) => RepoSpec}
 */
function repo({
	workflows = standardWorkflows(),
	config,
	isPrivate = false,
	defaultBranch = 'main',
	packageJson,
	packageJsonMode = 0o100644,
} = {}) {
	return {
		data: {
			isArchived: false,
			isPrivate,
			defaultBranchRef: defaultBranch ? { name: defaultBranch } : null,
			config: typeof config === 'string' ? { text: config } : null,
			packageJson: typeof packageJson === 'string' ? { text: packageJson } : null,
			root: { entries: [{ name: '.github', mode: 0o40000 }].concat(typeof packageJson === 'string' ? [{ name: 'package.json', mode: packageJsonMode }] : []) },
			workflows: workflows && {
				entries: workflows.map(({ name, text }) => ({ name, type: 'blob', object: typeof text === 'string' ? { text } : {} })),
			},
		},
	};
}

/** @type {(name: string, text: string, workflows?: Workflows) => Workflows} */
function replacing(name, text, workflows = standardWorkflows()) {
	return [...workflows.filter((f) => f.name !== name), { name, text }];
}

/** @type {(workflows: Workflows) => Record<string, string>} */
function files(workflows) {
	return Object.fromEntries(workflows.map(({ name, text }) => [`.github/workflows/${name}`, String(text)]));
}

/**
 * @type {(t: Test, options: {
 *   event: unknown,
 *   github?: GitHubScenario,
 *   commands?: CommandsScenario,
 *   env?: Record<string, string>,
 *   throwStringOnSplit?: string,
 *   versions?: boolean,
 * }) => ChildResult}
 */
function run(
	t,
	{
		event,
		github = {},
		commands = { permissions: { maintainer: 'write' } },
		env = {},
		throwStringOnSplit,
		versions = false,
	},
) {
	const eventPath = path.join(tempDir(t, 'fleet-commands-event'), 'event.json');
	writeFileSync(eventPath, JSON.stringify(event));
	/** @type {Scenario} */
	const scenario = {
		github,
		commands,
		...throwStringOnSplit ? { throwStringOnSplit } : {},
		...versions ? { versions: versionFixture() } : {},
	};
	return runChild([script], {
		scenario,
		preload,
		env: {
			...gitIsolation,
			'INPUT_APP-ID': '1234',
			'INPUT_PRIVATE-KEY': privateKey(),
			INPUT_ACCOUNTS: 'ljharb',
			GITHUB_EVENT_PATH: eventPath,
			GITHUB_REPOSITORY: 'ljharb/actions',
			GITHUB_RUN_ID: '42',
			...env,
		},
	});
}

/** @type {(requests: Recorded[], method: string, pattern: RegExp) => Recorded[]} */
function matching(requests, method, pattern) {
	return requests.filter((r) => r.method === method && pattern.test(r.path));
}

// the token the App's bot reacts and replies with, from its installation on the repository the comment is in
const issueToken = 'token ghs_installation_99';

/**
 * The requests after getting the App's token for the report's repository, which must be the first: for only that repository, that can only write issues.
 * @type {(t: Test, requests: Recorded[], label: string) => Recorded[]}
 */
function asBot(t, requests, label) {
	t.deepEqual(
		requests.slice(0, 2).map((r) => [`${r.method} ${r.path}`, r.body]),
		[
			['GET /repos/ljharb/actions/installation', null],
			['POST /app/installations/99/access_tokens', { repositories: ['actions'], permissions: { issues: 'write', metadata: 'read' } }],
		],
		`${label}: first gets the App’s token for only this repository, that can only write issues`,
	);
	return requests.slice(2);
}

/**
 * A valid command, as parsed.
 * @type {(line: string) => Run}
 */
function identifiable(line) {
	const command = parseCommand(line);
	if (command.type !== 'fix' && command.type !== 'merge') {
		throw new TypeError(`not a command: ${line}`);
	}
	return command;
}

/** @type {(requests: Recorded[]) => string[]} */
function marked(requests) {
	return matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/9\/comments$/).map((r) => r.body.body);
}

/**
 * The reply's comments, as they're shown: without the hidden marker each starts with (see `marked`).
 * @type {(requests: Recorded[]) => string[]}
 */
function replies(requests) {
	return marked(requests).map(unmarked);
}

/** @type {(requests: Recorded[]) => string[]} */
function changes(requests) {
	return requests.filter((r) => r.method !== 'GET' && (/\/(?:pulls|issues)\b/).test(r.path) && !(/\/ljharb\/actions\//).test(r.path)).map((r) => `${r.method} ${r.path}`);
}

/** @type {(dryRun: boolean) => string} */
function privateNote(dryRun) {
	return `Private repositories matching these filters, if any, ${dryRun ? 'would also be' : 'were also'} processed; nothing about them is shown here.`;
}

/** @type {(line: string, rows: string[], extra?: string[], dryRun?: boolean) => string} */
function expectedReply(line, rows, extra = [], dryRun = false) {
	return [
		`\`${line}\` (${dryRun ? 'a dry run, so nothing was changed' : 'from each repository’s `fleet/workflows` branch'}; see [the run](https://github.com/ljharb/actions/actions/runs/42)):`,
		'',
		...rows.length > 0 ? ['| Repository | Outcome |', '| --- | --- |', ...rows] : [],
		...extra,
		'',
		privateNote(dryRun),
	].join('\n');
}

// GitHub never shows a mask in the log, and each token's is the same, whichever repository it's for
/** @type {(text: string) => string} */
function shown(text) {
	return text.split('\n').filter((l) => !l.startsWith('::add-mask::')).join('\n');
}

test('fleet/commands: ignores anything but a command on the report issue', (t) => {
	const events = [
		['no issue', {}],
		['a PR', { issue: { ...report, pull_request: {} }, comment: comment('/fix ljharb/*') }], // eslint-disable-line camelcase
		['an issue without a body', { issue: { ...report, body: null }, comment: comment('/fix ljharb/*') }],
		['an issue without the marker', { issue: { ...report, body: 'some other issue' }, comment: comment('/fix ljharb/*') }],
		['an issue without a creator', { issue: { number: 9, body: marker }, comment: comment('/fix ljharb/*') }],
	];
	events.forEach(([label, event]) => {
		const { status, stdout, requests } = run(t, { event });
		t.equal(status, 0, `${label}: exits successfully`);
		t.match(stdout, notReport, `${label}: says why it does nothing`);
		t.deepEqual(requests, [], `${label}: makes no request`);
	});

	['mallory', 'other-app[bot]'].forEach((login) => {
		const { status, stdout, requests } = run(t, { event: { issue: { ...report, user: { login } }, comment: comment('/fix ljharb/*') } });
		t.equal(status, 0, `an issue ${login} created: exits successfully`);
		t.match(stdout, notReport, `an issue ${login} created: says why it does nothing`);
		t.deepEqual(requests.map((r) => `${r.method} ${r.path}`), ['GET /app'], `an issue ${login} created: only reads the App, to compare its bot’s login`);
	});

	const other = run(t, { event: { issue: report, comment: comment('thanks!\n/fix ljharb/*') } });
	t.equal(other.status, 0, 'a comment that is not a command: exits successfully');
	t.match(other.stdout, /^not a command; nothing to do$/m, 'says why it does nothing');
	t.deepEqual(other.requests, [], 'makes no request');

	const author = run(t, {
		event: { issue: { ...report, user: { login: 'Fleet-Bot[bot]' } }, comment: comment('/frob') },
		github: { appSlug: 'fleet-bot' },
	});
	t.equal(author.status, 0, 'exits successfully');
	t.doesNotMatch(author.stdout, notReport, 'the report is also the issue the App’s bot created, whatever the case of its login');
	t.deepEqual(author.requests[0] && `${author.requests[0].method} ${author.requests[0].path}`, 'GET /app', 'found by reading the App’s slug');
	const rest = asBot(t, author.requests.slice(1), 'the App’s bot’s report');
	t.equal(replies(rest).length, 1, 'so a command on it gets a reply');
	t.ok(rest.filter((r) => r.method !== 'GET' || (/\/permission$/).test(r.path)).every((r) => r.authorization === issueToken), 'and the permission check, the reaction, and the reply are all the App’s bot’s');

	t.end();
});

test('fleet/commands: only people with write access can run commands', (t) => {
	/** @type {[string, Record<string, string>][]} */
	const cases = [['no access', {}], ['read access', { maintainer: 'read' }]];
	cases.forEach(([label, permissions]) => {
		const { status, stdout, requests } = run(t, { event: { issue: report, comment: comment('/fix ljharb/*') }, commands: { permissions } });
		t.equal(status, 0, `${label}: exits successfully`);
		const rest = asBot(t, requests, label);
		t.deepEqual(
			rest.map((r) => `${r.method} ${r.path}`),
			[
				'GET /repos/ljharb/actions/collaborators/maintainer/permission',
				'POST /repos/ljharb/actions/issues/9/comments',
			],
			`${label}: asks for the commenter’s permission, then only replies: no reaction, and no discovery`,
		);
		t.deepEqual(rest.map((r) => r.authorization), [issueToken, issueToken], `${label}: both as the App’s bot`);
		t.deepEqual(replies(requests), ['Only people with write access to this repository can run fleet commands, so nothing was done.'], `${label}: says they’re not allowed`);
		t.match(stdout, new RegExp(`^the commenter’s permission is \`${permissions.maintainer ?? 'none'}\`; nothing done$`, 'm'), `${label}: logs why`);
	});

	t.end();
});

test('fleet/commands: replies with the legend to anything it can’t run', (t) => {
	const cases = [
		['/frobnicate <b>everything</b>', 'Unknown command: `/frobnicate <b>everything</b>`.'],
		['/fix', '`/fix` needs at least one filter: every repository at once is too broad.'],
		['/dry-run fix', '`/dry-run fix` needs at least one filter: every repository at once is too broad.'],
		['/fix ljharb/* @everyone ![x](https://evil.example)', 'Unknown filters: `@everyone`, `![x](https://evil.example)`. Each filter of `/fix` here is a repository (`owner/name`), an account (`owner/*`), a workflow file name (`*.yml` or `*.yaml`), or a kind of discrepancy (`missing`, `drifted`, or `unexpected`).'],
		['/dry-run fix ljharb', 'Unknown filter: `ljharb`. Each filter of `/dry-run fix` here is a repository (`owner/name`), an account (`owner/*`), a workflow file name (`*.yml` or `*.yaml`), or a kind of discrepancy (`missing`, `drifted`, or `unexpected`). An account is written with `/*`: `ljharb/*`.'],
	];
	cases.forEach(([body, expected]) => {
		const { status, stdout, requests } = run(t, { event: { issue: report, comment: comment(body, 'admin-person') }, commands: { permissions: { 'admin-person': 'admin' } } });
		t.equal(status, 0, `${body}: exits successfully`);
		const rest = asBot(t, requests, body);
		t.deepEqual(
			rest.map((r) => `${r.method} ${r.path}`),
			[
				'GET /repos/ljharb/actions/collaborators/admin-person/permission',
				'POST /repos/ljharb/actions/issues/comments/77/reactions',
				'POST /repos/ljharb/actions/issues/9/comments',
				'DELETE /repos/ljharb/actions/issues/comments/77/reactions/501',
				'POST /repos/ljharb/actions/issues/comments/77/reactions',
			],
			`${body}: reacts, replies, then swaps its reaction, and does nothing else`,
		);
		t.deepEqual(rest[1].body, { content: 'eyes' }, `${body}: reacts with 👀`);
		t.deepEqual(rest[4].body, { content: 'confused' }, `${body}: then, since it isn’t a valid command, swaps the 👀 for 😕`);
		t.deepEqual(rest.map((r) => r.authorization), [issueToken, issueToken, issueToken, issueToken, issueToken], `${body}: all as the App’s bot`);
		t.deepEqual(replies(requests), [`${expected} Nothing was done.\n\n${legend()}`], `${body}: explains, then shows the legend`);
		t.match(stdout, /^not a valid command; replied with how to use them$/m, `${body}: logs it`);
	});

	t.end();
});

test('fleet/commands: quotes a long command whole', (t) => {
	const line = `/dry-run fix ${Array(30).fill('ljharb/nope').join(' ')}`;
	const { status, requests } = run(t, { event: { issue: report, comment: comment(`${line}\nmore`) } });
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(replies(requests), [expectedReply(line, [], ['No repository matches those filters.'], true)], 'in the reply');

	t.end();
});

test('fleet/commands: a reply too long for one comment goes on in more, with nothing left out', (t) => {
	const line = `/frob${'<b>x</b> @someone '.repeat(5000)}end`;
	const { status, requests } = run(t, { event: { issue: report, comment: comment(line) } });
	t.equal(status, 0, 'exits successfully');
	const bodies = replies(requests);
	t.ok(bodies.length > 1, `in several comments (${bodies.length})`);
	bodies.forEach((body, i) => t.ok(body.length <= 60000, `comment ${i + 1} (${body.length} characters) fits`));
	t.ok(bodies.slice(0, -1).every((body) => body.includes('_✂️ This item is too long to fit in one part, so it’s shown as its source')), 'the error, too long for any one comment, is shown as its source, in pieces');
	const sources = bodies.slice(0, -1).map((body) => body.match(/\n\n(?<ticks>`{3,})\n(?<source>[^]*)\n\k<ticks>(?:\n|$)/)?.groups?.source ?? '');
	t.equal(sources.join(''), `Unknown command: \`${line}\`. Nothing was done.`, 'which, together, are the whole error, quoting the whole command, inertly');
	t.ok(bodies.at(-1)?.endsWith(`\n\n${legend()}`), 'and the last comment ends with the legend');
	t.ok(bodies.slice(1).every((body, i) => body.startsWith(`_continued (${i + 2}/${bodies.length})_\n\n`)), 'each later comment says it continues the reply');

	t.end();
});

test('fleet/commands: considers only the repositories the `committer` input maintains', (t) => {
	const { status, requests } = run(t, {
		event: { issue: report, comment: comment('/dry-run fix ljharb/* other/*') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'own'), installedRepo('other', 'theirs'), installedRepo('other', 'unmaintained')] },
			repos: { 'ljharb/own': repo(), 'other/theirs': repo(), 'other/unmaintained': repo() },
			commits: { 'other/theirs': 1 },
		},
		env: { INPUT_COMMITTER: 'ljharb' },
	});
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(
		matching(requests, 'GET', /\/commits\?/).map((r) => r.path),
		['/repos/other/theirs/commits?committer=ljharb&per_page=1', '/repos/other/unmaintained/commits?committer=ljharb&per_page=1'],
		'each one in another account is checked for the `committer` input’s commits',
	);
	t.notOk(requests.some((r) => r.path === '/graphql' && JSON.stringify(r.body.variables).includes('unmaintained')), 'and one that isn’t maintained is never read');
	t.end();
});

test('fleet/commands: dry run', (t) => {
	const drifted = replacing('rebase.yml', 'nope\n');
	const { status, stdout, requests, summary } = run(t, {
		event: { issue: report, comment: comment('/dry-run fix ljharb/*') },
		github: {
			installations: [
				{ id: 1, account: { login: 'ljharb' } },
				{ id: 2, account: { login: 'stranger' } },
				{ id: 3, account: { login: 'ljharb' } },
			],
			installationRepos: {
				3: { status: 403, body: { message: 'Forbidden' } },
				1: [
					installedRepo('ljharb', 'clean'),
					installedRepo('ljharb', 'drifted'),
					installedRepo('ljharb', 'missing'),
					installedRepo('ljharb', 'fresh'),
					installedRepo('ljharb', 'secret', { private: true }),
					installedRepo('ljharb', 'untemplated'),
				],
			},
			repos: {
				'ljharb/clean': repo(),
				'ljharb/drifted': repo({ workflows: drifted }),
				'ljharb/missing': repo({ workflows: null }),
				'ljharb/fresh': repo({ workflows: replacing('node-pretest.yml', 'nope\n') }),
				'ljharb/secret': repo({ workflows: null, isPrivate: true }),
				'ljharb/untemplated': repo({ config: '{ "workflows": { "custom.yml": true } }' }),
			},
		},
		commands: {
			permissions: { maintainer: 'write' },
			pulls: {
				'ljharb/drifted': [{
					number: 4,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: 'abc' },
				}],
				'ljharb/missing': [{
					number: 5,
					state: 'closed',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: 'def' },
				}],
			},
		},
		env: { INPUT_ACCOUNTS: '', GITHUB_REPOSITORY_OWNER: 'ljharb' },
	});

	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^::warning::installation 2: its account is not in the allowed accounts; skipped$/m, 'warns about discovery failures, with only the repository’s owner allowed by default');
	t.notOk(stdout.includes('stranger'), 'never naming an account that isn’t allowed');
	t.match(stdout, /^::warning::installation 3: /m, 'including an installation that can’t be read');
	const missing = ['node-pretest.yml', 'rebase.yml', 'require-allow-edits.yml'].map((name) => `\`.github/workflows/${name}\`: added, since it’s missing`);
	const body = expectedReply(
		'/dry-run fix ljharb/*',
		[
			'| `ljharb/drifted` | would update https://github.com/ljharb/drifted/pull/4<br>`.github/workflows/rebase.yml`: rewritten from its template, since it has drifted |',
			'| `ljharb/fresh` | would create a PR<br>`.github/workflows/node-pretest.yml`: rewritten from its template, since it has drifted |',
			`| \`ljharb/missing\` | would reopen and update https://github.com/ljharb/missing/pull/5<br>${missing.join('<br>')} |`,
			'| `ljharb/untemplated` | nothing to fix<br>left as it is: `.github/workflows/custom.yml`: `there is no template for it` |',
		],
		[
			'',
			'⚠️ Some repositories could not be read, so they were not considered; see [the run](https://github.com/ljharb/actions/actions/runs/42).',
		],
		true,
	);
	t.deepEqual(replies(requests), [body], 'replies with what it would do, in each public repository with discrepancies, by name; a clean one isn’t listed, and a private one isn’t mentioned');
	t.equal(summary, body, 'the run summary has the same');
	t.notOk(summary.includes('secret'), 'never naming a private repository');
	t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/(?:9\/comments|comments\/77\/reactions)$/).map((r) => r.authorization), [issueToken, issueToken, issueToken], 'reacting, replying, and reacting again, as the App’s bot');
	t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'rocket'], 'a dry run that succeeds swaps its 👀 for 🚀');
	t.deepEqual(matching(requests, 'DELETE', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions\/501$/).length, 1, 'removing the 👀 it added');
	t.match(stdout, /^::add-mask::ghs_installation_99$/m, 'whose token is masked');

	const tokens = matching(requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).filter((r) => r.body?.repositories);
	t.deepEqual(tokens.map((r) => r.body), ['drifted', 'fresh', 'missing', 'secret'].map((name) => ({ repositories: [name], permissions: { pull_requests: 'read' } })), 'reads each repository’s PRs with a token for only that repository, that can only read PRs, a private one’s last'); // eslint-disable-line camelcase
	const pulls = matching(requests, 'GET', /^\/repos\/ljharb\/drifted\/pulls\?/);
	t.equal(new URLSearchParams(pulls[0].path.split('?')[1]).get('head'), 'ljharb:fleet/workflows', 'from the `fleet/workflows` branch');
	t.deepEqual(changes(requests), [], 'changes nothing');
	t.deepEqual(matching(requests, 'GET', /^\/app$/), [], 'and never even looks up its bot user');

	t.end();
});

test('fleet/commands: an account whose installation is waiting on it to approve the App’s permissions is said in the reply', (t) => {
	const { status, stdout, requests } = run(t, {
		event: { issue: report, comment: comment('/dry-run fix es-shims/*') },
		github: {
			installations: [
				{ id: 1, account: { login: 'ljharb' }, permissions: { contents: 'read', metadata: 'read' } },
				{ id: 2, account: { login: 'es-shims' }, permissions: { metadata: 'read' } },
			],
			installationRepos: { 1: [installedRepo('ljharb', 'clean')], 2: [installedRepo('es-shims', 'unseen')] },
			repos: { 'ljharb/clean': repo() },
		},
		commands: { permissions: { maintainer: 'write' } },
		env: { INPUT_ACCOUNTS: 'ljharb es-shims' },
	});

	t.equal(status, 0, 'exits successfully');
	t.notOk((/^::warning::/m).test(stdout), 'without a warning');
	t.deepEqual(
		replies(requests),
		[
			expectedReply(
				'/dry-run fix es-shims/*',
				[],
				[
					'No repository matches those filters.',
					'',
					'⏳ Waiting on permission approval: `es-shims`; until each of these accounts approves the App’s permissions, its repositories are not considered.',
				],
				true,
			),
		],
		'the reply says its repositories weren’t considered, rather than only that nothing matched',
	);
	t.deepEqual(matching(requests, 'POST', /^\/app\/installations\/2\/access_tokens$/), [], 'no token is asked for for the waiting installation');

	t.end();
});

test('fleet/commands: filters', (t) => {
	const github = {
		installations: [
			{ id: 1, account: { login: 'ljharb' } },
			{ id: 2, account: { login: 'es-shims' } },
			{ id: 3, account: { login: 'inspect-js' } },
			// skipped on purpose, so the reply doesn't warn about it
			{ id: 4, account: { login: 'stranger' } },
		],
		installationRepos: {
			1: [installedRepo('ljharb', 'a'), installedRepo('ljharb', 'b'), installedRepo('ljharb', 'clean'), installedRepo('ljharb', 'gone'), installedRepo('ljharb', 'secret', { private: true })],
			2: [installedRepo('es-shims', 'c')],
			3: [installedRepo('inspect-js', 'd')],
		},
		repos: {
			'ljharb/a': repo({ workflows: null }),
			'ljharb/b': repo({ workflows: replacing('rebase.yml', 'nope\n') }),
			// `ljharb/gone` is not found by GraphQL
			'ljharb/clean': repo(),
			'ljharb/secret': repo({ workflows: null, isPrivate: true }),
			'es-shims/c': repo({ workflows: replacing('rebase.yml', 'nope\n').filter((f) => f.name !== 'node-pretest.yml') }),
			// `engines.node` needs only `node.yml`
			'inspect-js/d': repo({
				packageJson: '{ "engines": { "node": "^20" } }',
				workflows: [...standardWorkflows(), { name: 'node.yml', text: nodeWorkflow() }, { name: 'node-tens.yml', text: nodeWorkflow() }],
			}),
		},
	};
	/** @type {(name: string) => string} */
	const add = (name) => `\`.github/workflows/${name}\`: added, since it’s missing`;
	/** @type {(name: string) => string} */
	const rewrite = (name) => `\`.github/workflows/${name}\`: rewritten from its template, since it has drifted`;
	/** @type {(...parts: string[]) => string} */
	const create = (...parts) => ['would create a PR', ...parts].join('<br>');
	/** @type {[string, string[], string[]?][]} */
	const cases = [
		[
			'/dry-run fix es-shims/* inspect-js/*',
			[
				`| \`es-shims/c\` | ${create(add('node-pretest.yml'), rewrite('rebase.yml'))} |`,
				`| \`inspect-js/d\` | ${create('`.github/workflows/node-tens.yml`: deleted, since it’s unexpected')} |`,
			],
		],
		// a private repository matches like any other, but is never mentioned
		[
			'/dry-run fix REBASE.yml LJHarb/*',
			[
				`| \`ljharb/a\` | ${create(add('rebase.yml'))} |`,
				`| \`ljharb/b\` | ${create(rewrite('rebase.yml'))} |`,
			],
		],
		[
			'/dry-run fix rebase.yml drifted',
			[
				`| \`es-shims/c\` | ${create(rewrite('rebase.yml'))} |`,
				`| \`ljharb/b\` | ${create(rewrite('rebase.yml'))} |`,
			],
		],
		[
			'/dry-run fix ljharb/A es-shims/c missing',
			[
				`| \`es-shims/c\` | ${create(add('node-pretest.yml'))} |`,
				`| \`ljharb/a\` | ${create(add('node-pretest.yml'), add('rebase.yml'), add('require-allow-edits.yml'))} |`,
			],
		],
		[
			'/dry-run fix ljharb/clean ljharb/b inspect-js/d ljharb/*',
			[
				`| \`ljharb/b\` | ${create(rewrite('rebase.yml'))} |`,
				'| `ljharb/clean` | nothing to fix |',
			],
		],
		['/dry-run fix ljharb/clean missing', ['| `ljharb/clean` | nothing to fix |']],
		['/dry-run fix ljharb/gone rebase.yml', ['| `ljharb/gone` | failed: `could not read the repository’s state` |']],
		['/dry-run fix ljharb/nope', [], ['No repository matches those filters.']],
		['/dry-run fix ljharb/secret ljharb/secret', [], ['No repository matches those filters.']],
		[
			'/dry-run fix ljharb/* missing',
			[
				`| \`ljharb/a\` | ${create(add('node-pretest.yml'), add('rebase.yml'), add('require-allow-edits.yml'))} |`,
			],
		],
		[
			'/dry-run fix ljharb/*',
			[
				`| \`ljharb/a\` | ${create(add('node-pretest.yml'), add('rebase.yml'), add('require-allow-edits.yml'))} |`,
				`| \`ljharb/b\` | ${create(rewrite('rebase.yml'))} |`,
				'| `ljharb/gone` | failed: `could not read the repository’s state` |',
			],
		],
		// naming every allowed account narrows nothing
		[
			'/dry-run fix inspect-js/* ljharb/* es-shims/*',
			[
				`| \`es-shims/c\` | ${create(add('node-pretest.yml'), rewrite('rebase.yml'))} |`,
				`| \`inspect-js/d\` | ${create('`.github/workflows/node-tens.yml`: deleted, since it’s unexpected')} |`,
				`| \`ljharb/a\` | ${create(add('node-pretest.yml'), add('rebase.yml'), add('require-allow-edits.yml'))} |`,
				`| \`ljharb/b\` | ${create(rewrite('rebase.yml'))} |`,
				'| `ljharb/gone` | failed: `could not read the repository’s state` |',
			],
		],
		['/dry-run fix ljharb/* missing es-shims/c', [], ['No repository matches those filters.']],
	];
	// which of them match `ljharb/secret`, which has every standard file missing
	const privateMatches = new Set([
		'/dry-run fix REBASE.yml LJHarb/*',
		'/dry-run fix ljharb/secret ljharb/secret',
		'/dry-run fix ljharb/* missing',
		'/dry-run fix ljharb/*',
		'/dry-run fix inspect-js/* ljharb/* es-shims/*',
	]);
	cases.forEach(([line, rows, extra = []]) => {
		const { status, stdout, requests } = run(t, {
			event: { issue: report, comment: comment(line) },
			github,
			env: { INPUT_ACCOUNTS: 'ljharb es-shims inspect-js' },
			versions: true,
		});
		const failing = rows.some((row) => row.includes('| failed: '));
		t.equal(status, Number(failing), `${line}: ${failing ? 'fails, since a repository failed' : 'exits successfully'}`);
		t.deepEqual(replies(requests), [expectedReply(line, rows, extra, true)], `${line}: only the matching public repositories, and only their matching files`);
		const planned = matching(requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).some((r) => r.body?.repositories?.[0] === 'secret');
		t.equal(planned, privateMatches.has(line), `${line}: the private repository is ${privateMatches.has(line) ? '' : 'not '}planned, as the filters say`);
		t.notOk(stdout.includes('secret') || stdout.includes('private repositor'), `${line}: and never mentioned in the log`);
	});

	t.end();
});

test('fleet/commands: a reply for filters that match only private repositories is the same as for ones that match nothing', (t) => {
	/** @type {[string, boolean][]} */
	const cases = [['/dry-run fix ljharb/secret', true], ['/fix ljharb/secret', false], ['/fix ljharb/secret-broken', false]];
	cases.forEach(([line, dryRun]) => {
		const remotes = makeRemotes(t, { 'ljharb/secret': {} });
		const commands = { permissions: { maintainer: 'write' }, serverURL: remotes.serverURL };
		const env = { GITHUB_SERVER_URL: remotes.serverURL };
		const event = { issue: report, comment: comment(line) };
		const withPrivate = run(t, {
			event,
			github: {
				installations: [{ id: 1, account: { login: 'ljharb' } }],
				installationRepos: { 1: [installedRepo('ljharb', 'clean'), installedRepo('ljharb', 'secret', { private: true }), installedRepo('ljharb', 'secret-broken', { private: true })] },
				repos: {
					'ljharb/clean': repo(),
					'ljharb/secret': repo({ workflows: null, isPrivate: true }),
					// not on the git server at all, so fixing it fails
					'ljharb/secret-broken': repo({ workflows: null, isPrivate: true, defaultBranch: 'release-secret' }),
				},
			},
			commands,
			env,
		});
		const without = run(t, {
			event,
			github: {
				installations: [{ id: 1, account: { login: 'ljharb' } }],
				installationRepos: { 1: [installedRepo('ljharb', 'clean')] },
				repos: { 'ljharb/clean': repo() },
			},
			commands,
			env,
		});

		t.equal(withPrivate.status, 0, `${line}: exits successfully${line.endsWith('broken') ? ', though the private repository failed' : ''}`);
		t.equal(without.status, 0, `${line}: as it does when nothing matches`);
		t.deepEqual(replies(withPrivate.requests), [expectedReply(line, [], ['No repository matches those filters.'], dryRun).replace('https://github.com', remotes.serverURL)], `${line}: the reply says no repository matched`);
		t.deepEqual(replies(withPrivate.requests), replies(without.requests), `${line}: byte for byte what it says when nothing matches`);
		t.equal(withPrivate.summary, without.summary, `${line}: and so is the summary`);
		t.equal(shown(withPrivate.stdout), shown(without.stdout), `${line}: and the log`);
		t.equal(withPrivate.stderr, without.stderr, `${line}: and stderr`);

		const tokens = matching(withPrivate.requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).filter((r) => r.body?.repositories);
		t.deepEqual(tokens.map((r) => r.body.repositories), [[line.split('/').pop()]], `${line}: but the named private repository is processed`);
		if (line === '/fix ljharb/secret') {
			t.deepEqual(changes(withPrivate.requests), ['POST /repos/ljharb/secret/pulls'], `${line}: and fixed, in a PR`);
			t.equal(remotes.show('ljharb/secret', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), `${line}: from its template`);
		} else {
			t.deepEqual(changes(withPrivate.requests), [], `${line}: changing nothing`);
		}
	});

	t.end();
});

test('fleet/commands: fixes each repository in a PR from its `fleet/workflows` branch, carrying on past failures', (t) => {
	const drifted = replacing('node-pretest.yml', 'nope\n', replacing('rebase.yml', 'nope\n'));
	const remotes = makeRemotes(t, {
		'ljharb/new': {},
		'ljharb/existing': files(drifted),
		'ljharb/current': files(standardWorkflows()),
		'ljharb/clean': files(standardWorkflows()),
		'ljharb/foreign': files(replacing('rebase.yml', 'nope\n')),
		'ljharb/secret': {},
	});
	// an earlier `/fix` fixed only `rebase.yml`
	const earlier = remotes.commit('ljharb/existing', 'fleet/workflows', { '.github/workflows/rebase.yml': template('rebase.yml') }, { who: bot, from: 'main' });
	const foreign = remotes.commit('ljharb/foreign', 'fleet/workflows', { 'README.md': 'not the bot’s\n' }, { who: mallory, from: 'main' });
	const names = ['new', 'existing', 'current', 'clean', 'empty', 'foreign', 'secret', 'secret-broken'];

	const { status, stdout, requests, summary } = run(t, {
		event: { issue: report, comment: comment(`/fix ${names.map((n) => `ljharb/${n}`).join(' ')}\nplease`) },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: {
				1: names.map((n) => installedRepo('ljharb', n, { private: n.startsWith('secret') })),
			},
			repos: {
				'ljharb/new': repo({ workflows: null, config: '{ "workflows": { "node-twenties.yml": true } }' }),
				'ljharb/existing': repo({ workflows: drifted }),
				// the default branch has been fixed since it was read
				'ljharb/current': repo({ workflows: replacing('rebase.yml', 'nope\n') }),
				'ljharb/clean': repo(),
				'ljharb/empty': repo({ workflows: null, defaultBranch: null }),
				'ljharb/foreign': repo({ workflows: replacing('rebase.yml', 'nope\n') }),
				'ljharb/secret': repo({ workflows: null, isPrivate: true }),
				// not on the git server at all
				'ljharb/secret-broken': repo({ workflows: null, isPrivate: true }),
			},
		},
		commands: {
			permissions: { maintainer: 'write' },
			serverURL: remotes.serverURL,
			pulls: {
				'ljharb/existing': [{
					number: 3,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: earlier },
				}],
			},
		},
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});

	t.equal(status, 1, 'fails, since some repositories could not be fixed');
	t.match(stdout, /^::error::2 repositories could not be fixed$/m, 'saying how many');
	t.match(stdout, /^::warning::ljharb\/empty: the repository has no default branch$/m, 'warns about each failure');
	t.notOk(stdout.includes('secret') || stdout.includes('private repositor'), 'a private repository a filter names is fixed too, but nothing is logged about it, nor about its failure');

	const all = ['node-pretest.yml', 'rebase.yml', 'require-allow-edits.yml'];
	t.deepEqual(
		changes(requests),
		[
			'PATCH /repos/ljharb/existing/pulls/3',
			'POST /repos/ljharb/new/pulls',
			'POST /repos/ljharb/secret/pulls',
		],
		'updates the existing PR, and creates the others, a private one’s last; nothing else',
	);
	t.equal(remotes.show('ljharb/secret', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), 'the private one is fixed from its template too');

	const created = matching(requests, 'POST', /^\/repos\/ljharb\/new\/pulls$/)[0];
	t.equal(created.authorization, 'token ghs_installation_1', 'with the installation’s token');
	t.deepEqual(
		{ ...created.body, body: undefined },
		{
			base: 'main',
			head: 'fleet/workflows',
			title,
			body: undefined,
		},
		'from `fleet/workflows`, into the default branch, titled',
	);
	t.equal(
		created.body.body,
		[
			`This makes these workflow files match the templates in [\`ljharb/actions\`’s \`fleet/drift/templates\`](${remotes.serverURL}/ljharb/actions/tree/HEAD/fleet/drift/templates), as asked in [this comment](${commentURL}):`,
			'',
			...all.map((name) => `- \`.github/workflows/${name}\`: added, since it’s missing`),
			'',
			'These are left as they are:',
			'',
			'- `.github/workflows/node-twenties.yml`: ``there is no valid `engines.node` in `package.json` to derive its node version range from``',
		].join('\n'),
		'with a body listing each change and why, and what it left alone, linking the comment',
	);
	t.deepEqual(remotes.log('ljharb/new', 'main..fleet/workflows'), [`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`], 'one commit, by the bot');
	all.forEach((name) => {
		t.equal(remotes.show('ljharb/new', 'fleet/workflows', `.github/workflows/${name}`), template(name), `\`${name}\` is written from its template`);
	});

	const updated = matching(requests, 'PATCH', /^\/repos\/ljharb\/existing\/pulls\/3$/)[0];
	t.equal(updated.body.title, title, 'the existing PR is retitled');
	t.ok(updated.body.body.includes('- `.github/workflows/node-pretest.yml`: rewritten from its template, since it has drifted\n- `.github/workflows/rebase.yml`: rewritten'), 'and its body lists every file');
	t.deepEqual(
		remotes.log('ljharb/existing', 'main..fleet/workflows'),
		[
			`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`,
		],
		'the branch is rebuilt as one commit, replacing what it had',
	);
	t.equal(remotes.show('ljharb/existing', 'fleet/workflows', '.github/workflows/node-pretest.yml'), template('node-pretest.yml'), 'fixing the rest');

	t.equal(remotes.tip('ljharb/current', 'refs/heads/fleet/workflows'), '', 'nothing is pushed when the default branch already matches');
	t.equal(remotes.tip('ljharb/foreign', 'refs/heads/fleet/workflows'), foreign, 'a branch with someone else’s changes is left as it is');
	t.equal(remotes.show('ljharb/foreign', 'fleet/workflows', '.github/workflows/rebase.yml'), 'nope\n', 'unfixed');

	const tokens = matching(requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).filter((r) => r.body?.repositories);
	t.deepEqual(
		tokens.map((r) => r.body),
		['current', 'existing', 'foreign', 'new', 'secret', 'secret-broken'].map((name) => ({
			repositories: [name],
			permissions: {
				contents: 'write',
				pull_requests: 'write', // eslint-disable-line camelcase
				workflows: 'write',
			},
		})),
		'each with its own token, for only that repository, that can push workflow files and open PRs',
	);
	t.equal(matching(requests, 'GET', /^\/app$/).length, 1, 'the bot user is looked up once per installation');

	const [reply] = replies(requests);
	const rows = reply.split('\n').filter((line) => line.startsWith('| `'));
	t.deepEqual(rows.map((r) => r.split(' | ')[0]), ['| `ljharb/clean`', '| `ljharb/current`', '| `ljharb/empty`', '| `ljharb/existing`', '| `ljharb/foreign`', '| `ljharb/new`'], 'a row for each public repository, by name');
	t.deepEqual(
		rows.slice(0, 4),
		[
			'| `ljharb/clean` | nothing to fix |',
			'| `ljharb/current` | nothing to fix: `main` already matches |',
			'| `ljharb/empty` | failed: `the repository has no default branch` |',
			`| \`ljharb/existing\` | updated ${remotes.serverURL}/ljharb/existing/pull/3 |`,
		],
		'saying what happened to each',
	);
	t.match(rows[4], /^\| `ljharb\/foreign` \| failed: `.*has 1 commit\(s\) by someone else, so it is never overwritten.*` \|$/, 'including why one failed');
	t.equal(rows[5], `| \`ljharb/new\` | created ${remotes.serverURL}/ljharb/new/pull/1<br>left as it is: \`.github/workflows/node-twenties.yml\`: \`\`there is no valid \`engines.node\` in \`package.json\` to derive its node version range from\`\` |`, 'and what it left alone');
	t.notOk(rows.some((r) => r.includes('secret')), 'and not one for a private repository');
	t.ok(reply.endsWith(`\n\n${privateNote(false)}`), 'which only ends by saying that any private repositories matching were processed too');
	t.ok(reply.startsWith(`\`/fix ${names.map((n) => `ljharb/${n}`).join(' ')}\` (from each repository’s \`fleet/workflows\` branch;`), 'quoting only the command’s line');
	t.equal(summary, reply, 'the run summary has the same');

	t.end();
});

test('fleet/commands: rebuilding the App’s PR keeps what it put back when its CI failed, so it never oscillates', (t) => {
	const why = '      skip-engines: true # bin/tape requires node 8+, but the rest of tape supports 0.4+\n';
	const drifted = `${template('node-pretest.yml')}    with:\n${why}      bogus: 1\n`;
	const baseKeep = { 'node-pretest.yml': ['skip-pack'], 'node-tens.yml': ['skip-ls-check'] };
	const baseConfig = JSON.stringify({ relock: false, keep: baseKeep });
	const remotes = makeRemotes(t, {
		'ljharb/kept': { ...files(replacing('node-pretest.yml', drifted)), '.github/ljharb-actions.json': baseConfig },
	});
	// as `fleet-merge.yml` leaves it, after its CI failed: the input put back, and kept, alongside what the config already kept
	const restoredConfig = `${JSON.stringify({ relock: false, keep: { 'node-pretest.yml': ['skip-pack', 'skip-engines'], 'node-tens.yml': ['skip-ls-check'], 'node-twenties.yml': ['coverage'] } }, null, 2)}\n`;
	const restored = remotes.commit(
		'ljharb/kept',
		'fleet/workflows',
		{
			'.github/workflows/node-pretest.yml': `${template('node-pretest.yml')}    with:\n${why}`,
			'.github/ljharb-actions.json': restoredConfig,
		},
		{ who: bot, from: 'main' },
	);
	// and then `rebase.yml` drifted on the base
	remotes.commit('ljharb/kept', 'main', { '.github/workflows/rebase.yml': 'nope\n' });
	const workflows = replacing('rebase.yml', 'nope\n', replacing('node-pretest.yml', drifted));

	/** @type {() => ChildResult} */
	const fix = () => run(t, {
		event: { issue: report, comment: comment('/fix ljharb/kept') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'kept')] },
			repos: { 'ljharb/kept': repo({ workflows, config: baseConfig }) },
		},
		commands: {
			permissions: { maintainer: 'write' },
			serverURL: remotes.serverURL,
			pulls: {
				'ljharb/kept': [{
					number: 3,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: restored },
				}],
			},
		},
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});

	const first = fix();
	t.equal(first.status, 0, 'nothing failed');
	const rebuilt = remotes.tip('ljharb/kept', 'refs/heads/fleet/workflows');
	t.notEqual(rebuilt, restored, 'the PR is rebuilt');
	t.deepEqual(remotes.log('ljharb/kept', 'main..fleet/workflows'), [`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`], 'as one commit, on the base’s tip');
	t.equal(remotes.show('ljharb/kept', 'fleet/workflows', '.github/workflows/node-pretest.yml'), `${template('node-pretest.yml')}    with:\n${why}`, 'still passing the input it put back, as the base has it');
	t.equal(remotes.show('ljharb/kept', 'fleet/workflows', '.github/ljharb-actions.json'), restoredConfig, 'and still keeping it, with what the base keeps');
	t.equal(remotes.show('ljharb/kept', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), 'as well as fixing what drifted since');
	const [updated] = matching(first.requests, 'PATCH', /^\/repos\/ljharb\/kept\/pulls\/3$/);
	t.ok(updated.body.body.includes('- `.github/ljharb-actions.json`: keeps the inputs this PR put back when its CI failed, so they aren’t removed again\n'), 'saying so in its body');

	const second = fix();
	t.equal(second.status, 0, 'nothing failed');
	t.equal(remotes.tip('ljharb/kept', 'refs/heads/fleet/workflows'), rebuilt, 'fixing it again changes nothing: it doesn’t oscillate');
	t.ok(replies(second.requests)[0].includes(`| \`ljharb/kept\` | already up to date: ${remotes.serverURL}/ljharb/kept/pull/3 |`), 'and says so');
	t.end();
});

test('fleet/commands: a private repository’s outcome is never output, and is after every public one', (t) => {
	const remotes = makeRemotes(t, {
		'ljharb/alpha': {},
		'ljharb/zulu': {},
		'ljharb/gamma-secret': {},
		'ljharb/mid-secret': {},
	});
	// someone else's commit on its `fleet/workflows` branch, whose files a refusal would list
	remotes.commit('ljharb/mid-secret', 'fleet/workflows', { 'docs/acquisition-plan.md': 'shh\n' }, { who: mallory, from: 'main' });
	const names = ['alpha', 'beta-secret', 'empty', 'gamma-secret', 'mid-secret', 'zulu'];

	const {
		status,
		stdout,
		stderr,
		requests,
		summary,
	} = run(t, {
		event: { issue: report, comment: comment('/fix ljharb/*') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: names.map((n) => installedRepo('ljharb', n, { private: n.endsWith('-secret') })) },
			repos: {
				'ljharb/alpha': repo({ workflows: null }),
				// not on the git server at all, so cloning it fails
				'ljharb/beta-secret': repo({ workflows: null, isPrivate: true, defaultBranch: 'release-secret' }),
				'ljharb/empty': repo({ workflows: null, defaultBranch: null }),
				'ljharb/gamma-secret': repo({ workflows: null, isPrivate: true }),
				'ljharb/mid-secret': repo({ workflows: null, isPrivate: true }),
				'ljharb/zulu': repo({ workflows: null }),
			},
		},
		commands: { permissions: { maintainer: 'write' }, serverURL: remotes.serverURL },
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});

	t.equal(status, 1, 'fails, since a public repository could not be fixed');
	t.match(stdout, /^::error::1 repository could not be fixed$/m, 'not counting the private ones that failed');
	t.deepEqual(
		stdout.split('\n').filter((l) => (/^::(?:warning|error|notice)/).test(l)),
		[
			'::warning::ljharb/empty: the repository has no default branch',
			'::error::1 repository could not be fixed',
		],
		'warns about each public failure, and nothing about the private ones',
	);
	t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'confused'], 'a public failure swaps the 👀 for 😕');

	const tokens = matching(requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).filter((r) => r.body?.repositories);
	t.deepEqual(tokens.map((r) => r.body.repositories[0]), ['alpha', 'zulu', 'beta-secret', 'gamma-secret', 'mid-secret'], 'every public repository is fixed before any private one');
	t.deepEqual(changes(requests), ['POST /repos/ljharb/alpha/pulls', 'POST /repos/ljharb/zulu/pulls', 'POST /repos/ljharb/gamma-secret/pulls'], 'a private repository is still fixed');

	const [reply] = replies(requests);
	const secrets = ['secret', 'acquisition', 'release-', 'git clone', 'does not exist', 'someone else', 'private repositor', '2 of'];
	[['the log', stdout], ['stderr', stderr], ['the summary', summary], ['the reply', reply]].forEach(([where, text]) => {
		t.deepEqual(secrets.filter((secret) => text.includes(secret)), [], `${where} reveals nothing about a private repository`);
	});
	t.deepEqual(
		reply.split('\n').filter((l) => l.startsWith('| `')),
		[
			`| \`ljharb/alpha\` | created ${remotes.serverURL}/ljharb/alpha/pull/1 |`,
			'| `ljharb/empty` | failed: `the repository has no default branch` |',
			`| \`ljharb/zulu\` | created ${remotes.serverURL}/ljharb/zulu/pull/1 |`,
		],
		'the reply lists only the public repositories',
	);
	t.ok(reply.endsWith(`\n\n${privateNote(false)}`), 'and ends by saying only that any private repositories matching were processed too');
	t.end();
});

test('fleet/commands: never writes through a symbolic link', (t) => {
	const outside = tempDir(t, 'fleet-commands-outside');
	const victim = path.join(outside, 'rebase.yml');
	writeFileSync(victim, 'untouched\n');
	const remotes = makeRemotes(t, { 'ljharb/file': files(standardWorkflows()), 'ljharb/dir': {} });
	remotes.commit('ljharb/file', 'main', {}, { links: { '.github/workflows/rebase.yml': victim } });
	remotes.commit('ljharb/dir', 'main', {}, { links: { '.github': outside } });

	const { status, stdout, requests } = run(t, {
		event: { issue: report, comment: comment('/fix ljharb/file ljharb/dir') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'dir'), installedRepo('ljharb', 'file')] },
			repos: {
				// GitHub reads a link as a file whose text is where it points
				'ljharb/file': repo({ workflows: replacing('rebase.yml', victim) }),
				'ljharb/dir': repo({ workflows: null }),
			},
		},
		commands: { permissions: { maintainer: 'write' }, serverURL: remotes.serverURL },
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});

	t.equal(status, 1, 'fails, since one repository could not be fixed');
	t.match(stdout, /^::warning::ljharb\/dir: `\.github` is a symbolic link, so nothing is written through it$/m, 'refusing to write through a linked directory');
	t.equal(readFileSync(victim, 'utf8'), 'untouched\n', 'nothing outside the clone is written to');
	t.deepEqual(readdirSync(outside), ['rebase.yml'], 'or added');
	const [body] = replies(requests);
	t.ok(body.includes(`| \`ljharb/file\` | created ${remotes.serverURL}/ljharb/file/pull/1 |`), 'a linked file is fixed');
	t.equal(remotes.show('ljharb/file', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), 'by replacing the link with a regular file');
	t.ok(body.includes('| `ljharb/dir` | failed: '), 'and a linked directory fails its repository');

	t.end();
});

test('fleet/commands: the App’s PR keeps `.github/ljharb-actions.json` out of the published package, when it uses `npmignore`', (t) => {
	const configFile = '.github/ljharb-actions.json';
	/** @type {(ignore: string[], indent?: string | number) => string} */
	const pkg = (ignore, indent = '\t') => `${JSON.stringify(
		{
			name: 'pkg',
			scripts: { prepack: 'npmignore --auto --commentLines=autogenerated' },
			publishConfig: { ignore },
			version: '1.0.0',
		},
		null,
		indent,
	)}\n`;
	const before = pkg(['.github/workflows', 'test']);
	const after = pkg(['.github/workflows', configFile, 'test']);
	const crlf = pkg(['test'], 2).replace(/\n/g, '\r\n');
	const inline = before.replace('[\n\t\t\t".github/workflows",\n\t\t\t"test"\n\t\t]', '[".github/workflows", "test"]');
	const drifted = replacing('rebase.yml', 'nope\n');
	const keepConfig = `${JSON.stringify({ keep: { 'node-pretest.yml': ['skip-engines'] } }, null, 2)}\n`;
	/** @type {Record<string, { files: Record<string, string>, config?: string, packageJson?: string }>} */
	const specs = {
		adds: { files: { 'package.json': before, [configFile]: '{}\n' } },
		covered: { files: { 'package.json': pkg(['.github/']), [configFile]: '{}\n' } },
		crlf: { files: { 'package.json': crlf, [configFile]: '{}\n' } },
		executable: { files: { 'package.json': before, [configFile]: '{}\n' } },
		inline: { files: { 'package.json': inline, [configFile]: '{}\n' } },
		invalid: { files: { 'package.json': '{ nope', [configFile]: '{}\n' } },
		kept: { files: { 'package.json': before } },
		link: { files: { 'package.json': 'real.json', 'real.json': before, [configFile]: '{}\n' } },
		missing: { files: { [configFile]: '{}\n' } },
		noconfig: { files: { 'package.json': before } },
		plain: { files: { 'package.json': pkg([]).replace('npmignore --auto --commentLines=autogenerated', 'echo hi'), [configFile]: '{}\n' } },
		stale: { files: { 'package.json': after } },
		staleCovered: { files: { 'package.json': pkg(['.github', 'test']) } },
		stalePlain: { files: { 'package.json': pkg([configFile]).replace('npmignore --auto --commentLines=autogenerated', 'echo hi') } },
	};
	// a dry run reads only the API's state, where its `package.json` is executable
	const names = Object.keys(specs).filter((n) => n !== 'executable');
	// the link is committed as one after
	const remotes = makeRemotes(t, Object.fromEntries(names.map((n) => [
		`ljharb/${n}`,
		{ ...files(drifted), ...Object.fromEntries(Object.entries(specs[n].files).filter(([file]) => n !== 'link' || file !== 'package.json')) },
	])));
	remotes.commit('ljharb/link', 'main', {}, { links: { 'package.json': 'real.json' } });
	// as `fleet-merge.yml` leaves it, after its CI failed, in a repository with no config of its own: so `/fix` writes one
	const restored = remotes.commit(
		'ljharb/kept',
		'fleet/workflows',
		{
			'.github/workflows/node-pretest.yml': `${template('node-pretest.yml')}    with:\n      skip-engines: true\n`,
			[configFile]: keepConfig,
		},
		{ who: bot, from: 'main' },
	);

	/** @type {(line: string, only?: string[]) => ChildResult} */
	const fix = (line, only = names) => run(t, {
		event: { issue: report, comment: comment(line) },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: only.map((n) => installedRepo('ljharb', n)) },
			repos: Object.fromEntries(only.map((n) => {
				const { [configFile]: config, 'package.json': packageJson } = specs[n].files;
				return [
					`ljharb/${n}`,
					repo({
						workflows: drifted,
						config,
						packageJson,
						packageJsonMode: n === 'executable' ? 0o100755 : undefined,
					}),
				];
			})),
		},
		commands: {
			permissions: { maintainer: 'write' },
			serverURL: remotes.serverURL,
			pulls: {
				'ljharb/kept': [{
					number: 3,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: restored },
				}],
			},
		},
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});
	const ignoredLine = '- `package.json`: adds `.github/ljharb-actions.json` to `publishConfig.ignore`, so that `npmignore` keeps it out of the published package';
	const unignoredLine = '- `package.json`: removes `.github/ljharb-actions.json` from `publishConfig.ignore`, since there’s no such file';

	const dry = fix('/dry-run fix ljharb/adds ljharb/crlf ljharb/executable ljharb/noconfig ljharb/stale', [
		'adds',
		'crlf',
		'executable',
		'noconfig',
		'stale',
	]);
	t.equal(dry.status, 0, 'a dry run succeeds');
	const dryRows = replies(dry.requests)[0].split('\n').filter((l) => l.startsWith('| `'));
	t.deepEqual(
		dryRows,
		[
			`| \`ljharb/adds\` | would create a PR<br>\`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted<br>${ignoredLine.slice(2)} |`,
			`| \`ljharb/crlf\` | would create a PR<br>\`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted<br>${ignoredLine.slice(2)} |`,
			'| `ljharb/executable` | would create a PR<br>`.github/workflows/rebase.yml`: rewritten from its template, since it has drifted |',
			'| `ljharb/noconfig` | would create a PR<br>`.github/workflows/rebase.yml`: rewritten from its template, since it has drifted |',
			`| \`ljharb/stale\` | would create a PR<br>\`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted<br>${unignoredLine.slice(2)} |`,
		],
		'and says it would add it, only where the config file exists, and `package.json` is a regular file, and remove it where there’s no config file, as `/fix` would',
	);

	const { status, stdout, requests } = fix(`/fix ${names.map((n) => `ljharb/${n}`).join(' ')}`);
	t.equal(status, 0, 'nothing failed, not even a `package.json` that isn’t JSON, or is missing, or is a symbolic link');
	t.notOk((/::(?:warning|error)::/).test(stdout), 'nor warned');

	t.equal(remotes.show('ljharb/adds', 'fleet/workflows', 'package.json'), after, 'added right after `.github/workflows`, keeping the file’s indentation, key order, and trailing newline');
	t.deepEqual(remotes.log('ljharb/adds', 'main..fleet/workflows'), [`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`], 'in the PR’s one commit');
	const [created] = matching(requests, 'POST', /^\/repos\/ljharb\/adds\/pulls$/);
	t.ok(created.body.body.endsWith(`- \`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted\n${ignoredLine}`), 'saying so in its body');

	t.equal(remotes.show('ljharb/kept', 'fleet/workflows', configFile), keepConfig, 'a config file only the PR writes…');
	t.equal(remotes.show('ljharb/kept', 'fleet/workflows', 'package.json'), after, '…is added too');
	const [updated] = matching(requests, 'PATCH', /^\/repos\/ljharb\/kept\/pulls\/3$/);
	t.ok(updated.body.body.endsWith(ignoredLine), 'saying so in its body');

	t.equal(remotes.show('ljharb/stale', 'fleet/workflows', 'package.json'), before, 'with no config file, and the PR not writing one, its entry is removed');
	t.equal(remotes.show('ljharb/stale', 'fleet/workflows', configFile), null, 'and no config file is written');
	t.deepEqual(remotes.log('ljharb/stale', 'main..fleet/workflows'), [`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`], 'in the PR’s one commit');
	const [unignored] = matching(requests, 'POST', /^\/repos\/ljharb\/stale\/pulls$/);
	t.ok(unignored.body.body.endsWith(`- \`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted\n${unignoredLine}`), 'saying so in its body');

	t.equal(remotes.show('ljharb/crlf', 'fleet/workflows', 'package.json'), pkg(['test', configFile], 2).replace(/\n/g, '\r\n'), 'keeping `\\r\\n` line endings, throughout');
	t.equal(remotes.show('ljharb/crlf', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), 'still fixing the rest');
	t.deepEqual(remotes.log('ljharb/crlf', 'main..fleet/workflows'), [`${bot.name} <${bot.email}>|${bot.name} <${bot.email}>|${message}`], 'in the PR’s one commit');
	const [crlfPR] = matching(requests, 'POST', /^\/repos\/ljharb\/crlf\/pulls$/);
	t.ok(crlfPR.body.body.endsWith(`- \`.github/workflows/rebase.yml\`: rewritten from its template, since it has drifted\n${ignoredLine}`), 'saying so in its body');

	[
		['covered', 'already ignored'],
		['inline', 'an array is on one line, which `json-file-plus` would write on several'],
		['invalid', 'not JSON'],
		['plain', 'its package doesn’t use `npmignore`'],
		['noconfig', 'it has no config file, and the PR doesn’t write one'],
		['staleCovered', 'it has no config file, and only `.github` would ignore it'],
		['stalePlain', 'it has no config file, but its package doesn’t use `npmignore`'],
	].forEach(([n, why]) => {
		t.equal(remotes.show(`ljharb/${n}`, 'fleet/workflows', 'package.json'), specs[n].files['package.json'], `unchanged when ${why}`);
		t.equal(remotes.show(`ljharb/${n}`, 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), `but still fixed when ${why}`);
	});
	t.equal(remotes.show('ljharb/missing', 'fleet/workflows', 'package.json'), null, 'nor added when there’s none');
	t.equal(remotes.show('ljharb/link', 'fleet/workflows', 'package.json'), 'real.json', 'a symbolic link is left as it is, not written through');
	t.equal(remotes.show('ljharb/link', 'fleet/workflows', 'real.json'), before, 'nor what it points to');
	t.deepEqual(changes(requests), names.map((n) => (n === 'kept' ? 'PATCH /repos/ljharb/kept/pulls/3' : `POST /repos/ljharb/${n}/pulls`)), 'every PR is still made');

	const again = fix('/fix ljharb/adds', ['adds']);
	t.equal(again.status, 0, 'fixing it again succeeds');
	t.equal(remotes.show('ljharb/adds', 'fleet/workflows', 'package.json'), after, 'and doesn’t add it twice');

	t.end();
});

test('fleet/commands: a reply too long for a comment goes on in more, splitting only between rows', (t) => {
	const names = Array.from({ length: 400 }, (_, i) => `${'a-rather-long-repository-name-'.repeat(5)}${String(i).padStart(3, '0')}`);
	const { status, stdout, requests, summary } = run(t, {
		event: { issue: report, comment: comment('/dry-run fix ljharb/*') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			// none of them can be read, so each fails
			installationRepos: { 1: names.map((n) => installedRepo('ljharb', n)) },
		},
	});

	t.equal(status, 1, 'fails, since no repository could be checked');
	t.match(stdout, /^::error::400 repositories could not be fixed$/m, 'saying how many');
	const bodies = replies(requests);
	t.ok(bodies.length > 1, `the reply is in several comments (${bodies.length})`);
	bodies.forEach((body, i) => {
		t.ok(body.length <= 60000, `comment ${i + 1} (${body.length} characters) fits`);
		t.equal(body.startsWith(`_continued (${i + 1}/${bodies.length})_\n\n| Repository | Outcome |\n| --- | --- |\n| \`ljharb/`), i > 0, `comment ${i + 1} continues the table, with its header, only if it isn’t the first`);
		t.equal(body.endsWith(`\n\n_continued below (${i + 2}/${bodies.length})_`), i < bodies.length - 1, `comment ${i + 1} says the reply continues, unless it’s the last`);
	});
	const rows = bodies.flatMap((body) => body.split('\n').filter((l) => l.startsWith('| `ljharb/')));
	t.deepEqual(rows, names.map((n) => `| \`ljharb/${n}\` | failed: \`could not read the repository’s state\` |`), 'every row is in one of them, whole, in order, saying why it failed');
	t.ok(bodies[0].startsWith('`/dry-run fix ljharb/*` (a dry run, so nothing was changed; see [the run](https://github.com/ljharb/actions/actions/runs/42)):\n\n| Repository | Outcome |'), 'the first starts the reply');
	t.ok(bodies.at(-1)?.endsWith(`\n\n${privateNote(true)}`), 'and the last ends it, saying that any private repositories matching were processed too');
	t.equal(summary, bodies.join('\n\n---\n\n'), 'the run summary has every comment');
	bodies.concat(summary).forEach((body) => {
		t.notOk((/omitted|more repositories|…/).test(body), 'nothing is left out');
	});

	t.end();
});

test('fleet/commands: a reply too long for a run summary has as much of it as fits, and says where the rest is', (t) => {
	const line = `/dry-run fix ${'ljharb/* '.repeat(125000)}`.trim();
	const { status, stdout, requests, summary } = run(t, { event: { issue: report, comment: comment(line) } });
	t.equal(status, 0, 'exits successfully');
	const bodies = replies(requests);
	t.ok(bodies.length > 20, `the reply is in many comments (${bodies.length})`);
	bodies.forEach((body, i) => t.ok(body.length <= 60000, `comment ${i + 1} fits`));
	const sources = bodies.flatMap((body) => body.match(/\n\n(?<ticks>`{3,})\n(?<source>[^]*)\n\k<ticks>(?:\n|$)/)?.groups?.source ?? []);
	t.equal(sources.join(''), `\`${line}\` (a dry run, so nothing was changed; see [the run](https://github.com/ljharb/actions/actions/runs/42)):`, 'quoting the whole command, in pieces');
	t.ok(bodies.at(-1)?.endsWith(`No repository matches those filters.\n\n${privateNote(true)}`), 'and the last comment ends the reply');

	t.ok(Buffer.byteLength(summary) <= 1000000, `the run summary (${Buffer.byteLength(summary)} bytes) fits in 1 MiB`);
	const inSummary = summary.split('\n\n---\n\n');
	const rest = inSummary.pop();
	t.ok(inSummary.length > 1 && inSummary.length < bodies.length, `it has the first ${inSummary.length} comments`);
	t.deepEqual(inSummary, bodies.slice(0, inSummary.length), 'each as it is in the reply');
	const links = bodies.slice(inSummary.length).map((_, i) => `[${inSummary.length + i + 1}](https://github.com/ljharb/actions/issues/9#issuecomment-${inSummary.length + i + 1})`);
	t.equal(rest, `The rest of the reply (from part ${inSummary.length + 1} of ${bodies.length}) doesn’t fit in this run summary (GitHub’s limit for one is 1 MiB); it’s in its comments on the issue: ${links.join(', ')}.`, 'then where the rest is');
	t.notOk(stdout.includes('ljharb/* ljharb/*'), 'the log never repeats the command, which could name a private repository');

	t.end();
});

test('fleet/commands: a reply that fails partway is still in the run summary, as far as it has room', (t) => {
	const line = `/dry-run fix ${'ljharb/* '.repeat(125000)}`.trim();
	const { status, stdout, requests, summary } = run(t, {
		event: { issue: report, comment: comment(line) },
		github: { commentErrorAfter: 2 },
	});
	t.equal(status, 1, 'fails');
	t.match(stdout, /^::error::.*comment failed/m, 'with the error');
	const attempted = requests.filter((r) => r.method === 'POST' && (/\/issues\/9\/comments$/).test(r.path)).map((r) => unmarked(String(r.body.body)));
	t.equal(attempted.length, 3, 'having posted two comments, and failed on the third');
	const inSummary = summary.split('\n\n---\n\n');
	const rest = inSummary.pop();
	t.deepEqual(inSummary.slice(0, 3), attempted, 'the run summary has the comments, posted or not, as far as it has room');
	t.match(String(rest), /^The rest of the reply \(from part \d+ of \d+\) doesn’t fit in this run summary \(GitHub’s limit for one is 1 MiB\), and \d+ of its parts could not be posted \(this job’s log has the error\): run the command again to see them\.$/, 'and says the rest could not be posted');

	// failing on the last comment, after the ones the run summary has no room for were posted
	const total = replies(run(t, { event: { issue: report, comment: comment(line) } }).requests).length;
	const late = run(t, {
		event: { issue: report, comment: comment(line) },
		github: { commentErrorAfter: total - 1 },
	});
	t.equal(late.status, 1, 'failing on the last comment fails too');
	const lateRest = late.summary.split('\n\n---\n\n').pop();
	t.match(String(lateRest), new RegExp(`^The rest of the reply \\(from part (\\d+) of ${total}\\) doesn’t fit in this run summary \\(GitHub’s limit for one is 1 MiB\\); it’s in its comments on the issue: (?:\\[\\d+\\]\\(https://github\\.com/ljharb/actions/issues/9#issuecomment-\\d+\\)(?:, )?)+, but 1 of its parts could not be posted \\(this job’s log has the error\\): run the command again to see them\\.$`), 'linking the ones that were posted, and saying the last could not be');

	t.end();
});

test('fleet/commands: an error that isn’t an `Error`, and the system temp directory', (t) => {
	const unexpected = [...standardWorkflows(), { name: 'node.yml', text: nodeWorkflow() }, { name: 'node-tens.yml', text: nodeWorkflow() }];
	const remotes = makeRemotes(t, { 'ljharb/conflict': {}, 'ljharb/plain': {}, 'ljharb/unexpected': { ...files(unexpected), 'package.json': '{ "engines": { "node": "^20" } }' } });
	// since the default branch was read, it gained every file it needs, though `rebase.yml` drifted, so that's all fixing it changes
	remotes.commit('ljharb/conflict', 'main', {
		'.github/workflows/node-pretest.yml': template('node-pretest.yml'),
		'.github/workflows/require-allow-edits.yml': template('require-allow-edits.yml'),
		'.github/workflows/rebase.yml': 'other\n',
	});

	const { status, stdout, requests } = run(t, {
		event: { issue: report, comment: comment('/fix ljharb/*') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'conflict'), installedRepo('ljharb', 'plain'), installedRepo('ljharb', 'unexpected')] },
			repos: {
				'ljharb/conflict': repo({ workflows: null }),
				'ljharb/plain': repo({ workflows: null }),
				// `engines.node` needs only `node.yml`
				'ljharb/unexpected': repo({ packageJson: '{ "engines": { "node": "^20" } }', workflows: unexpected }),
			},
		},
		commands: { permissions: { maintainer: 'write' }, serverURL: remotes.serverURL },
		env: { GITHUB_SERVER_URL: remotes.serverURL, RUNNER_TEMP: '' },
		// listing the files it changes throws a string
		throwStringOnSplit: '.github/workflows/rebase.yml\0',
		versions: true,
	});

	t.equal(status, 1, 'fails');
	t.match(stdout, /^::error::1 repository could not be fixed$/m, 'saying how many, in the singular');
	t.match(stdout, /^::warning::ljharb\/conflict: \.github\/workflows\/rebase\.yml/m, 'logs the thrown value');
	const [body] = replies(requests);
	t.ok(body.includes('| `ljharb/conflict` | failed: `.github/workflows/rebase.yml'), 'and replies with it');
	t.ok(body.includes(`| \`ljharb/plain\` | created ${remotes.serverURL}/ljharb/plain/pull/1 |`), 'carrying on with the next repository, cloned into the system’s temp directory without `RUNNER_TEMP`');
	t.equal(remotes.show('ljharb/plain', 'fleet/workflows', '.github/workflows/rebase.yml'), template('rebase.yml'), 'and pushed');
	t.ok(body.includes(`| \`ljharb/unexpected\` | created ${remotes.serverURL}/ljharb/unexpected/pull/1 |`), 'and the next');
	t.equal(remotes.show('ljharb/unexpected', 'fleet/workflows', '.github/workflows/node-tens.yml'), null, 'deleting an unexpected file');
	t.equal(remotes.show('ljharb/unexpected', 'fleet/workflows', '.github/workflows/node.yml'), nodeWorkflow(), 'and leaving the rest');

	t.end();
});

test('fleet/commands: failures', (t) => {
	const noEvent = run(t, { event: {}, env: { GITHUB_EVENT_PATH: '' } });
	t.equal(noEvent.status, 1, 'no event fails');
	t.match(noEvent.stdout, /^::error::Error: ENOENT/m, 'with the error');

	const thrown = run(t, {
		event: { issue: report, comment: comment('/fix ljharb/*') },
		env: { GITHUB_REPOSITORY: 'fleet-test-throw' },
		throwStringOnSplit: 'fleet-test-throw',
	});
	t.equal(thrown.status, 1, 'a thrown non-Error fails');
	t.match(thrown.stdout, /^::error::fleet-test-throw$/m, 'with the stringified value');

	const noKey = run(t, { event: { issue: report, comment: comment('/fix ljharb/*') }, env: { 'INPUT_PRIVATE-KEY': '' } });
	t.equal(noKey.status, 1, 'a missing private key fails');
	t.match(noKey.stdout, /^::error::Error: Input required and not supplied: private-key$/m, 'with the error');
	t.deepEqual(noKey.requests, [], 'before any request');

	const denied = run(t, { event: { issue: report, comment: comment('/fix ljharb/*') }, github: { deniedPermissions: ['issues'] } });
	t.equal(denied.status, 1, 'an App without the Issues permission fails');
	t.ok(denied.stdout.split('\n').includes('::error::Error: the fleet GitHub App could not get a token to write issues in `ljharb/actions` (HTTP 422): the App needs the “Issues: Read and write” repository permission, and must be installed on `ljharb/actions`. After that permission is added to the App, its installation on `ljharb` must approve it (from the account’s settings, under “Applications”, or from GitHub’s email about it) before the App can use it.'), 'saying which permission it needs, and that its installation must approve it');
	t.deepEqual(denied.requests.map((r) => `${r.method} ${r.path}`), ['GET /repos/ljharb/actions/installation', 'POST /app/installations/99/access_tokens'], 'having done nothing else: no permission check, reaction, or reply');

	t.end();
});

test('fleet/commands: a bot’s comment is never read as a command, even on the report', (t) => {
	const { status, stdout, requests } = run(t, {
		event: { issue: report, comment: { ...comment('/fix ljharb/*', 'ljharb-fleet[bot]'), user: { login: 'ljharb-fleet[bot]', type: 'Bot' } } },
	});
	t.equal(status, 0, 'succeeds');
	t.match(stdout, /^a bot’s comment; nothing to do$/m, 'says why it did nothing');
	t.deepEqual(requests, [], 'makes no request at all');
	t.end();
});

test('fleet/commands: a comment anywhere but the report never needs the App’s key', (t) => {
	const { status, stdout, requests } = run(t, {
		event: { issue: { number: 3, body: 'something else', user: { login: 'someone' } }, comment: comment('/fix ljharb/*') },
		env: { 'INPUT_PRIVATE-KEY': '' },
	});
	t.equal(status, 0, 'succeeds without a private key');
	t.match(stdout, notReport, 'says it isn’t the report');
	t.deepEqual(requests, [], 'makes no request at all');
	t.end();
});

test('fleet/commands: swapping the 👀 is only a best effort', (t) => {
	/** @type {[string, { remove?: number, finish?: number }, string[], string | null][]} */
	const cases = [
		['someone already removed the 👀', { remove: 404 }, ['eyes', 'confused'], null],
		['removing the 👀 fails', { remove: 500 }, ['eyes'], 'could not mark the command as failed: could not be read (HTTP 500)'],
		['adding the 😕 fails', { finish: 500 }, ['eyes', 'confused'], 'could not mark the command as failed: could not be read (HTTP 500)'],
	];
	cases.forEach(([label, reactions, contents, warning]) => {
		const { status, stdout, requests } = run(t, {
			event: { issue: report, comment: comment('/frobnicate') },
			commands: { permissions: { maintainer: 'write' }, reactions },
		});
		t.equal(status, 0, `${label}: still exits as the command itself went`);
		t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), contents, `${label}: reacts with ${contents.join(', then ')}`);
		t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/9\/comments$/).length, 1, `${label}: and still replies`);
		const warnings = stdout.split('\n').filter((l) => l.startsWith('::warning::'));
		t.deepEqual(warnings, warning ? [`::warning::${warning}`] : [], `${label}: ${warning ? 'warns' : 'without a warning'}`);
	});
	t.end();
});

test('fleet/commands: a command that worked gets 🚀, and saying so failing only warns', (t) => {
	[undefined, 500].forEach((finish) => {
		const { status, stdout, requests } = run(t, {
			event: { issue: report, comment: comment('/dry-run fix ljharb/*') },
			commands: { permissions: { maintainer: 'write' }, reactions: finish ? { finish } : {} },
		});
		const label = finish ? 'adding the 🚀 fails' : 'adding the 🚀 works';
		t.equal(status, 0, `${label}: exits successfully`);
		t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'rocket'], `${label}: swaps the 👀 for 🚀`);
		t.deepEqual(stdout.split('\n').filter((l) => l.startsWith('::warning::could not mark')), finish ? ['::warning::could not mark the command as done: could not be read (HTTP 500)'] : [], `${label}: ${finish ? 'warns' : 'without a warning'}`);
	});
	t.end();
});

test('fleet/commands: updating the App’s PR hides what it said on it that no longer applies', (t) => {
	const drifted = replacing('rebase.yml', 'nope\n');
	const remotes = makeRemotes(t, { 'ljharb/said': files(drifted) });
	const oldTip = remotes.tip('ljharb/said', 'main');
	const earlier = remotes.commit('ljharb/said', 'fleet/workflows', { 'README.md': 'stale\n' }, { who: bot, from: 'main' });
	remotes.commit('ljharb/said', 'main', { 'README.md': 'moved\n' });
	/** @type {(github?: GitHubScenario) => ChildResult} */
	const fix = (github = {}) => run(t, {
		event: { issue: report, comment: comment('/fix ljharb/said') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'said')] },
			repos: { 'ljharb/said': repo({ workflows: drifted }) },
			...github,
		},
		commands: {
			permissions: { maintainer: 'write' },
			serverURL: remotes.serverURL,
			pulls: {
				'ljharb/said': [{
					number: 3,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha: earlier },
				}],
			},
			comments: {
				'ljharb/said#3': [
					{ node_id: 'C_conflict', user: { login: bot.name }, body: `${saidMarker('conflict', earlier, oldTip)}\nconflicts` }, // eslint-disable-line camelcase
					{ node_id: 'C_stuck', user: { login: bot.name }, body: `${saidMarker('stuck', earlier)}\nstuck` }, // eslint-disable-line camelcase
					{ node_id: 'C_theirs', user: { login: mallory.name }, body: `${saidMarker('stuck', earlier)}\nnot the bot` }, // eslint-disable-line camelcase
				],
			},
		},
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});

	const { status, requests } = fix();
	t.equal(status, 0, 'nothing failed');
	t.ok(replies(requests)[0].includes(`| \`ljharb/said\` | updated ${remotes.serverURL}/ljharb/said/pull/3; hid 2 of the App’s earlier comments on it that no longer apply |`), 'says what it hid');
	t.deepEqual(
		requests.filter((r) => r.path === '/graphql' && r.body.variables.classifier).map((r) => [r.body.variables.id, r.body.variables.classifier]),
		[
			['C_conflict', 'RESOLVED'],
			['C_stuck', 'OUTDATED'],
		],
		'its conflict is resolved, and its having been stuck is outdated; anyone else’s are left alone',
	);

	remotes.commit('ljharb/said', 'main', { 'README.md': 'moved again\n' });
	const failed = fix({ minimizeFails: ['C_conflict', 'C_stuck'] });
	t.equal(failed.status, 0, 'a failure to hide them fails nothing');
	t.ok(replies(failed.requests)[0].includes(`| \`ljharb/said\` | updated ${remotes.serverURL}/ljharb/said/pull/3 |`), 'the PR is still updated');
	t.match(failed.stdout, /^::warning::could not hide 2 of the App’s earlier comments on one of its PRs that no longer apply \(FORBIDDEN\)$/m, 'it only warns, without saying where');

	remotes.commit('ljharb/said', 'main', { 'README.md': 'moved once more\n' });
	const secret = fix({
		installationRepos: { 1: [installedRepo('ljharb', 'said', { private: true })] },
		repos: { 'ljharb/said': repo({ workflows: drifted, isPrivate: true }) },
		minimizeFails: ['C_conflict', 'C_stuck'],
	});
	t.equal(secret.status, 0, 'in a private repository, a failure to hide them fails nothing');
	t.ok(secret.requests.some((r) => r.method === 'PATCH' && r.path === '/repos/ljharb/said/pulls/3'), 'the PR is still updated');
	t.deepEqual(secret.requests.filter((r) => r.path === '/graphql' && r.body.variables.classifier).map((r) => r.body.variables.id), ['C_conflict', 'C_stuck'], 'it tries to hide them');
	t.notOk(secret.stdout.includes('::warning::'), 'but its failing to isn’t logged at all');
	t.end();
});

test('fleet/commands: replying to a command hides the App’s earlier replies to the same command as outdated', (t) => {
	const fleetBot = 'fleet-bot[bot]';
	/** @type {(id: number, body: string, login?: string) => Record<string, unknown>} */
	const listed = (id, body, login = fleetBot) => ({
		id,
		node_id: `IC_${id}`, // eslint-disable-line camelcase
		body,
		user: { login },
	});
	const dryLine = '`/dry-run fix ljharb/nope` (a dry run, so nothing was changed; see [the run](https://github.com/ljharb/actions/actions/runs/1)):';
	const realLine = '`/fix LJHarb/Nope` (from each repository’s `fleet/workflows` branch; see [the run](https://github.com/ljharb/actions/actions/runs/2)):';
	const earlier = [
		listed(100, '/dry-run fix ljharb/nope', 'maintainer'),
		// an unmarked reply, from before replies had a marker, in two parts
		listed(101, `${dryLine}\n\nNo repository matches those filters.\n\n_continued below (2/2)_`),
		listed(102, '_continued (2/2)_\n\nthe rest'),
		listed(103, '/fix LJHarb/Nope', 'maintainer'),
		listed(104, `${realLine}\n\nNo repository matches those filters.`),
		listed(105, `${dryLine}\n\nquoted by someone else`, 'mallory'),
		listed(106, '`/dry-run fix ljharb/nope ljharb/other` (a dry run, so nothing was changed; see [the run](https://github.com/ljharb/actions/actions/runs/3)):'),
		listed(107, '`/dry-run merge ljharb/nope` (a dry run, so nothing was changed or queued; see [the run](https://github.com/ljharb/actions/actions/runs/4)):'),
		listed(108, `${dryLine}\n\nalready hidden`),
	];
	/** @type {(line: string, extra?: Record<string, unknown>[], github?: GitHubScenario) => ChildResult} */
	const reply = (line, extra = [], github = {}) => run(t, {
		event: { issue: report, comment: comment(line) },
		github: { minimized: ['IC_108'], ...github },
		commands: {
			permissions: { maintainer: 'write' },
			comments: { 'ljharb/actions#9': earlier.concat(extra) },
		},
	});
	/** @type {(requests: Recorded[]) => [string, string][]} */
	const hidden = (requests) => matching(requests, 'POST', /^\/graphql$/).filter((r) => r.body.variables.classifier).map((r) => [r.body.variables.id, r.body.variables.classifier]);

	const dry = reply('/dry-run fix ljharb/nope');
	t.equal(dry.status, 0, 'a dry run succeeds');
	t.deepEqual(hidden(dry.requests), [['IC_101', 'OUTDATED'], ['IC_102', 'OUTDATED']], 'hiding, as outdated, every part of the App’s earlier reply to the same dry run, even one without a marker; but never a real run’s reply, a command, anyone else’s comment, a reply to other filters or another verb, or one already hidden');
	t.equal(marked(dry.requests)[0], `${replyMarker(identifiable('/dry-run fix ljharb/nope'), 77)}\n${replies(dry.requests)[0]}`, 'its own reply starts with a hidden marker, so a later reply can find it, saying which comment it answers');
	t.match(dry.stdout, /^hid 2 of the App’s earlier replies to this command as outdated$/m, 'logging how many it hid');
	t.notOk(dry.stdout.includes('nope'), 'never which command it was');
	t.deepEqual(matching(dry.requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'rocket'], 'reacting as it would anyway');

	const real = reply('/FIX ljharb/nope', [listed(109, `${replyMarker(identifiable('/dry-run fix ljharb/nope'))}\n${dryLine}`)]);
	t.equal(real.status, 0, 'a real run succeeds');
	t.deepEqual(
		hidden(real.requests),
		[
			['IC_101', 'OUTDATED'],
			['IC_102', 'OUTDATED'],
			['IC_104', 'OUTDATED'],
			['IC_109', 'OUTDATED'],
		],
		'hiding the App’s earlier replies to dry runs of it, marked or not, and to real runs of it, whatever case its filters were in',
	);

	const merge = reply('/dry-run merge ljharb/nope');
	t.equal(merge.status, 0, '`/dry-run merge` succeeds');
	t.deepEqual(hidden(merge.requests), [['IC_107', 'OUTDATED']], 'and hides only the App’s earlier replies to it');

	const failing = reply('/dry-run fix ljharb/nope', [], { minimizeFails: ['IC_101'] });
	t.equal(failing.status, 0, 'failing to hide one fails nothing');
	t.deepEqual(hidden(failing.requests).map(([id]) => id), ['IC_101', 'IC_102'], 'still trying the rest');
	t.match(failing.stdout, /^::warning::could not hide 1 of the App’s earlier replies to this command as outdated \(FORBIDDEN\)$/m, 'only warning, without saying which command, or what GitHub said');
	t.notOk(failing.stdout.includes('nope'), 'never naming what the command names');
	t.deepEqual(matching(failing.requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'rocket'], 'and the command is still done');

	const unreadable = reply('/dry-run fix ljharb/nope', [], { nodesError: { status: 502 } });
	t.equal(unreadable.status, 0, 'failing to read them fails nothing');
	t.deepEqual(hidden(unreadable.requests), [], 'hiding nothing');
	t.match(unreadable.stdout, /^::warning::could not read the App’s earlier replies to this command, to hide them as outdated \(HTTP 502\)$/m, 'only warning');

	const partial = run(t, {
		event: { issue: report, comment: comment('/dry-run fix ljharb/nope') },
		github: { commentErrorAfter: 0 },
		commands: {
			permissions: { maintainer: 'write' },
			comments: { 'ljharb/actions#9': earlier },
		},
	});
	t.equal(partial.status, 1, 'a reply that couldn’t be posted fails');
	t.deepEqual(hidden(partial.requests), [], 'and hides nothing, since nothing replaces them');
	t.end();
});

test('fleet/commands: replying to a command hides the command too, as resolved, since the App has answered it', (t) => {
	/** @type {(body: string, login?: string) => Record<string, unknown>} */
	const answerable = (body, login) => ({ ...comment(body, login), node_id: 'IC_77' }); // eslint-disable-line camelcase
	const earlier = [
		{
			id: 100,
			node_id: 'IC_100', // eslint-disable-line camelcase
			body: '`/dry-run fix ljharb/nope` (a dry run, so nothing was changed; see [the run](https://github.com/ljharb/actions/actions/runs/1)):',
			user: { login: 'fleet-bot[bot]' },
		},
	];
	/** @type {(requests: Recorded[]) => [string, string][]} */
	const hidden = (requests) => matching(requests, 'POST', /^\/graphql$/).filter((r) => r.body.variables.classifier).map((r) => [r.body.variables.id, r.body.variables.classifier]);

	const answered = run(t, {
		event: { issue: report, comment: answerable('/dry-run fix ljharb/nope') },
		commands: {
			permissions: { maintainer: 'write' },
			comments: { 'ljharb/actions#9': earlier },
		},
	});
	t.equal(answered.status, 0, 'succeeds');
	t.deepEqual(hidden(answered.requests), [['IC_100', 'OUTDATED'], ['IC_77', 'RESOLVED']], 'hiding the command once its reply is posted, after the App’s earlier replies to it');
	t.match(answered.stdout, /^hid the command, now that it’s answered, as resolved$/m, 'logging it');
	t.notOk(answered.stdout.includes('nope'), 'never which command it was');
	t.deepEqual(matching(answered.requests, 'POST', /^\/repos\/ljharb\/actions\/issues\/comments\/77\/reactions$/).map((r) => r.body.content), ['eyes', 'rocket'], 'reacting as it would anyway');

	const already = run(t, {
		event: { issue: report, comment: answerable('/dry-run fix ljharb/nope') },
		github: { minimized: ['IC_77'] },
		commands: { permissions: { maintainer: 'write' } },
	});
	t.equal(already.status, 0, 'succeeds');
	t.deepEqual(hidden(already.requests), [], 'never hiding it once it’s hidden');

	const failing = run(t, {
		event: { issue: report, comment: answerable('/dry-run fix ljharb/nope') },
		github: { minimizeFails: ['IC_77'] },
		commands: { permissions: { maintainer: 'write' } },
	});
	t.equal(failing.status, 0, 'failing to hide it fails nothing');
	t.match(failing.stdout, /^::warning::could not hide the command as answered \(FORBIDDEN\)$/m, 'only warning, without saying which command');

	const invalid = run(t, {
		event: { issue: report, comment: answerable('/frobnicate', 'admin-person') },
		commands: { permissions: { 'admin-person': 'admin' } },
	});
	t.equal(invalid.status, 0, 'an invalid command is replied to');
	t.deepEqual(matching(invalid.requests, 'POST', /^\/graphql$/), [], 'but never hidden, since nothing was done');

	const unauthorized = run(t, {
		event: { issue: report, comment: answerable('/fix ljharb/*') },
		commands: { permissions: {} },
	});
	t.equal(unauthorized.status, 0, 'nor is one from someone who can’t run commands');
	t.deepEqual(matching(unauthorized.requests, 'POST', /^\/graphql$/), [], 'which is never hidden');

	const partial = run(t, {
		event: { issue: report, comment: answerable('/dry-run fix ljharb/nope') },
		github: { commentErrorAfter: 0 },
		commands: { permissions: { maintainer: 'write' } },
	});
	t.equal(partial.status, 1, 'a reply that couldn’t be posted fails');
	t.deepEqual(matching(partial.requests, 'POST', /^\/graphql$/), [], 'and its command is never hidden, since it isn’t answered');

	t.end();
});

test('fleet/commands: `/fix` never makes a PR that only changes the App’s bookkeeping, and closes one that would', (t) => {
	const configFile = '.github/ljharb-actions.json';
	// the drift check doesn't tolerate an input whose value isn't a scalar, but `keep` keeps it, so rewriting the file leaves it as it is
	const pretest = `${template('node-pretest.yml')}    with:\n      skip-engines: [true]\n`;
	const keepConfig = `${JSON.stringify({ keep: { 'node-pretest.yml': ['skip-engines'] } }, null, 2)}\n`;
	const pkg = `${JSON.stringify({ name: 'pkg', scripts: { prepack: 'npmignore --auto' }, publishConfig: { ignore: ['.github/workflows'] } }, null, '\t')}\n`;
	const workflows = replacing('node-pretest.yml', pretest);
	const names = ['open', 'none', 'foreign', 'filtered'];
	const remotes = makeRemotes(t, Object.fromEntries(names.map((n) => [`ljharb/${n}`, { ...files(workflows), [configFile]: keepConfig, 'package.json': pkg }])));
	// as tape-testing/tape#625 is: only the config that keeps what its CI needed
	const heads = Object.fromEntries(['open', 'foreign', 'filtered'].map((n) => [n, remotes.commit(`ljharb/${n}`, 'fleet/workflows', { [configFile]: `${keepConfig}\n` }, { who: bot, from: 'main' })]));
	heads.foreign = remotes.commit('ljharb/foreign', 'fleet/workflows', { 'README.md': 'theirs\n' }, { who: mallory });
	const why = '`main` already matches';
	const body = `\`main\`’s workflow files already match what this PR would make them, so all it would change is the App’s own bookkeeping (\`${configFile}\`, or \`package.json\`’s \`publishConfig.ignore\`), which is never a PR on its own: the App closes it, since the repository already matches the templates.`;

	/** @type {(line: string, only?: string[]) => ChildResult} */
	const fix = (line, only = names) => run(t, {
		event: { issue: report, comment: comment(line) },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: only.map((n) => installedRepo('ljharb', n)) },
			repos: Object.fromEntries(only.map((n) => [`ljharb/${n}`, repo({ workflows, config: keepConfig, packageJson: pkg })])),
		},
		commands: {
			permissions: { maintainer: 'write' },
			serverURL: remotes.serverURL,
			pulls: Object.fromEntries(Object.entries(heads).map(([n, sha]) => [
				`ljharb/${n}`,
				[{
					number: 3,
					state: 'open',
					merged_at: null, // eslint-disable-line camelcase
					head: { sha },
				}],
			])),
		},
		env: { GITHUB_SERVER_URL: remotes.serverURL },
	});
	/** @type {(requests: Recorded[]) => string[]} */
	const rows = (requests) => replies(requests)[0].split('\n').filter((l) => l.startsWith('| `'));

	const dry = fix('/dry-run fix ljharb/open ljharb/none', ['open', 'none']);
	t.equal(dry.status, 0, 'a dry run succeeds');
	t.deepEqual(
		rows(dry.requests),
		[
			`| \`ljharb/none\` | nothing to fix: ${why} |`,
			`| \`ljharb/open\` | would close ${remotes.serverURL}/ljharb/open/pull/3: ${why} |`,
		],
		'saying it would close the App’s open PR, since rewriting the file would change nothing',
	);
	t.deepEqual(changes(dry.requests), [], 'changing nothing');

	const filtered = fix('/fix ljharb/filtered drifted', ['filtered']);
	t.equal(filtered.status, 0, 'a filtered `/fix` succeeds');
	t.deepEqual(rows(filtered.requests), [`| \`ljharb/filtered\` | nothing to fix: ${why} |`], 'but never closes the PR, since what it didn’t plan may not match');
	t.deepEqual(changes(filtered.requests), [], 'nor updates it with only bookkeeping');
	t.equal(remotes.tip('ljharb/filtered', 'refs/heads/fleet/workflows'), heads.filtered, 'pushing nothing');

	const { status, stdout, requests } = fix(`/fix ${['open', 'none', 'foreign'].map((n) => `ljharb/${n}`).join(' ')}`, ['open', 'none', 'foreign']);
	t.equal(status, 1, 'fails, since one PR has someone else’s commits');
	t.match(stdout, /^::warning::ljharb\/foreign: `fleet\/workflows` has 1 commit\(s\) by someone else, so it is never overwritten/m, 'which is never closed');
	t.deepEqual(
		rows(requests).slice(1),
		[
			`| \`ljharb/none\` | nothing to fix: ${why} |`,
			`| \`ljharb/open\` | closed ${remotes.serverURL}/ljharb/open/pull/3: ${why} |`,
		],
		'with no PR, makes none; with one, closes it: saying the same as a dry run',
	);
	t.deepEqual(changes(requests), ['POST /repos/ljharb/open/issues/3/comments', 'PATCH /repos/ljharb/open/pulls/3'], 'saying why, then closing it; nothing else');
	t.deepEqual(matching(requests, 'POST', /^\/repos\/ljharb\/open\/issues\/3\/comments$/).map((r) => r.body.body), [`${saidMarker('matches', heads.open)}\n${body}`], 'once for its head commit');
	t.deepEqual(matching(requests, 'PATCH', /^\/repos\/ljharb\/open\/pulls\/3$/).map((r) => r.body), [{ state: 'closed' }], 'closing it');
	names.forEach((n) => {
		t.equal(remotes.tip(`ljharb/${n}`, 'refs/heads/fleet/workflows'), heads[n] ?? '', `nothing is pushed to \`ljharb/${n}\``);
	});
	t.end();
});

test('fleet/commands: `/fix` leaves alone a repository with neither a `.github` nor a `package.json`', (t) => {
	const { status, requests } = run(t, {
		event: { issue: report, comment: comment('/dry-run fix ljharb/*') },
		github: {
			installations: [{ id: 1, account: { login: 'ljharb' } }],
			installationRepos: { 1: [installedRepo('ljharb', 'logos'), installedRepo('ljharb', 'missing')] },
			repos: {
				'ljharb/logos': {
					data: {
						isArchived: false,
						isPrivate: false,
						defaultBranchRef: { name: 'main' },
						config: null,
						packageJson: null,
						root: { entries: [{ name: 'README.md', mode: 0o100644 }] },
						workflows: null,
					},
				},
				'ljharb/missing': repo({ workflows: null }),
			},
		},
	});

	t.equal(status, 0, 'exits successfully');
	const [body] = replies(requests);
	t.ok(body.includes('`ljharb/missing`'), 'plans fixing the repository that has a `.github`');
	t.notOk(body.includes('logos'), 'but never lists the one with nothing the templates apply to');
	t.deepEqual(
		matching(requests, 'POST', /^\/app\/installations\/1\/access_tokens$/).filter((r) => r.body?.repositories).map((r) => r.body.repositories),
		[['missing']],
		'nor gets a token for it',
	);
	t.deepEqual(requests.filter((r) => r.path.startsWith('/repos/ljharb/logos/')), [], 'nor touches it at all');

	t.end();
});
