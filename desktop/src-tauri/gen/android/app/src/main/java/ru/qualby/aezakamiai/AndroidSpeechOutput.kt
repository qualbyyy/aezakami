package ru.qualby.aezakamiai

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

class AndroidSpeechOutput(context: Context, private val emit: (String, String) -> Unit) {
  private data class Request(
    val id: String,
    val text: String,
    val language: String,
    val offline: Boolean,
    val append: Boolean,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private var ready: Boolean? = null
  private val pendingQueue = mutableListOf<Request>()
  private var activeSessionId: String? = null
  private var reqSeq: Int = 0
  private val requestLastUtterances = mutableSetOf<String>()
  private var tts: TextToSpeech? = TextToSpeech(context.applicationContext) { status ->
    mainHandler.post {
      ready = status == TextToSpeech.SUCCESS
      if (ready == true) {
        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
          override fun onStart(utteranceId: String) {
            mainHandler.post {
              val sessionId = activeSessionId ?: return@post
              if (utteranceId.startsWith("$sessionId:") && utteranceId.endsWith(":0")) {
                emit(sessionId, "chunk_start")
              }
            }
          }
          override fun onDone(utteranceId: String) {
            mainHandler.post {
              val sessionId = activeSessionId ?: return@post
              if (utteranceId.startsWith("$sessionId:") && requestLastUtterances.remove(utteranceId)) {
                emit(sessionId, "done")
              }
            }
          }
          @Deprecated("Required by Android's listener")
          override fun onError(utteranceId: String) {
            mainHandler.post {
              val sessionId = activeSessionId ?: return@post
              if (utteranceId.startsWith("$sessionId:")) {
                stopInternal()
                emit(sessionId, "error")
              }
            }
          }
        })
      }
      val queued = pendingQueue.toList()
      pendingQueue.clear()
      for (req in queued) {
        speak(req)
      }
    }
  }

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block()
    else mainHandler.post(block)
  }

  fun start(id: String, text: String, language: String, offline: Boolean) {
    runOnMain {
      stopInternal()
      activeSessionId = id
      reqSeq = 0
      val request = Request(id, text, language, offline, append = false)
      if (ready == null) pendingQueue.add(request) else speak(request)
    }
  }

  fun enqueue(id: String, text: String, language: String, offline: Boolean) {
    runOnMain {
      if (activeSessionId != id) {
        stopInternal()
        activeSessionId = id
        reqSeq = 0
      }
      val request = Request(id, text, language, offline, append = true)
      if (ready == null) pendingQueue.add(request) else speak(request)
    }
  }

  private fun speak(request: Request) {
    if (activeSessionId != request.id) return
    val engine = tts
    if (ready != true || engine == null) {
      emit(request.id, "unavailable")
      return
    }
    val language = Locale.forLanguageTag(request.language)
    val availableVoices = runCatching { engine.voices.orEmpty() }.getOrDefault(emptySet())
    val voice = availableVoices
      .filter { it.locale.language == language.language && "notInstalled" !in it.features }
      .filter { !request.offline || !it.isNetworkConnectionRequired }
      .maxWithOrNull(compareBy({ !it.isNetworkConnectionRequired }, { it.locale == language }, { it.quality }))
    if (voice != null) {
      if (engine.setVoice(voice) != TextToSpeech.SUCCESS) {
        emit(request.id, "missing_voice")
        return
      }
    } else if (!request.offline) {
      val langStatus = engine.setLanguage(language)
      if (langStatus == TextToSpeech.LANG_MISSING_DATA || langStatus == TextToSpeech.LANG_NOT_SUPPORTED) {
        emit(request.id, "missing_voice")
        return
      }
    } else {
      emit(request.id, "missing_voice")
      return
    }

    val limit = TextToSpeech.getMaxSpeechInputLength().coerceAtMost(3000)
    val chunks = mutableListOf<String>()
    var remaining = request.text.trim()
    while (remaining.length > limit) {
      val split = remaining.lastIndexOf(' ', limit).takeIf { it > 0 } ?: limit
      chunks.add(remaining.take(split))
      remaining = remaining.drop(split).trimStart()
    }
    if (remaining.isNotBlank()) chunks.add(remaining)
    if (chunks.isEmpty()) {
      emit(request.id, "done")
      return
    }

    val currentReq = reqSeq++
    val lastIndex = chunks.lastIndex
    for ((index, text) in chunks.withIndex()) {
      val uttId = "${request.id}:$currentReq:$index"
      if (index == lastIndex) requestLastUtterances.add(uttId)
      val queueMode = if (!request.append && index == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
      if (engine.speak(text, queueMode, null, uttId) == TextToSpeech.ERROR) {
        requestLastUtterances.clear()
        engine.stop()
        emit(request.id, "error")
        return
      }
    }
  }

  private fun stopInternal() {
    activeSessionId = null
    requestLastUtterances.clear()
    pendingQueue.clear()
    tts?.stop()
  }

  fun stop() {
    runOnMain { stopInternal() }
  }

  fun close() {
    runOnMain {
      stopInternal()
      tts?.shutdown()
      tts = null
    }
  }
}
