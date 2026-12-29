package expo.modules.hermesbackground

/**
 * The pure half of the usage-stats reader (MATE-A4): turns a list of foreground/background/screen events into three
 * numbers for a window. No Android in it (JVM-tested by `scripts/kotlin-jvm-test.sh`).
 *
 * PRIVACY: [UsageEv] carries a package name only so the aggregation can tell "same app" from "another app"; the
 * result type [UsageAggregate] has no name in it, and nothing here logs or stores one.
 */
enum class UsageEvType { FOREGROUND, BACKGROUND, SCREEN_ON, SCREEN_OFF }

class UsageEv(val type: UsageEvType, val tMs: Long, val pkg: String)

/** Whole minutes. No app name, no count per app. */
data class UsageAggregate(val screenOnMin: Int, val switches: Int, val longestFocusMin: Int)

private const val MINUTE_MS = 60_000L

/** Half-up rounding of a duration in ms to whole minutes. */
private fun roundMin(ms: Long): Int = ((ms + MINUTE_MS / 2) / MINUTE_MS).toInt()

/**
 * Aggregates [events] over `[windowStartMs, windowEndMs]`.
 *
 *  - `switches`: foreground events (inside the window) of a package other than the last foreground package. The first
 *    foreground has no predecessor and is not a switch; the same package coming back (also after a BACKGROUND, as
 *    between two of its activities) is not a switch.
 *  - `longestFocusMin`: the longest continuous foreground run of ONE package, clipped to the window. A run lasts from
 *    its first FOREGROUND to its last BACKGROUND (to the window end while still in front, to the next other package's
 *    FOREGROUND when no BACKGROUND came); a SCREEN_OFF ends it. A BACKGROUND for a package never seen in front
 *    means it was in front from the window start.
 *  - `screenOnMin`: total SCREEN_ON..SCREEN_OFF time in the window. The screen is off at the start unless the first
 *    screen event is a SCREEN_OFF (then it was on since the start).
 *
 * Minutes are rounded half-up; for a window shorter than a minute `screenOnMin` and `longestFocusMin` are 0.
 * Events after the window end are ignored; events before its start only set the state (their time is clipped).
 */
fun aggregate(events: List<UsageEv>, windowStartMs: Long, windowEndMs: Long): UsageAggregate {
  if (windowEndMs <= windowStartMs) return UsageAggregate(0, 0, 0)
  val ws = windowStartMs
  val we = windowEndMs
  fun clip(t: Long): Long = if (t < ws) ws else if (t > we) we else t

  val sorted = events.filter { it.tMs <= we }.sortedBy { it.tMs } // stable: ties keep their order

  // ── screen ──
  var screenMs = 0L
  var screenOn = false
  var onSince = ws
  var firstScreen = true
  for (e in sorted) {
    if (e.type != UsageEvType.SCREEN_ON && e.type != UsageEvType.SCREEN_OFF) continue
    val t = clip(e.tMs)
    if (firstScreen && e.type == UsageEvType.SCREEN_OFF) {
      screenOn = true
      onSince = ws
    }
    firstScreen = false
    if (e.type == UsageEvType.SCREEN_ON) {
      if (!screenOn) {
        screenOn = true
        onSince = t
      }
    } else if (screenOn) {
      screenMs += t - onSince
      screenOn = false
    }
  }
  if (screenOn) screenMs += we - onSince

  // ── focus and switches ──
  var switches = 0
  var lastFg: String? = null
  var runPkg: String? = null
  var runStart = ws
  var runEnd = -1L // -1: still in front
  var longestMs = 0L
  val seen = HashSet<String>()

  fun closeRun(fallbackEnd: Long) {
    if (runPkg == null) return
    val s = clip(runStart)
    val e = clip(if (runEnd >= 0) runEnd else fallbackEnd)
    if (e - s > longestMs) longestMs = e - s
    runPkg = null
    runEnd = -1L
  }

  for (e in sorted) {
    when (e.type) {
      UsageEvType.FOREGROUND -> {
        if (runPkg == e.pkg) {
          runEnd = -1L // the same app's next activity: one continuous run
        } else {
          closeRun(e.tMs)
          runPkg = e.pkg
          runStart = e.tMs
          runEnd = -1L
        }
        if (e.tMs >= ws && lastFg != null && lastFg != e.pkg) switches++
        lastFg = e.pkg
        seen.add(e.pkg)
      }
      UsageEvType.BACKGROUND -> {
        if (runPkg == e.pkg) {
          if (runEnd < 0) runEnd = e.tMs
        } else if (seen.add(e.pkg)) {
          // In front before the first event we know of: since the window start.
          val s = ws
          val en = clip(e.tMs)
          if (en - s > longestMs) longestMs = en - s
        }
      }
      UsageEvType.SCREEN_OFF -> closeRun(e.tMs)
      UsageEvType.SCREEN_ON -> {}
    }
  }
  closeRun(we)

  val short = we - ws < MINUTE_MS
  return UsageAggregate(
    screenOnMin = if (short) 0 else roundMin(screenMs),
    switches = switches,
    longestFocusMin = if (short) 0 else roundMin(longestMs),
  )
}
