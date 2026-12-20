import fs from 'fs';
import https from 'https';
import { pipeline } from 'stream/promises';

import withRetries from './withRetries.mjs';

/** @type {(url: string, dest: fs.PathLike, timeout: number) => Promise<void>} */
function download(url, dest, timeout) {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { timeout }, (res) => {
			if (res.statusCode === 200) {
				pipeline(res, fs.createWriteStream(dest)).then(resolve, reject);
			} else {
				res.resume();
				reject(new Error(`expected a 200 from ${url}; got status ${res.statusCode}`));
			}
		});
		req.on('timeout', () => {
			reject(new Error(`no response from ${url} within ${timeout}ms`));
			req.destroy();
		});
		req.on('error', reject);
	});
}

/** @type {(url: string, dest: fs.PathLike, options?: { retries?: number, backoff?: number, timeout?: number }) => Promise<void>} */
export default async function downloadFile(url, dest, {
	retries = 5,
	backoff = 1e3,
	timeout = 30e3,
} = {}) {
	return withRetries(() => download(url, dest, timeout), { retries, backoff });
}
