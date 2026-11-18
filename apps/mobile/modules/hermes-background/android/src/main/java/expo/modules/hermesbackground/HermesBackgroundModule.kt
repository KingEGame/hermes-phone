package expo.modules.hermesbackground

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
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
  private var nextSocketId = 1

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
    }

    Function("isRunning") {
      HermesBridgeService.running
    }

    Function("openSocket") { url: String ->
      val http = clientForSocket()
      val id = synchronized(nextSocketId) { nextSocketId++ }
      val ws = http.newWebSocket(Request.Builder().url(url).build(), object : okhttp3.WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
          sendEvent("onSocketOpen", expo.modules.kotlin.arguments.Arguments {
            Int("id", id)
          })
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          sendEvent("onSocketMessage", expo.modules.kotlin.arguments.Arguments {
            Int("id", id)
            String("text", text)
          })
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(id)
          sendEvent("onSocketClose", expo.modules.kotlin.arguments.Arguments {
            Int("id", id)
            Int("code", code)
            String("reason", reason)
          })
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: okhttp3.Response?) {
          sockets.remove(id)
          sendEvent("onSocketClose", expo.modules.kotlin.arguments.Arguments {
            Int("id", id)
            Int("code", 1006)
            String("reason", t.message ?: "socket failure")
          })
        }
      })
      sockets[id] = ws
      id
    }

    Function("sendSocket") { id: Int, text: String ->
      val ws = sockets[id] ?: throw Exceptions.NotFound("no bridge socket with id $id")
      ws.send(text)
    }

    Function("closeSocket") { id: Int ->
      sockets.remove(id)?.close(1000, "closed from app")
    }

    Events("onSocketOpen")
    Events("onSocketMessage")
    Events("onSocketClose")
  }
}
