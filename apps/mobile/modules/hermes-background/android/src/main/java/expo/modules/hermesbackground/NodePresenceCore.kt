package expo.modules.hermesbackground


/**
 * Mate node presence (MP-N17) — the part that has no Android in it, so a JVM unit test can drive it with the PC's
 * golden landmark vectors: the PC's posture geometry (a port of `sensors/camera.py` `compute_metrics`, `label_posture`,
 * `aggregate_burst`), the burst's vote and confidence rules, the frame pacer, the dark-frame test and the camera error
 * map. Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §5.1.
 *
 * Privacy (acceptance P3, checked by `scripts/check-presence-privacy.mjs` on every `npm test`):
 *  - the ONLY type of the presence package that is visible outside the module is [PresenceLabels] — labels and numbers,
 *    no field that can hold a pixel; everything else here is `internal`;
 *  - no image is ever stored or encoded: frames live in RAM for one analysis and are closed by the analyzer.
 */

/** What one burst says, and nothing more: labels and numbers. The wire frame `fact.presence.node` (§5.2) is built from this. */
data class PresenceLabels(
  /** `true`, `false`, or `null` = unknown (camera in use, dark frame, error: [reason] says which). Unknown is not absent. */
  val present: Boolean?,
  /** `upright`, `leaning`, `hunched`, or `null` (pose not run this burst, or no usable posture). */
  val posture: String?,
  /** 0..1. */
  val confidence: Double,
  /** Degrees; only when [posture] is known. The PC applies the owner's calibration offset to it. */
  val uprightDeg: Double?,
  /** Frames actually analysed. */
  val frames: Int,
  val burstMs: Long,
  /** Where the verdict came from: `face` (BlazeFace alone), `pose` (the Pose Landmarker was needed) or `none`. */
  val stage: String,
  /** Empty, or why `present` is `null`: `camera_in_use`, `dark`, `no_frames`, `error`, … */
  val reason: String,
) {
  /** The `onNodePresence` event body for JS: numbers and short strings only. */
  fun toEvent(burstId: Int): Map<String, Any?> = mapOf(
    "type" to "burst",
    "id" to burstId,
    "present" to present,
    "posture" to posture,
    "confidence" to confidence,
    "upright_deg" to uprightDeg,
    "frames" to frames,
    "burst_ms" to burstMs,
    "stage" to stage,
    "reason" to reason,
  )
}

internal object PresenceWire {
  /** The PC's constants (`sensors/camera.py`). */
  const val MIN_CONFIDENCE = 0.5
  const val UPRIGHT_MAX_DEG = 20.0
  const val LEANING_MAX_DEG = 35.0
  const val PERSON_VOTE_RATIO = 0.5

  const val LM_NOSE = 0
  const val LM_L_EAR = 7
  const val LM_R_EAR = 8
  const val LM_L_SHOULDER = 11
  const val LM_R_SHOULDER = 12

  /** The phone's own rules (§5.1). */
  const val FRAME_GAP_MS = 200L          // at most 5 frames a second
  const val BURST_TIMEOUT_MS = 4_000L    // no frame at all within this: the camera is not ours
  const val DEFAULT_BURST_FRAMES = 5
  const val DARK_LUMA = 12.0             // mean luma 0..255 below this is a dark frame
  const val SHOULDER_VISIBILITY = 0.5    // pose person vote: both shoulders at least this visible
}

internal data class Lm(val x: Double, val y: Double, val v: Double)

internal data class Metrics(
  val uprightDeg: Double,
  val neckTiltDeg: Double,
  val shoulderSlopeDeg: Double,
  /** `null` when the ratio is zero (the PC leaves it out). */
  val headSizeRatio: Double?,
  val confidence: Double,
)

internal data class Aggregate(
  /** `null` = no votes at all (an aborted burst). */
  val present: Boolean?,
  /** `upright`, `leaning`, `hunched`, `low_confidence`, `no_person`, or `null` with no votes. */
  val label: String?,
  val uprightDeg: Double?,
  val confidence: Double,
)

/** Port of the PC geometry. Every number is rounded the way Python's `round` does, so labels agree on the goldens. */
internal object PoseGeometry {
  private fun round(x: Double, places: Int): Double {
    val k = Math.pow(10.0, places.toDouble())
    return Math.rint(x * k) / k
  }

  /** `compute_metrics`: null when the body is not usable (a landmark missing or under 0.1 visibility, zero widths). */
  fun computeMetrics(landmarks: List<Lm>): Metrics? {
    fun get(i: Int): Lm? = landmarks.getOrNull(i)?.takeIf { it.v >= 0.1 }
    val lSh = get(PresenceWire.LM_L_SHOULDER) ?: return null
    val rSh = get(PresenceWire.LM_R_SHOULDER) ?: return null
    val lEar = get(PresenceWire.LM_L_EAR) ?: return null
    val rEar = get(PresenceWire.LM_R_EAR) ?: return null
    val nose = get(PresenceWire.LM_NOSE) ?: return null

    val visMean = (lSh.v + rSh.v + lEar.v + rEar.v + nose.v) / 5
    val shMidX = (lSh.x + rSh.x) / 2
    val shMidY = (lSh.y + rSh.y) / 2
    val earMidX = (lEar.x + rEar.x) / 2
    val earMidY = (lEar.y + rEar.y) / 2
    val shWidth = Math.hypot(rSh.x - lSh.x, rSh.y - lSh.y)
    if (shWidth < 1e-6) return null

    val neckX = earMidX - shMidX
    val neckY = earMidY - shMidY
    val neckLen = Math.hypot(neckX, neckY)
    if (neckLen < 1e-6) return null
    // Up axis in image coordinates is (0, -1).
    val cosA = ((neckX * 0.0 + neckY * -1.0) / neckLen).coerceIn(-1.0, 1.0)
    val uprightDeg = Math.toDegrees(Math.acos(cosA))

    val side = if (lEar.y <= rEar.y) 1.0 else -1.0
    val neckTilt = side * Math.toDegrees(Math.atan2(Math.abs(lEar.y - rEar.y) * 0.5, neckLen))
    val slope = Math.toDegrees(Math.atan2(rSh.y - lSh.y, Math.abs(rSh.x - lSh.x) + 1e-9))
    val headSize = Math.hypot(rEar.x - lEar.x, rEar.y - lEar.y) / shWidth

    return Metrics(
      uprightDeg = round(uprightDeg, 1),
      neckTiltDeg = round(neckTilt, 1),
      shoulderSlopeDeg = round(slope, 1),
      headSizeRatio = if (headSize > 1e-6) round(headSize, 3) else null,
      confidence = round(visMean, 3),
    )
  }

  /** `label_posture`. */
  fun labelPosture(m: Metrics?): String {
    if (m == null || m.confidence < PresenceWire.MIN_CONFIDENCE) return "low_confidence"
    return when {
      m.uprightDeg <= PresenceWire.UPRIGHT_MAX_DEG -> "upright"
      m.uprightDeg <= PresenceWire.LEANING_MAX_DEG -> "leaning"
      else -> "hunched"
    }
  }

  /** `aggregate_burst`: the majority vote decides `present`; the median of the confident frames decides the posture. */
  fun aggregate(frames: List<Metrics?>, votes: List<Boolean>): Aggregate {
    if (votes.isEmpty()) return Aggregate(null, null, null, 0.0)
    val present = votes.count { it } >= PresenceWire.PERSON_VOTE_RATIO * votes.size
    val good = frames.filterNotNull().filter { it.confidence >= PresenceWire.MIN_CONFIDENCE }
    if (!present || good.isEmpty()) {
      val any = frames.filterNotNull()
      val conf = if (any.isEmpty()) 0.0 else round(any.sumOf { it.confidence } / any.size, 3)
      return Aggregate(present, if (!present) "no_person" else "low_confidence", null, conf)
    }
    // The PC takes the element at index len//2 of the sorted values (the upper median for an even count).
    fun med(sel: (Metrics) -> Double): Double = good.map(sel).sorted().let { it[it.size / 2] }
    val merged = Metrics(
      uprightDeg = med { it.uprightDeg },
      neckTiltDeg = med { it.neckTiltDeg },
      shoulderSlopeDeg = med { it.shoulderSlopeDeg },
      headSizeRatio = null,
      confidence = med { it.confidence },
    )
    return Aggregate(true, labelPosture(merged), merged.uprightDeg, merged.confidence)
  }
}

/** What one analysed frame found. [landmarks] is `null` when the Pose Landmarker was not run or found no body. */
internal data class FrameObservation(
  /** Best BlazeFace score, or `null` when no face was found (or the detector was not run). */
  val faceScore: Double?,
  val landmarks: List<Lm>?,
  val poseRan: Boolean,
)

/** Builds one burst's labels from its frames. Pure: the engine feeds it, the tests feed it too. */
internal class BurstAccumulator {
  private val votes = ArrayList<Boolean>()
  private val metrics = ArrayList<Metrics?>()
  private val detection = ArrayList<Double>()
  private var poseRan = false

  val frames: Int get() = votes.size

  /** True when the Pose Landmarker has to run on this frame: always for a posture burst, else only when no face was found. */
  fun needsPose(faceFound: Boolean, wantPosture: Boolean): Boolean = wantPosture || !faceFound

  fun add(o: FrameObservation) {
    if (o.poseRan) poseRan = true
    val lm = o.landmarks
    val m = lm?.let { PoseGeometry.computeMetrics(it) }
    val shoulders = lm != null &&
      (lm.getOrNull(PresenceWire.LM_L_SHOULDER)?.v ?: 0.0) >= PresenceWire.SHOULDER_VISIBILITY &&
      (lm.getOrNull(PresenceWire.LM_R_SHOULDER)?.v ?: 0.0) >= PresenceWire.SHOULDER_VISIBILITY
    val person = o.faceScore != null || shoulders
    votes += person
    metrics += m
    if (person) {
      detection += o.faceScore
        ?: ((lm!![PresenceWire.LM_L_SHOULDER].v + lm[PresenceWire.LM_R_SHOULDER].v) / 2)
    }
  }

  /**
   * The labels of the burst. Confidence: with a posture it is the PC's merged confidence; present without a usable
   * posture it is the mean detection score of the frames that found someone; absent it is the share of frames that
   * agreed nobody was there. Unknown is 0.
   */
  fun finish(burstMs: Long): PresenceLabels {
    val agg = PoseGeometry.aggregate(metrics, votes)
    val present = agg.present ?: return unknown("no_frames", burstMs)
    val stage = if (poseRan) "pose" else "face"
    if (!present) {
      val no = votes.count { !it }.toDouble() / votes.size
      return PresenceLabels(false, null, clamp(no), null, votes.size, burstMs, stage, "")
    }
    val posture = agg.label?.takeIf { it == "upright" || it == "leaning" || it == "hunched" }
    val conf = if (posture != null) agg.confidence else if (detection.isEmpty()) 0.0 else detection.sum() / detection.size
    return PresenceLabels(true, posture, clamp(conf), if (posture != null) agg.uprightDeg else null, votes.size, burstMs, stage, "")
  }

  fun unknown(reason: String, burstMs: Long): PresenceLabels =
    PresenceLabels(null, null, 0.0, null, votes.size, burstMs, "none", reason)

  private fun clamp(v: Double) = if (v.isFinite()) Math.min(1.0, Math.max(0.0, Math.round(v * 1000) / 1000.0)) else 0.0
}

/** At most one frame per [PresenceWire.FRAME_GAP_MS]: the camera runs at 30 fps, the burst takes 5 frames at ≤ 5 fps. */
internal class FramePacer(private val gapMs: Long = PresenceWire.FRAME_GAP_MS) {
  private var last = Long.MIN_VALUE

  fun accept(nowMs: Long): Boolean {
    if (last != Long.MIN_VALUE && nowMs - last < gapMs) return false
    last = nowMs
    return true
  }
}

internal object Luma {
  /** Mean luma, 0..255, of ARGB pixels (Rec. 601 weights). */
  fun meanOfArgb(pixels: IntArray): Double {
    if (pixels.isEmpty()) return 0.0
    var sum = 0.0
    for (p in pixels) {
      val r = (p shr 16) and 0xFF
      val g = (p shr 8) and 0xFF
      val b = p and 0xFF
      sum += 0.299 * r + 0.587 * g + 0.114 * b
    }
    return sum / pixels.size
  }

  fun isDark(mean: Double) = mean < PresenceWire.DARK_LUMA
}

/** What CameraX reports when the camera cannot be opened → the `reason` of a `present: null` frame. */
internal object CameraReasons {
  // androidx.camera.core.CameraState.ERROR_* (kept as numbers so this file has no Android in it).
  fun forStateError(code: Int): String = when (code) {
    1, 2 -> "camera_in_use" // MAX_CAMERAS_IN_USE, CAMERA_IN_USE: another app, or the USB webcam mode, holds it
    5 -> "camera_disabled"
    7 -> "do_not_disturb"
    else -> "camera_error"
  }
}

/** The request JS makes for one burst. */
internal data class BurstRequest(val frames: Int, val posture: Boolean) {
  companion object {
    fun fromMap(m: Map<String, Any?>?): BurstRequest {
      val n = (m?.get("frames") as? Number)?.toDouble()
      val frames = n?.takeIf { it.isFinite() && it == Math.floor(it) && it in 1.0..30.0 }?.toInt() ?: PresenceWire.DEFAULT_BURST_FRAMES
      return BurstRequest(frames, m?.get("posture") as? Boolean ?: false)
    }
  }
}

