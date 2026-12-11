import nock from 'nock';
import test from 'tape';

import { appAuth, octokitFor } from '../../../fleet/lib/app.mjs';
import {
	checkRepo,
	checkSafely,
	fleetConsensus,
	heldBy,
	isCovered,
	kindsOf,
	readAllMaintainers,
	readMaintainers,
	readProtection,
	readRepos,
	warningsFor,
} from '../../../fleet/protection/check.mjs';
import { consensus, normalize } from '../../../fleet/protection/settings.mjs';
import { repoState } from '../drift/helpers/states.mjs';
import { mockGitHub, privateKey } from '../lib/helpers/github.mjs';
import { protection } from './helpers.mjs';

/** @import { Test } from 'tape' */
/** @import { Recorded, Scenario } from '../lib/helpers/github.mjs' */
/** @import { Read } from '../../../fleet/protection/check.mjs' */
/** @import { Change } from '../../../fleet/protection/settings.mjs' */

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

test('isCovered', (t) => {
	t.ok(isCovered(repoState()), 'an installed repository with a default branch');
	t.notOk(isCovered(repoState({ archived: true })), 'not an archived one');
	t.notOk(isCovered(repoState({ external: true })), 'nor one the App isn’t installed on');
	t.notOk(isCovered(repoState({ defaultBranch: null })), 'nor one with no default branch');
	t.notOk(isCovered(repoState({ config: { workflows: {}, readme: true, protection: false } })), 'nor one that opted out');
	t.ok(isCovered(repoState({ archived: true, stateError: 'could not be read' })), 'but one whose state couldn’t be read is, to report it');
	t.end();
});

test('readProtection', async (t) => {
	setup(t, {
		protection: {
			'ljharb/a': protection(),
			'ljharb/gone': { status: 404, body: { message: 'Not Found' } },
		},
	});
	const octokit = octokitFor('token', false);
	t.equal((await readProtection(octokit, { owner: 'ljharb', name: 'a', branch: 'main' }))?.values.enforce_admins, true, 'reads it');
	t.equal(await readProtection(octokit, { owner: 'ljharb', name: 'b', branch: 'main' }), null, 'a branch that isn’t protected has none');
	try {
		await readProtection(octokit, { owner: 'ljharb', name: 'gone', branch: 'main' });
		t.fail('should have rejected');
	} catch (error) {
		t.equal(Object(error).status, 404, 'any other 404 is an error');
	}
});

test('readRepos', async (t) => {
	const upgrade = { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } };
	const requests = setup(t, {
		protection: {
			'ljharb/a': protection(),
			'ljharb/failing': { status: 500, body: { message: 'secret detail' } },
			'ljharb/free': upgrade,
			'ljharb/forbidden': { status: 403, body: { message: 'Resource not accessible by integration' } },
			'ljharb/public-free': upgrade,
		},
	});
	const states = [
		repoState({ name: 'secret', repository: 'ljharb/secret', private: true }),
		repoState({ name: 'a', repository: 'ljharb/a' }),
		repoState({ name: 'broken', repository: 'ljharb/broken', stateError: 'could not be read' }),
		repoState({ name: 'failing', repository: 'ljharb/failing' }),
		repoState({ name: 'free', repository: 'ljharb/free', private: true }),
		repoState({ name: 'forbidden', repository: 'ljharb/forbidden', private: true }),
		repoState({ name: 'public-free', repository: 'ljharb/public-free' }),
	];
	const read = await readRepos(appAuth('1', privateKey()), states);
	t.deepEqual(read.map((r) => {
		if ('error' in r) {
			return r.error;
		}
		return 'settings' in r ? r.settings && 'protected' : 'unavailable';
	}), [
		null,
		'protected',
		'could not be read',
		'could not be read (HTTP 500)',
		'unavailable',
		'could not be read (HTTP 403)',
		'could not be read (HTTP 403)',
	], 'each one’s protection, in their order, or why it couldn’t be read, without what GitHub said; a private one whose plan doesn’t offer protection can’t have any, but only a private one, and only for that reason');
	t.deepEqual(read.map((r) => r.private), [
		true,
		false,
		false,
		false,
		true,
		true,
		false,
	], 'with whether it’s private');
	const reads = requests.filter((r) => (/\/protection$/).test(r.path)).map((r) => r.path.split('/')[3]);
	t.deepEqual(reads.filter((name, i) => reads.indexOf(name) === i), [
		'a',
		'failing',
		'public-free',
		'secret',
		'free',
		'forbidden',
	], 'reading public ones first');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path));
	t.deepEqual(tokens.map((r) => r.body), [{ permissions: { metadata: 'read', administration: 'read' } }], 'with one token per installation, that can only read');
});

test('fleetConsensus', (t) => {
	/** @type {Read[]} */
	const read = [
		{ repository: 'ljharb/a', private: false, settings: null },
		{ repository: 'ljharb/b', private: false, settings: null },
		{ repository: 'ljharb/c', private: true, settings: null },
		{ repository: 'ljharb/d', private: false, error: 'could not be read' },
		{ repository: 'ljharb/e', private: true, unavailable: true },
	];
	t.deepEqual(fleetConsensus(read).protected, {
		value: false,
		count: 2,
		of: 2,
		agreed: false,
	}, 'only from the public repositories that could be read');
	t.end();
});

test('checkRepo, checkSafely, and kindsOf', (t) => {
	const agreed = consensus([null, null, null]);
	const state = repoState();
	t.equal(checkRepo({ repository: 'ljharb/repo', private: false, settings: null }, state, agreed), null, 'matching the fleet: nothing');
	t.deepEqual(checkRepo({ repository: 'ljharb/repo', private: false, settings: null }, repoState({ configError: 'bad config' }), agreed), {
		repository: 'ljharb/repo',
		unprotected: false,
		settings: [],
		checks: [],
		error: 'bad config',
	}, 'a config error is all there is');
	const guarded = normalize(Object(protection()));
	t.equal(checkRepo({ repository: 'ljharb/repo', private: true, unavailable: true }, repoState({ private: true }), consensus([guarded, guarded, guarded])), null, 'a private one whose plan doesn’t offer protection: nothing, even when the fleet’s is protected');

	const throwing = repoState();
	Object.defineProperty(throwing, 'config', {
		get() {
			throw new Error('boom');
		},
	});
	/** @type {Read} */
	const read = { repository: 'ljharb/repo', private: false, settings: null };
	t.equal(checkSafely(read, throwing, agreed)?.error, 'could not be checked: boom', 'a failure is only that repository’s');
	const privateThrowing = Object.create(throwing, { private: { value: true } });
	t.equal(checkSafely(read, privateThrowing, agreed)?.error, 'could not be checked', 'without a private one’s message');
	const throwingString = Object.create(throwing, {
		config: {
			get() {
				throw 'nope'; // eslint-disable-line no-throw-literal
			},
		},
	});
	t.equal(checkSafely(read, throwingString, agreed)?.error, 'could not be checked: nope', 'even when it isn’t an Error');

	const base = {
		repository: 'ljharb/repo',
		unprotected: false,
		settings: [],
		checks: [],
		error: null,
	};
	/** @type {Change} */
	const change = {
		field: 'lock_branch',
		actual: false,
		expected: true,
		pinned: false,
	};
	t.deepEqual(kindsOf(base), [], 'none');
	t.deepEqual(kindsOf({ ...base, settings: [change], checks: ['x'] }), ['settings', 'lock_branch', 'checks'], 'settings, each setting, and checks');
	t.deepEqual(kindsOf({ ...base, unprotected: true, checks: ['x'] }), ['unprotected'], 'an unprotected branch is only that');

	/** @type {(field: Change['field'], actual: Change['actual'], expected: Change['expected']) => Change} */
	function changeOf(field, actual, expected) {
		return {
			field,
			actual,
			expected,
			pinned: false,
		};
	}
	const count = changeOf('required_approving_review_count', 1, 2);
	t.deepEqual(kindsOf({ ...base, settings: [count] }), ['settings', 'required_approving_review_count'], 'a review setting, where reviews are required, is a kind of its own');
	t.deepEqual(kindsOf({ ...base, settings: [changeOf('required_approving_review_count', undefined, 2)] }), ['settings', 'required_approving_review_count'], 'even when how many reviews it needs isn’t known');
	t.deepEqual(
		kindsOf({ ...base, settings: [changeOf('reviews', false, true), changeOf('required_approving_review_count', undefined, 2)] }),
		['settings', 'reviews'],
		'but not where fixing the branch makes it require reviews, which is only that setting’s discrepancy',
	);
	t.deepEqual(kindsOf({ ...base, settings: [changeOf('strict', false, true)] }), ['settings', 'strict'], '`strict`, where status checks are required, is a kind of its own');
	t.deepEqual(kindsOf({ ...base, settings: [changeOf('strict', undefined, true)], checks: ['x'] }), ['settings', 'checks'], 'but not where fixing the branch starts requiring them, which is only the missing checks’ discrepancy');
	t.end();
});

/**
 * A repository's collaborator, as GitHub lists it: a `User` unless `type` says otherwise, with `permissions` as given (unspecified, none at all).
 * @type {(login: string, permissions?: Record<string, boolean>, type?: string) => Record<string, unknown>}
 */
function collaborator(login, permissions, type = 'User') {
	return {
		login,
		type,
		...permissions ? { permissions } : {},
	};
}

const admin = {
	pull: true,
	triage: true,
	push: true,
	maintain: true,
	admin: true,
};

test('readMaintainers', async (t) => {
	/** @type {Record<string, unknown>[]} */
	const readers = Array.from({ length: 100 }, (_, i) => collaborator(`reader${i}`, { pull: true, push: false }));
	const requests = setup(t, {
		collaborators: {
			'ljharb/solo': [collaborator('alice', admin), collaborator('dependabot[bot]', { push: true }, 'Bot')],
			'ljharb/pair': [collaborator('alice', { push: true }), collaborator('bob', { push: false, maintain: true })],
			'ljharb/admins': [collaborator('alice', { push: false, admin: true }), collaborator('carol', { push: false, admin: true })],
			'ljharb/readers': [collaborator('alice', admin), collaborator('reader', { pull: true, push: false }), collaborator('ghost')],
			'ljharb/paged': readers.concat(collaborator('alice', admin), collaborator('bob', { push: true })),
		},
	});
	const octokit = octokitFor('token', false);
	/** @type {(name: string) => Promise<unknown>} */
	const read = (name) => readMaintainers(octokit, { owner: 'ljharb', name });
	t.deepEqual(await read('solo'), { count: 1 }, 'one person, and a bot, are one maintainer');
	t.deepEqual(await read('pair'), { count: 2 }, 'two people who can push, or maintain, are two');
	t.deepEqual(await read('admins'), { count: 2 }, 'as are two admins');
	t.deepEqual(await read('readers'), { count: 1 }, 'but not those who can only read, nor one with no permissions listed');
	t.deepEqual(await read('paged'), { count: 2 }, 'counting those on every page');
	t.deepEqual(await read('none'), { count: 0 }, 'a repository with no collaborators listed has none');
	const paths = requests.filter((r) => (/\/collaborators/).test(r.path)).map((r) => r.path);
	t.ok(paths.every((p) => p.includes('affiliation=all') && p.includes('per_page=100') && !p.includes('permission=')), 'asking for every collaborator, however they have access, a hundred to a page, and telling their permissions itself');
	t.equal(paths.filter((p) => p.startsWith('/repos/ljharb/paged/')).length, 2, 'reading each page');
});

test('readAllMaintainers', async (t) => {
	const requests = setup(t, {
		collaborators: {
			'ljharb/pair': [collaborator('alice', admin), collaborator('bob', admin)],
			'ljharb/failing': { status: 403, body: { message: 'secret detail' } },
			'ljharb/secret': [collaborator('alice', admin)],
		},
	});
	const read = await readAllMaintainers(appAuth('1', privateKey()), [
		repoState({ name: 'secret', repository: 'ljharb/secret', private: true }),
		repoState({ name: 'pair', repository: 'ljharb/pair' }),
		repoState({ name: 'failing', repository: 'ljharb/failing' }),
		repoState({ name: 'broken', repository: 'ljharb/broken', stateError: 'could not be read' }),
	]);
	t.deepEqual(read.map((m) => ('error' in m ? m.error : m.count)), [
		1,
		2,
		'could not be read (HTTP 403)',
		'could not be read',
	], 'how many maintainers each has, in their order, or why that couldn’t be read, without what GitHub said');
	const tokens = requests.filter((r) => (/\/access_tokens$/).test(r.path));
	t.deepEqual(tokens.map((r) => r.body), [{ permissions: { metadata: 'read' } }], 'with one token per installation, that can only read metadata');
});

test('readMaintainers: its organization’s owners, and who isn’t a maintainer of their own', async (t) => {
	setup(t, {
		collaborators: {
			'es-shims/solo': [collaborator('ljharb', admin), collaborator('renovate[bot]', admin, 'Bot')],
			'es-shims/shared': [collaborator('LJHarb', admin), collaborator('bob', { push: true })],
		},
	});
	const octokit = octokitFor('token', false);
	/** @type {(name: string, options: { owners?: string[], excluded?: string[] }) => Promise<unknown>} */
	const read = (name, options) => readMaintainers(octokit, { owner: 'es-shims', name }, options);
	t.deepEqual(await read('solo', {}), { count: 1 }, 'without owners, only its collaborators');
	t.deepEqual(await read('solo', { owners: ['esshimowner'] }), { count: 2 }, 'an owner its collaborators leave out (as one whose membership is private) is another maintainer');
	t.deepEqual(await read('solo', { owners: ['ljharb', 'LJHARB'] }), { count: 1 }, 'but one who’s also a collaborator isn’t counted twice, whatever its case');
	t.deepEqual(await read('shared', { owners: ['ljharb', 'esshimowner'] }), { count: 3 }, 'each counted once');
	t.deepEqual(await read('solo', { owners: ['esshimowner'], excluded: ['EsShimOwner'] }), { count: 1 }, 'one its account’s defaults say isn’t a maintainer of their own isn’t counted, whatever its case');
	t.deepEqual(await read('shared', { excluded: ['bob'] }), { count: 1 }, 'whether an owner or a collaborator');
	t.deepEqual(await read('solo', { excluded: ['nobody'] }), { count: 1 }, 'and excluding one who isn’t there changes nothing');
});

test('readAllMaintainers: organizations’ owners', async (t) => {
	const requests = setup(t, {
		collaborators: {
			'es-shims/a': [collaborator('ljharb', admin)],
			'es-shims/b': [collaborator('ljharb', admin)],
			'nvm-sh/nvm': [collaborator('ljharb', admin)],
			'ljharb/c': [collaborator('ljharb', admin)],
		},
	});
	const notMaintainers = ['esshimowner'];
	const read = await readAllMaintainers(
		appAuth('1', privateKey()),
		[
			repoState({ owner: 'es-shims', name: 'a', repository: 'es-shims/a', installationId: 1 }),
			repoState({
				owner: 'es-shims',
				name: 'b',
				repository: 'es-shims/b',
				installationId: 1,
				config: {
					workflows: {},
					readme: true,
					notMaintainers,
				},
			}),
			repoState({ owner: 'nvm-sh', name: 'nvm', repository: 'nvm-sh/nvm', installationId: 2 }),
			repoState({ name: 'c', repository: 'ljharb/c', installationId: 3 }),
		],
		new Map([[1, { logins: ['esshimowner'] }], [2, { error: 'are unknown: why' }]]),
	);
	t.deepEqual(read, [
		{ count: 2 },
		{ count: 1 },
		{ error: 'are unknown: why' },
		{ count: 1 },
	], 'its organization’s owners count, unless its account’s defaults exclude them; when they couldn’t be read, its maintainers are unknown, with why; a user’s repository has only its collaborators');
	t.notOk(requests.some((r) => r.path.startsWith('/repos/nvm-sh/nvm/collaborators')), 'whose collaborators aren’t read then');
});

test('heldBy', (t) => {
	t.deepEqual([...heldBy({ count: 0 })], [], 'no maintainer holds nothing');
	t.deepEqual([...heldBy({ count: 1 })], [], 'nor does one');
	t.deepEqual([...heldBy({ count: 2 })], ['enforce_admins', 'allow_force_pushes'], 'several hold enforcing admins, and force pushes');
	t.deepEqual([...heldBy({ error: 'could not be read' })], ['enforce_admins', 'allow_force_pushes'], 'as does not knowing');
	t.end();
});

test('checkRepo: a repository with several maintainers', (t) => {
	const lax = normalize(Object({ ...protection({ admins: false }), allow_force_pushes: { enabled: true } })); // eslint-disable-line camelcase
	const agreed = consensus([
		lax,
		lax,
		lax,
	]);
	/** @type {Read} */
	const strict = { repository: 'ljharb/repo', private: false, settings: normalize(Object(protection())) };
	t.deepEqual(checkRepo(strict, repoState(), agreed)?.settings.map((c) => [c.field, c.expected]), [['enforce_admins', false], ['allow_force_pushes', true]], 'with one maintainer, enforcing admins, and blocking force pushes, are drift from such a consensus');
	t.equal(checkRepo(strict, repoState(), agreed, heldBy({ count: 1 }))?.settings.length, 2, 'as they are when that’s known');
	t.equal(checkRepo(strict, repoState(), agreed, heldBy({ count: 2 })), null, 'with several, neither is');
	t.equal(checkSafely(strict, repoState(), agreed, heldBy({ error: 'could not be read' })), null, 'nor when that isn’t known');

	const pinning = repoState({
		config: {
			workflows: {},
			readme: true,
			protection: { enforce_admins: false }, // eslint-disable-line camelcase
		},
	});
	t.deepEqual(checkRepo(strict, pinning, agreed, heldBy({ count: 2 }))?.settings, [
		{
			field: 'enforce_admins',
			actual: true,
			expected: false,
			pinned: true,
		},
	], 'but what its account’s defaults pin is checked as ever');
	t.end();
});

test('warningsFor', (t) => {
	/** @type {(admins: boolean, forcing: boolean) => Read} */
	const readOf = (admins, forcing) => ({
		repository: 'ljharb/repo',
		private: false,
		settings: normalize(Object({ ...protection({ admins }), allow_force_pushes: { enabled: forcing } })), // eslint-disable-line camelcase
	});
	/** @type {(protection: Record<string, boolean>) => ReturnType<typeof repoState>} */
	const pinning = (pins) => repoState({ config: { workflows: {}, readme: true, protection: pins } });
	const several = { count: 3 };
	const lax = readOf(false, true);

	t.deepEqual(warningsFor(lax, repoState(), several), [
		'`enforce_admins` is `false`, though it has several maintainers; `/fix` never changes it there',
		'`allow_force_pushes` is `true`, though it has several maintainers; `/fix` never changes it there',
	], 'with several maintainers, each that isn’t its safe value');
	t.deepEqual(warningsFor(readOf(true, false), repoState(), several), [], 'none that are');
	t.deepEqual(warningsFor(lax, repoState(), { count: 1 }), [], 'none with one maintainer');
	t.deepEqual(warningsFor(lax, repoState(), { count: 0 }), [], 'nor with none');
	t.deepEqual(warningsFor(lax, pinning({ enforce_admins: false }), several), ['`allow_force_pushes` is `true`, though it has several maintainers; `/fix` never changes it there'], 'none for what’s pinned'); // eslint-disable-line camelcase
	t.deepEqual(warningsFor(lax, pinning({ enforce_admins: true, allow_force_pushes: false }), { error: 'could not be read' }), [], 'nor, with everything pinned, for not knowing'); // eslint-disable-line camelcase
	t.deepEqual(warningsFor({ repository: 'ljharb/repo', private: false, settings: null }, repoState(), several), [], 'an unprotected branch has none');

	const failure = { error: 'could not be read (HTTP 403)' };
	t.deepEqual(warningsFor(readOf(true, false), repoState(), failure), ['its maintainers could not be read (HTTP 403), so `enforce_admins` and `allow_force_pushes` weren’t checked, and `/fix` leaves them as they are'], 'not knowing its maintainers is, even where both are safe');
	t.deepEqual(warningsFor({ repository: 'ljharb/repo', private: false, settings: null }, repoState(), failure), [], 'but not on an unprotected branch, which has nothing to check, and which protecting sets both safe on');
	t.deepEqual(warningsFor(lax, pinning({ allow_force_pushes: false }), failure), ['its maintainers could not be read (HTTP 403), so `enforce_admins` wasn’t checked, and `/fix` leaves it as it is'], 'naming only what isn’t pinned'); // eslint-disable-line camelcase

	t.deepEqual(warningsFor({ repository: 'ljharb/repo', private: false, error: 'could not be read' }, repoState(), several), [], 'nothing when its protection couldn’t be read');
	t.deepEqual(warningsFor({ repository: 'ljharb/repo', private: true, unavailable: true }, repoState(), several), [], 'nor when it can’t have any');
	t.deepEqual(warningsFor(lax, repoState({ configError: 'bad config' }), several), [], 'nor with a config error');
	t.end();
});
