import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.js';
import { Exporter } from '../src/exporter.js';
import { capture, diskCapture, temporary } from './fixtures.js';
import type { ExportTarget } from '../src/types.js';

/** Session-scoped fixture: the archive validates that the target root session exists. */
function targetCapture(target: ExportTarget) {
  const data = capture();
  data.target = target;
  data.sessions[0].info.id = target.sessionID;
  return data;
}

test('authenticates the service bridge and returns preparation jobs before slow capture finishes', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let calls = 0;
  const server = createService('fixture-secret', { capture: async target => { calls++; await gate; return diskCapture(targetCapture(target)); }, connection: async () => ({ version: '2.2.5' }) });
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
      return diskCapture(targetCapture(target));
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
  const exporter = new Exporter({ capture: async target => diskCapture(targetCapture(target)) });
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

test('a new preparation cancels a lost preparation from another session instead of deadlocking', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let aborted = false;
  const server = createService('fixture-secret', {
    capture: async (target, options) => {
      if (target.sessionID === 'ses_stuck') {
        options?.signal?.addEventListener('abort', () => { aborted = true; release(); }, { once: true });
        await gate;
        options?.signal?.throwIfAborted();
      }
      return diskCapture(targetCapture(target));
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  const prepare = (sessionID: string, cancelOtherSessions = false) => fetch(url + '/prepare', {
    method: 'POST', headers,
    body: JSON.stringify({ target: { ...capture().target, sessionID, directory: '/project' }, inspectFiles: false, cancelOtherSessions }),
  });
  try {
    const stuckResponse = await prepare('ses_stuck');
    assert.equal(stuckResponse.status, 202);
    const stuck = await stuckResponse.json() as any;
    // The panel has lost this job ID. The replacement request must still make
    // progress by cancelling the abandoned preparation for the previous session.
    const replacementResponse = await prepare('ses_other', true);
    assert.equal(replacementResponse.status, 202, await replacementResponse.clone().text());
    const replacement = await replacementResponse.json() as any;
    const old = await (await fetch(url + `/job?id=${stuck.id}`, { headers })).json() as any;
    assert.equal(old.state, 'failed');
    assert.match(old.progress, /cancel/i);
    assert.equal(aborted, true);
    let ready: any;
    for (let attempt = 0; attempt < 100; attempt++) {
      ready = await (await fetch(url + `/job?id=${replacement.id}`, { headers })).json();
      if (ready.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(ready.state, 'ready');
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('a new preparation replaces a lost same-session preparation after a reload', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let aborted = false, calls = 0;
  const server = createService('fixture-secret', {
    capture: async (target, options) => {
      if (target.sessionID === 'ses_reload' && ++calls === 1) {
        options?.signal?.addEventListener('abort', () => { aborted = true; release(); }, { once: true });
        await gate;
        options?.signal?.throwIfAborted();
      }
      return diskCapture(targetCapture(target));
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  const prepare = (cancelSameSession = false) => fetch(url + '/prepare', {
    method: 'POST', headers,
    body: JSON.stringify({ target: { ...capture().target, sessionID: 'ses_reload', directory: '/project' }, inspectFiles: false, cancelOtherSessions: true, cancelSameSession }),
  });
  try {
    const stuckResponse = await prepare();
    assert.equal(stuckResponse.status, 202);
    const stuck = await stuckResponse.json() as any;
    // The panel reloaded and stayed on this session, so it no longer has the
    // job ID. The new preparation must replace its own abandoned work rather
    // than be refused by the single-active-operation guard.
    const replacementResponse = await prepare(true);
    assert.equal(replacementResponse.status, 202, await replacementResponse.clone().text());
    const replacement = await replacementResponse.json() as any;
    const old = await (await fetch(url + `/job?id=${stuck.id}`, { headers })).json() as any;
    assert.equal(old.state, 'failed');
    assert.match(old.progress, /cancel/i);
    assert.equal(aborted, true);
    let ready: any;
    for (let attempt = 0; attempt < 100; attempt++) {
      ready = await (await fetch(url + `/job?id=${replacement.id}`, { headers })).json();
      if (ready.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(ready.state, 'ready');
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('cancel-session cancels a running preparation without its job ID', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  let aborted = false;
  const server = createService('fixture-secret', {
    capture: async (target, options) => {
      if (target.sessionID === 'ses_stuck') {
        options?.signal?.addEventListener('abort', () => { aborted = true; release(); }, { once: true });
        await gate;
        options?.signal?.throwIfAborted();
      }
      return diskCapture(targetCapture(target));
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  try {
    const started = await fetch(url + '/prepare', {
      method: 'POST', headers,
      body: JSON.stringify({ target: { ...capture().target, sessionID: 'ses_stuck', directory: '/project' }, inspectFiles: false }),
    });
    assert.equal(started.status, 202);
    const job = await started.json() as any;
    const cancellation = await fetch(url + '/cancel-session', { method: 'POST', headers, body: JSON.stringify({ sessionID: 'ses_stuck' }) });
    assert.equal(cancellation.status, 200);
    assert.equal(aborted, true);
    const cancelled = await (await fetch(url + `/job?id=${job.id}`, { headers })).json() as any;
    assert.equal(cancelled.state, 'failed');
    assert.match(cancelled.progress, /cancel/i);
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('a new preparation cancels a running archive from another session so the new session is not blocked', async () => {
  const stuck = capture();
  stuck.target = { ...stuck.target, sessionID: 'ses_archive_stuck' };
  stuck.sessions[0].info.id = 'ses_archive_stuck';
  stuck.sessions[0].messages[1].content[0].text = 'x'.repeat(48 * 1024 * 1024);
  const stuckSnapshot = await diskCapture(stuck);
  const server = createService('fixture-secret', {
    capture: async target => target.sessionID === 'ses_archive_stuck' ? stuckSnapshot : diskCapture(targetCapture(target)),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { Authorization: 'Bearer fixture-secret', 'Content-Type': 'application/json' };
  const prepare = (sessionID: string, cancelOtherSessions = false) => fetch(url + '/prepare', {
    method: 'POST', headers,
    body: JSON.stringify({ target: { ...capture().target, sessionID, directory: '/project' }, inspectFiles: false, cancelOtherSessions }),
  });
  const waitFor = async (id: string) => {
    let value: any;
    for (let attempt = 0; attempt < 400; attempt++) {
      value = await (await fetch(url + `/job?id=${id}`, { headers })).json();
      if (value.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return value;
  };
  try {
    const stuckPreparation = await (await prepare('ses_archive_stuck')).json() as any;
    const stuckReady = await waitFor(stuckPreparation.id);
    assert.equal(stuckReady.state, 'ready');
    const archiveResponse = await fetch(url + '/export', {
      method: 'POST', headers,
      body: JSON.stringify({ preparedID: stuckReady.prepared.id, options: { outputDirectory: await temporary('stuck-archive') } }),
    });
    assert.equal(archiveResponse.status, 202);
    const archive = await archiveResponse.json() as any;
    const replacementResponse = await prepare('ses_other', true);
    assert.equal(replacementResponse.status, 202, await replacementResponse.clone().text());
    const replacement = await replacementResponse.json() as any;
    const oldArchive = await (await fetch(url + `/job?id=${archive.id}`, { headers })).json() as any;
    assert.equal(oldArchive.state, 'failed');
    assert.match(oldArchive.progress, /cancel/i);
    const replacementReady = await waitFor(replacement.id);
    assert.equal(replacementReady.state, 'ready');
    const replacementExport = await fetch(url + '/export', {
      method: 'POST', headers,
      body: JSON.stringify({ preparedID: replacementReady.prepared.id, options: { outputDirectory: await temporary('replacement-archive') } }),
    });
    assert.equal(replacementExport.status, 202, await replacementExport.clone().text());
    const replacementArchive = await replacementExport.json() as any;
    const replacementArchiveReady = await waitFor(replacementArchive.id);
    assert.equal(replacementArchiveReady.state, 'ready', JSON.stringify(replacementArchiveReady));
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
