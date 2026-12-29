-keep class expo.modules.hermesbackground.** { *; }
# ONNX Runtime (the node microphone's Silero gate): its native library calls back into these classes by name.
-keep class ai.onnxruntime.** { *; }
# MediaPipe Tasks (the presence bursts of MP-N17): the graph is built by name through JNI.
-keep class com.google.mediapipe.** { *; }
-dontwarn com.google.mediapipe.proto.**
