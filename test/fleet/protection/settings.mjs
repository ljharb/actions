import test from 'tape';

import {
	aliases,
	categories,
	consensus,
	fields,
	goalOf,
	guarded,
	isCategory,
	isField,
	minimum,
	normalize,
	plan,
	putBody,
} from '../../../fleet/protection/settings.mjs';

/** @import { Goal, Settings, Values } from '../../../fleet/protection/settings.mjs' */

/** @type {Values} */
const off = {
	enforce_admins: false, // eslint-disable-line camelcase
	required_linear_history: false, // eslint-disable-line camelcase
	allow_force_pushes: false, // eslint-disable-line camelcase
	allow_deletions: false, // eslint-disable-line camelcase
	block_creations: false, // eslint-disable-line camelcase
	required_conversation_resolution: false, // eslint-disable-line camelcase
	lock_branch: false, // eslint-disable-line camelcase
	allow_fork_syncing: false, // eslint-disable-line camelcase
	reviews: false,
};

/**
 * Protection with every setting off but those in `values`, requiring `checks` (by name; `null`, none at all).
 * @type {(values?: Values, checks?: string[] | null) => Settings}
 */
function settings(values = {}, checks = []) {
	return {
		values: { ...off, ...values },
		checks: checks && checks.map((context) => ({ context, app_id: null })), // eslint-disable-line camelcase
		restrictions: null,
		dismissalRestrictions: null,
		bypassAllowances: null,
	};
}

// a reply of GitHub's, which can have less than its schema says (eg, an older API's)
/** @type {(data: object) => Settings} */
function normalized(data) {
	return normalize(Object(data));
}

/** @type {(values?: Values, extra?: Partial<Goal>) => Goal} */
function goal(values = {}, extra = {}) {
	return {
		protected: true,
		values,
		pinned: new Set(),
		...extra,
	};
}

test('categories', (t) => {
	t.deepEqual(categories, ['unprotected', 'settings', 'checks'].concat(fields), 'the kinds of discrepancy: each setting is one too');
	t.ok(isCategory('settings'), 'one is a category');
	t.ok(fields.every(isCategory), 'as is each setting');
	t.equal(aliases.get('protected'), 'unprotected', '`protected` is another name for `unprotected`');
	t.notOk(isCategory('protected'), 'but not a category of its own');
	t.notOk(isCategory('heading'), 'another report’s isn’t');
	t.ok(isField('enforce_admins'), 'a setting is a field');
	t.notOk(isField('protected'), 'but whether a branch is protected isn’t');
	t.equal(minimum, 3, 'a consensus takes at least 3 repositories');
	t.end();
});

test('normalize', (t) => {
	t.deepEqual(
		normalized({
			enforce_admins: { url: 'u', enabled: true }, // eslint-disable-line camelcase
			required_linear_history: { enabled: false }, // eslint-disable-line camelcase
			allow_deletions: {}, // eslint-disable-line camelcase
		}),
		{
			values: { ...off, enforce_admins: true }, // eslint-disable-line camelcase
			checks: null,
			restrictions: null,
			dismissalRestrictions: null,
			bypassAllowances: null,
		},
		'what it doesn’t mention is off; with no required checks, `strict` doesn’t apply, nor do reviews’ settings',
	);

	const full = normalized({
		required_status_checks: { // eslint-disable-line camelcase
			strict: true,
			contexts: ['a', 'b'],
			checks: [{ context: 'a', app_id: 15368 }, { context: 'b', app_id: null }], // eslint-disable-line camelcase
		},
		required_pull_request_reviews: { // eslint-disable-line camelcase
			dismiss_stale_reviews: true, // eslint-disable-line camelcase
			require_code_owner_reviews: false, // eslint-disable-line camelcase
			require_last_push_approval: true, // eslint-disable-line camelcase
			required_approving_review_count: 2, // eslint-disable-line camelcase
			dismissal_restrictions: { // eslint-disable-line camelcase
				users: [{ login: 'ljharb' }, {}],
				teams: [{ slug: 'core', name: 'Core' }, {}],
			},
			bypass_pull_request_allowances: { apps: [{ slug: 'renovate' }, null, {}] }, // eslint-disable-line camelcase
		},
		restrictions: {
			url: 'u',
			users_url: 'u', // eslint-disable-line camelcase
			teams_url: 'u', // eslint-disable-line camelcase
			apps_url: 'u', // eslint-disable-line camelcase
			users: [],
			teams: [],
			apps: [{ slug: 'fleet' }],
		},
	});
	t.deepEqual(full.values, {
		...off,
		reviews: true,
		strict: true,
		dismiss_stale_reviews: true, // eslint-disable-line camelcase
		require_code_owner_reviews: false, // eslint-disable-line camelcase
		require_last_push_approval: true, // eslint-disable-line camelcase
		required_approving_review_count: 2, // eslint-disable-line camelcase
	}, 'every setting, including the reviews’ and `strict`');
	t.deepEqual(full.checks, [{ context: 'a', app_id: 15368 }, { context: 'b', app_id: null }], 'each check, with the app it must come from, if any'); // eslint-disable-line camelcase
	t.deepEqual(full.restrictions, { users: [], teams: [], apps: ['fleet'] }, 'who can push, as the PUT takes them');
	t.deepEqual(full.dismissalRestrictions, { users: ['ljharb'], teams: ['core'], apps: [] }, 'who can dismiss reviews, by login and slug');
	t.deepEqual(full.bypassAllowances, { users: [], teams: [], apps: ['renovate'] }, 'who can bypass reviews');

	const older = normalized({
		required_status_checks: { strict: false, contexts: ['a'] }, // eslint-disable-line camelcase
		required_pull_request_reviews: { dismiss_stale_reviews: false, require_code_owner_reviews: true }, // eslint-disable-line camelcase
	});
	t.deepEqual(older.checks, [{ context: 'a', app_id: null }], 'checks only as `contexts` are from any app'); // eslint-disable-line camelcase
	t.equal(older.values.strict, false, 'with `strict`');
	t.notOk('required_approving_review_count' in older.values, 'a review count it doesn’t say is unknown, not guessed');
	t.equal(older.values.require_last_push_approval, false, 'and a review setting it doesn’t mention is off');
	t.deepEqual(
		normalized({ required_status_checks: { strict: true } }).checks, // eslint-disable-line camelcase
		[],
		'required checks with neither `checks` nor `contexts` are none',
	);

	t.end();
});

test('consensus', (t) => {
	const agreed = consensus([
		settings({ enforce_admins: true, reviews: true, required_approving_review_count: 1 }, null), // eslint-disable-line camelcase
		settings({ enforce_admins: true, reviews: true, strict: false }, ['x']), // eslint-disable-line camelcase
		settings({ enforce_admins: false, strict: true }, ['x']), // eslint-disable-line camelcase
		settings({ enforce_admins: true, strict: false }), // eslint-disable-line camelcase
		null,
	]);
	t.deepEqual(agreed.protected, {
		value: true,
		count: 4,
		of: 5,
		agreed: true,
	}, 'whether branches are protected is from every repository');
	t.deepEqual(agreed.fields.enforce_admins, {
		value: true,
		count: 3,
		of: 4,
		agreed: true,
	}, 'a setting is from the protected ones');
	t.deepEqual(agreed.fields.reviews, {
		value: false,
		count: 2,
		of: 4,
		agreed: false,
	}, 'a tie is never a consensus');
	t.deepEqual(agreed.fields.required_approving_review_count, {
		value: 1,
		count: 1,
		of: 1,
		agreed: false,
	}, 'a review setting is only from those that require reviews and say what it is, and too few is no consensus');
	t.deepEqual(agreed.fields.strict, {
		value: false,
		count: 2,
		of: 3,
		agreed: true,
	}, '`strict` is only from those that require status checks');
	t.deepEqual(agreed.fields.dismiss_stale_reviews, {
		value: null,
		count: 0,
		of: 0,
		agreed: false,
	}, 'a review setting none of them say anything about has no value');

	t.deepEqual(consensus([null, null, settings()]).protected, {
		value: false,
		count: 2,
		of: 3,
		agreed: true,
	}, 'a majority can be unprotected');
	t.equal(consensus([settings(), settings()]).protected.agreed, false, 'fewer than the minimum is no consensus');
	t.equal(consensus([settings(), settings()], 2).protected.agreed, true, 'unless the minimum is lower');
	t.equal(consensus([]).protected.value, null, 'and none at all has nothing to say');
	t.deepEqual(Object.keys(consensus([]).fields), fields, 'every field has a tally');

	t.end();
});

test('goalOf', (t) => {
	const agreed = consensus([
		settings({ enforce_admins: true }), // eslint-disable-line camelcase
		settings({ enforce_admins: true }), // eslint-disable-line camelcase
		settings({ enforce_admins: true }), // eslint-disable-line camelcase
	]);
	const plain = goalOf(agreed, {});
	t.equal(plain.protected, true, 'protected, by consensus');
	t.equal(plain.values.enforce_admins, true, 'with the settings there’s a consensus on');
	t.notOk('strict' in plain.values, 'but not those there’s none on');
	t.deepEqual([...plain.pinned], [], 'nothing pinned');

	const pinned = goalOf(agreed, { enforce_admins: false, strict: true, protected: true }); // eslint-disable-line camelcase
	t.equal(pinned.values.enforce_admins, false, 'a pin wins over the consensus');
	t.equal(pinned.values.strict, true, 'and applies where there’s none');
	t.deepEqual([...pinned.pinned].sort(), ['enforce_admins', 'protected', 'strict'], 'each pin is marked as pinned');

	const none = consensus([settings(), null]);
	t.equal(goalOf(none, {}).protected, null, 'without a consensus, nothing says whether it should be protected');
	t.equal(goalOf(none, { protected: true }).protected, true, 'unless that’s pinned');
	t.equal(goalOf(consensus([null, null, null]), {}).protected, false, 'a consensus can be unprotected');

	t.end();
});

test('goalOf: held settings', (t) => {
	const agreed = consensus([
		settings({ enforce_admins: false, allow_force_pushes: true }), // eslint-disable-line camelcase
		settings({ enforce_admins: false, allow_force_pushes: true }), // eslint-disable-line camelcase
		settings({ enforce_admins: false, allow_force_pushes: true }), // eslint-disable-line camelcase
	]);
	const held = new Set(guarded.map(({ field }) => field));
	t.deepEqual(guarded, [{ field: 'enforce_admins', safe: true }, { field: 'allow_force_pushes', safe: false }], 'enforcing admins, and blocking force pushes, are what a repository with several maintainers is never asked to undo');

	const kept = goalOf(agreed, {}, held);
	t.notOk('enforce_admins' in kept.values, 'a held setting has no goal, whatever the consensus');
	t.notOk('allow_force_pushes' in kept.values, 'neither does the other');
	t.equal(kept.values.required_linear_history, false, 'but the rest still do');
	t.deepEqual(kept.initial, { enforce_admins: true, allow_force_pushes: false }, 'protecting a branch sets each held setting to its safe value'); // eslint-disable-line camelcase
	t.deepEqual(goalOf(agreed, {}).initial, {}, 'but nothing that isn’t held');

	const pinned = goalOf(agreed, { enforce_admins: false }, held); // eslint-disable-line camelcase
	t.equal(pinned.values.enforce_admins, false, 'a pin still wins');
	t.ok(pinned.pinned.has('enforce_admins'), 'and is marked as pinned');
	t.notOk('allow_force_pushes' in pinned.values, 'while what isn’t pinned is still held');
	t.deepEqual(pinned.initial, { allow_force_pushes: false }, 'and set to its safe value only when protecting a branch'); // eslint-disable-line camelcase

	t.end();
});

test('plan: a protected branch', (t) => {
	const current = settings({ reviews: true, dismiss_stale_reviews: false }, ['mine']); // eslint-disable-line camelcase
	const wanted = goal({
		enforce_admins: true, // eslint-disable-line camelcase
		reviews: true,
		dismiss_stale_reviews: true, // eslint-disable-line camelcase
		required_approving_review_count: 1, // eslint-disable-line camelcase
		strict: true,
		lock_branch: false, // eslint-disable-line camelcase
	}, { pinned: new Set(['enforce_admins']) });
	const full = plan(current, wanted, ['mine', 'tests / pretest']);
	t.equal(full.unprotected, false, 'it’s protected');
	t.deepEqual(full.settings, [
		{
			field: 'enforce_admins',
			actual: false,
			expected: true,
			pinned: true,
		},
		{
			field: 'strict',
			actual: undefined,
			expected: true,
			pinned: false,
		},
		{
			field: 'dismiss_stale_reviews',
			actual: false,
			expected: true,
			pinned: false,
		},
		{
			field: 'required_approving_review_count',
			actual: undefined,
			expected: 1,
			pinned: false,
		},
	], 'each setting that differs, in order, and whether it’s pinned');
	t.deepEqual(full.checks, ['tests / pretest'], 'each missing check; its own are never a discrepancy');
	t.deepEqual(full.next?.checks, [{ context: 'mine', app_id: null }, { context: 'tests / pretest' }], 'the checks it keeps, and adds, with no app'); // eslint-disable-line camelcase
	t.deepEqual(current.values.enforce_admins, false, 'without changing what it was given');

	const onlyChecks = plan(current, wanted, ['tests / pretest'], new Set(['checks']));
	t.deepEqual(onlyChecks.settings, [], 'filtered to checks: no settings');
	t.equal(onlyChecks.next?.values.enforce_admins, false, 'nor are they changed');

	const onlySettings = plan(current, wanted, ['tests / pretest'], new Set(['settings']));
	t.deepEqual(onlySettings.checks, [], 'filtered to settings: no checks');
	t.deepEqual(onlySettings.next?.checks, [{ context: 'mine', app_id: null }], 'nor are they added'); // eslint-disable-line camelcase

	t.deepEqual(plan(current, wanted, [], new Set(['unprotected'])), {
		unprotected: false,
		settings: [],
		checks: [],
		next: null,
	}, 'filtered to unprotected: nothing');

	const onlyAdmins = plan(current, wanted, ['tests / pretest'], new Set(['enforce_admins']));
	t.deepEqual(onlyAdmins.settings.map((c) => c.field), ['enforce_admins'], 'filtered to a setting: only that setting');
	t.deepEqual(onlyAdmins.checks, [], 'and no checks');
	t.deepEqual(onlyAdmins.next?.values, { ...current.values, enforce_admins: true }, 'changing nothing else'); // eslint-disable-line camelcase
	t.deepEqual(onlyAdmins.next?.checks, current.checks, 'nor the checks');
	t.deepEqual(plan(current, wanted, ['tests / pretest'], new Set(['lock_branch'])).next, null, 'a setting that doesn’t differ: nothing');

	const bare = settings({}, null);
	const dependent = goal({
		reviews: true,
		required_approving_review_count: 1, // eslint-disable-line camelcase
		strict: true,
	});
	t.deepEqual(plan(bare, dependent, ['a'], new Set(['required_approving_review_count'])).next, null, 'a review setting, where reviews aren’t required: nothing');
	t.deepEqual(
		plan(bare, dependent, ['a'], new Set(['reviews', 'required_approving_review_count'])).settings.map((c) => c.field),
		['reviews', 'required_approving_review_count'],
		'unless the same fix requires them',
	);
	t.deepEqual(plan(bare, dependent, ['a'], new Set(['strict'])).next, null, '`strict`, where no status checks are required: nothing');
	const strictChecks = plan(bare, dependent, ['a'], new Set(['strict', 'checks']));
	t.deepEqual([strictChecks.settings.map((c) => c.field), strictChecks.checks], [['strict'], ['a']], 'unless the same fix requires them');

	const unchecked = plan(settings({}, null), goal({ strict: true }), ['tests / pretest'], new Set(['checks']));
	t.deepEqual(unchecked.next?.values.strict, false, 'checks it starts aren’t `strict`, unless the settings are fixed too');
	const both = plan(settings({}, null), goal({ strict: true }), ['tests / pretest']);
	t.deepEqual(both.settings.map((c) => c.field), ['strict'], 'when they are, `strict` is set too');

	const reviewsOff = plan(settings({ reviews: true, required_approving_review_count: 2 }), goal({ reviews: false, required_approving_review_count: 1 }), []); // eslint-disable-line camelcase
	t.deepEqual(reviewsOff.settings.map((c) => c.field), ['reviews'], 'with reviews turned off, their settings no longer apply');
	t.deepEqual(
		plan(settings({ reviews: true, required_approving_review_count: 2 }), goal({ reviews: false, required_approving_review_count: 1 }), [], new Set(['required_approving_review_count'])).next, // eslint-disable-line camelcase
		null,
		'so a review setting alone, where fixing everything turns reviews off: nothing, even though reviews stay required',
	);

	t.deepEqual(plan(current, goal({ reviews: true }), ['mine']), {
		unprotected: false,
		settings: [],
		checks: [],
		next: null,
	}, 'matching: nothing to do');

	t.end();
});

test('plan: an unprotected branch', (t) => {
	t.deepEqual(plan(null, goal({ enforce_admins: true }, { protected: null }), ['a']), { // eslint-disable-line camelcase
		unprotected: false,
		settings: [],
		checks: [],
		next: null,
	}, 'not a discrepancy without a consensus that it should be protected');
	t.equal(plan(null, goal({}, { protected: false }), ['a']).unprotected, false, 'nor with one that it shouldn’t be');

	const wanted = goal({ enforce_admins: true }); // eslint-disable-line camelcase
	const protecting = plan(null, wanted, ['a']);
	t.equal(protecting.unprotected, true, 'a discrepancy when it should be protected');
	t.deepEqual(protecting.settings.map((c) => c.field), ['enforce_admins'], 'protecting it sets what the fleet expects');
	t.deepEqual(protecting.checks, ['a'], 'and requires the checks');
	t.deepEqual(protecting.next?.checks, [{ context: 'a' }], 'from scratch');

	const filtered = plan(null, wanted, ['a'], new Set(['settings', 'checks']));
	t.equal(filtered.unprotected, true, 'filtered to other kinds, it’s still unprotected');
	t.deepEqual(filtered.settings.map((c) => c.field), ['enforce_admins'], 'with what protecting it would set');
	t.equal(filtered.next, null, 'but it isn’t protected');

	const initially = goal({ enforce_admins: false, allow_force_pushes: true }, { initial: { enforce_admins: true, allow_force_pushes: false } }); // eslint-disable-line camelcase
	t.deepEqual(plan(null, goal({ allow_force_pushes: true }, { initial: { enforce_admins: true } }), []).settings.map((c) => [c.field, c.expected]), [['enforce_admins', true], ['allow_force_pushes', true]], 'protecting it sets what it sets initially, too'); // eslint-disable-line camelcase
	const { next } = plan(null, initially, []);
	t.deepEqual([next?.values.enforce_admins, next?.values.allow_force_pushes], [false, true], 'but what the goal says wins');
	t.deepEqual(plan(settings(), goal({}, { initial: { enforce_admins: true } }), []).next, null, 'and a protected branch is never set to what’s set initially'); // eslint-disable-line camelcase

	t.end();
});

test('putBody', (t) => {
	t.deepEqual(putBody(settings({}, null)), {
		required_status_checks: null, // eslint-disable-line camelcase
		enforce_admins: false, // eslint-disable-line camelcase
		required_pull_request_reviews: null, // eslint-disable-line camelcase
		restrictions: null,
		required_linear_history: false, // eslint-disable-line camelcase
		allow_force_pushes: false, // eslint-disable-line camelcase
		allow_deletions: false, // eslint-disable-line camelcase
		block_creations: false, // eslint-disable-line camelcase
		required_conversation_resolution: false, // eslint-disable-line camelcase
		lock_branch: false, // eslint-disable-line camelcase
		allow_fork_syncing: false, // eslint-disable-line camelcase
	}, 'everything off');

	const actors = { users: ['ljharb'], teams: [], apps: [] };
	const body = putBody({
		values: {
			...off,
			strict: true,
			reviews: true,
			required_approving_review_count: 1, // eslint-disable-line camelcase
			dismiss_stale_reviews: true, // eslint-disable-line camelcase
			lock_branch: true, // eslint-disable-line camelcase
		},
		checks: [
			{ context: 'any', app_id: null }, // eslint-disable-line camelcase
			{ context: 'actions', app_id: 15368 }, // eslint-disable-line camelcase
			{ context: 'added' },
		],
		restrictions: actors,
		dismissalRestrictions: actors,
		bypassAllowances: actors,
	});
	t.deepEqual(body.required_status_checks, {
		strict: true,
		checks: [
			{ context: 'any', app_id: -1 }, // eslint-disable-line camelcase
			{ context: 'actions', app_id: 15368 }, // eslint-disable-line camelcase
			{ context: 'added' },
		],
	}, 'each check by name, only in `checks` (never also in `contexts`, which GitHub refuses alongside it), keeping the app it must come from: any app, as `-1`; none for an added one');
	t.deepEqual(body.required_pull_request_reviews, {
		dismiss_stale_reviews: true, // eslint-disable-line camelcase
		require_code_owner_reviews: false, // eslint-disable-line camelcase
		require_last_push_approval: false, // eslint-disable-line camelcase
		required_approving_review_count: 1, // eslint-disable-line camelcase
		dismissal_restrictions: actors, // eslint-disable-line camelcase
		bypass_pull_request_allowances: actors, // eslint-disable-line camelcase
	}, 'reviews, keeping who can dismiss and bypass them');
	t.equal(body.restrictions, actors, 'and who can push');
	t.equal(body.lock_branch, true, 'and every other setting');

	const bare = putBody(settings({ reviews: true }));
	t.deepEqual(JSON.parse(JSON.stringify(bare.required_pull_request_reviews)), {
		dismiss_stale_reviews: false, // eslint-disable-line camelcase
		require_code_owner_reviews: false, // eslint-disable-line camelcase
		require_last_push_approval: false, // eslint-disable-line camelcase
	}, 'a count, or who can dismiss and bypass reviews, that it doesn’t have isn’t sent');

	t.end();
});
