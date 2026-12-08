import test from 'tape';

import { appAuth } from '../../../fleet/lib/app.mjs';
import { syncForks } from '../../../fleet/sync/sync.mjs';
import { repoState } from '../drift/helpers/states.mjs';
import { privateKey } from '../lib/helpers/github.mjs';
import { instantly, setup } from '../lib/helpers/retry.mjs';

test('syncForks: syncing is never retried, so never asked for twice', async (t) => {
	const { scope } = setup(t);
	// one to read with, and one to sync with
	scope.post('/app/installations/1/access_tokens').times(2).reply(201, { token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }); // eslint-disable-line camelcase
	scope.get('/repos/up/r/branches/main').reply(200, { name: 'main' });
	scope.get(/^\/repos\/o\/r\/compare\//).reply(200, { ahead_by: 0, behind_by: 1, commits: [] }); // eslint-disable-line camelcase
	let posts = 0;
	scope.post('/repos/o/r/merge-upstream').times(2).reply(() => {
		posts += 1;
		return posts === 1 ? [502, { message: 'Bad Gateway' }] : [200, { merge_type: 'fast-forward' }]; // eslint-disable-line camelcase
	});

	const outcome = await instantly(syncForks(appAuth('1', privateKey()), [
		{
			...repoState({
				owner: 'o',
				name: 'r',
				repository: 'o/r',
			}),
			upstream: {
				owner: 'up',
				name: 'r',
				repository: 'up/r',
				private: false,
				archived: false,
				defaultBranch: 'main',
			},
		},
	], false));

	t.deepEqual(outcome, { status: 'fulfilled', value: [{ repository: 'o/r', private: false, error: 'could not be synced (HTTP 502)' }] }, 'GitHub’s server error is only that fork’s error');
	t.equal(posts, 1, 'having asked only once');
});
