package expo.modules.hermesbackground

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.nio.FloatBuffer
import java.nio.LongBuffer

/**
 * Silero VAD (v5/v6 ONNX) through ONNX Runtime — the model family the PC's `SileroVad` uses (`vad.py:308-440`).
 * Only `ai.onnxruntime` is imported (the same API in the Android AAR and the desktop jar), so a JVM harness can run it
 * on recorded audio; nothing here touches Android.
 *
 * Layout (the same as the reference wrapper `silero_vad.utils_vad.OnnxWrapper`, 16 kHz): the model eats 512 new
 * samples at a time with the last 64 samples of the previous window in front (input `[1, 576]`), a recurrent
 * `state [2, 1, 128]` and `sr` as an int64 scalar; it answers a probability and the next state. Our frames are 480
 * samples, so the 32-sample remainder is carried to the next call (as the PC does), and between two model calls the
 * last probability holds.
 */
class SileroOrt(modelBytes: ByteArray) : VadModel, AutoCloseable {
  override val name = "silero"

  private val env: OrtEnvironment = OrtEnvironment.getEnvironment()
  private val session: OrtSession
  private var state = FloatArray(2 * HIDDEN)
  private val context = FloatArray(CONTEXT)
  private val window = FloatArray(WINDOW)
  private var have = 0
  private var last = 0.0

  init {
    val opts = OrtSession.SessionOptions().apply {
      setIntraOpNumThreads(1)
      setInterOpNumThreads(1)
      setExecutionMode(OrtSession.SessionOptions.ExecutionMode.SEQUENTIAL)
    }
    session = env.createSession(modelBytes, opts)
  }

  override fun probability(frame: ShortArray): Double {
    for (v in frame) {
      window[have++] = v / 32768f
      if (have == WINDOW) {
        last = run()
        have = 0
      }
    }
    return last
  }

  private fun run(): Double {
    val input = FloatArray(CONTEXT + WINDOW)
    System.arraycopy(context, 0, input, 0, CONTEXT)
    System.arraycopy(window, 0, input, CONTEXT, WINDOW)
    val t = OnnxTensor.createTensor(env, FloatBuffer.wrap(input), longArrayOf(1, input.size.toLong()))
    val s = OnnxTensor.createTensor(env, FloatBuffer.wrap(state), longArrayOf(2, 1, HIDDEN.toLong()))
    val sr = OnnxTensor.createTensor(env, LongBuffer.wrap(longArrayOf(NodeAudioWire.RATE.toLong())), longArrayOf())
    try {
      session.run(mapOf("input" to t, "state" to s, "sr" to sr)).use { r ->
        val p = (r[0] as OnnxTensor).floatBuffer.get(0).toDouble()
        val next = FloatArray(2 * HIDDEN)
        (r[1] as OnnxTensor).floatBuffer.get(next)
        state = next
        System.arraycopy(input, input.size - CONTEXT, context, 0, CONTEXT)
        return p
      }
    } finally {
      t.close()
      s.close()
      sr.close()
    }
  }

  override fun reset() {
    state = FloatArray(2 * HIDDEN)
    context.fill(0f)
    have = 0
    last = 0.0
  }

  override fun close() {
    session.close()
  }

  companion object {
    const val WINDOW = 512
    const val CONTEXT = 64
    const val HIDDEN = 128
  }
}
