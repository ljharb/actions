import test from 'tape';

import { pullLinks, rowOf, rowsOf } from '../../../fleet/commands/outcomes.mjs';

const server = 'https://github.com';
const pr = `${server}/O/A/pull/7`;
const linked = { repository: 'o/a', number: 7 };

test('pullLinks', (t) => {
	t.deepEqual(
		pullLinks(`see ${pr}, ${server}/o/b/pull/8 and https://example.com/o/c/pull/9, or ${server}/o/d/issues/10`, server),
		[linked, { repository: 'o/b', number: 8 }],
		'the PRs linked to on the server, each by its repository, lowercased, and number; never another server’s, nor an issue',
	);
	t.deepEqual(pullLinks(`${pr}`, 'HTTPS://GitHub.com'), [linked], 'whatever case the server is in');
	t.deepEqual(pullLinks('nothing to fix', server), [], 'none, without a link');
	t.end();
});

test('rowOf', (t) => {
	/** @type {(outcome: string) => { failed: boolean, pending: boolean, prs: { repository: string, number: number }[] }} */
	function row(outcome) {
		const {
			repository,
			failed,
			pending,
			prs,
		} = rowOf('o/a', outcome, server);
		t.equal(repository, 'o/a', 'about its repository');
		return {
			failed,
			pending,
			prs,
		};
	}
	const done = {
		failed: false,
		pending: false,
		prs: [],
	};
	const pendingRow = {
		failed: false,
		pending: true,
		prs: [],
	};
	const linkedRow = {
		failed: false,
		pending: false,
		prs: [linked],
	};

	[
		'nothing to fix',
		'nothing to fix: `main`’s workflow files already match',
		'nothing to fix<br>left as it is: `a.yml`: `why`',
		'nothing to merge',
		'changed: required reviews',
		`closed ${pr}: \`main\`’s workflow files already match`,
	].forEach((outcome) => {
		t.deepEqual(row(outcome), done, `\`${outcome}\` says there was nothing (left) to do`);
	});

	[
		`created ${pr}`,
		`created ${pr}<br>\`a.yml\`: changed`,
		`updated ${pr}`,
		`already up to date: ${pr}`,
		`reopened and updated ${pr}`,
		`merged ${pr}`,
		`merged ${pr} (queued by [this comment](${server}/o/r/issues/9#issuecomment-1))`,
		`already merged ${pr}`,
		`not merged ${pr}: it was closed`,
		`queued ${pr}: its checks haven’t all finished, so it’ll be merged once they pass`,
		`not queued ${pr}: the merge queue is full`,
	].forEach((outcome) => {
		t.deepEqual(row(outcome), linkedRow, `\`${outcome}\` says what happened to the PR it links to`);
	});

	[
		'would create a PR',
		'would create a PR<br>`a.yml`: changed',
		'would create a PR: fixes links',
		`would update ${pr}`,
		`would reopen and update ${pr}`,
		`would close ${pr}: \`main\`’s workflow files already match`,
		'would change: required reviews',
		`would merge ${pr}`,
		`would not merge ${pr}: its checks failed`,
		`would queue ${pr}: its checks haven’t all finished`,
		'opened a PR',
		'created https://example.com/o/a/pull/7',
		'created a PR',
		'',
	].forEach((outcome) => {
		t.deepEqual(row(outcome), pendingRow, `\`${outcome}\` says what a dry run would do, or what isn’t known, so is still pending`);
	});

	t.deepEqual(
		row('failed: `Not Found`'),
		{
			failed: true,
			pending: false,
			prs: [],
		},
		'a failure',
	);
	t.deepEqual(
		row(`merged ${pr}<br>merged ${server}/o/a/pull/8<br>failed: \`could not read ${server}/o/a/pull/9<br>created ${server}/o/a/pull/10\``),
		{
			failed: true,
			pending: false,
			prs: [linked, { repository: 'o/a', number: 8 }],
		},
		'one that failed after some PRs, with only the PRs before it, never any its error links to',
	);
	t.deepEqual(
		row(`merged ${pr}<br>not merged ${server}/o/a/pull/8: its checks failed (see below)`),
		{
			failed: false,
			pending: false,
			prs: [linked, { repository: 'o/a', number: 8 }],
		},
		'every PR of a `/merge` row',
	);
	t.deepEqual(
		row(`created ${pr}<br>\`see ${server}/o/a/pull/8\`: changed`),
		linkedRow,
		'never a link in what it says changed',
	);

	t.end();
});

test('rowsOf', (t) => {
	const body = [
		'<!-- fleet:reply:fix:abc -->',
		'`/fix o/*` (from each repository’s `fleet/workflows` branch; see the run):',
		'',
		'| Repository | Outcome |',
		'| --- | --- |',
		`| \`O/A\` | created ${pr} |`,
		'| `o/b` | failed: `a \\| b` |',
		'| `o/c` | nothing to fix<br>left as it is: `x.yml`: `y` |',
		'',
		'Private repositories matching these filters, if any, were also processed; nothing about them is shown here.',
	].join('\n');
	t.deepEqual(
		rowsOf(body, server),
		[
			{
				repository: 'o/a',
				failed: false,
				pending: false,
				prs: [linked],
			},
			{
				repository: 'o/b',
				failed: true,
				pending: false,
				prs: [],
			},
			{
				repository: 'o/c',
				failed: false,
				pending: false,
				prs: [],
			},
		],
		'each row of the table, by its repository, lowercased, with an escaped pipe in its outcome; never its header, nor anything else',
	);
	t.deepEqual(rowsOf('Unknown command: `/frob`. Nothing was done.', server), [], 'none in a reply without a table');

	const unknown = {
		repository: '',
		failed: false,
		pending: true,
		prs: [],
	};
	t.deepEqual(
		rowsOf([
			'| Repository | Outcome |',
			'| --- | --- |',
			`| \`o/a\` | not merged ${pr}: one line`,
			'and another |',
			`| \`o/b\` | merged ${server}/o/b/pull/8 |`,
		].join('\n'), server),
		[
			{
				repository: 'o/b',
				failed: false,
				pending: false,
				prs: [{ repository: 'o/b', number: 8 }],
			},
			unknown,
		],
		'a row an outcome’s line break cut isn’t known, so it’s pending',
	);
	t.deepEqual(
		rowsOf('_✂️ This item is too long to fit in one part, so it’s shown as its source, in 2 pieces: this is piece 2 of 2._\n\n```\nfailed: `x` |\n```', server),
		[unknown],
		'nor is a row shown as its source, in pieces',
	);
	t.end();
});
