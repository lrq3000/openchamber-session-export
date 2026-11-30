import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.js';
import { Exporter } from '../src/exporter.js';
import { capture, diskCapture, temporary } from './fixtures.js';

test('authenticates the service bridge and returns preparation jobs before slow capture finishes', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  const server = createService('fixture-secret', { capture: async target => { calls++; await gate; return diskCapture({ ...capture(), target }); }, connection: async () => ({ version: '2.2.5' }) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  try {
    assert.equal((await fetch(url + '/health')).status, 401);
    assert.equal(calls, 0);
    const connection = await fetch(url + '/connection', { headers });
    assert.equal(connection.status, 200);
    assert.deepEqual(await connection.json(), { version: '2.2.5' });
    const started = await fetch(url + '/prepare', { method: 'POST', headers, body: JSON.stringify({ target: capture().target, inspectFiles: false }) });
    assert.equal(started.status, 202);
    const job = await started.json() as any;
    assert.equal(job.state, 'running');
    assert.equal((await (await fetch(url + `/job?id=${job.id}`, { headers })).json() as any).state, 'running');
    release();
    let ready: any;
    for (let i = 0; i < 100; i++) {
      ready = await (await fetch(url + `/job?id=${job.id}`, { headers })).json();
      if (ready.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(ready.state, 'ready'); assert.equal(ready.prepared.assetCount, 0);
    assert.ok(!JSON.stringify(ready).includes('fixture-secret'));
    assert.equal((await fetch(url + '/job?id=unknown', { headers })).status, 404);
    assert.equal((await fetch(url + '/prepare', { method: 'POST', headers, body: JSON.stringify({ target: { sessionID: '../../secret', directory: '/project' } }) })).status, 400);
    assert.equal((await fetch(url + '/prepare', { method: 'POST', headers, body: JSON.stringify({ target: capture().target, includeSubagents: 'false' }) })).status, 400);
    assert.equal(calls, 1, 'Reject malformed scope before opening a capture');
    const directory = await temporary('service-archive');
    const exported = await fetch(url + '/export', { method: 'POST', headers, body: JSON.stringify({ preparedID: ready.prepared.id, options: { outputDirectory: directory } }) });
    assert.equal(exported.status, 202);
    assert.ok((await exported.text()).length < 10000);
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('cancel makes a stuck preparation observable and releases the slot without waiting for its capture', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  const server = createService('fixture-secret', {
    capture: async (target, options) => {
      calls++;
      await gate;
      options?.signal?.throwIfAborted();
      return diskCapture({ ...capture(), target });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  const prepare = () => fetch(url + '/prepare', { method: 'POST', headers, body: JSON.stringify({ target: capture().target, inspectFiles: false }) });
  try {
    const first = await (await prepare()).json() as any;
    const cancellation = await fetch(url + '/cancel', { method: 'POST', headers, body: JSON.stringify({ id: first.id }) });
    assert.equal(cancellation.status, 200);
    assert.deepEqual(await cancellation.json(), { cancelled: true, preparation: true, export: false });
    // The capture still ignores its abort while waiting on the gate. The job
    // must nevertheless be failed immediately, before that promise settles.
    const cancelled = await (await fetch(url + `/job?id=${first.id}`, { headers })).json() as any;
    assert.equal(cancelled.state, 'failed');
    assert.match(cancelled.progress, /cancel/i);
    assert.match(cancelled.error, /cancelled/i);
    // A cancelled preparation must not occupy the single preparation slot.
    const secondResponse = await prepare();
    assert.equal(secondResponse.status, 202);
    const second = await secondResponse.json() as any;
    release();
    let secondReady: any;
    for (let attempt = 0; attempt < 100; attempt++) {
      secondReady = await (await fetch(url + `/job?id=${second.id}`, { headers })).json();
      if (secondReady.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(secondReady.state, 'ready');
    const firstAgain = await (await fetch(url + `/job?id=${first.id}`, { headers })).json() as any;
    assert.equal(firstAgain.state, 'failed', 'A late capture completion must not resurrect a cancelled job');
    assert.match(firstAgain.progress, /cancel/i);
    assert.equal(calls, 2);
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('cancel marks an archive job cancelled before its writer unwinds and never resurrects it', async () => {
  const exporter = new Exporter({ capture: async target => diskCapture({ ...capture(), target }) });
  try {
    const preview = await exporter.prepare(capture().target, false);
    const job = exporter.start(preview.id, { outputDirectory: await temporary('cancel-archive') });
    assert.equal(exporter.cancel(job.id), true);
    const cancelled = exporter.status(job.id);
    assert.equal(cancelled.state, 'failed');
    assert.equal(cancelled.progress, 'Export cancelled');
    assert.match(cancelled.error!, /cancelled/i);
    // Even if the writer reaches a late success path, the aborted controller
    // must keep the job failed and never publish it as ready.
    await new Promise(resolve => setTimeout(resolve, 250));
    const settled = exporter.status(job.id);
    assert.equal(settled.state, 'failed');
    assert.equal(settled.progress, 'Export cancelled');
    assert.equal(exporter.cancel(job.id), false, 'Cancellation must be idempotent');
  } finally { exporter.close(); }
});
