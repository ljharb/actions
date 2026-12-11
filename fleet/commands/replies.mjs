import { createHash } from 'crypto';

import * as core from '@actions/core';

import { legacyAuthor } from '../lib/issues.mjs';
import { candidatePRs } from '../lib/merge.mjs';
import { hideable, minimizeEach } from '../lib/said.mjs';
import {
	hideSwept,
	pullStates,
	settledOn,
	warnFailed,
} from './hiding.mjs';
import { pullLinks, rowsOf } from './outcomes.mjs';
import { isKindName, isVerb, parseCommand } from './syntax.mjs';

/** @import { Octokit } from '../lib/app.mjs' */
/** @import { Sweeping } from '../lib/report.mjs' */
/** @import { Classifier } from '../lib/said.mjs' */
/** @import { StateOf } from './hiding.mjs' */
/** @import { PullLink } from './outcomes.mjs' */
/** @import { Invocation, Verb } from './syntax.mjs' */
/** @typedef {Invocation & { type: Verb }} Run */
/**
 * Which command a reply is to, as its parser understands it: its verb, whether it's a dry run, and a digest of its filters (see `identify`).
 * @typedef {{ verb: Verb, dryRun: boolean, digest: string }} Identity
 */
/** @typedef {{ id: number, node_id?: string, body?: string | null, user?: { login?: string } | null }} IssueComment */

const markerPattern = /^<!-- fleet:reply:(?:(?<dryRun>dry-run):)?(?<verb>fix|merge):(?<digest>[0-9a-f]{64})(?::to:(?<to>\d+))? -->\n/;

/**
 * Which command `command` is: its filters (each already lowercased) are sorted, so that the same filters, in any order or case, are the same command; and digested, so that a marker is short however many filters there are, and never names one.
 * @type {(command: Run) => Identity}
 */
export function identify({
	type,
	dryRun,
	filters,
}) {
	// an account by its name alone, as before accounts were written `owner/*` (so a reply from then is still to the same command), unless it's also the name of a kind of discrepancy, which it's then told apart from
	const tokens = Array.from(filters.repositories).concat(
		Array.from(filters.accounts, (account) => (isKindName(account) ? `${account}/*` : account)),
		Array.from(filters.files),
		Array.from(filters.categories),
	).sort();
	return {
		verb: type,
		dryRun,
		digest: createHash('sha256').update(tokens.join(' ')).digest('hex'),
	};
}

/**
 * The marker hidden at the start of each part of a reply to `command`, so that a later reply to the same command can find every part of it; with `to`, the ID of the command's own comment, so that it says which comment it answers (see `answeredCommands`).
 * @type {(command: Run, to?: number) => string}
 */
export function replyMarker(command, to) {
	const {
		verb,
		dryRun,
		digest,
	} = identify(command);
	return `<!-- fleet:reply:${dryRun ? 'dry-run:' : ''}${verb}:${digest}${to ? `:to:${to}` : ''} -->`;
}

/**
 * A reply's part without its marker, if it has one: as it's shown in the run summary, where nothing needs to find it.
 * @type {(body: string) => string}
 */
export function unmarked(body) {
	return body.replace(markerPattern, '');
}

/**
 * Which command a part of one of the App's replies is a reply to, if it's one: by its marker (see `replyMarker`), or, for a reply from before replies had one, by the command it quotes at the start of its first part.
 * An unmarked reply's later parts (`_continued (2/3)_`) quote nothing, so they're found in `earlierReplies`.
 * With `to`, when its marker says which comment it answers (see `replyMarker`).
 * @type {(body: string) => Identity & { marked: boolean, to?: number } | null}
 */
export function repliedTo(body) {
	const marked = markerPattern.exec(body)?.groups;
	// the marker's pattern only matches a verb
	if (marked && isVerb(marked.verb)) {
		return {
			verb: marked.verb,
			dryRun: !!marked.dryRun,
			digest: marked.digest,
			marked: true,
			...marked.to ? { to: Number(marked.to) } : {},
		};
	}
	// a quoted command is never padded, and has no backticks or pipes to escape, since none is valid in one
	const quoted = (/^`(?<line>\/[^`\n]+)` \((?:a dry run, |from each repository’s )/).exec(body)?.groups;
	const command = quoted ? parseCommand(quoted.line, 'any') : null;
	return command?.type === 'fix' || command?.type === 'merge' ? { ...identify(command), marked: false } : null;
}

/**
 * Whether a reply to `later` tries again what an earlier reply to `earlier` tried: they have the same verb, and the earlier one was a dry run, or the later one wasn't (what a real run did is only tried again by another real run).
 * @type {(later: Identity, earlier: Identity) => boolean}
 */
export function retries(later, earlier) {
	return later.verb === earlier.verb && (earlier.dryRun || !later.dryRun);
}

/**
 * Whether a reply to `later` makes an earlier reply to `earlier` outdated: they're the same command (by verb and filters), and the earlier one was a dry run, or the later one wasn't (what a real run did stays shown until another real run; see `retries`).
 * @type {(later: Identity, earlier: Identity) => boolean}
 */
export function supersedes(later, earlier) {
	return later.digest === earlier.digest && retries(later, earlier);
}

/**
 * The same command (see `identify`) as a key: its verb, whether it's a dry run, and its digest.
 * @type {(identity: Identity) => string}
 */
function keyOf({
	verb,
	dryRun,
	digest,
}) {
	return `${verb}:${dryRun}:${digest}`;
}

/**
 * `author`'s comments, among `comments` (in the order they were posted), each with the parts that carry it on: those of `author`'s comments right after one that ends saying it's continued below (with none of `author`'s in between) that say which part they are, in order.
 * A marked reply's later parts start with its marker (see `replyMarker`), so each is found on its own.
 * @template {IssueComment} T
 * @param {T[]} comments
 * @param {string} author
 * @returns {T[][]}
 */
function replyParts(comments, author) {
	/** @type {T[][]} */
	const replies = [];
	/** @type {{ next: number, total: number } | null} */
	let pending = null;
	comments.filter((c) => c.user?.login?.toLowerCase() === author.toLowerCase()).forEach((c) => {
		const body = c.body ?? '';
		const continued = (/^_continued \((?<part>\d+)\/(?<total>\d+)\)_\n/).exec(body)?.groups;
		if (pending && continued && Number(continued.part) === pending.next && Number(continued.total) === pending.total) {
			replies[replies.length - 1].push(c);
			pending = pending.next < pending.total ? { ...pending, next: pending.next + 1 } : null;
		} else {
			replies.push([c]);
			const more = (/\n_continued below \(2\/(?<total>\d+)\)_$/).exec(body)?.groups;
			pending = more ? { next: 2, total: Number(more.total) } : null;
		}
	});
	return replies;
}

/** @type {(parts: IssueComment[]) => string[]} */
function nodeIds(parts) {
	return parts.flatMap((c) => (c.node_id ? [c.node_id] : []));
}

/**
 * The node IDs of the parts of `author`'s replies, among `comments` (in the order they were posted), to a command that `matches` (see `replyParts`).
 * @type {(comments: IssueComment[], author: string, matches: (earlier: Identity) => boolean) => string[]}
 */
function repliesMatching(comments, author, matches) {
	return replyParts(comments, author).flatMap((parts) => {
		const earlier = repliedTo(parts[0].body ?? '');
		// a marked reply's every part is marked, so it's never carried on by an unmarked one
		const reply = earlier?.marked ? parts.slice(0, 1) : parts;
		return earlier && matches(earlier) ? nodeIds(reply) : [];
	});
}

/**
 * Which repository (`owner/name`, lowercased) a reply of the merge queue's is only about, as every row of its table, across all its `parts`, names it; or `null`, for any other comment, or one about more than one repository.
 * @type {(parts: IssueComment[]) => string | null}
 */
export function queueReplyAbout(parts) {
	if (!(parts[0].body ?? '').startsWith('The merge queue, as of [this run](')) {
		return null;
	}
	const repositories = new Set(parts.flatMap((c) => Array.from(String(c.body).matchAll(/^\| `(?<repository>[^`|]+)` \|/gm), (m) => m[1].toLowerCase())));
	return repositories.size === 1 ? Array.from(repositories)[0] : null;
}

/**
 * The node IDs of the parts of `author`'s replies, among `comments` (in the order they were posted), that a reply to `command` makes outdated (see `supersedes`).
 * @type {(comments: IssueComment[], author: string, command: Run) => string[]}
 */
export function earlierReplies(comments, author, command) {
	const later = identify(command);
	return repliesMatching(comments, author, (earlier) => supersedes(later, earlier));
}

/**
 * Whether `command` is only about `repository` (`owner/name`, lowercased): its filters name only that repository (and, if any, its account), so that whatever else they narrow it by, it selects nothing else.
 * @type {(command: Run, repository: string) => boolean}
 */
export function onlyAbout({ filters: { repositories, accounts } }, repository) {
	return repositories.size === 1
		&& repositories.has(repository)
		&& (accounts.size === 0 || (accounts.size === 1 && accounts.has(repository.split('/')[0])));
}

/**
 * The node IDs of the comments, among `comments` (in the order they were posted), that are only about one of `repositories` (each `owner/name`, lowercased): the commands only about one of them (see `onlyAbout`), by anyone; every part of `author`'s replies to those; and every part of the merge queue's replies (by `author`) only about one of them (see `queueReplyAbout`).
 * @type {(comments: IssueComment[], author: string, repositories: Set<string>) => string[]}
 */
export function aboutOnly(comments, author, repositories) {
	/** @type {Identity[]} */
	const commands = [];
	/** @type {string[]} */
	const ids = [];
	comments.forEach((c) => {
		const command = parseCommand(c.body ?? '', 'any');
		if ((command.type === 'fix' || command.type === 'merge') && Array.from(repositories).some((r) => onlyAbout(command, r))) {
			commands.push(identify(command));
			if (c.node_id) {
				ids.push(c.node_id);
			}
		}
	});
	const queued = replyParts(comments, author).flatMap((parts) => {
		const about = queueReplyAbout(parts);
		return about && repositories.has(about) ? nodeIds(parts) : [];
	});
	const hide = new Set(ids.concat(
		repliesMatching(comments, author, (earlier) => commands.some((c) => c.verb === earlier.verb
			&& c.dryRun === earlier.dryRun
			&& c.digest === earlier.digest)),
		queued,
	));
	return comments.flatMap((c) => (c.node_id && hide.has(c.node_id) ? [c.node_id] : []));
}

/**
 * Once the App's bot has posted the comments `ours` on issue `number` (as GitHub created them, which says who the bot is), hides those of the comments before them that `pick` picks (by node ID), as `classifier`.
 * Only comments posted before `ours` are looked at, so that a later one's (eg, a reply to a run that finished sooner) is never hidden; nor are those already hidden (or since deleted).
 * Returns how many it hid. Hiding is never worth failing anything over, so a failure only warns (`unread`, when they couldn't be read, and `unhidden`, with how many couldn't be hidden), without saying which comments; `hid` is what's logged, with how many were hidden, when any were.
 * @type {(options: {
 *   octokit: Octokit,
 *   owner: string,
 *   repo: string,
 *   number: number,
 *   ours: { id: number, author?: string }[],
 *   pick: (earlier: IssueComment[], author: string) => string[],
 *   classifier: Classifier,
 *   unread: string,
 *   unhidden: (count: number) => string,
 *   hid: (count: number) => string,
 * }) => Promise<number>}
 */
async function hideBefore({
	octokit,
	owner,
	repo,
	number,
	ours,
	pick,
	classifier,
	unread,
	unhidden,
	hid,
}) {
	const author = ours[0]?.author;
	if (!author) {
		return 0;
	}
	const own = new Set(ours.map((c) => c.id));
	/** @type {string[]} */
	let ids;
	try {
		const comments = await octokit.paginate(octokit.rest.issues.listComments, {
			owner,
			repo,
			issue_number: number, // eslint-disable-line camelcase
			per_page: 100, // eslint-disable-line camelcase
		});
		const first = comments.findIndex((c) => own.has(c.id));
		const earlier = (first === -1 ? comments : comments.slice(0, first)).filter((c) => !own.has(c.id));
		ids = pick(earlier, author);
		if (ids.length > 0) {
			const left = await hideable(octokit, ids);
			ids = ids.filter((id) => left.has(id));
		}
	} catch (error) {
		warnFailed(unread, error);
		return 0;
	}
	const failures = await minimizeEach(octokit, ids.map((id) => ({ id, classifier })));
	if (failures.length > 0) {
		warnFailed(unhidden(failures.length), failures[0]);
	}
	const hidden = ids.length - failures.length;
	if (hidden > 0) {
		core.info(hid(hidden));
	}
	return hidden;
}

/**
 * Hides the command comment with node ID `id`, which the App has just answered, as `RESOLVED`, unless it's already hidden (or since deleted).
 * A failure only warns, without saying which command.
 * @type {(octokit: Octokit, id: string) => Promise<void>}
 */
async function hideAnswered(octokit, id) {
	/** @type {Set<string>} */
	let left;
	try {
		left = await hideable(octokit, [id]);
	} catch (error) {
		warnFailed('could not look up the command, to hide it as answered', error);
		return;
	}
	if (!left.has(id)) {
		return;
	}
	const failures = await minimizeEach(octokit, [{ id, classifier: 'RESOLVED' }]);
	if (failures.length > 0) {
		warnFailed('could not hide the command as answered', failures[0]);
	} else {
		core.info('hid the command, now that it’s answered, as resolved');
	}
}

/**
 * Once the App's bot has replied to `command` on issue `number`, in the comments `ours`, hides its earlier replies to the same command that this reply makes outdated (see `supersedes`), as `OUTDATED`; every part of each (see `hideBefore`). Then, with `answered` (the node ID of the command's own comment), hides that too, as `RESOLVED`, since the reply quotes it (see `hideAnswered`).
 * Nobody else's comments are touched; a failure only warns, without saying which command (that could name a private repository).
 * Returns how many of its earlier replies it hid.
 * @type {(options: { octokit: Octokit, owner: string, repo: string, number: number, command: Run, ours: { id: number, author?: string }[], answered?: string }) => Promise<number>}
 */
export async function hideEarlierReplies({
	octokit,
	owner,
	repo,
	number,
	command,
	ours,
	answered,
}) {
	const hidden = await hideBefore({
		octokit,
		owner,
		repo,
		number,
		ours,
		pick: (earlier, author) => earlierReplies(earlier, author, command),
		classifier: 'OUTDATED',
		unread: 'could not read the App’s earlier replies to this command, to hide them as outdated',
		unhidden: (count) => `could not hide ${count} of the App’s earlier replies to this command as outdated`,
		hid: (count) => `hid ${count} of the App’s earlier replies to this command as outdated`,
	});
	if (answered && ours[0]?.author) {
		await hideAnswered(octokit, answered);
	}
	return hidden;
}

/**
 * Once the App's bot has posted the comments `ours` on issue `number`, saying that the last of its open PRs in each of `repositories` was merged (or, for the merge queue, found already merged or closed) (each `owner/name`, public), hides every comment before them that's only about one of those (see `aboutOnly`), as `RESOLVED`: there's nothing left there to fix or merge.
 * A failure only warns, never naming a repository.
 * @type {(options: { octokit: Octokit, owner: string, repo: string, number: number, repositories: string[], ours: { id: number, author?: string }[] }) => Promise<number>}
 */
export async function hideResolved({
	octokit,
	owner,
	repo,
	number,
	repositories,
	ours,
}) {
	if (repositories.length === 0) {
		return 0;
	}
	const resolved = new Set(repositories.map((r) => r.toLowerCase()));
	return hideBefore({
		octokit,
		owner,
		repo,
		number,
		ours,
		pick: (earlier, author) => aboutOnly(earlier, author, resolved),
		classifier: 'RESOLVED',
		unread: 'could not read the comments on the report, to hide those about a repository the App has no PRs left open in, as resolved',
		unhidden: (count) => `could not hide ${count} of the comments about a repository the App has no PRs left open in, as resolved`,
		hid: (count) => `hid ${count} ${count === 1 ? 'comment' : 'comments'} about a repository the App has no PRs left open in, as resolved`,
	});
}

/**
 * The marker a part of one of the App's replies starts with (see `replyMarker`), or `''`, when it has none.
 * @type {(comment: IssueComment) => string}
 */
function markerOf(comment) {
	return markerPattern.exec(comment.body ?? '')?.[0] ?? '';
}

/**
 * The replies, among `comments` (in the order they were posted), of each of `authors` (see `replyParts`), in the order they were posted, each as its parts.
 * A marked reply's later parts are found as an unmarked one's are, as each says which part it is after its marker, so that every reply is whole (a later part found on its own is still a reply to its marker's command).
 * A part is only ever one of a reply's whose first part has the same marker (or, like it, none), so that a part of another reply, posted between its parts, is found on its own instead.
 * @type {(comments: IssueComment[], authors: ReadonlySet<string>) => IssueComment[][]}
 */
function appReplies(comments, authors) {
	const unmarkedComments = comments.map((c) => ({
		...c,
		body: unmarked(c.body ?? ''),
		original: c,
	}));
	return authors.values()
		.flatMap((author) => replyParts(unmarkedComments, author))
		.map((parts) => parts.map((c) => c.original))
		.flatMap((parts) => {
			const marker = markerOf(parts[0]);
			return [parts.filter((c) => markerOf(c) === marker)].concat(parts
				.filter((c) => markerOf(c) !== marker)
				.map((c) => [c]));
		})
		.toArray()
		.sort((a, b) => comments.indexOf(a[0]) - comments.indexOf(b[0]));
}

/**
 * Whether `first`, the first part of one of the App's replies as `appReplies` finds it, starts a reply, rather than being a later part of one, found on its own.
 * @type {(first: IssueComment) => boolean}
 */
function isWhole(first) {
	return !(/^_continued \(\d+\/\d+\)_\n/).test(unmarked(first.body ?? ''));
}

/**
 * The node IDs of every part of each of the replies of `authors`, among `comments` (in the order they were posted), that a later one of theirs makes outdated (see `supersedes`): so the latest reply to each command, and anything else, is never among them.
 * A later part of a reply found on its own (eg, between another reply's parts) can be outdated, but never makes another reply so, since it isn't a reply on its own.
 * @type {(comments: IssueComment[], authors: ReadonlySet<string>) => string[]}
 */
export function outdatedReplies(comments, authors) {
	const replies = appReplies(comments, authors).map((parts) => ({
		parts,
		replied: repliedTo(parts[0].body ?? ''),
		whole: isWhole(parts[0]),
	}));
	return replies.flatMap(({ parts, replied }, i) => (
		replied && replies.slice(i + 1).some((later) => later.whole && later.replied && supersedes(later.replied, replied))
			? nodeIds(parts)
			: []
	));
}

/**
 * Whether the comment with ID `id` is still waiting on the merge queue, by the replies `parts` of `authors` to it: one of them says it queued a PR in a repository (`queued …`) that no reply of the merge queue among `comments` (`(queued by [this comment](…#issuecomment-<id>))`) has since said what became of.
 * @type {(id: number, parts: IssueComment[], others: { comments: IssueComment[], own: ReadonlySet<string> }) => boolean}
 */
function stillQueued(id, parts, { comments, own }) {
	/** @type {(bodies: IssueComment[], pattern: RegExp) => Set<string>} */
	const repositories = (bodies, pattern) => new Set(bodies.flatMap((c) => Array.from(
		(c.body ?? '').matchAll(pattern),
		({ 1: repository }) => repository.toLowerCase(),
	)));
	const resolved = repositories(
		comments.filter((c) => own.has(c.user?.login?.toLowerCase() ?? '')),
		new RegExp(`^\\| \`(?<repository>[^\`|]+)\` \\| .* \\(queued by \\[this comment\\]\\([^()\\s]*#issuecomment-${id}\\)\\) \\|$`, 'gm'),
	);
	return repositories(parts, /^\| `(?<repository>[^`|]+)` \| (?:.*<br>)?queued /gm).values().some((r) => !resolved.has(r));
}

/**
 * The node IDs of the commands among `comments` (in the order they were posted), by anyone but `authors`, that a reply of `authors` answers: one to the same command (by verb, whether it's a dry run, and filters: see `identify`), posted after it, and, when the command queued PRs, only once the merge queue has said what became of each (see `stillQueued`).
 * A reply whose marker says which comment it answers (see `replyMarker`) answers only that one. One from before its marker said so answers a command only when it's the only one of the same command still waiting on a reply: commands run one at a time, in order, but one that's waiting (or was cancelled, or only got a reply saying it was invalid, or who may run commands, which says no command) can't be told apart from the one a reply answers, so none of those is hidden.
 * A later part of a reply found on its own answers nothing, and nor does the merge queue's. A command already `hidden` (by node ID) is left out altogether, since it's waiting on nothing anyone can see.
 * @type {(comments: IssueComment[], authors: ReadonlySet<string>, hidden?: ReadonlySet<string>) => string[]}
 */
export function answeredCommands(comments, authors, hidden = new Set()) {
	const own = new Set(authors.values().map((a) => a.toLowerCase()));
	const replies = new Map(appReplies(comments, authors).flatMap((parts) => {
		const replied = isWhole(parts[0]) ? repliedTo(parts[0].body ?? '') : null;
		return replied ? [[parts[0], { replied, parts }]] : [];
	}));
	const named = new Set(replies.values().flatMap(({ replied }) => (replied.to ? [replied.to] : [])));
	/** @type {Map<number, string>} */
	const commands = new Map();
	/** @type {Map<string, IssueComment[]>} */
	const waiting = new Map();
	/** @type {Set<number>} */
	const answered = new Set();
	comments.forEach((c) => {
		const reply = replies.get(c);
		if (reply) {
			const key = keyOf(reply.replied);
			const unnamed = waiting.get(key) ?? [];
			const id = reply.replied.to ?? (unnamed.length === 1 ? unnamed[0].id : null);
			if (id !== null && commands.get(id) === key && !stillQueued(id, reply.parts, { comments, own })) {
				answered.add(id);
				waiting.set(key, unnamed.filter((w) => w.id !== id));
			}
		} else if (!own.has(c.user?.login?.toLowerCase() ?? '') && !hidden.has(c.node_id ?? '')) {
			const command = parseCommand(c.body ?? '', 'any');
			if (command.type === 'fix' || command.type === 'merge') {
				const key = keyOf(identify(command));
				commands.set(c.id, key);
				if (!named.has(c.id)) {
					waiting.set(key, (waiting.get(key) ?? []).concat(c));
				}
			}
		}
	});
	return nodeIds(comments.filter((c) => answered.has(c.id)));
}

/**
 * Each of the replies of `authors` (and the merge queue's), among `comments` (in the order they were posted), with nothing left in it to act on but what its PRs say: every row of every part of it (see `rowsOf`, with `server`) says there was nothing to do, links to a PR, or says its repository failed, and at least one of them does one of the latter; and every repository it says failed is listed again (whatever happened to it) in a later reply that tries it again (see `retries`).
 * A reply with a row saying what a dry run would do, or that isn't known, is still left to act on; one whose rows only say there was nothing to do isn't one of these, since there's nothing in it to settle.
 * Nor is a reply found without all its parts (eg, one with another of the App's comments between its parts), or a part found on its own, since what's in the rest of it isn't known.
 * Each with the node IDs of its parts, and the PRs it links to, each once, whose being closed or merged settles it.
 * @type {(comments: IssueComment[], authors: ReadonlySet<string>, server: string) => { ids: string[], prs: PullLink[] }[]}
 */
export function settleable(comments, authors, server) {
	const replies = appReplies(comments, authors).map((parts) => {
		const rows = parts.flatMap((c) => rowsOf(unmarked(c.body ?? ''), server));
		return {
			parts,
			replied: repliedTo(parts[0].body ?? ''),
			// every part of it, from its first to one that doesn't say it continues below
			whole: isWhole(parts[0]) && !(/\n_continued below \(\d+\/\d+\)_$/).test(parts[parts.length - 1].body ?? ''),
			rows,
			listed: new Set(rows.map((r) => r.repository)),
		};
	});
	return replies.flatMap(({
		parts,
		replied,
		whole,
		rows,
	}, i) => {
		const later = replies.slice(i + 1);
		/** @type {(repository: string) => boolean} */
		const retried = (repository) => !!replied && later.some((l) => !!l.replied && retries(l.replied, replied) && l.listed.has(repository));
		if (
			!whole
			|| rows.some((r) => r.pending)
			|| !rows.some((r) => r.failed || r.prs.length > 0)
			|| rows.some((r) => r.failed && !retried(r.repository))
		) {
			return [];
		}
		const prs = new Map(rows.flatMap((r) => r.prs).map((pr) => [`${pr.repository}#${pr.number}`, pr]));
		return [{ ids: nodeIds(parts), prs: Array.from(prs.values()) }];
	});
}

/**
 * Each repository (`owner/name`, lowercased) that some of `comments` (in the order they were posted) are only about: a command only about it (see `onlyAbout`), by anyone, or a merge queue reply of one of `authors` (see `queueReplyAbout`).
 * For each, the node IDs of every comment only about it (see `aboutOnly`), and the numbers of its PRs that those of `authors` link to (on `server`), in order.
 * @type {(comments: IssueComment[], authors: ReadonlySet<string>, server: string) => Map<string, { ids: string[], prs: number[] }>}
 */
export function aboutEach(comments, authors, server) {
	/** @type {Set<string>} */
	const repositories = new Set();
	comments.forEach((c) => {
		const command = parseCommand(c.body ?? '', 'any');
		if (command.type === 'fix' || command.type === 'merge') {
			const [repository] = command.filters.repositories;
			if (repository && onlyAbout(command, repository)) {
				repositories.add(repository);
			}
		}
	});
	appReplies(comments, authors).forEach((parts) => {
		const about = queueReplyAbout(parts);
		if (about) {
			repositories.add(about);
		}
	});
	const own = new Set(authors.values().map((a) => a.toLowerCase()));
	return new Map(repositories.values().map((repository) => {
		const only = new Set(authors.values().flatMap((author) => aboutOnly(comments, author, new Set([repository]))));
		const about = comments.filter((c) => c.node_id && only.has(c.node_id));
		const prs = new Set(about
			.filter((c) => own.has(c.user?.login?.toLowerCase() ?? ''))
			.flatMap((c) => pullLinks(String(c.body), server))
			.filter((pr) => pr.repository === repository)
			.map((pr) => pr.number));
		return [
			repository,
			{
				ids: nodeIds(about),
				prs: prs.values().toArray().sort((a, b) => a - b),
			},
		];
	}));
}

/**
 * Whether every one of `prs`, in `repository` (`owner/name`), is closed (or merged), as `stateOf` reads it, and the App's bot (`bot`) has no open PRs left there from `branches` (see `candidatePRs`).
 * @type {(octokit: Octokit, about: { repository: string, prs: number[] }, app: { bot: string, branches?: readonly string[], stateOf: StateOf }) => Promise<boolean>}
 */
async function allClosed(octokit, { repository, prs }, {
	bot,
	branches,
	stateOf,
}) {
	const [owner, name] = repository.split('/');
	const states = await Promise.all(prs.map((number) => stateOf({ repository, number })));
	if (states.some((state) => state !== 'closed')) {
		return false;
	}
	const open = await candidatePRs(
		octokit,
		{
			owner,
			name,
			repository,
		},
		bot,
		branches,
	);
	return open.length === 0;
}

/**
 * The node IDs of the comments, among `comments` (in the order they were posted), only about a repository (see `aboutEach`) whose PRs that the replies of `authors` link to are all closed or merged, when there's at least one, and where the App's bot (`bot`) has no open PRs left (see `allClosed`).
 * A repository that can't be checked is left as it is, and only warned about, never saying which.
 * @type {(octokit: Octokit, comments: IssueComment[], app: { authors: ReadonlySet<string>, bot: string, branches?: readonly string[], server: string, stateOf: StateOf }) => Promise<Set<string>>}
 */
async function resolvedOn(octokit, comments, {
	authors,
	bot,
	branches,
	server,
	stateOf,
}) {
	/** @type {Set<string>} */
	const resolved = new Set();
	/** @type {unknown[]} */
	const unchecked = [];
	// one repository at a time, so as not to burst GitHub's API
	await aboutEach(comments, authors, server).entries().reduce(
		async (previous, [repository, { ids, prs }]) => {
			await previous;
			if (prs.length > 0) {
				try {
					if (await allClosed(octokit, { repository, prs }, {
						bot,
						branches,
						stateOf,
					})) {
						ids.forEach((id) => resolved.add(id));
					}
				} catch (error) {
					unchecked.push(error);
				}
			}
		},
		Promise.resolve(),
	);
	if (unchecked.length > 0) {
		warnFailed(`could not tell whether the App has any PRs still open in ${unchecked.length} of the repositories that comments on the report are only about, so nothing only about those is hidden as resolved`, unchecked[0]);
	}
	return resolved;
}

/**
 * Sweeps the report issue (`number`, in `owner/repo`), hiding what's stale on it, whatever posted it, and whenever:
 * - as `RESOLVED`, every comment only about a repository (see `aboutEach`) whose PRs the App's replies among those link to are all closed or merged, when there's at least one, and the App's bot (`bot`) has no open PRs left there (see `allClosed`)
 * - as `OUTDATED`, every part of each of the App's replies that a later one makes outdated (see `outdatedReplies`), but those hidden as resolved
 * - as `RESOLVED`, every part of each of the App's replies with nothing left to act on (see `settleable`) whose every PR is closed or merged (see `settledOn`), but those hidden as resolved already; these aren't also hidden as outdated
 * - as `RESOLVED`, every command the App has answered (see `answeredCommands`, which leaves out every command already hidden), but those hidden as resolved already
 * The App's replies are those of its bot, or of GitHub Actions' bot, which replied before the App did.
 * Those already hidden (or since deleted) are left alone, and no PR is read for a reply that already is; in a dry run, nothing is hidden, but how many would be is still logged. Each PR is read at most once (see `pullStates`).
 * With `branches`, only the App's PRs from those are its PRs (see `candidatePRs`): the report's own.
 * Returns how many it hid (or would have) as outdated, and as resolved (for any reason). Hiding is never worth failing anything over, so a failure only warns, never saying which repository, or which comment; only how many are hidden is logged.
 * @type {(options: Sweeping & { branches?: readonly string[] }) => Promise<{ outdated: number, resolved: number }>}
 */
export async function sweepReport({
	octokit,
	owner,
	repo,
	number,
	bot,
	dryRun,
	branches,
}) {
	const none = { outdated: 0, resolved: 0 };
	const authors = new Set([bot, legacyAuthor].map((a) => a.toLowerCase()));
	const unread = 'could not read the comments on the report, to hide those that are outdated or resolved';
	/** @type {IssueComment[]} */
	let comments;
	try {
		comments = await octokit.paginate(octokit.rest.issues.listComments, {
			owner,
			repo,
			issue_number: number, // eslint-disable-line camelcase
			per_page: 100, // eslint-disable-line camelcase
		});
	} catch (error) {
		warnFailed(unread, error);
		return none;
	}

	const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
	const stateOf = pullStates(octokit);
	const resolved = await resolvedOn(octokit, comments, {
		authors,
		bot,
		branches,
		server,
		stateOf,
	});
	const candidates = settleable(comments, authors, server)
		.map((c) => ({ ...c, ids: c.ids.filter((id) => !resolved.has(id)) }))
		.filter((c) => c.ids.length > 0);
	const outdatedAll = outdatedReplies(comments, authors).filter((id) => !resolved.has(id));
	// everyone else's comments, among which are the commands, so that those already hidden are known (see `answeredCommands`)
	const others = nodeIds(comments.filter((c) => !authors.has(c.user?.login?.toLowerCase() ?? '')));
	const ids = new Set(Array.from(resolved).concat(
		outdatedAll,
		candidates.flatMap((c) => c.ids),
		others,
	));

	/** @type {Set<string>} */
	let left;
	try {
		left = ids.size > 0 ? await hideable(octokit, Array.from(ids)) : new Set();
	} catch (error) {
		warnFailed(unread, error);
		return none;
	}
	const answered = answeredCommands(comments, authors, new Set(others.filter((id) => !left.has(id)))).filter((id) => !resolved.has(id));
	// a reply already hidden is never read about again
	const settled = await settledOn(stateOf, candidates.filter((c) => c.ids.some((id) => left.has(id))));
	const outdated = outdatedAll.filter((id) => !settled.has(id));
	/** @type {(ids: Iterable<string>, classifier: Classifier) => { id: string, classifier: Classifier }[]} */
	function classified(these, classifier) {
		return Iterator.from(these).filter((id) => left.has(id)).map((id) => ({ id, classifier })).toArray();
	}
	return hideSwept(octokit, {
		resolved: classified(resolved, 'RESOLVED'),
		outdated: classified(outdated, 'OUTDATED'),
		settled: classified(settled, 'RESOLVED'),
		answered: classified(answered, 'RESOLVED'),
	}, dryRun);
}
