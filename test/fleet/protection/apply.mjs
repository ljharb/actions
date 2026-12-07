import test from 'tape';

import { appAuth } from '../../../fleet/lib/app.mjs';
import { fixProtectionRepo } from '../../../fleet/protection/apply.mjs';
import { consensus, normalize } from '../../../fleet/protection/settings.mjs';
import { repoState } from '../drift/helpers/states.mjs';
import { privateKey } from '../lib/helpers/github.mjs';
import { instantly, setup, statusOf } from '../lib/helpers/retry.mjs';
import { protection } from './helpers.mjs';

test('fixProtectionRepo: writing protection is never retried, so never made twice', async (t) => {
	const { scope } = setup(t);
	scope.post('/app/installations/1/access_tokens').reply(201, { token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }); // eslint-disable-line camelcase
	scope.get('/repos/o/r/branches/main/protection').reply(200, protection({ admins: false }));
	let put = 0;
	scope.put('/repos/o/r/branches/main/protection').times(2).reply(() => {
		put += 1;
		return put === 1 ? [502, { message: 'Bad Gateway' }] : [200, {}];
	});
	const settings = normalize(Object(protection()));

	const outcome = await instantly(fixProtectionRepo({ auth: appAuth('1', privateKey()), dryRun: false }, {
		state: repoState({
			owner: 'o',
			name: 'r',
			repository: 'o/r',
		}),
		agreed: consensus([
			settings,
			settings,
			settings,
		]),
		categories: undefined,
	}));

	t.equal(statusOf(outcome), 502, 'fails with GitHub’s server error');
	t.equal(put, 1, 'having asked only once');
});
