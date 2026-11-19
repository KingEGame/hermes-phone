package expo.modules.hermeswidget

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The widget's app side (`requireOptionalNativeModule('HermesWidget')` in `index.ts`).
 *
 * Only three things JS can do: hand the current picture over while the app is open, ask for a
 * redraw, and offer to pin the widget. Everything else — the live socket, the count, the wording —
 * lives in the provider and in the background service, because a tile must keep working with no
 * React running.
 */
class HermesWidgetModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HermesWidget")

    /** Milliseconds from JS arrive as a double (JS numbers are doubles); storage stays a Long. */
    Function("setState") { working: Int, lastAt: Double, connected: Boolean, known: Boolean, pcName: String ->
      WidgetStore.save(
        context,
        WidgetStore.State(working, lastAt.toLong(), connected, known, pcName),
      )
      HermesWidgetProvider.updateAll(context)
    }

    /** Redraw from the stored state (the app came back: «N мин назад» is stale). */
    Function("refresh") {
      HermesWidgetProvider.updateAll(context)
    }

    Function("hasWidgets") {
      HermesWidgetProvider.installed(context)
    }

    Function("requestPin") {
      HermesWidgetProvider.requestPin(context)
    }
  }
}
