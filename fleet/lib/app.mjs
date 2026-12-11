import * as core from '@actions/core';
import { getOctokit } from '@actions/github';
import { GitHub, defaults } from '@actions/github/lib/utils';
import { createAppAuth } from '@octokit/auth-app';
import { retry as retryPlugin } from '@octokit/plugin-retry';

import { npmReadme, readmePath } from '../readme/readme.mjs';
import { mergeConfig, parseConfig } from './config.mjs';
import { accountLogin, awaitingApproval } from './installations.mjs';

/** @typedef {ReturnType<typeof getOctokit>} Octokit */
/** @import { Config } from './config.mjs' */
/** @import { RootEntry } from '../readme/readme.mjs' */
/** @typedef {{ name: string, text: string | null }} WorkflowFile */
// an `external` state is a fork's source the App isn't installed on: its `installationId` is borrowed from the fork, for reading only; `readme` is the text of the file npm takes as its README, `readmeName` (see `npmReadme`), or, when there's none, of `README.md`, if that can be read; `readmeAmbiguous` are the files npm could take as it, when it can't be told which
/**
 * @typedef {{
 *   owner: string,
 *   name: string,
 *   repository: string,
 *   installationId: number,
 *   private: boolean,
 *   archived: boolean,
 *   defaultBranch: string | null,
 *   config: Config,
 *   configError: string | null,
 *   hasConfig: boolean,
 *   stateError: string | null,
 *   packageJson: string | null,
 *   packageJsonRegular: boolean,
 *   workflows: WorkflowFile[] | null,
 *   readme: string | null,
 *   readmeName: string | null,
 *   readmeAmbiguous: string[],
 *   readmeRegular: boolean,
 *   fork: boolean,
 *   source: { repository: string, archived: boolean, private: boolean } | null,
 *   external: boolean,
 * }} RepoState
 */
/** @typedef {{ owner: string, name: string, repository: string, private: boolean, archived: boolean, defaultBranch: string | null }} Upstream */
// a fork's `upstream` is its immediate parent, which "Sync fork" fetches from; `null` when it couldn't be read
/** @typedef {RepoState & { upstream: Upstream | null }} ForkState */
/** @typedef {{ scope: string, message: string }} Failure */
/** @typedef {{ repository: string, private: boolean, error: string }} Unread */
/** @typedef {{ name: string, full_name: string, private: boolean, fork?: boolean, owner: { login: string } }} InstalledRepo */
/** @typedef {ReturnType<typeof parseConfig> & { private?: boolean }} AccountDefaults */
/** @typedef {{ installationId: number, account: AccountDefaults, external: boolean }} Context */
// `committer` decides which installed repositories are maintained, and so processed, and which forks' sources are (see `maintainedBy`)
/** @typedef {{ sourceAccounts?: Set<string>, committer?: string }} Options */
/** @typedef {(repository: string, reader: () => Promise<Octokit>) => Promise<boolean>} Maintained */
/**
 * @template {RepoState} T
 * @typedef {{
 *   keep: (repo: InstalledRepo) => boolean,
 *   read: (octokit: Octokit, context: Context, batch: InstalledRepo[]) => Promise<T[]>,
 *   maintained: (repo: InstalledRepo, reader: () => Promise<Octokit>) => Promise<boolean>,
 * }} Reading
 */
/** @import { Installation } from './installations.mjs' */

const batchSize = 20;

// a fork's source is the root of its network; three levels of parents covers any fork chain seen in practice
const fragment = `
fragment origin on Repository {
	nameWithOwner
	isArchived
	isPrivate
}
fragment state on Repository {
	nameWithOwner
	isArchived
	isPrivate
	isFork
	parent { ...origin parent { ...origin parent { ...origin } } }
	defaultBranchRef { name }
	config: object(expression: "HEAD:.github/ljharb-actions.json") { ... on Blob { text } }
	packageJson: object(expression: "HEAD:package.json") { ... on Blob { text } }
	readme: object(expression: "HEAD:README.md") { ... on Blob { text isTruncated } }
	root: object(expression: "HEAD:") { ... on Tree { entries { name mode } } }
	workflows: object(expression: "HEAD:.github/workflows") {
		... on Tree { entries { name type object { ... on Blob { text } } } }
	}
}`;

// a fork's immediate parent, which is what GitHub's "Sync fork" fetches from; only ever read for forks (see `discoverForks`), so that no other report's query changes
const upstreamFragment = `
fragment upstream on Repository {
	nameWithOwner
	isArchived
	isPrivate
	defaultBranchRef { name }
}`;

/** @type {() => void} */
function ignore() {}

// only a server error (or not reaching GitHub at all, which Octokit reports as a 500) is transient: a client error is GitHub's answer, and asking again only delays it; a request that creates something (a comment, an issue, a PR, a gist, an Actions variable) is made with `request: { retries: 0 }` instead, since GitHub can fail one after making it, and asking again would make it twice (or fail, as already made)
const retry = { doNotRetry: Array.from({ length: 100 }, (_, i) => 400 + i) };

// GitHub's current REST API version: a request without one gets `2022-11-28`, which GitHub deprecates (so Octokit warns about each request it answers with a `Deprecation` header), and stops supporting on 10 March 2028; nothing the fleet sends or reads changed in this one (see https://docs.github.com/en/rest/about-the-rest-api/breaking-changes). GraphQL isn't versioned this way.
const apiVersion = '2026-03-10';

/**
 * An Octokit plugin that asks for every REST request to be answered as of `apiVersion`.
 * @type {(octokit: Pick<Octokit, 'hook'>) => void}
 */
function versioned(octokit) {
	octokit.hook.before('request', (options) => {
		if (options.url !== '/graphql') {
			Object.assign(options.headers, { 'x-github-api-version': apiVersion });
		}
	});
}

/**
 * An Octokit that retries GitHub's transient errors a few times (see `retry`), and asks for GitHub's current REST API version (see `apiVersion`), for one repository's requests: for a private one, Octokit's own log (eg, its deprecation warnings) is dropped, since it quotes request URLs, which name the repository, and run logs are public.
 * @type {(token: string, isPrivate: boolean) => Octokit}
 */
export function octokitFor(token, isPrivate) {
	const log = {
		debug: ignore,
		info: ignore,
		warn: ignore,
		error: ignore,
	};
	// Octokit's own log, and the one its requests use (which is otherwise `console`); `request` replaces the default one rather than merging with it, so the default's proxy-aware `agent` and `fetch` are kept explicitly
	const quiet = isPrivate ? { log, request: { ...defaults.request, log } } : {};
	return getOctokit(token, { ...quiet, retry }, retryPlugin, versioned);
}

/**
 * Whether a failure is GitHub refusing a request for going over a rate limit (see https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit): an HTTP 429; or an HTTP 403 that says so, with an `x-ratelimit-remaining` of `0` (the primary limit), a `retry-after`, or a message naming a secondary rate limit (as any other 403 is GitHub's answer). Asking again later can work, but unlike a transient failure (see `isTransient`), never right away: that only spends more of the limit, and GitHub may ban an integration that keeps on.
 * @type {(error: unknown) => boolean}
 */
export function isRateLimited(error) {
	if (!error || typeof error !== 'object' || !('status' in error)) {
		return false;
	}
	if (error.status === 429) {
		return true;
	}
	if (error.status !== 403) {
		return false;
	}
	const response = 'response' in error && error.response && typeof error.response === 'object' ? error.response : {};
	/** @type {Record<string, unknown>} */
	const headers = 'headers' in response && response.headers && typeof response.headers === 'object' ? /** @type {Record<string, unknown>} */ (response.headers) : {};
	return String(headers['x-ratelimit-remaining']) === '0'
		|| 'retry-after' in headers
		|| ('message' in error && typeof error.message === 'string' && (/secondary rate limit/i).test(error.message));
}

/**
 * What of a failure is safe for public output: an API error's text can quote what it couldn't read (eg, an organization's restrictions, or a private repository's name), so only its HTTP status, whether it was a rate limit (see `isRateLimited`), and GraphQL error types are kept.
 * @type {(error: unknown) => string[]}
 */
export function failureDetails(error) {
	/** @type {string[]} */
	const details = [];
	if (error && typeof error === 'object') {
		if ('status' in error && typeof error.status === 'number') {
			details.push(`HTTP ${error.status}`);
		}
		if (isRateLimited(error)) {
			details.push('rate limited');
		}
		if ('errors' in error && Array.isArray(error.errors)) {
			new Set(error.errors.map((e) => e?.type).filter((type) => typeof type === 'string' && (/^[A-Z_]+$/).test(type))).forEach((type) => {
				details.push(type);
			});
		}
	}
	return details;
}

/**
 * A failure's message for public output (see `failureDetails`): what couldn't be done (eg, `synced`) is `read` unless it says otherwise.
 * @type {(error: unknown, done?: string) => string}
 */
export function failureMessage(error, done = 'read') {
	const details = failureDetails(error);
	return `could not be ${done}${details.length > 0 ? ` (${details.join(', ')})` : ''}`;
}

/**
 * Whether a failure is GitHub's own, and transient: an HTTP 5xx (which is also how Octokit reports not reaching GitHub at all; see `retry`), so asking again later can work. A failure without a status can't be told apart from a bug of the fleet's own, so it never is.
 * @type {(error: unknown) => boolean}
 */
export function isTransient(error) {
	return !!error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' && error.status >= 500;
}

/**
 * What to do about a failure to get an installation token: GitHub refusing one (eg, with an HTTP 422, for a permission the installation hasn't approved, or a 404, where the App isn't installed) is fixed as `help` says; but GitHub failing to make one (HTTP 5xx, still, once retried: see `retry`, and `isTransient`), or refusing one for a rate limit (see `isRateLimited`), says nothing about the App's permissions, so asking again later can work.
 * @type {(error: unknown, help: string) => string}
 */
export function tokenHelp(error, help) {
	if (isRateLimited(error)) {
		return 'GitHub refused to make one for a rate limit, which isn’t about the App’s permissions: try again later';
	}
	return isTransient(error)
		? 'GitHub failed to make one, even when asked again, which isn’t about the App’s permissions: try again later'
		: help;
}

/** @type {(appId: string, privateKey: string) => ReturnType<typeof createAppAuth>} */
export function appAuth(appId, privateKey) {
	// installation tokens are asked for with requests retried, and versioned, like any other (see `retry` and `apiVersion`); an Octokit without a token leaves the App's own authorization to `createAppAuth`, and its requests' log is `console`, as `createAppAuth`'s own would be, since they name only an installation
	return createAppAuth({
		appId,
		privateKey,
		request: new (GitHub.plugin(retryPlugin, versioned))({ retry }).request,
	});
}

/** @type {(auth: ReturnType<typeof createAppAuth>, quiet?: boolean) => Promise<Octokit>} */
export async function appOctokit(auth, quiet = false) {
	const { token } = await auth({ type: 'app' });
	return octokitFor(token, quiet);
}

// the login of the App's bot user, which is what an installation token acts as
/** @type {(auth: ReturnType<typeof createAppAuth>, quiet?: boolean) => Promise<string>} */
export async function botLogin(auth, quiet = false) {
	const kit = await appOctokit(auth, quiet);
	const { data: app } = await kit.rest.apps.getAuthenticated();
	if (!app?.slug) {
		throw new Error('could not determine the GitHub App’s slug');
	}
	return `${app.slug}[bot]`;
}

/** @type {(auth: ReturnType<typeof createAppAuth>, installationId: number, options?: { repositoryNames?: string[], permissions?: Record<string, string> }) => Promise<string>} */
export async function installationToken(auth, installationId, options = {}) {
	const { token } = await auth({
		type: 'installation',
		installationId,
		...options,
	});
	return token;
}

/**
 * For each of `states`, what `read` reads of it, with its installation's token, which asks only for `permissions`; in their order. A state that couldn't be read at all is only its `stateError`, and a failure to read one is only that repository's error, which keeps only its HTTP status, since it can quote what it couldn't read (see `failureMessage`).
 * An installation token expires an hour after it's made, and a run can take hours, so each repository's is asked of `auth` anew: `createAppAuth` gives the one it already made for 59 minutes, a minute less than it lasts, and only then asks GitHub for another (see `getCache` in `@octokit/auth-app`). An installation whose token couldn't be had isn't asked again, so each of its repositories is only that failure.
 * A fork's source is read with its fork's installation's token (see `RepoState`), as any public repository can be.
 * One repository at a time, to stay clear of secondary rate limits, with private ones quiet (see `octokitFor`), and last, so that where one would fall among the public ones, or how long one took, isn't shown.
 * @template T
 * @template {RepoState} S
 * @param {ReturnType<typeof createAppAuth>} auth
 * @param {S[]} states
 * @param {Record<string, string>} permissions
 * @param {(octokit: Octokit, state: S) => Promise<T>} read
 * @returns {Promise<(T | Unread)[]>}
 */
// eslint-disable-next-line max-params
export async function eachRepo(auth, states, permissions, read) {
	/** @type {Set<string>} */
	const masked = new Set();
	/** @type {Map<number, Promise<string>>} */
	const refused = new Map();
	/** @type {(installationId: number) => Promise<string>} */
	async function tokenFor(installationId) {
		const pending = refused.get(installationId) ?? installationToken(auth, installationId, { permissions });
		pending.catch(() => refused.set(installationId, pending));
		const token = await pending;
		if (!masked.has(token)) {
			masked.add(token);
			core.setSecret(token);
		}
		return token;
	}
	const indexed = states.map((state, index) => ({ state, index }));
	/** @type {(T | Unread)[]} */
	const results = [];
	await indexed.filter(({ state }) => !state.private).concat(indexed.filter(({ state }) => state.private)).reduce(
		async (previous, { state, index }) => {
			await previous;
			const base = { repository: state.repository, private: state.private };
			results[index] = state.stateError
				? { ...base, error: state.stateError }
				: await tokenFor(state.installationId)
					.then((token) => read(octokitFor(token, state.private), state))
					.catch((error) => ({ ...base, error: failureMessage(error) }));
		},
		Promise.resolve(),
	);
	return results;
}

// a public App can be installed by anyone, so only accounts listed here are ever processed
/** @type {(list: string, fallback: string) => Set<string>} */
export function parseAccounts(list, fallback) {
	const accounts = list.split(/[\s,]+/).map((a) => a.trim().toLowerCase()).filter(Boolean);
	return new Set(accounts.length > 0 ? accounts : [fallback.toLowerCase()].filter(Boolean));
}

/** @type {(entries: { name: string, type: string, object?: { text?: string } }[] | undefined) => WorkflowFile[] | null} */
function workflowFiles(entries) {
	return entries
		? entries.filter((e) => e.type === 'blob').map((e) => ({ name: e.name, text: e.object?.text ?? null }))
		: null;
}

// a regular file's mode, `100644`: not executable (`100755`), nor a symbolic link (`120000`)
const regularMode = 0o100644;

/** @type {(entries: { name: string, mode: number }[] | undefined, name: string) => boolean} */
function isRegularFile(entries, name) {
	return !!entries?.some((e) => e.name === name && e.mode === regularMode);
}

// a directory's mode, and a submodule's, neither of which npm takes as a README
const treeMode = 0o40000;
const submoduleMode = 0o160000;

/** @type {(repo: Record<string, any> | null | undefined) => RootEntry[]} */
function rootEntries(repo) {
	/** @type {{ name: string, mode: number }[]} */
	const entries = repo?.root?.entries ?? [];
	return entries.map(({ name, mode }) => ({ name, directory: mode === treeMode || mode === submoduleMode }));
}

/** @type {(entries: { name: string }[] | undefined) => boolean} */
function isBare(entries) {
	return !!entries && !entries.some((e) => e.name === '.github' || e.name === 'package.json');
}

/** @type {(repo: Record<string, any> | null | undefined) => RepoState['source']} */
function forkSource(repo) {
	let root = repo?.isFork ? repo.parent : null;
	while (root?.parent) {
		root = root.parent;
	}
	return root ? {
		repository: root.nameWithOwner,
		archived: Boolean(root.isArchived),
		private: Boolean(root.isPrivate),
	} : null;
}

/** @type {(context: Context, r: InstalledRepo, repo: Record<string, any> | null | undefined) => RepoState} */
function toState(
	{
		installationId,
		account,
		external,
	},
	r,
	repo,
) {
	const own = parseConfig(repo?.config?.text, '`.github/ljharb-actions.json`');
	const readme = npmReadme(rootEntries(repo));
	const isPrivate = Boolean(r.private || repo?.isPrivate);
	// a private `.github` repository's defaults (and their errors) apply only to private repositories: any effect on a public one's public report, or fixing, would show what's in a private file
	const inherited = account.private && !isPrivate ? parseConfig(null, '') : account;
	const config = mergeConfig(inherited.config, own.config);
	// an account's `.github` repository holds its defaults, and usually has no workflows of its own, so it's only checked when its own file asks for that
	if (r.name.toLowerCase() === '.github' && !('workflows' in own.config)) {
		config.workflows = false;
	}
	// the templates are for a node package: its tests and `pretest`, plus the PR helpers (`rebase.yml`, `require-allow-edits.yml`) that go with them. A repository with neither a `package.json` nor a `.github` (eg, only a README and images) isn't one, and has no workflows to drift from; an account's defaults don't opt it in, since `node-pretest.yml` is required and would fail without a `package.json` (and it has no `.github/ljharb-actions.json` of its own). One whose root couldn't be read (eg, an empty one) is still checked
	if (isBare(repo?.root?.entries)) {
		config.workflows = false;
	}
	return {
		owner: r.owner.login,
		name: r.name,
		repository: r.full_name,
		installationId,
		private: isPrivate,
		archived: Boolean(repo?.isArchived),
		defaultBranch: repo?.defaultBranchRef?.name ?? null,
		config,
		configError: [inherited.error, own.error].filter(Boolean).join('; ') || null,
		hasConfig: typeof repo?.config?.text === 'string',
		stateError: repo ? null : 'could not read the repository’s state',
		packageJson: repo?.packageJson?.text ?? null,
		packageJsonRegular: isRegularFile(repo?.root?.entries, 'package.json'),
		workflows: workflowFiles(repo?.workflows?.entries),
		// a README too big for GitHub to give all of isn't read at all, so that it's never checked by only its start
		readme: repo?.readme?.isTruncated ? null : repo?.readme?.text ?? null,
		readmeName: readme.name,
		readmeAmbiguous: readme.ambiguous,
		readmeRegular: readme.name !== null && isRegularFile(repo?.root?.entries, readme.name),
		fork: Boolean(r.fork || repo?.isFork),
		source: forkSource(repo),
		external,
	};
}

/** @type {(error: unknown) => Record<string, any>} */
function partialData(error) {
	// GitHub's "Something went wrong while executing your query" is retried as a server error (see `retry`), whose error has the last attempt's partial data only on its response
	/** @type {{ data?: unknown, response?: { data?: { data?: unknown } } }} */
	const failure = Object(error);
	const partial = 'data' in failure ? failure.data : failure.response?.data?.data;
	if (partial && typeof partial === 'object') {
		return partial;
	}
	throw error;
}

/**
 * Reads each of `repos` with one GraphQL query, as `select` has it (given each one's index, `j`, whose owner and name are the variables `$o<j>` and `$n<j>`, and, when it has an `expression`, that is `$e<j>`), as `r<j>`, with `fragments`.
 * @type {(octokit: Octokit, repos: { repo: InstalledRepo, expression?: string }[], selection: { select: (j: number) => string, fragments?: string }) => Promise<Record<string, any>>}
 */
async function query(octokit, repos, { select, fragments = '' }) {
	const variables = Object.fromEntries(repos.flatMap(({ repo: r, expression }, j) => [[`o${j}`, r.owner.login], [`n${j}`, r.name]].concat(expression === undefined ? [] : [[`e${j}`, expression]])));
	const text = `query(${repos.map(({ expression }, j) => `$o${j}: String!, $n${j}: String!${expression === undefined ? '' : `, $e${j}: String!`}`).join(', ')}) {
		${repos.map((_, j) => `r${j}: repository(owner: $o${j}, name: $n${j}) { ${select(j)} }`).join('\n')}
	}
	${fragments}`;
	// one inaccessible repo fails the whole query, but the rest of the batch is still in the partial data
	return octokit.graphql(text, variables).catch(partialData);
}

/**
 * Each of `batch`'s parts of what `read` reads of it, all at once; or, when that fails (a 502, a timeout), one at a time, so only one that itself fails is lost (`null`).
 * @type {<T>(batch: T[], read: (items: T[]) => Promise<Record<string, any>>) => Promise<(Record<string, any> | null | undefined)[]>}
 */
async function readEach(batch, read) {
	try {
		const data = await read(batch);
		return batch.map((_, j) => data[`r${j}`]);
	} catch {
		return Promise.all(batch.map((item) => read([item]).then((data) => data.r0, () => null)));
	}
}

/**
 * `repos`, as `batch`'s state was read, with the README npm takes (see `npmReadme`), for each one where that isn't `README.md` (which the state already has), read in its place: since the state's query can only read a file it names, that's another query, of only those, which can fail as the state's can, losing the repository's state, rather than reading it without its README.
 * @type {(octokit: Octokit, batch: InstalledRepo[], repos: (Record<string, any> | null | undefined)[]) => Promise<(Record<string, any> | null | undefined)[]>}
 */
async function withReadmes(octokit, batch, repos) {
	const others = batch.flatMap((repo, j) => {
		const { name } = npmReadme(rootEntries(repos[j]));
		const other = {
			repo,
			expression: `HEAD:${name}`,
			j,
		};
		return name === null || name === readmePath ? [] : [other];
	});
	if (others.length === 0) {
		return repos;
	}
	const read = await readEach(others, (items) => query(octokit, items, { select: (j) => `readme: object(expression: $e${j}) { ... on Blob { text isTruncated } }` }));
	const readmes = new Map(others.map(({ j }, k) => [j, read[k]]));
	return repos.map((repo, j) => {
		const found = readmes.get(j);
		if (!readmes.has(j)) {
			return repo;
		}
		return found ? { ...repo, readme: found.readme } : null;
	});
}

/** @type {(octokit: Octokit, batch: InstalledRepo[], selection: { select: string, fragments: string }) => Promise<(Record<string, any> | null | undefined)[]>} */
async function readBatch(octokit, batch, { select, fragments }) {
	const repos = await readEach(batch, (items) => query(octokit, items.map((repo) => ({ repo })), { select: () => select, fragments }));
	return withReadmes(octokit, batch, repos);
}

/** @type {(octokit: Octokit, context: Context, batch: InstalledRepo[]) => Promise<RepoState[]>} */
async function batchStates(octokit, context, batch) {
	const read = await readBatch(octokit, batch, { select: '...state', fragments: fragment });
	return batch.map((r, j) => toState(context, r, read[j]));
}

/** @type {(repo: Record<string, any> | null | undefined) => Upstream | null} */
function upstreamOf(repo) {
	/** @type {{ nameWithOwner: string, isArchived?: boolean, isPrivate?: boolean, defaultBranchRef?: { name: string } | null } | null | undefined} */
	const parent = repo?.isFork ? repo.upstream : null;
	if (!parent) {
		return null;
	}
	const [owner, name] = parent.nameWithOwner.split('/');
	return {
		owner,
		name,
		repository: parent.nameWithOwner,
		private: Boolean(parent.isPrivate),
		archived: Boolean(parent.isArchived),
		defaultBranch: parent.defaultBranchRef?.name ?? null,
	};
}

/** @type {(octokit: Octokit, context: Context, batch: InstalledRepo[]) => Promise<ForkState[]>} */
async function batchForks(octokit, context, batch) {
	const read = await readBatch(octokit, batch, { select: '...state upstream: parent { ...upstream }', fragments: `${fragment}${upstreamFragment}` });
	return batch.map((r, j) => {
		const state = toState(context, r, read[j]);
		const upstream = upstreamOf(read[j]);
		// GitHub keeps a private repository's forks private; a public fork whose upstream is private anyway is treated as private too, since its output would name that upstream
		return {
			...state,
			private: state.private || Boolean(upstream?.private),
			upstream,
		};
	});
}

/** @type {(error: unknown) => boolean} */
function onlyNotFound(error) {
	/** @type {unknown[]} */
	const errors = error && typeof error === 'object' && 'errors' in error && Array.isArray(error.errors) ? error.errors : [];
	return errors.length > 0 && errors.every((e) => typeof e === 'object' && e !== null && 'type' in e && e.type === 'NOT_FOUND');
}

// an account without a readable `.github` repository just has no defaults
/** @type {(octokit: Octokit, owner: string) => Promise<AccountDefaults>} */
async function accountDefaults(octokit, owner) {
	const data = await octokit.graphql(
		`query($owner: String!) {
		repository(owner: $owner, name: ".github") {
			isPrivate
			defaults: object(expression: "HEAD:ljharb-actions.json") { ... on Blob { text } }
		}
	}`,
		{ owner },
	).catch((error) => {
		// a blocked read (eg, SSO or an IP allow list) must not silently drop the account's opt-outs
		if (onlyNotFound(error)) {
			return partialData(error);
		}
		throw error;
	});
	const parsed = parseConfig(data?.repository?.defaults?.text, `\`${owner}/.github\`’s \`ljharb-actions.json\``, { account: true });
	if (!data?.repository?.isPrivate) {
		return parsed;
	}
	// only the account's private repositories use these defaults, and none of their errors are shown, but a private file's is still never more specific than this
	return {
		config: parsed.config,
		error: parsed.error && 'the account’s defaults are invalid',
		private: true,
	};
}

// what reading a repository's state needs
/** @type {Record<string, string>} */
export const readPermissions = { contents: 'read', metadata: 'read' };

/** @type {(auth: ReturnType<typeof createAppAuth>, installationId: number) => Promise<Octokit>} */
async function readOctokit(auth, installationId) {
	return octokitFor(await installationToken(auth, installationId, { permissions: readPermissions }), false);
}

// the App can't see anyone's permissions on a repository (and a fork's source isn't even one it's installed on), so a commit whose committer is `committer` stands in for write access; that also counts their commits in PRs merged with a merge commit, so the allowed accounts, and source accounts, are the real gate
/** @type {(octokit: Octokit, repository: string, committer: string) => Promise<boolean>} */
async function hasCommitted(octokit, repository, committer) {
	const [owner, repo] = repository.split('/');
	try {
		const { data } = await octokit.rest.repos.listCommits({
			owner,
			repo,
			committer,
			per_page: 1, // eslint-disable-line camelcase
		});
		return data.length > 0;
	} catch (error) {
		// an empty repository
		if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
			return false;
		}
		throw error;
	}
}

/**
 * Whether a repository is maintained here by `committer`, and so processed: when it's in `committer`'s own account, or `committer` has committed to its default branch (see `hasCommitted`), which reads it with the Octokit `reader` gives, only then. A PR merged in GitHub's web UI has `web-flow` as its committer, so a repository of `committer`'s own may have none of their commits; and a commit `committer` only authored doesn't count, since anyone can merge one. With no `committer`, every repository is. Each repository is checked once, however often it's asked about.
 * @type {(committer: string) => Maintained}
 */
export function maintainedBy(committer) {
	/** @type {Map<string, Promise<boolean>>} */
	const checks = new Map();
	const login = committer.toLowerCase();
	/** @type {Maintained} */
	function isMaintained(repository, reader) {
		const key = repository.toLowerCase();
		const check = checks.get(key) ?? (!login || key.split('/')[0] === login
			? Promise.resolve(true)
			: reader().then((octokit) => hasCommitted(octokit, repository, committer)));
		checks.set(key, check);
		return check;
	}
	return isMaintained;
}

/**
 * A repository's error when whether it's maintained (see `maintainedBy`) couldn't be told, which keeps only its HTTP status (see `failureMessage`).
 * @type {(error: unknown) => string}
 */
export function maintenanceError(error) {
	return `whether it’s maintained here ${failureMessage(error, 'told')}`;
}

/**
 * Each of `repos`, in order, that `maintained` says is (see `maintainedBy`), read with `token`, quiet for a private one (see `octokitFor`); one at a time, to stay clear of secondary rate limits. One whose check failed is kept, with that `error`, so that it's neither silently dropped, nor processed as if it were maintained.
 * @template {{ full_name: string, private: boolean }} R
 * @param {string} token
 * @param {R[]} repos
 * @param {(repo: R, reader: () => Promise<Octokit>) => Promise<boolean>} maintained
 * @returns {Promise<({ repo: R } | { repo: R, error: unknown })[]>}
 */
export async function maintainedRepos(token, repos, maintained) {
	/** @type {({ repo: R } | { repo: R, error: unknown })[]} */
	const kept = [];
	await repos.reduce(
		async (previous, repo) => {
			await previous;
			try {
				if (await maintained(repo, async () => octokitFor(token, repo.private))) {
					kept.push({ repo });
				}
			} catch (error) {
				kept.push({ repo, error });
			}
		},
		Promise.resolve(),
	);
	return kept;
}

/**
 * @template {RepoState} T
 * @param {ReturnType<typeof createAppAuth>} auth
 * @param {Installation} installation
 * @param {Reading<T>} reading
 * @returns {Promise<T[]>}
 */
async function installationStates(
	auth,
	installation,
	{
		keep,
		read,
		maintained,
	},
) {
	const token = await installationToken(auth, installation.id, { permissions: readPermissions });
	const octokit = octokitFor(token, false);
	const listed = (await octokit.paginate('GET /installation/repositories', { per_page: 100 })).filter(keep); // eslint-disable-line camelcase
	const checked = await maintainedRepos(token, listed, maintained);
	if (checked.length === 0) {
		return [];
	}
	const repos = checked.map(({ repo }) => repo);
	const context = {
		installationId: installation.id,
		account: await accountDefaults(octokit, accountLogin(installation)),
		external: false,
	};
	/** @type {T[]} */
	const states = [];
	// one batch at a time per installation, to stay well clear of GraphQL rate and resource limits
	for (let i = 0; i < repos.length; i += batchSize) {
		states.push(...await read(octokit, context, repos.slice(i, i + batchSize))); // eslint-disable-line no-await-in-loop
	}
	// one whose check failed is still read, so that it's reported with that error (see `maintenanceError`), as one whose state couldn't be read is
	return states.map((state, i) => {
		const check = checked[i];
		return 'error' in check ? { ...state, stateError: maintenanceError(check.error) } : state;
	});
}

/** @typedef {{ repository: string, installationId: number }} Candidate */

// a fork's source, when it's public, unarchived, and in an allowed account the App has no installation on at all (an installed account's repositories are its own business, even when its installation failed)
/** @type {(installed: RepoState[], sourceAccounts: Set<string>, installedAccounts: Set<string>) => Candidate[]} */
function sourceCandidates(installed, sourceAccounts, installedAccounts) {
	/** @type {Map<string, Candidate>} */
	const candidates = new Map();
	// a private fork's source isn't checked either: that it's checked at all would show the fork exists
	installed.forEach(({
		source,
		installationId,
		private: isPrivate,
	}) => {
		const key = source?.repository.toLowerCase() ?? '';
		const owner = key.split('/')[0];
		if (source && !isPrivate && !source.archived && !source.private && sourceAccounts.has(owner) && !installedAccounts.has(owner) && !candidates.has(key)) {
			candidates.set(key, { repository: source.repository, installationId });
		}
	});
	return Array.from(candidates.values());
}

// forks are never checked themselves; their sources are, when they're maintained (see `maintainedBy`), which needs a `committer`
/** @type {(auth: ReturnType<typeof createAppAuth>, installed: RepoState[], options: Required<Options> & { installedAccounts: Set<string>, maintained: Maintained }) => Promise<{ states: RepoState[], failures: Failure[] }>} */
async function sourceStates(
	auth,
	installed,
	{
		sourceAccounts,
		committer,
		installedAccounts,
		maintained,
	},
) {
	const candidates = committer ? sourceCandidates(installed, sourceAccounts, installedAccounts) : [];
	/** @type {Failure[]} */
	const failures = [];
	/** @type {Candidate[]} */
	const committed = [];
	// one at a time, to stay clear of secondary rate limits
	await candidates.reduce(
		async (previous, candidate) => {
			await previous;
			try {
				if (await maintained(candidate.repository, () => readOctokit(auth, candidate.installationId))) {
					committed.push(candidate);
				}
			} catch (error) {
				failures.push({
					scope: `source ${candidate.repository}`,
					message: error instanceof Error ? error.message : String(error),
				});
			}
		},
		Promise.resolve(),
	);

	const account = parseConfig(null, '');
	const states = [];
	// any installation can read a public repository; each source keeps its own fork's installation, though nothing may write with it
	for (let i = 0; i < committed.length; i += batchSize) {
		const batch = committed.slice(i, i + batchSize);
		const octokit = await readOctokit(auth, batch[0].installationId); // eslint-disable-line no-await-in-loop
		const repos = batch.map(({ repository }) => {
			const [owner, name] = repository.split('/');
			return {
				name,
				full_name: repository, // eslint-disable-line camelcase
				private: false,
				fork: false,
				owner: { login: owner },
			};
		});
		const context = {
			installationId: batch[0].installationId,
			account,
			external: true,
		};
		const batchResults = await batchStates(octokit, context, repos); // eslint-disable-line no-await-in-loop
		states.push(...batchResults.map((state, j) => ({ ...state, installationId: batch[j].installationId })));
	}
	return { states: states.filter((s) => !s.fork), failures };
}

/** @type {WeakSet<Failure>} */
const skips = new WeakSet();

/**
 * Whether a failure from `discover` is only an installation on an account that isn't allowed, which was skipped on purpose, rather than something that couldn't be read.
 * @type {(failure: Failure) => boolean}
 */
export function isSkippedAccount(failure) {
	return skips.has(failure);
}

/** @type {() => boolean} */
function always() {
	return true;
}

// shared by `discover` and `discoverForks`, so that both see the same installations, accounts, and approvals
/**
 * @template {RepoState} T
 * @param {ReturnType<typeof createAppAuth>} auth
 * @param {Set<string>} accounts
 * @param {Record<string, string>} needs
 * @param {Reading<T>} reading
 * @returns {Promise<{ installations: Installation[], states: T[], failures: Failure[], waiting: Installation[] }>}
 */
// eslint-disable-next-line max-params
async function readInstallations(auth, accounts, needs, reading) {
	const app = await appOctokit(auth);
	const installations = await app.paginate('GET /app/installations', { per_page: 100 }); // eslint-disable-line camelcase

	/** @type {Failure[]} */
	const failures = [];
	const allowed = installations.filter((i) => {
		const login = accountLogin(i);
		if (!accounts.has(login.toLowerCase())) {
			// this is logged, and listed in the public drift issue, but an account that isn't allowed may have installed the App only on its private repositories, so its login isn't named
			const failure = { scope: `installation ${i.id}`, message: 'its account is not in the allowed accounts; skipped' };
			skips.add(failure);
			failures.push(failure);
			return false;
		}
		return !i.suspended_at;
	});
	const {
		ready,
		waiting,
		failures: unavailable,
	} = await awaitingApproval(app, allowed, { ...readPermissions, ...needs });
	unavailable.forEach((failure) => {
		failures.push(failure);
	});

	const states = await Promise.all(ready.map((installation) => installationStates(auth, installation, reading).catch((error) => {
		failures.push({
			scope: `installation ${installation.id}`,
			message: failureMessage(error),
		});
		/** @type {T[]} */
		const none = [];
		return none;
	})));

	return {
		installations,
		states: states.flat(),
		failures,
		waiting,
	};
}

/**
 * Every repository the App is installed on in `accounts` that `committer` maintains (see `maintainedBy`; forks are dropped, so only their sources ever are checked), and, per `options`, the sources of their forks, as it is; one whose check failed has that as its `stateError` (see `maintainedRepos`); what couldn't be read; and the logins of the accounts whose installation is waiting on them to approve the permissions reading needs, or `needs` (what the caller then does with them), which aren't failures (see `awaitingApproval`).
 * @type {(auth: ReturnType<typeof createAppAuth>, accounts: Set<string>, options?: Options & { needs?: Record<string, string> }) => Promise<{ states: RepoState[], failures: Failure[], waiting: string[] }>}
 */
export async function discover(
	auth,
	accounts,
	{
		sourceAccounts = new Set(),
		committer = '',
		needs = {},
	} = {},
) {
	const maintained = maintainedBy(committer);
	const {
		installations,
		states: installed,
		failures,
		waiting,
	} = await readInstallations(auth, accounts, needs, {
		keep: always,
		read: batchStates,
		// a fork is dropped, whether it's maintained or not, so it's never checked
		maintained: (r, reader) => (r.fork ? Promise.resolve(true) : maintained(r.full_name, reader)),
	});
	const installedAccounts = new Set(installations.map((i) => accountLogin(i).toLowerCase()));
	const sources = await sourceStates(auth, installed, {
		sourceAccounts,
		committer,
		installedAccounts,
		maintained,
	});

	return {
		states: [...installed.filter((s) => !s.fork), ...sources.states].sort((a, b) => a.repository.localeCompare(b.repository)),
		failures: [...failures, ...sources.failures.sort((a, b) => a.scope.localeCompare(b.scope))],
		waiting: waiting.map(accountLogin),
	};
}

// only forks are read here, and never their sources, so what `discover` finds for every other report never changes; a fork is maintained as any other repository is (see `maintainedBy`)
/**
 * @type {(auth: ReturnType<typeof createAppAuth>, accounts: Set<string>, options?: { needs?: Record<string, string>, committer?: string }) => Promise<{ forks: ForkState[], failures: Failure[], waiting: string[] }>}
 */
export async function discoverForks(auth, accounts, { needs = {}, committer = '' } = {}) {
	const maintained = maintainedBy(committer);
	const {
		states,
		failures,
		waiting,
	} = await readInstallations(auth, accounts, needs, {
		keep: (r) => Boolean(r.fork),
		read: batchForks,
		maintained: (r, reader) => maintained(r.full_name, reader),
	});
	return {
		forks: states.sort((a, b) => a.repository.localeCompare(b.repository)),
		failures,
		waiting: waiting.map(accountLogin),
	};
}
