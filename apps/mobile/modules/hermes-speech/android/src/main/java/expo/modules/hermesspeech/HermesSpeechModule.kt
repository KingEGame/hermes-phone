package expo.modules.hermesspeech

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

/**
 * On-device dictation: wraps Android's SpeechRecognizer (the engine behind the keyboard's mic key).
 * Text never leaves the phone through this app — the speech service the user already has installed
 * does the recognition, and the transcript is treated exactly like typed text.
 */
class HermesSpeechModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null

  /** This runtime's `Module.sendEvent` takes a plain map, not the `Arguments` DSL. */
  private fun emit(event: String, body: Map<String, Any?>) = sendEvent(event, body)

  private fun hasAudioPermission(): Boolean =
    context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED

  private fun errorText(code: Int): String = when (code) {
    SpeechRecognizer.ERROR_AUDIO -> "audio"
    SpeechRecognizer.ERROR_CLIENT -> "client"
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission"
    SpeechRecognizer.ERROR_NETWORK -> "network"
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network-timeout"
    SpeechRecognizer.ERROR_NO_MATCH -> "no-match"
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy"
    SpeechRecognizer.ERROR_SERVER -> "server"
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
    else -> "error-$code"
  }

  private fun best(bundle: Bundle?): String =
    bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()

  private fun destroyRecognizer() {
    val r = recognizer ?: return
    recognizer = null
    try {
      r.cancel()
      r.destroy()
    } catch (_: Throwable) {
      // already gone
    }
  }

  private fun build(): SpeechRecognizer {
    val r = SpeechRecognizer.createSpeechRecognizer(context)
    r.setRecognitionListener(object : RecognitionListener {
      override fun onReadyForSpeech(params: Bundle?) {
        emit("onReady", emptyMap())
      }

      override fun onBeginningOfSpeech() {}

      override fun onRmsChanged(rmsdB: Float) {}

      override fun onBufferReceived(buffer: ByteArray?) {}

      override fun onEndOfSpeech() {}

      override fun onError(error: Int) {
        emit("onError", mapOf("code" to error, "message" to errorText(error)))
        // A quiet room ("no-speech") or slurred phrase ("no-match") ends this utterance only.
        if (error != SpeechRecognizer.ERROR_NO_MATCH && error != SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
          main.post { destroyRecognizer() }
        }
        emit("onEnd", emptyMap())
      }

      override fun onResults(results: Bundle?) {
        val text = best(results)
        if (text.isNotEmpty()) emit("onResult", mapOf("text" to text))
        emit("onEnd", emptyMap())
      }

      override fun onPartialResults(partialResults: Bundle?) {
        val text = best(partialResults)
        if (text.isNotEmpty()) emit("onPartial", mapOf("text" to text))
      }

      override fun onEvent(eventType: Int, params: Bundle?) {}
    })
    return r
  }

  /**
   * The BCP-47 tag for `EXTRA_LANGUAGE`. The setting sends `ru-RU`, `en-US` or null; anything else
   * (a stale value, a locale this engine has never seen) must not reach the recognizer: an unknown
   * tag parses to `und` and recognition then matches nothing, which looks like a broken mic. The
   * phone's own locale is the honest fallback.
   */
  private fun recognizerTag(language: String?): String {
    val requested = language?.trim().orEmpty()
    val fallback = Locale.getDefault().toLanguageTag()
    if (requested.isEmpty()) return fallback
    val parsed = Locale.forLanguageTag(requested)
    return if (parsed.language.isEmpty() || parsed.language == "und") fallback else requested
  }

  /**
   * Start one utterance. `offline` asks the engine to recognise on the phone itself — used by the
   * wake word, where the phrase must not leave the device. It is a preference: the service the user
   * installed decides, which is why the Settings warning says where recognition happens.
   */
  private fun begin(language: String?, offline: Boolean): Boolean {
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      emit("onError", mapOf("code" to -1, "message" to "unavailable"))
      return false
    }
    if (!hasAudioPermission()) {
      emit("onError", mapOf("code" to -2, "message" to "permission"))
      return false
    }
    val tag = recognizerTag(language)
    main.post {
      destroyRecognizer()
      val r = try {
        build()
      } catch (e: Throwable) {
        emit("onError", mapOf("code" to -3, "message" to (e.message ?: "unavailable")))
        return@post
      }
      recognizer = r
      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, tag)
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, offline)
      }
      try {
        r.startListening(intent)
      } catch (e: Throwable) {
        emit("onError", mapOf("code" to -4, "message" to (e.message ?: "client")))
        destroyRecognizer()
        emit("onEnd", emptyMap())
      }
    }
    return true
  }

  override fun definition() = ModuleDefinition {
    Name("HermesSpeech")

    Events("onReady", "onPartial", "onResult", "onError", "onEnd")

    Function("isAvailable") {
      SpeechRecognizer.isRecognitionAvailable(context)
    }

    Function("hasPermission") {
      hasAudioPermission()
    }

    Function("start") { language: String? -> begin(language, offline = false) }

    /**
     * Wake word: the same recognizer with `EXTRA_PREFER_OFFLINE`, so the short phrase is recognised
     * on the phone. The engine in use decides; the Settings warning states that plainly.
     */
    Function("startLocal") { language: String? -> begin(language, offline = true) }

    /** Android 12+ ships on-device recognition; older phones may still route through the network. */
    Function("isOnDeviceAvailable") {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    }

    /** Stop accepting audio and deliver the last partial as a final result ("done speaking"). */
    Function("stop") {
      main.post {
        try {
          recognizer?.stopListening()
        } catch (_: Throwable) {
          destroyRecognizer()
        }
      }
    }

    /** Abandon the utterance: nothing is delivered. */
    Function("cancel") {
      main.post { destroyRecognizer() }
    }

    OnDestroy {
      main.post { destroyRecognizer() }
    }
  }
}
