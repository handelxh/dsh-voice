/**
 * Host half for dsh-voice.
 *
 * The browser records a WAV clip and posts it here; the Host keeps one
 * faster-whisper worker process alive (the model loads once) and returns the
 * transcript. Playback stays in the browser: it uses the system Chinese voice
 * through speechSynthesis.
 *
 * Nothing leaves the machine. The model lives in ~/.dsh/storages/dsh-voice.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-voice'

const TRANSCRIBE_PATH = '/plugins/dsh-voice/transcribe'
const HEALTH_PATH = '/plugins/dsh-voice/health'
const WARMUP_PATH = '/plugins/dsh-voice/warmup'
const SPEAK_PATH = '/plugins/dsh-voice/speak'
const SPEAK_STOP_PATH = '/plugins/dsh-voice/speak-stop'
const TEXT_PATH = '/plugins/dsh-voice/text'
const TTS_PATH = '/plugins/dsh-voice/tts'
const LOG_PATH = '/plugins/dsh-voice/log'
const WORKER_SCRIPT = fileURLToPath(new URL('./stt_worker.py', import.meta.url))
const TTS_SCRIPT = fileURLToPath(new URL('./tts_worker.ps1', import.meta.url))
const TTS_WAV_SCRIPT = fileURLToPath(new URL('./tts_wav.ps1', import.meta.url))
const MODEL_DIR = path.join(os.homedir(), '.dsh', 'storages', 'dsh-voice', 'models')
const LOG_DIR = path.join(os.homedir(), '.dsh', 'storages', 'dsh-voice', 'logs')
const MAX_BODY_BYTES = 40 * 1024 * 1024
const TRANSCRIBE_TIMEOUT_MS = 180000
const WORKER_IDLE_MS = 20 * 60 * 1000
const WEB_SERVER_KEYS = ['webServer', 'httpServer']

function findPython() {
  const candidates = [
    process.env.DSH_VOICE_PYTHON,
    'C:\\Python313\\python.exe',
    'C:\\Python312\\python.exe',
    'python.exe',
    'python',
  ].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    try {
      if (candidate.includes('\\') || candidate.includes('/')) {
        if (fs.existsSync(candidate)) return candidate
      } else {
        return candidate
      }
    } catch {
      // keep looking
    }
  }
  return 'python'
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} body */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function modelCached() {
  try {
    return fs.existsSync(path.join(MODEL_DIR, 'models--Systran--faster-whisper-small')) ||
      fs.readdirSync(MODEL_DIR).some((entry) => entry.startsWith('models--'))
  } catch {
    return false
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  // Assistant reply text per Session and Turn, captured from committed
  // assistant/message events so read-aloud never depends on client internals.
  const assistantTexts = new Map()
  const completedTurns = new Map()

  ctx.on('session/event', (session, event) => {
    if (event === null || event === undefined || event.type !== 'assistant/message') return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return
    const turn = event.data?.turn
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    const parts = []
    for (const block of content) {
      if (block !== null && block !== undefined && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        parts.push(block.text)
      }
    }
    const text = parts.join('\n').trim()
    if (text === '') return
    let turns = assistantTexts.get(sessionId)
    if (turns === undefined) {
      turns = new Map()
      assistantTexts.set(sessionId, turns)
    }
    turns.set(String(turn), text)
    if (turns.size > 120) {
      const oldest = turns.keys().next().value
      turns.delete(oldest)
    }
  })

  ctx.on('session/event', (session, event) => {
    if (event === null || event === undefined || event.type !== 'turn/end') return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return
    let done = completedTurns.get(sessionId)
    if (done === undefined) {
      done = new Set()
      completedTurns.set(sessionId, done)
    }
    done.add(String(event.data?.turn))
    if (done.size > 120) {
      const oldest = done.values().next().value
      done.delete(oldest)
    }
  })
  const python = findPython()
  let lastError = ''
  let lastMs = 0
  let requests = 0
  let worker = null
  let workerIdleTimer = null
  let pythonOk = null
  let pythonCheckedAt = 0
  let checkingPython = null

  const clearIdle = () => {
    if (workerIdleTimer !== null) {
      clearTimeout(workerIdleTimer)
      workerIdleTimer = null
    }
  }

  const stopWorker = (reason = 'idle') => {
    clearIdle()
    const current = worker
    worker = null
    if (current === null) return
    for (const pending of current.pending.values()) {
      pending({ ok: false, error: `worker stopped: ${reason}` })
    }
    current.pending.clear()
    try {
      current.child.stdin.write(JSON.stringify({ id: 'shutdown' }) + '\n')
    } catch {
      // ignore
    }
    try {
      current.child.kill()
    } catch {
      // ignore
    }
  }

  const scheduleIdle = () => {
    clearIdle()
    workerIdleTimer = setTimeout(() => stopWorker('idle'), WORKER_IDLE_MS)
    if (typeof workerIdleTimer.unref === 'function') workerIdleTimer.unref()
  }

  const startWorker = () => new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const child = spawn(python, [WORKER_SCRIPT], {
      cwd: os.homedir(),
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        DSH_VOICE_MODEL_DIR: MODEL_DIR,
        HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://huggingface.co',
      },
    })
    const state = { child, pending: new Map(), nextId: 1, ready: false, stderr }
    worker = state

    const failAll = (message) => {
      for (const finish of state.pending.values()) finish({ ok: false, error: message })
      state.pending.clear()
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      let index = stdout.indexOf('\n')
      while (index >= 0) {
        const line = stdout.slice(0, index).trim()
        stdout = stdout.slice(index + 1)
        index = stdout.indexOf('\n')
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.ready === true) {
          state.ready = true
          if (!settled) {
            settled = true
            resolve({ ok: true })
          }
          continue
        }
        if (message.fatal === true) {
          lastError = String(message.error || 'worker failed')
          if (!settled) {
            settled = true
            resolve({ ok: false, error: lastError })
          }
          continue
        }
        const finish = state.pending.get(String(message.id))
        if (finish !== undefined) {
          state.pending.delete(String(message.id))
          finish(message.error ? { ok: false, error: String(message.error) } : { ok: true, ...message })
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
      state.stderr = stderr
    })
    child.on('error', (error) => {
      lastError = String(error)
      if (!settled) {
        settled = true
        resolve({ ok: false, error: lastError })
      }
      failAll(lastError)
      if (worker === state) worker = null
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        const message = stderr.trim() !== '' ? stderr.trim().slice(0, 300) : `worker exited with ${String(code)}`
        lastError = message
        resolve({ ok: false, error: message })
      }
      failAll(`worker exited with ${String(code)}`)
      if (worker === state) worker = null
    })
  })

  const ensureWorker = async () => {
    if (worker !== null && worker.ready) return { ok: true }
    if (worker !== null) {
      // A start is already in flight; wait for readiness by polling briefly.
      for (let index = 0; index < 600; index += 1) {
        if (worker !== null && worker.ready) return { ok: true }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    return startWorker()
  }

  const transcribe = async (wavPath, language = 'auto') => {
    const started = Date.now()
    requests += 1
    const ready = await ensureWorker()
    if (!ready.ok) {
      lastMs = Date.now() - started
      lastError = ready.error
      return { ok: false, error: ready.error, ms: lastMs }
    }
    const state = worker
    const id = String(state.nextId)
    state.nextId += 1
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.pending.delete(id)
        resolve({ ok: false, error: 'transcription timed out' })
      }, TRANSCRIBE_TIMEOUT_MS)
      state.pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      try {
        state.child.stdin.write(JSON.stringify({ id, wav: wavPath, language }) + '\n')
      } catch (error) {
        clearTimeout(timer)
        resolve({ ok: false, error: String(error) })
      }
    })
    lastMs = Date.now() - started
    if (result.ok) {
      lastError = ''
      scheduleIdle()
      return { ok: true, text: result.text, language: result.language, duration: result.duration, ms: lastMs }
    }
    lastError = result.error
    return { ok: false, error: result.error, ms: lastMs }
  }

  const synthWav = (text, rate, language, outPath) => new Promise((resolve) => {
    const child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', TTS_WAV_SCRIPT,
      '-TextB64', Buffer.from(text, 'utf8').toString('base64'),
      '-Rate', String(rate),
      '-Lang', language,
      '-OutPath', outPath,
    ], { windowsHide: true })
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: 'speech synthesis timed out' })
    }, 60000)
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 2000) stderr = stderr.slice(-2000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, error: String(error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        finish({ ok: false, error: stderr.trim() || `speech synthesis exited with ${String(code)}` })
        return
      }
      try {
        const size = fs.statSync(outPath).size
        finish(size > 100 ? { ok: true } : { ok: false, error: 'synthesized file is empty' })
      } catch (error) {
        finish({ ok: false, error: String(error) })
      }
    })
  })
  // ------------------------------------------------------------ speech output

  let tts = null
  let ttsIdleTimer = null

  const stopTts = (reason = 'idle') => {
    if (ttsIdleTimer !== null) {
      clearTimeout(ttsIdleTimer)
      ttsIdleTimer = null
    }
    const current = tts
    tts = null
    if (current === null) return
    try {
      current.child.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
    } catch {
      // ignore
    }
    try {
      current.child.kill()
    } catch {
      // ignore
    }
    void reason
  }

  const scheduleTtsIdle = () => {
    if (ttsIdleTimer !== null) clearTimeout(ttsIdleTimer)
    ttsIdleTimer = setTimeout(() => stopTts('idle'), WORKER_IDLE_MS)
    if (typeof ttsIdleTimer.unref === 'function') ttsIdleTimer.unref()
  }

  const ensureTts = () => new Promise((resolve) => {
    if (tts !== null && tts.ready) {
      resolve({ ok: true, voice: tts.voice })
      return
    }
    if (tts !== null) {
      resolve({ ok: false, error: 'tts worker is starting' })
      return
    }
    let settled = false
    let stdout = ''
    let stderr = ''
    const child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', TTS_SCRIPT,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const state = { child, ready: false, voice: '' }
    tts = state
    const finish = (result) => {
      if (!settled) {
        settled = true
        resolve(result)
      }
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      let index = stdout.indexOf('\n')
      while (index >= 0) {
        const line = stdout.slice(0, index).trim()
        stdout = stdout.slice(index + 1)
        index = stdout.indexOf('\n')
        if (line === '') continue
        try {
          const message = JSON.parse(line)
          if (message.ready === true) {
            state.ready = true
            state.voice = typeof message.voice === 'string' ? message.voice : ''
            finish({ ok: true, voice: state.voice })
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 2000) stderr = stderr.slice(-2000)
    })
    child.on('error', (error) => {
      finish({ ok: false, error: String(error) })
      if (tts === state) tts = null
    })
    child.on('close', (code) => {
      finish({ ok: false, error: stderr.trim() || `tts worker exited with ${String(code)}` })
      if (tts === state) tts = null
    })
  })

  const speak = (text, rate) => {
    if (tts === null || !tts.ready) return { ok: false, error: 'tts worker is not ready' }
    try {
      tts.child.stdin.write(JSON.stringify({
        cmd: 'speak',
        textB64: Buffer.from(text, 'utf8').toString('base64'),
        rate,
      }) + '\n')
      scheduleTtsIdle()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  }

  const stopSpeak = () => {
    if (tts === null) return { ok: true }
    try {
      tts.child.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n')
    } catch {
      // ignore
    }
    scheduleTtsIdle()
    return { ok: true }
  }
  const checkPython = async () => {
    if (pythonOk !== null && Date.now() - pythonCheckedAt < 60000) return pythonOk
    if (checkingPython !== null) return checkingPython
    checkingPython = new Promise((resolve) => {
      const child = spawn(python, ['-c', 'import faster_whisper, numpy; print("ok")'], {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
      }, 30000)
      child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
      child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })
      child.on('close', () => {
        clearTimeout(timer)
        pythonOk = out.includes('ok')
        if (!pythonOk) lastError = err.trim().slice(0, 300) || 'python check failed'
        pythonCheckedAt = Date.now()
        checkingPython = null
        resolve(pythonOk)
      })
      child.on('error', () => {
        clearTimeout(timer)
        pythonOk = false
        pythonCheckedAt = Date.now()
        checkingPython = null
        resolve(false)
      })
    })
    return checkingPython
  }

  const registerRoutes = (server) => {
    const disposal = []
    disposal.push(server.register({
      kind: 'exact',
      method: 'GET',
      path: HEALTH_PATH,
      handler: async (req, res) => {
        const ok = await checkPython()
        sendJson(res, 200, {
          ok,
          python,
          pythonOk: ok,
          modelCached: modelCached(),
          workerAlive: worker !== null && worker.ready,
          ttsAlive: tts !== null && tts.ready,
          ttsVoice: tts !== null ? tts.voice : '',
          requests,
          lastMs,
          lastError,
          modelDir: MODEL_DIR,
        })
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: WARMUP_PATH,
      handler: async (req, res) => {
        const ready = await ensureWorker()
        sendJson(res, ready.ok ? 200 : 500, ready)
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'GET',
      path: TEXT_PATH,
      handler: async (req, res) => {
        const rejection = ctx.get('connection')?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'unauthorized' })
          return
        }
        let url
        try {
          url = new URL(req.url ?? '/', 'http://127.0.0.1')
        } catch {
          sendJson(res, 400, { error: 'bad request' })
          return
        }
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const turn = url.searchParams.get('turn') ?? ''
        const turns = assistantTexts.get(sessionId)
        const keys = turns === undefined ? [] : Array.from(turns.keys())
        const latestTurn = keys.length > 0 ? keys[keys.length - 1] : ''
        const effectiveTurn = turn === '' ? latestTurn : turn
        const text = turns === undefined ? '' : turns.get(effectiveTurn) ?? ''
        const done = completedTurns.get(sessionId)
        const complete = done === undefined ? false : done.has(effectiveTurn)
        sendJson(res, 200, { text, turn: effectiveTurn, done: complete })
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: LOG_PATH,
      handler: async (req, res) => {
        let body
        try {
          body = await readBody(req, 64 * 1024)
        } catch {
          res.writeHead(204)
          res.end()
          return
        }
        try {
          fs.mkdirSync(LOG_DIR, { recursive: true })
          const line = `${new Date().toISOString()} ${body.toString('utf8').slice(0, 12000)}\n`
          fs.appendFileSync(path.join(LOG_DIR, 'voice.log'), line)
        } catch {
          // Logging must never break the caller.
        }
        res.writeHead(204)
        res.end()
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: TTS_PATH,
      handler: async (req, res) => {
        const rejection = ctx.get('connection')?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'unauthorized' })
          return
        }
        let body
        try {
          body = await readBody(req, 256 * 1024)
        } catch (error) {
          sendJson(res, 413, { error: String(error && error.message ? error.message : error) })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body.toString('utf8'))
        } catch {
          sendJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { error: 'text is required' })
          return
        }
        const rate = typeof parsed.rate === 'number' ? Math.round((parsed.rate - 1) * 10) : 0
        const language = typeof parsed.language === 'string' && parsed.language !== '' ? parsed.language : 'auto'
        const tempDir = path.join(os.tmpdir(), 'dsh-voice')
        fs.mkdirSync(tempDir, { recursive: true })
        const outPath = path.join(tempDir, `${Date.now()}-${Math.random().toString(36).slice(2)}.wav`)
        const result = await synthWav(text, rate, language, outPath)
        if (!result.ok) {
          sendJson(res, 500, { error: result.error })
          return
        }
        try {
          const buffer = fs.readFileSync(outPath)
          sendJson(res, 200, { wav: buffer.toString('base64'), bytes: buffer.length })
        } finally {
          try { fs.unlinkSync(outPath) } catch { /* ignore */ }
        }
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: SPEAK_PATH,
      handler: async (req, res) => {
        const rejection = ctx.get('connection')?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'unauthorized' })
          return
        }
        let body
        try {
          body = await readBody(req, 1024 * 1024)
        } catch (error) {
          sendJson(res, 413, { error: String(error && error.message ? error.message : error) })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body.toString('utf8'))
        } catch {
          sendJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { error: 'text is required' })
          return
        }
        const ready = await ensureTts()
        if (!ready.ok) {
          sendJson(res, 503, { error: ready.error })
          return
        }
        const rate = typeof parsed.rate === 'number' ? parsed.rate : 1
        const result = speak(text, Math.round((rate - 1) * 10))
        sendJson(res, result.ok ? 200 : 500, { ...result, voice: ready.voice })
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: SPEAK_STOP_PATH,
      handler: async (req, res) => {
        const rejection = ctx.get('connection')?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'unauthorized' })
          return
        }
        sendJson(res, 200, stopSpeak())
      },
    }))
    disposal.push(server.register({
      kind: 'exact',
      method: 'POST',
      path: TRANSCRIBE_PATH,
      handler: async (req, res) => {
        const rejection = ctx.get('connection')?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'unauthorized' })
          return
        }
        let body
        try {
          body = await readBody(req)
        } catch (error) {
          sendJson(res, 413, { error: String(error && error.message ? error.message : error) })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body.toString('utf8'))
        } catch {
          sendJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const encoded = typeof parsed.wav === 'string' ? parsed.wav : ''
        if (encoded === '') {
          sendJson(res, 400, { error: 'wav (base64) is required' })
          return
        }
        const buffer = Buffer.from(encoded, 'base64')
        if (buffer.length < 128) {
          sendJson(res, 400, { error: 'recording is empty' })
          return
        }
        const tempDir = path.join(os.tmpdir(), 'dsh-voice')
        fs.mkdirSync(tempDir, { recursive: true })
        const wavPath = path.join(tempDir, `${Date.now()}-${Math.random().toString(36).slice(2)}.wav`)
        fs.writeFileSync(wavPath, buffer)
        try {
          const result = await transcribe(wavPath, typeof parsed.language === 'string' && parsed.language !== '' ? parsed.language : 'auto')
          if (!result.ok) {
            sendJson(res, 500, { error: result.error })
            return
          }
          sendJson(res, 200, result)
        } finally {
          try {
            fs.unlinkSync(wavPath)
          } catch {
            // ignore
          }
        }
      },
    }))
    return () => {
      for (const dispose of disposal) {
        try { dispose?.() } catch { /* ignore */ }
      }
    }
  }

  const webServer = () => {
    for (const key of WEB_SERVER_KEYS) {
      const server = ctx.get(key)
      if (server !== undefined && server !== null) return server
    }
    return undefined
  }

  const install = () => {
    const server = webServer()
    if (server === undefined) return undefined
    try {
      return registerRoutes(server)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-voice: route registration failed: ${String(error)}`)
      return undefined
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      let dispose = undefined
      let retry = null
      const start = () => {
        if (dispose !== undefined) return
        dispose = install()
        if (dispose === undefined) retry = setTimeout(start, 300)
      }
      start()
      return () => {
        if (retry !== null) clearTimeout(retry)
        stopWorker('dispose')
        stopTts('dispose')
        try { dispose?.() } catch { /* ignore */ }
      }
    }, 'dsh-voice: routes')
  } else {
    install()
  }
}
