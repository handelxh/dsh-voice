/**
 * Client half for dsh-voice.
 *
 * - Microphone button in the composer: records 16 kHz mono WAV, posts it to the
 *   Host, inserts the transcript into the draft (one undo step).
 * - Conversation mode: hands-free loop — voice activity detection ends the
 *   utterance, the transcript is sent automatically, the finished reply is read
 *   aloud, then listening resumes.
 * - Speaker button on each finished assistant turn reads it with the system
 *   Chinese voice.
 */

;(function () {
  const moduleId = (() => {
    try {
      const entries = globalThis.__DSH_BOOT__ && Array.isArray(globalThis.__DSH_BOOT__.entries)
        ? globalThis.__DSH_BOOT__.entries
        : []
      const entry = entries.find((item) => item && typeof item.url === 'string' && item.url.includes('dsh-voice'))
      if (entry !== undefined && typeof entry.id === 'string' && entry.id !== '') return entry.id
    } catch {
      // Fall through.
    }
    return '@handelxh/dsh-voice'
  })()

  window.__ModuleLoader__.load({
    id: moduleId,
    factory: (require) => {
      const React = require('react')
      const h = React.createElement
      const NS = 'dsh-voice'
      const VERSION = '0.5.2'
      const STORAGE_KEY = 'dsh.voice.v3'
      const TARGET_RATE = 16000
      const DEFAULTS = {
        autoRead: false,
        rate: 1,
        language: 'auto',
        bargeIn: true,
        vadSilenceMs: 750,
      }

      // ---------------------------------------------------------------- settings

      function loadSettings() {
        try {
          const raw = window.localStorage.getItem(STORAGE_KEY)
          if (raw === null) return { ...DEFAULTS }
          const parsed = JSON.parse(raw)
          if (parsed === null || typeof parsed !== 'object') return { ...DEFAULTS }
          return {
            autoRead: parsed.autoRead === true,
            rate: typeof parsed.rate === 'number' && parsed.rate >= 0.5 && parsed.rate <= 2 ? parsed.rate : DEFAULTS.rate,
            language: parsed.language === 'zh' || parsed.language === 'en' ? parsed.language : 'auto',
            bargeIn: parsed.bargeIn !== false,
            vadSilenceMs: typeof parsed.vadSilenceMs === 'number' && parsed.vadSilenceMs >= 300 && parsed.vadSilenceMs <= 3000 ? parsed.vadSilenceMs : DEFAULTS.vadSilenceMs,
          }
        } catch {
          return { ...DEFAULTS }
        }
      }

      function saveSettings(next) {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
        } catch {
          // Ignore quota errors.
        }
      }

      // ------------------------------------------------------------ shared state

      const bus = {
        enabled: false,
        phase: 'idle', // idle | listening | transcribing | waiting | speaking
        latestTurn: null,
        latestText: '',
        listeners: new Set(),
      }

      function setBus(patch) {
        Object.assign(bus, patch)
        for (const listener of Array.from(bus.listeners)) {
          try {
            listener()
          } catch {
            // ignore a broken consumer
          }
        }
      }

      function useBus() {
        const [, force] = React.useReducer((value) => value + 1, 0)
        React.useEffect(() => {
          bus.listeners.add(force)
          return () => bus.listeners.delete(force)
        }, [])
        return bus
      }

      // --------------------------------------------------------------------- TTS

      async function hostSpeak(text, rate) {
        if (typeof text !== 'string' || text.trim() === '') return { ok: false }
        try {
          const response = await window.fetch(`/plugins/${NS}/speak`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: text.trim(), rate: typeof rate === 'number' ? rate : 1 }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) return { ok: false, error: payload.error || `HTTP ${response.status}` }
          return { ok: true, voice: payload.voice }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      async function fetchSessionText(sessionId, turn) {
        if (typeof sessionId !== 'string' || sessionId === '') return { text: '', turn: '' }
        try {
          const query = `sessionId=${encodeURIComponent(sessionId)}${turn === undefined ? '' : `&turn=${encodeURIComponent(turn)}`}`
          const response = await window.fetch(`/plugins/${NS}/text?${query}`)
          const payload = await response.json().catch(() => ({}))
          return {
            text: typeof payload.text === 'string' ? payload.text : '',
            turn: typeof payload.turn === 'string' ? payload.turn : '',
            done: payload.done === true,
          }
        } catch {
          return { text: '', turn: '' }
        }
      }
      const player = { audio: null, token: 0, startedAt: 0 }

      function stopPlayer() {
        player.token += 1
        const audio = player.audio
        player.audio = null
        player.startedAt = 0
        if (audio !== null) {
          try {
            audio.pause()
          } catch {
            // ignore
          }
        }
      }

      function splitSpeech(text, max = 90) {
        const normalized = text.replace(/\s+/g, ' ').trim()
        if (normalized === '') return []
        const parts = []
        let rest = normalized
        while (rest.length > max) {
          const windowText = rest.slice(0, max)
          const cut = Math.max(
            windowText.lastIndexOf('。'),
            windowText.lastIndexOf('！'),
            windowText.lastIndexOf('？'),
            windowText.lastIndexOf('；'),
            windowText.lastIndexOf('，'),
            windowText.lastIndexOf('. '),
          )
          const at = cut > max * 0.4 ? cut + 1 : max
          parts.push(rest.slice(0, at).trim())
          rest = rest.slice(at)
        }
        if (rest.trim() !== '') parts.push(rest.trim())
        return parts.filter((part) => part !== '')
      }

      function report(event, data) {
        try {
          const body = JSON.stringify({ event, data: data === undefined ? null : data, at: Date.now(), version: VERSION })
          void window.fetch(`/plugins/${NS}/log`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            keepalive: true,
          }).catch(() => {})
        } catch {
          // never break playback for logging
        }
      }

      async function fetchChunk(part, rate) {
        try {
          const response = await window.fetch(`/plugins/${NS}/tts`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: part, rate: typeof rate === 'number' ? rate : 1, language: loadSettings().language }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok || typeof payload.wav !== 'string') {
            report('tts:fail', { status: response.status, error: payload.error || '' })
            return ''
          }
          return payload.wav
        } catch (error) {
          report('tts:throw', { error: error && error.message ? error.message : String(error) })
          return ''
        }
      }

      async function playText(text, rate) {
        if (typeof text !== 'string' || text.trim() === '') return false
        stopPlayer()
        const token = player.token
        const parts = splitSpeech(text, 60)
        report('play:start', { chunks: parts.length, chars: text.length, bargeIn: loadSettings().bargeIn, language: loadSettings().language })
        let pending = fetchChunk(parts[0], rate)
        for (let index = 0; index < parts.length; index += 1) {
          if (token !== player.token) {
            report('play:abort', { index })
            return false
          }
          const encoded = await pending
          pending = index + 1 < parts.length ? fetchChunk(parts[index + 1], rate) : null
          if (typeof encoded !== 'string' || encoded === '') {
            report('play:chunk-fail', { index })
            return false
          }
          if (token !== player.token) {
            report('play:abort', { index })
            return false
          }
          let audio
          let url
          try {
            const bytes = Uint8Array.from(window.atob(encoded), (character) => character.charCodeAt(0))
            url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
            audio = new Audio(url)
            player.audio = audio
            player.startedAt = Date.now()
            const finished = await new Promise((resolve) => {
              audio.onended = () => resolve(true)
              audio.onerror = () => resolve(false)
              audio.play().catch((error) => {
                report('play:blocked', { index, error: error && error.message ? error.message : String(error) })
                resolve(false)
              })
            })
            if (player.audio === audio) player.audio = null
            if (token !== player.token) {
              report('play:abort', { index, after: 'audio' })
              return false
            }
            if (finished !== true) {
              report('play:audio-error', { index })
              return false
            }
            report('play:chunk-done', { index })
          } finally {
            if (url !== undefined) URL.revokeObjectURL(url)
          }
        }
        report('play:done', { chunks: parts.length })
        return true
      }
      async function hostStopSpeak() {
        try {
          await window.fetch(`/plugins/${NS}/speak-stop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        } catch {
          // ignore
        }
      }

      function estimateSpeechMs(text, rate) {
        const characters = typeof text === 'string' ? text.length : 0
        const perCharacter = 200 / Math.max(0.5, rate || 1)
        return Math.min(10 * 60 * 1000, Math.max(2000, Math.round(characters * perCharacter)))
      }

      // ---------------------------------------------------------------- recording

      function encodeWav(samples, sampleRate) {
        const length = samples.length
        const buffer = new ArrayBuffer(44 + length * 2)
        const view = new DataView(buffer)
        const writeString = (offset, text) => {
          for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
        }
        writeString(0, 'RIFF')
        view.setUint32(4, 36 + length * 2, true)
        writeString(8, 'WAVE')
        writeString(12, 'fmt ')
        view.setUint32(16, 16, true)
        view.setUint16(20, 1, true)
        view.setUint16(22, 1, true)
        view.setUint32(24, sampleRate, true)
        view.setUint32(28, sampleRate * 2, true)
        view.setUint16(32, 2, true)
        view.setUint16(34, 16, true)
        writeString(36, 'data')
        view.setUint32(40, length * 2, true)
        let offset = 44
        for (let index = 0; index < length; index += 1) {
          const value = Math.max(-1, Math.min(1, samples[index]))
          view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true)
          offset += 2
        }
        return new Uint8Array(buffer)
      }

      function downsample(samples, fromRate, toRate) {
        if (toRate >= fromRate) return samples
        const ratio = fromRate / toRate
        const result = new Float32Array(Math.floor(samples.length / ratio))
        for (let index = 0; index < result.length; index += 1) {
          result[index] = samples[Math.floor(index * ratio)]
        }
        return result
      }

      function toBase64(bytes) {
        let binary = ''
        const step = 0x8000
        for (let index = 0; index < bytes.length; index += step) {
          binary += String.fromCharCode.apply(null, bytes.subarray(index, index + step))
        }
        return window.btoa(binary)
      }

      function formatSeconds(ms) {
        const total = Math.max(0, Math.round(ms / 1000))
        return `0:${String(total % 60).padStart(2, '0')}`
      }

      function rms(samples) {
        let sum = 0
        for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index]
        return Math.sqrt(sum / Math.max(1, samples.length))
      }

      async function transcribeWav(samples, sampleRate) {
        const wav = encodeWav(downsample(samples, sampleRate, TARGET_RATE), TARGET_RATE)
        const response = await window.fetch(`/plugins/${NS}/transcribe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ wav: toBase64(wav), format: 'wav', language: loadSettings().language }),
        })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok || typeof payload.text !== 'string') {
          throw new Error(payload.error || `HTTP ${response.status}`)
        }
        return payload.text.trim()
      }

      const EXIT_PHRASES = [
        '退出语音模式', '退出对话模式', '结束对话模式', '退出对话', '结束对话', '退出语音',
        '关闭语音模式', '关闭对话模式', 'exit conversation', 'exit voice mode', 'stop conversation',
      ]

      function isExitCommand(text) {
        if (typeof text !== 'string') return false
        const normalized = text
          .toLowerCase()
          .replace(/[\s，。！？、,.!?;；:：""''（）()\[\]【】]/g, '')
          .replace(/[吧呢啊呀哦嘛啦咯]+$/u, '')
          .trim()
        if (normalized === '') return false
        if (EXIT_PHRASES.some((phrase) => normalized === phrase.toLowerCase().replace(/\s/g, ''))) return true
        // Speech recognition often confuses 对话 with homophones such as 对画,
        // and may repeat the topic before the command. Accept a short sentence
        // that contains both an exit verb and the topic.
        if (normalized.length > 14) return false
        const hasExitVerb = /退出|结束|关闭|停止|exit|quit|stop/.test(normalized)
        const hasTopic = /对话|语音|模式|对画|对化/.test(normalized)
        return hasExitVerb && hasTopic
      }
      const VAD = {
        startRms: 0.014,
        silenceMs: 750,
        minSpeechMs: 450,
        maxMs: 25000,
      }

      // --------------------------------------------------------------- mic button

      function MicButton(props) {
        const state = useBus()
        const [localPhase, setLocalPhase] = React.useState('idle') // idle | recording | transcribing
        const [elapsed, setElapsed] = React.useState(0)
        const [message, setMessage] = React.useState('')
        const capture = React.useRef(null)
        const pollTimer = React.useRef(null)
        const speakTimer = React.useRef(null)
        const monitor = React.useRef(null)
        const [barge, setBarge] = React.useState(() => loadSettings().bargeIn)
        const [silence, setSilence] = React.useState(() => loadSettings().vadSilenceMs)

        const stopCapture = React.useCallback(() => {
          const current = capture.current
          capture.current = null
          if (current === null) return
          if (current.timer !== null) window.clearInterval(current.timer)
          try {
            if (current.processor !== null) current.processor.disconnect()
            if (current.source !== null) current.source.disconnect()
          } catch {
            // ignore
          }
          try {
            if (current.stream !== null) current.stream.getTracks().forEach((track) => track.stop())
          } catch {
            // ignore
          }
          try {
            if (current.context !== null) current.context.close()
          } catch {
            // ignore
          }
        }, [])

        React.useEffect(() => () => {
          stopCapture()
          stopPolling()
          stopMonitor()
          stopPlayer()
          if (state.enabled) setBus({ enabled: false, phase: 'idle' })
        }, [])

        const actions = props.inputActions

        const insertText = React.useCallback((text) => {
          if (actions === undefined || actions === null) return false
          try {
            if (typeof actions.insertText === 'function' && typeof actions.captureInsertion === 'function') {
              return actions.insertText(text, actions.captureInsertion()) !== false
            }
            if (typeof actions.setDraft === 'function') {
              actions.setDraft(text)
              return true
            }
          } catch {
            return false
          }
          return false
        }, [actions])

        const deliver = React.useCallback((text, conversational) => {
          if (conversational === true && actions !== undefined && actions !== null && typeof actions.setDraft === 'function' && typeof actions.submit === 'function') {
            try {
              actions.setDraft(text)
              window.setTimeout(() => {
                try {
                  actions.submit()
                } catch {
                  // ignore
                }
              }, 60)
              return true
            } catch {
              return false
            }
          }
          const inserted = insertText(text)
          if (!inserted) {
            try {
              void navigator.clipboard?.writeText(text)
            } catch {
              // ignore
            }
          }
          return inserted
        }, [actions, insertText])

        const stopPolling = React.useCallback(() => {
          if (pollTimer.current !== null) {
            window.clearInterval(pollTimer.current)
            pollTimer.current = null
          }
        }, [])

        const stopMonitor = React.useCallback(() => {
          const current = monitor.current
          monitor.current = null
          if (current === null) return
          try {
            if (current.processor !== null) current.processor.disconnect()
            if (current.source !== null) current.source.disconnect()
          } catch {
            // ignore
          }
          try {
            if (current.stream !== null) current.stream.getTracks().forEach((track) => track.stop())
          } catch {
            // ignore
          }
          try {
            if (current.context !== null) current.context.close()
          } catch {
            // ignore
          }
        }, [])

        const beginWaitingForReply = React.useCallback((sessionId, baseline) => {
          stopPolling()
          const started = Date.now()
          pollTimer.current = window.setInterval(async () => {
            if (!bus.enabled) {
              stopPolling()
              return
            }
            if (Date.now() - started > 150000) {
              stopPolling()
              setBus({ phase: 'idle' })
              return
            }
            const payload = await fetchSessionText(sessionId)
            const reply = (payload.text || '').trim()
            if (reply === '' || reply === baseline) return
            if (payload.done !== true) return
            stopPolling()
            const rate = loadSettings().rate
            setBus({ phase: 'speaking' })
            void playText(reply, rate).then(() => {
              if (bus.enabled) setBus({ phase: 'idle' })
            })
          }, 1200)
        }, [stopPolling])
        const finish = React.useCallback(async (conversational) => {
          const current = capture.current
          if (current === null) return
          const rate = current.context !== null ? current.context.sampleRate : TARGET_RATE
          const chunks = current.chunks
          stopCapture()
          if (conversational) setBus({ phase: 'transcribing' })
          else setLocalPhase('transcribing')
          let total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
          const samples = new Float32Array(total)
          let offset = 0
          for (const chunk of chunks) {
            samples.set(chunk, offset)
            offset += chunk.length
          }
          if (samples.length < rate * 0.3) {
            if (conversational) setBus({ phase: 'idle' })
            else setLocalPhase('idle')
            setMessage('录音太短')
            return
          }
          try {
            const text = await transcribeWav(samples, rate)
            if (text === '') {
              setMessage('没有识别到语音')
              if (conversational) setBus({ phase: 'idle' })
              else setLocalPhase('idle')
              return
            }
            setMessage('')
            const exitMatch = isExitCommand(text)
            report('stt:text', { text, conversational, exitMatch })
            if (conversational && exitMatch) {
              setBus({ enabled: false, phase: 'idle' })
              setMessage('已退出对话模式')
              return
            }
            if (conversational) {
              const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
              const baseline = sessionId === '' ? '' : (await fetchSessionText(sessionId)).text.trim()
              const delivered = deliver(text, true)
              if (delivered) {
                setBus({ phase: 'waiting' })
                beginWaitingForReply(sessionId, baseline)
              } else {
                setBus({ phase: 'idle' })
              }
            } else {
              const delivered = deliver(text, false)
              setLocalPhase('idle')
              if (!delivered) setMessage('已识别，但无法写入输入框')
            }
          } catch (error) {
            setMessage(`识别失败：${error && error.message ? error.message : String(error)}`)
            if (conversational) setBus({ phase: 'idle' })
            else setLocalPhase('idle')
          }
        }, [beginWaitingForReply, deliver, stopCapture])

        const startCapture = React.useCallback(async (conversational) => {
          if (capture.current !== null) return
          setMessage('')
          try {
            if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
              throw new Error('当前页面不支持麦克风')
            }
            const stream = await navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            })
            const AudioContextClass = window.AudioContext || window.webkitAudioContext
            const context = new AudioContextClass()
            const source = context.createMediaStreamSource(stream)
            const processor = context.createScriptProcessor(4096, 1, 1)
            const chunks = []
            const startedAt = Date.now()
            let heardSpeech = false
            let lastVoiceAt = Date.now()
            const current = { stream, context, source, processor, chunks, timer: null, startedAt }
            processor.onaudioprocess = (event) => {
              const data = new Float32Array(event.inputBuffer.getChannelData(0))
              chunks.push(data)
              if (!conversational) return
              const level = rms(data)
              const now = Date.now()
              if (level > VAD.startRms) {
                heardSpeech = true
                lastVoiceAt = now
              }
              if (heardSpeech && now - lastVoiceAt > (loadSettings().vadSilenceMs || VAD.silenceMs) && now - startedAt > VAD.minSpeechMs) {
                void finish(true)
              } else if (now - startedAt > VAD.maxMs) {
                void finish(true)
              }
            }
            source.connect(processor)
            const mute = context.createGain()
            mute.gain.value = 0
            processor.connect(mute)
            mute.connect(context.destination)
            current.timer = window.setInterval(() => {
              setElapsed(Date.now() - startedAt)
            }, 250)
            capture.current = current
            if (conversational) setBus({ phase: 'listening' })
            else setLocalPhase('recording')
            setElapsed(0)
          } catch (error) {
            setMessage(`无法开始录音：${error && error.message ? error.message : String(error)}`)
            if (conversational) setBus({ phase: 'idle' })
            else setLocalPhase('idle')
          }
        }, [finish])

        // Conversation mode: while the reply is being read aloud, keep a quiet
        // monitor open so the user can interrupt by speaking (barge-in).
        React.useEffect(() => {
          if (state.enabled !== true || state.phase !== 'speaking') {
            stopMonitor()
            return undefined
          }
          if (loadSettings().bargeIn !== true) {
            stopMonitor()
            return undefined
          }
          let cancelled = false
          void (async () => {
            report('monitor:start', {})
            try {
              const stream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
              })
              if (cancelled) {
                stream.getTracks().forEach((track) => track.stop())
                return
              }
              const AudioContextClass = window.AudioContext || window.webkitAudioContext
              const context = new AudioContextClass()
              const source = context.createMediaStreamSource(stream)
              const processor = context.createScriptProcessor(4096, 1, 1)
              let hot = 0
              let baseline = 0
              processor.onaudioprocess = (event) => {
                const level = rms(new Float32Array(event.inputBuffer.getChannelData(0)))
                if (player.audio === null || player.startedAt === 0) {
                  hot = 0
                  return
                }
                const since = Date.now() - player.startedAt
                if (since < 900) {
                  baseline = Math.max(baseline, level)
                  return
                }
                const threshold = Math.min(0.35, Math.max(0.08, baseline * 2.2))
                if (hot === 0 && level > 0.02 && Math.random() < 0.02) {
                  report('monitor:sample', { level: Math.round(level * 1000) / 1000, threshold: Math.round(threshold * 1000) / 1000 })
                }
                if (level > threshold) hot += 1
                else hot = 0
                if (hot < 4) return
                hot = 0
                report('barge:trigger', { level: Math.round(level * 1000) / 1000, threshold: Math.round(threshold * 1000) / 1000, baseline: Math.round(baseline * 1000) / 1000, since })
                stopPlayer()
                setBus({ phase: 'idle' })
              }
              source.connect(processor)
              const mute = context.createGain()
              mute.gain.value = 0
              processor.connect(mute)
              mute.connect(context.destination)
              monitor.current = { stream, context, source, processor }
            } catch (error) {
              report('monitor:error', { error: error && error.message ? error.message : String(error) })
            }
          })()
          return () => {
            cancelled = true
            stopMonitor()
          }
        }, [state.enabled, state.phase, stopMonitor, barge])
        // Conversation mode: start listening whenever the bus is idle again.
        React.useEffect(() => {
          if (!state.enabled) return
          if (state.phase !== 'idle') return
          if (capture.current !== null) return
          void startCapture(true)
        }, [state.enabled, state.phase, startCapture])

        const toggleConversation = () => {
          if (state.enabled) {
            stopCapture()
            stopPolling()
            stopMonitor()
            stopPlayer()
            setBus({ enabled: false, phase: 'idle' })
            setMessage('')
            return
          }
          setMessage('')
          setBus({ enabled: true, phase: 'idle' })
        }

        const onClick = () => {
          if (state.enabled) {
            if (state.phase === 'speaking') {
              stopPlayer()
              setBus({ phase: 'idle' })
            }
            return
          }
          if (localPhase === 'recording') {
            void finish(false)
          } else if (localPhase === 'idle') {
            void startCapture(false)
          }
        }

        const recording = localPhase === 'recording' || state.phase === 'listening'
        const busy = localPhase === 'transcribing' || state.phase === 'transcribing'
        const label = state.enabled
          ? state.phase === 'listening' ? `对话中：正在听（${formatSeconds(elapsed)}）`
            : state.phase === 'transcribing' ? '对话中：正在识别…'
              : state.phase === 'waiting' ? '对话中：等待回复…'
                : state.phase === 'speaking' ? '对话中：正在朗读…'
                  : '对话中'
          : localPhase === 'recording' ? `停止录音并转写（${formatSeconds(elapsed)}）`
            : localPhase === 'transcribing' ? '正在转写…' : '语音输入'

        const buttonStyle = {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 5,
          height: 30,
          minWidth: 30,
          padding: '0 8px',
          borderRadius: 8,
          border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,0.16))',
          background: 'transparent',
          color: 'inherit',
          cursor: busy ? 'progress' : 'pointer',
          fontSize: 12,
          lineHeight: 1,
          whiteSpace: 'nowrap',
          opacity: busy ? 0.7 : 1,
        }
        if (recording) {
          buttonStyle.background = 'rgba(220, 60, 60, 0.18)'
          buttonStyle.borderColor = 'rgba(220, 60, 60, 0.65)'
          buttonStyle.color = '#ff8080'
        }

        const children = [h(MicIcon, { key: 'icon' })]
        if (recording) children.push(h('span', { key: 'time' }, formatSeconds(elapsed)))
        if (state.enabled) children.push(h('span', { key: 'mode', style: { fontSize: 11, opacity: 0.85 } }, state.phase === 'waiting' ? '等' : state.phase === 'speaking' ? '读' : '听'))

        const conversationStyle = {
          ...buttonStyle,
          marginLeft: 4,
          background: state.enabled ? 'rgba(120, 160, 255, 0.22)' : 'transparent',
          borderColor: state.enabled ? 'rgba(120, 160, 255, 0.6)' : buttonStyle.borderColor,
          color: state.enabled ? '#9db8ff' : 'inherit',
        }

        const nodes = [
          h('button', {
            key: 'mic',
            type: 'button',
            className: 'dsh-voice-mic',
            title: label,
            'aria-label': label,
            'aria-pressed': recording,
            disabled: busy,
            style: buttonStyle,
            onClick,
          }, children),
          h('button', {
            key: 'mode',
            type: 'button',
            className: 'dsh-voice-mode',
            title: state.enabled ? '结束对话模式' : '开始语音对话（自动发送并朗读回复）',
            'aria-label': state.enabled ? '结束对话模式' : '开始语音对话',
            'aria-pressed': state.enabled,
            style: conversationStyle,
            onClick: toggleConversation,
          }, h(WaveIcon)),
        ]
        if (state.enabled) {
        nodes.push(h('button', {
          key: 'barge',
          type: 'button',
          className: 'dsh-voice-barge',
          title: barge ? '朗读时说话可打断（点击关闭）' : '朗读时说话不会打断（点击开启）',
          'aria-pressed': barge,
          style: {
            ...buttonStyle,
            marginLeft: 4,
            fontSize: 11,
            opacity: barge ? 1 : 0.6,
            color: barge ? '#9db8ff' : 'inherit',
            borderColor: barge ? 'rgba(120, 160, 255, 0.6)' : buttonStyle.borderColor,
          },
          onClick: () => {
            const next = !barge
            setBarge(next)
            const settings = loadSettings()
            saveSettings({ ...settings, bargeIn: next })
          },
        }, barge ? '打断·开' : '打断·关'))
        nodes.push(h('button', {
          key: 'silence',
          type: 'button',
          className: 'dsh-voice-silence',
          title: '停顿多久算一句话结束（点击切换 0.5 / 0.75 / 1.0 / 1.5 秒）',
          style: { ...buttonStyle, marginLeft: 4, fontSize: 11 },
          onClick: () => {
            const values = [500, 750, 1000, 1500]
            const index = values.indexOf(silence)
            const next = values[(index + 1) % values.length]
            setSilence(next)
            const settings = loadSettings()
            saveSettings({ ...settings, vadSilenceMs: next })
          },
        }, `断句 ${(silence / 1000).toFixed(silence % 1000 === 0 ? 1 : 2)}s`))
        }
        if (message !== '') {
          nodes.push(h('span', { key: 'msg', style: { color: '#ff9a6a', fontSize: 12, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' } }, message))
        }
        return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, nodes)
      }

      function MicIcon(props) {
        const size = props.size || 15
        return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
          h('path', { d: 'M8 2.2a2.2 2.2 0 0 1 2.2 2.2v3.2a2.2 2.2 0 0 1-4.4 0V4.4A2.2 2.2 0 0 1 8 2.2Z', fill: 'currentColor' }),
          h('path', { d: 'M3.8 7.4v.4a4.2 4.2 0 0 0 8.4 0v-.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
          h('path', { d: 'M8 12v2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        )
      }

      function WaveIcon(props) {
        const size = props.size || 15
        return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
          h('path', { d: 'M2.5 8h1.2M5 5.4v5.2M7.5 3.6v8.8M10 5.8v4.4M12.5 7.2v1.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        )
      }

      function SpeakerIcon(props) {
        const size = props.size || 15
        return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
          h('path', { d: 'M3 6.2h2.1L8.4 3.6v8.8L5.1 9.8H3a.8.8 0 0 1-.8-.8V7a.8.8 0 0 1 .8-.8Z', fill: 'currentColor' }),
          h('path', { d: 'M10.4 5.6a3.4 3.4 0 0 1 0 4.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
          h('path', { d: 'M12.2 4a5.6 5.6 0 0 1 0 8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        )
      }

      // -------------------------------------------------------------- read aloud

      const spoken = new Set()

      function extractTurnText(snapshot, turn) {
        try {
          const keys = snapshot.locations.getTurn(turn)
          if (!Array.isArray(keys)) return ''
          let text = ''
          for (const key of keys) {
            const node = snapshot.nodes.get(key)
            if (node === undefined || node === null) continue
            if (node.kind !== 'assistant-step') continue
            const blocks = node.data && Array.isArray(node.data.blocks) ? node.data.blocks : []
            for (const block of blocks) {
              if (block !== null && block.kind === 'text' && typeof block.text === 'string') text += block.text
            }
          }
          return text.trim()
        } catch {
          return ''
        }
      }

      function ReadAloud(props) {
        const turn = props.turn
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        const useChat = props.useChat
        const state = useBus()
        const chatText = typeof useChat === 'function'
          ? useChat((snapshot) => extractTurnText(snapshot, turn))
          : ''
        const latest = typeof useChat === 'function'
          ? useChat((snapshot) => {
            try {
              return snapshot.timeline.turnOrder[snapshot.timeline.turnOrder.length - 1] === turn
            } catch {
              return false
            }
          })
          : false
        const [hostText, setHostText] = React.useState('')
        const [speaking, setSpeaking] = React.useState(false)
        const timer = React.useRef(null)
        const settings = loadSettings()

        // The Host records committed assistant text per Session and Turn; use it
        // first because it does not depend on client-side chat projection APIs.
        React.useEffect(() => {
          if (sessionId === '' || turn === undefined || turn === null) return undefined
          let alive = true
          fetchSessionText(sessionId, String(turn)).then((payload) => {
            if (alive === true && payload.text !== '') setHostText(payload.text)
          }).catch(() => {})
          return () => {
            alive = false
          }
        }, [sessionId, turn])

        const text = (hostText || chatText || '').trim()

        const stopTimer = React.useCallback(() => {
          if (timer.current !== null) {
            window.clearTimeout(timer.current)
            timer.current = null
          }
        }, [])

        React.useEffect(() => () => stopTimer(), [stopTimer])

        React.useEffect(() => {
          if (latest === true) setBus({ latestTurn: turn, latestText: text })
        }, [latest, text, turn])

        const start = React.useCallback(async (value, rate) => {
          setSpeaking(true)
          const ok = await playText(value, rate)
          setSpeaking(false)
          return ok
        }, [])

        // Plain auto-read; conversation mode is driven by the microphone loop.
        React.useEffect(() => {
          if (state.enabled === true) return
          if (settings.autoRead !== true) return
          if (latest !== true || text === '') return
          if (spoken.has(turn)) return
          spoken.add(turn)
          void start(text, settings.rate)
        }, [state.enabled, latest, text, settings.autoRead, settings.rate, turn])

        if (text === '') return null
        const onClick = () => {
          if (speaking) {
            stopPlayer()
            setSpeaking(false)
            return
          }
          void start(text, loadSettings().rate)
        }
        return h('button', {
          type: 'button',
          className: 'dsh-voice-speak',
          title: speaking ? '停止朗读' : '朗读这条回复',
          'aria-label': speaking ? '停止朗读' : '朗读这条回复',
          'aria-pressed': speaking,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 24,
            height: 24,
            padding: 0,
            borderRadius: 6,
            border: 'none',
            background: speaking ? 'rgba(120, 160, 255, 0.22)' : 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            opacity: 0.75,
          },
          onClick,
        }, h(SpeakerIcon))
      }
      // ------------------------------------------------------------------ settings

      function SettingsPage() {
        const [settings, setSettings] = React.useState(() => loadSettings())
        const [health, setHealth] = React.useState(null)
        const [message, setMessage] = React.useState('')

        React.useEffect(() => {
          let alive = true
          window.fetch(`/plugins/${NS}/health`).then((response) => response.json()).then((payload) => {
            if (alive) setHealth(payload)
          }).catch(() => {})
          return () => { alive = false }
        }, [])

        const update = (patch) => {
          const next = { ...settings, ...patch }
          setSettings(next)
          saveSettings(next)
        }

        const row = (label, hint, control) => h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 16, padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,0.08))' },
        },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, label),
          h('div', { style: { fontSize: 12, opacity: 0.62, marginTop: 2 } }, hint),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } }, control))

        const toggle = (key) => h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': settings[key] === true,
          onClick: () => update({ [key]: settings[key] !== true }),
          style: {
            width: 38, height: 22, borderRadius: 11, border: 'none', cursor: 'pointer',
            background: settings[key] === true ? 'var(--dsw-alias-accent, #4d7fff)' : 'rgba(255,255,255,0.18)',
            position: 'relative', transition: 'background 120ms',
          },
        }, h('span', {
          style: {
            position: 'absolute', top: 3, left: settings[key] === true ? 19 : 3,
            width: 16, height: 16, borderRadius: 8, background: '#fff', transition: 'left 120ms',
          },
        }))

        const warmup = () => {
          setMessage('正在准备模型（首次需下载约 460MB）…')
          window.fetch(`/plugins/${NS}/warmup`, { method: 'POST' })
            .then((response) => response.json())
            .then((payload) => {
              setMessage(payload.ok ? '模型已就绪。' : `准备失败：${payload.error || '未知错误'}`)
            })
            .catch((error) => setMessage(`准备失败：${error && error.message ? error.message : error}`))
        }

        const rows = []
        rows.push(h('div', { key: 'title', style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, '语音输入与播报'))
        rows.push(h('div', { key: 'sub', style: { fontSize: 12, opacity: 0.62, marginBottom: 8 } }, '麦克风录音在本机转写；朗读使用系统中文语音。输入框右侧的「对话」按钮可开启连续语音对话。'))
        rows.push(row('自动朗读新回复', '每个新完成的助手回复自动播报（对话模式会强制自动朗读）。', toggle('autoRead')))
        rows.push(row('允许说话打断', '朗读时直接说话即可停止（外放可能误触发，戴耳机更稳）。', toggle('bargeIn')))
        rows.push(row('断句等待', '停顿多久算说完一句；越短响应越快，但长句可能被切断。', h('select', {
          value: String(settings.vadSilenceMs),
          onChange: (event) => update({ vadSilenceMs: Number(event.target.value) }),
          style: { padding: '4px 6px', borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,0.08))', color: 'inherit', border: '1px solid rgba(255,255,255,0.16)' },
        }, [
          h('option', { key: '500', value: '500' }, '0.5 秒'),
          h('option', { key: '750', value: '750' }, '0.75 秒'),
          h('option', { key: '1000', value: '1000' }, '1.0 秒'),
          h('option', { key: '1500', value: '1500' }, '1.5 秒'),
        ])))
        rows.push(row('语言', '自动按内容选择中/英文音色；语音识别自动检测中英文。', h('select', {
          value: settings.language,
          onChange: (event) => update({ language: event.target.value }),
          style: { padding: '4px 6px', borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,0.08))', color: 'inherit', border: '1px solid rgba(255,255,255,0.16)' },
        }, [
          h('option', { key: 'auto', value: 'auto' }, '自动（中英）'),
          h('option', { key: 'zh', value: 'zh' }, '中文'),
          h('option', { key: 'en', value: 'en' }, 'English'),
        ])))

        rows.push(row('语速', '朗读速度，1.0 为正常。', h('input', {
          type: 'range', min: 0.6, max: 1.8, step: 0.1,
          value: settings.rate,
          onChange: (event) => update({ rate: Number(event.target.value) }),
          style: { width: 140 },
        })))
        rows.push(row('音色', health !== null && health.ttsVoice ? `系统语音：${health.ttsVoice}` : '系统中文语音（Microsoft Huihui）', h('span', { style: { fontSize: 12, opacity: 0.7 } }, health !== null && health.ttsVoice ? '已加载' : '按需加载')))
        rows.push(row('试听', '用当前音色读一句话。', h('button', {
          type: 'button',
          onClick: () => { void playText('你好，我是 DeepSeek Harness 的语音播报。', settings.rate); setMessage('已发送试听。') },
          style: { padding: '5px 10px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.18)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
        }, '试听')))
        rows.push(row('识别模型', health === null ? '读取中…' : (health.pythonOk ? `就绪（faster-whisper）· 已请求 ${health.requests} 次` : 'Python 或 faster-whisper 未就绪'), h('button', {
          type: 'button',
          onClick: warmup,
          style: { padding: '5px 10px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.18)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
        }, '准备模型')))
        if (health !== null && health.lastError) {
          rows.push(h('div', { key: 'err', style: { fontSize: 12, color: '#ff9a6a', marginTop: 8, wordBreak: 'break-all' } }, health.lastError))
        }
        if (message !== '') rows.push(h('div', { key: 'msg', style: { fontSize: 12, opacity: 0.8, marginTop: 8 } }, message))
        rows.push(h('div', { key: 'ver', style: { fontSize: 11, opacity: 0.5, marginTop: 12 } }, `v${VERSION}`))
        return h('div', { className: 'dsh-voice-settings', style: { padding: '4px 2px' } }, rows)
      }

      // -------------------------------------------------------------------- apply

      function apply(ctx) {
        try {
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: NS,
          }, SettingsPage))
        } catch (error) {
          console.error('[dsh-voice] settings slot failed', error)
        }

        try {
          ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
            name: 'conversation.input.right',
            id: 'dsh-voice-mic',
            order: 10,
          }, MicButton))
        } catch (error) {
          console.error('[dsh-voice] microphone slot failed', error)
        }

        try {
          ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
            name: 'conversation.chat.turnTail',
            id: 'dsh-voice-read',
            order: 80,
            label: '朗读',
          }, ReadAloud))
        } catch (error) {
          console.error('[dsh-voice] read-aloud slot failed', error)
        }
      }

      return { name: '@handelxh/dsh-voice', inject: ['slots'], apply }
    },
  })
})()
