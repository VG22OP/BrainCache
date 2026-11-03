/**
 * Unit tests for the YouTube transcript import parsers, the classified
 * failure cache, the Gemini Interactions response parsing, and the automatic
 * AI transcript fallback (validation, storage, session dedup).
 *
 * No test framework is needed: plain asserts, one process, exit code 1 on any
 * failure. Run from the repo root:
 *
 *   node_modules/.bin/tsx scripts/test-transcript.ts
 *
 * The Dexie-backed cache is swapped for an in-memory store and the provider
 * for a counting stub, so these tests do not touch IndexedDB or the network.
 */
import assert from 'node:assert/strict'
import type { YouTubeTranscript } from '../src/knowledge/models'
import {
  allowAiTranscriptRetry,
  isTranscriptFresh,
  loadTranscript,
  parseImportedTranscriptWithMeta,
  parseSrt,
  parseTimestampedText,
  parseVtt,
  saveAiTranscript,
  saveManualTranscript,
  shouldAttemptAiTranscript,
  transcriptStore,
  youtubeTranscriptProvider,
  type YouTubeInfo,
} from '../src/sources/youtube/transcript'
import { extractInteractionText, validateAiTranscript } from '../server/gemini'

let passed = 0
const failures: string[] = []

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failures.push(name)
    console.error(`FAIL  ${name}`)
    console.error(e instanceof Error ? (e.stack ?? e.message) : e)
  }
}

// ---------- Helpers ----------

function useMemoryStore(): Map<string, YouTubeTranscript> {
  const map = new Map<string, YouTubeTranscript>()
  transcriptStore.get = async (videoId: string) => map.get(videoId)
  transcriptStore.put = async (t: YouTubeTranscript) => {
    map.set(t.videoId, t)
  }
  transcriptStore.delete = async (videoId: string) => {
    map.delete(videoId)
  }
  return map
}

function stubProvider(info: YouTubeInfo): { calls: () => number } {
  let calls = 0
  youtubeTranscriptProvider.fetch = async () => {
    calls++
    return info
  }
  return { calls: () => calls }
}

function makeInfo(overrides: Partial<YouTubeInfo> = {}): YouTubeInfo {
  return {
    videoId: 'test-video',
    segments: [],
    transcriptAvailable: false,
    status: 'blocked',
    tracks: [],
    source: 'youtube',
    hash: 'deadbeef',
    error: 'YouTube blocked the caption download.',
    ...overrides,
  }
}

function okInfo(videoId: string): YouTubeInfo {
  return makeInfo({
    videoId,
    segments: [{ id: 'seg-0', start: 0, duration: 2, text: 'hello' }],
    transcriptAvailable: true,
    status: 'ok',
    error: undefined,
    hash: 'abc123',
  })
}

function makeRow(overrides: Partial<YouTubeTranscript> = {}): YouTubeTranscript {
  return {
    videoId: 'test-video',
    segments: [],
    status: 'blocked',
    tracks: [],
    source: 'youtube',
    fetchedAt: Date.now(),
    hash: 'deadbeef',
    error: 'blocked',
    ...overrides,
  }
}

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

// ---------- Parsers ----------

await test('parseTimestampedText handles bracketed and parenthesized stamps', () => {
  const { segments, skipped } = parseTimestampedText(
    '[00:00] Intro line\n(0:12) Second line\n0:25 Third line\n[00:30]NoSpace',
  )
  assert.equal(segments.length, 4)
  assert.equal(skipped, 0)
  assert.equal(segments[0].start, 0)
  assert.equal(segments[0].text, 'Intro line')
  assert.equal(segments[1].start, 12)
  assert.equal(segments[1].text, 'Second line')
  assert.equal(segments[2].start, 25)
  assert.equal(segments[3].start, 30)
  assert.equal(segments[3].text, 'NoSpace')
  // Ends derived from the next stamp; the last segment keeps unknown (0).
  assert.equal(segments[0].duration, 12)
  assert.equal(segments[3].duration, 0)
})

await test("parseTimestampedText handles YouTube's stamp-then-text copy format", () => {
  const { segments, skipped } = parseTimestampedText('0:00\nWelcome to the video\n0:04\nSecond line')
  assert.equal(segments.length, 2)
  assert.equal(skipped, 0)
  assert.equal(segments[0].text, 'Welcome to the video')
  assert.equal(segments[1].start, 4)
  assert.equal(segments[0].duration, 4)
  assert.equal(segments[1].duration, 0)
})

await test('parseTimestampedText appends continuation lines and counts orphan stamps', () => {
  const { segments, skipped } = parseTimestampedText(
    '0:20 first line\ncontinued words\n0:30\n0:40\nreal text',
  )
  assert.equal(segments.length, 2)
  assert.equal(skipped, 1) // the 0:30 stamp had no text after it
  assert.equal(segments[0].text, 'first line continued words')
  assert.equal(segments[0].duration, 20)
  assert.equal(segments[1].start, 40)
  assert.equal(segments[1].text, 'real text')
})

await test('parseVtt extracts speakers, decodes entities and strips tags', () => {
  const vtt = [
    'WEBVTT',
    '',
    'NOTE this is a comment block',
    '',
    '00:00.000 --> 00:02.000',
    '<v Speaker One>Hello & welcome</v>',
    '',
    '00:02.000 --> 00:04.500',
    'Second <b>cue</b> text',
  ].join('\n')
  const { segments, skipped } = parseVtt(vtt)
  assert.equal(segments.length, 2)
  assert.equal(skipped, 0)
  assert.equal(segments[0].speaker, 'Speaker One')
  assert.equal(segments[0].text, 'Hello & welcome')
  assert.equal(segments[0].duration, 2)
  assert.equal(segments[1].text, 'Second cue text')
  assert.equal(segments[1].duration, 2.5)
})

await test('cue-only VTT without a WEBVTT header is detected and parsed', () => {
  const meta = parseImportedTranscriptWithMeta('00:00.000 --> 00:01.500\nJust the cues, no header')
  assert.equal(meta.format, 'vtt')
  assert.equal(meta.untimed, false)
  assert.equal(meta.segments.length, 1)
  assert.equal(meta.segments[0].text, 'Just the cues, no header')
  assert.equal(meta.segments[0].duration, 1.5)
})

await test('parseSrt strips inline and ASS tags and counts malformed blocks', () => {
  const srt = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '<i>Styled {\\an8}text</i>',
    '',
    '2',
    'not-a-timestamp --> 00:00:06,000',
    'broken block',
    '',
    '3',
    '00:00:04,500 --> 00:00:06,000',
    'Second block',
  ].join('\n')
  const { segments, skipped } = parseSrt(srt)
  assert.equal(segments.length, 2)
  assert.equal(skipped, 1)
  assert.equal(segments[0].text, 'Styled text')
  assert.equal(segments[0].start, 1)
  assert.equal(segments[1].start, 4.5)
  assert.equal(segments[1].text, 'Second block')
})

await test('parseSrt decodes named and numeric entities', () => {
  // Concatenated so the encoded entities stay encoded in the source.
  const encoded = 'Tom &' + 'amp; Jerry &' + '#39;The Mouse&' + '#39; &' + 'quot;quoted&' + 'quot;'
  const { segments } = parseSrt(`00:00:01,000 --> 00:00:02,000\n${encoded}`)
  assert.equal(segments[0].text, `Tom & Jerry 'The Mouse' "quoted"`)
})

await test('plain text imports as untimed segments', () => {
  const meta = parseImportedTranscriptWithMeta('First line\nSecond line\nThird line')
  assert.equal(meta.format, 'text')
  assert.equal(meta.untimed, true)
  assert.equal(meta.segments.length, 3)
  assert.equal(meta.segments[0].start, 0)
  assert.equal(meta.segments[0].text, 'First line')
})

await test('forced format by extension overrides detection', () => {
  const forcedSrt = parseImportedTranscriptWithMeta('00:00:01,000 --> 00:00:02,000\nForced SRT', {
    format: 'srt',
  })
  assert.equal(forcedSrt.format, 'srt')
  assert.equal(forcedSrt.segments.length, 1)

  const forcedVtt = parseImportedTranscriptWithMeta('00:00.000 --> 00:01.000\nForced VTT', {
    format: 'vtt',
  })
  assert.equal(forcedVtt.format, 'vtt')
  assert.equal(forcedVtt.segments.length, 1)

  const forcedTxt = parseImportedTranscriptWithMeta('0:10 stamped', { format: 'txt' })
  assert.equal(forcedTxt.format, 'timestamped')
  assert.equal(forcedTxt.segments[0].start, 10)
})

// ---------- Failure-classification cache ----------

await test('a fresh blocked row is served from cache without a request', async () => {
  const store = useMemoryStore()
  store.set('v1', makeRow({ videoId: 'v1', status: 'blocked', fetchedAt: Date.now() - HOUR }))
  const provider = stubProvider(makeInfo({ videoId: 'v1' }))
  const t = await loadTranscript('v1')
  assert.equal(t.status, 'blocked')
  assert.equal(provider.calls(), 0)
})

await test('an expired blocked row is re-requested and the new row is cached', async () => {
  const store = useMemoryStore()
  store.set('v2', makeRow({ videoId: 'v2', status: 'blocked', fetchedAt: Date.now() - 8 * DAY }))
  const provider = stubProvider(okInfo('v2'))
  const t = await loadTranscript('v2')
  assert.equal(provider.calls(), 1)
  assert.equal(t.status, 'ok')
  assert.equal(store.get('v2')?.status, 'ok')
})

await test('refresh forces a real request despite a fresh cached failure', async () => {
  const store = useMemoryStore()
  store.set('v3', makeRow({ videoId: 'v3', status: 'blocked', fetchedAt: Date.now() }))
  const provider = stubProvider(okInfo('v3'))
  await loadTranscript('v3', { refresh: true })
  assert.equal(provider.calls(), 1)
  assert.equal(store.get('v3')?.status, 'ok')
})

await test('transient failures are retried after an hour', () => {
  assert.equal(isTranscriptFresh(makeRow({ status: 'download_failed', fetchedAt: Date.now() - 30 * 60 * 1000 })), true)
  assert.equal(isTranscriptFresh(makeRow({ status: 'download_failed', fetchedAt: Date.now() - 2 * HOUR })), false)
  assert.equal(isTranscriptFresh(makeRow({ status: 'parse_failed', fetchedAt: Date.now() - 2 * HOUR })), false)
})

await test('no_captions stays cached for about a week', () => {
  assert.equal(isTranscriptFresh(makeRow({ status: 'no_captions', fetchedAt: Date.now() - 6 * DAY })), true)
  assert.equal(isTranscriptFresh(makeRow({ status: 'no_captions', fetchedAt: Date.now() - 8 * DAY })), false)
})

await test('ok rows expire after a day; manual imports never expire', () => {
  assert.equal(isTranscriptFresh(makeRow({ status: 'ok', fetchedAt: Date.now() - 23 * HOUR })), true)
  assert.equal(isTranscriptFresh(makeRow({ status: 'ok', fetchedAt: Date.now() - 25 * HOUR })), false)
  assert.equal(
    isTranscriptFresh(
      makeRow({ status: 'ok', source: 'manual', fetchedAt: Date.now() - 100 * DAY }),
    ),
    true,
  )
})

await test('a manual import replaces a cached failure and changes the version', async () => {
  const store = useMemoryStore()
  store.set('v5', makeRow({ videoId: 'v5', status: 'blocked' }))
  const first = await saveManualTranscript('v5', '[00:01] first version')
  assert.equal(first.status, 'ok')
  assert.equal(first.source, 'manual')
  assert.equal(first.segments.length, 1)
  assert.equal(store.get('v5')?.status, 'ok')

  const second = await saveManualTranscript('v5', '[00:02] second version')
  assert.notEqual(second.hash, first.hash) // dependent summaries can be marked stale
})

await test('saveManualTranscript rejects empty input with a clear message', async () => {
  useMemoryStore()
  await assert.rejects(saveManualTranscript('v6', '   \n  '), /No transcript text was found/)
})

// ---------- AI transcript generation ----------

await test('validateAiTranscript accepts good segments and sorts them', () => {
  const segs = validateAiTranscript(
    { segments: [{ start: 12.5, text: 'second' }, { start: 1, text: 'first' }] },
    { videoId: 'v7', duration: 60 },
  )
  assert.equal(segs.length, 2)
  assert.equal(segs[0].start, 1)
  assert.equal(segs[0].text, 'first')
  assert.equal(segs[1].start, 12.5)
})

await test('validateAiTranscript drops unusable entries but keeps in-range ones', () => {
  const segs = validateAiTranscript(
    {
      segments: [
        { start: -1, text: 'negative start' },
        { start: 5, text: 42 },
        { start: 5, text: '   ' },
        { start: 999, text: 'beyond the video' },
        { start: 63, text: 'inside tolerance' },
        { start: 6, text: 'kept' },
      ],
    },
    { videoId: 'v7', duration: 60 },
  )
  // Negative, mistyped, blank and out-of-range entries are dropped; a stamp
  // within duration + 5s tolerance survives; output follows playback order.
  assert.deepEqual(
    segs.map((s) => s.text),
    ['kept', 'inside tolerance'],
  )
})

await test('validateAiTranscript rejects responses with nothing usable', async () => {
  await assert.rejects(
    async () => validateAiTranscript({ segments: [] }, { videoId: 'v7', duration: 60 }),
    /did not return usable transcript segments/i,
  )
  await assert.rejects(
    async () => validateAiTranscript({}, { videoId: 'v7' }),
    /did not return usable transcript segments/i,
  )
})

await test('saveAiTranscript stores a labelled transcript with derived end times', async () => {
  const store = useMemoryStore()
  const row = await saveAiTranscript('v8', [
    { start: 4, text: 'Second line.' },
    { start: 0, text: 'First line.' },
  ])
  assert.equal(row.status, 'ok')
  assert.equal(row.source, 'ai')
  assert.equal(row.segments.length, 2)
  // Segments are stored in playback order with stable ids.
  assert.equal(row.segments[0].start, 0)
  assert.equal(row.segments[0].text, 'First line.')
  assert.equal(row.segments[0].id, 'seg-0')
  // End times derive from the next segment's start; the last is unknown.
  assert.equal(row.segments[0].duration, 4)
  assert.equal(row.segments[1].duration, 0)
  assert.ok(row.hash)
  assert.equal(store.get('v8')?.source, 'ai')
})

await test('saveAiTranscript rejects an empty generation', async () => {
  useMemoryStore()
  await assert.rejects(async () => saveAiTranscript('v9', []), /empty/i)
})

await test('an AI transcript never expires and is served from cache', async () => {
  const store = useMemoryStore()
  const saved = await saveAiTranscript('v10', [{ start: 1, text: 'kept' }])
  assert.equal(isTranscriptFresh({ ...saved, fetchedAt: Date.now() - 100 * DAY }), true)
  const provider = stubProvider(okInfo('v10'))
  const t = await loadTranscript('v10')
  assert.equal(provider.calls(), 0)
  assert.equal(t.source, 'ai')
  assert.equal(t.segments[0].text, 'kept')
  assert.equal(store.get('v10')?.source, 'ai')
})

await test('automatic AI attempts are deduped per session until retry', () => {
  allowAiTranscriptRetry('v11')
  assert.equal(shouldAttemptAiTranscript('v11'), true)
  assert.equal(shouldAttemptAiTranscript('v11'), false)
  allowAiTranscriptRetry('v11')
  assert.equal(shouldAttemptAiTranscript('v11'), true)
})

// ---------- Gemini Interactions response parsing ----------

await test('extractInteractionText prefers the output_text convenience field', () => {
  assert.equal(extractInteractionText({ output_text: '{"overview":"x"}' }), '{"overview":"x"}')
})

await test('extractInteractionText reads the steps/model_output path', () => {
  const data = {
    id: 'int_1',
    status: 'completed',
    steps: [
      { type: 'thought', summary: [{ type: 'text', text: 'thinking...' }] },
      {
        type: 'model_output',
        content: [{ type: 'text', text: '{"overview":' }, { type: 'text', text: '"y"}' }],
      },
    ],
  }
  assert.equal(extractInteractionText(data), '{"overview":"y"}')
})

await test('extractInteractionText returns null when there is no model output', () => {
  assert.equal(extractInteractionText({ id: 'x', status: 'in_progress', steps: [] }), null)
  assert.equal(extractInteractionText(null), null)
  assert.equal(extractInteractionText('not an object'), null)
})

// ---------- Summary ----------

console.log(`\n${passed} passed, ${failures.length} failed.`)
if (failures.length) {
  console.error(`Failed: ${failures.join(', ')}`)
  process.exit(1)
}
process.exit(0)
