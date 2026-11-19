package expo.modules.hermeswidget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import android.widget.RemoteViews

/**
 * «Hermes» on the home screen: how many sessions the PC is running right now, when it last did
 * something, and the two actions worth a tap from a launcher — «Новый чат» and «Диктовка», the same
 * `hermes-phone://quick/…` links the launcher shortcuts already fire. The tile itself opens the app.
 *
 * The picture comes from whoever holds a live bridge socket: the background service while the app
 * is closed (a package-targeted broadcast, see the contract below) and the app itself while it is
 * open. A tap on «Обновить» (or the launcher's periodic refresh) re-renders the stored state, and
 * the service treats the same broadcast as "reconnect and get me a fresh snapshot", so a tile is
 * never a screenshot of an hour ago.
 */
class HermesWidgetProvider : AppWidgetProvider() {
  companion object {
    private const val TAG = "HermesWidget"

    /**
     * The contract with `modules/hermes-background` (its `WidgetContract`). The two live in
     * separate Gradle modules and nothing is imported across them, so the literals are duplicated
     * on purpose — `src/widget/status.test.ts` pins the two copies to each other.
     */
    const val ACTION_STATE = "expo.modules.hermeswidget.STATE"
    const val ACTION_REFRESH = "expo.modules.hermeswidget.REFRESH"
    const val EXTRA_WORKING = "working"
    const val EXTRA_LAST_AT = "lastAt"
    const val EXTRA_CONNECTED = "connected"
    const val EXTRA_KNOWN = "known"
    const val EXTRA_PC = "pcName"

    /** `hermes-phone://quick/new-chat` — mirrored by `quickUrl()` in src/navigation/quick.ts. */
    private const val DEEP_LINK_NEW_CHAT = "hermes-phone://quick/new-chat"

    /** `hermes-phone://quick/dictate`. */
    private const val DEEP_LINK_DICTATE = "hermes-phone://quick/dictate"

    private fun provider(ctx: Context) = ComponentName(ctx, HermesWidgetProvider::class.java)

    /** Redraw every instance from the stored state. */
    fun updateAll(ctx: Context) {
      try {
        val mgr = AppWidgetManager.getInstance(ctx)
        val ids = mgr.getAppWidgetIds(provider(ctx))
        if (ids.isEmpty()) return
        val views = buildViews(ctx)
        for (id in ids) mgr.updateAppWidget(id, views)
      } catch (e: Exception) {
        Log.w(TAG, "update: ${e.message}")
      }
    }

    /** Is an instance on a launcher right now (Settings offers to add one otherwise)? */
    fun installed(ctx: Context): Boolean =
      try {
        AppWidgetManager.getInstance(ctx).getAppWidgetIds(provider(ctx)).isNotEmpty()
      } catch (e: Exception) {
        false
      }

    /** Ask the launcher to pin a new instance; false when it cannot (old OS, unsupported launcher). */
    fun requestPin(ctx: Context): Boolean {
      if (Build.VERSION.SDK_INT < 26) return false
      return try {
        val mgr = AppWidgetManager.getInstance(ctx)
        mgr.isRequestPinAppWidgetSupported && mgr.requestPinAppWidget(provider(ctx), null, null)
      } catch (e: Exception) {
        Log.w(TAG, "pin: ${e.message}")
        false
      }
    }

    private fun buildViews(ctx: Context): RemoteViews {
      val st = WidgetStore.load(ctx)
      val lines = WidgetText.lines(ctx, st, System.currentTimeMillis())
      val v = RemoteViews(ctx.packageName, R.layout.hermes_widget)
      v.setTextViewText(
        R.id.widget_pc,
        st.pcName.ifBlank { ctx.getString(R.string.hermes_widget_title) },
      )
      v.setTextViewText(R.id.widget_status, lines.title)
      v.setTextViewText(R.id.widget_activity, lines.subtitle)
      // Tap the tile → the app; tap a button → the same deep link the shortcut fires.
      v.setOnClickPendingIntent(R.id.widget_root, openApp(ctx))
      v.setOnClickPendingIntent(R.id.widget_action_new, deepLink(ctx, DEEP_LINK_NEW_CHAT, 11))
      v.setOnClickPendingIntent(R.id.widget_action_dictate, deepLink(ctx, DEEP_LINK_DICTATE, 12))
      v.setOnClickPendingIntent(R.id.widget_action_refresh, refresh(ctx))
      return v
    }

    private fun openApp(ctx: Context): PendingIntent {
      // A launcher intent normally exists; the bare scheme is the fallback (opens Home, creates
      // nothing) — the tile must never start a chat or a dictation on its own.
      val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
        ?: Intent(Intent.ACTION_VIEW, Uri.parse("hermes-phone://")).setPackage(ctx.packageName)
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      return PendingIntent.getActivity(
        ctx, 10, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    private fun deepLink(ctx: Context, url: String, requestCode: Int): PendingIntent {
      val open = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        .setPackage(ctx.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      return PendingIntent.getActivity(
        ctx, requestCode, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    /**
     * «Обновить»: one broadcast that both this receiver (redraw) and the running background service
     * (reconnect → fresh `status.snapshot`) listen to. Nothing is started from a launcher tap, so a
     * widget with no service simply redraws the last known picture.
     */
    private fun refresh(ctx: Context): PendingIntent {
      val i = Intent(ACTION_REFRESH).setPackage(ctx.packageName)
      return PendingIntent.getBroadcast(
        ctx, 13, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
  }

  override fun onReceive(ctx: Context, intent: Intent) {
    when (intent.action) {
      ACTION_STATE -> {
        WidgetStore.save(
          ctx,
          WidgetStore.State(
            working = intent.getIntExtra(EXTRA_WORKING, 0),
            lastAt = intent.getLongExtra(EXTRA_LAST_AT, 0L),
            connected = intent.getBooleanExtra(EXTRA_CONNECTED, false),
            known = intent.getBooleanExtra(EXTRA_KNOWN, false),
            pcName = intent.getStringExtra(EXTRA_PC) ?: "",
          ),
        )
        updateAll(ctx)
      }
      ACTION_REFRESH -> updateAll(ctx)
      else -> super.onReceive(ctx, intent)
    }
  }

  override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
    val views = buildViews(ctx)
    for (id in ids) mgr.updateAppWidget(id, views)
  }

  /** Resized or moved: RemoteViews re-renders itself, but the relative time may be stale. */
  override fun onAppWidgetOptionsChanged(
    ctx: Context,
    mgr: AppWidgetManager,
    id: Int,
    newOptions: android.os.Bundle,
  ) {
    mgr.updateAppWidget(id, buildViews(ctx))
  }
}
