import path from 'path';

import test from 'tape';

import { marker } from '../../../fleet/protection/marker.mjs';
import { installedRepo, privateKey } from '../lib/helpers/github.mjs';
import { runChild } from '../drift/helpers/child.mjs';
import { standardWorkflows } from '../drift/helpers/states.mjs';
import { protection, standardChecks } from './helpers.mjs';

/** @import { Scenario, RepoSpec, Recorded } from '../lib/helpers/github.mjs' */
/** @import { ChildResult } from '../drift/helpers/child.mjs' */
/** @import { ChildScenario } from '../drift/helpers/preload.mjs' */
/** @import { Test } from 'tape' */

const script = path.join('fleet', 'protection', 'index.mjs');
const bot = { login: 'fleet-bot[bot]' };

/** @type {(options?: { isPrivate?: boolean, config?: string }) => RepoSpec} */
function repo({ isPrivate = false, config } = {}) {
	return {
		data: {
			isArchived: false,
			isPrivate,
			defaultBranchRef: { name: 'main' },
			config: config ? { text: config } : null,
			packageJson: { text: JSON.stringify({ name: 'pkg', version: '1.0.0' }) },
			root: { entries: [{ name: 'package.json', mode: 0o100644 }] },
			workflows: { entries: standardWorkflows().map(({ name, text }) => ({ name, type: 'blob', object: { text } })) },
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
			INPUT_ACCOUNTS: 'ljharb',
			'INPUT_DRY-RUN': 'false',
			'INPUT_GIST-TOKEN': 'ghp_gist',
			GITHUB_REPOSITORY: 'ljharb/actions',
			GITHUB_REPOSITORY_OWNER: 'ljharb',
			GITHUB_RUN_ID: '42',
			...env,
		},
	});
}

/** @type {(requests: Recorded[]) => Recorded[]} */
function gistWrites(requests) {
	return requests.filter((r) => r.method !== 'GET' && (/^\/gists/).test(r.path));
}

/** @type {(t: Test, requests: Recorded[]) => string} */
function gistContent(t, requests) {
	const writes = gistWrites(requests);
	t.equal(writes.length, 1, 'writes the gist once');
	return String(writes[0]?.body.files['branch-protection-drift.md'].content);
}

/** @type {(requests: Recorded[]) => Recorded[]} */
function issueWrites(requests) {
	return requests.filter((r) => r.method !== 'GET' && (/^\/repos\/[^/]+\/[^/]+\/issues/).test(r.path));
}

const names = [
	'a',
	'b',
	'c',
	'drifted',
	'bare',
	'failing',
	'secret',
	'optout',
];

/** @type {Scenario} */
const github = {
	installations: [{ id: 1, account: { login: 'ljharb' } }],
	installationRepos: { 1: names.map((n) => installedRepo('ljharb', n, { private: n === 'secret' })) },
	accounts: { ljharb: { text: JSON.stringify({ protection: { required_linear_history: true } }) } }, // eslint-disable-line camelcase
	repos: Object.fromEntries(names.map((n) => [
		`ljharb/${n}`,
		repo({
			isPrivate: n === 'secret',
			config: n === 'optout' ? JSON.stringify({ protection: false }) : void undefined,
		}),
	])),
	protection: {
		'ljharb/a': protection(),
		'ljharb/b': protection(),
		'ljharb/c': protection(),
		'ljharb/drifted': protection({ admins: false, linear: false, checks: standardChecks.filter((c) => c !== 'tests / pack').concat('mine') }),
		'ljharb/failing': { status: 403, body: { message: 'Resource not accessible by integration' } },
		'ljharb/secret': protection({ admins: false }),
		'ljharb/optout': null,
	},
	issues: [],
};

test('fleet/protection: reports each public repository whose protection differs from the fleet’s, and only counts private ones', (t) => {
	const {
		status,
		stdout,
		stderr,
		requests,
		summary,
	} = run(github);

	t.equal(stderr, '', 'nothing on stderr');
	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^4 of 7 repositories have discrepancies; the full report is https:\/\/gist\.github\.com\/new-gist; created https:\/\/github\.com\/created\/1$/m, 'counting every covered repository but the opted-out one');

	const reads = requests.filter((r) => r.method === 'GET' && (/\/protection$/).test(r.path)).map((r) => r.path);
	t.deepEqual(reads, names.filter((n) => n !== 'optout' && n !== 'secret').sort().concat('secret').map((n) => `/repos/ljharb/${n}/branches/main/protection`), 'reads each covered repository’s default branch’s protection, private ones last');
	t.notOk(requests.some((r) => r.method !== 'GET' && (/\/protection$/).test(r.path)), 'and changes none');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path)).map((r) => r.body?.permissions);
	t.ok(tokens.some((p) => p?.administration === 'read' && Object.keys(p).length === 2), 'with a token that can only read');

	const [created] = issueWrites(requests);
	t.equal(created?.body.title, 'Branch protection drift: 4 of 7 repositories', 'the issue’s title counts the same');
	const body = String(created?.body.body);
	t.ok(body.startsWith(marker), 'the issue is marked as the report');
	t.ok(body.includes('4 have discrepancies (1 of them private, so not listed)'), 'with the private one only counted');
	t.ok(body.includes('| `ljharb` | 3 | 1 | 1 | 1 | 1 |'), 'counting each kind of discrepancy per account: an unprotected repository’s is only that');

	const full = gistContent(t, requests);
	t.ok(full.includes('<code>required_linear_history</code>: <code>false</code> → <code>true</code> (pinned)'), 'a pinned setting is marked as pinned');
	t.ok(full.includes('<code>enforce_admins</code>: <code>false</code> → <code>true</code><'), 'a setting the fleet agrees on isn’t');
	t.ok(full.includes('<code>tests / pack</code>'), 'a missing check is listed');
	t.notOk(full.includes('<code>mine</code>'), 'but not a check of its own');
	t.ok(full.includes('ljharb/bare/settings/branches'), 'an unprotected repository is listed');
	t.ok(full.includes('<code>could not be read (HTTP 403)</code>'), 'and one whose protection couldn’t be read, with only its HTTP status');
	t.ok(full.includes('| `enforce_admins` | `true` | 3 of 4 |'), 'the consensus is from the public repositories that were read');
	t.ok(full.includes('| `protected` | `true` | 4 of 5 |'), 'whether they’re protected too');
	t.ok(full.includes('- `ljharb`: `required_linear_history`: `true`'), 'what each account pins');
	t.ok(full.includes('- `node-pretest.yml`: `tests / pretest`'), 'and the checks each template requires');
	t.notOk(full.includes('ljharb/a/'), 'a matching repository isn’t listed');
	[['the log', stdout], ['the summary', summary], ['the issue', body], ['the gist', full]].forEach(([where, text]) => {
		t.notOk(text.includes('ljharb/secret') || text.includes('ljharb/optout') || text.includes('Resource not accessible'), `${where} has no private or opted-out repository, nor GitHub’s message`);
	});

	t.end();
});

test('fleet/protection: checks only the repositories the `committer` input maintains', (t) => {
	const { status, requests } = run({
		installations: [{ id: 1, account: { login: 'ljharb' } }],
		installationRepos: { 1: [installedRepo('ljharb', 'own'), installedRepo('other', 'theirs'), installedRepo('other', 'unmaintained')] },
		repos: { 'ljharb/own': repo(), 'other/theirs': repo(), 'other/unmaintained': repo() },
		protection: { 'ljharb/own': protection(), 'other/theirs': protection(), 'other/unmaintained': protection() },
		commits: { 'other/theirs': 1 },
	}, { env: { INPUT_COMMITTER: 'ljharb', 'INPUT_DRY-RUN': 'true' } });
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(
		requests.filter((r) => (/\/commits\?/).test(r.path)).map((r) => r.path),
		['/repos/other/theirs/commits?committer=ljharb&per_page=1', '/repos/other/unmaintained/commits?committer=ljharb&per_page=1'],
		'each one in another account is checked for the `committer` input’s commits',
	);
	t.deepEqual(
		requests.filter((r) => r.path.endsWith('/protection')).map((r) => r.path.split('/').slice(2, 4).join('/')),
		['ljharb/own', 'other/theirs'],
		'and only the maintained ones’ protection is read',
	);
	t.end();
});

test('fleet/protection: an existing report is updated; with no discrepancies, it’s closed', (t) => {
	const issue = {
		number: 10,
		user: bot,
		state: 'open',
		body: marker,
		created_at: '2026-10-01T00:00:00Z', // eslint-disable-line camelcase
		html_url: 'https://github.com/ljharb/actions/issues/10', // eslint-disable-line camelcase
	};
	const updated = run({ ...github, issues: [issue] }, { extra: { report: { comments: [] } } });
	t.equal(updated.status, 0, 'exits successfully');
	t.match(updated.stdout, /^4 of 7 repositories have discrepancies; the full report is https:\/\/gist\.github\.com\/new-gist; updated https:\/\/github\.com\/ljharb\/actions\/issues\/10$/m, 'updating the report');

	const none = run({ installations: [], issues: [issue] }, { extra: { report: { comments: [] } } });
	t.equal(none.status, 0, 'exits successfully');
	t.match(none.stdout, /^0 of 0 repositories have discrepancies; the full report is https:\/\/gist\.github\.com\/new-gist; closed https:\/\/github\.com\/ljharb\/actions\/issues\/10$/m, 'closing the report when nothing was checked, and nothing failed');
	t.equal(none.summary, 'No discrepancies.', 'the run summary says so');

	const dry = run(github, { env: { 'INPUT_DRY-RUN': 'true' } });
	t.equal(dry.status, 0, 'a dry run exits successfully');
	t.deepEqual(issueWrites(dry.requests), [], 'and writes no issue');

	t.end();
});

test('fleet/protection: failures', (t) => {
	const noGist = run({}, { env: { 'INPUT_GIST-TOKEN': '' } });
	t.equal(noGist.status, 1, 'a missing gist token fails');
	t.deepEqual(noGist.requests, [], 'before any request');

	const thrown = run({}, { env: { INPUT_ACCOUNTS: 'fleet-test-throw' }, extra: { throwStringOnSplit: 'fleet-test-throw' } });
	t.equal(thrown.status, 1, 'a thrown non-Error fails');
	t.match(thrown.stdout, /^::error::fleet-test-throw$/m, 'with the stringified value');

	const missing = run({}, { env: { 'INPUT_APP-ID': '' } });
	t.equal(missing.status, 1, 'a missing required input fails');
	t.match(missing.stdout, /^::error::Error: Input required and not supplied: app-id$/m, 'with the error');

	const gist = run({ ...github, gistError: { status: 403, body: { message: 'nope' } } });
	t.equal(gist.status, 1, 'failing to write the gist fails');
	t.match(gist.stdout, /^4 of 7 repositories have discrepancies; the full report could not be written to its gist; created /m, 'logging the outcome');

	const failing = run({
		installations: [{ id: 1, account: { login: 'ljharb' } }, { id: 2, account: { login: 'stranger' } }],
		installationRepos: { 1: [] },
		issues: [],
	}, { env: { GITHUB_REPOSITORY_OWNER: '' } });
	t.equal(failing.status, 0, 'a failure to discover some repositories doesn’t fail the run');
	t.match(failing.stdout, /^::warning::installation 2: its account is not in the allowed accounts; skipped$/m, 'but warns about it');
	t.match(failing.stdout, /^0 of 0 repositories have discrepancies; .*; created /m, 'and an incomplete run is reported, rather than closing the report');

	t.end();
});

test('fleet/protection: a private repository whose account’s plan doesn’t offer classic protection to it isn’t checked, nor counted', (t) => {
	const { status, stdout } = run({
		...github,
		protection: {
			...github.protection,
			'ljharb/secret': { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } },
		},
	});
	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^3 of 6 repositories have discrepancies; /m, 'neither a discrepancy, nor an error, nor counted at all');
	t.end();
});

const pair = [
	{ login: 'alice', type: 'User', permissions: { push: true } },
	{ login: 'bob', type: 'User', permissions: { push: true } },
	{ login: 'dependabot[bot]', type: 'Bot', permissions: { push: true } },
];
const sharing = names.concat('shared', 'forcing', 'flaky');

/** @type {Scenario} */
const shared = {
	...github,
	installationRepos: { 1: sharing.map((n) => installedRepo('ljharb', n, { private: n === 'secret' })) },
	repos: {
		...github.repos,
		'ljharb/shared': repo(),
		'ljharb/forcing': repo(),
		'ljharb/flaky': repo(),
	},
	protection: {
		...github.protection,
		'ljharb/shared': protection({ admins: false }),
		'ljharb/forcing': { ...protection(), allow_force_pushes: { enabled: true } }, // eslint-disable-line camelcase
		'ljharb/flaky': protection({ admins: false }),
	},
	collaborators: {
		'ljharb/a': pair.slice(1),
		'ljharb/shared': pair,
		'ljharb/forcing': pair,
		'ljharb/secret': pair,
		'ljharb/flaky': { status: 403, body: { message: 'Resource not accessible by integration' } },
	},
};

test('fleet/protection: on a repository with several maintainers, enforcing admins, and blocking force pushes, are never drift, and the opposite is a warning', (t) => {
	const {
		status,
		stdout,
		requests,
		summary,
	} = run(shared);
	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^3 of 10 repositories have discrepancies; /m, 'counting neither those with several maintainers, nor the one whose maintainers couldn’t be read, nor the private one, as discrepancies');

	const reads = requests.filter((r) => r.method === 'GET' && (/\/collaborators/).test(r.path)).map((r) => r.path.split('?')[0]);
	t.deepEqual(reads, sharing.filter((n) => n !== 'optout' && n !== 'secret').sort().concat('secret').map((n) => `/repos/ljharb/${n}/collaborators`), 'reading each covered repository’s collaborators once, private ones last');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path)).map((r) => r.body?.permissions);
	t.ok(tokens.some((p) => p?.metadata === 'read' && p?.administration === 'read' && Object.keys(p).length === 2), 'with a token that can only read metadata, and administration, which listing its teams takes');

	const [created] = issueWrites(requests);
	const body = String(created?.body.body);
	t.ok(body.includes('4 have warnings, which aren’t discrepancies (1 of them private, so not listed).'), 'the issue counts the warnings');

	const full = gistContent(t, requests);
	t.ok(full.includes('<a href="https://github.com/ljharb/shared/settings/branches"><code>ljharb/shared</code></a>: `enforce_admins` is `false`, though it has several maintainers; `/fix` never changes it there'), 'enforcing admins’ being off is a warning');
	t.ok(full.includes('<code>ljharb/forcing</code></a>: `allow_force_pushes` is `true`, though it has several maintainers; `/fix` never changes it there'), 'as are force pushes’ being allowed');
	t.ok(full.includes('<code>ljharb/flaky</code></a>: its maintainers could not be read (HTTP 403), so `enforce_admins` and `allow_force_pushes` weren’t checked, and `/fix` leaves them as they are'), 'not knowing a repository’s maintainers is, with only the HTTP status');
	t.notOk(full.includes('<a href="https://github.com/ljharb/a/'), 'a repository with one maintainer that matches has none');
	['shared', 'forcing', 'flaky'].forEach((name) => {
		t.notOk(full.includes(`<tr><td><a href="https://github.com/ljharb/${name}/`), `ljharb/${name} isn’t a discrepancy`);
	});
	t.ok(full.includes('<tr><td><a href="https://github.com/ljharb/drifted/settings/branches"><code>ljharb/drifted</code></a></td><td></td><td>\n<ul>\n<li><code>enforce_admins</code>: <code>false</code> → <code>true</code></li>'), 'while it still is on a repository with one maintainer');
	t.ok(full.includes('| `enforce_admins` | `true` | 4 of 7 |'), 'the consensus is told as ever, from every public repository read');
	/** @type {(repository: string, cell: string) => string} */
	const maintainerRow = (repository, cell) => `<tr><td><code>${repository}</code></td><td>${cell}</td></tr>`;
	t.ok(full.includes('<details><summary><b>ljharb</b>: 9 repositories</summary>\n\n<table>\n<tr><th>Repository</th><th>Maintainers</th></tr>'), 'the full report has how many maintainers each public repository checked has');
	t.ok(full.includes(maintainerRow('ljharb/shared', '2')), 'two, without the bot');
	t.ok(full.includes(maintainerRow('ljharb/a', '1')), 'one, without the bot');
	t.ok(full.includes(maintainerRow('ljharb/b', '0')), 'none');
	t.ok(full.includes(maintainerRow('ljharb/failing', '0')), 'whether or not its protection could be read');
	t.ok(full.includes(maintainerRow('ljharb/flaky', '<code>could not be read (HTTP 403)</code>')), 'or, when its collaborators couldn’t be read, that, with only the HTTP status');
	t.ok(full.includes('1 private repository was checked too, so not listed.'), 'with the private one only counted');
	t.notOk(body.includes('### Maintainers'), 'the issue has none of it');
	[['the log', stdout], ['the summary', summary], ['the issue', body], ['the gist', full]].forEach(([where, text]) => {
		t.notOk(text.includes('ljharb/secret') || text.includes('alice') || text.includes('Resource not accessible'), `${where} has no private repository, no collaborator, nor GitHub’s message`);
	});
	t.end();
});

test('fleet/protection: on a repository with several maintainers, what’s pinned is checked as ever, without a warning', (t) => {
	const { requests } = run({
		...shared,
		accounts: { ljharb: { text: JSON.stringify({ protection: { required_linear_history: true, enforce_admins: true } }) } }, // eslint-disable-line camelcase
	});
	const full = gistContent(t, requests);
	t.ok(full.includes('<tr><td><a href="https://github.com/ljharb/shared/settings/branches"><code>ljharb/shared</code></a></td><td></td><td>\n<ul>\n<li><code>enforce_admins</code>: <code>false</code> → <code>true</code> (pinned)</li>'), 'a pinned setting is a discrepancy');
	t.notOk(full.includes('<code>ljharb/shared</code></a>: '), 'and not a warning');
	t.ok(full.includes('<code>ljharb/flaky</code></a>: its maintainers could not be read (HTTP 403), so `allow_force_pushes` wasn’t checked, and `/fix` leaves it as it is'), 'nor is it what’s unknown');
	t.end();
});

test('fleet/protection: a private repository that can’t have classic protection isn’t counted among those whose maintainers were checked', (t) => {
	const { requests } = run({
		...shared,
		protection: {
			...shared.protection,
			'ljharb/secret': { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } },
		},
	});
	const full = gistContent(t, requests);
	t.ok(full.includes('### Maintainers'), 'the public ones are listed');
	t.notOk(full.includes('private repository was checked too'), 'and no private one is counted');
	t.end();
});

/** @type {(repository: string, cell: string) => string} */
function countRow(repository, cell) {
	return `<tr><td><code>${repository}</code></td><td>${cell}</td></tr>`;
}

const reading = {
	contents: 'read',
	metadata: 'read',
	administration: 'read',
};

/** @type {Scenario} */
const organizations = {
	installations: [
		{ id: 1, account: { login: 'ljharb', type: 'User' }, permissions: reading },
		{ id: 2, account: { login: 'es-shims', type: 'Organization' }, permissions: { ...reading, members: 'read' } },
		{ id: 3, account: { login: 'jsx-eslint', type: 'Organization' }, permissions: { ...reading, members: 'read' } },
		{ id: 4, account: { login: 'nvm-sh', type: 'Organization' }, permissions: reading },
	],
	appPermissions: { ...reading, members: 'read' },
	installationRepos: {
		1: ['a', 'b', 'c', 'd', 'solo'].map((n) => installedRepo('ljharb', n)),
		2: [installedRepo('es-shims', 'shim'), installedRepo('es-shims', 'other')],
		3: [installedRepo('jsx-eslint', 'plugin')],
		4: [installedRepo('nvm-sh', 'nvm')],
	},
	// a backup owner account isn't a maintainer of its own
	accounts: { 'es-shims': { text: JSON.stringify({ protection: { notMaintainers: ['EsShimOwner'] } }) } },
	repos: Object.fromEntries(['ljharb/a', 'ljharb/b', 'ljharb/c', 'ljharb/d', 'ljharb/solo', 'es-shims/shim', 'es-shims/other', 'jsx-eslint/plugin', 'nvm-sh/nvm'].map((r) => [r, repo()])),
	protection: {
		'ljharb/a': protection(),
		'ljharb/b': protection(),
		'ljharb/c': protection(),
		'ljharb/d': protection(),
		'ljharb/solo': protection({ admins: false }),
		'es-shims/shim': protection({ admins: false }),
		'es-shims/other': protection(),
		'jsx-eslint/plugin': protection({ admins: false }),
		'nvm-sh/nvm': protection({ admins: false }),
	},
	collaborators: {
		'ljharb/solo': [{ login: 'ljharb', type: 'User', permissions: { admin: true } }],
		'es-shims/shim': [{ login: 'ljharb', type: 'User', permissions: { admin: true } }],
		'jsx-eslint/plugin': [{ login: 'ljharb', type: 'User', permissions: { admin: true } }],
		'nvm-sh/nvm': [{ login: 'ljharb', type: 'User', permissions: { admin: true } }],
	},
	// each owner whose membership is private, which its repositories' collaborators leave out
	orgOwners: {
		'es-shims': [{ login: 'ljharb', type: 'User' }, { login: 'esshimowner', type: 'User' }],
		'jsx-eslint': [{ login: 'ljharb', type: 'User' }, { login: 'beefancohen', type: 'User' }],
	},
	// a member whose membership is private, with write access only through a team
	orgTeams: { 'jsx-eslint': [{ slug: 'collabs' }] },
	teamMembers: { 'jsx-eslint/collabs': [{ login: 'ljharb', type: 'User' }, { login: 'lencioni', type: 'User' }] },
	repoTeams: { 'jsx-eslint/plugin': [{ slug: 'collabs', permissions: { pull: true, push: true } }] },
	issues: [],
};

test('fleet/protection: an organization’s owners, and teams’ members, are its repositories’ maintainers, once it has approved Members (read)', (t) => {
	const {
		status,
		stdout,
		requests,
		summary,
	} = run(organizations, { env: { INPUT_ACCOUNTS: 'ljharb,es-shims,jsx-eslint,nvm-sh' } });
	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^2 of 9 repositories have discrepancies; /m, 'not checking `enforce_admins` on a repository with several maintainers, nor on one whose maintainers are unknown');
	t.match(stdout, /^::notice::`nvm-sh` hasn’t approved the App’s Members \(read\) permission yet, so its members and teams can’t be read, and its repositories’ maintainers are unknown until then$/m, 'the log says which organization hasn’t approved it');

	t.deepEqual(
		requests.filter((r) => (/^\/orgs\//).test(r.path)).map((r) => r.path),
		[
			'/orgs/es-shims/members?role=admin&per_page=100',
			'/orgs/es-shims/members?per_page=100',
			'/orgs/es-shims/teams?per_page=100',
			'/orgs/es-shims',
			'/orgs/jsx-eslint/members?role=admin&per_page=100',
			'/orgs/jsx-eslint/members?per_page=100',
			'/orgs/jsx-eslint/teams?per_page=100',
			'/orgs/jsx-eslint/teams/collabs/members?per_page=100',
			'/orgs/jsx-eslint',
		],
		'reading each organization’s owners, members, teams’ members, and base permissions once, however many repositories it has, and only those that approved it, and never a user’s',
	);
	t.deepEqual(
		requests.filter((r) => (/\/teams(?:\?|$)/).test(r.path) && r.path.startsWith('/repos/')).map((r) => r.path.split('?')[0]),
		[
			'/repos/es-shims/other/teams',
			'/repos/es-shims/shim/teams',
			'/repos/jsx-eslint/plugin/teams',
		],
		'and listing only an organization’s repositories’ teams',
	);
	t.ok(requests.some((r) => r.path === '/repos/nvm-sh/nvm/branches/main/protection'), 'an organization that hasn’t approved it isn’t skipped');

	const full = gistContent(t, requests);
	t.ok(full.includes(countRow('jsx-eslint/plugin', '3')), 'an owner whose membership is private is another maintainer, as is a member of a team with write access whose membership is private');
	t.ok(full.includes('<code>jsx-eslint/plugin</code></a>: `enforce_admins` is `false`, though it has several maintainers'), 'so that’s a warning, not a discrepancy');
	t.ok(full.includes(countRow('es-shims/shim', '1')), 'but not one its account’s defaults say isn’t a maintainer of their own');
	t.ok(full.includes('<tr><td><a href="https://github.com/es-shims/shim/settings/branches"><code>es-shims/shim</code></a></td><td></td><td>\n<ul>\n<li><code>enforce_admins</code>: <code>false</code> → <code>true</code></li>'), 'so that’s a discrepancy');
	t.ok(full.includes(countRow('nvm-sh/nvm', '<code>are unknown: its organization’s members and teams can’t be read until it approves the App’s Members (read) permission</code>')), 'an organization that hasn’t approved it says so instead of how many');
	t.ok(full.includes('<code>nvm-sh/nvm</code></a>: its maintainers are unknown: its organization’s members and teams can’t be read until it approves the App’s Members (read) permission, so `enforce_admins` and `allow_force_pushes` weren’t checked, and `/fix` leaves them as they are'), 'with a warning, not a discrepancy');
	t.notOk(full.includes('<tr><td><a href="https://github.com/nvm-sh/'), 'nor a discrepancy');
	t.ok(full.includes(countRow('ljharb/solo', '1')), 'a user’s repository has only its collaborators');
	t.ok(full.includes('<code>ljharb/solo</code></a></td><td></td><td>\n<ul>\n<li><code>enforce_admins</code>: <code>false</code> → <code>true</code></li>'), 'as ever');
	t.ok(full.includes('⏳ Waiting on the Members (read) permission: `nvm-sh`.'), 'the full report lists the organization waiting to approve it');
	t.ok(summary.includes('⏳ Waiting on the Members (read) permission: `nvm-sh`.'), 'as does the summary');
	t.notOk(full.includes('Waiting on permission approval'), 'which isn’t waiting on what the report needs');
	[['the log', stdout], ['the summary', summary], ['the gist', full]].forEach(([where, text]) => {
		t.notOk(text.includes('esshimowner') || text.includes('beefancohen') || text.includes('lencioni'), `${where} names no owner, nor team member`);
	});
	t.end();
});

test('fleet/protection: without Members (read), an organization’s repositories’ maintainers are unknown', (t) => {
	const { status, stdout, requests } = run({ ...organizations, appPermissions: reading }, { env: { INPUT_ACCOUNTS: 'ljharb,es-shims,jsx-eslint,nvm-sh' } });
	t.equal(status, 0, 'exits successfully');
	t.match(stdout, /^::notice::the App itself doesn’t have the Members \(read\) permission, so the members and teams of `nvm-sh` can’t be read, and their repositories’ maintainers are unknown; give it to the App in its settings$/m, 'the log says the App itself lacks it');
	const full = gistContent(t, requests);
	t.ok(full.includes('⚠️ The App itself doesn’t have the Members (read) permission, so the members and teams of `nvm-sh` can’t be read'), 'as does the report');
	t.ok(full.includes(countRow('nvm-sh/nvm', '<code>are unknown: its organization’s members and teams can’t be read without the Members (read) permission, which the App itself doesn’t have</code>')), 'saying why its maintainers are unknown');
	t.end();
});

test('fleet/protection: an organization waiting to approve Members (read) keeps the report open', (t) => {
	const { stdout } = run({
		installations: [{ id: 4, account: { login: 'nvm-sh', type: 'Organization' }, permissions: reading }],
		appPermissions: { ...reading, members: 'read' },
		installationRepos: { 4: [installedRepo('nvm-sh', 'nvm')] },
		repos: { 'nvm-sh/nvm': repo() },
		// unprotected, with no consensus, so there's no discrepancy, nor any warning
		protection: { 'nvm-sh/nvm': null },
		issues: [],
	}, { env: { INPUT_ACCOUNTS: 'nvm-sh' } });
	t.match(stdout, /^0 of 1 repositories have discrepancies; .*; created /m, 'rather than closing it, though there’s nothing else to report');
	t.end();
});
