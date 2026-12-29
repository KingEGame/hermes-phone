package expo.modules.hermesbackground

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** Bring the notification service back after a reboot / app update (only when the phone is paired). */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    // Remember why the app is starting (the node reports it as `app_started.reason`) even when the
    // phone is not paired and the service has nothing to restart.
    NodeBridge.noteStart(context, intent.action)
    if (BridgePrefs.load(context) == null) return
    // FIX-126b: an upload the reboot interrupted continues without the app open (WorkManager waits for a link).
    try {
      OutboxResumeWorker.enqueue(context)
    } catch (e: Exception) {
      Log.w("HermesBackground", "cannot queue the upload resume: ${e.message}")
    }
    try {
      HermesBridgeService.start(context)
    } catch (e: Exception) {
      Log.w("HermesBackground", "cannot start after ${intent.action}: ${e.message}")
    }
  }
}
