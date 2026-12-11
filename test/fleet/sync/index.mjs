import path from 'path';

import test from 'tape';

import { installedRepo, privateKey } from '../lib/helpers/github.mjs';
import { runChild } from '../drift/helpers/child.mjs';

/** @import { Scenario, RepoSpec, Recorded } from '../lib/helpers/github.mjs' */
/** @import { ChildResult } from '../drift/helpers/child.mjs' */
/** @import { ChildScenario } from '../drift/helpers/preload.mjs' */

const script = path.join('fleet', 'sync', 'index.mjs');

/**
 * A fork of `upstream` (unspecified, `up/<its name>`), whose default branch is `main`.
 * @type {(options?: { isPrivate?: boolean, archived?: boolean, config?: string, upstream?: string | null, upstreamBranch?: string | null, branch?: string | null }) => RepoSpec}
 */
function fork({
	isPrivate = false,
	archived = false,
	config,
	upstream,
	upstreamBranch = 'main',
	branch = 'main',
} = {}) {
	return {
		data: {
			isFork: true,
			isArchived: archived,
			isPrivate,
			defaultBranchRef: branch === null ? null : { name: branch },
			config: config ? { text: config } : null,
			upstream: upstream === null ? null : {
				nameWithOwner: String(upstream),
				isPrivate,
				defaultBranchRef: upstreamBranch === null ? null : { name: upstreamBranch },
			},
		},
	};
}

/** @type {(github: Scenario, options?: { env?: Record<string, string>, extra?: ChildScenario }) => ChildResult} */
function run(github, { env = {}, extra = {} } = {}) {
	return runChild([script], {
		scenario: { github, ...extra },
		env: {
			'INPUT_APP-ID': '1234',
			'INPUT_PRIVATE-KEY': privateKey(),
			INPUT_ACCOUNTS: 'ljharb other waiter',
			'INPUT_DRY-RUN': 'false',
			GITHUB_REPOSITORY: 'ljharb/actions',
			GITHUB_REPOSITORY_OWNER: 'ljharb',
			GITHUB_RUN_ID: '42',
			...env,
		},
	});
}

/** @type {(requests: Recorded[]) => string[]} */
function syncs(requests) {
	return requests.filter((r) => r.method === 'POST' && r.path.endsWith('/merge-upstream')).map((r) => `${r.path.split('/').slice(2, 4).join('/')}:${r.body?.branch}`);
}

/** @type {(requests: Recorded[]) => string[]} */
function compares(requests) {
	return requests.filter((r) => (/\/compare\//).test(r.path)).map((r) => decodeURIComponent(r.path));
}

/** @type {(requests: Recorded[]) => unknown[]} */
function tokens(requests) {
	return requests.filter((r) => r.path.endsWith('/access_tokens')).map((r) => r.body?.permissions);
}

/** @type {(requests: Recorded[]) => { permissions: unknown, repositories: unknown }[]} */
function scopes(requests) {
	return requests.filter((r) => r.path.endsWith('/access_tokens')).map((r) => ({ permissions: r.body?.permissions, repositories: r.body?.repositories }));
}

/** @type {Record<string, RepoSpec>} */
const forks = {
	ahead: fork({ upstream: 'up/ahead' }),
	already: fork({ upstream: 'up/already' }),
	archived: fork({ upstream: 'up/archived', archived: true }),
	badbranch: fork({ upstream: 'up/badbranch' }),
	badcompare: fork({ upstream: 'up/badcompare' }),
	badconfig: fork({ upstream: 'up/badconfig', config: '{ "sync": "yes" }' }),
	behind: fork({ upstream: 'up/behind' }),
	conflict: fork({ upstream: 'up/conflict' }),
	diverged: fork({ upstream: 'up/diverged' }),
	empty: fork({ upstream: 'up/empty', branch: null }),
	nobranch: fork({ upstream: 'up/nobranch', upstreamBranch: 'trunk' }),
	noparent: fork({ upstream: null }),
	nothing: fork({ upstream: 'up/nothing', upstreamBranch: null }),
	optout: fork({ upstream: 'up/optout', config: '{ "sync": false }' }),
	raced: fork({ upstream: 'up/raced' }),
	same: fork({ upstream: 'up/same' }),
	sameowner: fork({ upstream: 'LJHARB/sameowner-upstream' }),
	secret: fork({ upstream: 'up/secret', isPrivate: true }),
	secretfail: fork({ upstream: 'up/secretfail', isPrivate: true }),
	secretraced: fork({ upstream: 'up/secretraced', isPrivate: true }),
};
const names = Object.keys(forks).concat('unread');
const privates = ['secret', 'secretfail', 'secretraced'];

/** @type {Scenario} */
const github = {
	installations: [
		{ id: 1, account: { login: 'ljharb' } },
		{ id: 2, account: { login: 'other' } },
		{ id: 3, account: { login: 'waiter' }, permissions: { contents: 'read', metadata: 'read' } },
		{ id: 4, account: { login: 'stranger' } },
	],
	appPermissions: { contents: 'write', metadata: 'read', workflows: 'write' },
	installationRepos: {
		1: [installedRepo('ljharb', 'plain')].concat(names.map((n) => installedRepo('ljharb', n, { fork: true, private: privates.includes(n) }))),
		2: [installedRepo('other', 'back', { fork: true }), installedRepo('other', 'off', { fork: true })],
		3: [installedRepo('waiter', 'fork', { fork: true })],
	},
	accounts: { other: { text: '{ "sync": false }' } },
	repos: {
		'ljharb/plain': { data: { isFork: false, defaultBranchRef: { name: 'main' } } },
		...Object.fromEntries(Object.entries(forks).map(([n, spec]) => [`ljharb/${n}`, spec])),
		'other/back': fork({ upstream: 'up/back', config: '{ "sync": true }' }),
		'other/off': fork({ upstream: 'up/off' }),
		'waiter/fork': fork({ upstream: 'up/fork' }),
	},
	branches: {
		'up/nobranch': ['trunk'],
		'up/nothing': [],
		'up/badbranch': { status: 403, body: { message: 'Resource not accessible by integration' } },
	},
	compare: {
		'ljharb/ahead': { ahead_by: 1, behind_by: 0 }, // eslint-disable-line camelcase
		'ljharb/already': { ahead_by: 0, behind_by: 2 }, // eslint-disable-line camelcase
		'ljharb/badcompare': { status: 404, body: { message: 'Not Found' } },
		'ljharb/behind': { ahead_by: 0, behind_by: 3 }, // eslint-disable-line camelcase
		'ljharb/conflict': { ahead_by: 0, behind_by: 1 }, // eslint-disable-line camelcase
		'ljharb/diverged': { ahead_by: 2, behind_by: 5 }, // eslint-disable-line camelcase
		'ljharb/raced': { ahead_by: 0, behind_by: 1 }, // eslint-disable-line camelcase
		'ljharb/secret': { ahead_by: 0, behind_by: 2 }, // eslint-disable-line camelcase
		'ljharb/secretfail': { status: 403, body: { message: 'secretfail is private' } },
		'ljharb/secretraced': { ahead_by: 0, behind_by: 1 }, // eslint-disable-line camelcase
		'other/back': { ahead_by: 0, behind_by: 1 }, // eslint-disable-line camelcase
	},
	mergeUpstream: {
		'ljharb/already': 'none',
		'ljharb/conflict': { status: 409, body: { message: 'There are merge conflicts' } },
		'ljharb/raced': 'merge',
		'ljharb/secretraced': 'merge',
	},
};

test('fleet/sync: fast-forwards each fork that’s only behind its upstream, and nothing else', (t) => {
	const {
		status,
		stdout,
		stderr,
		requests,
		summary,
	} = run(github);

	t.equal(stderr, '', 'nothing on stderr');
	t.equal(status, 1, 'fails, since GitHub merged rather than fast-forwarded some');
	t.match(stdout, /^::error::GitHub merged rather than fast-forwarded: ljharb\/raced, 1 private fork; nothing was undone$/m, 'naming only the public one');

	t.deepEqual(
		syncs(requests),
		[
			'ljharb/already:main',
			'ljharb/behind:main',
			'ljharb/conflict:main',
			'ljharb/raced:main',
			'other/back:main',
			'ljharb/secret:main',
			'ljharb/secretraced:main',
		],
		'syncs only each fork with nothing of its own and something to fetch, its default branch, private ones last',
	);
	t.ok(compares(requests).includes('/repos/ljharb/behind/compare/up:main...ljharb:main?per_page=1'), 'comparing its upstream’s branch of the same name with its own, across the network');
	t.notOk(compares(requests).some((p) => (/\/(?:nobranch|nothing|badbranch|empty|noparent|sameowner|badconfig|unread|archived|optout)\//).test(p)), 'never comparing one it can’t sync');
	t.ok(requests.some((r) => r.path === '/repos/up/nobranch/branches/main'), 'checking that its upstream has that branch');

	const syncing = JSON.stringify({ contents: 'write', workflows: 'write' });
	const reading = JSON.stringify({ contents: 'read', metadata: 'read' });
	t.deepEqual(
		scopes(requests).filter(({ permissions }) => JSON.stringify(permissions) === syncing).map(({ repositories }) => repositories),
		[
			['already'],
			['behind'],
			['conflict'],
			['raced'],
			['back'],
			['secret'],
			['secretraced'],
		],
		'syncing each fork with a token for only it, that can write contents and workflows',
	);
	t.ok(tokens(requests).every((p) => [syncing, reading].includes(JSON.stringify(p))), 'and every other token can only read');
	t.ok(scopes(requests).filter(({ permissions }) => JSON.stringify(permissions) === reading).every(({ repositories }) => repositories === undefined), 'for its installation');
	t.notOk(requests.some((r) => r.path.startsWith('/app/installations/3/')), 'never for an installation waiting on approval');
	t.match(stdout, /^::notice::installation 3 \(waiter\) is waiting on its account to approve the App’s permissions \(contents: write, workflows: write\), so it’s skipped until then$/m, 'which says so');
	t.match(stdout, /^::warning::installation 4: its account is not in the allowed accounts; skipped$/m, 'an account that isn’t allowed is warned about');

	[
		'ljharb/ahead: has commits of its own (1 ahead, 0 behind), so it’s never synced',
		'ljharb/already: up to date',
		'ljharb/behind: fast-forwarded 3 commits',
		'ljharb/diverged: has commits of its own (2 ahead, 5 behind), so it’s never synced',
		'ljharb/nobranch: its upstream has no `main` branch (its default branch is `trunk`)',
		'ljharb/nothing: its upstream has no `main` branch',
		'ljharb/same: up to date',
		'other/back: fast-forwarded 1 commit',
		'::warning::ljharb/badbranch: could not be read (HTTP 403)',
		'::warning::ljharb/badcompare: could not be read (HTTP 404)',
		'::warning::ljharb/badconfig: `.github/ljharb-actions.json`: `sync` must be a boolean',
		'::warning::ljharb/conflict: could not be synced (HTTP 409)',
		'::warning::ljharb/empty: it has no default branch',
		'::warning::ljharb/noparent: its upstream could not be read',
		'::warning::ljharb/sameowner: its upstream is in the same account, so the two can’t be compared',
		'::warning::ljharb/unread: could not read the repository’s state',
		'3 private forks: 1 fast-forwarded, 1 merged by GitHub rather than fast-forwarded, 1 could not be synced',
	].forEach((line) => {
		t.ok(stdout.split('\n').includes(line), `logs: ${line}`);
	});
	t.match(stdout, /^ljharb\/raced: ❌ GitHub merged its upstream into it \(`merge_type` `merge`\)/m, 'and the merge');
	t.ok(stdout.indexOf('3 private forks') > stdout.indexOf('ljharb/unread'), 'the private ones’ line after every public one’s');

	t.ok(summary.startsWith('## Syncing forks\n'), 'the summary is titled');
	t.ok(summary.includes('20 forks: 3 fast-forwarded, 2 up to date, 2 with commits of their own, so not synced, 2 whose upstream has no branch of their default branch’s name, 2 merged by GitHub rather than fast-forwarded, 9 could not be synced. 3 more archived, or opted out (`"sync": false`), so not synced.'), 'counting each outcome, and those skipped');
	t.ok(summary.includes('| [`ljharb/behind`](https://github.com/ljharb/behind) | [`up/behind`](https://github.com/up/behind) | `main` | fast-forwarded 3 commits |'), 'a row for each public fork');
	t.ok(summary.includes('| [`ljharb/badcompare`](https://github.com/ljharb/badcompare) | | | ⚠️ `could not be read (HTTP 404)` |'), 'with its error');
	t.ok(summary.includes('3 of them private, so not listed: 1 fast-forwarded, 1 merged by GitHub rather than fast-forwarded, 1 could not be synced.'), 'the private ones only counted');
	t.ok(summary.includes('⏳ Waiting on permission approval: `waiter`.'), 'the accounts waiting on approval');
	t.ok(summary.includes('- installation 4: `its account is not in the allowed accounts; skipped`'), 'and the failures');

	[['the log', stdout], ['the summary', summary]].forEach(([where, text]) => {
		t.notOk((/secret|ljharb\/archived|ljharb\/optout|other\/off|ljharb\/plain|Resource not accessible|merge conflicts/).test(text), `${where} names no private, skipped, or non-fork repository, nor GitHub’s message`);
	});

	t.end();
});

/** @type {Scenario} */
const clean = {
	installations: [{ id: 1, account: { login: 'ljharb' } }],
	installationRepos: { 1: [installedRepo('ljharb', 'behind', { fork: true })] },
	repos: { 'ljharb/behind': fork({ upstream: 'up/behind' }) },
	compare: { 'ljharb/behind': { ahead_by: 0, behind_by: 3 } }, // eslint-disable-line camelcase
};

test('fleet/sync: syncs only the forks the `committer` input maintains', (t) => {
	const behind = { ahead_by: 0, behind_by: 1 }; // eslint-disable-line camelcase
	const { status, requests } = run({
		installations: [{ id: 1, account: { login: 'ljharb' } }],
		appPermissions: { contents: 'write', metadata: 'read', workflows: 'write' },
		installationRepos: {
			1: [
				installedRepo('ljharb', 'own', { fork: true }),
				installedRepo('other', 'theirs', { fork: true }),
				installedRepo('other', 'unmaintained', { fork: true }),
			],
		},
		repos: { 'ljharb/own': fork({ upstream: 'up/own' }), 'other/theirs': fork({ upstream: 'up/theirs' }), 'other/unmaintained': fork({ upstream: 'up/unmaintained' }) },
		compare: { 'ljharb/own': behind, 'other/theirs': behind, 'other/unmaintained': behind },
		commits: { 'other/theirs': 1 },
	}, { env: { INPUT_COMMITTER: 'ljharb' } });
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(
		requests.filter((r) => (/\/commits\?/).test(r.path)).map((r) => r.path),
		['/repos/other/theirs/commits?committer=ljharb&per_page=1', '/repos/other/unmaintained/commits?committer=ljharb&per_page=1'],
		'each fork in another account is checked for the `committer` input’s commits',
	);
	t.deepEqual(syncs(requests), ['ljharb/own:main', 'other/theirs:main'], 'and only the maintained ones are synced');
	t.end();
});

test('fleet/sync: a run where nothing merged succeeds', (t) => {
	const {
		status,
		stdout,
		requests,
		summary,
	} = run(clean);
	t.equal(status, 0, 'exits successfully');
	t.notOk(stdout.includes('::error::'), 'with no error');
	t.deepEqual(syncs(requests), ['ljharb/behind:main'], 'having synced it');
	t.ok(summary.includes('1 fork: 1 fast-forwarded.\n'), 'the summary counts it');
	t.end();
});

test('fleet/sync: a public fork GitHub merged fails the run, naming only it', (t) => {
	const { status, stdout } = run({
		...clean,
		mergeUpstream: { 'ljharb/behind': 'merge' },
	}, { env: { INPUT_ACCOUNTS: 'ljharb', GITHUB_REPOSITORY_OWNER: '' } });
	t.equal(status, 1, 'fails');
	t.match(stdout, /^::error::GitHub merged rather than fast-forwarded: ljharb\/behind; nothing was undone$/m, 'naming it');
	t.end();
});

test('fleet/sync: an upstream branch GitHub only redirects to a renamed one is missing', (t) => {
	const {
		status,
		stdout,
		requests,
	} = run({
		installations: [{ id: 1, account: { login: 'ljharb' } }],
		installationRepos: { 1: [installedRepo('ljharb', 'renamed', { fork: true })] },
		repos: { 'ljharb/renamed': fork({ upstream: 'up/renamed', upstreamBranch: 'trunk', branch: 'master' }) },
		renamedBranches: { 'up/renamed': { master: 'trunk' } },
	}, { env: { INPUT_ACCOUNTS: 'ljharb' } });
	t.equal(status, 0, 'exits successfully');
	t.ok(requests.some((r) => r.path === '/repos/up/renamed/branches/master'), 'having asked for its branch of the fork’s default branch’s name');
	t.deepEqual(compares(requests), [], 'never comparing with the branch it was renamed to');
	t.deepEqual(syncs(requests), [], 'nor syncing');
	t.ok(stdout.split('\n').includes('ljharb/renamed: its upstream has no `master` branch (its default branch is `trunk`)'), 'saying its upstream has no such branch');
	t.end();
});

test('fleet/sync: GitHub refusing a fork’s token to sync it is only that fork’s error', (t) => {
	const {
		status,
		stdout,
		requests,
		summary,
	} = run({
		installations: [{ id: 1, account: { login: 'ljharb' } }],
		installationRepos: {
			1: [
				installedRepo('ljharb', 'behind', { fork: true }),
				installedRepo('ljharb', 'hidden', { fork: true, private: true }),
			],
		},
		repos: {
			'ljharb/behind': fork({ upstream: 'up/behind' }),
			'ljharb/hidden': fork({ upstream: 'up/hidden', isPrivate: true }),
		},
		compare: {
			'ljharb/behind': { ahead_by: 0, behind_by: 3 }, // eslint-disable-line camelcase
			'ljharb/hidden': { ahead_by: 0, behind_by: 1 }, // eslint-disable-line camelcase
		},
		deniedPermissions: ['workflows'],
	}, { env: { INPUT_ACCOUNTS: 'ljharb' } });
	t.equal(status, 0, 'exits successfully, since nothing merged');
	t.deepEqual(syncs(requests), [], 'syncing nothing');
	t.ok(stdout.split('\n').includes('::warning::ljharb/behind: could not be synced: the fleet GitHub App could not get a token for it (HTTP 422): the App needs the “Contents: Read and write”, “Workflows: Read and write” repository permissions, approved by its installation'), 'saying why, for a public fork');
	t.ok(stdout.split('\n').includes('1 private fork: 1 could not be synced'), 'and only counting a private one');
	t.ok(summary.includes('1 of them private, so not listed: 1 could not be synced.'), 'in the summary too');
	t.notOk((/hidden/).test(stdout + summary), 'never naming it');
	t.end();
});

test('fleet/sync: a dry run compares, but never syncs', (t) => {
	const {
		status,
		stdout,
		requests,
		summary,
	} = run(github, { env: { 'INPUT_DRY-RUN': 'true' } });
	t.equal(status, 0, 'exits successfully, since nothing could have merged');
	t.deepEqual(syncs(requests), [], 'syncs nothing');
	t.ok(compares(requests).length > 0, 'but compares');
	t.ok(tokens(requests).every((p) => JSON.stringify(p) === JSON.stringify({ contents: 'read', metadata: 'read' })), 'with tokens that can only read');
	t.ok(stdout.split('\n').includes('ljharb/behind: would fast-forward 3 commits'), 'saying what it would sync');
	t.ok(stdout.split('\n').includes('ljharb/raced: would fast-forward 1 commit'), 'including what a real run found merged');
	t.notOk(stdout.includes('waiting on its account'), 'and an installation that can only read isn’t waiting on anything');
	t.ok(summary.startsWith('## Syncing forks (dry run: nothing was synced)\n'), 'the summary says it’s a dry run');
	t.end();
});

test('fleet/sync: nothing to sync', (t) => {
	const { status, summary } = run({ installations: [] });
	t.equal(status, 0, 'exits successfully');
	t.equal(summary, '## Syncing forks\n\n0 forks.', 'the summary says so');
	t.end();
});

test('fleet/sync: failures', (t) => {
	const thrown = run({}, { env: { INPUT_ACCOUNTS: 'fleet-test-throw' }, extra: { throwStringOnSplit: 'fleet-test-throw' } });
	t.equal(thrown.status, 1, 'a thrown non-Error fails');
	t.match(thrown.stdout, /^::error::fleet-test-throw$/m, 'with the stringified value');

	const missing = run({}, { env: { 'INPUT_APP-ID': '' } });
	t.equal(missing.status, 1, 'a missing required input fails');
	t.match(missing.stdout, /^::error::Error: Input required and not supplied: app-id$/m, 'with the error');
	t.end();
});
