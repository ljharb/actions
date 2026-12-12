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

test('report: organizations whose members and teams can’t be read without Members (read)', (t) => {
	const agreed = consensus([settings, settings, settings]);
	const written = { html_url: 'https://gist.github.com/x', files: [], pages: 1 }; // eslint-disable-line camelcase
	/** @type {(waiting: string[], unavailable: string[]) => ReturnType<typeof report>} */
	const reportWith = (waiting, unavailable) => report([], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
		members: { waiting, unavailable },
	});

	const waiting = reportWith(['es-shims', 'nvm-sh'], []);
	const waitingText = '⏳ Waiting on the Members (read) permission: `es-shims`, `nvm-sh`. Until each of these organizations approves it (in its settings, under “Applications”, or from GitHub’s email about it), its members and teams can’t be read, so its repositories’ maintainers are unknown: `enforce_admins` and `allow_force_pushes` aren’t checked there, and `/fix` leaves them as they are on a branch that’s protected.';
	t.ok(waiting.parts.join('\n').includes(waitingText), 'the full report lists the organizations waiting to approve it');
	t.ok(waiting.summary(written, true).includes(waitingText), 'as does the summary, when it fits');
	t.notOk(waiting.parts.join('\n').includes('The App itself'), 'and not that the App lacks it');

	const unavailable = reportWith([], ['es-shims']);
	const unavailableText = '⚠️ The App itself doesn’t have the Members (read) permission, so the members and teams of `es-shims` can’t be read, and its repositories’ maintainers are unknown: `enforce_admins` and `allow_force_pushes` aren’t checked there, and `/fix` leaves them as they are on a branch that’s protected. Give it to the App in its settings; each organization then has to approve it.';
	t.ok(unavailable.parts.join('\n').includes(unavailableText), 'or, when the App itself lacks it, says so');
	t.notOk(unavailable.parts.join('\n').includes('Waiting on the Members'), 'and not that any is waiting');
	t.ok(reportWith([], ['es-shims', 'nvm-sh']).parts.join('\n').includes('so the members and teams of `es-shims`, `nvm-sh` can’t be read, and their repositories’ maintainers are unknown: '), 'of several organizations, their repositories’');

	const many = reportWith(Array.from({ length: 3000 }, (_, i) => `organization-${String(i).padStart(26, '0')}`), ['one']);
	const counted = many.summary(written, true);
	t.ok(counted.includes('⏳ 3001 organizations’ members and teams can’t be read without the Members (read) permission, so their repositories’ maintainers are unknown: `enforce_admins` and `allow_force_pushes` aren’t checked there, and `/fix` leaves them as they are on a branch that’s protected; [the full report](https://gist.github.com/x) lists them.'), 'when too many to list in the summary, they’re only counted');
	t.notOk(counted.includes('organization-'), 'not listed');
	const failures = Array.from({ length: 3000 }, (_, i) => ({ scope: `installation ${i}`, message: 'x'.repeat(40) }));
	const one = report([], 0, failures, {
		installed: 1,
		consensus: agreed,
		pinned: [],
		members: { waiting: ['es-shims'], unavailable: [] },
	}).summary(written, true);
	t.ok(one.includes('⏳ 1 organization’s members and teams can’t be read without the Members (read) permission'), 'as one is, when the failures are too many to list');

	t.notOk(report([], 0, [], { installed: 1, consensus: agreed, pinned: [] }).parts.join('\n').includes('Members (read) permission:'), 'with none, it says nothing');
	t.end();
});

test('report: maintainers', (t) => {
	const agreed = consensus([settings, settings, settings]);
	/** @type {(repository: string, cell: string) => string} */
	const rowOf = (repository, cell) => `<tr><td><code>${repository}</code></td><td>${cell}</td></tr>`;
	const { parts, summary } = report([result], 0, [], {
		installed: 5,
		consensus: agreed,
		pinned: [],
		maintainerCounts: [
			{ repository: 'ljharb/none', maintainers: { count: 0 } },
			{ repository: 'ljharb/one', maintainers: { count: 1 } },
			{ repository: 'other/two', maintainers: { count: 2 } },
			{ repository: 'ljharb/many', maintainers: { count: 12 } },
			{ repository: 'ljharb/unread', maintainers: { error: 'could not be read (HTTP 403)' } },
		],
		privateMaintainers: 2,
	});
	const full = parts.join('\n');
	t.ok(full.includes('### Maintainers'), 'in a section of their own');
	t.ok(full.indexOf('### Maintainers') > full.indexOf('<code>ljharb/repo</code>'), 'after the discrepancies');
	t.ok(full.includes('only how many, never who'), 'which says it shows only how many');
	t.ok(full.includes('from its collaborators, and, for an organization’s, its owners, the members of its teams with write access or more to it, and its other members with write access or more to it (all of them, when its base permissions give them that), other than'), 'which says whom it counts');
	t.ok(full.includes('One whose organization’s members or teams couldn’t be read says so, and why, instead.'), 'and that one whose organization’s members or teams couldn’t be read says so');
	t.ok(full.includes('2 private repositories were checked too, so not listed.'), 'and how many private ones aren’t listed');
	t.ok(full.includes(rowOf('ljharb/none', '0')), 'a repository with none says so');
	t.ok(full.includes(rowOf('ljharb/one', '1')), 'one with one says so');
	t.ok(full.includes(rowOf('other/two', '2')), 'one with two says so');
	t.ok(full.includes(rowOf('ljharb/many', '12')), 'as does one with many');
	t.ok(full.includes(rowOf('ljharb/unread', '<code>could not be read (HTTP 403)</code>')), 'one whose collaborators couldn’t be read says why instead');
	t.ok(full.includes('<details><summary><b>ljharb</b>: 4 repositories</summary>\n\n<table>\n<tr><th>Repository</th><th>Maintainers</th></tr>'), 'in a collapsed table per account');
	t.ok(full.includes('<details><summary><b>other</b>: 1 repository</summary>'), 'each counting its repositories');
	[summary({ error: 'the gist could not be written' }, true), summary({ error: 'the gist could not be written' }, false)].forEach((text) => {
		t.notOk(text.includes('Maintainers') || text.includes('ljharb/none'), 'the summary has none of it');
	});

	const onlyPrivate = report([], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
		maintainerCounts: [],
		privateMaintainers: 1,
	}).parts.join('\n');
	t.ok(onlyPrivate.includes('One whose collaborators, teams, or a member’s permission there couldn’t be read says why instead. 1 private repository was checked too, so not listed.'), 'a private one is only counted');
	t.notOk(onlyPrivate.includes('<th>Maintainers</th>'), 'with no table, when it’s the only one');

	const publicOnly = report([], 0, [], {
		installed: 1,
		consensus: agreed,
		pinned: [],
		maintainerCounts: [{ repository: 'ljharb/one', maintainers: { count: 1 } }],
	}).parts.join('\n');
	t.ok(publicOnly.includes('One whose collaborators, teams, or a member’s permission there couldn’t be read says why instead.\n'), 'with no private ones, there’s nothing more to say');

	t.notOk(report([], 0, [], { installed: 0, consensus: agreed, pinned: [] }).parts.join('\n').includes('### Maintainers'), 'with none checked, there’s no section');
	t.end();
});
