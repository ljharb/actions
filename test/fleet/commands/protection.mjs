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

const drifted = protection({ admins: false, checks: standardChecks.slice(0, -1).concat('mine') });

/** @type {Record<string, { protection: unknown, isPrivate?: boolean, config?: string }>} */
const fleet = {
	a: { protection: protection() },
	b: { protection: protection() },
	c: { protection: protection() },
	drifted: { protection: drifted },
	bare: { protection: null },
	checksonly: { protection: protection({ checks: standardChecks.slice(1) }) },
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
		['/fix ljharb/* other frob_nicate', 'Unknown filters: `other`, `frob_nicate`. Each filter of `/fix` here is a repository (`owner/name`), an account (`owner/*`), or a kind of discrepancy (`unprotected`, `settings`, or `checks`). An account is written with `/*`: `other/*`.'],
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
	const racing = protection({ admins: false, checks: standardChecks.slice(0, -1).concat('mine', 'newer') });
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
			standardChecks.slice(0, -1).concat('mine', 'newer').map((context) => ({ context, app_id: 15368 })), // eslint-disable-line camelcase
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
