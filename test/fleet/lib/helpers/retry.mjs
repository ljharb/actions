import { mock } from 'node:test';
import { setImmediate as immediately } from 'timers/promises';

import nock from 'nock';

import { requestDefaults } from './github.mjs';

/** @import { Test } from 'tape' */

/**
 * Mocks `api.github.com` for one test, with the retrying every other test turns off (see `./github.mjs`) turned back on, and its waits between attempts made instant; returns what was logged meanwhile.
 * @type {(t: Test) => { scope: nock.Scope, logged: unknown[][] }}
 */
export function setup(t) {
	nock.disableNetConnect();
	const { retries } = requestDefaults;
	delete requestDefaults.retries;
	/** @type {unknown[][]} */
	const logged = [];
	/** @satisfies {(keyof Console)[]} */
	const methods = [
		'debug',
		'info',
		'log',
		'warn',
		'error',
	];
	const originals = methods.map((method) => console[method]);
	methods.forEach((method) => {
		console[method] = (...args) => {
			logged.push(args);
		};
	});
	t.teardown(() => {
		methods.forEach((method, i) => {
			console[method] = originals[i];
		});
		Object.assign(requestDefaults, { retries });
		nock.cleanAll();
		nock.enableNetConnect();
	});
	return { scope: nock('https://api.github.com'), logged };
}

/**
 * Settles `promise`, skipping over every wait the retrying makes (it waits a second, then four, then nine, between attempts) rather than waiting.
 * @type {<T>(promise: Promise<T>) => Promise<PromiseSettledResult<T>>}
 */
export async function instantly(promise) {
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		let settled = false;
		const result = Promise.allSettled([promise]).then(([outcome]) => {
			settled = true;
			return outcome;
		});
		/** @type {() => Promise<void>} */
		const advance = async () => {
			if (!settled) {
				await immediately();
				mock.timers.tick(10e3);
				await advance();
			}
		};
		await advance();
		return await result;
	} finally {
		mock.timers.reset();
	}
}

/** @type {(outcome: PromiseSettledResult<unknown>) => unknown} */
export function statusOf(outcome) {
	return outcome.status === 'rejected' && outcome.reason && typeof outcome.reason === 'object' && 'status' in outcome.reason ? outcome.reason.status : null;
}
