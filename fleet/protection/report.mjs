import { legend } from '../commands/syntax.mjs';
import { code, split } from '../lib/markdown.mjs';
import {
	byAccount,
	fileLink,
	fitting,
	fullReportLink,
	inline,
	list,
	maxPartLength,
	problems,
	reportLink,
	runURL,
	serverURL,
	summaryProblems,
} from '../lib/report.mjs';
import { kindsOf } from './check.mjs';
import { templateChecks } from './checks.mjs';
import { marker } from './marker.mjs';
import { fields, guarded, minimum } from './settings.mjs';

/** @import { Maintainers, Result, Warned } from './check.mjs' */
/** @import { Organizations } from './owners.mjs' */
/** @import { Category, Change, Consensus, Pins, Tally, Value } from './settings.mjs' */
/** @import { Failure } from '../lib/app.mjs' */
/** @import { Unit } from '../lib/markdown.mjs' */
/** @import { Report } from '../lib/report.mjs' */
/**
 * How many maintainers a repository has, or why that couldn't be read (see `Maintainers` in `./check.mjs`).
 * @typedef {{ repository: string, maintainers: Maintainers }} MaintainerCount
 */
/**
 * How many repositories were checked, the fleet's consensus they were checked against, what each account whose defaults pin anything (that applies to its public repositories) pins, the public repositories with warnings (`warned`; see `warningsFor` in `./check.mjs`), and how many private ones have any (`privateWarned`), and how many maintainers each public repository checked has (`maintainerCounts`), and how many private ones' were counted too (`privateMaintainers`), and the organizations whose members and teams can't be read without the Members (read) permission (`members`; see `Organizations` in `./owners.mjs`), none when not given.
 * @typedef {{ installed: number, consensus: Consensus, pinned: { owner: string, pins: Pins }[], warned?: Warned[], privateWarned?: number, maintainerCounts?: MaintainerCount[], privateMaintainers?: number, members?: Members }} Checked
 */
/** @typedef {Pick<Organizations, 'waiting' | 'unavailable'>} Members */
/** @typedef {{ owner: string, results: Result[] }} Account */

/** @type {(value: Value | undefined) => string} */
function shown(value) {
	return value === undefined ? 'unset' : `<code>${value}</code>`;
}

/** @type {(change: Change) => string} */
function changeItem({
	field,
	actual,
	expected,
	pinned,
}) {
	return `<code>${field}</code>: ${shown(actual)} → ${shown(expected)}${pinned ? ' (pinned)' : ''}`;
}

/** @type {(result: Result) => string} */
function row({
	repository,
	unprotected,
	settings,
	checks,
	error,
}) {
	return [
		`<tr><td>${fileLink(`${serverURL}/${repository}/settings/branches`, repository)}</td>`,
		`<td>${unprotected ? 'yes' : ''}</td>`,
		`<td>\n${list(settings.map(changeItem))}\n</td>`,
		`<td>\n${list(checks.map((name) => `<code>${inline(name)}</code>`))}\n</td>`,
		`<td>\n${error ? `<code>${inline(error)}</code>` : ''}\n</td></tr>`,
	].join('');
}

const tableHeader = '<tr><th>Repository</th><th>Unprotected</th><th>Settings</th><th>Missing checks</th><th>Other</th></tr>';

/**
 * A collapsed table of `owner`'s repositories, with `header`, and a row each (`rows`), as units of the full report (see `accountTable` in `../drift/report.mjs`).
 * @type {(owner: string, header: string, rows: string[]) => Unit[]}
 */
function collapsedTable(owner, header, rows) {
	const label = `<b>${inline(owner)}</b>: ${rows.length} ${rows.length === 1 ? 'repository' : 'repositories'}`;
	const group = {
		open: [
			`<details><summary>${label} (continued)</summary>`,
			'',
			'<table>',
			header,
		].join('\n'),
		close: '</table>\n\n</details>',
	};
	return [
		{
			text: [
				`<details><summary>${label}</summary>`,
				'',
				'<table>',
				header,
			].join('\n'),
			group,
		},
		...rows.map((text) => ({ text, group })),
		{ text: group.close, group },
	];
}

/**
 * One collapsed table per account, with every one of its repositories, as units of the full report.
 * @type {(account: Account) => Unit[]}
 */
function accountTable({ owner, results }) {
	return collapsedTable(owner, tableHeader, results.map(row));
}

/** @type {(maintainerCount: MaintainerCount) => string} */
function maintainerRow({ repository, maintainers }) {
	return `<tr><td><code>${inline(repository)}</code></td><td>${'error' in maintainers ? `<code>${inline(maintainers.error)}</code>` : maintainers.count}</td></tr>`;
}

/**
 * How many maintainers each of `counts` has, as the full report shows it, so that it can be checked against who really does: only how many, never who; with a collapsed table per account. `privateCount` private repositories are only counted, as their discrepancies are.
 * @type {(counts: MaintainerCount[], privateCount: number) => (string | Unit)[]}
 */
function maintainerLines(counts, privateCount) {
	if (counts.length + privateCount === 0) {
		return [];
	}
	/** @type {(string | Unit)[]} */
	const noUnits = [];
	return noUnits.concat(
		'',
		'### Maintainers',
		'',
		`How many maintainers (as defined above, with the consensus) each public repository checked has, from its collaborators, and, for an organization’s, its owners, the members of its teams with write access or more to it, and its other members with write access or more to it (all of them, when its base permissions give them that), other than those its account’s defaults list in \`protection.notMaintainers\`, so that it can be checked against who really does: only how many, never who. One whose organization’s members or teams couldn’t be read says so, and why, instead. One whose collaborators, teams, or a member’s permission there couldn’t be read says why instead.${privateCount > 0 ? ` ${privateCount} private ${privateCount === 1 ? 'repository was' : 'repositories were'} checked too, so not listed.` : ''}`,
		byAccount(counts).flatMap(({ owner, results }) => noUnits.concat('', collapsedTable(owner, '<tr><th>Repository</th><th>Maintainers</th></tr>', results.map(maintainerRow)))),
	);
}

const guardedFields = guarded.map(({ field }) => code(field)).join(' and ');
const safeValues = guarded.map(({ field, safe }) => `${code(field)}: ${code(String(safe))}`).join(' and ');

// what the full report and the summary say about repositories with several maintainers (see `guarded` in `./settings.mjs`)
const severalText = [
	'On a repository with several maintainers (at least 2 accounts that aren’t bots with write access or more, whether directly, through a team or its organization’s base permissions, or as an owner of its organization, other than those its account’s defaults say aren’t maintainers of their own),',
	`${safeValues} are never a discrepancy, whatever the consensus,`,
	'and the opposite is only a warning, which no `/fix` filter selects:',
	`\`/fix\` never changes ${guardedFields} on a branch there that’s protected, and protecting one that isn’t sets ${safeValues},`,
	'unless its account’s defaults pin them, which are then checked and fixed as any other pinned setting is.',
	`A repository whose maintainers couldn’t be read (including one whose organization’s members and teams can’t be read without the Members (read) permission) is treated the same way, and, when its branch is protected, has a warning saying so, since ${guardedFields} aren’t checked there.`,
].join(' ');

/** @type {(whose: string) => string} */
function unknownText(whose) {
	return `${whose} repositories’ maintainers are unknown: ${guardedFields} aren’t checked there, and \`/fix\` leaves them as they are on a branch that’s protected`;
}

/**
 * What the full report, and, with `listed`, the summary, say about the organizations whose members and teams can't be read without the Members (read) permission (see `Members`), as `problems` in `../lib/report.mjs` says about the accounts waiting on permission approval; without `listed`, only how many, so that its size doesn't depend on how many there are.
 * @type {(members: Members, listed: boolean, fullReport: string) => string[]}
 */
function membersLines({ waiting, unavailable }, listed, fullReport) {
	const count = waiting.length + unavailable.length;
	if (count === 0) {
		return [];
	}
	if (!listed) {
		return ['', `⏳ ${count} ${count === 1 ? 'organization’s' : 'organizations’'} members and teams can’t be read without the Members (read) permission, so ${unknownText('their')}; ${fullReport} lists them.`];
	}
	/** @type {string[]} */
	const lines = [];
	return lines.concat(
		waiting.length > 0 ? ['', `⏳ Waiting on the Members (read) permission: ${waiting.map(code).join(', ')}. Until each of these organizations approves it (in its settings, under “Applications”, or from GitHub’s email about it), its members and teams can’t be read, so ${unknownText('its')}.`] : [],
		unavailable.length > 0 ? ['', `⚠️ The App itself doesn’t have the Members (read) permission, so the members and teams of ${unavailable.map(code).join(', ')} can’t be read, and ${unknownText(unavailable.length === 1 ? 'its' : 'their')}. Give it to the App in its settings; each organization then has to approve it.`] : [],
	);
}

/** @type {(warned: Warned[], privateWarned: number) => string[]} */
function warningLines(warned, privateWarned) {
	if (warned.length + privateWarned === 0) {
		return [];
	}
	return [
		'',
		'### Warnings',
		'',
		`These aren’t discrepancies, so \`/fix\` never changes them (see the consensus, above)${privateWarned > 0 ? `; ${privateWarned} private ${privateWarned === 1 ? 'repository has' : 'repositories have'} warnings too, so not listed` : ''}.`,
	].concat(
		warned.length > 0 ? [''] : [],
		warned.map(({ repository, warnings }) => `- ${fileLink(`${serverURL}/${repository}/settings/branches`, repository)}: ${warnings.join('; ')}`),
	);
}

/** @type {(tally: Tally) => string} */
function counted({
	value, count, of,
}) {
	return value === null ? 'none of them say' : `${code(String(value))} in ${count} of ${of}`;
}

/**
 * The fleet's consensus, as the full report and the summary show it: a table of each setting there is one on, and a list of the rest, with how many say what.
 * @type {(agreed: Consensus) => string[]}
 */
function consensusLines(agreed) {
	/** @type {[string, Tally][]} */
	const tallies = [['protected', agreed.protected]];
	fields.forEach((field) => {
		tallies.push([field, agreed.fields[field]]);
	});
	const settled = tallies.filter(([, tally]) => tally.agreed).map(([name, tally]) => `| ${code(name)} | ${code(String(tally.value))} | ${tally.count} of ${tally.of} |`);
	const unsettled = tallies.filter(([, tally]) => !tally.agreed).map(([name, tally]) => `- ${code(name)}: ${counted(tally)}`);
	return [
		'',
		'### Consensus',
		'',
		`What the fleet’s public repositories agree on: whether a default branch is protected, from all of them, and each setting, from the protected ones it applies to (the review settings only to those that require reviews, and \`strict\` only to those that require status checks). A consensus is a strict majority, of at least ${minimum} of them; a tie never is. A setting with none is never a discrepancy, nor is an unprotected branch, unless the consensus is that branches are protected.`,
		'',
		severalText,
	].concat(
		settled.length > 0 ? [
			'', '| Setting | Consensus | Repositories |', '| --- | --- | --: |',
		].concat(settled) : ['', 'There is no consensus on anything.'],
		unsettled.length > 0 ? [
			'', 'No consensus:', '',
		].concat(unsettled) : [],
	);
}

/** @type {(pinned: Checked['pinned']) => string[]} */
function pinnedLines(pinned) {
	if (pinned.length === 0) {
		return [];
	}
	return [
		'', '### Pinned', '', 'What each of these accounts’ defaults pin, which its repositories are checked against instead of the consensus:', '',
	].concat(pinned.map(({ owner, pins }) => `- ${code(owner)}: ${Object.entries(pins).map(([field, value]) => `${code(field)}: ${code(String(value))}`).join(', ')}`));
}

/** @type {() => string[]} */
function checksLines() {
	return [
		'',
		'### Required status checks',
		'',
		'Each default branch should require the checks of the workflow templates’ jobs, for each template’s workflow file it has (a node test file, eg, `node-twenties.yml`, as `node.yml`’s), as that file names them. Checks it requires besides these are its own, and never a discrepancy.',
		'',
	].concat(templateChecks().map(({ template, checks }) => `- ${code(template)}: ${checks.map(({ name, skippedBy }) => `${code(name)}${skippedBy ? ` (unless it passes ${code(skippedBy)})` : ''}`).join(', ')}`));
}

/** @type {(results: Result[], kind: Category) => number} */
function withKind(results, kind) {
	return results.filter((r) => kindsOf(r).includes(kind)).length;
}

// a row per account: how many of its repositories have each kind of discrepancy, but not which, so its size depends only on how many accounts there are
/** @type {(accounts: Account[]) => string[]} */
function accountCounts(accounts) {
	return [
		'| Account | Repositories with discrepancies | Unprotected | Settings | Missing checks | Repositories with other problems |',
		'| --- | --: | --: | --: | --: | --: |',
	].concat(accounts.map(({ owner, results }) => `| ${code(owner)} | ${results.length} | ${withKind(results, 'unprotected')} | ${withKind(results, 'settings')} | ${withKind(results, 'checks')} | ${results.filter((r) => r.error).length} |`));
}

/**
 * The branch protection drift report, as `report` in `../readme/report.mjs` makes the README drift report: `waiting` are the accounts waiting on permission approval.
 * @type {(results: Result[], privateCount: number, failures: Failure[], checked: Checked, waiting?: string[]) => Report}
 */
// eslint-disable-next-line max-params
export function report(results, privateCount, failures, checked, waiting = []) {
	const total = results.length + privateCount;
	const {
		warned = [],
		privateWarned = 0,
		maintainerCounts = [],
		privateMaintainers = 0,
		members = { waiting: [], unavailable: [] },
	} = checked;
	const warnedTotal = warned.length + privateWarned;
	/** @type {(updated: string) => string} */
	const intro = (updated) => [
		`[This run](${runURL}) checked the classic protection of the default branch of ${checked.installed} repositories the fleet App is installed on, against the fleet’s consensus, and the status checks the workflow templates run.`,
		`${total} have discrepancies${privateCount > 0 ? ` (${privateCount} of them private, so not listed)` : ''}.`,
	].concat(
		warnedTotal > 0 ? [`${warnedTotal} ${warnedTotal === 1 ? 'has' : 'have'} warnings, which aren’t discrepancies${privateWarned > 0 ? ` (${privateWarned} of them private, so not listed)` : ''}.`] : [],
		updated ? [updated] : [],
	).join(' ');
	const accounts = byAccount(results);
	const title = `Branch protection drift: ${total} of ${checked.installed} repositories`;
	const settled = consensusLines(checked.consensus).concat(pinnedLines(checked.pinned));

	/** @type {(string | Unit)[]} */
	const noUnits = [];
	const parts = split(
		noUnits.concat(
			`# ${title}`,
			'',
			intro('This report is updated in place on every run.'),
			problems(failures, waiting),
			membersLines(members, true, ''),
			settled,
			checksLines(),
			warningLines(warned, privateWarned),
			accounts.flatMap((account) => noUnits.concat('', accountTable(account))),
			maintainerLines(maintainerCounts, privateMaintainers),
			'',
			legend({ report: 'protection' }),
		),
		maxPartLength,
	);

	return {
		title,
		parts,
		summary(written, forIssue) {
			const fullReport = fullReportLink(written);
			/** @type {string[]} */
			const noLines = [];
			/** @type {(listFailures: boolean, withAccounts: boolean, detailed?: boolean) => string} */
			const render = (listFailures, withAccounts, detailed = true) => noLines.concat(
				forIssue ? [marker] : [],
				intro(forIssue ? 'This issue is updated in place on every run, and closed when there are none, nor any warnings.' : ''),
				'',
				reportLink(written, 'every repository, every discrepancy and warning, the fleet’s consensus, and the required status checks', detailed),
				summaryProblems(failures, waiting, listFailures, fullReport),
				membersLines(members, listFailures, fullReport),
				accounts.length > 0
					? [''].concat(withAccounts
						? accountCounts(accounts)
						: [`${accounts.length} accounts have repositories with discrepancies; ${fullReport} has a table for each.`])
					: [],
				withAccounts ? settled : [],
				forIssue
					? [
						'',
						'<details><summary><b>Commands</b></summary>',
						'',
						legend({ heading: false, report: 'protection' }),
						'',
						'</details>',
					]
					: [],
			).join('\n');
			return fitting(
				[
					render(true, true),
					render(false, true),
					render(true, false),
					render(false, false),
				],
				() => render(false, false, false),
			);
		},
	};
}
