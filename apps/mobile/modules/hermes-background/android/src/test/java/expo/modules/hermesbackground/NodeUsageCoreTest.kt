package expo.modules.hermesbackground

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** JVM tests of the usage-stats aggregation (MATE-A4): no Android in it, and no package name in its result. */
class NodeUsageCoreTest {
  private val min = 60_000L
  private val t0 = 1_000_000L // window start
  private val tEnd = t0 + 60 * min // 60-minute window

  private fun fg(m: Double, pkg: String) = UsageEv(UsageEvType.FOREGROUND, t0 + (m * min).toLong(), pkg)
  private fun bg(m: Double, pkg: String) = UsageEv(UsageEvType.BACKGROUND, t0 + (m * min).toLong(), pkg)
  private fun on(m: Double) = UsageEv(UsageEvType.SCREEN_ON, t0 + (m * min).toLong(), "android")
  private fun off(m: Double) = UsageEv(UsageEvType.SCREEN_OFF, t0 + (m * min).toLong(), "android")

  private fun agg(vararg e: UsageEv) = aggregate(e.toList(), t0, tEnd)

  @Test
  fun noEventsIsAllZero() {
    assertEquals(UsageAggregate(0, 0, 0), aggregate(emptyList(), t0, tEnd))
  }

  @Test
  fun anEmptyOrBackwardsWindowIsAllZero() {
    assertEquals(UsageAggregate(0, 0, 0), aggregate(listOf(fg(1.0, "a")), t0, t0))
    assertEquals(UsageAggregate(0, 0, 0), aggregate(listOf(fg(1.0, "a")), tEnd, t0))
  }

  @Test
  fun switchesCountForegroundChangesToAnotherPackage() {
    val a = agg(fg(1.0, "a"), bg(5.0, "a"), fg(5.0, "b"), bg(8.0, "b"), fg(8.0, "a"), bg(9.0, "a"), fg(9.0, "c"))
    assertEquals(3, a.switches) // a→b, b→a, a→c
  }

  @Test
  fun theFirstForegroundIsNotASwitch() {
    assertEquals(0, agg(fg(2.0, "a")).switches)
  }

  @Test
  fun sameAppComingBackIsNotASwitch() {
    // two activities of one app, and the app coming back after the screen was off
    val a = agg(fg(1.0, "a"), bg(2.0, "a"), fg(2.0, "a"), bg(3.0, "a"), off(3.0), on(10.0), fg(10.0, "a"))
    assertEquals(0, a.switches)
  }

  @Test
  fun aForegroundOfTheSamePackageTwiceInARowIsNotASwitch() {
    assertEquals(0, agg(fg(1.0, "a"), fg(2.0, "a")).switches)
  }

  @Test
  fun longestFocusIsTheLongestRunOfOnePackage() {
    val a = agg(fg(0.0, "a"), bg(10.0, "a"), fg(10.0, "b"), bg(40.0, "b"), fg(40.0, "a"), bg(45.0, "a"))
    assertEquals(30, a.longestFocusMin) // b: 10..40
  }

  @Test
  fun consecutiveActivitiesOfOneAppAreOneRun() {
    // a: 0..10, 10..25 and 25..30 back to back = 30 min; b is 20 min
    val a = agg(
      fg(0.0, "a"), bg(10.0, "a"), fg(10.0, "a"), bg(25.0, "a"), fg(25.0, "a"), bg(30.0, "a"),
      fg(30.0, "b"), bg(50.0, "b"),
    )
    assertEquals(30, a.longestFocusMin)
    assertEquals(1, a.switches)
  }

  @Test
  fun aRunThatIsStillInFrontEndsAtTheWindowEnd() {
    val a = agg(fg(50.0, "a")) // 10 min to the end
    assertEquals(10, a.longestFocusMin)
  }

  @Test
  fun aRunWithoutABackgroundEndsAtTheNextOtherForeground() {
    val a = agg(fg(0.0, "a"), fg(12.0, "b"), fg(14.0, "c"), bg(15.0, "c"))
    assertEquals(12, a.longestFocusMin)
    assertEquals(2, a.switches)
  }

  @Test
  fun aBackgroundWithoutAForegroundMeansInFrontSinceTheWindowStart() {
    val a = agg(bg(7.0, "a"), fg(7.0, "b"), bg(9.0, "b"))
    assertEquals(7, a.longestFocusMin)
    assertEquals(0, a.switches) // b is the first foreground we know of
  }

  @Test
  fun aSecondBackgroundForTheSameRunDoesNotStretchIt() {
    val a = agg(fg(0.0, "a"), bg(5.0, "a"), bg(20.0, "a"))
    assertEquals(5, a.longestFocusMin)
  }

  @Test
  fun screenOffEndsTheRunAndTheScreenOffTimeIsNotFocus() {
    val a = agg(on(0.0), fg(0.0, "a"), off(10.0), on(40.0), fg(40.0, "a"), bg(45.0, "a"), off(45.0))
    assertEquals(10, a.longestFocusMin) // not 45
    assertEquals(15, a.screenOnMin)
    assertEquals(0, a.switches)
  }

  @Test
  fun screenOnTimeIsOnToOffClippedToTheWindow() {
    val a = agg(on(5.0), off(20.0), on(30.0), off(32.0))
    assertEquals(17, a.screenOnMin)
  }

  @Test
  fun aScreenThatIsStillOnCountsToTheWindowEnd() {
    assertEquals(15, agg(on(45.0)).screenOnMin)
  }

  @Test
  fun aFirstScreenOffMeansItWasOnSinceTheWindowStart() {
    assertEquals(8, agg(off(8.0)).screenOnMin)
  }

  @Test
  fun unknownInitialScreenStateIsOff() {
    assertEquals(0, agg(fg(1.0, "a"), bg(2.0, "a")).screenOnMin)
  }

  @Test
  fun aDoubleScreenOnDoesNotRestartTheClock() {
    assertEquals(10, agg(on(0.0), on(5.0), off(10.0)).screenOnMin)
  }

  @Test
  fun eventsBeforeTheWindowAreClippedAndAfterItIgnored() {
    val before = UsageEv(UsageEvType.SCREEN_ON, t0 - 30 * min, "android")
    val after = UsageEv(UsageEvType.FOREGROUND, tEnd + 5 * min, "z")
    val a = aggregate(listOf(before, off(4.0), after), t0, tEnd)
    assertEquals(4, a.screenOnMin) // on since before the start, counted from the start
    assertEquals(0, a.switches)
    assertEquals(0, a.longestFocusMin)
  }

  @Test
  fun aFocusRunFromBeforeTheWindowIsClipped() {
    val a = aggregate(
      listOf(UsageEv(UsageEvType.FOREGROUND, t0 - 100 * min, "a"), bg(6.0, "a")),
      t0, tEnd,
    )
    assertEquals(6, a.longestFocusMin)
  }

  @Test
  fun unsortedEventsAreSortedByTime() {
    val a = agg(off(20.0), on(5.0), bg(10.0, "a"), fg(0.0, "a"))
    assertEquals(15, a.screenOnMin)
    assertEquals(10, a.longestFocusMin)
  }

  @Test
  fun minutesRoundHalfUp() {
    val w = 10 * min
    // 29 s of screen: 0, 30 s: 1, 90 s: 2 (1.5 min)
    fun screen(ms: Long) = aggregate(listOf(UsageEv(UsageEvType.SCREEN_ON, t0, "x"), UsageEv(UsageEvType.SCREEN_OFF, t0 + ms, "x")), t0, t0 + w).screenOnMin
    assertEquals(0, screen(29_000))
    assertEquals(1, screen(30_000))
    assertEquals(1, screen(89_999))
    assertEquals(2, screen(90_000))
    fun focus(ms: Long) = aggregate(listOf(UsageEv(UsageEvType.FOREGROUND, t0, "a"), UsageEv(UsageEvType.BACKGROUND, t0 + ms, "a")), t0, t0 + w).longestFocusMin
    assertEquals(0, focus(29_000))
    assertEquals(1, focus(30_000))
    assertEquals(2, focus(90_000))
  }

  @Test
  fun aWindowShorterThanAMinuteCountsZeroMinutes() {
    val a = aggregate(
      listOf(UsageEv(UsageEvType.SCREEN_ON, t0, "x"), UsageEv(UsageEvType.FOREGROUND, t0, "a"), UsageEv(UsageEvType.FOREGROUND, t0 + 20_000, "b")),
      t0, t0 + 50_000,
    )
    assertEquals(0, a.screenOnMin)
    assertEquals(0, a.longestFocusMin)
    assertEquals(1, a.switches)
  }

  @Test
  fun theResultTypeCarriesNoPackageNames() {
    val fields = UsageAggregate::class.java.declaredFields.filter { !it.isSynthetic }
    assertEquals(setOf("screenOnMin", "switches", "longestFocusMin"), fields.map { it.name }.toSet())
    assertFalse(fields.any { it.type == String::class.java })
    val a = agg(fg(0.0, "com.secret.app"), fg(5.0, "org.other.thing"))
    assertFalse(a.toString().contains("secret"))
    assertFalse(a.toString().contains("other"))
  }
}
