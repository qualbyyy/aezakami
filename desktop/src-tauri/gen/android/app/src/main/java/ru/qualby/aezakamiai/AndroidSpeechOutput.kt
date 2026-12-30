package ru.qualby.aezakamiai

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

class AndroidSpeechOutput(context: Context, private val emit: (String, String) -> Unit) {
  private data class Request(val id: String, val text: String, val language: String, val offline: Boolean)

  private var ready: Boolean? = null
  private var pending: Request? = null
  private var tts: TextToSpeech? = TextToSpeech(context.applicationContext) { status ->
    Handler(Looper.getMainLooper()).post {
      ready = status == TextToSpeech.SUCCESS
      pending?.let { speak(it) }
      pending = null
    }
  }

  fun start(id: String, text: String, language: String, offline: Boolean) {
    stop()
    val request = Request(id, text, language, offline)
    if (ready == null) pending = request else speak(request)
  }

  private fun speak(request: Request) {
    val engine = tts
    if (ready != true || engine == null) {
      emit(request.id, "unavailable")
      return
    }
    val language = Locale.forLanguageTag(request.language)
    val voice = engine.voices.orEmpty()
      .filter { it.locale.language == language.language && "notInstalled" !in it.features }
      .filter { !request.offline || !it.isNetworkConnectionRequired }
      .maxWithOrNull(compareBy({ !it.isNetworkConnectionRequired }, { it.locale == language }, { it.quality }))
    if (voice == null || engine.setVoice(voice) != TextToSpeech.SUCCESS) {
      emit(request.id, "missing_voice")
      return
    }
    val limit = TextToSpeech.getMaxSpeechInputLength().coerceAtMost(3000)
    val chunks = mutableListOf<String>()
    var remaining = request.text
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
    engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(utteranceId: String) {}
      override fun onDone(utteranceId: String) {
        if (utteranceId == "${request.id}:${chunks.lastIndex}") emit(request.id, "done")
      }
      @Deprecated("Required by Android's listener")
      override fun onError(utteranceId: String) {
        if (utteranceId.startsWith("${request.id}:")) emit(request.id, "error")
      }
    })
    for ((index, text) in chunks.withIndex()) {
      if (engine.speak(text, TextToSpeech.QUEUE_ADD, null, "${request.id}:$index") == TextToSpeech.ERROR) {
        engine.stop()
        emit(request.id, "error")
        return
      }
    }
  }

  fun stop() {
    pending = null
    tts?.stop()
  }

  fun close() {
    stop()
    tts?.shutdown()
    tts = null
  }
}
