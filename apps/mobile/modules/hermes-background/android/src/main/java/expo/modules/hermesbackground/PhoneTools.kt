package expo.modules.hermesbackground

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.content.ContextCompat
import java.util.Locale

/**
 * The native half of the agent's phone tools (MATE-A3): what Android only lets native code do — set a timer through
 * the system clock, speak through Android's text-to-speech, read a coarse location. Everything else the tools do
 * (notification, link, the question, the confirmation) is JS.
 *
 * JS decides WHETHER (the owner's switch, the confirmation prompts); this object only does. Results come back as
 * `onPhoneTool` events `{id, kind, state, ...}` (`state` is `done | failed | denied | unavailable`). Nothing here logs
 * the text that is spoken or the position that is read.
 */
object PhoneTools {
  /** Set by the module while a JS runtime listens; a result with nobody listening is dropped (JS times out). */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  private fun emit(id: String, kind: String, state: String, extra: Map<String, Any?> = emptyMap()) {
    onEvent?.invoke(mapOf<String, Any?>("id" to id, "kind" to kind, "state" to state) + extra)
  }

  // ── timer ────────────────────────────────────────────────────────────────

  /**
   * Starts the system clock's timer (no UI). An activity start is refused by Android 10+ while the app is not on
   * screen and the refusal is silent, so JS only calls this while the app is visible.
   * Returns `ok`, `unavailable` (no clock app answers) or `failed`.
   */
  fun setTimer(context: Context, seconds: Int, label: String): String {
    val intent = Intent(AlarmClock.ACTION_SET_TIMER)
      .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
      .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    if (label.isNotBlank()) intent.putExtra(AlarmClock.EXTRA_MESSAGE, label)
    return try {
      context.startActivity(intent)
      "ok"
    } catch (e: android.content.ActivityNotFoundException) {
      "unavailable"
    } catch (e: Exception) {
      "failed"
    }
  }

  // ── alarm and calendar (MATE-A4) ─────────────────────────────────────────

  /**
   * Sets an alarm through the system clock (no UI), same rules and answers as [setTimer]. `hour` 0..23 and `minute`
   * 0..59, anything else is `failed` without starting anything.
   */
  fun setAlarm(context: Context, hour: Int, minute: Int, label: String): String {
    if (hour !in 0..23 || minute !in 0..59) return "failed"
    val intent = Intent(AlarmClock.ACTION_SET_ALARM)
      .putExtra(AlarmClock.EXTRA_HOUR, hour)
      .putExtra(AlarmClock.EXTRA_MINUTES, minute)
      .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    if (label.isNotBlank()) intent.putExtra(AlarmClock.EXTRA_MESSAGE, label)
    return try {
      context.startActivity(intent)
      "ok"
    } catch (e: android.content.ActivityNotFoundException) {
      "unavailable"
    } catch (e: Exception) {
      "failed"
    }
  }

  /**
   * Opens the calendar's editor with the event filled in (the owner presses save). This is an intent, not the
   * calendar provider: no READ_CALENDAR / WRITE_CALENDAR permission is requested or declared, and nothing is read.
   * Blank strings are left out; an end that is not after the start is left out too (the calendar picks its default).
   */
  fun insertCalendarEvent(
    context: Context,
    title: String,
    startMs: Long,
    endMs: Long,
    location: String,
    description: String,
  ): String {
    if (startMs <= 0L) return "failed"
    val intent = Intent(Intent.ACTION_INSERT)
      .setData(CalendarContract.Events.CONTENT_URI)
      .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    if (endMs > startMs) intent.putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMs)
    if (title.isNotBlank()) intent.putExtra(CalendarContract.Events.TITLE, title)
    if (location.isNotBlank()) intent.putExtra(CalendarContract.Events.EVENT_LOCATION, location)
    if (description.isNotBlank()) intent.putExtra(CalendarContract.Events.DESCRIPTION, description)
    return try {
      context.startActivity(intent)
      "ok"
    } catch (e: android.content.ActivityNotFoundException) {
      "unavailable"
    } catch (e: Exception) {
      "failed"
    }
  }

  // ── speech ───────────────────────────────────────────────────────────────

  private class Utterance(val id: String, val text: String, val language: String)

  private val ttsLock = Any()
  private var tts: TextToSpeech? = null
  private var ttsReady = false
  private val waiting = ArrayList<Utterance>()

  fun speak(context: Context, id: String, text: String, language: String) {
    val u = Utterance(id, text, language)
    synchronized(ttsLock) {
      if (ttsReady) {
        say(u)
        return
      }
      waiting.add(u)
      if (tts != null) return // initialising: the callback below speaks everything waiting
      tts = TextToSpeech(context.applicationContext) { status ->
        val queued: List<Utterance>
        synchronized(ttsLock) {
          queued = ArrayList(waiting)
          waiting.clear()
          if (status == TextToSpeech.SUCCESS) {
            ttsReady = true
            tts?.setOnUtteranceProgressListener(progress)
          } else {
            tts?.shutdown()
            tts = null
          }
        }
        for (q in queued) {
          if (status == TextToSpeech.SUCCESS) synchronized(ttsLock) { say(q) }
          else emit(q.id, "speak", "unavailable", mapOf("error" to "no_tts_engine"))
        }
      }
    }
  }

  /** Call with [ttsLock] held and the engine ready. */
  private fun say(u: Utterance) {
    val engine = tts
    if (engine == null) {
      emit(u.id, "speak", "unavailable", mapOf("error" to "no_tts_engine"))
      return
    }
    val locale = if (u.language.isBlank()) Locale.getDefault() else Locale.forLanguageTag(u.language)
    val set = engine.setLanguage(locale)
    if (set == TextToSpeech.LANG_MISSING_DATA || set == TextToSpeech.LANG_NOT_SUPPORTED) {
      emit(u.id, "speak", "unavailable", mapOf("error" to "language_unavailable"))
      return
    }
    if (engine.speak(u.text, TextToSpeech.QUEUE_ADD, null, u.id) != TextToSpeech.SUCCESS) {
      emit(u.id, "speak", "failed", mapOf("error" to "speak_refused"))
    }
  }

  private val progress = object : UtteranceProgressListener() {
    override fun onStart(utteranceId: String?) {}
    override fun onDone(utteranceId: String?) {
      if (utteranceId != null) emit(utteranceId, "speak", "done")
    }
    @Deprecated("Deprecated in the framework; the two-argument form below is the one called on API 21+")
    override fun onError(utteranceId: String?) {
      if (utteranceId != null) emit(utteranceId, "speak", "failed", mapOf("error" to "tts_error"))
    }
    override fun onError(utteranceId: String?, errorCode: Int) {
      if (utteranceId != null) emit(utteranceId, "speak", "failed", mapOf("error" to "tts_error_$errorCode"))
    }
  }

  // ── location ─────────────────────────────────────────────────────────────

  /** A fix this young is returned as it is instead of waking the radios again. */
  private const val FRESH_MS = 2 * 60_000L

  /**
   * One coarse (network) fix. JS has already asked the owner and requested the runtime permission; without it the
   * answer is `denied`, never an exception. The position is read once, not tracked, not stored, not logged.
   */
  fun location(context: Context, id: String) {
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
      != PackageManager.PERMISSION_GRANTED
    ) {
      emit(id, "location", "denied", mapOf("error" to "permission"))
      return
    }
    val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
    if (lm == null || !lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
      emit(id, "location", "unavailable", mapOf("error" to "location_off"))
      return
    }
    try {
      val last = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER)
      if (last != null && System.currentTimeMillis() - last.time < FRESH_MS) {
        reportFix(id, last)
        return
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        lm.getCurrentLocation(LocationManager.NETWORK_PROVIDER, null, ContextCompat.getMainExecutor(context)) { fix ->
          if (fix != null) reportFix(id, fix)
          else if (last != null) reportFix(id, last)
          else emit(id, "location", "unavailable", mapOf("error" to "no_fix"))
        }
      } else {
        @Suppress("DEPRECATION")
        lm.requestSingleUpdate(LocationManager.NETWORK_PROVIDER, object : LocationListener {
          override fun onLocationChanged(fix: Location) = reportFix(id, fix)
          override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
          override fun onProviderEnabled(provider: String) {}
          override fun onProviderDisabled(provider: String) {}
        }, Looper.getMainLooper())
      }
    } catch (e: SecurityException) {
      emit(id, "location", "denied", mapOf("error" to "permission"))
    } catch (e: Exception) {
      emit(id, "location", "failed", mapOf("error" to "location_error"))
    }
  }

  private fun reportFix(id: String, fix: Location) {
    emit(
      id, "location", "done",
      mapOf(
        "latitude" to fix.latitude,
        "longitude" to fix.longitude,
        "accuracy_m" to if (fix.hasAccuracy()) fix.accuracy.toDouble() else null,
        "at" to fix.time,
      ),
    )
  }

  /** The JS runtime is gone: stop talking and let go of the engine. */
  fun release() {
    onEvent = null
    synchronized(ttsLock) {
      tts?.stop()
      tts?.shutdown()
      tts = null
      ttsReady = false
      waiting.clear()
    }
  }
}
