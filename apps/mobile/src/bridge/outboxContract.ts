/**
 * Contract between the audio-upload outbox (`outbox.ts`) and its native twin that resumes uploads after a reboot
 * (`modules/hermes-background/.../OutboxResumeCore.kt`, run by WorkManager from `BootReceiver`). Native code cannot
 * import TypeScript, so the values are written down twice; `outboxContract.test.ts` fails if they drift apart.
 */

/** expo-sqlite keeps `openDatabaseAsync(name)` under `<app files>/SQLite/<name>`. */
export const OUTBOX_DB_DIR = 'SQLite';
export const OUTBOX_DB_NAME = 'outbox.db';
export const OUTBOX_TABLE = 'outbox';
/** Rows still to send after a restart: queued, interrupted mid-upload, and failed (retried on the next run). */
export const OUTBOX_RESUMABLE_STATES = ['queued', 'uploading', 'failed'] as const;
/** One PATCH body. Both sides must cut the file the same way. */
export const OUTBOX_CHUNK_BYTES = 4 * 1024 * 1024;
