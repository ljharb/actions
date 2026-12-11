import { pieceLead } from '../lib/markdown.mjs';

/**
 * A PR, by its repository (`owner/name`, lowercased) and number.
 * @typedef {{ repository: string, number: number }} PullLink
 */
/**
 * What a row of one of the App's replies says about its repository (`owner/name`, lowercased): whether it says that it failed; whether it says what's still to be done, or what it says isn't known (`pending`); and the PRs it says what happened to.
 * @typedef {{ repository: string, failed: boolean, pending: boolean, prs: PullLink[] }} Row
 */

// how an outcome starts when there was nothing (left) to do: a PR it links to, closed because it was no longer needed, is closed, so there's nothing to look up
const doneLeads = [
	'nothing to fix',
	'nothing to merge',
	'changed: ',
	'closed ',
];

// how an outcome about a PR starts, when the PR it links to says whether anything's left to do
const linkedLeads = [
	'created ',
	'updated ',
	'already up to date: ',
	'reopened and updated ',
	'merged ',
	'already merged ',
	'not merged ',
	'queued ',
	'not queued ',
];

/** @type {(text: string, leads: string[]) => boolean} */
function startsWithAny(text, leads) {
	return leads.some((lead) => text.startsWith(lead));
}

/**
 * The PRs `text` links to on `server`, each by its repository (`owner/name`, lowercased) and number.
 * @type {(text: string, server: string) => PullLink[]}
 */
export function pullLinks(text, server) {
	return text.matchAll(/(?<origin>https?:\/\/[^\s/()<>[\]`|]+)\/(?<owner>[\w.-]+)\/(?<name>[\w.-]+)\/pull\/(?<number>\d+)/g)
		.filter(({ 1: origin }) => origin.toLowerCase() === server.toLowerCase())
		.map(({
			2: owner,
			3: name,
			4: number,
		}) => ({ repository: `${owner}/${name}`.toLowerCase(), number: Number(number) }))
		.toArray();
}

/**
 * What a reply's row about `repository` says is left to act on there, from its `outcome` (each part of which is on a line of its own, its first saying what happened, as `fixEach` and `runMerge` write it):
 * - `failed`: one of its parts says it failed (`failed: …`), which is always its last, so that nothing in the error is ever taken for anything else
 * - `prs`: the PRs, on `server`, that its parts before that say what happened to (eg, `created …`, `merged …`, `queued …`)
 * - `pending`: its first part says what a dry run would do (`would …`), or what isn't known: anything but that there was nothing to do (eg, `nothing to fix`, `changed: …`), or what happened to a PR it links to on `server`
 * @type {(repository: string, outcome: string, server: string) => Row}
 */
export function rowOf(repository, outcome, server) {
	const segments = outcome.split('<br>');
	const failedAt = segments.findIndex((s) => s.startsWith('failed: '));
	const outcomes = failedAt === -1 ? segments : segments.slice(0, failedAt);
	const [first] = outcomes;
	return {
		repository,
		failed: failedAt !== -1,
		pending: typeof first === 'string'
			&& !startsWithAny(first, doneLeads)
			&& !(startsWithAny(first, linkedLeads) && pullLinks(first, server).length > 0),
		prs: outcomes.filter((s) => startsWithAny(s, linkedLeads)).flatMap((s) => pullLinks(s, server)),
	};
}

// a reply's table's header, which isn't a row of it
const tableHead = [
	'| Repository | Outcome |',
	'| --- | --- |',
];

// a repository is never padded or escaped in its cell, since it has no backticks or pipes; an outcome's pipes always are, so it ends at its line's end
const rowPattern = /^\| `(?<repository>[^`|]+)` \| (?<outcome>.*) \|$/;

/**
 * The rows of the tables in `body`, a part of one of the App's replies, each about its repository (see `rowOf`).
 * A line of a table that isn't a whole row (eg, one an outcome's line break cut), or a row shown as its source, in pieces (see `pieceLead`), isn't known: for it, there's a row about no repository (`''`) that's `pending`, so that a reply with one is never taken to have nothing left in it.
 * @type {(body: string, server: string) => Row[]}
 */
export function rowsOf(body, server) {
	const lines = body.split('\n');
	const unknown = body.includes(pieceLead) || lines.some((line) => line.startsWith('|') && !tableHead.includes(line) && !rowPattern.test(line));
	return lines.flatMap((line) => {
		const row = rowPattern.exec(line)?.groups;
		return row ? [rowOf(row.repository.toLowerCase(), row.outcome, server)] : [];
	}).concat(unknown ? [
		{
			repository: '',
			failed: false,
			pending: true,
			prs: [],
		},
	] : []);
}
