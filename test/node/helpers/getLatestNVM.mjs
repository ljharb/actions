import nock from 'nock';
import test from 'tape';

import getLatestNVM from '../../../node/helpers/getLatestNVM.mjs';

test('getLatestNVM', async (t) => {
	nock.disableNetConnect();
	t.teardown(() => {
		nock.cleanAll();
		nock.enableNetConnect();
	});

	t.test('resolves to the tag of the latest release redirect', async (st) => {
		const scope = nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.reply(302, '', { location: 'https://github.com/nvm-sh/nvm/releases/tag/v0.40.3' });

		st.equal(await getLatestNVM(), 'v0.40.3', 'returns the last path segment');
		st.ok(scope.isDone(), 'the latest release is requested');
	});

	t.test('handles a relative location', async (st) => {
		nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.reply(302, '', { location: '/nvm-sh/nvm/releases/tag/v1.2.3' });

		st.equal(await getLatestNVM(), 'v1.2.3', 'returns the last path segment');
	});

	t.test('a non-redirect response rejects', async (st) => {
		nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.reply(504, 'gateway timeout');

		const error = await getLatestNVM({ retries: 0 }).then(() => null, (e) => e);
		st.ok(error instanceof Error, 'rejects with an Error');
		st.match(error && error.message, /got status 504$/, 'the message includes the status code');
	});

	t.test('a request error rejects', async (st) => {
		nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.replyWithError('socket hang up');

		const error = await getLatestNVM({ retries: 0 }).then(() => null, (e) => e);
		st.match(error && error.message, /^socket hang up$/, 'rejects with the request error');
	});

	t.test('a stalled request times out, and rejects', async (st) => {
		nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.delay(500)
			.reply(302, '', { location: 'https://github.com/nvm-sh/nvm/releases/tag/v0.40.3' });

		const error = await getLatestNVM({ retries: 0, timeout: 10 }).then(() => null, (e) => e);
		st.ok(error instanceof Error, 'rejects with an Error');
		st.match(error && error.message, /^no response from https:\/\/github\.com\/nvm-sh\/nvm\/releases\/latest within 10ms$/, 'the message names the URL and the timeout');
	});

	t.test('a timed-out request is retried', async (st) => {
		const warnings = st.capture(console, 'warn');
		const scope = nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.delay(500)
			.reply(302, '', { location: 'https://github.com/nvm-sh/nvm/releases/tag/v0.40.2' })
			.get('/nvm-sh/nvm/releases/latest')
			.reply(302, '', { location: 'https://github.com/nvm-sh/nvm/releases/tag/v0.40.3' });

		st.equal(await getLatestNVM({ backoff: 1, retries: 1, timeout: 10 }), 'v0.40.3', 'resolves once a request succeeds');
		st.ok(scope.isDone(), 'every attempt is made');
		st.deepEqual(
			warnings().map(({ args }) => args),
			[['retrying in 1ms after: Error: no response from https://github.com/nvm-sh/nvm/releases/latest within 10ms']],
			'the timeout is logged',
		);
	});

	t.test('retries failures, with backoff', async (st) => {
		const warnings = st.capture(console, 'warn');
		const scope = nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.reply(504, 'gateway timeout')
			.get('/nvm-sh/nvm/releases/latest')
			.replyWithError('socket hang up')
			.get('/nvm-sh/nvm/releases/latest')
			.reply(302, '', { location: 'https://github.com/nvm-sh/nvm/releases/tag/v0.40.3' });

		st.equal(await getLatestNVM({ backoff: 1, retries: 2 }), 'v0.40.3', 'resolves once a request succeeds');
		st.ok(scope.isDone(), 'every attempt is made');
		st.deepEqual(
			warnings().map(({ args }) => args),
			[
				['retrying in 1ms after: Error: expected a redirect from https://github.com/nvm-sh/nvm/releases/latest; got status 504'],
				['retrying in 2ms after: Error: socket hang up'],
			],
			'each retry is logged, with a doubling delay',
		);
	});

	t.test('gives up after the last retry', async (st) => {
		const warnings = st.capture(console, 'warn');
		const scope = nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.times(3)
			.reply(504, 'gateway timeout');

		const error = await getLatestNVM({ backoff: 1, retries: 2 }).then(() => null, (e) => e);
		st.match(error && error.message, /got status 504$/, 'rejects with the last error');
		st.ok(scope.isDone(), 'the request is made once, plus once per retry');
		st.equal(warnings().length, 2, 'each retry is logged');
	});
});
