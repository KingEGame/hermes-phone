package expo.modules.hermesbackground

import java.io.File

/**
 * JVM harness around the REAL microphone code (`GateMachine`, `SileroOrt`, `RmsVad`, `Heartbeat`): feeds a raw
 * 16 kHz s16le file through the gate exactly as the capture loop does and prints what the phone would put on the node
 * socket, one JSON frame per line. Used by `live-node-audio.py` (frames → the real gateway → the bus-side link) and to
 * compare the ONNX model with the reference (`probs`). Not part of the APK.
 *
 *   probs  <raw> <model.onnx|rms>                      one probability per 30 ms frame
 *   frames <raw> <model.onnx|rms> [--t0 <epoch ms>] [--realtime]
 */
fun main(args: Array<String>) {
  val mode = args.getOrNull(0) ?: error("usage: probs|frames <raw> <model.onnx|rms>")
  val raw = File(args[1]).readBytes()
  val modelArg = args[2]
  val model: VadModel =
    if (modelArg == "rms") RmsVad()
    else GuardedVad(SileroOrt(File(modelArg).readBytes()), { RmsVad() }, onFallback = { System.err.println("gate fell back to RMS: $it") })
  val frames = raw.size / NodeAudioWire.FRAME_BYTES

  if (mode == "probs") {
    for (i in 0 until frames) {
      val s = Pcm.toShorts(raw, i * NodeAudioWire.FRAME_BYTES, NodeAudioWire.FRAME_SAMPLES)
      println("%.6f".format(java.util.Locale.ROOT, model.probability(s)))
    }
    return
  }

  var t0 = System.currentTimeMillis()
  var realtime = false
  var i = 3
  while (i < args.size) {
    when (args[i]) {
      "--t0" -> t0 = args[++i].toLong()
      "--realtime" -> realtime = true
    }
    i++
  }
  var n = 0
  val machine = GateMachine(AudioConfig(), "voice_communication") { "a-live-%04d".format(++n) }
  val level = LevelMeter()
  val begun = System.currentTimeMillis()
  var lastHb = Long.MIN_VALUE
  for (k in 0 until frames) {
    val tMs = t0 + k.toLong() * NodeAudioWire.FRAME_MS
    if (realtime) {
      val wait = begun + k.toLong() * NodeAudioWire.FRAME_MS - System.currentTimeMillis()
      if (wait > 0) Thread.sleep(wait)
    }
    val bytes = raw.copyOfRange(k * NodeAudioWire.FRAME_BYTES, (k + 1) * NodeAudioWire.FRAME_BYTES)
    val shorts = Pcm.toShorts(bytes)
    level.add(Pcm.power(shorts))
    for (o in machine.onFrame(bytes, tMs, model.probability(shorts), false)) println(o.json())
    if (lastHb == Long.MIN_VALUE || tMs - lastHb >= NodeAudioWire.HB_PERIOD_MS) {
      lastHb = tMs
      println(Heartbeat.json(tMs, "listening", machine.isOpen, "voice_communication", true, true, level.levelDb(), machine.dutyIn10m(), 0))
    }
  }
  for (o in machine.stop("stop", t0 + frames.toLong() * NodeAudioWire.FRAME_MS)) println(o.json())
}
