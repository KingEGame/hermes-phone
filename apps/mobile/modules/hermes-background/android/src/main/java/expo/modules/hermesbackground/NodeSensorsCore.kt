package expo.modules.hermesbackground

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * The pure half of the phone's accelerometer and light sensors (MATE-A4): a one-second window aggregator with no
 * Android in it, so a JVM can test it (`scripts/kotlin-jvm-test.sh`). Native decides nothing about what a number
 * MEANS (still / held / dark / bright): that is TS. It only turns a stream of samples into one small event per window.
 */
object NodeSensorsMath {
  /** Standard gravity, m/s². A phone lying still reads ‖a‖ ≈ this. */
  const val GRAVITY = 9.80665

  /** |‖a‖ − g| for one accelerometer sample (m/s²). */
  fun deviation(x: Double, y: Double, z: Double): Double = abs(sqrt(x * x + y * y + z * z) - GRAVITY)
}

/** One finished window. `toMap` is the exact payload of the `onNodeSensor` event. */
sealed class SensorOut {
  abstract fun toMap(): Map<String, Any?>

  /** Mean and peak of |‖a‖ − g| over the window, and how many samples it had. */
  data class Motion(val meanDev: Double, val peakDev: Double, val n: Int) : SensorOut() {
    override fun toMap(): Map<String, Any?> = mapOf("type" to "motion", "meanDev" to meanDev, "peakDev" to peakDev, "n" to n)
  }

  /** Mean illuminance over the window, lux. */
  data class Light(val lux: Double) : SensorOut() {
    override fun toMap(): Map<String, Any?> = mapOf("type" to "light", "lux" to lux)
  }
}

/**
 * Windows of [windowMs] per sensor kind. A window opens at its first sample and closes when a sample arrives at or
 * after `start + windowMs`, or when [tick] is called at or after that time (the light sensor reports on change only, so
 * a quiet room must still be closed by the clock). A window without a sample emits nothing. Single-threaded: the
 * native side calls everything from one handler thread. Non-finite samples are dropped.
 */
class SensorWindows(private val windowMs: Long = WINDOW_MS) {
  companion object {
    const val WINDOW_MS = 1000L
  }

  private var motionStart = -1L
  private var motionN = 0
  private var motionSum = 0.0
  private var motionPeak = 0.0

  private var lightStart = -1L
  private var lightN = 0
  private var lightSum = 0.0

  fun addMotion(tMs: Long, x: Double, y: Double, z: Double): List<SensorOut> {
    val out = ArrayList<SensorOut>(1)
    if (motionStart >= 0 && tMs - motionStart >= windowMs) closeMotion(out)
    val d = NodeSensorsMath.deviation(x, y, z)
    if (!d.isFinite()) return out
    if (motionStart < 0) motionStart = tMs
    motionN++
    motionSum += d
    motionPeak = max(motionPeak, d)
    return out
  }

  fun addLight(tMs: Long, lux: Double): List<SensorOut> {
    val out = ArrayList<SensorOut>(1)
    if (lightStart >= 0 && tMs - lightStart >= windowMs) closeLight(out)
    if (!lux.isFinite()) return out
    if (lightStart < 0) lightStart = tMs
    lightN++
    lightSum += lux
    return out
  }

  /** Closes every window that is due at [nowMs]. */
  fun tick(nowMs: Long): List<SensorOut> {
    val out = ArrayList<SensorOut>(2)
    if (motionStart >= 0 && nowMs - motionStart >= windowMs) closeMotion(out)
    if (lightStart >= 0 && nowMs - lightStart >= windowMs) closeLight(out)
    return out
  }

  private fun closeMotion(out: MutableList<SensorOut>) {
    if (motionN > 0) out.add(SensorOut.Motion(motionSum / motionN, motionPeak, motionN))
    motionStart = -1L
    motionN = 0
    motionSum = 0.0
    motionPeak = 0.0
  }

  private fun closeLight(out: MutableList<SensorOut>) {
    if (lightN > 0) out.add(SensorOut.Light(lightSum / lightN))
    lightStart = -1L
    lightN = 0
    lightSum = 0.0
  }
}
