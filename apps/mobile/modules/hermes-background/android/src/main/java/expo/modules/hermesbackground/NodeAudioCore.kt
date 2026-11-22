package expo.modules.hermesbackground

import java.util.Locale

/**
 * Mate node microphone (MP-N15) — the part that has no Android in it, so a JVM unit test can drive it with
 * recorded PCM: the wire numbers, the config, the gate state machine, the chunker, the 2 s drop-oldest queue and
 * the frame builders. Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §2.3–§2.5.
 *
 * Rules this file keeps:
 *  - nothing is written to disk, ever (the pre-roll ring and the queue are RAM);
 *  - audio frames are built here as JSON text and handed to the node socket directly: JS never sees a sample;
 *  - the phone gate is tuned for recall, not precision (the PC recorder stays the authority, finding 2);
 *  - message and audio content is never logged.
 */
object NodeAudioWire {
  const val RATE = 16_000
  const val FRAME_SAMPLES = 480
  const val FRAME_BYTES = 960
  const val FRAME_MS = 30
  /** A steady chunk carries at most this many frames; only chunk 0 may carry the pre-roll (§2.5). */
  const val MAX_CHUNK_FRAMES = 16
  const val MAX_FIRST_CHUNK_FRAMES = 34
  const val MAX_CHUNK_BYTES = 32_768
  /** The gateway's frame limit (`MAX_FRAME`). */
  const val MAX_FRAME_JSON = 65_536
  const val MAX_STREAM_MS = 120_000L
  const val QUEUE_MAX_MS = 2_000
  const val HB_PERIOD_MS = 1_000L
  const val DUTY_WINDOW_MS = 600_000L
  const val NOISY_DUTY = 0.5
  const val NOISY_STEP = 0.1
  const val NOISY_MAX = 0.7
}

/** `node.config.audio` (§2.9), clamped to the ranges the gateway validates with. */
data class AudioConfig(
  val source: String = "voice_communication",
  val aec: Boolean = true,
  val ns: Boolean = true,
  val agc: Boolean = false,
  val gateStart: Double = 0.35,
  val gateStop: Double = 0.25,
  val prerollMs: Int = 480,
  val hangoverMs: Int = 2_100,
  val chunkFrames: Int = 3,
  val ttsGate: Double = 0.6,
  val ttsMinVoicedMs: Int = 150,
  val duckDb: Double = -12.0,
  val volume: Double = 0.7,
) {
  /** Changing one of these needs a new `AudioRecord` (the gate values apply live). */
  fun captureDiffers(o: AudioConfig) = source != o.source || aec != o.aec || ns != o.ns || agc != o.agc

  companion object {
    private fun num(v: Any?): Double? = (v as? Number)?.toDouble()?.takeIf { it.isFinite() }

    fun fromMap(m: Map<String, Any?>?): AudioConfig {
      val d = AudioConfig()
      if (m == null) return d
      fun unit(k: String, def: Double) = num(m[k])?.takeIf { it in 0.0..1.0 } ?: def
      fun int(k: String, def: Int, lo: Int, hi: Int) =
        num(m[k])?.takeIf { it == Math.floor(it) && it >= lo && it <= hi }?.toInt() ?: def
      val src = (m["source"] as? String)?.takeIf { it == "voice_communication" || it == "voice_recognition" } ?: d.source
      var start = unit("gate_start", d.gateStart)
      val stop = unit("gate_stop", d.gateStop)
      if (stop > start) start = stop // hysteresis: start >= stop
      return AudioConfig(
        source = src,
        aec = m["aec"] as? Boolean ?: d.aec,
        ns = m["ns"] as? Boolean ?: d.ns,
        agc = m["agc"] as? Boolean ?: d.agc,
        gateStart = start,
        gateStop = stop,
        prerollMs = int("preroll_ms", d.prerollMs, 0, 5_000),
        hangoverMs = int("hangover_ms", d.hangoverMs, 0, 10_000),
        chunkFrames = int("chunk_frames", d.chunkFrames, 1, NodeAudioWire.MAX_CHUNK_FRAMES),
        ttsGate = unit("tts_gate", d.ttsGate),
        ttsMinVoicedMs = int("tts_min_voiced_ms", d.ttsMinVoicedMs, 0, 2_000),
        duckDb = num(m["duck_db"])?.takeIf { it in -60.0..0.0 } ?: d.duckDb,
        volume = unit("volume", d.volume),
      )
    }
  }
}

/** Standard base64 (RFC 4648, padded). Own code so the module does not depend on an API level (`java.util.Base64` is 26+). */
object Base64Lite {
  private val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray()

  fun encode(b: ByteArray, off: Int = 0, len: Int = b.size - off): String {
    val out = StringBuilder((len + 2) / 3 * 4)
    var i = off
    val end = off + len
    while (i + 2 < end) {
      val v = (b[i].toInt() and 0xff shl 16) or (b[i + 1].toInt() and 0xff shl 8) or (b[i + 2].toInt() and 0xff)
      out.append(ALPHABET[v shr 18 and 63]).append(ALPHABET[v shr 12 and 63]).append(ALPHABET[v shr 6 and 63]).append(ALPHABET[v and 63])
      i += 3
    }
    when (end - i) {
      1 -> {
        val v = b[i].toInt() and 0xff shl 16
        out.append(ALPHABET[v shr 18 and 63]).append(ALPHABET[v shr 12 and 63]).append("==")
      }
      2 -> {
        val v = (b[i].toInt() and 0xff shl 16) or (b[i + 1].toInt() and 0xff shl 8)
        out.append(ALPHABET[v shr 18 and 63]).append(ALPHABET[v shr 12 and 63]).append(ALPHABET[v shr 6 and 63]).append('=')
      }
    }
    return out.toString()
  }
}

object Pcm {
  /** 480 little-endian samples → 960 bytes. */
  fun toBytes(s: ShortArray, n: Int = s.size): ByteArray {
    val b = ByteArray(n * 2)
    for (i in 0 until n) {
      b[2 * i] = (s[i].toInt() and 0xff).toByte()
      b[2 * i + 1] = (s[i].toInt() shr 8 and 0xff).toByte()
    }
    return b
  }

  fun toShorts(b: ByteArray, off: Int = 0, samples: Int = (b.size - off) / 2): ShortArray {
    val s = ShortArray(samples)
    for (i in 0 until samples) s[i] = ((b[off + 2 * i].toInt() and 0xff) or (b[off + 2 * i + 1].toInt() shl 8)).toShort()
    return s
  }

  /** Mean power of a frame as a fraction of full scale squared (0..1). */
  fun power(s: ShortArray): Double {
    if (s.isEmpty()) return 0.0
    var acc = 0.0
    for (v in s) acc += v.toDouble() * v.toDouble()
    return acc / s.size / (32768.0 * 32768.0)
  }

  fun db(power: Double): Double = if (power < 1e-12) -120.0 else 10.0 * Math.log10(power)
}

/** One frame in, a probability out. The Silero model and the RMS fallback both fit. */
interface VadModel {
  val name: String
  /** `frame` is 480 samples; the answer is for the audio up to its end. */
  fun probability(frame: ShortArray): Double
  fun reset()
}

/**
 * Fallback gate when the ONNX model cannot load: a port of the PC's `RmsVad` (`vad.py:259-292`): adaptive floor
 * (slow EMA on unvoiced frames) + absolute floor −45 dB, speech = +12 dB over the floor. Answers 1.0 / 0.0, so
 * both hysteresis thresholds are met by construction.
 */
class RmsVad(
  private val absFloorDb: Double = -45.0,
  private val threshDb: Double = 12.0,
  private val alpha: Double = 0.05,
  private val floorMinDb: Double = -75.0,
  private val floorMaxDb: Double = -35.0,
) : VadModel {
  override val name = "rms"
  private var floorDb: Double? = null

  override fun probability(frame: ShortArray): Double {
    val db = Pcm.db(Pcm.power(frame))
    val floor = floorDb ?: minOf(db, -40.0).also { floorDb = it }
    val voiced = db > maxOf(floor + threshDb, absFloorDb)
    if (!voiced) floorDb = (alpha * db + (1.0 - alpha) * floor).coerceIn(floorMinDb, floorMaxDb)
    return if (voiced) 1.0 else 0.0
  }

  override fun reset() {
    floorDb = null
  }
}

/**
 * A model that must never stop the microphone: a throw from the primary (the ONNX model) is counted, the last good
 * answer holds, and after `maxFailures` in a row the gate degrades to the fallback (adaptive RMS) for good — the same
 * degrade-don't-stop habit as the PC's `make_vad`. `onFallback` tells the engine once (a status line, never audio).
 */
class GuardedVad(
  private var active: VadModel,
  private val fallback: () -> VadModel,
  private val maxFailures: Int = 5,
  private val onFallback: (String) -> Unit = {},
) : VadModel, AutoCloseable {
  override val name: String get() = active.name
  private var failures = 0
  private var last = 0.0
  private var degraded = false

  val isDegraded: Boolean get() = degraded

  override fun close() {
    try {
      (active as? AutoCloseable)?.close()
    } catch (_: Throwable) {
    }
  }

  override fun probability(frame: ShortArray): Double {
    try {
      val p = active.probability(frame)
      failures = 0
      last = p
      return p
    } catch (e: Throwable) {
      if (degraded) return last
      failures++
      if (failures >= maxFailures) {
        degraded = true
        close() // the broken model's session
        active = fallback()
        onFallback(e.javaClass.simpleName)
        return active.probability(frame).also { last = it }
      }
      return last
    }
  }

  override fun reset() {
    try {
      active.reset()
    } catch (_: Throwable) {
      /* a failed reset must not stop capture */
    }
    last = 0.0
  }
}

/** Short-term level for `audio.hb.level_db`: mean power over the last ~1 s of frames. */
class LevelMeter(private val frames: Int = 33) {
  private val ring = DoubleArray(frames)
  private var n = 0
  private var i = 0

  fun add(power: Double) {
    ring[i] = power
    i = (i + 1) % frames
    if (n < frames) n++
  }

  fun levelDb(): Double = if (n == 0) -120.0 else Pcm.db(ring.take(n).average()).coerceIn(-120.0, 0.0)
}

/** Fraction of the last 10 minutes the gate was open (one-second buckets). */
class DutyTracker(private val windowMs: Long = NodeAudioWire.DUTY_WINDOW_MS) {
  private val buckets = (windowMs / 1000).toInt()
  private val ids = LongArray(buckets) { -1L }
  private val open = IntArray(buckets)
  private val total = IntArray(buckets)
  private var firstMs = -1L
  private var lastMs = 0L

  fun add(tMs: Long, gateOpen: Boolean) {
    if (firstMs < 0) firstMs = tMs
    lastMs = tMs
    val id = tMs / 1000
    val idx = (id % buckets).toInt()
    if (ids[idx] != id) {
      ids[idx] = id
      open[idx] = 0
      total[idx] = 0
    }
    total[idx] += NodeAudioWire.FRAME_MS
    if (gateOpen) open[idx] += NodeAudioWire.FRAME_MS
  }

  /** How much of the window has been observed (the first 10 minutes are a partial window). */
  fun coveredMs(): Long = if (firstMs < 0) 0 else minOf(windowMs, lastMs - firstMs)

  fun duty(): Double {
    if (firstMs < 0) return 0.0
    val minId = lastMs / 1000 - buckets + 1
    var o = 0L
    var t = 0L
    for (k in 0 until buckets) {
      if (ids[k] >= minId) {
        o += open[k]
        t += total[k]
      }
    }
    return if (t == 0L) 0.0 else o.toDouble() / t
  }

  fun reset() {
    ids.fill(-1L)
    firstMs = -1L
  }
}

/** The four `audio.*` node → gateway frames as JSON text (§2.5). */
sealed class Out {
  /** Milliseconds of audio inside (chunks only). */
  open val ms: Int get() = 0
  abstract fun json(): String

  class Start(
    val stream: String,
    val t0Ms: Long,
    val prerollMs: Int,
    val src: String,
    val aec: Boolean,
    val tts: Boolean,
  ) : Out() {
    override fun json() =
      "{\"type\":\"audio.start\",\"stream\":${q(stream)},\"codec\":\"pcm_s16le\",\"rate\":16000,\"ch\":1,\"frame_ms\":30," +
        "\"t0_ms\":$t0Ms,\"preroll_ms\":$prerollMs,\"src\":${q(src)},\"aec\":$aec,\"tts\":$tts}"
  }

  class Chunk(
    val stream: String,
    val n: Int,
    val tMs: Long,
    val frames: Int,
    val vad: Double,
    val tts: Boolean,
    val pcm: ByteArray,
  ) : Out() {
    override val ms get() = frames * NodeAudioWire.FRAME_MS
    override fun json() =
      "{\"type\":\"audio.chunk\",\"stream\":${q(stream)},\"n\":$n,\"t_ms\":$tMs,\"frames\":$frames,\"vad\":${num(vad, 2)}," +
        "\"tts\":$tts,\"data\":\"${Base64Lite.encode(pcm)}\"}"
  }

  class End(val stream: String, val n: Int, val tEndMs: Long, val reason: String, val droppedMs: Int = 0) : Out() {
    override fun json() =
      "{\"type\":\"audio.end\",\"stream\":${q(stream)},\"n\":$n,\"t_end_ms\":$tEndMs,\"reason\":${q(reason)}" +
        (if (droppedMs > 0) ",\"dropped_ms\":$droppedMs" else "") + "}"
  }

  companion object {
    fun q(s: String): String {
      val b = StringBuilder(s.length + 2).append('"')
      for (c in s) when {
        c == '"' -> b.append("\\\"")
        c == '\\' -> b.append("\\\\")
        c < ' ' -> b.append(String.format(Locale.ROOT, "\\u%04x", c.code))
        else -> b.append(c)
      }
      return b.append('"').toString()
    }

    fun num(v: Double, decimals: Int): String = String.format(Locale.ROOT, "%.${decimals}f", v)
  }
}

/** `audio.hb` (§2.5): every second while the microphone is wanted, also with the gate closed. */
object Heartbeat {
  fun json(
    tMs: Long,
    state: String,
    gateOpen: Boolean,
    src: String,
    aec: Boolean,
    ns: Boolean,
    levelDb: Double,
    duty10m: Double,
    droppedMs: Int,
    reason: String? = null,
  ): String =
    "{\"type\":\"audio.hb\",\"t_ms\":$tMs,\"state\":${Out.q(state)},\"gate\":\"${if (gateOpen) "open" else "closed"}\"," +
      "\"src\":${Out.q(src)},\"aec\":$aec,\"ns\":$ns,\"level_db\":${Out.num(levelDb.coerceIn(-120.0, 20.0), 1)}," +
      "\"gate_duty_10m\":${Out.num(duty10m.coerceIn(0.0, 1.0), 2)},\"dropped_ms\":$droppedMs" +
      (if (reason != null) ",\"reason\":${Out.q(reason.take(64))}" else "") + "}"
}

/** The gate raised its threshold because it stayed open most of 10 minutes (a TV must not become a 44 KB/s stream). */
class NoisyEvent(val duty: Double, val threshold: Double)

/**
 * The gate state machine, the pre-roll ring and the chunker (§2.3, §2.5).
 *
 * Per 30 ms frame the caller passes the PCM, the capture time and the model's probability. Out comes a list of
 * `Out` frames in order (`Start`, `Chunk`…, `End`). Rules:
 *  - voiced = hysteresis on the probability (start / stop thresholds); the gate opens on the first voiced frame
 *    and closes `hangoverMs` after the last one (≥ the PC's turn cap, so the PC decides where a phrase ends);
 *  - `Start` goes out together with chunk 0 (pre-roll + the frames up to the onset), so a stream never starts empty;
 *  - while the speaker plays (`speaking`): threshold `ttsGate` and `ttsMinVoicedMs` of consecutive voice before
 *    the gate opens, so residual echo does not open it;
 *  - a stream is cut at 120 s (`rotate`) and a new one starts at once;
 *  - `n` is assigned when a chunk is made: a chunk the queue later drops leaves a hole in `n`, which is how the PC
 *    learns of the discontinuity (it ends the stream with a gap and does not wait).
 */
class GateMachine(
  cfg: AudioConfig,
  var src: String = cfg.source,
  private val newStreamId: () -> String,
) {
  var cfg: AudioConfig = cfg
    set(v) {
      field = v
      trimRing()
    }
  var aec: Boolean = cfg.aec

  /** Called when the gate opens; `true` = while the speaker was playing (the barge-in moment, §4.7). */
  var onOpen: ((Boolean) -> Unit)? = null

  private val ring = ArrayDeque<Pair<ByteArray, Long>>() // frames before the gate opened (pre-roll), RAM only
  private val pending = ArrayList<ByteArray>()
  private var pendingT = 0L
  private var pendingTts = false
  private var pendingVad = 0.0
  private var stream: String? = null
  private var startMsg: Out.Start? = null
  private var nextN = 0
  private var openedAt = 0L
  private var lastVoicedAt = 0L
  private var voiced = false
  private var voicedRun = 0
  private var boost = 0.0
  private var lastNoisyCheck = 0L
  private var lastNoisyAdjust = Long.MIN_VALUE
  private var pendingNoisy: NoisyEvent? = null
  private val duty = DutyTracker()

  val isOpen: Boolean get() = stream != null

  /** The effective start threshold (config + the noisy-gate boost, max 0.7). */
  fun startThreshold(): Double = minOf(NodeAudioWire.NOISY_MAX, cfg.gateStart + boost).coerceAtLeast(cfg.gateStart)

  fun dutyIn10m(): Double = duty.duty()

  fun takeNoisy(): NoisyEvent? = pendingNoisy.also { pendingNoisy = null }

  private fun prerollFrames() = cfg.prerollMs / NodeAudioWire.FRAME_MS

  private fun ttsMinFrames() = (cfg.ttsMinVoicedMs + NodeAudioWire.FRAME_MS - 1) / NodeAudioWire.FRAME_MS

  private fun trimRing() {
    val cap = prerollFrames() + ttsMinFrames()
    while (ring.size > cap) ring.removeFirst()
  }

  fun onFrame(pcm: ByteArray, tMs: Long, p: Double, speaking: Boolean, muted: Boolean = false): List<Out> {
    require(pcm.size == NodeAudioWire.FRAME_BYTES) { "a frame is 960 bytes" }
    val out = ArrayList<Out>(2)
    if (muted) {
      // No AEC and the node speaks: it mutes its own uplink (§2.1). The ring is dropped too: it holds our own voice.
      out += closeStream("stop", tMs)
      ring.clear()
      voiced = false
      voicedRun = 0
      duty.add(tMs, false)
      return out
    }

    val start = if (speaking) maxOf(cfg.ttsGate, startThreshold()) else startThreshold()
    val stop = minOf(cfg.gateStop, start)
    if (p >= start) voiced = true else if (p < stop) voiced = false
    voicedRun = if (voiced) voicedRun + 1 else 0
    if (voiced) lastVoicedAt = tMs
    duty.add(tMs, isOpen)
    checkNoisy(tMs)

    if (isOpen) {
      if (tMs - openedAt >= NodeAudioWire.MAX_STREAM_MS) {
        out += closeStream("rotate", tMs)
        openStream(tMs, tMs, 0, speaking)
      }
      append(pcm, tMs, p, speaking, out)
      if (!voiced && tMs - lastVoicedAt >= cfg.hangoverMs) out += closeStream("hangover", tMs + NodeAudioWire.FRAME_MS)
      return out
    }

    // Gate closed: the frame joins the pre-roll ring; a voiced run (long enough while the speaker plays) opens it.
    val needed = if (speaking) maxOf(1, ttsMinFrames()) else 1
    if (voiced && voicedRun >= needed) {
      // The ring may hold more than the pre-roll (it also covers the echo-gate wait): take the pre-roll plus the
      // frames of the voiced run that came before this one.
      val skip = (ring.size - (prerollFrames() + voicedRun - 1)).coerceAtLeast(0)
      val burst = ArrayList<ByteArray>(ring.size + 1)
      for ((k, f) in ring.withIndex()) if (k >= skip) burst += f.first
      burst += pcm
      val firstT = if (burst.size == 1) tMs else ring[skip].second
      ring.clear()
      // The onset is the first frame of the current voiced run: everything before it is pre-roll.
      val prerollMs = (burst.size - voicedRun).coerceAtLeast(0) * NodeAudioWire.FRAME_MS
      openStream(firstT, tMs, prerollMs, speaking)
      onOpen?.invoke(speaking)
      flushBurst(burst, firstT, p, speaking, out)
    } else {
      ring.addLast(pcm to tMs)
      trimRing()
    }
    return out
  }

  /** Close an open stream (consent off, pause, yield, socket going away). Nothing is replayed later. */
  fun stop(reason: String, tMs: Long): List<Out> {
    val out = closeStream(reason, tMs)
    ring.clear()
    voiced = false
    voicedRun = 0
    return out
  }

  fun reset() {
    stream = null
    startMsg = null
    pending.clear()
    ring.clear()
    voiced = false
    voicedRun = 0
    nextN = 0
    duty.reset()
    boost = 0.0
    lastNoisyAdjust = Long.MIN_VALUE
    pendingNoisy = null
  }

  // ── internals ────────────────────────────────────────────────────────
  private fun openStream(t0: Long, nowMs: Long, prerollMs: Int, speaking: Boolean) {
    stream = newStreamId()
    nextN = 0
    openedAt = nowMs
    pending.clear()
    startMsg = Out.Start(stream!!, t0, prerollMs, src, aec, speaking)
  }

  private fun append(pcm: ByteArray, tMs: Long, p: Double, speaking: Boolean, out: MutableList<Out>) {
    if (pending.isEmpty()) pendingT = tMs
    pending += pcm
    pendingTts = pendingTts || speaking
    pendingVad = p
    if (pending.size >= minOf(cfg.chunkFrames, NodeAudioWire.MAX_CHUNK_FRAMES)) flush(out)
  }

  /** The opening burst: pre-roll in chunks of up to 34 frames for chunk 0, 16 after (the gateway's limits). */
  private fun flushBurst(frames: List<ByteArray>, firstT: Long, p: Double, speaking: Boolean, out: MutableList<Out>) {
    var i = 0
    var t = firstT
    while (i < frames.size) {
      val limit = if (nextN == 0) NodeAudioWire.MAX_FIRST_CHUNK_FRAMES else NodeAudioWire.MAX_CHUNK_FRAMES
      val take = minOf(limit, frames.size - i)
      pending.clear()
      for (k in i until i + take) pending += frames[k]
      pendingT = t
      pendingTts = speaking
      pendingVad = p
      flush(out)
      i += take
      t += take.toLong() * NodeAudioWire.FRAME_MS
    }
  }

  private fun flush(out: MutableList<Out>) {
    if (pending.isEmpty()) return
    val id = stream ?: return
    val buf = ByteArray(pending.size * NodeAudioWire.FRAME_BYTES)
    for ((k, f) in pending.withIndex()) System.arraycopy(f, 0, buf, k * NodeAudioWire.FRAME_BYTES, NodeAudioWire.FRAME_BYTES)
    startMsg?.let {
      out += it
      startMsg = null
    }
    out += Out.Chunk(id, nextN++, pendingT, pending.size, Math.round(pendingVad * 100) / 100.0, pendingTts, buf)
    pending.clear()
    pendingTts = false
  }

  private fun closeStream(reason: String, tEndMs: Long): List<Out> {
    val id = stream ?: return emptyList()
    val out = ArrayList<Out>(2)
    flush(out)
    val hadChunks = startMsg == null // Start is cleared when the first chunk went out
    if (hadChunks) out += Out.End(id, nextN - 1, tEndMs, reason)
    stream = null
    startMsg = null
    pending.clear()
    return out
  }

  private fun checkNoisy(tMs: Long) {
    if (tMs - lastNoisyCheck < 1_000) return
    lastNoisyCheck = tMs
    if (duty.coveredMs() < NodeAudioWire.DUTY_WINDOW_MS * 95 / 100) return
    if (lastNoisyAdjust != Long.MIN_VALUE && tMs - lastNoisyAdjust < NodeAudioWire.DUTY_WINDOW_MS) return
    val d = duty.duty()
    if (d <= NodeAudioWire.NOISY_DUTY) return
    lastNoisyAdjust = tMs
    val before = startThreshold()
    boost += NodeAudioWire.NOISY_STEP
    val after = startThreshold()
    if (after > before + 1e-9) pendingNoisy = NoisyEvent(d, after)
  }
}

/**
 * The bounded queue between capture and the socket: at most 2 s of unsent audio; beyond that the OLDEST chunk is
 * dropped (control frames never are) and counted. Thread-safe: capture offers, the uplink thread polls.
 */
class UplinkQueue(private val capMs: Int = NodeAudioWire.QUEUE_MAX_MS) {
  private val items = ArrayDeque<Out>()
  private var chunkMs = 0
  private var dropped = 0

  @Synchronized
  fun offer(o: Out): Int {
    items.addLast(o)
    chunkMs += o.ms
    var droppedNow = 0
    while (chunkMs > capMs) {
      val it = items.iterator()
      var removed = false
      while (it.hasNext()) {
        val x = it.next()
        if (x is Out.Chunk && x !== o) {
          it.remove()
          chunkMs -= x.ms
          droppedNow += x.ms
          removed = true
          break
        }
      }
      if (!removed) break // only the newest chunk is left: keep it
    }
    dropped += droppedNow
    return droppedNow
  }

  @Synchronized
  fun poll(): Out? {
    val o = items.removeFirstOrNull() ?: return null
    chunkMs -= o.ms
    return o
  }

  /** The socket is gone: nothing is replayed. Returns the milliseconds of audio that were thrown away. */
  @Synchronized
  fun clear(): Int {
    val ms = chunkMs
    items.clear()
    chunkMs = 0
    dropped += ms
    return ms
  }

  @Synchronized
  fun pendingMs(): Int = chunkMs

  @Synchronized
  fun size(): Int = items.size

  /** Dropped audio since the last call (for `audio.hb.dropped_ms`). */
  @Synchronized
  fun takeDroppedMs(): Int = dropped.also { dropped = 0 }
}
