import * as core from '@actions/core';

import {
	appOctokit,
	failureMessage,
	installationToken,
	isRateLimited,
	isTransient,
	maintainedBy,
	maintainedRepos,
	maintenanceError,
	octokitFor,
} from '../lib/app.mjs';
import { botBranches } from '../lib/branches.mjs';
import { awaitingApproval } from '../lib/installations.mjs';

/** @import { Octokit, Maintained, appAuth } from '../lib/app.mjs' */
/** @typedef {ReturnType<typeof appAuth>} Auth */
/** @typedef {{ owner: string, name: string, repository: string, private: boolean, installationId: number }} Repo */

const batchSize = 20;

/** @type {(value: unknown) => value is Record<string, unknown>} */
function isObject(value) {
	return !!value && typeof value === 'object';
}

/** @type {(error: unknown) => Record<string, unknown>} */
function partialData(error) {
	// GitHub's "Something went wrong while executing your query" is retried as a server error (see `octokitFor`), whose error has the last attempt's partial data only on its response
	/** @type {{ data?: unknown, response?: { data?: { data?: unknown } } }} */
	const failure = Object(error);
	const partial = 'data' in failure ? failure.data : failure.response?.data?.data;
	if (isObject(partial)) {
		return partial;
	}
	throw error;
}

/**
 * Of `repos`, the ones not archived, nor forks, with an open PR from one of the App's branches: by how many PRs each has open from each, which GraphQL counts in one query for many repositories.
 * @type {(octokit: Octokit, repos: { name: string, full_name: string, private: boolean, owner: { login: string } }[]) => Promise<typeof repos>}
 */
async function withAppPRs(octokit, repos) {
	/** @type {typeof repos} */
	const found = [];
	for (let i = 0; i < repos.length; i += batchSize) {
		const batch = repos.slice(i, i + batchSize);
		const variables = {
			...Object.fromEntries(batch.flatMap((r, j) => [[`o${j}`, r.owner.login], [`n${j}`, r.name]])),
			...Object.fromEntries(botBranches.map((branch, k) => [`b${k}`, branch])),
		};
		const repoIndices = Array.from(batch.keys());
		const branchIndices = Array.from(botBranches.keys());
		const counts = branchIndices.map((k) => `p${k}: pullRequests(states: OPEN, headRefName: $b${k}) { totalCount }`).join(' ');
		const text = `query(${repoIndices.map((j) => `$o${j}: String!, $n${j}: String!`).concat(branchIndices.map((k) => `$b${k}: String!`)).join(', ')}) {
			${repoIndices.map((j) => `r${j}: repository(owner: $o${j}, name: $n${j}) { isArchived isFork ${counts} }`).join('\n')}
		}`;
		// a repository that can't be read is in the partial data as `null`, and only it is skipped
		const data = await octokit.graphql(text, variables).catch(partialData); // eslint-disable-line no-await-in-loop
		repoIndices.filter((j) => {
			const repo = data[`r${j}`];
			return repo && !repo.isArchived && !repo.isFork && branchIndices.some((k) => repo[`p${k}`]?.totalCount > 0);
		}).forEach((j) => {
			found.push(batch[j]);
		});
	}
	return found;
}

// quiet, since it lists private repositories too
/** @type {(token: string) => Octokit} */
function getReader(token) {
	core.setSecret(token);
	return octokitFor(token, true);
}

// what finding the repositories needs: listing a repository's commits, to tell whether it's maintained (see `maintainedBy`), needs `contents`
/** @type {Record<string, string>} */
const readPermissions = {
	contents: 'read',
	metadata: 'read',
	pull_requests: 'read', // eslint-disable-line camelcase
};

// reading an installation only reads, so when GitHub fails it (see `isTransient`), even once each request was retried (see `retry` in `../lib/app.mjs`), it's read again, twice at most: each read's own retries wait seconds, so a failure that outlasts them is often over by the next read, but one that outlasts three reads would only hold up the run, and the next run (in 10 minutes) reads it again anyway
const installationReads = 3;

/** @typedef {{ repo: Repo, error: unknown }} Unchecked */

/**
 * The repositories of the installation `installationId` that have an open PR from one of the App's branches (see `withAppPRs`), and are maintained (see `maintainedBy`), only those are checked; and apart, those whether it is couldn't be told for, with why; read again while GitHub fails it (see `installationReads`).
 * @type {(auth: Auth, installation: { installationId: number, maintained: Maintained }, reads?: number) => Promise<{ repos: Repo[], unchecked: Unchecked[] }>}
 */
async function readInstallation(auth, { installationId, maintained }, reads = 1) {
	try {
		const token = await installationToken(auth, installationId, { permissions: readPermissions });
		const octokit = getReader(token);
		const installed = await octokit.paginate('GET /installation/repositories', { per_page: 100 }); // eslint-disable-line camelcase
		const checked = await maintainedRepos(token, await withAppPRs(octokit, installed), (r, reader) => maintained(r.full_name, reader));
		/** @type {Repo[]} */
		const repos = [];
		/** @type {Unchecked[]} */
		const unchecked = [];
		checked.forEach((check) => {
			const { repo: r } = check;
			const repo = {
				owner: r.owner.login,
				name: r.name,
				repository: r.full_name,
				private: r.private,
				installationId,
			};
			if ('error' in check) {
				unchecked.push({ repo, error: check.error });
			} else {
				repos.push(repo);
			}
		});
		return { repos, unchecked };
	} catch (error) {
		if (reads < installationReads && isTransient(error)) {
			return readInstallation(auth, { installationId, maintained }, reads + 1);
		}
		throw error;
	}
}

/**
 * How many of `unchecked` fail the run: as `maintain` has it, a private repository is never shown, nor fails the run; nor does GitHub failing a public one's check, or refusing it for a rate limit, since the next run checks it again; any other public one is warned about, and does.
 * @type {(unchecked: Unchecked[]) => number}
 */
function uncheckedFailures(unchecked) {
	return unchecked.filter(({ repo, error }) => {
		if (repo.private) {
			return false;
		}
		if (isRateLimited(error)) {
			core.warning(`${repo.repository}: ${maintenanceError(error)}; GitHub’s rate limit doesn’t fail the run, and the next run tries it again`);
			return false;
		}
		if (isTransient(error)) {
			core.warning(`${repo.repository}: ${maintenanceError(error)}; GitHub failing doesn’t fail the run, and the next run tries it again`);
			return false;
		}
		core.warning(`${repo.repository}: ${maintenanceError(error)}`);
		return true;
	}).length;
}

/**
 * Every repository the App is installed on, in `accounts`, that isn't archived, or a fork, has an open PR from one of the App's branches, and `committer` maintains (see `maintainedBy`), each checked once; and how many installations, or repositories whether it does couldn't be told for (see `uncheckedFailures`), couldn't be read, but for those GitHub failed (see `installationReads`), or refused for a rate limit (see `isRateLimited`), which are only warned about.
 * An installation that's waiting on its account to approve the permissions finding them needs, or `needs` (what's then done with them), is skipped, and isn't a failure; one lacking any the App itself doesn't have is (see `awaitingApproval`).
 * @type {(auth: Auth, accounts: Set<string>, options: { needs: Record<string, string>, committer: string }) => Promise<{ repos: Repo[], failures: number }>}
 */
export async function reposWithAppPRs(auth, accounts, { needs, committer }) {
	const maintained = maintainedBy(committer);
	const app = await appOctokit(auth);
	const installations = (await app.paginate('GET /app/installations', { per_page: 100 })) // eslint-disable-line camelcase
		.filter((i) => !i.suspended_at && accounts.has(String(i.account && 'login' in i.account ? i.account.login : '').toLowerCase()));
	const { ready, failures: unavailable } = await awaitingApproval(app, installations, { ...readPermissions, ...needs });
	unavailable.forEach(({ scope, message }) => {
		core.warning(`${scope}: ${message}`);
	});
	// one installation at a time, each awaiting the one before
	/** @type {Promise<{ repos: Repo[], failures: number }>} */
	const initial = Promise.resolve({
		repos: [],
		failures: unavailable.length,
	});
	return ready.reduce(async (previous, installation) => {
		const { repos, failures } = await previous;
		try {
			const read = await readInstallation(auth, { installationId: installation.id, maintained });
			return {
				repos: repos.concat(read.repos),
				failures: failures + uncheckedFailures(read.unchecked),
			};
		} catch (error) {
			// GitHub failing it, even when read again, or refusing it for a rate limit (which it's never read again for), isn't the run's failure, since the next run reads it again
			if (isRateLimited(error)) {
				core.warning(`installation ${installation.id} ${failureMessage(error)}; GitHub’s rate limit doesn’t fail the run, and the next run tries it again`);
				return {
					repos,
					failures,
				};
			}
			if (isTransient(error)) {
				core.warning(`installation ${installation.id} ${failureMessage(error)}, even when read again; GitHub failing doesn’t fail the run, and the next run tries it again`);
				return {
					repos,
					failures,
				};
			}
			core.warning(`installation ${installation.id} ${failureMessage(error)}`);
			return {
				repos,
				failures: failures + 1,
			};
		}
	}, initial);
}
