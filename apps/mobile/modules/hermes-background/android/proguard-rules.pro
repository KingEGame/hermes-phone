-keep class expo.modules.hermesbackground.** { *; }
# ONNX Runtime (the node microphone's Silero gate): its native library calls back into these classes by name.
-keep class ai.onnxruntime.** { *; }
