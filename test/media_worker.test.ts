import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configurationProblems, selectKv } from '../core/config.js';
import { errorSummary, isRetryable, ProviderHttpError, requestJson } from '../core/http.js';
import { JOB_RECORD_CONTRACT, runTick, type JobRecord } from '../core/pipeline.js';
import { parsePrivacyFolders } from '../core/privacy.js';
import { joinTokens, segmentWords, toSrt } from '../core/transcript.js';
import type { FetchLike, MediaItem, OutputFile, OutputSink, Transcript } from '../core/types.js';
import { OneDrive, ONEDRIVE_REFRESH_KEY, toMediaItem } from '../sources/onedrive.js';
import { MemoryKv } from '../state/kv.js';
import { normalizeAssemblyAi } from '../stt/assemblyai.js';
import { normalizeAzure } from '../stt/azure.js';
import { normalizeDeepgram } from '../stt/deepgram.js';
import { normalizeElevenLabs } from '../stt/elevenlabs.js';
import { normalizeGladia } from '../stt/gladia.js';
import { normalizeSpeechmatics } from '../stt/speechmatics.js';
import { createGatewaySummarizer, splitLines } from '../summarize/gateway.js';
import { GatewayError } from '@empire/platform-sdk';
import { decideMediaRoute } from '../vendor/media_router.js';

// Synthetic markers: if any of these leaks into state, logs or outputs, a test fails.
const SIGNED_URL = 'https://public.dm.files.1drv.com/SIGNED-DOWNLOAD-MARKER-5531/video.mp4';
const GATEWAY_TOKEN = 'GATEWAY-TOKEN-MARKER-8812';
const PROVIDER_KEY = 'PROVIDER-KEY-MARKER-2290';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Handler = (call: Call) => unknown | Response | undefined;

function fakeFetch(handlers: Array<[RegExp, Handler]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers as HeadersInit).entries());
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { /* keep text */ }
    }
    const call = { url, method: init.method || 'GET', headers, body };
    calls.push(call);
    for (const [pattern, handler] of handlers) {
      if (pattern.test(`${call.method} ${url}`)) {
        const result = handler(call);
        if (result instanceof Response) return result;
        return new Response(JSON.stringify(result ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response('{"error":"unexpected"}', { status: 404 });
  };
  return { fetch: fetchFn, calls };
}

test('Thai tokens join without spaces while English and punctuation stay readable', () => {
  assert.equal(joinTokens(['สวัสดี', 'ครับ', 'Weekly', 'sync', 'นะ', 'ครับ', '.']), 'สวัสดีครับ Weekly sync นะครับ.');
  const segments = segmentWords([
    { start: 0, end: 0.5, speaker: 'S1', text: 'เริ่ม' },
    { start: 0.5, end: 1, speaker: 'S1', text: 'ประชุม' },
    { start: 1.2, end: 2, speaker: 'S2', text: 'ok' },
    { start: 6, end: 7, speaker: 'S2', text: 'next' },
  ]);
  assert.deepEqual(segments.map(segment => [segment.speaker, segment.text]), [['S1', 'เริ่มประชุม'], ['S2', 'ok'], ['S2', 'next']]);
  const srt = toSrt({ provider_id: 'x', language: 'th', duration_seconds: 7, text: '', segments });
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,000\n\[S1\] เริ่มประชุม\n/);
});

test('every STT adapter normalizes into the same transcript shape', () => {
  const speechmatics = normalizeSpeechmatics('speechmatics-enhanced', {
    metadata: { transcription_config: { language: 'th' } },
    results: [
      { type: 'word', start_time: 0, end_time: 0.4, alternatives: [{ content: 'สวัสดี', speaker: 'S1' }] },
      { type: 'word', start_time: 0.4, end_time: 0.8, alternatives: [{ content: 'ครับ', speaker: 'S1' }] },
    ],
  });
  assert.equal(speechmatics.text, 'สวัสดีครับ');
  assert.equal(speechmatics.language, 'th');

  const azure = normalizeAzure('azure-speech-batch', {
    durationInTicks: 50_000_000,
    recognizedPhrases: [{ offsetInTicks: 10_000_000, durationInTicks: 20_000_000, speaker: 1, locale: 'th-TH', nBest: [{ display: 'ทดสอบ' }] }],
  });
  assert.deepEqual(azure.segments[0], { start: 1, end: 3, speaker: 'S1', text: 'ทดสอบ' });
  assert.equal(azure.duration_seconds, 5);
  assert.equal(azure.language, 'th');

  const eleven = normalizeElevenLabs('elevenlabs-scribe-v2', {
    language_code: 'eng',
    words: [
      { text: 'Hello', start: 0, end: 0.3, type: 'word', speaker_id: 'speaker_0' },
      { text: ' ', start: 0.3, end: 0.35, type: 'spacing' },
      { text: 'team', start: 0.35, end: 0.6, type: 'word', speaker_id: 'speaker_0' },
    ],
  });
  assert.equal(eleven.text, 'Hello team');
  assert.equal(eleven.segments[0].speaker, 'S0');

  const gladia = normalizeGladia('gladia', { result: { metadata: { audio_duration: 9 }, transcription: { languages: ['th'], utterances: [{ start: 1, end: 2, speaker: 0, text: ' ทดลอง ' }] } } });
  assert.deepEqual(gladia.segments[0], { start: 1, end: 2, speaker: 'S1', text: 'ทดลอง' });

  const assembly = normalizeAssemblyAi('assemblyai-universal', { language_code: 'en_us', audio_duration: 4, utterances: [{ start: 1500, end: 3000, speaker: 'A', text: 'Hi' }] });
  assert.deepEqual(assembly.segments[0], { start: 1.5, end: 3, speaker: 'A', text: 'Hi' });
  assert.equal(assembly.language, 'en');

  const deepgram = normalizeDeepgram('deepgram-nova-3', { metadata: { duration: 3 }, results: { channels: [{ detected_language: 'en' }], utterances: [{ start: 0, end: 1, speaker: 1, transcript: 'yes' }] } });
  assert.deepEqual(deepgram.segments[0], { start: 0, end: 1, speaker: 'S2', text: 'yes' });
});

test('provider HTTP errors never carry URLs, bodies or keys', async () => {
  const { fetch } = fakeFetch([[/./, () => new Response(`bad ${SIGNED_URL} ${PROVIDER_KEY}`, { status: 400 })]]);
  await assert.rejects(
    requestJson(fetch, SIGNED_URL, { headers: { Authorization: PROVIDER_KEY } }, { label: 'speechmatics' }),
    (error: unknown) => error instanceof ProviderHttpError && error.message === 'speechmatics request failed with HTTP 400' && !error.retryable,
  );
});

test('OneDrive items map to media metadata and skip folders, deleted and non-media files', () => {
  const item = toMediaItem({
    id: 'A1', name: 'Weekly Meeting Recording.mp4', size: 10,
    file: { mimeType: 'video/mp4' }, parentReference: { id: 'P1', path: '/drive/root:/Transcribe/Meetings' }, video: { duration: 61_400 },
  });
  assert.deepEqual(item, {
    id: 'A1', name: 'Weekly Meeting Recording.mp4', parent_id: 'P1', folder_path: '/Transcribe/Meetings',
    mime_type: 'video/mp4', size_bytes: 10, duration_seconds: 61,
  });
  assert.equal(toMediaItem({ id: 'B', name: 'notes.md', file: { mimeType: 'text/markdown' } }), null);
  assert.equal(toMediaItem({ id: 'C', name: 'x.mp4', deleted: {}, file: { mimeType: 'video/mp4' } }), null);
  assert.equal(toMediaItem({ id: 'D', name: 'folder' }), null);
});

function oneDriveHandlers(deltaItems: unknown[]): Array<[RegExp, Handler]> {
  let refresh = 0;
  return [
    [/POST https:\/\/login\.microsoftonline\.com\/consumers\/oauth2\/v2\.0\/token/, () => ({ access_token: 'graph-access', refresh_token: `rotated-${++refresh}` })],
    [/GET .*\/delta\?token=latest/, () => ({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR1' })],
    [/GET .*token=CURSOR1/, () => ({ value: deltaItems, '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR2' })],
    [/GET .*token=CURSOR2/, () => ({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR2' })],
    [/GET .*\/me\/drive\/items\/V1\?\$select=/, call => (call.url.includes('downloadUrl') ? { id: 'V1', '@microsoft.graph.downloadUrl': SIGNED_URL } : { id: 'V1', name: deltaItems.map(item => (item as { name: string }).name)[0], parentReference: { id: 'P1' } })],
    [/GET .*\/me\/drive\/items\/P1\?\$select=/, () => ({ id: 'P1', name: 'Meetings', parentReference: { path: '/drive/root:/Transcribe' } })],
    [/PUT .*\/me\/drive\/items\/P1:/, () => ({ id: 'out' })],
  ];
}

// Like real delta responses, parentReference carries no path; the worker resolves it.
const MEETING_ITEM = {
  id: 'V1', name: 'CuteERP Weekly Meeting-Meeting Recording.mp4', size: 1000,
  file: { mimeType: 'video/mp4' }, parentReference: { id: 'P1' }, video: { duration: 3_600_000 },
};

test('OneDrive confirms file upload with a completed response and a drive item ID', async () => {
  let upload = () => Response.json({ id: 'pending' }, { status: 202 });
  const { fetch } = fakeFetch([
    [/PUT .*\/me\/drive\/items\/P1:/, () => upload()],
    ...oneDriveHandlers([]),
  ]);
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
  const drive = new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' });
  const file = { name: 'fixture.transcript.json', content: 'fixture', content_type: 'application/json' };
  await assert.rejects(drive.writeFile('P1', file), { status: 202, retryable: true });
  upload = () => Response.json({ id: '' });
  await assert.rejects(drive.writeFile('P1', file), { status: 200, retryable: true });
  upload = () => Response.json({ id: 'committed' }, { status: 201 });
  await drive.writeFile('P1', file);
});

test('pipeline runs OneDrive → Speechmatics → gateway summary → OneDrive without storing the signed URL', async () => {
  const smResult = {
    metadata: { transcription_config: { language: 'auto' } },
    results: [
      { type: 'word', start_time: 0, end_time: 0.5, alternatives: [{ content: 'สรุป', speaker: 'S1' }] },
      { type: 'word', start_time: 0.5, end_time: 1, alternatives: [{ content: 'งาน', speaker: 'S1' }] },
    ],
  };
  let polls = 0;
  const { fetch, calls } = fakeFetch([
    ...oneDriveHandlers([MEETING_ITEM]),
    [/POST https:\/\/asr\.api\.speechmatics\.com\/v2\/jobs$/, () => ({ id: 'SMJOB' })],
    [/GET .*\/v2\/jobs\/SMJOB\/transcript/, () => smResult],
    [/GET .*\/v2\/jobs\/SMJOB$/, () => ({ job: { status: ++polls > 1 ? 'done' : 'running', duration: 3600 } })],
    [/POST https:\/\/gateway\.test\/api\/ai\/generate/, () => ({ status: 'success', content: '## สรุปภาพรวม\nคุยเรื่องงาน [00:00:00]' })],
  ]);
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'initial-refresh');
  const logs: string[] = [];
  const env = { SPEECHMATICS_API_KEY: PROVIDER_KEY };
  const drive = new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' });
  const written: OutputFile[] = [];
  const sink: OutputSink = { id: 'test', async write(_item: MediaItem, files: OutputFile[]) { written.push(...files); } };
  const deps = {
    source: drive, sink, kv, env, fetch,
    summarizer: createGatewaySummarizer({ baseUrl: 'https://gateway.test', token: GATEWAY_TOKEN, fetch }),
    log: (event: string, fields = {}) => logs.push(JSON.stringify({ event, ...fields })),
  };

  // Tick 1: first run starts from "now" and processes nothing.
  assert.equal((await runTick(deps)).discovered, 0);
  // Tick 2: the new meeting is routed and submitted with the signed URL.
  const second = await runTick(deps);
  assert.equal(second.discovered, 1);
  const submit = calls.find(call => call.method === 'POST' && call.url.endsWith('/v2/jobs'))!;
  const config = JSON.parse(String((submit.body as FormData).get('config')));
  assert.equal(config.fetch_data.url, SIGNED_URL);
  assert.equal(config.transcription_config.diarization, 'speaker');
  assert.equal(config.transcription_config.language, 'auto');
  // Ticks 3–5: pending poll, then transcribed, then summarized and written.
  await runTick(deps);
  await runTick(deps);
  const last = await runTick(deps);
  assert.equal(last.done, 1);
  assert.equal(last.active, 0);

  const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.equal(job.status, 'done');
  assert.equal(job.item.folder_path, '/Transcribe/Meetings');
  assert.equal(job.decision.content_kind.reasons[0], 'folder matches meeting');
  assert.equal(job.provider_id, 'speechmatics-enhanced');
  assert.deepEqual(written.map(file => file.name), [
    'CuteERP Weekly Meeting-Meeting Recording.summary.md',
    'CuteERP Weekly Meeting-Meeting Recording.transcript.srt',
    'CuteERP Weekly Meeting-Meeting Recording.transcript.json',
  ]);
  assert.match(written[0].content, /สรุปงาน|สรุปภาพรวม/);
  const gatewayCall = calls.find(call => call.url.includes('/api/ai/generate'))!;
  assert.equal((gatewayCall.body as any).route, 'media-summary-meeting');
  assert.equal((gatewayCall.body as any).privacy_class, 'internal');

  // Rotated refresh token persisted; no secret or signed URL in state, logs or outputs.
  assert.match((await kv.get(ONEDRIVE_REFRESH_KEY))!, /^rotated-/);
  const everything = JSON.stringify([...kv.data.entries()]) + logs.join('\n') + JSON.stringify(written);
  for (const marker of ['SIGNED-DOWNLOAD-MARKER', GATEWAY_TOKEN, PROVIDER_KEY]) assert.equal(everything.includes(marker), false, marker);
});

async function privacyTick(items: Array<Partial<MediaItem> & { id: string }>, setting?: string, seed?: (kv: MemoryKv) => Promise<void>, currentItem = async (item: MediaItem) => item) {
  const submitted: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const kv = new MemoryKv();
  await seed?.(kv);
  const result = await runTick({
    source: {
      id: 'fixture',
      async listChanges() {
        return { items: items.map(item => ({ name: 'holiday.mp4', parent_id: 'P', folder_path: '/Transcribe', mime_type: 'video/mp4', size_bytes: 1, duration_seconds: 600, ...item })), async commit() {} };
      },
      currentItem,
      async mediaUrl(item) { return `https://media.test/${item.id}`; },
    },
    sink: { id: 'noop', async write() {} },
    summarizer: { summarize: async () => 'summary' },
    kv, env: { SPEECHMATICS_API_KEY: 'k' },
    fetch: async () => { throw new Error('unexpected network call'); },
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    maxJobsPerTick: 50,
    privacyFolders: parsePrivacyFolders(setting),
    sttFactory: id => ({
      id,
      async submit(request) { submitted.push(request.mediaUrl.split('/').pop()!); return { kind: 'job', jobId: 'J' }; },
      async poll() { return { state: 'pending' }; },
    }),
  });
  const job = async (id: string) => JSON.parse((await kv.get(`job:${id}`))!) as JobRecord;
  return { result, submitted, logs, job };
}

test('an unmapped file is private and is blocked before any provider call', async () => {
  const { result, submitted, logs, job } = await privacyTick([
    { id: 'plain' },
    { id: 'clip', folder_path: '/Transcribe/Content' },
    { id: 'long', duration_seconds: 7200 }, // only guessed to be a meeting
  ]);
  assert.deepEqual(submitted, []);
  assert.equal(result.active, 0);
  for (const id of ['plain', 'clip', 'long']) {
    const record = await job(id);
    assert.equal(record.status, 'blocked');
    assert.equal(record.error, 'privacy_class private may not leave for an external transcription provider');
    assert.equal(record.provider_id, null);
  }
  assert.equal(logs[0].privacy_class, 'private');
  assert.match(String(logs[0].reason), /privacy_class private/);
});

test('a mapped folder sets the class for its subfolders; the closest folder wins', async () => {
  const { submitted, job } = await privacyTick([
    { id: 'mapped', folder_path: '/transcribe/content/2026' },
    { id: 'sibling', folder_path: '/Transcribe/Content-drafts' },
    { id: 'nested', folder_path: '/Transcribe/Content/Family' },
    { id: 'hr', folder_path: '/Transcribe/Meetings/HR', name: 'Weekly meeting.mp4' },
  ], '/Transcribe/Content/=public; /Transcribe/Content/Family=private;/Transcribe/Meetings/HR=restricted');
  assert.deepEqual(submitted, ['mapped']);
  assert.equal((await job('mapped')).status, 'submitted');
  for (const id of ['sibling', 'nested', 'hr']) assert.equal((await job(id)).status, 'blocked');
  assert.match((await job('hr')).error!, /privacy_class restricted/);
});

test('recognized meetings are still sent without any privacy setting', async () => {
  const { submitted, logs } = await privacyTick([
    { id: 'folder', folder_path: '/Transcribe/Meetings' },
    { id: 'tag', name: 'x [meeting].mp4' },
    { id: 'name', name: 'Weekly sync.mp4' },
  ]);
  assert.deepEqual(submitted.sort(), ['folder', 'name', 'tag']);
  assert.ok(logs.filter(entry => entry.event === 'media.discovered').every(entry => entry.privacy_class === 'internal'));
});

test('a job queued before the privacy rule is blocked instead of submitted', async () => {
  const item: MediaItem = { id: 'old', name: 'holiday.mp4', parent_id: 'P', folder_path: '/Transcribe', mime_type: 'video/mp4', size_bytes: 1, duration_seconds: 600 };
  const { result, submitted, job } = await privacyTick([], undefined, async kv => {
    const decision = decideMediaRoute({ file_name: item.name }, { env: { SPEECHMATICS_API_KEY: 'k' } });
    const at = '2026-12-03T03:00:00.000Z';
    await kv.put('jobs:active', JSON.stringify([item.id]));
    await kv.put('job:old', JSON.stringify({
      contract: JOB_RECORD_CONTRACT, item, status: 'queued', decision, provider_id: 'speechmatics-enhanced',
      fallback_provider_ids: [], provider_job_id: null, attempts: 0, error: null, created_at: at, updated_at: at,
    } satisfies JobRecord));
  });
  assert.deepEqual(submitted, []);
  assert.equal(result.active, 0);
  assert.equal((await job('old')).status, 'blocked');
  assert.match((await job('old')).error!, /privacy_class private/);
});

test('a file whose folder became restricted after discovery is blocked by its current folder', async () => {
  const { submitted, job } = await privacyTick([{ id: 'moved', folder_path: '/Transcribe/Content' }],
    '/Transcribe/Content=public;/Transcribe/Private=restricted', undefined,
    async item => ({ ...item, folder_path: '/Transcribe/Private' }));
  assert.deepEqual(submitted, []);
  assert.equal((await job('moved')).status, 'blocked');
  assert.equal((await job('moved')).item.folder_path, '/Transcribe/Private');
});

test('nothing is sent while the current location cannot be confirmed', async () => {
  const unavailable = async () => { throw new ProviderHttpError('microsoft-graph', 503, true); };
  const { submitted, job } = await privacyTick([{ id: 'a', folder_path: '/Transcribe/Content' }], '/=public', undefined, unavailable);
  assert.deepEqual(submitted, []);
  assert.equal((await job('a')).status, 'queued');
  assert.equal((await job('a')).attempts, 0); // waiting does not use up the retry budget

  const fixture = await outputJob(new MemoryKv());
  await runTick({ ...fixture.deps, source: { ...fixture.deps.source, currentItem: unavailable } });
  assert.deepEqual([fixture.summaries(), fixture.writes()], [0, 0]);
});

test('a cached summary is written to the last confirmed folder without asking the source again', async () => {
  for (const sinkId of ['fixture', 'file']) { // next to the source, and outside it
    const kv = new MemoryKv();
    const fixture = await outputJob(kv);
    const folders: string[] = [];
    let folder = { parent_id: 'P-new', folder_path: '/Transcribe/New' };
    let lookups = 0;
    const deps = {
      ...fixture.deps,
      source: { ...fixture.deps.source, async currentItem(item: MediaItem) { lookups += 1; return { ...item, ...folder }; } },
      sink: {
        id: sinkId,
        async write(item: MediaItem) {
          folders.push(`${item.parent_id}:${item.folder_path}`);
          if (folders.length === 1) throw new ProviderHttpError('microsoft-graph', 503, true);
        },
      },
    };
    await runTick(deps);
    folder = { parent_id: 'P-other', folder_path: '/Personal' }; // moved out after the failed write
    await runTick(deps);
    assert.deepEqual(folders, ['P-new:/Transcribe/New', 'P-new:/Transcribe/New']);
    assert.deepEqual([lookups, fixture.summaries()], [2, 1]); // both before the summary
    assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'done');
  }
});

test('a transcribed job keeps its transcript while its location is unconfirmed, then finishes', async () => {
  const kv = new MemoryKv();
  const fixture = await outputJob(kv);
  const unresolved = async () => { throw new Error('OneDrive returned no current location'); };
  const waiting = { ...fixture.deps, source: { ...fixture.deps.source, currentItem: unresolved } };
  for (let tick = 0; tick < 7; tick += 1) await runTick(waiting); // more than maxAttempts
  assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'transcribed');
  assert.ok(await kv.get('transcript:V1'));
  assert.deepEqual([fixture.summaries(), fixture.writes()], [0, 0]);
  await runTick(fixture.deps);
  assert.deepEqual([fixture.summaries(), fixture.writes()], [1, 1]);
});

test('OneDrive keeps its cursor while a folder is unconfirmed and stores it as a plain URL', async () => {
  let folder: Record<string, unknown> = { id: 'P9', name: 'Later' };
  const file = (id: string, parent: string) => ({ id, name: `${id}.mp4`, file: { mimeType: 'video/mp4' }, parentReference: { id: parent } });
  const { fetch } = fakeFetch([
    [/GET .*\/me\/drive\/items\/P9\?/, () => folder],
    ...oneDriveHandlers([file('late', 'P9'), file('V1', 'P1')]),
  ]);
  const cursor = (name: string) => `https://graph.microsoft.com/v1.0/me/drive/root/delta?token=${name}`;
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
  await kv.put('onedrive:delta_link', cursor('CURSOR1'));
  const drive = new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' });
  const partial = await drive.listChanges(); // the unresolved file is left out, the others are not held up
  assert.deepEqual([partial.items.map(item => item.id), partial.unresolved], [['V1'], 1]);
  await partial.commit();
  assert.equal(await kv.get('onedrive:delta_link'), cursor('CURSOR1'));
  folder = { ...folder, parentReference: { path: '/drive/root:/Transcribe' } };
  const changes = await drive.listChanges();
  assert.deepEqual(changes.items.map(item => [item.id, item.folder_path]), [['late', '/Transcribe/Later'], ['V1', '/Transcribe/Meetings']]);
  await changes.commit();
  assert.equal(await kv.get('onedrive:delta_link'), cursor('CURSOR2'));
});

test('OneDrive uses the last delta entry and asks for the file when its folder is gone', async () => {
  const file = (id: string, parent: string) => ({ id, name: `${id}.mp4`, file: { mimeType: 'video/mp4' }, parentReference: { id: parent } });
  const fixture = fakeFetch([
    [/GET .*\/me\/drive\/items\/moved\?/, () => ({ id: 'moved', name: 'moved.mp4', parentReference: { id: 'P1' } })],
    [/GET .*\/me\/drive\/items\/outside\?/, () => ({ id: 'outside', name: 'outside.mp4', parentReference: { id: 'P2' } })],
    [/GET .*\/me\/drive\/items\/P2\?/, () => ({ id: 'P2', name: 'Personal', parentReference: { path: '/drive/root:' } })],
    ...oneDriveHandlers([
      file('repeated', 'P2'), file('removed', 'P1'), file('moved', 'P9'), file('outside', 'P9'), file('deleted', 'P9'),
      file('repeated', 'P1'), { id: 'removed', name: 'removed.mp4', deleted: {} },
    ]),
  ]);
  const fetch: typeof fixture.fetch = async (url, init) => (/\/items\/(P9|deleted)\?/.test(url) ? new Response(null, { status: 404 }) : fixture.fetch(url, init));
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
  await kv.put('onedrive:delta_link', 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR1');
  const { items } = await new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' }).listChanges();
  assert.deepEqual(items.map(item => [item.id, item.folder_path]), [['repeated', '/Transcribe/Meetings'], ['moved', '/Transcribe/Meetings']]);
});

test('a file moved to a restricted folder while its location is saved is not summarized', async () => {
  let folder = '/Transcribe/Meetings';
  class MovingKv extends MemoryKv {
    override async put(key: string, value: string) {
      await super.put(key, value);
      if (armed && key === 'job:V1') folder = '/Transcribe/HR';
    }
  }
  let armed = false;
  const kv = new MovingKv();
  const fixture = await outputJob(kv);
  armed = true;
  await runTick({
    ...fixture.deps,
    privacyFolders: parsePrivacyFolders('/Transcribe/Meetings=internal;/Transcribe/HR=restricted'),
    source: { ...fixture.deps.source, currentItem: async (item: MediaItem) => ({ ...item, folder_path: folder }) },
  });
  assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'blocked');
  assert.deepEqual([fixture.summaries(), fixture.writes()], [0, 0]);
});

test('an output retry after a failed done save goes to the same confirmed folder', async () => {
  let interrupt = true;
  class InterruptedKv extends MemoryKv {
    override async put(key: string, value: string) {
      if (interrupt && key === 'job:V1' && value.includes('"status":"done"')) {
        interrupt = false;
        throw new Error('fixture state write interrupted');
      }
      return super.put(key, value);
    }
  }
  const fixture = await outputJob(new InterruptedKv());
  const parents: string[] = [];
  const deps = {
    ...fixture.deps,
    source: { ...fixture.deps.source, currentItem: async (item: MediaItem) => ({ ...item, parent_id: 'P-new' }) },
    sink: { id: 'fixture', async write(item: MediaItem) { parents.push(item.parent_id); } },
  };
  await assert.rejects(runTick(deps), /interrupted/);
  await runTick(deps);
  assert.deepEqual(parents, ['P-new', 'P-new']);
  assert.equal(fixture.summaries(), 1);
});

test('a job whose file left the watched folder is blocked before transcription and before summary', async () => {
  const { fetch, calls } = fakeFetch([
    [/GET .*\/me\/drive\/items\/V1\?/, () => ({ id: 'V1', name: MEETING_ITEM.name, parentReference: { id: 'P2' } })],
    [/GET .*\/me\/drive\/items\/P2\?/, () => ({ id: 'P2', name: 'Meetings', parentReference: { path: '/drive/root:/Personal' } })],
    ...oneDriveHandlers([]),
  ]);
  for (const status of ['queued', 'transcribed'] as const) {
    const kv = new MemoryKv();
    const fixture = await outputJob(kv);
    await kv.put('job:V1', JSON.stringify({ ...JSON.parse((await kv.get('job:V1'))!), status }));
    await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
    await runTick({ ...fixture.deps, source: new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' }) });
    const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
    assert.equal(job.status, 'blocked');
    assert.match(job.error!, /moved out of the watched folder/);
    assert.equal(Boolean(await kv.get('transcript:V1')), status === 'transcribed');
    assert.deepEqual([fixture.summaries(), fixture.writes()], [0, 0]);
  }
  assert.ok(calls.every(call => !call.url.includes('downloadUrl')));
});

test('OneDrive does not report a file as deleted when only its folder is missing', async () => {
  const fixture = fakeFetch([
    [/GET .*\/me\/drive\/items\/F1\?/, () => ({ id: 'F1', name: 'new.mp4', parentReference: { id: 'P9' } })],
    ...oneDriveHandlers([]),
  ]);
  const fetch: typeof fixture.fetch = async (url, init) => (/\/items\/P9\?/.test(url) ? new Response(null, { status: 404 }) : fixture.fetch(url, init));
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
  const drive = new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' });
  const item: MediaItem = { id: 'F1', name: 'old.mp4', parent_id: 'P0', folder_path: '/Old', mime_type: 'video/mp4', size_bytes: 1, duration_seconds: 1 };
  await assert.rejects(drive.currentItem(item), /no current location/);
});

test('OneDrive resolves the current folder and keeps percent signs in folder names', async () => {
  let folder = { id: 'P9', name: 'A%20B', parentReference: { path: '/drive/root:/My%20Files' } };
  const { fetch } = fakeFetch([
    [/GET .*\/me\/drive\/items\/F1\?/, () => ({ id: 'F1', name: 'new.mp4', parentReference: { id: 'P9' } })],
    [/GET .*\/me\/drive\/items\/F2\?/, () => ({ id: 'F2' })],
    [/GET .*\/me\/drive\/items\/P9\?/, () => folder],
    ...oneDriveHandlers([]),
  ]);
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'fixture-refresh');
  const drive = new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' });
  const item: MediaItem = { id: 'F1', name: 'old.mp4', parent_id: 'P0', folder_path: '/Old', mime_type: 'video/mp4', size_bytes: 1, duration_seconds: 1 };
  assert.deepEqual(await drive.currentItem(item), { ...item, name: 'new.mp4', parent_id: 'P9', folder_path: '/My Files/A%20B' });
  folder = { ...folder, name: '100%' };
  assert.equal(await drive.folderPath('P9'), '/My Files/100%');
  await assert.rejects(drive.currentItem({ ...item, id: 'F2' }), /no current location/);
  folder = { id: 'P9', name: 'Private' } as typeof folder; // incomplete metadata is not the drive root
  await assert.rejects(drive.currentItem(item), /no current location/);
  folder = { id: 'P9', name: 'root', root: {} } as unknown as typeof folder;
  assert.equal(await drive.folderPath('P9'), '/');
});

test('finished work is still written after the source is deleted', async () => {
  const gone = async () => { throw new ProviderHttpError('microsoft-graph', 404, false); };
  for (const cached of [true, false]) {
    const kv = new MemoryKv();
    const fixture = await outputJob(kv);
    if (cached) await kv.put('summary:V1', 'cached summary');
    let types: string[] = [];
    await runTick({
      ...fixture.deps,
      source: { ...fixture.deps.source, currentItem: gone },
      sink: { id: 'file', async write(_item: MediaItem, files: OutputFile[]) { types = files.map(file => file.name.split('.').slice(-2).join('.')); } },
    });
    // Without a cached summary the transcript is kept, but it is not sent to the summary provider.
    assert.deepEqual(types, [...(cached ? ['summary.md'] : []), 'transcript.srt', 'transcript.json']);
    assert.equal(fixture.summaries(), 0);
    assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'done');
  }
});

test('a transcribed job under a stricter setting keeps its transcript and finishes once the class is set', async () => {
  const kv = new MemoryKv();
  const fixture = await outputJob(kv);
  const strict = { ...fixture.deps, privacyFolders: parsePrivacyFolders('/=private') };
  for (let tick = 0; tick < 7; tick += 1) await runTick(strict); // more than maxAttempts
  const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.equal(job.status, 'blocked');
  assert.equal(job.error, 'privacy_class private may not leave for an external summary provider');
  assert.ok(await kv.get('transcript:V1'));
  assert.deepEqual([fixture.summaries(), fixture.writes(), fixture.reported.length], [0, 0, 0]);

  const allowed = { ...fixture.deps, privacyFolders: parsePrivacyFolders('/=internal') };
  await runTick(allowed);
  await runTick(allowed);
  const done = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.deepEqual([done.status, done.error, done.decision.blocked_reason], ['done', null, undefined]);
  assert.deepEqual([fixture.summaries(), fixture.writes()], [1, 1]);
  assert.equal(await kv.get('transcript:V1'), null);
  assert.deepEqual(JSON.parse((await kv.get('jobs:active'))!), []);
});

test('a blocked transcript survives a failed state write while the block is lifted', async () => {
  let interrupt = false;
  class InterruptedKv extends MemoryKv {
    override async put(key: string, value: string) {
      if (interrupt && key === 'job:V1') {
        interrupt = false;
        throw new Error('fixture state write interrupted');
      }
      return super.put(key, value);
    }
  }
  const kv = new InterruptedKv();
  const fixture = await outputJob(kv);
  await runTick({ ...fixture.deps, privacyFolders: parsePrivacyFolders('/=private') });
  interrupt = true;
  await runTick(fixture.deps);
  assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'blocked');
  assert.ok(await kv.get('transcript:V1'));
  await runTick(fixture.deps);
  await runTick(fixture.deps);
  assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'done');
});

test('blocked transcripts do not take the slots of jobs that can run', async () => {
  const kv = new MemoryKv();
  const fixture = await outputJob(kv);
  const deps = { ...fixture.deps, maxJobsPerTick: 1, privacyFolders: parsePrivacyFolders('/=private') };
  await runTick(deps);
  const blocked = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  const other = { ...blocked, item: { ...blocked.item, id: 'V2' }, status: 'transcribed', held: undefined, updated_at: '2026-12-04T00:00:00.000Z' };
  await kv.put('job:V2', JSON.stringify(other));
  await kv.put('transcript:V2', (await kv.get('transcript:V1'))!);
  await kv.put('summary:V2', 'cached summary');
  await kv.put('jobs:active', JSON.stringify(['V1', 'V2']));
  assert.equal((await runTick(deps)).done, 1);
  assert.ok(await kv.get('transcript:V1'));
});

test('a file moved while its URL is fetched or its state is saved is not sent to transcription', async () => {
  for (const during of ['download URL', 'state save'] as const) {
    let folder = '/Transcribe/Meetings';
    class MovingKv extends MemoryKv {
      override async put(key: string, value: string) {
        await super.put(key, value);
        if (during === 'state save' && key === 'job:V1' && value.includes('"status":"submitting"')) folder = '/Transcribe/HR';
      }
    }
    const kv = new MovingKv();
    const fixture = await outputJob(kv);
    await kv.put('job:V1', JSON.stringify({ ...JSON.parse((await kv.get('job:V1'))!), status: 'queued' }));
    await kv.delete('transcript:V1');
    let submits = 0;
    await runTick({
      ...fixture.deps,
      privacyFolders: parsePrivacyFolders('/Transcribe/Meetings=internal;/Transcribe/HR=restricted'),
      source: {
        ...fixture.deps.source,
        currentItem: async (item: MediaItem) => ({ ...item, folder_path: folder }),
        async mediaUrl() { if (during === 'download URL') folder = '/Transcribe/HR'; return 'https://media.test/V1'; },
      },
      sttFactory: id => ({ id, async submit() { submits += 1; return { kind: 'job', jobId: 'J' }; }, async poll() { return { state: 'pending' }; } }),
    });
    const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
    assert.deepEqual([submits, job.status, job.held], [0, 'blocked', false], during);
    assert.equal(job.error, 'privacy_class restricted may not leave for an external transcription provider');
  }
});

test('a location that cannot be confirmed just before transcription leaves the job queued', async () => {
  const kv = new MemoryKv();
  const fixture = await outputJob(kv);
  await kv.put('job:V1', JSON.stringify({ ...JSON.parse((await kv.get('job:V1'))!), status: 'queued' }));
  let lookups = 0;
  await runTick({
    ...fixture.deps,
    source: {
      ...fixture.deps.source,
      async currentItem(item: MediaItem) { if ((lookups += 1) === 2) throw new ProviderHttpError('microsoft-graph', 503, true); return item; },
      async mediaUrl() { return 'https://media.test/V1'; },
    },
    sttFactory: id => ({ id, async submit() { throw new Error('must not submit'); }, async poll() { return { state: 'pending' }; } }),
  });
  const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.deepEqual([lookups, job.status, job.attempts], [2, 'queued', 0]);
});

test('a held job keeps its transcript when the file and its folder are both gone', async () => {
  const kv = new MemoryKv();
  const fixture = await outputJob(kv);
  await runTick({ ...fixture.deps, privacyFolders: parsePrivacyFolders('/=private') });
  const missing = async () => { throw new ProviderHttpError('microsoft-graph', 404, false); };
  const gone = { ...fixture.deps, source: { ...fixture.deps.source, currentItem: missing }, sink: { id: 'onedrive', write: missing } };
  for (let tick = 0; tick < 8; tick += 1) await runTick(gone);
  assert.notEqual((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'failed');
  assert.ok(await kv.get('transcript:V1'));
  await runTick(fixture.deps);
  await runTick(fixture.deps);
  assert.equal((JSON.parse((await kv.get('job:V1'))!) as JobRecord).status, 'done');
  assert.equal(fixture.writes(), 1);
});

test('an invalid privacy setting is reported by name only', () => {
  const env = { ONEDRIVE_CLIENT_ID: 'c', AI_GATEWAY_URL: 'u', AI_GATEWAY_TOKEN: 't' };
  for (const bad of ['/A=open', 'A=public', '/A', '=public', '/A=public;/a/=private']) {
    assert.deepEqual(configurationProblems({ ...env, MEDIA_PRIVACY_FOLDERS: bad }), ['MEDIA_PRIVACY_FOLDERS is invalid'], bad);
  }
  assert.deepEqual(configurationProblems({ ...env, MEDIA_PRIVACY_FOLDERS: '/A=b=public;/=internal;' }), []);
});

test('a rejected provider falls back to the next ranked provider', async () => {
  // [th] routes to the Thai list, where Speechmatics ranks above ElevenLabs.
  const { fetch } = fakeFetch([
    ...oneDriveHandlers([{ ...MEETING_ITEM, name: 'Weekly Meeting [th].mp4' }]),
    [/POST https:\/\/asr\.api\.speechmatics\.com/, () => new Response('{}', { status: 400 })],
    [/POST https:\/\/api\.elevenlabs\.io\/v1\/speech-to-text/, () => ({ language_code: 'tha', words: [{ text: 'ok', start: 0, end: 1, type: 'word', speaker_id: 'speaker_0' }] })],
  ]);
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'initial-refresh');
  const env = { SPEECHMATICS_API_KEY: 'k', ELEVENLABS_API_KEY: 'k' };
  const deps = {
    source: new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' }),
    sink: { id: 'noop', async write() {} },
    summarizer: { summarize: async () => 'summary' },
    kv, env, fetch,
  };
  await runTick(deps);
  await runTick(deps); // speechmatics 400 → fallback queued
  let job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.equal(job.status, 'queued');
  assert.match(job.error || '', /speechmatics-enhanced request failed with HTTP 400/);
  assert.equal(job.provider_id, 'elevenlabs-scribe-v2');
  await runTick(deps); // elevenlabs answers synchronously
  job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
  assert.equal(job.status, 'transcribed');
});

async function outputJob(kv: MemoryKv) {
  const item = toMediaItem(MEETING_ITEM)!;
  const env = { SPEECHMATICS_API_KEY: 'fixture-only' };
  const decision = decideMediaRoute({ file_name: item.name, folder_path: item.folder_path }, { env });
  const at = '2026-12-03T03:00:00.000Z';
  const job: JobRecord = {
    contract: JOB_RECORD_CONTRACT, item, status: 'transcribed', decision,
    provider_id: 'speechmatics-enhanced', fallback_provider_ids: [], provider_job_id: null,
    attempts: 0, error: null, created_at: at, updated_at: at,
  };
  await kv.put('jobs:active', JSON.stringify([item.id]));
  await kv.put(`job:${item.id}`, JSON.stringify(job));
  await kv.put(`transcript:${item.id}`, JSON.stringify({
    provider_id: 'speechmatics-enhanced', language: 'th', duration_seconds: 0,
    text: 'fixture transcript', segments: [],
  } satisfies Transcript));
  let writes = 0;
  let summaries = 0;
  const reported: string[] = [];
  const deps = {
    source: {
      id: 'fixture', async listChanges() { return { items: [], async commit() {} }; },
      async currentItem(item: MediaItem) { return item; },
      async mediaUrl() { throw new Error('unexpected provider submission'); },
    },
    sink: { id: 'fixture', async write() { writes += 1; } },
    summarizer: { async summarize() { summaries += 1; return 'fixture summary'; } },
    kv, env, fetch: async () => { throw new Error('unexpected network call'); },
    now: () => new Date(at),
    onOutputCommitted: async (timestamp: string) => { reported.push(timestamp); },
  };
  return { deps, at, reported, writes: () => writes, summaries: () => summaries };
}

test('interrupted terminal state write leaves material for a safe output retry', async () => {
  let interrupt = true;
  class InterruptedKv extends MemoryKv {
    override async put(key: string, value: string) {
      if (interrupt && key === 'job:V1' && JSON.parse(value).status === 'done') {
        interrupt = false;
        throw new Error('fixture state write interrupted');
      }
      return super.put(key, value);
    }
  }
  const kv = new InterruptedKv();
  const fixture = await outputJob(kv);
  await assert.rejects(runTick(fixture.deps), /state write interrupted/);
  assert.equal(JSON.parse((await kv.get('job:V1'))!).status, 'transcribed');
  assert.ok(await kv.get('transcript:V1'));
  assert.ok(await kv.get('summary:V1'));
  assert.deepEqual(fixture.reported, []);

  const result = await runTick(fixture.deps);
  assert.equal(result.done, 1);
  assert.equal(fixture.writes(), 2);
  assert.equal(fixture.summaries(), 1);
  assert.deepEqual(fixture.reported, [fixture.at]);
  assert.equal(await kv.get('transcript:V1'), null);
  assert.equal(await kv.get('summary:V1'), null);
});

test('one failed state read or write keeps a finished transcript and pays for one summary', async () => {
  for (const broken of ['put job:V1', 'put summary:V1', 'get summary:V1', 'get transcript:V1']) {
    let interrupt = false;
    class InterruptedKv extends MemoryKv {
      private check(step: string) {
        if (!interrupt || step !== broken) return;
        interrupt = false;
        throw new Error('fixture state store interrupted');
      }
      override async get(key: string) {
        this.check(`get ${key}`);
        return super.get(key);
      }
      override async put(key: string, value: string) {
        this.check(`put ${key}`);
        return super.put(key, value);
      }
    }
    const kv = new InterruptedKv();
    const fixture = await outputJob(kv);
    interrupt = true;
    const first = await runTick(fixture.deps);
    assert.equal(interrupt, false, broken);
    assert.equal(first.failed, 0, broken);
    if (broken === 'put summary:V1') {
      assert.equal(first.done, 1); // Only the cache was lost; the outputs were written.
    } else {
      assert.equal(first.done, 0, broken);
      const job = JSON.parse((await kv.get('job:V1'))!) as JobRecord;
      assert.deepEqual([job.status, job.attempts], ['transcribed', 0], broken);
      assert.ok(await kv.get('transcript:V1'), broken);
      assert.equal((await runTick(fixture.deps)).done, 1, broken);
    }
    assert.deepEqual([fixture.summaries(), fixture.writes()], [1, 1], broken);
  }
});

test('receipt or cleanup failure after commit stays terminal and retries without rewriting output', async () => {
  let interrupt = true;
  class InterruptedKv extends MemoryKv {
    override async delete(key: string) {
      if (interrupt && key === 'transcript:V1') {
        interrupt = false;
        throw new Error('fixture cleanup interrupted');
      }
      return super.delete(key);
    }
  }
  const kv = new InterruptedKv();
  const fixture = await outputJob(kv);
  let receiptAttempts = 0;
  const deps = {
    ...fixture.deps,
    onOutputCommitted: async (at: string) => {
      receiptAttempts += 1;
      if (receiptAttempts === 1) throw new Error('fixture receipt unavailable');
      await fixture.deps.onOutputCommitted(at);
    },
  };
  const first = await runTick(deps);
  assert.deepEqual([first.done, first.failed, first.active], [1, 0, 1]);
  assert.equal(JSON.parse((await kv.get('job:V1'))!).status, 'done');
  assert.deepEqual(fixture.reported, []);

  await assert.rejects(runTick({
    ...deps,
    source: { ...deps.source, async listChanges() { throw new Error('fixture source unavailable'); } },
  }), /source unavailable/);
  assert.deepEqual(fixture.reported, [fixture.at]);
  assert.equal(await kv.get('transcript:V1'), null);
  const retry = await runTick(deps);
  assert.deepEqual([retry.done, retry.failed, retry.active], [0, 0, 0]);
  assert.equal(fixture.writes(), 1);
  assert.equal(fixture.summaries(), 1);
  assert.deepEqual(fixture.reported, [fixture.at]);
  assert.equal(await kv.get('transcript:V1'), null);
  assert.equal(await kv.get('summary:V1'), null);
});

test('long transcripts are summarized chunk by chunk before the final pass', async () => {
  const prompts: string[] = [];
  const { fetch } = fakeFetch([[/api\/ai\/generate/, call => {
    prompts.push((call.body as any).prompt_version);
    return { status: 'success', content: 'โน้ต' };
  }]]);
  const segments = Array.from({ length: 40 }, (_, index) => ({ start: index * 10, end: index * 10 + 9, speaker: 'S1', text: 'ข้อความยาว'.repeat(10) }));
  const transcript: Transcript = { provider_id: 'x', language: 'th', duration_seconds: 400, text: '', segments };
  const summarizer = createGatewaySummarizer({ baseUrl: 'https://gateway.test', token: 't', fetch, chunkChars: 2_000 });
  await summarizer.summarize({ profile: 'meeting-minutes', gateway_route: 'media-summary-meeting', prompt_version: 'meeting-minutes-v1', gateway_profile: 'quality', file_name: 'a.mp4', transcript });
  assert.ok(prompts.filter(version => version.endsWith('-chunk')).length >= 2);
  assert.equal(prompts[prompts.length - 1], 'meeting-minutes-v1');
  assert.deepEqual(splitLines('a\nb\nc', 3), ['a\nb', 'c']);
});

test('configuration reports names only and state selection is explicit', () => {
  assert.deepEqual(configurationProblems({}), ['ONEDRIVE_CLIENT_ID is not set', 'AI_GATEWAY_URL is not set', 'AI_GATEWAY_TOKEN is not set']);
  const platform = new MemoryKv();
  const noFetch: FetchLike = async () => new Response('{}');
  assert.equal(selectKv({}, noFetch, platform), platform);
  assert.throws(() => selectKv({ MEDIA_STATE: 'upstash' }, noFetch, platform), /UPSTASH_REDIS_REST_URL is not set/);
  assert.throws(() => selectKv({}, noFetch), /UPSTASH_REDIS_REST_URL is not set/);
});

test('a job left outside the active set is recovered and a held lock skips the tick', async () => {
  const { fetch } = fakeFetch([
    ...oneDriveHandlers([MEETING_ITEM]),
    [/POST https:\/\/asr\.api\.speechmatics\.com\/v2\/jobs$/, () => ({ id: 'SMJOB' })],
  ]);
  const kv = new MemoryKv();
  await kv.put(ONEDRIVE_REFRESH_KEY, 'initial-refresh');
  await kv.put('onedrive:delta_link', 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR1');
  const deps = {
    source: new OneDrive({ clientId: 'client', kv, fetch, rootPath: '/Transcribe' }),
    sink: { id: 'noop', async write() {} },
    summarizer: { summarize: async () => 'summary' },
    kv, env: { SPEECHMATICS_API_KEY: 'k' }, fetch,
    maxJobsPerTick: 0,
  };
  await runTick(deps);
  // Simulate a crash that lost the active set after the job was saved.
  await kv.delete('jobs:active');
  await kv.put('onedrive:delta_link', 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=CURSOR1');
  const recovered = await runTick({ ...deps, maxJobsPerTick: 5 });
  assert.equal(recovered.discovered, 0);
  assert.equal(JSON.parse((await kv.get('job:V1'))!).status, 'submitted');

  await kv.put('lock:tick', '1');
  assert.equal((await runTick(deps)).skipped_locked, true);
});

test('Thai is scored by CER that ignores word spaces; English by WER', async () => {
  const { errorRatePct, metricFor } = await import('../core/metrics.js');
  assert.equal(metricFor('th'), 'cer');
  assert.equal(metricFor('mixed'), 'cer');
  assert.equal(metricFor('en'), 'wer');
  assert.equal(errorRatePct('สวัสดีครับ ทุกคน', 'สวัสดี ครับทุกคน', 'cer'), 0);
  assert.equal(errorRatePct('สวัสดีครับ', 'สวัสดีคับ', 'cer'), 10); // 1 deletion over 10 code points
  assert.equal(errorRatePct('Hello, team.', 'hello team', 'wer'), 0);
  assert.equal(errorRatePct('the quick brown fox', 'the quick fox', 'wer'), 25);
});

test('transcribeAndWait polls async providers until completion', async () => {
  const { transcribeAndWait } = await import('../core/transcribe.js');
  let polls = 0;
  const transcript: Transcript = { provider_id: 'p', language: 'th', duration_seconds: 1, text: 'ok', segments: [] };
  const adapter = {
    id: 'p',
    submit: async () => ({ kind: 'job' as const, jobId: 'J' }),
    poll: async () => (++polls < 3 ? { state: 'pending' as const } : { state: 'completed' as const, transcript }),
  };
  const result = await transcribeAndWait(adapter, { mediaUrl: 'u', model: 'm', language: 'th', diarization: false }, { sleep: async () => undefined });
  assert.equal(result.text, 'ok');
  assert.equal(polls, 3);
});

test('eval results become own_eval and change the routed provider', async () => {
  const { applyOwnEval, parseArgs, summarizeEval } = await import('../entry/tools.js');
  const { DEFAULT_MEDIA_ROUTING_REGISTRY, decideMediaRoute } = await import('../vendor/media_router.js');
  const rows = summarizeEval([
    { provider_id: 'speechmatics-enhanced', language: 'th', error_rate_pct: 9, duration_seconds: 1800, latency_s: 60 },
    { provider_id: 'speechmatics-enhanced', language: 'th', error_rate_pct: 11, duration_seconds: 1800, latency_s: 80 },
    { provider_id: 'gladia', language: 'th', error_rate_pct: 6, duration_seconds: 3600, latency_s: 40 },
    { provider_id: 'gladia', language: 'th', error_rate_pct: null, duration_seconds: null, latency_s: 5 },
  ], DEFAULT_MEDIA_ROUTING_REGISTRY);
  assert.deepEqual(rows.map(row => [row.provider_id, row.error_rate_pct, row.samples, row.failures]), [
    ['gladia', 6, 1, 1],
    ['speechmatics-enhanced', 10, 2, 0],
  ]);
  assert.equal(rows[1].est_cost_usd, 0.4);
  assert.equal(rows[1].metric, 'cer');

  const registry = applyOwnEval(DEFAULT_MEDIA_ROUTING_REGISTRY, rows, '2026-10-08');
  assert.deepEqual(registry.providers['gladia'].own_eval, { evaluated_at: '2026-10-08', sample_count: 1, wer_pct: { th: 6 }, metric: { th: 'cer' } });
  assert.equal(DEFAULT_MEDIA_ROUTING_REGISTRY.providers['gladia'].own_eval, null, 'input registry is not mutated');
  const decision = decideMediaRoute({ file_name: 'x [clip] [th].mp4' }, {
    registry, env: { SPEECHMATICS_API_KEY: 'k', GLADIA_API_KEY: 'k' }, now: new Date('2026-10-09T00:00:00Z'),
  });
  assert.equal(decision.stt?.provider_id, 'gladia');
  assert.equal(decision.stt?.selected_by, 'own_eval');

  assert.deepEqual(parseArgs(['--url', 'u', '--write', '--name', 'a b.mp4']), { url: 'u', write: true, name: 'a b.mp4' });
});

test('gateway errors from the shared SDK keep the old retry rules and leak no body text', async () => {
  const request = { profile: 'meeting-minutes', gateway_route: 'r', prompt_version: 'v1', gateway_profile: 'quality', file_name: 'a.mp4', transcript: { provider_id: 'x', language: 'th', duration_seconds: 1, text: '', segments: [{ start: 0, end: 1, speaker: 'S1', text: 'สวัสดี' }] } } as const;
  const failWith = async (response: () => Response | Promise<Response>) => {
    const summarizer = createGatewaySummarizer({ baseUrl: 'https://gateway.test', token: 't', fetch: async () => response() });
    return summarizer.summarize(request as any).then(() => assert.fail('should fail'), (error: unknown) => error);
  };
  const busy = await failWith(() => new Response('{"error":"SECRET-BODY-MARKER"}', { status: 503 }));
  assert.ok(busy instanceof ProviderHttpError);
  assert.equal(isRetryable(busy), true);
  assert.equal(errorSummary(busy), 'ai-gateway request failed with HTTP 503');
  const rejected = await failWith(() => new Response('{"error":"bad"}', { status: 400 }));
  assert.equal(isRetryable(rejected), false);
  const down = await failWith(() => Promise.reject(new TypeError('connect failed')));
  assert.equal(isRetryable(down), true);
  assert.equal(errorSummary(down), 'ai-gateway request failed with HTTP 0');
  const redirected = await failWith(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } }));
  assert.equal(isRetryable(redirected), false);
  assert.ok(!(busy instanceof GatewayError));
  const overBudget = await failWith(() => Response.json({ run_id: 'r', status: 'budget_exceeded', content: null }));
  assert.equal(errorSummary(overBudget), 'ai-gateway request failed with HTTP 200');
  assert.equal(isRetryable(overBudget), false);
});
