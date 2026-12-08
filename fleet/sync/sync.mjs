import {
	eachRepo,
	failureMessage,
	readPermissions,
} from '../lib/app.mjs';
import {
	messageOf,
	repoOctokit,
	statusOf,
	writePermissions,
} from '../lib/merge.mjs';

/** @import { ForkState, Octokit, Unread, Upstream, appAuth } from '../lib/app.mjs' */
/** @typedef {ReturnType<typeof appAuth>} Auth */
/** @typedef {'synced' | 'would sync' | 'up to date' | 'own commits' | 'no branch' | 'merged'} Outcome */
// `ahead` is how many commits the fork has that its upstream's branch doesn't, and `behind`, the other way around; `mergeType` is what GitHub said it did, when it didn't fast-forward
/** @typedef {{ repository: string, private: boolean, upstream: string, upstreamBranch: string | null, branch: string, outcome: Outcome, ahead: number, behind: number, mergeType?: string }} Done */
/** @typedef {Done | Unread} Synced */

// "Sync fork" updates the fork's branch, as a push would, so it needs what any of the App's pushes does (see `writePermissions` in `../lib/merge.mjs`): what it adds can change workflow files; a dry run only reads
/** @type {(dryRun: boolean) => Record<string, string>} */
export function syncNeeds(dryRun) {
	return dryRun ? {} : writePermissions;
}

// a fork whose state couldn't be read is covered, so that its error is listed
/** @type {(fork: ForkState) => boolean} */
export function isCovered(fork) {
	return !!fork.stateError || (!fork.archived && fork.config.sync !== false);
}

/** @type {(fork: ForkState) => { upstream: Upstream, branch: string } | { error: string }} */
function syncable({
	owner,
	configError,
	defaultBranch,
	upstream,
}) {
	// its opt-out may be what's invalid
	if (configError) {
		return { error: configError };
	}
	if (!upstream) {
		return { error: 'its upstream could not be read' };
	}
	if (defaultBranch === null) {
		return { error: 'it has no default branch' };
	}
	// GitHub's comparison names each side's branch by its owner only, which can't tell two repositories of one account apart
	if (upstream.owner.toLowerCase() === owner.toLowerCase()) {
		return { error: 'its upstream is in the same account, so the two can’t be compared' };
	}
	return { upstream, branch: defaultBranch };
}

// the fork's own state read `upstream` with this installation's token, so a 404 is the branch missing, not the repository being unreadable; GitHub answers a renamed branch with a redirect to its new name, which is followed, so that's missing too
/** @type {(octokit: Octokit, upstream: Upstream, branch: string) => Promise<boolean>} */
async function hasBranch(octokit, { owner, name }, branch) {
	try {
		const { data } = await octokit.rest.repos.getBranch({
			owner,
			repo: name,
			branch,
		});
		return data.name === branch;
	} catch (error) {
		if (statusOf(error) === 404) {
			return false;
		}
		throw error;
	}
}

// `writer` is only asked for a fork that's only behind, so a token that can write is only ever made for one that's synced
/** @type {(octokit: Octokit, fork: ForkState, dryRun: boolean, writer: () => Promise<Octokit>) => Promise<Synced>} */
// eslint-disable-next-line max-params
export async function syncFork(octokit, fork, dryRun, writer) {
	const base = { repository: fork.repository, private: fork.private };
	const from = syncable(fork);
	if ('error' in from) {
		return { ...base, error: from.error };
	}
	const { upstream, branch } = from;
	const synced = {
		...base,
		upstream: upstream.repository,
		upstreamBranch: upstream.defaultBranch,
		branch,
		ahead: 0,
		behind: 0,
	};
	// "Sync fork" is only given the fork's branch, so it's only ever synced from its upstream's branch of the same name, which is what it's compared with
	if (!await hasBranch(octokit, upstream, branch)) {
		return { ...synced, outcome: 'no branch' };
	}
	// GitHub's cross-repository form, `USERNAME:BASE...USERNAME:HEAD`; only the counts are needed, not the commits
	const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
		owner: fork.owner,
		repo: fork.name,
		basehead: `${upstream.owner}:${branch}...${fork.owner}:${branch}`,
		per_page: 1, // eslint-disable-line camelcase
	});
	const counts = {
		...synced,
		ahead: data.ahead_by,
		behind: data.behind_by,
	};
	// "Sync fork" merges a fork with commits of its own, and it's only ever fast-forwarded
	if (counts.ahead > 0) {
		return { ...counts, outcome: 'own commits' };
	}
	if (counts.behind === 0) {
		return { ...counts, outcome: 'up to date' };
	}
	if (dryRun) {
		return { ...counts, outcome: 'would sync' };
	}
	/** @type {Awaited<ReturnType<Octokit['rest']['repos']['mergeUpstream']>>['data']} */
	let merged;
	/** @type {Octokit} */
	let write;
	try {
		write = await writer();
	} catch (failure) {
		// its text names no repository (see `repoOctokit`), but a private fork's error is only ever GitHub's status
		return { ...base, error: fork.private ? failureMessage(failure, 'synced') : `could not be synced: ${messageOf(failure)}` };
	}
	try {
		({ data: merged } = await write.rest.repos.mergeUpstream({
			owner: fork.owner,
			repo: fork.name,
			branch,
			request: { retries: 0 }, // never retried (see `retry` in `fleet/lib/app.mjs`)
		}));
	} catch (failure) {
		return { ...base, error: failureMessage(failure, 'synced') };
	}
	if (merged.merge_type === 'fast-forward') {
		return { ...counts, outcome: 'synced' };
	}
	// someone else synced it since it was compared
	if (merged.merge_type === 'none') {
		return {
			...counts,
			behind: 0,
			outcome: 'up to date',
		};
	}
	// only a commit pushed to the fork since it was compared can make GitHub merge; undoing that would take a force push, so it's left, and reported
	return {
		...counts,
		outcome: 'merged',
		mergeType: String(merged.merge_type),
	};
}

// each fork is read with its installation's token, which can only read; one that's synced, with a token for only it, which can write (see `repoOctokit`)
/** @type {(auth: Auth, forks: ForkState[], dryRun: boolean) => Promise<Synced[]>} */
export async function syncForks(auth, forks, dryRun) {
	return eachRepo(auth, forks, readPermissions, (octokit, fork) => syncFork(octokit, fork, dryRun, () => repoOctokit(auth, fork, writePermissions)));
}
