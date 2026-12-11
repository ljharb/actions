import test from 'tape';

import { mergeConfig, parseConfig } from '../../../fleet/lib/config.mjs';

/** @import { Config } from '../../../fleet/lib/config.mjs' */

const file = '`some/file.json`';

test('parseConfig: no config file', (t) => {
	[undefined, null].forEach((text) => {
		const { config, error } = parseConfig(text, file);
		t.equal(error, null, `${text}: no error`);
		t.deepEqual(config, {}, `${text}: sets nothing`);
	});

	t.end();
});

test('parseConfig: invalid JSON', (t) => {
	const { config, error } = parseConfig('{ nope', file);
	t.equal(error, '`some/file.json` is not valid JSON', 'reports that the file is not valid JSON, labeled with the file');
	t.deepEqual(config, {}, 'sets nothing');

	t.end();
});

test('parseConfig: invalid JSON does not leak the file’s contents', (t) => {
	const secret = 'ghp_SuperSecretToken0123456789abcdef';
	[
		`{ "token": "${secret}" `,
		`{ "token": ${secret} }`,
		`${secret}`,
		`{ "workflows": true, "${secret}" }`,
	].forEach((text) => {
		const { config, error } = parseConfig(text, file);
		t.equal(error, '`some/file.json` is not valid JSON', `${JSON.stringify(text)}: only the label, and no parse details`);
		t.notOk(String(error).includes('SuperSecret'), `${JSON.stringify(text)}: no part of the secret`);
		t.notOk(String(error).includes('token'), `${JSON.stringify(text)}: no other part of the file`);
		t.deepEqual(config, {}, `${JSON.stringify(text)}: sets nothing`);
	});

	t.end();
});

test('parseConfig: a non-Error thrown while parsing', (t) => {
	const { parse } = JSON;
	JSON.parse = () => {
		throw 'not an error'; // eslint-disable-line no-throw-literal
	};
	try {
		const { error } = parseConfig('{}', file);
		t.equal(error, '`some/file.json` is not valid JSON', 'the thrown value is not included');
	} finally {
		JSON.parse = parse;
	}

	t.end();
});

test('parseConfig: not an object', (t) => {
	['null', '[]', '1', '"str"', 'true'].forEach((text) => {
		const { config, error } = parseConfig(text, file);
		t.equal(error, '`some/file.json` must contain a JSON object', `${text}: rejected`);
		t.deepEqual(config, {}, `${text}: sets nothing`);
	});

	t.end();
});

test('parseConfig: file labels', (t) => {
	t.equal(parseConfig('{', 'first').error, 'first is not valid JSON', 'invalid JSON uses the label');
	t.equal(parseConfig('[]', 'second').error, 'second must contain a JSON object', 'a non-object uses the label');
	t.match(String(parseConfig('{ "workflows": 1 }', 'third').error), /^third: `workflows` must be /, 'an invalid key uses the label');

	t.end();
});

test('parseConfig: empty object', (t) => {
	const { config, error } = parseConfig('{}', file);
	t.equal(error, null, 'no error');
	t.deepEqual(config, {}, 'sets nothing');
	t.notOk('workflows' in config, 'leaves `workflows` unset, so it can be merged');

	t.end();
});

test('parseConfig: workflows opt-out', (t) => {
	const { config, error } = parseConfig('{ "workflows": false }', file);
	t.equal(error, null, 'no error');
	t.equal(config.workflows, false, '`false` opts out');

	t.end();
});

test('parseConfig: workflows opt-in with `true`', (t) => {
	const { config, error } = parseConfig('{ "workflows": true }', file);
	t.equal(error, null, 'no error');
	t.ok('workflows' in config, 'sets `workflows`');
	t.deepEqual(config.workflows, {}, '`true` is the same as `{}`');

	const other = parseConfig('{ "workflows": true }', file).config;
	t.notEqual(other.workflows, config.workflows, 'each call gets its own object');

	t.end();
});

test('parseConfig: workflow overrides', (t) => {
	const { config, error } = parseConfig(JSON.stringify({
		workflows: {
			'node-twenties.yml': true,
			'rebase.yml': false,
			'foo_bar.baz-1.yaml': true,
		},
		unknown: 'ignored',
	}), file);
	t.equal(error, null, 'no error');
	t.deepEqual(Object.keys(config), ['workflows'], 'only the keys the file sets; unknown keys are ignored');
	t.ok(config.workflows, 'workflows is an object');
	if (config.workflows) {
		t.equal(Object.getPrototypeOf(config.workflows), null, 'has a null prototype, so names like `constructor` can’t collide');
		t.deepEqual(
			{ ...config.workflows },
			{
				'node-twenties.yml': true,
				'rebase.yml': false,
				'foo_bar.baz-1.yaml': true,
			},
			'keeps every override',
		);
	}

	const proto = parseConfig('{ "workflows": { "__proto__.yml": true } }', file);
	t.equal(proto.error, null, 'a dotted name is fine');

	t.end();
});

test('parseConfig: invalid workflows', (t) => {
	const message = '`some/file.json`: `workflows` must be a boolean, or an object mapping workflow file names (`*.yml` or `*.yaml`) to booleans';
	const cases = [
		['null', null],
		['number', 1],
		['array', ['rebase.yml']],
		['string', 'rebase.yml'],
		['non-boolean value', { 'rebase.yml': 'yes' }],
		['non-workflow file name', { 'README.md': true }],
		['path', { 'sub/rebase.yml': true }],
	];
	cases.forEach(([label, workflows]) => {
		const { config, error } = parseConfig(JSON.stringify({ workflows }), file);
		t.equal(error, message, `${label}: rejected`);
		t.deepEqual(config, {}, `${label}: leaves \`workflows\` unset`);
	});

	t.end();
});

test('parseConfig: results are not shared mutably', (t) => {
	const a = parseConfig('{}', file).config;
	const b = parseConfig('{ "workflows": { "rebase.yml": false } }', file).config;
	t.notEqual(a, b, 'each call gets its own config object');
	a.workflows = false;
	t.deepEqual(parseConfig('{}', file).config, {}, 'mutating a result does not leak into later results');
	t.deepEqual(parseConfig(null, file).config, {}, 'nor into the no-file result');

	t.end();
});

/** @type {(workflows: Config['workflows'] | undefined) => Partial<Config>} */
function partial(workflows) {
	return workflows === undefined ? {} : { workflows };
}

/** @type {(workflows: Config['workflows']) => false | Record<string, boolean>} */
function plain(workflows) {
	return workflows && { ...workflows };
}

test('mergeConfig: precedence', (t) => {
	const accountObject = { 'rebase.yml': false, 'node.yml': true };
	const ownObject = { 'rebase.yml': true, 'node-twenties.yml': true };
	/** @type {[string, Config['workflows'] | undefined, Config['workflows'] | undefined, false | Record<string, boolean>][]} */
	const cases = [
		['neither set: the built-in default', undefined, undefined, {}],
		['own unset, account `false`: the account’s `false`', false, undefined, false],
		['own unset, account object: the account’s object', accountObject, undefined, accountObject],
		['own `false`, account unset: `false`', undefined, false, false],
		['own `false`, account `false`: `false`', false, false, false],
		['own `false`, account object: `false` wins', accountObject, false, false],
		['own object, account unset: the own object', undefined, ownObject, ownObject],
		['own object, account `false`: the own object', false, ownObject, ownObject],
		['own `{}` (or `true`), account `false`: opted back in, with the defaults', false, {}, {}],
		[
			'both objects: merged, own entries winning',
			accountObject,
			ownObject,
			{ 'rebase.yml': true, 'node.yml': true, 'node-twenties.yml': true },
		],
		['own `{}` (or `true`), account object: the account’s entries', accountObject, {}, accountObject],
	];
	cases.forEach(([label, account, own, expected]) => {
		const merged = mergeConfig(partial(account), partial(own));
		t.ok(Object.hasOwn(merged, 'workflows'), `${label}: \`workflows\` is set`);
		t.deepEqual(plain(merged.workflows), expected, label);
	});

	t.end();
});

test('mergeConfig: with parsed configs', (t) => {
	const account = parseConfig('{ "workflows": { "rebase.yml": false, "node.yml": true } }', 'account').config;
	t.deepEqual(
		plain(mergeConfig(account, parseConfig('{ "workflows": true }', 'own').config).workflows),
		{ 'rebase.yml': false, 'node.yml': true },
		'`true` opts in, keeping the account’s entries',
	);
	t.deepEqual(
		plain(mergeConfig(account, parseConfig('{ "workflows": { "node.yml": false } }', 'own').config).workflows),
		{ 'rebase.yml': false, 'node.yml': false },
		'an own entry overrides the account’s',
	);
	t.equal(mergeConfig(account, parseConfig('{ "workflows": false }', 'own').config).workflows, false, 'an own `false` opts out');
	t.deepEqual(
		plain(mergeConfig(account, parseConfig('{ "workflows": 1 }', 'own').config).workflows),
		{ 'rebase.yml': false, 'node.yml': true },
		'an invalid own key falls back to the account’s',
	);
	t.equal(
		mergeConfig(parseConfig('{ "workflows": false }', 'account').config, parseConfig('{}', 'own').config).workflows,
		false,
		'an account’s `false` applies to a repository that doesn’t set `workflows`',
	);

	t.end();
});

test('mergeConfig: fresh, null-prototype results, with no shared mutation', (t) => {
	const account = { workflows: { 'rebase.yml': false } };
	const own = { workflows: { 'node.yml': true } };
	const merged = mergeConfig(account, own);
	t.ok(merged.workflows, 'an object');
	if (merged.workflows) {
		t.equal(Object.getPrototypeOf(merged.workflows), null, 'has a null prototype');
		t.notEqual(merged.workflows, account.workflows, 'is not the account’s object');
		t.notEqual(merged.workflows, own.workflows, 'is not the own object');
		merged.workflows['extra.yml'] = true;
	}
	t.deepEqual(account, { workflows: { 'rebase.yml': false } }, 'the account’s config is untouched');
	t.deepEqual(own, { workflows: { 'node.yml': true } }, 'the own config is untouched');

	/** @type {[string, Partial<Config>, Partial<Config>][]} */
	const cases = [
		['neither set', {}, {}],
		['only the account set', account, {}],
		['only own set', {}, own],
	];
	cases.forEach(([label, a, o]) => {
		const result = mergeConfig(a, o);
		t.ok(result.workflows && Object.getPrototypeOf(result.workflows) === null, `${label}: a null-prototype object`);
		t.notEqual(result.workflows, a.workflows, `${label}: not the account’s object`);
		t.notEqual(result.workflows, o.workflows, `${label}: not the own object`);
	});

	const first = mergeConfig({}, {});
	if (first.workflows) {
		first.workflows['leak.yml'] = true;
	}
	const second = mergeConfig({}, {});
	t.notEqual(second.workflows, first.workflows, 'each call gets its own object');
	t.deepEqual(plain(second.workflows), {}, 'mutating a result does not leak into the built-in default');

	const objects = mergeConfig(account, own);
	t.deepEqual(plain(objects.workflows), { 'rebase.yml': false, 'node.yml': true }, 'a mutated earlier result does not affect a later merge');

	t.end();
});

/** @type {(keep: Config['keep'] | undefined) => Record<string, string[]> | undefined} */
function plainKeep(keep) {
	return keep && { ...keep };
}

test('parseConfig: `keep`', (t) => {
	const { config, error } = parseConfig('{ "keep": { "node-pretest.yml": ["skip-engines"], "node-aught.yml": ["skip-ls-check", "after_install"] } }', file);
	t.equal(error, null, 'no error');
	t.deepEqual(plainKeep(config.keep), { 'node-pretest.yml': ['skip-engines'], 'node-aught.yml': ['skip-ls-check', 'after_install'] }, 'the inputs to keep, by workflow file');
	t.equal(Object.getPrototypeOf(config.keep), null, 'with a null prototype');
	t.deepEqual(plainKeep(parseConfig('{ "keep": {} }', file).config.keep), {}, 'an empty object keeps nothing');

	[
		['not an object', '["skip-engines"]'],
		['`null`', 'null'],
		['a file name that isn’t a workflow’s', '{ "pretest": ["skip-engines"] }'],
		['inputs that aren’t an array', '{ "node-pretest.yml": "skip-engines" }'],
		['an input that isn’t a string', '{ "node-pretest.yml": [true] }'],
		['an input that isn’t a name', '{ "node-pretest.yml": ["skip engines"] }'],
	].forEach(([label, keep]) => {
		const parsed = parseConfig(`{ "keep": ${keep} }`, file);
		t.equal(parsed.error, '`some/file.json`: `keep` must be an object mapping workflow file names (`*.yml` or `*.yaml`) to arrays of input names', `${label}: an error`);
		t.notOk('keep' in parsed.config, `${label}: sets nothing`);
	});

	const account = parseConfig('{ "keep": { "node-pretest.yml": ["skip-engines"] }, "workflows": false }', file, { account: true });
	t.equal(account.error, '`some/file.json`: `keep` only applies to one repository, so it can only be set in its own `.github/ljharb-actions.json`', 'an account’s defaults can’t set it');
	t.deepEqual(account.config, { workflows: false }, 'but its other keys still apply');

	const raw = { keep: { 'node-pretest.yml': ['skip-engines'] } };
	const parsed = parseConfig(JSON.stringify(raw), file).config;
	parsed.keep?.['node-pretest.yml'].push('y');
	t.deepEqual(parseConfig(JSON.stringify(raw), file).config.keep?.['node-pretest.yml'], ['skip-engines'], 'each parse has its own arrays');
	t.end();
});

test('parseConfig: `keep` can only name inputs that the reusable workflow the file’s template calls declares', (t) => {
	const one = parseConfig('{ "keep": { "node-pretest.yml": ["skip-engines", "nope"], "node.yml": ["range"] } }', file);
	t.equal(one.error, '`some/file.json`: `keep`’s `node-pretest.yml` names `nope`, which `pretest.yml` doesn’t declare as an input', 'an undeclared input is an error, naming it');
	t.deepEqual(plainKeep(one.config.keep), { 'node-pretest.yml': ['skip-engines'], 'node.yml': ['range'] }, 'which is never kept, but everything else still is');

	const several = parseConfig('{ "keep": { "node-pretest.yml": ["range", "nope"] } }', file);
	t.equal(several.error, '`some/file.json`: `keep`’s `node-pretest.yml` names `range`, `nope`, which `pretest.yml` doesn’t declare as inputs', 'as are several, naming each');
	t.deepEqual(plainKeep(several.config.keep), { 'node-pretest.yml': [] }, 'keeping none of them');

	const untemplated = parseConfig('{ "keep": { "custom.yml": ["skip-engines"], "rebase.yml": ["x"], "node-pretest.yml": ["skip-pack"] } }', file);
	t.equal(untemplated.error, '`some/file.json`: `keep` names `custom.yml`, but `/fix` never writes a file of that name that calls one of this repo’s reusable workflows, so it has no inputs to keep; `keep`’s `rebase.yml` names `x`, which `rebase.yml` doesn’t declare as an input', 'a file with no template is an error too, as is one whose template’s workflow declares no inputs');
	t.deepEqual(plainKeep(untemplated.config.keep), { 'rebase.yml': [], 'node-pretest.yml': ['skip-pack'] }, 'neither kept');
	t.end();
});

test('mergeConfig: `keep` is only ever a repository’s own', (t) => {
	t.deepEqual(plainKeep(mergeConfig({}, {}).keep), {}, 'neither set: nothing kept');
	const own = parseConfig('{ "keep": { "node-pretest.yml": ["skip-engines"] } }', 'own').config;
	const merged = mergeConfig({ keep: { 'node.yml': ['os'] } }, own);
	t.deepEqual(plainKeep(merged.keep), { 'node-pretest.yml': ['skip-engines'] }, 'the repository’s own, never an account’s');
	t.equal(Object.getPrototypeOf(merged.keep), null, 'a null-prototype object');
	t.notEqual(merged.keep, own.keep, 'not the repository’s object');
	t.end();
});

test('parseConfig: `readme`', (t) => {
	[true, false].forEach((readme) => {
		const { config, error } = parseConfig(JSON.stringify({ readme }), file);
		t.equal(error, null, `\`${readme}\`: no error`);
		t.deepEqual(config, { readme }, `\`${readme}\`: sets only \`readme\`, to \`${readme}\``);
	});
	t.notOk('readme' in parseConfig('{}', file).config, 'left unset when the file doesn’t set it, so it can be merged');

	[
		['`null`', 'null'],
		['a number', '0'],
		['a string', '"false"'],
		['an array', '[]'],
		['an object', '{}'],
	].forEach(([label, readme]) => {
		const parsed = parseConfig(`{ "readme": ${readme}, "workflows": false }`, file);
		t.equal(parsed.error, '`some/file.json`: `readme` must be a boolean', `${label}: an error`);
		t.deepEqual(parsed.config, { workflows: false }, `${label}: leaves \`readme\` unset, but the other keys still apply`);
	});

	const both = parseConfig('{ "readme": 1, "workflows": 1 }', file);
	t.equal(both.error, '`some/file.json`: `workflows` must be a boolean, or an object mapping workflow file names (`*.yml` or `*.yaml`) to booleans; `readme` must be a boolean', 'an invalid `readme` is reported alongside the other keys’ errors');
	t.deepEqual(both.config, {}, 'setting neither');

	[true, false].forEach((readme) => {
		const account = parseConfig(JSON.stringify({ readme }), file, { account: true });
		t.equal(account.error, null, `an account’s \`${readme}\`: no error, since it can be a default`);
		t.deepEqual(account.config, { readme }, `an account’s \`${readme}\`: sets \`readme\``);
	});
	t.equal(parseConfig('{ "readme": "no" }', file, { account: true }).error, '`some/file.json`: `readme` must be a boolean', 'an account’s invalid `readme` is an error too');

	t.end();
});

test('mergeConfig: `readme`', (t) => {
	/** @type {[string, boolean | undefined, boolean | undefined, boolean][]} */
	const cases = [
		['neither set: checked', undefined, undefined, true],
		['own unset, account `false`: the account’s opt-out', false, undefined, false],
		['own unset, account `true`: checked', true, undefined, true],
		['own `false`, account unset: opted out', undefined, false, false],
		['own `false`, account `true`: the repository’s own opt-out wins', true, false, false],
		['own `true`, account `false`: the repository’s own opt-in wins', false, true, true],
		['own `true`, account unset: checked', undefined, true, true],
		['own `false`, account `false`: opted out', false, false, false],
	];
	cases.forEach(([label, account, own, expected]) => {
		const merged = mergeConfig(account === undefined ? {} : { readme: account }, own === undefined ? {} : { readme: own });
		t.equal(merged.readme, expected, label);
	});

	t.equal(
		mergeConfig(parseConfig('{ "readme": false }', 'account', { account: true }).config, parseConfig('{ "readme": 1 }', 'own').config).readme,
		false,
		'an invalid own `readme` falls back to the account’s',
	);
	t.equal(
		mergeConfig(parseConfig('{ "readme": false }', 'account', { account: true }).config, parseConfig('{ "workflows": true }', 'own').config).readme,
		false,
		'an account’s `false` applies to a repository that sets only other keys',
	);
	const optedOut = mergeConfig({}, { readme: false, workflows: { 'rebase.yml': false } });
	t.deepEqual(plain(optedOut.workflows), { 'rebase.yml': false }, 'opting out of the README check leaves `workflows` alone');
	t.equal(mergeConfig({}, { workflows: false }).readme, true, 'and opting out of workflows leaves the README checked');

	t.end();
});

test('parseConfig: `protection`', (t) => {
	t.deepEqual(parseConfig('{ "protection": false }', file), { config: { protection: false }, error: null }, '`false` opts out');
	t.deepEqual(parseConfig('{ "protection": true }', file), { config: { protection: {} }, error: null }, '`true` pins nothing');
	t.deepEqual(parseConfig('{ "protection": true }', file, { account: true }), { config: { protection: {} }, error: null }, 'in an account’s defaults too');

	const pins = '{ "protection": { "protected": true, "enforce_admins": false, "required_approving_review_count": 2 } }';
	t.deepEqual(
		parseConfig(pins, file, { account: true }),
		{
			config: {
				protection: {
					protected: true,
					enforce_admins: false, // eslint-disable-line camelcase
					required_approving_review_count: 2, // eslint-disable-line camelcase
				},
			},
			error: null,
		},
		'an account’s defaults can pin settings',
	);
	t.deepEqual(
		parseConfig(pins, file),
		{ config: {}, error: `${file}: \`protection\` can only pin settings in the account’s defaults (\`ljharb-actions.json\` in its \`.github\` repository), so that all of its repositories are checked against the same ones; a repository’s own file can only set it to \`true\` or \`false\`` },
		'a repository’s own file can’t',
	);

	[
		['"yes"', '`protection` must be a boolean, or, in an account’s defaults, an object of the settings it pins'],
		['null', '`protection` must be a boolean, or, in an account’s defaults, an object of the settings it pins'],
		['[]', '`protection` must be a boolean, or, in an account’s defaults, an object of the settings it pins'],
		['{ "protected": false }', '`protection.protected` can only be `true`: the branch protection drift report never removes protection'],
		['{ "enforce_admins": 1 }', '`protection.enforce_admins` must be a boolean'],
		['{ "required_approving_review_count": 7 }', '`protection.required_approving_review_count` must be a whole number from 0 to 6'],
		['{ "required_approving_review_count": -1 }', '`protection.required_approving_review_count` must be a whole number from 0 to 6'],
		['{ "required_approving_review_count": 1.5 }', '`protection.required_approving_review_count` must be a whole number from 0 to 6'],
		['{ "required_approving_review_count": true }', '`protection.required_approving_review_count` must be a whole number from 0 to 6'],
	].forEach(([value, message]) => {
		t.deepEqual(parseConfig(`{ "protection": ${value} }`, file, { account: true }), { config: {}, error: `${file}: ${message}` }, `\`${value}\`: is an error, and pins nothing`);
	});

	t.deepEqual(
		parseConfig('{ "protection": { "frob": true, "lock_branch": true } }', file, { account: true }),
		{ config: { protection: { lock_branch: true } }, error: null }, // eslint-disable-line camelcase
		'an unknown key is ignored, so a newer one isn’t an error, and the settings it does know are still pinned',
	);
	t.deepEqual(
		parseConfig('{ "protection": { "frob": "anything" } }', file, { account: true }),
		{ config: { protection: {} }, error: null },
		'whatever its value',
	);
	t.deepEqual(
		parseConfig('{ "protection": { "frob": true } }', file),
		{ config: {}, error: `${file}: \`protection\` can only pin settings in the account’s defaults (\`ljharb-actions.json\` in its \`.github\` repository), so that all of its repositories are checked against the same ones; a repository’s own file can only set it to \`true\` or \`false\`` },
		'but an object in a repository’s own file is still an error',
	);

	t.end();
});

test('mergeConfig: `protection`', (t) => {
	const pins = { enforce_admins: true }; // eslint-disable-line camelcase
	t.notOk('protection' in mergeConfig({}, {}), 'neither set: checked, with nothing pinned');
	t.equal(mergeConfig({ protection: pins }, {}).protection, pins, 'an account’s pins apply');
	t.equal(mergeConfig({ protection: pins }, { protection: {} }).protection, pins, 'even when the repository’s own file sets it to `true`');
	t.equal(mergeConfig({ protection: pins }, { protection: false }).protection, false, 'unless it opts out');
	t.equal(mergeConfig({ protection: false }, {}).protection, false, 'an account’s opt-out applies');
	t.notOk('protection' in mergeConfig({ protection: false }, { protection: {} }), 'unless the repository’s own file opts back in');
	t.end();
});

test('parseConfig: `protection.notMaintainers`', (t) => {
	t.deepEqual(
		parseConfig('{ "protection": { "notMaintainers": ["EsShimOwner", "backup-account"], "enforce_admins": true } }', file, { account: true }),
		{
			config: {
				protection: { enforce_admins: true }, // eslint-disable-line camelcase
				notMaintainers: ['EsShimOwner', 'backup-account'],
			},
			error: null,
		},
		'an account’s defaults can list who isn’t a maintainer of their own, apart from what they pin, as written',
	);
	t.deepEqual(
		parseConfig('{ "protection": { "notMaintainers": [] } }', file, { account: true }),
		{ config: { protection: {}, notMaintainers: [] }, error: null },
		'even nobody, which pins nothing',
	);

	[
		'"esshimowner"',
		'null',
		'{}',
		'[1]',
		'["-leading"]',
		'["two--hyphens"]',
		'["has space"]',
		`["${'a'.repeat(40)}"]`,
	].forEach((value) => {
		t.deepEqual(
			parseConfig(`{ "protection": { "notMaintainers": ${value}, "enforce_admins": true } }`, file, { account: true }),
			{ config: {}, error: `${file}: \`protection.notMaintainers\` must be an array of GitHub logins` },
			`\`${value}\`: is an error, and neither excludes anyone nor pins anything`,
		);
	});
	t.deepEqual(
		parseConfig('{ "protection": { "notMaintainers": "x", "lock_branch": 1, "frob": true } }', file, { account: true }).error,
		`${file}: \`protection.lock_branch\` must be a boolean; \`protection.notMaintainers\` must be an array of GitHub logins`,
		'with every other error too, but none for an unknown key',
	);

	t.deepEqual(
		parseConfig('{ "protection": { "notMaintainers": ["esshimowner"] } }', file),
		{ config: {}, error: `${file}: \`protection\` can only pin settings, or list \`notMaintainers\`, in the account’s defaults (\`ljharb-actions.json\` in its \`.github\` repository), so that all of its repositories are checked the same way; a repository’s own file can only set it to \`true\` or \`false\`` },
		'a repository’s own file can’t list them',
	);

	t.end();
});

test('mergeConfig: `notMaintainers`', (t) => {
	const notMaintainers = ['esshimowner'];
	t.notOk('notMaintainers' in mergeConfig({}, {}), 'unset when the account’s defaults don’t set it');
	t.notOk('notMaintainers' in mergeConfig({}, { notMaintainers }), 'which are the only ones that can');
	t.equal(mergeConfig({ notMaintainers }, {}).notMaintainers, notMaintainers, 'an account’s apply');
	t.equal(mergeConfig({ notMaintainers, protection: {} }, { protection: {} }).notMaintainers, notMaintainers, 'even when the repository’s own file sets `protection` to `true`');
	t.end();
});

test('parseConfig: `sync`', (t) => {
	[true, false].forEach((sync) => {
		t.deepEqual(parseConfig(JSON.stringify({ sync }), file), { config: { sync }, error: null }, `\`${sync}\`: sets only \`sync\``);
		t.deepEqual(parseConfig(JSON.stringify({ sync }), file, { account: true }), { config: { sync }, error: null }, `an account’s \`${sync}\`: sets it too, since it can be a default`);
	});
	t.notOk('sync' in parseConfig('{}', file).config, 'left unset when the file doesn’t set it, so it can be merged');

	[
		['a string', '"no"'],
		['null', 'null'],
		['a number', '0'],
		['an object', '{}'],
	].forEach(([label, sync]) => {
		t.deepEqual(
			parseConfig(`{ "sync": ${sync}, "readme": false }`, file),
			{ config: { readme: false }, error: '`some/file.json`: `sync` must be a boolean' },
			`${label}: an error, leaving \`sync\` unset, while the other keys still apply`,
		);
	});
	t.equal(parseConfig('{ "readme": 1, "sync": 1 }', file).error, '`some/file.json`: `readme` must be a boolean; `sync` must be a boolean', 'reported alongside the other keys’ errors');

	t.end();
});

test('mergeConfig: `sync`', (t) => {
	t.notOk('sync' in mergeConfig({}, {}), 'neither set: unset, so synced');
	t.equal(mergeConfig({ sync: false }, {}).sync, false, 'an account’s opt-out applies');
	t.equal(mergeConfig({ sync: false }, { sync: true }).sync, true, 'unless the repository’s own file opts back in');
	t.equal(mergeConfig({}, { sync: false }).sync, false, 'a repository’s own opt-out applies');
	t.equal(mergeConfig({ sync: true }, { sync: false }).sync, false, 'even when its account opts in');
	t.end();
});
