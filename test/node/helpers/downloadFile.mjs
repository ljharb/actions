import fs from 'fs';
import os from 'os';
import path from 'path';

import nock from 'nock';
import test from 'tape';

import downloadFile from '../../../node/helpers/downloadFile.mjs';

test('downloadFile', async (t) => {
	nock.disableNetConnect();
	t.teardown(() => {
		nock.cleanAll();
		nock.enableNetConnect();
	});

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'downloadFile-test-'));
	t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

	t.test('writes the response body to the destination', async (st) => {
		const scope = nock('https://files.example.test')
			.get('/some/file.sh')
			.reply(200, 'file contents\nline 2\n');
		const dest = path.join(dir, 'file.sh');

		const result = await downloadFile('https://files.example.test/some/file.sh', dest);

		st.equal(result, undefined, 'resolves with undefined');
		st.ok(scope.isDone(), 'the file is requested');
		st.equal(fs.readFileSync(dest, 'utf8'), 'file contents\nline 2\n', 'the body is written to dest');
	});

	t.test('overwrites an existing destination', async (st) => {
		const dest = path.join(dir, 'existing.txt');
		fs.writeFileSync(dest, 'old contents that are longer than the new ones');
		nock('https://files.example.test')
			.get('/new.txt')
			.reply(200, 'new');

		await downloadFile('https://files.example.test/new.txt', dest);

		st.equal(fs.readFileSync(dest, 'utf8'), 'new', 'dest is replaced');
	});

	t.test('writes an empty body', async (st) => {
		const dest = path.join(dir, 'empty.txt');
		nock('https://files.example.test')
			.get('/empty')
			.reply(200, '');

		await downloadFile('https://files.example.test/empty', dest);

		st.equal(fs.readFileSync(dest, 'utf8'), '', 'dest is empty');
	});

	t.test('a non-200 response rejects, and writes nothing', async (st) => {
		const dest = path.join(dir, 'missing.txt');
		nock('https://files.example.test')
			.get('/missing')
			.reply(404, 'Not Found');

		const error = await downloadFile('https://files.example.test/missing', dest, { retries: 0 }).then(() => null, (e) => e);

		st.ok(error instanceof Error, 'rejects with an Error');
		st.match(error && error.message, /^expected a 200 from https:\/\/files\.example\.test\/missing; got status 404$/, 'the message names the URL and the status code');
		st.notOk(fs.existsSync(dest), 'dest is not written');
	});

	t.test('a request error rejects', async (st) => {
		nock('https://files.example.test')
			.get('/broken')
			.replyWithError('socket hang up');

		const error = await downloadFile('https://files.example.test/broken', path.join(dir, 'broken.txt'), { retries: 0 }).then(() => null, (e) => e);

		st.match(error && error.message, /^socket hang up$/, 'rejects with the request error');
	});

	t.test('a stalled request times out, and rejects', async (st) => {
		nock('https://files.example.test')
			.get('/slow')
			.delay(500)
			.reply(200, 'too late');

		const error = await downloadFile('https://files.example.test/slow', path.join(dir, 'slow.txt'), { retries: 0, timeout: 10 }).then(() => null, (e) => e);

		st.match(error && error.message, /^no response from https:\/\/files\.example\.test\/slow within 10ms$/, 'the message names the URL and the timeout');
	});

	t.test('a failure to write rejects', async (st) => {
		nock('https://files.example.test')
			.get('/nowhere')
			.reply(200, 'contents');

		const error = await downloadFile('https://files.example.test/nowhere', path.join(dir, 'no', 'such', 'dir', 'file.txt'), { retries: 0 }).then(() => null, (e) => e);

		st.match(error && error.code, /^ENOENT$/, 'rejects with the write error');
	});

	t.test('retries failures, with backoff', async (st) => {
		const warnings = st.capture(console, 'warn');
		const dest = path.join(dir, 'flaky.txt');
		const scope = nock('https://files.example.test')
			.get('/flaky')
			.reply(504, 'gateway timeout')
			.get('/flaky')
			.replyWithError('socket hang up')
			.get('/flaky')
			.reply(200, 'finally');

		await downloadFile('https://files.example.test/flaky', dest, { backoff: 1, retries: 2 });

		st.ok(scope.isDone(), 'every attempt is made');
		st.equal(fs.readFileSync(dest, 'utf8'), 'finally', 'the successful body is written to dest');
		st.deepEqual(
			warnings().map(({ args }) => args),
			[
				['retrying in 1ms after: Error: expected a 200 from https://files.example.test/flaky; got status 504'],
				['retrying in 2ms after: Error: socket hang up'],
			],
			'each retry is logged, with a doubling delay',
		);
	});

	t.test('gives up after the last retry', async (st) => {
		const warnings = st.capture(console, 'warn');
		const scope = nock('https://files.example.test')
			.get('/down')
			.times(3)
			.reply(503, 'unavailable');

		const error = await downloadFile('https://files.example.test/down', path.join(dir, 'down.txt'), { backoff: 1, retries: 2 }).then(() => null, (e) => e);

		st.match(error && error.message, /got status 503$/, 'rejects with the last error');
		st.ok(scope.isDone(), 'the request is made once, plus once per retry');
		st.equal(warnings().length, 2, 'each retry is logged');
	});
});
