import { generateKeyPairSync } from 'crypto';

import { defaults } from '@actions/github/lib/utils';
import nock from 'nock';

// a mocked error is the scenario's answer, not a transient one: every Octokit's requests default to `@actions/github`'s `defaults.request`, so none of them are retried (see `test/fleet/lib/retry.mjs` for the retrying itself)
const { request } = defaults;
if (!request) {
	throw new TypeError('`@actions/github` has no request defaults to turn retrying off in');
}
export const requestDefaults = request;
Object.assign(requestDefaults, { retries: 0 });

/**
 * A fork's parent, as far up as the query reads.
 * @typedef {{
 *   nameWithOwner: string,
 *   isArchived?: boolean,
 *   isPrivate?: boolean,
 *   parent?: ParentData | null,
 * }} ParentData
 */
/**
 * @typedef {{
 *   nameWithOwner?: string,
 *   isArchived?: boolean,
 *   isPrivate?: boolean,
 *   isFork?: boolean,
 *   parent?: ParentData | null,
 *   upstream?: { nameWithOwner: string, isArchived?: boolean, isPrivate?: boolean, defaultBranchRef?: { name: string } | null } | null,
 *   defaultBranchRef?: { name: string } | null,
 *   config?: { text?: string } | null,
 *   packageJson?: { text?: string } | null,
 *   readme?: { text?: string, isTruncated?: boolean } | null,
 *   root?: { entries?: { name: string, mode: number }[] } | null,
 *   workflows?: { entries?: { name: string, type: string, object?: { text?: string } | null }[] } | null,
 * }} RepositoryData
 */
/**
 * A repository: `files` are what a query for a file of its, by name (as `HEAD:<name>`, eg, a README that isn't `README.md`), reads, which `filesFail` fails (with a 502), whenever that's in a `batch` of several, or `always`.
 * @typedef {{
 *   data?: RepositoryData,
 *   files?: Record<string, { text?: string, isTruncated?: boolean } | null>,
 *   filesFail?: 'batch' | 'always',
 *   missing?: boolean,
 *   failInBatch?: boolean,
 *   failAlways?: boolean,
 *   broken?: boolean,
 * }} RepoSpec
 */
/**
 * An account's `.github` repository: with `text`, its `ljharb-actions.json` has that text; with `noFile`, the repository exists without one;
 * `error` fails the query outright; `nullData` fails it with errors and no usable partial data;
 * `partialErrors` replies with partial data (a null repository) and exactly those GraphQL errors; with `private`, the repository is private.
 * Unspecified, the repository is not found: GraphQL partial data with a NOT_FOUND error.
 * @typedef {{
 *   private?: boolean,
 *   text?: string,
 *   noFile?: boolean,
 *   error?: ErrorReply,
 *   nullData?: boolean,
 *   partialErrors?: unknown[],
 * }} AccountSpec
 */
/** @typedef {{ name: string, full_name: string, private: boolean, fork?: boolean, owner: { login: string } }} InstalledRepo */
/** @typedef {{ status: number, body?: unknown }} ErrorReply */
/**
 * @typedef {{
 *   installations?: unknown[] | ErrorReply,
 *   appSlug?: string | null,
 *   appPermissions?: Record<string, string>,
 *   repoInstallations?: Record<string, number | ErrorReply>,
 *   deniedPermissions?: string[],
 *   tokens?: Record<string, ErrorReply>,
 *   installationRepos?: Record<string, InstalledRepo[] | ErrorReply>,
 *   repos?: Record<string, RepoSpec>,
 *   accounts?: Record<string, AccountSpec>,
 *   graphqlNullData?: string[],
 *   graphqlStringData?: string[],
 *   commits?: Record<string, number | ErrorReply>,
 *   commitsDelay?: number,
 *   issues?: ({ user?: { login?: string } } & Record<string, unknown>)[],
 *   created?: Record<string, unknown>,
 *   createError?: ErrorReply,
 *   commentErrorAfter?: number,
 *   gists?: Gist[],
 *   gistNoHistory?: boolean,
 *   gistError?: ErrorReply,
 *   minimized?: string[],
 *   nodesError?: ErrorReply,
 *   minimizeFails?: string[],
 *   protection?: Record<string, unknown>,
 *   protectionWriteError?: ErrorReply,
 *   collaborators?: Record<string, unknown[] | ErrorReply>,
 *   orgOwners?: Record<string, unknown[] | ErrorReply>,
 *   orgMembers?: Record<string, unknown[] | ErrorReply>,
 *   orgBase?: Record<string, string | ErrorReply>,
 *   orgTeams?: Record<string, { slug: string }[] | ErrorReply>,
 *   teamMembers?: Record<string, unknown[] | ErrorReply>,
 *   repoTeams?: Record<string, { slug: string, permissions?: Record<string, boolean> }[] | ErrorReply>,
 *   memberPermissions?: Record<string, Record<string, boolean> | ErrorReply>,
 *   branches?: Record<string, string[] | ErrorReply>,
 *   renamedBranches?: Record<string, Record<string, string>>,
 *   compare?: Record<string, { ahead_by: number, behind_by: number } | ErrorReply>,
 *   mergeUpstream?: Record<string, string | ErrorReply>,
 * }} Scenario
 */
/*
 * `branches`, keyed by `owner/name`, are the branches reading one there finds (unspecified, every one), or an error;
 * `renamedBranches`, keyed by `owner/name`, maps a branch renamed there to its new name, which reading the old one replies with, as following GitHub's redirect does;
 * `compare`, keyed by the `owner/name` compared in, is how far ahead and behind its head is (unspecified, neither), or an error;
 * `mergeUpstream`, keyed by the fork's `owner/name`, is the `merge_type` syncing it replies with (unspecified, `fast-forward`), or an error.
 */
/*
 * `protection`, keyed by `owner/name`, is what reading a branch's protection there replies (unspecified, or `null`, a 404 saying it isn't protected): its protection, or an error; an array is what each read replies, in turn, its last one from then on.
 * Writing it replies with what was written, or fails with `protectionWriteError`.
 * `collaborators`, keyed by `owner/name`, are the collaborators listing them there finds (unspecified, none), as many to a page as `per_page` asks, or an error.
 * `orgOwners`, keyed by organization, are the members listing them there with `role=admin` finds (unspecified, none), as many to a page as `per_page` asks, or an error;
 * `orgMembers`, keyed by organization, are the members listing them there with any other `role`, or none, finds (unspecified, its `orgOwners`), as many to a page as `per_page` asks, or an error.
 * `orgBase`, keyed by organization, is the `default_repository_permission` reading it replies with (unspecified, none at all), or an error.
 * `orgTeams`, keyed by organization, are the teams listing them there finds (unspecified, none), and `teamMembers`, keyed by `org/slug`, a team's members (unspecified, none), as many to a page as `per_page` asks, or an error.
 * `repoTeams`, keyed by `owner/name`, are the teams with access listing them there finds (unspecified, none), as many to a page as `per_page` asks, or an error.
 * `memberPermissions`, keyed by `owner/name/username`, are the `permissions` asking for a user's permission there replies with (unspecified, only `pull`), or an error; without it, asking isn't mocked here.
 */
/**
 * The token user's gists, listed 100 to a page (as `per_page` asks), most recently updated first, with the names of their `files`;
 * `gistError` fails creating or updating one; each write of one makes a revision, numbered in order (`rev1`, `rev2`, and so on), which a reply to it has as the first of its `history` (but with `gistNoHistory`, has no `history`).
 * @typedef {{ id: string, description: string | null, public: boolean, files?: Record<string, unknown> }} Gist
 */
/*
 * The App (`GET /app`) has the slug `appSlug` (unspecified, `fleet-bot`; `null`, none), and the permissions `appPermissions` (unspecified, none listed);
 * `repoInstallations`, keyed by `owner/name`, is the id of the installation on a repository (unspecified, 99), or an error;
 * a token asking for any of the `deniedPermissions` is refused, as one the installation hasn't been granted is.
 * Listing issues with a `creator` lists only theirs: the ones whose `user.login` it is.
 * Looking comments up by node id, each of `minimized` is already hidden (`nodesError` fails that); hiding one of `minimizeFails` fails, as GitHub refuses a token without the permission it needs.
 */
/** @typedef {{ method: string, path: string, body: any, authorization: string }} Recorded */

/** @type {string | undefined} */
let key;

// a throwaway key, only ever used to sign JWTs that the mocked API accepts
/** @type {() => string} */
export function privateKey() {
	key ??= generateKeyPairSync('rsa', {
		modulusLength: 2048,
		publicKeyEncoding: { type: 'spki', format: 'pem' },
		privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
	}).privateKey;
	return key;
}

/** @type {(owner: string, name: string, extra?: Partial<InstalledRepo>) => InstalledRepo} */
export function installedRepo(owner, name, extra = {}) {
	return {
		name,
		full_name: `${owner}/${name}`, // eslint-disable-line camelcase
		private: false,
		owner: { login: owner },
		...extra,
	};
}

/** @type {(reply: unknown) => reply is ErrorReply} */
function isErrorReply(reply) {
	return !!reply && typeof reply === 'object' && !Array.isArray(reply) && 'status' in reply;
}

/** @type {(scenario: Scenario, owner: string) => [number, unknown]} */
function accountReply(scenario, owner) {
	const spec = scenario.accounts?.[owner];
	if (!spec) {
		return [
			200,
			{
				data: { repository: null },
				errors: [{ type: 'NOT_FOUND', path: ['repository'], message: `Could not resolve to a Repository with the name '${owner}/.github'.` }],
			},
		];
	}
	if (spec.error) {
		return [spec.error.status, spec.error.body ?? { message: 'error' }];
	}
	if (spec.nullData) {
		return [200, { data: null, errors: [{ message: 'something went wrong' }] }];
	}
	if (spec.partialErrors) {
		return [200, { data: { repository: null }, errors: spec.partialErrors }];
	}
	return [200, { data: { repository: { isPrivate: Boolean(spec.private), defaults: spec.noFile ? null : { text: spec.text } } } }];
}

/** @type {(specs: RepoSpec[], variables: Record<string, string>) => [number, unknown]} */
function filesReply(specs, variables) {
	if (specs.some((s) => s.filesFail === 'always' || (s.filesFail === 'batch' && specs.length > 1))) {
		return [502, { message: 'Bad Gateway' }];
	}
	return [200, { data: Object.fromEntries(specs.map((s, j) => [`r${j}`, { readme: s.files?.[variables[`e${j}`].replace(/^HEAD:/, '')] ?? null }])) }];
}

/** @type {(scenario: Scenario, variables: Record<string, string>) => [number, unknown]} */
function graphqlReply(scenario, variables) {
	if ('owner' in variables) {
		return accountReply(scenario, variables.owner);
	}
	if ('ids' in variables) {
		/** @type {string[]} */
		const none = [];
		return scenario.nodesError
			? [scenario.nodesError.status, scenario.nodesError.body ?? { message: 'error' }]
			: [200, { data: { nodes: none.concat(variables.ids).map((id) => ({ id, isMinimized: (scenario.minimized ?? []).includes(id) })) } }];
	}
	if ('classifier' in variables) {
		return (scenario.minimizeFails ?? []).includes(variables.id)
			? [200, { data: { minimizeComment: null }, errors: [{ type: 'FORBIDDEN', message: `Resource not accessible by integration: ${variables.id}` }] }]
			: [200, { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } }];
	}
	const repos = scenario.repos ?? {};
	/** @type {string[]} */
	const names = [];
	for (let j = 0; `o${j}` in variables; j += 1) {
		names.push(`${variables[`o${j}`]}/${variables[`n${j}`]}`);
	}
	const specs = names.map((n) => repos[n] ?? { missing: true });
	if ('e0' in variables) {
		return filesReply(specs, variables);
	}
	if (specs.some((s) => s.failAlways || (s.failInBatch && names.length > 1))) {
		return [502, { message: 'Bad Gateway' }];
	}
	if (names.some((n) => (scenario.graphqlNullData ?? []).includes(n))) {
		return [200, { data: null, errors: [{ message: 'something went wrong' }] }];
	}
	if (names.some((n) => (scenario.graphqlStringData ?? []).includes(n))) {
		return [200, { data: 'nope', errors: [{ message: 'something odd went wrong' }] }];
	}
	/** @type {Record<string, unknown>} */
	const data = {};
	/** @type {unknown[]} */
	const errors = [];
	specs.forEach((s, j) => {
		// a `broken` repository's part of the query fails as GitHub's own errors do, which Octokit's retrying only looks for in the first error
		if (s.broken) {
			data[`r${j}`] = null;
			errors.unshift({ path: [`r${j}`], message: 'Something went wrong while executing your query. Please include `ABCD:1234` when reporting this issue.' });
		} else if (s.missing) {
			data[`r${j}`] = null;
			errors.push({ type: 'NOT_FOUND', path: [`r${j}`], message: `Could not resolve to a Repository with the name '${names[j]}'.` });
		} else {
			data[`r${j}`] = { nameWithOwner: names[j], ...s.data };
		}
	});
	return [200, errors.length > 0 ? { data, errors } : { data }];
}

/**
 * A page of `reply` (or its error), as many to a page as `path`'s `per_page` asks, linking to the next, if there is one.
 * @type {(path: string, reply: unknown[] | ErrorReply) => [number, unknown] | [number, unknown, Record<string, string>]}
 */
function paged(path, reply) {
	if (isErrorReply(reply)) {
		return [reply.status, reply.body ?? { message: 'error' }];
	}
	const [route, search] = path.split('?');
	const query = new URLSearchParams(search);
	const perPage = Number(query.get('per_page') ?? 30);
	const page = Number(query.get('page') ?? 1);
	query.set('page', String(page + 1));
	/** @type {Record<string, string>} */
	const headers = reply.length > page * perPage ? { link: `<https://api.github.com${route}?${query}>; rel="next"` } : {};
	return [
		200,
		reply.slice((page - 1) * perPage, page * perPage),
		headers,
	];
}

const tokenPrefix = 'ghs_installation_';

/**
 * Mocks the parts of the GitHub API the fleet App uses, recording every request.
 * Returns a function that removes the interceptors.
 * @type {(scenario: Scenario, record: (r: Recorded) => void) => () => void}
 */
export function mockGitHub(scenario, record) {
	const scope = nock('https://api.github.com').persist();
	/** @type {(handler: (request: { path: string, body: any, authorization: string }) => [number, unknown] | [number, unknown, Record<string, string>]) => (req: Request) => Promise<[number, unknown] | [number, unknown, Record<string, string>]>} */
	const handle = (handler) => async (req) => {
		const url = new URL(req.url);
		const path = `${url.pathname}${url.search}`;
		const text = await req.text();
		const body = text ? JSON.parse(text) : null;
		const authorization = req.headers.get('authorization') ?? '';
		record({
			method: req.method,
			path,
			body,
			authorization,
		});
		return handler({ path, body, authorization });
	};

	const interceptors = [
		scope.get(/^\/app\/installations(?:\?.*)?$/),
		scope.get('/app'),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/installation$/),
		scope.post(/^\/app\/installations\/\d+\/access_tokens$/),
		scope.get(/^\/installation\/repositories(?:\?.*)?$/),
		scope.post('/graphql'),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/issues(?:\?.*)?$/),
		scope.post(/^\/repos\/[^/]+\/[^/]+\/issues$/),
		scope.patch(/^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/),
		scope.post(/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/commits(?:\?.*)?$/),
		scope.get(/^\/gists(?:\?.*)?$/),
		scope.post('/gists'),
		scope.patch(/^\/gists\/[^/]+$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+\/protection$/),
		scope.put(/^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+\/protection$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/compare\/[^/?]+(?:\?.*)?$/),
		scope.post(/^\/repos\/[^/]+\/[^/]+\/merge-upstream$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/collaborators(?:\?.*)?$/),
		scope.get(/^\/orgs\/[^/]+\/members(?:\?.*)?$/),
		scope.get(/^\/orgs\/[^/]+$/),
		scope.get(/^\/orgs\/[^/]+\/teams(?:\?.*)?$/),
		scope.get(/^\/orgs\/[^/]+\/teams\/[^/]+\/members(?:\?.*)?$/),
		scope.get(/^\/repos\/[^/]+\/[^/]+\/teams(?:\?.*)?$/),
	];

	const [installations, app, repoInstallation, tokens, installationRepos, graphql, listIssues, createIssue, updateIssue, comment, commits, listGists, createGist, updateGist, readProtection, writeProtection, readBranch, compare, mergeUpstream, listCollaborators, listMembers, readOrg, listOrgTeams, listTeamMembers, listRepoTeams] = interceptors;

	installations.reply(handle(() => {
		const reply = scenario.installations ?? [];
		return isErrorReply(reply) ? [reply.status, reply.body ?? { message: 'error' }] : [200, reply];
	}));
	app.reply(handle(() => [
		200,
		{
			id: 1,
			...scenario.appSlug === null ? {} : { slug: scenario.appSlug ?? 'fleet-bot' },
			...scenario.appPermissions ? { permissions: scenario.appPermissions } : {},
		},
	]));
	repoInstallation.reply(handle(({ path }) => {
		const reply = scenario.repoInstallations?.[path.split('/').slice(2, 4).join('/')] ?? 99;
		return isErrorReply(reply) ? [reply.status, reply.body ?? { message: 'Not Found' }] : [200, { id: reply }];
	}));
	tokens.reply(handle(({ path, body }) => {
		const id = path.split('/')[3];
		const error = scenario.tokens?.[id];
		if (error) {
			return [error.status, error.body ?? { message: 'token error' }];
		}
		if (Object.keys(body?.permissions ?? {}).some((name) => scenario.deniedPermissions?.includes(name))) {
			return [422, { message: 'The permissions requested are not granted to this installation.' }];
		}
		return [
			201,
			{
				token: `${tokenPrefix}${id}`,
				expires_at: '2099-01-01T00:00:00Z', // eslint-disable-line camelcase
				permissions: body?.permissions ?? {},
				repository_selection: 'all', // eslint-disable-line camelcase
			},
		];
	}));
	installationRepos.reply(handle(({ authorization }) => {
		const id = authorization.slice(authorization.indexOf(tokenPrefix) + tokenPrefix.length);
		const reply = scenario.installationRepos?.[id] ?? [];
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		return [200, { total_count: reply.length, repositories: reply }]; // eslint-disable-line camelcase
	}));
	graphql.reply(handle(({ body }) => graphqlReply(scenario, body.variables)));
	listIssues.reply(handle(({ path }) => {
		const creator = new URLSearchParams(path.split('?')[1]).get('creator');
		return [200, (scenario.issues ?? []).filter((i) => !creator || i.user?.login === creator)];
	}));
	createIssue.reply(handle(() => (scenario.createError
		? [scenario.createError.status, scenario.createError.body ?? { message: 'error' }]
		: [201, scenario.created ?? { number: 1, html_url: 'https://github.com/created/1' }]))); // eslint-disable-line camelcase
	updateIssue.reply(handle(() => [200, {}]));
	// `commentErrorAfter`: that many comments are created, and the rest fail
	let comments = 0;
	comment.reply(handle(({ path }) => {
		comments += 1;
		if (typeof scenario.commentErrorAfter === 'number' && comments > scenario.commentErrorAfter) {
			return [500, { message: 'comment failed' }];
		}
		// as the App's bot, as every comment the App makes is
		return [
			201,
			{
				id: comments,
				html_url: `https://github.com${path.replace(/\/comments$/, '').replace('/repos/', '/')}#issuecomment-${comments}`, // eslint-disable-line camelcase
				user: { login: 'fleet-bot[bot]', type: 'Bot' },
			},
		];
	}));
	// keyed by `owner/name` as requested; unspecified, a repository has no matching commits
	const listCommits = handle(({ path }) => {
		const reply = scenario.commits?.[path.split('/').slice(2, 4).join('/')] ?? 0;
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		return [200, Array.from({ length: reply }, (_, i) => ({ sha: `sha${i}` }))];
	});
	// `commitsDelay` holds each reply back that many milliseconds after the request is recorded
	commits.reply(async (/** @type {Request} */ req) => {
		const reply = await listCommits(req);
		await new Promise((resolve) => { setTimeout(resolve, scenario.commitsDelay ?? 0); });
		return reply;
	});

	listGists.reply(handle(({ path }) => {
		const query = new URLSearchParams(path.split('?')[1]);
		const perPage = Number(query.get('per_page') ?? 30);
		const page = Number(query.get('page') ?? 1);
		const gists = scenario.gists ?? [];
		const more = gists.length > page * perPage;
		/** @type {Record<string, string>} */
		const headers = more ? { link: `<https://api.github.com/gists?per_page=${perPage}&page=${page + 1}>; rel="next"` } : {};
		return [
			200,
			gists.slice((page - 1) * perPage, page * perPage),
			headers,
		];
	}));
	let revisions = 0;
	/** @type {(id: string, body: any) => [number, unknown]} */
	const gistReply = (id, body) => {
		if (scenario.gistError) {
			return [scenario.gistError.status, scenario.gistError.body ?? { message: 'error' }];
		}
		revisions += 1;
		return [
			200,
			{
				id,
				html_url: `https://gist.github.com/${id}`, // eslint-disable-line camelcase
				// a file set to `null` is deleted
				files: Object.fromEntries(Object.keys(body.files).filter((name) => body.files[name] !== null).map((name) => [
					name,
					{ filename: name, raw_url: `https://gist.githubusercontent.com/fleet-user/${id}/raw/0123abc/${name}` }, // eslint-disable-line camelcase
				])),
				...scenario.gistNoHistory ? {} : { history: [{ version: `rev${revisions}` }] },
			},
		];
	};
	createGist.reply(handle(({ body }) => gistReply('new-gist', body)));
	updateGist.reply(handle(({ path, body }) => gistReply(path.split('/')[2], body)));

	/** @type {Map<string, number>} */
	const protectionReads = new Map();
	readProtection.reply(handle(({ path }) => {
		const repository = path.split('/').slice(2, 4).join('/');
		const spec = scenario.protection?.[repository] ?? null;
		const read = protectionReads.get(repository) ?? 0;
		protectionReads.set(repository, read + 1);
		/** @type {unknown[]} */
		const replies = [];
		const reply = replies.concat(spec).at(Array.isArray(spec) ? Math.min(read, spec.length - 1) : 0) ?? null;
		if (reply === null) {
			return [404, { message: 'Branch not protected' }];
		}
		return isErrorReply(reply) ? [reply.status, reply.body ?? { message: 'error' }] : [200, reply];
	}));
	writeProtection.reply(handle(({ body }) => {
		const error = scenario.protectionWriteError;
		return error ? [error.status, error.body ?? { message: 'error' }] : [200, body];
	}));

	listCollaborators.reply(handle(({ path }) => paged(path, scenario.collaborators?.[path.split('?')[0].split('/').slice(2, 4).join('/')] ?? [])));
	listMembers.reply(handle(({ path }) => {
		const [route, search] = path.split('?');
		const org = route.split('/')[2];
		const owners = scenario.orgOwners?.[org] ?? [];
		return paged(path, new URLSearchParams(search).get('role') === 'admin' ? owners : scenario.orgMembers?.[org] ?? owners);
	}));
	readOrg.reply(handle(({ path }) => {
		const login = path.split('/')[2];
		const reply = scenario.orgBase?.[login];
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		return [200, reply === undefined ? { login } : { login, default_repository_permission: reply }]; // eslint-disable-line camelcase
	}));
	listOrgTeams.reply(handle(({ path }) => paged(path, scenario.orgTeams?.[path.split('?')[0].split('/')[2]] ?? [])));
	listTeamMembers.reply(handle(({ path }) => {
		const parts = path.split('?')[0].split('/');
		return paged(path, scenario.teamMembers?.[`${parts[2]}/${parts[4]}`] ?? []);
	}));
	listRepoTeams.reply(handle(({ path }) => paged(path, scenario.repoTeams?.[path.split('?')[0].split('/').slice(2, 4).join('/')] ?? [])));
	// only with `memberPermissions`, so as not to stand in for the commands' own mock of asking for a commenter's permission (see `test/fleet/commands/helpers/preload.mjs`)
	const { memberPermissions } = scenario;
	if (memberPermissions) {
		const readPermission = scope.get(/^\/repos\/[^/]+\/[^/]+\/collaborators\/[^/]+\/permission$/);
		interceptors.push(readPermission);
		readPermission.reply(handle(({ path }) => {
			const parts = path.split('/');
			const reply = memberPermissions[`${parts[2]}/${parts[3]}/${parts[5]}`] ?? { pull: true };
			if (isErrorReply(reply)) {
				return [reply.status, reply.body ?? { message: 'error' }];
			}
			return [
				200,
				{
					permission: 'read',
					user: {
						login: parts[5],
						type: 'User',
						permissions: reply,
					},
				},
			];
		}));
	}

	readBranch.reply(handle(({ path }) => {
		const parts = path.split('/');
		const repository = parts.slice(2, 4).join('/');
		const reply = scenario.branches?.[repository];
		const branch = decodeURIComponent(parts[5]);
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		const renamed = scenario.renamedBranches?.[repository]?.[branch];
		if (renamed) {
			return [200, { name: renamed }];
		}
		return !reply || reply.includes(branch) ? [200, { name: branch }] : [404, { message: 'Branch not found' }];
	}));
	compare.reply(handle(({ path }) => {
		const reply = scenario.compare?.[path.split('/').slice(2, 4).join('/')] ?? { ahead_by: 0, behind_by: 0 }; // eslint-disable-line camelcase
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		return [200, { ...reply, commits: [] }];
	}));
	mergeUpstream.reply(handle(({ path, body }) => {
		const reply = scenario.mergeUpstream?.[path.split('/').slice(2, 4).join('/')] ?? 'fast-forward';
		if (isErrorReply(reply)) {
			return [reply.status, reply.body ?? { message: 'error' }];
		}
		return [200, { message: 'synced', merge_type: reply, base_branch: `upstream:${body?.branch}` }]; // eslint-disable-line camelcase
	}));

	return () => {
		interceptors.forEach((i) => nock.removeInterceptor(i));
	};
}
