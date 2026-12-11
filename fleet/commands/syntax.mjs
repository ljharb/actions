import {
	botBranches,
	fixBranch,
	readmeBranch,
	relockBranch,
} from '../lib/branches.mjs';
import { code } from '../lib/markdown.mjs';
import {
	aliases as protectionAliases,
	categories as protectionCategories,
	fields as protectionFields,
} from '../protection/settings.mjs';
import { categories as readmeCategories } from '../readme/readme.mjs';

/** @import { Category } from '../drift/fix.mjs' */
/** @import { Category as ReadmeCategory } from '../readme/readme.mjs' */
/** @import { Category as ProtectionCategory } from '../protection/settings.mjs' */
/**
 * Which report a command is on: the workflow drift report, the README drift report, or the branch protection drift report.
 * @typedef {'workflows' | 'readme' | 'protection'} Report
 */
/** @typedef {Category | ReadmeCategory | ProtectionCategory} AnyCategory */
/** @typedef {{ repositories: Set<string>, accounts: Set<string>, files: Set<string>, categories: Set<AnyCategory> }} Filters */
/** @typedef {'fix' | 'merge'} Verb */
/** @typedef {{ dryRun: boolean, line: string, filters: Filters }} Invocation */
/** @typedef {{ type: 'none' } | { type: 'error', message: string } | Invocation & { type: 'fix' } | Invocation & { type: 'merge' }} Command */

/** @type {readonly Category[]} */
export const workflowCategories = Object.freeze([
	'missing', 'drifted', 'unexpected',
]);

/**
 * What's particular to each report's commands: the kinds of discrepancy its filters take (and other names for some of them, `aliases`), whether they take file names, and the branches of the App's that its `/fix` opens PRs from (`null`, for one that opens none) and its `/merge` merges PRs from (none, for one without `/merge`).
 * @type {Record<Report, { categories: readonly AnyCategory[], aliases: ReadonlyMap<string, AnyCategory>, files: boolean, fixBranch: string | null, mergeBranches: readonly string[] }>}
 */
export const reports = {
	workflows: {
		categories: workflowCategories,
		aliases: new Map(),
		files: true,
		fixBranch,
		mergeBranches: Object.freeze([fixBranch, relockBranch]),
	},
	readme: {
		categories: readmeCategories,
		aliases: new Map(),
		files: false,
		fixBranch: readmeBranch,
		mergeBranches: Object.freeze([readmeBranch]),
	},
	// its `/fix` changes protection through GitHub's API, without a PR, so there's nothing for a `/merge` to merge
	protection: {
		categories: protectionCategories,
		aliases: protectionAliases,
		files: false,
		fixBranch: null,
		mergeBranches: Object.freeze([]),
	},
};

/** @type {readonly Report[]} */
export const reportKinds = Object.freeze([
	'workflows', 'readme', 'protection',
]);

// what each report is called, in a reply that says a filter is one of its
/** @type {Record<Report, string>} */
const reportNames = {
	workflows: 'workflow drift report',
	readme: 'README drift report',
	protection: 'branch protection drift report',
};
// GitHub's rules for a login: alphanumerics and single hyphens, neither leading nor trailing, at most 39 characters
const login = '[a-z\\d](?:[a-z\\d]|-(?=[a-z\\d])){0,38}';
const loginPattern = new RegExp(`^${login}$`, 'i');
// an account is written `owner/*`, so that a bare word is never one: it's only ever a kind of discrepancy, or a workflow file name
const accountPattern = new RegExp(`^(?<owner>${login})/\\*$`, 'i');
const repositoryPattern = new RegExp(`^${login}/[\\w.-]+$`, 'i');
const workflowPattern = /^[\w.-]+\.ya?ml$/i;
const or = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * Whether `value` is a GitHub login, by GitHub's rules for one.
 * @type {(value: unknown) => boolean}
 */
export function isLogin(value) {
	return typeof value === 'string' && loginPattern.test(value);
}

/**
 * Some of the comment's own text, whole, as inert Markdown; a reply too long for one comment is split across several.
 * @type {(text: string) => string}
 */
export function quote(text) {
	return code(text);
}

/** @type {(token: string) => token is Category} */
export function isWorkflowCategory(token) {
	return workflowCategories.some((category) => category === token);
}

/**
 * The branches of the report whose `/merge` merges PRs from `branch` (see `reports`): what that report counts as the App's PRs; every one of the App's branches, for one no report's `/merge` merges.
 * @type {(branch: string) => readonly string[]}
 */
export function reportBranches(branch) {
	return Object.values(reports).find((r) => r.mergeBranches.includes(branch))?.mergeBranches ?? botBranches;
}

/**
 * The filters each report's commands take; `any` is every report's at once, for reading a command on an issue without knowing which report it's on (their kinds of discrepancy never overlap), which is only ever for telling which repositories it's about, and which command it is (see `identify` in `./replies.mjs`, which doesn't tell a filter's kind apart), so it also reads a bare login as the account it was before accounts were written `owner/*`.
 * @type {Record<Report | 'any', { categories: readonly AnyCategory[], aliases: ReadonlyMap<string, AnyCategory>, files: boolean }>}
 */
const grammars = {
	...reports,
	any: {
		categories: [
			...workflowCategories,
			...readmeCategories,
			...protectionCategories,
		],
		aliases: new Map(Object.values(reports).flatMap((r) => Array.from(r.aliases))),
		files: true,
	},
};

/**
 * The kind of discrepancy `token` (lowercased) is on `grammar`'s issue, by its name or another (see `reports`), if it's one.
 * @type {(grammar: Report | 'any', token: string) => AnyCategory | undefined}
 */
function categoryOf(grammar, token) {
	const { categories, aliases } = grammars[grammar];
	return categories.find((category) => category === token) ?? aliases.get(token);
}

/**
 * Whether `token` (lowercased) names a kind of discrepancy on any report's issue.
 * @type {(token: string) => boolean}
 */
export function isKindName(token) {
	return !!categoryOf('any', token);
}

/**
 * What each filter of `name` (a command, with `verb`) can be on `grammar`'s issue: said when one is none of those, so it can be corrected.
 * @type {(grammar: Report | 'any', verb: Verb, name: string) => string}
 */
function accepted(grammar, verb, name) {
	const { categories, files } = grammars[grammar];
	/** @type {string[]} */
	const kinds = [
		'a repository (`owner/name`)',
		'an account (`owner/*`)',
	];
	return `Each filter of ${code(name)} here is ${or.format(verb === 'merge' ? kinds : kinds.concat(
		files ? ['a workflow file name (`*.yml` or `*.yaml`)'] : [],
		`a kind of discrepancy (${or.format(categories.map(code))})`,
	))}.`;
}

/**
 * The reply to `unknown` filters (as typed) of `name` (a command, with `verb`) on `grammar`'s issue: what each can be instead, and, since a word alone is never an account, how to write as one each that could be a login.
 * @type {(unknown: string[], grammar: Report | 'any', verb: Verb, name: string) => string}
 */
// eslint-disable-next-line max-params
function unknownFilters(unknown, grammar, verb, name) {
	const logins = unknown.filter((raw) => loginPattern.test(raw));
	const hint = logins.length > 0 ? ` An account is written with \`/*\`: ${logins.map((raw) => quote(`${raw}/*`)).join(', ')}.` : '';
	return `Unknown ${unknown.length === 1 ? 'filter' : 'filters'}: ${unknown.map(quote).join(', ')}. ${accepted(grammar, verb, name)}${hint}`;
}

/** @type {(word: string | undefined) => word is Verb} */
export function isVerb(word) {
	return word === 'fix' || word === 'merge';
}

/** @type {(options?: { heading?: boolean, report?: Report }) => string} */
export function legend({ heading = true, report = 'workflows' } = {}) {
	if (report === 'protection') {
		return [
			...heading ? ['### Commands', ''] : [],
			'Comment on the branch protection drift report issue with one of these as the first line of the comment:',
			'',
			'- `/fix <filters>`: in each repository this report covers that matches, change its default branch’s classic protection, through GitHub’s API (with no PR), to match the fleet’s consensus (and what its account’s defaults pin), and to require the checks the workflow templates run; everything else about it (eg, who can push, and the other checks it requires) is kept as it is.',
			'- `/dry-run fix <filters>`: reply with what `/fix` would change, without changing anything.',
			'',
			'At least one filter is required. Each is, case-insensitively, a repository (`owner/name`), an account (`owner/*`), or a kind of discrepancy: `unprotected` (or `protected`), `settings` (every setting), `checks`, or a single setting, as the consensus table names it:',
			'',
			`${protectionFields.map(code).join(', ')}.`,
			'',
			'Only the kinds of discrepancy given (any one of them) are fixed, in the repositories that match. A review setting is only fixed where reviews are required, and `strict` only where status checks are, unless the same command also requires them (eg, `reviews required_approving_review_count`, or `checks strict`). On a repository with several maintainers, or whose maintainers couldn’t be read, `enforce_admins` and `allow_force_pushes` are never changed on a branch that’s protected, whatever the filters, and protecting one that isn’t enforces admins and blocks force pushes, unless its account’s defaults pin them: what the report warns about there is never fixed. There’s no `/merge`, since there are no PRs. For example:',
			'',
			'- `/dry-run fix owner/*`: what fixing everything in `owner`’s repositories would do',
			'- `/fix owner/name checks`: add only the missing required checks, in only `owner/name`',
			'- `/fix owner/* other-owner/* unprotected`: protect the unprotected default branches of `owner`’s and `other-owner`’s repositories',
			'- `/fix owner/* allow_deletions lock_branch`: fix only `allow_deletions` and `lock_branch`, in `owner`’s repositories',
			'',
			'Only people with write access to this repository can run them.',
		].join('\n');
	}
	if (report === 'readme') {
		return [
			...heading ? ['### Commands', ''] : [],
			'Comment on the README drift report issue with one of these as the first line of the comment:',
			'',
			`- \`/fix <filters>\`: in each repository this report covers that matches, open (or update) a PR, from its \`${readmeBranch}\` branch, that renames its README to \`README.md\` when npm reads it under another name (in a commit of its own), and makes its heading, the badges under it, and the link definitions they use match the fleet’s.`,
			'- `/dry-run fix <filters>`: reply with what `/fix` would do, without changing anything.',
			`- \`/merge <filters>\`: in each repository the App is installed on that matches, fast-forward the default branch to each open PR the App’s bot opened from its \`${readmeBranch}\` branch, once every check on it has passed (or been skipped); one whose checks haven’t finished yet is queued, and merged once they pass.`,
			'- `/dry-run merge <filters>`: reply with what `/merge` would do, without changing or queueing anything.',
			'',
			'At least one filter is required. Each is, case-insensitively, a repository (`owner/name`), an account (`owner/*`), or a kind of discrepancy (`filename`, `heading`, `badges`, or `links`); `/merge` takes only repositories and accounts. Only the kinds of discrepancy given (any one of them) are fixed, in the repositories that match. For example:',
			'',
			'- `/dry-run fix owner/*`: what fixing everything in `owner`’s repositories would do',
			'- `/fix owner/name links`: fix only the link definitions, in only `owner/name`',
			'- `/fix owner/* other-owner/* badges links`: fix the badges, and the definitions they use, in `owner`’s and `other-owner`’s repositories',
			'- `/merge owner/name other-owner/*`: merge the bot’s README PRs in `owner/name` and in `other-owner`’s repositories',
			'',
			'Only people with write access to this repository can run them.',
		].join('\n');
	}
	return [
		...heading ? ['### Commands', ''] : [],
		'Comment on the workflow drift report issue with one of these as the first line of the comment:',
		'',
		'- `/fix <filters>`: in each repository this report covers that matches, open (or update) a PR, from its `fleet/workflows` branch, that makes its workflow files match the templates.',
		'- `/dry-run fix <filters>`: reply with what `/fix` would do, without changing anything.',
		`- \`/merge <filters>\`: in each repository this report covers that matches, fast-forward the default branch to each open PR the App’s bot opened from its \`${fixBranch}\` or \`${relockBranch}\` branch, once every check on it has passed (or been skipped); one whose checks haven’t finished yet is queued, and merged once they pass.`,
		'- `/dry-run merge <filters>`: reply with what `/merge` would do, without changing or queueing anything.',
		'',
		'At least one filter is required. Each is, case-insensitively, a repository (`owner/name`), an account (`owner/*`), a workflow file name (`*.yml` or `*.yaml`), or a kind of discrepancy (`missing`, `drifted`, or `unexpected`); `/merge` takes only repositories and accounts. Only files that match every kind of filter given (any one filter of each kind) are fixed. For example:',
		'',
		'- `/dry-run fix owner/*`: what fixing everything in `owner`’s repositories would do',
		'- `/fix owner/name rebase.yml`: fix only `rebase.yml`, in only `owner/name`',
		'- `/fix owner/* other-owner/* missing`: add the missing files to `owner`’s and `other-owner`’s repositories',
		'- `/merge owner/name other-owner/*`: merge the bot’s PRs in `owner/name` and in `other-owner`’s repositories',
		'',
		'Only people with write access to this repository can run them.',
	].join('\n');
}

/**
 * The command on the first line of a comment, if it's one.
 * An `error`'s message is Markdown, with any of the comment's own text in it kept inert.
 * @type {(body: string, grammar?: Report | 'any') => Command}
 */
export function parseCommand(body, grammar = 'workflows') {
	const line = body.split(/\r?\n/, 1)[0].trim();
	if (!line.startsWith('/')) {
		return { type: 'none' };
	}
	const words = line.split(/[\s,]+/);
	const first = words[0].toLowerCase();
	const dryRun = first === '/dry-run';
	const verb = dryRun ? words[1]?.toLowerCase() : first.slice(1);
	if (!isVerb(verb)) {
		return { type: 'error', message: `Unknown command: ${quote(line)}.` };
	}
	const name = dryRun ? `/dry-run ${verb}` : `/${verb}`;
	if (verb === 'merge' && grammar !== 'any' && reports[grammar].mergeBranches.length === 0) {
		return { type: 'error', message: `${code(name)} isn’t a command on the ${reportNames[grammar]}’s issue: its \`/fix\` opens no PRs, so there are none to merge.` };
	}
	const tokens = words.slice(dryRun ? 2 : 1).filter(Boolean);
	if (tokens.length === 0) {
		return { type: 'error', message: `${code(name)} needs at least one filter: every repository at once is too broad.` };
	}

	/** @type {Filters} */
	const filters = {
		repositories: new Set(),
		accounts: new Set(),
		files: new Set(),
		categories: new Set(),
	};
	/** @type {string[]} */
	const unknown = [];
	/** @type {string[]} */
	const elsewhere = [];
	tokens.forEach((raw) => {
		const token = raw.toLowerCase();
		const category = categoryOf(grammar, token);
		const account = accountPattern.exec(token)?.groups?.owner;
		if (category) {
			filters.categories.add(category);
		} else if (grammars[grammar].files && workflowPattern.test(token)) {
			filters.files.add(token);
		} else if (account) {
			filters.accounts.add(account);
		} else if (grammar === 'any' && loginPattern.test(token)) {
			// a command from before accounts were written `owner/*` (the bot never ran one like it since) is read as it was then, so that its replies are still found
			filters.accounts.add(token);
		} else if (repositoryPattern.test(token)) {
			filters.repositories.add(token);
		} else if (categoryOf('any', token) || workflowPattern.test(token)) {
			elsewhere.push(raw);
		} else {
			unknown.push(raw);
		}
	});
	if (unknown.length > 0) {
		return { type: 'error', message: unknownFilters(unknown, grammar, verb, name) };
	}
	if (elsewhere.length > 0) {
		// by the report each is a filter of, in the order they're first given: a workflow file name is only ever the workflow drift report's
		/** @type {Map<Report, string[]>} */
		const others = new Map();
		elsewhere.forEach((raw) => {
			const kind = reportKinds.find((k) => categoryOf(k, raw.toLowerCase())) ?? 'workflows';
			others.set(kind, (others.get(kind) ?? []).concat(raw));
		});
		const where = Array.from(others, ([kind, given]) => `${given.map(quote).join(', ')} ${given.length === 1 ? 'is a filter' : 'are filters'} only on the ${reportNames[kind]}’s issue`);
		return { type: 'error', message: `${where.join(', and ')}, not this one.` };
	}
	// a PR is merged whole, so there's nothing for a file or a kind of discrepancy to narrow
	const unsupported = verb === 'merge' ? [...filters.files, ...filters.categories] : [];
	if (unsupported.length > 0) {
		return { type: 'error', message: `${code(name)} takes only repository (\`owner/name\`) and account (\`owner/*\`) filters, not ${unsupported.map(quote).join(', ')}.` };
	}
	return {
		type: verb, dryRun, line, filters,
	};
}
