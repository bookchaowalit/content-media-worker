import { decideMediaRoute, DEFAULT_MEDIA_ROUTING_REGISTRY, type MediaRouteDecision, type MediaRoutingRegistry } from '../vendor/media_router.js';
import { getJson, putJson } from '../state/kv.js';
import { createSttAdapter, type WorkerEnv } from '../stt/index.js';
import { errorSummary, isNotFound, isRetryable } from './http.js';
import { privacyClassFor, type PrivacyFolders } from './privacy.js';
import { toSrt } from './transcript.js';
import type { FetchLike, KeyValueStore, MediaItem, MediaSource, OutputFile, OutputSink, SttAdapter, Summarizer, Transcript, WorkerLog } from './types.js';

export const JOB_RECORD_CONTRACT = 'solo-empire.media-job.v1' as const;
const ACTIVE_KEY = 'jobs:active';

export type JobStatus = 'queued' | 'submitting' | 'submitted' | 'transcribed' | 'done' | 'failed' | 'blocked';

const ACTIVE_STATUSES: ReadonlySet<JobStatus> = new Set(['queued', 'submitting', 'submitted', 'transcribed']);
const LOCK_KEY = 'lock:tick';
const SUBMITTING_GRACE_MINUTES = 30;
const SUBMITTED_MAX_HOURS = 24;

export interface JobRecord {
  contract: typeof JOB_RECORD_CONTRACT;
  item: MediaItem;
  status: JobStatus;
  decision: Pick<MediaRouteDecision, 'content_kind' | 'language' | 'needs_review' | 'summary' | 'warnings'> & { blocked_reason?: string };
  provider_id: string | null;
  /** Remaining providers to try, best first, after the current one fails. */
  fallback_provider_ids: string[];
  provider_job_id: string | null;
  attempts: number;
  error: string | null;
  /** Was blocked after transcription: the transcript is kept until the outputs are written. */
  held?: boolean;
  created_at: string;
  updated_at: string;
}

export interface PipelineDeps {
  source: MediaSource;
  sink: OutputSink;
  summarizer: Summarizer;
  kv: KeyValueStore;
  env: WorkerEnv;
  fetch: FetchLike;
  registry?: MediaRoutingRegistry;
  /** Folder → privacy class; an unmapped file is private unless it is a recognized meeting. */
  privacyFolders?: PrivacyFolders;
  log?: WorkerLog;
  now?: () => Date;
  maxJobsPerTick?: number;
  maxAttempts?: number;
  /** Record the completion time of a batch after its output and terminal state are saved. */
  onOutputCommitted?: (completedAt: string) => Promise<void>;
  /** Lease length for the per-tick lock on stores that support it. */
  lockSeconds?: number;
  /** Override for tests; defaults to the registry-driven adapter factory. */
  sttFactory?: (providerId: string) => SttAdapter;
}

export interface TickResult {
  discovered: number;
  advanced: number;
  done: number;
  failed: number;
  active: number;
  skipped_locked: boolean;
}

const jobKey = (id: string) => `job:${id}`;
const transcriptKey = (id: string) => `transcript:${id}`;
const summaryKey = (id: string) => `summary:${id}`;

function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The same store, noting each error that came from it, so a failed state write is not taken for a failed step. */
function trackErrors(kv: KeyValueStore, seen: WeakSet<object>): KeyValueStore {
  const noted = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      if (typeof error === 'object' && error !== null) seen.add(error);
      throw error;
    }
  };
  return {
    get: key => noted(() => kv.get(key)),
    put: (key, value) => noted(() => kv.put(key, value)),
    delete: key => noted(() => kv.delete(key)),
    ...(kv.tryLock ? { tryLock: (key: string, ttlSeconds: number) => kv.tryLock!(key, ttlSeconds) } : {}),
  };
}

type OutputDecision = Pick<JobRecord['decision'], 'content_kind' | 'language' | 'needs_review'>;

function summaryHeader(decision: OutputDecision, providerId: string | null, transcript: Transcript): string {
  const lines = [
    `> ชนิด: ${decision.content_kind.value} (มั่นใจ ${decision.content_kind.confidence}) · ภาษา: ${transcript.language ?? decision.language.value} · ถอดเสียงโดย: ${providerId}`,
  ];
  if (decision.needs_review) lines.push('> ⚠️ ระบบไม่มั่นใจชนิดไฟล์ ถ้าผิดให้เติมแท็ก [meeting] / [edit] / [clip] ในชื่อไฟล์แล้วอัปโหลดใหม่');
  return `${lines.join('\n')}\n\n`;
}

/** The three result files written next to a video; summary is optional. */
export function buildOutputs(fileName: string, decision: OutputDecision, providerId: string | null, transcript: Transcript, summary: string | null): OutputFile[] {
  const base = baseName(fileName);
  const files: OutputFile[] = [
    { name: `${base}.transcript.srt`, content: toSrt(transcript), content_type: 'application/x-subrip; charset=utf-8' },
    {
      name: `${base}.transcript.json`,
      content: JSON.stringify({ contract: 'solo-empire.media-transcript.v1', decision, provider_id: providerId, transcript }, null, 2),
      content_type: 'application/json; charset=utf-8',
    },
  ];
  if (summary !== null) {
    files.unshift({ name: `${base}.summary.md`, content: `# ${fileName}\n\n${summaryHeader(decision, providerId, transcript)}${summary}\n`, content_type: 'text/markdown; charset=utf-8' });
  }
  return files;
}

/**
 * One bounded pass: discover new media, then advance active jobs one step
 * each. Every step is idempotent and persisted, so any scheduler (cron,
 * a loop, a queue trigger) on any runtime can call it repeatedly.
 */
export async function runTick(input: PipelineDeps): Promise<TickResult> {
  const stateErrors = new WeakSet<object>();
  const deps: PipelineDeps = { ...input, kv: trackErrors(input.kv, stateErrors) };
  const registry = deps.registry ?? DEFAULT_MEDIA_ROUTING_REGISTRY;
  const log: WorkerLog = deps.log ?? (() => undefined);
  const clock = () => (deps.now ? deps.now() : new Date());
  const now = () => clock().toISOString();
  const maxJobs = deps.maxJobsPerTick ?? 5;
  const maxAttempts = deps.maxAttempts ?? 5;
  const sttFor = deps.sttFactory ?? ((id: string) => createSttAdapter(id, registry.providers[id], deps.env, deps.fetch));
  const result: TickResult = { discovered: 0, advanced: 0, done: 0, failed: 0, active: 0, skipped_locked: false };

  // Overlapping ticks (a slow run plus the next cron) would resubmit jobs and
  // pay twice. Stores with an atomic lock use it; others rely on one scheduler.
  const lockSeconds = deps.lockSeconds ?? 900;
  if (deps.kv.tryLock && !(await deps.kv.tryLock(LOCK_KEY, lockSeconds))) {
    log('media.tick_skipped', { reason: 'another tick holds the lock' });
    return { ...result, skipped_locked: true };
  }
  try {
    const active = new Set((await getJson<string[]>(deps.kv, ACTIVE_KEY)) || []);
    const saveActive = () => putJson(deps.kv, ACTIVE_KEY, [...active]);
    const finishTerminal = async (job: JobRecord) => {
      const id = job.item.id;
      let retry = false;
      for (const key of [transcriptKey(id), summaryKey(id)]) {
        try {
          await deps.kv.delete(key);
        } catch {
          retry = true;
        }
      }
      if (retry) log('media.cleanup_pending');
      if (job.status === 'done' && deps.onOutputCommitted) {
        try {
          await deps.onOutputCommitted(job.updated_at);
        } catch {
          retry = true;
          log('media.output_receipt_pending');
        }
      }
      active.delete(id);
      if (retry) active.add(id); // Rotate incomplete cleanup behind other jobs.
    };

    // Terminal cleanup and receipt recovery do not depend on the source being available.
    const activeJobs = new Map<string, JobRecord>();
    const terminal: JobRecord[] = [];
    const heldJobs: JobRecord[] = [];
    for (const id of active) {
      const job = await getJson<JobRecord>(deps.kv, jobKey(id));
      if (job && ACTIVE_STATUSES.has(job.status)) activeJobs.set(id, job);
      else if (job?.status === 'blocked' && job.held) heldJobs.push(job);
      else if (job?.status === 'done' || job?.status === 'failed' || job?.status === 'blocked') terminal.push(job);
      else active.delete(id);
    }
    for (const job of terminal.slice(0, maxJobs)) await finishTerminal(job);
    if (terminal.length && maxJobs > 0) await saveActive();

    // 1. Discover.
    const changes = await deps.source.listChanges();
    if (changes.unresolved) log('media.discovery_pending', { unresolved: changes.unresolved });
    for (const item of changes.items) {
      const existing = activeJobs.get(item.id) ?? await getJson<JobRecord>(deps.kv, jobKey(item.id));
      if (existing) {
        // Recover a job saved before a crash left it outside the active set.
        if (ACTIVE_STATUSES.has(existing.status)) {
          active.add(item.id);
          activeJobs.set(item.id, existing);
        }
        continue;
      }
      const privacyClass = privacyClassFor(item, registry, deps.privacyFolders);
      const decision = decideMediaRoute(
        { file_name: item.name, folder_path: item.folder_path, mime_type: item.mime_type, duration_seconds: item.duration_seconds ?? undefined, privacy_class: privacyClass },
        { registry, env: deps.env },
      );
      const fallbacks = decision.stt?.skipped.filter(entry => entry.reason.startsWith('ranked below')).map(entry => entry.provider_id) ?? [];
      const job: JobRecord = {
        contract: JOB_RECORD_CONTRACT,
        item,
        status: decision.status === 'routed' ? 'queued' : 'blocked',
        decision: {
          content_kind: decision.content_kind,
          language: decision.language,
          needs_review: decision.needs_review,
          summary: decision.summary,
          warnings: decision.warnings,
          ...(decision.blocked_reason ? { blocked_reason: decision.blocked_reason } : {}),
        },
        provider_id: decision.stt?.provider_id ?? null,
        fallback_provider_ids: fallbacks,
        provider_job_id: null,
        attempts: 0,
        error: decision.blocked_reason ?? null,
        created_at: now(),
        updated_at: now(),
      };
      // Active set first: a crash between the two writes leaves an id without a
      // record (dropped below), never a queued record outside the active set.
      if (job.status === 'queued') {
        active.add(item.id);
        await saveActive();
      }
      await putJson(deps.kv, jobKey(item.id), job);
      if (job.status === 'queued') activeJobs.set(item.id, job);
      result.discovered += 1;
      log('media.discovered', { item_id: item.id, status: job.status, content_kind: decision.content_kind.value, language: decision.language.value, privacy_class: privacyClass, provider: job.provider_id, reason: job.error });
    }
    await saveActive();
    await changes.commit();

    // 2. Advance active jobs, least recently touched first, so stuck jobs
    // cannot starve the rest of the queue.
    // Held jobs are rechecked under their own limit, so they never take a slot from a job that can run.
    const oldest = (list: JobRecord[]) => list.sort((a, b) => a.updated_at.localeCompare(b.updated_at)).slice(0, maxJobs);

    for (const job of [...oldest([...activeJobs.values()]), ...oldest(heldJobs)]) {
      const id = job.item.id;
      const save = async (patch: Partial<JobRecord>) => {
        const updated = { ...job, ...patch, updated_at: now() };
        await putJson(deps.kv, jobKey(id), updated);
        Object.assign(job, updated);
      };
      const finalFail = async (reason: string) => {
        const status = job.status;
        await save({ status: 'failed', attempts: job.attempts + 1, error: reason });
        result.failed += 1;
        log('media.failed', { item_id: id, status, reason });
        await finishTerminal(job);
      };
      const fail = async (reason: string, retryable: boolean, allowFallback = true) => {
        const attempts = job.attempts + 1;
        if (retryable && attempts < maxAttempts) return save({ attempts, error: reason });
        const [next, ...rest] = job.fallback_provider_ids;
        const sttStage = job.status === 'queued' || job.status === 'submitting' || job.status === 'submitted';
        if (allowFallback && next && sttStage) {
          log('media.fallback', { item_id: id, from: job.provider_id, to: next });
          return save({ status: 'queued', provider_id: next, fallback_provider_ids: rest, provider_job_id: null, attempts: 0, error: reason });
        }
        return finalFail(reason);
      };
      const ageMinutes = (Date.parse(now()) - Date.parse(job.updated_at)) / 60_000;
      let committedSegments: number | null = null;

      try {
        const route = job.decision.summary;
        if (job.status === 'submitting') {
          // A previous tick crashed between marking and recording the submit.
          // Wait before resubmitting; the provider may still hold that job.
          if (ageMinutes < SUBMITTING_GRACE_MINUTES) continue;
          await save({ status: 'queued' });
        }
        // With a cached summary only the output write is left: nothing goes to a provider, so the source is not
        // asked again and the outputs go to the folder that was confirmed before the summary was made.
        const cachedSummary = job.status === 'transcribed' ? await deps.kv.get(summaryKey(id)) : null;
        // Check before media or transcript leaves: the job may predate this rule, a stricter setting or a move.
        const confirmLocation = async (): Promise<'ok' | 'gone' | 'stop'> => {
          let gone = false;
          const beforeTranscript = job.status === 'queued' || job.status === 'submitting';
          try {
            job.item = await deps.source.currentItem(job.item);
          } catch (error) {
            // Location not confirmed: send nothing. Only a 404 proves the file is gone; any other failure
            // keeps the job and its transcript for a later tick and does not use up the retry budget.
            if (!isNotFound(error)) {
              const reason = `source: ${errorSummary(error)}`;
              await save({ status: beforeTranscript ? 'queued' : job.status, error: reason });
              log('media.location_pending', { item_id: id, status: job.status, reason });
              return 'stop';
            }
            if (beforeTranscript) {
              await fail(`source: ${errorSummary(error)}`, false, false);
              return 'stop';
            }
            gone = true; // Nothing is sent; the finished transcript is still written, without a summary.
          }
          const privacyClass = privacyClassFor(job.item, registry, deps.privacyFolders);
          const watched = deps.source.isWatched?.(job.item) ?? true;
          if (!gone && (!watched || !registry.policy.external_privacy_classes.includes(privacyClass))) {
            const subject = watched ? `privacy_class ${privacyClass}` : 'a file moved out of the watched folder';
            const reason = `${subject} may not leave for an external ${beforeTranscript ? 'transcription' : 'summary'} provider`;
            // A finished transcript cannot be made again for free: hold the job instead of ending it.
            const held = !beforeTranscript;
            const known = job.status === 'blocked';
            await save({ status: 'blocked', error: reason, held, decision: { ...job.decision, blocked_reason: reason } });
            if (!known) log('media.blocked', { item_id: id, privacy_class: privacyClass, reason });
            if (!held) await finishTerminal(job);
            return 'stop';
          }
          return gone ? 'gone' : 'ok';
        };
        if (job.status === 'blocked') {
          if ((await confirmLocation()) === 'stop') continue;
          // Allowed now (or the source is gone): the next tick goes on from the saved transcript.
          const { blocked_reason: _lifted, ...decision } = job.decision;
          await save({ status: 'transcribed', error: null, decision }); // Still marked held: see the catch below.
          log('media.unblocked', { item_id: id });
          continue;
        }
        let sourceGone = false;
        if (job.status === 'queued' || (job.status === 'transcribed' && cachedSummary === null)) {
          const location = await confirmLocation();
          if (location === 'stop') continue;
          sourceGone = location === 'gone';
        }
        if (job.status === 'queued') {
          const providerId = job.provider_id!;
          const provider = registry.providers[providerId];
          const stt = sttFor(providerId);
          let mediaUrl: string;
          try {
            mediaUrl = await deps.source.mediaUrl(job.item);
          } catch (error) {
            // Source problems (file deleted, link revoked) are not the provider's fault.
            await fail(`source: ${errorSummary(error)}`, isRetryable(error), false);
            continue;
          }
          await save({ status: 'submitting' });
          // Ask again with nothing slow left to do: the file may have moved while the URL was fetched or the state saved.
          if ((await confirmLocation()) !== 'ok') continue;
          const language = job.decision.language.value === 'th' || job.decision.language.value === 'en' ? job.decision.language.value : null;
          const outcome = await stt.submit({ mediaUrl, model: provider.model, language, diarization: job.decision.content_kind.value === 'meeting' });
          if (outcome.kind === 'job') {
            await save({ status: 'submitted', provider_job_id: outcome.jobId, error: null });
          } else {
            await putJson(deps.kv, transcriptKey(id), outcome.transcript);
            await save({ status: 'transcribed', error: null, attempts: 0 });
          }
        } else if (job.status === 'submitted') {
          if (ageMinutes > SUBMITTED_MAX_HOURS * 60) {
            await fail('provider job exceeded the maximum wait', false);
            continue;
          }
          const outcome = await sttFor(job.provider_id!).poll(job.provider_job_id!);
          if (outcome.state === 'failed') {
            await fail(outcome.reason, false);
            continue;
          }
          if (outcome.state === 'pending') continue;
          await putJson(deps.kv, transcriptKey(id), outcome.transcript);
          await save({ status: 'transcribed', error: null, attempts: 0 });
        } else if (job.status === 'transcribed') {
          if (!route) {
            await finalFail('decision has no summary profile');
            continue;
          }
          const transcript = await getJson<Transcript>(deps.kv, transcriptKey(id));
          if (!transcript) {
            await finalFail('transcript missing from state');
            continue;
          }
          // Keep the summary so a failed sink write retries without paying for a new one.
          let summary = cachedSummary;
          if (sourceGone) {
            log('media.summary_skipped', { item_id: id, reason: 'source file is gone' });
          } else if (summary === null) {
            await save({}); // Keep the confirmed folder before the paid call: output retries use it.
            // The save took time, so ask once more right before the transcript leaves.
            const saved = job.item;
            const location = await confirmLocation();
            if (location === 'stop') continue;
            if (location === 'gone' || job.item.parent_id !== saved.parent_id || job.item.name !== saved.name) {
              await save({});
              log('media.location_pending', { item_id: id, status: job.status, reason: 'source changed during the check' });
              continue; // The next tick starts from the new location.
            }
            summary = await deps.summarizer.summarize({ ...route, file_name: job.item.name, transcript });
            try {
              await deps.kv.put(summaryKey(id), summary);
            } catch {
              log('media.summary_not_cached', { item_id: id }); // The outputs can still be written now.
            }
          }
          await deps.sink.write(job.item, buildOutputs(job.item.name, job.decision, job.provider_id, transcript, summary));
          committedSegments = transcript.segments.length;
        }
      } catch (error) {
        if ((job.status === 'transcribed' || job.status === 'blocked') && typeof error === 'object' && error !== null && stateErrors.has(error)) {
          // The state store failed, not the job: a final failure would delete the finished transcript.
          log('media.state_pending', { item_id: id, status: job.status });
          continue;
        }
        if (job.status === 'transcribed' && job.held && isNotFound(error)) {
          // The file and its folder can disappear together. A transcript that was held is never dropped for that.
          await save({ status: 'blocked', error: errorSummary(error) });
          log('media.output_pending', { item_id: id });
          continue;
        }
        await fail(errorSummary(error), isRetryable(error));
        continue;
      }
      if (committedSegments !== null) {
        // A state-store interruption must leave the transcript and cached summary for the next tick.
        await save({ status: 'done', error: null });
        result.done += 1;
        await finishTerminal(job);
        log('media.done', { item_id: id, provider: job.provider_id, segments: committedSegments });
      }
      result.advanced += 1;
    }

    await saveActive();
    result.active = active.size;
    return result;
  } finally {
    if (deps.kv.tryLock) await deps.kv.delete(LOCK_KEY);
  }
}
