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
import java.util.concurrent.atomic.AtomicReference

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
  private const val IDLE_UNLOAD_MS = 5 * 60 * 1000L

  private val engineLock = Any()
  private val scheduler = Executors.newSingleThreadScheduledExecutor()
  private val generating = AtomicBoolean(false)
  private val activeConversationRef = AtomicReference<Conversation?>(null)

  @Volatile private var engine: Engine? = null
  @Volatile private var loadedModelId: String? = null
  @Volatile private var loadedBackendName: String? = null
  @Volatile private var loadedContextTokens: Int = 0
  @Volatile private var loadedWithVision: Boolean = false
  @Volatile private var lastError: String? = null
  @Volatile private var idleUnloadTask: ScheduledFuture<*>? = null
  @Volatile private var stateListener: ((String) -> Unit)? = null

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

  fun getThermalSnapshot(context: Context): ThermalSnapshot {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return ThermalSnapshot("none", "Норма", 4096, false)
    }
    return try {
      val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
      when (pm?.currentThermalStatus ?: PowerManager.THERMAL_STATUS_NONE) {
        PowerManager.THERMAL_STATUS_NONE -> ThermalSnapshot("none", "Норма", 4096, false)
        PowerManager.THERMAL_STATUS_LIGHT -> ThermalSnapshot("light", "Тёплый", 4096, false)
        PowerManager.THERMAL_STATUS_MODERATE -> ThermalSnapshot("moderate", "Нагрев", 2048, false)
        PowerManager.THERMAL_STATUS_SEVERE -> ThermalSnapshot("severe", "Сильный нагрев", 1024, false)
        PowerManager.THERMAL_STATUS_CRITICAL,
        PowerManager.THERMAL_STATUS_EMERGENCY,
        PowerManager.THERMAL_STATUS_SHUTDOWN -> ThermalSnapshot("critical", "Перегрев", 512, true)
        else -> ThermalSnapshot("none", "Норма", 4096, false)
      }
    } catch (_: Exception) {
      ThermalSnapshot("none", "Норма", 4096, false)
    }
  }

  fun getStatusJson(context: Context): JSONObject {
    val thermal = getThermalSnapshot(context)
    val (availMem, totalMem) = LocalModelCatalog.getDeviceMemoryInfo(context)
    val soc = LocalModelCatalog.detectSocModel()
    return JSONObject()
      .put("loadedModelId", loadedModelId ?: JSONObject.NULL)
      .put("loadedBackend", loadedBackendName ?: JSONObject.NULL)
      .put("loadedContextTokens", loadedContextTokens)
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
      .put("lastError", lastError ?: JSONObject.NULL)
  }

  fun cancelActiveGeneration() {
    try {
      activeConversationRef.get()?.cancelProcess()
    } catch (_: Exception) {
    }
  }

  fun unload(reason: String = "manual") {
    cancelIdleTimer()
    synchronized(engineLock) {
      val current = engine
      engine = null
      loadedModelId = null
      loadedBackendName = null
      loadedContextTokens = 0
      loadedWithVision = false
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
    when {
      level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> {
        cancelActiveGeneration()
        unload("trim_critical")
      }
      level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
        level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN ||
        level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND -> {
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

    if (thermal.level == "severe") {
      return if (spec.prefersNpu && hasNpuHw) listOf(npu, cpu, gpu) else listOf(cpu, gpu)
    }

    return when (pref) {
      "npu" -> listOf(npu, gpu, cpu)
      "gpu" -> listOf(gpu, cpu)
      "cpu" -> listOf(cpu)
      else -> {
        // Auto: try Hexagon NPU first for NPU-compiled models on Snapdragon 8 Elite/Gen3,
        // otherwise GPU -> CPU (with NPU fallback if model is NPU-only).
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

    val targetContext = minOf(spec.maxContextTokens, thermal.maxContextCap).coerceAtLeast(512)

    synchronized(engineLock) {
      cancelIdleTimer()
      val existing = engine
      if (existing != null &&
        loadedModelId == spec.id &&
        loadedContextTokens <= targetContext &&
        (thermal.level != "severe" || loadedContextTokens <= 1024)
      ) {
        return existing to spec
      }

      // Enforce at most 1 primary model loaded in RAM at any time
      if (existing != null) {
        engine = null
        loadedModelId = null
        loadedBackendName = null
        loadedContextTokens = 0
        loadedWithVision = false
        try {
          existing.close()
        } catch (_: Exception) {
        }
        System.gc()
      }

      val cacheDir = File(context.cacheDir, "litertlm_cache").apply { mkdirs() }.absolutePath
      val chain = buildBackendFallbackChain(context, spec, thermal)
      val errors = mutableListOf<String>()

      for ((backendLabel, backendObj) in chain) {
        val tryVisionModes = if (spec.supportsVision) listOf(true, false) else listOf(false)
        for (enableVision in tryVisionModes) {
          var candidate: Engine? = null
          try {
            val config = EngineConfig(
              modelPath = modelFile.absolutePath,
              backend = backendObj,
              visionBackend = if (enableVision) Backend.GPU() else null,
              maxNumTokens = targetContext,
              maxNumImages = if (enableVision) 2 else null,
              cacheDir = cacheDir,
            )
            candidate = Engine(config)
            candidate.initialize()
            engine = candidate
            loadedModelId = spec.id
            loadedBackendName = backendLabel
            loadedContextTokens = targetContext
            loadedWithVision = enableVision
            lastError = null
            stateListener?.invoke("model_loaded:${spec.id}:$backendLabel")
            return candidate to spec
          } catch (t: Throwable) {
            Log.w(TAG, "Backend $backendLabel (vision=$enableVision) failed for ${spec.id}: ${t.message}")
            errors.add("$backendLabel${if (enableVision) "+vision" else ""}: ${t.message ?: t.javaClass.simpleName}")
            try {
              candidate?.close()
            } catch (_: Exception) {
            }
          }
        }
      }

      val summary = "Не удалось запустить ${spec.name} ни на одном ускорителе (${errors.joinToString("; ")})"
      lastError = summary
      stateListener?.invoke("model_load_error")
      throw IllegalStateException(summary)
    }
  }

  fun runChatCompletion(
    context: Context,
    request: OpenAiChatRequest,
    cancelled: AtomicBoolean,
    sink: LocalStreamSink,
  ): JSONObject {
    val (activeEngine, spec) = ensureModelLoaded(context, request.modelId)

    if (!generating.compareAndSet(false, true)) {
      throw IllegalStateException("Локальная модель уже обрабатывает другой запрос. Дождись окончания или останови генерацию.")
    }

    startForegroundForInference(context, "Локальная генерация: ${spec.name} (${loadedBackendName ?: "CPU"})")
    stateListener?.invoke("inference_started")

    var conversation: Conversation? = null
    try {
      val parsed = parseOpenAiMessages(request.messages, allowImages = loadedWithVision)
      val toolProviders = buildOpenApiTools(request.tools)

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
      val maxOut = request.maxTokens?.coerceIn(64, loadedContextTokens.coerceAtLeast(256))

      val convConfig = ConversationConfig(
        systemInstruction = parsed.systemText?.takeIf { it.isNotBlank() }?.let { Contents.of(it) },
        initialMessages = parsed.history,
        tools = toolProviders,
        samplerConfig = SamplerConfig(
          topK = 40,
          topP = 0.95,
          temperature = temp,
        ),
        automaticToolCalling = false,
        maxOutputToken = maxOut,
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
                accumulatedReasoning.append(chText)
                sink.onReasoningDelta(chText)
              }
            }
          }

          val textChunk = message.contents.toString()
          if (textChunk.isNotEmpty()) {
            accumulatedText.append(textChunk)
            sink.onContentDelta(textChunk)
          }

          if (message.toolCalls.isNotEmpty()) {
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

      conversation.sendMessageStream(parsed.lastMessage, callback, extraContext = extraContext)

      while (!latch.await(150, TimeUnit.MILLISECONDS)) {
        if (cancelled.get()) {
          try {
            conversation.cancelProcess()
          } catch (_: Exception) {
          }
          break
        }
      }

      val err = streamErr.get()
      if (err != null && !cancelled.get()) {
        throw err
      }

      return JSONObject()
        .put("content", accumulatedText.toString())
        .put("reasoning", accumulatedReasoning.toString())
        .put("finishReason", finishReasonRef.get())
        .put("toolCallCount", collectedToolCalls.size)
        .put("backend", loadedBackendName ?: "CPU")
    } finally {
      activeConversationRef.set(null)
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

  private fun buildOpenApiTools(toolsArr: JSONArray?): List<ToolProvider> {
    if (toolsArr == null || toolsArr.length() == 0) return emptyList()
    val providers = mutableListOf<ToolProvider>()
    for (i in 0 until toolsArr.length()) {
      val item = toolsArr.optJSONObject(i) ?: continue
      if (item.optString("type", "function") != "function") continue
      val fn = item.optJSONObject("function") ?: continue
      val name = fn.optString("name", "").trim()
      if (name.isEmpty()) continue
      val descObj = JSONObject()
        .put("name", name)
        .put("description", fn.optString("description", ""))
      val params = fn.optJSONObject("parameters")
      if (params != null) {
        descObj.put("parameters", params)
      }
      val descJson = descObj.toString()
      try {
        providers.add(
          tool(
            object : OpenApiTool {
              override fun getToolDescriptionJsonString(): String = descJson
              override fun execute(paramsJsonString: String): String = "{\"status\":\"delegated\"}"
            }
          )
        )
      } catch (e: Exception) {
        Log.w(TAG, "Skipping tool $name for LiteRT-LM: ${e.message}")
      }
    }
    return providers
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
      }
      context.startService(intent)
    } catch (_: Exception) {
    }
  }
}
