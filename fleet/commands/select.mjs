/** @import { RepoState } from '../lib/app.mjs' */
/** @import { Filters } from './syntax.mjs' */

/**
 * Whether `state` is in the repositories and accounts the filters name (any, when they name none).
 * @type {(state: RepoState, filters: Pick<Filters, 'repositories' | 'accounts'>) => boolean}
 */
export function inScope(state, { repositories, accounts }) {
	return (repositories.size === 0 || repositories.has(state.repository.toLowerCase()))
		&& (accounts.size === 0 || accounts.has(state.owner.toLowerCase()));
}

/**
 * Which of a repository's kinds of discrepancy (`kinds`, `null` when it has none) the filters keep, of those `isKind` says are a report's (`undefined` limits nothing); `null` when the repository isn't kept at all.
 * A repository with no matching discrepancies is only kept when it's named, so that `/fix owner/name` always says what happened to it.
 * A private repository is kept exactly like a public one; what's output about it is limited elsewhere.
 * @template {string} K
 * @param {RepoState} state
 * @param {readonly K[] | null} kinds
 * @param {Filters} filters
 * @param {(category: string) => category is K} isKind
 * @returns {Set<K> | undefined | null}
 */
// eslint-disable-next-line max-params
export function selectKinds(state, kinds, filters, isKind) {
	if (!inScope(state, filters)) {
		return null;
	}
	/** @type {Set<K>} */
	const wanted = new Set();
	filters.categories.forEach((category) => {
		if (isKind(category)) {
			wanted.add(category);
		}
	});
	const named = filters.repositories.size > 0;
	if (wanted.size === 0) {
		return kinds || named ? undefined : null;
	}
	return (kinds ?? []).some((kind) => wanted.has(kind)) || named ? wanted : null;
}
