// covers what keeps private repositories out of `fleet/lib/app.mjs`'s public output: failure messages, a private fork's source, a private `.github` repository's defaults, and Octokit's own log
import { defaults } from '@actions/github/lib/utils';
import nock from 'nock';
import test from 'tape';

import {
	appAuth,
	discover,
	failureMessage,
	octokitFor,
	parseAccounts,
} from '../../../fleet/lib/app.mjs';
import { installedRepo, mockGitHub, privateKey } from './helpers/github.mjs';

/** @import { Recorded, Scenario } from './helpers/github.mjs' */
/** @import { RepoState, Octokit } from '../../../fleet/lib/app.mjs' */
/** @import { Test } from 'tape' */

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

/** @type {(states: RepoState[], repository: string) => RepoState} */
function find(states, repository) {
	const state = states.find((s) => s.repository === repository);
	if (!state) {
		throw new Error(`no state for ${repository}`);
	}
	return state;
}

// configs' `workflows` have null prototypes
/** @type {(state: RepoState) => unknown} */
function configOf(state) {
	return JSON.parse(JSON.stringify(state.config));
}

test('failureMessage', (t) => {
	t.equal(failureMessage(Object.assign(new Error('Not Found: acme/secret'), { status: 404 })), 'could not be read (HTTP 404)', 'an HTTP error: only its status');
	t.equal(
		failureMessage(Object.assign(new Error('Resource protected by acme’s SAML enforcement'), {
			errors: [
				{ type: 'FORBIDDEN' },
				{ type: 'FORBIDDEN' },
				{ type: 'lowercase is not a type' },
				{ type: 7 },
				null,
			],
		})),
		'could not be read (FORBIDDEN)',
		'a GraphQL error: only its distinct types',
	);
	t.equal(failureMessage(Object.assign(new Error('x'), { status: '500', errors: 'nope' })), 'could not be read', 'a status or errors of the wrong type: nothing');
	t.equal(failureMessage('acme/secret is gone'), 'could not be read', 'a non-Error: nothing');
	t.equal(failureMessage(null), 'could not be read', 'null: nothing');
	t.end();
});

test('failureMessage: a rate limit says so, but never what GitHub said', (t) => {
	t.equal(failureMessage(Object.assign(new Error('You have exceeded a secondary rate limit for acme/secret'), { status: 403 })), 'could not be read (HTTP 403, rate limited)', 'a secondary rate limit');
	t.equal(failureMessage(Object.assign(new Error('API rate limit exceeded for installation acme'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } })), 'could not be read (HTTP 403, rate limited)', 'the primary rate limit');
	t.equal(failureMessage(Object.assign(new Error('Too Many Requests'), { status: 429 }), 'synced'), 'could not be synced (HTTP 429, rate limited)', 'an HTTP 429');
	t.equal(failureMessage(Object.assign(new Error('Resource not accessible by integration: acme/secret'), { status: 403 })), 'could not be read (HTTP 403)', 'any other 403: only its status');
	t.end();
});

test('discover: a private fork’s source is never checked', async (t) => {
	setup(t, {
		installations: [{ id: 300, account: { login: 'ljharb' } }],
		installationRepos: { 300: [installedRepo('ljharb', 'secret-fork', { private: true }), installedRepo('ljharb', 'public-fork')] },
		repos: {
			'ljharb/secret-fork': { data: { isFork: true, isPrivate: true, parent: { nameWithOwner: 'allowed/only-private-forks' } } },
			'ljharb/public-fork': { data: { isFork: true, parent: { nameWithOwner: 'allowed/public-forks' } } },
			'allowed/public-forks': { data: {} },
		},
		commits: { 'allowed/only-private-forks': 1, 'allowed/public-forks': 1 },
	});

	const { states, failures } = await discover(appAuth('1', privateKey()), new Set(['ljharb']), {
		sourceAccounts: parseAccounts('allowed', ''),
		committer: 'ljharb',
	});
	t.deepEqual(failures, [], 'no failures');
	t.deepEqual(states.map((s) => s.repository), ['allowed/public-forks'], 'a public fork’s source is checked, but not one only a private fork has: that it’s checked would show the private fork exists');
});

test('discover: a private `.github` repository’s defaults apply only to private repositories', async (t) => {
	setup(t, {
		installations: [
			{ id: 310, account: { login: 'ljharb' } },
			{ id: 311, account: { login: 'es-shims' } },
			{ id: 312, account: { login: 'inspect-js' } },
		],
		installationRepos: {
			310: [
				installedRepo('ljharb', 'own'),
				installedRepo('ljharb', 'plain'),
				installedRepo('ljharb', 'secret', { private: true }),
			],
			311: [installedRepo('es-shims', 'invalid'), installedRepo('es-shims', 'invalid-secret', { private: true })],
			312: [installedRepo('inspect-js', 'public-defaults')],
		},
		accounts: {
			ljharb: { private: true, text: JSON.stringify({ workflows: { 'secret-deploy.yml': true, 'own.yml': true, 'forbidden.yml': false } }) },
			'es-shims': { private: true, text: JSON.stringify({ workflows: { 'secret-deploy.yml': 'yes' } }) },
			'inspect-js': { text: JSON.stringify({ workflows: { 'public-required.yml': true } }) },
		},
		repos: {
			'ljharb/own': { data: { config: { text: JSON.stringify({ workflows: { 'own.yml': true } }) } } },
			'ljharb/plain': { data: {} },
			'ljharb/secret': { data: { isPrivate: true } },
			'es-shims/invalid': { data: {} },
			'es-shims/invalid-secret': { data: { isPrivate: true } },
			'inspect-js/public-defaults': { data: {} },
		},
	});

	const { states, failures } = await discover(appAuth('1', privateKey()), new Set(['ljharb', 'es-shims', 'inspect-js']));
	t.deepEqual(failures, [], 'no failures');
	t.deepEqual(configOf(find(states, 'ljharb/plain')), { workflows: {}, readme: true, keep: {} }, 'a public repository gets none of a private `.github` repository’s defaults: not its required files, nor its forbidden ones');
	t.deepEqual(configOf(find(states, 'ljharb/own')), { workflows: { 'own.yml': true }, readme: true, keep: {} }, 'a public repository’s own config still applies');
	t.deepEqual(configOf(find(states, 'ljharb/secret')), { workflows: { 'secret-deploy.yml': true, 'own.yml': true, 'forbidden.yml': false }, readme: true, keep: {} }, 'a private repository gets them all');
	t.equal(find(states, 'es-shims/invalid').configError, null, 'a private `.github` repository’s invalid defaults aren’t a public repository’s error');
	t.equal(find(states, 'es-shims/invalid-secret').configError, 'the account’s defaults are invalid', 'but are a private repository’s, without saying what’s wrong');
	t.deepEqual(configOf(find(states, 'inspect-js/public-defaults')), { workflows: { 'public-required.yml': true }, readme: true, keep: {} }, 'a public `.github` repository’s defaults apply to its public repositories');
	t.notOk('withheld' in find(states, 'ljharb/plain'), 'nothing is withheld, since nothing private is applied');
});

test('discover: checking whether a private repository is maintained logs nothing, and its failure says only its status', async (t) => {
	/** @type {string[]} */
	const warnings = [];
	const { warn } = console;
	console.warn = (/** @type {unknown[]} */ ...args) => { warnings.push(args.join(' ')); };
	t.teardown(() => {
		console.warn = warn;
	});
	// registered before the mocked API's own, so that these replies (each used once), which GitHub deprecates, win
	nock('https://api.github.com')
		.get('/repos/acme/visible/commits')
		.query(true)
		.reply(200, [{ sha: 'a' }], { deprecation: 'true' })
		.get('/repos/acme/secret/commits')
		.query(true)
		.reply(200, [{ sha: 'b' }], { deprecation: 'true' });
	setup(t, {
		installations: [{ id: 400, account: { login: 'acme' } }],
		installationRepos: {
			400: [
				installedRepo('acme', 'visible'),
				installedRepo('acme', 'secret', { private: true }),
				installedRepo('acme', 'hidden', { private: true }),
			],
		},
		repos: {
			'acme/visible': { data: {} },
			'acme/secret': { data: { isPrivate: true } },
			'acme/hidden': { data: { isPrivate: true } },
		},
		commits: { 'acme/hidden': { status: 404, body: { message: 'Not Found: acme/hidden' } } },
	});

	const { states, failures } = await discover(appAuth('1', privateKey()), new Set(['acme']), { committer: 'ljharb' });
	t.deepEqual(failures, [], 'no failures');
	t.deepEqual(states.map((s) => s.repository), ['acme/hidden', 'acme/secret', 'acme/visible'], 'every repository is kept: two maintained, and one that couldn’t be told');
	t.equal(find(states, 'acme/hidden').stateError, 'whether it’s maintained here could not be told (HTTP 404)', 'a private one’s check’s failure is only its status');
	t.ok(warnings.some((w) => w.includes('/repos/acme/visible/commits')), 'a public repository’s check logs its deprecation warning, which quotes the URL');
	t.notOk(warnings.join('\n').includes('secret') || warnings.join('\n').includes('hidden'), 'a private repository’s logs nothing');
});

test('octokitFor', async (t) => {
	setup(t, {});
	/** @type {string[]} */
	const warnings = [];
	const { warn } = console;
	console.warn = (/** @type {unknown[]} */ ...args) => { warnings.push(args.join(' ')); };
	t.teardown(() => {
		console.warn = warn;
	});
	nock('https://api.github.com')
		.get('/repos/acme/visible')
		.reply(200, {}, { deprecation: 'true' })
		.get('/repos/acme/secret')
		.reply(200, {}, { deprecation: 'true' });

	await octokitFor('token', false).request('GET /repos/acme/visible');
	await octokitFor('token', true).request('GET /repos/acme/secret');
	t.equal(warnings.length, 1, 'only one warning');
	t.ok(warnings[0].includes('/repos/acme/visible'), 'a public repository’s Octokit logs its deprecation warning, which quotes the URL');
	t.notOk(warnings.join('\n').includes('secret'), 'a private repository’s logs nothing');

	/** @type {(octokit: Octokit) => Record<string, unknown>} */
	const requestDefaults = (octokit) => octokit.request.endpoint.DEFAULTS.request ?? {};
	const proxy = defaults.request ?? {};
	const quiet = requestDefaults(octokitFor('token', true));
	t.equal(quiet.fetch, proxy.fetch, 'a private repository’s Octokit keeps the default, proxy-aware `fetch`');
	t.equal(quiet.agent, proxy.agent, 'and `agent`');
	t.equal(requestDefaults(octokitFor('token', false)).fetch, proxy.fetch, 'as a public repository’s does');
});
