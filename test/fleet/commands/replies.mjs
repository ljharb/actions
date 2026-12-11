import { createHash } from 'crypto';

import { getOctokit } from '@actions/github';
import nock from 'nock';
import test from 'tape';

import {
	aboutEach,
	aboutOnly,
	earlierReplies,
	hideEarlierReplies,
	hideResolved,
	identify,
	onlyAbout,
	queueReplyAbout,
	repliedTo,
	replyMarker,
	retries,
	supersedes,
	sweepReport,
	unmarked,
} from '../../../fleet/commands/replies.mjs';
import { parseCommand } from '../../../fleet/commands/syntax.mjs';
import { fixBranch, readmeBranch, relockBranch } from '../../../fleet/lib/branches.mjs';

/** @import { Test } from 'tape' */
/** @import { Run, IssueComment } from '../../../fleet/commands/replies.mjs' */
/** @typedef {{ method: string, path: string, body: any }} Recorded */

const bot = 'fleet-bot[bot]';
const runLink = 'see [the run](https://github.com/o/r/actions/runs/1)';

/**
 * A command, read as on either report, since a reply is found by its command whichever issue it's on.
 * @type {(line: string) => Run}
 */
function command(line) {
	const parsed = parseCommand(line, 'any');
	if (parsed.type !== 'fix' && parsed.type !== 'merge') {
		throw new TypeError(`not a command: ${line}`);
	}
	return parsed;
}

/**
 * The first line of a reply from before replies had a marker, as it was posted.
 * @type {(line: string) => string}
 */
function oldFirstLine(line) {
	const { type, dryRun } = command(line);
	if (dryRun) {
		return `\`${line}\` (a dry run, so nothing was changed${type === 'merge' ? ' or queued' : ''}; ${runLink}):`;
	}
	return `\`${line}\` (from each repository’s ${type === 'merge' ? '`fleet/workflows` and `actions-lock/relock` PRs by the App’s bot' : '`fleet/workflows` branch'}; ${runLink}):`;
}

/**
 * The parts of a reply from before replies had a marker, each as it was posted.
 * @type {(line: string, parts?: number) => string[]}
 */
function oldReply(line, parts = 1) {
	return Array.from({ length: parts }, (_, i) => [
		i === 0 ? `${oldFirstLine(line)}\n` : `_continued (${i + 1}/${parts})_\n`,
		'| Repository | Outcome |\n| --- | --- |\n| `o/a` | nothing |',
		i < parts - 1 ? `\n_continued below (${i + 2}/${parts})_` : '\nPrivate repositories matching these filters, if any, were also processed; nothing about them is shown here.',
	].join('\n'));
}

/**
 * The parts of a reply with a marker, each as it's posted.
 * @type {(line: string, parts?: number) => string[]}
 */
function newReply(line, parts = 1) {
	return oldReply(line, parts).map((body) => `${replyMarker(command(line))}\n${body}`);
}

/** @type {(id: number, body: string, login?: string) => IssueComment} */
function comment(id, body, login = bot) {
	return {
		id,
		node_id: `IC_${id}`, // eslint-disable-line camelcase
		body,
		user: { login },
	};
}

/**
 * Comments made of `bodies`, numbered from `first`, in order.
 * @type {(first: number, bodies: string[], login?: string) => IssueComment[]}
 */
function comments(first, bodies, login = bot) {
	return bodies.map((body, i) => comment(first + i, body, login));
}

test('identify and replyMarker', (t) => {
	t.deepEqual(identify(command('/fix LJHarb/QS rebase.yml, es-shims/*')), identify(command('/fix ES-Shims/* ljharb/qs Rebase.YML')), 'the same filters, in any order or case, are the same command');
	t.notDeepEqual(identify(command('/fix ljharb/*')), identify(command('/fix ljharb/* es-shims/*')), 'different filters are a different command');
	t.notDeepEqual(identify(command('/fix missing/*')), identify(command('/fix missing')), 'an account is never the same filter as a kind of discrepancy of the same name');
	t.equal(identify(command('/fix ljharb/* missing')).digest, createHash('sha256').update('ljharb missing').digest('hex'), 'any other account is digested by its name alone, as before accounts were written `owner/*`, so a marked reply from then is still to the same command');
	t.deepEqual(identify(command('/fix ljharb missing')), identify(command('/fix ljharb/* missing')), 'and a command from then, with a bare account, is read as the same command');
	t.equal(identify(command('/dry-run merge ljharb/*')).verb, 'merge', 'with its verb');
	t.equal(identify(command('/dry-run merge ljharb/*')).dryRun, true, 'and whether it’s a dry run');

	const marker = replyMarker(command('/dry-run merge tape-testing/tape'));
	t.match(marker, /^<!-- fleet:reply:dry-run:merge:[0-9a-f]{64} -->$/, 'a dry run’s marker says so, and has the verb, and a digest of the filters');
	t.notOk(marker.includes('tape'), 'never naming a filter');
	t.match(replyMarker(command('/fix ljharb/*')), /^<!-- fleet:reply:fix:[0-9a-f]{64} -->$/, 'a real run’s doesn’t');
	t.equal(replyMarker(command(`/fix ${Array.from({ length: 500 }, (_, i) => `owner/repository-${i}`).join(' ')}`)).length, marker.length - 'dry-run:merge'.length + 'fix'.length, 'and is as short however many filters there are');

	t.equal(unmarked(`${marker}\nthe reply`), 'the reply', 'unmarked removes the marker');
	t.equal(unmarked('the reply'), 'the reply', 'and leaves anything without one as it is');
	t.equal(unmarked(`x\n${marker}\nthe reply`), `x\n${marker}\nthe reply`, 'even with one later on');

	t.end();
});

test('repliedTo', (t) => {
	t.deepEqual(repliedTo(newReply('/dry-run merge tape-testing/tape')[0]), { ...identify(command('/dry-run merge tape-testing/tape')), marked: true }, 'a marked reply, by its marker');
	t.deepEqual(repliedTo(newReply('/fix ljharb/*', 2)[1]), { ...identify(command('/fix ljharb/*')), marked: true }, 'every part of one');
	t.deepEqual(repliedTo(`${replyMarker(command('/dry-run fix ljharb/*'), 77)}\nthe reply`), { ...identify(command('/dry-run fix ljharb/*')), marked: true, to: 77 }, 'with which comment it answers, when its marker says so');
	t.equal(unmarked(`${replyMarker(command('/fix ljharb/*'), 77)}\nthe reply`), 'the reply', 'which is hidden too');

	t.deepEqual(repliedTo(oldReply('/dry-run merge tape-testing/tape')[0]), { ...identify(command('/dry-run merge tape-testing/tape')), marked: false }, 'an unmarked dry run’s reply, by the command it quotes');
	t.deepEqual(repliedTo(oldReply('/merge Tape-Testing/tape')[0]), { ...identify(command('/merge tape-testing/tape')), marked: false }, 'an unmarked `/merge`’s');
	t.deepEqual(repliedTo(oldReply('/dry-run fix ljharb/* missing')[0]), { ...identify(command('/dry-run fix ljharb/* missing')), marked: false }, 'an unmarked `/dry-run fix`’s');
	t.deepEqual(repliedTo(oldReply('/fix ljharb/*')[0]), { ...identify(command('/fix ljharb/*')), marked: false }, 'an unmarked `/fix`’s');
	t.deepEqual(repliedTo(oldReply('/fix ljharb')[0]), { ...identify(command('/fix ljharb/*')), marked: false }, 'one quoting a bare account, from before accounts were written `owner/*`, is to the command with that account');

	t.equal(repliedTo(oldReply('/fix ljharb/*', 2)[1]), null, 'an unmarked reply’s later part, on its own, isn’t known to be one');
	t.equal(repliedTo('/dry-run merge tape-testing/tape'), null, 'nor is the command itself');
	t.equal(repliedTo('Unknown command: `/frob ljharb`. Nothing was done.'), null, 'nor a reply to an invalid command');
	t.equal(repliedTo('Only people with write access to this repository can run fleet commands, so nothing was done.'), null, 'nor one to someone who can’t run them');
	t.equal(repliedTo('The merge queue, as of [this run](https://example.com):'), null, 'nor the merge queue’s');
	t.equal(repliedTo('`/fix ljharb/*` is what I ran (a dry run, so nothing'), null, 'nor one that only quotes a command');
	t.equal(repliedTo('`/frob ljharb` (a dry run, so nothing was changed):'), null, 'nor one quoting what isn’t a command');
	t.equal(repliedTo('<!-- fleet:reply:frob:abc -->\nhi'), null, 'nor one with a marker that isn’t a reply’s');

	t.end();
});

test('supersedes', (t) => {
	const dry = identify(command('/dry-run merge ljharb/*'));
	const real = identify(command('/merge ljharb/*'));
	t.ok(supersedes(dry, dry), 'a dry run supersedes the same dry run');
	t.ok(supersedes(real, dry), 'a real run supersedes a dry run of it');
	t.ok(supersedes(real, real), 'a real run supersedes the same real run');
	t.notOk(supersedes(dry, real), 'a dry run never supersedes a real run, which says what was done');
	t.notOk(supersedes(identify(command('/dry-run fix ljharb/*')), dry), 'nor does another verb');
	t.notOk(supersedes(identify(command('/dry-run merge ljharb/* es-shims/*')), dry), 'nor do other filters');
	t.end();
});

test('retries', (t) => {
	const dry = identify(command('/dry-run fix ljharb/*'));
	const real = identify(command('/fix ljharb/*'));
	const otherDry = identify(command('/dry-run fix ljharb/qs'));
	const otherReal = identify(command('/fix ljharb/qs'));
	t.ok(retries(dry, dry), 'a dry run tries a dry run again');
	t.ok(retries(real, dry), 'as does a real run');
	t.ok(retries(real, real), 'a real run tries a real run again');
	t.notOk(retries(dry, real), 'a dry run never tries a real run again, which says what was done');
	t.ok(retries(otherDry, dry), 'whatever its filters');
	t.ok(retries(otherReal, real), 'whatever its filters, for a real run too');
	t.notOk(retries(otherDry, otherReal), 'but never a dry run a real run');
	t.notOk(retries(identify(command('/fix ljharb/*')), identify(command('/dry-run merge ljharb/*'))), 'nor another verb');
	t.notOk(retries(identify(command('/merge ljharb/*')), real), 'either way');
	t.end();
});

test('earlierReplies', (t) => {
	const dryMerge = command('/dry-run merge tape-testing/tape');
	t.deepEqual(
		earlierReplies(
			comments(1, ['/dry-run merge tape-testing/tape'], 'maintainer').concat(
				comments(2, oldReply('/dry-run merge tape-testing/tape', 3)),
				comments(5, ['/dry-run merge Tape-Testing/tape'], 'maintainer'),
				comments(6, newReply('/dry-run merge tape-testing/tape', 2)),
			),
			bot,
			dryMerge,
		),
		['IC_2', 'IC_3', 'IC_4', 'IC_6', 'IC_7'],
		'every part of each earlier reply to the same command, marked or not; never the commands',
	);
	t.deepEqual(
		earlierReplies(
			comments(1, oldReply('/dry-run merge tape-testing/tape', 2), 'FLEET-BOT[bot]').concat(
				comments(3, newReply('/dry-run merge tape-testing/tape'), 'mallory'),
				comments(4, oldReply('/dry-run merge tape-testing/tape'), 'mallory'),
				comments(5, newReply('/dry-run merge ljharb/qs', 2)),
				comments(7, oldReply('/dry-run merge ljharb/qs', 2)),
				comments(9, newReply('/dry-run fix tape-testing/tape')),
				comments(10, oldReply('/dry-run fix tape-testing/tape', 2)),
				comments(12, oldReply('/merge tape-testing/tape', 2)),
				comments(14, newReply('/merge tape-testing/tape')),
			),
			bot,
			dryMerge,
		),
		['IC_1', 'IC_2'],
		'the bot’s, however its login is cased; but nobody else’s, nor any to another command, nor any to a real run of it',
	);

	const [first, second, third] = oldReply('/dry-run merge tape-testing/tape', 3);
	t.deepEqual(
		earlierReplies(
			comments(1, [first, 'something else', second, third]).concat(
				comments(5, [oldReply('/dry-run merge ljharb/qs', 2)[0], second]),
				comments(7, [first, third]),
				comments(9, [oldReply('/dry-run merge tape-testing/tape', 2)[0], third]),
				comments(11, [first]),
				comments(12, ['thanks!'], 'maintainer'),
				comments(13, [second, third, second]),
			),
			bot,
			dryMerge,
		),
		[
			'IC_1',
			'IC_7',
			'IC_9',
			'IC_11',
			'IC_13',
			'IC_14',
		],
		'an unmarked reply’s later parts are only those right after it, among the bot’s comments, in order, of as many parts',
	);

	t.deepEqual(
		earlierReplies(comments(1, oldReply('/dry-run merge tape-testing/tape', 2)), bot, command('/merge tape-testing/tape')),
		['IC_1', 'IC_2'],
		'a real run hides a dry run’s reply',
	);
	t.deepEqual(
		earlierReplies(comments(1, newReply('/merge tape-testing/tape', 2).concat(oldReply('/merge tape-testing/tape', 2))), bot, command('/merge tape-testing/tape')),
		['IC_1', 'IC_2', 'IC_3', 'IC_4'],
		'and an earlier real run’s',
	);
	t.deepEqual(
		earlierReplies(
			[
				{ id: 1, body: oldReply('/dry-run merge tape-testing/tape')[0], user: { login: bot } },
				{ id: 2, user: null },
				{ id: 3, node_id: 'IC_3', user: { login: bot } }, // eslint-disable-line camelcase
			],
			bot,
			dryMerge,
		),
		[],
		'a comment without a node id, or without a body or an author, is left alone',
	);

	t.end();
});

test('onlyAbout', (t) => {
	t.ok(onlyAbout(command('/merge Tape-Testing/Tape'), 'tape-testing/tape'), 'a command naming only that repository');
	t.ok(onlyAbout(command('/dry-run fix tape-testing/tape tape-testing/* rebase.yml drifted'), 'tape-testing/tape'), 'however else its filters narrow it, including by its own account');
	t.notOk(onlyAbout(command('/merge tape-testing/tape ljharb/qs'), 'tape-testing/tape'), 'not one naming another repository too');
	t.notOk(onlyAbout(command('/merge tape-testing/tape ljharb/*'), 'tape-testing/tape'), 'nor another account');
	t.notOk(onlyAbout(command('/merge tape-testing/tape tape-testing/* ljharb/*'), 'tape-testing/tape'), 'even alongside its own');
	t.notOk(onlyAbout(command('/merge tape-testing/*'), 'tape-testing/tape'), 'nor one naming only its account');
	t.ok(onlyAbout(command('/merge tape-testing/tape tape-testing'), 'tape-testing/tape'), 'a command from before accounts were written `owner/*`, with its own account bare');
	t.notOk(onlyAbout(command('/merge tape-testing/tape ljharb'), 'tape-testing/tape'), 'or with another’s');
	t.notOk(onlyAbout(command('/merge ljharb/qs'), 'tape-testing/tape'), 'nor one about another repository');
	t.end();
});

test('aboutOnly', (t) => {
	const tape = new Set(['tape-testing/tape']);
	t.deepEqual(
		aboutOnly(
			comments(1, ['/dry-run merge tape-testing/tape'], 'maintainer').concat(
				comments(2, oldReply('/dry-run merge tape-testing/tape', 2)),
				comments(4, ['/fix Tape-Testing/tape rebase.yml'], 'someone'),
				comments(5, newReply('/fix tape-testing/tape rebase.yml')),
				comments(6, newReply('/dry-run fix tape-testing/tape rebase.yml')),
				comments(7, newReply('/fix tape-testing/tape')),
				comments(8, ['/merge tape-testing/tape ljharb/qs'], 'maintainer'),
				comments(9, newReply('/merge tape-testing/tape ljharb/qs')),
				comments(10, ['/merge ljharb/qs', 'thanks!', 'not a command: /merge tape-testing/tape'], 'maintainer'),
				comments(13, ['/merge tape-testing/tape']),
				[{ id: 14, body: '/merge tape-testing/tape', user: { login: 'maintainer' } }, { id: 15, user: null }],
			),
			bot,
			tape,
		),
		[
			'IC_1',
			'IC_2',
			'IC_3',
			'IC_4',
			'IC_5',
			'IC_13',
		],
		'every command only about it, by anyone (but one without a node id), and every part of the bot’s replies to one of those, in order; never a reply to a command that isn’t on the issue (a dry run, when only the real one is), nor anything about another repository too',
	);
	t.deepEqual(aboutOnly(comments(1, ['/merge tape-testing/tape']), bot, new Set()), [], 'about no repository, nothing');
	t.end();
});

/**
 * The parts of a reply of the merge queue's, with a row for each of `repositories` (split evenly between the parts, in order), each as it was posted.
 * @type {(repositories: string[], parts?: number) => string[]}
 */
function queueReply(repositories, parts = 1) {
	return Array.from({ length: parts }, (_, i) => [
		i === 0 ? 'The merge queue, as of [this run](https://github.com/o/r/actions/runs/1):\n' : `_continued (${i + 1}/${parts})_\n`,
		'| Repository | Outcome |\n| --- | --- |',
		repositories.slice(i * Math.ceil(repositories.length / parts), (i + 1) * Math.ceil(repositories.length / parts)).map((r) => `| \`${r}\` | merged https://github.com/${r}/pull/1 (queued by [this comment](https://github.com/o/r/issues/9#issuecomment-1)) |`).join('\n'),
		i < parts - 1 ? `\n_continued below (${i + 2}/${parts})_` : '\nPrivate repositories in the queue, if any, were also processed; nothing about them is shown here.',
	].join('\n'));
}

test('queueReplyAbout', (t) => {
	t.equal(queueReplyAbout(comments(1, queueReply(['Tape-Testing/tape']))), 'tape-testing/tape', 'a reply of the merge queue’s with only one repository’s rows is about it');
	t.equal(queueReplyAbout(comments(1, queueReply(['tape-testing/tape', 'tape-testing/tape'], 2))), 'tape-testing/tape', 'across all its parts');
	t.equal(queueReplyAbout(comments(1, queueReply(['tape-testing/tape', 'ljharb/qs'], 2))), null, 'but not one with another repository’s rows too, in any part');
	t.equal(queueReplyAbout(comments(1, queueReply([]))), null, 'nor one with no rows');
	t.equal(queueReplyAbout(comments(1, oldReply('/merge tape-testing/tape'))), null, 'nor a reply to a command');
	t.equal(queueReplyAbout([{ id: 1, user: null }]), null, 'nor a comment with no body');
	t.end();
});

test('aboutOnly: the merge queue’s replies', (t) => {
	t.deepEqual(
		aboutOnly(
			comments(1, queueReply(['tape-testing/tape', 'tape-testing/tape'], 2)).concat(
				comments(3, queueReply(['tape-testing/tape', 'ljharb/qs'])),
				comments(4, queueReply(['tape-testing/tape']), 'mallory'),
				comments(5, queueReply(['ljharb/qs'])),
				comments(6, queueReply(['Tape-Testing/Tape'])),
				[{ id: 7, body: queueReply(['tape-testing/tape'])[0], user: { login: bot } }],
			),
			bot,
			new Set(['tape-testing/tape']),
		),
		[
			'IC_1',
			'IC_2',
			'IC_6',
		],
		'every part of each of the bot’s merge queue replies only about it (but one without a node id); never one about another repository too, or only another one, nor anyone else’s',
	);
	t.end();
});

/**
 * How the mocked API answers: the issue's `comments` (or `listStatus`, failing that), which of them are already `minimized`, and whether looking them up (`nodesStatus`) or hiding each (`fails`, by node id, with those GraphQL errors) fails.
 * @type {(t: Test, scenario: { comments?: IssueComment[], listStatus?: number, minimized?: string[], nodesStatus?: number, fails?: Record<string, unknown[]> }) => Recorded[]}
 */
function mockAPI(
	t,
	{
		comments: listed = [],
		listStatus,
		minimized = [],
		nodesStatus,
		fails = {},
	},
) {
	nock.disableNetConnect();
	/** @type {Recorded[]} */
	const requests = [];
	const scope = nock('https://api.github.com').persist();
	/** @type {(handler: (body: any) => [number, unknown]) => (req: Request) => Promise<[number, unknown]>} */
	const handle = (handler) => async (req) => {
		const url = new URL(req.url);
		const text = await req.text();
		const body = text ? JSON.parse(text) : null;
		requests.push({
			method: req.method,
			path: `${url.pathname}${url.search}`,
			body,
		});
		return handler(body);
	};
	scope.get(/^\/repos\/o\/r\/issues\/9\/comments\?/).reply(handle(() => (listStatus ? [listStatus, { message: 'Not Found: o/secret' }] : [200, listed])));
	scope.post('/graphql').reply(handle(({ query, variables }) => {
		if (query.includes('nodes(')) {
			if (nodesStatus) {
				return [nodesStatus, { message: 'Server Error: o/secret' }];
			}
			/** @type {{ ids: string[] }} */
			const { ids } = variables;
			return [200, { data: { nodes: ids.map((id) => ({ id, isMinimized: minimized.includes(id) })) } }];
		}
		return fails[variables.id]
			? [200, { data: { minimizeComment: null }, errors: fails[variables.id] }]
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
	return requests.filter((r) => r.path === '/graphql' && r.body.query.includes('minimizeComment')).map((r) => [r.body.variables.id, r.body.variables.classifier]);
}

/**
 * Runs `hideEarlierReplies` on issue 9 of `o/r`, for a reply to `line` in comments `ours` (by the bot), to the command with node ID `answered`, returning how many it hid and what it logged.
 * @type {(line: string, ours: { id: number, author?: string }[], answered?: string) => Promise<{ count: number, stdout: string }>}
 */
async function hide(line, ours, answered) {
	let stdout = '';
	const { write } = process.stdout;
	process.stdout.write = function (/** @type {string} */ chunk) {
		stdout += String(chunk);
		return true;
	};
	try {
		const count = await hideEarlierReplies({
			octokit: getOctokit('ghs_test'),
			owner: 'o',
			repo: 'r',
			number: 9,
			command: command(line),
			ours,
			answered,
		});
		return { count, stdout };
	} finally {
		process.stdout.write = write;
	}
}

test('hideEarlierReplies', (t) => {
	const line = '/dry-run merge o/secret';

	t.test('hides every part of each earlier reply to the same command, as outdated', async (st) => {
		const requests = mockAPI(st, {
			comments: comments(1, oldReply(line, 2)).concat(
				comments(3, newReply(line)),
				comments(4, newReply(line)),
				comments(5, newReply('/dry-run merge o/other')),
				comments(6, newReply(line, 2)),
				comments(8, newReply(line)),
			),
			minimized: ['IC_3'],
		});
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }, { id: 7, author: bot }]);
		st.equal(count, 3, 'saying how many it hid');
		st.deepEqual(hidden(requests), [['IC_1', 'OUTDATED'], ['IC_2', 'OUTDATED'], ['IC_4', 'OUTDATED']], 'skipping one already hidden, another command’s, the reply just posted, and anything posted after it');
		st.equal(stdout, 'hid 3 of the App’s earlier replies to this command as outdated\n', 'logging only how many');
	});

	t.test('when the reply just posted isn’t listed yet, every other comment is earlier', async (st) => {
		const requests = mockAPI(st, { comments: comments(1, newReply(line)) });
		const { count } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 1, 'hiding it');
		st.deepEqual(hidden(requests), [['IC_1', 'OUTDATED']], 'as outdated');
	});

	t.test('nothing to hide', async (st) => {
		const requests = mockAPI(st, { comments: comments(1, newReply('/merge o/secret')) });
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 0, 'hides nothing');
		st.deepEqual(requests.map((r) => r.method), ['GET'], 'without even looking them up');
		st.equal(stdout, '', 'and logs nothing');
	});

	t.test('without knowing who the bot is', async (st) => {
		const requests = mockAPI(st, { comments: comments(1, newReply(line)) });
		st.equal((await hide(line, [{ id: 6 }])).count, 0, 'hides nothing');
		st.equal((await hide(line, [])).count, 0, 'nor without any reply');
		st.deepEqual(requests, [], 'reading nothing');
	});

	t.test('failing to read the comments only warns, never saying which command, nor what GitHub said', async (st) => {
		mockAPI(st, { listStatus: 404 });
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 0, 'hides nothing');
		st.equal(stdout, '::warning::could not read the App’s earlier replies to this command, to hide them as outdated (HTTP 404)\n', 'warning');
		st.notOk(stdout.includes('secret'), 'never naming the command’s filters');
	});

	t.test('failing to look them up only warns', async (st) => {
		mockAPI(st, { comments: comments(1, newReply(line)), nodesStatus: 500 });
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 0, 'hides nothing');
		st.equal(stdout, '::warning::could not read the App’s earlier replies to this command, to hide them as outdated (HTTP 500)\n', 'warning');
	});

	t.test('failing to hide one only warns, and hides the rest', async (st) => {
		const requests = mockAPI(st, {
			comments: comments(1, newReply(line, 3)),
			fails: { IC_2: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration: o/secret IC_2' }] },
		});
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 2, 'hiding the rest');
		st.deepEqual(hidden(requests).map(([id]) => id), ['IC_1', 'IC_2', 'IC_3'], 'having tried every one');
		st.equal(stdout, '::warning::could not hide 1 of the App’s earlier replies to this command as outdated (FORBIDDEN)\nhid 2 of the App’s earlier replies to this command as outdated\n', 'warning, never naming the command’s filters');
	});

	t.test('a failure with nothing to say about it only warns that it failed', async (st) => {
		mockAPI(st, {
			comments: comments(1, newReply(line)),
			fails: { IC_1: [{ message: 'something went wrong with o/secret' }] },
		});
		const { count, stdout } = await hide(line, [{ id: 6, author: bot }]);
		st.equal(count, 0, 'hiding nothing');
		st.equal(stdout, '::warning::could not hide 1 of the App’s earlier replies to this command as outdated\n', 'warning, without anything GitHub said');
	});

	t.test('with the command it answered, hides that too, as resolved', async (st) => {
		const requests = mockAPI(st, {
			comments: comments(1, [line], 'maintainer').concat(
				comments(2, newReply(line)),
				comments(3, newReply(line)),
			),
		});
		const { count, stdout } = await hide(line, [{ id: 3, author: bot }], 'IC_1');
		st.equal(count, 1, 'counting only the earlier replies');
		st.deepEqual(hidden(requests), [['IC_2', 'OUTDATED'], ['IC_1', 'RESOLVED']], 'after the earlier replies');
		st.equal(stdout, 'hid 1 of the App’s earlier replies to this command as outdated\nhid the command, now that it’s answered, as resolved\n', 'logging it, never naming it');
	});

	t.test('even with no earlier replies', async (st) => {
		const requests = mockAPI(st, { comments: comments(1, [line], 'maintainer') });
		const { count, stdout } = await hide(line, [{ id: 2, author: bot }], 'IC_1');
		st.equal(count, 0, 'counting none');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'hiding the command');
		st.equal(stdout, 'hid the command, now that it’s answered, as resolved\n', 'logging it');
	});

	t.test('never one already hidden, nor without knowing who the bot is', async (st) => {
		const requests = mockAPI(st, { comments: comments(1, [line], 'maintainer'), minimized: ['IC_1'] });
		const { stdout } = await hide(line, [{ id: 2, author: bot }], 'IC_1');
		st.deepEqual(hidden(requests), [], 'hiding nothing');
		st.equal(stdout, '', 'logging nothing');

		const before = requests.length;
		await hide(line, [{ id: 2 }], 'IC_1');
		await hide(line, [], 'IC_1');
		st.equal(requests.length, before, 'reading nothing');
	});

	t.test('failing to look it up, or hide it, only warns, never naming it', async (st) => {
		mockAPI(st, { comments: comments(1, [line], 'maintainer'), nodesStatus: 500 });
		const unread = await hide(line, [{ id: 2, author: bot }], 'IC_1');
		st.equal(unread.stdout, '::warning::could not look up the command, to hide it as answered (HTTP 500)\n', 'when it can’t be looked up');

		nock.cleanAll();
		mockAPI(st, {
			comments: comments(1, [line], 'maintainer'),
			fails: { IC_1: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration: o/secret IC_1' }] },
		});
		const unhidden = await hide(line, [{ id: 2, author: bot }], 'IC_1');
		st.equal(unhidden.stdout, '::warning::could not hide the command as answered (FORBIDDEN)\n', 'when it can’t be hidden');

		[unread, unhidden].forEach(({ count, stdout }) => {
			st.equal(count, 0, 'hiding nothing');
			st.notOk((/secret|IC_/).test(stdout), 'never naming the command, nor its filters');
		});
	});

	t.end();
});

/**
 * Runs `hideResolved` on issue 9 of `o/r`, for `repositories`, once the comments `ours` (by the bot) are posted, returning how many it hid and what it logged.
 * @type {(repositories: string[], ours: { id: number, author?: string }[]) => Promise<{ count: number, stdout: string }>}
 */
async function hideAbout(repositories, ours) {
	let stdout = '';
	const { write } = process.stdout;
	process.stdout.write = function (/** @type {string} */ chunk) {
		stdout += String(chunk);
		return true;
	};
	try {
		const count = await hideResolved({
			octokit: getOctokit('ghs_test'),
			owner: 'o',
			repo: 'r',
			number: 9,
			repositories,
			ours,
		});
		return { count, stdout };
	} finally {
		process.stdout.write = write;
	}
}

test('hideResolved', (t) => {
	const listed = comments(1, ['/merge O/Secret'], 'maintainer').concat(
		comments(2, newReply('/merge o/secret')),
		comments(3, ['/merge o/other'], 'maintainer'),
		comments(4, newReply('/merge o/other')),
		comments(5, newReply('/merge o/secret')),
	);

	t.test('hides every comment only about those repositories before the App’s, as resolved', async (st) => {
		const requests = mockAPI(st, { comments: listed, minimized: ['IC_2'] });
		const { count, stdout } = await hideAbout(['o/secret'], [{ id: 5, author: bot }]);
		st.equal(count, 1, 'saying how many it hid');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'skipping one already hidden, those about another repository, and the App’s own new comment');
		st.match(stdout, /^hid 1 comment about a repository .+ as resolved\n$/, 'logging only how many');
	});

	t.test('hides what’s about each of them', async (st) => {
		const requests = mockAPI(st, { comments: listed });
		const { count, stdout } = await hideAbout(['o/secret', 'O/Other'], [{ id: 5, author: bot }]);
		st.equal(count, 4, 'hiding those about each');
		st.deepEqual(hidden(requests).map(([id]) => id), ['IC_1', 'IC_2', 'IC_3', 'IC_4'], 'whatever case they’re in');
		st.match(stdout, /^hid 4 comments about a repository .+ as resolved\n$/, 'logging how many');
	});

	t.test('about no repository, reads nothing', async (st) => {
		const requests = mockAPI(st, { comments: listed });
		st.equal((await hideAbout([], [{ id: 5, author: bot }])).count, 0, 'hides nothing');
		st.deepEqual(requests, [], 'reading nothing');
	});

	t.test('failing only warns, never naming a repository', async (st) => {
		mockAPI(st, { listStatus: 404 });
		const unread = await hideAbout(['o/secret'], [{ id: 5, author: bot }]);
		st.match(unread.stdout, /^::warning::could not read the comments on the report, to hide those about a repository .+ as resolved \(HTTP 404\)\n$/, 'when they can’t be read');

		nock.cleanAll();
		mockAPI(st, {
			comments: listed,
			fails: { IC_1: [{ type: 'FORBIDDEN', message: 'o/secret' }] },
		});
		const { count, stdout } = await hideAbout(['o/secret'], [{ id: 5, author: bot }]);
		st.equal(count, 1, 'hiding the rest');
		st.match(stdout, /^::warning::could not hide 1 of the comments about a repository .+ as resolved \(FORBIDDEN\)\nhid 1 comment about a repository .+ as resolved\n$/, 'or when one can’t be hidden');
		st.notOk(stdout.includes('secret'), 'never naming it');
	});

	t.end();
});

/**
 * A marked reply to a README drift report command, `line`, with a row for each of `rows`, as it's posted.
 * @type {(line: string, rows: string[]) => string}
 */
function readmeReply(line, rows) {
	return [
		replyMarker(command(line)),
		`\`${line}\` (from each repository’s \`${readmeBranch}\` branch; ${runLink}):\n`,
		`| Repository | Outcome |\n| --- | --- |\n${rows.join('\n')}`,
		'\nPrivate repositories matching these filters, if any, were also processed; nothing about them is shown here.',
	].join('\n');
}

test('aboutOnly: README drift report commands', (t) => {
	const ownerName = new Set(['owner/name']);
	t.deepEqual(
		aboutOnly(
			comments(1, ['/fix owner/name links'], 'maintainer').concat(
				comments(2, [readmeReply('/fix owner/name links', ['| `owner/name` | opened https://github.com/owner/name/pull/12 |'])]),
				comments(3, ['/dry-run fix Owner/Name heading BADGES'], 'maintainer'),
				comments(4, ['/fix owner/name links owner/*'], 'maintainer'),
				comments(5, ['/fix owner/name links other/*'], 'maintainer'),
				comments(6, ['/fix owner/* links'], 'maintainer'),
				comments(7, ['/merge owner/name'], 'maintainer'),
			),
			bot,
			ownerName,
		),
		[
			'IC_1',
			'IC_2',
			'IC_3',
			'IC_4',
			'IC_7',
		],
		'a command whose only other filters are the README drift report’s kinds of discrepancy (or its own account) is only about its repository, as is the App’s reply to it; one naming another account, or only an account, isn’t',
	);
	t.end();
});

test('aboutEach: README drift report commands', (t) => {
	const about = aboutEach(
		comments(1, ['/fix owner/name links'], 'maintainer').concat(
			comments(2, [readmeReply('/fix owner/name links', ['| `owner/name` | opened https://github.com/owner/name/pull/12 |'])]),
			comments(3, ['/dry-run fix owner/other heading badges links'], 'maintainer'),
			comments(4, ['/fix owner/third links other/*'], 'maintainer'),
		),
		new Set([bot]),
		'https://github.com',
	);
	t.deepEqual(
		Array.from(about),
		[
			['owner/name', { ids: ['IC_1', 'IC_2'], prs: [12] }],
			['owner/other', { ids: ['IC_3'], prs: [] }],
		],
		'each repository that a README drift report command is only about, however many of its kinds of discrepancy it names, with the PRs the App’s replies link to; never one that names another account too',
	);
	t.end();
});

/**
 * How the mocked API answers a sweep of issue 9 of `o/r`: its `comments`, each PR's state (`pulls`, keyed by `owner/name#number`; unspecified, `closed`), and the App's open PRs (`open`, keyed by `owner/name`); hiding a comment always works.
 * @type {(t: Test, scenario: { comments: IssueComment[], pulls?: Record<string, string>, open?: Record<string, { number: number, head: { ref: string, repo: { full_name: string } }, user: { login: string } }[]> }) => Recorded[]}
 */
function mockSweep(t, {
	comments: listed,
	pulls = {},
	open = {},
}) {
	nock.disableNetConnect();
	/** @type {Recorded[]} */
	const requests = [];
	const scope = nock('https://api.github.com').persist();
	/** @type {(path: string) => string} */
	const repoOf = (path) => decodeURIComponent(path.split('/').slice(2, 4).join('/'));
	/** @type {(handler: (path: string, body: any) => [number, unknown]) => (req: Request) => Promise<[number, unknown]>} */
	const handle = (handler) => async (req) => {
		const url = new URL(req.url);
		const text = await req.text();
		const body = text ? JSON.parse(text) : null;
		const path = `${url.pathname}${url.search}`;
		requests.push({
			method: req.method,
			path,
			body,
		});
		return handler(path, body);
	};
	scope.get(/^\/repos\/o\/r\/issues\/9\/comments\?/).reply(handle(() => [200, listed]));
	scope.get(/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/).reply(handle((path) => [200, { state: pulls[`${repoOf(path)}#${path.split('/')[5]}`] ?? 'closed' }]));
	scope.get(/^\/repos\/[^/]+\/[^/]+\/pulls\?/).reply(handle((path) => {
		const head = new URLSearchParams(path.split('?')[1]).get('head');
		return [200, (open[repoOf(path)] ?? []).filter((pr) => `${repoOf(path).split('/')[0]}:${pr.head.ref}` === head)];
	}));
	scope.post('/graphql').reply(handle((_, { query, variables }) => (query.includes('nodes(')
		? [200, { data: { nodes: variables.ids.map((/** @type {string} */ id) => ({ id, isMinimized: false })) } }]
		: [200, { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } }])));
	t.teardown(() => {
		nock.cleanAll();
		nock.enableNetConnect();
	});
	return requests;
}

/**
 * Sweeps issue 9 of `o/r`, counting only the App's open PRs from `branches` as its own, returning how many it hid as each.
 * @type {(branches?: readonly string[]) => Promise<{ outdated: number, resolved: number }>}
 */
async function sweepWith(branches) {
	const { write } = process.stdout;
	const { GITHUB_SERVER_URL } = process.env;
	process.env.GITHUB_SERVER_URL = 'https://github.com';
	process.stdout.write = () => true;
	try {
		return await sweepReport({
			octokit: getOctokit('ghs_test'),
			owner: 'o',
			repo: 'r',
			number: 9,
			bot,
			dryRun: false,
			branches,
		});
	} finally {
		process.stdout.write = write;
		if (typeof GITHUB_SERVER_URL === 'string') {
			process.env.GITHUB_SERVER_URL = GITHUB_SERVER_URL;
		} else {
			delete process.env.GITHUB_SERVER_URL;
		}
	}
}

test('sweepReport: with branches', (t) => {
	// on the README drift report: owner/name's only README PR, #12, is closed
	const readmeReport = comments(1, ['/fix owner/name links'], 'maintainer').concat(comments(2, [readmeReply('/fix owner/name links', ['| `owner/name` | opened https://github.com/owner/name/pull/12 |'])]));
	/** @type {(number: number, branch: string) => { number: number, head: { ref: string, repo: { full_name: string } }, user: { login: string } }} */
	const openPR = (number, branch) => ({
		number,
		head: { ref: branch, repo: { full_name: 'owner/name' } }, // eslint-disable-line camelcase
		user: { login: bot },
	});
	/** @type {(requests: Recorded[]) => (string | null)[]} */
	const listed = (requests) => requests.filter((r) => (/\/pulls\?/).test(r.path)).map((r) => new URLSearchParams(r.path.split('?')[1]).get('head'));

	t.test('an open PR from another report’s branch doesn’t keep a repository from being resolved', async (st) => {
		const requests = mockSweep(st, { comments: readmeReport, open: { 'owner/name': [openPR(13, fixBranch), openPR(14, relockBranch)] } });
		st.deepEqual(await sweepWith([readmeBranch]), { outdated: 0, resolved: 2 }, 'hiding both comments about it as resolved');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED'], ['IC_2', 'RESOLVED']], 'the command and the App’s reply to it');
		st.deepEqual(listed(requests), [`owner:${readmeBranch}`], 'listing only the open PRs from the report’s own branch');
	});

	t.test('an open PR from the report’s own branch does', async (st) => {
		const requests = mockSweep(st, { comments: readmeReport, open: { 'owner/name': [openPR(15, readmeBranch)] } });
		st.deepEqual(await sweepWith([readmeBranch]), { outdated: 0, resolved: 1 }, 'hiding nothing as resolved but the command the App has answered');
		st.deepEqual(hidden(requests), [['IC_1', 'RESOLVED']], 'never the App’s reply');
	});

	t.test('nor is one resolved on the workflow drift report while one of its own branches’ PRs is open, whatever the README’s', async (st) => {
		const requests = mockSweep(st, { comments: readmeReport, open: { 'owner/name': [openPR(13, fixBranch)] } });
		st.deepEqual(await sweepWith([fixBranch, relockBranch]), { outdated: 0, resolved: 1 }, 'hiding nothing as resolved but the command the App has answered');
		st.deepEqual(listed(requests), [`owner:${fixBranch}`, `owner:${relockBranch}`], 'listing only that report’s branches’ open PRs');

		nock.cleanAll();
		const other = mockSweep(st, { comments: readmeReport, open: { 'owner/name': [openPR(15, readmeBranch)] } });
		st.deepEqual(await sweepWith([fixBranch, relockBranch]), { outdated: 0, resolved: 2 }, 'but an open README PR doesn’t keep it from being resolved there');
		st.deepEqual(hidden(other).map(([id]) => id), ['IC_1', 'IC_2'], 'hiding both');
	});

	t.test('without branches, an open PR from any of the bot’s branches keeps it from being resolved', async (st) => {
		const requests = mockSweep(st, { comments: readmeReport, open: { 'owner/name': [openPR(15, readmeBranch)] } });
		st.deepEqual(await sweepWith(), { outdated: 0, resolved: 1 }, 'hiding nothing as resolved but the command the App has answered');
		st.deepEqual(listed(requests), [fixBranch, relockBranch, readmeBranch].map((branch) => `owner:${branch}`), 'listing every one of the bot’s branches’ open PRs');
	});

	t.end();
});
