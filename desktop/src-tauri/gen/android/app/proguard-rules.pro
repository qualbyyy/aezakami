# ProGuard / R8 rules for AezakamiAI Agent
-keep class ru.qualby.aezakamiai.AndroidAgentBridge { *; }
-keepclassmembers class ru.qualby.aezakamiai.AndroidAgentBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class ru.qualby.aezakamiai.AgentForegroundService { *; }
