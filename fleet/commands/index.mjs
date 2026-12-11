import { readFileSync } from 'fs';

import * as core from '@actions/core';

import { checkSafely } from '../drift/check.mjs';
import { marker as workflowMarker } from '../drift/marker.mjs';
import {
	appAuth,
	appOctokit,
	botLogin,
	discover,
	failureMessage,
	isSkippedAccount,
	parseAccounts,
} from '../lib/app.mjs';
import { accountLogin, awaitingApproval } from '../lib/installations.mjs';
import { isReportAuthor, issueOctokit, legacyAuthor } from '../lib/issues.mjs';
import { code, split } from '../lib/markdown.mjs';
import { finishQueued, messageOf } from '../lib/merge.mjs';
import { fixProtectionRepo, protectionCandidates } from '../protection/apply.mjs';
import { permissions as protectionPermissions } from '../protection/check.mjs';
import { marker as protectionMarker } from '../protection/marker.mjs';
import { fixReadmeRepo } from '../readme/apply.mjs';
import { checkReadmeSafely } from '../readme/check.mjs';
import { marker as readmeMarker } from '../readme/marker.mjs';
import { coveredStates } from '../readme/npm.mjs';
import { isCategory as isReadmeCategory } from '../readme/readme.mjs';
import { fixRepo } from './apply.mjs';
import { runMerge } from './merge.mjs';
import {
	hideEarlierReplies,
	hideResolved as hideResolvedComments,
	replyMarker,
	unmarked,
} from './replies.mjs';
import { inScope, selectKinds } from './select.mjs';
import {
	isWorkflowCategory,
	legend,
	parseCommand,
	quote,
	reportKinds,
	reports,
} from './syntax.mjs';

/** @import { Octokit, RepoState } from '../lib/app.mjs' */
/** @import { Result } from '../drift/check.mjs' */
/** @import { Category } from '../drift/fix.mjs' */
/** @import { Filters, Report } from './syntax.mjs' */
/** @import { Candidate, Context } from './apply.mjs' */
/** @import { Category as ReadmeCategory } from '../readme/readme.mjs' */
/** @import { Result as ReadmeResult } from '../readme/check.mjs' */
/** @import { Unit } from '../lib/markdown.mjs' */
/** @import { Run } from './replies.mjs' */

const maxBodyLength = 60e3; // GitHub's limit for a comment is 65536 characters
const maxSummaryBytes = 100e4; // GitHub's limit for a run summary is 1 MiB

const {
	GITHUB_SERVER_URL = 'https://github.com',
	GITHUB_REPOSITORY = '',
	GITHUB_RUN_ID,
	GITHUB_EVENT_PATH = '',
} = process.env;
const runURL = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;

// how each report's issue is marked, as its report writes it
/** @type {Record<Report, string>} */
const markers = {
	workflows: workflowMarker,
	readme: readmeMarker,
	protection: protectionMarker,
};

/**
 * Which report `issue`'s body is marked as, if any.
 * @type {(issue: Record<string, any> | undefined) => Report | null}
 */
function markedAs(issue) {
	const body = typeof issue?.body === 'string' ? issue.body : '';
	return reportKinds.find((kind) => body.includes(markers[kind])) ?? null;
}

/** @type {(names: string[], category: Category) => { name: string, category: Category }[]} */
function categorized(names, category) {
	return names.map((name) => ({ name, category }));
}

/**
 * Which of a repository's discrepancies the filters keep, as the file names to pass to `planFixes` (`undefined` limits nothing, and an empty set means none matched); `null` when the repository isn't kept at all.
 * As `selectKinds` does, a repository with no matching discrepancies is only kept when it's named.
 * @type {(state: RepoState, result: Result | null, filters: Filters) => Set<string> | undefined | null}
 */
function select(state, result, filters) {
	if (!inScope(state, filters)) {
		return null;
	}
	const {
		repositories,
		files,
		categories,
	} = filters;
	if (files.size === 0 && categories.size === 0) {
		return result || repositories.size > 0 ? undefined : null;
	}
	const entries = categorized(result?.missing ?? [], 'missing').concat(
		categorized(result?.unexpected ?? [], 'unexpected'),
		categorized((result?.drifted ?? []).map(({ name }) => name), 'drifted'),
	);
	// file names are case-sensitive, but the filters aren't
	const names = entries
		.filter(({ name, category }) => (files.size === 0 || files.has(name.toLowerCase())) && (categories.size === 0 || categories.has(category)))
		.map(({ name }) => name);
	return names.length > 0 || repositories.size > 0 ? new Set(names) : null;
}

/** @type {(state: RepoState, fix: () => Promise<string>) => Promise<{ outcome: string, failed: boolean }>} */
async function attempt(state, fix) {
	try {
		return {
			outcome: await fix(),
			failed: false,
		};
	} catch (error) {
		/*
		 * a private repository's error can quote its files, branches, or git output, and the run's log is as public as the reply;
		 * even counting it, or failing the run over it, would confirm that a private repository matched, so it's only seen in that repository (eg, in its PR)
		 */
		if (state.private) {
			return { outcome: '', failed: false };
		}
		const text = messageOf(error);
		core.warning(`${state.repository}: ${text}`);
		return { outcome: `failed: ${code(text)}`, failed: true };
	}
}

/** @type {(n: number, one: string, many: string) => string} */
function plural(n, one, many) {
	return n === 1 ? one : many;
}

/**
 * The same whether or not any private repository exists or matched, so that it says nothing about them.
 * @type {(dryRun: boolean) => string}
 */
function privateNote(dryRun) {
	return `Private repositories matching these filters, if any, ${dryRun ? 'would also be' : 'were also'} processed; nothing about them is shown here.`;
}

/**
 * The reply, as the comments it takes: every row, and every collapsed section below the table (`details`), is in one of them, whole, unless it's too long for any comment on its own.
 * It starts by quoting the command, and saying `what` it did (eg, that it was a dry run).
 * Each starts with the command’s marker (see `replyMarker`), so that a later reply to the same command can hide it, and that says which comment (`answers`, its ID) it answers.
 * @type {(options: {
 *   command: Run,
 *   answers: number,
 *   what: string,
 *   rows: string[],
 *   details?: string[],
 *   failures: number,
 *   waiting: string[],
 * }) => string[]}
 */
function replyBodies({
	command,
	answers,
	what,
	rows,
	details = [],
	failures,
	waiting,
}) {
	const { line, dryRun } = command;
	const prefix = `${replyMarker(command, answers)}\n`;
	const table = { open: '| Repository | Outcome |\n| --- | --- |', close: '' };
	/** @type {(string | Unit)[]} */
	const intro = [
		`${quote(line)} (${what}; see [the run](${runURL})):`,
		'',
	];
	const parts = split(
		intro.concat(
			rows.length > 0
				? [{ text: table.open, group: table }].concat(rows.map((text) => ({ text, group: table })))
				: ['No repository matches those filters.'],
			details.flatMap((text) => ['', text]),
			failures > 0
				? ['', `⚠️ Some repositories could not be read, so they were not considered; see [the run](${runURL}).`]
				: [],
			waiting.length > 0
				? ['', `⏳ Waiting on permission approval: ${waiting.map(code).join(', ')}; until each of these accounts approves the App’s permissions, its repositories are not considered.`]
				: [],
			// last, so it's at the very end of the last comment
			'',
			privateNote(dryRun),
		),
		maxBodyLength,
		prefix,
	);
	// every part but the first already starts with it
	return [`${prefix}${parts[0]}`].concat(parts.slice(1));
}

/**
 * Every repository the App is installed on, in an allowed account, that the `committer` input maintains (see `maintainedBy` in `../lib/app.mjs`), where one whose check failed has that failure as its `stateError`; how many installations couldn't be read; and the logins of the accounts whose installation is waiting on them to approve the App's permissions, or those a command `needs` (see `discover`).
 * @type {(auth: Context['auth'], needs?: Record<string, string>) => Promise<{ states: RepoState[], unread: number, waiting: string[] }>}
 */
async function installed(auth, needs = {}) {
	const accounts = parseAccounts(core.getInput('accounts'), process.env.GITHUB_REPOSITORY_OWNER || '');
	// without source accounts, only repositories the App is installed on are discovered: it can't change any other
	const {
		states,
		failures,
		waiting,
	} = await discover(auth, accounts, { needs, committer: core.getInput('committer') });
	failures.forEach(({ scope, message }) => {
		core.warning(`${scope}: ${message}`);
	});
	// an installation on an account that isn't allowed is left out on purpose, so it's only in the log
	return {
		states,
		unread: failures.filter((f) => !isSkippedAccount(f)).length,
		waiting,
	};
}

/**
 * Fixes each candidate (or, in a dry run, says how it would), one at a time: the rows of the reply, about the public ones, and how many public ones failed.
 * @type {<C extends { state: RepoState }>(candidates: C[], fix: (candidate: C) => Promise<string>) => Promise<{ rows: string[], failed: number }>}
 */
async function fixEach(candidates, fix) {
	/** @type {string[]} */
	const rows = [];
	let failed = 0;
	// one at a time, to stay clear of secondary rate limits; private repositories last, so that where one falls among the public ones' log lines, or how long one takes, says nothing about it
	await candidates.filter((c) => !c.state.private).concat(candidates.filter((c) => c.state.private)).reduce(
		async (previous, candidate) => {
			await previous;
			const { outcome, failed: didFail } = await attempt(candidate.state, () => fix(candidate));
			failed += Number(didFail);
			if (!candidate.state.private) {
				rows.push(`| ${code(candidate.state.repository)} | ${outcome} |`);
			}
		},
		Promise.resolve(),
	);
	return { rows, failed };
}

/**
 * Which of a repository's README discrepancies the filters keep (see `selectKinds`).
 * @type {(state: RepoState, result: ReadmeResult | null, filters: Filters) => Set<ReadmeCategory> | undefined | null}
 */
function selectReadme(state, result, filters) {
	return selectKinds(state, result ? result.drifted : null, filters, isReadmeCategory);
}

/** @type {(context: Context, command: Run, answers: number) => Promise<{ bodies: string[], failed: number }>} */
async function runReadme(context, command, answers) {
	const {
		states,
		unread,
		waiting,
	} = await installed(context.auth);
	// only the repositories the App is installed on: it can't change any other
	const candidates = (await coveredStates(states.filter((s) => !s.external))).flatMap((state) => {
		const result = checkReadmeSafely(state);
		const categories = selectReadme(state, result, command.filters);
		return categories === null ? [] : [{ state, categories }];
	});
	const { rows, failed } = await fixEach(candidates, (candidate) => fixReadmeRepo(
		{
			auth: context.auth,
			identities: context.identities,
			dryRun: context.dryRun,
			link: context.link,
		},
		candidate,
	));
	return {
		bodies: replyBodies({
			command,
			answers,
			what: context.dryRun
				? 'a dry run, so nothing was changed'
				: `from each repository’s \`${reports.readme.fixBranch}\` branch`,
			rows,
			failures: unread,
			waiting,
		}),
		failed,
	};
}

/**
 * Of the installations `states` are in, the ids of those that have approved `wanted` (see `awaitingApproval`); how many can't, since the App itself lacks it; and the logins of the accounts whose installation is waiting on them to approve it.
 * @type {(auth: Context['auth'], states: RepoState[], wanted: Record<string, string>) => Promise<{ ids: Set<number>, unread: number, waiting: string[] }>}
 */
async function approving(auth, states, wanted) {
	const app = await appOctokit(auth);
	const ids = new Set(states.map((s) => s.installationId));
	const installations = (await app.paginate('GET /app/installations', { per_page: 100 })).filter((i) => ids.has(i.id)); // eslint-disable-line camelcase
	const {
		ready,
		waiting,
		failures,
	} = await awaitingApproval(app, installations, wanted);
	failures.forEach(({ scope, message }) => {
		core.warning(`${scope}: ${message}`);
	});
	return {
		ids: new Set(ready.map((i) => i.id)),
		unread: failures.length,
		waiting: waiting.map(accountLogin),
	};
}

/** @type {(context: Context, command: Run, answers: number) => Promise<{ bodies: string[], failed: number }>} */
async function runProtection(context, command, answers) {
	// the fleet's consensus is the report's, so it's read from the same repositories, with the same permissions, as the report reads them
	const read = await installed(context.auth, protectionPermissions);
	const all = await protectionCandidates(context.auth, read.states, command.filters);
	// but writing protection takes the Administration permission's write level, which an installation may not have approved, though it reads with it: its repositories still count towards the consensus, but aren't fixed
	const writable = context.dryRun ? null : await approving(context.auth, read.states, { administration: 'write' });
	const candidates = writable ? all.filter(({ state }) => writable.ids.has(state.installationId)) : all;
	const unread = read.unread + (writable?.unread ?? 0);
	const waiting = read.waiting.concat(writable?.waiting ?? []);
	const { rows, failed } = await fixEach(candidates, (candidate) => fixProtectionRepo({ auth: context.auth, dryRun: context.dryRun }, candidate));
	return {
		bodies: replyBodies({
			command,
			answers,
			what: context.dryRun
				? 'a dry run, so nothing was changed'
				: 'to each repository’s default branch’s protection, through GitHub’s API',
			rows,
			failures: unread,
			waiting,
		}),
		failed,
	};
}

/** @type {(context: Context, command: Run, answers: number) => Promise<{ bodies: string[], failed: number }>} */
async function run(context, command, answers) {
	const {
		states,
		unread,
		waiting,
	} = await installed(context.auth);

	const checked = states.filter((s) => s.stateError || (!s.archived && s.config.workflows !== false));
	/** @type {Candidate[]} */
	const candidates = (await Promise.all(checked.map(async (state) => {
		const result = await checkSafely(state);
		const files = select(state, result, command.filters);
		return files === null ? [] : [
			{
				state,
				result,
				files,
			},
		];
	}))).flat();

	const { rows, failed } = await fixEach(candidates, (candidate) => fixRepo(context, candidate));

	return {
		bodies: replyBodies({
			command,
			answers,
			what: context.dryRun
				? 'a dry run, so nothing was changed'
				: `from each repository’s \`${reports.workflows.fixBranch}\` branch`,
			rows,
			failures: unread,
			waiting,
		}),
		failed,
	};
}

/**
 * Where the parts of the reply that a run summary has no room for are: each in its comment, if it was posted.
 * The reply isn't in the log, which never mentions anything a command names (which could be a private repository).
 * @type {(first: number, bodies: string[], posted: string[]) => string}
 */
function elsewhere(first, bodies, posted) {
	const links = posted.slice(first).map((url, i) => `[${first + i + 1}](${url})`);
	const unposted = bodies.length - first - links.length;
	return [
		`The rest of the reply (from part ${first + 1} of ${bodies.length}) doesn’t fit in this run summary (GitHub’s limit for one is 1 MiB)`,
		links.length > 0 ? `; it’s in its comments on the issue: ${links.join(', ')}` : '',
		unposted > 0 ? `${links.length > 0 ? ', but' : ', and'} ${unposted} of its parts could not be posted (this job’s log has the error): run the command again to see them` : '',
		'.',
	].join('');
}

/**
 * The run summary: each comment of the reply in it, as it is in the reply, while there's room for it; then where the rest are.
 * @type {(bodies: string[], posted: string[]) => string}
 */
function summaryOf(bodies, posted) {
	const separator = '\n\n---\n\n';
	// room for saying where the rest are, however many there are
	let room = maxSummaryBytes - Buffer.byteLength(elsewhere(0, bodies, posted)) - Buffer.byteLength(separator);
	// the first that doesn't fit, and every one after it, are left to their comments
	const fits = bodies.findIndex((body) => {
		room -= Buffer.byteLength(body) + Buffer.byteLength(separator);
		return room < 0;
	});
	const shown = fits === -1 ? bodies : bodies.slice(0, fits);
	return [...shown, ...fits === -1 ? [] : [elsewhere(fits, bodies, posted)]].join(separator);
}

/**
 * Which report `issue` is (the workflow drift report, the README drift report, or the branch protection drift report), if it's one: marked as it, and opened by the App's bot, or by GitHub Actions' bot before the App wrote the report (which the App adopted).
 * Only the App's bot needs looking up, so only an issue by anyone else costs a request.
 * @type {(issue: Record<string, any> | undefined, auth: ReturnType<typeof appAuth>) => Promise<Report | null>}
 */
async function reportOf(issue, auth) {
	const login = issue?.user?.login;
	const kind = markedAs(issue);
	if (issue?.pull_request || !kind || typeof login !== 'string') {
		return null;
	}
	return login.toLowerCase() === legacyAuthor || isReportAuthor(login, await botLogin(auth)) ? kind : null;
}

/**
 * Why a comment is ignored before the App's key is even needed, if it is.
 * The workflow already skips bots' comments; checking here too keeps the App's own replies from ever being read as commands, however it's run.
 * @type {(issue: Record<string, any> | undefined, comment: Record<string, any> | undefined) => string | null}
 */
function skipReason(issue, comment) {
	if (comment?.user?.type === 'Bot') {
		return 'a bot’s comment';
	}
	if (issue?.pull_request || !markedAs(issue)) {
		return 'not a comment on a fleet report';
	}
	return null;
}

/**
 * Whether the commenter may run commands: if so, the command gets a 👀 reaction, whose id this returns; if not, a reply saying why, and `null`.
 * @type {(options: { octokit: Octokit, owner: string, repo: string, comment: Record<string, any>, reply: (bodies: string[]) => Promise<void> }) => Promise<number | null>}
 */
async function authorize({
	octokit,
	owner,
	repo,
	comment,
	reply,
}) {
	// `author_association` says nothing about permissions on this repository, so ask
	const { data: { permission } } = await octokit.rest.repos.getCollaboratorPermissionLevel({
		owner,
		repo,
		username: comment.user.login,
	});
	if (permission !== 'admin' && permission !== 'write') {
		await reply(['Only people with write access to this repository can run fleet commands, so nothing was done.']);
		core.info(`the commenter’s permission is \`${permission}\`; nothing done`);
		return null;
	}
	const { data: { id } } = await octokit.rest.reactions.createForIssueComment({
		owner,
		repo,
		comment_id: comment.id, // eslint-disable-line camelcase
		content: 'eyes',
	});
	return id;
}

/**
 * Swaps the command's 👀 for how it went. GitHub has no ✅ or ❌ reaction, so it's 🚀 or 😕.
 * Only ever a best effort: a 👀 someone already removed is fine, and a failure to react never hides how the command itself went.
 * @type {(options: { octokit: Octokit, owner: string, repo: string, comment: Record<string, any>, eyes: number, ok: boolean }) => Promise<void>}
 */
async function finish({
	octokit,
	owner,
	repo,
	comment,
	eyes,
	ok,
}) {
	try {
		await octokit.rest.reactions.deleteForIssueComment({
			owner,
			repo,
			comment_id: comment.id, // eslint-disable-line camelcase
			reaction_id: eyes, // eslint-disable-line camelcase
		}).catch((error) => {
			if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404) {
				throw error;
			}
		});
		await octokit.rest.reactions.createForIssueComment({
			owner,
			repo,
			comment_id: comment.id, // eslint-disable-line camelcase
			content: ok ? 'rocket' : 'confused',
		});
	} catch (error) {
		core.warning(`could not mark the command as ${ok ? 'done' : 'failed'}: ${failureMessage(error)}`);
	}
}

/** @typedef {{ auth: ReturnType<typeof appAuth>, comment: Record<string, any>, issueNumber: number, reply: (bodies: string[], posted?: string[]) => Promise<void>, hideEarlier: (command: Run, answered: boolean) => Promise<void>, hideResolved: (repositories: string[]) => Promise<void>, finishOther: (commentId: number, ok: boolean) => Promise<void>, progress: { queued: boolean }, report: Report }} PerformOptions */

/**
 * Runs `/merge` (or `/dry-run merge`): the parts of its reply, whether it went as asked, and the public repositories it merged the App's last open PR in (`resolved`).
 * @type {(options: PerformOptions, command: Extract<ReturnType<typeof parseCommand>, { type: 'merge' }>) => Promise<{ bodies: string[], ok: boolean, resolved: string[] }>}
 */
async function merge(
	{
		auth,
		comment,
		issueNumber,
		finishOther,
		progress,
		report,
	},
	command,
) {
	const { dryRun, filters } = command;
	const {
		states,
		unread,
		waiting,
	} = await installed(auth);
	const { mergeBranches } = reports[report];
	/** @type {string[]} */
	const resolved = [];
	const {
		rows,
		details,
		ok,
	} = await runMerge(
		{
			auth,
			dryRun,
			commentId: comment.id,
			issueNumber,
			finishOther,
			progress,
			resolved,
			branches: mergeBranches,
		},
		// every repository, as for the workflow report: a PR from its own branches can still be merged where the report no longer covers the repository (eg, once it's opted out)
		states,
		filters,
	);
	return {
		bodies: replyBodies({
			command,
			answers: comment.id,
			what: dryRun
				? 'a dry run, so nothing was changed or queued'
				: `from each repository’s ${mergeBranches.map((b) => `\`${b}\``).join(' and ')} PRs by the App’s bot`,
			rows,
			details,
			failures: unread,
			waiting,
		}),
		ok,
		resolved,
	};
}

/**
 * Runs an allowed command, replying with what happened; whether it succeeded (it's valid, and nothing public failed). Whether it's still waiting on queued PRs is in `options.progress`.
 * @type {(options: PerformOptions & { command: Exclude<ReturnType<typeof parseCommand>, { type: 'none' }> }) => Promise<boolean>}
 */
async function perform(options) {
	const {
		command,
		comment,
		reply,
		hideEarlier,
		hideResolved,
		report,
	} = options;
	if (command.type === 'error') {
		await reply(split(
			[
				`${command.message} Nothing was done.`,
				'',
				legend({ report }),
			],
			maxBodyLength,
		));
		core.info('not a valid command; replied with how to use them');
		return false;
	}

	/** @type {{ bodies: string[], ok: boolean, resolved?: string[] }} */
	let result;
	if (command.type === 'merge') {
		result = await merge(options, command);
	} else {
		const runners = {
			workflows: run,
			readme: runReadme,
			protection: runProtection,
		};
		const { bodies, failed } = await runners[report](
			{
				auth: options.auth,
				identities: new Map(),
				dryRun: command.dryRun,
				categories: new Set(Array.from(command.filters.categories).filter(isWorkflowCategory)),
				link: comment.html_url,
			},
			command,
			comment.id,
		);
		if (failed > 0) {
			core.setFailed(`${failed} ${plural(failed, 'repository', 'repositories')} could not be fixed`);
		}
		result = { bodies, ok: failed === 0 };
	}
	/** @type {string[]} */
	const posted = [];
	try {
		await reply(result.bodies, posted);
	} finally {
		// even when replying fails, so the outcome is still in the run
		await core.summary.addRaw(summaryOf(result.bodies.map(unmarked), posted)).write();
	}
	// only once the whole reply is posted, so that what it replaces is never hidden while any of it is missing; and the command too, unless it queued a PR, which leaves it unfinished until the merge queue resolves it
	await hideEarlier(command, !options.progress.queued);
	// what's only about a repository whose last open PR of the App's it merged is resolved, but its own reply, which says so
	await hideResolved(result.resolved ?? []);
	return result.ok;
}

async function main() {
	const { issue, comment } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
	const skip = skipReason(issue, comment);
	if (skip) {
		core.info(`${skip}; nothing to do`);
		return;
	}
	const auth = appAuth(core.getInput('app-id', { required: true }), core.getInput('private-key', { required: true }));
	const report = await reportOf(issue, auth);
	if (!report) {
		core.info('not a comment on a fleet report; nothing to do');
		return;
	}
	const command = parseCommand(String(comment.body), report);
	if (command.type === 'none') {
		core.info('not a command; nothing to do');
		return;
	}

	const [owner, repo] = GITHUB_REPOSITORY.split('/');
	// the App's bot reacts and replies, and reads the commenter's permission (which only needs the token's Metadata permission)
	const octokit = await issueOctokit(auth, owner, repo);
	/** @type {{ id: number, author?: string }[]} */
	const ours = [];
	// a reply too long for one comment goes on in the next ones, in order; `posted` gets each one's link as it's posted, and `ours` its ID and author (the App's bot)
	/** @type {(bodies: string[], posted?: string[]) => Promise<void>} */
	async function reply(bodies, posted = []) {
		await bodies.reduce(
			async (previous, body) => {
				await previous;
				const { data } = await octokit.rest.issues.createComment({
					owner,
					repo,
					issue_number: issue.number, // eslint-disable-line camelcase
					body,
					request: { retries: 0 }, // never retried, so never posted twice (see `retry` in `fleet/lib/app.mjs`)
				});
				posted.push(data.html_url);
				ours.push({ id: data.id, author: data.user?.login });
			},
			Promise.resolve(),
		);
	}
	/** @type {(command: Run, answered: boolean) => Promise<void>} */
	async function hideEarlier(replied, answered) {
		await hideEarlierReplies({
			octokit,
			owner,
			repo,
			number: issue.number,
			command: replied,
			ours,
			...answered ? { answered: comment.node_id } : {},
		});
	}
	/** @type {(repositories: string[]) => Promise<void>} */
	async function hideResolved(repositories) {
		await hideResolvedComments({
			octokit,
			owner,
			repo,
			number: issue.number,
			repositories,
			ours,
		});
	}

	const eyes = await authorize({
		octokit,
		owner,
		repo,
		comment,
		reply,
	});
	if (eyes === null) {
		return;
	}
	/** @type {(commentId: number, ok: boolean) => Promise<void>} */
	async function finishOther(commentId, ok) {
		return finishQueued({
			octokit,
			owner,
			repo,
			commentId,
			bot: await botLogin(auth),
			ok,
		});
	}
	const progress = { queued: false };
	let ok = false;
	try {
		ok = await perform({
			auth,
			command,
			comment,
			issueNumber: issue.number,
			reply,
			hideEarlier,
			hideResolved,
			report,
			finishOther,
			progress,
		});
	} finally {
		// also when it throws, so a command never stays 👀 forever; but a public PR it queued keeps it 👀 until the merge queue resolves it
		if (!progress.queued) {
			await finish({
				octokit,
				owner,
				repo,
				comment,
				eyes,
				ok,
			});
		}
	}
}

main().catch((error) => {
	core.setFailed(error instanceof Error ? error : String(error));
});
