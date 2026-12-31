import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import worker from '../entry/cloudflare.js';
import { recordOutputReceipt } from '../entry/output-receipt.js';
import { transcribeCommand } from '../entry/tools.js';

// The worker has no inbound path to the AI gateway or the speech-to-text providers:
// HTTP only answers a health check, and work starts only from the cron trigger.
test('Cloudflare fetch is health only and never calls out, whatever the request asks for', async () => {
  const realFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = (async () => { outbound += 1; return new Response('{}'); }) as typeof fetch;
  try {
    const response = await worker.fetch();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
    assert.equal(outbound, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Cloudflare GET /healthz answers the status only', async () => {
  const response = await worker.fetch(new Request('https://worker.test/healthz'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(await response.text(), '{"status":"ok"}');
});

test('Cloudflare cron tick fails closed without configuration and names only the missing variables', async () => {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const lines: string[] = [];
  let outbound = 0;
  let scheduled = 0;
  globalThis.fetch = (async () => { outbound += 1; return new Response('{}'); }) as typeof fetch;
  console.log = (line: string) => { lines.push(line); };
  try {
    await worker.scheduled({}, { AI_GATEWAY_TOKEN: 'GATEWAY-TOKEN-MARKER-1' }, { waitUntil: () => { scheduled += 1; } });
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  assert.equal(outbound, 0);
  assert.equal(scheduled, 0);
  const event = JSON.parse(lines[0]!);
  assert.equal(event.event, 'media.config_invalid');
  assert.match(event.problems, /ONEDRIVE_CLIENT_ID is not set/);
  assert.match(event.problems, /AI_GATEWAY_URL is not set/);
  assert.doesNotMatch(lines.join('\n'), /GATEWAY-TOKEN-MARKER/);
});

test('Node entry reports which variables are missing instead of "unexpected error", and exits non-zero', () => {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', MEDIA_STATE: 'file', MEDIA_STATE_PATH: '/nonexistent/state.json' };
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'entry/node.ts', 'once'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.notEqual(run.status, 0);
  const output = run.stdout + run.stderr;
  assert.match(output, /ONEDRIVE_CLIENT_ID is not set/);
  assert.match(output, /AI_GATEWAY_TOKEN is not set/);
  assert.doesNotMatch(output, /unexpected error/);
});

test('manual transcript output records only a successful full batch in a private receipt file', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'media-receipt-'));
  const out = join(tmp, 'outputs');
  const receipt = join(tmp, 'evidence', 'output-receipts.jsonl');
  const blocker = join(out, 'fixture.transcript.json');
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    language_code: 'eng', text: 'synthetic transcript content', words: [],
  })) as typeof fetch;
  try {
    const argv = ['--url', 'https://example.test/input', '--name', 'fixture.mp4',
      '--provider', 'elevenlabs-scribe-v2', '--no-summary', '--out', out];
    const env = { ELEVENLABS_API_KEY: 'fixture-only', MEDIA_OUTPUT_RECEIPT_PATH: receipt };
    await mkdir(blocker, { recursive: true });
    await assert.rejects(transcribeCommand(argv, env));
    await assert.rejects(lstat(receipt), { code: 'ENOENT' });
    await rm(blocker, { recursive: true });

    assert.equal(await transcribeCommand(argv, env), 0);
    assert.equal((await lstat(receipt)).mode & 0o777, 0o600);
    assert.ok((await lstat(join(out, 'fixture.transcript.srt'))).isFile());
    assert.ok((await lstat(join(out, 'fixture.transcript.json'))).isFile());
    const record = JSON.parse(await readFile(receipt, 'utf8'));
    assert.deepEqual(Object.keys(record).sort(), ['completed_at', 'contract']);
    assert.equal(record.contract, 'solo-empire.media-output-receipt.v1');
    assert.equal(new Date(record.completed_at).toISOString(), record.completed_at);

    const alias = join(tmp, 'receipt-alias.jsonl');
    await symlink(receipt, alias);
    await assert.rejects(recordOutputReceipt(alias, record.completed_at));
    assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), record);
  } finally {
    globalThis.fetch = savedFetch;
    await rm(tmp, { recursive: true, force: true });
  }
});
