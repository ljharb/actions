import { isLogin } from '../commands/syntax.mjs';
import { loadTemplate, templateFor } from '../drift/template.mjs';
import { calledWorkflows, declaredInputs } from '../drift/inputs.mjs';
import {
	countField,
	fields as protectionFields,
	isField,
	maxReviewCount,
} from '../protection/settings.mjs';
import { code } from './markdown.mjs';

/** @import { Pins } from '../protection/settings.mjs' */
// `notMaintainers` are the logins its account's defaults say aren't maintainers of their own (see `protection.notMaintainers`), which only ever come from there
/**
 * @typedef {{
 *   workflows: false | Record<string, boolean>,
 *   readme: boolean,
 *   protection?: false | Pins,
 *   notMaintainers?: string[],
 *   sync?: boolean,
 *   keep?: Record<string, string[]>,
 * }} Config
 */

/** @type {{ [K in Exclude<keyof Config, 'readme' | 'protection' | 'notMaintainers' | 'sync'>]-?: Exclude<Config[K], false | undefined> }} */
const defaults = {
	workflows: {},
	keep: {},
};

const workflowName = /^[\w.-]+\.ya?ml$/;
const inputName = /^[\w-]+$/;

/** @type {(value: unknown) => value is Record<string, string[]>} */
function isKeep(value) {
	return !!value
		&& typeof value === 'object'
		&& !Array.isArray(value)
		&& Object.entries(value).every(([k, v]) => workflowName.test(k) && Array.isArray(v) && v.every((input) => typeof input === 'string' && inputName.test(input)));
}

/**
 * Of `keep` (already a valid shape), what `/fix` can keep: for each workflow file, the inputs that a reusable workflow of this repo's that its template calls declares, which are all `/fix` ever writes into it; and what it can't, as config errors.
 * @type {(keep: Record<string, string[]>) => { keep: Record<string, string[]>, errors: string[] }}
 */
function keepable(keep) {
	/** @type {Record<string, string[]>} */
	const valid = Object.create(null);
	/** @type {string[]} */
	const errors = [];
	Object.entries(keep).forEach(([name, inputs]) => {
		const template = templateFor(name);
		const called = template === null ? [] : [...calledWorkflows(loadTemplate(template))];
		if (called.length === 0) {
			errors.push(`\`keep\` names ${code(name)}, but \`/fix\` never writes a file of that name that calls one of this repo’s reusable workflows, so it has no inputs to keep`);
		} else {
			const declared = new Set(called.flatMap((file) => [...declaredInputs(file)]));
			const undeclared = inputs.filter((input) => !declared.has(input));
			if (undeclared.length > 0) {
				errors.push(`\`keep\`’s ${code(name)} names ${undeclared.map(code).join(', ')}, which ${called.map(code).join(' or ')} doesn’t declare as ${undeclared.length === 1 ? 'an input' : 'inputs'}`);
			}
			valid[name] = inputs.filter((input) => declared.has(input));
		}
	});
	return { keep: valid, errors };
}

/** @type {(keep: unknown, account: boolean) => { keep?: Record<string, string[]>, errors: string[] }} */
function parseKeep(keep, account) {
	if (account) {
		return { errors: ['`keep` only applies to one repository, so it can only be set in its own `.github/ljharb-actions.json`'] };
	}
	if (!isKeep(keep)) {
		return { errors: ['`keep` must be an object mapping workflow file names (`*.yml` or `*.yaml`) to arrays of input names'] };
	}
	// what can't be kept is an error, not silently dropped, but what can still is
	return keepable(keep);
}

/**
 * Why `value` can't be what an account's defaults pin `key` of `protection` to, if it can't.
 * @type {(key: string, value: unknown) => string | null}
 */
function pinError(key, value) {
	if (key === 'protected') {
		return value === true ? null : '`protection.protected` can only be `true`: the branch protection drift report never removes protection';
	}
	if (!isField(key)) {
		return `\`protection\` has no setting ${code(key)}; it can pin ${['protected'].concat(protectionFields).map(code).join(', ')}`;
	}
	if (key === countField) {
		return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= maxReviewCount ? null : `\`protection.${countField}\` must be a whole number from 0 to ${maxReviewCount}`;
	}
	return typeof value === 'boolean' ? null : `\`protection.${key}\` must be a boolean`;
}

/** @type {(value: unknown) => value is string[]} */
function isLogins(value) {
	return Array.isArray(value) && value.every(isLogin);
}

/** @type {(protection: unknown, account: boolean) => { protection?: false | Pins, notMaintainers?: string[], errors: string[] }} */
function parseProtection(protection, account) {
	if (typeof protection === 'boolean') {
		// `true` pins nothing
		return { protection: protection && {}, errors: [] };
	}
	if (!protection || typeof protection !== 'object' || Array.isArray(protection)) {
		return { errors: ['`protection` must be a boolean, or, in an account’s defaults, an object of the settings it pins'] };
	}
	if (!account) {
		return {
			errors: [
				'notMaintainers' in protection
					? '`protection` can only pin settings, or list `notMaintainers`, in the account’s defaults (`ljharb-actions.json` in its `.github` repository), so that all of its repositories are checked the same way; a repository’s own file can only set it to `true` or `false`'
					: '`protection` can only pin settings in the account’s defaults (`ljharb-actions.json` in its `.github` repository), so that all of its repositories are checked against the same ones; a repository’s own file can only set it to `true` or `false`',
			],
		};
	}
	// who isn't a maintainer of their own isn't a setting, so it's kept apart from the pins
	const notMaintainers = 'notMaintainers' in protection ? protection.notMaintainers : void undefined;
	const pins = Object.fromEntries(Object.entries(protection).filter(([key]) => key !== 'notMaintainers'));
	const errors = Object.entries(pins).flatMap(([key, value]) => {
		const error = pinError(key, value);
		return error ? [error] : [];
	}).concat(notMaintainers !== undefined && !isLogins(notMaintainers) ? ['`protection.notMaintainers` must be an array of GitHub logins'] : []);
	// an invalid pin leaves nothing pinned, rather than some of it, nor anyone excluded
	if (errors.length > 0) {
		return { errors };
	}
	return isLogins(notMaintainers) ? {
		protection: pins,
		notMaintainers: Array.from(notMaintainers),
		errors,
	} : { protection: pins, errors };
}

// the keys that can only be a boolean
/** @type {('readme' | 'sync')[]} */
const booleanKeys = ['readme', 'sync'];

/**
 * Only the keys a file actually sets, so that a repository's own file can be merged over its account's defaults.
 * With `account`, it's an account's defaults, which can't set what only applies to one repository (`keep`), and are the only ones that can pin what `protection` checks.
 * @type {(text: string | null | undefined, file: string, options?: { account?: boolean }) => { config: Partial<Config>, error: string | null }}
 */
export function parseConfig(text, file, { account = false } = {}) {
	if (typeof text !== 'string') {
		return { config: {}, error: null };
	}
	let raw;
	try {
		raw = JSON.parse(text);
	} catch {
		// `JSON.parse`'s message quotes the file, which may be private, and these errors are published
		return { config: {}, error: `${file} is not valid JSON` };
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { config: {}, error: `${file} must contain a JSON object` };
	}

	/** @type {Partial<Config>} */
	const config = {};
	const errors = [];

	if ('workflows' in raw) {
		if (raw.workflows === false) {
			config.workflows = false;
		} else if (raw.workflows === true) {
			config.workflows = {};
		} else if (
			raw.workflows
			&& typeof raw.workflows === 'object'
			&& !Array.isArray(raw.workflows)
			&& Object.entries(raw.workflows).every(([k, v]) => workflowName.test(k) && typeof v === 'boolean')
		) {
			config.workflows = { __proto__: null, ...raw.workflows };
		} else {
			errors.push('`workflows` must be a boolean, or an object mapping workflow file names (`*.yml` or `*.yaml`) to booleans');
		}
	}

	booleanKeys.forEach((key) => {
		if (key in raw) {
			if (typeof raw[key] === 'boolean') {
				config[key] = raw[key];
			} else {
				errors.push(`\`${key}\` must be a boolean`);
			}
		}
	});

	if ('protection' in raw) {
		const parsed = parseProtection(raw.protection, account);
		Object.assign(
			config,
			parsed.protection === undefined ? {} : { protection: parsed.protection },
			parsed.notMaintainers ? { notMaintainers: parsed.notMaintainers } : {},
		);
		errors.push(...parsed.errors);
	}

	if ('keep' in raw) {
		const kept = parseKeep(raw.keep, account);
		if (kept.keep) {
			config.keep = kept.keep;
		}
		errors.push(...kept.errors);
	}

	return { config, error: errors.length > 0 ? `${file}: ${errors.join('; ')}` : null };
}

// a repository's own setting wins; when both are objects, they're merged, with the repository's entries winning
/**
 * @template {object} T
 * @param {false | T | undefined} account
 * @param {false | T | undefined} own
 * @param {T} fallback
 * @returns {false | T}
 */
function mergeKey(account, own, fallback) {
	if (own === false || (own === undefined && account === false)) {
		return false;
	}
	return {
		__proto__: null,
		...fallback,
		...account || {},
		...own,
	};
}

/**
 * Whether the branch protection drift report checks a repository (`false` when it doesn't), and what's pinned (see `Pins`): checked unless either opts out, as with `readme`; what's pinned is only ever its account's, and unset when nothing is.
 * @type {(account: Config['protection'], own: Config['protection']) => Config['protection']}
 */
function mergeProtection(account, own) {
	if (own === false || (own === undefined && account === false)) {
		return false;
	}
	return account || void undefined;
}

/** @type {(account: Partial<Config>, own: Partial<Config>) => Config} */
export function mergeConfig(account, own) {
	const protection = mergeProtection(account.protection, own.protection);
	// as with `readme`, a repository's own setting wins, then its account's, and a fork is synced unless one opts out; unset when neither sets it, so that no other report's config changes
	const sync = own.sync ?? account.sync;
	// only ever its account's, as pins are; unset when they don't set it, so that no other report's config changes
	const { notMaintainers } = account;
	return {
		workflows: mergeKey(account.workflows, own.workflows, defaults.workflows),
		// a repository's own setting wins, then its account's; checked unless either opts out
		readme: own.readme ?? account.readme ?? true,
		...protection === undefined ? {} : { protection },
		...notMaintainers ? { notMaintainers } : {},
		...sync === undefined ? {} : { sync },
		// only ever a repository's own
		keep: Object.assign(Object.create(null), defaults.keep, own.keep),
	};
}
