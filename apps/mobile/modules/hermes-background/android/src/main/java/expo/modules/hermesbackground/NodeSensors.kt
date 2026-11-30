package expo.modules.hermesbackground

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock

/**
 * The phone's accelerometer and light sensor for the Mate node (MATE-A4). JS decides WHEN (the owner's consent flag,
 * the visible activity, quiet hours, the pause) and calls [start] / [stop]; this object registers the listeners on its
 * own HandlerThread and turns the samples into one `onNodeSensor` event per second ([SensorWindows]). It decides
 * nothing about what a number means: the labels and thresholds are TS.
 *
 * Fail closed: [stop] unregisters everything and quits the thread; the module calls it when the JS runtime is
 * destroyed. Nothing is stored, nothing is logged.
 */
object NodeSensors {
  /** Set by the module while a JS runtime listens. */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  private const val TICK_MS = 250L
  private val lock = Any()
  private var session: Session? = null

  private class Session(val manager: SensorManager, val thread: HandlerThread, val handler: Handler) : SensorEventListener {
    @Volatile var closed = false
    private val windows = SensorWindows()

    val tick = object : Runnable {
      override fun run() {
        if (closed) return
        deliver(windows.tick(SystemClock.elapsedRealtime()))
        handler.postDelayed(this, TICK_MS)
      }
    }

    override fun onSensorChanged(event: SensorEvent) {
      if (closed) return
      val v = event.values
      val now = SystemClock.elapsedRealtime()
      when (event.sensor.type) {
        Sensor.TYPE_ACCELEROMETER -> if (v.size >= 3) deliver(windows.addMotion(now, v[0].toDouble(), v[1].toDouble(), v[2].toDouble()))
        Sensor.TYPE_LIGHT -> if (v.isNotEmpty()) deliver(windows.addLight(now, v[0].toDouble()))
      }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    private fun deliver(out: List<SensorOut>) {
      if (closed || out.isEmpty()) return
      val sink = onEvent ?: return
      for (o in out) {
        try {
          sink(o.toMap())
        } catch (_: Exception) {
          // a listener that throws must not kill the sensor thread
        }
      }
    }
  }

  /**
   * Replaces the running set with [kinds] (`motion`, `light`; unknown words are ignored). Returns `ok`,
   * `blocked:no_sensor` (this phone has none of the asked sensors) or `blocked:<reason>`. An empty set is `ok` and
   * leaves nothing registered. If only some of the asked sensors exist, those run and the missing one never reports.
   */
  fun start(context: Context, kinds: List<String>): String = synchronized(lock) {
    stopLocked()
    val wantMotion = kinds.contains("motion")
    val wantLight = kinds.contains("light")
    if (!wantMotion && !wantLight) return "ok"
    val manager = context.applicationContext.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
      ?: return "blocked:no_sensor"
    val accel = if (wantMotion) manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) else null
    val light = if (wantLight) manager.getDefaultSensor(Sensor.TYPE_LIGHT) else null
    if (accel == null && light == null) return "blocked:no_sensor"
    val thread = HandlerThread("HermesNodeSensors")
    thread.start()
    val s = Session(manager, thread, Handler(thread.looper))
    try {
      var registered = false
      if (accel != null) registered = manager.registerListener(s, accel, SensorManager.SENSOR_DELAY_NORMAL, s.handler) || registered
      if (light != null) registered = manager.registerListener(s, light, SensorManager.SENSOR_DELAY_NORMAL, s.handler) || registered
      if (!registered) {
        teardown(s)
        return "blocked:register_failed"
      }
      session = s
      s.handler.postDelayed(s.tick, TICK_MS)
      "ok"
    } catch (e: Exception) {
      teardown(s)
      "blocked:${e.javaClass.simpleName.ifEmpty { "error" }}"
    }
  }

  /** Idempotent: unregisters every listener and quits the thread. Samples of the open window are dropped. */
  fun stop() = synchronized(lock) { stopLocked() }

  private fun stopLocked() {
    val s = session ?: return
    session = null
    teardown(s)
  }

  private fun teardown(s: Session) {
    s.closed = true
    try {
      s.manager.unregisterListener(s)
    } catch (_: Exception) {
    }
    s.handler.removeCallbacksAndMessages(null)
    s.thread.quitSafely()
  }
}
