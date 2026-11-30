package expo.modules.hermesbackground

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import java.util.concurrent.ConcurrentHashMap

class HermesBackgroundModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  /**
   * Foreground WebSockets (T16+): RN's platform WebSocket ignores the app's
   * network-security-config on Android, so the bridge socket runs on an OkHttp
   * client that verifies the server chain against the bundled bridge root CA
   * (TrustedTls). JS keeps the socket id and receives frames as events.
   */
  private val sockets = ConcurrentHashMap<Int, WebSocket>()
  private val nextSocketId = java.util.concurrent.atomic.AtomicInteger(1)

  /** This runtime's `Module.sendEvent` takes a plain map, not the `Arguments` DSL. */
  private fun emit(event: String, body: Map<String, Any?>) = sendEvent(event, body)

  @Volatile private var socketClient: OkHttpClient? = null
  private fun clientForSocket(): OkHttpClient =
    socketClient ?: synchronized(this) {
      socketClient ?: TrustedTls.client(context).also { socketClient = it }
    }

  override fun definition() = ModuleDefinition {
    Name("HermesBackground")

    Function("configure") { urls: List<String>, token: String, pcName: String, certFingerprint: String ->
      BridgePrefs.save(context, urls, token, pcName, certFingerprint)
      HermesBridgeService.start(context)
    }

    Function("stop") {
      BridgePrefs.clear(context)
      HermesBridgeService.stop(context)
    }

    Function("setForeground") { foreground: Boolean ->
      HermesBridgeService.appInForeground = foreground
      // The user is in the app: every reply card was just read in the chat, so it is cleared here
      // rather than staying in the shade as an unanswered duplicate with dead actions.
      if (foreground) HermesBridgeService.dismissReplies(context)
    }

    /**
     * Privacy flags for the notification the service builds on its own: preview on/off and which
     * app locks are on (the service checks the device's own lock state). Turning previews off must
     * also clear cards that still carry the reply's text.
     */
    Function("setPrivacy") { notifyPreview: Boolean, lockOpen: Boolean, lockSend: Boolean ->
      val before = BridgePrefs.privacy(context)
      BridgePrefs.savePrivacy(context, notifyPreview, lockOpen, lockSend)
      if (before.notifyPreview && (!notifyPreview || lockOpen || lockSend)) {
        HermesBridgeService.dismissReplies(context)
      }
    }

    Function("isRunning") {
      HermesBridgeService.running
    }

    Function("openSocket") { url: String ->
      val http = clientForSocket()
      val id = nextSocketId.getAndIncrement()
      // MP-N16: `tts.*` frames are played natively and never reach JS. This is the speaker's way back (`tts.state`).
      var speakerUplink: NodeAudio.Uplink? = null
      val ws = http.newWebSocket(Request.Builder().url(url).build(), object : okhttp3.WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
          emit("onSocketOpen", mapOf("id" to id))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          // Key order is not a contract (the gateway today writes `"type"` first, its canonical JSON sorts keys): search for it, never prefix-match.
          if (SpeakerFrames.looksLikeTts(text)) {
            val up = speakerUplink ?: object : NodeAudio.Uplink {
              override fun send(text: String): Boolean = webSocket.send(text)
              override fun queuedBytes(): Long = webSocket.queueSize()
            }.also { speakerUplink = it }
            val kind = NodeSpeaker.onFrame(context, id, up, text)
            // The channel's `touch()` and its 120 s / 65 s rules must still see these frames: one light event, not the
            // frame — every control frame, and at most four a second for the back-to-back chunks.
            if (kind != null && (kind != "chunk" || System.currentTimeMillis() - lastNodeFrameAt.get() >= NODE_FRAME_MIN_MS)) {
              lastNodeFrameAt.set(System.currentTimeMillis())
              emit("onNodeFrame", mapOf("id" to id))
            }
            return
          }
          emit("onSocketMessage", mapOf("id" to id, "text" to text))
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(id)
          NodeAudio.onSocketClosed(id) // the microphone's uplink dies with its socket (nothing is replayed)
          NodeSpeaker.onSocketClosed(id) // and so does the speaker: nobody can be told what it plays any more
          emit("onSocketClose", mapOf<String, Any?>(
            "id" to id,
            "code" to code,
            "reason" to reason,
          ))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: okhttp3.Response?) {
          sockets.remove(id)
          NodeAudio.onSocketClosed(id)
          NodeSpeaker.onSocketClosed(id)
          emit("onSocketClose", mapOf<String, Any?>(
            "id" to id,
            "code" to 1006,
            "reason" to (t.message ?: "socket failure"),
          ))
        }
      })
      sockets[id] = ws
      id
    }

    Function("sendSocket") { id: Int, text: String ->
      val ws = sockets[id] ?: throw Exceptions.IllegalArgument("no bridge socket with id $id")
      ws.send(text)
    }

    Function("closeSocket") { id: Int ->
      sockets.remove(id)?.close(1000, "closed from app")
      NodeAudio.onSocketClosed(id)
      NodeSpeaker.onSocketClosed(id)
    }

    // Mate node microphone (MP-N15). JS decides WHEN (visible desk activity, consent, quiet hours, yield) and calls
    // these; the audio itself never passes through JS — NodeAudio sends the `audio.*` frames on the node socket.
    // `nodeAudioStart` returns "ok" or "blocked:<reason>"; the capture outcome arrives as an `onNodeAudio` event.
    Function("nodeAudioStart") { socketId: Int, config: Map<String, Any?> ->
      val ws = sockets[socketId] ?: return@Function "blocked:no_socket"
      NodeAudio.start(
        context,
        socketId,
        object : NodeAudio.Uplink {
          override fun send(text: String): Boolean = ws.send(text)
          override fun queuedBytes(): Long = ws.queueSize()
        },
        AudioConfig.fromMap(config),
      )
    }

    Function("nodeAudioStop") { state: String, reason: String ->
      NodeAudio.stop(if (state == "paused" || state == "yielded") state else "stopped", reason)
    }

    Function("nodeAudioConfig") { config: Map<String, Any?> ->
      NodeAudio.updateConfig(AudioConfig.fromMap(config))
    }

    Function("nodeAudioSetSpeaking") { on: Boolean ->
      NodeAudio.setSpeaking(on)
    }

    Function("nodeAudioState") {
      NodeAudio.state
    }

    // Mate node speaker (MP-N16). The `tts.*` frames never reach JS: the module hands them to NodeSpeaker on the socket's
    // own thread. JS only sets the volume / duck depth (the same `node.config.audio` group) and listens to `onNodeTts`.
    Function("nodeSpeakerConfig") { config: Map<String, Any?> ->
      NodeSpeaker.setConfig(AudioConfig.fromMap(config))
    }

    Function("nodeSpeakerStop") { reason: String ->
      NodeSpeaker.stop(reason)
    }

    // The face's listening meter (§6.3): the level of the last ~30 ms of the node microphone, dBFS; -120 when it is not listening.
    Function("nodeAudioLevel") {
      NodeAudio.levelNowDb()
    }

    // Mate node presence camera (MP-N17). JS decides WHEN (visible desk activity, consent, quiet hours, heat, period) and
    // calls these; a burst answers with labels and numbers only (`onNodePresence`), never an image.
    // `nodePresenceStart` returns "ok" or "blocked:<reason>"; `nodePresenceBurst` returns "ok", "busy" or "blocked:<reason>".
    Function("nodePresenceStart") {
      NodePresence.start(context)
    }

    Function("nodePresenceStop") { reason: String ->
      NodePresence.stop(reason)
    }

    Function("nodePresenceBurst") { id: Int, request: Map<String, Any?> ->
      NodePresence.burst(context, id, BurstRequest.fromMap(request))
    }

    Function("nodePresenceState") {
      NodePresence.state
    }

    // Mate node (Phase 1): read-only device state, cards with answer buttons. The channel is JS.
    Function("nodeStatus") {
      NodeBridge.status(context)
    }

    Function("nodeStartReason") {
      NodeBridge.takeStartReason(context)
    }

    Function("nodeNotify") { key: String, title: String, text: String, options: List<String>, urgent: Boolean, expiresInMs: Double ->
      NodeBridge.notify(context, key, title, text, options, urgent, expiresInMs.toLong())
    }

    Function("nodeNotifyCancel") { key: String ->
      NodeBridge.cancel(context, key)
    }

    Function("takeNodeAnswers") {
      NodeBridge.takeAnswers(context)
    }

    // Desk mode (MP-N5): the window brightness (0..1, or any negative value for the system's own) and the
    // immersive state (system bars hidden; they come back on a swipe). Only ever called from the desk screen.
    // Layout is left alone: the app is already drawn edge to edge, so decorFitsSystemWindows is not touched.
    Function("setDesk") { immersive: Boolean, brightness: Double ->
      val activity = appContext.currentActivity ?: return@Function
      activity.runOnUiThread {
        val window = activity.window
        val attrs = window.attributes
        attrs.screenBrightness =
          if (brightness < 0) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
          else brightness.toFloat().coerceIn(0f, 1f)
        window.attributes = attrs
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (immersive) {
          controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
          controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
          controller.show(WindowInsetsCompat.Type.systemBars())
        }
      }
    }

    // The agent's phone tools (MATE-A3): what only native code can do. Results come back as `onPhoneTool` events.
    Function("phoneTimer") { seconds: Int, label: String ->
      PhoneTools.setTimer(context, seconds, label)
    }

    Function("phoneSpeak") { id: String, text: String, language: String ->
      PhoneTools.speak(context, id, text, language)
    }

    Function("phoneLocation") { id: String ->
      PhoneTools.location(context, id)
    }

    // MATE-A4 intents: an alarm (system clock, no UI) and the calendar's editor (no calendar permission). JS decides whether.
    Function("phoneAlarm") { hour: Int, minute: Int, label: String ->
      PhoneTools.setAlarm(context, hour, minute, label)
    }

    Function("phoneCalendarEvent") { title: String, startMs: Double, endMs: Double, location: String, description: String ->
      PhoneTools.insertCalendarEvent(context, title, startMs.toLong(), endMs.toLong(), location, description)
    }

    // MATE-A4 sensors. JS decides WHEN (consent, visible activity, quiet hours, pause); native samples and windows.
    // `nodeSensorsStart` returns "ok" or "blocked:<reason>"; the numbers arrive as `onNodeSensor` events, one per second.
    Function("nodeSensorsStart") { kinds: List<String> ->
      NodeSensors.start(context, kinds)
    }

    Function("nodeSensorsStop") {
      NodeSensors.stop()
    }

    // Other apps' notifications: keys and app labels only (see NodeNotifications). Access is granted on Android's own page.
    Function("nodeNotifAccess") {
      NodeNotifications.access(context)
    }

    Function("nodeNotifOpenSettings") {
      NodeNotifications.openSettings(context)
    }

    Function("nodeNotifSetActive") { on: Boolean ->
      NodeNotifications.setActive(context, on)
    }

    // Usage stats: three numbers for a window, no app names.
    Function("nodeUsageAccess") {
      NodeUsage.access(context)
    }

    Function("nodeUsageOpenSettings") {
      NodeUsage.openSettings(context)
    }

    Function("nodeUsageQuery") { windowMin: Double ->
      NodeUsage.query(context, windowMin)
    }

    OnCreate {
      PhoneTools.onEvent = { emit("onPhoneTool", it) }
      NodeBridge.answerListener = { emit("onNodeAnswer", mapOf<String, Any?>()) }
      NodeAudio.onEvent = { emit("onNodeAudio", it) }
      NodePresence.onEvent = { emit("onNodePresence", it) }
      NodeSpeaker.onEvent = { emit("onNodeTts", it) }
      NodeSensors.onEvent = { emit("onNodeSensor", it) }
      NodeNotifications.onEvent = { emit("onNodeNotif", it) }
    }

    OnDestroy {
      PhoneTools.release()
      NodeBridge.answerListener = null
      // A reloaded or destroyed JS runtime cannot supervise the microphone any more: it is released (fail closed).
      NodeAudio.onEvent = null
      // ... and so is the camera (fail closed).
      NodePresence.onEvent = null
      NodePresence.stop("module_destroyed")
      NodeAudio.stop("stopped", "module_destroyed")
      NodeSpeaker.onEvent = null
      NodeSpeaker.stop("module_destroyed")
      // ... and the accelerometer / light listeners and the notification stream (fail closed).
      NodeSensors.onEvent = null
      NodeSensors.stop()
      NodeNotifications.release()
    }

    // Single Events(...) call: repeated calls overwrite eventsDefinition (last one wins),
    // and sendEvent() rejects any name not in the final list ("Unsupported event").
    Events("onSocketOpen", "onSocketMessage", "onSocketClose", "onNodeAnswer", "onNodeAudio", "onNodeTts", "onNodeFrame", "onNodePresence", "onPhoneTool", "onNodeSensor", "onNodeNotif")
  }

  private val lastNodeFrameAt = java.util.concurrent.atomic.AtomicLong(0)

  private companion object {
    /** The chunks of one sentence arrive back to back; the channel needs to hear about them, not about each. */
    const val NODE_FRAME_MIN_MS = 250L
  }
}
