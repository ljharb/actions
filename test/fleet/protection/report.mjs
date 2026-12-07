import test from 'tape';

import { report } from '../../../fleet/protection/report.mjs';
import { consensus } from '../../../fleet/protection/settings.mjs';

/** @import { Result } from '../../../fleet/protection/check.mjs' */
/** @import { Settings } from '../../../fleet/protection/settings.mjs' */

/** @type {Settings} */
const settings = {
	values: { reviews: false },
	checks: null,
	restrictions: null,
	dismissalRestrictions: null,
	bypassAllowances: null,
};

/** @type {Result} */
const result = {
	repository: 'ljharb/repo',
	unprotected: false,
	settings: [
		{
			field: 'strict',
			actual: undefined,
			expected: true,
			pinned: true,
		},
	],
	checks: ['tests / pretest'],
	error: null,
};

test('report: the full report', (t) => {
	/** @type {Settings} */
	const everything = {
		...settings,
		values: {
			enforce_admins: false, // eslint-disable-line camelcase
			required_linear_history: false, // eslint-disable-line camelcase
			allow_force_pushes: false, // eslint-disable-line camelcase
			allow_deletions: false, // eslint-disable-line camelcase
			block_creations: false, // eslint-disable-line camelcase
			required_conversation_resolution: false, // eslint-disable-line camelcase
			lock_branch: false, // eslint-disable-line camelcase
			allow_fork_syncing: false, // eslint-disable-line camelcase
			reviews: true,
			dismiss_stale_reviews: true, // eslint-disable-line camelcase
			require_code_owner_reviews: false, // eslint-disable-line camelcase
			required_approving_review_count: 1, // eslint-disable-line camelcase
			require_last_push_approval: false, // eslint-disable-line camelcase
			strict: false,
		},
		checks: [],
	};
	const agreed = consensus([everything, everything, everything]);
	const { title, parts } = report([result], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
	});
	const full = parts.join('\n');
	t.equal(title, 'Branch protection drift: 1 of 1 repositories', 'titled with how many have discrepancies');
	t.ok(full.includes('<b>ljharb</b>: 1 repository</summary>'), 'one repository, as one');
	t.ok(full.includes('<li><code>strict</code>: unset → <code>true</code> (pinned)</li>'), 'a setting it doesn’t have is unset');
	t.ok(full.includes('<li><code>tests / pretest</code></li>'), 'each missing check');
	t.notOk(full.includes('No consensus:'), 'with a consensus on every setting that applies, there’s no list of the rest');
	t.notOk(full.includes('### Pinned'), 'nor of what’s pinned, when nothing is');

	const none = report([], 0, [], {
		installed: 2,
		consensus: consensus([settings, null]),
		pinned: [],
	}).parts.join('\n');
	t.ok(none.includes('There is no consensus on anything.'), 'too few repositories: no consensus');
	t.match(none, /^- `protected`: `(?:true|false)` in 1 of 2$/m, 'with what they say');
	t.ok(none.includes('- `strict`: none of them say'), 'or that none say');
	t.end();
});

test('report: the summary', (t) => {
	const { summary } = report([result], 2, [], {
		installed: 3,
		consensus: consensus([settings, settings, settings]),
		pinned: [{ owner: 'ljharb', pins: { strict: true } }],
	});
	const written = { error: 'the gist could not be written' };
	const issue = summary(written, true);
	t.ok(issue.includes('3 have discrepancies (2 of them private, so not listed)'), 'counting private repositories');
	t.ok(issue.includes('| `ljharb` | 1 | 0 | 1 | 1 | 0 |'), 'a row per account');
	t.ok(issue.includes('- `ljharb`: `strict`: `true`'), 'what’s pinned');
	t.ok(issue.includes('<details><summary><b>Commands</b></summary>'), 'and the commands, on the issue');
	t.notOk(summary(written, false).includes('<b>Commands</b>'), 'but not in the run’s summary');
	t.end();
});
