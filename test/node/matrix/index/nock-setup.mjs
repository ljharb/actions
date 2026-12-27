// Preloaded via `node --import` into the `node/matrix` child process; inert unless `NODE_MATRIX_NOCK` is set, so tape can load it harmlessly.
import { readFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { mock } from 'node:test';
import timers from 'timers/promises';

import nock from 'nock';

const mode = process.env.NODE_MATRIX_NOCK;

if (mode) {
	nock.disableNetConnect();

	// retry without waiting
	mock.method(timers, 'setTimeout', () => Promise.resolve());
	syncBuiltinESMExports();

	/** @type {(name: string) => unknown} */
	const fixture = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, import.meta.url), 'utf8'));

	const scope = nock('https://raw.githubusercontent.com');
	if (mode === 'fail') {
		scope.get('/ljharb/actions/nodejs/index.json').times(6).reply(500, 'nope');
		scope.get('/ljharb/actions/iojs/index.json').times(6).reply(500, 'nope');
	} else {
		if (mode === 'flaky') {
			// `raw.githubusercontent.com` sometimes answers with an XML error page
			scope.get('/ljharb/actions/nodejs/index.json').reply(503, '<?xml version="1.0" encoding="utf-8"?>');
			scope.get('/ljharb/actions/iojs/index.json').replyWithError('socket hang up');
		}
		scope.get('/ljharb/actions/nodejs/index.json').reply(200, fixture(mode === 'alpha' ? 'nodejs-alpha' : 'nodejs'));
		scope.get('/ljharb/actions/iojs/index.json').reply(200, fixture('iojs'));
	}

	process.on('exit', () => {
		process.stderr.write(`NOCK_PENDING=${JSON.stringify(scope.pendingMocks())}\n`);
	});
}
