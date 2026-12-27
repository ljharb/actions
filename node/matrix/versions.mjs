import semver from 'semver';
import getJSON from 'get-json';

import withRetries from '../helpers/withRetries.mjs';

/** @typedef {`${number}.${number}.${number}`} BareVersion */
/** @typedef {`v${BareVersion}`} Version */
/** @typedef {`${number}.${number}`} BareMajMin */
/** @typedef {`v${BareMajMin}`} MajMin */
/** @typedef {`${number}`} BareMaj */
/** @typedef {`v${BareMaj}`} Maj */
/** @typedef {`${BareVersion}-alpha.${number}.${number}`} BareAlphaMajMin */
/** @typedef {`${BareAlphaMajMin}.${number}`} BareAlphaVersion */
/** @typedef {BareVersion | BareMajMin | BareMaj} nvmVersionishBaseBare */
/** @typedef {Version | MajMin | Maj} nvmVersionishBaseV */
/** @typedef {nvmVersionishBaseV | nvmVersionishBaseBare | BareAlphaMajMin | BareAlphaVersion | `iojs-${nvmVersionishBaseV}`} nvmVersionish */
/** @typedef {'majors' | 'minors'} Type */
/** @typedef {{ requireds: nvmVersionish[], optionals: nvmVersionish[] }} ReqOptMap */
/** @typedef {{ version: Version, date: string, files: string[], npm: BareVersion, v8: `${BareVersion}.${number}`, uv: BareVersion, zlib: string, openssl: string, modules: `${number}`, lts: string | false, security: boolean }} IndexEntry */
/** @typedef {typeof categories[number]} Category */

// the version categories `nvm` selects versions from; see https://github.com/nvm-sh/nvm#version-categories
export const categories = /** @type {const} */ ([
	'alpha',
	'lts',
	'non-lts',
	'iojs',
]);

/** @type {Category[]} */
export const defaultOnly = [
	'lts',
	'non-lts',
	'iojs',
];

/** @type {(x: string) => x is Category} */
function isCategory(x) {
	return categories.some((c) => c === x);
}

// the categories to select versions from, from `NVM_ONLY` (by default, the environment's), as `nvm` reads it
/** @type {(value?: string) => Category[]} */
export function getOnly(value = process.env.NVM_ONLY) {
	if (!value) {
		return defaultOnly;
	}
	const only = value.split(',');
	if (!only.every(isCategory)) {
		throw new TypeError(`Invalid \`$NVM_ONLY\` value "${value}": it must be a comma-separated list of any of: ${categories.join(', ')}`);
	}
	// like `nvm`, ignore repeated categories
	return Array.from(new Set(only));
}

// an Alpha prerelease, like `v27.0.0-alpha.1.0.0`, or one of its minors, like `27.0.0-alpha.1.0`
/** @type {(x: string) => boolean} */
function isAlpha(x) {
	return x.includes('-alpha.');
}

// semver ranges only match prereleases, like Alphas, with `includePrerelease`
/** @type {(x: string) => semver.RangeOptions | undefined} */
function prereleaseOptions(x) {
	return isAlpha(x) ? { includePrerelease: true } : undefined;
}

/** @type {(v: string, range: string) => boolean} */
function satisfies(v, range) {
	return semver.satisfies(v, range, prereleaseOptions(v));
}

/** @type {(x: string, range: string) => boolean} */
function subset(x, range) {
	return semver.subset(x, range, prereleaseOptions(x));
}

/** @type {Map<Version, Category>} */
const versionCategories = new Map();

/** @type {(type: 'nodejs' | 'iojs', entry: IndexEntry) => Category} */
function getCategory(type, { version, lts }) {
	if (type === 'iojs') {
		return 'iojs';
	}
	if (isAlpha(version)) {
		return 'alpha';
	}
	return lts ? 'lts' : 'non-lts';
}

/** @type {(type?: 'nodejs' | 'iojs') => Promise<Version[]>} */
async function getNodeVersions(type = 'nodejs') {
	const url = `https://raw.githubusercontent.com/ljharb/actions/${type}/index.json`; // `https://${type}.org/dist/index.json`;

	/** @type {() => Promise<IndexEntry[]>} */
	const fetchIndex = async () => {
		try {
			return await getJSON(url);
		} catch (e) {
			console.error(`Error fetching and parsing JSON from \`${url}\``);
			throw e;
		}
	};
	const index = await withRetries(fetchIndex, { retries: 5, backoff: 1e3 });
	console.log(`all versions of type ${type}`, index.map(({ version }) => version));
	index.forEach((entry) => {
		versionCategories.set(entry.version, getCategory(type, entry));
	});
	return index.map(({ version }) => version).filter((x) => x !== 'v22.5.0');
}

/** @type {Promise<Version[]> | undefined} */
let allVersionsPromise;

/** @type {() => Promise<Version[]>} */
export function allVersions() {
	allVersionsPromise ??= Promise.all([getNodeVersions(), getNodeVersions('iojs')])
		.then(([x, y]) => semver.sort(x.concat(y)).reverse());
	return allVersionsPromise;
}

// an Alpha's minor is that of its own `alpha.major.minor.patch` version, which `nvm` matches as a prefix
/** @type {(v: Version) => BareMajMin | BareAlphaMajMin} */
function majMin(v) {
	if (isAlpha(v)) {
		return /** @type {BareAlphaMajMin} */ (v.replace(/^v/, '').replace(/\.\d+$/, ''));
	}
	return `${semver.major(v)}.${semver.minor(v)}`;
}

/** @type {(versions: Version[]) => Map<BareMajMin | BareMaj, (BareMajMin | BareAlphaMajMin)[]>} */
function getMinorsByMajor(versions) {
	/** @type {ReturnType<typeof getMinorsByMajor>} */
	const minorsByMajor = new Map();
	versions.forEach((v) => {
		const minor = majMin(v);
		/** @type {BareMajMin | BareMaj} */
		const maj = semver.satisfies(v, '< 1') ? `${semver.major(v)}.${semver.minor(v)}` : `${semver.major(v)}`;
		minorsByMajor.set(maj, Array.from(new Set((minorsByMajor.get(maj) || []).concat(minor))));
	});
	return minorsByMajor;
}

export const presets = ['0.x', 'iojs'];

/** @type {(a: string, b: typeof a) => number} */
function comparator(a, b) {
	// @ts-expect-error coerce can return null, but won't here
	return semver.compare(semver.coerce(b, { includePrerelease: true }), semver.coerce(a, { includePrerelease: true }));
}

/** @type {(filter?: nvmVersionish[]) => ReqOptMap} */
function get0xReqs(filter) {
	/** @type {(x: string) => boolean} */
	const filterer = (x) => !filter || filter.some((f) => semver.satisfies(f, x));
	/** @type {BareMajMin[]} */
	const requiredCandidates = [
		'0.12',
		'0.10',
		'0.8',
	];
	/** @type {BareMajMin[]} */
	const optionalCandidates = [
		'0.11',
		'0.9',
		// '0.6',
		// '0.4',
	];
	return {
		requireds: requiredCandidates.filter(filterer),
		optionals: optionalCandidates.filter(filterer),
	};
}

const iojsRange = '^1 || ^2 || ^3';

const bareVersion = /^\d+\.\d+\.\d+$/;

const bareAlphaMajMin = /^\d+\.\d+\.\d+-alpha\.\d+\.\d+$/;

/** @type {(x: string) => x is BareVersion} */
function isBareVersion(x) {
	return bareVersion.test(x);
}

// `x`, as a full `major.minor.patch` version (or, for an Alpha's minor, a full Alpha version), when it can be one
/** @type {(x: nvmVersionish) => nvmVersionish} */
function fullVersion(x) {
	if (bareAlphaMajMin.test(x)) {
		return `${/** @type {BareAlphaMajMin} */ (x)}.0`;
	}
	const version = semver.coerce(x)?.version;
	return typeof version === 'string' && isBareVersion(version) ? version : x;
}

/** @type {(x: nvmVersionishBaseBare) => `iojs-${nvmVersionishBaseV}` | typeof x} */
function iojsMapper(x) {
	return semver.satisfies(x, iojsRange) ? `iojs-v${x}` : x;
}

/**
 * @param {string} reqRange
 * @param {string} optRange
 * @param {Type | ''} type
 * @param {boolean} isNotable
 * @param {boolean} fullSemver
 * @param {Category[]} [only] the version categories to select from
 */
// eslint-disable-next-line max-params
export async function getReqOpts(reqRange, optRange, type, isNotable, fullSemver, only = defaultOnly) {
	const versions = (await allVersions())
		.filter((v) => {
			const category = versionCategories.get(v);
			return typeof category === 'string' && only.includes(category);
		})
		.filter((v) => (reqRange && satisfies(v, reqRange)) || (optRange && satisfies(v, optRange)));
	const map = getMinorsByMajor(versions);
	const { requireds: req0x, optionals: opt0x } = get0xReqs(versions);
	const values = Array.from(map.values());

	/** @type {ReqOptMap['requireds']} */
	let requireds = [];
	/** @type {ReqOptMap['optionals']} */
	let optionals = [];

	if (type === 'majors') {
		if (reqRange) {
			requireds = map.entries()
				.filter(([x, [latest]]) => (subset(x, '>= 1') && subset(latest, reqRange)) || req0x.includes(x))
				.map(([x]) => x)
				.toArray();
		}
		if (optRange) {
			optionals = map.entries()
				.filter(([x, [latest]]) => (
					!requireds.includes(x)
					&& (
						opt0x.includes(x)
						|| subset(latest, optRange)
					)
				))
				.map(([x]) => x)
				.toArray();
		}
	} else if (isNotable) {
		return { requireds: values.flat().sort(comparator), optionals };
	} else if (reqRange && !optRange) {
		const reqs = values.flat();
		requireds = reqs.filter((x) => subset(x, '>= 1') || req0x.includes(x));
	} else {
		const latest = values.map(([v]) => v);
		if (reqRange) {
			requireds = latest.filter((x) => subset(x, '>= 1') || req0x.includes(x));
		}
		if (optRange) {
			const nonLatest = values.flatMap(([, ...vs]) => vs);
			optionals = [].concat(
				// @ts-expect-error TS sucks with concat
				latest.filter((x) => subset(x, '< 1') && opt0x.includes(x)),
				nonLatest.filter((x) => subset(x, '>= 1')),
			);
		}
	}
	requireds.sort(comparator);
	optionals.sort(comparator);
	if (fullSemver) {
		// a major with only Alphas has no `major.0.0`, so its first version is its earliest Alpha's minor
		/** @type {(x: nvmVersionish) => nvmVersionish} */
		const toFull = (x) => {
			const minors = map.get(/** @type {BareMajMin | BareMaj} */ (x)) ?? [];
			const [earliest] = minors.toReversed();
			return fullVersion(earliest && minors.every(isAlpha) ? earliest : x);
		};
		requireds = requireds.map(toFull);
		optionals = optionals.map(toFull);
	}

	// @ts-expect-error FIXME figure out how to untangle this type
	requireds = requireds.map(iojsMapper);
	// @ts-expect-error FIXME figure out how to untangle this type
	optionals = optionals.map(iojsMapper).filter((x) => !requireds.includes(x));

	return { requireds, optionals };
}

/** @type {(map: Awaited<ReturnType<typeof getReqOpts>>, opts: { type: Type | '', notable: string, only?: Category[] }) => Promise<typeof map>} */
export async function addNotable({ requireds: oldReqs, optionals: oldOpts }, {
	type,
	notable,
	only = defaultOnly,
}) {
	const { requireds: notableVersions } = await getReqOpts(notable, '', type, true, false, only);

	/** @type {Set<nvmVersionish>} */ // @ts-expect-error TS sucks with concat
	const requiredSet = new Set([].concat(notableVersions, oldReqs));

	const requireds = Array.from(requiredSet).sort(comparator);

	const optionals = oldOpts.filter((x) => !requiredSet.has(x));

	return { requireds, optionals };
}

/**
 * @param {'0.x' | 'iojs' | string} preset
 * @param {Type | ''} type @param {boolean} fullSemver
 * @param {Category[]} [only] the version categories to select from
 */
// eslint-disable-next-line max-params
export async function getPreset(preset, type, fullSemver, only = defaultOnly) {
	if (preset === '0.x') {
		if (type) {
			throw new TypeError('the `0.x` preset is incompatible with `type`');
		}
		// every 0.x version is `non-lts`
		return get0xReqs(only.includes('non-lts') ? undefined : []);
	}
	if (preset === 'iojs') {
		return getReqOpts(iojsRange, iojsRange, type, false, fullSemver, only);
	}
	return getReqOpts(preset, preset, type, false, fullSemver, only);
}
