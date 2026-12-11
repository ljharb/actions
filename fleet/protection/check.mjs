import { eachRepo } from '../lib/app.mjs';
import { expectedChecks } from './checks.mjs';
import {
	consensus,
	goalOf,
	isDependent,
	normalize,
	plan,
} from './settings.mjs';

/** @import { Octokit, RepoState, appAuth } from '../lib/app.mjs' */
/** @import { Category, Change, Consensus, Goal, Settings } from './settings.mjs' */
/** @typedef {ReturnType<typeof appAuth>} Auth */
/**
 * A repository's default branch's classic protection (`settings`, `null` when it has none); for a private one whose account's plan doesn't offer it, `unavailable` (see `isUnavailable`); or, when it couldn't be read, `error`.
 * @typedef {{ repository: string, private: boolean, settings: Settings | null } | { repository: string, private: boolean, unavailable: true } | { repository: string, private: boolean, error: string }} Read
 */
/**
 * How a repository's protection differs from the fleet's (see `plan`), or what kept it from being checked (`error`).
 * @typedef {{ repository: string, unprotected: boolean, settings: Change[], checks: string[], error: string | null }} Result
 */

// reading a branch's protection takes the Administration permission: GitHub has no narrower one
/** @type {Record<string, string>} */
export const permissions = { administration: 'read' };

/**
 * Whether the branch protection drift report covers `state`: one the App is installed on (it can't read any other's protection), that isn't archived, nor opted out (`protection: false`), and has a default branch; or whose state couldn't be read (which is reported).
 * @type {(state: RepoState) => boolean}
 */
export function isCovered(state) {
	return !!state.stateError || (!state.external && !state.archived && state.config.protection !== false && state.defaultBranch !== null);
}

/** @type {(error: unknown) => boolean} */
function isUnprotected(error) {
	/** @type {{ status?: unknown, response?: { data?: { message?: unknown } } }} */
	const failure = Object(error);
	// GitHub's answer for a branch with no classic protection; any other 404 (eg, a repository the token can't see) is an error
	return failure.status === 404 && failure.response?.data?.message === 'Branch not protected';
}

/**
 * The classic protection of `branch` in `owner/name`, or `null` when it has none.
 * @type {(octokit: Octokit, repo: { owner: string, name: string, branch: string }) => Promise<Settings | null>}
 */
export async function readProtection(octokit, {
	owner,
	name,
	branch,
}) {
	try {
		const { data } = await octokit.rest.repos.getBranchProtection({
			owner,
			repo: name,
			branch,
		});
		return normalize(data);
	} catch (error) {
		if (isUnprotected(error)) {
			return null;
		}
		throw error;
	}
}

/**
 * Whether reading a private repository's protection failed only because its account's plan doesn't offer classic protection to private repositories (GitHub Free's doesn't): then it has none, and can't have any, so it isn't checked.
 * @type {(error: unknown) => boolean}
 */
export function isUnavailable(error) {
	/** @type {{ status?: unknown, response?: { data?: { message?: unknown } } }} */
	const failure = Object(error);
	const message = failure.response?.data?.message;
	// eg, "Upgrade to GitHub Pro or make this repository public to enable this feature."; any other 403 is an error
	return failure.status === 403 && typeof message === 'string' && message.includes('make this repository public to enable this feature');
}

/**
 * `state`'s default branch's protection (see `Read`).
 * @type {(octokit: Octokit, state: RepoState) => Promise<Read>}
 */
async function readRepo(octokit, state) {
	const base = { repository: state.repository, private: state.private };
	try {
		return {
			...base,
			settings: await readProtection(octokit, {
				owner: state.owner,
				name: state.name,
				branch: String(state.defaultBranch),
			}),
		};
	} catch (error) {
		if (state.private && isUnavailable(error)) {
			return { ...base, unavailable: true };
		}
		throw error;
	}
}

/**
 * For each of `states` (each of which has a default branch: see `isCovered`), its default branch's protection (see `Read`), in their order, each read with only `permissions` (see `eachRepo`).
 * @type {(auth: Auth, states: RepoState[]) => Promise<Read[]>}
 */
export async function readRepos(auth, states) {
	return eachRepo(auth, states, { metadata: 'read', ...permissions }, readRepo);
}

/**
 * The fleet's consensus (see `consensus`), from the public repositories in `read` only: the report, its gist, and its summary are public, and so is what's derived from what it reads.
 * @type {(read: Read[]) => Consensus}
 */
export function fleetConsensus(read) {
	return consensus(read.flatMap((r) => (!r.private && 'settings' in r ? [r.settings] : [])));
}

/**
 * What `state`'s protection should be: the fleet's consensus (`agreed`), with what its account's defaults pin instead.
 * @type {(state: RepoState, agreed: Consensus) => Goal}
 */
export function goalFor(state, agreed) {
	return goalOf(agreed, state.config.protection || {});
}

/**
 * How `state`'s protection, as `read`, differs from the fleet's; `null` when it doesn't, or can't have any (see `isUnavailable`).
 * With a config error, it's only that: the error may be in what its account's defaults pin, so that checking it against the fleet's consensus instead could ask to undo what they pin.
 * @type {(read: Read, state: RepoState, agreed: Consensus) => Result | null}
 */
export function checkRepo(read, state, agreed) {
	const empty = {
		repository: state.repository,
		unprotected: false,
		settings: [],
		checks: [],
	};
	if ('error' in read) {
		return { ...empty, error: read.error };
	}
	if ('unavailable' in read) {
		return null;
	}
	if (state.configError) {
		return { ...empty, error: state.configError };
	}
	const {
		unprotected, settings, checks,
	} = plan(read.settings, goalFor(state, agreed), expectedChecks(state));
	return unprotected || settings.length + checks.length > 0 ? {
		repository: state.repository,
		unprotected,
		settings,
		checks,
		error: null,
	} : null;
}

/**
 * The kinds of discrepancy `result` has, which are also `/fix`'s filters: an unprotected branch's settings and checks are only what protecting it sets, so it's only `unprotected`.
 * Each setting that differs is a kind of its own too, unless it's only there because another is being fixed (see `isDependent`): fixing it alone wouldn't change it.
 * @type {(result: Result) => Category[]}
 */
export function kindsOf({
	unprotected,
	settings,
	checks,
}) {
	/** @type {Category[]} */
	const kinds = [];
	return unprotected ? ['unprotected'] : kinds.concat(
		settings.length > 0 ? ['settings'] : [],
		settings.flatMap((change) => (isDependent(change, settings) ? [] : [change.field])),
		checks.length > 0 ? ['checks'] : [],
	);
}

/**
 * `checkRepo`, but a failure is only that repository's error, rather than the whole run's; a private repository's message is withheld (see `checkSafely` in `../drift/check.mjs`).
 * @type {(read: Read, state: RepoState, agreed: Consensus) => Result | null}
 */
export function checkSafely(read, state, agreed) {
	try {
		return checkRepo(read, state, agreed);
	} catch (error) {
		return {
			repository: state.repository,
			unprotected: false,
			settings: [],
			checks: [],
			error: state.private ? 'could not be checked' : `could not be checked: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
