package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * JVM tests of the presence geometry (MP-N17). The headline test replays the PC's own golden landmark vectors
 * (`src/node/presence-golden/presence_geometry.json`, written by the Mate script `scripts/presence_export_for_node.py`
 * from `sensors/camera.py`): labels must be EQUAL on every vector and `upright_deg` within 0.1 degree.
 * No image and no recording is involved: landmarks are numbers.
 */
class NodePresenceCoreTest {
  // ── the golden file ────────────────────────────────────────────────
  private val golden: Map<*, *> by lazy {
    var dir: File? = File("").absoluteFile
    while (dir != null && !File(dir, "src/node/presence-golden/presence_geometry.json").exists()) dir = dir.parentFile
    val file = File(dir ?: error("golden not found from ${File("").absolutePath}"), "src/node/presence-golden/presence_geometry.json")
    MiniJson.parse(file.readText()) as Map<*, *>
  }

  private fun num(v: Any?): Double? = (v as? Number)?.toDouble()

  private fun lms(raw: Any?): List<Lm> = (raw as List<*>).map { t ->
    val a = t as List<*>
    Lm(num(a[0])!!, num(a[1])!!, num(a[2])!!)
  }

  private val tol get() = num((golden["tolerance"] as Map<*, *>)["upright_deg"])!!

  // ── parity with the PC ─────────────────────────────────────────────
  @Test
  fun constantsAreThePcConstants() {
    val c = golden["constants"] as Map<*, *>
    assertEquals(num(c["min_confidence"]), PresenceWire.MIN_CONFIDENCE)
    assertEquals(num(c["upright_max_deg"]), PresenceWire.UPRIGHT_MAX_DEG)
    assertEquals(num(c["leaning_max_deg"]), PresenceWire.LEANING_MAX_DEG)
    assertEquals(num(c["person_vote_ratio"]), PresenceWire.PERSON_VOTE_RATIO)
    val idx = c["indices"] as Map<*, *>
    assertEquals(num(idx["nose"])!!.toInt(), PresenceWire.LM_NOSE)
    assertEquals(num(idx["l_ear"])!!.toInt(), PresenceWire.LM_L_EAR)
    assertEquals(num(idx["r_ear"])!!.toInt(), PresenceWire.LM_R_EAR)
    assertEquals(num(idx["l_shoulder"])!!.toInt(), PresenceWire.LM_L_SHOULDER)
    assertEquals(num(idx["r_shoulder"])!!.toInt(), PresenceWire.LM_R_SHOULDER)
    assertEquals(0.1, tol, 0.0)
  }

  @Test
  fun everyFrameVectorGivesTheSameLabelAndTheAngleWithinTolerance() {
    val frames = golden["frames"] as List<*>
    assertTrue("the golden has frames", frames.size >= 40)
    var withMetrics = 0
    for (raw in frames) {
      val f = raw as Map<*, *>
      val name = f["name"] as String
      val m = PoseGeometry.computeMetrics(lms(f["landmarks"]))
      val expected = f["metrics"] as Map<*, *>?
      if (expected == null) {
        assertNull("$name: no usable body on the PC, none here", m)
        assertNull("$name: label", f["label"])
        continue
      }
      assertNotNull("$name: the PC found a body", m)
      withMetrics++
      assertEquals("$name: upright_deg", num(expected["upright_deg"])!!, m!!.uprightDeg, tol)
      assertEquals("$name: confidence", num(expected["confidence"])!!, m.confidence, 0.0011)
      assertEquals("$name: neck_tilt_deg", num(expected["neck_tilt_deg"])!!, m.neckTiltDeg, tol)
      assertEquals("$name: shoulder_slope_deg", num(expected["shoulder_slope_deg"])!!, m.shoulderSlopeDeg, tol)
      val ratio = num(expected["head_size_ratio"])
      if (ratio == null) assertNull("$name: head size ratio", m.headSizeRatio) else assertEquals("$name: head size ratio", ratio, m.headSizeRatio!!, 0.0011)
      assertEquals("$name: label", f["label"] as String, PoseGeometry.labelPosture(m))
    }
    assertTrue("most vectors have a body", withMetrics >= 30)
  }

  @Test
  fun everyBurstVectorGivesTheSamePresentLabelAndAngle() {
    val bursts = golden["bursts"] as List<*>
    assertTrue(bursts.size >= 15)
    for (raw in bursts) {
      val b = raw as Map<*, *>
      val name = b["name"] as String
      val frames = (b["frames"] as List<*>).map { fr -> fr?.let { PoseGeometry.computeMetrics(lms(it)) } }
      val votes = (b["votes"] as List<*>).map { it as Boolean }
      val agg = PoseGeometry.aggregate(frames, votes)
      assertEquals("$name: present", b["present"] as Boolean?, agg.present)
      val m = b["metrics"] as Map<*, *>
      if (m.isEmpty()) {
        assertNull("$name: no votes, no label", agg.label)
        continue
      }
      assertEquals("$name: label", m["label"] as String, agg.label)
      val up = num(m["upright_deg"])
      if (up == null) assertNull("$name: upright_deg", agg.uprightDeg) else assertEquals("$name: upright_deg", up, agg.uprightDeg!!, tol)
      assertEquals("$name: confidence", num(m["confidence"])!!, agg.confidence, 0.0011)
    }
  }

  @Test
  fun theGoldenCoversEveryLabelAndBranch() {
    val frames = (golden["frames"] as List<*>).map { (it as Map<*, *>)["label"] as String? }.toSet()
    assertEquals(setOf("upright", "leaning", "hunched", "low_confidence", null), frames)
    val labels = (golden["bursts"] as List<*>).map { ((it as Map<*, *>)["metrics"] as Map<*, *>)["label"] as String? }.toSet()
    assertTrue(labels.containsAll(listOf("upright", "leaning", "hunched", "low_confidence", "no_person", null)))
  }

  // ── the burst's own rules ──────────────────────────────────────────
  private fun body(theta: Double, vis: Double = 0.95): List<Lm> {
    val th = Math.toRadians(theta)
    val shMid = 0.5 to 0.62
    val ear = shMid.first + Math.sin(th) * 0.3 to shMid.second - Math.cos(th) * 0.3
    val out = MutableList(33) { Lm(0.5, 0.9, 0.0) }
    out[PresenceWire.LM_L_SHOULDER] = Lm(0.3, 0.62, vis)
    out[PresenceWire.LM_R_SHOULDER] = Lm(0.7, 0.62, vis)
    out[PresenceWire.LM_L_EAR] = Lm(ear.first - 0.06, ear.second, vis)
    out[PresenceWire.LM_R_EAR] = Lm(ear.first + 0.06, ear.second, vis)
    out[PresenceWire.LM_NOSE] = Lm(ear.first, ear.second + 0.04, vis)
    return out
  }

  private fun obs(face: Double? = null, lm: List<Lm>? = null, pose: Boolean = lm != null) = FrameObservation(face, lm, pose)

  @Test
  fun faceOnlyBurstIsPresentWithNoPostureAndTheFaceStage() {
    val b = BurstAccumulator()
    repeat(5) { b.add(obs(face = 0.8 + it * 0.01)) }
    val l = b.finish(900)
    assertEquals(true, l.present)
    assertNull(l.posture)
    assertNull(l.uprightDeg)
    assertEquals("face", l.stage)
    assertEquals(5, l.frames)
    assertEquals(900L, l.burstMs)
    assertEquals(0.82, l.confidence, 1e-9) // mean of the five face scores
    assertEquals("", l.reason)
  }

  @Test
  fun poseBurstGivesPostureAndAngleFromTheMedian() {
    val b = BurstAccumulator()
    for (theta in listOf(8.0, 10.0, 12.0, 9.0, 11.0)) b.add(obs(face = 0.9, lm = body(theta)))
    val l = b.finish(1_400)
    assertEquals(true, l.present)
    assertEquals("upright", l.posture)
    assertEquals(10.0, l.uprightDeg!!, 0.11)
    assertEquals("pose", l.stage)
    assertEquals(0.95, l.confidence, 0.001) // the PC's merged landmark confidence
  }

  @Test
  fun leaningAndHunchedLabelsFollowTheThresholds() {
    fun posture(theta: Double): String? {
      val b = BurstAccumulator()
      repeat(3) { b.add(obs(lm = body(theta))) }
      return b.finish(1).posture
    }
    assertEquals("upright", posture(15.0))
    assertEquals("leaning", posture(28.0))
    assertEquals("hunched", posture(50.0))
  }

  @Test
  fun noPersonOnAnyFrameIsAbsentWithTheShareThatAgreed() {
    val b = BurstAccumulator()
    repeat(5) { b.add(obs(pose = true)) } // pose ran, found no body
    val l = b.finish(1_000)
    assertEquals(false, l.present)
    assertNull(l.posture)
    assertEquals("pose", l.stage)
    assertEquals(1.0, l.confidence, 0.0)
    assertEquals("", l.reason)
  }

  @Test
  fun aMajorityDecidesAndAHalfCountsAsPresent() {
    val three = BurstAccumulator()
    for (i in 0 until 5) three.add(if (i % 2 == 0) obs(face = 0.9) else obs(pose = true))
    assertEquals(true, three.finish(1).present) // 3 of 5
    val two = BurstAccumulator()
    for (i in 0 until 5) two.add(if (i < 2) obs(face = 0.9) else obs(pose = true))
    val l = two.finish(1)
    assertEquals(false, l.present) // 2 of 5 is a minority
    assertEquals(0.6, l.confidence, 1e-9)
    val half = BurstAccumulator()
    for (i in 0 until 4) half.add(if (i < 2) obs(face = 0.9) else obs(pose = true))
    assertEquals(true, half.finish(1).present) // 2 of 4 >= 0.5
  }

  @Test
  fun aBodyWithHiddenShouldersIsNotAPersonVote() {
    val b = BurstAccumulator()
    repeat(4) { b.add(obs(lm = body(10.0, vis = 0.45))) } // visible enough for metrics, not for a vote
    val l = b.finish(1)
    assertEquals(false, l.present)
  }

  @Test
  fun presentButOnlyLowConfidenceLandmarksHasNoPosture() {
    val b = BurstAccumulator()
    repeat(3) { b.add(obs(face = 0.7, lm = body(10.0, vis = 0.45))) }
    val l = b.finish(1)
    assertEquals(true, l.present)
    assertNull(l.posture)
    assertNull(l.uprightDeg)
    assertEquals(0.7, l.confidence, 1e-9)
  }

  @Test
  fun needsPoseOnlyWhenNoFaceOrWhenAPostureIsWanted() {
    val b = BurstAccumulator()
    assertFalse(b.needsPose(faceFound = true, wantPosture = false))
    assertTrue(b.needsPose(faceFound = false, wantPosture = false))
    assertTrue(b.needsPose(faceFound = true, wantPosture = true))
  }

  @Test
  fun noFramesIsUnknownNotAbsent() {
    val l = BurstAccumulator().finish(500)
    assertNull(l.present)
    assertEquals("no_frames", l.reason)
    assertEquals("none", l.stage)
    assertEquals(0.0, l.confidence, 0.0)
    val u = BurstAccumulator().unknown("camera_in_use", 12)
    assertNull(u.present)
    assertEquals("camera_in_use", u.reason)
  }

  @Test
  fun theEventBodyHasLabelsAndNumbersOnly() {
    val e = BurstAccumulator().also { b -> repeat(2) { b.add(obs(face = 0.9)) } }.finish(700).toEvent(7)
    assertEquals(
      setOf("type", "id", "present", "posture", "confidence", "upright_deg", "frames", "burst_ms", "stage", "reason"),
      e.keys,
    )
    for ((k, v) in e) assertTrue("$k is a plain value", v == null || v is Boolean || v is Number || v is String)
  }

  // ── the small pure parts ───────────────────────────────────────────
  @Test
  fun framePacerTakesAtMostFiveFramesASecond() {
    val p = FramePacer()
    val taken = (0 until 30).count { p.accept(1_000L + it * 33L) } // 30 fps for one second
    assertTrue("taken $taken", taken in 4..6)
    assertTrue(FramePacer().accept(5))
  }

  @Test
  fun darkFramesAreRecognisedFromTheirPixels() {
    val black = IntArray(64) { 0xFF000000.toInt() }
    val grey = IntArray(64) { 0xFF808080.toInt() }
    val dim = IntArray(64) { 0xFF080808.toInt() }
    assertTrue(Luma.isDark(Luma.meanOfArgb(black)))
    assertTrue(Luma.isDark(Luma.meanOfArgb(dim)))
    assertFalse(Luma.isDark(Luma.meanOfArgb(grey)))
    assertEquals(0.0, Luma.meanOfArgb(IntArray(0)), 0.0)
    assertEquals(128.0, Luma.meanOfArgb(grey), 0.5)
  }

  @Test
  fun cameraErrorsMapToTheReasonOfTheFrame() {
    assertEquals("camera_in_use", CameraReasons.forStateError(2))
    assertEquals("camera_in_use", CameraReasons.forStateError(1))
    assertEquals("camera_disabled", CameraReasons.forStateError(5))
    assertEquals("camera_error", CameraReasons.forStateError(6))
    assertEquals("camera_error", CameraReasons.forStateError(99))
  }

  @Test
  fun burstRequestIsClampedToTheRangesOfTheConfig() {
    assertEquals(BurstRequest(5, false), BurstRequest.fromMap(null))
    assertEquals(BurstRequest(8, true), BurstRequest.fromMap(mapOf("frames" to 8.0, "posture" to true)))
    assertEquals(5, BurstRequest.fromMap(mapOf("frames" to 0.0)).frames)
    assertEquals(5, BurstRequest.fromMap(mapOf("frames" to 31.0)).frames)
    assertEquals(5, BurstRequest.fromMap(mapOf("frames" to 2.5)).frames)
    assertEquals(false, BurstRequest.fromMap(mapOf("posture" to "yes")).posture)
  }
}
