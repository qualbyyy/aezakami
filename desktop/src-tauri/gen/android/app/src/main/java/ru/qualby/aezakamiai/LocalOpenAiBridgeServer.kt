package ru.qualby.aezakamiai

import android.content.Context
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.EmbeddingEngine
import com.google.ai.edge.litertlm.EmbeddingEngineConfig
import com.google.ai.edge.litertlm.EmbeddingOptions
import com.google.ai.edge.litertlm.InputData
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.util.Log
import com.google.ai.edge.litertlm.ToolCall
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight loopback-only (127.0.0.1) OpenAI-compatible HTTP/SSE server
 * exposing LiteRT-LM models to the shared AezakamiAI chat & agent harness.
 */
class LocalOpenAiBridgeServer(private val appContext: Context) {
  companion object {
    private const val TAG = "AezakamiLocalBridge"
    private const val MAX_BODY_BYTES = 16 * 1024 * 1024
    private const val MAX_MEDIA_BYTES = 24L * 1024 * 1024
  }

  val authToken: String = generateToken()
  @Volatile private var serverSocket: ServerSocket? = null
  @Volatile private var boundPort: Int = 0
  private val running = AtomicBoolean(false)
  private val workers = Executors.newCachedThreadPool()

  private val pickedMedia = ConcurrentHashMap<String, Uri>()
  private val modelWork = AtomicBoolean(false)

  fun registerPickedMedia(uris: List<Uri>): JSONArray {
    pickedMedia.clear()
    val result = JSONArray()
    if (uris.isEmpty() || !start()) return result
    for (uri in uris) {
      if (uri.scheme != "content") continue
      val token = UUID.randomUUID().toString()
      pickedMedia[token] = uri
      result.put(token)
    }
    return result
  }

  private fun handlePickedMedia(output: OutputStream, token: String) {
    val uri = pickedMedia.remove(token)
    if (uri == null) {
      sendJson(output, 404, "Not Found", JSONObject().put("error", "Media selection expired"))
      return
    }
    val resolver = appContext.contentResolver
    val mime = resolver.getType(uri)?.lowercase().orEmpty()
    if (!Regex("^(image|video)/[a-z0-9.+_-]+$").matches(mime)) {
      sendJson(output, 415, "Unsupported Media Type", JSONObject().put("error", "Unsupported media"))
      return
    }
    var name = "media." + (MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: "bin")
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) {
        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (column >= 0) name = cursor.getString(column)?.take(180) ?: name
        val size = cursor.getColumnIndex(OpenableColumns.SIZE)
        if (size >= 0 && cursor.getLong(size) > MAX_MEDIA_BYTES) {
          sendJson(output, 413, "Payload Too Large", JSONObject().put("error", "Media exceeds 24 MiB"))
          return
        }
      }
    }
    val input = resolver.openInputStream(uri)
    if (input == null) {
      sendJson(output, 404, "Not Found", JSONObject().put("error", "Cannot open picked media"))
      return
    }
    input.use {
      val headers = "HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n" +
        "Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: X-Media-Name\r\n" +
        "Content-Type: $mime\r\nX-Media-Name: ${Uri.encode(name)}\r\n\r\n"
      output.write(headers.toByteArray(Charsets.US_ASCII))
      val buffer = ByteArray(64 * 1024)
      var remaining = MAX_MEDIA_BYTES + 1
      while (remaining > 0) {
        val read = it.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
        if (read < 0) break
        output.write(buffer, 0, read)
        remaining -= read
      }
      output.flush()
    }
  }

  fun start(): Boolean {
    if (running.get() && boundPort > 0) return true
    return try {
      val ss = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
      serverSocket = ss
      boundPort = ss.localPort
      running.set(true)
      workers.execute { acceptLoop(ss) }
      true
    } catch (e: Exception) {
      Log.e(TAG, "Failed to start local OpenAI bridge", e)
      false
    }
  }

  fun stop() {
    pickedMedia.clear()
    running.set(false)
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    serverSocket = null
    boundPort = 0
  }

  fun getBaseUrl(): String {
    if (boundPort <= 0) start()
    return if (boundPort > 0) "http://127.0.0.1:$boundPort/v1" else ""
  }

  private fun acceptLoop(ss: ServerSocket) {
    while (running.get()) {
      try {
        val client = ss.accept()
        workers.execute { handleClient(client) }
      } catch (_: Exception) {
        if (!running.get()) break
      }
    }
  }

  private fun handleClient(socket: Socket) {
    socket.use { sock ->
      try {
        sock.soTimeout = 15_000
        val input = BufferedInputStream(sock.getInputStream())
        val output = BufferedOutputStream(sock.getOutputStream())

        val requestLine = readLineAscii(input) ?: return
        val parts = requestLine.split(' ')
        if (parts.size < 2) {
          sendJson(output, 400, "Bad Request", JSONObject().put("error", "Malformed request"))
          return
        }
        val method = parts[0].uppercase()
        val rawPath = parts[1].substringBefore('?')

        val headers = mutableMapOf<String, String>()
        while (true) {
          val line = readLineAscii(input) ?: break
          if (line.isEmpty()) break
          val idx = line.indexOf(':')
          if (idx > 0) {
            headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
          }
        }

        if (method == "OPTIONS") {
          sendCorsPreflight(output)
          return
        }

        val authHeader = headers["authorization"] ?: ""
        if (authHeader != "Bearer $authToken") {
          sendJson(
            output,
            401,
            "Unauthorized",
            JSONObject().put("error", JSONObject().put("message", "Unauthorized local bridge request")),
          )
          return
        }

        if (method == "GET" && rawPath.startsWith("/v1/picked-media/")) {
          handlePickedMedia(output, rawPath.substringAfterLast('/'))
          return
        }

        if (method == "GET" && (rawPath == "/v1/models" || rawPath == "/models")) {
          handleModels(output)
          return
        }

        if (method == "POST" && rawPath == "/v1/embeddings") {
          val length = headers["content-length"]?.toIntOrNull() ?: 0
          if (length !in 1..(256 * 1024)) {
            sendJson(output, 413, "Payload Too Large", JSONObject().put("error", "Слишком много текста для индекса"))
            return
          }
          handleEmbeddings(output, String(readExactBytes(input, length), Charsets.UTF_8))
          return
        }

        if (method == "POST" && (rawPath == "/v1/chat/completions" || rawPath == "/chat/completions")) {
          val contentLen = headers["content-length"]?.toIntOrNull() ?: 0
          if (contentLen <= 0 || contentLen > MAX_BODY_BYTES) {
            sendJson(output, 413, "Payload Too Large", JSONObject().put("error", "Invalid body size"))
            return
          }
          val bodyBytes = readExactBytes(input, contentLen)
          sock.soTimeout = 0 // disable read timeout while streaming response
          if (!modelWork.compareAndSet(false, true)) {
            sendJson(output, 409, "Conflict", JSONObject().put("error", "Локальная модель уже занята"))
            return
          }
          try {
            handleChatCompletions(sock, output, String(bodyBytes, Charsets.UTF_8))
          } finally {
            modelWork.set(false)
          }
          return
        }

        sendJson(output, 404, "Not Found", JSONObject().put("error", "Endpoint not found"))
      } catch (e: Exception) {
        Log.w(TAG, "Bridge client error: ${e.message}")
      }
    }
  }

  private fun handleEmbeddings(output: OutputStream, body: String) {
    val inputs = runCatching { JSONObject(body).getJSONArray("input") }.getOrNull()
    if (inputs == null || inputs.length() !in 1..97 || (0 until inputs.length()).any {
        val text = inputs.opt(it)
        text !is String || text.isBlank() || text.length > 900
      }) {
      sendJson(output, 400, "Bad Request", JSONObject().put("error", "Некорректный текст для индекса"))
      return
    }
    val spec = LocalModelCatalog.findSpec(appContext, "embeddinggemma-270m")
    val file = spec?.let { LocalModelCatalog.getModelFile(appContext, it) }
    if (spec == null || file?.isFile != true) {
      sendJson(output, 409, "Conflict", JSONObject().put("error", "Скачай EmbeddingGemma в локальных моделях"))
      return
    }
    if (!modelWork.compareAndSet(false, true)) {
      sendJson(output, 409, "Conflict", JSONObject().put("error", "Локальная модель уже занята"))
      return
    }
    try {
      check(!LiteRtLocalEngine.isGeneratingNow() && !LlamaCppLocalEngine.isGeneratingNow()) {
        "Подожди, пока локальная модель закончит ответ"
      }
      val backend = if (spec.prefersNpu) Backend.NPU(nativeLibraryDir = appContext.applicationInfo.nativeLibraryDir)
        else Backend.CPU(threadCount = 2)
      val config = EmbeddingEngineConfig(modelPath = file.absolutePath, backend = backend)
      val options = EmbeddingOptions(normalize = true, outputSize = 128)
      val vectors = JSONArray()
      EmbeddingEngine(config).use { engine ->
        engine.initialize()
        for (index in 0 until inputs.length()) {
          val vector = engine.computeEmbedding(listOf(InputData.Text(inputs.getString(index))), options).embedding
          val values = JSONArray()
          vector.forEach { value -> values.put(value.toDouble()) }
          vectors.put(values)
        }
      }
      sendJson(output, 200, "OK", JSONObject().put("vectors", vectors))
    } catch (error: Exception) {
      Log.w(TAG, "Local embedding engine failed", error)
      sendJson(output, 500, "Internal Server Error", JSONObject().put("error", "Локальный поиск не смог обработать текст"))
    } catch (error: LinkageError) {
      Log.w(TAG, "Local embedding engine unavailable", error)
      sendJson(output, 503, "Service Unavailable", JSONObject().put("error", "Движок EmbeddingGemma недоступен"))
    } finally {
      modelWork.set(false)
    }
  }

  private fun handleModels(output: OutputStream) {
    val models = LocalModelCatalog.getDownloadedChatModels(appContext)
    val dataArr = JSONArray()
    val nowSec = System.currentTimeMillis() / 1000L
    for (m in models) {
      dataArr.put(
        JSONObject()
          .put("id", m.id)
          .put("object", "model")
          .put("created", nowSec)
          .put("owned_by", m.engine)
      )
    }
    sendJson(
      output,
      200,
      "OK",
      JSONObject()
        .put("object", "list")
        .put("data", dataArr),
    )
  }

  private fun handleChatCompletions(socket: Socket, output: OutputStream, bodyStr: String) {
    val reqJson = try {
      JSONObject(bodyStr)
    } catch (_: Exception) {
      sendJson(output, 400, "Bad Request", JSONObject().put("error", JSONObject().put("message", "Invalid JSON")))
      return
    }

    val modelId = reqJson.optString("model", "").trim()
    val messages = reqJson.optJSONArray("messages") ?: JSONArray()
    val tools = reqJson.optJSONArray("tools")
    val stream = reqJson.optBoolean("stream", true)
    val temperature = if (reqJson.has("temperature") && !reqJson.isNull("temperature")) {
      reqJson.optDouble("temperature", 0.7)
    } else {
      null
    }
    val maxTokens = if (reqJson.has("max_tokens") && !reqJson.isNull("max_tokens")) {
      reqJson.optInt("max_tokens", 0).takeIf { it > 0 }
    } else {
      null
    }
    val reasoningEffort = reqJson.optString("reasoning_effort", "").ifBlank { null }

    val chatReq = OpenAiChatRequest(
      modelId = modelId,
      messages = messages,
      tools = tools,
      temperature = temperature,
      maxTokens = maxTokens,
      reasoningEffort = reasoningEffort,
      stream = stream,
    )

    val completionId = "chatcmpl-${UUID.randomUUID().toString().replace("-", "").take(16)}"
    val created = System.currentTimeMillis() / 1000L
    val cancelled = AtomicBoolean(false)
    val targetSpec = LocalModelCatalog.findSpec(appContext, modelId)
    val useLlamaCpp = targetSpec?.engine == LocalModelCatalog.ENGINE_LLAMA_CPP

    fun cancelThisRequest() {
      if (useLlamaCpp) {
        LlamaCppLocalEngine.cancelActiveGeneration(completionId)
      } else {
        LiteRtLocalEngine.cancelActiveGeneration(completionId)
      }
    }

    // Watch socket EOF on a lightweight reader so aborting non-streaming OR idle SSE cancels ONLY this request
    val watchRunning = AtomicBoolean(true)
    workers.execute {
      try {
        while (watchRunning.get() && !socket.isClosed && !cancelled.get()) {
          val b = socket.getInputStream().read()
          if (b == -1) {
            cancelled.set(true)
            cancelThisRequest()
            break
          }
        }
      } catch (_: Exception) {
        if (watchRunning.get() && !cancelled.get()) {
          cancelled.set(true)
          cancelThisRequest()
        }
      }
    }

    if (!stream) {
      try {
        val collectedCalls = mutableListOf<ToolCall>()
        val nonStreamSink = object : LocalStreamSink {
          override fun onReasoningDelta(delta: String) {}
          override fun onContentDelta(delta: String) {}
          override fun onToolCalls(toolCalls: List<ToolCall>) {
            collectedCalls.addAll(toolCalls)
          }
        }
        val result = if (useLlamaCpp) {
          LlamaCppLocalEngine.runChatCompletion(
            appContext,
            chatReq,
            cancelled,
            nonStreamSink,
            requestId = completionId,
          )
        } else {
          LiteRtLocalEngine.runChatCompletion(
            appContext,
            chatReq,
            cancelled,
            nonStreamSink,
            requestId = completionId,
          )
        }
        if (cancelled.get()) return
        val msgObj = JSONObject()
          .put("role", "assistant")
          .put("content", result.optString("content", ""))
        val reasoning = result.optString("reasoning", "")
        if (reasoning.isNotEmpty()) {
          msgObj.put("reasoning_content", reasoning)
        }
        if (collectedCalls.isNotEmpty()) {
          msgObj.put("tool_calls", buildToolCallsJson(collectedCalls))
        }
        val pTok = result.optInt("promptTokens", 0)
        val cTok = result.optInt("outputTokens", 0)
        val resp = JSONObject()
          .put("id", completionId)
          .put("object", "chat.completion")
          .put("created", created)
          .put("model", modelId)
          .put(
            "choices",
            JSONArray().put(
              JSONObject()
                .put("index", 0)
                .put("message", msgObj)
                .put("finish_reason", result.optString("finishReason", "stop"))
            )
          )
          .put(
            "usage",
            JSONObject()
              .put("prompt_tokens", pTok)
              .put("completion_tokens", cTok)
              .put("total_tokens", pTok + cTok)
          )
          .put(
            "aez_metrics",
            JSONObject()
              .put("tokens_per_sec", result.optDouble("tokensPerSec", 0.0))
              .put("ttft_ms", result.optLong("ttftMs", 0L))
              .put("duration_ms", result.optLong("durationMs", 0L))
              .put("backend", result.optString("backend", "CPU"))
              .put("context_limit", result.optInt("contextLimit", 4096))
          )
        sendJson(output, 200, "OK", resp)
      } catch (e: Exception) {
        sendJson(
          output,
          500,
          "Internal Server Error",
          JSONObject().put("error", JSONObject().put("message", e.message ?: "Ошибка локальной модели")),
        )
      } finally {
        watchRunning.set(false)
      }
      return
    }

    // Streaming SSE response
    var headersSent = false
    val writeLock = Any()

    fun ensureSseHeaders() {
      if (headersSent) return
      headersSent = true
      val hdr = buildString {
        append("HTTP/1.1 200 OK\r\n")
        append("Content-Type: text/event-stream; charset=utf-8\r\n")
        append("Cache-Control: no-cache\r\n")
        append("Connection: close\r\n")
        append("Access-Control-Allow-Origin: *\r\n")
        append("\r\n")
      }
      output.write(hdr.toByteArray(Charsets.UTF_8))
      output.flush()
    }

    fun writeSseEvent(json: JSONObject) {
      synchronized(writeLock) {
        if (cancelled.get()) return
        try {
          ensureSseHeaders()
          output.write("data: ${json}\n\n".toByteArray(Charsets.UTF_8))
          output.flush()
        } catch (_: Exception) {
          cancelled.set(true)
          cancelThisRequest()
        }
      }
    }

    try {
      // Send initial role chunk immediately once model starts so clients know stream is alive
      val toolIndexCounter = intArrayOf(0)
      val sseSink = object : LocalStreamSink {
        override fun onReasoningDelta(delta: String) {
          writeSseEvent(
            buildSseChunk(
              completionId,
              created,
              modelId,
              JSONObject().put("reasoning_content", delta),
              null,
            )
          )
        }

        override fun onContentDelta(delta: String) {
          writeSseEvent(
            buildSseChunk(
              completionId,
              created,
              modelId,
              JSONObject().put("content", delta),
              null,
            )
          )
        }

        override fun onToolCalls(toolCalls: List<ToolCall>) {
          val arr = JSONArray()
          for (tc in toolCalls) {
            val idx = toolIndexCounter[0]++
            arr.put(
              JSONObject()
                .put("index", idx)
                .put("id", "call_local_${idx}_${System.nanoTime() % 100000}")
                .put("type", "function")
                .put(
                  "function",
                  JSONObject()
                    .put("name", tc.name)
                    .put("arguments", mapToJsonObject(tc.arguments).toString())
                )
            )
          }
          writeSseEvent(
            buildSseChunk(
              completionId,
              created,
              modelId,
              JSONObject().put("tool_calls", arr),
              null,
            )
          )
        }
      }
      val result = if (useLlamaCpp) {
        LlamaCppLocalEngine.runChatCompletion(
          appContext,
          chatReq,
          cancelled,
          sseSink,
          requestId = completionId,
        )
      } else {
        LiteRtLocalEngine.runChatCompletion(
          appContext,
          chatReq,
          cancelled,
          sseSink,
          requestId = completionId,
        )
      }

      if (!cancelled.get()) {
        val pTok = result.optInt("promptTokens", 0)
        val cTok = result.optInt("outputTokens", 0)
        val finalChunk = buildSseChunk(
          completionId,
          created,
          modelId,
          JSONObject(),
          result.optString("finishReason", "stop"),
        )
          .put(
            "usage",
            JSONObject()
              .put("prompt_tokens", pTok)
              .put("completion_tokens", cTok)
              .put("total_tokens", pTok + cTok)
          )
          .put(
            "aez_metrics",
            JSONObject()
              .put("tokens_per_sec", result.optDouble("tokensPerSec", 0.0))
              .put("ttft_ms", result.optLong("ttftMs", 0L))
              .put("duration_ms", result.optLong("durationMs", 0L))
              .put("backend", result.optString("backend", "CPU"))
              .put("context_limit", result.optInt("contextLimit", 4096))
          )
        writeSseEvent(finalChunk)
        synchronized(writeLock) {
          ensureSseHeaders()
          output.write("data: [DONE]\n\n".toByteArray(Charsets.UTF_8))
          output.flush()
        }
      }
    } catch (e: Exception) {
      if (!headersSent) {
        sendJson(
          output,
          500,
          "Internal Server Error",
          JSONObject().put("error", JSONObject().put("message", e.message ?: "Ошибка локальной модели")),
        )
      } else if (!cancelled.get()) {
        writeSseEvent(
          JSONObject().put("error", JSONObject().put("message", e.message ?: "Ошибка генерации"))
        )
        try {
          output.write("data: [DONE]\n\n".toByteArray(Charsets.UTF_8))
          output.flush()
        } catch (_: Exception) {
        }
      }
    } finally {
      watchRunning.set(false)
      try {
        if (!socket.isClosed) socket.shutdownOutput()
      } catch (_: Exception) {
      }
    }
  }

  private fun buildSseChunk(
    id: String,
    created: Long,
    model: String,
    delta: JSONObject,
    finishReason: String?,
  ): JSONObject {
    return JSONObject()
      .put("id", id)
      .put("object", "chat.completion.chunk")
      .put("created", created)
      .put("model", model)
      .put(
        "choices",
        JSONArray().put(
          JSONObject()
            .put("index", 0)
            .put("delta", delta)
            .put("finish_reason", finishReason ?: JSONObject.NULL)
        )
      )
  }

  private fun buildToolCallsJson(calls: List<ToolCall>): JSONArray {
    val arr = JSONArray()
    calls.forEachIndexed { idx, tc ->
      arr.put(
        JSONObject()
          .put("id", "call_local_${idx}_${System.nanoTime() % 100000}")
          .put("type", "function")
          .put(
            "function",
            JSONObject()
              .put("name", tc.name)
              .put("arguments", mapToJsonObject(tc.arguments).toString())
          )
      )
    }
    return arr
  }

  private fun mapToJsonObject(map: Map<String, Any?>): JSONObject {
    val obj = JSONObject()
    for ((k, v) in map) {
      obj.put(k, kotlinValueToJson(v))
    }
    return obj
  }

  private fun kotlinValueToJson(v: Any?): Any = when (v) {
    null -> JSONObject.NULL
    is Map<*, *> -> {
      val obj = JSONObject()
      for ((k, mv) in v) {
        if (k != null) obj.put(k.toString(), kotlinValueToJson(mv))
      }
      obj
    }
    is Iterable<*> -> {
      val arr = JSONArray()
      for (item in v) arr.put(kotlinValueToJson(item))
      arr
    }
    else -> v
  }

  private fun sendCorsPreflight(output: OutputStream) {
    val resp = buildString {
      append("HTTP/1.1 204 No Content\r\n")
      append("Access-Control-Allow-Origin: *\r\n")
      append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
      append("Access-Control-Allow-Headers: Authorization, Content-Type\r\n")
      append("Connection: close\r\n\r\n")
    }
    output.write(resp.toByteArray(Charsets.UTF_8))
    output.flush()
  }

  private fun sendJson(output: OutputStream, status: Int, reason: String, body: JSONObject) {
    val bytes = body.toString().toByteArray(Charsets.UTF_8)
    val hdr = buildString {
      append("HTTP/1.1 $status $reason\r\n")
      append("Content-Type: application/json; charset=utf-8\r\n")
      append("Content-Length: ${bytes.size}\r\n")
      append("Access-Control-Allow-Origin: *\r\n")
      append("Connection: close\r\n\r\n")
    }
    output.write(hdr.toByteArray(Charsets.UTF_8))
    output.write(bytes)
    output.flush()
  }

  private fun readLineAscii(input: BufferedInputStream): String? {
    val baos = ByteArrayOutputStream(128)
    var b = input.read()
    if (b == -1) return null
    while (b != -1) {
      if (b == '\n'.code) break
      if (b != '\r'.code) baos.write(b)
      if (baos.size() > 16 * 1024) break
      b = input.read()
    }
    return baos.toString("UTF-8")
  }

  private fun readExactBytes(input: BufferedInputStream, length: Int): ByteArray {
    val out = ByteArray(length)
    var readTotal = 0
    while (readTotal < length) {
      val n = input.read(out, readTotal, length - readTotal)
      if (n < 0) break
      readTotal += n
    }
    return if (readTotal == length) out else out.copyOf(readTotal)
  }

  private fun generateToken(): String {
    val bytes = ByteArray(24)
    SecureRandom().nextBytes(bytes)
    return bytes.joinToString("") { "%02x".format(it) }
  }
}
