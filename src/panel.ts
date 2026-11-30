import { connectHost, isGuestSessionItem, type HostClient, type SessionSnapshot } from '@openchamber/sdk';
import { applyHostReady, mountButton, mountCheckbox, mountTextField, mountSelect, type ButtonHandle, type CheckboxHandle, type TextFieldHandle, type SelectHandle } from '@openchamber/sdk/ui';
import { isLocalDesktop } from './client-context.js';
import type { AssetCandidate, ExportTarget, JobStatus, PreparedExport, RecordData } from './types.js';
import type { ExportProfile } from './types.js';
import { ImportPanel } from './import-panel.js';
import { formatBytes } from './panel-api.js';

/** A local cancellation must stop polling even if the service is slow to unwind. */
class ExportCancelled extends Error { constructor() { super('Export cancelled.'); } }

/** The host owns navigation; each user action owns an immutable export target. */
class ExportPanel {
  private directory = '';
  private session: SessionSnapshot | null = null;
  private epoch = 0;
  private busy = false;
  private includeFiles = false;
  private outputDirectory = '';
  private preview?: PreparedExport;
  private selected = new Set<string>();
  private assetControls: CheckboxHandle[] = [];
  private next: number | null = null;
  private resultPath = '';
  private primary: ButtonHandle;
  private create: ButtonHandle;
  private copy: ButtonHandle;
  private more: ButtonHandle;
  private inclusion: CheckboxHandle;
  private output: TextFieldHandle;
  private nativeDestination = isLocalDesktop(navigator.userAgent, Array.from(location.ancestorOrigins ?? []));
  private destinationJob = '';
  private profile: ExportProfile = 'complete';
  private includeSubagents = false;
  private retainHistory = false;
  private profileControl: SelectHandle;
  private subagentControl: CheckboxHandle;
  private historyControl: CheckboxHandle;
  private estimate: ButtonHandle;
  private exact: ButtonHandle;
  private cancel: ButtonHandle;
  private download: ButtonHandle;
  private files: ButtonHandle;
  private activeJob?: { id: string; transfer: boolean };
  private cancelRequested = false;
  private cancelReason = '';
  private cancelWake?: () => void;
  private exportJob = '';
  private downloadGrant?: { url: string; expiresAt: number };
  private nativeCompanion = /Electron\//.test(navigator.userAgent);
  private companionUrl = '';
  private companionControl: TextFieldHandle;

  constructor(private host: HostClient) {
    document.querySelector('#app')!.innerHTML = `
      <header><h1>Session Export</h1><p class="muted">Archive the selected conversation.</p></header>
      <section class="target" aria-label="Selected session"><strong id="session-title">No session selected</strong><code id="session-id"></code></section>
      <div id="subagent-control"></div><div id="profile-control"></div><div id="history-control"></div>
      <p id="profile-description" class="note"></p>
      <p class="muted small">If the bundled plugin is unavailable, Complete export uses the host read bridge with its response/log limits. Failed transcript reads stop the export; missing coverage is reported.</p>
      <div id="include-files"></div><p class="muted small">External files are not inspected unless enabled. Embedded data already stored in the transcript remains in JSON.</p>
      <p id="destination-note" class="muted small"></p><div id="output-directory"></div>
      <div class="buttons"><span id="export-button"></span><span id="estimate-button"></span><span id="exact-button"></span><span id="cancel-button"></span></div><p id="size-preview" class="small"></p>
      <section id="inventory" hidden><h2>Review local files</h2><p class="muted small">Select files explicitly. Limits: 100 MiB per file, 500 MiB in total. Symbolic links and remote resources are not collected.</p><div id="asset-list"></div><div class="buttons"><span id="more-button"></span><span id="create-button"></span></div></section>
      <p id="status" role="status" aria-live="polite"></p><p id="export-warning" class="small warning" hidden>Do not switch to another session or this will cancel the current export.</p><p id="error" role="alert"></p>
      <section id="result" hidden><h2>Saved archive</h2><code id="result-path"></code><div class="buttons"><span id="copy-button"></span><span id="files-button"></span><span id="download-button"></span></div><p class="muted small">Use Files to download this ZIP, or move it with another tool. Navigate to the directory shown above if needed.</p></section>
      <details><summary>Optional private companion endpoint</summary><div id="companion-url"></div><p class="small muted">Only use a private HTTPS URL you control, ending in /companion. Its proxy must already route to this service; this setting does not configure networking. Desktop can use its existing loopback tunnel without this setting.</p></details>
      <p id="warnings" class="small warning"></p>
      <footer class="muted small">Archives are saved on the selected OpenChamber server. They may contain private information. An ordinary ZIP is not encrypted.</footer>
      <section id="import-panel"></section>`;
    this.profileControl = mountSelect(this.element('profile-control'), { label: 'Export mode', value: 'complete', options: [{ id: 'complete', label: 'Complete' }, { id: 'resume', label: 'Resume snapshot' }], onChange: value => { this.profile = value as ExportProfile; this.clearPreview(); this.refresh(); } });
    this.subagentControl = mountCheckbox(this.element('subagent-control'), { label: 'Include subagent sessions', checked: false, description: 'Apply the selected export mode to nested and archived subagent sessions too.', onChange: checked => { this.includeSubagents = checked; this.clearPreview(); this.refresh(); } });
    this.historyControl = mountCheckbox(this.element('history-control'), { label: 'Keep earlier conversation for reference only', checked: false, description: 'Only earlier main-conversation text is added for reference; old tool output is excluded.', onChange: checked => { this.retainHistory = checked; this.clearPreview(); this.refresh(); } });
    this.estimate = mountButton(this.element('estimate-button'), { label: 'Preview size', variant: 'outline', onClick: () => void this.previewSize(false) });
    this.exact = mountButton(this.element('exact-button'), { label: 'Measure exact ZIP size', variant: 'outline', onClick: () => void this.previewSize(true) });
    this.cancel = mountButton(this.element('cancel-button'), { label: 'Cancel', variant: 'outline', disabled: true, onClick: () => void this.cancelJob() });
    this.files = mountButton(this.element('files-button'), { label: 'Open Files', variant: 'outline', onClick: () => { void this.host.openSurface('file').catch(() => this.text('error', 'Open Files manually and navigate to the archive path.')); } });
    this.download = mountButton(this.element('download-button'), { label: 'Download via companion page', variant: 'outline', disabled: true, onClick: () => {
      // Mint before the final click: awaiting a network request here can consume
      // browser user activation and make an otherwise valid tab open fail.
      if (this.downloadGrant && Date.now() < this.downloadGrant.expiresAt) void host.openUrl(this.downloadGrant.url).catch(() => this.text('error', 'Open the archive in Files if the companion page cannot be opened.'));
      else void this.prepareDownload().then(() => this.text('status', 'The download link was refreshed. Click Download via companion page again.')).catch(() => this.text('error', 'The companion is unavailable. Use Files and the archive path instead.'));
    } });
    this.companionControl = mountTextField(this.element('companion-url'), { label: 'Private HTTPS companion URL (optional)', value: '', placeholder: 'https://your-private-host/transfer/companion', onChange: value => { this.companionUrl = value; this.downloadGrant = undefined; this.refresh(); } });
    new ImportPanel(host, this.element('import-panel'));
    this.inclusion = mountCheckbox(this.element('include-files'), { label: 'Include referenced local files', checked: false, onChange: checked => {
      this.includeFiles = checked; this.clearPreview(); this.refresh();
    } });
    this.output = mountTextField(this.element('output-directory'), { label: 'Output directory', value: '', placeholder: 'Default: Downloads/OpenChamber-Exports', mono: true, onChange: value => { this.outputDirectory = value; } });
    this.primary = mountButton(this.element('export-button'), { label: 'Export session', disabled: true, onClick: () => void this.prepare() });
    this.create = mountButton(this.element('create-button'), { label: 'Create archive', onClick: () => void this.createArchive() });
    this.copy = mountButton(this.element('copy-button'), { label: 'Copy path', variant: 'outline', onClick: () => {
      if (this.resultPath) void this.host.writeClipboard(this.resultPath).catch(() => this.text('error', 'The archive is saved, but its path could not be copied.'));
    } });
    this.more = mountButton(this.element('more-button'), { label: 'Load more files', variant: 'outline', onClick: () => void this.loadMore() });
    host.onReady(context => {
      // A host-reported phone/tablet overrides a desktop-looking UA: never open a server-side chooser from a mobile view.
      if (context.device && context.device.formFactor !== 'desktop') { this.nativeDestination = false; this.nativeCompanion = false; }
      applyHostReady(context, document.documentElement); this.context(context.directory ?? '', context.session);
    });
    host.onDirectory(directory => { if ((directory ?? '') !== this.directory) this.context(directory ?? '', null); });
    host.onSession(session => this.context(this.directory, session));
    host.onItem(item => {
      if (isGuestSessionItem(item) && item.action === 'export-session') this.context(item.directory ?? '', { id: item.sessionId, title: item.sessionTitle, busy: false });
    });
  }

  private element(id: string): HTMLElement { return document.getElementById(id)!; }
  private text(id: string, value: string): void { this.element(id).textContent = value; }

  private context(directory: string, session: SessionSnapshot | null): void {
    if (directory !== this.directory || session?.id !== this.session?.id) {
      // The panel owns one visible operation. Switching sessions must not
      // leave an export running invisibly or block the newly selected
      // session; cancel it and report the reason when it unwinds.
      const previousSessionID = this.session?.id;
      if (previousSessionID) this.cancelSession(previousSessionID);
      if (this.busy) void this.cancelActive('The selected session changed; the export was cancelled. No new archive is expected.');
      else if (this.destinationJob) void this.request('/destination/cancel', 'POST', { id: this.destinationJob }).catch(() => {});
      this.epoch++; this.includeFiles = false; this.includeSubagents = false; this.clearPreview(); this.resultPath = '';
      this.element('result').hidden = true;
      for (const id of ['status', 'error', 'warnings']) this.text(id, '');
    }
    this.directory = directory; this.session = session;
    this.text('session-title', session?.title ?? 'No session selected'); this.text('session-id', session?.id ?? '');
    this.refresh();
  }

  private target(): ExportTarget {
    if (!this.session || !this.directory) throw new Error('Select a session with a working directory first.');
    return { sessionID: this.session.id, title: this.session.title, directory: this.directory };
  }

  private refresh(): void {
    this.primary.update({ label: this.includeFiles ? 'Review files' : 'Export session', disabled: this.busy || !this.session || !this.directory, loading: this.busy });
    this.inclusion.update({ checked: this.includeFiles, disabled: this.busy || !this.session });
    this.create.update({ disabled: this.busy || !this.preview }); this.copy.update({ disabled: !this.resultPath });
    this.more.update({ disabled: this.busy || this.next === null });
    this.output.update({ disabled: this.busy, value: this.outputDirectory });
    // SDK selects are controlled: onChange reports a choice but does not retain its value.
    this.profileControl.update({ value: this.profile, disabled: this.busy });
    this.subagentControl.update({ checked: this.includeSubagents, disabled: this.busy || !this.session });
    this.text('profile-description', this.profile === 'resume'
      ? 'Resume keeps each included session’s effective checkpoint, retained recent context, subsequent exchanges, pins and captured instructions. Tool output retained by the engine can be included; historical event logs are excluded. No new summary is generated.'
      : 'Complete keeps each included session’s full transcript in readable Markdown and projected JSON, plus available durable events. Only host-exposed reasoning can be exported.');
    this.historyControl.update({ checked: this.retainHistory, disabled: this.busy }); this.element('history-control').hidden = this.profile !== 'resume';
    for (const control of [this.estimate, this.exact]) control.update({ disabled: this.busy || !this.session || !this.directory });
    this.cancel.update({ disabled: !this.busy || this.cancelRequested, loading: this.cancelRequested });
    this.element('export-warning').hidden = !this.busy || this.cancelRequested;
    this.companionControl.update({ disabled: this.busy });
    this.download.update({ disabled: !this.exportJob }); this.element('download-button').hidden = !this.nativeCompanion && !this.companionUrl;
    this.element('output-directory').hidden = this.nativeDestination;
    this.text('destination-note', this.nativeDestination ? 'A Windows Save As dialog will open for each archive. Cancel closes it without writing a ZIP.' : 'The output path is on the OpenChamber server, not necessarily this device.');
  }

  private clearPreview(): void {
    this.preview = undefined; this.selected.clear(); this.next = null;
    for (const control of this.assetControls) control.dispose(); this.assetControls = [];
    this.element('asset-list').replaceChildren(); this.element('inventory').hidden = true;
    this.text('size-preview', '');
  }

  private begin(): void {
    this.activeJob = undefined; this.cancelRequested = false; this.cancelReason = ''; this.cancelWake = undefined;
    this.busy = true; this.resultPath = ''; this.element('result').hidden = true;
    this.text('error', ''); this.text('warnings', ''); this.text('status', 'Preparing export…'); this.refresh();
  }

  private finish(): void {
    this.activeJob = undefined; this.busy = false; this.cancelRequested = false; this.cancelReason = ''; this.cancelWake = undefined; this.refresh();
  }

  private reportCancelled(): void {
    this.text('error', '');
    this.text('status', this.cancelReason || 'Export cancelled. No new archive is expected; check the destination if writing had already started.');
  }

  /** Register a job and apply a Cancel that was clicked while the request was still in flight. */
  private startJob(id: string, transfer: boolean): void {
    this.activeJob = { id, transfer };
    if (this.cancelRequested) void this.request(transfer ? '/transfer/cancel' : '/cancel', 'POST', { id }).catch(() => {});
  }

  /**
   * Stop waiting for a service response as soon as Cancel is clicked. The
   * original request keeps its own failure handling; onLate lets the panel
   * cancel a job whose acknowledgement arrives after the local cancellation.
   */
  private raceCancel<T>(work: Promise<T>, onLate?: (value: T) => void): Promise<T> {
    if (this.cancelRequested) return Promise.reject(new ExportCancelled());
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => { if (settled) return; settled = true; this.cancelWake = undefined; callback(); };
      this.cancelWake = () => finish(() => reject(new ExportCancelled()));
      work.then(value => {
        if (settled) { try { onLate?.(value); } catch { /* Best-effort late cancellation. */ } return; }
        finish(() => resolve(value));
      }, error => { if (!settled) finish(() => reject(error)); });
    });
  }

  private async request(path: string, method: 'GET' | 'POST', data?: unknown, query?: Record<string, string>): Promise<RecordData> {
    const response = await this.host.serviceRequest({ path, method, query, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    let result: RecordData;
    try { result = JSON.parse(response.body); } catch { throw new Error('The extension service returned invalid metadata.'); }
    if (response.status < 200 || response.status >= 300) throw new Error(result.error ?? 'The extension service is unavailable.');
    return result;
  }

  private async poll(id: string): Promise<JobStatus & RecordData> {
    for (;;) {
      if (this.cancelRequested) throw new ExportCancelled();
      const job = await this.raceCancel(this.request('/job', 'GET', undefined, { id }));
      if (job.state === 'failed') throw new Error(job.error ?? 'The operation failed.');
      if (job.state === 'ready') return job as JobStatus & RecordData;
      this.text('status', String(job.progress ?? 'Working…'));
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  private requestPreparation(target: ExportTarget, inspectFiles: boolean): Promise<RecordData> {
    // A new preparation must be able to abandon work from the previous session
    // and its own abandoned work after a reload, even if this panel lost the
    // old job handle. The service replaces matching running work before its
    // busy check, so a same-session retry cannot be refused with 409.
    return this.request('/prepare', 'POST', { target, inspectFiles, profile: this.profile, includeSubagents: this.includeSubagents, retainHistory: this.profile === 'resume' && this.retainHistory, cancelOtherSessions: true, cancelSameSession: true });
  }

  private async prepare(): Promise<void> {
    if (this.busy) return;
    if (this.preview) {
      const preview = this.preview, selected = [...this.selected]; this.begin();
      try { await this.exportPrepared(preview.id, preview.target, this.includeFiles, selected); this.clearPreview(); }
      catch (error) { if (error instanceof ExportCancelled) this.reportCancelled(); else this.text('error', error instanceof Error ? error.message : 'Export failed.'); }
      finally { this.finish(); }
      return;
    }
    const target = this.target(), epoch = this.epoch, includeFiles = this.includeFiles;
    this.clearPreview(); this.begin();
    try {
      const started = await this.raceCancel(this.requestPreparation(target, includeFiles), late => {
        void this.request('/cancel', 'POST', { id: late.id }).catch(() => {});
      });
      this.startJob(started.id, false);
      const ready = await this.poll(started.id);
      if (includeFiles) {
        if (epoch !== this.epoch) { this.text('status', 'The previous session was prepared. Review files again for the newly selected session.'); return; }
        this.preview = ready.prepared!; this.next = 0; await this.loadMore();
        this.element('inventory').hidden = false;
        this.text('status', `${ready.prepared!.assetCount ?? 0} referenced local file(s). Select files, then create the archive.`);
      } else await this.exportPrepared(ready.prepared!.id, target, false, []);
    } catch (error) {
      if (error instanceof ExportCancelled) this.reportCancelled();
      else this.text('error', error instanceof Error ? error.message : 'Export preparation failed.');
    }
    finally { this.finish(); }
  }

  private async loadMore(): Promise<void> {
    if (!this.preview || this.next === null) return;
    const previewID = this.preview.id, epoch = this.epoch;
    const result = await this.request('/inventory', 'GET', undefined, { id: previewID, offset: String(this.next) });
    if (epoch !== this.epoch || this.preview?.id !== previewID) return;
    for (const asset of result.assets as AssetCandidate[]) {
      const root = document.createElement('div'); root.className = 'asset'; this.element('asset-list').append(root);
      const control: CheckboxHandle = mountCheckbox(root, {
        label: `Include ${asset.name}`, checked: false, disabled: asset.status !== 'available',
        description: `${asset.path} · ${(asset.size / 1024).toFixed(1)} KiB${asset.recommendations?.length ? ` · Recommended: ${asset.recommendations.join(', ')} context` : ''}${asset.reason ? ` · ${asset.reason}` : ''}`,
        onChange: checked => { if (checked) this.selected.add(asset.id); else this.selected.delete(asset.id); control.update({ checked }); this.text('size-preview', 'Selection changed. Preview or measure the size again.'); },
      });
      this.assetControls.push(control);
    }
    this.next = result.next; this.more.update({ disabled: this.next === null });
  }

  private async createArchive(): Promise<void> {
    if (this.busy || !this.preview) return;
    const preview = this.preview, selected = [...this.selected];
    this.begin();
    try { await this.exportPrepared(preview.id, { ...preview.target }, true, selected); this.clearPreview(); }
    catch (error) { if (error instanceof ExportCancelled) this.reportCancelled(); else this.text('error', error instanceof Error ? error.message : 'Archive creation failed.'); }
    finally { this.finish(); }
  }

  private async exportPrepared(preparedID: string, target: ExportTarget, includeFiles: boolean, selectedAssetIDs: string[]): Promise<void> {
    const epoch = this.epoch, outputDirectory = this.outputDirectory;
    let destinationID: string | undefined;
    if (this.nativeDestination) {
      const started = await this.raceCancel(this.request('/destination', 'POST', { preparedID }), late => {
        void this.request('/destination/cancel', 'POST', { id: late.id }).catch(() => {});
      });
      this.destinationJob = started.id;
      if (this.cancelRequested) void this.request('/destination/cancel', 'POST', { id: started.id }).catch(() => {});
      try {
        if (epoch !== this.epoch) await this.request('/destination/cancel', 'POST', { id: started.id });
        const destination = await this.poll(started.id);
        if (epoch !== this.epoch || destination.destination === 'cancelled') { this.text('status', 'Export cancelled; no archive was written.'); return; }
        if (destination.destination !== 'selected') {
          this.nativeDestination = false; this.refresh();
          throw new Error(`${destination.error ?? 'Save As is unavailable.'} Choose a manual output directory and export again. No archive was written.`);
        }
        destinationID = started.id;
      } catch (error) {
        await this.request('/destination/cancel', 'POST', { id: started.id }).catch(() => {});
        throw error;
      } finally { this.destinationJob = ''; }
    }
    const started = await this.raceCancel(this.request('/export', 'POST', { preparedID, destinationID, options: { includeFiles, selectedAssetIDs, outputDirectory: outputDirectory || undefined } }), late => {
      void this.request('/cancel', 'POST', { id: late.id }).catch(() => {});
    });
    this.startJob(started.id, false);
    const result = await this.poll(started.id);
    this.exportJob = started.id; this.downloadGrant = undefined;
    this.resultPath = result.path ?? ''; this.text('result-path', this.resultPath); this.element('result').hidden = false;
    this.text('status', `Archive saved for ${target.title ?? target.sessionID}${target.sessionID !== this.session?.id ? ' (previously selected session)' : ''}.`);
    this.text('warnings', [...(result.warnings ?? []), ...(result.additionalWarningCount ? [`${result.additionalWarningCount} additional warning(s) are recorded in the archive manifest.`] : [])].join('\n'));
    if (this.nativeCompanion || this.companionUrl) await this.prepareDownload().catch(() => this.text('status', 'Archive saved. Use Files if the companion download is unavailable.'));
  }

  private async prepareDownload() {
    if (!this.exportJob) return;
    const result = await this.request('/downloads/start', 'POST', { jobID: this.exportJob, privateUrl: this.companionUrl || undefined });
    this.downloadGrant = { url: result.url, expiresAt: result.expiresAt }; this.refresh();
  }
  private async previewSize(exact: boolean) {
    if (this.busy) return;
    const epoch = this.epoch; this.begin();
    try {
      if (!this.preview) {
        const started = await this.raceCancel(this.requestPreparation(this.target(), this.includeFiles), late => {
          void this.request('/cancel', 'POST', { id: late.id }).catch(() => {});
        });
        this.startJob(started.id, false);
        const ready = await this.poll(started.id);
        if (epoch !== this.epoch) return;
        this.preview = ready.prepared!;
        if (this.includeFiles) { this.next = 0; await this.loadMore(); this.element('inventory').hidden = false; }
      }
      const started = await this.raceCancel(this.request('/size', 'POST', { preparedID: this.preview.id, options: { includeFiles: this.includeFiles, selectedAssetIDs: [...this.selected] }, exact }), late => {
        void this.request('/transfer/cancel', 'POST', { id: late.id }).catch(() => {});
      });
      this.startJob(started.id, true);
      for (;;) {
        if (this.cancelRequested) throw new ExportCancelled();
        const job = await this.raceCancel(this.request('/transfer/job', 'GET', undefined, { id: started.id }));
        if (['failed', 'cancelled'].includes(job.state)) throw new Error(job.error ?? job.progress);
        if (job.state === 'ready') {
          if (epoch !== this.epoch) { this.text('status', 'The size preview belongs to the previously selected session. Preview again for the current session.'); return; }
          const value = job.result;
          const parts = Object.entries(value.breakdown as Record<string, number>).map(([name, size]) => `${name}: ${formatBytes(size)}`).join(' · ');
          this.text('size-preview', `${value.sessionCount} session(s), ${value.messageCount} message(s). Known source data: ${formatBytes(value.knownSourceBytes)} · Estimated ZIP: ${formatBytes(value.estimatedZipBytes)}${value.exactZipBytes !== undefined ? ` · Exact ZIP: ${formatBytes(value.exactZipBytes)}` : ''}. Exact size requires compression. ${parts}.`);
          this.text('status', 'Size preview ready. No session was imported and no final export was published.'); break;
        }
        this.text('status', job.progress); await new Promise(resolve => setTimeout(resolve, 250));
      }
    } catch (error) { if (error instanceof ExportCancelled) this.reportCancelled(); else this.text('error', error instanceof Error ? error.message : 'Size preview failed.'); }
    finally { this.finish(); }
  }
  private cancelSession(sessionID: string): void {
    // Best effort and idempotent; /prepare sends the same broad cancellation
    // scope as a service-side backstop if this request is lost.
    void this.request('/cancel-session', 'POST', { sessionID }).catch(() => {});
  }

  private cancelJob(): void {
    void this.cancelActive('Export cancelled. No new archive is expected; check the destination if writing had already started.');
  }

  private async cancelActive(reason: string): Promise<void> {
    if (!this.busy || this.cancelRequested) return;
    this.cancelRequested = true; this.cancelReason = reason; this.refresh();
    this.text('status', 'Cancelling export…');
    // Stop an in-flight poll before sending the request. The button and a
    // session change must work even when the service or host bridge is itself
    // unresponsive.
    this.cancelWake?.();
    try {
      if (this.destinationJob) await this.request('/destination/cancel', 'POST', { id: this.destinationJob });
      else if (this.activeJob) await this.request(this.activeJob.transfer ? '/transfer/cancel' : '/cancel', 'POST', { id: this.activeJob.id });
    } catch {
      // The local cancellation stands; a failed acknowledgement must not
      // resurrect a running UI. A late job ID still receives a best-effort
      // cancel from startJob(), raceCancel() or the destination callback.
    }
  }
}

new ExportPanel(connectHost());
