import { getOctokit } from '@actions/github';
import nock from 'nock';
import test from 'tape';

import {
	aboutEach,
	answeredCommands,
	outdatedReplies,
	replyMarker,
	settleable,
	sweepReport,
} from '../../../fleet/commands/replies.mjs';
import { parseCommand } from '../../../fleet/commands/syntax.mjs';
import { fixBranch, readmeBranch } from '../../../fleet/lib/branches.mjs';
import { repoOf } from '../drift/helpers/report.mjs';

/** @import { Test } from 'tape' */
/** @import { Run, IssueComment } from '../../../fleet/commands/replies.mjs' */
/** @typedef {{ method: string, path: string, body: unknown }} Recorded */
/** @typedef {{ query: string, variables: { ids?: string[], id?: string, classifier?: string } }} GraphQLBody */

const bot = 'fleet-bot[bot]';
const legacy = 'github-actions[bot]';
const server = 'https://github.com';
const runLink = 'see [the run](https://github.com/o/r/actions/runs/1)';

/** @type {(line: string) => Run} */
function command(line) {
	const parsed = parseCommand(line);
	if (parsed.type !== 'fix' && parsed.type !== 'merge') {
		throw new TypeError(`not a command: ${line}`);
	}
	return parsed;
}

/**
 * The parts of a reply from before replies had a marker, each as it was posted, with a row for each of `rows`.
 * @type {(line: string, parts?: number, rows?: string[]) => string[]}
 */
function oldReply(line, parts = 1, rows = ['| `o/a` | nothing |']) {
	const { dryRun } = command(line);
	return Array.from({ length: parts }, (_, i) => [
		i === 0 ? `\`${line}\` (${dryRun ? 'a dry run, so nothing was changed' : 'from each repository’s `fleet/workflows` branch'}; ${runLink}):\n` : `_continued (${i + 1}/${parts})_\n`,
		`| Repository | Outcome |\n| --- | --- |\n${rows.join('\n')}`,
		i < parts - 1 ? `\n_continued below (${i + 2}/${parts})_` : '\nPrivate repositories matching these filters, if any, were also processed; nothing about them is shown here.',
	].join('\n'));
}

/**
 * The parts of a reply with a marker, each as it's posted.
 * @type {(line: string, parts?: number, rows?: string[]) => string[]}
 */
function newReply(line, parts = 1, rows = undefined) {
	return oldReply(line, parts, rows).map((body) => `${replyMarker(command(line))}\n${body}`);
}

/**
 * The parts of a reply with a marker that says which comment (by its ID, `to`) it answers, each as it's posted.
 * @type {(to: number, line: string, parts?: number, rows?: string[]) => string[]}
 */
function answerTo(to, line, parts = 1, rows = undefined) {
	return oldReply(line, parts, rows).map((body) => `${replyMarker(command(line), to)}\n${body}`);
}

/** @type {(repositories: string[]) => string[]} */
function queueReply(repositories) {
	return [`The merge queue, as of [this run](https://github.com/o/r/actions/runs/1):\n\n| Repository | Outcome |\n| --- | --- |\n${repositories.map((r, i) => `| \`${r}\` | merged ${server}/${r}/pull/${700 + i} |`).join('\n')}`];
}

/**
 * Comments made of `bodies`, numbered from `first`, in order.
 * @type {(first: number, bodies: string[], login?: string) => IssueComment[]}
 */
function comments(first, bodies, login = bot) {
	return bodies.map((body, i) => ({
		id: first + i,
		node_id: `IC_${first + i}`, // eslint-disable-line camelcase
		body,
		user: { login },
	}));
}

/** @type {(...lists: IssueComment[][]) => IssueComment[]} */
function thread(...lists) {
	return lists.flat();
}

test('outdatedReplies', (t) => {
	const authors = new Set([bot, legacy]);

	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, ['/dry-run fix tape-testing/tape'], 'maintainer'),
				comments(2, newReply('/dry-run fix tape-testing/tape')),
				comments(3, ['/fix tape-testing/tape'], 'maintainer'),
				comments(4, newReply('/fix tape-testing/tape')),
			),
			authors,
		),
		['IC_2'],
		'a dry run’s reply, that a later real run’s reply to the same command makes outdated; never a command, nor the latest reply',
	);

	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, newReply('/dry-run merge ljharb/qs')),
				comments(2, newReply('/dry-run merge LJHarb/qs')),
				comments(3, newReply('/merge ljharb/qs')),
				comments(4, newReply('/merge ljharb/qs')),
				comments(5, newReply('/dry-run merge ljharb/qs')),
			),
			authors,
		),
		[
			'IC_1',
			'IC_2',
			'IC_3',
		],
		'every dry run’s reply before a real one, and a real one posted twice, but its latest; a later dry run never makes a real run’s reply outdated, and is the latest reply to its own command',
	);

	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, newReply('/fix o/a', 3)),
				comments(4, newReply('/fix o/b')),
				comments(5, newReply('/fix o/a', 2)),
			),
			authors,
		),
		[
			'IC_1',
			'IC_2',
			'IC_3',
		],
		'every part of a reply that has several, and none of the latest one’s, which never outdate each other',
	);

	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, oldReply('/fix o/a', 2), legacy),
				comments(3, oldReply('/fix o/a', 2)),
				comments(5, newReply('/fix o/a')),
			),
			authors,
		),
		[
			'IC_1',
			'IC_2',
			'IC_3',
			'IC_4',
		],
		'replies from before they had a marker, whole, including GitHub Actions’ bot’s, from before the App replied',
	);

	const [first, second] = newReply('/fix o/a', 2);
	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, [first]),
				comments(2, newReply('/fix o/b')),
				comments(3, [second]),
			),
			authors,
		),
		[],
		'a reply’s later part, found on its own, never makes its first part outdated',
	);
	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, [first]),
				comments(2, newReply('/fix o/b')),
				comments(3, [second]),
				comments(4, newReply('/fix o/a')),
			),
			authors,
		),
		['IC_1', 'IC_3'],
		'but is outdated along with it',
	);

	const [a1, a2] = newReply('/fix ljharb/a', 2);
	const [b1, b2] = newReply('/fix ljharb/b', 2);
	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, [
					a1,
					b1,
					a2,
					b2,
				]),
				comments(5, newReply('/fix ljharb/b')),
			),
			authors,
		),
		['IC_2', 'IC_4'],
		'a part of one reply, posted between another’s parts, is never taken for one of the other’s, so the latest reply to its own command is never outdated',
	);

	t.deepEqual(
		outdatedReplies(
			thread(
				comments(1, newReply('/fix o/a')),
				comments(2, newReply('/fix o/a'), 'mallory'),
				comments(3, ['/fix o/a'], 'maintainer'),
				comments(4, ['thanks!']),
				[
					{ id: 5, body: newReply('/fix o/a')[0], user: null },
					{ id: 6, node_id: 'IC_6', user: { login: bot } }, // eslint-disable-line camelcase
				],
			),
			authors,
		),
		[],
		'anyone else’s comment is never a reply, so never makes one outdated, nor is outdated',
	);

	t.end();
});

test('aboutEach', (t) => {
	const about = aboutEach(
		thread(
			comments(1, ['/merge Tape-Testing/Tape'], 'maintainer'),
			comments(2, newReply('/merge tape-testing/tape', 1, [`| \`tape-testing/tape\` | queued ${server}/Tape-Testing/tape/pull/625 |`])),
			comments(3, ['/fix tape-testing/tape ljharb/qs'], 'maintainer'),
			comments(4, newReply('/fix tape-testing/tape ljharb/qs', 1, [`| \`tape-testing/tape\` | opened ${server}/tape-testing/tape/pull/626 |`])),
			comments(5, ['/dry-run fix tape-testing/tape'], 'maintainer'),
			comments(6, newReply('/dry-run fix tape-testing/tape', 1, ['| `tape-testing/tape` | would open a PR |'])),
			comments(7, [`/fix tape-testing/tape\n\nsee ${server}/tape-testing/tape/pull/1`], 'mallory'),
			comments(8, newReply('/fix tape-testing/tape', 1, [`| \`tape-testing/tape\` | opened https://example.com/tape-testing/tape/pull/2, see ${server}/tape-testing/tape/pull/625 and ${server}/ljharb/qs/pull/3 |`])),
			comments(9, queueReply(['ljharb/qs'])),
			comments(10, ['/merge ljharb/*'], 'maintainer'),
			comments(11, ['/merge ljharb/qs ljharb/*'], 'maintainer'),
			comments(12, ['/merge ljharb/qs other/*'], 'maintainer'),
			[
				{ id: 13, node_id: 'IC_13', user: { login: bot } }, // eslint-disable-line camelcase
				{ id: 14, node_id: 'IC_14', body: '/merge tape-testing/tape', user: null }, // eslint-disable-line camelcase
				{ id: 15, node_id: 'IC_15', body: `/merge tape-testing/tape\n\n${server}/tape-testing/tape/pull/9`, user: {} }, // eslint-disable-line camelcase
			],
		),
		new Set([bot, legacy]),
		server,
	);
	t.deepEqual(
		Array.from(about),
		[
			[
				'tape-testing/tape',
				{
					ids: [
						'IC_1',
						'IC_2',
						'IC_5',
						'IC_6',
						'IC_7',
						'IC_8',
						'IC_14',
						'IC_15',
					],
					prs: [625],
				},
			],
			[
				'ljharb/qs',
				{
					ids: [
						'IC_9',
						'IC_11',
					],
					prs: [700],
				},
			],
		],
		'each repository that comments are only about, with those comments, and its PRs that only the App’s replies among them link to, on the server, each once; never a comment about more than one repository',
	);
	t.end();
});

test('answeredCommands', (t) => {
	const authors = new Set([bot, legacy]);
	const [, second] = newReply('/fix o/a', 2);

	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, newReply('/fix o/a', 2)),
				comments(4, ['/fix o/b'], 'maintainer'),
				comments(5, ['/dry-run merge o/a'], 'maintainer'),
				comments(6, newReply('/dry-run merge O/A')),
			),
			authors,
		),
		['IC_1', 'IC_5'],
		'a command, of either verb, that a reply of the App’s to the same command answers, however many parts it has; never one it hasn’t answered',
	);

	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/dry-run fix o/a'], 'maintainer'),
				comments(2, newReply('/fix o/a')),
				comments(3, ['/fix o/b'], 'maintainer'),
				comments(4, newReply('/dry-run fix o/b')),
				comments(5, ['/fix o/c'], 'maintainer'),
				comments(6, newReply('/merge o/c')),
				comments(7, ['/fix o/d'], 'maintainer'),
				comments(8, newReply('/fix o/d o/e')),
			),
			authors,
		),
		[],
		'never one that only a reply to another command answers: a real run’s to a dry run, a dry run’s to a real run, another verb’s, or other filters’',
	);

	const permission = 'Only people with write access to this repository can run fleet commands, so nothing was done.';
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['/fix O/A'], 'other'),
				comments(3, answerTo(1, '/fix o/a')),
			),
			authors,
		),
		['IC_1'],
		'of the same command posted twice before one reply, only the one the reply says it answers, never the other, still waiting on its own',
	);
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['/fix O/A'], 'other'),
				comments(3, answerTo(1, '/fix o/a')),
				comments(4, answerTo(2, '/fix o/a', 2)),
			),
			authors,
		),
		['IC_1', 'IC_2'],
		'and both, once a reply answers the other',
	);
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['/fix o/a'], 'outsider'),
				comments(3, answerTo(1, '/fix o/a')),
				comments(4, [permission]),
				comments(5, ['/fix o/a'], 'maintainer'),
				comments(6, answerTo(5, '/fix o/a')),
			),
			authors,
		),
		['IC_1', 'IC_5'],
		'never one only answered by saying who may run commands, whatever replies come after it',
	);
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, newReply('/fix o/a')),
				comments(3, ['/fix o/a'], 'maintainer'),
				comments(4, ['/fix o/a'], 'outsider'),
				comments(5, newReply('/fix o/a')),
				comments(6, [permission]),
				comments(7, newReply('/fix o/a')),
				comments(8, ['/fix o/a'], 'maintainer'),
				comments(9, ['Unknown filters: `o/a`. Nothing was done.']),
				comments(10, ['/fix o/a'], 'maintainer'),
				comments(11, newReply('/fix o/a')),
			),
			authors,
		),
		['IC_1'],
		'of one from before replies said which comment they answer, only the one command it can be to, never one of the same command posted twice before it, which can’t be told apart, however many replies come after',
	);
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['Unknown filters: `o/a`. Nothing was done.']),
				comments(3, ['/fix o/a'], 'maintainer'),
				comments(4, newReply('/fix o/a')),
				comments(5, ['/fix o/b'], 'maintainer'),
				comments(6, answerTo(5, '/fix o/b')),
			),
			authors,
			new Set(['IC_1', 'IC_5']),
		),
		['IC_3'],
		'but a command already hidden is left out altogether, waiting on nothing anyone can see',
	);
	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['/fix o/b'], 'maintainer'),
				comments(3, answerTo(2, '/fix o/a')),
				comments(4, answerTo(1, '/fix o/a')),
				comments(5, answerTo(99, '/fix o/a')),
				comments(6, answerTo(7, '/fix o/c')),
				comments(7, ['/fix o/c'], 'maintainer'),
			),
			authors,
		),
		['IC_1'],
		'never one a reply says it answers, but that’s another command, or none, or after it',
	);

	/** @type {(id: number, repository: string) => string} */
	const fromQueue = (id, repository) => `The merge queue, as of [this run](https://github.com/o/r/actions/runs/1):\n\n| Repository | Outcome |\n| --- | --- |\n| \`${repository}\` | merged ${server}/${repository}/pull/7 (queued by [this comment](${server}/o/r/issues/9#issuecomment-${id})) |`;
	const queuing = thread(
		comments(1, ['/merge o/a o/b o/c'], 'maintainer'),
		comments(2, answerTo(1, '/merge o/a o/b o/c', 1, [
			`| \`o/a\` | queued ${server}/o/a/pull/7: its checks haven’t all finished, so it’ll be merged once they pass |`,
			`| \`o/b\` | merged ${server}/o/b/pull/7<br>queued ${server}/o/b/pull/8: its checks haven’t all finished, so it’ll be merged once they pass |`,
			`| \`o/c\` | merged ${server}/o/c/pull/7 |`,
		])),
		comments(3, [fromQueue(1, 'o/a')]),
		comments(4, [fromQueue(11, 'O/B')]),
	);
	t.deepEqual(answeredCommands(queuing, authors), [], 'never a `/merge` that queued a PR, until the merge queue has said what became of every one it queued');
	t.deepEqual(answeredCommands(queuing.concat(comments(5, [fromQueue(1, 'O/B')])), authors), ['IC_1'], 'but then, yes');

	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, oldReply('/fix o/a', 2), legacy),
				comments(4, ['/dry-run fix o/b'], 'maintainer'),
				comments(5, oldReply('/dry-run fix o/b')),
			),
			authors,
		),
		['IC_1', 'IC_4'],
		'a reply from before replies had a marker answers, including GitHub Actions’ bot’s',
	);

	t.deepEqual(
		answeredCommands(
			thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, [second]),
				comments(3, ['Unknown filters: `o/a`. Nothing was done.', 'Only people with write access to this repository can run fleet commands, so nothing was done.']),
				comments(5, queueReply(['o/a'])),
				comments(6, ['/fix o/b'], bot),
				comments(7, newReply('/fix o/b')),
				comments(9, ['/fix o/a'], 'maintainer'),
				[
					{ id: 10, body: '/fix o/c', user: null },
					{ id: 11, node_id: 'IC_11', user: null }, // eslint-disable-line camelcase
				],
				comments(12, newReply('/fix o/c')),
				[{ id: 13, node_id: 'IC_13', user: { login: bot } }], // eslint-disable-line camelcase
			),
			authors,
		),
		[],
		'never one answered only by a reply’s later part found on its own, a reply saying it was invalid or who may run commands, the merge queue’s, or an empty comment; nor the App’s own comment; nor one after the reply; nor one without a node ID',
	);

	t.end();
});

/**
 * A reply table's row about `repository`, saying `outcome`.
 * @type {(repository: string, outcome: string) => string}
 */
function row(repository, outcome) {
	return `| \`${repository}\` | ${outcome} |`;
}

/** @type {(repository: string, number: number) => string} */
function prURL(repository, number) {
	return `${server}/${repository}/pull/${number}`;
}

test('settleable', (t) => {
	const authors = new Set([bot, legacy]);
	/** @type {(...lists: IssueComment[][]) => { ids: string[], prs: { repository: string, number: number }[] }[]} */
	function settle(...lists) {
		return settleable(thread(...lists), authors, server);
	}

	t.deepEqual(
		settle(
			comments(1, newReply('/fix o/a o/b', 2, [row('o/a', `created ${prURL('O/A', 1)}`), row('o/b', `already up to date: ${prURL('o/b', 2)}`)])),
			comments(3, newReply('/merge o/a o/b', 1, [row('o/a', `merged ${prURL('o/a', 1)}`), row('o/b', 'nothing to merge')])),
			comments(4, queueReply(['o/a', 'o/b'])),
		),
		[
			{
				ids: ['IC_1', 'IC_2'],
				prs: [{ repository: 'o/a', number: 1 }, { repository: 'o/b', number: 2 }],
			},
			{ ids: ['IC_3'], prs: [{ repository: 'o/a', number: 1 }] },
			{ ids: ['IC_4'], prs: [{ repository: 'o/a', number: 700 }, { repository: 'o/b', number: 701 }] },
		],
		'a reply about any number of repositories, every part of it, with the PRs it links to, each once; the merge queue’s too',
	);

	t.deepEqual(
		settle(
			comments(1, newReply('/fix o/a o/b', 1, [row('o/a', `created ${prURL('o/a', 1)}`), row('o/b', 'failed: `oops`')])),
			comments(2, newReply('/fix o/b', 1, [row('o/b', 'nothing to fix')])),
			comments(3, newReply('/dry-run fix o/c', 1, [row('o/c', 'failed: `oops`')])),
			comments(4, newReply('/dry-run fix o/c o/d', 1, [row('o/c', 'would create a PR'), row('o/d', 'nothing to fix')])),
			comments(5, newReply('/dry-run fix o/e', 1, [row('o/e', 'failed: `oops`')])),
			comments(6, newReply('/fix o/e', 1, [row('o/e', 'changed: x')])),
		),
		[
			{ ids: ['IC_1'], prs: [{ repository: 'o/a', number: 1 }] },
			{ ids: ['IC_3'], prs: [] },
			{ ids: ['IC_5'], prs: [] },
		],
		'one whose every failed repository a later reply of the same verb tries again, with any outcome: a real run’s by a later real run, and a dry run’s by a later dry or real run; never one with only nothing to do, nor one saying what a dry run would do',
	);

	t.deepEqual(
		settle(
			comments(1, newReply('/fix o/a o/b', 1, [row('o/a', `created ${prURL('o/a', 1)}`), row('o/b', 'failed: `oops`')])),
			comments(2, newReply('/dry-run fix o/b', 1, [row('o/b', 'nothing to fix')])),
			comments(3, newReply('/merge o/b', 1, [row('o/b', 'nothing to merge')])),
			comments(4, newReply('/fix o/c', 1, [row('o/c', 'failed: `oops`')])),
			comments(5, newReply('/fix o/d', 1, [row('o/d', 'nothing to fix')])),
		),
		[],
		'never one with a failure that no later reply of the same verb tries again: only a dry run, or another verb, or nothing at all',
	);

	t.deepEqual(
		settle(
			comments(1, newReply('/dry-run fix o/a o/b', 1, [row('o/a', 'would create a PR'), row('o/b', 'failed: `oops`')])),
			comments(2, newReply('/dry-run fix o/c', 1, [row('o/c', `would update ${prURL('o/c', 3)}`)])),
			comments(3, newReply('/dry-run merge o/c', 1, [row('o/c', `would merge ${prURL('o/c', 3)}`)])),
			comments(4, newReply('/fix o/d', 1, [row('o/d', 'would change: x')])),
			comments(5, newReply('/fix o/d', 1, [row('o/d', 'nothing to fix')])),
			comments(6, newReply('/fix o/d', 1, [row('o/d', 'changed: x')])),
			comments(7, newReply('/fix o/e', 1, [row('o/e', 'opened a PR')])),
			comments(8, newReply('/fix o/e', 1, [row('o/e', 'created https://example.com/o/e/pull/1')])),
			comments(9, ['Unknown filters: `o/a`. Nothing was done.']),
			comments(10, newReply('/dry-run fix o/a o/b', 1, [row('o/a', 'nothing to fix'), row('o/b', 'nothing to fix')])),
			[{ id: 11, node_id: 'IC_11', user: { login: bot } }], // eslint-disable-line camelcase
		),
		[],
		'never one with a row saying what a dry run would do, or what isn’t known (or with a PR on another server), even with failures tried again since; nor one with only nothing to do, nor one with no table, nor an empty one',
	);

	const [first, second] = newReply('/fix o/a o/b', 2, [row('o/a', `created ${prURL('o/a', 1)}`)]);
	t.deepEqual(
		settle(
			comments(1, [first]),
			comments(2, newReply('/fix o/c', 1, [row('o/c', `created ${prURL('o/c', 3)}`)])),
			comments(3, [second]),
			comments(4, newReply('/merge o/d', 1, [`| \`o/d\` | not merged ${prURL('o/d', 4)}: one line`, 'and another |'])),
		),
		[{ ids: ['IC_2'], prs: [{ repository: 'o/c', number: 3 }] }],
		'never a reply without all its parts, nor a part found on its own, since what’s in the rest isn’t known; nor one with a row a line break cut',
	);

	t.end();
});

/**
 * A GraphQL request's `body`, as the App sends it.
 * @type {(body: unknown) => GraphQLBody}
 */
function graphQL(body) {
	return /** @type {GraphQLBody} */ (body);
}

/**
 * How the mocked API answers: the issue's `comments` (or `listStatus`, failing that), each PR's state (`pulls`, keyed by `owner/name#number`, or a status, failing that; unspecified, `closed`), the App's open PRs in a repository (`open`, keyed by `owner/name`, or a status, failing that), which comments are already `minimized`, and whether looking them up (`nodesStatus`) or hiding each (`fails`, by node id, with those GraphQL errors) fails.
 * @type {(t: Test, scenario: {
 *   comments?: IssueComment[],
 *   listStatus?: number,
 *   pulls?: Record<string, string | number>,
 *   open?: Record<string, { number: number, head: { ref: string, repo: { full_name: string } }, user: { login: string } }[] | number>,
 *   minimized?: string[],
 *   nodesStatus?: number,
 *   fails?: Record<string, unknown[]>,
 * }) => Recorded[]}
 */
function mockAPI(
	t,
	{
		comments: listed = [],
		listStatus,
		pulls = {},
		open = {},
		minimized = [],
		nodesStatus,
		fails = {},
	},
) {
	nock.disableNetConnect();
	/** @type {Recorded[]} */
	const requests = [];
	const scope = nock('https://api.github.com').persist();
	/** @type {(handler: (request: { path: string, body: unknown }) => [number, unknown]) => (req: Request) => Promise<[number, unknown]>} */
	function handle(handler) {
		return async (req) => {
			const url = new URL(req.url);
			const text = await req.text();
			/** @type {unknown} */
			const body = text ? JSON.parse(text) : null;
			const path = `${url.pathname}${url.search}`;
			requests.push({
				method: req.method,
				path,
				body,
			});
			return handler({ path, body });
		};
	}
	scope.get(/^\/repos\/o\/r\/issues\/9\/comments\?/).reply(handle(() => (listStatus ? [listStatus, { message: 'Not Found: tape-testing/tape' }] : [200, listed])));
	scope.get(/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/).reply(handle(({ path }) => {
		const state = pulls[`${repoOf(path)}#${path.split('/')[5]}`] ?? 'closed';
		return typeof state === 'number' ? [state, { message: `Not Found: ${repoOf(path)}` }] : [200, { state }];
	}));
	scope.get(/^\/repos\/[^/]+\/[^/]+\/pulls\?/).reply(handle(({ path }) => {
		const prs = open[repoOf(path)] ?? [];
		if (typeof prs === 'number') {
			return [prs, { message: `Server Error: ${repoOf(path)}` }];
		}
		const head = new URLSearchParams(path.split('?')[1]).get('head');
		return [200, prs.filter((pr) => `${repoOf(path).split('/')[0]}:${pr.head.ref}` === head)];
	}));
	scope.post('/graphql').reply(handle(({ body }) => {
		const { query, variables } = graphQL(body);
		if (query.includes('nodes(')) {
			if (nodesStatus) {
				return [nodesStatus, { message: 'Server Error: tape-testing/tape' }];
			}
			const { ids = [] } = variables;
			return [200, { data: { nodes: ids.map((id) => ({ id, isMinimized: minimized.includes(id) })) } }];
		}
		const failed = fails[variables.id ?? ''];
		return failed
			? [200, { data: { minimizeComment: null }, errors: failed }]
			: [200, { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } }];
	}));
	t.teardown(() => {
		nock.cleanAll();
		nock.enableNetConnect();
	});
	return requests;
}

/** @type {(requests: Recorded[]) => [string, string][]} */
function hidden(requests) {
	return requests.flatMap((r) => {
		if (r.path !== '/graphql') {
			return [];
		}
		const { query, variables: { id, classifier } } = graphQL(r.body);
		/** @type {[string, string][]} */
		const minimized = query.includes('minimizeComment') ? [[String(id), String(classifier)]] : [];
		return minimized;
	});
}

/** @type {(requests: Recorded[]) => string[]} */
function pullRequests(requests) {
	return requests.filter((r) => (/\/pulls/).test(r.path)).map((r) => r.path);
}

/**
 * Sweeps issue 9 of `o/r`, returning how many it hid as each, and what it logged.
 * @type {(options?: { dryRun?: boolean, serverURL?: string }) => Promise<{ count: { outdated: number, resolved: number }, stdout: string }>}
 */
async function sweep({ dryRun = false, serverURL } = {}) {
	let stdout = '';
	const { write } = process.stdout;
	const { GITHUB_SERVER_URL } = process.env;
	if (serverURL) {
		process.env.GITHUB_SERVER_URL = serverURL;
	} else {
		delete process.env.GITHUB_SERVER_URL;
	}
	process.stdout.write = function (/** @type {string} */ chunk) {
		stdout += String(chunk);
		return true;
	};
	try {
		const count = await sweepReport({
			octokit: getOctokit('ghs_test'),
			owner: 'o',
			repo: 'r',
			number: 9,
			bot,
			dryRun,
		});
		return { count, stdout };
	} finally {
		process.stdout.write = write;
		if (typeof GITHUB_SERVER_URL === 'string') {
			process.env.GITHUB_SERVER_URL = GITHUB_SERVER_URL;
		} else {
			delete process.env.GITHUB_SERVER_URL;
		}
	}
}

// what's on the report: tape-testing/tape's only App PR, #625, is closed; ljharb/qs's #3 is still open
const tapeRow = [`| \`tape-testing/tape\` | opened ${server}/tape-testing/tape/pull/625 |`];
const report = thread(
	comments(1, ['/dry-run fix tape-testing/tape'], 'maintainer'),
	comments(2, newReply('/dry-run fix tape-testing/tape', 1, ['| `tape-testing/tape` | would open a PR |'])),
	comments(3, ['/fix tape-testing/tape'], 'maintainer'),
	comments(4, newReply('/fix tape-testing/tape', 1, tapeRow)),
	comments(5, ['/merge tape-testing/tape ljharb/qs'], 'maintainer'),
	comments(6, newReply('/merge tape-testing/tape ljharb/qs', 1, tapeRow)),
	comments(7, ['/dry-run merge ljharb/qs'], 'maintainer'),
	comments(8, newReply('/dry-run merge ljharb/qs', 1, [`| \`ljharb/qs\` | would queue ${server}/ljharb/qs/pull/3 |`])),
	comments(9, ['/merge ljharb/qs'], 'maintainer'),
	comments(10, newReply('/merge ljharb/qs', 1, [`| \`ljharb/qs\` | not merged ${server}/ljharb/qs/pull/3: its checks failed (see below) |`])),
	comments(11, newReply('/merge ljharb/qs', 1, [`| \`ljharb/qs\` | not merged ${server}/ljharb/qs/pull/3: its checks failed (see below) |`])),
	comments(12, ['/dry-run fix ljharb/other'], 'maintainer'),
	comments(13, newReply('/dry-run fix ljharb/other', 1, ['| `ljharb/other` | would open a PR |'])),
);

test('sweepReport', (t) => {
	t.test('hides what’s only about a repository whose PRs are all closed as resolved, and replies later ones make outdated as outdated', async (st) => {
		const requests = mockAPI(st, { comments: report, pulls: { 'ljharb/qs#3': 'open' } });
		const { count, stdout } = await sweep({ serverURL: server });
		st.deepEqual(count, { outdated: 2, resolved: 8 }, 'saying how many it hid as each');
		st.deepEqual(
			hidden(requests),
			[
				['IC_1', 'RESOLVED'],
				['IC_2', 'RESOLVED'],
				['IC_3', 'RESOLVED'],
				['IC_4', 'RESOLVED'],
				['IC_8', 'OUTDATED'],
				['IC_10', 'OUTDATED'],
				['IC_5', 'RESOLVED'],
				['IC_7', 'RESOLVED'],
				['IC_9', 'RESOLVED'],
				['IC_12', 'RESOLVED'],
			],
			'every comment only about tape-testing/tape (but what’s about another repository too), once, as resolved; and, of the App’s replies, a superseded dry run’s, and the earlier of the same real one’s posted twice, as outdated, never the latest one’s, nor anything about a repository with an open PR as resolved, nor what’s only about a repository no PR is named for; then every other command the App has answered, as resolved',
		);
		st.deepEqual(
			pullRequests(requests),
			[
				'/repos/tape-testing/tape/pulls/625',
				`/repos/tape-testing/tape/pulls?head=tape-testing%3A${encodeURIComponent(fixBranch)}&state=open&per_page=100`,
				'/repos/tape-testing/tape/pulls?head=tape-testing%3Aactions-lock%2Frelock&state=open&per_page=100',
				`/repos/tape-testing/tape/pulls?head=tape-testing%3A${encodeURIComponent(readmeBranch)}&state=open&per_page=100`,
				'/repos/ljharb/qs/pulls/3',
			],
			'reading only the PRs named, each once, however many replies link to it, and the App’s open PRs only where every one named is closed',
		);
		st.equal(
			stdout,
			'hid 2 of the App’s replies on the report that later replies make outdated, as outdated\nhid 4 comments on the report about a repository whose PRs the App has all closed or merged, as resolved\nhid 4 commands on the report that the App has answered, as resolved\n',
			'logging only how many',
		);
		st.notOk((/tape|qs|other/).test(stdout), 'never naming a repository');
	});

	t.test('a repository where the App still has an open PR isn’t resolved', async (st) => {
		const requests = mockAPI(st, {
			comments: report,
			pulls: { 'ljharb/qs#3': 'open' },
			open: {
				'tape-testing/tape': [
					{
						number: 630,
						head: { ref: fixBranch, repo: { full_name: 'tape-testing/tape' } }, // eslint-disable-line camelcase
						user: { login: bot },
					},
				],
			},
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 3, resolved: 6 }, 'hiding nothing as resolved but the commands the App has answered');
		st.deepEqual(
			hidden(requests),
			[
				['IC_2', 'OUTDATED'],
				['IC_8', 'OUTDATED'],
				['IC_10', 'OUTDATED'],
				['IC_1', 'RESOLVED'],
				['IC_3', 'RESOLVED'],
				['IC_5', 'RESOLVED'],
				['IC_7', 'RESOLVED'],
				['IC_9', 'RESOLVED'],
				['IC_12', 'RESOLVED'],
			],
			'but still hiding replies later ones make outdated, and those commands',
		);
		st.equal(stdout, 'hid 3 of the App’s replies on the report that later replies make outdated, as outdated\nhid 6 commands on the report that the App has answered, as resolved\n', 'logging how many');
	});

	t.test('one the App’s replies name no PR of isn’t resolved', async (st) => {
		const requests = mockAPI(st, {
			comments: thread(
				comments(1, ['/dry-run fix tape-testing/tape'], 'maintainer'),
				comments(2, newReply('/dry-run fix tape-testing/tape', 1, ['| `tape-testing/tape` | would open a PR |'])),
				comments(3, newReply('/fix tape-testing/tape', 1, [`| \`tape-testing/tape\` | opened ${server}/tape-testing/tape/pull/625 |`]), 'mallory'),
			),
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 1 }, 'hiding nothing as resolved but the command the App has answered');
		st.deepEqual(pullRequests(requests), [], 'reading no PR');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'hiding only that command');
		st.equal(stdout, 'hid 1 command on the report that the App has answered, as resolved\n', 'logging only that');
	});

	t.test('skips what’s already hidden', async (st) => {
		const requests = mockAPI(st, {
			comments: report,
			pulls: { 'ljharb/qs#3': 'open' },
			minimized: [
				'IC_1',
				'IC_2',
				'IC_8',
			],
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 1, resolved: 6 }, 'counting only what it hid');
		st.deepEqual(
			hidden(requests).map(([id]) => id),
			[
				'IC_3',
				'IC_4',
				'IC_10',
				'IC_5',
				'IC_7',
				'IC_9',
				'IC_12',
			],
			'hiding the rest',
		);
		st.equal(stdout, 'hid 1 of the App’s replies on the report that later replies make outdated, as outdated\nhid 2 comments on the report about a repository whose PRs the App has all closed or merged, as resolved\nhid 4 commands on the report that the App has answered, as resolved\n', 'logging how many');
	});

	t.test('a dry run hides nothing, but says how many it would have', async (st) => {
		const requests = mockAPI(st, { comments: report, pulls: { 'ljharb/qs#3': 'open' } });
		const { count, stdout } = await sweep({ dryRun: true });
		st.deepEqual(count, { outdated: 2, resolved: 8 }, 'counting what it would have hidden');
		st.deepEqual(hidden(requests), [], 'hiding nothing');
		st.equal(stdout, 'dry run: would have hidden 2 of the App’s replies on the report that later replies make outdated, as outdated\ndry run: would have hidden 4 comments on the report about a repository whose PRs the App has all closed or merged, as resolved\ndry run: would have hidden 4 commands on the report that the App has answered, as resolved\n', 'logging how many');
	});

	t.test('one comment, resolved', async (st) => {
		const requests = mockAPI(st, { comments: thread(comments(1, queueReply(['tape-testing/tape']))) });
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 1 }, 'counting it');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'hiding it');
		st.equal(stdout, 'hid 1 comment on the report about a repository whose PRs the App has all closed or merged, as resolved\n', 'logging it');
	});

	t.test('nothing to hide', async (st) => {
		const requests = mockAPI(st, { comments: thread(comments(1, newReply('/fix o/a'))) });
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 0 }, 'hides nothing');
		st.deepEqual(requests.map((r) => r.method), ['GET'], 'without looking anything up');
		st.equal(stdout, '', 'logging nothing');
	});

	t.test('failures only warn, never naming a repository or a comment', async (st) => {
		mockAPI(st, { listStatus: 404 });
		const unread = await sweep();
		st.deepEqual(unread.count, { outdated: 0, resolved: 0 }, 'hiding nothing when the comments can’t be read');
		st.equal(unread.stdout, '::warning::could not read the comments on the report, to hide those that are outdated or resolved (HTTP 404)\n', 'warning');

		nock.cleanAll();
		const unchecked = mockAPI(st, { comments: report, pulls: { 'ljharb/qs#3': 404 } });
		const checks = await sweep();
		st.deepEqual(checks.count, { outdated: 2, resolved: 8 }, 'hiding the rest, when a repository’s PRs can’t be read');
		st.deepEqual(hidden(unchecked).filter(([id]) => id === 'IC_11'), [], 'and none of the App’s replies about it');
		st.deepEqual(pullRequests(unchecked).filter((path) => path === '/repos/ljharb/qs/pulls/3'), ['/repos/ljharb/qs/pulls/3'], 'having tried to read it only once');
		st.equal(checks.stdout, '::warning::could not tell whether the App has any PRs still open in 1 of the repositories that comments on the report are only about, so nothing only about those is hidden as resolved (HTTP 404)\n::warning::could not tell whether 1 of the PRs that the App’s replies on the report link to are closed or merged, so no reply linking to one is hidden as resolved (HTTP 404)\nhid 2 of the App’s replies on the report that later replies make outdated, as outdated\nhid 4 comments on the report about a repository whose PRs the App has all closed or merged, as resolved\nhid 4 commands on the report that the App has answered, as resolved\n', 'warning');

		nock.cleanAll();
		mockAPI(st, {
			comments: report,
			pulls: { 'ljharb/qs#3': 'open' },
			open: { 'tape-testing/tape': 500 },
		});
		const listing = await sweep();
		st.deepEqual(listing.count, { outdated: 3, resolved: 6 }, 'or when its open PRs can’t be listed');
		st.match(listing.stdout, /^::warning::could not tell whether the App has any PRs still open in 1 of the repositories that comments on the report are only about, so nothing only about those is hidden as resolved \(HTTP 500\)\n/, 'warning');

		nock.cleanAll();
		mockAPI(st, { comments: report, nodesStatus: 502 });
		const lookup = await sweep();
		st.deepEqual(lookup.count, { outdated: 0, resolved: 0 }, 'hiding nothing when they can’t be looked up');
		st.equal(lookup.stdout, '::warning::could not read the comments on the report, to hide those that are outdated or resolved (HTTP 502)\n', 'warning');

		nock.cleanAll();
		const failing = mockAPI(st, {
			comments: report,
			pulls: { 'ljharb/qs#3': 'open' },
			fails: {
				IC_1: [{ type: 'FORBIDDEN', message: 'tape-testing/tape IC_1' }],
				IC_8: [{ message: 'ljharb/qs IC_8' }],
			},
		});
		const hiding = await sweep();
		st.deepEqual(hiding.count, { outdated: 1, resolved: 7 }, 'hiding the rest, when some can’t be hidden');
		st.equal(hidden(failing).length, 10, 'having tried every one');
		st.equal(hiding.stdout, '::warning::could not hide 2 of the comments on the report that are outdated or resolved (FORBIDDEN)\nhid 1 of the App’s replies on the report that later replies make outdated, as outdated\nhid 3 comments on the report about a repository whose PRs the App has all closed or merged, as resolved\nhid 4 commands on the report that the App has answered, as resolved\n', 'warning');

		[unread, checks, listing, lookup, hiding].forEach(({ stdout }) => {
			st.notOk((/tape|qs|other|IC_/).test(stdout), 'never naming a repository or a comment');
		});
	});

	t.test('a failure with nothing to say about it only warns that it failed', async (st) => {
		mockAPI(st, {
			comments: thread(comments(1, newReply('/fix o/a')), comments(2, newReply('/fix o/a'))),
			fails: { IC_1: [{ message: 'something went wrong with o/a' }] },
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 0 }, 'hiding nothing');
		st.equal(stdout, '::warning::could not hide 1 of the comments on the report that are outdated or resolved\n', 'warning, without anything GitHub said');
	});

	t.end();
});

test('sweepReport: replies with nothing left to act on, and answered commands', (t) => {
	const settledLog = 'of the App’s replies on the report with nothing left to act on (every PR they link to closed or merged, and every repository they said failed tried again since), as resolved';
	// a reply in two parts, about two repositories, whose PRs are o/a#1 and o/b#2
	const multi = thread(
		comments(1, ['/fix o/a o/b'], 'maintainer'),
		comments(2, newReply('/fix o/a o/b', 2, [row('o/a', `created ${prURL('o/a', 1)}`), row('o/b', `updated ${prURL('o/b', 2)}`)])),
	);

	t.test('a reply whose every PR, in any repository, is closed or merged is hidden as resolved, every part of it', async (st) => {
		const requests = mockAPI(st, { comments: multi });
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 3 }, 'counting each');
		st.deepEqual(
			hidden(requests),
			[
				['IC_2', 'RESOLVED'],
				['IC_3', 'RESOLVED'],
				['IC_1', 'RESOLVED'],
			],
			'and the command it answered, after it',
		);
		st.deepEqual(pullRequests(requests), ['/repos/o/a/pulls/1', '/repos/o/b/pulls/2'], 'reading each PR');
		st.equal(stdout, `hid 2 ${settledLog}\nhid 1 command on the report that the App has answered, as resolved\n`, 'logging only how many');
	});

	t.test('one with a PR still open isn’t', async (st) => {
		const requests = mockAPI(st, { comments: multi, pulls: { 'o/a#1': 'open' } });
		const { count } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 1 }, 'hiding only the command');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'that it answered');
		st.deepEqual(pullRequests(requests), ['/repos/o/a/pulls/1'], 'reading no further than its first PR still open');
	});

	t.test('a failure is tried again by a later run of the same verb: a real run’s only by a real run', async (st) => {
		const failed = thread(
			comments(1, ['/fix o/a o/b'], 'maintainer'),
			comments(2, newReply('/fix o/a o/b', 1, [row('o/a', `created ${prURL('o/a', 1)}`), row('o/b', 'failed: `oops`')])),
		);
		const retried = mockAPI(st, {
			comments: thread(
				failed,
				comments(3, ['/fix o/b o/c'], 'maintainer'),
				comments(4, newReply('/fix o/b o/c', 1, [row('o/b', 'nothing to fix'), row('o/c', 'nothing to fix')])),
			),
		});
		const { count } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 3 }, 'hiding the reply, once its PRs are closed and its failures tried again');
		st.deepEqual(
			hidden(retried),
			[
				['IC_2', 'RESOLVED'],
				['IC_1', 'RESOLVED'],
				['IC_3', 'RESOLVED'],
			],
			'but never the later reply with nothing to do',
		);

		nock.cleanAll();
		const dry = mockAPI(st, {
			comments: thread(
				failed,
				comments(3, ['/dry-run fix o/b'], 'maintainer'),
				comments(4, newReply('/dry-run fix o/b', 1, [row('o/b', 'nothing to fix')])),
			),
		});
		st.deepEqual((await sweep()).count, { outdated: 0, resolved: 2 }, 'never by a later dry run');
		st.deepEqual(hidden(dry).map(([id]) => id), ['IC_1', 'IC_3'], 'hiding only the commands');
		st.deepEqual(pullRequests(dry), [], 'reading no PR of a reply that isn’t done');

		nock.cleanAll();
		const unretried = mockAPI(st, { comments: failed });
		st.deepEqual((await sweep()).count, { outdated: 0, resolved: 1 }, 'nor while it isn’t tried again');
		st.deepEqual(hidden(unretried).map(([id]) => id), ['IC_1'], 'hiding only the command');
	});

	t.test('a dry run’s failure is tried again by a later dry or real run', async (st) => {
		const requests = mockAPI(st, {
			comments: thread(
				comments(1, ['/dry-run fix o/a o/b'], 'maintainer'),
				comments(2, newReply('/dry-run fix o/a o/b', 1, [row('o/a', 'nothing to fix'), row('o/b', 'failed: `oops`')])),
				comments(3, ['/dry-run fix o/b o/c'], 'maintainer'),
				comments(4, newReply('/dry-run fix o/b o/c', 1, [row('o/b', 'failed: `oops`'), row('o/c', 'nothing to fix')])),
				comments(5, ['/fix o/a o/b'], 'maintainer'),
				comments(6, newReply('/fix o/a o/b', 1, [row('o/a', 'nothing to fix'), row('o/b', `created ${prURL('o/b', 2)}`)])),
			),
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 6 }, 'hiding every reply, and every command, as resolved');
		st.deepEqual(
			hidden(requests),
			[
				['IC_2', 'RESOLVED'],
				['IC_4', 'RESOLVED'],
				['IC_6', 'RESOLVED'],
				['IC_1', 'RESOLVED'],
				['IC_3', 'RESOLVED'],
				['IC_5', 'RESOLVED'],
			],
			'even a dry run’s reply a later real run’s makes outdated, which isn’t also hidden as outdated',
		);
		st.equal(stdout, `hid 3 ${settledLog}\nhid 3 commands on the report that the App has answered, as resolved\n`, 'logging how many');
	});

	t.test('what’s still left to act on is never hidden as resolved', async (st) => {
		const requests = mockAPI(st, {
			comments: thread(
				comments(1, ['/dry-run fix o/a o/b'], 'maintainer'),
				comments(2, newReply('/dry-run fix o/a o/b', 1, [row('o/a', 'would create a PR'), row('o/b', 'failed: `oops`')])),
				comments(3, ['/dry-run fix o/b o/c'], 'maintainer'),
				comments(4, newReply('/dry-run fix o/b o/c', 1, [row('o/b', 'nothing to fix'), row('o/c', 'would change: x')])),
				comments(5, ['/fix o/d o/e'], 'maintainer'),
				comments(6, newReply('/fix o/d o/e', 1, [row('o/d', 'nothing to fix'), row('o/e', 'changed: x')])),
			),
		});
		const { count } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 3 }, 'hiding only the commands');
		st.deepEqual(hidden(requests).map(([id]) => id), ['IC_1', 'IC_3', 'IC_5'], 'never a reply saying what a dry run would do, nor one with only nothing to do');
		st.deepEqual(pullRequests(requests), [], 'reading no PR');
	});

	t.test('the merge queue’s reply about several repositories, all merged', async (st) => {
		const requests = mockAPI(st, { comments: thread(comments(1, queueReply(['o/a', 'o/b']))) });
		st.deepEqual((await sweep()).count, { outdated: 0, resolved: 1 }, 'is hidden as resolved');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'once its PRs are');
		st.deepEqual(pullRequests(requests), ['/repos/o/a/pulls/700', '/repos/o/b/pulls/701'], 'which are read');
	});

	t.test('each PR is read once, and never for a reply already hidden', async (st) => {
		const twice = thread(
			comments(1, newReply('/fix o/a o/b', 1, [row('o/a', `created ${prURL('o/a', 1)}`), row('o/b', 'nothing to fix')])),
			comments(2, newReply('/merge o/a o/b', 1, [row('o/a', `merged ${prURL('o/a', 1)}`), row('o/b', 'nothing to merge')])),
			comments(3, newReply('/merge o/a o/b', 1, [row('o/a', `already merged ${prURL('o/a', 1)}`), row('o/b', 'nothing to merge')])),
		);
		const requests = mockAPI(st, { comments: twice });
		st.deepEqual((await sweep()).count, { outdated: 0, resolved: 3 }, 'hiding each, as resolved, rather than as outdated');
		st.deepEqual(pullRequests(requests), ['/repos/o/a/pulls/1'], 'reading their PR only once');

		nock.cleanAll();
		const hiddenAlready = mockAPI(st, {
			comments: twice,
			minimized: [
				'IC_1',
				'IC_2',
				'IC_3',
			],
		});
		st.deepEqual((await sweep()).count, { outdated: 0, resolved: 0 }, 'hiding nothing already hidden');
		st.deepEqual(pullRequests(hiddenAlready), [], 'nor reading its PRs');
	});

	t.test('a PR that can’t be read only warns, and the reply isn’t hidden', async (st) => {
		const requests = mockAPI(st, { comments: multi, pulls: { 'o/b#2': 404 } });
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 1 }, 'hiding only the command');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'not the reply');
		st.equal(stdout, '::warning::could not tell whether 1 of the PRs that the App’s replies on the report link to are closed or merged, so no reply linking to one is hidden as resolved (HTTP 404)\nhid 1 command on the report that the App has answered, as resolved\n', 'warning');
		st.notOk((/o\/[ab]|IC_/).test(stdout), 'never naming a repository or a comment');
	});

	t.test('a dry run hides nothing, but says how many it would have', async (st) => {
		const requests = mockAPI(st, { comments: multi });
		const { count, stdout } = await sweep({ dryRun: true });
		st.deepEqual(count, { outdated: 0, resolved: 3 }, 'counting them');
		st.deepEqual(hidden(requests), [], 'hiding nothing');
		st.equal(stdout, `dry run: would have hidden 2 ${settledLog}\ndry run: would have hidden 1 command on the report that the App has answered, as resolved\n`, 'logging how many');
	});

	t.test('failing to hide some only warns', async (st) => {
		const requests = mockAPI(st, {
			comments: multi,
			fails: {
				IC_1: [{ type: 'FORBIDDEN', message: 'o/a IC_1' }],
				IC_3: [{ type: 'FORBIDDEN', message: 'o/b IC_3' }],
			},
		});
		const { count, stdout } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 1 }, 'counting only what it hid');
		st.equal(hidden(requests).length, 3, 'having tried every one');
		st.equal(stdout, `::warning::could not hide 2 of the comments on the report that are outdated or resolved (FORBIDDEN)\nhid 1 ${settledLog}\n`, 'warning');
	});

	t.test('a command already hidden isn’t waiting on a reply', async (st) => {
		const requests = mockAPI(st, {
			comments: thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['Unknown filters: `o/a`. Nothing was done.']),
				comments(3, ['/fix o/a'], 'maintainer'),
				[
					{
						id: 4,
						node_id: 'IC_4', // eslint-disable-line camelcase
						body: '/fix o/a',
						user: null,
					},
				],
				comments(5, newReply('/fix o/a')),
			),
			minimized: ['IC_1'],
		});
		const { count } = await sweep();
		st.deepEqual(count, { outdated: 0, resolved: 0 }, 'so, with another of the same command waiting, from a deleted account, none is hidden');
		st.deepEqual(hidden(requests), [], 'hiding nothing');
	});

	t.test('so a reply from before replies named their command can answer the only other one', async (st) => {
		const without = mockAPI(st, {
			comments: thread(
				comments(1, ['/fix o/a'], 'maintainer'),
				comments(2, ['Unknown filters: `o/a`. Nothing was done.']),
				comments(3, ['/fix o/a'], 'maintainer'),
				comments(5, newReply('/fix o/a')),
			),
			minimized: ['IC_1'],
		});
		const answered = await sweep();
		st.deepEqual(answered.count, { outdated: 0, resolved: 1 }, 'but, without it, the only one left that a reply from before replies named their command answers is');
		st.deepEqual(hidden(without), [['IC_3', 'RESOLVED']], 'that one');
	});

	t.end();
});
