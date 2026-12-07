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
import { fields, minimum } from './settings.mjs';

/** @import { Result } from './check.mjs' */
/** @import { Category, Change, Consensus, Pins, Tally, Value } from './settings.mjs' */
/** @import { Failure } from '../lib/app.mjs' */
/** @import { Unit } from '../lib/markdown.mjs' */
/** @import { Report } from '../lib/report.mjs' */
/**
 * How many repositories were checked, the fleet's consensus they were checked against, and what each account whose defaults pin anything (that applies to its public repositories) pins.
 * @typedef {{ installed: number, consensus: Consensus, pinned: { owner: string, pins: Pins }[] }} Checked
 */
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
 * One collapsed table per account, with every one of its repositories, as units of the full report (see `accountTable` in `../drift/report.mjs`).
 * @type {(account: Account) => Unit[]}
 */
function accountTable({ owner, results }) {
	const label = `<b>${inline(owner)}</b>: ${results.length} ${results.length === 1 ? 'repository' : 'repositories'}`;
	const group = {
		open: [
			`<details><summary>${label} (continued)</summary>`,
			'',
			'<table>',
			tableHeader,
		].join('\n'),
		close: '</table>\n\n</details>',
	};
	return [
		{
			text: [
				`<details><summary>${label}</summary>`,
				'',
				'<table>',
				tableHeader,
			].join('\n'),
			group,
		},
		...results.map((result) => ({ text: row(result), group })),
		{ text: group.close, group },
	];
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
	/** @type {(updated: string) => string} */
	const intro = (updated) => [
		`[This run](${runURL}) checked the classic protection of the default branch of ${checked.installed} repositories the fleet App is installed on, against the fleet’s consensus, and the status checks the workflow templates run.`,
		`${total} have discrepancies${privateCount > 0 ? ` (${privateCount} of them private, so not listed)` : ''}.`,
	].concat(updated ? [updated] : []).join(' ');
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
			settled,
			checksLines(),
			accounts.flatMap((account) => noUnits.concat('', accountTable(account))),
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
				intro(forIssue ? 'This issue is updated in place on every run, and closed when there are none.' : ''),
				'',
				reportLink(written, 'every repository, every discrepancy, the fleet’s consensus, and the required status checks', detailed),
				summaryProblems(failures, waiting, listFailures, fullReport),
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
