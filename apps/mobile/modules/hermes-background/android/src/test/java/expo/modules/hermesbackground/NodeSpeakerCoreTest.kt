package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * JVM tests of the speaker's pure logic (MP-N16): the `tts.*` frames, the playback queue, `tts.state`, the barge-in
 * flush, and the duck / restore timing. The speaker is a fake `SpeakerSink` whose head moves with a fake clock (24 frames
 * per ms), so "what was heard" and "when" are exact. No real voice is stored: the PCM is a counter, so a test can tell
 * which sample of which sentence reached the speaker.
 */
class NodeSpeakerCoreTest {
  // ── a clock and a speaker that move together ───────────────────────
  private class Clock(var now: Long = 1_795_300_000_000L) {
    fun advance(ms: Long) {
      now += ms
    }
  }

  private class FakeSink(private val clock: Clock, private val bufferMs: Int = 600) : SpeakerSink {
    var gainNow = -1f
    val gains = ArrayList<Float>()
    var plays = 0
    var pauses = 0
    var flushes = 0
    var released = false
    var stuck = false
    var timestamps = true
    var latencyMs = 40L
    /** Every byte handed to the speaker, in order; a flush does not remove them (the test reads what was SENT). */
    val sent = ByteArrayOutputStream()
    /** (sentence marker of the first sample of each write, sample index within the sentence) per write call. */
    val writes = ArrayList<Pair<Int, Int>>()

    private var written = 0L
    private var played = 0L
    private var running = false
    private var lastT = clock.now
    private var playT0 = 0L
    private var playFrame0 = 0L

    private fun settle() {
      val dt = clock.now - lastT
      lastT = clock.now
      if (running && !stuck) played = minOf(written, played + dt * 24)
    }

    override fun write(pcm: ByteArray, off: Int, len: Int): Int {
      settle()
      val free = (bufferMs * 24L - (written - played)).coerceAtLeast(0)
      val n = minOf(len / 2L, free).toInt() * 2
      if (n > 0) {
        sent.write(pcm, off, n)
        val first = Pcm.toShorts(pcm, off, 1)[0].toInt() // = marker * 4096 + (sample index % 4096)
        writes += (first / 4096) to (first % 4096)
        written += n / 2
      }
      return n
    }

    override fun play() {
      settle()
      running = true
      plays++
      playT0 = clock.now
      playFrame0 = played
    }

    override fun pause() {
      settle()
      running = false
      pauses++
    }

    override fun flush() {
      settle()
      flushes++
      written = 0
      played = 0
      playFrame0 = 0
    }

    override fun setGain(gain: Float) {
      gainNow = gain
      gains += gain
    }

    override fun framesPlayed(): Long {
      settle()
      return played
    }

    override fun wallMsOfFrame(frame: Long): Long? =
      if (!timestamps) null else playT0 + latencyMs + (frame - playFrame0) / 24

    override fun release() {
      released = true
    }
  }

  private class FakeRoute : SpeakerRoute {
    var enters = 0
    var leaves = 0
    val on: Boolean get() = enters > leaves
    override fun enter() {
      enters++
    }

    override fun leave() {
      leaves++
    }
  }

  private class Log : SpeakerListener {
    val events = ArrayList<String>()
    val states = ArrayList<List<Any>>()
    val started = ArrayList<Pair<String, Long>>()
    val envelopes = HashMap<String, DoubleArray>()
    var activeNow = false
    override fun state(utt: String, state: String, tMs: Long, playedMs: Long, reason: String) {
      events += "state:$utt:$state"
      states += listOf(utt, state, tMs, playedMs, reason)
    }

    override fun started(utt: String, corr: String, seq: Int, envelope: DoubleArray, startedMs: Long) {
      events += "started:$utt"
      started += utt to startedMs
      envelopes[utt] = envelope
    }

    override fun ended(utt: String, corr: String, state: String, playedMs: Long, reason: String) {
      events += "ended:$utt:$state"
    }

    override fun ducked(on: Boolean) {
      events += "duck:$on"
    }

    override fun active(on: Boolean) {
      activeNow = on
      events += "active:$on"
    }

    fun states(utt: String) = states.filter { it[0] == utt }.map { it[1] as String }
  }

  private class Rig(volume: Double = 0.7) {
    val clock = Clock()
    val sink = FakeSink(clock)
    val route = FakeRoute()
    val log = Log()
    var sinksMade = 0
    val engine = SpeakerEngine({ sinksMade++; sink }, route, log, { clock.now }, SpeakerConfig(volume = volume, duckDb = -12.0))

    /** `pump` every 10 ms for `ms`, like the pump thread. */
    fun run(ms: Long) {
      var left = ms
      while (left > 0) {
        val step = minOf(10L, left)
        clock.advance(step)
        engine.pump()
        left -= step
      }
    }
  }

  // ── building frames ──────────────────────────────────────────────────
  /** A sentence of `ms` milliseconds whose samples count up from `marker << 16`-ish: sample k = (marker shl 16 | k) truncated to a short. */
  private fun pcmOf(marker: Int, samples: Int): ByteArray {
    val s = ShortArray(samples) { k -> ((marker shl 12) + (k % 4096)).toShort() }
    return Pcm.toBytes(s)
  }

  private fun begin(utt: String, corr: String, seq: Int, samples: Int, chunks: Int, rate: Int = 24_000, codec: String = "pcm_s16le"): SpeakerFrame =
    SpeakerFrames.parse(
      "{\"type\":\"tts.begin\",\"utt\":\"$utt\",\"corr\":\"$corr\",\"seq\":$seq,\"codec\":\"$codec\",\"rate\":$rate,\"ch\":1," +
        "\"samples\":$samples,\"chunks\":$chunks,\"text\":\"Привет \\\"мир\\\"\",\"envelope\":[0.0,0.5,1.5,-1.0],\"t_send_ms\":1795300130060}",
    )!!

  private fun chunk(utt: String, n: Int, data: ByteArray): SpeakerFrame =
    SpeakerFrames.parse("{\"type\":\"tts.chunk\",\"utt\":\"$utt\",\"n\":$n,\"data\":\"${Base64Lite.encode(data)}\"}")!!

  /** Hand a whole sentence over: begin, the chunks, end. `marker` fills the PCM; `perChunkMs` splits it. */
  private fun send(e: SpeakerEngine, utt: String, corr: String, seq: Int, ms: Int, marker: Int, perChunkMs: Int = 680, end: Boolean = true) {
    val samples = ms * 24
    val pcm = pcmOf(marker, samples)
    val per = perChunkMs * 24 * 2
    val parts = (0 until pcm.size step per).map { pcm.copyOfRange(it, minOf(pcm.size, it + per)) }
    e.onFrame(begin(utt, corr, seq, samples, parts.size))
    parts.forEachIndexed { n, p -> e.onFrame(chunk(utt, n, p)) }
    if (end) e.onFrame(SpeakerFrame.End(utt, parts.size - 1))
  }

  private fun stop(utt: String = "*", reason: String = "barge_in"): SpeakerFrame = SpeakerFrames.parse("{\"reason\":\"$reason\",\"type\":\"tts.stop\",\"utt\":\"$utt\"}")!!

  // ── the wire ─────────────────────────────────────────────────────────
  private fun fixture(name: String): String {
    var dir: File? = File("").absoluteFile
    while (dir != null && !File(dir, "src/node/fixtures/$name.json").exists()) dir = dir.parentFile
    return File(dir ?: error("fixtures not found"), "src/node/fixtures/$name.json").readText()
  }

  @Test
  fun `the shared fixtures parse into the four gateway frames and the caption text is dropped`() {
    val b = SpeakerFrames.parse(fixture("tts.begin")) as SpeakerFrame.Begin
    assertEquals("c9f2d0a1e7b44c3a8d5e6f7a8b9c0d1e.0", b.utt)
    assertEquals("c9f2d0a1e7b44c3a8d5e6f7a8b9c0d1e", b.corr)
    assertEquals(0, b.seq)
    assertEquals(24_000, b.rate)
    assertEquals(93_600, b.samples)
    assertEquals(6, b.chunks)
    assertEquals(7, b.envelope.size)
    assertEquals(0.55, b.envelope[3], 1e-9)
    val c = SpeakerFrames.parse(fixture("tts.chunk")) as SpeakerFrame.Chunk
    assertEquals(0, c.n)
    assertNotNull(Base64Decode.decode(c.data))
    assertEquals(5, (SpeakerFrames.parse(fixture("tts.end")) as SpeakerFrame.End).n)
    val s = SpeakerFrames.parse(fixture("tts.stop")) as SpeakerFrame.Stop
    assertEquals("*", s.utt)
    assertEquals("barge_in", s.reason)
    // The gateway's own outbound frames are not parsed here: `tts.state` goes the other way.
    assertNull(SpeakerFrames.parse(fixture("tts.state")))
  }

  @Test
  fun `type is found anywhere in the frame whatever the key order, and an escaped copy in a sentence is not a frame`() {
    assertTrue(SpeakerFrames.looksLikeTts("{\"data\":\"AAAA\",\"n\":0,\"type\":\"tts.chunk\",\"utt\":\"u\"}"))
    assertTrue(SpeakerFrames.looksLikeTts("{\"reason\":\"barge_in\",\"type\":\"tts.stop\",\"utt\":\"*\"}"))
    assertTrue(SpeakerFrames.looksLikeTts(fixture("tts.begin")))
    assertFalse(SpeakerFrames.looksLikeTts("{\"type\":\"event\",\"topic\":\"cmd.pet.speak\",\"payload\":{\"text\":\"say \\\"type\\\":\\\"tts.begin\\\"\"}}"))
    assertFalse(SpeakerFrames.looksLikeTts(fixture("cmd.pet.speak")))
    assertFalse(SpeakerFrames.looksLikeTts(fixture("pong")))
  }

  @Test
  fun `tts state frames carry the numbers of the fixture`() {
    @Suppress("UNCHECKED_CAST")
    val want = FrameJson.parse(fixture("tts.state")) as Map<String, Any?>
    val got = FrameJson.parse(SpeakerFrames.stateJson("c9f2d0a1e7b44c3a8d5e6f7a8b9c0d1e.0", "started", 1_795_300_130_310L, 0, "")) as Map<*, *>
    assertEquals(want, got)
    assertTrue(SpeakerFrames.stateJson("u", "failed", 5, 0, "x".repeat(200)).length < 200)
  }

  @Test
  fun `base64 decoding is the inverse of the encoder and refuses bad text`() {
    for (n in 0..40) {
      val b = ByteArray(n) { (it * 37 + n).toByte() }
      assertTrue("n=$n", Base64Decode.decode(Base64Lite.encode(b))!!.contentEquals(b))
    }
    assertNull(Base64Decode.decode("abc"))
    assertNull(Base64Decode.decode("ab!d"))
    assertNull(Base64Decode.decode("a===")) // padding too long
    assertNull(Base64Decode.decode("ab=d")) // padding in the middle
  }

  // ── the queue ────────────────────────────────────────────────────────
  @Test
  fun `sentences play in the order their begin arrived, gapless, and are reported in that order`() {
    val r = Rig()
    // C's frames arrive between A's and B's, but each sentence's own frames are in order; the order of play is the order of begin.
    send(r.engine, "r.0", "r", 0, 300, marker = 1)
    send(r.engine, "r.1", "r", 1, 200, marker = 2)
    send(r.engine, "r.2", "r", 2, 100, marker = 3)
    r.run(2_000)
    val order = r.sink.writes.map { it.first }.distinct()
    assertEquals(listOf(1, 2, 3), order)
    val seq = r.log.events.filter { it.startsWith("started:") || it.startsWith("ended:") }
    assertEquals(listOf("started:r.0", "ended:r.0:done", "started:r.1", "ended:r.1:done", "started:r.2", "ended:r.2:done"), seq)
    assertEquals(listOf("started", "done"), r.log.states("r.1"))
    // gapless: one speaker, one play(), no flush
    assertEquals(1, r.sink.plays)
    assertEquals(0, r.sink.flushes)
    // the samples reached the speaker in order and whole: 600 ms = 14 400 samples
    assertEquals(14_400 * 2, r.sink.sent.size())
    assertTrue(r.engine.queuedIds().isEmpty())
  }

  @Test
  fun `playback waits for 100 ms of audio, or the whole sentence when it is shorter`() {
    val r = Rig()
    r.engine.onFrame(begin("a.0", "a", 0, 24 * 500, 2))
    r.engine.onFrame(chunk("a.0", 0, pcmOf(1, 24 * 50))) // 50 ms: not enough
    r.run(20)
    assertEquals(0, r.sink.sent.size())
    assertEquals(0, r.sink.plays)
    r.engine.onFrame(chunk("a.0", 1, pcmOf(1, 24 * 60))) // 110 ms buffered
    r.run(20)
    assertTrue(r.sink.sent.size() > 0)
    assertEquals(1, r.sink.plays)

    val s = Rig()
    send(s.engine, "b.0", "b", 0, 30, marker = 2) // 30 ms, complete: starts at once
    s.run(10)
    assertEquals(1, s.sink.plays)
  }

  @Test
  fun `started carries the first audible sample from the speaker's own timestamp, and now when it has none`() {
    val r = Rig()
    val t0 = r.clock.now // play() is called in the same instant the first chunk arrives
    send(r.engine, "a.0", "a", 0, 400, marker = 1)
    r.run(100)
    val (utt, t) = r.log.started.single()
    assertEquals("a.0", utt)
    // the first sample is audible latencyMs after play(), not "whenever the head was noticed" (that was 10 ms in)
    assertEquals(t0 + r.sink.latencyMs, t)
    assertTrue("started is not in the future", t <= r.clock.now)
    assertEquals(listOf("started"), r.log.states("a.0"))
    assertEquals(t, r.log.states.first { it[0] == "a.0" }[2])
    assertEquals(4, r.log.envelopes["a.0"]!!.size)
    assertEquals(1.0, r.log.envelopes["a.0"]!![2], 0.0) // 1.5 clamped
    assertEquals(0.0, r.log.envelopes["a.0"]!![3], 0.0) // -1 clamped

    val n = Rig()
    n.sink.timestamps = false
    val n0 = n.clock.now
    send(n.engine, "b.0", "b", 0, 400, marker = 1)
    n.run(100)
    val tn = n.log.started.single().second
    assertEquals("falls back to the time the head was first seen moving", n0 + 10, tn)
  }

  @Test
  fun `a sentence that cannot be played is reported failed and the others go on`() {
    val r = Rig()
    r.engine.onFrame(begin("x.0", "x", 0, 2400, 1, rate = 16_000))
    assertEquals(listOf("failed"), r.log.states("x.0"))
    assertEquals("bad_rate", r.log.states.single()[4])
    assertTrue(r.engine.queuedIds().isEmpty())

    r.engine.onFrame(begin("y.0", "y", 0, 4800, 2))
    r.engine.onFrame(chunk("y.0", 1, pcmOf(1, 100))) // chunk 1 before chunk 0
    assertEquals(listOf("failed"), r.log.states("y.0"))
    assertTrue(r.log.events.contains("ended:y.0:failed"))

    send(r.engine, "z.0", "z", 0, 100, marker = 3)
    r.run(300)
    assertEquals(listOf("started", "done"), r.log.states("z.0"))
  }

  @Test
  fun `a replayed begin and a chunk of an unknown sentence change nothing`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 200, marker = 1)
    r.engine.onFrame(begin("a.0", "a", 0, 4800, 1)) // the same begin again
    r.engine.onFrame(chunk("nobody", 0, pcmOf(1, 100)))
    r.engine.onFrame(SpeakerFrame.End("nobody", 0))
    assertEquals(listOf("a.0"), r.engine.queuedIds())
  }

  // ── stop: the barge-in flush (§4.7) ──────────────────────────────────
  @Test
  fun `tts stop with a star flushes the speaker at once and drops the whole queue`() {
    val r = Rig()
    send(r.engine, "r.0", "r", 0, 600, marker = 1)
    send(r.engine, "r.1", "r", 1, 600, marker = 2)
    send(r.engine, "r.2", "r", 2, 600, marker = 3)
    r.run(300)
    assertEquals(listOf("started"), r.log.states("r.0"))
    val flushesBefore = r.sink.flushes
    r.engine.onFrame(stop("*", "barge_in"))
    assertEquals(flushesBefore + 1, r.sink.flushes)
    assertEquals("paused before the flush", 1, r.sink.pauses)
    assertTrue(r.engine.queuedIds().isEmpty())
    assertEquals(listOf("started", "stopped"), r.log.states("r.0"))
    assertEquals(listOf("stopped"), r.log.states("r.1"))
    assertEquals(listOf("stopped"), r.log.states("r.2"))
    // the sentence that was playing says how much of it was heard
    val played = r.log.states.first { it[0] == "r.0" && it[1] == "stopped" }[3] as Long
    assertTrue("played_ms=$played", played in 250..300)
    val unheard = r.log.states.first { it[0] == "r.2" && it[1] == "stopped" }[3] as Long
    assertEquals(0L, unheard)
    // nothing of the stopped reply plays afterwards, even if its chunks keep coming
    val sentBefore = r.sink.sent.size()
    r.engine.onFrame(chunk("r.2", 0, pcmOf(3, 2400)))
    r.run(500)
    assertEquals(sentBefore, r.sink.sent.size())
    // ... and the next reply plays normally
    send(r.engine, "s.0", "s", 0, 100, marker = 4)
    r.run(300)
    assertEquals(listOf("started", "done"), r.log.states("s.0"))
    assertEquals(4, r.sink.writes.last().first)
  }

  @Test
  fun `stopping one sentence drops its unstarted siblings and leaves another reply playing from where it was`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 500, marker = 1) // reply a, plays first
    send(r.engine, "a.1", "a", 1, 500, marker = 2) // reply a, sibling
    send(r.engine, "b.0", "b", 0, 500, marker = 3) // reply b, queued behind
    r.run(200)
    assertEquals(listOf("started"), r.log.states("a.0"))
    r.engine.onFrame(stop("a.0", "superseded"))
    assertEquals(listOf("a.0:stopped", "a.1:stopped"), listOf("a.0", "a.1").map { it + ":" + r.log.states(it).last() })
    assertEquals(listOf("b.0"), r.engine.queuedIds())
    // b was buffered in the speaker's lead and lost in the flush: it starts again from its first sample
    r.run(2_000)
    assertEquals(listOf("started", "done"), r.log.states("b.0"))
    assertEquals("b starts over at its first sample", 0, r.sink.writes.first { it.first == 3 }.second)
    assertEquals(500L, r.log.states.first { it[0] == "b.0" && it[1] == "done" }[3])
  }

  @Test
  fun `stopping a queued sentence does not cut the one that is playing - it resumes from the played position`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 500, marker = 1)
    send(r.engine, "b.0", "b", 0, 500, marker = 2)
    r.run(300) // a is 300 ms in; its tail and the first 200 ms of b are already in the speaker's lead
    val writesBefore = r.sink.writes.size
    r.engine.onFrame(stop("b.0", "superseded"))
    assertEquals(listOf("a.0"), r.engine.queuedIds())
    assertEquals(listOf("started"), r.log.states("a.0"))
    // The flush threw the speaker's lead away; a continues at the frame that was really played: 300 ms = 7 200 samples
    // (the test's sample counter wraps at 4096), not at its first sample and not where the lead ended.
    val resumed = r.sink.writes[writesBefore]
    assertEquals(1, resumed.first)
    assertEquals(7_200 % 4096, resumed.second)
    r.run(1_500)
    assertEquals(listOf("started", "done"), r.log.states("a.0"))
    assertEquals(500L, r.log.states.first { it[0] == "a.0" && it[1] == "done" }[3])
  }

  // ── duck and restore (§4.7) ──────────────────────────────────────────
  @Test
  fun `duck is immediate, restore comes 1_5 s later with a short ramp, and the volume is the configured one`() {
    val r = Rig(volume = 0.7)
    send(r.engine, "a.0", "a", 0, 4_000, marker = 1)
    r.run(500)
    assertEquals(0.7f, r.sink.gainNow, 1e-6f)
    val duckFactor = Math.pow(10.0, -12.0 / 20.0).toFloat()
    r.engine.duck()
    assertEquals(0.7f * duckFactor, r.sink.gainNow, 1e-6f)
    assertTrue(r.engine.isDucked())
    assertEquals(1, r.log.events.count { it == "duck:true" })

    r.run(1_480)
    assertEquals("still ducked just before 1.5 s", 0.7f * duckFactor, r.sink.gainNow, 1e-6f)
    assertTrue(r.engine.isDucked())
    r.run(20) // 1.5 s
    assertFalse(r.engine.isDucked())
    assertEquals(1, r.log.events.count { it == "duck:false" })
    r.run(100) // half the ramp
    assertTrue("ramping", r.sink.gainNow > 0.7f * duckFactor && r.sink.gainNow < 0.7f)
    r.run(200)
    assertEquals(0.7f, r.sink.gainNow, 1e-6f)
  }

  @Test
  fun `a second duck while ducked holds the volume down another 1_5 s from the new moment`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 6_000, marker = 1)
    r.run(300)
    r.engine.duck()
    r.run(1_000)
    r.engine.duck() // the owner is still talking
    r.run(1_000) // 2.0 s after the first duck, 1.0 s after the second
    assertTrue(r.engine.isDucked())
    r.run(520)
    assertFalse(r.engine.isDucked())
    assertEquals("one duck event, one restore event", 1, r.log.events.count { it == "duck:true" })
  }

  @Test
  fun `a stop ends the duck - the next reply starts at full volume`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 2_000, marker = 1)
    r.run(300)
    r.engine.duck()
    r.engine.onFrame(stop("*"))
    assertFalse(r.engine.isDucked())
    assertEquals(0.7f, r.sink.gainNow, 1e-6f)
    send(r.engine, "b.0", "b", 0, 200, marker = 2)
    r.run(100)
    assertEquals(0.7f, r.sink.gainNow, 1e-6f)
  }

  @Test
  fun `the duck factor follows duck_db from the config and a duck with nothing playing does nothing`() {
    val r = Rig()
    r.engine.duck()
    assertFalse(r.engine.isDucked())
    assertTrue(r.log.events.none { it.startsWith("duck") })
    send(r.engine, "a.0", "a", 0, 2_000, marker = 1)
    r.run(200)
    r.engine.setConfig(SpeakerConfig(volume = 1.0, duckDb = -6.0))
    assertEquals(1.0f, r.sink.gainNow, 1e-6f)
    r.engine.duck()
    assertEquals(Math.pow(10.0, -6.0 / 20.0).toFloat(), r.sink.gainNow, 1e-6f)
  }

  // ── the route, the "speaking" flag, failures ───────────────────────
  @Test
  fun `the mic is told the speaker is active while anything is queued or ringing, and the route is held a few seconds`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 200, marker = 1)
    assertTrue(r.log.activeNow)
    assertTrue(r.route.on)
    r.run(250) // done
    assertEquals(listOf("started", "done"), r.log.states("a.0"))
    assertTrue("room tail", r.log.activeNow)
    r.run(SpeakerWire.SPEAKING_TAIL_MS)
    assertFalse(r.log.activeNow)
    assertTrue("the route stays for the next sentence", r.route.on)
    assertFalse(r.sink.released)
    r.run(SpeakerWire.ROUTE_TAIL_MS)
    assertFalse(r.route.on)
    assertTrue(r.sink.released)
    assertFalse("nothing left to watch", r.engine.pump())
  }

  @Test
  fun `a sentence that arrives inside the tail reuses the speaker and the route`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 200, marker = 1)
    r.run(250)
    r.run(2_000)
    send(r.engine, "a.1", "a", 1, 200, marker = 2)
    r.run(300)
    assertEquals(1, r.route.enters)
    assertEquals(1, r.sinksMade)
    assertEquals(listOf("started", "done"), r.log.states("a.1"))
  }

  @Test
  fun `a speaker that never moves is reported failed after a second so the PC can fall back`() {
    val r = Rig()
    r.sink.stuck = true
    send(r.engine, "a.0", "a", 0, 500, marker = 1)
    r.run(900)
    assertEquals(emptyList<String>(), r.log.states("a.0"))
    r.run(200)
    assertEquals(listOf("failed"), r.log.states("a.0"))
    assertEquals("no_output", r.log.states.single()[4])
    assertTrue(r.engine.queuedIds().isEmpty())
  }

  @Test
  fun `a speaker that cannot be created fails the sentence instead of crashing the socket thread`() {
    val clock = Clock()
    val log = Log()
    val e = SpeakerEngine({ throw IllegalStateException("AudioTrack init failed") }, FakeRoute(), log, { clock.now })
    send(e, "a.0", "a", 0, 200, marker = 1)
    assertEquals(listOf("failed"), log.states("a.0"))
    assertEquals("no_speaker", log.states.single()[4])
  }

  @Test
  fun `shutdown silences everything and reports no tts state because the link is gone`() {
    val r = Rig()
    send(r.engine, "a.0", "a", 0, 1_000, marker = 1)
    r.run(200)
    r.engine.shutdown("link")
    assertTrue(r.sink.released)
    assertFalse(r.route.on)
    assertFalse(r.log.activeNow)
    assertTrue(r.log.events.contains("ended:a.0:stopped"))
    assertEquals(listOf("started"), r.log.states("a.0")) // no `stopped` state frame was produced
    assertTrue(r.engine.queuedIds().isEmpty())
  }

  @Test
  fun `chunks that arrive late make the speaker underrun without ending the sentence`() {
    val r = Rig()
    val pcm = pcmOf(1, 24 * 400)
    val half = pcm.size / 2
    r.engine.onFrame(begin("a.0", "a", 0, 24 * 400, 2))
    r.engine.onFrame(chunk("a.0", 0, pcm.copyOfRange(0, half)))
    r.run(600) // the first 200 ms played, then nothing more to play
    assertEquals(listOf("started"), r.log.states("a.0"))
    r.engine.onFrame(chunk("a.0", 1, pcm.copyOfRange(half, pcm.size)))
    r.engine.onFrame(SpeakerFrame.End("a.0", 1))
    r.run(400)
    assertEquals(listOf("started", "done"), r.log.states("a.0"))
  }
}
