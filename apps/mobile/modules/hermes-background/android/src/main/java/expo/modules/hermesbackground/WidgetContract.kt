package expo.modules.hermesbackground

/**
 * The contract with the home-screen widget (`modules/hermes-widget`).
 *
 * The widget and this service live in separate Gradle modules and nothing is imported across them:
 * the service broadcasts its picture of the PC (how many sessions run, when it last saw activity,
 * whether the socket is up) and the provider keeps it. The same action the tile's «Обновить»
 * button sends tells the service to reconnect for a fresh snapshot.
 *
 * The widget module has its own copy of these literals (it cannot import this file either) and
 * `src/widget/status.test.ts` fails when the two copies disagree.
 */
internal object WidgetContract {
  /** Service → provider: a whole new state, carried in the extras below. */
  const val ACTION_STATE = "expo.modules.hermeswidget.STATE"

  /** Provider → service (and back to the provider): re-render, and refresh from the PC if alive. */
  const val ACTION_REFRESH = "expo.modules.hermeswidget.REFRESH"

  const val EXTRA_WORKING = "working"
  const val EXTRA_LAST_AT = "lastAt"
  const val EXTRA_CONNECTED = "connected"
  const val EXTRA_KNOWN = "known"
  const val EXTRA_PC = "pcName"
}
