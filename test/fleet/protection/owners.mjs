import nock from 'nock';
import test from 'tape';

import { appAuth, octokitFor } from '../../../fleet/lib/app.mjs';
import {
	awaitingMembers,
	lackingMembers,
	readBase,
	readMembers,
	readOrganizations,
	readOwners,
	readTeams,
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

test('readMembers', async (t) => {
	const many = Array.from({ length: 100 }, (_, i) => member(`member${i}`));
	const requests = setup(t, {
		orgOwners: { 'es-shims': [member('ljharb')] },
		orgMembers: {
			'es-shims': [member('ljharb'), member('kylegibson-rldatix'), member('renovate[bot]', 'Bot')],
			paged: many.concat(member('last')),
		},
	});
	const octokit = octokitFor('token', false);
	t.deepEqual(await readMembers(octokit, 'es-shims'), ['ljharb', 'kylegibson-rldatix'], 'all its members, owners or not, without bots');
	t.equal((await readMembers(octokit, 'paged')).length, 101, 'from every page');
	t.deepEqual(await readMembers(octokit, 'none'), [], 'none, when none are listed');
	const paths = memberReads(requests);
	t.ok(paths.every((p) => !p.includes('role=') && p.includes('per_page=100')), 'whatever their role, a hundred to a page');
	t.equal(paths.filter((p) => p.startsWith('/orgs/paged/')).length, 2, 'reading each page');
});

test('readTeams', async (t) => {
	const many = Array.from({ length: 100 }, (_, i) => member(`member${i}`));
	const requests = setup(t, {
		orgTeams: {
			'jsx-eslint': [{ slug: 'collabs' }, { slug: 'owners' }],
			paged: Array.from({ length: 100 }, (_, i) => ({ slug: `team${i}` })).concat({ slug: 'last' }),
		},
		teamMembers: {
			'jsx-eslint/collabs': [member('ljharb'), member('lencioni'), member('renovate[bot]', 'Bot')],
			'jsx-eslint/owners': [member('ljharb')],
			'paged/last': many.concat(member('last')),
		},
	});
	const octokit = octokitFor('token', false);
	t.deepEqual(Object.fromEntries(await readTeams(octokit, 'jsx-eslint')), {
		collabs: ['ljharb', 'lencioni'],
		owners: ['ljharb'],
	}, 'each team’s members, by its slug, without bots');
	const paged = await readTeams(octokit, 'paged');
	t.equal(paged.size, 101, 'every team, from every page');
	t.equal(paged.get('last')?.length, 101, 'and each team’s members, from every page');
	t.deepEqual(Object.fromEntries(await readTeams(octokit, 'none')), {}, 'none, when none are listed');
	const paths = memberReads(requests);
	t.ok(paths.every((p) => p.includes('per_page=100')), 'a hundred to a page');
	t.deepEqual(paths.filter((p) => p.startsWith('/orgs/jsx-eslint/')).map((p) => p.split('?')[0]), [
		'/orgs/jsx-eslint/teams',
		'/orgs/jsx-eslint/teams/collabs/members',
		'/orgs/jsx-eslint/teams/owners/members',
	], 'reading each team’s members once, one after another, with no role, so that its child teams’ members are too');
});

test('readBase', async (t) => {
	setup(t, {
		orgBase: {
			write: 'write',
			maintain: 'maintain',
			admin: 'admin',
			read: 'read',
			none: 'none',
			failing: { status: 502 },
		},
	});
	const octokit = octokitFor('token', false);
	t.equal(await readBase(octokit, 'write'), true, 'write gives its members write access');
	t.equal(await readBase(octokit, 'maintain'), true, 'as does maintain');
	t.equal(await readBase(octokit, 'admin'), true, 'and admin');
	t.equal(await readBase(octokit, 'read'), false, 'read doesn’t');
	t.equal(await readBase(octokit, 'none'), false, 'nor does none, which might not be so');
	t.equal(await readBase(octokit, 'absent'), false, 'nor is it known when it isn’t said');
	await readBase(octokit, 'failing').then(
		() => t.fail('reading it fails'),
		(error) => t.equal(error.status, 502, 'a failure to read it is thrown'),
	);
});

test('readOrganizations: an organization that has approved Members (read)', async (t) => {
	const requests = setup(t, {
		installations: [
			installation(1, 'es-shims', 'Organization', { members: 'read', metadata: 'read' }),
			installation(2, 'ljharb', 'User', { metadata: 'read' }),
			installation(3, 'flaky', 'Organization', { members: 'write' }),
			installation(4, 'quiet', 'Organization', { members: 'read' }),
			installation(5, 'elsewhere', 'Organization', { members: 'read' }),
			{ id: 6, account: null },
			installation(7, 'no-members', 'Organization', { members: 'read' }),
			installation(8, 'no-teams', 'Organization', { members: 'read' }),
			installation(9, 'no-team', 'Organization', { members: 'read' }),
			installation(10, 'no-base', 'Organization', { members: 'read' }),
		],
		orgOwners: {
			'es-shims': [member('ljharb'), member('esshimowner')],
			flaky: { status: 502, body: { message: 'secret detail' } },
			quiet: [member('hidden')],
		},
		orgMembers: {
			'es-shims': [member('ljharb'), member('esshimowner'), member('kylegibson-rldatix')],
			'no-members': { status: 502, body: { message: 'secret detail' } },
		},
		orgTeams: {
			'es-shims': [{ slug: 'getprototypeof' }],
			'no-teams': { status: 502, body: { message: 'secret detail' } },
			'no-team': [{ slug: 'secret' }],
		},
		teamMembers: {
			'es-shims/getprototypeof': [member('ljharb'), member('kylegibson-rldatix')],
			'no-team/secret': { status: 404, body: { message: 'secret detail' } },
		},
		orgBase: {
			quiet: 'admin',
			'no-base': { status: 502, body: { message: 'secret detail' } },
		},
	});
	const read = await readOrganizations(appAuth('1', privateKey()), [
		stateOf('es-shims', 'a', 1),
		stateOf('es-shims', 'b', 1),
		stateOf('es-shims', 'c', 1, true),
		stateOf('ljharb', 'd', 2),
		stateOf('flaky', 'e', 3),
		stateOf('quiet', 'f', 4, true),
		stateOf('other', 'g', 6),
		stateOf('no-members', 'h', 7),
		stateOf('no-teams', 'i', 8),
		stateOf('no-team', 'j', 9),
		stateOf('no-base', 'k', 10),
	]);
	t.deepEqual(Object.fromEntries(read.organizations), {
		1: {
			owners: ['ljharb', 'esshimowner'],
			members: ['ljharb', 'esshimowner', 'kylegibson-rldatix'],
			teams: new Map([['getprototypeof', ['ljharb', 'kylegibson-rldatix']]]),
			base: false,
		},
		3: { error: 'are unknown: its organization’s members could not be read (HTTP 502)' },
		4: {
			owners: ['hidden'],
			members: ['hidden'],
			teams: new Map(),
			base: true,
		},
		7: { error: 'are unknown: its organization’s members could not be read (HTTP 502)' },
		8: { error: 'are unknown: its organization’s members could not be read (HTTP 502)' },
		9: { error: 'are unknown: its organization’s members could not be read (HTTP 404)' },
		10: { error: 'are unknown: its organization’s members could not be read (HTTP 502)' },
	}, 'each organization’s owners, members, teams’ members, and whether its base permissions give its members write access, or why they couldn’t be read, without what GitHub said; none for a user, nor for an installation none of the states is in');
	t.deepEqual(read.waiting, [], 'none waiting on approval');
	t.deepEqual(read.unavailable, [], 'nor lacking it');
	t.deepEqual(memberReads(requests).filter((p) => (/^\/orgs\/(?:es-shims|flaky|quiet)\b/).test(p)), [
		'/orgs/es-shims/members?role=admin&per_page=100',
		'/orgs/es-shims/members?per_page=100',
		'/orgs/es-shims/teams?per_page=100',
		'/orgs/es-shims/teams/getprototypeof/members?per_page=100',
		'/orgs/es-shims',
		'/orgs/flaky/members?role=admin&per_page=100',
		'/orgs/quiet/members?role=admin&per_page=100',
		'/orgs/quiet/members?per_page=100',
		'/orgs/quiet/teams?per_page=100',
		'/orgs/quiet',
	], 'reading each organization once, however many of its repositories there are, one part after another, until one fails');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path));
	t.deepEqual(tokens.map((r) => [r.path, r.body]), [
		1,
		3,
		4,
		7,
		8,
		9,
		10,
	].map((id) => [`/app/installations/${id}/access_tokens`, { permissions: { members: 'read' } }]), 'each with a token that can only read its members');
	t.notOk(requests.some((r) => r.path === '/app'), 'never asking about the App’s own permissions, when no installation lacks Members (read)');
});

test('readOrganizations: an organization that hasn’t approved Members (read)', async (t) => {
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
	const read = await readOrganizations(appAuth('1', privateKey()), [
		stateOf('es-shims', 'a', 1),
		stateOf('ljharb', 'b', 2),
		stateOf('nvm-sh', 'nvm', 3),
		stateOf('jsx-eslint', 'c', 4),
	]);
	t.deepEqual(Object.fromEntries(read.organizations), {
		1: { error: awaitingMembers },
		3: {
			owners: ['creationix'],
			members: ['creationix'],
			teams: new Map(),
			base: false,
		},
		4: { error: awaitingMembers },
	}, 'its members and teams are unknown until it approves it, and the rest are read as ever');
	t.deepEqual(read.waiting, ['es-shims', 'jsx-eslint'], 'it’s waiting on approval');
	t.deepEqual(read.unavailable, [], 'since the App itself has it');
	t.ok(memberReads(requests).every((p) => p.startsWith('/orgs/nvm-sh')), 'its members and teams aren’t read');
	t.ok(awaitingMembers.startsWith('are unknown: '), 'which follows “its maintainers”');
});

test('readOrganizations: the App itself lacking Members (read)', async (t) => {
	const requests = setup(t, {
		installations: [
			installation(1, 'es-shims', 'Organization', { metadata: 'read' }),
			installation(2, 'ljharb', 'User', { metadata: 'read' }),
		],
		appPermissions: { metadata: 'read' },
	});
	const read = await readOrganizations(appAuth('1', privateKey()), [stateOf('es-shims', 'a', 1), stateOf('ljharb', 'b', 2)]);
	t.deepEqual(Object.fromEntries(read.organizations), { 1: { error: lackingMembers } }, 'its organizations’ members and teams are unknown, saying the App lacks it');
	t.deepEqual(read.waiting, [], 'nothing is waiting on approval');
	t.deepEqual(read.unavailable, ['es-shims'], 'since the App itself lacks it');
	t.deepEqual(memberReads(requests), [], 'and no members or teams are read');
});
