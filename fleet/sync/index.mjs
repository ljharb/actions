import * as core from '@actions/core';

import {
	appAuth,
	discoverForks,
	parseAccounts,
} from '../lib/app.mjs';
import {
	counts,
	describe,
	plural,
	summary,
} from './report.mjs';
import {
	isCovered,
	syncForks,
	syncNeeds,
} from './sync.mjs';

async function main() {
	const auth = appAuth(core.getInput('app-id', { required: true }), core.getInput('private-key', { required: true }));
	const accounts = parseAccounts(core.getInput('accounts'), process.env.GITHUB_REPOSITORY_OWNER || '');
	const dryRun = core.getBooleanInput('dry-run');
	// a fork's source isn't an installation's, so it's never synced, nor read
	const {
		forks,
		failures,
		waiting,
	} = await discoverForks(auth, accounts, { needs: syncNeeds(dryRun), committer: core.getInput('committer') });
	failures.forEach(({ scope, message }) => {
		core.warning(`${scope}: ${message}`);
	});

	const covered = forks.filter(isCovered);
	const results = await syncForks(auth, covered, dryRun);

	// the log, its annotations, and the summary are public, so a private fork is only counted, in a line after all the public ones'
	const listed = results.filter((r) => !r.private);
	const hidden = results.filter((r) => r.private);
	listed.forEach((result) => {
		if ('outcome' in result) {
			core.info(`${result.repository}: ${describe(result)}`);
		} else {
			core.warning(`${result.repository}: ${result.error}`);
		}
	});
	if (hidden.length > 0) {
		core.info(`${plural(hidden.length, 'private fork')}: ${counts(hidden)}`);
	}

	await core.summary.addRaw(summary(results, {
		dryRun,
		skipped: forks.length - covered.length,
		failures,
		waiting,
	})).write();

	// a merge is never undone (that would take a force push), so it fails the run, for someone to look at
	const merged = results.filter((r) => 'outcome' in r && r.outcome === 'merged');
	if (merged.length > 0) {
		const named = merged.filter((r) => !r.private).map((r) => r.repository);
		const unnamed = merged.length - named.length;
		const which = named.concat(unnamed > 0 ? [plural(unnamed, 'private fork')] : []).join(', ');
		core.setFailed(`GitHub merged rather than fast-forwarded: ${which}; nothing was undone`);
	}
}

main().catch((error) => {
	core.setFailed(error instanceof Error ? error : String(error));
});
