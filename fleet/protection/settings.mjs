/** @import { Octokit } from '../lib/app.mjs' */
/** @typedef {Awaited<ReturnType<Octokit['rest']['repos']['getBranchProtection']>>['data']} Protection */
/** @typedef {'enforce_admins' | 'required_linear_history' | 'allow_force_pushes' | 'allow_deletions' | 'block_creations' | 'required_conversation_resolution' | 'lock_branch' | 'allow_fork_syncing'} Flag */
/** @typedef {'dismiss_stale_reviews' | 'require_code_owner_reviews' | 'required_approving_review_count' | 'require_last_push_approval'} ReviewField */
/** @typedef {Flag | 'reviews' | 'strict' | ReviewField} Field */
/** @typedef {boolean | number} Value */
/** @typedef {Partial<Record<Field, Value>>} Values */
/** @typedef {{ users: string[], teams: string[], apps: string[] }} Actors */
// `app_id` is `null` for a check any app may set; one the report adds has none, so GitHub picks the app that set it last
/** @typedef {{ context: string, app_id?: number | null }} Check */
/**
 * A default branch's classic protection, as the API's PUT takes it: `values`, what the report compares with the fleet's (see `fields`); `checks`, its required status checks (`null` when it requires none); and who it lets push, dismiss reviews, and bypass required reviews (`null` when it doesn't say), which are only ever kept as they are.
 * @typedef {{ values: Values, checks: Check[] | null, restrictions: Actors | null, dismissalRestrictions: Actors | null, bypassAllowances: Actors | null }} Settings
 */
// a kind of discrepancy: a branch that should be protected, but isn't; any setting that differs, or that one; or a missing required check
/** @typedef {'unprotected' | 'settings' | 'checks' | Field} Category */
// what an account's defaults pin, instead of the fleet's consensus
/** @typedef {Values & { protected?: true }} Pins */
/**
 * What a repository's protection should be: protected or not (`null` when nothing says), and each setting there's a consensus on, or that's pinned (`pinned`); and what protecting a branch that isn't protected sets each setting that's left as it is on one that is (see `goalOf`) to (`initial`, none when not given).
 * @typedef {{ protected: boolean | null, values: Values, pinned: Set<Field | 'protected'>, initial?: Values }} Goal
 */
/** @typedef {{ field: Field, actual: Value | undefined, expected: Value, pinned: boolean }} Change */
/**
 * What fixing a repository's protection changes: whether it protects it at all (`unprotected`), each setting, and each required check it adds; and the protection it leaves (`null` when it changes nothing).
 * @typedef {{ unprotected: boolean, settings: Change[], checks: string[], next: Settings | null }} Plan
 */
/**
 * How many of the repositories a setting applies to (`of`) have its most common value (`value`, `null` when there are none), and whether that's the fleet's consensus (`agreed`).
 * @typedef {{ value: Value | null, count: number, of: number, agreed: boolean }} Tally
 */
/** @typedef {{ protected: Tally, fields: Record<Field, Tally> }} Consensus */
/**
 * The body of the API's PUT of a branch's protection.
 * @typedef {{
 *   required_status_checks: { strict: boolean, checks: { context: string, app_id?: number }[] } | null,
 *   enforce_admins: boolean,
 *   required_pull_request_reviews: {
 *     dismiss_stale_reviews: boolean,
 *     require_code_owner_reviews: boolean,
 *     require_last_push_approval: boolean,
 *     required_approving_review_count?: number,
 *     dismissal_restrictions?: Actors,
 *     bypass_pull_request_allowances?: Actors,
 *   } | null,
 *   restrictions: Actors | null,
 *   required_linear_history: boolean,
 *   allow_force_pushes: boolean,
 *   allow_deletions: boolean,
 *   block_creations: boolean,
 *   required_conversation_resolution: boolean,
 *   lock_branch: boolean,
 *   allow_fork_syncing: boolean,
 * }} PutBody
 */

/** @type {readonly Flag[]} */
const flags = Object.freeze([
	'enforce_admins',
	'required_linear_history',
	'allow_force_pushes',
	'allow_deletions',
	'block_creations',
	'required_conversation_resolution',
	'lock_branch',
	'allow_fork_syncing',
]);

/** @type {readonly ReviewField[]} */
const reviewFields = Object.freeze([
	'dismiss_stale_reviews',
	'require_code_owner_reviews',
	'required_approving_review_count',
	'require_last_push_approval',
]);

// in the order they're compared: whether a repository requires reviews, or status checks, decides whether the settings of each apply
/** @type {readonly Field[]} */
export const fields = Object.freeze([
	...flags,
	'reviews',
	'strict',
	...reviewFields,
]);

// each setting is a kind of discrepancy of its own, too: so that one can be fixed without the rest
/** @type {readonly Category[]} */
export const categories = Object.freeze([
	'unprotected',
	'settings',
	'checks',
	...fields,
]);

/**
 * The settings that, on a repository with several maintainers, are never a discrepancy unless they're pinned, each with its `safe` value: an admin can't bypass the protection the others rely on, and nobody can force-push over their work. Neither is ever changed there on a branch that's protected either: the `safe` value isn't drift, whatever the consensus, and the other is only a warning. Protecting a branch that isn't sets each to its `safe` value, since there's nothing there yet to leave as it is.
 * @type {readonly { field: Flag, safe: boolean }[]}
 */
export const guarded = Object.freeze([
	{ field: 'enforce_admins', safe: true },
	{ field: 'allow_force_pushes', safe: false },
]);

// other names a filter can give a kind of discrepancy: `protected` asks for what `unprotected` fixes, as the consensus table names it
/** @type {ReadonlyMap<string, Category>} */
export const aliases = new Map([['protected', 'unprotected']]);

/** @type {(word: string) => word is Category} */
export function isCategory(word) {
	return categories.some((c) => c === word);
}

// the only setting that's a number: how many approving reviews a PR needs, which GitHub takes from 0 to 6
export const countField = 'required_approving_review_count';
export const maxReviewCount = 6;

// the fewest repositories a setting has to apply to for the fleet to have a consensus on it
export const minimum = 3;

/** @type {(field: string) => field is Field} */
export function isField(field) {
	return fields.some((f) => f === field);
}

/**
 * Whether `field` applies to `settings` at all: a review setting only to protection that requires reviews, and `strict` only to protection that requires status checks.
 * @type {(field: Field, settings: Settings) => boolean}
 */
function applies(field, { values, checks }) {
	if (reviewFields.some((f) => f === field)) {
		return values.reviews === true;
	}
	return field !== 'strict' || checks !== null;
}

/**
 * Whether `change`, one of `changes` (a plan's), is only there because another discrepancy is being fixed too: a review setting, on a branch the plan makes require reviews; or `strict`, on one the plan starts requiring status checks on (it had none, so it had no `strict` either).
 * Fixing that setting alone wouldn't change it, since it doesn't apply until then (see `applies`), so it's only that other discrepancy's.
 * @type {(change: Change, changes: Change[]) => boolean}
 */
export function isDependent({ field, actual }, changes) {
	if (reviewFields.some((f) => f === field)) {
		return changes.some((c) => c.field === 'reviews');
	}
	return field === 'strict' && actual === undefined;
}

/**
 * Who `list` names, as the PUT takes them: users by login, and teams and apps by slug.
 * @type {(list: { users?: { login?: string }[], teams?: { slug?: string }[], apps?: ({ slug?: string } | null)[] } | null | undefined) => Actors | null}
 */
function actors(list) {
	if (!list) {
		return null;
	}
	return {
		users: (list.users ?? []).flatMap(({ login }) => (typeof login === 'string' ? [login] : [])),
		teams: (list.teams ?? []).flatMap(({ slug }) => (typeof slug === 'string' ? [slug] : [])),
		apps: (list.apps ?? []).flatMap((app) => (typeof app?.slug === 'string' ? [app.slug] : [])),
	};
}

/**
 * A branch's protection, as the API's GET has it, as `Settings`: a setting it doesn't mention is off, as GitHub's default is; but how many approving reviews it needs, when it doesn't say, is left unknown, rather than guessed.
 * @type {(data: Protection) => Settings}
 */
export function normalize(data) {
	const reviews = data.required_pull_request_reviews;
	const required = data.required_status_checks;
	/** @type {Values} */
	const values = { reviews: !!reviews };
	flags.forEach((flag) => {
		values[flag] = data[flag]?.enabled === true;
	});
	/** @type {Check[] | null} */
	let checks = null;
	if (required) {
		values.strict = required.strict === true;
		// `contexts` is what an older API had instead, without the app each must come from
		checks = Array.isArray(required.checks)
			? required.checks.map(({ context, app_id: app }) => ({ context, app_id: app ?? null })) // eslint-disable-line camelcase
			: (required.contexts ?? []).map((context) => ({ context, app_id: null })); // eslint-disable-line camelcase
	}
	if (reviews) {
		values.dismiss_stale_reviews = reviews.dismiss_stale_reviews === true; // eslint-disable-line camelcase
		values.require_code_owner_reviews = reviews.require_code_owner_reviews === true; // eslint-disable-line camelcase
		values.require_last_push_approval = reviews.require_last_push_approval === true; // eslint-disable-line camelcase
		if (typeof reviews.required_approving_review_count === 'number') {
			values.required_approving_review_count = reviews.required_approving_review_count; // eslint-disable-line camelcase
		}
	}
	return {
		values,
		checks,
		restrictions: actors(data.restrictions),
		dismissalRestrictions: actors(reviews?.dismissal_restrictions),
		bypassAllowances: actors(reviews?.bypass_pull_request_allowances),
	};
}

/**
 * The most common of `values`, and whether it's a consensus: a strict majority (so a tie never is), of at least `atLeast` of them.
 * @type {(values: Value[], atLeast: number) => Tally}
 */
function tally(values, atLeast) {
	/** @type {Map<Value, number>} */
	const counts = new Map();
	values.forEach((value) => {
		counts.set(value, (counts.get(value) ?? 0) + 1);
	});
	const [top] = Array.from(counts).sort(([a, x], [b, y]) => y - x || String(a).localeCompare(String(b)));
	if (!top) {
		return {
			value: null,
			count: 0,
			of: 0,
			agreed: false,
		};
	}
	return {
		value: top[0],
		count: top[1],
		of: values.length,
		agreed: values.length >= atLeast && top[1] * 2 > values.length,
	};
}

/**
 * The fleet's consensus, from `all` (each `null` when it's unprotected): whether repositories are protected, from all of them; and each setting, from the protected ones it applies to (see `applies`), that say what it is.
 * @type {(all: (Settings | null)[], atLeast?: number) => Consensus}
 */
export function consensus(all, atLeast = minimum) {
	/** @type {Settings[]} */
	const protectedOnes = all.flatMap((s) => (s === null ? [] : [s]));
	/** @type {Record<Field, Tally>} */
	const byField = Object.create(null);
	fields.forEach((field) => {
		byField[field] = tally(protectedOnes.flatMap((s) => {
			const value = s.values[field];
			return applies(field, s) && value !== undefined ? [value] : [];
		}), atLeast);
	});
	return {
		protected: tally(all.map((s) => s !== null), atLeast),
		fields: byField,
	};
}

/**
 * What a repository's protection should be: the fleet's consensus (see `consensus`), with what its account's defaults pin (`pins`) instead; each of `held` (see `guarded`) that isn't pinned is left as it is, whatever the consensus, on a branch that's protected, and set to its safe value on one that isn't, by protecting it.
 * @type {(agreed: Consensus, pins: Pins, held?: ReadonlySet<Field>) => Goal}
 */
export function goalOf(agreed, pins, held = new Set()) {
	/** @type {Values} */
	const values = {};
	/** @type {Set<Field | 'protected'>} */
	const pinned = new Set();
	fields.forEach((field) => {
		const { value, agreed: isAgreed } = agreed.fields[field];
		const pin = pins[field];
		if (pin !== undefined) {
			values[field] = pin;
			pinned.add(field);
		} else if (isAgreed && value !== null && !held.has(field)) {
			values[field] = value;
		}
	});
	if (pins.protected) {
		pinned.add('protected');
	}
	/** @type {Values} */
	const initial = {};
	guarded.forEach(({ field, safe }) => {
		if (held.has(field) && pins[field] === undefined) {
			initial[field] = safe;
		}
	});
	return {
		protected: pins.protected ?? (agreed.protected.agreed ? agreed.protected.value === true : null),
		values,
		pinned,
		initial,
	};
}

/** @type {() => Settings} */
function unprotected() {
	/** @type {Values} */
	const values = { reviews: false };
	flags.forEach((flag) => {
		values[flag] = false;
	});
	return {
		values,
		checks: null,
		restrictions: null,
		dismissalRestrictions: null,
		bypassAllowances: null,
	};
}

/**
 * `current`, with what `goal` and `expected` (the names of the checks it should require) say it should have, of the kinds of discrepancy in `fixing`: each setting that changes, each check it adds, and the protection that leaves.
 * Checks are only ever added, never removed, and keep the app each must come from: a repository's own aren't drift. A set of checks it starts isn't `strict` unless the fleet's settings say so.
 * @type {(current: Settings, goal: Goal, expected: string[], fixing: ReadonlySet<Category>) => Omit<Plan, 'unprotected'> & { next: Settings }}
 */
// eslint-disable-next-line max-params
function applied(current, goal, expected, fixing) {
	const have = new Set((current.checks ?? []).map((c) => c.context));
	const missing = fixing.has('checks') ? expected.filter((name) => !have.has(name)) : [];
	/** @type {Settings} */
	const next = {
		...current,
		values: { ...current.values },
		checks: missing.length > 0 ? (current.checks ?? []).concat(missing.map((context) => ({ context }))) : current.checks,
	};
	if (current.checks === null && next.checks !== null) {
		next.values.strict = false;
	}
	/** @type {Change[]} */
	const settings = [];
	// a setting fixed on its own is only one that fixing everything changes too: not, say, a review setting on a branch whose reviews that turns off
	/** @type {readonly Field[]} */
	const selected = fixing.has('settings') ? fields : applied(current, goal, expected, new Set(categories)).settings.flatMap(({ field }) => (fixing.has(field) ? [field] : []));
	// in `fields`' order, so that a setting that only applies once reviews, or status checks, are required, is fixed when what it's fixing turns that on
	fields.forEach((field) => {
		const want = goal.values[field];
		if (selected.some((f) => f === field) && want !== undefined && applies(field, next) && next.values[field] !== want) {
			settings.push({
				field,
				actual: current.values[field],
				expected: want,
				pinned: goal.pinned.has(field),
			});
			next.values[field] = want;
		}
	});
	return {
		settings,
		checks: missing,
		next,
	};
}

/**
 * How `current` (`null` when it's unprotected) differs from what `goal` and `expected` (the names of the checks it should require) say it should be, and what fixing that, but only the kinds of discrepancy in `fixing`, leaves (see `applied`).
 * An unprotected branch is a discrepancy only when it should be protected: then fixing it protects it with everything the fleet expects, and what `goal` sets initially, and its settings and checks are what that sets.
 * @type {(current: Settings | null, goal: Goal, expected: string[], fixing?: ReadonlySet<Category>) => Plan}
 */
// eslint-disable-next-line max-params
export function plan(current, goal, expected, fixing = new Set(categories)) {
	if (current === null) {
		if (goal.protected !== true) {
			return {
				unprotected: false,
				settings: [],
				checks: [],
				next: null,
			};
		}
		const created = applied(unprotected(), { ...goal, values: { ...goal.initial, ...goal.values } }, expected, new Set(categories));
		return fixing.has('unprotected') ? { unprotected: true, ...created } : {
			unprotected: true,
			settings: created.settings,
			checks: created.checks,
			next: null,
		};
	}
	const {
		settings, checks, next,
	} = applied(current, goal, expected, fixing);
	return {
		unprotected: false,
		settings,
		checks,
		next: settings.length + checks.length > 0 ? next : null,
	};
}

/**
 * `settings`, as the body of the API's PUT, which replaces the whole rule: so everything it has is sent, including who it lets push, dismiss reviews, and bypass required reviews, as it had them.
 * The checks are sent only in `checks`, never also in `contexts` (which `checks` replaced, and which GitHub refuses alongside it): an existing one keeps the app it must come from (`-1` for any), and an added one names none, so GitHub picks the app that set it last.
 * @type {(settings: Settings) => PutBody}
 */
export function putBody({
	values,
	checks,
	restrictions,
	dismissalRestrictions,
	bypassAllowances,
}) {
	const count = values[countField];
	return {
		required_status_checks: checks === null ? null : { // eslint-disable-line camelcase
			strict: values.strict === true,
			checks: checks.map(({ context, app_id: app }) => (app === undefined ? { context } : { context, app_id: app ?? -1 })), // eslint-disable-line camelcase
		},
		enforce_admins: values.enforce_admins === true, // eslint-disable-line camelcase
		required_pull_request_reviews: values.reviews === true ? { // eslint-disable-line camelcase
			dismiss_stale_reviews: values.dismiss_stale_reviews === true, // eslint-disable-line camelcase
			require_code_owner_reviews: values.require_code_owner_reviews === true, // eslint-disable-line camelcase
			require_last_push_approval: values.require_last_push_approval === true, // eslint-disable-line camelcase
			required_approving_review_count: typeof count === 'number' ? count : void undefined, // eslint-disable-line camelcase
			dismissal_restrictions: dismissalRestrictions ?? void undefined, // eslint-disable-line camelcase
			bypass_pull_request_allowances: bypassAllowances ?? void undefined, // eslint-disable-line camelcase
		} : null,
		restrictions,
		required_linear_history: values.required_linear_history === true, // eslint-disable-line camelcase
		allow_force_pushes: values.allow_force_pushes === true, // eslint-disable-line camelcase
		allow_deletions: values.allow_deletions === true, // eslint-disable-line camelcase
		block_creations: values.block_creations === true, // eslint-disable-line camelcase
		required_conversation_resolution: values.required_conversation_resolution === true, // eslint-disable-line camelcase
		lock_branch: values.lock_branch === true, // eslint-disable-line camelcase
		allow_fork_syncing: values.allow_fork_syncing === true, // eslint-disable-line camelcase
	};
}
