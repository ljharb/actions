import * as core from '@actions/core';

import { failureDetails } from '../lib/app.mjs';
import { minimizeEach } from '../lib/said.mjs';

/** @import { Octokit } from '../lib/app.mjs' */
/** @import { Classifier } from '../lib/said.mjs' */
/** @import { PullLink } from './outcomes.mjs' */
/** @typedef {{ id: string, classifier: Classifier }[]} Hiding */

/**
 * Warns that `what` failed, with only what of `error` is safe to say publicly (see `failureDetails`).
 * @type {(what: string, error: unknown) => void}
 */
export function warnFailed(what, error) {
	const details = failureDetails(error);
	core.warning(`${what}${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
}

/**
 * A PR's state (`open` or `closed`), as GitHub says it is.
 * @typedef {(pr: PullLink) => Promise<string>} StateOf
 */

/**
 * Reads a PR's state, with `octokit`, at most once, however many times it's asked (so that, in one sweep, each PR is read once, however many replies link to it); a failure to read it is kept too.
 * @type {(octokit: Octokit) => StateOf}
 */
export function pullStates(octokit) {
	/** @type {Map<string, Promise<string>>} */
	const states = new Map();
	return ({ repository, number }) => {
		const key = `${repository}#${number}`;
		let state = states.get(key);
		if (!state) {
			const [owner, name] = repository.split('/');
			state = octokit.rest.pulls.get({
				owner,
				repo: name,
				pull_number: number, // eslint-disable-line camelcase
			}).then(({ data }) => data.state);
			states.set(key, state);
		}
		return state;
	};
}

/**
 * The node IDs of each of `candidates` (see `settleable`) whose every PR is closed (or merged), as `stateOf` reads it: one reply at a time, and one PR at a time, so that a reply is read no further than its first PR still open, and no PR is read twice.
 * A reply with a PR that can't be read is left as it is, and only warned about, never saying which.
 * @type {(stateOf: StateOf, candidates: { ids: string[], prs: PullLink[] }[]) => Promise<Set<string>>}
 */
export async function settledOn(stateOf, candidates) {
	/** @type {Set<string>} */
	const settled = new Set();
	/** @type {Map<string, unknown>} */
	const unchecked = new Map();
	await candidates.reduce(
		async (previous, { ids, prs }) => {
			await previous;
			const closed = await prs.reduce(
				async (sofar, pr) => {
					if (!await sofar) {
						return false;
					}
					try {
						return await stateOf(pr) === 'closed';
					} catch (error) {
						unchecked.set(`${pr.repository}#${pr.number}`, error);
						return false;
					}
				},
				Promise.resolve(true),
			);
			if (closed) {
				ids.forEach((id) => settled.add(id));
			}
		},
		Promise.resolve(),
	);
	if (unchecked.size > 0) {
		warnFailed(`could not tell whether ${unchecked.size} of the PRs that the App’s replies on the report link to are closed or merged, so no reply linking to one is hidden as resolved`, Array.from(unchecked.values())[0]);
	}
	return settled;
}

/**
 * Logs how many comments on the report were `hidden` as each (`done` saying what was done with them), when any were.
 * @type {(hidden: { outdated: number, resolved: number, settled: number, answered: number }, done: string) => void}
 */
function logHidden({
	outdated,
	resolved,
	settled,
	answered,
}, done) {
	if (outdated > 0) {
		core.info(`${done} ${outdated} of the App’s replies on the report that later replies make outdated, as outdated`);
	}
	if (resolved > 0) {
		core.info(`${done} ${resolved} ${resolved === 1 ? 'comment' : 'comments'} on the report about a repository whose PRs the App has all closed or merged, as resolved`);
	}
	if (settled > 0) {
		core.info(`${done} ${settled} of the App’s replies on the report with nothing left to act on (every PR they link to closed or merged, and every repository they said failed tried again since), as resolved`);
	}
	if (answered > 0) {
		core.info(`${done} ${answered} ${answered === 1 ? 'command' : 'commands'} on the report that the App has answered, as resolved`);
	}
}

/**
 * Hides the comments on the report that a sweep found stale (see `sweepReport`), in order: those only about a repository, outdated replies, replies with nothing left to act on, then answered commands; or, in a `dryRun`, none of them.
 * Logs how many it hid (or would have) as each (see `logHidden`), and returns how many as outdated, and as resolved, for any reason. A failure only warns, never saying which comment.
 * @type {(octokit: Octokit, hiding: { resolved: Hiding, outdated: Hiding, settled: Hiding, answered: Hiding }, dryRun: boolean) => Promise<{ outdated: number, resolved: number }>}
 */
export async function hideSwept(octokit, hiding, dryRun) {
	/** @type {{ resolved: unknown[], outdated: unknown[], settled: unknown[], answered: unknown[] }} */
	const failed = {
		resolved: [],
		outdated: [],
		settled: [],
		answered: [],
	};
	if (!dryRun) {
		failed.resolved = await minimizeEach(octokit, hiding.resolved);
		failed.outdated = await minimizeEach(octokit, hiding.outdated);
		failed.settled = await minimizeEach(octokit, hiding.settled);
		failed.answered = await minimizeEach(octokit, hiding.answered);
	}
	const failures = failed.resolved.concat(failed.outdated, failed.settled, failed.answered);
	if (failures.length > 0) {
		warnFailed(`could not hide ${failures.length} of the comments on the report that are outdated or resolved`, failures[0]);
	}
	const hidden = {
		outdated: hiding.outdated.length - failed.outdated.length,
		resolved: hiding.resolved.length - failed.resolved.length,
		settled: hiding.settled.length - failed.settled.length,
		answered: hiding.answered.length - failed.answered.length,
	};
	logHidden(hidden, dryRun ? 'dry run: would have hidden' : 'hid');
	return { outdated: hidden.outdated, resolved: hidden.resolved + hidden.settled + hidden.answered };
}
