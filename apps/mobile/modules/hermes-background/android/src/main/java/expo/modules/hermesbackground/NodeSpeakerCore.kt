package expo.modules.hermesbackground

/**
 * Mate node speaker (MP-N16) — the part that has no Android in it, so a JVM unit test drives it with a fake speaker
 * and a fake clock: the `tts.*` frame parser, the playback queue, `tts.state`, the duck / restore and the barge-in
 * flush. Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §4.2, §4.3, §4.7, §6.3.
 *
 * Rules this file keeps:
 *  - sentences (utts) play in the order their `tts.begin` arrived, gapless, through one speaker;
 *  - `tts.state started` carries the time of the first AUDIBLE sample (the speaker's own timestamp), which is what the
 *    mouth on the face is anchored to; a lost `started` is what makes the PC fall back (breaker, §4.1), so a speaker
 *    that does not move is reported as `failed` instead of staying silent;
 *  - a stop flushes the speaker at once and rewinds whatever else was queued, so a stop of ONE sentence never eats the
 *    audio of another;
 *  - the duck is local and reversible: -12 dB the moment the owner's voice opens the mic gate, back after 1.5 s unless
 *    a stop came first (§4.7);
 *  - nothing is written to disk; sentence text and audio are never logged (the parser drops `text` on purpose).
 */
object SpeakerWire {
  const val RATE = 24_000
  const val MAX_SAMPLES = 720_000
  const val CHUNK_MAX_BYTES = 32_768
  const val MAX_ENVELOPE = 4_096
  /** Playback starts when this much is buffered or the whole sentence has arrived (§4.2). */
  const val START_BUFFER_MS = 100
  /** How far ahead of the speaker's head the engine feeds it: a flush then throws away at most this much. */
  const val LEAD_MS = 400
  /** Head did not move this long after `play()`: the output is stuck, say so (the PC then falls back). */
  const val NO_OUTPUT_MS = 1_000L
  /** A ducked speaker is restored this long after the last duck unless a `tts.stop` came first (§4.7). */
  const val DUCK_HOLD_MS = 1_500L
  const val RESTORE_RAMP_MS = 200L
  /** The mic keeps its stricter "speaking" gate this long after the last sample (room tail of the reply). */
  const val SPEAKING_TAIL_MS = 600L
  /** The communication route (AEC reference) is held this long after the queue drained: the next sentence of the same reply is not a cold start. */
  const val ROUTE_TAIL_MS = 3_000L
  const val MAX_QUEUED_UTTS = 16
  const val STOPPED_KEEP = 64
  const val STATE_REASON_MAX = 64

  fun bytesForMs(ms: Int): Int = RATE / 1000 * ms * 2
}

/** `node.config.audio.volume` / `duck_db` for the speaker. */
data class SpeakerConfig(val volume: Double = 0.7, val duckDb: Double = -12.0) {
  val duckFactor: Double get() = Math.pow(10.0, duckDb.coerceIn(-60.0, 0.0) / 20.0)

  companion object {
    fun from(c: AudioConfig) = SpeakerConfig(c.volume, c.duckDb)
  }
}

// ── a strict little JSON reader (org.json is a stub on a plain JVM; the frames here are small and flat) ───────────
/** Numbers come back as Double, objects as Map, arrays as List. Anything malformed is `null` — never an exception. */
object FrameJson {
  private const val MAX_DEPTH = 8

  fun parse(text: String): Any? {
    val p = Parser(text)
    return try {
      p.ws()
      val v = p.value(0)
      p.ws()
      if (p.i != text.length) null else v
    } catch (_: Bad) {
      null
    }
  }

  private class Bad : RuntimeException() {
    override fun fillInStackTrace(): Throwable = this
  }

  private class Parser(val s: String) {
    var i = 0

    fun ws() {
      while (i < s.length && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++
    }

    fun value(depth: Int): Any? {
      if (depth > MAX_DEPTH || i >= s.length) throw Bad()
      return when (val c = s[i]) {
        '{' -> obj(depth)
        '[' -> arr(depth)
        '"' -> str()
        't' -> lit("true", true)
        'f' -> lit("false", false)
        'n' -> lit("null", null)
        else -> if (c == '-' || c in '0'..'9') num() else throw Bad()
      }
    }

    private fun lit(word: String, v: Any?): Any? {
      if (!s.startsWith(word, i)) throw Bad()
      i += word.length
      return v
    }

    private fun num(): Double {
      val st = i
      if (s[i] == '-') i++
      while (i < s.length && (s[i] in '0'..'9' || s[i] == '.' || s[i] == 'e' || s[i] == 'E' || s[i] == '+' || s[i] == '-')) i++
      return s.substring(st, i).toDoubleOrNull()?.takeIf { it.isFinite() } ?: throw Bad()
    }

    private fun str(): String {
      i++ // opening quote
      val b = StringBuilder()
      while (true) {
        if (i >= s.length) throw Bad()
        val c = s[i++]
        when {
          c == '"' -> return b.toString()
          c == '\\' -> {
            if (i >= s.length) throw Bad()
            when (s[i++]) {
              '"' -> b.append('"')
              '\\' -> b.append('\\')
              '/' -> b.append('/')
              'b' -> b.append('\b')
              'f' -> b.append('\u000c')
              'n' -> b.append('\n')
              'r' -> b.append('\r')
              't' -> b.append('\t')
              'u' -> {
                if (i + 4 > s.length) throw Bad()
                b.append(s.substring(i, i + 4).toIntOrNull(16)?.toChar() ?: throw Bad())
                i += 4
              }
              else -> throw Bad()
            }
          }
          c < ' ' -> throw Bad()
          else -> b.append(c)
        }
      }
    }

    private fun arr(depth: Int): List<Any?> {
      i++
      val out = ArrayList<Any?>()
      ws()
      if (i < s.length && s[i] == ']') {
        i++
        return out
      }
      while (true) {
        ws()
        out += value(depth + 1)
        ws()
        if (i >= s.length) throw Bad()
        when (s[i++]) {
          ',' -> continue
          ']' -> return out
          else -> throw Bad()
        }
      }
    }

    private fun obj(depth: Int): Map<String, Any?> {
      i++
      val out = LinkedHashMap<String, Any?>()
      ws()
      if (i < s.length && s[i] == '}') {
        i++
        return out
      }
      while (true) {
        ws()
        if (i >= s.length || s[i] != '"') throw Bad()
        val k = str()
        ws()
        if (i >= s.length || s[i++] != ':') throw Bad()
        ws()
        out[k] = value(depth + 1)
        ws()
        if (i >= s.length) throw Bad()
        when (s[i++]) {
          ',' -> continue
          '}' -> return out
          else -> throw Bad()
        }
      }
    }
  }
}

/** Standard base64 decoder (RFC 4648, padded). Own code, like [Base64Lite] — no API-level dependency. */
object Base64Decode {
  private val INDEX = IntArray(128) { -1 }.also { t ->
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".forEachIndexed { n, c -> t[c.code] = n }
  }

  /** The bytes, or null when the text is not valid padded base64. */
  fun decode(s: String): ByteArray? {
    if (s.length % 4 != 0) return null
    val pad = if (s.endsWith("==")) 2 else if (s.endsWith("=")) 1 else 0
    val out = ByteArray(s.length / 4 * 3 - pad)
    var o = 0
    var i = 0
    while (i < s.length) {
      var v = 0
      var n = 0
      for (k in 0 until 4) {
        val c = s[i + k]
        val d = if (c == '=') {
          if (i + 4 != s.length || k < 4 - pad) return null
          0
        } else {
          if (c.code >= 128 || INDEX[c.code] < 0) return null
          INDEX[c.code]
        }
        v = v shl 6 or d
        n++
      }
      if (n == 4) {
        if (o < out.size) out[o++] = (v shr 16).toByte()
        if (o < out.size) out[o++] = (v shr 8).toByte()
        if (o < out.size) out[o++] = v.toByte()
      }
      i += 4
    }
    return out
  }
}

// ── frames (§4.2) ─────────────────────────────────────────────────────────────────────────────────────────────────
sealed class SpeakerFrame {
  class Begin(
    val utt: String,
    val corr: String,
    val seq: Int,
    val codec: String,
    val rate: Int,
    val ch: Int,
    val samples: Int,
    val chunks: Int,
    val envelope: DoubleArray,
  ) : SpeakerFrame()

  class Chunk(val utt: String, val n: Int, val data: String) : SpeakerFrame()
  class End(val utt: String, val n: Int) : SpeakerFrame()
  class Stop(val utt: String, val reason: String) : SpeakerFrame()
}

object SpeakerFrames {
  /**
   * Cheap test on the raw text: is this a `tts.*` frame? Key order is not a contract (the gateway writes `"type"` first today, its canonical JSON sorts keys), so a frame
   * has to be searched, not prefix-matched. A sentence text that happens to contain this has its quotes escaped, so
   * it cannot match.
   */
  fun looksLikeTts(text: String): Boolean = text.contains("\"type\":\"tts.") || text.contains("\"type\": \"tts.")

  /** The frame, or null when it is not a well-formed gateway → node `tts.*` frame. `text` (the caption) is dropped on purpose. */
  fun parse(text: String): SpeakerFrame? {
    @Suppress("UNCHECKED_CAST")
    val m = FrameJson.parse(text) as? Map<String, Any?> ?: return null
    fun str(k: String) = m[k] as? String
    fun int(k: String): Int? = (m[k] as? Double)?.takeIf { it == Math.floor(it) && it >= 0 && it <= Int.MAX_VALUE }?.toInt()
    val utt = str("utt")?.takeIf { it.isNotEmpty() && it.length <= 128 } ?: return null
    return when (str("type")) {
      "tts.begin" -> {
        val env = (m["envelope"] as? List<*>)
        if (env != null && env.size > SpeakerWire.MAX_ENVELOPE) return null
        SpeakerFrame.Begin(
          utt = utt,
          corr = str("corr")?.takeIf { it.length <= 96 } ?: return null,
          seq = int("seq") ?: return null,
          codec = str("codec") ?: return null,
          rate = int("rate") ?: return null,
          ch = int("ch") ?: return null,
          samples = int("samples") ?: return null,
          chunks = int("chunks") ?: return null,
          envelope = DoubleArray(env?.size ?: 0) { k -> ((env!![k] as? Double) ?: 0.0).coerceIn(0.0, 1.0) },
        )
      }
      "tts.chunk" -> SpeakerFrame.Chunk(utt, int("n") ?: return null, str("data") ?: return null)
      "tts.end" -> SpeakerFrame.End(utt, int("n") ?: return null)
      "tts.stop" -> SpeakerFrame.Stop(utt, (str("reason") ?: "stop").take(32))
      else -> null
    }
  }

  /** `tts.state` (node → gateway, live: no seq, no outbox). */
  fun stateJson(utt: String, state: String, tMs: Long, playedMs: Long, reason: String): String =
    "{\"type\":\"tts.state\",\"utt\":${Out.q(utt)},\"state\":${Out.q(state)},\"t_ms\":${tMs.coerceAtLeast(0)}," +
      "\"played_ms\":${playedMs.coerceAtLeast(0)},\"reason\":${Out.q(reason.take(SpeakerWire.STATE_REASON_MAX))}}"
}

// ── the speaker as the engine sees it ─────────────────────────────────────────────────────────────────────────────
/** A thin wrapper over `AudioTrack` (24 kHz mono PCM16, stream mode). A fake of this shape is the unit test's speaker. */
interface SpeakerSink {
  /** Non-blocking: the bytes taken (0..len, a whole number of samples). */
  fun write(pcm: ByteArray, off: Int, len: Int): Int
  fun play()
  fun pause()
  /** Discard what is buffered. Only called after [pause]. [framesPlayed] counts from 0 again afterwards. */
  fun flush()
  fun setGain(gain: Float)
  /** Frames the speaker has played since creation or the last [flush]. */
  fun framesPlayed(): Long
  /** Wall-clock ms at which `frame` (counted like [framesPlayed]) is or was audible; null until the platform can say. */
  fun wallMsOfFrame(frame: Long): Long?
  fun release()
}

/** The audio route the AEC needs (communication mode, built-in speaker). */
interface SpeakerRoute {
  fun enter()
  fun leave()
}

interface SpeakerListener {
  /** One `tts.state` for the gateway. `tMs` is this phone's clock. */
  fun state(utt: String, state: String, tMs: Long, playedMs: Long, reason: String)
  /** A sentence became audible. `startedMs` = first audible sample, this phone's clock; the mouth is anchored to it. */
  fun started(utt: String, corr: String, seq: Int, envelope: DoubleArray, startedMs: Long)
  /** A sentence ended: `done`, `stopped` or `failed`. */
  fun ended(utt: String, corr: String, state: String, playedMs: Long, reason: String)
  fun ducked(on: Boolean)
  /** Something is queued or still ringing in the room: the microphone's stricter "speaking" gate. */
  fun active(on: Boolean)
}

/**
 * The playback engine. Driven from two threads — the socket thread (frames, stop, duck) and a pump thread that calls
 * [pump] every ~10 ms while [pump] answers `true` — so every entry point is `@Synchronized`; the sink never blocks.
 */
class SpeakerEngine(
  private val sinkFactory: () -> SpeakerSink,
  private val route: SpeakerRoute,
  private val listener: SpeakerListener,
  private val nowMs: () -> Long,
  config: SpeakerConfig = SpeakerConfig(),
) {
  private class Utt(
    val id: String,
    val corr: String,
    val seq: Int,
    val declaredSamples: Int,
    val envelope: DoubleArray,
  ) {
    val pcm = ByteArray(declaredSamples * 2)
    var received = 0
    var nextN = 0
    var complete = false
    var written = 0
    /** The sink's frame index of this sentence's first sample (negative after a rewind: part of it was played). */
    var startFrame = UNSET
    var startedReported = false

    val totalBytes: Int get() = if (complete) received else declaredSamples * 2
    val totalFrames: Long get() = (totalBytes / 2).toLong()
  }

  private var cfg = config
  private val queue = ArrayList<Utt>()
  private val stopped = LinkedHashSet<String>()
  private var sink: SpeakerSink? = null
  private var sinkFrames = 0L
  private var playing = false
  private var playSince = 0L
  private var routeOn = false
  private var activeOn = false
  private var idleSince = -1L

  // duck / restore
  private var ducked = false
  private var duckedAt = 0L
  private var restoreAt = -1L
  private var lastGain = -1f

  // ── frames ──────────────────────────────────────────────────────────────
  @Synchronized
  fun onFrame(f: SpeakerFrame) {
    when (f) {
      is SpeakerFrame.Begin -> begin(f)
      is SpeakerFrame.Chunk -> chunk(f)
      is SpeakerFrame.End -> end(f)
      is SpeakerFrame.Stop -> stop(f.utt, f.reason)
    }
    pump()
  }

  private fun begin(f: SpeakerFrame.Begin) {
    if (f.utt in stopped || queue.any { it.id == f.utt }) return // a replay or a stopped sentence's late begin
    val now = nowMs()
    val bad = when {
      f.codec != "pcm_s16le" -> "bad_codec"
      f.rate != SpeakerWire.RATE -> "bad_rate"
      f.ch != 1 -> "bad_channels"
      f.samples < 1 || f.samples > SpeakerWire.MAX_SAMPLES -> "bad_length"
      f.chunks < 1 -> "bad_chunks"
      queue.size >= SpeakerWire.MAX_QUEUED_UTTS -> "queue_full"
      else -> null
    }
    if (bad != null) {
      remember(f.utt)
      listener.state(f.utt, "failed", now, 0, bad)
      return
    }
    queue += Utt(f.utt, f.corr, f.seq, f.samples, f.envelope)
    idleSince = -1L
  }

  private fun chunk(f: SpeakerFrame.Chunk) {
    val u = queue.firstOrNull { it.id == f.utt } ?: return // stopped, finished or never begun: nothing to do
    if (u.complete) return
    if (f.n != u.nextN) return fail(u, "chunk_gap")
    val data = Base64Decode.decode(f.data)?.takeIf { it.size % 2 == 0 && it.size <= SpeakerWire.CHUNK_MAX_BYTES } ?: return fail(u, "bad_chunk")
    if (u.received + data.size > u.pcm.size) return fail(u, "overflow")
    System.arraycopy(data, 0, u.pcm, u.received, data.size)
    u.received += data.size
    u.nextN++
    // Every declared byte is here: the sentence is whole even if `tts.end` is late (a later `tts.end` is then a no-op).
    if (u.received == u.pcm.size) u.complete = true
  }

  private fun end(f: SpeakerFrame.End) {
    val u = queue.firstOrNull { it.id == f.utt } ?: return
    if (u.complete) return
    // `n` is the last chunk's number: everything up to it must be here.
    if (f.n != u.nextN - 1) return fail(u, "chunk_gap")
    u.complete = true
  }

  /** A sentence that cannot be played: tell both sides, drop it, and keep the others. */
  private fun fail(u: Utt, reason: String) {
    val victims = listOf(u)
    val inSink = u.startFrame != UNSET && !finishedPlaying(u)
    if (inSink) flushRewinding(victims)
    queue.remove(u)
    remember(u.id)
    val now = nowMs()
    val played = playedMs(u)
    listener.state(u.id, "failed", now, played, reason)
    listener.ended(u.id, u.corr, "failed", played, reason)
    afterRemoval(now)
  }

  // ── stop ────────────────────────────────────────────────────────────────
  /**
   * `tts.stop`: `utt == "*"` clears everything; one id drops that sentence and every sentence of the same reply that
   * has not started. The speaker is paused and flushed in the same call (~30 ms on the device).
   */
  @Synchronized
  fun stop(utt: String, reason: String) {
    val now = nowMs()
    val victims: List<Utt> =
      if (utt == "*") queue.toList()
      else {
        remember(utt)
        val target = queue.firstOrNull { it.id == utt }
        if (target == null) emptyList()
        else queue.filter { it === target || (it.corr == target.corr && !it.startedReported) }
      }
    for (v in victims) remember(v.id)
    // Whatever the stop says, a ducked speaker is back to normal for the next reply.
    ducked = false
    restoreAt = -1L
    applyGain(now)
    if (victims.isEmpty()) return
    val flushNeeded = victims.any { it.startFrame != UNSET && !finishedPlaying(it) }
    val playedBefore = victims.associateWith { playedMs(it) }
    if (flushNeeded) flushRewinding(victims)
    for (v in victims) {
      queue.remove(v)
      val p = playedBefore[v] ?: 0
      listener.state(v.id, "stopped", now, p, reason)
      listener.ended(v.id, v.corr, "stopped", p, reason)
    }
    afterRemoval(now)
  }

  /**
   * Pause + flush the sink and rewind everything that stays: after a flush the frame counter restarts at 0, so a
   * sentence that was partly played continues from where its audio really was, and one that was only buffered starts
   * over. Sentences after the victims never started (queue order), so in practice they simply start again.
   */
  private fun flushRewinding(victims: List<Utt>) {
    val s = sink ?: return
    s.pause()
    val head = s.framesPlayed()
    s.flush()
    sinkFrames = 0
    for (u in queue) {
      if (u in victims || u.startFrame == UNSET) continue
      val played = (head - u.startFrame).coerceIn(0L, u.written / 2L)
      u.written = (played * 2).toInt()
      u.startFrame = if (played > 0) -played else UNSET
    }
    // The remaining queue (if any) plays on; its first write starts the speaker again.
    if (queue.any { it !in victims }) {
      s.play()
      playing = true
      playSince = nowMs()
    } else {
      playing = false
    }
  }

  private fun afterRemoval(now: Long) {
    if (queue.isEmpty()) idleSince = now
  }

  private fun remember(utt: String) {
    stopped += utt
    while (stopped.size > SpeakerWire.STOPPED_KEEP) stopped.remove(stopped.first())
  }

  // ── duck / restore (§4.7) ──────────────────────────────────────────────
  /** The owner's voice opened the mic gate while the speaker plays: -12 dB at once, back after 1.5 s. */
  @Synchronized
  fun duck() {
    if (!playing && queue.isEmpty()) return // nothing audible: nothing to duck
    val now = nowMs()
    duckedAt = now
    restoreAt = -1L
    if (!ducked) {
      ducked = true
      listener.ducked(true)
    }
    applyGain(now)
  }

  @Synchronized
  fun setConfig(c: SpeakerConfig) {
    cfg = c
    applyGain(nowMs())
  }

  /** The gain the speaker should have at `now`: volume × (duck factor, ramping back over 200 ms after the hold). */
  private fun gainAt(now: Long): Float {
    val full = cfg.volume.coerceIn(0.0, 1.0)
    val duck = cfg.duckFactor
    val factor = when {
      ducked -> duck
      restoreAt >= 0 -> {
        val t = ((now - restoreAt).toDouble() / SpeakerWire.RESTORE_RAMP_MS).coerceIn(0.0, 1.0)
        duck + (1.0 - duck) * t
      }
      else -> 1.0
    }
    return (full * factor).toFloat()
  }

  private fun applyGain(now: Long) {
    val s = sink ?: return
    val g = gainAt(now)
    if (g != lastGain) {
      lastGain = g
      s.setGain(g)
    }
  }

  private fun tickDuck(now: Long) {
    if (ducked && now - duckedAt >= SpeakerWire.DUCK_HOLD_MS) {
      ducked = false
      restoreAt = now
      listener.ducked(false)
    }
    if (restoreAt >= 0) {
      applyGain(now)
      if (now - restoreAt >= SpeakerWire.RESTORE_RAMP_MS) restoreAt = -1L
    }
  }

  // ── the pump ────────────────────────────────────────────────────────────
  /** Feed the speaker, report progress, wind down. Returns true while there is anything left to watch. */
  @Synchronized
  fun pump(): Boolean {
    val now = nowMs()
    try {
      feed(now)
      progress(now)
    } catch (e: Throwable) {
      // A speaker that throws (released under us, a bad state): every queued sentence is reported failed, the PC falls back.
      failAll("speaker_error", now)
    }
    tickDuck(now)
    wind(now)
    return queue.isNotEmpty() || activeOn || routeOn || ducked || restoreAt >= 0
  }

  private fun ensureSink(now: Long): SpeakerSink {
    sink?.let { return it }
    if (!routeOn) {
      route.enter()
      routeOn = true
    }
    val s = try {
      sinkFactory()
    } catch (e: Throwable) {
      // No speaker: do not leave the phone in communication mode for nothing.
      routeOn = false
      route.leave()
      throw e
    }
    sink = s
    sinkFrames = 0
    lastGain = -1f
    playing = false
    applyGain(now)
    return s
  }

  private fun feed(now: Long) {
    val startBytes = SpeakerWire.bytesForMs(SpeakerWire.START_BUFFER_MS)
    val leadFrames = (SpeakerWire.RATE / 1000 * SpeakerWire.LEAD_MS).toLong()
    var guard = 0
    while (guard++ < 64) {
      // Sentences go out strictly in arrival order: the first one that is not fully handed over.
      val u = queue.firstOrNull { it.written < it.totalBytes } ?: return
      val available = u.received - u.written
      if (available <= 0) return
      if (u.startFrame == UNSET && u.written == 0 && !u.complete && u.received < startBytes) return // wait for 100 ms
      val s = try {
        ensureSink(now)
      } catch (e: Throwable) {
        return failAll("no_speaker", now)
      }
      val ahead = sinkFrames - s.framesPlayed()
      if (ahead >= leadFrames) return
      val room = ((leadFrames - ahead) * 2).toInt()
      val len = minOf(available, room) and 1.inv()
      if (len <= 0) return
      val took = s.write(u.pcm, u.written, len) and 1.inv()
      if (took <= 0) return
      if (u.startFrame == UNSET) u.startFrame = sinkFrames
      u.written += took
      sinkFrames += took / 2
      idleSince = -1L
      if (!playing) {
        s.play()
        playing = true
        playSince = now
      }
      if (!activeOn) {
        activeOn = true
        listener.active(true)
      }
      if (took < len) return // the speaker's buffer is full
    }
  }

  private fun finishedPlaying(u: Utt): Boolean {
    val s = sink ?: return true
    return u.complete && u.startFrame != UNSET && u.written >= u.received && s.framesPlayed() >= u.startFrame + u.totalFrames
  }

  private fun playedMs(u: Utt): Long {
    val s = sink ?: return 0
    if (u.startFrame == UNSET) return 0
    val frames = (s.framesPlayed() - u.startFrame).coerceIn(0L, u.totalFrames)
    return frames * 1000 / SpeakerWire.RATE
  }

  private fun progress(now: Long) {
    val s = sink ?: return
    val head = s.framesPlayed()
    var i = 0
    while (i < queue.size) {
      val u = queue[i]
      if (u.startFrame == UNSET) break // nothing later has reached the speaker either
      if (!u.startedReported && head > u.startFrame) {
        u.startedReported = true
        // The first audible sample: the speaker's own timestamp when it has one, else "just now" (the head did move).
        val t = s.wallMsOfFrame(u.startFrame)?.takeIf { it in (now - 5_000)..(now + 500) } ?: now
        listener.state(u.id, "started", t, 0, "")
        listener.started(u.id, u.corr, u.seq, u.envelope, t)
      }
      if (u.startedReported && finishedPlaying(u)) {
        val ms = u.totalFrames * 1000 / SpeakerWire.RATE
        queue.removeAt(i)
        remember(u.id)
        listener.state(u.id, "done", now, ms, "")
        listener.ended(u.id, u.corr, "done", ms, "")
        if (queue.isEmpty()) idleSince = now
        continue
      }
      break
    }
    // A speaker that was started and never moved: report it so the PC can fall back (§4.1) instead of staying silent.
    if (playing && queue.isNotEmpty() && queue.none { it.startedReported } && head == 0L && now - playSince >= SpeakerWire.NO_OUTPUT_MS) {
      failAll("no_output", now)
    }
  }

  /** Every queued sentence failed (the speaker is stuck or gone): say so on both sides and reset the speaker. */
  private fun failAll(reason: String, now: Long) {
    for (u in queue.toList()) {
      queue.remove(u)
      remember(u.id)
      listener.state(u.id, "failed", now, 0, reason)
      listener.ended(u.id, u.corr, "failed", 0, reason)
    }
    sink?.let {
      try {
        it.pause()
        it.flush()
      } catch (_: Throwable) {
      }
    }
    sinkFrames = 0
    playing = false
    idleSince = now
  }

  private fun wind(now: Long) {
    if (queue.isNotEmpty()) return
    if (idleSince < 0) idleSince = now
    val idle = now - idleSince
    if (activeOn && idle >= SpeakerWire.SPEAKING_TAIL_MS) {
      activeOn = false
      listener.active(false)
    }
    if (routeOn && idle >= SpeakerWire.ROUTE_TAIL_MS) {
      sink?.let {
        try {
          it.pause()
          it.release()
        } catch (_: Throwable) {
        }
      }
      sink = null
      sinkFrames = 0
      playing = false
      routeOn = false
      route.leave()
    }
  }

  /** Everything off now (module destroyed, socket lost, switched off): no `tts.state` is sent, the link is gone. */
  @Synchronized
  fun shutdown(reason: String) {
    val victims = queue.toList()
    queue.clear()
    ducked = false
    restoreAt = -1L
    sink?.let {
      try {
        it.pause()
        it.flush()
        it.release()
      } catch (_: Throwable) {
      }
    }
    sink = null
    sinkFrames = 0
    playing = false
    for (v in victims) listener.ended(v.id, v.corr, "stopped", 0, reason)
    if (activeOn) {
      activeOn = false
      listener.active(false)
    }
    if (routeOn) {
      routeOn = false
      route.leave()
    }
    idleSince = -1L
  }

  // ── what tests and the glue look at ─────────────────────────────────
  @Synchronized fun queuedIds(): List<String> = queue.map { it.id }
  @Synchronized fun isPlaying(): Boolean = playing
  @Synchronized fun isDucked(): Boolean = ducked

  companion object {
    const val UNSET = Long.MIN_VALUE
  }
}
