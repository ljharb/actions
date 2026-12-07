import { eachRepo } from '../lib/app.mjs';
import { optionalFailures } from '../lib/ci.mjs';

/** @import { Octokit, RepoState, appAuth } from '../lib/app.mjs' */
/** @import { OptionalFailure } from '../lib/ci.mjs' */
/** @typedef {ReturnType<typeof appAuth>} Auth */
/**
 * What CI on a repository's default branch's tip (`head`) shows: each job whose failures `continue-on-error` hides (`jobs`: see `optionalFailures`); or, when it couldn't be read, `error`.
 * @typedef {{ repository: string, private: boolean, head: string, jobs: OptionalFailure[] } | { repository: string, private: boolean, error: string }} Checked
 */

// reading a branch's tip, and every check suite, check run (and its annotations), workflow run and job, and commit status on it
/** @type {Record<string, string>} */
export const permissions = {
	contents: 'read',
	metadata: 'read',
	checks: 'read',
	actions: 'read',
	statuses: 'read',
};

/**
 * `state`'s default branch's tip, and the failures CI on it has that `continue-on-error` hides.
 * @type {(octokit: Octokit, state: RepoState) => Promise<Checked>}
 */
async function checkRepo(octokit, state) {
	const { data: ref } = await octokit.rest.git.getRef({
		owner: state.owner,
		repo: state.name,
		ref: `heads/${state.defaultBranch}`,
	});
	const head = ref.object.sha;
	return {
		repository: state.repository,
		private: state.private,
		head,
		jobs: await optionalFailures(octokit, {
			owner: state.owner,
			name: state.name,
			head,
		}),
	};
}

/**
 * For each of `states`, what CI on its default branch's tip shows (see `Checked`), in their order, each read with only `permissions` (see `eachRepo`).
 * @type {(auth: Auth, states: RepoState[]) => Promise<Checked[]>}
 */
export async function checkRepos(auth, states) {
	return eachRepo(auth, states, permissions, checkRepo);
}
