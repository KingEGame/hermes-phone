package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.sqrt

/** JVM tests of the sensor window aggregator (MATE-A4): no Android in it. */
class NodeSensorsCoreTest {
  private val g = NodeSensorsMath.GRAVITY

  private fun motion(out: List<SensorOut>) = out.filterIsInstance<SensorOut.Motion>()
  private fun light(out: List<SensorOut>) = out.filterIsInstance<SensorOut.Light>()

  @Test
  fun deviationIsTheDistanceOfTheMagnitudeFromGravity() {
    assertEquals(0.0, NodeSensorsMath.deviation(0.0, 0.0, g), 1e-12)
    assertEquals(0.0, NodeSensorsMath.deviation(g, 0.0, 0.0), 1e-12)
    // 3-4-0 → ‖a‖ = 5
    assertEquals(g - 5.0, NodeSensorsMath.deviation(3.0, 4.0, 0.0), 1e-12)
    // above 1 g counts the same as below
    assertEquals(10.0 - g, NodeSensorsMath.deviation(0.0, 0.0, 10.0), 1e-12)
    // free fall
    assertEquals(g, NodeSensorsMath.deviation(0.0, 0.0, 0.0), 1e-12)
    // all three axes
    assertEquals(abs(sqrt(1.0 + 4.0 + 9.0) - g), NodeSensorsMath.deviation(1.0, 2.0, 3.0), 1e-12)
  }

  private fun abs(d: Double) = if (d < 0) -d else d

  @Test
  fun anEmptyWindowEmitsNothing() {
    val w = SensorWindows()
    assertTrue(w.tick(0).isEmpty())
    assertTrue(w.tick(5_000).isEmpty())
  }

  @Test
  fun aWindowEmitsMeanAndPeakAtTheTickThatClosesIt() {
    val w = SensorWindows()
    assertTrue(w.addMotion(100, 0.0, 0.0, g).isEmpty()) // dev 0
    assertTrue(w.addMotion(300, 0.0, 0.0, g + 1.0).isEmpty()) // dev 1
    assertTrue(w.addMotion(500, 0.0, 0.0, g - 3.0).isEmpty()) // dev 3
    assertTrue(w.tick(900).isEmpty()) // 800 ms old: still open
    val out = motion(w.tick(1_100))
    assertEquals(1, out.size)
    assertEquals(3, out[0].n)
    assertEquals(4.0 / 3.0, out[0].meanDev, 1e-9)
    assertEquals(3.0, out[0].peakDev, 1e-9)
    assertTrue(w.tick(5_000).isEmpty()) // nothing more without samples
  }

  @Test
  fun aSampleAfterTheWindowClosesItAndOpensTheNext() {
    val w = SensorWindows()
    w.addMotion(0, 0.0, 0.0, g + 2.0)
    w.addMotion(400, 0.0, 0.0, g + 4.0)
    val out = motion(w.addMotion(1_000, 0.0, 0.0, g + 10.0))
    assertEquals(1, out.size)
    assertEquals(3.0, out[0].meanDev, 1e-9)
    assertEquals(4.0, out[0].peakDev, 1e-9)
    assertEquals(2, out[0].n)
    // the sample that closed it belongs to the new window
    val next = motion(w.tick(2_000))
    assertEquals(1, next.size)
    assertEquals(1, next[0].n)
    assertEquals(10.0, next[0].peakDev, 1e-9)
  }

  @Test
  fun severalWindowsInARowEachEmitOnce() {
    val w = SensorWindows()
    val all = ArrayList<SensorOut>()
    var t = 0L
    for (i in 0 until 30) { // 30 samples at 200 ms = 6 s
      all += w.addMotion(t, 0.0, 0.0, g + (i / 5).toDouble())
      all += w.tick(t)
      t += 200
    }
    all += w.tick(t + 1_000)
    val m = motion(all)
    assertEquals(6, m.size)
    assertEquals(listOf(5, 5, 5, 5, 5, 5), m.map { it.n })
    for ((i, x) in m.withIndex()) assertEquals(i.toDouble(), x.meanDev, 1e-9)
  }

  @Test
  fun aGapWithoutSamplesEmitsNothingForTheGap() {
    val w = SensorWindows()
    w.addMotion(0, 0.0, 0.0, g + 1.0)
    assertEquals(1, motion(w.tick(1_000)).size)
    assertTrue(w.tick(2_000).isEmpty())
    assertTrue(w.tick(3_000).isEmpty())
    w.addMotion(10_000, 0.0, 0.0, g + 2.0)
    val out = motion(w.tick(11_000))
    assertEquals(1, out.size)
    assertEquals(1, out[0].n)
  }

  @Test
  fun lightIsTheMeanLuxOfTheWindow() {
    val w = SensorWindows()
    w.addLight(0, 10.0)
    w.addLight(300, 20.0)
    w.addLight(600, 60.0)
    val out = light(w.tick(1_000))
    assertEquals(1, out.size)
    assertEquals(30.0, out[0].lux, 1e-9)
    assertTrue(w.tick(2_000).isEmpty())
  }

  @Test
  fun lightThatReportsOnlyOnChangeIsStillClosedByTheClock() {
    val w = SensorWindows()
    w.addLight(0, 120.0)
    assertTrue(w.tick(999).isEmpty())
    assertEquals(120.0, light(w.tick(1_000))[0].lux, 1e-9)
  }

  @Test
  fun motionAndLightWindowsAreIndependent() {
    val w = SensorWindows()
    w.addLight(0, 5.0)
    w.addMotion(700, 0.0, 0.0, g + 1.0)
    val first = w.tick(1_000)
    assertEquals(0, motion(first).size) // motion window is only 300 ms old
    assertEquals(1, light(first).size)
    val second = w.tick(1_700)
    assertEquals(1, motion(second).size)
    assertEquals(0, light(second).size)
  }

  @Test
  fun nonFiniteSamplesAreDropped() {
    val w = SensorWindows()
    w.addMotion(0, Double.NaN, 0.0, 0.0)
    w.addLight(0, Double.POSITIVE_INFINITY)
    assertTrue(w.tick(5_000).isEmpty())
    w.addMotion(10, 0.0, 0.0, g + 1.0)
    assertEquals(1, motion(w.tick(2_000)).single().n)
  }

  @Test
  fun theEventPayloadsAreExactlyTheContract() {
    assertEquals(
      mapOf<String, Any?>("type" to "motion", "meanDev" to 0.5, "peakDev" to 2.0, "n" to 4),
      SensorOut.Motion(0.5, 2.0, 4).toMap(),
    )
    assertEquals(mapOf<String, Any?>("type" to "light", "lux" to 42.5), SensorOut.Light(42.5).toMap())
  }
}
