/**
 * Server-side daily log quality helpers:
 * - Bank Template sanitization & round-robin rotation
 * - Optional lightweight Indonesian paraphrasing via Gemini REST API (with safe fallback)
 */

export const MAX_LOG_TEMPLATES = 10
export const MAX_TEMPLATE_FIELD_LEN = 2000
const GEMINI_DEFAULT_MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']
const GEMINI_TIMEOUT_MS = 8000

/**
 * Sanitize and bound user-provided daily log templates (0..10 items).
 */
export function sanitizeLogTemplates(rawTemplates) {
  if (!Array.isArray(rawTemplates)) return []
  const cleaned = []
  for (let i = 0; i < rawTemplates.length && cleaned.length < MAX_LOG_TEMPLATES; i++) {
    const item = rawTemplates[i]
    if (!item || typeof item !== 'object') continue
    const activityLog = String(item.activity_log ?? item.activityLog ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TEMPLATE_FIELD_LEN)
    const lessonLearned = String(item.lesson_learned ?? item.lessonLearned ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TEMPLATE_FIELD_LEN)
    const obstacles = String(item.obstacles ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TEMPLATE_FIELD_LEN)

    if (!activityLog) continue
    const rawId = String(item.id || `tpl-${cleaned.length + 1}`).trim().slice(0, 64)
    cleaned.push({
      id: rawId || `tpl-${cleaned.length + 1}`,
      activity_log: activityLog,
      lesson_learned: lessonLearned,
      obstacles
    })
  }
  return cleaned
}

/**
 * Pick the next template in deterministic round-robin order.
 * Returns null if no valid templates exist.
 */
export function selectRotatedTemplate(rawTemplates, lastTemplateIndex = -1) {
  const templates = sanitizeLogTemplates(rawTemplates)
  if (templates.length === 0) return null

  const prev = Number.isInteger(Number(lastTemplateIndex)) ? Number(lastTemplateIndex) : -1
  const nextIndex = prev < 0 ? 0 : (prev + 1) % templates.length
  return {
    template: templates[nextIndex],
    nextIndex,
    total: templates.length
  }
}

function extractJsonObject(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim())
      } catch {
        return null
      }
    }
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

/**
 * Paraphrase a Monev draft lightly using user's Gemini API key.
 * Always returns `{ ok, draft, paraphrased, error? }` and never throws.
 * If Gemini fails or times out, callers can safely fall back to `draft` (the original text).
 */
export async function paraphraseMonevDraft(draft, geminiApiKey, options = {}) {
  const original = {
    activity_log: String(draft?.activity_log || '').trim(),
    lesson_learned: String(draft?.lesson_learned || '').trim(),
    obstacles: String(draft?.obstacles || '').trim()
  }

  const cleanKey = String(geminiApiKey || '').trim()
  if (!cleanKey) {
    return { ok: false, paraphrased: false, draft: original, error: 'Gemini API Key belum diatur.' }
  }

  if (!original.activity_log) {
    return { ok: false, paraphrased: false, draft: original, error: 'Teks aktivitas kosong.' }
  }

  const preferredModel = String(options.model || process.env.GEMINI_PARAPHRASE_MODEL || '').trim()
  const modelsToTry = Array.from(
    new Set([preferredModel, ...GEMINI_DEFAULT_MODELS].filter(Boolean))
  )
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : GEMINI_TIMEOUT_MS

  const prompt = [
    'Anda adalah asisten penulis log harian magang (Monev Kemnaker RI) dalam Bahasa Indonesia.',
    'Tugas: Parafrase TIPIS teks berikut agar tidak terlihat copy-paste identik, sambil MEMPERTAHANKAN makna, fakta pekerjaan, dan istilah teknis aslinya. Jangan mengarang fakta baru.',
    'Syarat WAJIB:',
    '1. Gunakan Bahasa Indonesia formal-natural, jelas, dan rapi.',
    '2. Setiap kolom (activity_log, lesson_learned, obstacles) WAJIB minimal 105 karakter.',
    '3. Jawab HANYA dalam format JSON valid dengan 3 key persis: {"activity_log": "...", "lesson_learned": "...", "obstacles": "..."}.',
    '',
    'Input JSON:',
    JSON.stringify(original)
  ].join('\n')

  let lastError = 'Gagal memanggil Gemini API.'

  for (const model of modelsToTry) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cleanKey
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.55,
            maxOutputTokens: 1024,
            responseMimeType: 'application/json'
          }
        }),
        signal: controller.signal
      })

      if (!res.ok) {
        let detail = `Gemini HTTP ${res.status}`
        try {
          const errJson = await res.json()
          const msg = errJson?.error?.message
          if (msg) detail = `${detail}: ${String(msg).slice(0, 180)}`
        } catch {
          // ignore parse failure
        }
        lastError = detail
        // Only try fallback model when model is unavailable/deprecated (404)
        if (res.status === 404) {
          continue
        }
        return { ok: false, paraphrased: false, draft: original, error: detail }
      }

      const data = await res.json().catch(() => ({}))
      const rawText = data?.candidates?.[0]?.content?.parts
        ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('')
        .trim()

      const parsed = extractJsonObject(rawText)
      if (!parsed || typeof parsed !== 'object') {
        return {
          ok: false,
          paraphrased: false,
          draft: original,
          error: 'Respons Gemini bukan JSON valid.'
        }
      }

      const nextDraft = {
        activity_log: String(parsed.activity_log || '').replace(/\s+/g, ' ').trim() || original.activity_log,
        lesson_learned:
          String(parsed.lesson_learned || '').replace(/\s+/g, ' ').trim() || original.lesson_learned,
        obstacles: String(parsed.obstacles || '').replace(/\s+/g, ' ').trim() || original.obstacles
      }

      return {
        ok: true,
        paraphrased: true,
        model,
        draft: nextDraft
      }
    } catch (err) {
      const isAbort = err?.name === 'AbortError'
      return {
        ok: false,
        paraphrased: false,
        draft: original,
        error: isAbort
          ? 'Permintaan ke Gemini timeout.'
          : err instanceof Error
            ? err.message
            : 'Gagal memanggil Gemini API.'
      }
    } finally {
      clearTimeout(timer)
    }
  }

  return { ok: false, paraphrased: false, draft: original, error: lastError }
}
