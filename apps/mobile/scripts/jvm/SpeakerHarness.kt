package expo.modules.hermesbackground

import java.io.BufferedReader
import java.io.InputStreamReader
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * JVM harness around the REAL speaker code (`SpeakerEngine`, `SpeakerFrames`): reads the `tts.*` frames of a Mate node gateway
 * from stdin, one JSON text per line, exactly as the gateway wrote them, plays them into a SIMULATED speaker (a head that moves
 * with the real clock, 24 frames per ms, 40 ms output latency) and prints what the phone would put on the node socket:
 * one `tts.state` JSON frame per line. Lines that start with `#js` are what JS would hear (`onNodeTts`), for checks only.
 * Used by `live-node-speaker.py` (the real gateway on one side, this on the other). Not part of the APK.
 *
 * stdin commands besides frames:  `#duck` (the owner's voice opened the mic gate)  `#report` (hash of what the speaker got)  `#quit`
 */
private class RealtimeSink(private val latencyMs: Long) : SpeakerSink {
  private val sha = MessageDigest.getInstance("SHA-256")
  var bytes = 0L
    private set
  var flushes = 0
    private set
  var gain = 1f
    private set
  private var written = 0L
  private var played = 0L
  private var running = false
  private var lastNs = System.nanoTime()
  private var playWallMs = 0L

  private fun settle() {
    val now = System.nanoTime()
    val dtMs = (now - lastNs) / 1_000_000.0
    lastNs = now
    if (running) played = minOf(written, played + (dtMs * 24).toLong())
  }

  @Synchronized
  override fun write(pcm: ByteArray, off: Int, len: Int): Int {
    settle()
    val free = (600 * 24L - (written - played)).coerceAtLeast(0)
    val n = minOf(len / 2L, free).toInt() * 2
    if (n > 0) {
      sha.update(pcm, off, n)
      bytes += n
      written += n / 2
    }
    return n
  }

  @Synchronized override fun play() {
    settle()
    running = true
    playWallMs = System.currentTimeMillis()
  }

  @Synchronized override fun pause() {
    settle()
    running = false
  }

  @Synchronized override fun flush() {
    settle()
    flushes++
    written = 0
    played = 0
  }

  @Synchronized override fun setGain(gain: Float) {
    this.gain = gain
  }

  @Synchronized override fun framesPlayed(): Long {
    settle()
    return played
  }

  @Synchronized override fun wallMsOfFrame(frame: Long): Long = playWallMs + latencyMs + frame / 24

  override fun release() {}

  fun digest(): String = sha.clone().let { c -> (c as MessageDigest).digest().joinToString("") { "%02x".format(it) } }
}

fun main() {
  val out = System.out
  fun emit(line: String) = synchronized(out) {
    out.println(line)
    out.flush()
  }
  var sink: RealtimeSink? = null
  val listener = object : SpeakerListener {
    override fun state(utt: String, state: String, tMs: Long, playedMs: Long, reason: String) = emit(SpeakerFrames.stateJson(utt, state, tMs, playedMs, reason))

    override fun started(utt: String, corr: String, seq: Int, envelope: DoubleArray, startedMs: Long) =
      emit("#js started utt=$utt corr=$corr seq=$seq envelope=${envelope.size} startedMs=$startedMs")

    override fun ended(utt: String, corr: String, state: String, playedMs: Long, reason: String) = emit("#js ended utt=$utt state=$state playedMs=$playedMs reason=$reason")

    override fun ducked(on: Boolean) = emit("#js duck $on")

    override fun active(on: Boolean) = emit("#js active $on")
  }
  val route = object : SpeakerRoute {
    override fun enter() = emit("#js route enter")

    override fun leave() = emit("#js route leave")
  }
  val engine = SpeakerEngine({ RealtimeSink(40).also { sink = it } }, route, listener, { System.currentTimeMillis() }, SpeakerConfig())
  val flag = java.util.concurrent.atomic.AtomicBoolean(true)
  val pump = thread(name = "pump") {
    while (flag.get()) {
      engine.pump()
      Thread.sleep(10)
    }
  }
  emit("#js ready")
  val rd = BufferedReader(InputStreamReader(System.`in`, Charsets.UTF_8), 1 shl 20)
  while (true) {
    val line = rd.readLine() ?: break
    when {
      line == "#quit" -> break
      line == "#duck" -> engine.duck()
      line == "#report" -> emit("#js sink bytes=${sink?.bytes ?: 0} sha=${sink?.digest() ?: ""} flushes=${sink?.flushes ?: 0} gain=${sink?.gain ?: 0f}")
      !SpeakerFrames.looksLikeTts(line) -> emit("#js not-tts")
      else -> SpeakerFrames.parse(line)?.let { engine.onFrame(it) } ?: emit("#js unparsed")
    }
  }
  flag.set(false)
  pump.join(500)
  engine.shutdown("eof")
}
