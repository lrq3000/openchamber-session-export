# Changelog

## 0.5.8

- Recover a preparation after a panel reload that stays on the same session: a new preparation replaces running work for its own session as well as for other sessions, so the service cannot keep an abandoned job that the panel no longer has a handle for.

## 0.5.7

- Recover from an export left running after a session switch or panel reload: a new preparation cancels running work for other sessions before it starts, and the panel sends a session-scoped cancellation without needing the old job handle.

## 0.5.6

- Cancel the active export when the selected session changes instead of leaving a background job that the panel cannot recall, and show the session-switch warning while an export is active.

## 0.5.5

- Exports of a running session now save the recorded transcript instead of waiting for the current turn; the optional durable log is skipped for active sessions, optional context/instruction reads are bounded, and subagent sessions follow the same rule.
- Cancel now stops the panel immediately and makes the cancelled preparation or archive job observable before the underlying capture or writer unwinds.

## 0.5.4

- Documented recovery from Windows Git update failures.

## 0.5.3

- Corrected the Windows permissions test to account for the runner's default directory owner before hardening.

## 0.5.2

- Kept Windows private-directory permissions owner-only without depending on PowerShell module discovery.

## 0.5.1

- Clarified the backup, transfer, and Resume workflows without changing their behavior.

## 0.5.0

- Added an opt-in subagent scope to both export modes and applied effective-context selection separately to each included session.

## 0.4.1

- Synchronized the selected export mode.
- Made Windows private-directory ACL hardening repeatable without audit privileges.
- Corrected viewport sizing in the synthetic touch fixture.

## 0.4.0

- Added Complete and Resume profiles, size previews, and a bundled plugin.
- Added new-session ZIP import, upload, and optional companion download.

## 0.3.0

- Added mobile opt-in and the native host read connection.

## 0.2.1

- Recorded [source extraction and provenance](HISTORY.md).

## 0.2.0

- Added disk-backed export and Windows Save As.

Project metadata records creation on `2026-11-07` and was last updated on `2026-11-30`. The package manifests, lockfile, and runtime labels share the same version.
