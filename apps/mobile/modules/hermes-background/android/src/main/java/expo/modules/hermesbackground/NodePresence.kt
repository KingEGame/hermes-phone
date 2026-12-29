package expo.modules.hermesbackground

import android.Manifest
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.util.Size
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import com.google.mediapipe.framework.image.BitmapImageBuilder
import com.google.mediapipe.tasks.core.BaseOptions
import com.google.mediapipe.tasks.vision.core.ImageProcessingOptions
import com.google.mediapipe.tasks.vision.core.RunningMode
import com.google.mediapipe.tasks.vision.facedetector.FaceDetector
import com.google.mediapipe.tasks.vision.poselandmarker.PoseLandmarker
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The node presence engine (MP-N17): front-camera BURSTS, never a stream. A burst opens the camera, takes a few frames
 * at ≤ 5 fps, closes the camera, and answers with [PresenceLabels] — labels and numbers. Spec: Mate repo
 * `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §5.1.
 *
 * What is guaranteed here (acceptance P3, checked statically by `scripts/check-presence-privacy.mjs`):
 *  - the analysis is CameraX `ImageAnalysis` only: no preview surface, no image capture, no encoder, no file;
 *  - a frame lives in RAM for one analysis (a Bitmap handed to MediaPipe) and is closed in the analyzer;
 *  - the only thing that leaves a burst is [PresenceLabels]; nothing about the pixels is logged or kept;
 *  - one burst at a time, no tracking loop, no idle-open: the camera is closed between bursts (the PC rule).
 *
 * Who may start it (§2.2, §6.2 rules 3 and 5): only `nodePresenceStart` from the module, which JS calls from the
 * visible desk activity. `NodePresenceService` is START_NOT_STICKY and refuses a start without a fresh permit. A refused
 * start is `blocked`, reported once, never retried here. WHEN a burst runs (period, heat, quiet hours) is decided by JS
 * (`src/node/presence.ts`): this file only executes one burst when it is asked to.
 *
 * Models (assets of the module): BlazeFace short range (cheap, runs first on every frame) and Pose Landmarker lite
 * (only when no face was found, or when the burst wants a posture). The CPU delegate is used: the GPU delegate needs a GL
 * thread this service does not own, and its benefit on the Tensor G2 is not measured yet (MP-N19).
 */
internal object NodePresence {
  private const val TAG = "HermesNodePresence"
  private const val PERMIT_MS = 6_000L
  private const val FACE_MODEL = "blaze_face_short_range.tflite"
  private const val POSE_MODEL = "pose_landmarker_lite.task"

  /** `{type:"state", state, reason?}`, `{type:"camera", open}`, `{type:"burst", id, …labels}`. */
  @Volatile var onEvent: ((Map<String, Any?>) -> Unit)? = null

  /** stopped | starting | ready | blocked */
  @Volatile var state: String = "stopped"
    private set

  private val lock = Any()
  private val main = Handler(Looper.getMainLooper())
  private val analysis: ExecutorService by lazy {
    Executors.newSingleThreadExecutor { r -> Thread(r, "hermes-presence").apply { isDaemon = true } }
  }
  @Volatile private var permitAt = 0L
  private var appCtx: Context? = null
  @Volatile private var current: Run? = null
  private var models: Models? = null

  // ── what the module calls ────────────────────────────────────────────

  /** True only while the process has a visible activity — the while-in-use rule for a camera service (§2.2). */
  fun appVisible(@Suppress("UNUSED_PARAMETER") ctx: Context): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }
  /** Start the camera service (the notice «Mate: камера»). `"ok"` or `"blocked:<reason>"`; idempotent. */
  fun start(ctx: Context): String {
    synchronized(lock) {
      appCtx = ctx.applicationContext
      if (state == "ready" || state == "starting") return "ok"
      if (!appVisible(ctx)) return "blocked:not_visible"
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
        setState("blocked", "no_permission")
        return "blocked:no_permission"
      }
      permitAt = SystemClock.elapsedRealtime()
      setState("starting", null)
      try {
        ContextCompat.startForegroundService(ctx, Intent(ctx, NodePresenceService::class.java))
      } catch (e: Exception) {
        // ForegroundServiceStartNotAllowedException, SecurityException (type permission) …: one attempt, no retry.
        val why = e.javaClass.simpleName.ifEmpty { "refused" }
        setState("blocked", why)
        return "blocked:$why"
      }
      return "ok"
    }
  }

  /** Release everything now: abort a burst, close the models, stop the service. */
  fun stop(reason: String) {
    val ctx: Context?
    synchronized(lock) {
      if (state == "stopped" && current == null) return
      ctx = appCtx
      permitAt = 0L
      abort("stopped")
      releaseModels()
      setState("stopped", reason)
    }
    try {
      ctx?.stopService(Intent(ctx, NodePresenceService::class.java))
    } catch (e: Exception) {
      Log.w(TAG, "stop: ${e.javaClass.simpleName}")
    }
  }

  /** Run one burst. `"ok"` (the labels arrive as a `burst` event), `"busy"` or `"blocked:<reason>"`. */
  fun burst(ctx: Context, id: Int, req: BurstRequest): String {
    synchronized(lock) {
      if (state != "ready") return "blocked:not_ready"
      if (current != null) return "busy"
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
        return "blocked:no_permission"
      }
      val r = Run(id, req, SystemClock.elapsedRealtime())
      current = r
      main.post { open(ctx.applicationContext, r) }
      return "ok"
    }
  }

  // ── what the service calls ───────────────────────────────────────────
  fun permitFresh(): Boolean {
    val ok = permitAt != 0L && SystemClock.elapsedRealtime() - permitAt < PERMIT_MS
    permitAt = 0L
    return ok
  }

  fun serviceReady() {
    synchronized(lock) { if (state == "starting") setState("ready", null) }
  }

  fun failStart(reason: String) {
    synchronized(lock) { setState("blocked", reason) }
  }

  /** The service went away (killed, updated, stopped): fail closed. */
  fun serviceGone() {
    synchronized(lock) {
      abort("service_gone")
      releaseModels()
      if (state != "stopped" && state != "blocked") setState("stopped", "service_gone")
    }
  }

  // ── one burst ────────────────────────────────────────────────────────
  private class Run(val id: Int, val req: BurstRequest, val startedAt: Long) {
    val acc = BurstAccumulator()
    val pacer = FramePacer()
    val finished = AtomicBoolean(false)
    @Volatile var dark = 0
    @Volatile var errors = 0
    @Volatile var seen = 0
    @Volatile var opened = false
    var provider: ProcessCameraProvider? = null
    var owner: Owner? = null
    var timeout: Runnable? = null
  }

  /** A lifecycle that lives for one burst: the camera is bound to it and closed with it. */
  private class Owner : LifecycleOwner {
    private val registry = LifecycleRegistry(this)
    override val lifecycle: Lifecycle get() = registry
    fun start() { registry.currentState = Lifecycle.State.STARTED }
    fun destroy() { registry.currentState = Lifecycle.State.DESTROYED }
  }

  /** On the main thread. */
  private fun open(ctx: Context, r: Run) {
    val future = ProcessCameraProvider.getInstance(ctx)
    future.addListener({
      if (r.finished.get()) return@addListener
      val provider = try {
        future.get()
      } catch (e: Exception) {
        fail(r, "camera_error")
        return@addListener
      }
      r.provider = provider
      val owner = Owner().also { it.start() }
      r.owner = owner
      val use = ImageAnalysis.Builder()
        .setResolutionSelector(
          ResolutionSelector.Builder()
            .setResolutionStrategy(ResolutionStrategy(Size(320, 240), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
            .build(),
        )
        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
        .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
        .build()
      use.setAnalyzer(analysis) { image -> analyze(r, image) }
      try {
        val camera: Camera = provider.bindToLifecycle(owner, CameraSelector.DEFAULT_FRONT_CAMERA, use)
        camera.cameraInfo.cameraState.observe(owner) { st ->
          val code = st.error?.code
          if (code != null) fail(r, CameraReasons.forStateError(code))
          else if (st.type == androidx.camera.core.CameraState.Type.OPEN && !r.opened) {
            r.opened = true
            emit(mapOf("type" to "camera", "open" to true))
          }
        }
      } catch (e: IllegalArgumentException) {
        fail(r, "no_camera") // no front camera on this device
        return@addListener
      } catch (e: Exception) {
        Log.w(TAG, "bind: ${e.javaClass.simpleName}")
        fail(r, "camera_error")
        return@addListener
      }
      val t = Runnable { onTimeout(r) }
      r.timeout = t
      main.postDelayed(t, PresenceWire.BURST_TIMEOUT_MS)
    }, ContextCompat.getMainExecutor(ctx))
  }

  /** On the analysis thread. The frame is closed here, always. */
  private fun analyze(r: Run, image: ImageProxy) {
    try {
      if (r.finished.get() || !r.pacer.accept(SystemClock.elapsedRealtime())) return
      val bmp = image.toBitmap()
      try {
        r.seen++
        if (Luma.isDark(meanLuma(bmp))) r.dark++ else look(r, bmp, image.imageInfo.rotationDegrees)
      } finally {
        bmp.recycle()
      }
      if (r.acc.frames + r.dark + r.errors >= r.req.frames) done(r)
    } catch (e: Exception) {
      r.errors++
      Log.w(TAG, "frame: ${e.javaClass.simpleName}")
      if (r.acc.frames + r.dark + r.errors >= r.req.frames) done(r)
    } finally {
      image.close()
    }
  }

  private fun look(r: Run, bmp: Bitmap, rotation: Int) {
    val ctx = appCtx ?: return
    val m = modelsFor(ctx)
    if (m == null) {
      r.errors++
      return
    }
    val image = BitmapImageBuilder(bmp).build()
    try {
      val opts = ImageProcessingOptions.builder().setRotationDegrees(rotation).build()
      val face = m.face.detect(image, opts).detections().maxOfOrNull { d -> d.categories().firstOrNull()?.score() ?: 0f }
      val needPose = r.acc.needsPose(face != null, r.req.posture)
      val landmarks = if (needPose) {
        m.pose.detect(image, opts).landmarks().firstOrNull()?.map { l -> Lm(l.x().toDouble(), l.y().toDouble(), l.visibility().orElse(0f).toDouble()) }
      } else null
      r.acc.add(FrameObservation(face?.toDouble(), landmarks, needPose))
    } finally {
      image.close()
    }
  }

  /** Mean luma of a 1-in-16 sample of the pixels: enough to tell a dark room from a lit one. */
  private fun meanLuma(bmp: Bitmap): Double {
    val w = bmp.width
    val h = bmp.height
    val sample = IntArray(((w + 3) / 4) * ((h + 3) / 4))
    var n = 0
    var y = 0
    while (y < h) {
      var x = 0
      while (x < w) { sample[n++] = bmp.getPixel(x, y); x += 4 }
      y += 4
    }
    return Luma.meanOfArgb(sample.copyOf(n))
  }

  private fun onTimeout(r: Run) {
    if (r.finished.get()) return
    if (r.acc.frames + r.dark > 0) done(r) else fail(r, "no_frames")
  }

  /** The burst got what it came for (or all it could): the labels. */
  private fun done(r: Run) {
    val ms = SystemClock.elapsedRealtime() - r.startedAt
    val labels = when {
      r.acc.frames > 0 -> r.acc.finish(ms)
      r.dark > 0 -> r.acc.unknown("dark", ms)
      r.errors > 0 -> r.acc.unknown("error", ms)
      else -> r.acc.unknown("no_frames", ms)
    }
    close(r, labels)
  }

  private fun fail(r: Run, reason: String) = close(r, r.acc.unknown(reason, SystemClock.elapsedRealtime() - r.startedAt))

  private fun abort(reason: String) {
    val r = current ?: return
    close(r, r.acc.unknown(reason, SystemClock.elapsedRealtime() - r.startedAt))
  }

  /** Close the camera first, then tell JS (so `sensors_on.camera` is false before the labels are used). */
  private fun close(r: Run, labels: PresenceLabels) {
    if (!r.finished.compareAndSet(false, true)) return
    val release = Runnable {
      try {
        r.timeout?.let { main.removeCallbacks(it) }
        r.provider?.unbindAll()
        r.owner?.destroy()
      } catch (e: Exception) {
        Log.w(TAG, "close: ${e.javaClass.simpleName}")
      }
      if (r.opened) emit(mapOf("type" to "camera", "open" to false))
      synchronized(lock) { if (current === r) current = null }
      emit(labels.toEvent(r.id))
    }
    if (Looper.myLooper() == Looper.getMainLooper()) release.run() else main.post(release)
  }

  // ── models ───────────────────────────────────────────────────────────
  private class Models(val face: FaceDetector, val pose: PoseLandmarker) {
    fun close() {
      try { face.close() } catch (_: Exception) {}
      try { pose.close() } catch (_: Exception) {}
    }
  }

  private fun modelsFor(ctx: Context): Models? {
    models?.let { return it }
    return try {
      fun base(asset: String) = BaseOptions.builder().setModelAssetPath(asset).build()
      val face = FaceDetector.createFromOptions(
        ctx,
        FaceDetector.FaceDetectorOptions.builder().setBaseOptions(base(FACE_MODEL)).setRunningMode(RunningMode.IMAGE).setMinDetectionConfidence(0.5f).build(),
      )
      val pose = PoseLandmarker.createFromOptions(
        ctx,
        PoseLandmarker.PoseLandmarkerOptions.builder().setBaseOptions(base(POSE_MODEL)).setRunningMode(RunningMode.IMAGE).setNumPoses(1).build(),
      )
      Models(face, pose).also { models = it }
    } catch (e: Exception) {
      Log.w(TAG, "models: ${e.javaClass.simpleName}: ${e.message?.take(200)}")
      null
    }
  }

  private fun releaseModels() {
    models?.close()
    models = null
  }

  // ── events ───────────────────────────────────────────────────────────
  private fun setState(s: String, reason: String?) {
    state = s
    emit(buildMap {
      put("type", "state")
      put("state", s)
      if (reason != null) put("reason", reason)
    })
  }

  private fun emit(body: Map<String, Any?>) {
    try {
      onEvent?.invoke(body)
    } catch (e: Exception) {
      Log.w(TAG, "event: ${e.javaClass.simpleName}")
    }
  }
}
