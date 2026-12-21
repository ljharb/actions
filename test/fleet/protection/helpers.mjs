// the checks the standard workflows (see `standardWorkflows` in `../drift/helpers/states.mjs`) require
export const standardChecks = [
	'_ / Automatic Rebase',
	'tests / pretest',
	'tests / posttest',
	'tests / engines',
	'tests / prepublish',
	'tests / pack',
	'Require “Allow Edits”',
	'node alphas',
];

/**
 * A branch's protection, as GitHub's API replies with it: `enforce_admins`, `required_linear_history`, and `checks` (none at all, `null`) as given, everything else off.
 * @type {(options?: { admins?: boolean, linear?: boolean, checks?: string[] | null, reviews?: object }) => Record<string, unknown>}
 */
export function protection({
	admins = true,
	linear = true,
	checks = standardChecks,
	reviews,
} = {}) {
	const off = { enabled: false };
	return {
		url: 'https://api.github.com/protection',
		required_status_checks: checks && { // eslint-disable-line camelcase
			strict: false,
			contexts: checks,
			checks: checks.map((context) => ({ context, app_id: 15368 })), // eslint-disable-line camelcase
		},
		enforce_admins: { url: 'https://api.github.com/enforce_admins', enabled: admins }, // eslint-disable-line camelcase
		...reviews ? { required_pull_request_reviews: reviews } : {}, // eslint-disable-line camelcase
		required_linear_history: { enabled: linear }, // eslint-disable-line camelcase
		allow_force_pushes: off, // eslint-disable-line camelcase
		allow_deletions: off, // eslint-disable-line camelcase
		block_creations: off, // eslint-disable-line camelcase
		required_conversation_resolution: off, // eslint-disable-line camelcase
		lock_branch: off, // eslint-disable-line camelcase
		allow_fork_syncing: off, // eslint-disable-line camelcase
	};
}
