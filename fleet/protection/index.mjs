import * as core from '@actions/core';

import { sweepReport } from '../commands/replies.mjs';
import { reports } from '../commands/syntax.mjs';
import {
	appAuth,
	discover,
	parseAccounts,
} from '../lib/app.mjs';
import { gistToken, publish } from '../lib/report.mjs';
import {
	checkSafely,
	fleetConsensus,
	heldBy,
	isCovered,
	permissions,
	readAllMaintainers,
	readRepos,
	warningsFor,
} from './check.mjs';
import { marker } from './marker.mjs';
import { readOrganizations } from './owners.mjs';
import { report } from './report.mjs';

/** @import { RepoState } from '../lib/app.mjs' */
/** @import { Checked } from './report.mjs' */

// how the full report's gist is found again on the next run; a dry run has its own, so it never changes what the issue links to
const gistMarker = 'ljharb/actions fleet branch protection drift report';

/**
 * What each account whose public repositories' defaults pin anything pins: since a repository's own file can't pin anything, and a private `.github` repository's defaults never apply to a public one, that's what its public `.github` repository's pin.
 * @type {(states: RepoState[]) => Checked['pinned']}
 */
function pinnedBy(states) {
	/** @type {Map<string, Checked['pinned'][number]>} */
	const pinned = new Map();
	states.forEach(({
		owner,
		private: isPrivate,
		config,
	}) => {
		const pins = config.protection;
		if (!isPrivate && pins && Object.keys(pins).length > 0 && !pinned.has(owner.toLowerCase())) {
			pinned.set(owner.toLowerCase(), { owner, pins });
		}
	});
	return Array.from(pinned.values());
}

async function main() {
	// checked first, so that a run that can't write the report wastes nothing on checking
	const token = gistToken();
	if (!token) {
		return;
	}

	const auth = appAuth(core.getInput('app-id', { required: true }), core.getInput('private-key', { required: true }));
	const accounts = parseAccounts(core.getInput('accounts'), process.env.GITHUB_REPOSITORY_OWNER || '');
	// without source accounts: a fork's source isn't an installation's, so its protection can't be read
	const {
		states,
		failures,
		waiting,
	} = await discover(auth, accounts, { needs: permissions, committer: core.getInput('committer') });
	failures.forEach(({ scope, message }) => {
		core.warning(`${scope}: ${message}`);
	});

	const checked = states.filter(isCovered);
	const read = await readRepos(auth, checked);
	const {
		organizations,
		waiting: membersWaiting,
		unavailable: membersUnavailable,
	} = await readOrganizations(auth, checked);
	const maintainers = await readAllMaintainers(auth, checked, organizations);
	const agreed = fleetConsensus(read);
	// a private repository whose account's plan doesn't offer classic protection isn't checked, so it isn't counted either
	const installed = read.filter((r) => !('unavailable' in r)).length;
	const all = checked.flatMap((state, i) => {
		const result = checkSafely(read[i], state, agreed, heldBy(maintainers[i]));
		return result ? [{ result, private: state.private }] : [];
	});
	// the issue, the run summary, and the gist (which is secret, but readable by anyone with its link) are public, so private repositories are only counted
	const results = all.filter((r) => !r.private).map((r) => r.result);
	const privateCount = all.length - results.length;
	const allWarned = checked.flatMap((state, i) => {
		const warnings = warningsFor(read[i], state, maintainers[i]);
		return warnings.length > 0 ? [{ warned: { repository: state.repository, warnings }, private: state.private }] : [];
	});
	const warned = allWarned.filter((w) => !w.private).map((w) => w.warned);
	// how many maintainers each has, for the full report: as with discrepancies, private repositories are only counted, not listed; one that can't have protection isn't checked, so it's neither
	const allMaintainerCounts = checked.flatMap((state, i) => ('unavailable' in read[i] ? [] : [{ maintainerCount: { repository: state.repository, maintainers: maintainers[i] }, private: state.private }]));
	const maintainerCounts = allMaintainerCounts.filter((c) => !c.private).map((c) => c.maintainerCount);
	// an incomplete check is never reported as "no discrepancies", nor are warnings left unreported by closing the issue
	const found = all.length > 0 || allWarned.length > 0 || failures.length > 0 || waiting.length > 0 || membersWaiting.length + membersUnavailable.length > 0
		? report(
			results,
			privateCount,
			failures,
			{
				installed,
				consensus: agreed,
				pinned: pinnedBy(checked),
				warned,
				privateWarned: allWarned.length - warned.length,
				maintainerCounts,
				privateMaintainers: allMaintainerCounts.length - maintainerCounts.length,
				members: { waiting: membersWaiting, unavailable: membersUnavailable },
			},
			waiting,
		)
		: null;

	const { written, outcome } = await publish({
		auth,
		token,
		gist: {
			description: gistMarker,
			dryRunDescription: `${gistMarker} (dry runs)`,
			base: 'branch-protection-drift',
		},
		issue: {
			marker,
			closing: 'No discrepancies remain; closing.',
			unchanged: 'no discrepancies',
		},
		found,
		none: 'No discrepancies.',
		sweep: (sweeping) => sweepReport({ ...sweeping, branches: reports.protection.mergeBranches }),
	});

	core.info(`${all.length} of ${installed} repositories have discrepancies; ${'error' in written ? 'the full report could not be written to its gist' : `the full report is ${written.html_url}`}; ${outcome}`);
	if ('error' in written) {
		core.setFailed(`the full report could not be written to its gist: ${written.error}`);
	}
}

main().catch((error) => {
	core.setFailed(error instanceof Error ? error : String(error));
});
