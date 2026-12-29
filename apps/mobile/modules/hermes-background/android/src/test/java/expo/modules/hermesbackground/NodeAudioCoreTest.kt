package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * JVM tests of the microphone's pure logic (MP-N15): base64, config, the gate, the chunker, the 2 s queue, the
 * frame builders. The PCM is synthetic and deterministic ("speech" = a few harmonics with a 4 Hz syllable envelope,
 * "silence" = −70 dB noise): no recording of a real voice is ever stored in the repo.
 */
class NodeAudioCoreTest {
  // ── fixtures of the signal ─────────────────────────────────────────
  private var rng = 12345L
  private fun noise(): Double {
    rng = (rng * 6364136223846793005L + 1442695040888963407L)
    return ((rng ushr 33).toDouble() / (1L shl 31).toDouble()) - 0.5
  }

  private var sampleIndex = 0L

  /** One 30 ms frame. `voice` = loud harmonic signal; otherwise very quiet noise. */
  private fun frame(voice: Boolean): ByteArray {
    val s = ShortArray(NodeAudioWire.FRAME_SAMPLES)
    for (i in s.indices) {
      val t = (sampleIndex++).toDouble() / NodeAudioWire.RATE
      val v = if (voice) {
        val env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4.0 * t)
        env * (0.5 * Math.sin(2 * Math.PI * 180 * t) + 0.3 * Math.sin(2 * Math.PI * 540 * t) + 0.2 * Math.sin(2 * Math.PI * 1300 * t)) * 0.45
      } else {
        noise() * 0.0006
      }
      s[i] = (v * 32767).toInt().toShort()
    }
    return Pcm.toBytes(s)
  }

  private fun machine(cfg: AudioConfig = AudioConfig()): GateMachine {
    var id = 0
    return GateMachine(cfg) { "a-test-%04d".format(++id) }
  }

  /** Feeds `frames` frames; `voice(i)` says whether frame i is voiced; p is 0.9 / 0.05. */
  private fun feed(
    m: GateMachine,
    from: Int,
    frames: Int,
    speaking: Boolean = false,
    voicedP: Double = 0.9,
    voice: (Int) -> Boolean,
  ): List<Out> {
    val out = ArrayList<Out>()
    for (i in from until from + frames) {
      val v = voice(i)
      out += m.onFrame(frame(v), 1_795_300_000_000L + i.toLong() * 30, if (v) voicedP else 0.05, speaking)
    }
    return out
  }

  // ── base64, config ─────────────────────────────────────────────────
  @Test
  fun base64MatchesTheJdk() {
    val r = java.util.Random(7)
    for (len in 0..70) {
      val b = ByteArray(len).also { r.nextBytes(it) }
      assertEquals("len $len", java.util.Base64.getEncoder().encodeToString(b), Base64Lite.encode(b))
    }
    val big = ByteArray(2880).also { r.nextBytes(it) }
    assertEquals(java.util.Base64.getEncoder().encodeToString(big), Base64Lite.encode(big))
    assertEquals(3840, Base64Lite.encode(big).length) // §2.4: 2 880 B raw → 3 840 B base64
  }

  @Test
  fun configDefaultsAreTheSpecValuesAndBadValuesFallBack() {
    val d = AudioConfig.fromMap(null)
    assertEquals(0.35, d.gateStart, 0.0)
    assertEquals(0.25, d.gateStop, 0.0)
    assertEquals(480, d.prerollMs)
    assertEquals(2_100, d.hangoverMs)
    assertEquals(3, d.chunkFrames)
    assertEquals(0.6, d.ttsGate, 0.0)
    assertEquals(150, d.ttsMinVoicedMs)
    assertEquals(-12.0, d.duckDb, 0.0)
    assertEquals("voice_communication", d.source)
    assertFalse(d.agc)

    val c = AudioConfig.fromMap(
      mapOf("source" to "mars", "gate_start" to 3.0, "chunk_frames" to 99, "preroll_ms" to -1, "aec" to "yes", "duck_db" to 5, "hangover_ms" to 3000),
    )
    assertEquals("voice_communication", c.source)
    assertEquals(0.35, c.gateStart, 0.0)
    assertEquals(3, c.chunkFrames)
    assertEquals(480, c.prerollMs)
    assertTrue(c.aec)
    assertEquals(-12.0, c.duckDb, 0.0)
    assertEquals(3_000, c.hangoverMs)

    // hysteresis: a stop threshold above the start threshold lifts the start
    val h = AudioConfig.fromMap(mapOf("gate_start" to 0.2, "gate_stop" to 0.3))
    assertEquals(0.3, h.gateStart, 0.0)
    assertTrue(AudioConfig().captureDiffers(AudioConfig(source = "voice_recognition")))
    assertFalse(AudioConfig().captureDiffers(AudioConfig(gateStart = 0.4)))
  }

  // ── the gate ───────────────────────────────────────────────────────
  @Test
  fun silenceSendsNothing() {
    val m = machine()
    assertTrue(feed(m, 0, 2_000) { false }.isEmpty())
    assertFalse(m.isOpen)
  }

  @Test
  fun aPhraseIsOneStreamWithPrerollAndHangover() {
    val m = machine()
    // 1 s of silence, 3 s of voice (100 frames), then silence for longer than the hang-over (2.1 s = 70 frames)
    val out = feed(m, 0, 33 + 100 + 120) { it in 33 until 133 }
    val start = out.filterIsInstance<Out.Start>()
    val chunks = out.filterIsInstance<Out.Chunk>()
    val end = out.filterIsInstance<Out.End>()
    assertEquals(1, start.size)
    assertEquals(1, end.size)
    assertEquals("hangover", end[0].reason)
    assertEquals(480, start[0].prerollMs)
    // the stream starts 16 frames (480 ms) before the onset
    assertEquals(1_795_300_000_000L + (33 - 16) * 30L, start[0].t0Ms)
    // order: Start, Chunk 0, …, End
    assertTrue(out.first() is Out.Start)
    assertTrue(out[1] is Out.Chunk)
    assertTrue(out.last() is Out.End)
    // chunk 0 holds the pre-roll and the onset frame, steady chunks hold 3 frames
    assertEquals(17, chunks[0].frames)
    assertTrue(chunks.drop(1).dropLast(1).all { it.frames == 3 })
    // n counts up by one; the end names the last chunk
    assertEquals(chunks.indices.toList(), chunks.map { it.n })
    assertEquals(chunks.last().n, end[0].n)
    // every frame is accounted for: 16 pre-roll + 100 voiced + 70 hang-over frames (the 70th makes the gate close)
    assertEquals(16 + 100 + 70, chunks.sumOf { it.frames })
    assertEquals(chunks.sumOf { it.frames } * 30L, chunks.sumOf { it.ms }.toLong())
    assertFalse(m.isOpen)
  }

  @Test
  fun sizesAndRatesOfSection25() {
    val m = machine()
    val out = feed(m, 0, 33 + 400 + 100) { it in 33 until 433 } // 12 s of voice
    val chunks = out.filterIsInstance<Out.Chunk>()
    assertEquals(1, out.filterIsInstance<Out.Start>().size)
    for (c in chunks) {
      val j = c.json()
      assertTrue("chunk ${c.n} json ${j.length} B", j.length < NodeAudioWire.MAX_FRAME_JSON)
      assertTrue(c.pcm.size <= NodeAudioWire.MAX_CHUNK_BYTES)
      assertEquals(0, c.pcm.size % NodeAudioWire.FRAME_BYTES)
      assertTrue(c.frames <= (if (c.n == 0) NodeAudioWire.MAX_FIRST_CHUNK_FRAMES else NodeAudioWire.MAX_CHUNK_FRAMES))
    }
    val steady = chunks.drop(1).first { it.frames == 3 }
    assertEquals(2_880, steady.pcm.size)
    assertTrue("steady chunk json is about 4.0 KB: ${steady.json().length}", steady.json().length in 3_900..4_200)
    assertTrue("chunk 0 json under 44 KiB: ${chunks[0].json().length}", chunks[0].json().length < 44 * 1024)
    // 90 ms chunks → 11.1 per second, under the gateway's 15/s limit
    val voicedSpan = chunks.filter { it.n > 0 }
    val seconds = (voicedSpan.last().tMs - voicedSpan.first().tMs) / 1000.0
    val perSecond = voicedSpan.size / seconds
    assertTrue("chunks per second $perSecond", perSecond in 10.5..11.5)
    assertTrue(perSecond <= 15.0)
  }

  @Test
  fun aPauseShorterThanTheHangoverStaysInOneStream() {
    val m = machine()
    // 2 s voice, 1.5 s silence (< 2.1 s hang-over), 2 s voice again
    val out = feed(m, 0, 20 + 66 + 50 + 66 + 120) { it in 20 until 86 || it in 136 until 202 }
    assertEquals(1, out.filterIsInstance<Out.Start>().size)
    assertEquals(1, out.filterIsInstance<Out.End>().size)
  }

  @Test
  fun hysteresisHoldsBetweenTheThresholds() {
    val m = machine()
    val out = ArrayList<Out>()
    var t = 1_795_300_000_000L
    fun f(p: Double, n: Int) = repeat(n) {
      out += m.onFrame(frame(false), t, p, false)
      t += 30
    }
    f(0.30, 40) // below start (0.35): nothing
    assertFalse(m.isOpen)
    f(0.40, 3) // opens
    assertTrue(m.isOpen)
    f(0.30, 200) // between stop (0.25) and start: still voiced, never closes
    assertTrue(m.isOpen)
    f(0.10, 69) // under stop: the hang-over runs
    assertTrue(m.isOpen)
    f(0.10, 2)
    assertFalse(m.isOpen)
    assertEquals("hangover", out.filterIsInstance<Out.End>().single().reason)
  }

  @Test
  fun whileTheSpeakerPlaysTheGateNeedsMoreAndTagsTheFrames() {
    val m = machine()
    var opened: Boolean? = null
    m.onOpen = { opened = it }
    val out = ArrayList<Out>()
    var t = 1_795_300_000_000L
    fun f(p: Double, n: Int) = repeat(n) {
      out += m.onFrame(frame(false), t, p, true)
      t += 30
    }
    f(0.55, 30) // residual echo below 0.6: closed
    assertFalse(m.isOpen)
    f(0.7, 4) // 120 ms of voice: still short of 150 ms
    assertFalse(m.isOpen)
    f(0.7, 1) // the fifth voiced frame (150 ms) opens it
    assertTrue(m.isOpen)
    assertEquals(true, opened)
    val start = out.filterIsInstance<Out.Start>().single()
    assertTrue(start.tts)
    assertTrue(out.filterIsInstance<Out.Chunk>().all { it.tts })
    // the onset is the first voiced frame: 4 voiced frames precede the trigger, so they are not pre-roll
    val first = out.filterIsInstance<Out.Chunk>().first()
    assertEquals(start.prerollMs / 30 + 5, first.frames)
  }

  @Test
  fun noAecAndTheNodeSpeaksMutesTheUplink() {
    val m = machine()
    feed(m, 0, 20) { it >= 10 }
    assertTrue(m.isOpen)
    val out = m.onFrame(frame(true), 1_795_300_000_000L + 20 * 30, 0.9, true, muted = true)
    assertFalse(m.isOpen)
    assertEquals("stop", out.filterIsInstance<Out.End>().single().reason)
    // still muted: nothing opens
    assertTrue(m.onFrame(frame(true), 1_795_300_000_000L + 21 * 30, 0.9, true, muted = true).isEmpty())
  }

  @Test
  fun stopClosesWithTheGivenReasonAndLosesNothingBeforeIt() {
    val m = machine()
    val out = feed(m, 0, 40) { it >= 10 }.toMutableList()
    out += m.stop("yield", 1_795_300_000_000L + 40 * 30)
    val chunks = out.filterIsInstance<Out.Chunk>()
    assertEquals("yield", out.filterIsInstance<Out.End>().single().reason)
    assertEquals(chunks.last().n, out.filterIsInstance<Out.End>().single().n)
    assertEquals(10 + 30, chunks.sumOf { it.frames }) // the 10 frames that existed before the onset + 30 voiced, partial chunk flushed
    assertTrue(m.stop("stop", 0).isEmpty()) // nothing open: nothing to say
  }

  @Test
  fun aLongStreamRotatesAt120Seconds() {
    val m = machine()
    val total = 33 + 4_200 + 100 // 126 s of voice
    val out = feed(m, 0, total) { it in 33 until 4_233 }
    val ends = out.filterIsInstance<Out.End>()
    val starts = out.filterIsInstance<Out.Start>()
    assertEquals("rotate", ends[0].reason)
    assertEquals(2, starts.size)
    assertEquals("hangover", ends.last().reason)
    assertTrue(starts[1].prerollMs == 0)
    // each stream's audio is ≤ 120 s
    val ids = starts.map { it.stream }
    for (id in ids) {
      val ms = out.filterIsInstance<Out.Chunk>().filter { it.stream == id }.sumOf { it.ms }
      assertTrue("stream $id carries $ms ms", ms <= 120_000 + 2_100 + 100)
    }
    // n restarts at 0 in the new stream
    assertEquals(0, out.filterIsInstance<Out.Chunk>().first { it.stream == ids[1] }.n)
  }

  @Test
  fun aBigPrerollIsSplitIntoChunksTheGatewayAccepts() {
    val m = machine(AudioConfig(prerollMs = 3_000)) // 100 frames of pre-roll
    val out = feed(m, 0, 150) { it >= 120 }
    val chunks = out.filterIsInstance<Out.Chunk>()
    assertTrue(chunks[0].frames <= 34)
    assertTrue(chunks.drop(1).all { it.frames <= 16 })
    assertEquals(3_000, out.filterIsInstance<Out.Start>().single().prerollMs)
  }

  @Test
  fun aNoisyGateRaisesItsThresholdOncePer10Minutes() {
    val m = machine()
    var t = 1_795_300_000_000L
    var noisy: NoisyEvent? = null
    var events = 0
    // 11 minutes where voice is present 70 % of the time
    for (i in 0 until 22_000) {
      val v = (i % 100) < 70
      m.onFrame(frame(false), t, if (v) 0.9 else 0.05, false)
      t += 30
      m.takeNoisy()?.let {
        noisy = it
        events++
      }
    }
    assertNotNull(noisy)
    assertEquals(1, events)
    assertEquals(0.45, noisy!!.threshold, 1e-9)
    assertTrue(noisy!!.duty > 0.5)
    assertEquals(0.45, m.startThreshold(), 1e-9)
    // another 10 minutes of the same: a second step, and never past 0.7
    for (i in 0 until 40_000) {
      m.onFrame(frame(false), t, if ((i % 100) < 70) 0.9 else 0.05, false)
      t += 30
      m.takeNoisy()?.let { noisy = it; events++ }
    }
    assertTrue(m.startThreshold() <= 0.7 + 1e-9)
    assertTrue(events >= 2)
  }

  @Test
  fun aQuietRoomNeverBacksOff() {
    val m = machine()
    var t = 1_795_300_000_000L
    for (i in 0 until 22_000) {
      val v = (i % 1000) < 30 // 3 % duty
      m.onFrame(frame(false), t, if (v) 0.9 else 0.05, false)
      t += 30
      assertNull(m.takeNoisy())
    }
    assertEquals(0.35, m.startThreshold(), 0.0)
    assertTrue(m.dutyIn10m() < 0.2)
  }

  // ── the queue ──────────────────────────────────────────────────────
  private fun chunk(n: Int, frames: Int = 3, stream: String = "s") =
    Out.Chunk(stream, n, n * 90L, frames, 0.5, false, ByteArray(frames * NodeAudioWire.FRAME_BYTES))

  @Test
  fun theQueueKeepsTwoSecondsAndDropsTheOldestChunk() {
    val q = UplinkQueue()
    q.offer(Out.Start("s", 0, 0, "voice_communication", true, false))
    var dropped = 0
    for (n in 0 until 40) dropped += q.offer(chunk(n)) // 40 × 90 ms = 3.6 s
    assertTrue(q.pendingMs() <= NodeAudioWire.QUEUE_MAX_MS)
    assertEquals(3_600 - q.pendingMs(), dropped)
    assertEquals(dropped, q.takeDroppedMs())
    assertEquals(0, q.takeDroppedMs())
    // the control frame is still first; the first chunk left is not chunk 0 (a hole in n, which is the PC's gap signal)
    assertTrue(q.poll() is Out.Start)
    val first = q.poll() as Out.Chunk
    assertTrue("oldest were dropped, first n = ${first.n}", first.n > 0)
    val rest = generateSequence { q.poll() }.filterIsInstance<Out.Chunk>().map { it.n }.toList()
    assertEquals((first.n + 1 until 40).toList(), rest)
  }

  @Test
  fun controlFramesAreNeverDropped() {
    val q = UplinkQueue()
    q.offer(Out.Start("s", 0, 0, "voice_communication", true, false))
    for (n in 0 until 60) q.offer(chunk(n))
    q.offer(Out.End("s", 59, 5_400, "hangover"))
    val all = generateSequence { q.poll() }.toList()
    assertEquals(1, all.count { it is Out.Start })
    assertEquals(1, all.count { it is Out.End })
  }

  @Test
  fun aDeadSocketLosesTheQueueAndCountsIt() {
    val q = UplinkQueue()
    for (n in 0 until 10) q.offer(chunk(n))
    assertEquals(900, q.clear())
    assertEquals(0, q.size())
    assertNull(q.poll())
    assertEquals(900, q.takeDroppedMs())
  }

  // ── frames and the fallback gate ───────────────────────────────────
  @Test
  fun rmsFallbackSeparatesVoiceFromRoomNoise() {
    val vad = RmsVad()
    var falseOpens = 0
    repeat(100) { if (vad.probability(Pcm.toShorts(frame(false))) > 0.5) falseOpens++ }
    assertEquals(0, falseOpens)
    var hits = 0
    repeat(60) { if (vad.probability(Pcm.toShorts(frame(true))) > 0.5) hits++ }
    assertTrue("voiced frames recognised: $hits of 60", hits >= 55)
    vad.reset()
  }

  @Test
  fun rmsFallbackDrivesTheGateEndToEnd() {
    val m = machine()
    val vad = RmsVad()
    val out = ArrayList<Out>()
    for (i in 0 until 400) {
      val v = i in 100 until 200
      val f = frame(v)
      out += m.onFrame(f, 1_795_300_000_000L + i * 30L, vad.probability(Pcm.toShorts(f)), false)
    }
    val starts = out.filterIsInstance<Out.Start>()
    assertEquals(1, starts.size)
    assertTrue(starts[0].prerollMs in 300..480)
    assertEquals("hangover", out.filterIsInstance<Out.End>().single().reason)
  }

  @Test
  fun aBrokenModelDegradesToRmsAndNeverStopsTheGate() {
    var told: String? = null
    var calls = 0
    val broken = object : VadModel {
      override val name = "silero"
      override fun probability(frame: ShortArray): Double {
        calls++
        throw IllegalStateException("model gone")
      }
      override fun reset() = throw IllegalStateException("no reset")
    }
    val g = GuardedVad(broken, { RmsVad() }, maxFailures = 3, onFallback = { told = it })
    val voice = Pcm.toShorts(frame(true))
    assertEquals("silero", g.name)
    repeat(2) { assertEquals(0.0, g.probability(voice), 0.0) } // the last good answer holds
    assertNull(told)
    val p = g.probability(voice) // third failure: degrade
    assertEquals("IllegalStateException", told)
    assertEquals("rms", g.name)
    assertTrue(g.isDegraded)
    assertEquals(1.0, p, 0.0)
    g.reset() // a failed reset of a model must not throw
    assertEquals(3, calls) // the broken model is not asked again
  }

  @Test
  fun levelMeterReadsDbfs() {
    val lm = LevelMeter()
    assertEquals(-120.0, lm.levelDb(), 0.0)
    repeat(40) { lm.add(Pcm.power(Pcm.toShorts(frame(false)))) }
    assertTrue(lm.levelDb() < -60)
    repeat(40) { lm.add(Pcm.power(Pcm.toShorts(frame(true)))) }
    assertTrue(lm.levelDb() in -30.0..-5.0)
  }

  // ── the wire: every frame the machine builds has the keys of the shared fixtures ──────────
  private fun fixtureKeys(name: String): Set<String> {
    var dir: File? = File("").absoluteFile
    while (dir != null && !File(dir, "src/node/fixtures/$name.json").exists()) dir = dir.parentFile
    val file = File(dir ?: error("fixtures not found from ${File("").absolutePath}"), "src/node/fixtures/$name.json")
    return (MiniJson.parse(file.readText()) as Map<*, *>).keys.map { it as String }.toSet()
  }

  @Test
  fun builtFramesParseAndCarryTheFixtureKeys() {
    val start = Out.Start("a-x", 1_795_300_123_400, 480, "voice_communication", true, false)
    val ch = Out.Chunk("a-x", 0, 1_795_300_123_400, 3, 0.83, false, ByteArray(2_880) { (it % 251).toByte() })
    val end = Out.End("a-x", 97, 1_795_300_128_900, "hangover")
    val hb = Heartbeat.json(1_795_300_129_000, "listening", false, "voice_communication", true, true, -52.0, 0.04, 0)
    val frames = mapOf("audio.start" to start.json(), "audio.chunk" to ch.json(), "audio.end" to end.json(), "audio.hb" to hb)
    for ((type, text) in frames) {
      val parsed = MiniJson.parse(text) as Map<*, *>
      assertEquals(type, parsed["type"])
      assertEquals("$type keys", fixtureKeys(type), parsed.keys.map { it as String }.toSet())
    }
    val data = (MiniJson.parse(ch.json()) as Map<*, *>)["data"] as String
    assertEquals(2_880, java.util.Base64.getDecoder().decode(data).size)
    // the numbers of the fixtures
    assertEquals(16_000.0, (MiniJson.parse(start.json()) as Map<*, *>)["rate"])
    assertEquals(0.83, (MiniJson.parse(ch.json()) as Map<*, *>)["vad"])
    assertEquals(-52.0, (MiniJson.parse(hb) as Map<*, *>)["level_db"])
  }

  @Test
  fun blockedHeartbeatCarriesAReasonAndEscapingHolds() {
    val hb = Heartbeat.json(1, "blocked", false, "voice_communication", false, false, -200.0, 2.0, 120, reason = "no \"mic\"\n")
    val p = MiniJson.parse(hb) as Map<*, *>
    assertEquals("blocked", p["state"])
    assertEquals("no \"mic\"\n", p["reason"])
    assertEquals(-120.0, p["level_db"]) // clamped to the schema's range
    assertEquals(1.0, p["gate_duty_10m"])
    assertEquals(120.0, p["dropped_ms"])
  }

  @Test
  fun anEndAfterDropsReportsThem() {
    val j = MiniJson.parse(Out.End("s", 3, 100, "link", droppedMs = 450).json()) as Map<*, *>
    assertEquals(450.0, j["dropped_ms"])
  }
}

/** A tiny JSON reader for the tests (the JVM has no `org.json`; Android's is a stub in unit tests). */
object MiniJson {
  fun parse(text: String): Any? = Reader(text).run { value().also { ws(); require(i == s.length) { "trailing data" } } }

  private class Reader(val s: String) {
    var i = 0
    fun ws() {
      while (i < s.length && s[i].isWhitespace()) i++
    }

    fun value(): Any? {
      ws()
      return when (val c = s[i]) {
        '{' -> obj()
        '[' -> arr()
        '"' -> str()
        't' -> lit("true", true)
        'f' -> lit("false", false)
        'n' -> lit("null", null)
        else -> if (c == '-' || c.isDigit()) num() else error("bad json at $i")
      }
    }

    fun lit(w: String, v: Any?): Any? {
      require(s.startsWith(w, i)) { "bad literal at $i" }
      i += w.length
      return v
    }

    fun num(): Double {
      val st = i
      while (i < s.length && (s[i].isDigit() || s[i] in "+-.eE")) i++
      return s.substring(st, i).toDouble()
    }

    fun str(): String {
      val b = StringBuilder()
      i++
      while (s[i] != '"') {
        if (s[i] == '\\') {
          i++
          when (val e = s[i]) {
            'n' -> b.append('\n')
            't' -> b.append('\t')
            'r' -> b.append('\r')
            'u' -> {
              b.append(s.substring(i + 1, i + 5).toInt(16).toChar())
              i += 4
            }
            else -> b.append(e)
          }
        } else {
          b.append(s[i])
        }
        i++
      }
      i++
      return b.toString()
    }

    fun obj(): Map<String, Any?> {
      val m = LinkedHashMap<String, Any?>()
      i++
      ws()
      if (s[i] == '}') {
        i++
        return m
      }
      while (true) {
        ws()
        val k = str()
        ws()
        require(s[i++] == ':')
        m[k] = value()
        ws()
        if (s[i] == ',') {
          i++
          continue
        }
        require(s[i++] == '}')
        return m
      }
    }

    fun arr(): List<Any?> {
      val l = ArrayList<Any?>()
      i++
      ws()
      if (s[i] == ']') {
        i++
        return l
      }
      while (true) {
        l += value()
        ws()
        if (s[i] == ',') {
          i++
          continue
        }
        require(s[i++] == ']')
        return l
      }
    }
  }
}
