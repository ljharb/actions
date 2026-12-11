import nock from 'nock';
import test from 'tape';

import { appAuth, octokitFor } from '../../../fleet/lib/app.mjs';
import {
	awaitingMembers,
	lackingMembers,
	readOrgOwners,
	readOwners,
} from '../../../fleet/protection/owners.mjs';
import { repoState } from '../drift/helpers/states.mjs';
import { mockGitHub, privateKey } from '../lib/helpers/github.mjs';

/** @import { Test } from 'tape' */
/** @import { Recorded, Scenario } from '../lib/helpers/github.mjs' */
/** @import { RepoState } from '../../../fleet/lib/app.mjs' */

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

/** @type {(login: string, type?: string) => Record<string, unknown>} */
function member(login, type = 'User') {
	return { login, type };
}

/** @type {(id: number, login: string, type: string, permissions?: Record<string, string>) => Record<string, unknown>} */
function installation(id, login, type, permissions) {
	return {
		id,
		account: { login, type },
		...permissions ? { permissions } : {},
	};
}

/** @type {(owner: string, name: string, installationId: number, isPrivate?: boolean) => RepoState} */
function stateOf(owner, name, installationId, isPrivate = false) {
	return repoState({
		owner,
		name,
		repository: `${owner}/${name}`,
		installationId,
		private: isPrivate,
	});
}

/** @type {(requests: Recorded[]) => string[]} */
function memberReads(requests) {
	return requests.filter((r) => (/^\/orgs\//).test(r.path)).map((r) => r.path);
}

test('readOwners', async (t) => {
	const many = Array.from({ length: 100 }, (_, i) => member(`owner${i}`));
	const requests = setup(t, {
		orgOwners: {
			'es-shims': [member('ljharb'), member('esshimowner'), member('renovate[bot]', 'Bot')],
			paged: many.concat(member('last')),
		},
	});
	const octokit = octokitFor('token', false);
	t.deepEqual(await readOwners(octokit, 'es-shims'), ['ljharb', 'esshimowner'], 'its owners, without bots');
	t.equal((await readOwners(octokit, 'paged')).length, 101, 'from every page');
	t.deepEqual(await readOwners(octokit, 'none'), [], 'none, when none are listed');
	const paths = memberReads(requests);
	t.ok(paths.every((p) => p.includes('role=admin') && p.includes('per_page=100')), 'asking only for owners, a hundred to a page');
	t.equal(paths.filter((p) => p.startsWith('/orgs/paged/')).length, 2, 'reading each page');
});

test('readOrgOwners: an organization that has approved Members (read)', async (t) => {
	const requests = setup(t, {
		installations: [
			installation(1, 'es-shims', 'Organization', { members: 'read', metadata: 'read' }),
			installation(2, 'ljharb', 'User', { metadata: 'read' }),
			installation(3, 'flaky', 'Organization', { members: 'write' }),
			installation(4, 'quiet', 'Organization', { members: 'read' }),
			installation(5, 'elsewhere', 'Organization', { members: 'read' }),
			{ id: 6, account: null },
		],
		orgOwners: {
			'es-shims': [member('ljharb'), member('esshimowner')],
			flaky: { status: 502, body: { message: 'secret detail' } },
			quiet: [member('hidden')],
		},
	});
	const read = await readOrgOwners(appAuth('1', privateKey()), [
		stateOf('es-shims', 'a', 1),
		stateOf('es-shims', 'b', 1),
		stateOf('es-shims', 'c', 1, true),
		stateOf('ljharb', 'd', 2),
		stateOf('flaky', 'e', 3),
		stateOf('quiet', 'f', 4, true),
		stateOf('other', 'g', 6),
	]);
	t.deepEqual(Object.fromEntries(read.owners), {
		1: { logins: ['ljharb', 'esshimowner'] },
		3: { error: 'are unknown: its organization’s owners could not be read (HTTP 502)' },
		4: { logins: ['hidden'] },
	}, 'each organization’s owners, or why they couldn’t be read, without what GitHub said; none for a user, nor for an installation none of the states is in');
	t.deepEqual(read.waiting, [], 'none waiting on approval');
	t.deepEqual(read.unavailable, [], 'nor lacking it');
	t.deepEqual(memberReads(requests).map((p) => p.split('?')[0]), ['/orgs/es-shims/members', '/orgs/flaky/members', '/orgs/quiet/members'], 'reading each organization’s owners once, however many of its repositories there are');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path));
	t.deepEqual(tokens.map((r) => [r.path, r.body]), [1, 3, 4].map((id) => [`/app/installations/${id}/access_tokens`, { permissions: { members: 'read' } }]), 'each with a token that can only read its members');
	t.notOk(requests.some((r) => r.path === '/app'), 'never asking about the App’s own permissions, when no installation lacks Members (read)');
});

test('readOrgOwners: an organization that hasn’t approved Members (read)', async (t) => {
	const requests = setup(t, {
		installations: [
			installation(1, 'es-shims', 'Organization', { metadata: 'read' }),
			installation(2, 'ljharb', 'User', { metadata: 'read' }),
			installation(3, 'nvm-sh', 'Organization', { members: 'read' }),
			installation(4, 'jsx-eslint', 'Organization', { members: 'none' }),
		],
		appPermissions: { members: 'read', metadata: 'read' },
		orgOwners: { 'nvm-sh': [member('creationix')] },
	});
	const read = await readOrgOwners(appAuth('1', privateKey()), [
		stateOf('es-shims', 'a', 1),
		stateOf('ljharb', 'b', 2),
		stateOf('nvm-sh', 'nvm', 3),
		stateOf('jsx-eslint', 'c', 4),
	]);
	t.deepEqual(Object.fromEntries(read.owners), {
		1: { error: awaitingMembers },
		3: { logins: ['creationix'] },
		4: { error: awaitingMembers },
	}, 'its owners are unknown until it approves it, and the rest are read as ever');
	t.deepEqual(read.waiting, ['es-shims', 'jsx-eslint'], 'it’s waiting on approval');
	t.deepEqual(read.unavailable, [], 'since the App itself has it');
	t.deepEqual(memberReads(requests).map((p) => p.split('?')[0]), ['/orgs/nvm-sh/members'], 'its owners aren’t read');
	t.ok(awaitingMembers.startsWith('are unknown: '), 'which follows “its maintainers”');
});

test('readOrgOwners: the App itself lacking Members (read)', async (t) => {
	const requests = setup(t, {
		installations: [
			installation(1, 'es-shims', 'Organization', { metadata: 'read' }),
			installation(2, 'ljharb', 'User', { metadata: 'read' }),
		],
		appPermissions: { metadata: 'read' },
	});
	const read = await readOrgOwners(appAuth('1', privateKey()), [stateOf('es-shims', 'a', 1), stateOf('ljharb', 'b', 2)]);
	t.deepEqual(Object.fromEntries(read.owners), { 1: { error: lackingMembers } }, 'its organizations’ owners are unknown, saying the App lacks it');
	t.deepEqual(read.waiting, [], 'nothing is waiting on approval');
	t.deepEqual(read.unavailable, ['es-shims'], 'since the App itself lacks it');
	t.deepEqual(memberReads(requests), [], 'and no owners are read');
});
