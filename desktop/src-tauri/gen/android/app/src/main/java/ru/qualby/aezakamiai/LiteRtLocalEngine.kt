package ru.qualby.aezakamiai

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.util.Base64
import android.util.Log
import androidx.core.content.ContextCompat
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.LogSeverity
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.MessageCallback
import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.Role
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.ThinkingConfig
import com.google.ai.edge.litertlm.ToolCall
import com.google.ai.edge.litertlm.ToolProvider
import com.google.ai.edge.litertlm.tool
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.ceil

data class ThermalSnapshot(
  val level: String, // "none" | "light" | "moderate" | "severe" | "critical"
  val label: String,
  val maxContextCap: Int,
  val blockInference: Boolean,
)

data class OpenAiChatRequest(
  val modelId: String,
  val messages: JSONArray,
  val tools: JSONArray?,
  val temperature: Double?,
  val maxTokens: Int?,
  val reasoningEffort: String?,
  val stream: Boolean,
)

interface LocalStreamSink {
  fun onReasoningDelta(delta: String)
  fun onContentDelta(delta: String)
  fun onToolCalls(toolCalls: List<ToolCall>)
}

object LiteRtLocalEngine {
  private const val TAG = "AezakamiLiteRtLM"
  private const val PREFS_NAME = "aezakami_local_llm"
  private const val KEY_PREFERRED_BACKEND = "preferred_backend"
  private const val KEY_CONTEXT_OVERRIDE = "context_override_tokens"
  private const val IDLE_UNLOAD_MS = 5 * 60 * 1000L

  private val engineLock = Any()
  private val scheduler = Executors.newSingleThreadScheduledExecutor()
  private val generating = AtomicBoolean(false)
  private val activeRequestIdRef = AtomicReference<String?>(null)
  private val activeConversationRef = AtomicReference<Conversation?>(null)

  @Volatile private var engine: Engine? = null
  @Volatile private var loadedModelId: String? = null
  @Volatile private var loadedBackendName: String? = null
  @Volatile private var loadedContextTokens: Int = 0
  @Volatile private var loadedRequestedContextTokens: Int = 0
  @Volatile private var loadedWithVision: Boolean = false
  @Volatile private var lastError: String? = null
  @Volatile private var idleUnloadTask: ScheduledFuture<*>? = null
  @Volatile private var stateListener: ((String) -> Unit)? = null

  // Real runtime generation telemetry for UI popover
  @Volatile private var lastTokensPerSec: Double = 0.0
  @Volatile private var lastTtftMs: Long = 0L
  @Volatile private var lastDurationMs: Long = 0L
  @Volatile private var lastPromptTokens: Int = 0
  @Volatile private var lastOutputTokens: Int = 0
  @Volatile private var totalSessionRequests: Int = 0
  @Volatile private var totalSessionTokens: Int = 0

  private val logInitialized = AtomicBoolean(false)

  fun setStateListener(listener: ((String) -> Unit)?) {
    stateListener = listener
  }

  fun isGeneratingNow(): Boolean = generating.get()

  fun getLoadedModelId(): String? = loadedModelId

  fun getLoadedBackendName(): String? = loadedBackendName

  fun getLoadedContextTokens(): Int = loadedContextTokens

  fun getLastError(): String? = lastError

  fun getPreferredBackend(context: Context): String {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    return prefs.getString(KEY_PREFERRED_BACKEND, "auto") ?: "auto"
  }

  fun setPreferredBackend(context: Context, backend: String) {
    val clean = when (backend.lowercase().trim()) {
      "npu", "gpu", "cpu", "auto" -> backend.lowercase().trim()
      else -> "auto"
    }
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putString(KEY_PREFERRED_BACKEND, clean).apply()
    if (!generating.get()) {
      unload("backend_changed")
    }
    stateListener?.invoke("backend_pref_changed")
  }

  fun getContextOverrideTokens(context: Context): Int {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    return prefs.getInt(KEY_CONTEXT_OVERRIDE, 0)
  }

  fun setContextOverrideTokens(context: Context, tokens: Int) {
    val clean = when {
      tokens <= 0 -> 0
      tokens <= 2048 -> 2048
      tokens <= 4096 -> 4096
      else -> 8192
    }
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putInt(KEY_CONTEXT_OVERRIDE, clean).apply()
    if (!generating.get()) {
      unload("context_changed")
    }
    stateListener?.invoke("context_pref_changed")
  }

  fun getThermalSnapshot(context: Context): ThermalSnapshot {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return ThermalSnapshot("none", "Норма", 8192, false)
    }
    return try {
      val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
      when (pm?.currentThermalStatus ?: PowerManager.THERMAL_STATUS_NONE) {
        PowerManager.THERMAL_STATUS_NONE -> ThermalSnapshot("none", "Норма", 8192, false)
        PowerManager.THERMAL_STATUS_LIGHT -> ThermalSnapshot("light", "Тёплый", 8192, false)
        PowerManager.THERMAL_STATUS_MODERATE -> ThermalSnapshot("moderate", "Нагрев", 4096, false)
        PowerManager.THERMAL_STATUS_SEVERE -> ThermalSnapshot("severe", "Сильный нагрев", 2048, false)
        PowerManager.THERMAL_STATUS_CRITICAL,
        PowerManager.THERMAL_STATUS_EMERGENCY,
        PowerManager.THERMAL_STATUS_SHUTDOWN -> ThermalSnapshot("critical", "Перегрев", 1024, true)
        else -> ThermalSnapshot("none", "Норма", 8192, false)
      }
    } catch (_: Exception) {
      ThermalSnapshot("none", "Норма", 8192, false)
    }
  }

  private fun resolveDesiredContextTokens(
    context: Context,
    spec: LocalModelSpec,
    thermal: ThermalSnapshot,
  ): Int {
    val (availMem, totalMem) = LocalModelCatalog.getDeviceMemoryInfo(context)
    val highRam = totalMem >= 7_500_000_000L // 8GB+ devices (e.g. Galaxy S25 12GB)
    val safeForAuto8k =
      totalMem >= 9_000_000_000L &&
        availMem >= 4_500_000_000L &&
        spec.sizeBytes <= 2_800_000_000L
    val autoMax = if (spec.maxContextTokens >= 4096 && safeForAuto8k) {
      8192
    } else {
      spec.maxContextTokens
    }
    val overrideCap = if (spec.maxContextTokens >= 4096 && highRam) 8192 else spec.maxContextTokens
    val overrideTok = getContextOverrideTokens(context)
    val requested = if (overrideTok > 0) minOf(overrideTok, overrideCap) else autoMax
    return minOf(requested, thermal.maxContextCap).coerceAtLeast(1024)
  }

  fun getStatusJson(context: Context): JSONObject {
    val thermal = getThermalSnapshot(context)
    val (availMem, totalMem) = LocalModelCatalog.getDeviceMemoryInfo(context)
    val soc = LocalModelCatalog.detectSocModel()
    return JSONObject()
      .put("loadedModelId", loadedModelId ?: JSONObject.NULL)
      .put("loadedBackend", loadedBackendName ?: JSONObject.NULL)
      .put("loadedContextTokens", loadedContextTokens)
      .put("contextOverrideTokens", getContextOverrideTokens(context))
      .put("loadedWithVision", loadedWithVision)
      .put("generating", generating.get())
      .put("preferredBackend", getPreferredBackend(context))
      .put("soc", soc)
      .put("npuHardwareDetected", LocalModelCatalog.isQualcommNpuSupported(soc))
      .put("thermalLevel", thermal.level)
      .put("thermalLabel", thermal.label)
      .put("thermalMaxContext", thermal.maxContextCap)
      .put("availRamBytes", availMem)
      .put("totalRamBytes", totalMem)
      .put("lastTokensPerSec", lastTokensPerSec)
      .put("lastTtftMs", lastTtftMs)
      .put("lastDurationMs", lastDurationMs)
      .put("lastPromptTokens", lastPromptTokens)
      .put("lastOutputTokens", lastOutputTokens)
      .put("totalSessionRequests", totalSessionRequests)
      .put("totalSessionTokens", totalSessionTokens)
      .put("lastError", lastError ?: JSONObject.NULL)
  }

  fun cancelActiveGeneration(expectedRequestId: String? = null) {
    if (expectedRequestId != null && activeRequestIdRef.get() != expectedRequestId) {
      return
    }
    try {
      activeConversationRef.get()?.cancelProcess()
    } catch (_: Exception) {
    }
  }

  private fun resetLastMetrics() {
    lastTokensPerSec = 0.0
    lastTtftMs = 0L
    lastDurationMs = 0L
    lastPromptTokens = 0
    lastOutputTokens = 0
  }

  fun unload(reason: String = "manual", force: Boolean = false) {
    cancelIdleTimer()
    if (!force && generating.get()) {
      return
    }
    synchronized(engineLock) {
      if (!force && generating.get()) {
        return
      }
      val current = engine
      engine = null
      loadedModelId = null
      loadedBackendName = null
      loadedContextTokens = 0
      loadedRequestedContextTokens = 0
      loadedWithVision = false
      resetLastMetrics()
      if (current != null) {
        try {
          current.close()
        } catch (e: Exception) {
          Log.w(TAG, "Error closing LiteRT-LM engine ($reason)", e)
        }
        System.gc()
      }
    }
    stateListener?.invoke("model_unloaded:$reason")
  }

  @Suppress("DEPRECATION")
  fun onTrimMemory(level: Int) {
    // IMPORTANT: TRIM_MEMORY_UI_HIDDEN is 20 while TRIM_MEMORY_RUNNING_CRITICAL is 15.
    // Never use `level >= TRIM_MEMORY_RUNNING_CRITICAL`, or backgrounding the app kills active generation!
    when (level) {
      ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL,
      ComponentCallbacks2.TRIM_MEMORY_COMPLETE -> {
        cancelActiveGeneration()
        if (!generating.get()) {
          unload("trim_critical_$level")
        }
      }
      ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW,
      ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN,
      ComponentCallbacks2.TRIM_MEMORY_BACKGROUND,
      ComponentCallbacks2.TRIM_MEMORY_MODERATE -> {
        if (!generating.get() && engine != null) {
          unload("trim_memory_$level")
        }
      }
    }
  }

  private fun cancelIdleTimer() {
    try {
      idleUnloadTask?.cancel(false)
    } catch (_: Exception) {
    }
    idleUnloadTask = null
  }

  private fun scheduleIdleUnload() {
    cancelIdleTimer()
    idleUnloadTask = scheduler.schedule({
      if (!generating.get() && engine != null) {
        unload("idle_timeout")
      }
    }, IDLE_UNLOAD_MS, TimeUnit.MILLISECONDS)
  }

  private fun ensureLogSeverity() {
    if (logInitialized.compareAndSet(false, true)) {
      try {
        Engine.setNativeMinLogSeverity(LogSeverity.ERROR)
      } catch (_: Throwable) {
      }
    }
  }

  private fun optimalCpuThreads(): Int {
    val cores = Runtime.getRuntime().availableProcessors()
    return when {
      cores >= 8 -> 6
      cores >= 6 -> 4
      cores >= 4 -> 4
      else -> 2
    }
  }

  private fun buildBackendFallbackChain(
    context: Context,
    spec: LocalModelSpec,
    thermal: ThermalSnapshot,
  ): List<Pair<String, Backend>> {
    val pref = getPreferredBackend(context)
    val nativeLibDir = context.applicationInfo.nativeLibraryDir ?: ""
    val hasNpuHw = LocalModelCatalog.isQualcommNpuSupported()
    val npu = "NPU" to Backend.NPU(nativeLibraryDir = nativeLibDir)
    val gpu = "GPU" to Backend.GPU()
    val cpu = "CPU" to Backend.CPU(threadCount = optimalCpuThreads())

    val isNpuPrecompiled = spec.npuOnly ||
      Regex("(?i)(?:^|[_-])(?:sm8\\d{3}|qcs8275)(?:[_.-]|$)").containsMatchIn(spec.filename)
    if (isNpuPrecompiled) {
      // Precompiled Hexagon NPU .litertlm bundles only contain NPU subgraphs;
      // GPU/CPU fallback always fails with NOT_FOUND.
      return if (hasNpuHw) listOf(npu) else emptyList()
    }

    if (thermal.level == "severe") {
      return if (spec.prefersNpu && hasNpuHw) listOf(npu, cpu, gpu) else listOf(cpu, gpu)
    }

    return when (pref) {
      "npu" -> listOf(npu, gpu, cpu)
      "gpu" -> listOf(gpu, cpu)
      "cpu" -> listOf(cpu)
      else -> {
        if (spec.prefersNpu && hasNpuHw) {
          listOf(npu, gpu, cpu)
        } else if (hasNpuHw && spec.filename.contains("npu", ignoreCase = true)) {
          listOf(npu, gpu, cpu)
        } else {
          listOf(gpu, cpu, npu)
        }
      }
    }
  }

  fun ensureModelLoaded(context: Context, modelId: String): Pair<Engine, LocalModelSpec> {
    ensureLogSeverity()
    val spec = LocalModelCatalog.findSpec(context, modelId)
      ?: throw IllegalArgumentException("Локальная модель \"$modelId\" не найдена в каталоге.")
    val modelFile = LocalModelCatalog.getModelFile(context, spec)
    if (!modelFile.isFile || modelFile.length() < 1024 * 1024) {
      throw IllegalStateException("Модель \"${spec.name}\" ещё не скачана. Открой менеджер моделей и загрузи её.")
    }

    val thermal = getThermalSnapshot(context)
    if (thermal.blockInference) {
      unload("thermal_critical")
      throw IllegalStateException("Устройство перегрелось (${thermal.label}). Дай смартфону остыть пару минут перед локальной генерацией.")
    }

    val targetContext = resolveDesiredContextTokens(context, spec, thermal)

    synchronized(engineLock) {
      cancelIdleTimer()
      val existing = engine
      // Reuse loaded engine if same model & requested context (prevents reloading 8K->4K fallback every turn)
      if (existing != null &&
        loadedModelId == spec.id &&
        (loadedContextTokens == targetContext || loadedRequestedContextTokens == targetContext) &&
        loadedContextTokens <= thermal.maxContextCap
      ) {
        return existing to spec
      }

      // Enforce at most 1 primary model loaded in RAM at any time (across both LiteRT-LM and llama.cpp)
      LlamaCppLocalEngine.unload("switch_to_litert")
      if (existing != null) {
        engine = null
        loadedModelId = null
        loadedBackendName = null
        loadedContextTokens = 0
        loadedRequestedContextTokens = 0
        loadedWithVision = false
        resetLastMetrics()
        try {
          existing.close()
        } catch (_: Exception) {
        }
        System.gc()
      }

      val cacheDir = File(context.cacheDir, "litertlm_cache").apply { mkdirs() }.absolutePath
      val chain = buildBackendFallbackChain(context, spec, thermal)
      val contextCandidates = if (targetContext > 4096) listOf(targetContext, 4096) else listOf(targetContext)
      val errors = mutableListOf<String>()

      for (ctxCandidate in contextCandidates) {
        for ((backendLabel, backendObj) in chain) {
          val tryVisionModes = if (spec.supportsVision) listOf(true, false) else listOf(false)
          for (enableVision in tryVisionModes) {
            var candidate: Engine? = null
            try {
              val config = EngineConfig(
                modelPath = modelFile.absolutePath,
                backend = backendObj,
                visionBackend = if (enableVision) Backend.GPU() else null,
                maxNumTokens = ctxCandidate,
                maxNumImages = if (enableVision) 2 else null,
                cacheDir = cacheDir,
              )
              candidate = Engine(config)
              candidate.initialize()
              engine = candidate
              loadedModelId = spec.id
              loadedBackendName = backendLabel
              loadedContextTokens = ctxCandidate
              loadedRequestedContextTokens = targetContext
              loadedWithVision = enableVision
              lastError = null
              stateListener?.invoke("model_loaded:${spec.id}:$backendLabel")
              return candidate to spec
            } catch (t: Throwable) {
              Log.w(TAG, "Backend $backendLabel (ctx=$ctxCandidate, vision=$enableVision) failed for ${spec.id}: ${t.message}")
              errors.add("$backendLabel@$ctxCandidate${if (enableVision) "+v" else ""}: ${t.message ?: t.javaClass.simpleName}")
              try {
                candidate?.close()
              } catch (_: Exception) {
              }
            }
          }
        }
      }

      val summary = if (chain.isEmpty()) {
        "Модель ${spec.name} скомпилирована только под Hexagon NPU и не поддерживается этим процессором. Скачай универсальную модель (например, Gemma 4 E2B или Qwen 2.5 1.5B GGUF)."
      } else {
        val firstShort = errors.firstOrNull()
          ?.replace(Regex("\\[third_party/[^\\]]+\\]\\s*"), "")
          ?.replace(Regex("\\s+"), " ")
          ?.take(180)
          ?: "неизвестная ошибка"
        val hint = if (spec.npuOnly) {
          " NPU-сборка не поддерживает откат на GPU/CPU; попробуй обновить приложение или выбери универсальную модель (Gemma 4 E2B или Qwen 2.5 1.5B GGUF)."
        } else {
          ""
        }
        "Не удалось запустить ${spec.name}: $firstShort.$hint"
      }
      lastError = summary
      stateListener?.invoke("model_load_error")
      throw IllegalStateException(summary)
    }
  }

  private fun estimateTokensConservative(text: String?): Int {
    if (text.isNullOrEmpty()) return 0
    // Cyrillic / JSON / code can average ~2.0-2.4 chars per token in SentencePiece
    return ceil(text.length / 2.0).toInt().coerceAtLeast(1)
  }

  private fun estimateContentTokens(c: Content): Int = when (c) {
    is Content.Text -> estimateTokensConservative(c.text)
    is Content.ImageBytes, is Content.ImageFile -> 320
    is Content.ToolResponse -> estimateTokensConservative(c.name) + estimateTokensConservative(c.response?.toString()) + 20
    else -> 40
  }

  private fun estimateMessageTokens(msg: Message): Int {
    var tokens = 12
    for (c in msg.contents.contents) {
      tokens += estimateContentTokens(c)
    }
    for (tc in msg.toolCalls) {
      tokens += estimateTokensConservative(tc.name) + estimateTokensConservative(tc.arguments.toString()) + 18
    }
    return tokens
  }

  private fun compactToolJson(fn: JSONObject, aggressive: Boolean): JSONObject {
    val name = fn.optString("name", "").trim()
    val rawDesc = fn.optString("description", "").trim()
    val descLimit = if (aggressive) 64 else 140
    val shortDesc = if (rawDesc.length > descLimit) rawDesc.take(descLimit) + "…" else rawDesc
    val out = JSONObject()
      .put("name", name)
      .put("description", shortDesc)
    val params = fn.optJSONObject("parameters")
    if (params != null) {
      val props = params.optJSONObject("properties")
      val cleanProps = JSONObject()
      if (props != null) {
        val keys = props.keys()
        while (keys.hasNext()) {
          val k = keys.next()
          val pObj = props.optJSONObject(k) ?: continue
          val compactProp = JSONObject().put("type", pObj.optString("type", "string"))
          val pDesc = pObj.optString("description", "").trim()
          if (!aggressive && pDesc.isNotEmpty()) {
            compactProp.put("description", if (pDesc.length > 50) pDesc.take(50) else pDesc)
          }
          val enumArr = pObj.optJSONArray("enum")
          if (enumArr != null) compactProp.put("enum", enumArr)
          val itemsObj = pObj.optJSONObject("items")
          if (itemsObj != null) compactProp.put("items", itemsObj)
          cleanProps.put(k, compactProp)
        }
      }
      val cleanParams = JSONObject()
        .put("type", params.optString("type", "object"))
        .put("properties", cleanProps)
      val req = params.optJSONArray("required")
      if (req != null) cleanParams.put("required", req)
      out.put("parameters", cleanParams)
    }
    return out
  }

  private fun trimTextToTokenBudget(text: String, maxTokens: Int): String {
    if (maxTokens <= 0) return ""
    val maxChars = (maxTokens * 1.9).toInt().coerceAtLeast(32)
    if (text.length <= maxChars) return text
    return text.take(maxChars) + "\n…[сокращено]"
  }

  private fun trimMessageToBudget(msg: Message, budgetTokens: Int): Message {
    val safeBudget = budgetTokens.coerceAtLeast(48)
    if (estimateMessageTokens(msg) <= safeBudget) return msg

    var remaining = (safeBudget - 12).coerceAtLeast(32)
    val trimmed = mutableListOf<Content>()
    var imagesKept = 0
    val textCount = msg.contents.contents.count { it is Content.Text || it is Content.ToolResponse }.coerceAtLeast(1)
    var perBlockCap = (remaining / textCount).coerceAtLeast(32)

    for (c in msg.contents.contents) {
      if (remaining <= 0) break
      when (c) {
        is Content.ImageBytes, is Content.ImageFile -> {
          if (imagesKept < 1 && remaining >= 380) {
            trimmed.add(c)
            imagesKept++
            remaining -= 320
            perBlockCap = (remaining / textCount).coerceAtLeast(32)
          }
        }
        is Content.Text -> {
          val alloc = minOf(remaining, perBlockCap)
          val t = trimTextToTokenBudget(c.text, alloc)
          trimmed.add(Content.Text(t))
          remaining -= estimateTokensConservative(t)
        }
        is Content.ToolResponse -> {
          val alloc = minOf(remaining, perBlockCap)
          val respStr = trimTextToTokenBudget(c.response?.toString().orEmpty(), (alloc - 16).coerceAtLeast(24))
          trimmed.add(Content.ToolResponse(c.name, mapOf("result" to respStr)))
          remaining -= estimateTokensConservative(respStr) + 20
        }
        else -> {
          if (remaining >= 40) {
            trimmed.add(c)
            remaining -= 40
          }
        }
      }
    }
    if (trimmed.isEmpty()) {
      trimmed.add(Content.Text(""))
    }
    return when (msg.role) {
      Role.TOOL -> Message.tool(Contents.of(trimmed))
      Role.MODEL -> Message.model(Contents.of(trimmed), msg.toolCalls, msg.channels)
      else -> Message.user(Contents.of(trimmed))
    }
  }

  private fun groupHistoryTurns(history: List<Message>): List<List<Message>> {
    // Keep assistant toolCalls + immediately following Role.TOOL responses in one atomic group
    // so history trimming never orphans a tool response without its tool call.
    val groups = mutableListOf<List<Message>>()
    var i = 0
    while (i < history.size) {
      val m = history[i]
      if (m.role == Role.MODEL && m.toolCalls.isNotEmpty()) {
        val grp = mutableListOf(m)
        var j = i + 1
        while (j < history.size && history[j].role == Role.TOOL) {
          grp.add(history[j])
          j++
        }
        groups.add(grp)
        i = j
      } else {
        groups.add(listOf(m))
        i++
      }
    }
    return groups
  }

  private data class BudgetedInput(
    val systemText: String?,
    val history: List<Message>,
    val lastMessage: Message,
    val tools: List<ToolProvider>,
    val effectiveMaxOutputTokens: Int,
    val estimatedPromptTokens: Int,
  )

  private fun budgetConversationInput(
    parsed: ParsedMessages,
    rawTools: JSONArray?,
    contextLimit: Int,
    requestedMaxOut: Int?,
  ): BudgetedInput {
    // Unified output limit used BOTH for input headroom reservation AND ConversationConfig.maxOutputToken
    val maxAllowedOut = (contextLimit / 3).coerceIn(384, 2048)
    val effectiveMaxOut = (requestedMaxOut ?: minOf(1024, maxAllowedOut)).coerceIn(128, maxAllowedOut)
    val templateOverhead = 220
    val inputBudget = (contextLimit - effectiveMaxOut - templateOverhead).coerceAtLeast(384)

    // 1. Compact tool definitions strictly within maxToolsBudget (even first tool must fit!)
    val maxToolsBudget = (inputBudget * 0.34).toInt().coerceAtLeast(160)
    val rawToolsCount = rawTools?.length() ?: 0
    val selectedToolJsons = mutableListOf<String>()
    var toolsTokens = 0
    if (rawTools != null && rawToolsCount > 0) {
      val aggressive = rawToolsCount > 6 || contextLimit <= 4096
      for (i in 0 until rawToolsCount) {
        val item = rawTools.optJSONObject(i) ?: continue
        if (item.optString("type", "function") != "function") continue
        val fn = item.optJSONObject("function") ?: continue
        val name = fn.optString("name", "").trim()
        if (name.isEmpty()) continue
        var compact = compactToolJson(fn, aggressive = aggressive).toString()
        var est = estimateTokensConservative(compact) + 14
        if (toolsTokens + est > maxToolsBudget) {
          compact = compactToolJson(fn, aggressive = true).toString()
          est = estimateTokensConservative(compact) + 14
        }
        if (toolsTokens + est > maxToolsBudget) {
          continue
        }
        selectedToolJsons.add(compact)
        toolsTokens += est
      }
    }

    val toolProviders = mutableListOf<ToolProvider>()
    for (descJson in selectedToolJsons) {
      try {
        toolProviders.add(
          tool(
            object : OpenApiTool {
              override fun getToolDescriptionJsonString(): String = descJson
              override fun execute(paramsJsonString: String): String = "{\"status\":\"delegated\"}"
            }
          )
        )
      } catch (e: Exception) {
        Log.w(TAG, "Skipping tool for LiteRT-LM: ${e.message}")
      }
    }

    var remaining = (inputBudget - toolsTokens).coerceAtLeast(220)

    // 2. Budget system prompt (cap at 30% of remaining input budget)
    val maxSystemTokens = (remaining * 0.30).toInt().coerceAtLeast(120)
    val budgetedSystem = parsed.systemText?.takeIf { it.isNotBlank() }?.let { sys ->
      if (estimateTokensConservative(sys) > maxSystemTokens) {
        trimTextToTokenBudget(sys, maxSystemTokens)
      } else {
        sys
      }
    }
    val sysTokens = estimateTokensConservative(budgetedSystem)
    remaining = (remaining - sysTokens).coerceAtLeast(128)

    // 3. If lastMessage is a Role.TOOL response, bind it with its preceding assistant toolCall group!
    val historyMutable = parsed.history.toMutableList()
    val pinnedTailPrefix = mutableListOf<Message>()
    if (parsed.lastMessage.role == Role.TOOL) {
      while (historyMutable.isNotEmpty() && historyMutable.last().role == Role.TOOL) {
        pinnedTailPrefix.add(0, historyMutable.removeAt(historyMutable.lastIndex))
      }
      if (historyMutable.isNotEmpty() && historyMutable.last().role == Role.MODEL && historyMutable.last().toolCalls.isNotEmpty()) {
        pinnedTailPrefix.add(0, historyMutable.removeAt(historyMutable.lastIndex))
      }
    }

    val pinnedPrefixTokens = pinnedTailPrefix.sumOf { estimateMessageTokens(it) }
    val lastMsgBudget = (remaining - pinnedPrefixTokens).coerceAtLeast(96)
    val lastMsg = trimMessageToBudget(parsed.lastMessage, lastMsgBudget)
    val actualLastTokens = estimateMessageTokens(lastMsg)
    remaining = (remaining - actualLastTokens - pinnedPrefixTokens).coerceAtLeast(0)

    // 4. Fill remaining history from newest atomic group to oldest within remaining budget
    val groups = groupHistoryTurns(historyMutable)
    val keptGroupsReversed = mutableListOf<List<Message>>()
    var historyTokens = 0
    for (g in groups.asReversed()) {
      val gTok = g.sumOf { estimateMessageTokens(it) }
      if (historyTokens + gTok > remaining) break
      keptGroupsReversed.add(g)
      historyTokens += gTok
    }
    val keptHistory = keptGroupsReversed.asReversed().flatten() + pinnedTailPrefix

    val totalEstimatedPrompt = templateOverhead + toolsTokens + sysTokens + historyTokens + pinnedPrefixTokens + actualLastTokens
    return BudgetedInput(
      systemText = budgetedSystem,
      history = keptHistory,
      lastMessage = lastMsg,
      tools = toolProviders,
      effectiveMaxOutputTokens = effectiveMaxOut,
      estimatedPromptTokens = totalEstimatedPrompt,
    )
  }

  fun runChatCompletion(
    context: Context,
    request: OpenAiChatRequest,
    cancelled: AtomicBoolean,
    sink: LocalStreamSink,
    requestId: String = java.util.UUID.randomUUID().toString(),
  ): JSONObject {
    // Acquire exclusive generation lock BEFORE ensureModelLoaded so a concurrent request
    // can never close or replace an actively running engine.
    if (!generating.compareAndSet(false, true)) {
      throw IllegalStateException("Локальная модель уже обрабатывает другой запрос. Дождись окончания или останови генерацию.")
    }
    activeRequestIdRef.set(requestId)

    var conversation: Conversation? = null
    val startedAtNs = System.nanoTime()
    val firstTokenAtNs = AtomicLong(0L)
    try {
      val (activeEngine, spec) = ensureModelLoaded(context, request.modelId)

      startForegroundForInference(context, "Локальная генерация: ${spec.name} (${loadedBackendName ?: "CPU"})")
      stateListener?.invoke("inference_started")

      val parsed = parseOpenAiMessages(request.messages, allowImages = loadedWithVision)
      val budgeted = budgetConversationInput(
        parsed = parsed,
        rawTools = request.tools,
        contextLimit = loadedContextTokens.coerceAtLeast(1024),
        requestedMaxOut = request.maxTokens,
      )

      val enableThinking = when (request.reasoningEffort?.lowercase()?.trim()) {
        "none", "off" -> false
        "low", "medium", "high" -> spec.supportsThinking
        else -> spec.supportsThinking
      }
      val thinkingBudget = when (request.reasoningEffort?.lowercase()?.trim()) {
        "none", "off" -> 0
        "low" -> 256
        "medium" -> 768
        "high" -> 1536
        else -> -1
      }

      val temp = (request.temperature ?: 0.7).coerceIn(0.0, 2.0)

      val convConfig = ConversationConfig(
        systemInstruction = budgeted.systemText?.let { Contents.of(it) },
        initialMessages = budgeted.history,
        tools = budgeted.tools,
        samplerConfig = SamplerConfig(
          topK = 40,
          topP = 0.95,
          temperature = temp,
        ),
        automaticToolCalling = false,
        maxOutputToken = budgeted.effectiveMaxOutputTokens,
        thinkingConfig = if (spec.supportsThinking) {
          ThinkingConfig(
            enableThinking = enableThinking,
            thinkingTokenBudget = thinkingBudget,
          )
        } else {
          null
        },
      )

      conversation = activeEngine.createConversation(convConfig)
      activeConversationRef.set(conversation)

      val extraContext = mutableMapOf<String, Any>()
      if (spec.supportsThinking) {
        extraContext["enable_thinking"] = enableThinking
      }

      val latch = CountDownLatch(1)
      val streamErr = AtomicReference<Throwable?>(null)
      val finishReasonRef = AtomicReference<String>("stop")
      val accumulatedText = StringBuilder()
      val accumulatedReasoning = StringBuilder()
      val collectedToolCalls = mutableListOf<ToolCall>()

      val callback = object : MessageCallback {
        override fun onMessage(message: Message) {
          if (cancelled.get()) {
            try {
              conversation.cancelProcess()
            } catch (_: Exception) {
            }
            return
          }

          if (message.channels.isNotEmpty()) {
            for ((_, chText) in message.channels) {
              if (chText.isNotEmpty()) {
                firstTokenAtNs.compareAndSet(0L, System.nanoTime())
                accumulatedReasoning.append(chText)
                sink.onReasoningDelta(chText)
              }
            }
          }

          val textChunk = message.contents.toString()
          if (textChunk.isNotEmpty()) {
            firstTokenAtNs.compareAndSet(0L, System.nanoTime())
            accumulatedText.append(textChunk)
            sink.onContentDelta(textChunk)
          }

          if (message.toolCalls.isNotEmpty()) {
            firstTokenAtNs.compareAndSet(0L, System.nanoTime())
            collectedToolCalls.addAll(message.toolCalls)
            sink.onToolCalls(message.toolCalls)
            finishReasonRef.set("tool_calls")
          }

          val fr = message.finishReason
          if (!fr.isNullOrBlank() && collectedToolCalls.isEmpty()) {
            finishReasonRef.set(fr.lowercase())
          }
        }

        override fun onDone() {
          latch.countDown()
        }

        override fun onError(throwable: Throwable) {
          streamErr.set(throwable)
          latch.countDown()
        }
      }

      if (cancelled.get()) {
        throw InterruptedException("Запрос отменён пользователем")
      }

      conversation.sendMessageStream(budgeted.lastMessage, callback, extraContext = extraContext)

      while (!latch.await(150, TimeUnit.MILLISECONDS)) {
        if (cancelled.get()) {
          try {
            conversation.cancelProcess()
          } catch (_: Exception) {
          }
          // Wait briefly for native callback to unwind before closing conversation
          latch.await(1500, TimeUnit.MILLISECONDS)
          break
        }
      }

      if (cancelled.get()) {
        return JSONObject()
          .put("content", accumulatedText.toString())
          .put("reasoning", accumulatedReasoning.toString())
          .put("finishReason", "cancelled")
          .put("cancelled", true)
          .put("backend", loadedBackendName ?: "CPU")
          .put("contextLimit", loadedContextTokens)
      }

      val err = streamErr.get()
      if (err != null) {
        throw err
      }

      val finishedAtNs = System.nanoTime()
      val durationMs = ((finishedAtNs - startedAtNs) / 1_000_000L).coerceAtLeast(1L)
      val firstNs = firstTokenAtNs.get()
      val ttftMs = if (firstNs > startedAtNs) (firstNs - startedAtNs) / 1_000_000L else durationMs
      val decodeMs = if (firstNs > startedAtNs && finishedAtNs > firstNs) {
        ((finishedAtNs - firstNs) / 1_000_000L).coerceAtLeast(1L)
      } else {
        durationMs
      }

      val outChars = accumulatedText.length + accumulatedReasoning.length +
        collectedToolCalls.sumOf { it.name.length + it.arguments.toString().length + 12 }
      val estOutputTokens = if (outChars > 0) ceil(outChars / 3.2).toInt().coerceAtLeast(1) else 0
      val estPromptTokens = budgeted.estimatedPromptTokens
      val tps = if (estOutputTokens > 0) {
        Math.round((estOutputTokens * 1000.0 / decodeMs) * 10.0) / 10.0
      } else {
        0.0
      }

      lastTokensPerSec = tps
      lastTtftMs = ttftMs
      lastDurationMs = durationMs
      lastPromptTokens = estPromptTokens
      lastOutputTokens = estOutputTokens
      totalSessionRequests += 1
      totalSessionTokens += estPromptTokens + estOutputTokens

      return JSONObject()
        .put("content", accumulatedText.toString())
        .put("reasoning", accumulatedReasoning.toString())
        .put("finishReason", finishReasonRef.get())
        .put("toolCallCount", collectedToolCalls.size)
        .put("backend", loadedBackendName ?: "CPU")
        .put("promptTokens", estPromptTokens)
        .put("outputTokens", estOutputTokens)
        .put("tokensPerSec", tps)
        .put("ttftMs", ttftMs)
        .put("durationMs", durationMs)
        .put("contextLimit", loadedContextTokens)
    } finally {
      activeConversationRef.set(null)
      activeRequestIdRef.compareAndSet(requestId, null)
      try {
        conversation?.close()
      } catch (_: Exception) {
      }
      generating.set(false)
      scheduleIdleUnload()
      stopForegroundForInference(context)
      stateListener?.invoke("inference_finished")
    }
  }

  private data class ParsedMessages(
    val systemText: String?,
    val history: List<Message>,
    val lastMessage: Message,
  )

  private fun parseOpenAiMessages(raw: JSONArray, allowImages: Boolean): ParsedMessages {
    val systemParts = mutableListOf<String>()
    val turns = mutableListOf<Message>()
    val toolCallNamesById = mutableMapOf<String, String>()

    for (i in 0 until raw.length()) {
      val item = raw.optJSONObject(i) ?: continue
      val role = item.optString("role", "user").lowercase().trim()
      when (role) {
        "system", "developer" -> {
          val txt = extractTextOnly(item.opt("content"))
          if (txt.isNotBlank()) systemParts.add(txt)
        }
        "user" -> {
          val contents = extractContents(item.opt("content"), allowImages)
          turns.add(Message.user(contents))
        }
        "assistant", "model" -> {
          val text = extractTextOnly(item.opt("content"))
          val tcs = mutableListOf<ToolCall>()
          val tcArr = item.optJSONArray("tool_calls")
          if (tcArr != null) {
            for (j in 0 until tcArr.length()) {
              val tcObj = tcArr.optJSONObject(j) ?: continue
              val tcId = tcObj.optString("id", "")
              val fnObj = tcObj.optJSONObject("function") ?: continue
              val fnName = fnObj.optString("name", "").trim()
              if (fnName.isEmpty()) continue
              if (tcId.isNotEmpty()) toolCallNamesById[tcId] = fnName
              val argsMap = parseJsonArgumentsMap(fnObj.opt("arguments"))
              tcs.add(ToolCall(fnName, argsMap))
            }
          }
          turns.add(
            Message.model(
              contents = if (text.isNotEmpty()) Contents.of(text) else Contents.of(emptyList()),
              toolCalls = tcs,
            )
          )
        }
        "tool" -> {
          val tcId = item.optString("tool_call_id", "")
          val toolName = item.optString("name", "").ifBlank { toolCallNamesById[tcId] ?: "tool" }
          val contentStr = extractTextOnly(item.opt("content"))
          val parsedResp: Any = try {
            val trimmed = contentStr.trim()
            if (trimmed.startsWith("{")) jsonObjectToMap(JSONObject(trimmed))
            else mapOf("result" to contentStr)
          } catch (_: Exception) {
            mapOf("result" to contentStr)
          }
          turns.add(Message.tool(Contents.of(Content.ToolResponse(toolName, parsedResp))))
        }
      }
    }

    if (turns.isEmpty()) {
      return ParsedMessages(
        systemText = systemParts.joinToString("\n\n").ifBlank { null },
        history = emptyList(),
        lastMessage = Message.user("Привет"),
      )
    }

    val last = turns.removeAt(turns.lastIndex)
    return ParsedMessages(
      systemText = systemParts.joinToString("\n\n").ifBlank { null },
      history = turns,
      lastMessage = last,
    )
  }

  private fun extractTextOnly(rawContent: Any?): String {
    if (rawContent == null || rawContent === JSONObject.NULL) return ""
    if (rawContent is String) return rawContent
    if (rawContent is JSONArray) {
      val sb = StringBuilder()
      for (i in 0 until rawContent.length()) {
        val part = rawContent.optJSONObject(i) ?: continue
        if (part.optString("type") == "text") {
          val t = part.optString("text", "")
          if (t.isNotEmpty()) {
            if (sb.isNotEmpty()) sb.append('\n')
            sb.append(t)
          }
        }
      }
      return sb.toString()
    }
    return rawContent.toString()
  }

  private fun extractContents(rawContent: Any?, allowImages: Boolean): Contents {
    if (rawContent == null || rawContent === JSONObject.NULL) return Contents.of("")
    if (rawContent is String) return Contents.of(rawContent)
    if (rawContent !is JSONArray) return Contents.of(rawContent.toString())

    val list = mutableListOf<Content>()
    for (i in 0 until rawContent.length()) {
      val part = rawContent.optJSONObject(i) ?: continue
      when (part.optString("type")) {
        "text" -> {
          val t = part.optString("text", "")
          if (t.isNotEmpty()) list.add(Content.Text(t))
        }
        "image_url" -> {
          if (!allowImages) continue
          val urlStr = part.optJSONObject("image_url")?.optString("url", "") ?: ""
          val bytes = decodeDataUrlBytes(urlStr)
          if (bytes != null && bytes.isNotEmpty()) {
            list.add(Content.ImageBytes(bytes))
          }
        }
      }
    }
    if (list.isEmpty()) list.add(Content.Text(""))
    return Contents.of(list)
  }

  private fun decodeDataUrlBytes(dataUrl: String): ByteArray? {
    val trimmed = dataUrl.trim()
    if (!trimmed.startsWith("data:", ignoreCase = true)) return null
    val commaIdx = trimmed.indexOf(',')
    if (commaIdx < 0) return null
    val payload = trimmed.substring(commaIdx + 1)
    if (payload.isEmpty() || payload.length > 16 * 1024 * 1024) return null
    return try {
      Base64.decode(payload, Base64.DEFAULT)
    } catch (_: Exception) {
      null
    }
  }

  private fun parseJsonArgumentsMap(rawArgs: Any?): Map<String, Any?> {
    return try {
      val obj = when (rawArgs) {
        is JSONObject -> rawArgs
        is String -> if (rawArgs.trim().startsWith("{")) JSONObject(rawArgs) else JSONObject()
        else -> JSONObject()
      }
      jsonObjectToMap(obj)
    } catch (_: Exception) {
      emptyMap()
    }
  }

  private fun jsonObjectToMap(obj: JSONObject): Map<String, Any?> {
    val map = LinkedHashMap<String, Any?>()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      map[k] = jsonValueToKotlin(obj.opt(k))
    }
    return map
  }

  private fun jsonValueToKotlin(v: Any?): Any? = when (v) {
    null, JSONObject.NULL -> null
    is JSONObject -> jsonObjectToMap(v)
    is JSONArray -> (0 until v.length()).map { jsonValueToKotlin(v.opt(it)) }
    else -> v
  }

  private fun startForegroundForInference(context: Context, text: String) {
    try {
      val intent = Intent(context, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_START
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_LITERT)
        putExtra(AgentForegroundService.EXTRA_TEXT, text)
      }
      ContextCompat.startForegroundService(context, intent)
    } catch (_: Exception) {
    }
  }

  private fun stopForegroundForInference(context: Context) {
    try {
      val intent = Intent(context, AgentForegroundService::class.java).apply {
        action = AgentForegroundService.ACTION_STOP
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_LITERT)
      }
      context.startService(intent)
    } catch (_: Exception) {
    }
  }
}
