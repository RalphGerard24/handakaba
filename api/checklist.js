import { GoogleGenerativeAI } from '@google/generative-ai'
import { createClient } from '@supabase/supabase-js'
import { buildChecklistPrompt, validateChecklistResponse } from '../src/lib/checklistPrompt.js'

// Runs on the server only, so GEMINI_API_KEY never reaches the browser.
// Never give that variable a VITE_ prefix: Vite publishes anything that has one.

const DAILY_LIMIT = 3
const MAX_ATTEMPTS = 3
const MAX_PROMPT_LENGTH = 12000 // The template is about 5,000 characters
const TIME_BUDGET_MS = 55000    // Stay inside maxDuration

export const config = { maxDuration: 60 }

/** An error whose message is safe to show to the visitor. */
class PublicError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      throw new PublicError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    }
    sendJson(res, 200, { items: await createChecklist(req) })
  } catch (error) {
    if (error instanceof PublicError) {
      sendJson(res, error.status, { error: error.message, code: error.code })
      return
    }
    // Details stay in the server log
    console.error('Checklist function error:', error)
    sendJson(res, 502, { error: 'The AI service is unavailable', code: 'AI_UNAVAILABLE' })
  }
}

async function createChecklist(req) {
  const { GEMINI_API_KEY, GEMINI_MODEL, VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY } = process.env
  if (!GEMINI_API_KEY || !VITE_SUPABASE_URL || !VITE_SUPABASE_ANON_KEY) {
    console.error('Checklist function is missing an environment variable. See .env.example.')
    throw new PublicError(503, 'NOT_CONFIGURED', 'The AI service is not set up')
  }

  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1]
  if (!token) throw new PublicError(401, 'NOT_SIGNED_IN', 'Please sign in again')

  // Acts as the signed-in user, so row-level security still applies
  const supabase = createClient(VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  })

  const { data: { user }, error: userError } = await supabase.auth.getUser(token)
  if (userError || !user) throw new PublicError(401, 'NOT_SIGNED_IN', 'Please sign in again')

  const [profile, riskScores, usage] = await Promise.all([
    readOwnRow(supabase, 'profiles', user.id),
    readOwnRow(supabase, 'risk_scores', user.id),
    readOwnRow(supabase, 'regenerate_count', user.id)
  ])
  if (!profile || !riskScores) {
    throw new PublicError(400, 'INCOMPLETE_PROFILE', 'Missing user profile or risk scores')
  }

  const today = new Date().toISOString().split('T')[0]
  const usedToday = usage?.last_reset_date === today ? usage.count : 0
  if (usedToday >= DAILY_LIMIT) {
    throw new PublicError(
      429,
      'DAILY_LIMIT',
      `You have reached the maximum of ${DAILY_LIMIT} checklist generations per day. Try again tomorrow!`
    )
  }

  const prompt = buildChecklistPrompt(profile, riskScores)
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw new PublicError(400, 'PROFILE_TOO_LONG', 'Your profile details are too long')
  }

  const model = new GoogleGenerativeAI(GEMINI_API_KEY).getGenerativeModel({
    model: GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
    // temperature, topP and topK are left out: current Gemini models deprecate them
    generationConfig: {
      maxOutputTokens: 8192,                // Enough for 15 detailed items
      responseMimeType: 'application/json'  // Force raw JSON, no markdown wrapping
    }
  })
  const items = parseItems(await generateText(model, prompt))

  const { error: countError } = await supabase
    .from('regenerate_count')
    .upsert(
      { user_id: user.id, count: usedToday + 1, last_reset_date: today },
      { onConflict: 'user_id' }
    )
  if (countError) console.error('Could not update the daily count:', countError.message)

  return items
}

async function readOwnRow(supabase, table, userId) {
  const { data, error } = await supabase
    .from(table)
    .select('*')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw new Error(`Could not read ${table}: ${error.message}`)
  return data
}

/** Calls Gemini, retrying when it is busy, within one overall time budget. */
async function generateText(model, prompt) {
  const deadline = Date.now() + TIME_BUDGET_MS
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await model.generateContent(prompt, { timeout: deadline - Date.now() })
      return result.response.text()
    } catch (error) {
      const delayMs = 2 ** attempt * 1000 + Math.random() * 1000 // Backoff with jitter
      const busy = error.status === 429 || error.status === 503
      if (!busy || attempt === MAX_ATTEMPTS || Date.now() + delayMs >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

function parseItems(text) {
  // Take the outermost {...} block, in case the model adds text around it
  const json = text.match(/\{[\s\S]*\}/)?.[0]
  if (!json) throw new Error('Gemini did not return JSON')

  const checklist = JSON.parse(json)
  const { isValid, errors } = validateChecklistResponse(checklist)
  if (!isValid) throw new Error(`Invalid checklist: ${errors.join(', ')}`)
  return checklist.items
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}
