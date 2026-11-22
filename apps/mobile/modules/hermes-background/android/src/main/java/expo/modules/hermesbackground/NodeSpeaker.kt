package expo.modules.hermesbackground

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.os.Build
import android.util.Log

/**
 * The node speaker (MP-N16): plays the `tts.*` frames of the gateway through an `AudioTrack` on the voice-communication
 * route, so the echo canceller of the microphone (NodeAudio) has our own output as its reference (spec §4.3).
 *
 * The frames are routed here by the module BEFORE they reach JS (the audio never passes through JS): `onFrame` parses and
 * hands them to the pure [SpeakerEngine]; this file only owns what has Android in it — the `AudioTrack`, the audio route
 * (`MODE_IN_COMMUNICATION`, built-in speaker) and the pump thread. The engine's logic (queue, `tts.state`, duck, stop) is
 * unit-tested on a JVM; this glue is type-checked against the platform jars but needs a device to run.
 *
 * Nothing is written to disk. Sentence text and audio are never logged: only ids, states and counts.
 */
object NodeSpeaker {
  private const val TAG = "HermesNodeSpeaker"
  private const val PUMP_MS = 10L

  /** `{type: "started"|"ended"|"duck", ...}` for JS (`onNodeTts`): states and one envelope, never text, never audio. */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  private val lock = Any()
  private var appCtx: Context? = null
  @Volatile private var uplink: NodeAudio.Uplink? = null
  @Volatile private var uplinkSocketId = -1
  private var engine: SpeakerEngine? = null
  private var pump: Thread? = null
  private var pumpGen = 0
  @Volatile private var config = SpeakerConfig()

  /**
   * One frame of the gateway. Returns the frame's kind (`begin`, `chunk`, `end`, `stop`) when it was consumed, or null
   * when the text is not a well-formed `tts.*` frame (it is dropped either way: JS never sees these).
   */
  fun onFrame(ctx: Context, socketId: Int, up: NodeAudio.Uplink, text: String): String? {
    val frame = SpeakerFrames.parse(text) ?: return null
    synchronized(lock) {
      appCtx = ctx.applicationContext
      if (socketId != uplinkSocketId || uplink !== up) {
        uplink = up
        uplinkSocketId = socketId
      }
      val e = engine ?: newEngine(ctx.applicationContext).also { engine = it }
      e.onFrame(frame)
      ensurePump(e)
    }
    return when (frame) {
      is SpeakerFrame.Begin -> "begin"
      is SpeakerFrame.Chunk -> "chunk"
      is SpeakerFrame.End -> "end"
      is SpeakerFrame.Stop -> "stop"
    }
  }

  /** The owner's voice opened the mic gate while we play (called by `NodeAudio`): duck at once, restore after 1.5 s. */
  fun duck() {
    engine?.duck()
  }

  fun setConfig(c: AudioConfig) {
    config = SpeakerConfig.from(c)
    engine?.setConfig(config)
  }

  /** The module's socket with this id is gone: nothing more can be reported, so the speaker stops now (fail closed). */
  fun onSocketClosed(id: Int) {
    if (id != uplinkSocketId) return
    uplink = null
    uplinkSocketId = -1
    engine?.shutdown("link")
  }

  /** The JS runtime is gone or the node is switched off. */
  fun stop(reason: String) {
    engine?.shutdown(reason)
  }

  // ── internals ────────────────────────────────────────────────────────
  private fun newEngine(ctx: Context): SpeakerEngine =
    SpeakerEngine(
      sinkFactory = { AudioTrackSink() },
      route = CommunicationRoute(ctx),
      listener = object : SpeakerListener {
        override fun state(utt: String, state: String, tMs: Long, playedMs: Long, reason: String) {
          try {
            uplink?.send(SpeakerFrames.stateJson(utt, state, tMs, playedMs, reason))
          } catch (_: Throwable) {
          }
        }

        override fun started(utt: String, corr: String, seq: Int, envelope: DoubleArray, startedMs: Long) {
          emit(mapOf("type" to "started", "utt" to utt, "corr" to corr, "seq" to seq, "startedMs" to startedMs.toDouble(), "envelope" to envelope.toList()))
        }

        override fun ended(utt: String, corr: String, state: String, playedMs: Long, reason: String) {
          emit(mapOf("type" to "ended", "utt" to utt, "corr" to corr, "state" to state, "playedMs" to playedMs.toDouble(), "reason" to reason))
        }

        override fun ducked(on: Boolean) {
          emit(mapOf("type" to "duck", "on" to on))
        }

        override fun active(on: Boolean) {
          NodeAudio.setSpeaking(on) // the microphone's stricter gate and the `tts: true` tag follow the speaker itself
        }
      },
      nowMs = { System.currentTimeMillis() },
      config = config,
    )

  private fun emit(m: Map<String, Any?>) {
    try {
      onEvent?.invoke(m)
    } catch (_: Throwable) {
    }
  }

  private fun ensurePump(e: SpeakerEngine) {
    if (pump != null) return // called under `lock`; the thread clears it under the same lock when it has nothing left
    val gen = ++pumpGen
    val t = Thread({
      try {
        while (gen == pumpGen) {
          if (!e.pump()) {
            // Nothing left to watch. Re-check under the lock: a frame may have arrived while this thread decided to exit.
            synchronized(lock) {
              if (e.pump()) return@synchronized
              if (pump === Thread.currentThread()) pump = null
              return@Thread
            }
          }
          Thread.sleep(PUMP_MS)
        }
      } catch (_: InterruptedException) {
      } catch (t: Throwable) {
        Log.w(TAG, "pump: ${t.javaClass.simpleName}")
        synchronized(lock) { if (pump === Thread.currentThread()) pump = null }
      }
    }, "hermes-node-speaker")
    t.isDaemon = true
    pump = t
    t.start()
  }

  // ── the speaker ──────────────────────────────────────────────────────
  /** `AudioTrack`: 24 kHz mono PCM16, stream mode, voice-communication usage (the echo canceller's reference). */
  private class AudioTrackSink : SpeakerSink {
    private val track: AudioTrack
    /** Head position at the last flush: a flush does not reset it on every Android version, so it is subtracted. */
    private var base = 0L
    private val ts = AudioTimestamp()

    init {
      val min = AudioTrack.getMinBufferSize(SpeakerWire.RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
      val buffer = maxOf(min, SpeakerWire.bytesForMs(600)) // 600 ms: the engine feeds 400 ms ahead
      val b = AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build(),
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SpeakerWire.RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build(),
        )
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(buffer)
      if (Build.VERSION.SDK_INT >= 26) b.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
      track = b.build()
      if (track.state != AudioTrack.STATE_INITIALIZED) {
        track.release()
        throw IllegalStateException("AudioTrack not initialised")
      }
    }

    override fun write(pcm: ByteArray, off: Int, len: Int): Int {
      val n = track.write(pcm, off, len, AudioTrack.WRITE_NON_BLOCKING)
      return if (n < 0) throw IllegalStateException("AudioTrack.write $n") else n
    }

    override fun play() = track.play()

    override fun pause() = track.pause()

    override fun flush() {
      track.flush()
      base = head()
    }

    override fun setGain(gain: Float) {
      track.setVolume(gain.coerceIn(0f, 1f))
    }

    private fun head(): Long = track.playbackHeadPosition.toLong() and 0xffffffffL

    override fun framesPlayed(): Long = (head() - base).coerceAtLeast(0)

    override fun wallMsOfFrame(frame: Long): Long? {
      if (!track.getTimestamp(ts)) return null
      // `ts` says: the frame `ts.framePosition` is (was) presented at `ts.nanoTime` on the monotonic clock. Every other
      // frame is a fixed number of 1/24 000 s away from it; the monotonic instant becomes this phone's wall clock.
      val framesFromTs = frame + base - ts.framePosition
      val nanos = ts.nanoTime + framesFromTs * 1_000_000_000L / SpeakerWire.RATE
      return System.currentTimeMillis() + (nanos - System.nanoTime()) / 1_000_000L
    }

    override fun release() {
      try {
        track.release()
      } catch (_: Throwable) {
      }
    }
  }

  /**
   * Communication mode on the built-in speaker while a reply plays: that is the route the echo canceller of the
   * microphone references. Other audio on the phone is affected while it is on (accepted on a dedicated node, §4.3); the
   * previous mode and speaker state are put back when the route is left.
   */
  private class CommunicationRoute(ctx: Context) : SpeakerRoute {
    private val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var prevMode = AudioManager.MODE_NORMAL
    @Suppress("DEPRECATION")
    private var prevSpeaker = false

    @Suppress("DEPRECATION")
    override fun enter() {
      try {
        prevMode = am.mode
        prevSpeaker = am.isSpeakerphoneOn
        am.mode = AudioManager.MODE_IN_COMMUNICATION
        if (Build.VERSION.SDK_INT >= 31) {
          val speaker = am.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
          if (speaker != null) am.setCommunicationDevice(speaker) else am.isSpeakerphoneOn = true
        } else {
          am.isSpeakerphoneOn = true
        }
      } catch (e: Throwable) {
        Log.w(TAG, "route enter: ${e.javaClass.simpleName}")
      }
    }

    @Suppress("DEPRECATION")
    override fun leave() {
      try {
        if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice()
        am.isSpeakerphoneOn = prevSpeaker
        am.mode = prevMode
      } catch (e: Throwable) {
        Log.w(TAG, "route leave: ${e.javaClass.simpleName}")
      }
    }
  }
}
