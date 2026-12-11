import { eachRepo } from '../lib/app.mjs';
import { code } from '../lib/markdown.mjs';
import { expectedChecks } from './checks.mjs';
import {
	consensus,
	goalOf,
	guarded,
	isDependent,
	normalize,
	plan,
} from './settings.mjs';

/** @import { Octokit, RepoState, appAuth } from '../lib/app.mjs' */
/** @import { Category, Change, Consensus, Field, Goal, Settings } from './settings.mjs' */
/** @import { Owners } from './owners.mjs' */
/**
 * How many maintainers a repository has (see `readMaintainers`): it has several when that's at least 2; or, when that couldn't be read, why (see `eachRepo`), which is also when its organization's owners couldn't be (see `readAllMaintainers`).
 * @typedef {{ count: number } | { error: string }} Maintainers
 */
/**
 * What's worth warning about a repository's protection that's never a discrepancy (see `warningsFor`).
 * @typedef {{ repository: string, warnings: string[] }} Warned
 */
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
 * How many maintainers `owner/name` has: accounts that aren't bots with write access or more (Write, Maintain, or Admin), whether directly, through a team, through its organization's base permissions, or as an owner of it (every collaborator GitHub lists with `affiliation: all`), and its organization's `owners` (see `readOrgOwners` in `./owners.mjs`), which that can leave out, each counted once, whatever its case; but none of `excluded` (see `notMaintainers` in `../lib/config.mjs`). It has several when that's at least 2.
 * What each can do is from its own `permissions`, rather than from asking GitHub for only those with `permission: push`, whose docs don't say whether that includes Maintain and Admin.
 * @type {(octokit: Octokit, repo: { owner: string, name: string }, options?: { owners?: string[], excluded?: string[] }) => Promise<Maintainers>}
 */
export async function readMaintainers(octokit, { owner, name }, { owners = [], excluded = [] } = {}) {
	const collaborators = await octokit.paginate(octokit.rest.repos.listCollaborators, {
		owner,
		repo: name,
		affiliation: 'all',
		per_page: 100, // eslint-disable-line camelcase
	});
	const excluding = new Set(excluded.map((login) => login.toLowerCase()));
	const logins = new Set(collaborators
		.filter(({ type, permissions: can }) => type !== 'Bot' && !!(can?.push || can?.maintain || can?.admin))
		.map(({ login }) => login)
		.concat(owners)
		.map((login) => login.toLowerCase()));
	return { count: Array.from(logins).filter((login) => !excluding.has(login)).length };
}

/**
 * Whether a repository with `maintainers` (see `Maintainers`) is known to have several.
 * @type {(maintainers: Maintainers) => boolean}
 */
function hasSeveral(maintainers) {
	return 'count' in maintainers && maintainers.count > 1;
}

/**
 * For each of `states`, how many maintainers it has (see `Maintainers`), in their order, each read with only the Metadata permission (see `eachRepo`), which listing a repository's collaborators takes: a failure to read one is only that repository's.
 * Its organization's owners are its installation's in `owners` (see `readOrgOwners` in `./owners.mjs`), none when it has none there (as a user's repository doesn't); when they couldn't be read, its maintainers can't be either. Who its account's defaults say isn't a maintainer of their own isn't counted.
 * @type {(auth: Auth, states: RepoState[], owners?: ReadonlyMap<number, Owners>) => Promise<Maintainers[]>}
 */
export async function readAllMaintainers(auth, states, owners = new Map()) {
	return eachRepo(auth, states, { metadata: 'read' }, async (octokit, state) => {
		const own = owners.get(state.installationId) ?? { logins: [] };
		return 'error' in own ? { error: own.error } : readMaintainers(octokit, state, { owners: own.logins, excluded: state.config.notMaintainers });
	});
}

/**
 * The settings (see `guarded`) to leave as they are on a repository with `maintainers`, or, protecting its branch, to set to their safe values: on one with several, and on one whose maintainers couldn't be read, since it might have.
 * @type {(maintainers: Maintainers) => Set<Field>}
 */
export function heldBy(maintainers) {
	return new Set('error' in maintainers || hasSeveral(maintainers) ? guarded.map(({ field }) => field) : []);
}

/**
 * What's worth warning about `state`'s protection, as `read`, on a repository with `maintainers`, that's never a discrepancy (see `guarded`), for each of those settings its account's defaults don't pin: on one with several maintainers, each that isn't its safe value, which `/fix` never changes there; or that its maintainers couldn't be read, so that those settings weren't checked.
 * Nothing when its protection wasn't read, or it has a config error, since then it isn't checked at all (see `checkRepo`); nor when it's unprotected, since then there's nothing to check, and protecting it sets each to its safe value (see `goalOf`).
 * @type {(read: Read, state: RepoState, maintainers: Maintainers) => string[]}
 */
export function warningsFor(read, state, maintainers) {
	if (!('settings' in read) || state.configError) {
		return [];
	}
	const { settings } = read;
	if (settings === null) {
		return [];
	}
	const pins = state.config.protection || {};
	const unpinned = guarded.filter(({ field }) => pins[field] === undefined);
	if (unpinned.length === 0) {
		return [];
	}
	if ('error' in maintainers) {
		return [`its maintainers ${maintainers.error}, so ${unpinned.map(({ field }) => code(field)).join(' and ')} ${unpinned.length === 1 ? 'wasn’t' : 'weren’t'} checked, and \`/fix\` leaves ${unpinned.length === 1 ? 'it' : 'them'} as ${unpinned.length === 1 ? 'it is' : 'they are'}`];
	}
	if (!hasSeveral(maintainers)) {
		return [];
	}
	return unpinned.flatMap(({ field, safe }) => (settings.values[field] === safe ? [] : [`${code(field)} is ${code(String(!safe))}, though it has several maintainers; \`/fix\` never changes it there`]));
}

/**
 * The fleet's consensus (see `consensus`), from the public repositories in `read` only: the report, its gist, and its summary are public, and so is what's derived from what it reads.
 * @type {(read: Read[]) => Consensus}
 */
export function fleetConsensus(read) {
	return consensus(read.flatMap((r) => (!r.private && 'settings' in r ? [r.settings] : [])));
}

/**
 * What `state`'s protection should be: the fleet's consensus (`agreed`), with what its account's defaults pin instead; each of `held` (see `heldBy`) that they don't pin is left as it is, or, protecting its branch, set to its safe value (see `goalOf`).
 * @type {(state: RepoState, agreed: Consensus, held?: ReadonlySet<Field>) => Goal}
 */
export function goalFor(state, agreed, held = new Set()) {
	return goalOf(agreed, state.config.protection || {}, held);
}

/**
 * How `state`'s protection, as `read`, differs from the fleet's, leaving each of `held` (see `heldBy`) that its account's defaults don't pin as it is, or, protecting its branch, setting it to its safe value (see `goalFor`); `null` when it doesn't, or can't have any (see `isUnavailable`).
 * With a config error, it's only that: the error may be in what its account's defaults pin, so that checking it against the fleet's consensus instead could ask to undo what they pin.
 * @type {(read: Read, state: RepoState, agreed: Consensus, held?: ReadonlySet<Field>) => Result | null}
 */
// eslint-disable-next-line max-params
export function checkRepo(read, state, agreed, held = new Set()) {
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
	} = plan(read.settings, goalFor(state, agreed, held), expectedChecks(state));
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
 * @type {(read: Read, state: RepoState, agreed: Consensus, held?: ReadonlySet<Field>) => Result | null}
 */
// eslint-disable-next-line max-params
export function checkSafely(read, state, agreed, held = new Set()) {
	try {
		return checkRepo(read, state, agreed, held);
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
