import https from 'https';
import { setTimeout as delay } from 'timers/promises';

const url = 'https://github.com/nvm-sh/nvm/releases/latest';

/** @type {() => Promise<string>} */
function requestLatest() {
	return new Promise((resolve, reject) => {
		https.get(url, (res) => {
			res.resume();
			const { location } = res.headers;
			if (res.statusCode === 302 && typeof location === 'string') {
				resolve(location.split('/').slice(-1)[0]);
			} else {
				reject(new Error(`expected a redirect from ${url}; got status ${res.statusCode}`));
			}
		}).on('error', reject);
	});
}

/** @type {(attempt: number, retries: number, backoff: number) => Promise<string>} */
async function requestWithRetries(attempt, retries, backoff) {
	try {
		return await requestLatest();
	} catch (e) {
		if (attempt >= retries) {
			throw e;
		}
		const ms = backoff * (2 ** attempt);
		console.warn(`retrying in ${ms}ms after: ${e}`);
		await delay(ms);
		return requestWithRetries(attempt + 1, retries, backoff);
	}
}

/** @type {(options?: { retries?: number, backoff?: number }) => Promise<string>} */
export default async function getLatestNVM({ retries = 5, backoff = 1e3 } = {}) {
	return requestWithRetries(0, retries, backoff);
}
