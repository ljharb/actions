import https from 'https';

import withRetries from './withRetries.mjs';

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

/** @type {(options?: { retries?: number, backoff?: number, timeout?: number }) => Promise<string>} */
export default async function getLatestNVM({
	retries = 5,
	backoff = 1e3,
	timeout = 30e3,
} = {}) {
	return withRetries(() => requestLatest(timeout), { retries, backoff });
}
