import type { Hono } from 'hono'
import { fetchYouTubeInfo, type TranscriptSegment } from '../services/youtube.js'
import { summarizeTranscript, summaryConfigured } from '../services/ai.js'
import { analyzeVideo, generateAiTranscript, geminiConfigured } from '../services/gemini.js'
import { processMoment } from '../services/moments.js'
import { extractiveSummary, type ExtractiveParagraph } from '../services/extractive.js'
import { reflectOnVideo, type ReflectionInput } from '../services/reflect.js'
import type { AppEnv } from '../types.js'

export function youtubeRoutes(app: Hono<AppEnv>) {
  // ---------- YouTube transcripts ----------

  app.get('/api/youtube/:videoId', async (c) => {
    return c.json(await fetchYouTubeInfo(c.req.param('videoId'), { language: c.req.query('lang') || undefined }))
  })

  // Generate a timestamped transcript with Gemini, for videos whose original
  // captions are blocked or absent. The client calls this automatically after a
  // blocked/no_captions result; manual import remains the fallback. Without a
  // Gemini key this answers 503 gemini_not_configured and the client shows the
  // manual fallback instead.
  app.post('/api/youtube/:videoId/transcript', async (c) => {
    const body = await c.req.json<{ url?: string; title?: string; duration?: number }>()
    const videoId = c.req.param('videoId')
    return c.json(
      await generateAiTranscript({
        videoId,
        url: body.url ?? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        title: body.title,
        duration: body.duration,
      }),
    )
  })

  // Store moment: the point made in the seconds before the tap (see moments.ts).
  app.post('/api/youtube/:videoId/moment', async (c) => {
    const body = await c.req.json<{ title?: string; start: number; end: number; transcript?: string }>()
    return c.json(await processMoment({ videoId: c.req.param('videoId'), ...body }))
  })

  app.post('/api/youtube/:videoId/summary', async (c) => {
    const body = await c.req.json<{
      url?: string
      title?: string
      duration?: number
      untimed?: boolean
      segments?: TranscriptSegment[]
      paragraphs?: ExtractiveParagraph[]
    }>()
    const videoId = c.req.param('videoId')
    if (geminiConfigured()) {
      return c.json(
        await analyzeVideo({
          videoId,
          url: body.url ?? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
          title: body.title,
          duration: body.duration,
        }),
      )
    }
    if (summaryConfigured()) {
      return c.json(
        await summarizeTranscript({
          videoId,
          title: body.title,
          segments: body.segments ?? [],
          untimed: body.untimed,
        }),
      )
    }
    // No AI key: return a grounded extractive summary rather than an error.
    return c.json(
      extractiveSummary({
        videoId,
        title: body.title,
        segments: body.segments ?? [],
        paragraphs: body.paragraphs,
        untimed: body.untimed,
      }),
    )
  })

  // ---------- Reflection ----------
  // The browser sends a bounded set of the user's own captures and thoughts.
  // The server returns one connection and one question; it stores nothing.

  app.post('/api/reflect', async (c) => {
    const body = await c.req.json<ReflectionInput>()
    return c.json(await reflectOnVideo(body))
  })
}
