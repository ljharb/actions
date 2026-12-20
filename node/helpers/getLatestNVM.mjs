import https from 'https';

const url = 'https://github.com/nvm-sh/nvm/releases/latest';

/** @type {() => Promise<string>} */
export default async function getLatestNVM() {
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
