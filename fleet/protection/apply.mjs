import { selectKinds } from '../commands/select.mjs';
import { code } from '../lib/markdown.mjs';
import { repoOctokit } from '../lib/merge.mjs';
import {
	checkSafely,
	fleetConsensus,
	goalFor,
	heldBy,
	isCovered,
	kindsOf,
	readAllMaintainers,
	readProtection,
	readRepos,
} from './check.mjs';
import { expectedChecks } from './checks.mjs';
import { readOrganizations } from './owners.mjs';
import { isCategory, plan, putBody } from './settings.mjs';

/** @import { RepoState, appAuth } from '../lib/app.mjs' */
/** @import { Filters } from '../commands/syntax.mjs' */
/** @import { Category, Change, Consensus, Field, Plan, Value } from './settings.mjs' */
/** @typedef {{ auth: ReturnType<typeof appAuth>, dryRun: boolean }} Context */
/** @typedef {{ state: RepoState, agreed: Consensus, categories: Set<Category> | undefined, held?: ReadonlySet<Field> }} Candidate */

/**
 * The repositories of `states` that the branch protection drift report covers that `filters` keep (see `selectKinds`), each with the fleet's consensus, read as the report reads it (so that `/fix` fixes what it reports: `states` are to be every repository the report reads), the kinds of discrepancy to fix, and the settings to leave as they are (or, protecting its branch, to set to their safe values), since it has several maintainers, or might (see `heldBy`).
 * @type {(auth: Context['auth'], states: RepoState[], filters: Filters) => Promise<Candidate[]>}
 */
export async function protectionCandidates(auth, states, filters) {
	const covered = states.filter(isCovered);
	const read = await readRepos(auth, covered);
	// an organization whose members and teams can't be read is only in the run's log: its repositories' maintainers are unknown, so what `/fix` never changes there is safe
	const { organizations } = await readOrganizations(auth, covered);
	const maintainers = await readAllMaintainers(auth, covered, organizations);
	const agreed = fleetConsensus(read);
	return covered.flatMap((state, i) => {
		const held = heldBy(maintainers[i]);
		const result = checkSafely(read[i], state, agreed, held);
		const categories = selectKinds(state, result ? kindsOf(result) : null, filters, isCategory);
		return categories === null ? [] : [
			{
				state,
				agreed,
				categories,
				held,
			},
		];
	});
}

/** @type {(value: Value | undefined) => string} */
function shown(value) {
	return value === undefined ? 'unset' : code(String(value));
}

/** @type {(change: Change) => string} */
function changeItem({
	field,
	actual,
	expected,
	pinned,
}) {
	return `${code(field)}: ${shown(actual)} → ${shown(expected)}${pinned ? ' (pinned)' : ''}`;
}

/** @type {(fixing: Plan) => string[]} */
function changes({
	unprotected,
	settings,
	checks,
}) {
	return (unprotected ? ['protects it'] : []).concat(
		settings.map(changeItem),
		checks.map((name) => `requires ${code(name)}`),
	);
}

/**
 * Fixes `state`'s default branch's protection (or, in a dry run, says how it would): the cell of the reply's table that says what it did.
 * GitHub's PUT replaces the whole rule, so the fix is planned from the protection the branch has right then, read just before it's written, rather than what the report read: whatever's changed since, and everything the fix doesn't (eg, who can push, and the other checks it requires, and each of `held`, on a branch that's protected), is kept as it is. A write is never retried (see `retry` in `../lib/app.mjs`).
 * `held` is from the maintainers read moments before, with the protection that chose it, rather than read again: so it leaves alone exactly what that check of it did, and protecting a branch sets each of `held` to its safe value (see `goalOf` in `./settings.mjs`).
 * @type {(context: Context, candidate: Candidate) => Promise<string>}
 */
export async function fixProtectionRepo(context, {
	state,
	agreed,
	categories,
	held,
}) {
	const error = state.stateError ?? state.configError;
	if (error) {
		throw new Error(error);
	}
	const branch = String(state.defaultBranch);
	const octokit = await repoOctokit(context.auth, state, { administration: context.dryRun ? 'read' : 'write' });
	const current = await readProtection(octokit, {
		owner: state.owner,
		name: state.name,
		branch,
	});
	const fixing = plan(current, goalFor(state, agreed, held), expectedChecks(state), categories);
	if (fixing.next === null) {
		return 'nothing to fix';
	}
	const done = changes(fixing).join('<br>');
	if (context.dryRun) {
		return `would change: ${done}`;
	}
	// as a route Octokit's types don't check, since they still require `contexts`, which `putBody` leaves out
	await octokit.request({
		method: 'PUT',
		url: '/repos/{owner}/{repo}/branches/{branch}/protection',
		owner: state.owner,
		repo: state.name,
		branch,
		...putBody(fixing.next),
		request: { retries: 0 }, // never retried (see `retry` in `fleet/lib/app.mjs`)
	});
	return `changed: ${done}`;
}
