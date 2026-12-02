import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileSink } from '../entry/local-output.js';
import { transcribeCommand } from '../entry/tools.js';

test('transcribe replaces local outputs with owner-only artifacts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'media-output-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const legacy = join(directory, 'recording.transcript.json');
  await writeFile(legacy, '{"previous":"synthetic"}', 'utf8');
  await chmod(legacy, 0o644);
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    metadata: { duration: 10 },
    results: { channels: [{ detected_language: 'en', alternatives: [{ transcript: 'synthetic transcript' }] }] },
  }));

  const result = await transcribeCommand([
    '--url', 'https://example.invalid/recording', '--name', 'recording.mp4',
    '--provider', 'deepgram-nova-3', '--no-summary', '--out', directory,
  ], { DEEPGRAM_API_KEY: 'synthetic' });

  assert.equal(result, 0);
  assert.match(await readFile(legacy, 'utf8'), /synthetic transcript/);
  if (process.platform !== 'win32') {
    for (const output of ['recording.transcript.json', 'recording.transcript.srt']) {
      assert.equal((await stat(join(directory, output))).mode & 0o777, 0o600);
    }
  }
});

test('file sink creates private output directories and files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'media-sink-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'output');
  const sink = new FileSink(root);
  await sink.write({
    id: 'fixture', name: 'recording.mp4', parent_id: 'folder',
    folder_path: '/Meetings/July', mime_type: 'video/mp4', size_bytes: null, duration_seconds: null,
  }, [{ name: 'recording.transcript.json', content: '{}', content_type: 'application/json' }]);

  const output = join(root, 'Meetings', 'July', 'recording.transcript.json');
  assert.equal(await readFile(output, 'utf8'), '{}');
  if (process.platform !== 'win32') {
    for (const folder of [root, join(root, 'Meetings'), join(root, 'Meetings', 'July')]) {
      assert.equal((await stat(folder)).mode & 0o777, 0o700);
    }
    assert.equal((await stat(output)).mode & 0o777, 0o600);
  }
});
