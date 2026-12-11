import nock from 'nock';
import test from 'tape';

import { appAuth, octokitFor } from '../../../fleet/lib/app.mjs';
import {
	checkRepo,
	checkSafely,
	fleetConsensus,
	isCovered,
	kindsOf,
	readProtection,
	readRepos,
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
