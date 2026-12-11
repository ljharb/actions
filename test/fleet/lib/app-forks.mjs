import nock from 'nock';
import test from 'tape';

import { appAuth, discover, discoverForks } from '../../../fleet/lib/app.mjs';
import { installedRepo, mockGitHub, privateKey } from './helpers/github.mjs';

/** @import { Test } from 'tape' */
/** @import { Recorded, Scenario } from './helpers/github.mjs' */

/** @type {(t: Test, scenario: Scenario) => Recorded[]} */
function setup(t, scenario) {
	nock.disableNetConnect();
	/** @type {Recorded[]} */
	const requests = [];
	const teardown = mockGitHub(scenario, (r) => requests.push(r));
	t.teardown(() => {
		teardown();
		nock.enableNetConnect();
	});
	return requests;
}

/** @type {(requests: Recorded[]) => string[]} */
function queries(requests) {
	return requests.filter((r) => r.path === '/graphql' && 'o0' in r.body.variables).map((r) => String(r.body.query));
}

/** @type {Scenario} */
const scenario = {
	installations: [{ id: 1, account: { login: 'ljharb' } }],
	installationRepos: {
		1: [
			installedRepo('ljharb', 'plain'),
			installedRepo('ljharb', 'fork', { fork: true }),
			installedRepo('ljharb', 'orphan', { fork: true }),
			installedRepo('ljharb', 'gone', { fork: true }),
			installedRepo('ljharb', 'secret', { fork: true, private: true }),
			installedRepo('ljharb', 'veiled', { fork: true }),
			installedRepo('browserify', 'events', { fork: true }),
		],
	},
	accounts: { ljharb: { text: '{ "sync": false }' } },
	repos: {
		'ljharb/plain': { data: { isFork: false, defaultBranchRef: { name: 'main' } } },
		'ljharb/fork': {
			data: {
				isFork: true,
				defaultBranchRef: { name: 'main' },
				config: { text: '{ "sync": true }' },
				parent: { nameWithOwner: 'mid/fork', parent: { nameWithOwner: 'root/fork' } },
				upstream: {
					nameWithOwner: 'mid/fork',
					isArchived: true,
					defaultBranchRef: { name: 'trunk' },
				},
			},
		},
		'ljharb/orphan': { data: { isFork: true, defaultBranchRef: { name: 'main' }, upstream: null } },
		'ljharb/secret': {
			data: {
				isFork: true,
				isPrivate: true,
				defaultBranchRef: { name: 'main' },
				upstream: { nameWithOwner: 'up/secret', isPrivate: true },
			},
		},
		'ljharb/veiled': {
			data: {
				isFork: true,
				defaultBranchRef: { name: 'main' },
				upstream: { nameWithOwner: 'up/veiled', isPrivate: true },
			},
		},
	},
};

test('discoverForks: only forks are read, each with its immediate parent, as `discover` reads a repository', async (t) => {
	const requests = setup(t, scenario);
	const { forks, failures, waiting } = await discoverForks(appAuth('1', privateKey()), new Set(['ljharb']), { committer: 'ljharb' });
	t.deepEqual(failures, [], 'no failures');
	t.deepEqual(waiting, [], 'none waiting');
	t.deepEqual(forks.map((f) => f.repository), ['ljharb/fork', 'ljharb/gone', 'ljharb/orphan', 'ljharb/secret', 'ljharb/veiled'], 'every fork, sorted, but one that isn’t maintained; never a repository that isn’t one');
	t.deepEqual(
		requests.filter((r) => r.path.includes('/commits?')).map((r) => r.path),
		['/repos/browserify/events/commits?committer=ljharb&per_page=1'],
		'a fork is checked for being maintained as any other repository is, but one in the committer’s own account never needs to be',
	);

	const [fork, gone, orphan, secret, veiled] = forks;
	t.deepEqual(forks.map((f) => f.private), [false, false, false, true, true], 'a private fork is private, and so is a public one whose upstream is private, since its output would name that upstream');
	t.deepEqual(fork.upstream, {
		owner: 'mid',
		name: 'fork',
		repository: 'mid/fork',
		private: false,
		archived: true,
		defaultBranch: 'trunk',
	}, 'a fork’s upstream is its immediate parent, not its source');
	t.equal(fork.config.sync, true, 'with its own config');
	t.equal(orphan.config.sync, false, 'or its account’s defaults');
	t.equal(orphan.upstream, null, 'a fork whose parent couldn’t be read has no upstream');
	t.equal(gone.stateError, 'could not read the repository’s state', 'one that couldn’t be read at all has its error');
	t.equal(gone.upstream, null, 'and no upstream');
	t.deepEqual(secret.upstream, {
		owner: 'up',
		name: 'secret',
		repository: 'up/secret',
		private: true,
		archived: false,
		defaultBranch: null,
	}, 'a private one’s upstream says whether it’s private');
	t.equal(veiled.upstream?.private, true, 'as does a public one’s');

	const [query] = queries(requests);
	t.match(query, /upstream: parent \{ \.\.\.upstream \}/, 'the upstream is read');
	t.notOk(requests.some((r) => r.path === '/graphql' && Object.values(r.body.variables).includes('plain')), 'a repository that isn’t a fork is never read');
});

test('discover: what other reports see is unchanged by reading forks', async (t) => {
	const requests = setup(t, scenario);
	const { states } = await discover(appAuth('1', privateKey()), new Set(['ljharb']));
	t.deepEqual(states.map((s) => s.repository), ['ljharb/plain'], 'forks are still dropped');
	t.notOk('upstream' in states[0], 'and no state has an upstream');
	t.notOk(queries(requests).some((q) => q.includes('upstream')), 'nor is one read');
});

test('discoverForks: installations waiting on approval, and failures, are as `discover` has them', async (t) => {
	setup(t, {
		installations: [
			{ id: 1, account: { login: 'ljharb' }, permissions: { contents: 'read', metadata: 'read' } },
			{ id: 2, account: { login: 'stranger' } },
			{ id: 3, account: { login: 'es-shims' } },
		],
		appPermissions: { contents: 'write', metadata: 'read', workflows: 'write' },
		installationRepos: { 3: { status: 500, body: { message: 'listing failed' } } },
	});
	const { forks, failures, waiting } = await discoverForks(appAuth('1', privateKey()), new Set(['ljharb', 'es-shims']), { needs: { contents: 'write', workflows: 'write' } });
	t.deepEqual(forks, [], 'nothing read');
	t.deepEqual(waiting, ['ljharb'], 'one lacking what syncing needs is waiting');
	t.deepEqual(failures.map((f) => `${f.scope}: ${f.message}`), [
		'installation 2: its account is not in the allowed accounts; skipped',
		'installation 3: could not be read (HTTP 500)',
	], 'an account that isn’t allowed is skipped, and a failure is only its status');

	const none = await discoverForks(appAuth('1', privateKey()), new Set(['es-shims']));
	t.deepEqual(none.waiting, [], 'without `needs`, reading is all that’s needed');
});
