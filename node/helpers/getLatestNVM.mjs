import https from 'https';
import { setTimeout as delay } from 'timers/promises';

const url = 'https://github.com/nvm-sh/nvm/releases/latest';

/** @type {(timeout: number) => Promise<string>} */
function requestLatest(timeout) {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { timeout }, (res) => {
			res.resume();
			const { location } = res.headers;
			if (res.statusCode === 302 && typeof location === 'string') {
				resolve(location.split('/').slice(-1)[0]);
			} else {
				reject(new Error(`expected a redirect from ${url}; got status ${res.statusCode}`));
			}
		});
		req.on('timeout', () => {
			reject(new Error(`no response from ${url} within ${timeout}ms`));
			req.destroy();
		});
		req.on('error', reject);
	});
}

/** @type {(attempt: number, options: { retries: number, backoff: number, timeout: number }) => Promise<string>} */
async function requestWithRetries(attempt, options) {
	try {
		return await requestLatest(options.timeout);
	} catch (e) {
		if (attempt >= options.retries) {
			throw e;
		}
		const ms = options.backoff * (2 ** attempt);
		console.warn(`retrying in ${ms}ms after: ${e}`);
		await delay(ms);
		return requestWithRetries(attempt + 1, options);
	}
}

/** @type {(options?: { retries?: number, backoff?: number, timeout?: number }) => Promise<string>} */
export default async function getLatestNVM({
	retries = 5,
	backoff = 1e3,
	timeout = 30e3,
} = {}) {
	return requestWithRetries(0, {
		retries,
		backoff,
		timeout,
	});
}
