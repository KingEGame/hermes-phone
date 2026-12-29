package expo.modules.hermesbackground

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * Keeps one WebSocket to the Hermes phone bridge while the app is closed and posts a notification when a
 * phone session finishes a turn ("Hermes replied"). The body carries the reply's first line only when
 * the user turned previews on in Settings and the app is not locked while the phone is locked
 * (`BridgePrefs.privacy` + `NotificationText`). Foreground service of type remoteMessaging: Android
 * keeps it alive and lets it use the network in Doze; the ongoing notification is the price (low
 * importance, silent).
 */
class HermesBridgeService : Service() {
  companion object {
    private const val TAG = "HermesBackground"
    private const val CH_STATUS = "hermes_connection"
    private const val CH_REPLY = "hermes_replies"
    private const val ONGOING_ID = 7301

    @Volatile var appInForeground = false
    @Volatile var running = false

    fun start(ctx: Context) {
      ContextCompat.startForegroundService(ctx, Intent(ctx, HermesBridgeService::class.java))
    }

    fun stop(ctx: Context) {
      ctx.stopService(Intent(ctx, HermesBridgeService::class.java))
    }

    /** Notification id for a session's reply card (stable: a newer reply replaces the older one). */
    fun replyId(sessionId: String): Int = sessionId.hashCode()

    /**
     * The app is on screen: every reply card has been read in the chat itself, so they are
     * dismissed here instead of piling up in the shade as unanswered duplicates.
     */
    fun dismissReplies(ctx: Context) {
      try {
        val nm = NotificationManagerCompat.from(ctx)
        for (active in nm.activeNotifications) {
          if (active.id == ONGOING_ID) continue
          val channel = if (Build.VERSION.SDK_INT >= 26) active.notification.channelId else null
          if (channel == null || channel == CH_REPLY) nm.cancel(active.id)
        }
      } catch (e: Exception) {
        Log.w(TAG, "dismiss replies: ${e.message}")
      }
    }

    /**
     * A tap on «Стоп»/«Ответить» that never reached the PC: the card is gone (the user consumed its
     * action), so the failure needs its own short note — otherwise the answer would vanish silently.
     */
    fun notifyUndelivered(ctx: Context, sessionId: String, text: String) {
      val message = if (text.trim() == "/stop") ctx.getString(R.string.hermes_not_sent_stop)
      else ctx.getString(R.string.hermes_not_sent_reply)
      notifyNote(ctx, sessionId, message, NotificationCompat.CATEGORY_ERROR)
    }

    /**
     * «Ответить» while the phone is locked and "unlock to send" is on: no biometric prompt can be
     * shown from a broadcast receiver, so nothing is sent and the card says why. Privacy setting
     * that cannot be satisfied by asking must not silently ignore itself.
     */
    fun notifyLocked(ctx: Context, sessionId: String) {
      notifyNote(ctx, sessionId, ctx.getString(R.string.hermes_not_sent_locked), NotificationCompat.CATEGORY_MESSAGE)
    }

    /** Short fixed-text note (never a reply's words) that opens the same chat. */
    private fun notifyNote(ctx: Context, sessionId: String, message: String, category: String) {
      if (Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.POST_NOTIFICATIONS) !=
        android.content.pm.PackageManager.PERMISSION_GRANTED) return
      val pc = BridgePrefs.load(ctx)?.pcName ?: "Hermes"
      val n = NotificationCompat.Builder(ctx, CH_REPLY)
        .setSmallIcon(R.drawable.ic_hermes_notification)
        .setContentTitle(pc)
        .setContentText(message)
        .setCategory(category)
        .setPriority(NotificationCompat.PRIORITY_DEFAULT)
        .setAutoCancel(true)
        .setContentIntent(openChatIntent(ctx, sessionId))
        .build()
      try {
        NotificationManagerCompat.from(ctx).notify(replyId(sessionId), n)
      } catch (e: SecurityException) {
        Log.w(TAG, "notify note: ${e.message}")
      }
    }

    /** «Открыть чат» / tapping the card: the same deep link the app already understands. */
    fun openChatIntent(ctx: Context, sessionId: String): PendingIntent {
      val open = Intent(Intent.ACTION_VIEW, Uri.parse("hermes-phone://session/" + Uri.encode(sessionId)))
        .setPackage(ctx.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      return PendingIntent.getActivity(ctx, replyId(sessionId), open,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
  }

  private val main = Handler(Looper.getMainLooper())
  private var httpClient: OkHttpClient? = null
  private var ws: WebSocket? = null
  private var config: BridgePrefs.Config? = null
  private var urlIndex = 0
  private var failures = 0
  private var generation = 0
  private var stopped = false
  private val notified = HashMap<String, Long>()   // sessionId -> last message id already notified
  private var netCallback: ConnectivityManager.NetworkCallback? = null

  // Home-screen widget (`modules/hermes-widget`): the same socket that feeds notifications also
  // feeds the tile, so the count is live while the app is closed. Nothing is imported across the
  // two modules — the picture leaves through WidgetContract.ACTION_STATE.
  private val workingSessions = HashSet<String>()
  private var widgetConnected = false
  private var widgetKnown = false
  private var widgetLastAt = 0L
  private var widgetReceiver: BroadcastReceiver? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = true
    // Restored bookkeeping: after a restart the socket replays the latest session.updated, and a
    // reply that was already announced must not buzz again.
    notified.putAll(BridgePrefs.loadNotified(this))
    createChannels()
    goForeground(getString(R.string.hermes_bg_connecting))
    registerNetwork()
    registerWidgetRefresh()
    // Nothing is connected yet: the tile says so instead of showing the last picture forever.
    pushWidget()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val cfg = BridgePrefs.load(this)
    if (cfg == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    val changed = cfg != config
    config = cfg
    if (changed || ws == null) {
      urlIndex = 0
      failures = 0
      // A different PC (or its token/addresses): notification bookkeeping of the old hub is meaningless.
      if (changed) {
        notified.clear()
        BridgePrefs.saveNotified(this, notified)
      }
      connect()
    }
    return START_STICKY
  }

  override fun onDestroy() {
    stopped = true
    running = false
    generation++
    main.removeCallbacksAndMessages(null)
    ws?.close(1000, "service stopped")
    ws = null
    netCallback?.let {
      try {
        (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it)
      } catch (_: Exception) {}
    }
    widgetReceiver?.let {
      try {
        unregisterReceiver(it)
      } catch (_: Exception) {}
    }
    widgetReceiver = null
    // No socket any more: the tile must not keep claiming it is live.
    widgetConnected = false
    widgetKnown = false
    pushWidget()
    super.onDestroy()
  }

  // connection -------------------------------------------------------------------------------------
  // T16+: trust is anchored on the bridge's root CA (res/raw/bridge_root_ca.pem), shared with the
  // foreground socket via TrustedTls. The PC re-issues the leaf when its addresses change, so a
  // pinned leaf fingerprint would break every time the PC roams to a new Wi-Fi/Tailscale IP.
  private fun clientFor(): OkHttpClient = TrustedTls.client(this)

  private fun connect() {
    val cfg = config ?: return
    if (stopped) return
    ws?.cancel()
    val gen = ++generation
    val http = httpClient ?: clientFor().also { httpClient = it }
    val base = cfg.urls[urlIndex % cfg.urls.size].trimEnd('/')
    // T16: token sent in client.hello frame, not in URL
    val wsUrl = base.replaceFirst("http://", "ws://").replaceFirst("https://", "wss://") + "/v1/ws"
    ws = http.newWebSocket(Request.Builder().url(wsUrl).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        main.post {
          if (gen != generation) return@post
          failures = 0
          // T16: send token in client.hello
          val hello = JSONObject().apply {
            put("type", "client.hello")
            put("sessions", JSONObject.NULL)
            put("token", cfg.token)
          }
          webSocket.send(hello.toString())
          updateOngoing(getString(R.string.hermes_bg_connected, cfg.pcName))
          // The tile is live again, but the count is unknown until the snapshot lands.
          widgetConnected = true
          widgetKnown = false
          pushWidget()
        }
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        main.post { if (gen == generation) handle(text) }
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        main.post { if (gen == generation) retry() }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        main.post {
          if (gen != generation) return@post
          if (response?.code == 401) {   // revoked on the PC: stop for good, the app shows "pair again"
            Log.i(TAG, "token revoked; stopping")
            BridgePrefs.clear(this@HermesBridgeService)
            stopSelf()
            return@post
          }
          retry()
        }
      }
    })
  }

  /** Walk through every known address (Wi-Fi, Tailscale…) quickly, then back off up to a minute. */
  private fun retry() {
    if (stopped) return
    val cfg = config ?: return
    ws = null
    // The socket is down: a count from it would be a guess, so the tile stops claiming one.
    widgetConnected = false
    widgetKnown = false
    pushWidget()
    urlIndex++
    val roundDone = urlIndex % cfg.urls.size == 0
    if (roundDone) failures++
    val delay = if (!roundDone) 300L else minOf(60_000L, 1_000L shl minOf(failures, 6))
    updateOngoing(getString(R.string.hermes_bg_waiting, cfg.pcName))
    main.postDelayed({ connect() }, delay)
  }

  private fun registerNetwork() {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        // New network (home Wi-Fi ↔ mobile + Tailscale): reconnect right away from the best address.
        main.post {
          if (stopped) return@post
          main.removeCallbacksAndMessages(null)
          urlIndex = 0
          failures = 0
          connect()
        }
      }
    }
    try {
      cm.registerDefaultNetworkCallback(cb)
      netCallback = cb
    } catch (e: Exception) {
      Log.w(TAG, "network callback: ${e.message}")
    }
  }

  // events -----------------------------------------------------------------------------------------
  private fun handle(text: String) {
    val ev = try { JSONObject(text) } catch (_: Exception) { return }
    when (ev.optString("type")) {
      "status.snapshot" -> handleStatusSnapshot(ev)
      "session.updated" -> handleSessionUpdated(ev)
      "presence.updated" -> handlePresenceUpdated(ev)
    }
  }

  /**
   * The PC's own answer to "what is running right now": sent once per connection, before anything
   * else, so the widget's count never has to be assembled from individual turns.
   */
  private fun handleStatusSnapshot(ev: JSONObject) {
    val list = ev.optJSONArray("working") ?: JSONArray()
    workingSessions.clear()
    for (i in 0 until list.length()) {
      val sid = list.optString(i)
      if (sid.isNotEmpty()) workingSessions.add(sid)
    }
    widgetKnown = true
    pushWidget()
  }

  private fun handleSessionUpdated(ev: JSONObject) {
    // Widget bookkeeping first: a turn starting or ending is the widget's whole point, and a reply
    // that must not buzz (PC-side session, previews off) still changes the count and the activity.
    val sid = ev.optString("sessionId")
    when (ev.optString("status")) {
      "working" -> if (sid.isNotEmpty()) workingSessions.add(sid)
      "idle" -> workingSessions.remove(sid)
    }
    widgetLastAt = System.currentTimeMillis()
    pushWidget()
    maybeNotifyReply(ev)
  }

  private fun maybeNotifyReply(ev: JSONObject) {
    val msg = ev.optJSONObject("lastMessage") ?: return
    if (msg.optString("role") != "assistant") return
    val content = msg.optString("content").trim()
    if (content.isEmpty()) return
    // Phone sessions only (started or continued from the phone) — PC work must not buzz the phone.
    val source = ev.optString("source", "")
    if (source.isNotEmpty() && source != "phone") return
    val sid = ev.optString("sessionId")
    val mid = msg.optLong("id", 0)
    if (notified[sid] == mid) return
    notified[sid] = mid
    BridgePrefs.saveNotified(this, notified)
    if (appInForeground) return
    val title = ev.optString("title").takeIf { it.isNotBlank() && it != "null" } ?: (config?.pcName ?: "Hermes")
    notifyReply(sid, title, content)
  }

  // widget -----------------------------------------------------------------------------------------
  /**
   * «Обновить» on the tile: the widget's own broadcast reaches this dynamic receiver too, so a tap
   * asks the PC for a fresh picture (a new `status.snapshot`) instead of redrawing an old one.
   */
  private fun registerWidgetRefresh() {
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        if (intent?.action != WidgetContract.ACTION_REFRESH) return
        main.post {
          if (stopped) return@post
          urlIndex = 0
          failures = 0
          connect()
        }
      }
    }
    try {
      if (Build.VERSION.SDK_INT >= 33) {
        registerReceiver(receiver, IntentFilter(WidgetContract.ACTION_REFRESH), Context.RECEIVER_NOT_EXPORTED)
      } else {
        registerReceiver(receiver, IntentFilter(WidgetContract.ACTION_REFRESH))
      }
      widgetReceiver = receiver
    } catch (e: Exception) {
      Log.w(TAG, "widget receiver: ${e.message}")
    }
  }

  /** Ship the picture to the widget module; it stores it and redraws every launcher tile. */
  private fun pushWidget() {
    val intent = Intent(WidgetContract.ACTION_STATE)
      .setPackage(packageName)
      .putExtra(WidgetContract.EXTRA_WORKING, workingSessions.size)
      .putExtra(WidgetContract.EXTRA_LAST_AT, widgetLastAt)
      .putExtra(WidgetContract.EXTRA_CONNECTED, widgetConnected)
      .putExtra(WidgetContract.EXTRA_KNOWN, widgetKnown)
      .putExtra(WidgetContract.EXTRA_PC, config?.pcName ?: "")
    try {
      sendBroadcast(intent)
    } catch (e: Exception) {
      Log.w(TAG, "widget push: ${e.message}")
    }
  }

  private fun handlePresenceUpdated(ev: JSONObject) {
    val state = ev.optString("state", "")
    val block = ev.optString("current_block", "")
    val label = when (state) {
      "on_task" -> "\u25CF On task"
      "off_task" -> "\u25CF Off task"
      "waiting_approval" -> "\u25CF Needs approval"
      "idle" -> "\u25CF Idle"
      else -> "Mate"
    }
    val note = if (block.isNotEmpty()) "$label \u2014 $block" else label
    updateOngoing(note)
  }

  private fun notifyReply(sessionId: String, title: String, content: String) {
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) !=
      android.content.pm.PackageManager.PERMISSION_GRANTED) return
    val id = replyId(sessionId)
    val open = openChatIntent(this, sessionId)
    // What this card may show: the user's preview switch, minus the case "the app is locked and the
    // phone is locked" — a reply readable over a shoulder on a locked screen is not worth it.
    val privacy = BridgePrefs.privacy(this)
    val locked = privacy.lockOn && isDeviceLocked()
    val body = NotificationText.replyPreview(content, privacy.notifyPreview, locked)
    val showText = body != NotificationText.PLACEHOLDER
    // The session title can quote the message, so it travels only with a visible preview.
    val shownTitle = if (showText) title else (config?.pcName ?: "Hermes")
    val builder = NotificationCompat.Builder(this, CH_REPLY)
      .setSmallIcon(R.drawable.ic_hermes_notification)
      .setContentTitle(shownTitle)
      .setContentText(body)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
      .setContentIntent(open)
      // One card per session: a newer reply replaces the older one instead of stacking in the
      // shade, but still alerts — it is a new message.
      .setOnlyAlertOnce(false)
      // Nothing of a locked app's notification is readable on the lock screen: the system falls back
      // to the icon + app name there and shows the body only after the owner unlocks.
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    if (showText) builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
    builder
      // Open the chat · answer without leaving the shade · stop the turn from here.
      .addAction(NotificationCompat.Action(R.drawable.ic_hermes_notification,
        getString(R.string.hermes_action_open), open))
      .addAction(replyAction(sessionId, id))
      .addAction(NotificationCompat.Action(R.drawable.ic_hermes_stop,
        getString(R.string.hermes_action_stop),
        NotificationActionReceiver.pendingStop(this, sessionId, id)))
    val n = builder.build()
    try {
      NotificationManagerCompat.from(this).notify(id, n)
    } catch (e: SecurityException) {
      Log.w(TAG, "notify: ${e.message}")
    }
  }

  /** Is the device behind its lock screen right now (KeyguardManager, no permission needed)? */
  private fun isDeviceLocked(): Boolean {
    return try {
      val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      km?.isDeviceLocked == true
    } catch (e: Exception) {
      Log.w(TAG, "keyguard: ${e.message}")
      false
    }
  }

  /** Inline text reply (RemoteInput) — the answer is posted as the next message in that session. */
  private fun replyAction(sessionId: String, notificationId: Int): NotificationCompat.Action {
    val input = RemoteInput.Builder(NotificationActionReceiver.REPLY_KEY)
      .setLabel(getString(R.string.hermes_action_reply_hint))
      .build()
    return NotificationCompat.Action.Builder(
      R.drawable.ic_hermes_reply,
      getString(R.string.hermes_action_reply),
      NotificationActionReceiver.pendingReply(this, sessionId, notificationId),
    ).addRemoteInput(input).setAllowGeneratedReplies(true).build()
  }

  // notifications ----------------------------------------------------------------------------------
  private fun createChannels() {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(NotificationChannel(CH_STATUS, getString(R.string.hermes_bg_channel_status),
      NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) })
    nm.createNotificationChannel(NotificationChannel(CH_REPLY, getString(R.string.hermes_bg_channel_replies),
      NotificationManager.IMPORTANCE_HIGH))
  }

  private fun ongoing(text: String): Notification {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val pi = launch?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CH_STATUS)
      .setSmallIcon(R.drawable.ic_hermes_notification)
      .setContentTitle("Hermes Phone")
      .setContentText(text)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setContentIntent(pi)
      .build()
  }

  private fun goForeground(text: String) {
    val n = ongoing(text)
    if (Build.VERSION.SDK_INT >= 34) {
      startForeground(ONGOING_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
    } else {
      startForeground(ONGOING_ID, n)
    }
  }

  private fun updateOngoing(text: String) {
    try {
      NotificationManagerCompat.from(this).notify(ONGOING_ID, ongoing(text))
    } catch (_: SecurityException) {}
  }
}
