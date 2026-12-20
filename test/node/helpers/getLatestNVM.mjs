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

		const error = await getLatestNVM().then(() => null, (e) => e);
		st.ok(error instanceof Error, 'rejects with an Error');
		st.match(error && error.message, /got status 504$/, 'the message includes the status code');
	});

	t.test('a request error rejects', async (st) => {
		nock('https://github.com')
			.get('/nvm-sh/nvm/releases/latest')
			.replyWithError('socket hang up');

		const error = await getLatestNVM().then(() => null, (e) => e);
		st.match(error && error.message, /^socket hang up$/, 'rejects with the request error');
	});
});
