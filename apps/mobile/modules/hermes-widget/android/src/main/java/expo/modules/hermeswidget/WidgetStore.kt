package expo.modules.hermeswidget

import android.content.Context

/**
 * What the widget shows, in app-private storage.
 *
 * The provider renders from here whenever no React code and no service is alive (a cold launcher,
 * a reboot, the 30-minute periodic refresh), so the last known picture survives a process death.
 *
 * Two writers, one picture: the app while it is open (`HermesWidget.setState`) and the background
 * service (`hermes-background`) when the app is closed — both read the PC's own `status.snapshot`,
 * so the widget follows whichever socket is alive.
 */
internal object WidgetStore {
  private const val FILE = "hermes_widget"

  data class State(
    /** Sessions the PC holds a turn for right now. */
    val working: Int = 0,
    /** Epoch ms of the last activity seen on the PC; 0 when nothing was seen yet. */
    val lastAt: Long = 0L,
    /** Is the bridge socket up right now. */
    val connected: Boolean = false,
    /** Has a status snapshot arrived for this connection — without it the count is unknown. */
    val known: Boolean = false,
    /** The PC in use, shown as the widget's small header. */
    val pcName: String = "",
  )

  fun load(ctx: Context): State {
    val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    return State(
      working = p.getInt("working", 0),
      lastAt = p.getLong("lastAt", 0L),
      connected = p.getBoolean("connected", false),
      known = p.getBoolean("known", false),
      pcName = p.getString("pcName", "") ?: "",
    )
  }

  fun save(ctx: Context, st: State) {
    // The socket repeats the same snapshot on reconnect: writing the same values would redraw every
    // launcher tile for nothing.
    if (load(ctx) == st) return
    ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
      .putInt("working", st.working)
      .putLong("lastAt", st.lastAt)
      .putBoolean("connected", st.connected)
      .putBoolean("known", st.known)
      .putString("pcName", st.pcName)
      .apply()
  }
}
