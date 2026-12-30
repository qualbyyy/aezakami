# ProGuard / R8 rules for aezakami
-keep class ru.qualby.aezakamiai.AndroidAgentBridge { *; }
-keepclassmembers class ru.qualby.aezakamiai.AndroidAgentBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class ru.qualby.aezakamiai.AndroidLocalLlmBridge { *; }
-keepclassmembers class ru.qualby.aezakamiai.AndroidLocalLlmBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class ru.qualby.aezakamiai.AgentForegroundService { *; }
-keep class ru.qualby.aezakamiai.AndroidDictation { *; }
-keep class ru.qualby.aezakamiai.AndroidDictation$AudioSource { *; }
-keep class ru.qualby.aezakamiai.LlamaCppNative { *; }
-keep interface ru.qualby.aezakamiai.LlamaCppNative$TokenCallback { *; }
-keepclassmembers class * implements ru.qualby.aezakamiai.LlamaCppNative$TokenCallback {
    public boolean onToken(java.lang.String);
}

# Keep LiteRT-LM JNI classes, callbacks, and tool reflection metadata
-keep class com.google.ai.edge.litertlm.** { *; }
-keep interface com.google.ai.edge.litertlm.** { *; }
-keepclassmembers class com.google.ai.edge.litertlm.** { *; }
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-dontwarn com.google.ai.edge.litertlm.**
-dontwarn com.qualcomm.qti.**
-dontwarn org.slf4j.**
