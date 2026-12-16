import path from 'path';

import test from 'tape';

import { legend } from '../../../fleet/commands/syntax.mjs';
import { marker } from '../../../fleet/protection/marker.mjs';
import { standardWorkflows } from '../drift/helpers/states.mjs';
import { installedRepo } from '../lib/helpers/github.mjs';
import { protection, standardChecks } from '../protection/helpers.mjs';
import {
	comment,
	matching,
	reactions,
	replies,
	runScript,
} from './helpers/merge-run.mjs';

/** @import { Scenario as GitHubScenario, RepoSpec, Recorded } from '../lib/helpers/github.mjs' */
/** @import { ChildResult } from '../drift/helpers/child.mjs' */
/** @import { Test } from 'tape' */

const script = path.join('fleet', 'commands', 'index.mjs');
const runURL = 'https://github.com/ljharb/actions/actions/runs/42';

// the branch protection drift report's issue
const report = {
	number: 9,
	body: `${marker}\nthe report`,
	user: { login: 'github-actions[bot]' },
};

/** @type {(options?: { isPrivate?: boolean, config?: string }) => RepoSpec} */
function repo({ isPrivate = false, config } = {}) {
	return {
		data: {
			isArchived: false,
			isPrivate,
			defaultBranchRef: { name: 'main' },
			config: config ? { text: config } : null,
			packageJson: { text: JSON.stringify({ name: 'pkg', version: '1.0.0' }) },
			root: { entries: [{ name: 'package.json', mode: 0o100644 }] },
			workflows: { entries: standardWorkflows().map(({ name, text }) => ({ name, type: 'blob', object: { text } })) },
		},
	};
}

const drifted = protection({ admins: false, checks: standardChecks.filter((c) => c !== 'tests / pack').concat('mine') });

/** @type {Record<string, { protection: unknown, isPrivate?: boolean, config?: string }>} */
const fleet = {
	a: { protection: protection() },
	b: { protection: protection() },
	c: { protection: protection() },
	drifted: { protection: drifted },
	bare: { protection: null },
	checksonly: { protection: protection({ checks: standardChecks.filter((c) => c !== 'tests / pretest') }) },
	secret: { protection: null, isPrivate: true },
	optout: { protection: null, config: '{ "protection": false }' },
};

/** @type {(all?: typeof fleet, extra?: GitHubScenario) => GitHubScenario} */
function githubFor(all = fleet, extra = {}) {
	const names = Object.keys(all).sort();
	return {
		installations: [{ id: 1, account: { login: 'ljharb' } }],
		installationRepos: { 1: names.map((n) => installedRepo('ljharb', n, { private: !!all[n].isPrivate })) },
		repos: Object.fromEntries(names.map((n) => [`ljharb/${n}`, repo(all[n])])),
		protection: Object.fromEntries(names.map((n) => [`ljharb/${n}`, all[n].protection])),
		...extra,
	};
}

/** @type {(t: Test, line: string, github?: GitHubScenario, issue?: Record<string, unknown>) => ChildResult} */
function command(t, line, github = githubFor(), issue = report) {
	return runScript(t, script, {
		event: { issue, comment: comment(line) },
		github,
		commands: { permissions: { maintainer: 'write' } },
	});
}

/** @type {(requests: Recorded[]) => Recorded[]} */
function writes(requests) {
	return matching(requests, 'PUT', /\/branches\/main\/protection$/);
}

/** @type {(line: string, rows: string[], dryRun: boolean) => string} */
function expectedReply(line, rows, dryRun) {
	return [
		`\`${line}\` (${dryRun ? 'a dry run, so nothing was changed' : 'to each repository’s default branch’s protection, through GitHub’s API'}; see [the run](${runURL})):`,
		'',
	].concat(
		rows.length > 0 ? ['| Repository | Outcome |', '| --- | --- |'].concat(rows) : 'No repository matches those filters.',
		'',
		`Private repositories matching these filters, if any, ${dryRun ? 'would also be' : 'were also'} processed; nothing about them is shown here.`,
	).join('\n');
}

const pack = '`tests / pack`';
const admins = '`enforce_admins`: `false` → `true`';

test('fleet/commands: replies on the branch protection drift report with its own legend to anything it can’t run', (t) => {
	[
		['/frob', 'Unknown command: `/frob`.'],
		['/merge ljharb/*', '`/merge` isn’t a command on the branch protection drift report’s issue: its `/fix` opens no PRs, so there are none to merge.'],
		['/fix ljharb/* other frob_nicate', 'Unknown filters: `other`, `frob_nicate`. Each filter of `/fix` here is a repository (`owner/name`), an account (`owner/*`), or a kind of discrepancy (`unprotected`, `settings`, `checks`, `enforce_admins`, `required_linear_history`, `allow_force_pushes`, `allow_deletions`, `block_creations`, `required_conversation_resolution`, `lock_branch`, `allow_fork_syncing`, `reviews`, `strict`, `dismiss_stale_reviews`, `require_code_owner_reviews`, `required_approving_review_count`, or `require_last_push_approval`). An account is written with `/*`: `other/*`.'],
		['/fix ljharb/* links rebase.yml', '`links` is a filter only on the README drift report’s issue, and `rebase.yml` is a filter only on the workflow drift report’s issue, not this one.'],
	].forEach(([line, message]) => {
		const { status, requests } = command(t, line);
		t.equal(status, 0, `${line}: exits successfully`);
		t.deepEqual(replies(requests), [`${message} Nothing was done.\n\n${legend({ report: 'protection' })}`], `${line}: explains, then shows the report’s legend`);
		t.deepEqual(matching(requests, 'GET', /^\/app\/installations/), [], `${line}: without discovering anything`);
	});
	t.end();
});

test('fleet/commands: `/dry-run fix` on the branch protection drift report says what it would change, and changes nothing', (t) => {
	const line = '/dry-run fix ljharb/*';
	const {
		status,
		stdout,
		requests,
		summary,
	} = command(t, line);
	t.equal(status, 0, 'exits successfully');
	const body = expectedReply(line, [
		`| \`ljharb/bare\` | would change: protects it<br>${admins}<br>\`required_linear_history\`: \`false\` → \`true\`<br>${standardChecks.map((c) => `requires \`${c}\``).join('<br>')} |`,
		'| `ljharb/checksonly` | would change: requires `tests / pretest` |',
		`| \`ljharb/drifted\` | would change: ${admins}<br>requires ${pack} |`,
	], true);
	t.deepEqual(replies(requests), [body], 'a row for each public repository with discrepancies; not a matching one, an opted-out one, nor a private one');
	t.equal(summary, body, 'the run summary has the same');
	t.notOk(stdout.includes('secret'), 'never naming the private repository');
	t.deepEqual(writes(requests), [], 'changes nothing');
	const tokens = matching(requests, 'POST', /\/access_tokens$/).filter((r) => r.body?.permissions?.administration).map((r) => r.body);
	t.deepEqual(tokens.slice(1), ['bare', 'checksonly', 'drifted', 'secret'].map((name) => ({ repositories: [name], permissions: { administration: 'read' } })), 'reading each again, just before, with a token for only that repository, that can only read, a private one’s last');
	t.deepEqual(tokens[0], { permissions: { metadata: 'read', administration: 'read' } }, 'after reading them all, as the report does, with one token that can only read');
	t.deepEqual(reactions(requests), ['+eyes', '+rocket', '-501'], 'and swaps its 👀 for 🚀');
	t.end();
});

test('fleet/commands: `/dry-run fix` on the branch protection drift report says which settings are pinned, and which are unset', (t) => {
	const line = '/dry-run fix ljharb/nochecks';
	const { requests } = command(t, line, githubFor(
		{ ...fleet, nochecks: { protection: protection({ checks: null }) } },
		{ accounts: { ljharb: { text: '{ "protection": { "strict": true } }' } } },
	));
	t.deepEqual(replies(requests), [expectedReply(line, [`| \`ljharb/nochecks\` | would change: \`strict\`: unset → \`true\` (pinned)<br>${standardChecks.map((c) => `requires \`${c}\``).join('<br>')} |`], true)], 'saying so');
	t.end();
});

test('fleet/commands: `/fix` on the branch protection drift report changes each repository’s protection from what it is just before, keeping what isn’t fixed', (t) => {
	const line = '/fix ljharb/drifted ljharb/secret settings checks';
	const racing = protection({ admins: false, checks: standardChecks.filter((c) => c !== 'tests / pack').concat('mine', 'newer') });
	const { status, requests } = command(t, line, githubFor({
		...fleet,
		drifted: { protection: [drifted, racing] },
		secret: { protection: drifted, isPrivate: true },
	}));
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(replies(requests), [expectedReply(line, [`| \`ljharb/drifted\` | changed: ${admins}<br>requires ${pack} |`], false)], 'saying what it changed');
	const [put, ...others] = writes(requests);
	t.equal(put?.path, '/repos/ljharb/drifted/branches/main/protection', 'writing only the named public repository’s protection');
	t.equal(others.length, 1, 'and the named private one’s');
	/** @type {{ context: string, app_id?: number }[]} */
	const kept = [];
	t.deepEqual(put?.body.required_status_checks, { // eslint-disable-line camelcase
		strict: false,
		checks: kept.concat(
			standardChecks.filter((c) => c !== 'tests / pack').concat('mine', 'newer').map((context) => ({ context, app_id: 15368 })), // eslint-disable-line camelcase
			{ context: 'tests / pack' },
		),
	}, 'keeping the checks it had just before (even one added since the report read it), each from its app, and adding the missing one');
	t.equal(put?.body.enforce_admins, true, 'fixing its settings');
	t.equal(put?.body.required_linear_history, true, 'keeping the rest');
	const tokens = matching(requests, 'POST', /\/access_tokens$/).filter((r) => r.body?.permissions?.administration === 'write').map((r) => r.body);
	t.deepEqual(tokens, ['drifted', 'secret'].map((name) => ({ repositories: [name], permissions: { administration: 'write' } })), 'with a token that can write protection, for only that repository');
	t.end();
});

test('fleet/commands: on the branch protection drift report, a kind of discrepancy filters what `/fix` fixes', (t) => {
	const line = '/fix ljharb/* checks';
	const { requests } = command(t, line);
	t.deepEqual(replies(requests), [expectedReply(line, [
		'| `ljharb/checksonly` | changed: requires `tests / pretest` |',
		`| \`ljharb/drifted\` | changed: requires ${pack} |`,
	], false)], 'only repositories with missing checks, and only those, not an unprotected one');
	t.equal(writes(requests)[1]?.body.enforce_admins, false, 'leaving the settings as they are');

	const unprotected = '/fix ljharb/* unprotected';
	const protecting = command(t, unprotected);
	t.equal(writes(protecting.requests).length, 2, 'protecting the unprotected ones, a private one too');
	t.equal(writes(protecting.requests)[0]?.path, '/repos/ljharb/bare/branches/main/protection', 'starting with the public one');

	const named = '/fix ljharb/a ljharb/optout';
	const matches = command(t, named);
	t.deepEqual(replies(matches.requests), [expectedReply(named, ['| `ljharb/a` | nothing to fix |'], false)], 'a named repository that matches has nothing to fix; an opted-out one is never touched');
	t.deepEqual(writes(matches.requests), [], 'and nothing is written');
	t.end();
});

test('fleet/commands: on the branch protection drift report, `/fix` fails a repository it can’t fix, and carries on', (t) => {
	const line = '/fix ljharb/* settings';
	const failing = command(t, line, githubFor(fleet, { protectionWriteError: { status: 422, body: { message: 'Validation Failed' } } }));
	t.equal(failing.status, 1, 'fails the run');
	t.match(replies(failing.requests)[0], /^\| `ljharb\/drifted` \| failed: `Validation Failed` \|$/m, 'saying which failed, and why');
	t.equal(writes(failing.requests).length, 1, 'trying each write only once');

	const configured = command(t, '/fix ljharb/drifted', githubFor({ ...fleet, drifted: { protection: drifted, config: '{ "protection": { "enforce_admins": true } }' } }));
	t.match(replies(configured.requests)[0], /^\| `ljharb\/drifted` \| failed: `.*can only pin settings in the account’s defaults.*` \|$/m, 'a config error fails it, rather than fixing it against anything else');
	t.deepEqual(writes(configured.requests), [], 'without writing anything');

	const waiting = command(t, '/fix ljharb/* settings', githubFor(fleet, { installations: [{ id: 1, account: { login: 'ljharb' }, permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', workflows: 'write', issues: 'write', administration: 'read' } }] })); // eslint-disable-line camelcase
	t.match(replies(waiting.requests)[0], /⏳ Waiting on permission approval: `ljharb`/, 'an installation that hasn’t approved writing protection is waiting');
	t.deepEqual(writes(waiting.requests), [], 'and nothing is written');
	t.end();
});

test('fleet/commands: on the branch protection drift report, `/fix` writes only with the Administration permission’s write level, but tells the consensus from every repository the report reads', (t) => {
	const granted = {
		metadata: 'read',
		contents: 'write',
		pull_requests: 'write', // eslint-disable-line camelcase
		workflows: 'write',
		issues: 'write',
	};
	const linear = protection();
	const unlinear = protection({ linear: false });
	/** @type {Record<string, unknown>} */
	const owned = {
		'ljharb/a1': linear,
		'ljharb/a2': linear,
		'ljharb/a3': linear,
		'ljharb/a4': unlinear,
		'other/b1': unlinear,
		'other/b2': unlinear,
		'other/b3': unlinear,
	};
	const names = Object.keys(owned);
	/** @type {(administration: string, appPermissions?: Record<string, string>) => GitHubScenario} */
	const githubWith = (administration, appPermissions) => ({
		installations: [
			{ id: 1, account: { login: 'ljharb' }, permissions: { ...granted, administration: appPermissions ? administration : 'write' } },
			{ id: 2, account: { login: 'other' }, permissions: { ...granted, administration } },
		],
		installationRepos: {
			1: names.filter((n) => n.startsWith('ljharb/')).map((n) => installedRepo('ljharb', n.split('/')[1])),
			2: names.filter((n) => n.startsWith('other/')).map((n) => installedRepo('other', n.split('/')[1])),
		},
		repos: Object.fromEntries(names.map((n) => [n, repo()])),
		protection: owned,
		...appPermissions ? { appPermissions } : {},
	});
	/** @type {(line: string, github: GitHubScenario) => ChildResult} */
	const run = (line, github) => runScript(t, script, {
		event: { issue: report, comment: comment(line) },
		github,
		env: { INPUT_ACCOUNTS: 'ljharb other' },
	});
	const change = '`required_linear_history`: `true` → `false`';
	const rows = ['a1', 'a2', 'a3'].map((name) => `| \`ljharb/${name}\` | %s: ${change} |`);

	const dryRun = run('/dry-run fix ljharb/*', githubWith('read'));
	t.deepEqual(replies(dryRun.requests), [expectedReply('/dry-run fix ljharb/*', rows.map((row) => row.replace('%s', 'would change')), true)], 'a dry run tells the consensus from every account’s public repositories');

	const real = run('/fix ljharb/*', githubWith('read'));
	t.equal(real.status, 0, 'exits successfully');
	const [body] = replies(real.requests);
	t.equal(body.split('\n').filter((l) => l.startsWith('| `')).join('\n'), rows.map((row) => row.replace('%s', 'changed')).join('\n'), 'so does a real one, even with an installation that can only read: it changes what the dry run said it would');
	t.match(body, /⏳ Waiting on permission approval: `other`/, 'listing that installation’s account as waiting');
	t.deepEqual(writes(real.requests).map((w) => [w.path, w.body.required_linear_history]), ['a1', 'a2', 'a3'].map((name) => [`/repos/ljharb/${name}/branches/main/protection`, false]), 'writing only what it said');
	t.ok(writes(real.requests).every((w) => !('contexts' in w.body.required_status_checks)), 'naming the checks only in `checks`, never also in `contexts`');

	const other = run('/fix other/*', githubWith('read'));
	t.deepEqual(writes(other.requests), [], 'nothing of a read-only installation’s is written');

	const appless = run('/fix ljharb/*', githubWith('read', { ...granted, administration: 'read' }));
	t.deepEqual(writes(appless.requests).length, 0, 'without the App itself having it, nothing is written');
	t.match(replies(appless.requests)[0], /⚠️ Some repositories could not be read/, 'and the reply says some repositories weren’t considered');
	t.ok(appless.stdout.includes('the App itself doesn’t have permissions this needs (administration: write)'), 'and the run’s log says why');
	t.end();
});

test('fleet/commands: on the branch protection drift report, a setting filters what `/fix` fixes to only that setting', (t) => {
	const twofold = protection({ admins: false, linear: false });
	const github = githubFor({ ...fleet, twofold: { protection: twofold } });
	const linear = '`required_linear_history`: `false` → `true`';

	const dryRun = '/dry-run fix ljharb/* Enforce_Admins';
	const planned = command(t, dryRun, github);
	t.deepEqual(replies(planned.requests), [expectedReply(dryRun, [`| \`ljharb/drifted\` | would change: ${admins} |`, `| \`ljharb/twofold\` | would change: ${admins} |`], true)], 'a dry run says it would change only that setting, wherever it differs, and never protects an unprotected branch');
	t.deepEqual(writes(planned.requests), [], 'and changes nothing');

	const line = '/fix ljharb/* enforce_admins';
	const { status, requests } = command(t, line, github);
	t.equal(status, 0, 'exits successfully');
	t.deepEqual(replies(requests), [expectedReply(line, [`| \`ljharb/drifted\` | changed: ${admins} |`, `| \`ljharb/twofold\` | changed: ${admins} |`], false)], 'saying it changed only that setting');
	t.deepEqual(writes(requests).map((w) => w.path), ['drifted', 'twofold'].map((name) => `/repos/ljharb/${name}/branches/main/protection`), 'writing only those branches’ protection, not the unprotected one’s');
	t.deepEqual(writes(requests)[1]?.body, {
		required_status_checks: { // eslint-disable-line camelcase
			strict: false,
			checks: standardChecks.map((context) => ({ context, app_id: 15368 })), // eslint-disable-line camelcase
		},
		enforce_admins: true, // eslint-disable-line camelcase
		required_pull_request_reviews: null, // eslint-disable-line camelcase
		restrictions: null,
		required_linear_history: false, // eslint-disable-line camelcase
		allow_force_pushes: false, // eslint-disable-line camelcase
		allow_deletions: false, // eslint-disable-line camelcase
		block_creations: false, // eslint-disable-line camelcase
		required_conversation_resolution: false, // eslint-disable-line camelcase
		lock_branch: false, // eslint-disable-line camelcase
		allow_fork_syncing: false, // eslint-disable-line camelcase
	}, 'changing only that setting, and keeping every other, even one that differs too');
	t.equal(writes(requests)[0]?.body.required_status_checks.checks.length, standardChecks.length, 'nor adding a missing check');

	const both = command(t, '/fix ljharb/twofold required_linear_history enforce_admins', github);
	t.deepEqual(replies(both.requests), [expectedReply('/fix ljharb/twofold required_linear_history enforce_admins', [`| \`ljharb/twofold\` | changed: ${admins}<br>${linear} |`], false)], 'several settings fix each of them');

	const protecting = '/dry-run fix ljharb/* protected';
	const unprotected = command(t, protecting, github);
	t.deepEqual(replies(unprotected.requests), [expectedReply(protecting, [`| \`ljharb/bare\` | would change: protects it<br>${admins}<br>${linear}<br>${standardChecks.map((c) => `requires \`${c}\``).join('<br>')} |`], true)], '`protected` protects an unprotected branch, as `unprotected` does');
	t.end();
});

test('fleet/commands: on the branch protection drift report, a setting that only applies once reviews are required is only fixed where they are, or along with them', (t) => {
	const github = githubFor(
		{
			...fleet,
			reviewed: { protection: protection({ reviews: { required_approving_review_count: 1 } }) }, // eslint-disable-line camelcase
		},
		{ accounts: { ljharb: { text: '{ "protection": { "reviews": true, "required_approving_review_count": 2 } }' } } },
	);
	const count = '`required_approving_review_count`: `1` → `2` (pinned)';

	const alone = '/dry-run fix ljharb/* required_approving_review_count';
	t.deepEqual(replies(command(t, alone, github).requests), [expectedReply(alone, [`| \`ljharb/reviewed\` | would change: ${count} |`], true)], 'alone, only where reviews are required');

	const named = '/dry-run fix ljharb/a required_approving_review_count';
	t.deepEqual(replies(command(t, named, github).requests), [expectedReply(named, ['| `ljharb/a` | nothing to fix |'], true)], 'so a named repository that doesn’t require reviews has nothing to fix');

	const line = '/fix ljharb/a reviews required_approving_review_count';
	const { requests } = command(t, line, github);
	t.deepEqual(replies(requests), [expectedReply(line, ['| `ljharb/a` | changed: `reviews`: `false` → `true` (pinned)<br>`required_approving_review_count`: unset → `2` (pinned) |'], false)], 'along with requiring reviews, it’s fixed too');
	t.deepEqual(writes(requests)[0]?.body.required_pull_request_reviews, { // eslint-disable-line camelcase
		dismiss_stale_reviews: false, // eslint-disable-line camelcase
		require_code_owner_reviews: false, // eslint-disable-line camelcase
		require_last_push_approval: false, // eslint-disable-line camelcase
		required_approving_review_count: 2, // eslint-disable-line camelcase
	}, 'requiring reviews, with that many');
	t.equal(writes(requests)[0]?.body.enforce_admins, true, 'and keeping the rest');
	t.end();
});

test('fleet/commands: on the branch protection drift report, a review setting alone isn’t fixed where the report turns reviews off', (t) => {
	const github = githubFor(
		{
			...fleet,
			reviewed: { protection: protection({ reviews: { dismiss_stale_reviews: false } }) }, // eslint-disable-line camelcase
		},
		{ accounts: { ljharb: { text: '{ "protection": { "reviews": false, "dismiss_stale_reviews": true } }' } } },
	);

	const named = '/dry-run fix ljharb/reviewed dismiss_stale_reviews';
	t.deepEqual(replies(command(t, named, github).requests), [expectedReply(named, ['| `ljharb/reviewed` | nothing to fix |'], true)], 'named, it has nothing to fix');

	const all = '/dry-run fix ljharb/reviewed settings';
	t.deepEqual(replies(command(t, all, github).requests), [expectedReply(all, ['| `ljharb/reviewed` | would change: `reviews`: `true` → `false` (pinned) |'], true)], 'since fixing every setting only turns reviews off');
	t.end();
});

// two people who can push, and a bot, which doesn't count
const maintainers = [
	{ login: 'alice', type: 'User', permissions: { admin: true, push: true } },
	{ login: 'bob', type: 'User', permissions: { push: true } },
	{ login: 'renovate[bot]', type: 'Bot', permissions: { push: true } },
];
const forcing = { ...protection(), allow_force_pushes: { enabled: true } }; // eslint-disable-line camelcase

/** @type {GitHubScenario} */
const several = githubFor(
	{
		...fleet,
		shared: { protection: protection({ admins: false }) },
		forcing: { protection: forcing },
		solo: { protection: protection({ admins: false }) },
		flaky: { protection: protection({ admins: false }) },
		secret: { protection: protection({ admins: false }), isPrivate: true },
	},
	{
		collaborators: {
			'ljharb/shared': maintainers,
			'ljharb/forcing': maintainers,
			'ljharb/solo': maintainers.slice(0, 1).concat(maintainers.slice(2)),
			'ljharb/flaky': { status: 403, body: { message: 'Resource not accessible by integration' } },
			'ljharb/secret': maintainers,
		},
	},
);

test('fleet/commands: on the branch protection drift report, `/fix` never changes enforcing admins, nor force pushes, on a repository with several maintainers, whatever the filters', (t) => {
	['enforce_admins', 'allow_force_pushes', 'settings', 'enforce_admins allow_force_pushes'].forEach((kinds) => {
		const line = `/fix ljharb/shared ljharb/forcing ljharb/flaky ${kinds}`;
		const { status, requests } = command(t, line, several);
		t.equal(status, 0, `${kinds}: exits successfully`);
		t.deepEqual(replies(requests), [expectedReply(line, ['shared', 'forcing', 'flaky'].sort().map((name) => `| \`ljharb/${name}\` | nothing to fix |`), false)], `${kinds}: nothing to fix, whether it has several maintainers, or that couldn’t be read`);
		t.deepEqual(writes(requests), [], `${kinds}: and nothing is written`);
	});

	const line = '/fix ljharb/* settings';
	const { requests } = command(t, line, several);
	t.deepEqual(replies(requests), [expectedReply(line, [`| \`ljharb/drifted\` | changed: ${admins} |`, `| \`ljharb/solo\` | changed: ${admins} |`], false)], 'one person and a bot are one maintainer, so its settings are fixed as ever; the rest aren’t selected at all');
	t.deepEqual(writes(requests).map((w) => w.path), ['drifted', 'solo'].map((name) => `/repos/ljharb/${name}/branches/main/protection`), 'writing neither those with several maintainers, nor the private one that has several too');
	t.end();
});

test('fleet/commands: on the branch protection drift report, `/fix` keeps enforcing admins, and blocking force pushes, on a repository with several maintainers, against the consensus', (t) => {
	const lax = { ...protection({ admins: false }), allow_force_pushes: { enabled: true } }; // eslint-disable-line camelcase
	/** @type {(collaborators: unknown[]) => GitHubScenario} */
	const githubWith = (collaborators) => githubFor(
		{
			a: { protection: lax },
			b: { protection: lax },
			c: { protection: lax },
			keeper: { protection: protection({ linear: false }) },
		},
		{ collaborators: { 'ljharb/keeper': collaborators } },
	);
	const line = '/fix ljharb/keeper';
	const linear = '`required_linear_history`: `false` → `true`';

	const kept = command(t, line, githubWith(maintainers));
	t.deepEqual(replies(kept.requests), [expectedReply(line, [`| \`ljharb/keeper\` | changed: ${linear} |`], false)], 'with several maintainers, it fixes only the rest');
	t.equal(writes(kept.requests)[0]?.body.enforce_admins, true, 'keeping admins enforced');
	t.equal(writes(kept.requests)[0]?.body.allow_force_pushes, false, 'and force pushes blocked');

	const single = command(t, line, githubWith(maintainers.slice(1)));
	t.deepEqual(replies(single.requests), [expectedReply(line, [`| \`ljharb/keeper\` | changed: \`enforce_admins\`: \`true\` → \`false\`<br>${linear}<br>\`allow_force_pushes\`: \`false\` → \`true\` |`], false)], 'with one, it’s fixed to the consensus as ever');
	t.end();
});

test('fleet/commands: on the branch protection drift report, `/fix` changes what’s pinned on a repository with several maintainers', (t) => {
	const line = '/fix ljharb/shared enforce_admins';
	const { requests } = command(t, line, { ...several, accounts: { ljharb: { text: '{ "protection": { "enforce_admins": true } }' } } });
	t.deepEqual(replies(requests), [expectedReply(line, ['| `ljharb/shared` | changed: `enforce_admins`: `false` → `true` (pinned) |'], false)], 'as it would anywhere else');
	t.equal(writes(requests)[0]?.body.enforce_admins, true, 'writing it');
	t.end();
});

/**
 * What `/fix` writes protecting a branch: the standard checks, linear history (the consensus), and `enforce_admins` and `allow_force_pushes` as given, everything else off.
 * @type {(enforceAdmins: boolean, allowForcePushes: boolean) => Record<string, unknown>}
 */
function protectedBody(enforceAdmins, allowForcePushes) {
	return {
		required_status_checks: { strict: false, checks: standardChecks.map((context) => ({ context })) }, // eslint-disable-line camelcase
		enforce_admins: enforceAdmins, // eslint-disable-line camelcase
		required_pull_request_reviews: null, // eslint-disable-line camelcase
		restrictions: null,
		required_linear_history: true, // eslint-disable-line camelcase
		allow_force_pushes: allowForcePushes, // eslint-disable-line camelcase
		allow_deletions: false, // eslint-disable-line camelcase
		block_creations: false, // eslint-disable-line camelcase
		required_conversation_resolution: false, // eslint-disable-line camelcase
		lock_branch: false, // eslint-disable-line camelcase
		allow_fork_syncing: false, // eslint-disable-line camelcase
	};
}

test('fleet/commands: on the branch protection drift report, `/fix` protecting a branch on a repository with several maintainers enforces admins, and blocks force pushes, against the consensus', (t) => {
	const lax = { ...protection({ admins: false }), allow_force_pushes: { enabled: true } }; // eslint-disable-line camelcase
	/** @type {GitHubScenario} */
	const github = githubFor(
		{
			a: { protection: lax },
			b: { protection: lax },
			c: { protection: lax },
			fresh: { protection: null },
			flaky: { protection: null },
			alone: { protection: null },
			shared: { protection: { ...lax, required_linear_history: { enabled: false } } }, // eslint-disable-line camelcase
		},
		{
			collaborators: {
				'ljharb/fresh': maintainers,
				'ljharb/flaky': { status: 403, body: { message: 'Resource not accessible by integration' } },
				'ljharb/alone': maintainers.slice(1),
				'ljharb/shared': maintainers,
			},
		},
	);
	const checks = standardChecks.map((c) => `requires \`${c}\``).join('<br>');
	const linear = '`required_linear_history`: `false` → `true`';
	const safe = `protects it<br>${admins}<br>${linear}<br>${checks}`;
	const consensus = `protects it<br>${linear}<br>\`allow_force_pushes\`: \`false\` → \`true\`<br>${checks}`;
	const rows = [
		`| \`ljharb/alone\` | changed: ${consensus} |`,
		`| \`ljharb/flaky\` | changed: ${safe} |`,
		`| \`ljharb/fresh\` | changed: ${safe} |`,
		`| \`ljharb/shared\` | changed: ${linear} |`,
	];

	const dryRun = '/dry-run fix ljharb/*';
	const planned = command(t, dryRun, github);
	t.deepEqual(replies(planned.requests), [expectedReply(dryRun, rows.map((row) => row.replace('| changed: ', '| would change: ')), true)], 'a dry run says it would protect each, enforcing admins only where there are several maintainers, or might be');
	t.deepEqual(writes(planned.requests), [], 'and writes nothing');

	const line = '/fix ljharb/*';
	const { requests } = command(t, line, github);
	t.deepEqual(replies(requests), [expectedReply(line, rows, false)], 'with several maintainers, or not knowing, protecting it enforces admins, and blocks force pushes; with one, it’s the consensus as ever');
	const bodies = Object.fromEntries(writes(requests).map((w) => [w.path.split('/')[3], w.body]));
	t.deepEqual(bodies.fresh, protectedBody(true, false), 'with several maintainers, it writes exactly enforcing admins, and blocking force pushes, with the rest of the consensus');
	t.deepEqual(bodies.flaky, protectedBody(true, false), 'as it does when they couldn’t be read');
	t.deepEqual(bodies.alone, protectedBody(false, true), 'with one, it writes the consensus');
	t.equal(bodies.shared?.enforce_admins, false, 'while protection a repository with several maintainers already has keeps admins as they are');
	t.equal(bodies.shared?.allow_force_pushes, true, 'and force pushes too');

	const pinned = command(t, '/fix ljharb/fresh', { ...github, accounts: { ljharb: { text: '{ "protection": { "enforce_admins": false } }' } } });
	t.deepEqual(replies(pinned.requests), [expectedReply('/fix ljharb/fresh', [`| \`ljharb/fresh\` | changed: protects it<br>${linear}<br>${checks} |`], false)], 'a pin wins over enforcing admins');
	t.deepEqual(writes(pinned.requests)[0]?.body, protectedBody(false, false), 'writing what’s pinned, and blocking force pushes, which isn’t');

	const strict = githubFor(
		{
			a: { protection: protection() },
			b: { protection: protection() },
			c: { protection: protection() },
			fresh: { protection: null },
		},
		{
			collaborators: { 'ljharb/fresh': maintainers },
			accounts: { ljharb: { text: '{ "protection": { "allow_force_pushes": true } }' } },
		},
	);
	const pinnedForce = command(t, '/fix ljharb/fresh', strict);
	t.deepEqual(replies(pinnedForce.requests), [expectedReply('/fix ljharb/fresh', [`| \`ljharb/fresh\` | changed: protects it<br>${admins}<br>${linear}<br>\`allow_force_pushes\`: \`false\` → \`true\` (pinned)<br>${checks} |`], false)], 'as it does over blocking force pushes, against the consensus too');
	t.deepEqual(writes(pinnedForce.requests)[0]?.body, protectedBody(true, true), 'writing what’s pinned, and enforcing admins, which isn’t');
	t.end();
});

test('fleet/commands: on the branch protection drift report, `/fix` treats an organization’s repositories as having unknown maintainers until it approves Members (read)', (t) => {
	const reading = {
		contents: 'read',
		metadata: 'read',
		administration: 'write',
	};
	/** @type {(members: Record<string, string>) => GitHubScenario} */
	const githubWith = (members) => githubFor(
		{
			a: { protection: protection() },
			b: { protection: protection() },
			c: { protection: protection() },
			solo: { protection: protection({ admins: false }) },
		},
		{
			installations: [{ id: 1, account: { login: 'ljharb', type: 'Organization' }, permissions: { ...reading, ...members } }],
			appPermissions: { ...reading, members: 'read' },
			collaborators: { 'ljharb/solo': maintainers.slice(1) },
			orgOwners: { ljharb: [{ login: 'bob', type: 'User' }] },
		},
	);
	const line = '/fix ljharb/solo';

	const waiting = command(t, line, githubWith({}));
	t.equal(waiting.status, 0, 'exits successfully');
	t.deepEqual(replies(waiting.requests), [expectedReply(line, ['| `ljharb/solo` | nothing to fix |'], false)], 'it never changes enforcing admins on a protected branch there');
	t.deepEqual(writes(waiting.requests), [], 'and writes nothing');
	t.deepEqual(matching(waiting.requests, 'GET', /^\/orgs\//), [], 'without reading its owners');

	const approved = command(t, line, githubWith({ members: 'read' }));
	t.deepEqual(replies(approved.requests), [expectedReply(line, [`| \`ljharb/solo\` | changed: ${admins} |`], false)], 'once approved, an owner who’s also its only collaborator is one maintainer, so it’s fixed to the consensus as ever');
	t.equal(matching(approved.requests, 'GET', /^\/orgs\/ljharb\/members\?role=admin/).length, 1, 'reading its owners once');
	t.equal(matching(approved.requests, 'GET', /^\/orgs\/ljharb\/members\?per_page/).length, 1, 'and its members');
	t.end();
});
