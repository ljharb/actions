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
 * Who an organization's repositories' maintainers can be (see `readMaintainers` in `./check.mjs`): the logins of its owners (`owners`; see `readOwners`), of all its members (`members`; see `readMembers`), and of each of its teams' members, by the team's slug (`teams`; see `readTeams`), and whether its base permissions are known to give its members write access or more to each of its repositories (`base`; see `readBase`); or why they couldn't be read.
 * @typedef {{ owners: string[], members: string[], teams: Map<string, string[]>, base: boolean } | { error: string }} Organization
 */
/**
 * Each organization's installation's `Organization`, by its id; and the logins of the organizations whose members and teams can't be read without the Members (read) permission: those whose installation is waiting on them to approve it (`waiting`), and, when the App itself doesn't have it, every one (`unavailable`).
 * @typedef {{ organizations: Map<number, Organization>, waiting: string[], unavailable: string[] }} Organizations
 */

// listing an organization's members, and its teams' members, takes the Members organization permission; they're read since a repository's collaborators, as the App can list them (see `readMaintainers` in `./check.mjs`), leave out a member whose membership is private, whether an owner, on a team, or given access by its base permissions
/** @type {Record<string, string>} */
export const membersPermission = { members: 'read' };

// why an organization's repositories' maintainers (see `Maintainers` in `./check.mjs`) are unknown, as what follows "its maintainers"
export const awaitingMembers = 'are unknown: its organization’s members and teams can’t be read until it approves the App’s Members (read) permission';
export const lackingMembers = 'are unknown: its organization’s members and teams can’t be read without the Members (read) permission, which the App itself doesn’t have';

// the base permissions that give each of an organization's members write access or more to each of its repositories
const writeOrMore = [
	'write',
	'maintain',
	'admin',
];

/** @type {(installation: Installation) => boolean} */
function isOrganization({ account }) {
	return !!account && typeof account === 'object' && 'type' in account && account.type === 'Organization';
}

/** @type {(users: { login: string, type: string }[]) => string[]} */
function humans(users) {
	return users.flatMap(({ login, type }) => (type === 'Bot' ? [] : [login]));
}

/**
 * The logins of `org`'s owners that aren't bots, from every page.
 * @type {(octokit: Octokit, org: string) => Promise<string[]>}
 */
export async function readOwners(octokit, org) {
	return humans(await octokit.paginate(octokit.rest.orgs.listMembers, {
		org,
		role: 'admin',
		per_page: 100, // eslint-disable-line camelcase
	}));
}

/**
 * The logins of all of `org`'s members (owners included) that aren't bots, from every page.
 * @type {(octokit: Octokit, org: string) => Promise<string[]>}
 */
export async function readMembers(octokit, org) {
	return humans(await octokit.paginate(octokit.rest.orgs.listMembers, {
		org,
		per_page: 100, // eslint-disable-line camelcase
	}));
}

/**
 * The logins of the members that aren't bots of each of `org`'s teams, by its slug, each team's read once, one at a time, from every page: GitHub lists a team's child teams' members as its own, and a child team has its parent's access, so that's every member a team's access is given to.
 * @type {(octokit: Octokit, org: string) => Promise<Map<string, string[]>>}
 */
export async function readTeams(octokit, org) {
	const teams = await octokit.paginate(octokit.rest.teams.list, {
		org,
		per_page: 100, // eslint-disable-line camelcase
	});
	/** @type {Map<string, string[]>} */
	const members = new Map();
	await teams.reduce(
		async (previous, { slug }) => {
			await previous;
			members.set(slug, humans(await octokit.paginate(octokit.rest.teams.listMembersInOrg, {
				org,
				team_slug: slug, // eslint-disable-line camelcase
				per_page: 100, // eslint-disable-line camelcase
			})));
		},
		Promise.resolve(),
	);
	return members;
}

/**
 * Whether `org`'s base permissions are known to give each of its members write access or more to each of its repositories: GitHub's docs only say that an organization's full details are shown to its owners, and name no App permission that shows them, so the App may not be told what they are, and anything else (or nothing) is only not known.
 * @type {(octokit: Octokit, org: string) => Promise<boolean>}
 */
export async function readBase(octokit, org) {
	const { data } = await octokit.rest.orgs.get({ org });
	return writeOrMore.includes(data.default_repository_permission ?? '');
}

/**
 * `org`'s `Organization`, read one part at a time.
 * @type {(octokit: Octokit, org: string) => Promise<Organization>}
 */
export async function readOrganization(octokit, org) {
	return {
		owners: await readOwners(octokit, org),
		members: await readMembers(octokit, org),
		teams: await readTeams(octokit, org),
		base: await readBase(octokit, org),
	};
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
 * Each organization any of `states` is in (see `Organizations`), read once each, one at a time, with a token for its installation that can only read its members; a user's repositories have none.
 * An installation that hasn't been granted Members (read) (as `GET /app/installations` lists its permissions) isn't skipped, unlike one lacking a permission the report needs (see `awaitingApproval` in `../lib/installations.mjs`): its organization's members and teams are only unknown, with why, so its repositories' maintainers are too, which is safe (see `heldBy` in `./check.mjs`).
 * @type {(auth: ReturnType<typeof appAuth>, states: RepoState[]) => Promise<Organizations>}
 */
export async function readOrganizations(auth, states) {
	const ids = new Set(states.map((s) => s.installationId));
	const app = await appOctokit(auth);
	const installations = (await app.paginate('GET /app/installations', { per_page: 100 })).filter((i) => ids.has(i.id) && isOrganization(i)); // eslint-disable-line camelcase
	const lacking = installations.filter((i) => missingPermissions(i, membersPermission).length > 0);
	const available = lacking.length === 0 || await appHasMembers(app);
	/** @type {Map<number, Organization>} */
	const organizations = new Map();
	lacking.forEach((installation) => {
		organizations.set(installation.id, { error: available ? awaitingMembers : lackingMembers });
	});
	const unread = lacking.map(accountLogin);
	if (unread.length > 0) {
		core.notice(available
			? `${unread.map(code).join(', ')} ${unread.length === 1 ? 'hasn’t' : 'haven’t'} approved the App’s Members (read) permission yet, so ${unread.length === 1 ? 'its' : 'their'} members and teams can’t be read, and ${unread.length === 1 ? 'its' : 'their'} repositories’ maintainers are unknown until then`
			: `the App itself doesn’t have the Members (read) permission, so the members and teams of ${unread.map(code).join(', ')} can’t be read, and their repositories’ maintainers are unknown; give it to the App in its settings`);
	}
	await installations.filter((i) => !lacking.includes(i)).reduce(
		async (previous, installation) => {
			await previous;
			// an organization with only private repositories is read quietly, as they are (see `octokitFor`)
			const quiet = states.every((s) => s.installationId !== installation.id || s.private);
			organizations.set(
				installation.id,
				await installationToken(auth, installation.id, { permissions: membersPermission })
					.then((token) => {
						core.setSecret(token);
						return readOrganization(octokitFor(token, quiet), accountLogin(installation));
					})
					.catch((error) => ({ error: `are unknown: its organization’s members ${failureMessage(error)}` })),
			);
		},
		Promise.resolve(),
	);
	return {
		organizations,
		waiting: available ? unread : [],
		unavailable: available ? [] : unread,
	};
}
