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

test('report: warnings', (t) => {
	const agreed = consensus([settings, settings, settings]);
	const warning = '`enforce_admins` is `false`, though it has several maintainers; `/fix` never changes it there';
	const { title, parts, summary } = report([], 0, [], {
		installed: 3,
		consensus: agreed,
		pinned: [],
		warned: [{ repository: 'ljharb/shared', warnings: [warning, 'another'] }],
		privateWarned: 2,
	});
	const full = parts.join('\n');
	t.equal(title, 'Branch protection drift: 0 of 3 repositories', 'warnings aren’t discrepancies');
	t.ok(full.includes('3 have warnings, which aren’t discrepancies (2 of them private, so not listed).'), 'counting them, and the private ones');
	t.ok(full.includes('### Warnings'), 'in a section of their own');
	t.ok(full.includes('2 private repositories have warnings too, so not listed.'), 'which says how many private ones aren’t listed');
	t.ok(full.includes(`- <a href="https://github.com/ljharb/shared/settings/branches"><code>ljharb/shared</code></a>: ${warning}; another`), 'listing each public one’s');
	t.ok(full.includes('On a repository with several maintainers'), 'the consensus says which settings those are');
	const issue = summary({ error: 'the gist could not be written' }, true);
	t.ok(issue.includes('3 have warnings, which aren’t discrepancies'), 'the summary counts them');
	t.ok(issue.includes('closed when there are none, nor any warnings'), 'and the issue stays open for them');

	const one = report([], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
		warned: [],
		privateWarned: 1,
	}).parts.join('\n');
	t.ok(one.includes('1 has warnings, which aren’t discrepancies (1 of them private, so not listed).'), 'one is counted as one');
	t.ok(one.includes('1 private repository has warnings too, so not listed.'), 'even when it’s private, and none are listed');

	const listed = report([], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
		warned: [{ repository: 'ljharb/shared', warnings: [warning] }],
	}).parts.join('\n');
	t.ok(listed.includes('1 has warnings, which aren’t discrepancies.'), 'with no private ones, there’s nothing more to say');
	t.ok(listed.includes('so `/fix` never changes them (see the consensus, above).'), 'in either place');
	t.end();
});
