package ru.qualby.aezakamiai

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

object LlamaCppLocalEngine {
  private const val TAG = "AezakamiLlamaCpp"
  private const val IDLE_UNLOAD_MS = 5 * 60 * 1000L

  private val engineLock = Any()
  private val scheduler = Executors.newSingleThreadScheduledExecutor()
  private val generating = AtomicBoolean(false)
  private val activeRequestIdRef = AtomicReference<String?>(null)

  @Volatile private var nativeHandle: Long = 0L
  @Volatile private var loadedModelId: String? = null
  @Volatile private var loadedContextTokens: Int = 0
  @Volatile private var lastError: String? = null
  @Volatile private var idleUnloadTask: ScheduledFuture<*>? = null
  @Volatile private var stateListener: ((String) -> Unit)? = null

  @Volatile private var lastTokensPerSec: Double = 0.0
  @Volatile private var lastTtftMs: Long = 0L
  @Volatile private var lastDurationMs: Long = 0L
  @Volatile private var lastPromptTokens: Int = 0
  @Volatile private var lastOutputTokens: Int = 0
  @Volatile private var totalSessionRequests: Int = 0
  @Volatile private var totalSessionTokens: Int = 0

  fun setStateListener(listener: ((String) -> Unit)?) {
    stateListener = listener
  }

  fun isGeneratingNow(): Boolean = generating.get()

  fun getLoadedModelId(): String? = loadedModelId

  fun getLoadedBackendName(): String? = if (loadedModelId != null) "CPU · llama.cpp" else null

  fun getLoadedContextTokens(): Int = loadedContextTokens

  fun getLastError(): String? = lastError

  fun getTelemetryFields(): JSONObject {
    return JSONObject()
      .put("lastTokensPerSec", lastTokensPerSec)
      .put("lastTtftMs", lastTtftMs)
      .put("lastDurationMs", lastDurationMs)
      .put("lastPromptTokens", lastPromptTokens)
      .put("lastOutputTokens", lastOutputTokens)
      .put("totalSessionRequests", totalSessionRequests)
      .put("totalSessionTokens", totalSessionTokens)
  }

  private fun resolveDesiredContextTokens(
    context: Context,
    spec: LocalModelSpec,
    thermal: ThermalSnapshot,
  ): Int {
    val (availMem, totalMem) = LocalModelCatalog.getDeviceMemoryInfo(context)
    val highRam = totalMem >= 7_500_000_000L
    val safeForAuto8k =
      totalMem >= 9_000_000_000L &&
        availMem >= 4_200_000_000L &&
        spec.sizeBytes <= 3_000_000_000L
    val autoMax = if (spec.maxContextTokens >= 4096 && safeForAuto8k) {
      8192
    } else {
      minOf(spec.maxContextTokens, 4096)
    }
    val overrideCap = if (spec.maxContextTokens >= 4096 && highRam) 8192 else spec.maxContextTokens
    val overrideTok = LiteRtLocalEngine.getContextOverrideTokens(context)
    val requested = if (overrideTok > 0) minOf(overrideTok, overrideCap) else autoMax
    return minOf(requested, thermal.maxContextCap).coerceAtLeast(1024)
  }

  private fun resolveThreadCount(thermal: ThermalSnapshot): Int {
    val cores = Runtime.getRuntime().availableProcessors().coerceAtLeast(2)
    val base = when {
      cores >= 8 -> 6
      cores >= 6 -> 4
      else -> (cores - 1).coerceAtLeast(2)
    }
    return when (thermal.level) {
      "severe", "critical" -> minOf(base, 3)
      "moderate" -> minOf(base, 4)
      else -> base
    }
  }

  fun ensureModelLoaded(context: Context, modelId: String): Boolean {
    if (!LlamaCppNative.isAvailable()) {
      lastError = "Движок llama.cpp недоступен в этой сборке."
      return false
    }
    val spec = LocalModelCatalog.findSpec(context, modelId)
      ?: throw IllegalArgumentException("Модель не найдена: $modelId")
    if (spec.engine != LocalModelCatalog.ENGINE_LLAMA_CPP) {
      throw IllegalArgumentException("Модель ${spec.name} не относится к llama.cpp GGUF")
    }
    if (!LocalModelCatalog.isDownloaded(context, spec)) {
      throw IllegalStateException("Модель «${spec.name}» не скачана. Открой менеджер моделей и загрузи её.")
    }
    val thermal = LiteRtLocalEngine.getThermalSnapshot(context)
    if (thermal.blockInference) {
      throw IllegalStateException("Устройство перегрето. Подожди немного перед запуском локальной модели.")
    }

    val desiredCtx = resolveDesiredContextTokens(context, spec, thermal)
    val threads = resolveThreadCount(thermal)

    synchronized(engineLock) {
      if (nativeHandle != 0L && loadedModelId == spec.id && loadedContextTokens == desiredCtx) {
        scheduleIdleUnload()
        return true
      }

      // Enforce single-model-in-RAM invariant across BOTH engines
      LiteRtLocalEngine.unload("switch_to_llama_cpp")
      unloadLocked("switch_model")

      val modelFile = LocalModelCatalog.getModelFile(context, spec)
      val handle = LlamaCppNative.nativeLoadModel(
        modelFile.absolutePath,
        desiredCtx,
        threads,
        512,
      )
      if (handle == 0L) {
        lastError = "Не удалось загрузить GGUF «${spec.name}». Проверь файл и свободную память."
        stateListener?.invoke("model_load_failed")
        throw IllegalStateException(lastError)
      }

      nativeHandle = handle
      loadedModelId = spec.id
      loadedContextTokens = desiredCtx
      lastError = null
      scheduleIdleUnload()
      stateListener?.invoke("model_loaded")
      Log.i(TAG, "Loaded GGUF ${spec.id} (ctx=$desiredCtx, threads=$threads)")
      return true
    }
  }

  fun cancelActiveGeneration(requestId: String? = null) {
    if (requestId != null && activeRequestIdRef.get() != requestId) return
    val handle = nativeHandle
    if (handle != 0L) {
      LlamaCppNative.nativeCancel(handle)
    }
  }

  fun unload(reason: String = "manual") {
    synchronized(engineLock) {
      unloadLocked(reason)
    }
  }

  private fun unloadLocked(reason: String) {
    idleUnloadTask?.cancel(false)
    idleUnloadTask = null
    val handle = nativeHandle
    nativeHandle = 0L
    val hadModel = loadedModelId != null || handle != 0L
    loadedModelId = null
    loadedContextTokens = 0
    if (handle != 0L) {
      try {
        LlamaCppNative.nativeFreeModel(handle)
      } catch (_: Exception) {
      }
    }
    if (hadModel) {
      Log.i(TAG, "Unloaded GGUF model ($reason)")
      stateListener?.invoke("model_unloaded")
    }
  }

  private fun scheduleIdleUnload() {
    idleUnloadTask?.cancel(false)
    idleUnloadTask = scheduler.schedule({
      if (!generating.get()) {
        unload("idle_timeout")
      }
    }, IDLE_UNLOAD_MS, TimeUnit.MILLISECONDS)
  }

  fun onTrimMemory(level: Int) {
    if (generating.get()) return
    if (level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
      level >= ComponentCallbacks2.TRIM_MEMORY_COMPLETE
    ) {
      unload("trim_memory_$level")
    }
  }

  private fun setForegroundBusy(context: Context, active: Boolean, label: String = "") {
    try {
      val intent = Intent(context, AgentForegroundService::class.java).apply {
        action = if (active) AgentForegroundService.ACTION_START else AgentForegroundService.ACTION_STOP
        putExtra(AgentForegroundService.EXTRA_WORK, AgentForegroundService.WORK_LLAMA)
        if (active && label.isNotBlank()) putExtra(AgentForegroundService.EXTRA_TEXT, label)
      }
      if (active) {
        ContextCompat.startForegroundService(context, intent)
      } else {
        context.startService(intent)
      }
    } catch (_: Exception) {
    }
  }

  private fun buildToolSystemBlock(tools: JSONArray?): String {
    if (tools == null || tools.length() == 0) return ""
    val sb = StringBuilder()
    sb.append("\n\nЕсли можешь ответить сам, ответь текстом. Если для задачи нужен инструмент, вызови один из списка в формате <tool_call>{\"name\":\"имя\",\"arguments\":{}}</tool_call>. После результата продолжи задачу.\n")
    for (i in 0 until tools.length()) {
      val t = tools.optJSONObject(i) ?: continue
      val fn = t.optJSONObject("function") ?: t
      val name = fn.optString("name", "").trim()
      if (name.isEmpty()) continue
      val desc = fn.optString("description", "").replace("\n", " ").trim().take(180)
      sb.append("- ").append(name)
      val required = fn.optJSONObject("parameters")?.optJSONArray("required")
      if (required != null && required.length() > 0) {
        sb.append((0 until required.length()).joinToString(", ", "(", ")") { required.optString(it) })
      }
      if (desc.isNotEmpty()) sb.append(": ").append(desc)
      sb.append('\n')
    }
    return sb.toString()
  }

  private fun flattenContent(raw: Any?): String {
    return when (raw) {
      is String -> raw
      is JSONArray -> buildString {
        for (i in 0 until raw.length()) {
          val part = raw.optJSONObject(i) ?: continue
          if (part.optString("type") == "text") {
            if (isNotEmpty()) append('\n')
            append(part.optString("text", ""))
          }
        }
      }
      else -> raw?.toString() ?: ""
    }
  }

  fun runChatCompletion(
    context: Context,
    request: OpenAiChatRequest,
    cancelled: AtomicBoolean,
    sink: LocalStreamSink,
    requestId: String? = null,
  ): JSONObject {
    if (!generating.compareAndSet(false, true)) {
      throw IllegalStateException("Локальная модель уже занята генерацией. Дождись завершения или останови ответ.")
    }
    activeRequestIdRef.set(requestId)
    val startNs = System.nanoTime()
    val firstTokenNs = AtomicLong(0L)
    var fgStarted = false

    try {
      ensureModelLoaded(context, request.modelId)
      val handle = nativeHandle
      if (handle == 0L) throw IllegalStateException("GGUF модель не загружена.")

      val spec = LocalModelCatalog.findSpec(context, request.modelId)
      setForegroundBusy(context, true, "Локальная модель: ${spec?.name ?: request.modelId}")
      fgStarted = true

      val roles = mutableListOf<String>()
      val contents = mutableListOf<String>()
      val userTurns = mutableListOf<Int>()
      val toolNames = mutableMapOf<String, String>()
      val toolsBlock = buildToolSystemBlock(request.tools)
      var injectedTools = false

      for (i in 0 until request.messages.length()) {
        val m = request.messages.optJSONObject(i) ?: continue
        var role = m.optString("role", "user").lowercase().trim()
        var text = flattenContent(m.opt("content")).trim()

        if (role == "tool") {
          val tname = toolNames[m.optString("tool_call_id")] ?: m.optString("name", "tool")
          role = "user"
          text = "<tool_result name=\"$tname\">\n$text\n</tool_result>"
        } else if (role == "assistant") {
          val tcArr = m.optJSONArray("tool_calls")
          if (tcArr != null && tcArr.length() > 0) {
            val callText = buildString {
              if (text.isNotEmpty()) append(text).append('\n')
              for (j in 0 until tcArr.length()) {
                val tc = tcArr.optJSONObject(j) ?: continue
                val fn = tc.optJSONObject("function") ?: continue
                val callId = tc.optString("id", "")
                val fnName = fn.optString("name", "")
                if (callId.isNotEmpty() && fnName.isNotEmpty()) toolNames[callId] = fnName
                val callObj = JSONObject()
                  .put("name", fnName)
                  .put("arguments", try { JSONObject(fn.optString("arguments", "{}")) } catch (_: Exception) { JSONObject() })
                append("<tool_call>").append(callObj.toString()).append("</tool_call>\n")
              }
            }.trim()
            text = callText
          }
        }

        if (role == "system" && toolsBlock.isNotEmpty() && !injectedTools) {
          text += toolsBlock
          injectedTools = true
        }
        if (text.isEmpty()) continue
        if (m.optString("role") == "user" && !text.startsWith("<tool_result")) userTurns.add(roles.size)
        roles.add(role)
        contents.add(text)
      }

      if (toolsBlock.isNotEmpty() && !injectedTools) {
        roles.add(0, "system")
        contents.add(0, "Ты локальный AI-ассистент Aezakami.$toolsBlock")
        for (i in userTurns.indices) userTurns[i]++
      }

      val contextLimit = loadedContextTokens
      val temp = (request.temperature ?: 0.7).toFloat().coerceIn(0f, 2f)
      val maxOut = (request.maxTokens ?: 1536).coerceIn(64, (contextLimit / 2).coerceAtLeast(256))
      val inputLimit = contextLimit - maxOut - 64
      val lead = roles.indexOfFirst { it != "system" }.let { if (it < 0) roles.size else it }
      fun renderPrompt(from: Int): String = LlamaCppNative.nativeApplyChatTemplate(
        handle,
        (roles.take(lead) + roles.drop(from)).toTypedArray(),
        (contents.take(lead) + contents.drop(from)).toTypedArray(),
        true,
      )
      fun tokenCount(prompt: String): Int = LlamaCppNative.nativeCountPromptTokens(handle, prompt)
        .also { if (it <= 0) throw IllegalArgumentException("Не удалось измерить контекст модели.") }

      var prompt = renderPrompt(lead)
      var promptTokens = tokenCount(prompt)
      val lastUser = userTurns.lastOrNull() ?: lead
      if (promptTokens > inputLimit) {
        var low = 0
        var high = userTurns.lastIndex
        prompt = renderPrompt(lastUser)
        while (low < high) {
          val middle = (low + high) / 2
          val candidate = renderPrompt(userTurns[middle])
          if (tokenCount(candidate) <= inputLimit) {
            high = middle
            prompt = candidate
          } else {
            low = middle + 1
          }
        }
      }
      promptTokens = tokenCount(prompt)
      if (promptTokens > inputLimit) {
        // Leave the latest request and its tool exchange intact when only the
        // requested answer allowance needs to shrink on a small context.
        val remaining = contextLimit - promptTokens - 64
        if (remaining < 64) {
          throw IllegalArgumentException("Запрос и результаты инструментов не помещаются в контекст. Увеличь контекст или сократи ввод.")
        }
      }

      val fullContent = StringBuilder()
      val fullReasoning = StringBuilder()
      val streamParser = ThinkStreamSplitter(
        onReasoning = { delta ->
          if (delta.isNotEmpty()) {
            fullReasoning.append(delta)
            sink.onReasoningDelta(delta)
          }
        },
        onContent = { delta ->
          if (delta.isNotEmpty()) {
            fullContent.append(delta)
            sink.onContentDelta(delta)
          }
        },
      )

      val generatedCount = LlamaCppNative.nativeGenerate(
        handle,
        prompt,
        minOf(maxOut, contextLimit - promptTokens - 64),
        temp,
        0.95f,
        40,
        object : LlamaCppNative.TokenCallback {
          override fun onToken(piece: String): Boolean {
            if (cancelled.get()) return false
            firstTokenNs.compareAndSet(0L, System.nanoTime())
            streamParser.push(piece)
            return !cancelled.get()
          }
        },
      )
      streamParser.finish()

      if (generatedCount < 0 && !cancelled.get()) {
        throw IllegalStateException("Ошибка генерации llama.cpp (код $generatedCount)")
      }

      val endNs = System.nanoTime()
      val durationMs = ((endNs - startNs) / 1_000_000L).coerceAtLeast(1L)
      val ttftMs = if (firstTokenNs.get() > 0L) ((firstTokenNs.get() - startNs) / 1_000_000L).coerceAtLeast(1L) else durationMs
      val genMs = if (firstTokenNs.get() > 0L) ((endNs - firstTokenNs.get()) / 1_000_000L).coerceAtLeast(1L) else durationMs
      val outTok = generatedCount.coerceAtLeast(0)

      lastDurationMs = durationMs
      lastTtftMs = ttftMs
      lastPromptTokens = promptTokens
      lastOutputTokens = outTok
      lastTokensPerSec = if (outTok > 0) (outTok * 1000.0) / genMs else 0.0
      totalSessionRequests += 1
      totalSessionTokens += outTok
      stateListener?.invoke("generation_done")

      return JSONObject()
        .put("content", fullContent.toString())
        .put("reasoning", fullReasoning.toString())
        .put("promptTokens", promptTokens)
        .put("outputTokens", outTok)
        .put("tokensPerSec", lastTokensPerSec)
        .put("ttftMs", ttftMs)
        .put("durationMs", durationMs)
        .put("backend", "CPU · llama.cpp")
        .put("contextLimit", loadedContextTokens)
        .put("finishReason", if (cancelled.get()) "length" else "stop")
    } finally {
      if (fgStarted) setForegroundBusy(context, false)
      activeRequestIdRef.set(null)
      generating.set(false)
      scheduleIdleUnload()
    }
  }

  /**
   * Splits streaming `<think>...</think>` reasoning tags into reasoning vs content deltas.
   */
  private class ThinkStreamSplitter(
    private val onReasoning: (String) -> Unit,
    private val onContent: (String) -> Unit,
  ) {
    private var inThink = false
    private val buf = StringBuilder()

    fun push(chunk: String) {
      if (chunk.isEmpty()) return
      buf.append(chunk)
      drain(flushAll = false)
    }

    fun finish() {
      drain(flushAll = true)
    }

    private fun drain(flushAll: Boolean) {
      while (buf.isNotEmpty()) {
        val text = buf.toString()
        if (!inThink) {
          val openIdx = text.indexOf("<think>")
          if (openIdx >= 0) {
            if (openIdx > 0) onContent(text.substring(0, openIdx))
            buf.delete(0, openIdx + "<think>".length)
            inThink = true
            continue
          }
          if (!flushAll) {
            val safeKeep = partialTagSuffixLength(text, "<think>")
            val emitLen = text.length - safeKeep
            if (emitLen > 0) {
              onContent(text.substring(0, emitLen))
              buf.delete(0, emitLen)
            }
            return
          }
          onContent(text)
          buf.setLength(0)
          return
        } else {
          val closeIdx = text.indexOf("</think>")
          if (closeIdx >= 0) {
            if (closeIdx > 0) onReasoning(text.substring(0, closeIdx))
            buf.delete(0, closeIdx + "</think>".length)
            inThink = false
            continue
          }
          if (!flushAll) {
            val safeKeep = partialTagSuffixLength(text, "</think>")
            val emitLen = text.length - safeKeep
            if (emitLen > 0) {
              onReasoning(text.substring(0, emitLen))
              buf.delete(0, emitLen)
            }
            return
          }
          onReasoning(text)
          buf.setLength(0)
          return
        }
      }
    }

    private fun partialTagSuffixLength(text: String, tag: String): Int {
      val maxCheck = minOf(text.length, tag.length - 1)
      for (len in maxCheck downTo 1) {
        if (text.endsWith(tag.substring(0, len))) return len
      }
      return 0
    }
  }
}
