import * as core from '@actions/core';

import {
	appOctokit,
	failureMessage,
	installationToken,
	octokitFor,
} from '../lib/app.mjs';
import { accountLogin, missingPermissions } from '../lib/installations.mjs';
import { code } from '../lib/markdown.mjs';

/** @import { Octokit, RepoState, appAuth } from '../lib/app.mjs' */
/** @import { Installation } from '../lib/installations.mjs' */
/**
 * An organization's owners' logins (see `readOwners`), or why they couldn't be read.
 * @typedef {{ logins: string[] } | { error: string }} Owners
 */
/**
 * Each organization's installation's owners (see `Owners`), by its id; and the logins of the organizations whose owners can't be read without the Members (read) permission: those whose installation is waiting on them to approve it (`waiting`), and, when the App itself doesn't have it, every one (`unavailable`).
 * @typedef {{ owners: Map<number, Owners>, waiting: string[], unavailable: string[] }} OrgOwners
 */

// listing an organization's owners takes the Members organization permission; they're read since a repository's collaborators, as the App can list them (see `readMaintainers` in `./check.mjs`), leave out an owner whose membership is private
/** @type {Record<string, string>} */
export const membersPermission = { members: 'read' };

// why an organization's repositories' maintainers (see `Maintainers` in `./check.mjs`) are unknown, as what follows "its maintainers"
export const awaitingMembers = 'are unknown: its organization’s owners can’t be read until it approves the App’s Members (read) permission';
export const lackingMembers = 'are unknown: its organization’s owners can’t be read without the Members (read) permission, which the App itself doesn’t have';

/** @type {(installation: Installation) => boolean} */
function isOrganization({ account }) {
	return !!account && typeof account === 'object' && 'type' in account && account.type === 'Organization';
}

/**
 * The logins of `org`'s owners that aren't bots, from every page.
 * @type {(octokit: Octokit, org: string) => Promise<string[]>}
 */
export async function readOwners(octokit, org) {
	const owners = await octokit.paginate(octokit.rest.orgs.listMembers, {
		org,
		role: 'admin',
		per_page: 100, // eslint-disable-line camelcase
	});
	return owners.flatMap(({ login, type }) => (type === 'Bot' ? [] : [login]));
}

/**
 * Whether the App itself has the Members (read) permission, as `GET /app` lists its permissions: an installation is only ever granted the App's own.
 * @type {(app: Octokit) => Promise<boolean>}
 */
async function appHasMembers(app) {
	const { data } = await app.rest.apps.getAuthenticated();
	return missingPermissions({ id: 0, permissions: data?.permissions }, membersPermission).length === 0;
}

/**
 * The owners of each organization any of `states` is in (see `OrgOwners`), read once each, one at a time, with a token for its installation that can only read its members; a user's repositories have none.
 * An installation that hasn't been granted Members (read) (as `GET /app/installations` lists its permissions) isn't skipped, unlike one lacking a permission the report needs (see `awaitingApproval` in `../lib/installations.mjs`): its organization's owners are only unknown, with why, so its repositories' maintainers are too, which is safe (see `heldBy` in `./check.mjs`).
 * @type {(auth: ReturnType<typeof appAuth>, states: RepoState[]) => Promise<OrgOwners>}
 */
export async function readOrgOwners(auth, states) {
	const ids = new Set(states.map((s) => s.installationId));
	const app = await appOctokit(auth);
	const installations = (await app.paginate('GET /app/installations', { per_page: 100 })).filter((i) => ids.has(i.id) && isOrganization(i)); // eslint-disable-line camelcase
	const lacking = installations.filter((i) => missingPermissions(i, membersPermission).length > 0);
	const available = lacking.length === 0 || await appHasMembers(app);
	/** @type {Map<number, Owners>} */
	const owners = new Map();
	lacking.forEach((installation) => {
		owners.set(installation.id, { error: available ? awaitingMembers : lackingMembers });
	});
	const unread = lacking.map(accountLogin);
	if (unread.length > 0) {
		core.notice(available
			? `${unread.map(code).join(', ')} ${unread.length === 1 ? 'hasn’t' : 'haven’t'} approved the App’s Members (read) permission yet, so ${unread.length === 1 ? 'its' : 'their'} owners can’t be read, and ${unread.length === 1 ? 'its' : 'their'} repositories’ maintainers are unknown until then`
			: `the App itself doesn’t have the Members (read) permission, so the owners of ${unread.map(code).join(', ')} can’t be read, and their repositories’ maintainers are unknown; give it to the App in its settings`);
	}
	await installations.filter((i) => !lacking.includes(i)).reduce(
		async (previous, installation) => {
			await previous;
			// an organization with only private repositories is read quietly, as they are (see `octokitFor`)
			const quiet = states.every((s) => s.installationId !== installation.id || s.private);
			owners.set(
				installation.id,
				await installationToken(auth, installation.id, { permissions: membersPermission })
					.then((token) => {
						core.setSecret(token);
						return readOwners(octokitFor(token, quiet), accountLogin(installation));
					})
					.then((logins) => ({ logins }), (error) => ({ error: `are unknown: its organization’s owners ${failureMessage(error)}` })),
			);
		},
		Promise.resolve(),
	);
	return {
		owners,
		waiting: available ? unread : [],
		unavailable: available ? [] : unread,
	};
}
