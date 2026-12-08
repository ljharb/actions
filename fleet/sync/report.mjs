import { code } from '../lib/markdown.mjs';
import { problems, serverURL } from '../lib/report.mjs';

/** @import { Failure } from '../lib/app.mjs' */
/** @import { Done, Outcome, Synced } from './sync.mjs' */
/** @typedef {Outcome | 'error'} Kind */

// how many forks had each outcome, in this order
/** @type {Record<Kind, string>} */
const counted = {
	synced: 'fast-forwarded',
	'would sync': 'would be fast-forwarded',
	'up to date': 'up to date',
	'own commits': 'with commits of their own, so not synced',
	'no branch': 'whose upstream has no branch of their default branch’s name',
	merged: 'merged by GitHub rather than fast-forwarded',
	error: 'could not be synced',
};

/** @type {(result: Synced) => Kind} */
function kindOf(result) {
	return 'outcome' in result ? result.outcome : 'error';
}

/** @type {(n: number, noun: string) => string} */
export function plural(n, noun) {
	return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

// only ever of a public fork: its row in the summary, and its log line
/** @type {(result: Done) => string} */
export function describe({
	outcome,
	branch,
	upstreamBranch,
	ahead,
	behind,
	mergeType,
}) {
	/** @type {Record<Outcome, string>} */
	const said = {
		synced: `fast-forwarded ${plural(behind, 'commit')}`,
		'would sync': `would fast-forward ${plural(behind, 'commit')}`,
		'up to date': 'up to date',
		'own commits': `has commits of its own (${ahead} ahead, ${behind} behind), so it’s never synced`,
		'no branch': `its upstream has no ${code(branch)} branch${upstreamBranch ? ` (its default branch is ${code(upstreamBranch)})` : ''}`,
		merged: `❌ GitHub merged its upstream into it (\`merge_type\` ${code(String(mergeType))}) rather than fast-forwarding it, which it only does when the fork has commits of its own: one was pushed after it was compared; nothing was undone`,
	};
	return said[outcome];
}

/** @type {(repository: string) => string} */
function link(repository) {
	return `[${code(repository)}](${serverURL}/${repository})`;
}

/** @type {(results: Synced[]) => string} */
export function counts(results) {
	const kinds = results.map(kindOf);
	return Object.entries(counted).flatMap(([kind, said]) => {
		const n = kinds.filter((k) => k === kind).length;
		return n > 0 ? [`${n} ${said}`] : [];
	}).join(', ');
}

/** @type {(result: Synced) => string} */
function row(result) {
	return 'outcome' in result
		? `| ${link(result.repository)} | ${link(result.upstream)} | ${code(result.branch)} | ${describe(result)} |`
		: `| ${link(result.repository)} | | | ⚠️ ${code(result.error)} |`;
}

// the summary is public, so a private fork is only counted; `skipped` are archived or opted out, and only counted
/**
 * @type {(results: Synced[], options: { dryRun: boolean, skipped: number, failures: Failure[], waiting: string[] }) => string}
 */
export function summary(results, {
	dryRun,
	skipped,
	failures,
	waiting,
}) {
	const listed = results.filter((r) => !r.private);
	const hidden = results.length - listed.length;
	/** @type {string[]} */
	const lines = [`## Syncing forks${dryRun ? ' (dry run: nothing was synced)' : ''}`, ''];
	return lines.concat(
		[`${plural(results.length, 'fork')}${results.length > 0 ? `: ${counts(results)}` : ''}.${skipped > 0 ? ` ${skipped} more archived, or opted out (\`"sync": false\`), so not synced.` : ''}`],
		listed.length > 0
			? [
				'',
				'| Fork | Upstream | Branch | Outcome |',
				'| --- | --- | --- | --- |',
			].concat(listed.map(row))
			: [],
		hidden > 0 ? ['', `${hidden} of them private, so not listed: ${counts(results.filter((r) => r.private))}.`] : [],
		problems(failures, waiting),
	).join('\n');
}
