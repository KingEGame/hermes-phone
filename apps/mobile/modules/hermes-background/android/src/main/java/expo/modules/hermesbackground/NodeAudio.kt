package expo.modules.hermesbackground

import android.Manifest
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import java.util.UUID

/**
 * The node microphone engine (MP-N15): `AudioRecord` with echo cancellation, the Silero gate, the chunker, the 2 s
 * queue and `audio.hb`, all native — samples never reach JS; the frames go over the node socket from here.
 * Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §2.1–§2.5, §6.2.
 *
 * Who may start it: only `nodeAudioStart` from the module, which JS calls from the visible desk activity (§2.2).
 * No receiver, no boot hook and no sticky restart reaches this file (`NodeAudioService` is START_NOT_STICKY and
 * refuses a start that has no fresh permit). A refused start is reported (`blocked`), never retried here (§6.2 rule 5).
 *
 * Nothing is written to disk. Content is never logged: only states, reasons and counts.
 */
object NodeAudio {
  private const val TAG = "HermesNodeAudio"
  private const val PERMIT_MS = 6_000L
  /** Bytes the socket may hold unsent before the pump waits (the rest of the backlog sits in the 2 s queue). */
  private const val BACKPRESSURE_BYTES = 48 * 1024L

  /** The node socket as the engine sees it (the module wraps its OkHttp WebSocket). */
  interface Uplink {
    fun send(text: String): Boolean
    fun queuedBytes(): Long
  }

  /** `{type: "state", state, reason?}`, `{type: "dropped", ms}`, `{type: "noisy", gate_duty_10m, threshold}`. */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  private val lock = Any()
  @Volatile var state: String = "stopped"
    private set
  @Volatile private var stateReason: String? = null
  @Volatile private var uplink: Uplink? = null
  @Volatile private var uplinkSocketId = -1
  @Volatile private var cfg = AudioConfig()
  @Volatile private var pendingCfg: AudioConfig? = null
  @Volatile private var speaking = false
  @Volatile private var permitAt = 0L
  @Volatile private var silenced = false
  /** Level of the last 30 ms frame in dBFS (power), for the face's listening meter (§6.3): a short window, unlike `level`. */
  @Volatile private var lastFrameDb = -120.0
  private var appCtx: Context? = null
  private var record: AudioRecord? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var agc: AutomaticGainControl? = null
  @Volatile private var aecOn = false
  @Volatile private var nsOn = false
  private var captureThread: Thread? = null
  @Volatile private var captureGen = 0
  @Volatile private var pumpGen = 0
  private val queue = UplinkQueue()
  private val level = LevelMeter()
  private var gate: GateMachine? = null
  @Volatile private var resetForLink = false

  // ── what the module calls ────────────────────────────────────────────
  /** True only while the process has a visible activity — the while-in-use rule for a microphone service (§2.2). */
  fun appVisible(ctx: Context): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  /**
   * Start (or re-attach to a new socket). Returns `"ok"` or `"blocked:<reason>"`; the real outcome of the capture
   * (`listening` or `blocked`) arrives as a state event. Idempotent: a running engine only swaps the socket and config.
   */
  fun start(ctx: Context, socketId: Int, up: Uplink, config: AudioConfig): String {
    synchronized(lock) {
      appCtx = ctx.applicationContext
      cfg = config
      pendingCfg = config
      NodeSpeaker.setConfig(config)
      // Already running: only the socket (a reconnect gives a new one) and the gate values change. This works from the
      // background too — nothing is started, so the while-in-use rule does not apply.
      if (state == "listening" || state == "starting") {
        attach(socketId, up)
        return "ok"
      }
      if (!appVisible(ctx)) return "blocked:not_visible"
      attach(socketId, up)
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        setState("blocked", "no_permission")
        return "blocked:no_permission"
      }
      permitAt = SystemClock.elapsedRealtime()
      setState("starting", null)
      try {
        ContextCompat.startForegroundService(ctx, Intent(ctx, NodeAudioService::class.java))
      } catch (e: Exception) {
        // ForegroundServiceStartNotAllowedException, SecurityException (type permission) …: one attempt, no retry.
        val why = e.javaClass.simpleName.ifEmpty { "refused" }
        setState("blocked", why)
        return "blocked:$why"
      }
      return "ok"
    }
  }

  fun updateConfig(config: AudioConfig) {
    // The gate values apply live. A change of source / AEC / NS / AGC needs a new AudioRecord: JS owns "wanted" and
    // does stop + start for that (src/node/audio.ts), so nothing restarts here on its own.
    cfg = config
    pendingCfg = config
    NodeSpeaker.setConfig(config) // volume and duck depth of the speaker (MP-N16)
  }

  fun setSpeaking(on: Boolean) {
    speaking = on
  }

  /** The microphone's level over the last frame (≈30 ms) in dBFS; -120 when it is not listening. Polled by the face at ≤ 10 Hz. */
  fun levelNowDb(): Double = if (state == "listening") lastFrameDb else -120.0

  /** Stop capturing and release the microphone. `newState`: stopped | paused | yielded. */
  fun stop(newState: String, reason: String) {
    synchronized(lock) {
      ++captureGen // the capture thread leaves its loop
      stopCapture()
      val endReason = when {
        reason == "link" -> "link"
        newState == "yielded" -> "yield"
        else -> "stop"
      }
      gate?.stop(endReason, System.currentTimeMillis())?.forEach { queue.offer(it) }
      // Let the closing frames (and the audio before them) out before the final heartbeat names the new state.
      drain(400)
      setState(newState, reason)
      sendHb(uplink)
      if (newState == "stopped") {
        ++pumpGen
        queue.clear()
        uplink = null
        uplinkSocketId = -1
      }
      appCtx?.let { ctx ->
        try {
          ctx.stopService(Intent(ctx, NodeAudioService::class.java))
        } catch (_: Exception) {
        }
      }
    }
  }

  /** The module's socket with this id is gone: whatever is queued is lost, nothing is replayed (§2.5). */
  fun onSocketClosed(id: Int) {
    if (id != uplinkSocketId) return
    uplink = null
    uplinkSocketId = -1
    resetForLink = true
    val ms = queue.clear()
    if (ms > 0) event(mapOf("type" to "dropped", "ms" to ms))
  }

  // ── the service side ─────────────────────────────────────────────────
  /** The service asks before it records: was this start requested by the module a moment ago? */
  fun permitFresh(): Boolean = SystemClock.elapsedRealtime() - permitAt in 0..PERMIT_MS

  /** The service could not go foreground (or was killed): report and release. */
  fun failStart(reason: String) {
    synchronized(lock) {
      setState("blocked", reason)
      sendHb(uplink)
    }
  }

  /** The OS ended the service: the microphone must not outlive it. */
  fun serviceGone() {
    if (state == "listening" || state == "starting") stop("stopped", "service_gone")
  }

  /** Called by the service once it is foreground: spawn the capture thread. */
  fun beginCapture(ctx: Context) {
    synchronized(lock) {
      appCtx = ctx.applicationContext
      if (captureThread != null) return
      val gen = ++captureGen
      val t = Thread({ captureMain(ctx.applicationContext, gen) }, "hermes-node-audio")
      captureThread = t
      t.start()
    }
  }

  // ── internals ────────────────────────────────────────────────────────
  private fun attach(socketId: Int, up: Uplink) {
    if (socketId == uplinkSocketId && uplink === up) return
    uplink = up
    uplinkSocketId = socketId
    startPump()
  }

  private fun setState(s: String, reason: String?) {
    val changed = state != s || stateReason != reason
    state = s
    stateReason = reason
    if (changed) event(buildMap {
      put("type", "state")
      put("state", s)
      if (reason != null) put("reason", reason)
    })
  }

  private fun event(m: Map<String, Any?>) {
    try {
      onEvent?.invoke(m)
    } catch (_: Throwable) {
    }
  }

  private fun stopCapture() {
    val t = captureThread
    captureThread = null
    val rec = record
    record = null
    try {
      rec?.stop()
    } catch (_: Exception) {
    }
    t?.let {
      if (it !== Thread.currentThread()) {
        try {
          it.join(600)
        } catch (_: InterruptedException) {
        }
      }
    }
    try {
      rec?.release() // the OS microphone indicator goes off here
    } catch (_: Exception) {
    }
    for (e in listOf<android.media.audiofx.AudioEffect?>(aec, ns, agc)) {
      try {
        e?.release()
      } catch (_: Exception) {
      }
    }
    aec = null
    ns = null
    agc = null
    aecOn = false
    nsOn = false
    silenced = false
  }

  private fun captureMain(ctx: Context, gen: Int) {
    var model: VadModel? = null
    try {
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO)
    } catch (_: Exception) {
    }
    try {
      val c = cfg
      val src = if (c.source == "voice_recognition") MediaRecorder.AudioSource.VOICE_RECOGNITION else MediaRecorder.AudioSource.VOICE_COMMUNICATION
      val min = AudioRecord.getMinBufferSize(NodeAudioWire.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
      val bufBytes = maxOf(4 * min, NodeAudioWire.FRAME_BYTES * 20)
      val rec = AudioRecord(src, NodeAudioWire.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufBytes)
      if (rec.state != AudioRecord.STATE_INITIALIZED) {
        rec.release()
        return fail(gen, "record_init_failed")
      }
      val sid = rec.audioSessionId
      // Effects: AEC is the reason the node is the better microphone (§2.1); AGC stays off so levels are comparable.
      val newAec = if (c.aec && AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(sid)?.also { it.enabled = true } else null
      val newNs = if (c.ns && NoiseSuppressor.isAvailable()) NoiseSuppressor.create(sid)?.also { it.enabled = true } else null
      val newAgc = if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(sid)?.also { it.enabled = c.agc } else null
      synchronized(lock) {
        if (gen != captureGen) {
          // stop() came while this was starting: nothing was published yet, release what exists.
          rec.release()
          for (e in listOf<android.media.audiofx.AudioEffect?>(newAec, newNs, newAgc)) try { e?.release() } catch (_: Exception) {}
          return
        }
        record = rec
        aec = newAec
        ns = newNs
        agc = newAgc
        aecOn = newAec?.enabled == true
        nsOn = newNs?.enabled == true
      }
      model = loadModel(ctx)
      rec.startRecording()
      if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) return fail(gen, "mic_unavailable")
      watchSilencing(rec)
      val g = GateMachine(c, c.source) { "a-" + UUID.randomUUID().toString().substring(0, 8) + "-" + (++streamCounter).toString().padStart(4, '0') }
      g.aec = aecOn
      // The barge-in moment (§4.7): the owner's voice opened the gate while the speaker plays. Duck at once and locally; the
      // PC decides whether it was the owner (then `tts.stop` comes) or not (the duck is restored after 1.5 s).
      g.onOpen = { whileSpeaking -> if (whileSpeaking) NodeSpeaker.duck() }
      gate = g
      synchronized(lock) {
        if (gen != captureGen) return
        resetForLink = false
        setState("listening", null)
      }
      sendHb(uplink)
      readLoop(rec, g, model, gen)
    } catch (e: SecurityException) {
      fail(gen, "no_permission")
    } catch (e: Throwable) {
      Log.w(TAG, "capture failed: ${e.javaClass.simpleName}")
      fail(gen, "capture_failed")
    } finally {
      (model as? AutoCloseable)?.let { try { it.close() } catch (_: Throwable) {} }
    }
  }

  private var streamCounter = 0

  private fun readLoop(rec: AudioRecord, g: GateMachine, model: VadModel, gen: Int) {
    val buf = ShortArray(NodeAudioWire.FRAME_SAMPLES)
    var anchor = 0L
    var i = 0L
    var gateWasOpen = false
    while (gen == captureGen) {
      var got = 0
      while (got < buf.size && gen == captureGen) {
        val r = rec.read(buf, got, buf.size - got, AudioRecord.READ_BLOCKING)
        if (r < 0) {
          // A stop() bumps the generation before it releases the recorder: that read error is expected, not a failure.
          if (gen == captureGen) fail(gen, "mic_lost")
          return
        }
        got += r
      }
      if (gen != captureGen) return
      val now = System.currentTimeMillis()
      if (i == 0L) anchor = now - NodeAudioWire.FRAME_MS
      val expectedEnd = anchor + (i + 1) * NodeAudioWire.FRAME_MS
      val lag = now - expectedEnd
      if (lag > 400 || lag < -400) anchor += lag // a stalled reader or a clock step: re-anchor
      val tMs = anchor + i * NodeAudioWire.FRAME_MS
      i++

      pendingCfg?.let {
        pendingCfg = null
        g.cfg = it
      }
      val power = Pcm.power(buf)
      level.add(power)
      lastFrameDb = Pcm.db(power)
      val up = uplink
      if (resetForLink) {
        resetForLink = false
        g.stop("link", tMs) // the stream died with the socket: forget it, say nothing
        model.reset()
      }
      if (up == null) continue // no socket: nothing to send, so the model is not run either (§6.2: nothing is kept)
      val muted = !aecOn && speaking // no AEC and the node speaks: the uplink is muted (§2.1)
      val p = model.probability(buf)
      val outs = g.onFrame(Pcm.toBytes(buf), tMs, p, speaking, muted)
      for (o in outs) queue.offer(o)
      // The face's mic glyph brightens within a frame of the gate (§6.3): say so, locally, only when it changes.
      if (g.isOpen != gateWasOpen) {
        gateWasOpen = g.isOpen
        event(mapOf("type" to "gate", "open" to gateWasOpen))
      }
      g.takeNoisy()?.let { event(mapOf("type" to "noisy", "gate_duty_10m" to it.duty, "threshold" to it.threshold)) }
    }
  }

  private fun loadModel(ctx: Context): VadModel {
    val fallback = { RmsVad() }
    return try {
      val bytes = ctx.assets.open("silero_vad.onnx").use { it.readBytes() }
      GuardedVad(SileroOrt(bytes), fallback, onFallback = { why -> Log.w(TAG, "silero failed ($why): adaptive RMS gate") })
    } catch (e: Throwable) {
      Log.w(TAG, "silero unavailable (${e.javaClass.simpleName}): adaptive RMS gate")
      fallback()
    }
  }

  /** Another app (a call) can silence this recorder: it still delivers zeros, so say it is not listening (§6.2 rule 8). */
  private fun watchSilencing(rec: AudioRecord) {
    if (Build.VERSION.SDK_INT < 29) return
    try {
      rec.registerAudioRecordingCallback(
        { it.run() },
        object : AudioManager.AudioRecordingCallback() {
          override fun onRecordingConfigChanged(configs: MutableList<android.media.AudioRecordingConfiguration>) {
            val mine = configs.firstOrNull { it.clientAudioSessionId == rec.audioSessionId } ?: return
            val s = mine.isClientSilenced
            if (s == silenced) return
            silenced = s
            synchronized(lock) {
              if (state == "listening" && s) setState("blocked", "silenced")
              else if (state == "blocked" && stateReason == "silenced" && !s) setState("listening", null)
            }
          }
        },
      )
    } catch (_: Throwable) {
    }
  }

  private fun fail(gen: Int, reason: String) {
    synchronized(lock) {
      if (gen != captureGen) return
      stopCapture()
      setState("blocked", reason)
      sendHb(uplink)
      appCtx?.let { ctx ->
        try {
          ctx.stopService(Intent(ctx, NodeAudioService::class.java))
        } catch (_: Exception) {
        }
      }
    }
  }

  // ── the uplink pump: the queue → the socket, and `audio.hb` every second ─────────
  private fun hbJson(now: Long): String {
    val c = cfg
    val st = state
    val dropped = queue.takeDroppedMs()
    return Heartbeat.json(
      tMs = now,
      state = if (st == "starting") "stopped" else st,
      gateOpen = gate?.isOpen == true && st == "listening",
      src = c.source,
      aec = aecOn,
      ns = nsOn,
      levelDb = if (st == "listening") level.levelDb() else -120.0,
      duty10m = gate?.dutyIn10m() ?: 0.0,
      droppedMs = dropped,
      reason = if (st == "blocked") (stateReason ?: "blocked") else null,
    )
  }

  private fun sendHb(up: Uplink?) {
    if (up == null) return
    try {
      if (state == "starting") return
      up.send(hbJson(System.currentTimeMillis()))
    } catch (_: Throwable) {
    }
  }

  private fun startPump() {
    val gen = ++pumpGen
    val t = Thread({ pumpMain(gen) }, "hermes-node-audio-uplink")
    t.start()
  }

  private fun pumpMain(gen: Int) {
    var lastHb = 0L
    while (gen == pumpGen) {
      val up = uplink ?: return
      try {
        val now = System.currentTimeMillis()
        if (now - lastHb >= NodeAudioWire.HB_PERIOD_MS && state != "stopped" && state != "starting") {
          lastHb = now
          if (!up.send(hbJson(now))) return lost(up)
        }
        val o = queue.poll()
        if (o == null) {
          Thread.sleep(12)
          continue
        }
        while (up.queuedBytes() > BACKPRESSURE_BYTES && gen == pumpGen) Thread.sleep(10)
        if (gen != pumpGen) return
        if (!up.send(o.json())) return lost(up)
      } catch (_: InterruptedException) {
        return
      } catch (e: Throwable) {
        Log.w(TAG, "uplink: ${e.javaClass.simpleName}")
        return lost(up)
      }
    }
  }

  /** `send` refused: the socket is closing. The module's close event follows; make sure nothing is replayed. */
  private fun lost(up: Uplink) {
    if (uplink !== up) return
    uplink = null
    uplinkSocketId = -1
    resetForLink = true
    val ms = queue.clear()
    if (ms > 0) event(mapOf("type" to "dropped", "ms" to ms))
  }

  /** Push what is queued out now (used while stopping), for at most `ms`. */
  private fun drain(ms: Long) {
    val up = uplink ?: return
    val until = SystemClock.elapsedRealtime() + ms
    while (SystemClock.elapsedRealtime() < until) {
      val o = queue.poll() ?: return
      if (!up.send(o.json())) return
    }
  }
}
