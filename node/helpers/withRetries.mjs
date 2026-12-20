import { setTimeout as delay } from 'timers/promises';

/**
 * @template T
 * @param {() => Promise<T>} request
 * @param {{ retries: number, backoff: number }} options
 * @param {number} [attempt]
 * @returns {Promise<T>}
 */
export default async function withRetries(request, options, attempt = 0) {
	try {
		return await request();
	} catch (e) {
		if (attempt >= options.retries) {
			throw e;
		}
		const ms = options.backoff * (2 ** attempt);
		console.warn(`retrying in ${ms}ms after: ${e}`);
		await delay(ms);
		return withRetries(request, options, attempt + 1);
	}
}
