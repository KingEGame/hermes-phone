package expo.modules.hermeswidget

import android.content.Context

/**
 * The widget's wording — the native mirror of `widgetLines()` in `src/widget/status.ts`.
 *
 * The tile is rendered by the launcher while no React code runs, so the rule has to live here too.
 * The strings themselves are in `res/values/strings.xml` (one source inside Kotlin) and
 * `src/widget/status.test.ts` pins that file to the TS side, so the two cannot drift apart silently.
 */
internal object WidgetText {
  data class Lines(val title: String, val subtitle: String)

  /**
   * Offline outranks a count: a number from a socket that is down would be a guess. Right after a
   * reconnect the snapshot has not arrived yet, so the line says «подключаемся» instead of claiming
   * that nothing is running.
   */
  fun title(ctx: Context, st: WidgetStore.State): String = when {
    !st.connected -> ctx.getString(R.string.hermes_widget_offline)
    !st.known -> ctx.getString(R.string.hermes_widget_syncing)
    st.working <= 0 -> ctx.getString(R.string.hermes_widget_idle)
    else -> ctx.resources.getQuantityString(R.plurals.hermes_widget_working, st.working, st.working)
  }

  /** «только что» / «5 мин назад» / «2 ч назад» / «3 дн назад» — same floors as `agoLine()`. */
  fun agoLine(ctx: Context, ms: Long): String {
    val seconds = (if (ms > 0) ms else 0) / 1000
    if (seconds < 60) return ctx.getString(R.string.hermes_widget_just_now)
    val minutes = seconds / 60
    if (minutes < 60) return ctx.getString(R.string.hermes_widget_minutes, minutes.toInt())
    val hours = minutes / 60
    if (hours < 24) return ctx.getString(R.string.hermes_widget_hours, hours.toInt())
    return ctx.getString(R.string.hermes_widget_days, (hours / 24).toInt())
  }

  fun activityLine(ctx: Context, lastAt: Long, now: Long): String =
    if (lastAt <= 0L) ctx.getString(R.string.hermes_widget_no_activity)
    else ctx.getString(R.string.hermes_widget_activity, agoLine(ctx, now - lastAt))

  fun lines(ctx: Context, st: WidgetStore.State, now: Long): Lines =
    Lines(title(ctx, st), activityLine(ctx, st.lastAt, now))
}
