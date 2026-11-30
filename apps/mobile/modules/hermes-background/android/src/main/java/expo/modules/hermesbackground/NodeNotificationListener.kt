package expo.modules.hermesbackground

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * The system-bound service behind «Mate: notifications» (MATE-A4). It only forwards to [NodeNotifications], which does
 * nothing while the owner's switch is off. The owner grants the access on Android's own settings page; the class is
 * declared in the manifest by `plugins/with-node-sensors.js`. It reads no content of any notification (see the privacy
 * rule in [NodeNotifications]).
 */
class NodeNotificationListener : NotificationListenerService() {
  override fun onListenerConnected() {
    NodeNotifications.onConnected(this)
  }

  override fun onListenerDisconnected() {
    NodeNotifications.onDisconnected(this)
  }

  override fun onNotificationPosted(sbn: StatusBarNotification?) {
    if (sbn != null) NodeNotifications.onPosted(this, sbn)
  }

  override fun onNotificationRemoved(sbn: StatusBarNotification?) {
    if (sbn != null) NodeNotifications.onRemoved(this, sbn)
  }

  override fun onDestroy() {
    NodeNotifications.onDisconnected(this)
    super.onDestroy()
  }
}
